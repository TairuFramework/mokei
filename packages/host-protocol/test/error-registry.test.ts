import { isPublicError } from '@sozai/error'
import { expect, test } from 'vitest'

import { type HostErrorReason, HostErrors } from '../src/index.js'

test('the daemon exposes only its public reasons', () => {
  expect(HostErrors.namespace).toBe('MK')
  const reasons = Object.keys(HostErrors.definitions) as Array<HostErrorReason>
  expect(reasons.filter((reason) => isPublicError(HostErrors.create(reason))).sort()).toEqual([
    'CONTEXT_SPAWN_FAILED',
    'FLOW_INVALID',
    'FLOW_NOT_FOUND',
    'FLOW_UNAVAILABLE',
    'INBOX_ANSWER_INVALID',
    'INBOX_ITEM_NOT_FOUND',
    'INTERNAL_ERROR',
    'MONITOR_ATTACHMENT_ID_REQUIRED',
    'MONITOR_ATTACHMENT_NOT_FOUND',
    'MONITOR_ATTACH_RESERVED',
    'MONITOR_UNAVAILABLE',
    'MONITOR_URL_INVALID',
    'PROMPT_IN_PROGRESS',
    'PROMPT_UNSUPPORTED',
    'RUN_NOT_FOUND',
    'TRACE_NOT_FOUND',
  ])
})

test('missing runs use MK05 and disconnects stay private', () => {
  expect(HostErrors.create('RUN_NOT_FOUND').code).toBe('MK05')
  expect(isPublicError(HostErrors.create('DISCONNECTED'))).toBe(false)
})
