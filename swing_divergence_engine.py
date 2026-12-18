"""
Close-Only Spot-Vol Swing Sentiment Divergence Engine (SPX/VIX & NDX/VXN)
==========================================================================
Detects multi-session sentiment vs. price non-confirmations on a close-only basis:
  - BULLISH_LONG ("Stretched Fear"): Vol makes a higher closing high than a prior
    1-6 week swing peak while Spot holds at or above that prior swing's closing low.
  - BEARISH_SHORT ("Complacency / Exhaustion"): Vol makes a lower closing low than
    a prior 1-6 week swing trough while Spot fails to clear that swing's closing high.

Signals carry a Close-Confirmation lifecycle:
  - INTRADAY_WATCH: Active intraday (< 15:00 ET or GTH), awaiting closing auction.
  - CLOSE_WINDOW:   Still holding during 15:00-16:00 ET final hour ("into the close").
  - CLOSE_SETTLING: 16:00-16:15 ET curb / awaiting official vol settlement.
  - CLOSE_CONFIRMED: Locked in after >= 16:15 ET official settlement or historical replay.

Strictly causal (zero look-ahead) and shared across live WS, bootstrap, and replay.
"""

from typing import Any, Dict, List, Optional, Tuple
import numpy as np
import pandas as pd

DEFAULT_SWING_MIN_DAYS = 5
DEFAULT_SWING_MAX_DAYS = 30
DEFAULT_SWING_MIN_VIX_PTS = 0.40
DEFAULT_SWING_MAX_SPOT_DIST_PCT = 2.5
DEFAULT_SWING_WING = 2
DEFAULT_SWING_COOLDOWN = 3

_HIST_SCAN_CACHE: Dict[Tuple[Any, ...], List[Dict[str, Any]]] = {}
_HIST_SCAN_CACHE_MAX = 16


def normalize_swing_config(
    min_days: Any = DEFAULT_SWING_MIN_DAYS,
    max_days: Any = DEFAULT_SWING_MAX_DAYS,
    min_vix_pts: Any = DEFAULT_SWING_MIN_VIX_PTS,
    max_spot_dist_pct: Any = DEFAULT_SWING_MAX_SPOT_DIST_PCT,
    wing: Any = DEFAULT_SWING_WING,
    cooldown: Any = DEFAULT_SWING_COOLDOWN,
) -> Dict[str, Any]:
    """Clamp and normalize Swing Divergence parameters."""
    try:
        mn_d = max(3, min(20, int(min_days)))
    except (TypeError, ValueError):
        mn_d = DEFAULT_SWING_MIN_DAYS
    try:
        mx_d = max(10, min(60, int(max_days)))
    except (TypeError, ValueError):
        mx_d = DEFAULT_SWING_MAX_DAYS
    if mx_d < mn_d + 2:
        mx_d = min(60, mn_d + 2)
    try:
        mv_pts = max(0.10, min(5.0, float(min_vix_pts)))
    except (TypeError, ValueError):
        mv_pts = DEFAULT_SWING_MIN_VIX_PTS
    try:
        ms_pct = max(0.5, min(10.0, float(max_spot_dist_pct)))
    except (TypeError, ValueError):
        ms_pct = DEFAULT_SWING_MAX_SPOT_DIST_PCT
    try:
        w = max(1, min(4, int(wing)))
    except (TypeError, ValueError):
        w = DEFAULT_SWING_WING
    try:
        cd = max(0, min(15, int(cooldown)))
    except (TypeError, ValueError):
        cd = DEFAULT_SWING_COOLDOWN
    return {
        "min_days": mn_d,
        "max_days": mx_d,
        "min_vix_pts": round(mv_pts, 2),
        "max_spot_dist_pct": round(ms_pct, 2),
        "wing": w,
        "cooldown": cd,
    }


def _resolve_col(df: pd.DataFrame, col: str) -> Optional[str]:
    if col in df.columns:
        return col
    alt = f"{col}_close"
    if alt in df.columns:
        return alt
    return None


