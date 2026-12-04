import { createValidator } from '@sozai/schema'
import { describe, expect, test, vi } from 'vitest'

import {
  type ClientRequests,
  declaresTasksExtension,
  HEADER_MISMATCH,
  isCreateTaskResult,
  isHandshakeRequired,
  isPerRequestLogLevel,
  isSupportedProtocolVersion,
  LATEST_PROTOCOL_VERSION,
  MISSING_REQUIRED_CLIENT_CAPABILITY,
  PROTOCOL_VERSIONS,
  PROTOCOLS,
  type ProtocolVersion,
  TASKS_EXTENSION,
  UNSUPPORTED_PROTOCOL_VERSION,
} from '../src/index.js'
import {
  clientNotification as CLIENT_NOTIFICATION_2025_11_25,
  serverNotification as SERVER_NOTIFICATION_2025_11_25,
  serverRequest as SERVER_REQUEST_2025_11_25,
} from '../src/versions/2025-11-25.js'
import {
  clientNotification as CLIENT_NOTIFICATION_2026_07_28,
  PROTOCOL as PROTOCOL_2026_07_28,
} from '../src/versions/2026-07-28.js'

const CLIENT_NOTIFICATION_UNIONS: Record<ProtocolVersion, { anyOf: ReadonlyArray<unknown> }> = {
  '2025-11-25': CLIENT_NOTIFICATION_2025_11_25,
  '2026-07-28': CLIENT_NOTIFICATION_2026_07_28,
}

function unionMethods(union: { anyOf: ReadonlyArray<unknown> }): Set<string> {
  const found = new Set<string>()
  const visit = (node: unknown): void => {
    if (node == null || typeof node !== 'object') {
      return
    }
    const record = node as Record<string, unknown>
    const properties = record.properties as Record<string, { const?: unknown }> | undefined
    if (typeof properties?.method?.const === 'string') {
      found.add(properties.method.const)
    }
    for (const key of ['allOf', 'anyOf', 'oneOf'] as const) {
      const branches = record[key]
      if (Array.isArray(branches)) {
        for (const branch of branches) {
          visit(branch)
        }
      }
    }
  }
  for (const member of union.anyOf) {
    visit(member)
  }
  return found
}

describe('protocol versions', () => {
  test('lists both supported revisions, newest first', () => {
    expect(PROTOCOL_VERSIONS).toEqual(['2026-07-28', '2025-11-25'])
    expect(LATEST_PROTOCOL_VERSION).toBe('2026-07-28')
  })

  test('recognises supported revisions only', () => {
    expect(isSupportedProtocolVersion('2026-07-28')).toBe(true)
    expect(isSupportedProtocolVersion('2025-11-25')).toBe(true)
    expect(isSupportedProtocolVersion('1900-01-01')).toBe(false)
  })

  test('allocates the spec-reserved error codes', () => {
    expect(HEADER_MISMATCH).toBe(-32020)
    expect(MISSING_REQUIRED_CLIENT_CAPABILITY).toBe(-32021)
    expect(UNSUPPORTED_PROTOCOL_VERSION).toBe(-32022)
  })

  test('isHandshakeRequired derives from clientMethods', () => {
    expect(isHandshakeRequired(PROTOCOLS['2025-11-25'])).toBe(true)
    expect(isHandshakeRequired(PROTOCOLS['2026-07-28'])).toBe(false)
  })

  test('isPerRequestLogLevel derives from clientMethods', () => {
    expect(isPerRequestLogLevel(PROTOCOLS['2025-11-25'])).toBe(false)
    expect(isPerRequestLogLevel(PROTOCOLS['2026-07-28'])).toBe(true)
  })
})

