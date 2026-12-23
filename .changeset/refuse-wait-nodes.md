---
"@mokei/decision-flow": patch
"@mokei/decision-flow-server": patch
"@mokei/flow-host": patch
"@mokei/flow-host-node": patch
---

Require `@sozai/flow-graph` 0.3.2, whose definition schema adds `wait` nodes. The flow server cannot deliver named events, so its flow check refuses `wait` nodes with `wait_not_supported`, including in called flows. Registering a flow that contains or calls one now throws `RegisteredFlowError` instead of failing at run time.

Require `@sozai/schema` 0.1.9, the version flow-graph 0.3.2 uses. With an older copy installed alongside it, flow-graph did not recognise validation errors from the Mokei validators and accepted invalid flow input.
