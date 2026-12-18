r"""
Overvix & Volatility Term Structure (VIX/VIX3M) Real-Time Web Dashboard
=======================================================================
A high-performance FastAPI web application powered by Interactive Brokers (IBKR):
  - Spot-Vol Regression & Overvix (+2.0 pt) Signal Monitor
  - Intraday & Macro Volatility Term Structure (VIX / VIX3M) & Inversion Monitor
  - Intraday SPX vs. VIX Dynamic Correlation & Decoupling Monitor
  - Real-time streaming WebSocket push to browser
  - Interactive Plotly.js charts & audio alerts

Requirements:
    pip install ib-async fastapi "uvicorn[standard]" websockets pandas numpy scipy

Usage:
    .\.venv\Scripts\python.exe dashboard.py
    .\.venv\Scripts\python.exe dashboard.py --port 7496 --web-port 8082
    .\.venv\Scripts\python.exe dashboard.py --open-browser
"""

import sys
import os
import json
import time
import math
import argparse
import asyncio
import warnings
import webbrowser
import uuid
import threading
from datetime import date, datetime, timedelta, time as dtime, timezone
from typing import List, Dict, Any, Optional
from contextlib import asynccontextmanager
import pickle
import urllib.request
import pytz

warnings.filterwarnings('ignore')

import numpy as np
import pandas as pd
from scipy import stats
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel
import uvicorn

# Ensure asyncio event loop exists in Python 3.12+ / 3.14+ / 3.15+
try:
    loop = asyncio.get_event_loop()
except RuntimeError:
    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)

# Import IBKR library (prefer ib_async, fallback to ib_insync)
try:
    from ib_async import IB, Index, Future, Option, Stock, Contract, ComboLeg, LimitOrder, util
except ImportError:
    try:
        from ib_insync import IB, Index, Future, Option, Stock, Contract, ComboLeg, LimitOrder, util
    except ImportError:
        IB = None
        Index = None
        Future = None
        Option = None
        Stock = None
        Contract = None
        ComboLeg = None
        LimitOrder = None
        util = None

from session_history import (
    fetch_and_build_historical_session,
    get_cached_dates,
    load_cached_session,
    load_notable_dates,
    save_notable_date
)
from fair_vix_engine import (
    DEFAULT_VRP_PTS,
    compute_fair_vix_asset_model,
    evaluate_live_fair_vix,
    safe_to_ohlc_df,
)
from skew_engine import (
    compute_10d_wing_strikes,
    compute_25d_smile_strikes,
    compute_tenor_smile,
    get_latest_skew_history_record,
    interpolate_constant_30d,
    record_skew_history,
    refine_25d_strikes_from_greeks,
    select_constant_30d_expirations,
    select_target_dte_expiration,
    suggest_tighter_25d_strikes,
)
from calendar_artifact_engine import (
    fit_calendar_vix_effect,
    estimate_calendar_adjustment,
    compute_vx30_metrics,
    evaluate_overvix_confirmation,
    compute_overnight_intraday_split,
    is_nyse_half_day,
    is_nyse_trading_day,
    us_nyse_holidays,
)
from swing_divergence_engine import (
    DEFAULT_SWING_MIN_DAYS,
    DEFAULT_SWING_MAX_DAYS,
    DEFAULT_SWING_MIN_VIX_PTS,
    DEFAULT_SWING_MAX_SPOT_DIST_PCT,
    normalize_swing_config,
    get_cached_historical_divergences,
    evaluate_live_swing_divergence,
)
from vol_playbook_engine import (
    compute_forward_vol_metrics,
    load_equal_delta_ring,
    load_equal_delta_history,
    update_equal_delta_rotation,
    get_equal_delta_rotation_history,
    evaluate_vol_playbook,
)
from tactical_signal_engine import (
    compute_tactical_regime_signal,
    compute_tactical_playbook_signals,
)
from term_structure_engine import (
    DEFAULT_DIV_YIELD,
    DEFAULT_RF_RATE,
    select_term_structure_expirations,
    is_term_structure_expiry_eligible,
    select_atm_strike,
    select_bracketing_strikes,
    interpolate_at_forward,
    bs_implied_vol_call,
    bs_implied_vol_put,
    compute_term_structure_curve,
    load_ts_history,
    save_ts_snapshot,
    get_prev_close_snapshot,
)
from macro_calendar_engine import (
    get_events_in_range,
    add_custom_event,
    delete_custom_event,
    load_custom_events,
)

# ==============================================================================
# CONFIGURATION DEFAULTS
# ==============================================================================
DEFAULT_IBKR_HOST = '127.0.0.1'
DEFAULT_IBKR_PORT = 7496        # 7496: TWS Live, 7497: TWS Paper, 4001: Gateway Live, 4002: Gateway Paper
DEFAULT_CLIENT_ID = 20
DEFAULT_WEB_PORT = 8082
DEFAULT_WINDOW_DAYS = 60
DEFAULT_SPX_THRESHOLD_PTS = 2.0
DEFAULT_NDX_THRESHOLD_PTS = 2.5
DEFAULT_THRESHOLD_PTS = DEFAULT_SPX_THRESHOLD_PTS
DEFAULT_UPDATE_INTERVAL = 1.0
DEFAULT_VRP_MODE = "auto"
DEFAULT_FAIR_VIX_BLEND = "r2_weighted"
COMMON_IBKR_PORTS = [7496, 7497, 4001, 4002]
CACHE_PATH = os.path.join(os.path.dirname(__file__), 'data', 'history_cache.pkl')
USER_CONFIG_PATH = os.path.join(os.path.dirname(__file__), 'data', 'user_config.json')
SAVED_TRADES_PATH = os.path.join(os.path.dirname(__file__), 'data', 'saved_trades.json')
_saved_trades_lock = threading.Lock()
ET_TZ = pytz.timezone('US/Eastern')


# ==============================================================================
# IBKR ENGINE & STATE STORE
# ==============================================================================
class DashboardState:
    def __init__(self):
        self.ib: Optional[Any] = None
        self.is_connected: bool = False
        self.port: int = DEFAULT_IBKR_PORT
        self.client_id: int = DEFAULT_CLIENT_ID
        self.window_days: int = DEFAULT_WINDOW_DAYS
        self.spx_threshold_pts: float = DEFAULT_SPX_THRESHOLD_PTS
        self.ndx_threshold_pts: float = DEFAULT_NDX_THRESHOLD_PTS
        self.threshold_pts: float = DEFAULT_SPX_THRESHOLD_PTS
        self.interval: float = DEFAULT_UPDATE_INTERVAL

        # Contracts
        self.spx_contract = None
        self.vix_contract = None
        self.vix3m_contract = None
        self.vix9d_contract = None
        self.vix1d_contract = None
        self.vvix_contract = None
        self.ndx_contract = None
        self.vxn_contract = None
        self.es_contract = None
        self.cor1m_contract = None
        self.spx_rr_tenors: Dict[str, Dict[str, Any]] = {}
        self.spx_4m_rr_call_contract = None
        self.spx_4m_rr_put_contract = None

        # Tickers
        self.spx_ticker = None
        self.vix_ticker = None
        self.vix3m_ticker = None
        self.vix9d_ticker = None
        self.vix1d_ticker = None
        self.vvix_ticker = None
        self.ndx_ticker = None
        self.vxn_ticker = None
        self.es_ticker = None
        self.cor1m_ticker = None
        self.spx_4m_rr_call_ticker = None
        self.spx_4m_rr_put_ticker = None

        # Live Skew & Correlation Metrics (SPX Constant-30D 25Δ Smile & SPX 4M Wing Skew)
        self.cor1m_val: Optional[float] = None
        self.spx_rr_val: Optional[float] = None
        self.spx_rr_chain_strikes: Optional[List[float]] = None
        self.spx_rr_spxw_strikes: Optional[List[float]] = None
        self.spx_rr_trading_class: str = 'SPX'
        self.spx_rr_tenor_cache: Dict[str, Dict[str, Any]] = {}
        self.spx_rr_cached_payload: Optional[Dict[str, Any]] = None
        self.spx_rr_ref_spot: Optional[float] = None
        self.spx_rr_ref_time: Optional[str] = None
        self.spx_rr_ref_mode: str = 'session_close'
        self.spx_rr_last_auto_recal_ts: float = 0.0
        self.spx_rr_auto_recal_running: bool = False
        self.spx_4m_rr_data: Optional[Dict[str, Any]] = None
        self.spx_4m_locked_strikes: Optional[Tuple[str, float, float]] = None
        self.spx_4m_ref_spot: Optional[float] = None
        self.spx_4m_ref_time: Optional[str] = None
        self.spx_4m_ref_mode: str = 'session_close'

        # VIX Futures Contracts & Tickers (Standard Monthly M1 .. M8)
        self.vix_futures_contracts: List[Any] = []
        self.vix_futures_tickers: List[Any] = []
        self.vix_futures_data: Optional[Dict[str, Any]] = None
        self.vix_futures_prev_closes: Dict[str, float] = {}
        self.vix_futures_daily_closes: Dict[str, List[Tuple[str, float]]] = {}

        # Fallback real-time 1-min bar streams for indices without reqMktData ticks (e.g. NDX/VXN/VIX3M)
        self.live_bars: Dict[str, Any] = {}
        self.live_bars_date: Optional[str] = None

        # ES Futures & GTH State
        self.latest_es_close: float = 0.0
        self.es_spx_basis: Optional[float] = None
        self.es_basis_source: str = ""
        self.es_basis_date: Optional[str] = None
        self.eod_spx_close: Optional[float] = None
        self.eod_es_close: Optional[float] = None
        self.eod_vix_close: Optional[float] = None
        self.eod_es_spx_basis: Optional[float] = None
        self.gth_session_date: Optional[str] = None
        self.last_gth_bar_refresh_ts: float = 0.0
        self.last_eod_basis_sync_date: Optional[str] = None
        self.es_daily_df: pd.DataFrame = pd.DataFrame()
        self.df_spx_vix_1d_gth: pd.DataFrame = pd.DataFrame()
        self.df_spx_vix_5d_gth: pd.DataFrame = pd.DataFrame()
        self.df_spx_vix_10d_gth: pd.DataFrame = pd.DataFrame()
        self.df_spotvol_gth: pd.DataFrame = pd.DataFrame()
        self.gth_metrics: Dict[str, Any] = {}
        self.current_rolling_corr_gth: float = -0.75
        self.corr_5d_gth: float = -0.75
        self.corr_10d_gth: float = -0.75
        self.gth_slope: Optional[float] = None
        self.gth_intercept: Optional[float] = None
        self.gth_r_squared: Optional[float] = None
        self.gth_vol_slope: Optional[float] = None
        self.daily_basis_map: Dict[str, float] = {}
        self.daily_spx_close_map: Dict[str, float] = {}
        self.daily_es_close_map: Dict[str, float] = {}
        self.daily_vix_close_map: Dict[str, float] = {}
        self.gth_ref_spx: float = 0.0
        self.gth_ref_vix: float = 0.0

        # Historical datasets (SPX & VIX)
        self.df_spotvol = pd.DataFrame()
        self.df_ts_1d = pd.DataFrame()       # Intraday 1-min bars for VIX/VIX3M
        self.df_ts_5d = pd.DataFrame()       # Recent 5-day 5-min bars for VIX/VIX3M
        self.df_ts_10d = pd.DataFrame()      # Recent 10-day 5-min bars for VIX/VIX3M
        self.df_ts_1m = pd.DataFrame()       # 1-Month 30-min bars for VIX/VIX3M
        self.df_ts_3m = pd.DataFrame()       # 3-Month 30-min bars for VIX/VIX3M
        self.df_ts_6m = pd.DataFrame()       # 6-Month 30-min bars for VIX/VIX3M
        self.df_ts_ytd = pd.DataFrame()      # YTD daily bars for VIX/VIX3M
        self.df_ts_1y = pd.DataFrame()       # Macro 1-year daily bars for VIX/VIX3M
        self.df_ts_max = pd.DataFrame()      # 2-Year daily bars for VIX/VIX3M

        self.df_spx_vix_1d = pd.DataFrame()  # Intraday 1-min bars for SPX & VIX
        self.df_spx_vix_5d = pd.DataFrame()  # 5-day 5-min bars for SPX & VIX
        self.df_spx_vix_10d = pd.DataFrame() # 10-day 5-min bars for SPX & VIX
        self.df_spx_vix_1m = pd.DataFrame()  # 1-Month 30-min bars for SPX & VIX
        self.df_spx_vix_3m = pd.DataFrame()  # 3-Month 30-min bars for SPX & VIX
        self.df_spx_vix_6m = pd.DataFrame()  # 6-Month 30-min bars for SPX & VIX
        self.df_spx_vix_ytd = pd.DataFrame() # YTD daily bars for SPX & VIX
        self.df_spx_vix_1y = pd.DataFrame()  # Macro 1-year daily bars for SPX & VIX
        self.df_spx_vix_max = pd.DataFrame() # 2-Year daily bars for SPX & VIX

        # Historical datasets (NDX & VXN & Tech Vol Spread)
        self.df_spotvol_ndx = pd.DataFrame()
        self.df_ndx_vxn_1d = pd.DataFrame()  # Intraday 1-min bars for NDX & VXN
        self.df_ndx_vxn_5d = pd.DataFrame()  # 5-day 5-min bars for NDX & VXN
        self.df_ndx_vxn_10d = pd.DataFrame() # 10-day 5-min bars for NDX & VXN
        self.df_ndx_vxn_1m = pd.DataFrame()  # 1-Month 30-min bars for NDX & VXN
        self.df_ndx_vxn_3m = pd.DataFrame()  # 3-Month 30-min bars for NDX & VXN
        self.df_ndx_vxn_6m = pd.DataFrame()  # 6-Month 30-min bars for NDX & VXN
        self.df_ndx_vxn_ytd = pd.DataFrame() # YTD daily bars for NDX & VXN
        self.df_ndx_vxn_1y = pd.DataFrame()  # Macro 1-year daily bars for NDX & VXN
        self.df_ndx_vxn_max = pd.DataFrame() # 2-Year daily bars for NDX & VXN

        self.df_tech_vol_1d = pd.DataFrame() # 1-min bars for VXN - VIX & VXN / VIX
        self.df_tech_vol_5d = pd.DataFrame()
        self.df_tech_vol_10d = pd.DataFrame()
        self.df_tech_vol_1m = pd.DataFrame()
        self.df_tech_vol_3m = pd.DataFrame()
        self.df_tech_vol_6m = pd.DataFrame()
        self.df_tech_vol_ytd = pd.DataFrame()
        self.df_tech_vol_1y = pd.DataFrame()
        self.df_tech_vol_max = pd.DataFrame()

        # Combined daily dataset for historical slicing (SPX, VIX, VIX3M, NDX, VXN)
        self.df_daily = pd.DataFrame()

        # Model metrics (SPX / VIX)
        self.r_squared: float = 0.0
        self.slope: float = 0.0
        self.vol_slope: float = 0.0
        self.intercept: float = 0.0

        # Model metrics (NDX / VXN)
        self.ndx_r_squared: float = 0.0
        self.ndx_slope: float = 0.0
        self.ndx_vol_slope: float = 0.0
        self.ndx_intercept: float = 0.0

        # Reference closes (SPX / VIX / VIX3M / VIX9D / VIX1D / VVIX)
        self.latest_ref_date: Optional[str] = None
        self.latest_spx_close: float = 0.0
        self.latest_vix_close: float = 0.0
        self.latest_vix3m_close: float = 0.0
        self.latest_vix9d_close: float = 0.0
        self.latest_vix1d_close: float = 0.0
        self.latest_vvix_close: float = 0.0
        self.prior_spx_close: float = 0.0
        self.prior_vix_close: float = 0.0
        self.prior_vix3m_close: float = 0.0
        self.prior_vix9d_close: float = 0.0
        self.prior_vix1d_close: float = 0.0
        self.prior_vvix_close: float = 0.0
        self.prior_ratio_close: float = 0.0
        self.last_sess_x: float = 0.0
        self.last_sess_y: float = 0.0

        # Reference closes (NDX / VXN)
        self.latest_ndx_close: float = 0.0
        self.latest_vxn_close: float = 0.0
        self.prior_ndx_close: float = 0.0
        self.prior_vxn_close: float = 0.0
        self.prior_tech_spread_close: float = 0.0
        self.prior_tech_ratio_close: float = 0.0
        self.last_sess_ndx_x: float = 0.0
        self.last_sess_ndx_y: float = 0.0

        # Intraday stats (SPX / VIX / Term Structure)
        self.intraday_high_ratio: float = 0.0
        self.intraday_low_ratio: float = 0.0
        self.intraday_open_ratio: float = 0.0
        self.intraday_high_vvix: float = 0.0
        self.intraday_low_vvix: float = 0.0
        self.intraday_high_ratio_9d_30d: float = 0.0
        self.intraday_low_ratio_9d_30d: float = 0.0
        self.intraday_high_ratio_1d_9d: float = 0.0
        self.intraday_low_ratio_1d_9d: float = 0.0
        self.intraday_high_ratio_1d_30d: float = 0.0
        self.intraday_low_ratio_1d_30d: float = 0.0
        self.current_rolling_corr: float = -0.75
        self.corr_5d: float = -0.75
        self.corr_10d: float = -0.75
        self.corr_1m: float = -0.75
        self.corr_3m: float = -0.75
        self.corr_6m: float = -0.75
        self.corr_ytd: float = -0.75
        self.corr_1y: float = -0.75
        self.corr_max: float = -0.75

        # Intraday stats (NDX / VXN)
        self.current_rolling_corr_ndx: float = -0.75
        self.corr_5d_ndx: float = -0.75
        self.corr_10d_ndx: float = -0.75
        self.corr_1m_ndx: float = -0.75
        self.corr_3m_ndx: float = -0.75
        self.corr_6m_ndx: float = -0.75
        self.corr_ytd_ndx: float = -0.75
        self.corr_1y_ndx: float = -0.75
        self.corr_max_ndx: float = -0.75

        # Intraday stats (Tech Vol Spread & Ratio)
        self.active_session_date: Optional[str] = None
        self.tech_spread_low: float = 0.0
        self.tech_spread_high: float = 0.0
        self.tech_spread_open: float = 0.0
        self.tech_ratio_low: float = 0.0
        self.tech_ratio_high: float = 0.0
        self.hist_version: int = 0
        self.is_hydrating_deep_history: bool = False
        self.last_deep_hydration_ts: float = 0.0
        self.is_refreshing_history: bool = False
        self.cached_spx_2d_series: pd.Series = pd.Series(dtype=float, name='spx')

        # Fair VIX Models (Method 2: RV+VRP & Method 4: 60D Quadratic Drawdown)
        self.df_daily_ohlc = pd.DataFrame()
        self.fair_vix_spx: Dict[str, Any] = {}
        self.fair_vix_ndx: Dict[str, Any] = {}
        self.fair_vix_spx_next: Dict[str, Any] = {}
        self.fair_vix_ndx_next: Dict[str, Any] = {}
        self.vrp_mode: str = DEFAULT_VRP_MODE
        self.vrp_fixed_pts: float = DEFAULT_VRP_PTS
        self.fair_vix_blend: str = DEFAULT_FAIR_VIX_BLEND
        self.calendar_params: Dict[str, Any] = {}
        self.overvix_cal_mode: str = "raw"

        # Close-Only Swing Sentiment Divergence Parameters
        self.swing_div_min_days: int = DEFAULT_SWING_MIN_DAYS
        self.swing_div_max_days: int = DEFAULT_SWING_MAX_DAYS
        self.swing_div_min_vix_pts: float = DEFAULT_SWING_MIN_VIX_PTS
        self.swing_div_max_spot_dist_pct: float = DEFAULT_SWING_MAX_SPOT_DIST_PCT
        try:
            self.eq_delta_rotation_ring: Dict[str, Any] = load_equal_delta_ring()
        except Exception:
            self.eq_delta_rotation_ring = {}
        try:
            self.eq_delta_history: Dict[str, Any] = load_equal_delta_history()
        except Exception:
            self.eq_delta_history = {}

        # SPX Options Term Structure & Forward IV (FIV) Snapshot State
        self.opt_ts_snapshot: Optional[Dict[str, Any]] = None
        self.opt_ts_is_refreshing: bool = False
        self.opt_ts_last_refresh_ts: float = 0.0
        self.opt_ts_last_error: Optional[str] = None
        self.opt_ts_version: int = 0
        self.trades_version: int = 0
        self.is_auto_marking_trades: bool = False
        self.last_auto_mark_slot: str = ""
        self.last_auto_mark_ts: float = 0.0
        self.opt_ts_lock: Optional[asyncio.Lock] = None
        self.opt_ts_skew_lock: Optional[asyncio.Lock] = None
        self.opt_ts_skew_cache: Dict[Tuple[str, str], Tuple[float, Dict[str, Any]]] = {}
        self.tactical_backtest_cache: Optional[Dict[str, Any]] = None
        self.tactical_backtest_key: Optional[Any] = None
        self.tactical_vp_cache: Optional[Dict[str, Any]] = None
        self.tactical_vp_ts: float = 0.0
        self.tactical_vp_key: Optional[Any] = None
        try:
            _ts_hist = load_ts_history()
            if _ts_hist:
                _latest_k = sorted(_ts_hist.keys())[-1]
                if isinstance(_ts_hist.get(_latest_k), dict):
                    self.opt_ts_snapshot = _ts_hist[_latest_k]
        except Exception:
            pass

        # Active WebSockets
        self.active_websockets: List[WebSocket] = []

        self.load_user_config()

    def get_swing_config(self) -> Dict[str, Any]:
        return {
            "min_days": self.swing_div_min_days,
            "max_days": self.swing_div_max_days,
            "min_vix_pts": self.swing_div_min_vix_pts,
            "max_spot_dist_pct": self.swing_div_max_spot_dist_pct,
        }

    def load_user_config(self) -> None:
        """Load persisted user settings from disk, falling back cleanly to defaults."""
        if not os.path.exists(USER_CONFIG_PATH):
            return
        try:
            with open(USER_CONFIG_PATH, 'r', encoding='utf-8') as f:
                cfg = json.load(f)
            if not isinstance(cfg, dict):
                return
            if isinstance(cfg.get('spx_threshold_pts'), (int, float)):
                val = float(cfg['spx_threshold_pts'])
                if 0.5 <= val <= 10.0:
                    self.spx_threshold_pts = val
                    self.threshold_pts = val
            if isinstance(cfg.get('ndx_threshold_pts'), (int, float)):
                val = float(cfg['ndx_threshold_pts'])
                if 0.5 <= val <= 10.0:
                    self.ndx_threshold_pts = val
            if isinstance(cfg.get('window_days'), (int, float)):
                val = int(cfg['window_days'])
                if 20 <= val <= 252:
                    self.window_days = val
            if isinstance(cfg.get('interval'), (int, float)):
                val = float(cfg['interval'])
                if 0.2 <= val <= 30.0:
                    self.interval = val
            if cfg.get('vrp_mode') in ('auto', 'fixed'):
                self.vrp_mode = cfg['vrp_mode']
            if isinstance(cfg.get('vrp_fixed_pts'), (int, float)):
                val = float(cfg['vrp_fixed_pts'])
                if 0.0 <= val <= 15.0:
                    self.vrp_fixed_pts = val
            if cfg.get('fair_vix_blend') in ('equal', 'r2_weighted', 'pdv_only', 'quad_only'):
                self.fair_vix_blend = cfg['fair_vix_blend']
            if cfg.get('overvix_cal_mode') in ('raw', 'calendar_clean'):
                self.overvix_cal_mode = cfg['overvix_cal_mode']
            norm_swing = normalize_swing_config(
                min_days=cfg.get('swing_div_min_days', self.swing_div_min_days),
                max_days=cfg.get('swing_div_max_days', self.swing_div_max_days),
                min_vix_pts=cfg.get('swing_div_min_vix_pts', self.swing_div_min_vix_pts),
                max_spot_dist_pct=cfg.get('swing_div_max_spot_dist_pct', self.swing_div_max_spot_dist_pct),
            )
            self.swing_div_min_days = norm_swing["min_days"]
            self.swing_div_max_days = norm_swing["max_days"]
            self.swing_div_min_vix_pts = norm_swing["min_vix_pts"]
            self.swing_div_max_spot_dist_pct = norm_swing["max_spot_dist_pct"]
        except Exception as e:
            print(f"[Config Warning] Failed loading {USER_CONFIG_PATH}: {e}")

    def save_user_config(self) -> None:
        """Atomically persist user settings to disk so Settings modal changes survive restarts."""
        payload = {
            'spx_threshold_pts': self.spx_threshold_pts,
            'ndx_threshold_pts': self.ndx_threshold_pts,
            'window_days': self.window_days,
            'interval': self.interval,
            'vrp_mode': self.vrp_mode,
            'vrp_fixed_pts': self.vrp_fixed_pts,
            'fair_vix_blend': self.fair_vix_blend,
            'overvix_cal_mode': self.overvix_cal_mode,
            'swing_div_min_days': self.swing_div_min_days,
            'swing_div_max_days': self.swing_div_max_days,
            'swing_div_min_vix_pts': self.swing_div_min_vix_pts,
            'swing_div_max_spot_dist_pct': self.swing_div_max_spot_dist_pct,
        }
        try:
            os.makedirs(os.path.dirname(USER_CONFIG_PATH), exist_ok=True)
            tmp_path = USER_CONFIG_PATH + '.tmp'
            with open(tmp_path, 'w', encoding='utf-8') as f:
                json.dump(payload, f, indent=2)
            os.replace(tmp_path, USER_CONFIG_PATH)
        except Exception as e:
            print(f"[Config Warning] Failed saving {USER_CONFIG_PATH}: {e}")

state = DashboardState()


def get_current_price(ticker, fallback_price: float = 0.0):
    """
    Extract best available current price from an IBKR Ticker object.
    Prefers live trades (last), then marketPrice(), then bid/ask midpoint, then close.
    """
    if ticker is None:
        return fallback_price, "FALLBACK"

    if ticker.last is not None and not math.isnan(ticker.last) and ticker.last > 0:
        return ticker.last, "LIVE LAST"

    mkt = ticker.marketPrice()
    if mkt is not None and not math.isnan(mkt) and mkt > 0:
        return mkt, "LIVE MKT"

    if ticker.bid is not None and ticker.ask is not None:
        if not math.isnan(ticker.bid) and not math.isnan(ticker.ask) and ticker.bid > 0 and ticker.ask > 0:
            return (ticker.bid + ticker.ask) / 2.0, "LIVE MID"

    if ticker.close is not None and not math.isnan(ticker.close) and ticker.close > 0:
        return ticker.close, "CLOSE"

    return fallback_price, "HIST"


LIVE_TICK_SOURCES = ("LIVE LAST", "LIVE MKT", "LIVE MID")


def _format_bar_dt_et(dt_val) -> str:
    """Normalize an IBKR bar timestamp (datetime or date) to 'YYYY-MM-DD HH:MM' in US/Eastern."""
    if hasattr(dt_val, 'hour'):
        dt_obj = pd.to_datetime(dt_val)
        if dt_obj.tz is None:
            dt_obj = dt_obj.tz_localize('UTC')
        return dt_obj.tz_convert('America/New_York').strftime('%Y-%m-%d %H:%M')
    return str(dt_val)[:10]


def cancel_live_bar_streams():
    """Cancel any active keepUpToDate historical bar streams without raising on disconnect."""
    if state.ib is not None:
        for bars in list(state.live_bars.values()):
            try:
                if bars is not None:
                    state.ib.cancelHistoricalData(bars)
            except Exception:
                pass
    state.live_bars.clear()


async def subscribe_live_bar_streams(today_et: Optional[str] = None):
    """Subscribe keepUpToDate=True 1-min streams for RTH indices whose reqMktData ticker lacks live ticks."""
    if not state.ib or not state.ib.isConnected():
        return
    now_et = datetime.now(ET_TZ)
    today_str = today_et or now_et.strftime('%Y-%m-%d')
    cancel_live_bar_streams()
    state.live_bars_date = today_str

    specs = [
        ('spx', state.spx_contract, state.spx_ticker, state.latest_spx_close),
        ('vix', state.vix_contract, state.vix_ticker, state.latest_vix_close),
        ('vix3m', state.vix3m_contract, state.vix3m_ticker, state.latest_vix3m_close),
        ('vix9d', state.vix9d_contract, state.vix9d_ticker, state.latest_vix9d_close),
        ('vix1d', state.vix1d_contract, state.vix1d_ticker, state.latest_vix1d_close),
        ('vvix', state.vvix_contract, state.vvix_ticker, state.latest_vvix_close),
        ('ndx', state.ndx_contract, state.ndx_ticker, state.latest_ndx_close),
        ('vxn', state.vxn_contract, state.vxn_ticker, state.latest_vxn_close),
        ('cor1m', state.cor1m_contract, state.cor1m_ticker, state.cor1m_val or 0.0),
    ]
    targets = []
    for key, contract, ticker, fb in specs:
        if contract is None:
            continue
        _, src = get_current_price(ticker, fb)
        if src not in LIVE_TICK_SOURCES:
            targets.append((key, contract))

    if not targets:
        return

    results = await asyncio.gather(
        *[
            state.ib.reqHistoricalDataAsync(c, '', '300 S', '1 min', 'TRADES', True, 1, keepUpToDate=True)
            for _, c in targets
        ],
        return_exceptions=True
    )
    subscribed = []
    for (key, _), res in zip(targets, results):
        if isinstance(res, Exception) or not res:
            continue
        state.live_bars[key] = res
        subscribed.append(key.upper())
    if subscribed:
        print(f"[IBKR] Active keepUpToDate 1-min bar fallback streams: {', '.join(subscribed)}")


def resolve_live_price(key: str, ticker, fallback_price: float, df_1d: pd.DataFrame, col_name: str, today_et: str, is_live_rth: bool):
    """Resolve current price, falling back to today's keepUpToDate or 1-min bar when reqMktData has no live tick."""
    val, src = get_current_price(ticker, fallback_price)
    if not is_live_rth or src in LIVE_TICK_SOURCES:
        return val, src

    candidates = []
    bars = state.live_bars.get(key)
    if bars:
        try:
            last_bar = bars[-1]
            bar_val = float(last_bar.close)
            bar_dt = _format_bar_dt_et(last_bar.date)
            if bar_dt[:10] == today_et and math.isfinite(bar_val) and bar_val > 0:
                candidates.append((bar_dt, 1, bar_val, "LIVE BAR"))
        except Exception:
            pass

    if df_1d is not None and not df_1d.empty and col_name in df_1d.columns:
        try:
            df_dt = str(df_1d.index[-1])[:16]
            df_val = float(df_1d[col_name].iloc[-1])
            if df_dt[:10] == today_et and math.isfinite(df_val) and df_val > 0:
                candidates.append((df_dt, 0, df_val, "BAR 1M"))
        except Exception:
            pass

    if candidates:
        candidates.sort(key=lambda item: (item[0], item[1]))
        _, _, best_val, best_src = candidates[-1]
        return best_val, best_src

    return val, src


async def resolve_front_es_contract(ib_client) -> Optional[Any]:
    """Resolve and qualify the active front-month CME ES quarterly future, rolling <=2 days before expiry."""
    if Future is None or ib_client is None:
        return None
    try:
        details = await ib_client.reqContractDetailsAsync(Future(symbol='ES', exchange='CME', currency='USD'))
        if not details:
            return None
        today_et = datetime.now(ET_TZ).strftime('%Y-%m-%d')
        candidates = []
        for d in details:
            c = d.contract
            exp_raw = str(getattr(c, 'lastTradeDateOrContractMonth', '') or '')
            if len(exp_raw) < 8:
                continue
            exp_iso = f"{exp_raw[:4]}-{exp_raw[4:6]}-{exp_raw[6:8]}"
            mult = str(getattr(c, 'multiplier', '') or '')
            if mult and mult != '50':
                continue
            candidates.append((exp_iso, c))
        if not candidates:
            return None
        candidates.sort(key=lambda item: item[0])
        cutoff_iso = (pd.Timestamp(today_et) + pd.Timedelta(days=2)).strftime('%Y-%m-%d')
        chosen = None
        for exp_iso, c in candidates:
            if exp_iso >= cutoff_iso:
                chosen = c
                break
        if chosen is None:
            chosen = candidates[-1][1]
        await ib_client.qualifyContractsAsync(chosen)
        return chosen
    except Exception as e:
        print(f"[IBKR] Warning: Failed to resolve ES futures contract: {e}")
        return None


async def _qualify_rr_tenor_roles(
    ib_client,
    meta_roles: List[Tuple[str, str, int, str, Tuple[float, ...]]],
) -> Tuple[Dict[str, Dict[str, Any]], List[Tuple[str, str, int, str, Tuple[float, ...]]]]:
    """
    Qualify 3-leg (25Δ P/ATM/25Δ C) or 5-leg (+10Δ P/10Δ C) SPX smile tenors and subscribe via `reqMktData`
    (deduplicated by `conId`). Automatically retries nearest 25-pt / 50-pt strikes
    when an individual expiration lacks 5-pt or 25-pt wing strikes.
    """
    if not meta_roles or ib_client is None:
        return {}, meta_roles

    q_map: Dict[Tuple[str, float, str, str], Any] = {}
    q_map_fallback: Dict[Tuple[str, float, str], Any] = {}

    def _index_qualified(qualified_list):
        for qc in (qualified_list or []):
            if qc and getattr(qc, 'conId', 0):
                e_k = str(qc.lastTradeDateOrContractMonth)[:8]
                s_k = float(qc.strike)
                r_k = str(qc.right)
                tc_k = str(getattr(qc, 'tradingClass', '') or '')
                q_map[(e_k, s_k, r_k, tc_k)] = qc
                q_map_fallback.setdefault((e_k, s_k, r_k), qc)

    def _lookup(exp_s: str, strike_v: float, right: str, tc_r: str):
        return q_map.get((exp_s, float(strike_v), right, tc_r)) or q_map_fallback.get((exp_s, float(strike_v), right))

    def _unpack_strike_tuple(sk_tuple: Tuple[float, ...]) -> Tuple[float, float, float, Optional[float], Optional[float]]:
        if len(sk_tuple) >= 5:
            return sk_tuple[0], sk_tuple[1], sk_tuple[2], sk_tuple[3], sk_tuple[4]
        return sk_tuple[0], sk_tuple[1], sk_tuple[2], None, None

    opts_init = []
    seen_req = set()
    for _, exp_s, _, tc_r, sk_tuple in meta_roles:
        put_k, atm_k, call_k, put10_k, call10_k = _unpack_strike_tuple(sk_tuple)
        leg_list = [(put_k, 'P'), (atm_k, 'C'), (call_k, 'C')]
        if put10_k is not None and put10_k > 0:
            leg_list.append((put10_k, 'P'))
        if call10_k is not None and call10_k > 0:
            leg_list.append((call10_k, 'C'))
        for strike_v, right in leg_list:
            req_k = (exp_s, float(strike_v), right, tc_r)
            if req_k not in seen_req:
                seen_req.add(req_k)
                opts_init.append(Option('SPX', exp_s, float(strike_v), right, 'SMART', tradingClass=tc_r))

    if opts_init:
        _index_qualified(await ib_client.qualifyContractsAsync(*opts_init))

    retry_opts = []
    leg_candidates: Dict[Tuple[str, float, str, str], List[float]] = {}
    for _, exp_s, _, tc_r, sk_tuple in meta_roles:
        put_k, atm_k, call_k, put10_k, call10_k = _unpack_strike_tuple(sk_tuple)
        leg_list = [(put_k, 'P'), (atm_k, 'C'), (call_k, 'C')]
        if put10_k is not None and put10_k > 0:
            leg_list.append((put10_k, 'P'))
        if call10_k is not None and call10_k > 0:
            leg_list.append((call10_k, 'C'))
        for strike_v, right in leg_list:
            if _lookup(exp_s, strike_v, right, tc_r) is not None:
                continue
            cands: List[float] = []
            for g in (25.0, 50.0):
                snapped = float(round(float(strike_v) / g) * g)
                if abs(snapped - float(strike_v)) > 1e-6 and snapped not in cands:
                    cands.append(snapped)
            leg_candidates[(exp_s, float(strike_v), right, tc_r)] = cands
            for cs in cands:
                req_k = (exp_s, cs, right, tc_r)
                if req_k not in seen_req:
                    seen_req.add(req_k)
                    retry_opts.append(Option('SPX', exp_s, cs, right, 'SMART', tradingClass=tc_r))

    if retry_opts:
        _index_qualified(await ib_client.qualifyContractsAsync(*retry_opts))

    tickers_by_conid: Dict[int, Any] = {}
    def _sub_opt(contract_obj):
        if not contract_obj:
            return None
        cid = getattr(contract_obj, 'conId', None)
        if cid and cid in tickers_by_conid:
            return tickers_by_conid[cid]
        t_obj = ib_client.reqMktData(contract_obj, '106', False, False)
        if cid:
            tickers_by_conid[cid] = t_obj
        return t_obj

    new_tenors: Dict[str, Dict[str, Any]] = {}
    resolved_meta: List[Tuple[str, str, int, str, Tuple[float, ...]]] = []
    for role, exp_s, dte_v, tc_r, sk_tuple in meta_roles:
        put_k, atm_k, call_k, put10_k, call10_k = _unpack_strike_tuple(sk_tuple)

        def _resolve_leg(orig_k: float, right: str) -> Tuple[Optional[Any], float]:
            c_obj = _lookup(exp_s, orig_k, right, tc_r)
            if c_obj is not None:
                return c_obj, float(getattr(c_obj, 'strike', orig_k))
            for cs in leg_candidates.get((exp_s, float(orig_k), right, tc_r), []):
                c_obj = _lookup(exp_s, cs, right, tc_r)
                if c_obj is not None:
                    return c_obj, float(getattr(c_obj, 'strike', cs))
            return None, float(orig_k)

        pc, eff_put_k = _resolve_leg(put_k, 'P')
        ac, eff_atm_k = _resolve_leg(atm_k, 'C')
        cc, eff_call_k = _resolve_leg(call_k, 'C')

        p10c, eff_put10_k = (None, None)
        if put10_k is not None and put10_k > 0:
            p10c_obj, k10p = _resolve_leg(put10_k, 'P')
            if p10c_obj is not None and k10p < eff_put_k:
                p10c, eff_put10_k = p10c_obj, k10p

        c10c, eff_call10_k = (None, None)
        if call10_k is not None and call10_k > 0:
            c10c_obj, k10c = _resolve_leg(call10_k, 'C')
            if c10c_obj is not None and k10c > eff_call_k:
                c10c, eff_call10_k = c10c_obj, k10c

        if len(sk_tuple) >= 5:
            resolved_meta.append((role, exp_s, dte_v, tc_r, (eff_put_k, eff_atm_k, eff_call_k, eff_put10_k or put10_k, eff_call10_k or call10_k)))
        else:
            resolved_meta.append((role, exp_s, dte_v, tc_r, (eff_put_k, eff_atm_k, eff_call_k)))

        if pc and cc:
            new_tenors[role] = {
                "exp": exp_s,
                "dte": dte_v,
                "trading_class": tc_r,
                "strikes": (eff_put_k, eff_atm_k, eff_call_k),
                "strikes_10d": (eff_put10_k, eff_call10_k),
                "put_contract": pc,
                "atm_contract": ac,
                "call_contract": cc,
                "put10_contract": p10c,
                "call10_contract": c10c,
                "put_ticker": _sub_opt(pc),
                "atm_ticker": _sub_opt(ac),
                "call_ticker": _sub_opt(cc),
                "put10_ticker": _sub_opt(p10c),
                "call10_ticker": _sub_opt(c10c),
            }

    return new_tenors, resolved_meta


def _compute_short_dte_t_yr(exp_str: str, dte_val: Optional[int], tc: str, now_et: datetime) -> Optional[float]:
    """Compute exact year-fraction T for short-dated (<= 7 DTE) options using US/Eastern settlement time."""
    if dte_val is None or int(dte_val) > 7 or not exp_str or len(exp_str) < 8:
        return None
    try:
        exp_d = datetime.strptime(exp_str[:8], "%Y%m%d").date()
        settle_dt = datetime.combine(exp_d, dtime(9, 30) if tc == "SPX" else dtime(16, 0), tzinfo=ET_TZ)
        return max(0.25 / 365.0, (settle_dt - now_et).total_seconds() / (365.0 * 86400.0))
    except Exception:
        return None


def _spx_strike_step(exp_str: str, dte_days: Optional[int], trading_class: str, is_far_wing: bool = False) -> float:
    """
    Return the Cboe-listed strike increment for an SPX/SPXW expiration so IBKR contract
    qualification avoids Error 200 on non-existent 5-pt strikes.
    - SPXW <= 14 DTE: 5-pt strikes (including 10Δ wings)
    - SPXW Friday or EOM <= 45 DTE: 5-pt strikes near/25Δ (25-pt for far 10Δ wings > 14D)
    - All Mon-Thu SPXW > 14 DTE, any SPXW > 45 DTE, or standard SPX <= 95 DTE: 25-pt
    """
    tc_up = str(trading_class or "SPX").upper()
    dte_v = int(dte_days) if dte_days is not None else 30
    if tc_up != "SPXW":
        return 25.0
    if dte_v <= 14:
        return 5.0
    if is_far_wing:
        return 25.0
    if dte_v <= 45 and exp_str and len(exp_str) >= 8:
        try:
            exp_d = datetime.strptime(exp_str[:8], "%Y%m%d").date()
            next_bday = exp_d + timedelta(days=(1 if exp_d.weekday() < 4 else (7 - exp_d.weekday())))
            is_eom = (next_bday.month != exp_d.month)
            is_fri = (exp_d.weekday() == 4)
            if is_fri or is_eom:
                return 5.0
        except Exception:
            pass
    return 25.0


async def _refine_rr_tenors_from_live_greeks(ib_client, wait_sec: float = 3.5) -> None:
    """
    Wait briefly for live IBKR option modelGreeks after initial subscription/recalibration,
    then re-target any tenor whose Put/Call/ATM delta drifted (> 0.012 wings / > 0.015 ATM)
    using actual wing IVs, implied forward, and strict keep-closer leg merging.
    """
    if ib_client is None or not state.spx_rr_tenors:
        return

    def _read_greeks(ticker):
        if not ticker:
            return None, None
        mg = getattr(ticker, "modelGreeks", None)
        if not mg:
            return None, None
        iv = mg.impliedVol * 100.0 if (mg.impliedVol and not math.isnan(mg.impliedVol) and mg.impliedVol > 0) else None
        dl = float(mg.delta) if (mg.delta is not None and not math.isnan(mg.delta)) else None
        return iv, dl

    steps = max(1, int(wait_sec / 0.5))
    for _ in range(steps):
        await asyncio.sleep(0.5)
        all_ready = True
        for t_info in state.spx_rr_tenors.values():
            piv, pdl = _read_greeks(t_info.get("put_ticker"))
            civ, cdl = _read_greeks(t_info.get("call_ticker"))
            if piv is None or pdl is None or civ is None or cdl is None:
                all_ready = False
                break
        if all_ready:
            break

    if not ib_client.isConnected():
        return

    spot_ref = state.spx_rr_ref_spot or state.latest_spx_close or 7200.0
    spx_curr, _ = get_current_price(state.spx_ticker, spot_ref)
    if spx_curr and spx_curr > 0 and state.spx_rr_ref_mode == "live_spot":
        spot_ref = spx_curr

    now_et = datetime.now(ET_TZ)
    roles_to_update: List[Tuple[str, str, int, str, Tuple[float, ...]]] = []
    for role in ("d1", "d9", "near", "far", "d90"):
        t_info = state.spx_rr_tenors.get(role)
        if not t_info:
            continue
        p_iv, p_del = _read_greeks(t_info.get("put_ticker"))
        a_iv, a_del = _read_greeks(t_info.get("atm_ticker"))
        c_iv, c_del = _read_greeks(t_info.get("call_ticker"))
        p10_iv, p10_del = _read_greeks(t_info.get("put10_ticker"))
        c10_iv, c10_del = _read_greeks(t_info.get("call10_ticker"))
        if p_del is None or c_del is None or p_iv is None or c_iv is None:
            continue
        put_drifted = abs(p_del + 0.25) > 0.012
        call_drifted = abs(c_del - 0.25) > 0.012
        atm_drifted = a_del is not None and abs(a_del - 0.50) > 0.015
        put10_drifted = p10_del is not None and abs(p10_del + 0.10) > 0.020
        call10_drifted = c10_del is not None and abs(c10_del - 0.10) > 0.020
        if not (put_drifted or call_drifted or atm_drifted or put10_drifted or call10_drifted):
            continue

        strikes = t_info.get("strikes") or (None, None, None)
        if len(strikes) != 3 or not all(strikes):
            continue
        strikes_10d = t_info.get("strikes_10d") or (None, None)
        tc_role = t_info.get("trading_class", "SPX")
        exp_r = str(t_info.get("exp") or "")
        dte_r = int(t_info.get("dte") or 30)
        t_yr_ovr = _compute_short_dte_t_yr(exp_r, dte_r, tc_role, now_et)

        r_strikes = state.spx_rr_spxw_strikes if (tc_role == "SPXW" and state.spx_rr_spxw_strikes) else state.spx_rr_chain_strikes
        r_step = _spx_strike_step(exp_r, dte_r, tc_role, is_far_wing=False)
        r_step_10d = _spx_strike_step(exp_r, dte_r, tc_role, is_far_wing=True)
        refined = refine_25d_strikes_from_greeks(
            spot=spot_ref,
            dte=dte_r,
            put_iv=p_iv,
            atm_iv=a_iv,
            call_iv=c_iv,
            put_strike=strikes[0],
            atm_strike=strikes[1],
            call_strike=strikes[2],
            put_delta=p_del,
            atm_delta=a_del,
            call_delta=c_del,
            available_strikes=r_strikes,
            step=r_step,
            t_yr_override=t_yr_ovr,
        )
        tight = suggest_tighter_25d_strikes(
            put_strike=float(strikes[0]),
            atm_strike=float(strikes[1]),
            call_strike=float(strikes[2]),
            put_delta=p_del,
            atm_delta=a_del,
            call_delta=c_del,
            refined_strikes=refined,
            step=r_step,
            available_strikes=r_strikes,
            wing_tol=0.012,
            atm_tol=0.015,
        )
        new_p10_k, new_c10_k = strikes_10d[0], strikes_10d[1]
        if put10_drifted or call10_drifted or (strikes_10d[0] is None or strikes_10d[1] is None):
            est_p10_k, est_c10_k = compute_10d_wing_strikes(
                spot=spot_ref,
                vol_pct=a_iv or 20.0,
                dte=dte_r,
                put25_strike=float(tight[0]),
                call25_strike=float(tight[2]),
                available_strikes=r_strikes,
                step=r_step_10d,
                put25_vol_pct=p_iv,
                call25_vol_pct=c_iv,
                put10_vol_pct=p10_iv,
                call10_vol_pct=c10_iv,
                t_yr_override=t_yr_ovr,
            )
            if put10_drifted or new_p10_k is None:
                new_p10_k = est_p10_k
            if call10_drifted or new_c10_k is None:
                new_c10_k = est_c10_k

        old_5 = (float(strikes[0]), float(strikes[1]), float(strikes[2]), strikes_10d[0], strikes_10d[1])
        new_5 = (float(tight[0]), float(tight[1]), float(tight[2]), new_p10_k, new_c10_k)
        if new_5 != old_5:
            roles_to_update.append((role, exp_r, dte_r, tc_role, new_5))

    if not roles_to_update:
        return

    try:
        updated_tenors, resolved_meta = await _qualify_rr_tenor_roles(ib_client, roles_to_update)
    except Exception as e:
        print(f" [30D Surface] Auto-refine warning: {e}")
        return

    if not updated_tenors:
        return

    # Briefly wait for new contracts' modelGreeks so keep-closer comparison only swaps when delta actually improves
    for _ in range(4):
        await asyncio.sleep(0.5)
        all_new_ready = True
        for nt in updated_tenors.values():
            for tk in ("put_ticker", "atm_ticker", "call_ticker", "put10_ticker", "call10_ticker"):
                _, dl = _read_greeks(nt.get(tk))
                if nt.get(tk) is not None and dl is None:
                    all_new_ready = False
                    break
            if not all_new_ready:
                break
        if all_new_ready:
            break

    candidate_unused = []
    merged_roles = set()
    for r, new_t in updated_tenors.items():
        old_t = state.spx_rr_tenors.get(r) or {}
        old_strikes = old_t.get("strikes") or (None, None, None)
        new_strikes = new_t.get("strikes") or (None, None, None)
        if len(old_strikes) != 3 or len(new_strikes) != 3:
            for ck in ("put_contract", "atm_contract", "call_contract", "put10_contract", "call10_contract"):
                if old_t.get(ck):
                    candidate_unused.append(old_t[ck])
            state.spx_rr_tenors[r] = new_t
            state.spx_rr_tenor_cache.pop(r, None)
            merged_roles.add(r)
            continue

        chosen_legs = {}
        for idx, (leg_name, target_del) in enumerate((("put", -0.25), ("atm", 0.50), ("call", 0.25))):
            ck, tk = f"{leg_name}_contract", f"{leg_name}_ticker"
            old_iv, old_del = _read_greeks(old_t.get(tk))
            new_iv, new_del = _read_greeks(new_t.get(tk))
            old_k, new_k = float(old_strikes[idx]), float(new_strikes[idx])
            take_new = False
            if abs(new_k - old_k) < 1e-6:
                take_new = True
            elif new_iv is not None and new_del is not None:
                if old_del is None or abs(new_del - target_del) <= abs(old_del - target_del):
                    take_new = True
            chosen_legs[leg_name] = {
                "contract": new_t.get(ck) if take_new else old_t.get(ck),
                "ticker": new_t.get(tk) if take_new else old_t.get(tk),
                "strike": new_k if take_new else old_k,
                "discarded": old_t.get(ck) if take_new else new_t.get(ck),
            }

        # Preserve strict put < atm < call strike ordering
        if chosen_legs["put"]["strike"] >= chosen_legs["atm"]["strike"]:
            chosen_legs["put"] = {"contract": old_t.get("put_contract"), "ticker": old_t.get("put_ticker"), "strike": float(old_strikes[0]), "discarded": new_t.get("put_contract")}
        if chosen_legs["call"]["strike"] <= chosen_legs["atm"]["strike"]:
            chosen_legs["call"] = {"contract": old_t.get("call_contract"), "ticker": old_t.get("call_ticker"), "strike": float(old_strikes[2]), "discarded": new_t.get("call_contract")}

        old_10 = old_t.get("strikes_10d") or (None, None)
        new_10 = new_t.get("strikes_10d") or (None, None)
        for idx10, (leg10, target10, cmp_bound, is_put10) in enumerate((
            ("put10", -0.10, chosen_legs["put"]["strike"], True),
            ("call10", 0.10, chosen_legs["call"]["strike"], False),
        )):
            ck, tk = f"{leg10}_contract", f"{leg10}_ticker"
            old_k10, new_k10 = old_10[idx10], new_10[idx10]
            old_iv10, old_del10 = _read_greeks(old_t.get(tk))
            new_iv10, new_del10 = _read_greeks(new_t.get(tk))
            take_new = False
            if new_k10 is not None and (old_k10 is None or abs(float(new_k10) - float(old_k10)) < 1e-6):
                take_new = True
            elif new_k10 is not None and new_iv10 is not None and new_del10 is not None:
                if old_del10 is None or abs(new_del10 - target10) <= abs(old_del10 - target10):
                    take_new = True
            sel_c = new_t.get(ck) if take_new else old_t.get(ck)
            sel_t = new_t.get(tk) if take_new else old_t.get(tk)
            sel_k = new_k10 if take_new else old_k10
            disc_c = old_t.get(ck) if take_new else new_t.get(ck)
            # Enforce put10 < put25 and call10 > call25
            if sel_k is not None and ((is_put10 and float(sel_k) >= cmp_bound) or ((not is_put10) and float(sel_k) <= cmp_bound)):
                sel_c, sel_t, sel_k = old_t.get(ck), old_t.get(tk), old_k10
                disc_c = new_t.get(ck)
            chosen_legs[leg10] = {"contract": sel_c, "ticker": sel_t, "strike": sel_k, "discarded": disc_c}

        merged_t = {
            **new_t,
            "strikes": (chosen_legs["put"]["strike"], chosen_legs["atm"]["strike"], chosen_legs["call"]["strike"]),
            "strikes_10d": (chosen_legs["put10"]["strike"], chosen_legs["call10"]["strike"]),
            "put_contract": chosen_legs["put"]["contract"],
            "atm_contract": chosen_legs["atm"]["contract"],
            "call_contract": chosen_legs["call"]["contract"],
            "put10_contract": chosen_legs["put10"]["contract"],
            "call10_contract": chosen_legs["call10"]["contract"],
            "put_ticker": chosen_legs["put"]["ticker"],
            "atm_ticker": chosen_legs["atm"]["ticker"],
            "call_ticker": chosen_legs["call"]["ticker"],
            "put10_ticker": chosen_legs["put10"]["ticker"],
            "call10_ticker": chosen_legs["call10"]["ticker"],
        }
        state.spx_rr_tenors[r] = merged_t
        state.spx_rr_tenor_cache.pop(r, None)
        merged_roles.add(r)
        for leg_name in ("put", "atm", "call", "put10", "call10"):
            if chosen_legs[leg_name]["discarded"]:
                candidate_unused.append(chosen_legs[leg_name]["discarded"])

    active_cids = set()
    for t_info in state.spx_rr_tenors.values():
        for ck in ("put_contract", "atm_contract", "call_contract", "put10_contract", "call10_contract"):
            cid = getattr(t_info.get(ck), "conId", None)
            if cid:
                active_cids.add(cid)

    cancelled_cids = set()
    for c_obj in candidate_unused:
        cid = getattr(c_obj, "conId", None)
        if cid and cid not in active_cids and cid not in cancelled_cids:
            cancelled_cids.add(cid)
            try:
                ib_client.cancelMktData(c_obj)
            except Exception:
                pass

    role_tags = {"d1": "1D", "d9": "9D", "near": "T1", "far": "T2", "d90": "90D"}
    parts = [
        f"{role_tags.get(r, r)} ({state.spx_rr_tenors[r]['exp']}, {state.spx_rr_tenors[r]['dte']}d): "
        f"P{state.spx_rr_tenors[r]['strikes'][0]:.0f}/A{state.spx_rr_tenors[r]['strikes'][1]:.0f}/C{state.spx_rr_tenors[r]['strikes'][2]:.0f}"
        for r in merged_roles if r in state.spx_rr_tenors
    ]
    if parts:
        print(f" [30D Surface] Auto-refined from live Greeks: {' | '.join(parts)}")


def _get_protected_option_subscriptions() -> Tuple[set, Dict[int, Any]]:
    """Collect active persistent option conIds and ticker objects so on-demand fetches never cancel them."""
    protected_con_ids = set()
    tickers_by_conid: Dict[int, Any] = {}
    for t_info in (state.spx_rr_tenors or {}).values():
        for ck, tk in (
            ("put_contract", "put_ticker"),
            ("atm_contract", "atm_ticker"),
            ("call_contract", "call_ticker"),
            ("put10_contract", "put10_ticker"),
            ("call10_contract", "call10_ticker"),
        ):
            cid = getattr(t_info.get(ck), "conId", None)
            if cid:
                protected_con_ids.add(cid)
                if t_info.get(tk) is not None:
                    tickers_by_conid[cid] = t_info.get(tk)
    for c_obj, t_obj in (
        (state.spx_4m_rr_call_contract, state.spx_4m_rr_call_ticker),
        (state.spx_4m_rr_put_contract, state.spx_4m_rr_put_ticker),
    ):
        cid = getattr(c_obj, "conId", None)
        if cid:
            protected_con_ids.add(cid)
            if t_obj is not None:
                tickers_by_conid[cid] = t_obj
    return protected_con_ids, tickers_by_conid


def _resolve_live_spx_ref_spot() -> Tuple[float, str]:
    """Resolve current SPX spot using RTH SPX -> GTH synthetic SPX -> option undPrice -> cached SPX close."""
    now_et = datetime.now(ET_TZ)
    win_cur = classify_market_window(now_et)
    spot_ref, spot_src = get_current_price(state.spx_ticker, state.latest_spx_close or 7200.0)
    if not win_cur.get("is_rth_window") or spot_src not in LIVE_TICK_SOURCES:
        es_px, es_src = get_current_price(state.es_ticker, 0.0) if state.es_ticker else (0.0, "NONE")
        if es_px and es_px > 0 and es_src in LIVE_TICK_SOURCES and state.es_spx_basis is not None:
            spot_ref = round(float(es_px) - float(state.es_spx_basis), 2)
            spot_src = "GTH_SYN_SPX"
        else:
            for t_info in (state.spx_rr_tenors or {}).values():
                atm_t = t_info.get("atm_ticker")
                mg = getattr(atm_t, "modelGreeks", None) if atm_t else None
                und_p = getattr(mg, "undPrice", None) if mg else None
                if und_p and not math.isnan(und_p) and und_p > 1000.0:
                    spot_ref = round(float(und_p), 2)
                    spot_src = "OPT_UND_PRICE"
                    break
    if not spot_ref or spot_ref <= 0:
        spot_ref = float(state.latest_spx_close or 7200.0)
    return float(spot_ref), str(spot_src or "CLOSE")


def _extract_opt_quote_and_iv(
    ticker,
    spot: float,
    strike: float,
    t_cal: float,
    fallback_iv_source: str = "modelGreeks",
    right: str = "C",
) -> Tuple[Optional[float], Optional[float], Optional[float], Optional[float], Optional[float], Optional[str]]:
    """
    Extract (iv_pct, bid, ask, mid, delta, iv_source) from an IBKR option ticker.
    Checks modelGreeks -> lastGreeks -> bid/askGreeks average -> Black-Scholes inversion from mid/last/close.
    """
    if ticker is None:
        return None, None, None, None, None, None

    def _valid_num(val) -> Optional[float]:
        if val is None:
            return None
        try:
            f = float(val)
            return None if math.isnan(f) else f
        except (TypeError, ValueError):
            return None

    bid = _valid_num(getattr(ticker, "bid", None))
    ask = _valid_num(getattr(ticker, "ask", None))
    bid = bid if (bid is not None and bid > 0) else None
    ask = ask if (ask is not None and ask > 0) else None

    mid = None
    has_two_sided = False
    if bid is not None and ask is not None and ask >= bid:
        mid = round((bid + ask) / 2.0, 2)
        has_two_sided = mid > 0
    else:
        mp = None
        try:
            mp = _valid_num(ticker.marketPrice())
        except Exception:
            mp = None
        if mp is not None and mp > 0:
            mid = round(mp, 2)
        else:
            last_p = _valid_num(getattr(ticker, "last", None))
            close_p = _valid_num(getattr(ticker, "close", None))
            if last_p is not None and last_p > 0:
                mid = round(last_p, 2)
            elif close_p is not None and close_p > 0:
                mid = round(close_p, 2)
            else:
                mg_px = _valid_num(getattr(getattr(ticker, "modelGreeks", None), "optPrice", None))
                if mg_px is not None and mg_px > 0:
                    mid = round(mg_px, 2)

    iv_pct = None
    delta_val = None
    iv_src = None
    right_u = str(right or "C").upper()

    mg = getattr(ticker, "modelGreeks", None)
    mg_und = _valid_num(getattr(mg, "undPrice", None)) if mg is not None else None
    mg_stale = bool(has_two_sided and spot and spot > 0 and mg_und is not None and mg_und > 100.0 and abs(mg_und - float(spot)) > 2.5)
    mg_fallback_iv = None
    mg_fallback_del = None
    if mg is not None:
        m_iv = _valid_num(getattr(mg, "impliedVol", None))
        if m_iv is not None and 0.005 <= m_iv <= 3.0:
            mg_fallback_iv = round(m_iv * 100.0, 2)
            if not mg_stale:
                iv_pct = mg_fallback_iv
                iv_src = fallback_iv_source
        m_del = _valid_num(getattr(mg, "delta", None))
        if m_del is not None and -1.0 <= m_del <= 1.0:
            mg_fallback_del = round(m_del, 3)
            if not mg_stale:
                delta_val = mg_fallback_del

    if iv_pct is None and not mg_stale:
        lg = getattr(ticker, "lastGreeks", None)
        lg_und = _valid_num(getattr(lg, "undPrice", None)) if lg is not None else None
        lg_stale = bool(has_two_sided and spot and spot > 0 and lg_und is not None and lg_und > 100.0 and abs(lg_und - float(spot)) > 2.5)
        if lg is not None and not lg_stale:
            l_iv = _valid_num(getattr(lg, "impliedVol", None))
            if l_iv is not None and 0.005 <= l_iv <= 3.0:
                iv_pct = round(l_iv * 100.0, 2)
                iv_src = "lastGreeks"
            if delta_val is None:
                l_del = _valid_num(getattr(lg, "delta", None))
                if l_del is not None and -1.0 <= l_del <= 1.0:
                    delta_val = round(l_del, 3)

    if iv_pct is None and not mg_stale:
        bg = getattr(ticker, "bidGreeks", None)
        ag = getattr(ticker, "askGreeks", None)
        b_iv = _valid_num(getattr(bg, "impliedVol", None)) if bg else None
        a_iv = _valid_num(getattr(ag, "impliedVol", None)) if ag else None
        valid_side_ivs = [v for v in (b_iv, a_iv) if v is not None and 0.005 <= v <= 3.0]
        if valid_side_ivs:
            iv_pct = round((sum(valid_side_ivs) / len(valid_side_ivs)) * 100.0, 2)
            iv_src = "bidAskGreeks"

    if iv_pct is None and mid is not None and mid > 0 and spot > 0 and t_cal > 0:
        bs_iv = (
            bs_implied_vol_put(mid, spot, strike, t_cal)
            if right_u == "P"
            else bs_implied_vol_call(mid, spot, strike, t_cal)
        )
        if bs_iv is not None and 1.0 <= bs_iv <= 200.0:
            iv_pct = round(bs_iv, 2)
            iv_src = "bs_mid"

    if iv_pct is None and mg_fallback_iv is not None:
        iv_pct = mg_fallback_iv
        iv_src = "modelGreeks_stale" if mg_stale else fallback_iv_source

    if delta_val is None and iv_pct is not None and iv_pct > 0 and spot > 0 and strike > 0 and t_cal > 0:
        try:
            sig = float(iv_pct) / 100.0
            sqrt_t = math.sqrt(float(t_cal))
            d1 = (math.log(float(spot) / float(strike)) + (DEFAULT_RF_RATE - DEFAULT_DIV_YIELD + 0.5 * sig * sig) * float(t_cal)) / (sig * sqrt_t)
            nd1 = float(stats.norm.cdf(d1))
            df_q = math.exp(-DEFAULT_DIV_YIELD * float(t_cal))
            delta_val = round(df_q * (nd1 - 1.0 if right_u == "P" else nd1), 3)
        except Exception:
            pass

    if delta_val is None and mg_fallback_del is not None:
        delta_val = mg_fallback_del

    return iv_pct, bid, ask, mid, delta_val, iv_src


async def fetch_spx_option_term_structure(ib_client, max_dte: int = 150) -> Optional[Dict[str, Any]]:
    """
    Fetch a full SPX/SPXW ATM Option Term Structure & Forward Volatility (FIV) snapshot in controlled batches
    (max 20 temporary lines per batch, always keeping total active IBKR lines safely under 100).
    """
    if state.opt_ts_lock is None:
        state.opt_ts_lock = asyncio.Lock()

    if state.opt_ts_lock.locked():
        return state.opt_ts_snapshot

    async with state.opt_ts_lock:
        if not ib_client or not ib_client.isConnected() or not state.spx_contract or not state.spx_contract.conId:
            state.opt_ts_last_error = "IBKR is offline or SPX contract is not qualified."
            return state.opt_ts_snapshot

        t_start = time.time()
        state.opt_ts_is_refreshing = True
        state.opt_ts_last_error = None
        try:
            chains = await ib_client.reqSecDefOptParamsAsync('SPX', '', 'IND', state.spx_contract.conId)
            spxw_chain = next((c for c in chains if c.exchange in ('SMART', 'CBOE') and c.tradingClass == 'SPXW'), None)
            spx_chain = next((c for c in chains if c.exchange in ('SMART', 'CBOE') and c.tradingClass == 'SPX'), None)
            if not spxw_chain and not spx_chain and chains:
                spx_chain = chains[0]

            spxw_exps = list(spxw_chain.expirations) if spxw_chain and spxw_chain.expirations else []
            spx_exps = list(spx_chain.expirations) if spx_chain and spx_chain.expirations else []
            spxw_strikes = sorted({float(k) for k in ((spxw_chain.strikes if spxw_chain else []) or []) if k and float(k) > 0})
            spx_strikes = sorted({float(k) for k in ((spx_chain.strikes if spx_chain else []) or []) if k and float(k) > 0})

            now_et = datetime.now(ET_TZ)
            win_cur = classify_market_window(now_et)
            spot_ref, spot_src = _resolve_live_spx_ref_spot()

            exp_metas = select_term_structure_expirations(spxw_exps, spx_exps, now_et, max_dte=max_dte)
            if not exp_metas:
                state.opt_ts_last_error = "No listed SPX/SPXW expirations found within horizon."
                return state.opt_ts_snapshot

            # Protect existing live option subscriptions so we never cancel them
            protected_con_ids, _ = _get_protected_option_subscriptions()
            reusable_by_key: Dict[Tuple[str, float, str], Any] = {}
            for t_info in (state.spx_rr_tenors or {}).values():
                exp_r = str(t_info.get("exp") or "")
                tc_r = str(t_info.get("trading_class") or "")
                strikes_r = t_info.get("strikes") or (None, None, None)
                atm_tick_r = t_info.get("atm_ticker")
                if exp_r and tc_r and strikes_r[1] and atm_tick_r is not None:
                    reusable_by_key[(exp_r, float(strikes_r[1]), tc_r)] = atm_tick_r

            # Plan primary forward-bracketing strike pairs (k_lo <= fwd <= k_hi) for linear ATM IV interpolation
            spx_exps_set = set(str(x).strip()[:8] for x in spx_exps)
            expiry_plans: List[Dict[str, Any]] = []
            primary_leg_keys: Dict[Tuple[str, float, str], float] = {}  # key -> t_cal

            for em in exp_metas:
                tc_e = em["trading_class"]
                strikes_e = spxw_strikes if (tc_e == "SPXW" and spxw_strikes) else (spx_strikes or spxw_strikes)
                if tc_e == "SPXW":
                    exp_d_e = datetime.strptime(em["iso_date"], "%Y-%m-%d").date()
                    next_bday_e = exp_d_e + timedelta(days=(1 if exp_d_e.weekday() < 4 else (7 - exp_d_e.weekday())))
                    is_eom_e = (next_bday_e.month != exp_d_e.month)
                    is_fri_e = (exp_d_e.weekday() == 4)
                    # Cboe only lists 5-pt strikes on near-term (<=14D) or Friday/EOM SPXW expiries <=45D;
                    # all Mon-Thu >14D and any SPXW >45D only guarantee 25-pt increments (avoid Error 200).
                    step_e = 5.0 if (em["dte_days"] <= 14 or ((is_fri_e or is_eom_e) and em["dte_days"] <= 45)) else 25.0
                else:
                    step_e = 25.0
                fwd, k_lo, k_hi = select_bracketing_strikes(spot_ref, em["t_cal"], strikes_e, step=step_e)
                expiry_plans.append({
                    "em": em,
                    "fwd": fwd,
                    "tc": tc_e,
                    "step": step_e,
                    "strikes_pool": strikes_e,
                    "primary_pair": (k_lo, k_hi),
                    "fallback_pairs": [],
                })
                for k_leg in ({k_lo, k_hi}):
                    lkey = (em["exp"], float(k_leg), tc_e)
                    if lkey not in reusable_by_key:
                        primary_leg_keys[lkey] = em["t_cal"]

            qualified_map: Dict[Tuple[str, float, str], Any] = {}

            async def _qualify_leg_keys(keys_iterable: Iterable[Tuple[str, float, str]]) -> None:
                req_objs = [
                    Option('SPX', e_s, float(k_s), 'C', 'SMART', currency='USD', tradingClass=tc_s)
                    for (e_s, k_s, tc_s) in keys_iterable
                    if (e_s, float(k_s), tc_s) not in qualified_map and (e_s, float(k_s), tc_s) not in reusable_by_key
                ]
                for q_start in range(0, len(req_objs), 25):
                    if not ib_client.isConnected():
                        break
                    chunk = req_objs[q_start:q_start + 25]
                    try:
                        q_res = await asyncio.wait_for(ib_client.qualifyContractsAsync(*chunk), timeout=8.0)
                    except Exception as qe:
                        print(f" [SPX Term Structure] Qualify batch warning: {qe}")
                        q_res = []
                    for qc in (q_res or []):
                        if qc and getattr(qc, "conId", None):
                            exp_q = str(getattr(qc, "lastTradeDateOrContractMonth", "") or "")[:8]
                            str_q = float(getattr(qc, "strike", 0) or 0)
                            tc_q = str(getattr(qc, "tradingClass", "") or "")
                            qualified_map[(exp_q, str_q, tc_q)] = qc

            # Batch-qualify primary legs, then enqueue 25-pt / SPX AM fallback brackets for any 5-pt-only misses
            await _qualify_leg_keys(primary_leg_keys.keys())

            fallback_leg_keys: Dict[Tuple[str, float, str], float] = {}
            for plan in expiry_plans:
                em = plan["em"]
                tc_e = plan["tc"]
                k_lo, k_hi = plan["primary_pair"]
                has_lo = (em["exp"], k_lo, tc_e) in qualified_map or (em["exp"], k_lo, tc_e) in reusable_by_key
                has_hi = (em["exp"], k_hi, tc_e) in qualified_map or (em["exp"], k_hi, tc_e) in reusable_by_key
                if has_lo and has_hi:
                    continue

                # Compute 25-pt bracketing pair for expiries that lack 5-pt strikes (e.g. >30D SPXW)
                _, k25_lo, k25_hi = select_bracketing_strikes(spot_ref, em["t_cal"], plan["strikes_pool"], step=25.0)
                if tc_e == "SPXW":
                    plan["fallback_pairs"].append(("SPXW", "PM", k25_lo, k25_hi))
                    for k_leg in ({k25_lo, k25_hi}):
                        fk = (em["exp"], float(k_leg), "SPXW")
                        if fk not in qualified_map and fk not in reusable_by_key:
                            fallback_leg_keys[fk] = em["t_cal"]
                if tc_e == "SPXW" and em["exp"] in spx_exps_set:
                    plan["fallback_pairs"].append(("SPX", "AM", k25_lo, k25_hi))
                    for k_leg in ({k25_lo, k25_hi}):
                        fk = (em["exp"], float(k_leg), "SPX")
                        if fk not in qualified_map and fk not in reusable_by_key:
                            fallback_leg_keys[fk] = em["t_cal"]

            if fallback_leg_keys:
                await _qualify_leg_keys(fallback_leg_keys.keys())

            # Map each qualified leg back to its expiry t_cal for BS fallback if needed
            all_leg_tcal: Dict[Tuple[str, float, str], float] = {**primary_leg_keys, **fallback_leg_keys}
            leg_quotes: Dict[Tuple[str, float, str], Dict[str, Any]] = {}

            # Seed reused active option legs (0 extra IBKR market data lines)
            for lkey, t_obj in reusable_by_key.items():
                t_cal_leg = all_leg_tcal.get(lkey)
                if t_cal_leg is None:
                    matching_em = next((pl["em"] for pl in expiry_plans if pl["em"]["exp"] == lkey[0]), None)
                    t_cal_leg = matching_em["t_cal"] if matching_em else 0.1
                iv_p, bid_p, ask_p, mid_p, del_p, src_p = _extract_opt_quote_and_iv(
                    t_obj, spot_ref, lkey[1], t_cal_leg, fallback_iv_source="reused_stream"
                )
                if iv_p is not None:
                    leg_quotes[lkey] = {
                        "iv": iv_p, "bid": bid_p, "ask": ask_p, "mid": mid_p, "delta": del_p, "src": src_p or "reused_stream"
                    }

            # Stream unique qualified legs actually referenced by plans in batches of 20 (under 100-line IBKR cap)
            needed_keys = set()
            for plan in expiry_plans:
                em = plan["em"]
                k_lo, k_hi = plan["primary_pair"]
                cand_pairs = [(plan["tc"], em["settlement"], k_lo, k_hi)] + plan["fallback_pairs"]
                for tc_c, _, klo_c, khi_c in cand_pairs:
                    kl = (em["exp"], klo_c, tc_c)
                    kh = (em["exp"], khi_c, tc_c)
                    has_l = kl in qualified_map or kl in leg_quotes
                    has_h = kh in qualified_map or kh in leg_quotes
                    if has_l and has_h:
                        if kl in qualified_map and kl not in leg_quotes:
                            needed_keys.add(kl)
                        if kh in qualified_map and kh not in leg_quotes:
                            needed_keys.add(kh)
                        break
                    elif has_l or has_h:
                        if kl in qualified_map and kl not in leg_quotes:
                            needed_keys.add(kl)
                        if kh in qualified_map and kh not in leg_quotes:
                            needed_keys.add(kh)

            stream_items = [(lk, qualified_map[lk], all_leg_tcal.get(lk, 0.1)) for lk in sorted(needed_keys)]
            for b_start in range(0, len(stream_items), 15):
                if not ib_client.isConnected():
                    break
                batch = stream_items[b_start:b_start + 15]
                batch_tickers: List[Tuple[Tuple[str, float, str], Any, float, Any]] = []
                try:
                    for lk, q_c, t_cal_leg in batch:
                        t_obj = ib_client.reqMktData(q_c, '', False, False)
                        batch_tickers.append((lk, q_c, t_cal_leg, t_obj))

                    # Wait up to 5.0s for modelGreeks.impliedVol across the batch
                    for _ in range(20):
                        await asyncio.sleep(0.25)
                        ready_mg_cnt = 0
                        for _, _, _, t_obj in batch_tickers:
                            mg = getattr(t_obj, "modelGreeks", None)
                            if mg and getattr(mg, "impliedVol", None) and not math.isnan(mg.impliedVol) and mg.impliedVol > 0:
                                ready_mg_cnt += 1
                        if ready_mg_cnt == len(batch_tickers):
                            break

                    for lk, _, t_cal_leg, t_obj in batch_tickers:
                        iv_p, bid_p, ask_p, mid_p, del_p, src_p = _extract_opt_quote_and_iv(
                            t_obj, spot_ref, lk[1], t_cal_leg, fallback_iv_source="modelGreeks"
                        )
                        if iv_p is not None:
                            leg_quotes[lk] = {
                                "iv": iv_p, "bid": bid_p, "ask": ask_p, "mid": mid_p, "delta": del_p, "src": src_p or "modelGreeks"
                            }
                finally:
                    for _, q_c, _, _ in batch_tickers:
                        cid = getattr(q_c, "conId", None)
                        if cid and cid not in protected_con_ids:
                            try:
                                ib_client.cancelMktData(q_c)
                            except Exception:
                                pass

            # Retry once for any cold-start legs that missed modelGreeks (prevents single-leg skew spikes in FIV)
            retry_items = [
                (lk, qualified_map[lk], all_leg_tcal.get(lk, 0.1))
                for lk in sorted(needed_keys)
                if (lk not in leg_quotes or leg_quotes[lk].get("src") == "bs_mid") and lk in qualified_map
            ]
            for r_start in range(0, len(retry_items), 15):
                if not ib_client.isConnected():
                    break
                r_batch = retry_items[r_start:r_start + 15]
                r_tickers: List[Tuple[Tuple[str, float, str], Any, float, Any]] = []
                try:
                    for lk, q_c, t_cal_leg in r_batch:
                        t_obj = ib_client.reqMktData(q_c, '', False, False)
                        r_tickers.append((lk, q_c, t_cal_leg, t_obj))
                    for _ in range(12):
                        await asyncio.sleep(0.25)
                        ready_mg_cnt = sum(
                            1 for _, _, _, t_obj in r_tickers
                            if (mg := getattr(t_obj, "modelGreeks", None))
                            and getattr(mg, "impliedVol", None)
                            and not math.isnan(mg.impliedVol)
                            and mg.impliedVol > 0
                        )
                        if ready_mg_cnt == len(r_tickers):
                            break
                    for lk, _, t_cal_leg, t_obj in r_tickers:
                        iv_p, bid_p, ask_p, mid_p, del_p, src_p = _extract_opt_quote_and_iv(
                            t_obj, spot_ref, lk[1], t_cal_leg, fallback_iv_source="modelGreeks"
                        )
                        if iv_p is not None and (lk not in leg_quotes or src_p != "bs_mid"):
                            leg_quotes[lk] = {
                                "iv": iv_p, "bid": bid_p, "ask": ask_p, "mid": mid_p, "delta": del_p, "src": src_p or "modelGreeks"
                            }
                finally:
                    for _, q_c, _, _ in r_tickers:
                        cid = getattr(q_c, "conId", None)
                        if cid and cid not in protected_con_ids:
                            try:
                                ib_client.cancelMktData(q_c)
                            except Exception:
                                pass

            # Interpolate exact forward ATM IV per expiration from bracketing strikes
            raw_results: List[Dict[str, Any]] = []
            for plan in expiry_plans:
                em = plan["em"]
                fwd = plan["fwd"]
                k_lo, k_hi = plan["primary_pair"]
                cand_pairs = [(plan["tc"], em["settlement"], k_lo, k_hi)] + plan["fallback_pairs"]

                chosen = None
                # Pass 1: look for a pair with both bracketing quotes available
                for tc_c, sett_c, klo_c, khi_c in cand_pairs:
                    q_lo = leg_quotes.get((em["exp"], klo_c, tc_c))
                    q_hi = leg_quotes.get((em["exp"], khi_c, tc_c))
                    if q_lo and q_hi:
                        chosen = (tc_c, sett_c, klo_c, khi_c, q_lo, q_hi)
                        break
                # Pass 2: single-leg fallback if only one side quoted
                if chosen is None:
                    for tc_c, sett_c, klo_c, khi_c in cand_pairs:
                        q_lo = leg_quotes.get((em["exp"], klo_c, tc_c))
                        q_hi = leg_quotes.get((em["exp"], khi_c, tc_c))
                        if q_lo or q_hi:
                            chosen = (tc_c, sett_c, klo_c, khi_c, q_lo, q_hi)
                            break
                if chosen is None:
                    continue

                tc_eff, sett_eff, klo_eff, khi_eff, q_lo, q_hi = chosen
                # Never mix IBKR modelGreeks with synthetic bs_mid fallback in the same bracket pair
                if q_lo and q_hi and (q_lo.get("src") == "bs_mid") != (q_hi.get("src") == "bs_mid"):
                    if q_lo.get("src") == "bs_mid":
                        q_lo = None
                    else:
                        q_hi = None
                iv_lo = q_lo["iv"] if q_lo else None
                iv_hi = q_hi["iv"] if q_hi else None
                atm_iv_interp = interpolate_at_forward(fwd, klo_eff, iv_lo, khi_eff, iv_hi)
                if atm_iv_interp is None:
                    continue

                del_interp = interpolate_at_forward(
                    fwd, klo_eff, q_lo["delta"] if q_lo else None, khi_eff, q_hi["delta"] if q_hi else None
                )
                mid_interp = interpolate_at_forward(
                    fwd, klo_eff, q_lo["mid"] if q_lo else None, khi_eff, q_hi["mid"] if q_hi else None
                )
                nearest_q = (
                    q_lo if (q_lo and (not q_hi or abs(fwd - klo_eff) <= abs(khi_eff - fwd)))
                    else q_hi
                )
                both_valid = bool(q_lo and q_hi and khi_eff > klo_eff)
                if both_valid:
                    atm_k_display = round(fwd, 1)
                    bracket_out = [klo_eff, khi_eff]
                else:
                    atm_k_display = klo_eff if (q_lo and (not q_hi or klo_eff == khi_eff)) else khi_eff
                    bracket_out = None

                raw_results.append({
                    **em,
                    "trading_class": tc_eff,
                    "settlement": sett_eff,
                    "forward_price": round(fwd, 2),
                    "atm_strike": atm_k_display,
                    "bracket_strikes": bracket_out,
                    "atm_iv": round(atm_iv_interp, 2),
                    "bid": nearest_q["bid"] if nearest_q else None,
                    "ask": nearest_q["ask"] if nearest_q else None,
                    "mid": round(mid_interp, 2) if mid_interp is not None else None,
                    "delta": round(del_interp, 3) if del_interp is not None else None,
                    "iv_source": nearest_q["src"] if nearest_q else "modelGreeks",
                })

            if not raw_results:
                state.opt_ts_last_error = "IBKR returned no valid ATM IVs/quotes across SPX expiries (market may be offline)."
                return state.opt_ts_snapshot

            min_d = now_et.date()
            max_d = datetime.strptime(max(r["exp"] for r in raw_results), "%Y%m%d").date()
            _, events_by_date = get_events_in_range(min_d, max_d, include_opex=True)

            curve_data = compute_term_structure_curve(raw_results, spot_ref, now_et, events_by_date=events_by_date)
            today_et_d = now_et.date()
            today_et_str = today_et_d.isoformat()
            if today_et_d.weekday() < 5 and today_et_d not in us_nyse_holidays(today_et_d.year):
                sess_date = today_et_str
            else:
                sess_date = state.active_session_date or today_et_str

            snapshot = {
                "as_of_et": now_et.strftime("%H:%M ET"),
                "as_of_label": f"Today {now_et.strftime('%I:%M %p').lstrip('0')} ET",
                "as_of_iso": now_et.isoformat(),
                "session_date": sess_date,
                "spot": round(float(spot_ref), 2),
                "spot_source": spot_src,
                "max_dte": max_dte,
                "is_live_rth": bool(win_cur.get("is_rth_window")),
                "total_candidate_expiries": len(exp_metas),
                **curve_data,
            }
            state.opt_ts_snapshot = snapshot
            state.opt_ts_last_refresh_ts = time.time()
            state.opt_ts_version += 1
            try:
                save_ts_snapshot(sess_date, snapshot)
            except Exception as se:
                print(f" [SPX Term Structure] Snapshot save warning: {se}")

            elapsed = time.time() - t_start
            pts = curve_data.get("points") or []
            pk = (curve_data.get("summary") or {}).get("peak_fiv") or (curve_data.get("summary") or {}).get("peak_fiv_cal") or {}
            pk_str = f"Peak FIV {pk.get('fiv', '--')}% on {pk.get('iso_date', '--')}" if pk else "Peak FIV --"
            print(
                f" [SPX Term Structure] Loaded {len(pts)}/{len(exp_metas)} expiries "
                f"(DTE {pts[0]['dte_days']}..{pts[-1]['dte_days']}d) in {elapsed:.1f}s | {pk_str}"
            )
            return snapshot
        except Exception as e:
            state.opt_ts_last_error = str(e)
            print(f" [SPX Term Structure] Fetch warning: {e}")
            return state.opt_ts_snapshot
        finally:
            state.opt_ts_is_refreshing = False


async def fetch_expiry_25d_skew(
    ib_client,
    exp: str,
    trading_class: str = "SPXW",
    iso_date: str = "",
    force_refresh: bool = False,
) -> Dict[str, Any]:
    """
    On-demand 25-delta Smile (-25Δ Put / ATM Call / +25Δ Call) fetcher for any single SPX/SPXW expiration.
    Reuses live `state.spx_rr_tenors` subscriptions with zero extra IBKR lines when available, otherwise
    temporarily subscribes only 3 legs (with optional 1-pass Greek refinement) and cancels them cleanly in `finally`.
    """
    exp_clean = str(exp or "").strip()[:8]
    if len(exp_clean) != 8 or not exp_clean.isdigit():
        return {"status": "error", "http_status": 400, "detail": f"Invalid expiration '{exp}'. Expected YYYYMMDD."}

    tc_clean = str(trading_class or "SPXW").strip().upper()
    if tc_clean not in ("SPX", "SPXW"):
        tc_clean = "SPXW"

    now_et = datetime.now(ET_TZ)
    snap = state.opt_ts_snapshot if isinstance(state.opt_ts_snapshot, dict) else {}
    snap_pts = snap.get("points") if isinstance(snap.get("points"), list) else []
    snap_pt = next(
        (p for p in snap_pts if str(p.get("exp") or "")[:8] == exp_clean and str(p.get("trading_class") or "SPXW").upper() == tc_clean),
        None,
    )
    if snap_pt is None:
        snap_pt = next((p for p in snap_pts if str(p.get("exp") or "")[:8] == exp_clean), None)

    iso_eff = (snap_pt.get("iso_date") if snap_pt else None) or (iso_date.strip() if iso_date else None)
    if not iso_eff:
        iso_eff = f"{exp_clean[:4]}-{exp_clean[4:6]}-{exp_clean[6:8]}"
    settlement_eff = (snap_pt.get("settlement") if snap_pt else None) or ("AM" if tc_clean == "SPX" else "PM")

    if snap_pt and snap_pt.get("dte_days") is not None:
        dte_days = max(0, int(snap_pt["dte_days"]))
    else:
        try:
            iso_d = datetime.strptime(iso_eff[:10], "%Y-%m-%d").date()
            dte_days = max(0, (iso_d - now_et.date()).days)
        except Exception:
            dte_days = max(0, (datetime.strptime(exp_clean, "%Y%m%d").date() - now_et.date()).days)

    if snap_pt and snap_pt.get("t_cal") is not None:
        t_cal = max(1800.0 / (365.0 * 86400.0), float(snap_pt["t_cal"]))
    else:
        try:
            iso_d = datetime.strptime(iso_eff[:10], "%Y-%m-%d").date()
            settle_dt = datetime.combine(iso_d, dtime(9, 30) if settlement_eff == "AM" else dtime(16, 0), tzinfo=ET_TZ)
            t_cal = max(1800.0 / (365.0 * 86400.0), (settle_dt - now_et).total_seconds() / (365.0 * 86400.0))
        except Exception:
            t_cal = max(1, dte_days) / 365.0

    def _compute_vs_30d(smile_obj: Optional[Dict[str, Any]]) -> Tuple[Optional[float], Optional[float]]:
        ref_payload = state.spx_rr_cached_payload if isinstance(state.spx_rr_cached_payload, dict) else {}
        ref_norm = ref_payload.get("norm_rr")
        if not isinstance(ref_norm, (int, float)) or not math.isfinite(float(ref_norm)):
            return None, None
        ref_norm_f = round(float(ref_norm), 4)
        if smile_obj and isinstance(smile_obj.get("norm_rr"), (int, float)) and math.isfinite(float(smile_obj["norm_rr"])):
            return ref_norm_f, round(float(smile_obj["norm_rr"]) - ref_norm_f, 4)
        return ref_norm_f, None

    def _build_result_payload(smile_obj: Dict[str, Any], spot_val: float, spot_s: str, src_label: str) -> Dict[str, Any]:
        ref_30d, vs_30d = _compute_vs_30d(smile_obj)
        atm_curve = None
        fiv_curve = None
        int_evs = []
        if snap_pt:
            atm_curve = snap_pt.get("atm_iv_var") if isinstance(snap_pt.get("atm_iv_var"), (int, float)) else snap_pt.get("atm_iv")
            fiv_curve = snap_pt.get("fiv_var") if isinstance(snap_pt.get("fiv_var"), (int, float)) else snap_pt.get("fiv_trd")
            int_evs = list(snap_pt.get("interval_events") or [])
        return {
            "status": "ok",
            "exp": exp_clean,
            "iso_date": iso_eff,
            "trading_class": tc_clean,
            "settlement": settlement_eff,
            "dte_days": dte_days,
            "t_cal": round(float(t_cal), 8),
            "dte_exact": round(float(t_cal) * 365.0, 4),
            "spot_ref": round(float(spot_val), 2),
            "spot_src": spot_s,
            "source": src_label,
            "fetched_at": datetime.now(ET_TZ).strftime("%H:%M:%S ET"),
            "smile": smile_obj,
            "ref_30d_norm_rr": ref_30d,
            "vs_30d_norm_rr": vs_30d,
            "atm_iv_curve": atm_curve,
            "fiv_curve": fiv_curve,
            "interval_events": int_evs,
        }

    def _refresh_cached_skew_copy(cached_entry_data: Dict[str, Any]) -> Dict[str, Any]:
        cached_copy = dict(cached_entry_data)
        cached_copy["source"] = "cached"
        cached_copy["t_cal"] = round(float(t_cal), 8)
        cached_copy["dte_exact"] = round(float(t_cal) * 365.0, 4)
        ref_30d, vs_30d = _compute_vs_30d(cached_copy.get("smile"))
        cached_copy["ref_30d_norm_rr"] = ref_30d
        cached_copy["vs_30d_norm_rr"] = vs_30d
        return cached_copy

    cache_key = (exp_clean, tc_clean)
    if not force_refresh:
        cached_entry = state.opt_ts_skew_cache.get(cache_key)
        if cached_entry and (time.time() - cached_entry[0]) < 60.0:
            return _refresh_cached_skew_copy(cached_entry[1])

    if state.opt_ts_skew_lock is None:
        state.opt_ts_skew_lock = asyncio.Lock()

    async with state.opt_ts_skew_lock:
        if not force_refresh:
            cached_entry = state.opt_ts_skew_cache.get(cache_key)
            if cached_entry and (time.time() - cached_entry[0]) < 60.0:
                return _refresh_cached_skew_copy(cached_entry[1])

        spot_ref, spot_src = _resolve_live_spx_ref_spot()
        snap_events = (snap_pt.get("interval_events") if snap_pt else None) or []
        has_tier1_ev = any(bool(ev.get("tier") == 1 or ev.get("is_custom")) for ev in snap_events if isinstance(ev, dict))

        # 1. Zero-cost reuse if this (exp, trading_class) is already live in state.spx_rr_tenors
        for role, t_info in (state.spx_rr_tenors or {}).items():
            t_exp = str(t_info.get("exp") or "")[:8]
            t_tc = str(t_info.get("trading_class") or "SPXW").upper()
            if t_exp == exp_clean and t_tc == tc_clean:
                strikes_t = t_info.get("strikes") or (None, None, None)
                strikes_10t = t_info.get("strikes_10d") or (None, None)
                if len(strikes_t) == 3 and strikes_t[0] and strikes_t[2]:
                    p_iv, _, _, p_mid, p_del, _ = _extract_opt_quote_and_iv(
                        t_info.get("put_ticker"), spot_ref, float(strikes_t[0]), t_cal, fallback_iv_source="reused_stream", right="P"
                    )
                    a_iv, _, _, a_mid, a_del, _ = _extract_opt_quote_and_iv(
                        t_info.get("atm_ticker"), spot_ref, float(strikes_t[1]), t_cal, fallback_iv_source="reused_stream", right="C"
                    ) if strikes_t[1] else (None, None, None, None, None, None)
                    c_iv, _, _, c_mid, c_del, _ = _extract_opt_quote_and_iv(
                        t_info.get("call_ticker"), spot_ref, float(strikes_t[2]), t_cal, fallback_iv_source="reused_stream", right="C"
                    )
                    p10_iv, p10_bid, p10_ask, p10_mid, p10_del, _ = _extract_opt_quote_and_iv(
                        t_info.get("put10_ticker"), spot_ref, float(strikes_10t[0]), t_cal, fallback_iv_source="reused_stream", right="P"
                    ) if (t_info.get("put10_ticker") and strikes_10t[0]) else (None, None, None, None, None, None)
                    c10_iv, c10_bid, c10_ask, c10_mid, c10_del, _ = _extract_opt_quote_and_iv(
                        t_info.get("call10_ticker"), spot_ref, float(strikes_10t[1]), t_cal, fallback_iv_source="reused_stream", right="C"
                    ) if (t_info.get("call10_ticker") and strikes_10t[1]) else (None, None, None, None, None, None)
                    cached_t = state.spx_rr_tenor_cache.get(role) or {}
                    p_iv = p_iv if p_iv is not None else cached_t.get("put_iv")
                    a_iv = a_iv if a_iv is not None else (None if cached_t.get("atm_estimated") else cached_t.get("atm_iv"))
                    c_iv = c_iv if c_iv is not None else cached_t.get("call_iv")
                    p_mid = p_mid if p_mid is not None else cached_t.get("put_mid")
                    a_mid = a_mid if a_mid is not None else cached_t.get("atm_mid")
                    c_mid = c_mid if c_mid is not None else cached_t.get("call_mid")
                    p_del = p_del if p_del is not None else cached_t.get("put_delta")
                    a_del = a_del if a_del is not None else cached_t.get("atm_delta")
                    c_del = c_del if c_del is not None else cached_t.get("call_delta")
                    p10_iv = p10_iv if p10_iv is not None else cached_t.get("put10_iv")
                    c10_iv = c10_iv if c10_iv is not None else cached_t.get("call10_iv")
                    p10_mid = p10_mid if p10_mid is not None else cached_t.get("put10_mid")
                    c10_mid = c10_mid if c10_mid is not None else cached_t.get("call10_mid")
                    p10_del = p10_del if p10_del is not None else cached_t.get("put10_delta")
                    c10_del = c10_del if c10_del is not None else cached_t.get("call10_delta")

                    smile_reused = compute_tenor_smile(
                        put_iv=p_iv,
                        atm_iv=a_iv,
                        call_iv=c_iv,
                        put_strike=strikes_t[0],
                        atm_strike=strikes_t[1],
                        call_strike=strikes_t[2],
                        dte=dte_days,
                        expiration=exp_clean,
                        put_mid=p_mid,
                        atm_mid=a_mid,
                        call_mid=c_mid,
                        put_delta=p_del,
                        atm_delta=a_del,
                        call_delta=c_del,
                        has_tier1_event=has_tier1_ev,
                        put10_iv=p10_iv,
                        call10_iv=c10_iv,
                        put10_strike=strikes_10t[0] or cached_t.get("put10_strike"),
                        call10_strike=strikes_10t[1] or cached_t.get("call10_strike"),
                        put10_mid=p10_mid,
                        call10_mid=c10_mid,
                        put10_delta=p10_del,
                        call10_delta=c10_del,
                        put10_bid=p10_bid,
                        put10_ask=p10_ask,
                        call10_bid=c10_bid,
                        call10_ask=c10_ask,
                    )
                    if smile_reused:
                        res_reused = _build_result_payload(smile_reused, spot_ref, spot_src, "reused_stream")
                        state.opt_ts_skew_cache[cache_key] = (time.time(), res_reused)
                        return res_reused

        # 2. On-demand 3-leg fetch from IBKR
        if not ib_client or not ib_client.isConnected() or not state.spx_contract or not state.spx_contract.conId:
            return {"status": "error", "http_status": 503, "detail": "IBKR is offline; cannot fetch 25Δ option quotes."}

        protected_con_ids, protected_tickers_by_conid = _get_protected_option_subscriptions()

        avail_strikes = state.spx_rr_spxw_strikes if tc_clean == "SPXW" else state.spx_rr_chain_strikes
        if not avail_strikes:
            try:
                chains = await asyncio.wait_for(
                    ib_client.reqSecDefOptParamsAsync('SPX', '', 'IND', state.spx_contract.conId),
                    timeout=6.0,
                )
                spx_m = next((c for c in (chains or []) if c.exchange in ('SMART', 'CBOE') and c.tradingClass == 'SPX'), None)
                spxw_w = next((c for c in (chains or []) if c.exchange in ('SMART', 'CBOE') and c.tradingClass == 'SPXW'), None)
                if spx_m and spx_m.strikes:
                    state.spx_rr_chain_strikes = sorted({float(k) for k in spx_m.strikes if k and float(k) > 0})
                if spxw_w and spxw_w.strikes:
                    state.spx_rr_spxw_strikes = sorted({float(k) for k in spxw_w.strikes if k and float(k) > 0})
                avail_strikes = state.spx_rr_spxw_strikes if tc_clean == "SPXW" else state.spx_rr_chain_strikes
            except Exception:
                avail_strikes = state.spx_rr_spxw_strikes or state.spx_rr_chain_strikes

        step = 50.0 if dte_days > 95 else _spx_strike_step(exp_clean, dte_days, tc_clean, is_far_wing=False)
        step_10d = 50.0 if dte_days > 95 else _spx_strike_step(exp_clean, dte_days, tc_clean, is_far_wing=True)
        vix_px, _ = get_current_price(state.vix_ticker, state.latest_vix_close or 20.0)
        iv_hint = (
            float(snap_pt["atm_iv"])
            if (snap_pt and isinstance(snap_pt.get("atm_iv"), (int, float)) and float(snap_pt["atm_iv"]) > 0)
            else float(vix_px or 20.0)
        )
        t_yr_ovr = max(t_cal, 0.15 / 365.0) if dte_days <= 7 else None
        fwd_ovr = (
            float(snap_pt["forward_price"])
            if (snap_pt and isinstance(snap_pt.get("forward_price"), (int, float)) and float(snap_pt["forward_price"]) > 0)
            else None
        )

        put_k, atm_k, call_k = compute_25d_smile_strikes(
            spot=spot_ref,
            vol_pct=iv_hint,
            dte=dte_days,
            available_strikes=avail_strikes,
            step=step,
            forward_override=fwd_ovr,
            t_yr_override=t_yr_ovr,
        )
        put10_k, call10_k = compute_10d_wing_strikes(
            spot=spot_ref,
            vol_pct=iv_hint,
            dte=dte_days,
            put25_strike=put_k,
            call25_strike=call_k,
            available_strikes=avail_strikes,
            step=step_10d,
            forward_override=fwd_ovr,
            t_yr_override=t_yr_ovr,
        )

        async def _qualify_and_stream_legs(leg_specs: List[Tuple[str, float, str]]) -> Dict[str, Dict[str, Any]]:
            """Qualify target strikes (with 25/50-pt grid fallback), stream up to 3.5s, and clean up temporary tickers."""
            if not leg_specs or not ib_client.isConnected():
                return {}

            q_by_req: Dict[Tuple[float, str], Any] = {}
            init_reqs = [Option('SPX', exp_clean, float(k_v), r_v, 'SMART', currency='USD', tradingClass=tc_clean) for _, k_v, r_v in leg_specs]
            try:
                q_res = await asyncio.wait_for(ib_client.qualifyContractsAsync(*init_reqs), timeout=6.0)
            except Exception as qe:
                print(f" [25D Expiry Skew] Qualify warning ({exp_clean} {tc_clean}): {qe}")
                q_res = []
            for qc in (q_res or []):
                if qc and getattr(qc, "conId", None):
                    q_by_req[(float(getattr(qc, "strike", 0) or 0), str(getattr(qc, "right", "") or ""))] = qc

            # Fallback snapping onto 25-pt / 50-pt grids for misses (e.g. >30D expiries without 5-pt increments)
            retry_reqs = []
            retry_cands: Dict[Tuple[float, str], List[float]] = {}
            seen_retry = set()
            for _, k_v, r_v in leg_specs:
                key_r = (float(k_v), r_v)
                if key_r in q_by_req:
                    continue
                cands: List[float] = []
                for g in (25.0, 50.0):
                    snapped = float(round(float(k_v) / g) * g)
                    if abs(snapped - float(k_v)) > 1e-6 and snapped not in cands:
                        cands.append(snapped)
                    for adj in (snapped - g, snapped + g):
                        if adj > 0 and adj not in cands:
                            cands.append(adj)
                retry_cands[key_r] = cands
                for cs in cands[:4]:
                    ck = (cs, r_v)
                    if ck not in seen_retry and ck not in q_by_req:
                        seen_retry.add(ck)
                        retry_reqs.append(Option('SPX', exp_clean, cs, r_v, 'SMART', currency='USD', tradingClass=tc_clean))

            if retry_reqs:
                try:
                    q_res2 = await asyncio.wait_for(ib_client.qualifyContractsAsync(*retry_reqs), timeout=6.0)
                except Exception:
                    q_res2 = []
                for qc in (q_res2 or []):
                    if qc and getattr(qc, "conId", None):
                        q_by_req[(float(getattr(qc, "strike", 0) or 0), str(getattr(qc, "right", "") or ""))] = qc

            resolved_legs: List[Tuple[str, float, str, Any]] = []
            for role_name, k_v, r_v in leg_specs:
                qc = q_by_req.get((float(k_v), r_v))
                if qc is None:
                    for cs in retry_cands.get((float(k_v), r_v), []):
                        qc = q_by_req.get((cs, r_v))
                        if qc is not None:
                            break
                if qc is not None and getattr(qc, "conId", None):
                    resolved_legs.append((role_name, float(getattr(qc, "strike", k_v)), r_v, qc))

            if not resolved_legs:
                return {}

            active_subs: List[Tuple[str, float, str, Any, Any, bool]] = []
            try:
                for role_name, eff_k, r_v, qc in resolved_legs:
                    cid = getattr(qc, "conId", None)
                    if cid in protected_tickers_by_conid:
                        t_obj = protected_tickers_by_conid[cid]
                        is_temp = False
                    else:
                        t_obj = ib_client.reqMktData(qc, '', False, False)
                        is_temp = cid not in protected_con_ids
                    active_subs.append((role_name, eff_k, r_v, qc, t_obj, is_temp))

                if any(item[5] for item in active_subs):
                    for step_i in range(14):
                        await asyncio.sleep(0.25)
                        ready_iv_cnt = 0
                        ready_quote_cnt = 0
                        for _, _, _, _, t_obj, _ in active_subs:
                            mg = getattr(t_obj, "modelGreeks", None)
                            if mg and getattr(mg, "impliedVol", None) and not math.isnan(mg.impliedVol) and mg.impliedVol > 0:
                                ready_iv_cnt += 1
                            b_px = getattr(t_obj, "bid", None)
                            a_px = getattr(t_obj, "ask", None)
                            l_px = getattr(t_obj, "last", None)
                            mg_op = getattr(mg, "optPrice", None) if mg else None
                            has_bid_ask = bool(b_px and a_px and not math.isnan(b_px) and not math.isnan(a_px) and b_px > 0 and a_px >= b_px)
                            has_fallback_px = bool((l_px and not math.isnan(l_px) and l_px > 0) or (mg_op and not math.isnan(mg_op) and mg_op > 0))
                            if has_bid_ask or has_fallback_px:
                                ready_quote_cnt += 1
                        if ready_iv_cnt == len(active_subs) and (ready_quote_cnt == len(active_subs) or step_i >= 6):
                            break

                out_map: Dict[str, Dict[str, Any]] = {}
                for role_name, eff_k, r_v, _, t_obj, _ in active_subs:
                    iv_v, bid_v, ask_v, mid_v, del_v, src_v = _extract_opt_quote_and_iv(
                        t_obj, spot_ref, eff_k, t_cal, fallback_iv_source="modelGreeks", right=r_v
                    )
                    out_map[role_name] = {
                        "strike": eff_k,
                        "right": r_v,
                        "iv": iv_v,
                        "bid": bid_v,
                        "ask": ask_v,
                        "mid": mid_v,
                        "delta": del_v,
                        "src": src_v,
                    }
                return out_map
            finally:
                for _, _, _, qc, _, is_temp in active_subs:
                    cid = getattr(qc, "conId", None)
                    if is_temp and cid and cid not in protected_con_ids:
                        try:
                            ib_client.cancelMktData(qc)
                        except Exception:
                            pass

        legs = await _qualify_and_stream_legs([
            ("put10", put10_k, "P"),
            ("put", put_k, "P"),
            ("atm", atm_k, "C"),
            ("call", call_k, "C"),
            ("call10", call10_k, "C"),
        ])
        put10_leg = legs.get("put10") or {}
        put_leg = legs.get("put") or {}
        atm_leg = legs.get("atm") or {}
        call_leg = legs.get("call") or {}
        call10_leg = legs.get("call10") or {}

        # 1-pass Greek refinement for tightest listed strike near (-0.25Δ Put / +0.50Δ ATM / +0.25Δ Call)
        if put_leg or atm_leg or call_leg:
            p_del = put_leg.get("delta")
            a_del = atm_leg.get("delta")
            c_del = call_leg.get("delta")
            put_drifted = p_del is not None and abs(float(p_del) + 0.25) > 0.012
            atm_drifted = a_del is not None and abs(float(a_del) - 0.50) > 0.015
            call_drifted = c_del is not None and abs(float(c_del) - 0.25) > 0.012
            if put_drifted or atm_drifted or call_drifted:
                cur_put_k = float(put_leg.get("strike") or put_k)
                cur_atm_k = float(atm_leg.get("strike") or atm_k)
                cur_call_k = float(call_leg.get("strike") or call_k)
                refined = refine_25d_strikes_from_greeks(
                    spot=spot_ref,
                    dte=dte_days,
                    put_iv=put_leg.get("iv"),
                    atm_iv=atm_leg.get("iv") or iv_hint,
                    call_iv=call_leg.get("iv"),
                    put_strike=cur_put_k,
                    atm_strike=cur_atm_k,
                    call_strike=cur_call_k,
                    put_delta=p_del,
                    atm_delta=a_del,
                    call_delta=c_del,
                    available_strikes=avail_strikes,
                    step=step,
                    t_yr_override=t_yr_ovr,
                )
                r_put_k, r_atm_k, r_call_k = suggest_tighter_25d_strikes(
                    put_strike=cur_put_k,
                    atm_strike=cur_atm_k,
                    call_strike=cur_call_k,
                    put_delta=p_del,
                    atm_delta=a_del,
                    call_delta=c_del,
                    refined_strikes=refined,
                    step=step,
                    available_strikes=avail_strikes,
                    wing_tol=0.012,
                    atm_tol=0.015,
                )
                refetch_specs: List[Tuple[str, float, str]] = []
                if put_drifted and abs(r_put_k - cur_put_k) >= 1.0:
                    refetch_specs.append(("put", r_put_k, "P"))
                if atm_drifted and abs(r_atm_k - cur_atm_k) >= 1.0:
                    refetch_specs.append(("atm", r_atm_k, "C"))
                if call_drifted and abs(r_call_k - cur_call_k) >= 1.0:
                    refetch_specs.append(("call", r_call_k, "C"))
                if refetch_specs:
                    legs_2 = await _qualify_and_stream_legs(refetch_specs)

                    def _keep_closer(old_l: Dict[str, Any], new_l: Optional[Dict[str, Any]], target_d: float) -> Dict[str, Any]:
                        if not new_l or new_l.get("iv") is None:
                            return old_l
                        nd = new_l.get("delta")
                        od = old_l.get("delta")
                        if nd is None:
                            return old_l
                        if od is None or abs(float(nd) - target_d) < abs(float(od) - target_d):
                            return new_l
                        return old_l

                    cand_atm = _keep_closer(atm_leg, legs_2.get("atm"), 0.50)
                    cand_put = _keep_closer(put_leg, legs_2.get("put"), -0.25)
                    cand_call = _keep_closer(call_leg, legs_2.get("call"), 0.25)
                    eff_atm_k = float(cand_atm.get("strike") or cur_atm_k)
                    if float(cand_put.get("strike") or cur_put_k) < eff_atm_k:
                        put_leg = cand_put
                    if float(cand_call.get("strike") or cur_call_k) > eff_atm_k:
                        call_leg = cand_call
                    if float(put_leg.get("strike") or cur_put_k) < eff_atm_k < float(call_leg.get("strike") or cur_call_k):
                        atm_leg = cand_atm

        smile = compute_tenor_smile(
            put_iv=put_leg.get("iv"),
            atm_iv=atm_leg.get("iv"),
            call_iv=call_leg.get("iv"),
            put_strike=put_leg.get("strike") or put_k,
            atm_strike=atm_leg.get("strike") or atm_k,
            call_strike=call_leg.get("strike") or call_k,
            dte=dte_days,
            expiration=exp_clean,
            put_mid=put_leg.get("mid"),
            atm_mid=atm_leg.get("mid"),
            call_mid=call_leg.get("mid"),
            put_delta=put_leg.get("delta"),
            atm_delta=atm_leg.get("delta"),
            call_delta=call_leg.get("delta"),
            has_tier1_event=has_tier1_ev,
            put10_iv=put10_leg.get("iv"),
            call10_iv=call10_leg.get("iv"),
            put10_strike=put10_leg.get("strike") or put10_k,
            call10_strike=call10_leg.get("strike") or call10_k,
            put10_mid=put10_leg.get("mid"),
            call10_mid=call10_leg.get("mid"),
            put10_delta=put10_leg.get("delta"),
            call10_delta=call10_leg.get("delta"),
            put10_bid=put10_leg.get("bid"),
            put10_ask=put10_leg.get("ask"),
            call10_bid=call10_leg.get("bid"),
            call10_ask=call10_leg.get("ask"),
        )
        if not smile:
            return {
                "status": "error",
                "http_status": 503,
                "detail": f"IBKR returned incomplete 25Δ quotes for {iso_eff} ({tc_clean}).",
            }

        res_live = _build_result_payload(smile, spot_ref, spot_src, "live")
        state.opt_ts_skew_cache[cache_key] = (time.time(), res_live)
        return res_live


async def fetch_custom_option_quotes(
    ib_client,
    legs: List[Dict[str, Any]],
    min_wait_sec: float = 0.75,
    max_wait_sec: float = 3.0,
) -> Dict[str, Any]:
    """
    On-demand IBKR live Mid/IV/Delta fetcher for 1 to 4 user-specified (exp, strike, right) legs.
    Temporarily subscribes only the requested contracts under opt_ts_skew_lock and cancels them cleanly in finally.
    """
    if not legs or len(legs) > 4:
        return {"status": "error", "http_status": 400, "detail": "Provide 1 to 4 option legs."}
    if not ib_client or not ib_client.isConnected() or not state.spx_contract or not state.spx_contract.conId:
        return {"status": "error", "http_status": 503, "detail": "IBKR is offline or SPX contract is not qualified."}

    now_et = datetime.now(ET_TZ)
    snap = state.opt_ts_snapshot if isinstance(state.opt_ts_snapshot, dict) else {}
    snap_pts = snap.get("points") if isinstance(snap.get("points"), list) else []

    parsed: List[Dict[str, Any]] = []
    for idx_l, raw_l in enumerate(legs):
        exp_c = str(raw_l.get("exp") or "").strip()[:8]
        if len(exp_c) != 8 or not exp_c.isdigit():
            return {"status": "error", "http_status": 400, "detail": f"Invalid expiration '{raw_l.get('exp')}'."}
        try:
            k_val = float(raw_l.get("strike") or 0.0)
        except (TypeError, ValueError):
            k_val = 0.0
        if not math.isfinite(k_val) or k_val <= 0:
            return {"status": "error", "http_status": 400, "detail": f"Invalid strike '{raw_l.get('strike')}'."}
        r_c = str(raw_l.get("right") or "C").strip().upper()[:1]
        if r_c not in ("C", "P"):
            r_c = "C"
        tc_c = str(raw_l.get("trading_class") or "SPXW").strip().upper()
        if tc_c not in ("SPX", "SPXW"):
            tc_c = "SPXW"
        lid = str(raw_l.get("id") or f"leg_{idx_l}")

        snap_match = next(
            (p for p in snap_pts if str(p.get("exp") or "")[:8] == exp_c and str(p.get("trading_class") or "SPXW").upper() == tc_c),
            None,
        ) or next((p for p in snap_pts if str(p.get("exp") or "")[:8] == exp_c), None)

        if snap_match and snap_match.get("t_cal") and float(snap_match["t_cal"]) > 0:
            t_cal_l = float(snap_match["t_cal"])
        else:
            exp_dt_d = datetime.strptime(exp_c, "%Y%m%d").date()
            close_t = dtime(9, 30) if tc_c == "SPX" else dtime(16, 0)
            exp_dt_et = datetime.combine(exp_dt_d, close_t, tzinfo=ET_TZ)
            t_cal_l = max((exp_dt_et - now_et).total_seconds(), 0.15 * 86400.0) / (365.0 * 86400.0)

        parsed.append({
            "id": lid,
            "exp": exp_c,
            "strike": k_val,
            "right": r_c,
            "trading_class": tc_c,
            "t_cal": max(t_cal_l, 0.15 / 365.0),
        })

    if state.opt_ts_skew_lock is None:
        state.opt_ts_skew_lock = asyncio.Lock()

    async with state.opt_ts_skew_lock:
        if not ib_client.isConnected():
            return {"status": "error", "http_status": 503, "detail": "IBKR disconnected."}

        protected_con_ids, protected_tickers_by_conid = _get_protected_option_subscriptions()
        spot_ref, spot_src = _resolve_live_spx_ref_spot()

        uniq_specs: Dict[Tuple[str, float, str, str], Any] = {}
        init_reqs = []
        for item in parsed:
            uk = (item["exp"], item["strike"], item["right"], item["trading_class"])
            if uk not in uniq_specs:
                uniq_specs[uk] = None
                init_reqs.append(Option('SPX', item["exp"], float(item["strike"]), item["right"], 'SMART', currency='USD', tradingClass=item["trading_class"]))

        try:
            q_res = await asyncio.wait_for(ib_client.qualifyContractsAsync(*init_reqs), timeout=6.0)
        except Exception as qe:
            print(f" [Custom Option Quotes] Qualify warning: {qe}")
            q_res = []

        for qc in (q_res or []):
            if qc and getattr(qc, "conId", None):
                qk = (
                    str(getattr(qc, "lastTradeDateOrContractMonth", "") or "")[:8],
                    float(getattr(qc, "strike", 0) or 0),
                    str(getattr(qc, "right", "") or ""),
                    str(getattr(qc, "tradingClass", "") or ""),
                )
                uniq_specs[qk] = qc

        # 25-pt snap fallback for any exact strike miss (e.g. >14D non-Friday weeklies)
        retry_reqs = []
        fallback_map: Dict[Tuple[str, float, str, str], List[float]] = {}
        seen_fb = set()
        for item in parsed:
            uk = (item["exp"], item["strike"], item["right"], item["trading_class"])
            if uniq_specs.get(uk) is not None:
                continue
            snapped = float(round(item["strike"] / 25.0) * 25.0)
            cands = [snapped, snapped - 25.0, snapped + 25.0]
            fallback_map[uk] = cands
            for cs in cands:
                fk = (item["exp"], cs, item["right"], item["trading_class"])
                if cs > 0 and fk not in seen_fb and uniq_specs.get(fk) is None:
                    seen_fb.add(fk)
                    retry_reqs.append(Option('SPX', item["exp"], cs, item["right"], 'SMART', currency='USD', tradingClass=item["trading_class"]))
        if retry_reqs:
            try:
                fb_res = await asyncio.wait_for(ib_client.qualifyContractsAsync(*retry_reqs), timeout=6.0)
            except Exception:
                fb_res = []
            for qc in (fb_res or []):
                if qc and getattr(qc, "conId", None):
                    qk = (
                        str(getattr(qc, "lastTradeDateOrContractMonth", "") or "")[:8],
                        float(getattr(qc, "strike", 0) or 0),
                        str(getattr(qc, "right", "") or ""),
                        str(getattr(qc, "tradingClass", "") or ""),
                    )
                    uniq_specs[qk] = qc

        resolved_by_id: Dict[str, Tuple[Dict[str, Any], float, Any]] = {}
        stream_by_conid: Dict[int, Tuple[Any, Any, bool]] = {}
        try:
            for item in parsed:
                uk = (item["exp"], item["strike"], item["right"], item["trading_class"])
                qc = uniq_specs.get(uk)
                eff_k = item["strike"]
                if qc is None:
                    for cs in fallback_map.get(uk, []):
                        fk = (item["exp"], cs, item["right"], item["trading_class"])
                        if uniq_specs.get(fk) is not None:
                            qc = uniq_specs[fk]
                            eff_k = cs
                            break
                if qc is None:
                    resolved_by_id[item["id"]] = (item, eff_k, None)
                    continue

                cid = int(getattr(qc, "conId"))
                if cid in protected_tickers_by_conid:
                    t_obj = protected_tickers_by_conid[cid]
                    is_temp = False
                elif cid in stream_by_conid:
                    t_obj = stream_by_conid[cid][1]
                    is_temp = stream_by_conid[cid][2]
                else:
                    t_obj = ib_client.reqMktData(qc, '', False, False)
                    is_temp = cid not in protected_con_ids
                    stream_by_conid[cid] = (qc, t_obj, is_temp)
                resolved_by_id[item["id"]] = (item, eff_k, t_obj)

            temp_tickers = [t_o for (_, t_o, is_t) in stream_by_conid.values() if is_t]
            if temp_tickers:
                min_steps = max(2, int(round(float(min_wait_sec) / 0.25)))
                max_steps = max(min_steps, int(round(float(max_wait_sec) / 0.25)))
                for step_i in range(max_steps):
                    await asyncio.sleep(0.25)
                    cur_spot, _ = _resolve_live_spx_ref_spot()
                    spot_chk = float(cur_spot if (cur_spot and cur_spot > 0) else (spot_ref or 0.0))
                    ready_cnt = 0
                    for t_o in temp_tickers:
                        mg = getattr(t_o, "modelGreeks", None)
                        mg_iv = getattr(mg, "impliedVol", None) if mg else None
                        mg_und = getattr(mg, "undPrice", None) if mg else None
                        has_iv = bool(mg_iv is not None and not math.isnan(mg_iv) and mg_iv > 0)
                        b_px = getattr(t_o, "bid", None)
                        a_px = getattr(t_o, "ask", None)
                        has_two_sided_tk = bool(
                            b_px is not None and a_px is not None
                            and not math.isnan(b_px) and not math.isnan(a_px)
                            and b_px > 0 and a_px >= b_px
                        )
                        mg_op = getattr(mg, "optPrice", None) if mg else None
                        has_px = has_two_sided_tk or bool(mg_op is not None and not math.isnan(mg_op) and mg_op > 0)
                        und_fresh = True
                        if spot_chk > 0 and mg_und is not None and not math.isnan(mg_und) and mg_und > 100.0:
                            und_fresh = abs(float(mg_und) - spot_chk) <= 2.5
                        elif spot_chk > 0 and has_two_sided_tk:
                            und_fresh = False
                        if has_iv and ((has_two_sided_tk and und_fresh) or (has_px and step_i >= max_steps - 2)):
                            ready_cnt += 1
                    if ready_cnt == len(temp_tickers) and (step_i + 1) >= min_steps:
                        break

            fresh_spot, fresh_src = _resolve_live_spx_ref_spot()
            if fresh_spot and fresh_spot > 0:
                spot_ref = fresh_spot
                spot_src = fresh_src

            quotes_out: Dict[str, Dict[str, Any]] = {}
            for lid, (item, eff_k, t_obj) in resolved_by_id.items():
                if t_obj is None:
                    quotes_out[lid] = {
                        "exp": item["exp"],
                        "requested_strike": item["strike"],
                        "strike": eff_k,
                        "right": item["right"],
                        "trading_class": item["trading_class"],
                        "error": f"No listed {item['trading_class']} contract near {int(round(item['strike']))}{item['right']}.",
                    }
                    continue
                iv_v, bid_v, ask_v, mid_v, del_v, src_v = _extract_opt_quote_and_iv(
                    t_obj, spot_ref, eff_k, item["t_cal"], fallback_iv_source="modelGreeks", right=item["right"]
                )
                mg_u = getattr(getattr(t_obj, "modelGreeks", None), "undPrice", None)
                und_p_out = round(float(mg_u), 2) if (isinstance(mg_u, (int, float)) and math.isfinite(mg_u) and mg_u > 0) else None
                quotes_out[lid] = {
                    "exp": item["exp"],
                    "requested_strike": item["strike"],
                    "strike": eff_k,
                    "right": item["right"],
                    "trading_class": item["trading_class"],
                    "iv": iv_v,
                    "bid": bid_v,
                    "ask": ask_v,
                    "mid": mid_v,
                    "delta": del_v,
                    "iv_source": src_v,
                    "und_price": und_p_out,
                }

            return {
                "status": "ok",
                "spot_ref": round(float(spot_ref), 2) if spot_ref else None,
                "spot_source": spot_src,
                "as_of_et": now_et.strftime("%H:%M:%S ET"),
                "quotes": quotes_out,
            }
        finally:
            for cid, (qc, _, is_temp) in stream_by_conid.items():
                if is_temp and cid not in protected_con_ids:
                    try:
                        ib_client.cancelMktData(qc)
                    except Exception:
                        pass


async def stage_tws_options_order(
    ib_client,
    legs: List[Dict[str, Any]],
    qty: int = 1,
    limit_price: float = 0.0,
    tif: str = "DAY",
    outside_rth: bool = False,
    order_ref: str = "Overvix",
    underlying: str = "SPX",
) -> Dict[str, Any]:
    """
    Create and send an UNTRANSMITTED single-leg or BAG combo SPX/XSP options limit order to IBKR TWS.
    `order.transmit = False` is ALWAYS hardcoded so the order is staged in TWS for manual review/transmit.
    """
    if not legs or len(legs) > 4:
        return {"status": "error", "http_status": 400, "detail": "Provide 1 to 4 option legs."}
    sym = str(underlying or "SPX").strip().upper()
    if sym not in ("SPX", "XSP"):
        return {"status": "error", "http_status": 400, "detail": "Unsupported underlying; use SPX or XSP."}
    if Contract is None or ComboLeg is None or LimitOrder is None or Option is None:
        return {"status": "error", "http_status": 503, "detail": "IBKR contract/order classes are unavailable."}
    if not ib_client or not ib_client.isConnected():
        return {"status": "error", "http_status": 503, "detail": "IBKR TWS is offline or not connected."}

    try:
        qty_i = max(1, min(500, int(qty or 1)))
    except (TypeError, ValueError):
        qty_i = 1

    try:
        raw_lmt = float(limit_price)
    except (TypeError, ValueError):
        return {"status": "error", "http_status": 400, "detail": "Invalid limit price."}
    if not math.isfinite(raw_lmt):
        return {"status": "error", "http_status": 400, "detail": "Limit price must be finite."}

    tif_clean = str(tif or "DAY").strip().upper()
    if tif_clean not in ("DAY", "GTC"):
        tif_clean = "DAY"

    parsed: List[Dict[str, Any]] = []
    for raw_l in legs:
        exp_c = str(raw_l.get("exp") or "").strip()[:8]
        if len(exp_c) != 8 or not exp_c.isdigit():
            return {"status": "error", "http_status": 400, "detail": f"Invalid expiration '{raw_l.get('exp')}'. Select a live calendar date."}
        try:
            k_val = float(raw_l.get("strike") or 0.0)
        except (TypeError, ValueError):
            k_val = 0.0
        if not math.isfinite(k_val) or k_val <= 0:
            return {"status": "error", "http_status": 400, "detail": f"Invalid strike '{raw_l.get('strike')}'."}
        r_c = str(raw_l.get("right") or "C").strip().upper()[:1]
        if r_c not in ("C", "P"):
            return {"status": "error", "http_status": 400, "detail": f"Invalid option right '{raw_l.get('right')}'."}
        if sym == "XSP":
            tc_c = "XSP"
        else:
            tc_c = str(raw_l.get("trading_class") or "SPXW").strip().upper()
            if tc_c not in ("SPX", "SPXW"):
                tc_c = "SPXW"
        try:
            side_i = -1 if int(raw_l.get("side") or 1) < 0 else 1
        except (TypeError, ValueError):
            side_i = 1
        try:
            ratio_i = max(1, min(20, int(raw_l.get("ratio") or 1)))
        except (TypeError, ValueError):
            ratio_i = 1
        parsed.append({
            "exp": exp_c,
            "strike": k_val,
            "right": r_c,
            "trading_class": tc_c,
            "side": side_i,
            "ratio": ratio_i,
        })

    if state.opt_ts_skew_lock is None:
        state.opt_ts_skew_lock = asyncio.Lock()

    uniq_specs: Dict[Tuple[str, float, str, str], Any] = {}
    uniq_xsp_base: Dict[Tuple[str, float, str], Any] = {}
    init_reqs = []
    for item in parsed:
        uk = (item["exp"], item["strike"], item["right"], item["trading_class"])
        if uk not in uniq_specs:
            uniq_specs[uk] = None
            init_reqs.append(Option(sym, item["exp"], float(item["strike"]), item["right"], "SMART", currency="USD", tradingClass=item["trading_class"]))

    async with state.opt_ts_skew_lock:
        if not ib_client.isConnected():
            return {"status": "error", "http_status": 503, "detail": "IBKR disconnected."}
        try:
            q_res = await asyncio.wait_for(ib_client.qualifyContractsAsync(*init_reqs), timeout=8.0)
        except Exception as qe:
            return {"status": "error", "http_status": 502, "detail": f"IBKR contract qualification failed: {qe}"}

        for qc in (q_res or []):
            if qc and getattr(qc, "conId", None):
                q_exp = str(getattr(qc, "lastTradeDateOrContractMonth", "") or "")[:8]
                q_k = float(getattr(qc, "strike", 0) or 0)
                q_r = str(getattr(qc, "right", "") or "")
                q_tc = str(getattr(qc, "tradingClass", "") or "")
                uniq_specs[(q_exp, q_k, q_r, q_tc)] = qc
                uniq_xsp_base[(q_exp, q_k, q_r)] = qc

        if sym == "XSP":
            missing_reqs = []
            seen_miss = set()
            for item in parsed:
                uk = (item["exp"], item["strike"], item["right"], item["trading_class"])
                bk = (item["exp"], item["strike"], item["right"])
                if uniq_specs.get(uk) is None and uniq_xsp_base.get(bk) is None and bk not in seen_miss:
                    seen_miss.add(bk)
                    missing_reqs.append(Option("XSP", item["exp"], float(item["strike"]), item["right"], "SMART", currency="USD"))
            if missing_reqs:
                try:
                    fb_res = await asyncio.wait_for(ib_client.qualifyContractsAsync(*missing_reqs), timeout=6.0)
                except Exception:
                    fb_res = []
                for qc in (fb_res or []):
                    if qc and getattr(qc, "conId", None):
                        q_exp = str(getattr(qc, "lastTradeDateOrContractMonth", "") or "")[:8]
                        q_k = float(getattr(qc, "strike", 0) or 0)
                        q_r = str(getattr(qc, "right", "") or "")
                        q_tc = str(getattr(qc, "tradingClass", "") or "XSP")
                        uniq_specs[(q_exp, q_k, q_r, q_tc)] = qc
                        uniq_xsp_base[(q_exp, q_k, q_r)] = qc

    qualified_legs: List[Tuple[Dict[str, Any], Any]] = []
    for item in parsed:
        uk = (item["exp"], item["strike"], item["right"], item["trading_class"])
        qc = uniq_specs.get(uk)
        if (not qc or not getattr(qc, "conId", None)) and sym == "XSP":
            qc = uniq_xsp_base.get((item["exp"], item["strike"], item["right"]))
        if not qc or not getattr(qc, "conId", None):
            return {
                "status": "error",
                "http_status": 400,
                "detail": f"Contract not found in IBKR for {sym} {item['exp']} {item['strike']:g}{item['right']} ({item['trading_class']}). Verify strike & expiry.",
            }
        qualified_legs.append((item, qc))

    if len(qualified_legs) == 1:
        item, qc = qualified_legs[0]
        action = "BUY" if item["side"] > 0 else "SELL"
        total_qty = qty_i * item["ratio"]
        raw_px = abs(raw_lmt)
        if sym == "XSP":
            lmt_price = round(raw_px * 100.0) / 100.0 if raw_px < 3.0 else round(raw_px * 20.0) / 20.0
            min_px = 0.01
        else:
            lmt_price = round(raw_px * 20.0) / 20.0 if raw_px < 3.0 else round(raw_px * 10.0) / 10.0
            min_px = 0.05
        lmt_price = round(lmt_price, 2)
        if lmt_price < min_px:
            return {"status": "error", "http_status": 400, "detail": f"Single-leg {sym} limit price must be at least ${min_px:.2f}."}
        signed_lmt = lmt_price if action == "BUY" else -lmt_price
        contract = qc
        legs_summary = [{
            "action": action,
            "ratio": item["ratio"],
            "exp": item["exp"],
            "strike": item["strike"],
            "right": item["right"],
            "trading_class": getattr(qc, "tradingClass", None) or item["trading_class"],
            "con_id": int(qc.conId),
        }]
    else:
        g = qualified_legs[0][0]["ratio"]
        for item, _ in qualified_legs[1:]:
            g = math.gcd(g, item["ratio"])
        total_qty = qty_i * g

        tick_mult = 100.0 if sym == "XSP" else 20.0
        rounded_signed = round(round(raw_lmt * tick_mult) / tick_mult, 2)
        if rounded_signed >= 0:
            action = "BUY"
            lmt_price = round(abs(rounded_signed), 2)
        else:
            action = "SELL"
            lmt_price = round(abs(rounded_signed), 2)
        signed_lmt = rounded_signed

        combo_legs = []
        legs_summary = []
        for item, qc in qualified_legs:
            leg_ratio = max(1, item["ratio"] // g)
            user_action = "BUY" if item["side"] > 0 else "SELL"
            # TWS inverts ComboLeg actions on a SELL BAG order
            cl_action = user_action if action == "BUY" else ("SELL" if user_action == "BUY" else "BUY")
            combo_legs.append(ComboLeg(
                conId=int(qc.conId),
                ratio=leg_ratio,
                action=cl_action,
                exchange=getattr(qc, "exchange", None) or "SMART",
            ))
            legs_summary.append({
                "action": user_action,
                "combo_action": cl_action,
                "ratio": leg_ratio,
                "exp": item["exp"],
                "strike": item["strike"],
                "right": item["right"],
                "trading_class": getattr(qc, "tradingClass", None) or item["trading_class"],
                "con_id": int(qc.conId),
            })
        contract = Contract(symbol=sym, secType="BAG", currency="USD", exchange="SMART", comboLegs=combo_legs)

    order = LimitOrder(action, total_qty, lmt_price)
    order.tif = tif_clean
    order.outsideRth = bool(outside_rth)
    order.transmit = False  # HARDCODED: never transmit automatically
    order.orderRef = str(order_ref or "Overvix")[:40]

    benign_codes = {399, 2104, 2106, 2107, 2108, 2109, 2158, 2161}
    captured_errors: List[Tuple[int, int, str]] = []

    def _on_ib_error(*args):
        req_id = int(args[0]) if len(args) > 0 and args[0] is not None else -1
        err_code = int(args[1]) if len(args) > 1 and args[1] is not None else 0
        err_msg = str(args[2]) if len(args) > 2 and args[2] is not None else ""
        if err_code not in benign_codes:
            captured_errors.append((req_id, err_code, err_msg))

    has_err_ev = hasattr(ib_client, "errorEvent")
    if has_err_ev:
        ib_client.errorEvent += _on_ib_error

    try:
        trade = ib_client.placeOrder(contract, order)
        await asyncio.sleep(0.6)
    except Exception as pe:
        return {"status": "error", "http_status": 502, "detail": f"TWS placeOrder error: {pe}"}
    finally:
        if has_err_ev:
            try:
                ib_client.errorEvent -= _on_ib_error
            except Exception:
                pass

    placed_order_id = int(getattr(getattr(trade, "order", None), "orderId", 0) or 0)
    perm_id = int(getattr(getattr(trade, "order", None), "permId", 0) or 0)
    order_status = str(getattr(getattr(trade, "orderStatus", None), "status", "") or "PendingSubmit")

    matching_errs = [e for e in captured_errors if e[0] == placed_order_id or placed_order_id == 0]
    if matching_errs or (order_status in ("Cancelled", "ApiCancelled", "Inactive") and captured_errors):
        err_use = matching_errs[0] if matching_errs else captured_errors[0]
        _, err_code, err_msg = err_use
        hint = ""
        if err_code == 321 or "read-only" in err_msg.lower():
            hint = " Disable 'Read-Only API' in TWS -> File -> Global Configuration -> API -> Settings."
        return {
            "status": "error",
            "http_status": 400,
            "detail": f"IBKR Error {err_code}: {err_msg}{hint}",
        }

    return {
        "status": "ok",
        "underlying": sym,
        "order_id": placed_order_id,
        "perm_id": perm_id,
        "action": action,
        "quantity": total_qty,
        "limit_price": lmt_price,
        "signed_limit_price": signed_lmt,
        "tif": tif_clean,
        "outside_rth": bool(outside_rth),
        "transmit": False,
        "order_status": order_status,
        "legs_summary": legs_summary,
    }


async def resolve_and_subscribe_rr_contracts(ib_client):
    """
    Resolve and subscribe to SPX Equal-Delta 25Δ/10Δ Smile (1D SPXW, 9D SPXW, Constant-30D Near/Far SPX, 90D SPX)
    plus SPX 4M OTM Risk Reversal (~120 DTE). NDX/QQQ skew subscriptions are intentionally disabled.
    """
    now_et = datetime.now(ET_TZ)
    today = now_et.date()

    # 1. SPX Equal-Delta 25Δ Volatility Surface (1D SPXW, 9D SPXW, Constant-30D Near/Far SPX, 90D SPX)
    try:
        if state.spx_contract and state.spx_contract.conId:
            chains = await ib_client.reqSecDefOptParamsAsync('SPX', '', 'IND', state.spx_contract.conId)
            spx_monthly = next((c for c in chains if c.exchange in ('SMART', 'CBOE') and c.tradingClass == 'SPX'), None)
            spxw_weekly = next((c for c in chains if c.exchange in ('SMART', 'CBOE') and c.tradingClass == 'SPXW'), None)
            spx_chain = spx_monthly or spxw_weekly or (chains[0] if chains else None)
            if spx_chain:
                tc = spx_chain.tradingClass or 'SPX'
                spx_strikes = sorted({float(k) for k in (spx_chain.strikes or []) if k and float(k) > 0})
                spxw_strikes = sorted({float(k) for k in ((spxw_weekly.strikes if spxw_weekly else spx_chain.strikes) or []) if k and float(k) > 0})
                state.spx_rr_chain_strikes = spx_strikes
                state.spx_rr_spxw_strikes = spxw_strikes
                state.spx_rr_trading_class = tc

                spx_spot = state.latest_spx_close if (state.latest_spx_close and state.latest_spx_close > 0) else 7180.0
                vol_30_ref = state.latest_vix_close if (state.latest_vix_close and state.latest_vix_close > 0) else 20.0
                vol_9_ref = state.latest_vix9d_close if (state.latest_vix9d_close and state.latest_vix9d_close > 0) else vol_30_ref
                vol_1_ref = state.latest_vix1d_close if (state.latest_vix1d_close and state.latest_vix1d_close > 0) else vol_9_ref
                vol_90_ref = state.latest_vix3m_close if (state.latest_vix3m_close and state.latest_vix3m_close > 0) else vol_30_ref

                selected = select_constant_30d_expirations(spx_chain.expirations, today)
                # Fallback to SPXW if standard SPX monthly chain missed a bracket
                tc_30 = tc
                strikes_30 = spx_strikes
                if (selected.get("near") is None or selected.get("far") is None) and tc == 'SPX' and spxw_weekly:
                    selected_w = select_constant_30d_expirations(spxw_weekly.expirations, today)
                    if selected_w.get("near") and selected_w.get("far"):
                        selected = selected_w
                        tc_30 = 'SPXW'
                        strikes_30 = spxw_strikes
                        state.spx_rr_trading_class = 'SPXW'

                d1_chain = spxw_weekly or spx_chain
                d1_tc = d1_chain.tradingClass or 'SPXW'
                d1_sel = select_target_dte_expiration(d1_chain.expirations, today, target_dte=1, min_dte=1, max_dte=5)
                if d1_sel is None and d1_chain is not spx_chain:
                    d1_tc = tc
                    d1_sel = select_target_dte_expiration(spx_chain.expirations, today, target_dte=1, min_dte=1, max_dte=5)

                d9_chain = spxw_weekly or spx_chain
                d9_tc = d9_chain.tradingClass or 'SPXW'
                d9_sel = select_target_dte_expiration(d9_chain.expirations, today, target_dte=9, min_dte=5, max_dte=15)
                if d9_sel is None and d9_chain is not spx_chain:
                    d9_tc = tc
                    d9_sel = select_target_dte_expiration(spx_chain.expirations, today, target_dte=9, min_dte=5, max_dte=15)

                d90_chain = spx_monthly or spx_chain
                d90_tc = d90_chain.tradingClass or 'SPX'
                d90_sel = select_target_dte_expiration(d90_chain.expirations, today, target_dte=90, min_dte=65, max_dte=120)

                role_configs = [
                    ("d1",   d1_sel,               d1_tc,  spxw_strikes if d1_tc == 'SPXW' else spx_strikes, vol_1_ref),
                    ("d9",   d9_sel,               d9_tc,  spxw_strikes if d9_tc == 'SPXW' else spx_strikes, vol_9_ref),
                    ("near", selected.get("near"), tc_30,  strikes_30,                                        vol_30_ref),
                    ("far",  selected.get("far"),  tc_30,  strikes_30,                                        vol_30_ref),
                    ("d90",  d90_sel,              d90_tc, spx_strikes,                                       vol_90_ref),
                ]

                meta_roles = []
                for role, sel, tc_def, r_strikes, r_vol in role_configs:
                    if not sel:
                        continue
                    exp_str, dte_val = sel
                    r_step = _spx_strike_step(exp_str, dte_val, tc_def, is_far_wing=False)
                    r_step_10d = _spx_strike_step(exp_str, dte_val, tc_def, is_far_wing=True)
                    t_yr_ovr = _compute_short_dte_t_yr(exp_str, dte_val, tc_def, now_et) if dte_val <= 5 else None
                    # Keep locked tenor strikes across reconnects if still matching expiry
                    existing = state.spx_rr_tenors.get(role)
                    if existing and existing.get("exp") == exp_str and existing.get("strikes"):
                        put_k, atm_k, call_k = existing["strikes"]
                        ex_10 = existing.get("strikes_10d") or (None, None)
                        tc_role = existing.get("trading_class", tc_def)
                        if ex_10[0] and ex_10[1]:
                            put10_k, call10_k = ex_10[0], ex_10[1]
                        else:
                            put10_k, call10_k = compute_10d_wing_strikes(
                                spx_spot, r_vol, dte_val, put_k, call_k, available_strikes=r_strikes, step=r_step_10d,
                                t_yr_override=t_yr_ovr,
                            )
                    else:
                        put_k, atm_k, call_k = compute_25d_smile_strikes(
                            spx_spot, r_vol, dte_val, available_strikes=r_strikes, step=r_step,
                            t_yr_override=t_yr_ovr,
                        )
                        put10_k, call10_k = compute_10d_wing_strikes(
                            spx_spot, r_vol, dte_val, put_k, call_k, available_strikes=r_strikes, step=r_step_10d,
                            t_yr_override=t_yr_ovr,
                        )
                        tc_role = tc_def
                    meta_roles.append((role, exp_str, dte_val, tc_role, (put_k, atm_k, call_k, put10_k, call10_k)))

                if meta_roles:
                    new_tenors, resolved_meta = await _qualify_rr_tenor_roles(ib_client, meta_roles)
                    if new_tenors:
                        state.spx_rr_tenors = new_tenors
                        if state.spx_rr_ref_spot is None:
                            state.spx_rr_ref_spot = spx_spot
                            state.spx_rr_ref_time = datetime.now(ET_TZ).strftime('%H:%M ET')
                            state.spx_rr_ref_mode = 'session_close'
                        role_tags = {"d1": "1D", "d9": "9D", "near": "T1", "far": "T2", "d90": "90D"}
                        summary_parts = [
                            f"{role_tags.get(r, r)} ({e_s}, {d_v}d): "
                            f"{f'{sk[3]:.0f}/' if len(sk) >= 5 and sk[3] else ''}"
                            f"P{sk[0]:.0f}/A{sk[1]:.0f}/C{sk[2]:.0f}"
                            f"{f'/{sk[4]:.0f}' if len(sk) >= 5 and sk[4] else ''}"
                            for r, e_s, d_v, _, sk in resolved_meta if r in new_tenors
                        ]
                        print(f" [30D Surface] SPX {' | '.join(summary_parts)}")
    except Exception as e:
        print(f" [30D Smile] Warning: Failed to resolve SPX 30D smile contracts: {e}")

    # 2. SPX 4M OTM Risk Reversal (10% OTM Call vs 15% OTM Put ~120 DTE)
    try:
        if state.spx_contract and state.spx_contract.conId:
            chains = await ib_client.reqSecDefOptParamsAsync('SPX', '', 'IND', state.spx_contract.conId)
            spx_chain = next((c for c in chains if c.exchange in ('SMART', 'CBOE') and c.tradingClass in ('SPX', 'SPXW')), None)
            if not spx_chain and chains:
                spx_chain = chains[0]
            if spx_chain:
                valid_exps_4m = []
                for exp_str in spx_chain.expirations:
                    try:
                        d = datetime.strptime(exp_str, '%Y%m%d').date()
                        dte = (d - today).days
                        if 100 <= dte <= 165:
                            valid_exps_4m.append((abs(dte - 120), exp_str, dte))
                    except Exception:
                        pass
                if valid_exps_4m:
                    valid_exps_4m.sort(key=lambda x: x[0])
                    target_exp_4m = valid_exps_4m[0][1]
                    target_dte_4m = valid_exps_4m[0][2]
                    
                    # Anchor strike selection strictly to official session reference close (latest_spx_close)
                    # to prevent strike jumping during intraday reconnects or spot market fluctuations
                    spx_spot = state.latest_spx_close if (state.latest_spx_close and state.latest_spx_close > 0) else 7340.0
                    call_strike_4m = round((spx_spot * 1.10) / 25.0) * 25.0
                    put_strike_4m = round((spx_spot * 0.85) / 25.0) * 25.0

                    # Lock strikes for the session
                    if state.spx_4m_locked_strikes:
                        target_exp_4m, call_strike_4m, put_strike_4m = state.spx_4m_locked_strikes
                    else:
                        state.spx_4m_locked_strikes = (target_exp_4m, call_strike_4m, put_strike_4m)
                        state.spx_4m_ref_spot = spx_spot
                        state.spx_4m_ref_time = datetime.now(ET_TZ).strftime('%H:%M ET')
                        state.spx_4m_ref_mode = 'session_close'

                    call_opt_4m = Option('SPX', target_exp_4m, call_strike_4m, 'C', 'SMART', tradingClass='SPX')
                    put_opt_4m = Option('SPX', target_exp_4m, put_strike_4m, 'P', 'SMART', tradingClass='SPX')
                    q_4m = await ib_client.qualifyContractsAsync(call_opt_4m, put_opt_4m)
                    if len(q_4m) == 2:
                        state.spx_4m_rr_call_contract = q_4m[0]
                        state.spx_4m_rr_put_contract = q_4m[1]
                        state.spx_4m_rr_call_ticker = ib_client.reqMktData(state.spx_4m_rr_call_contract, '106', False, False)
                        state.spx_4m_rr_put_ticker = ib_client.reqMktData(state.spx_4m_rr_put_contract, '106', False, False)
                        print(f" [4M Skew] SPX 4M OTM RR subscribed ({target_exp_4m}, {target_dte_4m}d): C{call_strike_4m} (+10%) / P{put_strike_4m} (-15%) [Ref: {spx_spot:.2f}]")
    except Exception as e:
        print(f" [4M Skew] Warning: Failed to resolve SPX 4M RR contracts: {e}")


async def resolve_and_subscribe_vix_futures(ib_client):
    """
    Resolve and subscribe to standard monthly VIX futures (M1..M8) from CFE.
    Filters out weeklys (e.g. VX47X6) and keeps standard monthly contracts (e.g. VXZ6, VXF7..).
    """
    if Future is None or ib_client is None:
        return
    try:
        details = await ib_client.reqContractDetailsAsync(Future(symbol='VIX', exchange='CFE', currency='USD'))
        if not details:
            print("[IBKR] Warning: No VIX futures details found.")
            return

        today_iso = datetime.now(ET_TZ).strftime('%Y%m%d')
        monthlies = []
        for d in details:
            c = d.contract
            ls = str(getattr(c, 'localSymbol', '') or '')
            exp = str(getattr(c, 'lastTradeDateOrContractMonth', '') or '')
            if exp < today_iso:
                continue
            if len(ls) in (4, 5) and ls.startswith('VX'):
                month_code = ls[2:-1]
                if month_code.isalpha():
                    monthlies.append(c)

        monthlies.sort(key=lambda c: getattr(c, 'lastTradeDateOrContractMonth', ''))
        chosen = monthlies[:8]
        if not chosen:
            print("[IBKR] Warning: No valid monthly VIX futures candidates found.")
            return

        state.vix_futures_contracts = chosen
        state.vix_futures_tickers = []
        for c in chosen:
            t = ib_client.reqMktData(c, '', False, False)
            state.vix_futures_tickers.append(t)

        # Fetch 4D daily bars in parallel for M1/M2 so VX30 has exact prior settlement closes
        async def _fetch_fut_daily(contract_obj):
            return await ib_client.reqHistoricalDataAsync(
                contract_obj,
                endDateTime='',
                durationStr='4 D',
                barSizeSetting='1 day',
                whatToShow='TRADES',
                useRTH=False,
                formatDate=1,
            )

        try:
            bars_results = await asyncio.wait_for(
                asyncio.gather(*[_fetch_fut_daily(c) for c in chosen], return_exceptions=True),
                timeout=4.0,
            )
            prev_map: Dict[str, float] = {}
            daily_map: Dict[str, List[Tuple[str, float]]] = {}
            for c, res in zip(chosen, bars_results):
                ls = getattr(c, 'localSymbol', '') or ''
                if not ls or isinstance(res, Exception) or not res:
                    continue
                valid_bars: List[Tuple[str, float]] = []
                for b in res:
                    d_str = str(getattr(b, 'date', '') or '').replace('-', '')[:8]
                    c_val = getattr(b, 'close', None)
                    if d_str and c_val is not None and not math.isnan(float(c_val)) and float(c_val) > 0:
                        valid_bars.append((d_str, round(float(c_val), 2)))
                if valid_bars:
                    daily_map[ls] = valid_bars
                    prior_bars = [v for v in valid_bars if v[0] < today_iso]
                    if prior_bars:
                        prev_map[ls] = prior_bars[-1][1]
                    elif len(valid_bars) >= 2:
                        prev_map[ls] = valid_bars[-2][1]
            state.vix_futures_prev_closes = prev_map
            state.vix_futures_daily_closes = daily_map
        except Exception as fe:
            print(f" [VIX Futures] Warning: Daily close lookup skipped: {fe}")

        symbols_str = ", ".join(f"{c.localSymbol}({c.lastTradeDateOrContractMonth})" for c in chosen)
        print(f" [VIX Futures] Subscribed to {len(chosen)} monthly futures: {symbols_str}")
    except Exception as e:
        print(f" [VIX Futures] Warning: Failed to resolve/subscribe VIX futures: {e}")


async def connect_and_init_ibkr(host: str, port: int, client_id: int):
    """
    Connect to IBKR, qualify contracts, fetch historical bars, and subscribe to market data.
    """
    if IB is None:
        print("[IBKR Error] Neither 'ib-async' nor 'ib_insync' is installed.")
        return False

    state.ib = IB()
    ports_to_try = [port] + [p for p in COMMON_IBKR_PORTS if p != port]

    connected = False
    for p in ports_to_try:
        try:
            print(f"[IBKR] Attempting connection to {host}:{p} (ClientId: {client_id})...")
            await state.ib.connectAsync(host, p, clientId=client_id, timeout=3)
            connected = True
            state.port = p
            state.is_connected = True
            print(f" Connected successfully to IBKR on port {p}!")
            break
        except Exception as e:
            print(f"  Could not connect on port {p}: {e}")

    if not connected:
        print(f"[IBKR Error] Failed to connect to IBKR at {host} on ports {ports_to_try}.")
        state.is_connected = False
        return False

    # Request real-time streaming market data (type 1). Type 3 suppresses live streaming on Cboe correlation indexes (e.g. COR1M).
    state.ib.reqMarketDataType(1)

    # 1. Qualify Contracts
    state.spx_contract = Index('SPX', 'CBOE', 'USD')
    state.vix_contract = Index('VIX', 'CBOE', 'USD')
    state.vix3m_contract = Index('VIX3M', 'CBOE', 'USD')
    state.vix9d_contract = Index('VIX9D', 'CBOE', 'USD')
    state.vix1d_contract = Index('VIX1D', 'CBOE', 'USD')
    state.vvix_contract = Index('VVIX', 'CBOE', 'USD')
    state.ndx_contract = Index('NDX', 'NASDAQ', 'USD')
    state.vxn_contract = Index('VXN', 'CBOE', 'USD')
    state.cor1m_contract = Index('COR1M', 'CBOE', 'USD')

    print("[IBKR] Qualifying index contracts (SPX, VIX, VIX3M, VIX9D, VIX1D, VVIX, NDX, VXN, COR1M) & resolving ES future...")
    _, state.es_contract = await asyncio.gather(
        state.ib.qualifyContractsAsync(state.spx_contract, state.vix_contract, state.ndx_contract, state.vxn_contract),
        resolve_front_es_contract(state.ib)
    )
    try:
        await state.ib.qualifyContractsAsync(state.vix3m_contract)
    except Exception:
        print("  VIX3M qualification failed. Trying legacy symbol VXV...")
        state.vix3m_contract = Index('VXV', 'CBOE', 'USD')
        await state.ib.qualifyContractsAsync(state.vix3m_contract)

    for idx_name, idx_contract in (("VIX1D", state.vix1d_contract), ("VIX9D", state.vix9d_contract), ("VVIX", state.vvix_contract)):
        try:
            await state.ib.qualifyContractsAsync(idx_contract)
        except Exception as e:
            print(f" [IBKR] Warning: {idx_name} qualification failed: {e}")

    try:
        await state.ib.qualifyContractsAsync(state.cor1m_contract)
        print(f" COR1M: conId={state.cor1m_contract.conId}, symbol={state.cor1m_contract.symbol}")
    except Exception as e:
        print(f" [IBKR] Warning: COR1M qualification failed: {e}")

    print(f" SPX: conId={state.spx_contract.conId}, symbol={state.spx_contract.symbol}")
    print(f" VIX: conId={state.vix_contract.conId}, symbol={state.vix_contract.symbol}")
    print(f" VIX3M: conId={state.vix3m_contract.conId}, symbol={state.vix3m_contract.symbol}")
    if state.vix1d_contract and state.vix1d_contract.conId:
        print(f" VIX1D: conId={state.vix1d_contract.conId}, symbol={state.vix1d_contract.symbol}")
    if state.vix9d_contract and state.vix9d_contract.conId:
        print(f" VIX9D: conId={state.vix9d_contract.conId}, symbol={state.vix9d_contract.symbol}")
    if state.vvix_contract and state.vvix_contract.conId:
        print(f" VVIX: conId={state.vvix_contract.conId}, symbol={state.vvix_contract.symbol}")
    print(f" NDX: conId={state.ndx_contract.conId}, symbol={state.ndx_contract.symbol}")
    print(f" VXN: conId={state.vxn_contract.conId}, symbol={state.vxn_contract.symbol}")
    if state.es_contract:
        print(f" ES: conId={state.es_contract.conId}, localSymbol={state.es_contract.localSymbol}, exp={state.es_contract.lastTradeDateOrContractMonth}")
    else:
        print(" ES: Unavailable (GTH ES+VIX monitoring disabled)")

    # 2. Fetch Historical Bars (Spot-Vol, Intraday 1D, Weekly 5D, Macro 1Y, Intraday Correlation)
    await refresh_historical_data()

    # 3. Subscribe to Real-Time Streaming Tickers
    print("[IBKR] Subscribing to live market data streams (SPX, VIX, VIX3M, VIX9D, VIX1D, VVIX, NDX, VXN, ES, COR1M)...")
    state.spx_ticker = state.ib.reqMktData(state.spx_contract, '', False, False)
    state.vix_ticker = state.ib.reqMktData(state.vix_contract, '', False, False)
    state.vix3m_ticker = state.ib.reqMktData(state.vix3m_contract, '', False, False)
    if state.vix9d_contract and state.vix9d_contract.conId:
        state.vix9d_ticker = state.ib.reqMktData(state.vix9d_contract, '', False, False)
    if state.vix1d_contract and state.vix1d_contract.conId:
        state.vix1d_ticker = state.ib.reqMktData(state.vix1d_contract, '', False, False)
    if state.vvix_contract and state.vvix_contract.conId:
        state.vvix_ticker = state.ib.reqMktData(state.vvix_contract, '', False, False)
    state.ndx_ticker = state.ib.reqMktData(state.ndx_contract, '', False, False)
    state.vxn_ticker = state.ib.reqMktData(state.vxn_contract, '', False, False)
    if state.cor1m_contract and state.cor1m_contract.conId:
        state.cor1m_ticker = state.ib.reqMktData(state.cor1m_contract, '', False, False)
        try:
            c_bars = await state.ib.reqHistoricalDataAsync(
                state.cor1m_contract, endDateTime='', durationStr='2 D', barSizeSetting='1 day', whatToShow='TRADES', useRTH=True, formatDate=1
            )
            if c_bars:
                state.cor1m_val = float(c_bars[-1].close)
                print(f" [COR1M] Baseline Close: {state.cor1m_val:.2f}")
        except Exception as e:
            print(f" [COR1M] Warning fetching baseline bars: {e}")
    if state.es_contract:
        state.es_ticker = state.ib.reqMktData(state.es_contract, '', False, False)

    # 4. Resolve & Subscribe to 25Δ Risk Reversal Options Contracts (SPX & QQQ)
    await resolve_and_subscribe_rr_contracts(state.ib)
    asyncio.create_task(_refine_rr_tenors_from_live_greeks(state.ib))

    # 5. Resolve & Subscribe to Standard Monthly VIX Futures Contracts (M1 .. M8)
    await resolve_and_subscribe_vix_futures(state.ib)

    for _ in range(8):
        await asyncio.sleep(0.2)
        _, s1 = get_current_price(state.spx_ticker, state.latest_spx_close)
        _, s2 = get_current_price(state.vix_ticker, state.latest_vix_close)
        _, s3 = get_current_price(state.vix3m_ticker, state.latest_vix3m_close)
        _, s4 = get_current_price(state.ndx_ticker, state.latest_ndx_close)
        _, s5 = get_current_price(state.vxn_ticker, state.latest_vxn_close)
        if all(s in LIVE_TICK_SOURCES for s in (s1, s2, s3, s4, s5)):
            break

    # 6. Initial SPX Options Term Structure & Forward IV Snapshot (after live SPX/ES ticks settle)
    asyncio.create_task(fetch_spx_option_term_structure(state.ib))

    now_init_et = datetime.now(ET_TZ)
    if classify_market_window(now_init_et)["is_rth_window"]:
        await subscribe_live_bar_streams(now_init_et.strftime('%Y-%m-%d'))

    print(" IBKR Engine initialized and streaming successfully.\n")
    return True


def bars_to_df(bars, col_name: str) -> pd.DataFrame:
    """
    Convert raw IBKR historical bars into a timezone-aware Eastern DataFrame with date, time, and day columns.
    """
    empty_df = pd.DataFrame(columns=['date_et', 'time', 'day', col_name])
    if not bars:
        return empty_df
    try:
        df = util.df(bars)
        if df is None or df.empty or 'date' not in df.columns or 'close' not in df.columns:
            return empty_df
        df['date'] = pd.to_datetime(df['date'])
        if df['date'].dt.tz is not None:
            df['date_et'] = df['date'].dt.tz_convert('US/Eastern')
        else:
            df['date_et'] = df['date'].dt.tz_localize('UTC').dt.tz_convert('US/Eastern')
        df['time'] = df['date_et'].dt.time
        df['day'] = df['date_et'].dt.date
        df = df.rename(columns={'close': col_name})
        return df[['date_et', 'time', 'day', col_name]]
    except Exception as e:
        print(f"[bars_to_df] Error parsing {col_name}: {e}")
        return empty_df


def series_from_df(df: pd.DataFrame, col_name: str, filter_rth: bool = True) -> pd.Series:
    """
    Extract a timezone-normalized pd.Series indexed by 'YYYY-MM-DD HH:MM' from bars DataFrame.
    """
    if df is None or df.empty or col_name not in df.columns:
        return pd.Series(dtype=float, name=col_name)
    df_copy = df.copy()
    if filter_rth:
        df_copy = df_copy[(df_copy['time'] >= pd.to_datetime('09:30').time()) & 
                          (df_copy['time'] <= pd.to_datetime('16:00').time())].copy()
    df_copy['date_str'] = df_copy['date_et'].dt.strftime('%Y-%m-%d %H:%M')
    return df_copy.drop_duplicates(subset=['date_str']).set_index('date_str')[col_name]


def resample_30m_to_session(df: pd.DataFrame, target_size: str, col_name: str) -> pd.Series:
    """
    Resample 30-min bars to session-anchored 2-hour or 4-hour bars starting at 09:30 ET.
    Eliminates IBKR's clock-hour (:00) alignment distortion where 09:30 market open produces 30-min stubs.

    For 2h:
      - Block 1: 09:30 - 11:30 (times: 09:30, 10:00, 10:30, 11:00) -> '09:30'
      - Block 2: 11:30 - 13:30 (times: 11:30, 12:00, 12:30, 13:00) -> '11:30'
      - Block 3: 13:30 - 16:00 (times: 13:30, 14:00, 14:30, 15:00, 15:30) -> '13:30'
    For 4h:
      - Block 1: 09:30 - 13:30 (times: 09:30 to 13:00) -> '09:30'
      - Block 2: 13:30 - 16:00 (times: 13:30 to 15:30) -> '13:30'
    For 30m:
      - Cleanly filtered RTH bars with '%Y-%m-%d %H:%M' index.
    """
    if df is None or df.empty or col_name not in df.columns:
        return pd.Series(dtype=float, name=col_name)

    # Filter strictly to RTH (09:30 to 16:00 ET)
    df_rth = df[(df['time'] >= pd.to_datetime('09:30').time()) & (df['time'] < pd.to_datetime('16:00').time())].copy()
    if df_rth.empty:
        return pd.Series(dtype=float, name=col_name)

    if target_size == '30m':
        df_rth['date_str'] = df_rth['date_et'].dt.strftime('%Y-%m-%d %H:%M')
        return df_rth.drop_duplicates(subset=['date_str']).set_index('date_str')[col_name]

    records = []
    for day, group in df_rth.groupby('day'):
        group = group.sort_values('date_et')
        if target_size == '2h':
            # Block 1: 09:30 - 11:30
            b1 = group[(group['time'] >= pd.to_datetime('09:30').time()) & (group['time'] < pd.to_datetime('11:30').time())]
            if not b1.empty:
                records.append({'date': b1['date_et'].iloc[0].strftime('%Y-%m-%d %H:%M'), col_name: float(b1[col_name].iloc[-1])})

            # Block 2: 11:30 - 13:30
            b2 = group[(group['time'] >= pd.to_datetime('11:30').time()) & (group['time'] < pd.to_datetime('13:30').time())]
            if not b2.empty:
                records.append({'date': b2['date_et'].iloc[0].strftime('%Y-%m-%d %H:%M'), col_name: float(b2[col_name].iloc[-1])})

            # Block 3: 13:30 - 16:00 (afternoon session close)
            b3 = group[(group['time'] >= pd.to_datetime('13:30').time()) & (group['time'] < pd.to_datetime('16:00').time())]
            if not b3.empty:
                records.append({'date': b3['date_et'].iloc[0].strftime('%Y-%m-%d %H:%M'), col_name: float(b3[col_name].iloc[-1])})

        elif target_size == '4h':
            # Block 1: 09:30 - 13:30 (4h)
            b1 = group[(group['time'] >= pd.to_datetime('09:30').time()) & (group['time'] < pd.to_datetime('13:30').time())]
            if not b1.empty:
                records.append({'date': b1['date_et'].iloc[0].strftime('%Y-%m-%d %H:%M'), col_name: float(b1[col_name].iloc[-1])})

            # Block 2: 13:30 - 16:00 (2.5h)
            b2 = group[(group['time'] >= pd.to_datetime('13:30').time()) & (group['time'] < pd.to_datetime('16:00').time())]
            if not b2.empty:
                records.append({'date': b2['date_et'].iloc[0].strftime('%Y-%m-%d %H:%M'), col_name: float(b2[col_name].iloc[-1])})

    if not records:
        return pd.Series(dtype=float, name=col_name)
    res_df = pd.DataFrame(records).drop_duplicates(subset=['date']).set_index('date')
    return res_df[col_name]


def safe_to_series(bars, col_name: str) -> pd.Series:
    if not bars:
        return pd.Series(dtype=float, name=col_name)
    try:
        records = []
        for b in bars:
            dt = b.date
            if hasattr(dt, 'hour'):
                # Intraday datetime: normalize across CBOE and NASDAQ to US/Eastern
                dt_obj = pd.to_datetime(dt)
                if dt_obj.tz is None:
                    dt_obj = dt_obj.tz_localize('UTC')
                dt_ny = dt_obj.tz_convert('America/New_York')
                t_str = dt_ny.strftime('%Y-%m-%d %H:%M')
            else:
                # Daily date string
                t_str = str(dt)[:10]
            records.append({'date': t_str, col_name: float(b.close)})
        df = pd.DataFrame(records).drop_duplicates(subset=['date']).set_index('date')
        return df[col_name]
    except Exception as e:
        print(f"[safe_to_series] Error parsing {col_name}: {e}")
        return pd.Series(dtype=float, name=col_name)


def _slice_last_n_dates(s: pd.Series, n_days: int) -> pd.Series:
    """Slice a timestamp-indexed series to its last N unique YYYY-MM-DD dates."""
    if s is None or s.empty or n_days <= 0:
        return pd.Series(dtype=float, name=getattr(s, 'name', None))
    unique_dates = sorted({str(k)[:10] for k in s.index})
    if len(unique_dates) <= n_days:
        return s.copy()
    cutoff_dates = set(unique_dates[-n_days:])
    mask = [str(k)[:10] in cutoff_dates for k in s.index]
    return s[mask].copy()


def load_history_cache() -> Optional[Dict[str, Any]]:
    if os.path.exists(CACHE_PATH):
        try:
            with open(CACHE_PATH, 'rb') as f:
                data = pickle.load(f)
                if isinstance(data, dict) and 'dfs_pool' in data and 'df_daily' in data:
                    pool = data.get('dfs_pool', {})
                    for k in ['spx', 'vix', 'vix3m', 'ndx', 'vxn']:
                        df_k = pool.get(k)
                        if df_k is None or not isinstance(df_k, pd.DataFrame) or df_k.empty or 'day' not in df_k.columns:
                            pool[k] = pd.DataFrame(columns=['date_et', 'time', 'day', k])
                    return data
        except Exception as e:
            print(f"[Cache Error] Failed reading history cache: {e}")
    return None


def save_history_cache(
    dfs_pool: Dict[str, pd.DataFrame],
    df_daily: pd.DataFrame,
    cache_date: str,
    dfs_1m: Optional[Dict[str, pd.DataFrame]] = None,
    df_daily_ohlc: Optional[pd.DataFrame] = None,
):
    try:
        os.makedirs(os.path.dirname(CACHE_PATH), exist_ok=True)
        ohlc_to_save = (
            df_daily_ohlc
            if (df_daily_ohlc is not None and not df_daily_ohlc.empty)
            else getattr(state, 'df_daily_ohlc', pd.DataFrame())
        )
        payload = {
            'cache_date': cache_date,
            'dfs_pool': dfs_pool,
            'df_daily': df_daily,
            'dfs_1m': dfs_1m,
            'df_daily_ohlc': ohlc_to_save,
        }
        with open(CACHE_PATH, 'wb') as f:
            pickle.dump(payload, f)
        print(f"[Cache Saved] Deep multi-timeframe history saved to disk ({os.path.getsize(CACHE_PATH) / 1024:.1f} KB, date={cache_date})")
    except Exception as e:
        print(f"[Cache Error] Failed saving history cache: {e}")


def build_horizon_pack(s_bars, v_bars, v3_bars, n_bars, vx_bars, roll_win=20, min_p=5, v9_bars=None, vv_bars=None, v1_bars=None):
    df_s = s_bars if isinstance(s_bars, pd.Series) else safe_to_series(s_bars, 'spx')
    df_v = v_bars if isinstance(v_bars, pd.Series) else safe_to_series(v_bars, 'vix')
    df_v3 = v3_bars if isinstance(v3_bars, pd.Series) else safe_to_series(v3_bars, 'vix3m')
    df_n = n_bars if isinstance(n_bars, pd.Series) else safe_to_series(n_bars, 'ndx')
    df_vx = vx_bars if isinstance(vx_bars, pd.Series) else safe_to_series(vx_bars, 'vxn')
    df_v9 = v9_bars if isinstance(v9_bars, pd.Series) else (safe_to_series(v9_bars, 'vix9d') if v9_bars else pd.Series(dtype=float, name='vix9d'))
    df_v1 = v1_bars if isinstance(v1_bars, pd.Series) else (safe_to_series(v1_bars, 'vix1d') if v1_bars else pd.Series(dtype=float, name='vix1d'))
    df_vv = vv_bars if isinstance(vv_bars, pd.Series) else (safe_to_series(vv_bars, 'vvix') if vv_bars else pd.Series(dtype=float, name='vvix'))

    # Term Structure (left-join VIX9D, VIX1D & VVIX so missing/partial bars never drop VIX/VIX3M rows)
    df_ts = pd.concat([df_v, df_v3], axis=1).dropna()
    if not df_ts.empty:
        df_ts['ratio'] = df_ts['vix'] / df_ts['vix3m']
        if not df_v9.empty:
            s_v9 = df_v9[~df_v9.index.duplicated(keep='last')].reindex(df_ts.index)
            df_ts['vix9d'] = s_v9
            df_ts['ratio_9d_30d'] = np.where((s_v9 > 0) & (df_ts['vix'] > 0), s_v9 / df_ts['vix'], np.nan)
        if not df_v1.empty:
            s_v1 = df_v1[~df_v1.index.duplicated(keep='last')].reindex(df_ts.index)
            df_ts['vix1d'] = s_v1
            df_ts['ratio_1d_30d'] = np.where((s_v1 > 0) & (df_ts['vix'] > 0), s_v1 / df_ts['vix'], np.nan)
            if 'vix9d' in df_ts.columns:
                df_ts['ratio_1d_9d'] = np.where((s_v1 > 0) & (df_ts['vix9d'] > 0), s_v1 / df_ts['vix9d'], np.nan)
        if not df_vv.empty:
            s_vv = df_vv[~df_vv.index.duplicated(keep='last')].reindex(df_ts.index)
            df_ts['vvix'] = s_vv
            df_ts['vvix_vix_ratio'] = np.where((s_vv > 0) & (df_ts['vix'] > 0), s_vv / df_ts['vix'], np.nan)

    # SPX / VIX Corr
    df_sv = pd.concat([df_s, df_v], axis=1).dropna()
    corr_val = -0.75
    if not df_sv.empty:
        ref_s = float(df_sv['spx'].iloc[0])
        ref_v = float(df_sv['vix'].iloc[0])
        df_sv['spx_pct'] = (df_sv['spx'] - ref_s) / ref_s * 100.0
        df_sv['vix_pt'] = df_sv['vix'] - ref_v
        # Always compute on log returns: Δ ln(S_t) vs Δ ln(VIX_t)
        df_sv['spx_ret'] = np.log(df_sv['spx'] / df_sv['spx'].shift(1))
        df_sv['vix_ret'] = np.log(df_sv['vix'] / df_sv['vix'].shift(1))
        df_sv['rolling_corr'] = df_sv['spx_ret'].rolling(roll_win, min_periods=min_p).corr(df_sv['vix_ret']).fillna(-0.75)
        corr_val = float(df_sv['rolling_corr'].iloc[-1])

    # NDX / VXN Corr
    df_nv = pd.concat([df_n, df_vx], axis=1).dropna()
    corr_ndx_val = -0.75
    if not df_nv.empty:
        ref_n = float(df_nv['ndx'].iloc[0])
        ref_vx = float(df_nv['vxn'].iloc[0])
        df_nv['ndx_pct'] = (df_nv['ndx'] - ref_n) / ref_n * 100.0
        df_nv['vxn_pt'] = df_nv['vxn'] - ref_vx
        # Always compute on log returns: Δ ln(NDX_t) vs Δ ln(VXN_t)
        df_nv['ndx_ret'] = np.log(df_nv['ndx'] / df_nv['ndx'].shift(1))
        df_nv['vxn_ret'] = np.log(df_nv['vxn'] / df_nv['vxn'].shift(1))
        df_nv['rolling_corr'] = df_nv['ndx_ret'].rolling(roll_win, min_periods=min_p).corr(df_nv['vxn_ret']).fillna(-0.75)
        corr_ndx_val = float(df_nv['rolling_corr'].iloc[-1])

    # Tech Vol Spread & Ratio
    df_tv = pd.concat([df_vx, df_v], axis=1).dropna()
    if not df_tv.empty:
        df_tv['spread'] = df_tv['vxn'] - df_tv['vix']
        df_tv['ratio'] = df_tv['vxn'] / df_tv['vix']

    return df_ts, df_sv, df_nv, df_tv, corr_val, corr_ndx_val


def build_from_daily_df(df_pool: pd.DataFrame, roll_win=20, min_p=5):
    if df_pool.empty:
        return pd.DataFrame(), pd.DataFrame(), pd.DataFrame(), pd.DataFrame(), -0.75, -0.75
    # Term Structure
    ts_cols = [c for c in ['vix', 'vix3m', 'vix9d', 'vix1d', 'vvix'] if c in df_pool.columns]
    df_ts = df_pool[ts_cols].copy()
    df_ts['ratio'] = df_ts['vix'] / df_ts['vix3m']
    if 'vix9d' in df_ts.columns:
        df_ts['ratio_9d_30d'] = np.where((df_ts['vix9d'] > 0) & (df_ts['vix'] > 0), df_ts['vix9d'] / df_ts['vix'], np.nan)
    if 'vix1d' in df_ts.columns:
        df_ts['ratio_1d_30d'] = np.where((df_ts['vix1d'] > 0) & (df_ts['vix'] > 0), df_ts['vix1d'] / df_ts['vix'], np.nan)
        if 'vix9d' in df_ts.columns:
            df_ts['ratio_1d_9d'] = np.where((df_ts['vix1d'] > 0) & (df_ts['vix9d'] > 0), df_ts['vix1d'] / df_ts['vix9d'], np.nan)
    if 'vvix' in df_ts.columns:
        df_ts['vvix_vix_ratio'] = np.where((df_ts['vvix'] > 0) & (df_ts['vix'] > 0), df_ts['vvix'] / df_ts['vix'], np.nan)

    # SPX / VIX Corr
    df_sv = df_pool[['spx', 'vix']].copy()
    ref_s = float(df_sv['spx'].iloc[0])
    ref_v = float(df_sv['vix'].iloc[0])
    df_sv['spx_pct'] = (df_sv['spx'] - ref_s) / ref_s * 100.0
    df_sv['vix_pt'] = df_sv['vix'] - ref_v
    # Always compute on log returns: Δ ln(S_t) vs Δ ln(VIX_t)
    df_sv['spx_ret'] = np.log(df_sv['spx'] / df_sv['spx'].shift(1))
    df_sv['vix_ret'] = np.log(df_sv['vix'] / df_sv['vix'].shift(1))
    df_sv['rolling_corr'] = df_sv['spx_ret'].rolling(roll_win, min_periods=min_p).corr(df_sv['vix_ret']).fillna(-0.75)
    corr_val = float(df_sv['rolling_corr'].iloc[-1])

    # NDX / VXN Corr
    df_nv = df_pool[['ndx', 'vxn']].copy()
    ref_n = float(df_nv['ndx'].iloc[0])
    ref_vx = float(df_nv['vxn'].iloc[0])
    df_nv['ndx_pct'] = (df_nv['ndx'] - ref_n) / ref_n * 100.0
    df_nv['vxn_pt'] = df_nv['vxn'] - ref_vx
    # Always compute on log returns: Δ ln(NDX_t) vs Δ ln(VXN_t)
    df_nv['ndx_ret'] = np.log(df_nv['ndx'] / df_nv['ndx'].shift(1))
    df_nv['vxn_ret'] = np.log(df_nv['vxn'] / df_nv['vxn'].shift(1))
    df_nv['rolling_corr'] = df_nv['ndx_ret'].rolling(roll_win, min_periods=min_p).corr(df_nv['vxn_ret']).fillna(-0.75)
    corr_ndx_val = float(df_nv['rolling_corr'].iloc[-1])

    # Tech Vol Spread & Ratio
    df_tv = df_pool[['vxn', 'vix']].copy()
    df_tv['spread'] = df_tv['vxn'] - df_tv['vix']
    df_tv['ratio'] = df_tv['vxn'] / df_tv['vix']

    return df_ts, df_sv, df_nv, df_tv, corr_val, corr_ndx_val


def classify_market_window(now_et: datetime) -> Dict[str, Any]:
    """Classify Eastern Time market hours across Cash RTH, CBOE VIX GTH, and CME ES Globex."""
    wd = now_et.weekday()  # 0=Mon .. 6=Sun
    t = now_et.time()

    is_es_window = False
    if wd < 4:  # Mon-Thu: Globex pauses daily 17:00-18:00 ET
        is_es_window = not (dtime(17, 0) <= t < dtime(18, 0))
    elif wd == 4:  # Fri: closes 17:00 ET
        is_es_window = (t < dtime(17, 0))
    elif wd == 6:  # Sun: opens 18:00 ET
        is_es_window = (t >= dtime(18, 0))

    is_rth_window = (wd < 5) and (dtime(9, 30) <= t < dtime(16, 0))
    is_vix_gth_window = (wd < 5) and (
        (dtime(3, 15) <= t < dtime(9, 15)) or (dtime(16, 0) <= t < dtime(16, 15))
    )
    vix_opens_at = "09:30 ET" if ((wd < 5) and (dtime(9, 15) <= t < dtime(9, 30))) else "03:15 ET"

    return {
        "is_rth_window": is_rth_window,
        "is_vix_gth_window": is_vix_gth_window,
        "is_es_window": is_es_window,
        "vix_opens_at": vix_opens_at,
    }


def _is_swing_close_settling(
    now_et: datetime,
    is_live_rth: bool,
    session_date: Optional[str],
) -> bool:
    """True after 16:00 ET until official VIX/VXN settlement sync (>= 16:16 ET)."""
    if now_et.weekday() >= 5 or is_live_rth:
        return False
    today_et = now_et.strftime('%Y-%m-%d')
    if (session_date or today_et) != today_et:
        return False
    t = now_et.time()
    if t < dtime(16, 0):
        return False
    return (t < dtime(16, 16)) or (t < dtime(17, 15) and state.last_eod_basis_sync_date != today_et)


def _get_swing_settled_max_date(now_et: datetime) -> Optional[str]:
    """Exclude today's unsettled daily bar from Swing Radar history until >= 16:16 ET sync."""
    if now_et.weekday() >= 5:
        return None
    today_et = now_et.strftime('%Y-%m-%d')
    t = now_et.time()
    if (t < dtime(16, 16)) or (t < dtime(17, 15) and state.last_eod_basis_sync_date != today_et):
        return (now_et.date() - timedelta(days=1)).isoformat()
    return None


def filter_cboe_vix_gth(series_vix: pd.Series) -> pd.Series:
    """Keep strictly active CBOE VIX printing minutes (03:15-09:15 and 09:30-16:15 ET)."""
    if series_vix is None or series_vix.empty:
        return pd.Series(dtype=float, name='vix')
    mask = []
    for k in series_vix.index:
        s = str(k)
        hhmm = s[11:16] if len(s) >= 16 else ""
        active = (('03:15' <= hhmm < '09:15') or ('09:30' <= hhmm < '16:15'))
        mask.append(active)
    res = series_vix[mask].copy()
    res.name = 'vix'
    return res


def compute_basis_maps(
    s_spx_daily: pd.Series,
    s_vix_daily: pd.Series,
    s_es_daily: pd.Series,
    s_spx_intraday: pd.Series,
    s_es_intraday: pd.Series,
    s_vix_intraday: pd.Series,
    now_et: datetime,
) -> Dict[str, Any]:
    """
    Build official RTH closing Settlement Basis (ES_RTH_close - SPX_RTH_close) per session date.
    Never treats today's partial intraday daily bar (< 16:00 ET) as a closing settlement.
    Uses median of the final 5 cash RTH minutes as fallback immediately after 16:00 ET.
    """
    today_et = now_et.strftime('%Y-%m-%d')
    rth_finished_today = (now_et.time() >= dtime(16, 0))

    def to_completed_map(s: pd.Series) -> Dict[str, float]:
        out: Dict[str, float] = {}
        if s is None or s.empty:
            return out
        for k, v in s.items():
            d_str = str(k)[:10]
            if d_str < today_et or (d_str == today_et and rth_finished_today):
                if pd.notna(v) and float(v) > 0:
                    out[d_str] = float(v)
        return out

    spx_map = to_completed_map(s_spx_daily)
    vix_map = to_completed_map(s_vix_daily)
    es_map = to_completed_map(s_es_daily)

    basis_map: Dict[str, float] = {}
    basis_src_map: Dict[str, str] = {}
    for d_str in sorted(set(spx_map.keys()) & set(es_map.keys())):
        basis_map[d_str] = round(es_map[d_str] - spx_map[d_str], 4)
        basis_src_map[d_str] = "RTH Settlement"

    # Fallback: intraday RTH tail (15:55-15:59 or final 5 overlapping RTH bars) for completed days lacking daily settlement
    if s_spx_intraday is not None and not s_spx_intraday.empty:
        spx_dates = sorted(set(str(k)[:10] for k in s_spx_intraday.index))
        for d_str in spx_dates:
            if not (d_str < today_et or (d_str == today_et and rth_finished_today)):
                continue
            s_day = s_spx_intraday.loc[[str(k)[:10] == d_str for k in s_spx_intraday.index]]
            if not s_day.empty and d_str not in spx_map:
                spx_map[d_str] = float(s_day.iloc[-1])

            if s_vix_intraday is not None and not s_vix_intraday.empty and d_str not in vix_map:
                v_day = s_vix_intraday.loc[[(str(k)[:10] == d_str and '09:30' <= str(k)[11:16] < '16:15') for k in s_vix_intraday.index]]
                if not v_day.empty:
                    vix_map[d_str] = float(v_day.iloc[-1])

            if s_es_intraday is not None and not s_es_intraday.empty and d_str not in basis_map:
                es_rth = s_es_intraday.loc[[(str(k)[:10] == d_str and '09:30' <= str(k)[11:16] < '16:00') for k in s_es_intraday.index]]
                joined = pd.concat([s_day, es_rth], axis=1).dropna()
                if not joined.empty:
                    tail = joined.tail(5)
                    basis_map[d_str] = round(float(np.median(tail['es'] - tail['spx'])), 4)
                    basis_src_map[d_str] = "RTH Tail Median"
                    if d_str not in es_map:
                        es_map[d_str] = float(es_rth.iloc[-1])

    sorted_basis_dates = sorted(basis_map.keys())
    latest_completed_date = sorted_basis_dates[-1] if sorted_basis_dates else (sorted(spx_map.keys())[-1] if spx_map else None)
    return {
        "spx_map": spx_map,
        "vix_map": vix_map,
        "es_map": es_map,
        "basis_map": basis_map,
        "basis_src_map": basis_src_map,
        "sorted_basis_dates": sorted_basis_dates,
        "latest_completed_date": latest_completed_date,
    }


def _prior_basis_for_date(d_str: str, basis_map: Dict[str, float], sorted_basis_dates: List[str]) -> Optional[float]:
    prev_dates = [d for d in sorted_basis_dates if d < d_str]
    if prev_dates:
        return basis_map[prev_dates[-1]]
    if sorted_basis_dates:
        return basis_map[sorted_basis_dates[0]]
    return None


def build_gth_stitched_df(
    s_spx: pd.Series,
    s_vix_gth: pd.Series,
    s_es_gth: pd.Series,
    basis_map: Dict[str, float],
    sorted_basis_dates: List[str],
    spx_close_map: Dict[str, float],
    vix_close_map: Dict[str, float],
    is_1d: bool = True,
    roll_win: int = 30,
    min_p: int = 10,
) -> Dict[str, Any]:
    """
    Stitch active CBOE GTH VIX bars (03:15-09:15 & 16:00-16:15) with basis-adjusted ES
    and native cash SPX RTH bars (09:30-16:00).
    For 03:15-09:15 on date D, subtracts prior session basis(D-1).
    For 16:00-16:15 curb on date D, subtracts same-day basis(D).
    """
    empty_res = {
        "df": pd.DataFrame(),
        "session_date": None,
        "ref_spx": 0.0,
        "ref_vix": 0.0,
        "rolling_corr": -0.75,
    }
    if s_vix_gth is None or s_vix_gth.empty:
        return empty_res

    s_vix_clean = filter_cboe_vix_gth(s_vix_gth).sort_index()
    if s_vix_clean.empty:
        return empty_res

    session_date = None
    if is_1d:
        session_date = str(s_vix_clean.index[-1])[:10]
        s_vix_clean = s_vix_clean.loc[[str(k)[:10] == session_date for k in s_vix_clean.index]]
        if s_vix_clean.empty:
            return empty_res

    s_spx_idx = s_spx.dropna().sort_index() if (s_spx is not None and not s_spx.empty) else pd.Series(dtype=float)
    s_es_idx = s_es_gth.dropna().sort_index() if (s_es_gth is not None and not s_es_gth.empty) else pd.Series(dtype=float)

    rows = []
    for k, vix_val in s_vix_clean.items():
        ts = str(k)
        d_str = ts[:10]
        hhmm = ts[11:16]
        prior_basis = _prior_basis_for_date(d_str, basis_map, sorted_basis_dates)
        eod_basis = basis_map.get(d_str, prior_basis)

        if '09:30' <= hhmm < '16:00' and ts in s_spx_idx.index:
            spx_val = float(s_spx_idx.loc[ts])
            is_gth_bar = 0
        elif '16:00' <= hhmm < '16:15':
            if ts not in s_es_idx.index or eod_basis is None:
                continue
            spx_val = float(s_es_idx.loc[ts]) - float(eod_basis)
            is_gth_bar = 1
        else:
            if ts not in s_es_idx.index or prior_basis is None:
                continue
            spx_val = float(s_es_idx.loc[ts]) - float(prior_basis)
            is_gth_bar = 1

        rows.append({
            "date": ts,
            "spx": spx_val,
            "vix": float(vix_val),
            "is_gth": int(is_gth_bar),
        })

    if not rows:
        return empty_res

    df = pd.DataFrame(rows).drop_duplicates(subset=['date']).set_index('date').sort_index()

    if is_1d and session_date:
        prev_spx_dates = [d for d in sorted(spx_close_map.keys()) if d < session_date]
        prev_vix_dates = [d for d in sorted(vix_close_map.keys()) if d < session_date]
        ref_s = float(spx_close_map[prev_spx_dates[-1]]) if prev_spx_dates else float(df['spx'].iloc[0])
        ref_v = float(vix_close_map[prev_vix_dates[-1]]) if prev_vix_dates else float(df['vix'].iloc[0])
    else:
        ref_s = float(df['spx'].iloc[0])
        ref_v = float(df['vix'].iloc[0])

    df['spx_pct'] = (df['spx'] - ref_s) / ref_s * 100.0
    df['vix_pt'] = df['vix'] - ref_v
    df['spx_ret'] = np.log(df['spx'] / df['spx'].shift(1))
    df['vix_ret'] = np.log(df['vix'] / df['vix'].shift(1))
    df['rolling_corr'] = df['spx_ret'].rolling(roll_win, min_periods=min_p).corr(df['vix_ret']).fillna(-0.75)

    return {
        "df": df,
        "session_date": session_date,
        "ref_spx": ref_s,
        "ref_vix": ref_v,
        "rolling_corr": float(df['rolling_corr'].iloc[-1]),
    }


def merge_1d_gth_into_5m_df(
    df_5m: pd.DataFrame,
    df_1d_gth: pd.DataFrame,
    max_dates: int,
    roll_win: int = 78,
    min_p: int = 20,
) -> Tuple[pd.DataFrame, float]:
    """Resample 1-min 1D GTH bars into 5-min closes and merge into a multi-day GTH DataFrame."""
    fallback_corr = (
        float(df_5m['rolling_corr'].iloc[-1])
        if df_5m is not None and not df_5m.empty and 'rolling_corr' in df_5m.columns
        else -0.75
    )
    if df_1d_gth is None or df_1d_gth.empty:
        return (df_5m, fallback_corr)

    cols = ['spx', 'vix', 'is_gth'] if 'is_gth' in df_1d_gth.columns else ['spx', 'vix']
    src_1d = df_1d_gth[cols].dropna(subset=['spx', 'vix']).copy()
    if src_1d.empty:
        return (df_5m, fallback_corr)
    if 'is_gth' not in src_1d.columns:
        src_1d['is_gth'] = 1

    buckets = []
    valid_mask = []
    for idx in src_1d.index:
        ts = str(idx)
        if len(ts) >= 16:
            try:
                mm = (int(ts[14:16]) // 5) * 5
                buckets.append(f"{ts[:14]}{mm:02d}")
                valid_mask.append(True)
                continue
            except ValueError:
                pass
        valid_mask.append(False)

    if not any(valid_mask):
        return (df_5m, fallback_corr)

    src_1d = src_1d.loc[valid_mask].copy()
    src_1d['_bucket'] = buckets
    resampled_1d = src_1d.groupby('_bucket', sort=True).last()
    resampled_1d.index.name = 'date'

    parts = []
    if df_5m is not None and not df_5m.empty:
        base_cols = ['spx', 'vix', 'is_gth'] if 'is_gth' in df_5m.columns else ['spx', 'vix']
        base = df_5m[base_cols].dropna(subset=['spx', 'vix']).copy()
        if 'is_gth' not in base.columns:
            base['is_gth'] = 0
        base.index = [str(k)[:16] for k in base.index]
        parts.append(base)
    parts.append(resampled_1d[['spx', 'vix', 'is_gth']])

    combined = pd.concat(parts, axis=0)
    combined = combined[~combined.index.duplicated(keep='last')].sort_index()
    if combined.empty:
        return (df_5m, fallback_corr)

    if max_dates and max_dates > 0:
        unique_dates = sorted({str(k)[:10] for k in combined.index})
        if len(unique_dates) > max_dates:
            keep_dates = set(unique_dates[-max_dates:])
            combined = combined.loc[[str(k)[:10] in keep_dates for k in combined.index]].copy()

    combined['is_gth'] = combined['is_gth'].fillna(0).astype(int)
    ref_s = float(combined['spx'].iloc[0])
    ref_v = float(combined['vix'].iloc[0])
    combined['spx_pct'] = (combined['spx'] - ref_s) / ref_s * 100.0 if ref_s > 0 else 0.0
    combined['vix_pt'] = combined['vix'] - ref_v
    combined['spx_ret'] = np.log(combined['spx'] / combined['spx'].shift(1))
    combined['vix_ret'] = np.log(combined['vix'] / combined['vix'].shift(1))
    combined['rolling_corr'] = (
        combined['spx_ret'].rolling(roll_win, min_periods=min_p).corr(combined['vix_ret']).fillna(-0.75)
    )
    return (combined, float(combined['rolling_corr'].iloc[-1]))


def compute_gth_spotvol_baseline(
    df_daily: pd.DataFrame,
    s_spx_d: pd.Series,
    s_vix_d: pd.Series,
    gth_target_date: Optional[str],
    now_et: datetime,
):
    """Compute Spot-Vol regression parameters strictly prior to gth_target_date using up-to-date daily closes."""
    base_df = pd.DataFrame(columns=['spx', 'vix'])
    if df_daily is not None and not df_daily.empty:
        col_spx = 'spx_close' if 'spx_close' in df_daily.columns else 'spx'
        col_vix = 'vix_close' if 'vix_close' in df_daily.columns else 'vix'
        if col_spx in df_daily.columns and col_vix in df_daily.columns:
            base_df = df_daily[[col_spx, col_vix]].dropna().rename(columns={col_spx: 'spx', col_vix: 'vix'}).copy()
            base_df.index = [str(d)[:10] for d in base_df.index]

    fresh_df = pd.concat([s_spx_d, s_vix_d], axis=1).dropna() if (s_spx_d is not None and not s_spx_d.empty and s_vix_d is not None and not s_vix_d.empty) else pd.DataFrame()
    if not fresh_df.empty:
        fresh_df.columns = ['spx', 'vix']
        fresh_df.index = [str(d)[:10] for d in fresh_df.index]
        today_et = now_et.strftime('%Y-%m-%d')
        if now_et.time() < dtime(16, 0):
            fresh_df = fresh_df.loc[[d < today_et for d in fresh_df.index]]
        for d_idx, row in fresh_df.iterrows():
            base_df.loc[d_idx, ['spx', 'vix']] = [float(row['spx']), float(row['vix'])]

    base_df = base_df.sort_index()
    if gth_target_date:
        if now_et.time() >= dtime(16, 0) and gth_target_date == today_et:
            base_df = base_df.loc[[d <= gth_target_date for d in base_df.index]]
        else:
            base_df = base_df.loc[[d < gth_target_date for d in base_df.index]]

    if len(base_df) < 3:
        state.df_spotvol_gth = state.df_spotvol.copy()
        state.gth_slope = state.slope
        state.gth_intercept = state.intercept
        state.gth_r_squared = state.r_squared
        state.gth_vol_slope = state.vol_slope
        return

    df_sv = base_df.rename(columns={'spx': 'spx_close', 'vix': 'vix_close'}).copy()
    df_sv['spx_pct'] = df_sv['spx_close'].pct_change() * 100.0
    df_sv['vix_pt'] = df_sv['vix_close'].diff()
    df_sv = df_sv.dropna()
    state.df_spotvol_gth = df_sv.iloc[-state.window_days:].copy()

    x = state.df_spotvol_gth['spx_pct'].values
    y = state.df_spotvol_gth['vix_pt'].values
    slope, intercept, r_val, _, _ = stats.linregress(x, y)
    state.gth_slope = float(slope)
    state.gth_intercept = float(intercept)
    state.gth_r_squared = float(r_val ** 2)
    state.gth_vol_slope = float(1.0 / slope) if slope != 0 else 0.0


def compute_spotvol_baselines(df_daily: pd.DataFrame, active_sess_date: Optional[str], today_et: str):
    col_spx = 'spx_close' if 'spx_close' in df_daily.columns else 'spx'
    col_vix = 'vix_close' if 'vix_close' in df_daily.columns else 'vix'
    df_sv = df_daily[[col_spx, col_vix]].dropna().rename(columns={col_spx: 'spx_close', col_vix: 'vix_close'})

    now_et = datetime.now(ET_TZ)
    rth_finished_today = (now_et.time() >= dtime(16, 0))
    # Exclude today's partial intraday bar if RTH has not finished yet (< 16:00 ET).
    # All completed sessions prior to today (e.g. Friday Nov 20 on Monday Nov 23) must be retained!
    if rth_finished_today:
        df_prior_sv = df_sv.loc[[str(d)[:10] <= today_et for d in df_sv.index]]
    else:
        df_prior_sv = df_sv.loc[[str(d)[:10] < today_et for d in df_sv.index]]

    if df_prior_sv.empty:
        df_prior_sv = df_sv.iloc[:-1] if len(df_sv) > 1 else df_sv

    df_prior_sv = df_prior_sv.copy()
    df_prior_sv['spx_pct'] = df_prior_sv['spx_close'].pct_change() * 100.0
    df_prior_sv['vix_pt'] = df_prior_sv['vix_close'].diff()
    df_prior_sv = df_prior_sv.dropna()

    state.df_spotvol = df_prior_sv.iloc[-state.window_days:].copy()

    x = state.df_spotvol['spx_pct'].values
    y = state.df_spotvol['vix_pt'].values
    slope, intercept, r_value, _, _ = stats.linregress(x, y)
    state.slope = float(slope)
    state.intercept = float(intercept)
    state.r_squared = float(r_value ** 2)
    state.vol_slope = float(1.0 / slope) if slope != 0 else 0.0

    state.latest_ref_date = str(state.df_spotvol.index[-1])[:10]
    state.latest_spx_close = float(state.df_spotvol['spx_close'].iloc[-1])
    state.latest_vix_close = float(state.df_spotvol['vix_close'].iloc[-1])
    state.prior_spx_close = float(state.df_spotvol['spx_close'].iloc[-2]) if len(state.df_spotvol) > 1 else state.latest_spx_close
    state.prior_vix_close = float(state.df_spotvol['vix_close'].iloc[-2]) if len(state.df_spotvol) > 1 else state.latest_vix_close
    state.last_sess_x = float(state.df_spotvol['spx_pct'].iloc[-1])
    state.last_sess_y = float(state.df_spotvol['vix_pt'].iloc[-1])

    # NDX / VXN Spot-Vol Baseline
    col_ndx = 'ndx_close' if 'ndx_close' in df_daily.columns else 'ndx'
    col_vxn = 'vxn_close' if 'vxn_close' in df_daily.columns else 'vxn'
    df_sv_ndx = df_daily[[col_ndx, col_vxn]].dropna().rename(columns={col_ndx: 'ndx_close', col_vxn: 'vxn_close'})

    if rth_finished_today:
        df_prior_ndx = df_sv_ndx.loc[[str(d)[:10] <= today_et for d in df_sv_ndx.index]]
    else:
        df_prior_ndx = df_sv_ndx.loc[[str(d)[:10] < today_et for d in df_sv_ndx.index]]

    if df_prior_ndx.empty:
        df_prior_ndx = df_sv_ndx.iloc[:-1] if len(df_sv_ndx) > 1 else df_sv_ndx

    df_prior_ndx = df_prior_ndx.copy()
    df_prior_ndx['ndx_pct'] = df_prior_ndx['ndx_close'].pct_change() * 100.0
    df_prior_ndx['vxn_pt'] = df_prior_ndx['vxn_close'].diff()
    df_prior_ndx = df_prior_ndx.dropna()

    state.df_spotvol_ndx = df_prior_ndx.iloc[-state.window_days:].copy()

    x_ndx = state.df_spotvol_ndx['ndx_pct'].values
    y_ndx = state.df_spotvol_ndx['vxn_pt'].values
    ndx_slope, ndx_intercept, ndx_r_val, _, _ = stats.linregress(x_ndx, y_ndx)
    state.ndx_slope = float(ndx_slope)
    state.ndx_intercept = float(ndx_intercept)
    state.ndx_r_squared = float(ndx_r_val ** 2)
    state.ndx_vol_slope = float(1.0 / ndx_slope) if ndx_slope != 0 else 0.0

    state.latest_ndx_close = float(state.df_spotvol_ndx['ndx_close'].iloc[-1])
    state.latest_vxn_close = float(state.df_spotvol_ndx['vxn_close'].iloc[-1])
    state.prior_ndx_close = float(state.df_spotvol_ndx['ndx_close'].iloc[-2]) if len(state.df_spotvol_ndx) > 1 else state.latest_ndx_close
    state.prior_vxn_close = float(state.df_spotvol_ndx['vxn_close'].iloc[-2]) if len(state.df_spotvol_ndx) > 1 else state.latest_vxn_close
    state.prior_tech_spread_close = state.latest_vxn_close - state.latest_vix_close
    state.prior_tech_ratio_close = (state.latest_vxn_close / state.latest_vix_close) if state.latest_vix_close > 0 else 1.0
    state.last_sess_ndx_x = float(state.df_spotvol_ndx['ndx_pct'].iloc[-1])
    state.last_sess_ndx_y = float(state.df_spotvol_ndx['vxn_pt'].iloc[-1])

    print(f" SPX Spot-Vol Baseline ({len(state.df_spotvol)} bars): R²={state.r_squared:.4f}, Slope={state.slope:.4f}")
    print(f" NDX Spot-Vol Baseline ({len(state.df_spotvol_ndx)} bars): R²={state.ndx_r_squared:.4f}, Slope={state.ndx_slope:.4f}")

    # Empirical Calendar Drift Calibration (Monday Roll / Friday Bleed / Holidays + VIX3M Beta)
    cal_cols = [c for c in (col_spx, col_vix, 'vix3m', 'vix3m_close') if c in df_daily.columns]
    df_cal = df_daily[cal_cols].copy()
    if rth_finished_today:
        df_cal = df_cal.loc[[str(d)[:10] <= today_et for d in df_cal.index]]
    else:
        df_cal = df_cal.loc[[str(d)[:10] < today_et for d in df_cal.index]]
    state.calendar_params = fit_calendar_vix_effect(df_cal)
    print(
        f" Calendar Artifact Calibration: λ_emp={state.calendar_params.get('lambda_empirical', 0.85):.3f}, "
        f"β_VIX3M={state.calendar_params.get('beta_vix3m', 0.55):.3f} (N={state.calendar_params.get('sample_days', 0)})"
    )

    compute_fair_vix_models(df_daily, today_et, active_sess_date)


def _merge_daily_ohlc(new_ohlc: pd.DataFrame):
    if new_ohlc is None or new_ohlc.empty:
        return
    if state.df_daily_ohlc is None or state.df_daily_ohlc.empty:
        state.df_daily_ohlc = new_ohlc.copy()
        return
    merged = state.df_daily_ohlc.combine_first(new_ohlc)
    for col in new_ohlc.columns:
        valid = new_ohlc[col].dropna()
        if not valid.empty:
            merged.loc[valid.index, col] = valid
    state.df_daily_ohlc = merged.sort_index()


def compute_fair_vix_models(df_daily: pd.DataFrame, today_et: Optional[str] = None, active_sess_date: Optional[str] = None):
    """Recompute Method 2 (RV+VRP) and Method 4 (60D Quadratic Drawdown) models for SPX/VIX & NDX/VXN."""
    if df_daily is None or df_daily.empty:
        return
    now_et = datetime.now(ET_TZ)
    eff_today = today_et or now_et.strftime('%Y-%m-%d')
    is_rth_now = (now_et.weekday() < 5) and (dtime(9, 30) <= now_et.time() < dtime(16, 0))
    eff_active_rth = active_sess_date or state.active_session_date
    if not eff_active_rth:
        if not is_rth_now and not df_daily.empty:
            eff_active_rth = str(df_daily.index[-1])[:10]
        else:
            eff_active_rth = eff_today
    ohlc_df = state.df_daily_ohlc if not state.df_daily_ohlc.empty else None

    state.fair_vix_spx = compute_fair_vix_asset_model(
        df_daily=df_daily,
        df_ohlc=ohlc_df,
        spot_col='spx',
        vol_col='vix',
        window_days=state.window_days,
        vrp_mode=state.vrp_mode,
        vrp_fixed_pts=state.vrp_fixed_pts,
        blend_mode=state.fair_vix_blend,
        as_of_date=eff_active_rth,
        inclusive_as_of=False,
    )
    state.fair_vix_ndx = compute_fair_vix_asset_model(
        df_daily=df_daily,
        df_ohlc=ohlc_df,
        spot_col='ndx',
        vol_col='vxn',
        window_days=state.window_days,
        vrp_mode=state.vrp_mode,
        vrp_fixed_pts=state.vrp_fixed_pts,
        blend_mode=state.fair_vix_blend,
        as_of_date=eff_active_rth,
        inclusive_as_of=False,
    )

    if eff_today > eff_active_rth and now_et.weekday() < 5:
        state.fair_vix_spx_next = compute_fair_vix_asset_model(
            df_daily=df_daily,
            df_ohlc=ohlc_df,
            spot_col='spx',
            vol_col='vix',
            window_days=state.window_days,
            vrp_mode=state.vrp_mode,
            vrp_fixed_pts=state.vrp_fixed_pts,
            blend_mode=state.fair_vix_blend,
            as_of_date=eff_today,
            inclusive_as_of=False,
        )
        state.fair_vix_ndx_next = compute_fair_vix_asset_model(
            df_daily=df_daily,
            df_ohlc=ohlc_df,
            spot_col='ndx',
            vol_col='vxn',
            window_days=state.window_days,
            vrp_mode=state.vrp_mode,
            vrp_fixed_pts=state.vrp_fixed_pts,
            blend_mode=state.fair_vix_blend,
            as_of_date=eff_today,
            inclusive_as_of=False,
        )
    else:
        state.fair_vix_spx_next = state.fair_vix_spx
        state.fair_vix_ndx_next = state.fair_vix_ndx


def harmonize_daily_close_with_rth(df_daily: pd.DataFrame, active_sess_date: Optional[str]) -> pd.DataFrame:
    """Preserve official exchange settlement closing prices for daily baseline and macro horizons."""
    return df_daily


def apply_multi_timeframe_pool(dfs_pool: Dict[str, pd.DataFrame], df_daily: pd.DataFrame, active_sess_date: Optional[str], today_et: str, dfs_1m: Optional[Dict[str, pd.DataFrame]] = None):
    if not dfs_pool or 'spx' not in dfs_pool or dfs_pool['spx'].empty:
        return

    spx_pool = dfs_pool.get('spx')
    trading_days = sorted(spx_pool['day'].unique()) if (spx_pool is not None and not spx_pool.empty and 'day' in spx_pool.columns) else []
    days_3m = set(trading_days[-64:]) if len(trading_days) >= 64 else set(trading_days)
    days_1m = set(trading_days[-22:]) if len(trading_days) >= 22 else set(trading_days)

    def _slice_pool(key: str, days_filter: Optional[set] = None) -> pd.Series:
        df_sym = dfs_pool.get(key)
        if df_sym is None or df_sym.empty or key not in df_sym.columns:
            return pd.Series(dtype=float, name=key)
        if days_filter and 'day' in df_sym.columns:
            df_sym = df_sym[df_sym['day'].isin(days_filter)]
        return resample_30m_to_session(df_sym, '30m', key)

    # 1M Bars (5-minute bars if dfs_1m available, fallback to 30-min bars or daily)
    has_1m_5min = (
        isinstance(dfs_1m, dict) and
        'spx' in dfs_1m and not dfs_1m['spx'].empty and
        'vix' in dfs_1m and not dfs_1m['vix'].empty
    )
    if has_1m_5min:
        s_1m = series_from_df(dfs_1m.get('spx'), 'spx', filter_rth=True)
        v_1m = series_from_df(dfs_1m.get('vix'), 'vix', filter_rth=True)
        v3_1m = series_from_df(dfs_1m.get('vix3m'), 'vix3m', filter_rth=True)
        v9_1m = series_from_df(dfs_1m.get('vix9d'), 'vix9d', filter_rth=True)
        v1_1m = series_from_df(dfs_1m.get('vix1d'), 'vix1d', filter_rth=True)
        vv_1m = series_from_df(dfs_1m.get('vvix'), 'vvix', filter_rth=True)
        n_1m = series_from_df(dfs_1m.get('ndx'), 'ndx', filter_rth=True)
        vx_1m = series_from_df(dfs_1m.get('vxn'), 'vxn', filter_rth=True)
        (state.df_ts_1m, state.df_spx_vix_1m, state.df_ndx_vxn_1m,
         state.df_tech_vol_1m, state.corr_1m, state.corr_1m_ndx) = build_horizon_pack(
            s_1m, v_1m, v3_1m, n_1m, vx_1m, roll_win=78, min_p=20, v9_bars=v9_1m, vv_bars=vv_1m, v1_bars=v1_1m
        )
    else:
        s_1m = _slice_pool('spx', days_1m)
        v_1m = _slice_pool('vix', days_1m)
        v3_1m = _slice_pool('vix3m', days_1m)
        v9_1m = _slice_pool('vix9d', days_1m)
        v1_1m = _slice_pool('vix1d', days_1m)
        vv_1m = _slice_pool('vvix', days_1m)
        n_1m = _slice_pool('ndx', days_1m)
        vx_1m = _slice_pool('vxn', days_1m)
        if not s_1m.empty and not v_1m.empty:
            (state.df_ts_1m, state.df_spx_vix_1m, state.df_ndx_vxn_1m,
             state.df_tech_vol_1m, state.corr_1m, state.corr_1m_ndx) = build_horizon_pack(
                s_1m, v_1m, v3_1m, n_1m, vx_1m, roll_win=39, min_p=10, v9_bars=v9_1m, vv_bars=vv_1m, v1_bars=v1_1m
            )
        elif not df_daily.empty:
            df_1m_daily = df_daily.iloc[-22:] if len(df_daily) >= 22 else df_daily
            (state.df_ts_1m, state.df_spx_vix_1m, state.df_ndx_vxn_1m,
             state.df_tech_vol_1m, state.corr_1m, state.corr_1m_ndx) = build_from_daily_df(
                df_1m_daily, roll_win=10, min_p=3
            )

    # 3M Bars (RTH 30-min bars for last 64 trading days, fallback to daily)
    s_3m = _slice_pool('spx', days_3m)
    v_3m = _slice_pool('vix', days_3m)
    v3_3m = _slice_pool('vix3m', days_3m)
    v9_3m = _slice_pool('vix9d', days_3m)
    v1_3m = _slice_pool('vix1d', days_3m)
    vv_3m = _slice_pool('vvix', days_3m)
    n_3m = _slice_pool('ndx', days_3m)
    vx_3m = _slice_pool('vxn', days_3m)
    if not s_3m.empty and not v_3m.empty:
        (state.df_ts_3m, state.df_spx_vix_3m, state.df_ndx_vxn_3m,
         state.df_tech_vol_3m, state.corr_3m, state.corr_3m_ndx) = build_horizon_pack(
            s_3m, v_3m, v3_3m, n_3m, vx_3m, roll_win=130, min_p=20, v9_bars=v9_3m, vv_bars=vv_3m, v1_bars=v1_3m
        )
    elif not df_daily.empty:
        df_3m_daily = df_daily.iloc[-64:] if len(df_daily) >= 64 else df_daily
        (state.df_ts_3m, state.df_spx_vix_3m, state.df_ndx_vxn_3m,
         state.df_tech_vol_3m, state.corr_3m, state.corr_3m_ndx) = build_from_daily_df(
            df_3m_daily, roll_win=20, min_p=5
        )

    # 6M Bars (RTH 30-min bars for all available trading days, fallback to daily)
    s_6m = _slice_pool('spx')
    v_6m = _slice_pool('vix')
    v3_6m = _slice_pool('vix3m')
    v9_6m = _slice_pool('vix9d')
    v1_6m = _slice_pool('vix1d')
    vv_6m = _slice_pool('vvix')
    n_6m = _slice_pool('ndx')
    vx_6m = _slice_pool('vxn')
    if not s_6m.empty and not v_6m.empty:
        (state.df_ts_6m, state.df_spx_vix_6m, state.df_ndx_vxn_6m,
         state.df_tech_vol_6m, state.corr_6m, state.corr_6m_ndx) = build_horizon_pack(
            s_6m, v_6m, v3_6m, n_6m, vx_6m, roll_win=195, min_p=30, v9_bars=v9_6m, vv_bars=vv_6m, v1_bars=v1_6m
        )
    elif not df_daily.empty:
        df_6m_daily = df_daily.iloc[-128:] if len(df_daily) >= 128 else df_daily
        (state.df_ts_6m, state.df_spx_vix_6m, state.df_ndx_vxn_6m,
         state.df_tech_vol_6m, state.corr_6m, state.corr_6m_ndx) = build_from_daily_df(
            df_6m_daily, roll_win=30, min_p=10
        )

    # Daily Macro Horizons (MAX, 1Y, YTD)
    if not df_daily.empty:
        df_daily = harmonize_daily_close_with_rth(df_daily, active_sess_date)
        state.df_daily = df_daily

        # MAX (display trailing 2Y (~504 trading days) while keeping full 3Y state.df_daily for 252D & 60D warmup)
        df_max_pool = state.df_daily.iloc[-504:] if len(state.df_daily) >= 504 else state.df_daily
        (state.df_ts_max, state.df_spx_vix_max, state.df_ndx_vxn_max,
         state.df_tech_vol_max, state.corr_max, state.corr_max_ndx) = build_from_daily_df(
            df_max_pool, roll_win=60, min_p=20
        )

        # 1Y
        df_1y_pool = state.df_daily.iloc[-252:] if len(state.df_daily) >= 252 else state.df_daily
        (state.df_ts_1y, state.df_spx_vix_1y, state.df_ndx_vxn_1y,
         state.df_tech_vol_1y, state.corr_1y, state.corr_1y_ndx) = build_from_daily_df(
            df_1y_pool, roll_win=60, min_p=15
        )

        # YTD
        active_year = str(active_sess_date)[:4] if active_sess_date else datetime.now().strftime('%Y')
        df_ytd_pool = state.df_daily.loc[[str(d)[:4] == active_year for d in state.df_daily.index]]
        if df_ytd_pool.empty:
            df_ytd_pool = state.df_daily.iloc[-60:]
        (state.df_ts_ytd, state.df_spx_vix_ytd, state.df_ndx_vxn_ytd,
         state.df_tech_vol_ytd, state.corr_ytd, state.corr_ytd_ndx) = build_from_daily_df(
            df_ytd_pool, roll_win=20, min_p=5
        )

        if active_sess_date:
            df_1y_comp = state.df_ts_1y.loc[[str(d)[:10] < active_sess_date for d in state.df_ts_1y.index]]
            if df_1y_comp.empty:
                df_1y_comp = state.df_ts_1y.iloc[:-1] if len(state.df_ts_1y) > 1 else state.df_ts_1y
        else:
            is_today_in_1y = (str(state.df_ts_1y.index[-1])[:10] == today_et) if not state.df_ts_1y.empty else False
            df_1y_comp = state.df_ts_1y.iloc[:-1] if is_today_in_1y and len(state.df_ts_1y) > 1 else state.df_ts_1y

        if not df_1y_comp.empty:
            state.latest_vix3m_close = float(df_1y_comp['vix3m'].iloc[-1])
            state.prior_vix3m_close = float(df_1y_comp['vix3m'].iloc[-2]) if len(df_1y_comp) > 1 else state.latest_vix3m_close
            state.prior_ratio_close = (state.latest_vix_close / state.latest_vix3m_close) if state.latest_vix3m_close > 0 else 1.0
            if 'vix9d' in df_1y_comp.columns:
                v9_valid = df_1y_comp['vix9d'].dropna()
                if not v9_valid.empty:
                    state.latest_vix9d_close = float(v9_valid.iloc[-1])
                    state.prior_vix9d_close = float(v9_valid.iloc[-2]) if len(v9_valid) > 1 else state.latest_vix9d_close
            if 'vix1d' in df_1y_comp.columns:
                v1_valid = df_1y_comp['vix1d'].dropna()
                if not v1_valid.empty:
                    state.latest_vix1d_close = float(v1_valid.iloc[-1])
                    state.prior_vix1d_close = float(v1_valid.iloc[-2]) if len(v1_valid) > 1 else state.latest_vix1d_close
            if 'vvix' in df_1y_comp.columns:
                vv_valid = df_1y_comp['vvix'].dropna()
                if not vv_valid.empty:
                    state.latest_vvix_close = float(vv_valid.iloc[-1])
                    state.prior_vvix_close = float(vv_valid.iloc[-2]) if len(vv_valid) > 1 else state.latest_vvix_close


def _is_core_cache_fresh(
    existing_cache: Optional[Dict[str, Any]],
    today_et: str,
    expected_daily_date: Optional[str] = None,
) -> bool:
    """Return True only when disk cache matches today_et and includes all expected completed sessions."""
    if not isinstance(existing_cache, dict):
        return False
    existing_dfs_1m = existing_cache.get('dfs_1m') or {}
    existing_dfs_pool = existing_cache.get('dfs_pool') or {}
    existing_df_daily = existing_cache.get('df_daily', pd.DataFrame())
    if not isinstance(existing_df_daily, pd.DataFrame) or len(existing_df_daily) < 650:
        return False
    latest_daily_date = max((str(x)[:10] for x in existing_df_daily.index), default='')
    daily_up_to_date = (not expected_daily_date) or (latest_daily_date >= expected_daily_date)
    return bool(
        existing_cache.get('cache_date', '') >= today_et
        and daily_up_to_date
        and not existing_dfs_pool.get('spx', pd.DataFrame()).empty
        and not existing_dfs_1m.get('spx', pd.DataFrame()).empty
    )


def _day_last_from_bars(
    bars_10d: Any,
    bars_1d: Any,
    col_name: str,
    target_date: str,
    active_sess_date: Optional[str],
    fallback_val: float,
) -> float:
    """Extract the last bar close for target_date from 10D bars, falling back to 1D bars or fallback_val."""
    for s_bars, only_if_active in ((bars_10d, False), (bars_1d, True)):
        if only_if_active and target_date != active_sess_date:
            continue
        ser = s_bars if isinstance(s_bars, pd.Series) else safe_to_series(s_bars, col_name)
        if ser is not None and not ser.empty:
            day_ser = ser.loc[[str(idx)[:10] == target_date for idx in ser.index]].dropna()
            if not day_ser.empty:
                return float(day_ser.iloc[-1])
    return fallback_val


async def hydrate_deep_history_background(
    active_sess_date: Optional[str],
    today_et: str,
    expected_daily_date: Optional[str] = None,
):
    """
    Background worker that fetches 1M (5-min), 6M (30-min) and 3Y (1-day) bars from IBKR in paced batches
    (<= 5 simultaneous requests with pause to prevent IBKR error 162 pacing violations),
    persists them to disk cache (history_cache.pkl), updates state multi-timeframe horizons,
    and bumps state.hist_version so connected browser clients receive updated datasets without UI blocking.
    """
    if state.is_hydrating_deep_history:
        return
    state.is_hydrating_deep_history = True
    try:
        async def _safe_hist(contract, dur: str, bar_size: str, req_timeout: int):
            if not contract or not getattr(contract, 'conId', None):
                return []
            try:
                return await state.ib.reqHistoricalDataAsync(
                    contract, '', dur, bar_size, 'TRADES', True, 1, timeout=req_timeout
                )
            except Exception as err:
                print(f"[Background Cache] Warning fetching {contract.symbol} {dur} ({bar_size}): {err}")
                return []

        existing_cache = load_history_cache() or {}
        existing_dfs_1m = existing_cache.get('dfs_1m', {})
        existing_dfs_pool = existing_cache.get('dfs_pool', {})
        existing_df_daily = existing_cache.get('df_daily', pd.DataFrame())

        core_cache_fresh = _is_core_cache_fresh(
            existing_cache, today_et, expected_daily_date=expected_daily_date
        )

        dfs_1m = dict(existing_dfs_1m) if isinstance(existing_dfs_1m, dict) else {}
        dfs_pool = dict(existing_dfs_pool) if isinstance(existing_dfs_pool, dict) else {}
        spx_bars_2y, ndx_bars_2y = [], []

        if not core_cache_fresh:
            print("[Background Cache] Hydrating deep history (1M 5-min, 6M 30-min & 3Y daily) from IBKR in paced batches...")
            # Batch 1: 1M 5-minute bars (max 5 simultaneous requests)
            (b1m_spx, b1m_vix, b1m_vix3m, b1m_ndx, b1m_vxn) = await asyncio.gather(
                _safe_hist(state.spx_contract, '1 M', '5 mins', 30),
                _safe_hist(state.vix_contract, '1 M', '5 mins', 30),
                _safe_hist(state.vix3m_contract, '1 M', '5 mins', 30),
                _safe_hist(state.ndx_contract, '1 M', '5 mins', 30),
                _safe_hist(state.vxn_contract, '1 M', '5 mins', 30),
            )
            await asyncio.sleep(1.5)

            # Batch 2: 6M 30-minute bars (max 5 simultaneous requests)
            (b6m_spx, b6m_vix, b6m_vix3m, b6m_ndx, b6m_vxn) = await asyncio.gather(
                _safe_hist(state.spx_contract, '6 M', '30 mins', 30),
                _safe_hist(state.vix_contract, '6 M', '30 mins', 30),
                _safe_hist(state.vix3m_contract, '6 M', '30 mins', 30),
                _safe_hist(state.ndx_contract, '6 M', '30 mins', 30),
                _safe_hist(state.vxn_contract, '6 M', '30 mins', 30),
            )
            await asyncio.sleep(1.5)

            # Batch 3: 3Y daily bars (gives 1Y warmup buffer prior to 2Y MAX display)
            (spx_bars_2y, vix_bars_2y, vix3m_bars_2y, ndx_bars_2y, vxn_bars_2y) = await asyncio.gather(
                _safe_hist(state.spx_contract, '3 Y', '1 day', 30),
                _safe_hist(state.vix_contract, '3 Y', '1 day', 30),
                _safe_hist(state.vix3m_contract, '3 Y', '1 day', 30),
                _safe_hist(state.ndx_contract, '3 Y', '1 day', 30),
                _safe_hist(state.vxn_contract, '3 Y', '1 day', 30),
            )
            await asyncio.sleep(1.5)

            for name, bars in zip(['spx', 'vix', 'vix3m', 'ndx', 'vxn'],
                                  [b1m_spx, b1m_vix, b1m_vix3m, b1m_ndx, b1m_vxn]):
                parsed = bars_to_df(bars, name)
                if not parsed.empty and len(parsed) >= 10:
                    dfs_1m[name] = parsed

            for name, bars in zip(['spx', 'vix', 'vix3m', 'ndx', 'vxn'],
                                  [b6m_spx, b6m_vix, b6m_vix3m, b6m_ndx, b6m_vxn]):
                parsed = bars_to_df(bars, name)
                if not parsed.empty and len(parsed) >= 10:
                    dfs_pool[name] = parsed

            df_s2y = safe_to_series(spx_bars_2y, 'spx')
            df_v2y = safe_to_series(vix_bars_2y, 'vix')
            df_v32y = safe_to_series(vix3m_bars_2y, 'vix3m')
            df_n2y = safe_to_series(ndx_bars_2y, 'ndx')
            df_vx2y = safe_to_series(vxn_bars_2y, 'vxn')
            df_daily = pd.concat([df_s2y, df_v2y, df_v32y, df_n2y, df_vx2y], axis=1).dropna()
            if df_daily.empty and not existing_df_daily.empty:
                df_daily = existing_df_daily.copy()
        else:
            print("[Background Cache] Core cache fresh; hydrating VIX1D, VIX9D & VVIX deep history (3Y daily, 6M 30m, 1M 5m)...")
            df_daily = existing_df_daily.copy()

        # Fetch VIX1D, VIX9D & VVIX in fast daily-first order so YTD/1Y/MAX populate reliably
        has_v1 = bool(state.vix1d_contract and state.vix1d_contract.conId)
        has_v9 = bool(state.vix9d_contract and state.vix9d_contract.conId)
        has_vv = bool(state.vvix_contract and state.vvix_contract.conId)
        (vix1d_bars_2y, vix9d_bars_2y, vvix_bars_2y) = await asyncio.gather(
            _safe_hist(state.vix1d_contract, '3 Y', '1 day', 25) if has_v1 else _empty_bars(),
            _safe_hist(state.vix9d_contract, '3 Y', '1 day', 25) if has_v9 else _empty_bars(),
            _safe_hist(state.vvix_contract, '3 Y', '1 day', 25) if has_vv else _empty_bars(),
        )
        await asyncio.sleep(1.0)

        (b6m_vix1d, b6m_vix9d, b6m_vvix) = await asyncio.gather(
            _safe_hist(state.vix1d_contract, '6 M', '30 mins', 30) if has_v1 else _empty_bars(),
            _safe_hist(state.vix9d_contract, '6 M', '30 mins', 30) if has_v9 else _empty_bars(),
            _safe_hist(state.vvix_contract, '6 M', '30 mins', 30) if has_vv else _empty_bars(),
        )
        await asyncio.sleep(1.0)

        (b1m_vix1d, b1m_vix9d, b1m_vvix) = await asyncio.gather(
            _safe_hist(state.vix1d_contract, '1 M', '5 mins', 20) if has_v1 else _empty_bars(),
            _safe_hist(state.vix9d_contract, '1 M', '5 mins', 20) if has_v9 else _empty_bars(),
            _safe_hist(state.vvix_contract, '1 M', '5 mins', 20) if has_vv else _empty_bars(),
        )

        print(
            f"[Background Cache] VIX1D/VIX9D/VVIX bars fetched: "
            f"3Y_1d=({len(vix1d_bars_2y)}, {len(vix9d_bars_2y)}, {len(vvix_bars_2y)}), "
            f"6M_30m=({len(b6m_vix1d)}, {len(b6m_vix9d)}, {len(b6m_vvix)}), "
            f"1M_5m=({len(b1m_vix1d)}, {len(b1m_vix9d)}, {len(b1m_vvix)})"
        )

        for name, bars in zip(['vix1d', 'vix9d', 'vvix'], [b1m_vix1d, b1m_vix9d, b1m_vvix]):
            parsed = bars_to_df(bars, name)
            if not parsed.empty and len(parsed) >= 10:
                dfs_1m[name] = parsed

        for name, bars in zip(['vix1d', 'vix9d', 'vvix'], [b6m_vix1d, b6m_vix9d, b6m_vvix]):
            parsed = bars_to_df(bars, name)
            if not parsed.empty and len(parsed) >= 10:
                dfs_pool[name] = parsed

        df_v1_2y = safe_to_series(vix1d_bars_2y, 'vix1d')
        df_v9_2y = safe_to_series(vix9d_bars_2y, 'vix9d')
        df_vv_2y = safe_to_series(vvix_bars_2y, 'vvix')
        if not df_daily.empty:
            if not df_v1_2y.empty:
                df_daily['vix1d'] = df_v1_2y[~df_v1_2y.index.duplicated(keep='last')].reindex(df_daily.index)
            elif not existing_df_daily.empty and 'vix1d' in existing_df_daily.columns:
                df_daily['vix1d'] = existing_df_daily['vix1d'].reindex(df_daily.index)
            if not df_v9_2y.empty:
                df_daily['vix9d'] = df_v9_2y[~df_v9_2y.index.duplicated(keep='last')].reindex(df_daily.index)
            elif not existing_df_daily.empty and 'vix9d' in existing_df_daily.columns:
                df_daily['vix9d'] = existing_df_daily['vix9d'].reindex(df_daily.index)
            if not df_vv_2y.empty:
                df_daily['vvix'] = df_vv_2y[~df_vv_2y.index.duplicated(keep='last')].reindex(df_daily.index)
            elif not existing_df_daily.empty and 'vvix' in existing_df_daily.columns:
                df_daily['vvix'] = existing_df_daily['vvix'].reindex(df_daily.index)
        df_daily = harmonize_daily_close_with_rth(df_daily, active_sess_date)

        if spx_bars_2y:
            _merge_daily_ohlc(safe_to_ohlc_df(spx_bars_2y, 'spx'))
        if ndx_bars_2y:
            _merge_daily_ohlc(safe_to_ohlc_df(ndx_bars_2y, 'ndx'))

        # Save to disk cache
        save_history_cache(dfs_pool, df_daily, today_et, dfs_1m=dfs_1m, df_daily_ohlc=state.df_daily_ohlc)

        # Apply to state and bump hist_version
        apply_multi_timeframe_pool(dfs_pool, df_daily, active_sess_date, today_et, dfs_1m=dfs_1m)
        compute_spotvol_baselines(df_daily, active_sess_date, today_et)


        state.hist_version += 1
        print(f"[Background Cache] Deep history (with 1M 5m) successfully hydrated and saved to disk. (Version {state.hist_version})")
    except Exception as e:
        print(f"[Background Cache Error] Failed hydrating deep history: {e}")
    finally:
        state.is_hydrating_deep_history = False
        state.last_deep_hydration_ts = time.time()


async def _empty_bars():
    return []


async def refresh_historical_data():
    """
    Fetch historical daily and intraday bars directly from IBKR for SPX, VIX, VIX3M, NDX, VXN, and ES
    across all 9 supported multi-timeframe horizons + GTH (ES Basis-Adjusted + Spot VIX):
      - 1D / 1D_GTH: 1-minute intraday bars
      - 5D / 5D_GTH: 5-minute weekly bars (sliced from 10D fetch)
      - 10D / 10D_GTH: 5-minute 2-week bars
      - 1M, 3M, 6M, YTD, 1Y, MAX: Loaded instantly from disk cache (<0.01s) or hydrated in background
    """
    if state.is_refreshing_history:
        return
    state.is_refreshing_history = True
    print("[IBKR] Fetching historical baseline & multi-timeframe datasets (Fast Startup + GTH)...")
    try:
        has_es = (state.es_contract is not None)
        # 1. Fetch Intraday 1D/2D (1-min), 10D (5-min, also sliced for 5D), & 1M daily settlement bars in paced batches
        # (<= 5 simultaneous requests with 1.0s delay to prevent IBKR error 162 pacing violations).
        # Batch 1: Intraday 1D / 2D 1-minute bars
        (b2_spx, b2_vix_gth, b1_vix3m, b1_ndx, b1_vxn) = await asyncio.gather(
            state.ib.reqHistoricalDataAsync(state.spx_contract, '', '2 D', '1 min', 'TRADES', True, 1),
            state.ib.reqHistoricalDataAsync(state.vix_contract, '', '2 D', '1 min', 'TRADES', False, 1),
            state.ib.reqHistoricalDataAsync(state.vix3m_contract, '', '1 D', '1 min', 'TRADES', True, 1),
            state.ib.reqHistoricalDataAsync(state.ndx_contract, '', '1 D', '1 min', 'TRADES', True, 1),
            state.ib.reqHistoricalDataAsync(state.vxn_contract, '', '1 D', '1 min', 'TRADES', True, 1),
        )
        await asyncio.sleep(1.0)

        # Batch 2: 10D 5-minute bars
        (b10_spx, b10_vix_gth, b10_vix3m, b10_ndx, b10_vxn) = await asyncio.gather(
            state.ib.reqHistoricalDataAsync(state.spx_contract, '', '10 D', '5 mins', 'TRADES', True, 1),
            state.ib.reqHistoricalDataAsync(state.vix_contract, '', '12 D', '5 mins', 'TRADES', False, 1),
            state.ib.reqHistoricalDataAsync(state.vix3m_contract, '', '10 D', '5 mins', 'TRADES', True, 1),
            state.ib.reqHistoricalDataAsync(state.ndx_contract, '', '10 D', '5 mins', 'TRADES', True, 1),
            state.ib.reqHistoricalDataAsync(state.vxn_contract, '', '10 D', '5 mins', 'TRADES', True, 1),
        )
        await asyncio.sleep(1.0)

        # Batch 3: 1M Daily settlement bars & ES Globex bars
        (b_spx_d, b_vix_d, b2_es, b10_es, b_es_d) = await asyncio.gather(
            state.ib.reqHistoricalDataAsync(state.spx_contract, '', '1 M', '1 day', 'TRADES', True, 1),
            state.ib.reqHistoricalDataAsync(state.vix_contract, '', '1 M', '1 day', 'TRADES', True, 1),
            state.ib.reqHistoricalDataAsync(state.es_contract, '', '2 D', '1 min', 'TRADES', False, 1) if has_es else _empty_bars(),
            state.ib.reqHistoricalDataAsync(state.es_contract, '', '10 D', '5 mins', 'TRADES', False, 1) if has_es else _empty_bars(),
            state.ib.reqHistoricalDataAsync(state.es_contract, '', '1 M', '1 day', 'TRADES', True, 1) if has_es else _empty_bars(),
        )
        await asyncio.sleep(1.0)

        # Batch 4: VIX9D & VVIX 1D (1-min) + 10D (5-min) bars (<= 4 simultaneous requests)
        has_v9 = bool(state.vix9d_contract and state.vix9d_contract.conId)
        has_v1 = bool(state.vix1d_contract and state.vix1d_contract.conId)
        has_vv = bool(state.vvix_contract and state.vvix_contract.conId)
        (b1_vix9d, b1_vvix, b10_vix9d, b10_vvix) = await asyncio.gather(
            state.ib.reqHistoricalDataAsync(state.vix9d_contract, '', '1 D', '1 min', 'TRADES', True, 1) if has_v9 else _empty_bars(),
            state.ib.reqHistoricalDataAsync(state.vvix_contract, '', '1 D', '1 min', 'TRADES', True, 1) if has_vv else _empty_bars(),
            state.ib.reqHistoricalDataAsync(state.vix9d_contract, '', '10 D', '5 mins', 'TRADES', True, 1) if has_v9 else _empty_bars(),
            state.ib.reqHistoricalDataAsync(state.vvix_contract, '', '10 D', '5 mins', 'TRADES', True, 1) if has_vv else _empty_bars(),
        )
        await asyncio.sleep(0.5)
        # Batch 4b: VIX1D 1D (1-min) + 10D (5-min) bars
        (b1_vix1d, b10_vix1d) = await asyncio.gather(
            state.ib.reqHistoricalDataAsync(state.vix1d_contract, '', '1 D', '1 min', 'TRADES', True, 1) if has_v1 else _empty_bars(),
            state.ib.reqHistoricalDataAsync(state.vix1d_contract, '', '10 D', '5 mins', 'TRADES', True, 1) if has_v1 else _empty_bars(),
        )

        # Update COR1M latest close / intraday bar
        if state.cor1m_contract and state.cor1m_contract.conId:
            try:
                b_cor1m = await state.ib.reqHistoricalDataAsync(state.cor1m_contract, '', '1 D', '1 min', 'TRADES', True, 1)
                if b_cor1m:
                    state.cor1m_val = float(b_cor1m[-1].close)
            except Exception:
                pass

        # Pre-market / GTH Session Synchronization:
        now_et = datetime.now(ET_TZ)
        today_et = now_et.strftime('%Y-%m-%d')
        is_rth_now = (now_et.weekday() < 5) and (dtime(9, 30) <= now_et.time() < dtime(16, 15))
        win_info = classify_market_window(now_et)

        df_s2 = safe_to_series(b2_spx, 'spx')
        if not df_s2.empty:
            state.cached_spx_2d_series = df_s2.copy()
        df_n1_raw = util.df(b1_ndx) if b1_ndx else None
        active_sess_date = None
        if not df_s2.empty:
            active_sess_date = str(df_s2.index[-1])[:10]
        elif df_n1_raw is not None and not df_n1_raw.empty and 'date' in df_n1_raw.columns:
            active_sess_date = str(df_n1_raw['date'].iloc[-1])[:10]

        is_weekday = (now_et.weekday() < 5)
        if is_weekday and (is_rth_now or win_info["is_vix_gth_window"] or now_et.time() >= dtime(3, 15)):
            if not active_sess_date or active_sess_date < today_et:
                active_sess_date = today_et

        state.active_session_date = active_sess_date

        df_s1 = df_s2.loc[[str(k)[:10] == active_sess_date for k in df_s2.index]] if (active_sess_date and not df_s2.empty) else pd.Series(dtype=float, name='spx')

        s_vix_2d_gth = safe_to_series(b2_vix_gth, 'vix')
        if active_sess_date and not s_vix_2d_gth.empty:
            df_v1 = s_vix_2d_gth.loc[[
                (str(k)[:10] == active_sess_date and '09:30' <= str(k)[11:16] < '16:15')
                for k in s_vix_2d_gth.index
            ]]
            df_v1.name = 'vix'
        else:
            df_v1 = pd.Series(dtype=float, name='vix')

        if active_sess_date and df_v1.empty:
            clean_dt = active_sess_date.replace('-', '')
            b1_vix_fb = await state.ib.reqHistoricalDataAsync(
                state.vix_contract, endDateTime=f"{clean_dt} 23:00:00", durationStr='1 D',
                barSizeSetting='1 min', whatToShow='TRADES', useRTH=True, formatDate=1
            )
            df_v1 = safe_to_series(b1_vix_fb, 'vix')

        # 2. Check disk cache for multi-timeframe pools
        cache_data = load_history_cache()
        need_background_hydration = False
        daily_ref_df = pd.DataFrame()
        cached_df_daily = pd.DataFrame()
        cached_dfs = {}
        cached_dfs_1m = {}
        has_today_in_1m = False

        if cache_data and 'dfs_pool' in cache_data and 'df_daily' in cache_data and not cache_data['df_daily'].empty:
            print("[IBKR] Loading deep multi-timeframe history from local disk cache (<0.01s)...")
            cached_dfs = cache_data.get('dfs_pool') or {}
            cached_df_daily = cache_data['df_daily']
            cached_dfs_1m = cache_data.get('dfs_1m') or {}
            cached_ohlc = cache_data.get('df_daily_ohlc')
            if isinstance(cached_ohlc, pd.DataFrame) and not cached_ohlc.empty:
                _merge_daily_ohlc(cached_ohlc)
            daily_ref_df = cached_df_daily
            compute_spotvol_baselines(cached_df_daily, active_sess_date, today_et)
            apply_multi_timeframe_pool(cached_dfs, cached_df_daily, active_sess_date, today_et, dfs_1m=cached_dfs_1m)
            is_cache_healthy = (
                isinstance(cached_dfs, dict) and
                isinstance(cached_dfs_1m, dict) and
                not cached_dfs.get('spx', pd.DataFrame()).empty and
                not cached_dfs.get('vix', pd.DataFrame()).empty and
                not cached_dfs_1m.get('spx', pd.DataFrame()).empty and
                not cached_dfs_1m.get('vix', pd.DataFrame()).empty
            )
            if is_cache_healthy and 'spx' in cached_dfs_1m:
                spx_1m_df = cached_dfs_1m['spx']
                if not spx_1m_df.empty and 'day' in spx_1m_df.columns:
                    has_today_in_1m = any(str(d) == today_et for d in spx_1m_df['day'].tail(50))

            rth_started_today = is_weekday and (now_et.time() >= dtime(9, 35))
            missing_today_1m = (rth_started_today and not has_today_in_1m)
            has_3y_daily = len(cached_df_daily) >= 650
            missing_v9_vv = (
                ('vix9d' not in cached_df_daily.columns)
                or ('vix1d' not in cached_df_daily.columns)
                or ('vvix' not in cached_df_daily.columns)
                or ('vix9d' not in cached_dfs_1m)
                or ('vix1d' not in cached_dfs_1m)
                or ('vvix' not in cached_dfs_1m)
            )
            if cache_data.get('cache_date') < today_et or not is_cache_healthy or missing_today_1m or not has_3y_daily or missing_v9_vv:
                need_background_hydration = True
                if missing_v9_vv:
                    state.last_deep_hydration_ts = 0.0
        else:
            # Cold first launch with no disk cache: fetch 4M (1-day) bars in parallel (~0.25s) for immediate Spot-Vol baselines
            print("[IBKR] No disk cache found. Fetching 4M daily baseline for instant startup...")
            (spx_d, vix_d, vix3m_d, ndx_d, vxn_d) = await asyncio.gather(
                state.ib.reqHistoricalDataAsync(state.spx_contract, '', '4 M', '1 day', 'TRADES', True, 1),
                state.ib.reqHistoricalDataAsync(state.vix_contract, '', '4 M', '1 day', 'TRADES', True, 1),
                state.ib.reqHistoricalDataAsync(state.vix3m_contract, '', '4 M', '1 day', 'TRADES', True, 1),
                state.ib.reqHistoricalDataAsync(state.ndx_contract, '', '4 M', '1 day', 'TRADES', True, 1),
                state.ib.reqHistoricalDataAsync(state.vxn_contract, '', '4 M', '1 day', 'TRADES', True, 1),
            )
            df_s4m = safe_to_series(spx_d, 'spx')
            df_v4m = safe_to_series(vix_d, 'vix')
            df_v34m = safe_to_series(vix3m_d, 'vix3m')
            df_n4m = safe_to_series(ndx_d, 'ndx')
            df_vx4m = safe_to_series(vxn_d, 'vxn')
            df_daily_init = pd.concat([df_s4m, df_v4m, df_v34m, df_n4m, df_vx4m], axis=1).dropna()
            df_daily_init = harmonize_daily_close_with_rth(df_daily_init, active_sess_date)
            _merge_daily_ohlc(safe_to_ohlc_df(spx_d, 'spx'))
            _merge_daily_ohlc(safe_to_ohlc_df(ndx_d, 'ndx'))
            state.df_daily = df_daily_init
            daily_ref_df = df_daily_init
            compute_spotvol_baselines(df_daily_init, active_sess_date, today_et)
            need_background_hydration = True

        # 2B. Compute ES-SPX Official Settlement Basis & Stitch 1D_GTH / 5D_GTH / 10D_GTH
        _merge_daily_ohlc(safe_to_ohlc_df(b_spx_d, 'spx'))
        s_spx_d = safe_to_series(b_spx_d, 'spx')
        s_vix_d = safe_to_series(b_vix_d, 'vix')
        s_es_d = safe_to_series(b_es_d, 'es')
        s_es_2d = safe_to_series(b2_es, 'es')
        s_spx_10d = safe_to_series(b10_spx, 'spx')
        s_vix_10d = safe_to_series(b10_vix_gth, 'vix')
        s_es_10d = safe_to_series(b10_es, 'es')
        s_vix_gth_clean = filter_cboe_vix_gth(s_vix_10d)
        s_vix_5d_gth = _slice_last_n_dates(s_vix_gth_clean, 5)
        s_vix_10d_gth = _slice_last_n_dates(s_vix_gth_clean, 10)

        basis_info = compute_basis_maps(s_spx_d, s_vix_d, s_es_d, df_s2, s_es_2d, s_vix_2d_gth, now_et)
        basis_map = basis_info["basis_map"]
        spx_map = basis_info["spx_map"]
        vix_map = basis_info["vix_map"]
        es_map = basis_info["es_map"]
        sorted_basis_dates = basis_info["sorted_basis_dates"]
        latest_comp_date = basis_info["latest_completed_date"]

        state.daily_basis_map = basis_map
        state.daily_spx_close_map = spx_map
        state.daily_es_close_map = es_map
        state.daily_vix_close_map = vix_map
        state.es_daily_df = pd.DataFrame({'es': s_es_d}) if not s_es_d.empty else pd.DataFrame()

        # Synchronize daily baseline DataFrame with official CBOE / exchange settlement daily closes
        rth_finished_today = (now_et.time() >= dtime(16, 0))
        if spx_map and vix_map and not daily_ref_df.empty:
            daily_ref_df = daily_ref_df.copy()
            daily_ref_df.index = [str(x)[:10] for x in daily_ref_df.index]
            daily_ref_df = daily_ref_df[~daily_ref_df.index.duplicated(keep='last')]
            changed_any = False
            for d_str, spx_val in spx_map.items():
                if d_str in vix_map:
                    vix_val = vix_map[d_str]
                    if d_str in daily_ref_df.index:
                        if daily_ref_df.loc[d_str, 'spx'] != spx_val or daily_ref_df.loc[d_str, 'vix'] != vix_val:
                            daily_ref_df.loc[d_str, 'spx'] = spx_val
                            daily_ref_df.loc[d_str, 'vix'] = vix_val
                            changed_any = True
                    elif (d_str < today_et) or (rth_finished_today and d_str == today_et):
                        vix3m_val = _day_last_from_bars(b10_vix3m, b1_vix3m, 'vix3m', d_str, active_sess_date, state.latest_vix3m_close or vix_val)
                        ndx_val = _day_last_from_bars(b10_ndx, b1_ndx, 'ndx', d_str, active_sess_date, state.latest_ndx_close or 0.0)
                        vxn_val = _day_last_from_bars(b10_vxn, b1_vxn, 'vxn', d_str, active_sess_date, state.latest_vxn_close or vix_val)
                        row_dict = {
                            'spx': spx_val,
                            'vix': vix_val,
                            'vix3m': vix3m_val,
                            'ndx': ndx_val,
                            'vxn': vxn_val
                        }
                        if 'vix9d' in daily_ref_df.columns:
                            row_dict['vix9d'] = _day_last_from_bars(b10_vix9d, b1_vix9d, 'vix9d', d_str, active_sess_date, state.latest_vix9d_close or np.nan)
                        if 'vix1d' in daily_ref_df.columns:
                            row_dict['vix1d'] = _day_last_from_bars(b10_vix1d, b1_vix1d, 'vix1d', d_str, active_sess_date, state.latest_vix1d_close or np.nan)
                        if 'vvix' in daily_ref_df.columns:
                            row_dict['vvix'] = _day_last_from_bars(b10_vvix, b1_vvix, 'vvix', d_str, active_sess_date, state.latest_vvix_close or np.nan)
                        daily_ref_df.loc[d_str] = row_dict
                        daily_ref_df.sort_index(inplace=True)
                        changed_any = True
            if changed_any:
                state.df_daily = daily_ref_df.copy()
                compute_spotvol_baselines(daily_ref_df, active_sess_date, today_et)
                apply_multi_timeframe_pool(cached_dfs, daily_ref_df, active_sess_date, today_et, dfs_1m=cached_dfs_1m)
                try:
                    c_date = (today_et if (has_today_in_1m and not need_background_hydration)
                              else (cache_data.get('cache_date', '2000-01-01') if cache_data else '2000-01-01'))
                    save_history_cache(cached_dfs, daily_ref_df, c_date, dfs_1m=cached_dfs_1m, df_daily_ohlc=state.df_daily_ohlc)
                except Exception as save_err:
                    print(f"[Cache Save Warning] {save_err}")

        if latest_comp_date and not cached_df_daily.empty:
            cached_last_daily = max((str(x)[:10] for x in cached_df_daily.index), default='')
            if cached_last_daily < latest_comp_date:
                need_background_hydration = True
                state.last_deep_hydration_ts = 0.0

        if need_background_hydration and not state.is_hydrating_deep_history and (time.time() - state.last_deep_hydration_ts >= 600.0):
            asyncio.create_task(hydrate_deep_history_background(active_sess_date, today_et, expected_daily_date=latest_comp_date))

        if latest_comp_date:
            state.eod_spx_close = spx_map.get(latest_comp_date)
            state.eod_es_close = es_map.get(latest_comp_date)
            state.eod_vix_close = vix_map.get(latest_comp_date)
            state.eod_es_spx_basis = basis_map.get(latest_comp_date)
            state.es_spx_basis = state.eod_es_spx_basis
            state.es_basis_source = basis_info["basis_src_map"].get(latest_comp_date, "")
            state.es_basis_date = latest_comp_date
            state.latest_es_close = float(es_map.get(latest_comp_date, 0.0) or 0.0)
            if now_et.time() >= dtime(16, 15) and latest_comp_date == today_et and state.es_basis_source == "RTH Settlement":
                state.last_eod_basis_sync_date = today_et

        gth_1d_pack = build_gth_stitched_df(
            df_s2, s_vix_2d_gth, s_es_2d, basis_map, sorted_basis_dates, spx_map, vix_map,
            is_1d=True, roll_win=30, min_p=10
        )
        state.df_spx_vix_1d_gth = gth_1d_pack["df"]
        state.gth_session_date = gth_1d_pack["session_date"]
        state.gth_ref_spx = gth_1d_pack["ref_spx"]
        state.gth_ref_vix = gth_1d_pack["ref_vix"]
        state.current_rolling_corr_gth = gth_1d_pack["rolling_corr"]

        gth_5d_pack = build_gth_stitched_df(
            s_spx_10d, s_vix_5d_gth, s_es_10d, basis_map, sorted_basis_dates, spx_map, vix_map,
            is_1d=False, roll_win=78, min_p=20
        )
        state.df_spx_vix_5d_gth, state.corr_5d_gth = merge_1d_gth_into_5m_df(
            gth_5d_pack["df"], state.df_spx_vix_1d_gth, max_dates=5, roll_win=78, min_p=20
        )

        gth_10d_pack = build_gth_stitched_df(
            s_spx_10d, s_vix_10d_gth, s_es_10d, basis_map, sorted_basis_dates, spx_map, vix_map,
            is_1d=False, roll_win=78, min_p=20
        )
        state.df_spx_vix_10d_gth, state.corr_10d_gth = merge_1d_gth_into_5m_df(
            gth_10d_pack["df"], state.df_spx_vix_1d_gth, max_dates=10, roll_win=78, min_p=20
        )

        if win_info["is_vix_gth_window"] and dtime(3, 15) <= now_et.time() < dtime(9, 30):
            gth_target_date = today_et
        else:
            gth_target_date = state.gth_session_date or active_sess_date
        compute_gth_spotvol_baseline(daily_ref_df, s_spx_d, s_vix_d, gth_target_date, now_et)
        state.last_gth_bar_refresh_ts = time.time()

        # 3. Process Intraday 1D Bars (1-min)
        df_v3 = safe_to_series(b1_vix3m, 'vix3m')
        df_v9_1d = safe_to_series(b1_vix9d, 'vix9d')
        df_v1_1d = safe_to_series(b1_vix1d, 'vix1d')
        df_vv_1d = safe_to_series(b1_vvix, 'vvix')
        df_1d = pd.concat([df_v1, df_v3], axis=1).dropna()
        if not df_1d.empty:
            if not df_v9_1d.empty:
                df_1d['vix9d'] = df_v9_1d[~df_v9_1d.index.duplicated(keep='last')].reindex(df_1d.index)
            if not df_v1_1d.empty:
                df_1d['vix1d'] = df_v1_1d[~df_v1_1d.index.duplicated(keep='last')].reindex(df_1d.index)
            if not df_vv_1d.empty:
                df_1d['vvix'] = df_vv_1d[~df_vv_1d.index.duplicated(keep='last')].reindex(df_1d.index)
            if active_sess_date and rth_finished_today and active_sess_date in vix_map:
                off_vix = float(vix_map[active_sess_date])
                last_ts = str(df_1d.index[-1])
                if last_ts >= f"{active_sess_date} 16:00":
                    df_1d.loc[df_1d.index[-1], 'vix'] = off_vix
                elif last_ts >= f"{active_sess_date} 15:55":
                    settle_key = f"{active_sess_date} 16:00" if (not df_1d.empty and isinstance(df_1d.index[-1], str)) else pd.to_datetime(f"{active_sess_date} 16:00:00")
                    settle_row = {
                        'vix': off_vix,
                        'vix3m': float(df_1d['vix3m'].iloc[-1]),
                        'ratio': off_vix / float(df_1d['vix3m'].iloc[-1])
                    }
                    if 'vix9d' in df_1d.columns:
                        v9_last = df_1d['vix9d'].dropna()
                        settle_row['vix9d'] = float(v9_last.iloc[-1]) if not v9_last.empty else np.nan
                    if 'vix1d' in df_1d.columns:
                        v1_last = df_1d['vix1d'].dropna()
                        settle_row['vix1d'] = float(v1_last.iloc[-1]) if not v1_last.empty else np.nan
                    if 'vvix' in df_1d.columns:
                        vv_last = df_1d['vvix'].dropna()
                        settle_row['vvix'] = float(vv_last.iloc[-1]) if not vv_last.empty else np.nan
                    df_1d.loc[settle_key] = settle_row
                    df_1d.sort_index(inplace=True)
            df_1d['ratio'] = df_1d['vix'] / df_1d['vix3m']
            if 'vix9d' in df_1d.columns:
                df_1d['ratio_9d_30d'] = np.where((df_1d['vix9d'] > 0) & (df_1d['vix'] > 0), df_1d['vix9d'] / df_1d['vix'], np.nan)
                r9_valid = df_1d['ratio_9d_30d'].dropna()
                if not r9_valid.empty:
                    state.intraday_high_ratio_9d_30d = float(r9_valid.max())
                    state.intraday_low_ratio_9d_30d = float(r9_valid.min())
            if 'vix1d' in df_1d.columns:
                df_1d['ratio_1d_30d'] = np.where((df_1d['vix1d'] > 0) & (df_1d['vix'] > 0), df_1d['vix1d'] / df_1d['vix'], np.nan)
                r130_valid = df_1d['ratio_1d_30d'].dropna()
                if not r130_valid.empty:
                    state.intraday_high_ratio_1d_30d = float(r130_valid.max())
                    state.intraday_low_ratio_1d_30d = float(r130_valid.min())
                if 'vix9d' in df_1d.columns:
                    df_1d['ratio_1d_9d'] = np.where((df_1d['vix1d'] > 0) & (df_1d['vix9d'] > 0), df_1d['vix1d'] / df_1d['vix9d'], np.nan)
                    r19_valid = df_1d['ratio_1d_9d'].dropna()
                    if not r19_valid.empty:
                        state.intraday_high_ratio_1d_9d = float(r19_valid.max())
                        state.intraday_low_ratio_1d_9d = float(r19_valid.min())
            if 'vvix' in df_1d.columns:
                df_1d['vvix_vix_ratio'] = np.where((df_1d['vvix'] > 0) & (df_1d['vix'] > 0), df_1d['vvix'] / df_1d['vix'], np.nan)
                vv_valid = df_1d['vvix'].dropna()
                if not vv_valid.empty:
                    state.intraday_high_vvix = float(vv_valid.max())
                    state.intraday_low_vvix = float(vv_valid.min())
            state.df_ts_1d = df_1d.copy()
            state.intraday_open_ratio = float(state.df_ts_1d['ratio'].iloc[0])
            state.intraday_high_ratio = float(state.df_ts_1d['ratio'].max())
            state.intraday_low_ratio = float(state.df_ts_1d['ratio'].min())
        else:
            state.df_ts_1d = pd.DataFrame(columns=['vix', 'vix3m', 'ratio'])

        df_sv_1d = pd.concat([df_s1, df_v1], axis=1).dropna()
        if not df_sv_1d.empty:
            # Anchor reference close strictly to prior session close
            if not state.df_spotvol.empty and active_sess_date and str(state.df_spotvol.index[-1])[:10] == active_sess_date:
                ref_spx = state.prior_spx_close if state.prior_spx_close > 0 else state.latest_spx_close
                ref_vix = state.prior_vix_close if state.prior_vix_close > 0 else state.latest_vix_close
            else:
                ref_spx = state.latest_spx_close if state.latest_spx_close > 0 else float(df_sv_1d['spx'].iloc[0])
                ref_vix = state.latest_vix_close if state.latest_vix_close > 0 else float(df_sv_1d['vix'].iloc[0])

            # Harmonize 16:00 bar with official settlement if session completed
            if active_sess_date and rth_finished_today and active_sess_date in spx_map and active_sess_date in vix_map:
                off_spx = float(spx_map[active_sess_date])
                off_vix = float(vix_map[active_sess_date])
                last_ts = str(df_sv_1d.index[-1])
                if last_ts >= f"{active_sess_date} 16:00":
                    df_sv_1d.loc[df_sv_1d.index[-1], 'spx'] = off_spx
                    df_sv_1d.loc[df_sv_1d.index[-1], 'vix'] = off_vix
                elif last_ts >= f"{active_sess_date} 15:55":
                    settle_key = f"{active_sess_date} 16:00" if (not df_sv_1d.empty and isinstance(df_sv_1d.index[-1], str)) else pd.to_datetime(f"{active_sess_date} 16:00:00")
                    df_sv_1d.loc[settle_key] = {
                        'spx': off_spx,
                        'vix': off_vix,
                        'spx_pct': 0.0,
                        'vix_pt': 0.0,
                        'spx_ret': 0.0,
                        'vix_ret': 0.0,
                        'rolling_corr': -0.75
                    }
                    df_sv_1d.sort_index(inplace=True)

            df_sv_1d['spx_pct'] = (df_sv_1d['spx'] - ref_spx) / ref_spx * 100.0
            df_sv_1d['vix_pt'] = df_sv_1d['vix'] - ref_vix
            # Always compute on log returns: Δ ln(S_t) vs Δ ln(VIX_t) to prevent spurious non-stationarity
            df_sv_1d['spx_ret'] = np.log(df_sv_1d['spx'] / df_sv_1d['spx'].shift(1))
            df_sv_1d['vix_ret'] = np.log(df_sv_1d['vix'] / df_sv_1d['vix'].shift(1))
            df_sv_1d['rolling_corr'] = df_sv_1d['spx_ret'].rolling(30, min_periods=10).corr(df_sv_1d['vix_ret']).fillna(-0.75)
            state.df_spx_vix_1d = df_sv_1d.copy()
            state.current_rolling_corr = float(df_sv_1d['rolling_corr'].iloc[-1])
        else:
            state.df_spx_vix_1d = pd.DataFrame()

        df_n1 = safe_to_series(b1_ndx, 'ndx')
        df_vx1 = safe_to_series(b1_vxn, 'vxn')
        df_nv_1d = pd.concat([df_n1, df_vx1], axis=1).dropna()
        if not df_nv_1d.empty:
            if not state.df_spotvol_ndx.empty and active_sess_date and str(state.df_spotvol_ndx.index[-1])[:10] == active_sess_date:
                ref_ndx = state.prior_ndx_close if state.prior_ndx_close > 0 else state.latest_ndx_close
                ref_vxn = state.prior_vxn_close if state.prior_vxn_close > 0 else state.latest_vxn_close
            else:
                ref_ndx = state.latest_ndx_close if state.latest_ndx_close > 0 else float(df_nv_1d['ndx'].iloc[0])
                ref_vxn = state.latest_vxn_close if state.latest_vxn_close > 0 else float(df_nv_1d['vxn'].iloc[0])
            df_nv_1d['ndx_pct'] = (df_nv_1d['ndx'] - ref_ndx) / ref_ndx * 100.0
            df_nv_1d['vxn_pt'] = df_nv_1d['vxn'] - ref_vxn
            # Always compute on log returns: Δ ln(NDX_t) vs Δ ln(VXN_t)
            df_nv_1d['ndx_ret'] = np.log(df_nv_1d['ndx'] / df_nv_1d['ndx'].shift(1))
            df_nv_1d['vxn_ret'] = np.log(df_nv_1d['vxn'] / df_nv_1d['vxn'].shift(1))
            df_nv_1d['rolling_corr'] = df_nv_1d['ndx_ret'].rolling(30, min_periods=10).corr(df_nv_1d['vxn_ret']).fillna(-0.75)
            state.df_ndx_vxn_1d = df_nv_1d.copy()
            state.current_rolling_corr_ndx = float(df_nv_1d['rolling_corr'].iloc[-1])
        else:
            state.df_ndx_vxn_1d = pd.DataFrame()

        df_tech_1d = pd.concat([df_vx1, df_v1], axis=1).dropna()
        if not df_tech_1d.empty:
            df_tech_1d['spread'] = df_tech_1d['vxn'] - df_tech_1d['vix']
            df_tech_1d['ratio'] = df_tech_1d['vxn'] / df_tech_1d['vix']
            state.df_tech_vol_1d = df_tech_1d.copy()
            state.tech_spread_low = float(df_tech_1d['spread'].min())
            state.tech_spread_high = float(df_tech_1d['spread'].max())
            state.tech_spread_open = float(df_tech_1d['spread'].iloc[0])
            state.tech_ratio_low = float(df_tech_1d['ratio'].min())
            state.tech_ratio_high = float(df_tech_1d['ratio'].max())
        else:
            state.df_tech_vol_1d = pd.DataFrame()

        # 4. Process 10D Bars & sliced 5D Bars (5-min)
        s_vix3m_10d = safe_to_series(b10_vix3m, 'vix3m')
        s_vix9d_10d = safe_to_series(b10_vix9d, 'vix9d')
        s_vix1d_10d = safe_to_series(b10_vix1d, 'vix1d')
        s_vvix_10d = safe_to_series(b10_vvix, 'vvix')
        s_ndx_10d = safe_to_series(b10_ndx, 'ndx')
        s_vxn_10d = safe_to_series(b10_vxn, 'vxn')

        # Fallback prior-session VIX9D/VIX1D/VVIX close if daily cache has not yet hydrated those columns
        if state.latest_vix9d_close <= 0 and not s_vix9d_10d.empty:
            v9_prior = s_vix9d_10d[[str(d)[:10] < (active_sess_date or today_et) for d in s_vix9d_10d.index]]
            if not v9_prior.empty:
                state.latest_vix9d_close = float(v9_prior.iloc[-1])
        if state.latest_vix1d_close <= 0 and not s_vix1d_10d.empty:
            v1_prior = s_vix1d_10d[[str(d)[:10] < (active_sess_date or today_et) for d in s_vix1d_10d.index]]
            if not v1_prior.empty:
                state.latest_vix1d_close = float(v1_prior.iloc[-1])
        if state.latest_vvix_close <= 0 and not s_vvix_10d.empty:
            vv_prior = s_vvix_10d[[str(d)[:10] < (active_sess_date or today_et) for d in s_vvix_10d.index]]
            if not vv_prior.empty:
                state.latest_vvix_close = float(vv_prior.iloc[-1])

        (state.df_ts_10d, state.df_spx_vix_10d, state.df_ndx_vxn_10d,
         state.df_tech_vol_10d, state.corr_10d, state.corr_10d_ndx) = build_horizon_pack(
            s_spx_10d, s_vix_10d, s_vix3m_10d, s_ndx_10d, s_vxn_10d, roll_win=78, min_p=20,
            v9_bars=s_vix9d_10d, vv_bars=s_vvix_10d, v1_bars=s_vix1d_10d
        )
        (state.df_ts_5d, state.df_spx_vix_5d, state.df_ndx_vxn_5d,
         state.df_tech_vol_5d, state.corr_5d, state.corr_5d_ndx) = build_horizon_pack(
            _slice_last_n_dates(s_spx_10d, 5), s_vix_10d,
            _slice_last_n_dates(s_vix3m_10d, 5), _slice_last_n_dates(s_ndx_10d, 5),
            _slice_last_n_dates(s_vxn_10d, 5), roll_win=78, min_p=20,
            v9_bars=_slice_last_n_dates(s_vix9d_10d, 5), vv_bars=_slice_last_n_dates(s_vvix_10d, 5),
            v1_bars=_slice_last_n_dates(s_vix1d_10d, 5)
        )

        # 5. Process & Harmonize 1M 5-min Horizon with fresh 10D bars so current session is always visible on 1M
        def _merge_intraday_series(s_old: pd.Series, s_new: pd.Series) -> pd.Series:
            if s_new is None or s_new.empty:
                return s_old
            if s_old is None or s_old.empty:
                return s_new
            cutoff = s_new.index[0]
            c = pd.concat([s_old[s_old.index < cutoff], s_new])
            return c[~c.index.duplicated(keep='last')].sort_index()

        s_spx_1m_base = series_from_df(cached_dfs_1m.get('spx'), 'spx', filter_rth=True) if isinstance(cached_dfs_1m, dict) else pd.Series(dtype=float, name='spx')
        s_vix_1m_base = series_from_df(cached_dfs_1m.get('vix'), 'vix', filter_rth=True) if isinstance(cached_dfs_1m, dict) else pd.Series(dtype=float, name='vix')
        s_vix3m_1m_base = series_from_df(cached_dfs_1m.get('vix3m'), 'vix3m', filter_rth=True) if isinstance(cached_dfs_1m, dict) else pd.Series(dtype=float, name='vix3m')
        s_vix9d_1m_base = series_from_df(cached_dfs_1m.get('vix9d'), 'vix9d', filter_rth=True) if isinstance(cached_dfs_1m, dict) else pd.Series(dtype=float, name='vix9d')
        s_vix1d_1m_base = series_from_df(cached_dfs_1m.get('vix1d'), 'vix1d', filter_rth=True) if isinstance(cached_dfs_1m, dict) else pd.Series(dtype=float, name='vix1d')
        s_vvix_1m_base = series_from_df(cached_dfs_1m.get('vvix'), 'vvix', filter_rth=True) if isinstance(cached_dfs_1m, dict) else pd.Series(dtype=float, name='vvix')
        s_ndx_1m_base = series_from_df(cached_dfs_1m.get('ndx'), 'ndx', filter_rth=True) if isinstance(cached_dfs_1m, dict) else pd.Series(dtype=float, name='ndx')
        s_vxn_1m_base = series_from_df(cached_dfs_1m.get('vxn'), 'vxn', filter_rth=True) if isinstance(cached_dfs_1m, dict) else pd.Series(dtype=float, name='vxn')

        s_spx_1m = _merge_intraday_series(s_spx_1m_base, s_spx_10d)
        s_vix_1m = _merge_intraday_series(s_vix_1m_base, s_vix_10d)
        s_vix3m_1m = _merge_intraday_series(s_vix3m_1m_base, s_vix3m_10d)
        s_vix9d_1m = _merge_intraday_series(s_vix9d_1m_base, s_vix9d_10d)
        s_vix1d_1m = _merge_intraday_series(s_vix1d_1m_base, s_vix1d_10d)
        s_vvix_1m = _merge_intraday_series(s_vvix_1m_base, s_vvix_10d)
        s_ndx_1m = _merge_intraday_series(s_ndx_1m_base, s_ndx_10d)
        s_vxn_1m = _merge_intraday_series(s_vxn_1m_base, s_vxn_10d)

        if not s_spx_1m.empty and not s_vix_1m.empty:
            (state.df_ts_1m, state.df_spx_vix_1m, state.df_ndx_vxn_1m,
             state.df_tech_vol_1m, state.corr_1m, state.corr_1m_ndx) = build_horizon_pack(
                s_spx_1m, s_vix_1m, s_vix3m_1m, s_ndx_1m, s_vxn_1m, roll_win=78, min_p=20,
                v9_bars=s_vix9d_1m, vv_bars=s_vvix_1m, v1_bars=s_vix1d_1m
            )

        # Merge fresh 10D 5m bars into cached_dfs_1m DataFrame cache and persist to disk
        if isinstance(cached_dfs_1m, dict):
            for k, b_bars, col in [('spx', b10_spx, 'spx'), ('vix', b10_vix_gth, 'vix'),
                                   ('vix3m', b10_vix3m, 'vix3m'), ('vix9d', b10_vix9d, 'vix9d'),
                                   ('vix1d', b10_vix1d, 'vix1d'), ('vvix', b10_vvix, 'vvix'),
                                   ('ndx', b10_ndx, 'ndx'), ('vxn', b10_vxn, 'vxn')]:
                df_new = bars_to_df(b_bars, col)
                if not df_new.empty:
                    df_old = cached_dfs_1m.get(k)
                    if df_old is not None and not df_old.empty:
                        cutoff_dt = df_new['date_et'].iloc[0]
                        trimmed_old = df_old[df_old['date_et'] < cutoff_dt]
                        cached_dfs_1m[k] = pd.concat([trimmed_old, df_new], ignore_index=True).drop_duplicates(subset=['date_et']).sort_values('date_et').reset_index(drop=True)
                    else:
                        cached_dfs_1m[k] = df_new
            try:
                c_date_to_save = (cache_data.get('cache_date', '2000-01-01') if (need_background_hydration and cache_data) else today_et)
                save_history_cache(cached_dfs or {}, daily_ref_df, c_date_to_save, dfs_1m=cached_dfs_1m, df_daily_ohlc=state.df_daily_ohlc)
            except Exception as e:
                print(f"[Cache Update Warning] {e}")

        state.hist_version += 1
        print(f"[IBKR] Baseline & multi-timeframe datasets successfully loaded (Version {state.hist_version}):")
        print(f"       1D={len(state.df_ts_1d)} bars, 5D={len(state.df_ts_5d)} bars, 10D={len(state.df_ts_10d)} bars, 1M={len(state.df_ts_1m)} bars (5m), "
              f"3M={len(state.df_ts_3m)} bars (30m), 6M={len(state.df_ts_6m)} bars (30m), YTD={len(state.df_ts_ytd)} bars, "
              f"1Y={len(state.df_ts_1y)} bars, MAX={len(state.df_ts_max)} bars.")
        if state.es_contract:
            basis_str = f"{state.es_spx_basis:+.2f} ({state.es_basis_source} {state.es_basis_date})" if state.es_spx_basis is not None else "N/A"
            print(f"[GTH] ES={state.es_contract.localSymbol}, Basis={basis_str}, "
                  f"1D_GTH={len(state.df_spx_vix_1d_gth)} bars (session={state.gth_session_date}), "
                  f"5D_GTH={len(state.df_spx_vix_5d_gth)} bars, 10D_GTH={len(state.df_spx_vix_10d_gth)} bars.")

    except Exception as ex:
        import traceback
        traceback.print_exc()
        print(f"[IBKR Error] Historical data refresh failed: {ex}")
    finally:
        state.is_refreshing_history = False


async def refresh_gth_intraday():
    """
    Lightweight GTH-only refresh (only 2 IBKR queries: VIX + ES 2D 1-min bars)
    for pre-market hours (03:15-09:15 ET) so we stay well within IBKR pacing limits
    without re-polling closed RTH indices every 60 seconds.
    """
    if state.is_refreshing_history or not state.is_connected or not state.ib or not state.ib.isConnected():
        return
    if not state.daily_basis_map or state.cached_spx_2d_series.empty:
        await refresh_historical_data()
        return

    state.is_refreshing_history = True
    try:
        has_es = (state.es_contract is not None)
        b2_vix_gth, b2_es = await asyncio.gather(
            state.ib.reqHistoricalDataAsync(state.vix_contract, '', '2 D', '1 min', 'TRADES', False, 1),
            state.ib.reqHistoricalDataAsync(state.es_contract, '', '2 D', '1 min', 'TRADES', False, 1) if has_es else _empty_bars(),
        )
        s_vix_2d_gth = safe_to_series(b2_vix_gth, 'vix')
        s_es_2d = safe_to_series(b2_es, 'es')

        prev_len = len(state.df_spx_vix_1d_gth) if isinstance(state.df_spx_vix_1d_gth, pd.DataFrame) else 0
        prev_last = str(state.df_spx_vix_1d_gth.index[-1]) if prev_len > 0 else ""
        prev_5d_len = len(state.df_spx_vix_5d_gth) if isinstance(state.df_spx_vix_5d_gth, pd.DataFrame) else 0
        prev_5d_last = str(state.df_spx_vix_5d_gth.index[-1]) if prev_5d_len > 0 else ""

        gth_1d_pack = build_gth_stitched_df(
            state.cached_spx_2d_series,
            s_vix_2d_gth,
            s_es_2d,
            state.daily_basis_map,
            sorted(state.daily_basis_map.keys()),
            state.daily_spx_close_map,
            state.daily_vix_close_map,
            is_1d=True,
            roll_win=30,
            min_p=10,
        )
        new_df = gth_1d_pack["df"]
        if not new_df.empty:
            state.df_spx_vix_1d_gth = new_df
            state.gth_session_date = gth_1d_pack["session_date"]
            state.gth_ref_spx = gth_1d_pack["ref_spx"]
            state.gth_ref_vix = gth_1d_pack["ref_vix"]
            state.current_rolling_corr_gth = gth_1d_pack["rolling_corr"]
            state.df_spx_vix_5d_gth, state.corr_5d_gth = merge_1d_gth_into_5m_df(
                state.df_spx_vix_5d_gth, new_df, max_dates=5, roll_win=78, min_p=20
            )
            state.df_spx_vix_10d_gth, state.corr_10d_gth = merge_1d_gth_into_5m_df(
                state.df_spx_vix_10d_gth, new_df, max_dates=10, roll_win=78, min_p=20
            )
            state.last_gth_bar_refresh_ts = time.time()
            new_last = str(new_df.index[-1])
            new_5d_len = len(state.df_spx_vix_5d_gth) if isinstance(state.df_spx_vix_5d_gth, pd.DataFrame) else 0
            new_5d_last = str(state.df_spx_vix_5d_gth.index[-1]) if new_5d_len > 0 else ""
            if len(new_df) != prev_len or new_last != prev_last or new_5d_len != prev_5d_len or new_5d_last != prev_5d_last:
                state.hist_version += 1
    except Exception as ex:
        print(f"[GTH Sync Warning] Lightweight GTH refresh failed: {ex}")
    finally:
        state.is_refreshing_history = False


# 4M OTM Risk Reversal Evaluation (Merridew Skew: 10% OTM Call vs 15% OTM Put ~120 DTE)
def _calc_4m_rr(c_contract, p_contract, c_ticker, p_ticker, cached_data, spot=None, ref_spot=None, ref_time=None, ref_mode=None):
    if not c_contract or not p_contract:
        if cached_data:
            if ref_spot is not None:
                cached_data["ref_spot"] = round(ref_spot, 2)
            if ref_time is not None:
                cached_data["ref_time"] = ref_time
            if ref_mode is not None:
                cached_data["ref_mode"] = ref_mode
        return cached_data

    c_mid = None
    p_mid = None
    c_iv = None
    p_iv = None
    c_delta = None
    p_delta = None

    if c_ticker:
        c_mid = c_ticker.marketPrice()
        if c_mid is None or math.isnan(c_mid) or c_mid <= 0:
            if c_ticker.bid and c_ticker.ask and not math.isnan(c_ticker.bid) and not math.isnan(c_ticker.ask) and c_ticker.bid > 0:
                c_mid = (c_ticker.bid + c_ticker.ask) / 2.0
            elif c_ticker.close and not math.isnan(c_ticker.close) and c_ticker.close > 0:
                c_mid = c_ticker.close
            else:
                c_mid = None
        if c_ticker.modelGreeks:
            mg = c_ticker.modelGreeks
            if mg.impliedVol and not math.isnan(mg.impliedVol) and mg.impliedVol > 0:
                c_iv = mg.impliedVol * 100.0
            if mg.delta and not math.isnan(mg.delta):
                c_delta = mg.delta

    if p_ticker:
        p_mid = p_ticker.marketPrice()
        if p_mid is None or math.isnan(p_mid) or p_mid <= 0:
            if p_ticker.bid and p_ticker.ask and not math.isnan(p_ticker.bid) and not math.isnan(p_ticker.ask) and p_ticker.bid > 0:
                p_mid = (p_ticker.bid + p_ticker.ask) / 2.0
            elif p_ticker.close and not math.isnan(p_ticker.close) and p_ticker.close > 0:
                p_mid = p_ticker.close
            else:
                p_mid = None
        if p_ticker.modelGreeks:
            mg = p_ticker.modelGreeks
            if mg.impliedVol and not math.isnan(mg.impliedVol) and mg.impliedVol > 0:
                p_iv = mg.impliedVol * 100.0
            if mg.delta and not math.isnan(mg.delta):
                p_delta = mg.delta

    # Fallback to cache if missing
    if (c_mid is None or p_mid is None) and cached_data:
        c_mid = c_mid or cached_data.get('call_mid')
        p_mid = p_mid or cached_data.get('put_mid')
        c_iv = c_iv or cached_data.get('call_iv')
        p_iv = p_iv or cached_data.get('put_iv')
        c_delta = c_delta or cached_data.get('call_delta')
        p_delta = p_delta or cached_data.get('put_delta')

    if c_mid is not None and p_mid is not None and not math.isnan(c_mid) and not math.isnan(p_mid):
        combo_mid = c_mid - p_mid
        net_credit = p_mid - c_mid  # positive when Put > Call (Credit collected)
        iv_skew = (p_iv - c_iv) if (p_iv is not None and c_iv is not None) else None
        skew_ratio = (p_iv / c_iv) if (p_iv is not None and c_iv is not None and c_iv > 0) else None
        credit_pct = (net_credit / spot * 100.0) if (spot and spot > 0) else None

        p_strike = getattr(p_contract, 'strike', None)
        c_strike = getattr(c_contract, 'strike', None)
        put_buffer_pct = ((spot - p_strike) / spot * 100.0) if (spot and spot > 0 and p_strike) else None

        # Skew-based statistical regime evaluation (similar to 25Δ Skew stats across ~120 DTE)
        # 4M Wing Skew (+10% Call vs -15% Put):
        # Median ~6.0-6.5 pts | Elevated >= 8.5 pts (or ratio >= 1.45x) | Extreme >= 12.0 pts (or ratio >= 1.65x) | Complacent < 4.5 pts
        if iv_skew is not None:
            if iv_skew >= 12.0 or (skew_ratio is not None and skew_ratio >= 1.65):
                regime = "EXTREME"
                badge = "EXTREME SKEW"
            elif iv_skew >= 8.5 or (skew_ratio is not None and skew_ratio >= 1.45):
                regime = "ELEVATED"
                badge = "ELEVATED SKEW"
            elif iv_skew < 4.5 or (skew_ratio is not None and skew_ratio < 1.30):
                regime = "COMPLACENT"
                badge = "COMPLACENT"
            else:
                regime = "NORMAL"
                badge = "NORMAL SKEW"
        else:
            regime = "NORMAL"
            badge = "NORMAL"

        # DTE
        dte = None
        exp_str = getattr(c_contract, 'lastTradeDateOrContractMonth', '')
        if exp_str:
            try:
                exp_date = datetime.strptime(exp_str, '%Y%m%d').date()
                dte = (exp_date - datetime.now().date()).days
            except Exception:
                pass

        return {
            "net_credit": round(net_credit, 2),
            "combo_mid": round(combo_mid, 2),
            "call_strike": c_strike,
            "put_strike": p_strike,
            "dte": dte,
            "expiration": exp_str,
            "call_mid": round(c_mid, 2),
            "put_mid": round(p_mid, 2),
            "call_iv": round(c_iv, 2) if c_iv is not None else None,
            "put_iv": round(p_iv, 2) if p_iv is not None else None,
            "call_delta": round(c_delta, 3) if c_delta is not None else None,
            "put_delta": round(p_delta, 3) if p_delta is not None else None,
            "iv_skew": round(iv_skew, 2) if iv_skew is not None else None,
            "skew_ratio": round(skew_ratio, 2) if skew_ratio is not None else None,
            "credit_pct": round(credit_pct, 3) if credit_pct is not None else None,
            "put_buffer_pct": round(put_buffer_pct, 1) if put_buffer_pct is not None else None,
            "regime": regime,
            "badge": badge,
            "ref_spot": round(ref_spot, 2) if ref_spot is not None else None,
            "ref_time": ref_time,
            "ref_mode": ref_mode or "session_close"
        }
    if cached_data:
        if ref_spot is not None:
            cached_data["ref_spot"] = round(ref_spot, 2)
        if ref_time is not None:
            cached_data["ref_time"] = ref_time
        if ref_mode is not None:
            cached_data["ref_mode"] = ref_mode
        return cached_data
    return cached_data


async def recalibrate_4m_risk_reversal(asset: str = "SPX", mode: str = "spot") -> Dict[str, Any]:
    """
    On-demand recalibration of SPX 4M Wing Risk Reversal (~120 DTE, +10% Call vs -15% Put).
    NDX skew is disabled.
    """
    if asset.upper() != "SPX":
        return {"status": "disabled", "asset": asset.upper(), "message": "NDX skew measures are disabled"}

    now_et = datetime.now(ET_TZ)
    ref_time = now_et.strftime('%H:%M ET')
    win = classify_market_window(now_et)
    is_rth = win["is_rth_window"]

    if mode == "session_close":
        ref_spot = state.latest_spx_close if (state.latest_spx_close and state.latest_spx_close > 0) else 7340.0
        ref_mode = "session_close"
    else:
        ref_mode = "live_spot"
        spx_curr, spx_src = get_current_price(state.spx_ticker, state.latest_spx_close)
        if is_rth and spx_curr and spx_curr > 0:
            ref_spot = spx_curr
        else:
            es_curr, _ = get_current_price(state.es_ticker, state.eod_es_close or state.latest_es_close)
            active_basis = state.eod_es_spx_basis if state.eod_es_spx_basis is not None else state.es_spx_basis
            if es_curr and es_curr > 0 and active_basis is not None:
                ref_spot = round(es_curr - active_basis, 2)
            elif spx_curr and spx_curr > 0:
                ref_spot = spx_curr
            else:
                ref_spot = state.latest_spx_close if (state.latest_spx_close and state.latest_spx_close > 0) else 7340.0

    call_strike = round((ref_spot * 1.10) / 25.0) * 25.0
    put_strike = round((ref_spot * 0.85) / 25.0) * 25.0

    target_exp = state.spx_4m_locked_strikes[0] if state.spx_4m_locked_strikes else None
    if not target_exp and state.spx_4m_rr_call_contract:
        target_exp = getattr(state.spx_4m_rr_call_contract, 'lastTradeDateOrContractMonth', None)
    if not target_exp:
        target_exp = (datetime.now().date() + timedelta(days=120)).strftime('%Y%m%d')

    if state.ib and state.ib.isConnected():
        if state.spx_4m_rr_call_contract:
            try: state.ib.cancelMktData(state.spx_4m_rr_call_contract)
            except Exception: pass
        if state.spx_4m_rr_put_contract:
            try: state.ib.cancelMktData(state.spx_4m_rr_put_contract)
            except Exception: pass

        try:
            c_opt = Option('SPX', target_exp, call_strike, 'C', 'SMART', tradingClass='SPX')
            p_opt = Option('SPX', target_exp, put_strike, 'P', 'SMART', tradingClass='SPX')
            q = await state.ib.qualifyContractsAsync(c_opt, p_opt)
            if len(q) == 2:
                state.spx_4m_rr_call_contract = q[0]
                state.spx_4m_rr_put_contract = q[1]
                state.spx_4m_rr_call_ticker = state.ib.reqMktData(state.spx_4m_rr_call_contract, '106', False, False)
                state.spx_4m_rr_put_ticker = state.ib.reqMktData(state.spx_4m_rr_put_contract, '106', False, False)
        except Exception as e:
            print(f" [4M Skew] Recalibration subscription error: {e}")

    state.spx_4m_locked_strikes = (target_exp, call_strike, put_strike)
    state.spx_4m_ref_spot = ref_spot
    state.spx_4m_ref_time = ref_time
    state.spx_4m_ref_mode = ref_mode

    state.spx_4m_rr_data = _calc_4m_rr(
        state.spx_4m_rr_call_contract, state.spx_4m_rr_put_contract,
        state.spx_4m_rr_call_ticker, state.spx_4m_rr_put_ticker,
        state.spx_4m_rr_data, spot=ref_spot,
        ref_spot=ref_spot, ref_time=ref_time, ref_mode=ref_mode
    )
    if state.spx_4m_rr_data:
        state.spx_4m_rr_data["call_strike"] = call_strike
        state.spx_4m_rr_data["put_strike"] = put_strike
        state.spx_4m_rr_data["ref_spot"] = round(ref_spot, 2)
        state.spx_4m_rr_data["ref_time"] = ref_time
        state.spx_4m_rr_data["ref_mode"] = ref_mode

    print(f" [4M Skew] SPX 4M Skew Recalibrated ({mode}): Ref={ref_spot:.2f} [{ref_mode}], C{call_strike} / P{put_strike}")
    return {
        "status": "ok",
        "asset": "SPX",
        "mode": ref_mode,
        "ref_spot": ref_spot,
        "ref_time": ref_time,
        "target_exp": target_exp,
        "call_strike": call_strike,
        "put_strike": put_strike
    }


async def recalibrate_25d_risk_reversal(asset: str = "SPX", mode: str = "spot") -> Dict[str, Any]:
    """
    On-demand recalibration of SPX Constant-30D 25Δ Smile (Near + Far 3-leg Put/ATM/Call).
    NDX skew is disabled.
    """
    if asset.upper() != "SPX":
        return {"status": "disabled", "asset": asset.upper(), "message": "NDX skew measures are disabled"}

    now_et = datetime.now(ET_TZ)
    ref_time = now_et.strftime('%H:%M ET')
    today = now_et.date()
    win = classify_market_window(now_et)
    is_rth = win["is_rth_window"]

    if mode == "session_close":
        ref_spot = state.latest_spx_close if (state.latest_spx_close and state.latest_spx_close > 0) else 7180.0
        vol_30_ref = state.latest_vix_close if (state.latest_vix_close and state.latest_vix_close > 0) else 20.0
        vol_9_ref = state.latest_vix9d_close if (state.latest_vix9d_close and state.latest_vix9d_close > 0) else vol_30_ref
        vol_1_ref = state.latest_vix1d_close if (state.latest_vix1d_close and state.latest_vix1d_close > 0) else vol_9_ref
        vol_90_ref = state.latest_vix3m_close if (state.latest_vix3m_close and state.latest_vix3m_close > 0) else vol_30_ref
        ref_mode = "session_close"
    else:
        ref_mode = "live_spot"
        spx_curr, _ = get_current_price(state.spx_ticker, state.latest_spx_close)
        if is_rth and spx_curr and spx_curr > 0:
            ref_spot = spx_curr
        else:
            es_curr, _ = get_current_price(state.es_ticker, state.eod_es_close or state.latest_es_close)
            active_basis = state.eod_es_spx_basis if state.eod_es_spx_basis is not None else state.es_spx_basis
            if es_curr and es_curr > 0 and active_basis is not None:
                ref_spot = round(es_curr - active_basis, 2)
            elif spx_curr and spx_curr > 0:
                ref_spot = spx_curr
            else:
                ref_spot = state.latest_spx_close if (state.latest_spx_close and state.latest_spx_close > 0) else 7180.0

        vix_curr_p, _ = get_current_price(state.vix_ticker, state.latest_vix_close)
        if vix_curr_p and vix_curr_p > 0:
            vol_30_ref = vix_curr_p
        elif not state.df_spx_vix_1d_gth.empty and state.gth_session_date == now_et.strftime('%Y-%m-%d'):
            vol_30_ref = float(state.df_spx_vix_1d_gth['vix'].iloc[-1])
        else:
            vol_30_ref = state.latest_vix_close if (state.latest_vix_close and state.latest_vix_close > 0) else 20.0

        vix9d_p, _ = get_current_price(state.vix9d_ticker, state.latest_vix9d_close)
        vol_9_ref = vix9d_p if (vix9d_p and vix9d_p > 0) else (state.latest_vix9d_close if state.latest_vix9d_close > 0 else vol_30_ref)
        vix1d_p, _ = get_current_price(state.vix1d_ticker, state.latest_vix1d_close)
        vol_1_ref = vix1d_p if (vix1d_p and vix1d_p > 0) else (state.latest_vix1d_close if state.latest_vix1d_close > 0 else vol_9_ref)
        vix3m_p, _ = get_current_price(state.vix3m_ticker, state.latest_vix3m_close)
        vol_90_ref = vix3m_p if (vix3m_p and vix3m_p > 0) else (state.latest_vix3m_close if state.latest_vix3m_close > 0 else vol_30_ref)

    tenor_specs: List[Tuple[str, str, int, str]] = []
    default_dtes = {"d1": 1, "d9": 9, "near": 20, "far": 48, "d90": 90}
    for role in ("d1", "d9", "near", "far", "d90"):
        t_info = state.spx_rr_tenors.get(role)
        if t_info and t_info.get("exp"):
            exp_s = str(t_info["exp"])[:8]
            try:
                dte_v = max(1, (datetime.strptime(exp_s, "%Y%m%d").date() - today).days)
            except Exception:
                dte_v = int(t_info.get("dte") or default_dtes[role])
            tenor_specs.append((role, exp_s, dte_v, t_info.get("trading_class", state.spx_rr_trading_class)))

    if not tenor_specs and state.ib and state.ib.isConnected() and state.spx_contract and state.spx_contract.conId:
        chains = await state.ib.reqSecDefOptParamsAsync('SPX', '', 'IND', state.spx_contract.conId)
        spx_monthly = next((c for c in chains if c.exchange in ('SMART', 'CBOE') and c.tradingClass == 'SPX'), None)
        spxw_weekly = next((c for c in chains if c.exchange in ('SMART', 'CBOE') and c.tradingClass == 'SPXW'), None)
        spx_chain = spx_monthly or spxw_weekly or (chains[0] if chains else None)
        if spx_chain:
            state.spx_rr_chain_strikes = sorted({float(k) for k in (spx_chain.strikes or []) if k and float(k) > 0})
            state.spx_rr_spxw_strikes = sorted({float(k) for k in ((spxw_weekly.strikes if spxw_weekly else spx_chain.strikes) or []) if k and float(k) > 0})
            state.spx_rr_trading_class = spx_chain.tradingClass or 'SPX'

            d1_chain = spxw_weekly or spx_chain
            d1_sel = select_target_dte_expiration(d1_chain.expirations, today, target_dte=1, min_dte=1, max_dte=5)
            if d1_sel:
                tenor_specs.append(("d1", d1_sel[0], d1_sel[1], d1_chain.tradingClass or 'SPXW'))

            d9_chain = spxw_weekly or spx_chain
            d9_sel = select_target_dte_expiration(d9_chain.expirations, today, target_dte=9, min_dte=5, max_dte=15)
            if d9_sel:
                tenor_specs.append(("d9", d9_sel[0], d9_sel[1], d9_chain.tradingClass or 'SPXW'))

            sel_map = select_constant_30d_expirations(spx_chain.expirations, today)
            for role in ("near", "far"):
                if sel_map.get(role):
                    e_s, d_v = sel_map[role]
                    tenor_specs.append((role, e_s, d_v, state.spx_rr_trading_class))

            d90_chain = spx_monthly or spx_chain
            d90_sel = select_target_dte_expiration(d90_chain.expirations, today, target_dte=90, min_dte=65, max_dte=120)
            if d90_sel:
                tenor_specs.append(("d90", d90_sel[0], d90_sel[1], d90_chain.tradingClass or 'SPX'))

    if state.ib and state.ib.isConnected():
        cancelled_cids = set()
        for t_info in state.spx_rr_tenors.values():
            for ck in ("put_contract", "atm_contract", "call_contract", "put10_contract", "call10_contract"):
                c_obj = t_info.get(ck)
                cid = getattr(c_obj, 'conId', None) if c_obj else None
                if c_obj and cid not in cancelled_cids:
                    if cid:
                        cancelled_cids.add(cid)
                    try: state.ib.cancelMktData(c_obj)
                    except Exception: pass

    cached_ivs = dict(state.spx_rr_tenor_cache)
    meta_roles = []
    vol_by_role = {"d1": vol_1_ref, "d9": vol_9_ref, "near": vol_30_ref, "far": vol_30_ref, "d90": vol_90_ref}
    for role, exp_s, dte_v, tc_role in tenor_specs:
        r_strikes = state.spx_rr_spxw_strikes if (tc_role == 'SPXW' and state.spx_rr_spxw_strikes) else state.spx_rr_chain_strikes
        r_step = _spx_strike_step(exp_s, dte_v, tc_role, is_far_wing=False)
        r_step_10d = _spx_strike_step(exp_s, dte_v, tc_role, is_far_wing=True)
        c_t = cached_ivs.get(role) or {}
        r_vol = vol_by_role.get(role, vol_30_ref)
        t_yr_ovr = _compute_short_dte_t_yr(exp_s, dte_v, tc_role, now_et) if dte_v <= 5 else None
        put_k, atm_k, call_k = compute_25d_smile_strikes(
            ref_spot,
            r_vol,
            dte_v,
            available_strikes=r_strikes,
            step=r_step,
            put_vol_pct=c_t.get("put_iv"),
            call_vol_pct=c_t.get("call_iv"),
            t_yr_override=t_yr_ovr,
        )
        put10_k, call10_k = compute_10d_wing_strikes(
            ref_spot,
            r_vol,
            dte_v,
            put_k,
            call_k,
            available_strikes=r_strikes,
            step=r_step_10d,
            put25_vol_pct=c_t.get("put_iv"),
            call25_vol_pct=c_t.get("call_iv"),
            put10_vol_pct=c_t.get("put10_iv"),
            call10_vol_pct=c_t.get("call10_iv"),
            t_yr_override=t_yr_ovr,
        )
        meta_roles.append((role, exp_s, dte_v, tc_role, (put_k, atm_k, call_k, put10_k, call10_k)))

    new_tenors: Dict[str, Dict[str, Any]] = {}
    if meta_roles and state.ib and state.ib.isConnected():
        try:
            new_tenors, meta_roles = await _qualify_rr_tenor_roles(state.ib, meta_roles)
        except Exception as e:
            print(f" [30D Smile] Recalibration subscription error: {e}")

    if new_tenors:
        state.spx_rr_tenors = new_tenors
        asyncio.create_task(_refine_rr_tenors_from_live_greeks(state.ib))
    state.spx_rr_tenor_cache = {}
    state.spx_rr_ref_spot = ref_spot
    state.spx_rr_ref_time = ref_time
    state.spx_rr_ref_mode = ref_mode

    near_meta = next((m for m in meta_roles if m[0] == "near"), meta_roles[0] if meta_roles else None)
    near_strikes = near_meta[4] if near_meta else (None, None, None)
    near_exp = near_meta[1] if near_meta else None
    print(f" [30D Surface] SPX Recalibrated ({mode}): Ref={ref_spot:.2f} [{ref_mode}], VIX={vol_30_ref:.1f}, T1={near_exp} P{near_strikes[0]}/A{near_strikes[1]}/C{near_strikes[2]}")
    return {
        "status": "ok",
        "asset": "SPX",
        "mode": ref_mode,
        "ref_spot": ref_spot,
        "ref_time": ref_time,
        "target_exp": near_exp,
        "put_strike": near_strikes[0],
        "atm_strike": near_strikes[1],
        "call_strike": near_strikes[2],
    }


def _sanitize_json_floats(obj):
    if isinstance(obj, float):
        if math.isnan(obj) or math.isinf(obj):
            return None
        return obj
    if isinstance(obj, dict):
        return {k: _sanitize_json_floats(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_sanitize_json_floats(v) for v in obj]
    return obj


def compute_live_payload() -> Dict[str, Any]:
    """
    Compute full real-time snapshot of market prices, Overvix residuals,
    intraday term structure ratio stats, rolling correlation, master confluence signal,
    and ES-based Global Trading Hours (GTH) monitoring for SPX & VIX.
    """
    now_et = datetime.now(ET_TZ)
    today_et = now_et.strftime('%Y-%m-%d')
    is_weekday = (now_et.weekday() < 5)
    win = classify_market_window(now_et)
    is_rth_time = win["is_rth_window"]

    spx_curr, spx_src = get_current_price(state.spx_ticker, state.latest_spx_close)
    vix_curr, vix_src = get_current_price(state.vix_ticker, state.latest_vix_close)
    vix3m_curr, vix3m_src = get_current_price(state.vix3m_ticker, state.latest_vix3m_close)
    vix9d_curr, vix9d_src = get_current_price(state.vix9d_ticker, state.latest_vix9d_close)
    vix1d_curr, vix1d_src = get_current_price(state.vix1d_ticker, state.latest_vix1d_close)
    vvix_curr, vvix_src = get_current_price(state.vvix_ticker, state.latest_vvix_close)
    ndx_curr, ndx_src = get_current_price(state.ndx_ticker, state.latest_ndx_close)
    vxn_curr, vxn_src = get_current_price(state.vxn_ticker, state.latest_vxn_close)
    es_curr, es_src = get_current_price(state.es_ticker, state.eod_es_close or state.latest_es_close)

    # A live RTH trading session is active only during RTH hours AND when today's session has actually begun
    is_live_rth = is_rth_time and (
        ("LIVE" in spx_src or "LIVE" in ndx_src) or
        (state.active_session_date == today_et)
    )

    if is_live_rth:
        spx_curr, spx_src = resolve_live_price('spx', state.spx_ticker, state.latest_spx_close, state.df_spx_vix_1d, 'spx', today_et, True)
        vix_curr, vix_src = resolve_live_price('vix', state.vix_ticker, state.latest_vix_close, state.df_spx_vix_1d, 'vix', today_et, True)
        vix3m_curr, vix3m_src = resolve_live_price('vix3m', state.vix3m_ticker, state.latest_vix3m_close, state.df_ts_1d, 'vix3m', today_et, True)
        vix9d_curr, vix9d_src = resolve_live_price('vix9d', state.vix9d_ticker, state.latest_vix9d_close, state.df_ts_1d, 'vix9d', today_et, True)
        vix1d_curr, vix1d_src = resolve_live_price('vix1d', state.vix1d_ticker, state.latest_vix1d_close, state.df_ts_1d, 'vix1d', today_et, True)
        vvix_curr, vvix_src = resolve_live_price('vvix', state.vvix_ticker, state.latest_vvix_close, state.df_ts_1d, 'vvix', today_et, True)
        ndx_curr, ndx_src = resolve_live_price('ndx', state.ndx_ticker, state.latest_ndx_close, state.df_ndx_vxn_1d, 'ndx', today_et, True)
        vxn_curr, vxn_src = resolve_live_price('vxn', state.vxn_ticker, state.latest_vxn_close, state.df_ndx_vxn_1d, 'vxn', today_et, True)

    live_vix_val, live_vix_src = vix_curr, vix_src
    is_premarket_hour = is_weekday and (now_et.time() < dtime(9, 30))

    if is_live_rth:
        spx_base = state.latest_spx_close if state.latest_spx_close > 0 else spx_curr
        vix_base = state.latest_vix_close if state.latest_vix_close > 0 else vix_curr
        vix3m_base = state.latest_vix3m_close if state.latest_vix3m_close > 0 else vix3m_curr
        vix9d_base = state.latest_vix9d_close if state.latest_vix9d_close > 0 else vix9d_curr
        vix1d_base = state.latest_vix1d_close if state.latest_vix1d_close > 0 else vix1d_curr
        vvix_base = state.latest_vvix_close if state.latest_vvix_close > 0 else vvix_curr
        ndx_base = state.latest_ndx_close if state.latest_ndx_close > 0 else ndx_curr
        vxn_base = state.latest_vxn_close if state.latest_vxn_close > 0 else vxn_curr

        curr_x = ((spx_curr - spx_base) / spx_base) * 100.0 if spx_base > 0 else 0.0
        curr_y = vix_curr - vix_base
        vix3m_pt = vix3m_curr - vix3m_base
        vix9d_pt = (vix9d_curr - vix9d_base) if (vix9d_curr > 0 and vix9d_base > 0) else 0.0
        vix1d_pt = (vix1d_curr - vix1d_base) if (vix1d_curr > 0 and vix1d_base > 0) else 0.0
        vvix_pt = (vvix_curr - vvix_base) if (vvix_curr > 0 and vvix_base > 0) else 0.0

        curr_ndx_x = ((ndx_curr - ndx_base) / ndx_base) * 100.0 if ndx_base > 0 else 0.0
        curr_ndx_y = vxn_curr - vxn_base
        mode_tag = "LIVE TRADING (RTH)"
        session_status = "REGULAR_RTH"
    else:
        # Pre-Market, After-Hours, or Weekend/Closed:
        # Intraday RTH charts display the displayed session (state.active_session_date).
        # Pin current_point and RTH session levels to the official closing values of the displayed session
        # so the RTH beacon sits precisely at the tip of the trail.

        v9_s1d = state.df_ts_1d['vix9d'].dropna() if (not state.df_ts_1d.empty and 'vix9d' in state.df_ts_1d.columns) else pd.Series(dtype=float)
        v1_s1d = state.df_ts_1d['vix1d'].dropna() if (not state.df_ts_1d.empty and 'vix1d' in state.df_ts_1d.columns) else pd.Series(dtype=float)
        vv_s1d = state.df_ts_1d['vvix'].dropna() if (not state.df_ts_1d.empty and 'vvix' in state.df_ts_1d.columns) else pd.Series(dtype=float)
        spx_base = state.latest_spx_close if state.latest_spx_close > 0 else (float(state.df_spx_vix_1d['spx'].iloc[0]) if not state.df_spx_vix_1d.empty else spx_curr)
        vix_base = state.latest_vix_close if state.latest_vix_close > 0 else (float(state.df_spx_vix_1d['vix'].iloc[0]) if not state.df_spx_vix_1d.empty else vix_curr)
        vix3m_base = state.latest_vix3m_close if state.latest_vix3m_close > 0 else (float(state.df_ts_1d['vix3m'].iloc[0]) if not state.df_ts_1d.empty else vix3m_curr)
        vix9d_base = state.latest_vix9d_close if state.latest_vix9d_close > 0 else (float(v9_s1d.iloc[0]) if not v9_s1d.empty else vix9d_curr)
        vix1d_base = state.latest_vix1d_close if state.latest_vix1d_close > 0 else (float(v1_s1d.iloc[0]) if not v1_s1d.empty else vix1d_curr)
        vvix_base = state.latest_vvix_close if state.latest_vvix_close > 0 else (float(vv_s1d.iloc[0]) if not vv_s1d.empty else vvix_curr)
        ndx_base = state.latest_ndx_close if state.latest_ndx_close > 0 else (float(state.df_ndx_vxn_1d['ndx'].iloc[0]) if not state.df_ndx_vxn_1d.empty else ndx_curr)
        vxn_base = state.latest_vxn_close if state.latest_vxn_close > 0 else (float(state.df_ndx_vxn_1d['vxn'].iloc[0]) if not state.df_ndx_vxn_1d.empty else vxn_curr)

        if state.latest_spx_close > 0 and state.latest_vix_close > 0:
            spx_curr = state.latest_spx_close
            curr_x = state.last_sess_x
            vix_curr = state.latest_vix_close
            curr_y = state.last_sess_y
        elif not state.df_spx_vix_1d.empty:
            curr_x = float(state.df_spx_vix_1d['spx_pct'].iloc[-1])
            curr_y = float(state.df_spx_vix_1d['vix_pt'].iloc[-1])
            spx_curr = float(state.df_spx_vix_1d['spx'].iloc[-1])
            vix_curr = float(state.df_spx_vix_1d['vix'].iloc[-1])
        else:
            curr_x = ((spx_curr - spx_base) / spx_base * 100.0) if spx_base > 0 else state.last_sess_x
            curr_y = (vix_curr - vix_base) if vix_base > 0 else state.last_sess_y

        sess_daily_row = None
        if state.active_session_date and not state.df_daily.empty:
            daily_idx_str = [str(d)[:10] for d in state.df_daily.index]
            if state.active_session_date in daily_idx_str:
                sess_daily_row = state.df_daily.iloc[daily_idx_str.index(state.active_session_date)]

        def _daily_fallback(col_name: str) -> Optional[float]:
            if sess_daily_row is not None and col_name in sess_daily_row.index:
                val = sess_daily_row[col_name]
                if pd.notna(val) and float(val) > 0:
                    return float(val)
            return None

        if not state.df_ts_1d.empty:
            vix3m_curr = float(state.df_ts_1d['vix3m'].iloc[-1])
        else:
            v3m_fb = _daily_fallback('vix3m')
            if v3m_fb is not None:
                vix3m_curr = v3m_fb
        vix3m_pt = vix3m_curr - vix3m_base if vix3m_base > 0 else 0.0

        if not v9_s1d.empty:
            vix9d_curr = float(v9_s1d.iloc[-1])
        else:
            v9_fb = _daily_fallback('vix9d')
            if v9_fb is not None:
                vix9d_curr = v9_fb
        vix9d_pt = (vix9d_curr - vix9d_base) if (vix9d_curr > 0 and vix9d_base > 0) else 0.0

        if not v1_s1d.empty:
            vix1d_curr = float(v1_s1d.iloc[-1])
        else:
            v1_fb = _daily_fallback('vix1d')
            if v1_fb is not None:
                vix1d_curr = v1_fb
        vix1d_pt = (vix1d_curr - vix1d_base) if (vix1d_curr > 0 and vix1d_base > 0) else 0.0

        if not vv_s1d.empty:
            vvix_curr = float(vv_s1d.iloc[-1])
        else:
            vv_fb = _daily_fallback('vvix')
            if vv_fb is not None:
                vvix_curr = vv_fb
        vvix_pt = (vvix_curr - vvix_base) if (vvix_curr > 0 and vvix_base > 0) else 0.0

        if state.latest_ndx_close > 0 and state.latest_vxn_close > 0:
            ndx_curr = state.latest_ndx_close
            curr_ndx_x = state.last_sess_ndx_x
            vxn_curr = state.latest_vxn_close
            curr_ndx_y = state.last_sess_ndx_y
        elif not state.df_ndx_vxn_1d.empty:
            curr_ndx_x = float(state.df_ndx_vxn_1d['ndx_pct'].iloc[-1])
            curr_ndx_y = float(state.df_ndx_vxn_1d['vxn_pt'].iloc[-1])
            ndx_curr = float(state.df_ndx_vxn_1d['ndx'].iloc[-1])
            vxn_curr = float(state.df_ndx_vxn_1d['vxn'].iloc[-1])
        else:
            curr_ndx_x = ((ndx_curr - ndx_base) / ndx_base * 100.0) if ndx_base > 0 else state.last_sess_ndx_x
            curr_ndx_y = (vxn_curr - vxn_base) if vxn_base > 0 else state.last_sess_ndx_y

        if is_premarket_hour:
            mode_tag = f"PRE-MARKET (SESSION {state.active_session_date} CLOSE)"
            session_status = "PRE_MARKET"
        else:
            mode_tag = f"LATEST SESSION (CLOSED: {state.active_session_date})"
            session_status = "CLOSED"

    # SPX Overvix Calculations
    expected_vix_pt = state.intercept + state.slope * curr_x
    residual_pts = curr_y - expected_vix_pt
    is_overvixed = bool(residual_pts >= state.spx_threshold_pts)

    # NDX Over-VXN Calculations
    expected_vxn_pt = state.ndx_intercept + state.ndx_slope * curr_ndx_x
    residual_ndx_pts = curr_ndx_y - expected_vxn_pt
    is_overvxned = bool(residual_ndx_pts >= state.ndx_threshold_pts)

    # Term Structure Calculations (VIX / VIX3M)
    ratio = float(vix_curr / vix3m_curr) if vix3m_curr > 0 else 0.0
    is_inverted = bool(ratio >= 1.00)
    is_flattening = bool(0.90 <= ratio < 1.00)

    # Intraday Ratio High/Low tracking
    if ratio > 0:
        if state.intraday_high_ratio == 0 or ratio > state.intraday_high_ratio:
            state.intraday_high_ratio = ratio
        if state.intraday_low_ratio == 0 or ratio < state.intraday_low_ratio:
            state.intraday_low_ratio = ratio

    ratio_change_pts = ratio - state.prior_ratio_close if state.prior_ratio_close > 0 else 0.0
    ratio_change_pct = (ratio_change_pts / state.prior_ratio_close * 100.0) if state.prior_ratio_close > 0 else 0.0

    # VIX9D (9-Day Short-End Vol) & Front-End Kink (9D / 30D)
    ratio_9d_30d = float(vix9d_curr / vix_curr) if (vix9d_curr > 0 and vix_curr > 0) else None
    is_front_kink = bool(ratio_9d_30d is not None and ratio_9d_30d >= 1.00)
    if ratio_9d_30d is None:
        vix9d_regime = "UNAVAILABLE"
    elif ratio_9d_30d >= 1.00:
        vix9d_regime = "FRONT KINK"
    elif ratio_9d_30d >= 0.90:
        vix9d_regime = "ELEVATED"
    else:
        vix9d_regime = "CONTANGO"

    if ratio_9d_30d is not None and ratio_9d_30d > 0:
        if state.intraday_high_ratio_9d_30d == 0 or ratio_9d_30d > state.intraday_high_ratio_9d_30d:
            state.intraday_high_ratio_9d_30d = ratio_9d_30d
        if state.intraday_low_ratio_9d_30d == 0 or ratio_9d_30d < state.intraday_low_ratio_9d_30d:
            state.intraday_low_ratio_9d_30d = ratio_9d_30d

    # VIX1D (1-Day Ultra-Short Vol) & Front Ratios (1D / 9D, 1D / 30D)
    ratio_1d_9d = float(vix1d_curr / vix9d_curr) if (vix1d_curr > 0 and vix9d_curr > 0) else None
    ratio_1d_30d = float(vix1d_curr / vix_curr) if (vix1d_curr > 0 and vix_curr > 0) else None
    is_1d_spike = bool(
        (ratio_1d_9d is not None and ratio_1d_9d >= 1.15) or
        (ratio_1d_30d is not None and ratio_1d_30d >= 1.05)
    )
    if vix1d_curr <= 0:
        vix1d_regime = "UNAVAILABLE"
    elif is_1d_spike:
        vix1d_regime = "EVENT SPIKE"
    elif (ratio_1d_9d is not None and ratio_1d_9d >= 1.00) or (ratio_1d_30d is not None and ratio_1d_30d >= 0.95):
        vix1d_regime = "1D KINK"
    elif ratio_1d_9d is not None and ratio_1d_9d < 0.80:
        vix1d_regime = "CALM / STEEP"
    else:
        vix1d_regime = "NORMAL"

    if ratio_1d_9d is not None and ratio_1d_9d > 0:
        if state.intraday_high_ratio_1d_9d == 0 or ratio_1d_9d > state.intraday_high_ratio_1d_9d:
            state.intraday_high_ratio_1d_9d = ratio_1d_9d
        if state.intraday_low_ratio_1d_9d == 0 or ratio_1d_9d < state.intraday_low_ratio_1d_9d:
            state.intraday_low_ratio_1d_9d = ratio_1d_9d
    if ratio_1d_30d is not None and ratio_1d_30d > 0:
        if state.intraday_high_ratio_1d_30d == 0 or ratio_1d_30d > state.intraday_high_ratio_1d_30d:
            state.intraday_high_ratio_1d_30d = ratio_1d_30d
        if state.intraday_low_ratio_1d_30d == 0 or ratio_1d_30d < state.intraday_low_ratio_1d_30d:
            state.intraday_low_ratio_1d_30d = ratio_1d_30d

    # VVIX (Vol-of-Vol) Regimes
    vvix_vix_ratio = float(vvix_curr / vix_curr) if (vvix_curr > 0 and vix_curr > 0) else None
    if vvix_curr <= 0:
        vvix_regime = "UNAVAILABLE"
    elif vvix_curr >= 120.0:
        vvix_regime = "EXTREME"
    elif vvix_curr >= 105.0:
        vvix_regime = "ELEVATED"
    elif vvix_curr < 85.0:
        vvix_regime = "CALM"
    else:
        vvix_regime = "NORMAL"

    if vvix_curr > 0:
        if state.intraday_high_vvix == 0 or vvix_curr > state.intraday_high_vvix:
            state.intraday_high_vvix = vvix_curr
        if state.intraday_low_vvix == 0 or vvix_curr < state.intraday_low_vvix:
            state.intraday_low_vvix = vvix_curr

    # Tech Vol Spread & Ratio (VXN - VIX & VXN / VIX)
    tech_spread = vxn_curr - vix_curr
    tech_ratio = float(vxn_curr / vix_curr) if vix_curr > 0 else 1.0
    tech_spread_change = tech_spread - state.prior_tech_spread_close if state.prior_tech_spread_close != 0 else 0.0

    # Intraday SPX-VIX Correlation Evaluation (Non-linear Regime Indicator, not a hedge ratio)
    corr_val = state.current_rolling_corr
    if corr_val <= -0.50:
        corr_status = "NORMAL INVERSE"
        corr_desc = "Healthy inverse spot-vol correlation (typical -0.70 to -0.85 regime indicator)."
        corr_badge = "HEALTHY"
    elif corr_val < 0.0:
        corr_status = "REGIME SHIFT (STRESS)"
        corr_desc = "Spot-vol correlation broke above -0.50: signals vol-of-vol stress, call-buying frenzies, or dealer repositioning."
        corr_badge = "STRESS"
    else:
        corr_status = "POSITIVE DECOUPLING"
        corr_desc = "Spot-vol decoupling: SPX and VIX moving in tandem (extreme stress / frenzy)!"
        corr_badge = "DECOUPLED"

    # Intraday NDX-VXN Correlation Evaluation
    corr_ndx_val = state.current_rolling_corr_ndx
    if corr_ndx_val <= -0.50:
        ndx_corr_status = "NORMAL INVERSE"
        ndx_corr_badge = "HEALTHY"
    elif corr_ndx_val < 0.0:
        ndx_corr_status = "REGIME SHIFT (STRESS)"
        ndx_corr_badge = "STRESS"
    else:
        ndx_corr_status = "POSITIVE DECOUPLING"
        ndx_corr_badge = "DECOUPLED"

    # COR1M Evaluation
    cor1m_val = None
    if state.cor1m_contract:
        c_val, c_src = resolve_live_price('cor1m', state.cor1m_ticker, state.cor1m_val or 0.0, None, 'cor1m', today_et, is_live_rth)
        if c_val and c_val > 0:
            cor1m_val = c_val
            state.cor1m_val = c_val
    if cor1m_val is None and state.cor1m_ticker:
        c_val, c_src = get_current_price(state.cor1m_ticker, fallback_price=0.0)
        if c_val and c_val > 0:
            cor1m_val = c_val
            state.cor1m_val = c_val
    if cor1m_val is None and state.cor1m_val is not None:
        cor1m_val = state.cor1m_val

    cor1m_is_coiled = bool(cor1m_val is not None and 0 < cor1m_val < 8.0)
    if cor1m_val is not None:
        if cor1m_val < 8.0:
            cor1m_regime = "COILED (< 8)"
            cor1m_badge = "COILED"
        elif cor1m_val < 15.0:
            cor1m_regime = "LOW CORR"
            cor1m_badge = "LOW"
        elif cor1m_val > 45.0:
            cor1m_regime = "MACRO SYNC"
            cor1m_badge = "SYNC"
        else:
            cor1m_regime = "NORMAL"
            cor1m_badge = "NORMAL"
    else:
        cor1m_regime = "NORMAL"
        cor1m_badge = "NORMAL"

    # Helper to extract leg price, IV, Delta, Bid, and Ask from Option ticker
    def _extract_leg_info(ticker):
        mid = None
        iv = None
        delta = None
        bid = None
        ask = None
        if ticker:
            try:
                b_raw = getattr(ticker, "bid", None)
                a_raw = getattr(ticker, "ask", None)
                if b_raw is not None and not math.isnan(b_raw) and b_raw >= 0:
                    bid = float(b_raw)
                if a_raw is not None and not math.isnan(a_raw) and a_raw > 0:
                    ask = float(a_raw)
                raw_mid = ticker.marketPrice()
                if raw_mid is not None and not math.isnan(raw_mid) and raw_mid > 0:
                    mid = raw_mid
                elif bid is not None and ask is not None and bid > 0:
                    mid = (bid + ask) / 2.0
                elif ticker.close and not math.isnan(ticker.close) and ticker.close > 0:
                    mid = ticker.close
            except Exception:
                mid = None
            if ticker.modelGreeks:
                try:
                    mg = ticker.modelGreeks
                    if mg.impliedVol is not None and not math.isnan(mg.impliedVol) and mg.impliedVol > 0:
                        iv = mg.impliedVol * 100.0
                    if mg.delta is not None and not math.isnan(mg.delta):
                        delta = mg.delta
                except Exception:
                    pass
        return mid, iv, delta, bid, ask

    # SPX 1D / 9D / Constant-30D / 90D 25Δ & 10Δ Volatility Surface Evaluation
    smiles_by_role: Dict[str, Optional[Dict[str, Any]]] = {"d1": None, "d9": None, "near": None, "far": None, "d90": None}
    today_d = now_et.date()
    for role in ("d1", "d9", "near", "far", "d90"):
        t_info = state.spx_rr_tenors.get(role)
        if not t_info:
            continue
        p_mid, p_iv, p_delta, _, _ = _extract_leg_info(t_info.get("put_ticker"))
        a_mid, a_iv, a_delta, _, _ = _extract_leg_info(t_info.get("atm_ticker"))
        c_mid, c_iv, c_delta, _, _ = _extract_leg_info(t_info.get("call_ticker"))
        p10_mid, p10_iv, p10_delta, p10_bid, p10_ask = _extract_leg_info(t_info.get("put10_ticker"))
        c10_mid, c10_iv, c10_delta, c10_bid, c10_ask = _extract_leg_info(t_info.get("call10_ticker"))
        strikes = t_info.get("strikes") or (None, None, None)
        strikes_10d = t_info.get("strikes_10d") or (None, None)
        exp_s = str(t_info.get("exp") or "")
        try:
            dte_val = max(1, (datetime.strptime(exp_s[:8], "%Y%m%d").date() - today_d).days) if len(exp_s) >= 8 else t_info.get("dte")
        except Exception:
            dte_val = t_info.get("dte")

        cached_t = state.spx_rr_tenor_cache.get(role)
        if cached_t:
            p_iv = p_iv if p_iv is not None else cached_t.get("put_iv")
            a_iv = a_iv if a_iv is not None else (None if cached_t.get("atm_estimated") else cached_t.get("atm_iv"))
            c_iv = c_iv if c_iv is not None else cached_t.get("call_iv")
            p_mid = p_mid if p_mid is not None else cached_t.get("put_mid")
            a_mid = a_mid if a_mid is not None else cached_t.get("atm_mid")
            c_mid = c_mid if c_mid is not None else cached_t.get("call_mid")
            p_delta = p_delta if p_delta is not None else cached_t.get("put_delta")
            a_delta = a_delta if a_delta is not None else cached_t.get("atm_delta")
            c_delta = c_delta if c_delta is not None else cached_t.get("call_delta")
            p10_iv = p10_iv if p10_iv is not None else cached_t.get("put10_iv")
            c10_iv = c10_iv if c10_iv is not None else cached_t.get("call10_iv")
            p10_mid = p10_mid if p10_mid is not None else cached_t.get("put10_mid")
            c10_mid = c10_mid if c10_mid is not None else cached_t.get("call10_mid")
            p10_delta = p10_delta if p10_delta is not None else cached_t.get("put10_delta")
            c10_delta = c10_delta if c10_delta is not None else cached_t.get("call10_delta")

        ts_pts = (state.opt_ts_snapshot.get("points") if isinstance(state.opt_ts_snapshot, dict) else None) or []
        tc_up = str(t_info.get("trading_class") or "SPXW").upper()
        ts_pt = next((p for p in ts_pts if str(p.get("exp") or "")[:8] == exp_s[:8] and str(p.get("trading_class") or "SPXW").upper() == tc_up), None)
        if ts_pt is None:
            ts_pt = next((p for p in ts_pts if str(p.get("exp") or "")[:8] == exp_s[:8]), None)
        has_tier1_ev_t = any(bool(ev.get("tier") == 1 or ev.get("is_custom")) for ev in ((ts_pt.get("interval_events") if ts_pt else None) or []) if isinstance(ev, dict))

        settlement_t = "AM" if tc_up == "SPX" else "PM"
        t_cal_val: Optional[float] = None
        if len(exp_s) >= 8:
            try:
                exp_d = datetime.strptime(exp_s[:8], "%Y%m%d").date()
                settle_dt = datetime.combine(
                    exp_d,
                    dtime(9, 30) if settlement_t == "AM" else dtime(16, 0),
                    tzinfo=ET_TZ,
                )
                t_cal_val = max(
                    1800.0 / (365.0 * 86400.0),
                    (settle_dt - now_et).total_seconds() / (365.0 * 86400.0),
                )
            except Exception:
                t_cal_val = None
        if t_cal_val is None and ts_pt and isinstance(ts_pt.get("t_cal"), (int, float)) and float(ts_pt["t_cal"]) > 0:
            t_cal_val = max(1800.0 / (365.0 * 86400.0), float(ts_pt["t_cal"]))
        if t_cal_val is None:
            t_cal_val = max(1, int(dte_val or 1)) / 365.0

        smile = compute_tenor_smile(
            put_iv=p_iv,
            atm_iv=a_iv,
            call_iv=c_iv,
            put_strike=strikes[0],
            atm_strike=strikes[1],
            call_strike=strikes[2],
            dte=dte_val,
            expiration=exp_s,
            put_mid=p_mid,
            atm_mid=a_mid,
            call_mid=c_mid,
            put_delta=p_delta,
            atm_delta=a_delta,
            call_delta=c_delta,
            has_tier1_event=has_tier1_ev_t,
            put10_iv=p10_iv,
            call10_iv=c10_iv,
            put10_strike=strikes_10d[0],
            call10_strike=strikes_10d[1],
            put10_mid=p10_mid,
            call10_mid=c10_mid,
            put10_delta=p10_delta,
            call10_delta=c10_delta,
            put10_bid=p10_bid,
            put10_ask=p10_ask,
            call10_bid=c10_bid,
            call10_ask=c10_ask,
        )
        if smile:
            smile["t_cal"] = round(float(t_cal_val), 8)
            smile["dte_exact"] = round(float(t_cal_val) * 365.0, 4)
            smile["settlement"] = settlement_t
            state.spx_rr_tenor_cache[role] = smile
            smiles_by_role[role] = smile

    spx_rr_payload = interpolate_constant_30d(smiles_by_role.get("near"), smiles_by_role.get("far"), target_dte=30.0)
    if spx_rr_payload:
        spx_rr_payload.setdefault("tenors", {})
        spx_rr_payload["tenors"]["d1"] = smiles_by_role.get("d1")
        spx_rr_payload["tenors"]["d9"] = smiles_by_role.get("d9")
        spx_rr_payload["tenors"]["d90"] = smiles_by_role.get("d90")
        state.spx_rr_cached_payload = spx_rr_payload
        state.spx_rr_val = spx_rr_payload.get("current")
    elif state.spx_rr_cached_payload:
        spx_rr_payload = dict(state.spx_rr_cached_payload)
        spx_rr_payload.setdefault("tenors", {})
        if smiles_by_role.get("d1") is not None:
            spx_rr_payload["tenors"]["d1"] = smiles_by_role.get("d1")
        if smiles_by_role.get("d9") is not None:
            spx_rr_payload["tenors"]["d9"] = smiles_by_role.get("d9")
        if smiles_by_role.get("d90") is not None:
            spx_rr_payload["tenors"]["d90"] = smiles_by_role.get("d90")
    else:
        spx_rr_payload = {
            "current": None,
            "raw_rr": None,
            "norm_rr": None,
            "regime": "NORMAL",
            "badge": "NORMAL",
            "driver": "BALANCED SMILE",
            "put_share": 0.5,
            "convexity": "NORMAL CURVATURE",
            "expiration": "",
            "dte": None,
            "is_constant_maturity": False,
            "tenors": {
                "d1": smiles_by_role.get("d1"),
                "d9": smiles_by_role.get("d9"),
                "near": None,
                "far": None,
                "d90": smiles_by_role.get("d90"),
            },
        }

    hist_stats = record_skew_history(today_et, spx_rr_payload if spx_rr_payload.get("norm_rr") is not None else None)
    spx_rr_payload["percentile"] = hist_stats.get("percentile")
    spx_rr_payload["history_days"] = hist_stats.get("history_days", 0)
    spx_rr_payload["ref_spot"] = round(state.spx_rr_ref_spot, 2) if state.spx_rr_ref_spot is not None else (round(state.latest_spx_close, 2) if state.latest_spx_close else None)
    spx_rr_payload["ref_time"] = state.spx_rr_ref_time
    spx_rr_payload["ref_mode"] = state.spx_rr_ref_mode or "session_close"

    # Guarded backend auto-recentering if live spot drifts far from the subscribed ATM/ref strikes
    _auto_basis = state.eod_es_spx_basis if state.eod_es_spx_basis is not None else state.es_spx_basis
    _is_gth_live_win = (not is_live_rth) and bool(es_curr and es_curr > 0 and _auto_basis is not None and (win.get("is_vix_gth_window") or win.get("is_es_window")))
    if state.ib and state.ib.isConnected() and state.spx_rr_tenors and (is_live_rth or _is_gth_live_win) and (not state.spx_rr_auto_recal_running):
        _live_spx_for_rr = spx_curr if (is_live_rth and spx_curr and spx_curr > 0) else (round(es_curr - _auto_basis, 2) if (es_curr and _auto_basis is not None) else None)
        if _live_spx_for_rr and _live_spx_for_rr > 0:
            _d1_atm_k = (smiles_by_role.get("d1") or {}).get("atm_strike")
            _drift_ref = abs(_live_spx_for_rr - state.spx_rr_ref_spot) >= 25.0 if state.spx_rr_ref_spot else False
            _drift_d1 = abs(_live_spx_for_rr - float(_d1_atm_k)) >= 20.0 if _d1_atm_k else False
            if (_drift_ref or _drift_d1) and (time.time() - state.spx_rr_last_auto_recal_ts >= 180.0):
                async def _auto_recal_rr():
                    try:
                        state.spx_rr_auto_recal_running = True
                        state.spx_rr_last_auto_recal_ts = time.time()
                        await recalibrate_25d_risk_reversal(asset="SPX", mode="spot")
                    except Exception as _recal_err:
                        print(f" [30D Surface] Auto-recenter skipped: {_recal_err}")
                    finally:
                        state.spx_rr_auto_recal_running = False
                try:
                    asyncio.get_running_loop().create_task(_auto_recal_rr())
                except RuntimeError:
                    pass

    spx_rr_val = spx_rr_payload.get("current")
    spx_rr_norm = spx_rr_payload.get("norm_rr")

    # SPX 4M OTM Risk Reversal Evaluation (NDX skew disabled)
    active_basis = state.eod_es_spx_basis if state.eod_es_spx_basis is not None else state.es_spx_basis
    if state.spx_4m_ref_mode == "live_spot":
        if is_live_rth and spx_curr and spx_curr > 0:
            spx_spot_curr = spx_curr
        elif es_curr and es_curr > 0 and active_basis is not None:
            spx_spot_curr = round(es_curr - active_basis, 2)
        elif state.spx_4m_ref_spot:
            spx_spot_curr = state.spx_4m_ref_spot
        else:
            spx_spot_curr = spx_curr if (spx_curr and spx_curr > 0) else state.latest_spx_close
    else:
        spx_spot_curr = spx_curr if (spx_curr and spx_curr > 0) else (state.spx_4m_ref_spot or state.latest_spx_close)

    spx_4m_rr_payload = _calc_4m_rr(
        state.spx_4m_rr_call_contract, state.spx_4m_rr_put_contract,
        state.spx_4m_rr_call_ticker, state.spx_4m_rr_put_ticker,
        state.spx_4m_rr_data, spot=spx_spot_curr,
        ref_spot=state.spx_4m_ref_spot or state.latest_spx_close,
        ref_time=state.spx_4m_ref_time,
        ref_mode=state.spx_4m_ref_mode
    )
    if spx_4m_rr_payload:
        state.spx_4m_rr_data = spx_4m_rr_payload

    # VIX Futures Term Structure & Backwardation Regime Engine (M1 .. M8)
    def _calc_vix_futures(spot_vix=None, is_gth_spot: bool = False, vix_pt_change=None, session_date_iso: Optional[str] = None, is_closed_session: bool = False):
        contracts = getattr(state, 'vix_futures_contracts', []) or []
        tickers = getattr(state, 'vix_futures_tickers', []) or []
        cached = getattr(state, 'vix_futures_data', None)
        prev_close_map = getattr(state, 'vix_futures_prev_closes', {}) or {}
        daily_close_map = getattr(state, 'vix_futures_daily_closes', {}) or {}

        today = datetime.now(ET_TZ).date()
        ref_iso = session_date_iso or today.strftime('%Y%m%d')
        month_map = {
            'F': 'Jan', 'G': 'Feb', 'H': 'Mar', 'J': 'Apr',
            'K': 'May', 'M': 'Jun', 'N': 'Jul', 'Q': 'Aug',
            'U': 'Sep', 'V': 'Oct', 'X': 'Nov', 'Z': 'Dec'
        }
        items = []

        if contracts and tickers and len(contracts) == len(tickers):
            for idx, (c, t) in enumerate(zip(contracts, tickers)):
                local_sym = getattr(c, 'localSymbol', '') or f"M{idx+1}"
                hist_closes = daily_close_map.get(local_sym)

                price = None
                if is_closed_session and hist_closes:
                    exact_bars = [v for v in hist_closes if v[0] == ref_iso]
                    if exact_bars:
                        price = exact_bars[-1][1]
                if price is None and t:
                    m_price = t.marketPrice()
                    if m_price and not math.isnan(m_price) and m_price > 0:
                        price = m_price
                    elif t.last and not math.isnan(t.last) and t.last > 0:
                        price = t.last
                    elif t.close and not math.isnan(t.close) and t.close > 0:
                        price = t.close
                    elif t.bid and t.ask and not math.isnan(t.bid) and not math.isnan(t.ask) and t.bid > 0 and t.ask > 0:
                        price = (t.bid + t.ask) / 2.0

                if price is None and cached and 'contracts' in cached and idx < len(cached['contracts']):
                    price = cached['contracts'][idx].get('price')

                prev_close = None
                if hist_closes:
                    prior_hist = [v for v in hist_closes if v[0] < ref_iso]
                    if prior_hist:
                        prev_close = prior_hist[-1][1]
                if prev_close is None and local_sym in prev_close_map and prev_close_map[local_sym] > 0:
                    prev_close = prev_close_map[local_sym]
                if prev_close is None and t and t.close and not math.isnan(t.close) and t.close > 0:
                    prev_close = float(t.close)
                if prev_close is None and cached and 'contracts' in cached and idx < len(cached['contracts']):
                    prev_close = cached['contracts'][idx].get('prev_close')

                pt_change = None
                pct_change = None
                if price is not None and not math.isnan(price) and prev_close is not None and prev_close > 0:
                    pt_change = round(float(price) - float(prev_close), 2)
                    pct_change = round((pt_change / float(prev_close)) * 100.0, 2)

                exp_raw = str(getattr(c, 'lastTradeDateOrContractMonth', '') or '')
                exp_formatted = f"{exp_raw[:4]}-{exp_raw[4:6]}-{exp_raw[6:8]}" if len(exp_raw) >= 8 else exp_raw
                dte = None
                if len(exp_raw) >= 8:
                    try:
                        exp_date = datetime.strptime(exp_raw[:8], '%Y%m%d').date()
                        dte = (exp_date - today).days
                    except Exception:
                        pass

                month_code = local_sym[2:-1] if len(local_sym) in (4, 5) else ''
                year_suffix = exp_raw[:4] if len(exp_raw) >= 4 else ''
                year_short = f"'{year_suffix[2:]}" if len(year_suffix) == 4 else ''
                month_name = month_map.get(month_code, exp_raw[4:6] if len(exp_raw) >= 6 else f"M{idx+1}")
                display_month = f"{month_name} {year_short}".strip() if year_short else month_name

                items.append({
                    "tenor": f"M{idx+1}",
                    "symbol": local_sym,
                    "month_name": display_month,
                    "expiry": exp_formatted,
                    "dte": dte,
                    "price": round(price, 2) if (price is not None and not math.isnan(price)) else None,
                    "prev_close": round(float(prev_close), 2) if (prev_close is not None and not math.isnan(float(prev_close))) else None,
                    "pt_change": pt_change,
                    "pct_change": pct_change,
                    "diff": None,
                    "contango_pct": None,
                    "is_inverted": False
                })

        elif cached and cached.get('contracts'):
            items = cached['contracts']

        if not items:
            ref_vix = spot_vix if (spot_vix and spot_vix > 0) else (state.latest_vix_close or 20.0)
            ref_v3m = vix3m_curr if (vix3m_curr and vix3m_curr > 0) else (getattr(state, 'latest_vix3m_close', None) or (ref_vix * 1.05))
            month_names = ['M1', 'M2', 'M3', 'M4', 'M5', 'M6', 'M7', 'M8']
            slope = (ref_v3m - ref_vix) / 2.0
            for idx, m in enumerate(month_names):
                p = max(10.0, ref_vix + idx * slope)
                items.append({
                    "tenor": m,
                    "symbol": f"VX_{m}",
                    "month_name": f"Month {idx+1}",
                    "expiry": f"+{(idx+1)*30}d",
                    "dte": (idx + 1) * 30,
                    "price": round(p, 2),
                    "prev_close": None,
                    "pt_change": None,
                    "pct_change": None,
                    "diff": None,
                    "contango_pct": None,
                    "is_inverted": False
                })

        n = len(items)
        for i in range(n - 1):
            p1 = items[i].get('price')
            p2 = items[i + 1].get('price')
            if p1 is not None and p2 is not None and p1 > 0:
                diff = p2 - p1
                c_pct = (diff / p1) * 100.0
                items[i]['diff'] = round(diff, 2)
                items[i]['contango_pct'] = round(c_pct, 2)
                is_pair_inv = bool(diff <= -0.15 or c_pct <= -0.75)
                is_pair_flat = bool((not is_pair_inv) and abs(diff) < 0.15 and abs(c_pct) < 0.75)
                items[i]['is_inverted'] = is_pair_inv
                items[i]['is_flat'] = is_pair_flat

        m1_dte = items[0].get('dte') if n > 0 else None
        is_m1_roll_pinned = bool(m1_dte is not None and int(m1_dte) <= 3 and n >= 3)
        if n > 0:
            items[0]['is_roll_pinned'] = is_m1_roll_pinned

        m1_price = items[0].get('price') if n > 0 else None
        m2_price = items[1].get('price') if n > 1 else None
        m3_price = items[2].get('price') if n > 2 else None
        m4_price = items[3].get('price') if n > 3 else None
        m7_price = items[6].get('price') if n > 6 else (items[-1].get('price') if n > 0 else None)

        m1_m2_diff = None
        m1_m2_pct = None
        is_m1_m2_inverted = False
        if m1_price and m2_price and m1_price > 0:
            m1_m2_diff = round(m2_price - m1_price, 2)
            m1_m2_pct = round((m1_m2_diff / m1_price) * 100.0, 2)
            is_m1_m2_inverted = bool(m1_m2_pct <= -0.50 or m1_m2_diff <= -0.15)

        m2_m3_diff = None
        m2_m3_pct = None
        is_m2_m3_inverted = False
        if m2_price and m3_price and m2_price > 0:
            m2_m3_diff = round(m3_price - m2_price, 2)
            m2_m3_pct = round((m2_m3_diff / m2_price) * 100.0, 2)
            is_m2_m3_inverted = bool(m2_m3_pct <= -0.50 or m2_m3_diff <= -0.15)

        if is_m1_roll_pinned:
            is_front_inverted = is_m2_m3_inverted
            front_pct_eff = m2_m3_pct
        else:
            is_front_inverted = is_m1_m2_inverted
            front_pct_eff = m1_m2_pct

        m4_m7_diff = None
        m4_m7_pct = None
        is_mid_inverted = False
        if m4_price and m7_price and m4_price > 0:
            m4_m7_diff = round(m7_price - m4_price, 2)
            m4_m7_pct = round((m4_m7_diff / m4_price) * 100.0, 2)
            is_mid_inverted = bool(m4_m7_diff <= -0.35 or m4_m7_pct <= -1.50)

        inv_count = sum(1 for it in items[:-1] if it.get('diff') is not None and it.get('is_inverted'))
        flat_count = sum(1 for it in items[:-1] if it.get('diff') is not None and it.get('is_flat'))
        total_pairs = sum(1 for it in items[:-1] if it.get('diff') is not None)

        back_pairs = items[1:-1] if n >= 3 else items[:-1]
        back_inv_count = sum(1 for it in back_pairs if it.get('diff') is not None and it.get('is_inverted'))
        back_total_pairs = sum(1 for it in back_pairs if it.get('diff') is not None)

        spot_basis = None
        if spot_vix and m1_price:
            spot_basis = round(spot_vix - m1_price, 2)

        # Back-end curve slope: M2 -> M7 (excludes M1 expiry-week spot pinning)
        m2_m7_diff = None
        m2_m7_pct = None
        is_back_inverted = False
        back_ref_price = m2_price if (n >= 3 and m2_price and m2_price > 0) else m1_price
        if back_ref_price and m7_price and back_ref_price > 0:
            m2_m7_diff = round(m7_price - back_ref_price, 2)
            m2_m7_pct = round((m2_m7_diff / back_ref_price) * 100.0, 2)
            is_back_inverted = bool(m2_m7_diff <= -0.50 or m2_m7_pct <= -2.0)

        # Safe formatted strings for descriptions when market is closed or contracts pending ticks
        m1_m2_pct_str = f"{m1_m2_pct:+.2f}%" if m1_m2_pct is not None else "N/A"
        m1_m2_diff_str = f"{m1_m2_diff:+.2f} pts" if m1_m2_diff is not None else "N/A"
        m2_m3_pct_str = f"{m2_m3_pct:+.2f}%" if m2_m3_pct is not None else "N/A"
        m2_m3_diff_str = f"{m2_m3_diff:+.2f} pts" if m2_m3_diff is not None else "N/A"
        m2_m7_pct_str = f"{m2_m7_pct:+.2f}%" if m2_m7_pct is not None else "N/A"
        m2_m7_diff_str = f"{m2_m7_diff:+.2f} pts" if m2_m7_diff is not None else "N/A"
        m4_m7_pct_str = f"{m4_m7_pct:+.2f}%" if m4_m7_pct is not None else "N/A"

        # Standard Classification (with CFE tick deadbands & M1 roll-week pinning guard):
        # 1. FULL BACKWARDATION:
        #    Meaningful front inversion AND meaningful back-curve (M2->M7) inversion AND (mid inverted or majority of back pairs inverted).
        if is_front_inverted and is_back_inverted and (is_mid_inverted or (back_total_pairs > 0 and back_inv_count >= (back_total_pairs + 1) // 2)):
            regime = "FULL BACKWARDATION"
            badge = "FULL BACKWARDATION"
            badge_class = "bg-red-950/90 text-red-300 border border-red-700 animate-pulse font-bold"
            tag = "🚨 FULL BACKWARDATION"
            front_seg_str = f"M2/M3 {m2_m3_pct_str} ({m2_m3_diff_str})" if is_m1_roll_pinned else f"M1/M2 {m1_m2_pct_str} ({m1_m2_diff_str})"
            desc = f"Full Curve Backwardation: {inv_count} of {total_pairs} monthly spreads inverted ({front_seg_str}, M2→M7 {m2_m7_pct_str} / {m2_m7_diff_str}). Severe persistent stress across term structure."
        # 2. FRONT BACKWARDATION:
        #    Meaningful front inversion (M1/M2, or M2/M3 when M1 <= 3DTE), without sustained full-curve backwardation.
        elif is_front_inverted:
            regime = "FRONT BACKWARDATION"
            badge = "FRONT BACKWARDATION"
            badge_class = "bg-amber-950/80 text-amber-300 border border-amber-800 font-bold"
            tag = "⚠️ FRONT BACKWARDATION"
            if is_m1_roll_pinned:
                desc = f"Front-Month Backwardation (M1 {m1_dte}DTE pinned): M2/M3 inverted ({m2_m3_pct_str}, {m2_m3_diff_str}), while M2→M7 holds at {m2_m7_pct_str} ({m2_m7_diff_str}). Localized front stress."
            else:
                desc = f"Front-Month Backwardation: Near-term inversion (M1/M2: {m1_m2_pct_str}, {m1_m2_diff_str}), while M2→M7 holds at {m2_m7_pct_str} ({m2_m7_diff_str}). Localized event risk."
        # 3. BELLY INVERSION:
        #    Front is not inverted, but mid/back curve inverts (M4/M7 <= -1.50% or <= -0.35 pts).
        elif not is_front_inverted and is_mid_inverted:
            regime = "BELLY INVERSION"
            badge = "BELLY INVERSION"
            badge_class = "bg-rose-950/80 text-rose-300 border border-rose-800 font-bold"
            tag = "⚠️ BELLY INVERSION"
            desc = f"Mid-Curve Inversion: Front roll is not inverted, but back curve inverts (M4/M7: {m4_m7_pct_str}). Intermediate term stress."
        # 4. FLATTENING (includes narrow flat/wavy transition curves & M1 expiry-week spot-pinned curves):
        elif (front_pct_eff is not None and -0.75 < front_pct_eff < 1.0) or is_back_inverted or (is_m1_roll_pinned and is_m1_m2_inverted):
            regime = "FLATTENING"
            badge = "FLATTENING"
            badge_class = "bg-slate-800 text-amber-200 border border-slate-700 font-semibold"
            tag = "FLATTENING"
            if is_m1_roll_pinned and is_m1_m2_inverted:
                desc = f"Flat Curve (M1 {m1_dte}DTE spot-pinned): M1/M2 ({m1_m2_pct_str}, {m1_m2_diff_str}) reflects expiry convergence to Spot, while M2/M3 ({m2_m3_pct_str}, {m2_m3_diff_str}) and back strip M2→M7 ({m2_m7_pct_str}, {m2_m7_diff_str}) remain flat."
            elif front_pct_eff is not None and front_pct_eff < 0:
                desc = f"Flat / Wavy Transition Curve: Term structure compressed near zero (M1/M2: {m1_m2_pct_str}, M2→M7: {m2_m7_pct_str}). No sustained full-curve backwardation."
            else:
                desc = f"Curve Flattening: Front contango compressed near zero (M1/M2: {m1_m2_pct_str}). Pre-inversion transition."
        # 5. CONTANGO:
        #    Normal upward-sloping curve.
        else:
            regime = "CONTANGO"
            badge = "CONTANGO"
            badge_class = "bg-emerald-950 text-emerald-300 border border-emerald-800 font-semibold"
            tag = "CONTANGO"
            if is_m1_roll_pinned:
                desc = f"Normal Contango (M1 {m1_dte}DTE pinned): Post-roll curve M2/M3 is upward-sloping ({m2_m3_pct_str}, {m2_m3_diff_str}). Volatility risk premium healthy."
            else:
                desc = f"Normal Contango: Standard upward-sloping curve (M1/M2: {m1_m2_pct_str}). Volatility risk premium healthy."

        vx30_metrics = compute_vx30_metrics(items, spot_vix=spot_vix, vix_pt_change=vix_pt_change)

        res_payload = {
            "regime": regime,
            "badge": badge,
            "badge_class": badge_class,
            "tag": tag,
            "description": desc,
            "m1_m2_diff": m1_m2_diff,
            "m1_m2_pct": m1_m2_pct,
            "m2_m3_diff": m2_m3_diff,
            "m2_m3_pct": m2_m3_pct,
            "m2_m7_diff": m2_m7_diff,
            "m2_m7_pct": m2_m7_pct,
            "m4_m7_diff": m4_m7_diff,
            "m4_m7_pct": m4_m7_pct,
            "is_m1_roll_pinned": is_m1_roll_pinned,
            "m1_dte": m1_dte,
            "is_front_inverted": is_front_inverted,
            "is_mid_inverted": is_mid_inverted,
            "is_back_inverted": is_back_inverted,
            "inv_count": inv_count,
            "back_inv_count": back_inv_count,
            "total_pairs": total_pairs,
            "spot_basis": spot_basis,
            "spot_vix": round(float(spot_vix), 2) if (spot_vix is not None and spot_vix > 0) else None,
            "is_gth_spot": bool(is_gth_spot),
            "vx30": vx30_metrics,
            "contracts": items
        }
        state.vix_futures_data = res_payload
        return res_payload

    if is_live_rth:
        fut_spot_vix = vix_curr
        fut_is_gth_spot = False
        fut_vix_pt_chg = curr_y
        fut_session_iso = today_et.replace('-', '')
    elif win["is_vix_gth_window"]:
        if "LIVE" in live_vix_src and live_vix_val and live_vix_val > 0:
            fut_spot_vix = live_vix_val
            fut_is_gth_spot = True
        elif not state.df_spx_vix_1d_gth.empty and state.gth_session_date == today_et:
            fut_spot_vix = float(state.df_spx_vix_1d_gth['vix'].iloc[-1])
            fut_is_gth_spot = True
        else:
            fut_spot_vix = vix_curr
            fut_is_gth_spot = False
        if fut_is_gth_spot:
            fut_ref_v = (state.eod_vix_close or vix_base) if (dtime(3, 15) <= now_et.time() < dtime(9, 15)) else (state.gth_ref_vix if state.gth_ref_vix > 0 else vix_base)
            fut_vix_pt_chg = (fut_spot_vix - fut_ref_v) if (fut_spot_vix and fut_ref_v) else curr_y
            fut_session_iso = today_et.replace('-', '')
        else:
            fut_vix_pt_chg = curr_y
            fut_session_iso = (state.active_session_date or today_et).replace('-', '')
    else:
        fut_spot_vix = vix_curr
        fut_is_gth_spot = False
        fut_vix_pt_chg = curr_y
        fut_session_iso = (state.active_session_date or today_et).replace('-', '')

    vix_futures_payload = _calc_vix_futures(
        spot_vix=fut_spot_vix,
        is_gth_spot=fut_is_gth_spot,
        vix_pt_change=fut_vix_pt_chg,
        session_date_iso=fut_session_iso,
        is_closed_session=(not is_live_rth and not fut_is_gth_spot),
    )
    is_futures_full_inv = bool(vix_futures_payload.get("regime") == "FULL BACKWARDATION")

    # Calendar Artifact Shield & Futures Confirmation (SPX)
    raw_residual_pts = float(residual_pts)
    cal_sess_date = today_et if is_live_rth else (state.active_session_date or today_et)
    prior_date_for_cal = None
    if not state.df_spotvol.empty:
        prior_candidates = [str(d)[:10] for d in state.df_spotvol.index if str(d)[:10] < cal_sess_date]
        if prior_candidates:
            prior_date_for_cal = prior_candidates[-1]
    cal_adj = estimate_calendar_adjustment(cal_sess_date, prior_date_for_cal, vix_base, state.calendar_params)
    ov_conf = evaluate_overvix_confirmation(
        raw_residual_pts=raw_residual_pts,
        expected_vix_pt=expected_vix_pt,
        vix_pt_change=curr_y,
        calendar_adj=cal_adj,
        threshold_pts=state.spx_threshold_pts,
        vx30_metrics=vix_futures_payload.get("vx30"),
        vix3m_pt_change=vix3m_pt,
        beta_vix3m=state.calendar_params.get("beta_vix3m", 0.55),
        is_backwardation=is_inverted,
    )
    residual_pts = ov_conf["clean_residual_pts"] if state.overvix_cal_mode == "calendar_clean" else raw_residual_pts
    is_overvixed = bool(residual_pts >= state.spx_threshold_pts)

    # Overnight (Prior Close -> 09:30 Open) vs. Intraday (09:30 Open -> Current) Residual Split
    if is_live_rth:
        split_prior_spx, split_prior_vix = spx_base, vix_base
    elif state.prior_spx_close > 0 and state.prior_vix_close > 0 and abs(spx_curr - state.latest_spx_close) < 1e-4:
        split_prior_spx, split_prior_vix = state.prior_spx_close, state.prior_vix_close
    else:
        split_prior_spx, split_prior_vix = spx_base, vix_base

    split_open_spx, split_open_vix, split_open_time = None, None, "09:30"
    if not state.df_spx_vix_1d.empty and str(state.df_spx_vix_1d.index[0])[:10] == cal_sess_date:
        split_open_spx = float(state.df_spx_vix_1d['spx'].iloc[0])
        split_open_vix = float(state.df_spx_vix_1d['vix'].iloc[0])
        idx0_str = str(state.df_spx_vix_1d.index[0])
        if len(idx0_str) >= 16:
            split_open_time = idx0_str[11:16]
    elif state.df_daily_ohlc is not None and not state.df_daily_ohlc.empty and cal_sess_date in state.df_daily_ohlc.index:
        ohlc_r = state.df_daily_ohlc.loc[cal_sess_date]
        if 'spx_open' in state.df_daily_ohlc.columns and pd.notna(ohlc_r['spx_open']) and float(ohlc_r['spx_open']) > 0:
            split_open_spx = float(ohlc_r['spx_open'])
        if 'vix_open' in state.df_daily_ohlc.columns and pd.notna(ohlc_r['vix_open']) and float(ohlc_r['vix_open']) > 0:
            split_open_vix = float(ohlc_r['vix_open'])

    ov_split = compute_overnight_intraday_split(
        prior_spx=split_prior_spx,
        prior_vix=split_prior_vix,
        open_spx=split_open_spx,
        open_vix=split_open_vix,
        curr_spx=spx_curr,
        curr_vix=vix_curr,
        slope=state.slope,
        intercept=state.intercept,
        open_time=split_open_time,
    )

    # Master Confluence Signals (SPX)
    is_dual_alert = bool(is_overvixed and is_inverted)
    is_skew_elevated = (
        (spx_rr_norm is not None and spx_rr_norm >= 0.42)
        or (spx_rr_norm is None and spx_rr_val is not None and spx_rr_val >= 7.0)
    )
    is_volcano_alert = bool(cor1m_is_coiled and is_skew_elevated)
    is_coiled_alert = bool(cor1m_is_coiled and not is_volcano_alert)
    is_overvix_alert = bool(is_overvixed and not is_inverted)
    is_inversion_alert = bool(is_inverted and not is_overvixed)
    is_normal = bool(not is_overvixed and not is_inverted and not is_volcano_alert and not is_coiled_alert)

    if ov_conf.get("status") == "ARTIFACT":
        conf_suffix = f" [Caution: Unconfirmed by {ov_conf.get('source', 'VX30')} — likely calendar artifact]"
    elif ov_conf.get("status") == "CONFIRMED":
        conf_suffix = f" [{ov_conf.get('badge', 'FUT CONFIRMED')}]"
    else:
        conf_suffix = ""

    vvix_divergence = "NONE"
    if vvix_curr > 0 and vix_curr > 0:
        if is_overvixed and curr_y > 0 and vvix_pt < 0:
            vvix_divergence = "VOL_EXHAUSTION"
        elif vvix_curr >= 115.0 and vvix_pt >= 3.0:
            vvix_divergence = "VOL_ACCELERATION"

    short_vol_notes = []
    if is_front_kink and ratio_9d_30d is not None:
        short_vol_notes.append(f"9D/30D Kink {ratio_9d_30d:.3f}")
    if vvix_curr >= 120.0:
        short_vol_notes.append(f"VVIX Extreme {vvix_curr:.1f}")
    if vvix_divergence == "VOL_EXHAUSTION":
        short_vol_notes.append("VVIX Exhaustion Roll-Over")
    elif vvix_divergence == "VOL_ACCELERATION":
        short_vol_notes.append("VVIX Acceleration")
    short_vol_suffix = f" [{' | '.join(short_vol_notes)}]" if short_vol_notes else ""

    if is_dual_alert:
        confluence_tag = "CAPITULATION DUAL ALERT"
        confluence_desc = "High-Conviction Mean-Reversion Long: Overvix Triggered + Vol Curve Inverted (Backwardation)"
        if is_futures_full_inv:
            confluence_desc += " [VIX Futures: Full Backwardation]"
        confluence_desc += conf_suffix + short_vol_suffix
    elif is_volcano_alert:
        confluence_tag = "VOLCANO SHOCK WARNING"
        skew_txt = f"Norm RR={spx_rr_norm:.2f} (+{spx_rr_val:.2f} pts)" if (spx_rr_norm is not None and spx_rr_val is not None) else f"+{spx_rr_val:.2f} pts"
        confluence_desc = f"Volcano Confluence: Implied Correlation is coiled ({cor1m_val:.1f} < 8.0) while 30D 25Δ Skew is elevated ({skew_txt}). High risk of correlation shock.{short_vol_suffix}"
    elif is_coiled_alert:
        confluence_tag = "DISPERSION COILED (< 8.0)"
        confluence_desc = f"Extreme Single-Stock Dispersion (COR1M: {cor1m_val:.2f} < 8.0). Index volatility compressed; vulnerable to correlation shock.{short_vol_suffix}"
    elif is_overvix_alert:
        confluence_tag = "OVERVIX ALERT"
        confluence_desc = f"Spot-Vol Shock: VIX is {residual_pts:+.2f} pts above expected line.{conf_suffix}{short_vol_suffix}"
    elif is_inversion_alert:
        confluence_tag = "FULL CURVE BACKWARDATION" if is_futures_full_inv else "TERM STRUCTURE INVERTED"
        if is_futures_full_inv:
            confluence_desc = f"Deep Systemic Stress: VIX/VIX3M Inverted ({ratio:.4f}) + VIX Futures in Full Backwardation (M1/M2: {vix_futures_payload.get('m1_m2_pct', 0.0):+.2f}%).{short_vol_suffix}"
        else:
            confluence_desc = f"Backwardation: Front-month VIX exceeds 90-day VIX3M (Ratio: {ratio:.4f}).{short_vol_suffix}"
    elif is_flattening:
        confluence_tag = "CURVE FLATTENING"
        confluence_desc = f"Pre-Panic: Volatility curve flattening towards 1.00 (Ratio: {ratio:.4f}).{short_vol_suffix}"
    else:
        confluence_tag = "NORMAL REGIME"
        confluence_desc = f"Normal Contango: Vol term structure normal ({ratio:.4f}). Normal spot-vol ({residual_pts:+.2f} pts).{short_vol_suffix}"

    # Master Confluence Signals (NDX)
    if is_overvxned and is_inverted:
        ndx_confluence_tag = "TECH CAPITULATION ALERT"
        ndx_confluence_desc = f"Extreme Tech Panic: NDX Over-VXN ({residual_ndx_pts:+.2f} pts) + Vol Term Structure Inverted"
    elif is_overvxned:
        ndx_confluence_tag = "OVER-VXN ALERT"
        ndx_confluence_desc = f"Tech Vol Shock: VXN is {residual_ndx_pts:+.2f} pts above NDX regression trendline."
    elif tech_spread >= 9.0 or tech_ratio >= 1.50:
        ndx_confluence_tag = "TECH PANIC SPREAD"
        ndx_confluence_desc = f"Acute Tech Vol Shock: VXN - VIX spread is +{tech_spread:.2f} pts ({tech_ratio:.3f}x ≥ 95th percentile panic threshold)."
    elif tech_spread >= 6.5 or tech_ratio >= 1.35:
        ndx_confluence_tag = "ELEVATED TECH SPREAD"
        ndx_confluence_desc = f"Elevated Tech Vol Premium: VXN - VIX spread is +{tech_spread:.2f} pts ({tech_ratio:.3f}x vs ~1.28x equilibrium)."
    else:
        ndx_confluence_tag = "NORMAL TECH REGIME"
        ndx_confluence_desc = f"Normal tech spot-vol pricing ({residual_ndx_pts:+.2f} pts). Tech vol spread: +{tech_spread:.2f} pts."

    curr_time_str = now_et.strftime('%H:%M:%S')
    curr_dt_str = now_et.strftime('%Y-%m-%d %H:%M')

    # GTH (ES Futures Basis-Adjusted + Spot VIX) State Classification & Computations
    es_sym = getattr(state.es_contract, 'localSymbol', 'ES') if state.es_contract else ""
    active_basis = state.eod_es_spx_basis if state.eod_es_spx_basis is not None else state.es_spx_basis
    gth_has_es = bool(state.es_contract is not None and es_curr > 0 and active_basis is not None)
    es_live_now = bool(gth_has_es and win["is_es_window"] and ("LIVE" in es_src))
    has_gth_hist = (not state.df_spx_vix_1d_gth.empty)

    if is_live_rth:
        gth_status = "REGULAR_RTH"
        gth_is_active = False
        gth_is_es_live = es_live_now
        gth_is_vix_live = ("LIVE" in live_vix_src)
        gth_syn_spx = round(es_curr - active_basis, 2) if gth_has_es else round(spx_curr, 2)
        gth_pct = round(curr_x, 2)
        gth_vix_val = round(vix_curr, 2)
        gth_vix_pt = round(curr_y, 2)
        gth_ref_s = round(spx_base, 2)
        gth_ref_v = round(vix_base, 2)
        gth_sess_date = state.gth_session_date or state.active_session_date
        gth_overvix = {
            "expected_vix_pt": round(expected_vix_pt, 2),
            "residual_pts": round(residual_pts, 2),
            "raw_residual_pts": round(raw_residual_pts, 2),
            "clean_residual_pts": ov_conf["clean_residual_pts"],
            "calendar_effect_pts": ov_conf["calendar_effect_pts"],
            "cal_mode": state.overvix_cal_mode,
            "calendar": cal_adj,
            "confirmation": ov_conf,
            "split": ov_split,
            "is_overvixed": is_overvixed,
            "status": "OVERVIXED" if is_overvixed else "NORMAL"
        }
        gth_curr_pt = {"x": round(curr_x, 2), "y": round(curr_y, 2)}
        gth_confluence = {
            "tag": confluence_tag,
            "description": confluence_desc,
            "is_dual_alert": is_dual_alert,
            "is_overvix_alert": is_overvix_alert
        }
        gth_vix_opens_at = None
    elif win["is_vix_gth_window"] and gth_has_es and (es_live_now or win["is_es_window"]):
        gth_status = "GTH_ACTIVE"
        gth_is_active = True
        gth_is_es_live = es_live_now
        gth_is_vix_live = ("LIVE" in live_vix_src) or (
            state.gth_session_date == today_et and has_gth_hist
        ) or (dtime(16, 0) <= now_et.time() < dtime(16, 15))

        if dtime(3, 15) <= now_et.time() < dtime(9, 15):
            # Morning pre-market GTH for today's upcoming cash session: reference yesterday's official RTH closes
            g_ref_spx = state.eod_spx_close if state.eod_spx_close else spx_base
            g_ref_vix = state.eod_vix_close if state.eod_vix_close else vix_base
            g_basis = active_basis
            g_slope = state.gth_slope if state.gth_slope is not None else state.slope
            g_intercept = state.gth_intercept if state.gth_intercept is not None else state.intercept
            g_vix_raw = live_vix_val if ("LIVE" in live_vix_src) else (
                float(state.df_spx_vix_1d_gth['vix'].iloc[-1])
                if (has_gth_hist and state.gth_session_date == today_et)
                else g_ref_vix
            )
            gth_sess_date = today_et
        else:
            # Afternoon curb GTH (16:00-16:15 ET) continuing today's session: reference prior day's closes & today's EOD basis
            g_ref_spx = state.gth_ref_spx if state.gth_ref_spx > 0 else (state.prior_spx_close if state.prior_spx_close > 0 else spx_base)
            g_ref_vix = state.gth_ref_vix if state.gth_ref_vix > 0 else (state.prior_vix_close if state.prior_vix_close > 0 else vix_base)
            g_basis = state.daily_basis_map.get(today_et, active_basis)
            g_slope = state.slope
            g_intercept = state.intercept
            g_vix_raw = live_vix_val if ("LIVE" in live_vix_src) else (
                float(state.df_spx_vix_1d_gth['vix'].iloc[-1])
                if (has_gth_hist and state.gth_session_date == today_et)
                else (state.eod_vix_close or vix_curr)
            )
            gth_sess_date = state.gth_session_date or state.active_session_date

        active_basis = g_basis
        syn_spx_raw = es_curr - float(g_basis)
        g_x = ((syn_spx_raw - g_ref_spx) / g_ref_spx) * 100.0 if g_ref_spx > 0 else 0.0
        g_y = g_vix_raw - g_ref_vix
        g_exp = g_intercept + g_slope * g_x
        g_raw_res = g_y - g_exp
        g_cal_adj = estimate_calendar_adjustment(gth_sess_date or today_et, prior_date_for_cal, g_ref_vix, state.calendar_params)
        g_ov_conf = evaluate_overvix_confirmation(
            raw_residual_pts=g_raw_res,
            expected_vix_pt=g_exp,
            vix_pt_change=g_y,
            calendar_adj=g_cal_adj,
            threshold_pts=state.spx_threshold_pts,
            vx30_metrics=vix_futures_payload.get("vx30"),
            vix3m_pt_change=vix3m_pt,
            beta_vix3m=state.calendar_params.get("beta_vix3m", 0.55),
            is_backwardation=is_inverted,
        )
        g_res = g_ov_conf["clean_residual_pts"] if state.overvix_cal_mode == "calendar_clean" else g_raw_res
        g_over = bool(g_res >= state.spx_threshold_pts)
        is_premarket_gth = (dtime(3, 15) <= now_et.time() < dtime(9, 15))
        g_split = compute_overnight_intraday_split(
            prior_spx=g_ref_spx,
            prior_vix=g_ref_vix,
            open_spx=None if is_premarket_gth else split_open_spx,
            open_vix=None if is_premarket_gth else split_open_vix,
            curr_spx=syn_spx_raw,
            curr_vix=g_vix_raw,
            slope=g_slope,
            intercept=g_intercept,
            open_time=split_open_time,
        )

        gth_syn_spx = round(syn_spx_raw, 2)
        gth_pct = round(g_x, 2)
        gth_vix_val = round(g_vix_raw, 2)
        gth_vix_pt = round(g_y, 2)
        gth_ref_s = round(g_ref_spx, 2)
        gth_ref_v = round(g_ref_vix, 2)
        gth_vix_opens_at = None
        gth_overvix = {
            "expected_vix_pt": round(g_exp, 2),
            "residual_pts": round(g_res, 2),
            "raw_residual_pts": round(g_raw_res, 2),
            "clean_residual_pts": g_ov_conf["clean_residual_pts"],
            "calendar_effect_pts": g_ov_conf["calendar_effect_pts"],
            "cal_mode": state.overvix_cal_mode,
            "calendar": g_cal_adj,
            "confirmation": g_ov_conf,
            "split": g_split,
            "is_overvixed": g_over,
            "status": "OVERVIXED" if g_over else "NORMAL"
        }
        gth_curr_pt = {"x": round(g_x, 2), "y": round(g_y, 2)}
        basis_op = f"- {g_basis:.2f}" if g_basis >= 0 else f"+ {abs(g_basis):.2f}"
        gth_confluence = {
            "tag": "GTH OVERVIX ALERT" if g_over else "GTH NORMAL REGIME",
            "description": (
                f"GTH Spot-Vol Shock: VIX {g_res:+.2f} pts above expected line ({es_sym} Synth SPX {gth_syn_spx:,.2f})."
                if g_over else
                f"GTH Monitoring Live ({es_sym} {basis_op} = {gth_syn_spx:,.2f} | VIX {gth_vix_val:.2f}, Res: {g_res:+.2f} pts). VIX3M at RTH close."
            ),
            "is_dual_alert": False,
            "is_overvix_alert": g_over
        }
        session_status = "GTH_ACTIVE"
        mode_tag = f"GTH LIVE ({es_sym} + VIX)"
    elif win["is_es_window"] and gth_has_es and es_live_now:
        # Overnight ES Globex (16:15-03:15 ET) or morning CBOE handover (09:15-09:30 ET):
        # ES is live, VIX is dormant -> stream Synthetic SPX, pause Overvix residuals cleanly!
        gth_status = "OVERNIGHT_ES_ONLY"
        gth_is_active = False
        gth_is_es_live = True
        gth_is_vix_live = False
        g_ref_spx = state.eod_spx_close if state.eod_spx_close else spx_curr
        g_ref_vix = state.eod_vix_close if state.eod_vix_close else vix_curr
        syn_spx_raw = es_curr - float(active_basis)
        g_x = ((syn_spx_raw - g_ref_spx) / g_ref_spx) * 100.0 if g_ref_spx > 0 else 0.0

        # During 09:15-09:30 handover, preserve last morning GTH VIX print; overnight uses prior close
        if dtime(9, 15) <= now_et.time() < dtime(9, 30) and has_gth_hist and state.gth_session_date == today_et:
            last_vix = float(state.df_spx_vix_1d_gth['vix'].iloc[-1])
            gth_vix_pt = round(last_vix - g_ref_vix, 2)
        else:
            last_vix = g_ref_vix
            gth_vix_pt = 0.0

        gth_syn_spx = round(syn_spx_raw, 2)
        gth_pct = round(g_x, 2)
        gth_vix_val = round(last_vix, 2)
        gth_ref_s = round(g_ref_spx, 2)
        gth_ref_v = round(g_ref_vix, 2)
        gth_sess_date = state.gth_session_date or state.active_session_date
        gth_vix_opens_at = win["vix_opens_at"]
        gth_overvix = {
            "expected_vix_pt": None,
            "residual_pts": None,
            "is_overvixed": False,
            "status": "PAUSED",
            "reason": f"Spot VIX closed (Opens {gth_vix_opens_at})"
        }
        gth_curr_pt = {"x": round(g_x, 2), "y": None}
        basis_op = f"- {active_basis:.2f}" if active_basis >= 0 else f"+ {abs(active_basis):.2f}"
        gth_confluence = {
            "tag": f"OVERNIGHT ES LIVE | VIX @ {gth_vix_opens_at}",
            "description": f"Synthetic SPX ({es_sym} {basis_op} = {gth_syn_spx:,.2f}, {gth_pct:+.2f}%) live. Spot VIX opens {gth_vix_opens_at} — Overvix residuals paused.",
            "is_dual_alert": False,
            "is_overvix_alert": False
        }
        session_status = "OVERNIGHT_ES_ONLY"
        mode_tag = f"OVERNIGHT ES LIVE ({es_sym} | VIX @ {gth_vix_opens_at})"
    else:
        gth_status = "CLOSED"
        gth_is_active = False
        gth_is_es_live = False
        gth_is_vix_live = False
        gth_vix_opens_at = win["vix_opens_at"]
        gth_sess_date = state.gth_session_date or state.active_session_date
        if has_gth_hist:
            last_row = state.df_spx_vix_1d_gth.iloc[-1]
            g_x = float(last_row['spx_pct'])
            g_y = float(last_row['vix_pt'])
            g_spx = float(last_row['spx'])
            g_vix = float(last_row['vix'])
            g_exp = state.intercept + state.slope * g_x
            g_res = g_y - g_exp
            g_over = bool(g_res >= state.spx_threshold_pts)
            gth_syn_spx = round(g_spx, 2)
            gth_pct = round(g_x, 2)
            gth_vix_val = round(g_vix, 2)
            gth_vix_pt = round(g_y, 2)
            gth_ref_s = round(state.gth_ref_spx or spx_base, 2)
            gth_ref_v = round(state.gth_ref_vix or vix_base, 2)
            gth_overvix = {
                "expected_vix_pt": round(g_exp, 2),
                "residual_pts": round(g_res, 2),
                "raw_residual_pts": round(g_res, 2),
                "clean_residual_pts": ov_conf["clean_residual_pts"],
                "calendar_effect_pts": ov_conf["calendar_effect_pts"],
                "cal_mode": state.overvix_cal_mode,
                "calendar": cal_adj,
                "confirmation": ov_conf,
                "split": ov_split,
                "is_overvixed": g_over,
                "status": "OVERVIXED" if g_over else "NORMAL"
            }
            gth_curr_pt = {"x": round(g_x, 2), "y": round(g_y, 2)}
        else:
            gth_syn_spx = round(spx_curr, 2)
            gth_pct = round(curr_x, 2)
            gth_vix_val = round(vix_curr, 2)
            gth_vix_pt = round(curr_y, 2)
            gth_ref_s = round(spx_base, 2)
            gth_ref_v = round(vix_base, 2)
            gth_overvix = {
                "expected_vix_pt": round(expected_vix_pt, 2),
                "residual_pts": round(residual_pts, 2),
                "raw_residual_pts": round(raw_residual_pts, 2),
                "clean_residual_pts": ov_conf["clean_residual_pts"],
                "calendar_effect_pts": ov_conf["calendar_effect_pts"],
                "cal_mode": state.overvix_cal_mode,
                "calendar": cal_adj,
                "confirmation": ov_conf,
                "split": ov_split,
                "is_overvixed": is_overvixed,
                "status": "OVERVIXED" if is_overvixed else "NORMAL"
            }
            gth_curr_pt = {"x": round(curr_x, 2), "y": round(curr_y, 2)}
        gth_confluence = {
            "tag": confluence_tag,
            "description": confluence_desc,
            "is_dual_alert": is_dual_alert,
            "is_overvix_alert": is_overvix_alert
        }

    src_suffix = "" if is_live_rth else (" (PRE-MARKET)" if is_premarket_hour else " (CLOSED)")

    # Determine whether session has started (different for RTH and GTH):
    is_active_today = bool(state.active_session_date and state.active_session_date == today_et and is_weekday)
    if is_active_today:
        # Today's session: RTH starts at 09:30 ET; GTH starts at 03:15 ET
        rth_session_started = bool(is_live_rth or now_et.time() >= dtime(9, 30))
        gth_session_started = bool(
            (gth_status == "GTH_ACTIVE") or
            is_live_rth or
            now_et.time() >= dtime(3, 15)
        )
    else:
        # Completed past session (e.g. weekend viewing Friday or historical replay)
        rth_session_started = True
        gth_session_started = True

    use_next_rth = bool(is_live_rth and state.active_session_date and today_et > state.active_session_date)
    spx_rth_pack = (state.fair_vix_spx_next or state.fair_vix_spx) if use_next_rth else state.fair_vix_spx
    ndx_rth_pack = (state.fair_vix_ndx_next or state.fair_vix_ndx) if use_next_rth else state.fair_vix_ndx
    use_next_gth = bool(
        gth_status == "GTH_ACTIVE"
        and gth_sess_date == today_et
        and state.active_session_date
        and today_et > state.active_session_date
    )
    spx_gth_pack = (state.fair_vix_spx_next or state.fair_vix_spx) if use_next_gth else state.fair_vix_spx

    fair_vix_rth = evaluate_live_fair_vix(
        spx_rth_pack,
        spot_val=spx_curr,
        vol_val=vix_curr,
        spot_pct=curr_x,
        overvix_resid=residual_pts,
        threshold_pts=state.spx_threshold_pts,
    )
    gth_ov_res = gth_overvix.get("residual_pts")
    fair_vix_gth = evaluate_live_fair_vix(
        spx_gth_pack,
        spot_val=gth_syn_spx,
        vol_val=gth_vix_val,
        spot_pct=gth_pct,
        overvix_resid=float(gth_ov_res) if gth_ov_res is not None else 0.0,
        threshold_pts=state.spx_threshold_pts,
    )
    fair_vix_ndx = evaluate_live_fair_vix(
        ndx_rth_pack,
        spot_val=ndx_curr,
        vol_val=vxn_curr,
        spot_pct=curr_ndx_x,
        overvix_resid=residual_ndx_pts,
        threshold_pts=state.ndx_threshold_pts,
    )

    swing_cfg = state.get_swing_config()
    now_hhmm = curr_time_str[:5]
    spx_swing_sess_date = state.active_session_date or today_et
    is_swing_settling = _is_swing_close_settling(now_et, is_live_rth, spx_swing_sess_date)
    spx_swing_ctx = {
        "overvix_resid": round(residual_pts, 2),
        "fair_vix_gap": fair_vix_rth.get("gap_pts"),
        "ts_ratio": round(ratio, 4),
        "calendar_tag": cal_adj.get("session_tag"),
        "calendar_effect_pts": cal_adj.get("calendar_effect_pts"),
    }
    spx_swing_div = evaluate_live_swing_divergence(
        state.df_daily,
        live_spot=spx_curr,
        live_vol=vix_curr,
        session_date=spx_swing_sess_date,
        now_et_hhmm=now_hhmm,
        is_rth_active=is_live_rth,
        is_gth_active=False,
        is_settling=is_swing_settling,
        spot_col="spx",
        vol_col="vix",
        asset_label="SPX",
        vol_label="VIX",
        confluence_ctx=spx_swing_ctx,
        **swing_cfg,
    )
    gth_swing_ctx = {
        "overvix_resid": gth_overvix.get("residual_pts"),
        "fair_vix_gap": fair_vix_gth.get("gap_pts"),
        "ts_ratio": round(ratio, 4),
        "calendar_tag": cal_adj.get("session_tag"),
        "calendar_effect_pts": cal_adj.get("calendar_effect_pts"),
    }
    gth_swing_div = evaluate_live_swing_divergence(
        state.df_daily,
        live_spot=gth_syn_spx,
        live_vol=gth_vix_val,
        session_date=gth_sess_date or today_et,
        now_et_hhmm=now_hhmm,
        is_rth_active=is_live_rth,
        is_gth_active=bool(gth_is_active),
        is_settling=_is_swing_close_settling(now_et, is_live_rth, gth_sess_date or today_et),
        spot_col="spx",
        vol_col="vix",
        asset_label="SPX",
        vol_label="VIX",
        confluence_ctx=gth_swing_ctx,
        **swing_cfg,
    )
    ndx_swing_ctx = {
        "overvix_resid": round(residual_ndx_pts, 2),
        "fair_vix_gap": fair_vix_ndx.get("gap_pts"),
        "ts_ratio": round(ratio, 4),
    }
    ndx_swing_div = evaluate_live_swing_divergence(
        state.df_daily,
        live_spot=ndx_curr,
        live_vol=vxn_curr,
        session_date=spx_swing_sess_date,
        now_et_hhmm=now_hhmm,
        is_rth_active=is_live_rth,
        is_gth_active=False,
        is_settling=is_swing_settling,
        spot_col="ndx",
        vol_col="vxn",
        asset_label="NDX",
        vol_label="VXN",
        confluence_ctx=ndx_swing_ctx,
        **swing_cfg,
    )
    if spx_swing_div.get("active") and spx_swing_div["phase"] in ("CLOSE_WINDOW", "CLOSE_CONFIRMED"):
        act_sd = spx_swing_div["active"]
        sd_lbl = "Bullish Swing Div" if act_sd["direction"] == "BULLISH_LONG" else "Bearish Swing Div"
        confluence_desc += f" [{sd_lbl}: {act_sd['vol_excess_pts']:+.2f} VIX pts vs {act_sd['anchor_date']}]"

    eq_rot = update_equal_delta_rotation(
        state.eq_delta_rotation_ring,
        state.active_session_date or today_et,
        time.time(),
        spx_rr_payload,
        spx_4m_rr_payload,
        history=state.eq_delta_history,
    )
    vp_cor1m = {
        "current": round(cor1m_val, 2) if cor1m_val is not None else None,
        "regime": cor1m_regime,
        "badge": cor1m_badge,
        "is_coiled": cor1m_is_coiled,
    }
    vp_ov_rth = {
        "expected_vix_pt": round(expected_vix_pt, 2),
        "residual_pts": round(residual_pts, 2),
        "raw_residual_pts": round(raw_residual_pts, 2),
        "clean_residual_pts": ov_conf["clean_residual_pts"],
        "calendar_effect_pts": ov_conf["calendar_effect_pts"],
        "calendar": cal_adj,
    }

    tac_sig = None
    try:
        daily_ref = state.df_daily
        ohlc_ref = state.df_daily_ohlc
        if daily_ref is not None and not daily_ref.empty:
            now_tac_ts = time.time()
            tac_key = (str(daily_ref.index[-1])[:10], int(len(daily_ref)), bool(is_live_rth))
            if (
                state.tactical_vp_cache is not None
                and state.tactical_vp_key == tac_key
                and (now_tac_ts - state.tactical_vp_ts) < 30.0
            ):
                tac_sig = state.tactical_vp_cache
            else:
                tac_live_ovr = None
                if is_live_rth and all(v and v > 0 for v in (spx_curr, vix_curr, vix9d_curr, vix3m_curr, vvix_curr, vxn_curr)):
                    spx_hi_t, spx_lo_t = spx_curr, spx_curr
                    if state.df_ts_1d is not None and not state.df_ts_1d.empty and "spx" in state.df_ts_1d.columns:
                        try:
                            spx_hi_t = max(spx_hi_t, float(state.df_ts_1d["spx"].max()))
                            spx_lo_t = min(spx_lo_t, float(state.df_ts_1d["spx"].min()))
                        except Exception:
                            pass
                    tac_live_ovr = {
                        "is_rth": True,
                        "date": today_et,
                        "spx": spx_curr,
                        "spx_high": spx_hi_t,
                        "spx_low": spx_lo_t,
                        "vix": vix_curr,
                        "vix9d": vix9d_curr,
                        "vix3m": vix3m_curr,
                        "vvix": vvix_curr,
                        "vxn": vxn_curr,
                    }
                tac_sig = compute_tactical_playbook_signals(daily_ref, df_daily_ohlc=ohlc_ref, live_override=tac_live_ovr)
                state.tactical_vp_cache = tac_sig
                state.tactical_vp_key = tac_key
                state.tactical_vp_ts = now_tac_ts
    except Exception:
        tac_sig = state.tactical_vp_cache

    spx_vp_snapshot = {
        "session_date": state.active_session_date or today_et,
        "is_historical": False,
        "spx_pct": round(curr_x, 2),
        "vix": round(vix_curr, 2),
        "vix_pt": round(curr_y, 2),
        "vix9d": round(vix9d_curr, 2) if vix9d_curr > 0 else None,
        "vix3m": round(vix3m_curr, 2),
        "ratio_9d_30d": round(ratio_9d_30d, 4) if ratio_9d_30d is not None else None,
        "ratio_30d_90d": round(ratio, 4),
        "intraday_high_ratio_9d_30d": round(state.intraday_high_ratio_9d_30d, 4) if state.intraday_high_ratio_9d_30d > 0 else None,
        "vvix": round(vvix_curr, 2) if vvix_curr > 0 else None,
        "vvix_pt": round(vvix_pt, 2) if vvix_curr > 0 else None,
        "vvix_divergence": vvix_divergence,
        "fair_vix": fair_vix_rth,
        "overvix": vp_ov_rth,
        "cor1m": vp_cor1m,
        "swing_divergence": spx_swing_div,
        "risk_reversal": spx_rr_payload,
        "rr_4m": spx_4m_rr_payload,
        "vix_futures": vix_futures_payload,
        "tactical": tac_sig,
    }
    spx_vol_playbook = evaluate_vol_playbook(spx_vp_snapshot, rotation_metrics=eq_rot)

    gth_ratio_30_90 = (float(gth_vix_val) / float(vix3m_curr)) if (gth_vix_val and vix3m_curr > 0) else ratio
    gth_ratio_9_30 = (float(vix9d_curr) / float(gth_vix_val)) if (vix9d_curr > 0 and gth_vix_val and gth_vix_val > 0) else ratio_9d_30d
    gth_vp_snapshot = {
        **spx_vp_snapshot,
        "session_date": gth_sess_date or state.active_session_date or today_et,
        "spx_pct": gth_pct,
        "vix": gth_vix_val,
        "vix_pt": gth_vix_pt,
        "ratio_9d_30d": round(gth_ratio_9_30, 4) if gth_ratio_9_30 is not None else None,
        "ratio_30d_90d": round(gth_ratio_30_90, 4),
        "fair_vix": fair_vix_gth,
        "overvix": gth_overvix if gth_overvix.get("residual_pts") is not None else vp_ov_rth,
        "swing_divergence": gth_swing_div,
    }
    gth_vol_playbook = evaluate_vol_playbook(gth_vp_snapshot, rotation_metrics=eq_rot)

    payload = {
        "timestamp": curr_time_str,
        "datetime": curr_dt_str,
        "session_date": state.active_session_date,
        "hist_version": state.hist_version,
        "opt_ts_version": state.opt_ts_version,
        "trades_version": state.trades_version,
        "mode": mode_tag,
        "is_rth_active": is_live_rth,
        "session_status": session_status,
        "rth_session_started": rth_session_started,
        "gth_session_started": gth_session_started,
        "premarket": {
            "is_premarket": is_premarket_hour,
            "gth_vix": round(live_vix_val, 2) if "LIVE" in live_vix_src else round(state.eod_vix_close or state.latest_vix_close, 2),
            "gth_vix_change": round(live_vix_val - (state.eod_vix_close or state.latest_vix_close), 2) if "LIVE" in live_vix_src else 0.0,
            "vix_source": live_vix_src,
            "session_date": state.active_session_date,
            "opens_at": "09:30 ET"
        },
        "gth": {
            "available": bool(gth_has_es or has_gth_hist),
            "session_status": gth_status,
            "session_started": gth_session_started,
            "is_gth_active": gth_is_active,
            "is_es_live": gth_is_es_live,
            "is_vix_live": gth_is_vix_live,
            "synthetic_spx": gth_syn_spx,
            "spx_pct_change": gth_pct,
            "es_price": round(es_curr, 2) if es_curr > 0 else None,
            "es_symbol": es_sym,
            "basis": round(active_basis, 2) if active_basis is not None else None,
            "basis_source": state.es_basis_source,
            "basis_date": state.es_basis_date,
            "vix": gth_vix_val,
            "vix_pt_change": gth_vix_pt,
            "vix_opens_at": gth_vix_opens_at,
            "ref_spx": gth_ref_s,
            "ref_vix": gth_ref_v,
            "session_date": gth_sess_date,
            "rolling_corr": round(state.current_rolling_corr_gth, 3),
            "corr_5d": round(state.corr_5d_gth, 3),
            "corr_10d": round(state.corr_10d_gth, 3),
            "model": {
                "r_squared": round(state.gth_r_squared if (gth_status == "GTH_ACTIVE" and dtime(3, 15) <= now_et.time() < dtime(9, 30) and state.gth_r_squared is not None) else state.r_squared, 4),
                "slope": round(state.gth_slope if (gth_status == "GTH_ACTIVE" and dtime(3, 15) <= now_et.time() < dtime(9, 30) and state.gth_slope is not None) else state.slope, 4),
                "vol_slope": round(state.gth_vol_slope if (gth_status == "GTH_ACTIVE" and dtime(3, 15) <= now_et.time() < dtime(9, 30) and state.gth_vol_slope is not None) else state.vol_slope, 4),
                "intercept": round(state.gth_intercept if (gth_status == "GTH_ACTIVE" and dtime(3, 15) <= now_et.time() < dtime(9, 30) and state.gth_intercept is not None) else state.intercept, 4),
                "window_days": state.window_days,
                "threshold_pts": round(state.spx_threshold_pts, 2),
            },
            "overvix": gth_overvix,
            "fair_vix": fair_vix_gth,
            "swing_divergence": gth_swing_div,
            "vol_playbook": gth_vol_playbook,
            "current_point": gth_curr_pt,
            "confluence": gth_confluence,
        },
        "connection": {
            "connected": state.is_connected,
            "port": state.port,
            "clientId": state.client_id
        },
        "market": {
            "spx": {
                "current": round(spx_curr, 2),
                "pct_change": round(curr_x, 2),
                "source": spx_src if is_live_rth else f"OFFICIAL SETTLEMENT{src_suffix}"
            },
            "vix": {
                "current": round(vix_curr, 2),
                "pt_change": round(curr_y, 2),
                "source": vix_src if is_live_rth else f"OFFICIAL SETTLEMENT{src_suffix}"
            },
            "vix3m": {
                "current": round(vix3m_curr, 2),
                "pt_change": round(vix3m_pt, 2),
                "source": vix3m_src if is_live_rth else f"OFFICIAL SETTLEMENT{src_suffix}"
            },
            "vix9d": {
                "current": round(vix9d_curr, 2) if vix9d_curr > 0 else None,
                "pt_change": round(vix9d_pt, 2) if vix9d_curr > 0 else None,
                "source": vix9d_src if is_live_rth else f"OFFICIAL SETTLEMENT{src_suffix}"
            },
            "vix1d": {
                "current": round(vix1d_curr, 2) if vix1d_curr > 0 else None,
                "pt_change": round(vix1d_pt, 2) if vix1d_curr > 0 else None,
                "source": vix1d_src if is_live_rth else f"OFFICIAL SETTLEMENT{src_suffix}"
            },
            "vvix": {
                "current": round(vvix_curr, 2) if vvix_curr > 0 else None,
                "pt_change": round(vvix_pt, 2) if vvix_curr > 0 else None,
                "source": vvix_src if is_live_rth else f"OFFICIAL SETTLEMENT{src_suffix}"
            }
        },
        "reference_closes": {
            "date": state.latest_ref_date,
            "spx": round(state.latest_spx_close, 2),
            "vix": round(state.latest_vix_close, 2),
            "vix3m": round(state.latest_vix3m_close, 2),
            "vix9d": round(state.latest_vix9d_close, 2) if state.latest_vix9d_close > 0 else None,
            "vix1d": round(state.latest_vix1d_close, 2) if state.latest_vix1d_close > 0 else None,
            "vvix": round(state.latest_vvix_close, 2) if state.latest_vvix_close > 0 else None,
            "ndx": round(state.latest_ndx_close, 2),
            "vxn": round(state.latest_vxn_close, 2),
        },
        "vix9d": {
            "current": round(vix9d_curr, 2) if vix9d_curr > 0 else None,
            "pt_change": round(vix9d_pt, 2) if vix9d_curr > 0 else None,
            "ratio_9d_30d": round(ratio_9d_30d, 4) if ratio_9d_30d is not None else None,
            "is_front_kink": is_front_kink,
            "regime": vix9d_regime,
            "intraday_high_ratio": round(state.intraday_high_ratio_9d_30d, 4) if state.intraday_high_ratio_9d_30d > 0 else None,
            "intraday_low_ratio": round(state.intraday_low_ratio_9d_30d, 4) if state.intraday_low_ratio_9d_30d > 0 else None,
        },
        "vix1d": {
            "current": round(vix1d_curr, 2) if vix1d_curr > 0 else None,
            "pt_change": round(vix1d_pt, 2) if vix1d_curr > 0 else None,
            "ratio_1d_9d": round(ratio_1d_9d, 4) if ratio_1d_9d is not None else None,
            "ratio_1d_30d": round(ratio_1d_30d, 4) if ratio_1d_30d is not None else None,
            "is_1d_spike": is_1d_spike,
            "regime": vix1d_regime,
            "intraday_high_ratio_1d_9d": round(state.intraday_high_ratio_1d_9d, 4) if state.intraday_high_ratio_1d_9d > 0 else None,
            "intraday_low_ratio_1d_9d": round(state.intraday_low_ratio_1d_9d, 4) if state.intraday_low_ratio_1d_9d > 0 else None,
            "intraday_high_ratio_1d_30d": round(state.intraday_high_ratio_1d_30d, 4) if state.intraday_high_ratio_1d_30d > 0 else None,
            "intraday_low_ratio_1d_30d": round(state.intraday_low_ratio_1d_30d, 4) if state.intraday_low_ratio_1d_30d > 0 else None,
        },
        "vvix": {
            "current": round(vvix_curr, 2) if vvix_curr > 0 else None,
            "pt_change": round(vvix_pt, 2) if vvix_curr > 0 else None,
            "vvix_vix_ratio": round(vvix_vix_ratio, 3) if vvix_vix_ratio is not None else None,
            "regime": vvix_regime,
            "divergence": vvix_divergence,
            "intraday_high": round(state.intraday_high_vvix, 2) if state.intraday_high_vvix > 0 else None,
            "intraday_low": round(state.intraday_low_vvix, 2) if state.intraday_low_vvix > 0 else None,
        },
        "model": {
            "r_squared": round(state.r_squared, 4),
            "slope": round(state.slope, 4),
            "vol_slope": round(state.vol_slope, 4),
            "intercept": round(state.intercept, 4),
            "window_days": state.window_days,
            "threshold_pts": round(state.spx_threshold_pts, 2),
            "overvix_cal_mode": state.overvix_cal_mode
        },
        "overvix": {
            "expected_vix_pt": round(expected_vix_pt, 2),
            "residual_pts": round(residual_pts, 2),
            "raw_residual_pts": round(raw_residual_pts, 2),
            "clean_residual_pts": ov_conf["clean_residual_pts"],
            "calendar_effect_pts": ov_conf["calendar_effect_pts"],
            "cal_mode": state.overvix_cal_mode,
            "calendar": cal_adj,
            "confirmation": ov_conf,
            "split": ov_split,
            "is_overvixed": is_overvixed,
            "status": "OVERVIXED" if is_overvixed else "NORMAL"
        },
        "term_structure": {
            "ratio": round(ratio, 4),
            "is_inverted": is_inverted,
            "is_flattening": is_flattening,
            "regime": "BACKWARDATION" if is_inverted else ("FLATTENING" if is_flattening else "CONTANGO"),
            "forward_vol": spx_vol_playbook["forward_vol"],
            "intraday": {
                "high": round(state.intraday_high_ratio, 4),
                "low": round(state.intraday_low_ratio, 4),
                "open": round(state.intraday_open_ratio, 4),
                "change_pts": round(ratio_change_pts, 4),
                "change_pct": round(ratio_change_pct, 2),
                "latest_time": curr_time_str[:5]
            }
        },
        "correlation": {
            "rolling_corr": round(corr_val, 3),
            "corr_5d": round(state.corr_5d, 3),
            "corr_10d": round(state.corr_10d, 3),
            "corr_1y": round(state.corr_1y, 3),
            "status": corr_status,
            "badge": corr_badge,
            "desc": corr_desc
        },
        "cor1m": {
            "current": round(cor1m_val, 2) if cor1m_val is not None else None,
            "regime": cor1m_regime,
            "badge": cor1m_badge,
            "is_coiled": cor1m_is_coiled
        },
        "risk_reversal": spx_rr_payload,
        "rr_4m": spx_4m_rr_payload,
        "vix_futures": vix_futures_payload,
        "fair_vix": fair_vix_rth,
        "swing_divergence": spx_swing_div,
        "vol_playbook": spx_vol_playbook,
        "confluence": {
            "tag": confluence_tag,
            "description": confluence_desc,
            "is_dual_alert": is_dual_alert,
            "is_overvix_alert": is_overvix_alert,
            "is_inversion_alert": is_inversion_alert,
            "is_normal": is_normal
        },
        "current_point": {
            "x": round(curr_x, 2),
            "y": round(curr_y, 2)
        },
        "ndx": {
            "market": {
                "current": round(ndx_curr, 2),
                "pct_change": round(curr_ndx_x, 2),
                "source": ndx_src if is_live_rth else f"OFFICIAL SETTLEMENT{src_suffix}",
                "vxn": {
                    "current": round(vxn_curr, 2),
                    "pt_change": round(curr_ndx_y, 2),
                    "source": vxn_src if is_live_rth else f"OFFICIAL SETTLEMENT{src_suffix}"
                }
            },
            "model": {
                "r_squared": round(state.ndx_r_squared, 4),
                "slope": round(state.ndx_slope, 4),
                "vol_slope": round(state.ndx_vol_slope, 4),
                "intercept": round(state.ndx_intercept, 4),
                "window_days": state.window_days,
                "threshold_pts": round(state.ndx_threshold_pts, 2)
            },
            "overvix": {
                "expected_vol_pt": round(expected_vxn_pt, 2),
                "residual_pts": round(residual_ndx_pts, 2),
                "is_overvixed": is_overvxned,
                "status": "OVER-VXN" if is_overvxned else "NORMAL"
            },
            "correlation": {
                "rolling_corr": round(corr_ndx_val, 3),
                "corr_5d": round(state.corr_5d_ndx, 3),
                "corr_10d": round(state.corr_10d_ndx, 3),
                "corr_1y": round(state.corr_1y_ndx, 3),
                "status": ndx_corr_status,
                "badge": ndx_corr_badge
            },
            "risk_reversal": None,
            "rr_4m": None,
            "fair_vix": fair_vix_ndx,
            "swing_divergence": ndx_swing_div,
        "confluence": {
                "tag": ndx_confluence_tag,
                "description": ndx_confluence_desc,
                "is_overvixed": is_overvxned
            },
            "current_point": {
                "x": round(curr_ndx_x, 2),
                "y": round(curr_ndx_y, 2)
            }
        },
        "tech_vol": {
            "spread": round(tech_spread, 2),
            "ratio": round(tech_ratio, 4),
            "prior_spread": round(state.prior_tech_spread_close, 2),
            "prior_ratio": round(state.prior_tech_ratio_close, 4),
            "change_pts": round(tech_spread_change, 2),
            "intraday": {
                "low": round(state.tech_spread_low, 2),
                "high": round(state.tech_spread_high, 2),
                "open": round(state.tech_spread_open, 2),
                "ratio_low": round(state.tech_ratio_low, 4),
                "ratio_high": round(state.tech_ratio_high, 4)
            }
        }
    }
    return _sanitize_json_floats(payload)


# ==============================================================================
# FASTAPI APPLICATION & LIFESPAN
# ==============================================================================
background_broadcast_task = None

async def broadcast_loop():
    """
    Push synchronized live data snapshots to all connected WebSockets,
    and monitor/reconnect IBKR connection if dropped or offline.
    """
    last_reconnect_attempt = 0
    last_hist_refresh = time.time()
    last_gth_refresh = time.time()

    while True:
        try:
            await asyncio.sleep(state.interval)
            now = time.time()
            now_et = datetime.now(pytz.timezone('US/Eastern'))
            today_et = now_et.strftime('%Y-%m-%d')
            is_weekday = (now_et.weekday() < 5)

            # Auto-reconnect check if IBKR is offline
            if not state.is_connected or (state.ib and not state.ib.isConnected()):
                state.is_connected = False
                if now - last_reconnect_attempt >= 5.0:
                    last_reconnect_attempt = now
                    try:
                        await connect_and_init_ibkr(DEFAULT_IBKR_HOST, state.port, state.client_id)
                    except Exception as e:
                        print(f"[IBKR Reconnect] Still waiting for TWS/Gateway: {e}")

            # Paced historical syncs within IBKR 60 req / 10 min limit:
            # - Pre-market / GTH (03:15-09:15 & 16:00-16:15 ET): lightweight 2-req ES+VIX sync every 60s
            # - RTH (09:30-16:00 ET) & post-close settlement (16:00-17:15 ET): full 16-req sync every 180s
            if state.is_connected and state.ib and state.ib.isConnected() and not state.is_refreshing_history:
                win_loop = classify_market_window(now_et)
                should_full_refresh = False
                should_gth_refresh = False

                if is_weekday and win_loop["is_vix_gth_window"] and not win_loop["is_rth_window"]:
                    if (dtime(3, 15) <= now_et.time() < dtime(9, 15)) and (state.gth_session_date != today_et) and (now - last_gth_refresh >= 60.0):
                        should_gth_refresh = True
                    elif now - last_gth_refresh >= 60.0:
                        should_gth_refresh = True

                if is_weekday:
                    # 09:30 ET RTH open transition when active session is still prior day (with holiday cooldown)
                    if (now_et.time() >= dtime(9, 30)) and (state.active_session_date != today_et) and (now - last_hist_refresh >= 180.0):
                        should_full_refresh = True
                    # Periodic full refresh every 180s during RTH (09:30-16:00)
                    elif win_loop["is_rth_window"] and (now - last_hist_refresh >= 180.0):
                        should_full_refresh = True
                    # Post-close settlement window (16:00 to 17:15 ET) every 180s
                    elif (dtime(16, 0) <= now_et.time() < dtime(17, 15)) and (now - last_hist_refresh >= 180.0):
                        should_full_refresh = True
                    # Post-close final sync immediately after 16:00 ET and once after 16:16 ET (with 60s cooldown)
                    elif (now_et.time() >= dtime(16, 0)) and (last_hist_refresh < datetime.combine(now_et.date(), dtime(16, 0)).replace(tzinfo=ET_TZ).timestamp()) and (now - last_hist_refresh >= 60.0):
                        should_full_refresh = True
                    elif (now_et.time() >= dtime(16, 16)) and (state.last_eod_basis_sync_date != today_et) and (now - last_hist_refresh >= 60.0):
                        should_full_refresh = True
                        state.last_eod_basis_sync_date = today_et

                if should_full_refresh:
                    last_hist_refresh = now
                    last_gth_refresh = now
                    try:
                        print(f"[Intraday Sync] Refreshing historical data at {now_et.strftime('%H:%M:%S')} ET...")
                        await refresh_historical_data()
                        if win_loop["is_rth_window"] and state.live_bars_date != today_et:
                            await subscribe_live_bar_streams(today_et)
                        elif not win_loop["is_rth_window"] and state.live_bars:
                            cancel_live_bar_streams()
                    except Exception as e:
                        print(f"[Intraday Sync Error] {e}")
                elif should_gth_refresh:
                    last_gth_refresh = now
                    try:
                        await refresh_gth_intraday()
                    except Exception as e:
                        print(f"[GTH Sync Error] {e}")

                # Periodic SPX Options Term Structure & FIV snapshot refresh every 30 min across weekday GTH + pre-open + RTH
                if (
                    is_weekday
                    and (win_loop["is_rth_window"] or win_loop["is_vix_gth_window"] or (dtime(9, 15) <= now_et.time() < dtime(9, 30)))
                    and state.active_websockets
                    and not state.opt_ts_is_refreshing
                    and (now - state.opt_ts_last_refresh_ts >= 1800.0)
                ):
                    asyncio.create_task(fetch_spx_option_term_structure(state.ib))

                # Scheduled hourly RTH auto-mark for open trades (runs even with no active browser tabs)
                if not state.is_auto_marking_trades:
                    mark_slot = get_rth_hourly_mark_slot(now_et)
                    if mark_slot and mark_slot != state.last_auto_mark_slot:
                        asyncio.create_task(run_scheduled_trade_marks(mark_slot))

            if not state.active_websockets:
                continue

            payload = compute_live_payload()
            disconnected = []

            for ws in state.active_websockets:
                try:
                    await ws.send_json(payload)
                except Exception:
                    disconnected.append(ws)

            for ws in disconnected:
                if ws in state.active_websockets:
                    state.active_websockets.remove(ws)

        except asyncio.CancelledError:
            break
        except Exception as e:
            await asyncio.sleep(1.0)


@asynccontextmanager
async def lifespan(app: FastAPI):
    global background_broadcast_task
    loop = asyncio.get_running_loop()
    prev_handler = loop.get_exception_handler()

    def _proactor_safe_exception_handler(lp, context):
        exc = context.get("exception")
        handle_repr = str(context.get("handle", "")) + " " + str(context.get("message", ""))
        if isinstance(exc, OSError) and "_ProactorBasePipeTransport._call_connection_lost" in handle_repr:
            winerr = getattr(exc, "winerror", None)
            if isinstance(exc, ConnectionResetError) or winerr in (10054, 10053, 10038):
                return
        if prev_handler is not None:
            prev_handler(lp, context)
        else:
            lp.default_exception_handler(context)

    loop.set_exception_handler(_proactor_safe_exception_handler)

    print("\n" + "=" * 65)
    print("STARTING OVERVIX & VIX/VIX3M UNIFIED DASHBOARD")
    print("=" * 65)

    await connect_and_init_ibkr(DEFAULT_IBKR_HOST, state.port, state.client_id)
    background_broadcast_task = asyncio.create_task(broadcast_loop())

    yield

    print("\n[Dashboard] Shutting down...")
    if background_broadcast_task:
        background_broadcast_task.cancel()

    if state.ib and state.ib.isConnected():
        print("[IBKR] Unsubscribing market data and disconnecting...")
        try:
            cancel_live_bar_streams()
            if state.spx_contract: state.ib.cancelMktData(state.spx_contract)
            if state.vix_contract: state.ib.cancelMktData(state.vix_contract)
            if state.vix3m_contract: state.ib.cancelMktData(state.vix3m_contract)
            if state.vix9d_contract and state.vix9d_contract.conId: state.ib.cancelMktData(state.vix9d_contract)
            if state.vix1d_contract and state.vix1d_contract.conId: state.ib.cancelMktData(state.vix1d_contract)
            if state.vvix_contract and state.vvix_contract.conId: state.ib.cancelMktData(state.vvix_contract)
            if state.ndx_contract: state.ib.cancelMktData(state.ndx_contract)
            if state.vxn_contract: state.ib.cancelMktData(state.vxn_contract)
            if state.es_contract: state.ib.cancelMktData(state.es_contract)
            if state.cor1m_contract: state.ib.cancelMktData(state.cor1m_contract)
            for t_info in state.spx_rr_tenors.values():
                for ck in ("put_contract", "atm_contract", "call_contract", "put10_contract", "call10_contract"):
                    if t_info.get(ck): state.ib.cancelMktData(t_info[ck])
            if state.spx_4m_rr_call_contract: state.ib.cancelMktData(state.spx_4m_rr_call_contract)
            if state.spx_4m_rr_put_contract: state.ib.cancelMktData(state.spx_4m_rr_put_contract)
            state.ib.disconnect()
        except Exception:
            pass
    print("[Dashboard] Shutdown complete.")


app = FastAPI(title="Overvix & Term Structure Terminal", lifespan=lifespan)

# Mount static files
static_dir = os.path.join(os.path.dirname(__file__), 'static')
app.mount("/static", StaticFiles(directory=static_dir), name="static")


@app.get("/")
async def get_index():
    index_file = os.path.join(static_dir, 'index.html')
    return FileResponse(index_file)


@app.get("/favicon.ico", include_in_schema=False)
async def get_favicon():
    favicon_file = os.path.join(static_dir, 'favicon.ico')
    return FileResponse(favicon_file)


@app.get("/manifest.json", include_in_schema=False)
@app.get("/manifest.webmanifest", include_in_schema=False)
async def get_manifest():
    manifest_file = os.path.join(static_dir, 'manifest.json')
    return FileResponse(manifest_file, media_type="application/manifest+json")


@app.get("/sw.js", include_in_schema=False)
async def get_service_worker():
    sw_file = os.path.join(static_dir, 'sw.js')
    return FileResponse(
        sw_file,
        media_type="application/javascript",
        headers={
            "Service-Worker-Allowed": "/",
            "Cache-Control": "no-cache, no-store, must-revalidate"
        }
    )


@app.get("/api/bootstrap")
async def get_bootstrap():
    """
    Deliver full historical & intraday datasets for instant client charting:
      - 60-day Spot-Vol points
      - 1D intraday 1-minute bars (Term Structure & SPX-VIX Correlation)
      - 5D weekly 5-minute bars
      - 1Y macro daily bars
    """
    live = compute_live_payload()

    # Format Spot-Vol history (SPX)
    x_hist = [round(float(v), 2) for v in state.df_spotvol['spx_pct'].tolist()] if not state.df_spotvol.empty else []
    y_hist = [round(float(v), 2) for v in state.df_spotvol['vix_pt'].tolist()] if not state.df_spotvol.empty else []
    dates_sv = [str(d)[:10] for d in state.df_spotvol.index] if not state.df_spotvol.empty else []
    col_s = 'spx_close' if 'spx_close' in state.df_spotvol.columns else ('spx' if 'spx' in state.df_spotvol.columns else None)
    col_v = 'vix_close' if 'vix_close' in state.df_spotvol.columns else ('vix' if 'vix' in state.df_spotvol.columns else None)
    spx_hist = [round(float(v), 2) for v in state.df_spotvol[col_s].tolist()] if (not state.df_spotvol.empty and col_s) else []
    vix_hist = [round(float(v), 2) for v in state.df_spotvol[col_v].tolist()] if (not state.df_spotvol.empty and col_v) else []

    # Format Spot-Vol history (NDX)
    x_ndx_hist = [round(float(v), 2) for v in state.df_spotvol_ndx['ndx_pct'].tolist()] if not state.df_spotvol_ndx.empty else []
    y_ndx_hist = [round(float(v), 2) for v in state.df_spotvol_ndx['vxn_pt'].tolist()] if not state.df_spotvol_ndx.empty else []
    dates_ndx_sv = [str(d)[:10] for d in state.df_spotvol_ndx.index] if not state.df_spotvol_ndx.empty else []
    col_ns = 'ndx_close' if 'ndx_close' in state.df_spotvol_ndx.columns else ('ndx' if 'ndx' in state.df_spotvol_ndx.columns else None)
    col_nv = 'vxn_close' if 'vxn_close' in state.df_spotvol_ndx.columns else ('vxn' if 'vxn' in state.df_spotvol_ndx.columns else None)
    ndx_hist = [round(float(v), 2) for v in state.df_spotvol_ndx[col_ns].tolist()] if (not state.df_spotvol_ndx.empty and col_ns) else []
    vxn_hist = [round(float(v), 2) for v in state.df_spotvol_ndx[col_nv].tolist()] if (not state.df_spotvol_ndx.empty and col_nv) else []

    # Helper to convert DatetimeIndex cleanly to US/Eastern ISO strings for Plotly
    def to_eastern_dt_list(idx):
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

    # Format Dynamic Correlation across all 8 multi-timeframe horizons
    def format_corr_df(df, col_x='spx_pct', col_y='vix_pt', is_daily=False):
        if df.empty or col_x not in df.columns or col_y not in df.columns:
            return {"times": [], "dates": [], "spx_pct": [], "vix_pt": [], "ndx_pct": [], "vxn_pt": [], "spot_raw": [], "vol_raw": [], "rolling_corr": []}
        if is_daily:
            times = [str(d)[:10] for d in df.index]
        else:
            times = to_eastern_dt_list(df.index)
        x_vals = [round(float(v), 2) for v in df[col_x].tolist()]
        y_vals = [round(float(v), 2) for v in df[col_y].tolist()]
        spot_raw = [round(float(v), 2) for v in df['spx'].tolist()] if 'spx' in df.columns else ([round(float(v), 2) for v in df['ndx'].tolist()] if 'ndx' in df.columns else [])
        vol_raw = [round(float(v), 2) for v in df['vix'].tolist()] if 'vix' in df.columns else ([round(float(v), 2) for v in df['vxn'].tolist()] if 'vxn' in df.columns else [])
        res = {
            "times": times,
            "dates": times,
            "spx_pct": x_vals,
            "vix_pt": y_vals,
            "ndx_pct": x_vals,
            "vxn_pt": y_vals,
            "spot_raw": spot_raw,
            "vol_raw": vol_raw,
            "rolling_corr": [round(float(v), 3) for v in df['rolling_corr'].tolist()] if 'rolling_corr' in df.columns else []
        }
        if 'spx' in df.columns:
            res["spx_raw"] = spot_raw
        if 'vix' in df.columns:
            res["vix_raw"] = vol_raw
        if 'ndx' in df.columns:
            res["ndx_raw"] = spot_raw
        if 'vxn' in df.columns:
            res["vxn_raw"] = vol_raw
        if 'is_gth' in df.columns:
            res["is_gth"] = [int(v) for v in df['is_gth'].tolist()]
        return res

    # Format SPX & VIX Correlation across 9 horizons (+ GTH-enabled 1D/5D/10D)
    corr_1d = format_corr_df(state.df_spx_vix_1d, 'spx_pct', 'vix_pt')
    corr_1d_gth = format_corr_df(state.df_spx_vix_1d_gth, 'spx_pct', 'vix_pt')
    corr_5d = format_corr_df(state.df_spx_vix_5d, 'spx_pct', 'vix_pt')
    corr_5d_gth = format_corr_df(state.df_spx_vix_5d_gth, 'spx_pct', 'vix_pt')
    corr_10d = format_corr_df(state.df_spx_vix_10d, 'spx_pct', 'vix_pt')
    corr_10d_gth = format_corr_df(state.df_spx_vix_10d_gth, 'spx_pct', 'vix_pt')
    corr_1m = format_corr_df(state.df_spx_vix_1m, 'spx_pct', 'vix_pt')
    corr_3m = format_corr_df(state.df_spx_vix_3m, 'spx_pct', 'vix_pt')
    corr_6m = format_corr_df(state.df_spx_vix_6m, 'spx_pct', 'vix_pt')
    corr_ytd = format_corr_df(state.df_spx_vix_ytd, 'spx_pct', 'vix_pt', is_daily=True)
    corr_1y = format_corr_df(state.df_spx_vix_1y, 'spx_pct', 'vix_pt', is_daily=True)
    corr_max = format_corr_df(state.df_spx_vix_max, 'spx_pct', 'vix_pt', is_daily=True)

    # Format NDX & VXN Correlation across 9 horizons
    corr_ndx_1d = format_corr_df(state.df_ndx_vxn_1d, 'ndx_pct', 'vxn_pt')
    corr_ndx_5d = format_corr_df(state.df_ndx_vxn_5d, 'ndx_pct', 'vxn_pt')
    corr_ndx_10d = format_corr_df(state.df_ndx_vxn_10d, 'ndx_pct', 'vxn_pt')
    corr_ndx_1m = format_corr_df(state.df_ndx_vxn_1m, 'ndx_pct', 'vxn_pt')
    corr_ndx_3m = format_corr_df(state.df_ndx_vxn_3m, 'ndx_pct', 'vxn_pt')
    corr_ndx_6m = format_corr_df(state.df_ndx_vxn_6m, 'ndx_pct', 'vxn_pt')
    corr_ndx_ytd = format_corr_df(state.df_ndx_vxn_ytd, 'ndx_pct', 'vxn_pt', is_daily=True)
    corr_ndx_1y = format_corr_df(state.df_ndx_vxn_1y, 'ndx_pct', 'vxn_pt', is_daily=True)
    corr_ndx_max = format_corr_df(state.df_ndx_vxn_max, 'ndx_pct', 'vxn_pt', is_daily=True)

    # Format Term Structure across 8 horizons (includes nullable VIX9D, VIX1D & VVIX series)
    def format_ts_df(df, is_daily=False):
        if df.empty or 'vix' not in df.columns or 'vix3m' not in df.columns:
            return {
                "times": [], "dates": [], "vix": [], "vix3m": [], "ratio": [],
                "vix9d": [], "ratio_9d_30d": [], "vix1d": [], "ratio_1d_9d": [], "ratio_1d_30d": [],
                "vvix": [], "vvix_vix_ratio": []
            }
        if is_daily:
            times = [str(d)[:10] for d in df.index]
        else:
            times = to_eastern_dt_list(df.index)

        def _nullable_col(col_name: str, decimals: int):
            if col_name not in df.columns:
                return []
            out = []
            for val in df[col_name].tolist():
                try:
                    fv = float(val)
                    out.append(round(fv, decimals) if math.isfinite(fv) else None)
                except (TypeError, ValueError):
                    out.append(None)
            return out

        return {
            "times": times,
            "dates": times,
            "vix": [round(float(v), 2) for v in df['vix'].tolist()],
            "vix3m": [round(float(v), 2) for v in df['vix3m'].tolist()],
            "ratio": [round(float(v), 4) for v in df['ratio'].tolist()] if 'ratio' in df.columns else [],
            "vix9d": _nullable_col('vix9d', 2),
            "ratio_9d_30d": _nullable_col('ratio_9d_30d', 4),
            "vix1d": _nullable_col('vix1d', 2),
            "ratio_1d_9d": _nullable_col('ratio_1d_9d', 4),
            "ratio_1d_30d": _nullable_col('ratio_1d_30d', 4),
            "vvix": _nullable_col('vvix', 2),
            "vvix_vix_ratio": _nullable_col('vvix_vix_ratio', 3),
        }

    ts_1d = format_ts_df(state.df_ts_1d)
    ts_5d = format_ts_df(state.df_ts_5d)
    ts_10d = format_ts_df(state.df_ts_10d)
    ts_1m = format_ts_df(state.df_ts_1m)
    ts_3m = format_ts_df(state.df_ts_3m)
    ts_6m = format_ts_df(state.df_ts_6m)
    ts_ytd = format_ts_df(state.df_ts_ytd, is_daily=True)
    ts_1y = format_ts_df(state.df_ts_1y, is_daily=True)
    ts_max = format_ts_df(state.df_ts_max, is_daily=True)

    # Format Tech Vol Spread & Ratio across 8 horizons
    def format_tech_vol_df(df, is_daily=False):
        if df.empty or 'spread' not in df.columns or 'ratio' not in df.columns:
            return {"times": [], "dates": [], "spread": [], "ratio": [], "vxn": [], "vix": []}
        if is_daily:
            times = [str(d)[:10] for d in df.index]
        else:
            times = to_eastern_dt_list(df.index)
        return {
            "times": times,
            "dates": times,
            "spread": [round(float(v), 2) for v in df['spread'].tolist()],
            "ratio": [round(float(v), 4) for v in df['ratio'].tolist()],
            "vxn": [round(float(v), 2) for v in df['vxn'].tolist()] if 'vxn' in df.columns else [],
            "vix": [round(float(v), 2) for v in df['vix'].tolist()] if 'vix' in df.columns else []
        }

    tech_vol_1d = format_tech_vol_df(state.df_tech_vol_1d)
    tech_vol_5d = format_tech_vol_df(state.df_tech_vol_5d)
    tech_vol_10d = format_tech_vol_df(state.df_tech_vol_10d)
    tech_vol_1m = format_tech_vol_df(state.df_tech_vol_1m)
    tech_vol_3m = format_tech_vol_df(state.df_tech_vol_3m)
    tech_vol_6m = format_tech_vol_df(state.df_tech_vol_6m)
    tech_vol_ytd = format_tech_vol_df(state.df_tech_vol_ytd, is_daily=True)
    tech_vol_1y = format_tech_vol_df(state.df_tech_vol_1y, is_daily=True)
    tech_vol_max = format_tech_vol_df(state.df_tech_vol_max, is_daily=True)

    # Resolve session-aligned Fair VIX model packs for RTH, NDX, and live Pre-Market GTH
    now_et_boot = datetime.now(ET_TZ)
    today_et_boot = now_et_boot.strftime('%Y-%m-%d')
    sd_settled_max_date = _get_swing_settled_max_date(now_et_boot)
    use_next_rth_boot = bool(
        live.get("session_status") == "REGULAR_RTH"
        and state.active_session_date
        and today_et_boot > state.active_session_date
    )
    gth_live_boot = live.get("gth") or {}
    use_next_gth_boot = bool(
        gth_live_boot.get("session_status") == "GTH_ACTIVE"
        and gth_live_boot.get("session_date") == today_et_boot
        and state.active_session_date
        and today_et_boot > state.active_session_date
    )
    spx_rth_pack_boot = (state.fair_vix_spx_next or state.fair_vix_spx) if use_next_rth_boot else state.fair_vix_spx
    ndx_rth_pack_boot = (state.fair_vix_ndx_next or state.fair_vix_ndx) if use_next_rth_boot else state.fair_vix_ndx
    spx_gth_pack_boot = (state.fair_vix_spx_next or state.fair_vix_spx) if use_next_gth_boot else state.fair_vix_spx

    # Attach datasets to live NDX and Tech Vol sub-objects
    ndx_bootstrap = {
        **live["ndx"],
        "overvix": {
            **live["ndx"]["overvix"],
            "x_history": x_ndx_hist,
            "y_history": y_ndx_hist,
            "dates": dates_ndx_sv,
            "spot_history": ndx_hist,
            "vol_history": vxn_hist,
            "intraday_trail": {
                "x": corr_ndx_1d["spx_pct"],
                "y": corr_ndx_1d["vix_pt"],
                "times": corr_ndx_1d["times"],
                "spot_raw": corr_ndx_1d.get("spot_raw", []),
                "vol_raw": corr_ndx_1d.get("vol_raw", [])
            }
        },
        "correlation": {
            **live["ndx"]["correlation"],
            "current_corr": round(state.current_rolling_corr_ndx, 3),
            "1D": corr_ndx_1d,
            "5D": corr_ndx_5d,
            "10D": corr_ndx_10d,
            "1M": corr_ndx_1m,
            "3M": corr_ndx_3m,
            "6M": corr_ndx_6m,
            "YTD": corr_ndx_ytd,
            "1Y": corr_ndx_1y,
            "MAX": corr_ndx_max,
            "metrics": {
                "1D": round(state.current_rolling_corr_ndx, 3),
                "5D": round(state.corr_5d_ndx, 3),
                "10D": round(state.corr_10d_ndx, 3),
                "1M": round(state.corr_1m_ndx, 3),
                "3M": round(state.corr_3m_ndx, 3),
                "6M": round(state.corr_6m_ndx, 3),
                "YTD": round(state.corr_ytd_ndx, 3),
                "1Y": round(state.corr_1y_ndx, 3),
                "MAX": round(state.corr_max_ndx, 3)
            }
        },
        "intraday_correlation": {
            "times": corr_ndx_1d["times"],
            "spx_pct": corr_ndx_1d["spx_pct"],
            "vix_pt": corr_ndx_1d["vix_pt"],
            "rolling_corr": corr_ndx_1d["rolling_corr"],
            "current_corr": round(state.current_rolling_corr_ndx, 3),
            "1D": corr_ndx_1d,
            "5D": corr_ndx_5d,
            "10D": corr_ndx_10d,
            "1M": corr_ndx_1m,
            "3M": corr_ndx_3m,
            "6M": corr_ndx_6m,
            "YTD": corr_ndx_ytd,
            "1Y": corr_ndx_1y,
            "MAX": corr_ndx_max,
            "metrics": {
                "1D": round(state.current_rolling_corr_ndx, 3),
                "5D": round(state.corr_5d_ndx, 3),
                "10D": round(state.corr_10d_ndx, 3),
                "1M": round(state.corr_1m_ndx, 3),
                "3M": round(state.corr_3m_ndx, 3),
                "6M": round(state.corr_6m_ndx, 3),
                "YTD": round(state.corr_ytd_ndx, 3),
                "1Y": round(state.corr_1y_ndx, 3),
                "MAX": round(state.corr_max_ndx, 3)
            }
        },
        "fair_vix": {
            **(live["ndx"].get("fair_vix") or {}),
            "last_settled_date": ndx_rth_pack_boot.get("last_settled_date", ""),
            "scatter_60d": ndx_rth_pack_boot.get("scatter_60d", {}),
            "curve": ndx_rth_pack_boot.get("curve", {}),
            "daily_params": ndx_rth_pack_boot.get("daily_params", {}),
            "config": {
                "vrp_mode": state.vrp_mode,
                "vrp_fixed_pts": state.vrp_fixed_pts,
                "blend_mode": state.fair_vix_blend,
            },
        },
        "swing_divergence": {
            **(live["ndx"].get("swing_divergence") or {}),
            "historical": get_cached_historical_divergences(
                state.df_daily, spot_col="ndx", vol_col="vxn", max_date=sd_settled_max_date, **state.get_swing_config()
            ),
        },
    }

    tech_vol_bootstrap = {
        **live["tech_vol"],
        "1D": tech_vol_1d,
        "5D": tech_vol_5d,
        "10D": tech_vol_10d,
        "1M": tech_vol_1m,
        "3M": tech_vol_3m,
        "6M": tech_vol_6m,
        "YTD": tech_vol_ytd,
        "1Y": tech_vol_1y,
        "MAX": tech_vol_max,
        # Legacy aliases
        "intraday_1d": tech_vol_1d,
        "intraday_5d": tech_vol_5d,
        "history_1y": tech_vol_1y
    }

    x_gth_hist = [round(float(v), 2) for v in state.df_spotvol_gth['spx_pct'].tolist()] if not state.df_spotvol_gth.empty else x_hist
    y_gth_hist = [round(float(v), 2) for v in state.df_spotvol_gth['vix_pt'].tolist()] if not state.df_spotvol_gth.empty else y_hist
    dates_gth_sv = [str(d)[:10] for d in state.df_spotvol_gth.index] if not state.df_spotvol_gth.empty else dates_sv
    col_gs = 'spx_close' if 'spx_close' in state.df_spotvol_gth.columns else ('spx' if 'spx' in state.df_spotvol_gth.columns else None)
    col_gv = 'vix_close' if 'vix_close' in state.df_spotvol_gth.columns else ('vix' if 'vix' in state.df_spotvol_gth.columns else None)
    spx_gth_hist = [round(float(v), 2) for v in state.df_spotvol_gth[col_gs].tolist()] if (not state.df_spotvol_gth.empty and col_gs) else spx_hist
    vix_gth_hist = [round(float(v), 2) for v in state.df_spotvol_gth[col_gv].tolist()] if (not state.df_spotvol_gth.empty and col_gv) else vix_hist

    bootstrap_data = {
        **live,
        "overvix": {
            **live["overvix"],
            "x_history": x_hist,
            "y_history": y_hist,
            "dates": dates_sv,
            "spot_history": spx_hist,
            "vol_history": vix_hist,
            "intraday_trail": {
                "x": corr_1d["spx_pct"],
                "y": corr_1d["vix_pt"],
                "times": corr_1d["times"],
                "spot_raw": corr_1d.get("spot_raw", []),
                "vol_raw": corr_1d.get("vol_raw", [])
            },
            "intraday_trail_gth": {
                "x": corr_1d_gth["spx_pct"],
                "y": corr_1d_gth["vix_pt"],
                "times": corr_1d_gth["times"],
                "is_gth": corr_1d_gth.get("is_gth", []),
                "session_date": state.gth_session_date,
                "spot_raw": corr_1d_gth.get("spot_raw", []),
                "vol_raw": corr_1d_gth.get("vol_raw", [])
            },
            "gth_model": {
                **live["gth"]["model"],
                "x_history": x_gth_hist,
                "y_history": y_gth_hist,
                "dates": dates_gth_sv,
                "spot_history": spx_gth_hist,
                "vol_history": vix_gth_hist,
                "ref_spx": round(state.gth_ref_spx, 2) if state.gth_ref_spx else live["reference_closes"]["spx"],
                "ref_vix": round(state.gth_ref_vix, 2) if state.gth_ref_vix else live["reference_closes"]["vix"],
            }
        },
        "term_structure": {
            **live["term_structure"],
            "1D": ts_1d,
            "5D": ts_5d,
            "10D": ts_10d,
            "1M": ts_1m,
            "3M": ts_3m,
            "6M": ts_6m,
            "YTD": ts_ytd,
            "1Y": ts_1y,
            "MAX": ts_max,
            # Legacy aliases
            "intraday_1d": ts_1d,
            "intraday_5d": ts_5d,
            "history_1y": ts_1y
        },
        "intraday_correlation": {
            "times": corr_1d["times"],
            "spx_pct": corr_1d["spx_pct"],
            "vix_pt": corr_1d["vix_pt"],
            "rolling_corr": corr_1d["rolling_corr"],
            "current_corr": round(state.current_rolling_corr, 3),
            "1D": corr_1d,
            "1D_GTH": corr_1d_gth,
            "5D": corr_5d,
            "5D_GTH": corr_5d_gth,
            "10D": corr_10d,
            "10D_GTH": corr_10d_gth,
            "1M": corr_1m,
            "3M": corr_3m,
            "6M": corr_6m,
            "YTD": corr_ytd,
            "1Y": corr_1y,
            "MAX": corr_max,
            "metrics": {
                "1D": round(state.current_rolling_corr, 3),
                "5D": round(state.corr_5d, 3),
                "10D": round(state.corr_10d, 3),
                "1M": round(state.corr_1m, 3),
                "3M": round(state.corr_3m, 3),
                "6M": round(state.corr_6m, 3),
                "YTD": round(state.corr_ytd, 3),
                "1Y": round(state.corr_1y, 3),
                "MAX": round(state.corr_max, 3)
            },
            "metrics_gth": {
                "1D": round(state.current_rolling_corr_gth, 3),
                "5D": round(state.corr_5d_gth, 3),
                "10D": round(state.corr_10d_gth, 3),
            }
        },
        "ndx": ndx_bootstrap,
        "tech_vol": tech_vol_bootstrap,
        "vix_futures": live.get("vix_futures"),
        "gth": {
            **gth_live_boot,
            "fair_vix": {
                **(gth_live_boot.get("fair_vix") or {}),
                "last_settled_date": spx_gth_pack_boot.get("last_settled_date", ""),
                "scatter_60d": spx_gth_pack_boot.get("scatter_60d", {}),
                "curve": spx_gth_pack_boot.get("curve", {}),
                "daily_params": spx_gth_pack_boot.get("daily_params", {}),
            },
        },
        "fair_vix": {
            **(live.get("fair_vix") or {}),
            "last_settled_date": spx_rth_pack_boot.get("last_settled_date", ""),
            "scatter_60d": spx_rth_pack_boot.get("scatter_60d", {}),
            "curve": spx_rth_pack_boot.get("curve", {}),
            "daily_params": spx_rth_pack_boot.get("daily_params", {}),
            "config": {
                "vrp_mode": state.vrp_mode,
                "vrp_fixed_pts": state.vrp_fixed_pts,
                "blend_mode": state.fair_vix_blend,
            },
        },
        "swing_divergence": {
            **(live.get("swing_divergence") or {}),
            "historical": get_cached_historical_divergences(
                state.df_daily, spot_col="spx", vol_col="vix", max_date=sd_settled_max_date, **state.get_swing_config()
            ),
        },
        "skew_eod_fallback": get_latest_skew_history_record(),
    }
    return _sanitize_json_floats(bootstrap_data)


@app.get("/api/status")
async def get_status():
    return compute_live_payload()


@app.get("/api/available-dates")
async def get_available_dates():
    """
    Return list of dates with pre-computed sessions on disk, available date range,
    and notable historical market regimes for 1-click inspection.
    """
    cached = get_cached_dates()
    min_date = ""
    max_date = ""
    if not state.df_daily.empty:
        idx = [str(d)[:10] for d in state.df_daily.index]
        min_date = idx[0]
        max_date = idx[-1]

    notable = load_notable_dates()

    return {
        "cached": cached,
        "min_date": min_date,
        "max_date": max_date,
        "notable": notable
    }


class NotableDateRequest(BaseModel):
    date: str
    label: Optional[str] = None


@app.post("/api/notable-dates")
async def add_notable_date_endpoint(req: NotableDateRequest):
    """Save a user-defined custom notable date preset to data/notable_dates.json."""
    if not req.date or len(req.date) != 10:
        return JSONResponse(status_code=400, content={"detail": "Invalid date format. Expected YYYY-MM-DD."})
    label = req.label.strip() if req.label and req.label.strip() else req.date
    updated = save_notable_date(req.date, label)
    return {"status": "ok", "notable": updated}


@app.get("/api/session")
async def get_historical_session(date: str):
    """
    Retrieve or fetch complete historical 1-minute intraday session replay for date (YYYY-MM-DD).
    Returns Spot-Vol trail, 1-min Term Structure, 1-min Dynamic Correlation, and model metrics.
    """
    if not date or len(date) != 10:
        return JSONResponse(status_code=400, content={"detail": "Invalid date format. Expected YYYY-MM-DD."})

    try:
        payload = await fetch_and_build_historical_session(
            ib=state.ib,
            spx_contract=state.spx_contract,
            vix_contract=state.vix_contract,
            vix3m_contract=state.vix3m_contract,
            df_daily=state.df_daily,
            target_date=date,
            threshold_pts=state.spx_threshold_pts,
            window_days=state.window_days,
            ndx_contract=state.ndx_contract,
            vxn_contract=state.vxn_contract,
            ndx_threshold_pts=state.ndx_threshold_pts,
            df_daily_ohlc=state.df_daily_ohlc,
            vrp_mode=state.vrp_mode,
            vrp_fixed_pts=state.vrp_fixed_pts,
            blend_mode=state.fair_vix_blend,
            swing_cfg=state.get_swing_config(),
        )
        return payload
    except ValueError as ve:
        return JSONResponse(status_code=404, content={"detail": str(ve)})
    except Exception as ex:
        return JSONResponse(status_code=500, content={"detail": f"Failed fetching historical session: {str(ex)}"})


class ConfigRequest(BaseModel):
    threshold: Optional[float] = None
    spx_threshold: Optional[float] = None
    ndx_threshold: Optional[float] = None
    window: Optional[int] = None
    interval: Optional[float] = None
    vrp_mode: Optional[str] = None
    vrp_fixed_pts: Optional[float] = None
    fair_vix_blend: Optional[str] = None
    overvix_cal_mode: Optional[str] = None
    swing_div_min_days: Optional[int] = None
    swing_div_max_days: Optional[int] = None
    swing_div_min_vix_pts: Optional[float] = None
    swing_div_max_spot_dist_pct: Optional[float] = None


@app.post("/api/config")
async def post_config(req: ConfigRequest):
    if req.spx_threshold is not None:
        state.spx_threshold_pts = float(req.spx_threshold)
        state.threshold_pts = state.spx_threshold_pts
    elif req.threshold is not None:
        state.spx_threshold_pts = float(req.threshold)
        state.threshold_pts = state.spx_threshold_pts

    if req.ndx_threshold is not None:
        state.ndx_threshold_pts = float(req.ndx_threshold)

    fv_changed = False
    if req.vrp_mode in ("auto", "fixed") and req.vrp_mode != state.vrp_mode:
        state.vrp_mode = req.vrp_mode
        fv_changed = True
    if req.vrp_fixed_pts is not None:
        val = max(0.0, min(15.0, float(req.vrp_fixed_pts)))
        if val != state.vrp_fixed_pts:
            state.vrp_fixed_pts = val
            fv_changed = True
    if req.fair_vix_blend in ("equal", "r2_weighted", "pdv_only", "quad_only") and req.fair_vix_blend != state.fair_vix_blend:
        state.fair_vix_blend = req.fair_vix_blend
        fv_changed = True
    if req.overvix_cal_mode in ("raw", "calendar_clean"):
        state.overvix_cal_mode = req.overvix_cal_mode

    sd_changed = False
    if any(x is not None for x in (req.swing_div_min_days, req.swing_div_max_days, req.swing_div_min_vix_pts, req.swing_div_max_spot_dist_pct)):
        prev_sd = state.get_swing_config()
        norm_sd = normalize_swing_config(
            min_days=req.swing_div_min_days if req.swing_div_min_days is not None else state.swing_div_min_days,
            max_days=req.swing_div_max_days if req.swing_div_max_days is not None else state.swing_div_max_days,
            min_vix_pts=req.swing_div_min_vix_pts if req.swing_div_min_vix_pts is not None else state.swing_div_min_vix_pts,
            max_spot_dist_pct=req.swing_div_max_spot_dist_pct if req.swing_div_max_spot_dist_pct is not None else state.swing_div_max_spot_dist_pct,
        )
        state.swing_div_min_days = norm_sd["min_days"]
        state.swing_div_max_days = norm_sd["max_days"]
        state.swing_div_min_vix_pts = norm_sd["min_vix_pts"]
        state.swing_div_max_spot_dist_pct = norm_sd["max_spot_dist_pct"]
        sd_changed = (state.get_swing_config() != prev_sd)

    if req.window is not None and req.window != state.window_days:
        state.window_days = int(req.window)
        await refresh_historical_data()
    elif (fv_changed or sd_changed) and not state.df_daily.empty:
        if fv_changed:
            compute_fair_vix_models(state.df_daily, active_sess_date=state.active_session_date)
        state.hist_version += 1

    if req.interval is not None:
        state.interval = max(0.2, float(req.interval))

    state.save_user_config()

    return {
        "status": "ok", 
        "spx_threshold": state.spx_threshold_pts,
        "ndx_threshold": state.ndx_threshold_pts,
        "threshold": state.spx_threshold_pts, 
        "window": state.window_days, 
        "interval": state.interval,
        "vrp_mode": state.vrp_mode,
        "vrp_fixed_pts": state.vrp_fixed_pts,
        "fair_vix_blend": state.fair_vix_blend,
        "overvix_cal_mode": state.overvix_cal_mode,
        "swing_div_min_days": state.swing_div_min_days,
        "swing_div_max_days": state.swing_div_max_days,
        "swing_div_min_vix_pts": state.swing_div_min_vix_pts,
        "swing_div_max_spot_dist_pct": state.swing_div_max_spot_dist_pct,
    }


def _sanitize_json_floats(obj):
    if isinstance(obj, float):
        if math.isnan(obj) or math.isinf(obj):
            return None
        return obj
    if isinstance(obj, dict):
        return {k: _sanitize_json_floats(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_sanitize_json_floats(v) for v in obj]
    return obj


class Recalibrate4mRequest(BaseModel):
    asset: str = "SPX"
    mode: str = "spot"


@app.post("/api/recalibrate_4m_skew")
async def post_recalibrate_4m_skew(req: Recalibrate4mRequest):
    try:
        res = await recalibrate_4m_risk_reversal(asset=req.asset, mode=req.mode)
        if res.get("status") == "disabled":
            return _sanitize_json_floats({"status": "disabled", "asset": req.asset, "rr_4m": None, "detail": res.get("message")})
        live = compute_live_payload()
        rr_data = live.get("rr_4m")
        payload = {
            "status": "ok",
            "asset": req.asset,
            "mode": res.get("mode"),
            "ref_spot": res.get("ref_spot"),
            "ref_time": res.get("ref_time"),
            "call_strike": res.get("call_strike"),
            "put_strike": res.get("put_strike"),
            "rr_4m": rr_data
        }
        return _sanitize_json_floats(payload)
    except Exception as ex:
        import traceback
        traceback.print_exc()
        return JSONResponse(status_code=500, content={"status": "error", "detail": str(ex)})


class Recalibrate25dRequest(BaseModel):
    asset: str = "SPX"
    mode: str = "spot"


@app.post("/api/recalibrate_25d_skew")
async def post_recalibrate_25d_skew(req: Recalibrate25dRequest):
    try:
        res = await recalibrate_25d_risk_reversal(asset=req.asset, mode=req.mode)
        if res.get("status") == "disabled":
            return _sanitize_json_floats({"status": "disabled", "asset": req.asset, "risk_reversal": None, "detail": res.get("message")})
        live = compute_live_payload()
        rr_data = live.get("risk_reversal")
        payload = {
            "status": "ok",
            "asset": req.asset,
            "mode": res.get("mode"),
            "ref_spot": res.get("ref_spot"),
            "ref_time": res.get("ref_time"),
            "put_strike": res.get("put_strike"),
            "atm_strike": res.get("atm_strike"),
            "call_strike": res.get("call_strike"),
            "risk_reversal": rr_data
        }
        return _sanitize_json_floats(payload)
    except Exception as ex:
        import traceback
        traceback.print_exc()
        return JSONResponse(status_code=500, content={"status": "error", "detail": str(ex)})


class MacroEventCreateRequest(BaseModel):
    date: str
    label: str
    short: str = ""
    tier: int = 1
    category: str = "custom"


class CustomLegQuoteSpec(BaseModel):
    id: str = ""
    exp: str
    strike: float
    right: str = "C"
    trading_class: str = "SPXW"


class CustomQuotesRequest(BaseModel):
    legs: List[CustomLegQuoteSpec]


class TwsStageOrderLegSpec(BaseModel):
    id: str = ""
    exp: str
    strike: float
    right: str = "C"
    trading_class: str = "SPXW"
    side: int
    ratio: int = 1


class TwsStageOrderRequest(BaseModel):
    legs: List[TwsStageOrderLegSpec]
    underlying: str = "SPX"
    qty: int = 1
    limit_price: float
    tif: str = "DAY"
    outside_rth: bool = False
    strategy: str = "Spread"


class SpreadTradeLegSpec(BaseModel):
    id: str
    side: int
    ratio: int = 1
    bucket: str = "front"
    right: str
    exp: str = ""
    iso_date: str
    trading_class: str = "SPXW"
    settlement: str = "PM"
    strike: float
    entry_iv: float
    entry_dte: float
    entry_price: float
    entry_price_source: str = "theo"
    settled_price: Optional[float] = None


class SpreadTradeCreateRequest(BaseModel):
    name: str
    notes: Optional[str] = ""
    strategy: str = "Calendar"
    source: str = "Term Structure"
    calculator_type: str = "calendar_diagonal"
    underlying: str = "SPX"
    mode: str = "single"
    type: str = "call"
    qty: int = 1
    entry_spot: float
    entry_debit_pts: float
    entry_greeks: Optional[Dict[str, float]] = None
    legs: List[SpreadTradeLegSpec]


class SpreadTradeUpdateRequest(BaseModel):
    name: Optional[str] = None
    notes: Optional[str] = None
    status: Optional[str] = None
    entry_debit_pts: Optional[float] = None
    leg_entry_prices: Optional[Dict[str, float]] = None
    leg_settled_prices: Optional[Dict[str, Optional[float]]] = None
    close_spread_val_pts: Optional[float] = None
    append_snapshot: Optional[Dict[str, Any]] = None


def _load_saved_trades() -> List[Dict[str, Any]]:
    with _saved_trades_lock:
        if not os.path.exists(SAVED_TRADES_PATH):
            return []
        try:
            with open(SAVED_TRADES_PATH, "r", encoding="utf-8") as f:
                data = json.load(f)
            return data if isinstance(data, list) else []
        except Exception as e:
            print(f" [Saved Trades] Load error: {e}")
            return []


def _save_saved_trades(trades: List[Dict[str, Any]]) -> None:
    os.makedirs(os.path.dirname(SAVED_TRADES_PATH), exist_ok=True)
    tmp_path = f"{SAVED_TRADES_PATH}.tmp"
    with _saved_trades_lock:
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(trades, f, indent=2)
        os.replace(tmp_path, SAVED_TRADES_PATH)
    try:
        state.trades_version += 1
    except Exception:
        pass


def _calc_leg_rem_dte_et(exp_or_iso: str, trading_class: str, now_et: datetime) -> float:
    clean = str(exp_or_iso or "").replace("-", "").strip()[:8]
    if len(clean) != 8 or not clean.isdigit():
        return 0.0
    try:
        exp_d = datetime.strptime(clean, "%Y%m%d").date()
        close_t = dtime(9, 30) if str(trading_class or "").upper() == "SPX" else dtime(16, 0)
        exp_dt_et = ET_TZ.localize(datetime.combine(exp_d, close_t))
        return max(0.0, (exp_dt_et - now_et).total_seconds() / 86400.0)
    except Exception:
        return 0.0


def _recompute_trade_pnls(trade: Dict[str, Any]) -> None:
    qty = max(1, int(trade.get("qty") or 1))
    entry_debit_pts = float(trade.get("entry_debit_pts") or 0.0)
    trade["entry_debit_pts"] = round(entry_debit_pts, 4)
    trade["entry_debit_usd"] = round(entry_debit_pts * 100.0 * qty, 2)
    cost_base = max(1.0, abs(entry_debit_pts))

    for snap in (trade.get("snapshots") or []):
        if not isinstance(snap, dict):
            continue
        s_val = float(snap.get("spread_val_pts") or 0.0)
        pnl_pts = s_val - entry_debit_pts
        snap["spread_val_pts"] = round(s_val, 4)
        snap["pnl_pts"] = round(pnl_pts, 4)
        snap["pnl_usd"] = round(pnl_pts * 100.0 * qty, 2)
        snap["roi_pct"] = round((pnl_pts / cost_base) * 100.0, 2)

    if trade.get("status") == "closed" and trade.get("close_spread_val_pts") is not None:
        c_val = float(trade["close_spread_val_pts"])
        r_pts = c_val - entry_debit_pts
        trade["close_spread_val_pts"] = round(c_val, 4)
        trade["realized_pnl_pts"] = round(r_pts, 4)
        trade["realized_pnl_usd"] = round(r_pts * 100.0 * qty, 2)
        trade["realized_roi_pct"] = round((r_pts / cost_base) * 100.0, 2)
    elif trade.get("status") != "closed":
        trade.pop("closed_at_et", None)
        trade.pop("close_spread_val_pts", None)
        trade.pop("realized_pnl_pts", None)
        trade.pop("realized_pnl_usd", None)
        trade.pop("realized_roi_pct", None)


def _sort_saved_trades(trades: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    return sorted(
        trades,
        key=lambda t: (0 if t.get("status") == "open" else 1, -(datetime.fromisoformat(t["created_at_utc"]).timestamp() if t.get("created_at_utc") else 0.0)),
    )


def _count_open_trades(trades: List[Dict[str, Any]]) -> int:
    return sum(1 for t in trades if t.get("status") == "open")


def _build_opt_ts_api_response(include_opex: bool = True) -> Dict[str, Any]:
    """Build enriched /api/term-structure/options response with live-merged macro & custom events."""
    now_et = datetime.now(ET_TZ)
    snap = state.opt_ts_snapshot
    start_d = now_et.date() - timedelta(days=2)
    end_d = now_et.date() + timedelta(days=155)

    enriched_snap = None
    if isinstance(snap, dict) and snap.get("points"):
        pts = snap["points"]
        try:
            first_d = datetime.strptime(pts[0]["iso_date"], "%Y-%m-%d").date() - timedelta(days=1)
            last_d = datetime.strptime(pts[-1]["iso_date"], "%Y-%m-%d").date() + timedelta(days=5)
            start_d = min(start_d, first_d)
            end_d = max(end_d, last_d)
        except Exception:
            pass

        events_list, events_by_date = get_events_in_range(start_d, end_d, include_opex=include_opex)
        # Re-map interval_events on copy so newly added/deleted custom events appear immediately
        rebuilt_curve = compute_term_structure_curve(
            pts,
            float(snap.get("spot") or state.latest_spx_close or 7200.0),
            now_et,
            events_by_date=events_by_date,
        )
        enriched_snap = {**snap, **rebuilt_curve}
    else:
        events_list, _ = get_events_in_range(start_d, end_d, include_opex=include_opex)

    cur_sess = (snap.get("session_date") if isinstance(snap, dict) else None) or state.active_session_date or now_et.strftime("%Y-%m-%d")
    prev_close = get_prev_close_snapshot(cur_sess)
    if isinstance(prev_close, dict) and isinstance(prev_close.get("points"), list):
        filtered_prev_pts = []
        for p_pc in prev_close["points"]:
            try:
                pc_d = date.fromisoformat(str(p_pc["iso_date"])[:10])
                pc_dte = int(p_pc.get("dte_days") or 0)
                if is_term_structure_expiry_eligible(pc_d, pc_dte, str(p_pc.get("settlement") or "PM")):
                    filtered_prev_pts.append(p_pc)
            except Exception:
                filtered_prev_pts.append(p_pc)
        prev_close = {**prev_close, "points": filtered_prev_pts}

    nyse_holidays_in_range: List[str] = []
    try:
        h_set = set()
        for yr_h in range(start_d.year, end_d.year + 1):
            h_set.update(us_nyse_holidays(yr_h))
        nyse_holidays_in_range = sorted(
            hd.isoformat() for hd in h_set if hd.weekday() < 5 and start_d <= hd <= end_d
        )
    except Exception:
        nyse_holidays_in_range = []

    return _sanitize_json_floats({
        "status": "ok",
        "snapshot": enriched_snap,
        "prev_close": prev_close,
        "events": events_list,
        "custom_events": load_custom_events(),
        "holidays": nyse_holidays_in_range,
        "is_refreshing": state.opt_ts_is_refreshing,
        "opt_ts_version": state.opt_ts_version,
        "last_error": state.opt_ts_last_error,
    })


@app.get("/api/term-structure/options")
async def get_option_term_structure(include_opex: bool = True):
    try:
        return _build_opt_ts_api_response(include_opex=include_opex)
    except Exception as ex:
        return JSONResponse(status_code=500, content={"status": "error", "detail": str(ex)})


@app.post("/api/term-structure/options/refresh")
async def post_refresh_option_term_structure(max_dte: int = 150, include_opex: bool = True):
    try:
        clamped_dte = max(30, min(210, int(max_dte)))
        await fetch_spx_option_term_structure(state.ib, max_dte=clamped_dte)
        return _build_opt_ts_api_response(include_opex=include_opex)
    except Exception as ex:
        return JSONResponse(status_code=500, content={"status": "error", "detail": str(ex)})


@app.get("/api/term-structure/options/skew")
async def get_option_term_structure_skew(
    exp: str,
    trading_class: str = "SPXW",
    iso_date: str = "",
    force: bool = False,
):
    try:
        res = await fetch_expiry_25d_skew(
            state.ib,
            exp=exp,
            trading_class=trading_class,
            iso_date=iso_date,
            force_refresh=force,
        )
        if res.get("status") != "ok":
            code = int(res.get("http_status") or 503)
            return JSONResponse(status_code=code, content={"status": "error", "detail": res.get("detail") or "Unable to fetch 25Δ skew."})
        return _sanitize_json_floats(res)
    except Exception as ex:
        return JSONResponse(status_code=500, content={"status": "error", "detail": str(ex)})


@app.post("/api/term-structure/options/quotes")
async def post_option_term_structure_quotes(req: CustomQuotesRequest):
    try:
        res = await fetch_custom_option_quotes(
            state.ib,
            [leg.model_dump() for leg in (req.legs or [])],
        )
        if res.get("status") != "ok":
            code = int(res.get("http_status") or 503)
            return JSONResponse(status_code=code, content={"status": "error", "detail": res.get("detail") or "Unable to fetch custom quotes."})
        return _sanitize_json_floats(res)
    except Exception as ex:
        return JSONResponse(status_code=500, content={"status": "error", "detail": str(ex)})


@app.post("/api/tws/stage-order")
async def post_stage_tws_order(req: TwsStageOrderRequest):
    try:
        res = await stage_tws_options_order(
            state.ib,
            legs=[leg.model_dump() for leg in (req.legs or [])],
            qty=req.qty,
            limit_price=req.limit_price,
            tif=req.tif,
            outside_rth=req.outside_rth,
            order_ref=f"Overvix:{str(req.underlying or 'SPX').upper()[:4]}:{str(req.strategy or 'Spread')[:20]}",
            underlying=req.underlying,
        )
        if res.get("status") != "ok":
            code = int(res.get("http_status") or 400)
            return JSONResponse(status_code=code, content={"status": "error", "detail": res.get("detail") or "Unable to stage order in TWS."})
        return _sanitize_json_floats(res)
    except Exception as ex:
        return JSONResponse(status_code=500, content={"status": "error", "detail": str(ex)})


@app.get("/api/spread-trades")
async def list_spread_trades():
    trades = _sort_saved_trades(_load_saved_trades())
    return _sanitize_json_floats({
        "status": "ok",
        "trades": trades,
        "open_count": _count_open_trades(trades),
    })


def _is_two_sided_quote(q: Dict[str, Any]) -> bool:
    """Return True only when IBKR returned an active two-sided bid/ask quote (not pre-open/halted model fallback)."""
    bid = q.get("bid")
    ask = q.get("ask")
    return (
        isinstance(bid, (int, float))
        and isinstance(ask, (int, float))
        and bid > 0
        and ask > 0
        and ask >= bid
    )


@app.post("/api/spread-trades")
async def create_spread_trade(req: SpreadTradeCreateRequest):
    try:
        legs_raw = [leg.model_dump() for leg in (req.legs or [])]
        if not (1 <= len(legs_raw) <= 4):
            return JSONResponse(status_code=400, content={"status": "error", "detail": "Trade must have 1 to 4 option legs."})
        for leg_r in legs_raw:
            leg_r["ratio"] = max(1, int(leg_r.get("ratio") or 1))
        qty = max(1, int(req.qty or 1))
        name = (req.name or "").strip()[:80]
        if not name:
            return JSONResponse(status_code=400, content={"status": "error", "detail": "Trade name is required."})

        now_utc = datetime.now(timezone.utc)
        now_et = now_utc.astimezone(ET_TZ)

        rem_dtes: Dict[str, float] = {}
        live_req_legs: List[Dict[str, Any]] = []
        for leg_r in legs_raw:
            lid = leg_r.get("id")
            exp_s = str(leg_r.get("exp") or leg_r.get("iso_date") or "").replace("-", "").strip()[:8]
            tc = str(leg_r.get("trading_class") or "SPXW").upper()
            rem = _calc_leg_rem_dte_et(exp_s, tc, now_et)
            rem_dtes[lid] = rem
            if rem > 0 and len(exp_s) == 8 and exp_s.isdigit():
                live_req_legs.append({
                    "id": lid,
                    "exp": exp_s,
                    "trading_class": tc,
                    "strike": float(leg_r.get("strike") or 0.0),
                    "right": str(leg_r.get("right") or "C").upper()[:1],
                })

        quotes_map: Dict[str, Dict[str, Any]] = {}
        spot_ref: Optional[float] = None
        warnings_list: List[str] = []
        if live_req_legs:
            try:
                q_res = await fetch_custom_option_quotes(state.ib, live_req_legs)
                if q_res.get("status") == "ok":
                    quotes_map = q_res.get("quotes") or {}
                    spot_ref = q_res.get("spot_ref")
                else:
                    warnings_list.append(q_res.get("detail") or "IBKR offline — kept calculator entry prices")
            except Exception as qe:
                warnings_list.append(f"Live entry mark failed ({qe}) — kept calculator entry prices")

        live_priced_count = 0
        live_two_sided_count = 0
        model_priced_count = 0
        init_snap_legs: List[Dict[str, Any]] = []
        for leg_r in legs_raw:
            lid = leg_r.get("id")
            q = quotes_map.get(lid) or {}
            q_mid = q.get("mid")
            if not q.get("error") and isinstance(q_mid, (int, float)) and q_mid >= 0:
                px = round(float(q_mid), 4)
                has_two_sided = _is_two_sided_quote(q)
                leg_src = "ibkr" if has_two_sided else "ibkr_model"
                leg_r["entry_price"] = px
                leg_r["entry_price_source"] = leg_src
                if isinstance(q.get("iv"), (int, float)) and q["iv"] > 0:
                    leg_r["entry_iv"] = round(float(q["iv"]), 2)
                if rem_dtes.get(lid, 0.0) > 0:
                    leg_r["entry_dte"] = round(rem_dtes[lid], 3)
                if isinstance(q.get("strike"), (int, float)) and q["strike"] > 0 and abs(float(q["strike"]) - float(leg_r["strike"])) > 0.01:
                    warnings_list.append(f"Snapped {int(round(float(leg_r['strike'])))}→{int(round(float(q['strike'])))}{leg_r['right']}")
                    leg_r["strike"] = float(q["strike"])
                init_snap_legs.append({
                    "id": lid,
                    "mid": px,
                    "bid": round(float(q["bid"]), 4) if isinstance(q.get("bid"), (int, float)) else None,
                    "ask": round(float(q["ask"]), 4) if isinstance(q.get("ask"), (int, float)) else None,
                    "iv": round(float(leg_r["entry_iv"]), 2),
                    "delta": round(float(q["delta"]), 3) if isinstance(q.get("delta"), (int, float)) else None,
                    "dte_rem": round(float(leg_r["entry_dte"]), 3),
                    "expired": False,
                    "source": leg_src,
                })
                live_priced_count += 1
                if has_two_sided:
                    live_two_sided_count += 1
                else:
                    model_priced_count += 1
            else:
                if q.get("error"):
                    warnings_list.append(q["error"])
                init_snap_legs.append({
                    "id": lid,
                    "mid": round(float(leg_r["entry_price"]), 4),
                    "bid": None,
                    "ask": None,
                    "iv": round(float(leg_r["entry_iv"]), 2),
                    "delta": None,
                    "dte_rem": round(float(leg_r["entry_dte"]), 3),
                    "expired": False,
                    "source": leg_r.get("entry_price_source") or "theo",
                })

        if model_priced_count > 0:
            warnings_list.append("No live bid/ask (pre-open/halted — IBKR model price used)")

        all_dtes = [float(l["entry_dte"]) for l in legs_raw]
        front_dtes = [float(l["entry_dte"]) for l in legs_raw if l.get("bucket") == "front"]
        back_dtes = [float(l["entry_dte"]) for l in legs_raw if l.get("bucket") == "back"]

        if live_priced_count > 0:
            entry_debit_pts = sum(int(l["side"]) * int(l["ratio"]) * float(l["entry_price"]) for l in legs_raw)
        else:
            entry_debit_pts = float(req.entry_debit_pts)
        entry_spot = round(float(spot_ref), 2) if (isinstance(spot_ref, (int, float)) and spot_ref > 0) else round(float(req.entry_spot), 2)

        init_snap = {
            "ts_utc": now_utc.isoformat(),
            "as_of_et": now_et.strftime("%Y-%m-%d %H:%M ET"),
            "spot": entry_spot,
            "spread_val_pts": round(entry_debit_pts, 4),
            "pnl_pts": 0.0,
            "pnl_usd": 0.0,
            "roi_pct": 0.0,
            "front_dte_rem": round(min(front_dtes) if front_dtes else min(all_dtes), 3),
            "back_dte_rem": round(max(back_dtes) if back_dtes else max(all_dtes), 3),
            "source": "entry",
            "legs": init_snap_legs,
        }

        trade = {
            "id": uuid.uuid4().hex[:10],
            "name": name,
            "notes": (req.notes or "").strip()[:500],
            "strategy": (req.strategy or "Calendar").strip()[:40],
            "source": (req.source or "Term Structure").strip()[:40],
            "calculator_type": (req.calculator_type or "calendar_diagonal").strip()[:40],
            "underlying": (req.underlying or "SPX").strip().upper()[:12],
            "status": "open",
            "mode": req.mode if req.mode in ("single", "double", "custom") else "single",
            "type": req.type if req.type in ("call", "put", "mixed") else "call",
            "qty": qty,
            "created_at_utc": now_utc.isoformat(),
            "created_at_et": now_et.strftime("%Y-%m-%d %H:%M ET"),
            "entry_spot": entry_spot,
            "entry_debit_pts": round(entry_debit_pts, 4),
            "entry_debit_usd": round(entry_debit_pts * 100.0 * qty, 2),
            "entry_greeks": req.entry_greeks or {},
            "legs": legs_raw,
            "snapshots": [init_snap],
        }
        _recompute_trade_pnls(trade)

        trades = _load_saved_trades()
        trades.append(trade)
        _save_saved_trades(trades)
        sorted_trades = _sort_saved_trades(trades)
        return _sanitize_json_floats({
            "status": "ok",
            "trade": trade,
            "trades": sorted_trades,
            "open_count": _count_open_trades(sorted_trades),
            "entry_priced_live": (live_two_sided_count == len(legs_raw) and live_two_sided_count > 0),
            "live_priced_count": live_priced_count,
            "warnings": warnings_list,
        })
    except Exception as ex:
        return JSONResponse(status_code=500, content={"status": "error", "detail": str(ex)})


@app.patch("/api/spread-trades/{trade_id}")
async def update_spread_trade(trade_id: str, req: SpreadTradeUpdateRequest):
    try:
        trades = _load_saved_trades()
        trade = next((t for t in trades if t.get("id") == trade_id), None)
        if not trade:
            return JSONResponse(status_code=404, content={"status": "error", "detail": f"Trade '{trade_id}' not found."})

        if req.name is not None and req.name.strip():
            trade["name"] = req.name.strip()[:80]
        if req.notes is not None:
            trade["notes"] = req.notes.strip()[:500]

        if isinstance(req.leg_entry_prices, dict):
            for leg in (trade.get("legs") or []):
                lid = leg.get("id")
                if lid in req.leg_entry_prices and req.leg_entry_prices[lid] is not None:
                    try:
                        val = max(0.0, float(req.leg_entry_prices[lid]))
                        leg["entry_price"] = round(val, 4)
                        leg["entry_price_source"] = "manual"
                    except (TypeError, ValueError):
                        pass
            computed_deb = sum(int(l.get("side") or 0) * max(1, int(l.get("ratio") or 1)) * float(l.get("entry_price") or 0.0) for l in (trade.get("legs") or []))
            trade["entry_debit_pts"] = round(computed_deb, 4)

            snaps = trade.get("snapshots") or []
            if snaps and isinstance(snaps[0], dict) and snaps[0].get("source") == "entry":
                snaps[0]["spread_val_pts"] = round(computed_deb, 4)
                leg_px_map = {l["id"]: float(l.get("entry_price") or 0.0) for l in (trade.get("legs") or [])}
                for sl in (snaps[0].get("legs") or []):
                    if sl.get("id") in leg_px_map:
                        sl["mid"] = round(leg_px_map[sl["id"]], 4)
                        sl["source"] = "manual"

        if req.entry_debit_pts is not None:
            trade["entry_debit_pts"] = round(float(req.entry_debit_pts), 4)
            snaps = trade.get("snapshots") or []
            if snaps and isinstance(snaps[0], dict) and snaps[0].get("source") == "entry" and not req.leg_entry_prices:
                snaps[0]["spread_val_pts"] = round(float(req.entry_debit_pts), 4)

        if isinstance(req.leg_settled_prices, dict):
            for leg in (trade.get("legs") or []):
                lid = leg.get("id")
                if lid in req.leg_settled_prices:
                    sv = req.leg_settled_prices[lid]
                    leg["settled_price"] = round(max(0.0, float(sv)), 4) if sv is not None else None

        if req.status is not None:
            st = req.status.strip().lower()
            if st == "closed":
                now_et = datetime.now(ET_TZ)
                trade["status"] = "closed"
                trade["closed_at_et"] = now_et.strftime("%Y-%m-%d %H:%M ET")
                if req.close_spread_val_pts is not None:
                    trade["close_spread_val_pts"] = round(float(req.close_spread_val_pts), 4)
                elif trade.get("snapshots"):
                    trade["close_spread_val_pts"] = float(trade["snapshots"][-1].get("spread_val_pts") or 0.0)
                else:
                    trade["close_spread_val_pts"] = float(trade.get("entry_debit_pts") or 0.0)
            elif st == "open":
                trade["status"] = "open"

        if isinstance(req.append_snapshot, dict):
            snaps = trade.setdefault("snapshots", [])
            snaps.append(dict(req.append_snapshot))
            if len(snaps) > 200:
                trade["snapshots"] = [snaps[0]] + snaps[-199:]

        _recompute_trade_pnls(trade)
        _save_saved_trades(trades)
        sorted_trades = _sort_saved_trades(trades)
        return _sanitize_json_floats({
            "status": "ok",
            "trade": trade,
            "trades": sorted_trades,
            "open_count": _count_open_trades(sorted_trades),
        })
    except Exception as ex:
        return JSONResponse(status_code=500, content={"status": "error", "detail": str(ex)})


def _detect_stale_mark_legs(
    legs: List[Dict[str, Any]],
    quotes_map: Dict[str, Dict[str, Any]],
    rem_dtes: Dict[str, float],
    spot_ref: float,
    prev_snap: Optional[Dict[str, Any]],
    prev_leg_map: Dict[str, Dict[str, Any]],
) -> List[Tuple[str, float, str]]:
    """
    Detect active two-sided legs whose (bid, ask) matched the previous snapshot byte-for-byte
    despite a large SPX move (>= 5 pts and |delta * dSpot| >= 1.25 pts).
    """
    if not prev_snap or not isinstance(prev_snap, dict):
        return []
    prev_spot = prev_snap.get("spot")
    if not isinstance(prev_spot, (int, float)) or prev_spot <= 0 or not spot_ref or spot_ref <= 0:
        return []
    d_spot = abs(float(spot_ref) - float(prev_spot))
    if d_spot < 5.0:
        return []

    hits: List[Tuple[str, float, str]] = []
    for leg in legs:
        lid = leg.get("id")
        if not lid or rem_dtes.get(lid, 0.0) <= 0:
            continue
        q = quotes_map.get(lid) or {}
        prev_l = prev_leg_map.get(lid) or {}
        if not _is_two_sided_quote(q) or not _is_two_sided_quote(prev_l):
            continue
        if abs(float(q["bid"]) - float(prev_l["bid"])) < 1e-4 and abs(float(q["ask"]) - float(prev_l["ask"])) < 1e-4:
            raw_d = prev_l.get("delta") if isinstance(prev_l.get("delta"), (int, float)) else q.get("delta")
            est_delta = abs(float(raw_d)) if isinstance(raw_d, (int, float)) else 0.25
            if est_delta >= 0.10 and (est_delta * d_spot) >= 1.25:
                hits.append((str(lid), d_spot, f"{q['bid']}/{q['ask']}"))
    return hits


async def _mark_spread_trade_impl(trade_id: str, is_auto: bool = False):
    try:
        trades = _load_saved_trades()
        trade = next((t for t in trades if t.get("id") == trade_id), None)
        if not trade:
            return JSONResponse(status_code=404, content={"status": "error", "detail": f"Trade '{trade_id}' not found."})

        now_utc = datetime.now(timezone.utc)
        now_et = now_utc.astimezone(ET_TZ)
        legs = trade.get("legs") or []
        prev_snaps = trade.get("snapshots") or []
        prev_leg_map = {}
        if prev_snaps and isinstance(prev_snaps[-1], dict):
            for pl in (prev_snaps[-1].get("legs") or []):
                if isinstance(pl, dict) and pl.get("id"):
                    prev_leg_map[pl["id"]] = pl

        rem_dtes: Dict[str, float] = {}
        live_req_legs: List[Dict[str, Any]] = []
        for leg in legs:
            lid = leg.get("id")
            exp_s = str(leg.get("exp") or leg.get("iso_date") or "").replace("-", "").strip()[:8]
            tc = str(leg.get("trading_class") or "SPXW").upper()
            rem = _calc_leg_rem_dte_et(exp_s, tc, now_et)
            rem_dtes[lid] = rem
            if rem > 0 and len(exp_s) == 8 and exp_s.isdigit():
                live_req_legs.append({
                    "id": lid,
                    "exp": exp_s,
                    "trading_class": tc,
                    "strike": float(leg.get("strike") or 0.0),
                    "right": str(leg.get("right") or "C").upper()[:1],
                })

        quotes_map: Dict[str, Dict[str, Any]] = {}
        spot_ref: Optional[float] = None
        if live_req_legs:
            q_res = await fetch_custom_option_quotes(state.ib, live_req_legs)
            if q_res.get("status") != "ok":
                code = int(q_res.get("http_status") or 503)
                return JSONResponse(status_code=code, content={"status": "error", "detail": q_res.get("detail") or "Unable to fetch live IBKR marks."})
            quotes_map = q_res.get("quotes") or {}
            spot_ref = q_res.get("spot_ref")

        if not spot_ref or spot_ref <= 0:
            spot_ref, _ = _resolve_live_spx_ref_spot()
        if not spot_ref or spot_ref <= 0:
            return JSONResponse(status_code=503, content={"status": "error", "detail": "Live SPX spot unavailable to mark trade."})

        prev_snap = prev_snaps[-1] if (prev_snaps and isinstance(prev_snaps[-1], dict)) else None
        stale_hits = _detect_stale_mark_legs(legs, quotes_map, rem_dtes, float(spot_ref), prev_snap, prev_leg_map)
        if stale_hits and live_req_legs:
            stale_ids_initial = {h[0] for h in stale_hits}
            retry_req_legs = [rl for rl in live_req_legs if rl.get("id") in stale_ids_initial]
            if retry_req_legs:
                retry_res = await fetch_custom_option_quotes(state.ib, retry_req_legs, min_wait_sec=1.5, max_wait_sec=4.0)
                if retry_res.get("status") == "ok":
                    for rlid, rq in (retry_res.get("quotes") or {}).items():
                        if isinstance(rq, dict) and not rq.get("error"):
                            quotes_map[rlid] = rq
                    if retry_res.get("spot_ref") and float(retry_res["spot_ref"]) > 0:
                        spot_ref = float(retry_res["spot_ref"])
                    stale_hits = _detect_stale_mark_legs(legs, quotes_map, rem_dtes, float(spot_ref), prev_snap, prev_leg_map)

        stale_by_id = {lid: (d_sp, ba_str) for lid, d_sp, ba_str in stale_hits}
        warnings_list: List[str] = []
        snap_legs: List[Dict[str, Any]] = []
        spread_val_pts = 0.0
        any_expired = False
        live_priced_count = 0
        live_two_sided_count = 0
        model_priced_count = 0

        for leg in legs:
            lid = leg.get("id")
            rem = rem_dtes.get(lid, 0.0)
            strike = float(leg.get("strike") or 0.0)
            right = str(leg.get("right") or "C").upper()[:1]
            side = int(leg.get("side") or 1) * max(1, int(leg.get("ratio") or 1))
            prev_l = prev_leg_map.get(lid, {})

            if rem <= 0:
                any_expired = True
                if leg.get("settled_price") is not None:
                    px = float(leg["settled_price"])
                    src = "settled"
                else:
                    px = max(0.0, float(spot_ref) - strike) if right == "C" else max(0.0, strike - float(spot_ref))
                    src = "intrinsic"
                snap_legs.append({
                    "id": lid,
                    "mid": round(px, 4),
                    "bid": None,
                    "ask": None,
                    "iv": 0.0,
                    "delta": (1.0 if float(spot_ref) > strike else 0.0) if right == "C" else (-1.0 if float(spot_ref) < strike else 0.0),
                    "dte_rem": 0.0,
                    "expired": True,
                    "source": src,
                })
                spread_val_pts += side * px
            else:
                q = quotes_map.get(lid) or {}
                q_mid = q.get("mid")
                if not q.get("error") and isinstance(q_mid, (int, float)) and q_mid >= 0:
                    px = float(q_mid)
                    has_two_sided = _is_two_sided_quote(q)
                    if lid in stale_by_id:
                        d_sp_stale, ba_stale = stale_by_id[lid]
                        leg_src = "ibkr_stale"
                        has_two_sided = False
                        warnings_list.append(
                            f"Stale IBKR quote on {int(round(strike))}{right} (unchanged {ba_stale} despite {d_sp_stale:.1f}pt SPX move)"
                        )
                    else:
                        leg_src = "ibkr" if has_two_sided else "ibkr_model"
                    live_priced_count += 1
                    if has_two_sided:
                        live_two_sided_count += 1
                    elif lid not in stale_by_id:
                        model_priced_count += 1
                    snap_legs.append({
                        "id": lid,
                        "mid": round(px, 4),
                        "bid": round(float(q["bid"]), 4) if isinstance(q.get("bid"), (int, float)) else None,
                        "ask": round(float(q["ask"]), 4) if isinstance(q.get("ask"), (int, float)) else None,
                        "iv": round(float(q["iv"]), 2) if isinstance(q.get("iv"), (int, float)) else float(leg.get("entry_iv") or 18.0),
                        "delta": round(float(q["delta"]), 3) if isinstance(q.get("delta"), (int, float)) else None,
                        "dte_rem": round(rem, 3),
                        "expired": False,
                        "source": leg_src,
                    })
                    spread_val_pts += side * px
                else:
                    err_msg = q.get("error") or f"No live mid for {int(round(strike))}{right}"
                    warnings_list.append(err_msg)
                    fallback_px = float(prev_l.get("mid") if isinstance(prev_l.get("mid"), (int, float)) else leg.get("entry_price") or 0.0)
                    snap_legs.append({
                        "id": lid,
                        "mid": round(fallback_px, 4),
                        "bid": None,
                        "ask": None,
                        "iv": prev_l.get("iv") or leg.get("entry_iv"),
                        "delta": prev_l.get("delta"),
                        "dte_rem": round(rem, 3),
                        "expired": False,
                        "source": "carried",
                    })
                    spread_val_pts += side * fallback_px

        if live_req_legs and live_priced_count == 0 and not any_expired:
            detail_msg = warnings_list[0] if warnings_list else "IBKR returned no live option mids for this trade."
            return JSONResponse(status_code=502, content={"status": "error", "detail": detail_msg})

        if model_priced_count > 0:
            warnings_list.append("No live bid/ask (pre-open/halted — IBKR model price used)")

        all_rems = [rem_dtes[l["id"]] for l in legs if l.get("id") in rem_dtes]
        front_rems = [rem_dtes[l["id"]] for l in legs if l.get("bucket") == "front"]
        back_rems = [rem_dtes[l["id"]] for l in legs if l.get("bucket") == "back"]
        if model_priced_count > 0 and live_two_sided_count == 0 and not any_expired:
            snap_source = "ibkr_model"
        elif any_expired or warnings_list:
            snap_source = "ibkr_partial"
        else:
            snap_source = "ibkr"
        snap = {
            "ts_utc": now_utc.isoformat(),
            "as_of_et": now_et.strftime("%Y-%m-%d %H:%M ET"),
            "spot": round(float(spot_ref), 2),
            "spread_val_pts": round(spread_val_pts, 4),
            "pnl_pts": 0.0,
            "pnl_usd": 0.0,
            "roi_pct": 0.0,
            "front_dte_rem": round(min(front_rems) if front_rems else (min(all_rems) if all_rems else 0.0), 3),
            "back_dte_rem": round(max(back_rems) if back_rems else (max(all_rems) if all_rems else 0.0), 3),
            "source": snap_source,
            "legs": snap_legs,
        }
        if is_auto:
            snap["auto"] = True
        snaps = trade.setdefault("snapshots", [])
        snaps.append(snap)
        if len(snaps) > 200:
            trade["snapshots"] = [snaps[0]] + snaps[-199:]

        _recompute_trade_pnls(trade)
        _save_saved_trades(trades)
        sorted_trades = _sort_saved_trades(trades)
        return _sanitize_json_floats({
            "status": "ok",
            "trade": trade,
            "snapshot": snaps[-1],
            "warnings": warnings_list,
            "trades": sorted_trades,
            "open_count": _count_open_trades(sorted_trades),
        })
    except Exception as ex:
        return JSONResponse(status_code=500, content={"status": "error", "detail": str(ex)})


@app.post("/api/spread-trades/{trade_id}/mark")
async def mark_spread_trade(trade_id: str):
    return await _mark_spread_trade_impl(trade_id, is_auto=False)


def get_rth_hourly_mark_slot(now_et: datetime) -> Optional[str]:
    """
    Return an hourly RTH scheduled mark slot key (`YYYY-MM-DD HH:MM`) during NYSE regular
    trading hours (hourly 10:00..15:00 + 15:55 close mark, or 10:00..12:00 + 12:55 on half-days),
    or None outside mark windows, weekends, and NYSE holidays.
    """
    if now_et.tzinfo is None:
        now_et = ET_TZ.localize(now_et)
    else:
        now_et = now_et.astimezone(ET_TZ)
    d = now_et.date()
    if not is_nyse_trading_day(d):
        return None
    t = now_et.time()
    if is_nyse_half_day(d):
        windows = (
            (dtime(10, 0), dtime(10, 10)),
            (dtime(11, 0), dtime(11, 10)),
            (dtime(12, 0), dtime(12, 10)),
            (dtime(12, 55), dtime(13, 0)),
        )
    else:
        windows = (
            (dtime(10, 0), dtime(10, 10)),
            (dtime(11, 0), dtime(11, 10)),
            (dtime(12, 0), dtime(12, 10)),
            (dtime(13, 0), dtime(13, 10)),
            (dtime(14, 0), dtime(14, 10)),
            (dtime(15, 0), dtime(15, 10)),
            (dtime(15, 55), dtime(16, 0)),
        )
    for start_t, end_t in windows:
        if start_t <= t < end_t:
            return f"{d.isoformat()} {start_t.strftime('%H:%M')}"
    return None


async def run_scheduled_trade_marks(slot_key: str) -> Dict[str, int]:
    """Background task to auto-mark all open saved trades once per hourly RTH slot."""
    if state.is_auto_marking_trades:
        return {"marked": 0, "skipped": 0, "errors": 0}
    state.is_auto_marking_trades = True
    state.last_auto_mark_slot = slot_key
    state.last_auto_mark_ts = time.time()
    marked = 0
    skipped = 0
    errors = 0
    try:
        open_trades = [t for t in _load_saved_trades() if isinstance(t, dict) and t.get("status") == "open"]
        if not open_trades:
            return {"marked": 0, "skipped": 0, "errors": 0}
        now_utc = datetime.now(timezone.utc)
        for t in open_trades:
            tid = t.get("id")
            if not tid:
                continue
            snaps_t = t.get("snapshots") or []
            last_snap_t = snaps_t[-1] if snaps_t and isinstance(snaps_t[-1], dict) else None
            if last_snap_t and last_snap_t.get("ts_utc"):
                try:
                    last_dt = datetime.fromisoformat(str(last_snap_t["ts_utc"]))
                    if last_dt.tzinfo is None:
                        last_dt = last_dt.replace(tzinfo=timezone.utc)
                    if (now_utc - last_dt).total_seconds() < 120.0:
                        skipped += 1
                        continue
                except Exception:
                    pass
            try:
                res = await _mark_spread_trade_impl(tid, is_auto=True)
                if isinstance(res, dict) and res.get("status") == "ok":
                    marked += 1
                else:
                    errors += 1
            except Exception:
                errors += 1
            await asyncio.sleep(0.5)
        print(f"[Auto-Mark] RTH slot {slot_key} ET: marked {marked}/{len(open_trades)} open trades (skipped={skipped}, errors={errors}).")
        return {"marked": marked, "skipped": skipped, "errors": errors}
    finally:
        state.is_auto_marking_trades = False


@app.delete("/api/spread-trades/{trade_id}/snapshots/{snap_idx}")
async def delete_spread_trade_snapshot(trade_id: str, snap_idx: int, ts_utc: Optional[str] = None):
    try:
        trades = _load_saved_trades()
        trade = next((t for t in trades if t.get("id") == trade_id), None)
        if not trade:
            return JSONResponse(status_code=404, content={"status": "error", "detail": f"Trade '{trade_id}' not found."})

        snaps = trade.get("snapshots")
        if not isinstance(snaps, list) or not snaps:
            return JSONResponse(status_code=404, content={"status": "error", "detail": "Trade has no check-in snapshots to delete."})

        target_idx = None
        ts_clean = str(ts_utc).strip() if ts_utc is not None else ""
        if 0 <= snap_idx < len(snaps):
            if not ts_clean or str(snaps[snap_idx].get("ts_utc") or "") == ts_clean:
                target_idx = snap_idx
        if target_idx is None and ts_clean:
            for idx_s, s_obj in enumerate(snaps):
                if isinstance(s_obj, dict) and str(s_obj.get("ts_utc") or "") == ts_clean:
                    target_idx = idx_s
                    break

        if target_idx is None:
            return JSONResponse(status_code=404, content={"status": "error", "detail": f"Snapshot index {snap_idx} not found."})

        snaps.pop(target_idx)
        _recompute_trade_pnls(trade)
        _save_saved_trades(trades)
        sorted_trades = _sort_saved_trades(trades)
        return _sanitize_json_floats({
            "status": "ok",
            "trade": trade,
            "deleted_idx": target_idx,
            "trades": sorted_trades,
            "open_count": _count_open_trades(sorted_trades),
        })
    except Exception as ex:
        return JSONResponse(status_code=500, content={"status": "error", "detail": str(ex)})


@app.delete("/api/spread-trades/{trade_id}")
async def delete_spread_trade(trade_id: str):
    try:
        trades = _load_saved_trades()
        new_trades = [t for t in trades if t.get("id") != trade_id]
        if len(new_trades) == len(trades):
            return JSONResponse(status_code=404, content={"status": "error", "detail": f"Trade '{trade_id}' not found."})
        _save_saved_trades(new_trades)
        sorted_trades = _sort_saved_trades(new_trades)
        return _sanitize_json_floats({
            "status": "ok",
            "deleted_id": trade_id,
            "trades": sorted_trades,
            "open_count": _count_open_trades(sorted_trades),
        })
    except Exception as ex:
        return JSONResponse(status_code=500, content={"status": "error", "detail": str(ex)})


@app.get("/api/macro-events")
async def get_macro_events(days: int = 155, include_opex: bool = True):
    try:
        today_d = datetime.now(ET_TZ).date()
        events_list, _ = get_events_in_range(
            today_d - timedelta(days=2),
            today_d + timedelta(days=max(30, min(365, int(days)))),
            include_opex=include_opex,
        )
        return _sanitize_json_floats({
            "status": "ok",
            "events": events_list,
            "custom_events": load_custom_events(),
        })
    except Exception as ex:
        return JSONResponse(status_code=500, content={"status": "error", "detail": str(ex)})


@app.post("/api/macro-events")
async def post_add_macro_event(req: MacroEventCreateRequest):
    try:
        created = add_custom_event(
            date_str=req.date,
            label=req.label,
            short=req.short,
            tier=req.tier,
            category=req.category,
        )
        resp = _build_opt_ts_api_response(include_opex=True)
        resp["created"] = created
        return _sanitize_json_floats(resp)
    except ValueError as ve:
        return JSONResponse(status_code=400, content={"status": "error", "detail": str(ve)})
    except Exception as ex:
        return JSONResponse(status_code=500, content={"status": "error", "detail": str(ex)})


@app.delete("/api/macro-events/{event_id}")
async def delete_macro_event(event_id: str):
    try:
        deleted = delete_custom_event(event_id)
        if not deleted:
            return JSONResponse(status_code=404, content={"status": "error", "detail": f"Event '{event_id}' not found."})
        resp = _build_opt_ts_api_response(include_opex=True)
        resp["deleted_id"] = event_id
        return _sanitize_json_floats(resp)
    except Exception as ex:
        return JSONResponse(status_code=500, content={"status": "error", "detail": str(ex)})


@app.get("/api/tactical-signal")
async def get_tactical_signal():
    """Evaluate Transparent EOD & Live 7DTE Tactical Regime Signal (1-5) with 3-pillar breakdown & walk-forward stats."""
    try:
        daily_df = state.df_daily
        ohlc_df = state.df_daily_ohlc
        if daily_df is None or daily_df.empty:
            if os.path.exists(CACHE_PATH):
                with open(CACHE_PATH, "rb") as f:
                    c_data = pickle.load(f)
                if isinstance(c_data, dict):
                    daily_df = c_data.get("df_daily")
                    ohlc_df = c_data.get("df_daily_ohlc")

        if daily_df is None or daily_df.empty:
            return {"status": "ok", "ready": False, "reason": "Historical daily dataset not loaded yet."}

        last_key = (str(daily_df.index[-1])[:10], int(len(daily_df)))
        cached_bt = state.tactical_backtest_cache if state.tactical_backtest_key == last_key else None

        now_et = datetime.now(ET_TZ)
        win_cur = classify_market_window(now_et)
        live_override = None
        if win_cur.get("is_rth_window"):
            spx_curr, _ = get_current_price(state.spx_ticker, state.latest_spx_close)
            vix_curr, _ = get_current_price(state.vix_ticker, state.latest_vix_close)
            vix9d_curr, _ = get_current_price(state.vix9d_ticker, state.latest_vix9d_close)
            vix3m_curr, _ = get_current_price(state.vix3m_ticker, state.latest_vix3m_close)
            vvix_curr, _ = get_current_price(state.vvix_ticker, state.latest_vvix_close)
            vxn_curr, _ = get_current_price(state.vxn_ticker, state.latest_vxn_close)
            if all(v and v > 0 for v in (spx_curr, vix_curr, vix9d_curr, vix3m_curr, vvix_curr, vxn_curr)):
                spx_hi = spx_curr
                spx_lo = spx_curr
                if state.df_ts_1d is not None and not state.df_ts_1d.empty and "spx" in state.df_ts_1d.columns:
                    try:
                        spx_hi = max(spx_hi, float(state.df_ts_1d["spx"].max()))
                        spx_lo = min(spx_lo, float(state.df_ts_1d["spx"].min()))
                    except Exception:
                        pass
                live_override = {
                    "is_rth": True,
                    "date": now_et.strftime("%Y-%m-%d"),
                    "as_of_label": f"Live Preview ({now_et.strftime('%H:%M')} ET)",
                    "spx": spx_curr,
                    "spx_high": spx_hi,
                    "spx_low": spx_lo,
                    "vix": vix_curr,
                    "vix9d": vix9d_curr,
                    "vix3m": vix3m_curr,
                    "vvix": vvix_curr,
                    "vxn": vxn_curr,
                }

        res = compute_tactical_regime_signal(
            daily_df,
            df_daily_ohlc=ohlc_df,
            live_override=live_override,
            cached_backtest=cached_bt,
        )
        if res.get("ready") and isinstance(res.get("backtest"), dict) and res["backtest"].get("available"):
            state.tactical_backtest_key = last_key
            state.tactical_backtest_cache = res["backtest"]

        return _sanitize_json_floats({"status": "ok", **res})
    except Exception as ex:
        return JSONResponse(status_code=500, content={"status": "error", "detail": str(ex)})


@app.get("/api/eq-delta-rotation-history")
async def get_eq_delta_rotation_history():
    """Return the 1-minute intraday Equal-Delta Term Rotation sample ring for charting."""
    try:
        return get_equal_delta_rotation_history(state.eq_delta_rotation_ring)
    except Exception as ex:
        return JSONResponse(status_code=500, content={"status": "error", "detail": str(ex)})


@app.websocket("/ws/live")
async def websocket_endpoint(websocket: WebSocket):
    await websocket.accept()
    state.active_websockets.append(websocket)
    try:
        await websocket.send_json(compute_live_payload())
        while True:
            await websocket.receive_text()
    except WebSocketDisconnect:
        if websocket in state.active_websockets:
            state.active_websockets.remove(websocket)
    except Exception:
        if websocket in state.active_websockets:
            state.active_websockets.remove(websocket)


# ==============================================================================
# MAIN ENTRYPOINT
# ==============================================================================
def main():
    parser = argparse.ArgumentParser(description="Overvix & VIX/VIX3M Live Web Terminal")
    parser.add_argument('--port', type=int, default=DEFAULT_IBKR_PORT, help=f"IBKR socket port (default: {DEFAULT_IBKR_PORT})")
    parser.add_argument('--web-port', type=int, default=DEFAULT_WEB_PORT, help=f"Web server port (default: {DEFAULT_WEB_PORT})")
    parser.add_argument('--client-id', type=int, default=DEFAULT_CLIENT_ID, help=f"API Client ID (default: {DEFAULT_CLIENT_ID})")
    parser.add_argument('--open-browser', '--browser', dest='open_browser', action='store_true', default=False,
                        help="Automatically open web browser on launch (default: False)")
    parser.add_argument('--no-browser', dest='open_browser', action='store_false',
                        help="Do not automatically open browser on launch (default behavior)")
    args = parser.parse_args()

    state.port = args.port
    state.client_id = args.client_id

    if args.open_browser:
        def open_browser():
            url = f"http://localhost:{args.web_port}"
            # Poll /api/status until server is responsive before opening browser
            for _ in range(60):
                try:
                    with urllib.request.urlopen(f"{url}/api/status", timeout=0.5) as resp:
                        if resp.status == 200:
                            break
                except Exception:
                    time.sleep(0.15)
            print(f"[Dashboard] Opening web dashboard in browser: {url}")
            webbrowser.open(url)
        import threading
        threading.Thread(target=open_browser, daemon=True).start()

    print(f"[Dashboard] Running on http://127.0.0.1:{args.web_port}")
    uvicorn.run(app, host="127.0.0.1", port=args.web_port, log_level="warning")


if __name__ == '__main__':
    main()
