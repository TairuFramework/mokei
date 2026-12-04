import {
  type ClientMessage as ClientMessage20251125,
  type ClientNotification as ClientNotification20251125,
  type ClientRequest as ClientRequest20251125,
  clientMessage,
  PROTOCOL as PROTOCOL_2025_11_25,
} from './2025-11-25.js'
import {
  type ClientMessage as ClientMessage20260728,
  type ClientNotification as ClientNotification20260728,
  type ClientRequest as ClientRequest20260728,
  type CreateTaskResult,
  createTaskResult,
  type DetailedTask,
  type DiscoverRequest,
  type DiscoverResult,
  declaresTasksExtension,
  discoverResult,
  type InputRequest,
  type InputRequiredResult,
  type InputResponse,
  inputRequest,
  inputRequests,
  inputResponse,
  inputResponses,
  isCreateTaskResult,
  isInputRequiredResult,
  META_CLIENT_CAPABILITIES,
  META_PROTOCOL_VERSION,
  PROTOCOL as PROTOCOL_2026_07_28,
  TASKS_EXTENSION,
  type Task,
  type TaskNotification,
  type TaskStatus,
  type TasksAcknowledgement,
  type TasksCancelRequest,
  type TasksGetRequest,
  type TasksGetResult,
  type TasksUpdateRequest,
} from './2026-07-28.js'
import type { ProtocolDefinition, ProtocolVersion } from './types.js'

export type ClientRequest = ClientRequest20251125 | ClientRequest20260728
export type ClientNotification = ClientNotification20251125 | ClientNotification20260728
export type ClientMessage = ClientMessage20251125 | ClientMessage20260728

export type {
  CreateTaskResult,
  DetailedTask,
  DiscoverRequest,
  DiscoverResult,
  InputRequest,
  InputRequiredResult,
  InputResponse,
  Task,
  TaskNotification,
  TaskStatus,
  TasksAcknowledgement,
  TasksCancelRequest,
  TasksGetRequest,
  TasksGetResult,
  TasksUpdateRequest,
}
export {
  clientMessage,
  createTaskResult,
  declaresTasksExtension,
  discoverResult,
  inputRequest,
  inputRequests,
  inputResponse,
  inputResponses,
  isCreateTaskResult,
  isInputRequiredResult,
  META_CLIENT_CAPABILITIES,
  META_PROTOCOL_VERSION,
  TASKS_EXTENSION,
}

export const PROTOCOL_VERSIONS = [
  '2026-07-28',
  '2025-11-25',
] as const satisfies ReadonlyArray<ProtocolVersion>

export function isSupportedProtocolVersion(version: string): version is ProtocolVersion {
  return (PROTOCOL_VERSIONS as ReadonlyArray<string>).includes(version)
}

export function isHandshakeRequired(protocol: ProtocolDefinition): boolean {
  return protocol.clientMethods.has('initialize')
}

export function isPerRequestLogLevel(protocol: ProtocolDefinition): boolean {
  return !protocol.clientMethods.has('logging/setLevel')
}

export const PROTOCOLS: Record<ProtocolVersion, ProtocolDefinition> = {
  '2025-11-25': PROTOCOL_2025_11_25,
  '2026-07-28': PROTOCOL_2026_07_28,
}

export type {
  ClientRequestContext,
  ProtocolDefinition,
  ProtocolVersion,
  RequestMetaInfo,
  ServerResultContext,
} from './types.js'
export { INPUT_REQUEST_CAPABILITIES } from './types.js'
