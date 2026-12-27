import type {
  AnyReplyRequest,
  CreateProviderRequest,
  RequestParams,
  SingleReplyRequest,
  StreamReplyRequest,
} from '@mokei/model-provider'
import {
  checkAnswer,
  completeEventStream,
  createProviderRequest,
  mapStreamErrors,
  type ProviderRequest,
  readStreamItem,
} from '@mokei/model-provider'
import { type EventSourceMessage, EventSourceParserStream } from 'eventsource-parser/stream'
import ky, { type KyInstance, type ResponsePromise, type RetryOptions } from 'ky'

import {
  isBase64EmbeddingList,
  isChunk,
  isEmbeddingList,
  isModelList,
  isResponse,
} from './answers.js'
import { DEFAULT_BASE_URL, DEFAULT_TIMEOUT, type OpenAIConfiguration } from './config.js'
import { answerError } from './error-object.js'
import { PROVIDER_NAME, toOpenAIError } from './errors.js'
import type {
  ChatCompletionChunk,
  ChatCompletionResponse,
  Embedding,
  Message,
  Model,
  Tool,
} from './types.js'

export function parseEventData(data: string): unknown | undefined {
  const trimmed = data.trim()
  if (trimmed === '' || trimmed.startsWith('[DONE]')) {
    return undefined
  }
  try {
    return JSON.parse(trimmed)
  } catch {
    return undefined
  }
}

export const IDEMPOTENT_RETRY: RetryOptions = {
  limit: 2,
  methods: ['get', 'post'],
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
}: ProviderRequest<ResponsePromise>): Promise<ReadableStream<ChatCompletionChunk>> {
  return response.then((res) => {
    if (res.body == null) {
      throw new Error('No response body')
    }
    return mapStreamErrors(res.body, mapError)
      .pipeThrough(new TextDecoderStream())
      .pipeThrough(completeEventStream({ provider: PROVIDER_NAME }))
      .pipeThrough(new EventSourceParserStream())
      .pipeThrough(
        new TransformStream<EventSourceMessage, ChatCompletionChunk>({
          transform(message, controller) {
            const chunk = readStreamItem({
              provider: PROVIDER_NAME,
              text: message.data,
              check: isChunk,
            })
            if (chunk !== undefined) {
              controller.enqueue(chunk)
            }
          },
        }),
      )
  }, rethrow)
}

async function readResponse<T>(
  { response, rethrow }: ProviderRequest<ResponsePromise>,
  check: (value: unknown) => value is T,
): Promise<T> {
  const value: unknown = await response.json<unknown>().catch(rethrow)
  const error = answerError(value)
  if (error !== undefined) throw error
  return checkAnswer({ provider: PROVIDER_NAME, value, check })
}

export type ListModelParams = RequestParams

export type EmbeddingsParams = RequestParams & {
  input: string | Array<string>
  model: string
  dimensions?: number
  encoding_format?: 'float' | 'base64'
  user?: string
}

export type ResponseFormat =
  | { type: 'text' }
  | { type: 'json_object' }
  | {
      type: 'json_schema'
      json_schema: {
        name: string
        description?: string
        schema: Record<string, unknown>
        strict?: boolean
      }
    }

export type ChatParams = RequestParams & {
  model: string
  messages: Array<Message>
  stream?: boolean
  tools?: Array<Tool>
  temperature?: number
  top_p?: number
  n?: number
  max_tokens?: number
  presence_penalty?: number
  frequency_penalty?: number
  response_format?: ResponseFormat
  providerOptions?: Record<string, unknown>
}

export type OpenAIClientParams = OpenAIConfiguration & {
  fetch?: typeof fetch
}

export type { ChatCompletionChunk }

export class OpenAIClient {
  #api: KyInstance
  #baseURL: string
  #request: CreateProviderRequest

  constructor(params: OpenAIClientParams = {}) {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    }
    if (params.apiKey != null) {
      headers.Authorization = `Bearer ${params.apiKey}`
    }
    this.#baseURL = params.baseURL ?? DEFAULT_BASE_URL
    this.#request = createProviderRequest(toOpenAIError, {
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

  async listModels(params: ListModelParams = {}): Promise<Array<Model>> {
    const request = this.#api.get('models', { signal: params.signal, retry: IDEMPOTENT_RETRY })
    const answer = await readResponse(this.#request(request, params.signal), isModelList)
    return answer.data ?? []
  }

  async embeddings(params: EmbeddingsParams): Promise<Array<Embedding>> {
    const { signal, ...request } = params
    const answer = await readResponse(
      this.#request(
        this.#api.post('embeddings', { json: request, signal, retry: IDEMPOTENT_RETRY }),
        signal,
      ),
      params.encoding_format === 'base64' ? isBase64EmbeddingList : isEmbeddingList,
    )
    return answer.data
  }

  chat(params: ChatParams & { stream?: false }): SingleReplyRequest<ChatCompletionResponse>
  chat(params: ChatParams & { stream: true }): StreamReplyRequest<ChatCompletionChunk>
  chat(params: ChatParams): AnyReplyRequest<ChatCompletionResponse | ChatCompletionChunk> {
    const controller = new AbortController()
    const result = this.#api.post('chat/completions', {
      json: {
        temperature: params.temperature,
        top_p: params.top_p,
        n: params.n,
        max_tokens: params.max_tokens,
        presence_penalty: params.presence_penalty,
        frequency_penalty: params.frequency_penalty,
        ...params.providerOptions,
        model: params.model,
        messages: params.messages,
        stream: params.stream,
        stream_options: { include_usage: true },
        tools: params.tools,
        response_format: params.response_format,
      },
      signal: params.signal
        ? AbortSignal.any([params.signal, controller.signal])
        : controller.signal,
    })
    const request = this.#request(result, params.signal)
    const response = params.stream ? toResponseStream(request) : readResponse(request, isResponse)
    return Object.assign(response, { abort: () => controller.abort(), signal: controller.signal })
  }
}
