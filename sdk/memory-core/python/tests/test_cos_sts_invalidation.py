"""Regression tests for generation-aware STS credential invalidation."""

from __future__ import annotations

import asyncio
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone

import httpx
import pytest

from tencentdb_agent_memory.cos import (
    AsyncMemoryFileReader,
    AsyncStsCredentialManager,
    MemoryFileReader,
    StsCredentialManager,
)


def _sts_payload(version: int) -> dict:
    expires = (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat()
    return {
        "CosUrl": "https://test-bucket-1250000000.cos.ap-guangzhou.myqcloud.com",
        "TmpSecretId": f"ak-{version}",
        "TmpSecretKey": f"sk-{version}",
        "TmpToken": f"token-{version}",
        "ExpirationTime": expires,
        "PathPrefix": "memory_v2/cos_data/mem-test",
    }


def test_sync_concurrent_403_coalesces_single_refresh() -> None:
    sts_calls = 0
    sts_lock = threading.Lock()

    def sts_handler(request: httpx.Request) -> httpx.Response:
        nonlocal sts_calls
        assert request.url.path == "/v2/cos/secret"
        with sts_lock:
            sts_calls += 1
            version = sts_calls
        time.sleep(0.02)
        return httpx.Response(200, json=_sts_payload(version))

    all_arrived = threading.Event()
    timed_out = False
    first_wave_seen = 0
    wave_lock = threading.Lock()

    def cos_handler(request: httpx.Request) -> httpx.Response:
        nonlocal first_wave_seen, timed_out
        token = request.headers.get("x-cos-security-token")
        if token == "token-1":
            with wave_lock:
                first_wave_seen += 1
                if first_wave_seen == 6:
                    all_arrived.set()
            if not all_arrived.wait(timeout=10):
                with wave_lock:
                    timed_out = True
            return httpx.Response(403, text="AccessDenied")
        if token == "token-2":
            return httpx.Response(200, text="fresh-content")
        return httpx.Response(403, text=f"Unexpected token {token}")

    manager = StsCredentialManager("https://api.example.com", "api-key", "svc-1")
    manager._client = httpx.Client(transport=httpx.MockTransport(sts_handler))
    reader = MemoryFileReader(
        manager,
        client=httpx.Client(transport=httpx.MockTransport(cos_handler)),
    )

    try:
        # Warm cache with token-1
        cred_1 = manager.get_credential()
        assert cred_1.token == "token-1"
        assert sts_calls == 1

        with ThreadPoolExecutor(max_workers=6) as pool:
            results = list(pool.map(lambda i: reader.read(f"scene_blocks/doc-{i}.md"), range(6)))

        assert results == ["fresh-content"] * 6
        assert not timed_out
        assert first_wave_seen == 6
        assert sts_calls == 2  # 1 initial + 1 coalesced replacement
        assert manager._credential is not None
        assert manager._credential.token == "token-2"
    finally:
        reader.close()
        manager.close()


def test_sync_stale_invalidate_does_not_evict_newer_credential() -> None:
    calls = 0

    def sts_handler(_request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return httpx.Response(200, json=_sts_payload(calls))

    manager = StsCredentialManager("https://api.example.com", "api-key", "svc-1")
    manager._client = httpx.Client(transport=httpx.MockTransport(sts_handler))
    try:
        cred_1 = manager.get_credential()
        manager.invalidate(cred_1)
        cred_2 = manager.get_credential()
        assert cred_2.token == "token-2"

        # Stale invalidation for cred_1 must not evict cred_2
        manager.invalidate(cred_1)
        assert manager.get_credential() is cred_2
        assert calls == 2
    finally:
        manager.close()


def test_sync_unconditional_invalidate_clears_cache() -> None:
    calls = 0

    def sts_handler(_request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return httpx.Response(200, json=_sts_payload(calls))

    manager = StsCredentialManager("https://api.example.com", "api-key", "svc-1")
    manager._client = httpx.Client(transport=httpx.MockTransport(sts_handler))
    try:
        cred_1 = manager.get_credential()
        manager.invalidate()
        cred_2 = manager.get_credential()
        assert cred_2 is not cred_1
        assert cred_2.token == "token-2"
        assert calls == 2
    finally:
        manager.close()


@pytest.mark.asyncio
async def test_async_concurrent_403_coalesces_single_refresh() -> None:
    sts_calls = 0

    async def sts_handler(request: httpx.Request) -> httpx.Response:
        nonlocal sts_calls
        assert request.url.path == "/v2/cos/secret"
        sts_calls += 1
        version = sts_calls
        await asyncio.sleep(0.02)
        return httpx.Response(200, json=_sts_payload(version))

    first_wave_ready = asyncio.Event()
    first_wave_seen = 0

    async def cos_handler(request: httpx.Request) -> httpx.Response:
        nonlocal first_wave_seen
        token = request.headers.get("x-cos-security-token")
        if token == "token-1":
            first_wave_seen += 1
            if first_wave_seen == 6:
                first_wave_ready.set()
            await first_wave_ready.wait()
            return httpx.Response(403, text="AccessDenied")
        if token == "token-2":
            return httpx.Response(200, text="async-fresh")
        return httpx.Response(403, text=f"Unexpected token {token}")

    manager = AsyncStsCredentialManager("https://api.example.com", "api-key", "svc-1")
    manager._client = httpx.AsyncClient(transport=httpx.MockTransport(sts_handler))
    reader = AsyncMemoryFileReader(
        manager,
        client=httpx.AsyncClient(transport=httpx.MockTransport(cos_handler)),
    )

    try:
        cred_1 = await manager.get_credential()
        assert cred_1.token == "token-1"
        assert sts_calls == 1

        results = await asyncio.gather(
            *(reader.read(f"scene_blocks/doc-{i}.md") for i in range(6))
        )

        assert results == ["async-fresh"] * 6
        assert first_wave_seen == 6
        assert sts_calls == 2  # 1 initial + 1 coalesced replacement
        assert manager._credential is not None
        assert manager._credential.token == "token-2"
    finally:
        await reader.close()
        await manager.close()


@pytest.mark.asyncio
async def test_async_invalidation_during_inflight_refresh_prevents_stale_cache_write() -> None:
    calls = 0
    first_started = asyncio.Event()
    release_first = asyncio.Event()

    async def sts_handler(_request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        version = calls
        if version == 1:
            first_started.set()
            await release_first.wait()
        return httpx.Response(200, json=_sts_payload(version))

    manager = AsyncStsCredentialManager("https://api.example.com", "api-key", "svc-1")
    manager._client = httpx.AsyncClient(transport=httpx.MockTransport(sts_handler))

    try:
        task_a = asyncio.create_task(manager.get_credential())
        await first_started.wait()

        # Invalidate while refresh A is still in flight
        manager.invalidate()
        release_first.set()

        cred_a = await task_a
        assert cred_a.token == "token-1"
        # Superseded refresh must not populate shared cache
        assert manager._credential is None

        cred_b = await manager.get_credential()
        assert cred_b.token == "token-2"
        assert manager._credential is cred_b
        assert calls == 2
    finally:
        await manager.close()


def test_async_manager_reusable_across_event_loops() -> None:
    # Constructed outside any running event loop (Python 3.9 compatibility)
    manager = AsyncStsCredentialManager("https://api.example.com", "api-key", "svc-1")
    calls = 0

    async def run_once() -> tuple[str, asyncio.Lock]:
        nonlocal calls

        async def sts_handler(_request: httpx.Request) -> httpx.Response:
            nonlocal calls
            calls += 1
            return httpx.Response(200, json=_sts_payload(calls))

        manager._client = httpx.AsyncClient(transport=httpx.MockTransport(sts_handler))
        try:
            cred = await manager.get_credential()
            lock = manager._get_lock()
            manager.invalidate(cred)
            return cred.token, lock
        finally:
            await manager.close()
            manager._client = None

    token_1, lock_1 = asyncio.run(run_once())
    token_2, lock_2 = asyncio.run(run_once())

    assert token_1 == "token-1"
    assert token_2 == "token-2"
    assert lock_1 is not lock_2