def _extract_close_arrays(
    df_daily: Optional[pd.DataFrame],
    spot_col: str = "spx",
    vol_col: str = "vix",
    max_date: Optional[str] = None,
    strict_lt: bool = False,
) -> Tuple[List[str], np.ndarray, np.ndarray]:
    """Extract sorted, deduplicated daily close dates, spot prices, and vol closes."""
    if df_daily is None or not isinstance(df_daily, pd.DataFrame) or df_daily.empty:
        return [], np.array([], dtype=float), np.array([], dtype=float)

    s_col = _resolve_col(df_daily, spot_col)
    v_col = _resolve_col(df_daily, vol_col)
    if not s_col or not v_col:
        return [], np.array([], dtype=float), np.array([], dtype=float)

    sub = df_daily[[s_col, v_col]].copy()
    sub.index = [str(idx)[:10] for idx in sub.index]
    sub = sub[~sub.index.duplicated(keep="last")].sort_index()
    if max_date:
        if strict_lt:
            sub = sub.loc[[d < max_date for d in sub.index]]
        else:
            sub = sub.loc[[d <= max_date for d in sub.index]]
    sub = sub.dropna()
    if sub.empty:
        return [], np.array([], dtype=float), np.array([], dtype=float)

    spots = pd.to_numeric(sub[s_col], errors="coerce").to_numpy(dtype=float)
    vols = pd.to_numeric(sub[v_col], errors="coerce").to_numpy(dtype=float)
    valid = np.isfinite(spots) & np.isfinite(vols) & (spots > 0.0) & (vols > 0.0)
    if not np.any(valid):
        return [], np.array([], dtype=float), np.array([], dtype=float)

    dates = [d for d, ok in zip(sub.index, valid) if ok]
    return dates, spots[valid], vols[valid]


def _classify_strength(abs_vix_excess: float) -> str:
    if abs_vix_excess >= 2.0:
        return "EXTREME"
    if abs_vix_excess >= 1.0:
        return "HIGH"
    return "MODERATE"


def _eval_direction(
    dates: List[str],
    spots: np.ndarray,
    vols: np.ndarray,
    idx_end_excl: int,
    curr_spot: float,
    curr_vol: float,
    cfg: Dict[str, Any],
    is_bullish: bool,
) -> Tuple[Optional[Dict[str, Any]], Optional[Dict[str, Any]]]:
    """
    Evaluate one divergence direction against prior completed closes [:idx_end_excl].
    Returns (triggered_setup, nearest_watch_pivot).
    """
    min_days = cfg["min_days"]
    max_days = cfg["max_days"]
    min_vix_pts = cfg["min_vix_pts"]
    max_spot_dist_pct = cfg["max_spot_dist_pct"]
    wing = cfg["wing"]

    w_start = max(wing, idx_end_excl - max_days)
    w_end = min(idx_end_excl - min_days, idx_end_excl - wing - 1)
    if w_end < w_start:
        return None, None

    best_setup: Optional[Dict[str, Any]] = None
    watch_pivot: Optional[Dict[str, Any]] = None

    for j in range(w_start, w_end + 1):
        win_v = vols[j - wing : j + wing + 1]
        is_pivot = (
            vols[j] >= float(np.max(win_v))
            if is_bullish
            else vols[j] <= float(np.min(win_v))
        )
        if not is_pivot:
            continue

        ref_vol = float(vols[j])
        s_start = max(0, j - 1)
        s_end = min(idx_end_excl, j + 2)
        spot_slice = spots[s_start:s_end]
        spot_rel = int(np.argmin(spot_slice)) if is_bullish else int(np.argmax(spot_slice))
        spot_anchor_idx = s_start + spot_rel
        ref_spot = float(spots[spot_anchor_idx])
        spot_anchor_date = dates[spot_anchor_idx]
        if ref_spot <= 0.0:
            continue

        vol_excess = float(curr_vol - ref_vol)
        spot_margin_pct = float((curr_spot / ref_spot - 1.0) * 100.0)
        sessions_ago = int(idx_end_excl - j)

        # Track the strongest anchor pivot in window for the Watch Radar
        if watch_pivot is None or (
            ref_vol > watch_pivot["ref_vol"] if is_bullish else ref_vol < watch_pivot["ref_vol"]
        ):
            trigger_vol = ref_vol + min_vix_pts if is_bullish else ref_vol - min_vix_pts
            watch_pivot = {
                "direction": "BULLISH_LONG" if is_bullish else "BEARISH_SHORT",
                "anchor_date": dates[j],
                "spot_anchor_date": spot_anchor_date,
                "sessions_ago": sessions_ago,
                "ref_vol": round(ref_vol, 2),
                "ref_spot": round(ref_spot, 2),
                "trigger_vol": round(trigger_vol, 2),
                "vol_dist_pts": round(trigger_vol - curr_vol, 2),
                "spot_margin_pct": round(spot_margin_pct, 2),
            }

        inter_vols = vols[j + 1 : idx_end_excl]
        inter_spots = spots[j + 1 : idx_end_excl]

        if is_bullish:
            fresh_vol = (len(inter_vols) == 0) or (curr_vol > float(np.max(inter_vols)))
            inter_spot_extreme = float(np.max(inter_spots)) if len(inter_spots) > 0 else curr_spot
            retrace_pct = (curr_spot / inter_spot_extreme - 1.0) * 100.0 if inter_spot_extreme > 0 else 0.0
            qualifies = (
                vol_excess >= min_vix_pts
                and fresh_vol
                and 0.0 <= spot_margin_pct <= max_spot_dist_pct
                and retrace_pct <= -0.5
            )
        else:
            fresh_vol = (len(inter_vols) == 0) or (curr_vol < float(np.min(inter_vols)))
            inter_spot_extreme = float(np.min(inter_spots)) if len(inter_spots) > 0 else curr_spot
            retrace_pct = (curr_spot / inter_spot_extreme - 1.0) * 100.0 if inter_spot_extreme > 0 else 0.0
            qualifies = (
                vol_excess <= -min_vix_pts
                and fresh_vol
                and -max_spot_dist_pct <= spot_margin_pct <= 0.0
                and retrace_pct >= 0.4
            )

        if not qualifies:
            continue

        if best_setup is None or (
            ref_vol > best_setup["ref_vol"] if is_bullish else ref_vol < best_setup["ref_vol"]
        ):
            best_setup = {
                "direction": "BULLISH_LONG" if is_bullish else "BEARISH_SHORT",
                "bias": "LONG_SPX" if is_bullish else "SHORT_SPX",
                "strength": _classify_strength(abs(vol_excess)),
                "anchor_idx": j,
                "anchor_date": dates[j],
                "spot_anchor_date": spot_anchor_date,
                "sessions_ago": sessions_ago,
                "ref_vol": round(ref_vol, 2),
                "ref_spot": round(ref_spot, 2),
                "spot": round(curr_spot, 2),
                "vol": round(curr_vol, 2),
                "vol_excess_pts": round(vol_excess, 2),
                "spot_margin_pct": round(spot_margin_pct, 2),
                "retrace_pct": round(retrace_pct, 2),
            }

    return best_setup, watch_pivot


