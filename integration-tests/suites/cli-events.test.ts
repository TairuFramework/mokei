import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import type { SpawnedCLI } from '@tejika/test'
import { describe, expect, test, vi } from 'vitest'

import { type CLIEnv, runCLI, spawnCLI } from '../support/flow-cli/run-cli.js'

const FIXTURE_SERVER = fileURLToPath(
  new URL('../support/events-fixture-server.ts', import.meta.url),
)

type Line = Record<string, unknown>
type EventLine = { event: { eventId: string; name: string; data: unknown }; cursor: string }

function lines(output: string): Array<Line> {
  return output
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Line)
}

function eventLines(output: string): Array<EventLine> {
  return lines(output) as Array<EventLine>
}

function lastStderrLine(output: string): Line | undefined {
  return lines(output).at(-1)
}

function watch(args: Array<string>, env?: CLIEnv): SpawnedCLI {
  return spawnCLI(['events', 'watch', ...args, 'node', FIXTURE_SERVER], { env })
}

async function waitForEvents(cli: SpawnedCLI, count: number, timeout = 15_000): Promise<void> {
  await vi.waitFor(() => expect(eventLines(cli.stdout()).length).toBeGreaterThanOrEqual(count), {
    timeout,
    interval: 50,
  })
}

/** The pid of the server process the CLI spawned. */
function serverPID(cli: SpawnedCLI): number {
  const output = execFileSync('pgrep', ['-P', String(cli.child.pid)], { encoding: 'utf8' })
  const pids = output.split('\n').filter((line) => line.trim() !== '')
  expect(pids).toHaveLength(1)
  return Number(pids[0])
}

async function interrupt(cli: SpawnedCLI) {
  cli.child.kill('SIGINT')
  return await cli.done
}

describe('CLI events list', () => {
  test('list prints one JSON line per event type', async () => {
    const { stdout, stderr, code } = await runCLI(['events', 'list', 'node', FIXTURE_SERVER])
    expect(stderr).toBe('')
    expect(code).toBe(0)
    const types = lines(stdout)
    expect(types.map((type) => type.name)).toEqual(['tick', 'poll-only'])
    expect(types[0]).toMatchObject({ delivery: ['push', 'poll'] })
    expect(types[1]).toMatchObject({ delivery: ['poll'] })
  }, 30_000)

  test('--protocol 2025-11-25 exits 1 with an Events-unsupported message', async () => {
    const { stdout, stderr, code } = await runCLI([
      'events',
      'list',
      '--protocol',
      '2025-11-25',
      'node',
      FIXTURE_SERVER,
    ])
    expect(code).toBe(1)
    expect(stdout).toBe('')
    expect(stderr).toMatch(/2025-11-25/)
    expect(stderr).toMatch(/does not support the Events extension/)
  }, 30_000)
})

