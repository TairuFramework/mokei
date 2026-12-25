import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { LogRecord } from '@logtape/logtape'
import { trace } from '@opentelemetry/api'
import { toJSONValue } from '@sozai/json'
import { getLogger } from '@sozai/log'
import { createFileSink } from '@tejika/log'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import type { MokeiTelemetryParams } from '../src/index.js'
import { useTestStores } from './support/stores.js'

const stores = useTestStores()
let directory: string

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'mokei-logs-'))
  vi.stubEnv('MOKEI_LOG_DIR', directory)
  vi.stubEnv('OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT', undefined)
})

afterEach(async () => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  await rm(directory, { recursive: true, force: true })
})

type WriteLogsParams = {
  payloads: MokeiTelemetryParams['payloads']
  write: () => void
}

async function writeLogs(params: WriteLogsParams) {
  vi.resetModules()
  const { setupMokeiTelemetry } = await import('../src/index.js')
  const { db, logStore } = await stores()
  const handle = setupMokeiTelemetry({
    provider: db,
    payloads: params.payloads,
    reportCategories: [['mokei', 'report']],
  })
  let traceID = ''
  try {
    trace.getTracer('log-file-test').startActiveSpan('root', (span) => {
      traceID = span.spanContext().traceId
      params.write()
      span.end()
    })
  } finally {
    await handle.dispose()
  }
  const [name = ''] = await readdir(directory)
  return {
    text: await readFile(join(directory, name), 'utf8'),
    recorded: await logStore.getTraceLogs(traceID),
  }
}

function createError(): Error {
  const cause = Object.assign(new Error('lookup failed for Lyon'), { token: 'cause-secret' })
  return Object.assign(new TypeError('failed for Paris', { cause }), {
    details: { city: 'Berlin', token: 'error-secret' },
  })
}

describe('logged errors in the log file', () => {
  test.each([undefined, 'off', 'never'] as const)(
    'payloads %s writes only the error name',
    async (payloads) => {
      const { text } = await writeLogs({
        payloads,
        write: () => {
          const error = createError()
          const logger = getLogger(['application'])
          logger.warn('Operation {id} failed: {error}', { id: 'run-1', error })
          logger.warn`Nested ${{ errors: new Map([['first', error]]), id: 'run-2' }}`
          logger.warn`Grouped ${new AggregateError([error], 'group failed for Paris')}`
        },
      })

      expect(text).toContain('run-1')
      expect(text).toContain('run-2')
      expect(text.match(/TypeError/g)).toHaveLength(2)
      expect(text).toContain('AggregateError')
      expect(text).not.toMatch(/Paris|Lyon|Berlin|secret|log-file\.test/)
    },
  )

  test('payloads on writes the message, stack, cause and redacted properties', async () => {
    const { text } = await writeLogs({
      payloads: 'on',
      write: () => {
        getLogger(['application']).warn('Operation failed: {error}', { error: createError() })
      },
    })

    for (const part of ['failed for Paris', 'lookup failed for Lyon', 'Berlin', 'log-file.test']) {
      expect(text).toContain(part)
    }
    expect(text).toContain('[redacted]')
    expect(text).not.toContain('secret')
  })

  test('a payload cap limits what is written', async () => {
    const { text } = await writeLogs({
      payloads: 40,
      write: () => {
        getLogger(['application']).warn('Operation failed: {error}', { error: createError() })
      },
    })

    expect(text).toContain('truncated: true')
    expect(text).not.toContain('Berlin')
  })

  test('errors sent to the console follow the setting', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    await writeLogs({
      payloads: 'never',
      write: () => {
        getLogger(['mokei', 'report']).error('Report failed: {error}', { error: createError() })
      },
    })

    expect(consoleError).toHaveBeenCalledOnce()
    expect(consoleError.mock.calls[0]).toContainEqual({ name: 'TypeError' })
  })
})

class Point {
  x = 1
  y = 2
}

function createOrdinaryValues(): Array<[string, unknown]> {
  const circular: Record<string, unknown> = { id: 'loop' }
  circular.self = circular
  return [
    ['date', new Date(0)],
    ['nested date', { at: new Date(0) }],
    ['map', new Map([['key', { value: 1 }]])],
    ['set', new Set([1, 2])],
    ['class instance', new Point()],
    ['plain object', { list: [1, 'two', null, undefined], nested: { flag: true } }],
    ['circular object', circular],
    ['bytes', new Uint8Array([1, 2, 3])],
    ['boxed number', Object(1)],
    ['null prototype', Object.assign(Object.create(null), { id: 1 })],
    ['url', new URL('https://mokei.dev/')],
    [
      'throwing getter',
      {
        get value() {
          throw new RangeError('no value')
        },
      },
    ],
  ]
}

test.each(createOrdinaryValues())(
  'a %s is written and recorded unchanged',
  async (_name, value) => {
    const referenceDirectory = await mkdtemp(join(tmpdir(), 'mokei-reference-'))
    try {
      const record: LogRecord = {
        category: ['application'],
        level: 'info',
        message: ['Value ', value, ''],
        rawMessage: 'Value {value}',
        properties: { value },
        timestamp: 0,
      }
      createFileSink({
        app: 'mokei',
        name: 'reference',
        dir: referenceDirectory,
        rotate: false,
        sync: true,
      })(record)
      const { text, recorded } = await writeLogs({
        payloads: 'never',
        write: () => getLogger(['application']).info('Value {value}', { value }),
      })
      const reference = await readFile(join(referenceDirectory, 'reference.log'), 'utf8')

      expect(text.slice(text.indexOf('['))).toBe(reference.slice(reference.indexOf('[')))
      expect(recorded).toHaveLength(1)
      expect(recorded[0]?.properties.value).toEqual(toJSONValue(value))
    } finally {
      await rm(referenceDirectory, { recursive: true, force: true })
    }
  },
)
