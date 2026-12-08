"""
term_structure_engine.py
Quantitative engine for SPX/SPXW Options Term Structure & Forward Implied Volatility (FIV):
  - Deduplicated SPXW (PM 16:00 ET) / SPX (AM 09:30 ET) expiration discovery
  - Exact Calendar-Time (365d) and Trading-Day (252d NYSE calendar) T_i calculations
  - Forward-anchored ATM strike selection & Black-Scholes IV fallback inversion
  - Expiry-to-expiry Forward Implied Volatility (FIV), total/forward implied moves & HUD summary
  - Atomic JSON snapshot persistence for instant startup & Prior Close comparison
"""

import json
import math
import os
from datetime import date, datetime, time as dtime, timedelta
from typing import Any, Dict, Iterable, List, Optional
from zoneinfo import ZoneInfo

from scipy.optimize import brentq
from scipy.stats import norm

from calendar_artifact_engine import us_nyse_holidays


DEFAULT_TS_HISTORY_PATH = os.path.join(os.path.dirname(__file__), "data", "term_structure_history.json")
ET_TZ = ZoneInfo("America/New_York")
DEFAULT_CARRY_RATE = 0.032
DEFAULT_RF_RATE = 0.045
DEFAULT_DIV_YIELD = 0.013
MAX_HISTORY_DAYS = 30
MIN_0DTE_SECONDS = 1800  # Drop expiries with < 30 minutes remaining
MIN_TRADING_YEARS = 1.0 / (252.0 * 6.5)


def _is_trading_day(d: date) -> bool:
    if d.weekday() >= 5:
        return False
    return d not in us_nyse_holidays(d.year)


def _compute_trading_time_years(now_et: datetime, exp_date: date, settlement: str) -> float:
    """
    Compute trading-day time to expiration in years (basis 252 trading days / year):
      - Current day fraction:
          * Trading day before 09:30 ET -> 1.0
          * Trading day during 09:30-16:00 ET -> remaining_seconds / (6.5 * 3600)
          * After 16:00 ET or non-trading day -> 0.0
      - Strict intermediate full trading days (today < d < exp_date) -> +1.0 each
      - Expiry day (if exp_date > today and _is_trading_day(exp_date)):
          * AM settlement (09:30 ET) -> +0.0
          * PM settlement (16:00 ET) -> +1.0
      - Special 0DTE case (exp_date == today):
          * Fractional remaining RTH fraction (floored at MIN_TRADING_YEARS)
    """
    today_d = now_et.date()
    rth_open = datetime.combine(today_d, dtime(9, 30), tzinfo=ET_TZ)
    rth_close = datetime.combine(today_d, dtime(16, 0), tzinfo=ET_TZ)

    if exp_date == today_d:
        if settlement == "AM":
            if now_et < rth_open:
                rem_sec = max(0.0, (rth_open - now_et).total_seconds())
                # Pre-open AM expiry is small overnight/premarket fraction
                return max(MIN_TRADING_YEARS, min(0.25, rem_sec / (6.5 * 3600.0)) / 252.0)
            return MIN_TRADING_YEARS
        # PM settlement on same day
        if now_et <= rth_open:
            rem_frac = 1.0
        elif now_et < rth_close:
            rem_frac = (rth_close - now_et).total_seconds() / (6.5 * 3600.0)
        else:
            rem_frac = 0.0
        return max(MIN_TRADING_YEARS, rem_frac / 252.0)

    # Multi-day expiry (exp_date > today_d)
    trd_days = 0.0
    if _is_trading_day(today_d):
        if now_et <= rth_open:
            trd_days += 1.0
        elif now_et < rth_close:
            trd_days += (rth_close - now_et).total_seconds() / (6.5 * 3600.0)

    cur = today_d + timedelta(days=1)
    while cur < exp_date:
        if _is_trading_day(cur):
            trd_days += 1.0
        cur += timedelta(days=1)

    if _is_trading_day(exp_date) and settlement == "PM":
        trd_days += 1.0

    return max(MIN_TRADING_YEARS, trd_days / 252.0)


