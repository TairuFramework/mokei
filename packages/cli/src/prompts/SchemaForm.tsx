import { MultiSelect, TextInput } from '@inkjs/ui'
import type { ElicitFormField } from '@mokei/context-protocol'
import { ConfirmCard, SelectCard } from '@tejika/ui'
import { Box, Text, useApp, useInput } from 'ink'
import { useEffect, useEffectEvent, useReducer, useRef } from 'react'

import { validateFieldInput } from './schema-form.js'

export type SchemaFormProps = {
  title?: string
  fields: Array<ElicitFormField>
  onSubmit: (values: Record<string, unknown>) => void
  onCancel: () => void
  onInvalid?: (issues: Array<string>) => void
}

export type SchemaFormState = {
  index: number
  values: Record<string, unknown>
} & ({ status: 'editing'; error: string | null } | { status: 'submitted' | 'cancelled' })

export type SchemaFormAction =
  | { type: 'invalid'; error: string }
  | { type: 'advance'; values: Record<string, unknown>; complete: boolean }
  | { type: 'cancel' }

function schemaFormReducer(state: SchemaFormState, action: SchemaFormAction): SchemaFormState {
  if (state.status !== 'editing') return state
  switch (action.type) {
    case 'invalid':
      return { ...state, error: action.error }
    case 'advance':
      return action.complete
        ? { status: 'submitted', index: state.index, values: action.values }
        : { status: 'editing', index: state.index + 1, values: action.values, error: null }
    case 'cancel':
      return { status: 'cancelled', index: state.index, values: state.values }
  }
}

function ignoreCancel(): void {}

export function SchemaForm({ title, fields, onSubmit, onCancel, onInvalid }: SchemaFormProps) {
  const [state, dispatch] = useReducer(schemaFormReducer, {
    status: 'editing',
    index: 0,
    error: null,
    values: {},
  })
  const { index, values } = state
  const error = state.status === 'editing' ? state.error : null
  const cancelled = useRef(false)

  useInput((_input, key) => {
    if (key.escape && !cancelled.current) {
      cancelled.current = true
      dispatch({ type: 'cancel' })
      onCancel()
    }
  })

  const empty = fields.length === 0
  const submitEmpty = useEffectEvent(() => onSubmit({}))
  useEffect(() => {
    if (empty) submitEmpty()
  }, [empty])

  const field = fields[index]
  if (field == null) return null

  const advance = (value: unknown) => {
    if (cancelled.current) return
    const nextValues = value === undefined ? values : { ...values, [field.name]: value }
    const complete = index + 1 >= fields.length
    dispatch({ type: 'advance', values: nextValues, complete })
    if (complete) {
      cancelled.current = true
      onSubmit(nextValues)
    }
  }

  const submitText = (raw: string) => {
    const result = validateFieldInput(field, raw)
    if (result.error != null) {
      dispatch({ type: 'invalid', error: result.error })
      onInvalid?.([result.error])
      return
    }
    advance(result.skip ? undefined : result.value)
  }

  const label = `${field.title ?? field.name}${field.required ? '' : ' (optional)'}`
  const heading = title == null ? undefined : `${title} [${index + 1}/${fields.length}]`

  let input: React.ReactNode
  if (field.kind === 'boolean') {
    input = (
      <ConfirmCard
        key={field.name}
        message={label}
        onConfirm={() => advance(true)}
        onCancel={() => queueMicrotask(() => advance(false))}
      />
    )
  } else if (field.kind === 'choice') {
    input = (
      <SelectCard
        key={field.name}
        title={label}
        items={field.choices ?? []}
        onSelect={(value) => advance(value)}
        onCancel={ignoreCancel}
      />
    )
  } else if (field.kind === 'multi') {
    input = (
      <Box key={field.name} flexDirection="column">
        <Text>{label}</Text>
        <MultiSelect
          options={field.choices ?? []}
          defaultValue={
            Array.isArray(field.default)
              ? field.default.filter((value): value is string => typeof value === 'string')
              : undefined
          }
          onSubmit={(value) => advance(value)}
        />
      </Box>
    )
  } else {
    input = (
      <Box key={field.name} flexDirection="column" borderStyle="round" borderColor="cyan">
        <Text color="cyan">{label}</Text>
        <Box>
          <Text color="cyan">› </Text>
          <TextInput
            defaultValue={field.default == null ? undefined : String(field.default)}
            onSubmit={submitText}
          />
        </Box>
        <Text dimColor>[enter] {field.required ? 'confirm' : 'confirm / skip'} [esc] cancel</Text>
      </Box>
    )
  }

  return (
    <Box flexDirection="column">
      {heading == null ? null : <Text bold>{heading}</Text>}
      {input}
      {error == null ? null : <Text color="red">{error}</Text>}
    </Box>
  )
}

export type FormRunnerProps = Omit<SchemaFormProps, 'onSubmit' | 'onCancel'> & {
  onDone: (values: Record<string, unknown> | undefined) => void
}

export function FormRunner({ onDone, ...props }: FormRunnerProps) {
  const { exit } = useApp()
  const finish = (values: Record<string, unknown> | undefined) => {
    onDone(values)
    exit()
  }
  return <SchemaForm {...props} onSubmit={finish} onCancel={() => finish(undefined)} />
}
