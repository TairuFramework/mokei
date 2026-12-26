import type { ResumeDataV1 } from './driver.js'

export type ReadableResumeData = Omit<ResumeDataV1, 'siblings'>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isFlowReference(value: unknown): boolean {
  if (!isRecord(value)) return false
  if ('definition' in value) return isRecord(value.definition)
  return typeof value.id === 'string' && typeof value.digest === 'string'
}

export function isResumeData(value: unknown): value is ReadableResumeData {
  return (
    isRecord(value) &&
    value.v === 1 &&
    isFlowReference(value.flow) &&
    Array.isArray(value.approved) &&
    value.approved.every((tool) => typeof tool === 'string') &&
    typeof value.depth === 'number' &&
    isRecord(value.runState) &&
    typeof value.runState.status === 'string' &&
    (value.inputSeq === undefined || typeof value.inputSeq === 'number')
  )
}
