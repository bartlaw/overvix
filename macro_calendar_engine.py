"""
macro_calendar_engine.py
Layered US Macro Economic, Structural Options Expiry (OPEX / VIX Settlement),
and Custom User Catalyst Calendar for the SPX Term Structure & FIV chart.
"""

import json
import os
import uuid
from datetime import date, datetime, timedelta
from typing import Any, Dict, List, Optional, Tuple, Union

from calendar_artifact_engine import us_nyse_holidays


DEFAULT_MACRO_EVENTS_PATH = os.path.join(os.path.dirname(__file__), "data", "macro_events.json")

_MONTH_ABBR = (
    "", "Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
)


def _coerce_date(d: Union[date, datetime, str]) -> Optional[date]:
    if isinstance(d, datetime):
        return d.date()
    if isinstance(d, date):
        return d
    if isinstance(d, str):
        s = d.strip()[:10]
        try:
            return datetime.strptime(s, "%Y-%m-%d").date()
        except ValueError:
            return None
    return None


def _is_trading_day(d: date) -> bool:
    return d.weekday() < 5 and d not in us_nyse_holidays(d.year)


def _adjust_to_trading_day(d: date, direction: int = -1) -> date:
    """Shift non-trading date backwards (direction=-1) or forwards (+1) to nearest NYSE trading day."""
    cur = d
    step = -1 if direction < 0 else 1
    for _ in range(7):
        if _is_trading_day(cur):
            return cur
        cur += timedelta(days=step)
    return cur


def _third_friday(year: int, month: int) -> date:
    first = date(year, month, 1)
    offset = (4 - first.weekday()) % 7  # Friday == 4
    friday_3 = first + timedelta(days=offset + 14)
    return _adjust_to_trading_day(friday_3, direction=-1)


def _nth_weekday(year: int, month: int, weekday: int, n: int) -> date:
    first = date(year, month, 1)
    offset = (weekday - first.weekday()) % 7
    return first + timedelta(days=offset + 7 * (n - 1))


def _last_weekday(year: int, month: int, weekday: int) -> date:
    next_m = date(year + 1, 1, 1) if month == 12 else date(year, month + 1, 1)
    last_d = next_m - timedelta(days=1)
    offset = (last_d.weekday() - weekday) % 7
    return last_d - timedelta(days=offset)


def _nth_business_day(year: int, month: int, n: int) -> date:
    cur = date(year, month, 1)
    count = 0
    while cur.month == month:
        if _is_trading_day(cur):
            count += 1
            if count == n:
                return cur
        cur += timedelta(days=1)
    return date(year, month, 1)


