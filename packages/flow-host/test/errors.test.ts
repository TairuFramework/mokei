import { isPublicError } from '@sozai/error'
import { expect, test } from 'vitest'

import {
  FlowCheckError,
  FlowNotFoundError,
  InboxAnswerInvalidError,
  InboxItemNotFoundError,
  RunNotFoundError,
} from '../src/errors.js'

test.each([
  {
    error: new FlowCheckError({ issues: ['Missing start node', 'Unknown next node'] }),
    message: 'Missing start node; Unknown next node',
    code: 'MK02',
    reason: 'FLOW_INVALID',
  },
  {
    error: new FlowNotFoundError({ flowID: 'missing-flow' }),
    message: 'Flow not found: missing-flow',
    code: 'MK05',
    reason: 'FLOW_NOT_FOUND',
  },
  {
    error: new RunNotFoundError({ runID: 'missing-run' }),
    message: 'Run not found: missing-run',
    code: 'MK05',
    reason: 'RUN_NOT_FOUND',
  },
  {
    error: new InboxItemNotFoundError({ itemID: 'missing-item' }),
    message: 'Inbox item not found: missing-item',
    code: 'MK05',
    reason: 'INBOX_ITEM_NOT_FOUND',
  },
  {
    error: new InboxAnswerInvalidError({ issues: ['Missing value', 'Expected string'] }),
    message: 'Missing value; Expected string',
    code: 'MK02',
    reason: 'INBOX_ANSWER_INVALID',
  },
])('public $reason', ({ error, message, code, reason }) => {
  expect(error).toMatchObject({ code, message, reason, name: error.constructor.name })
  expect(error).not.toHaveProperty('cause')
  expect(isPublicError(error)).toBe(true)
  if ('issues' in error) {
    expect(error.data).toEqual({ reason, issues: error.issues })
    expect(error.data.issues).not.toBe(error.issues)
  } else expect(error.data).toEqual({ reason })
})
test('unknown errors are private', () => {
  expect(isPublicError(new Error('x'))).toBe(false)
})
