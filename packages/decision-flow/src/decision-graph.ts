import { getMokeiLogger } from '@mokei/logger'
import { createFlowGraph, type FlowGraph, type FlowGraphOptions } from '@sozai/flow-graph'
import { createValidatorCache, type Schema } from '@sozai/schema'

import type { Predictor } from './decide-node.js'
import { decideKind } from './decide-node.js'

export type DecisionFlowGraphOptions = FlowGraphOptions & { client: Predictor }

const sharedValidators = createValidatorCache()

const defaultDecideRetryPolicy = {
  maxAttempts: 3,
  attemptTimeoutMs: 10000,
  backoff: { initialMs: 500, jitter: true },
  suspendAfterMs: 30000,
} as const

export function createDecisionFlowGraph({
  client,
  retryDefaults,
  ...options
}: DecisionFlowGraphOptions): FlowGraph {
  return createFlowGraph({
    ...options,
    kinds: [decideKind({ client }), ...(options.kinds ?? [])],
    retryDefaults: { decide: defaultDecideRetryPolicy, ...retryDefaults },
    logger: options.logger ?? getMokeiLogger('decision-flow'),
    validators: options.validators ?? sharedValidators,
  })
}

const schemaOnlyClient = {
  predict(): never {
    throw new Error('The schema-only decision graph cannot execute nodes.')
  },
} as unknown as Predictor

const schemaOnlyGraph = createDecisionFlowGraph({ client: schemaOnlyClient })

export const flowDefinitionSchema: Schema = schemaOnlyGraph.authoringSchema
