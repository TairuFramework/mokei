import type * as EnkakuTransport from '@enkaku/transport'
import type * as ContextClientModule from '@mokei/context-client'
import type { CallToolResult, ListToolsRequest } from '@mokei/context-protocol'
import type { ServerConfig } from '@mokei/context-server'

import type { ContextHost } from '../../src/host.js'
import type { HostEvents } from '../../src/types.js'

type AnyTransport = { dispose(): Promise<void>; signal: AbortSignal }
export type Pair = { client: AnyTransport; server: AnyTransport }

export type RecordedCall = {
  client: unknown
  params: { name: string; timeout?: number; signal?: AbortSignal }
  error?: unknown
}

export const tracked = {
  pairs: new WeakMap<object, unknown>(),
  transports: new WeakMap<object, unknown>(),
  clients: [] as Array<unknown>,
  calls: [] as Array<RecordedCall>,
  beforeListTools: undefined as ((client: unknown) => Promise<void>) | undefined,
  afterListTools: undefined as ((client: unknown) => Promise<void>) | undefined,
  mapCallTool: undefined as
    | ((client: unknown, outcome: Promise<unknown>) => Promise<unknown>)
    | undefined,
}

export function resetTracked(): void {
  tracked.beforeListTools = undefined
  tracked.afterListTools = undefined
  tracked.mapCallTool = undefined
  tracked.calls = []
}

export async function mockTransportModule(
  importOriginal: () => Promise<typeof EnkakuTransport>,
): Promise<typeof EnkakuTransport> {
  const original = await importOriginal()
  class TrackedDirectTransports<R, W> extends original.DirectTransports<R, W> {
    constructor(options?: EnkakuTransport.DirectTransportsOptions) {
      super(options)
      tracked.pairs.set(this.client, this)
    }
  }
  return { ...original, DirectTransports: TrackedDirectTransports }
}

export async function mockClientModule(
  importOriginal: () => Promise<typeof ContextClientModule>,
): Promise<typeof ContextClientModule> {
  const original = await importOriginal()
  type Client = InstanceType<typeof original.ContextClient>
  class TrackedClient extends original.ContextClient {
    constructor(params: ContextClientModule.ClientParams) {
      super(params)
      tracked.transports.set(this, params.transport)
      tracked.clients.push(this)
      const callTool = this.callTool.bind(this) as (params: unknown) => Promise<unknown>
      this.callTool = ((params: RecordedCall['params']) => {
        const call: RecordedCall = { client: this, params }
        tracked.calls.push(call)
        const outcome = callTool(params)
        const mapped = tracked.mapCallTool?.(this, outcome) ?? outcome
        return mapped.catch((error: unknown) => {
          call.error = error
          throw error
        })
      }) as Client['callTool']
    }

    override async listTools(params?: ContextClientModule.ListParams<ListToolsRequest['params']>) {
      const hook = tracked.beforeListTools
      if (hook != null) await hook(this)
      const result = await super.listTools(params)
      const after = tracked.afterListTools
      if (after != null) await after(this)
      return result
    }
  }
  return { ...original, ContextClient: TrackedClient } as unknown as typeof ContextClientModule
}

export function pairOf(host: ContextHost, key: string): Pair {
  const client = host.getContext(key).client
  return tracked.pairs.get(tracked.transports.get(client) as object) as Pair
}

export async function loseServer(host: ContextHost, key: string): Promise<void> {
  await pairOf(host, key).server.dispose()
}

export type TestTool = {
  description: string
  inputSchema: { type: 'object' }
  handler: () => CallToolResult
}

export function tool(description: string): TestTool {
  return {
    description,
    inputSchema: { type: 'object' as const },
    handler: () => ({ content: [] }),
  }
}

export function makeConfig(
  tools: ServerConfig['tools'] = { a: tool('a'), a2: tool('a2'), b: tool('b') },
) {
  return {
    name: 'direct',
    version: '1.0.0',
    protocolVersions: ['2025-11-25'],
    tools,
  } satisfies ServerConfig
}

export type Recorded = { name: keyof HostEvents; payload: unknown }

export function record(host: ContextHost): Array<Recorded> {
  const events: Array<Recorded> = []
  const names: Array<keyof HostEvents> = [
    'context:added',
    'context:removed',
    'context:failed',
    'context:reconnecting',
    'context:reconnected',
    'tools:changed',
  ]
  for (const name of names) {
    host.events.on(name, (payload) => {
      events.push({ name, payload })
    })
  }
  return events
}

export function nextEvent<N extends keyof HostEvents>(
  host: ContextHost,
  name: N,
): Promise<HostEvents[N]> {
  return new Promise((resolve) => {
    const off = host.events.on(name, (payload) => {
      off()
      resolve(payload)
    })
  })
}

export function deferred() {
  let resolve: () => void = () => {}
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

export function holdNextListToolsResult(client: unknown) {
  const entered = deferred()
  const release = deferred()
  tracked.afterListTools = async (c) => {
    if (c !== client) return
    tracked.afterListTools = undefined
    entered.resolve()
    await release.promise
  }
  return { entered: entered.promise, release: release.resolve }
}

export function blockNextListTools(except?: unknown) {
  const entered = deferred()
  const release = deferred()
  let blockedClient: unknown
  tracked.beforeListTools = async (client) => {
    if (client === except) return
    tracked.beforeListTools = undefined
    blockedClient = client
    entered.resolve()
    await release.promise
  }
  return { entered: entered.promise, release: release.resolve, client: () => blockedClient }
}

export function isDisposed(client: unknown): boolean {
  return (client as { signal: AbortSignal }).signal.aborted
}
