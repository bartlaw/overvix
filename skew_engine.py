"""
skew_engine.py
Constant-Maturity 30-Day Volatility Smile Engine for SPX 25Δ Options:
  - Bracketing expiration selection (Near <= 30 DTE, Far > 30 DTE) & variance interpolation
  - Black-Scholes vol-adjusted ~25Δ wing + ATM strike targeting snapped to exchange chains
  - ATM-normalized Risk Reversal (RR / ATM IV), Put/Call Wing decomposition, 25Δ Butterfly curvature, and log-strike Slope
  - Local daily EOD skew history logging & empirical percentile rank once >= 20 sessions are collected
"""

import json
import math
import os
import time
from datetime import date, datetime
from typing import Any, Dict, Iterable, List, Optional, Tuple


DEFAULT_SKEW_HISTORY_PATH = os.path.join(os.path.dirname(__file__), "data", "skew_history.json")
_HISTORY_WRITE_TIMESTAMPS: Dict[Tuple[str, str], float] = {}


def select_constant_30d_expirations(expirations: Iterable[str], today: date) -> Dict[str, Optional[Tuple[str, int]]]:
    """
    Select Near (T1 <= 30 DTE) and Far (T2 > 30 DTE) bracketing expirations for Constant-30D interpolation.
    Prefers 10..30 DTE for Near (fallback 7..30 DTE) and 31..65 DTE for Far (fallback 31..90 DTE).
    """
    parsed: List[Tuple[int, str]] = []
    seen_dtes = set()
    for raw in expirations or []:
        s = str(raw)[:8]
        if len(s) != 8 or not s.isdigit():
            continue
        try:
            dte = (datetime.strptime(s, "%Y%m%d").date() - today).days
        except ValueError:
            continue
        if dte < 7 or dte > 120 or dte in seen_dtes:
            continue
        seen_dtes.add(dte)
        parsed.append((dte, s))

    if not parsed:
        return {"near": None, "far": None}

    parsed.sort(key=lambda x: x[0])

    near_pool = [(dte, exp) for dte, exp in parsed if 10 <= dte <= 30]
    if not near_pool:
        near_pool = [(dte, exp) for dte, exp in parsed if 7 <= dte <= 30]
    near_sel = (near_pool[-1][1], near_pool[-1][0]) if near_pool else None

    far_pool = [(dte, exp) for dte, exp in parsed if 31 <= dte <= 65]
    if not far_pool:
        far_pool = [(dte, exp) for dte, exp in parsed if 31 <= dte <= 90]
    far_sel = (far_pool[0][1], far_pool[0][0]) if far_pool else None

    # Single-expiry fallback when only one side of 30 DTE exists
    if near_sel is None and far_sel is not None:
        return {"near": far_sel, "far": None}
    if near_sel is None and far_sel is None:
        closest = min(parsed, key=lambda x: abs(x[0] - 30))
        return {"near": (closest[1], closest[0]), "far": None}

    return {"near": near_sel, "far": far_sel}


def select_target_dte_expiration(
    expirations: Iterable[str],
    today: date,
    target_dte: int,
    min_dte: int,
    max_dte: int,
) -> Optional[Tuple[str, int]]:
    """Select the single expiration within [min_dte, max_dte] closest to `target_dte`."""
    parsed: List[Tuple[int, str]] = []
    seen_dtes = set()
    for raw in expirations or []:
        s = str(raw)[:8]
        if len(s) != 8 or not s.isdigit():
            continue
        try:
            dte = (datetime.strptime(s, "%Y%m%d").date() - today).days
        except ValueError:
            continue
        if dte < min_dte or dte > max_dte or dte in seen_dtes:
            continue
        seen_dtes.add(dte)
        parsed.append((dte, s))

    if not parsed:
        return None

    best_dte, best_exp = min(parsed, key=lambda x: (abs(x[0] - target_dte), x[0]))
    return (best_exp, best_dte)


def _snap_strike(target: float, sorted_strikes: Optional[List[float]], step: float) -> float:
    if sorted_strikes:
        return float(min(sorted_strikes, key=lambda x: (abs(x - target), abs(x))))
    s = step if step > 0 else 25.0
    return float(round(target / s) * s)


