# Overvix & Volatility Term Structure Terminal

A real-time volatility dashboard for options trading, volatility arbitrage, and equity index mean-reversion analysis across **SPX / VIX** and **NDX / VXN**. Built with **Interactive Brokers (`ib-async`)**, **FastAPI**, **WebSockets**, and **Plotly.js**.

---

## Overview

The **Overvix Terminal** tracks the live relationship between index spot moves, implied volatility, term structure, option skew, and multi-session divergences in real time and across cached historical sessions.

```
+---------------------------------------------------------------------------------------------------+
|  OVERVIX & VOLATILITY TERM STRUCTURE TERMINAL   [SPX/VIX | NDX/VXN]  [Date Replay]  [Config]      |
|  Strip: [Spot] [VIX / Fwd Vol] [VIX/VIX3M] [Fair VIX] [Overvix + Shield] [VX Curve] [25D/4M RR]   |
|         [VVIX] [COR1M] [Tech Premium] [Swing Div Radar] [Vol Playbook Radar (SPX)]                |
+---------------------------------------------------------------------------------------------------+
|  [Spot-Vol Regression & Overvix Zone]            |   [Volatility Term Structure (VIX / VIX3M)]    |
|  - 60D OLS Trendline, R², Slope, 1/beta, +Band   |   - 9-step Sync Slider (1D 1m .. MAX 2Y 1d)    |
|  - Intraday Breadcrumb Trail & Beacon            |   - VIX/VIX3M, VIX9D/VIX, Optional Fwd 9->30D  |
+--------------------------------------------------+------------------------------------------------+
|  [SPX & VIX Spot-Vol & Overvix Residual Monitor] |   [Composite Fair VIX & Structural Residual]   |
|  - Spot % vs Vol pts (Invertible Scale) + GTH    |   - PDV-4 + Constrained Quad DD Composite      |
|  - Recovery Anchor + Post-Anchor Residual        |   - Standalone HAR-RV & Structural Fair Gap    |
|  - Lower Pane: Instantaneous Overvix Residual    |   - Configurable Blend Mode & VRP Mode         |
+---------------------------------------------------------------------------------------------------+
```

---

## Key Models & Features

### 1. Spot-Vol OLS Regression, Overvix Residual & Calendar Artifact Shield
- **Rolling 60-Day OLS Baseline**: Regresses daily spot percentage moves ($\Delta\text{Spot}\%$) against daily volatility point moves ($\Delta\text{Vol pts}$) over the trailing completed trading sessions (default 60D, configurable). Parameters (`Window`, `R²`, `Slope`, `Vol Slope 1/β`, `Intercept`) are displayed directly inside the Spot-Vol Regression card above the chart.
- **Overvix / Over-VXN Residual**: Measures intraday deviation from the regression line against configurable capitulation thresholds (default `+2.0 pts` SPX, `+2.5 pts` NDX), plotted as an intraday breadcrumb trail with an active beacon marker.
- **Calendar-Drift Artifact Shield (`calendar_artifact_engine.py`)**:
  - Uses an NYSE/Cboe trading calendar and 30-calendar-day variance-time counter with an empirical ridge-regularized estimator for Monday roll, Friday bleed, and holiday drift.
  - Combines spot VIX residual with constant-maturity 30-day VIX futures (`VX30`) / `VIX3M` confirmation (`Raw` vs `Calendar Clean` toggle in the Artifact Shield popover).

### 2. Composite Fair VIX Engine (`fair_vix_engine.py`)
- **Multi-Timescale Linear PDV-4**: Implements fast/slow EWMA $R_1$ and $\sqrt{R_2}$ path-dependent volatility factors (Guyon & Lekeufack 2023).
- **252-Day Exponentially Weighted Constrained Quadratic Drawdown Regression**: Fits 30D half-life exponentially weighted regression over rolling 60D drawdowns.
- **Configurable Composite Blend & VRP**: Supports `r2_weighted`, `equal`, `pdv_only`, and `quad_only` blend modes plus `auto` (bounded) or `fixed` Volatility Risk Premium (VRP) points via the Fair VIX popover and Config modal.
- **Standalone HAR-RV + Realized Vol**: Displays asymmetric EWMA HAR-RV alongside 5D, 10D, and 21D Yang-Zhang / close-to-close realized volatility for independent reference (unblended).

### 3. Volatility Term Structure, Forward Volatility & VIX Futures Curve
- **Volatility Term Structure (`VIX / VIX3M` & `VIX9D / VIX`)**:
  - Normal Contango (`Ratio < 0.90`), Pre-Panic Flattening (`0.90 <= Ratio < 1.00`), and Backwardation / Inversion (`Ratio >= 1.00`).
  - Tracks intraday and multi-day progression alongside `VIX9D / VIX` front-end kinks.
