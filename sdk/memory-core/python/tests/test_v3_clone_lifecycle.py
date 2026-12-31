"""Check clone lifetimes through public requests. The final white-box checks
inspect HTTPX directly because the SDK has no public transport state accessor.
"""

import pytest
import respx

from tencentdb_agent_memory.v3 import (
    AsyncMemoryClient,
    AsyncSkillClient,
    MemoryClient,
    SkillClient,
)

ENDPOINT = "https://memory.example"
ISOLATION = {"team_id": "team", "agent_id": "agent", "user_id": "user"}
CONVERSATIONS = {"messages": [], "total": 0}
SKILLS = {"items": [], "total": 0}


def test_memory_clone_keeps_parent_open(respx_mock: respx.MockRouter) -> None:
    respx_mock.post(f"{ENDPOINT}/v3/conversation/query").respond(
        json={"code": 0, "data": CONVERSATIONS}
    )
    with MemoryClient(ENDPOINT, "key", "service", **ISOLATION) as parent:
        with parent.with_isolation(session_id="one") as child:
            child.with_isolation(session_id="two").close()
            assert child.query_conversation() == CONVERSATIONS
        assert parent.query_conversation() == CONVERSATIONS
    assert parent._stub.client.is_closed


@pytest.mark.asyncio
async def test_async_memory_clone_keeps_parent_open(respx_mock: respx.MockRouter) -> None:
    respx_mock.post(f"{ENDPOINT}/v3/conversation/query").respond(
        json={"code": 0, "data": CONVERSATIONS}
    )
    async with AsyncMemoryClient(ENDPOINT, "key", "service", **ISOLATION) as parent:
        async with parent.with_isolation(session_id="one") as child:
            await child.with_isolation(session_id="two").close()
            assert await child.query_conversation() == CONVERSATIONS
        assert await parent.query_conversation() == CONVERSATIONS
    assert parent._stub.client.is_closed


def test_skill_clone_keeps_parent_open(respx_mock: respx.MockRouter) -> None:
    respx_mock.post(f"{ENDPOINT}/v3/skill/list").respond(
        json={"code": 0, "data": SKILLS}
    )
    with SkillClient(ENDPOINT, "key", "service") as parent:
        with parent.with_defaults(task_id="one") as child:
            child.with_defaults(task_id="two").close()
            assert child.list() == SKILLS
        assert parent.list() == SKILLS
    assert parent._stub.client.is_closed


@pytest.mark.asyncio
async def test_async_skill_clone_keeps_parent_open(respx_mock: respx.MockRouter) -> None:
    respx_mock.post(f"{ENDPOINT}/v3/skill/list").respond(
        json={"code": 0, "data": SKILLS}
    )
    async with AsyncSkillClient(ENDPOINT, "key", "service") as parent:
        async with parent.with_defaults(task_id="one") as child:
            await child.with_defaults(task_id="two").close()
            assert await child.list() == SKILLS
        assert await parent.list() == SKILLS
    assert parent._stub.client.is_closed
