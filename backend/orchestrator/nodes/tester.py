"""tester node: independent test pass (authoritative evidence) + workspace diff evidence.

Runs after every coding iteration when the Iterative Multi-Agent Tester plugin is on: writes tests
first if the project has none, then runs the suite itself in the sandbox. The coder's own claims
never substitute for this run.
"""

from __future__ import annotations

import re
from typing import TYPE_CHECKING, Any

from backend.agents.config import AgentConfig
from backend.agents.pool import CallNode
from backend.agents.templates import template
from backend.agents.tools.base import ToolContext, ToolResult
from backend.agents.tools.terminal import detect_test_command
from backend.agents.workspace_state import unified_diff
from backend.decision.schemas import DiffPayload, Evidence, EvidenceFactory
from backend.orchestrator.nodes.common import ctx_for, set_status
from backend.orchestrator.state import dump_evidence

if TYPE_CHECKING:
    from backend.agents.runtime import RunContext
    from backend.orchestrator.graph import Orchestrator
    from backend.orchestrator.state import GraphState


async def system_tool(o: Orchestrator, rc: RunContext, *, role: str, agent: AgentConfig, tool: str,
                      args: dict[str, Any], parent_call_id: str | None = None) -> tuple[ToolResult, str]:
    """Run a tool on behalf of the orchestrator itself, recorded as its own (model-less) call."""
    call_id = await rc.recorder.start_call(role=role, agent_name=role, task=f"{tool} {args}"[:2000],
                                           parent_call_id=parent_call_id, depth=1 if parent_call_id else 0)
    node = CallNode(call_id=call_id, config=agent, key=f"{role}:{tool}", depth=0)
    ctx = ToolContext(app=o.app, run_id=rc.run_id, user_id=rc.user_id, call_id=call_id, agent=agent, node=node,
                      scope=rc.scope, recorder=rc.recorder, workspace=rc.workspace, guard=rc.guard,
                      sandbox_factory=rc.sandbox, workspace_id=rc.workspace_id, tool_call_id=call_id)
    o.app.agent_pool.enter(rc.scope, node)
    try:
        ctx.emit("tool.call", {"tool": tool, "id": call_id})
        result = await o.app.tools.invoke(ctx, tool, args)
        ctx.emit("tool.result", {"tool": tool, "id": call_id, "ok": result.ok, "preview": result.content[:600]})
    finally:
        o.app.agent_pool.exit(rc.scope, node)
    await rc.recorder.finish_call(call_id, status="done" if result.ok else "failed", output=result.content[:20_000])
    return result, call_id


def diff_evidence(rc: RunContext, paths: set[str]) -> tuple[str, dict[str, Any], Any]:
    if rc.snapshot is None:
        return "", {"files_changed": 0, "additions": 0, "deletions": 0, "files": [], "deleted_files": []}, None
    diff, stats = unified_diff(rc.snapshot, paths=paths)
    payload = DiffPayload(files_changed=stats["files_changed"], additions=stats["additions"],
                          deletions=stats["deletions"], files=stats["files"][:200],
                          deleted_files=stats["deleted_files"][:200], diff_tail=diff[-4000:])
    return diff, stats, EvidenceFactory.make("diff", "workspace_diff", payload)


async def tester(o: Orchestrator, state: GraphState) -> dict[str, Any]:
    rc = ctx_for(o, state)
    await set_status(o, state, "verifying")
    evidence = list(state.get("worker_evidence", state.get("evidence", [])))
    updates: dict[str, Any] = {"stage_failure": None, "stage_call_id": None, "stage_error": None,
                               "repair_tests": False}
    tester_files = set(state.get("tester_files", []))
    paths = set(state.get("files_changed", []))
    flags = state.get("flags", {})
    run_tests_now = flags.get("iterative_tester", True) or state.get("command") == "/test"
    if run_tests_now:
        # A worker's earlier tests cannot verify subsequent edits or replace the independent suite.
        evidence = [item for item in evidence if item["kind"] != "test_result"]
        repair = state.get("retry_node") == "tester" and state.get("repair_tests", False)
        if repair or (state.get("requires_tests") and detect_test_command(rc.workspace) is None
                      and state.get("command") != "/test" and not state.get("tests_written")):
            files = ", ".join(state.get("files_changed", [])[:30]) or "(see workspace)"
            written = await o.app.runtime.run_agent(
                rc, template("tester"), f"Write automated tests (pytest for Python) that verify this task was "
                                        f"done correctly:\n{state['task']}",
                role="tester", context=(f"Files changed by the coder: {files}\n\nPlan:\n{state.get('plan', '')}\n"
                                        f"Verification feedback:\n{state.get('feedback', '') if repair else ''}"))
            updates["tests_written"] = True
            updates["tester_author_id"] = written.call_id
            paths.update(written.files_changed)
            tester_files.update(written.files_changed)
            if written.status != "done" or detect_test_command(rc.workspace) is None:
                updates.update(stage_failure="tester", stage_call_id=written.call_id, repair_tests=True,
                               stage_error=written.error or "The tester did not produce a runnable test suite.")
        if detect_test_command(rc.workspace) is not None:
            result, call_id = await system_tool(o, rc, role="test-runner", agent=template("tester"), tool="run_tests",
                                          args={})
            evidence.extend(dump_evidence(result.evidence))
            paths.update(result.files_changed)
            tests = Evidence(items=result.evidence).latest("test_result")
            if not result.ok and (tests is None or tests.timed_out):
                updates.update(stage_failure="tester", stage_call_id=call_id, stage_error=result.content[:1200])
            elif (tests is not None and state.get("requires_tests") and state.get("command") != "/test"
                  and tests.passed == tests.failed == tests.errors == 0
                  and (tests.exit_code == 0 or (tests.framework == "pytest" and tests.exit_code == 5))):
                author = updates.get("tester_author_id") or state.get("tester_author_id")
                updates.update(stage_failure="tester", stage_call_id=author or call_id, repair_tests=True,
                               stage_error=f"No tests ran ({tests.skipped} skipped). Add tests or fix discovery.")
            elif tests is not None and tests.errors and tests.passed == tests.failed == 0:
                # Collection errors can be attributed only when the reported file belongs to the tester.
                syntax_paths = re.findall(r'File "([^"]+)", line \d+[^\n]*\n(?:E[^\n]*\n){0,5}'
                                          r'E\s+(?:SyntaxError|IndentationError|TabError):', tests.output_tail)
                syntax_paths = [path.replace(chr(92), "/") for path in syntax_paths]
                if any(location == rel or location.endswith("/" + rel)
                       for rel in tester_files for location in syntax_paths):
                    author = updates.get("tester_author_id") or state.get("tester_author_id")
                    updates.update(stage_failure="tester", stage_call_id=author or call_id, repair_tests=True,
                                   stage_error="The test suite could not collect a tester-authored file.")
        if state.get("command") == "/test" or flags.get("screen_test_requested"):
            screen = getattr(o.app, "screen", None)
            if screen is not None:
                screen_items = await screen.run_for_task(rc, state)
                evidence.extend(dump_evidence(screen_items))
    diff, stats, item = diff_evidence(rc, paths)
    if item is not None:
        evidence.append(item.model_dump(mode="json"))
        if stats["files_changed"]:
            await rc.recorder.upsert_diff(diff, {k: v for k, v in stats.items() if k != "truncated"})
    updates["files_changed"] = sorted(paths)
    updates["tester_files"] = sorted(tester_files)
    updates["tester_evidence"] = evidence
    updates["evidence"] = evidence
    return updates
