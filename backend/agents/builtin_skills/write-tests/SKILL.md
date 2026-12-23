---
name: write-tests
description: Add executable unit or integration tests using the project's existing test runner.
---

Locate the runner configuration, fixtures and nearest tests. Identify the public behavior and its failure cases.
Test the happy path, a meaningful boundary and a realistic failure. Isolate external services through existing fixtures.
Run the new cases and confirm they were collected. A skipped or empty suite does not demonstrate correctness.
Keep production code unchanged unless requested.
