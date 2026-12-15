"""
vol_playbook_engine.py
Unified Active Volatility Playbook Radar for Overvix (SPX / VIX / VIX9D / VIX3M / VVIX / COR1M / 25D Smile / VIX Futures):
  1. Variance-implied Forward Volatility metrics (9D->30D and 30D->90D)
  2. Intraday Equal-Delta Term Rotation buffer (25D Put / ATM / 25D Call across 9D / 30D / 90D, Near/Far fallback)
  3. Normalized 0-100 scoring across 6 complementary volatility structures with hard veto / trap filters
"""

import json
import math
import os
import threading
from datetime import date, datetime, time as dtime, timedelta
from typing import Any, Dict, List, Optional, Tuple

try:
    from term_structure_engine import _compute_variance_time_years, ET_TZ, EFF_DAYS_PER_YEAR
except Exception:
    _compute_variance_time_years = None
    ET_TZ = None
    EFF_DAYS_PER_YEAR = 261.06


DEFAULT_EQ_DELTA_RING_PATH = os.path.join(os.path.dirname(__file__), "data", "eq_delta_rotation.json")
DEFAULT_EQ_DELTA_HISTORY_PATH = os.path.join(os.path.dirname(__file__), "data", "eq_delta_history.json")
MAX_EQ_DELTA_HISTORY_DAYS = 60
MIN_ZSCORE_HISTORY_DAYS = 10
TENOR_SCALING_ALPHA = 0.45
_SURFACE_METRIC_KEYS = (
    "put_1_9", "atm_1_9", "call_1_9",
    "put_9_30", "atm_9_30", "call_9_30",
    "put_30_90", "atm_30_90", "call_30_90",
)
_eq_ring_lock = threading.Lock()
_eq_history_lock = threading.Lock()


def load_equal_delta_ring(path: str = DEFAULT_EQ_DELTA_RING_PATH) -> Dict[str, Any]:
    """Load persisted Equal-Delta Term Rotation 1-minute sample ring from disk."""
    with _eq_ring_lock:
        if not path or not os.path.exists(path):
            return {}
        try:
            with open(path, "r", encoding="utf-8") as f:
                data = json.load(f)
            if not isinstance(data, dict):
                return {}
            sess_date = str(data.get("session_date") or "")[:10]
            raw_tenor_exps = data.get("tenor_exps")
            tenor_exps = dict(raw_tenor_exps) if isinstance(raw_tenor_exps, dict) else {}
            raw_samples = data.get("samples")
            if not isinstance(raw_samples, list):
                return {}
            clean_samples: List[Dict[str, Any]] = []
            for item in raw_samples:
                if not isinstance(item, dict) or item.get("ts") is None:
                    continue
                try:
                    ts_val = float(item["ts"])
                except (TypeError, ValueError):
                    continue
                if not math.isfinite(ts_val):
                    continue
                row: Dict[str, Any] = {"ts": ts_val}
                for k, v in item.items():
                    if k == "ts":
                        continue
                    fv = _sf(v)
                    if fv is not None:
                        row[k] = fv
                clean_samples.append(row)
            clean_samples.sort(key=lambda r: float(r["ts"]))
            if len(clean_samples) > 480:
                clean_samples = clean_samples[-480:]
            return {"session_date": sess_date, "samples": clean_samples, "tenor_exps": tenor_exps}
        except Exception as e:
            print(f" [Eq-Delta Ring] Load warning: {e}")
            return {}


def save_equal_delta_ring(ring: Dict[str, Any], path: str = DEFAULT_EQ_DELTA_RING_PATH) -> None:
    """Atomically persist Equal-Delta Term Rotation 1-minute sample ring to disk."""
    if not path or not isinstance(ring, dict):
        return
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    tmp_path = f"{path}.tmp"
    payload = {
        "session_date": str(ring.get("session_date") or "")[:10],
        "tenor_exps": dict(ring.get("tenor_exps") or {}),
        "samples": list(ring.get("samples") or [])[-480:],
    }
    with _eq_ring_lock:
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(payload, f)
        os.replace(tmp_path, path)


def load_equal_delta_history(path: str = DEFAULT_EQ_DELTA_HISTORY_PATH) -> Dict[str, Any]:
    """Load persisted multi-day Equal-Delta Rotation archive (keyed by YYYY-MM-DD)."""
    with _eq_history_lock:
        if not path or not os.path.exists(path):
            return {}
        try:
            with open(path, "r", encoding="utf-8") as f:
                data = json.load(f)
            if not isinstance(data, dict):
                return {}
            out: Dict[str, Any] = {}
            for k, v in data.items():
                if isinstance(k, str) and len(k) == 10 and isinstance(v, dict) and isinstance(v.get("metrics"), dict):
                    out[k] = v
            return out
        except Exception as e:
            print(f" [Eq-Delta History] Load warning: {e}")
            return {}


def save_equal_delta_history(
    history: Dict[str, Any],
    path: str = DEFAULT_EQ_DELTA_HISTORY_PATH,
    max_days: int = MAX_EQ_DELTA_HISTORY_DAYS,
) -> None:
    """Atomically persist multi-day Equal-Delta Rotation archive, pruning to most recent `max_days`."""
    if not path or not isinstance(history, dict):
        return
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    sorted_keys = sorted(k for k in history.keys() if isinstance(k, str) and len(k) == 10)
    if len(sorted_keys) > max_days:
        for old_k in sorted_keys[:-max_days]:
            history.pop(old_k, None)
        sorted_keys = sorted_keys[-max_days:]
    payload = {k: history[k] for k in sorted_keys}
    tmp_path = f"{path}.tmp"
    with _eq_history_lock:
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(payload, f, indent=2)
        os.replace(tmp_path, path)


def _sf(val: Any) -> Optional[float]:
    """Safe finite float conversion."""
    if val is None or isinstance(val, bool):
        return None
    try:
        f = float(val)
        return f if math.isfinite(f) else None
    except (TypeError, ValueError):
        return None


def _fmt(val: Optional[float], dec: int = 2, suffix: str = "", signed: bool = False) -> str:
    if val is None:
        return "--"
    fmt_str = f"{val:+.{dec}f}" if signed else f"{val:.{dec}f}"
    return f"{fmt_str}{suffix}"


def compute_forward_vol_metrics(
    vix9d: Any,
    vix: Any,
    vix3m: Any,
) -> Dict[str, Any]:
    """
    Compute variance-implied forward volatilities:
      fwd_9_30  = sqrt((30 * VIX^2 - 9 * VIX9D^2) / 21)
      fwd_30_90 = sqrt((90 * VIX3M^2 - 30 * VIX^2) / 60)
    """
    v9 = _sf(vix9d)
    v30 = _sf(vix)
    v90 = _sf(vix3m)

    v9_eff = v9 if (v9 is not None and v9 > 0) else None
    v30_eff = v30 if (v30 is not None and v30 > 0) else None
    v90_eff = v90 if (v90 is not None and v90 > 0) else None

    fwd_9_30: Optional[float] = None
    inv_9_30 = False
    if v9_eff is not None and v30_eff is not None:
        var_9_30 = (30.0 * (v30_eff ** 2) - 9.0 * (v9_eff ** 2)) / 21.0
        if var_9_30 > 0:
            fwd_9_30 = round(math.sqrt(var_9_30), 2)
        else:
            inv_9_30 = True

    fwd_30_90: Optional[float] = None
    inv_30_90 = False
    if v30_eff is not None and v90_eff is not None:
        var_30_90 = (90.0 * (v90_eff ** 2) - 30.0 * (v30_eff ** 2)) / 60.0
        if var_30_90 > 0:
            fwd_30_90 = round(math.sqrt(var_30_90), 2)
        else:
            inv_30_90 = True

    fwd_9_30_discount = round(v30_eff - fwd_9_30, 2) if (v30_eff is not None and fwd_9_30 is not None) else None
    kink_spread = round(v9_eff - fwd_9_30, 2) if (v9_eff is not None and fwd_9_30 is not None) else None
    fwd_30_90_discount = round(v90_eff - fwd_30_90, 2) if (v90_eff is not None and fwd_30_90 is not None) else None

    return {
        "vix9d": round(v9_eff, 2) if v9_eff is not None else None,
        "vix": round(v30_eff, 2) if v30_eff is not None else None,
        "vix3m": round(v90_eff, 2) if v90_eff is not None else None,
        "fwd_9_30": fwd_9_30,
        "fwd_30_90": fwd_30_90,
        "fwd_9_30_discount": fwd_9_30_discount,
        "kink_spread": kink_spread,
        "fwd_30_90_discount": fwd_30_90_discount,
        "inverted_var_9_30": inv_9_30,
        "inverted_var_30_90": inv_30_90,
    }


def _diff_opt(a: Optional[float], b: Optional[float]) -> Optional[float]:
    if a is None or b is None:
        return None
    return round(a - b, 2)


def _parse_exp_date(exp_str: Any) -> Optional[date]:
    if not exp_str:
        return None
    s = str(exp_str).strip()
    digits = "".join(ch for ch in s if ch.isdigit())
    if len(digits) < 8:
        return None
    try:
        return datetime.strptime(digits[:8], "%Y%m%d").date()
    except ValueError:
        return None


def _compute_cal_to_var_info(
    ts_epoch: float,
    exp_str: Optional[str],
    fallback_dte: Optional[float] = None,
    settlement: str = "PM",
) -> Tuple[float, Optional[float]]:
    """
    Return `(factor, var_days)` where `factor = sqrt(t_cal / t_var)` converts
    calendar-day BS IV to variance-weighted IV and `var_days = t_var * EFF_DAYS_PER_YEAR`.
    """
    fb_val = _sf(fallback_dte)
    if _compute_variance_time_years is None or ET_TZ is None:
        return 1.0, fb_val
    try:
        now_et = datetime.fromtimestamp(float(ts_epoch), tz=ET_TZ)
    except Exception:
        return 1.0, fb_val

    exp_d = _parse_exp_date(exp_str)
    if exp_d is None and fb_val is not None and fb_val > 0:
        exp_d = now_et.date() + timedelta(days=max(1, int(round(fb_val))))
    if exp_d is None:
        return 1.0, fb_val

    settle_up = str(settlement or "PM").upper()
    close_t = dtime(9, 30) if settle_up == "AM" else dtime(16, 0)
    expiry_dt = datetime.combine(exp_d, close_t, tzinfo=ET_TZ)
    secs_rem = (expiry_dt - now_et).total_seconds()
    if secs_rem < 1800.0:
        return 1.0, fb_val

    t_cal = secs_rem / (365.0 * 86400.0)
    t_var = _compute_variance_time_years(now_et, exp_d, settle_up)
    if t_var <= 0:
        return 1.0, fb_val
    factor = max(0.45, min(1.35, math.sqrt(t_cal / t_var)))
    var_days = round(t_var * float(EFF_DAYS_PER_YEAR), 3)
    return round(factor, 5), var_days


def _compute_cal_to_var_factor(
    ts_epoch: float,
    exp_str: Optional[str],
    fallback_dte: Optional[float] = None,
    settlement: str = "PM",
) -> float:
    """
    Compute the multiplier converting calendar-day Black-Scholes IV into variance-weighted
    effective trading-day IV: IV_var = IV_cal * sqrt(t_cal / t_var).
    """
    return _compute_cal_to_var_info(ts_epoch, exp_str, fallback_dte, settlement)[0]


