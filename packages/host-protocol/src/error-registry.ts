import { defineErrors } from '@sozai/error'

export const HostErrors = defineErrors('MK', {
  FLOW_UNAVAILABLE: { category: 'unavailable', public: true },
  FLOW_INVALID: { category: 'invalid', public: true },
  INBOX_ANSWER_INVALID: { category: 'invalid', public: true },
  FLOW_NOT_FOUND: { category: 'notFound', public: true },
  RUN_NOT_FOUND: { category: 'notFound', public: true },
  INBOX_ITEM_NOT_FOUND: { category: 'notFound', public: true },
  PROMPT_UNSUPPORTED: { category: 'unsupported', public: true },
  PROMPT_IN_PROGRESS: { category: 'conflict', public: true },
  INTERNAL_ERROR: { category: 'internal', public: true },
  DISCONNECTED: 'outcomeUnknown',
  TRACE_NOT_FOUND: { category: 'notFound', public: true },
  MONITOR_ATTACHMENT_NOT_FOUND: { category: 'notFound', public: true },
  MONITOR_URL_INVALID: { category: 'invalid', public: true },
  MONITOR_ATTACHMENT_ID_REQUIRED: { category: 'invalid', public: true },
  MONITOR_UNAVAILABLE: { category: 'unsupported', public: true },
  MONITOR_ATTACH_RESERVED: { category: 'denied', public: true },
  CONTEXT_SPAWN_FAILED: { category: 'unavailable', public: true },
})

export type HostErrorReason = keyof typeof HostErrors.definitions