describe('2026-07-28 envelope', () => {
  test('decorateRequest adds the required protocol _meta', () => {
    const params = PROTOCOL_2026_07_28.decorateRequest(
      { name: 'echo', arguments: { text: 'hi' } },
      { capabilities: {}, clientInfo: { name: 'Mokei', version: '0.4.0' } },
    ) as Record<string, Record<string, unknown>>
    expect(params._meta?.['io.modelcontextprotocol/protocolVersion']).toBe('2026-07-28')
    expect(params._meta?.['io.modelcontextprotocol/clientCapabilities']).toEqual({})
    expect(params._meta?.['io.modelcontextprotocol/clientInfo']).toEqual({
      name: 'Mokei',
      version: '0.4.0',
    })
    expect(params.name).toBe('echo')
  })

  test('decorateRequest preserves existing _meta such as trace context', () => {
    const params = PROTOCOL_2026_07_28.decorateRequest(
      { _meta: { traceparent: '00-abc-def-01' } },
      { capabilities: {}, logLevel: 'debug' },
    ) as Record<string, Record<string, unknown>>
    expect(params._meta?.traceparent).toBe('00-abc-def-01')
    expect(params._meta?.['io.modelcontextprotocol/logLevel']).toBe('debug')
  })

  test('readRequestMeta reads the protocol fields back', () => {
    const info = PROTOCOL_2026_07_28.readRequestMeta({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': { sampling: {} },
          'io.modelcontextprotocol/logLevel': 'warning',
        },
      },
    })
    expect(info.protocolVersion).toBe('2026-07-28')
    expect(info.clientCapabilities).toEqual({ sampling: {} })
    expect(info.logLevel).toBe('warning')
    expect(info.clientInfo).toBeUndefined()
  })

  test('wrapResult adds resultType and serverInfo', () => {
    const result = PROTOCOL_2026_07_28.wrapResult(
      { tools: [] },
      { serverInfo: { name: 'test', version: '1.0.0' } },
    ) as Record<string, unknown> & { _meta: Record<string, unknown> }
    expect(result.resultType).toBe('complete')
    expect(result._meta['io.modelcontextprotocol/serverInfo']).toEqual({
      name: 'test',
      version: '1.0.0',
    })
    expect(result.tools).toEqual([])
  })
})

