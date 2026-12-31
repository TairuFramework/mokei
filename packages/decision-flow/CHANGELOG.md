# @mokei/decision-flow

## 0.17.1

### Patch Changes

- Give `InvalidDecisionStateError` the code `MK02` and the reason `INVALID_DECISION_STATE`. This replaces the code `invalid_state` on the error. Run records keep `invalid_state`.

- Move to the current Enkaku, Hozon, Kokuin, Sozai, Teikyo and Tejika releases, so that an installation has only one copy of each.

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

- Require `@sozai/flow-graph` 0.3.2, whose definition schema adds `wait` nodes. The flow server cannot deliver named events, so its flow check refuses `wait` nodes with `wait_not_supported`, including in called flows. Registering a flow that contains or calls one now throws `RegisteredFlowError` instead of failing at run time.

  Require `@sozai/schema` 0.1.9, the version flow-graph 0.3.2 uses. With an older copy installed alongside it, flow-graph did not recognise validation errors from the Mokei validators and accepted invalid flow input.

## 0.16.2

## 0.16.1

### Patch Changes

- Adopt upstream fixes: runtime schema validators come from `@sozai/schema`'s `createValidatorCache` (decision flow graphs now share a bounded cache by default), the monitor ends SSE sessions with the enkaku bridge's `dispose()` on daemon reconnect, `serveHTTP` reads the MCP handler with `HTTPServer.use`, and `MOKEI_VERSION` reports 0.16.0. Requires `@enkaku/*` 0.23.2 and `@sozai/http-server` 0.2.2.

## 0.16.0

### Patch Changes

- `MOKEI_VERSION` (exported from `@mokei/context-protocol` and `@mokei/context-server`) replaces stale hard-coded versions: the default MCP `clientInfo`, the decision-flow, fetch, sqlite and system-one `serverInfo`, and the `mokei` tracer and meter scopes now report the package version.

- Updated dependencies:
  - @mokei/context-protocol@0.16.0
  - @mokei/logger@0.16.0
  - @mokei/system-one-client@0.16.0

## 0.15.0

### Minor Changes

- Add JSON-authored, resumable System One decision flows (`@mokei/decision-flow`, `@mokei/decision-flow-server`) as MCP task-backed tools: static checking, retries, tracing, input elicitation, recovery, per-run approval grants, and flow references with `list_flows` and an input `decline` edge. `check_flow` reports `tool_invalid_schema` for uncompilable tool schemas. Breaking: `checkFlow` and `createDecisionFlowServer` return promises, `checkFlow` requires a `registry`, `flowPlan` takes a `lookup` argument.

- Add durable flows. New packages: `@mokei/flow-host` (portable runtime with approval queue, input inbox, recovery), `@mokei/flow-host-node` (SQLite stores, retention), `@mokei/flow-client` (`FlowControl`, flow MCP server), `@mokei/app-node` (`mokei.json`, single `mokei.db`, telemetry), `@mokei/host-desktop` (native dialogs and notifications; `alerter` on macOS, `zenity` on Linux) and `@mokei/host-monitor` (browser run and inbox monitor). The daemon runs one flow service with live events and startup recovery. CLI gains `mokei daemon`, `flows`, `runs` and `inbox`. Unified traces cover flow runs, MCP requests and contexts, with persistence and monitor history.

  Breaking: `serveHostDaemon` takes a typed `EventEmitter<HostEvents>` from `@sozai/event`. `subscriptions` moves from `ServerParams` to `ServerConfig`.

- Align telemetry with the OpenTelemetry GenAI and MCP semantic conventions: `chat`, `invoke_agent` and `execute_tool` spans, MCP and GenAI metrics, OTLP metrics export, `tracing.parentFrom`, opt-in content capture. Breaking: span names (`mcp.<method>` → `<method> [target]`, `flow.run` → `invoke_workflow {flowID}`, `decision.predict` → `predict {model}`) and attributes (`run.id` → `mokei.run.id`, `flow.id` → `mokei.flow.id`, `mcp.transport` → `network.transport`, `system_one.*` → `gen_ai.*` or `mokei.system_one.*`). Stored traces are not migrated.

- Align with the current stack line: `@enkaku/*` 0.22.2, `@kokuin/token` 0.6.2, `@hozon/db` 0.5 (registering a different store definition under a taken name now throws `StoreAlreadyRegisteredError`), `@tejika/*`, `@sozai/*` and `@teikyo/oauth` on their OpenTelemetry v3 releases. Consumers sharing `@enkaku` and `@kokuin` types must upgrade in step. No mokei API changes.

### Patch Changes

- Updated dependencies:
  - @mokei/logger@0.15.0
  - @mokei/system-one-client@0.15.0
