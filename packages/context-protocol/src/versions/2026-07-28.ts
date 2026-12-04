import type { FromSchema, Schema } from '@sozai/schema'

import { clientResponse } from '../client.js'
import { completeRequest, completeResult } from '../completion.js'
import { elicitRequestParams, elicitResult } from '../elicitation.js'
import {
  eventsActiveNotification,
  eventsErrorNotification,
  eventsEventNotification,
  eventsHeartbeatNotification,
  eventsListChangedNotification,
  eventsTerminatedNotification,
  listEventsRequest,
  listEventsResultSchema,
  pollEventsRequest,
  pollEventsResultSchema,
  streamEventsRequest,
} from '../events.js'
import {
  type ClientCapabilities,
  clientCapabilities,
  implementation,
  serverCapabilities,
} from '../initialize.js'
import { loggingLevel, loggingMessageNotification } from '../logging.js'
import {
  getPromptRequest,
  getPromptResult,
  listPromptsRequest,
  listPromptsResult,
  promptListChangedNotification,
} from '../prompt.js'
import {
  listResourcesRequest,
  listResourcesResult,
  listResourceTemplatesRequest,
  listResourceTemplatesResult,
  readResourceRequest,
  readResourceResult,
  resourceListChangedNotification,
  resourceUpdatedNotification,
} from '../resource.js'
import { listRootsResult } from '../root.js'
import type { Request } from '../rpc.js'
import {
  cacheableResult,
  cancelledNotification,
  error,
  errorResponse,
  metadata,
  notification,
  progressNotification,
  request,
  response,
  result,
} from '../rpc.js'
import { createMessageRequestParams, createMessageResult } from '../sampling.js'
import {
  getSkillRequest,
  getSkillResult,
  listSkillsRequest,
  listSkillsResult,
  readResourceDirectoryRequest,
  readResourceDirectoryResult,
} from '../skills.js'
import {
  subscriptionsAcknowledgedNotification,
  subscriptionsListenRequest,
  subscriptionsListenResult,
} from '../subscriptions.js'
import {
  callToolRequest,
  callToolResult,
  listToolsRequest,
  listToolsResult,
  toolListChangedNotification,
} from '../tool.js'
import type {
  ClientRequestContext,
  ProtocolDefinition,
  RequestMetaInfo,
  ServerResultContext,
} from './types.js'

export const PROTOCOL_VERSION = '2026-07-28'

export const META_PROTOCOL_VERSION = 'io.modelcontextprotocol/protocolVersion'
export const META_CLIENT_INFO = 'io.modelcontextprotocol/clientInfo'
export const META_CLIENT_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities'
export const META_LOG_LEVEL = 'io.modelcontextprotocol/logLevel'
export const META_SERVER_INFO = 'io.modelcontextprotocol/serverInfo'
export const TASKS_EXTENSION = 'io.modelcontextprotocol/tasks'

export function declaresTasksExtension(capabilities: ClientCapabilities | undefined): boolean {
  const settings = capabilities?.extensions?.[TASKS_EXTENSION]
  return settings != null && settings.revision === undefined
}

export const requestMeta = {
  properties: {
    [META_PROTOCOL_VERSION]: { type: 'string' },
    [META_CLIENT_INFO]: implementation,
    [META_CLIENT_CAPABILITIES]: clientCapabilities,
    [META_LOG_LEVEL]: loggingLevel,
  },
  required: [META_PROTOCOL_VERSION, META_CLIENT_CAPABILITIES],
  type: 'object',
} as const satisfies Schema

export function withProtocolMeta<S extends Schema>(schema: S) {
  return {
    allOf: [
      schema,
      {
        properties: {
          params: {
            properties: { _meta: requestMeta },
            required: ['_meta'],
            type: 'object',
          },
        },
        required: ['params'],
        type: 'object',
      },
    ],
  } as const satisfies Schema
}

export function withRetryParams<S extends Schema>(schema: S) {
  return {
    allOf: [
      schema,
      {
        properties: {
          params: {
            properties: { inputResponses, requestState: { type: 'string' } },
            type: 'object',
          },
        },
        required: ['params'],
        type: 'object',
      },
    ],
  } as const satisfies Schema
}

