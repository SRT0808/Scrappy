"""Alert transitions, exact decimal boundaries and persisted-review gating."""

from datetime import timedelta
from decimal import Decimal
import unittest
from unittest.mock import Mock, patch

from scrappy.alerts import evaluate_historical_low, goal_event, notification_payload, process_alerts, target_price
from scrappy.extract import Extraction
from scrappy.run import review_product
from scrappy.persistence import Database
from scrappy.validation import ReviewValidation
from test_run import PRODUCT, NOW


class AlertTests(unittest.TestCase):
    def setUp(self):
        self.product = {**PRODUCT, "target_price": "100", "name": "Monitor"}
        self.database = Mock()
        self.database.has_product_group.return_value = False
        self.database.last_failure_notification.return_value = None
        self.notify = Mock(return_value=True)

    def process(self, price="100", *, accepted=True, allowed=True, product=None):
        reading = Extraction(price=Decimal(price), currency="PEN", confidence=1)
        result = ReviewValidation(reading, accepted, allowed)
        process_alerts(self.database, product or self.product, result, NOW, notify=self.notify)

    def test_price_and_percentage_targets_are_inclusive_without_rounding(self):
        percent = {**self.product, "target_type": "percent", "reference_price": "123.45", "target_percent": "20"}
        self.assertEqual(target_price(percent), Decimal("98.760"))
        for product in (self.product, percent):
            target = target_price(product)
            for delta, expected in (("-0.0001", "goal_reached"), ("0", "goal_reached"), ("0.0001", None)):
                with self.subTest(product=product, delta=delta):
                    self.assertEqual(goal_event(product, target + Decimal(delta)), expected)
        self.assertIsNone(goal_event({**percent, "target_percent": "100"}, Decimal("0.01")))

    def test_triggered_does_not_repeat_and_drop_is_inclusive(self):
        product = {**self.product, "alert_state": "triggered", "last_alert_price": "90"}
        for price, expected in (("90", None), ("85.5001", None), ("85.50", "dropped_further"), ("85.49", "dropped_further")):
            self.assertEqual(goal_event(product, Decimal(price)), expected)
        self.assertIsNone(goal_event({**product, "target_price": "84"}, Decimal("85.50")))

    def test_rearm_is_strictly_above_three_percent(self):
        product = {**self.product, "alert_state": "triggered", "last_alert_price": "90"}
        for price, expected in (("102.9999", None), ("103", None), ("103.0001", "rearm")):
            self.assertEqual(goal_event(product, Decimal(price)), expected)
        self.process("103.01", product=product)
        self.notify.assert_not_called()
        self.database.save_alert_state.assert_called_once_with(product, NOW, {"alert_state": "armed"})

    def test_complete_armed_triggered_rearmed_cycle(self):
        self.process()
        changes = self.database.save_alert_state.call_args.args[2]
        self.assertEqual(changes, {"alert_state": "triggered", "last_alert_price": "100", "last_alert_at": NOW.isoformat()})
        product = {**self.product, **changes}
        self.process("100", product=product)
        self.assertEqual(self.notify.call_count, 1)
        self.process("104", product=product)
        product = {**product, **self.database.save_alert_state.call_args.args[2]}
        self.process("100", product=product)
        self.assertEqual(self.notify.call_count, 2)

    def test_both_channels_failed_retry_without_changing_state(self):
        self.notify.return_value = False
        self.process()
        self.process()
        self.assertEqual(self.notify.call_count, 2)
        self.database.save_alert_state.assert_not_called()
        product = {**self.product, "alert_state": "triggered", "last_alert_price": "100"}
        self.process("95", product=product)
        self.database.save_alert_state.assert_not_called()
        self.notify.return_value = True
        self.process("95", product=product)
        self.assertEqual(self.database.save_alert_state.call_args.args[2]["last_alert_price"], "95")

    def test_rejected_and_unavailable_readings_never_send_goal(self):
        self.process("50", accepted=False, allowed=False)
        self.process("50", allowed=False)
        self.notify.assert_not_called()
        self.database.save_alert_state.assert_not_called()

    def test_failure_threshold_and_weekly_reminder_boundary(self):
        for count, age, expected in ((1, None, 0), (2, None, 1), (3, timedelta(days=7) - timedelta(microseconds=1), 0), (3, timedelta(days=7), 1), (4, timedelta(days=8), 1)):
            with self.subTest(count=count, age=age):
                self.notify.reset_mock()
                self.database.last_failure_notification.return_value = {"sent_at": (NOW-age).isoformat()} if age else None
                self.process(accepted=False, allowed=False, product={**self.product, "consecutive_failures": count})
                self.assertEqual(self.notify.call_count, expected)
                if expected:
                    self.assertEqual(self.notify.call_args.args[2], "extraction_failed")
        self.database.save_alert_state.assert_not_called()

    def test_review_sends_only_after_persistence_and_reports_confirmed_jump(self):
        events = []
        self.database.save_review.side_effect = lambda *args: events.append("saved")
        def alerts(*args, **kwargs):
            events.append("alerts")
            self.assertEqual(kwargs["suspicious_price"], Decimal("40"))
            process_alerts(*args, **kwargs, notify=self.notify)
        reading = Extraction(name="Monitor", price=Decimal("40"), currency="PEN", confidence=1)
        result = review_product(self.database, self.product, {}, read=Mock(return_value=reading), now=lambda: NOW, sleep=Mock(), alerts=alerts)
        self.assertTrue(result.accepted)
        self.assertEqual(events, ["saved", "alerts"])
        self.assertEqual([call.args[2] for call in self.notify.call_args_list], ["suspicious_change", "goal_reached"])
        self.database.save_review.side_effect = RuntimeError("DB down")
        blocked = Mock()
        with self.assertRaises(RuntimeError):
            review_product(self.database, self.product, {}, read=Mock(return_value=reading), now=lambda: NOW, sleep=Mock(), alerts=blocked)
        blocked.assert_not_called()


