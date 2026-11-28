/**
 * Stdio entry serving the Events fixture (`events-fixture.ts`) on both revisions. Driven through
 * the environment:
 *
 * - `TICK_MS`: tick interval in ms, default 50; `0` disables the timer.
 * - `SEED_TICKS`: ticks emitted before serving, default 0, so resume tests have a deterministic
 *   backlog.
 * - `LIST_CHANGE_AFTER_MS`: when set, defines the `late` type after that many ms.
 * - `EXIT_AFTER_MS`: when set, the process exits after that many ms, to simulate a lost server.
 */
import { serveProcess } from '@mokei/context-server-node'

import { createEventsFixture, LATE_DEFINITION } from './events-fixture.ts'

function envNumber(name: string): number | undefined {
  const value = process.env[name]
  return value == null || value === '' ? undefined : Number(value)
}

const fixture = createEventsFixture()
const seedTicks = envNumber('SEED_TICKS') ?? 0
for (let i = 0; i < seedTicks; i++) {
  await fixture.tick()
}

serveProcess({ ...fixture.config, subscriptions: true })

const tickMs = envNumber('TICK_MS') ?? 50
if (tickMs > 0) {
  fixture.startTicking(tickMs)
}
const listChangeAfterMs = envNumber('LIST_CHANGE_AFTER_MS')
if (listChangeAfterMs != null) {
  setTimeout(() => fixture.catalog.define(LATE_DEFINITION), listChangeAfterMs)
}
const exitAfterMs = envNumber('EXIT_AFTER_MS')
if (exitAfterMs != null) {
  setTimeout(() => process.exit(0), exitAfterMs)
}
