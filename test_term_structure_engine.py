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
from skew_engine import classify_skew_regime, compute_25d_smile_strikes, compute_tenor_smile, suggest_tighter_25d_strikes
from term_structure_engine import (
    DEFAULT_DIV_YIELD,
    DEFAULT_RF_RATE,
    EFF_DAYS_PER_YEAR,
    W_HALF,
    W_OFF,
    _bs_call_price,
    _compute_variance_time_years,
    bs_implied_vol_call,
    bs_implied_vol_put,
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

    def test_variance_time_weekend_halfday_and_negative_var_guard(self):
        # Thu Dec 10 close -> Fri Dec 11 (1.00 var day) -> Mon Dec 14 (+1.16 var days with Sat/Sun W_OFF=0.08)
        now_et = datetime(2026, 12, 10, 16, 0, tzinfo=ET_TZ)
        exps = select_term_structure_expirations(["20261211", "20261214", "20261215"], [], now_et, max_dte=30)
        self.assertEqual([e["iso_date"] for e in exps], ["2026-12-11", "2026-12-14", "2026-12-15"])
        self.assertAlmostEqual(exps[0]["t_var"] * EFF_DAYS_PER_YEAR, 1.00, places=5)
        self.assertAlmostEqual(exps[1]["t_var"] * EFF_DAYS_PER_YEAR, 2.16, places=5)
        self.assertAlmostEqual(exps[2]["t_var"] * EFF_DAYS_PER_YEAR, 3.16, places=5)

        # True constant 18.0% variance-time surface across Fri -> Mon -> IBKR calendar ATM IV
        var_fri = (0.18 ** 2) * exps[0]["t_var"]
        var_mon = (0.18 ** 2) * exps[1]["t_var"]
        iv_fri_ibkr = math.sqrt(var_fri / exps[0]["t_cal"]) * 100.0
        iv_mon_ibkr = math.sqrt(var_mon / exps[1]["t_cal"]) * 100.0

        # Force negative forward variance on Dec 15 (tiny IV = 5.0%)
        raw_pts = [
            {**exps[0], "atm_strike": 7200.0, "atm_iv": iv_fri_ibkr},
            {**exps[1], "atm_strike": 7205.0, "atm_iv": iv_mon_ibkr},
            {**exps[2], "atm_strike": 7205.0, "atm_iv": 5.0},
        ]
        curve = compute_term_structure_curve(raw_pts, spot=7200.0, now_et=now_et)
        pts = curve["points"]

        self.assertIsNone(pts[0]["fiv_var"])
        self.assertAlmostEqual(pts[0]["atm_iv_var"], 18.0, places=1)
        self.assertAlmostEqual(pts[1]["atm_iv_var"], 18.0, places=1)
        self.assertAlmostEqual(pts[1]["fiv_var"], 18.0, places=1)
        self.assertIsNotNone(pts[1]["fwd_move_pct"])
        self.assertIsNotNone(pts[1]["fwd_move_pts"])

        # Christmas Eve Dec 24 (half-day = W_HALF 0.65) vs Dec 23 close
        t_dec23 = _compute_variance_time_years(datetime(2026, 12, 22, 16, 0, tzinfo=ET_TZ), date(2026, 12, 23), "PM")
        t_dec24 = _compute_variance_time_years(datetime(2026, 12, 22, 16, 0, tzinfo=ET_TZ), date(2026, 12, 24), "PM")
        t_dec28 = _compute_variance_time_years(datetime(2026, 12, 22, 16, 0, tzinfo=ET_TZ), date(2026, 12, 28), "PM")
        self.assertAlmostEqual((t_dec24 - t_dec23) * EFF_DAYS_PER_YEAR, W_HALF, places=5)
        # Dec 25 (holiday) + Dec 26 (Sat) + Dec 27 (Sun) = 3 * W_OFF + Mon Dec 28 (1.0)
        self.assertAlmostEqual((t_dec28 - t_dec24) * EFF_DAYS_PER_YEAR, 3.0 * W_OFF + 1.0, places=5)

        # Negative forward variance guard
        self.assertIsNone(pts[2]["fiv_var"])
        self.assertTrue(pts[2]["neg_fwd_var"])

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


class TestExpiry25DeltaSkewHelpers(unittest.TestCase):
    def test_zero_dte_fractional_strike_targeting(self):
        spot = 7240.0
        strikes = [float(k) for k in range(7000, 7500, 5)]
        # With fractional remaining time (0.20 days ~ 4.8h), 0DTE 25d wings sit close to spot
        put_k, atm_k, call_k = compute_25d_smile_strikes(
            spot=spot,
            vol_pct=15.0,
            dte=0,
            available_strikes=strikes,
            step=5.0,
            t_yr_override=0.20 / 365.0,
        )
        self.assertLess(put_k, atm_k)
        self.assertGreater(call_k, atm_k)
        self.assertLess(atm_k - put_k, 80.0)
        self.assertLess(call_k - atm_k, 80.0)

        # Ensure dte=30 without override keeps wider monthly wing span than 0DTE
        put_30, atm_30, call_30 = compute_25d_smile_strikes(
            spot=spot,
            vol_pct=15.0,
            dte=30,
            available_strikes=strikes,
            step=5.0,
        )
        self.assertGreater(atm_30 - put_30, atm_k - put_k)
        self.assertGreater(call_30 - atm_30, call_k - atm_k)

    def test_bs_implied_vol_put_round_trip(self):
        spot = 7240.0
        strike = 7100.0
        t_yr = 21.0 / 365.0
        true_iv = 19.4
        r, q = DEFAULT_RF_RATE, DEFAULT_DIV_YIELD
        c_px = _bs_call_price(spot, strike, t_yr, true_iv / 100.0, r, q)
        p_px = c_px - spot * math.exp(-q * t_yr) + strike * math.exp(-r * t_yr)
        rec_iv = bs_implied_vol_put(p_px, spot, strike, t_yr, r=r, q=q)
        self.assertIsNotNone(rec_iv)
        self.assertAlmostEqual(rec_iv, true_iv, delta=0.05)

    def test_compute_tenor_smile_single_expiry_metrics(self):
        smile = compute_tenor_smile(
            put_iv=21.0,
            atm_iv=18.0,
            call_iv=14.0,
            put_strike=7100.0,
            atm_strike=7240.0,
            call_strike=7340.0,
            dte=14,
            expiration="20261222",
            put_mid=52.5,
            atm_mid=85.0,
            call_mid=31.0,
            put_delta=-0.248,
            atm_delta=0.512,
            call_delta=0.251,
        )
        self.assertIsNotNone(smile)
        self.assertAlmostEqual(smile["raw_rr"], 7.0, places=2)
        self.assertAlmostEqual(smile["norm_rr"], 7.0 / 18.0, places=3)
        self.assertAlmostEqual(smile["butterfly"], -0.5, places=2)
        self.assertAlmostEqual(smile["net_credit"], 21.5, places=2)
        # 14D uses scaled elevated cutoff (~0.361), so 0.3889 classifies as ELEVATED
        self.assertEqual(smile["badge"], "ELEVATED")

    def test_tenor_and_event_aware_regime_classification(self):
        # 1D FOMC with compressed Norm RR 0.17 -> TWO-SIDED EVENT, not COMPLACENT
        cls_fomc = classify_skew_regime(0.17, put_wing=3.2, call_wing=1.0, butterfly_norm=0.045, dte=1, has_tier1_event=True)
        self.assertEqual(cls_fomc["regime"], "EVENT_FLAT")
        self.assertEqual(cls_fomc["badge"], "TWO-SIDED EVENT")

        # 2D quiet expiry with Norm RR 0.17 -> NORMAL under DTE-scaled thresholds
        cls_2d_quiet = classify_skew_regime(0.17, dte=2, has_tier1_event=False)
        self.assertEqual(cls_2d_quiet["regime"], "NORMAL")
        self.assertEqual(cls_2d_quiet["badge"], "NORMAL")

        # 0DTE very flat smile -> FLAT SMILE instead of COMPLACENT
        cls_0d = classify_skew_regime(0.07, dte=0, has_tier1_event=False)
        self.assertEqual(cls_0d["regime"], "COMPLACENT")
        self.assertEqual(cls_0d["badge"], "FLAT SMILE")

        # Standard 30D keeps original 0.22 cutoff -> COMPLACENT
        cls_30d = classify_skew_regime(0.18, dte=30, has_tier1_event=False)
        self.assertEqual(cls_30d["regime"], "COMPLACENT")
        self.assertEqual(cls_30d["badge"], "COMPLACENT")

    def test_suggest_tighter_25d_strikes_directional_step_and_guards(self):
        strikes_5 = [float(k) for k in range(7050, 7450, 5)]
        # Even if BS rounding snapped back to 7290 / 7170 / 7235, directional 1-step steps to closer listed strikes
        new_p, new_a, new_c = suggest_tighter_25d_strikes(
            put_strike=7170.0,
            atm_strike=7235.0,
            call_strike=7290.0,
            put_delta=-0.263,
            atm_delta=0.520,
            call_delta=0.285,
            refined_strikes=(7170.0, 7235.0, 7290.0),
            step=5.0,
            available_strikes=strikes_5,
            wing_tol=0.012,
            atm_tol=0.015,
        )
        self.assertEqual((new_p, new_a, new_c), (7165.0, 7240.0, 7295.0))

        # Within tolerance (0.012 wings, 0.015 ATM) -> stays unchanged
        keep_p, keep_a, keep_c = suggest_tighter_25d_strikes(
            put_strike=7165.0,
            atm_strike=7235.0,
            call_strike=7295.0,
            put_delta=-0.243,
            atm_delta=0.510,
            call_delta=0.254,
            refined_strikes=None,
            step=5.0,
            available_strikes=strikes_5,
        )
        self.assertEqual((keep_p, keep_a, keep_c), (7165.0, 7235.0, 7295.0))

        # Strict ordering guard (put < atm < call) prevents adjacent step collision on ultra-tight wings
        ord_p, ord_a, ord_c = suggest_tighter_25d_strikes(
            put_strike=7230.0,
            atm_strike=7235.0,
            call_strike=7240.0,
            put_delta=-0.210,
            atm_delta=0.500,
            call_delta=0.210,
            refined_strikes=None,
            step=5.0,
            available_strikes=strikes_5,
        )
        self.assertLess(ord_p, ord_a)
        self.assertGreater(ord_c, ord_a)

    def test_zero_dte_excluded_from_summary_but_anchors_1d_fiv(self):
        # 10:30 AM ET intraday: 0DTE (Dec 8) precedes 1D (Dec 9) & 2D (Dec 10)
        now_et = datetime(2026, 12, 8, 10, 30, tzinfo=ET_TZ)
        exps = select_term_structure_expirations(["20261208", "20261209", "20261210"], [], now_et, max_dte=15)
        self.assertEqual([e["dte_days"] for e in exps], [0, 1, 2])
        raw_pts = [
            {**exps[0], "atm_strike": 7240.0, "atm_iv": 10.5},
            {**exps[1], "atm_strike": 7245.0, "atm_iv": 18.8},
            {**exps[2], "atm_strike": 7245.0, "atm_iv": 20.1},
        ]
        curve = compute_term_structure_curve(raw_pts, spot=7240.0, now_et=now_et)
        pts = curve["points"]
        summary = curve["summary"]

        # 0D stays in curve_points and anchors 1D's fiv_var
        self.assertEqual(len(pts), 3)
        self.assertIsNone(pts[0]["fiv_var"])
        self.assertIsNotNone(pts[1]["fiv_var"])
        # Summary excludes 0D so expiry_count=2 and front_iv equals 1D's atm_iv_var
        self.assertEqual(summary["expiry_count"], 2)
        self.assertAlmostEqual(summary["front_iv"], pts[1]["atm_iv_var"], places=2)


if __name__ == "__main__":
    unittest.main()
