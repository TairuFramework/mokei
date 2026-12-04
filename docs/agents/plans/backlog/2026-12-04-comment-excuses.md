# mokei — hacks surfaced by the comment cleanup

The comment audit surfaced these existing hacks and missing features for follow-up.

Line numbers point to `a5032ffd`, the commit before the comment cleanup.

## integration-tests

- `integration-tests/dts-consumer/check.mjs:2` — The consumer declaration check ignores every TypeScript diagnostic originating in node_modules, hiding incompatible dependencies. — Fix or upgrade the affected declarations and fail the consumer check on all diagnostics.
- `integration-tests/suites/interop-2026-07-28-http.test.ts:60` — A stateless session-header test cannot exercise the only branch that emits the header and provides weak regression coverage. — Replace the redundant tripwire with a test that constructs the stateless response boundary and can fail on a leaked session header.
- `integration-tests/suites/interop-tasks.test.ts:158` — The task interop test casts a filter to bypass SDK SubscriptionFilter lacking taskIds. — Upgrade or fix the SDK task filter contract and pass the filter without an assertion.
- `integration-tests/suites/system-one-decision-flow-server.test.ts:19` — A dummy assertion exists solely to stop an unconfigured integration test file being empty. — Use explicit configuration-based suite skipping while retaining meaningful test registration.
- `integration-tests/suites/unified-traces.test.ts:70` — The tracing test widens the bound notify method to arbitrary event names to bypass its declared notification types. — Supply the correct context protocol types and call the typed cancellation notification API directly.
- `integration-tests/support/chat-driver.ts:73` — The CLI fixture supplies a fabricated API key because its local backend requires no credential but CLI validation does. — Let the CLI configure unauthenticated compatible backends explicitly and remove the invented credential.
- `integration-tests/support/interop/fixture.ts:31` — The SDK resource fixture percent-encodes registration to work around mismatched registration and lookup normalisation. — Fix or upgrade the SDK URI lookup behaviour and register the same raw URI exercised by the client.
- `integration-tests/support/interop/sdk-stdio-server-subscriptions.ts:1` — The SDK subscriptions fixture proxies stdin to hide EOF so SDK transport cleanup cannot discard graceful terminal frames. — Fix or upgrade the SDK EOF teardown ordering and remove the proxy stream.
- `integration-tests/support/interop/sdk-tasks-fixture.ts:24` — Task interop bypasses the SDK codec and manually correlates frames because SDK 2.1.0 cannot dispatch V2 tasks. — Fix or upgrade SDK V2 task dispatch and exercise its normal client surface.
- `integration-tests/support/interop/servers.ts:730` — The subscription fixture constructs a never-serving ContextServer only to obtain an event emitter without declaring its dependency. — Declare the event dependency and construct the subscription event source directly.
- `integration-tests/support/requirements.ts:192` — Model-facing tool-call assertions retry flaky model choices rather than providing deterministic tool-path execution. — Use a controlled tool-calling backend for plumbing assertions and keep probabilistic model checks separate.

## packages/anthropic-provider

- `packages/anthropic-provider/src/provider.ts:276` — Malformed streamed tool JSON is replaced with fabricated empty parsed input in the Anthropic raw tool block. — Represent malformed input explicitly or reject it before replaying provider tool history instead of inventing an object.

## packages/app-node

- `packages/app-node/src/telemetry.ts:55` — Telemetry setup inspects the private OpenTelemetry global registry symbol to detect registered providers. — Use supported registration results or an explicit application-owned provider lifecycle instead of reading private registry state.

## packages/cli

- `packages/cli/src/commands/monitor.tsx:28` — The monitor relies on Ink quit handling and accepts bypassing disposal for non-TTY interrupt signals. — Wire command cancellation and resource disposal for both interactive quit and process signals.
- `packages/cli/test/chat/useSlashCommands.test.tsx:8` — The slash-command test mocks the host-node barrel because its top-level file URL evaluation throws in jsdom. — Move Node-only URL evaluation behind the appropriate runtime boundary or mock a narrow supported adapter.
- `packages/cli/test/daemon-command.test.ts:34` — The daemon command test loads an inline copy of an upstream implementation to substitute process imports. — Provide an explicit daemon process dependency seam and test through the public integration boundary.

