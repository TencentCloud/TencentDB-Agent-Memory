import asyncio
from unittest.mock import AsyncMock, Mock

import pytest

from tencentdb_agent_memory.errors import ParamError
from tencentdb_agent_memory.v3.client import AsyncMemoryClient, MemoryClient


@pytest.mark.parametrize("asynchronous", [False, True])
def test_legacy_session_counts_towards_unique_session_limit(asynchronous):
    stub = AsyncMock() if asynchronous else Mock()
    client_type = AsyncMemoryClient if asynchronous else MemoryClient
    client = client_type(team_id="t", agent_id="a", user_id="u", stub=stub)
    sessions = [str(i) for i in range(100)]

    def delete(legacy):
        result = client.delete_conversation(session_ids=sessions, session_id=legacy)
        if asynchronous:
            asyncio.run(result)

    with pytest.raises(ParamError, match="at most 100"):
        delete("extra")
    stub.post.assert_not_called()

    delete(" 42 ")
    assert stub.post.call_args.args[1]["session_ids"] == sessions
