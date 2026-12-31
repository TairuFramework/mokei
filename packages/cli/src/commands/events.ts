import type { ContextClient } from '@mokei/context-client'
import { EVENTS, type EventType, type ProtocolVersion } from '@mokei/context-protocol'
import {
  createEventsClient,
  EventsWatchError,
  type WatchItem,
  type WatchMode,
  type WatchParams,
} from '@mokei/extension-events-client'
import type { HostedContext } from '@mokei/host'
import { spawnHostedContext } from '@mokei/host-node'
import { onAbort, whenAborted } from '@sozai/async'
import { withCommandSignal } from '@tejika/cli'
import { Command, Option } from 'commander'

import { PROTOCOL_OPTION_DESCRIPTION, parseProtocolOption } from '../options.js'
import { fail, isObject, parseJSONArg, printNDJSON } from '../output.js'

const WATCH_MODES: Array<WatchMode> = ['auto', 'stream', 'poll']

const WRITE_GRACE_MS = 500
const SERVER_EXIT_GRACE_MS = 1_000

const INTERRUPT_SIGNALS = ['SIGINT', 'SIGTERM']

type ListOptions = { protocol: string }

type WatchOptions = {
  protocol: string
  args?: string
  cursor?: string
  maxAge?: string
  maxAttempts?: string
  mode: WatchMode
}

type ErrorLine = { code?: number; message: string; data?: unknown }

type Ending = { exitCode: 0 | 1; error?: ErrorLine }

function eventsUnsupported(client: ContextClient): Error | null {
  let version: ProtocolVersion
  try {
    version = client.protocolVersion
  } catch {
    return null
  }
  if (EVENTS.protocolVersions.has(version)) return null
  const supported = Array.from(EVENTS.protocolVersions).join(', ')
  return new Error(
    `The server negotiated MCP ${version}, which does not support the Events extension (requires ${supported})`,
  )
}

type SpawnEventsContextParams = {
  command: string
  args: Array<string>
  protocolVersion: ProtocolVersion | 'auto'
  onExit?: (error: Error | null) => void
}

function spawnEventsContext({
  command,
  args,
  protocolVersion,
  onExit,
}: SpawnEventsContextParams): Promise<HostedContext> {
  return spawnHostedContext({ command, args, protocolVersion, extensions: [EVENTS], onExit })
}

async function parseWatchParams(name: string, options: WatchOptions): Promise<WatchParams> {
  const params: WatchParams = { name, mode: options.mode }
  if (options.args != null) {
    const parsed = await parseJSONArg('--args', options.args)
    if (!isObject(parsed)) throw new Error('--args must be a JSON object')
    params.arguments = parsed
  }
  if (options.cursor != null) params.cursor = options.cursor
  if (options.maxAge != null) {
    const maxAgeMs = options.maxAge.trim() === '' ? Number.NaN : Number(options.maxAge)
    if (!Number.isInteger(maxAgeMs) || maxAgeMs < 0) {
      throw new Error('--max-age must be a non-negative integer of milliseconds')
    }
    params.maxAgeMs = maxAgeMs
  }
  if (options.maxAttempts != null) {
    const maxAttempts = options.maxAttempts.trim() === '' ? Number.NaN : Number(options.maxAttempts)
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 100) {
      throw new Error('--max-attempts must be an integer from 1 to 100')
    }
    params.maxAttempts = maxAttempts
  }
  return params
}

function writeStderr(value: unknown): void {
  process.stderr.write(`${JSON.stringify(value)}\n`)
}

function writeStdout(value: unknown): Promise<boolean> {
  return new Promise((resolve) => {
    process.stdout.write(`${JSON.stringify(value)}\n`, (error) => resolve(error == null))
  })
}

function releaseStdout(listener: () => void): void {
  process.stdout.off('error', listener)
  if (process.stdout.writableLength > 0) process.stdout.on('error', () => {})
}

function isInterruptExit(error: Error | null): boolean {
  const signalName = (error as { signalName?: unknown } | null)?.signalName
  return typeof signalName === 'string' && INTERRUPT_SIGNALS.includes(signalName)
}

function toErrorLine(error: unknown, client: ContextClient | undefined): ErrorLine {
  const unsupported = client == null ? null : eventsUnsupported(client)
  if (unsupported != null) return { message: unsupported.message }
  if (error instanceof EventsWatchError) {
    return error.data === undefined
      ? { code: error.code, message: error.message }
      : { code: error.code, message: error.message, data: error.data }
  }
  return { message: error instanceof Error ? error.message : String(error) }
}

async function runList(command: string, args: Array<string>, options: ListOptions) {
  let hosted: HostedContext | undefined
  const onStdoutError = () => {}
  process.stdout.on('error', onStdoutError)
  try {
    const protocolVersion = parseProtocolOption(options.protocol)
    hosted = await spawnEventsContext({ command, args, protocolVersion })
    const events = createEventsClient(hosted.client)
    let types: Array<EventType>
    try {
      types = await events.listAllEvents()
    } catch (error) {
      throw eventsUnsupported(hosted.client) ?? error
    }
    for (const type of types) printNDJSON(type)
  } catch (error) {
    fail(error)
  } finally {
    await hosted?.disposer.dispose()
    releaseStdout(onStdoutError)
  }
}

