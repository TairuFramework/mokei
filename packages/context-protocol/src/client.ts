import type { FromSchema, Schema } from '@sozai/schema'

import { elicitResult } from './elicitation.js'
import { listRootsResult } from './root.js'
import { emptyResult, errorResponse, response } from './rpc.js'
import { createMessageResult } from './sampling.js'

export const clientResult = {
  anyOf: [emptyResult, createMessageResult, listRootsResult, elicitResult],
} as const satisfies Schema
export type ClientResult = FromSchema<typeof clientResult>

export const clientResponse = {
  anyOf: [
    errorResponse,
    {
      allOf: [
        response,
        {
          type: 'object',
          properties: { result: clientResult },
          required: ['result'],
        },
      ],
    },
  ],
} as const satisfies Schema
export type ClientResponse = FromSchema<typeof clientResponse>
