"""Workspace snapshots: per-run unified diffs and change detection after terminal commands."""

from __future__ import annotations

import difflib
import hashlib
import os
import stat
from collections.abc import Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from backend.core.errors import AppError, Conflict
from backend.core.paths import IGNORED_DIRS, WorkspaceGuard, is_binary

MAX_FILES = 5000
MAX_TEXT_BYTES = 256 * 1024
MAX_TOTAL_TEXT = 64 * 1024 * 1024

# Per-project agent instructions (Codex reads AGENTS.md, Claude reads CLAUDE.md;
# Jevora reads JEVORA.md first and falls back to AGENTS.md).
INSTRUCTION_FILES = ("JEVORA.md", "AGENTS.md")
MAX_INSTRUCTION_CHARS = 8_000


def read_project_instructions(workspace: Path) -> tuple[str, str] | None:
    """Return (text, filename) for the workspace's instruction file, or None."""
    for name in INSTRUCTION_FILES:
        path = workspace / name
        try:
            if not path.is_symlink() and path.is_file():
                text = path.read_text(encoding="utf-8", errors="replace")[:MAX_INSTRUCTION_CHARS]
                if text.strip():
                    return text, name
        except OSError:
            continue
    return None


def iter_files(root: Path, max_files: int | None = MAX_FILES) -> Iterator[tuple[str, os.stat_result]]:
    # DirEntry caches metadata on Windows, avoiding a separate stat per file.
    pending = [(os.fspath(root), "")]
    count = 0
    while pending:
        directory, prefix = pending.pop()
        try:
            with os.scandir(directory) as entries:
                ordered = sorted(entries, key=lambda item: item.name)
        except OSError:
            continue
        children = []
        for entry in ordered:
            try:
                st = entry.stat(follow_symlinks=False)
            except OSError:
                continue
            rel = prefix + entry.name
            if stat.S_ISDIR(st.st_mode):
                if entry.name in IGNORED_DIRS or entry.name.startswith(".jevora"):
                    continue
                if os.name == "nt" and st.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
                    continue
                children.append((entry.path, rel + "/"))
            elif stat.S_ISREG(st.st_mode):
                yield rel, st
                count += 1
                if max_files is not None and count >= max_files:
                    return
        pending.extend(reversed(children))


@dataclass
class FileEntry:
    size: int
    mtime_ns: int
    sha1: str | None = None
    text: str | None = None
    binary: bool = False


@dataclass
class WorkspaceSnapshot:
    root: Path
    files: dict[str, FileEntry] = field(default_factory=dict)

    @classmethod
    def capture(cls, root: Path, with_content: bool = True) -> WorkspaceSnapshot:
        snap = cls(root=root)
        # Revert must distinguish new files from existing files beyond the search limit.
        snap.files = {rel: FileEntry(size=st.st_size, mtime_ns=st.st_mtime_ns)
                      for rel, st in iter_files(root, None)}
        if not with_content:
            return snap

        def read(rel: str) -> bytes | None:
            if not snap.files[rel].size:
                return b""
            try:
                with (root / rel).open("rb") as handle:
                    data = handle.read(MAX_TEXT_BYTES + 1)
                return data if len(data) <= MAX_TEXT_BYTES else None
            except OSError:
                return None

        names = [name for name, entry in snap.files.items() if entry.size <= MAX_TEXT_BYTES]
        total = 0
        # Bound outstanding reads and apply the text budget in stable path order.
        with ThreadPoolExecutor(max_workers=8) as pool:
            for start in range(0, len(names), 64):
                if total >= MAX_TOTAL_TEXT:
                    break
                batch = names[start:start + 64]
                results = pool.map(read, batch) if len(batch) >= 32 else map(read, batch)
                for rel, data in zip(batch, results, strict=True):
                    if data is None or total + len(data) > MAX_TOTAL_TEXT:
                        continue
                    entry = snap.files[rel]
                    entry.sha1 = hashlib.sha1(data, usedforsecurity=False).hexdigest()
                    entry.binary = is_binary(data[:8192])
                    if not entry.binary:
                        try:
                            entry.text = data.decode("utf-8")
                        except UnicodeDecodeError:
                            entry.binary = True
                        else:
                            total += len(data)
        return snap

    def changes(self) -> dict[str, list[str]]:
        """Cheap (size/mtime) comparison with the current workspace."""
        current = {rel: st for rel, st in iter_files(self.root, None)}
        added = sorted(set(current) - set(self.files))
        deleted = sorted(set(self.files) - set(current))
        modified = sorted(rel for rel in set(current) & set(self.files)
                          if current[rel].st_size != self.files[rel].size
                          or current[rel].st_mtime_ns != self.files[rel].mtime_ns)
        return {"added": added, "modified": modified, "deleted": deleted}

    def to_dict(self) -> dict[str, Any]:
        return {"root": str(self.root), "files": {k: [v.size, v.mtime_ns, v.sha1, v.binary] for k, v in
                                                  self.files.items()}}


