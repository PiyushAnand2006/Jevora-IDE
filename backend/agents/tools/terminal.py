"""Terminal, test-runner and git tools. Commands run in the sandbox and yield signed evidence."""

from __future__ import annotations

import asyncio
import json
import re
import sys
import threading
import time
from pathlib import Path
from typing import Any

from backend.agents.tools.base import Tool, ToolContext, ToolResult, schema
from backend.agents.workspace_state import WorkspaceSnapshot, iter_files
from backend.core.errors import SandboxUnavailable
from backend.core.proc import run_process, scrubbed_env
from backend.decision.schemas import EvidenceFactory, ExecutionLogPayload, TestResultPayload
from backend.sandbox.base import ExecResult
from backend.sandbox.limits import classify_command, needs_approval


def _tail(text: str, limit: int = 4000) -> str:
    return text if len(text) <= limit else "…" + text[-limit:]


class _OutputStreamer:
    """Forwards sandbox output as throttled ``terminal.output`` events from the reader threads."""

    def __init__(self, ctx: ToolContext, command: str) -> None:
        self.ctx = ctx
        self.command = command
        self._buffer: list[str] = []
        self._lock = threading.Lock()
        self._last = 0.0

    def __call__(self, stream: str, text: str) -> None:
        with self._lock:
            self._buffer.append(text)
            now = time.monotonic()
            if now - self._last < 0.1 and sum(len(b) for b in self._buffer) < 8192:
                return
            data, self._buffer, self._last = "".join(self._buffer), [], now
        self.ctx.emit_threadsafe("terminal.output", {"stream": stream, "data": data, "command": self.command})

    def flush(self) -> None:
        with self._lock:
            data, self._buffer = "".join(self._buffer), []
        if data:
            self.ctx.emit_threadsafe("terminal.output", {"stream": "stdout", "data": data, "command": self.command})


async def execute_in_sandbox(ctx: ToolContext, command: str, cwd: str = ".", timeout: float | None = None,
                             check_risk: bool = True) -> tuple[ExecResult | None, ToolResult | None, list[str]]:
    """Shared path for every command: risk policy → sandbox → streaming → change detection."""
    if check_risk:
        assessment = classify_command(command)
        if assessment.blocked:
            return None, ToolResult(ok=False, content=f"blocked: command refused ({', '.join(assessment.reasons)})",
                                    data={"risk": "blocked", "reasons": assessment.reasons}), []
        if needs_approval(ctx.settings.approval_policy, assessment):
            approved = await ctx.request_approval("run_command", {"command": command, "cwd": cwd},
                                                  assessment.reasons)
            if not approved:
                return None, ToolResult(ok=False, content="denied: the user did not approve this command",
                                        data={"risk": assessment.level, "reasons": assessment.reasons}), []
    try:
        sandbox = await ctx.sandbox()
    except SandboxUnavailable as exc:
        return None, ToolResult(ok=False, content=f"sandbox unavailable: {exc.message}",
                                data={"sandbox_unavailable": True}), []
    before = await asyncio.to_thread(WorkspaceSnapshot.capture, ctx.workspace, with_content=False)
    streamer = _OutputStreamer(ctx, command)
    ctx.emit("tool.call", {"tool": "terminal", "command": command, "cwd": cwd, "sandbox": sandbox.kind})
    result = await sandbox.exec(command, cwd=cwd, timeout=timeout or ctx.settings.command_timeout_s,
                                on_output=streamer)
    streamer.flush()
    changes = await asyncio.to_thread(before.changes)
    for change, paths in (("created", changes["added"]), ("modified", changes["modified"]),
                          ("deleted", changes["deleted"])):
        for rel in paths[:200]:
            ctx.file_changed(rel, change)
    return result, None, [*changes["added"], *changes["modified"], *changes["deleted"]]


