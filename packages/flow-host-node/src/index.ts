export type { FlowConfig } from './config.js'
export { FlowConfigError, loadFlowConfig } from './config.js'
export type {
  DesktopPromptUnavailableErrorParams,
  FlowDesktopAdapter,
  FlowDesktopController,
  InboxPromptInProgressErrorParams,
} from './desktop.js'
export {
  createFlowDesktopController,
  DesktopPromptUnavailableError,
  InboxPromptInProgressError,
} from './desktop.js'
export {
  type FlowDirsResult,
  FlowFileError,
  type FlowFileErrorParams,
  type FlowFileErrorReason,
  loadFlowDirs,
} from './flow-dirs.js'
export { createFlowHandlers, type FlowHandlers } from './handlers.js'
export { createMonitorHandlers, type MonitorHandlers } from './monitor-handlers.js'
export type {
  MonitorAttachment,
  MonitorAttachmentNotFoundErrorParams,
  MonitorConnection,
  MonitorPresence,
  MonitorTab,
  MonitorTabState,
  MonitorURLErrorParams,
} from './monitor-presence.js'
export {
  createMonitorPresence,
  MonitorAttachmentNotFoundError,
  MonitorURLError,
  PRESENCE_REPLY_TIMEOUT_MS,
  parseMonitorURL,
} from './monitor-presence.js'
export { createMonitorSurface } from './monitor-surface.js'
export { createNativeSurface, type NativeSurface } from './native-surface.js'
export { type RetentionHandle, startRetention } from './retention.js'
export type { FlowRunTables } from './run-store.js'
export { FLOW_RUN_STORE, getFlowRunStore, runStoreDefinition } from './run-store.js'
export type {
  FlowResources,
  FlowService,
  FlowServiceParams,
  FlowServiceStatus,
  FlowServiceUnavailableErrorParams,
} from './service.js'
export {
  createFlowService,
  /** @internal Test seam: build the service with injected dependencies. */
  createFlowServiceWithDependencies,
  FLOW_REPORT_CATEGORY,
  FlowServiceUnavailableError,
} from './service.js'
export { flowStoreDefinitions } from './stores.js'
export type { InboxSurface, PromptOutcome, SurfaceDelivery, SurfaceStatus } from './surfaces.js'
export type { FlowTaskTables } from './task-store.js'
export { FLOW_TASK_STORE, getFlowTaskStore, taskStoreDefinition } from './task-store.js'
export type { FlowTraceIndex, FlowTraceStoreParams } from './trace-store.js'
export { createFlowTraceStore } from './trace-store.js'
