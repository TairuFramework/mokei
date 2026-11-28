---
"@mokei/context-protocol": patch
"@mokei/context-rpc": patch
"@mokei/context-server": patch
"@mokei/context-client": patch
"@mokei/http-server": patch
"@mokei/extension-events-server": patch
"@mokei/extension-events-client": patch
"@mokei/host": patch
"@mokei/host-node": patch
"mokei": patch
---

Add the Events MCP extension (`io.modelcontextprotocol/events`, `2026-07-28`) as the `@mokei/extension-events-server` and `@mokei/extension-events-client` packages, and the `mokei events list` and `mokei events watch` CLI commands. `@mokei/context-protocol` exports the Events schemas, error codes and the `EVENTS` registry entry, wired into the `2026-07-28` revision. `@mokei/context-server` lets extensions declare uncached methods, streaming methods (with Web Streams backpressure) and `subscriptions/listen` filter keys. `@mokei/http-server` serves streaming extension methods as held exchanges on stateless `2026-07-28` requests. `@mokei/context-client` adds hooks for extension streams and listen filter keys, and `ContextClient.closedSignal`, aborted once the transport closed. `@mokei/context-rpc` exports `toRPCError`, shared by `errorResponse`. `@mokei/extension-events-server` exports `createEventCatalog`, `createMemoryEventStore` and `eventsServerExtension`, serving `events/list`, `events/poll` and `events/stream`; an `EventStore` may implement `purge` so a removed event type's retained events are dropped. `@mokei/extension-events-client` exports `createEventsClient` with `listEvents`, `listAllEvents`, `poll`, `stream`, a resilient `watch` and `onListChanged`. `@mokei/host` `createHostedContext` and `@mokei/host-node` `spawnHostedContext` take an `extensions` option, forwarded to the `ContextClient`. `mokei events list|watch` spawns a stdio server and prints JSON lines.
