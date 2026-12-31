"""Unit tests for v3 MemoryPromptClient and MemoryGenerationLogClient."""

from __future__ import annotations

from typing import Any, Dict, List, Optional, Tuple

import pytest

from tencentdb_agent_memory.errors import ParamError
from tencentdb_agent_memory.v3 import (
    AsyncMemoryGenerationLogClient,
    AsyncMemoryPromptClient,
    MemoryGenerationLogClient,
    MemoryPromptClient,
)


class _SyncStub:
    def __init__(self) -> None:
        self.calls: List[Tuple[str, str, Dict[str, Any]]] = []
        self.closed = False

    def post(self, path: str, body: dict, timeout: Optional[float] = None) -> dict:
        self.calls.append(("POST", path, dict(body)))
        return {"ok": True}

    def get(self, path: str, query: Optional[dict] = None, timeout: Optional[float] = None) -> dict:
        self.calls.append(("GET", path, dict(query or {})))
        return {"items": []}

    def close(self) -> None:
        self.closed = True


class _AsyncStub:
    def __init__(self) -> None:
        self.calls: List[Tuple[str, str, Dict[str, Any]]] = []
        self.closed = False

    async def post(self, path: str, body: dict, timeout: Optional[float] = None) -> dict:
        self.calls.append(("POST", path, dict(body)))
        return {"ok": True}

    async def get(self, path: str, query: Optional[dict] = None, timeout: Optional[float] = None) -> dict:
        self.calls.append(("GET", path, dict(query or {})))
        return {"items": []}

    async def close(self) -> None:
        self.closed = True


# ── MemoryPromptClient.create(mode=...) ────────────────────────────────────


def test_sync_create_omits_mode_by_default_and_forwards_valid_mode() -> None:
    stub = _SyncStub()
    client = MemoryPromptClient(stub=stub)

    client.create(name="p1", layer="l1", prompt="extract facts")
    client.create(name="p2", layer="l1", prompt="custom template", mode="template")
    client.create(name="p3", layer="l2", prompt="append rule", mode="append")

    assert stub.calls[0] == ("POST", "/v3/memory-prompt/create", {
        "name": "p1", "layer": "l1", "prompt": "extract facts",
    })
    assert stub.calls[1] == ("POST", "/v3/memory-prompt/create", {
        "name": "p2", "layer": "l1", "prompt": "custom template", "mode": "template",
    })
    assert stub.calls[2] == ("POST", "/v3/memory-prompt/create", {
        "name": "p3", "layer": "l2", "prompt": "append rule", "mode": "append",
    })


def test_sync_create_rejects_invalid_mode() -> None:
    stub = _SyncStub()
    client = MemoryPromptClient(stub=stub)

    with pytest.raises(ParamError, match="mode must be 'append' or 'template'"):
        client.create(name="p1", layer="l1", prompt="body", mode="override")
    assert stub.calls == []


@pytest.mark.asyncio
async def test_async_create_mode_handling() -> None:
    stub = _AsyncStub()
    client = AsyncMemoryPromptClient(stub=stub)

    await client.create(name="p1", layer="l1", prompt="body", mode="template")
    assert stub.calls == [("POST", "/v3/memory-prompt/create", {
        "name": "p1", "layer": "l1", "prompt": "body", "mode": "template",
    })]

    with pytest.raises(ParamError, match="mode must be 'append' or 'template'"):
        await client.create(name="p2", layer="l1", prompt="body", mode="invalid")


# ── MemoryPromptClient.list_settings target_type validation ────────────────


def test_sync_list_settings_enforces_target_type_constraints() -> None:
    stub = _SyncStub()
    client = MemoryPromptClient(stub=stub)

    client.list_settings(target_type="instance")
    client.list_settings(target_type="team", team_id="team-1")
    client.list_settings(target_type="agent", team_id="team-1", agent_id="agt-1")
    assert len(stub.calls) == 3

    with pytest.raises(ParamError, match="instance target cannot include team_id or agent_id"):
        client.list_settings(target_type="instance", team_id="team-1")

    with pytest.raises(ParamError, match="team target cannot include agent_id"):
        client.list_settings(target_type="team", team_id="team-1", agent_id="agt-1")

    with pytest.raises(ParamError, match="team_id is required with agent_id"):
        client.list_settings(agent_id="agt-1")


def test_sync_list_settings_catches_conflicting_default_scope() -> None:
    stub = _SyncStub()
    scoped = MemoryPromptClient(stub=stub, team_id="team-1", agent_id="agt-1")

    with pytest.raises(ParamError, match="instance target cannot include team_id or agent_id"):
        scoped.list_settings(target_type="instance")

    with pytest.raises(ParamError, match="team target cannot include agent_id"):
        scoped.list_settings(target_type="team")

    assert stub.calls == []


@pytest.mark.asyncio
async def test_async_list_settings_enforces_target_type_constraints() -> None:
    stub = _AsyncStub()
    client = AsyncMemoryPromptClient(stub=stub)

    await client.list_settings(target_type="instance")
    assert stub.calls == [("GET", "/v3/memory-prompt/setting/list", {"target_type": "instance"})]

    with pytest.raises(ParamError, match="instance target cannot include team_id or agent_id"):
        await client.list_settings(target_type="instance", team_id="team-1")

    with pytest.raises(ParamError, match="team target cannot include agent_id"):
        await client.list_settings(target_type="team", team_id="team-1", agent_id="agt-1")


# ── Context manager protocol ───────────────────────────────────────────────


def test_sync_clients_support_context_manager() -> None:
    prompt_stub = _SyncStub()
    with MemoryPromptClient(stub=prompt_stub) as prompt_client:
        prompt_client.list()
        assert not prompt_stub.closed
    assert prompt_stub.closed

    log_stub = _SyncStub()
    with pytest.raises(RuntimeError, match="boom"):
        with MemoryGenerationLogClient(stub=log_stub) as log_client:
            log_client.list()
            raise RuntimeError("boom")
    assert log_stub.closed


@pytest.mark.asyncio
async def test_async_clients_support_context_manager() -> None:
    prompt_stub = _AsyncStub()
    async with AsyncMemoryPromptClient(stub=prompt_stub) as prompt_client:
        await prompt_client.list()
        assert not prompt_stub.closed
    assert prompt_stub.closed

    log_stub = _AsyncStub()
    with pytest.raises(RuntimeError, match="boom"):
        async with AsyncMemoryGenerationLogClient(stub=log_stub) as log_client:
            await log_client.list()
            raise RuntimeError("boom")
    assert log_stub.closed