- **Variance-Implied Forward Volatility (`vol_playbook_engine.py`)**:
  - Displays `Fwd 9→30D` and `Fwd 30→90D` inside the summary strip pill (`#strip-fwd-vol-pill`) and chart tooltips, with an optional toggleable `Fwd 9→30D (21d)` line on the Term Structure chart (SPX).
- **Live CFE VIX Futures Curve**:
  - Streams CFE `VX1..VXn` maturities in the VIX Futures popover, reporting `M1/M2` spread/percentage, `VX30` constant-maturity interpolate, inversion pair count, and curve regime (`CONTANGO`, `BACKWARDATION`, `FULL BACKWARDATION`).
- **9-Step Synchronized Timeframe Sliders**:
  Term Structure, Spot-Vol Monitor, and Fair VIX Monitor each expose a stepped slider (`0` to `8`) with `Sync` enabled by default across all three charts:
  1. `1D`: Intraday 1-minute RTH bars (`390` bars target)
  2. `5D`: 1-Week 5-minute bars
  3. `10D`: 2-Week 5-minute bars
  4. `1M`: 1-Month 5-minute bars
  5. `3M`: Quarterly 30-minute bars (aligned to 90D `VIX3M` tenor)
  6. `6M`: Semi-Annual 30-minute bars
  7. `YTD`: Year-to-Date daily bars
  8. `1Y`: 1-Year daily bars (`252` trading sessions)
  9. `MAX`: 2-Year daily bars (`500` trading sessions)

### 4. Spot-Vol Overlay, GTH Sync & Recovery Anchor
- **Normalized Dual Overlay + Lower Residual Pane**: Plots normalized Spot % vs Vol pts (with an inverted vol scale toggle) in the upper pane and instantaneous Overvix Residual in the lower pane.
- **Extended Hours / GTH Support**: On `1D`, `5D`, and `10D`, optionally synchronizes pre-market / GTH bars using CME `ES` futures vs CBOE `VIX` GTH.
- **Recovery Anchor & Leader Diagnostic**:
  - Click any bar on the chart (`Anchor`) or toggle `Daily` (Daily Reset anchored to each prior official close) with zero-aligned dual Y-axes.
  - Computes post-anchor Overvix residual (plus Gap vs Intraday split on 1D Daily mode), elapsed time, and whether vol crushed first (`VOL CRUSH LEADING`) or equities rebounded first (`EQUITIES LEADING`).

### 5. Constant-30D 25Δ Smile, 9D/30D/90D Equal-Delta Surface & 4M Wing Skew (`skew_engine.py`)
- **Constant-30D 25Δ Smile**: Streams live `Near <= 30 DTE` and `Far > 30 DTE` SPX option chains (~25Δ Put, ATM, ~25Δ Call), variance-interpolates to constant 30D, and computes ATM-normalized 25Δ Risk Reversal (`RR / ATM IV`), Put/Call Wing shares, 25Δ Butterfly tail curvature, and log-strike slope with EOD history in `data/skew_history.json` (empirical percentile rank after 20+ sessions).
- **Equal-Delta Surface (`9D / 30D / 90D` inside `25Δ RR` popover)**: Also subscribes to a ~9D `SPXW` and ~90D `SPX` 25Δ smile triplet (`25Δ Put`, `ATM`, `25Δ Call`), comparing `9D` vs `30D` vs `90D` IVs and raw 25Δ RR alongside intraday `9−30` and `30−90` delta shifts.
- **4M Wing Risk Reversal (`4M RR` popover)**: Streams a ~4-month SPX option pair at fixed moneyness (`+10%` OTM Call / `-15%` OTM Put), reporting wing IV skew and net credit/cash.
- Supports manual on-demand recalibration via `POST /api/recalibrate_25d_skew` and `POST /api/recalibrate_4m_skew`.

### 6. Close-Only Spot-Vol Swing Divergence Engine (`swing_divergence_engine.py`)
- Scans daily closes for causal multi-session non-confirmations across **SPX/VIX** and **NDX/VXN**:
  - **Bullish Long ("Stretched Fear")**: Volatility makes a higher closing high than a prior 1–6 week swing peak while Spot holds at or above that swing's closing low.
  - **Bearish Short ("Complacency / Exhaustion")**: Volatility makes a lower closing low than a prior 1–6 week swing trough while Spot fails to clear that swing's closing high.
