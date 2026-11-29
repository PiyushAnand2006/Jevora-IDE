"""FastAPI application: lifespan, routers, CORS, static frontend.

Start with ``python -m uvicorn backend.main:app --reload`` and open http://127.0.0.1:8000.
"""

from __future__ import annotations

import secrets
import time
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager

import httpx
from fastapi import FastAPI, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from starlette.datastructures import Headers
from starlette.responses import PlainTextResponse
from starlette.types import ASGIApp, Receive, Scope, Send

from backend import __version__
from backend.api import (
    agents,
    artifacts,
    attachments,
    auth,
    browser_control,
    conversations,
    extras,
    mcp,
    projects,
    providers,
    runs,
    scheduled,
    skills,
    system,
    terminal,
    usage,
    vault,
    vms,
    workspace,
)
from backend.app_context import build_context
from backend.config import PROJECT_ROOT, Settings, get_settings
from backend.core.errors import install_error_handlers
from backend.core.logging import configure_logging, get_logger

log = get_logger(__name__)


class FrontendFiles(StaticFiles):
    """Static frontend with no-cache headers so edits show up immediately in dev."""

    async def get_response(self, path: str, scope: Scope) -> Response:
        response = await super().get_response(path, scope)
        response.headers.setdefault("Cache-Control", "no-cache")
        return response


class LocalConnectionGuard:
    def __init__(self, app: ASGIApp, settings: Settings) -> None:
        self.app = app
        self.key = settings.desktop_session_key
        self.origins = settings.cors_origins

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        kind = scope["type"]
        if kind not in ("http", "websocket"):
            await self.app(scope, receive, send)
            return
        headers = Headers(scope=scope)
        allowed = self.key is None or secrets.compare_digest(
            headers.get("x-jevora-desktop", "").encode("utf-8"),
            self.key.get_secret_value().encode("utf-8"),
        )
        if kind == "websocket":
            origin = headers.get("origin")
            same_origin = origin in {f"http://{headers.get('host')}", f"https://{headers.get('host')}"}
            if not allowed or (origin is not None and not same_origin and origin not in self.origins):
                await send({"type": "websocket.close", "code": 1008})
                return
        elif not allowed:
            await PlainTextResponse("Desktop session required", status_code=403)(scope, receive, send)
            return
        await self.app(scope, receive, send)


def create_app(settings: Settings | None = None,
               http_transport: httpx.AsyncBaseTransport | None = None) -> FastAPI:
    settings = settings or get_settings()

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        configure_logging(settings.log_level, settings.log_json)
        ctx = await build_context(settings, http_transport)
        app.state.ctx = ctx
        await ctx.start()
        log.info("Jevora IDE backend %s ready (auth_required=%s)", __version__, settings.auth_required)
        try:
            yield
        finally:
            await ctx.aclose()

    app = FastAPI(title="Jevora IDE API", version=__version__, lifespan=lifespan,
                  description="Agent-native, local-first IDE backend (IDE Coder).")
    app.state.settings = settings
    install_error_handlers(app)
    app.add_middleware(
        CORSMiddleware, allow_origins=settings.cors_origins, allow_credentials=True,
        allow_methods=["*"], allow_headers=["*"],
    )

    app.add_middleware(LocalConnectionGuard, settings=settings)

    @app.middleware("http")
    async def _metrics(request: Request, call_next: Callable[[Request], Awaitable[Response]]) -> Response:
        started = time.perf_counter()
        response = await call_next(request)
        ctx = getattr(request.app.state, "ctx", None)
        if ctx is not None and request.url.path.startswith("/api"):
            route = request.scope.get("route")
            path = getattr(route, "path", "unmatched")
            ctx.metrics.http_requests.labels(request.method, path, str(response.status_code)).inc()
        response.headers["X-Response-Time-Ms"] = f"{(time.perf_counter() - started) * 1000:.1f}"
        return response

    for module in (auth, providers, runs, conversations, agents, workspace, terminal, vms, vault, extras, mcp,
                   attachments, system, browser_control, scheduled, projects, usage, artifacts, skills):
        app.include_router(module.router)

    for url, relative in {
        "/vendor/monaco": "monaco-editor/min/vs",
        "/vendor/xterm": "@xterm/xterm",
        "/vendor/xterm-fit": "@xterm/addon-fit/lib",
    }.items():
        folder = PROJECT_ROOT / "node_modules" / relative
        if folder.is_dir() and not (settings.frontend_dir / url.lstrip("/")).is_dir():
            app.mount(url, StaticFiles(directory=folder))

    if settings.frontend_dir.exists():
        app.mount("/", FrontendFiles(directory=settings.frontend_dir, html=True), name="frontend")
    return app


app = create_app()
