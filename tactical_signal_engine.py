"""
Transparent EOD 7DTE Tactical Regime Signal Engine (1-5 Scale)
============================================================
Builds a strictly causal, non-overfit 1-5 score for 5-trading-day (~7 DTE)
SPX directional/option positioning using 3 orthogonal pillars:
  1. Term Structure Complacency / Fear Kink (35%): VIX9D/VIX & VIX/VIX3M
  2. Short-Term Return Extension at Highs (30%): 5D & 10D vol-normalized ext + Dist to 20D High
  3. Quiet Tail-Vol Bid / Stress Ratio (35%): (dVVIX_3d - 2*dVIX_3d), VVIX/VIX, (VXN - VIX)

All z-scores use rolling 126D causal windows (min 63D) clipped to [-2.5, +2.5],
mapped via causal expanding historical percentiles to 1 (Strong Bearish) .. 5 (Strong Bullish).
"""

import math
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
import pandas as pd
from scipy.stats import norm

REQUIRED_COLS = ["spx", "vix", "vix9d", "vix3m", "vvix", "vxn"]

SCORE_META: Dict[int, Dict[str, Any]] = {
    1: {
        "label": "Strong Bearish / Capped",
        "short_label": "BEARISH",
        "tone": "rose",
        "bias": "Bearish / Capped Upside",
        "structures": [
            "7DTE Short 30Δ/15Δ Call Spread",
            "Long 21D 60Δ / Short 7D 30Δ Put Diagonal",
        ],
        "warning": "Avoid Short Put Spreads or Call Diagonals (historically negative expectancy in Score 1).",
    },
    2: {
        "label": "Mild Bearish / Caution",
        "short_label": "MILD BEAR",
        "tone": "amber",
        "bias": "Mildly Capped / Caution",
        "structures": [
            "Light Short 30Δ Call Spread or Hedge",
            "Reduced Long Beta Size",
        ],
        "warning": "Mid-distribution caution zone: smaller edge than Score 1.",
    },
    3: {
        "label": "Neutral / Low Information",
        "short_label": "NEUTRAL",
        "tone": "slate",
        "bias": "Neutral / Structural Drift",
        "structures": [
            "Stand Aside on Directional Bets",
            "Standard 30Δ Put Spread Carry Only",
        ],
        "warning": "No tactical vol-surface extreme; SPX structural drift favors passive short puts over directional calls.",
    },
    4: {
        "label": "Mild Bullish",
        "short_label": "MILD BULL",
        "tone": "teal",
        "bias": "Constructive / Elevated Front Vol",
        "structures": [
            "7DTE Short 30Δ/15Δ Put Spread",
            "Long 21D 60Δ / Short 7D 30Δ Call Diagonal",
        ],
        "warning": "Monitor 9D/30D kink if front fear escalates before entering longs.",
    },
    5: {
        "label": "Strong Bullish / Exhaustion",
        "short_label": "BULLISH",
        "tone": "emerald",
        "bias": "Bullish / Fear & Tail-Vol Exhaustion",
        "structures": [
            "7DTE Short 30Δ/15Δ Put Spread (Crush Play)",
            "Long 21D 60Δ / Short 7D 30Δ Call Diagonal (on VIX↑ + VVIX Lag)",
        ],
        "warning": "Best long SPX / Call Diagonal entries occur on panic closes (VIX↑ while VVIX lags); wait for 9D/30D Kink Fade if optimizing Short Put Spread PF.",
    },
}


def _sf(val: Any) -> Optional[float]:
    if val is None:
        return None
    try:
        f = float(val)
        return None if (math.isnan(f) or math.isinf(f)) else f
    except (TypeError, ValueError):
        return None


def _r(val: Any, nd: int = 2) -> Optional[float]:
    f = _sf(val)
    return round(f, nd) if f is not None else None


def _zroll(s: pd.Series, win: int = 126) -> pd.Series:
    mu = s.rolling(win, min_periods=63).mean()
    sd = s.rolling(win, min_periods=63).std().replace(0, np.nan)
    return ((s - mu) / sd).clip(-2.5, 2.5)


def _pct_to_score(pct: float) -> int:
    if pct <= 0.15:
        return 1
    if pct <= 0.35:
        return 2
    if pct <= 0.65:
        return 3
    if pct <= 0.85:
        return 4
    return 5


def _bs_price(S: float, K: float, T: float, sig: float, right: str = "C", r: float = 0.045) -> float:
    if T <= 1e-8:
        return max(0.0, S - K) if right == "C" else max(0.0, K - S)
    sq_t = math.sqrt(T)
    d1 = (math.log(S / K) + (r + 0.5 * sig * sig) * T) / (sig * sq_t)
    d2 = d1 - sig * sq_t
    if right == "C":
        return float(S * norm.cdf(d1) - K * math.exp(-r * T) * norm.cdf(d2))
    return float(K * math.exp(-r * T) * norm.cdf(-d2) - S * norm.cdf(-d1))


def _strike_for_delta(S: float, T: float, sig: float, target_delta: float, right: str = "C", r: float = 0.045) -> float:
    d1 = norm.ppf(target_delta) if right == "C" else norm.ppf(1.0 + target_delta)
    return float(S * math.exp(-d1 * sig * math.sqrt(T) + (r + 0.5 * sig * sig) * T))