function forbidRetryParams<S extends Schema>(schema: S) {
  return {
    allOf: [
      schema,
      {
        properties: {
          params: {
            not: {
              anyOf: [
                { required: ['inputResponses'], type: 'object' },
                { required: ['requestState'], type: 'object' },
              ],
            },
          },
        },
        required: ['params'],
        type: 'object',
      },
    ],
  } as const satisfies Schema
}

export const discoverRequest = {
  description: "Queries a server's supported protocol versions, capabilities and identity.",
  allOf: [
    request,
    {
      properties: { method: { const: 'server/discover', type: 'string' } },
      required: ['method'],
      type: 'object',
    },
  ],
} as const satisfies Schema
export type DiscoverRequest = FromSchema<typeof discoverRequest>

export const discoverResult = {
  allOf: [
    result,
    cacheableResult,
    {
      properties: {
        capabilities: serverCapabilities,
        instructions: { type: 'string' },
        resultType: { const: 'complete', type: 'string' },
        supportedVersions: { items: { type: 'string' }, type: 'array' },
      },
      required: ['capabilities', 'resultType', 'supportedVersions'],
      type: 'object',
    },
  ],
} as const satisfies Schema
export type DiscoverResult = FromSchema<typeof discoverResult>

export const inputRequest = {
  anyOf: [
    {
      additionalProperties: false,
      properties: {
        method: { const: 'sampling/createMessage', type: 'string' },
        params: createMessageRequestParams,
      },
      required: ['method', 'params'],
      type: 'object',
    },
    {
      additionalProperties: false,
      properties: {
        method: { const: 'elicitation/create', type: 'string' },
        params: elicitRequestParams,
      },
      required: ['method', 'params'],
      type: 'object',
    },
    {
      additionalProperties: false,
      properties: {
        method: { const: 'roots/list', type: 'string' },
        params: { additionalProperties: {}, type: 'object' },
      },
      required: ['method'],
      type: 'object',
    },
  ],
} as const satisfies Schema
export type InputRequest = FromSchema<typeof inputRequest>

export const inputRequests = {
  additionalProperties: inputRequest,
  minProperties: 1,
  type: 'object',
} as const satisfies Schema

export const inputResponse = {
  anyOf: [createMessageResult, elicitResult, listRootsResult],
} as const satisfies Schema
export type InputResponse = FromSchema<typeof inputResponse>

export const inputResponses = {
  additionalProperties: inputResponse,
  type: 'object',
} as const satisfies Schema

export const taskStatus = {
  enum: ['working', 'input_required', 'completed', 'failed', 'cancelled'],
  type: 'string',
} as const satisfies Schema
export type TaskStatus = FromSchema<typeof taskStatus>

export const task = {
  properties: {
    taskId: { type: 'string' },
    status: taskStatus,
    statusMessage: { type: 'string' },
    createdAt: { format: 'date-time', type: 'string' },
    lastUpdatedAt: { format: 'date-time', type: 'string' },
    ttlMs: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
    pollIntervalMs: { type: 'integer' },
  },
  required: ['taskId', 'status', 'createdAt', 'lastUpdatedAt', 'ttlMs'],
  type: 'object',
} as const satisfies Schema
export type Task = FromSchema<typeof task>

const detailedTaskProperties = {
  ...task.properties,
  _meta: metadata,
  resultType: { const: 'complete', type: 'string' },
} as const

export const detailedTask = {
  allOf: [
    task,
    {
      anyOf: [
        {
          additionalProperties: false,
          properties: { ...detailedTaskProperties, status: { const: 'working' } },
          required: ['status'],
          type: 'object',
        },
        {
          additionalProperties: false,
          properties: {
            ...detailedTaskProperties,
            status: { const: 'input_required' },
            inputRequests,
          },
          required: ['status', 'inputRequests'],
          type: 'object',
        },
        {
          additionalProperties: false,
          properties: {
            ...detailedTaskProperties,
            status: { const: 'completed' },
            result: callToolResult,
          },
          required: ['status', 'result'],
          type: 'object',
        },
        {
          additionalProperties: false,
          properties: { ...detailedTaskProperties, status: { const: 'failed' }, error },
          required: ['status', 'error'],
          type: 'object',
        },
        {
          additionalProperties: false,
          properties: { ...detailedTaskProperties, status: { const: 'cancelled' } },
          required: ['status'],
          type: 'object',
        },
      ],
    },
  ],
} as const satisfies Schema
export type DetailedTask =
  | (Task & { status: 'working' })
  | (Task & { status: 'input_required'; inputRequests: Record<string, InputRequest> })
  | (Task & { status: 'completed'; result: FromSchema<typeof callToolResult> })
  | (Task & { status: 'failed'; error: FromSchema<typeof error> })
  | (Task & { status: 'cancelled' })

