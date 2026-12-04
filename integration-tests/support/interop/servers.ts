import { type ChildProcessByStdio, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { PassThrough, type Readable, type Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { NodeStreamsTransport } from '@enkaku/node-streams'
import { Transport } from '@enkaku/transport'
import { Client, type ClientCapabilities } from '@modelcontextprotocol/client'
import { NodeStreamableHTTPServerTransport, toNodeHandler } from '@modelcontextprotocol/node'
import { createMcpHandler, type ServerNotifier } from '@modelcontextprotocol/server'
import { type ClientParams, type ClientTransport, ContextClient } from '@mokei/context-client'
import type { ClientMessage, ProtocolVersion, ServerMessage } from '@mokei/context-protocol'
import {
  ContextServer,
  createSubscriptionHub,
  createTaskManager,
  createTool,
  type ServerConfig,
  type ServerTransport,
} from '@mokei/context-server'
import { createHTTPClient } from '@mokei/http-client'
import { type ServeHTTPParams, serveHTTP } from '@mokei/http-server'

import {
  createMokeiConfig,
  createSDKServer,
  type SDKServerOptions,
  SERVER_NAME,
  SERVER_VERSION,
} from './fixture.ts'
import { createMokeiSubscriptionConfig } from './mokei-subscriptions-fixture.ts'
import { createMokeiMRTRConfig, createSDKMRTRServer } from './mrtr-fixture.ts'
import { create2026ElicitationConfig } from './session-elicitation-fixture.ts'
import { createSDKSubscriptionServer } from './subscriptions-fixture.ts'
import { createMokeiTasksConfig } from './tasks-fixture.ts'

export const MOKEI_STDIO_SERVER_PATH = fileURLToPath(
  new URL('./mokei-stdio-server.ts', import.meta.url),
)
export const SDK_STDIO_SERVER_PATH = fileURLToPath(
  new URL('./sdk-stdio-server.ts', import.meta.url),
)
export const SDK_STDIO_SERVER_2026_07_28_PATH = fileURLToPath(
  new URL('./sdk-stdio-server-2026-07-28.ts', import.meta.url),
)
export const MOKEI_STDIO_SERVER_2025_11_25_PATH = fileURLToPath(
  new URL('./mokei-stdio-server-2025-11-25.ts', import.meta.url),
)
export const MOKEI_STDIO_SERVER_2026_07_28_PATH = fileURLToPath(
  new URL('./mokei-stdio-server-2026-07-28.ts', import.meta.url),
)
export const MOKEI_STDIO_SERVER_BOTH_PATH = fileURLToPath(
  new URL('./mokei-stdio-server-both.ts', import.meta.url),
)
export const MOKEI_STDIO_SERVER_CANCELLATION_PATH = fileURLToPath(
  new URL('./mokei-stdio-server-cancellation.ts', import.meta.url),
)
export const MOKEI_STDIO_SERVER_CONCURRENCY_PATH = fileURLToPath(
  new URL('./mokei-stdio-server-concurrency.ts', import.meta.url),
)
export const REFUSING_STDIO_SERVER_PATH = fileURLToPath(
  new URL('./refusing-stdio-server.ts', import.meta.url),
)
export const MOKEI_STDIO_SERVER_MRTR_PATH = fileURLToPath(
  new URL('./mokei-stdio-server-mrtr.ts', import.meta.url),
)
export const MOKEI_STDIO_SERVER_TASKS_PATH = fileURLToPath(
  new URL('./mokei-stdio-server-tasks.ts', import.meta.url),
)
export const MOKEI_STDIO_SERVER_ELICITATION_PATH = fileURLToPath(
  new URL('./mokei-stdio-server-elicitation.ts', import.meta.url),
)
export const SDK_STDIO_SERVER_MRTR_PATH = fileURLToPath(
  new URL('./sdk-stdio-server-mrtr.ts', import.meta.url),
)
export const SDK_STDIO_SERVER_PAGINATION_PATH = fileURLToPath(
  new URL('./sdk-stdio-server-pagination.ts', import.meta.url),
)
export const SDK_STDIO_SERVER_SUBSCRIPTIONS_PATH = fileURLToPath(
  new URL('./sdk-stdio-server-subscriptions.ts', import.meta.url),
)
export const MOKEI_STDIO_SERVER_SUBSCRIPTIONS_PATH = fileURLToPath(
  new URL('./mokei-stdio-server-subscriptions.ts', import.meta.url),
)

export type RunningHTTPServer = {
  url: string
  dispose: () => Promise<void>
}

type ListeningServer = {
  listening: boolean
  once: (event: string, listener: (...args: Array<unknown>) => void) => unknown
  address: () => string | { port: number } | null
}

async function listening(server: ListeningServer, hostname: string): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    if (server.listening) {
      resolve()
      return
    }
    server.once('listening', () => {
      resolve()
    })
    server.once('error', (error) => {
      reject(error instanceof Error ? error : new Error(String(error)))
    })
  })
  const address = server.address()
  if (address == null || typeof address === 'string') {
    throw new Error(`Server is not listening on ${hostname}`)
  }
  return address.port
}

