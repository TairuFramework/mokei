import { inspect } from 'node:util'
import { RetryExhaustedError, sleep } from '@sozai/async'
import type { InvalidInputError } from '@sozai/json'
import { afterEach, describe, expect, test, vi } from 'vitest'

import {
  SystemOneAuthError,
  SystemOneConnectionError,
  SystemOneInputError,
  SystemOneModelError,
  SystemOneOverloadedError,
  SystemOneRateLimitError,
  SystemOneResponseError,
} from '../src/errors.js'
import { HTTPSystemOneBackend, type HTTPSystemOneBackendParams } from '../src/http.js'

afterEach(() => {
  vi.unstubAllGlobals()
})

function stubJSON(body: unknown, init: { status?: number } = {}) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: Request | string) => {
      const req = input instanceof Request ? input : new Request(input)
      ;(globalThis as Record<string, unknown>).__lastRequest = req
      return new Response(JSON.stringify(body), {
        status: init.status ?? 200,
        headers: { 'content-type': 'application/json' },
      })
    }),
  )
}

async function flushMicrotasks() {
  for (let turn = 0; turn < 10; turn += 1) {
    await Promise.resolve()
  }
}

const questions = {
  dept: { type: 'choice', instructions: 'Which team?', criteria: { billing: 'x' } },
} as const

const rawResult = {
  model: 'english',
  answers: {
    dept: {
      type: 'choice',
      choice: 'billing',
      confidence: 0.9,
      probabilities: { billing: 0.9 },
    },
  },
  usage: { input_tokens: 1, output_tokens: 1 },
}

