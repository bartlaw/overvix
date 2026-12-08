"""
session_history.py
Historical Intraday Session Replay Engine & Cache for Overvix Terminal.

Provides:
- Persistent disk caching of 1-minute intraday sessions in `data/sessions/`
- Prior-day baseline calculation (60-day Spot-Vol OLS prior to the selected date)
- 1-minute historical bar retrieval for SPX, VIX, and VIX3M
- Synchronization and alignment of Spot-Vol, Term Structure, and Dynamic Correlation
- Protection against IBKR pacing violations via file caching and in-flight request locking
"""

import os
import json
import asyncio
from datetime import datetime, date
from typing import Optional, Dict, Any, List
import pandas as pd
import numpy as np
from scipy import stats
from ib_async import IB, Contract, util
from fair_vix_engine import (
    DEFAULT_VRP_PTS,
    compute_fair_vix_asset_model,
    evaluate_live_fair_vix,
)
from calendar_artifact_engine import (
    fit_calendar_vix_effect,
    estimate_calendar_adjustment,
    evaluate_overvix_confirmation,
    compute_overnight_intraday_split,
)
from swing_divergence_engine import (
    evaluate_live_swing_divergence,
    scan_historical_swing_divergences,
)
from vol_playbook_engine import evaluate_vol_playbook

CACHE_DIR = os.path.join(os.path.dirname(__file__), 'data', 'sessions')
os.makedirs(CACHE_DIR, exist_ok=True)

NOTABLE_DATES_FILE = os.path.join(os.path.dirname(__file__), 'data', 'notable_dates.json')

# Lock to ensure only one historical intraday query executes at a time with IBKR
session_fetch_lock = asyncio.Lock()


def load_notable_dates() -> List[Dict[str, str]]:
    """Load notable dates from data/notable_dates.json."""
    if os.path.exists(NOTABLE_DATES_FILE):
        try:
            with open(NOTABLE_DATES_FILE, 'r', encoding='utf-8') as f:
                data = json.load(f)
            if isinstance(data, list):
                return data
        except Exception as e:
            print(f"[Notable Dates Error] Failed reading {NOTABLE_DATES_FILE}: {e}")
    # Default fallback
    return [
        {"date": "2026-10-22", "label": "2026-10-22 (Panic Capitulation & Vol Peak)"},
        {"date": "2026-10-23", "label": "2026-10-23 (Sweep & Vol Exhaustion Low)"},
        {"date": "2026-10-26", "label": "2026-10-26 (Mean-Reversion Rip)"}
    ]


def save_notable_date(date_str: str, label: str) -> List[Dict[str, str]]:
    """Add or update a notable date in data/notable_dates.json."""
    dates = load_notable_dates()
    # If date already exists, update label; otherwise insert
    updated = False
    for item in dates:
        if item.get("date") == date_str:
            item["label"] = label
            updated = True
            break
    if not updated:
        dates.append({"date": date_str, "label": label})
        # Keep sorted by date
        dates.sort(key=lambda x: x.get("date", ""))

    try:
        os.makedirs(os.path.dirname(NOTABLE_DATES_FILE), exist_ok=True)
        with open(NOTABLE_DATES_FILE, 'w', encoding='utf-8') as f:
            json.dump(dates, f, indent=2)
        print(f"[Notable Dates] Saved {date_str} ('{label}') to {NOTABLE_DATES_FILE}")
    except Exception as e:
        print(f"[Notable Dates Error] Failed saving notable dates: {e}")
    return dates


def get_cached_dates() -> List[str]:
    """Return sorted list of dates (YYYY-MM-DD) currently saved in local disk cache."""
    if not os.path.exists(CACHE_DIR):
        return []
    dates = []
    for fname in os.listdir(CACHE_DIR):
        if fname.endswith('.json'):
            d = fname[:-5]
            if len(d) == 10 and d[4] == '-' and d[7] == '-':
                dates.append(d)
    return sorted(dates)


def load_cached_session(date_str: str) -> Optional[Dict[str, Any]]:
    """Load session JSON from disk cache if present and valid."""
    filepath = os.path.join(CACHE_DIR, f"{date_str}.json")
    if os.path.exists(filepath):
        try:
            with open(filepath, 'r', encoding='utf-8') as f:
                data = json.load(f)
            
            # Auto-upgrade ndx current_point if missing & ensure 2.5 pt threshold default
            if data and isinstance(data.get("ndx"), dict):
                if "current_point" not in data["ndx"]:
                    m = data["ndx"].get("market", {})
                    px = m.get("pct_change")
                    py = m.get("vxn", {}).get("pt_change")
                    if px is None or py is None:
                        trail = data["ndx"].get("overvix", {}).get("intraday_trail", {})
                        if trail.get("x") and trail.get("y"):
                            px = trail["x"][-1]
                            py = trail["y"][-1]
                        else:
                            px = 0.0
                            py = 0.0
                    data["ndx"]["current_point"] = {"x": round(float(px), 2), "y": round(float(py), 2)}

                ndx_mod = data["ndx"].get("model")
                if isinstance(ndx_mod, dict) and ndx_mod.get("threshold_pts") in (None, 2.0):
                    ndx_mod["threshold_pts"] = 2.5
                    ov = data["ndx"].get("overvix", {})
                    res_pts = ov.get("residual_pts", 0.0)
                    ov["is_overvixed"] = bool(res_pts >= 2.5)
                    ov["status"] = "OVER-VXN" if ov["is_overvixed"] else "NORMAL"

            # Auto-map 1D multi-timeframe keys for term_structure & tech_vol
            if data and isinstance(data.get("term_structure"), dict):
                ts = data["term_structure"]
                if "1D" not in ts and "intraday_1d" in ts:
                    ts["1D"] = ts["intraday_1d"]
            if data and isinstance(data.get("tech_vol"), dict):
                tv = data["tech_vol"]
                if "1D" not in tv and "intraday_1d" in tv:
                    tv["1D"] = tv["intraday_1d"]

                try:
                    with open(filepath, 'w', encoding='utf-8') as f_out:
                        json.dump(data, f_out, indent=2)
                except Exception:
                    pass
            return data
        except Exception as e:
            print(f"[Cache Error] Failed reading cache for {date_str}: {e}")
    return None


def save_cached_session(date_str: str, payload: Dict[str, Any]):
    """Persist session JSON to disk cache."""
    try:
        os.makedirs(CACHE_DIR, exist_ok=True)
        filepath = os.path.join(CACHE_DIR, f"{date_str}.json")
        with open(filepath, 'w', encoding='utf-8') as f:
            json.dump(payload, f, indent=2)
        print(f"[Cache Saved] Successfully cached session {date_str} to disk ({os.path.getsize(filepath)} bytes)")
    except Exception as e:
        print(f"[Cache Error] Failed saving cache for {date_str}: {e}")