def compute_25d_smile_strikes(
    spot: float,
    vol_pct: float,
    dte: int,
    available_strikes: Optional[Iterable[float]] = None,
    step: float = 25.0,
    carry_rate: float = 0.03,
    put_vol_pct: Optional[float] = None,
    call_vol_pct: Optional[float] = None,
    forward_override: Optional[float] = None,
    t_yr_override: Optional[float] = None,
) -> Tuple[float, float, float]:
    """
    Compute BS forward-anchored ~25Δ Put, ATM, and ~25Δ Call strikes snapped to chain strikes (or `step`).
    When wing IVs are not supplied explicitly, applies tenor-aware VIX-to-wing ratios because VIX/VIX3M
    variance-swap indices sit above OTM call wing IV (especially at 3M/90D).
    """
    s_spot = float(spot) if spot and spot > 0 else 6000.0
    sigma = max(0.05, min(0.90, float(vol_pct or 20.0) / 100.0))
    if t_yr_override is not None and math.isfinite(t_yr_override) and float(t_yr_override) > 0:
        t_yr = max(float(t_yr_override), 0.15 / 365.0)
        dte_val = max(0, int(dte)) if dte is not None else max(0, int(round(t_yr * 365.0)))
    else:
        dte_val = max(int(dte), 1) if dte is not None else 30
        t_yr = dte_val / 365.0
    sqrt_t = math.sqrt(t_yr)
    fwd = float(forward_override) if (forward_override is not None and forward_override > 0) else (s_spot * math.exp(float(carry_rate) * t_yr))

    if dte_val >= 60:
        default_p_mult, default_c_mult = 0.96, 0.62
    elif dte_val >= 20:
        default_p_mult, default_c_mult = 0.98, 0.70
    else:
        default_p_mult, default_c_mult = 1.02, 0.78

    if put_vol_pct is not None and math.isfinite(put_vol_pct) and put_vol_pct > 0:
        sig_p = max(0.05, min(1.00, float(put_vol_pct) / 100.0))
    else:
        sig_p = default_p_mult * sigma

    if call_vol_pct is not None and math.isfinite(call_vol_pct) and call_vol_pct > 0:
        sig_c = max(0.05, min(1.00, float(call_vol_pct) / 100.0))
    else:
        sig_c = default_c_mult * sigma

    raw_atm = fwd
    raw_put = fwd * math.exp(-0.6745 * sig_p * sqrt_t + 0.5 * sig_p * sig_p * t_yr)
    raw_call = fwd * math.exp(0.6745 * sig_c * sqrt_t + 0.5 * sig_c * sig_c * t_yr)

    sorted_strikes: Optional[List[float]] = None
    if available_strikes is not None:
        cleaned = sorted({float(k) for k in available_strikes if k and float(k) > 0 and math.isfinite(float(k))})
        if step and step > 0:
            # IBKR's sec-def chain returns the union of strikes across all expirations (including 5-pt weeklies);
            # filter to multiples of `step` so 25-pt / 50-pt monthly/90D grids don't pick non-existent 5-pt strikes.
            step_filtered = [k for k in cleaned if abs(k - round(k / step) * step) < 1e-6]
            if len(step_filtered) >= 3:
                cleaned = step_filtered
        if len(cleaned) >= 3:
            sorted_strikes = cleaned

    atm_k = _snap_strike(raw_atm, sorted_strikes, step)
    put_k = _snap_strike(raw_put, sorted_strikes, step)
    call_k = _snap_strike(raw_call, sorted_strikes, step)

    # Guarantee strict ordering put_k < atm_k < call_k
    if put_k >= atm_k:
        if sorted_strikes:
            below = [k for k in sorted_strikes if k < atm_k]
            put_k = below[-1] if below else atm_k - step
        else:
            put_k = atm_k - step

    if call_k <= atm_k:
        if sorted_strikes:
            above = [k for k in sorted_strikes if k > atm_k]
            call_k = above[0] if above else atm_k + step
        else:
            call_k = atm_k + step

    return float(put_k), float(atm_k), float(call_k)


def _filter_sorted_strikes(available_strikes: Optional[Iterable[float]], step: float) -> Optional[List[float]]:
    if available_strikes is None:
        return None
    cleaned = sorted({float(k) for k in available_strikes if k and float(k) > 0 and math.isfinite(float(k))})
    if step and step > 0:
        step_filtered = [k for k in cleaned if abs(k - round(k / step) * step) < 1e-6]
        if len(step_filtered) >= 3:
            cleaned = step_filtered
    return cleaned if len(cleaned) >= 3 else None


def compute_10d_wing_strikes(
    spot: float,
    vol_pct: float,
    dte: int,
    put25_strike: float,
    call25_strike: float,
    available_strikes: Optional[Iterable[float]] = None,
    step: float = 25.0,
    carry_rate: float = 0.03,
    put25_vol_pct: Optional[float] = None,
    call25_vol_pct: Optional[float] = None,
    put10_vol_pct: Optional[float] = None,
    call10_vol_pct: Optional[float] = None,
    forward_override: Optional[float] = None,
    t_yr_override: Optional[float] = None,
) -> Tuple[float, float]:
    """
    Compute BS forward-anchored ~10Δ Put and ~10Δ Call wing strikes snapped to chain strikes (or `step`),
    guaranteeing strict ordering put10_k < put25_strike and call10_k > call25_strike.
    """
    s_spot = float(spot) if spot and spot > 0 else 6000.0
    sigma = max(0.05, min(0.90, float(vol_pct or 20.0) / 100.0))
    if t_yr_override is not None and math.isfinite(t_yr_override) and float(t_yr_override) > 0:
        t_yr = max(float(t_yr_override), 0.15 / 365.0)
        dte_val = max(0, int(dte)) if dte is not None else max(0, int(round(t_yr * 365.0)))
    else:
        dte_val = max(int(dte), 1) if dte is not None else 30
        t_yr = dte_val / 365.0
    sqrt_t = math.sqrt(t_yr)
    fwd = float(forward_override) if (forward_override is not None and forward_override > 0) else (s_spot * math.exp(float(carry_rate) * t_yr))

    if put10_vol_pct is not None and math.isfinite(put10_vol_pct) and put10_vol_pct > 0:
        sig_10p = max(0.05, min(1.20, float(put10_vol_pct) / 100.0))
    elif put25_vol_pct is not None and math.isfinite(put25_vol_pct) and put25_vol_pct > 0:
        sig_10p = max(0.05, min(1.20, 1.14 * float(put25_vol_pct) / 100.0))
    else:
        sig_10p = 1.22 * sigma

    if call10_vol_pct is not None and math.isfinite(call10_vol_pct) and call10_vol_pct > 0:
        sig_10c = max(0.05, min(1.00, float(call10_vol_pct) / 100.0))
    elif call25_vol_pct is not None and math.isfinite(call25_vol_pct) and call25_vol_pct > 0:
        sig_10c = max(0.05, min(1.00, 0.95 * float(call25_vol_pct) / 100.0))
    else:
        c_mult = 0.60 if dte_val >= 60 else (0.66 if dte_val >= 20 else 0.74)
        sig_10c = c_mult * sigma

    raw_put10 = fwd * math.exp(-1.28155 * sig_10p * sqrt_t + 0.5 * sig_10p * sig_10p * t_yr)
    raw_call10 = fwd * math.exp(1.28155 * sig_10c * sqrt_t + 0.5 * sig_10c * sig_10c * t_yr)

    sorted_strikes = _filter_sorted_strikes(available_strikes, step)
    step_val = step if step > 0 else 25.0
    put10_k = _snap_strike(raw_put10, sorted_strikes, step_val)
    call10_k = _snap_strike(raw_call10, sorted_strikes, step_val)

    if put10_k >= float(put25_strike):
        if sorted_strikes:
            below = [k for k in sorted_strikes if k < float(put25_strike)]
            put10_k = below[-1] if below else float(put25_strike) - step_val
        else:
            put10_k = float(put25_strike) - step_val

    if call10_k <= float(call25_strike):
        if sorted_strikes:
            above = [k for k in sorted_strikes if k > float(call25_strike)]
            call10_k = above[0] if above else float(call25_strike) + step_val
        else:
            call10_k = float(call25_strike) + step_val

    return float(put10_k), float(call10_k)


