import httpx
import pytest

from tencentdb_agent_memory._v3_http import HttpStub
from tencentdb_agent_memory.errors import TDAMError


def read(envelope):
    def respond(request):
        return httpx.Response(200, json=envelope, headers={"x-trace-id": "trace"})

    with httpx.Client(transport=httpx.MockTransport(respond)) as client:
        stub = HttpStub("https://example.test", "test", "service", client=client)
        return stub.get("/v3/test")


@pytest.mark.parametrize("data", [False, 0, "", [], ["item"]])
def test_wrong_data_type_raises_even_when_empty(data):
    with pytest.raises(TDAMError, match="data must be a JSON object") as error:
        read({"code": 0, "data": data})
    assert error.value.request_id == "trace"


@pytest.mark.parametrize("fields", [{}, {"data": None}, {"data": {}}])
def test_empty_success_preserves_trace(fields):
    assert read({"code": 0, **fields}) == {"trace_id": "trace"}
