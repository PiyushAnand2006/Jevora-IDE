"""Installed skills (SKILL.md packages) the agent can load with use_skill."""

from __future__ import annotations

import asyncio
from typing import Any

from fastapi import APIRouter

from backend.agents.skills import PROJECT_SKILLS_DIR, extra_skills_dir, installed_skills
from backend.api.deps import Ctx, CurrentUser
from backend.api.workspace import guard_for_id

router = APIRouter(prefix="/api/skills", tags=["skills"])


@router.get("")
async def list_skills(user: CurrentUser, ctx: Ctx, workspace: str | None = None) -> dict[str, Any]:
    root = (await guard_for_id(ctx, user, workspace)).root
    global_dir = ctx.settings.data_dir / "skills"
    extra = extra_skills_dir(ctx.settings)
    skills = await asyncio.to_thread(installed_skills, root, ctx.settings)
    return {"global_dir": str(global_dir),
            "extra_dir": str(extra) if extra else None,
            "extra_available": bool(extra and extra.is_dir()),
            "can_link": bool(ctx.settings.desktop_session_key and not ctx.settings.auth_required),
            "project_dir": str(root / PROJECT_SKILLS_DIR),
            "skills": [{"name": s.name, "description": s.description, "source": s.source, "path": str(s.path)}
                       for s in skills]}
