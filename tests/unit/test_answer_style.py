"""Regression checks for summaries assembled from independent tool evidence."""

import pytest

from backend.decision.schemas import Evidence, EvidenceFactory, TestResultPayload
from backend.orchestrator.nodes.finalize import _build_output


@pytest.mark.parametrize(("fields", "expected"), [
    ({"passed": 1}, "1 test passed."),
    ({"passed": 6}, "6 tests passed."),
    ({"passed": 2, "skipped": 3}, "Tests: 2 passed, 3 skipped."),
    ({"skipped": 2}, "Tests: 0 passed, 2 skipped."),
    ({"exit_code": None, "timed_out": True}, "The test run timed out."),
    ({"exit_code": 1, "failed": 1}, "The test command exited with code 1. Tests: 0 passed, 1 failed."),
    ({}, "The test command reported no results."),
])
def test_answer_reports_actual_checks(fields: dict, expected: str) -> None:
    result = TestResultPayload.model_validate({"framework": "pytest", "command": "pytest", "exit_code": 0, **fields})
    evidence = Evidence(items=[EvidenceFactory.make("test_result", "sandbox", result)])
    answer = _build_output({}, "done", "The picker uses local dates.", evidence, {})
    assert answer == "The picker uses local dates.\n\n" + expected


def test_unverified_changes_and_failures_are_explicit() -> None:
    assert _build_output({}, "done", "Updated.", Evidence(), {"files_changed": 1}).endswith(
        "No test results were recorded.")
    answer = _build_output({"error": "Access denied"}, "failed", "All done!", Evidence(), {})
    assert answer == "Run failed: Access denied"
