import { createLazyValidator } from '@sozai/schema'

import type { ChatResponse, ChatResponseFinal, EmbedResponse, GenerateResponse } from './client.js'
import { streamLineError } from './errors.js'
import type { Model } from './types.js'

const text = { type: ['string', 'null'] } as const
const count = { type: ['number', 'null'] } as const

const messageProperties = {
  content: text,
  thinking: text,
  tool_calls: {
    type: ['array', 'null'],
    items: {
      type: 'object',
      properties: {
        function: {
          type: 'object',
          properties: { name: { type: 'string' } },
          required: ['name'],
        },
      },
      required: ['function'],
    },
  },
} as const

const chatProperties = {
  model: text,
  done: { type: ['boolean', 'null'] },
  done_reason: text,
  prompt_eval_count: count,
  eval_count: count,
} as const

const validateChatItem = createLazyValidator({
  type: 'object',
  properties: {
    ...chatProperties,
    message: { type: ['object', 'null'], properties: messageProperties },
  },
})

const validateChatResponse = createLazyValidator({
  type: 'object',
  properties: { ...chatProperties, message: { type: 'object', properties: messageProperties } },
  required: ['message'],
})

const validateGenerateResponse = createLazyValidator({
  type: 'object',
  properties: { response: { type: 'string' }, done: { type: ['boolean', 'null'] } },
  required: ['response'],
})

const validateModels = createLazyValidator({
  type: 'object',
  properties: {
    models: {
      type: ['array', 'null'],
      items: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    },
  },
  required: ['models'],
})

const validateEmbeddings = createLazyValidator({
  type: 'object',
  properties: {
    embeddings: { type: 'array', items: { type: 'array', items: { type: 'number' } } },
  },
  required: ['embeddings'],
})

export function isChatItem(value: unknown): value is ChatResponse {
  return streamLineError(value) !== undefined || validateChatItem(value).issues === undefined
}

export function isChatResponse(value: unknown): value is ChatResponseFinal {
  return validateChatResponse(value).issues === undefined
}

export function isGenerateItem(value: unknown): value is GenerateResponse {
  return streamLineError(value) !== undefined || isGenerateResponse(value)
}

export function isGenerateResponse(value: unknown): value is GenerateResponse {
  return validateGenerateResponse(value).issues === undefined
}

export function isModelList(value: unknown): value is { models: Array<Model> | null } {
  return validateModels(value).issues === undefined
}

export function isEmbedResponse(value: unknown): value is EmbedResponse {
  return validateEmbeddings(value).issues === undefined
}