describe('CLI events watch', () => {
  test('watch stream mode prints events then exits 0 on SIGINT with last cursor on stderr', async () => {
    const cli = watch(['tick'])
    await waitForEvents(cli, 3)
    const { stdout, stderr, code } = await interrupt(cli)
    expect(code).toBe(0)
    const events = eventLines(stdout)
    for (const line of events) {
      expect(line.event.name).toBe('tick')
      expect(typeof line.cursor).toBe('string')
    }
    const ids = events.map((line) => Number(line.event.eventId.slice('tick-'.length)))
    expect(ids).toEqual([...ids].sort((a, b) => a - b))
    expect(lastStderrLine(stderr)).toEqual({ cursor: events.at(-1)?.cursor })
  }, 30_000)

  test('watch exits 0 when a Ctrl-C reaches the server before the CLI', async () => {
    // Ctrl-C hits the whole process group; worst case for the CLI is seeing the server exit first.
    const cli = watch(['tick'])
    await waitForEvents(cli, 2)
    process.kill(serverPID(cli), 'SIGINT')
    await new Promise((resolve) => setTimeout(resolve, 200))
    if (cli.child.exitCode == null && cli.child.signalCode == null) cli.child.kill('SIGINT')
    const { stdout, stderr, code } = await cli.done
    expect(code).toBe(0)
    const events = eventLines(stdout)
    expect(lines(stderr)).toEqual([{ cursor: events.at(-1)?.cursor }])
  }, 30_000)

  test('watch --mode poll on poll-only prints events', async () => {
    const cli = watch(['--mode', 'poll', 'poll-only'])
    await waitForEvents(cli, 1)
    const { stdout, stderr, code } = await interrupt(cli)
    expect(code).toBe(0)
    const events = eventLines(stdout)
    expect(events.length).toBeGreaterThan(0)
    for (const line of events) expect(line.event.name).toBe('poll-only')
    expect(lastStderrLine(stderr)).toEqual({ cursor: events.at(-1)?.cursor })
  }, 30_000)

  test('watch --cursor resumes without repeating earlier events', async () => {
    // Same seeded backlog and no timer: a cursor from run one is valid in run two's fixture.
    const env = { SEED_TICKS: '5', TICK_MS: '0' }
    // An unknown cursor replays the whole backlog, after a gap.
    const first = watch(['--cursor', 'unknown', 'tick'], env)
    await waitForEvents(first, 5)
    const firstResult = await interrupt(first)
    expect(firstResult.code).toBe(0)
    const backlog = eventLines(firstResult.stdout)
    expect(backlog.map((line) => line.event.eventId)).toEqual([
      'tick-1',
      'tick-2',
      'tick-3',
      'tick-4',
      'tick-5',
    ])
    expect(lines(firstResult.stderr)[0]).toMatchObject({ gap: true })

    const resumeFrom = backlog[1]?.cursor as string
    const second = watch(['--cursor', resumeFrom, 'tick'], env)
    await waitForEvents(second, 3)
    const secondResult = await interrupt(second)
    expect(secondResult.code).toBe(0)
    const resumed = eventLines(secondResult.stdout)
    expect(resumed.map((line) => line.event.eventId)).toEqual(['tick-3', 'tick-4', 'tick-5'])
    expect(lines(secondResult.stderr)).toEqual([{ cursor: resumed.at(-1)?.cursor }])
  }, 45_000)

  test('watch piped to a closed stdout exits 0 without a stack trace', async () => {
    const cli = watch(['tick'])
    await waitForEvents(cli, 1)
    // Next CLI write fails with EPIPE.
    cli.child.stdout?.destroy()
    const { stderr, code } = await cli.done
    expect(code).toBe(0)
    expect(stderr).not.toMatch(/^\s+at /m)
    expect(stderr).not.toMatch(/EPIPE/)
    expect(lastStderrLine(stderr)).toMatchObject({ cursor: expect.any(String) })
  }, 30_000)

  test('watch exits 1 when the server process exits', async () => {
    const cli = watch(['tick'], { EXIT_AFTER_MS: '1000' })
    const { stdout, stderr, code } = await cli.done
    expect(code).toBe(1)
    const events = eventLines(stdout)
    expect(events.length).toBeGreaterThan(0)
    const errors = lines(stderr)
    expect(errors.at(-2)).toMatchObject({ error: { message: expect.stringMatching(/exited/) } })
    expect(errors.at(-1)).toEqual({ cursor: events.at(-1)?.cursor })
  }, 30_000)

  test('watch --protocol 2025-11-25 exits 1 with an Events-unsupported message', async () => {
    const { stdout, stderr, code } = await runCLI([
      'events',
      'watch',
      '--protocol',
      '2025-11-25',
      'tick',
      'node',
      FIXTURE_SERVER,
    ])
    expect(code).toBe(1)
    expect(stdout).toBe('')
    expect(lines(stderr)).toEqual([
      {
        error: { message: expect.stringMatching(/does not support the Events extension/) },
        fatal: true,
      },
      { cursor: null },
    ])
  }, 30_000)

  test('watch rejects a blank --max-age before spawning', async () => {
    const { stdout, stderr, code } = await runCLI([
      'events',
      'watch',
      '--max-age',
      ' ',
      'tick',
      'node',
      FIXTURE_SERVER,
    ])
    expect(code).toBe(1)
    expect(stdout).toBe('')
    expect(stderr).toMatch(/--max-age must be a non-negative integer/)
  }, 30_000)

  test('watch rejects --max-attempts outside 1 to 100 before spawning', async () => {
    const { stdout, stderr, code } = await runCLI([
      'events',
      'watch',
      '--max-attempts',
      '0',
      'tick',
      'node',
      FIXTURE_SERVER,
    ])
    expect(code).toBe(1)
    expect(stdout).toBe('')
    expect(stderr).toMatch(/--max-attempts must be an integer from 1 to 100/)
  }, 30_000)

  test('watch rejects --args that is not a JSON object before spawning', async () => {
    const { stdout, stderr, code } = await runCLI([
      'events',
      'watch',
      '--args',
      '[1]',
      'tick',
      'node',
      FIXTURE_SERVER,
    ])
    expect(code).toBe(1)
    expect(stdout).toBe('')
    expect(stderr).toMatch(/--args must be a JSON object/)
  }, 30_000)
})
