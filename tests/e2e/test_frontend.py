"""MVP criterion 6: the real frontend, served by the backend at /, completes a Build run with no console
errors, shows expandable verification details, and the provider flow (add → list models → select) works."""

from __future__ import annotations

import re
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest

from backend.main import create_app
from tests.conftest import make_settings
from tests.integration.test_screen_control import _chromium_installed
from tests.support.scenarios import build_brain
from tests.support.servers import MockLLM, ThreadedServer

pytestmark = [pytest.mark.e2e, pytest.mark.playwright,
              pytest.mark.skipif(not _chromium_installed(), reason="playwright install chromium not run")]


@pytest.fixture
def live_app(tmp_path: Path) -> Iterator[str]:
    server = ThreadedServer(create_app(make_settings(tmp_path))).start()
    yield server.url
    server.stop()


def test_skills_and_connectors(live_app: str) -> None:
    from playwright.sync_api import Route, expect, sync_playwright

    def mock_github(route: Route) -> None:
        if route.request.method == "POST":
            route.fulfill(status=503, json={"detail": "Offline"})
        else:
            route.continue_()

    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        page = browser.new_page()
        page.goto(live_app + "/", wait_until="networkidle")
        page.fill("#agentInput", "Fix the calendar")
        page.set_viewport_size({"width": 390, "height": 800})
        page.click("#mobileNavBtn")
        page.click("#leftPluginsBtn")
        page.click("[data-extension=skills]")
        page.fill("#skillsFilter", "debug-fix")
        expect(page.locator("[data-skill]:visible")).to_have_count(1)
        page.click("[data-skill=debug-fix]")
        expect(page.locator("#agentInput")).to_have_value("Use the debug-fix skill. Fix the calendar")
        page.click("#sidebarToggleBtn")
        page.click(".tool-row[data-tool=mcp]")
        expect(page.locator("#sidebarToggleBtn")).to_have_attribute("aria-expanded", "false")
        page.click("#customMcp summary")
        page.fill("#mcpJson", '{"mcpServers":{"sample":{"command":"unused","disabled":true}}}')
        page.click("#mcpAdd")
        expect(page.locator("#mcpServers")).to_contain_text("sample")
        expect(page.locator("#mcpServers input")).not_to_be_checked()
        page.click("#mcpServers [data-act=delete]")
        expect(page.locator("#mcpServers")).not_to_contain_text("sample")

        page.route("**/api/mcp/servers", mock_github)
        github = page.locator("[data-connector]", has_text="GitHub").first
        github.locator("summary").click()
        github.locator("input").fill("sample-token")
        with page.expect_request("**/api/mcp/servers") as sent:
            github.locator("button").click()
        assert sent.value.post_data_json["headers"] == {
            "Authorization": "Bearer sample-token", "X-MCP-Readonly": "true",
        }
        expect(github.locator("input")).to_have_value("")
        expect(github.locator("button")).to_have_text("Try again")
        browser.close()