def refine_25d_strikes_from_greeks(
    spot: float,
    dte: int,
    put_iv: Optional[float],
    atm_iv: Optional[float],
    call_iv: Optional[float],
    put_strike: Optional[float],
    atm_strike: Optional[float],
    call_strike: Optional[float],
    put_delta: Optional[float],
    atm_delta: Optional[float],
    call_delta: Optional[float],
    available_strikes: Optional[Iterable[float]] = None,
    step: float = 25.0,
    div_yield: float = 0.015,
    carry_rate: float = 0.03,
    t_yr_override: Optional[float] = None,
) -> Optional[Tuple[float, float, float]]:
    """
    Re-solve ~25Δ Put, forward ATM, and ~25Δ Call strikes from live IBKR option IVs & deltas.
    Infers the expiry's implied forward F from ATM strike + delta + IV so carry/dividends are exact.
    """
    from scipy.stats import norm

    if t_yr_override is not None and math.isfinite(t_yr_override) and float(t_yr_override) > 0:
        t_yr = max(float(t_yr_override), 0.15 / 365.0)
        dte_val = max(0, int(dte)) if dte is not None else max(0, int(round(t_yr * 365.0)))
    else:
        dte_val = max(int(dte), 1) if dte is not None else 30
        t_yr = dte_val / 365.0
    sqrt_t = math.sqrt(t_yr)

    # Infer IBKR implied forward F from ATM Call (preferred), or Call/Put fallback
    fwd: Optional[float] = None
    if (
        atm_strike and atm_strike > 0
        and atm_iv and math.isfinite(atm_iv) and atm_iv > 0
        and atm_delta is not None and math.isfinite(atm_delta)
        and 0.15 < atm_delta < 0.85
    ):
        sig_a = float(atm_iv) / 100.0
        n_d1 = min(0.99, max(0.01, float(atm_delta) * math.exp(float(div_yield) * t_yr)))
        d1 = float(norm.ppf(n_d1))
        fwd = float(atm_strike) * math.exp(d1 * sig_a * sqrt_t - 0.5 * sig_a * sig_a * t_yr)
    elif spot and spot > 0:
        fwd = float(spot) * math.exp(float(carry_rate) * t_yr)

    if fwd is None or fwd <= 0:
        return None

    base_vol = atm_iv if (atm_iv and math.isfinite(atm_iv) and atm_iv > 0) else 20.0
    p_vol = put_iv if (put_iv and math.isfinite(put_iv) and put_iv > 0) else None
    c_vol = call_iv if (call_iv and math.isfinite(call_iv) and call_iv > 0) else None

    return compute_25d_smile_strikes(
        spot=float(spot or fwd),
        vol_pct=float(base_vol),
        dte=dte_val,
        available_strikes=available_strikes,
        step=step,
        carry_rate=carry_rate,
        put_vol_pct=p_vol,
        call_vol_pct=c_vol,
        forward_override=fwd,
        t_yr_override=(t_yr if t_yr_override is not None else None),
    )