def _prepare_daily_frame(
    df_daily: pd.DataFrame,
    df_daily_ohlc: Optional[pd.DataFrame] = None,
) -> pd.DataFrame:
    if df_daily is None or df_daily.empty:
        return pd.DataFrame()
    missing = [c for c in REQUIRED_COLS if c not in df_daily.columns]
    if missing:
        return pd.DataFrame()

    df = df_daily[REQUIRED_COLS].copy()
    df.index = pd.to_datetime(df.index.astype(str).str.slice(0, 10))
    df = df[~df.index.duplicated(keep="last")].sort_index()
    for c in REQUIRED_COLS:
        df[c] = pd.to_numeric(df[c], errors="coerce")
    df = df.dropna(subset=REQUIRED_COLS)

    spx_high = df["spx"].copy()
    spx_low = df["spx"].copy()
    if df_daily_ohlc is not None and not df_daily_ohlc.empty:
        ohlc_idx = pd.to_datetime(df_daily_ohlc.index.astype(str).str.slice(0, 10))
        if "spx_high" in df_daily_ohlc.columns:
            ohlc_h = pd.Series(df_daily_ohlc["spx_high"].values, index=ohlc_idx)
            ohlc_h = pd.to_numeric(ohlc_h[~ohlc_h.index.duplicated(keep="last")], errors="coerce")
            aligned_h = ohlc_h.reindex(df.index)
            spx_high = aligned_h.where(aligned_h.notna() & (aligned_h > 0), df["spx"])
        if "spx_low" in df_daily_ohlc.columns:
            ohlc_l = pd.Series(df_daily_ohlc["spx_low"].values, index=ohlc_idx)
            ohlc_l = pd.to_numeric(ohlc_l[~ohlc_l.index.duplicated(keep="last")], errors="coerce")
            aligned_l = ohlc_l.reindex(df.index)
            spx_low = aligned_l.where(aligned_l.notna() & (aligned_l > 0), df["spx"])
    df["spx_high"] = spx_high
    df["spx_low"] = spx_low
    return df


def _compute_factor_series(df: pd.DataFrame) -> Dict[str, pd.Series]:
    ret = np.log(df["spx"] / df["spx"].shift(1))
    rv20 = ret.rolling(20).std() * math.sqrt(252.0) * 100.0

    r_9_30 = df["vix9d"] / df["vix"].replace(0, np.nan)
    r_30_90 = df["vix"] / df["vix3m"].replace(0, np.nan)

    denom5 = (rv20 / 100.0) * math.sqrt(5.0 / 252.0)
    denom10 = (rv20 / 100.0) * math.sqrt(10.0 / 252.0)
    ext5 = np.log(df["spx"] / df["spx"].shift(5)) / denom5.replace(0, np.nan)
    ext10 = np.log(df["spx"] / df["spx"].shift(10)) / denom10.replace(0, np.nan)
    dist_hi20 = (df["spx"] / df["spx_high"].rolling(20).max().replace(0, np.nan) - 1.0) * 100.0

    vvix_vix = df["vvix"] / df["vix"].replace(0, np.nan)
    quiet_vvix = df["vvix"].diff(3) - 2.0 * df["vix"].diff(3)
    vxn_vix = df["vxn"] - df["vix"]

    z_9_30 = _zroll(r_9_30)
    z_30_90 = _zroll(r_30_90)
    z_ext5 = _zroll(ext5)
    z_ext10 = _zroll(ext10)
    z_hi20 = _zroll(dist_hi20)
    z_qvvx = _zroll(quiet_vvix)
    z_vv_v = _zroll(vvix_vix)
    z_vxn = _zroll(vxn_vix)

    p_term = 0.60 * z_9_30 + 0.40 * z_30_90
    p_ext = -(0.40 * z_ext5 + 0.35 * z_ext10 + 0.25 * z_hi20)
    p_tail = -(0.45 * z_qvvx + 0.35 * z_vv_v + 0.20 * z_vxn)
    comp = 0.35 * p_term + 0.30 * p_ext + 0.35 * p_tail

    # Asymmetric Long-Side Confirmation Boosters (non-scoring guardrails)
    vrp = df["vix"] - rv20
    skew63 = ret.rolling(63).skew()
    day_range = (df["spx_high"] - df["spx_low"]).replace(0, np.nan)
    cir = ((df["spx"] - df["spx_low"]) / day_range).clip(0.0, 1.0).fillna(0.5)
    z_vrp = _zroll(vrp)
    z_skew63 = _zroll(skew63)
    z_cir_low = -_zroll(cir)

    return {
        "r_9_30": r_9_30,
        "r_30_90": r_30_90,
        "rv20": rv20,
        "ext5": ext5,
        "ext10": ext10,
        "dist_hi20": dist_hi20,
        "vvix_vix": vvix_vix,
        "quiet_vvix": quiet_vvix,
        "vxn_vix": vxn_vix,
        "p_term": p_term,
        "p_ext": p_ext,
        "p_tail": p_tail,
        "comp": comp,
        "vrp": vrp,
        "skew63": skew63,
        "cir": cir,
        "z_vrp": z_vrp,
        "z_skew63": z_skew63,
        "z_cir_low": z_cir_low,
    }