def test_task_drafts_and_failed_submission(live_app: str) -> None:
    from playwright.sync_api import Route, sync_playwright

    posts = []

    def reject_run(route: Route) -> None:
        if route.request.method == "POST":
            posts.append(route.request.post_data_json)
            route.fulfill(status=503, json={"detail": "Temporarily unavailable"})
        else:
            route.continue_()

    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        page = browser.new_page(viewport={"width": 390, "height": 760})
        page.route("**/api/runs", reject_run)
        page.goto(live_app + "/", wait_until="networkidle")
        editor = page.locator("#agentInput")
        page.press("#modeDropdownBtn", "ArrowDown")
        assert page.locator(".mode-dropdown-item:focus").get_attribute("aria-selected") == "true"
        page.keyboard.press("ArrowUp")
        page.keyboard.press("Enter")
        assert page.inner_text("#modeDropdownLabel") == "Build"
        editor.fill("calendar")
        for starter, mode in [("Build a feature", "Build"), ("Fix a bug", "Build"),
                              ("Write tests", "Build"), ("Review code", "Analysis")]:
            button = page.locator(".quick-chip", has_text=starter)
            assert button.evaluate("b => b.getBoundingClientRect().right <= innerWidth")
            button.click()
            assert page.inner_text("#modeDropdownLabel") == mode
            assert editor.input_value() == button.get_attribute("data-prompt") + "calendar"
        draft = editor.input_value()
        page.click("#modeDropdownBtn")
        page.click(".mode-dropdown-item[data-mode='build']")
        assert editor.input_value() == draft
        page.click("#commandsBtn")
        page.wait_for_selector("#commandPopover button")
        page.keyboard.press("Escape")
        assert page.locator("#commandPopover").is_hidden()
        editor.dispatch_event("keydown", {"key": "Enter", "isComposing": True})
        assert posts == []
        editor.press("Enter")
        page.wait_for_selector(".message-bubble [role=alert]")
        assert len(posts) == 1 and posts[0]["mode"] == "build"
        assert posts[0]["text"] == editor.input_value() == draft
        assert page.locator("#sendBtn").is_enabled()
        assert page.locator(".quick-chip").first.is_hidden()
        browser.close()


def test_answer_code_copy_and_branding(live_app: str) -> None:
    from playwright.sync_api import sync_playwright

    snippet = 'print("<button>")'
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        page = browser.new_page(viewport={"width": 390, "height": 760})
        page.add_init_script("""Object.defineProperty(navigator, 'clipboard', {
          value: {writeText: async text => { window.copied = text; }}
        })""")
        page.route("**/api/runs", lambda route: route.fulfill(json={
            "id": "sample", "status": "done", "final_output": f"Use this snippet.\n\n```python\n{snippet}\n```",
        }) if route.request.method == "POST" else route.continue_())
        page.goto(live_app + "/", wait_until="networkidle")
        assert page.locator(".sidebar-logo").text_content().strip() == "Jevora"
        page.fill("#agentInput", "Show me an example")
        page.click("#sendBtn")
        page.click("[data-copy-code]")
        assert page.evaluate("window.copied") == snippet
        assert page.inner_text(".code-heading span") == "python"
        assert not page.locator(".answer-code code button").count()
        browser.close()


