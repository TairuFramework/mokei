---
"@mokei/host-desktop": patch
---

An answer of `alerter` that is not valid JSON, or that has an unknown type or action, fails the question with a fixed message that does not quote the output. A prompt for an inbox entry rejects, the entry stays pending, and `onUnsupported` gets the reason. A notification counts as not clicked.