## packages/context-protocol

- `packages/context-client/src/mrtr.ts:23`, `packages/context-client/src/mrtr.ts:200`, `packages/context-protocol/src/versions/2026-07-28.ts:664`, `packages/context-server/src/mrtr.ts:118` — The client duplicates the server MRTR method table and assumes specification changes will update both copies together. — Move the shared suspending-method set into context-protocol and consume it from both sides.
- `packages/context-protocol/src/versions/2026-07-28.ts:96` — The revision module duplicates extension declaration validation to avoid an import cycle. — Extract the cycle-free extension validation primitive and reuse it from both modules.
- `packages/context-protocol/test/lib.test.ts:362` — A protocol test accepts any non-empty server-message union when its method extraction fails, hiding missing server request methods. — Walk the schema composition correctly and require the expected server methods unconditionally.

## packages/context-server

- `packages/context-server/src/discover.ts:6` — The discover instructions field has no ServerConfig input, so normal servers cannot populate it. — Expose instructions in ServerConfig and forward it to buildDiscoverResult with a round-trip test.
- `packages/context-server/src/server.ts:1081` — The extension stream lifecycle asserts a closure-mutated variable back into its intended union instead of preserving narrowing. — Move the mutable opened stream into a typed state object or accessor and remove both closure-narrowing assertions.
- `packages/context-server/src/server.ts:1236` — The listen implementation asserts that a subscription hub exists based on a distant dispatch check. — Pass the checked hub into the listen helper so its required parameter carries the invariant.
- `packages/context-server/src/server.ts:1260` — Acknowledged subscription frames cross the aggregate ServerNotification boundary through an unknown assertion. — Represent revision-specific stream notifications in the transport types and verify them before enqueueing.
- `packages/context-server/test/lib.test.ts:2187` — The handler test helper mints an empty requestState placeholder instead of exercising a real encoding. — Have the helper use defaultMintRequestState and assert a valid encoded state in the suspension test.

## packages/decision-flow

- `packages/decision-flow/src/decide-error.ts:51` — Decision-flow duplicates the context-client errorTypeOf implementation to avoid a package dependency. — Move the error classification into an existing shared portable utility package and import it from both consumers.

## packages/extension-events-server

- `packages/extension-events-server/src/catalog.ts:42`, `packages/extension-events-server/src/store.ts:48` — Event catalog removal does not await asynchronous purge, so redefining and emitting can delete new events or retain old ones after purge failure. — Serialise removal, purge and redefinition by event type and propagate or report purge failures before accepting new emissions.
- `packages/extension-events-server/src/extension.ts:73` — Events notifications are asserted into a core ServerNotification union that excludes their methods. — Extend the internal notification boundary with typed extension frames so Events notifications need no assertion.

## packages/extension-skills-server

- `packages/extension-skills-server/src/extension.ts:59` — Skill resource responses assert blob is a string because the catalog file type does not encode text/blob exclusivity. — Represent catalog files as a discriminated union and return the narrowed branch without a blob assertion.

## packages/host

- `packages/host/src/host.ts:392` — Registration state lookup asserts a WeakMap result exists based on another method having populated it. — Return registration and state together or check the lookup explicitly before returning a required state.
- `packages/host/src/local-tools.ts:153` — Converted local server tools silently discard client.log calls through an asserted ServerClient stub. — Provide a typed local client adapter that forwards logs to host observability and explicitly rejects unsupported capabilities.
- `packages/host/test/elicitation-contexts.test.ts:436` — The older-revision elicitation notification is emitted through a widened cast because ContextServer does not expose revision-specific notification typing. — Expose the 2025-11-25 notification type at the server boundary and remove the cast.
- `packages/host/test/local-tools.test.ts:242` — The local-tool aggregate test omits context tools because the fixture does not create an MCP context. — Add a direct-transport MCP fixture and assert mixed local and context tool aggregation.
- `packages/host/test/support/reconnect.ts:102` — The reconnect harness replaces overloaded client methods through loose declarations and a double assertion. — Keep the replacement constructor and methods compatible with the original generic overloads.

