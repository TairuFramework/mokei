import { createLazyValidator } from '@sozai/schema'

import { streamPayloadError } from './errors.js'
import type { ChatCompletionChunk, ChatCompletionResponse, Embedding, Model } from './types.js'

const text = { type: ['string', 'null'] } as const
const count = { type: ['number', 'null'] } as const

const messageProperties = {
  content: { type: ['string', 'array', 'null'] },
  reasoning_content: text,
  reasoning: text,
  tool_calls: {
    type: ['array', 'null'],
    items: {
      type: 'object',
      properties: {
        id: text,
        function: { type: ['object', 'null'], properties: { name: text, arguments: text } },
      },
    },
  },
} as const

const usage = {
  type: ['object', 'null'],
  properties: {
    prompt_tokens: count,
    completion_tokens: count,
    prompt_tokens_details: { type: ['object', 'null'], properties: { cached_tokens: count } },
    completion_tokens_details: {
      type: ['object', 'null'],
      properties: { reasoning_tokens: count },
    },
  },
} as const

const validateChunk = createLazyValidator({
  type: 'object',
  properties: {
    id: text,
    model: text,
    choices: {
      type: ['array', 'null'],
      items: {
        type: ['object', 'null'],
        properties: {
          delta: { type: ['object', 'null'], properties: messageProperties },
          finish_reason: text,
        },
      },
    },
    usage,
  },
})

const validateResponse = createLazyValidator({
  type: 'object',
  properties: {
    choices: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          message: { type: 'object', properties: messageProperties },
          finish_reason: text,
        },
        required: ['message'],
      },
    },
    usage,
  },
  required: ['choices'],
})

const validateModels = createLazyValidator({
  type: 'object',
  properties: {
    data: {
      type: 'array',
      items: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    },
  },
  required: ['data'],
})

const validateEmbeddings = createLazyValidator({
  type: 'object',
  properties: {
    data: {
      type: 'array',
      items: {
        type: 'object',
        properties: { embedding: { type: 'array', items: { type: 'number' } } },
        required: ['embedding'],
      },
    },
  },
  required: ['data'],
})

const validateBase64Embeddings = createLazyValidator({
  type: 'object',
  properties: {
    data: {
      type: 'array',
      items: {
        type: 'object',
        properties: { embedding: { type: ['string', 'array'], items: { type: 'number' } } },
        required: ['embedding'],
      },
    },
  },
  required: ['data'],
})

export function isChunk(value: unknown): value is ChatCompletionChunk {
  return streamPayloadError(value) !== undefined || validateChunk(value).issues === undefined
}

export function isResponse(value: unknown): value is ChatCompletionResponse {
  return validateResponse(value).issues === undefined
}

export function isModelList(value: unknown): value is { data: Array<Model> } {
  return validateModels(value).issues === undefined
}

export function isEmbeddingList(value: unknown): value is { data: Array<Embedding> } {
  return validateEmbeddings(value).issues === undefined
}

export function isBase64EmbeddingList(value: unknown): value is { data: Array<Embedding> } {
  return validateBase64Embeddings(value).issues === undefined
}