def _eval_pair_against_history(
    dates: List[str],
    spots: np.ndarray,
    vols: np.ndarray,
    idx_end_excl: int,
    curr_spot: float,
    curr_vol: float,
    cfg: Dict[str, Any],
) -> Tuple[Optional[Dict[str, Any]], Optional[Dict[str, Any]], Dict[str, Optional[Dict[str, Any]]]]:
    """Evaluate both Bullish and Bearish setups plus Watch Radar pivots."""
    bull, bull_watch = _eval_direction(dates, spots, vols, idx_end_excl, curr_spot, curr_vol, cfg, True)
    bear, bear_watch = _eval_direction(dates, spots, vols, idx_end_excl, curr_spot, curr_vol, cfg, False)
    return bull, bear, {"bullish": bull_watch, "bearish": bear_watch}


def scan_historical_swing_divergences(
    df_daily: Optional[pd.DataFrame],
    spot_col: str = "spx",
    vol_col: str = "vix",
    max_date: Optional[str] = None,
    **kwargs: Any,
) -> List[Dict[str, Any]]:
    """
    Causally scan completed daily closes for Swing Sentiment Divergences.
    Each returned setup includes forward 5D/10D Spot returns when available.
    """
    cfg = normalize_swing_config(**kwargs)
    dates, spots, vols = _extract_close_arrays(df_daily, spot_col=spot_col, vol_col=vol_col, max_date=max_date)
    n = len(dates)
    start_idx = cfg["max_days"] + cfg["wing"] + 2
    if n <= start_idx:
        return []

    results: List[Dict[str, Any]] = []
    last_idx = {"BULLISH_LONG": -999, "BEARISH_SHORT": -999}
    cooldown = cfg["cooldown"]

    for i in range(start_idx, n):
        curr_spot = float(spots[i])
        curr_vol = float(vols[i])
        bull, bear, _ = _eval_pair_against_history(dates, spots, vols, i, curr_spot, curr_vol, cfg)

        for candidate in (bull, bear):
            if candidate is None:
                continue
            d_key = candidate["direction"]
            if (i - last_idx[d_key]) <= cooldown:
                continue
            last_idx[d_key] = i
            fwd5 = round(float((spots[i + 5] / curr_spot - 1.0) * 100.0), 2) if i + 5 < n else None
            fwd10 = round(float((spots[i + 10] / curr_spot - 1.0) * 100.0), 2) if i + 10 < n else None
            results.append({
                "date": dates[i],
                "direction": d_key,
                "bias": candidate["bias"],
                "strength": candidate["strength"],
                "phase": "CLOSE_CONFIRMED",
                "anchor_date": candidate["anchor_date"],
                "spot_anchor_date": candidate["spot_anchor_date"],
                "sessions_ago": candidate["sessions_ago"],
                "ref_spot": candidate["ref_spot"],
                "ref_vol": candidate["ref_vol"],
                "spot": candidate["spot"],
                "vol": candidate["vol"],
                "vol_excess_pts": candidate["vol_excess_pts"],
                "spot_margin_pct": candidate["spot_margin_pct"],
                "retrace_pct": candidate["retrace_pct"],
                "fwd_5d_pct": fwd5,
                "fwd_10d_pct": fwd10,
            })

    return results