def _read_text(path: Path) -> tuple[str | None, bool]:
    try:
        data = path.read_bytes()
    except OSError:
        return None, False
    if is_binary(data[:8192]):
        return None, True
    return data.decode("utf-8", "replace"), False


def unified_diff(snapshot: WorkspaceSnapshot, max_chars: int = 400_000, *,
                 paths: set[str] | None = None) -> tuple[str, dict[str, Any]]:
    """Diff the snapshot against the current workspace. Returns (diff text, stats)."""
    changes = snapshot.changes()
    if paths is not None:
        changes = {kind: [rel for rel in names if rel in paths] for kind, names in changes.items()}
    return _render_diff(snapshot, changes, lambda rel: _read_text(snapshot.root / rel), max_chars)


def _render_diff(
    snapshot: WorkspaceSnapshot, changes: dict[str, list[str]],
    read_text: Callable[[str], tuple[str | None, bool]], max_chars: int = 400_000,
) -> tuple[str, dict[str, Any]]:
    chunks: list[str] = []
    additions = deletions = 0
    files: list[str] = []
    for rel in sorted(changes["added"] + changes["modified"]):
        old = snapshot.files.get(rel)
        new_text, new_binary = read_text(rel)
        if old is not None and old.sha1 is not None and not new_binary and new_text is not None:
            digest = hashlib.sha1(new_text.encode("utf-8"), usedforsecurity=False).hexdigest()
            if digest == old.sha1 and old.text == new_text:
                continue  # touched, not changed
        files.append(rel)
        if new_binary or (old is not None and old.binary):
            chunks.append(f"Binary file {rel} changed\n")
            continue
        old_lines = (old.text or "").splitlines(keepends=True) if old is not None and old.text is not None else []
        if old is not None and old.text is None and not old.binary:
            chunks.append(f"File {rel} changed (too large to diff)\n")
            continue
        new_lines = (new_text or "").splitlines(keepends=True)
        diff = list(difflib.unified_diff(old_lines, new_lines, fromfile="/dev/null" if old is None else f"a/{rel}",
                                         tofile=f"b/{rel}", n=3))
        for line in diff:
            if line.startswith("+") and not line.startswith("+++"):
                additions += 1
            elif line.startswith("-") and not line.startswith("---"):
                deletions += 1
        chunks.append("".join(d if d.endswith("\n") else d + "\n\\ No newline at end of file\n" for d in diff))
    for rel in changes["deleted"]:
        old = snapshot.files[rel]
        files.append(rel)
        if old.text is None:
            chunks.append(f"Deleted file {rel}\n")
            continue
        old_lines = old.text.splitlines(keepends=True)
        deletions += len(old_lines)
        removed = difflib.unified_diff(old_lines, [], fromfile=f"a/{rel}", tofile="/dev/null", n=3)
        chunks.append("".join(d if d.endswith("\n") else d + "\n" for d in removed))
    text = "".join(chunks)
    truncated = len(text) > max_chars
    if truncated:
        text = text[:max_chars] + "\n…[diff truncated]\n"
    stats = {"files_changed": len(files), "additions": additions, "deletions": deletions, "files": files,
             "deleted_files": changes["deleted"], "truncated": truncated}
    return text, stats