- Lifecycle states: `INTRADAY_WATCH` -> `CLOSE_WINDOW` (`15:00–16:00 ET`) -> `CLOSE_CONFIRMED` (`>= 16:00 ET` or replay). Exposed in the Swing Divergence Radar popover and plotted directly on the Spot-Vol Regression and Fair VIX charts.

### 7. Unified Active Vol Playbook Radar (`vol_playbook_engine.py`, SPX Only)
- Evaluates 6 complementary setups scored `0–100` (`ACTIVE >= 70`, `FORMING >= 45`, `QUIET`, `VETOED`, `STANDBY`):
  1. **Front-End Kink Calendar** (Short 7–10D / Long 30D ATM when `VIX9D/VIX` kinks and `Fwd 9→30D` compresses)
  2. **VIX Curve Snap-Back** (Inverted `VX1/VX2` or `VIX/VIX3M` paired with rich VIX, Overvix stretch, and VVIX/Swing Div exhaustion)
  3. **Cheap Upside Gamma Squeeze** (Stressed tape + exhaustion trigger + steep 25Δ skew / cheap upside call wings)
  4. **Coiled Pre-Shock Convexity** (Steep contango + cheap vol vs Fair/HAR-RV + coiled `COR1M` or bearish swing div + quiet VVIX/wings)
  5. **Downside Vega Flow** (Two-phase detector: `ACCELERATING` vega surge vs `MONETIZE` spike exhaustion)
  6. **Equal-Delta Term Rotation** (Live IBKR 1-minute ring buffer monitoring intraday `9D / 30D / 90D` 25Δ Put/Call/ATM rotation)
- Applies hard veto guards (e.g., Full Backwardation, Calendar Artifact Shield, Stress Already Priced), cross-setup tension warnings, and optional `VoiceManager` speech alerts.

### 8. Cross-Market Monitors, Historical Replay & PWA
- **VVIX & Divergence**, **COR1M** (`CBOE 1-Month Implied Correlation`), and **Tech Vol Premium (`VXN - VIX` & `VXN / VIX`)**.
- **Historical Replay (`session_history.py`)**: 1-minute replay for any cached or IBKR-fetched date via the date picker or presets in `data/notable_dates.json`, cached offline under `data/sessions/<YYYY-MM-DD>.json`.
- **Voice Alerts & PWA**: Web Speech API audio alerts (`VoiceManager`) for Overvix/Confluence/Playbook triggers plus installable Edge/Chrome PWA (`manifest.json`, `sw.js`).

---

## Architecture & Data Flow

```
                      +-----------------------------+
                      |   Interactive Brokers TWS   |
                      |   or IB Gateway (Port 7496) |
                      +--------------+--------------+
                                     |
                                     | ib-async (native socket)
                                     v
+------------------------------------+---------------------------------------+
|  BACKEND: dashboard.py (FastAPI + asyncio)                                 |
|                                                                            |
|  - fair_vix_engine.py         PDV-4, Quad DD composite & HAR-RV / RV       |
|  - calendar_artifact_engine.py Calendar drift shield & VX30 confirmation   |
|  - skew_engine.py             Constant-30D 25Δ & 4M smile / EOD history    |
|  - swing_divergence_engine.py Close-only multi-session swing divergences   |
|  - vol_playbook_engine.py     Forward vol, Eq-Delta ring, 6-setup Radar    |
|  - session_history.py         1-min replay builder & data/sessions cache   |
|  - WebSocket /ws/live + REST APIs                                          |
+------------------------------------+---------------------------------------+
                                     |
                                     | WebSocket JSON Stream / REST APIs
                                     v
+------------------------------------+---------------------------------------+
|  FRONTEND: Browser Terminal / PWA (static/index.html, dashboard.js, CSS)   |
|                                                                            |
|  - Top Market Strip, Popovers & Radar Panels (Fair VIX, Shield, Playbook)  |
|  - Spot-Vol Regression Chart with Trail, Beacon & Regression Params Bar    |
|  - Volatility Term Structure (VIX/VIX3M, VIX9D/VIX, Fwd 9->30D)            |
|  - Spot-Vol Overlay, GTH Sync, Recovery Anchor & Overvix Residual Pane     |
|  - Composite Fair VIX & Structural Residual Monitor                        |
+----------------------------------------------------------------------------+
```

---

## Prerequisites

### 1. Interactive Brokers TWS or IB Gateway
- Ensure **TWS** or **IB Gateway** is running and logged in.
- Configure API settings (`File -> Global Configuration -> API -> Settings`):
  - **Enable ActiveX and Socket Clients**: Checked
  - **Socket port**: `7496` (Live TWS), `7497` (Paper TWS), `4001` (Gateway Live), or `4002` (Gateway Paper)
  - **Allow connections from localhost only**: Checked (or add `127.0.0.1` to trusted IPs)
  - **Read-Only API**: Unchecked optional (dashboard only reads market data)