def suggest_tighter_25d_strikes(
    put_strike: float,
    atm_strike: float,
    call_strike: float,
    put_delta: Optional[float],
    atm_delta: Optional[float],
    call_delta: Optional[float],
    refined_strikes: Optional[Tuple[float, float, float]] = None,
    step: float = 5.0,
    available_strikes: Optional[Iterable[float]] = None,
    wing_tol: float = 0.012,
    atm_tol: float = 0.015,
) -> Tuple[float, float, float]:
    """
    Pick candidate strikes closer to (-0.25Δ Put, +0.50Δ ATM, +0.25Δ Call).
    When BS rounding in `refined_strikes` snaps back to the current strike despite delta drift > tol,
    steps 1 strike increment along `available_strikes` / `step` in the delta-correcting direction.
    """
    step_val = float(step) if (step and step > 0) else 5.0
    sorted_grid: Optional[List[float]] = None
    if available_strikes is not None:
        cleaned = sorted({float(k) for k in available_strikes if k and float(k) > 0 and math.isfinite(float(k))})
        step_filtered = [k for k in cleaned if abs(k - round(k / step_val) * step_val) < 1e-6]
        if len(step_filtered) >= 3:
            cleaned = step_filtered
        if len(cleaned) >= 3:
            sorted_grid = cleaned

    def _step_strike(curr: float, direction: int) -> float:
        if sorted_grid:
            if direction > 0:
                nxt = next((k for k in sorted_grid if k > curr + 1e-6), None)
                return float(nxt) if nxt is not None else float(curr + step_val)
            prv = next((k for k in reversed(sorted_grid) if k < curr - 1e-6), None)
            return float(prv) if prv is not None else float(curr - step_val)
        return float(curr + direction * step_val)

    def _pick_leg(curr: float, delta: Optional[float], target: float, tol: float, ref_k: Optional[float], dir_when_above: int) -> float:
        if delta is None or not math.isfinite(delta) or abs(float(delta) - target) <= tol:
            return float(curr)
        # If delta > target, move by dir_when_above; if delta < target, move opposite
        direction = dir_when_above if float(delta) > target else -dir_when_above
        if ref_k is not None and math.isfinite(ref_k):
            if (direction > 0 and float(ref_k) > curr + 1e-6) or (direction < 0 and float(ref_k) < curr - 1e-6):
                return float(ref_k)
        return _step_strike(float(curr), direction)

    ref_p = refined_strikes[0] if refined_strikes and len(refined_strikes) >= 1 else None
    ref_a = refined_strikes[1] if refined_strikes and len(refined_strikes) >= 2 else None
    ref_c = refined_strikes[2] if refined_strikes and len(refined_strikes) >= 3 else None

    # Put: delta > -0.25 means too OTM (step UP +1 toward spot); delta < -0.25 means too ITM (step DOWN -1 away)
    new_put = _pick_leg(float(put_strike), put_delta, -0.25, wing_tol, ref_p, dir_when_above=+1)
    # ATM Call: delta > +0.50 means strike too low (step UP +1); delta < +0.50 means strike too high (step DOWN -1)
    new_atm = _pick_leg(float(atm_strike), atm_delta, 0.50, atm_tol, ref_a, dir_when_above=+1)
    # Call: delta > +0.25 means strike too low / ITM (step UP +1 away); delta < +0.25 means too OTM (step DOWN -1)
    new_call = _pick_leg(float(call_strike), call_delta, 0.25, wing_tol, ref_c, dir_when_above=+1)

    if new_put >= new_atm:
        if float(put_strike) < new_atm:
            new_put = float(put_strike)
        else:
            new_atm = float(atm_strike)
            if new_put >= new_atm:
                new_put = float(put_strike)
    if new_call <= new_atm:
        if float(call_strike) > new_atm:
            new_call = float(call_strike)
        else:
            new_atm = float(atm_strike)
            if new_call <= new_atm:
                new_call = float(call_strike)

    return float(new_put), float(new_atm), float(new_call)


def classify_skew_regime(
    norm_rr: Optional[float],
    put_wing: Optional[float] = None,
    call_wing: Optional[float] = None,
    butterfly_norm: Optional[float] = None,
    dte: Optional[int] = None,
    has_tier1_event: bool = False,
) -> Dict[str, Any]:
    """
    Classify ATM-normalized skew regime, Put vs Call wing driver, and Butterfly convexity.
    For sub-25D expiries, scales Norm RR thresholds cleanly because 25Δ strike span shrinks with sqrt(T),
    and labels short-dated Tier-1 event expiries with flat RR as TWO-SIDED EVENT instead of COMPLACENT.
    """
    dte_scaled = dte is not None and int(dte) < 25
    if dte_scaled:
        dte_eff = max(float(int(dte)), 0.35)
        scale = max(0.38, min(1.0, (dte_eff / 30.0) ** 0.20))
    else:
        scale = 1.0

    t_comp = round(0.22 * scale, 4)
    t_elev = round(0.42 * scale, 4)
    t_extr = round(0.55 * scale, 4)

    if norm_rr is None or not math.isfinite(norm_rr):
        regime, badge = "NORMAL", "NORMAL"
    elif has_tier1_event and dte is not None and int(dte) <= 7 and norm_rr < 0.25:
        regime, badge = "EVENT_FLAT", "TWO-SIDED EVENT"
    elif norm_rr >= t_extr:
        regime, badge = "EXTREME", "EXTREME"
    elif norm_rr >= t_elev:
        regime, badge = "ELEVATED", "ELEVATED"
    elif norm_rr < t_comp:
        regime = "COMPLACENT"
        badge = "FLAT SMILE" if (dte is not None and int(dte) <= 7) else "COMPLACENT"
    else:
        regime, badge = "NORMAL", "NORMAL"

    put_share = 0.5
    driver = "BALANCED SMILE"
    if (
        put_wing is not None
        and call_wing is not None
        and math.isfinite(put_wing)
        and math.isfinite(call_wing)
    ):
        total_w = put_wing + call_wing
        if abs(total_w) > 0.2:
            if put_wing >= 0 and call_wing >= 0 and total_w > 0.2:
                put_share = max(0.0, min(1.0, put_wing / total_w))
            elif put_wing > 0 and call_wing <= 0:
                put_share = 1.0
            elif call_wing > 0 and put_wing <= 0:
                put_share = 0.0
            else:
                put_share = 0.5
            if put_share >= 0.62:
                driver = "PUT CRASH BID"
            elif put_share <= 0.38:
                driver = "CALL OVERWRITING"
            else:
                driver = "BALANCED SMILE"

    if butterfly_norm is None or not math.isfinite(butterfly_norm):
        convexity = "NORMAL CURVATURE"
    elif butterfly_norm >= 0.05:
        convexity = "FAT TAILS"
    elif butterfly_norm >= 0.02:
        convexity = "NORMAL CURVATURE"
    else:
        convexity = "LINEAR TILT"

    return {
        "regime": regime,
        "badge": badge,
        "driver": driver,
        "put_share": round(float(put_share), 3),
        "convexity": convexity,
        "regime_thresholds": {
            "complacent": t_comp,
            "elevated": t_elev,
            "extreme": t_extr,
            "dte_scaled": dte_scaled,
        },
    }


