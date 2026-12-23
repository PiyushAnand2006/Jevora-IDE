from __future__ import annotations

import asyncio
import dataclasses
import shutil
import sys
from pathlib import Path
from typing import Any

import pytest

from backend.agents.config import AgentConfig
from backend.agents.pool import CallNode
from backend.agents.templates import template
from backend.agents.tools.base import ToolContext
from backend.agents.tools.terminal import detect_test_command, parse_test_output
from backend.decision.schemas import Evidence
from backend.sandbox.base import ExecResult
from tests.conftest import AppHarness
from tests.support.runctx import make_run_context


async def tool_ctx(harness: AppHarness, config: AgentConfig | None = None) -> ToolContext:
    rc = await make_run_context(harness.ctx)
    config = config or template("coder")
    call_id = await rc.recorder.start_call(role="coder", agent_name=config.name, task="t")
    node = CallNode(call_id=call_id, config=config, key="k", depth=0)
    return ToolContext(app=harness.ctx, run_id=rc.run_id, user_id=rc.user_id, call_id=call_id, agent=config,
                       node=node, scope=rc.scope, recorder=rc.recorder, workspace=rc.workspace, guard=rc.guard,
                       sandbox_factory=rc.sandbox, extras={"run_context": rc, "runtime": harness.ctx.runtime})


async def invoke(harness: AppHarness, ctx: ToolContext, tool: str, **args: Any) -> Any:
    return await harness.ctx.tools.invoke(ctx, tool, args)


async def test_skills_follow_workspace_and_folder_updates(harness: AppHarness, tmp_path: Path) -> None:
    ctx = await tool_ctx(harness)
    api = harness.client
    directory = tmp_path / "shared"
    harness.ctx.settings.global_skills_dir = directory
    for i in range(15):
        folder = directory / f"shared-{i:02}"
        folder.mkdir(parents=True)
        (folder / "SKILL.md").write_text(f"Task guide {i}", encoding="utf8")
    data = (await api.get("/api/skills")).json()
    assert data["extra_dir"] == str(directory)
    assert {s["name"] for s in data["skills"] if s["source"] == "builtin"} >= {
        "debug-fix", "build-feature", "code-review", "write-tests"}
    assert "shared-14" in (await invoke(harness, ctx, "list_skills", query="guide 14")).content
    assert "regression" in (await invoke(harness, ctx, "use_skill", name="debug-fix")).content
    folder = directory / "debug-fix"
    folder.mkdir()
    (folder / "SKILL.md").write_text("Override from global", encoding="utf8")
    assert "Override from global" in (await invoke(harness, ctx, "use_skill", name="debug-fix")).content
    project = (await api.post("/api/projects", json={"name": "Scoped"})).json()
    ctx.workspace = Path(project["root_path"])
    folder = ctx.workspace / ".jevora" / "skills" / "debug-fix"
    folder.mkdir(parents=True)
    (folder / "SKILL.md").write_text("Only this project", encoding="utf8")
    scoped = (await api.get("/api/skills", params={"workspace": project["id"]})).json()
    assert [s["source"] for s in scoped["skills"] if s["name"] == "debug-fix"] == ["project"]
    assert "Only this project" in (await invoke(harness, ctx, "use_skill", name="debug-fix")).content
    assert (await api.get("/api/skills?workspace=missing")).status_code == 404
    restricted = await tool_ctx(harness, template("critic"))
    assert not (await invoke(harness, restricted, "use_skill", name="debug-fix")).ok


async def test_file_tools_round_trip(harness: AppHarness) -> None:
    ctx = await tool_ctx(harness)
    assert (await invoke(harness, ctx, "write_file", path="pkg/app.py", content="def f():\n    return 1\n")).ok
    read = await invoke(harness, ctx, "read_file", path="pkg/app.py")
    assert "return 1" in read.content
    edited = await invoke(harness, ctx, "edit_file", path="pkg/app.py", old_text="return 1", new_text="return 2")
    assert edited.ok and edited.files_changed == ["pkg/app.py"]
    patch = "--- a/pkg/app.py\n+++ b/pkg/app.py\n@@ -1,2 +1,2 @@\n def f():\n-    return 2\n+    return 3\n"
    assert (await invoke(harness, ctx, "apply_patch", patch=patch)).ok
    assert (ctx.workspace / "pkg" / "app.py").read_text() == "def f():\n    return 3\n"
    listing = await invoke(harness, ctx, "list_dir", path=".")
    assert "app.py" in listing.content
    found = await invoke(harness, ctx, "search_files", pattern=r"return \d")
    assert "pkg/app.py:2" in found.content
    events = [e.type for e in harness.ctx.events.history(ctx.run_id)]
    assert events.count("file.changed") >= 3


