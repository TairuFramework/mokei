import {
  EVENTS_ERROR,
  type EventOccurrence,
  type EventType,
  INVALID_PARAMS,
  inferSchemaDraft,
} from '@mokei/context-protocol'
import { RPCError } from '@mokei/context-rpc'
import type { RequestAuth } from '@mokei/context-server'
import { createRuntime } from '@sozai/runtime'
import { createValidator, type Schema, type Validator } from '@sozai/schema'

import { createMemoryEventStore, type EventStore } from './store.js'

/** Delivery mechanisms served this round: webhook delivery is not supported. */
export type EventTypeDelivery = 'poll' | 'push'

export type EventTypeDefinition = {
  name: string
  description: string
  inputSchema: Schema
  payloadSchema: Schema
  /** Default both `poll` and `push`. */
  delivery?: ReadonlyArray<EventTypeDelivery>
  /** Whether an occurrence matches a subscriber's arguments. Default: always. */
  matches?(args: Record<string, unknown>, data: Record<string, unknown>): boolean
  /** Authorize a subscriber; throw RPCError Forbidden to refuse. Default: allow. */
  authorize?(args: Record<string, unknown>, auth: RequestAuth | undefined): void | Promise<void>
}

export type EmitOptions = { eventId?: string; timestamp?: string }

export type EventCatalog = {
  /** Validate `data` against the type's `payloadSchema` and append an occurrence to the store. */
  emit(name: string, data: Record<string, unknown>, options?: EmitOptions): Promise<EventOccurrence>
  /** Add or replace an event type; fires list_changed. */
  define(type: EventTypeDefinition): void
  /**
   * Remove an event type; fires removed, purges the store's retained events for it (when the store
   * implements `purge`), then fires list_changed. Unknown names are ignored. A purge failure is
   * swallowed: removal has already happened and has no error channel. An asynchronous purge is not
   * awaited, so a `define` and `emit` of the same name right after `remove` can race it: such an
   * event may be purged too.
   */
  remove(name: string): void
  list(): ReadonlyArray<EventType>
  get(name: string): EventTypeDefinition | undefined
  readonly store: EventStore
  onListChanged(listener: () => void): () => void
  onRemoved(listener: (name: string) => void): () => void
  /** Validate subscription arguments; throws RPCError `INVALID_PARAMS` (or `NotFound`). */
  validateArguments(name: string, args: Record<string, unknown>): Record<string, unknown>
}

export type CreateEventCatalogParams = {
  types: ReadonlyArray<EventTypeDefinition>
  /** Default `createMemoryEventStore()`. */
  store?: EventStore
}

const DEFAULT_DELIVERY: ReadonlyArray<EventTypeDelivery> = ['poll', 'push']

type Entry = {
  definition: EventTypeDefinition
  type: EventType
  validateArguments: Validator<Record<string, unknown>>
  validatePayload: Validator<Record<string, unknown>>
}

/** Keywords whose value is one schema. */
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

/** Keywords whose value is an array of schemas. */
const SCHEMA_ARRAYS = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems'])

/** Keywords whose value maps names to schemas. */
const SCHEMA_MAPS = new Set([
  '$defs',
  'definitions',
  'dependencies',
  'dependentSchemas',
  'patternProperties',
  'properties',
])

/**
 * Whether a schema carries an `x-mcp-header` keyword anywhere. Only schema-bearing keywords are
 * walked: property names, and data keywords such as `const`, `default`, `examples` and `enum`, are
 * not schemas. `items` may be one schema or (draft-07) an array of them; a `dependencies` entry
 * may be a property-name array, which holds no schema.
 */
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

/**
 * Plain `{message, path}` copies of validation issues for `RPCError.data`. Not redundant: the
 * issues are `Error` instances whose `message` is not enumerable and whose `path` is a getter, so
 * they serialize as `{}` on the wire.
 */
function toIssues(issues: ReadonlyArray<{ message: string; path?: ReadonlyArray<unknown> }>) {
  return issues.map((issue) => ({ message: issue.message, path: issue.path }))
}

/**
 * Create an event catalog: the event types a server offers and `emit` to record occurrences in
 * the store. Every `inputSchema` is checked to carry no `x-mcp-header` annotation.
 */
export function createEventCatalog(params: CreateEventCatalogParams): EventCatalog {
  const store = params.store ?? createMemoryEventStore()
  const runtime = createRuntime()
  const entries = new Map<string, Entry>()
  const listChangedListeners = new Set<() => void>()
  const removedListeners = new Set<(name: string) => void>()

  for (const definition of params.types) {
    entries.set(definition.name, createEntry(definition))
  }

  const listChanged = (): void => {
    for (const listener of listChangedListeners) {
      listener()
    }
  }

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
      for (const listener of removedListeners) {
        listener(name)
      }
      // A re-defined type must not replay the removed definition's events to old cursors.
      try {
        const purged = store.purge?.(name)
        if (purged != null) {
          purged.catch(() => {})
        }
      } catch {
        // See `remove` on EventCatalog: removal already happened.
      }
      listChanged()
    },

    list() {
      return Array.from(entries.values(), (entry) => entry.type)
    },

    get(name) {
      return entries.get(name)?.definition
    },

    onListChanged(listener) {
      listChangedListeners.add(listener)
      return () => {
        listChangedListeners.delete(listener)
      }
    },

    onRemoved(listener) {
      removedListeners.add(listener)
      return () => {
        removedListeners.delete(listener)
      }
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
