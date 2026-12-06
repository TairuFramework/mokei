import { MantineProvider } from '@mantine/core'
import type { FlowSummary } from '@mokei/flow-client'
import type * as Router from '@tanstack/react-router'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { StartRunForm } from '../src/components/StartRunForm.js'
import { FlowsPage } from '../src/routes/flows.js'

const state = vi.hoisted(() => ({
  start: vi.fn(),
  check: vi.fn(),
  navigate: vi.fn(),
  flows: [] as Array<FlowSummary>,
  connected: true,
  status: { state: 'ready' },
}))
vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof Router>()),
  useNavigate: () => state.navigate,
}))
vi.mock('../src/flow/useFlows.js', () => ({
  useFlows: () => ({ flows: state.flows, loading: false, error: undefined }),
}))
vi.mock('../src/flow/FlowProvider.js', () => ({
  useFlow: () => ({
    control: { runs: { start: state.start }, flows: { check: state.check } },
    connected: state.connected,
    status: state.status,
  }),
}))
const flow: FlowSummary = {
  id: 'greet',
  name: 'Greeting',
  version: 1,
  outputs: ['message'],
  outcomes: ['success'],
  input: {
    type: 'object',
    properties: { name: { type: 'string', title: 'Name' } },
    required: ['name'],
  },
}
const nested = { ...flow, input: { type: 'object', properties: { nested: { type: 'object' } } } }
function show(selected = flow) {
  const onStarted = vi.fn()
  render(
    <MantineProvider>
      <StartRunForm flow={selected} onStarted={onStarted} />
    </MantineProvider>,
  )
  return onStarted
}
beforeEach(() => {
  state.start.mockReset().mockResolvedValue({ runID: 'run-1' })
  state.check.mockReset()
  state.navigate.mockReset()
  state.flows = [flow]
  state.connected = true
  state.status = { state: 'ready' }
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
  }))
  vi.stubGlobal('visualViewport', { addEventListener() {}, removeEventListener() {} })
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

