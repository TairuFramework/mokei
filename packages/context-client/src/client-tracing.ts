import type { RequestID } from '@mokei/context-protocol'
import type { Context, Link, Span } from '@opentelemetry/api'
import { context, ROOT_CONTEXT, SpanKind, trace } from '@opentelemetry/api'
import { extractW3CTraceContext } from '@sozai/otel'

import { mcpMetricsEnabled, metricAttributes, recordMCPOperation } from './mcp-metrics.js'
import { isInputRequiredResult } from './mrtr.js'
import {
  capturePayload,
  type NetworkInfo,
  type PayloadCapture,
  requestAttributes,
  requestSpanName,
  responseAttributes,
  responseOutcome,
  settleAttributes,
} from './observation.js'
import { endSpanError, errorTypeOf, getMokeiTracer, resolveContentCapture } from './semconv.js'

export type TraceParentFrom = 'context' | 'meta'
export type TerminationReason = 'stopped' | 'lost'
export type ClientTracing = {
  contextID: string
  contextSpan?: Span
  payloads?: PayloadCapture
  getSessionID?: () => string | undefined
  getProtocolVersion?: () => string | undefined
  network?: NetworkInfo
  parentFrom?: TraceParentFrom
}
export type ExchangeSpan = {
  span: Span
  context: Context
  setID(id: RequestID): void
  succeed(result: unknown): void
  fail(errorType: string, message?: string): void
  failRPC(error: { code: number; message?: string }): void
}

export type StartIncomingParams = {
  method: string
  params: unknown
  id: RequestID
  meta?: Record<string, unknown>
}

type StartParams = {
  method: string
  params: unknown
  direction: 'client' | 'server'
  parent: Context
  links: Array<Link>
  id?: RequestID
  contextTraceID?: string
  traceAttributes?: Record<string, string>
  round?: number
}

type FinishParams = {
  errorType?: string
  message?: string
  statusCode?: string
  inputRequired?: boolean
}

