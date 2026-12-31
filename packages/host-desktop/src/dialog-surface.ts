import type { ElicitResult } from '@mokei/context-protocol'
import { raceSignal } from '@sozai/async'

import type {
  AskBackendName,
  AskRequest,
  AskResult,
  BackendName,
  DesktopBackend,
} from './backends/types.js'
import { askBackendFor, createDetector } from './detect.js'
import type { DesktopElicitOptions } from './elicit-handler.js'
import { type FieldPlan, type FormParams, planForm, withViolation } from './form.js'
import type { DesktopElicitRequest } from './inbox.js'
import { createDesktopNotifier, defaultCreateBackend } from './notification.js'
import { report } from './report.js'
import { createRunner } from './runner.js'

export { defaultCreateBackend } from './notification.js'

const DEFAULT_TIMEOUT_SECONDS = 90
const DEFAULT_MAX_TIMEOUT_SECONDS = 600
const MAX_ATTEMPTS = 3
const PREVIEW_LENGTH = 200
export const URL_MODE_REASON = 'URL mode elicitation is not supported by desktop dialogs'
const DISPOSED_MESSAGE = 'Desktop elicit handler disposed'

const CANCEL: ElicitResult = { action: 'cancel' }
const DECLINE: ElicitResult = { action: 'decline' }

type Step = { ask: AskRequest; backend: AskBackendName; field?: FieldPlan }

type AskOnceParams = {
  step: Step
  ask: AskRequest
  signal: AbortSignal
  deadline: number
  onOpen: (dialog: Promise<AskResult>) => void
}

type RunStepsParams = {
  steps: Array<Step>
  signal: AbortSignal
  deadline: number
  onOpen: (dialog: Promise<AskResult>) => void
}

type Content = NonNullable<ElicitResult['content']>

export function isUrlMode(params: DesktopElicitRequest['params']): boolean {
  return !('requestedSchema' in params) || params.mode === 'url'
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function timeoutSecondsOption(
  name: string,
  value: number | undefined,
  fallback: number,
): number {
  const seconds = value ?? fallback
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) {
    throw new TypeError(`${name} must be a finite number greater than 0, got ${String(seconds)}`)
  }
  return seconds
}