test('flat input renders fields and starts with typed input and label', async () => {
  const onStarted = show()
  expect(screen.queryByLabelText('JSON input')).toBeNull()
  fireEvent.change(screen.getByLabelText(/Name/), { target: { value: 'Ada' } })
  fireEvent.change(screen.getByLabelText('Label'), { target: { value: 'Morning greeting' } })
  fireEvent.click(screen.getByRole('button', { name: 'Start run' }))
  await waitFor(() => expect(onStarted).toHaveBeenCalledWith('run-1'))
  expect(state.start).toHaveBeenCalledWith({
    flow: 'greet',
    input: { name: 'Ada' },
    label: 'Morning greeting',
  })
})
test.each(['{', '[]', 'null', '42', '"text"'])(
  'non-flat input blocks invalid object JSON: %s',
  (json) => {
    show(nested)
    fireEvent.change(screen.getByLabelText('JSON input'), { target: { value: json } })
    fireEvent.click(screen.getByRole('button', { name: 'Start run' }))
    expect(state.start).not.toHaveBeenCalled()
    expect(screen.getByText('Enter a valid JSON object')).toBeTruthy()
  },
)
test('non-flat input submits an object without a label', async () => {
  const onStarted = show(nested)
  fireEvent.change(screen.getByLabelText('JSON input'), {
    target: { value: '{"nested":{"name":"Ada"}}' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Start run' }))
  await waitFor(() => expect(onStarted).toHaveBeenCalledWith('run-1'))
  expect(state.start).toHaveBeenCalledWith({
    flow: 'greet',
    input: { nested: { name: 'Ada' } },
    label: undefined,
  })
})
test('daemon errors render on the form without navigating', async () => {
  state.start.mockRejectedValue(new Error('Invalid flow input'))
  const onStarted = show(nested)
  fireEvent.click(screen.getByRole('button', { name: 'Start run' }))
  expect(await screen.findByText('Error: Invalid flow input')).toBeTruthy()
  expect(onStarted).not.toHaveBeenCalled()
})
test.each(['disconnected', 'starting'])('blocks start while %s', (reason) => {
  state.connected = reason !== 'disconnected'
  state.status = { state: reason === 'starting' ? 'starting' : 'ready' }
  show(nested)
  expect(screen.getByRole('button', { name: 'Start run' }).closest('fieldset')?.disabled).toBe(true)
  const form = screen.getByRole('button', { name: 'Start run' }).closest('form')
  if (form == null) throw new Error('Missing form')
  fireEvent.submit(form)
  expect(state.start).not.toHaveBeenCalled()
})

function showPage() {
  render(
    <MantineProvider>
      <FlowsPage />
    </MantineProvider>,
  )
}
test('flows table opens the start form and navigates to the returned run', async () => {
  showPage()
  for (const value of ['Greeting', 'greet', '1', 'message', 'success']) {
    expect(screen.getByRole('cell', { name: value })).toBeTruthy()
  }
  expect(screen.getByRole('button', { name: 'Check definition' }).hasAttribute('disabled')).toBe(
    false,
  )
  fireEvent.click(screen.getByRole('button', { name: 'Start run' }))
  fireEvent.change(screen.getByLabelText(/Name/), { target: { value: 'Ada' } })
  fireEvent.click(screen.getAllByRole('button', { name: 'Start run' })[1])
  await waitFor(() =>
    expect(state.navigate).toHaveBeenCalledWith({ to: '/runs/$runID', params: { runID: 'run-1' } }),
  )
})
test('check submits a pasted definition and shows issues and warnings', async () => {
  const definition = { name: 'Greeting', version: 1, input: flow.input, steps: [] }
  state.check.mockResolvedValue({
    issues: [
      {
        path: ['steps', 0],
        severity: 'error',
        code: 'MISSING_TOOL',
        message: 'Tool unavailable',
        hint: 'Connect the tool server',
      },
    ],
    warnings: [
      { path: ['outputs'], severity: 'warning', code: 'NO_OUTPUT', message: 'No output declared' },
    ],
    formatted: '',
  })
  showPage()
  fireEvent.change(screen.getByLabelText('Flow definition JSON'), {
    target: { value: JSON.stringify(definition) },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Check definition' }))
  expect(await screen.findByText(/Tool unavailable/)).toBeTruthy()
  expect(screen.getByText('Connect the tool server')).toBeTruthy()
  expect(screen.getByText(/No output declared/)).toBeTruthy()
  expect(state.check).toHaveBeenCalledWith(definition)
})
test('invalid definition JSON blocks checking', () => {
  showPage()
  fireEvent.change(screen.getByLabelText('Flow definition JSON'), { target: { value: '{' } })
  fireEvent.click(screen.getByRole('button', { name: 'Check definition' }))
  expect(state.check).not.toHaveBeenCalled()
  expect(screen.getByText('Enter a valid JSON object')).toBeTruthy()
})
test('check shows daemon errors', async () => {
  state.check.mockRejectedValue(new Error('Check failed'))
  showPage()
  fireEvent.change(screen.getByLabelText('Flow definition JSON'), {
    target: { value: '{"name":"Greeting"}' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Check definition' }))
  expect(await screen.findByText('Error: Check failed')).toBeTruthy()
})

test.each(['close', 'replace'])('ignores a start completion after %s', async (action) => {
  const user = userEvent.setup()
  const pending = Promise.withResolvers<{ runID: string }>()
  state.start.mockReturnValueOnce(pending.promise)
  state.flows = [flow, { ...nested, id: 'other', name: 'Other' }]
  showPage()
  await user.click(within(screen.getByRole('row', { name: /Greeting/ })).getByRole('button'))
  await user.type(screen.getByLabelText(/Name/), 'Ada')
  await user.click(screen.getAllByRole('button', { name: 'Start run' })[2])
  expect(state.start).toHaveBeenCalledWith({
    flow: 'greet',
    input: { name: 'Ada' },
    label: undefined,
  })
  if (action === 'close') {
    await user.click(screen.getByRole('button', { name: 'Close' }))
  } else {
    await user.click(within(screen.getByRole('row', { name: /Other/ })).getByRole('button'))
    expect(screen.getByRole('heading', { name: 'Start Other' })).toBeTruthy()
  }
  await act(async () => pending.resolve({ runID: 'stale-run' }))
  expect(state.navigate).not.toHaveBeenCalled()
  if (action === 'replace') {
    await user.click(screen.getAllByRole('button', { name: 'Start run' })[2])
    await waitFor(() =>
      expect(state.navigate).toHaveBeenCalledWith({
        to: '/runs/$runID',
        params: { runID: 'run-1' },
      }),
    )
  }
})

const checkOutcomes = [
  {
    name: 'issues',
    result: {
      issues: [
        { path: ['steps'], severity: 'error', code: 'MISSING_TOOL', message: 'Tool unavailable' },
      ],
      warnings: [],
      formatted: '',
    },
    text: /Tool unavailable/,
  },
  {
    name: 'no issues',
    result: { warnings: [], formatted: '' },
    text: /No issues found/,
  },
  { name: 'error', error: new Error('Check failed'), text: /Error: Check failed/ },
]

test.each(checkOutcomes)('editing invalidates a pending check: $name', async (outcome) => {
  const user = userEvent.setup()
  const pending = Promise.withResolvers<unknown>()
  state.check.mockReturnValueOnce(pending.promise)
  showPage()
  const input = screen.getByLabelText('Flow definition JSON')
  await user.clear(input)
  await user.paste('{"name":"A"}')
  await user.click(screen.getByRole('button', { name: 'Check definition' }))
  expect(state.check).toHaveBeenCalledWith({ name: 'A' })
  await user.clear(input)
  await user.paste('{"name":"B"}')
  await act(async () => {
    if ('error' in outcome) pending.reject(outcome.error)
    else pending.resolve(outcome.result)
  })
  expect(screen.queryByText(outcome.text)).toBeNull()
  await user.click(screen.getByRole('button', { name: 'Check definition' }))
  expect(state.check).toHaveBeenLastCalledWith({ name: 'B' })
})

test.each(checkOutcomes)('editing clears a completed check: $name', async (outcome) => {
  const user = userEvent.setup()
  if ('error' in outcome) state.check.mockRejectedValue(outcome.error)
  else state.check.mockResolvedValue(outcome.result)
  showPage()
  await user.click(screen.getByRole('button', { name: 'Check definition' }))
  expect(await screen.findByText(outcome.text)).toBeTruthy()
  await user.clear(screen.getByLabelText('Flow definition JSON'))
  expect(screen.queryByText(outcome.text)).toBeNull()
})