def generate_structural_events(start_date: date, end_date: date) -> List[Dict[str, Any]]:
    """
    Generate exact deterministic Monthly OPEX (3rd Friday, Quad Witching in Mar/Jun/Sep/Dec)
    and VIX Futures/Options Settlement (30 days prior to next month's 3rd Friday).
    """
    events: List[Dict[str, Any]] = []
    # Scan one month prior to two months past end_date so VIX Expirations falling inside range are caught
    cur_y = start_date.year
    cur_m = start_date.month - 1
    if cur_m <= 0:
        cur_y -= 1
        cur_m = 12

    end_scan_y = end_date.year
    end_scan_m = end_date.month + 2
    while end_scan_m > 12:
        end_scan_y += 1
        end_scan_m -= 12

    while (cur_y, cur_m) <= (end_scan_y, end_scan_m):
        opex_d = _third_friday(cur_y, cur_m)
        if start_date <= opex_d <= end_date:
            is_quad = cur_m in (3, 6, 9, 12)
            mon_name = _MONTH_ABBR[cur_m]
            events.append({
                "id": f"opex-{opex_d.isoformat()}",
                "date": opex_d.isoformat(),
                "label": f"{'Quad Witching ' if is_quad else ''}{mon_name} OPEX",
                "short": f"{mon_name} OPEX",
                "tier": 1,
                "category": "opex",
                "is_custom": False,
            })

        # Quarter-End (Mar/Jun/Sep/Dec last trading day -> EOQ / JHEQX collar roll)
        if cur_m in (3, 6, 9, 12):
            nm_y_eoq, nm_m_eoq = (cur_y + 1, 1) if cur_m == 12 else (cur_y, cur_m + 1)
            eoq_d = _adjust_to_trading_day(date(nm_y_eoq, nm_m_eoq, 1) - timedelta(days=1), direction=-1)
            if start_date <= eoq_d <= end_date:
                q_num = cur_m // 3
                events.append({
                    "id": f"eoq-{eoq_d.isoformat()}",
                    "date": eoq_d.isoformat(),
                    "label": f"Q{q_num} Quarter-End / JHEQX Roll",
                    "short": f"Q{q_num} EOQ",
                    "tier": 1,
                    "category": "opex",
                    "is_custom": False,
                })

        # Next month's raw 3rd Friday minus 30 calendar days -> VIX Settlement
        nm_y, nm_m = (cur_y + 1, 1) if cur_m == 12 else (cur_y, cur_m + 1)
        next_first = date(nm_y, nm_m, 1)
        next_3rd_fri = next_first + timedelta(days=((4 - next_first.weekday()) % 7) + 14)
        vix_exp = _adjust_to_trading_day(next_3rd_fri - timedelta(days=30), direction=-1)
        if start_date <= vix_exp <= end_date:
            events.append({
                "id": f"vixexp-{vix_exp.isoformat()}",
                "date": vix_exp.isoformat(),
                "label": "Cboe VIX Expiration",
                "short": "VIX Exp",
                "tier": 2,
                "category": "opex",
                "is_custom": False,
            })

        cur_m += 1
        if cur_m > 12:
            cur_y += 1
            cur_m = 1

    return events


