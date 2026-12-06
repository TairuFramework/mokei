import { MantineProvider } from '@mantine/core'
import type { StoredSpan } from '@mokei/host-protocol'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { TraceWaterfall } from '../src/components/TraceWaterfall.js'
import { span } from './fixtures.js'

beforeEach(() => {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
  }))
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
})

afterEach(() => vi.unstubAllGlobals())

test('renders nested span names and selecting a span filters logs and shows its detail', () => {
  const onSelectSpan = vi.fn()
  render(
    <MantineProvider>
      <TraceWaterfall
        now={100}
        onOpenContext={() => {}}
        spans={[span('parent'), span('child', 'parent')]}
        onSelectSpan={onSelectSpan}
      />
    </MantineProvider>,
  )
  expect(screen.getByText('parent')).toBeTruthy()
  fireEvent.click(screen.getByText('child'))
  expect(onSelectSpan).toHaveBeenLastCalledWith('child')
  expect(screen.getByText('tool')).toBeTruthy()
  expect(screen.getByText('search')).toBeTruthy()
  expect(screen.getByText('found')).toBeTruthy()
  expect(within(screen.getByRole('tree', { name: 'JSON' })).getByText('count:')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Clear span selection' }))
  expect(onSelectSpan).toHaveBeenLastCalledWith(undefined)
})

test('changing selected spans resets payload expansion', () => {
  const view = (selectedSpanID: string) => (
    <MantineProvider>
      <TraceWaterfall
        spans={['first', 'second'].map((id) => ({
          ...span(id),
          attributes: { payload: { result: { count: 2 } } },
          events: [],
        }))}
        now={100}
        selectedSpanID={selectedSpanID}
        onSelectSpan={() => {}}
        onOpenContext={() => {}}
      />
    </MantineProvider>
  )
  const rendered = render(view('first'))
  expect(screen.getByText('count:')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Collapse all' }))
  expect(screen.queryByText('count:')).toBeNull()
  rendered.rerender(view('second'))
  expect(screen.getByText('count:')).toBeTruthy()
})

test('expands newly polled nested spans after an empty trace while preserving user choices', () => {
  const view = (spans: Array<StoredSpan>) => (
    <MantineProvider>
      <TraceWaterfall now={100} onOpenContext={() => {}} spans={spans} onSelectSpan={() => {}} />
    </MantineProvider>
  )
  const rendered = render(view([]))
  rendered.rerender(view([span('parent'), span('child', 'parent')]))
  expect(screen.getByRole('button', { name: 'child' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Collapse parent' }))
  rendered.rerender(
    view([
      span('parent'),
      span('child', 'parent'),
      span('new-parent'),
      span('new-child', 'new-parent'),
    ]),
  )
  expect(screen.queryByRole('button', { name: 'child' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Expand parent' })).toBeTruthy()
  expect(screen.getByRole('button', { name: 'new-child' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Expand parent' }))
  rendered.rerender(
    view([
      span('parent'),
      span('child', 'parent'),
      span('grandchild', 'child'),
      span('new-parent'),
      span('new-child', 'new-parent'),
    ]),
  )
  expect(screen.getByRole('button', { name: 'child' })).toBeTruthy()
  expect(screen.getByRole('button', { name: 'grandchild' })).toBeTruthy()
})

test('open bars grow when the supplied one second tick advances', () => {
  const { endTime, status, events, ...open } = span('open')
  const spans = [open, { ...span('later'), startTime: 1050, endTime: 1075 }]
  const view = (now: number) => (
    <MantineProvider>
      <TraceWaterfall spans={spans} now={now} onSelectSpan={() => {}} onOpenContext={() => {}} />
    </MantineProvider>
  )
  const rendered = render(view(100))
  const bar = rendered.container.querySelector('[data-open="true"]') as HTMLElement
  expect(bar).toBeTruthy()
  const width = Number.parseFloat(bar.style.width)
  rendered.rerender(view(1100))
  expect(Number.parseFloat(bar.style.width)).toBeGreaterThan(width)
  fireEvent.click(screen.getByRole('button', { name: 'open' }))
  expect(screen.getByText('unset')).toBeTruthy()
})

test('context link opens its trace without selecting the row', () => {
  const onOpenContext = vi.fn()
  const onSelectSpan = vi.fn()
  render(
    <MantineProvider>
      <TraceWaterfall
        spans={[
          {
            ...span('request'),
            attributes: { 'mokei.kind': 'mcp', 'mokei.context.trace_id': 'context-trace' },
            links: [{ traceID: 'context-trace', spanID: 'context-span' }],
          },
        ]}
        now={100}
        onSelectSpan={onSelectSpan}
        onOpenContext={onOpenContext}
      />
    </MantineProvider>,
  )
  fireEvent.click(screen.getByRole('button', { name: 'context ↗' }))
  expect(onOpenContext).toHaveBeenCalledWith('context-trace')
  expect(onSelectSpan).not.toHaveBeenCalled()
})

test('external span selection updates the inspector', () => {
  const view = (selectedSpanID: string) => (
    <MantineProvider>
      <TraceWaterfall
        spans={[span('first'), span('second')]}
        now={100}
        selectedSpanID={selectedSpanID}
        onSelectSpan={() => {}}
        onOpenContext={() => {}}
      />
    </MantineProvider>
  )
  const rendered = render(view('first'))
  expect(screen.getAllByText('first')).toHaveLength(3)
  rendered.rerender(view('second'))
  expect(screen.getAllByText('second')).toHaveLength(3)
})

test('placeholder inspection does not filter logs and external selection preserves collapsed branches', () => {
  const onSelectSpan = vi.fn()
  const spans = [span('child', 'missing'), span('parent'), span('nested', 'parent')]
  const view = (selectedSpanID?: string) => (
    <MantineProvider>
      <TraceWaterfall
        spans={spans}
        now={100}
        selectedSpanID={selectedSpanID}
        onSelectSpan={onSelectSpan}
        onOpenContext={() => {}}
      />
    </MantineProvider>
  )
  const rendered = render(view())
  fireEvent.click(screen.getByRole('button', { name: 'Missing span: missing' }))
  expect(onSelectSpan).toHaveBeenLastCalledWith(undefined)
  expect(screen.getByText('missing')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Collapse parent' }))
  rendered.rerender(view('child'))
  expect(screen.getAllByText('child')).toHaveLength(3)
  expect(screen.getByRole('button', { name: 'Expand parent' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'nested' })).toBeNull()
})