describe('HTTPSystemOneBackend', () => {
  test('predict posts to /v1/systemone with a Bearer header and returns the raw envelope', async () => {
    stubJSON({
      model: 'english',
      answers: {
        dept: {
          type: 'choice',
          choice: 'billing',
          confidence: 0.9,
          probabilities: { billing: 0.9 },
        },
      },
      usage: { input_tokens: 1, output_tokens: 1 },
    })
    const backend = new HTTPSystemOneBackend({ url: 'http://localhost:8000', apiKey: 'secret' })
    const res = await backend.predict({ state: 'hi', questions, model: 'english' })
    const req = (globalThis as Record<string, unknown>).__lastRequest as Request
    expect(req.url).toBe('http://localhost:8000/v1/systemone')
    expect(req.headers.get('authorization')).toBe('Bearer secret')
    expect(res.model).toBe('english')
  })

  test.each([undefined, 'english'])(
    'the request body includes model only when given (%s)',
    async (model) => {
      let body: Record<string, unknown> = {}
      const fetcher: typeof fetch = async (input) => {
        body = await (input as Request).json()
        return Response.json(rawResult)
      }
      const backend = new HTTPSystemOneBackend({ url: 'http://localhost:8000', fetch: fetcher })
      await backend.predict({ state: 'hi', questions, ...(model === undefined ? {} : { model }) })
      expect(body).toEqual({ state: 'hi', questions, ...(model === undefined ? {} : { model }) })
      expect(Object.hasOwn(body, 'model')).toBe(model !== undefined)
    },
  )

  test('maps 401 to SystemOneAuthError', async () => {
    stubJSON({ error: 'unauthorized' }, { status: 401 })
    const backend = new HTTPSystemOneBackend({ url: 'http://localhost:8000' })
    await expect(backend.predict({ state: 'hi', questions, model: 'english' })).rejects.toThrow(
      SystemOneAuthError,
    )
  })

  test('maps 403 to SystemOneAuthError', async () => {
    stubJSON({ error: 'forbidden' }, { status: 403 })
    const backend = new HTTPSystemOneBackend({ url: 'http://localhost:8000' })
    await expect(backend.predict({ state: 'hi', questions, model: 'english' })).rejects.toThrow(
      SystemOneAuthError,
    )
  })

  test('maps 404 to SystemOneModelError', async () => {
    stubJSON({ error: 'not found' }, { status: 404 })
    const backend = new HTTPSystemOneBackend({ url: 'http://localhost:8000' })
    await expect(backend.predict({ state: 'hi', questions, model: 'english' })).rejects.toThrow(
      SystemOneModelError,
    )
  })

  test('maps 500 to SystemOneConnectionError', async () => {
    stubJSON({ error: 'boom' }, { status: 500 })
    const backend = new HTTPSystemOneBackend({ url: 'http://localhost:8000' })
    const request = backend.predict({ state: 'hi', questions, model: 'english' })
    await expect(request).rejects.toThrow(SystemOneConnectionError)
    await expect(request).rejects.toThrow('System One backend returned 500')
  })

  test.each([
    [
      'a FastAPI detail string',
      { detail: "question 'dept': no 'instructions'" },
      "question 'dept': no 'instructions'",
      [{ message: "question 'dept': no 'instructions'" }],
    ],
    [
      'a FastAPI validation list',
      {
        detail: [
          { loc: ['body', 'state'], msg: 'Field required' },
          { msg: 'Input should be a string' },
        ],
      },
      'Field required; Input should be a string',
      [
        { message: 'Field required', path: ['body', 'state'] },
        { message: 'Input should be a string' },
      ],
    ],
    [
      'a message field',
      { message: 'criteria must have 2 to 10 levels' },
      'criteria must have 2 to 10 levels',
      [{ message: 'criteria must have 2 to 10 levels' }],
    ],
    [
      'an error object',
      { error: { message: 'unknown model' } },
      'unknown model',
      [{ message: 'unknown model' }],
    ],
    [
      'an error string',
      { error: 'unknown model' },
      'unknown model',
      [{ message: 'unknown model' }],
    ],
    ['an empty body', {}, null, []],
  ])('maps a 422 with %s to SystemOneInputError', async (_label, body, detail, issues) => {
    stubJSON(body, { status: 422 })
    const backend = new HTTPSystemOneBackend({ url: 'http://localhost:8000' })
    const error = await backend
      .predict({ state: 'hi', questions, model: 'english' })
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(SystemOneInputError)
    const message = 'System One backend rejected the request (422)'
    expect((error as SystemOneInputError).message).toBe(
      detail == null ? message : `${message}: ${detail}`,
    )
    expect((error as SystemOneInputError).issues).toEqual(issues)
  })

  test('maps a llama.cpp 400 to SystemOneInputError', async () => {
    stubJSON(
      {
        error: {
          code: 400,
          message: 'questions.department: "instructions" must be provided',
          type: 'invalid_request_error',
        },
      },
      { status: 400 },
    )
    const backend = new HTTPSystemOneBackend({ url: 'http://localhost:8000' })
    const error = await backend
      .predict({ state: 'hi', questions, model: 'english' })
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(SystemOneInputError)
    expect((error as SystemOneInputError).message).toBe(
      'System One backend rejected the request (400): questions.department: "instructions" must be provided',
    )
    expect((error as SystemOneInputError).issues).toEqual([
      { message: 'questions.department: "instructions" must be provided' },
    ])
  })

  test.each([
    [429, SystemOneRateLimitError, 'SystemOneRateLimitError', 'rate limited'],
    [529, SystemOneOverloadedError, 'SystemOneOverloadedError', 'overloaded'],
  ] as const)(
    'maps %i to %s with status and Retry-After',
    async (status, ErrorClass, name, detail) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(
          async () =>
            new Response(JSON.stringify({ detail }), {
              status,
              headers: { 'content-type': 'application/json', 'retry-after': '7' },
            }),
        ),
      )
      const backend = new HTTPSystemOneBackend({ url: 'http://localhost:8000' })
      const error = await backend
        .predict({ state: 'hi', questions, model: 'english' })
        .catch((e: unknown) => e)
      expect(error).toBeInstanceOf(ErrorClass)
      expect(error).toBeInstanceOf(SystemOneConnectionError)
      const e = error as SystemOneRateLimitError
      expect(e.name).toBe(name)
      expect(e.status).toBe(status)
      expect(e.retryAfterMs).toBe(7000)
      expect(e.message).toBe(`System One backend returned ${status}: ${detail}`)
    },
  )

  test('parses an HTTP-date Retry-After and ignores an invalid one', async () => {
    const at = new Date(Date.now() + 60_000).toUTCString()
    for (const [header, expected] of [
      [at, 'positive'],
      ['soon', undefined],
    ] as const) {
      vi.stubGlobal(
        'fetch',
        vi.fn(
          async () => new Response('busy', { status: 429, headers: { 'retry-after': header } }),
        ),
      )
      const backend = new HTTPSystemOneBackend({ url: 'http://localhost:8000' })
      const error = (await backend
        .predict({ state: 'hi', questions, model: 'english' })
        .catch((e: unknown) => e)) as SystemOneRateLimitError
      if (expected == null) {
        expect(error.retryAfterMs).toBeUndefined()
      } else {
        expect(error.retryAfterMs).toBeGreaterThan(50_000)
        expect(error.retryAfterMs).toBeLessThanOrEqual(60_000)
      }
    }
  })

  test('sets status on other HTTP connection errors, not on network failures', async () => {
    stubJSON({ error: 'boom' }, { status: 500 })
    const backend = new HTTPSystemOneBackend({ url: 'http://localhost:8000' })
    const httpError = (await backend
      .predict({ state: 'hi', questions, model: 'english' })
      .catch((e: unknown) => e)) as SystemOneConnectionError
    expect(httpError).not.toBeInstanceOf(SystemOneRateLimitError)
    expect(httpError.status).toBe(500)

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed')
      }),
    )
    const networkError = (await backend
      .predict({ state: 'hi', questions, model: 'english' })
      .catch((e: unknown) => e)) as SystemOneConnectionError
    expect(networkError).toBeInstanceOf(SystemOneConnectionError)
    expect(networkError.status).toBeUndefined()
  })

  test('truncates a long error body in the message', async () => {
    const page = `<html><body>${'x'.repeat(5000)}</body></html>`
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(page, { status: 502 })),
    )
    const backend = new HTTPSystemOneBackend({ url: 'http://localhost:8000' })
    const error = (await backend
      .predict({ state: 'hi', questions, model: 'english' })
      .catch((e: unknown) => e)) as SystemOneConnectionError
    expect(error.message.length).toBeLessThan(400)
    expect(error.message.startsWith('System One backend returned 502: <html>')).toBe(true)
    expect(error.message.endsWith('…')).toBe(true)
  })

  test('includes an error body reason in other non-2xx messages', async () => {
    stubJSON({ detail: 'model crashed' }, { status: 500 })
    const backend = new HTTPSystemOneBackend({ url: 'http://localhost:8000' })
    const request = backend.predict({ state: 'hi', questions, model: 'english' })
    await expect(request).rejects.toThrow(SystemOneConnectionError)
    await expect(request).rejects.toThrow('System One backend returned 500: model crashed')
  })

  test('includes a plain-text error body in the error message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('model is loading', { status: 503 })),
    )
    const backend = new HTTPSystemOneBackend({ url: 'http://localhost:8000' })
    await expect(backend.predict({ state: 'hi', questions, model: 'english' })).rejects.toThrow(
      'System One backend returned 503: model is loading',
    )
  })

  test('an aborted request rejects and does not hang', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((input: Request | string, opts?: { signal?: AbortSignal }) => {
        const signal = input instanceof Request ? input.signal : opts?.signal
        return new Promise((_resolve, reject) => {
          if (signal?.aborted) {
            reject(new DOMException('aborted', 'AbortError'))
            return
          }
          signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
        })
      }),
    )
    const backend = new HTTPSystemOneBackend({ url: 'http://localhost:8000' })
    const controller = new AbortController()
    const pending = backend.predict({
      state: 'hi',
      questions,
      model: 'english',
      signal: controller.signal,
    })
    controller.abort()
    await expect(pending).rejects.toThrow(DOMException)
  })

  test('without retry, 503 fails after one request', async () => {
    const fetcher = vi.fn(
      async () =>
        new Response('busy', { status: 503, headers: { 'content-type': 'application/json' } }),
    )
    const backend = new HTTPSystemOneBackend({ url: 'http://localhost:8000', fetch: fetcher })
    const error = await backend
      .predict({ state: 'hi', questions, model: 'english' })
      .catch((e: unknown) => e)
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(error).toBeInstanceOf(SystemOneConnectionError)
    expect((error as SystemOneConnectionError).status).toBe(503)
  })

  test('503 then success makes two requests', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(
        new Response('busy', { status: 503, headers: { 'content-type': 'application/json' } }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(rawResult), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
    const backend = new HTTPSystemOneBackend({
      url: 'http://localhost:8000',
      fetch: fetcher,
      retry: { maxAttempts: 2 },
    })
    expect((await backend.predict({ state: 'hi', questions, model: 'english' })).model).toBe(
      'english',
    )
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  test('401 under retry is not retried', async () => {
    const fetcher = vi.fn(
      async () =>
        new Response('unauthorized', {
          status: 401,
          headers: { 'content-type': 'application/json' },
        }),
    )
    const backend = new HTTPSystemOneBackend({
      url: 'http://localhost:8000',
      fetch: fetcher,
      retry: { maxAttempts: 3 },
    })
    await expect(backend.predict({ state: 'hi', questions, model: 'english' })).rejects.toThrow(
      SystemOneAuthError,
    )
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  test('exhausted 503s rethrow the last mapped error', async () => {
    const fetcher = vi.fn(
      async () =>
        new Response('busy', { status: 503, headers: { 'content-type': 'application/json' } }),
    )
    const backend = new HTTPSystemOneBackend({
      url: 'http://localhost:8000',
      fetch: fetcher,
      retry: { maxAttempts: 2 },
    })
    const error = await backend
      .predict({ state: 'hi', questions, model: 'english' })
      .catch((e: unknown) => e)
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(error).toBeInstanceOf(SystemOneConnectionError)
    expect(error).not.toBeInstanceOf(RetryExhaustedError)
    expect((error as SystemOneConnectionError).status).toBe(503)
  })

  test('429 Retry-After waits before retrying', async () => {
    vi.useFakeTimers()
    try {
      const fetcher = vi
        .fn()
        .mockResolvedValueOnce(
          new Response('busy', {
            status: 429,
            headers: { 'content-type': 'application/json', 'retry-after': '1' },
          }),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify(rawResult), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        )
      const backend = new HTTPSystemOneBackend({
        url: 'http://localhost:8000',
        fetch: fetcher,
        retry: { maxAttempts: 2 },
      })
      const pending = backend.predict({ state: 'hi', questions, model: 'english' })
      await flushMicrotasks()
      expect(fetcher).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(999)
      expect(fetcher).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      await pending
      expect(fetcher).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  test('attempt timeouts abort each request and map exhaustion', async () => {
    vi.useFakeTimers()
    try {
      let abortedAttempts = 0
      const fetcher = vi.fn<typeof fetch>((input, opts) => {
        const signal = input instanceof Request ? input.signal : opts?.signal
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => {
              abortedAttempts += 1
              reject(signal.reason)
            },
            { once: true },
          )
        })
      })
      const backend = new HTTPSystemOneBackend({
        url: 'http://localhost:8000',
        fetch: fetcher,
        retry: { maxAttempts: 2, attemptTimeoutMs: 20 },
      })
      const errorPromise = backend
        .predict({ state: 'hi', questions, model: 'english' })
        .catch((error: unknown) => error)
      await flushMicrotasks()
      expect(fetcher).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(20)
      await flushMicrotasks()
      await vi.advanceTimersByTimeAsync(1)
      await flushMicrotasks()
      expect(fetcher).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(20)
      await flushMicrotasks()
      const error = await errorPromise
      expect(fetcher).toHaveBeenCalledTimes(2)
      expect(abortedAttempts).toBe(2)
      expect(error).toBeInstanceOf(SystemOneConnectionError)
      expect((error as Error).message).toBe('System One request timed out')
      expect((error as Error).cause).toBeInstanceOf(RetryExhaustedError)
    } finally {
      vi.useRealTimers()
    }
  })

  test('total timeout during a hanging request maps the retry budget error', async () => {
    vi.useFakeTimers()
    try {
      const fetcher = vi.fn<typeof fetch>(
        (input) =>
          new Promise<Response>((_resolve, reject) => {
            const signal = input instanceof Request ? input.signal : undefined
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
          }),
      )
      const backend = new HTTPSystemOneBackend({
        url: 'http://localhost:8000',
        fetch: fetcher,
        retry: { maxAttempts: 3, totalTimeoutMs: 20 },
      })
      const errorPromise = backend
        .predict({ state: 'hi', questions, model: 'english' })
        .catch((error: unknown) => error)
      await flushMicrotasks()
      expect(fetcher).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(20)
      await flushMicrotasks()
      const error = await errorPromise
      expect(error).toBeInstanceOf(SystemOneConnectionError)
      expect((error as Error).message).toBe(
        'System One request did not complete within the retry budget',
      )
      expect((error as Error).cause).toBeInstanceOf(RetryExhaustedError)
    } finally {
      vi.useRealTimers()
    }
  })

  test('total timeout prevents a retry when backoff crosses the budget', async () => {
    vi.useFakeTimers()
    try {
      const fetcher = vi.fn(
        async () =>
          new Response('busy', { status: 503, headers: { 'content-type': 'application/json' } }),
      )
      const backend = new HTTPSystemOneBackend({
        url: 'http://localhost:8000',
        fetch: fetcher,
        retry: { maxAttempts: 3, totalTimeoutMs: 20, backoff: { initialMs: 30 } },
      })
      const errorPromise = backend
        .predict({ state: 'hi', questions, model: 'english' })
        .catch((error: unknown) => error)
      await flushMicrotasks()
      const error = await errorPromise
      expect(fetcher).toHaveBeenCalledTimes(1)
      expect((error as Error).message).toBe(
        'System One request did not complete within the retry budget',
      )
      expect((error as Error).cause).toBeInstanceOf(RetryExhaustedError)
    } finally {
      vi.useRealTimers()
    }
  })

  test('aborting an in-flight retry rejects with the abort reason', async () => {
    const reason = new Error('stop')
    const fetcher = vi.fn<typeof fetch>(
      (input) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = input instanceof Request ? input.signal : undefined
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
        }),
    )
    const backend = new HTTPSystemOneBackend({
      url: 'http://localhost:8000',
      fetch: fetcher,
      retry: { maxAttempts: 2 },
    })
    const controller = new AbortController()
    const errorPromise = backend
      .predict({ state: 'hi', questions, model: 'english', signal: controller.signal })
      .catch((error: unknown) => error)
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1))
    controller.abort(reason)
    const error = await errorPromise
    expect(error).toBe(reason)
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  test('aborting during backoff rejects with the abort reason and does not retry', async () => {
    vi.useFakeTimers()
    try {
      const reason = new Error('stop')
      const fetcher = vi.fn(
        async () =>
          new Response('busy', { status: 503, headers: { 'content-type': 'application/json' } }),
      )
      const backend = new HTTPSystemOneBackend({
        url: 'http://localhost:8000',
        fetch: fetcher,
        retry: { maxAttempts: 2, backoff: { initialMs: 1000 } },
      })
      const controller = new AbortController()
      const errorPromise = backend
        .predict({ state: 'hi', questions, model: 'english', signal: controller.signal })
        .catch((error: unknown) => error)
      for (let turn = 0; turn < 100 && vi.getTimerCount() === 0; turn += 1) {
        await Promise.resolve()
      }
      expect(vi.getTimerCount()).toBeGreaterThan(0)
      expect(fetcher).toHaveBeenCalledTimes(1)
      controller.abort(reason)
      await vi.advanceTimersByTimeAsync(1000)
      const error = await errorPromise
      expect(error).toBe(reason)
      expect(fetcher).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('HTTPSystemOneBackend with an answer that does not fit', () => {
  test.each([
    ['is not JSON', '<html>private page</html>'],
    ['has no answers', JSON.stringify({ ...rawResult, answers: null, note: 'private note' })],
  ])('an answer that %s is refused after one request', async (_label, text) => {
    const fetcher = vi.fn(async () => new Response(text))
    const backend = new HTTPSystemOneBackend({
      url: 'http://localhost:8000',
      fetch: fetcher,
      retry: { maxAttempts: 3 },
    })
    const error = await backend.predict({ state: 'hi', questions }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(SystemOneResponseError)
    const { message, issues, cause } = error as SystemOneResponseError
    const { message: causeMessage, cause: innerCause, data } = cause as InvalidInputError
    expect([message, issues, causeMessage, innerCause]).toEqual([
      'Response failed validation',
      [],
      'Invalid input',
      undefined,
    ])
    expect(JSON.stringify(data)).not.toContain('private')
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  test('a connection lost while the answer is read is retried', async () => {
    const fetcher = vi
      .fn()
      .mockImplementationOnce(async () => {
        const body = new ReadableStream({
          start: (controller) => controller.error(new TypeError('terminated')),
        })
        return new Response(body)
      })
      .mockImplementationOnce(async () => Response.json(rawResult))
    const backend = new HTTPSystemOneBackend({
      url: 'http://localhost:8000',
      fetch: fetcher,
      retry: { maxAttempts: 2 },
    })
    expect(await backend.predict({ state: 'hi', questions })).toEqual(rawResult)
    expect(fetcher).toHaveBeenCalledTimes(2)
  })
})

const busy: typeof fetch = async () => new Response('busy', { status: 503 })
const hanging: typeof fetch = () => new Promise(() => {})

function fetchInOrder(attempts: Array<typeof fetch>) {
  const remaining = [...attempts]
  return vi.fn<typeof fetch>((input, init) => {
    const attempt = remaining.shift()
    if (attempt === undefined) throw new Error('Unexpected request')
    return attempt(input, init)
  })
}

describe('HTTPSystemOneBackend outcomes', () => {
  test('an abort ends the wait even if fetch ignores the signal', async () => {
    const reason = new Error('stop')
    let answered = false
    const fetcher: typeof fetch = async () => {
      await sleep(50)
      answered = true
      return Response.json(rawResult)
    }
    const backend = new HTTPSystemOneBackend({ url: 'http://localhost:8000', fetch: fetcher })
    const controller = new AbortController()
    const pending = backend.predict({ state: 'hi', questions, signal: controller.signal })
    setTimeout(() => controller.abort(reason), 5)
    await expect(pending).rejects.toBe(reason)
    expect(answered).toBe(false)
  })

  test('an invalid retry policy rejects with its RangeError and sends nothing', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json(rawResult))
    const backend = new HTTPSystemOneBackend({
      url: 'http://localhost:8000',
      fetch: fetcher,
      retry: { maxAttempts: 0 },
    })
    await expect(backend.predict({ state: 'hi', questions })).rejects.toThrow(RangeError)
    expect(fetcher).not.toHaveBeenCalled()
  })

  test('a signal that is already aborted sends no request', async () => {
    const reason = new Error('stop')
    const fetcher = vi.fn<typeof fetch>(async () => Response.json(rawResult))
    const backend = new HTTPSystemOneBackend({ url: 'http://localhost:8000', fetch: fetcher })
    const pending = backend.predict({
      state: 'hi',
      questions,
      signal: AbortSignal.abort(reason),
    })
    await expect(pending).rejects.toBe(reason)
    expect(fetcher).not.toHaveBeenCalled()
  })

  test.each([
    {
      first: 'a timeout',
      last: 'a 503',
      attempts: [hanging, busy],
      message: 'System One backend returned 503: busy',
    },
    {
      first: 'a 503',
      last: 'a timeout',
      attempts: [busy, hanging],
      message: 'System One request timed out',
    },
  ])(
    'attempts used up by $first, then $last, report the last one',
    async ({ attempts, message }) => {
      const fetcher = fetchInOrder(attempts)
      const backend = new HTTPSystemOneBackend({
        url: 'http://localhost:8000',
        fetch: fetcher,
        retry: { maxAttempts: 2, attemptTimeoutMs: 100 },
      })
      const error = await backend.predict({ state: 'hi', questions }).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(SystemOneConnectionError)
      expect(error).toHaveProperty('message', message)
      expect(fetcher).toHaveBeenCalledTimes(2)
    },
  )

  test('a total timeout in a later attempt keeps the last failed attempt as inner cause', async () => {
    const fetcher = fetchInOrder([busy, hanging])
    const backend = new HTTPSystemOneBackend({
      url: 'http://localhost:8000',
      fetch: fetcher,
      retry: { maxAttempts: 3, totalTimeoutMs: 100 },
    })
    const error = await backend.predict({ state: 'hi', questions }).catch((e: unknown) => e)
    expect(error).toHaveProperty(
      'message',
      'System One request did not complete within the retry budget',
    )
    expect(error).toHaveProperty('cause', expect.any(RetryExhaustedError))
    expect(error).toHaveProperty('cause.cause', expect.any(SystemOneConnectionError))
    expect(error).toHaveProperty('cause.cause.status', 503)
    expect(fetcher).toHaveBeenCalledTimes(2)
  })
})

describe('HTTPSystemOneBackend with a signal whose abort event is stopped', () => {
  const reason = new Error('stop')

  function createSilencedController(): AbortController {
    const controller = new AbortController()
    controller.signal.addEventListener('abort', (event) => event.stopImmediatePropagation())
    return controller
  }

  test.each([undefined, { maxAttempts: 3 }])(
    'an abort during a hanging request aborts it at once (retry: %o)',
    async (retry) => {
      const requests: Array<Request> = []
      const fetcher: typeof fetch = (input, init) => {
        requests.push(new Request(input, init))
        return hanging(input, init)
      }
      const backend = new HTTPSystemOneBackend({
        url: 'http://localhost:8000',
        fetch: fetcher,
        retry,
      })
      const controller = createSilencedController()
      const pending = backend.predict({ state: 'hi', questions, signal: controller.signal })
      setTimeout(() => controller.abort(reason), 5)
      await expect(pending).rejects.toBe(reason)
      expect(requests.map((request) => request.signal.aborted)).toEqual([true])
    },
  )

  test('an abort between two attempts ends the wait at once', async () => {
    const fetcher = vi.fn<typeof fetch>(busy)
    const backend = new HTTPSystemOneBackend({
      url: 'http://localhost:8000',
      fetch: fetcher,
      retry: { maxAttempts: 3, backoff: { initialMs: 60_000 } },
    })
    const controller = createSilencedController()
    const pending = backend.predict({ state: 'hi', questions, signal: controller.signal })
    setTimeout(() => controller.abort(reason), 20)
    await expect(pending).rejects.toBe(reason)
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
})

describe('HTTPSystemOneBackend request body', () => {
  test.each([undefined, { maxAttempts: 2 }])(
    'is the one given to predict, in every attempt (retry: %o)',
    async (retry) => {
      const bodies: Array<string> = []
      const fetcher = vi.fn<typeof fetch>(async (input) => {
        bodies.push(await new Request(input).text())
        if (bodies.length < (retry?.maxAttempts ?? 1)) return new Response('busy', { status: 503 })
        return Response.json(rawResult)
      })
      const backend = new HTTPSystemOneBackend({
        url: 'http://localhost:8000',
        fetch: fetcher,
        retry,
      })
      const state = { text: 'hi' }
      const asked = { dept: { type: 'noul' as const, instructions: 'Is it urgent?' } }
      const expected = JSON.stringify({ state, questions: asked, model: 'english' })
      const pending = backend.predict({ state, questions: asked, model: 'english' })
      state.text = 'changed'
      asked.dept.instructions = 'changed'
      await pending
      expect(bodies).toEqual(Array.from({ length: retry?.maxAttempts ?? 1 }, () => expected))
    },
  )

  test.each([undefined, { maxAttempts: 2 }])(
    'that cannot be serialised is a connection error and sends nothing (retry: %o)',
    async (retry) => {
      const fetcher = vi.fn<typeof fetch>(async () => Response.json(rawResult))
      const backend = new HTTPSystemOneBackend({
        url: 'http://localhost:8000',
        fetch: fetcher,
        retry,
      })
      const state: Record<string, unknown> = {}
      state.self = state
      const error = await backend.predict({ state, questions }).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(SystemOneConnectionError)
      expect(error).toHaveProperty('message', 'Failed to reach System One backend')
      expect(error).toHaveProperty('cause', expect.any(TypeError))
      expect(fetcher).not.toHaveBeenCalled()
    },
  )

  test.each([
    [undefined, 'application/json'],
    [{ 'Content-Type': 'application/vnd.test+json' }, 'application/vnd.test+json'],
  ])('is sent with its headers (custom: %o)', async (headers, contentType) => {
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      expect(Object.fromEntries(new Request(input).headers)).toEqual({
        accept: 'application/json',
        'content-type': contentType,
      })
      return Response.json(rawResult)
    })
    const backend = new HTTPSystemOneBackend({
      url: 'http://localhost:8000',
      fetch: fetcher,
      headers,
    })
    await backend.predict({ state: 'hi', questions })
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
})

describe('HTTPSystemOneBackend headers', () => {
  test('a caller-supplied lowercase authorization header is replaced, not appended to, by apiKey', async () => {
    stubJSON({
      model: 'english',
      answers: {
        dept: {
          type: 'choice',
          choice: 'billing',
          confidence: 0.9,
          probabilities: { billing: 0.9 },
        },
      },
      usage: { input_tokens: 1, output_tokens: 1 },
    })
    const backend = new HTTPSystemOneBackend({
      url: 'http://localhost:8000',
      apiKey: 'secret',
      headers: { authorization: 'custom' },
    })
    await backend.predict({ state: 'hi', questions, model: 'english' })
    const req = (globalThis as Record<string, unknown>).__lastRequest as Request
    expect(req.headers.get('authorization')).toBe('Bearer secret')
  })
})

describe('HTTPSystemOneBackend request error causes', () => {
  const apiKey = 'sentinel-api-key'
  const state = { note: 'sentinel-state' }
  const url = 'http://localhost:8000'
  const endpoint = `${url}/v1/systemone`
  const queryURL = `${url}/base?token=sentinel-query`

  async function failure(params: Partial<HTTPSystemOneBackendParams> = {}) {
    const backend = new HTTPSystemOneBackend({ url, apiKey, ...params })
    const error = await backend.predict({ state, questions }).catch((e: unknown) => e)
    const text = inspect(error, { depth: 20, showHidden: true })
    expect(text).not.toContain(apiKey)
    expect(text).not.toContain(state.note)
    expect(text).not.toContain('sentinel-query')
    expect(text).not.toContain('sentinel-password')
    return error
  }

  test('invalid API key gives a fixed constructor error', () => {
    try {
      new HTTPSystemOneBackend({ url, apiKey: 'sentinel\nkey' })
    } catch (error) {
      expect(inspect(error, { depth: 20, showHidden: true })).not.toContain('sentinel')
      expect(error).toHaveProperty('message', 'Invalid API key header value')
      expect(error).not.toHaveProperty('cause')
      return
    }
    expect.fail('Expected constructor to throw')
  })

  test.each([
    'user:sentinel-password@localhost:8000',
    'localhost:8000?token=sentinel-query',
    '/api?token=sentinel-query',
    'http:/user:sentinel-password@host',
    'http:user:sentinel-password@host',
    'http:\\\\user:sentinel-password@host',
    'ftp://user:sentinel-password@host',
    'http://user:pa sentinel-password@host',
  ])('malformed base URL %s omits credentials and query strings', async (baseURL) => {
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      new Request(input)
      throw new TypeError('fetch failed')
    })
    const fetcher: typeof fetch = async () => {
      throw new Error(`Failed to fetch "${baseURL}"`)
    }

    for (const fetch of [undefined, fetcher]) {
      const error = await failure({ url: baseURL, fetch })
      expect(error).toBeInstanceOf(SystemOneConnectionError)
      expect(error).toHaveProperty('cause', expect.any(Error))
    }
  })

  test.each([
    [401, SystemOneAuthError],
    [422, SystemOneInputError],
    [429, SystemOneRateLimitError],
    [503, SystemOneConnectionError],
  ] as const)('HTTP %i keeps only response metadata', async (status, ErrorClass) => {
    const detail = [{ loc: ['body', 'state'], msg: 'Invalid state', input: state }]
    stubJSON(status === 422 ? { detail } : { echo: state }, { status })

    const error = await failure()
    expect(error).toBeInstanceOf(ErrorClass)
    expect(error).toHaveProperty('cause', expect.any(Error))
    expect(error).toMatchObject({
      cause: { name: 'HTTPError', status, statusText: '', url: endpoint },
    })
  })

  test.each([
    [url, endpoint],
    [queryURL, `${url}/base`],
  ])('network failure at %s keeps the system error code', async (base, expectedURL) => {
    const fetcher: typeof fetch = async () => {
      const cause = Object.assign(new Error('Connection refused'), { code: 'ECONNREFUSED' })
      throw new TypeError('fetch failed', { cause })
    }

    const error = await failure({ url: base, fetch: fetcher })
    expect(error).toBeInstanceOf(SystemOneConnectionError)
    expect(error).toMatchObject({
      cause: {
        name: 'NetworkError',
        url: expectedURL,
        cause: { name: 'TypeError', message: 'fetch failed', cause: { code: 'ECONNREFUSED' } },
      },
    })
  })

  test('a thrown object contributes no request data', async () => {
    const error = await failure({
      fetch: async () => {
        throw { apiKey, state }
      },
    })
    expect(error).toBeInstanceOf(SystemOneConnectionError)
    expect(error).toMatchObject({ cause: { name: 'Error', message: 'Unknown request failure' } })
    expect(error).not.toHaveProperty('cause.cause')
  })

  test('nested causes stop after three levels and omit URL details', async () => {
    const nested = new Error(
      `${queryURL} and https://user:sentinel-password@example.org/path#sentinel-state`,
    )
    nested.cause = nested
    const fetcher: typeof fetch = async () => {
      throw new Error('Request failed', { cause: nested })
    }

    const error = await failure({ fetch: fetcher })
    expect(error).toBeInstanceOf(SystemOneConnectionError)
    expect(error).toHaveProperty(
      'cause.cause.cause.cause.message',
      `${url}/base and https://example.org/path`,
    )
    expect(error).not.toHaveProperty('cause.cause.cause.cause.cause')
  })

  test('ky timeout keeps the request path', async () => {
    const error = await failure({ fetch: hanging, timeout: 20 })
    expect(error).toBeInstanceOf(SystemOneConnectionError)
    expect(error).toMatchObject({ cause: { name: 'TimeoutError', url: endpoint } })
  })

  test('total timeout keeps the previous HTTP failure', async () => {
    const fetcher = fetchInOrder([busy, hanging])
    const error = await failure({
      fetch: fetcher,
      retry: { maxAttempts: 3, totalTimeoutMs: 100 },
    })
    expect(error).toBeInstanceOf(SystemOneConnectionError)
    expect(error).toHaveProperty('cause', expect.any(RetryExhaustedError))
    expect(error).toHaveProperty('cause.cause', expect.any(SystemOneConnectionError))
    expect(error).toHaveProperty('cause.cause.status', 503)
    expect(error).toHaveProperty('cause.cause.cause.status', 503)
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  test('exhausted attempts keep the final HTTP failure', async () => {
    const fetcher = fetchInOrder([busy, busy])
    const error = await failure({ fetch: fetcher, retry: { maxAttempts: 2 } })
    expect(error).toBeInstanceOf(SystemOneConnectionError)
    expect(error).toMatchObject({ status: 503, cause: { name: 'HTTPError', status: 503 } })
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  test('HTTP failure omits the query string', async () => {
    stubJSON({ echo: state }, { status: 401 })
    const error = await failure({ url: queryURL })
    expect(error).toBeInstanceOf(SystemOneAuthError)
    expect(error).toMatchObject({ cause: { name: 'HTTPError', status: 401, url: `${url}/base` } })
  })

  test('invalid request URL omits credentials', async () => {
    const error = await failure({ url: 'http://user:sentinel-password@localhost:8000' })
    expect(error).toBeInstanceOf(SystemOneConnectionError)
    expect(error).toMatchObject({
      cause: { name: 'TypeError', message: expect.stringContaining(endpoint) },
    })
  })
})
