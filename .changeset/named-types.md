---
"@mokei/app-node": patch
"@mokei/context-client": patch
"@mokei/context-server": patch
"@mokei/decision-flow-server": patch
"@mokei/flow-host": patch
"@mokei/flow-host-node": patch
"@mokei/host-desktop": patch
"@mokei/host-monitor": patch
"@mokei/llama-provider": patch
"@mokei/session": patch
"mokei": patch
---

Name types explicitly instead of deriving them with `ReturnType`, `Awaited<ReturnType<...>>` or `Parameters`. Type-only, no runtime change. New exported types: `MokeiDatabase` and `MokeiDatabaseParams` (`@mokei/app-node`, with `MokeiTelemetry` and `MokeiTelemetryParams`), `DecisionFlowServer`, `ToolCallParams` and `ToolApprovalResult` (`@mokei/decision-flow-server`), `StoredTrace` (`@mokei/flow-host`, the `TraceStore.getTrace` result), `FlowDirsResult`, `MonitorAttachment` and `MonitorConnection` (`@mokei/flow-host-node`), and `RequestedSchema` (`@mokei/host-desktop`).
