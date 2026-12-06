import { render } from 'ink-testing-library'
import { act } from 'react'
import { afterEach, describe, expect, test, vi } from 'vitest'

const { buildChat } = vi.hoisted(() => ({ buildChat: vi.fn() }))
vi.mock('../../src/chat/providers.js', () => ({
  buildChat,
}))

import { ChatLauncher } from '../../src/chat/ChatLauncher.js'
import type { BuiltChat } from '../../src/chat/providers.js'

const noopLifecycle = () => ({ dispose: null })

afterEach(() => {
  buildChat.mockReset()
})

describe('ChatLauncher — llama path', () => {
  test('renders the path card when llama has no model and does not build yet', () => {
    const { lastFrame } = render(
      <ChatLauncher
        initialProvider="llama"
        chatOptions={{ timeoutMs: 1000 }}
        lifecycle={noopLifecycle()}
      />,
    )
    expect(lastFrame() ?? '').toContain('enter GGUF model path')
    expect(buildChat).not.toHaveBeenCalled()
  })

  test('builds llama with the entered path after submit', async () => {
    buildChat.mockResolvedValue({ element: null, dispose: async () => {} })
    const { stdin } = render(
      <ChatLauncher
        initialProvider="llama"
        chatOptions={{ timeoutMs: 1000 }}
        lifecycle={noopLifecycle()}
      />,
    )
    act(() => {
      stdin.write('/models/test.gguf')
    })
    act(() => {
      stdin.write('\r')
    })
    await vi.waitFor(() => {
      expect(buildChat).toHaveBeenCalledWith('llama', {
        timeoutMs: 1000,
        model: '/models/test.gguf',
      })
    })
  })

  test('builds llama immediately when a model path is supplied via flag', async () => {
    buildChat.mockResolvedValue({ element: null, dispose: async () => {} })
    render(
      <ChatLauncher
        initialProvider="llama"
        chatOptions={{ model: '/models/flag.gguf', timeoutMs: 1000 }}
        lifecycle={noopLifecycle()}
      />,
    )
    await vi.waitFor(() => {
      expect(buildChat).toHaveBeenCalledWith('llama', {
        model: '/models/flag.gguf',
        timeoutMs: 1000,
      })
    })
  })
})

test('disposes a build that finishes after unmount instead of publishing its lifecycle', async () => {
  const built = Promise.withResolvers<BuiltChat>()
  const dispose = vi.fn(async () => {})
  const lifecycle = noopLifecycle()
  buildChat.mockReturnValue(built.promise)
  const view = render(
    <ChatLauncher initialProvider="openai" chatOptions={{}} lifecycle={lifecycle} />,
  )
  await vi.waitFor(() => expect(buildChat).toHaveBeenCalledOnce())
  view.unmount()
  built.resolve({ element: null, dispose })
  await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce())
  expect(lifecycle.dispose).toBeNull()
})

test('renders a build failure before exiting with a failure status', async () => {
  const previousExitCode = process.exitCode
  buildChat.mockRejectedValue(new Error('provider unavailable'))
  const view = render(
    <ChatLauncher initialProvider="openai" chatOptions={{}} lifecycle={noopLifecycle()} />,
  )
  try {
    await vi.waitFor(() => expect(view.frames.join('\n')).toContain('error: provider unavailable'))
    expect(process.exitCode).toBe(1)
  } finally {
    view.unmount()
    process.exitCode = previousExitCode
  }
})

test('ignores a build rejection after unmount without changing exit status', async () => {
  const built = Promise.withResolvers<BuiltChat>()
  const previousExitCode = process.exitCode
  buildChat.mockReturnValue(built.promise)
  const view = render(
    <ChatLauncher initialProvider="openai" chatOptions={{}} lifecycle={noopLifecycle()} />,
  )
  await vi.waitFor(() => expect(buildChat).toHaveBeenCalledOnce())
  view.unmount()
  await act(async () => {
    built.reject(new Error('late failure'))
    await built.promise.catch(() => {})
  })
  expect(process.exitCode).toBe(previousExitCode)
  expect(view.frames.join('\n')).not.toContain('late failure')
})
