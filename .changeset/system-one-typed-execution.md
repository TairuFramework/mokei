---
"@mokei/system-one-client": patch
---

`HTTPSystemOneBackend` runs its requests as a typed `Execution`. Without a retry policy, an abort now ends `predict` at once, even if `fetch` ignores the signal, and `predict` rejects with the abort reason itself. Before, a reason other than an `AbortError` arrived as the `cause` of a `SystemOneConnectionError`. A signal that is already aborted sends no request. With a retry policy, aborts behave as before.

When the total retry time runs out during a later attempt, the `RetryExhaustedError` in the `cause` of the error now has the last failed attempt as its own `cause`, instead of the timeout.

Also changed:

- The total retry time uses a monotonic clock, so a change of the system time does not affect it.
- The request is built a moment after `predict` is called, also without a retry policy. Do not change `state` in the meantime.
- If a custom `fetch` throws a `TimeoutInterruption` itself, it is no longer retried or mapped. `predict` rejects with it.