def _eval_wing_liquidity(
    bid: Optional[float],
    ask: Optional[float],
    mid: Optional[float] = None,
) -> Tuple[bool, Optional[float]]:
    """
    Evaluate wing quote liquidity for GTH/illiquid tail protection.
    Returns (liquid, spread_pct). Zero-bid wings or bid/ask spreads > 60% of mid are flagged illiquid.
    """
    if bid is not None and math.isfinite(bid) and float(bid) <= 0:
        return False, None
    if (
        bid is not None and ask is not None
        and math.isfinite(bid) and math.isfinite(ask)
        and float(bid) > 0 and float(ask) >= float(bid)
    ):
        eff_mid = float(mid) if (mid is not None and math.isfinite(mid) and float(mid) > 0) else 0.5 * (float(bid) + float(ask))
        spread_pct = (float(ask) - float(bid)) / eff_mid if eff_mid > 0 else 1.0
        return (spread_pct <= 0.60), round(spread_pct, 4)
    return True, None


def compute_tenor_smile(
    put_iv: Optional[float],
    atm_iv: Optional[float],
    call_iv: Optional[float],
    put_strike: Optional[float],
    atm_strike: Optional[float],
    call_strike: Optional[float],
    dte: Optional[int],
    expiration: str = "",
    put_mid: Optional[float] = None,
    atm_mid: Optional[float] = None,
    call_mid: Optional[float] = None,
    put_delta: Optional[float] = None,
    atm_delta: Optional[float] = None,
    call_delta: Optional[float] = None,
    has_tier1_event: bool = False,
    put10_iv: Optional[float] = None,
    call10_iv: Optional[float] = None,
    put10_strike: Optional[float] = None,
    call10_strike: Optional[float] = None,
    put10_mid: Optional[float] = None,
    call10_mid: Optional[float] = None,
    put10_delta: Optional[float] = None,
    call10_delta: Optional[float] = None,
    put10_bid: Optional[float] = None,
    put10_ask: Optional[float] = None,
    call10_bid: Optional[float] = None,
    call10_ask: Optional[float] = None,
) -> Optional[Dict[str, Any]]:
    """Compute smile metrics for a 3-leg (25Δ) or 5-leg (10Δ/25Δ/ATM) expiration."""
    if put_iv is None or call_iv is None or put_iv <= 0 or call_iv <= 0:
        return None
    if not (math.isfinite(put_iv) and math.isfinite(call_iv)):
        return None

    atm_estimated = False
    if atm_iv is not None and math.isfinite(atm_iv) and atm_iv > 0:
        atm_iv_eff = float(atm_iv)
    else:
        atm_iv_eff = 0.5 * (float(put_iv) + float(call_iv))
        atm_estimated = True

    raw_rr = float(put_iv) - float(call_iv)
    norm_rr = raw_rr / atm_iv_eff if atm_iv_eff > 0 else 0.0
    skew_ratio = float(put_iv) / float(call_iv) if call_iv > 0 else 1.0

    put_wing = float(put_iv) - atm_iv_eff
    call_wing = atm_iv_eff - float(call_iv)
    put_wing_norm = put_wing / atm_iv_eff if atm_iv_eff > 0 else 0.0
    call_wing_norm = call_wing / atm_iv_eff if atm_iv_eff > 0 else 0.0

    butterfly = 0.5 * (float(put_iv) + float(call_iv)) - atm_iv_eff
    butterfly_norm = butterfly / atm_iv_eff if atm_iv_eff > 0 else 0.0

    raw_slope = None
    norm_slope = None
    if put_strike and call_strike and put_strike > 0 and call_strike > put_strike:
        span_pct = math.log(float(call_strike) / float(put_strike)) * 100.0
        if span_pct > 1e-6:
            raw_slope = raw_rr / span_pct
            norm_slope = norm_rr / span_pct

    net_credit = (float(put_mid) - float(call_mid)) if (put_mid is not None and call_mid is not None) else None
    cls_info = classify_skew_regime(
        norm_rr, put_wing, call_wing, butterfly_norm, dte=dte, has_tier1_event=has_tier1_event
    )

    p10_ok = put10_iv is not None and math.isfinite(put10_iv) and float(put10_iv) > 0
    c10_ok = call10_iv is not None and math.isfinite(call10_iv) and float(call10_iv) > 0
    put10_liquid, put10_spread_pct = _eval_wing_liquidity(put10_bid, put10_ask, put10_mid) if p10_ok else (False, None)
    call10_liquid, call10_spread_pct = _eval_wing_liquidity(call10_bid, call10_ask, call10_mid) if c10_ok else (False, None)

    raw_rr_10d = round(float(put10_iv) - float(call10_iv), 2) if (p10_ok and c10_ok) else None
    norm_rr_10d = round(raw_rr_10d / atm_iv_eff, 4) if (raw_rr_10d is not None and atm_iv_eff > 0) else None
    put10_wing = round(float(put10_iv) - atm_iv_eff, 2) if p10_ok else None
    call10_wing = round(atm_iv_eff - float(call10_iv), 2) if c10_ok else None
    butterfly_10d = round(0.5 * (float(put10_iv) + float(call10_iv)) - atm_iv_eff, 2) if (p10_ok and c10_ok) else None
    butterfly_10d_norm = round(butterfly_10d / atm_iv_eff, 4) if (butterfly_10d is not None and atm_iv_eff > 0) else None

    return {
        "expiration": str(expiration or ""),
        "dte": int(dte) if dte is not None else None,
        "put_strike": float(put_strike) if put_strike is not None else None,
        "atm_strike": float(atm_strike) if atm_strike is not None else None,
        "call_strike": float(call_strike) if call_strike is not None else None,
        "put_iv": round(float(put_iv), 2),
        "atm_iv": round(float(atm_iv_eff), 2),
        "call_iv": round(float(call_iv), 2),
        "atm_estimated": atm_estimated,
        "put_mid": round(float(put_mid), 2) if put_mid is not None else None,
        "atm_mid": round(float(atm_mid), 2) if atm_mid is not None else None,
        "call_mid": round(float(call_mid), 2) if call_mid is not None else None,
        "put_delta": round(float(put_delta), 3) if put_delta is not None else None,
        "atm_delta": round(float(atm_delta), 3) if atm_delta is not None else None,
        "call_delta": round(float(call_delta), 3) if call_delta is not None else None,
        "put10_strike": float(put10_strike) if put10_strike is not None else None,
        "call10_strike": float(call10_strike) if call10_strike is not None else None,
        "put10_iv": round(float(put10_iv), 2) if p10_ok else None,
        "call10_iv": round(float(call10_iv), 2) if c10_ok else None,
        "put10_mid": round(float(put10_mid), 2) if put10_mid is not None else None,
        "call10_mid": round(float(call10_mid), 2) if call10_mid is not None else None,
        "put10_delta": round(float(put10_delta), 3) if put10_delta is not None else None,
        "call10_delta": round(float(call10_delta), 3) if call10_delta is not None else None,
        "put10_liquid": bool(put10_liquid) if p10_ok else None,
        "call10_liquid": bool(call10_liquid) if c10_ok else None,
        "put10_spread_pct": put10_spread_pct,
        "call10_spread_pct": call10_spread_pct,
        "raw_rr_10d": raw_rr_10d,
        "norm_rr_10d": norm_rr_10d,
        "put10_wing": put10_wing,
        "call10_wing": call10_wing,
        "butterfly_10d": butterfly_10d,
        "butterfly_10d_norm": butterfly_10d_norm,
        "net_credit": round(net_credit, 2) if net_credit is not None else None,
        "raw_rr": round(raw_rr, 2),
        "norm_rr": round(norm_rr, 4),
        "skew_ratio": round(skew_ratio, 3),
        "put_wing": round(put_wing, 2),
        "put_wing_norm": round(put_wing_norm, 4),
        "call_wing": round(call_wing, 2),
        "call_wing_norm": round(call_wing_norm, 4),
        "butterfly": round(butterfly, 2),
        "butterfly_norm": round(butterfly_norm, 4),
        "raw_slope": round(raw_slope, 4) if raw_slope is not None else None,
        "norm_slope": round(norm_slope, 5) if norm_slope is not None else None,
        **cls_info,
    }