def select_term_structure_expirations(
    spxw_exps: Iterable[str],
    spx_exps: Iterable[str],
    now_et: datetime,
    max_dte: int = 150,
) -> List[Dict[str, Any]]:
    """
    Combine and deduplicate SPXW (PM 16:00 ET) and SPX (AM 09:30 ET) expirations
    within [0, max_dte] calendar days. Prefers SPXW (PM) whenever both exist on the same date.
    Drops expired or < 30 min to expiry contracts.
    """
    if now_et.tzinfo is None:
        now_et = now_et.replace(tzinfo=ET_TZ)
    else:
        now_et = now_et.astimezone(ET_TZ)
    today_d = now_et.date()

    by_date: Dict[date, Dict[str, Any]] = {}

    def _ingest(exps: Iterable[str], tc: str, settlement: str, close_t: dtime, overwrite: bool) -> None:
        for raw in exps or []:
            s = str(raw).strip()[:8]
            if len(s) != 8 or not s.isdigit():
                continue
            try:
                exp_d = datetime.strptime(s, "%Y%m%d").date()
            except ValueError:
                continue

            # IBKR reports the prior business day (typically Thursday) as lastTradeDate for AM-settled
            # monthly SPX contracts, whereas settlement SOQ occurs the next trading morning (Friday 09:30 ET).
            if settlement == "AM" and exp_d.weekday() < 4 and _is_trading_day(exp_d + timedelta(days=1)):
                settle_d = exp_d + timedelta(days=1)
            else:
                settle_d = exp_d

            dte_days = (settle_d - today_d).days
            if dte_days < 0 or dte_days > max_dte:
                continue

            expiry_dt = datetime.combine(settle_d, close_t, tzinfo=ET_TZ)
            secs_rem = (expiry_dt - now_et).total_seconds()
            if secs_rem < MIN_0DTE_SECONDS:
                continue

            if (settle_d not in by_date) or overwrite:
                t_cal = secs_rem / (365.0 * 86400.0)
                t_trd = _compute_trading_time_years(now_et, settle_d, settlement)
                by_date[settle_d] = {
                    "exp": s,  # Original IBKR lastTradeDate string for contract qualification
                    "iso_date": settle_d.isoformat(),
                    "dte_days": dte_days,
                    "trading_class": tc,
                    "settlement": settlement,
                    "expiry_dt_et": expiry_dt.isoformat(),
                    "t_cal": t_cal,
                    "t_trd": t_trd,
                }

    # Ingest SPX (AM) first, then overwrite same dates with SPXW (PM)
    _ingest(spx_exps, "SPX", "AM", dtime(9, 30), overwrite=False)
    _ingest(spxw_exps, "SPXW", "PM", dtime(16, 0), overwrite=True)

    result = list(by_date.values())
    result.sort(key=lambda x: x["t_cal"])
    return result


def select_atm_strike(
    spot: float,
    t_cal: float,
    available_strikes: Iterable[float],
    step: float = 5.0,
    carry_rate: float = DEFAULT_CARRY_RATE,
) -> float:
    """
    Select forward-anchored ATM strike F = spot * exp(carry_rate * t_cal),
    snapped cleanly to the exchange strike grid matching `step`.
    """
    fwd = float(spot) * math.exp(carry_rate * max(0.0, float(t_cal)))
    raw_strikes = sorted({float(k) for k in (available_strikes or []) if k and float(k) > 0})
    if not raw_strikes:
        step_val = step if step > 0 else 5.0
        return round(fwd / step_val) * step_val

    step_val = step if step > 0 else 5.0
    step_filtered = [k for k in raw_strikes if abs(k % step_val) < 1e-6 or abs((k % step_val) - step_val) < 1e-6]
    pool = step_filtered if step_filtered else raw_strikes
    return min(pool, key=lambda k: abs(k - fwd))


def select_bracketing_strikes(
    spot: float,
    t_cal: float,
    available_strikes: Iterable[float],
    step: float = 5.0,
    carry_rate: float = DEFAULT_CARRY_RATE,
) -> Tuple[float, float, float]:
    """
    Compute the forward F = spot * exp(carry_rate * t_cal) and return (fwd, k_low, k_high)
    from `available_strikes` filtered to `step` such that k_low <= F <= k_high.
    If F lies within 0.5 pts of an exact listed strike, k_low == k_high.
    """
    fwd = float(spot) * math.exp(carry_rate * max(0.0, float(t_cal)))
    step_val = step if step > 0 else 5.0
    raw_strikes = sorted({float(k) for k in (available_strikes or []) if k and float(k) > 0})
    if not raw_strikes:
        k_lo = math.floor(fwd / step_val) * step_val
        k_hi = math.ceil(fwd / step_val) * step_val
        if abs(fwd - k_lo) <= 0.5:
            return fwd, k_lo, k_lo
        if abs(k_hi - fwd) <= 0.5:
            return fwd, k_hi, k_hi
        return fwd, k_lo, k_hi

    step_filtered = [k for k in raw_strikes if abs(k % step_val) < 1e-6 or abs((k % step_val) - step_val) < 1e-6]
    pool = step_filtered if step_filtered else raw_strikes

    below = [k for k in pool if k <= fwd]
    above = [k for k in pool if k >= fwd]
    k_lo = below[-1] if below else pool[0]
    k_hi = above[0] if above else pool[-1]

    if abs(fwd - k_lo) <= 0.5:
        return fwd, k_lo, k_lo
    if abs(k_hi - fwd) <= 0.5:
        return fwd, k_hi, k_hi
    return fwd, k_lo, k_hi


