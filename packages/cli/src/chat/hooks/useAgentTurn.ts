import type { Message, ProviderTypes } from '@mokei/model-provider'
import type { AgentEvent } from '@mokei/session'
import { useCallback, useEffect, useMemo, useReducer, useRef } from 'react'

import { initialTurnState, type TurnState, turnReducer } from '../turn-reducer.js'

export type AgentSessionLike<T extends ProviderTypes = ProviderTypes> = {
  stream(params: {
    prompt: string
    messages?: Array<Message<T['MessagePart'], T['ToolCall']>>
    signal?: AbortSignal
  }): AsyncGenerator<AgentEvent<T>>
  cancelToolCall?(): void
}

export type UseAgentTurnParams<T extends ProviderTypes = ProviderTypes> = {
  createAgent: (model?: string) => AgentSessionLike<T>
  onSettled?: () => void
  onEvent?: (event: AgentEvent<T>) => void
}

export type UseAgentTurnReturn<T extends ProviderTypes = ProviderTypes> = TurnState<T> & {
  submit: (text: string, model?: string) => Promise<void>
  abort: () => void
  cancelTool: () => void
}

export function useAgentTurn<T extends ProviderTypes = ProviderTypes>(
  params: UseAgentTurnParams<T>,
): UseAgentTurnReturn<T> {
  const [state, dispatch] = useReducer(
    turnReducer as (s: TurnState<T>, e: AgentEvent<T>) => TurnState<T>,
    undefined,
    initialTurnState<T>,
  )
  const abortRef = useRef<AbortController | null>(null)
  const agentRef = useRef<AgentSessionLike<T> | null>(null)
  const messagesRef = useRef<Array<Message<T['MessagePart'], T['ToolCall']>>>([])
  const { createAgent, onEvent, onSettled } = params

  useEffect(() => {
    return () => abortRef.current?.abort()
  }, [])

  const submit = useCallback(
    async (text: string, model?: string) => {
      if (text.trim() === '') return
      if (abortRef.current != null) return
      const controller = new AbortController()
      try {
        abortRef.current = controller
        const agent = createAgent(model)
        agentRef.current = agent
        for await (const event of agent.stream({
          prompt: text,
          messages: messagesRef.current,
          signal: controller.signal,
        })) {
          dispatch(event)
          onEvent?.(event)
          if (
            event.type === 'complete' ||
            event.type === 'error' ||
            event.type === 'timeout' ||
            event.type === 'max-iterations'
          ) {
            onSettled?.()
          }
          if (event.type === 'complete') {
            messagesRef.current = event.result.messages
          }
        }
      } catch {
      } finally {
        abortRef.current = null
        agentRef.current = null
        onSettled?.()
      }
    },
    [createAgent, onEvent, onSettled],
  )

  const abort = useCallback(() => {
    abortRef.current?.abort()
    onSettled?.()
  }, [onSettled])

  const cancelTool = useCallback(() => {
    agentRef.current?.cancelToolCall?.()
  }, [])

  return useMemo(
    () => ({ ...state, submit, abort, cancelTool }),
    [state, submit, abort, cancelTool],
  )
}
