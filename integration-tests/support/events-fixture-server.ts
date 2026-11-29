/**
 * Stdio entry serving the Events fixture. Env: `TICK_MS` (default 50, `0` disables the timer),
 * `SEED_TICKS` (backlog before serving, default 0), `EXIT_AFTER_MS` (simulate a lost server).
 */
import { serveProcess } from '@mokei/context-server-node'

import { createEventsFixture } from './events-fixture.ts'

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
const exitAfterMs = envNumber('EXIT_AFTER_MS')
if (exitAfterMs != null) {
  setTimeout(() => process.exit(0), exitAfterMs)
}
