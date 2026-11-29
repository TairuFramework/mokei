---
"@mokei/context-client": patch
"@mokei/context-server": patch
"@mokei/session": patch
---

Replace hand-kept waiter and listener sets with `@sozai/event` emitters: the context client's task waiter, subscription and per-URI resource listeners, the context server's per-task record listeners, and the agent session's event channel. A throwing listener no longer stops later listeners for the same notification; each error is still reported to `onError` (client) or the caller (server).
