import { Spinner } from '@inkjs/ui'
import { Box, Text, useApp } from 'ink'
import { useEffect, useReducer } from 'react'

import { LlamaPathCard } from './components/LlamaPathCard.js'
import { ProviderSelectCard } from './components/ProviderSelectCard.js'
import { type BuiltChat, buildChat, type ChatOptions } from './providers.js'

export type ChatLifecycle = { dispose: (() => Promise<void>) | null }

export type ChatLauncherProps = {
  initialProvider?: string
  chatOptions: ChatOptions
  lifecycle: ChatLifecycle
}

export type ChatLauncherSelection = { provider: string; modelPath?: string }

export type ChatLauncherState =
  | { status: 'provider' }
  | { status: 'path'; provider: 'llama' }
  | (ChatLauncherSelection &
      (
        | { status: 'building' }
        | { status: 'ready'; chat: BuiltChat }
        | { status: 'error'; error: string }
      ))

export type ChatProviderSelection = { provider?: string; model?: string }

function selectProvider({ provider, model }: ChatProviderSelection): ChatLauncherState {
  if (provider == null) return { status: 'provider' }
  if (provider === 'llama' && (model == null || model === '')) {
    return { status: 'path', provider }
  }
  return { status: 'building', provider }
}

export type ChatLauncherAction =
  | { type: 'provider'; provider: string; model?: string }
  | { type: 'path'; modelPath: string }
  | { type: 'ready'; chat: BuiltChat }
  | { type: 'error'; error: string }

function launcherReducer(state: ChatLauncherState, action: ChatLauncherAction): ChatLauncherState {
  switch (action.type) {
    case 'provider':
      return selectProvider(action)
    case 'path':
      if (state.status !== 'path') return state
      return { status: 'building', provider: state.provider, modelPath: action.modelPath }
    case 'ready':
      if (state.status === 'provider') return state
      return { ...state, status: 'ready', chat: action.chat }
    case 'error':
      if (state.status === 'provider') return state
      return { ...state, status: 'error', error: action.error }
  }
}

export function ChatLauncher({ initialProvider, chatOptions, lifecycle }: ChatLauncherProps) {
  const { exit } = useApp()
  const [state, dispatch] = useReducer(
    launcherReducer,
    { provider: initialProvider, model: chatOptions.model },
    selectProvider,
  )
  const provider = state.status === 'provider' ? undefined : state.provider
  const modelPath = 'modelPath' in state ? state.modelPath : undefined
  const error = state.status === 'error' ? state.error : null

  const llamaPath = chatOptions.model ?? modelPath
  const needsLlamaPath = provider === 'llama' && (llamaPath == null || llamaPath === '')

  useEffect(() => {
    if (provider == null) return
    if (needsLlamaPath) return

    let cancelled = false
    const opts = provider === 'llama' ? { ...chatOptions, model: llamaPath } : chatOptions
    buildChat(provider, opts).then(
      (built) => {
        if (cancelled) {
          void built.dispose()
          return
        }
        lifecycle.dispose = built.dispose
        dispatch({ type: 'ready', chat: built })
      },
      (err) => {
        if (!cancelled) {
          process.exitCode = 1
          dispatch({ type: 'error', error: err instanceof Error ? err.message : String(err) })
        }
      },
    )

    return () => {
      cancelled = true
    }
  }, [provider, chatOptions, lifecycle, needsLlamaPath, llamaPath])

  useEffect(() => {
    if (error != null) {
      exit()
    }
  }, [error, exit])

  if (error != null) {
    return (
      <Box paddingX={1}>
        <Text color="red">error: {error}</Text>
      </Box>
    )
  }

  if (provider == null) {
    return (
      <ProviderSelectCard
        onSelect={(provider) => dispatch({ type: 'provider', provider, model: chatOptions.model })}
        onCancel={exit}
      />
    )
  }

  if (needsLlamaPath) {
    return (
      <LlamaPathCard
        onSubmit={(modelPath) => dispatch({ type: 'path', modelPath })}
        onCancel={exit}
      />
    )
  }

  if (state.status !== 'ready') {
    return (
      <Box paddingX={1}>
        <Spinner label={`connecting to ${provider}…`} />
      </Box>
    )
  }

  return state.chat.element
}
