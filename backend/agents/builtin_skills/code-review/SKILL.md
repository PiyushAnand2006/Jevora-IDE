---
name: code-review
description: Review a change for concrete bugs, regressions and missing tests.
---

Read the diff, related callers, and tests. Trace each changed branch with a real input, including empty values,
errors and permissions. Report findings in descending severity with a file, location, trigger and impact.
Separate observed failures from hypotheses. If no defects are found, say what was checked and what remains untested.
Leave files unchanged unless the user requested fixes.