### 2. Market Data Subscriptions (IBKR)
Enable the following **North America (Non-Professional)** subscriptions in IBKR Account Management (`Market Data Subscriptions`):

| IBKR Subscription | Monthly Fee | Symbols / Features Covered |
| :--- | :--- | :--- |
| `US Securities Snapshot and Futures Value Bundle (NP,L1)` | `USD 10.00 / Month` *(waived at $30+ monthly commissions)* | `SPX`, Cboe indices (`VIX`, `VIX3M`/`VXV`, `VIX9D`, `VVIX`, `VXN`, `COR1M`), CME `ES` futures (GTH), and base bundle required for Options Add-On |
| `US Equity and Options Add-On Streaming Bundle (NP)` | `USD 4.50 / Month` | Live `SPX` option chains (Constant-30D 25Δ Smile, Equal-Delta Term Slope, and 4M +10%/-15% Wing RR) |
| `CFE Enhanced (NP,L1)` | `USD 4.50 / Month` | Live CFE VIX futures (`VX1..VXn`) for the VIX Futures Curve & `VX30` confirmation |
| `NASDAQ Global Index Data Service (NP)` | `USD 3.50 / Month` | `NDX` (Nasdaq-100 Index) for the `NDX / VXN` view |

*(Free waived add-ons such as `US Real-Time Non Consolidated Streaming Quotes` can remain enabled alongside these.)*

---

## Installation

1. **Navigate to the repository directory**:
   ```powershell
   cd overvix
   ```

2. **Activate the virtual environment**:
   ```powershell
   .\.venv\Scripts\Activate.ps1
   ```

3. **Install dependencies**:
   ```powershell
   pip install -r requirements.txt
   ```

### Dependencies (`requirements.txt`)
- `ib-async >= 2.1.0`: Asyncio-driven Interactive Brokers TWS/Gateway client.
- `fastapi >= 0.110.0`: Async web framework for REST and WebSocket endpoints.
- `uvicorn[standard] >= 0.28.0`: ASGI web server.
- `websockets >= 12.0`: Real-time bidirectional streaming.
- `pandas >= 2.0.0`: Time-series alignment and rolling window calculations.
- `numpy >= 1.24.0` & `scipy >= 1.10.0`: Linear regression, constrained least squares, and numerical routines.
- `matplotlib >= 3.7.0`: Color and plotting utilities.

---

## Running the Dashboard

### 1-Click Windows Launcher (Edge PWA + Server)
```bat
run_app.bat
```
Launches the installed Edge Web App / PWA window and starts `dashboard.py` if port `8082` is not already listening.

### Standard Launch (Default IBKR Port 7496, Web Port 8082)
```powershell
python dashboard.py
```
Starts headlessly on `http://127.0.0.1:8082` without opening a browser tab.

### Open Web Browser on Launch
```powershell
python dashboard.py --open-browser
# or:
python dashboard.py --browser
```

### CLI Arguments
| Flag | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `--port` | `int` | `7496` | IBKR TWS / Gateway socket port (`7496` Live, `7497` Paper, `4001`/`4002` Gateway). |
| `--web-port` | `int` | `8082` | Port for the web UI and HTTP/WebSocket API. |
| `--client-id` | `int` | `20` | IBKR API client ID. |
| `--open-browser`, `--browser` | `flag` | `False` | Open default web browser on launch. |
| `--no-browser` | `flag` | `True` (default) | Do not open a browser tab on launch. |

#### Examples
```powershell
# Connect to TWS Paper Trading on port 7497
python dashboard.py --port 7497

# Connect to IB Gateway on port 4001 with custom web port 8080 and open browser
python dashboard.py --port 4001 --web-port 8080 --client-id 42 --open-browser
```

---

## REST & WebSocket API Reference

