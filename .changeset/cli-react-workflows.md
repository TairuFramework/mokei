---
"mokei": patch
---

Chat and prompt UI state moves to named reducers. A pending prompt continues directly from model selection, pending tool approvals settle when the turn ends or aborts, a failed chat build sets the exit code, and an empty prompt form completes without rendering.
