import type { FromSchema, Schema } from '@sozai/schema'

import { notification, request } from './rpc.js'

export const loggingLevel = {
  description:
    'The severity of a log message.\n\nThese map to syslog message severities, as specified in RFC-5424:\nhttps://datatracker.ietf.org/doc/html/rfc5424#section-6.2.1',
  enum: ['alert', 'critical', 'debug', 'emergency', 'error', 'info', 'notice', 'warning'],
  type: 'string',
} as const satisfies Schema
export type LoggingLevel = FromSchema<typeof loggingLevel>

export const setLevelRequest = {
  description: 'A request from the client to the server, to enable or adjust logging.',
  allOf: [
    request,
    {
      properties: {
        method: {
          const: 'logging/setLevel',
          type: 'string',
        },
        params: {
          properties: {
            level: loggingLevel,
          },
          required: ['level'],
          type: 'object',
        },
      },
      required: ['method', 'params'],
      type: 'object',
    },
  ],
} as const satisfies Schema
export type SetLevelRequest = FromSchema<typeof setLevelRequest>

export const log = {
  properties: {
    data: {
      description:
        'The data to be logged, such as a string message or an object. Any JSON serializable type is allowed here.',
    },
    level: loggingLevel,
    logger: {
      description: 'An optional name of the logger issuing this message.',
      type: 'string',
    },
  },
  required: ['data', 'level'],
  type: 'object',
} as const satisfies Schema
export type Log = FromSchema<typeof log>

export const loggingMessageNotification = {
  description:
    'Notification of a log message passed from server to client. If no logging/setLevel request has been sent from the client, the server MAY decide which messages to send automatically.',
  allOf: [
    notification,
    {
      properties: {
        method: {
          const: 'notifications/message',
          type: 'string',
        },
        params: log,
      },
      required: ['method', 'params'],
      type: 'object',
    },
  ],
} as const satisfies Schema
export type LoggingMessageNotification = FromSchema<typeof loggingMessageNotification>
