import { getReporter, isSetup } from '@sozai/log'

export const FLOW_REPORT_CATEGORY: ReadonlyArray<string> = ['mokei', 'flow-host', 'capture']

export type FlowReport = (message: string, error: unknown) => void

export function getFlowReporter(packageName: string): FlowReport {
  const report = getReporter([...FLOW_REPORT_CATEGORY], packageName)
  return (message, error) => {
    if (!isSetup()) {
      report(message, error)
      return
    }
    report(`${message.replaceAll('{', '{{').replaceAll('}', '}}')}: {error}`, error)
  }
}
