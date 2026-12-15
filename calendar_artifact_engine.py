"""
calendar_artifact_engine.py
Pure quantitative engine for Spot VIX Calendar-Drift Elimination & VIX Futures Confirmation:
  1. NYSE / Cboe Trading Calendar & 30-Calendar-Day Variance-Time Counter
  2. Empirical Ridge-Regularized Calendar Drift Estimator (Monday roll / Friday bleed / Holidays)
  3. Constant-Maturity 30-Day VIX Future (VX30) Price & Same-Weight Daily Change Calculator
  4. Uniform Futures-Implied Residual Confirmation (VX30 primary, VIX3M fallback for replay)
"""

from datetime import date, datetime, timedelta
from functools import lru_cache
import math
from typing import Any, Dict, List, Optional, Set, Union
import numpy as np
import pandas as pd


# Unified Variance-Weighted Time Clock constants (shared with term_structure_engine.py)
W_RTH = 0.70
W_ON = 0.30
W_OFF = 0.08
W_HALF = W_ON + 0.50 * W_RTH  # 0.65 (Overnight + half RTH to 13:00 ET close)
EFF_DAYS_PER_YEAR = 252.0 + 113.25 * W_OFF  # ~261.06 eff. days/yr

WEEKEND_WEIGHT_REF = W_OFF
HALF_DAY_WEIGHT_REF = W_HALF
DEFAULT_LAMBDA_EMPIRICAL = 0.55  # Scaled to W_OFF=0.08 basis (equivalent physical prior to 0.85 at w=0.30)
DEFAULT_BETA_VIX3M = 0.55


def _easter_sunday(year: int) -> date:
    """Anonymous Gregorian algorithm (Meeus/Jones/Butcher) for Easter Sunday."""
    a = year % 19
    b = year // 100
    c = year % 100
    d = b // 4
    e = b % 4
    f = (b + 8) // 25
    g = (b - f + 1) // 3
    h = (19 * a + b - d - g + 15) % 30
    i = c // 4
    k = c % 4
    l = (32 + 2 * e + 2 * i - h - k) % 7
    m = (a + 11 * h + 22 * l) // 451
    month = (h + l - 7 * m + 114) // 31
    day = ((h + l - 7 * m + 114) % 31) + 1
    return date(year, month, day)


def _observed_holiday(d: date) -> date:
    """Shift weekend fixed-date holiday to Friday (if Sat) or Monday (if Sun)."""
    wd = d.weekday()
    if wd == 5:  # Saturday -> Friday
        return d - timedelta(days=1)
    if wd == 6:  # Sunday -> Monday
        return d + timedelta(days=1)
    return d


def _nth_weekday(year: int, month: int, weekday: int, n: int) -> date:
    """Return the n-th (1-indexed) occurrence of weekday (0=Mon..6=Sun) in year/month."""
    first = date(year, month, 1)
    offset = (weekday - first.weekday()) % 7
    return first + timedelta(days=offset + 7 * (n - 1))


def _last_weekday(year: int, month: int, weekday: int) -> date:
    """Return the last occurrence of weekday (0=Mon..6=Sun) in year/month."""
    if month == 12:
        next_first = date(year + 1, 1, 1)
    else:
        next_first = date(year, month + 1, 1)
    last_day = next_first - timedelta(days=1)
    offset = (last_day.weekday() - weekday) % 7
    return last_day - timedelta(days=offset)


@lru_cache(maxsize=64)
def us_nyse_holidays(year: int) -> Set[date]:
    """Return all NYSE / Cboe full-day market closure holidays for a calendar year."""
    holidays: Set[date] = set()

    # New Year's Day (and Dec 31 if Jan 1 of year+1 falls on Saturday)
    nyd = _observed_holiday(date(year, 1, 1))
    if nyd.year == year:
        holidays.add(nyd)
    next_nyd = _observed_holiday(date(year + 1, 1, 1))
    if next_nyd.year == year:
        holidays.add(next_nyd)

    # Martin Luther King Jr. Day (3rd Monday in January, NYSE closed starting 1998)
    if year >= 1998:
        holidays.add(_nth_weekday(year, 1, 0, 3))

    # Presidents' Day (3rd Monday in February)
    holidays.add(_nth_weekday(year, 2, 0, 3))

    # Good Friday (Friday before Easter Sunday)
    holidays.add(_easter_sunday(year) - timedelta(days=2))

    # Memorial Day (Last Monday in May)
    holidays.add(_last_weekday(year, 5, 0))

    # Juneteenth National Independence Day (observed June 19, NYSE started 2022)
    if year >= 2022:
        holidays.add(_observed_holiday(date(year, 6, 19)))

    # Independence Day (observed July 4)
    holidays.add(_observed_holiday(date(year, 7, 4)))

    # Labor Day (1st Monday in September)
    holidays.add(_nth_weekday(year, 9, 0, 1))

    # Thanksgiving Day (4th Thursday in November)
    holidays.add(_nth_weekday(year, 11, 3, 4))

    # Christmas Day (observed December 25)
    holidays.add(_observed_holiday(date(year, 12, 25)))

    return holidays


