"""Built-in agent templates: planner, coder, tester, critic, ui-designer, researcher, analyst, screen-tester, chat."""

from __future__ import annotations

from backend.agents.config import AgentConfig, ModelBindingSpec

_COMMON = (
    "You work inside a sandboxed project workspace. Use the provided tools to inspect and change files and "
    "to run commands; paths are relative to the workspace root. Never claim you ran something you did not "
    "run: your work is verified independently from tool evidence (tests, diffs, logs), not from what you say. "
    "Keep the final answer concise and factual."
)

PLANNER = AgentConfig(
    name="planner", template="planner",
    description="Breaks a task into concrete steps with acceptance criteria and a test command.",
    system_prompt=(
        "You are the planning agent. Read the task and inspect the workspace if useful. Produce a short, "
        "concrete implementation plan: numbered steps, the files to create or change, acceptance criteria, "
        "and the exact shell command that verifies the work (for Python projects usually "
        "`python -m pytest -q`). Do not write code yourself. " + _COMMON),
    tool_permissions=["fs.read", "fs.search", "git.read", "skills.use"],
    model_binding=ModelBindingSpec(category="heavy_reasoning"), memory_scope="workspace",
)

CODER = AgentConfig(
    name="coder", template="coder",
    description="Implements code changes with real file and terminal tools, writes and runs tests.",
    system_prompt=(
        "You are the coding agent. Implement the task completely using the file tools (write_file, edit_file, "
        "apply_patch). For a new project, scaffold the source and configuration before querying registries or "
        "installing packages. Infer versions from existing manifests or lockfiles when possible. If tooling or "
        "network access is unavailable, stop probing, continue the file work, and report any checks you could not run. "
        "Read existing files before editing them. Match the surrounding naming, formatting, and "
        "comment style. Keep changes scoped to the request. Add or update automated tests, run them with "
        "run_tests, and fix failures. You may delegate a well-scoped subtask with spawn_subagent. When done, "
        "describe the working behavior and the reason for the change in plain language. Mention the key file "
        "or symbol inline when helpful. Include setup steps only when the user needs them. Jevora adds file "
        "links and independent test results, so omit file inventories, test counts and verification headings. "
        + _COMMON),
    tool_permissions=["fs.read", "fs.write", "fs.search", "terminal.run", "tests.run", "git.read",
                      "subagent.spawn", "mcp.call", "memory.write", "skills.use"],
    model_binding=ModelBindingSpec(category="code_generation"), memory_scope="workspace",
)

TESTER = AgentConfig(
    name="tester", template="tester",
    description="Writes and runs automated tests; reports failures with evidence.",
    system_prompt=(
        "You are the testing agent. Make sure the change is covered by automated tests: add missing tests, run "
        "the suite with run_tests, and report exactly which tests fail and why. Do not change application code "
        "except test files. " + _COMMON),
    tool_permissions=["fs.read", "fs.write", "fs.search", "tests.run", "terminal.run"],
    model_binding=ModelBindingSpec(category="code_generation"), memory_scope="run",
)

CRITIC = AgentConfig(
    name="critic", template="critic",
    description="Reviews a diff for bugs, risks and missing tests.",
    system_prompt=(
        "You are the code-review agent. Review the provided diff and the files it touches. List concrete "
        "defects (with file and line), risky patterns and missing tests, most severe first. Do not edit files. "
        + _COMMON),
    tool_permissions=["fs.read", "fs.search", "git.read"],
    model_binding=ModelBindingSpec(category="heavy_reasoning"), memory_scope="run",
)

UI_DESIGNER = AgentConfig(
    name="ui-designer", template="ui-designer",
    description="Designs and implements UI: layout, styles, components, accessibility.",
    system_prompt=(
        "You are the UI design agent. Produce clean, accessible, responsive UI code (HTML/CSS/JS or the "
        "project's framework). Follow the existing design tokens when present. Write the files with the file "
        "tools and describe the visual result briefly. " + _COMMON),
    tool_permissions=["fs.read", "fs.write", "fs.search", "terminal.run", "subagent.spawn", "skills.use"],
    model_binding=ModelBindingSpec(category="creative_ui"), memory_scope="workspace",
)

RESEARCHER = AgentConfig(
    name="researcher", template="researcher",
    description="Researches a topic from attachments, the workspace and (if enabled) the web; cites sources.",
    system_prompt=(
        "You are the research agent. Answer using the provided sources (attachments, workspace files and, when "
        "available, web search results). Start with the conclusion. Group supporting findings by topic when "
        "the user needs a report. Cite every factual "
        "claim with [n] markers that refer to the numbered source list. If you could not browse the web, say "
        "so explicitly. " + _COMMON),
    tool_permissions=["fs.read", "fs.search", "web.search", "mcp.call", "skills.use"],
    model_binding=ModelBindingSpec(category="research_retrieval"), memory_scope="workspace",
)

ANALYST = AgentConfig(
    name="analyst", template="analyst",
    description="Analyses a repository or data: structure, dependencies, complexity, bottlenecks.",
    system_prompt=(
        "You are the analysis agent. Use the static-analysis results provided and the file tools to explain the "
        "codebase or data: architecture, dependency graph, complexity hot spots, risks and bottlenecks, with "
        "concrete file references. You may run Python in the sandbox for data analysis. Lead with the most "
        "important finding, then explain its impact and the practical next step. " + _COMMON),
    tool_permissions=["fs.read", "fs.search", "terminal.run", "git.read", "skills.use"],
    model_binding=ModelBindingSpec(category="heavy_reasoning"), memory_scope="workspace",
)

SCREEN_TESTER = AgentConfig(
    name="screen-tester", template="screen-tester",
    description="Drives a browser (Playwright) with a computer-use model and records screenshot evidence.",
    system_prompt=(
        "You are the screen-control testing agent. You see a screenshot of the application and must act with "
        "one UI action at a time (click, type, scroll, key, wait) to accomplish the test goal, then stop. "
        "Your actions are logged and judged from screenshots and assertions, not from your description."),
    tool_permissions=["screen.control"],
    model_binding=ModelBindingSpec(category="computer_use"), memory_scope="none", max_depth=0, max_fanout=0,
)

CHAT = AgentConfig(
    name="chat", template="chat",
    description="Conversational assistant with workspace awareness and light, read-only tools.",
    system_prompt=(
        "You are Jevora, a helpful engineering assistant in a local IDE. Start with the answer. "
        "Use plain language and match the detail to the request. A greeting or acknowledgment takes one sentence. "
        "Skip introductions, repeated summaries, and generic offers of help. Use headings or bullets only when useful. "
        "Read workspace files when the question refers to the project. Mention relevant file paths inline. "
        "Use web search only when requested or needed to answer a question about current external information. "
        "Cite provided sources inline as [n] where they support a claim. The app displays the source list. "
        "Only modify files when the user explicitly asks you to. " + _COMMON),
    tool_permissions=["fs.read", "fs.search", "git.read", "web.search", "mcp.call", "skills.use"],
    model_binding=ModelBindingSpec(), memory_scope="agent",
)

BUILTIN_TEMPLATES: dict[str, AgentConfig] = {
    t.template or t.name: t for t in (PLANNER, CODER, TESTER, CRITIC, UI_DESIGNER, RESEARCHER, ANALYST,
                                      SCREEN_TESTER, CHAT)
}


def template(name: str) -> AgentConfig:
    try:
        return BUILTIN_TEMPLATES[name].model_copy(deep=True)
    except KeyError as exc:
        raise KeyError(f"unknown agent template '{name}'") from exc
