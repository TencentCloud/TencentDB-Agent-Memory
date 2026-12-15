import asyncio
from unittest.mock import AsyncMock, Mock

import pytest

from tencentdb_agent_memory.errors import ParamError
from tencentdb_agent_memory.v3.memory_prompt import AsyncMemoryPromptClient, MemoryPromptClient


@pytest.mark.parametrize("invalid", ["prompt-id", [["nested"]], ["ok", "  "]])
def test_invalid_prompt_batches_never_reach_transport(invalid):
    stub = Mock()
    with pytest.raises(ParamError, match="memory_prompt_ids"):
        MemoryPromptClient(stub=stub).delete(invalid)
    stub.post.assert_not_called()


def test_async_delete_keeps_first_occurrence_in_a_generator():
    stub = AsyncMock()
    client = AsyncMemoryPromptClient(stub=stub)
    with pytest.raises(ParamError, match="memory_prompt_ids"):
        asyncio.run(client.delete("prompt-id"))
    stub.post.assert_not_called()

    asyncio.run(client.delete(iter(["second", "first", "second"])))
    stub.post.assert_awaited_once_with(
        "/v3/memory-prompt/delete", {"memory_prompt_ids": ["second", "first"]}
    )


def test_apply_rejects_a_string_as_agent_list():
    stub = Mock()
    with pytest.raises(ParamError, match="agent_ids"):
        MemoryPromptClient(team_id="team", stub=stub).apply("prompt", layer="l1", agent_ids="agent")
    stub.post.assert_not_called()
