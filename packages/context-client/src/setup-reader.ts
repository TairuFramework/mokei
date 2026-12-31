import type {
  ClientCapabilities,
  ClientMessage,
  DiscoverResult,
  Implementation,
  InitializeResult,
  LoggingLevel,
  ProtocolDefinition,
  ProtocolVersion,
  RequestID,
  ServerMessage,
} from '@mokei/context-protocol'
import { discoverResult, type ErrorResponse, INVALID_REQUEST } from '@mokei/context-protocol'
import { RequestTimeoutError, RPCError, TransportClosedError } from '@mokei/context-rpc'
import { withActiveContext } from '@sozai/otel'
import { createValidator } from '@sozai/schema'

import type { ExchangeSpan } from './client-tracing.js'
import { currentTraceMeta } from './trace.js'

const validateDiscoverResult = createValidator(discoverResult)

export type SetupIO = {
  trace?: (method: string, id: RequestID, params: unknown) => ExchangeSpan

  allocateID(): RequestID

  write(message: ClientMessage): Promise<void>

  takeBuffered(matches: (message: ServerMessage) => boolean): ServerMessage | undefined

  readNextFrame(): Promise<ReadableStreamReadResult<ServerMessage>>

  handBackFrame(message: ServerMessage): void
}

type TraceExchangeParams<T> = {
  method: string
  id: RequestID
  params: unknown
  run: () => Promise<T>
}

export type SetupReaderParams = { io: SetupIO; setupTimeout: number }

export class SetupReader {
  #io: SetupIO
  #setupTimeout: number

  constructor(params: SetupReaderParams) {
    this.#io = params.io
    this.#setupTimeout = params.setupTimeout
  }

  #setupDeadline(method: string): Promise<never> {
    const timeoutMs = this.#setupTimeout
    const deadline = AbortSignal.timeout(timeoutMs)
    const promise = new Promise<never>((_resolve, reject) => {
      const fail = () => {
        return reject(
          new RequestTimeoutError({
            message: `Server did not respond to ${method} request within ${timeoutMs}ms`,
          }),
        )
      }
      if (deadline.aborted) {
        fail()
      } else {
        deadline.addEventListener('abort', fail, { once: true })
      }
    })
    promise.catch(() => {})
    return promise
  }

  async #readMatching(
    matches: (message: ServerMessage) => boolean,
    deadline: Promise<never>,
    label: string,
  ): Promise<ServerMessage> {
    while (true) {
      const buffered = this.#io.takeBuffered(matches)
      if (buffered != null) {
        return buffered
      }
      const next = await Promise.race([this.#io.readNextFrame(), deadline])
      if (next.done) {
        throw new TransportClosedError({ message: `Server closed the connection during ${label}` })
      }
      this.#io.handBackFrame(next.value)
    }
  }

  async #traceExchange<T extends { result: unknown }>({
    method,
    id,
    params,
    run,
  }: TraceExchangeParams<T>): Promise<T> {
    const exchange = this.#io.trace?.(method, id, params)
    const execute = async () => {
      try {
        const result = await run()
        exchange?.succeed(result.result)
        return result
      } catch (cause) {
        exchange?.fail(
          cause instanceof RequestTimeoutError
            ? 'cancelled'
            : cause instanceof TransportClosedError
              ? 'context.lost'
              : cause instanceof RPCError
                ? String(cause.code)
                : '_OTHER',
          cause instanceof Error ? cause.message : String(cause),
        )
        throw cause
      }
    }
    return exchange === undefined ? execute() : withActiveContext(exchange.context, execute)
  }

  async driveInitialize(request: {
    protocolVersion: ProtocolVersion
    clientInfo: Implementation
    capabilities: ClientCapabilities
  }): Promise<{ result: InitializeResult; negotiatedRevision: ProtocolVersion }> {
    const id = this.#io.allocateID()
    const params = {
      capabilities: request.capabilities,
      clientInfo: request.clientInfo,
      protocolVersion: request.protocolVersion,
    }
    return this.#traceExchange({
      method: 'initialize',
      id,
      params,
      run: async () => {
        const trace = currentTraceMeta()
        await this.#io.write({
          jsonrpc: '2.0',
          id,
          method: 'initialize',
          params: {
            ...(trace.traceparent == null ? {} : { _meta: { ...trace } }),
            ...params,
          },
        } as ClientMessage)
        const deadline = this.#setupDeadline('initialize')
        const message = await this.#readMatching(
          (candidate) => candidate.id === id,
          deadline,
          'initialize',
        )
        if ('error' in message) {
          throw RPCError.fromResponse(message as ErrorResponse)
        }
        const result = message.result as InitializeResult
        return { result, negotiatedRevision: result.protocolVersion as ProtocolVersion }
      },
    })
  }

  async driveDiscover(request: {
    protocol: ProtocolDefinition
    clientInfo: Implementation
    capabilities: ClientCapabilities
    logLevel?: LoggingLevel
  }): Promise<{ result: DiscoverResult; negotiatedRevision: ProtocolVersion }> {
    const { protocol } = request
    const id = this.#io.allocateID()
    const params = protocol.decorateRequest(
      {},
      {
        capabilities: request.capabilities,
        clientInfo: request.clientInfo,
        logLevel: request.logLevel,
      },
    ) as Record<string, unknown>
    return this.#traceExchange({
      method: 'server/discover',
      id,
      params,
      run: async () => {
        const trace = currentTraceMeta()
        await this.#io.write({
          jsonrpc: '2.0',
          id,
          method: 'server/discover',
          params: {
            ...params,
            ...(trace.traceparent == null
              ? {}
              : { _meta: { ...(params._meta as Record<string, unknown>), ...trace } }),
          },
        } as ClientMessage)
        const deadline = this.#setupDeadline('server/discover')
        const message = await this.#readMatching(
          (candidate) => candidate.id === id,
          deadline,
          'server/discover',
        )
        if ('error' in message) {
          throw RPCError.fromResponse(message as ErrorResponse)
        }
        const discovered = validateDiscoverResult(message.result)
        if (discovered.issues != null) {
          throw new RPCError({ code: INVALID_REQUEST, message: 'Invalid server/discover result' })
        }
        return { result: discovered.value, negotiatedRevision: protocol.version }
      },
    })
  }
}
