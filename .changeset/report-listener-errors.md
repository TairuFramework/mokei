---
"@mokei/context-client": patch
"@mokei/context-rpc": patch
"@mokei/context-server": patch
"@mokei/flow-client": patch
"@mokei/flow-host": patch
"@mokei/flow-host-node": patch
"@mokei/host": patch
"@mokei/host-node": patch
"@mokei/session": patch
"@mokei/session-node": patch
"mokei": patch
---

Report errors from event listeners. A listener that threw or rejected on a session, context client or context server event could cause an unhandled rejection, which stops a Node.js process by default. The operation that emitted the event now continues.

Sessions, agent sessions, context clients, context servers, context hosts and the flow host now send these errors to the Mokei logger as warnings. `onError` on `ContextClient` and `ContextServer` keeps the errors it received before.

`ContextHost.dispose()` waits until every context is closed and runs the `dispose` option, also when a context fails to close. It logs the failures.