def _coerce_date(val: Union[date, datetime, str]) -> Optional[date]:
    if isinstance(val, datetime):
        return val.date()
    if isinstance(val, date):
        return val
    if isinstance(val, str):
        s = val.strip()[:10]
        if len(s) == 10:
            try:
                return date.fromisoformat(s)
            except ValueError:
                return None
    return None


def is_nyse_trading_day(d: date) -> bool:
    """True when date d is a weekday and not an NYSE/Cboe holiday."""
    if d.weekday() >= 5:
        return False
    return d not in us_nyse_holidays(d.year)


def prev_nyse_trading_day(d: date) -> date:
    """Return the strictly preceding NYSE trading day before d."""
    cur = d - timedelta(days=1)
    while not is_nyse_trading_day(cur):
        cur -= timedelta(days=1)
    return cur


def next_nyse_trading_day(d: date) -> date:
    """Return the strictly following NYSE trading day after d."""
    cur = d + timedelta(days=1)
    while not is_nyse_trading_day(cur):
        cur += timedelta(days=1)
    return cur


@lru_cache(maxsize=4096)
def count_trading_days_30d(as_of: date) -> int:
    """Count NYSE trading days inside the 30-calendar-day horizon (as_of, as_of + 30 days]."""
    count = 0
    for offset in range(1, 31):
        if is_nyse_trading_day(as_of + timedelta(days=offset)):
            count += 1
    return count


def is_nyse_half_day(d: date) -> bool:
    """True for weekday NYSE 13:00 ET early-close sessions (Jul 3, Black Friday, Dec 24)."""
    if not is_nyse_trading_day(d):
        return False
    if d.month == 12 and d.day == 24:
        return True
    if d.month == 11 and d.weekday() == 4 and 23 <= d.day <= 29:
        return True
    if d.month == 7 and d.day == 3:
        return True
    return False


@lru_cache(maxsize=4096)
def count_effective_var_days_30d(as_of: date) -> float:
    """
    Sum Var-T effective variance-days inside (as_of, as_of + 30 calendar days]:
      - Full NYSE trading day = 1.00
      - NYSE 13:00 ET half-day (Jul 3, Black Friday, Dec 24) = W_HALF (0.65)
      - Weekend / NYSE holiday = W_OFF (0.08)
    """
    total = 0.0
    for offset in range(1, 31):
        cur = as_of + timedelta(days=offset)
        if is_nyse_half_day(cur):
            total += W_HALF
        elif is_nyse_trading_day(cur):
            total += 1.0
        else:
            total += W_OFF
    return round(total, 4)


def calendar_unit_move(
    prior_vix: float,
    n_curr: int,
    n_prev: int,
    weekend_weight: float = WEEKEND_WEIGHT_REF,
    eff_curr: Optional[float] = None,
    eff_prev: Optional[float] = None,
) -> float:
    """
    Theoretical mechanical VIX point shift when rolling from prior session's
    30-calendar-day variance-time horizon (eff_prev) to current session (eff_curr).
    """
    if prior_vix is None or not math.isfinite(prior_vix) or prior_vix <= 0:
        return 0.0
    if eff_curr is not None and eff_prev is not None:
        e_prev = float(eff_prev)
        e_curr = float(eff_curr)
        if abs(e_curr - e_prev) < 1e-9 or e_prev <= 0 or e_curr <= 0:
            return 0.0
        return float(prior_vix) * (math.sqrt(e_curr / e_prev) - 1.0)
    if n_curr == n_prev:
        return 0.0
    w = max(0.0, min(1.0, float(weekend_weight)))
    eff_prev_v = float(n_prev) + w * float(30 - n_prev)
    eff_curr_v = float(n_curr) + w * float(30 - n_curr)
    if eff_prev_v <= 0 or eff_curr_v <= 0:
        return 0.0
    return float(prior_vix) * (math.sqrt(eff_curr_v / eff_prev_v) - 1.0)


