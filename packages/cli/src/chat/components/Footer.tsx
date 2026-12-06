import { TextInput } from '@inkjs/ui'
import { Box, Text } from 'ink'
import { useMemo, useState } from 'react'

import { matchSlashCommands, SLASH_COMMANDS } from '../slash.js'
import type { TurnStateName } from '../turn-reducer.js'
import { SlashSuggestions } from './SlashSuggestions.js'
import { StatusLine } from './StatusLine.js'

export type FooterProps = {
  model: string
  state: TurnStateName
  contexts: Array<string>
  onSubmit: (value: string) => void
  placeholder?: string
  disabled?: boolean
  defaultValue?: string
}

const COMMAND_SUGGESTIONS = SLASH_COMMANDS.map((c) => `/${c.name}`)

export type FooterInputState = { value: string; submitSeq: number }

export function Footer({
  model,
  state,
  contexts,
  onSubmit,
  placeholder,
  disabled,
  defaultValue,
}: FooterProps) {
  const [{ value, submitSeq }, setInput] = useState<FooterInputState>({
    value: defaultValue ?? '',
    submitSeq: 0,
  })

  const suggestions = useMemo(() => matchSlashCommands(value), [value])

  const handleSubmit = (v: string) => {
    setInput((current) => ({ value: '', submitSeq: current.submitSeq + 1 }))
    onSubmit(v)
  }

  const inputKey = `${submitSeq}-${defaultValue ?? ''}`

  return (
    <Box flexDirection="column" borderStyle="single" borderColor="gray" paddingX={1}>
      <SlashSuggestions items={suggestions} />
      <StatusLine model={model} state={state} contexts={contexts} />
      {disabled ? null : (
        <Box>
          <Text color="cyan">› </Text>
          <TextInput
            key={inputKey}
            defaultValue={defaultValue}
            placeholder={placeholder ?? 'type a message or /help'}
            suggestions={COMMAND_SUGGESTIONS}
            onChange={(value) => setInput((current) => ({ ...current, value }))}
            onSubmit={handleSubmit}
          />
        </Box>
      )}
    </Box>
  )
}