def test_frontend_build_run_and_provider_flow(live_app: str, mock_llm_session: MockLLM) -> None:
    from playwright.sync_api import sync_playwright

    mock_llm_session.models = ["mock-mini", "mock-pro"]
    mock_llm_session.required_key = None
    brain, _ = build_brain()
    brain.install(mock_llm_session)
    console_errors: list[str] = []
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        page = browser.new_page(viewport={"width": 1440, "height": 900})
        page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
        page.on("pageerror", lambda err: console_errors.append(f"pageerror: {err}"))
        page.goto(live_app + "/", wait_until="networkidle")
        assert page.title() == "Jevora"

        # ---- provider flow: add custom provider → list models → select one
        page.click("#currentModelBadge")
        page.click("#addProviderBtn")
        page.click("#customProviderBtn")
        page.fill("#providerNameInput", "Mock Server")
        page.fill("#providerBaseUrlInput", mock_llm_session.base_url)
        page.fill("#providerApiKeyInput", "sk-test-frontend-key-123")
        page.click("#providerSaveBtn")
        page.wait_for_selector(".saved-provider-item .sp-name:text('Mock Server')")
        page.click(".saved-provider-item:has-text('Mock Server')")
        page.wait_for_selector(".provider-model-item:text('mock-pro')")
        assert sorted(page.locator(".provider-model-item").all_inner_texts()) == ["mock-mini", "mock-pro"]
        page.click(".provider-model-item:text('mock-pro')")
        assert "mock-pro" in page.inner_text("#currentModelBadge")
        stored: Any = page.evaluate("localStorage.getItem('jevora_providers')")
        assert "sk-test-frontend-key" not in stored  # keys are never kept in the browser
        # back to Auto so the Decision Engine routes models by task type
        page.click("#currentModelBadge")
        page.click(".model-list-item[data-model='auto']")

        # ---- Build-mode run, rendered live (select the Build workflow mode first)
        page.click("#modeDropdownBtn")
        page.click(".mode-dropdown-item[data-mode='build']")
        page.wait_for_timeout(300)
        page.fill("#agentInput", "Create calc.py with add(a, b) and pytest tests")
        page.click("#sendBtn")
        page.wait_for_selector(".message-bubble.agent .run-status-chip.done", state="attached", timeout=90_000)
        verification = page.locator(".message-bubble.agent .run-verification")
        verification.wait_for(state="visible", timeout=15_000)
        assert verification.get_attribute("open") is None
        assert page.locator(".run-meta-row").is_hidden()
        page.locator(".run-file-chip", has_text="test_calc.py").wait_for()
        verification.locator(":scope > summary").click()
        assert page.locator(".run-meta-row").is_visible()
        assert "pytest" in verification.inner_text()
        line = verification.locator(".decision-line").inner_text()
        assert re.search(r"done · \S+ \(\d+% confidence\)", line), line
        output = page.inner_text(".message-bubble.agent .final-output")
        assert "Changed files" not in output and "Verification" not in output
        tree_roles = page.locator(".message-bubble.agent .tree-node .tn-role").all_text_contents()
        assert {"router", "planner", "coder"} <= set(tree_roles)
        assert "2 tests passed." in page.inner_text(".message-bubble.agent .final-output")

        # ---- drawers render live data without errors (open the tools panel first:
        # it starts collapsed and intercepts clicks on the tool rows otherwise)
        page.click("#sidebarToggleBtn")
        page.wait_for_timeout(300)
        page.click(".tool-row[data-tool='files']")
        page.wait_for_selector(".file-tree .ft-item[data-path='calc.py']")
        page.click(".file-tree .ft-item[data-path='calc.py']")
        page.wait_for_selector("#fileViewer pre")
        assert "def add" in page.inner_text("#fileViewer pre")
        page.click("#drawerCloseBtn")
        page.click(".tool-row[data-tool='mcp']")
        page.locator("summary", has_text="System tools").click()
        assert "Decision & Verifier Engine" in page.inner_text("#drawerBody")
        page.click("#drawerCloseBtn")
        page.click(".tool-row[data-tool='plugins']")
        page.wait_for_selector("input.toggle-input[data-id='iterative_tester']")
        page.click("#drawerCloseBtn")
        page.click("#historyBtn")
        page.wait_for_selector("#historyList .conversation-row")
        assert "Create calc.py" in page.inner_text("#historyList")
        page.click("#historyList .conversation-row")
        page.wait_for_selector("#conversationContext")
        assert "Create calc.py" in page.inner_text("#streamContainer .message-bubble.user")
        assert "2 tests passed." in page.inner_text("#streamContainer .message-bubble.agent")
        # the inline action strip was replaced by per-row ⋯ menus: the context bar
        # shows only the title/hint, and the composer stays editable
        assert page.locator("#conversationContext").is_visible()
        assert page.locator("#agentInput").is_editable()
        page.locator(".run-file-chip", has_text="test_calc.py").click()
        page.locator(".editor-tab-name", has_text="test_calc.py").wait_for()
        page.click("#editorToggleBtn")
        page.click("#vmPill")
        page.wait_for_selector("#vmCreate")
        page.click("#drawerCloseBtn")
        assert page.inner_text("#agentCountBadge") == "0"
        browser.close()
    # the boot session probe intentionally 401s when no session cookie exists
    # (local mode) - browser resource-failure logs are not app errors
    real_errors = [e for e in console_errors if not e.startswith("Failed to load resource")]
    assert real_errors == [], real_errors
