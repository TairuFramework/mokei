import type { ModelProvider, ProviderTypes } from '@mokei/model-provider'
import { AgentSession } from '@mokei/session'
import type { NodeSession } from '@mokei/session-node'
import { ConfirmCard, IconLine, SystemNotice } from '@tejika/ui'
import { Box, Static, Text, useApp, useInput } from 'ink'
import { useCallback, useEffect, useReducer, useRef, useState } from 'react'

import { AssistantMessage } from './components/AssistantMessage.js'
import { Footer } from './components/Footer.js'
import { HelpCard } from './components/HelpCard.js'
import { type ModelOption, ModelSelectCard } from './components/ModelSelectCard.js'
import { PendingTurn } from './components/PendingTurn.js'
import { ToolResultCard } from './components/ToolResultCard.js'
import { ToolSelectCard } from './components/ToolSelectCard.js'
import { UserMessage } from './components/UserMessage.js'
import { type AgentSessionLike, useAgentTurn } from './hooks/useAgentTurn.js'
import { useChatEvents } from './hooks/useChatEvents.js'
import { useSession } from './hooks/useSession.js'
import { type ChatModal, useSlashCommands } from './hooks/useSlashCommands.js'
import { useToolApproval } from './hooks/useToolApproval.js'
import { useTranscript } from './transcript.js'

export type ChatAppProps<T extends ProviderTypes> = {
  session: NodeSession<T>
  provider: ModelProvider<T>
  providerKey: string
  initialModel?: string
  timeout?: number
}

type ModelsCache<T extends ProviderTypes> = {
  provider: ModelProvider<T>
  models: Array<ModelOption>
}

type ModelsRequest<T extends ProviderTypes> = {
  provider: ModelProvider<T>
  promise: Promise<Array<ModelOption>>
}

export type ChatWorkflowState = {
  model: string | undefined
  pendingPrompt: string | null
} & ({ screen: 'chat' | 'model' | 'tools' | 'help' } | { screen: 'remove'; contextKey: string })

export type ChatWorkflowAction =
  | { type: 'model'; model: string }
  | { type: 'modal'; modal: ChatModal }
  | { type: 'remove'; contextKey: string | null }
  | { type: 'prompt'; text: string | null }

function chatWorkflowReducer(
  state: ChatWorkflowState,
  action: ChatWorkflowAction,
): ChatWorkflowState {
  switch (action.type) {
    case 'model':
      return { screen: 'chat', model: action.model, pendingPrompt: null }
    case 'modal':
      return {
        model: state.model,
        pendingPrompt: state.pendingPrompt,
        screen: action.modal ?? 'chat',
      }
    case 'remove':
      return action.contextKey == null
        ? { screen: 'chat', model: state.model, pendingPrompt: state.pendingPrompt }
        : { ...state, screen: 'remove', contextKey: action.contextKey }
    case 'prompt':
      return { ...state, pendingPrompt: action.text }
  }
}

function toModelOption(model: ModelOption): ModelOption {
  return { id: model.id }
}