class RunCommand(Tool):
    name = "run_command"
    description = ("Run a shell command in the project's sandbox (workspace mounted at the current directory). "
                   "Network availability depends on the active sandbox. Returns exit code, stdout and stderr.")
    permission = "terminal.run"
    parameters = schema({"command": {"type": "string"}, "cwd": {"type": "string", "default": "."},
                         "timeout": {"type": "integer"}}, ["command"])

    async def run(self, ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
        command = str(args["command"]).strip()
        if not command:
            return ToolResult(ok=False, content="error: empty command")
        result, failure, changed = await execute_in_sandbox(ctx, command, str(args.get("cwd") or "."),
                                                   float(args["timeout"]) if args.get("timeout") else None)
        if failure is not None:
            return failure
        assert result is not None
        evidence = EvidenceFactory.make("execution_log", "sandbox", ExecutionLogPayload(
            command=command, exit_code=result.exit_code, timed_out=result.timed_out,
            stdout_tail=_tail(result.stdout), stderr_tail=_tail(result.stderr), duration_s=result.duration_s),
            ctx.tool_call_id)
        return ToolResult(ok=result.ok, content=result.summary(), evidence=[evidence],
                          data={"exit_code": result.exit_code, "timed_out": result.timed_out}, files_changed=changed)


# --------------------------------------------------------------------------- tests
_PYTEST_COUNTS = re.compile(r"(\d+) (passed|failed|errors?|skipped|xfailed|xpassed|deselected)")
_JEST_TESTS = re.compile(r"Tests:\s+(.*?)(\d+) total")


def detect_test_command(workspace: Path) -> tuple[str, str] | None:
    def has(*names: str) -> bool:
        return any((workspace / n).exists() for n in names)

    package = workspace / "package.json"
    if package.is_file():
        try:
            manifest = json.loads(package.read_text(encoding="utf-8-sig"))
        except (ValueError, OSError):
            manifest = {}
        if isinstance(manifest, dict):
            scripts = manifest.get("scripts")
            if isinstance(scripts, dict) and isinstance(scripts.get("test"), str) and scripts["test"].strip():
                return "npm", "npm test --silent"
            if manifest.get("workspaces"):
                return "npm", "npm test --workspaces --if-present --silent"
    if (has("pytest.ini", "conftest.py") or any(workspace.glob("test_*.py"))
            or any(workspace.glob("*_test.py")) or any(workspace.glob("*/test_*.py"))
            or any(workspace.glob("*/*_test.py"))
            or (has("pyproject.toml", "setup.py", "tests", "test")
                and any(Path(path).match("test_*.py") or path.endswith("_test.py")
                        for path, _ in iter_files(workspace)))):
        return "pytest", "python -m pytest -q -rA --tb=short -p no:cacheprovider"
    if has("go.mod"):
        return "go", "go test -v ./..."
    if has("Cargo.toml"):
        return "cargo", "cargo test"
    return None


def parse_test_output(framework: str, command: str, result: ExecResult) -> TestResultPayload:
    text = result.stdout + "\n" + result.stderr
    payload = TestResultPayload(framework=framework, command=command, exit_code=result.exit_code,
                                timed_out=result.timed_out, duration_s=result.duration_s,
                                output_tail=_tail(text.strip(), 6000))
    if framework == "pytest":
        summary = ""
        for line in reversed(text.splitlines()):
            if _PYTEST_COUNTS.search(line) or "no tests ran" in line:
                summary = line
                break
        for count, label in _PYTEST_COUNTS.findall(summary):
            n = int(count)
            if label == "passed":
                payload.passed = n
            elif label == "failed":
                payload.failed = n
            elif label.startswith("error"):
                payload.errors = n
            elif label == "skipped":
                payload.skipped = n
        payload.failures = [line.strip() for line in text.splitlines()
                            if line.startswith(("FAILED ", "ERROR "))][:50]
    elif framework == "npm":
        # npm workspaces can report multiple suites and mix runners.
        clean = re.sub(r"\x1b\[[0-9;]*m", "", text)
        for line in clean.splitlines():
            summary = line.strip()
            if _JEST_TESTS.match(summary) or re.match(r"^Tests\s+\d+", summary):
                for count, label in re.findall(r"(\d+)\s+(passed|failed|skipped)", summary):
                    setattr(payload, label, getattr(payload, label) + int(count))
            else:
                node = re.match(r"^[#ℹ]\s+(pass|fail|skipped|cancelled)\s+(\d+)\b", summary)
                mocha = re.match(r"^(\d+)\s+(passing|failing|pending)\b", summary)
                if node:
                    label, count = node.groups()
                    field = {"pass": "passed", "fail": "failed", "skipped": "skipped", "cancelled": "errors"}[label]
                    setattr(payload, field, getattr(payload, field) + int(count))
                elif mocha:
                    count, label = mocha.groups()
                    field = {"passing": "passed", "failing": "failed", "pending": "skipped"}[label]
                    setattr(payload, field, getattr(payload, field) + int(count))
    elif framework == "cargo":
        for summary in re.findall(r"^test result: (?:ok|FAILED)\. (.+)$", text, re.M):
            for count, label in re.findall(r"(\d+) (passed|failed|ignored)", summary):
                field = "skipped" if label == "ignored" else label
                setattr(payload, field, getattr(payload, field) + int(count))
    elif framework == "go":
        # Count top-level tests once. Package "ok" can also mean every test was skipped.
        payload.passed = len(re.findall(r"^--- PASS:", text, re.M))
        payload.skipped = len(re.findall(r"^--- SKIP:", text, re.M))
        payload.failed = len(re.findall(r"^--- FAIL:", text, re.M))
        # Package summaries cannot prove an individual test passed.
        payload.errors = len(re.findall(r"^FAIL\s+\S+.*\[(?:build|setup) failed\]", text, re.M))
        if result.exit_code not in (0, None) and not (payload.failed or payload.errors):
            payload.errors = 1
    if payload.passed == payload.failed == payload.errors == 0 and result.exit_code not in (0, 5, None):
        payload.errors = 1  # the runner itself failed (import error, syntax error, missing tool…)
    payload.collected = payload.passed + payload.failed + payload.errors + payload.skipped
    return payload


class RunTests(Tool):
    name = "run_tests"
    description = ("Run the project's automated tests in the sandbox (auto-detects pytest, npm test, go test, "
                   "cargo test) and return a structured pass/fail summary. Optionally pass a custom command "
                   "or a path to a test file/directory.")
    permission = "tests.run"
    parameters = schema({"command": {"type": "string"}, "path": {"type": "string"}})

    async def run(self, ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
        command = str(args.get("command") or "").strip()
        framework = "custom"
        if command:
            if "pytest" in command:
                framework = "pytest"
            elif command.startswith(("npm ", "pnpm ", "yarn ", "node --test", "npx vitest", "npx jest")):
                framework = "npm"
            elif command.startswith("cargo test"):
                framework = "cargo"
            elif command.startswith("go test"):
                framework = "go"
        else:
            detected = detect_test_command(ctx.workspace)
            if detected is None:
                return ToolResult(ok=False, content="error: no test framework detected (add tests, e.g. "
                                                    "test_*.py for pytest, or pass a command)")
            framework, command = detected
            if args.get("path"):
                target = ctx.guard.relative(ctx.guard.resolve(str(args["path"])))
                if not re.fullmatch(r"[\w./ @+-]+", target):
                    return ToolResult(ok=False, content="error: unsupported characters in test path")
                command += f' "./{target}"'
        result, failure, changed = await execute_in_sandbox(ctx, command, ".", check_risk=bool(args.get("command")))
        if failure is not None:
            return failure
        assert result is not None
        payload = parse_test_output(framework, command, result)
        passed = result.ok and not payload.failed and not payload.errors and payload.passed > 0
        if result.ok and not payload.collected:
            payload.failures.append("No test results detected. Check the test command and runner output.")
        evidence = EvidenceFactory.make("test_result", "sandbox", payload, ctx.tool_call_id)
        ctx.emit("test.result", {"framework": framework, "command": command, "passed": payload.passed,
                                 "failed": payload.failed, "errors": payload.errors, "skipped": payload.skipped,
                                 "exit_code": result.exit_code, "ok": passed, "failures": payload.failures[:10]})
        header = (f"tests {'PASSED' if passed else 'FAILED'}: {payload.passed} passed, {payload.failed} failed, "
                  f"{payload.errors} errors, {payload.skipped} skipped (exit {result.exit_code})")
        if result.ok and not payload.collected:
            header += "\n" + payload.failures[-1]
        return ToolResult(ok=passed, content=header + "\n" + _tail(result.stdout + result.stderr, 8000),
                          evidence=[evidence], data=payload.model_dump(), files_changed=changed)


# --------------------------------------------------------------------------- git
NULL_HOOKS = "NUL" if sys.platform == "win32" else "/dev/null"


async def git(ctx: ToolContext, *args: str, timeout: float = 60) -> tuple[int | None, str]:
    return await git_in(ctx.guard.root, *args, timeout=timeout)


async def git_in(root: Path, *args: str, timeout: float = 60) -> tuple[int | None, str]:
    """Run git in the workspace with repository hooks disabled (hooks would execute code on the host)."""
    argv = ["git", "-C", str(root), "-c", f"core.hooksPath={NULL_HOOKS}", "-c", "core.fsmonitor=false",
            "-c", "safe.directory=*", *args]
    env = scrubbed_env({"GIT_TERMINAL_PROMPT": "0", "GIT_AUTHOR_NAME": "Jevora Agent",
                        "GIT_AUTHOR_EMAIL": "agent@jevora.local", "GIT_COMMITTER_NAME": "Jevora Agent",
                        "GIT_COMMITTER_EMAIL": "agent@jevora.local"})
    result = await run_process(argv, env=env, timeout=timeout)
    return result.exit_code, (result.stdout + result.stderr).strip()


class GitStatus(Tool):
    name = "git_status"
    description = "Show git status (short format) and the current branch of the workspace repository."
    permission = "git.read"
    parameters = schema({})

    async def run(self, ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
        code, out = await git(ctx, "status", "--short", "--branch")
        return ToolResult(ok=code == 0, content=out or "clean")


class GitDiff(Tool):
    name = "git_diff"
    description = "Show the git diff of the working tree (optionally for one path, or staged changes)."
    permission = "git.read"
    parameters = schema({"path": {"type": "string"}, "staged": {"type": "boolean", "default": False}})

    async def run(self, ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
        argv = ["diff", "--no-color"]
        if args.get("staged"):
            argv.append("--staged")
        if args.get("path"):
            argv += ["--", ctx.guard.relative(ctx.guard.resolve(str(args["path"])))]
        code, out = await git(ctx, *argv)
        return ToolResult(ok=code == 0, content=_tail(out, 20000) or "no changes")


class GitLog(Tool):
    name = "git_log"
    description = "Show recent commits (one line each)."
    permission = "git.read"
    parameters = schema({"limit": {"type": "integer", "default": 10}})

    async def run(self, ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
        code, out = await git(ctx, "log", "--oneline", f"-{max(1, min(int(args.get('limit') or 10), 100))}")
        return ToolResult(ok=code == 0, content=out or "no commits")


class GitCommit(Tool):
    name = "git_commit"
    description = "Stage all changes and create a commit (initialises a repository if needed)."
    permission = "git.write"
    parameters = schema({"message": {"type": "string"}}, ["message"])

    async def run(self, ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
        if not (ctx.guard.root / ".git").exists():
            code, out = await git(ctx, "init")
            if code != 0:
                return ToolResult(ok=False, content=f"git init failed: {out}")
        await git(ctx, "add", "-A")
        code, out = await git(ctx, "commit", "-m", str(args["message"])[:2000])
        return ToolResult(ok=code == 0, content=out)


class GitBranch(Tool):
    name = "git_branch"
    description = "Create a branch (and optionally check it out)."
    permission = "git.write"
    parameters = schema({"name": {"type": "string"}, "checkout": {"type": "boolean", "default": True}}, ["name"])

    async def run(self, ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
        name = str(args["name"])
        if not re.fullmatch(r"[A-Za-z0-9._/-]{1,100}", name) or name.startswith("-"):
            return ToolResult(ok=False, content="error: invalid branch name")
        argv = ["checkout", "-b", name] if args.get("checkout", True) else ["branch", name]
        code, out = await git(ctx, *argv)
        return ToolResult(ok=code == 0, content=out or f"created branch {name}")


TERMINAL_TOOLS: list[Tool] = [RunCommand(), RunTests(), GitStatus(), GitDiff(), GitLog(), GitCommit(), GitBranch()]
