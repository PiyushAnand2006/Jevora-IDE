"""Background run executor: bounded concurrency, per-user round-robin fairness, cancel, recovery."""

from __future__ import annotations

import asyncio
import contextlib
from collections import deque
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from datetime import UTC
from pathlib import Path
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from backend.core.events import TERMINAL_STATUSES, EventBus
from backend.core.logging import correlation, get_logger
from backend.core.metrics import Metrics
from backend.db.models import EscalationRequest, Run, Workspace
from backend.orchestrator.recorder import RunRecorder

log = get_logger(__name__)

RESUMABLE_STATUSES = ("queued", "planning", "running", "verifying", "awaiting_user")


@dataclass
class RunHandle:
    run_id: str
    user_id: str
    recorder: RunRecorder
    resume: Any = None  # None = fresh start; "restart" = resume from checkpoint; dict = escalation answer
    cancel_event: asyncio.Event = field(default_factory=asyncio.Event)

    @property
    def cancelled(self) -> bool:
        return self.cancel_event.is_set()


Runner = Callable[[RunHandle], Awaitable[None]]
CancelHook = Callable[[str], Awaitable[None]]


class RunExecutor:
    def __init__(self, sessions: async_sessionmaker[AsyncSession], events: EventBus, max_concurrent: int,
                 metrics: Metrics | None = None, *, workspace_root: Path) -> None:
        self.workspace_root = workspace_root
        self.sessions = sessions
        self.events = events
        self.metrics = metrics
        self.max_concurrent = max(1, max_concurrent)
        self.runner: Runner | None = None
        self.cancel_hooks: list[CancelHook] = []
        self.finish_hooks: list[Callable[[str], Awaitable[None]]] = []
        self._pending: dict[str, deque[tuple[str, Any]]] = {}
        self._rr: deque[str] = deque()
        self._active_by_user: dict[str, int] = {}
        self._last_served: dict[str, int] = {}
        self._serve_counter = 0
        self._wake = asyncio.Event()
        self._slots = asyncio.Semaphore(self.max_concurrent)
        self._tasks: dict[str, asyncio.Task[None]] = {}
        self._handles: dict[str, RunHandle] = {}
        self._dispatcher: asyncio.Task[None] | None = None
        self._stopping = False
        # per-workspace exclusivity: concurrent runs in one workspace would
        # otherwise interleave their per-run diffs (see DECISIONS D28)
        self._busy_ws: set[Path] = set()
        self._run_ws: dict[str, Path] = {}

    # ------------------------------------------------------------------ lifecycle
    async def start(self) -> None:
        if self._dispatcher is None:
            self._dispatcher = asyncio.create_task(self._dispatch_loop(), name="run-dispatcher")

    async def stop(self) -> None:
        """Shutdown: stop dispatching and interrupt active runs, leaving their status for recovery."""
        self._stopping = True
        if self._dispatcher is not None:
            self._dispatcher.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._dispatcher
        tasks = list(self._tasks.values())
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)

    async def recover(self) -> list[str]:
        """Resubmit runs that were in flight when the process stopped (resume from checkpoint).

        Runs that have been sitting in a resumable state for too long are failed instead:
        the app was closed mid-run and never finished them, so resuming a day-old zombie
        would keep a dead conversation 'live' forever and block its deletion."""
        from datetime import timedelta

        from backend.core.ids import utcnow
        stale_before = utcnow() - timedelta(minutes=40)
        async with self.sessions() as session:
            rows = await session.execute(
                select(Run.id, Run.user_id, Run.status, Run.created_at, Run.started_at)
                .where(Run.status.in_(RESUMABLE_STATUSES))
                .order_by(Run.created_at))
            items = rows.all()
        resumed: list[str] = []
        expired: list[tuple[str, str]] = []
        for run_id, user_id, status, created_at, started_at in items:
            stamp = started_at or created_at
            if stamp is not None and stamp.tzinfo is None:
                stamp = stamp.replace(tzinfo=UTC)
            if stamp is not None and stamp < stale_before:
                expired.append((run_id, user_id))
                continue
            resume: Any = None if status == "queued" else "restart"
            if status == "queued" and started_at is not None:
                # A previously started run can be queued behind another workspace owner.
                async with self.sessions() as session:
                    answer = await session.scalar(select(EscalationRequest).where(
                        EscalationRequest.run_id == run_id, EscalationRequest.kind == "decision",
                    ).order_by(EscalationRequest.created_at.desc()).limit(1))
                resume = "restart"
                if answer and answer.status == "resolved":
                    resume = {"escalation_id": answer.id, "kind": answer.kind,
                              "choice": answer.resolved_choice, "message": answer.resolved_message or ""}
            self.submit(run_id, user_id, resume=resume)
            resumed.append(run_id)
        for run_id, user_id in expired:
            recorder = RunRecorder(self.sessions, self.events, run_id, user_id, self.metrics)
            try:
                await recorder.cancel_open_calls("run expired")
                await recorder.set_status("failed", error="the app was closed before this run finished",
                                          cancelled=True)
            except Exception:
                log.exception("could not expire stale run %s", run_id)
        if resumed:
            log.info("recovered %d in-flight runs", len(resumed))
        if expired:
            log.info("expired %d stale runs that never finished before the last shutdown", len(expired))
        return resumed

    # ------------------------------------------------------------------ submit / cancel
    def submit(self, run_id: str, user_id: str, resume: Any = None) -> None:
        # A decision may arrive before the interrupted task releases its workspace.
        if run_id in self._tasks and not isinstance(resume, dict):
            return
        if any(run_id == r for q in self._pending.values() for r, _ in q):
            return
        queue = self._pending.setdefault(user_id, deque())
        queue.append((run_id, resume))
        if user_id not in self._rr:
            self._rr.append(user_id)
        self._wake.set()

    def is_active(self, run_id: str) -> bool:
        return run_id in self._tasks or any(run_id == r for q in self._pending.values() for r, _ in q)

    def handle(self, run_id: str) -> RunHandle | None:
        return self._handles.get(run_id)

    @property
    def active_count(self) -> int:
        return len(self._tasks)

    @property
    def queued_count(self) -> int:
        return sum(len(q) for q in self._pending.values())

    async def cancel(self, run_id: str) -> bool:
        for user, queue in list(self._pending.items()):
            for item in list(queue):
                if item[0] == run_id:
                    queue.remove(item)
                    if not queue:
                        self._pending.pop(user, None)
                        with contextlib.suppress(ValueError):
                            self._rr.remove(user)
        handle = self._handles.get(run_id)
        if handle is not None:
            handle.cancel_event.set()
        for hook in self.cancel_hooks:
            try:
                await hook(run_id)
            except Exception:
                log.exception("cancel hook failed for %s", run_id)
        task = self._tasks.get(run_id)
        if task is not None:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await asyncio.wait_for(asyncio.shield(task), timeout=15)
        return True

    # ------------------------------------------------------------------ internals
    def _user_key(self, user: str) -> tuple[int, int]:
        return (self._active_by_user.get(user, 0), self._last_served.get(user, -1))

    async def _workspace_of(self, run_id: str) -> Path:
        """Cached workspace lookup for dispatch-time exclusivity checks."""
        if run_id in self._run_ws:
            return self._run_ws[run_id]
        async with self.sessions() as session:
            root = await session.scalar(select(Workspace.root_path).join(Run, Run.workspace_id == Workspace.id)
                                        .where(Run.id == run_id, Workspace.user_id == Run.user_id))
        # Default and explicitly selected projects can point at the same directory.
        ws = Path(root or self.workspace_root)
        with contextlib.suppress(OSError, RuntimeError):
            ws = await asyncio.to_thread(ws.resolve)
        self._run_ws[run_id] = ws
        return ws

    async def _dispatch_loop(self) -> None:
        while True:
            await self._wake.wait()
            self._wake.clear()
            while self._rr:
                # Acquire BEFORE selecting: a run is only picked when a slot is
                # actually free, so later-arriving fairer candidates can win.
                await self._slots.acquire()
                if self._stopping:
                    self._slots.release()
                    return
                # Fair share: the user with the fewest active runs goes first; ties go to whoever
                # was served least recently, so one user's backlog cannot starve another's. A user
                # whose head run waits on a busy workspace is skipped so other users keep moving.
                picked: tuple[str, str, Any] | None = None
                for user in sorted(self._rr, key=self._user_key):
                    queue = self._pending.get(user)
                    if not queue:
                        # stale: cancelled while queued — prune and keep scanning
                        self._pending.pop(user, None)
                        with contextlib.suppress(ValueError):
                            self._rr.remove(user)
                        continue
                    run_id, resume = queue[0]
                    ws = await self._workspace_of(run_id)
                    if ws in self._busy_ws:
                        continue  # workspace busy: defer this user's head run
                    picked = (user, run_id, resume)
                    break
                if picked is None:
                    self._slots.release()
                    break  # everything queued waits on a busy workspace; wake on release
                user, run_id, resume = picked
                queue = self._pending.get(user)
                if not queue or queue[0][0] != run_id:  # cancelled while we checked
                    self._slots.release()
                    continue
                queue.popleft()
                if queue:
                    self._rr.append(user)
                else:
                    self._pending.pop(user, None)
                    with contextlib.suppress(ValueError):
                        self._rr.remove(user)
                self._serve_counter += 1
                self._last_served[user] = self._serve_counter
                self._active_by_user[user] = self._active_by_user.get(user, 0) + 1
                self._busy_ws.add(self._run_ws[run_id])
                handle = RunHandle(run_id=run_id, user_id=user,
                                   recorder=RunRecorder(self.sessions, self.events, run_id, user, self.metrics),
                                   resume=resume)
                self._handles[run_id] = handle
                self._tasks[run_id] = asyncio.create_task(self._execute(handle), name=f"run-{run_id}")

    async def _execute(self, handle: RunHandle) -> None:
        run_id = handle.run_id
        if self.metrics is not None:
            self.metrics.runs_active.inc()
        try:
            with correlation(run_id=run_id):
                if self.runner is None:
                    raise RuntimeError("no orchestrator runner configured")
                # Leave "queued" the moment the slot is granted: the UI shows a
                # live run while the graph/checkpoint boots, not a frozen queue.
                try:
                    await handle.recorder.set_status("running")
                except Exception:
                    log.exception("could not mark run %s running at dispatch", run_id)
                await self.runner(handle)
        except asyncio.CancelledError:
            if handle.cancelled:
                await self._finalize_cancelled(handle)
            else:
                log.info("run %s interrupted by shutdown; it will resume on next start", run_id)
        except Exception as exc:
            log.exception("run %s crashed", run_id)
            try:
                await handle.recorder.cancel_open_calls("run crashed")
                await handle.recorder.set_status("failed", error=f"{type(exc).__name__}: {exc}")
            except Exception:
                log.exception("could not mark run %s failed", run_id)
        finally:
            self._tasks.pop(run_id, None)
            self._handles.pop(run_id, None)
            self._busy_ws.discard(self._run_ws.pop(run_id))
            self._active_by_user[handle.user_id] = max(0, self._active_by_user.get(handle.user_id, 1) - 1)
            self._slots.release()
            if self.metrics is not None:
                self.metrics.runs_active.dec()
            if not self._stopping:
                await self._after_run(run_id)
            self._wake.set()  # a freed workspace or slot may unblock queued runs

    async def _finalize_cancelled(self, handle: RunHandle) -> None:
        await handle.recorder.cancel_open_calls("cancelled by user")
        async with self.sessions() as session:
            run = await session.get(Run, handle.run_id)
            already_terminal = run is not None and run.status in TERMINAL_STATUSES and run.cancelled
        if not already_terminal:
            await handle.recorder.set_status("failed", error="cancelled by user", cancelled=True,
                                             final_output="Run cancelled by user.")

    async def _after_run(self, run_id: str) -> None:
        async with self.sessions() as session:
            run = await session.get(Run, run_id)
            status, mode = (run.status, run.mode) if run is not None else (None, None)
        if status is not None and status in TERMINAL_STATUSES and self.metrics is not None:
            self.metrics.runs.labels(mode, status).inc()
        for hook in self.finish_hooks:
            try:
                await hook(run_id)
            except Exception:
                log.exception("finish hook failed for %s", run_id)
