import { Alert, Button, JsonInput, Stack, Text } from '@mantine/core'
import { useSetState } from '@mantine/hooks'
import type { FlowCheckResult } from '@mokei/flow-client'
import { useRef, useState } from 'react'

import { useFlow } from '../flow/FlowProvider.js'
import { createGenerationGuard } from '../flow/reconcile.js'
import { isRecord } from '../flow/schema-fields.js'

export type JSONInputState = { json: string; jsonError?: string }

type CheckState =
  | { status: 'idle' }
  | { status: 'checking' }
  | { status: 'error'; error: string }
  | { status: 'done'; result: FlowCheckResult }

export function CheckDefinition() {
  const { control, connected, status } = useFlow()
  const [{ json, jsonError }, setInput] = useSetState<JSONInputState>({
    json: '{}',
  })
  const [state, setState] = useState<CheckState>({ status: 'idle' })
  const guard = useRef(createGenerationGuard())
  const checking = state.status === 'checking'
  const error = state.status === 'error' ? state.error : undefined
  const result = state.status === 'done' ? state.result : undefined
  const disabled = !connected || status?.state !== 'ready' || checking

  async function check() {
    if (disabled) return
    let definition: unknown
    try {
      definition = JSON.parse(json)
      if (!isRecord(definition)) throw new Error('Expected object')
    } catch {
      setInput({ jsonError: 'Enter a valid JSON object' })
      return
    }
    setInput({ jsonError: undefined })
    const generation = guard.current.next()
    setState({ status: 'checking' })
    try {
      const result = await control.flows.check(definition)
      if (!guard.current.isCurrent(generation)) return
      setState({ status: 'done', result })
    } catch (error) {
      if (!guard.current.isCurrent(generation)) return
      setState({ status: 'error', error: String(error) })
    }
  }

  const issues =
    result == null ? [] : [...('issues' in result ? result.issues : []), ...result.warnings]

  return (
    <Stack>
      <Text fw={600}>Check a definition</Text>
      <JsonInput
        label="Flow definition JSON"
        value={json}
        onChange={(json) => {
          guard.current.next()
          setInput({ json })
          setState({ status: 'idle' })
        }}
        error={jsonError}
        formatOnBlur
        rows={8}
      />
      <Button disabled={disabled} loading={checking} onClick={() => void check()}>
        Check definition
      </Button>
      {error == null ? null : (
        <Alert color="red" title="Flow check failed">
          {error}
        </Alert>
      )}
      {issues.map((issue, index) => (
        <Alert
          key={`${index}:${issue.code}`}
          color={issue.severity === 'error' ? 'red' : 'yellow'}
          title={`${issue.severity}: ${issue.code}`}>
          {issue.path.join('.')}: {issue.message}
          {issue.hint == null ? null : <Text size="sm">{issue.hint}</Text>}
        </Alert>
      ))}
      {result != null && issues.length === 0 ? <Text>No issues found.</Text> : null}
    </Stack>
  )
}