| Endpoint | Method | Description |
| :--- | :--- | :--- |
| `/` | `GET` | Serves the main UI ([`static/index.html`](static/index.html)). |
| `/manifest.json`, `/manifest.webmanifest`, `/sw.js`, `/favicon.ico` | `GET` | Serves PWA manifest, service worker, and icons. |
| `/api/bootstrap` | `GET` | Initial snapshot: metrics, 60D OLS regression, Fair VIX, Term Structure horizons (`1D`..`MAX`), Skew, Swing Divergence, and Vol Playbook. |
| `/api/status` | `GET` | Current live payload snapshot (same structure broadcast over `/ws/live`). |
| `/api/available-dates` | `GET` | Cached session dates, available daily history bounds, and notable presets. |
| `/api/notable-dates` | `POST` | Saves a custom notable date preset to [`data/notable_dates.json`](data/notable_dates.json). |
| `/api/session?date=YYYY-MM-DD` | `GET` | Fetches or loads cached 1-minute historical replay for `YYYY-MM-DD`. |
| `/api/config` | `POST` | Updates persisted settings in [`data/user_config.json`](data/user_config.json) (`spx_threshold`, `ndx_threshold`, `window`, `interval`, `vrp_mode`, `vrp_fixed_pts`, `fair_vix_blend`, `overvix_cal_mode`, and Swing Divergence parameters). |
| `/api/recalibrate_25d_skew` | `POST` | Recalibrates Constant-30D 25Δ option strikes (`asset`, `mode`: `spot` / `reset`). |
| `/api/recalibrate_4m_skew` | `POST` | Recalibrates 4M wing (`+10%` Call / `-15%` Put) strikes (`asset`, `mode`: `spot` / `reset`). |
| `/ws/live` | `WebSocket` | Real-time JSON stream pushing market ticks, Fair VIX, Term Structure, Skew, Swing Divergence, and Vol Playbook updates. |

---

## Project Structure

```
overvix/
│
├── dashboard.py                    # Main FastAPI server, IBKR data loop, WebSocket broadcaster
├── fair_vix_engine.py              # PDV-4, constrained quadratic DD Fair VIX, HAR-RV & RV
├── calendar_artifact_engine.py     # Calendar drift estimation, NYSE/Cboe calendar, VX30 confirmation
├── skew_engine.py                  # Constant-30D 25Δ volatility smile + EOD skew history
├── swing_divergence_engine.py      # Causal close-only Spot-Vol swing divergence scanner
├── vol_playbook_engine.py          # Forward vol, Eq-Delta rotation ring, 6-setup Playbook Radar
├── session_history.py              # Historical 1-min session fetcher, normalizer & disk cache
├── requirements.txt                # Python dependencies
├── run_app.bat                     # Windows Edge PWA launcher
├── test_session_history.py         # Unit tests for historical session engine
├── README.md                       # Documentation
│
├── data/
│   ├── history_cache.pkl           # Cached daily OHLC/index history
│   ├── notable_dates.json          # Saved notable historical session presets
│   ├── skew_history.json           # Daily EOD 25Δ skew history for percentile ranking
│   ├── user_config.json            # Persisted thresholds, VRP/blend, and Swing Div parameters
│   └── sessions/                   # Cached 1-minute intraday session JSON files
│
├── static/
│   ├── index.html                  # Dashboard markup, popovers, and cards
│   ├── dashboard.js                # Plotly.js charts, WebSocket client, Radar UI, VoiceManager
│   ├── styles.css                  # Custom styles and 530px chart containers
│   ├── manifest.json               # PWA web app manifest
│   ├── sw.js                       # PWA service worker
│   └── favicon.* / favicon-*.png   # Application icons
│
└── scratch/                        # Local ad-hoc test/inspection scripts
```

---

## Mathematical Formulations

### 1. Spot-Vol Slope and Overvix Residual
Given $N$ historical trading days of percent changes $x_i = \Delta\text{SPX}_i\%$ and point changes $y_i = \Delta\text{VIX}_i$:
$$\beta = \frac{\sum_{i=1}^N (x_i - \bar{x})(y_i - \bar{y})}{\sum_{i=1}^N (x_i - \bar{x})^2}, \quad \alpha = \bar{y} - \beta \bar{x}$$

$$\text{Expected } \Delta\text{VIX} = \alpha + \beta \times \Delta\text{SPX}_{\text{curr}}\%$$

$$\text{Overvix Residual} = \Delta\text{VIX}_{\text{curr}} - \text{Expected } \Delta\text{VIX}$$

### 2. Variance-Implied Forward Volatility
Computed from constant-maturity variance differences across 9D, 30D, and 90D tenors (`vol_playbook_engine.py`):
$$\sigma_{\text{fwd}(9\to 30)} = \sqrt{\frac{30\,\text{VIX}^2 - 9\,\text{VIX9D}^2}{21}}, \quad \sigma_{\text{fwd}(30\to 90)} = \sqrt{\frac{90\,\text{VIX3M}^2 - 30\,\text{VIX}^2}{60}}$$

---

## License & Disclaimer

This software is for research, analysis, and educational purposes only. Market trading involves substantial risk of loss. Past performance and statistical regression models do not guarantee future results.
