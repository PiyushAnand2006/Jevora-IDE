"""Skill tool: the agent loads an installed skill's SKILL.md instructions on demand."""

from __future__ import annotations

import asyncio
from typing import Any

from backend.agents.skills import installed_skills, read_skill
from backend.agents.tools.base import Tool, ToolContext, ToolResult, schema


class UseSkill(Tool):
    name = "use_skill"
    description = ("Load an installed skill's instructions (SKILL.md) into context and follow them for the "
                   "current task. Call this whenever the task matches an installed skill.")
    permission = "skills.use"
    parameters = schema({"name": {"type": "string", "description": "Skill name (folder or frontmatter name)"},
                         "args": {"type": "string", "description": "Optional arguments for the skill"}},
                        ["name"])

    async def run(self, ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
        cache = getattr(ctx.extras.get("run_context"), "skill_cache", None)
        skills = await asyncio.to_thread(installed_skills, ctx.workspace, ctx.app.settings, cache)
        wanted = str(args["name"]).strip().lower().replace(" ", "-")
        match = next((s for s in skills if s.name == wanted), None)
        if match is None:
            installed = ", ".join(s.name for s in skills) or "none"
            return ToolResult(ok=False,
                              content=f"error: no skill named '{wanted}' is installed (installed: {installed})")
        content = await asyncio.to_thread(read_skill, match, str(args.get("args") or "") or None)
        ctx.emit("skill.used", {"name": match.name, "source": match.source})
        return ToolResult(content=content[:24_500])


class ListSkills(Tool):
    name = "list_skills"
    description = "Find installed skills by name or description. Load a match with use_skill."
    permission = "skills.use"
    parameters = schema({"query": {"type": "string", "description": "Optional keyword"}})

    async def run(self, ctx: ToolContext, args: dict[str, Any]) -> ToolResult:
        cache = getattr(ctx.extras.get("run_context"), "skill_cache", None)
        skills = await asyncio.to_thread(installed_skills, ctx.workspace, ctx.app.settings, cache)
        query = str(args.get("query") or "").strip().casefold()
        matches = [f"{s.name} ({s.source}) — {s.description}" for s in skills
                   if query in f"{s.name} {s.description}".casefold()]
        return ToolResult(content="\n".join(matches)[:24000] or "No matching skills.")


SKILL_TOOLS: list[Tool] = [ListSkills(), UseSkill()]
