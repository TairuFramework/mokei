import { Alert, Anchor, Button, Group, Stack, Text, Title } from '@mantine/core'
import { TERMINAL_RUN_STATES } from '@mokei/flow-client'
import type { OpenSpan, StoredSpan, TraceSummary } from '@mokei/host-protocol'
import { Link } from '@tanstack/react-router'
import { useReducer } from 'react'

import { useFlow } from '../flow/FlowProvider.js'
import { useInbox } from '../flow/useInbox.js'
import { useRun } from '../flow/useRun.js'
import { traceDisplayTitle } from '../traces/trace-summary.js'
import { RunStateBadge } from './RunStateBadge.js'

export type CancelState =
  | { status: 'idle' }
  | { status: 'cancelling' }
  | { status: 'error'; error: unknown }

export type CancelAction =
  | { type: 'cancel' }
  | { type: 'clear' }
  | { type: 'failed'; error: unknown }
  | { type: 'finished' }

function cancelReducer(state: CancelState, action: CancelAction): CancelState {
  switch (action.type) {
    case 'cancel':
      return { status: 'cancelling' }
    case 'clear':
      return state.status === 'cancelling' ? state : { status: 'idle' }
    case 'failed':
      return { status: 'error', error: action.error }
    case 'finished':
      return state.status === 'cancelling' ? { status: 'idle' } : state
  }
}

function FlowHeader({ runID, summary }: { runID: string; summary: TraceSummary }) {
  const { run, error, refresh } = useRun(runID)
  const { items, error: inboxError } = useInbox({ runID })
  const { control, connected, status } = useFlow()
  const [action, dispatch] = useReducer(cancelReducer, { status: 'idle' })
  const cancelling = action.status === 'cancelling'
  const actionError = action.status === 'error' ? action.error : undefined
  async function cancel() {
    dispatch({ type: 'cancel' })
    try {
      await control.runs.cancel(runID)
      refresh()
    } catch (error) {
      dispatch({ type: 'failed', error })
    } finally {
      dispatch({ type: 'finished' })
    }
  }
  return (
    <Stack>
      <Group>
        <Text>Run ID: {runID}</Text>
        <Text>
          Flow ID: <span>{run?.flowID ?? String(summary.attributes['mokei.flow.id'] ?? '—')}</span>
        </Text>
        {run == null ? null : <RunStateBadge state={run.state} />}
        <Button
          color="red"
          loading={cancelling}
          disabled={
            !connected ||
            status?.state !== 'ready' ||
            run == null ||
            TERMINAL_RUN_STATES.includes(run.state)
          }
          onClick={() => void cancel()}>
          Cancel
        </Button>
      </Group>
      {error == null && actionError == null ? null : (
        <Alert color="red" title="Run request failed">
          {String(actionError ?? error)}
          <Button
            onClick={() => {
              dispatch({ type: 'clear' })
              refresh()
            }}>
            Retry
          </Button>
        </Alert>
      )}
      {inboxError == null ? null : (
        <Alert color="red" title="Inbox request failed">
          {String(inboxError)}
        </Alert>
      )}
      {items.map((item) => (
        <Anchor
          key={item.id}
          renderRoot={(props) => (
            <Link {...props} to="/inbox/$itemID" params={{ itemID: item.id }} />
          )}>
          Pending inbox item
        </Anchor>
      ))}
    </Stack>
  )
}

function transportLabel(attributes: Record<string, unknown>): string {
  const context = attributes['mokei.context.transport']
  if (context === 'direct') return 'in-process'
  if (context === 'stdio' || context === 'http') return context
  const transport = attributes['network.transport']
  if (transport === 'pipe') return 'stdio'
  if (transport === 'tcp') {
    return attributes['network.protocol.name'] === 'http' ? 'http' : 'tcp'
  }
  return 'Unknown transport'
}

export function TraceHeader({
  summary,
  rootSpan,
  now,
}: {
  summary: TraceSummary
  rootSpan?: StoredSpan | OpenSpan
  now: number
}) {
  const attributes = rootSpan?.attributes ?? {}
  const runID = summary.attributes['mokei.run.id']
  const title = traceDisplayTitle(summary)
  return (
    <Stack>
      <Title order={2}>{title}</Title>
      {title === summary.name ? null : (
        <Text size="sm" c="dimmed">
          {summary.name}
        </Text>
      )}
      {summary.kind === 'flow' ? (
        typeof runID === 'string' ? (
          <FlowHeader key={runID} runID={runID} summary={summary} />
        ) : (
          <Text>Run unavailable.</Text>
        )
      ) : (
        <Group>
          <Text>
            {String(
              attributes['mokei.server.name'] ?? attributes['process.command'] ?? summary.name,
            )}
          </Text>
          <Text>{transportLabel(attributes)}</Text>
          <Text>
            Uptime:{' '}
            {Math.max(
              0,
              (summary.active ? now : (summary.endTime ?? now)) - summary.startTime,
            ).toFixed(0)}{' '}
            ms
          </Text>
        </Group>
      )}
    </Stack>
  )
}