def classify_session_calendar_context(
    session_date: Union[date, datetime, str],
    prior_session_date: Optional[Union[date, datetime, str]] = None,
) -> Dict[str, Any]:
    """Classify session calendar transitions (Monday roll, Friday bleed, holidays, half-days)."""
    d = _coerce_date(session_date)
    if d is None:
        return {
            "session_date": str(session_date or ""),
            "prior_session_date": None,
            "gap_from_prior": 1,
            "gap_to_next": 1,
            "n_30d": 21,
            "n_30d_prev": 21,
            "delta_n_30d": 0,
            "eff_var_30d": 21.24,
            "eff_var_30d_prev": 21.24,
            "delta_eff_var_30d": 0.0,
            "is_half_day": False,
            "weekend_weight_ref": W_OFF,
            "half_day_weight_ref": W_HALF,
            "session_tag": "NORMAL",
        }

    prior_d = _coerce_date(prior_session_date) if prior_session_date is not None else None
    if prior_d is None or prior_d >= d:
        prior_d = prev_nyse_trading_day(d)
    next_d = next_nyse_trading_day(d)

    gap_from_prior = int((d - prior_d).days)
    gap_to_next = int((next_d - d).days)
    n_curr = count_trading_days_30d(d)
    n_prev = count_trading_days_30d(prior_d)
    delta_n = int(n_curr - n_prev)

    eff_curr = round(count_effective_var_days_30d(d), 2)
    eff_prev = round(count_effective_var_days_30d(prior_d), 2)
    delta_eff = round(eff_curr - eff_prev, 2)

    if gap_from_prior >= 4 or gap_from_prior == 2:
        session_tag = "POST-HOLIDAY"
    elif gap_from_prior == 3:
        session_tag = "MONDAY ROLL"
    elif gap_to_next >= 4 or gap_to_next == 2:
        session_tag = "PRE-HOLIDAY"
    elif gap_to_next == 3:
        session_tag = "FRIDAY BLEED"
    else:
        session_tag = "NORMAL"

    return {
        "session_date": d.isoformat(),
        "prior_session_date": prior_d.isoformat(),
        "gap_from_prior": gap_from_prior,
        "gap_to_next": gap_to_next,
        "n_30d": n_curr,
        "n_30d_prev": n_prev,
        "delta_n_30d": delta_n,
        "eff_var_30d": eff_curr,
        "eff_var_30d_prev": eff_prev,
        "delta_eff_var_30d": delta_eff,
        "is_half_day": is_nyse_half_day(d),
        "weekend_weight_ref": W_OFF,
        "half_day_weight_ref": W_HALF,
        "session_tag": session_tag,
    }


