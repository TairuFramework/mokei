---
'@mokei/context-server': patch
'@mokei/decision-flow': patch
'@mokei/decision-flow-server': patch
'@mokei/flow-client': patch
'@mokei/flow-host': patch
'@mokei/flow-host-node': patch
'@mokei/host-monitor': patch
'@mokei/host-node': patch
'@mokei/host-protocol': patch
'@mokei/session': patch
'mokei': patch
---

Upgrade the daemon and clients together. Daemon errors carry a category in
`code` and the specific reason in `data.reason`. Use `HostErrors` and
`HostErrorReason` from `@mokei/host-protocol` for these errors.

In `@mokei/flow-client`, replace `FLOW_CONTROL_ERROR_CODES` and
`FlowControlErrorCode` with `FLOW_CONTROL_ERROR_REASONS` and
`FlowControlErrorReason`. Pass a reason to `isFlowControlError(error, reason?)`.
`FlowControlError` takes `CodedErrorParams` from `@sozai/error` in place of
the removed `FlowControlErrorParams`. Use `HostErrors.params(reason, options)`
for local errors. Flow tool failures keep their text and now return
`{ code: 'MK05', reason: 'RUN_NOT_FOUND', error }` in `structuredContent`
for a missing run.

In `@mokei/flow-host`, the flow error classes extend `CodedError`. Read their
`code`, `reason` and `data` directly. The package removes `describeFlowHostError`
and `FlowHostErrorDescription`.

`waitForRun` resumes following a run across a daemon restart. The monitor
now explains how to restart a daemon that lacks attachment support.
If a command cannot start, the first use of the client that `ProxyHost.spawn`
returns rejects with `CONTEXT_SPAWN_FAILED`, and `mokei proxy` prints the command without its arguments and exits.

`SessionErrors` and `TaskErrors` identify tool timeouts, cancellations and
inactive tasks locally. Decision flows and CLI chat use typed checks so
unrelated errors with similar names or messages keep their own meaning.
OAuth headers and bodies stay unchanged.
