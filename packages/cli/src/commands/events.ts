import type { ContextClient } from '@mokei/context-client'
import { EVENTS, type ProtocolVersion } from '@mokei/context-protocol'
import {
  createEventsClient,
  EventsWatchError,
  type WatchItem,
  type WatchMode,
  type WatchParams,
} from '@mokei/extension-events-client'
import type { HostedContext } from '@mokei/host'
import { spawnHostedContext } from '@mokei/host-node'
import { withCommandSignal } from '@tejika/cli'
import { Command, Option } from 'commander'

import { PROTOCOL_OPTION_DESCRIPTION, parseProtocolOption } from '../options.js'
import { fail, isObject, parseJSONArg, printNDJSON } from '../output.js'

const WATCH_MODES: Array<WatchMode> = ['auto', 'stream', 'poll']

/** How long a stdout write already started may still finish after the watch stops. */
const WRITE_GRACE_MS = 500
/**
 * How long a watch ended by its closed client waits for the server process's own exit to be
 * reported, which says why the connection closed (an interrupt, or a lost server).
 */
const SERVER_EXIT_GRACE_MS = 1_000

/** Signals that end a server the way they end the CLI: a terminal Ctrl-C reaches both. */
const INTERRUPT_SIGNALS = ['SIGINT', 'SIGTERM']

type ListOptions = { protocol: string }

type WatchOptions = {
  protocol: string
  args?: string
  cursor?: string
  maxAge?: string
  mode: WatchMode
}

/** A watch error as printed on stderr. */
type ErrorLine = { code?: number; message: string; data?: unknown }

/** How a watch ends; the first cause wins. */
type Ending = { exitCode: 0 | 1; error?: ErrorLine }

/**
 * The error to report when the negotiated revision lacks Events, or `null` when it has it or is
 * not resolved. Derived from the registry entry rather than a version literal.
 */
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

function spawnEventsContext(
  command: string,
  args: Array<string>,
  protocolVersion: ProtocolVersion | 'auto',
  onExit?: (error: Error | null) => void,
): Promise<HostedContext> {
  // The server's own stderr is not inherited: watch writes JSON lines to stderr.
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
    // `Number('')` is 0, so a blank value is rejected before conversion.
    const maxAgeMs = options.maxAge.trim() === '' ? Number.NaN : Number(options.maxAge)
    if (!Number.isInteger(maxAgeMs) || maxAgeMs < 0) {
      throw new Error('--max-age must be a non-negative integer of milliseconds')
    }
    params.maxAgeMs = maxAgeMs
  }
  return params
}

function writeStderr(value: unknown): void {
  process.stderr.write(`${JSON.stringify(value)}\n`)
}

/** Writes one JSON line to stdout; resolves `true` once flushed, `false` if the write failed. */
function writeStdout(value: unknown): Promise<boolean> {
  return new Promise((resolve) => {
    process.stdout.write(`${JSON.stringify(value)}\n`, (error) => resolve(error == null))
  })
}

/**
 * Removes a stdout `error` listener. While writes are still queued, a no-op listener stays, so a
 * late EPIPE cannot surface as an uncaught `error` event with a stack trace.
 */
function releaseStdout(listener: () => void): void {
  process.stdout.off('error', listener)
  if (process.stdout.writableLength > 0) process.stdout.on('error', () => {})
}

/** Whether a server exit is the interrupt that also reached the CLI, such as a Ctrl-C. */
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
  // A closed stdout (`mokei events list | head -1`) ends the listing quietly.
  const onStdoutError = () => {}
  process.stdout.on('error', onStdoutError)
  try {
    const protocolVersion = parseProtocolOption(options.protocol)
    hosted = await spawnEventsContext(command, args, protocolVersion)
    const events = createEventsClient(hosted.client)
    let types: Awaited<ReturnType<typeof events.listAllEvents>>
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

/**
 * Prints one `{"event","cursor"}` line per event on stdout, gaps and recoverable errors on
 * stderr, then the last delivered cursor on stderr when it ends. Resolves the exit code: 0 on
 * `signal` (SIGINT, SIGTERM) or a closed stdout, 1 on a fatal watch error or a lost server.
 */
async function watchEvents(
  command: string,
  args: Array<string>,
  protocolVersion: ProtocolVersion | 'auto',
  params: WatchParams,
  signal: AbortSignal,
): Promise<0 | 1> {
  const stop = new AbortController()
  let ending: Ending | undefined
  const end = (value: Ending) => {
    if (ending != null) return
    ending = value
    stop.abort()
  }
  const onSignal = () => end({ exitCode: 0 })
  if (signal.aborted) onSignal()
  else signal.addEventListener('abort', onSignal, { once: true })
  // Attached before the first write: EPIPE arrives as an `error` event, not a throw.
  const onStdoutError = () => end({ exitCode: 0 })
  process.stdout.on('error', onStdoutError)

  // The cursor of the last event line flushed to stdout. Resuming from it is at-least-once: in
  // poll mode, events before the end of a batch carry the cursor from before the batch, so an
  // interrupt mid-batch repeats the batch's events already printed.
  let cursor: string | null = params.cursor ?? null
  let hosted: HostedContext | undefined
  try {
    hosted = await spawnEventsContext(command, args, protocolVersion, (error) => {
      // The server's exit says why the watch's connection closed, so it decides the ending.
      // Our own dispose also exits the child, but `ending` is set by then. A terminal Ctrl-C
      // signals the whole process group, and the child's exit may be seen before the CLI's own
      // signal handler runs: that is an interrupt, not a lost server.
      if (isInterruptExit(error)) {
        end({ exitCode: 0 })
        return
      }
      const reason = error == null ? '' : `: ${error.message}`
      end({ exitCode: 1, error: { message: `The server process exited${reason}` } })
    })
    if (ending == null) {
      const client = hosted.client
      const reader = createEventsClient(client).watch(params, { signal: stop.signal }).getReader()
      const stopped = new Promise<null>((resolve) => {
        stop.signal.addEventListener('abort', () => resolve(null), { once: true })
      })
      // A write already started gets to finish, so its cursor is recorded once its bytes are
      // out (or not, on EPIPE). Only a write blocked by backpressure is abandoned, after a grace.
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
          // The watch ends as soon as the server's stdout closes; the process exit, usually
          // reported just after, gets a moment to give the real reason first.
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
    signal.removeEventListener('abort', onSignal)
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
        return watchEvents(command, args, protocolVersion, params, signal)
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