def interpolate_at_forward(
    fwd: float,
    k_low: float,
    val_low: Optional[float],
    k_high: float,
    val_high: Optional[float],
) -> Optional[float]:
    """
    Linearly interpolate a metric (e.g., ATM IV, delta, mid) at exact forward `fwd`
    between bracketing strikes k_low <= fwd <= k_high. Falls back to whichever single side is valid.
    """
    def _ok(v: Optional[float]) -> bool:
        if v is None:
            return False
        try:
            f = float(v)
            return not math.isnan(f)
        except (TypeError, ValueError):
            return False

    has_lo = _ok(val_low)
    has_hi = _ok(val_high)
    if has_lo and has_hi:
        if k_high > k_low + 1e-6:
            w = max(0.0, min(1.0, (float(fwd) - float(k_low)) / (float(k_high) - float(k_low))))
            return float(val_low) + w * (float(val_high) - float(val_low))
        return float(val_low)
    if has_lo:
        return float(val_low)
    if has_hi:
        return float(val_high)
    return None


def _bs_call_price(spot: float, strike: float, t_years: float, sigma: float, r: float, q: float) -> float:
    if t_years <= 0 or sigma <= 0 or spot <= 0 or strike <= 0:
        return max(0.0, spot * math.exp(-q * max(0.0, t_years)) - strike * math.exp(-r * max(0.0, t_years)))
    sqrt_t = math.sqrt(t_years)
    d1 = (math.log(spot / strike) + (r - q + 0.5 * sigma * sigma) * t_years) / (sigma * sqrt_t)
    d2 = d1 - sigma * sqrt_t
    return spot * math.exp(-q * t_years) * float(norm.cdf(d1)) - strike * math.exp(-r * t_years) * float(norm.cdf(d2))


def bs_implied_vol_call(
    price: float,
    spot: float,
    strike: float,
    t_years: float,
    r: float = DEFAULT_RF_RATE,
    q: float = DEFAULT_DIV_YIELD,
) -> Optional[float]:
    """
    Recover annualized Black-Scholes call implied volatility in percentage points (e.g. 16.5 for 16.5%)
    using Brent root finding on [1%, 300%]. Returns None if price is invalid or unsolvable.
    """
    if price is None or spot is None or strike is None or t_years is None:
        return None
    try:
        price_f = float(price)
        spot_f = float(spot)
        strike_f = float(strike)
        t_f = float(t_years)
    except (TypeError, ValueError):
        return None

    if price_f <= 0 or spot_f <= 0 or strike_f <= 0 or t_f <= 1e-6:
        return None
    if math.isnan(price_f) or math.isnan(spot_f) or math.isnan(strike_f) or math.isnan(t_f):
        return None

    intrinsic = max(0.0, spot_f * math.exp(-q * t_f) - strike_f * math.exp(-r * t_f))
    if price_f <= intrinsic + 1e-6 or price_f >= spot_f * math.exp(-q * t_f):
        return None

    def obj(sig: float) -> float:
        return _bs_call_price(spot_f, strike_f, t_f, sig, r, q) - price_f

    try:
        f_low = obj(0.01)
        f_high = obj(3.00)
        if f_low * f_high > 0:
            return None
        iv_dec = brentq(obj, 0.01, 3.00, xtol=1e-6, maxiter=100)
        return round(float(iv_dec) * 100.0, 4)
    except Exception:
        return None