const KILL_TIMEOUT = 5000

function recordJSONLines(
  state: { text: string },
  chunk: Buffer | string,
  sink: Array<Record<string, unknown>>,
  onError: (error: Error) => void,
): void {
  state.text += chunk.toString('utf8')
  let index = state.text.indexOf('\n')
  while (index !== -1) {
    const line = state.text.slice(0, index).trim()
    state.text = state.text.slice(index + 1)
    if (line.length > 0) {
      try {
        sink.push(JSON.parse(line) as Record<string, unknown>)
      } catch (cause) {
        onError(
          new Error(`Invalid JSON on the tapped stdin line: ${line.slice(0, 200)}`, { cause }),
        )
      }
    }
    index = state.text.indexOf('\n')
  }
}

type SpawnedChildProcess = ChildProcessByStdio<Writable, Readable, Readable>

async function killChild(childProcess: SpawnedChildProcess): Promise<void> {
  if (childProcess.exitCode != null || childProcess.signalCode != null) {
    return
  }
  await new Promise<void>((resolve) => {
    let killTimer: ReturnType<typeof setTimeout>
    childProcess.once('exit', () => {
      clearTimeout(killTimer)
      resolve()
    })
    childProcess.kill('SIGTERM')
    killTimer = setTimeout(() => {
      childProcess.kill('SIGKILL')
    }, KILL_TIMEOUT)
  })
}

export type MokeiClientOptions = Omit<ClientParams, 'protocolVersion' | 'transport'>

export type SpawnedMokeiClient = {
  client: ContextClient
  sent: Array<Record<string, unknown>>
  dispose: () => Promise<void>
}

export async function spawnMokeiStdioClient(
  serverPath: string,
  protocolVersion: ProtocolVersion,
  clientOptions: MokeiClientOptions = {},
): Promise<SpawnedMokeiClient> {
  const childProcess = spawn(process.execPath, [serverPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
  }) as SpawnedChildProcess
  childProcess.stderr.pipe(process.stderr)

  const sent: Array<Record<string, unknown>> = []
  const state = { text: '' }
  const tap = new PassThrough()
  const reportStreamError = (context: string, error: Error): void => {
    console.error(`[interop fixture] ${serverPath} — ${context}:`, error)
  }
  tap.on('error', (error: Error) => {
    reportStreamError('tapped stdin stream error', error)
  })
  childProcess.stdin.on('error', (error: Error) => {
    reportStreamError('child stdin write error', error)
  })
  tap.on('data', (chunk: Buffer) => {
    recordJSONLines(state, chunk, sent, (error) => {
      reportStreamError('malformed tapped stdin line', error)
    })
  })
  tap.pipe(childProcess.stdin)

  const transport = new NodeStreamsTransport({
    streams: { readable: childProcess.stdout, writable: tap },
  })
  const client = new ContextClient({
    ...clientOptions,
    protocolVersion,
    transport: transport as ClientTransport,
  })

  return {
    client,
    sent,
    dispose: async () => {
      await client.dispose()
      await killChild(childProcess)
    },
  }
}

