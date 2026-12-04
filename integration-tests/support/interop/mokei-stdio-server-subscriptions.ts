import { NodeStreamsTransport } from '@enkaku/node-streams'
import type { ClientMessage, ServerMessage } from '@mokei/context-protocol'
import { ContextServer } from '@mokei/context-server'

import { createMokeiSubscriptionConfig } from './mokei-subscriptions-fixture.ts'
import { WATCHED_URI } from './subscriptions-fixture.ts'

let server: ContextServer

const config = createMokeiSubscriptionConfig({
  emit: () => {
    server.events.emit('resourceUpdated', { uri: WATCHED_URI })
    server.events.emit('resourcesListChanged', undefined)
  },
})

const transport = new NodeStreamsTransport<ClientMessage, ServerMessage>({
  streams: { readable: process.stdin, writable: process.stdout },
})

server = new ContextServer({ ...config, transport, subscriptions: true })

process.stdin.on('end', () => {
  void server.dispose()
})
