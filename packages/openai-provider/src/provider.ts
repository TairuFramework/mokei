import type { Tool as ContextTool } from '@mokei/context-protocol'
import type {
  AggregatedMessage,
  ClientMessage,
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

import type { ChatCompletionChunk, OpenAIClientParams } from './client.js'
import { OpenAIClient } from './client.js'
import { type OpenAIConfiguration, validateConfiguration } from './config.js'
import { streamPayloadError } from './errors.js'
import type { ChatCompletionUsage, Message, Model, Tool, ToolCall } from './types.js'

export type OpenAITypes = {
  Message: Message
  MessagePart: ChatCompletionChunk
  Model: Model
  Tool: Tool
  ToolCall: ToolCall
}

export type OpenAIProviderParams = {
  client?: OpenAIClient | OpenAIClientParams
}

function argumentsText(value: unknown): string {
  if (value == null) return ''
  return typeof value === 'string' ? value : JSON.stringify(value)
}

function withRawArguments(call: FunctionToolCall<ToolCall>): FunctionToolCall<ToolCall> {
  return {
    ...call,
    raw: { ...call.raw, function: { ...call.raw.function, arguments: call.arguments } },
  }
}

export class OpenAIProvider implements ModelProvider<OpenAITypes> {
  static fromConfig(config: OpenAIConfiguration): OpenAIProvider {
    assertType(validateConfiguration, config)
    return new OpenAIProvider({ client: new OpenAIClient(config) })
  }

  #client: OpenAIClient
  #telemetry: ProviderTelemetry

  constructor(params: OpenAIProviderParams = {}) {
    this.#client =
      params.client instanceof OpenAIClient ? params.client : new OpenAIClient(params.client)
    this.#telemetry = telemetryFromBaseURL('openai', this.#client.baseURL)
  }

  get telemetry(): ProviderTelemetry {
    return this.#telemetry
  }

  async listModels(params?: RequestParams) {
    const models = await this.#client.listModels(params)
    return models.map((model) => ({ id: model.id, raw: model }))
  }

  async embed(params: EmbedParams) {
    const embeddings = await this.#client.embeddings(params)
    return { embeddings: embeddings.map((e) => e.embedding) }
  }

  aggregateMessage(
    parts: Array<ServerMessage<ChatCompletionChunk, ToolCall>>,
  ): AggregatedMessage<ToolCall> {
    let text = ''
    let reasoning = ''
    const toolCalls: Array<FunctionToolCall<ToolCall>> = []
    let currentToolCall: FunctionToolCall<ToolCall> | null = null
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
          if (toolCall.id != null) {
            if (currentToolCall != null) {
              toolCalls.push(withRawArguments(currentToolCall))
            }
            currentToolCall = { ...toolCall }
          } else if (currentToolCall != null) {
            currentToolCall.arguments += toolCall.arguments
          }
        }
      }
      if (part.doneReason != null) {
        doneReason = part.doneReason
      }
      if (part.inputTokens != null) {
        inputTokens += part.inputTokens
      }
      if (part.outputTokens != null) {
        outputTokens += part.outputTokens
      }
    }
    if (currentToolCall != null) {
      toolCalls.push(withRawArguments(currentToolCall))
    }
    return {
      source: 'aggregated',
      role: 'assistant',
      text,
      reasoning,
      toolCalls,
      doneReason,
      inputTokens,
      outputTokens,
    }
  }

  streamChat(params: StreamChatParams<Message, ToolCall, Tool>) {
    const sampling = resolveSamplingParams(params)
    const request = this.#client.chat({
      messages: params.messages.map(
        (msg: ClientMessage | ServerMessage<Message, ToolCall> | AggregatedMessage<ToolCall>) => {
          switch (msg.source) {
            case 'aggregated':
              return {
                role: msg.role,
                content: msg.text,
                tool_calls: msg.toolCalls.map((c: FunctionToolCall<ToolCall>) => c.raw),
              }
            case 'client':
              return { role: msg.role, content: msg.text }
            case 'server':
              return msg.raw
            default:
              throw new Error('Unknown message source')
          }
        },
      ),
      model: params.model,
      signal: params.signal,
      stream: true,
      tools: params.tools,
      temperature: sampling.temperature,
      top_p: sampling.topP,
      max_tokens: sampling.maxTokens,
      providerOptions: sampling.providerOptions,
      response_format: params.output
        ? {
            type: 'json_schema' as const,
            json_schema: {
              name: params.output.name ?? 'response',
              description: params.output.description,
              schema: params.output.schema as Record<string, unknown>,
              strict: params.output.strict ?? true,
            },
          }
        : undefined,
    })

    let usage: ChatCompletionUsage | null = null
    let finishReason: string | undefined
    let responseID: string | undefined
    let responseModel: string | undefined
    const response = request.then((stream: ReadableStream<ChatCompletionChunk>) => {
      return stream.pipeThrough(
        new TransformStream<ChatCompletionChunk, MessagePart<ChatCompletionChunk, ToolCall>>({
          transform(part, controller) {
            const error = streamPayloadError(part)
            if (error != null) {
              controller.enqueue({ type: 'error', error, raw: part })
              return
            }
            const delta = part.choices?.[0]?.delta
            const content: unknown = delta?.content
            if (typeof content === 'string') {
              if (content !== '') {
                controller.enqueue({ type: 'text-delta', text: content, raw: part })
              }
            } else if (content != null) {
              controller.enqueue({ type: 'unsupported', raw: part })
            }
            const reasoning = delta?.reasoning_content ?? delta?.reasoning
            if (reasoning) {
              controller.enqueue({ type: 'reasoning-delta', reasoning, raw: part })
            }
            if (delta?.tool_calls) {
              controller.enqueue({
                type: 'tool-call',
                toolCalls: delta.tool_calls.map((call: ToolCall) => {
                  return {
                    name: call.function?.name ?? '',
                    arguments: argumentsText(call.function?.arguments),
                    id: call.id,
                    raw: call,
                  }
                }),
                raw: part,
              })
            }
            if (typeof part.id === 'string' && part.id !== '') responseID = part.id
            if (typeof part.model === 'string' && part.model !== '') responseModel = part.model
            if (part.choices?.[0]?.finish_reason) {
              finishReason = part.choices[0].finish_reason
            }
            if (part.usage != null) {
              usage = part.usage
            }
          },
          flush(controller) {
            if (finishReason == null) return
            controller.enqueue({
              type: 'done',
              reason: finishReason,
              inputTokens: usage?.prompt_tokens ?? 0,
              outputTokens: usage?.completion_tokens ?? 0,
              responseID,
              responseModel,
              cacheReadInputTokens: usage?.prompt_tokens_details?.cached_tokens ?? undefined,
              reasoningOutputTokens:
                usage?.completion_tokens_details?.reasoning_tokens ?? undefined,
            })
          },
        }),
      )
    })
    return Object.assign(response, { abort: request.abort, signal: request.signal })
  }

  toolFromMCP(tool: ContextTool): Tool {
    return {
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description ?? '',
        parameters: tool.inputSchema,
      },
    } as Tool
  }
}
