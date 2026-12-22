import { ToolCallCancelledError, ToolCallTimeoutError } from '@mokei/session'
import { render } from 'ink-testing-library'
import { useEffect } from 'react'
import { expect, test, vi } from 'vitest'

import { useChatEvents } from '../../src/chat/hooks/useChatEvents.js'

test.each([
  [new ToolCallTimeoutError({ toolName: 'echo', timeoutMs: 100 }), 'timeout'],
  [new ToolCallCancelledError({ toolName: 'echo' }), 'cancelled'],
  [new Error('plain'), 'error'],
  [Object.assign(new Error('imitated timeout'), { name: 'ToolCallTimeoutError' }), 'error'],
  [Object.assign(new Error('imitated cancellation'), { name: 'ToolCallCancelledError' }), 'error'],
  [
    new Error('wrapped', { cause: new ToolCallTimeoutError({ toolName: 'echo', timeoutMs: 100 }) }),
    'error',
  ],
] as const)('reports %s as %s', (error, outcome) => {
  const pushEntry = vi.fn()
  function Harness() {
    const { onEvent } = useChatEvents({ pushEntry, getToolCount: () => 1 })
    useEffect(() => {
      onEvent({
        type: 'tool-call-error',
        timestamp: 1,
        toolCall: { id: '1', name: 'echo', arguments: '{}', raw: null },
        error,
      })
    }, [onEvent])
    return null
  }
  const view = render(<Harness />)
  expect(pushEntry).toHaveBeenCalledWith({
    kind: 'tool',
    name: 'echo',
    error: error.message,
    outcome,
  })
  view.unmount()
})
