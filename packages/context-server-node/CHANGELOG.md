# @mokei/context-server-node

## 0.17.1

### Patch Changes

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

- Updated dependencies:
  - @mokei/context-server@0.17.0

## 0.16.2

## 0.16.1

## 0.16.0

### Minor Changes

- Move to enkaku 0.23, kokuin 0.7, `@teikyo/oauth` 0.3 and `@hozon/adapter` 0.3. A host must use the same lines. Kokuin 0.7 signing takes `identity.signToken({ payload })`.

### Patch Changes

- Updated dependencies:
  - @mokei/context-protocol@0.16.0
  - @mokei/context-server@0.16.0

## 0.15.0

### Minor Changes

- Align with the current stack line: `@enkaku/*` 0.22.2, `@kokuin/token` 0.6.2, `@hozon/db` 0.5 (registering a different store definition under a taken name now throws `StoreAlreadyRegisteredError`), `@tejika/*`, `@sozai/*` and `@teikyo/oauth` on their OpenTelemetry v3 releases. Consumers sharing `@enkaku` and `@kokuin` types must upgrade in step. No mokei API changes.

### Patch Changes

- Updated dependencies:
  - @mokei/context-protocol@0.15.0
  - @mokei/context-server@0.15.0