def _compute_tenor_var_days(
    ts_epoch: float,
    tenor_exps: Optional[Dict[str, Any]],
) -> Dict[str, Optional[float]]:
    """Return effective variance-weighted days to expiration for d1, d9, d30, and d90 tenors."""
    te = tenor_exps or {}
    _, vd_1 = _compute_cal_to_var_info(ts_epoch, te.get("d1_exp"), te.get("d1_dte") or 1)
    _, vd_9 = _compute_cal_to_var_info(ts_epoch, te.get("d9_exp"), te.get("d9_dte") or 9)
    _, vd_90 = _compute_cal_to_var_info(ts_epoch, te.get("d90_exp"), te.get("d90_dte") or 90)

    near_exp = te.get("near_exp")
    far_exp = te.get("far_exp")
    near_dte = _sf(te.get("near_dte"))
    far_dte = _sf(te.get("far_dte"))
    if near_exp and far_exp and near_dte is not None and far_dte is not None and near_dte < 30.0 < far_dte:
        w2 = (30.0 - near_dte) / (far_dte - near_dte)
        w1 = 1.0 - w2
        _, vd_near = _compute_cal_to_var_info(ts_epoch, near_exp, near_dte)
        _, vd_far = _compute_cal_to_var_info(ts_epoch, far_exp, far_dte)
        if vd_near is not None and vd_far is not None:
            vd_30 = round(w1 * vd_near + w2 * vd_far, 3)
        else:
            vd_30 = _compute_cal_to_var_info(ts_epoch, te.get("d30_exp"), te.get("d30_dte") or 30)[1]
    elif te.get("d30_exp"):
        _, vd_30 = _compute_cal_to_var_info(ts_epoch, te.get("d30_exp"), te.get("d30_dte") or 30)
    else:
        _, vd_30 = _compute_cal_to_var_info(ts_epoch, None, 30)

    return {"d1": vd_1, "d9": vd_9, "d30": vd_30, "d90": vd_90}


def _compute_tenor_var_factors(
    ts_epoch: float,
    tenor_exps: Optional[Dict[str, Any]],
) -> Dict[str, float]:
    """Return calendar-to-variance-time IV multipliers for d1, d9, d30, and d90 tenors."""
    te = tenor_exps or {}
    f_d1 = _compute_cal_to_var_factor(ts_epoch, te.get("d1_exp"), te.get("d1_dte") or 1)
    f_d9 = _compute_cal_to_var_factor(ts_epoch, te.get("d9_exp"), te.get("d9_dte") or 9)
    f_d90 = _compute_cal_to_var_factor(ts_epoch, te.get("d90_exp"), te.get("d90_dte") or 90)

    near_exp = te.get("near_exp")
    far_exp = te.get("far_exp")
    near_dte = _sf(te.get("near_dte"))
    far_dte = _sf(te.get("far_dte"))
    if near_exp and far_exp and near_dte is not None and far_dte is not None and near_dte < 30.0 < far_dte:
        w2 = (30.0 - near_dte) / (far_dte - near_dte)
        w1 = 1.0 - w2
        f_near = _compute_cal_to_var_factor(ts_epoch, near_exp, near_dte)
        f_far = _compute_cal_to_var_factor(ts_epoch, far_exp, far_dte)
        f_d30 = round(w1 * f_near + w2 * f_far, 5)
    elif te.get("d30_exp"):
        f_d30 = _compute_cal_to_var_factor(ts_epoch, te.get("d30_exp"), te.get("d30_dte") or 30)
    else:
        f_d30 = _compute_cal_to_var_factor(ts_epoch, None, 30)

    return {"d1": f_d1, "d9": f_d9, "d30": f_d30, "d90": f_d90}


def _compute_sample_var_slopes(
    sample_obj: Optional[Dict[str, Any]],
    tenor_exps: Optional[Dict[str, Any]],
) -> Dict[str, float]:
    """
    Return variance-time adjusted equal-delta slopes for one sample.
    Uses stored `v_*` slopes if present, otherwise computes retroactively from per-tenor
    raw IVs (`d1_put`, `d9_put`, ...) and `ts`.
    """
    if not isinstance(sample_obj, dict) or sample_obj.get("ts") is None:
        return {}
    pre: Dict[str, float] = {}
    all_present = True
    for k in _SURFACE_METRIC_KEYS:
        fv = _sf(sample_obj.get(f"v_{k}"))
        if fv is not None:
            pre[k] = round(fv, 2)
        else:
            all_present = False
    if all_present:
        return pre

    vf = _compute_tenor_var_factors(float(sample_obj["ts"]), tenor_exps)
    var_ivs: Dict[str, Optional[float]] = {}
    for t_key in ("d1", "d9", "d30", "d90"):
        fac = vf.get(t_key, 1.0)
        for leg in ("put", "atm", "call"):
            raw_v = _sf(sample_obj.get(f"{t_key}_{leg}"))
            var_ivs[f"{t_key}_{leg}"] = (raw_v * fac) if raw_v is not None else None

    out = dict(pre)
    pairs = (
        ("put_1_9", "d1_put", "d9_put"),
        ("atm_1_9", "d1_atm", "d9_atm"),
        ("call_1_9", "d1_call", "d9_call"),
        ("put_9_30", "d9_put", "d30_put"),
        ("atm_9_30", "d9_atm", "d30_atm"),
        ("call_9_30", "d9_call", "d30_call"),
        ("put_30_90", "d30_put", "d90_put"),
        ("atm_30_90", "d30_atm", "d90_atm"),
        ("call_30_90", "d30_call", "d90_call"),
    )
    for k, fk, bk in pairs:
        if k not in out:
            diff_v = _diff_opt(var_ivs.get(fk), var_ivs.get(bk))
            if diff_v is not None:
                out[k] = diff_v
    return out


def _max_rolling_2h_abs_shift(pts: List[Tuple[float, float]]) -> Optional[float]:
    """Two-pointer scan computing maximum |val[j] - val[i]| for 0 < ts[j] - ts[i] <= 7200s."""
    n = len(pts)
    if n < 2:
        return 0.0 if n == 1 else None
    best = 0.0
    for i in range(n):
        ts_i, v_i = pts[i]
        for j in range(i + 1, n):
            dt = pts[j][0] - ts_i
            if dt > 7200.0:
                break
            d = abs(pts[j][1] - v_i)
            if d > best:
                best = d
    return round(best, 2)


def _summarize_session_samples(
    samples: List[Dict[str, Any]],
    tenor_exps: Optional[Dict[str, Any]],
) -> Optional[Dict[str, Any]]:
    """Compress a session's 1-minute sample ring into per-cell daily dispersion statistics."""
    if not samples or len(samples) < 5:
        return None
    var_rows = [_compute_sample_var_slopes(s, tenor_exps) for s in samples]
    summary_metrics: Dict[str, Dict[str, float]] = {}
    for k in _SURFACE_METRIC_KEYS:
        raw_pts: List[Tuple[float, float]] = []
        var_pts: List[Tuple[float, float]] = []
        for idx, s in enumerate(samples):
            ts_val = _sf(s.get("ts"))
            if ts_val is None:
                continue
            rv = _sf(s.get(k))
            if rv is not None:
                raw_pts.append((ts_val, rv))
            vv = _sf(var_rows[idx].get(k))
            if vv is not None:
                var_pts.append((ts_val, vv))
        if len(raw_pts) < 2 and len(var_pts) < 2:
            continue
        cell_sum: Dict[str, float] = {}
        if raw_pts:
            r_vals = [p[1] for p in raw_pts]
            cell_sum["close_raw"] = round(r_vals[-1], 2)
            cell_sum["session_delta_raw"] = round(r_vals[-1] - r_vals[0], 2)
            cell_sum["range_raw"] = round(max(r_vals) - min(r_vals), 2)
            m2_raw = _max_rolling_2h_abs_shift(raw_pts)
            if m2_raw is not None:
                cell_sum["max_abs_2h_raw"] = m2_raw
        if var_pts:
            v_vals = [p[1] for p in var_pts]
            cell_sum["close_var"] = round(v_vals[-1], 2)
            cell_sum["session_delta_var"] = round(v_vals[-1] - v_vals[0], 2)
            cell_sum["range_var"] = round(max(v_vals) - min(v_vals), 2)
            m2_var = _max_rolling_2h_abs_shift(var_pts)
            if m2_var is not None:
                cell_sum["max_abs_2h_var"] = m2_var
        if cell_sum:
            summary_metrics[k] = cell_sum
    if not summary_metrics:
        return None
    return {
        "sample_count": len(samples),
        "metrics": summary_metrics,
    }


def _compute_rolling_history_stats(
    history: Optional[Dict[str, Any]],
    current_sess_date: str,
) -> Tuple[int, Dict[str, Dict[str, float]]]:
    """
    Compute per-cell rolling RMS dispersion across strictly prior archived sessions (`d < current_sess_date`)
    so today's move never contaminates its own Z-score denominator.
    """
    if not isinstance(history, dict) or not history:
        return 0, {}
    cur = str(current_sess_date or "")[:10]
    prior_dates = sorted(
        d for d in history.keys()
        if isinstance(d, str) and len(d) == 10 and (not cur or d < cur) and isinstance(history.get(d), dict)
    )
    if not prior_dates:
        return 0, {}

    stats: Dict[str, Dict[str, float]] = {}
    for k in _SURFACE_METRIC_KEYS:
        sess_deltas: List[float] = []
        d2h_abs: List[float] = []
        ranges: List[float] = []
        for d in prior_dates:
            m = (history[d].get("metrics") or {}).get(k)
            if not isinstance(m, dict):
                continue
            sd = _sf(m.get("session_delta_var"))
            if sd is None:
                sd = _sf(m.get("session_delta_raw"))
            if sd is not None:
                sess_deltas.append(sd)
            d2 = _sf(m.get("max_abs_2h_var"))
            if d2 is None:
                d2 = _sf(m.get("max_abs_2h_raw"))
            if d2 is not None:
                d2h_abs.append(abs(d2))
            rg = _sf(m.get("range_var"))
            if rg is None:
                rg = _sf(m.get("range_raw"))
            if rg is not None:
                ranges.append(rg)

        n_k = max(len(sess_deltas), len(d2h_abs))
        if n_k == 0:
            continue
        sigma_sess = math.sqrt(sum(x * x for x in sess_deltas) / len(sess_deltas)) if sess_deltas else 0.35
        sigma_2h = math.sqrt(sum(x * x for x in d2h_abs) / len(d2h_abs)) if d2h_abs else sigma_sess
        mean_rng = (sum(ranges) / len(ranges)) if ranges else 0.5
        stats[k] = {
            "n": float(n_k),
            "sigma_sess_var": max(0.15, round(sigma_sess, 4)),
            "sigma_2h_var": max(0.15, round(sigma_2h, 4)),
            "mean_range_var": max(0.15, round(mean_rng, 4)),
        }
    return len(prior_dates), stats