def _expanding_pct_series(s: pd.Series) -> pd.Series:
    pcts = pd.Series(index=s.index, dtype=float)
    for i in range(126, len(s)):
        val = s.iloc[i]
        hist = s.iloc[63:i].dropna()
        if pd.notna(val) and len(hist) >= 60:
            pcts.iloc[i] = float((hist <= val).mean())
    return pcts


def _compute_causal_scores(comp: pd.Series) -> Tuple[pd.Series, pd.Series]:
    scores = pd.Series(index=comp.index, dtype=float)
    pcts = pd.Series(index=comp.index, dtype=float)
    for i in range(126, len(comp)):
        val = comp.iloc[i]
        hist = comp.iloc[63:i].dropna()
        if pd.notna(val) and len(hist) >= 60:
            pct = float((hist <= val).mean())
            pcts.iloc[i] = pct
            scores.iloc[i] = _pct_to_score(pct)
    return scores, pcts


def _build_snapshot_payload(
    df: pd.DataFrame,
    fac: Dict[str, pd.Series],
    scores: pd.Series,
    pcts: pd.Series,
    pct_skew63: pd.Series,
    pct_vrp: pd.Series,
    pct_cir_low: pd.Series,
    idx: int,
    mode: str,
    as_of_label: str,
) -> Optional[Dict[str, Any]]:
    sc_val = _sf(scores.iloc[idx])
    pct_val = _sf(pcts.iloc[idx])
    comp_val = _sf(fac["comp"].iloc[idx])
    if sc_val is None or pct_val is None or comp_val is None:
        return None
    sc = int(round(sc_val))
    meta = SCORE_META.get(sc, SCORE_META[3])

    vix_cur = float(df["vix"].iloc[idx])
    vix_prev = float(df["vix"].iloc[idx - 1]) if idx > 0 else vix_cur
    vix_chg = vix_cur - vix_prev

    r9_series = fac["r_9_30"].iloc[max(0, idx - 2):idx + 1]
    kink_fade = float(r9_series.max() - fac["r_9_30"].iloc[idx]) if not r9_series.empty else 0.0

    timing_tag = None
    if sc == 5:
        if vix_chg > 0:
            timing_tag = "PANIC EXHAUSTION (VIX↑ / VVIX Lag)"
        elif kink_fade > 0.005:
            timing_tag = "9D KINK FADE (Vol Crush Setup)"
        else:
            timing_tag = "VOL FADING (Late Bounce)"
    elif sc == 1:
        timing_tag = "COMPLACENT EXTENSION (Prime Call-Spread / Put-Diag Zone)"

    spx_cur = float(df["spx"].iloc[idx])
    spx_prev = float(df["spx"].iloc[idx - 1]) if idx > 0 else spx_cur
    spx_chg_pct = ((spx_cur / spx_prev) - 1.0) * 100.0 if spx_prev > 0 else 0.0

    # Long-Side Confirmation Boosters
    sk_raw = _sf(fac["skew63"].iloc[idx])
    vrp_raw = _sf(fac["vrp"].iloc[idx])
    cir_raw = _sf(fac["cir"].iloc[idx])
    sk_p = _sf(pct_skew63.iloc[idx])
    vrp_p = _sf(pct_vrp.iloc[idx])
    cir_p = _sf(pct_cir_low.iloc[idx])
    lc_items = [
        {
            "key": "skew63",
            "name": "63D Skew",
            "active": bool(sk_p is not None and sk_p >= 0.85),
            "raw_label": f"{sk_raw:+.2f}" if sk_raw is not None else "--",
            "pct": round(sk_p * 100.0, 1) if sk_p is not None else None,
            "z": _r(fac["z_skew63"].iloc[idx], 2),
            "target": "30Δ PS & 60/30 CD",
        },
        {
            "key": "vrp",
            "name": "VRP (VIX−RV20)",
            "active": bool(vrp_p is not None and vrp_p >= 0.85),
            "raw_label": f"{vrp_raw:+.1f} pts" if vrp_raw is not None else "--",
            "pct": round(vrp_p * 100.0, 1) if vrp_p is not None else None,
            "z": _r(fac["z_vrp"].iloc[idx], 2),
            "target": "30Δ PS (Vol Crush)",
        },
        {
            "key": "cir_low",
            "name": "CIR Low Close",
            "active": bool((cir_p is not None and cir_p >= 0.85) or (cir_raw is not None and cir_raw <= 0.15)),
            "raw_label": f"{round(cir_raw * 100)}% rng" if cir_raw is not None else "--",
            "pct": round(cir_p * 100.0, 1) if cir_p is not None else None,
            "z": _r(fac["z_cir_low"].iloc[idx], 2),
            "target": "30Δ PS & 60/30 CD",
        },
    ]
    blocked_bear = (sc == 1)
    active_cnt = sum(1 for it in lc_items if it["active"])
    long_confirmations = {
        "items": lc_items,
        "active_count": active_cnt,
        "blocked_by_bear": blocked_bear,
        "badge": "BLOCKED (SCORE 1)" if blocked_bear else f"{active_cnt}/3 CONFIRMED",
    }

    return {
        "mode": mode,
        "date": df.index[idx].strftime("%Y-%m-%d"),
        "as_of_label": as_of_label,
        "score": sc,
        "percentile": round(pct_val * 100.0, 1),
        "composite_z": round(comp_val, 2),
        "label": meta["label"],
        "short_label": meta["short_label"],
        "tone": meta["tone"],
        "bias": meta["bias"],
        "timing_tag": timing_tag,
        "structures": meta["structures"],
        "warning": meta["warning"],
        "long_confirmations": long_confirmations,
        "spx": round(spx_cur, 2),
        "spx_chg_pct": round(spx_chg_pct, 2),
        "vix": round(vix_cur, 2),
        "vix_chg_pts": round(vix_chg, 2),
        "pillars": [
            {
                "key": "term",
                "name": "Term Structure",
                "weight": 0.35,
                "z": _r(fac["p_term"].iloc[idx], 2),
                "summary": f"9D/30D {_r(fac['r_9_30'].iloc[idx], 3)} · 30D/90D {_r(fac['r_30_90'].iloc[idx], 3)}",
                "bull_hint": "Inverted Front Vol (+)",
                "bear_hint": "Deep Contango (−)",
            },
            {
                "key": "ext",
                "name": "Return Extension",
                "weight": 0.30,
                "z": _r(fac["p_ext"].iloc[idx], 2),
                "summary": f"5D {_r(fac['ext5'].iloc[idx], 2)}σ · 10D {_r(fac['ext10'].iloc[idx], 2)}σ · Hi20 {_r(fac['dist_hi20'].iloc[idx], 2)}%",
                "bull_hint": "Oversold Washout (+)",
                "bear_hint": "Stretched at Highs (−)",
            },
            {
                "key": "tail",
                "name": "Tail-Vol (VVIX/VXN)",
                "weight": 0.35,
                "z": _r(fac["p_tail"].iloc[idx], 2),
                "summary": f"VVIX/VIX {_r(fac['vvix_vix'].iloc[idx], 2)} · 3D QBid {_r(fac['quiet_vvix'].iloc[idx], 2)} · VXN-VIX {_r(fac['vxn_vix'].iloc[idx], 2)}",
                "bull_hint": "VVIX Lagging Panic (+)",
                "bear_hint": "Quiet Tail Hedge Bid (−)",
            },
        ],
    }


