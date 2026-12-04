import { type IPty, spawn } from 'node-pty'
import stripAnsi from 'strip-ansi'

import { CLI_BINARY, CLI_CWD } from './flow-cli/run-cli.js'
import { packageFile } from './packages.js'
import { chatBackend } from './requirements.js'

export { CLI_BINARY, CLI_CWD } from './flow-cli/run-cli.js'

export const FETCH_SERVER = packageFile('@mokei/mcp-fetch', 'lib/serve.js')

export const UI = {
  ready: 'type a message',
  providerSelect: 'select a provider',
  llamaPath: 'enter GGUF model path',
  contextAdded: 'context fetch added',
  thinking: 'thinking…',
  streaming: '· streaming',
  approval: 'approve tool call',
  idle: '· idle',
  aborted: 'AbortError',
  assistant: '●',
  toolSelect: 'enable tools',
  confirm: 'remove context',
  denied: 'tool denied',
  removed: 'removed',
} as const

const ESC = String.fromCharCode(27)
const ETX = String.fromCharCode(3)

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms))

export type ChatDriverOptions = {
  provider?: string | null
  model?: string | null
  cols?: number
  rows?: number
}

export type ChatExit = { exitCode: number; signal?: number }

export class ChatDriver {
  #pty: IPty
  #buf = ''
  #exit: ChatExit | null = null

  constructor({ provider, model, cols = 100, rows = 30 }: ChatDriverOptions = {}) {
    const usesBackend = provider === undefined
    const resolvedProvider = usesBackend ? chatBackend.cliProvider : provider
    const resolvedModel = model === undefined ? chatBackend.model : model

    const args = [CLI_BINARY, 'chat']
    if (resolvedProvider != null) {
      args.push('--provider', resolvedProvider)
    }
    if (resolvedModel != null) {
      args.push('--model', resolvedModel)
    }
    if (usesBackend && chatBackend.cliAPIURL != null) {
      args.push('--api-url', chatBackend.cliAPIURL)
    }

    const env = { ...process.env } as Record<string, string>
    if (usesBackend && resolvedProvider === 'openai' && env.OPENAI_API_KEY == null) {
      env.OPENAI_API_KEY = 'llama.cpp'
    }

    this.#pty = spawn('node', args, {
      name: 'xterm-color',
      cols,
      rows,
      cwd: CLI_CWD,
      env,
    })
    this.#pty.onData((d) => {
      this.#buf += d
    })
    this.#pty.onExit((e) => {
      this.#exit = e
    })
  }

  interrupt(): void {
    this.#pty.write(ETX)
  }

  async waitForExit(timeoutMs: number): Promise<ChatExit | null> {
    const end = Date.now() + timeoutMs
    while (Date.now() < end) {
      if (this.#exit != null) return this.#exit
      await delay(100)
    }
    return null
  }

  screen(): string {
    return stripAnsi(this.#buf).replace(/\r/g, '')
  }

  write(data: string): void {
    this.#pty.write(data)
  }

  async type(text: string, cps = 50): Promise<void> {
    for (const ch of text) {
      this.#pty.write(ch)
      await delay(1000 / cps)
    }
  }

  esc(): void {
    this.#pty.write(ESC)
  }

  approve(): void {
    this.#pty.write('y')
  }

  deny(): void {
    this.#pty.write('n')
  }

  async waitFor(text: string, timeoutMs: number): Promise<boolean> {
    const end = Date.now() + timeoutMs
    while (Date.now() < end) {
      if (this.screen().includes(text)) return true
      await delay(100)
    }
    return false
  }

  isIdle(): boolean {
    const s = this.screen()
    const idle = s.lastIndexOf(`${UI.idle}`)
    const active = Math.max(
      s.lastIndexOf('· streaming'),
      s.lastIndexOf('· awaiting-approval'),
      s.lastIndexOf('· calling-tool'),
    )
    return idle > active
  }

  async waitForActive(timeoutMs: number): Promise<boolean> {
    const end = Date.now() + timeoutMs
    while (Date.now() < end) {
      const screen = this.screen()
      if (screen.includes(UI.thinking) || screen.includes(UI.streaming)) return true
      await delay(100)
    }
    return false
  }

  isAwaitingApproval(): boolean {
    const s = this.screen()
    const awaiting = s.lastIndexOf('· awaiting-approval')
    return (
      awaiting >
      Math.max(
        s.lastIndexOf(`${UI.idle}`),
        s.lastIndexOf('· streaming'),
        s.lastIndexOf('· calling-tool'),
      )
    )
  }

  async waitForIdleDenying(timeoutMs: number, maxDenials = 3): Promise<boolean> {
    const end = Date.now() + timeoutMs
    let denials = 0
    while (Date.now() < end) {
      if (this.isIdle()) return true
      if (this.isAwaitingApproval()) {
        if (denials >= maxDenials) return false
        denials++
        this.deny()
        await delay(500)
        continue
      }
      await delay(150)
    }
    return false
  }

  async waitForIdle(timeoutMs: number): Promise<boolean> {
    const end = Date.now() + timeoutMs
    while (Date.now() < end) {
      if (this.isIdle()) return true
      await delay(150)
    }
    return false
  }

  async start(timeoutMs = 15_000): Promise<boolean> {
    return this.waitFor(UI.ready, timeoutMs)
  }

  async enterLlamaPath(path: string, timeoutMs = 15_000): Promise<boolean> {
    if (!(await this.waitFor(UI.llamaPath, timeoutMs))) return false
    await this.type(path)
    await delay(300)
    this.write('\r')
    return true
  }

  async addFetchContext(timeoutMs = 15_000): Promise<boolean> {
    await this.type(`/context add fetch node ${FETCH_SERVER}`)
    await delay(300)
    this.write('\r')
    const added = await this.waitFor(UI.contextAdded, timeoutMs)
    if (await this.waitFor(UI.toolSelect, 5_000)) {
      this.write('\r')
    }
    return added
  }

  waitForApproval(timeoutMs = 45_000): Promise<boolean> {
    return this.waitFor(UI.approval, timeoutMs)
  }

  waitForConfirm(timeoutMs = 5_000): Promise<boolean> {
    return this.waitFor(UI.confirm, timeoutMs)
  }

  async submit(prompt: string): Promise<void> {
    await this.type(prompt)
    await delay(300)
    this.write('\r')
  }

  kill(): void {
    try {
      this.#pty.write(ETX)
      this.#pty.kill()
    } catch {}
  }
}