export const tasksGetRequest = {
  allOf: [
    request,
    {
      properties: {
        method: { const: 'tasks/get', type: 'string' },
        params: {
          properties: { taskId: { type: 'string' } },
          required: ['taskId'],
          type: 'object',
        },
      },
      required: ['method', 'params'],
      type: 'object',
    },
  ],
} as const satisfies Schema
export type TasksGetRequest = FromSchema<typeof tasksGetRequest>

export const tasksUpdateRequest = {
  allOf: [
    request,
    {
      properties: {
        method: { const: 'tasks/update', type: 'string' },
        params: {
          properties: { taskId: { type: 'string' }, inputResponses },
          required: ['taskId', 'inputResponses'],
          type: 'object',
        },
      },
      required: ['method', 'params'],
      type: 'object',
    },
  ],
} as const satisfies Schema
export type TasksUpdateRequest = FromSchema<typeof tasksUpdateRequest>

export const tasksCancelRequest = {
  allOf: [
    request,
    {
      properties: {
        method: { const: 'tasks/cancel', type: 'string' },
        params: {
          properties: { taskId: { type: 'string' } },
          required: ['taskId'],
          type: 'object',
        },
      },
      required: ['method', 'params'],
      type: 'object',
    },
  ],
} as const satisfies Schema
export type TasksCancelRequest = FromSchema<typeof tasksCancelRequest>

export const createTaskResult = {
  additionalProperties: false,
  properties: {
    ...task.properties,
    _meta: metadata,
    resultType: { const: 'task', type: 'string' },
  },
  required: [...task.required, 'resultType'],
  type: 'object',
} as const satisfies Schema
export type CreateTaskResult = Task & { resultType: 'task' }

export function isCreateTaskResult(value: unknown): value is CreateTaskResult {
  return (
    value != null &&
    typeof value === 'object' &&
    (value as { resultType?: unknown }).resultType === 'task'
  )
}

export const tasksGetResult = {
  allOf: [
    detailedTask,
    {
      properties: { resultType: { const: 'complete', type: 'string' } },
      required: ['resultType'],
      type: 'object',
    },
  ],
} as const satisfies Schema
export type TasksGetResult = DetailedTask & { resultType: 'complete' }

export const tasksAcknowledgement = {
  additionalProperties: false,
  properties: { _meta: metadata, resultType: { const: 'complete', type: 'string' } },
  required: ['resultType'],
  type: 'object',
} as const satisfies Schema
export type TasksAcknowledgement = FromSchema<typeof tasksAcknowledgement>

export const taskNotification = {
  allOf: [
    notification,
    {
      properties: {
        method: { const: 'notifications/tasks', type: 'string' },
        params: detailedTask,
      },
      required: ['method', 'params'],
      type: 'object',
    },
  ],
} as const satisfies Schema
export type TaskNotification = {
  [key: string]: unknown
  jsonrpc: '2.0'
  method: 'notifications/tasks'
  params: DetailedTask
}