# Official & curated 2026-2027 Tier-1 US Macro Schedule (FOMC, CPI, PPI, NFP, Core PCE)
BUILTIN_MACRO_EVENTS: List[Dict[str, Any]] = [
    # December 2026
    {"date": "2026-12-09", "label": "Fed Press Conference", "short": "FOMC", "tier": 1, "category": "fomc"},
    {"date": "2026-12-10", "label": "Inflation Rate YoY (Nov)", "short": "CPI", "tier": 1, "category": "inflation"},
    {"date": "2026-12-11", "label": "Producer Price Index MoM (Nov)", "short": "PPI", "tier": 2, "category": "inflation"},
    {"date": "2026-12-11", "label": "Michigan Consumer Sentiment (Dec)", "short": "UMich", "tier": 2, "category": "sentiment"},
    {"date": "2026-12-16", "label": "Retail Sales MoM (Nov)", "short": "Retail Sales", "tier": 2, "category": "macro"},
    {"date": "2026-12-23", "label": "Core PCE Price Index MoM (Nov)", "short": "PCE", "tier": 1, "category": "inflation"},
    {"date": "2026-12-23", "label": "Durable Goods Orders MoM (Nov)", "short": "Durable Goods", "tier": 2, "category": "macro"},
    # 2027 FOMC Decisions
    {"date": "2027-01-27", "label": "Fed Press Conference", "short": "FOMC", "tier": 1, "category": "fomc"},
    {"date": "2027-03-17", "label": "Fed Press Conference", "short": "FOMC", "tier": 1, "category": "fomc"},
    {"date": "2027-04-28", "label": "Fed Press Conference", "short": "FOMC", "tier": 1, "category": "fomc"},
    {"date": "2027-06-16", "label": "Fed Press Conference", "short": "FOMC", "tier": 1, "category": "fomc"},
    {"date": "2027-07-28", "label": "Fed Press Conference", "short": "FOMC", "tier": 1, "category": "fomc"},
    {"date": "2027-09-22", "label": "Fed Press Conference", "short": "FOMC", "tier": 1, "category": "fomc"},
    {"date": "2027-11-03", "label": "Fed Press Conference", "short": "FOMC", "tier": 1, "category": "fomc"},
    {"date": "2027-12-15", "label": "Fed Press Conference", "short": "FOMC", "tier": 1, "category": "fomc"},
    # 2027 CPI & PPI
    {"date": "2027-01-13", "label": "Inflation Rate YoY (Dec)", "short": "CPI", "tier": 1, "category": "inflation"},
    {"date": "2027-01-14", "label": "Producer Price Index MoM (Dec)", "short": "PPI", "tier": 2, "category": "inflation"},
    {"date": "2027-02-10", "label": "Inflation Rate YoY (Jan)", "short": "CPI", "tier": 1, "category": "inflation"},
    {"date": "2027-02-11", "label": "Producer Price Index MoM (Jan)", "short": "PPI", "tier": 2, "category": "inflation"},
    {"date": "2027-03-10", "label": "Inflation Rate YoY (Feb)", "short": "CPI", "tier": 1, "category": "inflation"},
    {"date": "2027-03-11", "label": "Producer Price Index MoM (Feb)", "short": "PPI", "tier": 2, "category": "inflation"},
    {"date": "2027-04-13", "label": "Inflation Rate YoY (Mar)", "short": "CPI", "tier": 1, "category": "inflation"},
    {"date": "2027-04-14", "label": "Producer Price Index MoM (Mar)", "short": "PPI", "tier": 2, "category": "inflation"},
    {"date": "2027-05-12", "label": "Inflation Rate YoY (Apr)", "short": "CPI", "tier": 1, "category": "inflation"},
    {"date": "2027-05-13", "label": "Producer Price Index MoM (Apr)", "short": "PPI", "tier": 2, "category": "inflation"},
    {"date": "2027-06-10", "label": "Inflation Rate YoY (May)", "short": "CPI", "tier": 1, "category": "inflation"},
    {"date": "2027-06-11", "label": "Producer Price Index MoM (May)", "short": "PPI", "tier": 2, "category": "inflation"},
    {"date": "2027-07-13", "label": "Inflation Rate YoY (Jun)", "short": "CPI", "tier": 1, "category": "inflation"},
    {"date": "2027-07-14", "label": "Producer Price Index MoM (Jun)", "short": "PPI", "tier": 2, "category": "inflation"},
    {"date": "2027-08-11", "label": "Inflation Rate YoY (Jul)", "short": "CPI", "tier": 1, "category": "inflation"},
    {"date": "2027-08-12", "label": "Producer Price Index MoM (Jul)", "short": "PPI", "tier": 2, "category": "inflation"},
    {"date": "2027-09-14", "label": "Inflation Rate YoY (Aug)", "short": "CPI", "tier": 1, "category": "inflation"},
    {"date": "2027-09-15", "label": "Producer Price Index MoM (Aug)", "short": "PPI", "tier": 2, "category": "inflation"},
    {"date": "2027-10-13", "label": "Inflation Rate YoY (Sep)", "short": "CPI", "tier": 1, "category": "inflation"},
    {"date": "2027-10-14", "label": "Producer Price Index MoM (Sep)", "short": "PPI", "tier": 2, "category": "inflation"},
    {"date": "2027-11-10", "label": "Inflation Rate YoY (Oct)", "short": "CPI", "tier": 1, "category": "inflation"},
    {"date": "2027-11-12", "label": "Producer Price Index MoM (Oct)", "short": "PPI", "tier": 2, "category": "inflation"},
    {"date": "2027-12-10", "label": "Inflation Rate YoY (Nov)", "short": "CPI", "tier": 1, "category": "inflation"},
    {"date": "2027-12-14", "label": "Producer Price Index MoM (Nov)", "short": "PPI", "tier": 2, "category": "inflation"},
    # 2027 NFP / Unemployment Rate
    {"date": "2027-01-08", "label": "Unemployment Rate (Dec)", "short": "NFP", "tier": 1, "category": "jobs"},
    {"date": "2027-02-05", "label": "Unemployment Rate (Jan)", "short": "NFP", "tier": 1, "category": "jobs"},
    {"date": "2027-03-05", "label": "Unemployment Rate (Feb)", "short": "NFP", "tier": 1, "category": "jobs"},
    {"date": "2027-04-02", "label": "Unemployment Rate (Mar)", "short": "NFP", "tier": 1, "category": "jobs"},
    {"date": "2027-05-07", "label": "Unemployment Rate (Apr)", "short": "NFP", "tier": 1, "category": "jobs"},
    {"date": "2027-06-04", "label": "Unemployment Rate (May)", "short": "NFP", "tier": 1, "category": "jobs"},
    {"date": "2027-07-02", "label": "Unemployment Rate (Jun)", "short": "NFP", "tier": 1, "category": "jobs"},
    {"date": "2027-08-06", "label": "Unemployment Rate (Jul)", "short": "NFP", "tier": 1, "category": "jobs"},
    {"date": "2027-09-03", "label": "Unemployment Rate (Aug)", "short": "NFP", "tier": 1, "category": "jobs"},
    {"date": "2027-10-01", "label": "Unemployment Rate (Sep)", "short": "NFP", "tier": 1, "category": "jobs"},
    {"date": "2027-11-05", "label": "Unemployment Rate (Oct)", "short": "NFP", "tier": 1, "category": "jobs"},
    {"date": "2027-12-03", "label": "Unemployment Rate (Nov)", "short": "NFP", "tier": 1, "category": "jobs"},
    # 2027 Core PCE
    {"date": "2027-01-29", "label": "Core PCE Price Index MoM (Dec)", "short": "PCE", "tier": 1, "category": "inflation"},
    {"date": "2027-02-26", "label": "Core PCE Price Index MoM (Jan)", "short": "PCE", "tier": 1, "category": "inflation"},
    {"date": "2027-03-26", "label": "Core PCE Price Index MoM (Feb)", "short": "PCE", "tier": 1, "category": "inflation"},
    {"date": "2027-04-30", "label": "Core PCE Price Index MoM (Mar)", "short": "PCE", "tier": 1, "category": "inflation"},
    {"date": "2027-05-28", "label": "Core PCE Price Index MoM (Apr)", "short": "PCE", "tier": 1, "category": "inflation"},
    {"date": "2027-06-25", "label": "Core PCE Price Index MoM (May)", "short": "PCE", "tier": 1, "category": "inflation"},
    {"date": "2027-07-30", "label": "Core PCE Price Index MoM (Jun)", "short": "PCE", "tier": 1, "category": "inflation"},
    {"date": "2027-08-27", "label": "Core PCE Price Index MoM (Jul)", "short": "PCE", "tier": 1, "category": "inflation"},
    {"date": "2027-09-24", "label": "Core PCE Price Index MoM (Aug)", "short": "PCE", "tier": 1, "category": "inflation"},
    {"date": "2027-10-29", "label": "Core PCE Price Index MoM (Sep)", "short": "PCE", "tier": 1, "category": "inflation"},
    {"date": "2027-11-24", "label": "Core PCE Price Index MoM (Oct)", "short": "PCE", "tier": 1, "category": "inflation"},
    {"date": "2027-12-23", "label": "Core PCE Price Index MoM (Nov)", "short": "PCE", "tier": 1, "category": "inflation"},
]