async def test_existing_file_changes_require_a_current_read(harness: AppHarness) -> None:
    ctx = await tool_ctx(harness)
    path = ctx.workspace / "app.py"
    path.write_bytes(b"# original\r\nvalue = 1\r\n")
    operations = [
        ("write_file", {"path": "app.py", "content": "value = 2\n"}),
        ("edit_file", {"path": "app.py", "old_text": "value = 1", "new_text": "value = 2"}),
        ("apply_patch", {"patch": "--- a/app.py\n+++ b/app.py\n@@ -2 +2 @@\n-value = 1\n+value = 2\n"}),
    ]
    for tool, args in operations:
        result = await invoke(harness, ctx, tool, **args)
        assert not result.ok and "has not been read" in result.content
    assert (await invoke(harness, ctx, "read_file", path="app.py")).ok

    user_edit = b"# external edit\r\nvalue = 1\r\n"
    path.write_bytes(user_edit)
    for tool, args in operations:
        result = await invoke(harness, ctx, tool, **args)
        assert not result.ok and "changed after your read" in result.content
        assert path.read_bytes() == user_edit

    assert (await invoke(harness, ctx, "read_file", path="app.py")).ok
    assert (await invoke(harness, ctx, "apply_patch", **operations[-1][1])).ok
    assert path.read_bytes() == b"# external edit\r\nvalue = 2\r\n"
    assert (await invoke(harness, ctx, "edit_file", path="app.py",
                         old_text="# external edit\nvalue = 2", new_text="# kept\nvalue = 3")).ok
    assert path.read_bytes() == b"# kept\r\nvalue = 3\r\n"


async def test_tool_permission_and_path_checks(harness: AppHarness) -> None:
    ctx = await tool_ctx(harness, template("critic"))  # read-only agent
    denied = await invoke(harness, ctx, "write_file", path="x.py", content="x")
    assert not denied.ok and "permission denied" in denied.content and "fs.write" in denied.content
    assert not (ctx.workspace / "x.py").exists()
    escape = await invoke(harness, ctx, "read_file", path="../../etc/passwd")
    assert not escape.ok and "outside the workspace" in escape.content
    coder = await tool_ctx(harness)
    git_write = await invoke(harness, coder, "write_file", path=".git/hooks/post-commit", content="evil")
    assert not git_write.ok and "not allowed" in git_write.content
    unknown = await invoke(harness, coder, "rm_everything")
    assert not unknown.ok and "unknown tool" in unknown.content
    missing = await invoke(harness, coder, "write_file", path="a.txt")
    assert not missing.ok and "missing required" in missing.content


async def test_read_binary_and_large_files(harness: AppHarness) -> None:
    ctx = await tool_ctx(harness)
    (ctx.workspace / "img.bin").write_bytes(b"\x89PNG\x00\x01\x02" * 10)
    result = await invoke(harness, ctx, "read_file", path="img.bin")
    assert result.ok and result.data["binary"] is True


async def test_run_command_and_blocked_commands(harness: AppHarness) -> None:
    ctx = await tool_ctx(harness)
    ok = await invoke(harness, ctx, "run_command", command="echo jevora-hello")
    assert ok.ok and "jevora-hello" in ok.content
    quoted = await invoke(harness, ctx, "run_command",
                          command='python -c "import sys; print(sys.argv[1])" "two words"')
    assert quoted.ok and "two words" in quoted.content.splitlines()
    evidence = Evidence(items=ok.evidence)
    assert evidence.latest("execution_log").exit_code == 0
    blocked = await invoke(harness, ctx, "run_command", command="rm -rf /")
    assert not blocked.ok and blocked.content.startswith("blocked")
    failing = await invoke(harness, ctx, "run_command", command="exit 3")
    assert not failing.ok and failing.data["exit_code"] == 3
    created = await invoke(harness, ctx, "run_command", command="echo made > made_by_cmd.txt")
    assert created.ok and created.files_changed == ["made_by_cmd.txt"]
    changed = [e for e in harness.ctx.events.history(ctx.run_id) if e.type == "file.changed"]
    assert any(e.data["path"] == "made_by_cmd.txt" for e in changed)
    output = [e for e in harness.ctx.events.history(ctx.run_id) if e.type == "terminal.output"]
    assert any("jevora-hello" in e.data["data"] for e in output)


