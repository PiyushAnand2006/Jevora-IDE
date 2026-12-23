import asyncio
from types import SimpleNamespace

import pytest

from backend.core.errors import AppError
from backend.mcp.manager import MCPConnection, MCPManager, MCPTool


@pytest.mark.asyncio
async def test_close_after_timeout(monkeypatch):
    row = SimpleNamespace(id="id", name="slow", transport="stdio", command="", args=[], url=None)
    conn = MCPConnection(row, {}, {})
    wait_for = asyncio.wait_for

    async def stalled(stack):
        await asyncio.Event().wait()

    monkeypatch.setattr(conn, "_transport_cm", stalled)
    monkeypatch.setattr(asyncio, "wait_for", lambda awaitable, timeout: wait_for(awaitable, 0.05))
    await conn.start()
    assert conn.status == "error"
    await conn.close()
    await conn.close()


def test_mcp_names():
    def name(server, tool):
        return MCPTool(None, server, server, {"name": tool}).name

    assert name("work docs", "search") != name("work_docs", "search")
    assert name("a__b", "c") != name("a", "b__c")
    assert name("echo", "echo") == "mcp__echo__echo"
    assert len({name("docs", "x" * 70 + i) for i in "ab"}) == 2
    assert len(name("docs", "x" * 70)) <= 64


@pytest.mark.asyncio
async def test_restore_does_not_block_startup(monkeypatch):
    manager = MCPManager(None)
    started = asyncio.Event()

    async def stalled():
        started.set()
        await asyncio.Event().wait()

    monkeypatch.setattr(manager, "_restore", stalled)
    manager.start_enabled()
    await asyncio.wait_for(started.wait(), 1)
    await manager.shutdown()
    assert manager._startup.done()


@pytest.mark.asyncio
async def test_tool_pages():
    async def page(*, params):
        name = params.cursor if params else "first"
        tool = SimpleNamespace(name=name, description="", input_schema=None)
        return SimpleNamespace(tools=[tool], next_cursor="second" if not params or loop else None)

    loop = False
    session = SimpleNamespace(list_tools=page)
    assert [t["name"] for t in await MCPConnection._list_tools(session)] == ["first", "second"]
    loop = True
    with pytest.raises(ValueError, match="repeated"):
        await MCPConnection._list_tools(session)


async def test_disconnect_releases_active_and_queued_callers(monkeypatch):
    from contextlib import asynccontextmanager

    row = SimpleNamespace(id="id", name="slow", transport="stdio", command="", args=[], url=None)
    conn = MCPConnection(row, {}, {})
    started = asyncio.Event()

    @asynccontextmanager
    async def transport():
        yield (None, None)

    async def connect(stack):
        return transport()

    @asynccontextmanager
    async def session(*args, **kwargs):
        async def initialize():
            pass

        async def tools(**kwargs):
            return SimpleNamespace(tools=[], next_cursor=None)

        yield SimpleNamespace(initialize=initialize, list_tools=tools)

    async def long_call(client):
        started.set()
        await asyncio.Event().wait()

    monkeypatch.setattr(conn, "_transport_cm", connect)
    monkeypatch.setattr("mcp.client.session.ClientSession", session)
    await conn.start()
    calls = [asyncio.create_task(conn.request(long_call)) for _ in range(2)]
    await asyncio.wait_for(started.wait(), 2)
    await conn.close()
    results = await asyncio.wait_for(asyncio.gather(*calls, return_exceptions=True), 2)
    assert all(isinstance(result, AppError) for result in results)