def _generate_recurring_tier2_macro(start_date: date, end_date: date, existing_keys: set) -> List[Dict[str, Any]]:
    """
    Generate standard monthly US Tier-2 releases (ISM Mfg/Services, JOLTs, Retail Sales,
    UMich Sentiment, CB Consumer Confidence, Durable Goods) by calendar convention when not explicitly overridden.
    """
    events: List[Dict[str, Any]] = []
    cur_y, cur_m = start_date.year, start_date.month
    while (cur_y, cur_m) <= (end_date.year, end_date.month):
        mon_abbr = _MONTH_ABBR[cur_m]
        prev_m = 12 if cur_m == 1 else cur_m - 1
        prev_abbr = _MONTH_ABBR[prev_m]

        ism_mfg = _nth_business_day(cur_y, cur_m, 1)
        ism_svc = _nth_business_day(cur_y, cur_m, 3)

        jolts_d = _nth_weekday(cur_y, cur_m, 1, 1)  # 1st Tuesday
        if not _is_trading_day(jolts_d) or jolts_d <= date(cur_y, cur_m, 1):
            jolts_d = _adjust_to_trading_day(jolts_d + timedelta(days=7), direction=1)
        else:
            jolts_d = _adjust_to_trading_day(jolts_d, direction=1)

        umich_d = _adjust_to_trading_day(_nth_weekday(cur_y, cur_m, 4, 2), direction=-1)  # 2nd Friday
        retail_d = _adjust_to_trading_day(date(cur_y, cur_m, 16), direction=1)  # ~16th
        cb_conf_d = _adjust_to_trading_day(_last_weekday(cur_y, cur_m, 1), direction=-1)  # Last Tuesday
        dur_d = _adjust_to_trading_day(date(cur_y, cur_m, 26), direction=-1)  # ~26th

        candidates = [
            (ism_mfg, f"ISM Manufacturing PMI ({mon_abbr})", "ISM Mfg", "macro"),
            (ism_svc, f"ISM Services PMI ({mon_abbr})", "ISM Svc", "macro"),
            (jolts_d, f"JOLTs Job Openings ({prev_abbr})", "JOLTs", "jobs"),
            (umich_d, f"Michigan Consumer Sentiment ({mon_abbr})", "UMich", "sentiment"),
            (retail_d, f"Retail Sales MoM ({prev_abbr})", "Retail Sales", "macro"),
            (cb_conf_d, f"CB Consumer Confidence ({mon_abbr})", "CB Conf", "sentiment"),
            (dur_d, f"Durable Goods Orders MoM ({prev_abbr})", "Durable Goods", "macro"),
        ]

        for d_val, lbl, short, cat in candidates:
            if not (start_date <= d_val <= end_date):
                continue
            d_iso = d_val.isoformat()
            if (d_iso, short) in existing_keys:
                continue
            events.append({
                "id": f"tier2-{short.lower().replace(' ', '')}-{d_iso}",
                "date": d_iso,
                "label": lbl,
                "short": short,
                "tier": 2,
                "category": cat,
                "is_custom": False,
            })

        cur_m += 1
        if cur_m > 12:
            cur_y += 1
            cur_m = 1
    return events