export const clientRequest = {
  anyOf: [
    withProtocolMeta(forbidRetryParams(discoverRequest)),
    withProtocolMeta(forbidRetryParams(completeRequest)),
    withProtocolMeta(withRetryParams(getPromptRequest)),
    withProtocolMeta(forbidRetryParams(listPromptsRequest)),
    withProtocolMeta(forbidRetryParams(listResourcesRequest)),
    withProtocolMeta(forbidRetryParams(listResourceTemplatesRequest)),
    withProtocolMeta(withRetryParams(readResourceRequest)),
    withProtocolMeta(forbidRetryParams(listToolsRequest)),
    withProtocolMeta(withRetryParams(callToolRequest)),
    withProtocolMeta(forbidRetryParams(tasksGetRequest)),
    withProtocolMeta({
      allOf: [
        tasksUpdateRequest,
        {
          properties: { params: { not: { required: ['requestState'], type: 'object' } } },
          required: ['params'],
          type: 'object',
        },
      ],
    }),
    withProtocolMeta(forbidRetryParams(tasksCancelRequest)),
    withProtocolMeta(forbidRetryParams(subscriptionsListenRequest)),
    withProtocolMeta(forbidRetryParams(listSkillsRequest)),
    withProtocolMeta(forbidRetryParams(getSkillRequest)),
    withProtocolMeta(forbidRetryParams(readResourceDirectoryRequest)),
    withProtocolMeta(forbidRetryParams(listEventsRequest)),
    withProtocolMeta(forbidRetryParams(pollEventsRequest)),
    withProtocolMeta(forbidRetryParams(streamEventsRequest)),
  ],
} as const satisfies Schema
export type ClientRequest =
  | FromSchema<typeof discoverRequest>
  | FromSchema<typeof completeRequest>
  | FromSchema<typeof getPromptRequest>
  | FromSchema<typeof listPromptsRequest>
  | FromSchema<typeof listResourcesRequest>
  | FromSchema<typeof listResourceTemplatesRequest>
  | FromSchema<typeof readResourceRequest>
  | FromSchema<typeof listToolsRequest>
  | FromSchema<typeof callToolRequest>
  | TasksGetRequest
  | TasksUpdateRequest
  | TasksCancelRequest
  | FromSchema<typeof subscriptionsListenRequest>
  | FromSchema<typeof listSkillsRequest>
  | FromSchema<typeof getSkillRequest>
  | FromSchema<typeof readResourceDirectoryRequest>
  | FromSchema<typeof listEventsRequest>
  | FromSchema<typeof pollEventsRequest>
  | FromSchema<typeof streamEventsRequest>

export const clientNotification = {
  anyOf: [cancelledNotification, progressNotification],
} as const satisfies Schema
export type ClientNotification = FromSchema<typeof clientNotification>

export const clientMessage = {
  anyOf: [clientRequest, clientNotification, clientResponse],
} as const satisfies Schema
export type ClientMessage = ClientRequest | ClientNotification | FromSchema<typeof clientResponse>

export const serverNotification = {
  anyOf: [
    cancelledNotification,
    loggingMessageNotification,
    progressNotification,
    resourceUpdatedNotification,
    resourceListChangedNotification,
    toolListChangedNotification,
    promptListChangedNotification,
    subscriptionsAcknowledgedNotification,
    taskNotification,
    eventsActiveNotification,
    eventsEventNotification,
    eventsHeartbeatNotification,
    eventsErrorNotification,
    eventsTerminatedNotification,
    eventsListChangedNotification,
  ],
} as const satisfies Schema

function withResultType<S extends Schema>(schema: S) {
  return {
    allOf: [
      schema,
      {
        properties: { resultType: { const: 'complete', type: 'string' } },
        required: ['resultType'],
        type: 'object',
      },
    ],
  } as const satisfies Schema
}

export const emptyResult = {
  additionalProperties: false,
  properties: {
    _meta: metadata,
    resultType: { const: 'complete', type: 'string' },
  },
  required: ['resultType'],
  type: 'object',
} as const satisfies Schema

export const inputRequiredResult = {
  additionalProperties: false,
  anyOf: [{ required: ['inputRequests'] }, { required: ['requestState'] }],
  properties: {
    _meta: metadata,
    inputRequests,
    requestState: { type: 'string' },
    resultType: { const: 'input_required', type: 'string' },
  },
  required: ['resultType'],
  type: 'object',
} as const satisfies Schema

type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never

export type InputRequiredResult = DistributiveOmit<FromSchema<typeof inputRequiredResult>, '_meta'>

export function isInputRequiredResult(value: unknown): value is InputRequiredResult {
  return (
    value != null &&
    typeof value === 'object' &&
    (value as { resultType?: unknown }).resultType === 'input_required'
  )
}