export function ChatApp<T extends ProviderTypes>(props: ChatAppProps<T>) {
  const { session, provider, providerKey, initialModel, timeout } = props
  const { exit } = useApp()
  const [workflow, dispatch] = useReducer(chatWorkflowReducer, {
    screen: 'chat',
    model: initialModel,
    pendingPrompt: null,
  })
  const { model, pendingPrompt } = workflow
  const modal = workflow.screen === 'chat' || workflow.screen === 'remove' ? null : workflow.screen
  const confirmRemove = workflow.screen === 'remove' ? workflow.contextKey : null
  const setModal = useCallback((modal: ChatModal) => dispatch({ type: 'modal', modal }), [])
  const setConfirmRemove = useCallback(
    (contextKey: string | null) => dispatch({ type: 'remove', contextKey }),
    [],
  )
  const setPendingPrompt = useCallback(
    (text: string | null) => dispatch({ type: 'prompt', text }),
    [],
  )
  const [modelsCache, setModelsCache] = useState<ModelsCache<T>>({ provider, models: [] })
  const models = modelsCache.provider === provider ? modelsCache.models : []
  const modelsRequestRef = useRef<ModelsRequest<T> | null>(null)
  const [quitConfirm, setQuitConfirm] = useState(false)
  const quitConfirmRef = useRef(false)
  const quitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const { transcript, pushEntry } = useTranscript()

  const loadModels = useCallback(() => {
    if (modelsRequestRef.current?.provider !== provider) {
      const request: ModelsRequest<T> = {
        provider,
        promise: provider.listModels().then(
          (list) => {
            const mapped = list.map(toModelOption)
            if (modelsRequestRef.current === request) {
              setModelsCache({ provider, models: mapped })
            }
            return mapped
          },
          (err) => {
            if (modelsRequestRef.current === request) {
              modelsRequestRef.current = null
            }
            throw err
          },
        ),
      }
      modelsRequestRef.current = request
    }
    return modelsRequestRef.current.promise
  }, [provider])

  useEffect(() => {
    loadModels().catch(() => {})
    return () => {
      modelsRequestRef.current = null
    }
  }, [loadModels])

  const { contexts, addContext, addHTTPContext, removeContext } = useSession(session)
  const { pending, approve, deny, toolApprovalFn } = useToolApproval()

  const getToolCount = useCallback(
    () => session.getToolsForProvider(provider).length,
    [session, provider],
  )
  const { onEvent, showReasoning, setShowReasoning, getLastReasoning, getLastErrorDetail } =
    useChatEvents<T>({ pushEntry, timeout, getToolCount })

  const createAgent = useCallback(
    (selectedModel?: string): AgentSessionLike<T> => {
      return new AgentSession<T>({
        session,
        provider: providerKey,
        model: selectedModel ?? model ?? '',
        toolApproval: toolApprovalFn,
        ...(timeout != null ? { timeout } : {}),
      })
    },
    [session, providerKey, model, toolApprovalFn, timeout],
  )

  const turn = useAgentTurn<T>({ createAgent, onEvent, onSettled: deny })

  const setModel = useCallback(
    (id: string) => {
      dispatch({ type: 'model', model: id })
      if (pendingPrompt != null) {
        pushEntry({ kind: 'user', text: pendingPrompt })
        void turn.submit(pendingPrompt, id)
      }
    },
    [pendingPrompt, pushEntry, turn.submit],
  )

  const handleSubmit = useSlashCommands({
    model,
    setModel,
    setModal,
    setConfirmRemove,
    setPendingPrompt,
    loadModels,
    pushEntry,
    contexts,
    addContext,
    addHTTPContext,
    submit: turn.submit,
    exit,
    showReasoning,
    setShowReasoning,
    getLastReasoning,
    getLastErrorDetail,
  })

  const onSubmit = useCallback(
    (value: string) => {
      void handleSubmit(value).catch((err) => {
        pushEntry({ kind: 'notice', variant: 'error', text: `error: ${(err as Error).message}` })
      })
    },
    [handleSubmit, pushEntry],
  )

  useEffect(() => {
    const controller = new AbortController()
    session.contextHost.events.on(
      'context:failed',
      ({ key, error }) => {
        pushEntry({
          kind: 'notice',
          variant: 'error',
          text: `context ${key} failed: ${error.message}`,
        })
      },
      { signal: controller.signal },
    )
    session.contextHost.events.on(
      'context:reconnecting',
      ({ key, attempt }) => {
        pushEntry({
          kind: 'notice',
          variant: 'info',
          text: `Reconnecting ${key} (attempt ${attempt})…`,
        })
      },
      { signal: controller.signal },
    )
    session.contextHost.events.on(
      'context:reconnected',
      ({ key }) => {
        pushEntry({ kind: 'notice', variant: 'success', text: `Reconnected ${key}` })
      },
      { signal: controller.signal },
    )
    session.contextHost.events.on(
      'resource:subscription-lost',
      ({ key, uri }) => {
        pushEntry({ kind: 'notice', variant: 'error', text: `Lost subscription ${uri} on ${key}` })
      },
      { signal: controller.signal },
    )
    return () => controller.abort()
  }, [session, pushEntry])

  useInput((input, key) => {
    if (key.ctrl && input === 'c') {
      if (quitConfirmRef.current) {
        if (quitTimerRef.current) clearTimeout(quitTimerRef.current)
        exit()
        return
      }
      quitConfirmRef.current = true
      setQuitConfirm(true)
      if (quitTimerRef.current) clearTimeout(quitTimerRef.current)
      quitTimerRef.current = setTimeout(() => {
        quitConfirmRef.current = false
        setQuitConfirm(false)
        quitTimerRef.current = null
      }, 3000)
      return
    }
    if (modal != null) return
    if (confirmRemove != null) return
    if (key.escape) {
      if (turn.state === 'calling-tool') {
        pushEntry({ kind: 'notice', variant: 'info', text: 'cancelling tool…' })
        turn.cancelTool()
      } else if (turn.state === 'streaming') {
        pushEntry({ kind: 'notice', variant: 'info', text: 'cancelling…' })
        turn.abort()
      }
    }
  })

  useEffect(() => {
    return () => {
      if (quitTimerRef.current) clearTimeout(quitTimerRef.current)
    }
  }, [])

  return (
    <Box flexDirection="column">
      <Static items={transcript}>
        {(entry) => {
          switch (entry.kind) {
            case 'user':
              return <UserMessage key={entry.id} text={entry.text} />
            case 'assistant':
              return <AssistantMessage key={entry.id} text={entry.text} />
            case 'tool':
              return (
                <ToolResultCard
                  key={entry.id}
                  name={entry.name}
                  result={entry.result}
                  error={entry.error}
                  outcome={entry.outcome}
                  durationMs={entry.durationMs}
                />
              )
            case 'notice':
              return <SystemNotice key={entry.id} variant={entry.variant} text={entry.text} />
            case 'reasoning':
              return (
                <IconLine key={entry.id} icon="○" color="magenta" dim>
                  {entry.text}
                </IconLine>
              )
          }
        }}
      </Static>

      <PendingTurn
        turn={turn}
        pending={pending}
        onApprove={approve}
        onDeny={deny}
        showReasoning={showReasoning}
      />

      {modal === 'model' ? (
        <ModelSelectCard
          models={models}
          provider={providerKey}
          onSelect={(id) => {
            pushEntry({ kind: 'notice', variant: 'success', text: `model: ${id}` })
            setModel(id)
          }}
          onCancel={() => setModal(null)}
        />
      ) : null}

      {modal === 'tools' ? (
        <ToolSelectCard
          groups={Object.entries(session.contextHost.contexts).map(([key, ctx]) => {
            return {
              contextKey: key,
              tools: ctx.tools.map((t) => {
                return {
                  id: t.id,
                  name: t.tool.name,
                  description: t.tool.description,
                  enabled: t.enabled,
                }
              }),
            }
          })}
          onConfirm={(enabled) => {
            for (const [key, ctx] of Object.entries(session.contextHost.contexts)) {
              session.contextHost.setContextTools({
                key,
                tools: ctx.tools.map((t) => ({ ...t, enabled: enabled.includes(t.id) })),
              })
            }
            setModal(null)
          }}
          onCancel={() => setModal(null)}
        />
      ) : null}

      {modal === 'help' ? <HelpCard onClose={() => setModal(null)} /> : null}

      {confirmRemove != null ? (
        <ConfirmCard
          message={`remove context ${confirmRemove}?`}
          onConfirm={async () => {
            const key = confirmRemove
            setConfirmRemove(null)
            try {
              const removed = await removeContext(key)
              pushEntry(
                removed
                  ? { kind: 'notice', variant: 'success', text: `context ${key} removed` }
                  : { kind: 'notice', variant: 'error', text: `context ${key} not found` },
              )
            } catch (err) {
              pushEntry({
                kind: 'notice',
                variant: 'error',
                text: `failed to remove ${key}: ${(err as Error).message}`,
              })
            }
          }}
          onCancel={() => {
            setConfirmRemove(null)
            pushEntry({ kind: 'notice', variant: 'info', text: 'remove cancelled' })
          }}
        />
      ) : null}

      {quitConfirm ? (
        <Box paddingX={1}>
          <Text color="yellow">press Ctrl+C again to quit (or wait to cancel)</Text>
        </Box>
      ) : null}

      <Footer
        model={model ?? '(no model)'}
        state={turn.state}
        contexts={contexts}
        onSubmit={onSubmit}
        disabled={modal != null || confirmRemove != null || turn.state !== 'idle'}
        defaultValue={pendingPrompt ?? undefined}
      />
    </Box>
  )
}