def load_custom_events(path: str = DEFAULT_MACRO_EVENTS_PATH) -> List[Dict[str, Any]]:
    """Load persisted custom user events from JSON."""
    if not path or not os.path.exists(path):
        return []
    try:
        with open(path, "r", encoding="utf-8") as f:
            raw = json.load(f)
        if not isinstance(raw, list):
            return []
        cleaned: List[Dict[str, Any]] = []
        for item in raw:
            if not isinstance(item, dict):
                continue
            d_coerced = _coerce_date(item.get("date"))
            lbl = str(item.get("label") or "").strip()
            if not d_coerced or not lbl:
                continue
            short = str(item.get("short") or lbl[:14]).strip()
            tier = int(item.get("tier") or 1)
            cleaned.append({
                "id": str(item.get("id") or f"custom-{d_coerced.isoformat()}-{uuid.uuid4().hex[:6]}"),
                "date": d_coerced.isoformat(),
                "label": lbl,
                "short": short,
                "tier": 1 if tier <= 1 else 2,
                "category": str(item.get("category") or "custom"),
                "is_custom": True,
            })
        return cleaned
    except Exception:
        return []


def _save_custom_events(events: List[Dict[str, Any]], path: str = DEFAULT_MACRO_EVENTS_PATH) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp_path = f"{path}.tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(events, f, indent=2)
    os.replace(tmp_path, path)


