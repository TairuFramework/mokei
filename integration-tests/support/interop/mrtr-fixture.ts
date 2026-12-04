import { inputRequired, inputResponse, McpServer } from '@modelcontextprotocol/server'
import type { ProtocolVersion } from '@mokei/context-protocol'
import {
  createTool,
  inputRequired as mokeiInputRequired,
  type ServerConfig,
} from '@mokei/context-server'

export const MRTR_SERVER_NAME = 'interop-mrtr-fixture'
export const MRTR_SERVER_VERSION = '1.0.0'
export const MRTR_TOOL_NAME = 'countRoots'
const MRTR_TOOL_DESCRIPTION = 'Counts the roots the client reports'
export const MRTR_INPUT_KEY = 'roots'

const MRTR_STATE_PAYLOAD = { asked: true }

const MRTR_STATE_STRING = JSON.stringify(MRTR_STATE_PAYLOAD)

export function rootsAnswer(count: number): string {
  return `roots: ${count}`
}

export function requestStateMismatch(received: unknown): string {
  return `requestState mismatch: ${JSON.stringify(received) ?? 'undefined'}`
}

export function createMokeiMRTRConfig(
  protocolVersions: Array<ProtocolVersion> = ['2026-07-28'],
): ServerConfig {
  return {
    name: MRTR_SERVER_NAME,
    version: MRTR_SERVER_VERSION,
    protocolVersions,
    tools: {
      [MRTR_TOOL_NAME]: createTool({
        description: MRTR_TOOL_DESCRIPTION,
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        handler: ({ inputResponses, mintRequestState, requestState }) => {
          const minted = mintRequestState(MRTR_STATE_PAYLOAD)
          const answer = inputResponses?.[MRTR_INPUT_KEY] as { roots?: Array<unknown> } | undefined
          if (answer == null) {
            return mokeiInputRequired({
              inputRequests: { [MRTR_INPUT_KEY]: { method: 'roots/list', params: {} } },
              requestState: minted,
            })
          }
          if (requestState !== minted) {
            return { content: [{ type: 'text', text: requestStateMismatch(requestState) }] }
          }
          return { content: [{ type: 'text', text: rootsAnswer(answer.roots?.length ?? 0) }] }
        },
      }),
    },
  }
}

export function createSDKMRTRServer(): McpServer {
  const server = new McpServer(
    { name: MRTR_SERVER_NAME, version: MRTR_SERVER_VERSION },
    { capabilities: { tools: {} } },
  )
  server.registerTool(MRTR_TOOL_NAME, { description: MRTR_TOOL_DESCRIPTION }, (ctx) => {
    const view = inputResponse(ctx.mcpReq.inputResponses, MRTR_INPUT_KEY)
    if (view.kind !== 'roots') {
      return inputRequired({
        inputRequests: { [MRTR_INPUT_KEY]: inputRequired.listRoots() },
        requestState: MRTR_STATE_STRING,
      })
    }
    const state = ctx.mcpReq.requestState<string>()
    if (state !== MRTR_STATE_STRING) {
      return { content: [{ type: 'text', text: requestStateMismatch(state) }] }
    }
    return { content: [{ type: 'text', text: rootsAnswer(view.roots.length) }] }
  })
  return server
}
