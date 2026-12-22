import { defineErrors } from '@sozai/error'

export const SessionErrors = defineErrors('MK', {
  TOOL_CALL_TIMEOUT: 'outcomeUnknown',
  TOOL_CALL_CANCELLED: 'cancelled',
})