export type SpawnedMokeiSubscriptionClient = {
  client: ContextClient
  received: Array<Record<string, unknown>>
  endInput: () => void
  dispose: () => Promise<void>
}

export async function spawnMokeiStdioSubscriptionClient(
  serverPath: string,
  clientOptions: MokeiClientOptions = {},
): Promise<SpawnedMokeiSubscriptionClient> {
  const childProcess = spawn(process.execPath, [serverPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
  }) as SpawnedChildProcess
  childProcess.stderr.pipe(process.stderr)

  const received: Array<Record<string, unknown>> = []
  const state = { text: '' }
  const tap = new PassThrough()
  const reportStreamError = (context: string, error: Error): void => {
    console.error(`[interop fixture] ${serverPath} — ${context}:`, error)
  }
  tap.on('error', (error: Error) => {
    reportStreamError('tapped stdout stream error', error)
  })
  tap.on('data', (chunk: Buffer) => {
    recordJSONLines(state, chunk, received, (error) => {
      reportStreamError('malformed tapped stdout line', error)
    })
  })
  childProcess.stdin.on('error', (error: Error) => {
    reportStreamError('child stdin write error', error)
  })
  const toTransport = new PassThrough()
  childProcess.stdout.on('data', (chunk: Buffer) => {
    tap.write(chunk)
    toTransport.write(chunk)
  })
  childProcess.stdout.on('end', () => {
    tap.end()
    toTransport.end()
  })

  const transport = new NodeStreamsTransport({
    streams: { readable: toTransport, writable: childProcess.stdin },
  })
  const client = new ContextClient({
    ...clientOptions,
    protocolVersion: '2026-07-28',
    transport: transport as ClientTransport,
  })

  return {
    client,
    received,
    endInput: () => {
      childProcess.stdin.end()
    },
    dispose: async () => {
      await client.dispose()
      await killChild(childProcess)
    },
  }
}

export async function startMokeiHTTPServer(
  protocolVersions?: Array<ProtocolVersion>,
): Promise<RunningHTTPServer> {
  const config = createMokeiConfig(protocolVersions)
  const result = await serveHTTP({
    createServer: ({ transport }) => new ContextServer({ ...config, transport }),
    port: 0,
    hostname: '127.0.0.1',
  })
  const port = Number(new URL(result.server.url).port)
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    dispose: async () => {
      await result.dispose()
    },
  }
}

export async function startMokeiMRTRHTTPServer(): Promise<RunningHTTPServer> {
  const config = createMokeiMRTRConfig(['2026-07-28'])
  const result = await serveHTTP({
    createServer: ({ transport }) => new ContextServer({ ...config, transport }),
    port: 0,
    hostname: '127.0.0.1',
  })
  const port = Number(new URL(result.server.url).port)
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    dispose: async () => {
      await result.dispose()
    },
  }
}

export type TasksHTTPServer = RunningHTTPServer & {
  completionStarted: Promise<void>
  creatingPOSTDisposed: Promise<void>
  releaseCompletion: () => void
}

export async function startMokeiTasksHTTPServer(
  auth?: ServeHTTPParams['auth'],
  pollIntervalMs = 60_000,
): Promise<TasksHTTPServer> {
  const gate = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const disposed = Promise.withResolvers<void>()
  const tasks = createTaskManager({ pollIntervalMs })
  const eventsSource = new ContextServer({
    name: 'interop-tasks-events',
    version: '1.0.0',
    protocolVersions: ['2026-07-28'],
    transport: new Transport<ClientMessage, ServerMessage>({
      stream: {
        readable: new ReadableStream<ClientMessage>({}),
        writable: new WritableStream<ServerMessage>({ write() {} }),
      },
    }) as ServerTransport,
  })
  const hub = createSubscriptionHub({ events: eventsSource.events, tasks })
  const result = await serveHTTP({
    createServer: ({
      transport,
      subscriptionHub,
      connectionID,
      tasks: sharedTasks,
      auth: owner,
    }) => {
      let createdTask = false
      const server = new ContextServer({
        ...createMokeiTasksConfig({
          completionGate: gate.promise,
          onCompleteStarted: () => {
            createdTask = true
            started.resolve()
          },
        }),
        transport,
        subscriptionHub,
        connectionID,
        tasks: sharedTasks,
        auth: owner,
      })
      const dispose = server.dispose.bind(server)
      server.dispose = async () => {
        await dispose()
        if (createdTask) disposed.resolve()
      }
      return server
    },
    tasks,
    subscriptionHub: hub,
    auth,
    port: 0,
    hostname: '127.0.0.1',
  })
  const port = Number(new URL(result.server.url).port)
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    completionStarted: started.promise,
    creatingPOSTDisposed: disposed.promise,
    releaseCompletion: () => gate.resolve(),
    dispose: async () => {
      gate.resolve()
      await result.dispose()
      await hub.dispose()
      await eventsSource.dispose()
      await tasks.dispose()
    },
  }
}

