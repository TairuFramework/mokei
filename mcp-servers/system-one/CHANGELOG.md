# @mokei/mcp-system-one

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
  - @mokei/context-server@0.17.0
  - @mokei/context-server-node@0.17.0

## 0.16.2

## 0.16.1

## 0.16.0

### Patch Changes

- `MOKEI_VERSION` (exported from `@mokei/context-protocol` and `@mokei/context-server`) replaces stale hard-coded versions: the default MCP `clientInfo`, the decision-flow, fetch, sqlite and system-one `serverInfo`, and the `mokei` tracer and meter scopes now report the package version.

- Updated dependencies:
  - @mokei/context-server@0.16.0
  - @mokei/context-server-node@0.16.0
  - @mokei/system-one-client@0.16.0

## 0.15.0

### Minor Changes

- Add JSON-authored, resumable System One decision flows (`@mokei/decision-flow`, `@mokei/decision-flow-server`) as MCP task-backed tools: static checking, retries, tracing, input elicitation, recovery, per-run approval grants, and flow references with `list_flows` and an input `decline` edge. `check_flow` reports `tool_invalid_schema` for uncompilable tool schemas. Breaking: `checkFlow` and `createDecisionFlowServer` return promises, `checkFlow` requires a `registry`, `flowPlan` takes a `lookup` argument.

- The System One MCP server exposes only `predict`; preset tools and `routerQuestions`, `guardQuestions`, `moderationQuestions`, `triageQuestions` are removed. `validateQuestions`, `validateState` and `validateResult` return Standard Schema results instead of throwing; `SystemOneClient.predict` still throws `SystemOneInputError` or `SystemOneResponseError`, and invalid backend answers now throw the latter. HTTP `400` maps to `SystemOneInputError`. Opt-in retries for transient failures. Renames: `SystemOneHTTPClientOptions` → `SystemOneHTTPClientParams`, `CreateSystemOneClientOptions` → `CreateSystemOneClientParams`; `SystemOneConnectionErrorOptions` and `SystemOneRetryableErrorOptions` removed in favour of `*Params`.

### Patch Changes

- Updated dependencies:
  - @mokei/context-server@0.15.0
  - @mokei/context-server-node@0.15.0
  - @mokei/system-one-client@0.15.0