def compute_term_structure_curve(
    raw_points: List[Dict[str, Any]],
    spot: float,
    now_et: datetime,
    events_by_date: Optional[Dict[str, List[Dict[str, Any]]]] = None,
) -> Dict[str, Any]:
    """
    Build the full SPX Options Term Structure & Forward Volatility (FIV) dataset from raw expiry points.
    Each input point requires: exp, iso_date, dte_days, trading_class, settlement, t_cal, t_trd, atm_strike, atm_iv.
    Returns {points: [...], summary: {...}}.
    """
    valid: List[Dict[str, Any]] = []
    for pt in raw_points or []:
        iv = pt.get("atm_iv")
        if iv is None:
            continue
        try:
            iv_f = float(iv)
            t_cal = float(pt["t_cal"])
            t_trd = float(pt["t_trd"])
        except (TypeError, ValueError, KeyError):
            continue
        if math.isnan(iv_f) or not (1.0 <= iv_f <= 200.0) or t_cal <= 0 or t_trd <= 0:
            continue
        clean_pt = dict(pt)
        clean_pt["atm_iv"] = round(iv_f, 2)
        clean_pt["t_cal"] = t_cal
        clean_pt["t_trd"] = t_trd
        valid.append(clean_pt)

    valid.sort(key=lambda p: p["t_cal"])
    events_map = events_by_date or {}
    sorted_event_dates = sorted(events_map.keys())

    curve_points: List[Dict[str, Any]] = []
    spot_f = float(spot) if spot and spot > 0 else 0.0

    for i, pt in enumerate(valid):
        sigma_i = pt["atm_iv"] / 100.0
        t_cal_i = pt["t_cal"]
        t_trd_i = pt["t_trd"]
        iso_d = pt["iso_date"]

        var_cal_i = sigma_i * sigma_i * t_cal_i
        atm_iv_trd = round(math.sqrt(var_cal_i / t_trd_i) * 100.0, 2) if t_trd_i > 0 else pt["atm_iv"]
        total_move_pct = round(sigma_i * math.sqrt(t_cal_i) * 100.0, 2)
        total_move_pts = round(spot_f * sigma_i * math.sqrt(t_cal_i), 1) if spot_f > 0 else None

        fiv_cal: Optional[float] = None
        fiv_trd: Optional[float] = None
        fwd_move_pct: Optional[float] = None
        fwd_move_pts: Optional[float] = None
        neg_fwd_var_cal = False
        neg_fwd_var_trd = False
        prev_exp_iso: Optional[str] = None

        if i > 0:
            prev = valid[i - 1]
            prev_exp_iso = prev["iso_date"]
            sigma_prev = prev["atm_iv"] / 100.0
            t_cal_prev = prev["t_cal"]
            t_trd_prev = prev["t_trd"]

            # Total variance is conserved across both calendar and trading-day bases
            dv_var = var_cal_i - (sigma_prev * sigma_prev * t_cal_prev)
            dt_cal = t_cal_i - t_cal_prev
            if dt_cal > 1e-6 and dv_var > 0:
                fiv_cal = round(math.sqrt(dv_var / dt_cal) * 100.0, 2)
                fwd_move_pct = round(math.sqrt(dv_var) * 100.0, 2)
                fwd_move_pts = round(spot_f * math.sqrt(dv_var), 1) if spot_f > 0 else None
            elif dv_var <= 0:
                neg_fwd_var_cal = True

            dt_trd = t_trd_i - t_trd_prev
            if dt_trd > 1e-6 and dv_var > 0:
                fiv_trd = round(math.sqrt(dv_var / dt_trd) * 100.0, 2)
            elif dv_var <= 0:
                neg_fwd_var_trd = True

        # Events captured inside this expiration's forward interval: (prev_exp_iso, iso_d]
        interval_events: List[Dict[str, Any]] = []
        for ed in sorted_event_dates:
            if (prev_exp_iso is None and ed <= iso_d) or (prev_exp_iso is not None and prev_exp_iso < ed <= iso_d):
                interval_events.extend(events_map[ed])

        out_pt = {
            **pt,
            "atm_iv_trd": atm_iv_trd,
            "total_move_pct": total_move_pct,
            "total_move_pts": total_move_pts,
            "fiv_cal": fiv_cal,
            "fiv_trd": fiv_trd,
            "fwd_move_pct": fwd_move_pct,
            "fwd_move_pts": fwd_move_pts,
            "neg_fwd_var_cal": neg_fwd_var_cal,
            "neg_fwd_var_trd": neg_fwd_var_trd,
            "prev_exp_iso": prev_exp_iso,
            "interval_events": interval_events,
        }
        curve_points.append(out_pt)

    # Build summary HUD metrics
    front_iv = curve_points[0]["atm_iv"] if curve_points else None
    front_iv_trd = curve_points[0]["atm_iv_trd"] if curve_points else None
    pt_30d = min(curve_points, key=lambda p: abs(p["dte_days"] - 30)) if curve_points else None
    pt_90d = min(curve_points, key=lambda p: abs(p["dte_days"] - 90)) if curve_points else None
    iv_30d = pt_30d["atm_iv"] if pt_30d else None
    iv_30d_trd = pt_30d["atm_iv_trd"] if pt_30d else None
    iv_90d = pt_90d["atm_iv"] if pt_90d else None
    iv_90d_trd = pt_90d["atm_iv_trd"] if pt_90d else None
    slope_front_90d = round(iv_90d - front_iv, 2) if (iv_90d is not None and front_iv is not None) else None
    slope_front_90d_trd = round(iv_90d_trd - front_iv_trd, 2) if (iv_90d_trd is not None and front_iv_trd is not None) else None

    near_60_cal = [p for p in curve_points if p["fiv_cal"] is not None and p["dte_days"] <= 60]
    if not near_60_cal:
        near_60_cal = [p for p in curve_points if p["fiv_cal"] is not None]
    peak_cal_pt = max(near_60_cal, key=lambda p: p["fiv_cal"]) if near_60_cal else None

    near_60_trd = [p for p in curve_points if p["fiv_trd"] is not None and p["dte_days"] <= 60]
    if not near_60_trd:
        near_60_trd = [p for p in curve_points if p["fiv_trd"] is not None]
    peak_trd_pt = max(near_60_trd, key=lambda p: p["fiv_trd"]) if near_60_trd else None

    def _peak_dict(p: Optional[Dict[str, Any]], key_name: str) -> Optional[Dict[str, Any]]:
        if not p:
            return None
        return {
            "iso_date": p["iso_date"],
            "dte_days": p["dte_days"],
            "fiv": p[key_name],
            "fwd_move_pct": p.get("fwd_move_pct"),
            "fwd_move_pts": p.get("fwd_move_pts"),
            "events": [ev.get("short") or ev.get("label") for ev in (p.get("interval_events") or [])],
        }

    summary = {
        "expiry_count": len(curve_points),
        "front_iv": front_iv,
        "front_iv_trd": front_iv_trd,
        "iv_30d": iv_30d,
        "iv_30d_trd": iv_30d_trd,
        "iv_90d": iv_90d,
        "iv_90d_trd": iv_90d_trd,
        "slope_front_90d": slope_front_90d,
        "slope_front_90d_trd": slope_front_90d_trd,
        "peak_fiv_cal": _peak_dict(peak_cal_pt, "fiv_cal"),
        "peak_fiv_trd": _peak_dict(peak_trd_pt, "fiv_trd"),
    }

    return {
        "points": curve_points,
        "summary": summary,
    }