def _compute_price_ladder(
    df: pd.DataFrame,
    fac: Dict[str, pd.Series],
    last_idx: int,
) -> Dict[str, Any]:
    """Evaluate what-if SPX close-price sensitivity across +-40 pts in 10-pt steps."""
    trail = df.iloc[max(0, last_idx - 150):last_idx + 1].copy()
    hist_comp = fac["comp"].iloc[63:last_idx].dropna()
    if len(trail) < 80 or len(hist_comp) < 60:
        return {"beta": -0.85, "rows": []}

    # Causal 60D empirical SPX% -> VIX pt beta
    spx_pct = trail["spx"].iloc[:-1].pct_change() * 100.0
    vix_chg = trail["vix"].iloc[:-1].diff()
    pair = pd.concat([spx_pct, vix_chg], axis=1).dropna().iloc[-60:]
    beta = -0.85
    if len(pair) >= 20 and pair.iloc[:, 0].var() > 1e-8:
        cov = float(np.cov(pair.iloc[:, 0].values, pair.iloc[:, 1].values, ddof=0)[0, 1])
        var_x = float(np.var(pair.iloc[:, 0].values, ddof=0))
        b_raw = cov / var_x
        if math.isfinite(b_raw):
            beta = max(-1.8, min(-0.3, b_raw))

    base_spx = float(trail["spx"].iloc[-1])
    base_hi = float(trail["spx_high"].iloc[-1])
    base_vix = float(trail["vix"].iloc[-1])
    base_vix9d = float(trail["vix9d"].iloc[-1])
    base_vix3m = float(trail["vix3m"].iloc[-1])
    base_vxn = float(trail["vxn"].iloc[-1])
    prev_spx = float(trail["spx"].iloc[-2]) if len(trail) >= 2 else base_spx
    center_spx = round(base_spx / 5.0) * 5.0

    rows: List[Dict[str, Any]] = []
    for step in range(40, -45, -10):  # +40 down to -40 (top = higher SPX)
        syn_spx = max(100.0, center_spx + float(step))
        d_spx_pct = ((syn_spx / base_spx) - 1.0) * 100.0 if base_spx > 0 else 0.0
        d_vix = beta * d_spx_pct

        sim = trail.copy()
        sim_last = sim.index[-1]
        sim.loc[sim_last, "spx"] = syn_spx
        sim.loc[sim_last, "spx_high"] = max(base_hi, syn_spx)
        sim.loc[sim_last, "vix"] = max(6.0, base_vix + d_vix)
        sim.loc[sim_last, "vix9d"] = max(6.0, base_vix9d + 1.25 * d_vix)
        sim.loc[sim_last, "vix3m"] = max(6.0, base_vix3m + 0.65 * d_vix)
        sim.loc[sim_last, "vxn"] = max(6.0, base_vxn + 1.10 * d_vix)

        sim_fac = _compute_factor_series(sim)
        comp_val = _sf(sim_fac["comp"].iloc[-1])
        if comp_val is None:
            continue
        pct = float((hist_comp <= comp_val).mean())
        sc = _pct_to_score(pct)
        day_pct = ((syn_spx / prev_spx) - 1.0) * 100.0 if prev_spx > 0 else 0.0
        rows.append({
            "delta_pts": step,
            "spx": round(syn_spx, 2),
            "day_chg_pct": round(day_pct, 2),
            "est_vix": round(float(sim.loc[sim_last, "vix"]), 2),
            "score": sc,
            "percentile": round(pct * 100.0, 1),
            "composite_z": round(comp_val, 2),
            "is_current": abs(syn_spx - base_spx) <= 5.0,
        })

    # Ensure strictly one row carries is_current (closest to actual base_spx)
    if rows:
        for rw in rows:
            rw["is_current"] = False
        best_i = min(range(len(rows)), key=lambda j: abs(rows[j]["spx"] - base_spx))
        rows[best_i]["is_current"] = True

    return {"beta": round(beta, 2), "rows": rows}


