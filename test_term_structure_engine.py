"""
Unit tests for term_structure_engine.py and macro_calendar_engine.py.
"""

import math
import os
import tempfile
import unittest
from datetime import date, datetime
from zoneinfo import ZoneInfo

from macro_calendar_engine import (
    add_custom_event,
    delete_custom_event,
    generate_structural_events,
    get_events_in_range,
)
from term_structure_engine import (
    _bs_call_price,
    bs_implied_vol_call,
    compute_term_structure_curve,
    get_prev_close_snapshot,
    interpolate_at_forward,
    load_ts_history,
    save_ts_snapshot,
    select_atm_strike,
    select_bracketing_strikes,
    select_term_structure_expirations,
)

ET_TZ = ZoneInfo("America/New_York")


class TestTermStructureEngine(unittest.TestCase):
    def test_expiration_dedup_am_pm_and_0dte_cutoff(self):
        # 2026-12-18 is a 3rd Friday OPEX day
        # Case 1: Morning before 09:00 ET -> both same-day PM SPXW and next week AM/PM valid
        now_morning = datetime(2026, 12, 8, 9, 30, tzinfo=ET_TZ)
        spxw_exps = ["20261208", "20261209", "20261218"]
        spx_exps = ["20261218", "20270115"]
        res = select_term_structure_expirations(spxw_exps, spx_exps, now_morning, max_dte=60)
        by_exp = {r["iso_date"]: r for r in res}

        self.assertIn("2026-12-08", by_exp)
        self.assertEqual(by_exp["2026-12-18"]["trading_class"], "SPXW")
        self.assertEqual(by_exp["2026-12-18"]["settlement"], "PM")
        self.assertEqual(by_exp["2027-01-15"]["trading_class"], "SPX")
        self.assertEqual(by_exp["2027-01-15"]["settlement"], "AM")

        # Verify AM settlement (09:30 ET) vs PM settlement (16:00 ET)
        # 2027-01-15 at 09:30 ET is exact integer days from 2026-12-08 09:30 ET (38.0 days)
        self.assertAlmostEqual(by_exp["2027-01-15"]["t_cal"], 38.0 / 365.0, places=6)

        # Case 2: 15:40 ET on 2026-12-08 (< 30 min remaining to 16:00 ET) -> drops 0DTE 20261208
        now_late = datetime(2026, 12, 8, 15, 40, tzinfo=ET_TZ)
        res_late = select_term_structure_expirations(spxw_exps, spx_exps, now_late, max_dte=60)
        iso_late = [r["iso_date"] for r in res_late]
        self.assertNotIn("2026-12-08", iso_late)
        self.assertIn("2026-12-09", iso_late)

    def test_ibkr_thursday_am_maps_to_friday_and_dedups_spxw(self):
        # IBKR labels Feb 2027 AM SPX monthly as Thu 20270218 (settles Fri 2027-02-19 09:30 ET),
        # while May 2027 AM SPX monthly 20270520 has no SPXW yet and should settle Fri 2027-05-21 09:30 ET.
        now_et = datetime(2027, 2, 1, 9, 30, tzinfo=ET_TZ)
        spxw_exps = ["20270219"]
        spx_exps = ["20270218", "20270520"]
        res = select_term_structure_expirations(spxw_exps, spx_exps, now_et, max_dte=150)
        by_iso = {r["iso_date"]: r for r in res}

        self.assertNotIn("2027-02-18", by_iso)
        self.assertIn("2027-02-19", by_iso)
        self.assertEqual(by_iso["2027-02-19"]["trading_class"], "SPXW")
        self.assertEqual(by_iso["2027-02-19"]["settlement"], "PM")

        self.assertNotIn("2027-05-20", by_iso)
        self.assertIn("2027-05-21", by_iso)
        self.assertEqual(by_iso["2027-05-21"]["trading_class"], "SPX")
        self.assertEqual(by_iso["2027-05-21"]["settlement"], "AM")
        self.assertEqual(by_iso["2027-05-21"]["exp"], "20270520")
        self.assertAlmostEqual(by_iso["2027-05-21"]["t_cal"], 109.0 / 365.0, places=6)

    def test_forward_iv_calendar_vs_trading_day_and_negative_var_guard(self):
        # Simulate Friday close -> Monday close with identical trading-day variance (0.16^2 / 252 per trading day)
        now_et = datetime(2026, 12, 10, 16, 0, tzinfo=ET_TZ)
        exps = select_term_structure_expirations(["20261211", "20261214", "20261215"], [], now_et, max_dte=30)
        self.assertEqual([e["iso_date"] for e in exps], ["2026-12-11", "2026-12-14", "2026-12-15"])

        # True market variance per trading day corresponds to 16.0% annualized (252d)
        # IBKR reports calendar-annualized ATM IV = sqrt(var_real / t_cal) * 100
        var_fri = (0.16 ** 2) * exps[0]["t_trd"]
        var_mon = (0.16 ** 2) * exps[1]["t_trd"]
        iv_fri_ibkr = math.sqrt(var_fri / exps[0]["t_cal"]) * 100.0
        iv_mon_ibkr = math.sqrt(var_mon / exps[1]["t_cal"]) * 100.0

        # Force negative forward variance on 3rd point (unrealistically tiny IV on Dec 15)
        raw_pts = [
            {**exps[0], "atm_strike": 7200.0, "atm_iv": iv_fri_ibkr},
            {**exps[1], "atm_strike": 7205.0, "atm_iv": iv_mon_ibkr},
            {**exps[2], "atm_strike": 7205.0, "atm_iv": 5.0},
        ]
        curve = compute_term_structure_curve(raw_pts, spot=7200.0, now_et=now_et)
        pts = curve["points"]

        self.assertIsNone(pts[0]["fiv_cal"])
        self.assertIsNone(pts[0]["fiv_trd"])
        # Trading-Day FIV strips weekend dilution -> stays flat at 16.0%, while Calendar FIV dips over the 3-day weekend
        self.assertAlmostEqual(pts[0]["atm_iv_trd"], 16.0, places=1)
        self.assertAlmostEqual(pts[1]["atm_iv_trd"], 16.0, places=1)
        self.assertAlmostEqual(pts[1]["fiv_trd"], 16.0, places=1)
        self.assertLess(pts[1]["fiv_cal"], pts[1]["fiv_trd"] * 0.75)
        self.assertIsNotNone(pts[1]["fwd_move_pct"])
        self.assertIsNotNone(pts[1]["fwd_move_pts"])

        # Negative forward variance guard
        self.assertIsNone(pts[2]["fiv_cal"])
        self.assertIsNone(pts[2]["fiv_trd"])
        self.assertTrue(pts[2]["neg_fwd_var_cal"])

    def test_atm_strike_and_bs_iv_recovery(self):
        strikes = [float(k) for k in range(7000, 7500, 5)]
        k_atm = select_atm_strike(7222.5, 30.0 / 365.0, strikes, step=5.0)
        # Forward = 7222.5 * exp(0.032 * 30/365) = 7241.5 -> 7240
        self.assertEqual(k_atm, 7240.0)

        t_yr = 45.0 / 365.0
        true_iv = 18.75
        call_px = _bs_call_price(7222.5, 7250.0, t_yr, true_iv / 100.0, r=0.045, q=0.013)
        rec_iv = bs_implied_vol_call(call_px, 7222.5, 7250.0, t_yr, r=0.045, q=0.013)
        self.assertIsNotNone(rec_iv)
        self.assertAlmostEqual(rec_iv, true_iv, delta=0.05)

    def test_bracketing_forward_interpolation_eliminates_grid_skew_jump(self):
        # Linear negatively-skewed smile: IV(K) = 18.50 - 0.02 * (K - 7250)
        # Forward sits around ~7263 (25-pt expiry brackets 7250/7275; 5-pt expiry brackets 7260/7265)
        strikes_5 = [float(k) for k in range(7100, 7400, 5)]
        strikes_25 = [float(k) for k in range(7100, 7400, 25)]

        # Choose spot and t_cal so F = 7263.0 cleanly
        spot = 7263.0 / math.exp(0.032 * (37.0 / 365.0))
        fwd_25, k25_lo, k25_hi = select_bracketing_strikes(spot, 37.0 / 365.0, strikes_25, step=25.0)
        fwd_5, k5_lo, k5_hi = select_bracketing_strikes(spot, 37.0 / 365.0, strikes_5, step=5.0)

        self.assertAlmostEqual(fwd_25, 7263.0, places=3)
        self.assertEqual((k25_lo, k25_hi), (7250.0, 7275.0))
        self.assertEqual((k5_lo, k5_hi), (7260.0, 7265.0))

        def smile_iv(k: float) -> float:
            return 18.50 - 0.02 * (k - 7250.0)

        iv_25 = interpolate_at_forward(fwd_25, k25_lo, smile_iv(k25_lo), k25_hi, smile_iv(k25_hi))
        iv_5 = interpolate_at_forward(fwd_5, k5_lo, smile_iv(k5_lo), k5_hi, smile_iv(k5_hi))
        self.assertIsNotNone(iv_25)
        self.assertIsNotNone(iv_5)
        self.assertAlmostEqual(iv_25, iv_5, places=6)

        # Single-leg fallback when one side is None
        self.assertAlmostEqual(interpolate_at_forward(fwd_5, k5_lo, 18.30, k5_hi, None), 18.30, places=6)
        self.assertAlmostEqual(interpolate_at_forward(fwd_5, k5_lo, None, k5_hi, 18.20), 18.20, places=6)
        self.assertIsNone(interpolate_at_forward(fwd_5, k5_lo, None, k5_hi, None))

    def test_snapshot_history_persistence_and_prev_close(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            hist_path = os.path.join(tmpdir, "term_structure_history.json")
            save_ts_snapshot("2026-12-04", {"spot": 7190.0, "points": [{"iso_date": "2026-12-11", "atm_iv": 15.1}]}, hist_path)
            save_ts_snapshot("2026-12-07", {"spot": 7210.0, "points": [{"iso_date": "2026-12-11", "atm_iv": 14.8}]}, hist_path)
            save_ts_snapshot("2026-12-08", {"spot": 7225.0, "points": [{"iso_date": "2026-12-11", "atm_iv": 14.5}]}, hist_path)

            hist = load_ts_history(hist_path)
            self.assertEqual(len(hist), 3)

            prev = get_prev_close_snapshot("2026-12-08", hist_path)
            self.assertIsNotNone(prev)
            self.assertEqual(prev["session_date"], "2026-12-07")
            self.assertEqual(prev["spot"], 7210.0)


class TestMacroCalendarEngine(unittest.TestCase):
    def test_structural_opex_and_vix_exp(self):
        evs = generate_structural_events(date(2026, 12, 1), date(2027, 3, 31))
        opex_dates = {e["date"]: e for e in evs if "OPEX" in e["short"]}
        # Dec 2026 3rd Friday is 2026-12-18 (Quad Witching)
        self.assertIn("2026-12-18", opex_dates)
        self.assertIn("Quad Witching", opex_dates["2026-12-18"]["label"])
        # Jan 2027 3rd Friday is 2027-01-15 -> VIX Exp is 2026-12-16
        self.assertIn("2027-01-15", opex_dates)
        vix_dates = {e["date"] for e in evs if e["short"] == "VIX Exp"}
        self.assertIn("2026-12-16", vix_dates)

    def test_builtin_coverage_and_custom_crud(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            ev_path = os.path.join(tmpdir, "macro_events.json")
            added = add_custom_event("2026-12-15", "NVIDIA Blackwell Keynote", short="NVDA", tier=1, path=ev_path)
            self.assertEqual(added["short"], "NVDA")

            flat, by_date = get_events_in_range(date(2026, 12, 8), date(2027, 4, 15), path=ev_path)
            shorts = {e["short"] for e in flat}
            for req in ("FOMC", "CPI", "PCE", "NFP", "NVDA"):
                self.assertIn(req, shorts)
            self.assertIn("2026-12-09", by_date)  # Dec 2026 FOMC
            self.assertIn("2026-12-15", by_date)  # Custom NVDA

            self.assertTrue(delete_custom_event(added["id"], path=ev_path))
            flat2, _ = get_events_in_range(date(2026, 12, 8), date(2027, 4, 15), path=ev_path)
            self.assertNotIn("NVDA", {e["short"] for e in flat2})


if __name__ == "__main__":
    unittest.main()
