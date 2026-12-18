"""Offline regressions for Hermes Gateway status, including real sync threads."""

import importlib.util
import os
import sys
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from typing import NamedTuple
from unittest.mock import Mock, patch

# Exercise Hermes itself when available, keeping the rest of the suite
# runnable on a checkout without the host installed.
HAS_HERMES = (
    importlib.util.find_spec("agent") is not None
    and importlib.util.find_spec("agent.memory_provider") is not None
)
source = Path(__file__).resolve().parents[1] / "memory" / "memory_tencentdb" / "__init__.py"
spec = importlib.util.spec_from_file_location("_test_hermes_provider", source)
plugin = importlib.util.module_from_spec(spec)
with patch.dict(sys.modules, {spec.name: plugin}):
    if not HAS_HERMES:
        sys.modules["agent.memory_provider"] = SimpleNamespace(MemoryProvider=object)
    spec.loader.exec_module(plugin)


class OfflineNotice(NamedTuple):
    """Only the fields we pass to Hermes. The host test uses the real dataclass."""

    text: str
    level: str
    kind: str
    ttl_ms: int


class GatewayStatusTests(unittest.TestCase):
    def setUp(self) -> None:
        self.provider = plugin.MemoryTencentdbProvider()
        self.supervisor = Mock()
        self.supervisor.is_running.return_value = True
        self.supervisor.is_process_alive.return_value = False
        self.supervisor.ensure_running.return_value = False
        self.client = self.supervisor.client
        self.client._timeout = 1
        for method in ("conversation_add", "atomic_search", "core_read", "scenario_ls"):
            getattr(self.client, method).return_value = {"code": 0, "data": {}}
        for mock in (
            patch.dict(os.environ, {}, clear=True),
            patch.object(plugin, "GatewaySupervisor", return_value=self.supervisor),
            patch.object(plugin, "_discover_gateway_cmd", return_value=None),
            patch.object(self.provider, "_start_watchdog"),
            patch.object(plugin.logger, "warning"),
        ):
            mock.start()
            self.addCleanup(mock.stop)
        self.addCleanup(self.provider.shutdown)

    def capture(self) -> None:
        self.provider.sync_turn("private question", "private answer")
        for worker in self.provider._active_syncs:
            worker.join(timeout=2)
            self.assertFalse(worker.is_alive())

    def watchdog_tick(self) -> None:
        with patch.object(self.provider._watchdog_stop, "wait", side_effect=[False, True]):
            self.provider._watchdog_loop()

    def test_unavailable_before_initialization_does_not_probe_again(self) -> None:
        with patch.object(plugin, "MemoryTencentdbSdkClient") as sdk:
            health = sdk.return_value.health
            health.side_effect = TimeoutError("private token")
            self.assertFalse(self.provider.is_available())
            reason = self.provider.unavailable_reason()
            self.assertIn("health check failed", reason)
            self.assertNotIn("private", reason)
            self.assertEqual(self.provider.system_prompt_block(), "")
            health.assert_called_once()

    def test_starting_failed_start_skipped_turn_and_watchdog_recovery(self) -> None:
        self.assertEqual(self.provider.system_prompt_block(), "")
        self.supervisor.is_running.return_value = False
        with patch.object(threading.Thread, "start", autospec=True) as start:
            self.provider.initialize("session")
            self.assertIn("starting", self.provider.unavailable_reason())
            self.assertNotIn("DEGRADED", self.provider.system_prompt_block())
            start.call_args.args[0].run()  # Complete startup deterministically.
        self.capture()
        self.client.conversation_add.assert_not_called()
        self.assertIn("DEGRADED", self.provider.system_prompt_block())
        self.assertIn("Gateway", self.provider.unavailable_reason())
        self.supervisor.is_running.return_value = True
        self.watchdog_tick()
        self.assertIn("capture", self.provider.unavailable_reason())
        self.capture()
        self.assertEqual(self.provider.unavailable_reason(), "")
        self.assertIn("Active", self.provider.system_prompt_block())
        self.assertIn("Unconfirmed captures: 1", self.provider.system_prompt_block())
        self.provider.shutdown()
        self.assertEqual(self.provider.system_prompt_block(), "")
        self.assertIn("not initialized", self.provider.unavailable_reason())

    def test_cached_availability_does_not_mask_outage_or_breaker(self) -> None:
        self.provider.initialize("session")
        self.supervisor.is_running.return_value = False
        self.client.conversation_add.side_effect = ConnectionRefusedError("private token")
        for count in range(1, plugin._BREAKER_THRESHOLD + 1):
            self.capture()
            self.assertTrue(self.provider._gateway_available)  # existing routing cache
            prompt = self.provider.system_prompt_block()
            self.assertIn("DEGRADED", prompt)
            self.assertNotIn("Active", prompt)
            self.assertIn(f"Unconfirmed captures: {count}", prompt)
            self.assertNotIn("private", prompt + self.provider.unavailable_reason())
        self.assertIn("circuit breaker", self.provider.unavailable_reason())
        with patch.object(plugin.time, "monotonic", return_value=float("inf")):
            self.assertNotIn("circuit breaker", self.provider.unavailable_reason())
            self.assertEqual(self.provider._consecutive_failures, count)
        self.supervisor.is_running.return_value = True
        self.assertTrue(self.provider._try_recover_gateway(bypass_cooldown=True))
        self.assertIn("capture", self.provider.unavailable_reason())
        self.assertEqual(self.client.conversation_add.call_count, count)  # no replay
        self.client.conversation_add.side_effect = None
        self.capture()
        self.assertEqual(self.provider.unavailable_reason(), "")
        self.assertIn("Active", self.provider.system_prompt_block())
        self.assertIn(f"Unconfirmed captures: {count}", self.provider.system_prompt_block())

    def test_watchdog_detects_and_clears_outage_even_with_cached_client(self) -> None:
        self.provider.initialize("session")
        self.supervisor.is_running.return_value = False
        self.watchdog_tick()
        self.assertIn("DEGRADED", self.provider.system_prompt_block())
        self.supervisor.is_running.return_value = True
        self.watchdog_tick()
        self.assertEqual(self.provider.unavailable_reason(), "")
        self.assertNotIn("Unconfirmed", self.provider.system_prompt_block())

    def test_reachable_gateway_does_not_prove_capture_succeeded(self) -> None:
        self.provider.initialize("session")
        self.client.conversation_add.side_effect = [
            TimeoutError("private"), {"code": 4291, "message": "private"}, {"code": 0}
        ]
        for count in (1, 2):
            self.capture()
            self.assertEqual(self.provider.prefetch("recall"), "")
            self.watchdog_tick()
            reason = self.provider.unavailable_reason()
            self.assertIn("capture", reason)
            self.assertNotIn("unreachable", reason)
            self.assertIn(f"Unconfirmed captures: {count}", self.provider.system_prompt_block())
        self.capture()
        self.assertEqual(self.provider.unavailable_reason(), "")
        self.assertIn("Unconfirmed captures: 2", self.provider.system_prompt_block())

    def test_health_recovery_preserves_the_original_capture_failure_time(self) -> None:
        self.provider.initialize("session")
        self.client.conversation_add.return_value = {"code": 4291}
        with patch.object(plugin, "time", wraps=time) as clock:
            clock.gmtime.return_value = time.gmtime(0)
            self.capture()
            clock.gmtime.return_value = time.gmtime(3600)
            self.supervisor.is_running.return_value = False
            self.watchdog_tick()
            self.assertIn("01:00 UTC", self.provider.unavailable_reason())
            self.capture()
            self.supervisor.is_running.return_value = True
            self.watchdog_tick()
        reason = self.provider.unavailable_reason()
        self.assertIn("capture", reason)
        self.assertIn("00:00 UTC", reason)
        self.assertIn("Unconfirmed captures: 2", self.provider.system_prompt_block())

    def test_deferred_probe_and_new_provider_lifetime(self) -> None:
        self.provider.initialize("session")
        self.client.conversation_add.side_effect = TimeoutError("private")
        with self.provider._recover_lock:
            self.capture()
        self.supervisor.ensure_running.assert_not_called()
        self.assertIn("capture", self.provider.unavailable_reason())
        self.assertNotIn("health check failed", self.provider.unavailable_reason())
        self.provider.shutdown()
        self.provider.initialize("new session")
        self.assertEqual(self.provider.unavailable_reason(), "")
        self.assertNotIn("Unconfirmed", self.provider.system_prompt_block())

    def test_recall_and_tool_failures_do_not_count_as_writes(self) -> None:
        self.provider.initialize("session")
        self.client.atomic_search.side_effect = TimeoutError()
        self.client.core_read.side_effect = TimeoutError()
        self.client.scenario_ls.side_effect = TimeoutError()
        self.assertEqual(self.provider.prefetch("query"), "")
        self.assertIn("recall", self.provider.unavailable_reason())
        self.client.core_read.side_effect = None
        self.client.core_read.return_value = {"code": 0, "data": {"content": "profile"}}
        self.assertIn("profile", self.provider.prefetch("query"))
        self.assertEqual(self.provider.unavailable_reason(), "")
        self.provider.handle_tool_call("memory_tencentdb_memory_search", {"query": "query"})
        self.assertIn("recall", self.provider.unavailable_reason())
        self.assertNotIn("Unconfirmed", self.provider.system_prompt_block())

    def test_prefetch_with_all_workers_pending_preserves_status(self) -> None:
        self.provider.initialize("session")
        self.client._timeout = 0
        release = threading.Event()
        workers = []

        def slow(**kwargs):
            release.wait(timeout=5)
            return {"code": 0, "data": {}}

        for method in (self.client.atomic_search, self.client.core_read, self.client.scenario_ls):
            method.side_effect = slow

        real_thread = threading.Thread

        def track(**kwargs):
            worker = real_thread(**kwargs)
            workers.append(worker)
            return worker

        try:
            with patch.object(threading, "Thread", side_effect=track):
                self.provider._record_failure()
                self.assertEqual(self.provider.prefetch("query"), "")
                self.assertEqual(self.provider.unavailable_reason(), "")
                self.assertEqual(self.provider._consecutive_failures, 1)
                self.provider._status.observe("recall", False)
                before = self.provider.unavailable_reason()
                self.assertEqual(self.provider.prefetch("query"), "")
                self.assertEqual(self.provider.unavailable_reason(), before)
        finally:
            release.set()
            for worker in workers:
                worker.join(timeout=2)
                self.assertFalse(worker.is_alive())
        self.assertEqual(len(workers), 6)
        self.assertEqual(self.provider.unavailable_reason(), before)

    def test_prefetch_accepts_empty_success_alongside_rejected_results(self) -> None:
        self.provider.initialize("session")
        self.client.atomic_search.return_value = {"code": 400, "data": None}
        self.client.core_read.side_effect = TimeoutError()
        self.client.scenario_ls.return_value = {"code": 503, "data": {}}
        self.assertEqual(self.provider.prefetch("query"), "")
        self.assertIn("recall", self.provider.unavailable_reason())
        self.client.scenario_ls.return_value = {"code": 0, "data": {}}
        self.assertEqual(self.provider.prefetch("query"), "")
        self.assertEqual(self.provider.unavailable_reason(), "")

    @unittest.skipUnless(HAS_HERMES, "Put the Hermes Agent v1.0.6 checkout on PYTHONPATH")
    def test_real_hermes_notice_contract(self) -> None:
        from agent.credits_tracker import AgentNotice
        from agent.status_output import StatusOutputMixin

        host = StatusOutputMixin()
        self.provider.initialize("session", notice_callback=host._emit_notice)
        # Gateway drivers can attach their sink after the provider is initialized.
        received = []
        host.notice_callback = received.append
        self.client.conversation_add.return_value = {"code": 503}
        self.capture()
        self.capture()
        self.assertEqual(len(received), 1)
        notice = received[0]
        self.assertIsInstance(notice, AgentNotice)
        self.assertIn("capture", notice.text)
        self.assertEqual((notice.level, notice.kind, notice.ttl_ms), ("warn", "ttl", 15000))

    def test_parallel_captures_report_once_without_exposing_payloads(self) -> None:
        notice = Mock(side_effect=RuntimeError("private driver details"))
        self.provider.initialize("session", notice_callback=notice)
        barrier = threading.Barrier(3, timeout=2)

        def fail(**kwargs) -> None:
            barrier.wait()
            raise TimeoutError("private error")

        self.client.conversation_add.side_effect = fail
        notices = SimpleNamespace(AgentNotice=OfflineNotice)
        with patch.dict(sys.modules, {"agent.credits_tracker": notices}):
            self.provider.sync_turn("private", "private")
            self.provider.sync_turn("private", "private")
            self.capture()
        notice.assert_called_once()
        self.assertNotIn("private", notice.call_args.args[0].text)
        plugin.logger.warning.assert_any_call("memory-tencentdb host notice failed (%s)", "RuntimeError")
        self.assertIn("Unconfirmed captures: 3", self.provider.system_prompt_block())
