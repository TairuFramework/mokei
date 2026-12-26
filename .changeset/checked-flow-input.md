---
"@mokei/decision-flow-server": patch
---

A flow tool that a model calls with blank or `null` arguments goes through the approval step like a call without arguments. Arguments that are not a JSON object are denied. The text result of a tool is used as text when it is nested more than 128 levels deep. A stored flow task whose resume data cannot be read fails with `Flow resume data cannot be read`, and its sibling tasks are cancelled.