## packages/host-node

- `packages/host-node/src/daemon-server.ts:103`, `packages/host/src/host.ts:352` — Daemon event forwarding uses an assertion after iteration loses the correlation between each event type and its payload. — Use a typed generic forwarding helper or explicit handlers that preserve event-name and payload correlation.
- `packages/host-node/src/spawn.ts:31` — Exact child environments depend on overriding every inherited variable with undefined because nano-spawn always merges environments. — Use a spawn API supporting an explicit replacement environment or add that capability upstream and remove the masking adapter.
- `packages/host-node/test/lifecycle.test.ts:117` — The removal-during-setup regression test substitutes a non-speaking process and accepts multiple timing outcomes instead of controlling discovery. — Gate a real fixture response so removal deterministically lands during setup and assert the exact settlement and cleanup.
- `packages/host-node/test/oauth-loopback.test.ts:58` — The loopback leak test asserts Node process into an undocumented _getActiveHandles API to inspect listeners. — Inject the loopback server factory and assert listen and close lifecycle calls through a typed test seam.

## packages/http-client

- `packages/http-client/src/redirect-guard.ts:3`, `packages/http-client/src/redirect-guard.ts:37` — The redirect guard cannot detect custom middleware credentials and may discover native redirect following only after credentials have leaked. — Declare all credential headers and require a fetch implementation that enforces redirect refusal before sending credentials.

## packages/http-server

- `packages/http-server/src/stateless.ts:232` — Stateless exchanges allocate an unused SSE replay buffer because a zero-sized buffer produces invalid ring indices. — Support disabled replay storage explicitly in SSEWriter and use it for stateless exchanges.
- `packages/http-server/src/subscriptions.ts:16` — The subscription exchange duplicates envelope-failure classification because the existing helper is private. — Extract one internal envelope classifier shared by stateless and subscription exchanges.
- `packages/http-server/test/stateless-exchange.test.ts:31` — The stateless-exchange test double bypasses ContextServer typing with a double assertion. — Use a real ContextServer fixture or narrow the exchange dependency to the structural lifecycle contract it needs.

## packages/session

- `packages/session/src/agent-session.ts:576`, `packages/session/src/agent-session.ts:820` — Agent teardown passes undefined as never to an async generator return operation. — Give chat-turn cancellation an explicit typed API or allow cancellation in the generator return contract.
- `packages/session/src/agent-session.ts:885`, `packages/session/src/agent-types.ts:21` — The ask approval strategy has no asynchronous approval bridge and always denies tools. — Implement an approval callback bridge or remove the unsupported ask strategy from the public configuration.
- `packages/session/test/http-context.test.ts:149`, `packages/session/test/http-context.test.ts:193` — HTTP context cleanup tests substitute incomplete clients and registrations with as-never assertions. — Build typed hosted-context fixtures and retain registration identity in the mocked host.
- `packages/session/test/inference-tracing.test.ts:52` — The inference tracing test enables garbage collection dynamically to avoid explicit test-runner configuration. — Run the garbage-collection test in a process configured with exposed GC and remove runtime flag mutation.
- `packages/session/test/lifecycle.test.ts:24` — The lifecycle test casts a promise into StreamChatRequest while deliberately omitting its signal. — Construct a complete abortable request fixture with a real AbortController signal.

## scripts

- `scripts/check-packed-consumer.mjs:149` — The packed-consumer harness patches a missing React peer for @inkjs/ui through packageExtensions. — Fix the peer declaration upstream and remove the consumer-only package extension.
- `scripts/fix-node-pty-permissions.mjs:1` — A postinstall script repairs node-pty executable permissions by mutating installed node_modules files. — Use an upstream release or package patch with correct executable modes and remove the postinstall filesystem repair.

## website

- `website/docusaurus.config.ts:71` — The website retains a template social-card placeholder instead of configured share metadata. — Provide a real social-card asset and configure the website image.
