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

// Reserved _meta keys, specification/2026-07-28/basic/index#meta
export const META_PROTOCOL_VERSION = 'io.modelcontextprotocol/protocolVersion'
export const META_CLIENT_INFO = 'io.modelcontextprotocol/clientInfo'
export const META_CLIENT_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities'
export const META_LOG_LEVEL = 'io.modelcontextprotocol/logLevel'
export const META_SERVER_INFO = 'io.modelcontextprotocol/serverInfo'
export const TASKS_EXTENSION = 'io.modelcontextprotocol/tasks'

export function declaresTasksExtension(capabilities: ClientCapabilities | undefined): boolean {
  // Same rule as `readExtension(capabilities, TASKS)`, inlined to avoid an import cycle.
  const settings = capabilities?.extensions?.[TASKS_EXTENSION]
  return settings != null && settings.revision === undefined
}

/** The protocol `_meta` every request carries in this revision. */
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

/** Composes a request schema with this revision's required `_meta`. */
export function withProtocolMeta<S extends Schema>(schema: S) {
  return {
    allOf: [
      schema,
      {
        // `type: 'object'` on the inner `params` is required, not decorative: without it Ajv's
        // `strictTypes` warns for every `properties`/`required` here, and those warnings go to
        // stderr -- the log channel of every stdio MCP server that loads this package.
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

/**
 * Composes a request schema with this revision's MRTR retry fields (SEP-2322).
 *
 * Applied only to the three methods that can suspend. The specification reserves these two names
 * on client-initiated requests, so a method that cannot suspend must not admit them: a
 * `tools/list` carrying `inputResponses` is a client bug, not a retry. Enforced on the wire by
 * `forbidRetryParams` below, applied to every other member of `clientRequest`.
 *
 * Both are optional -- round one carries neither.
 */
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

/**
 * Composes a request schema that rejects SEP-2322's retry fields (the `withRetryParams`
 * counterpart): a method that cannot suspend must not admit `inputResponses`/`requestState`,
 * so a peer sending either to `tools/list` or another non-suspending method fails validation
 * instead of silently reaching a handler that never asked for them.
 */
function forbidRetryParams<S extends Schema>(schema: S) {
  return {
    allOf: [
      schema,
      {
        properties: {
          // `type: 'object'` on each `not` branch is required, not decorative -- see
          // `withProtocolMeta` above for why an untyped `required` warns under Ajv's strictTypes.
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

/**
 * A single embedded input request inside an `input_required` result (SEP-2322): a sampling,
 * elicitation or roots request carried in-band as `{ method, params }`.
 *
 * Deliberately not `createMessageRequest`/`elicitRequest`/`listRootsRequest`: those build on
 * `request`, which requires `jsonrpc` and `id`. An embedded request is de-JSON-RPC'd -- it never
 * travels as a JSON-RPC request in this revision, because this revision has no server-initiated
 * requests at all. `additionalProperties: false` so the envelope cannot be smuggled back in.
 */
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

/**
 * A map of embedded input requests, keyed by server-assigned identifiers unique to one request.
 *
 * `minProperties: 1` rejects an empty map on the wire. The `inputRequiredResult` `anyOf` only
 * asserts key *presence*, so `{ inputRequests: {} }` would otherwise validate and drive the client
 * into a `requestState`-less retry loop that repeats byte-identically until the round cap trips.
 */
export const inputRequests = {
  additionalProperties: inputRequest,
  minProperties: 1,
  type: 'object',
} as const satisfies Schema

/**
 * A single embedded input response: the *bare* result for its request, never wrapped in a
 * `{ method, result }` envelope and never carrying this revision's `resultType` -- a suspended
 * exchange's sub-answers are not themselves protocol results.
 */
export const inputResponse = {
  anyOf: [createMessageResult, elicitResult, listRootsResult],
} as const satisfies Schema
export type InputResponse = FromSchema<typeof inputResponse>

/** A map of embedded input responses, keyed as the server keyed its `inputRequests`. */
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

/** Requests a client may send in this revision, each carrying the required `_meta`. */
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

/**
 * Notifications a client may send in this revision. `2025-11-25`'s `initialized` and
 * `roots/list_changed` are excluded: the former only means something as part of the
 * handshake this revision drops (`isHandshakeRequired` is `false` here, since `initialize` is
 * absent from `clientMethods`), and the latter only means something if a server can ask for the
 * roots list back, which no `2026-07-28` server can (`serverMethods` carries no `roots/list`).
 *
 * Both members that remain build on `notification`, whose `params` already admits the `_meta`
 * that `decorateNotification` stamps below.
 */
export const clientNotification = {
  anyOf: [cancelledNotification, progressNotification],
} as const satisfies Schema
export type ClientNotification = FromSchema<typeof clientNotification>

export const clientMessage = {
  anyOf: [clientRequest, clientNotification, clientResponse],
} as const satisfies Schema
export type ClientMessage = ClientRequest | ClientNotification | FromSchema<typeof clientResponse>

/**
 * Notifications a server may send in this revision. `2025-11-25`'s
 * `elicitation/complete` is excluded: it only means something as the tail end of an
 * `elicitation/create` request, which no `2026-07-28` server can send (`serverMethods` is
 * empty).
 */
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

/**
 * Every result on this revision carries a `resultType`: `'complete'` for a terminal answer,
 * `'input_required'` for one suspended on MRTR input. Applied per union member rather than once
 * around the union, so a result must be both a known shape *and* be labelled complete -- a
 * suspended result is `inputRequiredResult` below, never a terminal shape wearing a different
 * label.
 */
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

/**
 * An empty result on this revision: `_meta` and the mandatory `resultType`, nothing else.
 *
 * Purpose-built rather than `withResultType(emptyResult)` -- `additionalProperties: false` in
 * one `allOf` branch rejects the `resultType` the other branch adds, so the two cannot be
 * composed.
 */
export const emptyResult = {
  additionalProperties: false,
  properties: {
    _meta: metadata,
    resultType: { const: 'complete', type: 'string' },
  },
  required: ['resultType'],
  type: 'object',
} as const satisfies Schema

/**
 * A result suspended on MRTR input (SEP-2322): `resultType: 'input_required'` stands in for a
 * terminal answer, carrying the server's `inputRequests` and/or an opaque `requestState` the
 * client must echo back unmodified.
 *
 * Modeled directly off SEP-2322's `InputRequiredResult extends Result` rather than composed with
 * any terminal shape: a suspended `tools/call` has none of `callToolResult`'s required `content`.
 *
 * Closed (`additionalProperties: false`) and limited to exactly SEP-2322's four fields. The
 * `anyOf` expresses the specification's at-least-one rule: a suspension that asks for nothing and
 * carries no state tells the client neither what to do nor what to echo.
 */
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

/**
 * `Omit` over a union type is not distributive -- it collapses to a single object built from the
 * union's *common* keys, which would erase the `anyOf`-derived at-least-one-of constraint below.
 * Distributing over `T` first (`T extends unknown ? ... : never`) applies `Omit` to each union
 * member individually and re-unions the results, keeping the constraint intact.
 */
type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never

/**
 * Derived from `inputRequiredResult` rather than hand-written, so the schema's `anyOf`
 * (at-least-one-of `inputRequests`/`requestState`) is enforced at compile time, not only at
 * runtime and on the wire. `_meta` is excluded: no handler constructs one, and admitting it here
 * would only widen what a consumer may assume is present.
 *
 * The two places that construct this type directly -- `@mokei/context-server`'s `inputRequired()`
 * and `@mokei/context-client`'s `InputRequiredRoundsExceededError` construction in `mrtr.ts` --
 * assemble the object through conditional spreads or an already-validated rest object, which
 * TypeScript cannot narrow to a specific union member. Both assert `as InputRequiredResult`, and
 * the invariant is enforced before each: `inputRequired()` throws on the empty case in the
 * statement directly above its assertion, while the client's value arrives from the wire, where
 * the RPC read loop has already validated it against this schema -- `anyOf` included -- and failed
 * the exchange rather than resolving it if it did not hold.
 */
export type InputRequiredResult = DistributiveOmit<FromSchema<typeof inputRequiredResult>, '_meta'>

/**
 * A discriminator check, not a validator: the wire schema has already enforced the shape by the
 * time a result reaches here, and re-validating would duplicate that in a second place.
 */
export function isInputRequiredResult(value: unknown): value is InputRequiredResult {
  return (
    value != null &&
    typeof value === 'object' &&
    (value as { resultType?: unknown }).resultType === 'input_required'
  )
}

/**
 * Results a server may return in this revision. No `initializeResult`: there is no handshake.
 * `discoverResult` is a member here, which is what lets a `server/discover` answer be
 * validated rather than cast.
 *
 * `subscriptionsListenResult` is deliberately not `withResultType(...)`: it carries no
 * `resultType` at all, only `_meta[subscriptionId]`. It is sent once, on graceful teardown of a
 * `subscriptions/listen` stream -- everything the stream delivers before then arrives as
 * out-of-band notifications, never as members of this union.
 */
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
/**
 * Spelled as a union of per-member `FromSchema`s rather than `FromSchema<typeof serverResult>`.
 * The two are equivalent (`FromSchema` distributes over `anyOf` and over `allOf`), but deriving the
 * whole union in one instantiation tips `FromSchema` past its recursion-depth ceiling once a
 * downstream package type-checks this revision's emitted `.d.ts` without `skipLibCheck` (TS2589).
 * Per member each derivation stays shallow, so the union assembles without blowing the limit.
 */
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

/** A server sends no requests in this revision -- only notifications and responses. */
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
  // `logging/setLevel` is absent from `clientMethods` below: there is no session-level opt-in
  // left, so log level travels per request in `_meta` instead (`readRequestMeta().logLevel`).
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
  // Mirrors `clientNotification` above: `notifications/initialized` and
  // `notifications/roots/list_changed` are gone with the handshake and with server-initiated
  // `roots/list`, so sending either would put a frame on the wire this revision's own
  // `clientMessage` union rejects.
  clientNotifications: new Set(['notifications/cancelled', 'notifications/progress']),
  serverMethods: new Set<string>(),
  // Empty `serverMethods` and a populated `inputRequestMethods` are the same fact stated twice:
  // this revision sends no server-initiated requests, so sampling, elicitation and roots reach the
  // client only as requests embedded in an `input_required` result (SEP-2322).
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
  // Only the version key, never the `clientInfo`/`clientCapabilities`/`logLevel` that
  // `decorateRequest` adds: those describe a request, and a notification is not one. The version
  // is what a peer needs and the one thing it cannot infer -- there is no handshake to have
  // agreed it and, on a transport that carries each exchange separately, no session to have
  // recorded it, so an unstamped notification is unroutable and cannot cancel anything.
  // `clientNotification` above admits this: both members build on `notification`, whose
  // `params` declares `_meta: metadata` (open) and `additionalProperties: {}` -- unlike a
  // request's `withProtocolMeta`, which would additionally *require* the request envelope.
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
  // A handler that returns an `input_required` result has answered with a suspension, not with a
  // terminal value. Stamping `resultType: 'complete'` over it would relabel the frame as an answer
  // it is not, and the client would then hand a contentless `callToolResult` to its caller.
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
