import type { Tool as ContextTool } from '@mokei/context-protocol'
import type {
  AggregatedMessage,
  EmbedParams,
  FunctionToolCall,
  MessagePart,
  ModelProvider,
  ProviderTelemetry,
  RequestParams,
  ServerMessage,
  StreamChatParams,
} from '@mokei/model-provider'
import { resolveSamplingParams, telemetryFromBaseURL } from '@mokei/model-provider'
import { assertType } from '@sozai/schema'

import { AnthropicClient, type AnthropicClientParams } from './client.js'
import { type AnthropicConfiguration, validateConfiguration } from './config.js'
import { readErrorObject } from './error-object.js'
import { streamEventError } from './errors.js'
import type {
  ContentBlock,
  Message,
  Model,
  StreamEvent,
  Tool,
  ToolCall,
  ToolResultBlock,
  ToolUseBlock,
} from './types.js'

function parseToolInput(text: string): Record<string, unknown> {
  try {
    const input: unknown = JSON.parse(text)
    return typeof input === 'object' && input !== null && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

export type AnthropicTypes = {
  Message: Message
  MessagePart: StreamEvent
  Model: Model
  Tool: Tool
  ToolCall: ToolCall
}

export type AnthropicProviderParams = {
  client?: AnthropicClient | AnthropicClientParams
  defaultMaxTokens?: number
}

export class AnthropicProvider implements ModelProvider<AnthropicTypes> {
  static fromConfig(config: AnthropicConfiguration): AnthropicProvider {
    assertType(validateConfiguration, config)
    return new AnthropicProvider({
      client: new AnthropicClient(config),
      defaultMaxTokens: config.maxTokens,
    })
  }

  #client: AnthropicClient
  #defaultMaxTokens: number
  #telemetry: ProviderTelemetry

  constructor(params: AnthropicProviderParams = {}) {
    this.#client =
      params.client instanceof AnthropicClient ? params.client : new AnthropicClient(params.client)
    this.#defaultMaxTokens = params.defaultMaxTokens ?? 4096
    this.#telemetry = {
      ...telemetryFromBaseURL('anthropic', this.#client.baseURL),
      inputTokensExcludeCache: true,
    }
  }

  get telemetry(): ProviderTelemetry {
    return this.#telemetry
  }

  async listModels(params?: RequestParams) {
    const models: Array<Model> = []
    let afterID: string | undefined
    for (;;) {
      const page = await this.#client.listModels({ signal: params?.signal, afterID, limit: 1000 })
      models.push(...page.data)
      if (
        !page.has_more ||
        page.data.length === 0 ||
        page.last_id == null ||
        page.last_id === afterID
      )
        break
      afterID = page.last_id
    }
    return models.map((model) => ({ id: model.id, raw: model }))
  }

  async embed(_params: EmbedParams): Promise<{ embeddings: Array<Array<number>> }> {
    throw new Error(
      'Anthropic does not support embeddings. Use a different provider for embeddings.',
    )
  }

  aggregateMessage(
    parts: Array<ServerMessage<StreamEvent, ToolCall>>,
  ): AggregatedMessage<ToolCall> {
    let text = ''
    let reasoning = ''
    const toolCalls: Array<FunctionToolCall<ToolCall>> = []
    let doneReason: string | undefined
    let inputTokens = 0
    let outputTokens = 0

    for (const part of parts) {
      if (part.text != null) {
        text += part.text
      }
      if (part.reasoning != null) {
        reasoning += part.reasoning
      }
      if (part.toolCalls != null) {
        for (const toolCall of part.toolCalls) {
          const existing = toolCalls.find((tc) => tc.id === toolCall.id)
          if (existing) {
            existing.arguments += toolCall.arguments
          } else {
            toolCalls.push({ ...toolCall })
          }
        }
      }
      if (part.doneReason != null) {
        doneReason = part.doneReason
      }
      if (part.inputTokens != null) {
        inputTokens = part.inputTokens
      }
      if (part.outputTokens != null) {
        outputTokens += part.outputTokens
      }
    }

    return {
      source: 'aggregated',
      role: 'assistant',
      text,
      reasoning: reasoning || undefined,
      toolCalls,
      doneReason,
      inputTokens,
      outputTokens,
    }
  }

  streamChat(params: StreamChatParams<Message, ToolCall, Tool>) {
    let systemPrompt: string | undefined
    const messages: Array<Message> = []

    for (const msg of params.messages) {
      if (msg.source === 'client') {
        if (msg.role === 'system') {
          systemPrompt = msg.text
        } else if (msg.role === 'user') {
          messages.push({ role: 'user', content: msg.text })
        } else if (msg.role === 'tool') {
          const toolResult: ToolResultBlock = {
            type: 'tool_result',
            tool_use_id: msg.toolCallID,
            content: msg.text,
          }
          const lastMsg = messages[messages.length - 1]
          if (lastMsg?.role === 'user' && Array.isArray(lastMsg.content)) {
            lastMsg.content.push(toolResult)
          } else {
            messages.push({ role: 'user', content: [toolResult] })
          }
        }
      } else if (msg.source === 'aggregated') {
        const content: Array<ContentBlock> = []
        if (msg.text) {
          content.push({ type: 'text', text: msg.text })
        }
        for (const tc of msg.toolCalls) {
          content.push({
            type: 'tool_use',
            id: tc.id,
            name: tc.name,
            input: parseToolInput(tc.arguments),
          })
        }
        messages.push({ role: 'assistant', content })
      } else if (msg.source === 'server') {
        messages.push(msg.raw)
      }
    }

    let tools = params.tools
    let toolChoice: { type: 'auto' } | { type: 'any' } | { type: 'tool'; name: string } | undefined

    if (params.output) {
      const outputTool: Tool = {
        name: params.output.name ?? 'structured_response',
        description: params.output.description ?? 'Respond with structured output',
        input_schema: params.output.schema as Tool['input_schema'],
      }
      tools = [...(params.tools ?? []), outputTool]
      toolChoice = { type: 'tool', name: outputTool.name }
    }

    const sampling = resolveSamplingParams(params, { maxTokens: this.#defaultMaxTokens })
    const request = this.#client.messages({
      messages,
      model: params.model,
      signal: params.signal,
      stream: true,
      tools,
      tool_choice: toolChoice,
      max_tokens: sampling.maxTokens ?? this.#defaultMaxTokens,
      temperature: sampling.temperature,
      top_p: sampling.topP,
      providerOptions: sampling.providerOptions,
      system: systemPrompt,
    })

    let currentToolUse: ToolUseBlock | null = null
    let currentToolJson = ''
    let inputTokens = 0
    let responseID: string | undefined
    let responseModel: string | undefined
    let cacheReadInputTokens: number | undefined
    let cacheWriteInputTokens: number | undefined

    const response = request.then((stream: ReadableStream<StreamEvent>) => {
      return stream.pipeThrough(
        new TransformStream<StreamEvent, MessagePart<StreamEvent, ToolCall>>({
          transform(event, controller) {
            switch (event.type) {
              case 'message_start':
                inputTokens = event.message?.usage?.input_tokens ?? 0
                responseID = event.message?.id ?? undefined
                responseModel = event.message?.model ?? undefined
                cacheReadInputTokens = event.message?.usage?.cache_read_input_tokens ?? undefined
                cacheWriteInputTokens =
                  event.message?.usage?.cache_creation_input_tokens ?? undefined
                break

              case 'content_block_start':
                if (event.content_block.type === 'tool_use') {
                  currentToolUse = event.content_block
                  currentToolJson = ''
                }
                break

              case 'content_block_delta':
                if (event.delta.type === 'text_delta') {
                  controller.enqueue({
                    type: 'text-delta',
                    text: event.delta.text,
                    raw: event,
                  })
                } else if (event.delta.type === 'thinking_delta') {
                  controller.enqueue({
                    type: 'reasoning-delta',
                    reasoning: event.delta.thinking,
                    raw: event,
                  })
                } else if (event.delta.type === 'input_json_delta') {
                  currentToolJson += event.delta.partial_json
                }
                break

              case 'content_block_stop':
                if (currentToolUse != null) {
                  controller.enqueue({
                    type: 'tool-call',
                    toolCalls: [
                      {
                        id: currentToolUse.id,
                        name: currentToolUse.name,
                        arguments: currentToolJson || '{}',
                        raw: {
                          id: currentToolUse.id,
                          name: currentToolUse.name,
                          input: parseToolInput(currentToolJson),
                        },
                      },
                    ],
                    raw: event,
                  })
                  currentToolUse = null
                  currentToolJson = ''
                }
                break

              case 'message_delta':
                controller.enqueue({
                  type: 'done',
                  reason: event.delta?.stop_reason ?? undefined,
                  inputTokens,
                  outputTokens: event.usage?.output_tokens ?? 0,
                  responseID,
                  responseModel,
                  cacheReadInputTokens,
                  cacheWriteInputTokens,
                  raw: event,
                })
                break

              case 'error':
                controller.enqueue({
                  type: 'error',
                  error: streamEventError(readErrorObject(event) ?? {}, event),
                  raw: event,
                })
                break

              case 'ping':
              case 'message_stop':
                break
            }
          },
        }),
      )
    })

    return Object.assign(response, { abort: request.abort, signal: request.signal })
  }

  toolFromMCP(tool: ContextTool): Tool {
    return {
      name: tool.name,
      description: tool.description ?? '',
      input_schema: tool.inputSchema as Tool['input_schema'],
    }
  }
}