export function createExchangeTracer(getBinding: () => ClientTracing | undefined) {
  const open = new Set<ExchangeSpan>()
  function start({
    method,
    params,
    direction,
    parent,
    links,
    id,
    contextTraceID,
    traceAttributes,
    round,
  }: StartParams): ExchangeSpan {
    const binding = getBinding()
    const span = getMokeiTracer('context-client').startSpan(
      requestSpanName(method, params),
      {
        kind: direction === 'client' ? SpanKind.CLIENT : SpanKind.SERVER,
        links,
        get attributes() {
          return {
            ...requestAttributes({
              method,
              params,
              id,
              direction,
              contextID: binding?.contextID,
              sessionID: binding?.getSessionID?.(),
              capture: resolveContentCapture(binding?.payloads),
              protocolVersion: binding?.getProtocolVersion?.(),
              network: binding?.network,
              traceAttributes,
              deferOperationName: true,
            }),
            ...(contextTraceID === undefined ? {} : { 'mokei.context.trace_id': contextTraceID }),
          }
        },
      },
      parent,
    )
    let settled = false
    const startedAt = performance.now()
    function finish({ errorType, message, statusCode, inputRequired = false }: FinishParams) {
      settled = true
      open.delete(exchange)
      if (mcpMetricsEnabled())
        recordMCPOperation({
          side: direction,
          durationS: (performance.now() - startedAt) / 1000,
          attributes: metricAttributes({
            ...requestAttributes({
              method,
              params,
              direction,
              capture: 'off',
              protocolVersion: binding?.getProtocolVersion?.(),
              network: binding?.network,
            }),
            ...(errorType === undefined ? {} : { 'error.type': errorType }),
            ...(statusCode === undefined ? {} : { 'rpc.response.status_code': statusCode }),
          }),
        })
      if (statusCode !== undefined) span.setAttribute('rpc.response.status_code', statusCode)
      span.setAttributes(
        settleAttributes({
          method,
          inputRequired,
          round: round ?? (inputRequired ? 0 : undefined),
        }),
      )
      if (errorType === undefined) span.end()
      else
        endSpanError({
          span,
          errorType,
          message,
          capture: resolveContentCapture(binding?.payloads),
        })
    }
    const exchange: ExchangeSpan = {
      span,
      context: trace.setSpan(parent, span),
      setID(id) {
        if (!settled) span.setAttribute('jsonrpc.request.id', String(id))
      },
      succeed(result) {
        if (settled) return
        if (span.isRecording()) {
          const capture = resolveContentCapture(binding?.payloads)
          const captured = capturePayload(result, capture)
          span.setAttributes(responseAttributes(method, result, capture))
          span.addEvent(
            'mcp.response',
            captured === undefined
              ? {}
              : {
                  'mokei.mcp.response': captured.payload,
                  ...(captured.truncated ? { 'mokei.payload.truncated': true } : {}),
                },
          )
        }
        const outcome = responseOutcome({ result }, direction)
        finish({
          errorType: outcome.error ? outcome.errorType : undefined,
          inputRequired: isInputRequiredResult(result),
        })
      },
      fail(errorType, message) {
        if (!settled) finish({ errorType, message })
      },
      failRPC(error) {
        if (settled) return
        const outcome = responseOutcome(
          { error },
          direction,
          resolveContentCapture(binding?.payloads),
        )
        if (outcome.error)
          finish({
            errorType: outcome.errorType,
            message: outcome.message,
            statusCode: outcome.statusCode,
          })
        else finish({ statusCode: outcome.statusCode })
      },
    }
    open.add(exchange)
    return exchange
  }
  return {
    startOutgoing(
      method: string,
      params: unknown,
      options?: {
        links?: Array<Link>
        traceAttributes?: Record<string, string>
        round?: number
      },
    ): ExchangeSpan {
      const binding = getBinding()
      let parent = context.active()
      const active = trace.getSpan(parent)
      const links = [...(options?.links ?? [])]
      let contextTraceID: string | undefined
      if (binding?.contextSpan !== undefined) {
        const bound = binding.contextSpan.spanContext()
        if (active === undefined) parent = trace.setSpan(parent, binding.contextSpan)
        else if (
          active.spanContext().spanId !== bound.spanId ||
          active.spanContext().traceId !== bound.traceId
        ) {
          links.push({ context: bound })
          contextTraceID = bound.traceId
        }
      }
      return start({
        method,
        params,
        direction: 'client',
        parent,
        links,
        contextTraceID,
        traceAttributes: options?.traceAttributes,
        round: options?.round,
      })
    },
    recordLocalFailure(params: {
      method: string
      params: unknown
      links: Array<Link>
      traceAttributes?: Record<string, string>
      round: number
      error: unknown
      errorType?: string
    }): void {
      const toolName =
        params.params !== null &&
        typeof params.params === 'object' &&
        typeof (params.params as { name?: unknown }).name === 'string'
          ? (params.params as { name: string }).name
          : undefined
      const span = getMokeiTracer('context-client').startSpan(
        toolName === undefined ? 'execute_tool' : `execute_tool ${toolName}`,
        {
          kind: SpanKind.INTERNAL,
          links: params.links,
          attributes: {
            'gen_ai.operation.name': 'execute_tool',
            ...(toolName === undefined ? {} : { 'gen_ai.tool.name': toolName }),
            'mokei.mcp.round': params.round,
            ...params.traceAttributes,
          },
        },
        context.active(),
      )
      endSpanError({
        span,
        errorType: params.errorType ?? errorTypeOf(params.error),
        message: params.error instanceof Error ? params.error.message : String(params.error),
        capture: resolveContentCapture(getBinding()?.payloads),
      })
    },
    startIncoming({ method, params, id, meta }: StartIncomingParams): ExchangeSpan {
      const binding = getBinding()
      const bound = binding?.contextSpan
      const contextParent = bound === undefined ? ROOT_CONTEXT : trace.setSpan(ROOT_CONTEXT, bound)
      const remote = meta === undefined ? undefined : extractW3CTraceContext(meta)
      const remoteContext = remote === undefined ? undefined : trace.getSpanContext(remote)
      if (binding?.parentFrom === 'meta' && remote !== undefined && remoteContext !== undefined) {
        return start({
          method,
          params,
          direction: 'server',
          parent: remote,
          links: bound === undefined ? [] : [{ context: bound.spanContext() }],
          id,
        })
      }
      return start({
        method,
        params,
        direction: 'server',
        parent: contextParent,
        links: remoteContext === undefined ? [] : [{ context: remoteContext }],
        id,
      })
    },
    settleAll(reason: TerminationReason): void {
      for (const exchange of open) exchange.fail(`context.${reason}`)
    },
  }
}