def _var_interp_iv(iv1: float, d1: float, iv2: float, d2: float, w1: float, w2: float, target_dte: float) -> float:
    total_var_t = max(1e-6, (w1 * (iv1 * iv1) * d1 + w2 * (iv2 * iv2) * d2) / target_dte)
    return math.sqrt(total_var_t)


def interpolate_constant_30d(
    near_smile: Optional[Dict[str, Any]],
    far_smile: Optional[Dict[str, Any]],
    target_dte: float = 30.0,
) -> Optional[Dict[str, Any]]:
    """
    Total-variance interpolate Near (T1 < 30D) and Far (T2 > 30D) 3-leg smiles to Constant 30-Day maturity.
    Gracefully falls back to single valid tenor if one side is unavailable.
    """
    if near_smile is None and far_smile is None:
        return None

    can_interp = (
        near_smile is not None
        and far_smile is not None
        and near_smile.get("dte") is not None
        and far_smile.get("dte") is not None
        and float(near_smile["dte"]) < target_dte < float(far_smile["dte"])
    )

    if can_interp:
        d1 = float(near_smile["dte"])
        d2 = float(far_smile["dte"])
        w2 = (target_dte - d1) / (d2 - d1)
        w1 = 1.0 - w2

        put_iv_30 = _var_interp_iv(near_smile["put_iv"], d1, far_smile["put_iv"], d2, w1, w2, target_dte)
        atm_iv_30 = _var_interp_iv(near_smile["atm_iv"], d1, far_smile["atm_iv"], d2, w1, w2, target_dte)
        call_iv_30 = _var_interp_iv(near_smile["call_iv"], d1, far_smile["call_iv"], d2, w1, w2, target_dte)

        raw_rr = put_iv_30 - call_iv_30
        norm_rr = raw_rr / atm_iv_30 if atm_iv_30 > 0 else 0.0
        skew_ratio = put_iv_30 / call_iv_30 if call_iv_30 > 0 else 1.0
        put_wing = put_iv_30 - atm_iv_30
        call_wing = atm_iv_30 - call_iv_30
        put_wing_norm = put_wing / atm_iv_30 if atm_iv_30 > 0 else 0.0
        call_wing_norm = call_wing / atm_iv_30 if atm_iv_30 > 0 else 0.0
        butterfly = 0.5 * (put_iv_30 + call_iv_30) - atm_iv_30
        butterfly_norm = butterfly / atm_iv_30 if atm_iv_30 > 0 else 0.0

        norm_slope = None
        if near_smile.get("norm_slope") is not None and far_smile.get("norm_slope") is not None:
            norm_slope = w1 * float(near_smile["norm_slope"]) + w2 * float(far_smile["norm_slope"])
        raw_slope = None
        if near_smile.get("raw_slope") is not None and far_smile.get("raw_slope") is not None:
            raw_slope = w1 * float(near_smile["raw_slope"]) + w2 * float(far_smile["raw_slope"])

        atm_est = bool(near_smile.get("atm_estimated") or far_smile.get("atm_estimated"))
        cls_info = classify_skew_regime(norm_rr, put_wing, call_wing, butterfly_norm)

        # Constant-30D 10Δ Wing Variance Interpolation (when available)
        np10, fp10 = near_smile.get("put10_iv"), far_smile.get("put10_iv")
        nc10, fc10 = near_smile.get("call10_iv"), far_smile.get("call10_iv")
        put10_iv_30 = (
            _var_interp_iv(float(np10), d1, float(fp10), d2, w1, w2, target_dte)
            if (np10 and fp10 and float(np10) > 0 and float(fp10) > 0)
            else (float(np10) if (np10 and float(np10) > 0) else (float(fp10) if (fp10 and float(fp10) > 0) else None))
        )
        call10_iv_30 = (
            _var_interp_iv(float(nc10), d1, float(fc10), d2, w1, w2, target_dte)
            if (nc10 and fc10 and float(nc10) > 0 and float(fc10) > 0)
            else (float(nc10) if (nc10 and float(nc10) > 0) else (float(fc10) if (fc10 and float(fc10) > 0) else None))
        )
        raw_rr_10d = round(put10_iv_30 - call10_iv_30, 2) if (put10_iv_30 is not None and call10_iv_30 is not None) else None
        norm_rr_10d = round(raw_rr_10d / atm_iv_30, 4) if (raw_rr_10d is not None and atm_iv_30 > 0) else None
        put10_wing = round(put10_iv_30 - atm_iv_30, 2) if put10_iv_30 is not None else None
        call10_wing = round(atm_iv_30 - call10_iv_30, 2) if call10_iv_30 is not None else None
        bf_10d = round(0.5 * (put10_iv_30 + call10_iv_30) - atm_iv_30, 2) if (put10_iv_30 is not None and call10_iv_30 is not None) else None
        bf_10d_norm = round(bf_10d / atm_iv_30, 4) if (bf_10d is not None and atm_iv_30 > 0) else None

        p10_liq_n, p10_liq_f = near_smile.get("put10_liquid"), far_smile.get("put10_liquid")
        c10_liq_n, c10_liq_f = near_smile.get("call10_liquid"), far_smile.get("call10_liquid")
        put10_liq = (bool(p10_liq_n) and bool(p10_liq_f)) if (p10_liq_n is not None and p10_liq_f is not None) else (p10_liq_n if p10_liq_n is not None else p10_liq_f)
        call10_liq = (bool(c10_liq_n) and bool(c10_liq_f)) if (c10_liq_n is not None and c10_liq_f is not None) else (c10_liq_n if c10_liq_n is not None else c10_liq_f)

        return {
            "current": round(raw_rr, 2),
            "raw_rr": round(raw_rr, 2),
            "norm_rr": round(norm_rr, 4),
            "skew_ratio": round(skew_ratio, 3),
            "put_iv": round(put_iv_30, 2),
            "atm_iv": round(atm_iv_30, 2),
            "call_iv": round(call_iv_30, 2),
            "atm_estimated": atm_est,
            "put_wing": round(put_wing, 2),
            "put_wing_norm": round(put_wing_norm, 4),
            "call_wing": round(call_wing, 2),
            "call_wing_norm": round(call_wing_norm, 4),
            "butterfly": round(butterfly, 2),
            "butterfly_norm": round(butterfly_norm, 4),
            "raw_slope": round(raw_slope, 4) if raw_slope is not None else None,
            "norm_slope": round(norm_slope, 5) if norm_slope is not None else None,
            "call_mid": near_smile.get("call_mid"),
            "atm_mid": near_smile.get("atm_mid"),
            "put_mid": near_smile.get("put_mid"),
            "call_delta": near_smile.get("call_delta"),
            "atm_delta": near_smile.get("atm_delta"),
            "put_delta": near_smile.get("put_delta"),
            "net_credit": near_smile.get("net_credit"),
            "call_strike": near_smile.get("call_strike"),
            "atm_strike": near_smile.get("atm_strike"),
            "put_strike": near_smile.get("put_strike"),
            "put10_strike": near_smile.get("put10_strike"),
            "call10_strike": near_smile.get("call10_strike"),
            "put10_iv": round(put10_iv_30, 2) if put10_iv_30 is not None else None,
            "call10_iv": round(call10_iv_30, 2) if call10_iv_30 is not None else None,
            "put10_mid": near_smile.get("put10_mid"),
            "call10_mid": near_smile.get("call10_mid"),
            "put10_delta": near_smile.get("put10_delta"),
            "call10_delta": near_smile.get("call10_delta"),
            "put10_liquid": put10_liq,
            "call10_liquid": call10_liq,
            "put10_spread_pct": near_smile.get("put10_spread_pct"),
            "call10_spread_pct": near_smile.get("call10_spread_pct"),
            "raw_rr_10d": raw_rr_10d,
            "norm_rr_10d": norm_rr_10d,
            "put10_wing": put10_wing,
            "call10_wing": call10_wing,
            "butterfly_10d": bf_10d,
            "butterfly_10d_norm": bf_10d_norm,
            "expiration": near_smile.get("expiration", ""),
            "dte": int(round(target_dte)),
            "is_constant_maturity": True,
            "weights": {"near": round(w1, 3), "far": round(w2, 3)},
            "tenors": {"near": near_smile, "far": far_smile},
            **cls_info,
        }

    # Single-tenor fallback (pick closer to target_dte if both exist outside bracket)
    if near_smile is not None and far_smile is not None:
        d_n = abs(float(near_smile.get("dte") or 30) - target_dte)
        d_f = abs(float(far_smile.get("dte") or 30) - target_dte)
        primary = near_smile if d_n <= d_f else far_smile
    else:
        primary = near_smile if near_smile is not None else far_smile

    assert primary is not None
    cls_info = classify_skew_regime(
        primary.get("norm_rr"),
        primary.get("put_wing"),
        primary.get("call_wing"),
        primary.get("butterfly_norm"),
    )
    out = dict(primary)
    out["current"] = primary["raw_rr"]
    out["is_constant_maturity"] = bool(primary.get("dte") == int(round(target_dte)))
    out["weights"] = {"near": 1.0 if near_smile is primary else 0.0, "far": 1.0 if far_smile is primary else 0.0}
    out["tenors"] = {"near": near_smile, "far": far_smile}
    out.update(cls_info)
    return out


