import type {
  ClientCapabilities,
  InputRequest,
  InputRequiredResult,
  InputResponse,
} from '@mokei/context-protocol'
import { INPUT_REQUEST_CAPABILITIES, isInputRequiredResult } from '@mokei/context-protocol'

export type { InputRequiredResult }
export { isInputRequiredResult }

export type RequestStateHooks = {
  mint?: (payload: unknown) => string
  verify?: (raw: string) => unknown
}

export const defaultMintRequestState = (payload: unknown): string => JSON.stringify(payload)

export type LiftedRetryParams = {
  inputResponses?: Record<string, InputResponse>
  requestState?: string
}

export function liftRetryParams(params: unknown): { params: unknown; lifted: LiftedRetryParams } {
  if (params == null || typeof params !== 'object') {
    return { params, lifted: {} }
  }
  const record = params as Record<string, unknown>
  const hasResponses = 'inputResponses' in record
  const hasState = 'requestState' in record
  if (!hasResponses && !hasState) {
    return { params, lifted: {} }
  }
  const { inputResponses, requestState, ...rest } = record
  return {
    params: rest,
    lifted: {
      ...(hasResponses && { inputResponses: inputResponses as Record<string, InputResponse> }),
      ...(hasState && { requestState: requestState as string }),
    },
  }
}

export function resolveRequestState(
  raw: string | undefined,
  hooks: RequestStateHooks | undefined,
): unknown {
  if (raw === undefined) {
    return undefined
  }
  return hooks?.verify == null ? raw : hooks.verify(raw)
}

export const MRTR_METHODS: ReadonlySet<string> = new Set([
  'tools/call',
  'prompts/get',
  'resources/read',
])

export function inputRequired(params: {
  inputRequests?: Record<string, InputRequest>
  requestState?: string
}): InputRequiredResult {
  const hasRequests = params.inputRequests != null && Object.keys(params.inputRequests).length > 0
  if (!hasRequests && params.requestState === undefined) {
    throw new Error(
      'An input_required result must carry at least one of inputRequests or requestState',
    )
  }
  return {
    resultType: 'input_required',
    ...(hasRequests && { inputRequests: params.inputRequests }),
    ...(params.requestState !== undefined && { requestState: params.requestState }),
  } as InputRequiredResult
}

export function missingInputCapabilities(
  inputRequests: Record<string, InputRequest> | undefined,
  clientCapabilities: ClientCapabilities | undefined,
): Record<string, Record<string, never>> | undefined {
  if (inputRequests == null) {
    return undefined
  }
  const declared = clientCapabilities ?? {}
  const missing: Record<string, Record<string, never>> = {}
  for (const request of Object.values(inputRequests)) {
    const capability = INPUT_REQUEST_CAPABILITIES[request.method]
    if (capability != null && declared[capability] == null) {
      missing[capability] = {}
    }
  }
  return Object.keys(missing).length === 0 ? undefined : missing
}