async def test_run_command_timeout(harness: AppHarness) -> None:
    ctx = await tool_ctx(harness)
    (ctx.workspace / "delay.py").write_text("import time\ntime.sleep(30)\n", encoding="utf-8")
    result = await invoke(harness, ctx, "run_command", command="python delay.py", timeout=2)
    assert not result.ok and result.data["timed_out"] is True


async def test_run_tests_produces_signed_evidence(harness: AppHarness) -> None:
    ctx = await tool_ctx(harness)
    ws = ctx.workspace
    (ws / "calc.py").write_text("def add(a, b):\n    return a + b\n", encoding="utf-8")
    (ws / "test_calc.py").write_text("from calc import add\n\ndef test_add():\n    assert add(1, 2) == 3\n\n"
                                     "def test_bad():\n    assert add(1, 1) == 3\n", encoding="utf-8")
    result = await invoke(harness, ctx, "run_tests")
    assert not result.ok
    payload = Evidence(items=result.evidence).latest("test_result")
    assert payload.framework == "pytest" and payload.passed == 1 and payload.failed == 1
    assert any("test_bad" in f for f in payload.failures)
    (ws / "test_calc.py").write_text("from calc import add\n\ndef test_add():\n    assert add(1, 2) == 3\n",
                                     encoding="utf-8")
    passed = await invoke(harness, ctx, "run_tests")
    assert passed.ok and Evidence(items=passed.evidence).latest("test_result").passed == 1
    events = [e for e in harness.ctx.events.history(ctx.run_id) if e.type == "test.result"]
    assert [e.data["ok"] for e in events] == [False, True]


async def test_run_tests_without_framework(harness: AppHarness) -> None:
    ctx = await tool_ctx(harness)
    result = await invoke(harness, ctx, "run_tests")
    assert not result.ok and "no test framework" in result.content


async def test_git_tools(harness: AppHarness) -> None:
    coder = template("coder")
    ctx = await tool_ctx(harness, coder.model_copy(update={"tool_permissions": [*coder.tool_permissions,
                                                                                "git.write"]}))
    (ctx.workspace / "readme.md").write_text("# hi\n", encoding="utf-8")
    commit = await invoke(harness, ctx, "git_commit", message="initial")
    assert commit.ok, commit.content
    (ctx.workspace / "readme.md").write_text("# hi\nmore\n", encoding="utf-8")
    diff = await invoke(harness, ctx, "git_diff")
    assert "+more" in diff.content
    status = await invoke(harness, ctx, "git_status")
    assert "readme.md" in status.content
    assert "initial" in (await invoke(harness, ctx, "git_log")).content
    bad = await invoke(harness, ctx, "git_branch", name="--upload-pack=evil")
    assert not bad.ok


async def test_risky_command_requires_approval(harness: AppHarness) -> None:
    harness.ctx.settings.approval_policy = "ask_on_risk"
    # A recursive delete the host shell can always run: cmd's rmdir is built in,
    # while `rm` depends on a Unix toolchain being on PATH.
    delete_build = "rmdir /s /q build" if sys.platform == "win32" else "rm -rf build"
    ctx = await tool_ctx(harness)
    (ctx.workspace / "build").mkdir()
    task = asyncio.create_task(invoke(harness, ctx, "run_command", command=delete_build))
    for _ in range(100):
        run = (await harness.client.get(f"/api/runs/{ctx.run_id}")).json()
        if run["status"] == "awaiting_user":
            break
        await asyncio.sleep(0.02)
    assert run["status"] == "awaiting_user" and run["escalation"]["kind"] == "approval"
    assert run["escalation"]["options"] == ["approve", "deny"]
    answer = await harness.client.post(f"/api/runs/{ctx.run_id}/escalation", json={"choice": "deny"})
    assert answer.status_code == 200
    result = await asyncio.wait_for(task, timeout=10)
    assert not result.ok and "did not approve" in result.content
    assert (ctx.workspace / "build").exists()
    assert (await harness.client.get(f"/api/runs/{ctx.run_id}")).json()["status"] == "running"

    task = asyncio.create_task(invoke(harness, ctx, "run_command", command=delete_build))
    for _ in range(100):
        if (await harness.client.get(f"/api/runs/{ctx.run_id}")).json()["status"] == "awaiting_user":
            break
        await asyncio.sleep(0.02)
    await harness.client.post(f"/api/runs/{ctx.run_id}/escalation", json={"choice": "approve"})
    result = await asyncio.wait_for(task, timeout=20)
    assert result.ok and not (ctx.workspace / "build").exists()