def fit_calendar_vix_effect(
    df_daily: pd.DataFrame,
    lookback_days: int = 252,
    prior_lambda: float = DEFAULT_LAMBDA_EMPIRICAL,
    prior_strength: float = 20.0,
) -> Dict[str, Any]:
    """
    Empirically calibrate the market's weekend/holiday calendar variance factor
    (lambda_empirical) using trimmed OLS + Ridge shrinkage toward prior_lambda,
    plus empirical VIX3M-to-VIX sensitivity (beta_vix3m) for replay fallback.
    """
    default_out = {
        "lambda_empirical": round(float(prior_lambda), 3),
        "beta_vix3m": round(DEFAULT_BETA_VIX3M, 3),
        "sample_days": 0,
        "weekend_weight_ref": W_OFF,
        "half_day_weight_ref": W_HALF,
    }
    if df_daily is None or not isinstance(df_daily, pd.DataFrame) or df_daily.empty:
        return default_out

    col_spx = "spx_close" if "spx_close" in df_daily.columns else ("spx" if "spx" in df_daily.columns else None)
    col_vix = "vix_close" if "vix_close" in df_daily.columns else ("vix" if "vix" in df_daily.columns else None)
    col_v3m = "vix3m_close" if "vix3m_close" in df_daily.columns else ("vix3m" if "vix3m" in df_daily.columns else None)
    if col_spx is None or col_vix is None:
        return default_out

    cols = [col_spx, col_vix] + ([col_v3m] if col_v3m else [])
    work = df_daily[cols].dropna().tail(max(30, int(lookback_days) + 1)).copy()
    if len(work) < 15:
        return default_out

    dates = [_coerce_date(str(idx)[:10]) for idx in work.index]
    spx_vals = pd.to_numeric(work[col_spx], errors="coerce").to_numpy(dtype=float)
    vix_vals = pd.to_numeric(work[col_vix], errors="coerce").to_numpy(dtype=float)
    v3m_vals = pd.to_numeric(work[col_v3m], errors="coerce").to_numpy(dtype=float) if col_v3m else None

    rows_x = []
    rows_y = []
    vix_pts_all = []
    v3m_pts_all = []

    for i in range(1, len(work)):
        d_prev, d_curr = dates[i - 1], dates[i]
        s_prev, s_curr = spx_vals[i - 1], spx_vals[i]
        v_prev, v_curr = vix_vals[i - 1], vix_vals[i]
        if d_prev is None or d_curr is None:
            continue
        if not (math.isfinite(s_prev) and math.isfinite(s_curr) and s_prev > 0):
            continue
        if not (math.isfinite(v_prev) and math.isfinite(v_curr) and v_prev > 0):
            continue

        spx_pct = ((s_curr - s_prev) / s_prev) * 100.0
        vix_pt = v_curr - v_prev

        if v3m_vals is not None:
            m_prev, m_curr = v3m_vals[i - 1], v3m_vals[i]
            if math.isfinite(m_prev) and math.isfinite(m_curr):
                vix_pts_all.append(vix_pt)
                v3m_pts_all.append(m_curr - m_prev)

        # Trim extreme macro shocks so crash Mondays never corrupt weekend variance weights
        if abs(spx_pct) > 3.0:
            continue

        n_curr = count_trading_days_30d(d_curr)
        n_prev = count_trading_days_30d(d_prev)
        eff_curr = count_effective_var_days_30d(d_curr)
        eff_prev = count_effective_var_days_30d(d_prev)
        cal_unit = calendar_unit_move(v_prev, n_curr, n_prev, W_OFF, eff_curr=eff_curr, eff_prev=eff_prev)
        rows_x.append([1.0, spx_pct, cal_unit])
        rows_y.append(vix_pt)

    lam = float(prior_lambda)
    sample_days = len(rows_y)
    if sample_days >= 15:
        X = np.asarray(rows_x, dtype=float)
        y = np.asarray(rows_y, dtype=float)
        if float(np.var(X[:, 2])) > 1e-8:
            xtx = X.T @ X
            xty = X.T @ y
            # Ridge shrinkage only on the calendar coefficient lambda around prior_lambda
            penalty = np.diag([0.0, 0.0, float(prior_strength)])
            rhs_prior = np.array([0.0, 0.0, float(prior_strength) * float(prior_lambda)], dtype=float)
            try:
                coef = np.linalg.solve(xtx + penalty, xty + rhs_prior)
                lam = max(0.0, min(1.5, float(coef[2])))
            except np.linalg.LinAlgError:
                lam = float(prior_lambda)

    beta_v3m = DEFAULT_BETA_VIX3M
    if len(vix_pts_all) >= 15:
        vx = np.asarray(vix_pts_all, dtype=float)
        vm = np.asarray(v3m_pts_all, dtype=float)
        var_vx = float(np.var(vx))
        if var_vx > 1e-6:
            cov = float(np.cov(vm, vx, ddof=0)[0, 1])
            beta_v3m = max(0.35, min(0.85, cov / var_vx))

    return {
        "lambda_empirical": round(lam, 3),
        "beta_vix3m": round(beta_v3m, 3),
        "sample_days": int(sample_days),
        "weekend_weight_ref": W_OFF,
        "half_day_weight_ref": W_HALF,
    }