def save_snapshot(snapshot: WorkspaceSnapshot, path: Path) -> None:
    """Persist a snapshot (gzip JSON) so a resumed run still diffs against its true starting point."""
    import gzip
    import json

    path.parent.mkdir(parents=True, exist_ok=True)
    data = {"root": str(snapshot.root), "files": {rel: [e.size, e.mtime_ns, e.sha1, e.text, e.binary]
                                                  for rel, e in snapshot.files.items()}}
    tmp = path.with_suffix(".tmp")
    with gzip.open(tmp, "wt", encoding="utf-8") as handle:
        json.dump(data, handle)
    os.replace(tmp, path)


def load_snapshot(path: Path) -> WorkspaceSnapshot | None:
    import gzip
    import json

    if not path.exists():
        return None
    try:
        with gzip.open(path, "rt", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError):
        return None
    snap = WorkspaceSnapshot(root=Path(data["root"]))
    for rel, (size, mtime_ns, sha1, text, binary) in data["files"].items():
        snap.files[rel] = FileEntry(size=size, mtime_ns=mtime_ns, sha1=sha1, text=text, binary=binary)
    return snap


def restore_snapshot(snapshot: WorkspaceSnapshot) -> dict[str, list[str]]:
    """Restore the workspace to the snapshot state (best effort, pre-run contents).

    Text files recorded in the snapshot are written back; files created after the
    snapshot are deleted. Binary contents were never captured, so changed/deleted
    binary files are reported as ``skipped`` (with their current sha1 untouched).
    Ignores the same directories snapshots ignore (.git, node_modules, …).
    """
    root = snapshot.root
    current = {rel for rel, _ in iter_files(root, None)}
    snap_rels = set(snapshot.files)
    restored: list[str] = []
    deleted: list[str] = []
    skipped: list[str] = []

    for rel in sorted(current - snap_rels):
        try:
            (root / rel).unlink()
            deleted.append(rel)
        except OSError:
            skipped.append(rel)

    for rel in sorted(snap_rels):
        entry = snapshot.files[rel]
        path = root / rel
        if entry.text is None:
            # binary or over-size: content was not captured, nothing to restore
            skipped.append(rel)
            continue
        current_text, is_bin = _read_text(path)
        if not is_bin and current_text == entry.text and path.exists():
            continue  # already at snapshot state
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(entry.text, encoding="utf-8", newline="")
            restored.append(rel)
        except OSError:
            skipped.append(rel)
    return {"restored": restored, "deleted": deleted, "skipped": skipped}


def _file_digest(path: Path) -> str | None:
    try:
        with path.open("rb") as handle:
            return hashlib.file_digest(handle, "sha256").hexdigest()
    except FileNotFoundError:
        return None


def run_revert_manifest(snapshot: WorkspaceSnapshot, paths: list[str]) -> dict[str, str | None]:
    """Record the exact post-run state for paths whose prior state can be restored."""
    guard = WorkspaceGuard(snapshot.root)
    manifest = {}
    for rel in paths:
        previous = snapshot.files.get(rel)
        if previous is not None and previous.text is None:
            continue
        try:
            path = guard.resolve(rel, for_write=True)
            if guard.relative(path) == rel:
                manifest[rel] = _file_digest(path)
        except (AppError, OSError):
            continue
    return manifest


