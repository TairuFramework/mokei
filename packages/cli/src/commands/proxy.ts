import { createTransportStream } from '@enkaku/node-streams'
import { HostErrors } from '@mokei/host-protocol'
import { Command } from 'commander'

import { ensureMokeiDaemon } from '../daemon.js'
import { withSocketPath } from '../options.js'

export function createProxyCommand(): Command {
  const cmd = new Command('proxy')
    .description('Proxy an MCP context server on a host')
    .argument('<command>', 'command to run the MCP server')
    .argument('[args...]', 'arguments for the server command')
    .passThroughOptions()

  withSocketPath(cmd)

  cmd.action(
    async (command: string, args: Array<string>, opts: Record<string, string | undefined>) => {
      const client = await ensureMokeiDaemon({ socketPath: opts.socketPath })
      const channel = client.createChannel('spawn', {
        param: { command, args },
      })
      const stdio = await createTransportStream({
        readable: process.stdin,
        writable: process.stdout,
      })
      const input = new AbortController()
      try {
        await Promise.all([
          Promise.resolve(channel).catch((error: unknown) => {
            if (HostErrors.isDirect(error, 'CONTEXT_SPAWN_FAILED')) throw error
          }),
          channel.readable.pipeTo(stdio.writable),
          stdio.readable.pipeTo(channel.writable, { signal: input.signal }),
        ])
      } catch (error) {
        input.abort(error)
        await client.dispose()
        throw error
      }
    },
  )

  return cmd
}
