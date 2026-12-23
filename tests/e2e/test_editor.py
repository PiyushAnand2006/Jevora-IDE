"""E2E: the workspace editor (tabs + save) and the @-mention popover work against the served frontend."""

from __future__ import annotations

from collections.abc import Iterator
from pathlib import Path

import pytest

from backend.main import create_app
from tests.conftest import make_settings
from tests.integration.test_screen_control import _chromium_installed
from tests.support.servers import ThreadedServer

pytestmark = [pytest.mark.e2e, pytest.mark.playwright,
              pytest.mark.skipif(not _chromium_installed(), reason="playwright install chromium not run")]


@pytest.fixture
def live_app(tmp_path: Path) -> Iterator[tuple[str, Path]]:
    server = ThreadedServer(create_app(make_settings(tmp_path))).start()
    yield server.url, tmp_path / "workspace"
    server.stop()


@pytest.mark.parametrize("fallback", [False, True])
def test_editor_open_edit_save_and_mentions(live_app: tuple[str, Path], fallback: bool) -> None:
    from playwright.sync_api import sync_playwright

    base, workspace = live_app
    original = b"print('default')\n"
    (workspace / "hello.py").write_bytes(original)
    console_errors: list[str] = []
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        page = browser.new_page(viewport={"width": 1440, "height": 900})
        page.on("pageerror", lambda e: console_errors.append(str(e)))
        if fallback:
            page.route("**/vendor/monaco/loader.js", lambda route: route.abort())
        project = page.request.post(base + "/api/projects", data={"name": "Editor test"}).json()
        root = Path(project["root_path"])
        (root / "hello.py").write_bytes(b"print('project')\n")
        large = b"x" * (2 * 1024 * 1024 + 1)
        (root / "large.txt").write_bytes(large)
        page.goto(base + "/index.html", wait_until="domcontentloaded")
        page.wait_for_function("typeof window.jevoraOpenEditor === 'function'")
        page.evaluate("""id => {
            localStorage.setItem('jevora_active_project:usr_local', JSON.stringify({id}));
        }""", project["id"])
        page.click("#editorToggleBtn")
        page.get_by_role("button", name="hello.py").click()
        editor = page.locator("#editorHost .editor-fallback" if fallback else "#editorHost .monaco-editor")
        editor.wait_for()
        editor.click()
        page.keyboard.press("Control+End")
        page.keyboard.insert_text("# touched")
        with page.expect_response(
            lambda res: res.request.method == "PUT" and "/api/workspace/file" in res.url
        ) as saved:
            page.keyboard.press("Control+s")
        assert saved.value.ok
        assert "workspace=" + project["id"] in saved.value.url
        assert b"touched" in (root / "hello.py").read_bytes()
        assert (workspace / "hello.py").read_bytes() == original

        page.get_by_role("button", name="large.txt").click()
        page.get_by_text("large.txt is too large to edit", exact=False).wait_for()
        assert not page.locator(".editor-tab-name").filter(has_text="large.txt").count()
        assert (root / "large.txt").read_bytes() == large

        assert page.get_attribute("#editorToggleBtn", "aria-pressed") == "true"
        page.click(".left-nav-highlight")
        assert page.get_attribute("#editorToggleBtn", "aria-pressed") == "false"
        page.click("#agentInput")
        page.type("#agentInput", "please fix @")
        page.locator("#mentionPopover").get_by_text("hello.py", exact=True).first.wait_for()
        page.keyboard.press("Enter")
        assert "@hello.py" in page.input_value("#agentInput")
        browser.close()
    assert not console_errors, console_errors