class AlertPersistenceTests(unittest.TestCase):
    def setUp(self):
        env = patch.dict("os.environ", {"SUPABASE_URL": "https://example.supabase.co", "SUPABASE_SERVICE_ROLE_KEY": "private-key"}, clear=True)
        env.start()
        self.addCleanup(env.stop)
        self.database = Database()

    def test_state_write_compares_saved_review_and_previous_alert(self):
        with patch.object(self.database, "request", return_value=[PRODUCT]) as request:
            self.database.save_alert_state(PRODUCT, NOW, {"alert_state": "triggered"})
        self.assertEqual(request.call_args.args[:2], ("POST", "rpc/save_product_alert_state"))
        body = request.call_args.args[2]
        self.assertEqual(body["p_checked_at"], NOW.isoformat())
        self.assertEqual(body["p_expected"], {"alert_state": "armed", "last_alert_price": None, "last_alert_at": None})
        self.assertEqual(body["p_changes"], {"alert_state": "triggered"})
        with patch.object(self.database, "request", return_value=[]):
            with self.assertRaises(RuntimeError):
                self.database.save_alert_state(PRODUCT, NOW, {"alert_state": "armed"})

    def test_failure_reminders_use_attempts_since_last_success(self):
        with patch.object(self.database, "request", return_value=[]) as request:
            self.assertIsNone(self.database.last_failure_notification({**PRODUCT, "last_success_at": NOW.isoformat()}))
        path = request.call_args.args[1]
        self.assertIn("type=eq.extraction_failed", path)
        self.assertIn("sent_at=gt.", path)
        self.assertIn("order=sent_at.desc&limit=1", path)
        self.assertNotIn("status=eq.sent", path)

    def test_prior_price_checks_filters_and_paginates(self):
        page1 = [{"price": "100.00", "checked_at": NOW.isoformat()}] * 1000
        page2 = [{"price": "95.00", "checked_at": NOW.isoformat()}]
        with patch.object(self.database, "request", side_effect=[page1, page2]) as request:
            rows = self.database.prior_price_checks(PRODUCT["id"], "PEN", NOW)
        self.assertEqual(len(rows), 1001)
        first_path = request.call_args_list[0].args[1]
        second_path = request.call_args_list[1].args[1]
        self.assertIn(f"price_checks?product_id=eq.{PRODUCT['id']}", first_path)
        self.assertIn("ok=is.true", first_path)
        self.assertIn("currency=eq.PEN", first_path)
        self.assertIn("price=not.is.null", first_path)
        self.assertIn("checked_at=lt.", first_path)
        self.assertIn("limit=1000&offset=0", first_path)
        self.assertIn("limit=1000&offset=1000", second_path)


