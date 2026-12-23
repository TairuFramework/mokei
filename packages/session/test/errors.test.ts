import { isPublicError } from '@sozai/error'
import { expect, test } from 'vitest'

import { ToolCallCancelledError, ToolCallTimeoutError } from '../src/errors.js'

test.each([
  [
    new ToolCallTimeoutError({ toolName: 'echo', timeoutMs: 100 }),
    'TOOL_CALL_TIMEOUT',
    'outcomeUnknown',
  ],
  [new ToolCallCancelledError({ toolName: 'echo' }), 'TOOL_CALL_CANCELLED', 'cancelled'],
] as const)('keeps %s private without adding a cause', (error, reason, category) => {
  expect(error).toMatchObject({ namespace: 'MK', reason, category, toolName: 'echo' })
  expect(error).not.toHaveProperty('cause')
  expect(isPublicError(error)).toBe(false)
})