describe('protocol records', () => {
  test('2025-11-25 keeps ping, initialize and logging/setLevel', () => {
    const protocol = PROTOCOLS['2025-11-25']
    expect(protocol.requiresRequestMeta).toBe(false)
    expect(protocol.requiresCacheHints).toBe(false)
    expect(protocol.clientMethods.has('ping')).toBe(true)
    expect(protocol.clientMethods.has('initialize')).toBe(true)
    expect(protocol.clientMethods.has('logging/setLevel')).toBe(true)
    expect(protocol.clientMethods.has('server/discover')).toBe(false)
    expect(protocol.serverMethods.has('sampling/createMessage')).toBe(true)
  })

  test('2026-07-28 drops ping, initialize and logging/setLevel, adds server/discover', () => {
    const protocol = PROTOCOLS['2026-07-28']
    expect(protocol.requiresRequestMeta).toBe(true)
    expect(protocol.requiresCacheHints).toBe(true)
    expect(protocol.clientMethods.has('ping')).toBe(false)
    expect(protocol.clientMethods.has('initialize')).toBe(false)
    expect(protocol.clientMethods.has('logging/setLevel')).toBe(false)
    expect(protocol.clientMethods.has('server/discover')).toBe(true)
    expect(protocol.clientMethods.has('tools/call')).toBe(true)
    expect(protocol.serverMethods.size).toBe(0)
  })

  test('2026-07-28 gates subscriptions/listen as a client method', () => {
    expect(PROTOCOLS['2026-07-28'].clientMethods.has('subscriptions/listen')).toBe(true)
  })

  test('notification stamping matches requiresRequestMeta on every revision', () => {
    for (const version of PROTOCOL_VERSIONS) {
      const protocol = PROTOCOLS[version]
      expect(protocol.decorateNotification({ requestId: 1 }), version).toEqual(
        protocol.requiresRequestMeta
          ? { requestId: 1, _meta: { 'io.modelcontextprotocol/protocolVersion': version } }
          : { requestId: 1 },
      )
    }
  })

  test('clientNotifications names exactly the members of its own notification union', () => {
    for (const version of PROTOCOL_VERSIONS) {
      const declared = [...PROTOCOLS[version].clientNotifications].sort()
      expect(declared, version).toEqual(
        [...unionMethods(CLIENT_NOTIFICATION_UNIONS[version])].sort(),
      )
    }
  })

  test('every declared client notification validates, and no undeclared one does', () => {
    const required: Record<string, Record<string, unknown>> = {
      'notifications/cancelled': { requestId: 1 },
      'notifications/progress': { progressToken: 1, progress: 0 },
    }
    const everyKnownMethod = new Set(
      PROTOCOL_VERSIONS.flatMap((version) => [
        ...unionMethods(CLIENT_NOTIFICATION_UNIONS[version]),
      ]),
    )

    for (const version of PROTOCOL_VERSIONS) {
      const protocol = PROTOCOLS[version]
      const validate = createValidator(protocol.clientMessage)
      for (const method of protocol.clientNotifications) {
        const frame = {
          jsonrpc: '2.0',
          method,
          params: protocol.decorateNotification(required[method] ?? {}),
        }
        expect(validate(frame).issues, `${version} rejects declared ${method}`).toBeUndefined()
      }
      const undeclared = [...everyKnownMethod].filter(
        (method) => !protocol.clientNotifications.has(method),
      )
      for (const method of undeclared) {
        const frame = {
          jsonrpc: '2.0',
          method,
          params: protocol.decorateNotification(required[method] ?? {}),
        }
        expect(validate(frame).issues, `${version} admits undeclared ${method}`).toBeDefined()
      }
    }
  })

  test('2025-11-25 serverMethods names exactly the members of its own serverRequest union', () => {
    const declared = [...PROTOCOLS['2025-11-25'].serverMethods].sort()
    expect(declared).toEqual([...unionMethods(SERVER_REQUEST_2025_11_25)].sort())
  })

  test('2025-11-25 serverNotification keeps elicitation/complete and no 2026 members', () => {
    const methods = unionMethods(SERVER_NOTIFICATION_2025_11_25)
    expect([...methods].sort()).toEqual(
      [
        'notifications/cancelled',
        'notifications/elicitation/complete',
        'notifications/message',
        'notifications/progress',
        'notifications/prompts/list_changed',
        'notifications/resources/list_changed',
        'notifications/resources/updated',
        'notifications/tools/list_changed',
      ].sort(),
    )
  })

  test('2025-11-25 leaves requests and results untouched', () => {
    const protocol = PROTOCOLS['2025-11-25']
    const params = { name: 'echo' }
    expect(protocol.decorateRequest(params, { capabilities: {} })).toEqual(params)
    expect(protocol.decorateNotification({ requestId: 7 })).toEqual({ requestId: 7 })
    expect(protocol.wrapResult({ tools: [] }, { serverInfo: { name: 't', version: '1' } })).toEqual(
      { tools: [] },
    )
    expect(
      protocol.readRequestMeta({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    ).toEqual({})
  })
})

describe('per-version message validation', () => {
  test('building the validators emits no strict-mode warnings', () => {
    const logger = (
      globalThis as unknown as { console: { warn: (...args: Array<unknown>) => void } }
    ).console
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    try {
      for (const version of PROTOCOL_VERSIONS) {
        createValidator(PROTOCOLS[version].clientMessage)
        createValidator(PROTOCOLS[version].serverMessage)
      }
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  test('2026-07-28 rejects a request without protocol _meta', () => {
    const validate = createValidator(PROTOCOLS['2026-07-28'].clientMessage)
    expect(
      validate({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }).issues,
    ).toBeDefined()
  })

  test('2026-07-28 accepts a request carrying protocol _meta', () => {
    const validate = createValidator(PROTOCOLS['2026-07-28'].clientMessage)
    const outcome = validate({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    })
    expect(outcome.issues).toBeUndefined()
  })

  test('2025-11-25 accepts a request with no protocol _meta', () => {
    const validate = createValidator(PROTOCOLS['2025-11-25'].clientMessage)
    expect(
      validate({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }).issues,
    ).toBeUndefined()
  })

  test('2026-07-28 rejects notifications/initialized', () => {
    const validate = createValidator(PROTOCOLS['2026-07-28'].clientMessage)
    expect(validate({ jsonrpc: '2.0', method: 'notifications/initialized' }).issues).toBeDefined()
  })

  test('2026-07-28 rejects notifications/roots/list_changed', () => {
    const validate = createValidator(PROTOCOLS['2026-07-28'].clientMessage)
    expect(
      validate({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' }).issues,
    ).toBeDefined()
  })

  test('2026-07-28 still accepts notifications/cancelled', () => {
    const validate = createValidator(PROTOCOLS['2026-07-28'].clientMessage)
    expect(
      validate({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } })
        .issues,
    ).toBeUndefined()
  })

  test('2025-11-25 still accepts notifications/initialized and notifications/roots/list_changed', () => {
    const validate = createValidator(PROTOCOLS['2025-11-25'].clientMessage)
    expect(validate({ jsonrpc: '2.0', method: 'notifications/initialized' }).issues).toBeUndefined()
    expect(
      validate({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' }).issues,
    ).toBeUndefined()
  })

  test('2026-07-28 rejects notifications/elicitation/complete', () => {
    const validate = createValidator(PROTOCOLS['2026-07-28'].serverMessage)
    expect(
      validate({
        jsonrpc: '2.0',
        method: 'notifications/elicitation/complete',
        params: { elicitationId: 'abc' },
      }).issues,
    ).toBeDefined()
  })

  test('2026-07-28 still accepts notifications/message', () => {
    const validate = createValidator(PROTOCOLS['2026-07-28'].serverMessage)
    expect(
      validate({
        jsonrpc: '2.0',
        method: 'notifications/message',
        params: { level: 'info', data: 'hi' },
      }).issues,
    ).toBeUndefined()
  })

  test('2025-11-25 still accepts notifications/elicitation/complete', () => {
    const validate = createValidator(PROTOCOLS['2025-11-25'].serverMessage)
    expect(
      validate({
        jsonrpc: '2.0',
        method: 'notifications/elicitation/complete',
        params: { elicitationId: 'abc' },
      }).issues,
    ).toBeUndefined()
  })

  test('2026-07-28 accepts a subscriptions/listen request carrying protocol _meta', () => {
    const validate = createValidator(PROTOCOLS['2026-07-28'].clientMessage)
    expect(
      validate({
        jsonrpc: '2.0',
        id: 1,
        method: 'subscriptions/listen',
        params: {
          notifications: { toolsListChanged: true },
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }).issues,
    ).toBeUndefined()
  })

  test('2026-07-28 accepts notifications/subscriptions/acknowledged', () => {
    const validate = createValidator(PROTOCOLS['2026-07-28'].serverMessage)
    expect(
      validate({
        jsonrpc: '2.0',
        method: 'notifications/subscriptions/acknowledged',
        params: { notifications: { toolsListChanged: true } },
      }).issues,
    ).toBeUndefined()
  })

  test('2026-07-28 accepts a subscriptions/listen terminal result with no resultType', () => {
    const validate = createValidator(PROTOCOLS['2026-07-28'].serverMessage)
    expect(
      validate({
        jsonrpc: '2.0',
        id: 1,
        result: { _meta: { 'io.modelcontextprotocol/subscriptionId': 'sub-1' } },
      }).issues,
    ).toBeUndefined()
  })
})

describe('tasks extension', () => {
  const task = {
    taskId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    status: 'working',
    createdAt: '2026-09-29T12:00:00.000Z',
    lastUpdatedAt: '2026-09-29T12:00:00.000Z',
    ttlMs: 3_600_000,
  }
  const requestMeta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': {},
  }
  const client = createValidator(PROTOCOLS['2026-07-28'].clientMessage)
  const server = createValidator(PROTOCOLS['2026-07-28'].serverMessage)

  test('accepts every detailed status and requires task metadata', () => {
    const details = [
      task,
      { ...task, status: 'input_required', inputRequests: { pick: { method: 'roots/list' } } },
      { ...task, status: 'completed', result: { content: [], resultType: 'complete' } },
      { ...task, status: 'failed', error: { code: -32603, message: 'failed' } },
      { ...task, status: 'cancelled' },
    ]
    for (const detail of details) {
      expect(
        server({ jsonrpc: '2.0', id: 1, result: { ...detail, resultType: 'complete' } }).issues,
      ).toBeUndefined()
      expect(
        server({ jsonrpc: '2.0', method: 'notifications/tasks', params: detail }).issues,
      ).toBeUndefined()
    }
    for (const detail of [
      { ...task, status: 'input_required' },
      { ...task, status: 'completed' },
      { ...task, status: 'failed' },
      { ...task, status: 'working', inputRequests: { pick: { method: 'roots/list' } } },
    ]) {
      expect(
        server({ jsonrpc: '2.0', id: 1, result: { ...detail, resultType: 'complete' } }).issues,
      ).toBeDefined()
    }
    for (const key of ['createdAt', 'lastUpdatedAt', 'ttlMs'] as const) {
      const incomplete = { ...task }
      delete (incomplete as Record<string, unknown>)[key]
      expect(
        server({ jsonrpc: '2.0', id: 1, result: { ...incomplete, resultType: 'task' } }).issues,
      ).toBeDefined()
    }
    expect(
      server({
        jsonrpc: '2.0',
        id: 1,
        result: { ...task, createdAt: 'yesterday', resultType: 'task' },
      }).issues,
    ).toBeDefined()
    expect(
      server({ jsonrpc: '2.0', id: 1, result: { ...task, ttlMs: null, resultType: 'task' } })
        .issues,
    ).toBeUndefined()
  })

  test('validates task requests and rejects requestState on update', () => {
    const methods = [
      ['tasks/get', { taskId: task.taskId }],
      ['tasks/update', { taskId: task.taskId, inputResponses: {} }],
      ['tasks/cancel', { taskId: task.taskId }],
    ] as const
    for (const [method, params] of methods) {
      expect(PROTOCOLS['2026-07-28'].clientMethods.has(method)).toBe(true)
      expect(
        client({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: requestMeta } }).issues,
      ).toBeUndefined()
      expect(
        client({ jsonrpc: '2.0', id: 1, method, params: { _meta: requestMeta } }).issues,
      ).toBeDefined()
      expect(
        createValidator(PROTOCOLS['2025-11-25'].clientMessage)({
          jsonrpc: '2.0',
          id: 1,
          method,
          params,
        }).issues,
      ).toBeDefined()
    }
    expect(
      client({
        jsonrpc: '2.0',
        id: 1,
        method: 'tasks/update',
        params: {
          taskId: task.taskId,
          inputResponses: {},
          requestState: 'bad',
          _meta: requestMeta,
        },
      }).issues,
    ).toBeDefined()
    for (const method of ['tasks/get', 'tasks/cancel']) {
      expect(
        client({
          jsonrpc: '2.0',
          id: 1,
          method,
          params: { taskId: task.taskId, inputResponses: {}, _meta: requestMeta },
        }).issues,
      ).toBeDefined()
    }
  })

  test('keeps task results closed and subscription task filters typed', () => {
    expect(
      server({ jsonrpc: '2.0', id: 1, result: { ...task, resultType: 'task', extra: true } })
        .issues,
    ).toBeDefined()
    expect(
      server({ jsonrpc: '2.0', id: 1, result: { ...task, resultType: 'complete', extra: true } })
        .issues,
    ).toBeDefined()
    expect(
      server({ jsonrpc: '2.0', id: 1, result: { resultType: 'complete' } }).issues,
    ).toBeUndefined()
    expect(
      client({
        jsonrpc: '2.0',
        id: 1,
        method: 'subscriptions/listen',
        params: { notifications: { taskIds: [task.taskId] }, _meta: requestMeta },
      }).issues,
    ).toBeUndefined()
    expect(
      server({
        jsonrpc: '2.0',
        method: 'notifications/subscriptions/acknowledged',
        params: { notifications: { taskIds: [task.taskId] } },
      }).issues,
    ).toBeUndefined()
    expect(TASKS_EXTENSION).toBe('io.modelcontextprotocol/tasks')
    expect(declaresTasksExtension({ extensions: { [TASKS_EXTENSION]: {} } })).toBe(true)
    expect(declaresTasksExtension(undefined)).toBe(false)
    expect(isCreateTaskResult({ ...task, resultType: 'task' })).toBe(true)
    expect(
      createValidator(PROTOCOLS['2025-11-25'].serverMessage)({
        jsonrpc: '2.0',
        method: 'notifications/tasks',
        params: task,
      }).issues,
    ).toBeDefined()
  })

  test('preserves a task result on 2026-07-28 only', () => {
    const frame = {
      jsonrpc: '2.0',
      id: 1,
      result: {
        taskId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        status: 'working',
        createdAt: '2026-09-29T12:00:00.000Z',
        lastUpdatedAt: '2026-09-29T12:00:00.000Z',
        ttlMs: 3_600_000,
        resultType: 'task',
      },
    }
    const current = createValidator(PROTOCOLS['2026-07-28'].serverMessage)
    const previous = createValidator(PROTOCOLS['2025-11-25'].serverMessage)
    expect(current(frame).issues).toBeUndefined()
    expect(previous(frame).issues).toBeDefined()
    expect(
      PROTOCOLS['2026-07-28'].wrapResult(frame.result, {
        serverInfo: { name: 'test', version: '1.0.0' },
      }).resultType,
    ).toBe('task')
  })

  test('types all task client requests', () => {
    const get: ClientRequests['tasks/get']['Params'] = { taskId: task.taskId }
    const update: ClientRequests['tasks/update']['Params'] = {
      taskId: task.taskId,
      inputResponses: {},
    }
    const cancel: ClientRequests['tasks/cancel']['Params'] = { taskId: task.taskId }
    const getResult: ClientRequests['tasks/get']['Result'] = {
      ...task,
      status: 'working',
      resultType: 'complete',
    }
    const updateResult: ClientRequests['tasks/update']['Result'] = { resultType: 'complete' }
    const cancelResult: ClientRequests['tasks/cancel']['Result'] = { resultType: 'complete' }
    const callResult: ClientRequests['tools/call']['Result'] = {
      ...task,
      status: 'working',
      resultType: 'task',
    }
    expect([get.taskId, update.taskId, cancel.taskId]).toEqual(Array(3).fill(task.taskId))
    expect([getResult.resultType, updateResult.resultType, cancelResult.resultType]).toEqual(
      Array(3).fill('complete'),
    )
    expect(callResult.resultType).toBe('task')
  })
})
