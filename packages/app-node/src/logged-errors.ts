import type { LogRecord, Sink } from '@logtape/logtape'
import { capturePayload, type PayloadCapture, resolveContentCapture } from '@mokei/context-client'
import { toJSONValue } from '@sozai/json'

const UNRENDERABLE = '[unrenderable]'

type MapErrorsParams = {
  value: unknown
  mapError: (error: Error, ancestors: Set<object>) => unknown
  ancestors: Set<object>
}

export type CaptureLoggedErrorsParams = {
  record: LogRecord
  payloads: PayloadCapture | undefined
  describe?: boolean
}

export type CaptureSinkErrorsParams = {
  sink: Sink
  payloads: PayloadCapture | undefined
}

function hasToJSON(value: object): value is { toJSON: () => unknown } {
  return 'toJSON' in value && typeof value.toJSON === 'function'
}

function readChildren(value: object): Array<unknown> {
  if (ArrayBuffer.isView(value)) return []
  const children = Object.keys(value).map((key): unknown => {
    try {
      return Reflect.get(value, key)
    } catch {
      return undefined
    }
  })
  if (value instanceof Map) children.push(...value.keys(), ...value.values())
  if (value instanceof Set) children.push(...value)
  if (hasToJSON(value)) {
    try {
      children.push(value.toJSON())
    } catch {}
  }
  return children
}

function containsError(value: unknown, seen: Set<object> = new Set()): boolean {
  if (typeof value !== 'object' || value === null || seen.has(value)) return false
  if (value instanceof Error) return true
  seen.add(value)
  return readChildren(value).some((child) => containsError(child, seen))
}

function mapErrors(params: MapErrorsParams): unknown {
  const { value, mapError, ancestors } = params
  if (typeof value !== 'object' || value === null || !containsError(value)) return value
  if (ancestors.has(value)) return '[circular]'
  ancestors.add(value)
  const mapChild = (child: unknown) => mapErrors({ value: child, mapError, ancestors })
  try {
    if (value instanceof Error) return mapError(value, ancestors)
    if (Array.isArray(value)) return value.map(mapChild)
    if (value instanceof Map) {
      return new Map(Array.from(value, ([key, entry]) => [mapChild(key), mapChild(entry)]))
    }
    if (value instanceof Set) return new Set(Array.from(value, mapChild))
    if (hasToJSON(value)) return mapChild(value.toJSON())
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, mapChild(entry)]))
  } catch {
    return UNRENDERABLE
  } finally {
    ancestors.delete(value)
  }
}

function describeError(error: Error, ancestors: Set<object>): Record<string, unknown> {
  const { name, message, stack, cause } = error
  const properties = Object.entries({
    ...(cause === undefined ? {} : { cause }),
    ...(error instanceof AggregateError ? { errors: error.errors } : {}),
    ...error,
  }).map(([key, value]) => [key, mapErrors({ value, mapError: describeError, ancestors })])
  return { name, message, stack, ...Object.fromEntries(properties) }
}

export function captureLoggedErrors(params: CaptureLoggedErrorsParams): LogRecord {
  const { record, describe = false } = params
  const capture = resolveContentCapture(params.payloads)

  const captureError = (error: Error): Record<string, unknown> => {
    const { name } = error
    if (capturePayload(null, capture) === undefined) return { name }
    const source = describe ? describeError(error, new Set([error])) : error
    const captured = capturePayload(toJSONValue(source), capture)
    if (captured === undefined) return { name }
    if (captured.truncated) return { name, payload: captured.payload, truncated: true }
    const properties: unknown = JSON.parse(captured.payload)
    return typeof properties === 'object' && properties !== null
      ? { name, ...properties }
      : { name, payload: captured.payload }
  }

  const captureValue = (value: unknown) => {
    return mapErrors({ value, mapError: captureError, ancestors: new Set() })
  }
  return {
    ...record,
    message: record.message.map(captureValue),
    properties: Object.fromEntries(
      Object.entries(record.properties).map(([key, value]) => [key, captureValue(value)]),
    ),
  }
}

export function captureSinkErrors(params: CaptureSinkErrorsParams): Sink {
  const { sink, payloads } = params
  return (record) => sink(captureLoggedErrors({ record, payloads, describe: true }))
}
