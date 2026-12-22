import { HostErrors } from '@mokei/host-protocol'
import { CodedError, type CodedErrorParams } from '@sozai/error'

export const FLOW_CONTROL_ERROR_REASONS = [
  'FLOW_UNAVAILABLE',
  'FLOW_INVALID',
  'FLOW_NOT_FOUND',
  'RUN_NOT_FOUND',
  'INBOX_ITEM_NOT_FOUND',
  'INBOX_ANSWER_INVALID',
  'PROMPT_UNSUPPORTED',
  'PROMPT_IN_PROGRESS',
  'INTERNAL_ERROR',
  'DISCONNECTED',
] as const

export type FlowControlErrorReason = (typeof FLOW_CONTROL_ERROR_REASONS)[number]

export class FlowControlError extends CodedError {
  constructor(params: CodedErrorParams) {
    super(params)
    if (!HostErrors.isDirect(this, ...FLOW_CONTROL_ERROR_REASONS))
      throw new TypeError('Invalid flow control error')
    this.name = 'FlowControlError'
  }

  override get reason(): FlowControlErrorReason {
    return super.reason as FlowControlErrorReason
  }
}

export function isFlowControlError(
  error: unknown,
  reason?: FlowControlErrorReason,
): error is FlowControlError {
  return error instanceof FlowControlError && (reason === undefined || error.reason === reason)
}
