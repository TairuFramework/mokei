---
"@mokei/app-node": patch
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

Sessions, agent sessions, context clients, context servers, context hosts and the flow host now send these errors to the Mokei logger as warnings. `onError` on `ContextClient` and `ContextServer` does not receive them.

An asynchronous `onEvent` callback of an agent session or `onError` callback of a context client or server that rejects no longer causes an unhandled rejection. When a notification handler rejects, `onError` receives the error.

Logged errors follow the payload capture setting in recorded trace logs, in the daily log file and in the console error output of `setupMokeiTelemetry()`. `setupMokeiTelemetry()` and `LocalTraceRecorder` accept this setting as `payloads`. When capture is off, which is the default for this parameter, only the name of the error is kept.