def add_custom_event(
    date_str: str,
    label: str,
    short: str = "",
    tier: int = 1,
    category: str = "custom",
    path: str = DEFAULT_MACRO_EVENTS_PATH,
) -> Dict[str, Any]:
    """Validate and persist a new custom event to `data/macro_events.json`."""
    d_obj = _coerce_date(date_str)
    if not d_obj:
        raise ValueError(f"Invalid date format '{date_str}'; expected YYYY-MM-DD.")
    lbl = str(label or "").strip()
    if not lbl:
        raise ValueError("Event label cannot be empty.")
    short_tag = str(short or "").strip() or lbl[:14]
    tier_val = 1 if int(tier or 1) <= 1 else 2
    cat_val = str(category or "custom").strip() or "custom"

    existing = load_custom_events(path)
    new_ev = {
        "id": f"custom-{d_obj.isoformat()}-{uuid.uuid4().hex[:6]}",
        "date": d_obj.isoformat(),
        "label": lbl,
        "short": short_tag,
        "tier": tier_val,
        "category": cat_val,
        "is_custom": True,
    }
    existing.append(new_ev)
    existing.sort(key=lambda e: (e["date"], e["tier"], e["short"]))
    _save_custom_events(existing, path)
    return new_ev


def delete_custom_event(event_id: str, path: str = DEFAULT_MACRO_EVENTS_PATH) -> bool:
    """Remove a custom event by ID. Returns True if an event was deleted."""
    if not event_id:
        return False
    existing = load_custom_events(path)
    filtered = [ev for ev in existing if ev.get("id") != event_id]
    if len(filtered) == len(existing):
        return False
    _save_custom_events(filtered, path)
    return True


def get_events_in_range(
    start_date: Union[date, datetime, str],
    end_date: Union[date, datetime, str],
    include_opex: bool = True,
    path: str = DEFAULT_MACRO_EVENTS_PATH,
) -> Tuple[List[Dict[str, Any]], Dict[str, List[Dict[str, Any]]]]:
    """
    Merge builtin macro events, recurring Tier-2 releases, deterministic OPEX/VIX Expirations,
    and persisted custom user events within [start_date, end_date].
    Returns (flat_sorted_list, events_by_date).
    """
    s_d = _coerce_date(start_date) or date.today()
    e_d = _coerce_date(end_date) or (s_d + timedelta(days=150))
    if e_d < s_d:
        e_d = s_d

    merged: List[Dict[str, Any]] = []
    seen: set = set()

    def _add(ev: Dict[str, Any]) -> None:
        key = (ev["date"], ev["short"])
        if key in seen:
            return
        seen.add(key)
        merged.append(ev)

    # 1. Custom user events first (highest precedence on duplicate short tag/date)
    for ev in load_custom_events(path):
        ev_d = _coerce_date(ev["date"])
        if ev_d and s_d <= ev_d <= e_d:
            _add(ev)

    # 2. Structural OPEX & VIX Settlement
    if include_opex:
        for ev in generate_structural_events(s_d, e_d):
            _add(ev)

    # 3. Curated Tier-1 / Tier-2 macro releases
    for idx, raw in enumerate(BUILTIN_MACRO_EVENTS):
        ev_d = _coerce_date(raw["date"])
        if ev_d and s_d <= ev_d <= e_d:
            _add({
                "id": f"macro-{raw['short'].lower()}-{raw['date']}-{idx}",
                "date": raw["date"],
                "label": raw["label"],
                "short": raw["short"],
                "tier": raw["tier"],
                "category": raw["category"],
                "is_custom": False,
            })

    # 4. Recurring Tier-2 macro conventions (skip any date/short already defined)
    for ev in _generate_recurring_tier2_macro(s_d, e_d, seen):
        _add(ev)

    merged.sort(key=lambda e: (e["date"], e["tier"], 0 if e.get("is_custom") else 1, e["short"]))

    by_date: Dict[str, List[Dict[str, Any]]] = {}
    for ev in merged:
        by_date.setdefault(ev["date"], []).append(ev)

    return merged, by_date