def _bucket_stats(
    fwd_ret5: pd.Series,
    cs_pnl: pd.Series,
    cs_win: pd.Series,
    pd_pnl: pd.Series,
    pd_win: pd.Series,
    ps_pnl: pd.Series,
    ps_win: pd.Series,
    cd_pnl: pd.Series,
    cd_win: pd.Series,
    mask: pd.Series,
) -> Dict[str, Any]:
    n = int(mask.sum())
    if n == 0:
        return {"n": 0}

    def _agg(pnl_s: pd.Series, win_s: pd.Series) -> Dict[str, Any]:
        p = pnl_s[mask].dropna()
        w = win_s[mask].dropna()
        if p.empty:
            return {"win_pct": None, "avg_ret_pct": None, "pf": None}
        gross_win = float(p[p > 0].sum())
        gross_loss = float(-p[p < 0].sum())
        pf = 99.99 if (gross_loss <= 1e-9 and gross_win > 0) else (gross_win / gross_loss if gross_loss > 1e-9 else 0.0)
        return {
            "win_pct": round(float(w.mean()) * 100.0, 1),
            "avg_ret_pct": round(float(p.mean()) * 100.0, 2),
            "pf": round(min(99.99, pf), 2),
        }

    return {
        "n": n,
        "avg_5d_spx_pct": round(float(fwd_ret5[mask].mean()), 2),
        "short_cs_30d": _agg(cs_pnl, cs_win),
        "put_diag_60_30": _agg(pd_pnl, pd_win),
        "short_ps_30d": _agg(ps_pnl, ps_win),
        "call_diag_60_30": _agg(cd_pnl, cd_win),
    }


def _non_overlapping_mask(cond_mask: pd.Series, cooldown: int = 5) -> pd.Series:
    idx_list = np.where(cond_mask.values)[0]
    chosen = np.zeros(len(cond_mask), dtype=bool)
    last_i = -999
    for idx in idx_list:
        if idx - last_i >= cooldown:
            chosen[idx] = True
            last_i = idx
    return pd.Series(chosen, index=cond_mask.index)


