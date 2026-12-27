import {
  type CreateProviderRequest,
  checkAnswer,
  completeEventStream,
  createProviderRequest,
  mapStreamErrors,
  type ProviderRequest,
  type RequestParams,
  readStreamItem,
  type StreamReplyRequest,
} from '@mokei/model-provider'
import { type EventSourceMessage, EventSourceParserStream } from 'eventsource-parser/stream'
import ky, { type KyInstance, type ResponsePromise, type RetryOptions } from 'ky'

import { isModelList, isStreamEvent } from './answers.js'
import {
  type AnthropicConfiguration,
  DEFAULT_ANTHROPIC_VERSION,
  DEFAULT_BASE_URL,
  DEFAULT_TIMEOUT,
} from './config.js'
import { PROVIDER_NAME, toAnthropicError } from './errors.js'
import type { Message, Model, StreamEvent, Tool } from './types.js'

export const IDEMPOTENT_RETRY: RetryOptions = {
  limit: 2,
  methods: ['get'],
  statusCodes: [408, 429, 500, 502, 503, 504, 529],
  afterStatusCodes: [429, 503, 529],
  maxRetryAfter: 30_000,
  backoffLimit: 30_000,
  jitter: true,
}

function toResponseStream({
  response,
  mapError,
  rethrow,
}: ProviderRequest<ResponsePromise>): Promise<ReadableStream<StreamEvent>> {
  return response.then((res) => {
    if (res.body == null) {
      throw new Error('No response body')
    }
    return mapStreamErrors(res.body, mapError)
      .pipeThrough(new TextDecoderStream())
      .pipeThrough(completeEventStream({ provider: PROVIDER_NAME }))
      .pipeThrough(new EventSourceParserStream())
      .pipeThrough(
        new TransformStream<EventSourceMessage, StreamEvent>({
          transform(message, controller) {
            const event = readStreamItem({
              provider: PROVIDER_NAME,
              text: message.data,
              check: isStreamEvent,
            })
            if (event !== undefined) {
              controller.enqueue(event)
            }
          },
        }),
      )
  }, rethrow)
}

export type ListModelParams = RequestParams & {
  afterID?: string
  limit?: number
}

export type ListModelResult = {
  data: Array<Model>
  first_id: string
  has_more: boolean
  last_id: string
}

export type ToolChoice = { type: 'auto' } | { type: 'any' } | { type: 'tool'; name: string }

export type MessagesParams = RequestParams & {
  model: string
  messages: Array<Message>
  max_tokens: number
  system?: string
  tools?: Array<Tool>
  tool_choice?: ToolChoice
  stream?: boolean
  temperature?: number
  top_p?: number
  top_k?: number
  stop_sequences?: Array<string>
  metadata?: {
    user_id?: string
  }
  providerOptions?: Record<string, unknown>
}

export type AnthropicClientParams = AnthropicConfiguration & {
  fetch?: typeof fetch
}

export type { StreamEvent }

export class AnthropicClient {
  #api: KyInstance
  #anthropicVersion: string
  #baseURL: string
  #request: CreateProviderRequest

  constructor(params: AnthropicClientParams = {}) {
    this.#anthropicVersion = params.anthropicVersion ?? DEFAULT_ANTHROPIC_VERSION
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'anthropic-version': this.#anthropicVersion,
    }
    if (params.apiKey != null) {
      headers['x-api-key'] = params.apiKey
    }
    this.#baseURL = params.baseURL ?? DEFAULT_BASE_URL
    this.#request = createProviderRequest(toAnthropicError, {
      baseURL: this.#baseURL,
      apiKey: params.apiKey,
    })
    this.#api = ky.create({
      prefix: this.#baseURL,
      fetch: params.fetch,
      timeout: params.timeout ?? DEFAULT_TIMEOUT,
      headers,
    })
  }

  get baseURL(): string {
    return this.#baseURL
  }

  async listModels(params: ListModelParams = {}): Promise<ListModelResult> {
    const request = this.#api.get('models', {
      searchParams: {
        ...(params.afterID == null ? {} : { after_id: params.afterID }),
        ...(params.limit == null ? {} : { limit: params.limit }),
      },
      signal: params.signal,
      retry: IDEMPOTENT_RETRY,
    })
    const { response, rethrow } = this.#request(request, params.signal)
    const value = await response.json<unknown>().catch(rethrow)
    return checkAnswer({ provider: PROVIDER_NAME, value, check: isModelList })
  }

  messages(params: MessagesParams & { stream: true }): StreamReplyRequest<StreamEvent>
  messages(params: MessagesParams): StreamReplyRequest<StreamEvent> {
    const controller = new AbortController()
    const {
      signal,
      system,
      providerOptions,
      model,
      messages,
      tools,
      tool_choice,
      ...samplingRest
    } = params
    const result = this.#api.post('messages', {
      json: {
        ...samplingRest,
        ...providerOptions,
        model,
        messages,
        tools,
        tool_choice,
        stream: true,
        system: system ? [{ type: 'text', text: system }] : undefined,
      },
      signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    })

    const response = toResponseStream(this.#request(result, signal))
    return Object.assign(response, { abort: () => controller.abort(), signal: controller.signal })
  }
}
