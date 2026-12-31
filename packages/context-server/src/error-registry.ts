import { defineErrors } from '@sozai/error'

export const TaskErrors = defineErrors('MK', {
  TASK_NOT_ACTIVE: 'conflict',
  TASK_RECORD_UNREADABLE: 'invalid',
})
