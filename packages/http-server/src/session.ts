import type { RequestID } from '@mokei/context-protocol'
import type { ContextServer } from '@mokei/context-server'
import type { AuthInfo } from '@teikyo/oauth'

import type { SSEEvent, SSEWriter } from './sse-writer.js'

export type Session = {
  sessionID: string
  server: ContextServer | null
  postStreams: Map<string | number, SSEWriter>
  getStream: SSEWriter | null
  lastActivity: number
  replayLog: Array<SSEEvent>
  owner?: { issuer?: string; subject: string }
  requestAuth: Map<RequestID, AuthInfo>
}

export type SessionManagerParams = {
  maxSessions: number
  sessionTimeoutMs: number
  onDelete?: (sessionID: string) => void
}

export class SessionManager {
  #sessions: Map<string, Session> = new Map()
  #maxSessions: number
  #sessionTimeoutMs: number
  #onDelete: ((sessionID: string) => void) | undefined
  #cleanupInterval: ReturnType<typeof setInterval>

  constructor(params: SessionManagerParams) {
    this.#maxSessions = params.maxSessions
    this.#sessionTimeoutMs = params.sessionTimeoutMs
    this.#onDelete = params.onDelete
    this.#cleanupInterval = setInterval(() => this.#cleanup(), this.#sessionTimeoutMs)
    this.#cleanupInterval.unref()
  }

  create(auth?: AuthInfo): Session {
    if (this.#sessions.size >= this.#maxSessions) {
      throw new Error(`Maximum sessions limit reached (${this.#maxSessions})`)
    }

    const session: Session = {
      sessionID: globalThis.crypto.randomUUID(),
      server: null,
      postStreams: new Map(),
      getStream: null,
      lastActivity: Date.now(),
      replayLog: [],
      requestAuth: new Map(),
    }
    if (auth != null) {
      session.owner = {
        ...(auth.issuer == null ? {} : { issuer: auth.issuer }),
        subject: auth.subject,
      }
    }

    this.#sessions.set(session.sessionID, session)
    return session
  }

  get(sessionID: string): Session | undefined {
    return this.#sessions.get(sessionID)
  }

  touch(sessionID: string): void {
    const session = this.#sessions.get(sessionID)
    if (session != null) {
      session.lastActivity = Date.now()
    }
  }

  async delete(sessionID: string): Promise<void> {
    const session = this.#sessions.get(sessionID)
    if (session == null) {
      return
    }

    this.#sessions.delete(sessionID)

    if (session.server != null) {
      await session.server.dispose()
    }

    for (const writer of session.postStreams.values()) {
      writer.close()
    }

    if (session.getStream != null) {
      session.getStream.close()
    }

    session.requestAuth.clear()

    this.#onDelete?.(sessionID)
  }

  async dispose(): Promise<void> {
    clearInterval(this.#cleanupInterval)
    await Promise.all([...this.#sessions.keys()].map((sessionID) => this.delete(sessionID)))
  }

  #cleanup(): void {
    const now = Date.now()
    for (const [sessionID, session] of this.#sessions) {
      if (now - session.lastActivity > this.#sessionTimeoutMs) {
        void this.delete(sessionID)
      }
    }
  }
}

export function isSessionOwner(session: Session, auth: AuthInfo | undefined): boolean {
  const owner = session.owner
  if (owner == null || auth == null) return owner == null && auth == null
  return owner.issuer === auth.issuer && owner.subject === auth.subject
}

export function appendReplay(session: Session, event: SSEEvent, cap: number): void {
  session.replayLog.push(event)
  if (session.replayLog.length > cap) {
    session.replayLog.splice(0, session.replayLog.length - cap)
  }
}

export function eventsAfter(session: Session, lastEventID: string): Array<SSEEvent> {
  const index = session.replayLog.findIndex((e) => e.id === lastEventID)
  return index === -1 ? session.replayLog.slice() : session.replayLog.slice(index + 1)
}