export async function startMokeiElicitationHTTPServer(): Promise<
  RunningHTTPServer & { inputResponses: Array<unknown> }
> {
  const inputResponses: Array<unknown> = []
  const config = create2026ElicitationConfig((response) => inputResponses.push(response))
  const result = await serveHTTP({
    createServer: ({ transport }) => new ContextServer({ ...config, transport }),
    port: 0,
    hostname: '127.0.0.1',
  })
  const port = Number(new URL(result.server.url).port)
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    inputResponses,
    dispose: async () => {
      await result.dispose()
    },
  }
}

export function connectMokeiHTTPClient(
  url: string,
  protocolVersion: ProtocolVersion | 'auto',
  clientOptions?: MokeiClientOptions,
): ContextClient {
  return createHTTPClient({ url, protocolVersion, ...clientOptions })
}

const SDK_CLIENT_INFO = { name: 'mokei-interop-test', version: '1.0.0' }

export function createSDKClient(
  protocolVersion: ProtocolVersion,
  capabilities?: ClientCapabilities,
): Client {
  if (protocolVersion === '2026-07-28') {
    return new Client(SDK_CLIENT_INFO, {
      versionNegotiation: { mode: { pin: '2026-07-28' } },
      ...(capabilities != null && { capabilities }),
    })
  }
  return capabilities == null
    ? new Client(SDK_CLIENT_INFO)
    : new Client(SDK_CLIENT_INFO, { capabilities })
}

export type BlockingHTTPServer = RunningHTTPServer & {
  toolName: string
  toolCalled: Promise<void>
  serverDisposed: Promise<void>
}

export async function startBlockingHTTPServer(): Promise<BlockingHTTPServer> {
  let onCalled: () => void = () => {}
  const toolCalled = new Promise<void>((resolve) => {
    onCalled = resolve
  })
  let onDisposed: () => void = () => {}
  const serverDisposed = new Promise<void>((resolve) => {
    onDisposed = resolve
  })
  let release: () => void = () => {}
  const released = new Promise<void>((resolve) => {
    release = resolve
  })

  const config: ServerConfig = {
    name: SERVER_NAME,
    version: SERVER_VERSION,
    protocolVersions: ['2026-07-28'],
    tools: {
      block: createTool({
        description: 'Blocks until the test releases it',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        handler: async () => {
          onCalled()
          await released
          return { content: [{ type: 'text', text: 'released' }] }
        },
      }),
    },
  }

  const result = await serveHTTP({
    createServer: ({ transport }) => {
      const server = new ContextServer({ ...config, transport })
      const dispose = server.dispose.bind(server)
      server.dispose = async () => {
        onDisposed()
        await dispose()
      }
      return server
    },
    port: 0,
    hostname: '127.0.0.1',
  })
  const port = Number(new URL(result.server.url).port)
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    toolName: 'block',
    toolCalled,
    serverDisposed,
    dispose: async () => {
      release()
      await result.dispose()
    },
  }
}

export async function startSDK20260728HTTPServer(
  options: SDKServerOptions = {},
): Promise<RunningHTTPServer> {
  const handler = createMcpHandler(() => createSDKServer(options), { legacy: 'reject' })
  const nodeHandler = toNodeHandler(handler)
  const server = createServer((request, response) => {
    void nodeHandler(request, response)
  })
  server.listen(0, '127.0.0.1')
  const port = await listening(server, '127.0.0.1')
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    dispose: async () => {
      await handler.close()
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error == null ? resolve() : reject(error)))
        server.closeAllConnections()
      })
    },
  }
}