def estimate_calendar_adjustment(
    session_date: Union[date, datetime, str],
    prior_session_date: Optional[Union[date, datetime, str]],
    prior_vix: Optional[float],
    cal_params: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Estimate mechanical VIX calendar-drift points for the current session."""
    ctx = classify_session_calendar_context(session_date, prior_session_date)
    lam = DEFAULT_LAMBDA_EMPIRICAL
    if isinstance(cal_params, dict) and isinstance(cal_params.get("lambda_empirical"), (int, float)):
        lam = max(0.0, min(1.5, float(cal_params["lambda_empirical"])))

    p_vix = float(prior_vix) if (prior_vix is not None and math.isfinite(float(prior_vix))) else 0.0
    unit_pts = calendar_unit_move(
        p_vix,
        ctx["n_30d"],
        ctx["n_30d_prev"],
        W_OFF,
        eff_curr=ctx.get("eff_var_30d"),
        eff_prev=ctx.get("eff_var_30d_prev"),
    )
    cal_pts = round(lam * unit_pts, 2)

    is_artifact_window = bool(
        ctx["gap_from_prior"] >= 2
        or ctx["gap_to_next"] >= 3
        or ctx.get("is_half_day")
        or abs(ctx.get("delta_eff_var_30d", 0.0)) >= 0.30
        or abs(cal_pts) >= 0.25
    )

    tag = ctx["session_tag"]
    if tag == "MONDAY ROLL":
        summary_label = f"Mon Roll ({cal_pts:+.2f})"
    elif tag == "FRIDAY BLEED":
        summary_label = f"Fri Bleed ({cal_pts:+.2f})"
    elif tag == "POST-HOLIDAY":
        summary_label = f"Post-Hol ({cal_pts:+.2f})"
    elif tag == "PRE-HOLIDAY":
        summary_label = f"Pre-Hol ({cal_pts:+.2f})"
    elif abs(cal_pts) >= 0.10:
        summary_label = f"Cal ({cal_pts:+.2f})"
    else:
        summary_label = "Normal (0.00)"

    return {
        **ctx,
        "calendar_effect_pts": cal_pts,
        "lambda_empirical": round(lam, 3),
        "is_artifact_window": is_artifact_window,
        "summary_label": summary_label,
    }


def compute_vx30_metrics(
    contracts: List[Dict[str, Any]],
    spot_vix: Optional[float] = None,
    vix_pt_change: Optional[float] = None,
) -> Dict[str, Any]:
    """
    Compute Constant-Maturity 30-Day VIX Future (VX30) from M1 and M2 contracts,
    applying the exact same weights to both live prices and prior closes so daily
    changes have zero artificial roll-jump.
    """
    empty_res = {
        "available": False,
        "has_change": False,
        "price": None,
        "prev_close": None,
        "pt_change": None,
        "pct_change": None,
        "w1": None,
        "w2": None,
        "m1_symbol": None,
        "m2_symbol": None,
        "m1_dte": None,
        "m2_dte": None,
        "spot_basis": None,
        "basis_pt_change": None,
    }
    if not contracts:
        return empty_res

    c1 = contracts[0] if len(contracts) >= 1 else None
    c2 = contracts[1] if len(contracts) >= 2 else None
    p1 = c1.get("price") if isinstance(c1, dict) else None
    p2 = c2.get("price") if isinstance(c2, dict) else None
    if p1 is None or not math.isfinite(float(p1)) or float(p1) <= 0:
        if p2 is None or not math.isfinite(float(p2)) or float(p2) <= 0:
            return empty_res
        p1_f = float(p2)
        p2_f = float(p2)
        d1 = c2.get("dte")
        d2 = d1
        prev1 = c2.get("prev_close")
        prev2 = prev1
    else:
        p1_f = float(p1)
        d1 = c1.get("dte")
        prev1 = c1.get("prev_close")
        if isinstance(c2, dict) and p2 is not None and math.isfinite(float(p2)) and float(p2) > 0:
            p2_f = float(p2)
            d2 = c2.get("dte")
            prev2 = c2.get("prev_close")
        else:
            p2_f = None
            d2 = None
            prev2 = None

    if p2_f is not None and d1 is not None and d2 is not None and d2 > d1:
        if d1 <= 0:
            w1, w2 = 0.0, 1.0
        elif d1 >= 30:
            w1, w2 = 1.0, 0.0
        else:
            w1 = max(0.0, min(1.0, (float(d2) - 30.0) / float(d2 - d1)))
            w2 = 1.0 - w1
    else:
        w1, w2 = 1.0, 0.0

    vx30_price = round((w1 * p1_f) + (w2 * (p2_f if p2_f is not None else p1_f)), 2)

    valid_prev1 = prev1 is not None and math.isfinite(float(prev1)) and float(prev1) > 0
    valid_prev2 = prev2 is not None and math.isfinite(float(prev2)) and float(prev2) > 0

    vx30_prev = None
    if w2 == 0.0 and valid_prev1:
        vx30_prev = round(float(prev1), 2)
    elif w1 == 0.0 and valid_prev2:
        vx30_prev = round(float(prev2), 2)
    elif valid_prev1 and valid_prev2:
        vx30_prev = round((w1 * float(prev1)) + (w2 * float(prev2)), 2)

    pt_change = None
    pct_change = None
    has_change = False
    if vx30_prev is not None and vx30_prev > 0:
        pt_change = round(vx30_price - vx30_prev, 2)
        pct_change = round((pt_change / vx30_prev) * 100.0, 2)
        has_change = True

    spot_basis = None
    if spot_vix is not None and math.isfinite(float(spot_vix)) and float(spot_vix) > 0:
        spot_basis = round(float(spot_vix) - vx30_price, 2)

    basis_pt_change = None
    if has_change and pt_change is not None and vix_pt_change is not None and math.isfinite(float(vix_pt_change)):
        basis_pt_change = round(float(vix_pt_change) - pt_change, 2)

    return {
        "available": True,
        "has_change": has_change,
        "price": vx30_price,
        "prev_close": vx30_prev,
        "pt_change": pt_change,
        "pct_change": pct_change,
        "w1": round(w1, 3),
        "w2": round(w2, 3),
        "m1_symbol": c1.get("symbol") if isinstance(c1, dict) else None,
        "m2_symbol": c2.get("symbol") if isinstance(c2, dict) else None,
        "m1_dte": d1,
        "m2_dte": d2,
        "spot_basis": spot_basis,
        "basis_pt_change": basis_pt_change,
    }


def evaluate_overvix_confirmation(
    raw_residual_pts: float,
    expected_vix_pt: float,
    vix_pt_change: Optional[float],
    calendar_adj: Optional[Dict[str, Any]],
    threshold_pts: float = 2.0,
    vx30_metrics: Optional[Dict[str, Any]] = None,
    vix3m_pt_change: Optional[float] = None,
    beta_vix3m: float = DEFAULT_BETA_VIX3M,
    is_backwardation: bool = False,
) -> Dict[str, Any]:
    """
    Uniformly evaluate whether Spot VIX residual is confirmed by live VX30 futures
    (primary) or VIX3M (fallback for replay), or inflated/masked by calendar drift.
    """
    cal = calendar_adj if isinstance(calendar_adj, dict) else {}
    cal_pts = float(cal.get("calendar_effect_pts", 0.0) or 0.0)
    raw_res = round(float(raw_residual_pts), 2)
    clean_res = round(raw_res - cal_pts, 2)
    exp_vix_pt = float(expected_vix_pt)
    thresh = float(threshold_pts) if threshold_pts and threshold_pts > 0 else 2.0

    source = "NONE"
    conf_pt_change: Optional[float] = None
    expected_beta = 0.58

    if isinstance(vx30_metrics, dict) and vx30_metrics.get("has_change") and vx30_metrics.get("pt_change") is not None:
        source = "VX30"
        conf_pt_change = float(vx30_metrics["pt_change"])
        expected_beta = 0.72 if is_backwardation else 0.58
    elif vix3m_pt_change is not None and math.isfinite(float(vix3m_pt_change)):
        source = "VIX3M"
        conf_pt_change = float(vix3m_pt_change)
        expected_beta = max(0.35, min(0.85, float(beta_vix3m or DEFAULT_BETA_VIX3M)))

    fut_implied_vix_pt = None
    fut_residual_pts = None
    divergence_pts = None
    confirm_ratio = None

    if source != "NONE" and conf_pt_change is not None:
        fut_implied_vix_pt = round(conf_pt_change / expected_beta, 2)
        fut_residual_pts = round(fut_implied_vix_pt - exp_vix_pt, 2)
        divergence_pts = round(raw_res - fut_residual_pts, 2)
        if vix_pt_change is not None and abs(float(vix_pt_change)) >= 0.40:
            denom = float(vix_pt_change) * expected_beta
            if abs(denom) > 1e-6:
                confirm_ratio = round(conf_pt_change / denom, 2)

    is_art_win = bool(cal.get("is_artifact_window", False))
    src_short = "3M" if source == "VIX3M" else "FUT"

    if source == "NONE" or fut_residual_pts is None or divergence_pts is None:
        status = "ALIGNED"
        badge = "CAL ONLY" if is_art_win else "NO FUT Δ"
        short_badge = cal.get("session_tag", "")[:3] if is_art_win else ""
        tone = "slate"
        desc = f"Calendar adjustment: {cal_pts:+.2f} pts (Clean {clean_res:+.2f} vs Raw {raw_res:+.2f}). Futures daily change pending."
    elif (
        (raw_res >= 0.75 and divergence_pts >= 0.60 and fut_residual_pts < 0.55 * raw_res and fut_residual_pts < thresh * 0.75)
        or (is_art_win and cal_pts >= 0.30 and raw_res >= 0.60 and fut_residual_pts < 0.40 * raw_res)
    ):
        status = "ARTIFACT"
        badge = "ARTIFACT?"
        short_badge = "ARTIFACT?"
        tone = "amber"
        desc = (
            f"Spot Overvix ({raw_res:+.2f}) exceeds {source}-implied residual ({fut_residual_pts:+.2f}) "
            f"by {divergence_pts:+.2f} pts. Consistent with {cal.get('session_tag', 'calendar')} variance artifact."
        )
    elif fut_residual_pts >= 1.25 and divergence_pts <= -0.60:
        status = "HIDDEN_STRESS"
        badge = "HIDDEN STRESS"
        short_badge = "BLEED"
        tone = "purple"
        desc = (
            f"{source} implies stronger vol stress ({fut_residual_pts:+.2f} pts) than Spot ({raw_res:+.2f} pts); "
            f"spot option bleed likely masking institutional hedging demand."
        )
    elif raw_res >= 1.00 and fut_residual_pts >= max(0.65, 0.55 * raw_res):
        status = "CONFIRMED"
        badge = f"{source} CONFIRMED" if source == "VIX3M" else "FUT CONFIRMED"
        short_badge = f"{src_short} ✓"
        tone = "emerald"
        desc = (
            f"Genuine vol repricing: Spot ({raw_res:+.2f}) is confirmed by {source} "
            f"({conf_pt_change:+.2f} pts, {source}-implied residual {fut_residual_pts:+.2f})."
        )
    elif divergence_pts <= -0.75:
        status = "SPOT_CRUSH"
        badge = "SPOT CRUSH"
        short_badge = "CRUSH"
        tone = "cyan"
        desc = (
            f"Spot VIX ({raw_res:+.2f}) trails {source}-implied residual ({fut_residual_pts:+.2f}) "
            f"by {divergence_pts:+.2f} pts (spot vol crush / lag; calendar {cal_pts:+.2f} pts)."
        )
    elif divergence_pts >= 0.75:
        status = "SPOT_RICH"
        badge = "SPOT RICH"
        short_badge = "SPOT+"
        tone = "amber"
        desc = (
            f"Spot VIX ({raw_res:+.2f}) is firmer than {source}-implied residual ({fut_residual_pts:+.2f}) "
            f"by {divergence_pts:+.2f} pts (calendar {cal_pts:+.2f} pts)."
        )
    else:
        status = "ALIGNED"
        badge = "ALIGNED"
        short_badge = ""
        tone = "slate"
        desc = (
            f"Spot ({raw_res:+.2f}) and {source}-implied residual ({fut_residual_pts:+.2f}) are aligned "
            f"(div {divergence_pts:+.2f} pts; calendar {cal_pts:+.2f} pts)."
        )

    return {
        "status": status,
        "badge": badge,
        "short_badge": short_badge,
        "tone": tone,
        "source": source,
        "conf_pt_change": round(conf_pt_change, 2) if conf_pt_change is not None else None,
        "expected_beta": round(expected_beta, 3),
        "fut_implied_vix_pt": fut_implied_vix_pt,
        "fut_residual_pts": fut_residual_pts,
        "divergence_pts": divergence_pts,
        "confirm_ratio": confirm_ratio,
        "raw_residual_pts": raw_res,
        "clean_residual_pts": clean_res,
        "calendar_effect_pts": round(cal_pts, 2),
        "description": desc,
    }


def compute_overnight_intraday_split(
    prior_spx: Optional[float],
    prior_vix: Optional[float],
    open_spx: Optional[float],
    open_vix: Optional[float],
    curr_spx: Optional[float],
    curr_vix: Optional[float],
    slope: float,
    intercept: float,
    open_time: str = "09:30",
) -> Dict[str, Any]:
    """
    Decompose total Spot-Vol Overvix residual into Overnight Gap (Prior Close -> Open)
    and Intraday Build/Crush (Open -> Current) using a common prior-SPX denominator
    so gap_residual_pts + intra_residual_pts == total_residual_pts up to rounding.
    """
    nums = (prior_spx, prior_vix, open_spx, open_vix, curr_spx, curr_vix)
    if any(v is None or not math.isfinite(float(v)) or float(v) <= 0 for v in nums):
        return {
            "available": False,
            "driver_status": "UNAVAILABLE",
            "driver_badge": "PRE-OPEN",
            "tone": "slate",
            "open_time": open_time or "09:30",
            "summary": "Awaiting 09:30 ET cash open bar.",
        }

    p_spx = float(prior_spx)
    p_vix = float(prior_vix)
    o_spx = float(open_spx)
    o_vix = float(open_vix)
    c_spx = float(curr_spx)
    c_vix = float(curr_vix)
    sl = float(slope)
    ic = float(intercept)

    x_tot = ((c_spx - p_spx) / p_spx) * 100.0
    y_tot = c_vix - p_vix
    exp_tot = ic + sl * x_tot
    res_tot = y_tot - exp_tot

    x_gap = ((o_spx - p_spx) / p_spx) * 100.0
    y_gap = o_vix - p_vix
    exp_gap = ic + sl * x_gap
    res_gap = y_gap - exp_gap

    x_intra_ols = x_tot - x_gap
    intra_spx_pct_display = ((c_spx - o_spx) / o_spx) * 100.0
    y_intra = c_vix - o_vix
    exp_intra = sl * x_intra_ols
    res_intra = res_tot - res_gap

    if res_gap >= 0.75 and res_intra >= 0.75:
        driver_status = "BOTH_ELEVATED"
        driver_badge = "SUSTAINED"
        tone = "red"
        summary = f"Both overnight gap ({res_gap:+.2f}) and intraday hedging ({res_intra:+.2f}) are elevated."
    elif res_intra >= 0.75 and res_intra > res_gap:
        driver_status = "INTRADAY_BUILD"
        driver_badge = "INTRADAY SHOCK"
        tone = "rose"
        summary = f"Fresh intraday vol shock since {open_time} open ({res_intra:+.2f} pts vs {res_gap:+.2f} gap)."
    elif res_gap >= 0.60 and res_intra <= 0.25:
        driver_status = "OVERNIGHT_GAP"
        driver_badge = "GAP LED"
        tone = "amber"
        summary = f"Overnight gap/calendar jump ({res_gap:+.2f} pts) fading or flat intraday ({res_intra:+.2f} pts)."
    elif res_intra <= -0.60:
        driver_status = "INTRADAY_BLEED"
        driver_badge = "VOL CRUSH"
        tone = "purple"
        summary = f"Intraday vol compression since {open_time} open ({res_intra:+.2f} pts)."
    else:
        driver_status = "BALANCED"
        driver_badge = "BALANCED"
        tone = "slate"
        summary = f"Balanced split: overnight gap {res_gap:+.2f} pts vs intraday {res_intra:+.2f} pts."

    return {
        "available": True,
        "driver_status": driver_status,
        "driver_badge": driver_badge,
        "tone": tone,
        "open_time": open_time or "09:30",
        "open_spx": round(o_spx, 2),
        "open_vix": round(o_vix, 2),
        "gap_spx_pct": round(x_gap, 2),
        "gap_vix_pt": round(y_gap, 2),
        "gap_expected_vix_pt": round(exp_gap, 2),
        "gap_residual_pts": round(res_gap, 2),
        "intra_spx_pct": round(intra_spx_pct_display, 2),
        "intra_vix_pt": round(y_intra, 2),
        "intra_expected_vix_pt": round(exp_intra, 2),
        "intra_residual_pts": round(res_intra, 2),
        "total_residual_pts": round(res_tot, 2),
        "summary": summary,
    }
