import type * as MokeiSession from '@mokei/session'
import type { AgentEvent, AgentParams, AgentRunParams } from '@mokei/session'
import { render } from 'ink-testing-library'
import * as React from 'react'
import { describe, expect, test, vi } from 'vitest'

import { ChatApp } from '../../src/chat/ChatApp.js'

vi.mock('react', { spy: true })

const { agentBuilds, agentStream } = vi.hoisted(() => ({
  agentBuilds: vi.fn<(params: AgentParams) => void>(),
  agentStream: vi.fn<(params: AgentRunParams) => AsyncGenerator<AgentEvent>>(),
}))

vi.mock('@mokei/session', async (importOriginal) => {
  const actual = await importOriginal<typeof MokeiSession>()
  return {
    ...actual,
    AgentSession: class {
      constructor(params: AgentParams) {
        agentBuilds(params)
      }
      stream = agentStream
    },
  }
})

describe('ChatApp', () => {
  test('renders footer with the supplied model', () => {
    const stubSession = {
      events: { on: () => () => {} },
      addContext: vi.fn(),
      addHTTPContext: vi.fn(),
      removeContext: vi.fn(),
      contextHost: {
        events: { on: () => () => {} },
        getContextKeys: () => [],
        contexts: {},
        setContextTools: vi.fn(),
      },
      getProvider: () => ({
        listModels: async () => [{ id: 'stub-model', raw: {} }],
      }),
      dispose: async () => {},
    }
    const stubProvider = {
      listModels: async () => [{ id: 'stub-model', raw: {} }],
    }
    const { lastFrame } = render(
      <ChatApp
        session={stubSession as never}
        provider={stubProvider as never}
        providerKey="anthropic"
        initialModel="stub-model"
      />,
    )
    expect(lastFrame()).toContain('stub-model')
    expect(lastFrame()).toContain('›')
  })

  test('reconnecting, reconnected and subscription-lost show notices', async () => {
    const hostListeners = new Map<string, Array<(e: unknown) => void>>()
    const stubSession = {
      events: { on: () => () => {} },
      addContext: vi.fn(),
      addHTTPContext: vi.fn(),
      removeContext: vi.fn(),
      contextHost: {
        events: {
          on: (name: string, fn: (e: unknown) => void) => {
            hostListeners.set(name, [...(hostListeners.get(name) ?? []), fn])
            return () => {}
          },
        },
        getContextKeys: () => [],
        contexts: {},
        setContextTools: vi.fn(),
      },
      getProvider: () => ({ listModels: async () => [{ id: 'stub-model', raw: {} }] }),
      dispose: async () => {},
    }
    const { lastFrame } = render(
      <ChatApp
        session={stubSession as never}
        provider={{ listModels: async () => [{ id: 'stub-model', raw: {} }] } as never}
        providerKey="anthropic"
        initialModel="stub-model"
      />,
    )
    const emit = async (name: string, payload: unknown) => {
      for (const fn of hostListeners.get(name) ?? []) fn(payload)
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    await emit('context:reconnecting', { key: 'db', attempt: 2, error: new Error('x') })
    await emit('context:reconnected', { key: 'db', attempts: 2 })
    await emit('resource:subscription-lost', {
      key: 'db',
      uri: 'file:///a.txt',
      error: new Error('x'),
    })
    const frame = lastFrame() ?? ''
    expect(frame).toContain('Reconnecting db (attempt 2)…')
    expect(frame).toContain('Reconnected db')
    expect(frame).toContain('Lost subscription file:///a.txt on db')
  })
})

type TestModel = { id: string; raw: Record<string, unknown> }
type TestProvider = { listModels: () => Promise<Array<TestModel>> }

function deferredModels() {
  let resolve!: (models: Array<TestModel>) => void
  const promise = new Promise<Array<TestModel>>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function renderModelPicker(provider: TestProvider, initialModel: string | null = 'selected-model') {
  const session = {
    events: { on: () => () => {} },
    addContext: vi.fn(),
    addHTTPContext: vi.fn(),
    removeContext: vi.fn(),
    contextHost: {
      events: { on: () => () => {} },
      getContextKeys: () => [],
      contexts: {},
      setContextTools: vi.fn(),
    },
  }
  const app = (next: TestProvider) => {
    return (
      <ChatApp
        session={session as never}
        provider={next as never}
        providerKey="test-provider"
        initialModel={initialModel ?? undefined}
      />
    )
  }
  const view = render(app(provider))
  return {
    ...view,
    replaceProvider: (next: TestProvider) => view.rerender(app(next)),
    async openPicker() {
      await new Promise((resolve) => setTimeout(resolve, 20))
      view.stdin.write('/model')
      await new Promise((resolve) => setTimeout(resolve, 20))
      view.stdin.write('\r')
      await vi.waitFor(() => expect(view.lastFrame()).toContain('select a model'))
    },
  }
}

describe('ChatApp model loading', () => {
  test('replaces cached models when the provider changes', async () => {
    const next = deferredModels()
    const view = renderModelPicker({
      listModels: async () => [{ id: 'provider-a-model', raw: {} }],
    })
    try {
      await view.openPicker()
      expect(view.lastFrame()).toContain('provider-a-model')
      view.replaceProvider({ listModels: () => next.promise })
      await vi.waitFor(() => expect(view.lastFrame()).not.toContain('provider-a-model'))
      next.resolve([{ id: 'provider-b-model', raw: {} }])
      await vi.waitFor(() => expect(view.lastFrame()).toContain('provider-b-model'))
    } finally {
      view.unmount()
    }
  })

  test('ignores a late model response from a replaced provider', async () => {
    const previous = deferredModels()
    const view = renderModelPicker({ listModels: () => previous.promise })
    try {
      view.replaceProvider({
        listModels: async () => [{ id: 'provider-b-model', raw: {} }],
      })
      await new Promise((resolve) => setTimeout(resolve, 30))
      previous.resolve([{ id: 'provider-a-model', raw: {} }])
      await view.openPicker()
      expect(view.lastFrame()).toContain('provider-b-model')
      expect(view.lastFrame()).not.toContain('provider-a-model')
    } finally {
      previous.resolve([])
      view.unmount()
    }
  })
})

test('ChatApp does not publish models after unmount', async () => {
  const pending = deferredModels()
  const publications: Array<unknown> = []
  const { useState } = await vi.importActual<typeof React>('react')
  const observeState: typeof React.useState = ((initial: unknown) => {
    const [value, setValue] = useState(initial)
    return [
      value,
      (next: unknown) => {
        publications.push(next)
        setValue(next)
      },
    ]
  }) as typeof React.useState
  const spy = vi.mocked(React.useState).mockImplementation(observeState)
  try {
    const view = renderModelPicker({ listModels: () => pending.promise })
    await new Promise((resolve) => setTimeout(resolve, 20))
    view.unmount()
    const count = publications.length
    pending.resolve([{ id: 'late-model', raw: {} }])
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(publications.slice(count)).toEqual([])
  } finally {
    spy.mockRestore()
  }
})

for (const selection of ['picker', 'command']) {
  test(`a pending prompt continues once with the model selected by ${selection}`, async () => {
    agentBuilds.mockClear()
    agentStream.mockImplementation(async function* ({ prompt }) {
      yield { type: 'start', prompt, timestamp: 0 }
      yield { type: 'text-complete', text: 'response', timestamp: 1 }
    })
    const view = renderModelPicker(
      {
        listModels: async () => [{ id: 'chosen-model', raw: {} }],
      },
      null,
    )
    try {
      await new Promise((resolve) => setTimeout(resolve, 20))
      view.stdin.write('hello')
      await new Promise((resolve) => setTimeout(resolve, 20))
      view.stdin.write('\r')
      await vi.waitFor(() => expect(view.lastFrame()).toContain('chosen-model'))
      expect(agentBuilds).not.toHaveBeenCalled()
      if (selection === 'command') {
        view.stdin.write('\x1b')
        await vi.waitFor(() => expect(view.lastFrame()).not.toContain('chosen-model'))
        expect(view.lastFrame()).toContain('hello')
        view.stdin.write('\x7f'.repeat(5))
        view.stdin.write('/model chosen-model')
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      view.stdin.write('\r')
      await vi.waitFor(() => expect(agentBuilds).toHaveBeenCalledOnce())
      expect(agentBuilds.mock.calls[0]?.[0].model).toBe('chosen-model')
      expect(agentStream.mock.calls.at(-1)?.[0].prompt).toBe('hello')
      await vi.waitFor(() => expect(view.lastFrame()).toContain('response'))
      expect(agentBuilds).toHaveBeenCalledOnce()
    } finally {
      view.unmount()
    }
  })
}

test('a terminal turn settles its unresolved approval before the stream closes', async () => {
  const decisions: Array<unknown> = []
  agentBuilds.mockClear()
  agentStream.mockImplementation(async function* ({ prompt, signal }) {
    const toolApproval = agentBuilds.mock.calls.at(-1)?.[0].toolApproval
    if (typeof toolApproval !== 'function' || signal == null) throw new Error('missing approval')
    const toolCall = { id: '1', name: 'test:tool', arguments: '{}', raw: {} }
    yield { type: 'start', prompt, timestamp: 0 }
    const answer = toolApproval({ toolCall, signal, iteration: 1, history: [] })
    yield { type: 'tool-call-pending', toolCall, timestamp: 1 }
    yield { type: 'timeout', timestamp: 2 }
    decisions.push(await answer)
  })
  const view = renderModelPicker({ listModels: async () => [] })
  try {
    await new Promise((resolve) => setTimeout(resolve, 20))
    view.stdin.write('hello')
    await new Promise((resolve) => setTimeout(resolve, 20))
    view.stdin.write('\r')
    await vi.waitFor(() => expect(decisions).toEqual([false]))
    expect(view.lastFrame()).toContain('turn timed out')
  } finally {
    view.unmount()
  }
})

test('unmount aborts a turn waiting for approval and settles its answer', async () => {
  const decisions: Array<unknown> = []
  agentBuilds.mockClear()
  agentStream.mockImplementation(async function* ({ prompt, signal }) {
    const toolApproval = agentBuilds.mock.calls.at(-1)?.[0].toolApproval
    if (typeof toolApproval !== 'function' || signal == null) throw new Error('missing approval')
    const toolCall = { id: '1', name: 'test:tool', arguments: '{}', raw: {} }
    yield { type: 'start', prompt, timestamp: 0 }
    const answer = toolApproval({ toolCall, signal, iteration: 1, history: [] })
    yield { type: 'tool-call-pending', toolCall, timestamp: 1 }
    decisions.push(await answer)
  })
  const view = renderModelPicker({ listModels: async () => [] })
  try {
    await new Promise((resolve) => setTimeout(resolve, 20))
    view.stdin.write('hello')
    await new Promise((resolve) => setTimeout(resolve, 20))
    view.stdin.write('\r')
    await vi.waitFor(() => expect(view.lastFrame()).toContain('test:tool'))
  } finally {
    view.unmount()
  }
  await vi.waitFor(() => expect(decisions).toEqual([false]))
})
