import { HostErrors } from '@mokei/host-protocol'
import { describe, expect, test } from 'vitest'

import { FlowControlError, isFlowControlError, TERMINAL_RUN_STATES } from '../src/index.js'
import { ForeignErrors } from './error-registry.js'

describe('FlowControlError', () => {
  test('carries code, message, name, data and cause', () => {
    const cause = new Error('boom')
    const err = new FlowControlError(
      HostErrors.params('RUN_NOT_FOUND', {
        message: 'x',
        data: { runID: 'r1' },
        cause,
      }),
    )
    expect(err).toBeInstanceOf(Error)
    expect(err).toMatchObject({ code: 'MK05', reason: 'RUN_NOT_FOUND', category: 'notFound' })
    expect(err.message).toBe('x')
    expect(err.name).toBe('FlowControlError')
    expect(err.data).toEqual({ reason: 'RUN_NOT_FOUND', runID: 'r1' })
    expect(err.cause).toBe(cause)
  })

  test('isFlowControlError narrows by class and optional reason', () => {
    const err = new FlowControlError(HostErrors.params('RUN_NOT_FOUND', { message: 'x' }))
    expect(err).not.toHaveProperty('cause')
    expect(isFlowControlError(err)).toBe(true)
    expect(isFlowControlError(err, 'RUN_NOT_FOUND')).toBe(true)
    expect(isFlowControlError(err, 'FLOW_INVALID')).toBe(false)
    expect(isFlowControlError(new Error())).toBe(false)
    expect(isFlowControlError(undefined)).toBe(false)
  })
})

describe('TERMINAL_RUN_STATES', () => {
  test('lists terminal states', () => {
    expect(TERMINAL_RUN_STATES).toEqual(['denied', 'completed', 'failed', 'cancelled'])
  })
})

test.each([ForeignErrors.params('RUN_NOT_FOUND'), HostErrors.params('TRACE_NOT_FOUND')])(
  'rejects invalid flow params %o',
  (params) => {
    expect(() => new FlowControlError(params)).toThrow(TypeError)
  },
)
