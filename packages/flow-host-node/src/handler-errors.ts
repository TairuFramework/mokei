import { type HostErrorReason, HostErrors } from '@mokei/host-protocol'
import { type CodedError, isPublicError } from '@sozai/error'
import { getReporter } from '@sozai/log'

const report = getReporter(['mokei', 'flow-host', 'handlers'], '@mokei/flow-host-node')
const reasons = Object.keys(HostErrors.definitions) as Array<HostErrorReason>

export function toHandlerError(error: unknown): CodedError {
  if (isPublicError(error) && HostErrors.isDirect(error, ...reasons)) return error
  report('Flow request failed', error)
  return HostErrors.create('INTERNAL_ERROR', { message: 'Flow request failed' })
}
