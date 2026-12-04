import { Spinner } from '@inkjs/ui'
import { Box, Text, useApp } from 'ink'
import { type ReactNode, useEffect, useState } from 'react'

import { LlamaPathCard } from './components/LlamaPathCard.js'
import { ProviderSelectCard } from './components/ProviderSelectCard.js'
import { type BuiltChat, buildChat, type ChatOptions } from './providers.js'

export type ChatLifecycle = { dispose: (() => Promise<void>) | null }

export type ChatLauncherProps = {
  initialProvider?: string
  chatOptions: ChatOptions
  lifecycle: ChatLifecycle
}

export function ChatLauncher({ initialProvider, chatOptions, lifecycle }: ChatLauncherProps) {
  const { exit } = useApp()
  const [provider, setProvider] = useState<string | undefined>(initialProvider)
  const [modelPath, setModelPath] = useState<string | undefined>(undefined)
  const [chat, setChat] = useState<BuiltChat | null>(null)
  const [error, setError] = useState<string | null>(null)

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
        setChat(built)
      },
      (err) => {
        if (!cancelled) setError((err as Error).message)
      },
    )

    return () => {
      cancelled = true
    }
  }, [provider, chatOptions, lifecycle, needsLlamaPath, llamaPath])

  useEffect(() => {
    if (error != null) {
      process.exitCode = 1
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
    return <ProviderSelectCard onSelect={setProvider} onCancel={exit} />
  }

  if (needsLlamaPath) {
    return <LlamaPathCard onSubmit={setModelPath} onCancel={exit} />
  }

  if (chat == null) {
    return (
      <Box paddingX={1}>
        <Spinner label={`connecting to ${provider}…`} />
      </Box>
    )
  }

  return chat.element as ReactNode
}