def get_cached_historical_divergences(
    df_daily: Optional[pd.DataFrame],
    spot_col: str = "spx",
    vol_col: str = "vix",
    max_date: Optional[str] = None,
    **kwargs: Any,
) -> List[Dict[str, Any]]:
    """Cache historical divergence scans keyed by df_daily signature + config."""
    cfg = normalize_swing_config(**kwargs)
    dates, spots, vols = _extract_close_arrays(df_daily, spot_col=spot_col, vol_col=vol_col, max_date=max_date)
    if not dates:
        return []
    sig = (
        len(dates),
        dates[-1],
        round(float(spots[-1]), 4),
        round(float(vols[-1]), 4),
        spot_col,
        vol_col,
        max_date or "",
        cfg["min_days"],
        cfg["max_days"],
        cfg["min_vix_pts"],
        cfg["max_spot_dist_pct"],
        cfg["wing"],
        cfg["cooldown"],
    )
    if sig in _HIST_SCAN_CACHE:
        return _HIST_SCAN_CACHE[sig]

    scanned = scan_historical_swing_divergences(
        df_daily, spot_col=spot_col, vol_col=vol_col, max_date=max_date, **cfg
    )
    if len(_HIST_SCAN_CACHE) >= _HIST_SCAN_CACHE_MAX:
        _HIST_SCAN_CACHE.pop(next(iter(_HIST_SCAN_CACHE)))
    _HIST_SCAN_CACHE[sig] = scanned
    return scanned


def _determine_phase(
    now_et_hhmm: Optional[str],
    is_rth_active: bool,
    is_gth_active: bool,
    is_historical: bool,
    is_settling: bool = False,
) -> str:
    if is_historical:
        return "CLOSE_CONFIRMED"
    if is_settling:
        return "CLOSE_SETTLING"
    if now_et_hhmm:
        if now_et_hhmm >= "16:00" and not is_gth_active and not is_rth_active:
            return "CLOSE_CONFIRMED"
        if is_rth_active and "15:00" <= now_et_hhmm < "16:00":
            return "CLOSE_WINDOW"
    if not is_rth_active and not is_gth_active:
        return "CLOSE_CONFIRMED"
    return "INTRADAY_WATCH"


