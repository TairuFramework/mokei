---
"@mokei/app-node": patch
"@mokei/context-server": patch
"@mokei/decision-flow-server": patch
"@mokei/flow-client": patch
"@mokei/flow-host": patch
"@mokei/flow-host-node": patch
---

The SQLite run and task stores check each record that they read. `get` and `update` throw `RunRecordUnreadableError` or `TaskRecordUnreadableError` for a record that cannot be read, and the row stays as it is. A list leaves such a record out and logs its ID once.

A flow host starts with such rows and recovers the other runs. The task of a run that cannot be read is held: it does not run, and it resumes at the next start after the run is repaired. Cancelling such a run cancels its task and leaves the row of the run as it is; the returned snapshot has the run ID as its label and an empty plan. A run whose task cannot be read stays as it is, and cancelling it sets it to `cancelled`. Pruning keeps the trace of a run that cannot be read, and a finished run without a task ID while an active task names it or an unreadable task may belong to it.

The task of a run that has finished, or that was asked to cancel, does not run again when a host starts: the host cancels it. Cancelling a task that cannot be read aborts its work. A caller that is not known to own such a task gets `Task not found`. The `cancel_flow` tool returns the cancelled run when its status cannot be read.

New optional members support this: `hold` of the task manager, `holdTask` of `addDecisionFlow`, `listUnreadableIDs` of `TaskStore`, and `listTraceIDs`, `listTaskIDs` and `getIndex` of `RunStore`.

A trace whose indexed attributes cannot be read is listed without attributes. A flow file that is not a JSON object fails with an error that names the file and does not quote it.
