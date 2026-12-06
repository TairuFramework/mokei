import type { InboxItem } from '@mokei/flow-client'
import { runInk } from '@tejika/cli'
import { ExitOnAbort, InterruptOnCtrlC } from '@tejika/ui'
import { createElement, type ReactElement } from 'react'

import { ApprovalRunner } from './ApprovalPrompt.js'
import { FormRunner } from './SchemaForm.js'
import { parseElicitationForm } from './schema-form.js'

export type { ElicitFormField, ElicitFormFieldKind } from '@mokei/context-protocol'

export { ApprovalPrompt, ApprovalRunner } from './ApprovalPrompt.js'
export { FormRunner, SchemaForm } from './SchemaForm.js'
export {
  type FieldValidation,
  parseElicitationForm,
  UnsupportedSchemaError,
  validateFieldInput,
} from './schema-form.js'

const PROMPT_RENDER_OPTIONS = { exitOnCtrlC: false }

async function runPrompt(element: ReactElement, signal?: AbortSignal): Promise<void> {
  const interruptible = createElement(InterruptOnCtrlC, null, element)
  if (signal == null) {
    await runInk(interruptible, PROMPT_RENDER_OPTIONS)
    return
  }
  signal.throwIfAborted()
  await runInk(createElement(ExitOnAbort, { signal }, interruptible), PROMPT_RENDER_OPTIONS)
  signal.throwIfAborted()
}

export type PromptOptions = { signal?: AbortSignal }

export function canPromptInTerminal(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY)
}

export async function promptForm(
  item: InboxItem & { kind: 'input' },
  options: PromptOptions & { onInvalid?: (issues: Array<string>) => void } = {},
): Promise<Record<string, unknown> | undefined> {
  const fields = parseElicitationForm(item.requestedSchema)
  options.signal?.throwIfAborted()
  if (fields.length === 0) return {}
  let answer: Record<string, unknown> | undefined
  await runPrompt(
    createElement(FormRunner, {
      title: item.message,
      fields,
      onInvalid: options.onInvalid,
      onDone: (values) => {
        answer = values
      },
    }),
    options.signal,
  )
  return answer
}

export async function promptApproval(
  item: InboxItem & { kind: 'approval' },
  options: PromptOptions = {},
): Promise<boolean> {
  let approved = false
  await runPrompt(
    createElement(ApprovalRunner, {
      tools: item.plan.tools,
      onDone: (value) => {
        approved = value
      },
    }),
    options.signal,
  )
  return approved
}
