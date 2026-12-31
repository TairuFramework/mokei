# @mokei/app-node

## 0.17.2

### Patch Changes

- Move to the current Enkaku, Hozon, Kokuin, Sozai, Teikyo and Tejika releases, so that an installation has only one copy of each.

## 0.17.1

### Patch Changes

- The SQLite run and task stores check each record that they read. `get` and `update` throw `RunRecordUnreadableError` or `TaskRecordUnreadableError` for a record that cannot be read, and the row stays as it is. A list leaves such a record out and logs its ID once.

  A flow host starts with such rows and recovers the other runs. The task of a run that cannot be read is held: it does not run, and it resumes at the next start after the run is repaired. Cancelling such a run cancels its task and leaves the row of the run as it is; the returned snapshot has the run ID as its label and an empty plan. A run whose task cannot be read stays as it is, and cancelling it sets it to `cancelled`. Pruning keeps the trace of a run that cannot be read, and a finished run without a task ID while an active task names it or an unreadable task may belong to it.

  The task of a run that has finished, or that was asked to cancel, does not run again when a host starts: the host cancels it. Cancelling a task that cannot be read aborts its work. A caller that is not known to own such a task gets `Task not found`. The `cancel_flow` tool returns the cancelled run when its status cannot be read.

  New optional members support this: `hold` of the task manager, `holdTask` of `addDecisionFlow`, `listUnreadableIDs` of `TaskStore`, and `listTraceIDs`, `listTaskIDs` and `getIndex` of `RunStore`.

  A trace whose indexed attributes cannot be read is listed without attributes. A flow file that is not a JSON object fails with an error that names the file and does not quote it.

## 0.17.0

### Minor Changes

- Upgrade the daemon and clients together. Daemon errors carry a category in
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

### Patch Changes

- Updated dependencies:
  - @mokei/context-client@0.17.0
  - @mokei/host-protocol@0.17.0

## 0.16.3

### Patch Changes

- Name types explicitly instead of deriving them with `ReturnType`, `Awaited<ReturnType<...>>` or `Parameters`. Type-only, no runtime change. New exported types: `MokeiDatabase` and `MokeiDatabaseParams` (`@mokei/app-node`, with `MokeiTelemetry` and `MokeiTelemetryParams`), `DecisionFlowServer`, `ToolCallParams` and `ToolApprovalResult` (`@mokei/decision-flow-server`), `StoredTrace` (`@mokei/flow-host`, the `TraceStore.getTrace` result), `FlowDirsResult`, `MonitorAttachment` and `MonitorConnection` (`@mokei/flow-host-node`), and `RequestedSchema` (`@mokei/host-desktop`).

## 0.16.2

## 0.16.1

## 0.16.0

### Minor Changes

- Unified traces follow-ons. Context traces are named by their server: the recorder reads open spans live, so `mokei.server.name` (now also set by the daemon proxy from `initialize` or `server/discover`) reaches trace summaries and open-span snapshots. It is a summary attribute and part of the search text. A new `trace_calls` index records spans that call into another trace (`mokei.context.trace_id`). `traces.get` returns them as `calls` with `callsTruncated`, and the monitor lists them under "Called from". A new `traces.logs` procedure pages a trace's logs newest first, by span, before a time or with a cursor, and the monitor uses it for "Load older logs". A child-only summary delta dropped at the hydration limit is now looked up and counted as lost when its trace is indexed, and one left after hydration fails for good is counted too. **Breaking:** `events` takes a `{ types? }` param, and the daemon subscribes only to those types (`flow-client` asks for its three flow events). Every caller must now send `param` (`{}` for all events), so restart the daemon after upgrading. **Breaking:** `context:message` is removed from the `events` stream and from `@mokei/host-protocol`; MCP traffic is carried by trace spans.

- Move to enkaku 0.23, kokuin 0.7, `@teikyo/oauth` 0.3 and `@hozon/adapter` 0.3. A host must use the same lines. Kokuin 0.7 signing takes `identity.signToken({ payload })`.

### Patch Changes

- Updated dependencies:
  - @mokei/context-client@0.16.0
  - @mokei/host-protocol@0.16.0

## 0.15.0

### Minor Changes

- Add durable flows. New packages: `@mokei/flow-host` (portable runtime with approval queue, input inbox, recovery), `@mokei/flow-host-node` (SQLite stores, retention), `@mokei/flow-client` (`FlowControl`, flow MCP server), `@mokei/app-node` (`mokei.json`, single `mokei.db`, telemetry), `@mokei/host-desktop` (native dialogs and notifications; `alerter` on macOS, `zenity` on Linux) and `@mokei/host-monitor` (browser run and inbox monitor). The daemon runs one flow service with live events and startup recovery. CLI gains `mokei daemon`, `flows`, `runs` and `inbox`. Unified traces cover flow runs, MCP requests and contexts, with persistence and monitor history.

  Breaking: `serveHostDaemon` takes a typed `EventEmitter<HostEvents>` from `@sozai/event`. `subscriptions` moves from `ServerParams` to `ServerConfig`.

- Align telemetry with the OpenTelemetry GenAI and MCP semantic conventions: `chat`, `invoke_agent` and `execute_tool` spans, MCP and GenAI metrics, OTLP metrics export, `tracing.parentFrom`, opt-in content capture. Breaking: span names (`mcp.<method>` → `<method> [target]`, `flow.run` → `invoke_workflow {flowID}`, `decision.predict` → `predict {model}`) and attributes (`run.id` → `mokei.run.id`, `flow.id` → `mokei.flow.id`, `mcp.transport` → `network.transport`, `system_one.*` → `gen_ai.*` or `mokei.system_one.*`). Stored traces are not migrated.

- Align with the current stack line: `@enkaku/*` 0.22.2, `@kokuin/token` 0.6.2, `@hozon/db` 0.5 (registering a different store definition under a taken name now throws `StoreAlreadyRegisteredError`), `@tejika/*`, `@sozai/*` and `@teikyo/oauth` on their OpenTelemetry v3 releases. Consumers sharing `@enkaku` and `@kokuin` types must upgrade in step. No mokei API changes.

### Patch Changes

- Updated dependencies:
  - @mokei/context-client@0.15.0
  - @mokei/host-protocol@0.15.0