def update_equal_delta_rotation(
    ring: Optional[Dict[str, Any]],
    session_date: Optional[str],
    ts_epoch: float,
    rr_30d: Optional[Dict[str, Any]],
    rr_4m: Optional[Dict[str, Any]] = None,
    persist_path: Optional[str] = DEFAULT_EQ_DELTA_RING_PATH,
    history: Optional[Dict[str, Any]] = None,
    history_path: Optional[str] = DEFAULT_EQ_DELTA_HISTORY_PATH,
) -> Dict[str, Any]:
    """
    Track 1-minute intraday samples of equal-delta 25D term slopes across the
    9D / Constant-30D / 90D surface (`9D-30D` and `30D-90D`), plus `Near-Far`
    fallback when `d9` and `d90` are unavailable.
    Persists samples across server restarts via `persist_path` until a live tick
    rolls over into a new session date.
    (`rr_4m` is fixed +10%/-15% moneyness, so it is intentionally excluded.)
    """
    sess_key = str(session_date or "")[:10]
    if not isinstance(ring, dict):
        ring = {}
    if not isinstance(ring.get("samples"), list):
        ring["samples"] = []

    rr30 = rr_30d or {}
    tenors = rr30.get("tenors") or {}
    d1 = tenors.get("d1") or {}
    d9 = tenors.get("d9") or {}
    near = tenors.get("near") or {}
    far = tenors.get("far") or {}
    d90 = tenors.get("d90") or {}

    d1_put, d1_atm, d1_call = _sf(d1.get("put_iv")), _sf(d1.get("atm_iv")), _sf(d1.get("call_iv"))
    d9_put, d9_atm, d9_call = _sf(d9.get("put_iv")), _sf(d9.get("atm_iv")), _sf(d9.get("call_iv"))
    d30_put, d30_atm, d30_call = _sf(rr30.get("put_iv")), _sf(rr30.get("atm_iv")), _sf(rr30.get("call_iv"))
    d90_put, d90_atm, d90_call = _sf(d90.get("put_iv")), _sf(d90.get("atm_iv")), _sf(d90.get("call_iv"))

    near_put, near_atm, near_call = _sf(near.get("put_iv")), _sf(near.get("atm_iv")), _sf(near.get("call_iv"))
    far_put, far_atm, far_call = _sf(far.get("put_iv")), _sf(far.get("atm_iv")), _sf(far.get("call_iv"))

    has_d1 = any(v is not None for v in (d1_put, d1_atm, d1_call))
    has_d9 = any(v is not None for v in (d9_put, d9_atm, d9_call))
    has_d90 = any(v is not None for v in (d90_put, d90_atm, d90_call))
    has_d30 = any(v is not None for v in (d30_put, d30_atm, d30_call))
    has_nf = any(v is not None for v in (near_put, near_atm, near_call, far_put, far_atm, far_call))

    surface_mode = "9D_30D_90D" if (has_d1 or has_d9 or has_d90) else "NEAR_FAR"

    curr_vals = {
        "put_1_9": _diff_opt(d1_put, d9_put),
        "atm_1_9": _diff_opt(d1_atm, d9_atm),
        "call_1_9": _diff_opt(d1_call, d9_call),
        "put_9_30": _diff_opt(d9_put, d30_put),
        "atm_9_30": _diff_opt(d9_atm, d30_atm),
        "call_9_30": _diff_opt(d9_call, d30_call),
        "put_30_90": _diff_opt(d30_put, d90_put),
        "atm_30_90": _diff_opt(d30_atm, d90_atm),
        "call_30_90": _diff_opt(d30_call, d90_call),
        "put_nf": _diff_opt(near_put, far_put),
        "atm_nf": _diff_opt(near_atm, far_atm),
        "call_nf": _diff_opt(near_call, far_call),
    }
    raw_ivs = {
        "d1_put": d1_put, "d1_atm": d1_atm, "d1_call": d1_call,
        "d9_put": d9_put, "d9_atm": d9_atm, "d9_call": d9_call,
        "d30_put": d30_put, "d30_atm": d30_atm, "d30_call": d30_call,
        "d90_put": d90_put, "d90_atm": d90_atm, "d90_call": d90_call,
    }

    has_live_vals = any(v is not None for v in curr_vals.values())
    has_any_slope = has_live_vals or has_d1 or has_d9 or has_d30 or has_d90 or has_nf

    d30_dte = 30 if rr30.get("is_constant_maturity") else rr30.get("dte")
    existing_te = ring.get("tenor_exps") if isinstance(ring.get("tenor_exps"), dict) else {}
    live_tenor_exps: Dict[str, Any] = dict(existing_te)
    te_updates = {
        "d1_exp": d1.get("expiration") or None,
        "d1_dte": d1.get("dte"),
        "d9_exp": d9.get("expiration") or None,
        "d9_dte": d9.get("dte"),
        "near_exp": near.get("expiration") or None,
        "near_dte": near.get("dte"),
        "far_exp": far.get("expiration") or None,
        "far_dte": far.get("dte"),
        "d30_exp": rr30.get("expiration") or None,
        "d30_dte": d30_dte,
        "d90_exp": d90.get("expiration") or None,
        "d90_dte": d90.get("dte"),
    }
    for tk, tv in te_updates.items():
        if tv is not None:
            live_tenor_exps[tk] = tv

    mutated = False
    if sess_key and ring.get("session_date") != sess_key:
        if has_live_vals:
            prev_sess = str(ring.get("session_date") or "")[:10]
            prev_samples = list(ring.get("samples") or [])
            if prev_sess and len(prev_samples) >= 10 and isinstance(history, dict):
                prev_sum = _summarize_session_samples(prev_samples, existing_te)
                if prev_sum:
                    history[prev_sess] = prev_sum
                    if history_path:
                        try:
                            save_equal_delta_history(history, history_path)
                        except Exception as e:
                            print(f" [Eq-Delta History] Rollover save warning: {e}")
            ring["session_date"] = sess_key
            ring["samples"] = []
            ring["tenor_exps"] = {k: v for k, v in te_updates.items() if v is not None}
            live_tenor_exps = dict(ring["tenor_exps"])
            ring["_last_hist_save_n"] = 0
            mutated = True
        elif not ring.get("session_date"):
            ring["session_date"] = sess_key
    elif live_tenor_exps != existing_te:
        ring["tenor_exps"] = live_tenor_exps
        mutated = True

    active_tenor_exps = ring.get("tenor_exps") if isinstance(ring.get("tenor_exps"), dict) else live_tenor_exps
    var_factors = _compute_tenor_var_factors(ts_epoch, active_tenor_exps)
    var_ivs: Dict[str, Optional[float]] = {
        "d1_put": d1_put * var_factors["d1"] if d1_put is not None else None,
        "d1_atm": d1_atm * var_factors["d1"] if d1_atm is not None else None,
        "d1_call": d1_call * var_factors["d1"] if d1_call is not None else None,
        "d9_put": d9_put * var_factors["d9"] if d9_put is not None else None,
        "d9_atm": d9_atm * var_factors["d9"] if d9_atm is not None else None,
        "d9_call": d9_call * var_factors["d9"] if d9_call is not None else None,
        "d30_put": d30_put * var_factors["d30"] if d30_put is not None else None,
        "d30_atm": d30_atm * var_factors["d30"] if d30_atm is not None else None,
        "d30_call": d30_call * var_factors["d30"] if d30_call is not None else None,
        "d90_put": d90_put * var_factors["d90"] if d90_put is not None else None,
        "d90_atm": d90_atm * var_factors["d90"] if d90_atm is not None else None,
        "d90_call": d90_call * var_factors["d90"] if d90_call is not None else None,
    }
    curr_var_vals: Dict[str, Optional[float]] = {
        "put_1_9": _diff_opt(var_ivs["d1_put"], var_ivs["d9_put"]),
        "atm_1_9": _diff_opt(var_ivs["d1_atm"], var_ivs["d9_atm"]),
        "call_1_9": _diff_opt(var_ivs["d1_call"], var_ivs["d9_call"]),
        "put_9_30": _diff_opt(var_ivs["d9_put"], var_ivs["d30_put"]),
        "atm_9_30": _diff_opt(var_ivs["d9_atm"], var_ivs["d30_atm"]),
        "call_9_30": _diff_opt(var_ivs["d9_call"], var_ivs["d30_call"]),
        "put_30_90": _diff_opt(var_ivs["d30_put"], var_ivs["d90_put"]),
        "atm_30_90": _diff_opt(var_ivs["d30_atm"], var_ivs["d90_atm"]),
        "call_30_90": _diff_opt(var_ivs["d30_call"], var_ivs["d90_call"]),
    }

    samples: List[Dict[str, Any]] = ring["samples"]
    if has_live_vals:
        last_ts = float(samples[-1]["ts"]) if samples else -1e12
        if not samples or (ts_epoch - last_ts) >= 55.0:
            sample_row: Dict[str, Any] = {"ts": float(ts_epoch), **curr_vals}
            for rk, rv in raw_ivs.items():
                if rv is not None:
                    sample_row[rk] = round(rv, 3)
            for vk, vv in curr_var_vals.items():
                if vv is not None:
                    sample_row[f"v_{vk}"] = vv
            samples.append(sample_row)
            if len(samples) > 480:
                del samples[:-480]
            mutated = True

    if mutated and persist_path:
        try:
            save_equal_delta_ring(ring, persist_path)
        except Exception as e:
            print(f" [Eq-Delta Ring] Save warning: {e}")

    if isinstance(history, dict) and sess_key and len(samples) >= 5:
        last_saved_n = int(ring.get("_last_hist_save_n") or 0)
        if sess_key not in history or (len(samples) - last_saved_n) >= 5:
            today_sum = _summarize_session_samples(samples, active_tenor_exps)
            if today_sum:
                history[sess_key] = today_sum
                ring["_last_hist_save_n"] = len(samples)
                if history_path:
                    try:
                        save_equal_delta_history(history, history_path)
                    except Exception as e:
                        print(f" [Eq-Delta History] Save warning: {e}")

    metric_labels = {
        "put_1_9": "25D Put (1D-9D)",
        "atm_1_9": "ATM (1D-9D)",
        "call_1_9": "25D Call (1D-9D)",
        "put_9_30": "25D Put (9D-30D)",
        "atm_9_30": "ATM (9D-30D)",
        "call_9_30": "25D Call (9D-30D)",
        "put_30_90": "25D Put (30D-90D)",
        "atm_30_90": "ATM (30D-90D)",
        "call_30_90": "25D Call (30D-90D)",
        "put_nf": "25D Put (Near-Far)",
        "atm_nf": "ATM (Near-Far)",
        "call_nf": "25D Call (Near-Far)",
    }

    active_keys = (
        {"put_1_9", "atm_1_9", "call_1_9", "put_9_30", "atm_9_30", "call_9_30", "put_30_90", "atm_30_90", "call_30_90"}
        if surface_mode == "9D_30D_90D"
        else {"put_nf", "atm_nf", "call_nf"}
    )

    metrics: Dict[str, Dict[str, Any]] = {}
    max_abs_delta = 0.0
    max_range = 0.0
    max_scaled_delta = 0.0
    max_scaled_range = 0.0
    max_z_score = 0.0
    any_z_active = False
    dominant_metric: Optional[str] = None
    dominant_metric_raw: Optional[str] = None
    best_move_score_raw = -1.0
    best_norm_score = -1.0

    sample_var_rows = [_compute_sample_var_slopes(s, active_tenor_exps) for s in samples]
    hist_days, hist_stats = _compute_rolling_history_stats(history, sess_key)

    d1_dte_w = max(1.0, min(4.0, float(_sf(d1.get("dte")) or _sf(active_tenor_exps.get("d1_dte")) or 1.0)))
    d9_dte_w = max(5.0, min(15.0, float(_sf(d9.get("dte")) or _sf(active_tenor_exps.get("d9_dte")) or 9.0)))
    d30_dte_w = max(21.0, min(45.0, float(_sf(d30_dte) or 30.0)))
    seg_weights = {
        "1_9": (d1_dte_w / 30.0) ** TENOR_SCALING_ALPHA,
        "9_30": (d9_dte_w / 30.0) ** TENOR_SCALING_ALPHA,
        "30_90": (d30_dte_w / 30.0) ** TENOR_SCALING_ALPHA,
    }

    anchor_ts = float(ts_epoch) if (has_live_vals or not samples) else float(samples[-1]["ts"])
    cutoff_2h = anchor_ts - 7200.0
    for k, cur in curr_vals.items():
        series = [s[k] for s in samples if s.get(k) is not None]
        open_val = series[0] if series else cur
        win_2h = [s[k] for s in samples if s.get(k) is not None and float(s["ts"]) >= cutoff_2h]
        ref_2h = win_2h[0] if win_2h else open_val

        sess_delta = round(cur - open_val, 2) if (cur is not None and open_val is not None) else None
        delta_2h = round(cur - ref_2h, 2) if (cur is not None and ref_2h is not None) else None
        rng = round(max(series) - min(series), 2) if len(series) >= 2 else (0.0 if cur is not None else None)

        # Variance-weighted trading-day IV series for this slope cell
        cur_var = curr_var_vals.get(k)
        var_series: List[float] = []
        var_win_2h: List[float] = []
        for idx_s, s in enumerate(samples):
            vv = sample_var_rows[idx_s].get(k)
            if vv is not None:
                var_series.append(vv)
                if float(s["ts"]) >= cutoff_2h:
                    var_win_2h.append(vv)
        if cur_var is None and var_series:
            cur_var = var_series[-1]
        open_var = var_series[0] if var_series else cur_var
        ref_2h_var = var_win_2h[0] if var_win_2h else open_var
        sess_delta_var = round(cur_var - open_var, 2) if (cur_var is not None and open_var is not None) else sess_delta
        delta_2h_var = round(cur_var - ref_2h_var, 2) if (cur_var is not None and ref_2h_var is not None) else delta_2h
        rng_var = (
            round(max(var_series) - min(var_series), 2)
            if len(var_series) >= 2
            else (0.0 if cur_var is not None else rng)
        )

        # Zero-history tenor vol-of-vol scaling: (T_short / 30)^0.45
        if k.endswith("_1_9"):
            w_t = seg_weights["1_9"]
        elif k.endswith("_9_30"):
            w_t = seg_weights["9_30"]
        elif k.endswith("_30_90"):
            w_t = seg_weights["30_90"]
        else:
            w_t = 1.0

        scaled_sess_var = round(sess_delta_var * w_t, 2) if sess_delta_var is not None else None
        scaled_2h_var = round(delta_2h_var * w_t, 2) if delta_2h_var is not None else None
        scaled_rng_var = round(rng_var * w_t, 2) if rng_var is not None else None
        scaled_sess_raw = round(sess_delta * w_t, 2) if sess_delta is not None else None
        scaled_2h_raw = round(delta_2h * w_t, 2) if delta_2h is not None else None

        # Multi-day rolling Z-score when >= MIN_ZSCORE_HISTORY_DAYS prior sessions exist for this cell
        z_sess: Optional[float] = None
        z_2h: Optional[float] = None
        z_signed: Optional[float] = None
        z_abs: Optional[float] = None
        cell_hist = hist_stats.get(k)
        if cell_hist and cell_hist.get("n", 0.0) >= float(MIN_ZSCORE_HISTORY_DAYS):
            any_z_active = True
            if sess_delta_var is not None:
                z_sess = round(sess_delta_var / cell_hist["sigma_sess_var"], 2)
            if delta_2h_var is not None:
                z_2h = round(delta_2h_var / cell_hist["sigma_2h_var"], 2)
            z_abs = max(abs(z_sess or 0.0), abs(z_2h or 0.0))
            if z_2h is not None and (z_sess is None or abs(z_2h) >= abs(z_sess)):
                z_signed = z_2h
            else:
                z_signed = z_sess

        eff_delta = max(abs(sess_delta or 0.0), abs(delta_2h or 0.0))
        scaled_eff = max(abs(scaled_sess_var or 0.0), abs(scaled_2h_var or 0.0))
        norm_rank = z_abs if z_abs is not None else (scaled_eff + (scaled_rng_var or 0.0) * 0.01)

        if cur is not None and k in active_keys:
            if eff_delta > max_abs_delta:
                max_abs_delta = round(eff_delta, 2)
            if rng is not None and rng > max_range:
                max_range = round(rng, 2)
            if scaled_eff > max_scaled_delta:
                max_scaled_delta = round(scaled_eff, 2)
            if scaled_rng_var is not None and scaled_rng_var > max_scaled_range:
                max_scaled_range = round(scaled_rng_var, 2)
            if z_abs is not None and z_abs > max_z_score:
                max_z_score = round(z_abs, 2)

            move_rank_raw = max(eff_delta, (rng or 0.0) * 0.75)
            if move_rank_raw > best_move_score_raw:
                best_move_score_raw = move_rank_raw
                dominant_metric_raw = k
            if norm_rank > best_norm_score:
                best_norm_score = norm_rank
                dominant_metric = k

        metrics[k] = {
            "label": metric_labels[k],
            "current": cur,
            "open": open_val,
            "session_delta": sess_delta,
            "delta_2h": delta_2h,
            "intraday_range": rng,
            "current_var": cur_var,
            "open_var": open_var,
            "session_delta_var": sess_delta_var,
            "delta_2h_var": delta_2h_var,
            "intraday_range_var": rng_var,
            "tenor_weight": round(w_t, 4),
            "scaled_session_delta": scaled_sess_var,
            "scaled_delta_2h": scaled_2h_var,
            "scaled_range": scaled_rng_var,
            "scaled_session_delta_raw": scaled_sess_raw,
            "scaled_delta_2h_raw": scaled_2h_raw,
            "z_session": z_sess,
            "z_2h": z_2h,
            "z_score": z_signed,
            "norm_score": round(norm_rank, 3),
        }

    def _build_leg(d1_v, d9_v, d30_v, d90_v, near_v, far_v, k19, k930, k3090, knf):
        return {
            "d1": d1_v,
            "d9": d9_v,
            "d30": d30_v,
            "d90": d90_v,
            "near": near_v,
            "far": far_v,
            "slope_1_9": curr_vals[k19],
            "delta_1_9": metrics[k19]["session_delta"],
            "delta_2h_1_9": metrics[k19]["delta_2h"],
            "range_1_9": metrics[k19]["intraday_range"],
            "slope_9_30": curr_vals[k930],
            "delta_9_30": metrics[k930]["session_delta"],
            "delta_2h_9_30": metrics[k930]["delta_2h"],
            "range_9_30": metrics[k930]["intraday_range"],
            "slope_30_90": curr_vals[k3090],
            "delta_30_90": metrics[k3090]["session_delta"],
            "delta_2h_30_90": metrics[k3090]["delta_2h"],
            "range_30_90": metrics[k3090]["intraday_range"],
            "nf": curr_vals[knf],
            "delta": metrics[knf]["session_delta"],
            "delta_2h": metrics[knf]["delta_2h"],
            "range": metrics[knf]["intraday_range"],
        }

    legs = {
        "put": _build_leg(d1_put, d9_put, d30_put, d90_put, near_put, far_put, "put_1_9", "put_9_30", "put_30_90", "put_nf"),
        "atm": _build_leg(d1_atm, d9_atm, d30_atm, d90_atm, near_atm, far_atm, "atm_1_9", "atm_9_30", "atm_30_90", "atm_nf"),
        "call": _build_leg(d1_call, d9_call, d30_call, d90_call, near_call, far_call, "call_1_9", "call_9_30", "call_30_90", "call_nf"),
    }

    d1_rr = _sf(d1.get("raw_rr"))
    d9_rr = _sf(d9.get("raw_rr"))
    d30_rr = _sf(rr30.get("raw_rr"))
    d90_rr = _sf(d90.get("raw_rr"))

    def _build_snapshot(sample_obj: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
        if not sample_obj or sample_obj.get("ts") is None:
            return None
        s_ts = float(sample_obj["ts"])
        tenors_out: Dict[str, Dict[str, float]] = {}
        tenors_var_out: Dict[str, Dict[str, float]] = {}
        snap_vf = _compute_tenor_var_factors(s_ts, active_tenor_exps)
        for t_key in ("d1", "d9", "d30", "d90"):
            p_v = _sf(sample_obj.get(f"{t_key}_put"))
            a_v = _sf(sample_obj.get(f"{t_key}_atm"))
            c_v = _sf(sample_obj.get(f"{t_key}_call"))
            if p_v is not None and p_v > 0 and a_v is not None and a_v > 0 and c_v is not None and c_v > 0:
                tenors_out[t_key] = {
                    "put_iv": round(p_v, 3),
                    "atm_iv": round(a_v, 3),
                    "call_iv": round(c_v, 3),
                    "raw_rr": round(p_v - c_v, 2),
                    "butterfly": round(0.5 * (p_v + c_v) - a_v, 2),
                }
                fac_t = snap_vf.get(t_key, 1.0)
                pv = p_v * fac_t
                av = a_v * fac_t
                cv = c_v * fac_t
                tenors_var_out[t_key] = {
                    "put_iv": round(pv, 3),
                    "atm_iv": round(av, 3),
                    "call_iv": round(cv, 3),
                    "raw_rr": round(pv - cv, 2),
                    "butterfly": round(0.5 * (pv + cv) - av, 2),
                }
        slopes_out: Dict[str, float] = {}
        for sk in (
            "put_1_9", "atm_1_9", "call_1_9",
            "put_9_30", "atm_9_30", "call_9_30",
            "put_30_90", "atm_30_90", "call_30_90",
        ):
            sv = _sf(sample_obj.get(sk))
            if sv is not None:
                slopes_out[sk] = round(sv, 2)
        slopes_var_out = _compute_sample_var_slopes(sample_obj, active_tenor_exps)
        return {
            "ts": round(s_ts, 2),
            "age_min": round(max(0.0, (anchor_ts - s_ts) / 60.0), 1),
            "exact_iv": len(tenors_out) >= 2,
            "tenors": tenors_out,
            "tenors_var": tenors_var_out,
            "slopes": slopes_out,
            "slopes_var": slopes_var_out,
        }

    def _pick_lookback_sample(lookback_sec: float) -> Optional[Dict[str, Any]]:
        if not samples:
            return None
        cutoff = anchor_ts - lookback_sec
        for item in samples:
            if float(item["ts"]) >= cutoff:
                return item
        return samples[0]

    snapshots = {
        "open": _build_snapshot(samples[0] if samples else None),
        "1h": _build_snapshot(_pick_lookback_sample(3600.0)),
        "2h": _build_snapshot(_pick_lookback_sample(7200.0)),
        "4h": _build_snapshot(_pick_lookback_sample(14400.0)),
    }

    return {
        "available": has_any_slope,
        "history_api": True,
        "anchor_ts": round(anchor_ts, 2),
        "surface_mode": surface_mode,
        "has_d1": has_d1,
        "session_date": sess_key,
        "sample_count": len(samples),
        "d1_dte": d1.get("dte"),
        "d9_dte": d9.get("dte"),
        "d30_dte": d30_dte,
        "d90_dte": d90.get("dte"),
        "near_dte": near.get("dte"),
        "far_dte": far.get("dte"),
        "rr_summary": {
            "d1": d1_rr,
            "d9": d9_rr,
            "d30": d30_rr,
            "d90": d90_rr,
            "norm_d1": _sf(d1.get("norm_rr")),
            "norm_d9": _sf(d9.get("norm_rr")),
            "norm_d30": _sf(rr30.get("norm_rr")),
            "norm_d90": _sf(d90.get("norm_rr")),
            "slope_1_9": _diff_opt(d1_rr, d9_rr),
            "slope_9_30": _diff_opt(d9_rr, d30_rr),
            "slope_30_90": _diff_opt(d30_rr, d90_rr),
        },
        "metrics": metrics,
        "legs": legs,
        "snapshots": snapshots,
        "max_abs_delta": round(max_abs_delta, 2),
        "max_range": round(max_range, 2),
        "max_scaled_delta": round(max_scaled_delta, 2),
        "max_scaled_range": round(max_scaled_range, 2),
        "max_z_score": round(max_z_score, 2) if any_z_active else None,
        "norm_method": "zscore" if any_z_active else "tenor_scale",
        "history_days": hist_days,
        "min_zscore_days": MIN_ZSCORE_HISTORY_DAYS,
        "var_factors": {k: round(v, 4) for k, v in var_factors.items()},
        "var_days": _compute_tenor_var_days(ts_epoch, active_tenor_exps),
        "dominant_metric": dominant_metric,
        "dominant_metric_raw": dominant_metric_raw,
    }


def get_equal_delta_rotation_history(
    ring: Optional[Dict[str, Any]],
    max_points: int = 480,
) -> Dict[str, Any]:
    """Return a thread-safe slice of the 1-minute Equal-Delta Term Rotation ring for UI charting."""
    with _eq_ring_lock:
        src = ring if isinstance(ring, dict) else {}
        sess_date = str(src.get("session_date") or "")[:10]
        raw_samples = list(src.get("samples") or [])
        tenor_exps = dict(src.get("tenor_exps") or {})
    limit = max(1, min(480, int(max_points or 480)))
    slice_samples: List[Dict[str, Any]] = []
    for item in raw_samples[-limit:]:
        if not isinstance(item, dict):
            continue
        row_copy = dict(item)
        if any(f"v_{k}" not in row_copy for k in _SURFACE_METRIC_KEYS):
            var_map = _compute_sample_var_slopes(row_copy, tenor_exps)
            for k, v in var_map.items():
                if f"v_{k}" not in row_copy:
                    row_copy[f"v_{k}"] = v
        if row_copy.get("ts") is not None:
            vf_row = _compute_tenor_var_factors(float(row_copy["ts"]), tenor_exps)
            for tk, fv in vf_row.items():
                row_copy[f"vf_{tk}"] = round(fv, 4)
        slice_samples.append(row_copy)
    return {
        "status": "ok",
        "session_date": sess_date,
        "sample_count": len(slice_samples),
        "samples": slice_samples,
    }


def _score_weighted(criteria: List[Tuple[str, float, bool, str, bool]]) -> Tuple[int, str, List[Dict[str, Any]]]:
    """
    Compute a normalized 0-100 score across only `available=True` criteria.
    Returns (score, confidence, conditions_list).
    """
    avail_w = sum(w for _, w, _, _, avail in criteria if avail)
    earned_w = sum(w for _, w, met, _, avail in criteria if avail and met)
    all_avail = all(avail for _, _, _, _, avail in criteria)
    score = int(round((earned_w / avail_w) * 100.0)) if avail_w >= 50.0 else 0
    score = max(0, min(100, score))
    confidence = "FULL" if all_avail else "INDEX_ONLY"
    conds = [
        {
            "label": label,
            "met": bool(met) if avail else False,
            "value": val if avail else "N/A",
            "available": bool(avail),
            "weight": w,
        }
        for label, w, met, val, avail in criteria
    ]
    return score, confidence, conds


def _resolve_status(score: int, hard_vetoed: bool, standby: bool = False) -> str:
    if standby:
        return "STANDBY"
    if hard_vetoed and score >= 45:
        return "VETOED"
    if score >= 70:
        return "ACTIVE"
    if score >= 45:
        return "FORMING"
    return "QUIET"


def evaluate_vol_playbook(
    snapshot: Dict[str, Any],
    rotation_metrics: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """
    Evaluate all 6 active volatility playbook setups from an SPX market snapshot.
    Works in live RTH, pre-market/GTH, closed sessions, and historical replay.
    """
    snap = snapshot or {}
    session_date = str(snap.get("session_date") or "")[:10]
    is_historical = bool(snap.get("is_historical", False))

    spx_pct = _sf(snap.get("spx_pct"))
    vix = _sf(snap.get("vix"))
    vix_pt = _sf(snap.get("vix_pt"))
    vix9d = _sf(snap.get("vix9d"))
    vix3m = _sf(snap.get("vix3m"))
    ratio_9d_30d = _sf(snap.get("ratio_9d_30d"))
    if ratio_9d_30d is not None and ratio_9d_30d <= 0:
        ratio_9d_30d = None
    if ratio_9d_30d is None and vix9d is not None and vix9d > 0 and vix and vix > 0:
        ratio_9d_30d = round(vix9d / vix, 4)
    ratio_30d_90d = _sf(snap.get("ratio_30d_90d"))
    if ratio_30d_90d is not None and ratio_30d_90d <= 0:
        ratio_30d_90d = None
    if ratio_30d_90d is None and vix is not None and vix > 0 and vix3m and vix3m > 0:
        ratio_30d_90d = round(vix / vix3m, 4)
    high_ratio_9d = _sf(snap.get("intraday_high_ratio_9d_30d"))

    vvix = _sf(snap.get("vvix"))
    vvix_pt = _sf(snap.get("vvix_pt"))
    vvix_div_raw = snap.get("vvix_divergence")
    if isinstance(vvix_div_raw, dict):
        vvix_div_type = str(vvix_div_raw.get("type") or "")
    else:
        vvix_div_type = str(vvix_div_raw or "")

    fv = snap.get("fair_vix") or {}
    fv_combined = _sf(fv.get("combined"))
    fv_gap = _sf(fv.get("gap_pts"))
    fv_har = _sf(fv.get("fair_har") or fv.get("fair_m2_rv_vrp"))
    dd_pct = _sf(fv.get("drawdown_pct"))

    ov = snap.get("overvix") or {}
    ov_clean = _sf(ov.get("clean_residual_pts"))
    if ov_clean is None:
        ov_clean = _sf(ov.get("residual_pts"))
    ov_raw = _sf(ov.get("raw_residual_pts"))
    if ov_raw is None:
        ov_raw = ov_clean
    cal_info = ov.get("calendar") or {}
    cal_tag = str(cal_info.get("tag") or "NORMAL")
    cal_eff_pts = _sf(ov.get("calendar_effect_pts")) or _sf(cal_info.get("effect_pts")) or 0.0

    cor1m = snap.get("cor1m") or {}
    cor1m_val = _sf(cor1m.get("current"))
    cor1m_coiled = bool(cor1m.get("is_coiled"))

    sd = snap.get("swing_divergence") or {}
    sd_act = sd.get("active") if isinstance(sd, dict) else None
    sd_dir = (sd_act or {}).get("direction") if isinstance(sd_act, dict) else None
    bull_sd_active = (sd_dir == "BULLISH_LONG")
    bear_sd_active = (sd_dir == "BEARISH_SHORT")

    rr = snap.get("risk_reversal") or {}
    rr_norm = _sf(rr.get("norm_rr"))
    rr_raw = _sf(rr.get("raw_rr"))
    rr_put_share = _sf(rr.get("put_share"))
    rr_put_wing = _sf(rr.get("put_wing"))
    rr_call_wing_norm = _sf(rr.get("call_wing_norm"))
    rr_bf_norm = _sf(rr.get("butterfly_norm"))
    rr_net_credit = _sf(rr.get("net_credit"))

    fut = snap.get("vix_futures") or {}
    fut_regime = str(fut.get("regime") or "")
    fut_m1_m2_pct = _sf(fut.get("m1_m2_pct"))
    fut_front_inv = bool(fut.get("is_front_inverted"))
    fut_inv_count = int(fut.get("inv_count") or 0)
    fut_avail = (fut_m1_m2_pct is not None) or bool(fut_regime)

    tac = snap.get("tactical") or {}
    tac_avail = bool(tac.get("available"))
    tac_score = int(tac["score"]) if tac_avail and tac.get("score") is not None else None
    tac_p_term = _sf(tac.get("p_term"))
    tac_p_ext = _sf(tac.get("p_ext"))
    tac_p_tail = _sf(tac.get("p_tail"))
    tac_vix_chg = _sf(tac.get("vix_chg_pts"))
    tac_lc = tac.get("long_confirmations") or {}
    tac_lc_cnt = int(tac_lc.get("active_count") or 0)
    tac_skew_on = bool(tac_lc.get("skew63_active"))
    tac_vrp_on = bool(tac_lc.get("vrp_active"))
    tac_cir_on = bool(tac_lc.get("cir_low_active"))
    tac_lc_tags = [
        lbl for lbl, on in (("Skew63", tac_skew_on), ("VRP", tac_vrp_on), ("CIR", tac_cir_on)) if on
    ]

    fwd = compute_forward_vol_metrics(vix9d, vix, vix3m)
    fwd_9_30 = fwd["fwd_9_30"]
    fwd_9_30_disc = fwd["fwd_9_30_discount"]
    kink_spread = fwd["kink_spread"]

    rot = rotation_metrics if isinstance(rotation_metrics, dict) else {
        "available": False,
        "session_date": session_date,
        "sample_count": 0,
        "metrics": {},
        "legs": {},
        "max_abs_delta": 0.0,
        "max_range": 0.0,
        "dominant_metric": None,
    }

    setups: List[Dict[str, Any]] = []

    # ------------------------------------------------------------------
    # Setup 1: Front-End Kink Calendar (Long 30D / Short 7-10D)
    # ------------------------------------------------------------------
    kink_fade = round(high_ratio_9d - ratio_9d_30d, 4) if (high_ratio_9d is not None and ratio_9d_30d is not None) else None
    cond1_disc = bool(
        (fwd_9_30_disc is not None and fwd_9_30_disc >= 0.60)
        or (fwd_9_30 is not None and fv_combined is not None and fwd_9_30 < fv_combined)
        or fwd["inverted_var_9_30"]
    )
    cond1_fade = bool(
        (kink_fade is not None and kink_fade >= 0.015)
        or (kink_spread is not None and kink_spread >= 1.50)
    )
    crit1 = [
        ("VIX9D / VIX >= 1.04 (Front Kink)", 35.0, bool(ratio_9d_30d is not None and ratio_9d_30d >= 1.04), _fmt(ratio_9d_30d, 3, "x"), ratio_9d_30d is not None),
        ("VIX / VIX3M < 1.00 (Isolated Near Event)", 20.0, bool(ratio_30d_90d is not None and ratio_30d_90d < 1.00), _fmt(ratio_30d_90d, 3, "x"), ratio_30d_90d is not None),
        ("Fwd 9->30D Discount >= 0.60 or < Fair", 30.0, cond1_disc, f"{_fmt(fwd_9_30)} (disc {_fmt(fwd_9_30_disc, signed=True)})", fwd_9_30 is not None or fwd["inverted_var_9_30"]),
        ("9D Kink Wide or Rolling Off High", 15.0, cond1_fade, f"Spr {_fmt(kink_spread, signed=True)} / Fade {_fmt(kink_fade, 3)}", kink_spread is not None or kink_fade is not None),
    ]
    s1_score, s1_conf, s1_conds = _score_weighted(crit1)
    veto_full_bwd = (fut_regime == "FULL BACKWARDATION")
    cal_share_high = bool(
        cal_tag != "NORMAL"
        and abs(cal_eff_pts) >= 0.50
        and ov_raw is not None
        and abs(ov_raw) > 1e-4
        and (abs(cal_eff_pts) / max(abs(ov_raw), 0.1)) >= 0.70
    )
    vetoes1: List[Dict[str, Any]] = []
    if veto_full_bwd:
        vetoes1.append({"label": "Full Curve Backwardation", "triggered": True, "reason": "All-curve panic blows out short front-month calendars."})
    if cal_share_high:
        vetoes1.append({"label": "Calendar Artifact Shield", "triggered": True, "reason": f"{cal_tag} drift explains >=70% of VIX move ({cal_eff_pts:+.2f} pts)."})
    s1_vetoed = any(v["triggered"] for v in vetoes1)
    s1_status = _resolve_status(s1_score, s1_vetoed)
    s1_warnings = ["Avoid ITM calls ahead of dividends on ETFs (use OTM SPX/XSP European options)."]
    if s1_score >= 45:
        s1_warnings.append("Pick Calls if spot bias is neutral-bullish above spot, or Puts below spot if fear is elevated.")
    setups.append({
        "id": "FRONT_KINK_CALENDAR",
        "title": "Front-End Kink Calendar",
        "short_title": "Front Kink",
        "category": "TERM_STRUCTURE",
        "status": s1_status,
        "sub_phase": None,
        "score": s1_score,
        "confidence": s1_conf,
        "conditions": s1_conds,
        "vetoes": vetoes1,
        "warnings": s1_warnings,
        "structures": ["Long Calendar (Short 7-10D / Long 30D ATM)", "Double Calendar (OTM Put + OTM Call)"],
        "summary": (
            f"9D vol ({_fmt(vix9d)}) kinked over 30D ({_fmt(vix)}), compressing Fwd 9->30D to {_fmt(fwd_9_30)} vs Fair {_fmt(fv_combined)}."
            if s1_score >= 45
            else "Monitoring 9D/30D ratio and 9->30D forward variance discount for front-end calendar entry."
        ),
    })

    # ------------------------------------------------------------------
    # Setup 2: VIX Curve Snap-Back (VX1 / VX2 Mean Reversion)
    # ------------------------------------------------------------------
    curve_inv_cond = fut_front_inv if fut_avail else bool(ratio_30d_90d is not None and ratio_30d_90d >= 1.00)
    curve_inv_val = f"M1/M2 {_fmt(fut_m1_m2_pct, 2, '%', signed=True)}" if fut_avail else f"30/90 {_fmt(ratio_30d_90d, 3, 'x')}"
    vvix_exhaust = bool(
        vvix_div_type in ("VOL_EXHAUSTION", "BEARISH_LAG")
        or (vvix_pt is not None and vvix_pt < 0 and (vix_pt or 0.0) > 0.3)
    )
    tac_tail_exhaust = bool(tac_avail and (tac_score == 5 or (tac_p_tail is not None and tac_p_tail >= 0.50)))
    vvix_or_sd = bool(vvix_exhaust or bull_sd_active or tac_tail_exhaust)
    if bull_sd_active:
        vvix_or_sd_val = "Bull Swing Div"
    elif vvix_exhaust:
        vvix_or_sd_val = "VVIX Exhaustion"
    elif tac_tail_exhaust and tac_p_tail is not None:
        vvix_or_sd_val = f"TailVol {tac_p_tail:+.2f}σ"
    else:
        vvix_or_sd_val = _fmt(vvix_pt, signed=True)
    crit2 = [
        ("Curve Inverted (VX1/VX2 or VIX/3M)", 35.0, curve_inv_cond, curve_inv_val, fut_avail or (ratio_30d_90d is not None)),
        ("VIX Rich vs Fair VIX (>= +1.0 pts)", 25.0, bool(fv_gap is not None and fv_gap >= 1.0), _fmt(fv_gap, 2, " pts", signed=True), fv_gap is not None),
        ("Overvix Residual Stretched (>= +1.5)", 20.0, bool(ov_clean is not None and ov_clean >= 1.5), _fmt(ov_clean, 2, " pts", signed=True), ov_clean is not None),
        ("Exhaustion: VVIX Lag / Tail-Vol / Bull Div", 20.0, vvix_or_sd, vvix_or_sd_val, True),
    ]
    s2_score, s2_conf, s2_conds = _score_weighted(crit2)
    vetoes2: List[Dict[str, Any]] = []
    if fut_inv_count >= 5:
        vetoes2.append({"label": "Systemic Curve Liquidation", "triggered": True, "reason": f"{fut_inv_count} VIX futures pairs inverted; wait for stabilization before shorting VX1."})
    s2_vetoed = any(v["triggered"] for v in vetoes2)
    s2_status = _resolve_status(s2_score, s2_vetoed)
    s2_warnings = []
    if fut_regime == "FULL BACKWARDATION":
        s2_warnings.append("Full Backwardation active: wait for VVIX/Overvix peak before fading front futures.")
    else:
        s2_warnings.append("Scale conservatively if macro selloff lacks follow-through exhaustion.")
    if tac_avail and tac_p_tail is not None and tac_p_tail <= -0.50:
        s2_warnings.append(
            f"Quiet Tail-Vol Bid active (Tail-Vol {tac_p_tail:+.2f}σ): VVIX outpacing VIX — wait for tail hedging to stall before shorting VX1."
        )
    setups.append({
        "id": "VX_CURVE_SNAPBACK",
        "title": "VIX Curve Snap-Back",
        "short_title": "VX Snap-Back",
        "category": "TERM_STRUCTURE",
        "status": s2_status,
        "sub_phase": None,
        "score": s2_score,
        "confidence": s2_conf,
        "conditions": s2_conds,
        "vetoes": vetoes2,
        "warnings": s2_warnings,
        "structures": ["Short VX1 / Long VX2 Futures Calendar", "Long 30D / Short 10-14D SPX Put Calendar"],
        "summary": (
            f"Front curve inverted ({curve_inv_val}) with VIX {_fmt(fv_gap, 2, ' pts', signed=True)} vs Fair — prime contango snap-back setup."
            if s2_score >= 45
            else "Watching for VX1/VX2 or 30D/90D inversion paired with rich VIX and Overvix stretch."
        ),
    })

    # ------------------------------------------------------------------
    # Setup 3: Cheap Upside Gamma Squeeze (Sidial Bounce / Short-Covering)
    # ------------------------------------------------------------------
    stressed_tape = bool((vix is not None and vix >= 18.0) or (dd_pct is not None and dd_pct >= 3.0))
    stress_val = f"VIX {_fmt(vix)} / DD {_fmt(dd_pct, 1, '%')}"
    kink_exhaust = bool(ratio_9d_30d is not None and ratio_9d_30d >= 1.03 and kink_fade is not None and kink_fade >= 0.01)
    ov_exhaust = bool(ov_clean is not None and ov_clean >= 1.5)
    exh_trig = bool(bull_sd_active or ov_exhaust or kink_exhaust)
    if bull_sd_active:
        exh_val = "Bull Swing Div"
    elif ov_exhaust:
        exh_val = f"Overvix {_fmt(ov_clean, signed=True)}"
    elif kink_exhaust:
        exh_val = f"9D Kink Fade ({_fmt(kink_fade, 3)})"
    else:
        exh_val = f"Overvix {_fmt(ov_clean, signed=True)}" if ov_clean is not None else "--"
    smile_avail = (rr_norm is not None)
    steep_skew = bool(rr_norm is not None and rr_norm >= 0.25)
    call_crushed = bool(
        (rr_call_wing_norm is not None and rr_call_wing_norm >= 0.08)
        or (rr_put_share is not None and rr_put_share >= 0.60)
        or (rr_net_credit is not None and rr_net_credit > 0)
    )
    long_tac_met = bool(
        tac_avail
        and (tac_score == 5 or tac_lc_cnt >= 1 or (tac_p_tail is not None and tac_p_tail >= 0.50))
    )
    if tac_avail:
        tags_str = f" [{', '.join(tac_lc_tags)}]" if tac_lc_tags else ""
        tail_str = f" · Tail {tac_p_tail:+.2f}σ" if tac_p_tail is not None else ""
        long_tac_val = f"Score {tac_score} · {tac_lc_cnt}/3{tags_str}{tail_str}"
    else:
        long_tac_val = "--"
    crit3 = [
        ("Stressed Tape (VIX >= 18 or DD >= 3%)", 20.0, stressed_tape, stress_val, vix is not None or dd_pct is not None),
        ("Exhaustion (Bull Div / Overvix / 9D Peak)", 30.0, exh_trig, exh_val, True),
        ("Steep 25D Skew (Norm RR >= 0.25)", 18.0, steep_skew, _fmt(rr_norm, 2, "x"), smile_avail),
        ("Crushed Upside Call Wing / Put-Led Bid", 17.0, call_crushed, f"CallWing {_fmt(rr_call_wing_norm, 2)} / PutShare {_fmt(rr_put_share, 2)}", smile_avail),
        ("Long Tactical Confirm (Score 5 / Skew63 / VRP / CIR)", 15.0, long_tac_met, long_tac_val, tac_avail),
    ]
    s3_score, s3_conf, s3_conds = _score_weighted(crit3)
    vetoes3: List[Dict[str, Any]] = []
    if tac_avail and tac_score == 1:
        vetoes3.append({
            "label": "Tactical Bearish Score 1",
            "triggered": True,
            "reason": "3-pillar regime at Score 1 (complacent highs + quiet tail-vol bid); historically negative expectancy for bullish spreads (30D PS PF 0.88 / CD PF 0.44).",
        })
    s3_vetoed = any(v["triggered"] for v in vetoes3)
    s3_status = _resolve_status(s3_score, s3_vetoed)
    s3_warnings = [
        "Vol-crush risk on 1x2 Call Backspreads: net long Vega bleeds on spot-up/vol-down bounces and stalls in the expiry 'valley of death' — prefer Risk Reversal, Call Spread, or Broken-Wing Call Fly unless targeting a violent gap.",
        "Monetize or roll up into strength (spot-up/vol-down).",
    ]
    if stressed_tape or (fv_gap is not None and fv_gap >= 1.0) or kink_exhaust:
        s3_warnings.append(
            f"Active vol-crush headwind ({stress_val}): short-Vega / Vega-neutral structures benefit from IV compression while 1x2 backspreads lose Vega."
        )
    s3_structs = [
        "Bull Risk Reversal / Put-Spread-Financed Call",
        "OTM Call Spread (Vertical)",
        "Broken-Wing Call Fly",
        "5-14D 1x2 Call Ratio Backspread (violent gap only)",
    ]
    if tac_avail and tac_vrp_on:
        s3_structs.insert(0, "7DTE Short 30Δ/15Δ Put Spread (VRP Vol-Crush)")
    if s3_score >= 45 and exh_trig:
        s3_summary = f"Fear exhaustion ({exh_val}) on stressed tape ({stress_val}) + put-skew asymmetry leaves OTM upside calls discounted for short-covering bounces."
    elif s3_score >= 45:
        s3_summary = f"Stressed tape ({stress_val}) + put-skew asymmetry leaves OTM upside calls discounted — awaiting fear exhaustion (Bull Div, Overvix >= +1.5, or 9D fade)."
    else:
        s3_summary = "Needs stressed VIX (>=18 or >=3% drawdown) plus fear exhaustion and steep put-heavy skew."
    setups.append({
        "id": "CHEAP_UPSIDE_GAMMA",
        "title": "Cheap Upside Gamma Squeeze",
        "short_title": "Upside Gamma",
        "category": "GAMMA",
        "status": s3_status,
        "sub_phase": None,
        "score": s3_score,
        "confidence": s3_conf,
        "conditions": s3_conds,
        "vetoes": vetoes3,
        "warnings": s3_warnings,
        "structures": s3_structs,
        "summary": s3_summary,
    })

    # ------------------------------------------------------------------
    # Setup 4: Coiled Pre-Shock Convexity (Carry-Neutral Downside Vega)
    # ------------------------------------------------------------------
    steep_contango = bool(
        (ratio_9d_30d is not None and ratio_9d_30d <= 0.88)
        and (ratio_30d_90d is not None and ratio_30d_90d <= 0.86)
    )
    cheap_vol = bool((fv_gap is not None and fv_gap <= -1.0) or (vix is not None and fv_har is not None and vix <= fv_har))
    coiled_or_bear = bool(cor1m_coiled or bear_sd_active)
    quiet_vvix = bool((vvix is not None and vvix <= 90.0) or (vvix_pt is not None and vvix_pt >= 1.5 and abs(vix_pt or 0.0) <= 0.4))
    cheap_wings = bool(rr_bf_norm is not None and rr_bf_norm <= 0.04)
    bear_tac_met = bool(
        tac_avail
        and (
            tac_score == 1
            or (
                (tac_p_ext is not None and tac_p_ext <= -0.75)
                and (tac_p_tail is not None and tac_p_tail <= -0.50)
            )
        )
    )
    bear_tac_val = (
        f"Score {tac_score} · Ext {_fmt(tac_p_ext, signed=True)}σ / Tail {_fmt(tac_p_tail, signed=True)}σ"
        if tac_avail
        else "--"
    )
    crit4 = [
        ("Steep Contango (9D/30D<=0.88 & 30/90<=0.86)", 30.0, steep_contango, f"{_fmt(ratio_9d_30d, 3)} / {_fmt(ratio_30d_90d, 3)}", ratio_9d_30d is not None and ratio_30d_90d is not None),
        ("Cheap Vol vs Fair VIX or HAR-RV", 25.0, cheap_vol, f"Gap {_fmt(fv_gap, 2, ' pts', signed=True)} / HAR {_fmt(fv_har)}", fv_gap is not None or fv_har is not None),
        ("Coiled COR1M or Bearish Swing Div", 25.0, coiled_or_bear, f"COR1M {_fmt(cor1m_val, 1)}{' (Coiled)' if cor1m_coiled else ''}{' + BearDiv' if bear_sd_active else ''}", cor1m_val is not None or bear_sd_active),
        ("Low VVIX (<=90) or Quiet VVIX Bid", 20.0, quiet_vvix, f"VVIX {_fmt(vvix, 1)} ({_fmt(vvix_pt, 1, '', signed=True)})", vvix is not None),
        ("Low Tail Curvature (25D Butterfly <=0.04)", 15.0, cheap_wings, _fmt(rr_bf_norm, 3), rr_bf_norm is not None),
        ("Tactical Bearish Regime (Score 1 / Stretched + Tail Bid)", 25.0, bear_tac_met, bear_tac_val, tac_avail),
    ]
    s4_score, s4_conf, s4_conds = _score_weighted(crit4)
    vetoes4: List[Dict[str, Any]] = []
    if (ratio_30d_90d is not None and ratio_30d_90d >= 1.00) or (vix is not None and vix >= 22.0):
        vetoes4.append({"label": "Stress Already Priced", "triggered": True, "reason": "Curve already stressed (VIX >= 22 or 30/90 >= 1.00); window for cheap pre-shock entry passed."})
    if tac_avail and tac_score == 5:
        vetoes4.append({
            "label": "Tactical Exhaustion Score 5",
            "triggered": True,
            "reason": "3-pillar regime at Score 5 (oversold / VVIX-lagging panic); historically strong 5D rebound (+0.76% avg) — avoid initiating fresh bearish spreads.",
        })
    s4_vetoed = any(v["triggered"] for v in vetoes4)
    s4_status = _resolve_status(s4_score, s4_vetoed)
    s4_warnings = ["Watch slow-grind 'dead zone' on 1x2 put backspreads if SPX drifts down -3% without vol expansion."]
    s4_structs = [
        "Short Calendar (Long 7-14D gamma / Short 30-60D vega)",
        "Put Diagonal (30-60D OTM / Short 5-10D)",
        "21-45D 1x2 Put Ratio Backspread",
    ]
    if tac_avail and (tac_score == 1 or (tac_p_ext is not None and tac_p_ext <= -0.50)):
        s4_structs = [
            "7DTE Short 30Δ/15Δ Call Spread (Score 1 Bear)",
            "Long 21D 60Δ / Short 7D 30Δ Put Diagonal",
            *s4_structs,
        ]
    setups.append({
        "id": "COILED_DOWNSIDE_VEGA",
        "title": "Coiled Pre-Shock Convexity",
        "short_title": "Coiled Vega",
        "category": "VEGA",
        "status": s4_status,
        "sub_phase": None,
        "score": s4_score,
        "confidence": s4_conf,
        "conditions": s4_conds,
        "vetoes": vetoes4,
        "warnings": s4_warnings,
        "structures": s4_structs,
        "summary": (
            f"Complacent steep curve + cheap vol ({_fmt(fv_gap, 2, ' pts', signed=True)}) favors carry-neutral downside convexity."
            if s4_score >= 45
            else "Requires steep contango, cheap VIX vs Fair/HAR-RV, and coiled COR1M or bearish swing divergence."
        ),
    })

    # ------------------------------------------------------------------
    # Setup 5: Downside Vega Flow (Phase A: Accelerating | Phase B: Monetize)
    # ------------------------------------------------------------------
    crit5a = [
        ("SPX Selloff (<= -0.75%)", 25.0, bool(spx_pct is not None and spx_pct <= -0.75), _fmt(spx_pct, 2, "%", signed=True), spx_pct is not None),
        ("Overvix Expansion (>= +1.5 pts)", 30.0, bool(ov_clean is not None and ov_clean >= 1.5), _fmt(ov_clean, 2, " pts", signed=True), ov_clean is not None),
        ("VVIX Surge (>= +3.0 pts)", 25.0, bool(vvix_pt is not None and vvix_pt >= 3.0), _fmt(vvix_pt, 2, " pts", signed=True), vvix_pt is not None),
        ("Put Wing Bid / Convexity Expanding", 20.0, bool((rr_put_wing is not None and rr_put_wing >= 3.0) or (rr_bf_norm is not None and rr_bf_norm >= 0.06)), f"PW {_fmt(rr_put_wing, 1)} / BF {_fmt(rr_bf_norm, 3)}", rr_put_wing is not None or rr_bf_norm is not None),
    ]
    s5a_score, s5a_conf, s5a_conds = _score_weighted(crit5a)

    monetize_stall = bool(
        (kink_fade is not None and kink_fade >= 0.015)
        or (vvix_pt is not None and vvix_pt <= 0.0)
        or vvix_exhaust
    )
    crit5b = [
        ("Curve Inverted/Kinked (30/90>=0.98 or 9D/30>=1.05)", 30.0, bool((ratio_30d_90d is not None and ratio_30d_90d >= 0.98) or (ratio_9d_30d is not None and ratio_9d_30d >= 1.05)), f"30/90 {_fmt(ratio_30d_90d, 3)} | 9/30 {_fmt(ratio_9d_30d, 3)}", ratio_30d_90d is not None or ratio_9d_30d is not None),
        ("VIX Extremely Rich vs Fair (>= +2.0)", 30.0, bool(fv_gap is not None and fv_gap >= 2.0), _fmt(fv_gap, 2, " pts", signed=True), fv_gap is not None),
        ("Overvix Elevated (>= +1.5 pts)", 20.0, bool(ov_clean is not None and ov_clean >= 1.5), _fmt(ov_clean, 2, " pts", signed=True), ov_clean is not None),
        ("9D Kink Stalling or VVIX Cooling", 20.0, monetize_stall, f"9D Fade {_fmt(kink_fade, 3)} / VVIX {_fmt(vvix_pt, 1, '', signed=True)}", kink_fade is not None or vvix_pt is not None),
    ]
    s5b_score, s5b_conf, s5b_conds = _score_weighted(crit5b)

    if s5b_score >= s5a_score and s5b_score >= 45:
        s5_sub = "MONETIZE"
        s5_score, s5_conf, s5_conds = s5b_score, s5b_conf, s5b_conds
        s5_title = "Downside Vega: Monetize Spike"
        s5_short = "Monetize Vega"
        s5_structs = ["Scale out 21-60D Long Puts / VIX Calls", "Roll Long Put Strikes Down", "Take Profit on Put Backspreads"]
        s5_summary = f"Vol spike stretched ({_fmt(fv_gap, 2, ' pts', signed=True)} vs Fair) with short-end stalling — monetize before snap-back."
        s5_warns = ["Vol spikes mean-revert fast once term structure inverts; lock gains or roll strikes lower."]
    elif s5a_score >= 45:
        s5_sub = "ACCELERATING"
        s5_score, s5_conf, s5_conds = s5a_score, s5a_conf, s5a_conds
        s5_title = "Downside Vega: Accelerating"
        s5_short = "Vega Surge"
        s5_structs = ["Hold / Add 21-60D Put Spreads or Put Backspreads", "30-45D VIX Call Spreads / Put Diagonals"]
        s5_summary = f"Downside vega outpacing spot ({_fmt(spx_pct, 2, '%', signed=True)} SPX, Overvix {_fmt(ov_clean, signed=True)}, VVIX {_fmt(vvix_pt, signed=True)})."
        s5_warns = ["Avoid naked 0DTE puts for vega capture; 21-60D carries real vega & vomma expansion."]
    else:
        s5_sub = "NEUTRAL"
        s5_score, s5_conf, s5_conds = max(s5a_score, s5b_score), s5a_conf, s5a_conds
        s5_title = "Downside Vega Flow"
        s5_short = "Downside Vega"
        s5_structs = ["21-60D Put Spread / Diagonal", "30-45D VIX Call Spread"]
        s5_summary = "Monitoring intraday vega expansion (Overvix + VVIX) and spike monetization exhaustion."
        s5_warns = []

    setups.append({
        "id": "DOWNSIDE_VEGA_FLOW",
        "title": s5_title,
        "short_title": s5_short,
        "category": "VEGA",
        "status": _resolve_status(s5_score, False),
        "sub_phase": s5_sub,
        "score": s5_score,
        "confidence": s5_conf,
        "conditions": s5_conds,
        "vetoes": [],
        "warnings": s5_warns,
        "structures": s5_structs,
        "summary": s5_summary,
    })

    # ------------------------------------------------------------------
    # Setup 6: Equal-Delta Term Rotation (Live IBKR Options Smile Ring)
    # ------------------------------------------------------------------
    rot_avail = bool(rot.get("available"))
    rot_samples = int(rot.get("sample_count") or 0)
    rot_live_ready = (not is_historical) and rot_avail and rot_samples >= 2
    max_d = _sf(rot.get("max_abs_delta")) or 0.0
    max_r = _sf(rot.get("max_range")) or 0.0
    max_scaled_d = _sf(rot.get("max_scaled_delta"))
    max_scaled_r = _sf(rot.get("max_scaled_range"))
    max_z = _sf(rot.get("max_z_score"))
    norm_method = str(rot.get("norm_method") or "tenor_scale")
    hist_days = int(rot.get("history_days") or 0)
    rot_m = rot.get("metrics") or {}
    surface_mode = str(rot.get("surface_mode") or "NEAR_FAR")

    def _m_level(cell_key: str) -> Optional[float]:
        cell = rot_m.get(cell_key) or {}
        v = _sf(cell.get("current_var"))
        return v if v is not None else _sf(cell.get("current"))

    put_9_30_cur = _m_level("put_9_30")
    atm_9_30_cur = _m_level("atm_9_30")
    call_9_30_cur = _m_level("call_9_30")
    put_30_90_cur = _m_level("put_30_90")
    atm_30_90_cur = _m_level("atm_30_90")
    call_30_90_cur = _m_level("call_30_90")

    put_nf_cur = _sf((rot_m.get("put_nf") or {}).get("current"))
    put_nf_del = _sf((rot_m.get("put_nf") or {}).get("session_delta"))
    atm_nf_cur = _sf((rot_m.get("atm_nf") or {}).get("current"))
    call_nf_cur = _sf((rot_m.get("call_nf") or {}).get("current"))
    call_nf_del = _sf((rot_m.get("call_nf") or {}).get("session_delta"))

    if rot_live_ready:
        if surface_mode == "9D_30D_90D":
            surface_vals = (put_9_30_cur, atm_9_30_cur, call_9_30_cur, put_30_90_cur, atm_30_90_cur, call_30_90_cur)
            disloc_met = any(v is not None and abs(v) >= 1.5 for v in surface_vals)
            disloc_val = f"9-30 P:{_fmt(put_9_30_cur, signed=True)}/C:{_fmt(call_9_30_cur, signed=True)} | 30-90 P:{_fmt(put_30_90_cur, signed=True)}/C:{_fmt(call_30_90_cur, signed=True)}"
            if norm_method == "zscore" and max_z is not None:
                c1_crit = ("Tenor-Normalized Slope Z-Score >= 1.5σ", 45.0, max_z >= 1.5, f"{max_z:.2f}σ ({hist_days}d)", True)
                eff_sd_txt = f"max Z {max_z:.2f}σ"
            else:
                eff_sd = max_scaled_d if max_scaled_d is not None else max_d
                c1_crit = ("Tenor-Scaled Slope Shift >= 0.50 eq-pts", 45.0, eff_sd >= 0.50, f"{eff_sd:.2f} eq-pts (raw {max_d:.2f})", True)
                eff_sd_txt = f"eq-shift {eff_sd:.2f} pts"
            eff_sr = max_scaled_r if max_scaled_r is not None else max_r
            crit6 = [
                c1_crit,
                ("Tenor-Scaled Intraday Range >= 0.80 eq-pts", 35.0, eff_sr >= 0.80, f"{eff_sr:.2f} eq-pts (raw {max_r:.2f})", True),
                ("Cross-Tenor 25D Wing / ATM Dislocation", 20.0, disloc_met, disloc_val, True),
            ]
            s6_score, s6_conf, s6_conds = _score_weighted(crit6)
            s6_status = _resolve_status(s6_score, False, standby=False)
            dom_key = rot.get("dominant_metric")
            dom_lbl = (rot_m.get(dom_key) or {}).get("label", "9D/30D/90D Surface") if dom_key else "9D/30D/90D Surface"
            s6_structs = []
            if put_9_30_cur is not None and put_9_30_cur >= 1.0:
                s6_structs.append("9D 25D Put rich vs 30D: Sell 9D 25D put vs 30D 25D put (Put Calendar / Diagonal)")
            if call_9_30_cur is not None and call_9_30_cur >= 1.0:
                s6_structs.append("9D 25D Call rich vs 30D: Sell 9D 25D call vs 30D 25D call (Call Calendar / Diagonal)")
            if call_9_30_cur is not None and call_9_30_cur <= -0.8:
                s6_structs.append("9D 25D Call crushed vs 30D: Buy 9D 25D call vs 30D 25D call")
            if put_30_90_cur is not None and put_30_90_cur >= 1.0:
                s6_structs.append("30D 25D Put rich vs 90D: Sell 30D 25D put vs 90D 25D put (30D/90D Put Calendar)")
            if call_30_90_cur is not None and call_30_90_cur >= 1.0:
                s6_structs.append("30D 25D Call rich vs 90D: Sell 30D 25D call vs 90D 25D call (30D/90D Call Calendar)")
            if not s6_structs:
                s6_structs = ["Dynamic 9D/30D/90D Equal-Delta Calendar / Diagonal Adjustment"]
            s6_summary = f"9D/30D/90D rotation led by {dom_lbl}: {eff_sd_txt}, eq-range {eff_sr:.2f} pts ({rot_samples}m sampled)."
        else:
            crit6 = [
                ("Session / 2h Slope Shift >= 1.5 vol pts", 45.0, max_d >= 1.5, f"{max_d:.2f} pts", True),
                ("Intraday Equal-Delta Range >= 2.0 pts", 35.0, max_r >= 2.0, f"{max_r:.2f} pts", True),
                ("Near-Far 25D Wing / ATM Dislocation", 20.0, bool(abs(put_nf_cur or 0.0) >= 1.5 or abs(call_nf_cur or 0.0) >= 1.5 or abs(atm_nf_cur or 0.0) >= 1.5), f"25P {_fmt(put_nf_cur, signed=True)} | ATM {_fmt(atm_nf_cur, signed=True)} | 25C {_fmt(call_nf_cur, signed=True)}", True),
            ]
            s6_score, s6_conf, s6_conds = _score_weighted(crit6)
            s6_status = _resolve_status(s6_score, False, standby=False)
            dom_key = rot.get("dominant_metric")
            dom_lbl = (rot_m.get(dom_key) or {}).get("label", "Term Slope") if dom_key else "Term Slope"
            s6_structs = []
            if put_nf_del is not None and put_nf_del >= 1.0:
                s6_structs.append("Front 25D Put rich: Sell front 25D put vs Far 25D put (Diagonal / Put Calendar)")
            if call_nf_del is not None and call_nf_del >= 1.0:
                s6_structs.append("Front 25D Call rich: Sell front 25D call vs Far 25D call (Call Calendar / Diagonal)")
            if call_nf_del is not None and call_nf_del <= -0.8:
                s6_structs.append("Front 25D Call crushed: Buy short-dated OTM call vs Far call")
            if not s6_structs:
                s6_structs = ["Dynamic Front/Back Equal-Delta Calendar / Diagonal Adjustment"]
            s6_summary = f"Equal-delta rotation led by {dom_lbl}: max shift {max_d:.2f} pts, range {max_r:.2f} pts ({rot_samples}m sampled)."
    else:
        standby_reason = "Historical mode (live 25D option Greeks required)" if is_historical else (f"Warming ring buffer ({rot_samples}/2 samples)" if rot_avail else "Waiting for live IBKR 25D option chain ticks")
        s6_score = 0
        s6_conf = "INDEX_ONLY"
        s6_conds = [
            {"label": "Live 9D/30D/90D 25D Equal-Delta Feed", "met": False, "value": standby_reason, "available": False, "weight": 100.0}
        ]
        s6_status = "STANDBY"
        s6_structs = ["Equal-Delta Calendar / Diagonal Spreads (Live IBKR Only)"]
        s6_summary = standby_reason

    setups.append({
        "id": "EQUAL_DELTA_ROTATION",
        "title": "Equal-Delta Term Rotation",
        "short_title": "Eq-Delta Rot",
        "category": "ROTATION",
        "status": s6_status,
        "sub_phase": None,
        "score": s6_score,
        "confidence": s6_conf,
        "conditions": s6_conds,
        "vetoes": [],
        "warnings": [],
        "structures": s6_structs,
        "summary": s6_summary,
    })

    # Rank setups: ACTIVE > FORMING > VETOED > QUIET > STANDBY, then descending score
    prio = {"ACTIVE": 0, "FORMING": 1, "VETOED": 2, "QUIET": 3, "STANDBY": 4}
    setups.sort(key=lambda s: (prio.get(s["status"], 9), -int(s["score"])))

    # Cross-setup tensions
    tensions: List[str] = []
    by_id = {s["id"]: s for s in setups}
    dv = by_id.get("DOWNSIDE_VEGA_FLOW") or {}
    fk = by_id.get("FRONT_KINK_CALENDAR") or {}
    vx = by_id.get("VX_CURVE_SNAPBACK") or {}
    cv = by_id.get("COILED_DOWNSIDE_VEGA") or {}
    ug = by_id.get("CHEAP_UPSIDE_GAMMA") or {}
    if dv.get("sub_phase") == "ACCELERATING" and dv.get("score", 0) >= 50:
        if fk.get("score", 0) >= 50:
            tensions.append("Downside Vega is accelerating — avoid rushing short-front Long Calendars until panic cools.")
        if vx.get("score", 0) >= 50:
            tensions.append("Downside Vega still accelerating — wait for Overvix/VVIX stall before fading VX1.")
    if cv.get("score", 0) >= 50 and ug.get("score", 0) >= 50:
        tensions.append("Mixed regime: Pre-shock downside convexity overlaps stressed upside gamma — check curve & drawdown first.")
    if tac_avail and tac_score == 1 and (ug.get("score", 0) >= 45 or vx.get("score", 0) >= 45):
        tensions.append("Tactical Score 1 (Bearish / Capped): avoid Short Put Spreads & Call Diagonals; favors 7DTE Short Call Spreads / Put Diagonals.")
    if tac_avail and tac_score == 5 and (tac_vix_chg or 0.0) > 0 and (cv.get("score", 0) >= 45 or (dv.get("sub_phase") == "ACCELERATING" and dv.get("score", 0) >= 45)):
        tensions.append("Tactical Score 5 Panic Exhaustion (VIX↑ / VVIX Lag): historically sharp 5D rebound (+1.30% avg) — watch for short-covering squeeze.")

    active_count = sum(1 for s in setups if s["status"] == "ACTIVE")
    forming_count = sum(1 for s in setups if s["status"] == "FORMING")
    vetoed_count = sum(1 for s in setups if s["status"] == "VETOED")
    top_setup = setups[0] if setups else None

    return {
        "asset_pair": "SPX",
        "session_date": session_date,
        "is_historical": is_historical,
        "tactical_summary": tac if tac_avail else None,
        "forward_vol": fwd,
        "rotation": rot,
        "active_count": active_count,
        "forming_count": forming_count,
        "vetoed_count": vetoed_count,
        "top_setup": top_setup,
        "tensions": tensions,
        "setups": setups,
    }
