import { PassThrough } from 'node:stream'
import { StdioServerTransport, serveStdio } from '@modelcontextprotocol/server/stdio'

import { createSDKSubscriptionServer } from './subscriptions-fixture.ts'

const input = new PassThrough()
process.stdin.pipe(input, { end: false })

const handle = serveStdio(() => createSDKSubscriptionServer(), {
  legacy: 'reject',
  transport: new StdioServerTransport(input, process.stdout),
})

process.stdin.on('end', () => {
  void handle.close()
})