def _compute_walkforward_backtest(
    df: pd.DataFrame,
    scores: pd.Series,
    fac: Dict[str, pd.Series],
    pct_skew63: pd.Series,
    pct_vrp: pd.Series,
    pct_cir_low: pd.Series,
) -> Dict[str, Any]:
    H = 5
    fwd_ret5 = (df["spx"].shift(-H) / df["spx"] - 1.0) * 100.0

    cs_pnl = pd.Series(index=df.index, dtype=float)
    cs_win = pd.Series(index=df.index, dtype=float)
    pd_pnl = pd.Series(index=df.index, dtype=float)
    pd_win = pd.Series(index=df.index, dtype=float)
    ps_pnl = pd.Series(index=df.index, dtype=float)
    ps_win = pd.Series(index=df.index, dtype=float)
    cd_pnl = pd.Series(index=df.index, dtype=float)
    cd_win = pd.Series(index=df.index, dtype=float)

    T7, T21, T14 = 7.0 / 365.0, 21.0 / 365.0, 14.0 / 365.0
    for i in range(len(df) - H):
        S0 = float(df["spx"].iloc[i])
        S1 = float(df["spx"].iloc[i + H])
        sig7 = float(df["vix9d"].iloc[i]) / 100.0
        sig21 = float(df["vix"].iloc[i]) / 100.0
        sig14_end = float(df["vix"].iloc[i + H]) / 100.0
        if not (0.05 < sig7 < 1.5 and 0.05 < sig21 < 1.5 and 0.05 < sig14_end < 1.5):
            continue

        # 1. Bearish Credit: 7DTE Short 30D/15D Call Spread
        k_c30 = _strike_for_delta(S0, T7, sig7 * 0.92, 0.30, "C")
        k_c15 = _strike_for_delta(S0, T7, sig7 * 0.87, 0.15, "C")
        cred_c = _bs_price(S0, k_c30, T7, sig7 * 0.92, "C") - _bs_price(S0, k_c15, T7, sig7 * 0.87, "C")
        pnl_c = cred_c - (max(0.0, S1 - k_c30) - max(0.0, S1 - k_c15))
        cs_pnl.iloc[i] = pnl_c / max(1.0, (k_c15 - k_c30) - cred_c)
        cs_win.iloc[i] = 1.0 if pnl_c > 0 else 0.0

        # 2. Bearish Debit: Long 21D 60D Put / Short 7D 30D Put Diagonal
        k_p60 = _strike_for_delta(S0, T21, sig21 * 0.97, -0.60, "P")
        k_p30 = _strike_for_delta(S0, T7, sig7 * 1.07, -0.30, "P")
        deb_p = _bs_price(S0, k_p60, T21, sig21 * 0.97, "P") - _bs_price(S0, k_p30, T7, sig7 * 1.07, "P")
        if deb_p > 1.0:
            pnl_p = (_bs_price(S1, k_p60, T14, sig14_end * 0.99, "P") - max(0.0, k_p30 - S1)) - deb_p
            pd_pnl.iloc[i] = pnl_p / deb_p
            pd_win.iloc[i] = 1.0 if pnl_p > 0 else 0.0

        # 3. Bullish Credit: 7DTE Short 30D/15D Put Spread
        k_p15 = _strike_for_delta(S0, T7, sig7 * 1.15, -0.15, "P")
        cred_p = _bs_price(S0, k_p30, T7, sig7 * 1.07, "P") - _bs_price(S0, k_p15, T7, sig7 * 1.15, "P")
        pnl_ps = cred_p - (max(0.0, k_p30 - S1) - max(0.0, k_p15 - S1))
        ps_pnl.iloc[i] = pnl_ps / max(1.0, (k_p30 - k_p15) - cred_p)
        ps_win.iloc[i] = 1.0 if pnl_ps > 0 else 0.0

        # 4. Bullish Debit: Long 21D 60D Call / Short 7D 30D Call Diagonal
        k_c60 = _strike_for_delta(S0, T21, sig21 * 1.03, 0.60, "C")
        deb_c = _bs_price(S0, k_c60, T21, sig21 * 1.03, "C") - _bs_price(S0, k_c30, T7, sig7 * 0.92, "C")
        if deb_c > 1.0:
            pnl_cd = (_bs_price(S1, k_c60, T14, sig14_end * 1.01, "C") - max(0.0, S1 - k_c30)) - deb_c
            cd_pnl.iloc[i] = pnl_cd / deb_c
            cd_win.iloc[i] = 1.0 if pnl_cd > 0 else 0.0

    m_all = scores.notna() & fwd_ret5.notna() & cs_pnl.notna() & ps_pnl.notna()
    if int(m_all.sum()) == 0:
        return {"available": False}

    idx_valid = df.index[m_all]
    by_score = {
        str(k): _bucket_stats(fwd_ret5, cs_pnl, cs_win, pd_pnl, pd_win, ps_pnl, ps_win, cd_pnl, cd_win, m_all & (scores == k))
        for k in (1, 2, 3, 4, 5)
    }

    m1_no = _non_overlapping_mask(m_all & (scores == 1), 5)
    m5_no = _non_overlapping_mask(m_all & (scores == 5), 5)
    m_base_no = _non_overlapping_mask(m_all, 5)

    m_skew = m_all & (pct_skew63 >= 0.85)
    m_vrp = m_all & (pct_vrp >= 0.85)
    m_cir = m_all & ((pct_cir_low >= 0.85) | (fac["cir"] <= 0.15))

    def _booster_row(m_b: pd.Series) -> Dict[str, Any]:
        bs = _bucket_stats(fwd_ret5, cs_pnl, cs_win, pd_pnl, pd_win, ps_pnl, ps_win, cd_pnl, cd_win, m_b)
        return {
            "n": bs.get("n", 0),
            "avg_5d_spx_pct": bs.get("avg_5d_spx_pct"),
            "short_ps_30d": bs.get("short_ps_30d"),
            "call_diag_60_30": bs.get("call_diag_60_30"),
        }

    return {
        "available": True,
        "date_range": f"{idx_valid[0].strftime('%Y-%m-%d')} -> {idx_valid[-1].strftime('%Y-%m-%d')}",
        "all_days": _bucket_stats(fwd_ret5, cs_pnl, cs_win, pd_pnl, pd_win, ps_pnl, ps_win, cd_pnl, cd_win, m_all),
        "by_score": by_score,
        "non_overlapping": {
            "cooldown_days": 5,
            "score_1": _bucket_stats(fwd_ret5, cs_pnl, cs_win, pd_pnl, pd_win, ps_pnl, ps_win, cd_pnl, cd_win, m1_no),
            "score_5": _bucket_stats(fwd_ret5, cs_pnl, cs_win, pd_pnl, pd_win, ps_pnl, ps_win, cd_pnl, cd_win, m5_no),
            "baseline": _bucket_stats(fwd_ret5, cs_pnl, cs_win, pd_pnl, pd_win, ps_pnl, ps_win, cd_pnl, cd_win, m_base_no),
        },
        "long_boosters": {
            "skew63": _booster_row(m_skew),
            "vrp": _booster_row(m_vrp),
            "cir_low": _booster_row(m_cir),
        },
    }