def _load_skew_history_file(history_path: str) -> Dict[str, Any]:
    if not history_path or not os.path.exists(history_path):
        return {}
    try:
        with open(history_path, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def get_skew_percentile(
    norm_rr: Optional[float],
    history_path: str = DEFAULT_SKEW_HISTORY_PATH,
    exclude_date: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Return empirical percentile (0..100) of `norm_rr` against saved EOD history once >= 20 sessions exist.
    Always returns `history_days` count.
    """
    hist = _load_skew_history_file(history_path)
    vals: List[float] = []
    for d_str, rec in hist.items():
        if exclude_date and d_str == exclude_date:
            continue
        if isinstance(rec, dict) and isinstance(rec.get("norm_rr"), (int, float)):
            v = float(rec["norm_rr"])
            if math.isfinite(v):
                vals.append(v)

    n = len(vals)
    if norm_rr is None or not math.isfinite(norm_rr) or n < 20:
        return {"history_days": n, "percentile": None}

    below_eq = sum(1 for v in vals if v <= float(norm_rr))
    pct = round(below_eq / n * 100.0, 1)
    return {"history_days": n, "percentile": pct}


def record_skew_history(
    date_str: str,
    summary_dict: Optional[Dict[str, Any]],
    history_path: str = DEFAULT_SKEW_HISTORY_PATH,
    min_interval_sec: float = 300.0,
    force: bool = False,
) -> Dict[str, Any]:
    """
    Persist one EOD/latest skew record per date in `data/skew_history.json` (throttled to `min_interval_sec`),
    then return current history_days and empirical percentile.
    """
    if not date_str or not summary_dict or summary_dict.get("norm_rr") is None:
        return get_skew_percentile(summary_dict.get("norm_rr") if summary_dict else None, history_path=history_path)

    key = (history_path, date_str)
    now_ts = time.time()
    last_ts = _HISTORY_WRITE_TIMESTAMPS.get(key, 0.0)
    if force or (now_ts - last_ts) >= min_interval_sec:
        hist = _load_skew_history_file(history_path)
        hist[date_str] = {
            "norm_rr": round(float(summary_dict["norm_rr"]), 4),
            "raw_rr": round(float(summary_dict.get("raw_rr", summary_dict.get("current", 0.0))), 2),
            "atm_iv": round(float(summary_dict["atm_iv"]), 2) if summary_dict.get("atm_iv") is not None else None,
            "put_wing": round(float(summary_dict["put_wing"]), 2) if summary_dict.get("put_wing") is not None else None,
            "call_wing": round(float(summary_dict["call_wing"]), 2) if summary_dict.get("call_wing") is not None else None,
            "butterfly": round(float(summary_dict["butterfly"]), 2) if summary_dict.get("butterfly") is not None else None,
            "butterfly_norm": round(float(summary_dict["butterfly_norm"]), 4) if summary_dict.get("butterfly_norm") is not None else None,
            "regime": summary_dict.get("regime"),
        }
        # Trim to most recent ~504 trading days
        if len(hist) > 504:
            for old_d in sorted(hist.keys())[:-504]:
                hist.pop(old_d, None)
        try:
            os.makedirs(os.path.dirname(history_path), exist_ok=True)
            tmp_path = history_path + ".tmp"
            with open(tmp_path, "w", encoding="utf-8") as f:
                json.dump(hist, f, indent=2, sort_keys=True)
            os.replace(tmp_path, history_path)
            _HISTORY_WRITE_TIMESTAMPS[key] = now_ts
        except Exception:
            pass

    return get_skew_percentile(summary_dict.get("norm_rr"), history_path=history_path, exclude_date=date_str)


def get_latest_skew_history_record(history_path: str = DEFAULT_SKEW_HISTORY_PATH) -> Optional[Dict[str, Any]]:
    """Return the most recent EOD skew record from `data/skew_history.json`, or None if unavailable."""
    hist = _load_skew_history_file(history_path)
    if not hist:
        return None
    for d_str in sorted(hist.keys(), reverse=True):
        rec = hist.get(d_str)
        if isinstance(rec, dict) and isinstance(rec.get("norm_rr"), (int, float)) and math.isfinite(float(rec["norm_rr"])):
            return {"date": d_str, **rec}
    return None
