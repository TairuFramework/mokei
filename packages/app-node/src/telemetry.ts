import type { StoreProvider } from '@hozon/db'
import type { LogLevel, LogRecord, Sink } from '@logtape/logtape'
import type { PayloadCapture } from '@mokei/context-client'
import { context, metrics, trace } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http'
import { resourceFromAttributes } from '@opentelemetry/resources'
import { MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics'
import { BatchSpanProcessor, type SpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace'
import { raceAttempt, settleSequential, TimeoutInterruption } from '@sozai/async'
import { getConsoleSink, isSetup, reset, setup } from '@sozai/log'
import { createFileSink } from '@tejika/log'

import { captureSinkErrors } from './logged-errors.js'
import { LocalTraceRecorder, type TraceRecorderEvent } from './trace-recorder.js'

let installed = false
const EXPORT_TIMEOUT_MS = 10_000

async function shutdownProvider(provider: { shutdown(): Promise<void> }): Promise<void> {
  try {
    const shutdown = provider.shutdown()
    await raceAttempt({ fn: () => shutdown, timeoutMs: EXPORT_TIMEOUT_MS })
  } catch (error) {
    if (error instanceof TimeoutInterruption) {
      throw new Error(`Telemetry shutdown timed out after ${EXPORT_TIMEOUT_MS}ms`, { cause: error })
    }
    throw error
  }
}

function getMetricsEndpoint(otlp: { endpoint: string; metricsEndpoint?: string }): string | null {
  if (otlp.metricsEndpoint != null) return otlp.metricsEndpoint
  return otlp.endpoint.endsWith('/v1/traces')
    ? `${otlp.endpoint.slice(0, -'/v1/traces'.length)}/v1/metrics`
    : null
}

export type MokeiTelemetryParams = {
  provider: StoreProvider
  onEvent?: (event: TraceRecorderEvent) => void
  hasListeners?: (type: TraceRecorderEvent['type']) => boolean
  flushIntervalMs?: number
  service?: { name?: string; version?: string }
  otlp?: { endpoint: string; metricsEndpoint?: string; headers?: Record<string, string> }
  logs?: { level?: LogLevel; file?: boolean }
  reportCategories?: ReadonlyArray<ReadonlyArray<string>>
  payloads?: PayloadCapture
}

export type MokeiTelemetry = { recorder: LocalTraceRecorder; dispose(): Promise<void> }

export function setupMokeiTelemetry(params: MokeiTelemetryParams): MokeiTelemetry {
  if (installed) throw new Error('Flow telemetry was already installed in this process')
  if (isSetup()) throw new Error('Logging is already configured')
  const metricsEndpoint = params.otlp ? getMetricsEndpoint(params.otlp) : null
  const registry: unknown = Reflect.get(globalThis, Symbol.for('opentelemetry.js.api.1'))
  if (typeof registry === 'object' && registry !== null) {
    if ('trace' in registry && registry.trace != null) {
      throw new Error('A global tracer provider is already registered')
    }
    if ('context' in registry && registry.context != null) {
      throw new Error('A global context manager is already registered')
    }
    if (metricsEndpoint != null && 'metrics' in registry && registry.metrics != null) {
      throw new Error('A global meter provider is already registered')
    }
  }

  const rollback: Array<() => void | Promise<void>> = []
  try {
    const recorder = new LocalTraceRecorder({
      provider: params.provider,
      onEvent: params.onEvent,
      hasListeners: params.hasListeners,
      flushIntervalMs: params.flushIntervalMs,
      reportCategories: params.reportCategories,
      payloads: params.payloads,
    })
    const processors: Array<SpanProcessor> = [recorder]
    rollback.push(() => recorder.shutdown())
    if (params.otlp) {
      const processor = new BatchSpanProcessor({
        exporter: new OTLPTraceExporter({
          url: params.otlp.endpoint,
          headers: params.otlp.headers,
          timeoutMillis: EXPORT_TIMEOUT_MS,
        }),
        exportTimeoutMillis: EXPORT_TIMEOUT_MS,
      })
      processors.push(processor)
      rollback.push(() => processor.shutdown())
    }
    const resource = resourceFromAttributes({
      'service.name': params.service?.name ?? 'mokei',
      ...(params.service?.version == null ? {} : { 'service.version': params.service.version }),
    })
    const provider = new TracerProvider({
      resource,
      spanProcessors: processors,
    })
    rollback.length = 0
    rollback.push(() => recorder.shutdown())
    rollback.push(() => shutdownProvider(provider))
    let meterProvider: MeterProvider | undefined
    if (params.otlp && metricsEndpoint != null) {
      meterProvider = new MeterProvider({
        resource,
        readers: [
          new PeriodicExportingMetricReader({
            exporter: new OTLPMetricExporter({
              url: metricsEndpoint,
              headers: params.otlp.headers,
              timeoutMillis: EXPORT_TIMEOUT_MS,
            }),
            exportTimeoutMillis: EXPORT_TIMEOUT_MS,
          }),
        ],
      })
      const registered = meterProvider
      rollback.push(() => shutdownProvider(registered))
    }
    const manager = new AsyncLocalStorageContextManager()
    let contextRegistered = false
    rollback.push(() => {
      if (contextRegistered) context.disable()
      else manager.disable()
    })
    manager.enable()
    if (!context.setGlobalContextManager(manager)) {
      throw new Error('Failed to register the global context manager')
    }
    contextRegistered = true
    if (!trace.setGlobalTracerProvider(provider)) {
      throw new Error('Failed to register the global tracer provider')
    }
    installed = true
    rollback.push(() => trace.disable())
    if (meterProvider) {
      if (!metrics.setGlobalMeterProvider(meterProvider)) {
        throw new Error('Failed to register the global meter provider')
      }
      rollback.push(() => metrics.disable())
    }

    const { payloads } = params
    const sinks: Record<string, Sink> = {
      capture: recorder.sink,
      errors: captureSinkErrors({ sink: getConsoleSink(), payloads }),
    }
    const rootSinks = ['capture']
    if (params.logs?.file !== false) {
      const file = createFileSink({ app: 'mokei', name: 'mokei', rotate: 'daily' })
      const write = captureSinkErrors({ sink: file, payloads })
      let disposed = false
      const disposeFile = (): void => {
        if (disposed) return
        disposed = true
        const dispose: unknown = Reflect.get(file, Symbol.dispose)
        if (typeof dispose === 'function') dispose.call(file)
      }
      sinks.file = Object.assign((record: LogRecord) => write(record), {
        [Symbol.dispose]: disposeFile,
      })
      rollback.push(disposeFile)
      rootSinks.push('file')
    }
    rollback.push(reset)
    setup({
      sinks,
      loggers: [
        { category: [], lowestLevel: params.logs?.level ?? 'info', sinks: rootSinks },
        {
          category: ['mokei', 'mcp', 'notification'],
          lowestLevel: 'debug',
          sinks: ['capture'],
          parentSinks: 'override',
        },
        { category: ['logtape', 'meta'], lowestLevel: 'error', sinks: [] },
        ...[['mokei', 'trace-recorder'], ...(params.reportCategories ?? [])].map((category) => ({
          category: [...category],
          lowestLevel: 'error' as const,
          sinks: ['errors'],
        })),
        { category: ['hozon'], lowestLevel: 'error', sinks: ['errors'] },
      ],
    })
    let disposal: Promise<void> | undefined
    return {
      recorder,
      dispose() {
        disposal ??= settleSequential(
          [
            () => provider.forceFlush({ timeoutMillis: EXPORT_TIMEOUT_MS }),
            ...(meterProvider ? [() => shutdownProvider(meterProvider)] : []),
            () => shutdownProvider(provider),
            () => recorder.shutdown(),
            reset,
            () => trace.disable(),
            () => metrics.disable(),
            () => context.disable(),
          ],
          'Failed to dispose mokei telemetry',
        )
        return disposal
      },
    }
  } catch (error) {
    for (const cleanup of rollback.reverse()) {
      try {
        const completion = cleanup()
        if (completion) void completion.catch(() => {})
      } catch {}
    }
    throw error
  }
}
