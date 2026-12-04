import type { AnthropicTypes } from '@mokei/anthropic-provider'
import type { ModelProvider } from '@mokei/model-provider'
import { OllamaProvider, type OllamaTypes } from '@mokei/ollama-provider'
import { OpenAIProvider, type OpenAITypes } from '@mokei/openai-provider'

export type ChatProviderTypes = AnthropicTypes | OllamaTypes | OpenAITypes

export type ChatBackend = {
  kind: 'llama-server' | 'ollama'
  available: boolean
  baseURL: string
  openaiBaseURL: string
  model: string
  cliProvider: string
  cliAPIURL?: string
  separatesReasoning: boolean
}

const DEFAULT_LLAMA_SERVER_URL = 'http://127.0.0.1:8080'

const DEFAULT_OLLAMA_HOST = 'http://127.0.0.1:11434'

const OLLAMA_MODEL = 'lfm2.5:latest'

const LLAMA_SERVER_MODEL = 'LiquidAI/LFM2.5-1.2B-Thinking-GGUF'

function normalizeURL(url: string): string {
  const withScheme = /^https?:\/\//.test(url) ? url : `http://${url}`
  return withScheme.replace(/\/+$/, '')
}

async function fetchJSON(url: string, timeout = 2_000): Promise<unknown | null> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeout) })
    return response.ok ? await response.json() : null
  } catch {
    return null
  }
}

async function reachable(url: string, timeout = 2_000): Promise<boolean> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeout) })
    return response.ok
  } catch {
    return false
  }
}

async function selectModelID(openaiBaseURL: string): Promise<string | null> {
  const body = (await fetchJSON(`${openaiBaseURL}/models`)) as {
    data?: Array<{ id?: unknown; tags?: unknown }>
  } | null
  const models = (body?.data ?? []).flatMap((model) => {
    const id = model?.id
    if (typeof id !== 'string' || id === '') return []
    const tags = Array.isArray(model.tags) ? model.tags : []
    return [{ id, tags }]
  })
  return (
    models.find((model) => /lfm-?2\.?5/i.test(model.id))?.id ??
    models.find((model) => model.tags.includes('chat'))?.id ??
    models.find((model) => !model.tags.includes('decision'))?.id ??
    models[0]?.id ??
    null
  )
}

async function resolveLlamaServer(url: string): Promise<ChatBackend> {
  const baseURL = normalizeURL(url)
  const openaiBaseURL = `${baseURL}/v1`
  const model = await selectModelID(openaiBaseURL)
  return {
    kind: 'llama-server',
    available: model != null || (await reachable(`${openaiBaseURL}/models`)),
    baseURL,
    openaiBaseURL,
    model: model ?? LLAMA_SERVER_MODEL,
    cliProvider: 'openai',
    cliAPIURL: openaiBaseURL,
    separatesReasoning: false,
  }
}

async function resolveOllama(url: string): Promise<ChatBackend> {
  const baseURL = normalizeURL(url)
  return {
    kind: 'ollama',
    available: await reachable(baseURL),
    baseURL,
    openaiBaseURL: `${baseURL}/v1`,
    model: OLLAMA_MODEL,
    cliProvider: 'ollama',
    separatesReasoning: true,
  }
}

async function resolveBackend(): Promise<ChatBackend> {
  const llamaServer = process.env.LLAMA_SERVER_URL
  if (llamaServer != null && llamaServer !== '') {
    return await resolveLlamaServer(llamaServer)
  }
  const ollamaHost = process.env.OLLAMA_HOST
  if (ollamaHost != null && ollamaHost !== '') {
    return await resolveOllama(ollamaHost)
  }

  const llamaDefault = await resolveLlamaServer(DEFAULT_LLAMA_SERVER_URL)
  return llamaDefault.available ? llamaDefault : await resolveOllama(DEFAULT_OLLAMA_HOST)
}

export const chatBackend: ChatBackend = await resolveBackend()

export const hasChatBackend = chatBackend.available
export const CHAT_MODEL = chatBackend.model

export function createChatProvider(): ModelProvider<ChatProviderTypes> {
  const provider =
    chatBackend.kind === 'ollama'
      ? new OllamaProvider({ client: { baseURL: chatBackend.baseURL } })
      : new OpenAIProvider({ client: { baseURL: chatBackend.openaiBaseURL, apiKey: 'llama.cpp' } })
  return provider as ModelProvider<ChatProviderTypes>
}

export const CHAT_PROVIDER_KEY = chatBackend.cliProvider

export const TOOL_CALL_PROMPT =
  'Use the fetch:get_markdown tool to fetch https://mokei.dev, then summarise it in one sentence.'

export const TOOL_CALL_RETRY = 2