def load_ts_history(path: str = DEFAULT_TS_HISTORY_PATH) -> Dict[str, Any]:
    """Load persisted daily SPX option term structure snapshots keyed by YYYY-MM-DD."""
    if not path or not os.path.exists(path):
        return {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def save_ts_snapshot(
    session_date_str: str,
    snapshot_dict: Dict[str, Any],
    path: str = DEFAULT_TS_HISTORY_PATH,
    max_days: int = MAX_HISTORY_DAYS,
) -> None:
    """Atomically store/overwrite the term structure snapshot for `session_date_str`, pruning beyond `max_days`."""
    if not session_date_str or not isinstance(snapshot_dict, dict):
        return
    os.makedirs(os.path.dirname(path), exist_ok=True)
    history = load_ts_history(path)
    history[str(session_date_str)[:10]] = snapshot_dict

    sorted_keys = sorted(history.keys())
    if len(sorted_keys) > max_days:
        for k in sorted_keys[:-max_days]:
            history.pop(k, None)

    tmp_path = f"{path}.tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(history, f, indent=2)
    os.replace(tmp_path, path)


def get_prev_close_snapshot(
    current_session_date_str: str,
    path: str = DEFAULT_TS_HISTORY_PATH,
) -> Optional[Dict[str, Any]]:
    """Return the most recent stored term structure snapshot strictly prior to `current_session_date_str`."""
    history = load_ts_history(path)
    if not history:
        return None
    cur_key = str(current_session_date_str or "")[:10]
    prior_keys = sorted(k for k in history.keys() if k < cur_key) if cur_key else sorted(history.keys())
    if not prior_keys:
        return None
    snap = history.get(prior_keys[-1])
    if isinstance(snap, dict):
        out = dict(snap)
        out["session_date"] = prior_keys[-1]
        return out
    return None
