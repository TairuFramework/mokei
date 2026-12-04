import { Spinner } from '@inkjs/ui'
import { IconLine } from '@tejika/ui'
import { Box, Text } from 'ink'

import { HANG_WARN_MS } from './ToolCallStatus.js'

export const MAX_REASONING_LINES = 6

export type ReasoningViewProps = {
  reasoning: string
  elapsedMs?: number
  showText?: boolean
}

export function ReasoningView({ reasoning, elapsedMs, showText = true }: ReasoningViewProps) {
  const stuck = elapsedMs != null && elapsedMs >= HANG_WARN_MS
  const seconds = elapsedMs != null ? `${Math.floor(elapsedMs / 1000)}s` : null
  const tail = reasoning.split('\n').slice(-MAX_REASONING_LINES).join('\n')
  return (
    <Box flexDirection="column">
      <Box>
        <Spinner />
        <Text color={stuck ? 'red' : 'magenta'}>
          {' '}
          thinking…
          {seconds != null ? ` (${seconds})` : ''}
          {stuck ? ' — may be stuck — esc to cancel' : ''}
          {showText ? '' : ' (/reasoning to show)'}
        </Text>
      </Box>
      {showText ? (
        <IconLine icon="○" color="magenta" dim>
          {tail}
        </IconLine>
      ) : null}
    </Box>
  )
}
