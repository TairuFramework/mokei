---
"@mokei/context-client": patch
"@mokei/context-rpc": patch
"@mokei/context-server": patch
"@mokei/flow-client": patch
"@mokei/flow-host": patch
"@mokei/flow-host-node": patch
"@mokei/host": patch
"@mokei/host-node": patch
"@mokei/logger": patch
"@mokei/session": patch
"@mokei/session-node": patch
"mokei": patch
---

Report errors from event listeners. A listener that threw or rejected on a session, context client or context server event could cause an unhandled rejection, which stops a Node.js process by default. The operation that emitted the event now continues.

Sessions, agent sessions, context clients, context servers, context hosts and the flow host now report these failures to the Mokei logger as warnings, with the event name and the error name. `onError` on `ContextClient` and `ContextServer` does not receive them.

An asynchronous `onEvent` callback of an agent session or `onError` callback of a context client or server that rejects no longer causes an unhandled rejection. The same applies to the `onError` and `onRetry` callbacks of `SubscriptionDriver` and to `onListChanged` listeners of the Events extension. When a notification handler, an `onRetry` callback or an `onListChanged` listener rejects, `onError` receives the error.

`ContextHost.dispose()` also waits for context removals that started before it.