def harmonize_session_payload(
    payload: Dict[str, Any],
    df_daily: pd.DataFrame,
    target_date: str,
    df_daily_ohlc: Optional[pd.DataFrame] = None,
    vrp_mode: str = "auto",
    vrp_fixed_pts: float = DEFAULT_VRP_PTS,
    blend_mode: str = "r2_weighted",
    swing_cfg: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """
    Harmonize historical session payload with official CBOE / exchange daily settlement closes
    from df_daily (e.g. VIX official settlement 35.89 instead of 15:59 intraday bar 39.53).
    Updates market metrics, current_point, overvix residual, term structure ratio, confluence, and Fair VIX.
    """
    if not payload or not isinstance(df_daily, pd.DataFrame) or df_daily.empty:
        return payload

    df_d = df_daily.copy()
    df_d.index = [str(d)[:10] for d in df_d.index]
    if target_date not in df_d.index:
        return payload

    prior_daily = df_d.loc[df_d.index < target_date]
    if prior_daily.empty:
        return payload

    prior_spx = float(prior_daily['spx'].iloc[-1])
    prior_vix = float(prior_daily['vix'].iloc[-1])
    prior_vix3m = float(prior_daily['vix3m'].iloc[-1]) if 'vix3m' in prior_daily.columns else prior_vix

    row_settle = df_d.loc[target_date]
    off_spx = float(row_settle['spx']) if 'spx' in df_d.columns and pd.notna(row_settle['spx']) else None
    off_vix = float(row_settle['vix']) if 'vix' in df_d.columns and pd.notna(row_settle['vix']) else None
    off_vix3m = float(row_settle['vix3m']) if 'vix3m' in df_d.columns and pd.notna(row_settle['vix3m']) else None

    if off_spx is not None and off_vix is not None and prior_spx > 0:
        final_spx = off_spx
        final_vix = off_vix
        final_x = round((off_spx - prior_spx) / prior_spx * 100.0, 2)
        final_y = round(off_vix - prior_vix, 2)

        model = payload.get('model', {})
        intercept = float(model.get('intercept', 0.0))
        slope = float(model.get('slope', -2.0))
        thresh = float(model.get('threshold_pts', 2.0))

        expected_vix_pt = round(intercept + slope * final_x, 2)
        residual_pts = round(final_y - expected_vix_pt, 2)
        is_overvixed = bool(residual_pts >= thresh)

        # Update market
        if 'market' in payload:
            if 'spx' in payload['market']:
                payload['market']['spx']['current'] = round(final_spx, 2)
                payload['market']['spx']['pct_change'] = final_x
            if 'vix' in payload['market']:
                payload['market']['vix']['current'] = round(final_vix, 2)
                payload['market']['vix']['pt_change'] = final_y
            if 'vix3m' in payload['market'] and off_vix3m is not None:
                payload['market']['vix3m']['current'] = round(off_vix3m, 2)
                payload['market']['vix3m']['pt_change'] = round(off_vix3m - prior_vix3m, 2)

        # Update overvix & current_point
        if 'overvix' in payload:
            payload['overvix']['expected_vix_pt'] = expected_vix_pt
            payload['overvix']['residual_pts'] = residual_pts
            payload['overvix']['is_overvixed'] = is_overvixed
            payload['overvix']['status'] = "OVERVIXED" if is_overvixed else "NORMAL"

        payload['current_point'] = {'x': final_x, 'y': final_y}

        # Update term structure ratio
        if off_vix3m is not None and off_vix3m > 0 and 'term_structure' in payload:
            final_ratio = round(off_vix / off_vix3m, 4)
            is_inverted = bool(final_ratio >= 1.0)
            is_flattening = bool(0.90 <= final_ratio < 1.0)
            payload['term_structure']['ratio'] = final_ratio
            payload['term_structure']['is_inverted'] = is_inverted
            payload['term_structure']['is_flattening'] = is_flattening
            payload['term_structure']['regime'] = "BACKWARDATION" if is_inverted else ("FLATTENING" if is_flattening else "CONTANGO")
        else:
            is_inverted = payload.get('term_structure', {}).get('is_inverted', False)

        # Calendar Artifact Shield & VIX3M Replay Confirmation
        if 'overvix' in payload:
            cal_params = fit_calendar_vix_effect(prior_daily)
            prior_date_str = str(prior_daily.index[-1])[:10]
            cal_adj = estimate_calendar_adjustment(target_date, prior_date_str, prior_vix, cal_params)
            vix3m_pt_chg = round(off_vix3m - prior_vix3m, 2) if off_vix3m is not None else None
            ov_conf = evaluate_overvix_confirmation(
                raw_residual_pts=residual_pts,
                expected_vix_pt=expected_vix_pt,
                vix_pt_change=final_y,
                calendar_adj=cal_adj,
                threshold_pts=thresh,
                vx30_metrics=None,
                vix3m_pt_change=vix3m_pt_chg,
                beta_vix3m=cal_params.get('beta_vix3m', 0.55),
                is_backwardation=is_inverted,
            )
            payload['overvix']['raw_residual_pts'] = round(residual_pts, 2)
            payload['overvix']['clean_residual_pts'] = ov_conf['clean_residual_pts']
            payload['overvix']['calendar_effect_pts'] = ov_conf['calendar_effect_pts']
            payload['overvix']['cal_mode'] = 'raw'
            payload['overvix']['calendar'] = cal_adj
            payload['overvix']['confirmation'] = ov_conf

            trail_ov = payload['overvix'].get('intraday_trail') or {}
            spot_arr = trail_ov.get('spot_raw') or []
            vol_arr = trail_ov.get('vol_raw') or []
            times_arr = trail_ov.get('times') or []
            open_spx = float(spot_arr[0]) if spot_arr and spot_arr[0] is not None else None
            open_vix = float(vol_arr[0]) if vol_arr and vol_arr[0] is not None else None
            open_time = str(times_arr[0])[-5:] if times_arr else "09:30"
            if (open_spx is None or open_vix is None) and df_daily_ohlc is not None and not df_daily_ohlc.empty and target_date in df_daily_ohlc.index:
                ohlc_row = df_daily_ohlc.loc[target_date]
                if open_spx is None and 'spx_open' in df_daily_ohlc.columns and pd.notna(ohlc_row['spx_open']):
                    open_spx = float(ohlc_row['spx_open'])
                if open_vix is None and 'vix_open' in df_daily_ohlc.columns and pd.notna(ohlc_row['vix_open']):
                    open_vix = float(ohlc_row['vix_open'])
            payload['overvix']['split'] = compute_overnight_intraday_split(
                prior_spx=prior_spx,
                prior_vix=prior_vix,
                open_spx=open_spx,
                open_vix=open_vix,
                curr_spx=final_spx,
                curr_vix=final_vix,
                slope=slope,
                intercept=intercept,
                open_time=open_time,
            )

        # Update confluence
        is_dual_alert = is_overvixed and is_inverted
        is_overvix_alert = is_overvixed and not is_inverted
        is_inversion_alert = is_inverted and not is_overvixed
        is_normal = not is_overvixed and not is_inverted

        if is_dual_alert:
            confluence_tag = "HIGH CONVICTION PANIC"
            confluence_desc = "Simultaneous Overvix Panic and Term Structure Inversion."
        elif is_overvix_alert:
            confluence_tag = "OVERVIX PANIC"
            confluence_desc = "Overvix triggered while Term Structure remained in contango."
        elif is_inversion_alert:
            confluence_tag = "TERM STRUCTURE INVERSION"
            confluence_desc = "VIX > VIX3M inversion without exceeding Spot-Vol threshold."
        else:
            confluence_tag = "EQUILIBRIUM"
            confluence_desc = "Normal Spot-Vol regression pricing and contango term structure."

        payload['confluence'] = {
            "tag": confluence_tag,
            "description": confluence_desc,
            "is_dual_alert": is_dual_alert,
            "is_overvix_alert": is_overvix_alert,
            "is_inversion_alert": is_inversion_alert,
            "is_normal": is_normal
        }

        # Intraday trail harmonization (append or replace 16:00 close bar)
        settle_time = f"{target_date} 16:00"
        if 'overvix' in payload and 'intraday_trail' in payload['overvix']:
            trail = payload['overvix']['intraday_trail']
            if ('spot_raw' not in trail or not trail['spot_raw']) and 'intraday_correlation' in payload:
                ic = payload['intraday_correlation']
                if 'spot_raw' in ic and ic['spot_raw']:
                    trail['spot_raw'] = list(ic['spot_raw'])
                if 'vol_raw' in ic and ic['vol_raw']:
                    trail['vol_raw'] = list(ic['vol_raw'])

            times = trail.get('times', [])
            x_vals = trail.get('x', [])
            y_vals = trail.get('y', [])
            spot_raw = trail.get('spot_raw', [])
            vol_raw = trail.get('vol_raw', [])
            if times and len(times) == len(x_vals) == len(y_vals):
                if times[-1] >= settle_time:
                    x_vals[-1] = final_x
                    y_vals[-1] = final_y
                else:
                    times.append(settle_time)
                    x_vals.append(final_x)
                    y_vals.append(final_y)
                if spot_raw:
                    while len(spot_raw) < len(times):
                        spot_raw.append(round(final_spx, 2))
                    spot_raw[-1] = round(final_spx, 2)
                if vol_raw:
                    while len(vol_raw) < len(times):
                        vol_raw.append(round(final_vix, 2))
                    vol_raw[-1] = round(final_vix, 2)

        if 'ndx' in payload and isinstance(payload['ndx'], dict) and 'overvix' in payload['ndx']:
            ndx_trail = payload['ndx']['overvix'].get('intraday_trail', {})
            if ('spot_raw' not in ndx_trail or not ndx_trail['spot_raw']) and 'intraday_correlation' in payload['ndx']:
                ic_ndx = payload['ndx']['intraday_correlation']
                if 'spot_raw' in ic_ndx and ic_ndx['spot_raw']:
                    ndx_trail['spot_raw'] = list(ic_ndx['spot_raw'])
                if 'vol_raw' in ic_ndx and ic_ndx['vol_raw']:
                    ndx_trail['vol_raw'] = list(ic_ndx['vol_raw'])

        # Harmonize spot_history and vol_history in overvix baseline
        if 'overvix' in payload:
            dates_sv = payload['overvix'].get('dates', [])
            if dates_sv and ('spot_history' not in payload['overvix'] or not payload['overvix']['spot_history']):
                col_s = 'spx' if 'spx' in df_d.columns else ('spx_close' if 'spx_close' in df_d.columns else None)
                col_v = 'vix' if 'vix' in df_d.columns else ('vix_close' if 'vix_close' in df_d.columns else None)
                if col_s and col_v:
                    payload['overvix']['spot_history'] = [round(float(df_d.loc[d, col_s]), 2) if d in df_d.index and pd.notna(df_d.loc[d, col_s]) else None for d in dates_sv]
                    payload['overvix']['vol_history'] = [round(float(df_d.loc[d, col_v]), 2) if d in df_d.index and pd.notna(df_d.loc[d, col_v]) else None for d in dates_sv]

        if 'ndx' in payload and isinstance(payload['ndx'], dict) and 'overvix' in payload['ndx']:
            dates_ndx = payload['ndx']['overvix'].get('dates', [])
            if dates_ndx and ('spot_history' not in payload['ndx']['overvix'] or not payload['ndx']['overvix']['spot_history']):
                col_ns = 'ndx' if 'ndx' in df_d.columns else ('ndx_close' if 'ndx_close' in df_d.columns else None)
                col_nv = 'vxn' if 'vxn' in df_d.columns else ('vxn_close' if 'vxn_close' in df_d.columns else None)
                if col_ns and col_nv:
                    payload['ndx']['overvix']['spot_history'] = [round(float(df_d.loc[d, col_ns]), 2) if d in df_d.index and pd.notna(df_d.loc[d, col_ns]) else None for d in dates_ndx]
                    payload['ndx']['overvix']['vol_history'] = [round(float(df_d.loc[d, col_nv]), 2) if d in df_d.index and pd.notna(df_d.loc[d, col_nv]) else None for d in dates_ndx]

        # Intraday correlation harmonization
        if 'intraday_correlation' in payload:
            for ds_key in ['intraday_correlation', '1D']:
                target_ds = payload['intraday_correlation'].get(ds_key) if ds_key == '1D' else payload.get('intraday_correlation')
                if target_ds and isinstance(target_ds, dict):
                    t_times = target_ds.get('times', [])
                    s_pct = target_ds.get('spx_pct', [])
                    v_pt = target_ds.get('vix_pt', [])
                    s_raw = target_ds.get('spx_raw', target_ds.get('spot_raw', []))
                    v_raw = target_ds.get('vix_raw', target_ds.get('vol_raw', []))
                    r_corr = target_ds.get('rolling_corr', [])
                    if t_times and len(t_times) == len(s_pct):
                        if t_times[-1] >= settle_time:
                            s_pct[-1] = final_x
                            v_pt[-1] = final_y
                            if s_raw and len(s_raw) == len(t_times): s_raw[-1] = round(final_spx, 2)
                            if v_raw and len(v_raw) == len(t_times): v_raw[-1] = round(final_vix, 2)
                        else:
                            t_times.append(settle_time)
                            s_pct.append(final_x)
                            v_pt.append(final_y)
                            if s_raw and len(s_raw) >= len(t_times) - 1: s_raw.append(round(final_spx, 2))
                            if v_raw and len(v_raw) >= len(t_times) - 1: v_raw.append(round(final_vix, 2))
                            if r_corr and len(r_corr) >= len(t_times) - 1: r_corr.append(r_corr[-1] if r_corr else -0.75)

        # Term structure intraday_1d harmonization
        if 'term_structure' in payload and 'intraday_1d' in payload['term_structure']:
            ts_1d = payload['term_structure']['intraday_1d']
            ts_times = ts_1d.get('times', [])
            ts_vix = ts_1d.get('vix', [])
            ts_vix3m = ts_1d.get('vix3m', [])
            ts_ratio = ts_1d.get('ratio', [])
            if ts_times and len(ts_times) == len(ts_vix):
                if ts_times[-1] >= settle_time:
                    ts_vix[-1] = round(final_vix, 2)
                    if off_vix3m is not None and len(ts_vix3m) == len(ts_times): ts_vix3m[-1] = round(off_vix3m, 2)
                    if off_vix3m is not None and len(ts_ratio) == len(ts_times): ts_ratio[-1] = round(off_vix / off_vix3m, 4)
                else:
                    ts_times.append(settle_time)
                    ts_vix.append(round(final_vix, 2))
                    if off_vix3m is not None:
                        ts_vix3m.append(round(off_vix3m, 2))
                        ts_ratio.append(round(off_vix / off_vix3m, 4))

    # Also harmonize NDX/VXN if available in df_daily
    off_ndx = float(row_settle['ndx']) if 'ndx' in df_d.columns and pd.notna(row_settle['ndx']) else None
    off_vxn = float(row_settle['vxn']) if 'vxn' in df_d.columns and pd.notna(row_settle['vxn']) else None
    has_ndx_history = ('ndx' in prior_daily.columns and 'vxn' in prior_daily.columns)

    if off_ndx is not None and off_vxn is not None and has_ndx_history and payload.get('ndx'):
        prior_ndx = float(prior_daily['ndx'].iloc[-1])
        prior_vxn = float(prior_daily['vxn'].iloc[-1])
        if prior_ndx > 0:
            final_ndx_x = round((off_ndx - prior_ndx) / prior_ndx * 100.0, 2)
            final_ndx_y = round(off_vxn - prior_vxn, 2)
            ndx_pkg = payload['ndx']
            ndx_m = ndx_pkg.get('model', {})
            ndx_int = float(ndx_m.get('intercept', 0.0))
            ndx_slp = float(ndx_m.get('slope', -2.0))
            ndx_thr = float(ndx_m.get('threshold_pts', 2.5))
            exp_vxn = round(ndx_int + ndx_slp * final_ndx_x, 2)
            res_ndx = round(final_ndx_y - exp_vxn, 2)
            is_overvxned = bool(res_ndx >= ndx_thr)

            if 'market' in ndx_pkg:
                ndx_pkg['market']['current'] = round(off_ndx, 2)
                ndx_pkg['market']['pct_change'] = final_ndx_x
                if 'vxn' in ndx_pkg['market']:
                    ndx_pkg['market']['vxn']['current'] = round(off_vxn, 2)
                    ndx_pkg['market']['vxn']['pt_change'] = final_ndx_y
            if 'overvix' in ndx_pkg:
                ndx_pkg['overvix']['expected_vol_pt'] = exp_vxn
                ndx_pkg['overvix']['residual_pts'] = res_ndx
                ndx_pkg['overvix']['is_overvixed'] = is_overvxned
                ndx_pkg['overvix']['status'] = "OVER-VXN" if is_overvxned else "NORMAL"
            ndx_pkg['current_point'] = {'x': final_ndx_x, 'y': final_ndx_y}

    # Attach point-in-time Fair VIX evaluation (strictly prior to target_date)
    win_days = int(payload.get('model', {}).get('window_days', 60) or 60)
    thresh_spx = float(payload.get('model', {}).get('threshold_pts', 2.0) or 2.0)
    fv_spx_mod = compute_fair_vix_asset_model(
        df_daily=df_d,
        df_ohlc=df_daily_ohlc,
        spot_col='spx',
        vol_col='vix',
        window_days=win_days,
        vrp_mode=vrp_mode,
        vrp_fixed_pts=vrp_fixed_pts,
        blend_mode=blend_mode,
        as_of_date=target_date,
        inclusive_as_of=False,
    )
    if fv_spx_mod:
        spx_close_pt = float(payload.get('market', {}).get('spx', {}).get('current') or 0.0)
        vix_close_pt = float(payload.get('market', {}).get('vix', {}).get('current') or 0.0)
        spx_pct_pt = float(payload.get('market', {}).get('spx', {}).get('pct_change') or 0.0)
        ov_res_pt = float(payload.get('overvix', {}).get('residual_pts') or 0.0)
        fv_spx_eval = evaluate_live_fair_vix(
            fv_spx_mod, spx_close_pt, vix_close_pt, spx_pct_pt, ov_res_pt, threshold_pts=thresh_spx
        )
        payload['fair_vix'] = {
            **fv_spx_eval,
            "scatter_60d": fv_spx_mod.get("scatter_60d", {}),
            "curve": fv_spx_mod.get("curve", {}),
            "daily_params": fv_spx_mod.get("daily_params", {}),
            "config": {"vrp_mode": vrp_mode, "vrp_fixed_pts": vrp_fixed_pts, "blend_mode": blend_mode},
        }

    if 'ndx' in payload and isinstance(payload['ndx'], dict):
        ndx_pkg = payload['ndx']
        thresh_ndx = float(ndx_pkg.get('model', {}).get('threshold_pts', 2.5) or 2.5)
        fv_ndx_mod = compute_fair_vix_asset_model(
            df_daily=df_d,
            df_ohlc=df_daily_ohlc,
            spot_col='ndx',
            vol_col='vxn',
            window_days=win_days,
            vrp_mode=vrp_mode,
            vrp_fixed_pts=vrp_fixed_pts,
            blend_mode=blend_mode,
            as_of_date=target_date,
            inclusive_as_of=False,
        )
        if fv_ndx_mod:
            ndx_close_pt = float(ndx_pkg.get('market', {}).get('current') or 0.0)
            vxn_close_pt = float(ndx_pkg.get('market', {}).get('vxn', {}).get('current') or 0.0)
            ndx_pct_pt = float(ndx_pkg.get('market', {}).get('pct_change') or 0.0)
            ndx_ov_res = float(ndx_pkg.get('overvix', {}).get('residual_pts') or 0.0)
            fv_ndx_eval = evaluate_live_fair_vix(
                fv_ndx_mod, ndx_close_pt, vxn_close_pt, ndx_pct_pt, ndx_ov_res, threshold_pts=thresh_ndx
            )
            ndx_pkg['fair_vix'] = {
                **fv_ndx_eval,
                "scatter_60d": fv_ndx_mod.get("scatter_60d", {}),
                "curve": fv_ndx_mod.get("curve", {}),
                "daily_params": fv_ndx_mod.get("daily_params", {}),
                "config": {"vrp_mode": vrp_mode, "vrp_fixed_pts": vrp_fixed_pts, "blend_mode": blend_mode},
            }

    sd_kwargs = dict(swing_cfg or {})
    spx_close_sd = float(payload.get('market', {}).get('spx', {}).get('current') or 0.0)
    vix_close_sd = float(payload.get('market', {}).get('vix', {}).get('current') or 0.0)
    spx_sd_ctx = {
        "overvix_resid": round(float(payload.get('overvix', {}).get('residual_pts') or 0.0), 2),
        "fair_vix_gap": (payload.get('fair_vix') or {}).get('gap_pts'),
        "ts_ratio": (payload.get('term_structure') or {}).get('ratio'),
    }
    spx_sd = evaluate_live_swing_divergence(
        df_d,
        live_spot=spx_close_sd,
        live_vol=vix_close_sd,
        session_date=target_date,
        is_historical=True,
        spot_col="spx",
        vol_col="vix",
        asset_label="SPX",
        vol_label="VIX",
        confluence_ctx=spx_sd_ctx,
        **sd_kwargs,
    )
    spx_sd["historical"] = scan_historical_swing_divergences(
        df_d, spot_col="spx", vol_col="vix", max_date=target_date, **sd_kwargs
    )
    payload['swing_divergence'] = spx_sd

    if 'ndx' in payload and isinstance(payload['ndx'], dict):
        ndx_pkg = payload['ndx']
        ndx_close_sd = float(ndx_pkg.get('market', {}).get('current') or 0.0)
        vxn_close_sd = float(ndx_pkg.get('market', {}).get('vxn', {}).get('current') or 0.0)
        ndx_sd_ctx = {
            "overvix_resid": round(float(ndx_pkg.get('overvix', {}).get('residual_pts') or 0.0), 2),
            "fair_vix_gap": (ndx_pkg.get('fair_vix') or {}).get('gap_pts'),
            "ts_ratio": (payload.get('term_structure') or {}).get('ratio'),
        }
        ndx_sd = evaluate_live_swing_divergence(
            df_d,
            live_spot=ndx_close_sd,
            live_vol=vxn_close_sd,
            session_date=target_date,
            is_historical=True,
            spot_col="ndx",
            vol_col="vxn",
            asset_label="NDX",
            vol_label="VXN",
            confluence_ctx=ndx_sd_ctx,
            **sd_kwargs,
        )
        ndx_sd["historical"] = scan_historical_swing_divergences(
            df_d, spot_col="ndx", vol_col="vxn", max_date=target_date, **sd_kwargs
        )
        ndx_pkg['swing_divergence'] = ndx_sd

    mkt_spx = payload.get('market', {}).get('spx', {})
    mkt_vix = payload.get('market', {}).get('vix', {})
    mkt_v9 = payload.get('market', {}).get('vix9d', {})
    mkt_v3m = payload.get('market', {}).get('vix3m', {})
    mkt_vvix = payload.get('market', {}).get('vvix', {})
    hist_vix9d_block = payload.get('vix9d') or {}
    hist_vvix_block = payload.get('vvix') or {}
    hist_vp = evaluate_vol_playbook(
        {
            "session_date": target_date,
            "is_historical": True,
            "spx_pct": mkt_spx.get("pct_change"),
            "vix": mkt_vix.get("current"),
            "vix_pt": mkt_vix.get("pt_change"),
            "vix9d": hist_vix9d_block.get("current") or mkt_v9.get("current"),
            "vix3m": mkt_v3m.get("current"),
            "ratio_9d_30d": hist_vix9d_block.get("ratio_9d_30d"),
            "ratio_30d_90d": (payload.get("term_structure") or {}).get("ratio"),
            "intraday_high_ratio_9d_30d": hist_vix9d_block.get("intraday_high_ratio"),
            "vvix": hist_vvix_block.get("current") or mkt_vvix.get("current"),
            "vvix_pt": hist_vvix_block.get("pt_change") or mkt_vvix.get("pt_change"),
            "vvix_divergence": hist_vvix_block.get("divergence"),
            "fair_vix": payload.get("fair_vix") or {},
            "overvix": payload.get("overvix") or {},
            "cor1m": payload.get("cor1m") or {},
            "swing_divergence": spx_sd,
            "risk_reversal": payload.get("risk_reversal") or {},
            "rr_4m": payload.get("rr_4m") or {},
            "vix_futures": payload.get("vix_futures") or {},
        },
        rotation_metrics=None,
    )
    payload['vol_playbook'] = hist_vp
    if isinstance(payload.get('term_structure'), dict):
        payload['term_structure']['forward_vol'] = hist_vp.get('forward_vol', {})

    return payload


def to_eastern_dt_list(idx) -> List[str]:
    """Convert pandas DatetimeIndex cleanly to US/Eastern formatted strings (YYYY-MM-DD HH:MM)."""
    if idx is None or len(idx) == 0:
        return []
    try:
        if hasattr(idx, 'tz') and idx.tz is not None:
            idx_et = idx.tz_convert('US/Eastern')
        else:
            idx_et = idx
        return [t.strftime('%Y-%m-%d %H:%M') for t in idx_et]
    except Exception:
        return [str(t)[:16] for t in idx]


async def fetch_and_build_historical_session(
    ib: IB,
    spx_contract: Contract,
    vix_contract: Contract,
    vix3m_contract: Contract,
    df_daily: pd.DataFrame,
    target_date: str,
    threshold_pts: float = 2.0,
    window_days: int = 60,
    ndx_contract: Optional[Contract] = None,
    vxn_contract: Optional[Contract] = None,
    ndx_threshold_pts: float = 2.5,
    df_daily_ohlc: Optional[pd.DataFrame] = None,
    vrp_mode: str = "auto",
    vrp_fixed_pts: float = DEFAULT_VRP_PTS,
    blend_mode: str = "r2_weighted",
    swing_cfg: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """
    Fetch and assemble full historical session payload for target_date (YYYY-MM-DD):
    1. Returns disk cache if already stored with complete multi-asset coverage.
    2. Uses df_daily to slice the 60-day baseline strictly preceding target_date (SPX & NDX).
    3. Requests 1-day 1-minute historical bars for SPX, VIX, VIX3M, and optionally NDX, VXN from IBKR.
    4. Computes Spot-Vol trails, Term Structure 1D, Tech Vol Spread, and Dynamic Correlation 1D.
    5. Saves to disk cache and returns.
    """
    # 1. Check cache first (must have 'ndx' if ndx_contract is requested)
    cached = load_cached_session(target_date)
    if cached is not None:
        if ndx_contract is None or ("ndx" in cached and "tech_vol" in cached):
            print(f"[Session History] Returning cached data for {target_date} (0ms)")
            cached = harmonize_session_payload(
                cached, df_daily, target_date,
                df_daily_ohlc=df_daily_ohlc, vrp_mode=vrp_mode,
                vrp_fixed_pts=vrp_fixed_pts, blend_mode=blend_mode,
                swing_cfg=swing_cfg,
            )
            save_cached_session(target_date, cached)
            return cached

    async with session_fetch_lock:
        # Re-check cache in case another coroutine just finished fetching it
        cached = load_cached_session(target_date)
        if cached is not None:
            if ndx_contract is None or ("ndx" in cached and "tech_vol" in cached):
                cached = harmonize_session_payload(
                    cached, df_daily, target_date,
                    df_daily_ohlc=df_daily_ohlc, vrp_mode=vrp_mode,
                    vrp_fixed_pts=vrp_fixed_pts, blend_mode=blend_mode,
                    swing_cfg=swing_cfg,
                )
                save_cached_session(target_date, cached)
                return cached

        print(f"[Session History] Building session data for {target_date} from IBKR (SPX, VIX, VIX3M, NDX, VXN)...")

        if not ib or not ib.isConnected():
            raise RuntimeError("IBKR is not connected. Cannot fetch historical session.")

        if df_daily.empty:
            raise RuntimeError("Daily historical dataset is empty. Cannot compute prior baseline.")

        # Ensure df_daily index is formatted as YYYY-MM-DD strings
        df_d = df_daily.copy()
        df_d.index = [str(d)[:10] for d in df_d.index]

        # Prior trading days
        prior_daily = df_d.loc[df_d.index < target_date]
        if prior_daily.empty:
            raise ValueError(f"No prior trading days found before {target_date} in 1-year history.")

        # Prior close reference values (SPX / VIX / VIX3M)
        prior_spx = float(prior_daily['spx'].iloc[-1])
        prior_vix = float(prior_daily['vix'].iloc[-1])
        prior_vix3m = float(prior_daily['vix3m'].iloc[-1]) if 'vix3m' in prior_daily.columns else prior_vix
        prior_ratio = prior_vix / prior_vix3m if prior_vix3m > 0 else 1.0

        # Prior close reference values (NDX / VXN)
        has_ndx_history = ('ndx' in prior_daily.columns and 'vxn' in prior_daily.columns)
        prior_ndx = float(prior_daily['ndx'].iloc[-1]) if has_ndx_history else 0.0
        prior_vxn = float(prior_daily['vxn'].iloc[-1]) if has_ndx_history else 0.0
        prior_tech_spread = prior_vxn - prior_vix if has_ndx_history else 0.0
        prior_tech_ratio = prior_vxn / prior_vix if (has_ndx_history and prior_vix > 0) else 1.0

        # 60-day baseline prior to target_date (SPX / VIX) - fetch window_days + 1 closes so diff has window_days returns
        baseline_slice = prior_daily.iloc[-(window_days + 1):].copy()
        baseline_slice['spx_pct'] = baseline_slice['spx'].pct_change() * 100.0
        baseline_slice['vix_pt'] = baseline_slice['vix'].diff()
        baseline_clean = baseline_slice.dropna(subset=['spx_pct', 'vix_pt'])

        x_hist = [round(float(v), 2) for v in baseline_clean['spx_pct'].tolist()]
        y_hist = [round(float(v), 2) for v in baseline_clean['vix_pt'].tolist()]
        dates_sv = [str(d)[:10] for d in baseline_clean.index]
        spx_hist = [round(float(v), 2) for v in baseline_clean['spx'].tolist()]
        vix_hist = [round(float(v), 2) for v in baseline_clean['vix'].tolist()]

        # OLS Regression for SPX / VIX baseline
        x_arr = np.array(x_hist)
        y_arr = np.array(y_hist)
        slope, intercept, r_value, _, _ = stats.linregress(x_arr, y_arr)
        r_squared = float(r_value ** 2)
        slope = float(slope)
        intercept = float(intercept)
        vol_slope = float(1.0 / slope) if slope != 0 else 0.0

        # 60-day baseline prior to target_date (NDX / VXN)
        if has_ndx_history:
            baseline_slice['ndx_pct'] = baseline_slice['ndx'].pct_change() * 100.0
            baseline_slice['vxn_pt'] = baseline_slice['vxn'].diff()
            baseline_ndx_clean = baseline_slice.dropna(subset=['ndx_pct', 'vxn_pt'])
            x_ndx_hist = [round(float(v), 2) for v in baseline_ndx_clean['ndx_pct'].tolist()]
            y_ndx_hist = [round(float(v), 2) for v in baseline_ndx_clean['vxn_pt'].tolist()]
            dates_ndx_sv = [str(d)[:10] for d in baseline_ndx_clean.index]
            ndx_hist = [round(float(v), 2) for v in baseline_ndx_clean['ndx'].tolist()]
            vxn_hist = [round(float(v), 2) for v in baseline_ndx_clean['vxn'].tolist()]

            x_ndx_arr = np.array(x_ndx_hist)
            y_ndx_arr = np.array(y_ndx_hist)
            ndx_slope, ndx_intercept, ndx_r_val, _, _ = stats.linregress(x_ndx_arr, y_ndx_arr)
            ndx_r_squared = float(ndx_r_val ** 2)
            ndx_slope = float(ndx_slope)
            ndx_intercept = float(ndx_intercept)
            ndx_vol_slope = float(1.0 / ndx_slope) if ndx_slope != 0 else 0.0
        else:
            x_ndx_hist, y_ndx_hist, dates_ndx_sv = [], [], []
            ndx_hist, vxn_hist = [], []
            ndx_slope, ndx_intercept, ndx_r_squared, ndx_vol_slope = 0.0, 0.0, 0.0, 0.0

        # Format IBKR endDateTime (End of day UTC/ET notation)
        date_clean = target_date.replace('-', '')
        end_dt_str = f"{date_clean} 23:00:00"

        # Request 1-min bars for SPX, VIX, and VIX3M
        print(f"[IBKR Request] Fetching 1-min intraday bars for {target_date} (SPX, VIX, VIX3M)...")
        b1_spx = await ib.reqHistoricalDataAsync(
            spx_contract, endDateTime=end_dt_str, durationStr='1 D',
            barSizeSetting='1 min', whatToShow='TRADES', useRTH=True, formatDate=1
        )
        b1_vix = await ib.reqHistoricalDataAsync(
            vix_contract, endDateTime=end_dt_str, durationStr='1 D',
            barSizeSetting='1 min', whatToShow='TRADES', useRTH=True, formatDate=1
        )
        b1_vix3m = await ib.reqHistoricalDataAsync(
            vix3m_contract, endDateTime=end_dt_str, durationStr='1 D',
            barSizeSetting='1 min', whatToShow='TRADES', useRTH=True, formatDate=1
        )

        # Request 1-min bars for NDX & VXN if requested
        b1_ndx, b1_vxn = None, None
        if ndx_contract and vxn_contract:
            print(f"[IBKR Request] Fetching 1-min intraday bars for {target_date} (NDX, VXN)...")
            b1_ndx = await ib.reqHistoricalDataAsync(
                ndx_contract, endDateTime=end_dt_str, durationStr='1 D',
                barSizeSetting='1 min', whatToShow='TRADES', useRTH=True, formatDate=1
            )
            b1_vxn = await ib.reqHistoricalDataAsync(
                vxn_contract, endDateTime=end_dt_str, durationStr='1 D',
                barSizeSetting='1 min', whatToShow='TRADES', useRTH=True, formatDate=1
            )

        df_s1 = util.df(b1_spx).set_index('date')['close'].rename('spx') if b1_spx else pd.Series(dtype=float)
        df_v1 = util.df(b1_vix).set_index('date')['close'].rename('vix') if b1_vix else pd.Series(dtype=float)
        df_v3 = util.df(b1_vix3m).set_index('date')['close'].rename('vix3m') if b1_vix3m else pd.Series(dtype=float)
        df_n1 = util.df(b1_ndx).set_index('date')['close'].rename('ndx') if b1_ndx else pd.Series(dtype=float)
        df_vx1 = util.df(b1_vxn).set_index('date')['close'].rename('vxn') if b1_vxn else pd.Series(dtype=float)

        if df_s1.empty or df_v1.empty:
            raise ValueError(f"No intraday bars returned for {target_date}. The market may have been closed.")

        # Merge Intraday Datasets
        merge_cols = [df_s1, df_v1, df_v3]
        if not df_n1.empty and not df_vx1.empty:
            merge_cols.extend([df_n1, df_vx1])
        df_sess = pd.concat(merge_cols, axis=1).dropna()
        if df_sess.empty:
            raise ValueError(f"Failed aligning intraday bars for {target_date}.")

        # Intraday Calculations (SPX / VIX)
        times_formatted = to_eastern_dt_list(df_sess.index)
        df_sess['spx_pct'] = (df_sess['spx'] - prior_spx) / prior_spx * 100.0
        df_sess['vix_pt'] = df_sess['vix'] - prior_vix
        df_sess['ratio'] = df_sess['vix'] / df_sess['vix3m']
        
        # Rolling 30-minute Pearson correlation (SPX / VIX)
        df_sess['spx_ret'] = df_sess['spx'].pct_change()
        df_sess['vix_diff'] = df_sess['vix'].diff()
        df_sess['rolling_corr'] = df_sess['spx_ret'].rolling(30, min_periods=10).corr(df_sess['vix_diff']).fillna(-0.70)

        # Closing values of SPX session
        final_spx = float(df_sess['spx'].iloc[-1])
        final_vix = float(df_sess['vix'].iloc[-1])
        final_vix3m = float(df_sess['vix3m'].iloc[-1])
        final_x = float(df_sess['spx_pct'].iloc[-1])
        final_y = float(df_sess['vix_pt'].iloc[-1])
        final_ratio = float(df_sess['ratio'].iloc[-1])
        final_corr = float(df_sess['rolling_corr'].iloc[-1])

        # Overvix residual (SPX)
        expected_vix_pt = intercept + slope * final_x
        residual_pts = final_y - expected_vix_pt
        is_overvixed = bool(residual_pts >= threshold_pts)

        # Term structure stats
        open_ratio = float(df_sess['ratio'].iloc[0])
        high_ratio = float(df_sess['ratio'].max())
        low_ratio = float(df_sess['ratio'].min())
        ratio_change_pts = final_ratio - prior_ratio
        ratio_change_pct = (ratio_change_pts / prior_ratio) * 100.0 if prior_ratio > 0 else 0.0
        is_inverted = bool(final_ratio >= 1.00)
        is_flattening = bool(0.90 <= final_ratio < 1.00)
        ts_regime = "BACKWARDATION" if is_inverted else ("FLATTENING" if is_flattening else "CONTANGO")

        # Correlation Badge & Status
        if final_corr >= 0.0:
            corr_status = "DECOUPLED (POSITIVE)"
            corr_badge = "DECOUPLED"
            corr_desc = "Spot and Volatility moved in the same direction."
        elif final_corr >= -0.40:
            corr_status = "WEAK INVERSE"
            corr_badge = "WEAK INVERSE"
            corr_desc = "Correlation weakened below normal inverse threshold."
        else:
            corr_status = "NORMAL INVERSE"
            corr_badge = "NORMAL INVERSE"
            corr_desc = "Classic healthy inverse spot-vol correlation."

        # Master Confluence Signal (SPX)
        is_dual_alert = is_overvixed and is_inverted
        is_overvix_alert = is_overvixed and not is_inverted
        is_inversion_alert = is_inverted and not is_overvixed
        is_normal = not is_overvixed and not is_inverted

        if is_dual_alert:
            confluence_tag = "HIGH CONVICTION PANIC"
            confluence_desc = "Simultaneous Overvix Panic and Term Structure Inversion."
        elif is_overvix_alert:
            confluence_tag = "OVERVIX PANIC"
            confluence_desc = "Overvix triggered while Term Structure remained in contango."
        elif is_inversion_alert:
            confluence_tag = "TERM STRUCTURE INVERSION"
            confluence_desc = "VIX > VIX3M inversion without exceeding Spot-Vol threshold."
        else:
            confluence_tag = "EQUILIBRIUM"
            confluence_desc = "Normal Spot-Vol regression pricing and contango term structure."

        # NDX / VXN calculations if available
        has_ndx_intraday = ('ndx' in df_sess.columns and 'vxn' in df_sess.columns and prior_ndx > 0)
        if has_ndx_intraday:
            df_sess['ndx_pct'] = (df_sess['ndx'] - prior_ndx) / prior_ndx * 100.0
            df_sess['vxn_pt'] = df_sess['vxn'] - prior_vxn
            df_sess['tech_spread'] = df_sess['vxn'] - df_sess['vix']
            df_sess['tech_ratio'] = df_sess['vxn'] / df_sess['vix']
            df_sess['ndx_ret'] = df_sess['ndx'].pct_change()
            df_sess['vxn_diff'] = df_sess['vxn'].diff()
            df_sess['ndx_rolling_corr'] = df_sess['ndx_ret'].rolling(30, min_periods=10).corr(df_sess['vxn_diff']).fillna(-0.70)

            final_ndx = float(df_sess['ndx'].iloc[-1])
            final_vxn = float(df_sess['vxn'].iloc[-1])
            final_ndx_x = float(df_sess['ndx_pct'].iloc[-1])
            final_ndx_y = float(df_sess['vxn_pt'].iloc[-1])
            final_ndx_corr = float(df_sess['ndx_rolling_corr'].iloc[-1])
            final_tech_spread = float(df_sess['tech_spread'].iloc[-1])
            final_tech_ratio = float(df_sess['tech_ratio'].iloc[-1])

            expected_vxn_pt = ndx_intercept + ndx_slope * final_ndx_x
            residual_ndx_pts = final_ndx_y - expected_vxn_pt
            is_overvxned = bool(residual_ndx_pts >= ndx_threshold_pts)

            ndx_package = {
                "market": {
                    "current": round(final_ndx, 2),
                    "pct_change": round(final_ndx_x, 2),
                    "source": "HISTORICAL CLOSE",
                    "vxn": {
                        "current": round(final_vxn, 2),
                        "pt_change": round(final_ndx_y, 2),
                        "source": "HISTORICAL CLOSE"
                    }
                },
                "model": {
                    "r_squared": round(ndx_r_squared, 4),
                    "slope": round(ndx_slope, 4),
                    "vol_slope": round(ndx_vol_slope, 4),
                    "intercept": round(ndx_intercept, 4),
                    "window_days": window_days,
                    "threshold_pts": round(ndx_threshold_pts, 2)
                },
                "overvix": {
                    "expected_vol_pt": round(expected_vxn_pt, 2),
                    "residual_pts": round(residual_ndx_pts, 2),
                    "is_overvixed": is_overvxned,
                    "status": "OVER-VXN" if is_overvxned else "NORMAL",
                    "x_history": x_ndx_hist,
                    "y_history": y_ndx_hist,
                    "dates": dates_ndx_sv,
                    "spot_history": ndx_hist,
                    "vol_history": vxn_hist,
                    "intraday_trail": {
                        "x": [round(float(v), 2) for v in df_sess['ndx_pct'].tolist()],
                        "y": [round(float(v), 2) for v in df_sess['vxn_pt'].tolist()],
                        "times": times_formatted,
                        "spot_raw": [round(float(v), 2) for v in df_sess['ndx'].tolist()],
                        "vol_raw": [round(float(v), 2) for v in df_sess['vxn'].tolist()]
                    }
                },
                "correlation": {
                    "rolling_corr": round(final_ndx_corr, 3),
                    "status": "NORMAL INVERSE" if final_ndx_corr < -0.40 else ("WEAK" if final_ndx_corr < 0 else "DECOUPLED"),
                    "badge": "HEALTHY" if final_ndx_corr < -0.40 else ("CAUTION" if final_ndx_corr < 0 else "DECOUPLED")
                },
                "intraday_correlation": {
                    "times": times_formatted,
                    "spx_pct": [round(float(v), 2) for v in df_sess['ndx_pct'].tolist()],
                    "vix_pt": [round(float(v), 2) for v in df_sess['vxn_pt'].tolist()],
                    "ndx_pct": [round(float(v), 2) for v in df_sess['ndx_pct'].tolist()],
                    "vxn_pt": [round(float(v), 2) for v in df_sess['vxn_pt'].tolist()],
                    "spot_raw": [round(float(v), 2) for v in df_sess['ndx'].tolist()],
                    "vol_raw": [round(float(v), 2) for v in df_sess['vxn'].tolist()],
                    "ndx_raw": [round(float(v), 2) for v in df_sess['ndx'].tolist()],
                    "vxn_raw": [round(float(v), 2) for v in df_sess['vxn'].tolist()],
                    "rolling_corr": [round(float(v), 3) for v in df_sess['ndx_rolling_corr'].tolist()],
                    "current_corr": round(final_ndx_corr, 3),
                    "1D": {
                        "times": times_formatted,
                        "spx_pct": [round(float(v), 2) for v in df_sess['ndx_pct'].tolist()],
                        "vix_pt": [round(float(v), 2) for v in df_sess['vxn_pt'].tolist()],
                        "ndx_pct": [round(float(v), 2) for v in df_sess['ndx_pct'].tolist()],
                        "vxn_pt": [round(float(v), 2) for v in df_sess['vxn_pt'].tolist()],
                        "spot_raw": [round(float(v), 2) for v in df_sess['ndx'].tolist()],
                        "vol_raw": [round(float(v), 2) for v in df_sess['vxn'].tolist()],
                        "ndx_raw": [round(float(v), 2) for v in df_sess['ndx'].tolist()],
                        "vxn_raw": [round(float(v), 2) for v in df_sess['vxn'].tolist()],
                        "rolling_corr": [round(float(v), 3) for v in df_sess['ndx_rolling_corr'].tolist()]
                    }
                },
                "current_point": {
                    "x": round(final_ndx_x, 2),
                    "y": round(final_ndx_y, 2)
                }
            }

            tech_vol_package = {
                "spread": round(final_tech_spread, 2),
                "ratio": round(final_tech_ratio, 4),
                "prior_spread": round(prior_tech_spread, 2),
                "prior_ratio": round(prior_tech_ratio, 4),
                "intraday": {
                    "low": round(float(df_sess['tech_spread'].min()), 2),
                    "high": round(float(df_sess['tech_spread'].max()), 2),
                    "open": round(float(df_sess['tech_spread'].iloc[0]), 2),
                    "ratio_low": round(float(df_sess['tech_ratio'].min()), 4),
                    "ratio_high": round(float(df_sess['tech_ratio'].max()), 4)
                },
                "intraday_1d": {
                    "times": times_formatted,
                    "spread": [round(float(v), 2) for v in df_sess['tech_spread'].tolist()],
                    "ratio": [round(float(v), 4) for v in df_sess['tech_ratio'].tolist()],
                    "vxn": [round(float(v), 2) for v in df_sess['vxn'].tolist()],
                    "vix": [round(float(v), 2) for v in df_sess['vix'].tolist()]
                }
            }
        else:
            ndx_package = None
            tech_vol_package = None

        payload: Dict[str, Any] = {
            "is_historical": True,
            "session_date": target_date,
            "session_bars": len(df_sess),
            "market": {
                "spx": {
                    "current": round(final_spx, 2),
                    "pct_change": round(final_x, 2),
                    "source": "HISTORICAL CLOSE"
                },
                "vix": {
                    "current": round(final_vix, 2),
                    "pt_change": round(final_y, 2),
                    "source": "HISTORICAL CLOSE"
                },
                "vix3m": {
                    "current": round(final_vix3m, 2),
                    "pt_change": round(final_vix3m - prior_vix3m, 2),
                    "source": "HISTORICAL CLOSE"
                }
            },
            "model": {
                "r_squared": round(r_squared, 4),
                "slope": round(slope, 4),
                "vol_slope": round(vol_slope, 4),
                "intercept": round(intercept, 4),
                "window_days": window_days,
                "threshold_pts": round(threshold_pts, 2)
            },
            "overvix": {
                "expected_vix_pt": round(expected_vix_pt, 2),
                "residual_pts": round(residual_pts, 2),
                "is_overvixed": is_overvixed,
                "status": "OVERVIXED" if is_overvixed else "NORMAL",
                "x_history": x_hist,
                "y_history": y_hist,
                "dates": dates_sv,
                "spot_history": spx_hist,
                "vol_history": vix_hist,
                "intraday_trail": {
                    "x": [round(float(v), 2) for v in df_sess['spx_pct'].tolist()],
                    "y": [round(float(v), 2) for v in df_sess['vix_pt'].tolist()],
                    "times": times_formatted,
                    "spot_raw": [round(float(v), 2) for v in df_sess['spx'].tolist()],
                    "vol_raw": [round(float(v), 2) for v in df_sess['vix'].tolist()]
                }
            },
            "term_structure": {
                "ratio": round(final_ratio, 4),
                "is_inverted": is_inverted,
                "is_flattening": is_flattening,
                "regime": ts_regime,
                "intraday": {
                    "high": round(high_ratio, 4),
                    "low": round(low_ratio, 4),
                    "open": round(open_ratio, 4),
                    "change_pts": round(ratio_change_pts, 4),
                    "change_pct": round(ratio_change_pct, 2),
                    "latest_time": times_formatted[-1][-5:] if times_formatted else "16:00"
                },
                "intraday_1d": {
                    "times": times_formatted,
                    "vix": [round(float(v), 2) for v in df_sess['vix'].tolist()],
                    "vix3m": [round(float(v), 2) for v in df_sess['vix3m'].tolist()],
                    "ratio": [round(float(v), 4) for v in df_sess['ratio'].tolist()]
                }
            },
            "correlation": {
                "rolling_corr": round(final_corr, 3),
                "status": corr_status,
                "badge": corr_badge,
                "desc": corr_desc
            },
            "confluence": {
                "tag": confluence_tag,
                "description": confluence_desc,
                "is_dual_alert": is_dual_alert,
                "is_overvix_alert": is_overvix_alert,
                "is_inversion_alert": is_inversion_alert,
                "is_normal": is_normal
            },
            "current_point": {
                "x": round(final_x, 2),
                "y": round(final_y, 2)
            },
            "intraday_correlation": {
                "times": times_formatted,
                "spx_pct": [round(float(v), 2) for v in df_sess['spx_pct'].tolist()],
                "vix_pt": [round(float(v), 2) for v in df_sess['vix_pt'].tolist()],
                "spot_raw": [round(float(v), 2) for v in df_sess['spx'].tolist()],
                "vol_raw": [round(float(v), 2) for v in df_sess['vix'].tolist()],
                "spx_raw": [round(float(v), 2) for v in df_sess['spx'].tolist()],
                "vix_raw": [round(float(v), 2) for v in df_sess['vix'].tolist()],
                "rolling_corr": [round(float(v), 3) for v in df_sess['rolling_corr'].tolist()],
                "current_corr": round(final_corr, 3),
                "1D": {
                    "times": times_formatted,
                    "spx_pct": [round(float(v), 2) for v in df_sess['spx_pct'].tolist()],
                    "vix_pt": [round(float(v), 2) for v in df_sess['vix_pt'].tolist()],
                    "spot_raw": [round(float(v), 2) for v in df_sess['spx'].tolist()],
                    "vol_raw": [round(float(v), 2) for v in df_sess['vix'].tolist()],
                    "spx_raw": [round(float(v), 2) for v in df_sess['spx'].tolist()],
                    "vix_raw": [round(float(v), 2) for v in df_sess['vix'].tolist()],
                    "rolling_corr": [round(float(v), 3) for v in df_sess['rolling_corr'].tolist()]
                },
                "metrics": {
                    "1D": round(final_corr, 3)
                }
            },
            "ndx": ndx_package,
            "tech_vol": tech_vol_package
        }

        # Harmonize with official daily settlement close if present in df_daily
        payload = harmonize_session_payload(
            payload, df_daily, target_date,
            df_daily_ohlc=df_daily_ohlc, vrp_mode=vrp_mode,
            vrp_fixed_pts=vrp_fixed_pts, blend_mode=blend_mode,
            swing_cfg=swing_cfg,
        )

        # Save to disk cache
        save_cached_session(target_date, payload)
        return payload
