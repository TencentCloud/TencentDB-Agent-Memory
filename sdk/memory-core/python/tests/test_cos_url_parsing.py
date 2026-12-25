"""Unit tests for public and internal Tencent COS URL parsing."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

import httpx
import pytest

from tencentdb_agent_memory.cos import (
    AsyncMemoryFileReader,
    AsyncStsCredentialManager,
    MemoryFileReader,
    StsCredential,
    StsCredentialManager,
    _parse_cos_url,
)
from tencentdb_agent_memory.errors import TDAMError

PUBLIC_HOST = "bucket-1250000000.cos.ap-guangzhou.myqcloud.com"
INTERNAL_HOST = "bucket-1250000000.cos-internal.ap-guangzhou.tencentcos.cn"


def _sts_payload(cos_url: str) -> dict:
    expires = (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat()
    return {
        "CosUrl": cos_url,
        "TmpSecretId": "ak-test",
        "TmpSecretKey": "sk-test",
        "TmpToken": "token-test",
        "ExpirationTime": expires,
        "PathPrefix": "memory_v2/cos_data/mem-test",
    }


def test_parse_public_cos_url() -> None:
    bucket, region = _parse_cos_url(f"https://{PUBLIC_HOST}")
    assert bucket == "bucket-1250000000"
    assert region == "ap-guangzhou"

    cred = StsCredential(_sts_payload(f"https://{PUBLIC_HOST}"))
    assert cred.cos_host == PUBLIC_HOST


def test_parse_internal_cos_url() -> None:
    bucket, region = _parse_cos_url(f"https://{INTERNAL_HOST}")
    assert bucket == "bucket-1250000000"
    assert region == "ap-guangzhou"

    cred = StsCredential(_sts_payload(f"https://{INTERNAL_HOST}"))
    assert cred.bucket == "bucket-1250000000"
    assert cred.region == "ap-guangzhou"
    assert cred.cos_host == INTERNAL_HOST


@pytest.mark.parametrize(
    "bad_url",
    [
        "",
        "not-a-url",
        "https://example.com",
        "https://bucket.cos.ap-guangzhou.evil.com",
        "https://bucket.cos-internal.ap-guangzhou.myqcloud.com",
    ],
)
def test_invalid_cos_url_raises_tdam_error(bad_url: str) -> None:
    with pytest.raises(TDAMError) as exc_info:
        _parse_cos_url(bad_url)
    assert exc_info.value.code == -1


def test_sync_reader_uses_internal_cos_host() -> None:
    seen: list[httpx.Request] = []

    def sts_handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=_sts_payload(f"https://{INTERNAL_HOST}"))

    def cos_handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, text="internal-ok")

    manager = StsCredentialManager("https://api.example.com", "api-key", "svc-1")
    manager._client = httpx.Client(transport=httpx.MockTransport(sts_handler))
    reader = MemoryFileReader(
        manager,
        client=httpx.Client(transport=httpx.MockTransport(cos_handler)),
    )
    try:
        assert reader.read("persona.md") == "internal-ok"
    finally:
        reader.close()
        manager.close()

    assert len(seen) == 1
    req = seen[0]
    assert str(req.url) == f"https://{INTERNAL_HOST}/memory_v2/cos_data/mem-test/persona.md"
    assert req.headers["host"] == INTERNAL_HOST
    assert "q-sign-algorithm=sha1" in req.headers["authorization"]
    assert "q-signature=" in req.headers["authorization"]


@pytest.mark.asyncio
async def test_async_reader_uses_internal_cos_host() -> None:
    seen: list[httpx.Request] = []

    async def sts_handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=_sts_payload(f"https://{INTERNAL_HOST}"))

    async def cos_handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, text="async-internal-ok")

    manager = AsyncStsCredentialManager("https://api.example.com", "api-key", "svc-1")
    manager._client = httpx.AsyncClient(transport=httpx.MockTransport(sts_handler))
    reader = AsyncMemoryFileReader(
        manager,
        client=httpx.AsyncClient(transport=httpx.MockTransport(cos_handler)),
    )
    try:
        assert await reader.read("persona.md") == "async-internal-ok"
    finally:
        await reader.close()
        await manager.close()

    assert len(seen) == 1
    req = seen[0]
    assert str(req.url) == f"https://{INTERNAL_HOST}/memory_v2/cos_data/mem-test/persona.md"
    assert req.headers["host"] == INTERNAL_HOST
    assert "q-sign-algorithm=sha1" in req.headers["authorization"]
    assert "q-signature=" in req.headers["authorization"]
