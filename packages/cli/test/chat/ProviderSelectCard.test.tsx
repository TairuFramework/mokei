import { render } from 'ink-testing-library'
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { ProviderSelectCard } from '../../src/chat/components/ProviderSelectCard.js'

describe('ProviderSelectCard', () => {
  test('renders all provider options', () => {
    const { lastFrame } = render(<ProviderSelectCard onSelect={() => {}} onCancel={() => {}} />)
    const frame = lastFrame() ?? ''
    expect(frame).toContain('ollama')
    expect(frame).toContain('openai')
    expect(frame).toContain('anthropic')
    expect(frame).toContain('llama')
    expect(frame).toContain('select a provider')
  })

  test('selecting a provider calls onSelect', () => {
    const onSelect = vi.fn()
    const { stdin } = render(<ProviderSelectCard onSelect={onSelect} onCancel={() => {}} />)
    act(() => {
      stdin.write('\r')
    })
    expect(onSelect).toHaveBeenCalledWith('ollama')
  })

  describe('esc calls onCancel', () => {
    beforeEach(() => {
      vi.useFakeTimers()
    })
    afterEach(() => {
      vi.useRealTimers()
    })

    test('esc calls onCancel', () => {
      const onCancel = vi.fn()
      const { stdin } = render(<ProviderSelectCard onSelect={() => {}} onCancel={onCancel} />)
      stdin.write('\x1b')
      vi.runAllTimers()
      expect(onCancel).toHaveBeenCalledOnce()
    })
  })
})
