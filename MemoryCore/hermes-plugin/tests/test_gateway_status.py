"""Offline regressions for Hermes Gateway status, including real sync threads."""

import importlib.util
import os
import sys
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

# Only the external Hermes interface and Gateway are replaced. Restore the
# import environment so discovery can run alongside installed-host tests.
source = Path(__file__).resolve().parents[1] / "memory" / "memory_tencentdb" / "__init__.py"
spec = importlib.util.spec_from_file_location("_test_hermes_provider", source)
plugin = importlib.util.module_from_spec(spec)
with patch.dict(sys.modules, {
    spec.name: plugin,
    "agent.memory_provider": SimpleNamespace(MemoryProvider=object),
}):
    spec.loader.exec_module(plugin)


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
        self.assertEqual(self.provider.unavailable_reason(), "")
        self.assertIn("Active", self.provider.system_prompt_block())
        self.assertIn(f"Unconfirmed captures: {count}", self.provider.system_prompt_block())
        self.assertEqual(self.client.conversation_add.call_count, count)  # no replay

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

    def test_parallel_captures_report_once_without_exposing_payloads(self) -> None:
        notice = Mock(side_effect=RuntimeError("driver unavailable"))
        self.provider.initialize("session", notice_callback=notice)
        barrier = threading.Barrier(3, timeout=2)

        def fail(**kwargs) -> None:
            barrier.wait()
            raise TimeoutError("private error")

        self.client.conversation_add.side_effect = fail
        notices = SimpleNamespace(AgentNotice=SimpleNamespace)
        with patch.dict(sys.modules, {"agent.credits_tracker": notices}):
            self.provider.sync_turn("private", "private")
            self.provider.sync_turn("private", "private")
            self.capture()
        notice.assert_called_once()
        self.assertNotIn("private", notice.call_args.args[0].text)
        self.assertIn("Unconfirmed captures: 3", self.provider.system_prompt_block())
