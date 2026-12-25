import { inspect } from 'node:util'
import { configure, type LogRecord, reset } from '@logtape/logtape'
import { getMokeiLogger, MokeiEventEmitter } from '@mokei/logger'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

const MARKER = 'marker-text'
const records: Array<LogRecord> = []

beforeEach(async () => {
  records.length = 0
  await configure({
    sinks: {
      capture: (record) => {
        records.push(record)
      },
    },
    loggers: [
      { category: ['mokei'], lowestLevel: 'debug', sinks: ['capture'] },
      { category: ['logtape', 'meta'], lowestLevel: 'error', sinks: [] },
    ],
  })
})

afterEach(async () => {
  await reset()
})

test.each([
  {
    kind: 'an Error',
    failure: Object.assign(new TypeError(MARKER, { cause: MARKER }), { details: MARKER }),
    name: 'TypeError',
  },
  {
    kind: 'an Error with an object as its name',
    failure: Object.assign(new Error(MARKER), { name: { token: MARKER } }),
    name: undefined,
  },
  { kind: 'a string', failure: MARKER, name: undefined },
  { kind: 'a plain object', failure: { name: MARKER, message: MARKER }, name: undefined },
])('a listener that rejects with $kind is logged by event and error name only', async (params) => {
  const events = new MokeiEventEmitter<{ changed: { text: string } }>(getMokeiLogger('test'))
  const received: Array<unknown> = []
  events.on('changed', async () => {
    throw params.failure
  })
  events.on('changed', (data) => {
    received.push(data)
  })

  events.fire('changed', { text: MARKER })

  expect(received).toEqual([{ text: MARKER }])
  await vi.waitFor(() => expect(records).toHaveLength(1))
  expect(records[0]).toMatchObject({
    category: ['mokei', 'test'],
    level: 'warning',
    properties: { event: 'changed', name: params.name },
  })
  expect(inspect(records[0], { depth: null, showHidden: true })).not.toContain(MARKER)
})