async def test_sandbox_unavailable_without_docker_or_flag(harness: AppHarness, monkeypatch: pytest.MonkeyPatch) -> None:
    settings = harness.ctx.settings
    monkeypatch.setattr(settings, "sandbox_mode", "auto")
    monkeypatch.setattr(settings, "local_unsafe_exec", False)

    async def no_docker(refresh: bool = False) -> dict[str, Any]:
        return {"available": False, "version": None, "gvisor": False}

    monkeypatch.setattr(harness.ctx.sandboxes, "docker_info", no_docker)
    ctx = await tool_ctx(harness)
    result = await invoke(harness, ctx, "run_command", command="echo hi")
    assert not result.ok and "Docker is not available" in result.content
    health = (await harness.client.get("/api/system/health", params={"probe": "false"})).json()
    assert health["sandbox"]["available"] is False and "LOCAL_UNSAFE_EXEC" in health["sandbox"]["reason"]


def test_toolcontext_is_a_dataclass() -> None:
    assert dataclasses.is_dataclass(ToolContext)


def _unused(_: Path) -> None:  # keep Path import used for type checkers
    pass


@pytest.mark.parametrize(("framework", "output", "counts"), [
    ("npm", "Tests  2 failed | 5 passed | 1 skipped (8)", (5, 2, 1)),
    ("npm", "Tests:  1 failed, 2 passed, 3 total\nTests: 4 passed, 4 total", (6, 1, 0)),
    ("npm", "# pass 5\n# fail 1\n# skipped 2", (5, 1, 2)),
    ("go", "--- PASS: TestA (0.01s)\n    --- PASS: TestA/sub (0.00s)\nok pkg 0.02s", (1, 0, 0)),
    ("go", "ok pkg 0.02s", (0, 0, 0)),
    ("go", "ok pkg 0.02s [no tests to run]", (0, 0, 0)),
    ("go", "--- SKIP: TestA (0.00s)\nok pkg 0.02s", (0, 0, 1)),
    ("cargo", "test result: ok. 3 passed; 0 failed; 2 ignored; 0 measured", (3, 0, 2)),
])
def test_runner_summaries(framework: str, output: str, counts: tuple[int, int, int]) -> None:
    result = parse_test_output(framework, "test", ExecResult(command="test", exit_code=0, stdout=output))
    assert (result.passed, result.failed, result.skipped) == counts


@pytest.mark.skipif(not shutil.which("npm"), reason="npm is unavailable")
async def test_node_workspace_rechecks_revised_code(harness: AppHarness) -> None:
    ctx = await tool_ctx(harness)
    root = ctx.workspace
    (root / "tests").mkdir()
    (root / "package.json").write_text('{"private":true,"workspaces":["client","server"]}')
    for name in ("server", "client"):
        folder = root / name
        folder.mkdir()
        (folder / "package.json").write_text(
            '{"name":"' + name + '","scripts":{"test":"node --test"}}')
        (folder / "calendar.test.cjs").write_text(
            "const test = require('node:test');\n"
            "test('calendar', () => require('node:assert').strictEqual(require('./day.cjs'), 1));\n")
        (folder / "day.cjs").write_text("module.exports = 1")
    server = root / "server/day.cjs"
    server.write_text("module.exports = 2")
    assert detect_test_command(root) == ("npm", "npm test --workspaces --if-present --silent")
    broken = await invoke(harness, ctx, "run_tests")
    assert not broken.ok and broken.data["failed"] == 1, broken.content
    server.write_text("module.exports = 1")
    fixed = await invoke(harness, ctx, "run_tests")
    assert fixed.ok and fixed.data["passed"] == 2, fixed.content


def test_go_package_build_failure_alongside_pass() -> None:
    command = "go test -v ./..."
    output = "--- PASS: TestA (0.02s)\nok pkg 0.02s\nFAIL other [build failed]"
    result = parse_test_output("go", command, ExecResult(command=command, exit_code=1, stdout=output))
    assert (result.passed, result.errors) == (1, 1)
