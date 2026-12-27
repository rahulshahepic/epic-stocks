"""Exercise the authority transition without real network or production services."""
import asyncio
import os
import sys
import unittest
from contextlib import ExitStack, contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch
from urllib.error import HTTPError

from scaffold.railway_http import RailwayOriginMiddleware
from scaffold.railway_production import ENVIRONMENT_ID, PROJECT_ID, WEB_SERVICE_ID
from scaffold.railway_readiness import pause_production_http

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "ops"))
import railway_production_cutover as cutover


SHA = "a" * 40
MOVE = "b" * 32
DATABASE = f"epic_move_{MOVE}"
STAMP = "20261227T032425Z"


class ProductionCutoverTests(unittest.TestCase):
    @contextmanager
    def prepared_host(self):
        calls = Mock()
        with ExitStack() as stack:
            tmp = Path(stack.enter_context(TemporaryDirectory()))
            for module, name, value in (
                (cutover, "preflight", ({}, {}, {}, Mock())),
                (cutover, "verify_transfer_worker", None),
                (cutover.source, "maintenance", None),
                (cutover.source, "compose", None),
                (cutover, "source_route", True),
                (cutover, "drain_source", None),
                (cutover, "snapshot", (DATABASE, STAMP, "same-digest")),
                (cutover, "upsert", None),
                (cutover, "deploy", None),
                (cutover, "candidate_backup", STAMP),
                (cutover, "source_digest", "same-digest"),
                (cutover, "worker_cleanup", None),
                (cutover, "command", None),
            ):
                mock = stack.enter_context(patch.object(module, name, return_value=value))
                calls.attach_mock(mock, name)
            yield calls, tmp, tmp / "journal", tmp / "hold"

    def test_prepare_fences_the_source_before_copying(self):
        with self.prepared_host() as (calls, tmp, journal, hold):
            def snapshot(*_):
                self.assertTrue(hold.exists())
                self.assertEqual(cutover.read_json(journal)["phase"], "preparing")
                return DATABASE, STAMP, "same-digest"

            calls.snapshot.side_effect = snapshot
            cutover.prepare(Mock(), SHA, tmp, {}, journal, hold)
            self.assertEqual([call[0] for call in calls.mock_calls[:6]], [
                "preflight", "verify_transfer_worker", "maintenance", "source_route", "drain_source", "snapshot",
            ])
            calls.maintenance.assert_called_once_with(True)
            calls.source_route.assert_called_once_with(held=True)
            self.assertEqual(cutover.read_json(journal)["phase"], "prepared")
            self.assertTrue(hold.exists())

    def test_failed_copy_reopens_hetzner_from_each_outage_phase(self):
        for step in ("snapshot", "deploy", "candidate_backup"):
            with self.subTest(step=step), self.prepared_host() as (calls, tmp, journal, hold):
                getattr(calls, step).side_effect = RuntimeError(step)
                with self.assertRaisesRegex(cutover.MoveError, "Hetzner reopened"):
                    cutover.prepare(Mock(), SHA, tmp, {}, journal, hold)
                calls.compose.assert_called_once()
                calls.maintenance.assert_called_with(False)
                calls.command.assert_called_with(["systemctl", "start", *cutover.TIMERS])
                self.assertFalse(hold.exists())
                self.assertFalse(journal.exists())

    def test_abort_recovers_after_failed_reopen_or_cleanup(self):
        for step, phase, held in (("compose", "preparing", True), ("worker_cleanup", "aborted", False)):
            with self.subTest(step=step), self.prepared_host() as (calls, tmp, journal, hold):
                calls.snapshot.side_effect = RuntimeError("copy failed")
                getattr(calls, step).side_effect = RuntimeError(step)
                graphql = Mock()
                with self.assertRaises(RuntimeError if held else cutover.MoveError):
                    cutover.prepare(graphql, SHA, tmp, {}, journal, hold)
                self.assertEqual(hold.exists(), held)
                state = cutover.read_json(journal)
                self.assertEqual(state["phase"], phase)
                getattr(calls, step).side_effect = None
                cutover.abort(graphql, state, journal, hold)
                calls.upsert.assert_called_with(graphql, cutover.BACKUP, {"RAILWAY_PRODUCTION_BACKUP_ENABLED": "0"})
                self.assertFalse(hold.exists())
                self.assertFalse(journal.exists())

    def test_finish_disables_hetzner_first_and_can_retry_a_failed_deploy(self):
        state = {"phase": "prepared", "commit": SHA, "database": DATABASE}
        with self.prepared_host() as (calls, _, journal, hold), patch.object(cutover, "config"):
            with patch.object(cutover, "health", return_value=True):
                hold.touch()
                graphql = Mock()
                with self.assertRaises(cutover.MoveError):
                    cutover.finish(graphql, state, journal, hold)
                calls.command.assert_not_called()
                calls.upsert.assert_not_called()
                calls.deploy.side_effect = RuntimeError("deployment failed")
                with self.assertRaises(RuntimeError):
                    cutover.finish(graphql, {**state, "phase": "verifying"}, journal, hold)
                state = cutover.read_json(journal)
                self.assertEqual(state["phase"], "finishing")
                calls.deploy.side_effect = None
                calls.reset_mock()
                cutover.finish(graphql, state, journal, hold)
                self.assertEqual(calls.mock_calls[0].args, (["systemctl", "disable", *cutover.TIMERS],))
                self.assertEqual([call.args[1] for call in calls.upsert.call_args_list], [cutover.BACKUP, cutover.JOBS])
                self.assertEqual(cutover.read_json(journal)["phase"], "live")
                self.assertTrue(hold.exists())

    def test_route_must_prove_move_and_phase_even_for_the_correct_commit(self):
        reply = {"status": "ok", "commit": SHA}
        with patch.object(cutover, "api_request", return_value=reply) as request:
            self.assertFalse(cutover.health(SHA, DATABASE, "held"))
            reply.update(production_move="c" * 32, phase="held")
            self.assertFalse(cutover.health(SHA, DATABASE, "held"))
            reply.update(production_move=MOVE, phase="live")
            self.assertFalse(cutover.health(SHA, DATABASE, "held"))
            self.assertTrue(cutover.health(SHA, DATABASE, "held", "live"))
            self.assertIn(f"?railway_commit={SHA}&production_move={MOVE}&probe=", request.call_args.args[0])

    def test_rollback_requires_a_positive_hetzner_response(self):
        for status, origin, expected in ((503, "hetzner", True), (503, None, False), (502, "hetzner", False)):
            with self.subTest(status=status, origin=origin), patch.object(cutover, "build_opener") as opener:
                opener.return_value.open.side_effect = HTTPError(
                    cutover.CANONICAL, status, "unavailable", {"X-Epic-Cutover-Origin": origin}, None,
                )
                self.assertEqual(cutover.source_route(held=True), expected)
        with patch.object(cutover, "source_route", return_value=False), patch.object(cutover, "resume_source") as resume:
            with self.assertRaisesRegex(cutover.MoveError, "Hetzner DNS"):
                cutover.abort(Mock(), {"phase": "prepared", "commit": SHA}, Mock(), Mock())
            resume.assert_not_called()

    def test_activation_requires_held_route_and_records_boundary_before_switch(self):
        state = {"phase": "prepared", "commit": SHA, "database": DATABASE,
                 "railway_backup": STAMP}
        with TemporaryDirectory() as tmp:
            hold, journal = Path(tmp) / "hold", Path(tmp) / "journal"
            hold.touch()
            with patch.object(cutover, "health", return_value=False), patch.object(cutover, "upsert") as upsert:
                with self.assertRaises(cutover.MoveError):
                    cutover.activate(Mock(), state, journal, hold)
                upsert.assert_not_called()
                self.assertFalse(journal.exists())

            def switch(*_):
                self.assertEqual(cutover.read_json(journal)["phase"], "activating")

            with (patch.object(cutover, "health", side_effect=(True, *([False] * 6))),
                  patch.object(cutover.time, "sleep"),
                  patch.object(cutover, "upsert", side_effect=switch),
                  patch.object(cutover, "deploy")):
                with self.assertRaises(cutover.MoveError):
                    cutover.activate(Mock(), state, journal, hold)
                self.assertTrue(hold.exists())
                state = cutover.read_json(journal)
                with self.assertRaisesRegex(cutover.MoveError, "Cannot resume"):
                    cutover.abort(Mock(), state, journal, hold)

            with (patch.object(cutover, "health", return_value=True) as route,
                  patch.object(cutover, "upsert"), patch.object(cutover, "deploy")):
                cutover.activate(Mock(), state, journal, hold)
                route.assert_any_call(SHA, DATABASE, "held", "live")
                self.assertEqual(cutover.read_json(journal)["phase"], "verifying")

    def test_held_web_allows_only_the_bound_probe_behind_origin_authentication(self):
        env = {"APP_ENV": "production", "RAILWAY_PROJECT_ID": PROJECT_ID,
               "RAILWAY_ENVIRONMENT_ID": ENVIRONMENT_ID, "RAILWAY_SERVICE_ID": WEB_SERVICE_ID,
               "RAILWAY_PRODUCTION_CANDIDATE_PAUSED": "1", "RAILWAY_PRODUCTION_MOVE": MOVE}

        async def inner(scope, receive, send):
            await send({"type": "http.response.start", "status": 200})

        async def request(app, path="/api/health", method="GET", move=MOVE):
            messages = []

            async def send(message):
                messages.append(message)

            await app({"type": "http", "path": path, "method": method,
                       "query_string": f"production_move={move}".encode(), "headers": []}, None, send)
            return messages[0]["status"]

        held = pause_production_http(inner)
        with patch.dict(os.environ, env, clear=True):
            self.assertEqual(asyncio.run(request(held)), 200)
            self.assertEqual(asyncio.run(request(held, move="c" * 32)), 503)
            self.assertEqual(asyncio.run(request(held, method="POST")), 503)
            self.assertEqual(asyncio.run(request(held, path="/mcp")), 503)
            self.assertEqual(asyncio.run(request(RailwayOriginMiddleware(held, lambda: True))), 403)


if __name__ == "__main__":
    unittest.main()
