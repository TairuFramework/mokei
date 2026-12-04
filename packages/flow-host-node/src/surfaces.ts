import type { InboxItem } from '@mokei/flow-host'

export type PromptOutcome = { action: 'accept' | 'decline' | 'cancel' }
export type SurfaceStatus = 'attended' | 'reachable' | 'unavailable'
export type SurfaceDelivery = {
  close(): void
  closed: Promise<void>
}
export type InboxSurface = {
  name: string
  status(): SurfaceStatus
  isAttended(signal: AbortSignal): Promise<boolean>
  notify(item: InboxItem, options: { signal: AbortSignal }): Promise<SurfaceDelivery | null>
  prompt?(item: InboxItem, options: { signal: AbortSignal }): Promise<SurfaceDelivery | null>
}
