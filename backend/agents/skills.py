"""Agent skills: SKILL.md packages the agent loads on demand (ZCode/Claude convention).

Project skills override global and bundled skills. See docs/PLUGINS.md.

A skill is YAML frontmatter (``name``, ``description``) plus a markdown body of
instructions. The body may reference helper scripts next to SKILL.md; the agent
runs those with its terminal tool. Loading a skill injects its instructions so
the agent follows them for the current task.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING

from backend.core.logging import get_logger

if TYPE_CHECKING:
    from backend.config import Settings

log = get_logger(__name__)

SKILL_FILE = "SKILL.md"
PROJECT_SKILLS_DIR = Path(".jevora") / "skills"
BUILTIN_DIR = Path(__file__).with_name("builtin_skills")
MAX_SKILL_BODY_CHARS = 24_000


@dataclass
class SkillInfo:
    name: str
    description: str
    source: str  # builtin | global | project
    path: Path


def _parse_frontmatter(text: str) -> tuple[dict[str, str], str]:
    """Minimal frontmatter: lines between the first two ``---`` fences, ``key: value``."""
    if not text.startswith("---"):
        return {}, text
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        return {}, text
    meta: dict[str, str] = {}
    index = 1
    while index < len(lines) and lines[index].strip() != "---":
        key, _, value = lines[index].partition(":")
        if key.strip().lower() in ("name", "description"):
            meta[key.strip().lower()] = value.strip().strip("\"'")
        index += 1
    if index >= len(lines):
        return {}, text  # no closing fence — treat as no frontmatter
    return meta, "\n".join(lines[index + 1:]).strip()


def _parse_skill(path: Path, source: str) -> SkillInfo | None:
    meta, body = _parse_skill_text(path)
    if not body.strip():
        return None
    name = (meta.get("name") or path.parent.name).strip().lower().replace(" ", "-")
    description = meta.get("description") or ""
    if not description:
        for line in body.splitlines():
            if line.strip() and not line.startswith("#"):
                description = line.strip()
                break
    if not name.replace("-", "").replace("_", "").isalnum():
        return None
    return SkillInfo(name=name[:64], description=description[:300], source=source, path=path)


def extra_skills_dir(settings: Settings) -> Path | None:
    # A hosted server must never infer shared skills from the service account's home.
    if settings.desktop_session_key and not settings.auth_required:
        try:
            linked = (settings.data_dir / "skills-folder.txt").read_text(encoding="utf-8").strip()
            if linked and Path(linked).is_absolute():
                return Path(linked)
        except (OSError, UnicodeError):
            pass
        return settings.global_skills_dir or Path.home() / ".agents" / "skills"
    return settings.global_skills_dir


SkillCache = dict[Path, tuple[tuple[int, int, int], SkillInfo | None]]


def installed_skills(workspace: Path, settings: Settings, cache: SkillCache | None = None) -> list[SkillInfo]:
    return discover_skills(workspace, settings.data_dir / "skills", extra_dir=extra_skills_dir(settings),
                           builtin_dir=BUILTIN_DIR, cache=cache)


def discover_skills(workspace: Path, global_dir: Path, *, extra_dir: Path | None = None,
                    builtin_dir: Path | None = None, cache: SkillCache | None = None) -> list[SkillInfo]:
    """Last definition wins. A project cannot redirect discovery outside its root."""
    found: dict[str, SkillInfo] = {}
    for source, base in (("builtin", builtin_dir), ("global", extra_dir), ("global", global_dir),
                         ("project", workspace / ".agents" / "skills"), ("project", workspace / PROJECT_SKILLS_DIR)):
        if base is None:
            continue
        try:
            root = base.resolve(strict=True)
            if source == "project" and not root.is_relative_to(workspace.resolve()):
                continue
            entries = sorted(base.iterdir())
        except (OSError, RuntimeError):
            continue
        for entry in entries:
            skill_md = entry / SKILL_FILE
            try:
                if not skill_md.is_file() or not skill_md.resolve(strict=True).is_relative_to(root):
                    continue
                if cache is None:
                    info = _parse_skill(skill_md, source)
                else:
                    stat = skill_md.stat()
                    stamp = (stat.st_mtime_ns, stat.st_size, stat.st_ino)
                    cached = cache.get(skill_md)
                    if cached and cached[0] == stamp:
                        info = cached[1]
                    else:
                        info = _parse_skill(skill_md, source)
                        cache[skill_md] = (stamp, info)
            except (OSError, RuntimeError):
                continue
            if info is not None:
                found[info.name] = info
    return sorted(found.values(), key=lambda s: s.name)


def read_skill(info: SkillInfo, args: str | None = None) -> str:
    """The skill's instructions, ready to follow; scripts run from its folder."""
    _, body = _parse_skill_text(info.path)
    body = body[:MAX_SKILL_BODY_CHARS]
    header = f"Skill '{info.name}' ({info.source})"
    if args:
        header += f" — arguments: {args}"
    return (f"{header}\n\nUse the relevant instructions for this task within your tool permissions. "
            f"Inspect any helper scripts before running them.\n\n{body}\n\nSkill directory: {info.path.parent}")


def _parse_skill_text(path: Path) -> tuple[dict[str, str], str]:
    try:
        with path.open(encoding="utf-8-sig", errors="replace") as stream:
            text = stream.read(MAX_SKILL_BODY_CHARS + 4096)
    except OSError:
        return {}, ""
    return _parse_frontmatter(text)