export type SubscriptionsHTTPServer = RunningHTTPServer & {
  notify: ServerNotifier
  closeHandler: () => Promise<void>
}

export async function startSDKSubscriptionsHTTPServer(): Promise<SubscriptionsHTTPServer> {
  const handler = createMcpHandler(() => createSDKSubscriptionServer(), { legacy: 'reject' })
  const nodeHandler = toNodeHandler(handler)
  const server = createServer((request, response) => {
    void nodeHandler(request, response)
  })
  server.listen(0, '127.0.0.1')
  const port = await listening(server, '127.0.0.1')
  const closeServer = (): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      server.close((error) => (error == null ? resolve() : reject(error)))
      server.closeAllConnections()
    })
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    notify: handler.notify,
    closeHandler: () => handler.close(),
    dispose: async () => {
      await handler.close()
      await closeServer()
    },
  }
}

export type MokeiSubscriptionsHTTPServer = RunningHTTPServer & {
  notify: {
    resourceUpdated: (uri: string) => void
    resourcesListChanged: () => void
  }
  endAllGracefully: () => Promise<void>
}

export async function startMokeiSubscriptionsHTTPServer(): Promise<MokeiSubscriptionsHTTPServer> {
  const inertReadable = new ReadableStream<ClientMessage>({})
  const inertWritable = new WritableStream<ServerMessage>({ write() {} })
  const eventsSource = new ContextServer({
    name: 'interop-subscriptions-durable-events',
    version: '1.0.0',
    protocolVersions: ['2026-07-28'],
    transport: new Transport<ClientMessage, ServerMessage>({
      stream: { readable: inertReadable, writable: inertWritable },
    }) as ServerTransport,
  })
  const hub = createSubscriptionHub({ events: eventsSource.events })

  const config = createMokeiSubscriptionConfig()
  const result = await serveHTTP({
    createServer: ({ transport, subscriptionHub, connectionID }) =>
      new ContextServer({ ...config, transport, subscriptionHub, connectionID }),
    subscriptionHub: hub,
    port: 0,
    hostname: '127.0.0.1',
  })
  const port = Number(new URL(result.server.url).port)

  return {
    url: `http://127.0.0.1:${port}/mcp`,
    notify: {
      resourceUpdated: (uri) => {
        eventsSource.events.emit('resourceUpdated', { uri })
      },
      resourcesListChanged: () => {
        eventsSource.events.emit('resourcesListChanged', undefined)
      },
    },
    endAllGracefully: () => hub.endAllGracefully(),
    dispose: async () => {
      await result.dispose()
      await hub.dispose()
      await eventsSource.dispose()
    },
  }
}

export async function startSDKMRTRHTTPServer(): Promise<RunningHTTPServer> {
  const handler = createMcpHandler(() => createSDKMRTRServer(), { legacy: 'reject' })
  const nodeHandler = toNodeHandler(handler)
  const server = createServer((request, response) => {
    void nodeHandler(request, response)
  })
  server.listen(0, '127.0.0.1')
  const port = await listening(server, '127.0.0.1')
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    dispose: async () => {
      await handler.close()
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error == null ? resolve() : reject(error)))
        server.closeAllConnections()
      })
    },
  }
}

export async function startSDKHTTPServer(): Promise<RunningHTTPServer> {
  const server = createServer((request, response) => {
    void (async () => {
      const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined })
      response.on('close', () => {
        void transport.close()
      })
      try {
        await createSDKServer().connect(transport)
        await transport.handleRequest(request, response)
      } catch (cause) {
        if (!response.headersSent) {
          response.writeHead(500).end(String(cause))
        }
      }
    })()
  })
  server.listen(0, '127.0.0.1')
  const port = await listening(server, '127.0.0.1')
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    dispose: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error == null ? resolve() : reject(error)))
        server.closeAllConnections()
      }),
  }
}
