# @mokei/system-one-client

## 0.16.6

### Patch Changes

- The `cause` of request errors is now a plain error with the name, message, status, status text,
  URL and code when available. It no longer holds ky's error with the request and response, so
  `cause instanceof HTTPError` no longer matches.
  An API key that is not a valid header value now gives a fixed error message.

## 0.16.5

### Patch Changes

- `HTTPSystemOneBackend` checks the answer before it returns it. An answer that is not JSON or has another shape rejects with `SystemOneResponseError` and is not sent again. Before, an answer that was not JSON was a `SystemOneConnectionError`, which a retry policy sent again. The error holds nothing from the answer.

## 0.16.4

### Patch Changes

- `HTTPSystemOneBackend` runs its requests as a typed `Execution`. Without a retry policy, an abort now ends `predict` at once, even if `fetch` ignores the signal, and `predict` rejects with the abort reason itself. Before, a reason other than an `AbortError` arrived as the `cause` of a `SystemOneConnectionError`. A signal that is already aborted sends no request. With a retry policy, aborts behave as before.

  When the total retry time runs out during a later attempt, the `RetryExhaustedError` in the `cause` of the error now has the last failed attempt as its own `cause`, instead of the timeout.

  Also changed:

  - The total retry time uses a monotonic clock, so a change of the system time does not affect it.
  - With a retry policy, every attempt sends the request as it was when `predict` was called. Before, each attempt read `state` and `questions` again.
  - If a custom `fetch` throws a `TimeoutInterruption` itself, it is no longer retried or mapped. `predict` rejects with it.

## 0.16.3

### Patch Changes

- Use `@sozai/http-util` for loopback-host checks and `Retry-After` parsing. The OAuth loopback check now accepts the whole `127.0.0.0/8` range and any IPv6 loopback spelling. A `Retry-After` delay must be whole seconds, and an HTTP date must start with a weekday.

## 0.16.2

## 0.16.1

## 0.16.0

## 0.15.0

### Minor Changes

- Align telemetry with the OpenTelemetry GenAI and MCP semantic conventions: `chat`, `invoke_agent` and `execute_tool` spans, MCP and GenAI metrics, OTLP metrics export, `tracing.parentFrom`, opt-in content capture. Breaking: span names (`mcp.<method>` → `<method> [target]`, `flow.run` → `invoke_workflow {flowID}`, `decision.predict` → `predict {model}`) and attributes (`run.id` → `mokei.run.id`, `flow.id` → `mokei.flow.id`, `mcp.transport` → `network.transport`, `system_one.*` → `gen_ai.*` or `mokei.system_one.*`). Stored traces are not migrated.

- Breaking: error classes and positional constructors take a single params object (`new TokenVerificationError({ code, message })`, `ProxyHost({ client })`) with read-only getters and exported `<ClassName>Params` types. `ContextHost` drops `_contexts`, `_localTools`, `_events`, `_dispose`; use `contexts`, `localTools`, `events` and `ContextHostParams.dispose`. `initializeTimeout` → `setupTimeout`. Flow-host drops `TERMINAL_STATES`; use `isTerminalRunState` from flow-client.

- The System One MCP server exposes only `predict`; preset tools and `routerQuestions`, `guardQuestions`, `moderationQuestions`, `triageQuestions` are removed. `validateQuestions`, `validateState` and `validateResult` return Standard Schema results instead of throwing; `SystemOneClient.predict` still throws `SystemOneInputError` or `SystemOneResponseError`, and invalid backend answers now throw the latter. HTTP `400` maps to `SystemOneInputError`. Opt-in retries for transient failures. Renames: `SystemOneHTTPClientOptions` → `SystemOneHTTPClientParams`, `CreateSystemOneClientOptions` → `CreateSystemOneClientParams`; `SystemOneConnectionErrorOptions` and `SystemOneRetryableErrorOptions` removed in favour of `*Params`.

### Patch Changes

- Align with the current stack line: `@enkaku/*` 0.22.2, `@kokuin/token` 0.6.2, `@hozon/db` 0.5 (registering a different store definition under a taken name now throws `StoreAlreadyRegisteredError`), `@tejika/*`, `@sozai/*` and `@teikyo/oauth` on their OpenTelemetry v3 releases. Consumers sharing `@enkaku` and `@kokuin` types must upgrade in step. No mokei API changes.
