---
name: debug-fix
description: Reproduce a bug, isolate the cause and verify a focused fix.
---

1. Find the failing entry point and the smallest reproducible input. Record expected and actual behavior.
2. Read its callers and the nearest tests. Add a regression case and confirm it fails for the reported reason.
3. Fix the cause without changing unrelated behavior. Re-run the case and the affected suite.
4. Explain the corrected behavior and any remaining limitation. If reproduction is blocked, state what is missing.