function createDialogQueue() {
  let busy = false
  const waiting: Array<() => void> = []

  function release(): void {
    const next = waiting.shift()
    if (next == null) {
      busy = false
    } else {
      next()
    }
  }

  function releaseOnce(): () => void {
    let released = false
    return () => {
      if (!released) {
        released = true
        release()
      }
    }
  }

  function acquire(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) {
      return Promise.reject(signal.reason)
    }
    if (!busy) {
      busy = true
      return Promise.resolve(releaseOnce())
    }
    return new Promise((resolve, reject) => {
      const grant = () => {
        signal.removeEventListener('abort', onAbort)
        resolve(releaseOnce())
      }
      const onAbort = () => {
        const index = waiting.indexOf(grant)
        if (index !== -1) {
          waiting.splice(index, 1)
        }
        reject(signal.reason)
      }
      waiting.push(grant)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  return { acquire }
}

export function createDialogSurface(options: DesktopElicitOptions) {
  const budgetMs =
    Math.min(
      timeoutSecondsOption('timeoutSeconds', options.timeoutSeconds, DEFAULT_TIMEOUT_SECONDS),
      timeoutSecondsOption(
        'maxTimeoutSeconds',
        options.maxTimeoutSeconds,
        DEFAULT_MAX_TIMEOUT_SECONDS,
      ),
    ) * 1000
  const appName = options.appName ?? 'mokei'
  const describeSource = options.describeSource ?? ((r) => r.key ?? 'A server')
  const ownsRunner = options.runner == null
  const runner = options.runner ?? createRunner()
  const createBackend = options.createBackend ?? defaultCreateBackend(appName)
  const detect = createDetector({
    platform: options.platform ?? process.platform,
    env: options.env ?? process.env,
    forced: options.backends,
  })
  const backends = new Map<BackendName, DesktopBackend>()
  const notifier = createDesktopNotifier({ ...options, runner, createBackend: getBackend })
  const queue = createDialogQueue()
  const disposal = new AbortController()
  let disposing: Promise<void> | undefined

  function getBackend(name: BackendName): DesktopBackend {
    let backend = backends.get(name)
    if (backend == null) {
      backend = createBackend(name, runner)
      backends.set(name, backend)
    }
    return backend
  }

  function planSteps(
    request: DesktopElicitRequest,
  ): { ok: true; steps: Array<Step> } | { ok: false; reason: string } {
    const params = request.params
    if (isUrlMode(params)) {
      return { ok: false, reason: URL_MODE_REASON }
    }
    const source = describeSource(request)
    const plan = planForm(params as FormParams, { appName, source })
    if (!plan.ok) {
      return plan
    }
    const asks: Array<{ ask: AskRequest; field?: FieldPlan }> =
      plan.fields.length === 0
        ? [
            {
              ask: {
                kind: 'confirm',
                title: appName,
                text: [source, params.message]
                  .filter((line) => line != null && line !== '')
                  .join('\n'),
              },
            },
          ]
        : plan.fields.map((field) => ({ ask: field.ask, field }))
    const { availability, selection } = detect()
    const steps: Array<Step> = []
    for (const { ask, field } of asks) {
      const chosen = askBackendFor(ask, selection, availability)
      if (!chosen.ok) {
        return chosen
      }
      steps.push({ ask, backend: chosen.name, field })
    }
    return { ok: true, steps }
  }

  function askOnce({ step, ask, signal, deadline, onOpen }: AskOnceParams): Promise<AskResult> {
    signal.throwIfAborted()
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      return Promise.resolve({ status: 'timeout' })
    }
    const backend = getBackend(step.backend)
    if (backend.ask == null) {
      throw new Error(`${step.backend} cannot show dialogs`)
    }
    const dialog = backend.ask(ask, { timeoutMs: remaining, signal })
    onOpen(dialog)
    return raceSignal(dialog, signal)
  }

  async function runSteps({
    steps,
    signal,
    deadline,
    onOpen,
  }: RunStepsParams): Promise<ElicitResult> {
    const content: Content = {}
    for (const step of steps) {
      let ask = step.ask
      let answered = false
      for (let attempt = 0; attempt < MAX_ATTEMPTS && !answered; attempt++) {
        const result = await askOnce({ step, ask, signal, deadline, onOpen })
        if (result.status === 'declined') {
          return DECLINE
        }
        if (result.status !== 'answered') {
          return CANCEL
        }
        if (step.field == null) {
          return result.value === true ? { action: 'accept', content: {} } : CANCEL
        }
        const converted = step.field.toValue(result.value)
        if (converted.ok) {
          if (converted.value !== undefined) {
            content[step.field.name] = converted.value
          }
          answered = true
        } else {
          ask = withViolation(step.ask, converted.violation)
        }
      }
      if (!answered) {
        return CANCEL
      }
    }
    return { action: 'accept', content }
  }

  async function showDialogs(
    request: DesktopElicitRequest,
    failure: 'result' | 'reject' = 'result',
  ): Promise<ElicitResult> {
    const { signal } = request
    signal.throwIfAborted()
    if (disposal.signal.aborted) {
      throw new Error(DISPOSED_MESSAGE)
    }
    const planned = planSteps(request)
    if (!planned.ok) {
      report(options.onUnsupported, planned.reason)
      if (failure === 'reject') {
        throw new Error(planned.reason)
      }
      return DECLINE
    }

    const deadline = Date.now() + budgetMs
    const budget = new AbortController()
    const timer = setTimeout(() => budget.abort(), budgetMs)
    const stop = AbortSignal.any([signal, budget.signal, disposal.signal])
    try {
      const release = await queue.acquire(stop)
      let lastDialog: Promise<AskResult> | undefined
      try {
        return await runSteps({
          steps: planned.steps,
          signal: stop,
          deadline,
          onOpen: (dialog) => {
            lastDialog = dialog
          },
        })
      } finally {
        if (lastDialog == null) {
          release()
        } else {
          lastDialog.then(release, release)
        }
      }
    } catch (error) {
      if (signal.aborted) {
        throw signal.reason
      }
      if (disposal.signal.aborted) {
        throw new Error(DISPOSED_MESSAGE, { cause: error })
      }
      if (budget.signal.aborted) {
        return CANCEL
      }
      report(options.onUnsupported, messageOf(error))
      if (failure === 'reject') {
        throw error
      }
      return CANCEL
    } finally {
      clearTimeout(timer)
    }
  }

  async function notifyAdded(request: DesktopElicitRequest, source: string): Promise<void> {
    try {
      let message = `${source} needs your input`
      if (options.notificationPromptPreview === true) {
        message += `: ${request.params.message.slice(0, PREVIEW_LENGTH)}`
      }
      await notifier.notify(message)
    } catch (error) {
      if (!disposal.signal.aborted) {
        report(options.onUnsupported, `Input notification failed: ${messageOf(error)}`)
      }
    }
  }

  function dispose(): Promise<void> {
    if (disposing == null) {
      disposal.abort(new Error(DISPOSED_MESSAGE))
      void notifier.dispose()
      disposing = ownsRunner ? runner.dispose() : Promise.resolve()
    }
    return disposing
  }

  return { planSteps, showDialogs, notifyAdded, describeSource, disposal, dispose }
}
