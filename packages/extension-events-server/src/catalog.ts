import {
  EVENTS_ERROR,
  type EventOccurrence,
  type EventType,
  INVALID_PARAMS,
  inferSchemaDraft,
} from '@mokei/context-protocol'
import { RPCError } from '@mokei/context-rpc'
import type { RequestAuth } from '@mokei/context-server'
import { EventEmitter, type EventsSource } from '@sozai/event'
import { createRuntime } from '@sozai/runtime'
import { createValidator, type Schema, type Validator } from '@sozai/schema'

import { createMemoryEventStore, type EventStore } from './store.js'

export type EventTypeDelivery = 'poll' | 'push'

export type EventTypeDefinition = {
  name: string
  description: string
  inputSchema: Schema
  payloadSchema: Schema
  delivery?: ReadonlyArray<EventTypeDelivery>
  matches?(args: Record<string, unknown>, data: Record<string, unknown>): boolean
  authorize?(args: Record<string, unknown>, auth: RequestAuth | undefined): void | Promise<void>
}

export type EmitOptions = { eventId?: string; timestamp?: string }

export type EventCatalogEvents = { listChanged: undefined; removed: string }

export type EventCatalog = {
  emit(name: string, data: Record<string, unknown>, options?: EmitOptions): Promise<EventOccurrence>
  define(type: EventTypeDefinition): void
  remove(name: string): void
  list(): ReadonlyArray<EventType>
  get(name: string): EventTypeDefinition | undefined
  store: EventStore
  events: EventsSource<EventCatalogEvents>
  validateArguments(name: string, args: Record<string, unknown>): Record<string, unknown>
}

export type CreateEventCatalogParams = {
  types: ReadonlyArray<EventTypeDefinition>
  store?: EventStore
}

const DEFAULT_DELIVERY: ReadonlyArray<EventTypeDelivery> = ['poll', 'push']

type Entry = {
  definition: EventTypeDefinition
  type: EventType
  validateArguments: Validator<Record<string, unknown>>
  validatePayload: Validator<Record<string, unknown>>
}

const SCHEMA_KEYWORDS = new Set([
  'additionalItems',
  'additionalProperties',
  'contains',
  'contentSchema',
  'else',
  'if',
  'items',
  'not',
  'propertyNames',
  'then',
  'unevaluatedItems',
  'unevaluatedProperties',
])

const SCHEMA_ARRAYS = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems'])

const SCHEMA_MAPS = new Set([
  '$defs',
  'definitions',
  'dependencies',
  'dependentSchemas',
  'patternProperties',
  'properties',
])

function hasHeaderAnnotation(schema: unknown): boolean {
  if (schema == null || typeof schema !== 'object' || Array.isArray(schema)) {
    return false
  }
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'x-mcp-header') {
      return true
    }
    if (value == null || typeof value !== 'object') {
      continue
    }
    const nested = SCHEMA_KEYWORDS.has(key)
      ? Array.isArray(value)
        ? value
        : [value]
      : SCHEMA_ARRAYS.has(key)
        ? Array.isArray(value)
          ? value
          : []
        : SCHEMA_MAPS.has(key) && !Array.isArray(value)
          ? Object.values(value)
          : []
    if (nested.some(hasHeaderAnnotation)) {
      return true
    }
  }
  return false
}

function createEntry(definition: EventTypeDefinition): Entry {
  const { name, description, inputSchema, payloadSchema } = definition
  const delivery = definition.delivery ?? DEFAULT_DELIVERY
  if (delivery.length === 0) {
    throw new Error(`Event type ${name} must support at least one delivery`)
  }
  for (const mode of delivery) {
    if (mode !== 'poll' && mode !== 'push') {
      throw new Error(
        `Event type ${name} has unsupported delivery ${String(mode)}: only poll and push are served, not webhook`,
      )
    }
  }
  if (hasHeaderAnnotation(inputSchema)) {
    throw new Error(`Event type ${name} inputSchema must not carry x-mcp-header annotations`)
  }
  return {
    definition,
    type: {
      name,
      description,
      delivery: [...delivery],
      inputSchema: inputSchema as EventType['inputSchema'],
      payloadSchema: payloadSchema as EventType['payloadSchema'],
    },
    validateArguments: createValidator<Schema, Record<string, unknown>>(inputSchema, {
      draft: inferSchemaDraft(inputSchema),
      strict: false,
    }),
    validatePayload: createValidator<Schema, Record<string, unknown>>(payloadSchema, {
      draft: inferSchemaDraft(payloadSchema),
      strict: false,
    }),
  }
}

function toIssues(issues: ReadonlyArray<{ message: string; path?: ReadonlyArray<unknown> }>) {
  return issues.map((issue) => ({ message: issue.message, path: issue.path }))
}

export function createEventCatalog(params: CreateEventCatalogParams): EventCatalog {
  const store = params.store ?? createMemoryEventStore()
  const runtime = createRuntime()
  const entries = new Map<string, Entry>()
  const emitter = new EventEmitter<EventCatalogEvents>()

  for (const definition of params.types) {
    entries.set(definition.name, createEntry(definition))
  }

  const listChanged = (): void => emitter.fire('listChanged')

  const getEntry = (name: string): Entry => {
    const entry = entries.get(name)
    if (entry == null) {
      throw new RPCError({ code: EVENTS_ERROR.NOT_FOUND, message: `Unknown event type ${name}` })
    }
    return entry
  }

  return {
    store,

    async emit(name, data, options = {}) {
      const entry = entries.get(name)
      if (entry == null) {
        throw new Error(`Cannot emit unknown event type ${name}`)
      }
      const validated = entry.validatePayload(data)
      if (validated.issues != null) {
        const details = validated.issues.map((issue) => issue.message).join('; ')
        throw new Error(`Invalid payload for event type ${name}: ${details}`)
      }
      const occurrence: EventOccurrence = {
        eventId: options.eventId ?? runtime.getRandomID(),
        name,
        timestamp: options.timestamp ?? new Date().toISOString(),
        data,
      }
      await store.append(occurrence)
      return occurrence
    },

    define(definition) {
      entries.set(definition.name, createEntry(definition))
      listChanged()
    },

    remove(name) {
      if (!entries.delete(name)) {
        return
      }
      emitter.fire('removed', name)
      try {
        const purged = store.purge?.(name)
        if (purged != null) {
          purged.catch(() => {})
        }
      } catch {}
      listChanged()
    },

    list() {
      return Array.from(entries.values(), (entry) => entry.type)
    },

    get(name) {
      return entries.get(name)?.definition
    },

    get events() {
      return emitter
    },

    validateArguments(name, args) {
      const validated = getEntry(name).validateArguments(args)
      if (validated.issues != null) {
        throw new RPCError({
          code: INVALID_PARAMS,
          message: `Invalid arguments for event type ${name}`,
          data: { issues: toIssues(validated.issues) },
        })
      }
      return validated.value
    },
  }
}
