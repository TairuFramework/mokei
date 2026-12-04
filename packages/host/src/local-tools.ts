import {
  type CallToolResult,
  type InputSchema,
  isCreateTaskResult,
  type Tool,
  type ToolAnnotations,
} from '@mokei/context-protocol'
import type {
  GenericToolDefinition,
  JSONValue,
  ServerClient,
  ToolDefinitions,
} from '@mokei/context-server'
import {
  defaultMintRequestState,
  finalizeToolResult,
  isInputRequiredResult,
} from '@mokei/context-server'

export type LocalToolContext<TArgs = Record<string, unknown>> = {
  input: TArgs
  meta: Record<string, JSONValue>
  signal?: AbortSignal
}

export type LocalToolRequest<TArgs = Record<string, unknown>> = LocalToolContext<TArgs>

export type LocalToolExecute<TArgs = Record<string, unknown>> = (
  request: LocalToolRequest<TArgs>,
) => CallToolResult | Promise<CallToolResult>

export type LocalToolDefinition<TArgs = Record<string, unknown>> = {
  name: string
  description?: string
  inputSchema: InputSchema
  annotations?: ToolAnnotations
  execute: LocalToolExecute<TArgs>
}

export type LocalTool = {
  tool: Tool
  execute: LocalToolExecute
}

export const LOCAL_TOOL_NAMESPACE = 'local'

export function createToolFromDefinition(definition: LocalToolDefinition): Tool {
  return {
    name: definition.name,
    description: definition.description,
    inputSchema: definition.inputSchema,
    annotations: definition.annotations,
  }
}

export function isLocalToolID(id: string): boolean {
  return id.startsWith(`${LOCAL_TOOL_NAMESPACE}:`)
}

export function getLocalToolName(id: string): string {
  if (!isLocalToolID(id)) {
    throw new Error(`Not a local tool ID: ${id}`)
  }
  return id.slice(LOCAL_TOOL_NAMESPACE.length + 1)
}

export function createLocalToolID(name: string): string {
  return `${LOCAL_TOOL_NAMESPACE}:${name}`
}

function createStubClient(): ServerClient {
  const notAvailable = (method: string) => {
    return () => {
      throw new Error(
        `${method}() is not available for local tools. ` +
          'Local tools run outside of an MCP server context and cannot access client methods.',
      )
    }
  }

  return {
    createMessage: notAvailable('createMessage'),
    elicit: notAvailable('elicit'),
    listRoots: notAvailable('listRoots'),
    log: () => {},
  } as ServerClient
}

export type ToolToLocalToolParams = {
  name: string
  definition: GenericToolDefinition
}

export function toolToLocalTool(params: ToolToLocalToolParams): LocalToolDefinition {
  const { name, definition } = params
  const stubClient = createStubClient()

  return {
    name,
    description: definition.description,
    inputSchema: definition.inputSchema,
    execute: async (request: LocalToolRequest) => {
      const result = await definition.handler({
        input: request.input,
        client: stubClient,
        meta: request.meta,
        signal: request.signal ?? new AbortController().signal,
        clientCapabilities: {},
        mintRequestState: defaultMintRequestState,
      })
      if (isInputRequiredResult(result)) {
        throw new Error(
          'This tool suspended on input (MRTR, SEP-2322), which is not available for local tools. ' +
            'Local tools run outside of an MCP server context and cannot round-trip a client request.',
        )
      }
      if (isCreateTaskResult(result)) {
        throw new Error('This tool created a task, which is not available for local tools.')
      }
      return finalizeToolResult(definition, result)
    },
  }
}

export function toolsToLocalTools(tools: ToolDefinitions): Array<LocalToolDefinition> {
  return Object.entries(tools).map(([name, definition]) => toolToLocalTool({ name, definition }))
}
