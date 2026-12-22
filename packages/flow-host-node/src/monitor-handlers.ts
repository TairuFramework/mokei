import type { ProcedureHandlers } from '@enkaku/server'
import type { MonitorProcedure, Protocol } from '@mokei/host-protocol'
import { HostErrors } from '@mokei/host-protocol'

import type { MonitorConnection, MonitorPresence } from './monitor-presence.js'

export type MonitorHandlers = Pick<ProcedureHandlers<Protocol>, MonitorProcedure>

export function createMonitorHandlers(presence: MonitorPresence): MonitorHandlers {
  return {
    'monitor.attach': async ({ param, signal, writable }) => {
      if (signal.aborted) return
      const attachment = presence.attach(param.url)
      const writer = writable.getWriter()
      let finish = () => {}
      const ended = new Promise<void>((resolve) => {
        finish = resolve
      })
      signal.addEventListener('abort', finish, { once: true })
      void writer.closed.catch(finish)
      try {
        if (signal.aborted) return
        await writer.write({ type: 'attached', attachmentID: attachment.attachmentID })
        await ended
      } finally {
        signal.removeEventListener('abort', finish)
        attachment.detach()
        writer.releaseLock()
      }
    },
    'monitor.presence': async ({ param, signal, readable, writable }) => {
      if (signal.aborted) return
      if (param.attachmentID === undefined) {
        throw HostErrors.create('MONITOR_ATTACHMENT_ID_REQUIRED', {
          message: 'Missing monitor attachment ID',
        })
      }
      const controller = new AbortController()
      const abort = () => controller.abort()
      const writer = writable.getWriter()
      let connection: MonitorConnection
      try {
        connection = presence.connect(param.attachmentID, {
          send: (message) => {
            void writer.write(message).catch(abort)
          },
          close: abort,
        })
      } catch (error) {
        writer.releaseLock()
        throw error
      }
      signal.addEventListener('abort', abort, { once: true })
      void writer.closed.catch(abort)
      try {
        if (signal.aborted) abort()
        await readable.pipeTo(new WritableStream({ write: connection.receive }), {
          signal: controller.signal,
        })
      } catch (error) {
        if (!controller.signal.aborted) throw error
      } finally {
        signal.removeEventListener('abort', abort)
        connection.disconnect()
        writer.releaseLock()
      }
    },
  }
}