class HistoricalLowAlertTests(unittest.TestCase):
    def setUp(self):
        self.product = {
            **PRODUCT,
            "name": "Monitor 4K",
            "target_type": "historical_low",
            "target_price": None,
            "target_percent": None,
            "learning_days": 14,
            "reference_price": "120",
            "alert_state": "armed",
            "last_alert_price": None,
            "last_alert_at": None,
        }
        self.database = Mock()
        self.database.has_product_group.return_value = False
        self.database.last_failure_notification.return_value = None
        self.database.begin_product_goal_delivery.return_value = "00000000-0000-4000-8000-000000000099"
        self.notify = Mock(return_value=True)

    def make_checks(self, prices, *, span_days=20, currency="PEN", ok=True):
        count = len(prices)
        if count == 0:
            return []
        checks = []
        for idx, price in enumerate(prices):
            # Spread timestamps from NOW - span_days up to NOW - 1 day
            offset_days = span_days - (idx * (span_days - 1) / max(count - 1, 1)) if count > 1 else span_days
            ts = NOW - timedelta(days=offset_days)
            checks.append({"price": str(price), "checked_at": ts.isoformat(), "currency": currency, "ok": ok})
        return checks

    def test_learning_phase_blocks_when_under_days_or_checks(self):
        # 15 checks but only 13d 23h 59m 59s elapsed (< 14d)
        almost_14d = [
            {"price": "100.00", "checked_at": (NOW - timedelta(days=14) + timedelta(seconds=1)).isoformat(), "currency": "PEN", "ok": True},
            *[
                {"price": "100.00", "checked_at": (NOW - timedelta(days=13 - i * 0.5)).isoformat(), "currency": "PEN", "ok": True}
                for i in range(14)
            ],
        ]
        stats_days = evaluate_historical_low(self.product, almost_14d, NOW)
        self.assertFalse(stats_days.mature)
        self.assertIsNone(stats_days.effective_target)
        self.assertIsNone(goal_event(self.product, Decimal("50"), historical=stats_days))

        # 30 days elapsed but only 9 valid checks (< 10)
        nine_checks = self.make_checks(["100"] * 9, span_days=30)
        stats_count = evaluate_historical_low(self.product, nine_checks, NOW)
        self.assertFalse(stats_count.mature)
        self.assertIsNone(stats_count.effective_target)
        self.assertIsNone(goal_event(self.product, Decimal("50"), historical=stats_count))

        # Invalid/wrong-currency/current checks do not count toward maturity
        mixed = nine_checks + [
            {"price": "100", "checked_at": (NOW - timedelta(days=2)).isoformat(), "currency": "USD", "ok": True},
            {"price": "100", "checked_at": (NOW - timedelta(days=2)).isoformat(), "currency": "PEN", "ok": False},
            {"price": "100", "checked_at": NOW.isoformat(), "currency": "PEN", "ok": True},
        ]
        stats_mixed = evaluate_historical_low(self.product, mixed, NOW)
        self.assertEqual(stats_mixed.valid_checks, 9)
        self.assertFalse(stats_mixed.mature)

        # Custom learning_days=7 matures at exactly 7 days with 10 checks
        seven_day_product = {**self.product, "learning_days": 7}
        exact_7d = [
            {"price": "100", "checked_at": (NOW - timedelta(days=7)).isoformat(), "currency": "PEN", "ok": True},
            *[
                {"price": "100", "checked_at": (NOW - timedelta(days=6 - i * 0.5)).isoformat(), "currency": "PEN", "ok": True}
                for i in range(9)
            ],
        ]
        stats_7d = evaluate_historical_low(seven_day_product, exact_7d, NOW)
        self.assertTrue(stats_7d.mature)
        self.assertEqual(stats_7d.effective_target, Decimal("95.00"))

    def test_stable_product_blocked_by_five_percent_anti_noise(self):
        checks = self.make_checks(["100.00"] * 12, span_days=20)
        stats = evaluate_historical_low(self.product, checks, NOW)
        self.assertTrue(stats.mature)
        self.assertEqual(stats.historical_min, Decimal("100.00"))
        self.assertEqual(stats.historical_median, Decimal("100.00"))
        self.assertEqual(stats.effective_target, Decimal("95.00"))
        self.assertIsNone(goal_event(self.product, Decimal("99.00"), historical=stats))
        self.assertIsNone(goal_event(self.product, Decimal("95.01"), historical=stats))
        self.assertEqual(goal_event(self.product, Decimal("95.00"), historical=stats), "goal_reached")

    def test_real_drop_matching_or_beating_historical_min_triggers_with_spanish_copy(self):
        # 10 checks: min=80, median=(100+100)/2=100, anti_noise=95 -> effective_target=80
        checks = self.make_checks(["80.00", "90.00", "100.00", "100.00", "100.00", "100.00", "100.00", "105.00", "110.00", "115.00"], span_days=20)
        stats = evaluate_historical_low(self.product, checks, NOW)
        self.assertTrue(stats.mature)
        self.assertEqual(stats.historical_min, Decimal("80.00"))
        self.assertEqual(stats.historical_median, Decimal("100.00"))
        self.assertEqual(stats.effective_target, Decimal("80.00"))

        self.assertIsNone(goal_event(self.product, Decimal("85.00"), historical=stats))
        self.assertEqual(goal_event(self.product, Decimal("80.00"), historical=stats), "goal_reached")
        self.assertEqual(goal_event(self.product, Decimal("78.50"), historical=stats), "goal_reached")

        matched_payload = notification_payload("goal_reached", self.product, Decimal("80.00"), historical=stats)
        self.assertIn("mínimo histórico", matched_payload["title"].lower())
        self.assertIn("igualó su mínimo histórico", matched_payload["message"])
        self.assertIn("S/ 80.00", matched_payload["message"])
        self.assertIn("S/ 100.00", matched_payload["message"])

        broke_payload = notification_payload("goal_reached", self.product, Decimal("78.50"), historical=stats)
        self.assertIn("rompió su mínimo histórico", broke_payload["message"])
        self.assertIn("S/ 78.50", broke_payload["message"])
        self.assertIn("mínimo previo S/ 80.00", broke_payload["message"])
        self.assertIn("precio típico S/ 100.00", broke_payload["message"])

    def test_hysteresis_rearm_and_dropped_further(self):
        checks = self.make_checks(["80.00", "90.00", "100.00", "100.00", "100.00", "100.00", "100.00", "105.00", "110.00", "115.00"], span_days=20)
        stats = evaluate_historical_low(self.product, checks, NOW)
        triggered = {**self.product, "alert_state": "triggered", "last_alert_price": "80.00"}

        # Rearm strictly > effective_target * 1.03 = 82.40
        self.assertIsNone(goal_event(triggered, Decimal("82.40"), historical=stats))
        self.assertEqual(goal_event(triggered, Decimal("82.4001"), historical=stats), "rearm")

        # Dropped further <= last_alert_price * 0.95 = 76.00 (and <= effective_target)
        self.assertIsNone(goal_event(triggered, Decimal("76.01"), historical=stats))
        self.assertEqual(goal_event(triggered, Decimal("76.00"), historical=stats), "dropped_further")
        self.assertIsNone(goal_event(triggered, Decimal("76.00"), alert_allowed=False, historical=stats))

        drop_payload = notification_payload("dropped_further", triggered, Decimal("76.00"), historical=stats)
        self.assertIn("Nuevo mínimo histórico", drop_payload["title"])
        self.assertIn("mínimo histórico", drop_payload["message"])
        self.assertIn("S/ 76.00", drop_payload["message"])
        self.assertIn("S/ 80.00", drop_payload["message"])
        self.assertIn("S/ 100.00", drop_payload["message"])

    def test_process_alerts_fetches_prior_checks_only_for_historical_low(self):
        # Standard price product makes zero prior_price_checks queries
        price_product = {**PRODUCT, "target_type": "price", "target_price": "100", "name": "Monitor"}
        result = ReviewValidation(Extraction(price=Decimal("90"), currency="PEN", confidence=1), True, True)
        process_alerts(self.database, price_product, result, NOW, notify=self.notify)
        self.database.prior_price_checks.assert_not_called()

        # Historical low product fetches prior checks and triggers when mature
        self.notify.reset_mock()
        self.database.save_alert_state.reset_mock()
        self.database.prior_price_checks.return_value = self.make_checks(["100.00"] * 12, span_days=20)
        hist_result = ReviewValidation(Extraction(price=Decimal("94.00"), currency="PEN", confidence=1), True, True)
        process_alerts(self.database, self.product, hist_result, NOW, notify=self.notify)
        self.database.prior_price_checks.assert_called_once_with(self.product["id"], "PEN", NOW)
        self.notify.assert_called_once()
        self.assertEqual(self.notify.call_args.args[2], "goal_reached")
        self.assertIn("rompió su mínimo histórico", self.notify.call_args.args[3]["message"])
        self.database.save_alert_state.assert_called_once()

    def test_confirmed_jump_excludes_first_attempt_from_prior_checks(self):
        t0 = NOW - timedelta(seconds=3)
        t1 = NOW
        timestamps = iter([t0, t1])
        self.database.prior_price_checks.return_value = self.make_checks(["100.00"] * 12, span_days=20)
        reading = Extraction(name="Monitor 4K", price=Decimal("40.00"), currency="PEN", confidence=1)
        review_product(
            self.database,
            self.product,
            {},
            read=Mock(return_value=reading),
            now=lambda: next(timestamps),
            sleep=Mock(),
            alerts=lambda *args, **kwargs: process_alerts(*args, **kwargs, notify=self.notify),
        )
        self.database.prior_price_checks.assert_called_once_with(self.product["id"], "PEN", t0)
        self.assertEqual([call.args[2] for call in self.notify.call_args_list], ["suspicious_change", "goal_reached"])


if __name__ == "__main__":
    unittest.main()
