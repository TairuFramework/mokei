import { INTERNAL_ERROR } from '@mokei/context-protocol'
import { describe, expect, test } from 'vitest'

import { errorResponse, RPCError, toRPCError } from '../src/error.js'

describe('toRPCError', () => {
  test('passes an RPCError through', () => {
    const error = new RPCError({ code: -32023, message: 'Not found', data: { a: 1 } })
    expect(toRPCError(error)).toBe(error)
  })

  test('wraps an Error, a string or anything else as INTERNAL_ERROR', () => {
    expect(toRPCError(new Error('boom'))).toMatchObject({ code: INTERNAL_ERROR, message: 'boom' })
    expect(toRPCError('text')).toMatchObject({ code: INTERNAL_ERROR, message: 'text' })
    expect(toRPCError(42).message).toBe('Unknown error')
    expect(toRPCError(undefined, 'Stream aborted').message).toBe('Stream aborted')
  })
})

describe('errorResponse', () => {
  test('omits data when the error has none', () => {
    expect(errorResponse(1, new Error('boom'))).toStrictEqual({
      jsonrpc: '2.0',
      id: 1,
      error: { code: INTERNAL_ERROR, message: 'boom' },
    })
    expect(errorResponse(2, new RPCError({ code: -32024, message: 'Forbidden' }))).toStrictEqual({
      jsonrpc: '2.0',
      id: 2,
      error: { code: -32024, message: 'Forbidden' },
    })
  })

  test('keeps the data of an RPCError', () => {
    const error = new RPCError({ code: -32025, message: 'Exhausted', data: null })
    expect(errorResponse(3, error).error).toStrictEqual({
      code: -32025,
      message: 'Exhausted',
      data: null,
    })
  })
})