def compute_tactical_regime_signal(
    df_daily: pd.DataFrame,
    df_daily_ohlc: Optional[pd.DataFrame] = None,
    live_override: Optional[Dict[str, Any]] = None,
    cached_backtest: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """
    Evaluate Official EOD + optional Live Intraday Preview 1-5 Tactical Signal,
    9-row SPX close-price ladder, trailing 15-session history, and causal walk-forward backtest.
    """
    df = _prepare_daily_frame(df_daily, df_daily_ohlc)
    if df.empty or len(df) < 130:
        return {
            "ready": False,
            "reason": f"Need at least 130 valid daily rows across {REQUIRED_COLS} (have {len(df)}).",
        }

    fac = _compute_factor_series(df)
    scores, pcts = _compute_causal_scores(fac["comp"])
    pct_skew63 = _expanding_pct_series(fac["z_skew63"])
    pct_vrp = _expanding_pct_series(fac["z_vrp"])
    pct_cir_low = _expanding_pct_series(fac["z_cir_low"])
    last_idx = len(df) - 1
    eod_snap = _build_snapshot_payload(
        df,
        fac,
        scores,
        pcts,
        pct_skew63,
        pct_vrp,
        pct_cir_low,
        last_idx,
        mode="EOD",
        as_of_label=f"EOD Close ({df.index[last_idx].strftime('%Y-%m-%d')})",
    )
    if eod_snap is None:
        return {"ready": False, "reason": "Insufficient causal warmup history for quantile scoring."}

    # Recent 15 sessions (from completed EOD history)
    recent_sessions: List[Dict[str, Any]] = []
    start_rec = max(126, len(df) - 15)
    for i in range(start_rec, len(df)):
        sc_i = _sf(scores.iloc[i])
        if sc_i is None:
            continue
        recent_sessions.append({
            "date": df.index[i].strftime("%Y-%m-%d"),
            "spx": _r(df["spx"].iloc[i], 2),
            "vix": _r(df["vix"].iloc[i], 2),
            "score": int(round(sc_i)),
            "percentile": _r(float(pcts.iloc[i]) * 100.0, 1),
            "composite_z": _r(fac["comp"].iloc[i], 2),
            "p_term": _r(fac["p_term"].iloc[i], 2),
            "p_ext": _r(fac["p_ext"].iloc[i], 2),
            "p_tail": _r(fac["p_tail"].iloc[i], 2),
        })

    # Optional Live Intraday Preview (does not mutate EOD cache)
    live_snap = None
    ladder_df = df
    ladder_fac = fac
    ladder_idx = last_idx

    if isinstance(live_override, dict) and live_override.get("is_rth"):
        try:
            lv_vals = {c: _sf(live_override.get(c)) for c in REQUIRED_COLS}
            if all(v is not None and v > 0 for v in lv_vals.values()):
                lv_date = pd.to_datetime(str(live_override.get("date") or "")[:10])
                df_lv = df.copy()
                lv_high = _sf(live_override.get("spx_high")) or lv_vals["spx"]
                lv_low = _sf(live_override.get("spx_low")) or lv_vals["spx"]
                if lv_date in df_lv.index:
                    for c, v in lv_vals.items():
                        df_lv.loc[lv_date, c] = v
                    df_lv.loc[lv_date, "spx_high"] = max(float(df_lv.loc[lv_date, "spx_high"]), float(lv_high))
                    df_lv.loc[lv_date, "spx_low"] = min(float(df_lv.loc[lv_date, "spx_low"]), float(lv_low))
                else:
                    new_row = pd.DataFrame(
                        [{
                            **lv_vals,
                            "spx_high": max(float(lv_vals["spx"]), float(lv_high)),
                            "spx_low": min(float(lv_vals["spx"]), float(lv_low)),
                        }],
                        index=[lv_date],
                    )
                    df_lv = pd.concat([df_lv, new_row]).sort_index()

                fac_lv = _compute_factor_series(df_lv)
                sc_lv, pct_lv = _compute_causal_scores(fac_lv["comp"])
                pct_sk_lv = _expanding_pct_series(fac_lv["z_skew63"])
                pct_vrp_lv = _expanding_pct_series(fac_lv["z_vrp"])
                pct_cir_lv = _expanding_pct_series(fac_lv["z_cir_low"])
                live_snap = _build_snapshot_payload(
                    df_lv,
                    fac_lv,
                    sc_lv,
                    pct_lv,
                    pct_sk_lv,
                    pct_vrp_lv,
                    pct_cir_lv,
                    len(df_lv) - 1,
                    mode="LIVE",
                    as_of_label=str(live_override.get("as_of_label") or f"Live Preview ({lv_date.strftime('%Y-%m-%d')})"),
                )
                if live_snap is not None:
                    ladder_df = df_lv
                    ladder_fac = fac_lv
                    ladder_idx = len(df_lv) - 1
        except Exception:
            live_snap = None

    ladder = _compute_price_ladder(ladder_df, ladder_fac, ladder_idx)
    cached_ok = (
        isinstance(cached_backtest, dict)
        and cached_backtest.get("available")
        and isinstance(cached_backtest.get("long_boosters"), dict)
    )
    backtest = cached_backtest if cached_ok else _compute_walkforward_backtest(df, scores, fac, pct_skew63, pct_vrp, pct_cir_low)

    return {
        "ready": True,
        "official_eod": eod_snap,
        "live_preview": live_snap,
        "ladder": ladder,
        "recent_sessions": recent_sessions,
        "backtest": backtest,
        "last_daily_date": df.index[last_idx].strftime("%Y-%m-%d"),
        "history_rows": len(df),
    }


def _last_row_expanding_pct(s: pd.Series) -> Optional[float]:
    if s is None or len(s) < 127:
        return None
    val = _sf(s.iloc[-1])
    if val is None:
        return None
    hist = s.iloc[63:-1].dropna()
    if len(hist) < 60:
        return None
    return float((hist <= val).mean())


def compute_tactical_playbook_signals(
    df_daily: pd.DataFrame,
    df_daily_ohlc: Optional[pd.DataFrame] = None,
    live_override: Optional[Dict[str, Any]] = None,
) -> Optional[Dict[str, Any]]:
    """
    Fast (<3ms) Vol Playbook integration helper: evaluates the 3-pillar score & long boosters
    for the active session (Live RTH when available, otherwise Official EOD) without backtest/ladder overhead.
    """
    df = _prepare_daily_frame(df_daily, df_daily_ohlc)
    if df.empty or len(df) < 130:
        return None

    mode = "EOD"
    target_df = df
    if isinstance(live_override, dict) and live_override.get("is_rth"):
        try:
            lv_vals = {c: _sf(live_override.get(c)) for c in REQUIRED_COLS}
            if all(v is not None and v > 0 for v in lv_vals.values()):
                lv_date = pd.to_datetime(str(live_override.get("date") or "")[:10])
                df_lv = df.copy()
                lv_high = _sf(live_override.get("spx_high")) or lv_vals["spx"]
                lv_low = _sf(live_override.get("spx_low")) or lv_vals["spx"]
                if lv_date in df_lv.index:
                    for c, v in lv_vals.items():
                        df_lv.loc[lv_date, c] = v
                    df_lv.loc[lv_date, "spx_high"] = max(float(df_lv.loc[lv_date, "spx_high"]), float(lv_high))
                    df_lv.loc[lv_date, "spx_low"] = min(float(df_lv.loc[lv_date, "spx_low"]), float(lv_low))
                else:
                    new_row = pd.DataFrame(
                        [{
                            **lv_vals,
                            "spx_high": max(float(lv_vals["spx"]), float(lv_high)),
                            "spx_low": min(float(lv_vals["spx"]), float(lv_low)),
                        }],
                        index=[lv_date],
                    )
                    df_lv = pd.concat([df_lv, new_row]).sort_index()
                target_df = df_lv
                mode = "LIVE"
        except Exception:
            target_df = df
            mode = "EOD"

    fac = _compute_factor_series(target_df)
    pct_comp = _last_row_expanding_pct(fac["comp"])
    comp_val = _sf(fac["comp"].iloc[-1])
    if pct_comp is None or comp_val is None:
        return None

    sc = _pct_to_score(pct_comp)
    vix_cur = float(target_df["vix"].iloc[-1])
    vix_prev = float(target_df["vix"].iloc[-2]) if len(target_df) > 1 else vix_cur
    vix_chg = vix_cur - vix_prev

    r9_tail = fac["r_9_30"].iloc[max(0, len(target_df) - 3):]
    kink_fade = float(r9_tail.max() - fac["r_9_30"].iloc[-1]) if not r9_tail.empty else 0.0
    timing_tag = None
    if sc == 5:
        if vix_chg > 0:
            timing_tag = "PANIC EXHAUSTION (VIX↑ / VVIX Lag)"
        elif kink_fade > 0.005:
            timing_tag = "9D KINK FADE (Vol Crush Setup)"
        else:
            timing_tag = "VOL FADING (Late Bounce)"
    elif sc == 1:
        timing_tag = "COMPLACENT EXTENSION"

    sk_p = _last_row_expanding_pct(fac["z_skew63"])
    vrp_p = _last_row_expanding_pct(fac["z_vrp"])
    cir_p = _last_row_expanding_pct(fac["z_cir_low"])
    cir_raw = _sf(fac["cir"].iloc[-1])

    sk_on = bool(sk_p is not None and sk_p >= 0.85)
    vrp_on = bool(vrp_p is not None and vrp_p >= 0.85)
    cir_on = bool((cir_p is not None and cir_p >= 0.85) or (cir_raw is not None and cir_raw <= 0.15))
    active_cnt = int(sk_on) + int(vrp_on) + int(cir_on)
    blocked = (sc == 1)

    return {
        "available": True,
        "mode": mode,
        "date": target_df.index[-1].strftime("%Y-%m-%d"),
        "score": sc,
        "percentile": round(pct_comp * 100.0, 1),
        "composite_z": round(comp_val, 2),
        "timing_tag": timing_tag,
        "p_term": _r(fac["p_term"].iloc[-1], 2),
        "p_ext": _r(fac["p_ext"].iloc[-1], 2),
        "p_tail": _r(fac["p_tail"].iloc[-1], 2),
        "vix_chg_pts": round(vix_chg, 2),
        "long_confirmations": {
            "active_count": active_cnt,
            "blocked_by_bear": blocked,
            "badge": "BLOCKED (SCORE 1)" if blocked else f"{active_cnt}/3 CONFIRMED",
            "skew63_active": sk_on,
            "vrp_active": vrp_on,
            "cir_low_active": cir_on,
            "skew63_raw": _r(fac["skew63"].iloc[-1], 2),
            "vrp_raw": _r(fac["vrp"].iloc[-1], 1),
            "cir_raw": _r(cir_raw, 2),
        },
    }
