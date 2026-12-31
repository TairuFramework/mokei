---
'@mokei/context-client': patch
'@mokei/context-rpc': patch
'@mokei/extension-events-client': patch
'@mokei/extension-skills-client': patch
'@mokei/session': patch
'@mokei/host': patch
'@mokei/host-node': patch
'@mokei/flow-host': patch
---

Functions with four or more positional parameters now take one params object. The packages export the matching params types. These calls change:

Before: `endSpanError(span, errorType, message, capture)`

After: `endSpanError({ span, errorType, message, capture })`

Before: `createExchangeTracer(getBinding).startIncoming(method, params, id, meta)`

After: `createExchangeTracer(getBinding).startIncoming({ method, params, id, meta })`

Before: `requireClientExtension(client, definition, method, options)`

After: `requireClientExtension({ client, definition, method, ...options })`

Before: `listPaged(client, method, key, send, listParams)`

After: `listPaged({ client, method, key, send, listParams })`

Before: `openStream(client, method, params, options)`

After: `openStream({ client, method, params, ...options })`

Before: `rpc._registerStreamExchange(method, params, handlers, options)`

After: `rpc._registerStreamExchange({ method, params, handlers, ...options })`

The other packages use the new calls.
