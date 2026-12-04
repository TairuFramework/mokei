import { StatusMessage } from '@inkjs/ui'
import type { ContextClient } from '@mokei/context-client'
import { isHandshakeRequired, PROTOCOLS, type ProtocolVersion } from '@mokei/context-protocol'
import type { HostedContext } from '@mokei/host'
import { spawnHostedContext } from '@mokei/host-node'
import { renderStatic } from '@tejika/cli'
import { Command } from 'commander'
import { Box, Text } from 'ink'

import { PROTOCOL_OPTION_DESCRIPTION, parseProtocolOption } from '../options.js'

function InspectResult({ title, data }: { title: string; data: string }) {
  return (
    <Box flexDirection="column" paddingX={1}>
      <Text color="green">{title}</Text>
      <Text>{data}</Text>
    </Box>
  )
}

function InspectError({ message }: { message: string }) {
  return <StatusMessage variant="error">{message}</StatusMessage>
}

async function describeContext(client: ContextClient): Promise<{ title: string; data: unknown }> {
  try {
    return { title: 'discovered', data: await client.discover() }
  } catch (cause) {
    let resolved: ProtocolVersion | undefined
    try {
      resolved = client.protocolVersion
    } catch {
      resolved = undefined
    }
    if (resolved != null && isHandshakeRequired(PROTOCOLS[resolved])) {
      return { title: 'initialized', data: await client.initialize() }
    }
    throw cause
  }
}

export function createInspectCommand(): Command {
  const cmd = new Command('inspect')
    .description('Inspect an MCP context server')
    .argument('<command>', 'command to run the MCP server')
    .argument('[args...]', 'arguments for the server command')
    .option('-p, --protocol <version>', PROTOCOL_OPTION_DESCRIPTION, 'auto')
    .passThroughOptions()

  cmd.action(async (command: string, args: Array<string>, opts: { protocol: string }) => {
    let hosted: HostedContext | undefined
    try {
      const protocolVersion = parseProtocolOption(opts.protocol)
      hosted = await spawnHostedContext({ command, args, stderr: 'inherit', protocolVersion })
      const { title, data } = await describeContext(hosted.client)
      renderStatic(<InspectResult title={title} data={JSON.stringify(data, null, 2)} />)
    } catch (err) {
      renderStatic(<InspectError message={(err as Error).message} />)
      process.exitCode = 1
    } finally {
      await hosted?.disposer.dispose()
    }
  })

  return cmd
}
