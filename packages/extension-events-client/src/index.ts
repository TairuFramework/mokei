/**
 * Mokei Events MCP extension client support.
 *
 * ## Installation
 *
 * ```sh
 * npm install @mokei/extension-events-client
 * ```
 *
 * @module extension-events-client
 */

export { createEventsClient, type EventsClient } from './client.js'
export type { EventStreamFrame } from './frames.js'
export {
  EventsWatchError,
  type EventsWatchErrorParams,
  type WatchItem,
  type WatchMode,
  type WatchParams,
} from './watch.js'