export const serverResult = {
  anyOf: [
    emptyResult,
    inputRequiredResult,
    createTaskResult,
    tasksGetResult,
    discoverResult,
    subscriptionsListenResult,
    withResultType(completeResult),
    withResultType(getPromptResult),
    withResultType(listPromptsResult),
    withResultType(listResourcesResult),
    withResultType(listResourceTemplatesResult),
    withResultType(readResourceResult),
    withResultType(callToolResult),
    withResultType(listToolsResult),
    withResultType(listSkillsResult),
    withResultType(getSkillResult),
    withResultType(readResourceDirectoryResult),
    withResultType(listEventsResultSchema),
    withResultType(pollEventsResultSchema),
  ],
} as const satisfies Schema
type CompleteResultOf<S extends Schema> = FromSchema<S> & { resultType: 'complete' }
export type ServerResult =
  | FromSchema<typeof emptyResult>
  | FromSchema<typeof inputRequiredResult>
  | CreateTaskResult
  | TasksGetResult
  | FromSchema<typeof discoverResult>
  | FromSchema<typeof subscriptionsListenResult>
  | CompleteResultOf<typeof completeResult>
  | CompleteResultOf<typeof getPromptResult>
  | CompleteResultOf<typeof listPromptsResult>
  | CompleteResultOf<typeof listResourcesResult>
  | CompleteResultOf<typeof listResourceTemplatesResult>
  | CompleteResultOf<typeof readResourceResult>
  | CompleteResultOf<typeof callToolResult>
  | CompleteResultOf<typeof listToolsResult>
  | CompleteResultOf<typeof listSkillsResult>
  | CompleteResultOf<typeof getSkillResult>
  | CompleteResultOf<typeof readResourceDirectoryResult>
  | CompleteResultOf<typeof listEventsResultSchema>
  | CompleteResultOf<typeof pollEventsResultSchema>

export const serverResponse = {
  anyOf: [
    errorResponse,
    {
      allOf: [
        response,
        {
          properties: { result: serverResult },
          required: ['result'],
          type: 'object',
        },
      ],
    },
  ],
} as const satisfies Schema

export const serverMessage = {
  anyOf: [serverNotification, serverResponse],
} as const satisfies Schema

function asRecord(value: unknown): Record<string, unknown> {
  return value != null && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

export const PROTOCOL = {
  version: PROTOCOL_VERSION,
  requiresRequestMeta: true,
  requiresCacheHints: true,
  clientMethods: new Set([
    'server/discover',
    'completion/complete',
    'prompts/get',
    'prompts/list',
    'resources/list',
    'resources/read',
    'resources/templates/list',
    'tools/call',
    'tools/list',
    'tasks/get',
    'tasks/update',
    'tasks/cancel',
    'subscriptions/listen',
    'skills/list',
    'skills/get',
    'resources/directory/read',
    'events/list',
    'events/poll',
    'events/stream',
  ]),
  clientNotifications: new Set(['notifications/cancelled', 'notifications/progress']),
  serverMethods: new Set<string>(),
  inputRequestMethods: new Set(['sampling/createMessage', 'elicitation/create', 'roots/list']),
  clientMessage,
  serverMessage,
  decorateRequest: (params: unknown, context: ClientRequestContext): unknown => {
    const base = asRecord(params)
    const meta: Record<string, unknown> = {
      ...asRecord(base._meta),
      [META_PROTOCOL_VERSION]: PROTOCOL_VERSION,
      [META_CLIENT_CAPABILITIES]: context.capabilities,
    }
    if (context.clientInfo != null) {
      meta[META_CLIENT_INFO] = context.clientInfo
    }
    if (context.logLevel != null) {
      meta[META_LOG_LEVEL] = context.logLevel
    }
    return { ...base, _meta: meta }
  },
  decorateNotification: (params: unknown): unknown => {
    const base = asRecord(params)
    return {
      ...base,
      _meta: { ...asRecord(base._meta), [META_PROTOCOL_VERSION]: PROTOCOL_VERSION },
    }
  },
  readRequestMeta: (incoming: Request): RequestMetaInfo => {
    const meta = asRecord(asRecord(incoming.params)._meta)
    return {
      protocolVersion: meta[META_PROTOCOL_VERSION] as string | undefined,
      clientInfo: meta[META_CLIENT_INFO] as RequestMetaInfo['clientInfo'],
      clientCapabilities: meta[META_CLIENT_CAPABILITIES] as RequestMetaInfo['clientCapabilities'],
      logLevel: meta[META_LOG_LEVEL] as RequestMetaInfo['logLevel'],
    }
  },
  wrapResult: (
    value: Record<string, unknown>,
    context: ServerResultContext,
  ): Record<string, unknown> => {
    return {
      ...value,
      resultType:
        value.resultType === 'input_required' || value.resultType === 'task'
          ? value.resultType
          : 'complete',
      _meta: { ...asRecord(value._meta), [META_SERVER_INFO]: context.serverInfo },
    }
  },
} satisfies ProtocolDefinition