def legacy_revert_manifest(
    snapshot: WorkspaceSnapshot, diff: str, stats: dict[str, Any],
) -> tuple[dict[str, str | None], list[str]]:
    """Verify an older diff against the snapshot and current files without replaying a patch."""
    paths = stats.get("files")
    if (not isinstance(paths, list) or not paths or not all(isinstance(rel, str) for rel in paths)
            or stats.get("truncated") or diff.endswith("\n…[diff truncated]\n")):
        raise Conflict("this run has no complete saved diff to verify for Revert")
    if not snapshot.root.is_dir():
        raise Conflict("the original workspace folder no longer exists")

    guard = WorkspaceGuard(snapshot.root)
    manifest: dict[str, str | None] = {}
    skipped = []
    current_text: dict[str, tuple[str | None, bool]] = {}
    changes: dict[str, list[str]] = {"added": [], "modified": [], "deleted": []}
    remaining = MAX_TOTAL_TEXT
    for rel in sorted(set(paths)):
        path = guard.resolve(rel, for_write=True)
        if guard.relative(path) != rel or "\n" in rel or "\r" in rel:
            raise Conflict("a saved path no longer identifies the original workspace file")
        previous = snapshot.files.get(rel)
        if path.exists():
            if not path.is_file() or path.stat().st_size > remaining:
                raise Conflict(f"{rel} cannot be verified against the saved diff")
            with path.open("rb") as handle:
                data = handle.read(remaining + 1)
            remaining -= len(data)
            if remaining < 0:
                raise Conflict("the saved change set is too large to verify")
            binary = is_binary(data[:8192])
            decoded = None if binary else data.decode("utf-8", "replace")
            current_text[rel] = (decoded, binary)
            changes["modified" if previous is not None else "added"].append(rel)
        elif previous is not None:
            data = None
            decoded = None
            changes["deleted"].append(rel)
        else:
            raise Conflict(f"{rel} is missing from the workspace. No files were reverted.")
        if previous is not None:
            before = previous.text.encode("utf-8") if previous.text is not None else None
            if before is None or hashlib.sha1(before, usedforsecurity=False).hexdigest() != previous.sha1:
                skipped.append(rel)
                continue
        if data is not None and (decoded is None or "\ufffd" in decoded):
            skipped.append(rel)
            continue
        manifest[rel] = hashlib.sha256(data).hexdigest() if data is not None else None

    current_diff, current_stats = _render_diff(snapshot, changes, current_text.__getitem__)
    if current_diff != diff or any(current_stats[key] != stats.get(key)
                                   for key in ("files", "deleted_files", "additions", "deletions")):
        raise Conflict("recorded files changed after this run. No files were reverted.")
    if not manifest:
        raise Conflict("the saved diff contains no files that can be safely restored")
    return manifest, skipped


def revert_run_files(snapshot: WorkspaceSnapshot, manifest: dict[str, str | None]) -> dict[str, list[str]]:
    """Verify the entire change set before applying any inverse changes."""
    from tempfile import NamedTemporaryFile

    if not snapshot.root.is_dir():
        raise Conflict("the original workspace folder no longer exists")
    guard = WorkspaceGuard(snapshot.root)
    pending = []
    for rel, expected in sorted(manifest.items()):
        previous = snapshot.files.get(rel)
        if previous is not None and previous.text is None:
            raise Conflict(f"the original contents of {rel} are unavailable")
        try:
            path = guard.resolve(rel, for_write=True)
            if guard.relative(path) != rel:
                raise Conflict(f"{rel} now points at a different file")
            current = _file_digest(path)
        except OSError as exc:
            raise Conflict(f"{rel} can no longer be read") from exc
        if current != expected:
            raise Conflict(f"{rel} changed after this run. No files were reverted.")
        pending.append((rel, path, previous, expected))

    report: dict[str, list[str]] = {"restored": [], "deleted": [], "skipped": []}
    for rel, path, previous, expected in pending:
        tmp = None
        try:
            if previous is None:
                if expected is not None:
                    path.unlink()
                    report["deleted"].append(rel)
                continue
            path.parent.mkdir(parents=True, exist_ok=True)
            with NamedTemporaryFile(dir=path.parent, delete=False) as handle:
                tmp = Path(handle.name)
                handle.write((previous.text or "").encode("utf-8"))
            os.replace(tmp, path)
            report["restored"].append(rel)
        except OSError:
            report["skipped"].append(rel)
        finally:
            if tmp is not None:
                tmp.unlink(missing_ok=True)
    return report
