"""Auto-commit verified work on the workspace's current git branch.

Mirrors what Codex/ZCode leave behind: after the decision layer confirms a
build-mode run, exactly the files that run changed are staged and committed
(current branch, author "Jevora Agent", repository hooks disabled). Never
initialises a repository and never stages files outside the run's change set.
"""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

from backend.agents.tools.terminal import git_in
from backend.core.logging import get_logger

log = get_logger(__name__)


def _enclosing_repo(workspace: Path) -> Path | None:
    """Walk up (bounded) from the workspace to the nearest enclosing .git."""
    current = workspace.resolve()
    for _ in range(6):
        if (current / ".git").exists():
            return current
        if current.parent == current:
            break
        current = current.parent
    return None


async def clean_for_autocommit(workspace: Path) -> bool:
    """Whole-file commits require a clean workspace before the agent starts."""
    try:
        if await asyncio.to_thread(_enclosing_repo, workspace) is None:
            return False
        code, changes = await git_in(workspace, "status", "--porcelain=v1", "--untracked-files=normal",
                                     "--ignore-submodules=none", "--", ".", timeout=10)
        return code == 0 and not changes
    except Exception:
        log.warning("Skipping auto-commit because initial Git status failed", exc_info=True)
        return False


async def commit_run_changes(workspace: Path, *, task: str, run_id: str, files: list[str],
                             deleted: list[str], enabled: bool = True) -> dict[str, Any] | None:
    """Stage the run's changed files and commit them. ``None`` when skipped.

    Skips when disabled, no enclosing git repository, nothing to commit, or git
    fails (logged, never raised — commit is best-effort).
    """
    repo = _enclosing_repo(workspace) if enabled else None
    if repo is None or not (files or deleted):
        return None
    resolved = await asyncio.to_thread(workspace.resolve)
    prefix = resolved.relative_to(repo)
    paths = sorted({(prefix / rel).as_posix() for rel in [*files, *deleted]})
    # shortcut: skip oversized commits until Git pathspecs are passed via stdin.
    if len(paths) > 200:
        log.warning("Skipping auto-commit of %d paths to avoid a partial commit", len(paths))
        return None
    code, staged = await git_in(repo, "--literal-pathspecs", "diff", "--cached", "--name-only", "--", *paths)
    if code != 0 or staged:
        return None  # preserve staged versions of files touched by the run
    code, others = await git_in(repo, "--literal-pathspecs", "ls-files", "--others", "--exclude-standard",
                                "-z", "--", *paths)
    if code != 0:
        return None
    new_paths = [rel for rel in others.split("\0") if rel]
    code, tracked = await git_in(repo, "--literal-pathspecs", "ls-files", "-z", "--", *paths)
    if code != 0:
        return None
    paths = sorted(set(new_paths) | {rel for rel in tracked.split("\0") if rel})
    if not paths:
        return None
    subject = ((task or "").strip() or "Jevora run").splitlines()[0][:72]
    message = f"{subject} (jevora run {run_id[-8:]})"
    if new_paths:
        code, out = await git_in(repo, "--literal-pathspecs", "add", "-N", "--", *new_paths)
        if code != 0:
            log.warning("auto-commit staging failed: %s", out[-300:])
            return None
    code, out = await git_in(repo, "--literal-pathspecs", "commit", "--only", "-m", message, "--", *paths)
    if code != 0:
        if new_paths:
            await git_in(repo, "--literal-pathspecs", "reset", "-q", "--", *new_paths)
        log.warning("auto-commit failed: %s", out[-300:])
        return None
    _, sha_out = await git_in(repo, "rev-parse", "--short", "HEAD")
    sha = sha_out.splitlines()[0].strip() if sha_out else ""
    return {"sha": sha, "message": message, "files": len(paths)}
