---
"@mokei/host-desktop": patch
---

`notifyBackendFor` now takes a single params object, and the package exports its `NotifyBackendForParams` type.

Before: `notifyBackendFor(request, group, selection, availability)`

After: `notifyBackendFor({ request, group, selection, availability })`
