---
"@mokei/app-node": patch
"@mokei/context-server": patch
"@mokei/flow-host": patch
"@mokei/flow-host-node": patch
---

The SQLite run and task stores check each record that they read. `get` and `update` throw `RunRecordUnreadableError` or `TaskRecordUnreadableError` for a record that cannot be read, and the row stays as it is. A list leaves such a record out and logs its ID once. A flow host starts with such rows, leaves the run of an unreadable task unchanged, and recovers the other runs. Pruning keeps the trace of a run that cannot be read. `RunStore` has an optional `listTraceIDs` method for this.

A trace whose indexed attributes cannot be read is listed without attributes. A flow file that is not a JSON object fails with an error that names the file and does not quote it.
