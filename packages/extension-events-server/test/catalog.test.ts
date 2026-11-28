import { EVENTS_ERROR, INVALID_PARAMS } from '@mokei/context-protocol'
import { RPCError } from '@mokei/context-rpc'
import type { Schema } from '@sozai/schema'
import { describe, expect, test, vi } from 'vitest'

import { createEventCatalog, type EventTypeDefinition } from '../src/catalog.js'
import { createMemoryEventStore } from '../src/store.js'

const orderCreated: EventTypeDefinition = {
  name: 'order.created',
  description: 'An order was created.',
  inputSchema: {
    type: 'object',
    properties: { customer: { type: 'string' } },
    required: ['customer'],
    additionalProperties: false,
  },
  payloadSchema: {
    type: 'object',
    properties: { orderId: { type: 'string' } },
    required: ['orderId'],
  },
}

function catchError(fn: () => unknown): unknown {
  try {
    fn()
  } catch (error) {
    return error
  }
  return null
}

describe('createEventCatalog', () => {
  test('emit validates payload and throws on mismatch', async () => {
    const catalog = createEventCatalog({ types: [orderCreated] })
    await expect(catalog.emit('order.created', { orderId: 42 })).rejects.toThrow()
    await expect(catalog.emit('missing.event', { orderId: 'a' })).rejects.toThrow()
    expect(await catalog.store.head('order.created')).toBeNull()
  })

  test('emit generates unique eventId and ISO timestamp', async () => {
    const store = createMemoryEventStore()
    const catalog = createEventCatalog({ types: [orderCreated], store })
    expect(catalog.store).toBe(store)
    const first = await catalog.emit('order.created', { orderId: 'a' })
    const second = await catalog.emit('order.created', { orderId: 'b' })
    expect(first.name).toBe('order.created')
    expect(first.data).toEqual({ orderId: 'a' })
    expect(first.eventId).not.toBe(second.eventId)
    expect(new Date(first.timestamp).toISOString()).toBe(first.timestamp)
    expect('cursor' in first).toBe(false)

    const custom = await catalog.emit(
      'order.created',
      { orderId: 'c' },
      { eventId: 'custom', timestamp: '2026-01-01T00:00:00.000Z' },
    )
    expect(custom.eventId).toBe('custom')
    expect(custom.timestamp).toBe('2026-01-01T00:00:00.000Z')

    const stored = await store.read({ name: 'order.created', after: null, limit: 10 })
    expect(stored.events.map((event) => event.eventId)).toEqual([
      first.eventId,
      second.eventId,
      'custom',
    ])
  })

  test('inputSchema with x-mcp-header is rejected', () => {
    const schemas = [
      { type: 'object', properties: { region: { type: 'string', 'x-mcp-header': 'Region' } } },
      {
        type: 'object',
        properties: {
          nested: {
            type: 'object',
            properties: { region: { type: 'string', 'x-mcp-header': 'Region' } },
          },
        },
      },
      {
        type: 'object',
        $defs: { region: { type: 'string', 'x-mcp-header': 'Region' } },
        properties: { region: { $ref: '#/$defs/region' } },
      },
      {
        type: 'object',
        properties: { tags: { type: 'array', items: { type: 'string', 'x-mcp-header': 'Tag' } } },
      },
    ] as unknown as Array<Schema>
    for (const inputSchema of schemas) {
      const type = { ...orderCreated, inputSchema }
      expect(() => createEventCatalog({ types: [type] })).toThrow(/x-mcp-header/)
      const catalog = createEventCatalog({ types: [] })
      expect(() => catalog.define(type)).toThrow(/x-mcp-header/)
      expect(catalog.list()).toEqual([])
    }
    // A property merely named x-mcp-header is not the annotation
    const named: EventTypeDefinition = {
      ...orderCreated,
      inputSchema: { type: 'object', properties: { 'x-mcp-header': { type: 'string' } } },
    }
    expect(() => createEventCatalog({ types: [named] })).not.toThrow()
  })

  test('define and remove fire onListChanged', () => {
    const catalog = createEventCatalog({ types: [] })
    const listener = vi.fn()
    const unsubscribe = catalog.onListChanged(listener)
    catalog.define(orderCreated)
    expect(listener).toHaveBeenCalledTimes(1)
    expect(catalog.get('order.created')?.name).toBe('order.created')
    catalog.remove('order.created')
    expect(listener).toHaveBeenCalledTimes(2)
    expect(catalog.get('order.created')).toBeUndefined()
    catalog.remove('order.created') // unknown: no-op
    expect(listener).toHaveBeenCalledTimes(2)
    unsubscribe()
    catalog.define(orderCreated)
    expect(listener).toHaveBeenCalledTimes(2)
  })

  test('remove fires onRemoved', () => {
    const catalog = createEventCatalog({ types: [orderCreated] })
    const listener = vi.fn()
    const unsubscribe = catalog.onRemoved(listener)
    catalog.remove('order.created')
    expect(listener).toHaveBeenCalledExactlyOnceWith('order.created')
    unsubscribe()
    catalog.define(orderCreated)
    catalog.remove('order.created')
    expect(listener).toHaveBeenCalledTimes(1)
  })

  test('validateArguments rejects with INVALID_PARAMS', () => {
    const catalog = createEventCatalog({ types: [orderCreated] })
    expect(catalog.validateArguments('order.created', { customer: 'alice' })).toEqual({
      customer: 'alice',
    })
    const invalid = catchError(() => catalog.validateArguments('order.created', { customer: 1 }))
    expect(invalid).toBeInstanceOf(RPCError)
    expect((invalid as RPCError).code).toBe(INVALID_PARAMS)
    const missing = catchError(() => catalog.validateArguments('missing.event', {}))
    expect(missing).toBeInstanceOf(RPCError)
    expect((missing as RPCError).code).toBe(EVENTS_ERROR.NOT_FOUND)
  })

  test("delivery defaults to ['poll','push'] and never includes webhook", () => {
    const catalog = createEventCatalog({
      types: [orderCreated, { ...orderCreated, name: 'order.shipped', delivery: ['push'] }],
    })
    expect(catalog.list()).toEqual([
      {
        name: 'order.created',
        description: orderCreated.description,
        delivery: ['poll', 'push'],
        inputSchema: orderCreated.inputSchema,
        payloadSchema: orderCreated.payloadSchema,
      },
      {
        name: 'order.shipped',
        description: orderCreated.description,
        delivery: ['push'],
        inputSchema: orderCreated.inputSchema,
        payloadSchema: orderCreated.payloadSchema,
      },
    ])
    const webhook = {
      ...orderCreated,
      delivery: ['webhook'],
    } as unknown as EventTypeDefinition
    expect(() => catalog.define(webhook)).toThrow(/webhook/)
    expect(() => catalog.define({ ...orderCreated, delivery: [] })).toThrow()
  })
})