def _format_active_setup(
    setup: Dict[str, Any],
    phase: str,
    asset_label: str,
    vol_label: str,
    confluence_ctx: Optional[Dict[str, Any]],
) -> Dict[str, Any]:
    is_bull = setup["direction"] == "BULLISH_LONG"
    anchor_d = setup["anchor_date"]
    spot_d = setup.get("spot_anchor_date") or anchor_d
    ref_v = setup["ref_vol"]
    ref_s = setup["ref_spot"]
    v_ex = setup["vol_excess_pts"]
    s_mar = setup["spot_margin_pct"]
    if phase == "CLOSE_CONFIRMED":
        phase_lbl = "Close Confirmed"
    elif phase == "CLOSE_SETTLING":
        phase_lbl = "Settling (Awaiting 16:15 ET Close)"
    elif phase == "CLOSE_WINDOW":
        phase_lbl = "Close Window (15:00-16:00 ET)"
    else:
        phase_lbl = "Intraday Watch (Pre-Close)"

    if is_bull:
        headline = f"BULLISH DIVERGENCE ({phase_lbl})"
        description = (
            f"{vol_label} {setup['vol']:.2f} ({v_ex:+.2f} pts above {anchor_d} peak {ref_v:.2f}), "
            f"while {asset_label} {setup['spot']:,.2f} holds +{s_mar:.2f}% above {spot_d} low {ref_s:,.2f} — "
            f"stretched fear / non-confirmation."
        )
        invalidation_text = (
            f"Invalidated if {asset_label} closes below {ref_s:,.2f} or {vol_label} drops below {ref_v:.2f}."
        )
    else:
        headline = f"BEARISH DIVERGENCE ({phase_lbl})"
        description = (
            f"{vol_label} {setup['vol']:.2f} ({v_ex:+.2f} pts below {anchor_d} trough {ref_v:.2f}), "
            f"while {asset_label} {setup['spot']:,.2f} stalls {s_mar:+.2f}% under {spot_d} high {ref_s:,.2f} — "
            f"complacency / failed upside breakout."
        )
        invalidation_text = (
            f"Invalidated if {asset_label} closes above {ref_s:,.2f} or {vol_label} spikes above {ref_v:.2f}."
        )

    return {
        **setup,
        "phase": phase,
        "is_close_confirmed": phase == "CLOSE_CONFIRMED",
        "is_close_settling": phase == "CLOSE_SETTLING",
        "is_close_window": phase == "CLOSE_WINDOW",
        "headline": headline,
        "description": description,
        "invalidation_text": invalidation_text,
        "confluence": dict(confluence_ctx or {}),
    }


def evaluate_live_swing_divergence(
    df_daily: Optional[pd.DataFrame],
    live_spot: float,
    live_vol: float,
    session_date: Optional[str],
    now_et_hhmm: Optional[str] = None,
    is_rth_active: bool = False,
    is_gth_active: bool = False,
    is_historical: bool = False,
    is_settling: bool = False,
    spot_col: str = "spx",
    vol_col: str = "vix",
    asset_label: str = "SPX",
    vol_label: str = "VIX",
    confluence_ctx: Optional[Dict[str, Any]] = None,
    **kwargs: Any,
) -> Dict[str, Any]:
    """
    Evaluate live (or historical-close) Spot & Vol prices strictly against completed
    prior daily closes (< session_date) and return active setup + Watch Radar levels.
    """
    cfg = normalize_swing_config(**kwargs)
    phase = _determine_phase(
        now_et_hhmm,
        is_rth_active,
        is_gth_active,
        is_historical,
        is_settling=is_settling,
    )

    empty_resp: Dict[str, Any] = {
        "active": None,
        "phase": phase,
        "session_date": session_date,
        "asset_label": asset_label,
        "vol_label": vol_label,
        "watch_levels": {"bullish": None, "bearish": None},
        "config": cfg,
    }

    if live_spot is None or live_vol is None or live_spot <= 0 or live_vol <= 0:
        return empty_resp

    dates, spots, vols = _extract_close_arrays(
        df_daily,
        spot_col=spot_col,
        vol_col=vol_col,
        max_date=session_date,
        strict_lt=bool(session_date),
    )
    if len(dates) < cfg["min_days"] + cfg["wing"] + 1:
        return empty_resp

    bull, bear, watch_levels = _eval_pair_against_history(
        dates, spots, vols, len(dates), float(live_spot), float(live_vol), cfg
    )

    chosen: Optional[Dict[str, Any]] = None
    if bull and bear:
        chosen = bull if abs(bull["vol_excess_pts"]) >= abs(bear["vol_excess_pts"]) else bear
    else:
        chosen = bull or bear

    active_payload = (
        _format_active_setup(chosen, phase, asset_label, vol_label, confluence_ctx)
        if chosen is not None
        else None
    )

    return {
        "active": active_payload,
        "phase": phase,
        "session_date": session_date,
        "asset_label": asset_label,
        "vol_label": vol_label,
        "watch_levels": watch_levels,
        "config": cfg,
    }
