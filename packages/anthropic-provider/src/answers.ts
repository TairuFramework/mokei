import { createLazyValidator, type Schema, type Validator } from '@sozai/schema'

import type { Model, StreamEvent } from './types.js'

const text = { type: ['string', 'null'] } as const
const count = { type: ['number', 'null'] } as const

function requireFieldOf(type: string, fields: Array<string>): Schema {
  return {
    if: { type: 'object', properties: { type: { const: type } } },
    // biome-ignore lint/suspicious/noThenProperty: JSON Schema keyword
    then: {
      type: 'object',
      properties: Object.fromEntries(fields.map((field) => [field, { type: 'string' }])),
      required: fields,
    },
  }
}

const validateEvent = createLazyValidator({
  type: 'object',
  properties: { type: text },
})

const eventValidators = new Map<unknown, Validator<unknown>>([
  [
    'message_start',
    createLazyValidator({
      type: 'object',
      properties: {
        message: {
          type: ['object', 'null'],
          properties: {
            id: text,
            model: text,
            usage: {
              type: ['object', 'null'],
              properties: {
                input_tokens: count,
                cache_read_input_tokens: count,
                cache_creation_input_tokens: count,
              },
            },
          },
        },
      },
    }),
  ],
  [
    'content_block_start',
    createLazyValidator({
      type: 'object',
      properties: {
        content_block: {
          type: 'object',
          properties: { type: { type: 'string' } },
          required: ['type'],
          allOf: [requireFieldOf('tool_use', ['id', 'name'])],
        },
      },
      required: ['content_block'],
    }),
  ],
  [
    'content_block_delta',
    createLazyValidator({
      type: 'object',
      properties: {
        delta: {
          type: 'object',
          properties: { type: { type: 'string' } },
          required: ['type'],
          allOf: [
            requireFieldOf('text_delta', ['text']),
            requireFieldOf('thinking_delta', ['thinking']),
            requireFieldOf('input_json_delta', ['partial_json']),
          ],
        },
      },
      required: ['delta'],
    }),
  ],
  [
    'message_delta',
    createLazyValidator({
      type: 'object',
      properties: {
        delta: { type: ['object', 'null'], properties: { stop_reason: text } },
        usage: { type: ['object', 'null'], properties: { output_tokens: count } },
      },
    }),
  ],
])

const validateModels = createLazyValidator({
  type: 'object',
  properties: {
    data: {
      type: 'array',
      items: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    },
    has_more: { type: ['boolean', 'null'] },
    last_id: text,
  },
  required: ['data'],
})

export function isStreamEvent(value: unknown): value is StreamEvent {
  const event = validateEvent(value)
  if (event.issues !== undefined) return false
  const validate = eventValidators.get(event.value.type)
  return validate === undefined || validate(value).issues === undefined
}

export function isModelList(value: unknown): value is {
  data: Array<Model>
  first_id: string
  has_more: boolean
  last_id: string
} {
  return validateModels(value).issues === undefined
}