type WatchEventsParams = {
  command: string
  args: Array<string>
  protocolVersion: ProtocolVersion | 'auto'
  watchParams: WatchParams
  signal: AbortSignal
}

async function watchEvents({
  command,
  args,
  protocolVersion,
  watchParams,
  signal,
}: WatchEventsParams): Promise<0 | 1> {
  const stop = new AbortController()
  let ending: Ending | undefined
  const end = (value: Ending) => {
    if (ending != null) return
    ending = value
    stop.abort()
  }
  const offSignal = onAbort(signal, () => end({ exitCode: 0 }))
  const onStdoutError = () => end({ exitCode: 0 })
  process.stdout.on('error', onStdoutError)

  let cursor: string | null = watchParams.cursor ?? null
  let hosted: HostedContext | undefined
  try {
    hosted = await spawnEventsContext({
      command,
      args,
      protocolVersion,
      onExit: (error) => {
        if (isInterruptExit(error)) {
          end({ exitCode: 0 })
          return
        }
        const reason = error == null ? '' : `: ${error.message}`
        end({ exitCode: 1, error: { message: `The server process exited${reason}` } })
      },
    })
    if (ending == null) {
      const client = hosted.client
      const reader = createEventsClient(client)
        .watch(watchParams, { signal: stop.signal })
        .getReader()
      const stopped = whenAborted(stop.signal).then(() => null)
      const stoppedWithGrace = stopped.then(() => {
        return new Promise<false>((resolve) => {
          setTimeout(() => resolve(false), WRITE_GRACE_MS).unref()
        })
      })
      while (ending == null) {
        let next: ReadableStreamReadResult<WatchItem> | null
        try {
          next = await Promise.race([reader.read(), stopped])
        } catch (error) {
          if (client.closedSignal.aborted) {
            let timer: ReturnType<typeof setTimeout> | undefined
            try {
              await Promise.race([
                stopped,
                new Promise((resolve) => {
                  timer = setTimeout(resolve, SERVER_EXIT_GRACE_MS)
                  timer.unref()
                }),
              ])
            } finally {
              clearTimeout(timer)
            }
          }
          end({ exitCode: 1, error: toErrorLine(error, client) })
          break
        }
        if (next == null) break
        if (next.done) {
          end({ exitCode: 1, error: { message: 'The watch ended unexpectedly' } })
          break
        }
        const item = next.value
        if (item.type === 'event') {
          const written = await Promise.race([
            writeStdout({ event: item.event, cursor: item.cursor }),
            stoppedWithGrace,
          ])
          if (written === true && item.cursor != null) cursor = item.cursor
        } else if (item.type === 'gap') {
          writeStderr({ gap: true, cursor: item.cursor })
        } else {
          writeStderr({ error: item.error })
        }
      }
      void reader.cancel().catch(() => {})
    }
  } catch (error) {
    end({ exitCode: 1, error: toErrorLine(error, hosted?.client) })
  } finally {
    offSignal()
    await hosted?.disposer.dispose()
    releaseStdout(onStdoutError)
  }
  const result = ending ?? { exitCode: 1 }
  if (result.error != null) writeStderr({ error: result.error, fatal: true })
  writeStderr({ cursor })
  return result.exitCode
}

function createListCommand(): Command {
  return new Command('list')
    .description('List the event types an MCP context server offers, one JSON line each')
    .argument('<command>', 'command to run the MCP server')
    .argument('[args...]', 'arguments for the server command')
    .option('-p, --protocol <version>', PROTOCOL_OPTION_DESCRIPTION, 'auto')
    .passThroughOptions()
    .action(runList)
}

function createWatchCommand(): Command {
  return new Command('watch')
    .description('Watch an event type, printing one JSON line per event')
    .argument('<name>', 'event type name')
    .argument('<command>', 'command to run the MCP server')
    .argument('[args...]', 'arguments for the server command')
    .option('--args <json>', 'subscription arguments as a JSON object (or @file)')
    .option('--cursor <cursor>', 'resume after this cursor')
    .option('--max-age <ms>', 'skip events older than this many milliseconds')
    .option('--max-attempts <n>', 'consecutive failures before giving up (1-100, default 100)')
    .addOption(new Option('--mode <mode>', 'delivery mode').choices(WATCH_MODES).default('auto'))
    .option('-p, --protocol <version>', PROTOCOL_OPTION_DESCRIPTION, 'auto')
    .passThroughOptions()
    .action(async (name: string, command: string, args: Array<string>, options: WatchOptions) => {
      let protocolVersion: ProtocolVersion | 'auto'
      let params: WatchParams
      try {
        protocolVersion = parseProtocolOption(options.protocol)
        params = await parseWatchParams(name, options)
      } catch (error) {
        fail(error)
        return
      }
      process.exitCode = await withCommandSignal((signal) => {
        return watchEvents({ command, args, protocolVersion, watchParams: params, signal })
      })
    })
}

export function createEventsCommand(): Command {
  return new Command('events')
    .description('List and watch MCP events (Events extension, 2026-07-28)')
    .enablePositionalOptions()
    .addCommand(createListCommand())
    .addCommand(createWatchCommand())
}
