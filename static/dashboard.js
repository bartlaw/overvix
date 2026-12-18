/**
 * Overvix & Volatility Term Structure — Real-Time WebSocket Client & Plotly Visualizer
 */

// Global State
let soundEnabled = (localStorage.getItem('overvix_voice_enabled') === 'true'); // Persisted voice alert state
let lastOvervixSignal = false;
let lastInversionSignal = false;
let currentSpxThreshold = 2.0;
let currentNdxThreshold = 2.5;
let currentThreshold = 2.0;
let currentOvCalMode = 'raw'; // 'raw' | 'calendar_clean'
let currentTimeframe = '1D'; // '1D', '5D', '1Y'
let spotVolClickAction = 'anchor'; // 'anchor' | 'load'
let currentCorrMode = 'dual'; // 'dual', 'corr_only'
let isVolInverted = true; // Invert volatility axis on correlation overlay for lockstep tracking
let isBetaScaled = true;  // Beta-locked scale mode (1% Spot = |Slope| pts Vol)
let isVixHighsMarked = true; // Mark distinct VIX new highs on correlation overlay
let currentAssetPair = 'SPX'; // 'SPX' | 'NDX'
let tsChartMode = 'ts'; // 'ts' (9D/30D/90D Term Structure) | 'vvix' (Vol-of-Vol Monitor)
let showVix9dOnChart = true; // Overlay VIX9D (9d) & 9D/30D ratio in Term Structure mode
let showVix1dOnChart = false; // Overlay VIX1D (1d) & 1D/30D ratio in Term Structure mode
let showFwdVolOnChart = false; // Overlay variance-implied Forward Volatility (9D->30D) in Term Structure mode
let lastTsChartSig = ''; // Tracks active trace layout in #term-structure-chart for safe live WS restyle
let showCorrSwingDiv = true; // Overlay close-only Swing Sentiment Divergence markers (3M-MAX)
let cachedSwingDivSpx = null;
let cachedSwingDivNdx = null;
let currentSdConfig = { min_days: 5, max_days: 30, min_vix_pts: 0.40, max_spot_dist_pct: 2.5 };

// SPX Options Term Structure & Forward IV (FIV) Chart State
let optTsData = null;
let optTsShow0Dte = false;
let optTsShowPrev = false;
let optTsShowBase = true;
let optTsShowFwdMove = true;
let optTsShowCallouts = true;
let optTsShowEventLabels = true;
let optTsPollTimer = null;
let cachedOptTsVersion = null;
let cachedTradesVersion = null;
let optTsSelectedSlots = []; // Up to 2 clicked expiries compared side-by-side
let optTsSkewSeqCounter = 0;

// Fullscreen-only bottom zoom rangeslider helpers for time-based charts
const FS_RANGESLIDER_CHARTS = new Set(['term-structure-chart', 'correlation-chart', 'fair-vix-chart']);
const chartFsZoomEpoch = {};
const chartLastUiRevDomain = {};

function getChartUiRevision(chartId, domainKey = 'default') {
  chartLastUiRevDomain[chartId] = domainKey;
  const epoch = chartFsZoomEpoch[chartId] || 0;
  return `${chartId}:${domainKey}:${epoch}`;
}

function bumpChartFsZoomEpoch(chartId) {
  chartFsZoomEpoch[chartId] = (chartFsZoomEpoch[chartId] || 0) + 1;
  const dom = chartLastUiRevDomain[chartId] || 'default';
  return `${chartId}:${dom}:${chartFsZoomEpoch[chartId]}`;
}

function isChartInFullscreen(chartId) {
  const el = document.getElementById(chartId);
  return Boolean(el && el.closest('.chart-card-fullscreen'));
}

function getFullscreenRangesliderXAxisProps(chartId) {
  if (FS_RANGESLIDER_CHARTS.has(chartId) && isChartInFullscreen(chartId)) {
    return {
      fixedrange: false,
      rangeslider: {
        visible: true,
        bgcolor: '#0b1120',
        bordercolor: '#334155',
        borderwidth: 1,
        thickness: 0.065,
      },
    };
  }
  return {
    fixedrange: true,
    rangeslider: { visible: false },
  };
}

// Historical Mode State
let currentViewMode = 'live'; // 'live' | 'historical'
let selectedHistoricalDate = null;
let cachedLiveBootstrap = null;
let cachedLiveTs = null;
let cachedLiveCorr = null;
let cachedLiveTechVol = null;
let cachedLiveCorrNdx = null;
let lastLiveUpdatePayload = null;
let cachedHistoricalData = null;
let cachedActiveSessionDate = null;
let cachedIsRthActive = null;
let cachedHistVersion = 0;
let cachedSkewEodFallback = null;
let activeSocket = null;

function syncProbDistModule(payload) {
  const activePayload = payload || ((currentViewMode === 'historical' && cachedHistoricalData) ? cachedHistoricalData : (lastLiveUpdatePayload || cachedBootstrap));
  if (window.OvervixProbDist && typeof window.OvervixProbDist.updateFromDashboard === 'function') {
    window.OvervixProbDist.updateFromDashboard(activePayload, {
      assetPair: currentAssetPair,
      isHistorical: currentViewMode === 'historical',
      sessionDate: selectedHistoricalDate || (activePayload && activePayload.session_date) || null,
      optTsData,
      skewEodFallback: cachedSkewEodFallback,
      isGthEnabled,
    });
  }
  if (window.OvervixEqRibbon && typeof window.OvervixEqRibbon.updateFromDashboard === 'function') {
    window.OvervixEqRibbon.updateFromDashboard(activePayload, {
      assetPair: currentAssetPair,
      isHistorical: currentViewMode === 'historical',
      isGthEnabled,
    });
  }
}

window.OvervixReportContext = function () {
  const activePayload = (currentViewMode === 'historical' && cachedHistoricalData)
    ? cachedHistoricalData
    : (lastLiveUpdatePayload || cachedBootstrap);
  return {
    assetPair: currentAssetPair,
    viewMode: currentViewMode,
    selectedHistoricalDate,
    isGthEnabled,
    tsTimeframe: currentTimeframe,
    corrTimeframe: currentCorrTf,
    fvTimeframe: currentFvTf,
    tsChartMode,
    overvixChartMode: currentOvervixChartMode,
    payload: activePayload,
    bootstrap: cachedBootstrap,
    optTsData,
    skewEodFallback: cachedSkewEodFallback,
  };
};

// Multi-Timeframe Configuration Suite across 9 stepped horizons
const TF_STEPS = ['1D', '5D', '10D', '1M', '3M', '6M', 'YTD', '1Y', 'MAX'];

const TF_CONFIG = {
  '1D': {
    step: 0,
    label: '1D',
    badgeText: '1D &bull; Intraday (1m)',
    pillText: 'Intraday 1m',
    pillClass: 'bg-amber-950/80 text-amber-300 border-amber-800/60',
    granularity: '1m',
    tsSub: '30-Day vs. 90-Day Volatility Ratio & Inversion Monitor (1-min bars)',
    corrSub: 'Minute-by-Minute Normalized Overlay (Upper) & Instantaneous Overvix Residual (Lower)',
    corrTraceName: 'Overvix Residual',
    corrHoverLabel: 'Overvix Residual',
    liveLabel: 'Latest Residual:',
    xTitle: 'Today Intraday Time (US/Eastern)',
    tickformat: '%H:%M',
    timeHoverFmt: '%b %d, %H:%M',
    rangebreaks: [{ pattern: 'hour', bounds: [16.01, 9.5] }]
  },
  '5D': {
    step: 1,
    label: '5D',
    badgeText: '5D &bull; 1-Week (5m)',
    pillText: '1-Week 5m',
    pillClass: 'bg-blue-950/80 text-blue-300 border-blue-800/60',
    granularity: '5m',
    tsSub: '5-Day Term Structure Progression & Ratio Shifts (5-min bars)',
    corrSub: '5-Minute Normalized Overlay (Upper) & Instantaneous Overvix Residual (Lower)',
    corrTraceName: 'Overvix Residual',
    corrHoverLabel: 'Overvix Residual',
    liveLabel: 'Latest Residual:',
    xTitle: '5-Day Timeline (US/Eastern)',
    tickformat: '%b %d %H:%M',
    timeHoverFmt: '%b %d, %H:%M',
    rangebreaks: [{ pattern: 'day of week', bounds: ['sat', 'mon'] }, { pattern: 'hour', bounds: [16.01, 9.5] }]
  },
  '10D': {
    step: 2,
    label: '10D',
    badgeText: '10D &bull; 2-Week (5m)',
    pillText: '2-Week 5m',
    pillClass: 'bg-sky-950/80 text-sky-300 border-sky-800/60',
    granularity: '5m',
    tsSub: '10-Day Term Structure Progression & Ratio Shifts (5-min bars)',
    corrSub: '5-Minute Normalized Overlay (Upper) & Instantaneous Overvix Residual (Lower)',
    corrTraceName: 'Overvix Residual',
    corrHoverLabel: 'Overvix Residual',
    liveLabel: 'Latest Residual:',
    xTitle: '10-Day Timeline (US/Eastern)',
    tickformat: '%b %d',
    timeHoverFmt: '%b %d, %H:%M',
    rangebreaks: [{ pattern: 'day of week', bounds: ['sat', 'mon'] }, { pattern: 'hour', bounds: [16.01, 9.5] }]
  },
  '1M': {
    step: 3,
    label: '1M',
    badgeText: '1M &bull; 1-Month (5m)',
    pillText: '1-Month 5m',
    pillClass: 'bg-indigo-950/80 text-indigo-300 border-indigo-800/60',
    granularity: '5m',
    tsSub: 'Monthly OPEX Cycle & Term Structure Inversions (5-min bars)',
    corrSub: '5-Minute Normalized Overlay (Upper) & Instantaneous Overvix Residual (Lower)',
    corrTraceName: 'Overvix Residual',
    corrHoverLabel: 'Overvix Residual',
    liveLabel: 'Latest Residual:',
    xTitle: '1-Month Timeline (US/Eastern)',
    tickformat: '%b %d',
    timeHoverFmt: '%b %d, %H:%M',
    rangebreaks: [{ pattern: 'day of week', bounds: ['sat', 'mon'] }, { pattern: 'hour', bounds: [16.01, 9.5] }]
  },
  '3M': {
    step: 4,
    label: '3M',
    badgeText: '3M &bull; Quarterly (30m)',
    pillText: 'Quarterly 30m',
    pillClass: 'bg-purple-950/80 text-purple-300 border-purple-800/60',
    granularity: '30m',
    tsSub: 'Quarterly Term Structure & Native VIX3M Tenor Match (30-min bars)',
    corrSub: '30-Minute Normalized Overlay (Upper) & Instantaneous Overvix Residual (Lower)',
    corrTraceName: 'Overvix Residual',
    corrHoverLabel: 'Overvix Residual',
    liveLabel: 'Latest Residual:',
    xTitle: '3-Month Timeline (US/Eastern)',
    tickformat: '%b %d',
    timeHoverFmt: '%b %d, %H:%M',
    rangebreaks: [{ pattern: 'day of week', bounds: ['sat', 'mon'] }, { pattern: 'hour', bounds: [16.01, 9.5] }]
  },
  '6M': {
    step: 5,
    label: '6M',
    badgeText: '6M &bull; Semi-Annual (30m)',
    pillText: 'Semi-Annual 30m',
    pillClass: 'bg-pink-950/80 text-pink-300 border-pink-800/60',
    granularity: '30m',
    tsSub: 'Semi-Annual Volatility Cycle & Macro Term Structure (30-min bars)',
    corrSub: '30-Minute Normalized Overlay (Upper) & Instantaneous Overvix Residual (Lower)',
    corrTraceName: 'Overvix Residual',
    corrHoverLabel: 'Overvix Residual',
    liveLabel: 'Latest Residual:',
    xTitle: '6-Month Timeline (US/Eastern)',
    tickformat: '%b %d',
    timeHoverFmt: '%b %d, %H:%M',
    rangebreaks: [{ pattern: 'day of week', bounds: ['sat', 'mon'] }, { pattern: 'hour', bounds: [16.01, 9.5] }]
  },
  'YTD': {
    step: 6,
    label: 'YTD',
    badgeText: 'YTD &bull; Year-to-Date (1d)',
    pillText: 'YTD Daily',
    pillClass: 'bg-teal-950/80 text-teal-300 border-teal-800/60',
    granularity: '1d',
    tsSub: 'Year-to-Date Term Structure & Benchmark Performance (Daily Close)',
    corrSub: 'Daily Close Normalized Overlay (Upper) & Instantaneous Overvix Residual (Lower)',
    corrTraceName: 'Overvix Residual',
    corrHoverLabel: 'Overvix Residual',
    liveLabel: 'Latest Residual:',
    xTitle: 'Year-to-Date Timeline',
    tickformat: '%b %d',
    timeHoverFmt: '%b %d, %Y',
    rangebreaks: [{ pattern: 'day of week', bounds: ['sat', 'mon'] }]
  },
  '1Y': {
    step: 7,
    label: '1Y',
    badgeText: '1Y &bull; 1-Year Macro (1d)',
    pillText: '1-Year Daily',
    pillClass: 'bg-slate-800 text-slate-300 border-slate-700',
    granularity: '1d',
    tsSub: '1-Year Macro Volatility Regime & Historical Seasonality (Daily Close)',
    corrSub: 'Daily Close Normalized Overlay (Upper) & Instantaneous Overvix Residual (Lower)',
    corrTraceName: 'Overvix Residual',
    corrHoverLabel: 'Overvix Residual',
    liveLabel: 'Latest Residual:',
    xTitle: '1-Year Macro Date',
    tickformat: '%b %Y',
    timeHoverFmt: '%b %d, %Y',
    rangebreaks: [{ pattern: 'day of week', bounds: ['sat', 'mon'] }]
  },
  'MAX': {
    step: 8,
    label: 'MAX',
    badgeText: 'MAX &bull; 2-Year Multi-Year (1d)',
    pillText: 'MAX 2-Year',
    pillClass: 'bg-emerald-950/80 text-emerald-300 border-emerald-800/60',
    granularity: '1d',
    tsSub: 'Multi-Year Historical Regime & Volatility Crisis Comparison (Daily Close)',
    corrSub: 'Daily Close Normalized Overlay (Upper) & Instantaneous Overvix Residual (Lower)',
    corrTraceName: 'Overvix Residual',
    corrHoverLabel: 'Overvix Residual',
    liveLabel: 'Latest Residual:',
    xTitle: 'Multi-Year Timeline (2Y)',
    tickformat: '%b %Y',
    timeHoverFmt: '%b %d, %Y',
    rangebreaks: [{ pattern: 'day of week', bounds: ['sat', 'mon'] }]
  }
};

function parseNaiveIsoMs(ts) {
  if (typeof ts !== 'string' || ts.length < 10) return null;
  const y = Number(ts.slice(0, 4));
  const m = Number(ts.slice(5, 7));
  const d = Number(ts.slice(8, 10));
  if (!y || !m || !d || ts[4] !== '-' || ts[7] !== '-') return null;
  let hh = 0, mm = 0, ss = 0;
  if (ts.length >= 16) {
    hh = Number(ts.slice(11, 13)) || 0;
    mm = Number(ts.slice(14, 16)) || 0;
    if (ts.length >= 19) ss = Number(ts.slice(17, 19)) || 0;
  }
  return Date.UTC(y, m - 1, d, hh, mm, ss);
}

function formatNaiveIsoMs(ms) {
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

function buildRangebreaksWithHolidays(times, baseRangebreaks = []) {
  const base = Array.isArray(baseRangebreaks) ? baseRangebreaks : [];
  if (!Array.isArray(times) || times.length < 2) return base;

  const isIntraday = times.some(t => typeof t === 'string' && t.length > 10);
  if (isIntraday) {
    const msList = [];
    for (let i = 0; i < times.length; i++) {
      const ms = parseNaiveIsoMs(times[i]);
      if (ms !== null) msList.push(ms);
    }
    if (msList.length < 2) return base;
    msList.sort((a, b) => a - b);

    const deltas = [];
    for (let i = 1; i < msList.length; i++) {
      const d = msList[i] - msList[i - 1];
      if (d > 0) deltas.push(d);
    }
    if (deltas.length === 0) return base;
    deltas.sort((a, b) => a - b);
    const rawStep = deltas[Math.floor(deltas.length * 0.25)];
    const stepMs = Math.max(60000, Math.min(1800000, rawStep));
    const gapThresh = stepMs * 2.5;
    const padMs = Math.round(stepMs * 0.5);

    const breaks = [];
    for (let i = 1; i < msList.length; i++) {
      const t0 = msList[i - 1];
      const t1 = msList[i];
      if (t1 - t0 > gapThresh && (t1 - padMs) > (t0 + padMs)) {
        breaks.push({ bounds: [formatNaiveIsoMs(t0 + padMs), formatNaiveIsoMs(t1 - padMs)] });
      }
    }
    return breaks;
  }

  // Daily horizons (YTD, 1Y, MAX): weekdays missing from times are disjoint from sat-mon weekend break
  const presentDates = new Set();
  let minIso = null;
  let maxIso = null;
  for (let i = 0; i < times.length; i++) {
    const t = times[i];
    if (typeof t !== 'string' || t.length < 10) continue;
    const iso = t.slice(0, 10);
    if (iso[4] !== '-' || iso[7] !== '-') continue;
    presentDates.add(iso);
    if (minIso === null || iso < minIso) minIso = iso;
    if (maxIso === null || iso > maxIso) maxIso = iso;
  }
  if (presentDates.size < 2 || !minIso || !maxIso || minIso >= maxIso) return base;

  const [y0, m0, d0] = minIso.split('-').map(Number);
  const [y1, m1, d1] = maxIso.split('-').map(Number);
  const cur = new Date(Date.UTC(y0, m0 - 1, d0));
  const endMs = Date.UTC(y1, m1 - 1, d1);
  const missingWeekdays = [];
  let guard = 0;
  cur.setUTCDate(cur.getUTCDate() + 1);
  while (cur.getTime() < endMs && guard < 1500) {
    guard++;
    const dow = cur.getUTCDay();
    if (dow >= 1 && dow <= 5) {
      const iso = cur.toISOString().slice(0, 10);
      if (!presentDates.has(iso)) missingWeekdays.push(iso);
    }
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  if (missingWeekdays.length === 0) return base;
  return [...base, { values: missingWeekdays, dvalue: 86400000 }];
}

function buildGthShadingOverlay(times, targetTf) {
  const shapes = [];
  const annotations = [];
  if (!Array.isArray(times) || times.length === 0) {
    return { shapes, annotations };
  }

  const byDate = {};
  for (let i = 0; i < times.length; i++) {
    const t = times[i];
    if (typeof t !== 'string' || t.length < 16) continue;
    const d = t.slice(0, 10);
    const hhmm = t.slice(11, 16);
    if (!byDate[d]) {
      byDate[d] = { firstPre: null, lastPre: null, firstRth: null, firstCurb: null, lastCurb: null };
    }
    const entry = byDate[d];
    if (hhmm < '09:30') {
      if (!entry.firstPre) entry.firstPre = t;
      entry.lastPre = t;
    } else if (hhmm < '16:00') {
      if (!entry.firstRth) entry.firstRth = t;
    } else {
      if (!entry.firstCurb) entry.firstCurb = t;
      entry.lastCurb = t;
    }
  }

  const datesList = Object.keys(byDate).sort();
  datesList.forEach(d => {
    const e = byDate[d];
    if (e.firstPre) {
      const preEnd = e.firstRth || e.lastPre;
      shapes.push({
        type: 'rect',
        xref: 'x',
        yref: 'paper',
        x0: e.firstPre,
        x1: preEnd,
        y0: 0,
        y1: 1,
        fillcolor: 'rgba(99, 102, 241, 0.08)',
        line: { width: 0 },
        layer: 'below'
      });
      if (e.firstRth) {
        shapes.push({
          type: 'line',
          xref: 'x',
          yref: 'paper',
          x0: e.firstRth,
          x1: e.firstRth,
          y0: 0,
          y1: 1,
          line: { color: 'rgba(148, 163, 184, 0.42)', width: 1, dash: 'dot' }
        });
        if (targetTf === '1D') {
          annotations.push({
            xref: 'x',
            yref: 'paper',
            x: e.firstRth,
            y: 1.01,
            text: 'RTH Open (Cash)',
            showarrow: false,
            xanchor: 'left',
            font: { color: '#94A3B8', size: 9, family: 'monospace' },
            bgcolor: 'rgba(15, 23, 42, 0.8)'
          });
        }
      }
    }
    if (e.firstCurb && e.lastCurb) {
      shapes.push({
        type: 'rect',
        xref: 'x',
        yref: 'paper',
        x0: e.firstCurb,
        x1: e.lastCurb,
        y0: 0,
        y1: 1,
        fillcolor: 'rgba(99, 102, 241, 0.08)',
        line: { width: 0 },
        layer: 'below'
      });
    }
  });

  return { shapes, annotations };
}

// Cached Datasets (SPX & Term Structure)
let cachedBootstrap = null;
let cachedTs = {
  '1D': { times: [], vix: [], vix3m: [], ratio: [] },
  '5D': { times: [], vix: [], vix3m: [], ratio: [] },
  '10D': { times: [], vix: [], vix3m: [], ratio: [] },
  '1M': { times: [], vix: [], vix3m: [], ratio: [] },
  '3M': { times: [], vix: [], vix3m: [], ratio: [] },
  '6M': { times: [], vix: [], vix3m: [], ratio: [] },
  'YTD': { times: [], vix: [], vix3m: [], ratio: [] },
  '1Y': { times: [], vix: [], vix3m: [], ratio: [] },
  'MAX': { times: [], vix: [], vix3m: [], ratio: [] }
};
let cachedTrail = { x: [], y: [], times: [] };
let cachedCorr = {
  '1D': { times: [], spx_pct: [], vix_pt: [], rolling_corr: [] },
  '5D': { times: [], spx_pct: [], vix_pt: [], rolling_corr: [] },
  '10D': { times: [], spx_pct: [], vix_pt: [], rolling_corr: [] },
  '1M': { times: [], spx_pct: [], vix_pt: [], rolling_corr: [] },
  '3M': { times: [], spx_pct: [], vix_pt: [], rolling_corr: [] },
  '6M': { times: [], spx_pct: [], vix_pt: [], rolling_corr: [] },
  'YTD': { times: [], spx_pct: [], vix_pt: [], rolling_corr: [] },
  '1Y': { times: [], spx_pct: [], vix_pt: [], rolling_corr: [] },
  'MAX': { times: [], spx_pct: [], vix_pt: [], rolling_corr: [] },
  metrics: { '1D': -0.75, '5D': -0.75, '10D': -0.75, '1M': -0.75, '3M': -0.75, '6M': -0.75, 'YTD': -0.75, '1Y': -0.75, 'MAX': -0.75 }
};

// Cached Datasets (NDX & Tech Vol Spread)
let cachedTechVol = {
  '1D': { times: [], spread: [], ratio: [], vxn: [], vix: [] },
  '5D': { times: [], spread: [], ratio: [], vxn: [], vix: [] },
  '10D': { times: [], spread: [], ratio: [], vxn: [], vix: [] },
  '1M': { times: [], spread: [], ratio: [], vxn: [], vix: [] },
  '3M': { times: [], spread: [], ratio: [], vxn: [], vix: [] },
  '6M': { times: [], spread: [], ratio: [], vxn: [], vix: [] },
  'YTD': { times: [], spread: [], ratio: [], vxn: [], vix: [] },
  '1Y': { times: [], spread: [], ratio: [], vxn: [], vix: [] },
  'MAX': { times: [], spread: [], ratio: [], vxn: [], vix: [] }
};
let cachedCorrNdx = {
  '1D': { times: [], spx_pct: [], vix_pt: [], rolling_corr: [] },
  '5D': { times: [], spx_pct: [], vix_pt: [], rolling_corr: [] },
  '10D': { times: [], spx_pct: [], vix_pt: [], rolling_corr: [] },
  '1M': { times: [], spx_pct: [], vix_pt: [], rolling_corr: [] },
  '3M': { times: [], spx_pct: [], vix_pt: [], rolling_corr: [] },
  '6M': { times: [], spx_pct: [], vix_pt: [], rolling_corr: [] },
  'YTD': { times: [], spx_pct: [], vix_pt: [], rolling_corr: [] },
  '1Y': { times: [], spx_pct: [], vix_pt: [], rolling_corr: [] },
  'MAX': { times: [], spx_pct: [], vix_pt: [], rolling_corr: [] },
  metrics: { '1D': -0.75, '5D': -0.75, '10D': -0.75, '1M': -0.75, '3M': -0.75, '6M': -0.75, 'YTD': -0.75, '1Y': -0.75, 'MAX': -0.75 }
};
let cachedCorrGth = {
  '1D': { times: [], spx_pct: [], vix_pt: [], rolling_corr: [], is_gth: [] },
  '5D': { times: [], spx_pct: [], vix_pt: [], rolling_corr: [], is_gth: [] },
  '10D': { times: [], spx_pct: [], vix_pt: [], rolling_corr: [], is_gth: [] },
  metrics: { '1D': -0.75, '5D': -0.75, '10D': -0.75 }
};
let cachedTrailGth = { x: [], y: [], times: [], is_gth: [], session_date: null };
let cachedLiveCorrGth = null;
let isGthEnabled = false;
let userGthOverride = null; // null = auto during GTH/overnight, 'on'/'off' once toggled
let cachedGthSessionDate = null;
let cachedGthStatus = null;
let currentCorrTf = '1D';

// Fair VIX Model & Row 3 Monitor State
let currentOvervixChartMode = 'linear'; // 'linear' | 'fair'
let currentFvTf = '1D';
let currentFvDisplayMode = 'levels'; // 'levels' | 'beta'
let currentFvBasis = 'composite'; // 'composite' | 'pdv' | 'quad'
let lastCompositeBlendMode = 'r2_weighted'; // 'r2_weighted' | 'equal'
let showFvComponents = true;
let showFvHarSignal = false;
let showFvOvervixFlow = false;
let showFvExpirations = true;
let isMouseHoveringFvChart = false;
let pendingLiveFvRender = false;
let currentVrpMode = 'auto';
let currentVrpFixedPts = 4.0;
let currentFvBlend = 'r2_weighted';
let lastFairVixData = null;
let userBasisOverrideAt = 0;

// Guyon & Lekeufack (2023) multi-timescale PDV decay factors matching fair_vix_engine.py
const PDV_A_R1F = 1.0 - Math.exp(-1.0 / 3.5);
const PDV_A_R1S = 1.0 - Math.exp(-1.0 / 35.0);
const PDV_A_R2F = 1.0 - Math.exp(-1.0 / 5.0);
const PDV_A_R2S = 1.0 - Math.exp(-1.0 / 45.0);

// Live WebSocket Chart Throttling & Dirty-Checking (prevents 1 Hz SVG rebuild CPU spikes)
const LIVE_HEAVY_CHART_INTERVAL_MS = 3000;
const LIVE_LIGHT_CHART_INTERVAL_MS = 1500;
let pendingVisibleChartSync = false;
let lastOvervixRestyleSig = '';
let lastTsRestyleSig = '';
let lastTsRestyleAt = 0;
let lastCorrLiveSig = '';
let lastCorrLiveAt = 0;
let lastFvLiveSig = '';
let lastFvLiveAt = 0;
let lastFvMiniSig = '';

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && pendingVisibleChartSync) {
    pendingVisibleChartSync = false;
    lastOvervixRestyleSig = '';
    lastTsRestyleAt = 0;
    lastCorrLiveAt = 0;
    lastFvLiveAt = 0;
    if (lastLiveUpdatePayload && currentViewMode === 'live') {
      updateUI(lastLiveUpdatePayload);
    }
  }
});

// Recovery Anchor State for Dynamic Correlation & Divergence Monitor
let corrAnchor = {
  active: true,
  mode: 'daily_reset', // 'daily_reset' (default), 'open', 'custom'
  time: null,          // timestamp string or null
  index: -1,
  isOfficialPriorClose: true,
  targetDate: null,
  spotBase: null,
  volBase: null,
  label: 'Daily Reset (Prior Close)'
};

// Dedicated Voice Alert Subsystem via Web Speech API
const VoiceManager = {
  enabled: (localStorage.getItem('overvix_voice_enabled') === 'true'),
  pageLoadedAt: Date.now(),
  startupGracePeriodMs: 8000, // 8-second silence window on load while bootstrap & initial ticks hydrate
  lastAlertTime: Date.now(),   // Start cooldown timer at page load to prevent instant triggers
  cooldownMs: 60000,
  lastTroughKey: null,
  lastSwingDivKey: null,
  lastPlaybookKey: null,
  isInitialized: false,
  selectedVoiceURI: localStorage.getItem('overvix_voice_uri') || '',

  speak(text, force = false) {
    // Only speak if voice alerts are enabled, or if explicitly forced by direct user action (test button / voice picker)
    if (!this.enabled && !force) {
      return;
    }
    if (!('speechSynthesis' in window)) {
      console.warn("Speech Synthesis API not supported in this browser.");
      return;
    }
    try {
      window.speechSynthesis.cancel(); // Stop any pending speech immediately
      const utter = new SpeechSynthesisUtterance(text);
      utter.rate = 1.05;
      utter.pitch = 1.0;
      utter.volume = 1.0;
      
      const voices = window.speechSynthesis.getVoices();
      if (voices && voices.length > 0) {
        if (this.selectedVoiceURI) {
          const match = voices.find(v => v.voiceURI === this.selectedVoiceURI || v.name === this.selectedVoiceURI);
          if (match) utter.voice = match;
        } else {
          const enVoice = voices.find(v => v.lang && v.lang.startsWith('en') && (
            v.name.includes('Natural') || v.name.includes('Online') || v.name.includes('Google') || 
            v.name.includes('Microsoft') || v.name.includes('David') || v.name.includes('Zira') || 
            v.name.includes('Aria') || v.name.includes('Jenny')
          ));
          if (enVoice) utter.voice = enVoice;
        }
      }
      
      window.speechSynthesis.speak(utter);
    } catch (e) {
      console.warn("VoiceManager speech error:", e);
    }
  },

  checkRedTriangleAlert(lowestLowEvent, assetName, assetPct, volLabel, vixLevel) {
    if (!lowestLowEvent) return;
    
    // Skip if historical session replay
    if (cachedBootstrap && cachedBootstrap.is_historical) return;

    const eventKey = `${lowestLowEvent.time}_${vixLevel.toFixed(2)}`;
    const now = Date.now();

    // During startup or initial hydration window, silently calibrate the baseline without speaking
    if (!this.isInitialized || (now - this.pageLoadedAt < this.startupGracePeriodMs)) {
      this.lastTroughKey = eventKey;
      this.isInitialized = true;
      return;
    }

    if (!this.enabled) return;

    // Only fire if a brand-new or deeper trough event occurs during active live streaming
    if (eventKey !== this.lastTroughKey) {
      if (now - this.lastAlertTime >= this.cooldownMs) {
        this.lastAlertTime = now;
        this.lastTroughKey = eventKey;
        const dir = (assetPct >= 0) ? 'up' : 'down';
        const absPct = Math.abs(assetPct).toFixed(2);
        const phrase = `New ${volLabel} high. ${assetName} ${dir} ${absPct} percent, ${volLabel} at ${vixLevel.toFixed(2)}.`;
        this.speak(phrase);
      }
    }
  },

  checkSwingDivergenceAlert(sdPayload, assetName) {
    if (!sdPayload || !sdPayload.active || sdPayload.phase !== 'CLOSE_WINDOW') return;
    if (cachedBootstrap && cachedBootstrap.is_historical) return;
    const act = sdPayload.active;
    const key = `${sdPayload.session_date || ''}_${act.direction}_${act.anchor_date}`;
    const now = Date.now();
    if (!this.isInitialized || (now - this.pageLoadedAt < this.startupGracePeriodMs)) {
      this.lastSwingDivKey = key;
      return;
    }
    if (!this.enabled || key === this.lastSwingDivKey) return;
    if (now - this.lastAlertTime >= this.cooldownMs) {
      this.lastAlertTime = now;
      this.lastSwingDivKey = key;
      const dirTxt = (act.direction === 'BULLISH_LONG') ? 'Bullish long' : 'Bearish short';
      const volLbl = sdPayload.vol_label || 'VIX';
      this.speak(`${dirTxt} swing divergence holding into close on ${assetName}. ${volLbl} ${act.vol.toFixed(2)} versus ${act.anchor_date}.`);
    }
  },

  checkVolPlaybookAlert(vpPayload) {
    if (currentAssetPair !== 'SPX') return;
    if (!vpPayload || vpPayload.is_historical || (cachedBootstrap && cachedBootstrap.is_historical)) return;
    const top = vpPayload.top_setup;
    if (!top || top.status !== 'ACTIVE' || (top.score || 0) < 70) return;
    const key = `${vpPayload.session_date || ''}_${top.id}_${top.sub_phase || ''}`;
    const now = Date.now();
    if (!this.isInitialized || (now - this.pageLoadedAt < this.startupGracePeriodMs)) {
      this.lastPlaybookKey = key;
      return;
    }
    if (!this.enabled || key === this.lastPlaybookKey) return;
    if (now - this.lastAlertTime >= this.cooldownMs) {
      this.lastAlertTime = now;
      this.lastPlaybookKey = key;
      this.speak(`Vol Playbook alert: ${top.title} active on SPX, score ${top.score}.`);
    }
  }
};

// Legacy sound stub (all previous synth chimes retired in favor of VoiceManager)
function playAlertSound(type = 'overvix') {
  // Retired
}

// Formatters
const fmtNum = (n, dec = 2) => (n !== null && n !== undefined && !isNaN(n)) ? Number(n).toFixed(dec) : '--.--';
const fmtPct = (n) => (n !== null && n !== undefined && !isNaN(n)) ? (n >= 0 ? `+${n.toFixed(2)}%` : `${n.toFixed(2)}%`) : '--.--%';
const fmtPts = (n) => (n !== null && n !== undefined && !isNaN(n)) ? (n >= 0 ? `+${n.toFixed(2)}` : `${n.toFixed(2)}`) : '--.--';
const fmtMaturity = (expStr, dte) => {
  if (!expStr || expStr.length < 8) return (dte !== null && dte !== undefined) ? `~${dte}d` : '';
  const y = expStr.slice(0, 4);
  const m = parseInt(expStr.slice(4, 6), 10) - 1;
  const d = parseInt(expStr.slice(6, 8), 10);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const mName = months[m] || '';
  const dteStr = (dte !== null && dte !== undefined) ? ` (${dte}d)` : '';
  return `${d} ${mName} '${y.slice(2)}${dteStr}`;
};

// Voice Alerts Toggle Handler
const btnSound = document.getElementById('btn-sound');
const soundIcon = document.getElementById('sound-icon');
const soundText = document.getElementById('sound-text');
const cfgVoiceStatus = document.getElementById('cfg-voice-status');

function updateVoiceStatusUI() {
  if (cfgVoiceStatus) {
    if (VoiceManager.enabled) {
      cfgVoiceStatus.textContent = 'ACTIVE';
      cfgVoiceStatus.className = 'text-[10px] px-1.5 py-0.5 rounded font-mono font-bold bg-emerald-950 text-emerald-300 border border-emerald-800 cursor-pointer hover:bg-emerald-900 transition';
      cfgVoiceStatus.title = "Voice alerts ACTIVE (Click to mute)";
    } else {
      cfgVoiceStatus.textContent = 'MUTED';
      cfgVoiceStatus.className = 'text-[10px] px-1.5 py-0.5 rounded font-mono font-bold bg-slate-800 text-slate-400 border border-slate-700 cursor-pointer hover:bg-slate-700 transition';
      cfgVoiceStatus.title = "Voice alerts MUTED (Click to enable)";
    }
  }
}

function applyVoiceUI(speakFeedback = false) {
  if (VoiceManager.enabled) {
    if (soundIcon) soundIcon.textContent = '🗣️';
    if (soundText) soundText.textContent = 'Voice ON';
    if (btnSound) {
      btnSound.classList.remove('opacity-60');
      btnSound.title = "Voice alerts enabled (Click to mute)";
    }
    if (speakFeedback) {
      VoiceManager.speak("Voice alerts active", true);
    }
  } else {
    if (soundIcon) soundIcon.textContent = '🔇';
    if (soundText) soundText.textContent = 'Muted';
    if (btnSound) {
      btnSound.classList.add('opacity-60');
      btnSound.title = "Voice alerts muted (Click to enable)";
    }
    if (speakFeedback && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
  }
  updateVoiceStatusUI();
}

function setVoiceEnabled(state, speakFeedback = false) {
  VoiceManager.enabled = !!state;
  soundEnabled = VoiceManager.enabled;
  try {
    localStorage.setItem('overvix_voice_enabled', VoiceManager.enabled ? 'true' : 'false');
  } catch (e) {
    console.warn("localStorage write error for voice enabled state:", e);
  }
  applyVoiceUI(speakFeedback);
}

if (btnSound) {
  btnSound.addEventListener('click', () => {
    setVoiceEnabled(!VoiceManager.enabled, true);
  });
}

if (cfgVoiceStatus) {
  cfgVoiceStatus.addEventListener('click', () => {
    setVoiceEnabled(!VoiceManager.enabled, true);
  });
}

// Immediately apply saved voice UI state on startup
applyVoiceUI(false);

// Populate Voice Selector Dropdown
function populateVoiceSelector() {
  const select = document.getElementById('select-voice');
  if (!select || !('speechSynthesis' in window)) return;
  const voices = window.speechSynthesis.getVoices();
  if (!voices || voices.length === 0) return;

  const cur = VoiceManager.selectedVoiceURI;
  select.innerHTML = '<option value="">System Default</option>';

  const sorted = [...voices].sort((a, b) => {
    const aEn = a.lang && a.lang.startsWith('en');
    const bEn = b.lang && b.lang.startsWith('en');
    if (aEn && !bEn) return -1;
    if (!aEn && bEn) return 1;
    return a.name.localeCompare(b.name);
  });

  sorted.forEach(v => {
    const opt = document.createElement('option');
    opt.value = v.voiceURI || v.name;
    if (cur && (v.voiceURI === cur || v.name === cur)) {
      opt.selected = true;
    }
    opt.textContent = `${v.name} (${v.lang})${v.default ? ' — Default' : ''}`;
    select.appendChild(opt);
  });
}

if ('speechSynthesis' in window) {
  window.speechSynthesis.onvoiceschanged = populateVoiceSelector;
  populateVoiceSelector();
}

const selectVoice = document.getElementById('select-voice');
if (selectVoice) {
  selectVoice.addEventListener('change', (e) => {
    VoiceManager.selectedVoiceURI = e.target.value;
    localStorage.setItem('overvix_voice_uri', e.target.value);
    VoiceManager.speak("Voice selected.", true);
  });
}

// Test Voice Button in Config Modal
const btnTestVoice = document.getElementById('btn-test-voice');
if (btnTestVoice) {
  btnTestVoice.addEventListener('click', () => {
    const isNdx = (currentAssetPair === 'NDX');
    const asset = isNdx ? "Nasdaq" : "SPX";
    const vol = isNdx ? "VXN" : "VIX";
    VoiceManager.speak(`New ${vol} high. ${asset} down 1.45 percent, ${vol} at 24.69.`, true);
  });
}

// Settings Modal
const btnSettings = document.getElementById('btn-settings');
const modalSettings = document.getElementById('modal-settings');
const modalClose = document.getElementById('modal-close');
const btnCancelSettings = document.getElementById('btn-cancel-settings');
const btnSaveSettings = document.getElementById('btn-save-settings');

btnSettings.addEventListener('click', () => {
  const inputSpx = document.getElementById('input-spx-threshold');
  const inputNdx = document.getElementById('input-ndx-threshold');
  const selOvCalMode = document.getElementById('select-ov-cal-mode');
  const selVrpMode = document.getElementById('select-vrp-mode');
  const inpVrpFixed = document.getElementById('input-vrp-fixed');
  const selFvBlend = document.getElementById('select-fv-blend');
  if (inputSpx) inputSpx.value = currentSpxThreshold;
  if (inputNdx) inputNdx.value = currentNdxThreshold;
  if (selOvCalMode) selOvCalMode.value = currentOvCalMode;
  if (selVrpMode) selVrpMode.value = currentVrpMode;
  if (inpVrpFixed) inpVrpFixed.value = currentVrpFixedPts;
  if (selFvBlend) selFvBlend.value = currentFvBlend;
  const inpSdMinD = document.getElementById('input-sd-min-days');
  const inpSdMaxD = document.getElementById('input-sd-max-days');
  const inpSdMinV = document.getElementById('input-sd-min-vix');
  const inpSdMaxS = document.getElementById('input-sd-max-spot');
  if (inpSdMinD) inpSdMinD.value = currentSdConfig.min_days;
  if (inpSdMaxD) inpSdMaxD.value = currentSdConfig.max_days;
  if (inpSdMinV) inpSdMinV.value = currentSdConfig.min_vix_pts;
  if (inpSdMaxS) inpSdMaxS.value = currentSdConfig.max_spot_dist_pct;
  updateVoiceStatusUI();
  populateVoiceSelector();
  modalSettings.classList.remove('hidden');
});
modalClose.addEventListener('click', () => modalSettings.classList.add('hidden'));
btnCancelSettings.addEventListener('click', () => modalSettings.classList.add('hidden'));

btnSaveSettings.addEventListener('click', async () => {
  const spxThresh = parseFloat(document.getElementById('input-spx-threshold').value) || currentSpxThreshold;
  const ndxThresh = parseFloat(document.getElementById('input-ndx-threshold').value) || currentNdxThreshold;
  const ovCalModeEl = document.getElementById('select-ov-cal-mode');
  const ovCalMode = ovCalModeEl ? ovCalModeEl.value : currentOvCalMode;
  const win = parseInt(document.getElementById('input-window').value, 10);
  const interval = parseFloat(document.getElementById('input-interval').value);
  const vrpModeEl = document.getElementById('select-vrp-mode');
  const vrpFixedEl = document.getElementById('input-vrp-fixed');
  const fvBlendEl = document.getElementById('select-fv-blend');
  const vrpMode = vrpModeEl ? vrpModeEl.value : currentVrpMode;
  const vrpFixed = vrpFixedEl ? parseFloat(vrpFixedEl.value) : currentVrpFixedPts;
  const fvBlend = fvBlendEl ? fvBlendEl.value : currentFvBlend;
  const sdMinD = parseInt((document.getElementById('input-sd-min-days') || {}).value, 10);
  const sdMaxD = parseInt((document.getElementById('input-sd-max-days') || {}).value, 10);
  const sdMinV = parseFloat((document.getElementById('input-sd-min-vix') || {}).value);
  const sdMaxS = parseFloat((document.getElementById('input-sd-max-spot') || {}).value);

  try {
    const res = await fetch('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ 
        spx_threshold: spxThresh,
        ndx_threshold: ndxThresh,
        overvix_cal_mode: ovCalMode,
        window: win, 
        interval: interval,
        vrp_mode: vrpMode,
        vrp_fixed_pts: isNaN(vrpFixed) ? 4.0 : vrpFixed,
        fair_vix_blend: fvBlend,
        swing_div_min_days: isNaN(sdMinD) ? currentSdConfig.min_days : sdMinD,
        swing_div_max_days: isNaN(sdMaxD) ? currentSdConfig.max_days : sdMaxD,
        swing_div_min_vix_pts: isNaN(sdMinV) ? currentSdConfig.min_vix_pts : sdMinV,
        swing_div_max_spot_dist_pct: isNaN(sdMaxS) ? currentSdConfig.max_spot_dist_pct : sdMaxS
      })
    });
    if (res.ok) {
      const cfgResp = await res.json();
      currentSpxThreshold = spxThresh;
      currentNdxThreshold = ndxThresh;
      currentOvCalMode = ovCalMode;
      currentVrpMode = vrpMode;
      currentVrpFixedPts = isNaN(vrpFixed) ? 4.0 : vrpFixed;
      currentFvBlend = fvBlend;
      if (typeof cfgResp.swing_div_min_days === 'number') {
        currentSdConfig = {
          min_days: cfgResp.swing_div_min_days,
          max_days: cfgResp.swing_div_max_days,
          min_vix_pts: cfgResp.swing_div_min_vix_pts,
          max_spot_dist_pct: cfgResp.swing_div_max_spot_dist_pct
        };
      }
      syncFvBasisFromBlend(currentFvBlend);
      updateFvBasisButtonsUI();
      currentThreshold = (currentAssetPair === 'NDX') ? currentNdxThreshold : currentSpxThreshold;
      const dispEl = document.getElementById('disp-thresh-pts');
      if (dispEl) dispEl.textContent = currentThreshold.toFixed(1);
      modalSettings.classList.add('hidden');
      bootstrapData();
    }
  } catch (e) {
    alert("Error updating settings: " + e);
  }
});

// Close modals when clicking backdrop
if (modalSettings) {
  modalSettings.addEventListener('click', (e) => {
    if (e.target === modalSettings) modalSettings.classList.add('hidden');
  });
}

// Global Escape Key listener
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (modalSettings) modalSettings.classList.add('hidden');
  }
});

// Asset Pair Switcher (SPX/VIX vs NDX/VXN) & GTH Toggle
const btnAssetSpx = document.getElementById('btn-asset-spx');
const btnAssetNdx = document.getElementById('btn-asset-ndx');
const btnGthToggle = document.getElementById('btn-gth-toggle');
const gthToggleDot = document.getElementById('gth-toggle-dot');
const gthModePill = document.getElementById('gth-mode-pill');
const gthBasisBadge = document.getElementById('gth-basis-badge');
const gthControlGroup = document.getElementById('gth-control-group');

function isGthChartActive(tf = currentCorrTf) {
  if (currentAssetPair !== 'SPX' || currentViewMode !== 'live' || !isGthEnabled) return false;
  if (!['1D', '5D', '10D'].includes(tf)) return false;
  const ds = cachedCorrGth[tf];
  return Boolean(ds && ds.times && ds.times.length > 0);
}

function getCorrDataset(isNdx, tf = currentCorrTf) {
  if (isNdx) {
    return cachedCorrNdx[tf] || cachedCorrNdx['1D'] || cachedCorrNdx;
  }
  if (isGthChartActive(tf)) {
    return cachedCorrGth[tf];
  }
  return cachedCorr[tf] || cachedCorr['1D'] || cachedCorr;
}

function applyAutoGthDefault(data) {
  if (!data || currentViewMode !== 'live') return;
  if (userGthOverride !== null) {
    isGthEnabled = (userGthOverride === 'on');
    return;
  }
  const st = data.session_status;
  const gthAvail = Boolean(data.gth && data.gth.available);
  const ts = data.timestamp || '';
  // Auto-enable GTH only during morning pre-market GTH (03:15-09:15 ET) before cash open
  if (gthAvail && st === 'GTH_ACTIVE' && ts >= '03:15' && ts < '09:15') {
    isGthEnabled = true;
  } else if (st === 'REGULAR_RTH' || st === 'OVERNIGHT_ES_ONLY' || data.is_rth_active === false) {
    isGthEnabled = false;
  }
}

function updateGthToggleUI(data = lastLiveUpdatePayload || cachedBootstrap) {
  if (!btnGthToggle) return;
  const isSpxLive = (currentAssetPair === 'SPX' && currentViewMode === 'live');
  const gth = data ? data.gth : null;
  const st = data ? data.session_status : null;

  if (gthControlGroup) {
    gthControlGroup.className = isSpxLive
      ? "flex items-center space-x-1.5 bg-slate-900/90 border border-slate-700/80 rounded-lg p-0.5 shadow-inner"
      : "flex items-center space-x-1.5 bg-slate-900/90 border border-slate-800/60 rounded-lg p-0.5 shadow-inner opacity-45 pointer-events-none";
  }

  btnGthToggle.disabled = !isSpxLive;

  if (!isSpxLive) {
    btnGthToggle.className = "px-2.5 py-1 rounded text-xs font-semibold text-slate-500 flex items-center space-x-1.5 cursor-not-allowed";
    btnGthToggle.title = "GTH ES+VIX monitoring applies to live SPX/VIX only";
    if (gthToggleDot) gthToggleDot.className = "w-2 h-2 rounded-full bg-slate-600";
    if (gthModePill) gthModePill.classList.add('hidden');
    if (gthBasisBadge) gthBasisBadge.classList.add('hidden');
    return;
  }

  btnGthToggle.title = "Toggle Global Trading Hours (ES Futures Basis-Adjusted + Spot VIX, 03:15-16:15 ET) on SPX/VIX 1D, 5D & 10D";

  if (isGthEnabled) {
    btnGthToggle.className = "px-2.5 py-1 rounded text-xs font-bold bg-indigo-500 text-white shadow-sm transition flex items-center space-x-1.5";
    if (gthToggleDot) {
      if (st === 'GTH_ACTIVE') {
        gthToggleDot.className = "w-2 h-2 rounded-full bg-emerald-300 animate-pulse";
      } else if (st === 'OVERNIGHT_ES_ONLY') {
        gthToggleDot.className = "w-2 h-2 rounded-full bg-amber-300 animate-pulse";
      } else {
        gthToggleDot.className = "w-2 h-2 rounded-full bg-cyan-200";
      }
    }
    if (gthModePill) {
      gthModePill.classList.remove('hidden');
      if (st === 'GTH_ACTIVE') {
        gthModePill.textContent = "ES+VIX LIVE";
        gthModePill.className = "text-[10px] font-bold px-1.5 py-0.2 rounded bg-emerald-950/90 text-emerald-300 border border-emerald-600/60";
      } else if (st === 'OVERNIGHT_ES_ONLY') {
        gthModePill.textContent = "ES LIVE";
        gthModePill.className = "text-[10px] font-bold px-1.5 py-0.2 rounded bg-amber-950/90 text-amber-300 border border-amber-600/60";
      } else {
        gthModePill.textContent = "ES+VIX";
        gthModePill.className = "text-[10px] font-bold px-1.5 py-0.2 rounded bg-indigo-950 text-indigo-200 border border-indigo-400/50";
      }
    }
  } else {
    btnGthToggle.className = "px-2.5 py-1 rounded text-xs font-semibold text-slate-400 hover:text-white transition flex items-center space-x-1.5";
    if (gthToggleDot) gthToggleDot.className = (st === 'GTH_ACTIVE' || st === 'OVERNIGHT_ES_ONLY')
      ? "w-2 h-2 rounded-full bg-indigo-400 animate-pulse"
      : "w-2 h-2 rounded-full bg-slate-500";
    if (gthModePill) gthModePill.classList.add('hidden');
  }

  if (gthBasisBadge) {
    if (gth && gth.basis !== null && gth.basis !== undefined) {
      const sign = gth.basis >= 0 ? '+' : '';
      const sym = gth.es_symbol || 'ES';
      gthBasisBadge.textContent = `Basis: ${sign}${gth.basis.toFixed(2)}`;
      gthBasisBadge.title = `${sym} Settlement Basis (${gth.basis_source || 'RTH Close'} ${gth.basis_date || ''}): ${sign}${gth.basis.toFixed(2)} — Synthetic SPX = ES - Basis`;
      gthBasisBadge.classList.remove('hidden');
    } else {
      gthBasisBadge.classList.add('hidden');
    }
  }
}

function setupGthToggle() {
  if (!btnGthToggle) return;
  btnGthToggle.addEventListener('click', () => {
    if (currentAssetPair !== 'SPX' || currentViewMode !== 'live') return;
    isGthEnabled = !isGthEnabled;
    userGthOverride = isGthEnabled ? 'on' : 'off';

    if (isGthEnabled && !['1D', '5D', '10D'].includes(currentCorrTf)) {
      switchCorrTf('1D');
    }
    if (corrAnchor.active) {
      if (currentCorrTf === '1D') {
        if (corrAnchor.mode !== 'daily_reset') {
          resetCorrAnchor(false);
        }
      } else {
        syncCorrAnchorForTimeframe(currentCorrTf);
      }
    }

    const activeData = lastLiveUpdatePayload || cachedBootstrap;
    updateGthToggleUI(activeData);
    if (cachedBootstrap) {
      renderOvervixChart(cachedBootstrap);
    }
    renderCorrelationChart(currentCorrMode, currentCorrTf);
    updateCorrMetricDisplay();
    lastFvLiveSig = '';
  renderFairVixMonitorChart(currentFvTf);
    if (activeData) {
      updateUI(activeData);
    }
  });
}

function updateSkewCardVisibilityForAsset(isNdx) {
  const gridEl = document.getElementById('kpi-cards-grid');
  const cardSecVol = document.getElementById('card-sec-vol');
  const cardCor1m = document.getElementById('card-cor1m');
  const cardRr25 = document.getElementById('card-rr25');
  const cardRr4m = document.getElementById('card-rr4m');
  const popRr25 = document.getElementById('popover-rr25');
  const popRr4m = document.getElementById('popover-rr4m');
  const cardTs = document.getElementById('card-term-structure');
  const popTs = document.getElementById('popover-vix-futures');
  const btnTsInfo = document.getElementById('btn-ts-info');
  const cardOv = document.getElementById('card-overvix-residual');
  const popOv = document.getElementById('popover-overvix-shield');
  const btnOvInfo = document.getElementById('btn-ov-info');
  const tagOvConf = document.getElementById('tag-ov-confirm');
  const subOvArt = document.getElementById('lbl-ov-artifact-sub');
  const tagFut = document.getElementById('tag-futures-regime');
  const lblFutSpreads = document.getElementById('lbl-futures-spreads');
  const stripVix1d = document.getElementById('strip-vix1d-pill');
  const stripVix9d = document.getElementById('strip-vix9d-pill');
  const stripFwdVol = document.getElementById('strip-fwd-vol-pill');
  const stripVvix = document.getElementById('strip-vvix-pill');
  const tsModeGroup = document.getElementById('ts-mode-group');
  const btnToggle1d = document.getElementById('btn-toggle-vix1d');
  const btnToggle9d = document.getElementById('btn-toggle-vix9d');
  const btnToggleFwd = document.getElementById('btn-toggle-fwd-vol');
  const btnPlaybook = document.getElementById('btn-vol-playbook');
  const popPlaybook = document.getElementById('popover-vol-playbook');
  const cardOptTs = document.getElementById('card-panel-opt-ts');
  const cardProbDist = document.getElementById('card-panel-prob-dist');
  const cardEqRibbon = document.getElementById('card-panel-eq-ribbon');

  if (isNdx) {
    if (cardSecVol) cardSecVol.classList.remove('hidden');
    if (cardCor1m) cardCor1m.classList.add('hidden');
    if (cardRr25) cardRr25.classList.add('hidden');
    if (cardRr4m) cardRr4m.classList.add('hidden');
    if (popRr25) popRr25.classList.add('hidden');
    if (popRr4m) popRr4m.classList.add('hidden');
    if (popTs) popTs.classList.add('hidden');
    if (btnTsInfo) btnTsInfo.classList.add('hidden');
    if (tagFut) tagFut.classList.add('hidden');
    if (lblFutSpreads) lblFutSpreads.classList.add('hidden');
    if (stripVix1d) stripVix1d.classList.add('hidden');
    if (stripVix9d) stripVix9d.classList.add('hidden');
    if (stripFwdVol) stripFwdVol.classList.add('hidden');
    if (stripVvix) stripVvix.classList.add('hidden');
    if (tsModeGroup) tsModeGroup.classList.add('hidden');
    if (btnToggle1d) btnToggle1d.classList.add('hidden');
    if (btnToggle9d) btnToggle9d.classList.add('hidden');
    if (btnToggleFwd) btnToggleFwd.classList.add('hidden');
    if (btnPlaybook) btnPlaybook.classList.add('hidden');
    if (popPlaybook) popPlaybook.classList.add('hidden');
    if (cardTs) cardTs.classList.remove('cursor-pointer');
    if (popOv) popOv.classList.add('hidden');
    if (btnOvInfo) btnOvInfo.classList.add('hidden');
    if (tagOvConf) tagOvConf.classList.add('hidden');
    if (subOvArt) subOvArt.classList.add('hidden');
    if (cardOv) cardOv.classList.remove('cursor-pointer');
    if (cardOptTs) cardOptTs.classList.add('hidden');
    if (cardProbDist) cardProbDist.classList.add('hidden');
    if (cardEqRibbon) cardEqRibbon.classList.add('hidden');
    if (gridEl) {
      gridEl.classList.remove('kpi-grid-spx', 'xl:grid-cols-8', 'xl:grid-cols-7', 'lg:grid-cols-8', 'lg:grid-cols-7', 'lg:grid-cols-6', 'lg:grid-cols-5', 'md:grid-cols-4', 'grid-cols-2');
      gridEl.classList.add('kpi-grid-ndx');
    }
  } else {
    if (cardSecVol) cardSecVol.classList.add('hidden');
    if (cardCor1m) cardCor1m.classList.remove('hidden');
    if (cardRr25) cardRr25.classList.remove('hidden');
    if (cardRr4m) cardRr4m.classList.remove('hidden');
    if (btnTsInfo) btnTsInfo.classList.remove('hidden');
    if (tagFut) tagFut.classList.remove('hidden');
    if (lblFutSpreads) lblFutSpreads.classList.remove('hidden');
    if (stripVix1d) stripVix1d.classList.remove('hidden');
    if (stripVix9d) stripVix9d.classList.remove('hidden');
    if (stripFwdVol) stripFwdVol.classList.remove('hidden');
    if (stripVvix) stripVvix.classList.remove('hidden');
    if (tsModeGroup) tsModeGroup.classList.remove('hidden');
    if (btnToggle1d) btnToggle1d.classList.toggle('hidden', tsChartMode !== 'ts');
    if (btnToggle9d) btnToggle9d.classList.toggle('hidden', tsChartMode !== 'ts');
    if (btnToggleFwd) btnToggleFwd.classList.toggle('hidden', tsChartMode !== 'ts');
    if (btnPlaybook) btnPlaybook.classList.remove('hidden');
    if (cardTs) cardTs.classList.add('cursor-pointer');
    if (btnOvInfo) btnOvInfo.classList.remove('hidden');
    if (subOvArt) subOvArt.classList.remove('hidden');
    if (cardOv) cardOv.classList.add('cursor-pointer');
    if (cardOptTs) cardOptTs.classList.remove('hidden');
    if (cardProbDist) cardProbDist.classList.remove('hidden');
    if (cardEqRibbon) cardEqRibbon.classList.remove('hidden');
    if (gridEl) {
      gridEl.classList.remove('kpi-grid-ndx', 'lg:grid-cols-5', 'lg:grid-cols-6', 'lg:grid-cols-7', 'lg:grid-cols-8', 'xl:grid-cols-8', 'md:grid-cols-4', 'grid-cols-2');
      gridEl.classList.add('kpi-grid-spx');
    }
  }
}

function setupAssetSwitcher() {
  if (btnAssetSpx) btnAssetSpx.addEventListener('click', () => switchAssetPair('SPX'));
  if (btnAssetNdx) btnAssetNdx.addEventListener('click', () => switchAssetPair('NDX'));
}

function syncTsHeaderUI() {
  const isNdx = (currentAssetPair === 'NDX');
  const tsTitle = document.getElementById('ts-title');
  const tsSub = document.getElementById('ts-sub');
  const tsModeGroup = document.getElementById('ts-mode-group');
  const btnCurve = document.getElementById('btn-ts-mode-curve');
  const btnVvix = document.getElementById('btn-ts-mode-vvix');
  const btnToggle1d = document.getElementById('btn-toggle-vix1d');
  const btnToggle9d = document.getElementById('btn-toggle-vix9d');
  const btnToggleFwd = document.getElementById('btn-toggle-fwd-vol');
  const stripVix1d = document.getElementById('strip-vix1d-pill');
  const stripVix9d = document.getElementById('strip-vix9d-pill');
  const stripFwdVol = document.getElementById('strip-fwd-vol-pill');
  const stripVvix = document.getElementById('strip-vvix-pill');

  if (isNdx) {
    if (tsModeGroup) tsModeGroup.classList.add('hidden');
    if (btnToggle1d) btnToggle1d.classList.add('hidden');
    if (btnToggle9d) btnToggle9d.classList.add('hidden');
    if (btnToggleFwd) btnToggleFwd.classList.add('hidden');
    if (tsTitle) tsTitle.textContent = "Tech Vol Premium (VXN vs VIX Spread & Ratio)";
    if (tsSub) tsSub.textContent = "Tech Vol Spread (VXN - VIX) & Skew Ratio Monitor";
    return;
  }

  if (tsModeGroup) tsModeGroup.classList.remove('hidden');
  if (tsChartMode === 'vvix') {
    if (tsTitle) tsTitle.textContent = "VVIX Vol-of-Vol & VVIX / VIX Ratio";
    if (tsSub) tsSub.textContent = "Cboe VVIX Volatility-of-Volatility Index & VIX Overlay";
    if (btnCurve) btnCurve.className = "px-2 py-0.5 rounded-md text-[10px] font-semibold text-slate-400 hover:text-cyan-300 transition whitespace-nowrap";
    if (btnVvix) btnVvix.className = "px-2 py-0.5 rounded-md text-[10px] font-semibold bg-violet-500 text-white shadow-sm transition whitespace-nowrap";
    if (btnToggle1d) btnToggle1d.classList.add('hidden');
    if (btnToggle9d) btnToggle9d.classList.add('hidden');
    if (btnToggleFwd) btnToggleFwd.classList.add('hidden');
    if (stripVvix) stripVvix.classList.add('ring-1', 'ring-violet-400/80');
  } else {
    if (tsTitle) tsTitle.textContent = "Volatility Term Structure (VIX / VIX3M)";
    if (tsSub) tsSub.textContent = "1D / 9D / 30D / 90D Term Structure & Inversion Monitor";
    if (btnCurve) btnCurve.className = "px-2 py-0.5 rounded-md text-[10px] font-semibold bg-cyan-500 text-black shadow-sm transition whitespace-nowrap";
    if (btnVvix) btnVvix.className = "px-2 py-0.5 rounded-md text-[10px] font-semibold text-slate-400 hover:text-violet-300 transition whitespace-nowrap";
    if (btnToggle1d) {
      btnToggle1d.classList.remove('hidden');
      btnToggle1d.className = showVix1dOnChart
        ? "px-2 py-0.5 rounded-md text-[10px] font-mono font-bold bg-lime-950/80 text-lime-300 border border-lime-700/70 hover:bg-lime-900/70 transition whitespace-nowrap"
        : "px-2 py-0.5 rounded-md text-[10px] font-mono font-semibold bg-slate-900 text-slate-400 border border-slate-700 hover:text-lime-300 transition whitespace-nowrap";
      btnToggle1d.textContent = showVix1dOnChart ? "+ 1D ✓" : "+ 1D";
    }
  if (btnToggle9d) {
      btnToggle9d.classList.remove('hidden');
      btnToggle9d.className = showVix9dOnChart
        ? "px-2 py-0.5 rounded-md text-[10px] font-mono font-bold bg-pink-950/80 text-pink-300 border border-pink-700/70 hover:bg-pink-900/70 transition whitespace-nowrap"
        : "px-2 py-0.5 rounded-md text-[10px] font-mono font-semibold bg-slate-900 text-slate-400 border border-slate-700 hover:text-pink-300 transition whitespace-nowrap";
      btnToggle9d.textContent = showVix9dOnChart ? "+ 9D ✓" : "+ 9D";
    }
    if (btnToggleFwd) {
      btnToggleFwd.classList.remove('hidden');
      btnToggleFwd.className = showFwdVolOnChart
        ? "px-2 py-0.5 rounded-md text-[10px] font-mono font-bold bg-teal-950/80 text-teal-300 border border-teal-700/70 hover:bg-teal-900/70 transition whitespace-nowrap"
        : "px-2 py-0.5 rounded-md text-[10px] font-mono font-semibold bg-slate-900 text-slate-400 border border-slate-700 hover:text-teal-300 transition whitespace-nowrap";
      btnToggleFwd.textContent = showFwdVolOnChart ? "+ Fwd ✓" : "+ Fwd";
    }
    if (stripVvix) stripVvix.classList.remove('ring-1', 'ring-violet-400/80');
  }
  if (stripVix1d) {
    if (showVix1dOnChart && tsChartMode === 'ts') {
      stripVix1d.classList.add('ring-1', 'ring-lime-400/60');
    } else {
      stripVix1d.classList.remove('ring-1', 'ring-lime-400/60');
    }
  }
  if (stripVix9d) {
    if (showVix9dOnChart && tsChartMode === 'ts') {
      stripVix9d.classList.add('ring-1', 'ring-pink-400/60');
    } else {
      stripVix9d.classList.remove('ring-1', 'ring-pink-400/60');
    }
  }
  if (stripFwdVol) {
    if (showFwdVolOnChart && tsChartMode === 'ts') {
      stripFwdVol.classList.add('ring-1', 'ring-teal-400/70');
    } else {
      stripFwdVol.classList.remove('ring-1', 'ring-teal-400/70');
    }
  }
}

function switchAssetPair(pair) {
  if (currentAssetPair === pair) return;
  currentAssetPair = pair;
  updateSkewCardVisibilityForAsset(pair === 'NDX');

  if (pair === 'SPX') {
    currentThreshold = currentSpxThreshold;
    if (btnAssetSpx) btnAssetSpx.className = "px-2.5 py-1 rounded text-xs font-bold bg-cyan-500 text-black shadow-sm transition flex items-center space-x-1.5";
    if (btnAssetNdx) btnAssetNdx.className = "px-2.5 py-1 rounded text-xs font-semibold text-slate-400 hover:text-white transition flex items-center space-x-1.5";

    const spTitle = document.getElementById('spotvol-title');
    if (spTitle) spTitle.textContent = "Spot-Vol Regression & Overvix Zone";
    const spSub = document.getElementById('spotvol-sub');
    if (spSub) spSub.textContent = `SPX % vs VIX Point Move with +${currentSpxThreshold.toFixed(1)} pt Threshold & Intraday Path`;

    syncTsHeaderUI();

    const corrTitle = document.getElementById('corr-title');
    if (corrTitle) corrTitle.textContent = "SPX & VIX Spot-Vol & Overvix Residual Monitor";
    const corrSub = document.getElementById('corr-subtitle');
    if (corrSub) corrSub.textContent = "Minute-by-Minute Normalized Overlay (Upper) & Instantaneous Overvix Residual (Lower)";
  } else {
    currentThreshold = currentNdxThreshold;
    if (btnAssetNdx) btnAssetNdx.className = "px-2.5 py-1 rounded text-xs font-bold bg-purple-500 text-white shadow-sm transition flex items-center space-x-1.5";
    if (btnAssetSpx) btnAssetSpx.className = "px-2.5 py-1 rounded text-xs font-semibold text-slate-400 hover:text-white transition flex items-center space-x-1.5";

    const spTitle = document.getElementById('spotvol-title');
    if (spTitle) spTitle.textContent = "Nasdaq Spot-Vol Regression & Over-VXN Zone";
    const spSub = document.getElementById('spotvol-sub');
    if (spSub) spSub.textContent = `NDX % vs VXN Point Move with +${currentNdxThreshold.toFixed(1)} pt Threshold & Intraday Path`;

    syncTsHeaderUI();

    const corrTitle = document.getElementById('corr-title');
    if (corrTitle) corrTitle.textContent = "NDX & VXN Spot-Vol & Over-VXN Residual Monitor";
    const corrSub = document.getElementById('corr-subtitle');
    if (corrSub) corrSub.textContent = "Minute-by-Minute Normalized Overlay (Upper) & Instantaneous Over-VXN Residual (Lower)";
  }

  const dispEl = document.getElementById('disp-thresh-pts');
  if (dispEl) dispEl.textContent = currentThreshold.toFixed(1);

  if (corrAnchor.active) {
    syncCorrAnchorForTimeframe(currentCorrTf);
  } else {
    updateAnchorUI();
  }
  updateVixHighsUI();

  // Re-render charts and UI immediately from cache (preserving freshest live WS snapshot in live mode)
  const activeData = (currentViewMode === 'historical' && cachedHistoricalData) ? cachedHistoricalData : cachedBootstrap;
  const liveOrActive = (currentViewMode === 'live' && lastLiveUpdatePayload) ? lastLiveUpdatePayload : activeData;
  updateGthToggleUI(liveOrActive);
  if (activeData) {
    renderOvervixChart(activeData);
    renderTermStructureChart(currentTimeframe);
    renderCorrelationChart(currentCorrMode, currentCorrTf);
    updateCorrMetricDisplay();
    lastFvLiveSig = '';
  renderFairVixMonitorChart(currentFvTf);
    updateUI(liveOrActive);
    syncProbDistModule(liveOrActive);
  }
  if (pair === 'SPX') {
    requestAnimationFrame(() => {
      if (optTsData) {
        updateOptTermStructureHUD();
        renderOptTermStructureChart();
      }
      const optEl = document.getElementById('opt-term-structure-chart');
      if (optEl && optEl.data && typeof Plotly !== 'undefined') {
        try { Plotly.Plots.resize(optEl); } catch (e) {}
      }
      if (window.OvervixProbDist && typeof window.OvervixProbDist.resize === 'function') {
        window.OvervixProbDist.resize();
      }
      if (window.OvervixEqRibbon && typeof window.OvervixEqRibbon.resize === 'function') {
        window.OvervixEqRibbon.resize();
      }
    });
  }
}

// Timeframe Selector Buttons
// Timeframe Stepped Slider Elements (Card 2 & Card 3)
const sliderTsTimeframe = document.getElementById('slider-ts-timeframe');
const tsSliderBadge = document.getElementById('ts-slider-badge');
const tsTickLabels = document.getElementById('ts-tick-labels');
const chkSyncTimeframe = document.getElementById('chk-sync-timeframe');
const tsLivePill = document.getElementById('ts-live-pill');

const sliderCorrTimeframe = document.getElementById('slider-corr-timeframe');
const corrSliderBadge = document.getElementById('corr-slider-badge');
const corrTickLabels = document.getElementById('corr-tick-labels');
const chkSyncCorr = document.getElementById('chk-sync-corr');

function isHorizonSynced(key) {
  if (key === 'ts') return Boolean(chkSyncTimeframe && chkSyncTimeframe.checked);
  if (key === 'corr') return Boolean(chkSyncCorr && chkSyncCorr.checked);
  if (key === 'fv') {
    const chkFv = document.getElementById('chk-sync-fv');
    return Boolean(chkFv && chkFv.checked);
  }
  return false;
}

function previewHorizonSync(sourceKey, idx, tf) {
  if (!isHorizonSynced(sourceKey)) return;
  if (sourceKey !== 'ts' && isHorizonSynced('ts')) {
    if (sliderTsTimeframe) sliderTsTimeframe.value = idx;
    updateTsSliderUI(tf);
  }
  if (sourceKey !== 'corr' && isHorizonSynced('corr')) {
    if (sliderCorrTimeframe) sliderCorrTimeframe.value = idx;
    updateCorrSliderUI(tf);
  }
  if (sourceKey !== 'fv' && isHorizonSynced('fv')) {
    const sliderFv = document.getElementById('slider-fv-timeframe');
    if (sliderFv) sliderFv.value = idx;
    updateFvSliderUI(tf);
  }
}

function propagateHorizonSync(sourceKey, tf) {
  if (!isHorizonSynced(sourceKey)) return;
  if (sourceKey !== 'ts' && isHorizonSynced('ts') && currentTimeframe !== tf) {
    switchTimeframe(tf, false, false);
  }
  if (sourceKey !== 'corr' && isHorizonSynced('corr') && currentCorrTf !== tf) {
    switchCorrTf(tf, false, false);
  }
  if (sourceKey !== 'fv' && isHorizonSynced('fv') && currentFvTf !== tf) {
    switchFairVixTf(tf, false);
  }
}

function setupTimeframeSliders() {
  if (sliderTsTimeframe) {
    sliderTsTimeframe.addEventListener('input', (e) => {
      const idx = parseInt(e.target.value, 10);
      const tf = TF_STEPS[idx] || '1D';
      updateTsSliderUI(tf);
      previewHorizonSync('ts', idx, tf);
    });

    sliderTsTimeframe.addEventListener('change', (e) => {
      const idx = parseInt(e.target.value, 10);
      const tf = TF_STEPS[idx] || '1D';
      switchTimeframe(tf, true);
    });
  }

  if (tsTickLabels) {
    tsTickLabels.querySelectorAll('span[data-step]').forEach(span => {
      span.addEventListener('click', () => {
        const step = parseInt(span.getAttribute('data-step'), 10);
        const tf = TF_STEPS[step] || '1D';
        if (sliderTsTimeframe) sliderTsTimeframe.value = step;
        switchTimeframe(tf, true);
      });
    });
  }

  if (sliderCorrTimeframe) {
    sliderCorrTimeframe.addEventListener('input', (e) => {
      const idx = parseInt(e.target.value, 10);
      const tf = TF_STEPS[idx] || '1D';
      updateCorrSliderUI(tf);
      previewHorizonSync('corr', idx, tf);
    });

    sliderCorrTimeframe.addEventListener('change', (e) => {
      const idx = parseInt(e.target.value, 10);
      const tf = TF_STEPS[idx] || '1D';
      switchCorrTf(tf, true);
    });
  }

  if (corrTickLabels) {
    corrTickLabels.querySelectorAll('span[data-step]').forEach(span => {
      span.addEventListener('click', () => {
        const step = parseInt(span.getAttribute('data-step'), 10);
        const tf = TF_STEPS[step] || '1D';
        if (sliderCorrTimeframe) sliderCorrTimeframe.value = step;
        switchCorrTf(tf, true);
      });
    });
  }
}

// Backward-compatible alias
function setupTimeframeButtons() {
  setupTimeframeSliders();
}

function updateTsSliderUI(tf) {
  const conf = TF_CONFIG[tf] || TF_CONFIG['1D'];
  if (tsSliderBadge) {
    tsSliderBadge.innerHTML = conf.badgeText;
  }
  if (tsLivePill) {
    tsLivePill.textContent = conf.pillText;
    tsLivePill.className = `text-[10px] uppercase font-bold tracking-wider px-1.5 py-0.5 rounded border ${conf.pillClass}`;
  }
  const tsSub = document.getElementById('ts-sub');
  if (tsSub && conf.tsSub) {
    tsSub.textContent = conf.tsSub;
  }
  if (tsTickLabels) {
    tsTickLabels.querySelectorAll('span[data-step]').forEach(span => {
      const s = parseInt(span.getAttribute('data-step'), 10);
      if (s === conf.step) {
        span.className = "cursor-pointer font-bold text-cyan-400 transition";
      } else {
        span.className = "cursor-pointer text-slate-400 hover:text-cyan-300 transition";
      }
    });
  }
}

function updateCorrSliderUI(tf) {
  const conf = TF_CONFIG[tf] || TF_CONFIG['1D'];
  if (corrSliderBadge) {
    corrSliderBadge.innerHTML = conf.badgeText;
  }
  if (corrTfPill) {
    corrTfPill.textContent = conf.pillText;
    corrTfPill.className = `text-[10px] uppercase font-bold tracking-wider px-1.5 py-0.5 rounded border ${conf.pillClass}`;
  }
  if (corrSubtitle && conf.corrSub) {
    corrSubtitle.textContent = (currentAssetPair === 'NDX') 
      ? conf.corrSub.replace('Overvix', 'Over-VXN') 
      : conf.corrSub;
  }
  if (corrLiveLabel && conf.liveLabel) {
    corrLiveLabel.textContent = conf.liveLabel;
  }
  if (corrTickLabels) {
    corrTickLabels.querySelectorAll('span[data-step]').forEach(span => {
      const s = parseInt(span.getAttribute('data-step'), 10);
      if (s === conf.step) {
        span.className = "cursor-pointer font-bold text-cyan-400 transition";
      } else {
        span.className = "cursor-pointer text-slate-400 hover:text-cyan-300 transition";
      }
    });
  }
}

function switchTimeframe(tf, triggeredBySlider = false, propagate = true) {
  currentTimeframe = tf;
  const conf = TF_CONFIG[tf] || TF_CONFIG['1D'];
  if (sliderTsTimeframe && sliderTsTimeframe.value != conf.step) {
    sliderTsTimeframe.value = conf.step;
  }
  updateTsSliderUI(tf);
  renderTermStructureChart(tf);

  if (propagate) {
    propagateHorizonSync('ts', tf);
  }
}

// Spot-Vol Click Action Selectors (Card 1)
const btnSpotVolClickAnchor = document.getElementById('btn-spotvol-click-anchor');
const btnSpotVolClickLoad = document.getElementById('btn-spotvol-click-load');

function setupTrailButtons() {
  setupSpotVolClickSwitch();
}

function getHistoricalDotHoverTemplate(assetLabel, volLabel) {
  const hint = (spotVolClickAction === 'load')
    ? '👉 Click to Load 1m Day Archive'
    : '👉 Click to Anchor at Prev Day Close';
  const color = (spotVolClickAction === 'load') ? '#FBBF24' : '#00E5FF';
  const isNdx = (currentAssetPair === 'NDX');
  const residLabel = isNdx ? 'Over-VXN Residual' : 'Overvix Residual';
  return `<b>%{text}</b><br>` +
         `${assetLabel}: <b>%{customdata[2]}</b> (%{x:+.2f}%)<br>` +
         `${volLabel}: <b>%{customdata[3]}</b> (%{y:+.2f} pts)<br>` +
         `${residLabel}: <b>%{customdata[0]}</b>%{customdata[1]}<br>` +
         `<span style="color:${color};font-size:10px">${hint}</span><extra></extra>`;
}

function getFairVixHistoricalDotHoverTemplate(assetLbl, volLbl) {
  const hint = (spotVolClickAction === 'load')
    ? '👉 Click to Load 1m Day Archive'
    : '👉 Click to Anchor at Prev Day Close';
  const color = (spotVolClickAction === 'load') ? '#FBBF24' : '#00E5FF';
  return `<b>%{text}</b><br>` +
         `${assetLbl}: <b>%{x:,.2f}</b> (-%{customdata:.2f}% DD)<br>` +
         `${volLbl}: <b>%{y:.2f}</b><br>` +
         `<span style="color:${color};font-size:10px">${hint}</span><extra></extra>`;
}

function setupSpotVolClickSwitch() {
  if (btnSpotVolClickAnchor) {
    btnSpotVolClickAnchor.addEventListener('click', () => switchSpotVolClickAction('anchor'));
  }
  if (btnSpotVolClickLoad) {
    btnSpotVolClickLoad.addEventListener('click', () => switchSpotVolClickAction('load'));
  }
}

function switchSpotVolClickAction(action) {
  spotVolClickAction = (action === 'load') ? 'load' : 'anchor';
  const activeCls = "px-1.5 py-1 rounded-md text-[10px] font-semibold bg-cyan-500 text-black shadow-sm transition whitespace-nowrap";
  const idleCls = "px-1.5 py-1 rounded-md text-[10px] font-semibold text-slate-400 hover:text-white transition whitespace-nowrap";
  if (btnSpotVolClickAnchor) {
    btnSpotVolClickAnchor.className = (spotVolClickAction === 'anchor') ? activeCls : idleCls;
  }
  if (btnSpotVolClickLoad) {
    btnSpotVolClickLoad.className = (spotVolClickAction === 'load') ? activeCls : idleCls;
  }

  const overvixEl = document.getElementById('overvix-chart');
  if (overvixEl && overvixEl.data && overvixEl.data.length > 0) {
    const isNdx = (currentAssetPair === 'NDX');
    const assetLabel = isNdx ? 'NDX' : 'SPX';
    const volLabel = isNdx ? 'VXN' : 'VIX';
    const tmpl = (currentOvervixChartMode === 'fair')
      ? getFairVixHistoricalDotHoverTemplate(assetLabel, volLabel)
      : getHistoricalDotHoverTemplate(assetLabel, volLabel);
    Plotly.restyle('overvix-chart', { hovertemplate: tmpl }, [0]);
  }
}

function isSessionStarted(data, isGth) {
  if (!data) return false;
  if (data.is_historical) return true;
  if (isGth) {
    if (data.overvix && data.overvix.intraday_trail_gth && data.overvix.intraday_trail_gth.x && data.overvix.intraday_trail_gth.x.length > 0) return true;
    if (typeof data.gth_session_started === 'boolean') return data.gth_session_started;
    if (data.gth && typeof data.gth.session_started === 'boolean') return data.gth.session_started;
    if (data.session_status === 'GTH_ACTIVE') return true;
    if (data.is_rth_active === true || data.session_status === 'REGULAR_RTH') return true;
    if (data.gth && data.gth.is_gth_active === true) return true;
    const ts = data.timestamp || '';
    return (ts >= '03:15');
  } else {
    if (data.overvix && data.overvix.intraday_trail && data.overvix.intraday_trail.x && data.overvix.intraday_trail.x.length > 0) return true;
    if (typeof data.rth_session_started === 'boolean') return data.rth_session_started;
    if (data.is_rth_active === true || data.session_status === 'REGULAR_RTH') return true;
    const ts = data.timestamp || '';
    return (ts >= '09:30');
  }
}


// Correlation Timeframe & Display Controls
const btnCorrInvert = document.getElementById('btn-corr-invert');
const corrInvertGroup = document.getElementById('corr-invert-group');
const corrInvertIcon = document.getElementById('corr-invert-icon');
const corrTfPill = document.getElementById('corr-tf-pill');
const corrSubtitle = document.getElementById('corr-subtitle');
const corrLiveLabel = document.getElementById('corr-live-label');

function setupCorrButtons() {
  if (btnCorrInvert) btnCorrInvert.addEventListener('click', () => toggleCorrVolInvert());
  setupAnchorButtons();
}

function setupAnchorButtons() {
  const btnAnchor = document.getElementById('btn-anchor-mode');
  const btnDailyReset = document.getElementById('btn-anchor-daily-reset');

  if (btnAnchor) {
    btnAnchor.addEventListener('click', () => {
      if (corrAnchor.active && corrAnchor.mode !== 'daily_reset') {
        setCorrAnchor('open');
      }
    });
  }
  if (btnDailyReset) {
    btnDailyReset.addEventListener('click', () => {
      if (corrAnchor.active && corrAnchor.mode === 'daily_reset') {
        setCorrAnchor('open');
      } else {
        setCorrAnchor('daily_reset');
      }
    });
  }

  setupCorrHoverTracking();
  updateAnchorUI();
}

let isMouseHoveringCorrChart = false;
let pendingLiveCorrRender = false;

function setupCorrHoverTracking() {
  const chartEl = document.getElementById('correlation-chart');
  if (!chartEl || chartEl._hasHoverTracking) return;
  chartEl._hasHoverTracking = true;

  chartEl.addEventListener('mouseenter', () => {
    isMouseHoveringCorrChart = true;
  });

  chartEl.addEventListener('mouseleave', () => {
    isMouseHoveringCorrChart = false;
    if (pendingLiveCorrRender) {
      pendingLiveCorrRender = false;
      renderCorrelationChart(currentCorrMode, currentCorrTf);
    }
  });

  chartEl.addEventListener('mousemove', () => {
    isMouseHoveringCorrChart = true;
  });
}

function attachDualPaneCrosshair(chartId, verticalColor = 'rgba(148, 163, 184, 0.35)') {
  const chartEl = document.getElementById(chartId);
  if (!chartEl) return;

  if (!chartEl._crosshairV || !chartEl._crosshairV.isConnected) {
    const vLine = document.createElement('div');
    vLine.className = 'chart-crosshair-v';
    chartEl.appendChild(vLine);
    chartEl._crosshairV = vLine;
  }
  if (!chartEl._crosshairH || !chartEl._crosshairH.isConnected) {
    const hLine = document.createElement('div');
    hLine.className = 'chart-crosshair-h';
    chartEl.appendChild(hLine);
    chartEl._crosshairH = hLine;
  }

  chartEl._crosshairV.style.borderLeftColor = verticalColor;

  if (chartEl._hasDualCrosshair) return;
  chartEl._hasDualCrosshair = true;

  const hideCrosshair = () => {
    if (chartEl._crosshairV) chartEl._crosshairV.style.display = 'none';
    if (chartEl._crosshairH) chartEl._crosshairH.style.display = 'none';
  };

  chartEl.addEventListener('mousemove', (e) => {
    const fl = chartEl._fullLayout;
    if (!fl || !fl.xaxis || !fl.yaxis) {
      hideCrosshair();
      return;
    }

    const rect = chartEl.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;

    const xLeft = fl.xaxis._offset;
    const xWidth = fl.xaxis._length;
    const xRight = xLeft + xWidth;

    const y1Top = fl.yaxis._offset;
    const y1Bot = y1Top + fl.yaxis._length;

    const lowerAxis = (fl.yaxis3 && !fl.yaxis3.overlaying && typeof fl.yaxis3._offset === 'number' && typeof fl.yaxis3._length === 'number')
      ? fl.yaxis3
      : ((fl.yaxis2 && !fl.yaxis2.overlaying && typeof fl.yaxis2._offset === 'number' && typeof fl.yaxis2._length === 'number')
          ? fl.yaxis2
          : null);
    let y3Top = null;
    let y3Bot = null;
    if (lowerAxis) {
      y3Top = lowerAxis._offset;
      y3Bot = y3Top + lowerAxis._length;
    }

    const fullTop = (y3Top !== null) ? Math.min(y1Top, y3Top) : y1Top;
    const fullBot = (y3Bot !== null) ? Math.max(y1Bot, y3Bot) : y1Bot;

    if (mx >= xLeft && mx <= xRight && my >= fullTop && my <= fullBot) {
      const vLine = chartEl._crosshairV;
      vLine.style.left = `${Math.round(mx)}px`;
      vLine.style.top = `${Math.round(fullTop)}px`;
      vLine.style.height = `${Math.round(fullBot - fullTop)}px`;
      vLine.style.display = 'block';

      const inUpper = (my >= y1Top && my <= y1Bot);
      const inLower = (y3Top !== null && my >= y3Top && my <= y3Bot);
      const hLine = chartEl._crosshairH;
      if (inUpper || inLower) {
        hLine.style.left = `${Math.round(xLeft)}px`;
        hLine.style.width = `${Math.round(xWidth)}px`;
        hLine.style.top = `${Math.round(my)}px`;
        hLine.style.display = 'block';
      } else {
        hLine.style.display = 'none';
      }
    } else {
      hideCrosshair();
    }
  });

  chartEl.addEventListener('mouseleave', hideCrosshair);
}

function toggleCorrVolInvert() {
  isVolInverted = !isVolInverted;
  if (btnCorrInvert) {
    if (isVolInverted) {
      btnCorrInvert.className = "px-2.5 py-1.5 rounded-md text-xs font-semibold bg-amber-500 text-black shadow-sm transition flex items-center space-x-1 whitespace-nowrap";
      if (corrInvertIcon) corrInvertIcon.textContent = "▼";
    } else {
      btnCorrInvert.className = "px-2.5 py-1.5 rounded-md text-xs font-semibold text-slate-400 hover:text-white transition flex items-center space-x-1 whitespace-nowrap";
      if (corrInvertIcon) corrInvertIcon.textContent = "▲";
    }
  }
  renderCorrelationChart(currentCorrMode, currentCorrTf);
}

function updateVixHighsUI(tf = currentCorrTf) {
  // VIX Highs markers stay always ON for 1D-1M; UI button removed.
}

function switchCorrMode(mode = 'dual') {
  currentCorrMode = 'dual';
  renderCorrelationChart('dual', currentCorrTf);
}

function switchCorrTf(tf, triggeredBySlider = false, propagate = true) {
  currentCorrTf = tf;
  const conf = TF_CONFIG[tf] || TF_CONFIG['1D'];
  if (sliderCorrTimeframe && sliderCorrTimeframe.value != conf.step) {
    sliderCorrTimeframe.value = conf.step;
  }
  updateCorrSliderUI(tf);

  if (tf === '1D') {
    if (corrAnchor.mode !== 'daily_reset') {
      resetCorrAnchor(false);
    }
  } else {
    syncCorrAnchorForTimeframe(tf);
  }
  updateCorrMetricDisplay();
  updateVixHighsUI(tf);
  renderCorrelationChart(currentCorrMode, tf);

  if (propagate) {
    propagateHorizonSync('corr', tf);
  }
}

function getActiveBetaAndIntercept(isNdx) {
  let rawSlope = -1.9796;
  let rawIntercept = 0.0622;
  if (cachedBootstrap) {
    if (isNdx && cachedBootstrap.ndx && cachedBootstrap.ndx.model) {
      if (typeof cachedBootstrap.ndx.model.slope === 'number') rawSlope = cachedBootstrap.ndx.model.slope;
      if (typeof cachedBootstrap.ndx.model.intercept === 'number') rawIntercept = cachedBootstrap.ndx.model.intercept;
    } else if (!isNdx && isGthChartActive() && cachedBootstrap.session_status === 'GTH_ACTIVE' && cachedBootstrap.overvix && cachedBootstrap.overvix.gth_model) {
      const gm = cachedBootstrap.overvix.gth_model;
      if (typeof gm.slope === 'number') rawSlope = gm.slope;
      if (typeof gm.intercept === 'number') rawIntercept = gm.intercept;
    } else if (cachedBootstrap.model) {
      if (typeof cachedBootstrap.model.slope === 'number') rawSlope = cachedBootstrap.model.slope;
      if (typeof cachedBootstrap.model.intercept === 'number') rawIntercept = cachedBootstrap.model.intercept;
    }
  } else if (isNdx) {
    rawSlope = -1.3712;
    rawIntercept = 0.0;
  }
  const beta = Math.abs(rawSlope) > 0.05 ? Math.abs(rawSlope) : 1.98;
  return { beta, rawSlope, rawIntercept };
}

function updateCorrMetricDisplay() {
  const isNdx = (currentAssetPair === 'NDX');
  const targetTf = currentCorrTf;
  const c = getCorrDataset(isNdx, targetTf);
  if (!c) return;
  const anchoredSeries = computeAnchoredSeries(c, isNdx, targetTf);
  const times = anchoredSeries.times || [];
  const thresh = isNdx ? currentNdxThreshold : currentThreshold;
  const el = document.getElementById('corr-live-val');
  const lbl = document.getElementById('corr-live-label');
  const corrPill = document.getElementById('corr-status-pill');

  if (lbl) lbl.textContent = "Latest Residual:";

  if (times && times.length > 0) {
    const lastIdx = times.length - 1;
    let resid;
    if (anchoredSeries.isLongDailyReset && Array.isArray(anchoredSeries.dailyResids) && typeof anchoredSeries.dailyResids[lastIdx] === 'number') {
      resid = anchoredSeries.dailyResids[lastIdx];
    } else {
      const sPct = anchoredSeries.spotPct[lastIdx] || 0;
      const vPt = anchoredSeries.volPt[lastIdx] || 0;
      const { beta, rawIntercept } = getActiveBetaAndIntercept(isNdx);
      const isSessionBaseline = (corrAnchor.mode === 'prior_close' || corrAnchor.mode === 'daily_reset' || (!anchoredSeries.isAnchored && targetTf === '1D'));
      const alpha = isSessionBaseline ? rawIntercept : 0;
      resid = vPt - alpha + beta * sPct;
    }
    const residSign = resid >= 0 ? '+' : '';
    const residStr = `${residSign}${resid.toFixed(2)} pts`;

    if (el) {
      el.textContent = residStr;
      if (resid >= thresh) {
        el.className = "text-rose-400 font-bold";
      } else if (resid <= -thresh) {
        el.className = "text-cyan-400 font-bold";
      } else {
        el.className = "text-emerald-400 font-bold";
      }
    }

    if (corrPill) {
      if (resid >= thresh) {
        corrPill.textContent = `🚨 ${isNdx ? 'Over-VXN' : 'Overvix'} Alert (+${resid.toFixed(2)} pts)`;
        corrPill.className = "text-[10px] uppercase font-bold tracking-wider px-2 py-0.5 rounded bg-red-950 text-red-300 border border-red-800 animate-pulse";
        corrPill.title = `Residual exceeds +${thresh.toFixed(1)} pts alert threshold: Volatility elevated relative to spot moves`;
      } else if (resid <= -thresh) {
        corrPill.textContent = `📉 Vol Crush (${resid.toFixed(2)} pts)`;
        corrPill.className = "text-[10px] uppercase font-bold tracking-wider px-2 py-0.5 rounded bg-cyan-950 text-cyan-300 border border-cyan-800";
        corrPill.title = `Residual below -${thresh.toFixed(1)} pts floor: Volatility crushed relative to spot moves`;
      } else {
        corrPill.textContent = `Normal Residual (${residSign}${resid.toFixed(2)} pts)`;
        corrPill.className = "text-[10px] uppercase font-bold tracking-wider px-2 py-0.5 rounded bg-emerald-950 text-emerald-400 border border-emerald-800";
        corrPill.title = `Residual within ±${thresh.toFixed(1)} pts equilibrium band`;
      }
    }
  }
}

// ==============================================================================
// PLOTLY CHART INITIALIZATION & RENDERING
// ==============================================================================

/** Build the dotted vertical hairline and amber badge for overnight ES-only tracking on Chart 1. */
function buildOvernightEsOverlay(gthObj) {
  if (!gthObj || !gthObj.current_point || typeof gthObj.current_point.x !== 'number') {
    return { shapes: [], annotations: [] };
  }
  const esX = gthObj.current_point.x;
  const opensAt = gthObj.vix_opens_at || '03:15 ET';
  return {
    shapes: [{
      type: 'line',
      xref: 'x',
      yref: 'paper',
      x0: esX,
      x1: esX,
      y0: 0,
      y1: 1,
      line: { color: 'rgba(245, 158, 11, 0.55)', width: 1.5, dash: 'dot' }
    }],
    annotations: [{
      xref: 'x',
      yref: 'paper',
      x: esX,
      y: 0.98,
      text: `Overnight ES: ${esX >= 0 ? '+' : ''}${esX.toFixed(2)}% (VIX @ ${opensAt})`,
      showarrow: false,
      font: { color: '#FBBF24', size: 10, family: 'monospace' },
      bgcolor: 'rgba(15, 23, 42, 0.9)',
      bordercolor: 'rgba(245, 158, 11, 0.5)',
      borderwidth: 1,
      borderpad: 3
    }]
  };
}

function renderOvervixChart(bootstrap) {
  if (currentOvervixChartMode === 'fair') {
    return renderFairVixScatterChart(bootstrap);
  }
  const isNdx = (currentAssetPair === 'NDX');
  const gthMode = (!isNdx && !bootstrap.is_historical && isGthEnabled);
  const hasSessionStarted = isSessionStarted(bootstrap, gthMode);
  const gthObj = (gthMode && bootstrap.gth) ? bootstrap.gth : null;
  const gthModel = (gthMode && bootstrap.session_status === 'GTH_ACTIVE' && bootstrap.overvix && bootstrap.overvix.gth_model)
    ? bootstrap.overvix.gth_model
    : null;
  const targetData = (isNdx && bootstrap.ndx && bootstrap.ndx.overvix) ? bootstrap.ndx : bootstrap;
  const assetLabel = isNdx ? 'NDX' : 'SPX';
  const volLabel = isNdx ? 'VXN' : 'VIX';

  const xHist = gthModel
    ? (gthModel.x_history || [])
    : ((targetData.overvix && targetData.overvix.x_history) ? targetData.overvix.x_history : []);
  const yHist = gthModel
    ? (gthModel.y_history || [])
    : ((targetData.overvix && targetData.overvix.y_history) ? targetData.overvix.y_history : []);
  const dates = gthModel
    ? (gthModel.dates || [])
    : ((targetData.overvix && targetData.overvix.dates) ? targetData.overvix.dates : []);
  const spotHist = gthModel
    ? (gthModel.spot_history || [])
    : ((targetData.overvix && targetData.overvix.spot_history) ? targetData.overvix.spot_history : []);
  const volHist = gthModel
    ? (gthModel.vol_history || [])
    : ((targetData.overvix && targetData.overvix.vol_history) ? targetData.overvix.vol_history : []);
  const slope = gthModel ? (gthModel.slope || 0) : ((targetData.model && targetData.model.slope) || 0);
  const intercept = gthModel ? (gthModel.intercept || 0) : ((targetData.model && targetData.model.intercept) || 0);
  const assetDefaultThresh = isNdx ? currentNdxThreshold : currentSpxThreshold;
  const threshold = (targetData.model && targetData.model.threshold_pts) || assetDefaultThresh;

  // Intraday Trail Data (prefer GTH+RTH trail when SPX GTH mode is active and populated)
  const gthTrail = (gthMode && bootstrap.overvix && bootstrap.overvix.intraday_trail_gth) ? bootstrap.overvix.intraday_trail_gth : null;
  const rthTrail = (targetData.overvix && targetData.overvix.intraday_trail) ? targetData.overvix.intraday_trail : { x: [], y: [], times: [] };
  const trail = (gthTrail && gthTrail.x && gthTrail.x.length > 0) ? gthTrail : rthTrail;
  cachedTrail = trail;

  // Compute Trendline & Overvix Band
  const allX = xHist.concat(trail.x || []);
  const minX = Math.min(-3.5, ...allX) - 0.4;
  const maxX = Math.max(3.5, ...allX) + 0.4;
  const xGrid = [minX, maxX];
  const yTrend = xGrid.map(x => intercept + slope * x);
  const yThreshold = yTrend.map(y => y + threshold);
  const yBandTop = yThreshold.map(y => y + 2.5);

  let currX = 0;
  let currY = 0;
  let currSpot = null;
  let currVol = null;
  const isGthLiveActive = Boolean(gthMode && bootstrap.session_status === 'GTH_ACTIVE' && gthObj && gthObj.current_point && gthObj.current_point.y !== null);
  const isOvernightEs = Boolean(gthMode && bootstrap.session_status === 'OVERNIGHT_ES_ONLY' && gthObj && gthObj.current_point);

  if (bootstrap.is_historical && trail.x && trail.x.length > 0) {
    currX = trail.x[trail.x.length - 1];
    currY = trail.y[trail.y.length - 1];
    currSpot = isNdx
      ? (targetData.market ? targetData.market.current : (trail.spot_raw ? trail.spot_raw[trail.spot_raw.length - 1] : null))
      : (targetData.market && targetData.market.spx ? targetData.market.spx.current : (trail.spot_raw ? trail.spot_raw[trail.spot_raw.length - 1] : null));
    currVol = isNdx
      ? (targetData.market && targetData.market.vxn ? targetData.market.vxn.current : (trail.vol_raw ? trail.vol_raw[trail.vol_raw.length - 1] : null))
      : (targetData.market && targetData.market.vix ? targetData.market.vix.current : (trail.vol_raw ? trail.vol_raw[trail.vol_raw.length - 1] : null));
  } else if (isGthLiveActive) {
    currX = gthObj.current_point.x;
    currY = gthObj.current_point.y;
    currSpot = gthObj.synthetic_spx;
    currVol = gthObj.vix;
  } else if ((isOvernightEs || gthMode) && trail.x && trail.x.length > 0) {
    // Overnight ES-Only or GTH closed: pin Overvix beacon to last complete session tip (never plot frozen VIX vs ES move)
    currX = trail.x[trail.x.length - 1];
    currY = trail.y[trail.y.length - 1];
    currSpot = (trail.spot_raw && trail.spot_raw.length > 0) ? trail.spot_raw[trail.spot_raw.length - 1] : (targetData.market && targetData.market.spx ? targetData.market.spx.current : null);
    currVol = (trail.vol_raw && trail.vol_raw.length > 0) ? trail.vol_raw[trail.vol_raw.length - 1] : (targetData.market && targetData.market.vix ? targetData.market.vix.current : null);
  } else if (targetData.current_point && targetData.current_point.x !== undefined && targetData.current_point.y !== undefined && targetData.current_point.y !== null) {
    currX = targetData.current_point.x;
    currY = targetData.current_point.y;
    currSpot = isNdx
      ? (targetData.market ? targetData.market.current : null)
      : (targetData.market && targetData.market.spx ? targetData.market.spx.current : null);
    currVol = isNdx
      ? (targetData.market && targetData.market.vxn ? targetData.market.vxn.current : null)
      : (targetData.market && targetData.market.vix ? targetData.market.vix.current : null);
  } else if (targetData.market && targetData.market.pct_change !== undefined) {
    currX = targetData.market.pct_change;
    currY = (targetData.market.vxn && targetData.market.vxn.pt_change !== undefined)
      ? targetData.market.vxn.pt_change
      : (targetData.market.vix ? targetData.market.vix.pt_change : 0);
    currSpot = isNdx ? targetData.market.current : (targetData.market.spx ? targetData.market.spx.current : targetData.market.current);
    currVol = isNdx ? (targetData.market.vxn ? targetData.market.vxn.current : null) : (targetData.market.vix ? targetData.market.vix.current : null);
  } else if (trail.x && trail.x.length > 0 && trail.y && trail.y.length > 0) {
    currX = trail.x[trail.x.length - 1];
    currY = trail.y[trail.y.length - 1];
    currSpot = (trail.spot_raw && trail.spot_raw.length > 0) ? trail.spot_raw[trail.spot_raw.length - 1] : null;
    currVol = (trail.vol_raw && trail.vol_raw.length > 0) ? trail.vol_raw[trail.vol_raw.length - 1] : null;
  }

  const currSpotStr = (typeof currSpot === 'number' && !isNaN(currSpot))
    ? currSpot.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : (currSpot || '-');
  const currVolStr = (typeof currVol === 'number' && !isNaN(currVol))
    ? currVol.toFixed(2)
    : (currVol || '-');

  // Update subtitle & card target dynamically
  const spSub = document.getElementById('spotvol-sub');
  if (spSub) {
    spSub.textContent = gthMode
      ? `SPX (ES Adj) % vs VIX Point Move with +${threshold.toFixed(1)} pt Threshold & GTH+RTH Path`
      : `${assetLabel} % vs ${volLabel} Point Move with +${threshold.toFixed(1)} pt Threshold & Intraday Path`;
  }
  const dispEl = document.getElementById('disp-thresh-pts');
  if (dispEl) dispEl.textContent = threshold.toFixed(1);
  const isOvervixed = isGthLiveActive
    ? (gthObj.overvix ? gthObj.overvix.is_overvixed : false)
    : (targetData.overvix ? targetData.overvix.is_overvixed : false);

  const trailSessionDate = (gthMode && trail.session_date) ? trail.session_date : bootstrap.session_date;
  const showLiveBeacon = (bootstrap.is_rth_active === true) || isGthLiveActive;
  const beaconName = isGthLiveActive
    ? "Live GTH Point"
    : ((bootstrap.is_historical || !showLiveBeacon) ? "Session Close Point" : "Live Point");

  const residLabel = isNdx ? 'Over-VXN Residual' : 'Overvix Residual';

  // Calculate Overvix residuals for historical 60D points
  const histCustomdata = xHist.map((x, i) => {
    const y = yHist[i];
    if (x === null || y === null || x === undefined || y === undefined) return ['', '', '-', '-'];
    const exp = intercept + slope * x;
    const r = y - exp;
    const rSign = (r >= 0) ? '+' : '';
    const rStr = `${rSign}${r.toFixed(2)} pts`;
    const isAlert = (r >= threshold);
    const isCrush = (r <= -threshold);
    const alertTag = isAlert
      ? "  <span style='color:#FF5370;font-weight:bold'>🚨 ALERT</span>"
      : (isCrush ? "  <span style='color:#06B6D4;font-weight:bold'>📉 CRUSH</span>" : "");

    let spotNum = (spotHist && spotHist[i] !== undefined) ? spotHist[i] : null;
    let volNum = (volHist && volHist[i] !== undefined) ? volHist[i] : null;

    if ((spotNum === null || volNum === null) && dates && dates[i]) {
      const dt = dates[i];
      const c1y = getCorrDataset(isNdx, '1Y') || getCorrDataset(isNdx, 'MAX');
      if (c1y && c1y.dates && c1y.spot_raw && c1y.vol_raw) {
        const idx = c1y.dates.indexOf(dt);
        if (idx !== -1) {
          if (spotNum === null && c1y.spot_raw[idx] !== undefined) spotNum = c1y.spot_raw[idx];
          if (volNum === null && c1y.vol_raw[idx] !== undefined) volNum = c1y.vol_raw[idx];
        }
      }
    }

    const spotStr = (typeof spotNum === 'number' && !isNaN(spotNum))
      ? spotNum.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
      : (spotNum || '-');
    const volStr = (typeof volNum === 'number' && !isNaN(volNum))
      ? volNum.toFixed(2)
      : (volNum || '-');

    return [rStr, alertTag, spotStr, volStr];
  });

  // Calculate Overvix residuals for intraday trail path points
  const trailCustomdata = (trail.x || []).map((x, i) => {
    const y = (trail.y && trail.y[i] !== undefined) ? trail.y[i] : null;
    if (x === null || y === null || x === undefined || y === undefined) return ['', '', '-', '-'];
    const exp = intercept + slope * x;
    const r = y - exp;
    const rSign = (r >= 0) ? '+' : '';
    const rStr = `${rSign}${r.toFixed(2)} pts`;
    const isAlert = (r >= threshold);
    const isCrush = (r <= -threshold);
    const alertTag = isAlert
      ? "  <span style='color:#FF5370;font-weight:bold'>🚨 ALERT</span>"
      : (isCrush ? "  <span style='color:#06B6D4;font-weight:bold'>📉 CRUSH</span>" : "");

    let rawSpot = (trail.spot_raw && trail.spot_raw[i] !== undefined) ? trail.spot_raw[i] : null;
    let rawVol = (trail.vol_raw && trail.vol_raw[i] !== undefined) ? trail.vol_raw[i] : null;
    if ((rawSpot === null || rawVol === null) && i === (trail.x || []).length - 1) {
      if (rawSpot === null) rawSpot = currSpot;
      if (rawVol === null) rawVol = currVol;
    }
    const spotStr = (typeof rawSpot === 'number' && !isNaN(rawSpot))
      ? rawSpot.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
      : (rawSpot || '-');
    const volStr = (typeof rawVol === 'number' && !isNaN(rawVol))
      ? rawVol.toFixed(2)
      : (rawVol || '-');

    return [rStr, alertTag, spotStr, volStr];
  });
  if (trail) {
    trail.customdata = trailCustomdata;
  }

  // Calculate Overvix residual for session end / live beacon point
  const beaconExp = (currX !== null && currY !== null) ? (intercept + slope * currX) : null;
  const beaconResid = (beaconExp !== null) ? (currY - beaconExp) : null;
  const beaconResidStr = (beaconResid !== null) ? `${beaconResid >= 0 ? '+' : ''}${beaconResid.toFixed(2)} pts` : 'N/A';
  const beaconTag = (beaconResid !== null && beaconResid >= threshold)
    ? "  <span style='color:#FF5370;font-weight:bold'>🚨 ALERT</span>"
    : (beaconResid !== null && beaconResid <= -threshold ? "  <span style='color:#06B6D4;font-weight:bold'>📉 CRUSH</span>" : "");

  const beaconHover = isGthLiveActive
    ? `<b>Live GTH Point (${gthObj.es_symbol || 'ES'} Adj + VIX)</b><br>` +
      `SPX (ES Adj): <b>%{customdata[2]}</b> (%{x:+.2f}%)<br>` +
      `VIX: <b>%{customdata[3]}</b> (%{y:+.2f} pts)<br>` +
      `${residLabel}: <b>%{customdata[0]}</b>%{customdata[1]}<br>` +
      `<span style="color:#00E5FF;font-size:10px">👉 Click to Anchor Latest</span><extra></extra>`
    : ((bootstrap.is_historical || !showLiveBeacon)
      ? `<b>Session Close (${trailSessionDate || 'Prior'})</b><br>` +
        `${assetLabel}: <b>%{customdata[2]}</b> (%{x:+.2f}%)<br>` +
        `${volLabel}: <b>%{customdata[3]}</b> (%{y:+.2f} pts)<br>` +
        `${residLabel}: <b>%{customdata[0]}</b>%{customdata[1]}<br>` +
        `<span style="color:#00E5FF;font-size:10px">👉 Click to Anchor Official Close</span><extra></extra>`
      : `<b>Live Current Point</b><br>` +
        `${assetLabel}: <b>%{customdata[2]}</b> (%{x:+.2f}%)<br>` +
        `${volLabel}: <b>%{customdata[3]}</b> (%{y:+.2f} pts)<br>` +
        `${residLabel}: <b>%{customdata[0]}</b>%{customdata[1]}<br>` +
        `<span style="color:#00E5FF;font-size:10px">👉 Click to Anchor Latest</span><extra></extra>`);

  // Size gradient for historical points: oldest session = 3.5px, most recent session = 9.0px (current max)
  const nHist = xHist.length;
  const histSizes = nHist <= 1
    ? (nHist === 1 ? [9] : 9)
    : xHist.map((_, i) => Number((3.5 + (9.0 - 3.5) * (i / (nHist - 1))).toFixed(2)));

  // Dark theme hoverlabel matching other charts
  const darkHoverlabel = {
    bgcolor: 'rgba(15, 23, 42, 0.95)',
    bordercolor: isNdx ? '#C084FC' : '#00E5FF',
    font: { family: 'monospace', size: 11, color: '#F8FAFC' },
    align: 'left'
  };

  const traces = [
    // 0: Historical 60D Spot-Vol Points
    {
      x: xHist,
      y: yHist,
      text: dates,
      customdata: histCustomdata,
      mode: 'markers',
      name: `${assetLabel} Historical (60D)`,
      marker: {
        color: isNdx ? '#C084FC' : '#E6D385',
        size: histSizes,
        opacity: 0.85,
        line: { color: isNdx ? '#9333EA' : '#B39F50', width: 0.75 }
      },
      hoverlabel: darkHoverlabel,
      hovertemplate: getHistoricalDotHoverTemplate(assetLabel, volLabel),
      visible: true
    },
    // 1: Regression Trendline
    {
      x: xGrid,
      y: yTrend,
      mode: 'lines',
      name: 'Expected Trendline',
      line: { color: isNdx ? '#A855F7' : '#C5BF85', width: 2 },
      hoverinfo: 'skip'
    },
    // 2: Overvix / Over-VXN Threshold Line
    {
      x: xGrid,
      y: yThreshold,
      mode: 'lines',
      name: `Threshold (+${threshold.toFixed(1)} pts)`,
      line: { color: '#FF5370', width: 1.5, dash: 'dash' },
      hoverinfo: 'skip'
    },
    // 3: Overvix Shaded Zone
    {
      x: xGrid.concat([...xGrid].reverse()),
      y: yBandTop.concat([...yThreshold].reverse()),
      fill: 'toself',
      fillcolor: 'rgba(255, 83, 112, 0.12)',
      line: { color: 'transparent' },
      name: isNdx ? 'Over-VXN Zone' : 'Overvix Zone',
      hoverinfo: 'skip'
    },
    // 4: Intraday Breadcrumb Trail
    {
      x: trail.x || [],
      y: trail.y || [],
      text: trail.times || [],
      customdata: trailCustomdata,
      mode: 'lines+markers',
      name: bootstrap.is_historical ? `${bootstrap.session_date} Path` : (trailSessionDate ? `Session ${trailSessionDate} Path${gthMode ? ' (GTH+RTH)' : ''}` : "Intraday Path"),
      line: { color: isGthLiveActive ? '#818CF8' : '#00E5FF', width: 1.8, shape: 'spline' },
      marker: { color: isGthLiveActive ? '#818CF8' : '#00E5FF', size: 4, opacity: 0.8 },
      hoverlabel: darkHoverlabel,
      hovertemplate: `<b>%{text}</b><br>` +
                     `${assetLabel}: <b>%{customdata[2]}</b> (%{x:+.2f}%)<br>` +
                     `${volLabel}: <b>%{customdata[3]}</b> (%{y:+.2f} pts)<br>` +
                     `${residLabel}: <b>%{customdata[0]}</b>%{customdata[1]}<br>` +
                     `<span style="color:#00E5FF;font-size:10px">👉 Click to Anchor Residual Monitor</span><extra></extra>`,
      visible: true
    },
    // 5: Session End / Live Current Point
    {
      x: hasSessionStarted ? [currX] : [],
      y: hasSessionStarted ? [currY] : [],
      customdata: hasSessionStarted ? [[beaconResidStr, beaconTag, currSpotStr, currVolStr]] : [],
      mode: 'markers',
      name: beaconName,
      marker: {
        color: isOvervixed ? '#FF1744' : (isGthLiveActive ? '#818CF8' : '#00E5FF'),
        size: 14,
        line: { color: '#FFFFFF', width: 2 }
      },
      hoverlabel: darkHoverlabel,
      hovertemplate: beaconHover,
      showlegend: hasSessionStarted,
      visible: hasSessionStarted
    }
  ];

  const overlay = (isOvernightEs && gthObj) ? buildOvernightEsOverlay(gthObj) : { shapes: [], annotations: [] };
  const ovShapes = overlay.shapes;
  const ovAnnotations = overlay.annotations;

  const sessionPeriodLabel = (bootstrap.is_historical && bootstrap.session_date)
    ? bootstrap.session_date
    : (isGthLiveActive ? `GTH ${trailSessionDate || 'Today'}` : (!showLiveBeacon && trailSessionDate ? trailSessionDate : 'Today'));

  const layout = {
    paper_bgcolor: 'transparent',
    plot_bgcolor: 'transparent',
    autosize: true,
    hovermode: 'closest',
    hoverdistance: 35,
    hoverlabel: darkHoverlabel,
    margin: { l: 50, r: 20, t: 25, b: 45 },
    xaxis: {
      title: { text: `${assetLabel}${gthMode ? ' (ES Adj)' : ''} % Change (${sessionPeriodLabel})`, font: { color: '#94A3B8', size: 11 } },
      gridcolor: '#1e293b',
      zerolinecolor: '#334155',
      zerolinewidth: 1,
      tickfont: { color: '#94A3B8', size: 10 }
    },
    yaxis: {
      title: { text: `${volLabel} Point Move (${sessionPeriodLabel})`, font: { color: '#94A3B8', size: 11 } },
      gridcolor: '#1e293b',
      zerolinecolor: '#334155',
      zerolinewidth: 1,
      tickfont: { color: '#94A3B8', size: 10 }
    },
    legend: {
      orientation: 'h',
      x: 0,
      y: 1.15,
      font: { color: '#94A3B8', size: 10 }
    },
    shapes: ovShapes,
    annotations: ovAnnotations,
    showlegend: true
  };

  layout.uirevision = getChartUiRevision('overvix-chart', `linear:${currentAssetPair}`);
  const ovElLin = document.getElementById('overvix-chart');
  if (ovElLin) ovElLin._defaultZoomReset = null;
  lastOvervixRestyleSig = '';
  Plotly.react('overvix-chart', traces, layout, { responsive: true, displayModeBar: false }).then(attachOvervixChartClickListener);
}

let lastOvervixClickTimestamp = 0;

function attachOvervixChartClickListener() {
  const chartEl = document.getElementById('overvix-chart');
  if (!chartEl) return;

  if (typeof chartEl.removeAllListeners === 'function') {
    chartEl.removeAllListeners('plotly_click');
  }

  chartEl.on('plotly_click', function(eventData) {
    if (Date.now() - lastOvervixClickTimestamp < 300) return;
    if (!eventData || !eventData.points || eventData.points.length === 0) return;

    const pt = eventData.points[0];
    const curveNum = pt.curveNumber;
    lastOvervixClickTimestamp = Date.now();

    // 1. Session Close Beacon (Trace 5) OR Composite Fair diamond in Fair mode (Trace 6) OR final point of Intraday Path (Trace 4 tip)
    const trailLen = (chartEl.data && chartEl.data[4] && Array.isArray(chartEl.data[4].x))
      ? chartEl.data[4].x.length
      : ((cachedTrail && cachedTrail.x) ? cachedTrail.x.length : 0);
    const isBeacon = (curveNum === 5) || (curveNum === 6 && currentOvervixChartMode === 'fair') || (curveNum === 4 && pt.pointIndex !== undefined && pt.pointIndex >= trailLen - 1);

    if (isBeacon) {
      setCorrAnchor('prior_close');
      highlightAnchorScroll();
      return;
    }

    // 2. Intraday Path Clicked (Trace 4)
    if (curveNum === 4 && pt.text) {
      let targetTime = pt.text;
      const isNdx = (currentAssetPair === 'NDX');
      const c = getCorrDataset(isNdx, currentCorrTf);
      const times = (c && c.times) ? c.times : [];
      const sessDate = (cachedBootstrap && cachedBootstrap.session_date) 
        ? cachedBootstrap.session_date 
        : (times.length > 0 ? times[times.length - 1].slice(0, 10) : '');
      if (sessDate && targetTime.length <= 8 && !targetTime.includes('-')) {
        targetTime = `${sessDate} ${targetTime}`;
      }
      setCorrAnchor('custom', targetTime);
      highlightAnchorScroll();
      return;
    }

    // 3. Historical 60D Spot-Vol Point Clicked (Trace 0)
    if (curveNum === 0 && pt.text) {
      handleHistoricalDotClick(pt.text);
    }
  });
}

function extractIsoDate(targetStr) {
  if (typeof targetStr === 'number' && targetStr > 1e9) {
    const ms = (targetStr < 1e11) ? (targetStr * 1000) : targetStr;
    return new Date(ms).toISOString().slice(0, 10);
  }
  if (typeof targetStr !== 'string') return null;
  const match = targetStr.trim().match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : null;
}

function datasetCoversDate(c, targetDate) {
  if (!c || !c.times || c.times.length === 0 || !targetDate) return false;
  const firstDate = String(c.times[0]).slice(0, 10);
  const lastDate = String(c.times[c.times.length - 1]).slice(0, 10);
  return targetDate >= firstDate && targetDate <= lastDate;
}

function findBestHorizonForDate(targetDate, isNdx) {
  if (!targetDate) return currentCorrTf;
  const currentDs = getCorrDataset(isNdx, currentCorrTf);
  if (datasetCoversDate(currentDs, targetDate)) {
    return currentCorrTf;
  }

  let bestTf = null;
  let bestFirstDate = '';
  for (const tf of TF_STEPS) {
    const ds = getCorrDataset(isNdx, tf);
    if (!datasetCoversDate(ds, targetDate)) continue;
    const firstDate = String(ds.times[0]).slice(0, 10);
    if (bestTf === null || firstDate > bestFirstDate) {
      bestTf = tf;
      bestFirstDate = firstDate;
    }
  }
  return bestTf || currentCorrTf;
}

function ensureCorrRangeCoversTarget(targetStr, isNdx) {
  const targetDate = extractIsoDate(targetStr);
  if (!targetDate) return false;

  const bestTf = findBestHorizonForDate(targetDate, isNdx);
  if (!bestTf || bestTf === currentCorrTf) return false;

  const conf = TF_CONFIG[bestTf] || TF_CONFIG['5D'];
  currentCorrTf = bestTf;
  if (sliderCorrTimeframe && sliderCorrTimeframe.value != conf.step) {
    sliderCorrTimeframe.value = conf.step;
  }
  updateCorrSliderUI(bestTf);
  updateCorrMetricDisplay();
  propagateHorizonSync('corr', bestTf);

  if (corrSliderBadge) {
    corrSliderBadge.classList.add('ring-2', 'ring-cyan-400', 'animate-pulse');
    setTimeout(() => {
      corrSliderBadge.classList.remove('ring-2', 'ring-cyan-400', 'animate-pulse');
    }, 2000);
  }
  return true;
}

function getSpotVolDates(isNdx) {
  if (cachedBootstrap) {
    if (isNdx && cachedBootstrap.ndx && cachedBootstrap.ndx.overvix && Array.isArray(cachedBootstrap.ndx.overvix.dates)) {
      return cachedBootstrap.ndx.overvix.dates;
    }
    const useGthModel = !isNdx && !cachedBootstrap.is_historical && isGthEnabled
      && cachedBootstrap.session_status === 'GTH_ACTIVE'
      && cachedBootstrap.overvix && cachedBootstrap.overvix.gth_model
      && Array.isArray(cachedBootstrap.overvix.gth_model.dates)
      && cachedBootstrap.overvix.gth_model.dates.length > 0;
    if (useGthModel) {
      return cachedBootstrap.overvix.gth_model.dates;
    }
    if (!isNdx && cachedBootstrap.overvix && Array.isArray(cachedBootstrap.overvix.dates)) {
      return cachedBootstrap.overvix.dates;
    }
  }
  const overvixEl = document.getElementById('overvix-chart');
  if (overvixEl && overvixEl.data && overvixEl.data[0] && Array.isArray(overvixEl.data[0].text)) {
    return overvixEl.data[0].text;
  }
  return [];
}

/** Resolve the immediately preceding trading session date before targetDateStr. */
function findPreviousTradingDate(targetDateStr, isNdx) {
  const isoTarget = extractIsoDate(targetDateStr);
  if (!isoTarget) return null;

  let bestPrev = null;
  const considerDateList = (list) => {
    if (!Array.isArray(list)) return;
    for (let i = 0; i < list.length; i++) {
      const iso = extractIsoDate(String(list[i]));
      if (iso && iso < isoTarget && (!bestPrev || iso > bestPrev)) {
        bestPrev = iso;
      }
    }
  };

  considerDateList(getSpotVolDates(isNdx));
  if (cachedBootstrap && !isNdx && cachedBootstrap.overvix) {
    considerDateList(cachedBootstrap.overvix.dates);
  }
  for (const tf of TF_STEPS) {
    const ds = getCorrDataset(isNdx, tf);
    if (ds && ds.times) {
      considerDateList(ds.times);
    }
  }
  return bestPrev;
}

function handleHistoricalDotClick(dateStr) {
  if (spotVolClickAction === 'load') {
    loadHistoricalSession(dateStr);
    return;
  }

  if (currentViewMode === 'historical') {
    returnToLiveMode();
  }

  const isNdx = (currentAssetPair === 'NDX');
  const clickedDate = extractIsoDate(dateStr) || dateStr;
  // Daily Spot-Vol dots represent moves from the prior session's close to clickedDate close
  const anchorDate = findPreviousTradingDate(clickedDate, isNdx) || clickedDate;
  ensureCorrRangeCoversTarget(anchorDate, isNdx);

  setCorrAnchor('date_close', anchorDate);
  highlightAnchorScroll();
}

function highlightAnchorScroll() {
  const target = document.getElementById('correlation-chart');
  if (target) {
    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
  const pill = document.getElementById('anchor-status-pill');
  if (pill) {
    pill.classList.add('ring-2', 'ring-cyan-400', 'animate-pulse');
    setTimeout(() => {
      pill.classList.remove('ring-2', 'ring-cyan-400', 'animate-pulse');
    }, 2000);
  }
}

// Helper functions to build customdata for Term Structure, VVIX & Tech Vol charts
function calcFwd9to30(v9, v30) {
  if (typeof v9 !== 'number' || typeof v30 !== 'number' || isNaN(v9) || isNaN(v30) || v9 <= 0 || v30 <= 0) return null;
  const varFwd = (30.0 * v30 * v30 - 9.0 * v9 * v9) / 21.0;
  return varFwd > 0 ? Math.sqrt(varFwd) : null;
}

function calcFwd30to90(v30, v90) {
  if (typeof v30 !== 'number' || typeof v90 !== 'number' || isNaN(v30) || isNaN(v90) || v30 <= 0 || v90 <= 0) return null;
  const varFwd = (90.0 * v90 * v90 - 30.0 * v30 * v30) / 60.0;
  return varFwd > 0 ? Math.sqrt(varFwd) : null;
}

function buildTsCustomdata(times, vix, vix3m, ratio, vix9d = [], ratio9d = [], vix1d = [], ratio1d9d = [], ratio1d30d = []) {
  return times.map((t, i) => {
    const v = vix[i];
    const v3m = vix3m[i];
    const r = ratio[i];
    const v9 = Array.isArray(vix9d) ? vix9d[i] : null;
    const r9 = Array.isArray(ratio9d) ? ratio9d[i] : null;
    const v1 = Array.isArray(vix1d) ? vix1d[i] : null;
    const r19 = Array.isArray(ratio1d9d) ? ratio1d9d[i] : null;
    const r130 = Array.isArray(ratio1d30d) ? ratio1d30d[i] : null;
    const v3mStr = (typeof v3m === 'number' && !isNaN(v3m)) ? v3m.toFixed(2) : '-';
    const ratioStr = (typeof r === 'number' && !isNaN(r)) ? r.toFixed(4) : '-';
    const spread = (typeof v === 'number' && typeof v3m === 'number' && !isNaN(v) && !isNaN(v3m)) ? (v - v3m) : null;
    const spreadStr = (spread !== null) ? (spread >= 0 ? `+${spread.toFixed(2)} pts` : `${spread.toFixed(2)} pts`) : '-';
    const v9dStr = (typeof v9 === 'number' && !isNaN(v9)) ? v9.toFixed(2) : '-';
    const ratio9dStr = (typeof r9 === 'number' && !isNaN(r9)) ? r9.toFixed(4) : '-';
    const v1dStr = (typeof v1 === 'number' && !isNaN(v1)) ? v1.toFixed(2) : '-';
    const r19Str = (typeof r19 === 'number' && !isNaN(r19)) ? r19.toFixed(3) : ((typeof r130 === 'number' && !isNaN(r130)) ? r130.toFixed(3) : '-');
    const r19Lbl = (typeof r19 === 'number' && !isNaN(r19)) ? '1D/9D' : '1D/30D';
    const vixStr = (typeof v === 'number' && !isNaN(v)) ? v.toFixed(2) : '-';
    const f9_30 = calcFwd9to30(v9, v);
    const f30_90 = calcFwd30to90(v, v3m);
    const fwdParts = [];
    if (f9_30 !== null) fwdParts.push(`Fwd 9→30D: <b>${f9_30.toFixed(2)}</b>`);
    if (f30_90 !== null) fwdParts.push(`Fwd 30→90D: <b>${f30_90.toFixed(2)}</b>`);

    let regimeBadge = '';
    if (typeof r === 'number' && !isNaN(r)) {
      if (r >= 1.00) {
        regimeBadge = "  <span style='color:#EF4444;font-weight:bold'>🚨 Backwardation (≥1.00)</span>";
      } else if (r >= 0.90) {
        regimeBadge = "  <span style='color:#F59E0B;font-weight:bold'>⚠️ Flattening (0.90–1.00)</span>";
      } else {
        regimeBadge = "  <span style='color:#10B981;font-weight:bold'>🟢 Contango (&lt;0.90)</span>";
      }
    }
    const shortParts = [];
    if (v1dStr !== '-') shortParts.push(`VIX1D (1d): <b>${v1dStr}</b> · ${r19Lbl}: <b>${r19Str}</b>`);
    if (v9dStr !== '-') shortParts.push(`VIX9D (9d): <b>${v9dStr}</b> · 9D/30D: <b>${ratio9dStr}</b>`);
    if (fwdParts.length > 0) shortParts.push(fwdParts.join(' · '));
    const shortLine = shortParts.length > 0 ? `<br>${shortParts.join(' · ')}` : '';

    return [v3mStr, ratioStr, spreadStr, regimeBadge, shortLine, vixStr];
  });
}

function buildVvixCustomdata(times, vvix, vix, vvixRatio) {
  return times.map((t, i) => {
    const vv = vvix[i];
    const v = vix[i];
    const r = Array.isArray(vvixRatio) ? vvixRatio[i] : null;
    const vStr = (typeof v === 'number' && !isNaN(v)) ? v.toFixed(2) : '-';
    const rStr = (typeof r === 'number' && !isNaN(r)) ? `${r.toFixed(3)}x` : '-';
    const vvStr = (typeof vv === 'number' && !isNaN(vv)) ? vv.toFixed(2) : '-';

    let regimeBadge = '';
    if (typeof vv === 'number' && !isNaN(vv)) {
      if (vv >= 120.0) {
        regimeBadge = "  <span style='color:#EF4444;font-weight:bold'>🚨 Extreme VVIX (≥120)</span>";
      } else if (vv >= 105.0) {
        regimeBadge = "  <span style='color:#F59E0B;font-weight:bold'>⚠️ Elevated VVIX (105–120)</span>";
      } else if (vv < 85.0) {
        regimeBadge = "  <span style='color:#38BDF8;font-weight:bold'>🟦 Calm VVIX (&lt;85)</span>";
      } else {
        regimeBadge = "  <span style='color:#10B981;font-weight:bold'>🟢 Normal VVIX (85–105)</span>";
      }
    }

    return [vStr, rStr, regimeBadge, vvStr];
  });
}

function buildTechVolCustomdata(times, vxn, vix, spread, ratio) {
  return times.map((t, i) => {
    const vx = vxn[i];
    const vi = vix[i];
    const sp = spread[i];
    const r = ratio[i];
    const viStr = (typeof vi === 'number' && !isNaN(vi)) ? vi.toFixed(2) : '-';
    const spStr = (typeof sp === 'number' && !isNaN(sp)) ? (sp >= 0 ? `+${sp.toFixed(2)} pts` : `${sp.toFixed(2)} pts`) : '-';
    const rStr = (typeof r === 'number' && !isNaN(r)) ? r.toFixed(4) : '-';
    const vxStr = (typeof vx === 'number' && !isNaN(vx)) ? vx.toFixed(2) : '-';
    
    let regimeBadge = '';
    if (typeof sp === 'number' && !isNaN(sp)) {
      if (sp >= 9.0) {
        regimeBadge = "  <span style='color:#EF4444;font-weight:bold'>🚨 Tech Panic (≥9.0 pts)</span>";
      } else if (sp >= 5.0) {
        regimeBadge = "  <span style='color:#F59E0B;font-weight:bold'>⚠️ Elevated Tech Vol</span>";
      } else {
        regimeBadge = "  <span style='color:#10B981;font-weight:bold'>🟢 Tech Normal (&lt;5.0 pts)</span>";
      }
    }

    return [viStr, spStr, rStr, regimeBadge, vxStr];
  });
}

function renderTechVolChart(tf = currentTimeframe) {
  const conf = TF_CONFIG[tf] || TF_CONFIG['1D'];
  const data = cachedTechVol[tf] || cachedTechVol['1D'] || {};
  const times = data.times || [];
  const vxn = data.vxn || [];
  const vix = data.vix || [];
  const spread = data.spread || [];
  const ratio = data.ratio || [];

  const dStart = times.length > 0 ? times[0] : null;
  const dEnd = times.length > 0 ? times[times.length - 1] : null;
  const hasValidDates = Boolean(dStart && dEnd);
  const timeHoverFmt = conf.timeHoverFmt;
  const techCustomdata = buildTechVolCustomdata(times, vxn, vix, spread, ratio);

  // Unified Single Hover Tooltip on Primary Trace (VXN)
  const traceVXN = {
    x: times,
    y: vxn,
    customdata: techCustomdata,
    name: 'VXN (Tech Vol)',
    mode: 'lines',
    line: { color: '#C084FC', width: 1.8 },
    xaxis: 'x',
    yaxis: 'y',
    hovertemplate:
      `<b>%{x|${timeHoverFmt}}</b>%{customdata[3]}<br>` +
      `VXN (Tech): <b>%{y:.2f}</b> · VIX (Broad): <b>%{customdata[0]}</b><br>` +
      `Spread (VXN-VIX): <b>%{customdata[1]}</b> · Ratio: <b>%{customdata[2]}</b><extra></extra>`
  };

  const traceVIX = {
    x: times,
    y: vix,
    name: 'VIX (Broad Vol)',
    mode: 'lines',
    line: { color: '#00E5FF', width: 1.5 },
    xaxis: 'x',
    yaxis: 'y',
    hoverinfo: 'skip'
  };

  const traceSpread = {
    x: times,
    y: spread,
    customdata: techCustomdata,
    name: 'Tech Spread (VXN - VIX)',
    mode: 'lines',
    line: { color: '#F59E0B', width: 2 },
    xaxis: 'x',
    yaxis: 'y2',
    hovertemplate:
      `<b>%{x|${timeHoverFmt}}</b>%{customdata[3]}<br>` +
      `Spread (VXN-VIX): <b>%{customdata[1]}</b> · Ratio: <b>%{customdata[2]}</b><br>` +
      `VXN (Tech): <b>%{customdata[4]}</b> · VIX (Broad): <b>%{customdata[0]}</b><extra></extra>`
  };

  const traceEquilibrium = {
    x: hasValidDates ? [dStart, dEnd] : [],
    y: hasValidDates ? [5.0, 5.0] : [],
    mode: 'lines',
    name: 'Equilibrium Spread (+5.0 pts)',
    line: { color: '#10B981', width: 1, dash: 'dot' },
    xaxis: 'x',
    yaxis: 'y2',
    hoverinfo: 'skip'
  };

  const tracePanic = {
    x: hasValidDates ? [dStart, dEnd] : [],
    y: hasValidDates ? [9.0, 9.0] : [],
    mode: 'lines',
    name: 'Tech Panic Spread (≥ +9.0 pts)',
    line: { color: '#EF4444', width: 1.5, dash: 'dash' },
    xaxis: 'x',
    yaxis: 'y2',
    hoverinfo: 'skip'
  };

  const xTitle = conf.xTitle;
  const rangebreaks = buildRangebreaksWithHolidays(times, conf.rangebreaks || []);

  const layout = {
    paper_bgcolor: 'transparent',
    plot_bgcolor: 'transparent',
    autosize: true,
    hovermode: 'x',
    dragmode: false,
    hoverdistance: 50,
    hoverlabel: {
      bgcolor: 'rgba(15, 23, 42, 0.95)',
      bordercolor: '#C084FC',
      font: { family: 'monospace', size: 11, color: '#F8FAFC' },
      align: 'left'
    },
    margin: { l: 50, r: 20, t: 25, b: 40 },
    xaxis: {
      anchor: 'y2',
      type: 'date',
      rangebreaks: rangebreaks,
      tickformat: conf.tickformat,
      title: { text: xTitle, font: { color: '#94A3B8', size: 10 } },
      gridcolor: '#1e293b',
      tickfont: { color: '#94A3B8', size: 10 },
      showgrid: true,
      nticks: 10,
      ...getFullscreenRangesliderXAxisProps('term-structure-chart'),
      showspikes: false
    },
    yaxis: {
      domain: [0.48, 1.0],
      title: { text: 'Vol Level (VXN & VIX)', font: { color: '#94A3B8', size: 10 } },
      gridcolor: '#1e293b',
      tickfont: { color: '#94A3B8', size: 10 },
      fixedrange: true
    },
    yaxis2: {
      domain: [0.0, 0.40],
      title: { text: 'Tech Spread (pts)', font: { color: '#F59E0B', size: 10 } },
      gridcolor: '#1e293b',
      tickfont: { color: '#94A3B8', size: 10 },
      fixedrange: true
    },
    legend: {
      orientation: 'h',
      x: 0,
      y: 1.1,
      font: { color: '#94A3B8', size: 10 }
    },
    showlegend: true
  };

  const tsElTech = document.getElementById('term-structure-chart');
  if (tsElTech) tsElTech._defaultZoomReset = null;
  layout.uirevision = getChartUiRevision('term-structure-chart', `tech:${tf}`);
  Plotly.react('term-structure-chart', [traceVXN, traceVIX, traceSpread, traceEquilibrium, tracePanic], layout, {
    responsive: true,
    displayModeBar: false
  }).then(() => {
    attachDualPaneCrosshair('term-structure-chart', 'rgba(192, 132, 252, 0.35)');
  });
}

function renderTermStructureChart(tf = '1D') {
  if (currentAssetPair === 'NDX') {
    lastTsChartSig = 'ndx';
    renderTechVolChart(tf);
    return;
  }
  const conf = TF_CONFIG[tf] || TF_CONFIG['1D'];
  const data = cachedTs[tf] || cachedTs['1D'] || {};
  const times = data.times || [];
  const vix = data.vix || [];
  const vix3m = data.vix3m || [];
  const ratio = data.ratio || [];
  const vix9d = data.vix9d || [];
  const ratio9d = data.ratio_9d_30d || [];
  const vix1d = data.vix1d || [];
  const ratio1d9d = data.ratio_1d_9d || [];
  const ratio1d30d = data.ratio_1d_30d || [];
  const vvix = data.vvix || [];
  const vvixRatio = data.vvix_vix_ratio || [];

  const dStart = times.length > 0 ? times[0] : null;
  const dEnd = times.length > 0 ? times[times.length - 1] : null;
  const hasValidDates = Boolean(dStart && dEnd);
  const timeHoverFmt = conf.timeHoverFmt;
  const xTitle = conf.xTitle;
  const rangebreaks = buildRangebreaksWithHolidays(times, conf.rangebreaks || []);

  if (tsChartMode === 'vvix') {
    lastTsChartSig = 'vvix';
    const vvCustomdata = buildVvixCustomdata(times, vvix, vix, vvixRatio);

    const traceVVIX = {
      x: times,
      y: vvix,
      customdata: vvCustomdata,
      name: 'VVIX (Vol-of-Vol)',
      mode: 'lines',
      connectgaps: false,
      line: { color: '#C084FC', width: 2 },
      xaxis: 'x',
      yaxis: 'y',
      hovertemplate:
        `<b>%{x|${timeHoverFmt}}</b>%{customdata[2]}<br>` +
        `VVIX: <b>%{y:.2f}</b> · VIX (30d): <b>%{customdata[0]}</b> · VVIX/VIX: <b>%{customdata[1]}</b><extra></extra>`
    };

    const traceVixOverlay = {
      x: times,
      y: vix,
      name: 'VIX',
      mode: 'lines',
      line: { color: '#00E5FF', width: 1.2, dash: 'dot' },
      opacity: 0.78,
      xaxis: 'x',
      yaxis: 'y3',
      hoverinfo: 'skip'
    };

    const traceVvixRatio = {
      x: times,
      y: vvixRatio,
      customdata: vvCustomdata,
      name: 'VVIX / VIX',
      mode: 'lines',
      connectgaps: false,
      line: { color: '#F59E0B', width: 1.8 },
      xaxis: 'x',
      yaxis: 'y2',
      hovertemplate:
        `<b>%{x|${timeHoverFmt}}</b>%{customdata[2]}<br>` +
        `VVIX / VIX: <b>%{y:.3f}x</b> · VVIX: <b>%{customdata[3]}</b> · VIX (30d): <b>%{customdata[0]}</b><extra></extra>`
    };

    const traceElevated = {
      x: hasValidDates ? [dStart, dEnd] : [],
      y: hasValidDates ? [105.0, 105.0] : [],
      mode: 'lines',
      name: 'Elevated (105)',
      line: { color: '#F59E0B', width: 1, dash: 'dot' },
      xaxis: 'x',
      yaxis: 'y',
      hoverinfo: 'skip'
    };

    const traceExtreme = {
      x: hasValidDates ? [dStart, dEnd] : [],
      y: hasValidDates ? [120.0, 120.0] : [],
      mode: 'lines',
      name: 'Extreme (120)',
      line: { color: '#EF4444', width: 1.5, dash: 'dash' },
      xaxis: 'x',
      yaxis: 'y',
      hoverinfo: 'skip'
    };

    const traceCalm = {
      x: hasValidDates ? [dStart, dEnd] : [],
      y: hasValidDates ? [85.0, 85.0] : [],
      mode: 'lines',
      name: 'Calm (85)',
      line: { color: '#38BDF8', width: 1, dash: 'dot' },
      xaxis: 'x',
      yaxis: 'y',
      hoverinfo: 'skip'
    };

    const vvLayout = {
      paper_bgcolor: 'transparent',
      plot_bgcolor: 'transparent',
      autosize: true,
      hovermode: 'x',
      dragmode: false,
      hoverdistance: 50,
      hoverlabel: {
        bgcolor: 'rgba(15, 23, 42, 0.95)',
        bordercolor: '#C084FC',
        font: { family: 'monospace', size: 11, color: '#F8FAFC' },
        align: 'left'
      },
      margin: { l: 50, r: 46, t: 25, b: 40 },
      xaxis: {
        anchor: 'y2',
        type: 'date',
        rangebreaks: rangebreaks,
        tickformat: conf.tickformat,
        title: { text: xTitle, font: { color: '#94A3B8', size: 10 } },
        gridcolor: '#1e293b',
        tickfont: { color: '#94A3B8', size: 10 },
        showgrid: true,
        nticks: 10,
        ...getFullscreenRangesliderXAxisProps('term-structure-chart'),
        showspikes: false
      },
      yaxis: {
        domain: [0.48, 1.0],
        title: { text: 'VVIX Level', font: { color: '#C084FC', size: 10 } },
        gridcolor: '#1e293b',
        tickfont: { color: '#94A3B8', size: 10 },
        fixedrange: true
      },
      yaxis3: {
        overlaying: 'y',
        side: 'right',
        showgrid: false,
        title: { text: 'VIX', font: { color: '#00E5FF', size: 10 } },
        tickfont: { color: '#00E5FF', size: 10 },
        fixedrange: true
      },
      yaxis2: {
        domain: [0.0, 0.40],
        title: { text: 'VVIX / VIX', font: { color: '#F59E0B', size: 10 } },
        gridcolor: '#1e293b',
        tickfont: { color: '#94A3B8', size: 10 },
        fixedrange: true
      },
      legend: {
        orientation: 'h',
        x: 0,
        y: 1.12,
        font: { color: '#94A3B8', size: 10 }
      },
      showlegend: true
    };

    const tsElVv = document.getElementById('term-structure-chart');
    if (tsElVv) tsElVv._defaultZoomReset = null;
    vvLayout.uirevision = getChartUiRevision('term-structure-chart', `vvix:${tf}`);
    Plotly.react('term-structure-chart', [traceVVIX, traceVixOverlay, traceVvixRatio, traceElevated, traceExtreme, traceCalm], vvLayout, {
      responsive: true,
      displayModeBar: false
    }).then(() => {
      attachDualPaneCrosshair('term-structure-chart', 'rgba(192, 132, 252, 0.35)');
    });
    return;
  }

  const tsCustomdata = buildTsCustomdata(times, vix, vix3m, ratio, vix9d, ratio9d, vix1d, ratio1d9d, ratio1d30d);

  // Unified Single Hover Tooltip on Primary Trace (VIX)
  const traceVIX = {
    x: times,
    y: vix,
    customdata: tsCustomdata,
    name: 'VIX (30d)',
    mode: 'lines',
    line: { color: '#00E5FF', width: 1.5 },
    xaxis: 'x',
    yaxis: 'y',
    hovertemplate:
      `<b>%{x|${timeHoverFmt}}</b>%{customdata[3]}<br>` +
      `VIX (30d): <b>%{y:.2f}</b> · VIX3M (90d): <b>%{customdata[0]}</b><br>` +
      `Ratio: <b>%{customdata[1]}</b> · Spread: <b>%{customdata[2]}</b>%{customdata[4]}<extra></extra>`
  };

  const traceVIX3M = {
    x: times,
    y: vix3m,
    name: 'VIX3M (90d)',
    mode: 'lines',
    line: { color: '#FFA726', width: 1.5 },
    xaxis: 'x',
    yaxis: 'y',
    hoverinfo: 'skip'
  };

  const traceRatio = {
    x: times,
    y: ratio,
    customdata: tsCustomdata,
    name: 'Ratio (VIX/VIX3M)',
    mode: 'lines',
    line: { color: '#E6D385', width: 2 },
    xaxis: 'x',
    yaxis: 'y2',
    hovertemplate:
      `<b>%{x|${timeHoverFmt}}</b>%{customdata[3]}<br>` +
      `Ratio (VIX/VIX3M): <b>%{y:.4f}</b> · Spread: <b>%{customdata[2]}</b><br>` +
      `VIX (30d): <b>%{customdata[5]}</b> · VIX3M (90d): <b>%{customdata[0]}</b>%{customdata[4]}<extra></extra>`
  };

  const traceFlattening = {
    x: hasValidDates ? [dStart, dEnd] : [],
    y: hasValidDates ? [0.90, 0.90] : [],
    mode: 'lines',
    name: 'Flattening (0.90)',
    line: { color: '#FFA726', width: 1, dash: 'dot' },
    xaxis: 'x',
    yaxis: 'y2',
    hoverinfo: 'skip'
  };

  const traceInversion = {
    x: hasValidDates ? [dStart, dEnd] : [],
    y: hasValidDates ? [1.00, 1.00] : [],
    mode: 'lines',
    name: 'Inversion (1.00)',
    line: { color: '#EF4444', width: 1.5, dash: 'dash' },
    xaxis: 'x',
    yaxis: 'y2',
    hoverinfo: 'skip'
  };

  const traces = [traceVIX, traceVIX3M, traceRatio, traceFlattening, traceInversion];
  const hasVix9d = Array.isArray(vix9d) && vix9d.some(v => typeof v === 'number' && !isNaN(v));
  const hasVix1d = Array.isArray(vix1d) && vix1d.some(v => typeof v === 'number' && !isNaN(v));
  const useV9 = (showVix9dOnChart && hasVix9d);
  const useV1 = (showVix1dOnChart && hasVix1d);
  const useFwd = (showFwdVolOnChart && hasVix9d);
  if (useV9) {
    traces.push({
      x: times,
      y: vix9d,
      name: 'VIX9D (9d)',
      mode: 'lines',
      connectgaps: false,
      line: { color: '#F472B6', width: 1 },
      xaxis: 'x',
      yaxis: 'y',
      hoverinfo: 'skip'
    });
    traces.push({
      x: times,
      y: ratio9d,
      name: '9D / 30D',
      mode: 'lines',
      connectgaps: false,
      line: { color: '#F472B6', width: 1 },
      xaxis: 'x',
      yaxis: 'y2',
      hoverinfo: 'skip'
    });
  }
  if (useV1) {
    traces.push({
      x: times,
      y: vix1d,
      name: 'VIX1D (1d)',
      mode: 'lines',
      connectgaps: false,
      line: { color: '#A3E635', width: 1.1 },
      xaxis: 'x',
      yaxis: 'y',
      hoverinfo: 'skip'
    });
    traces.push({
      x: times,
      y: ratio1d30d,
      name: '1D / 30D',
      mode: 'lines',
      connectgaps: false,
      line: { color: '#A3E635', width: 1.0, dash: 'dot' },
      xaxis: 'x',
      yaxis: 'y2',
      hoverinfo: 'skip'
    });
  }
  if (useFwd) {
    const fwdArr = times.map((_, idx) => {
      const fv = calcFwd9to30(vix9d[idx], vix[idx]);
      return fv !== null ? Number(fv.toFixed(2)) : null;
    });
    if (fwdArr.some(v => v !== null)) {
      traces.push({
        x: times,
        y: fwdArr,
        name: 'Fwd 9→30D (21d)',
        mode: 'lines',
        connectgaps: false,
        line: { color: '#2DD4BF', width: 1.3, dash: 'dot' },
        xaxis: 'x',
        yaxis: 'y',
        hoverinfo: 'skip'
      });
    }
  }
  const sigParts = [];
  if (useV9) sigParts.push('v9');
  if (useV1) sigParts.push('v1');
  if (useFwd) sigParts.push('fwd');
  lastTsChartSig = `ts|${sigParts.length ? sigParts.join('|') : 'base'}`;

  const layout = {
    paper_bgcolor: 'transparent',
    plot_bgcolor: 'transparent',
    autosize: true,
    hovermode: 'x',
    dragmode: false,
    hoverdistance: 50,
    hoverlabel: {
      bgcolor: 'rgba(15, 23, 42, 0.95)',
      bordercolor: '#00E5FF',
      font: { family: 'monospace', size: 11, color: '#F8FAFC' },
      align: 'left'
    },
    margin: { l: 50, r: 20, t: 25, b: 40 },
    xaxis: {
      anchor: 'y2',
      type: 'date',
      rangebreaks: rangebreaks,
      tickformat: conf.tickformat,
      title: { text: xTitle, font: { color: '#94A3B8', size: 10 } },
      gridcolor: '#1e293b',
      tickfont: { color: '#94A3B8', size: 10 },
      showgrid: true,
      nticks: 10,
      ...getFullscreenRangesliderXAxisProps('term-structure-chart'),
      showspikes: false
    },
    yaxis: {
      domain: [0.48, 1.0],
      title: { text: 'Index Level', font: { color: '#94A3B8', size: 10 } },
      gridcolor: '#1e293b',
      tickfont: { color: '#94A3B8', size: 10 },
      fixedrange: true
    },
    yaxis2: {
      domain: [0.0, 0.40],
      title: { text: 'Ratio', font: { color: '#94A3B8', size: 10 } },
      gridcolor: '#1e293b',
      tickfont: { color: '#94A3B8', size: 10 },
      fixedrange: true
    },
    legend: {
      orientation: 'h',
      x: 0,
      y: 1.12,
      font: { color: '#94A3B8', size: 10 }
    },
    showlegend: true
  };

  const tsElMain = document.getElementById('term-structure-chart');
  if (tsElMain) tsElMain._defaultZoomReset = null;
  layout.uirevision = getChartUiRevision('term-structure-chart', `ts:${tf}`);
  Plotly.react('term-structure-chart', traces, layout, {
    responsive: true,
    displayModeBar: false
  }).then(() => {
    attachDualPaneCrosshair('term-structure-chart', 'rgba(0, 229, 255, 0.35)');
  });
}

// ==============================================================================
// RECOVERY ANCHOR & LEADER DIAGNOSTIC ENGINE (DYNAMIC CORRELATION)
// ==============================================================================

function getRawSpotVolSeries(c, isNdx) {
  const times = c.times || [];
  const len = times.length;
  let spot = [];
  let vol = [];

  if (isNdx) {
    if (c.ndx_raw && c.ndx_raw.length === len) spot = c.ndx_raw.slice();
    else if (c.spot_raw && c.spot_raw.length === len) spot = c.spot_raw.slice();
    if (c.vxn_raw && c.vxn_raw.length === len) vol = c.vxn_raw.slice();
    else if (c.vol_raw && c.vol_raw.length === len) vol = c.vol_raw.slice();
  } else {
    if (c.spx_raw && c.spx_raw.length === len) spot = c.spx_raw.slice();
    else if (c.spot_raw && c.spot_raw.length === len) spot = c.spot_raw.slice();
    if (c.vix_raw && c.vix_raw.length === len) vol = c.vix_raw.slice();
    else if (c.vol_raw && c.vol_raw.length === len) vol = c.vol_raw.slice();
  }

  const spotPcts = isNdx ? (c.ndx_pct || c.spx_pct || []) : (c.spx_pct || []);
  const volPts = isNdx ? (c.vxn_pt || c.vix_pt || []) : (c.vix_pt || []);

  if (spot.length !== len) {
    let refSpot = 100.0;
    if (cachedBootstrap) {
      if (isNdx && cachedBootstrap.ndx && cachedBootstrap.ndx.market && cachedBootstrap.ndx.market.current) {
        const curr = cachedBootstrap.ndx.market.current;
        const lastPct = spotPcts.length > 0 ? spotPcts[spotPcts.length - 1] : 0;
        refSpot = curr / (1 + (lastPct || 0) / 100);
      } else if (cachedBootstrap.market && cachedBootstrap.market.spx && cachedBootstrap.market.spx.current) {
        const curr = cachedBootstrap.market.spx.current;
        const lastPct = spotPcts.length > 0 ? spotPcts[spotPcts.length - 1] : 0;
        refSpot = curr / (1 + (lastPct || 0) / 100);
      }
    }
    spot = spotPcts.map(pct => refSpot * (1 + (pct || 0) / 100));
  }

  if (vol.length !== len) {
    let refVol = 20.0;
    if (cachedBootstrap) {
      if (isNdx && cachedBootstrap.ndx && cachedBootstrap.ndx.market && cachedBootstrap.ndx.market.vxn && cachedBootstrap.ndx.market.vxn.current) {
        const curr = cachedBootstrap.ndx.market.vxn.current;
        const lastPt = volPts.length > 0 ? volPts[volPts.length - 1] : 0;
        refVol = curr - lastPt;
      } else if (cachedBootstrap.market && cachedBootstrap.market.vix && cachedBootstrap.market.vix.current) {
        const curr = cachedBootstrap.market.vix.current;
        const lastPt = volPts.length > 0 ? volPts[volPts.length - 1] : 0;
        refVol = curr - lastPt;
      }
    }
    vol = volPts.map(pt => refVol + (pt || 0));
  }

  return { spot, vol };
}

function parseTimeToUtcMs(target) {
  if (target === null || target === undefined) return NaN;
  if (typeof target === 'number') {
    return (target < 1e11) ? (target * 1000) : target;
  }
  const clean = String(target).trim();
  if (!clean) return NaN;
  const num = Number(clean);
  if (!isNaN(num) && num > 1e9) {
    return (num < 1e11) ? (num * 1000) : num;
  }
  const iso = clean.replace(' ', 'T');
  if (iso.endsWith('Z') || iso.includes('+') || (iso.includes('-') && iso.lastIndexOf('-') > 7)) {
    return Date.parse(iso);
  }
  const withZ = (iso.length === 16) ? (iso + ':00Z') : (iso.length === 10 ? (iso + 'T00:00:00Z') : (iso + 'Z'));
  const ms = Date.parse(withZ);
  if (!isNaN(ms)) return ms;
  return Date.parse(iso);
}

function findClosestTimeIndex(times, target) {
  if (!times || times.length === 0 || target === null || target === undefined) return -1;
  
  // 1. If target is already a valid index number
  if (typeof target === 'number' && Number.isInteger(target) && target >= 0 && target < times.length) {
    return target;
  }

  const clean = String(target).trim();
  if (!clean) return -1;

  // 2. Exact match
  for (let i = 0; i < times.length; i++) {
    if (times[i] === clean) return i;
  }

  // 3. Substring match (either way: times[i] inside clean or clean inside times[i], only when clean has date granularity)
  if (clean.length >= 10) {
    for (let i = 0; i < times.length; i++) {
      if (clean.includes(times[i]) || times[i].includes(clean)) return i;
    }
  }

  // 4. Prefix match up to minutes (e.g. '2026-11-06 10:45:00'[:16] === '2026-11-06 10:45')
  if (clean.length >= 16) {
    const cleanPrefix = clean.slice(0, 16).replace('T', ' ');
    for (let i = 0; i < times.length; i++) {
      const tPrefix = times[i].slice(0, 16).replace('T', ' ');
      if (tPrefix === cleanPrefix) return i;
    }
  }

  // 5. Full Timestamp / UTC Milliseconds comparison
  // Ensures numeric epoch timestamps from Plotly p2c and date strings are compared in the same UTC coordinate frame
  const targetMs = parseTimeToUtcMs(target);
  if (!isNaN(targetMs)) {
    let closestIdx = 0;
    let minDiff = Infinity;
    for (let i = 0; i < times.length; i++) {
      const tMs = parseTimeToUtcMs(times[i]);
      if (!isNaN(tMs)) {
        const diff = Math.abs(tMs - targetMs);
        if (diff < minDiff) {
          minDiff = diff;
          closestIdx = i;
        }
      }
    }
    return closestIdx;
  }

  // 6. Time HH:MM comparison (intraday only fallback if no date supplied)
  let cleanTime = clean;
  if (clean.includes(' ')) {
    cleanTime = clean.split(' ')[1];
  } else if (clean.includes('T')) {
    cleanTime = clean.split('T')[1];
  }

  if (cleanTime && cleanTime.includes(':')) {
    const parts = cleanTime.split(':');
    const targetMins = parseInt(parts[0], 10) * 60 + parseInt(parts[1], 10);
    if (!isNaN(targetMins)) {
      let closestIdx = 0;
      let minDiff = Infinity;
      for (let i = 0; i < times.length; i++) {
        const tStr = times[i].includes(' ') ? times[i].split(' ')[1] : times[i];
        if (tStr && tStr.includes(':')) {
          const tParts = tStr.split(':');
          const tMins = parseInt(tParts[0], 10) * 60 + parseInt(tParts[1], 10);
          if (!isNaN(tMins)) {
            const diff = Math.abs(tMins - targetMins);
            if (diff < minDiff) {
              minDiff = diff;
              closestIdx = i;
            }
          }
        }
      }
      return closestIdx;
    }
  }

  return times.length - 1;
}

function getOfficialPriorClose(isNdx) {
  if (!isNdx && isGthChartActive(currentCorrTf) && cachedBootstrap) {
    if (cachedBootstrap.gth && cachedBootstrap.gth.ref_spx && cachedBootstrap.gth.ref_vix) {
      return { spot: cachedBootstrap.gth.ref_spx, vol: cachedBootstrap.gth.ref_vix };
    }
    if (cachedBootstrap.overvix && cachedBootstrap.overvix.gth_model) {
      const gm = cachedBootstrap.overvix.gth_model;
      if (gm.ref_spx && gm.ref_vix) {
        return { spot: gm.ref_spx, vol: gm.ref_vix };
      }
    }
  }
  if (cachedBootstrap && cachedBootstrap.reference_closes) {
    const rc = cachedBootstrap.reference_closes;
    return isNdx
      ? { spot: rc.ndx, vol: rc.vxn }
      : { spot: rc.spx, vol: rc.vix };
  }
  if (cachedBootstrap) {
    if (isNdx && cachedBootstrap.ndx && cachedBootstrap.ndx.market) {
      const m = cachedBootstrap.ndx.market;
      const spot = (m.current && typeof m.pct_change === 'number') ? m.current / (1 + m.pct_change / 100) : null;
      const vol = (m.vxn && m.vxn.current && typeof m.vxn.pt_change === 'number') ? m.vxn.current - m.vxn.pt_change : null;
      return { spot, vol };
    } else if (!isNdx && cachedBootstrap.market) {
      const m = cachedBootstrap.market;
      const spot = (m.spx && m.spx.current && typeof m.spx.pct_change === 'number') ? m.spx.current / (1 + m.spx.pct_change / 100) : null;
      const vol = (m.vix && m.vix.current && typeof m.vix.pt_change === 'number') ? m.vix.current - m.vix.pt_change : null;
      return { spot, vol };
    }
  }
  return null;
}

function resetCorrAnchor(triggerRender = true) {
  corrAnchor.active = false;
  corrAnchor.mode = 'open';
  corrAnchor.time = null;
  corrAnchor.index = -1;
  corrAnchor.isOfficialPriorClose = false;
  corrAnchor.targetDate = null;
  corrAnchor.spotBase = null;
  corrAnchor.volBase = null;
  corrAnchor.label = 'Session Baseline';
  updateAnchorUI();
  if (triggerRender) {
    renderCorrelationChart(currentCorrMode, currentCorrTf);
  }
}

function setCorrAnchor(mode, targetTime = null) {
  const isNdx = (currentAssetPair === 'NDX');

  if (mode === 'open') {
    resetCorrAnchor(true);
    return;
  }

  if (mode === 'daily_reset') {
    corrAnchor.active = true;
    corrAnchor.mode = 'daily_reset';
    corrAnchor.label = 'Daily Reset (Prior Close)';
    corrAnchor.time = null;
    corrAnchor.index = -1;
    corrAnchor.isOfficialPriorClose = true;
    corrAnchor.targetDate = null;
    corrAnchor.spotBase = null;
    corrAnchor.volBase = null;
    updateAnchorUI();
    updateCorrMetricDisplay();
    renderCorrelationChart(currentCorrMode, currentCorrTf);
    return;
  }

  if ((mode === 'date_close' || mode === 'custom') && targetTime) {
    ensureCorrRangeCoversTarget(targetTime, isNdx);
  }

  const c = getCorrDataset(isNdx, currentCorrTf);
  const times = c.times || [];
  if (!times || times.length === 0) return;

  const assetLabel = isNdx ? 'NDX' : 'SPX';
  const volLabel = isNdx ? 'VXN' : 'VIX';

  const raw = getRawSpotVolSeries(c, isNdx);
  const spotRaw = raw.spot;
  const volRaw = raw.vol;

  let chosenIdx = -1;
  let isOfficialPriorClose = false;

  if (mode === 'spot_low') {
    let minVal = Infinity;
    for (let i = 0; i < spotRaw.length; i++) {
      if (typeof spotRaw[i] === 'number' && !isNaN(spotRaw[i]) && spotRaw[i] < minVal) {
        minVal = spotRaw[i];
        chosenIdx = i;
      }
    }
    if (chosenIdx === -1) chosenIdx = 0;
  } else if (mode === 'vol_high') {
    let maxVal = -Infinity;
    for (let i = 0; i < volRaw.length; i++) {
      if (typeof volRaw[i] === 'number' && !isNaN(volRaw[i]) && volRaw[i] > maxVal) {
        maxVal = volRaw[i];
        chosenIdx = i;
      }
    }
    if (chosenIdx === -1) chosenIdx = 0;
  } else if (mode === 'close') {
    chosenIdx = times.length - 1;
  } else if (mode === 'prior_close') {
    const offRef = getOfficialPriorClose(isNdx);
    if (currentCorrTf === '1D') {
      chosenIdx = 0;
    } else {
      const latestDate = times[times.length - 1].slice(0, 10);
      for (let i = times.length - 1; i >= 0; i--) {
        if (times[i].slice(0, 10) < latestDate) {
          chosenIdx = i;
          break;
        }
      }
      if (chosenIdx === -1) chosenIdx = 0;
    }
    if (offRef && offRef.spot && offRef.vol) {
      isOfficialPriorClose = true;
    }
  } else if (mode === 'date_close' && targetTime) {
    const latestDate = times.length > 0 ? times[times.length - 1].slice(0, 10) : '';
    const svDates = getSpotVolDates(isNdx);
    const lastSvDate = svDates.length > 0 ? extractIsoDate(String(svDates[svDates.length - 1])) : null;
    const isPriorSession = (targetTime < latestDate && !times.some(t => t.slice(0, 10) > targetTime && t.slice(0, 10) < latestDate))
      && (!lastSvDate || targetTime === lastSvDate);
    if (isPriorSession) {
      setCorrAnchor('prior_close');
      return;
    }
    for (let i = times.length - 1; i >= 0; i--) {
      if (times[i].startsWith(targetTime)) {
        chosenIdx = i;
        break;
      }
    }
    if (chosenIdx === -1) {
      chosenIdx = findClosestTimeIndex(times, targetTime);
    }
    if (chosenIdx === -1) chosenIdx = 0;
  } else if (mode === 'custom') {
    chosenIdx = findClosestTimeIndex(times, targetTime);
    if (chosenIdx === -1) chosenIdx = 0;
  }

  if (chosenIdx < 0 || chosenIdx >= times.length) chosenIdx = 0;

  corrAnchor.active = true;
  corrAnchor.mode = mode;
  corrAnchor.time = times[chosenIdx];
  corrAnchor.index = chosenIdx;
  corrAnchor.isOfficialPriorClose = isOfficialPriorClose;
  if (isOfficialPriorClose) {
    const offRef = getOfficialPriorClose(isNdx);
    corrAnchor.spotBase = offRef.spot;
    corrAnchor.volBase = offRef.vol;
  } else {
    corrAnchor.spotBase = spotRaw[chosenIdx];
    corrAnchor.volBase = volRaw[chosenIdx];
  }
  corrAnchor.targetDate = (mode === 'date_close') ? targetTime : null;

  const is1D = (currentCorrTf === '1D');
  const timeDisplay = is1D ? (corrAnchor.time.length > 10 ? corrAnchor.time.slice(11) : corrAnchor.time) : corrAnchor.time;
  let modePrefix = '';
  if (mode === 'close') modePrefix = 'Close: ';
  else if (mode === 'prior_close') modePrefix = 'Prior Close: ';
  else if (mode === 'date_close') modePrefix = 'Session Close: ';
  else if (mode === 'spot_low') modePrefix = `${assetLabel} Low: `;
  else if (mode === 'vol_high') modePrefix = `${volLabel} High: `;

  let timeLabel = isOfficialPriorClose ? '16:00' : timeDisplay;
  if (mode === 'date_close') {
    const dStr = (targetTime && targetTime.length >= 10) ? targetTime.slice(0, 10) : (corrAnchor.time.length >= 10 ? corrAnchor.time.slice(0, 10) : corrAnchor.time);
    timeLabel = `${dStr} 16:00`;
  }
  corrAnchor.label = `${modePrefix}${timeLabel} (${assetLabel}: ${corrAnchor.spotBase.toFixed(2)}, ${volLabel}: ${corrAnchor.volBase.toFixed(2)})`;

  updateAnchorUI();
  renderCorrelationChart(currentCorrMode, currentCorrTf);
}

function computeAnchoredCorrelation(spotRaw, volRaw, anchorIdx) {
  const len = spotRaw ? spotRaw.length : 0;
  const series = new Array(len).fill(null);
  if (!spotRaw || !volRaw || anchorIdx < 0 || anchorIdx >= len - 2) {
    return { series: series, latestCorr: null, count: 0 };
  }

  // Calculate stationary log returns for spot and vol: Δ ln(S) vs Δ ln(Vol)
  const sLog = [];
  const vLog = [];
  for (let i = 1; i < len; i++) {
    const sPrev = spotRaw[i - 1];
    const sCurr = spotRaw[i];
    const vPrev = volRaw[i - 1];
    const vCurr = volRaw[i];
    sLog.push((sPrev > 0 && sCurr > 0) ? Math.log(sCurr / sPrev) : 0);
    vLog.push((vPrev > 0 && vCurr > 0) ? Math.log(vCurr / vPrev) : 0);
  }

  let sumS = 0, sumV = 0, sumS2 = 0, sumV2 = 0, sumSV = 0;
  let count = 0;

  for (let i = anchorIdx; i < len - 1; i++) {
    const rs = sLog[i];
    const rv = vLog[i];
    sumS += rs;
    sumV += rv;
    sumS2 += rs * rs;
    sumV2 += rv * rv;
    sumSV += rs * rv;
    count++;

    // Suppress rendering during the first 10 bars post-anchor where statistical confidence is too low
    if (count > 10) {
      const meanS = sumS / count;
      const meanV = sumV / count;
      const varS = (sumS2 / count) - (meanS * meanS);
      const varV = (sumV2 / count) - (meanV * meanV);

      if (varS > 1e-12 && varV > 1e-12) {
        const cov = (sumSV / count) - (meanS * meanV);
        const r = cov / Math.sqrt(varS * varV);
        const clampedR = Math.max(-1.0, Math.min(1.0, r));
        series[i + 1] = Math.round(clampedR * 1000) / 1000;
      }
    }
  }

  let latestCorr = null;
  for (let i = len - 1; i >= anchorIdx; i--) {
    if (series[i] !== null && series[i] !== undefined) {
      latestCorr = series[i];
      break;
    }
  }

  return { series: series, latestCorr: latestCorr, count: count };
}

function syncCorrAnchorForTimeframe(tf) {
  if (!corrAnchor.active) return;
  if (corrAnchor.mode === 'daily_reset') {
    updateAnchorUI();
    return;
  }
  const isNdx = (currentAssetPair === 'NDX');
  const c = getCorrDataset(isNdx, tf);
  const times = c.times || [];
  if (!times || times.length === 0) return;

  const raw = getRawSpotVolSeries(c, isNdx);
  const spotRaw = raw.spot;
  const volRaw = raw.vol;

  let newIdx = -1;
  if (corrAnchor.mode === 'spot_low') {
    let minVal = Infinity;
    for (let i = 0; i < spotRaw.length; i++) {
      if (typeof spotRaw[i] === 'number' && !isNaN(spotRaw[i]) && spotRaw[i] < minVal) {
        minVal = spotRaw[i];
        newIdx = i;
      }
    }
  } else if (corrAnchor.mode === 'vol_high') {
    let maxVal = -Infinity;
    for (let i = 0; i < volRaw.length; i++) {
      if (typeof volRaw[i] === 'number' && !isNaN(volRaw[i]) && volRaw[i] > maxVal) {
        maxVal = volRaw[i];
        newIdx = i;
      }
    }
  } else if (corrAnchor.mode === 'close') {
    newIdx = times.length - 1;
  } else if (corrAnchor.mode === 'prior_close') {
    const offRef = getOfficialPriorClose(isNdx);
    if (tf === '1D') {
      newIdx = 0;
    } else {
      const latestDate = times[times.length - 1].slice(0, 10);
      for (let i = times.length - 1; i >= 0; i--) {
        if (times[i].slice(0, 10) < latestDate) {
          newIdx = i;
          break;
        }
      }
      if (newIdx === -1) newIdx = 0;
    }
    if (offRef && offRef.spot && offRef.vol) {
      corrAnchor.isOfficialPriorClose = true;
      corrAnchor.spotBase = offRef.spot;
      corrAnchor.volBase = offRef.vol;
    }
  } else if (corrAnchor.mode === 'date_close' && corrAnchor.targetDate) {
    for (let i = times.length - 1; i >= 0; i--) {
      if (times[i].startsWith(corrAnchor.targetDate)) {
        newIdx = i;
        break;
      }
    }
    if (newIdx === -1) newIdx = findClosestTimeIndex(times, corrAnchor.targetDate);
    if (newIdx === -1) newIdx = 0;
  } else if (corrAnchor.time) {
    newIdx = findClosestTimeIndex(times, corrAnchor.time);
  }

  if (newIdx < 0 || newIdx >= times.length) newIdx = 0;

  corrAnchor.index = newIdx;
  corrAnchor.time = times[newIdx];
  if (!corrAnchor.isOfficialPriorClose) {
    if (spotRaw[newIdx] !== undefined) corrAnchor.spotBase = spotRaw[newIdx];
    if (volRaw[newIdx] !== undefined) corrAnchor.volBase = volRaw[newIdx];
  }

  const assetLabel = isNdx ? 'NDX' : 'SPX';
  const volLabel = isNdx ? 'VXN' : 'VIX';
  const timeDisplay = (tf === '1D') ? (corrAnchor.time.length > 10 ? corrAnchor.time.slice(11) : corrAnchor.time) : corrAnchor.time;
  let modePrefix = '';
  if (corrAnchor.mode === 'close') modePrefix = 'Close: ';
  else if (corrAnchor.mode === 'prior_close') modePrefix = 'Prior Close: ';
  else if (corrAnchor.mode === 'daily_reset') modePrefix = 'Daily Reset: ';
  else if (corrAnchor.mode === 'date_close') modePrefix = 'Session Close: ';
  else if (corrAnchor.mode === 'spot_low') modePrefix = `${assetLabel} Low: `;
  else if (corrAnchor.mode === 'vol_high') modePrefix = `${volLabel} High: `;

  let timeLabel = corrAnchor.isOfficialPriorClose ? '16:00' : timeDisplay;
  if (corrAnchor.mode === 'date_close') {
    const dStr = corrAnchor.targetDate || (corrAnchor.time.length >= 10 ? corrAnchor.time.slice(0, 10) : corrAnchor.time);
    timeLabel = `${dStr} 16:00`;
  }
  corrAnchor.label = `${modePrefix}${timeLabel} (${assetLabel}: ${corrAnchor.spotBase ? corrAnchor.spotBase.toFixed(2) : '-'}, ${volLabel}: ${corrAnchor.volBase ? corrAnchor.volBase.toFixed(2) : '-'})`;

  updateAnchorUI();
}

function harmonizeIntradayWithSettlements(c, isNdx, targetTf = currentCorrTf) {
  const rawTimes = (c && Array.isArray(c.times)) ? c.times : [];
  const raw = getRawSpotVolSeries(c, isNdx);
  const rawSpot = Array.isArray(raw.spot) ? raw.spot : [];
  const rawVol = Array.isArray(raw.vol) ? raw.vol : [];
  const rawSpotPct = (c && (isNdx ? (c.ndx_pct || c.spx_pct) : c.spx_pct)) || [];
  const rawVolPt = (c && (isNdx ? (c.vxn_pt || c.vix_pt) : c.vix_pt)) || [];

  const isGthActive = (!isNdx && (Boolean(c && Array.isArray(c.is_gth) && c.is_gth.length > 0) || isGthChartActive(targetTf)));
  const officialCloses = {};
  let dailyDatesList = [];
  const corrSrc = isNdx
    ? (cachedBootstrap && cachedBootstrap.ndx && cachedBootstrap.ndx.intraday_correlation)
    : (cachedBootstrap && cachedBootstrap.intraday_correlation);
  if (corrSrc) {
    const dailyDs = corrSrc['MAX'] || corrSrc['1Y'] || corrSrc['YTD'];
    if (dailyDs && dailyDs.dates && dailyDs.dates.length > 0) {
      dailyDatesList = dailyDs.dates;
      const dSpot = isNdx ? (dailyDs.ndx_raw || dailyDs.spot_raw) : (dailyDs.spx_raw || dailyDs.spot_raw);
      const dVol = isNdx ? (dailyDs.vxn_raw || dailyDs.vol_raw) : (dailyDs.vix_raw || dailyDs.vol_raw);
      for (let j = 0; j < dailyDatesList.length; j++) {
        if (dSpot && dSpot[j] !== undefined && dVol && dVol[j] !== undefined) {
          officialCloses[dailyDatesList[j]] = { spot: dSpot[j], vol: dVol[j] };
        }
      }
    }
  }

  if (rawTimes.length === 0) {
    return {
      times: rawTimes,
      spotRaw: rawSpot,
      volRaw: rawVol,
      baseSpotPct: rawSpotPct,
      baseVolPt: rawVolPt,
      settlementMap: {},
      settledDays: {},
      officialCloses: officialCloses,
      dailyDatesList: dailyDatesList,
      isGthActive: isGthActive
    };
  }

  const rawDayMap = {};
  for (let i = 0; i < rawTimes.length; i++) {
    const dStr = (rawTimes[i] || '').slice(0, 10);
    if (!rawDayMap[dStr]) rawDayMap[dStr] = [];
    rawDayMap[dStr].push(i);
  }
  const days = Object.keys(rawDayMap);

  const isHistoricalView = Boolean(cachedBootstrap && cachedBootstrap.is_historical);
  const liveState = (!isHistoricalView && currentViewMode === 'live' && lastLiveUpdatePayload) ? lastLiveUpdatePayload : cachedBootstrap;
  const curSessDate = liveState ? (liveState.session_date || '') : '';
  const isLiveRth = Boolean(!isHistoricalView && liveState && liveState.is_rth_active === true);
  const isLiveGth = Boolean(!isHistoricalView && liveState && (liveState.session_status === 'GTH_ACTIVE' || (liveState.gth && liveState.gth.is_gth_active === true)));
  const isPreMarketToday = Boolean(!isHistoricalView && liveState && liveState.session_status === 'PRE_MARKET');

  function isDaySessionCompleted(d, dIndices) {
    if (!d || !dIndices || dIndices.length === 0) return false;
    if (isHistoricalView) return true;
    const lastBar = rawTimes[dIndices[dIndices.length - 1]];
    const isDailyBar = Boolean(lastBar && lastBar.length === 10);
    const hhmm = lastBar ? lastBar.slice(11, 16) : '';
    const dayK = days.indexOf(d);

    if (isDailyBar) {
      if ((curSessDate && d < curSessDate) || (dayK >= 0 && dayK < days.length - 1)) {
        return true;
      }
      if (isLiveRth || (isGthActive && isLiveGth) || (isPreMarketToday && curSessDate && d === curSessDate)) {
        return false;
      }
      return true;
    }

    if (curSessDate && d < curSessDate) {
      return hhmm >= '15:30' || Boolean(officialCloses[d]);
    }
    if (dayK >= 0 && dayK < days.length - 1) {
      return hhmm >= '15:30' || Boolean(officialCloses[d]);
    }
    if (isLiveRth) return false;
    if (isGthActive && isLiveGth) return false;
    if (isPreMarketToday && curSessDate && d === curSessDate) return false;
    return hhmm >= '15:30' || Boolean(officialCloses[d]);
  }

  const latestDay = days[days.length - 1];
  const latestDayIndices = rawDayMap[latestDay];
  const latestDayCompleted = isDaySessionCompleted(latestDay, latestDayIndices);

  const refClosesObj = (cachedBootstrap && cachedBootstrap.reference_closes) ? cachedBootstrap.reference_closes : null;
  const refDate = refClosesObj && refClosesObj.date ? refClosesObj.date : null;
  const seedOfficialCloseFromBootstrap = (targetDate) => {
    if (!targetDate || officialCloses[targetDate]) return;
    if (!refClosesObj || refDate !== targetDate) return;
    const refSpot = isNdx
      ? (refClosesObj.ndx ?? (cachedBootstrap.ndx && cachedBootstrap.ndx.market ? cachedBootstrap.ndx.market.current : null))
      : (refClosesObj.spx ?? (cachedBootstrap.market && cachedBootstrap.market.spx ? cachedBootstrap.market.spx.current : null));
    const refVol = isNdx
      ? (refClosesObj.vxn ?? (cachedBootstrap.ndx && cachedBootstrap.ndx.market && cachedBootstrap.ndx.market.vxn ? cachedBootstrap.ndx.market.vxn.current : null))
      : (refClosesObj.vix ?? (cachedBootstrap.market && cachedBootstrap.market.vix ? cachedBootstrap.market.vix.current : null));
    if (refSpot && refVol) {
      officialCloses[targetDate] = { spot: refSpot, vol: refVol };
      if (!dailyDatesList.includes(targetDate)) {
        dailyDatesList = dailyDatesList.concat([targetDate]).sort();
      }
    }
  };

  if (refDate && (refDate !== latestDay || latestDayCompleted)) {
    seedOfficialCloseFromBootstrap(refDate);
  }

  if (latestDayCompleted) {
    seedOfficialCloseFromBootstrap(latestDay);
  } else {
    delete officialCloses[latestDay];
  }

  // Recover exact unanchored horizon baseline (sBase, vBase) so harmonized 16:00 bars stay mathematically consistent
  let sBase = null;
  let vBase = null;
  for (let i = 0; i < rawTimes.length; i++) {
    if (sBase === null && typeof rawSpot[i] === 'number' && rawSpot[i] > 0) {
      const p0 = (typeof rawSpotPct[i] === 'number' && !isNaN(rawSpotPct[i])) ? rawSpotPct[i] : 0;
      const denom = 1.0 + p0 / 100.0;
      sBase = denom > 0.01 ? (rawSpot[i] / denom) : rawSpot[i];
    }
    if (vBase === null && typeof rawVol[i] === 'number' && !isNaN(rawVol[i])) {
      const vp0 = (typeof rawVolPt[i] === 'number' && !isNaN(rawVolPt[i])) ? rawVolPt[i] : 0;
      vBase = rawVol[i] - vp0;
    }
    if (sBase !== null && vBase !== null) break;
  }

  const outTimes = [];
  const outSpotRaw = [];
  const outVolRaw = [];
  const outSpotPct = [];
  const outVolPt = [];
  const settlementMap = {};
  const settledDays = {};
  const isDailyHorizon = Boolean(rawTimes[0] && rawTimes[0].length === 10);

  for (let k = 0; k < days.length; k++) {
    const d = days[k];
    const indices = rawDayMap[d];
    const isCompleted = isDaySessionCompleted(d, indices);
    settledDays[d] = Boolean(isCompleted);

    for (let j = 0; j < indices.length; j++) {
      const idx = indices[j];
      outTimes.push(rawTimes[idx]);
      outSpotRaw.push(rawSpot[idx]);
      outVolRaw.push(rawVol[idx]);
      outSpotPct.push(typeof rawSpotPct[idx] === 'number' ? rawSpotPct[idx] : 0);
      outVolPt.push(typeof rawVolPt[idx] === 'number' ? rawVolPt[idx] : 0);
    }

    const offSettle = officialCloses[d];
    if (!isDailyHorizon && !isGthActive && isCompleted && offSettle && offSettle.spot && offSettle.vol) {
      const s = offSettle.spot;
      const v = offSettle.vol;
      const sPct = (sBase && sBase > 0) ? Math.round(((s - sBase) / sBase * 100.0) * 10000) / 10000 : 0;
      const vPt = (vBase !== null) ? Math.round((v - vBase) * 10000) / 10000 : 0;
      const lastRawTime = rawTimes[indices[indices.length - 1]] || '';
      const has1600 = (lastRawTime.slice(11, 16) >= '16:00');

      if (!has1600) {
        const settleTime = `${d} 16:00`;
        outTimes.push(settleTime);
        outSpotRaw.push(s);
        outVolRaw.push(v);
        outSpotPct.push(sPct);
        outVolPt.push(vPt);
        settlementMap[settleTime] = true;
      } else {
        const lastOutIdx = outTimes.length - 1;
        outSpotRaw[lastOutIdx] = s;
        outVolRaw[lastOutIdx] = v;
        outSpotPct[lastOutIdx] = sPct;
        outVolPt[lastOutIdx] = vPt;
        settlementMap[outTimes[lastOutIdx]] = true;
      }
    } else if (isDailyHorizon && isCompleted && offSettle && offSettle.spot && offSettle.vol) {
      const lastOutIdx = outTimes.length - 1;
      settlementMap[outTimes[lastOutIdx]] = true;
    }
  }

  return {
    times: outTimes,
    spotRaw: outSpotRaw,
    volRaw: outVolRaw,
    baseSpotPct: outSpotPct,
    baseVolPt: outVolPt,
    settlementMap: settlementMap,
    settledDays: settledDays,
    officialCloses: officialCloses,
    dailyDatesList: dailyDatesList,
    isGthActive: isGthActive
  };
}

function buildRollingDailyBetaMap(isNdx, windowDays = 60) {
  const betaMap = {};
  const fvBoot = isNdx
    ? (cachedBootstrap && cachedBootstrap.ndx && cachedBootstrap.ndx.fair_vix)
    : (cachedBootstrap && cachedBootstrap.fair_vix);
  const fvParams = (fvBoot && fvBoot.daily_params) ? fvBoot.daily_params : {};

  const corrSrc = isNdx
    ? (cachedBootstrap && cachedBootstrap.ndx && cachedBootstrap.ndx.intraday_correlation)
    : (cachedBootstrap && cachedBootstrap.intraday_correlation);
  if (!corrSrc) return betaMap;
  const ds = corrSrc['MAX'] || corrSrc['1Y'] || corrSrc['YTD'];
  if (!ds || !Array.isArray(ds.dates) || ds.dates.length < 2) return betaMap;

  const dates = ds.dates;
  const sArr = isNdx ? (ds.ndx_raw || ds.spot_raw || []) : (ds.spx_raw || ds.spot_raw || []);
  const vArr = isNdx ? (ds.vxn_raw || ds.vol_raw || []) : (ds.vix_raw || ds.vol_raw || []);
  const fallback = getActiveBetaAndIntercept(isNdx);

  const dx = [null];
  const dy = [null];
  for (let i = 1; i < dates.length; i++) {
    const s0 = sArr[i - 1], s1 = sArr[i];
    const v0 = vArr[i - 1], v1 = vArr[i];
    if (typeof s0 === 'number' && typeof s1 === 'number' && s0 > 0 && typeof v0 === 'number' && typeof v1 === 'number') {
      dx.push((s1 - s0) / s0 * 100.0);
      dy.push(v1 - v0);
    } else {
      dx.push(null);
      dy.push(null);
    }
  }

  for (let k = 0; k < dates.length; k++) {
    const dStr = dates[k];
    const fp = fvParams[dStr];
    if (fp && typeof fp.beta_slope === 'number' && typeof fp.beta_intercept === 'number') {
      betaMap[dStr] = { slope: fp.beta_slope, intercept: fp.beta_intercept, beta: Math.abs(fp.beta_slope) };
      continue;
    }
    const startIdx = Math.max(1, k - windowDays);
    let n = 0, sumX = 0, sumY = 0, sumXX = 0, sumXY = 0;
    for (let j = startIdx; j < k; j++) {
      const xj = dx[j], yj = dy[j];
      if (xj !== null && yj !== null && !isNaN(xj) && !isNaN(yj)) {
        n++;
        sumX += xj;
        sumY += yj;
        sumXX += xj * xj;
        sumXY += xj * yj;
      }
    }
    if (n >= 15) {
      const meanX = sumX / n;
      const meanY = sumY / n;
      const varX = sumXX - n * meanX * meanX;
      if (varX > 1e-6) {
        const rawSlope = (sumXY - n * meanX * meanY) / varX;
        const slope = Math.max(-5.0, Math.min(-0.3, rawSlope));
        const intercept = meanY - slope * meanX;
        betaMap[dates[k]] = { slope, intercept, beta: Math.abs(slope) };
        continue;
      }
    }
    betaMap[dates[k]] = {
      slope: fallback.rawSlope,
      intercept: fallback.rawIntercept,
      beta: fallback.beta
    };
  }
  return betaMap;
}

function computeAnchoredSeries(c, isNdx, targetTf = currentCorrTf) {
  const h = harmonizeIntradayWithSettlements(c, isNdx, targetTf);
  const times = h.times;
  const spotRaw = h.spotRaw;
  const volRaw = h.volRaw;

  if (!corrAnchor.active || times.length === 0) {
    return {
      times: times,
      spotPct: h.baseSpotPct,
      volPt: h.baseVolPt,
      spotRaw: spotRaw,
      volRaw: volRaw,
      settlementMap: h.settlementMap,
      settledDays: h.settledDays,
      isAnchored: false,
      anchorIdx: -1,
      anchorTime: null,
      anchoredCorr: null,
      latestAnchoredCorr: null,
      returnCount: 0
    };
  }

  // Daily Reset Anchor Mode: each day anchored to its prior official close
  if (corrAnchor.mode === 'daily_reset') {
    const isGthActive = h.isGthActive;
    const officialCloses = h.officialCloses;
    const dailyDatesList = h.dailyDatesList;
    const settlementMap = h.settlementMap;
    const settledDays = h.settledDays;

    const rawDayMap = {};
    for (let i = 0; i < times.length; i++) {
      const dStr = times[i].slice(0, 10);
      if (!rawDayMap[dStr]) rawDayMap[dStr] = [];
      rawDayMap[dStr].push(i);
    }
    const days = Object.keys(rawDayMap);
    const latestDay = days[days.length - 1];

    // Determine prior close anchor for each day
    const gthSessionDate = (cachedBootstrap && cachedBootstrap.gth) ? cachedBootstrap.gth.session_date : null;
    const hasGthRef = Boolean(isGthActive && cachedBootstrap && cachedBootstrap.gth && cachedBootstrap.gth.ref_spx && cachedBootstrap.gth.ref_vix);
    const dayPriorCloses = {};
    for (let k = 0; k < days.length; k++) {
      const d = days[k];
      if (hasGthRef && gthSessionDate && d === gthSessionDate) {
        dayPriorCloses[d] = {
          spot: cachedBootstrap.gth.ref_spx,
          vol: cachedBootstrap.gth.ref_vix
        };
      } else if (k > 0) {
        const prevDay = days[k - 1];
        if (officialCloses[prevDay] && officialCloses[prevDay].spot && officialCloses[prevDay].vol) {
          dayPriorCloses[d] = {
            spot: officialCloses[prevDay].spot,
            vol: officialCloses[prevDay].vol
          };
        } else {
          const prevIndices = rawDayMap[prevDay];
          const lastIdx = prevIndices[prevIndices.length - 1];
          dayPriorCloses[d] = {
            spot: spotRaw[lastIdx],
            vol: volRaw[lastIdx]
          };
        }
      } else {
        // Day 0: look up latest official close strictly prior to d
        let refSpot = null;
        let refVol = null;
        for (let j = dailyDatesList.length - 1; j >= 0; j--) {
          if (dailyDatesList[j] < d) {
            const entry = officialCloses[dailyDatesList[j]];
            if (entry) {
              refSpot = entry.spot;
              refVol = entry.vol;
              break;
            }
          }
        }
        if (!refSpot || !refVol) {
          const firstIdx = rawDayMap[d][0];
          refSpot = spotRaw[firstIdx];
          refVol = volRaw[firstIdx];
        }
        dayPriorCloses[d] = { spot: refSpot, vol: refVol };
      }
    }

    const isLongDailyReset = ['3M', '6M', 'YTD', '1Y', 'MAX'].includes(targetTf);
    if (isLongDailyReset) {
      const rollingBetaMap = buildRollingDailyBetaMap(isNdx, 60);
      const fallbackModel = getActiveBetaAndIntercept(isNdx);
      const dailyDates = [];
      const dailySpotPct = [];
      const dailyVolPt = [];
      const dailySpotRaw = [];
      const dailyVolRaw = [];
      const dailyResids = [];
      const dailyBetas = [];
      const dailyIntercepts = [];
      const dayMap = {};

      for (let k = 0; k < days.length; k++) {
        const d = days[k];
        const indices = rawDayMap[d];
        const termIdx = indices[indices.length - 1];
        const ref = dayPriorCloses[d];
        const s0 = ref.spot;
        const v0 = ref.vol;
        const s = spotRaw[termIdx];
        const v = volRaw[termIdx];
        if (typeof s !== 'number' || isNaN(s) || typeof v !== 'number' || isNaN(v)) continue;

        const sPct = (s0 > 0) ? Math.round(((s - s0) / s0 * 100.0) * 10000) / 10000 : 0;
        const vPt = Math.round((v - v0) * 10000) / 10000;
        const m = rollingBetaMap[d] || { slope: fallbackModel.rawSlope, intercept: fallbackModel.rawIntercept, beta: fallbackModel.beta };
        const r = Math.round((vPt - (m.intercept + m.slope * sPct)) * 10000) / 10000;

        dayMap[d] = [dailyDates.length];
        dailyDates.push(d);
        dailySpotPct.push(sPct);
        dailyVolPt.push(vPt);
        dailySpotRaw.push(s);
        dailyVolRaw.push(v);
        dailyResids.push(r);
        dailyBetas.push(Number(m.beta.toFixed(2)));
        dailyIntercepts.push(m.intercept);
      }

      const lastSpot = dayPriorCloses[latestDay] ? dayPriorCloses[latestDay].spot : (dailySpotRaw[dailySpotRaw.length - 1] || 1);
      const lastVol = dayPriorCloses[latestDay] ? dayPriorCloses[latestDay].vol : (dailyVolRaw[dailyVolRaw.length - 1] || 20);
      return {
        times: dailyDates,
        spotPct: dailySpotPct,
        volPt: dailyVolPt,
        spotRaw: dailySpotRaw,
        volRaw: dailyVolRaw,
        dailyResids: dailyResids,
        dailyBetas: dailyBetas,
        dailyIntercepts: dailyIntercepts,
        isAnchored: true,
        isDailyReset: true,
        isLongDailyReset: true,
        dayMap: dayMap,
        days: dailyDates,
        settlementMap: settlementMap,
        settledDays: settledDays,
        dayPriorCloses: dayPriorCloses,
        anchorIdx: dailyDates.length > 0 ? dailyDates.length - 1 : 0,
        anchorTime: dailyDates.length > 0 ? dailyDates[dailyDates.length - 1] : null,
        s0: lastSpot,
        v0: lastVol,
        anchoredCorr: null,
        latestAnchoredCorr: null,
        returnCount: dailyDates.length
      };
    }

    const outTimes = [];
    const outSpotPct = [];
    const outVolPt = [];
    const outSpotRaw = [];
    const outVolRaw = [];
    const dayMap = {};
    const sessionStartTimes = [];

    for (let k = 0; k < days.length; k++) {
      const d = days[k];
      const indices = rawDayMap[d];
      const ref = dayPriorCloses[d];
      const s0 = ref.spot;
      const v0 = ref.vol;

      const dayIndices = [];
      sessionStartTimes.push(times[indices[0]]);

      for (let j = 0; j < indices.length; j++) {
        const idx = indices[j];
        const s = spotRaw[idx];
        const v = volRaw[idx];
        const sPct = (s0 > 0 && typeof s === 'number') ? Math.round(((s - s0) / s0 * 100.0) * 10000) / 10000 : 0;
        const vPt = (typeof v === 'number') ? Math.round((v - v0) * 10000) / 10000 : 0;

        dayIndices.push(outTimes.length);
        outTimes.push(times[idx]);
        outSpotPct.push(sPct);
        outVolPt.push(vPt);
        outSpotRaw.push(s);
        outVolRaw.push(v);
      }

      dayMap[d] = dayIndices;
    }

    const latestIndices = dayMap[latestDay];
    const latestAnchorIdx = latestIndices[0];

    return {
      times: outTimes,
      spotPct: outSpotPct,
      volPt: outVolPt,
      spotRaw: outSpotRaw,
      volRaw: outVolRaw,
      isAnchored: true,
      isDailyReset: true,
      dayMap: dayMap,
      days: days,
      settlementMap: settlementMap,
      settledDays: settledDays,
      anchorIdx: latestAnchorIdx >= 0 ? latestAnchorIdx : 0,
      anchorTime: outTimes[latestAnchorIdx],
      sessionStartTimes: sessionStartTimes,
      dayPriorCloses: dayPriorCloses,
      s0: dayPriorCloses[latestDay].spot,
      v0: dayPriorCloses[latestDay].vol,
      anchoredCorr: null,
      latestAnchoredCorr: null,
      returnCount: latestIndices.length
    };
  }

  // Ensure index is valid and in sync for this specific dataset
  let idx = corrAnchor.index;
  if (idx < 0 || idx >= times.length || (corrAnchor.time && times[idx] !== corrAnchor.time)) {
    if (corrAnchor.mode === 'spot_low') {
      let minVal = Infinity;
      for (let i = 0; i < spotRaw.length; i++) {
        if (typeof spotRaw[i] === 'number' && !isNaN(spotRaw[i]) && spotRaw[i] < minVal) {
          minVal = spotRaw[i];
          idx = i;
        }
      }
    } else if (corrAnchor.mode === 'vol_high') {
      let maxVal = -Infinity;
      for (let i = 0; i < volRaw.length; i++) {
        if (typeof volRaw[i] === 'number' && !isNaN(volRaw[i]) && volRaw[i] > maxVal) {
          maxVal = volRaw[i];
          idx = i;
        }
      }
    } else if (corrAnchor.mode === 'close') {
      idx = times.length - 1;
    } else if (corrAnchor.mode === 'prior_close') {
      if (currentCorrTf === '1D') {
        idx = 0;
      } else {
        const latestDate = times[times.length - 1].slice(0, 10);
        for (let i = times.length - 1; i >= 0; i--) {
          if (times[i].slice(0, 10) < latestDate) {
            idx = i;
            break;
          }
        }
        if (idx === -1) idx = 0;
      }
      const offRef = getOfficialPriorClose(isNdx);
      if (offRef && offRef.spot && offRef.vol) {
        corrAnchor.isOfficialPriorClose = true;
        corrAnchor.spotBase = offRef.spot;
        corrAnchor.volBase = offRef.vol;
      }
    } else if (corrAnchor.time) {
      idx = findClosestTimeIndex(times, corrAnchor.time);
    }
    if (idx < 0 || idx >= times.length) idx = 0;
    corrAnchor.index = idx;
    corrAnchor.time = times[idx];
    if (!corrAnchor.isOfficialPriorClose) {
      if (spotRaw[idx] !== undefined) corrAnchor.spotBase = spotRaw[idx];
      if (volRaw[idx] !== undefined) corrAnchor.volBase = volRaw[idx];
    }
  }
  const s0 = (corrAnchor.mode === 'prior_close' && corrAnchor.isOfficialPriorClose && corrAnchor.spotBase)
    ? corrAnchor.spotBase
    : spotRaw[idx];
  const v0 = (corrAnchor.mode === 'prior_close' && corrAnchor.isOfficialPriorClose && corrAnchor.volBase)
    ? corrAnchor.volBase
    : volRaw[idx];

  const anchoredSpotPct = spotRaw.map(s => (s0 > 0 ? Math.round(((s - s0) / s0 * 100.0) * 10000) / 10000 : 0));
  const anchoredVolPt = volRaw.map(v => Math.round((v - v0) * 10000) / 10000);

  // Compute post-anchor expanding Pearson correlation on log returns strictly from anchorIdx to latest
  const corrRes = computeAnchoredCorrelation(spotRaw, volRaw, idx);

  return {
    times: times,
    spotPct: anchoredSpotPct,
    volPt: anchoredVolPt,
    spotRaw: spotRaw,
    volRaw: volRaw,
    settlementMap: h.settlementMap,
    settledDays: h.settledDays,
    isAnchored: true,
    anchorIdx: idx,
    anchorTime: times[idx],
    s0: s0,
    v0: v0,
    anchoredCorr: corrRes.series,
    latestAnchoredCorr: corrRes.latestCorr,
    returnCount: corrRes.count
  };
}

function evaluateRecoveryLeader(anchoredSeries, isNdx) {
  if (!anchoredSeries.isAnchored || anchoredSeries.anchorIdx < 0) {
    return null;
  }

  const { times, spotPct, volPt, spotRaw, volRaw, anchorIdx, s0, v0 } = anchoredSeries;
  const len = times.length;
  const assetLabel = isNdx ? 'NDX' : 'SPX';
  const volLabel = isNdx ? 'VXN' : 'VIX';
  const thresh = isNdx ? currentNdxThreshold : currentThreshold;

  if (anchoredSeries.isLongDailyReset && len > 0) {
    const lastIdx = len - 1;
    const spotNetPct = spotPct[lastIdx] || 0;
    const volNetPt = volPt[lastIdx] || 0;
    const spotNetPts = (typeof spotRaw[lastIdx] === 'number' && s0) ? (spotRaw[lastIdx] - s0) : 0;
    const netResid = (Array.isArray(anchoredSeries.dailyResids) && typeof anchoredSeries.dailyResids[lastIdx] === 'number')
      ? anchoredSeries.dailyResids[lastIdx]
      : 0;
    const settledDays = anchoredSeries.settledDays || {};
    let alertCount = 0;
    for (let i = 0; i < len; i++) {
      if (settledDays[times[i]] && anchoredSeries.dailyResids[i] >= thresh) alertCount++;
    }
    const isAlert = netResid >= thresh;
    const isCrush = netResid <= -thresh;
    return {
      isLatest: false,
      elapsedStr: `${len}d Scanner`,
      spotNetPct: spotNetPct,
      spotNetPts: spotNetPts,
      volNetPt: volNetPt,
      netResid: netResid,
      residSign: netResid >= 0 ? '+' : '',
      residStatus: isAlert ? 'OVERVIX ALERT' : (isCrush ? 'VOL CRUSH' : 'NORMAL'),
      residBadgeClass: isAlert
        ? 'bg-rose-950 text-rose-300 border border-rose-800 animate-pulse'
        : (isCrush ? 'bg-cyan-950 text-cyan-300 border border-cyan-800' : 'bg-emerald-950 text-emerald-300 border border-emerald-800'),
      residColor: isAlert ? 'text-rose-400' : (isCrush ? 'text-cyan-400' : 'text-emerald-400'),
      badgeClass: 'bg-cyan-950/80 text-cyan-300 border border-cyan-800',
      tag: `${alertCount} ALERT CLOSE${alertCount === 1 ? '' : 'S'}`,
      summary: `Causal rolling 60D β daily scanner across ${len} sessions (${alertCount} settled ${isNdx ? 'Over-VXN' : 'Overvix'} alert close${alertCount === 1 ? '' : 's'}).`,
      anchorTime: times[lastIdx]
    };
  }

  if (anchorIdx >= len - 1) {
    return {
      isLatest: true,
      elapsedStr: '0m',
      spotNetPct: 0,
      spotNetPts: 0,
      volNetPt: 0,
      netResid: 0,
      residSign: '',
      residStatus: 'AT ANCHOR',
      residBadgeClass: 'bg-slate-800 text-slate-400 border-slate-700',
      residColor: 'text-slate-400',
      badgeClass: 'bg-slate-800 text-slate-300 border-slate-700',
      tag: 'ANCHOR AT LATEST BAR',
      summary: 'Anchor set at the latest bar. Monitoring incoming recovery ticks...'
    };
  }

  const lastIdx = len - 1;
  const elapsedBars = lastIdx - anchorIdx;
  const barMinutes = (['5D', '10D', '1M'].includes(currentCorrTf) ? 5 : 1);
  const elapsedMinutes = elapsedBars * barMinutes;
  const hours = Math.floor(elapsedMinutes / 60);
  const mins = elapsedMinutes % 60;
  const elapsedStr = (currentCorrTf === '1D' || anchoredSeries.isDailyReset) 
    ? (hours > 0 ? `${hours}h ${mins}m` : `${mins}m`) 
    : `${elapsedBars} bars`;

  const spotNetPct = spotPct[lastIdx];
  const volNetPt = volPt[lastIdx];
  const spotNetPts = spotRaw[lastIdx] - s0;

  // Scan post-anchor bars [anchorIdx .. lastIdx] for first meaningful recovery turning points:
  let spotTurnIdx = -1;
  let volTurnIdx = -1;

  for (let i = anchorIdx + 1; i <= lastIdx; i++) {
    if (spotTurnIdx === -1 && spotPct[i] >= 0.25) {
      spotTurnIdx = i;
    }
    if (volTurnIdx === -1 && volPt[i] <= -0.50) {
      volTurnIdx = i;
    }
  }

  let maxSpotPct = -Infinity;
  let minVolPt = Infinity;

  for (let i = anchorIdx; i <= lastIdx; i++) {
    if (spotPct[i] > maxSpotPct) maxSpotPct = spotPct[i];
    if (volPt[i] < minVolPt) minVolPt = volPt[i];
  }

  let tag = "";
  let badgeClass = "";
  let summary = "";

  const spotRecovering = (spotNetPct > 0.15 || maxSpotPct >= 0.35);
  const volCrushing = (volNetPt < -0.30 || minVolPt <= -0.60);

  if (volTurnIdx !== -1 && (spotTurnIdx === -1 || volTurnIdx < spotTurnIdx)) {
    const leadMins = (spotTurnIdx !== -1) ? (spotTurnIdx - volTurnIdx) : (lastIdx - volTurnIdx);
    tag = `${volLabel} CRUSH LEADING RECOVERY`;
    badgeClass = "bg-emerald-950 text-emerald-400 border border-emerald-800";
    const leadTimeStr = (currentCorrTf === '1D') ? `${leadMins}m` : `${leadMins} bars`;
    summary = `${volLabel} crushed first (${volNetPt >= 0 ? '+' : ''}${volNetPt.toFixed(2)} pts) leading by ~${leadTimeStr} before ${assetLabel} rallied (${spotNetPct >= 0 ? '+' : ''}${spotNetPct.toFixed(2)}%).`;
  } else if (spotTurnIdx !== -1 && (volTurnIdx === -1 || spotTurnIdx < volTurnIdx)) {
    const leadMins = (volTurnIdx !== -1) ? (volTurnIdx - spotTurnIdx) : (lastIdx - spotTurnIdx);
    tag = `${assetLabel} LEADING (VOL STICKY)`;
    badgeClass = "bg-cyan-950 text-cyan-400 border border-cyan-800";
    const leadTimeStr = (currentCorrTf === '1D') ? `${leadMins}m` : `${leadMins} bars`;
    summary = `${assetLabel} rebounded first (${spotNetPct >= 0 ? '+' : ''}${spotNetPct.toFixed(2)}%) by ~${leadTimeStr} while ${volLabel} remained sticky (${volNetPt >= 0 ? '+' : ''}${volNetPt.toFixed(2)} pts).`;
  } else if (spotRecovering && volCrushing) {
    tag = "SYNCHRONOUS RECOVERY";
    badgeClass = "bg-purple-950 text-purple-300 border border-purple-800";
    summary = `${assetLabel} and ${volLabel} recovering concurrently in lockstep (${assetLabel}: ${spotNetPct >= 0 ? '+' : ''}${spotNetPct.toFixed(2)}%, ${volLabel}: ${volNetPt >= 0 ? '+' : ''}${volNetPt.toFixed(2)} pts).`;
  } else if (spotNetPct < -0.20 && volNetPt > 0.30) {
    tag = "FLUSH CONTINUATION";
    badgeClass = "bg-rose-950 text-rose-400 border border-rose-800";
    summary = `Selling pressure continued post-anchor: ${assetLabel} ${spotNetPct.toFixed(2)}%, ${volLabel} +${volNetPt.toFixed(2)} pts.`;
  } else {
    tag = "CONSOLIDATION POST-ANCHOR";
    badgeClass = "bg-slate-800 text-slate-300 border border-slate-700";
    summary = `Mild fluctuations since anchor: ${assetLabel} ${spotNetPct >= 0 ? '+' : ''}${spotNetPct.toFixed(2)}%, ${volLabel} ${volNetPt >= 0 ? '+' : ''}${volNetPt.toFixed(2)} pts.`;
  }

  // Evaluate Post-Anchor Instantaneous Overvix Residual strictly from anchor point to latest bar
  const { beta, rawIntercept } = getActiveBetaAndIntercept(isNdx);
  // When anchored to Prior Close or Daily Reset, include the model intercept (alpha) to match the official session Overvix residual
  const alpha = (corrAnchor.mode === 'prior_close' || corrAnchor.mode === 'daily_reset') ? rawIntercept : 0;
  const netResid = volNetPt - alpha + beta * spotNetPct;
  let residStatus = "NORMAL";
  let residBadgeClass = "bg-emerald-950 text-emerald-300 border border-emerald-800";
  let residColor = "text-emerald-400";
  let residSummaryPart = "";

  if (anchoredSeries.isDailyReset) {
    tag = "ACTIVE SESSION";
    badgeClass = "bg-cyan-950/80 text-cyan-300 border border-cyan-800";
  }

  if (netResid >= thresh) {
    residStatus = "OVERVIX ALERT";
    residBadgeClass = "bg-rose-950 text-rose-300 border border-rose-800 animate-pulse";
    residColor = "text-rose-400";
    residSummaryPart = ` Overvix residual is elevated (+${netResid.toFixed(2)} pts), signaling persistent hedging pressure despite spot recovery.`;
  } else if (netResid <= -thresh) {
    residStatus = "VOL CRUSH";
    residBadgeClass = "bg-cyan-950 text-cyan-300 border border-cyan-800";
    residColor = "text-cyan-400";
    residSummaryPart = ` Volatility experienced an outsized crush (${netResid.toFixed(2)} pts below expectation), signaling aggressive call buying or short covering.`;
  } else {
    residStatus = "NORMAL";
    residBadgeClass = "bg-emerald-950 text-emerald-300 border border-emerald-800";
    residColor = "text-emerald-400";
    residSummaryPart = ` Overvix residual (${netResid >= 0 ? '+' : ''}${netResid.toFixed(2)} pts) remains within spot-vol equilibrium.`;
  }

  summary += residSummaryPart;

  return {
    isLatest: false,
    elapsedStr: elapsedStr,
    spotNetPct: spotNetPct,
    spotNetPts: spotNetPts,
    volNetPt: volNetPt,
    netResid: netResid,
    residSign: netResid >= 0 ? '+' : '',
    residStatus: residStatus,
    residBadgeClass: residBadgeClass,
    residColor: residColor,
    tag: tag,
    badgeClass: badgeClass,
    summary: summary,
    anchorTime: times[anchorIdx]
  };
}

function updateAnchorUI() {
  const isNdx = (currentAssetPair === 'NDX');
  const assetLabel = isNdx ? 'NDX' : 'SPX';
  const volLabel = isNdx ? 'VXN' : 'VIX';

  const pill = document.getElementById('anchor-status-pill');
  const banner = document.getElementById('corr-recovery-banner');
  const btnAnchor = document.getElementById('btn-anchor-mode');
  const btnDailyReset = document.getElementById('btn-anchor-daily-reset');
  const isLongHorizon = ['3M', '6M', 'YTD', '1Y', 'MAX'].includes(currentCorrTf);

  const activeBtnClass = "px-2.5 py-1.5 rounded-md text-xs font-semibold bg-cyan-500 text-black shadow-sm transition whitespace-nowrap";
  const idleDailyClass = "px-2.5 py-1.5 rounded-md text-xs font-semibold text-slate-400 hover:text-white transition whitespace-nowrap";
  const dimmedAnchorClass = "px-2.5 py-1.5 rounded-md text-xs font-semibold text-slate-500 opacity-60 cursor-default transition whitespace-nowrap";

  if (btnAnchor) {
    btnAnchor.className = dimmedAnchorClass;
    btnAnchor.title = "Click anywhere on the chart to set an anchor point";
  }
  if (btnDailyReset) {
    btnDailyReset.className = idleDailyClass;
    btnDailyReset.title = isLongHorizon
      ? "Daily Reset Scanner (≥3M): plots SPX/VIX context above and color-coded settled 1-day Overvix Residuals (causal 60D β) below; click again for Session Baseline"
      : "Anchor each day to its prior official close (16:00 ET); click again for Session Baseline";
  }

  if (!corrAnchor.active) {
    if (pill) {
      pill.textContent = "Session Baseline";
      pill.className = "text-[11px] font-mono px-2 py-0.5 rounded bg-slate-800 text-slate-300 border border-slate-700 font-medium flex-shrink-0";
    }
    if (banner) {
      banner.innerHTML = '';
    }
    const commentEl = document.getElementById('anchor-summary-comment');
    if (commentEl) {
      commentEl.innerHTML = `<span class="text-slate-500 text-[11px] font-sans">Baseline from session open. Select <strong>[Daily]</strong> or click chart to set an anchor.</span>`;
    }
    return;
  }

  if (pill) {
    pill.textContent = corrAnchor.label;
    pill.className = "text-[11px] font-mono px-2 py-0.5 rounded bg-cyan-950 text-cyan-300 border border-cyan-800 font-bold flex-shrink-0";
  }

  if (corrAnchor.mode === 'daily_reset') {
    if (btnDailyReset) {
      btnDailyReset.className = activeBtnClass;
    }
    const commentEl = document.getElementById('anchor-summary-comment');
    if (commentEl) {
      commentEl.innerHTML = isLongHorizon
        ? `<span class="text-cyan-400/90 text-[11px] font-sans">Daily Reset Scanner: Upper shows ${assetLabel} &amp; ${volLabel} regime; Lower shows settled 1-day Overvix Residuals using causal rolling 60D β.</span>`
        : `<span class="text-cyan-400/90 text-[11px] font-sans">Each day anchored to its prior official close (16:00 ET). Traces display daily trajectories with overnight reset.</span>`;
    }
  } else {
    if (btnAnchor) {
      btnAnchor.className = activeBtnClass;
      btnAnchor.title = "Active chart anchor — click to turn off (returns to Session Baseline)";
    }
    const commentEl = document.getElementById('anchor-summary-comment');
    if (commentEl) {
      commentEl.innerHTML = `<span class="text-cyan-400/90 text-[11px] font-sans">Anchored trajectory — click <strong>[Anchor]</strong> to clear back to Session Baseline, or click chart to move.</span>`;
    }
  }
}

function computeZeroAlignedDualRanges(assetPct, volPt, isVolInverted, isBeta = isBetaScaled, beta = 1.98) {
  let y1Min = 0, y1Max = 0;
  for (let i = 0; i < assetPct.length; i++) {
    const v = assetPct[i];
    if (typeof v === 'number' && !isNaN(v)) {
      if (v < y1Min) y1Min = v;
      if (v > y1Max) y1Max = v;
    }
  }

  let y2Min = 0, y2Max = 0;
  for (let i = 0; i < volPt.length; i++) {
    const v = volPt[i];
    if (typeof v === 'number' && !isNaN(v)) {
      if (v < y2Min) y2Min = v;
      if (v > y2Max) y2Max = v;
    }
  }

  const pad = 1.15;
  // Extent above and below zero for Axis 1 (Spot %: normal upright orientation)
  const e1Up = Math.max(y1Max, 0.05) * pad;
  const e1Dn = Math.max(-y1Min, 0.05) * pad;

  // Extent above and below zero for Axis 2 (Vol pt)
  // When inverted: negative values (vol crush) go UP, positive values (vol spike) go DOWN
  const e2Up = isVolInverted ? Math.max(-y2Min, 0.1) * pad : Math.max(y2Max, 0.1) * pad;
  const e2Dn = isVolInverted ? Math.max(y2Max, 0.1) * pad : Math.max(-y2Min, 0.1) * pad;

  // Determine balanced zero position alpha in (0, 1), representing fraction from bottom of subplot
  const alpha1 = e1Dn / (e1Dn + e1Up);
  const alpha2 = e2Dn / (e2Dn + e2Up);
  let alpha = (alpha1 + alpha2) / 2.0;
  alpha = Math.max(0.15, Math.min(0.85, alpha));

  // Determine total span for each axis to ensure neither clips data
  let R1 = Math.max(e1Up / (1.0 - alpha), e1Dn / alpha);
  let R2 = Math.max(e2Up / (1.0 - alpha), e2Dn / alpha);

  // If Beta Scaled: couple the spans so 1% Spot equals beta points of Vol
  if (isBeta && typeof beta === 'number' && beta > 0.1) {
    const R_master = Math.max(R1, R2 / beta);
    R1 = R_master;
    R2 = R_master * beta;
  }

  // Left axis (Spot %): bottom is negative, top is positive
  let range1 = [-R1 * alpha, R1 * (1.0 - alpha)];

  // Right axis (Vol pt):
  // If inverted: bottom is positive (panic), top is negative (crush)
  // If normal: bottom is negative, top is positive
  let range2 = isVolInverted 
    ? [R2 * alpha, -R2 * (1.0 - alpha)] 
    : [-R2 * alpha, R2 * (1.0 - alpha)];

  // Guard against non-finite bounds
  if (!isFinite(range1[0]) || !isFinite(range1[1])) range1 = [-5, 5];
  if (!isFinite(range2[0]) || !isFinite(range2[1])) range2 = isVolInverted ? [10, -10] : [-10, 10];

  return { range1, range2, alpha };
}

function computeDualRibbonSeries(times, assetPct, volPt, beta) {
  if (!times || times.length === 0 || !assetPct || !volPt) return null;

  const vScaled = volPt.map(v => (typeof v === 'number' && !isNaN(v)) ? (-v / beta) : null);

  const vArr = [];
  const minArr = [];
  const maxArr = [];

  for (let i = 0; i < times.length; i++) {
    const s = assetPct[i];
    const v = vScaled[i];

    vArr.push(v);
    if (typeof s === 'number' && !isNaN(s) && typeof v === 'number' && !isNaN(v)) {
      minArr.push(Math.min(s, v));
      maxArr.push(Math.max(s, v));
    } else {
      minArr.push(null);
      maxArr.push(null);
    }
  }

  return { xArr: times, vArr, minArr, maxArr };
}

function findDistinctVixHighs(times, volRaw, pullbackThresh = 0.20, clusterMinutes = 30, aggregationMode = 'intraday') {
  if (!times || !volRaw || times.length === 0 || volRaw.length === 0) return [];

  // Helper to parse ISO / date-time strings safely to milliseconds
  const parseTimeMs = (tStr) => {
    if (!tStr) return 0;
    const iso = String(tStr).replace(' ', 'T');
    const ms = new Date(iso).getTime();
    return isNaN(ms) ? 0 : ms;
  };

  // Helper to get Monday-anchored calendar week key (YYYY-WMM-DD) for weekly grouping (1M)
  const getWeekKey = (tStr) => {
    const iso = String(tStr).replace(' ', 'T');
    const d = new Date(iso);
    if (isNaN(d.getTime())) return String(tStr).slice(0, 10);
    const day = d.getDay(); // 0 is Sunday, 1 is Monday, ..., 6 is Saturday
    const diffToMonday = (day === 0 ? 6 : day - 1);
    const monday = new Date(d);
    monday.setDate(d.getDate() - diffToMonday);
    const y = monday.getFullYear();
    const m = String(monday.getMonth() + 1).padStart(2, '0');
    const dt = String(monday.getDate()).padStart(2, '0');
    return `${y}-W${m}-${dt}`;
  };

  // Group point indices by session date (YYYY-MM-DD)
  const sessions = {};
  for (let i = 0; i < times.length; i++) {
    const d = String(times[i]).slice(0, 10);
    if (!sessions[d]) sessions[d] = [];
    sessions[d].push(i);
  }

  const dailyHighs = [];

  for (const dateStr of Object.keys(sessions)) {
    const idxs = sessions[dateStr];
    if (idxs.length === 0) continue;

    let candHigh = volRaw[idxs[0]];
    let candIdx = idxs[0];
    let trough = candHigh;
    let prevConfirmedHigh = -Infinity;
    const sessionHighs = [];

    for (let j = 1; j < idxs.length; j++) {
      const idx = idxs[j];
      const v = volRaw[idx];
      if (typeof v !== 'number' || isNaN(v)) continue;

      if (v > candHigh) {
        candHigh = v;
        candIdx = idx;
        trough = v;
      } else {
        if (v < trough) {
          trough = v;
        }

        // If pullback threshold exceeded from candidate high
        if ((candHigh - trough) >= pullbackThresh) {
          if (candHigh > prevConfirmedHigh) {
            sessionHighs.push({
              idx: candIdx,
              time: times[candIdx],
              vixLevel: candHigh,
              prevHigh: prevConfirmedHigh !== -Infinity ? prevConfirmedHigh : null,
              pullback: Math.round((candHigh - trough) * 100) / 100
            });
            prevConfirmedHigh = candHigh;
          }
          trough = v;
        }
      }
    }

    // Session close check: if candidate high at end of session > prevConfirmedHigh
    if (candHigh > prevConfirmedHigh && candIdx !== -1) {
      sessionHighs.push({
        idx: candIdx,
        time: times[candIdx],
        vixLevel: candHigh,
        prevHigh: prevConfirmedHigh !== -Infinity ? prevConfirmedHigh : null,
        isSessionHigh: true
      });
    }

    if (sessionHighs.length === 0) continue;

    // Daily & Weekly constraints: on >= 5D charts, extract max 1 high per day first
    if (aggregationMode === 'day' || aggregationMode === 'week' || aggregationMode === 1) {
      const dayPeak = sessionHighs.reduce((best, curr) => curr.vixLevel > best.vixLevel ? curr : best, sessionHighs[0]);
      dailyHighs.push(dayPeak);
    } else if (sessionHighs.length > 1 && clusterMinutes > 0) {
      // Intraday (1D): Suppress clustered / proximate highs with NMS
      const sorted = [...sessionHighs].sort((a, b) => b.vixLevel - a.vixLevel);
      const suppressed = new Set();
      const kept = [];

      for (let i = 0; i < sorted.length; i++) {
        if (suppressed.has(i)) continue;
        const peak = sorted[i];
        kept.push(peak);

        const tPeak = parseTimeMs(peak.time);
        for (let j = i + 1; j < sorted.length; j++) {
          if (suppressed.has(j)) continue;
          const other = sorted[j];
          const tOther = parseTimeMs(other.time);
          const diffMinutes = Math.abs(tPeak - tOther) / (60 * 1000);
          if (diffMinutes <= clusterMinutes) {
            suppressed.add(j);
          }
        }
      }

      // Re-sort kept highs chronologically by point index
      kept.sort((a, b) => a.idx - b.idx);
      dailyHighs.push(...kept);
    } else {
      dailyHighs.push(...sessionHighs);
    }
  }

  // On 1M horizon: group daily peaks by calendar week and mark max 1 high per week
  if (aggregationMode === 'week') {
    const weeklyGroups = {};
    for (const h of dailyHighs) {
      const wk = getWeekKey(h.time);
      if (!weeklyGroups[wk]) weeklyGroups[wk] = [];
      weeklyGroups[wk].push(h);
    }

    // Map each week key to its boundary indices in the times series
    const weekBounds = {};
    for (let i = 0; i < times.length; i++) {
      const wk = getWeekKey(times[i]);
      if (!weekBounds[wk]) {
        weekBounds[wk] = { firstIdx: i, lastIdx: i };
      } else {
        weekBounds[wk].lastIdx = i;
      }
    }

    const weeklyHighs = [];
    for (const wk of Object.keys(weeklyGroups)) {
      const pts = weeklyGroups[wk];
      const best = pts.reduce((b, c) => c.vixLevel > b.vixLevel ? c : b, pts[0]);
      
      const wb = weekBounds[wk];
      if (wb) {
        // Check if candidate high is on the start edge of the week (e.g. Monday morning open)
        const isStartEdge = (best.idx === wb.firstIdx || (best.idx <= wb.firstIdx + 1 && String(best.time).slice(11) <= '10:00'));
        if (isStartEdge && wb.firstIdx > 0) {
          const priorWeekClose = volRaw[wb.firstIdx - 1];
          // If high is on edge of week and <= prior close (or lower), it's a downward continuation, not a high
          if (typeof priorWeekClose === 'number' && best.vixLevel <= priorWeekClose) {
            continue;
          }
        }

        // Check if candidate high is on the end edge of the week (e.g. Friday close)
        const isEndEdge = (best.idx === wb.lastIdx);
        if (isEndEdge && wb.lastIdx < volRaw.length - 1) {
          const nextWeekOpen = volRaw[wb.lastIdx + 1];
          if (typeof nextWeekOpen === 'number' && best.vixLevel <= nextWeekOpen) {
            continue;
          }
        }
      }

      weeklyHighs.push(best);
    }
    weeklyHighs.sort((a, b) => a.idx - b.idx);
    return weeklyHighs;
  }

  return dailyHighs;
}

function buildSessionSegments(times) {
  const segments = [];
  if (!Array.isArray(times) || times.length === 0) return segments;
  let segStart = 0;
  let prevDay = (times[0] || '').slice(0, 10);
  for (let i = 1; i < times.length; i++) {
    const curDay = (times[i] || '').slice(0, 10);
    if (curDay && prevDay && curDay !== prevDay) {
      segments.push({ start: segStart, end: i, day: prevDay, startTime: times[segStart] });
      segStart = i;
      prevDay = curDay;
    }
  }
  segments.push({ start: segStart, end: times.length, day: prevDay, startTime: times[segStart] });
  return segments;
}

function renderCorrelationChart(modeOrTf = 'dual', tf = null) {
  let targetTf = currentCorrTf;
  if (tf) {
    targetTf = tf;
  } else if (modeOrTf && TF_CONFIG[modeOrTf]) {
    targetTf = modeOrTf;
  }
  updateVixHighsUI(targetTf);
  const isNdx = (currentAssetPair === 'NDX');
  const gthChartOn = (!isNdx && isGthChartActive(targetTf));
  const c = getCorrDataset(isNdx, targetTf);
  // Compute Anchored Series (or baseline if anchor not active)
  const anchoredSeries = computeAnchoredSeries(c, isNdx, targetTf);
  const times = (anchoredSeries && anchoredSeries.times) ? anchoredSeries.times : (c.times || []);
  const rollingCorr = c.rolling_corr || [];

  const assetLabel = isNdx ? 'NDX' : 'SPX';
  const volLabel = isNdx ? 'VXN' : 'VIX';

  const assetPct = anchoredSeries.spotPct;
  const volPt = anchoredSeries.volPt;
  const isAnchored = anchoredSeries.isAnchored;

  // Evaluate Recovery Leader Diagnostics & update banner
  const diag = evaluateRecoveryLeader(anchoredSeries, isNdx);
  const banner = document.getElementById('corr-recovery-banner');
  const commentEl = document.getElementById('anchor-summary-comment');
  if (banner) {
    if (isAnchored && diag) {
      const spotSign = diag.spotNetPct >= 0 ? '+' : '';
      const volSign = diag.volNetPt >= 0 ? '+' : '';
      const spotColor = diag.spotNetPct >= 0 ? 'text-emerald-400' : 'text-rose-400';
      const volColor = diag.volNetPt <= 0 ? 'text-emerald-400' : 'text-amber-400';
      const sessionLabel = anchoredSeries.isLongDailyReset ? 'Daily Scanner' : ((corrAnchor.mode === 'daily_reset') ? 'Today / Active Session' : '⏱️ Elapsed');

      let splitHtml = '';
      if (!isNdx && currentCorrTf === '1D' && corrAnchor.mode === 'daily_reset') {
        const activeSrc = (currentViewMode === 'historical' && cachedHistoricalData) ? cachedHistoricalData : (lastLiveUpdatePayload || cachedBootstrap);
        const sp = (activeSrc && activeSrc.overvix && activeSrc.overvix.split && activeSrc.overvix.split.available) ? activeSrc.overvix.split : null;
        if (sp) {
          const gapCls = sp.gap_residual_pts >= 0.60 ? 'text-amber-300' : (sp.gap_residual_pts <= -0.30 ? 'text-emerald-300' : 'text-slate-200');
          const intraCls = sp.intra_residual_pts >= 0.60 ? 'text-rose-300' : (sp.intra_residual_pts <= -0.60 ? 'text-purple-300' : (sp.intra_residual_pts <= -0.30 ? 'text-emerald-300' : 'text-slate-200'));
          splitHtml = `
            <span class="text-slate-700">|</span>
            <span title="${sp.driver_badge}: Overnight Gap (SPX ${fmtPct(sp.gap_spx_pct)}, VIX ${fmtPts(sp.gap_vix_pt)}) vs Intraday from ${sp.open_time || '09:30'} (SPX ${fmtPct(sp.intra_spx_pct)}, VIX ${fmtPts(sp.intra_vix_pt)})">
              Gap: <strong class="${gapCls}">${fmtPts(sp.gap_residual_pts)}</strong> &middot; Intra: <strong class="${intraCls}">${fmtPts(sp.intra_residual_pts)}</strong>
            </span>
          `;
        }
      }

      banner.innerHTML = `
        <div class="flex flex-wrap items-center gap-2">
          <span class="text-slate-400">${sessionLabel}: <strong class="text-white">${diag.elapsedStr}</strong></span>
          <span class="text-slate-700">|</span>
          <span>${assetLabel}: <strong class="${spotColor}">${spotSign}${diag.spotNetPct.toFixed(2)}%</strong> <span class="text-slate-400 text-[10px]">(${spotSign}${diag.spotNetPts.toFixed(1)} pts)</span></span>
          <span class="text-slate-700">|</span>
          <span>${volLabel}: <strong class="${volColor}">${volSign}${diag.volNetPt.toFixed(2)} pts</strong></span>
          <span class="text-slate-700">|</span>
          <span title="Net Overvix residual calculated strictly relative to anchor point">${isNdx ? 'Over-VXN' : 'Overvix'} Residual: <strong class="${diag.residColor}">${diag.residSign}${diag.netResid.toFixed(2)} pts</strong> <span class="px-1.5 py-0.5 rounded text-[9px] font-bold ${diag.residBadgeClass}">${diag.residStatus}</span></span>
          ${splitHtml}
          <span class="text-slate-700">|</span>
          <span class="px-2 py-0.5 rounded text-[10px] font-bold uppercase tracking-wider ${diag.badgeClass}">${diag.tag}</span>
        </div>
      `;
      if (commentEl) {
        commentEl.textContent = diag.summary ? `(${diag.summary})` : '';
      }
    } else {
      banner.innerHTML = '';
      if (commentEl) {
        commentEl.innerHTML = `<span class="text-slate-500 text-[11px] font-sans">Baseline from session open. Select <strong>[Daily]</strong> or click chart to set an anchor point and evaluate post-anchor Overvix residual.</span>`;
      }
    }
  }

  const dStart = times.length > 0 ? times[0] : '';
  const dEnd = times.length > 0 ? times[times.length - 1] : '';

  const conf = TF_CONFIG[targetTf] || TF_CONFIG['1D'];

  // Option A: Daily Event Scanner for >=3M horizons in Daily Reset mode
  if (anchoredSeries.isLongDailyReset && times.length > 0) {
    const { beta: activeBeta } = getActiveBetaAndIntercept(isNdx);
    const thresh = isNdx ? currentNdxThreshold : currentThreshold;
    const resids = anchoredSeries.dailyResids || [];
    const betas = anchoredSeries.dailyBetas || [];
    const settledDays = anchoredSeries.settledDays || {};
    const settlementMap = anchoredSeries.settlementMap || {};
    const rawSpot = anchoredSeries.spotRaw || [];
    const rawVol = anchoredSeries.volRaw || [];

    const assetColor = isNdx ? '#C084FC' : '#10B981';
    const volColor = '#F59E0B';
    const residName = isNdx ? 'Over-VXN Residual (Daily)' : 'Overvix Residual (Daily)';

    if (corrTfPill) {
      corrTfPill.textContent = `${conf.pillText} • Daily Scanner`;
    }

    const swingDivMap = getSwingDivMapByDate(isNdx);

    const customDaily = times.map((d, i) => {
      const s = rawSpot[i];
      const v = rawVol[i];
      const sp = assetPct[i];
      const vp = volPt[i];
      const r = resids[i];
      const b = betas[i];
      const sRawStr = (typeof s === 'number' && !isNaN(s)) ? s.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '-';
      const vRawStr = (typeof v === 'number' && !isNaN(v)) ? v.toFixed(2) : '-';
      const spStr = (typeof sp === 'number' && !isNaN(sp)) ? `${sp >= 0 ? '+' : ''}${sp.toFixed(2)}%` : '-';
      const vpStr = (typeof vp === 'number' && !isNaN(vp)) ? `${vp >= 0 ? '+' : ''}${vp.toFixed(2)} pts` : '-';
      const rStr = (typeof r === 'number' && !isNaN(r)) ? `${r >= 0 ? '+' : ''}${r.toFixed(2)} pts` : '-';
      const bStr = (typeof b === 'number' && !isNaN(b)) ? b.toFixed(2) : '-';
      const isSettle = Boolean(settledDays[d] || settlementMap[d] || settlementMap[`${d} 16:00`]);
      const settleTag = isSettle ? "  <span style='color:#38BDF8;font-weight:bold'>🏛️ Official Close</span>" : "";
      const alertTag = (isSettle && typeof r === 'number' && r >= thresh)
        ? `  <span style='color:#FF5370;font-weight:bold'>🚨 ALERT</span>`
        : ((isSettle && typeof r === 'number' && r <= -thresh) ? `  <span style='color:#06B6D4;font-weight:bold'>📉 CRUSH</span>` : '');
      const sdObj = swingDivMap.get(d);
      const sdTag = sdObj
        ? (sdObj.direction === 'BULLISH_LONG'
          ? `  <span style='color:#10B981;font-weight:bold'>▲ Bullish Swing Div (${sdObj.vol_excess_pts >= 0 ? '+' : ''}${sdObj.vol_excess_pts.toFixed(2)} ${volLabel} vs ${sdObj.anchor_date})</span>`
          : `  <span style='color:#F43F5E;font-weight:bold'>▼ Bearish Swing Div (${sdObj.vol_excess_pts.toFixed(2)} ${volLabel} vs ${sdObj.anchor_date})</span>`)
        : '';
      return [sRawStr, spStr, vRawStr, vpStr, rStr, bStr, settleTag + alertTag + sdTag, assetLabel, volLabel];
    });

    const barColors = resids.map((r, i) => {
      const d = times[i];
      const isSettle = Boolean(settledDays[d]);
      if (isSettle && r >= thresh) return '#FF1744';
      if (isSettle && r <= -thresh) return '#06B6D4';
      if (r >= 0) return 'rgba(16, 185, 129, 0.72)';
      return 'rgba(148, 163, 184, 0.45)';
    });

    const alertTimes = [], alertVols = [], alertResids = [], alertCustom = [];
    for (let i = 0; i < times.length; i++) {
      if (settledDays[times[i]] && resids[i] >= thresh) {
        alertTimes.push(times[i]);
        alertVols.push(rawVol[i]);
        alertResids.push(resids[i]);
        alertCustom.push(customDaily[i]);
      }
    }

    let maxAbsR = thresh;
    for (let i = 0; i < resids.length; i++) {
      if (typeof resids[i] === 'number' && Math.abs(resids[i]) > maxAbsR) maxAbsR = Math.abs(resids[i]);
    }
    const y3Limit = Math.ceil((maxAbsR * 1.18) * 10) / 10;

    const longTraces = [
      {
        x: times,
        y: rawSpot,
        name: `${assetLabel} Close`,
        mode: 'lines',
        line: { color: assetColor, width: 1.8 },
        xaxis: 'x',
        yaxis: 'y',
        hoverinfo: 'skip'
      },
      {
        x: times,
        y: rawVol,
        customdata: customDaily,
        name: `${volLabel} Close (Daily Reset${isVolInverted ? ' Inv ▼' : ''})`,
        mode: 'lines',
        line: { color: volColor, width: 1.8 },
        xaxis: 'x',
        yaxis: 'y2',
        hovertemplate:
          `<b>%{x|%b %d, %Y}</b>%{customdata[6]}<br>` +
          `%{customdata[7]}: <b>%{customdata[0]}</b> (1D %{customdata[1]})<br>` +
          `%{customdata[8]}: <b>%{customdata[2]}</b> (1D %{customdata[3]}) · Resid: <b>%{customdata[4]}</b> [60D β=%{customdata[5]}]<br>` +
          `<span style="color:#00E5FF;font-size:10px">👉 Click bar/date to inspect Anchor Monitor</span><extra></extra>`
      },
      {
        x: times,
        y: resids,
        customdata: customDaily,
        type: 'bar',
        width: 18 * 3600 * 1000,
        name: residName,
        marker: { color: barColors, line: { width: 0 } },
        xaxis: 'x',
        yaxis: 'y3',
        hovertemplate:
          `<b>%{x|%b %d, %Y}</b>%{customdata[6]}<br>` +
          `${isNdx ? 'Over-VXN' : 'Overvix'} Daily Residual: <b>%{customdata[4]}</b> (60D β=%{customdata[5]})<br>` +
          `%{customdata[7]}: %{customdata[0]} (%{customdata[1]}) | %{customdata[8]}: %{customdata[2]} (%{customdata[3]})<extra></extra>`
      },
      {
        x: [dStart, dEnd],
        y: [0, 0],
        mode: 'lines',
        line: { color: 'rgba(148, 163, 184, 0.5)', width: 1.2, dash: 'dash' },
        xaxis: 'x',
        yaxis: 'y3',
        showlegend: false,
        hoverinfo: 'skip'
      },
      {
        x: [dStart, dEnd],
        y: [thresh, thresh],
        mode: 'lines',
        line: { color: '#F43F5E', width: 1.4, dash: 'dash' },
        xaxis: 'x',
        yaxis: 'y3',
        showlegend: false,
        hoverinfo: 'skip'
      },
      {
        x: [dStart, dEnd],
        y: [-thresh, -thresh],
        mode: 'lines',
        line: { color: '#06B6D4', width: 1.2, dash: 'dot' },
        xaxis: 'x',
        yaxis: 'y3',
        showlegend: false,
        hoverinfo: 'skip'
      }
    ];

    if (alertTimes.length > 0) {
      longTraces.push(
        {
          x: alertTimes,
          y: alertVols,
          mode: 'markers',
          name: `${isNdx ? 'Over-VXN' : 'Overvix'} Alert (${volLabel})`,
          marker: { color: '#FF1744', size: 7, symbol: 'diamond', line: { color: '#FFFFFF', width: 1.2 } },
          xaxis: 'x',
          yaxis: 'y2',
          showlegend: false,
          hoverinfo: 'skip'
        },
        {
          x: alertTimes,
          y: alertResids,
          customdata: alertCustom,
          mode: 'markers',
          cliponaxis: false,
          name: isNdx ? 'Over-VXN Alert Close' : 'Overvix Alert Close',
          marker: { color: '#FF1744', size: 9, symbol: 'diamond', line: { color: '#FFFFFF', width: 1.5 } },
          xaxis: 'x',
          yaxis: 'y3',
          showlegend: true,
          hoverinfo: 'skip'
        }
      );
    }

    const sdOverlay = buildCorrSwingDivOverlay(times, rawSpot, rawVol, rawSpot, isNdx, assetLabel, volLabel, []);
    sdOverlay.traces.forEach(tr => longTraces.push(tr));
    const sdShapes = sdOverlay.initialShapes;
    const corrChartEl = document.getElementById('correlation-chart');
    if (corrChartEl) {
      corrChartEl._sdHoverMeta = sdOverlay.hoverMeta;
    }

    const hasSpan = Boolean(dStart && dEnd && dStart !== dEnd);
    const longLayout = {
      paper_bgcolor: 'transparent',
      plot_bgcolor: 'transparent',
      autosize: true,
      height: getChartLayoutHeight('correlation-chart', 510),
      hovermode: 'x',
      dragmode: false,
      clickmode: 'event',
      hoverdistance: 20,
      hoverlabel: {
        bgcolor: 'rgba(15, 23, 42, 0.95)',
        bordercolor: '#00E5FF',
        font: { family: 'monospace', size: 11, color: '#F8FAFC' },
        align: 'left'
      },
      margin: { l: 55, r: 60, t: 25, b: 35 },
      shapes: sdShapes,
      xaxis: {
        anchor: 'y3',
        type: 'date',
        range: hasSpan ? [dStart, dEnd] : undefined,
        autorange: !hasSpan,
        rangebreaks: buildRangebreaksWithHolidays(times, [{ pattern: 'day of week', bounds: ['sat', 'mon'] }]),
        tickformat: (targetTf === '1Y' || targetTf === 'MAX') ? '%b %Y' : '%b %d',
        title: { text: `${conf.label} Daily Reset Scanner — Causal Rolling 60D β`, font: { color: '#94A3B8', size: 10 } },
        gridcolor: '#1e293b',
        tickfont: { color: '#94A3B8', size: 10 },
        showgrid: true,
        nticks: 10,
        ...getFullscreenRangesliderXAxisProps('correlation-chart'),
        showspikes: false
      },
      yaxis: {
        domain: [0.48, 1.0],
        title: { text: `${assetLabel} Level`, font: { color: assetColor, size: 10 } },
        tickformat: ',.0f',
        gridcolor: '#1e293b',
        tickfont: { color: assetColor, size: 10 },
        autorange: true,
        fixedrange: true
      },
      yaxis2: {
        domain: [0.48, 1.0],
        title: { text: `${volLabel} Level${isVolInverted ? ' (Inv ▼)' : ''}`, font: { color: volColor, size: 10 } },
        overlaying: 'y',
        side: 'right',
        gridcolor: 'transparent',
        tickfont: { color: volColor, size: 10 },
        autorange: isVolInverted ? 'reversed' : true,
        fixedrange: true
      },
      yaxis3: {
        domain: [0.0, 0.40],
        title: { text: isNdx ? 'Over-VXN Daily Resid (pts)' : 'Daily Residual (pts)', font: { color: isNdx ? '#C084FC' : '#00E5FF', size: 10 } },
        gridcolor: '#1e293b',
        tickfont: { color: isNdx ? '#C084FC' : '#00E5FF', size: 10 },
        range: [-y3Limit, y3Limit],
        zeroline: false,
        fixedrange: true
      },
      legend: {
        orientation: 'h',
        x: 0,
        y: 1.12,
        font: { color: '#94A3B8', size: 10 }
      },
      bargap: 0.2,
      showlegend: true
    };

    const corrElLong = document.getElementById('correlation-chart');
    if (corrElLong) corrElLong._defaultZoomReset = null;
    longLayout.uirevision = getChartUiRevision('correlation-chart', `${currentAssetPair}:${targetTf}`);
    Plotly.react('correlation-chart', longTraces, longLayout, {
      responsive: true,
      displayModeBar: false
    }).then(attachCorrelationChartClickListener);
    return;
  }
  const corrChartElIntra = document.getElementById('correlation-chart');
  if (corrChartElIntra) corrChartElIntra._sdHoverMeta = null;
  const isMultiDayIntradayTf = (targetTf === '5D' || targetTf === '10D' || targetTf === '1M');
  const sessionSegs = isMultiDayIntradayTf ? buildSessionSegments(times) : [];
  const xTitle = gthChartOn
    ? `${conf.xTitle} — Extended GTH (ES Basis-Adj 03:15–09:15 & 16:00–16:15 ET)`
    : conf.xTitle;
  const tickformat = conf.tickformat;
  let rangebreaks = conf.rangebreaks || [];
  if (gthChartOn) {
    rangebreaks = (targetTf === '5D' || targetTf === '10D')
      ? [{ pattern: 'day of week', bounds: ['sat', 'mon'] }, { pattern: 'hour', bounds: [16.25, 3.25] }, { pattern: 'hour', bounds: [9.25, 9.5] }]
      : [{ pattern: 'hour', bounds: [16.25, 3.25] }, { pattern: 'hour', bounds: [9.25, 9.5] }];
  }
  rangebreaks = buildRangebreaksWithHolidays(times, rangebreaks);
  if (corrTfPill) {
    corrTfPill.textContent = gthChartOn ? `${conf.pillText} • ES+VIX` : conf.pillText;
  }
  const timeHoverFmt = conf.timeHoverFmt;
  let assetHoverLabel = isAnchored ? `${assetLabel} from Anchor` : `${assetLabel} Move (${conf.label})`;
  let volHoverLabel = isAnchored ? `${volLabel} from Anchor` : `${volLabel} Move (${conf.label})`;

  const assetColor = isNdx ? '#C084FC' : '#10B981';
  const volColor = '#F59E0B';
  const residColor = isNdx ? '#C084FC' : '#00E5FF';

  // Common anchor shapes & annotations (+ GTH shaded spans & 09:30 RTH dividers)
  const anchorShapes = [];
  const anchorAnnotations = [];

  if (gthChartOn && times.length > 0) {
    const gthOverlay = buildGthShadingOverlay(times, targetTf);
    anchorShapes.push(...gthOverlay.shapes);
    anchorAnnotations.push(...gthOverlay.annotations);
  }

  if (isAnchored && anchoredSeries.anchorTime && corrAnchor.mode !== 'daily_reset') {
    anchorShapes.push({
      type: 'line',
      xref: 'x',
      yref: 'paper',
      x0: anchoredSeries.anchorTime,
      x1: anchoredSeries.anchorTime,
      y0: 0,
      y1: 1,
      line: {
        color: '#00E5FF',
        width: 2,
        dash: 'dashdot'
      }
    });
  }

  // Vertical session divider lines at each day's open on multi-day intraday horizons (5D, 10D, 1M) or Daily Reset mode
  const dividerTimes = (isMultiDayIntradayTf && sessionSegs.length > 1)
    ? sessionSegs.slice(1).map(s => s.startTime)
    : ((corrAnchor.mode === 'daily_reset' && anchoredSeries.sessionStartTimes && anchoredSeries.sessionStartTimes.length > 1)
        ? anchoredSeries.sessionStartTimes.slice(1)
        : []);
  if (dividerTimes.length > 0) {
    dividerTimes.forEach(st => {
      anchorShapes.push({
        type: 'line',
        xref: 'x',
        yref: 'paper',
        x0: st,
        x1: st,
        y0: 0,
        y1: 1,
        line: {
          color: 'rgba(148, 163, 184, 0.22)',
          width: 1,
          dash: 'dash'
        },
        layer: 'below'
      });
    });
  }

  // Detect distinct new VIX / VXN highs across sessions (supported on 1D, 5D, 10D, 1M)
  // On 1M: max 1 high per week. On 5D/10D: max 1 high per day. On 1D: distinct intraday highs (30m NMS).
  const isEligibleTf = (targetTf === '1D' || targetTf === '5D' || targetTf === '10D' || targetTf === '1M');
  const aggregationMode = (targetTf === '1M') ? 'week' : (targetTf === '1D' ? 'intraday' : 'day');
  const rawVolSeries = (anchoredSeries && anchoredSeries.volRaw && anchoredSeries.volRaw.length === times.length)
    ? anchoredSeries.volRaw
    : getRawSpotVolSeries(c, isNdx).vol;
  const highEvents = (isVixHighsMarked && isEligibleTf && rawVolSeries && rawVolSeries.length > 0)
    ? findDistinctVixHighs(times, rawVolSeries, 0.20, 30, aggregationMode)
    : [];

  // Identify the single true lowest low on chart (maximum VIX / deepest trough)
  // Guarantees strictly at most 1 red triangle and 1 red reference line across the entire chart
  let lowestLowEventIdx = -1;
  if (isVixHighsMarked && isEligibleTf && highEvents.length > 0) {
    let maxVix = -Infinity;
    let deepestSpot = Infinity;
    for (let i = 0; i < highEvents.length; i++) {
      const h = highEvents[i];
      const sPct = (assetPct && typeof assetPct[h.idx] === 'number' && !isNaN(assetPct[h.idx]))
        ? assetPct[h.idx]
        : 0;
      if (h.vixLevel > maxVix + 1e-4) {
        maxVix = h.vixLevel;
        deepestSpot = sPct;
        lowestLowEventIdx = i;
      } else if (Math.abs(h.vixLevel - maxVix) <= 1e-4) {
        // Tie-breaker: if identical VIX level, pick deeper spot drop, then latest occurrence
        if (sPct < deepestSpot - 1e-4 || (Math.abs(sPct - deepestSpot) <= 1e-4 && i > lowestLowEventIdx)) {
          deepestSpot = sPct;
          lowestLowEventIdx = i;
        }
      }
    }

    // Trigger Voice Alert on new Red Triangle (lowest low / peak VIX)
    if (lowestLowEventIdx !== -1) {
      const lowestEvt = highEvents[lowestLowEventIdx];
      const sPct = (assetPct && typeof assetPct[lowestEvt.idx] === 'number' && !isNaN(assetPct[lowestEvt.idx]))
        ? assetPct[lowestEvt.idx]
        : 0;
      const aName = isNdx ? "Nasdaq" : "SPX";
      VoiceManager.checkRedTriangleAlert(lowestEvt, aName, sPct, volLabel, lowestEvt.vixLevel);
    }
  }

  // Map high events by timestamp index for instant lookup in unified hover
  const highEventMap = {};
  if (isVixHighsMarked && isEligibleTf && highEvents.length > 0) {
    highEvents.forEach((h, i) => {
      const isLowestLow = (i === lowestLowEventIdx);
      highEventMap[h.idx] = isLowestLow 
        ? "  <span style='color:#EF4444;font-weight:bold'>🚨 Lowest Low</span>" 
        : "  <span style='color:#F59E0B;font-weight:bold'>🔺 VIX High</span>";
    });
  }

  // Add subtle vertical dotted reference line through SPX & Overvix Residual for each VIX high
  // Only the single lowest low event is emphasized with a red dotted line; all other highs are amber
  if (isVixHighsMarked && isEligibleTf && highEvents.length > 0) {
    highEvents.forEach((h, i) => {
      const isLowestLow = (i === lowestLowEventIdx);
      anchorShapes.push({
        type: 'line',
        xref: 'x',
        yref: 'paper',
        x0: h.time,
        x1: h.time,
        y0: 0,
        y1: 1,
        line: {
          color: isLowestLow ? 'rgba(239, 68, 68, 0.65)' : 'rgba(245, 158, 11, 0.40)',
          width: isLowestLow ? 1.5 : 1,
          dash: 'dot'
        },
        layer: 'below'
      });
      if (isLowestLow) {
        anchorAnnotations.push({
          xref: 'x',
          yref: 'paper',
          x: h.time,
          y: 1.0,
          yanchor: 'top',
          text: `${volLabel}: ${h.vixLevel.toFixed(2)}`,
          showarrow: false,
          font: { color: '#EF4444', size: 9, family: 'monospace', weight: 'bold' },
          bgcolor: 'rgba(15, 23, 42, 0.90)',
          bordercolor: '#EF4444',
          borderwidth: 1,
          borderpad: 2
        });
      }
    });
  }

  const anchorTimeFormatted = anchoredSeries.anchorTime 
    ? (targetTf === '1D' 
        ? (anchoredSeries.anchorTime.length > 10 ? anchoredSeries.anchorTime.slice(11) : anchoredSeries.anchorTime)
        : (anchoredSeries.anchorTime.length > 10 ? anchoredSeries.anchorTime.slice(5) : anchoredSeries.anchorTime))
    : '';

  if (isAnchored && anchoredSeries.anchorTime && corrAnchor.mode !== 'daily_reset') {
    anchorAnnotations.push({
      xref: 'x',
      yref: 'paper',
      x: anchoredSeries.anchorTime,
      y: 1.05,
      text: `⚓ Anchor: ${anchorTimeFormatted}`,
      showarrow: false,
      font: { color: '#00E5FF', size: 10, family: 'monospace' },
      bgcolor: 'rgba(15, 23, 42, 0.9)',
      bordercolor: '#00E5FF',
      borderwidth: 1,
      borderpad: 3
    });
  }

  // 60-Day Macro Baseline Spot-Vol Slope & Intercept from Overvix model
  const { beta, rawSlope, rawIntercept } = getActiveBetaAndIntercept(isNdx);

  const dualRanges = computeZeroAlignedDualRanges(assetPct, volPt, isVolInverted, isBetaScaled, beta);

  // Subplot 1: Asset % Move (left axis) vs Vol pt move (right axis)
  const assetCustomdata = times.map((t, i) => {
    const raw = (anchoredSeries.spotRaw && anchoredSeries.spotRaw[i] !== undefined && anchoredSeries.spotRaw[i] !== null)
      ? (typeof anchoredSeries.spotRaw[i] === 'number' ? anchoredSeries.spotRaw[i].toFixed(2) : anchoredSeries.spotRaw[i])
      : '-';
    const rawVol = (anchoredSeries.volRaw && anchoredSeries.volRaw[i] !== undefined && anchoredSeries.volRaw[i] !== null)
      ? (typeof anchoredSeries.volRaw[i] === 'number' ? anchoredSeries.volRaw[i].toFixed(2) : anchoredSeries.volRaw[i])
      : '-';
    const s = assetPct[i];
    const sStr = (typeof s === 'number' && !isNaN(s)) ? (s >= 0 ? `+${s.toFixed(2)}` : s.toFixed(2)) : '-';
    const gthTag = (gthChartOn && c.is_gth && c.is_gth[i] === 1) ? ' [ES-Adj]' : '';
    return [raw, sStr, gthTag, rawVol];
  });

  const traceAsset = {
    x: times,
    y: assetPct,
    customdata: assetCustomdata,
    name: isAnchored 
      ? (corrAnchor.mode === 'daily_reset' ? `${assetLabel} % (Daily Reset)` : `${assetLabel} % (Anchored)`) 
      : `${assetLabel} % Move${gthChartOn ? ' (ES-Adj+RTH)' : ''}`,
    mode: 'lines',
    line: { color: assetColor, width: 1.8 },
    xaxis: 'x',
    yaxis: 'y',
    hoverinfo: 'skip'
  };

  // Shaded Divergence Ribbon: dual-color fill area between Spot % and Vol (in % units) when Beta Scaled and Invert Vol are active
  // Green when Spot > Vol (Positive Overvix Residual: Spot outperformed / Vol crushed)
  // Red when Spot < Vol (Negative Overvix Residual: Vol spiked / panic)
  let dualRibbonTraces = null;
  if (isBetaScaled && isVolInverted && times.length > 0) {
    const ribbonData = computeDualRibbonSeries(times, assetPct, volPt, beta);
    if (ribbonData && ribbonData.xArr.length > 0) {
      const traceVolRef1 = {
        x: ribbonData.xArr,
        y: ribbonData.vArr,
        mode: 'lines',
        line: { color: 'transparent', width: 0 },
        xaxis: 'x',
        yaxis: 'y',
        hoverinfo: 'skip',
        showlegend: false
      };
      const traceRedRibbon = {
        x: ribbonData.xArr,
        y: ribbonData.minArr,
        mode: 'lines',
        line: { color: 'transparent', width: 0 },
        fill: 'tonexty',
        fillcolor: 'rgba(244, 63, 94, 0.22)', // Red when Spot < Vol (Negative Overvix residual)
        xaxis: 'x',
        yaxis: 'y',
        hoverinfo: 'skip',
        showlegend: false
      };
      const traceVolRef2 = {
        x: ribbonData.xArr,
        y: ribbonData.vArr,
        mode: 'lines',
        line: { color: 'transparent', width: 0 },
        xaxis: 'x',
        yaxis: 'y',
        hoverinfo: 'skip',
        showlegend: false
      };
      const traceGreenRibbon = {
        x: ribbonData.xArr,
        y: ribbonData.maxArr,
        mode: 'lines',
        line: { color: 'transparent', width: 0 },
        fill: 'tonexty',
        fillcolor: 'rgba(16, 185, 129, 0.22)', // Green when Spot > Vol (Positive Overvix residual)
        xaxis: 'x',
        yaxis: 'y',
        hoverinfo: 'skip',
        showlegend: false
      };
      dualRibbonTraces = [traceVolRef1, traceRedRibbon, traceVolRef2, traceGreenRibbon];
    }
  }

  // Vol Customdata for Unified Single Tooltip:
  // [0: rawSpot, 1: sPctStr, 2: rawVol, 3: vPtStr, 4: residStr, 5: gthTag, 6: highTag, 7: assetLabel, 8: volLabel]
  const volCustomdata = times.map((t, i) => {
    const rawSpot = (anchoredSeries.spotRaw && anchoredSeries.spotRaw[i] !== undefined && anchoredSeries.spotRaw[i] !== null)
      ? (typeof anchoredSeries.spotRaw[i] === 'number' ? anchoredSeries.spotRaw[i].toFixed(2) : anchoredSeries.spotRaw[i])
      : '-';
    const sPct = assetPct[i];
    const sPctStr = (typeof sPct === 'number' && !isNaN(sPct)) ? (sPct >= 0 ? `+${sPct.toFixed(2)}%` : `${sPct.toFixed(2)}%`) : '-';

    const raw = (anchoredSeries.volRaw && anchoredSeries.volRaw[i] !== undefined && anchoredSeries.volRaw[i] !== null) 
      ? (typeof anchoredSeries.volRaw[i] === 'number' ? anchoredSeries.volRaw[i].toFixed(2) : anchoredSeries.volRaw[i]) 
      : '-';
    const vPt = volPt[i];
    // Expected VIX move = alpha + slope * sPct = alpha - beta * sPct
    // For Prior Close / Daily Reset anchor or 1D unanchored session baseline, alpha is the daily intercept from the baseline regression
    const isSessionBaseline = (corrAnchor.mode === 'prior_close' || corrAnchor.mode === 'daily_reset' || (!isAnchored && targetTf === '1D'));
    const alpha = isSessionBaseline ? rawIntercept : 0;
    const isNullBar = (sPct === null || vPt === null || sPct === undefined || vPt === undefined);
    const resid = isNullBar ? null : (vPt - alpha + beta * sPct);
    const residStr = (typeof resid === 'number' && !isNaN(resid)) ? (resid >= 0 ? `+${resid.toFixed(2)} pts` : `${resid.toFixed(2)} pts`) : '-';
    const vPtStr = (typeof vPt === 'number' && !isNaN(vPt)) ? (vPt >= 0 ? `+${vPt.toFixed(2)}` : vPt.toFixed(2)) : '-';
    const gthTag = (gthChartOn && c.is_gth && c.is_gth[i] === 1) ? ' [ES-Adj]' : '';
    const isSettle = Boolean(anchoredSeries.settlementMap && anchoredSeries.settlementMap[t]);
    const settleTag = isSettle ? "  <span style='color:#38BDF8;font-weight:bold'>🏛️ Official Close</span>" : "";
    const highTag = settleTag || highEventMap[i] || '';

    return [rawSpot, sPctStr, raw, vPtStr, residStr, gthTag, highTag, assetLabel, volLabel];
  });

  const traceVol = {
    x: times,
    y: volPt,
    customdata: volCustomdata,
    name: isVolInverted 
      ? (isAnchored 
          ? (corrAnchor.mode === 'daily_reset' ? `${volLabel} Pt (Daily Reset Inv ▼)` : `${volLabel} Pt (Anchored Inv)`) 
          : `${volLabel} Point Move (Inv)`) 
      : (isAnchored 
          ? (corrAnchor.mode === 'daily_reset' ? `${volLabel} Pt (Daily Reset)` : `${volLabel} Pt (Anchored)`) 
          : `${volLabel} Point Move`),
    mode: 'lines',
    line: { color: volColor, width: 1.8 },
    xaxis: 'x',
    yaxis: 'y2',
    hovertemplate: 
      `<b>%{x|${timeHoverFmt}}%{customdata[5]}</b>%{customdata[6]}<br>` +
      `%{customdata[7]}: <b>%{customdata[0]}</b> (%{customdata[1]})<br>` +
      `%{customdata[8]}: <b>%{customdata[2]}</b> (%{customdata[3]} pts) · Resid: <b>%{customdata[4]}</b><br>` +
      `<span style="color:#00E5FF;font-size:10px">👉 Click to Anchor Residual Monitor</span><extra></extra>`
  };

    // Subplot 2: Instantaneous Overvix Residual Monitor
    const thresh = isNdx ? currentNdxThreshold : currentThreshold;
    const isSessionBaseline = (corrAnchor.mode === 'prior_close' || corrAnchor.mode === 'daily_reset' || (!isAnchored && targetTf === '1D'));
    const alpha = isSessionBaseline ? rawIntercept : 0;

    // Calculate instantaneous Overvix residual series:
    // r(t) = volPt(t) - alpha + beta * assetPct(t)
    const residSeries = times.map((t, i) => {
      const sPct = assetPct[i];
      const vPt = volPt[i];
      if (sPct === null || vPt === null || sPct === undefined || vPt === undefined) {
        return null;
      }
      const r = vPt - alpha + beta * sPct;
      return Math.round(r * 10000) / 10000;
    });

    const posResid = residSeries.map(v => (v !== null ? Math.max(0, v) : null));
    const negResid = residSeries.map(v => (v !== null ? Math.min(0, v) : null));
    const residCustomdata = times.map((t, i) => {
      const r = residSeries[i];
      const rStr = (typeof r === 'number' && !isNaN(r)) ? (r >= 0 ? `+${r.toFixed(2)}` : r.toFixed(2)) : '-';
      const sRaw = (anchoredSeries.spotRaw && anchoredSeries.spotRaw[i] !== undefined && anchoredSeries.spotRaw[i] !== null)
        ? (typeof anchoredSeries.spotRaw[i] === 'number' ? anchoredSeries.spotRaw[i].toFixed(2) : anchoredSeries.spotRaw[i])
        : '-';
      const vRaw = (anchoredSeries.volRaw && anchoredSeries.volRaw[i] !== undefined && anchoredSeries.volRaw[i] !== null)
        ? (typeof anchoredSeries.volRaw[i] === 'number' ? anchoredSeries.volRaw[i].toFixed(2) : anchoredSeries.volRaw[i])
        : '-';
      const isSettle = Boolean(anchoredSeries.settlementMap && anchoredSeries.settlementMap[t]);
      const settleTag = isSettle ? "  <span style='color:#38BDF8;font-weight:bold'>🏛️ Official Close</span>" : "";
      return [rStr, sRaw, vRaw, settleTag];
    });

    // Emerald Green shading to zero when Residual > 0
    const tracePosFill = {
      x: times,
      y: posResid,
      mode: 'lines',
      line: { color: 'transparent', width: 0 },
      fill: 'tozeroy',
      fillcolor: 'rgba(16, 185, 129, 0.22)',
      xaxis: 'x',
      yaxis: 'y3',
      showlegend: false,
      hoverinfo: 'skip'
    };

    // Rose Red shading to zero when Residual < 0
    const traceNegFill = {
      x: times,
      y: negResid,
      mode: 'lines',
      line: { color: 'transparent', width: 0 },
      fill: 'tozeroy',
      fillcolor: 'rgba(244, 63, 94, 0.22)',
      xaxis: 'x',
      yaxis: 'y3',
      showlegend: false,
      hoverinfo: 'skip'
    };

    const traceResidual = {
      x: times,
      y: residSeries,
      customdata: residCustomdata,
      name: isNdx ? 'Over-VXN Residual' : 'Overvix Residual',
      mode: 'lines',
      line: { color: isNdx ? '#C084FC' : '#00E5FF', width: 1.8 },
      xaxis: 'x',
      yaxis: 'y3',
      hovertemplate: `<b>%{x|${timeHoverFmt}}</b>%{customdata[3]}<br>${isNdx ? 'Over-VXN' : 'Overvix'} Residual: %{customdata[0]} pts<br>${assetLabel}: %{customdata[1]} | ${volLabel}: %{customdata[2]}<extra></extra>`
    };

    const traceZeroLine = {
      x: [dStart, dEnd],
      y: [0.0, 0.0],
      mode: 'lines',
      name: 'Zero Baseline (0.0 pts)',
      line: { color: 'rgba(148, 163, 184, 0.5)', width: 1.2, dash: 'dash' },
      xaxis: 'x',
      yaxis: 'y3',
      showlegend: false,
      hoverinfo: 'skip'
    };

    const traceOvervixAlert = {
      x: [dStart, dEnd],
      y: [thresh, thresh],
      mode: 'lines',
      name: `${isNdx ? 'Over-VXN' : 'Overvix'} Alert (+${thresh.toFixed(1)} pts)`,
      line: { color: '#F43F5E', width: 1.5, dash: 'dash' },
      xaxis: 'x',
      yaxis: 'y3',
      showlegend: false,
      hoverinfo: 'skip'
    };

    const traceVolCrush = {
      x: [dStart, dEnd],
      y: [-thresh, -thresh],
      mode: 'lines',
      name: `Vol Crush (-${thresh.toFixed(1)} pts)`,
      line: { color: '#06B6D4', width: 1.2, dash: 'dot' },
      xaxis: 'x',
      yaxis: 'y3',
      showlegend: false,
      hoverinfo: 'skip'
    };

    const anchorSpotRawStr = (typeof corrAnchor.spotBase === 'number' && !isNaN(corrAnchor.spotBase)) ? corrAnchor.spotBase.toFixed(2) : '-';
    const anchorVolRawStr = (typeof corrAnchor.volBase === 'number' && !isNaN(corrAnchor.volBase)) ? corrAnchor.volBase.toFixed(2) : '-';

    // Anchor Origin Marker: glowing cyan dot at (anchorTime, 0.0) where both curves start
    const traceAnchorOrigin = (isAnchored && anchoredSeries.anchorTime && corrAnchor.mode !== 'daily_reset') ? {
      x: [anchoredSeries.anchorTime],
      y: [0.0],
      mode: 'markers',
      cliponaxis: false,
      name: '⚓ Anchor (0, 0)',
      marker: {
        color: '#00E5FF',
        size: 9,
        symbol: 'circle',
        line: { color: '#FFFFFF', width: 2 }
      },
      xaxis: 'x',
      yaxis: 'y',
      hovertemplate: `<b>⚓ Anchor Origin Point</b><br>Time: %{x|${timeHoverFmt}}<br>${assetLabel}: ${anchorSpotRawStr} (0.00%)<br>${volLabel}: ${anchorVolRawStr} (0.00 pts)<extra></extra>`,
      showlegend: false
    } : null;

    // Anchor Origin Marker on lower subplot: cyan glowing dot at (anchorTime, 0.0)
    const traceAnchorOriginY3 = (isAnchored && anchoredSeries.anchorTime && corrAnchor.mode !== 'daily_reset') ? {
      x: [anchoredSeries.anchorTime],
      y: [0.0],
      mode: 'markers',
      cliponaxis: false,
      name: '⚓ Anchor (0, 0)',
      marker: {
        color: '#00E5FF',
        size: 8,
        symbol: 'circle',
        line: { color: '#FFFFFF', width: 1.8 }
      },
      xaxis: 'x',
      yaxis: 'y3',
      hovertemplate: `<b>⚓ Anchor Origin Point</b><br>Time: %{x|${timeHoverFmt}}<br>Residual: 0.00 pts<br>${assetLabel}: ${anchorSpotRawStr} | ${volLabel}: ${anchorVolRawStr}<extra></extra>`,
      showlegend: false
    } : null;

    let maxAbsResid = thresh;
    for (let i = 0; i < residSeries.length; i++) {
      if (typeof residSeries[i] === 'number' && !isNaN(residSeries[i])) {
        const absVal = Math.abs(residSeries[i]);
        if (absVal > maxAbsResid) {
          maxAbsResid = absVal;
        }
      }
    }
    const y3Limit = Math.ceil((maxAbsResid * 1.18) * 10) / 10;
    const y3Range = [-y3Limit, y3Limit];

    let traceVixHighMarks = null;
    if (isVixHighsMarked && isEligibleTf && highEvents.length > 0) {
      const highX = highEvents.map(e => e.time);
      const highY = highEvents.map(e => volPt[e.idx]);
      const highColors = highEvents.map((e, i) => (i === lowestLowEventIdx ? '#EF4444' : '#F59E0B'));
      const highSizes = highEvents.map((e, i) => (i === lowestLowEventIdx ? 13 : 11));
      const highCustom = highEvents.map((e, i) => {
        const isLowestLow = (i === lowestLowEventIdx);
        const sPct = assetPct[e.idx];
        const sStr = (typeof sPct === 'number' && !isNaN(sPct)) ? (sPct >= 0 ? `+${sPct.toFixed(2)}%` : `${sPct.toFixed(2)}%`) : '-';
        const vPt = volPt[e.idx];
        const vPtStr = (typeof vPt === 'number' && !isNaN(vPt)) ? (vPt >= 0 ? `+${vPt.toFixed(2)}` : `${vPt.toFixed(2)}`) : '-';
        const rawSpot = (anchoredSeries.spotRaw && anchoredSeries.spotRaw[e.idx] !== undefined)
          ? (typeof anchoredSeries.spotRaw[e.idx] === 'number' ? anchoredSeries.spotRaw[e.idx].toFixed(2) : anchoredSeries.spotRaw[e.idx])
          : '-';
        const titleTag = isLowestLow ? `🚨 ${volLabel} High (Chart Lowest Low)` : `🔺 ${volLabel} High`;
        return [
          volLabel,                    // 0
          e.vixLevel.toFixed(2),       // 1
          assetLabel,                  // 2
          sStr,                        // 3
          vPtStr,                      // 4
          rawSpot,                     // 5
          titleTag                     // 6
        ];
      });

      traceVixHighMarks = {
        x: highX,
        y: highY,
        customdata: highCustom,
        mode: 'markers',
        name: `${volLabel} Highs`,
        marker: {
          symbol: isVolInverted ? 'triangle-down' : 'triangle-up',
          size: highSizes,
          color: highColors,
          line: { color: '#FFFFFF', width: 1.5 }
        },
        xaxis: 'x',
        yaxis: 'y2',
        hoverinfo: 'skip',
        showlegend: true
      };
    }

    const isDailyResetMultiDay = (corrAnchor.mode === 'daily_reset' && anchoredSeries.days && anchoredSeries.days.length > 1);
    const useSessionBreaks = isDailyResetMultiDay || sessionSegs.length > 1;
    const plotTraces = [];

    if (useSessionBreaks) {
      const segments = isDailyResetMultiDay
        ? anchoredSeries.days.map(d => {
            const idxs = anchoredSeries.dayMap[d];
            return { start: idxs[0], end: idxs[idxs.length - 1] + 1 };
          })
        : sessionSegs;

      // 1. Dual Ribbon Traces per session (strictly within each day's bounds)
      if (isBetaScaled && isVolInverted) {
        segments.forEach(seg => {
          const times_d = times.slice(seg.start, seg.end);
          const assetPct_d = assetPct.slice(seg.start, seg.end);
          const volPt_d = volPt.slice(seg.start, seg.end);

          const ribbonData = computeDualRibbonSeries(times_d, assetPct_d, volPt_d, beta);
          if (ribbonData && ribbonData.xArr.length > 0) {
            plotTraces.push(
              {
                x: ribbonData.xArr,
                y: ribbonData.vArr,
                mode: 'lines',
                line: { color: 'transparent', width: 0 },
                xaxis: 'x',
                yaxis: 'y',
                hoverinfo: 'skip',
                showlegend: false
              },
              {
                x: ribbonData.xArr,
                y: ribbonData.minArr,
                mode: 'lines',
                line: { color: 'transparent', width: 0 },
                fill: 'tonexty',
                fillcolor: 'rgba(244, 63, 94, 0.22)',
                xaxis: 'x',
                yaxis: 'y',
                hoverinfo: 'skip',
                showlegend: false
              },
              {
                x: ribbonData.xArr,
                y: ribbonData.vArr,
                mode: 'lines',
                line: { color: 'transparent', width: 0 },
                xaxis: 'x',
                yaxis: 'y',
                hoverinfo: 'skip',
                showlegend: false
              },
              {
                x: ribbonData.xArr,
                y: ribbonData.maxArr,
                mode: 'lines',
                line: { color: 'transparent', width: 0 },
                fill: 'tonexty',
                fillcolor: 'rgba(16, 185, 129, 0.22)',
                xaxis: 'x',
                yaxis: 'y',
                hoverinfo: 'skip',
                showlegend: false
              }
            );
          }
        });
      }

      // 2. Asset Lines per session
      segments.forEach((seg, sIdx) => {
        plotTraces.push({
          x: times.slice(seg.start, seg.end),
          y: assetPct.slice(seg.start, seg.end),
          customdata: assetCustomdata.slice(seg.start, seg.end),
          name: traceAsset.name,
          legendgroup: 'asset',
          showlegend: (sIdx === 0),
          mode: 'lines',
          line: { color: assetColor, width: 1.8 },
          xaxis: 'x',
          yaxis: 'y',
          hoverinfo: 'skip'
        });
      });

      // 3. Vol Lines per session
      segments.forEach((seg, sIdx) => {
        plotTraces.push({
          x: times.slice(seg.start, seg.end),
          y: volPt.slice(seg.start, seg.end),
          customdata: volCustomdata.slice(seg.start, seg.end),
          name: traceVol.name,
          legendgroup: 'vol',
          showlegend: (sIdx === 0),
          mode: 'lines',
          line: { color: volColor, width: 1.8 },
          xaxis: 'x',
          yaxis: 'y2',
          hoverinfo: 'skip'
        });
      });

      // Unified Constant Cursor Hover Trace (Single continuous trace across all timestamps)
      plotTraces.push({
        x: times,
        y: volPt,
        customdata: volCustomdata,
        name: traceVol.name,
        mode: 'lines',
        line: { color: 'transparent', width: 0 },
        xaxis: 'x',
        yaxis: 'y2',
        showlegend: false,
        hovertemplate: traceVol.hovertemplate
      });

      // 4. VIX Highs Markers (if any)
      if (traceVixHighMarks) {
        plotTraces.push(traceVixHighMarks);
      }

      // 5. Positive Residual Fill per session
      segments.forEach(seg => {
        plotTraces.push({
          x: times.slice(seg.start, seg.end),
          y: posResid.slice(seg.start, seg.end),
          mode: 'lines',
          line: { color: 'transparent', width: 0 },
          fill: 'tozeroy',
          fillcolor: 'rgba(16, 185, 129, 0.22)',
          xaxis: 'x',
          yaxis: 'y3',
          showlegend: false,
          hoverinfo: 'skip'
        });
      });

      // 6. Negative Residual Fill per session
      segments.forEach(seg => {
        plotTraces.push({
          x: times.slice(seg.start, seg.end),
          y: negResid.slice(seg.start, seg.end),
          mode: 'lines',
          line: { color: 'transparent', width: 0 },
          fill: 'tozeroy',
          fillcolor: 'rgba(244, 63, 94, 0.22)',
          xaxis: 'x',
          yaxis: 'y3',
          showlegend: false,
          hoverinfo: 'skip'
        });
      });

      // 7. Residual Lines per session
      segments.forEach((seg, sIdx) => {
        plotTraces.push({
          x: times.slice(seg.start, seg.end),
          y: residSeries.slice(seg.start, seg.end),
          customdata: residCustomdata.slice(seg.start, seg.end),
          name: traceResidual.name,
          legendgroup: 'resid',
          showlegend: (sIdx === 0),
          mode: 'lines',
          line: { color: isNdx ? '#C084FC' : '#00E5FF', width: 1.8 },
          xaxis: 'x',
          yaxis: 'y3',
          hoverinfo: 'skip'
        });
      });

      // Unified Constant Cursor Hover Trace on Subplot 2 (Single continuous trace across all timestamps)
      plotTraces.push({
        x: times,
        y: residSeries,
        customdata: residCustomdata,
        name: traceResidual.name,
        mode: 'lines',
        line: { color: 'transparent', width: 0 },
        xaxis: 'x',
        yaxis: 'y3',
        showlegend: false,
        hovertemplate: traceResidual.hovertemplate
      });

      // 8. Horizontal Reference Lines & Anchor Dots
      plotTraces.push(traceZeroLine, traceOvervixAlert, traceVolCrush);
      if (traceAnchorOrigin) {
        plotTraces.push(traceAnchorOrigin);
      }
      if (traceAnchorOriginY3) {
        plotTraces.push(traceAnchorOriginY3);
      }

    } else {
      if (dualRibbonTraces && dualRibbonTraces.length > 0) {
        plotTraces.push(...dualRibbonTraces);
      }
      plotTraces.push(traceAsset, traceVol);
      if (traceVixHighMarks) {
        plotTraces.push(traceVixHighMarks);
      }
      plotTraces.push(tracePosFill, traceNegFill, traceResidual, traceZeroLine, traceOvervixAlert, traceVolCrush);
      if (traceAnchorOrigin) {
        plotTraces.push(traceAnchorOrigin);
      }
      if (traceAnchorOriginY3) {
        plotTraces.push(traceAnchorOriginY3);
      }
    }

    // 9. Overvix Alert Markers on Session Close (Daily Reset mode)
    if (corrAnchor.mode === 'daily_reset' && anchoredSeries.days) {
      const alertCloseTimes = [];
      const alertCloseResids = [];
      const alertCloseCustomdata = [];
      const days = anchoredSeries.days;
      const dayMap = anchoredSeries.dayMap;
      const settledDays = anchoredSeries.settledDays || {};
      const settlementMap = anchoredSeries.settlementMap || {};

      days.forEach(d => {
        if (!settledDays[d]) return;
        const idxs = dayMap ? dayMap[d] : null;
        if (!idxs || idxs.length === 0) return;
        const termIdx = idxs[idxs.length - 1];
        const tClose = times[termIdx];
        if (tClose && tClose.length >= 16 && !settlementMap[tClose] && tClose.slice(11, 16) < '15:55') return;
        const rVal = residSeries[termIdx];

        // Trigger condition: official settled close residual >= +threshold
        if (typeof rVal === 'number' && !isNaN(rVal) && rVal >= thresh) {
          const rStr = (rVal >= 0 ? `+${rVal.toFixed(2)}` : rVal.toFixed(2)) + ' pts';

          const rawSpotNum = anchoredSeries.spotRaw ? anchoredSeries.spotRaw[termIdx] : null;
          const sRawFormatted = (typeof rawSpotNum === 'number' && !isNaN(rawSpotNum))
            ? rawSpotNum.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
            : (rawSpotNum || '-');

          const sPct = assetPct[termIdx];
          const sPctStr = (typeof sPct === 'number' && !isNaN(sPct))
            ? (sPct >= 0 ? `+${sPct.toFixed(2)}%` : `${sPct.toFixed(2)}%`)
            : '-';

          const rawVolNum = anchoredSeries.volRaw ? anchoredSeries.volRaw[termIdx] : null;
          const vRawFormatted = (typeof rawVolNum === 'number' && !isNaN(rawVolNum))
            ? rawVolNum.toFixed(2)
            : (rawVolNum || '-');

          const vPt = volPt[termIdx];
          const vPtStr = (typeof vPt === 'number' && !isNaN(vPt))
            ? (vPt >= 0 ? `+${vPt.toFixed(2)}` : `${vPt.toFixed(2)}`)
            : '-';

          alertCloseTimes.push(tClose);
          alertCloseResids.push(rVal);
          alertCloseCustomdata.push([
            rStr,           // 0: Overvix Residual
            sRawFormatted,  // 1: Spot close raw
            vRawFormatted,  // 2: Vol close raw
            sPctStr,        // 3: Spot %
            vPtStr,         // 4: Vol pt
            assetLabel,     // 5: Asset label (e.g. SPX)
            volLabel        // 6: Vol label (e.g. VIX)
          ]);
        }
      });

      if (alertCloseTimes.length > 0) {
        const traceOvervixAlertClose = {
          x: alertCloseTimes,
          y: alertCloseResids,
          customdata: alertCloseCustomdata,
          mode: 'markers',
          cliponaxis: false,
          name: isNdx ? 'Over-VXN Alert Close' : 'Overvix Alert Close',
          marker: {
            color: '#FF1744',
            size: 12,
            symbol: 'diamond',
            line: { color: '#FFFFFF', width: 2 }
          },
          hoverlabel: {
            bgcolor: 'rgba(15, 23, 42, 0.95)',
            bordercolor: '#FF1744',
            font: { family: 'monospace', size: 11, color: '#F8FAFC' },
            align: 'left'
          },
          hovertemplate:
            `<b>%{x|${timeHoverFmt}}</b>  <span style="color:#FF5370;font-weight:bold">🚨 ${isNdx ? 'OVER-VXN' : 'OVERVIX'} ALERT CLOSE</span><br>` +
            `${isNdx ? 'Over-VXN' : 'Overvix'} Residual: <b>%{customdata[0]}</b><br>` +
            `%{customdata[5]} Close: <b>%{customdata[1]} (%{customdata[3]})</b><br>` +
            `%{customdata[6]} Close: <b>%{customdata[2]} (%{customdata[4]} pts)</b><br>` +
            `<span style="color:#00E5FF;font-size:10px">👉 Click to Anchor at this Session Close</span><extra></extra>`,
          xaxis: 'x',
          yaxis: 'y3',
          showlegend: true
        };
        plotTraces.push(traceOvervixAlertClose);
      }
    }

    const sdOverlayIntra = (targetTf !== '1D')
      ? buildCorrSwingDivOverlay(times, assetPct, volPt, anchoredSeries.spotRaw, isNdx, assetLabel, volLabel, anchorShapes)
      : { traces: [], initialShapes: anchorShapes, hoverMeta: null };
    sdOverlayIntra.traces.forEach(tr => plotTraces.push(tr));
    if (corrChartElIntra) corrChartElIntra._sdHoverMeta = sdOverlayIntra.hoverMeta;

    const hasSpan = Boolean(dStart && dEnd && dStart !== dEnd);

    const layout = {
      paper_bgcolor: 'transparent',
      plot_bgcolor: 'transparent',
      autosize: true,
      height: getChartLayoutHeight('correlation-chart', 510),
      hovermode: 'x',
      dragmode: false,
      clickmode: 'event',
      hoverdistance: 20,
      hoverlabel: {
        bgcolor: 'rgba(15, 23, 42, 0.95)',
        bordercolor: '#00E5FF',
        font: { family: 'monospace', size: 11, color: '#F8FAFC' },
        align: 'left'
      },
      margin: { l: 55, r: 60, t: 25, b: 35 },
      xaxis: {
        anchor: 'y3',
        type: 'date',
        // Lock axis bounds to exact [dStart, dEnd] so Plotly marker-padding autorange cannot trap range into overnight/weekend rangebreaks
        range: hasSpan ? [dStart, dEnd] : undefined,
        autorange: !hasSpan,
        rangebreaks: rangebreaks,
        tickformat: tickformat,
        title: { text: xTitle, font: { color: '#94A3B8', size: 10 } },
        gridcolor: '#1e293b',
        tickfont: { color: '#94A3B8', size: 10 },
        showgrid: true,
        nticks: 10,
        ...getFullscreenRangesliderXAxisProps('correlation-chart'),
        showspikes: false
      },
      yaxis: {
        domain: [0.48, 1.0],
        title: { 
          text: isAnchored ? `${assetLabel} % Since Anchor` : `${assetLabel} % Move`, 
          font: { color: assetColor, size: 10 } 
        },
        range: dualRanges.range1,
        autorange: false,
        zeroline: true,
        zerolinecolor: 'rgba(148, 163, 184, 0.4)',
        zerolinewidth: 1,
        zerolinedash: 'dash',
        gridcolor: '#1e293b',
        tickfont: { color: assetColor, size: 10 },
        fixedrange: true
      },
      yaxis2: {
        domain: [0.48, 1.0],
        title: { 
          text: isAnchored 
            ? (isVolInverted 
                ? `${volLabel} Pt Since Anchor (Inv ▼)${isBetaScaled ? ` [β=${beta.toFixed(2)}]` : ''}` 
                : `${volLabel} Pt Since Anchor${isBetaScaled ? ` [β=${beta.toFixed(2)}]` : ''}`)
            : (isVolInverted 
                ? `${volLabel} Point Move (Inv ▼)${isBetaScaled ? ` [β=${beta.toFixed(2)}]` : ''}` 
                : `${volLabel} Point Move${isBetaScaled ? ` [β=${beta.toFixed(2)}]` : ''}`), 
          font: { color: volColor, size: 10 } 
        },
        overlaying: 'y',
        side: 'right',
        range: dualRanges.range2,
        autorange: false,
        zeroline: false,
        gridcolor: 'transparent',
        tickfont: { color: volColor, size: 10 },
        fixedrange: true
      },
      yaxis3: {
        domain: [0.0, 0.40],
        title: { text: isNdx ? 'Over-VXN Residual (pts)' : 'Residual (pts)', font: { color: isNdx ? '#C084FC' : '#00E5FF', size: 10 } },
        gridcolor: '#1e293b',
        tickfont: { color: isNdx ? '#C084FC' : '#00E5FF', size: 10 },
        range: y3Range,
        zeroline: false,
        fixedrange: true
      },
      legend: {
        orientation: 'h',
        x: 0,
        y: 1.12,
        font: { color: '#94A3B8', size: 10 }
      },
      shapes: sdOverlayIntra.initialShapes,
      annotations: anchorAnnotations,
      showlegend: true
    };

  lastCorrLiveAt = Date.now();
  const corrElIntra = document.getElementById('correlation-chart');
  if (corrElIntra) corrElIntra._defaultZoomReset = null;
  layout.uirevision = getChartUiRevision('correlation-chart', `${currentAssetPair}:${targetTf}`);
  Plotly.react('correlation-chart', plotTraces, layout, {
    responsive: true,
    displayModeBar: false
  }).then(attachCorrelationChartClickListener);
}

let lastAnchorClickTimestamp = 0;

function attachCorrelationChartClickListener() {
  const chartEl = document.getElementById('correlation-chart');
  if (!chartEl) return;
  setupCorrHoverTracking();
  attachDualPaneCrosshair('correlation-chart', 'rgba(0, 229, 255, 0.35)');

  // Re-bind plotly events on the chart element (Plotly.newPlot clears internal events on gd)
  if (typeof chartEl.removeAllListeners === 'function') {
    chartEl.removeAllListeners('plotly_click');
    chartEl.removeAllListeners('plotly_hover');
    chartEl.removeAllListeners('plotly_unhover');
  }
  chartEl.on('plotly_hover', function(eventData) {
    const meta = chartEl._sdHoverMeta;
    if (!meta || !eventData || !eventData.points || eventData.points.length === 0) return;
    const hoverDate = String(eventData.points[0].x || '').slice(0, 10);
    const targetItem = meta.byDate.get(hoverDate) || meta.defaultItem;
    const nextKey = targetItem ? targetItem.date : '';
    if (nextKey === meta.currentKey) return;
    meta.currentKey = nextKey;
    Plotly.relayout(chartEl, {
      shapes: (meta.baseShapes || []).concat(buildSwingDivConnectorShapes(targetItem))
    });
  });
  chartEl.on('plotly_unhover', function() {
    const meta = chartEl._sdHoverMeta;
    if (!meta) return;
    const defKey = meta.defaultItem ? meta.defaultItem.date : '';
    if (meta.currentKey === defKey) return;
    meta.currentKey = defKey;
    Plotly.relayout(chartEl, {
      shapes: (meta.baseShapes || []).concat(buildSwingDivConnectorShapes(meta.defaultItem))
    });
  });
  chartEl.on('plotly_click', function(eventData) {
    if (Date.now() - lastAnchorClickTimestamp < 300) return;
    if (!eventData || !eventData.points || eventData.points.length === 0) return;

    // Filter points to prefer full time-series data traces, avoiding 2-point boundary lines (zero line, alert, vol crush)
    const validNames = ['SPX % Move', 'SPX % Since Anchor', 'NDX % Move', 'NDX % Since Anchor',
                        'VIX Point Move', 'VIX Pt Since Anchor', 'VXN Point Move', 'VXN Pt Since Anchor',
                        'Daily Reset', 'Overvix Residual', 'Over-VXN Residual', 'VIX Highs', 'VXN Highs',
                        'Overvix Alert Close', 'Over-VXN Alert Close', 'Swing Long Div', 'Swing Short Div'];
    let chosenPt = eventData.points.find(p => p.data && validNames.some(name => p.data.name && p.data.name.includes(name)));
    if (!chosenPt) {
      // Pick any trace that is not a 2-point helper/boundary line
      chosenPt = eventData.points.find(p => p.data && p.data.x && p.data.x.length > 2);
    }
    if (!chosenPt) {
      chosenPt = eventData.points[0];
    }

    if (chosenPt && chosenPt.x !== undefined && chosenPt.x !== null) {
      lastAnchorClickTimestamp = Date.now();
      setCorrAnchor('custom', chosenPt.x);
    }
  });

  // Attach native DOM click listener to chart container once as bulletproof fallback
  if (!chartEl._hasDomClickListener) {
    chartEl._hasDomClickListener = true;
    chartEl.addEventListener('click', function(e) {
      if (Date.now() - lastAnchorClickTimestamp < 300) return;

      // Ignore clicks on legend items or plotly modebar controls
      if (e.target && (e.target.closest('.legend') || e.target.closest('.modebar') || e.target.closest('.hovertext'))) {
        return;
      }

      const fl = chartEl._fullLayout;
      if (!fl || !fl.xaxis) return;

      const rect = chartEl.getBoundingClientRect();
      const clickX = e.clientX - rect.left;
      const xaxis = fl.xaxis;

      const xOffset = (xaxis._offset !== undefined) ? xaxis._offset : 50;
      const xLength = (xaxis._length !== undefined) ? xaxis._length : (rect.width - 100);

      if (clickX >= xOffset && clickX <= xOffset + xLength) {
        // For 1D timeframe, proportional mapping across session times is 100% direct and jitter-free
        if (currentCorrTf === '1D') {
          const isNdx = (currentAssetPair === 'NDX');
          const c = getCorrDataset(isNdx, currentCorrTf);
          const times = (c && c.times) ? c.times : [];
          if (times.length > 0) {
            lastAnchorClickTimestamp = Date.now();
            const frac = Math.max(0, Math.min(1, (clickX - xOffset) / xLength));
            const idx = Math.round(frac * (times.length - 1));
            setCorrAnchor('custom', times[idx]);
            return;
          }
        }

        // Try axis coordinate conversion first for multi-day/rangebreak horizons
        if (typeof xaxis.p2c === 'function') {
          const dataCoord = xaxis.p2c(clickX - xOffset);
          if (dataCoord !== undefined && dataCoord !== null) {
            lastAnchorClickTimestamp = Date.now();
            setCorrAnchor('custom', dataCoord);
            return;
          }
        }

        // Secondary fallback: proportional index across session times
        const isNdx = (currentAssetPair === 'NDX');
        const c = getCorrDataset(isNdx, currentCorrTf);
        const times = (c && c.times) ? c.times : [];
        if (times.length > 0) {
          lastAnchorClickTimestamp = Date.now();
          const frac = Math.max(0, Math.min(1, (clickX - xOffset) / xLength));
          const idx = Math.round(frac * (times.length - 1));
          setCorrAnchor('custom', times[idx]);
        }
      }
    });
  }
}

// ==============================================================================
// VIX FUTURES TERM STRUCTURE & BACKWARDATION UI ENGINE
// ==============================================================================

let lastVixFuturesData = null;
let lastSpotVixVal = null;

  // ============================================================================
  // COMPOSITE FAIR VIX ENGINE (CARD 2 POPOVER, CARD 1 TAB & ROW 3 MONITOR)
  // ============================================================================

function getActiveFairVixPayload(data) {
  if (!data) return null;
  const isNdx = (currentAssetPair === 'NDX');
  if (isNdx) {
    return (data.ndx && data.ndx.fair_vix) ? data.ndx.fair_vix : null;
  }
  if (!data.is_historical && isGthEnabled && data.session_status === 'GTH_ACTIVE' && data.gth && data.gth.fair_vix && typeof data.gth.fair_vix.combined === 'number') {
    return data.gth.fair_vix;
  }
  return data.fair_vix || null;
}

function getActiveFairVixModelBoot(bootOverride = null) {
  const isNdx = (currentAssetPair === 'NDX');
  const activeBoot = bootOverride || ((currentViewMode === 'historical' && cachedHistoricalData) ? cachedHistoricalData : cachedBootstrap);
  if (!activeBoot) return {};
  const liveRef = (currentViewMode === 'live' && lastLiveUpdatePayload) ? lastLiveUpdatePayload : activeBoot;
  if (!isNdx && !activeBoot.is_historical && isGthEnabled && liveRef && liveRef.session_status === 'GTH_ACTIVE' && activeBoot.gth && activeBoot.gth.fair_vix && activeBoot.gth.fair_vix.curve) {
    return activeBoot.gth.fair_vix;
  }
  return (isNdx ? (activeBoot.ndx && activeBoot.ndx.fair_vix) : activeBoot.fair_vix) || {};
}

function syncFvBasisFromBlend(blendMode) {
  if (blendMode === 'pdv_only') {
    currentFvBasis = 'pdv';
  } else if (blendMode === 'quad_only') {
    currentFvBasis = 'quad';
  } else {
    currentFvBasis = 'composite';
    if (blendMode === 'equal' || blendMode === 'r2_weighted') {
      lastCompositeBlendMode = blendMode;
    }
  }
}

function getBasisLabelInfo(basis = currentFvBasis) {
  if (basis === 'pdv') return { shortName: 'PDV Fair', titleName: 'PDV-4 Fair', chartLabel: 'PDV Fair' };
  if (basis === 'quad') return { shortName: 'Quad Fair', titleName: 'EWM Quad Fair', chartLabel: 'EWM Quad Fair' };
  return { shortName: 'Comp Fair', titleName: 'Composite Fair', chartLabel: 'Composite Fair' };
}

function evalPdvFromParams(p, spotVal) {
  if (!p) return null;
  if (typeof p.prev_spot === 'number' && p.prev_spot > 0 && typeof p.pdv_b0 === 'number' && typeof spotVal === 'number' && spotVal > 0) {
    const lr = Math.log(Math.max(spotVal, 1e-6) / p.prev_spot);
    const r1f = ((1.0 - PDV_A_R1F) * (p.pdv_r1f || 0.0) + PDV_A_R1F * lr) * 25200.0;
    const r1s = ((1.0 - PDV_A_R1S) * (p.pdv_r1s || 0.0) + PDV_A_R1S * lr) * 25200.0;
    const s2f = Math.sqrt(Math.max(0.0, ((1.0 - PDV_A_R2F) * (p.pdv_v2f || 0.0) + PDV_A_R2F * (lr * lr)) * 252.0)) * 100.0;
    const s2s = Math.sqrt(Math.max(0.0, ((1.0 - PDV_A_R2S) * (p.pdv_v2s || 0.0) + PDV_A_R2S * (lr * lr)) * 252.0)) * 100.0;
    const raw = p.pdv_b0 + (p.pdv_b1f || 0.0) * r1f + (p.pdv_b1s || 0.0) * r1s + (p.pdv_b2f || 0.0) * s2f + (p.pdv_b2s || 0.0) * s2s;
    return Math.max(6.0, raw);
  }
  return (typeof p.fair_pdv === 'number') ? p.fair_pdv : ((typeof p.fair_m2 === 'number') ? p.fair_m2 : null);
}

function resolveFairWeightsForBasis(p, basis = currentFvBasis) {
  if (basis === 'pdv') return { wPdv: 1.0, wQuad: 0.0 };
  if (basis === 'quad') return { wPdv: 0.0, wQuad: 1.0 };
  let wPdv = (p && typeof p.w_pdv === 'number') ? p.w_pdv : ((p && typeof p.w_m2 === 'number') ? p.w_m2 : 0.45);
  let wQuad = (p && typeof p.w_quad === 'number') ? p.w_quad : ((p && typeof p.w_m4 === 'number') ? p.w_m4 : 0.55);
  // If switching back to Composite client-side before backend refresh finishes after pdv_only/quad_only
  if (wPdv <= 0.001 || wQuad <= 0.001) {
    if (lastCompositeBlendMode === 'equal') {
      wPdv = 0.5;
      wQuad = 0.5;
    } else {
      const qR2 = (p && typeof p.quad_r2 === 'number') ? Math.max(0, p.quad_r2) : 0.5;
      const pR2 = (p && typeof p.pdv_r2 === 'number') ? Math.max(0, p.pdv_r2) : 0.5;
      const tot = qR2 + pR2;
      wQuad = tot > 1e-6 ? Math.max(0.30, Math.min(0.70, qR2 / tot)) : 0.55;
      wPdv = 1.0 - wQuad;
    }
  }
  return { wPdv, wQuad };
}

function resolveFairByBasis(fPdv, fQuad, paramObj, basis = currentFvBasis) {
  if (basis === 'pdv') return fPdv;
  if (basis === 'quad') return fQuad;
  if (typeof fPdv !== 'number') return fQuad;
  if (typeof fQuad !== 'number') return fPdv;
  const { wPdv, wQuad } = resolveFairWeightsForBasis(paramObj, 'composite');
  return wPdv * fPdv + wQuad * fQuad;
}

function getBasisFairFromPayload(fvLive) {
  if (!fvLive) return null;
  const fPdv = (typeof fvLive.fair_pdv === 'number') ? fvLive.fair_pdv : fvLive.fair_m2_rv_vrp;
  const fQuad = fvLive.fair_m4_quad;
  const val = resolveFairByBasis(fPdv, fQuad, fvLive, currentFvBasis);
  return (typeof val === 'number') ? val : fvLive.combined;
}

function updateFvBasisButtonsUI() {
  const btnComp = document.getElementById('btn-fv-basis-composite');
  const btnPdv = document.getElementById('btn-fv-basis-pdv');
  const btnQuad = document.getElementById('btn-fv-basis-quad');
  const idleCls = "px-2 py-1.5 rounded-md text-xs font-semibold text-slate-400 hover:text-white transition whitespace-nowrap";
  if (btnComp) btnComp.className = (currentFvBasis === 'composite') ? "px-2 py-1.5 rounded-md text-xs font-semibold bg-amber-500 text-black shadow-sm transition whitespace-nowrap" : idleCls;
  if (btnPdv) btnPdv.className = (currentFvBasis === 'pdv') ? "px-2 py-1.5 rounded-md text-xs font-semibold bg-emerald-500 text-black shadow-sm transition whitespace-nowrap" : idleCls;
  if (btnQuad) btnQuad.className = (currentFvBasis === 'quad') ? "px-2 py-1.5 rounded-md text-xs font-semibold bg-purple-500 text-white shadow-sm transition whitespace-nowrap" : idleCls;
}

function setFairVixBasis(basis, syncBackend = true) {
  if (!['composite', 'pdv', 'quad'].includes(basis)) return;
  currentFvBasis = basis;
  currentFvBlend = (basis === 'pdv') ? 'pdv_only' : ((basis === 'quad') ? 'quad_only' : lastCompositeBlendMode);
  updateFvBasisButtonsUI();

  const selFvBlend = document.getElementById('select-fv-blend');
  if (selFvBlend) selFvBlend.value = currentFvBlend;

  const activeData = (currentViewMode === 'historical' && cachedHistoricalData)
    ? cachedHistoricalData
    : (lastLiveUpdatePayload || cachedBootstrap);
  if (activeData) {
    updateFairVixUI(activeData);
  }
  if (currentOvervixChartMode === 'fair') {
    const bootSrc = (currentViewMode === 'historical' && cachedHistoricalData) ? cachedHistoricalData : cachedBootstrap;
    if (bootSrc) renderFairVixScatterChart(bootSrc);
  }
  lastFvLiveSig = '';
  renderFairVixMonitorChart(currentFvTf);

  if (syncBackend && currentViewMode === 'live') {
    userBasisOverrideAt = Date.now();
    fetch('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fair_vix_blend: currentFvBlend })
    })
      .then(res => res.ok ? bootstrapData() : null)
      .catch(err => console.warn('[FairVix] Failed syncing basis config:', err));
  }
}

function renderFairVixMiniChart(fvLive, fvBoot) {
  const chartEl = document.getElementById('pop-fair-vix-chart');
  if (!chartEl || !fvBoot) return;
  const sc = fvBoot.scatter_60d || {};
  const cv = fvBoot.curve || {};
  if (!Array.isArray(sc.spot) || sc.spot.length === 0) return;

  const isNdx = (currentAssetPair === 'NDX');
  const assetLbl = isNdx ? 'NDX' : 'SPX';
  const volLbl = isNdx ? 'VXN' : 'VIX';
  const liveSpot = fvLive.live_spot;
  const liveVol = fvLive.live_vol;
  const headlineFair = getBasisFairFromPayload(fvLive);
  const basisInfo = getBasisLabelInfo(currentFvBasis);

  const miniSig = `${currentAssetPair}|${currentFvBasis}|${liveSpot}|${liveVol}|${headlineFair}|${sc.spot.length}`;
  if (miniSig === lastFvMiniSig && chartEl.data && chartEl.data.length > 0) return;
  lastFvMiniSig = miniSig;

  const traces = [
    {
      x: sc.spot,
      y: sc.vol,
      text: sc.dates || [],
      mode: 'markers',
      name: '60D',
      marker: { color: isNdx ? 'rgba(192,132,252,0.55)' : 'rgba(230,211,133,0.55)', size: 5 },
      hovertemplate: `%{text}<br>${assetLbl}: %{x:,.2f}<br>${volLbl}: %{y:.2f}<extra></extra>`
    }
  ];

  if (Array.isArray(cv.spot) && cv.spot.length > 0) {
    traces.push({
      x: cv.spot,
      y: cv.vix_quad,
      mode: 'lines',
      name: 'EWM Quad',
      line: { color: '#A855F7', width: 2, shape: 'spline' },
      hovertemplate: 'EWM Quad Fair: %{y:.2f}<extra></extra>'
    });
  }

  if (Array.isArray(cv.pdv_spot) && Array.isArray(cv.vix_pdv) && cv.pdv_spot.length > 0) {
    traces.push({
      x: cv.pdv_spot,
      y: cv.vix_pdv,
      mode: 'lines',
      name: 'PDV-4',
      line: { color: '#10B981', width: 1.8, dash: 'dash', shape: 'spline' },
      hovertemplate: 'PDV-4 Fair: %{y:.2f}<extra></extra>'
    });
  }

  if (typeof liveSpot === 'number' && typeof headlineFair === 'number') {
    traces.push({
      x: [liveSpot],
      y: [headlineFair],
      mode: 'markers',
      name: basisInfo.titleName,
      marker: { color: '#F59E0B', size: 9, symbol: 'diamond', line: { color: '#0F172A', width: 1.5 } },
      hovertemplate: `<b>${basisInfo.titleName}</b>: ${headlineFair.toFixed(2)}<extra></extra>`
    });
  }

  if (typeof liveSpot === 'number' && typeof liveVol === 'number') {
    traces.push({
      x: [liveSpot],
      y: [liveVol],
      mode: 'markers',
      name: `Live ${volLbl}`,
      marker: { color: '#00E5FF', size: 9, line: { color: '#FFFFFF', width: 1.5 } },
      hovertemplate: `<b>Live ${volLbl}</b>: ${liveVol.toFixed(2)}<extra></extra>`
    });
  }

  Plotly.react(chartEl, traces, {
    height: 140,
    margin: { l: 30, r: 10, t: 10, b: 24 },
    paper_bgcolor: 'rgba(0,0,0,0)',
    plot_bgcolor: 'rgba(0,0,0,0)',
    showlegend: false,
    hovermode: 'closest',
    xaxis: {
      tickfont: { size: 9, color: '#94A3B8' },
      gridcolor: 'rgba(51, 65, 85, 0.25)',
      zeroline: false
    },
    yaxis: {
      tickfont: { size: 9, color: '#94A3B8' },
      gridcolor: 'rgba(51, 65, 85, 0.35)',
      zeroline: false
    }
  }, { displayModeBar: false, responsive: true });
}

function updateFairVixUI(data) {
  const fv = getActiveFairVixPayload(data);
  const fvBoot = getActiveFairVixModelBoot();
  lastFairVixData = fv;

  const fairVal = getBasisFairFromPayload(fv);
  const fPdv = fv ? ((typeof fv.fair_pdv === 'number') ? fv.fair_pdv : fv.fair_m2_rv_vrp) : null;
  const fQuad = fv ? fv.fair_m4_quad : null;
  const fHar = fv ? ((typeof fv.fair_har === 'number') ? fv.fair_har : fv.fair_m2_rv_vrp) : null;

  const kpiLineEl = document.getElementById('kpi-vix-fair-line');
  const kpiVrpEl = document.getElementById('kpi-vix-vrp-line');
  if (!fv || typeof fairVal !== 'number' || typeof fv.live_vol !== 'number') {
    if (kpiLineEl) kpiLineEl.textContent = 'Fair: --.-- (--.-)';
    if (kpiVrpEl) kpiVrpEl.textContent = 'Live VRP: --.-';
    return;
  }

  const isNdx = (currentAssetPair === 'NDX');
  const volLbl = isNdx ? 'VXN' : 'VIX';
  const thr = isNdx ? currentNdxThreshold : currentSpxThreshold;
  const gapPts = fv.live_vol - fairVal;
  const gapPct = fairVal > 0 ? (gapPts / fairVal * 100.0) : 0.0;
  const regime = (gapPts >= thr) ? 'RICH' : ((gapPts <= -thr) ? 'CHEAP' : 'FAIR');
  const { wPdv, wQuad } = resolveFairWeightsForBasis(fv, currentFvBasis);
  const bandLo = (typeof fPdv === 'number' && typeof fQuad === 'number') ? Math.min(fPdv, fQuad) : fairVal;
  const bandHi = (typeof fPdv === 'number' && typeof fQuad === 'number') ? Math.max(fPdv, fQuad) : fairVal;
  const basisInfo = getBasisLabelInfo(currentFvBasis);

  const gSign = gapPts >= 0 ? '+' : '';
  const gColorCls = regime === 'RICH' ? 'text-rose-400' : (regime === 'CHEAP' ? 'text-emerald-400' : 'text-amber-300/90');
  if (kpiLineEl) {
    kpiLineEl.textContent = `Fair: ${fairVal.toFixed(2)} (${gSign}${gapPts.toFixed(1)})`;
    kpiLineEl.className = `text-[10px] font-mono mt-0.5 truncate ${gColorCls}`;
  }
  if (kpiVrpEl) {
    if (typeof fv.vrp_live === 'number') {
      const vSign = fv.vrp_live >= 0 ? '+' : '';
      const vColorCls = fv.vrp_live < 0 ? 'text-rose-400' : (fv.vrp_live >= 4.0 ? 'text-amber-300' : 'text-emerald-400');
      kpiVrpEl.textContent = `Live VRP: ${vSign}${fv.vrp_live.toFixed(1)}`;
      kpiVrpEl.className = `text-[10px] font-mono mt-0.5 truncate ${vColorCls}`;
      kpiVrpEl.title = `Live VRP = ${volLbl} (${fv.live_vol.toFixed(2)}) − 21D RV (${typeof fv.rv_21d === 'number' ? fv.rv_21d.toFixed(2) : '--'})`;
    } else {
      kpiVrpEl.textContent = 'Live VRP: --.-';
      kpiVrpEl.className = 'text-[10px] font-mono text-slate-400 mt-0.5 truncate';
    }
  }

  // Popover DOM Updates
  const popTitle = document.getElementById('pop-fv-title');
  const popBadge = document.getElementById('pop-fv-badge');
  const popCombined = document.getElementById('pop-fv-combined');
  const popBand = document.getElementById('pop-fv-band');
  const popGap = document.getElementById('pop-fv-gap');
  const popGapPct = document.getElementById('pop-fv-gap-pct');
  const popImp = document.getElementById('pop-fv-imp-move');
  const popReal = document.getElementById('pop-fv-real-move');
  const popRvTag = document.getElementById('pop-fv-rv-tag');
  const popPdvDet = document.getElementById('pop-fv-pdv-detail');
  const popPdvWt = document.getElementById('pop-fv-pdv-wt');
  const popPdvVal = document.getElementById('pop-fv-pdv-val');
  const popM2Det = document.getElementById('pop-fv-m2-detail');
  const popM2Val = document.getElementById('pop-fv-m2-val');
  const popM4Det = document.getElementById('pop-fv-m4-detail');
  const popM4Wt = document.getElementById('pop-fv-m4-wt');
  const popM4Val = document.getElementById('pop-fv-m4-val');
  const popDesc = document.getElementById('pop-fv-desc');

  if (popTitle) popTitle.innerHTML = `<span>🎯</span><span>${basisInfo.titleName} ${volLbl} Model</span>`;
  if (popBadge) {
    popBadge.textContent = regime;
    if (regime === 'RICH') {
      popBadge.className = 'text-[10px] px-1.5 py-0.5 rounded font-bold uppercase bg-rose-950/90 text-rose-300 border border-rose-700';
    } else if (regime === 'CHEAP') {
      popBadge.className = 'text-[10px] px-1.5 py-0.5 rounded font-bold uppercase bg-emerald-950/90 text-emerald-300 border border-emerald-700';
    } else {
      popBadge.className = 'text-[10px] px-1.5 py-0.5 rounded font-bold uppercase bg-amber-950/80 text-amber-300 border border-amber-700';
    }
  }
  if (popCombined) popCombined.textContent = fairVal.toFixed(2);
  if (popBand) popBand.textContent = `Band: ${bandLo.toFixed(1)}–${bandHi.toFixed(1)}`;
  if (popGap) {
    popGap.textContent = `${gSign}${gapPts.toFixed(2)} pts`;
    popGap.className = `text-xs font-bold font-mono ${regime === 'RICH' ? 'text-rose-400' : (regime === 'CHEAP' ? 'text-emerald-400' : 'text-white')}`;
  }
  if (popGapPct) popGapPct.textContent = `(${gSign}${gapPct.toFixed(1)}%)`;
  if (popImp) popImp.textContent = `±${fv.implied_daily_move_pct.toFixed(2)}%`;
  if (popReal) popReal.textContent = `Real 10D: ±${fv.realized_daily_move_pct.toFixed(2)}%`;
  if (popRvTag) popRvTag.textContent = `${fv.rv_method || 'RV'} | Exp RV: ${fv.expected_rv.toFixed(1)}%`;

  if (popPdvDet) popPdvDet.textContent = `R1(3.5/35d) & √R2(5/45d) | R²: ${(fv.pdv_r2 || 0).toFixed(3)}`;
  if (popPdvWt) popPdvWt.textContent = `${Math.round(wPdv * 100)}%`;
  if (popPdvVal) popPdvVal.textContent = (typeof fPdv === 'number') ? fPdv.toFixed(2) : '--.--';

  if (popM4Det) popM4Det.textContent = `DD: -${fv.drawdown_pct.toFixed(2)}% (Peak ${fv.peak_60d.toLocaleString('en-US', { maximumFractionDigits: 0 })}) | R²: ${fv.quad_r2.toFixed(3)} | c2: ${fv.quad_c2.toFixed(3)}`;
  if (popM4Wt) popM4Wt.textContent = `${Math.round(wQuad * 100)}%`;
  if (popM4Val) popM4Val.textContent = (typeof fQuad === 'number') ? fQuad.toFixed(2) : '--.--';

  if (popM2Det) {
    if (fv.vrp_mode !== 'fixed' && typeof fv.ew_dn10 === 'number') {
      popM2Det.textContent = `EWMA 5/21/Dn10: ${fv.ew_5d.toFixed(1)}/${fv.ew_21d.toFixed(1)}/${fv.ew_dn10.toFixed(1)} | R²: ${(fv.har_r2 || 0).toFixed(2)} | VRP: ${fv.vrp_base >= 0 ? '+' : ''}${fv.vrp_base.toFixed(1)}`;
    } else {
      popM2Det.textContent = `RV 5/10/21: ${fv.rv_5d.toFixed(1)}/${fv.rv_10d.toFixed(1)}/${fv.rv_21d.toFixed(1)} | VRP: +${fv.vrp_base.toFixed(1)} (Live ${fv.vrp_live >= 0 ? '+' : ''}${fv.vrp_live.toFixed(1)})`;
    }
  }
  if (popM2Val) popM2Val.textContent = (typeof fHar === 'number') ? fHar.toFixed(2) : '--.--';

  if (popDesc) {
    const dir = gapPts > 0.5 ? 'above' : (gapPts < -0.5 ? 'below' : 'near');
    const harNote = (typeof fHar === 'number') ? ` Standalone HAR-RV signal: ${fHar.toFixed(2)} (unblended).` : '';
    popDesc.textContent = `${volLbl} (${fv.live_vol.toFixed(2)}) trades ${Math.abs(gapPts).toFixed(2)} pts ${dir} ${basisInfo.titleName} (${fairVal.toFixed(2)}). PDV-4 implies ${typeof fPdv === 'number' ? fPdv.toFixed(2) : '--'} vs 252D EWM Quad at ${typeof fQuad === 'number' ? fQuad.toFixed(2) : '--'}.${harNote}`;
  }

  // Keep Row 3 live HUD numbers & regime pill fresh at 1 Hz even between throttled chart redraws
  const setHudTxt = (id, txt, cls) => {
    const el = document.getElementById(id);
    if (el) {
      el.textContent = txt;
      if (cls) el.className = cls;
    }
  };
  setHudTxt('fv-hud-fair-lbl', basisInfo.shortName);
  setHudTxt('fv-hud-res-lbl', currentFvBasis === 'pdv' ? 'PDV Res' : (currentFvBasis === 'quad' ? 'Quad Res' : 'Comp Res'));
  setHudTxt('fv-hud-live', fv.live_vol.toFixed(2));
  setHudTxt('fv-hud-fair', fairVal.toFixed(2));
  if (typeof fPdv === 'number') setHudTxt('fv-hud-pdv', fPdv.toFixed(2));
  if (typeof fQuad === 'number') setHudTxt('fv-hud-m4', fQuad.toFixed(2));
  if (typeof fHar === 'number') setHudTxt('fv-hud-m2', fHar.toFixed(2));
  setHudTxt('fv-hud-comp-res', `${gSign}${gapPts.toFixed(2)} pts`, gapPts >= thr ? 'text-rose-400 font-bold' : (gapPts <= -thr ? 'text-emerald-400 font-bold' : 'text-amber-300 font-bold'));
  const fvRegPill = document.getElementById('fv-regime-pill');
  if (fvRegPill) {
    fvRegPill.textContent = `${regime} (${gSign}${gapPts.toFixed(2)} pts)`;
    fvRegPill.className = regime === 'RICH'
      ? 'text-[10px] uppercase font-bold tracking-wider px-2 py-0.5 rounded bg-rose-950/90 text-rose-300 border border-rose-700'
      : (regime === 'CHEAP'
        ? 'text-[10px] uppercase font-bold tracking-wider px-2 py-0.5 rounded bg-emerald-950/90 text-emerald-300 border border-emerald-700'
        : 'text-[10px] uppercase font-bold tracking-wider px-2 py-0.5 rounded bg-amber-950/80 text-amber-300 border border-amber-700');
  }

  const popoverFv = document.getElementById('popover-fair-vix');
  if (popoverFv && !popoverFv.classList.contains('hidden')) {
    renderFairVixMiniChart(fv, fvBoot);
  }
}

function renderFairVixScatterChart(bootstrap) {
  const isNdx = (currentAssetPair === 'NDX');
  const assetLbl = isNdx ? 'NDX' : 'SPX';
  const volLbl = isNdx ? 'VXN' : 'VIX';
  const thr = isNdx ? currentNdxThreshold : currentSpxThreshold;
  const gthMode = (!isNdx && !bootstrap.is_historical && isGthEnabled);
  const fvBoot = getActiveFairVixModelBoot(bootstrap);
  const activePayload = lastLiveUpdatePayload || bootstrap;
  const fvLive = getActiveFairVixPayload(activePayload) || fvBoot;
  const sc = fvBoot.scatter_60d || {};
  const cv = fvBoot.curve || {};

  const headlineFair = getBasisFairFromPayload(fvLive);
  const fPdv = (typeof fvLive.fair_pdv === 'number') ? fvLive.fair_pdv : fvBoot.fair_pdv;
  const fHar = (typeof fvLive.fair_har === 'number') ? fvLive.fair_har : fvLive.fair_m2_rv_vrp;
  const basisInfo = getBasisLabelInfo(currentFvBasis);

  const spTitle = document.getElementById('spotvol-title');
  if (spTitle) spTitle.textContent = `${assetLbl} Fair ${volLbl} Curve (EWM Quad + PDV-4)`;
  const spSub = document.getElementById('spotvol-sub');
  if (spSub && typeof headlineFair === 'number') {
    const pdvR2Txt = typeof fvLive.pdv_r2 === 'number' ? fvLive.pdv_r2.toFixed(2) : (fvBoot.pdv_r2 ? fvBoot.pdv_r2.toFixed(2) : '--');
    const harTxt = typeof fHar === 'number' ? ` · HAR-RV Signal ${fHar.toFixed(2)}` : '';
    spSub.textContent = `252D EWM Quad (60D DD, R²=${(fvLive.quad_r2 || 0).toFixed(2)}) + PDV-4 (R²=${pdvR2Txt}) → ${basisInfo.shortName} ${headlineFair.toFixed(2)}${harTxt}`;
  }

  const targetData = (isNdx && bootstrap.ndx && bootstrap.ndx.overvix) ? bootstrap.ndx : bootstrap;
  const gthTrail = (gthMode && bootstrap.overvix && bootstrap.overvix.intraday_trail_gth) ? bootstrap.overvix.intraday_trail_gth : null;
  const rthTrail = (targetData.overvix && targetData.overvix.intraday_trail) ? targetData.overvix.intraday_trail : { spot_raw: [], vol_raw: [], times: [] };
  const trail = (gthTrail && gthTrail.x && gthTrail.x.length > 0) ? gthTrail : rthTrail;

  const spotHist = sc.spot || [];
  const volHist = sc.vol || [];
  const ddHist = sc.dd_pct || [];
  const datesHist = sc.dates || [];
  const nHist = spotHist.length;
  const histSizes = nHist <= 1 ? 8 : spotHist.map((_, i) => Number((4.0 + (8.5 - 4.0) * (i / (nHist - 1))).toFixed(2)));

  const liveSpot = (fvLive && typeof fvLive.live_spot === 'number') ? fvLive.live_spot : (trail.spot_raw && trail.spot_raw.length ? trail.spot_raw[trail.spot_raw.length - 1] : null);
  const liveVol = (fvLive && typeof fvLive.live_vol === 'number') ? fvLive.live_vol : (trail.vol_raw && trail.vol_raw.length ? trail.vol_raw[trail.vol_raw.length - 1] : null);

  const allSpots = spotHist.concat(cv.spot || []).concat(liveSpot ? [liveSpot] : []);
  const minSpot = allSpots.length ? Math.min(...allSpots) : 6000;
  const maxSpot = allSpots.length ? Math.max(...allSpots) : 7500;

  const gapPts = (typeof liveVol === 'number' && typeof headlineFair === 'number') ? (liveVol - headlineFair) : fvLive.gap_pts;
  const liveRegime = (typeof gapPts === 'number') ? (gapPts >= thr ? 'RICH' : (gapPts <= -thr ? 'CHEAP' : 'FAIR')) : (fvLive.regime || 'FAIR');

  const darkHoverlabel = {
    bgcolor: 'rgba(15, 23, 42, 0.95)',
    bordercolor: '#F59E0B',
    font: { family: 'monospace', size: 11, color: '#F8FAFC' },
    align: 'left'
  };

  const hasPdvCurve = Array.isArray(cv.pdv_spot) && Array.isArray(cv.vix_pdv) && cv.pdv_spot.length > 0;

  const traces = [
    // 0: 60D Historical Scatter (Spot vs Vol)
    {
      x: spotHist,
      y: volHist,
      text: datesHist,
      customdata: ddHist,
      mode: 'markers',
      name: `${assetLbl} 60D History`,
      marker: {
        color: isNdx ? '#C084FC' : '#E6D385',
        size: histSizes,
        opacity: 0.78,
        line: { color: isNdx ? '#9333EA' : '#B39F50', width: 0.75 }
      },
      hoverlabel: darkHoverlabel,
      hovertemplate: getFairVixHistoricalDotHoverTemplate(assetLbl, volLbl),
      visible: true
    },
    // 1: 60D Quadratic ±1σ Band
    {
      x: (cv.spot || []).concat([...(cv.spot || [])].reverse()),
      y: (cv.upper_1sd || []).concat([...(cv.lower_1sd || [])].reverse()),
      fill: 'toself',
      fillcolor: 'rgba(168, 85, 247, 0.12)',
      line: { color: 'transparent' },
      name: 'Quad ±1σ Band',
      hoverinfo: 'skip',
      showlegend: false
    },
    // 2: 252D EWM Quadratic Drawdown Fit Curve
    {
      x: cv.spot || [],
      y: cv.vix_quad || [],
      customdata: cv.dd_pct || [],
      mode: 'lines',
      name: '252D EWM Quad Curve',
      line: { color: '#A855F7', width: 2.2, shape: 'spline' },
      hoverlabel: darkHoverlabel,
      hovertemplate: `EWM Quad Fair @ ${assetLbl} %{x:,.2f} (-%{customdata:.2f}% DD): <b>%{y:.2f}</b><extra></extra>`
    },
    // 3: Live PDV-4 Today Spot-Vol Curve (bounded 1-day excursion around prior close)
    {
      x: hasPdvCurve ? cv.pdv_spot : [],
      y: hasPdvCurve ? cv.vix_pdv : [],
      customdata: (cv.pdv_ret_pct || []).map(v => (v >= 0 ? '+' : '') + Number(v).toFixed(2)),
      mode: 'lines',
      name: `PDV-4 Curve (${typeof fPdv === 'number' ? fPdv.toFixed(2) : '--'})`,
      line: { color: '#10B981', width: 2.2, dash: 'dash', shape: 'spline' },
      hoverlabel: darkHoverlabel,
      hovertemplate: `<b>PDV-4 Fair</b> @ ${assetLbl} %{x:,.2f} (%{customdata}% today): <b>%{y:.2f}</b><extra></extra>`,
      visible: hasPdvCurve
    },
    // 4: Today's Intraday Trail (Spot vs Vol)
    {
      x: trail.spot_raw || [],
      y: trail.vol_raw || [],
      text: trail.times || [],
      mode: 'lines+markers',
      name: gthMode ? 'Today Path (GTH+RTH)' : 'Today Path',
      line: { color: '#00E5FF', width: 1.8 },
      marker: { color: '#00E5FF', size: 3.5, opacity: 0.8 },
      hoverlabel: darkHoverlabel,
      hovertemplate: `<b>%{text}</b><br>${assetLbl}: <b>%{x:,.2f}</b><br>${volLbl}: <b>%{y:.2f}</b><br><span style="color:#00E5FF;font-size:10px">👉 Click to Anchor Residual Monitor</span><extra></extra>`,
      visible: true
    },
    // 5: Live / Session Vol Beacon
    {
      x: liveSpot ? [liveSpot] : [],
      y: liveVol ? [liveVol] : [],
      mode: 'markers',
      name: `Live ${volLbl} (${liveVol ? liveVol.toFixed(2) : '--'})`,
      marker: { color: '#00E5FF', size: 13, line: { color: '#FFFFFF', width: 2 } },
      hoverlabel: darkHoverlabel,
      hovertemplate: `<b>Live ${volLbl}</b>: %{y:.2f} @ ${assetLbl} %{x:,.2f}<br>${basisInfo.titleName}: <b>${typeof headlineFair === 'number' ? headlineFair.toFixed(2) : '--'}</b><br><span style="color:#00E5FF;font-size:10px">👉 Click to Anchor Latest</span><extra></extra>`,
      visible: Boolean(liveSpot && liveVol)
    },
    // 6: Headline Fair Target Marker at Live Spot
    {
      x: (liveSpot && typeof headlineFair === 'number') ? [liveSpot] : [],
      y: (liveSpot && typeof headlineFair === 'number') ? [headlineFair] : [],
      mode: 'markers',
      name: `${basisInfo.shortName} (${typeof headlineFair === 'number' ? headlineFair.toFixed(2) : '--'})`,
      marker: { color: '#F59E0B', size: 12, symbol: 'diamond', line: { color: '#0F172A', width: 1.8 } },
      hoverlabel: darkHoverlabel,
      hovertemplate: `<b>${basisInfo.titleName} ${volLbl}</b>: %{y:.2f}<br>Gap: <b>${typeof gapPts === 'number' ? (gapPts >= 0 ? '+' : '') + gapPts.toFixed(2) : '--'} pts (${liveRegime})</b><br><span style="color:#00E5FF;font-size:10px">👉 Click to Anchor Latest</span><extra></extra>`,
      visible: Boolean(liveSpot && typeof headlineFair === 'number')
    },
    // 7: Standalone HAR-RV Mean-Reverting Realized Vol Trading Signal (never blended)
    {
      x: [minSpot, maxSpot],
      y: [typeof fHar === 'number' ? fHar : null, typeof fHar === 'number' ? fHar : null],
      mode: 'lines',
      name: `HAR-RV Signal (${typeof fHar === 'number' ? fHar.toFixed(2) : '--'})`,
      line: { color: '#84CC16', width: 1.6, dash: 'dashdot' },
      hoverlabel: darkHoverlabel,
      hovertemplate: `<b>HAR-RV Signal (Unblended · ${fvLive.vrp_mode === 'fixed' ? 'RV + Fixed VRP' : 'Mean-Rev EWMA'})</b>: %{y:.2f}<extra></extra>`,
      visible: typeof fHar === 'number'
    }
  ];

  const shapes = [];
  if (liveSpot && liveVol && typeof headlineFair === 'number') {
    shapes.push({
      type: 'line',
      x0: liveSpot,
      x1: liveSpot,
      y0: headlineFair,
      y1: liveVol,
      line: { color: (typeof gapPts === 'number' && gapPts >= 0) ? '#FB7185' : '#34D399', width: 2, dash: 'dot' }
    });
  }

  const layout = {
    paper_bgcolor: 'transparent',
    plot_bgcolor: 'transparent',
    autosize: true,
    hovermode: 'closest',
    hoverdistance: 35,
    hoverlabel: darkHoverlabel,
    margin: { l: 50, r: 20, t: 25, b: 45 },
    xaxis: {
      title: { text: `${assetLbl} Spot Price Level (Peak: ${fvLive.peak_60d ? fvLive.peak_60d.toLocaleString('en-US', { maximumFractionDigits: 0 }) : '--'})`, font: { color: '#94A3B8', size: 11 } },
      gridcolor: '#1e293b',
      tickfont: { color: '#94A3B8', size: 10 },
      tickformat: ',.0f'
    },
    yaxis: {
      title: { text: `${volLbl} Level (Actual vs Fair)`, font: { color: '#94A3B8', size: 11 } },
      gridcolor: '#1e293b',
      tickfont: { color: '#94A3B8', size: 10 }
    },
    legend: {
      orientation: 'h',
      x: 0,
      y: 1.15,
      font: { color: '#94A3B8', size: 10 }
    },
    shapes: shapes,
    showlegend: true
  };

  layout.uirevision = getChartUiRevision('overvix-chart', `fair:${currentAssetPair}`);
  const ovElFair = document.getElementById('overvix-chart');
  if (ovElFair) ovElFair._defaultZoomReset = null;
  lastOvervixRestyleSig = '';
  Plotly.react('overvix-chart', traces, layout, { responsive: true, displayModeBar: false }).then(attachOvervixChartClickListener);
}

function setupOvervixModeTabs() {
  const btnLin = document.getElementById('btn-ov-mode-linear');
  const btnFair = document.getElementById('btn-ov-mode-fair');
  const activeCls = "px-2 py-1 rounded-md text-[10px] font-semibold bg-cyan-500 text-black shadow-sm transition whitespace-nowrap";
  const activeAmberCls = "px-2 py-1 rounded-md text-[10px] font-semibold bg-amber-500 text-black shadow-sm transition whitespace-nowrap";
  const idleCls = "px-2 py-1 rounded-md text-[10px] font-semibold text-slate-400 hover:text-white transition whitespace-nowrap";

  const applyMode = (mode) => {
    currentOvervixChartMode = mode;
    if (btnLin) btnLin.className = (mode === 'linear') ? activeCls : idleCls;
    if (btnFair) btnFair.className = (mode === 'fair') ? activeAmberCls : idleCls;

    const isNdx = (currentAssetPair === 'NDX');
    const spTitle = document.getElementById('spotvol-title');
    const spSub = document.getElementById('spotvol-sub');
    if (mode === 'linear' && spTitle && spSub) {
      spTitle.textContent = isNdx ? "Nasdaq Spot-Vol Regression & Over-VXN Zone" : "Spot-Vol Regression & Overvix Zone";
      const thr = isNdx ? currentNdxThreshold : currentSpxThreshold;
      spSub.textContent = `${isNdx ? 'NDX' : 'SPX'} % vs ${isNdx ? 'VXN' : 'VIX'} Point Move with +${thr.toFixed(1)} pt Threshold & Intraday Path`;
    }
    const activeData = (currentViewMode === 'historical' && cachedHistoricalData) ? cachedHistoricalData : cachedBootstrap;
    if (activeData) {
      renderOvervixChart(activeData);
      if (mode === 'linear' && lastLiveUpdatePayload && currentViewMode === 'live') {
        updateUI(lastLiveUpdatePayload);
      }
    }
  };

  if (btnLin) btnLin.addEventListener('click', () => applyMode('linear'));
  if (btnFair) btnFair.addEventListener('click', () => applyMode('fair'));
}

function updateFvSliderUI(tf) {
  const conf = TF_CONFIG[tf] || TF_CONFIG['1D'];
  const badge = document.getElementById('fv-slider-badge');
  const pill = document.getElementById('fv-tf-pill');
  const ticks = document.getElementById('fv-tick-labels');
  if (badge) badge.innerHTML = conf.badgeText;
  if (pill) {
    pill.textContent = conf.pillText;
    pill.className = `text-[10px] uppercase font-bold tracking-wider px-1.5 py-0.5 rounded border ${conf.pillClass}`;
  }
  if (ticks) {
    ticks.querySelectorAll('span[data-step]').forEach(span => {
      const s = parseInt(span.getAttribute('data-step'), 10);
      span.className = (s === conf.step)
        ? "cursor-pointer font-bold text-cyan-400 transition"
        : "cursor-pointer text-slate-400 hover:text-cyan-300 transition";
    });
  }
}

function switchFairVixTf(tf, propagate = true) {
  currentFvTf = tf;
  const conf = TF_CONFIG[tf] || TF_CONFIG['1D'];
  const sliderFv = document.getElementById('slider-fv-timeframe');
  if (sliderFv && sliderFv.value != conf.step) {
    sliderFv.value = conf.step;
  }
  updateFvSliderUI(tf);
  renderFairVixMonitorChart(tf);

  if (propagate) {
    propagateHorizonSync('fv', tf);
  }
}

function setupFairVixMonitorControls() {
  const sliderFv = document.getElementById('slider-fv-timeframe');
  const ticksFv = document.getElementById('fv-tick-labels');
  const btnLevels = document.getElementById('btn-fv-mode-levels');
  const btnBeta = document.getElementById('btn-fv-mode-beta');
  const btnComp = document.getElementById('btn-fv-components');
  const btnHar = document.getElementById('btn-fv-har');
  const btnOvervix = document.getElementById('btn-fv-overvix');
  const btnBasisComp = document.getElementById('btn-fv-basis-composite');
  const btnBasisPdv = document.getElementById('btn-fv-basis-pdv');
  const btnBasisQuad = document.getElementById('btn-fv-basis-quad');
  const chartEl = document.getElementById('fair-vix-chart');

  if (btnBasisComp) btnBasisComp.addEventListener('click', () => setFairVixBasis('composite', true));
  if (btnBasisPdv) btnBasisPdv.addEventListener('click', () => setFairVixBasis('pdv', true));
  if (btnBasisQuad) btnBasisQuad.addEventListener('click', () => setFairVixBasis('quad', true));
  updateFvBasisButtonsUI();

  if (sliderFv) {
    sliderFv.addEventListener('input', (e) => {
      const idx = parseInt(e.target.value, 10);
      const tf = TF_STEPS[idx] || '1D';
      updateFvSliderUI(tf);
      previewHorizonSync('fv', idx, tf);
    });
    sliderFv.addEventListener('change', (e) => {
      const idx = parseInt(e.target.value, 10);
      switchFairVixTf(TF_STEPS[idx] || '1D', true);
    });
  }

  if (ticksFv) {
    ticksFv.querySelectorAll('span[data-step]').forEach(span => {
      span.addEventListener('click', () => {
        const step = parseInt(span.getAttribute('data-step'), 10);
        switchFairVixTf(TF_STEPS[step] || '1D', true);
      });
    });
  }

  const activeAmber = "px-2.5 py-1.5 rounded-md text-xs font-semibold bg-amber-500 text-black shadow-sm transition whitespace-nowrap";
  const idleMode = "px-2.5 py-1.5 rounded-md text-xs font-semibold text-slate-400 hover:text-white transition whitespace-nowrap";

  if (btnLevels) {
    btnLevels.addEventListener('click', () => {
      currentFvDisplayMode = 'levels';
      btnLevels.className = activeAmber;
      if (btnBeta) btnBeta.className = idleMode;
      lastFvLiveSig = '';
  renderFairVixMonitorChart(currentFvTf);
    });
  }
  if (btnBeta) {
    btnBeta.addEventListener('click', () => {
      currentFvDisplayMode = 'beta';
      btnBeta.className = activeAmber;
      if (btnLevels) btnLevels.className = idleMode;
      lastFvLiveSig = '';
  renderFairVixMonitorChart(currentFvTf);
    });
  }
  if (btnComp) {
    btnComp.className = showFvComponents
      ? "px-2.5 py-1.5 rounded-md text-xs font-semibold bg-purple-500 text-white shadow-sm transition whitespace-nowrap"
      : idleMode;
    btnComp.addEventListener('click', () => {
      showFvComponents = !showFvComponents;
      btnComp.className = showFvComponents
        ? "px-2.5 py-1.5 rounded-md text-xs font-semibold bg-purple-500 text-white shadow-sm transition whitespace-nowrap"
        : idleMode;
      lastFvLiveSig = '';
  renderFairVixMonitorChart(currentFvTf);
    });
  }
  if (btnHar) {
    btnHar.className = showFvHarSignal
      ? "px-2.5 py-1.5 rounded-md text-xs font-semibold bg-lime-500 text-black shadow-sm transition whitespace-nowrap"
      : idleMode;
    btnHar.addEventListener('click', () => {
      showFvHarSignal = !showFvHarSignal;
      btnHar.className = showFvHarSignal
        ? "px-2.5 py-1.5 rounded-md text-xs font-semibold bg-lime-500 text-black shadow-sm transition whitespace-nowrap"
        : idleMode;
      lastFvLiveSig = '';
  renderFairVixMonitorChart(currentFvTf);
    });
  }
  if (btnOvervix) {
    btnOvervix.addEventListener('click', () => {
      showFvOvervixFlow = !showFvOvervixFlow;
      btnOvervix.className = showFvOvervixFlow
        ? "px-2.5 py-1.5 rounded-md text-xs font-semibold bg-cyan-500 text-black shadow-sm transition whitespace-nowrap"
        : idleMode;
      lastFvLiveSig = '';
  renderFairVixMonitorChart(currentFvTf);
    });
  }
  const btnExpirations = document.getElementById('btn-fv-expirations');
  if (btnExpirations) {
    btnExpirations.className = showFvExpirations
      ? "px-2.5 py-1.5 rounded-md text-xs font-semibold bg-sky-500 text-black shadow-sm transition whitespace-nowrap"
      : idleMode;
    btnExpirations.addEventListener('click', () => {
      showFvExpirations = !showFvExpirations;
      btnExpirations.className = showFvExpirations
        ? "px-2.5 py-1.5 rounded-md text-xs font-semibold bg-sky-500 text-black shadow-sm transition whitespace-nowrap"
        : idleMode;
      lastFvLiveSig = '';
      renderFairVixMonitorChart(currentFvTf);
    });
  }

  if (chartEl && !chartEl._hasFvHoverTracking) {
    chartEl._hasFvHoverTracking = true;
    chartEl.addEventListener('mouseenter', () => { isMouseHoveringFvChart = true; });
    chartEl.addEventListener('mousemove', () => { isMouseHoveringFvChart = true; });
    chartEl.addEventListener('mouseleave', () => {
      isMouseHoveringFvChart = false;
      if (pendingLiveFvRender) {
        pendingLiveFvRender = false;
        lastFvLiveSig = '';
  renderFairVixMonitorChart(currentFvTf);
      }
    });
  }
}

function formatUtcDateStr(dt) {
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getThirdFridayUtc(year, month1to12) {
  const firstDow = new Date(Date.UTC(year, month1to12 - 1, 1)).getUTCDay();
  const firstFri = 1 + ((5 - firstDow + 7) % 7);
  return new Date(Date.UTC(year, month1to12 - 1, firstFri + 14));
}

function adjustToPrecedingTradingDay(dateUtc, tradingDatesSet, minDate, maxDate) {
  const origStr = formatUtcDateStr(dateUtc);
  if (!tradingDatesSet || tradingDatesSet.size === 0 || origStr < minDate || origStr > maxDate) {
    return origStr;
  }
  if (tradingDatesSet.has(origStr)) return origStr;
  for (let offset = 1; offset <= 4; offset++) {
    const prev = new Date(dateUtc.getTime() - offset * 86400000);
    const dow = prev.getUTCDay();
    if (dow === 0 || dow === 6) continue;
    const prevStr = formatUtcDateStr(prev);
    if (tradingDatesSet.has(prevStr)) return prevStr;
  }
  return origStr;
}

function buildExpirationOverlay(times, targetTf, dailyDatesList = []) {
  const shapes = [];
  const annotations = [];
  const opexSet = new Set();
  const tripleWitchSet = new Set();
  const vixExpSet = new Set();
  if (!Array.isArray(times) || times.length === 0) {
    return { shapes, annotations, opexSet, tripleWitchSet, vixExpSet };
  }

  const dateToFirstTime = new Map();
  for (let i = 0; i < times.length; i++) {
    const dStr = (times[i] || '').slice(0, 10);
    if (dStr && !dateToFirstTime.has(dStr)) {
      dateToFirstTime.set(dStr, times[i]);
    }
  }
  const tradingDatesSet = new Set(Array.isArray(dailyDatesList) ? dailyDatesList : []);
  dateToFirstTime.forEach((_, d) => tradingDatesSet.add(d));
  const sortedKnown = Array.from(tradingDatesSet).sort();
  const minKnown = sortedKnown[0] || '';
  const maxKnown = sortedKnown[sortedKnown.length - 1] || '';

  const startD = (times[0] || '').slice(0, 10);
  const endD = (times[times.length - 1] || '').slice(0, 10);
  if (startD.length < 7 || endD.length < 7) {
    return { shapes, annotations, opexSet, tripleWitchSet, vixExpSet };
  }

  let curY = parseInt(startD.slice(0, 4), 10);
  let curM = parseInt(startD.slice(5, 7), 10);
  const endY = parseInt(endD.slice(0, 4), 10);
  const endM = parseInt(endD.slice(5, 7), 10);
  const useShortLabel = ['1Y', 'MAX', 'YTD'].includes(targetTf);

  while (curY < endY || (curY === endY && curM <= endM)) {
    const opexUtc = getThirdFridayUtc(curY, curM);
    const opexDate = adjustToPrecedingTradingDay(opexUtc, tradingDatesSet, minKnown, maxKnown);

    const nextM = curM === 12 ? 1 : curM + 1;
    const nextY = curM === 12 ? curY + 1 : curY;
    const nextThirdFri = getThirdFridayUtc(nextY, nextM);
    const vixExpUtc = new Date(nextThirdFri.getTime() - 30 * 86400000);
    const vixExpDate = adjustToPrecedingTradingDay(vixExpUtc, tradingDatesSet, minKnown, maxKnown);

    if (dateToFirstTime.has(vixExpDate)) {
      vixExpSet.add(vixExpDate);
      const xPos = dateToFirstTime.get(vixExpDate);
      shapes.push({
        type: 'line',
        xref: 'x',
        yref: 'paper',
        x0: xPos,
        x1: xPos,
        y0: 0,
        y1: 1,
        line: { color: 'rgba(244, 114, 182, 0.55)', width: 1.3, dash: 'dot' },
        layer: 'below'
      });
      annotations.push({
        xref: 'x',
        yref: 'paper',
        x: xPos,
        y: 1.0,
        yanchor: 'top',
        text: useShortLabel ? 'VIX' : 'VIX Exp',
        showarrow: false,
        font: { color: '#F472B6', size: 9, family: 'monospace', weight: 'bold' },
        bgcolor: 'rgba(15, 23, 42, 0.85)',
        bordercolor: 'rgba(244, 114, 182, 0.45)',
        borderwidth: 1,
        borderpad: 1.5
      });
    }

    if (dateToFirstTime.has(opexDate)) {
      opexSet.add(opexDate);
      const isTripleWitch = (curM === 3 || curM === 6 || curM === 9 || curM === 12);
      if (isTripleWitch) tripleWitchSet.add(opexDate);
      const xPos = dateToFirstTime.get(opexDate);
      shapes.push({
        type: 'line',
        xref: 'x',
        yref: 'paper',
        x0: xPos,
        x1: xPos,
        y0: 0,
        y1: 1,
        line: {
          color: isTripleWitch ? 'rgba(251, 191, 36, 0.55)' : 'rgba(56, 189, 248, 0.50)',
          width: isTripleWitch ? 1.5 : 1.3,
          dash: 'dashdot'
        },
        layer: 'below'
      });
      annotations.push({
        xref: 'x',
        yref: 'paper',
        x: xPos,
        y: 0.94,
        yanchor: 'top',
        text: isTripleWitch ? (useShortLabel ? '★TW' : '★ TW OPEX') : (useShortLabel ? 'OPX' : 'OPEX'),
        showarrow: false,
        font: { color: isTripleWitch ? '#FBBF24' : '#38BDF8', size: 9, family: 'monospace', weight: 'bold' },
        bgcolor: 'rgba(15, 23, 42, 0.85)',
        bordercolor: isTripleWitch ? 'rgba(251, 191, 36, 0.65)' : 'rgba(56, 189, 248, 0.45)',
        borderwidth: 1,
        borderpad: 1.5
      });
    }

    curM += 1;
    if (curM > 12) {
      curM = 1;
      curY += 1;
    }
  }

  return { shapes, annotations, opexSet, tripleWitchSet, vixExpSet };
}

function renderFairVixMonitorChart(tf = currentFvTf) {
  const chartEl = document.getElementById('fair-vix-chart');
  if (!chartEl) return;

  const targetTf = tf || currentFvTf || '1D';
  const isNdx = (currentAssetPair === 'NDX');
  const assetLabel = isNdx ? 'NDX' : 'SPX';
  const volLabel = isNdx ? 'VXN' : 'VIX';
  const ovLabel = isNdx ? 'Over-VXN' : 'Overvix';
  const thresh = isNdx ? currentNdxThreshold : currentSpxThreshold;

  const basisInfo = getBasisLabelInfo(currentFvBasis);
  const titleEl = document.getElementById('fv-monitor-title');
  if (titleEl) {
    titleEl.textContent = `${basisInfo.titleName} ${volLabel} & Structural Residual Monitor`;
  }

  const c = getCorrDataset(isNdx, targetTf);
  if (!c || !Array.isArray(c.times) || c.times.length === 0) {
    return;
  }

  const h = harmonizeIntradayWithSettlements(c, isNdx, targetTf);
  const times = h.times;
  const spotRaw = h.spotRaw;
  const volRaw = h.volRaw;
  const baseSpotPct = h.baseSpotPct;
  const baseVolPt = h.baseVolPt;
  const officialCloses = h.officialCloses;
  const dailyDatesList = h.dailyDatesList;
  const settlementMap = h.settlementMap;

  const activeData = (currentViewMode === 'live' && lastLiveUpdatePayload) ? lastLiveUpdatePayload : ((currentViewMode === 'historical' && cachedHistoricalData) ? cachedHistoricalData : cachedBootstrap);
  const fvBoot = getActiveFairVixModelBoot();
  const fvLive = getActiveFairVixPayload(activeData) || fvBoot;
  const dailyParams = fvBoot.daily_params || {};
  const paramDates = Object.keys(dailyParams).sort();
  const lastSettledDate = fvBoot.last_settled_date || (paramDates.length ? paramDates[paramDates.length - 1] : '');

  const fallbackParams = {
    peak_60d: fvLive.peak_60d || fvBoot.peak_60d || (spotRaw.length ? spotRaw[0] : 1),
    c0: fvLive.quad_c0 !== undefined ? fvLive.quad_c0 : (fvBoot.c0 || 15.0),
    c1: fvLive.quad_c1 !== undefined ? fvLive.quad_c1 : (fvBoot.c1 || 1.0),
    c2: fvLive.quad_c2 !== undefined ? fvLive.quad_c2 : (fvBoot.c2 || 0.0),
    quad_r2: fvLive.quad_r2 !== undefined ? fvLive.quad_r2 : (fvBoot.quad_r2 || 0.5),
    prev_spot: fvLive.prev_spot || fvBoot.prev_spot || 0,
    pdv_r1f: fvLive.pdv_r1f !== undefined ? fvLive.pdv_r1f : (fvBoot.pdv_r1f || 0),
    pdv_r1s: fvLive.pdv_r1s !== undefined ? fvLive.pdv_r1s : (fvBoot.pdv_r1s || 0),
    pdv_v2f: fvLive.pdv_v2f !== undefined ? fvLive.pdv_v2f : (fvBoot.pdv_v2f || 0),
    pdv_v2s: fvLive.pdv_v2s !== undefined ? fvLive.pdv_v2s : (fvBoot.pdv_v2s || 0),
    pdv_b0: fvLive.pdv_b0 !== undefined ? fvLive.pdv_b0 : fvBoot.pdv_b0,
    pdv_b1f: fvLive.pdv_b1f !== undefined ? fvLive.pdv_b1f : (fvBoot.pdv_b1f || 0),
    pdv_b1s: fvLive.pdv_b1s !== undefined ? fvLive.pdv_b1s : (fvBoot.pdv_b1s || 0),
    pdv_b2f: fvLive.pdv_b2f !== undefined ? fvLive.pdv_b2f : (fvBoot.pdv_b2f || 0),
    pdv_b2s: fvLive.pdv_b2s !== undefined ? fvLive.pdv_b2s : (fvBoot.pdv_b2s || 0),
    pdv_r2: fvLive.pdv_r2 !== undefined ? fvLive.pdv_r2 : (fvBoot.pdv_r2 || 0.5),
    fair_pdv: fvLive.fair_pdv !== undefined ? fvLive.fair_pdv : (fvBoot.fair_pdv || 20.0),
    fair_har: fvLive.fair_har !== undefined ? fvLive.fair_har : (fvBoot.fair_har || fvBoot.fair_m2 || 20.0),
    fair_m2: fvLive.fair_har !== undefined ? fvLive.fair_har : (fvLive.fair_m2_rv_vrp !== undefined ? fvLive.fair_m2_rv_vrp : (fvBoot.fair_m2 || 20.0)),
    w_pdv: fvLive.w_pdv !== undefined ? fvLive.w_pdv : (fvBoot.w_pdv !== undefined ? fvBoot.w_pdv : 0.45),
    w_quad: fvLive.w_quad !== undefined ? fvLive.w_quad : (fvBoot.w_quad !== undefined ? fvBoot.w_quad : 0.55),
    w_m2: fvLive.w_pdv !== undefined ? fvLive.w_pdv : (fvBoot.w_m2 || 0.45),
    w_m4: fvLive.w_quad !== undefined ? fvLive.w_quad : (fvBoot.w_m4 || 0.55),
  };

  const getParamsForDate = (dStr) => {
    if (dailyParams[dStr]) return dailyParams[dStr];
    if (paramDates.length > 0 && dStr < paramDates[0]) return null;
    if (lastSettledDate && dStr > lastSettledDate) return fallbackParams;
    for (let j = paramDates.length - 1; j >= 0; j--) {
      if (paramDates[j] <= dStr) return dailyParams[paramDates[j]];
    }
    return fallbackParams;
  };

  const { beta, rawSlope, rawIntercept } = getActiveBetaAndIntercept(isNdx);
  const slope = rawSlope;
  const intercept = rawIntercept;
  const absBeta = Math.max(0.5, beta);
  const hasIntradayBars = times.some(t => typeof t === 'string' && t.length > 10);
  const isIntradayTf = hasIntradayBars || ['1D', '5D', '10D', '1M', '3M', '6M'].includes(targetTf);
  const useCausalDailyBeta = ['3M', '6M', 'YTD', '1Y', 'MAX'].includes(targetTf);
  const isGth = (!isNdx && isGthChartActive(targetTf));

  const liveVolArr = [];
  const compFairArr = [];
  const pdvArr = [];
  const m4Arr = [];
  const harArr = [];
  const compResArr = [];
  const ovResArr = [];
  const spotPctDailyArr = [];
  const volPtDailyArr = [];
  const fairPtDailyArr = [];
  const pdvPtDailyArr = [];
  const m4PtDailyArr = [];
  const harPtDailyArr = [];
  const stickyX = [];
  const stickyY = [];
  const stickyLineByIdx = {};

  const n = times.length;
  let curDay = '';
  let refSpot = (spotRaw[0] || 1);
  let refVol = (volRaw[0] || 20);
  let lastDailySpotPct = 0;
  const firstRefVol = refVol;

  for (let i = 0; i < n; i++) {
    const tStr = times[i] || '';
    const dStr = tStr.slice(0, 10);
    const sVal = (typeof spotRaw[i] === 'number' && !isNaN(spotRaw[i])) ? spotRaw[i] : null;
    const vVal = (typeof volRaw[i] === 'number' && !isNaN(volRaw[i])) ? volRaw[i] : null;

    if (isIntradayTf && dStr !== curDay) {
      curDay = dStr;
      if (isGth && cachedBootstrap && cachedBootstrap.gth && cachedBootstrap.gth.ref_spx && cachedBootstrap.gth.ref_vix && dStr >= (cachedBootstrap.gth.session_date || dStr)) {
        refSpot = cachedBootstrap.gth.ref_spx;
        refVol = cachedBootstrap.gth.ref_vix;
      } else {
        let foundPrior = false;
        for (let j = dailyDatesList.length - 1; j >= 0; j--) {
          if (dailyDatesList[j] < dStr && officialCloses[dailyDatesList[j]]) {
            refSpot = officialCloses[dailyDatesList[j]].spot;
            refVol = officialCloses[dailyDatesList[j]].vol;
            foundPrior = true;
            break;
          }
        }
        if (!foundPrior) {
          refSpot = (i > 0 && typeof spotRaw[i - 1] === 'number') ? spotRaw[i - 1] : (sVal || 1);
          refVol = (i > 0 && typeof volRaw[i - 1] === 'number') ? volRaw[i - 1] : (vVal || 20);
        }
      }
    }

    const p = getParamsForDate(dStr);
    let fPdv = null;
    let fM4 = null;
    let fHar = null;
    let cFair = null;
    let cRes = null;

    if (p) {
      fHar = (typeof p.fair_har === 'number') ? p.fair_har : ((typeof p.fair_m2 === 'number') ? p.fair_m2 : null);
      fPdv = evalPdvFromParams(p, sVal);
      fM4 = fPdv;
      if (sVal !== null && vVal !== null && p.peak_60d > 0) {
        const dd = Math.max(0.0, (p.peak_60d - sVal) / p.peak_60d * 100.0);
        fM4 = p.c0 + p.c1 * dd + p.c2 * (dd * dd);
        cFair = resolveFairByBasis(fPdv, fM4, p, currentFvBasis);
        cRes = (typeof cFair === 'number') ? (vVal - cFair) : 0;
      } else {
        cFair = resolveFairByBasis(fPdv, fM4, p, currentFvBasis);
        cRes = 0;
      }
    }

    let sPct = (typeof baseSpotPct[i] === 'number') ? baseSpotPct[i] : 0;
    let vPt = (typeof baseVolPt[i] === 'number') ? baseVolPt[i] : 0;
    if (targetTf === '1D' && typeof baseSpotPct[i] === 'number' && typeof baseVolPt[i] === 'number') {
      sPct = baseSpotPct[i];
      vPt = baseVolPt[i];
    } else if (isIntradayTf && sVal !== null && vVal !== null && refSpot > 0) {
      sPct = (sVal - refSpot) / refSpot * 100.0;
      vPt = vVal - refVol;
    } else if (!isIntradayTf && i > 0 && sVal !== null && vVal !== null && typeof spotRaw[i - 1] === 'number' && spotRaw[i - 1] > 0 && typeof volRaw[i - 1] === 'number') {
      sPct = (sVal - spotRaw[i - 1]) / spotRaw[i - 1] * 100.0;
      vPt = vVal - volRaw[i - 1];
    }

    lastDailySpotPct = sPct;
    const ovSlope = (useCausalDailyBeta && p && typeof p.beta_slope === 'number') ? p.beta_slope : slope;
    const ovIntercept = (useCausalDailyBeta && p && typeof p.beta_intercept === 'number') ? p.beta_intercept : intercept;
    const ovRes = vPt - (ovIntercept + ovSlope * sPct);

    liveVolArr.push(vVal);
    compFairArr.push(cFair !== null ? Number(cFair.toFixed(2)) : null);
    pdvArr.push(fPdv !== null ? Number(fPdv.toFixed(2)) : null);
    m4Arr.push(fM4 !== null ? Number(fM4.toFixed(2)) : null);
    harArr.push(fHar !== null ? Number(fHar.toFixed(2)) : null);
    compResArr.push(cRes !== null ? Number(cRes.toFixed(2)) : null);
    ovResArr.push(Number(ovRes.toFixed(2)));
    spotPctDailyArr.push(typeof baseSpotPct[i] === 'number' ? baseSpotPct[i] : sPct);
    const vHorizonPt = (vVal !== null) ? (vVal - firstRefVol) : 0;
    const fHorizonPt = (cFair !== null) ? (cFair - firstRefVol) : null;
    const pHorizonPt = (fPdv !== null) ? (fPdv - firstRefVol) : null;
    const m4HorizonPt = (fM4 !== null) ? (fM4 - firstRefVol) : null;
    const hHorizonPt = (fHar !== null) ? (fHar - firstRefVol) : null;
    volPtDailyArr.push(Number(vHorizonPt.toFixed(2)));
    fairPtDailyArr.push(fHorizonPt !== null ? Number(fHorizonPt.toFixed(2)) : null);
    pdvPtDailyArr.push(pHorizonPt !== null ? Number(pHorizonPt.toFixed(2)) : null);
    m4PtDailyArr.push(m4HorizonPt !== null ? Number(m4HorizonPt.toFixed(2)) : null);
    harPtDailyArr.push(hHorizonPt !== null ? Number(hHorizonPt.toFixed(2)) : null);

    if (cRes !== null && cRes > 0 && ovRes > 0 && sPct > 0 && vVal !== null) {
      stickyX.push(tStr);
      stickyY.push(Number(cRes.toFixed(2)));
      stickyLineByIdx[i] = `<br><span style="color:#FF5370;font-weight:bold">🔥 Sticky Vol Confluence</span> (${assetLabel}: +${sPct.toFixed(2)}% | Fair Res: +${cRes.toFixed(2)} pts | ${ovLabel}: +${ovRes.toFixed(2)} pts)`;
    }
  }

  // Update HUD metrics from latest point / live Fair VIX (respecting active Basis)
  const latestV = (typeof fvLive.live_vol === 'number') ? fvLive.live_vol : liveVolArr[n - 1];
  const latestPdv = (typeof fvLive.fair_pdv === 'number') ? fvLive.fair_pdv : pdvArr[n - 1];
  const latestM4 = (typeof fvLive.fair_m4_quad === 'number') ? fvLive.fair_m4_quad : m4Arr[n - 1];
  const latestHar = (typeof fvLive.fair_har === 'number') ? fvLive.fair_har : ((typeof fvLive.fair_m2_rv_vrp === 'number') ? fvLive.fair_m2_rv_vrp : harArr[n - 1]);
  const liveBasisFair = getBasisFairFromPayload(fvLive);
  const latestFair = (typeof liveBasisFair === 'number') ? liveBasisFair : compFairArr[n - 1];
  const latestCRes = (typeof latestV === 'number' && typeof latestFair === 'number') ? (latestV - latestFair) : compResArr[n - 1];
  const latestOvRes = ovResArr[n - 1];

  const setTxt = (id, txt, cls) => {
    const el = document.getElementById(id);
    if (el) {
      el.textContent = txt;
      if (cls) el.className = cls;
    }
  };
  setTxt('fv-hud-fair-lbl', basisInfo.shortName);
  setTxt('fv-hud-res-lbl', currentFvBasis === 'pdv' ? 'PDV Res' : (currentFvBasis === 'quad' ? 'Quad Res' : 'Comp Res'));
  if (typeof latestV === 'number') setTxt('fv-hud-live', latestV.toFixed(2));
  if (typeof latestFair === 'number') setTxt('fv-hud-fair', latestFair.toFixed(2));
  if (typeof latestPdv === 'number') setTxt('fv-hud-pdv', latestPdv.toFixed(2));
  if (typeof latestM4 === 'number') setTxt('fv-hud-m4', latestM4.toFixed(2));
  if (typeof latestHar === 'number') setTxt('fv-hud-m2', latestHar.toFixed(2));
  if (typeof latestCRes === 'number') {
    const s = latestCRes >= 0 ? '+' : '';
    setTxt('fv-hud-comp-res', `${s}${latestCRes.toFixed(2)} pts`, latestCRes >= thresh ? 'text-rose-400 font-bold' : (latestCRes <= -thresh ? 'text-emerald-400 font-bold' : 'text-amber-300 font-bold'));
  }
  if (typeof latestOvRes === 'number') {
    const s = latestOvRes >= 0 ? '+' : '';
    setTxt('fv-hud-ov-res', `${s}${latestOvRes.toFixed(2)} pts`, latestOvRes >= thresh ? 'text-rose-400 font-bold' : 'text-cyan-300 font-bold');
  }

  const regimePill = document.getElementById('fv-regime-pill');
  if (regimePill && typeof latestCRes === 'number') {
    const gRegime = (latestCRes >= thresh ? 'RICH' : (latestCRes <= -thresh ? 'CHEAP' : 'FAIR'));
    const s = latestCRes >= 0 ? '+' : '';
    regimePill.textContent = `${gRegime} (${s}${latestCRes.toFixed(2)} pts)`;
    if (gRegime === 'RICH') {
      regimePill.className = 'text-[10px] uppercase font-bold tracking-wider px-2 py-0.5 rounded bg-rose-950/90 text-rose-300 border border-rose-700';
    } else if (gRegime === 'CHEAP') {
      regimePill.className = 'text-[10px] uppercase font-bold tracking-wider px-2 py-0.5 rounded bg-emerald-950/90 text-emerald-300 border border-emerald-700';
    } else {
      regimePill.className = 'text-[10px] uppercase font-bold tracking-wider px-2 py-0.5 rounded bg-amber-950/80 text-amber-300 border border-amber-700';
    }
  }

  const stickyPill = document.getElementById('fv-sticky-pill');
  const sumEl = document.getElementById('fv-summary-comment');
  const dualPos = (typeof latestCRes === 'number' && typeof latestOvRes === 'number' && latestCRes > 0 && latestOvRes > 0);
  const lastSpotPct = lastDailySpotPct;
  if (stickyPill) {
    if (dualPos) stickyPill.classList.remove('hidden');
    else stickyPill.classList.add('hidden');
  }
  if (sumEl && typeof latestCRes === 'number') {
    if (dualPos && lastSpotPct > 0) {
      sumEl.textContent = `High-conviction sticky vol: Spot rallying while both ${basisInfo.shortName} (+${latestCRes.toFixed(2)}) & ${ovLabel} (+${latestOvRes.toFixed(2)}) residuals stay positive.`;
      sumEl.className = 'text-[11px] text-rose-300 font-sans font-semibold';
    } else if (dualPos) {
      sumEl.textContent = `Dual positive stress: ${volLabel} rich vs both ${basisInfo.titleName} (+${latestCRes.toFixed(2)} pts) & intraday flow (+${latestOvRes.toFixed(2)} pts).`;
      sumEl.className = 'text-[11px] text-amber-300 font-sans font-medium';
    } else if (latestCRes <= -thresh) {
      sumEl.textContent = `${volLabel} trading ${Math.abs(latestCRes).toFixed(2)} pts below ${basisInfo.titleName} (${latestFair.toFixed(2)}) — structural/path vol underpriced.`;
      sumEl.className = 'text-[11px] text-emerald-300 font-sans font-medium';
    } else {
      sumEl.textContent = `${volLabel} near ${basisInfo.titleName} (${latestFair ? latestFair.toFixed(2) : '--'}) | PDV=${latestPdv ? latestPdv.toFixed(1) : '--'}, EWM Quad=${latestM4 ? latestM4.toFixed(1) : '--'} | HAR-RV=${latestHar ? latestHar.toFixed(1) : '--'}.`;
      sumEl.className = 'text-[11px] text-slate-300 font-sans font-normal';
    }
  }

  const tfConf = TF_CONFIG[targetTf] || TF_CONFIG['1D'];
  const timeHoverFmt = tfConf.timeHoverFmt;
  const isMultiDayIntradayTf = (targetTf === '5D' || targetTf === '10D' || targetTf === '1M');
  const fvSessionSegs = isMultiDayIntradayTf ? buildSessionSegments(times) : [];
  const useFvBreaks = (fvSessionSegs.length > 1);
  const fvSegs = useFvBreaks ? fvSessionSegs : [{ start: 0, end: n, day: '', startTime: times[0] }];
  const expOverlay = showFvExpirations
    ? buildExpirationOverlay(times, targetTf, dailyDatesList)
    : { shapes: [], annotations: [], opexSet: new Set(), tripleWitchSet: new Set(), vixExpSet: new Set() };
  const fvSwingDivMap = getSwingDivMapByDate(isNdx);

  const traces = [];
  const customUpper = times.map((t, i) => {
    const dStr = (t || '').slice(0, 10);
    const settleTag = settlementMap[t] ? "  <span style='color:#38BDF8;font-weight:bold'>🏛️ Official Close</span>" : "";
    const vixExpTag = expOverlay.vixExpSet.has(dStr) ? "  <span style='color:#F472B6;font-weight:bold'>📌 VIX Exp</span>" : "";
    const opexTag = (expOverlay.tripleWitchSet && expOverlay.tripleWitchSet.has(dStr))
      ? "  <span style='color:#FBBF24;font-weight:bold'>★ Triple Witching OPEX</span>"
      : (expOverlay.opexSet.has(dStr) ? "  <span style='color:#38BDF8;font-weight:bold'>📌 OPEX</span>" : "");
    const sdItem = fvSwingDivMap.get(dStr);
    const sdTag = sdItem
      ? (sdItem.direction === 'BULLISH_LONG'
        ? "  <span style='color:#10B981;font-weight:bold'>▲ Long Swing Div</span>"
        : "  <span style='color:#F43F5E;font-weight:bold'>▼ Short Swing Div</span>")
      : "";
    return [
      liveVolArr[i] !== null ? liveVolArr[i].toFixed(2) : '-',
      compFairArr[i] !== null ? compFairArr[i].toFixed(2) : '-',
      pdvArr[i] !== null ? pdvArr[i].toFixed(2) : '-',
      m4Arr[i] !== null ? m4Arr[i].toFixed(2) : '-',
      compResArr[i] !== null ? ((compResArr[i] >= 0 ? '+' : '') + compResArr[i].toFixed(2)) : '-',
      ovResArr[i] !== null ? ((ovResArr[i] >= 0 ? '+' : '') + ovResArr[i].toFixed(2)) : '-',
      settleTag + vixExpTag + opexTag + sdTag,
      (typeof spotPctDailyArr[i] === 'number' && !isNaN(spotPctDailyArr[i]))
        ? ((spotPctDailyArr[i] >= 0 ? '+' : '') + spotPctDailyArr[i].toFixed(2) + '%')
        : '-',
      (typeof volPtDailyArr[i] === 'number' && !isNaN(volPtDailyArr[i]))
        ? ((volPtDailyArr[i] >= 0 ? '+' : '') + volPtDailyArr[i].toFixed(2))
        : '-',
      stickyLineByIdx[i] || "",
      harArr[i] !== null ? harArr[i].toFixed(2) : '-'
    ];
  });

  const appendFvOptionalTraces = (tSeg, seg, sIdx, pdvSeries, m4Series, harSeries, yAxis) => {
    if (showFvComponents) {
      traces.push(
        {
          x: tSeg,
          y: pdvSeries.slice(seg.start, seg.end),
          name: 'PDV-4',
          legendgroup: 'fv_pdv',
          showlegend: (sIdx === 0),
          mode: 'lines',
          line: { color: '#10B981', width: 1.5, dash: 'dot' },
          xaxis: 'x',
          yaxis: yAxis,
          hoverinfo: 'skip'
        },
        {
          x: tSeg,
          y: m4Series.slice(seg.start, seg.end),
          name: 'EWM Quad',
          legendgroup: 'fv_quad',
          showlegend: (sIdx === 0),
          mode: 'lines',
          line: { color: '#A855F7', width: 1.5, dash: 'dot' },
          xaxis: 'x',
          yaxis: yAxis,
          hoverinfo: 'skip'
        }
      );
    }
    if (showFvHarSignal) {
      traces.push({
        x: tSeg,
        y: harSeries.slice(seg.start, seg.end),
        name: 'HAR-RV (Signal)',
        legendgroup: 'fv_har',
        showlegend: (sIdx === 0),
        mode: 'lines',
        line: { color: '#84CC16', width: 1.5, dash: 'dashdot' },
        xaxis: 'x',
        yaxis: yAxis,
        hoverinfo: 'skip'
      });
    }
  };

  if (currentFvDisplayMode === 'beta') {
    fvSegs.forEach((seg, sIdx) => {
      const tSeg = times.slice(seg.start, seg.end);
      traces.push(
        {
          x: tSeg,
          y: spotPctDailyArr.slice(seg.start, seg.end),
          name: `${assetLabel} %`,
          legendgroup: 'fv_spot',
          showlegend: (sIdx === 0),
          mode: 'lines',
          line: { color: '#10B981', width: 1.8 },
          xaxis: 'x',
          yaxis: 'y',
          hoverinfo: 'skip'
        },
        {
          x: tSeg,
          y: volPtDailyArr.slice(seg.start, seg.end),
          name: `${volLabel} Pt (Inv ▼)`,
          legendgroup: 'fv_vpt',
          showlegend: (sIdx === 0),
          mode: 'lines',
          line: { color: '#00E5FF', width: 2.0 },
          xaxis: 'x',
          yaxis: 'y2',
          hoverinfo: 'skip'
        },
        {
          x: tSeg,
          y: fairPtDailyArr.slice(seg.start, seg.end),
          name: `${basisInfo.chartLabel} ${volLabel} (Inv ▼)`,
          legendgroup: 'fv_fpt',
          showlegend: (sIdx === 0),
          mode: 'lines',
          line: { color: '#F59E0B', width: 2.2, dash: 'dash' },
          xaxis: 'x',
          yaxis: 'y2',
          hoverinfo: 'skip'
        }
      );
      appendFvOptionalTraces(tSeg, seg, sIdx, pdvPtDailyArr, m4PtDailyArr, harPtDailyArr, 'y2');
    });
    traces.push({
      x: times,
      y: volPtDailyArr,
      customdata: customUpper,
      name: `${volLabel} Pt (Inv ▼)`,
      mode: 'lines',
      line: { color: 'transparent', width: 0 },
      xaxis: 'x',
      yaxis: 'y2',
      showlegend: false,
      hovertemplate: `<b>%{x|${timeHoverFmt}}</b>%{customdata[6]}<br>${assetLabel}: <b>%{customdata[7]}</b> · ${volLabel}: <b>%{customdata[0]}</b> (%{customdata[8]} pts)<br>${basisInfo.shortName}: <b>%{customdata[1]}</b> (Gap: <b>%{customdata[4]} pts</b>)<br>PDV-4: <b>%{customdata[2]}</b> · EWM Quad: <b>%{customdata[3]}</b> · HAR-RV: <b>%{customdata[10]}</b>%{customdata[9]}<extra></extra>`
    });
  } else {
    fvSegs.forEach((seg, sIdx) => {
      const tSeg = times.slice(seg.start, seg.end);
      traces.push(
        {
          x: tSeg,
          y: liveVolArr.slice(seg.start, seg.end),
          name: `Live ${volLabel}`,
          legendgroup: 'fv_live',
          showlegend: (sIdx === 0),
          mode: 'lines',
          line: { color: '#00E5FF', width: 2.0 },
          xaxis: 'x',
          yaxis: 'y',
          hoverinfo: 'skip'
        },
        {
          x: tSeg,
          y: compFairArr.slice(seg.start, seg.end),
          name: `${basisInfo.chartLabel} ${volLabel}`,
          legendgroup: 'fv_fair',
          showlegend: (sIdx === 0),
          mode: 'lines',
          line: { color: '#F59E0B', width: 2.2, dash: 'dash' },
          fill: 'tonexty',
          fillcolor: 'rgba(245, 158, 11, 0.10)',
          xaxis: 'x',
          yaxis: 'y',
          hoverinfo: 'skip'
        }
      );
      appendFvOptionalTraces(tSeg, seg, sIdx, pdvArr, m4Arr, harArr, 'y');
    });
    traces.push({
      x: times,
      y: liveVolArr,
      customdata: customUpper,
      name: `Live ${volLabel}`,
      mode: 'lines',
      line: { color: 'transparent', width: 0 },
      xaxis: 'x',
      yaxis: 'y',
      showlegend: false,
      hovertemplate: `<b>%{x|${timeHoverFmt}}</b>%{customdata[6]}<br>Live ${volLabel}: <b>%{customdata[0]}</b> · ${basisInfo.shortName}: <b>%{customdata[1]}</b> (Gap: <b>%{customdata[4]} pts</b>)<br>PDV-4: <b>%{customdata[2]}</b> · EWM Quad: <b>%{customdata[3]}</b> · HAR-RV: <b>%{customdata[10]}</b>%{customdata[9]}<extra></extra>`
    });
  }

  // Lower Panel Traces (yaxis3): Structural Residual + Intraday Overvix Residual + Reference Lines
  const residName = (currentFvBasis === 'pdv')
    ? `PDV Resid (${volLabel} − PDV)`
    : (currentFvBasis === 'quad' ? `Quad Resid (${volLabel} − Quad)` : `Composite Resid (${volLabel} − Fair)`);
  fvSegs.forEach((seg, sIdx) => {
    const tSeg = times.slice(seg.start, seg.end);
    traces.push({
      x: tSeg,
      y: compResArr.slice(seg.start, seg.end),
      name: residName,
      legendgroup: 'fv_compres',
      showlegend: (sIdx === 0),
      mode: 'lines',
      line: { color: '#F59E0B', width: 2.0 },
      fill: 'tozeroy',
      fillcolor: 'rgba(245, 158, 11, 0.14)',
      xaxis: 'x',
      yaxis: 'y3',
      hoverinfo: 'skip'
    });
    if (showFvOvervixFlow) {
      traces.push({
        x: tSeg,
        y: ovResArr.slice(seg.start, seg.end),
        name: `${ovLabel} Residual (Flow)`,
        legendgroup: 'fv_ovres',
        showlegend: (sIdx === 0),
        mode: 'lines',
        line: { color: '#00E5FF', width: 1.5 },
        xaxis: 'x',
        yaxis: 'y3',
        hoverinfo: 'skip'
      });
    }
  });
  traces.push({
    x: times,
    y: compResArr,
    customdata: customUpper,
    name: residName,
    mode: 'lines',
    line: { color: 'transparent', width: 0 },
    xaxis: 'x',
    yaxis: 'y3',
    showlegend: false,
    hovertemplate: `<b>%{x|${timeHoverFmt}}</b>%{customdata[6]}<br>${basisInfo.shortName} Residual: <b>%{customdata[4]} pts</b> · ${ovLabel}: <b>%{customdata[5]} pts</b><br>Live ${volLabel}: <b>%{customdata[0]}</b> · Fair: <b>%{customdata[1]}</b>%{customdata[9]}<extra></extra>`
  });

  traces.push({
    x: [times[0], times[n - 1]],
    y: [0, 0],
    mode: 'lines',
    line: { color: '#475569', width: 1 },
    hoverinfo: 'skip',
    showlegend: false,
    xaxis: 'x',
    yaxis: 'y3'
  });

  if (stickyX.length > 0) {
    traces.push({
      x: stickyX,
      y: stickyY,
      name: 'Sticky Vol (Rally + Dual +)',
      mode: 'markers',
      marker: { color: '#FF5370', size: 5.5, opacity: 0.9 },
      xaxis: 'x',
      yaxis: 'y3',
      hoverinfo: 'skip'
    });
  }

  let rangeY = null;
  let rangeY2 = null;
  if (currentFvDisplayMode === 'beta') {
    const validS = spotPctDailyArr.filter(v => typeof v === 'number' && !isNaN(v));
    let vRawAll = volPtDailyArr.concat(fairPtDailyArr);
    if (showFvComponents) {
      vRawAll = vRawAll.concat(pdvPtDailyArr, m4PtDailyArr);
    }
    if (showFvHarSignal) {
      vRawAll = vRawAll.concat(harPtDailyArr);
    }
    const vAll = vRawAll.filter(v => typeof v === 'number' && !isNaN(v));
    const sMin = validS.length ? Math.min(...validS) : -1;
    const sMax = validS.length ? Math.max(...validS) : 1;
    const vMin = vAll.length ? Math.min(...vAll) : -2;
    const vMax = vAll.length ? Math.max(...vAll) : 2;
    const halfS = Math.max(0.25, (sMax - sMin) / 2, (vMax - vMin) / (2 * absBeta)) * 1.15;
    const midS = (sMin + sMax) / 2;
    const midV = (vMin + vMax) / 2;
    rangeY = [midS - halfS, midS + halfS];
    rangeY2 = [midV + halfS * absBeta, midV - halfS * absBeta];
  }

  const fvShapes = [];
  const fvAnnotations = [];
  if (useFvBreaks) {
    fvSessionSegs.slice(1).forEach(seg => {
      fvShapes.push({
        type: 'line',
        xref: 'x',
        yref: 'paper',
        x0: seg.startTime,
        x1: seg.startTime,
        y0: 0,
        y1: 1,
        line: {
          color: 'rgba(148, 163, 184, 0.22)',
          width: 1,
          dash: 'dash'
        },
        layer: 'below'
      });
    });
  }
  if (isGth && times.length > 0) {
    const gthOverlay = buildGthShadingOverlay(times, targetTf);
    fvShapes.push(...gthOverlay.shapes);
    fvAnnotations.push(...gthOverlay.annotations);
  }
  if (expOverlay.shapes.length > 0) {
    fvShapes.push(...expOverlay.shapes);
    fvAnnotations.push(...expOverlay.annotations);
  }

  let fvRangebreaks = tfConf.rangebreaks || [];
  if (isGth) {
    fvRangebreaks = (targetTf === '5D' || targetTf === '10D')
      ? [{ pattern: 'day of week', bounds: ['sat', 'mon'] }, { pattern: 'hour', bounds: [16.25, 3.25] }, { pattern: 'hour', bounds: [9.25, 9.5] }]
      : [{ pattern: 'hour', bounds: [16.25, 3.25] }, { pattern: 'hour', bounds: [9.25, 9.5] }];
  }
  fvRangebreaks = buildRangebreaksWithHolidays(times, fvRangebreaks);
  const hasFvSpan = Boolean(n > 1 && times[0] && times[n - 1] && times[0] !== times[n - 1]);

  const layout = {
    paper_bgcolor: 'transparent',
    plot_bgcolor: 'transparent',
    autosize: true,
    height: getChartLayoutHeight('fair-vix-chart', 510),
    hovermode: 'x',
    dragmode: false,
    hoverdistance: 20,
    hoverlabel: {
      bgcolor: 'rgba(15, 23, 42, 0.95)',
      bordercolor: '#F59E0B',
      font: { family: 'monospace', size: 11, color: '#F8FAFC' },
      align: 'left'
    },
    margin: { l: 55, r: 58, t: 28, b: 36 },
    legend: {
      orientation: 'h',
      x: 0,
      y: 1.07,
      font: { color: '#94A3B8', size: 10 }
    },
    xaxis: {
      anchor: 'y3',
      type: 'date',
      range: hasFvSpan ? [times[0], times[n - 1]] : undefined,
      autorange: !hasFvSpan,
      rangebreaks: fvRangebreaks,
      gridcolor: '#1e293b',
      tickfont: { color: '#94A3B8', size: 10 },
      ...getFullscreenRangesliderXAxisProps('fair-vix-chart'),
      showspikes: false
    },
    shapes: fvShapes,
    annotations: fvAnnotations,
    yaxis: {
      domain: [0.43, 1.0],
      title: { text: currentFvDisplayMode === 'beta' ? `${assetLabel} %` : `${volLabel} Level`, font: { color: '#94A3B8', size: 11 } },
      gridcolor: '#1e293b',
      tickfont: { color: '#94A3B8', size: 10 },
      range: rangeY || undefined,
      autorange: rangeY ? false : true,
      fixedrange: true
    },
    yaxis3: {
      domain: [0.0, 0.34],
      title: { text: 'Residual (pts)', font: { color: '#F59E0B', size: 11 } },
      gridcolor: '#1e293b',
      zeroline: true,
      zerolinecolor: '#334155',
      tickfont: { color: '#94A3B8', size: 10 },
      fixedrange: true
    }
  };

  if (currentFvDisplayMode === 'beta') {
    layout.yaxis2 = {
      domain: [0.43, 1.0],
      overlaying: 'y',
      side: 'right',
      title: { text: `${volLabel} Pt (Inv ▼)`, font: { color: '#F59E0B', size: 11 } },
      tickfont: { color: '#F59E0B', size: 10 },
      showgrid: false,
      range: rangeY2,
      autorange: false,
      fixedrange: true
    };
  }

  lastFvLiveAt = Date.now();
  chartEl._defaultZoomReset = null;
  layout.uirevision = getChartUiRevision('fair-vix-chart', `${currentAssetPair}:${currentFvTf}`);
  Plotly.react(chartEl, traces, layout, { displayModeBar: false, responsive: true }).then(() => {
    attachDualPaneCrosshair('fair-vix-chart', 'rgba(245, 158, 11, 0.35)');
  });
}

function renderVixFuturesCurveChart(vf, spotVix) {
  const chartEl = document.getElementById('pop-futures-curve-chart');
  if (!chartEl || !vf || !Array.isArray(vf.contracts) || vf.contracts.length === 0) return;

  const validContracts = vf.contracts.filter(c => typeof c.price === 'number' && !isNaN(c.price));
  if (validContracts.length === 0) return;

  const regime = vf.regime || 'CONTANGO';
  const isFullInv = (regime === 'FULL BACKWARDATION');
  const isFrontInv = (regime === 'FRONT BACKWARDATION');

  // Curve styling by regime
  let curveColor = '#38BDF8'; // Sky blue / cyan for normal Contango
  if (isFullInv) {
    curveColor = '#EF4444'; // Red for Full Backwardation
  } else if (isFrontInv) {
    curveColor = '#F59E0B'; // Amber for Front Inversion
  } else if (regime === 'BELLY INVERSION') {
    curveColor = '#FB7185'; // Rose for Belly Inversion
  } else if (regime === 'FLATTENING') {
    curveColor = '#CBD5E1'; // Slate for Flattening
  }

  const effSpot = (typeof vf.spot_vix === 'number' && vf.spot_vix > 0) ? vf.spot_vix : spotVix;
  const spotTag = vf.is_gth_spot ? ' GTH' : '';

  // Update chart legend elements
  const swatchEl = document.getElementById('pop-curve-line-swatch');
  if (swatchEl) swatchEl.style.backgroundColor = curveColor;
  const spotLblEl = document.getElementById('pop-curve-spot-lbl');
  if (spotLblEl && typeof effSpot === 'number') {
    spotLblEl.textContent = `Spot VIX (${effSpot.toFixed(2)}${spotTag})`;
  }
  const popVix1dEl = document.getElementById('pop-futures-vix1d-tag');
  if (popVix1dEl) {
    const activeSrc = (currentViewMode === 'historical' && cachedHistoricalData) ? cachedHistoricalData : (lastLiveUpdatePayload || cachedBootstrap);
    const v1Obj = activeSrc ? activeSrc.vix1d : null;
    if (v1Obj && typeof v1Obj.current === 'number' && v1Obj.current > 0) {
      popVix1dEl.textContent = `1D: ${v1Obj.current.toFixed(2)}`;
      popVix1dEl.className = v1Obj.is_1d_spike
        ? "text-[9px] font-mono font-bold px-1.5 py-0.5 rounded bg-red-950/80 text-red-300 border border-red-700/70"
        : "text-[9px] font-mono px-1.5 py-0.5 rounded bg-lime-950/70 text-lime-300 border border-lime-700/60";
      popVix1dEl.classList.remove('hidden');
    } else {
      popVix1dEl.classList.add('hidden');
    }
  }
  const popVix9dEl = document.getElementById('pop-futures-vix9d-tag');
  if (popVix9dEl) {
    const activeSrc = (currentViewMode === 'historical' && cachedHistoricalData) ? cachedHistoricalData : (lastLiveUpdatePayload || cachedBootstrap);
    const v9Obj = activeSrc ? activeSrc.vix9d : null;
    if (v9Obj && typeof v9Obj.current === 'number' && v9Obj.current > 0) {
      popVix9dEl.textContent = `9D: ${v9Obj.current.toFixed(2)}`;
      popVix9dEl.className = v9Obj.is_front_kink
        ? "text-[9px] font-mono font-bold px-1.5 py-0.5 rounded bg-red-950/80 text-red-300 border border-red-700/70"
        : "text-[9px] font-mono px-1.5 py-0.5 rounded bg-pink-950/70 text-pink-300 border border-pink-700/60";
      popVix9dEl.classList.remove('hidden');
    } else {
      popVix9dEl.classList.add('hidden');
    }
  }

  // X labels: Tenor + Month (e.g. M1 Dec, M2 Jan...)
  const xLabels = validContracts.map(c => {
    const mStr = c.month_name ? c.month_name.split(' ')[0] : '';
    return `${c.tenor} ${mStr}`;
  });
  const yValues = validContracts.map(c => c.price);
  const textLabels = validContracts.map(c => c.price.toFixed(2));

  const traces = [];

  // Trace 0: Spot VIX Reference Line (horizontal dashed)
  if (typeof effSpot === 'number' && effSpot > 0) {
    traces.push({
      x: xLabels,
      y: xLabels.map(() => effSpot),
      mode: 'lines',
      name: vf.is_gth_spot ? 'Spot VIX (GTH)' : 'Spot VIX',
      line: {
        color: '#10B981', // Emerald green
        width: 1.5,
        dash: 'dash'
      },
      hovertemplate: '<b>%{fullData.name}</b>: %{y:.2f}<extra></extra>'
    });
  }

  // Trace 1: Futures Curve Line + Markers + Text Labels
  traces.push({
    x: xLabels,
    y: yValues,
    mode: 'lines+markers+text',
    name: 'Futures Curve',
    text: textLabels,
    textposition: 'top center',
    textfont: {
      family: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
      size: 9,
      color: '#F8FAFC'
    },
    line: {
      color: curveColor,
      width: 2.5,
      shape: 'spline',
      smoothing: 0.6
    },
    marker: {
      color: curveColor,
      size: 6,
      line: {
        color: '#0F172A',
        width: 1.5
      }
    },
    hovertemplate: validContracts.map(c => {
      const spVal = (typeof c.diff === 'number') ? c.diff : (typeof c.spread === 'number' ? c.spread : null);
      const isInv = (spVal !== null && spVal < -0.01);
      const isFlat = (spVal !== null && Math.abs(spVal) <= 0.01);
      const spType = isInv ? 'Backwardation' : (isFlat ? 'Flat' : 'Contango');
      const spStr = (spVal !== null) ? `${spVal >= 0 ? '+' : ''}${spVal.toFixed(2)} pts` : '—';
      const pctStr = (typeof c.contango_pct === 'number') ? `${c.contango_pct >= 0 ? '+' : ''}${c.contango_pct.toFixed(2)}%` : '—';
      const dteStr = (typeof c.dte === 'number' && Number.isFinite(c.dte)) ? `${c.dte}d` : '--';
      return `<b>${c.tenor} • ${c.month_name || ''} (${c.symbol || c.localSymbol})</b><br>` +
             `Price: <b>${c.price.toFixed(2)}</b><br>` +
             `DTE: <b>${dteStr}</b><br>` +
             `Roll: <b>${pctStr}</b> (${spStr} • ${spType})` +
             `<extra></extra>`;
    })
  });

  const layout = {
    uirevision: 'pop-futures-curve',
    height: 140,
    margin: { l: 30, r: 16, t: 18, b: 24 },
    paper_bgcolor: 'rgba(0,0,0,0)',
    plot_bgcolor: 'rgba(0,0,0,0)',
    showlegend: false,
    xaxis: {
      tickfont: {
        size: 9,
        color: '#94A3B8',
        family: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace'
      },
      gridcolor: 'rgba(51, 65, 85, 0.25)',
      zeroline: false
    },
    yaxis: {
      tickfont: {
        size: 9,
        color: '#94A3B8',
        family: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace'
      },
      tickformat: '.1f',
      gridcolor: 'rgba(51, 65, 85, 0.35)',
      zeroline: false,
      autorange: true
    }
  };

  const config = {
    displayModeBar: false,
    responsive: true
  };

  Plotly.react(chartEl, traces, layout, config);
}

function updateOvervixArtifactUI(activeOv, vixPtChg) {
  const tagConf = document.getElementById('tag-ov-confirm');
  const subEl = document.getElementById('lbl-ov-artifact-sub');
  const popSessTag = document.getElementById('pop-ov-session-tag');
  const popRaw = document.getElementById('pop-ov-raw');
  const popCal = document.getElementById('pop-ov-cal');
  const popClean = document.getElementById('pop-ov-clean');
  const popSrc = document.getElementById('pop-ov-conf-source');
  const popConfBadge = document.getElementById('pop-ov-conf-badge');
  const popVixChg = document.getElementById('pop-ov-vix-chg');
  const popFutChg = document.getElementById('pop-ov-fut-chg');
  const popFutRes = document.getElementById('pop-ov-fut-res');
  const popDiv = document.getElementById('pop-ov-div');
  const popDesc = document.getElementById('pop-ov-desc');
  const popNDays = document.getElementById('pop-ov-ndays');
  const popLambda = document.getElementById('pop-ov-lambda');
  const btnToggleMode = document.getElementById('btn-toggle-ov-cal-mode');
  const popSplitBadge = document.getElementById('pop-ov-split-badge');
  const popGapRes = document.getElementById('pop-ov-gap-res');
  const popGapDetail = document.getElementById('pop-ov-gap-detail');
  const popIntraRes = document.getElementById('pop-ov-intra-res');
  const popIntraDetail = document.getElementById('pop-ov-intra-detail');
  const popSplitDesc = document.getElementById('pop-ov-split-desc');

  if (!activeOv || !activeOv.confirmation) {
    if (tagConf) tagConf.classList.add('hidden');
    if (subEl) subEl.textContent = !activeOv ? 'VIX closed · Shield paused' : 'Cal +0.00 · VX30 --';
    if (popSplitBadge) {
      popSplitBadge.textContent = 'PRE-OPEN';
      popSplitBadge.className = 'text-[10px] px-1.5 py-0.5 rounded font-bold uppercase bg-slate-800 text-slate-300 border border-slate-700';
    }
    if (popGapRes) popGapRes.textContent = '--.-- pts';
    if (popGapDetail) popGapDetail.textContent = 'SPX --% · VIX --';
    if (popIntraRes) popIntraRes.textContent = '--.-- pts';
    if (popIntraDetail) popIntraDetail.textContent = 'SPX --% · VIX --';
    if (popSplitDesc) popSplitDesc.textContent = 'Awaiting 09:30 ET cash open bar.';
    return;
  }

  const sp = activeOv.split || null;
  const splitToneMap = {
    red: 'bg-red-950/90 text-red-300 border border-red-700 font-bold',
    rose: 'bg-rose-950/90 text-rose-300 border border-rose-700 font-bold',
    amber: 'bg-amber-950/90 text-amber-300 border border-amber-700 font-bold',
    purple: 'bg-purple-950/90 text-purple-300 border border-purple-700 font-bold',
    slate: 'bg-slate-800 text-slate-300 border border-slate-700 font-semibold',
  };
  if (sp && sp.available) {
    if (popSplitBadge) {
      popSplitBadge.textContent = sp.driver_badge || 'BALANCED';
      popSplitBadge.className = `text-[10px] px-1.5 py-0.5 rounded uppercase ${splitToneMap[sp.tone] || splitToneMap.slate}`;
    }
    if (popGapRes) {
      popGapRes.textContent = `${fmtPts(sp.gap_residual_pts)} pts`;
      popGapRes.className = `text-xs font-bold font-mono ${sp.gap_residual_pts >= 0.60 ? 'text-amber-300' : (sp.gap_residual_pts <= -0.30 ? 'text-emerald-300' : 'text-white')}`;
    }
    if (popGapDetail) popGapDetail.textContent = `SPX ${fmtPct(sp.gap_spx_pct)} · VIX ${fmtPts(sp.gap_vix_pt)}`;
    if (popIntraRes) {
      popIntraRes.textContent = `${fmtPts(sp.intra_residual_pts)} pts`;
      popIntraRes.className = `text-xs font-bold font-mono ${sp.intra_residual_pts >= 0.60 ? 'text-rose-300' : (sp.intra_residual_pts <= -0.60 ? 'text-purple-300' : (sp.intra_residual_pts <= -0.30 ? 'text-emerald-300' : 'text-white'))}`;
    }
    if (popIntraDetail) popIntraDetail.textContent = `SPX ${fmtPct(sp.intra_spx_pct)} · VIX ${fmtPts(sp.intra_vix_pt)}`;
    if (popSplitDesc) popSplitDesc.textContent = sp.summary || 'Overnight vs. intraday split active.';
  } else {
    if (popSplitBadge) {
      popSplitBadge.textContent = (sp && sp.driver_badge) ? sp.driver_badge : 'PRE-OPEN';
      popSplitBadge.className = `text-[10px] px-1.5 py-0.5 rounded uppercase ${splitToneMap.slate}`;
    }
    if (popGapRes) { popGapRes.textContent = '--.-- pts'; popGapRes.className = 'text-xs font-bold font-mono text-slate-400'; }
    if (popGapDetail) popGapDetail.textContent = 'SPX --% · VIX --';
    if (popIntraRes) { popIntraRes.textContent = '--.-- pts'; popIntraRes.className = 'text-xs font-bold font-mono text-slate-400'; }
    if (popIntraDetail) popIntraDetail.textContent = 'SPX --% · VIX --';
    if (popSplitDesc) popSplitDesc.textContent = (sp && sp.summary) ? sp.summary : 'Awaiting 09:30 ET cash open bar.';
  }

  const cal = activeOv.calendar || {};
  const conf = activeOv.confirmation || {};
  const calMode = activeOv.cal_mode || currentOvCalMode || 'raw';
  const rawPts = (typeof activeOv.raw_residual_pts === 'number') ? activeOv.raw_residual_pts : activeOv.residual_pts;
  const calPts = (typeof activeOv.calendar_effect_pts === 'number') ? activeOv.calendar_effect_pts : (cal.calendar_effect_pts || 0.0);
  const cleanPts = (typeof activeOv.clean_residual_pts === 'number') ? activeOv.clean_residual_pts : (rawPts - calPts);

  const toneBadgeMap = {
    amber: 'bg-amber-950/90 text-amber-300 border border-amber-700 font-bold',
    purple: 'bg-purple-950/90 text-purple-300 border border-purple-700 font-bold',
    emerald: 'bg-emerald-950/90 text-emerald-300 border border-emerald-700 font-bold',
    cyan: 'bg-cyan-950/90 text-cyan-300 border border-cyan-700 font-bold',
    slate: 'bg-slate-800 text-slate-300 border border-slate-700 font-semibold',
  };
  const badgeStyle = toneBadgeMap[conf.tone] || toneBadgeMap.slate;

  if (tagConf) {
    const shortTxt = conf.short_badge || '';
    if (shortTxt) {
      tagConf.textContent = shortTxt;
      tagConf.className = `text-[9px] px-1 py-0.5 rounded uppercase tracking-wider whitespace-nowrap ${badgeStyle}`;
      tagConf.classList.remove('hidden');
    } else {
      tagConf.classList.add('hidden');
    }
  }

  if (subEl) {
    const sTag = cal.session_tag || 'NORMAL';
    const shortCalTag = (sTag === 'MONDAY ROLL') ? 'Mon'
      : (sTag === 'FRIDAY BLEED' ? 'Fri'
      : (sTag === 'POST-HOLIDAY' ? 'Hol'
      : (sTag === 'PRE-HOLIDAY' ? 'Pre' : 'Cal')));
    const calPart = (calMode === 'calendar_clean') ? 'Clean' : `${shortCalTag} ${fmtPts(calPts)}`;
    let futPart = 'VX30 --';
    if (conf.source === 'VX30' && typeof conf.conf_pt_change === 'number') {
      futPart = `VX30 ${fmtPts(conf.conf_pt_change)}`;
    } else if (conf.source === 'VIX3M' && typeof conf.conf_pt_change === 'number') {
      futPart = `3M ${fmtPts(conf.conf_pt_change)}`;
    }
    subEl.textContent = `${calPart} · ${futPart}`;
    subEl.className = `text-[9px] font-mono mt-0.5 truncate ${conf.tone === 'amber' ? 'text-amber-300 font-semibold' : (conf.tone === 'purple' ? 'text-purple-300 font-semibold' : (conf.tone === 'cyan' ? 'text-cyan-300 font-semibold' : (calMode === 'calendar_clean' ? 'text-emerald-300' : 'text-slate-400')))}`;
  }

  if (popSessTag) {
    const sessTag = cal.session_tag || 'NORMAL';
    popSessTag.textContent = sessTag;
    const sessTone = cal.is_artifact_window
      ? 'bg-amber-950/80 text-amber-300 border border-amber-700/80'
      : 'bg-slate-800 text-slate-300 border border-slate-700';
    popSessTag.className = `text-[10px] px-1.5 py-0.5 rounded font-bold uppercase ${sessTone}`;
  }
  if (popRaw) popRaw.textContent = (typeof rawPts === 'number') ? `${fmtPts(rawPts)} pts` : '--.-- pts';
  if (popCal) {
    popCal.textContent = `${fmtPts(calPts)} pts`;
    popCal.className = `text-xs font-bold font-mono ${calPts > 0.05 ? 'text-amber-300' : (calPts < -0.05 ? 'text-purple-300' : 'text-slate-300')}`;
  }
  if (popClean) {
    popClean.textContent = (typeof cleanPts === 'number') ? `${fmtPts(cleanPts)} pts` : '--.-- pts';
    popClean.className = `text-xs font-bold font-mono ${(typeof cleanPts === 'number' && cleanPts >= currentSpxThreshold) ? 'text-rose-400' : 'text-emerald-300'}`;
  }
  if (popSrc) popSrc.textContent = conf.source || 'NONE';
  if (popConfBadge) {
    popConfBadge.textContent = conf.badge || 'ALIGNED';
    popConfBadge.className = `text-[10px] px-1.5 py-0.5 rounded uppercase ${badgeStyle}`;
  }
  if (popVixChg) popVixChg.textContent = (typeof vixPtChg === 'number') ? `${fmtPts(vixPtChg)} pts` : '--';
  if (popFutChg) popFutChg.textContent = (typeof conf.conf_pt_change === 'number') ? `${fmtPts(conf.conf_pt_change)} pts` : '--';
  if (popFutRes) popFutRes.textContent = (typeof conf.fut_residual_pts === 'number') ? `${fmtPts(conf.fut_residual_pts)} pts` : '--';
  if (popDiv) {
    if (typeof conf.divergence_pts === 'number') {
      popDiv.textContent = `${fmtPts(conf.divergence_pts)} pts`;
      popDiv.className = `font-semibold ${conf.divergence_pts >= 0.6 ? 'text-amber-300' : (conf.divergence_pts <= -0.6 ? 'text-purple-300' : 'text-slate-300')}`;
    } else {
      popDiv.textContent = '--';
    }
  }
  if (popDesc) popDesc.textContent = conf.description || 'Evaluating calendar drift and futures confirmation...';
  if (popNDays) {
    const np = cal.n_30d_prev;
    const nc = cal.n_30d;
    const dn = cal.delta_n_30d;
    const evp = cal.eff_var_30d_prev;
    const evc = cal.eff_var_30d;
    const dev = cal.delta_eff_var_30d;
    if (typeof evp === 'number' && typeof evc === 'number') {
      const dStr = (typeof dev === 'number') ? `${dev >= 0 ? '+' : ''}${dev.toFixed(2)}v` : '--';
      popNDays.textContent = `30D Var-T: ${evp.toFixed(2)} → ${evc.toFixed(2)} (${dStr})`;
      popNDays.title = `Unified Var-T 30D effective days (w_off=0.08, half-day=0.65) · Raw Trd: ${np ?? '--'} → ${nc ?? '--'} (${typeof dn === 'number' ? (dn >= 0 ? '+' : '') + dn + 'd' : '--'})`;
    } else {
      popNDays.textContent = (typeof np === 'number' && typeof nc === 'number')
        ? `30D Trd: ${np} → ${nc} (${dn >= 0 ? '+' : ''}${dn}d)`
        : '30D Var-T: -- → --';
    }
  }
  if (popLambda) {
    const lam = cal.lambda_empirical;
    popLambda.textContent = (typeof lam === 'number') ? `λ=${lam.toFixed(2)}` : 'λ=--';
    popLambda.title = 'Empirical calendar drift factor calibrated on Var-T clock (w_off=0.08, w_half=0.65)';
  }
  if (btnToggleMode) {
    const isClean = (calMode === 'calendar_clean');
    btnToggleMode.textContent = isClean ? 'Alerts: Cal-Clean' : 'Alerts: Raw';
    btnToggleMode.className = isClean
      ? 'px-2 py-0.5 rounded font-semibold bg-emerald-950/90 hover:bg-emerald-900 text-emerald-300 border border-emerald-700 transition cursor-pointer'
      : 'px-2 py-0.5 rounded font-semibold bg-slate-800 hover:bg-slate-700 text-cyan-300 border border-slate-700 transition cursor-pointer';
  }
}

function updateVixFuturesUI(vf, spotVix) {
  if (!vf) return;

  lastVixFuturesData = vf;
  lastSpotVixVal = spotVix;

  const tagRegime = document.getElementById('tag-futures-regime');
  const lblSpreads = document.getElementById('lbl-futures-spreads');
  const chartBadge = document.getElementById('chart-futures-badge');
  const chartSpread = document.getElementById('chart-futures-spread');

  // Popover elements
  const popBadge = document.getElementById('pop-futures-badge');
  const popVx30 = document.getElementById('pop-futures-vx30');
  const popVx30Chg = document.getElementById('pop-futures-vx30-chg');
  const popM1M2 = document.getElementById('pop-futures-m1m2');
  const popM1M2Pts = document.getElementById('pop-futures-m1m2-pts');
  const popM4M7 = document.getElementById('pop-futures-m4m7');
  const popM4M7Pts = document.getElementById('pop-futures-m4m7-pts');
  const popSpotBasis = document.getElementById('pop-futures-spot-basis');
  const popInvPairs = document.getElementById('pop-futures-inv-pairs');
  const popDesc = document.getElementById('pop-futures-desc');
  const popTableBody = document.getElementById('pop-futures-table-body');

  const regime = vf.regime || 'CONTANGO';
  const isFullInv = (regime === 'FULL BACKWARDATION');
  const isFrontInv = (regime === 'FRONT BACKWARDATION');
  const isBellyInv = (regime === 'BELLY INVERSION');

  // Badge styling
  let badgeClass = 'bg-emerald-950 text-emerald-300 border border-emerald-800 font-semibold';
  let shortText = 'FUT: CONTANGO';
  let cardFutText = 'FUT: CONT';
  let cardFutTitle = 'VIX Futures: Contango';
  if (isFullInv) {
    badgeClass = 'bg-red-950/90 text-red-300 border border-red-700 animate-pulse font-bold';
    shortText = 'FUT: FULL BACKWARDATION';
    cardFutText = 'FUT: FULL';
    cardFutTitle = 'VIX Futures: Full Backwardation';
  } else if (isFrontInv) {
    badgeClass = 'bg-amber-950/80 text-amber-300 border border-amber-800 font-bold';
    shortText = 'FUT: FRONT INVERTED';
    cardFutText = 'FUT: FRNT';
    cardFutTitle = 'VIX Futures: Front Backwardation';
  } else if (isBellyInv) {
    badgeClass = 'bg-rose-950/80 text-rose-300 border border-rose-800 font-bold';
    shortText = 'FUT: BELLY INVERTED';
    cardFutText = 'FUT: BELLY';
    cardFutTitle = 'VIX Futures: Belly Inversion';
  } else if (regime === 'FLATTENING') {
    badgeClass = 'bg-slate-800 text-amber-200 border border-slate-700 font-semibold';
    shortText = 'FUT: FLATTENING';
    cardFutText = 'FUT: FLAT';
    cardFutTitle = 'VIX Futures: Flattening';
  }

  const ndxHide = (currentAssetPair === 'NDX') ? ' hidden' : '';
  if (tagRegime) {
    tagRegime.textContent = cardFutText;
    tagRegime.title = cardFutTitle;
    tagRegime.className = `text-[9px] px-1.5 py-0.5 rounded uppercase tracking-wider whitespace-nowrap ${badgeClass}${ndxHide}`;
  }

  // Card 5 spreads subtitle
  const m1m2PctStr = (typeof vf.m1_m2_pct === 'number') ? `${vf.m1_m2_pct >= 0 ? '+' : ''}${vf.m1_m2_pct.toFixed(2)}%` : '-.--%';
  const m4m7PctStr = (typeof vf.m4_m7_pct === 'number') ? `${vf.m4_m7_pct >= 0 ? '+' : ''}${vf.m4_m7_pct.toFixed(2)}%` : '-.--%';
  if (lblSpreads) {
    lblSpreads.textContent = `M1/M2: ${m1m2PctStr}`;
    lblSpreads.className = `font-mono text-[10px] mt-0.5 truncate ${vf.is_front_inverted ? 'text-red-400 font-semibold' : 'text-slate-400'}${ndxHide}`;
  }

  // Chart strip badge & spread
  if (chartBadge) {
    chartBadge.textContent = shortText;
    chartBadge.className = `text-[10px] font-mono uppercase tracking-wider px-2 py-0.5 rounded ${badgeClass}`;
    chartBadge.classList.remove('hidden');
  }
  if (chartSpread) {
    chartSpread.textContent = `M1/M2: ${m1m2PctStr} | M4/M7: ${m4m7PctStr}`;
    chartSpread.className = `text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-950 border border-slate-700/80 ${vf.is_front_inverted ? 'text-red-300 font-semibold' : 'text-slate-300'}`;
    chartSpread.classList.remove('hidden');
  }

  // Popover Key Metrics Grid
  const vx30 = vf.vx30 || null;
  if (popVx30) {
    popVx30.textContent = (vx30 && typeof vx30.price === 'number') ? vx30.price.toFixed(2) : '--.--';
  }
  if (popVx30Chg) {
    if (vx30 && vx30.has_change && typeof vx30.pt_change === 'number') {
      const chg = vx30.pt_change;
      popVx30Chg.textContent = `${chg >= 0 ? '+' : ''}${chg.toFixed(2)} pts`;
      popVx30Chg.className = `text-[9px] font-mono ${chg > 0 ? 'text-rose-400 font-semibold' : (chg < 0 ? 'text-emerald-400 font-semibold' : 'text-slate-400')}`;
    } else {
      popVx30Chg.textContent = '-.-- pts';
      popVx30Chg.className = 'text-[9px] font-mono text-slate-400';
    }
  }
  if (popBadge) {
    popBadge.textContent = regime;
    popBadge.className = `text-[10px] px-1.5 py-0.5 rounded font-bold uppercase ${badgeClass}`;
  }
  if (popM1M2) {
    popM1M2.textContent = m1m2PctStr;
    popM1M2.className = `text-xs font-bold font-mono ${vf.is_front_inverted ? 'text-red-400' : 'text-emerald-400'}`;
  }
  if (popM1M2Pts) {
    const diffStr = (typeof vf.m1_m2_diff === 'number') ? `${vf.m1_m2_diff >= 0 ? '+' : ''}${vf.m1_m2_diff.toFixed(2)} pts` : '-.-- pts';
    popM1M2Pts.textContent = diffStr;
  }
  if (popM4M7) {
    popM4M7.textContent = m4m7PctStr;
    popM4M7.className = `text-xs font-bold font-mono ${vf.is_mid_inverted ? 'text-rose-400' : 'text-emerald-400'}`;
  }
  if (popM4M7Pts) {
    const diff47Str = (typeof vf.m4_m7_diff === 'number') ? `${vf.m4_m7_diff >= 0 ? '+' : ''}${vf.m4_m7_diff.toFixed(2)} pts` : '-.-- pts';
    popM4M7Pts.textContent = diff47Str;
  }
  if (popSpotBasis) {
    const bStr = (typeof vf.spot_basis === 'number') ? `${vf.spot_basis >= 0 ? '+' : ''}${vf.spot_basis.toFixed(2)} pts` : '-.-- pts';
    popSpotBasis.textContent = bStr;
  }
  if (popInvPairs) {
    popInvPairs.textContent = `${vf.inv_count || 0} / ${vf.total_pairs || 0} Inverted${vf.is_m1_roll_pinned ? ' · M1 pinned' : ''}`;
    popInvPairs.className = `text-[9px] font-mono ${vf.inv_count >= 3 ? 'text-red-400 font-bold' : 'text-slate-400'}`;
  }
  if (popDesc) {
    popDesc.textContent = vf.description || 'Evaluating VIX futures term structure...';
  }

  // Populate M1..M8 Term Structure Table
  if (popTableBody && Array.isArray(vf.contracts)) {
    popTableBody.innerHTML = vf.contracts.map((c, i) => {
      const diffVal = (typeof c.diff === 'number') ? c.diff : (typeof c.spread === 'number' ? c.spread : null);
      const isInv = (typeof c.is_inverted === 'boolean')
        ? c.is_inverted
        : (diffVal !== null && diffVal <= -0.15);
      const isFlat = (typeof c.is_flat === 'boolean')
        ? c.is_flat
        : (!isInv && diffVal !== null && Math.abs(diffVal) < 0.15);
      const isLast = (i === vf.contracts.length - 1);
      const spreadStr = (diffVal !== null) ? `${diffVal >= 0 ? '+' : ''}${diffVal.toFixed(2)}` : (isLast ? '—' : '-');
      const pctStr = (typeof c.contango_pct === 'number') ? `${c.contango_pct >= 0 ? '+' : ''}${c.contango_pct.toFixed(2)}%` : (isLast ? '—' : '-');
      const spreadColor = isLast ? 'text-slate-500' : (isInv ? 'text-red-400 font-bold' : (isFlat ? 'text-slate-400 font-medium' : 'text-emerald-400 font-semibold'));
      const rowBg = isInv ? 'bg-red-950/20' : (isFlat ? 'bg-slate-900/40' : '');
      const expStr = c.expiry && c.expiry.length >= 10 ? c.expiry.slice(5) : (c.expiry || '-');
      const dteStr = (c.dte !== null && c.dte !== undefined) ? `(${c.dte}d)` : '';
      const hasChg = (typeof c.pt_change === 'number' && !isNaN(c.pt_change));
      const chgStr = hasChg ? `${c.pt_change >= 0 ? '+' : ''}${c.pt_change.toFixed(2)}` : '—';
      const chgColor = !hasChg ? 'text-slate-500' : (c.pt_change > 0.01 ? 'text-rose-400 font-semibold' : (c.pt_change < -0.01 ? 'text-emerald-400 font-semibold' : 'text-slate-300'));

      return `
        <tr class="hover:bg-slate-800/40 transition ${rowBg}">
          <td class="py-1 px-1.5 font-bold ${isInv ? 'text-red-300' : (isFlat ? 'text-slate-300' : 'text-white')}">${c.tenor}</td>
          <td class="py-1 px-1 text-slate-300 whitespace-nowrap">${c.month_name} <span class="text-slate-500 text-[9px]">${c.symbol}</span></td>
          <td class="py-1 px-1 text-slate-400 whitespace-nowrap">${expStr} <span class="text-cyan-400 text-[9px]">${dteStr}</span></td>
          <td class="py-1 px-1 text-right text-white font-bold">${c.price !== null ? c.price.toFixed(2) : '-.--'}</td>
          <td class="py-1 px-1 text-right font-mono ${chgColor}">${chgStr}</td>
          <td class="py-1 px-1 text-right font-mono ${spreadColor}">${spreadStr}</td>
          <td class="py-1 px-1.5 text-right font-mono ${spreadColor}">${pctStr}</td>
        </tr>
      `;
    }).join('');
  }

  // Update curve chart if popover is open
  const popoverTs = document.getElementById('popover-vix-futures');
  if (popoverTs && !popoverTs.classList.contains('hidden')) {
    renderVixFuturesCurveChart(vf, spotVix);
  }
}

// ==============================================================================
// REAL-TIME UPDATE DISPATCHER
// ==============================================================================

function getActiveSwingDivPayload(data = null, isNdx = (currentAssetPair === 'NDX')) {
  const src = data || (currentViewMode === 'historical' && cachedHistoricalData ? cachedHistoricalData : (lastLiveUpdatePayload || cachedBootstrap));
  let sd = null;
  if (src) {
    if (isNdx) {
      sd = (src.ndx && src.ndx.swing_divergence) ? src.ndx.swing_divergence : null;
    } else if (!src.is_historical && isGthEnabled && src.gth && (src.session_status === 'GTH_ACTIVE' || src.session_status === 'OVERNIGHT_ES_ONLY') && src.gth.swing_divergence) {
      sd = src.gth.swing_divergence;
    } else {
      sd = src.swing_divergence || null;
    }
  }
  const histCache = isNdx ? cachedSwingDivNdx : cachedSwingDivSpx;
  if (!sd) return histCache;
  if ((!Array.isArray(sd.historical) || sd.historical.length === 0) && histCache && Array.isArray(histCache.historical)) {
    return { ...sd, historical: histCache.historical };
  }
  return sd;
}

function buildSwingDivConnectorShapes(sdItem) {
  if (!sdItem) return [];
  const shapes = [];
  const isB = (sdItem.direction === 'BULLISH_LONG');
  if (sdItem.spotAnchorX && sdItem.plotX && typeof sdItem.spotAnchorY === 'number' && !isNaN(sdItem.spotAnchorY) && typeof sdItem.plotSpotY === 'number' && !isNaN(sdItem.plotSpotY)) {
    shapes.push({
      type: 'line',
      xref: 'x',
      yref: 'y',
      x0: sdItem.spotAnchorX,
      x1: sdItem.plotX,
      y0: sdItem.spotAnchorY,
      y1: sdItem.plotSpotY,
      line: {
        color: isB ? 'rgba(16, 185, 129, 0.78)' : 'rgba(244, 63, 94, 0.78)',
        width: 1.7,
        dash: 'dot'
      },
      layer: 'above'
    });
  }
  if (sdItem.volAnchorX && sdItem.plotX && typeof sdItem.volAnchorY === 'number' && !isNaN(sdItem.volAnchorY) && typeof sdItem.plotVolY === 'number' && !isNaN(sdItem.plotVolY)) {
    shapes.push({
      type: 'line',
      xref: 'x',
      yref: 'y2',
      x0: sdItem.volAnchorX,
      x1: sdItem.plotX,
      y0: sdItem.volAnchorY,
      y1: sdItem.plotVolY,
      line: {
        color: 'rgba(251, 191, 36, 0.85)',
        width: 1.7,
        dash: 'dash'
      },
      layer: 'above'
    });
  }
  return shapes;
}

function buildCorrSwingDivOverlay(times, spotYSeries, volYSeries, rawSpotSeries, isNdx, assetLabel, volLabel, baseShapes = []) {
  const safeBase = Array.isArray(baseShapes) ? baseShapes.slice() : [];
  const swingDivMap = getSwingDivMapByDate(isNdx);
  if (!showCorrSwingDiv || swingDivMap.size === 0 || !Array.isArray(times) || times.length === 0) {
    return { traces: [], initialShapes: safeBase, hoverMeta: null };
  }

  const dayLastIdxMap = new Map();
  for (let i = 0; i < times.length; i++) {
    const dStr = String(times[i] || '').slice(0, 10);
    if (dStr) dayLastIdxMap.set(dStr, i);
  }

  const visibleSdByDate = new Map();
  const bullX = [], bullY = [], bullText = [];
  const bearX = [], bearY = [], bearText = [];
  let latestSd = null;

  dayLastIdxMap.forEach((idx, d) => {
    const sdItem = swingDivMap.get(d);
    const sPlotVal = spotYSeries[idx];
    const vPlotVal = volYSeries ? volYSeries[idx] : null;
    if (!sdItem || typeof sPlotVal !== 'number' || isNaN(sPlotVal)) return;

    const plotX = times[idx];
    const spotRefDate = sdItem.spot_anchor_date || sdItem.anchor_date;
    const volRefDate = sdItem.anchor_date;
    const saIdx = spotRefDate ? dayLastIdxMap.get(spotRefDate) : undefined;
    const vaIdx = volRefDate ? dayLastIdxMap.get(volRefDate) : undefined;

    const spotAnchorX = (saIdx !== undefined) ? times[saIdx] : null;
    const spotAnchorY = (saIdx !== undefined && typeof spotYSeries[saIdx] === 'number' && !isNaN(spotYSeries[saIdx])) ? spotYSeries[saIdx] : null;
    const volAnchorX = (vaIdx !== undefined) ? times[vaIdx] : null;
    const volAnchorY = (vaIdx !== undefined && volYSeries && typeof volYSeries[vaIdx] === 'number' && !isNaN(volYSeries[vaIdx])) ? volYSeries[vaIdx] : null;

    const enrichedSd = {
      ...sdItem,
      date: d,
      plotX,
      plotSpotY: sPlotVal,
      plotVolY: (typeof vPlotVal === 'number' && !isNaN(vPlotVal)) ? vPlotVal : null,
      spotAnchorX,
      spotAnchorY,
      volAnchorX,
      volAnchorY
    };
    visibleSdByDate.set(d, enrichedSd);
    latestSd = enrichedSd;

    const displaySpot = (rawSpotSeries && typeof rawSpotSeries[idx] === 'number' && !isNaN(rawSpotSeries[idx]))
      ? rawSpotSeries[idx]
      : sdItem.spot;
    const spotDispStr = (typeof displaySpot === 'number' && !isNaN(displaySpot))
      ? displaySpot.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
      : '--';
    const fwdStr = (typeof sdItem.fwd_5d_pct === 'number' || typeof sdItem.fwd_10d_pct === 'number')
      ? `<br>Fwd ${assetLabel}: 5D <b>${typeof sdItem.fwd_5d_pct === 'number' ? (sdItem.fwd_5d_pct >= 0 ? '+' : '') + sdItem.fwd_5d_pct.toFixed(2) + '%' : '--'}</b> | 10D <b>${typeof sdItem.fwd_10d_pct === 'number' ? (sdItem.fwd_10d_pct >= 0 ? '+' : '') + sdItem.fwd_10d_pct.toFixed(2) + '%' : '--'}</b>`
      : '';
    const hTxt = (sdItem.direction === 'BULLISH_LONG'
      ? `<b>▲ Bullish Swing Div (${sdItem.strength})</b> — ${d}`
      : `<b>▼ Bearish Swing Div (${sdItem.strength})</b> — ${d}`) +
      `<br>${volLabel} ${sdItem.vol.toFixed(2)} (<b>${sdItem.vol_excess_pts >= 0 ? '+' : ''}${sdItem.vol_excess_pts.toFixed(2)} pts</b> vs ${volRefDate} @ ${sdItem.ref_vol.toFixed(2)})` +
      `<br>${assetLabel} ${spotDispStr} (<b>${sdItem.spot_margin_pct >= 0 ? '+' : ''}${sdItem.spot_margin_pct.toFixed(2)}%</b> vs ${spotRefDate} @ ${sdItem.ref_spot.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })})${fwdStr}`;

    if (sdItem.direction === 'BULLISH_LONG') {
      bullX.push(plotX);
      bullY.push(sPlotVal);
      bullText.push(hTxt);
    } else {
      bearX.push(plotX);
      bearY.push(sPlotVal);
      bearText.push(hTxt);
    }
  });

  const traces = [];
  if (bullX.length > 0) {
    traces.push({
      x: bullX,
      y: bullY,
      text: bullText,
      mode: 'markers',
      name: 'Swing Long Div ▲',
      marker: { color: '#10B981', size: 10, symbol: 'triangle-up', line: { color: '#ECFDF5', width: 1.2 } },
      xaxis: 'x',
      yaxis: 'y',
      hovertemplate: '%{text}<extra></extra>'
    });
  }
  if (bearX.length > 0) {
    traces.push({
      x: bearX,
      y: bearY,
      text: bearText,
      mode: 'markers',
      name: 'Swing Short Div ▼',
      marker: { color: '#F43F5E', size: 10, symbol: 'triangle-down', line: { color: '#FFF1F2', width: 1.2 } },
      xaxis: 'x',
      yaxis: 'y',
      hovertemplate: '%{text}<extra></extra>'
    });
  }

  const initialShapes = safeBase.concat(buildSwingDivConnectorShapes(latestSd));
  const hoverMeta = (visibleSdByDate.size > 0)
    ? {
        byDate: visibleSdByDate,
        defaultItem: latestSd || null,
        baseShapes: safeBase,
        currentKey: (latestSd && latestSd.date) ? latestSd.date : ''
      }
    : null;

  return { traces, initialShapes, hoverMeta };
}

function getSwingDivMapByDate(isNdx = (currentAssetPair === 'NDX')) {
  const map = new Map();
  const sd = getActiveSwingDivPayload(null, isNdx);
  if (!sd) return map;
  if (Array.isArray(sd.historical)) {
    sd.historical.forEach(item => {
      if (item && item.date) map.set(item.date, item);
    });
  }
  if (sd.active && sd.session_date && !map.has(sd.session_date)) {
    map.set(sd.session_date, { ...sd.active, date: sd.session_date });
  }
  return map;
}

function setupSwingDivControls() {
  const btnRadar = document.getElementById('btn-swing-div-radar');
  const popover = document.getElementById('popover-swing-div');
  const btnCorrSd = document.getElementById('btn-corr-swing-div');

  if (btnRadar && popover) {
    btnRadar.addEventListener('click', (e) => {
      e.stopPropagation();
      const vpPop = document.getElementById('popover-vol-playbook');
      if (vpPop) vpPop.classList.add('hidden');
      document.getElementById('popover-trade-book')?.classList.add('hidden');
      popover.classList.toggle('hidden');
    });
    popover.addEventListener('click', (e) => e.stopPropagation());
    document.addEventListener('click', () => {
      if (!popover.classList.contains('hidden')) {
        popover.classList.add('hidden');
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !popover.classList.contains('hidden')) {
        popover.classList.add('hidden');
      }
    });
  }

  if (btnCorrSd) {
    const syncBtnStyle = () => {
      btnCorrSd.className = showCorrSwingDiv
        ? "px-2.5 py-1.5 rounded-md text-xs font-semibold bg-emerald-500/90 text-black shadow-sm transition whitespace-nowrap"
        : "px-2.5 py-1.5 rounded-md text-xs font-semibold text-slate-400 hover:text-white transition whitespace-nowrap";
    };
    syncBtnStyle();
    btnCorrSd.addEventListener('click', () => {
      showCorrSwingDiv = !showCorrSwingDiv;
      syncBtnStyle();
      renderCorrelationChart(currentCorrMode, currentCorrTf);
    });
  }
}

function updateSwingDivUI(data) {
  const isNdx = (currentAssetPair === 'NDX');
  const sd = getActiveSwingDivPayload(data, isNdx);
  const btn = document.getElementById('btn-swing-div-radar');
  const dot = document.getElementById('swing-div-pill-dot');
  const pillTxt = document.getElementById('swing-div-pill-text');
  const phaseEl = document.getElementById('pop-sd-phase');
  const activeBox = document.getElementById('pop-sd-active');
  const watchBullEl = document.getElementById('pop-sd-watch-bull');
  const watchBearEl = document.getElementById('pop-sd-watch-bear');
  const histCountEl = document.getElementById('pop-sd-hist-count');
  const histBody = document.getElementById('pop-sd-history-body');
  if (!sd || !btn || !pillTxt || !dot) return;

  const assetLbl = sd.asset_label || (isNdx ? 'NDX' : 'SPX');
  const volLbl = sd.vol_label || (isNdx ? 'VXN' : 'VIX');
  const act = sd.active;
  const phase = (act && act.phase) || sd.phase || 'INTRADAY_WATCH';
  const shortPhase = phase === 'CLOSE_CONFIRMED' ? 'CLOSE'
    : (phase === 'CLOSE_SETTLING' ? 'SETTLING'
    : (phase === 'CLOSE_WINDOW' ? 'CLOSE WIN' : 'WATCH'));

  if (act) {
    const isBull = (act.direction === 'BULLISH_LONG');
    const pulseCls = (phase === 'CLOSE_WINDOW' || phase === 'CLOSE_SETTLING') ? ' animate-pulse' : '';
    btn.className = isBull
      ? `flex items-center space-x-1.5 px-2.5 py-1 rounded-md text-[11px] font-mono font-bold bg-emerald-950/90 hover:bg-emerald-900 text-emerald-300 border border-emerald-500/80 shadow-sm transition cursor-pointer${pulseCls}`
      : `flex items-center space-x-1.5 px-2.5 py-1 rounded-md text-[11px] font-mono font-bold bg-rose-950/90 hover:bg-rose-900 text-rose-300 border border-rose-500/80 shadow-sm transition cursor-pointer${pulseCls}`;
    dot.className = isBull ? 'w-2 h-2 rounded-full bg-emerald-400' : 'w-2 h-2 rounded-full bg-rose-400';
    pillTxt.textContent = `${isBull ? '▲ LONG' : '▼ SHORT'} DIV · ${shortPhase}`;

    if (phaseEl) {
      phaseEl.textContent = `${act.strength} · ${shortPhase}`;
      phaseEl.className = isBull
        ? 'px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-emerald-950 text-emerald-300 border border-emerald-600'
        : 'px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-rose-950 text-rose-300 border border-rose-600';
    }

    if (activeBox) {
      const conf = act.confluence || {};
      const tags = [];
      if (typeof conf.overvix_resid === 'number') tags.push(`Overvix ${conf.overvix_resid >= 0 ? '+' : ''}${conf.overvix_resid.toFixed(2)} pts`);
      if (typeof conf.fair_vix_gap === 'number') tags.push(`Fair Gap ${conf.fair_vix_gap >= 0 ? '+' : ''}${conf.fair_vix_gap.toFixed(2)} pts`);
      if (typeof conf.ts_ratio === 'number') tags.push(`VIX/3M ${conf.ts_ratio.toFixed(3)}`);
      if (conf.calendar_tag && conf.calendar_tag !== 'NORMAL') tags.push(`${conf.calendar_tag} (${typeof conf.calendar_effect_pts === 'number' ? (conf.calendar_effect_pts >= 0 ? '+' : '') + conf.calendar_effect_pts.toFixed(2) : '--'})`);

      activeBox.className = isBull
        ? 'rounded-lg bg-emerald-950/30 border border-emerald-700/70 p-2.5 mb-2.5 text-[11px]'
        : 'rounded-lg bg-rose-950/30 border border-rose-700/70 p-2.5 mb-2.5 text-[11px]';
      activeBox.innerHTML = `
        <div class="flex items-center justify-between mb-1">
          <span class="font-bold ${isBull ? 'text-emerald-300' : 'text-rose-300'}">${act.headline}</span>
          <span class="font-mono text-[10px] text-slate-300">${act.sessions_ago}d vs ${act.anchor_date}</span>
        </div>
        <p class="text-slate-200 leading-snug mb-1.5">${act.description}</p>
        <div class="text-[10px] font-mono text-amber-300/90 mb-1">${act.invalidation_text}</div>
        ${tags.length ? `<div class="flex flex-wrap gap-1 mt-1">${tags.map(t => `<span class="px-1.5 py-0.5 rounded bg-slate-900/90 border border-slate-700 text-[9px] font-mono text-slate-300">${t}</span>`).join('')}</div>` : ''}
      `;
    }

    VoiceManager.checkSwingDivergenceAlert(sd, assetLbl);
  } else {
    btn.className = "flex items-center space-x-1.5 px-2.5 py-1 rounded-md text-[11px] font-mono font-semibold bg-slate-800/90 hover:bg-slate-700 text-slate-300 border border-slate-700 transition cursor-pointer";
    dot.className = "w-2 h-2 rounded-full bg-slate-500";
    pillTxt.textContent = "Swing Radar";

    if (phaseEl) {
      phaseEl.textContent = `QUIET (${shortPhase})`;
      phaseEl.className = "px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-slate-800 text-slate-400 border border-slate-700";
    }
    if (activeBox) {
      activeBox.className = "rounded-lg bg-slate-950/80 border border-slate-800 p-2.5 mb-2.5 text-[11px]";
      activeBox.innerHTML = `<p class="text-slate-400">No active close-only divergence on <strong class="text-slate-200">${assetLbl} / ${volLbl}</strong> (${currentSdConfig.min_days}–${currentSdConfig.max_days}D lookback, &ge;${currentSdConfig.min_vix_pts.toFixed(2)} pts). Nearest pivots monitored below.</p>`;
    }
  }

  const wl = sd.watch_levels || {};
  const bw = wl.bullish;
  const sw = wl.bearish;
  if (watchBullEl) {
    if (bw) {
      watchBullEl.innerHTML = `
        <div class="text-emerald-400 font-bold uppercase mb-0.5">▲ Long Watch (Fear)</div>
        <div class="text-slate-200">Anchor <span class="text-white">${bw.anchor_date}</span> (${bw.sessions_ago}d)</div>
        <div class="text-slate-300">${volLbl} &ge; <span class="text-emerald-300 font-bold">${bw.trigger_vol.toFixed(2)}</span> (${bw.vol_dist_pts >= 0 ? '+' : ''}${bw.vol_dist_pts.toFixed(2)} away)</div>
        <div class="text-slate-400">${assetLbl} hold &ge; ${bw.ref_spot.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} (${bw.spot_margin_pct >= 0 ? '+' : ''}${bw.spot_margin_pct.toFixed(2)}%)</div>
      `;
    } else {
      watchBullEl.innerHTML = `<div class="text-emerald-400 font-bold uppercase mb-0.5">▲ Long Watch</div><div class="text-slate-500">No prior VIX swing high in window.</div>`;
    }
  }
  if (watchBearEl) {
    if (sw) {
      watchBearEl.innerHTML = `
        <div class="text-rose-400 font-bold uppercase mb-0.5">▼ Short Watch (Complacency)</div>
        <div class="text-slate-200">Anchor <span class="text-white">${sw.anchor_date}</span> (${sw.sessions_ago}d)</div>
        <div class="text-slate-300">${volLbl} &le; <span class="text-rose-300 font-bold">${sw.trigger_vol.toFixed(2)}</span> (${sw.vol_dist_pts >= 0 ? '+' : ''}${sw.vol_dist_pts.toFixed(2)} away)</div>
        <div class="text-slate-400">${assetLbl} stall &le; ${sw.ref_spot.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} (${sw.spot_margin_pct >= 0 ? '+' : ''}${sw.spot_margin_pct.toFixed(2)}%)</div>
      `;
    } else {
      watchBearEl.innerHTML = `<div class="text-rose-400 font-bold uppercase mb-0.5">▼ Short Watch</div><div class="text-slate-500">No prior VIX swing low in window.</div>`;
    }
  }

  const histList = Array.isArray(sd.historical) ? sd.historical : [];
  if (histCountEl) histCountEl.textContent = `${histList.length} total`;
  if (histBody) {
    if (histList.length === 0) {
      histBody.innerHTML = '<tr><td colspan="5" class="py-2 px-2 text-center text-slate-500">No close-confirmed historical divergences found.</td></tr>';
    } else {
      const recent = histList.slice(-10).reverse();
      histBody.innerHTML = recent.map(item => {
        const isB = item.direction === 'BULLISH_LONG';
        const badge = isB ? '<span class="text-emerald-400 font-bold">▲ LONG</span>' : '<span class="text-rose-400 font-bold">▼ SHORT</span>';
        const f5 = (typeof item.fwd_5d_pct === 'number') ? `${item.fwd_5d_pct >= 0 ? '+' : ''}${item.fwd_5d_pct.toFixed(1)}%` : '--';
        const f10 = (typeof item.fwd_10d_pct === 'number') ? `${item.fwd_10d_pct >= 0 ? '+' : ''}${item.fwd_10d_pct.toFixed(1)}%` : '--';
        return `
          <tr class="hover:bg-slate-800/60 cursor-pointer transition sd-hist-row" data-sd-date="${item.date}">
            <td class="py-1 px-1.5 text-cyan-300 underline decoration-slate-700">${item.date}</td>
            <td class="py-1 px-1.5">${badge}</td>
            <td class="py-1 px-1.5 text-slate-400">${item.anchor_date.slice(5)}</td>
            <td class="py-1 px-1.5 text-right">${item.vol_excess_pts >= 0 ? '+' : ''}${item.vol_excess_pts.toFixed(2)} / ${item.spot_margin_pct >= 0 ? '+' : ''}${item.spot_margin_pct.toFixed(2)}%</td>
            <td class="py-1 px-1.5 text-right text-slate-300">${f5} / ${f10}</td>
          </tr>
        `;
      }).join('');
      histBody.querySelectorAll('.sd-hist-row').forEach(tr => {
        tr.addEventListener('click', () => {
          const d = tr.getAttribute('data-sd-date');
          const popEl = document.getElementById('popover-swing-div');
          if (popEl) popEl.classList.add('hidden');
          if (d && typeof loadHistoricalSession === 'function') {
            loadHistoricalSession(d);
          }
        });
      });
    }
  }
}

let lastVolPlaybookData = null;
let lastVolPlaybookPayload = null;
const vpExpandedQuietIds = new Set();

function getSpreadCalcContext(source = 'Term Structure') {
  const hudSpot = parseFloat(document.getElementById('optts-hud-spot')?.textContent);
  const liveSpot = (optTsData && optTsData.snapshot && typeof optTsData.snapshot.spot === 'number')
    ? optTsData.snapshot.spot
    : (Number.isFinite(hudSpot) ? hudSpot : 7200);
  const slopeVal = parseFloat(document.getElementById('param-slope')?.textContent);
  const activePayload = (currentViewMode === 'historical' && cachedHistoricalData)
    ? cachedHistoricalData
    : (lastLiveUpdatePayload || cachedBootstrap);
  const riskReversal = activePayload && activePayload.risk_reversal ? activePayload.risk_reversal : null;
  return {
    optTsData,
    selectedSlots: optTsSelectedSlots,
    liveSpot,
    spotVolBeta: Number.isFinite(slopeVal) ? slopeVal : undefined,
    riskReversal,
    source,
  };
}

function getActiveVolPlaybookPayload(data) {
  if (!data || currentAssetPair === 'NDX') return null;
  if (!data.is_historical && isGthEnabled && data.session_status === 'GTH_ACTIVE' && data.gth && data.gth.vol_playbook) {
    return data.gth.vol_playbook;
  }
  return data.vol_playbook || null;
}

function setupVolPlaybookControls() {
  const btn = document.getElementById('btn-vol-playbook');
  const pop = document.getElementById('popover-vol-playbook');
  if (!btn || !pop) return;

  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const sdPop = document.getElementById('popover-swing-div');
    if (sdPop) sdPop.classList.add('hidden');
    document.getElementById('popover-trade-book')?.classList.add('hidden');
    pop.classList.toggle('hidden');
    if (!pop.classList.contains('hidden') && typeof loadTacticalSignal === 'function') {
      loadTacticalSignal();
    }
  });
  pop.addEventListener('click', (e) => {
    e.stopPropagation();
    const rotBtn = e.target.closest('.vp-inspect-rot-btn');
    if (rotBtn) {
      pop.classList.add('hidden');
      const domMetric = lastVolPlaybookPayload?.rotation?.dominant_metric || null;
      if (window.OvervixEqRibbon && typeof window.OvervixEqRibbon.inspectRotation === 'function') {
        window.OvervixEqRibbon.inspectRotation(domMetric);
      }
      return;
    }
    const chip = e.target.closest('.vp-calc-chip');
    if (chip) {
      const setupId = chip.getAttribute('data-vp-calc-setup');
      const sIdx = parseInt(chip.getAttribute('data-vp-struct-idx'), 10);
      const setups = (lastVolPlaybookPayload && Array.isArray(lastVolPlaybookPayload.setups)) ? lastVolPlaybookPayload.setups : [];
      const setup = setups.find((x) => x.id === setupId);
      const structText = (setup && Array.isArray(setup.structures) && !isNaN(sIdx)) ? setup.structures[sIdx] : '';
      if (setup && structText && window.OvervixSpreadCalc && typeof window.OvervixSpreadCalc.openPlaybookTrade === 'function') {
        pop.classList.add('hidden');
        window.OvervixSpreadCalc.openPlaybookTrade(setup, structText, getSpreadCalcContext('Vol Playbook'));
      }
      return;
    }
    const quietToggle = e.target.closest('[data-vp-quiet-toggle]');
    if (quietToggle) {
      const setupId = quietToggle.getAttribute('data-vp-quiet-toggle');
      if (setupId) {
        if (vpExpandedQuietIds.has(setupId)) vpExpandedQuietIds.delete(setupId);
        else vpExpandedQuietIds.add(setupId);
        if (lastVolPlaybookData) updateVolPlaybookUI(lastVolPlaybookData);
      }
    }
  });
  document.addEventListener('click', () => {
    if (!pop.classList.contains('hidden')) pop.classList.add('hidden');
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !pop.classList.contains('hidden')) pop.classList.add('hidden');
  });
}

function updateVolPlaybookUI(data) {
  const btn = document.getElementById('btn-vol-playbook');
  const dot = document.getElementById('vp-pill-dot');
  const pillTxt = document.getElementById('vp-pill-text');
  const pop = document.getElementById('popover-vol-playbook');
  const popBadge = document.getElementById('vp-pop-badge');
  const fwdBar = document.getElementById('vp-fwd-bar');
  const tensionsEl = document.getElementById('vp-tensions');
  const activeBox = document.getElementById('vp-cards-active');
  const quietList = document.getElementById('vp-quiet-list');
  const eqSamplesEl = document.getElementById('pop-rr25-eq-samples');
  const eqBodyEl = document.getElementById('pop-rr25-eq-slope-body');

  if (currentAssetPair === 'NDX') {
    if (btn) btn.classList.add('hidden');
    if (pop) pop.classList.add('hidden');
    return;
  }

  const vp = getActiveVolPlaybookPayload(data);
  if (!vp) return;
  lastVolPlaybookData = data;
  lastVolPlaybookPayload = vp;

  const escVpHtml = (val) => String(val == null ? '' : val)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const renderPlaybookStructureChips = (setup) => {
    const canCheck = window.OvervixSpreadCalc && typeof window.OvervixSpreadCalc.canOpenPlaybookTrade === 'function';
    const chips = (setup.structures || []).map((st, idx) => {
      const linkable = canCheck && window.OvervixSpreadCalc.canOpenPlaybookTrade(setup.id, st);
      if (linkable) {
        return `<button type="button" data-vp-calc-setup="${escVpHtml(setup.id)}" data-vp-struct-idx="${idx}" class="vp-calc-chip inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-cyan-950/70 hover:bg-cyan-900/90 border border-cyan-700/80 hover:border-cyan-400 text-[9px] font-mono text-cyan-200 hover:text-white transition cursor-pointer" title="Open in SPX Options Calculator"><span>${escVpHtml(st)}</span><span class="text-cyan-400">&#8599;</span></button>`;
      }
      return `<span class="inline-flex items-center px-1.5 py-0.5 rounded bg-slate-900/70 border border-slate-700/70 text-[9px] font-mono text-slate-400" title="Non-SPX / roll management item">${escVpHtml(st)}</span>`;
    });
    if (setup.id === 'EQUAL_DELTA_ROTATION' && !vp.is_historical) {
      chips.push(`<button type="button" class="vp-inspect-rot-btn inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-teal-950/80 hover:bg-teal-900/90 border border-teal-600/80 hover:border-teal-400 text-[9px] font-mono text-teal-200 hover:text-white transition cursor-pointer" title="Jump to Row 6 Equal-Delta Ribbon with 2h Ghost Overlay &amp; Intraday Rotation"><span>Visualize Rotation (2h Ghost)</span><span class="text-teal-400">&#8599;</span></button>`);
    }
    return chips.join('');
  };

  const eqTitleEl = document.getElementById('pop-rr25-eq-title');
  const eqHeadEl = document.getElementById('pop-rr25-eq-slope-head');
  const rot = vp.rotation || {};
  const isSurface3 = (rot.surface_mode === '9D_30D_90D');
  const hasD1Rot = Boolean(rot.has_d1);
  const sampleBadgeTxt = rot.available
    ? (isSurface3
      ? `${hasD1Rot ? ((rot.d1_dte ? rot.d1_dte + 'D' : '1D') + '/') : ''}${rot.d9_dte ? rot.d9_dte + 'D' : '--'}/${rot.d30_dte ? rot.d30_dte + 'D' : '30D'}/${rot.d90_dte ? rot.d90_dte + 'D' : '--'} · ${rot.sample_count || 0}m`
      : `${rot.near_dte ? rot.near_dte + 'D' : '--'}/${rot.far_dte ? rot.far_dte + 'D' : '--'} · ${rot.sample_count || 0}m`)
    : (vp.is_historical ? 'Historical' : 'Standby');
  if (eqTitleEl) {
    eqTitleEl.innerHTML = (hasD1Rot || !rot.available)
      ? 'Equal-Delta Surface (1D / 9D / 30D / 90D &middot; 25&Delta;)'
      : (isSurface3
        ? 'Equal-Delta Surface (9D / 30D / 90D &middot; 25&Delta;)'
        : 'Equal-Delta Term Slope (Near / Far &middot; 25&Delta;)');
  }
  const legs = rot.legs || {};
  const fIv = (v) => (typeof v === 'number' && !isNaN(v)) ? `${v.toFixed(1)}%` : '--';
  const fPts = (v) => (typeof v === 'number' && !isNaN(v)) ? `${v >= 0 ? '+' : ''}${v.toFixed(2)}` : '--';
  const fSgn = (v) => (typeof v === 'number' && !isNaN(v)) ? `${v >= 0 ? '+' : ''}${v.toFixed(2)}` : '--';

  let eqHeadHtml = hasD1Rot
    ? `
    <tr>
      <th class="py-1 px-1">Bucket</th>
      <th class="py-1 px-1 text-right text-lime-300/90">1D</th>
      <th class="py-1 px-1 text-right">9D</th>
      <th class="py-1 px-1 text-right">30D</th>
      <th class="py-1 px-1 text-right">90D</th>
      <th class="py-1 px-1 text-right">1-9</th>
      <th class="py-1 px-1 text-right">9-30</th>
      <th class="py-1 px-1 text-right">30-90</th>
    </tr>
  `
    : `
    <tr>
      <th class="py-1 px-1.5">Bucket</th>
      <th class="py-1 px-1.5 text-right">9D</th>
      <th class="py-1 px-1.5 text-right">30D</th>
      <th class="py-1 px-1.5 text-right">90D</th>
      <th class="py-1 px-1.5 text-right">9-30 (&Delta;)</th>
      <th class="py-1 px-1.5 text-right">30-90 (&Delta;)</th>
    </tr>
  `;
  let eqRowsHtml = `<tr><td colspan="${hasD1Rot ? 8 : 6}" class="py-1.5 px-1.5 text-center text-slate-500">${vp.is_historical ? 'Live 25Δ option Greeks not stored in replay.' : 'Waiting for live 1D / 9D / 30D / 90D 25Δ smile feed...'}</td></tr>`;

  if (rot.available && (legs.put || legs.atm || legs.call)) {
    if (isSurface3 && hasD1Rot) {
      const mkRow4 = (lbl, cls, obj) => {
        const o = obj || {};
        const d0Cls = (typeof o.delta_1_9 === 'number' && Math.abs(o.delta_1_9) >= 1.5) ? 'text-amber-300 font-bold' : 'text-slate-300';
        const d1Cls = (typeof o.delta_9_30 === 'number' && Math.abs(o.delta_9_30) >= 1.5) ? 'text-amber-300 font-bold' : 'text-slate-300';
        const d2Cls = (typeof o.delta_30_90 === 'number' && Math.abs(o.delta_30_90) >= 1.5) ? 'text-amber-300 font-bold' : 'text-slate-300';
        const tip = `title="1-9 Δ: ${fSgn(o.delta_1_9)} (2h ${fSgn(o.delta_2h_1_9)}) | 9-30 Δ: ${fSgn(o.delta_9_30)} (2h ${fSgn(o.delta_2h_9_30)}) | 30-90 Δ: ${fSgn(o.delta_30_90)}"`;
        return `
          <tr ${tip}>
            <td class="py-1 px-1 font-semibold ${cls} whitespace-nowrap">${lbl}</td>
            <td class="py-1 px-1 text-right text-lime-200">${fIv(o.d1)}</td>
            <td class="py-1 px-1 text-right text-slate-200">${fIv(o.d9)}</td>
            <td class="py-1 px-1 text-right text-slate-200">${fIv(o.d30)}</td>
            <td class="py-1 px-1 text-right text-slate-200">${fIv(o.d90)}</td>
            <td class="py-1 px-1 text-right ${d0Cls} whitespace-nowrap">${fSgn(o.slope_1_9)}</td>
            <td class="py-1 px-1 text-right ${d1Cls} whitespace-nowrap">${fSgn(o.slope_9_30)}</td>
            <td class="py-1 px-1 text-right ${d2Cls} whitespace-nowrap">${fSgn(o.slope_30_90)}</td>
          </tr>
        `;
      };
      const rrSum = rot.rr_summary || {};
      const fNorm = (v) => (typeof v === 'number' && !isNaN(v)) ? `${v.toFixed(2)}x` : '--';
      const rrRow4 = `
        <tr class="bg-slate-950/60" title="Normalized RR — 1D: ${fNorm(rrSum.norm_d1)} | 9D: ${fNorm(rrSum.norm_d9)} | 30D: ${fNorm(rrSum.norm_d30)} | 90D: ${fNorm(rrSum.norm_d90)}">
          <td class="py-1 px-1 font-semibold text-amber-300 whitespace-nowrap">25Δ RR</td>
          <td class="py-1 px-1 text-right text-lime-200">${fPts(rrSum.d1)}</td>
          <td class="py-1 px-1 text-right text-amber-200">${fPts(rrSum.d9)}</td>
          <td class="py-1 px-1 text-right text-amber-200">${fPts(rrSum.d30)}</td>
          <td class="py-1 px-1 text-right text-amber-200">${fPts(rrSum.d90)}</td>
          <td class="py-1 px-1 text-right text-slate-300 whitespace-nowrap">${fSgn(rrSum.slope_1_9)}</td>
          <td class="py-1 px-1 text-right text-slate-300 whitespace-nowrap">${fSgn(rrSum.slope_9_30)}</td>
          <td class="py-1 px-1 text-right text-slate-300 whitespace-nowrap">${fSgn(rrSum.slope_30_90)}</td>
        </tr>
      `;
      eqRowsHtml = [
        mkRow4('25Δ Put', 'text-rose-300', legs.put),
        mkRow4('ATM', 'text-emerald-300', legs.atm),
        mkRow4('25Δ Call', 'text-cyan-300', legs.call),
        rrRow4,
      ].join('');
    } else if (isSurface3) {
      const mkRow3 = (lbl, cls, obj) => {
        const o = obj || {};
        const d1Cls = (typeof o.delta_9_30 === 'number' && Math.abs(o.delta_9_30) >= 1.5) ? 'text-amber-300 font-bold' : 'text-slate-300';
        const d2Cls = (typeof o.delta_30_90 === 'number' && Math.abs(o.delta_30_90) >= 1.5) ? 'text-amber-300 font-bold' : 'text-slate-300';
        const tip = `title="9-30 2h Δ: ${fSgn(o.delta_2h_9_30)} (Rng ${typeof o.range_9_30 === 'number' ? o.range_9_30.toFixed(2) : '--'}) | 30-90 2h Δ: ${fSgn(o.delta_2h_30_90)} (Rng ${typeof o.range_30_90 === 'number' ? o.range_30_90.toFixed(2) : '--'})"`;
        return `
          <tr ${tip}>
            <td class="py-1 px-1.5 font-semibold ${cls} whitespace-nowrap">${lbl}</td>
            <td class="py-1 px-1.5 text-right text-slate-200">${fIv(o.d9)}</td>
            <td class="py-1 px-1.5 text-right text-slate-200">${fIv(o.d30)}</td>
            <td class="py-1 px-1.5 text-right text-slate-200">${fIv(o.d90)}</td>
            <td class="py-1 px-1.5 text-right ${d1Cls} whitespace-nowrap">${fSgn(o.slope_9_30)} <span class="text-slate-500 text-[9px]">(${fSgn(o.delta_9_30)})</span></td>
            <td class="py-1 px-1.5 text-right ${d2Cls} whitespace-nowrap">${fSgn(o.slope_30_90)} <span class="text-slate-500 text-[9px]">(${fSgn(o.delta_30_90)})</span></td>
          </tr>
        `;
      };
      const rrSum = rot.rr_summary || {};
      const fNorm = (v) => (typeof v === 'number' && !isNaN(v)) ? `${v.toFixed(2)}x` : '--';
      const rrRow = `
        <tr class="bg-slate-950/60" title="Normalized RR — 9D: ${fNorm(rrSum.norm_d9)} | 30D: ${fNorm(rrSum.norm_d30)} | 90D: ${fNorm(rrSum.norm_d90)}">
          <td class="py-1 px-1.5 font-semibold text-amber-300 whitespace-nowrap">25Δ RR</td>
          <td class="py-1 px-1.5 text-right text-amber-200">${fPts(rrSum.d9)}</td>
          <td class="py-1 px-1.5 text-right text-amber-200">${fPts(rrSum.d30)}</td>
          <td class="py-1 px-1.5 text-right text-amber-200">${fPts(rrSum.d90)}</td>
          <td class="py-1 px-1.5 text-right text-slate-300 whitespace-nowrap">${fSgn(rrSum.slope_9_30)}</td>
          <td class="py-1 px-1.5 text-right text-slate-300 whitespace-nowrap">${fSgn(rrSum.slope_30_90)}</td>
        </tr>
      `;
      eqRowsHtml = [
        mkRow3('25Δ Put', 'text-rose-300', legs.put),
        mkRow3('ATM', 'text-emerald-300', legs.atm),
        mkRow3('25Δ Call', 'text-cyan-300', legs.call),
        rrRow,
      ].join('');
    } else {
      eqHeadHtml = `
        <tr>
          <th class="py-1 px-1.5">Bucket</th>
          <th class="py-1 px-1.5 text-right">Near</th>
          <th class="py-1 px-1.5 text-right">Far</th>
          <th class="py-1 px-1.5 text-right">N-F / &Delta;</th>
        </tr>
      `;
      const mkRow = (lbl, cls, obj) => {
        const o = obj || {};
        const dCls = (typeof o.delta === 'number' && Math.abs(o.delta) >= 1.5) ? 'text-amber-300 font-bold' : 'text-slate-300';
        const rangeTitle = (typeof o.delta_2h === 'number' || typeof o.range === 'number')
          ? `title="2h Δ: ${fSgn(o.delta_2h)} | Range: ${typeof o.range === 'number' ? o.range.toFixed(2) : '--'}"`
          : '';
        return `
          <tr ${rangeTitle}>
            <td class="py-1 px-1.5 font-semibold ${cls}">${lbl}</td>
            <td class="py-1 px-1.5 text-right text-slate-200">${fIv(o.near)}</td>
            <td class="py-1 px-1.5 text-right text-slate-200">${fIv(o.far)}</td>
            <td class="py-1 px-1.5 text-right ${dCls}">${fSgn(o.nf)} <span class="text-slate-500">(${fSgn(o.delta)})</span></td>
          </tr>
        `;
      };
      eqRowsHtml = [
        mkRow('25Δ Put', 'text-rose-300', legs.put),
        mkRow('ATM', 'text-emerald-300', legs.atm),
        mkRow('25Δ Call', 'text-cyan-300', legs.call),
      ].join('');
    }
  }
  if (eqSamplesEl) eqSamplesEl.textContent = sampleBadgeTxt;
  if (eqHeadEl) eqHeadEl.innerHTML = eqHeadHtml;
  if (eqBodyEl) eqBodyEl.innerHTML = eqRowsHtml;

  // Pill & Header Badge styling
  const setups = Array.isArray(vp.setups) ? vp.setups : [];
  const top = vp.top_setup || setups[0] || null;
  if (btn && dot && pillTxt) {
    if (vp.active_count > 0 && top) {
      btn.className = "flex items-center space-x-1.5 px-2.5 py-1 rounded-md text-[11px] font-mono font-bold bg-emerald-950/90 hover:bg-emerald-900/80 text-emerald-200 border border-emerald-600/80 transition cursor-pointer shadow-sm";
      dot.className = "w-2 h-2 rounded-full bg-emerald-400 animate-pulse";
      pillTxt.textContent = vp.active_count > 1
        ? `Playbook: ${top.short_title} ${top.score} (+${vp.active_count - 1})`
        : `Playbook: ${top.short_title} ${top.score}`;
    } else if (vp.forming_count > 0 && top) {
      btn.className = "flex items-center space-x-1.5 px-2.5 py-1 rounded-md text-[11px] font-mono font-semibold bg-amber-950/80 hover:bg-amber-900/70 text-amber-200 border border-amber-700/80 transition cursor-pointer";
      dot.className = "w-2 h-2 rounded-full bg-amber-400";
      pillTxt.textContent = `Playbook: ${top.short_title} ${top.score}`;
    } else if (vp.vetoed_count > 0 && top) {
      btn.className = "flex items-center space-x-1.5 px-2.5 py-1 rounded-md text-[11px] font-mono font-semibold bg-rose-950/70 hover:bg-rose-900/70 text-rose-200 border border-rose-700/70 transition cursor-pointer";
      dot.className = "w-2 h-2 rounded-full bg-rose-400";
      pillTxt.textContent = `Playbook: ${top.short_title} (Veto)`;
    } else {
      btn.className = "flex items-center space-x-1.5 px-2.5 py-1 rounded-md text-[11px] font-mono font-semibold bg-slate-800/90 hover:bg-slate-700 text-slate-300 border border-slate-700 transition cursor-pointer";
      dot.className = "w-2 h-2 rounded-full bg-slate-500";
      pillTxt.textContent = "Playbook";
    }
  }
  if (popBadge) {
    if (vp.active_count > 0) {
      popBadge.textContent = `${vp.active_count} ACTIVE`;
      popBadge.className = "px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-emerald-950 text-emerald-300 border border-emerald-600";
    } else if (vp.forming_count > 0) {
      popBadge.textContent = `${vp.forming_count} FORMING`;
      popBadge.className = "px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-amber-950 text-amber-300 border border-amber-700";
    } else if (vp.vetoed_count > 0) {
      popBadge.textContent = `${vp.vetoed_count} VETOED`;
      popBadge.className = "px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-rose-950 text-rose-300 border border-rose-700";
    } else {
      popBadge.textContent = "QUIET";
      popBadge.className = "px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-slate-800 text-slate-400 border border-slate-700";
    }
  }

  // Forward Vol & Eq-Delta Summary Bar
  if (fwdBar) {
    const fwd = vp.forward_vol || {};
    const f930 = (typeof fwd.fwd_9_30 === 'number') ? fwd.fwd_9_30.toFixed(2) : (fwd.inverted_var_9_30 ? 'INV!' : '--.--');
    const f3090 = (typeof fwd.fwd_30_90 === 'number') ? fwd.fwd_30_90.toFixed(2) : (fwd.inverted_var_30_90 ? 'INV!' : '--.--');
    const disc = (typeof fwd.fwd_9_30_discount === 'number')
      ? `${fwd.fwd_9_30_discount >= 0 ? '+' : ''}${fwd.fwd_9_30_discount.toFixed(2)}`
      : '--.--';
    const discCls = (typeof fwd.fwd_9_30_discount === 'number' && fwd.fwd_9_30_discount >= 0.60) ? 'text-teal-300 font-bold' : 'text-slate-200 font-bold';
    const rotM = rot.metrics || {};
    const pNf = rotM.put_nf && typeof rotM.put_nf.current === 'number' ? `${rotM.put_nf.current >= 0 ? '+' : ''}${rotM.put_nf.current.toFixed(1)}` : null;
    const cNf = rotM.call_nf && typeof rotM.call_nf.current === 'number' ? `${rotM.call_nf.current >= 0 ? '+' : ''}${rotM.call_nf.current.toFixed(1)}` : null;
    const eqTxt = (rot.available && (pNf || cNf)) ? `${pNf || '--'} / ${cNf || '--'}` : (vp.is_historical ? 'Replay' : 'Standby');
    fwdBar.innerHTML = `
      <div class="rounded-lg bg-slate-950/80 border border-slate-800 px-2 py-1.5">
        <div class="text-[9px] text-slate-400 uppercase">Fwd 9&rarr;30D</div>
        <div class="text-teal-300 font-bold">${f930}</div>
      </div>
      <div class="rounded-lg bg-slate-950/80 border border-slate-800 px-2 py-1.5">
        <div class="text-[9px] text-slate-400 uppercase">Fwd 30&rarr;90D</div>
        <div class="text-cyan-300 font-bold">${f3090}</div>
      </div>
      <div class="rounded-lg bg-slate-950/80 border border-slate-800 px-2 py-1.5">
        <div class="text-[9px] text-slate-400 uppercase">30D - Fwd(9-30)</div>
        <div class="${discCls}">${disc}</div>
      </div>
      <div class="rounded-lg bg-slate-950/80 border border-slate-800 px-2 py-1.5">
        <div class="text-[9px] text-slate-400 uppercase">N-F 25P / 25C</div>
        <div class="text-slate-200 font-bold">${eqTxt}</div>
      </div>
    `;
  }

  // Tensions
  if (tensionsEl) {
    const tens = Array.isArray(vp.tensions) ? vp.tensions : [];
    if (tens.length > 0) {
      tensionsEl.classList.remove('hidden');
      tensionsEl.innerHTML = tens.map(t => `<div>&#9888;&#65039; ${t}</div>`).join('');
    } else {
      tensionsEl.classList.add('hidden');
      tensionsEl.innerHTML = '';
    }
  }

  // Expanded Active/Forming/Vetoed Cards + Compact Quiet Rows
  const expanded = setups.filter(s => s.status === 'ACTIVE' || s.status === 'FORMING' || s.status === 'VETOED');
  const compact = setups.filter(s => s.status === 'QUIET' || s.status === 'STANDBY');

  if (activeBox) {
    if (expanded.length === 0) {
      activeBox.innerHTML = `
        <div class="rounded-lg bg-slate-950/80 border border-slate-800 p-2.5 text-[11px] text-slate-400">
          No active or forming volatility edge triggered right now (${vp.session_date || '--'}). Monitoring all 6 regimes below.
        </div>
      `;
    } else {
      activeBox.innerHTML = expanded.map(s => {
        const isAct = (s.status === 'ACTIVE');
        const isVeto = (s.status === 'VETOED');
        const cardCls = isVeto
          ? 'rounded-lg bg-rose-950/25 border border-rose-700/70 p-2.5'
          : (isAct ? 'rounded-lg bg-emerald-950/25 border border-emerald-600/70 p-2.5' : 'rounded-lg bg-amber-950/20 border border-amber-700/60 p-2.5');
        const badgeCls = isVeto
          ? 'bg-rose-950 text-rose-300 border border-rose-700'
          : (isAct ? 'bg-emerald-950 text-emerald-300 border border-emerald-600' : 'bg-amber-950 text-amber-300 border border-amber-700');
        const barCls = isVeto ? 'bg-rose-500' : (isAct ? 'bg-emerald-400' : 'bg-amber-400');
        const condPills = (s.conditions || []).map(c => {
          if (!c.available) return `<span class="px-1.5 py-0.5 rounded bg-slate-900/70 border border-slate-800 text-[9px] font-mono text-slate-500">${c.label}: N/A</span>`;
          if (c.met) return `<span class="px-1.5 py-0.5 rounded bg-emerald-950/70 border border-emerald-700/70 text-[9px] font-mono text-emerald-300">&#10003; ${c.label} (${c.value})</span>`;
          return `<span class="px-1.5 py-0.5 rounded bg-slate-900/80 border border-slate-800 text-[9px] font-mono text-slate-400">&middot; ${c.label} (${c.value})</span>`;
        }).join('');
        const vetoHtml = (s.vetoes || []).filter(v => v.triggered).map(v =>
          `<div class="mt-1.5 px-2 py-1 rounded bg-rose-950/70 border border-rose-700/80 text-[10px] text-rose-200"><b>VETO (${v.label}):</b> ${v.reason}</div>`
        ).join('');
        const warnHtml = (s.warnings || []).map(w =>
          `<div class="mt-1 text-[10px] text-amber-300/90">&#9888; ${w}</div>`
        ).join('');
        const structHtml = renderPlaybookStructureChips(s);
        const idxTag = (s.confidence === 'INDEX_ONLY')
          ? `<span class="px-1 py-0.2 rounded bg-slate-800 text-slate-400 border border-slate-700 text-[9px] font-mono" title="Evaluated from index & term structure feeds (live smile/futures offline)">Idx</span>`
          : '';
        return `
          <div class="${cardCls}">
            <div class="flex items-center justify-between gap-2 mb-1">
              <div class="flex items-center gap-1.5 flex-wrap">
                <span class="font-bold text-white text-[11px]">${s.title}</span>
                <span class="px-1.5 py-0.2 rounded text-[9px] font-mono font-bold ${badgeCls}">${s.status}</span>
                ${idxTag}
              </div>
              <span class="font-mono text-[11px] font-bold text-white">${s.score}/100</span>
            </div>
            <div class="w-full h-1 bg-slate-800 rounded-full overflow-hidden mb-1.5">
              <div class="h-full ${barCls} transition-all" style="width:${s.score}%"></div>
            </div>
            <p class="text-[10px] text-slate-300 leading-snug mb-1.5">${s.summary}</p>
            <div class="flex flex-wrap gap-1 mb-1.5">${condPills}</div>
            ${vetoHtml}
            ${warnHtml}
            <div class="flex flex-wrap gap-1 mt-1.5 pt-1.5 border-t border-slate-800/70">${structHtml}</div>
          </div>
        `;
      }).join('');
    }
  }

  if (quietList) {
    if (compact.length === 0) {
      quietList.innerHTML = `<div class="px-2 py-1.5 text-slate-500">All 6 setups are currently active, forming, or vetoed above.</div>`;
    } else {
      quietList.innerHTML = compact.map(s => {
        const miss = (s.conditions || []).find(c => c.available && !c.met) || (s.conditions || [])[0];
        const missTxt = miss ? `${miss.label}: ${miss.value}` : s.summary;
        const stCls = s.status === 'STANDBY' ? 'text-slate-500' : 'text-slate-400';
        const isOpen = vpExpandedQuietIds.has(s.id);
        const structChips = isOpen
          ? `<div class="flex flex-wrap gap-1 px-2 pb-2 pt-1 bg-slate-950/70 border-t border-slate-800/60">${renderPlaybookStructureChips(s)}</div>`
          : '';
        return `
          <div>
            <div data-vp-quiet-toggle="${escVpHtml(s.id)}" class="flex items-center justify-between gap-2 px-2 py-1.5 hover:bg-slate-900/70 cursor-pointer transition" title="Click to expand trade structures">
              <div class="flex items-center gap-2 min-w-0">
                <span class="text-[9px] text-slate-500">${isOpen ? '&#9662;' : '&#9656;'}</span>
                <span class="font-semibold text-slate-200 truncate">${s.title}</span>
                <span class="text-[9px] ${stCls}">[${s.status}]</span>
              </div>
              <div class="flex items-center gap-2 flex-shrink-0">
                <span class="text-[9px] text-slate-400 max-w-[230px] truncate" title="${escVpHtml(missTxt)}">${missTxt}</span>
                <span class="font-bold text-slate-300 w-7 text-right">${s.score}</span>
              </div>
            </div>
            ${structChips}
          </div>
        `;
      }).join('');
    }
  }

  VoiceManager.checkVolPlaybookAlert(vp);
}

function updateUI(data) {
  // If this is a live tick from WebSocket, track it
  if (!data.is_historical) {
    lastLiveUpdatePayload = data;

    // Detect session rollover, RTH open transition, GTH session transition, or periodic historical bar update
    if (currentViewMode === 'live') {
      const incomingDate = data.session_date;
      const incomingRth = data.is_rth_active;
      const incomingHistVer = data.hist_version;
      const incomingGthDate = data.gth ? data.gth.session_date : null;
      const incomingGthStatus = data.session_status;

      const sessionRolled = cachedActiveSessionDate && incomingDate && (incomingDate !== cachedActiveSessionDate);
      const rthOpened = (cachedIsRthActive === false && incomingRth === true);
      const gthRolled = Boolean(incomingGthDate && cachedGthSessionDate && incomingGthDate !== cachedGthSessionDate);
      const gthOpened = Boolean(cachedGthStatus && cachedGthStatus !== 'GTH_ACTIVE' && incomingGthStatus === 'GTH_ACTIVE');
      const histUpdated = (cachedHistVersion !== undefined && incomingHistVer !== undefined && incomingHistVer > cachedHistVersion);

      // Auto-sync Row 4 SPX Options Term Structure whenever backend 5-min snapshot bumps opt_ts_version
      const incomingOptTsVer = data.opt_ts_version;
      if (typeof incomingOptTsVer === 'number') {
        if (cachedOptTsVersion !== null && incomingOptTsVer > cachedOptTsVersion) {
          cachedOptTsVersion = incomingOptTsVer;
          console.log(`[Auto-Sync] Updating SPX Options Term Structure (v${incomingOptTsVer})`);
          loadOptTermStructure(false);
        } else if (cachedOptTsVersion === null) {
          cachedOptTsVersion = incomingOptTsVer;
        }
      }

      const incomingTradesVer = data.trades_version;
      if (typeof incomingTradesVer === 'number') {
        if (cachedTradesVersion !== null && incomingTradesVer > cachedTradesVersion) {
          cachedTradesVersion = incomingTradesVer;
          if (window.OvervixTradeBook && typeof window.OvervixTradeBook.fetchTrades === 'function') {
            window.OvervixTradeBook.fetchTrades();
          }
        } else if (cachedTradesVersion === null) {
          cachedTradesVersion = incomingTradesVer;
        }
      }

      if (sessionRolled || rthOpened || gthRolled || gthOpened || histUpdated) {
        console.log(`[Auto-Sync] Triggering dashboard refresh: sessionRolled=${sessionRolled}, rthOpened=${rthOpened}, gthRolled=${gthRolled}, gthOpened=${gthOpened}, histUpdated=${histUpdated}`);
        cachedActiveSessionDate = incomingDate;
        cachedIsRthActive = incomingRth;
        if (incomingGthDate) cachedGthSessionDate = incomingGthDate;
        if (incomingGthStatus) cachedGthStatus = incomingGthStatus;
        if (incomingHistVer !== undefined) cachedHistVersion = incomingHistVer;
        bootstrapData();
        if (typeof loadTacticalSignal === 'function') loadTacticalSignal();
        return;
      }
      if (incomingDate) cachedActiveSessionDate = incomingDate;
      if (incomingRth !== undefined) cachedIsRthActive = incomingRth;
      if (incomingGthDate) cachedGthSessionDate = incomingGthDate;
      if (incomingGthStatus) cachedGthStatus = incomingGthStatus;
      if (incomingHistVer !== undefined) cachedHistVersion = incomingHistVer;

      applyAutoGthDefault(data);
      updateGthToggleUI(data);
    }

    // When viewing a historical session archive, maintain connection pill status but preserve historical data on charts
    if (currentViewMode === 'historical') {
      const connPill = document.getElementById('connection-pill');
      const connText = document.getElementById('connection-text');
      if (data.connection && data.connection.connected) {
        connPill.className = "flex items-center space-x-1.5 px-2 py-0.5 rounded-full text-xs font-medium bg-emerald-950/70 text-emerald-400 border border-emerald-800/60";
        connText.textContent = `IBKR [Port ${data.connection.port}]`;
      }
      return;
    }
  }

  const mkt = data.market;
  const ov = data.overvix;
  const ts = data.term_structure;
  const mod = data.model;
  const conf = data.confluence;
  const corr = data.correlation;
  const ndx = data.ndx;
  const techVol = data.tech_vol;
  const isNdx = (currentAssetPair === 'NDX');

  // 1. Connection Pill
  const connPill = document.getElementById('connection-pill');
  const connText = document.getElementById('connection-text');
  if (data.connection && data.connection.connected) {
    connPill.className = "flex items-center space-x-1.5 px-2 py-0.5 rounded-full text-xs font-medium bg-emerald-950/70 text-emerald-400 border border-emerald-800/60";
    connText.textContent = `IBKR [Port ${data.connection.port}]`;
  } else {
    connPill.className = "flex items-center space-x-1.5 px-2 py-0.5 rounded-full text-xs font-medium bg-red-950/70 text-red-400 border border-red-800/60";
    connText.textContent = "IBKR Disconnected";
  }

  // 2. Always-On Tech Vol Premium Strip & SPX Short-End Vol / Vol-of-Vol Pills
  if (techVol) {
    const stripSpread = document.getElementById('strip-tech-spread');
    const stripRatio = document.getElementById('strip-tech-ratio');
    if (stripSpread) {
      stripSpread.textContent = `${fmtPts(techVol.spread)} pts`;
      stripSpread.className = (techVol.spread >= 9.0) ? "text-red-400 font-bold animate-pulse" : (techVol.spread >= 6.5 ? "text-amber-400 font-bold" : "text-emerald-400 font-bold");
    }
    if (stripRatio) {
      stripRatio.textContent = `(${fmtNum(techVol.ratio, 3)}x)`;
    }
  }

  if (!isNdx) {
    const v1Data = data.vix1d || {};
    const v1ValEl = document.getElementById('strip-vix1d-val');
    const v1RatEl = document.getElementById('strip-vix1d-ratio');
    const v1BadgeEl = document.getElementById('strip-vix1d-badge');
    if (v1ValEl) {
      v1ValEl.textContent = (typeof v1Data.current === 'number' && v1Data.current > 0) ? fmtNum(v1Data.current, 2) : '--.--';
    }
    if (v1RatEl) {
      if (typeof v1Data.ratio_1d_9d === 'number') {
        v1RatEl.textContent = `(1D/9D ${fmtNum(v1Data.ratio_1d_9d, 3)}x)`;
      } else if (typeof v1Data.ratio_1d_30d === 'number') {
        v1RatEl.textContent = `(1D/30D ${fmtNum(v1Data.ratio_1d_30d, 3)}x)`;
      } else {
        v1RatEl.textContent = '(1D/9D -.---x)';
      }
    }
    if (v1BadgeEl) {
      const reg1 = v1Data.regime || '---';
      v1BadgeEl.textContent = reg1;
      if (reg1 === 'EVENT SPIKE') {
        v1BadgeEl.className = "text-[9px] px-1.5 py-0.5 rounded bg-red-950 text-red-300 border border-red-700/70 font-bold uppercase";
      } else if (reg1 === '1D KINK') {
        v1BadgeEl.className = "text-[9px] px-1.5 py-0.5 rounded bg-amber-950 text-amber-300 border border-amber-700/70 font-bold uppercase";
      } else if (reg1 === 'CALM / STEEP') {
        v1BadgeEl.className = "text-[9px] px-1.5 py-0.5 rounded bg-emerald-950 text-emerald-300 border border-emerald-800/70 font-bold uppercase";
      } else if (reg1 === 'NORMAL') {
        v1BadgeEl.className = "text-[9px] px-1.5 py-0.5 rounded bg-lime-950/70 text-lime-300 border border-lime-800/70 font-bold uppercase";
      } else {
        v1BadgeEl.className = "text-[9px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-400 font-bold uppercase";
      }
    }

    const v9Data = data.vix9d || {};
    const v9ValEl = document.getElementById('strip-vix9d-val');
    const v9RatEl = document.getElementById('strip-vix9d-ratio');
    const v9BadgeEl = document.getElementById('strip-vix9d-badge');
    if (v9ValEl) {
      v9ValEl.textContent = (typeof v9Data.current === 'number' && v9Data.current > 0) ? fmtNum(v9Data.current, 2) : '--.--';
    }
    if (v9RatEl) {
      v9RatEl.textContent = (typeof v9Data.ratio_9d_30d === 'number') ? `(${fmtNum(v9Data.ratio_9d_30d, 3)}x)` : '(-.---x)';
    }
    if (v9BadgeEl) {
      const reg9 = v9Data.regime || '---';
      v9BadgeEl.textContent = reg9;
      if (reg9 === 'FRONT KINK') {
        v9BadgeEl.className = "text-[9px] px-1.5 py-0.5 rounded bg-red-950 text-red-300 border border-red-700/70 font-bold uppercase";
      } else if (reg9 === 'ELEVATED') {
        v9BadgeEl.className = "text-[9px] px-1.5 py-0.5 rounded bg-amber-950 text-amber-300 border border-amber-700/70 font-bold uppercase";
      } else if (reg9 === 'CONTANGO') {
        v9BadgeEl.className = "text-[9px] px-1.5 py-0.5 rounded bg-emerald-950 text-emerald-300 border border-emerald-800/70 font-bold uppercase";
      } else {
        v9BadgeEl.className = "text-[9px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-400 font-bold uppercase";
      }
    }

    const vpData = getActiveVolPlaybookPayload(data);
    const fwdData = (data.term_structure && data.term_structure.forward_vol)
      || (vpData && vpData.forward_vol)
      || {};
    const vixSpot = (data.market && data.market.vix && typeof data.market.vix.current === 'number') ? data.market.vix.current : null;
    const v3mSpot = (data.market && data.market.vix3m && typeof data.market.vix3m.current === 'number') ? data.market.vix3m.current : null;
    const fwd930 = (typeof fwdData.fwd_9_30 === 'number') ? fwdData.fwd_9_30 : calcFwd9to30(v9Data.current, vixSpot);
    const fwd3090 = (typeof fwdData.fwd_30_90 === 'number') ? fwdData.fwd_30_90 : calcFwd30to90(vixSpot, v3mSpot);
    const fwdDisc = (typeof fwdData.fwd_9_30_discount === 'number')
      ? fwdData.fwd_9_30_discount
      : ((fwd930 !== null && vixSpot !== null) ? Number((vixSpot - fwd930).toFixed(2)) : null);
    const fwdInv930 = Boolean(fwdData.inverted_var_9_30);
    const fwdValEl = document.getElementById('strip-fwd-9-30');
    const fwd3090El = document.getElementById('strip-fwd-30-90');
    const fwdBadgeEl = document.getElementById('strip-fwd-badge');
    if (fwdValEl) {
      fwdValEl.textContent = fwdInv930 ? 'INV!' : (typeof fwd930 === 'number' ? fmtNum(fwd930, 2) : '--.--');
    }
    if (fwd3090El) {
      fwd3090El.textContent = (typeof fwd3090 === 'number') ? `(30→90: ${fmtNum(fwd3090, 2)})` : '(30→90: --.--)';
    }
    if (fwdBadgeEl) {
      if (fwdInv930) {
        fwdBadgeEl.textContent = 'VAR INV';
        fwdBadgeEl.className = "text-[9px] px-1.5 py-0.5 rounded bg-red-950 text-red-300 border border-red-700/70 font-bold uppercase";
      } else if (typeof fwdDisc === 'number' && fwdDisc >= 0.60) {
        fwdBadgeEl.textContent = `DISC +${fwdDisc.toFixed(2)}`;
        fwdBadgeEl.className = "text-[9px] px-1.5 py-0.5 rounded bg-teal-950 text-teal-300 border border-teal-700/70 font-bold uppercase";
      } else if (typeof fwdDisc === 'number' && fwdDisc <= -0.60) {
        fwdBadgeEl.textContent = `STEEP ${fwdDisc.toFixed(2)}`;
        fwdBadgeEl.className = "text-[9px] px-1.5 py-0.5 rounded bg-emerald-950 text-emerald-300 border border-emerald-800/70 font-bold uppercase";
      } else if (typeof fwdDisc === 'number') {
        fwdBadgeEl.textContent = `FLAT ${fwdDisc >= 0 ? '+' : ''}${fwdDisc.toFixed(2)}`;
        fwdBadgeEl.className = "text-[9px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 font-bold uppercase";
      } else {
        fwdBadgeEl.textContent = '---';
        fwdBadgeEl.className = "text-[9px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-400 font-bold uppercase";
      }
    }

    const vvData = data.vvix || {};
    const vvValEl = document.getElementById('strip-vvix-val');
    const vvRatEl = document.getElementById('strip-vvix-ratio');
    const vvBadgeEl = document.getElementById('strip-vvix-badge');
    if (vvValEl) {
      vvValEl.textContent = (typeof vvData.current === 'number' && vvData.current > 0) ? fmtNum(vvData.current, 2) : '---.--';
    }
    if (vvRatEl) {
      vvRatEl.textContent = (typeof vvData.vvix_vix_ratio === 'number') ? `(${fmtNum(vvData.vvix_vix_ratio, 2)}x)` : '(-.---x)';
    }
    if (vvBadgeEl) {
      const regVv = vvData.divergence === 'VOL_EXHAUSTION'
        ? 'EXHAUSTION'
        : (vvData.regime || '---');
      vvBadgeEl.textContent = regVv;
      if (vvData.regime === 'EXTREME') {
        vvBadgeEl.className = "text-[9px] px-1.5 py-0.5 rounded bg-red-950 text-red-300 border border-red-700/70 font-bold uppercase";
      } else if (vvData.divergence === 'VOL_EXHAUSTION') {
        vvBadgeEl.className = "text-[9px] px-1.5 py-0.5 rounded bg-cyan-950 text-cyan-300 border border-cyan-700/70 font-bold uppercase";
      } else if (vvData.regime === 'ELEVATED') {
        vvBadgeEl.className = "text-[9px] px-1.5 py-0.5 rounded bg-amber-950 text-amber-300 border border-amber-700/70 font-bold uppercase";
      } else if (vvData.regime === 'CALM') {
        vvBadgeEl.className = "text-[9px] px-1.5 py-0.5 rounded bg-sky-950 text-sky-300 border border-sky-700/70 font-bold uppercase";
      } else if (vvData.regime === 'NORMAL') {
        vvBadgeEl.className = "text-[9px] px-1.5 py-0.5 rounded bg-emerald-950 text-emerald-300 border border-emerald-800/70 font-bold uppercase";
      } else {
        vvBadgeEl.className = "text-[9px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-400 font-bold uppercase";
      }
    }
  }

  // 3. Confluence Banner & Audio Alerts
  const confBanner = document.getElementById('confluence-banner');
  const confBadge = document.getElementById('confluence-badge');
  const confDesc = document.getElementById('confluence-desc');

  if (isNdx && ndx) {
    const ndxOv = ndx.overvix || { is_overvixed: false, residual_pts: 0 };
    const isTechSpreadPanic = (techVol && (techVol.spread >= 9.0 || techVol.ratio >= 1.50));
    const isTechSpreadElevated = (techVol && (techVol.spread >= 6.5 || techVol.ratio >= 1.35));
    const isDualNdx = (ndxOv.is_overvixed && ts.is_inverted);

    if (isDualNdx) {
      confBanner.className = "flex items-center justify-between px-4 py-2.5 rounded-lg bg-red-950/90 border border-red-700 beacon-alert transition duration-300";
      confBadge.className = "px-2.5 py-1 rounded text-xs font-black uppercase tracking-wider bg-red-600 text-white animate-pulse";
      confBadge.textContent = "🚨 TECH CAPITULATION ALERT";
      confDesc.textContent = `Over-VXN Triggered (${fmtPts(ndxOv.residual_pts)} pts) + Inverted Term Structure (${fmtNum(ts.ratio, 4)}) — Extreme Tech Panic / Favorable Reversal`;
    } else if (ndxOv.is_overvixed) {
      confBanner.className = "flex items-center justify-between px-4 py-2.5 rounded-lg bg-purple-950/80 border border-purple-700 transition duration-300";
      confBadge.className = "px-2.5 py-1 rounded text-xs font-bold uppercase tracking-wider bg-purple-600 text-white";
      confBadge.textContent = "⚠️ OVER-VXN TRIGGER";
      confDesc.textContent = `Tech Spot-Vol Shock: VXN is ${fmtPts(ndxOv.residual_pts)} pts above NDX regression trendline.`;
    } else if (isTechSpreadPanic) {
      confBanner.className = "flex items-center justify-between px-4 py-2.5 rounded-lg bg-red-950/80 border border-red-700 beacon-alert transition duration-300";
      confBadge.className = "px-2.5 py-1 rounded text-xs font-bold uppercase tracking-wider bg-red-600 text-white animate-pulse";
      confBadge.textContent = "🚨 TECH PANIC SPREAD";
      confDesc.textContent = `Acute Tech Vol Shock: VXN - VIX spread is ${fmtPts(techVol.spread)} pts (${fmtNum(techVol.ratio, 3)}x ≥ 95th percentile panic threshold).`;
    } else if (isTechSpreadElevated) {
      confBanner.className = "flex items-center justify-between px-4 py-2.5 rounded-lg bg-amber-950/80 border border-amber-700 transition duration-300";
      confBadge.className = "px-2.5 py-1 rounded text-xs font-bold uppercase tracking-wider bg-amber-600 text-black";
      confBadge.textContent = "⚠️ ELEVATED TECH VOL";
      confDesc.textContent = `Elevated Tech Vol Premium: VXN - VIX spread is ${fmtPts(techVol.spread)} pts (${fmtNum(techVol.ratio, 3)}x vs ~1.28x equilibrium).`;
    } else if (ts.is_inverted) {
      confBanner.className = "flex items-center justify-between px-4 py-2.5 rounded-lg bg-amber-950/80 border border-amber-700 transition duration-300";
      confBadge.className = "px-2.5 py-1 rounded text-xs font-bold uppercase tracking-wider bg-amber-600 text-black";
      confBadge.textContent = "⚠️ BACKWARDATION";
      confDesc.textContent = `Macro Vol Term Structure Inverted: VIX / VIX3M (${fmtNum(ts.ratio, 4)}) ≥ 1.00.`;
    } else {
      confBanner.className = "flex items-center justify-between px-4 py-2.5 rounded-lg bg-slate-900 border border-slate-800 transition duration-300";
      confBadge.className = "px-2.5 py-1 rounded text-xs font-bold uppercase tracking-wider bg-purple-950 text-purple-300 border border-purple-800";
      confBadge.textContent = "🟢 NORMAL TECH REGIME";
      confDesc.textContent = `Normal tech spot-vol pricing (${fmtPts(ndxOv.residual_pts)} pts). Tech vol spread: ${fmtPts(techVol ? techVol.spread : 0)} pts (${fmtNum(techVol ? techVol.ratio : 1.0, 3)}x).`;
    }

    lastOvervixSignal = ndxOv.is_overvixed;
    lastInversionSignal = ts.is_inverted;

  } else {
    // SPX Mode Confluence & Audio
    const gth = data.gth;
    const useGthBanner = (!data.is_historical && isGthEnabled && gth && (data.session_status === 'GTH_ACTIVE' || data.session_status === 'OVERNIGHT_ES_ONLY'));

    if (useGthBanner && data.session_status === 'GTH_ACTIVE') {
      const gOv = gth.overvix || {};
      const gConf = gth.confluence || {};
      if (gOv.is_overvixed) {
        confBanner.className = "flex items-center justify-between px-4 py-2.5 rounded-lg bg-amber-950/80 border border-amber-600 beacon-alert transition duration-300";
        confBadge.className = "px-2.5 py-1 rounded text-xs font-bold uppercase tracking-wider bg-amber-500 text-black";
        confBadge.textContent = "⚠️ GTH OVERVIX TRIGGER";
        confDesc.textContent = gConf.description || `GTH Spot-Vol Shock: VIX is ${fmtPts(gOv.residual_pts)} pts above expected trendline.`;
      } else {
        confBanner.className = "flex items-center justify-between px-4 py-2.5 rounded-lg bg-indigo-950/40 border border-indigo-700/70 transition duration-300";
        confBadge.className = "px-2.5 py-1 rounded text-xs font-bold uppercase tracking-wider bg-indigo-600 text-white";
        confBadge.textContent = "🌐 GTH LIVE (ES+VIX)";
        confDesc.textContent = gConf.description || "Extended-hours Spot-Vol monitoring live via basis-adjusted ES futures & Spot VIX.";
      }
      lastOvervixSignal = Boolean(gOv.is_overvixed);
      lastInversionSignal = false;
    } else if (useGthBanner && data.session_status === 'OVERNIGHT_ES_ONLY') {
      const gConf = gth.confluence || {};
      confBanner.className = "flex items-center justify-between px-4 py-2.5 rounded-lg bg-slate-900 border border-amber-800/60 transition duration-300";
      confBadge.className = "px-2.5 py-1 rounded text-xs font-bold uppercase tracking-wider bg-amber-950 text-amber-300 border border-amber-700/70";
      confBadge.textContent = `🌙 OVERNIGHT ES LIVE | VIX @ ${gth.vix_opens_at || '03:15 ET'}`;
      confDesc.textContent = gConf.description || `Synthetic SPX live via ${gth.es_symbol || 'ES'}. Overvix residual calculations paused while Spot VIX is closed.`;
      lastOvervixSignal = false;
      lastInversionSignal = false;
    } else if (conf.is_dual_alert) {
      confBanner.className = "flex items-center justify-between px-4 py-2.5 rounded-lg bg-red-950/90 border border-red-700 beacon-alert transition duration-300";
      confBadge.className = "px-2.5 py-1 rounded text-xs font-black uppercase tracking-wider bg-red-600 text-white animate-pulse";
      confBadge.textContent = "🚨 CAPITULATION ALERT";
      confDesc.textContent = `Overvix Triggered (${fmtPts(ov.residual_pts)} pts) + Inverted Term Structure (${fmtNum(ts.ratio, 4)}) — Favorable Swing Long / Mean Reversion`;
    } else if (conf.is_overvix_alert) {
      confBanner.className = "flex items-center justify-between px-4 py-2.5 rounded-lg bg-amber-950/80 border border-amber-700 transition duration-300";
      confBadge.className = "px-2.5 py-1 rounded text-xs font-bold uppercase tracking-wider bg-amber-600 text-black";
      confBadge.textContent = "⚠️ OVERVIX TRIGGER";
      confDesc.textContent = `Spot-Vol Overreaction: VIX is ${fmtPts(ov.residual_pts)} pts above regression trendline.`;
    } else if (conf.is_inversion_alert) {
      confBanner.className = "flex items-center justify-between px-4 py-2.5 rounded-lg bg-amber-950/80 border border-amber-700 transition duration-300";
      confBadge.className = "px-2.5 py-1 rounded text-xs font-bold uppercase tracking-wider bg-amber-600 text-black";
      confBadge.textContent = "⚠️ BACKWARDATION";
      confDesc.textContent = `Term Structure Inversion: VIX / VIX3M Ratio (${fmtNum(ts.ratio, 4)}) >= 1.00. Front-month acute hedging.`;
    } else if (ts.is_flattening) {
      confBanner.className = "flex items-center justify-between px-4 py-2.5 rounded-lg bg-slate-900 border border-slate-800 transition duration-300";
      confBadge.className = "px-2.5 py-1 rounded text-xs font-bold uppercase tracking-wider bg-amber-950 text-amber-300 border border-amber-800";
      confBadge.textContent = "⚠️ CURVE FLATTENING";
      confDesc.textContent = `Volatility term structure flattening towards 1.00 (${fmtNum(ts.ratio, 4)}).`;
    } else {
      confBanner.className = "flex items-center justify-between px-4 py-2.5 rounded-lg bg-slate-900 border border-slate-800 transition duration-300";
      confBadge.className = "px-2.5 py-1 rounded text-xs font-bold uppercase tracking-wider bg-emerald-950 text-emerald-400 border border-emerald-800";
      confBadge.textContent = "🟢 NORMAL REGIME";
      confDesc.textContent = `Volatility term structure in contango (${fmtNum(ts.ratio, 4)}). Normal spot-vol pricing (${fmtPts(ov.residual_pts)} pts).`;
    }

    if (!useGthBanner) {
      lastOvervixSignal = ov.is_overvixed;
      lastInversionSignal = ts.is_inverted;
    }
  }

  // Update global Trade Book pill live SPX spot
  const useGthBook = (!data.is_historical && isGthEnabled && data.gth && (data.session_status === 'GTH_ACTIVE' || data.session_status === 'OVERNIGHT_ES_ONLY'));
  const liveSpxBook = useGthBook ? data.gth?.synthetic_spx : mkt?.spx?.current;
  if (window.OvervixTradeBook && typeof liveSpxBook === 'number' && liveSpxBook > 0) {
    window.OvervixTradeBook.setLiveSpot(liveSpxBook);
  }

  // 4. KPI Cards
  const cardOvervix = document.getElementById('card-overvix-residual');
  const overvixStatusBadge = document.getElementById('kpi-overvix-status');
  const residualEl = document.getElementById('kpi-residual-pts');
  const spxPctEl = document.getElementById('kpi-spx-pct');
  const vixPtEl = document.getElementById('kpi-vix-pt');
  const ratioBadge = document.getElementById('kpi-ratio-badge');

  if (isNdx && ndx) {
    const ndxMkt = ndx.market || { current: 0, pct_change: 0, vxn: { current: 0, pt_change: 0 } };
    const ndxOv = ndx.overvix || { expected_vol_pt: 0, residual_pts: 0, is_overvixed: false };
    const ndxMod = ndx.model || mod;

    document.getElementById('lbl-kpi-asset').textContent = "NASDAQ 100";
    document.getElementById('tag-kpi-asset').textContent = "Index";
    document.getElementById('kpi-spx-price').textContent = fmtNum(ndxMkt.current);
    spxPctEl.textContent = fmtPct(ndxMkt.pct_change);
    spxPctEl.className = `text-xs font-mono font-medium mt-0.5 ${ndxMkt.pct_change >= 0 ? 'text-emerald-400' : 'text-red-400'}`;
    const spxSubElNdx = document.getElementById('kpi-spx-sub');
    if (spxSubElNdx) spxSubElNdx.classList.add('hidden');

    document.getElementById('lbl-kpi-vol').textContent = "VXN (30D)";
    document.getElementById('tag-kpi-vol').textContent = "Spot";
    document.getElementById('kpi-vix-price').textContent = fmtNum(ndxMkt.vxn ? ndxMkt.vxn.current : 0);
    const vxnPt = ndxMkt.vxn ? ndxMkt.vxn.pt_change : 0;
    vixPtEl.textContent = `(${fmtPts(vxnPt)}pt)`;
    vixPtEl.className = `text-[11px] font-mono font-medium whitespace-nowrap ${vxnPt >= 0 ? 'text-red-400' : 'text-emerald-400'}`;
    const vixSubElNdx = document.getElementById('kpi-vix-sub');
    if (vixSubElNdx) vixSubElNdx.classList.add('hidden');

    document.getElementById('lbl-kpi-sec-vol').textContent = "Tech Spread (VXN-VIX)";
    document.getElementById('tag-kpi-sec-vol').textContent = "Spread";
    const spreadVal = techVol ? techVol.spread : 0;
    const spreadChg = techVol && techVol.change_pts !== undefined ? techVol.change_pts : 0;
    document.getElementById('kpi-vix3m-price').textContent = `${fmtPts(spreadVal)} pts`;
    const vix3mPtEl = document.getElementById('kpi-vix3m-pt');
    vix3mPtEl.textContent = `${fmtPts(spreadChg)} pts`;
    vix3mPtEl.className = `text-xs font-mono font-medium mt-0.5 ${spreadVal >= 9.0 ? 'text-red-400 font-bold' : (spreadVal >= 6.5 ? 'text-amber-400 font-bold' : 'text-emerald-400')}`;

    document.getElementById('lbl-kpi-ratio').textContent = "VXN / VIX";
    const techRatioVal = techVol ? techVol.ratio : 1.0;
    document.getElementById('kpi-ratio-val').textContent = fmtNum(techRatioVal, 4);
    const ratioSubNdxEl = document.getElementById('lbl-kpi-ratio-sub');
    if (ratioSubNdxEl) {
      ratioSubNdxEl.className = 'text-[10px] text-slate-400 mt-0.5 truncate';
      ratioSubNdxEl.removeAttribute('title');
      ratioSubNdxEl.textContent = "Equilibrium ~ 1.25x – 1.30x";
    }
    if (spreadVal >= 9.0 || techRatioVal >= 1.50) {
      ratioBadge.textContent = 'TECH PANIC';
      ratioBadge.title = 'Acute Tech Vol Shock';
      ratioBadge.className = 'text-[9px] px-1.5 py-0.5 rounded bg-red-900/80 text-red-200 uppercase font-semibold border border-red-700 animate-pulse whitespace-nowrap';
    } else if (spreadVal >= 6.5 || techRatioVal >= 1.35) {
      ratioBadge.textContent = 'ELEVATED';
      ratioBadge.title = 'Elevated Tech Vol Premium';
      ratioBadge.className = 'text-[9px] px-1.5 py-0.5 rounded bg-amber-900/80 text-amber-200 uppercase font-semibold border border-amber-700 whitespace-nowrap';
    } else {
      ratioBadge.textContent = 'NORMAL';
      ratioBadge.title = 'Normal VXN / VIX Tech Spread';
      ratioBadge.className = 'text-[9px] px-1.5 py-0.5 rounded bg-emerald-950 text-emerald-300 uppercase font-semibold border border-emerald-800 whitespace-nowrap';
    }

    const expLblNdx = document.getElementById('lbl-kpi-expected');
    if (expLblNdx) expLblNdx.textContent = "Exp Δ";
    const expVixNdx = document.getElementById('kpi-expected-vix');
    if (expVixNdx) expVixNdx.textContent = `${fmtPts(ndxOv.expected_vol_pt)} pts`;
    const expSubNdx = document.getElementById('lbl-kpi-exp-sub');
    if (expSubNdx) expSubNdx.textContent = "Tech Beta Model";

    document.getElementById('lbl-kpi-residual').textContent = "Over-VXN Residual";
    residualEl.textContent = `${fmtPts(ndxOv.residual_pts)} pts`;
    if (ndxOv.is_overvixed) {
      residualEl.className = 'text-lg xl:text-xl font-bold font-mono tracking-tight text-red-500 animate-pulse whitespace-nowrap';
      overvixStatusBadge.textContent = '🚨 OVER-VXN';
      overvixStatusBadge.className = 'text-[9px] px-1.5 py-0.5 rounded bg-red-950 text-red-300 border border-red-700 font-bold uppercase whitespace-nowrap';
      cardOvervix.className = 'relative group bg-red-950/30 border border-red-800 rounded-xl p-3 min-w-0 flex flex-col justify-between shadow-sm select-none';
    } else {
      residualEl.className = 'text-lg xl:text-xl font-bold font-mono tracking-tight text-purple-400 whitespace-nowrap';
      overvixStatusBadge.textContent = 'NORMAL';
      overvixStatusBadge.className = 'text-[9px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 font-semibold uppercase whitespace-nowrap';
      cardOvervix.className = 'relative group bg-slate-900/90 border border-slate-800 rounded-xl p-3 min-w-0 flex flex-col justify-between shadow-sm select-none';
    }

    const ndxThresh = (ndxMod && ndxMod.threshold_pts) || currentNdxThreshold;
    const dispThreshNdxEl = document.getElementById('disp-thresh-pts');
    if (dispThreshNdxEl) dispThreshNdxEl.textContent = ndxThresh.toFixed(1);

    // Model Parameters Strip (NDX)
    document.getElementById('param-window').textContent = ndxMod.window_days;
    document.getElementById('param-r2').textContent = fmtNum(ndxMod.r_squared, 4);
    document.getElementById('param-slope').textContent = fmtNum(ndxMod.slope, 4);
    document.getElementById('param-volslope').textContent = fmtNum(ndxMod.vol_slope, 4);
    document.getElementById('param-intercept').textContent = fmtNum(ndxMod.intercept, 4);

  } else {
    // SPX Mode
    const gth = data.gth;
    const useGthKpi = (!data.is_historical && isGthEnabled && gth && (data.session_status === 'GTH_ACTIVE' || data.session_status === 'OVERNIGHT_ES_ONLY'));
    const spxSubEl = document.getElementById('kpi-spx-sub');
    const vixSubEl = document.getElementById('kpi-vix-sub');
    const tagAssetEl = document.getElementById('tag-kpi-asset');
    const tagVolEl = document.getElementById('tag-kpi-vol');
    const tagSecVolEl = document.getElementById('tag-kpi-sec-vol');

    if (useGthKpi) {
      document.getElementById('lbl-kpi-asset').textContent = "SPX (ES Adj)";
      if (tagAssetEl) tagAssetEl.textContent = `${gth.es_symbol || 'ES'} Synth`;
      document.getElementById('kpi-spx-price').textContent = fmtNum(gth.synthetic_spx);
      spxPctEl.textContent = fmtPct(gth.spx_pct_change);
      spxPctEl.className = `text-xs font-mono font-medium mt-0.5 ${gth.spx_pct_change >= 0 ? 'text-emerald-400' : 'text-red-400'}`;
      if (spxSubEl && gth.es_price !== null && gth.basis !== null) {
        const bSign = gth.basis >= 0 ? '+' : '';
        spxSubEl.textContent = `${gth.es_symbol || 'ES'}: ${fmtNum(gth.es_price)} | Basis: ${bSign}${fmtNum(gth.basis)}`;
        spxSubEl.classList.remove('hidden');
      }

      document.getElementById('lbl-kpi-vol').textContent = "VIX (30D)";
      document.getElementById('kpi-vix-price').textContent = fmtNum(gth.vix);
      if (data.session_status === 'GTH_ACTIVE') {
        if (tagVolEl) tagVolEl.textContent = "GTH Live";
        vixPtEl.textContent = `(${fmtPts(gth.vix_pt_change)}pt)`;
        vixPtEl.className = `text-[11px] font-mono font-medium whitespace-nowrap ${gth.vix_pt_change >= 0 ? 'text-red-400' : 'text-emerald-400'}`;
        if (vixSubEl) {
          vixSubEl.textContent = "CBOE Extended Hours";
          vixSubEl.className = "text-[10px] font-mono text-indigo-300/80 mt-0.5 truncate";
          vixSubEl.classList.remove('hidden');
        }
      } else {
        if (tagVolEl) tagVolEl.textContent = "Closed";
        vixPtEl.textContent = "(Close)";
        vixPtEl.className = "text-[11px] font-mono font-medium whitespace-nowrap text-slate-400";
        if (vixSubEl) {
          vixSubEl.textContent = `CLOSED (Opens ${gth.vix_opens_at || '03:15 ET'})`;
          vixSubEl.className = "text-[10px] font-mono text-amber-300/90 mt-0.5 truncate";
          vixSubEl.classList.remove('hidden');
        }
      }

      document.getElementById('lbl-kpi-sec-vol').textContent = "VIX3M (90D)";
      if (tagSecVolEl) tagSecVolEl.textContent = "3M (RTH Close)";
    } else {
      document.getElementById('lbl-kpi-asset').textContent = "SPX 500";
      if (tagAssetEl) tagAssetEl.textContent = "Index";
      document.getElementById('kpi-spx-price').textContent = fmtNum(mkt.spx.current);
      spxPctEl.textContent = fmtPct(mkt.spx.pct_change);
      spxPctEl.className = `text-xs font-mono font-medium mt-0.5 ${mkt.spx.pct_change >= 0 ? 'text-emerald-400' : 'text-red-400'}`;
      if (spxSubEl) spxSubEl.classList.add('hidden');

      document.getElementById('lbl-kpi-vol').textContent = "VIX (30D)";
      if (tagVolEl) tagVolEl.textContent = "Spot";
      document.getElementById('kpi-vix-price').textContent = fmtNum(mkt.vix.current);
      vixPtEl.textContent = `(${fmtPts(mkt.vix.pt_change)}pt)`;
      vixPtEl.className = `text-[11px] font-mono font-medium whitespace-nowrap ${mkt.vix.pt_change >= 0 ? 'text-red-400' : 'text-emerald-400'}`;
      if (vixSubEl) vixSubEl.classList.add('hidden');

      document.getElementById('lbl-kpi-sec-vol').textContent = "VIX3M (90D)";
      if (tagSecVolEl) tagSecVolEl.textContent = "3M";
    }

    document.getElementById('kpi-vix3m-price').textContent = fmtNum(mkt.vix3m.current);
    const vix3mPtEl = document.getElementById('kpi-vix3m-pt');
    vix3mPtEl.textContent = `${fmtPts(mkt.vix3m.pt_change)} pts`;
    vix3mPtEl.className = 'text-xs font-mono font-medium text-slate-400 mt-0.5';

    document.getElementById('lbl-kpi-ratio').textContent = "VIX / VIX3M";
    document.getElementById('kpi-ratio-val').textContent = fmtNum(ts.ratio, 4);
    const ratioSubEl = document.getElementById('lbl-kpi-ratio-sub');
    if (ratioSubEl) {
      const v3mCurr = (mkt && mkt.vix3m && typeof mkt.vix3m.current === 'number') ? fmtNum(mkt.vix3m.current) : '--.--';
      const v3mPt = (mkt && mkt.vix3m && typeof mkt.vix3m.pt_change === 'number') ? mkt.vix3m.pt_change : null;
      const v3mPtTxt = v3mPt !== null ? fmtPts(v3mPt) : '--.--';
      const v3mPtCls = v3mPt !== null ? (v3mPt >= 0 ? 'text-red-400' : 'text-emerald-400') : 'text-slate-400';
      const rthTag = useGthKpi ? ' <span class="text-[9px] text-slate-500">RTH</span>' : '';
      ratioSubEl.className = 'text-[10px] font-mono text-slate-300 mt-0.5 truncate';
      ratioSubEl.title = 'Inversion threshold: VIX / VIX3M >= 1.00';
      ratioSubEl.innerHTML = `VIX3M: <strong class="text-amber-300">${v3mCurr}</strong> <span class="${v3mPtCls}">(${v3mPtTxt})</span>${rthTag}`;
    }
    if (ts.ratio >= 1.0) {
      ratioBadge.textContent = 'BACKW';
      ratioBadge.title = 'Backwardation: VIX ≥ VIX3M';
      ratioBadge.className = 'text-[9px] px-1.5 py-0.5 rounded bg-red-900/80 text-red-200 uppercase font-semibold border border-red-700 whitespace-nowrap';
    } else if (ts.ratio >= 0.90) {
      ratioBadge.textContent = 'FLAT';
      ratioBadge.title = 'Flattening: VIX / VIX3M ≥ 0.90';
      ratioBadge.className = 'text-[9px] px-1.5 py-0.5 rounded bg-amber-900/80 text-amber-200 uppercase font-semibold border border-amber-700 whitespace-nowrap';
    } else {
      ratioBadge.textContent = 'CONTANGO';
      ratioBadge.title = 'Normal Contango: VIX < 0.90 × VIX3M';
      ratioBadge.className = 'text-[9px] px-1.5 py-0.5 rounded bg-emerald-950 text-emerald-300 uppercase font-semibold border border-emerald-800 whitespace-nowrap';
    }

    const activeMod = (useGthKpi && gth.model) ? gth.model : mod;
    if (useGthKpi && data.session_status === 'OVERNIGHT_ES_ONLY') {
      const expLblGth = document.getElementById('lbl-kpi-expected');
      if (expLblGth) expLblGth.textContent = "Exp Δ";
      const expVixGth = document.getElementById('kpi-expected-vix');
      if (expVixGth) expVixGth.textContent = "--.-- pts";
      const expSubGth = document.getElementById('lbl-kpi-exp-sub');
      if (expSubGth) expSubGth.textContent = `VIX @ ${gth.vix_opens_at || '03:15 ET'}`;

      document.getElementById('lbl-kpi-residual').textContent = "Overvix Residual";
      residualEl.textContent = "PAUSED";
      residualEl.className = 'text-lg xl:text-xl font-bold font-mono tracking-tight text-amber-300 whitespace-nowrap';
      overvixStatusBadge.textContent = 'VIX CLOSED';
      overvixStatusBadge.className = 'text-[9px] px-1.5 py-0.5 rounded bg-amber-950/70 text-amber-300 border border-amber-800/60 font-semibold uppercase whitespace-nowrap';
      cardOvervix.className = 'relative group bg-slate-900/90 border border-slate-800 rounded-xl p-3 min-w-0 flex flex-col justify-between shadow-sm cursor-pointer select-none';
      updateOvervixArtifactUI(null, null);
    } else {
      const activeOv = (useGthKpi && gth.overvix && gth.overvix.residual_pts !== null) ? gth.overvix : ov;
      const activeVixChg = (useGthKpi && gth && typeof gth.vix_pt_change === 'number')
        ? gth.vix_pt_change
        : (mkt && mkt.vix ? mkt.vix.pt_change : null);
      const expLblSpx = document.getElementById('lbl-kpi-expected');
      if (expLblSpx) expLblSpx.textContent = "Exp Δ";
      const expVixSpx = document.getElementById('kpi-expected-vix');
      if (expVixSpx) expVixSpx.textContent = `${fmtPts(activeOv.expected_vix_pt)} pts`;
      const expSubSpx = document.getElementById('lbl-kpi-exp-sub');
      if (expSubSpx) expSubSpx.textContent = useGthKpi ? "GTH Spot-Vol Model" : "Spot-Vol Model";

      document.getElementById('lbl-kpi-residual').textContent = "Overvix Residual";
      residualEl.textContent = `${fmtPts(activeOv.residual_pts)} pts`;
      if (activeOv.is_overvixed) {
        residualEl.className = 'text-lg xl:text-xl font-bold font-mono tracking-tight text-red-500 animate-pulse whitespace-nowrap';
        overvixStatusBadge.textContent = '🚨 OVERVIXED';
        overvixStatusBadge.className = 'text-[9px] px-1.5 py-0.5 rounded bg-red-950 text-red-300 border border-red-700 font-bold uppercase whitespace-nowrap';
        cardOvervix.className = 'relative group bg-red-950/30 border border-red-800 rounded-xl p-3 min-w-0 flex flex-col justify-between shadow-sm cursor-pointer select-none';
      } else {
        residualEl.className = useGthKpi ? 'text-lg xl:text-xl font-bold font-mono tracking-tight text-indigo-300 whitespace-nowrap' : 'text-lg xl:text-xl font-bold font-mono tracking-tight text-cyan-400 whitespace-nowrap';
        overvixStatusBadge.textContent = useGthKpi ? 'GTH NORMAL' : 'NORMAL';
        overvixStatusBadge.className = 'text-[9px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 font-semibold uppercase whitespace-nowrap';
        cardOvervix.className = 'relative group bg-slate-900/90 border border-slate-800 rounded-xl p-3 min-w-0 flex flex-col justify-between shadow-sm cursor-pointer select-none';
      }
      updateOvervixArtifactUI(activeOv, activeVixChg);
    }

    const spxThresh = (activeMod && activeMod.threshold_pts) || currentSpxThreshold;
    const dispThreshSpxEl = document.getElementById('disp-thresh-pts');
    if (dispThreshSpxEl) dispThreshSpxEl.textContent = spxThresh.toFixed(1);

    // Model Parameters Strip (SPX)
    document.getElementById('param-window').textContent = activeMod.window_days;
    document.getElementById('param-r2').textContent = fmtNum(activeMod.r_squared, 4);
    document.getElementById('param-slope').textContent = fmtNum(activeMod.slope, 4);
    document.getElementById('param-volslope').textContent = fmtNum(activeMod.vol_slope, 4);
    document.getElementById('param-intercept').textContent = fmtNum(activeMod.intercept, 4);
  }

  // Card 5: COR1M (1-Month Implied Correlation; SPX only)
  if (!isNdx) {
    const cor1mData = data.cor1m;
    const cardCor1m = document.getElementById('card-cor1m');
    const cor1mValEl = document.getElementById('kpi-cor1m-val');
    const tagCor1m = document.getElementById('tag-cor1m-regime');
    const subCor1m = document.getElementById('lbl-cor1m-sub');

    if (cor1mValEl && tagCor1m) {
      if (cor1mData && cor1mData.current !== null && cor1mData.current !== undefined) {
        cor1mValEl.textContent = fmtNum(cor1mData.current, 2);
        tagCor1m.textContent = cor1mData.badge || cor1mData.regime || 'NORMAL';

        if (cor1mData.is_coiled || cor1mData.current < 8.0) {
          if (cardCor1m) cardCor1m.className = 'bg-purple-950/30 border border-purple-500 rounded-xl p-3 min-w-0 flex flex-col justify-between shadow-sm transition animate-pulse';
          tagCor1m.className = 'text-[9px] px-1.5 py-0.5 rounded bg-purple-900 text-purple-200 border border-purple-400 font-bold uppercase animate-pulse shrink-0 whitespace-nowrap';
          cor1mValEl.className = 'text-lg xl:text-xl font-bold font-mono tracking-tight text-purple-300 whitespace-nowrap';
          if (subCor1m) subCor1m.textContent = 'Coiled Dispersion (< 8.0)';
        } else if (cor1mData.current < 15.0) {
          if (cardCor1m) cardCor1m.className = 'bg-slate-900/90 border border-slate-800 rounded-xl p-3 min-w-0 flex flex-col justify-between shadow-sm transition';
          tagCor1m.className = 'text-[9px] px-1.5 py-0.5 rounded bg-purple-950/70 text-purple-300 border border-purple-800/60 font-semibold uppercase shrink-0 whitespace-nowrap';
          cor1mValEl.className = 'text-lg xl:text-xl font-bold font-mono tracking-tight text-purple-300 whitespace-nowrap';
          if (subCor1m) subCor1m.textContent = 'Low Correlation (< 15.0)';
        } else if (cor1mData.current > 45.0) {
          if (cardCor1m) cardCor1m.className = 'bg-slate-900/90 border border-slate-800 rounded-xl p-3 min-w-0 flex flex-col justify-between shadow-sm transition';
          tagCor1m.className = 'text-[9px] px-1.5 py-0.5 rounded bg-blue-950/70 text-blue-300 border border-blue-800/60 font-semibold uppercase shrink-0 whitespace-nowrap';
          cor1mValEl.className = 'text-lg xl:text-xl font-bold font-mono tracking-tight text-blue-300 whitespace-nowrap';
          if (subCor1m) subCor1m.textContent = 'Macro Sync (> 45.0)';
        } else {
          if (cardCor1m) cardCor1m.className = 'bg-slate-900/90 border border-slate-800 rounded-xl p-3 min-w-0 flex flex-col justify-between shadow-sm transition';
          tagCor1m.className = 'text-[9px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 uppercase font-semibold shrink-0 whitespace-nowrap';
          cor1mValEl.className = 'text-lg xl:text-xl font-bold font-mono tracking-tight text-purple-300 whitespace-nowrap';
          if (subCor1m) subCor1m.textContent = 'Dispersion @ < 8.0';
        }
      } else {
        cor1mValEl.textContent = '--.--';
        tagCor1m.textContent = '---';
        tagCor1m.className = 'text-[9px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-400 uppercase font-semibold shrink-0 whitespace-nowrap';
        if (cardCor1m) cardCor1m.className = 'bg-slate-900/90 border border-slate-800 rounded-xl p-3 min-w-0 flex flex-col justify-between shadow-sm transition';
        if (subCor1m) subCor1m.textContent = 'Dispersion @ < 8.0';
      }
    }
  }

  // Update VIX Futures Term Structure Badges & Popover
  if (data.vix_futures) {
    const spotVixVal = (typeof data.vix_futures.spot_vix === 'number' && data.vix_futures.spot_vix > 0)
      ? data.vix_futures.spot_vix
      : ((data.session_status === 'GTH_ACTIVE' && data.gth && typeof data.gth.vix === 'number' && data.gth.vix > 0)
        ? data.gth.vix
        : (mkt && mkt.vix ? mkt.vix.current : null));
    updateVixFuturesUI(data.vix_futures, spotVixVal);
  }

  // Update Card 2 Fair VIX sub-line & Fair VIX Popover
  updateFairVixUI(data);

  // Toggle Skew Cards visibility cleanly (NDX skew measures intentionally disabled)
  updateSkewCardVisibilityForAsset(isNdx);

  // Card 7: SPX Constant-30D 25Δ Volatility Smile (Put / ATM / Call across Near & Far bracketing tenors)
  if (!isNdx) {
    const rrData = data.risk_reversal;
    const cardRr = document.getElementById('card-rr25');
    const lblRr = document.getElementById('lbl-kpi-rr');
    const rrValEl = document.getElementById('kpi-rr-val');
    const tagRr = document.getElementById('tag-rr-regime');
    const matRr = document.getElementById('lbl-rr-mat');
    const subRr = document.getElementById('lbl-rr-sub');

    if (lblRr) lblRr.textContent = "30D 25Δ Skew";

    if (matRr) {
      const d1Norm = (rrData && rrData.tenors && rrData.tenors.d1 && typeof rrData.tenors.d1.norm_rr === 'number')
        ? ` · 1D: ${fmtNum(rrData.tenors.d1.norm_rr, 2)}`
        : '';
      if (rrData && rrData.is_constant_maturity && rrData.tenors && rrData.tenors.near && rrData.tenors.far) {
        matRr.textContent = `30D (${rrData.tenors.near.dte}d/${rrData.tenors.far.dte}d)${d1Norm}`;
      } else if (rrData && rrData.expiration) {
        matRr.textContent = `${fmtMaturity(rrData.expiration, rrData.dte)}${d1Norm}`;
      } else if (rrData && rrData.dte) {
        matRr.textContent = `~${rrData.dte}d${d1Norm}`;
      } else {
        matRr.textContent = `30D (--d/--d)${d1Norm}`;
      }
    }

    const normRr = (rrData && typeof rrData.norm_rr === 'number') ? rrData.norm_rr : null;
    const rawRr = (rrData && typeof rrData.raw_rr === 'number') ? rrData.raw_rr : (rrData ? rrData.current : null);
    const atmIv = (rrData && typeof rrData.atm_iv === 'number') ? rrData.atm_iv : null;
    const putWing = (rrData && typeof rrData.put_wing === 'number') ? rrData.put_wing : null;
    const callWing = (rrData && typeof rrData.call_wing === 'number') ? rrData.call_wing : null;
    const butterfly = (rrData && typeof rrData.butterfly === 'number') ? rrData.butterfly : null;
    const bfNorm = (rrData && typeof rrData.butterfly_norm === 'number') ? rrData.butterfly_norm : null;
    const skewRatio = (rrData && typeof rrData.skew_ratio === 'number') ? rrData.skew_ratio : null;
    const normSlope = (rrData && typeof rrData.norm_slope === 'number') ? rrData.norm_slope : null;
    const putShare = (rrData && typeof rrData.put_share === 'number') ? rrData.put_share : 0.5;
    const driver = (rrData && rrData.driver) ? rrData.driver : 'BALANCED SMILE';
    const convexity = (rrData && rrData.convexity) ? rrData.convexity : 'NORMAL CURVATURE';
    const rrRegime = (rrData && rrData.regime) ? rrData.regime : 'NORMAL';

    if (rrValEl && tagRr) {
      if (normRr !== null || (rawRr !== null && rawRr !== undefined)) {
        if (normRr !== null && rawRr !== null && rawRr !== undefined) {
          rrValEl.innerHTML = `${fmtNum(normRr, 2)} <span class="text-[11px] font-normal text-slate-400">(${fmtPts(rawRr, 1)}pt)</span>`;
        } else {
          rrValEl.textContent = `${fmtPts(rawRr)} pts`;
        }
        tagRr.textContent = (rrData && rrData.badge) ? rrData.badge : rrRegime;

        if (subRr) {
          if (putWing !== null && callWing !== null && butterfly !== null) {
            const ps = putWing >= 0 ? '+' : '';
            const cs = callWing >= 0 ? '+' : '';
            const bs = butterfly >= 0 ? '+' : '';
            subRr.textContent = `P:${ps}${fmtNum(putWing, 1)} · C:${cs}${fmtNum(callWing, 1)} · BF:${bs}${fmtNum(butterfly, 1)}`;
          } else {
            subRr.textContent = 'ATM-Normalized 30D Smile';
          }
        }
        if (cardRr) cardRr.removeAttribute('title');
        lastRr25Payload = rrData;
        lastRr25RefCloses = data.reference_closes || null;
        renderRr25Popover(rrData, data.reference_closes);

        // Card 7 regime styling strictly based on ATM-normalized Constant-30D regime
        if (rrRegime === 'EXTREME') {
          if (cardRr) cardRr.className = 'relative group bg-red-950/30 border border-red-700 rounded-xl p-3 min-w-0 flex flex-col justify-between shadow-sm transition cursor-pointer select-none';
          tagRr.className = 'text-[9px] px-1.5 py-0.5 rounded bg-red-900 text-red-200 border border-red-500 font-bold uppercase animate-pulse whitespace-nowrap';
          rrValEl.className = 'text-lg xl:text-xl font-bold font-mono tracking-tight text-red-400 whitespace-nowrap';
        } else if (rrRegime === 'ELEVATED') {
          if (cardRr) cardRr.className = 'relative group bg-amber-950/20 border border-amber-800/80 rounded-xl p-3 min-w-0 flex flex-col justify-between shadow-sm transition cursor-pointer select-none';
          tagRr.className = 'text-[9px] px-1.5 py-0.5 rounded bg-amber-950/70 text-amber-300 border border-amber-800/60 font-semibold uppercase whitespace-nowrap';
          rrValEl.className = 'text-lg xl:text-xl font-bold font-mono tracking-tight text-amber-300 whitespace-nowrap';
        } else if (rrRegime === 'COMPLACENT') {
          if (cardRr) cardRr.className = 'relative group bg-cyan-950/15 border border-cyan-800/60 rounded-xl p-3 min-w-0 flex flex-col justify-between shadow-sm transition cursor-pointer select-none';
          tagRr.className = 'text-[9px] px-1.5 py-0.5 rounded bg-cyan-950/70 text-cyan-300 border border-cyan-800/60 font-semibold uppercase whitespace-nowrap';
          rrValEl.className = 'text-lg xl:text-xl font-bold font-mono tracking-tight text-cyan-300 whitespace-nowrap';
        } else {
          if (cardRr) cardRr.className = 'relative group bg-slate-900/90 border border-slate-800 rounded-xl p-3 min-w-0 flex flex-col justify-between shadow-sm transition cursor-pointer select-none';
          tagRr.className = 'text-[9px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 font-semibold uppercase whitespace-nowrap';
          rrValEl.className = 'text-lg xl:text-xl font-bold font-mono tracking-tight text-emerald-400 whitespace-nowrap';
        }
      } else {
        lastRr25Payload = rrData || null;
        lastRr25RefCloses = data.reference_closes || null;
        renderRr25Popover(rrData, data.reference_closes);
        rrValEl.innerHTML = '-.-- <span class="text-[11px] font-normal text-slate-400">(--.-pt)</span>';
        tagRr.textContent = '---';
        tagRr.className = 'text-[9px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-400 uppercase font-semibold whitespace-nowrap';
        if (cardRr) {
          cardRr.className = 'relative group bg-slate-900/90 border border-slate-800 rounded-xl p-3 min-w-0 flex flex-col justify-between shadow-sm transition cursor-pointer select-none';
          cardRr.removeAttribute('title');
        }
        if (subRr) subRr.textContent = 'P:+-- · C:+-- · BF:+--';
      }
    }
  }

  // Card 8: SPX 4M Wing Skew / OTM Risk Reversal (10% C vs 15% P; hidden when NDX active)
  if (!isNdx) {
  const rr4mData = data.rr_4m;
  const cardRr4m = document.getElementById('card-rr4m');
  const lblRr4m = document.getElementById('lbl-kpi-rr4m');
  const rr4mValEl = document.getElementById('kpi-rr4m-val');
  const tagRr4m = document.getElementById('tag-rr4m-regime');
  const matRr4m = document.getElementById('lbl-rr4m-mat');
  const subRr4m = document.getElementById('lbl-rr4m-sub');

  if (lblRr4m) lblRr4m.textContent = "4M Skew (RR)";

  if (matRr4m) {
    const expStr = (rr4mData && rr4mData.expiration) ? fmtMaturity(rr4mData.expiration, rr4mData.dte) : (rr4mData && rr4mData.dte ? `~${rr4mData.dte}d` : `~120d`);
    let crStr = '';
    if (rr4mData && rr4mData.net_credit !== null && rr4mData.net_credit !== undefined) {
      const crVal = rr4mData.net_credit;
      const isCredit = crVal >= 0;
      if (isNdx) {
        crStr = ` · ${isCredit ? '+' : ''}$${fmtNum(crVal, 2)} ${isCredit ? 'CR' : 'DB'}`;
      } else {
        crStr = ` · ${isCredit ? '+' : ''}${fmtNum(crVal, 1)}pt ${isCredit ? 'CR' : 'DB'}`;
      }
    }
    matRr4m.textContent = `${expStr}${crStr}`;
  }

  if (rr4mValEl && tagRr4m) {
    if (rr4mData && (rr4mData.iv_skew !== null || rr4mData.net_credit !== null)) {
      const crVal = rr4mData.net_credit !== undefined ? rr4mData.net_credit : 0;
      const isCredit = crVal >= 0;

      // Main KPI value: Wing IV Skew (Put IV - Call IV)
      // Displays structural smile steepness in IV points, completely stable across spot moves
      if (rr4mData.iv_skew !== null && rr4mData.iv_skew !== undefined) {
        const skewSign = rr4mData.iv_skew >= 0 ? '+' : '';
        rr4mValEl.textContent = `${skewSign}${fmtNum(rr4mData.iv_skew, 2)} pts`;
      } else if (crVal !== null && crVal !== undefined) {
        rr4mValEl.textContent = `${fmtPts(crVal)} pts ${isCredit ? 'CR' : 'DB'}`;
      } else {
        rr4mValEl.textContent = '--.-- pts';
      }
      const raw4mBadge = rr4mData.badge || rr4mData.regime || '---';
      const compact4mMap = {
        'EXTREME SKEW': 'EXTREME',
        'ELEVATED SKEW': 'ELEVATED',
        'COMPLACENT SKEW': 'COMPLACENT',
        'NORMAL SKEW': 'NORMAL',
      };
      tagRr4m.textContent = compact4mMap[raw4mBadge] || raw4mBadge;
      tagRr4m.title = raw4mBadge;

      // Subtitle: Strike Selection, Volatilities & Ratio
      if (rr4mData.call_strike && rr4mData.put_strike) {
        const cIvStr = (rr4mData.call_iv !== null && rr4mData.call_iv !== undefined) ? `${fmtNum(rr4mData.call_iv, 1)}%` : '--.-%';
        const pIvStr = (rr4mData.put_iv !== null && rr4mData.put_iv !== undefined) ? `${fmtNum(rr4mData.put_iv, 1)}%` : '--.-%';
        const ratioStr = rr4mData.skew_ratio ? ` (${fmtNum(rr4mData.skew_ratio, 2)}x ratio)` : '';
        subRr4m.textContent = `C${rr4mData.call_strike}: ${cIvStr} · P${rr4mData.put_strike}: ${pIvStr}${ratioStr}`;
        subRr4m.title = `Call ${rr4mData.call_strike} IV: ${cIvStr} | Put ${rr4mData.put_strike} IV: ${pIvStr} | Wing Skew: ${rr4mData.iv_skew ? (rr4mData.iv_skew >= 0 ? '+' : '') + fmtNum(rr4mData.iv_skew, 2) + ' pts' : '--'}${rr4mData.skew_ratio ? ' (' + fmtNum(rr4mData.skew_ratio, 2) + 'x ratio)' : ''}`;
      } else if (subRr4m) {
        subRr4m.textContent = '10%C vs 15%P (4M)';
      }

      // Detailed readable popup formatting (both for title tooltip and floating popover card)
      const assetName = isNdx ? "QQQ" : "SPX";
      const multiplier = 100;
      const cashVal = Math.abs(crVal * multiplier);
      const cashStr = `${isCredit ? '+' : '-'}$${cashVal.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      const matStr = rr4mData.expiration ? fmtMaturity(rr4mData.expiration, null) : '-- --- \'--';
      const dteStr = `${rr4mData.dte || 120} DTE`;
      const cStr = rr4mData.call_strike ? `${rr4mData.call_strike}C` : 'Call';
      const pStr = rr4mData.put_strike ? `${rr4mData.put_strike}P` : 'Put';
      const cMidStr = (rr4mData.call_mid !== undefined && rr4mData.call_mid !== null) ? `$${fmtNum(rr4mData.call_mid, 2)}` : '$--.--';
      const pMidStr = (rr4mData.put_mid !== undefined && rr4mData.put_mid !== null) ? `$${fmtNum(rr4mData.put_mid, 2)}` : '$--.--';
      const cIvStr = (rr4mData.call_iv !== null && rr4mData.call_iv !== undefined) ? `${fmtNum(rr4mData.call_iv, 1)}%` : '--.-%';
      const pIvStr = (rr4mData.put_iv !== null && rr4mData.put_iv !== undefined) ? `${fmtNum(rr4mData.put_iv, 1)}%` : '--.-%';
      const cDeltaStr = (rr4mData.call_delta !== null && rr4mData.call_delta !== undefined) ? (rr4mData.call_delta >= 0 ? `+${fmtNum(rr4mData.call_delta, 3)}` : fmtNum(rr4mData.call_delta, 3)) : '--';
      const pDeltaStr = (rr4mData.put_delta !== null && rr4mData.put_delta !== undefined) ? (rr4mData.put_delta >= 0 ? `+${fmtNum(rr4mData.put_delta, 3)}` : fmtNum(rr4mData.put_delta, 3)) : '--';
      const skewStr = (rr4mData.iv_skew !== null && rr4mData.iv_skew !== undefined) ? `${fmtPts(rr4mData.iv_skew)} pts` : '-- pts';

      if (cardRr4m) {
        cardRr4m.removeAttribute('title');
      }

      // Populate interactive Floating Popover Card
      const popTitle = document.getElementById('pop-rr4m-title');
      const popBadge = document.getElementById('pop-rr4m-badge');
      const popCredit = document.getElementById('pop-rr4m-credit');
      const popCash = document.getElementById('pop-rr4m-cash');
      const popSkewMetric = document.getElementById('pop-rr4m-skew-metric');
      const popSkewRatio = document.getElementById('pop-rr4m-skew-ratio');
      const popBuffer = document.getElementById('pop-rr4m-buffer');
      const popBufferStrike = document.getElementById('pop-rr4m-buffer-strike');
      const popMat = document.getElementById('pop-rr4m-mat');
      const popDte = document.getElementById('pop-rr4m-dte');
      const popSkew = document.getElementById('pop-rr4m-skew');
      const popCallStrike = document.getElementById('pop-rr4m-call-strike');
      const popCallMid = document.getElementById('pop-rr4m-call-mid');
      const popCallIv = document.getElementById('pop-rr4m-call-iv');
      const popCallDelta = document.getElementById('pop-rr4m-call-delta');
      const popPutStrike = document.getElementById('pop-rr4m-put-strike');
      const popPutMid = document.getElementById('pop-rr4m-put-mid');
      const popPutIv = document.getElementById('pop-rr4m-put-iv');
      const popPutDelta = document.getElementById('pop-rr4m-put-delta');
      const popDesc = document.getElementById('pop-rr4m-desc');

      const skewVal = rr4mData.iv_skew;
      const ratioVal = rr4mData.skew_ratio;

      // Statistical Skew Regimes for 4M Wing Skew (~120 DTE, similar to 25Δ Skew stats):
      // Extreme >= 12.0 pts (or ratio >= 1.65x)
      // Elevated >= 8.5 pts (or ratio >= 1.45x)
      // Complacent < 4.5 pts (or ratio < 1.30x)
      // Normal: 4.5 to 8.5 pts
      const isExtreme = (rr4mData.regime === 'EXTREME' || rr4mData.badge === 'EXTREME SKEW' || (skewVal !== null && skewVal >= 12.0) || (ratioVal && ratioVal >= 1.65));
      const isElevated = !isExtreme && (rr4mData.regime === 'ELEVATED' || rr4mData.badge === 'ELEVATED SKEW' || (skewVal !== null && skewVal >= 8.5) || (ratioVal && ratioVal >= 1.45));
      const isComplacent = !isExtreme && !isElevated && (rr4mData.regime === 'COMPLACENT' || (skewVal !== null && skewVal < 4.5) || (ratioVal && ratioVal < 1.30));

      if (popTitle) popTitle.innerHTML = `<span>🦅</span><span>${assetName} 4M Wing Risk Reversal</span>`;
      if (popBadge) {
        popBadge.textContent = rr4mData.badge || rr4mData.regime || 'NORMAL';
        if (isExtreme) {
          popBadge.className = 'text-[10px] px-1.5 py-0.5 rounded font-bold uppercase bg-purple-900 text-purple-200 border border-purple-500 animate-pulse';
        } else if (isElevated) {
          popBadge.className = 'text-[10px] px-1.5 py-0.5 rounded font-bold uppercase bg-emerald-900/90 text-emerald-200 border border-emerald-500';
        } else if (isComplacent) {
          popBadge.className = 'text-[10px] px-1.5 py-0.5 rounded font-bold uppercase bg-cyan-950/70 text-cyan-300 border border-cyan-800/60';
        } else {
          popBadge.className = 'text-[10px] px-1.5 py-0.5 rounded font-bold uppercase bg-slate-800 text-slate-300 border border-slate-700';
        }
      }
      if (popCredit) {
        popCredit.textContent = `${isCredit ? '+' : ''}${fmtNum(crVal, 2)} pts ${isCredit ? 'CR' : 'DB'}`;
        popCredit.className = isCredit ? 'text-sm font-bold font-mono text-emerald-400' : 'text-sm font-bold font-mono text-slate-300';
      }
      if (popCash) popCash.textContent = `(${cashStr} / 1-lot)`;

      // Populate Reference Spot Bar inside #popover-rr4m
      const popRefLabel = document.getElementById('pop-rr4m-ref-label');
      const popRefPrice = document.getElementById('pop-rr4m-ref-price');
      const popRefBadge = document.getElementById('pop-rr4m-ref-mode-badge');
      const popRefSub = document.getElementById('pop-rr4m-ref-sub');

      if (popRefLabel) popRefLabel.textContent = isNdx ? "QQQ Ref" : "SPX Ref";
      if (popRefPrice) {
        if (rr4mData && rr4mData.ref_spot) {
          popRefPrice.textContent = fmtNum(rr4mData.ref_spot, 2);
        } else {
          popRefPrice.textContent = isNdx ? (data.ndx && data.ndx.market ? fmtNum(data.ndx.market.ndx_close / 41.0, 2) : '---.--')
                                          : (data.reference_closes && data.reference_closes.spx ? fmtNum(data.reference_closes.spx, 2) : '-,---.--');
        }
      }
      if (popRefBadge && popRefSub) {
        const mode = (rr4mData && rr4mData.ref_mode) || 'session_close';
        const timeStr = (rr4mData && rr4mData.ref_time) ? ` @ ${rr4mData.ref_time}` : '';
        if (mode === 'live_spot' || mode === 'spot') {
          popRefBadge.textContent = 'Live Spot';
          popRefBadge.className = 'text-[9px] px-1 py-0.2 rounded font-semibold bg-cyan-950 text-cyan-300 border border-cyan-700';
          popRefSub.textContent = `Recalibrated to live spot${timeStr}`;
          popRefSub.className = 'text-[9px] text-cyan-400 font-mono mt-0.5';
        } else {
          popRefBadge.textContent = 'Close';
          popRefBadge.className = 'text-[9px] px-1 py-0.2 rounded font-semibold bg-slate-800 text-slate-300 border border-slate-700';
          popRefSub.textContent = `Session close baseline${timeStr} (strikes fixed)`;
          popRefSub.className = 'text-[9px] text-slate-500 font-mono mt-0.5';
        }
      }

      if (popSkewMetric) {
        const skewSign = (rr4mData.iv_skew !== null && rr4mData.iv_skew !== undefined && rr4mData.iv_skew >= 0) ? '+' : '';
        popSkewMetric.textContent = (rr4mData.iv_skew !== null && rr4mData.iv_skew !== undefined) ? `${skewSign}${fmtNum(rr4mData.iv_skew, 1)} pts` : '-- pts';
      }
      if (popSkewRatio) {
        popSkewRatio.textContent = rr4mData.skew_ratio ? `${fmtNum(rr4mData.skew_ratio, 2)}x Skew Ratio` : 'Put/Call Skew';
      }
      if (popBuffer) {
        popBuffer.textContent = (rr4mData.put_buffer_pct !== null && rr4mData.put_buffer_pct !== undefined) ? `-${fmtNum(Math.abs(rr4mData.put_buffer_pct), 1)}% OTM` : '--.-% OTM';
      }
      if (popBufferStrike) {
        popBufferStrike.textContent = rr4mData.put_strike ? `Short Put P${rr4mData.put_strike}` : 'Short Put Wing';
      }

      if (popMat) popMat.textContent = matStr;
      if (popDte) popDte.textContent = `${dteStr} (~4M)`;
      if (popSkew) popSkew.textContent = `Skew: ${skewStr}`;

      if (popCallStrike) popCallStrike.textContent = cStr;
      if (popCallMid) popCallMid.textContent = cMidStr;
      if (popCallIv) popCallIv.textContent = cIvStr;
      if (popCallDelta) popCallDelta.textContent = cDeltaStr;

      if (popPutStrike) popPutStrike.textContent = pStr;
      if (popPutMid) popPutMid.textContent = pMidStr;
      if (popPutIv) popPutIv.textContent = pIvStr;
      if (popPutDelta) popPutDelta.textContent = pDeltaStr;

      if (popDesc) {
        if (skewVal !== null && skewVal !== undefined) {
          const ratioDesc = ratioVal ? ` (${fmtNum(ratioVal, 2)}x ratio)` : '';
          const bufferDesc = rr4mData.put_buffer_pct ? ` Short put is ${fmtNum(Math.abs(rr4mData.put_buffer_pct), 1)}% below spot.` : '';
          const crDesc = (rr4mData.net_credit !== null && rr4mData.net_credit !== undefined && rr4mData.net_credit > 0)
            ? ` Trade collects ${isNdx ? '$' + fmtNum(rr4mData.net_credit, 2) : fmtNum(rr4mData.net_credit, 1) + ' pts'} credit.`
            : '';
          if (isExtreme) {
            popDesc.textContent = `Extreme 4M Wing Skew (+${fmtNum(skewVal, 1)} pts${ratioDesc} ≥ 90th percentile). Downside put wing is severely dislocated vs calls.${crDesc}${bufferDesc}`;
          } else if (isElevated) {
            popDesc.textContent = `Elevated 4M Wing Skew (+${fmtNum(skewVal, 1)} pts${ratioDesc}). Downside put premium exceeds baseline, favoring upside financing.${crDesc}${bufferDesc}`;
          } else if (isComplacent) {
            popDesc.textContent = `Complacent 4M Wing Skew (+${fmtNum(skewVal, 1)} pts${ratioDesc}). Unusually flat downside curve indicating low institutional tail hedging demand.${bufferDesc}`;
          } else {
            popDesc.textContent = `Normal 4M Wing Skew (+${fmtNum(skewVal, 1)} pts${ratioDesc}). Standard structural term slope across ~120 DTE.${crDesc}${bufferDesc}`;
          }
        } else {
          popDesc.textContent = `Call & Put wings are monitored for asymmetric skew entry opportunities across ~120 DTE.`;
        }
      }

      // Card styling: preserving relative group cursor-pointer select-none
      if (isExtreme) {
        if (cardRr4m) cardRr4m.className = 'relative group bg-purple-950/40 border border-purple-500 rounded-xl p-3 min-w-0 flex flex-col justify-between shadow-sm transition cursor-pointer select-none';
        tagRr4m.className = 'text-[9px] px-1.5 py-0.5 rounded bg-purple-900 text-purple-200 border border-purple-500 font-bold uppercase animate-pulse whitespace-nowrap';
        rr4mValEl.className = 'text-lg xl:text-xl font-bold font-mono tracking-tight text-purple-300 whitespace-nowrap';
      } else if (isElevated) {
        if (cardRr4m) cardRr4m.className = 'relative group bg-emerald-950/30 border border-emerald-600 rounded-xl p-3 min-w-0 flex flex-col justify-between shadow-sm transition cursor-pointer select-none';
        tagRr4m.className = 'text-[9px] px-1.5 py-0.5 rounded bg-emerald-900/90 text-emerald-200 border border-emerald-500 font-bold uppercase whitespace-nowrap';
        rr4mValEl.className = 'text-lg xl:text-xl font-bold font-mono tracking-tight text-emerald-300 whitespace-nowrap';
      } else if (isComplacent) {
        if (cardRr4m) cardRr4m.className = 'relative group bg-cyan-950/20 border border-cyan-800/80 rounded-xl p-3 min-w-0 flex flex-col justify-between shadow-sm transition cursor-pointer select-none';
        tagRr4m.className = 'text-[9px] px-1.5 py-0.5 rounded bg-cyan-950/70 text-cyan-300 border border-cyan-800/60 font-semibold uppercase whitespace-nowrap';
        rr4mValEl.className = 'text-lg xl:text-xl font-bold font-mono tracking-tight text-cyan-300 whitespace-nowrap';
      } else {
        if (cardRr4m) cardRr4m.className = 'relative group bg-slate-900/90 border border-slate-800 rounded-xl p-3 min-w-0 flex flex-col justify-between shadow-sm transition cursor-pointer select-none';
        tagRr4m.className = 'text-[9px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 font-semibold uppercase whitespace-nowrap';
        rr4mValEl.className = 'text-lg xl:text-xl font-bold font-mono tracking-tight text-slate-300 whitespace-nowrap';
      }
    } else {
      rr4mValEl.textContent = '--.-- pts';
      tagRr4m.textContent = '---';
      tagRr4m.className = 'text-[9px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-400 uppercase font-semibold whitespace-nowrap';
      if (cardRr4m) {
        cardRr4m.className = 'relative group bg-slate-900/90 border border-slate-800 rounded-xl p-3 min-w-0 flex flex-col justify-between shadow-sm transition cursor-pointer select-none';
        cardRr4m.removeAttribute('title');
      }
      if (subRr4m) subRr4m.textContent = '10%C vs 15%P (4M)';
    }
  }
  }

  // Intraday Session Stats for middle chart (Term Structure or Tech Vol)
  if (isNdx) {
    const dTech = cachedTechVol['1D'];
    const spreads = (dTech && dTech.spread && dTech.spread.length > 0) ? dTech.spread : [];
    const minSpread = spreads.length > 0 ? Math.min(...spreads) : ((techVol && techVol.intraday) ? techVol.intraday.low : 0);
    const maxSpread = spreads.length > 0 ? Math.max(...spreads) : ((techVol && techVol.intraday) ? techVol.intraday.high : 0);
    
    document.getElementById('ts-day-low').textContent = fmtPts(minSpread);
    document.getElementById('ts-day-high').textContent = fmtPts(maxSpread);
    const deltaEl = document.getElementById('ts-day-delta');
    const deltaPctEl = document.getElementById('ts-day-deltapct');
    const spreadChg = (techVol && techVol.change_pts !== undefined) ? techVol.change_pts : (spreads.length > 1 ? spreads[spreads.length - 1] - spreads[0] : 0);
    deltaEl.textContent = `${fmtPts(spreadChg)} pts`;
    deltaPctEl.textContent = (spreads.length > 0 && spreads[0] !== 0) ? fmtPct((spreadChg / Math.abs(spreads[0])) * 100) : '';
    if (spreadChg >= 0) {
      deltaEl.className = "font-mono text-red-400";
      deltaPctEl.className = "font-mono text-red-400";
    } else {
      deltaEl.className = "font-mono text-emerald-400";
      deltaPctEl.className = "font-mono text-emerald-400";
    }
  } else if (tsChartMode === 'vvix') {
    const vvData = data.vvix || {};
    const d1Vv = cachedTs['1D'];
    const vvList = (d1Vv && Array.isArray(d1Vv.vvix)) ? d1Vv.vvix.filter(v => typeof v === 'number' && !isNaN(v)) : [];
    const vvLow = (typeof vvData.intraday_low === 'number' && vvData.intraday_low > 0) ? vvData.intraday_low : (vvList.length ? Math.min(...vvList) : null);
    const vvHigh = (typeof vvData.intraday_high === 'number' && vvData.intraday_high > 0) ? vvData.intraday_high : (vvList.length ? Math.max(...vvList) : null);
    document.getElementById('ts-day-low').textContent = (vvLow !== null) ? fmtNum(vvLow, 2) : '---.--';
    document.getElementById('ts-day-high').textContent = (vvHigh !== null) ? fmtNum(vvHigh, 2) : '---.--';
    const deltaEl = document.getElementById('ts-day-delta');
    const deltaPctEl = document.getElementById('ts-day-deltapct');
    const vvChg = (typeof vvData.pt_change === 'number') ? vvData.pt_change : 0.0;
    const vvBase = (typeof vvData.current === 'number' && vvData.current > 0) ? (vvData.current - vvChg) : 0.0;
    const vvChgPct = (vvBase > 0) ? (vvChg / vvBase * 100.0) : 0.0;
    deltaEl.textContent = `${fmtPts(vvChg)} pts`;
    deltaPctEl.textContent = fmtPct(vvChgPct);
    const vvTone = vvChg >= 0 ? "font-mono text-red-400" : "font-mono text-emerald-400";
    deltaEl.className = vvTone;
    deltaPctEl.className = vvTone;
  } else if (ts && ts.intraday) {
    document.getElementById('ts-day-low').textContent = fmtNum(ts.intraday.low, 4);
    document.getElementById('ts-day-high').textContent = fmtNum(ts.intraday.high, 4);
    const deltaEl = document.getElementById('ts-day-delta');
    const deltaPctEl = document.getElementById('ts-day-deltapct');
    deltaEl.textContent = fmtPts(ts.intraday.change_pts);
    deltaPctEl.textContent = fmtPct(ts.intraday.change_pct);
    if (ts.intraday.change_pts >= 0) {
      deltaEl.className = "font-mono text-red-400";
      deltaPctEl.className = "font-mono text-red-400";
    } else {
      deltaEl.className = "font-mono text-emerald-400";
      deltaPctEl.className = "font-mono text-emerald-400";
    }
  }

  // Correlation Strip
  if (corr && cachedCorr.metrics) {
    cachedCorr.metrics['1D'] = corr.rolling_corr;
    if (corr.corr_5d !== undefined) cachedCorr.metrics['5D'] = corr.corr_5d;
    if (corr.corr_10d !== undefined) cachedCorr.metrics['10D'] = corr.corr_10d;
    if (corr.corr_1y !== undefined) cachedCorr.metrics['1Y'] = corr.corr_1y;
  }
  if (data.gth && cachedCorrGth.metrics) {
    if (data.gth.rolling_corr !== undefined) cachedCorrGth.metrics['1D'] = data.gth.rolling_corr;
    if (data.gth.corr_5d !== undefined) cachedCorrGth.metrics['5D'] = data.gth.corr_5d;
    if (data.gth.corr_10d !== undefined) cachedCorrGth.metrics['10D'] = data.gth.corr_10d;
  }
  if (ndx && ndx.correlation && cachedCorrNdx.metrics) {
    cachedCorrNdx.metrics['1D'] = ndx.correlation.rolling_corr;
    if (ndx.correlation.corr_5d !== undefined) cachedCorrNdx.metrics['5D'] = ndx.correlation.corr_5d;
    if (ndx.correlation.corr_10d !== undefined) cachedCorrNdx.metrics['10D'] = ndx.correlation.corr_10d;
    if (ndx.correlation.corr_1y !== undefined) cachedCorrNdx.metrics['1Y'] = ndx.correlation.corr_1y;
  }

  // Update Overvix Residual Metric & Status Pill
  updateCorrMetricDisplay();
  updateSwingDivUI(data);
  updateVolPlaybookUI(data);

  // Time & Tags
  const now = new Date();
  const isGthUi = (!isNdx && isGthEnabled && data.gth && (data.session_status === 'GTH_ACTIVE' || data.session_status === 'OVERNIGHT_ES_ONLY'));
  if (data.is_historical) {
    document.getElementById('last-update-time').textContent = `Session: ${data.session_date}`;
  } else if (isGthUi && data.session_status === 'GTH_ACTIVE') {
    document.getElementById('last-update-time').textContent = `GTH Live: ${data.timestamp ? data.timestamp + ' ET' : now.toLocaleTimeString()} (RTH 09:30 ET)`;
  } else if (isGthUi && data.session_status === 'OVERNIGHT_ES_ONLY') {
    document.getElementById('last-update-time').textContent = `ES Live: ${data.timestamp ? data.timestamp + ' ET' : now.toLocaleTimeString()} | VIX @ ${data.gth.vix_opens_at || '03:15 ET'}`;
  } else if (data.premarket && data.premarket.is_premarket) {
    const gthVix = (data.premarket.gth_vix !== undefined) ? ` | GTH VIX: ${data.premarket.gth_vix}` : '';
    document.getElementById('last-update-time').textContent = `Pre-Market (RTH 09:30 ET)${gthVix}`;
  } else if (data.is_rth_active === false) {
    document.getElementById('last-update-time').textContent = `Market Closed (${data.session_date || 'Prior Close'})`;
  } else {
    document.getElementById('last-update-time').textContent = `Updated: ${data.timestamp ? data.timestamp + ' ET' : now.toLocaleTimeString()}`;
  }

  // Header Mode Badge
  const headerModeBadge = document.getElementById('header-mode-badge');
  if (headerModeBadge && currentViewMode === 'live') {
    if (data.is_rth_active) {
      headerModeBadge.textContent = "IBKR Live";
      headerModeBadge.className = "text-[10px] uppercase tracking-wider px-2 py-0.5 rounded bg-cyan-950/80 text-cyan-400 border border-cyan-800/60 font-semibold";
    } else if (!isNdx && isGthEnabled && data.session_status === 'GTH_ACTIVE') {
      headerModeBadge.textContent = "GTH Live (ES+VIX)";
      headerModeBadge.className = "text-[10px] uppercase tracking-wider px-2 py-0.5 rounded bg-indigo-950/90 text-indigo-300 border border-indigo-700/70 font-semibold";
    } else if (!isNdx && isGthEnabled && data.session_status === 'OVERNIGHT_ES_ONLY') {
      headerModeBadge.textContent = `Overnight ES (${data.gth ? (data.gth.es_symbol || 'ES') : 'ES'})`;
      headerModeBadge.className = "text-[10px] uppercase tracking-wider px-2 py-0.5 rounded bg-amber-950/80 text-amber-300 border border-amber-800/60 font-semibold";
    } else if (data.premarket && data.premarket.is_premarket) {
      headerModeBadge.textContent = `PRE-MARKET (${data.session_date || 'Prior'})`;
      headerModeBadge.className = "text-[10px] uppercase tracking-wider px-2 py-0.5 rounded bg-amber-950/80 text-amber-300 border border-amber-800/60 font-semibold";
    } else {
      headerModeBadge.textContent = `CLOSED (${data.session_date || 'Prior'})`;
      headerModeBadge.className = "text-[10px] uppercase tracking-wider px-2 py-0.5 rounded bg-slate-800/80 text-slate-300 border border-slate-700/60 font-semibold";
    }
  }

  if (isNdx && techVol) {
    document.getElementById('chart-ratio-tag').textContent = `Spread: ${fmtPts(techVol.spread)} pts`;
  } else if (tsChartMode === 'vvix') {
    const vv = data.vvix || {};
    const vvCur = (typeof vv.current === 'number' && vv.current > 0) ? fmtNum(vv.current, 2) : '---.--';
    const vvRat = (typeof vv.vvix_vix_ratio === 'number') ? ` (${fmtNum(vv.vvix_vix_ratio, 2)}x)` : '';
    document.getElementById('chart-ratio-tag').textContent = `VVIX: ${vvCur}${vvRat}`;
  } else {
    document.getElementById('chart-ratio-tag').textContent = `Ratio: ${fmtNum(ts.ratio, 4)}`;
  }

  syncProbDistModule(data);

  // If this is a historical replay dataset, charts were already fully plotted by render functions
  if (data.is_historical) {
    return;
  }

  // Real-Time Plotly Chart Updates
  // 5. Update Overvix / Over-VXN Plotly Chart Real-Time
  const isSpxGthLive = (!isNdx && isGthEnabled && data.session_status === 'GTH_ACTIVE' && data.gth && data.gth.current_point && data.gth.current_point.y !== null);
  const isOvernightEsLive = (!isNdx && isGthEnabled && data.session_status === 'OVERNIGHT_ES_ONLY' && data.gth && data.gth.current_point && typeof data.gth.current_point.x === 'number');
  const hasLiveSessionStarted = isSessionStarted(data, (!isNdx && isGthEnabled));
  const activePt = (isNdx && ndx && ndx.current_point)
    ? ndx.current_point
    : (isSpxGthLive ? data.gth.current_point : data.current_point);
  const isTargetOvervixed = (isNdx && ndx && ndx.overvix)
    ? ndx.overvix.is_overvixed
    : (isSpxGthLive && data.gth.overvix ? data.gth.overvix.is_overvixed : ov.is_overvixed);

  const isTabHidden = (typeof document !== 'undefined' && document.hidden);
  const nowMs = Date.now();
  const ovChartEl = document.getElementById('overvix-chart');

  if (currentOvervixChartMode === 'fair') {
    if (isTabHidden) {
      pendingVisibleChartSync = true;
    } else {
      const fvLive = getActiveFairVixPayload(data);
      if (fvLive && typeof fvLive.live_spot === 'number' && typeof fvLive.live_vol === 'number' && ovChartEl && ovChartEl.data && ovChartEl.data[5]) {
        const basisFair = getBasisFairFromPayload(fvLive);
        const ovSig = `fair|${currentAssetPair}|${currentFvBasis}|${fvLive.live_spot}|${fvLive.live_vol}|${basisFair}`;
        if (ovSig !== lastOvervixRestyleSig) {
          lastOvervixRestyleSig = ovSig;
          if (ovChartEl.data[6] && typeof basisFair === 'number') {
            Plotly.restyle('overvix-chart', {
              x: [[fvLive.live_spot], [fvLive.live_spot]],
              y: [[fvLive.live_vol], [basisFair]]
            }, [5, 6]);
          } else {
            Plotly.restyle('overvix-chart', {
              x: [[fvLive.live_spot]],
              y: [[fvLive.live_vol]]
            }, [5]);
          }
        }
      }
    }
  } else if (!hasLiveSessionStarted) {
    if (!isTabHidden && ovChartEl && ovChartEl.data && ovChartEl.data[5] && ovChartEl.data[5].x && ovChartEl.data[5].x.length > 0) {
      lastOvervixRestyleSig = 'inactive';
      Plotly.restyle('overvix-chart', {
        x: [[]],
        y: [[]],
        customdata: [[]],
        visible: [false],
        showlegend: [false]
      }, [5]);
    }
  } else if (isOvernightEsLive) {
    // Check OVERNIGHT_ES_ONLY before falling back to RTH data.current_point, which still holds non-null y
    const overlay = buildOvernightEsOverlay(data.gth);
    const nextAnn = overlay.annotations[0];
    const curAnn = ovChartEl && ovChartEl.layout && ovChartEl.layout.annotations ? ovChartEl.layout.annotations[0] : null;
    if (!isTabHidden && (!curAnn || curAnn.x !== nextAnn.x || curAnn.text !== nextAnn.text)) {
      Plotly.relayout('overvix-chart', {
        shapes: overlay.shapes,
        annotations: overlay.annotations
      });
    }

    // Pin Trace 5 (Session Close Point) to the tip of GTH trail
    const trailGth = (data.overvix && data.overvix.intraday_trail_gth && data.overvix.intraday_trail_gth.x && data.overvix.intraday_trail_gth.x.length > 0)
      ? data.overvix.intraday_trail_gth
      : ((cachedTrailGth && cachedTrailGth.x && cachedTrailGth.x.length > 0) ? cachedTrailGth : cachedTrail);

    if (isTabHidden) {
      pendingVisibleChartSync = true;
    } else if (trailGth && trailGth.x && trailGth.x.length > 0 && ovChartEl && ovChartEl.data && ovChartEl.data[5]) {
      const lastIdx = trailGth.x.length - 1;
      const lastX = trailGth.x[lastIdx];
      const lastY = trailGth.y[lastIdx];
      const rawSpot = (trailGth.spot_raw && trailGth.spot_raw[lastIdx] !== undefined)
        ? trailGth.spot_raw[lastIdx]
        : (data.market && data.market.spx ? data.market.spx.current : null);
      const rawVol = (trailGth.vol_raw && trailGth.vol_raw[lastIdx] !== undefined)
        ? trailGth.vol_raw[lastIdx]
        : (data.market && data.market.vix ? data.market.vix.current : null);
      const liveSpotStr = (typeof rawSpot === 'number' && !isNaN(rawSpot))
        ? rawSpot.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
        : (rawSpot || '-');
      const liveVolStr = (typeof rawVol === 'number' && !isNaN(rawVol))
        ? rawVol.toFixed(2)
        : (rawVol || '-');

      const gthModel = (data.overvix && data.overvix.gth_model) ? data.overvix.gth_model : (data.model || {});
      const slope = gthModel.slope || (data.model ? data.model.slope : 0) || 0;
      const intercept = gthModel.intercept || (data.model ? data.model.intercept : 0) || 0;
      const thresh = (data.model && data.model.threshold_pts) || currentSpxThreshold;
      const expVal = intercept + slope * lastX;
      const residVal = lastY - expVal;
      const residStr = `${residVal >= 0 ? '+' : ''}${residVal.toFixed(2)} pts`;
      const tagStr = (residVal >= thresh)
        ? "  <span style='color:#FF5370;font-weight:bold'>🚨 ALERT</span>"
        : (residVal <= -thresh ? "  <span style='color:#06B6D4;font-weight:bold'>📉 CRUSH</span>" : "");

      const ovSig = `gth_es|${lastX}|${lastY}|${rawSpot}|${rawVol}|${trailGth.x.length}`;
      if (ovSig !== lastOvervixRestyleSig) {
        lastOvervixRestyleSig = ovSig;
        Plotly.restyle('overvix-chart', {
          x: [[lastX]],
          y: [[lastY]],
          name: ['Session Close Point'],
          customdata: [[[residStr, tagStr, liveSpotStr, liveVolStr]]],
          'marker.color': ['#00E5FF'],
          'marker.size': [14],
          'marker.line': [{ color: '#FFFFFF', width: 2 }],
          visible: [true],
          showlegend: [true]
        }, [5]);
      }
    }
  } else if (activePt && activePt.y !== null) {
    if (!isTabHidden && ovChartEl && ovChartEl.layout && ((ovChartEl.layout.shapes && ovChartEl.layout.shapes.length > 0) || (ovChartEl.layout.annotations && ovChartEl.layout.annotations.length > 0))) {
      Plotly.relayout('overvix-chart', { shapes: [], annotations: [] });
    }
    const isLivePoint = (data.is_rth_active === true) || isSpxGthLive;
    const pointLabel = isSpxGthLive ? "Live GTH Point" : (isLivePoint ? "Live Point" : "Session Close Point");
    const activeOv = (isNdx && ndx && ndx.overvix)
      ? ndx.overvix
      : (isSpxGthLive && data.gth && data.gth.overvix ? data.gth.overvix : ov);
    const liveThresh = (currentAssetPair === 'NDX') ? currentNdxThreshold : currentSpxThreshold;
    const liveResVal = (activeOv && activeOv.residual_pts !== undefined && activeOv.residual_pts !== null) ? activeOv.residual_pts : 0;
    const liveResStr = `${liveResVal >= 0 ? '+' : ''}${liveResVal.toFixed(2)} pts`;
    const liveTag = (liveResVal >= liveThresh)
      ? "  <span style='color:#FF5370;font-weight:bold'>🚨 ALERT</span>"
      : (liveResVal <= -liveThresh ? "  <span style='color:#06B6D4;font-weight:bold'>📉 CRUSH</span>" : "");

    const liveSpot = isNdx ? (data.ndx && data.ndx.market ? data.ndx.market.current : null) : (isSpxGthLive ? (data.gth ? data.gth.synthetic_spx : null) : (data.market && data.market.spx ? data.market.spx.current : null));
    const liveVol = isNdx ? (data.ndx && data.ndx.market && data.ndx.market.vxn ? data.ndx.market.vxn.current : null) : (isSpxGthLive ? (data.gth ? data.gth.vix : null) : (data.market && data.market.vix ? data.market.vix.current : null));
    const liveSpotStr = (typeof liveSpot === 'number' && !isNaN(liveSpot)) ? liveSpot.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : (liveSpot || '-');
    const liveVolStr = (typeof liveVol === 'number' && !isNaN(liveVol)) ? liveVol.toFixed(2) : (liveVol || '-');

    // Dynamically append live point to intraday trail during RTH or GTH_ACTIVE (always keep data buffer updated)
    let trailUpdated = false;
    if (isLivePoint && cachedTrail && data.datetime) {
      if (!cachedTrail.x) cachedTrail.x = [];
      if (!cachedTrail.y) cachedTrail.y = [];
      if (!cachedTrail.times) cachedTrail.times = [];
      if (!cachedTrail.customdata) cachedTrail.customdata = [];

      const model = (data.gth && isSpxGthLive) ? data.gth.model : (data.model || {});
      const trailSlope = model.slope || 0;
      const trailIntercept = model.intercept || 0;
      const ptExp = trailIntercept + trailSlope * activePt.x;
      const ptRes = activePt.y - ptExp;
      const ptResStr = `${ptRes >= 0 ? '+' : ''}${ptRes.toFixed(2)} pts`;
      const ptTag = (ptRes >= liveThresh)
        ? "  <span style='color:#FF5370;font-weight:bold'>🚨 ALERT</span>"
        : (ptRes <= -liveThresh ? "  <span style='color:#06B6D4;font-weight:bold'>📉 CRUSH</span>" : "");

      const liveDt = data.datetime;
      const n = cachedTrail.times.length;
      if (n > 0 && (cachedTrail.times[n - 1] === liveDt || cachedTrail.times[n - 1].slice(11, 16) === liveDt.slice(11, 16))) {
        if (cachedTrail.x[n - 1] !== activePt.x || cachedTrail.y[n - 1] !== activePt.y) {
          cachedTrail.x[n - 1] = activePt.x;
          cachedTrail.y[n - 1] = activePt.y;
          cachedTrail.customdata[n - 1] = [ptResStr, ptTag, liveSpotStr, liveVolStr];
          trailUpdated = true;
        }
      } else {
        cachedTrail.x.push(activePt.x);
        cachedTrail.y.push(activePt.y);
        cachedTrail.times.push(liveDt);
        cachedTrail.customdata.push([ptResStr, ptTag, liveSpotStr, liveVolStr]);
        trailUpdated = true;
      }
    }

    if (isTabHidden) {
      pendingVisibleChartSync = true;
    } else {
      const ovSig = `lin|${currentAssetPair}|${isSpxGthLive}|${activePt.x}|${activePt.y}|${isTargetOvervixed}|${cachedTrail ? cachedTrail.times.length : 0}`;
      if (ovSig !== lastOvervixRestyleSig || trailUpdated) {
        lastOvervixRestyleSig = ovSig;
        Plotly.restyle('overvix-chart', {
          x: [[activePt.x]],
          y: [[activePt.y]],
          name: [pointLabel],
          customdata: [[[liveResStr, liveTag, liveSpotStr, liveVolStr]]],
          'marker.color': [isTargetOvervixed ? '#FF1744' : (isSpxGthLive ? '#818CF8' : '#00E5FF')],
          visible: [true],
          showlegend: [true]
        }, [5]);
        if (trailUpdated && cachedTrail) {
          Plotly.restyle('overvix-chart', {
            x: [cachedTrail.x],
            y: [cachedTrail.y],
            text: [cachedTrail.times],
            customdata: [cachedTrail.customdata]
          }, [4]);
        }
      }
    }
  }

  // 6. Update Intraday Term Structure / Tech Vol Real-Time (when 1D is active)
  if (currentTimeframe === '1D' && data.datetime) {
    const liveDt = data.datetime;
    const isLiveRth = (data.is_rth_active === true);

    if (isLiveRth) {
      const liveDate = liveDt.slice(0, 10);
      if (isNdx && techVol) {
        let dt = cachedTechVol['1D'];
        if (!dt || !dt.times) {
          cachedTechVol['1D'] = { times: [], vxn: [], vix: [], spread: [], ratio: [] };
          dt = cachedTechVol['1D'];
        }
        const vxnVal = (ndx && ndx.market && ndx.market.vxn) ? ndx.market.vxn.current : 0;
        if (dt.times.length > 0) {
          const lastT = dt.times[dt.times.length - 1];
          const lastDate = lastT.slice(0, 10);
          if (liveDate === lastDate) {
            if (lastT === liveDt || lastT.slice(11, 16) === liveDt.slice(11, 16)) {
              dt.vxn[dt.vxn.length - 1] = vxnVal;
              dt.vix[dt.vix.length - 1] = mkt.vix.current;
              dt.spread[dt.spread.length - 1] = techVol.spread;
              dt.ratio[dt.ratio.length - 1] = techVol.ratio;
            } else {
              dt.times.push(liveDt);
              dt.vxn.push(vxnVal);
              dt.vix.push(mkt.vix.current);
              dt.spread.push(techVol.spread);
              dt.ratio.push(techVol.ratio);
            }
          } else {
            // New date session: reset 1D to today
            dt.times = [liveDt];
            dt.vxn = [vxnVal];
            dt.vix = [mkt.vix.current];
            dt.spread = [techVol.spread];
            dt.ratio = [techVol.ratio];
          }
        } else {
          dt.times.push(liveDt);
          dt.vxn.push(vxnVal);
          dt.vix.push(mkt.vix.current);
          dt.spread.push(techVol.spread);
          dt.ratio.push(techVol.ratio);
        }
        const tsSig = `NDX|${liveDt.slice(0, 16)}|${vxnVal}|${mkt.vix.current}|${techVol.spread}|${dt.times.length}`;
        const tsMinuteChanged = lastTsRestyleSig.split('|')[1] !== liveDt.slice(0, 16);
        if (isTabHidden) {
          pendingVisibleChartSync = true;
        } else if (tsSig !== lastTsRestyleSig && (tsMinuteChanged || (nowMs - lastTsRestyleAt) >= LIVE_LIGHT_CHART_INTERVAL_MS)) {
          lastTsRestyleSig = tsSig;
          lastTsRestyleAt = nowMs;
          Plotly.restyle('term-structure-chart', {
            x: [dt.times, dt.times, dt.times],
            y: [dt.vxn, dt.vix, dt.spread]
          }, [0, 1, 2]);
          const techCd = buildTechVolCustomdata(dt.times, dt.vxn, dt.vix, dt.spread, dt.ratio);
          Plotly.restyle('term-structure-chart', {
            customdata: [techCd, techCd]
          }, [0, 2]);
          if (dt.times.length > 0) {
            Plotly.restyle('term-structure-chart', {
              x: [[dt.times[0], liveDt], [dt.times[0], liveDt]]
            }, [3, 4]);
          }
        }
      } else {
        let d1 = cachedTs['1D'];
        if (!d1 || !d1.times) {
          cachedTs['1D'] = {
            times: [], vix: [], vix3m: [], ratio: [],
            vix9d: [], ratio_9d_30d: [],
            vix1d: [], ratio_1d_9d: [], ratio_1d_30d: [],
            vvix: [], vvix_vix_ratio: []
          };
          d1 = cachedTs['1D'];
        }
        if (!Array.isArray(d1.vix9d)) d1.vix9d = new Array(d1.times.length).fill(null);
        if (!Array.isArray(d1.ratio_9d_30d)) d1.ratio_9d_30d = new Array(d1.times.length).fill(null);
        if (!Array.isArray(d1.vix1d)) d1.vix1d = new Array(d1.times.length).fill(null);
        if (!Array.isArray(d1.ratio_1d_9d)) d1.ratio_1d_9d = new Array(d1.times.length).fill(null);
        if (!Array.isArray(d1.ratio_1d_30d)) d1.ratio_1d_30d = new Array(d1.times.length).fill(null);
        if (!Array.isArray(d1.vvix)) d1.vvix = new Array(d1.times.length).fill(null);
        if (!Array.isArray(d1.vvix_vix_ratio)) d1.vvix_vix_ratio = new Array(d1.times.length).fill(null);

        const v9Live = (data.vix9d && typeof data.vix9d.current === 'number' && data.vix9d.current > 0) ? data.vix9d.current : null;
        const r9Live = (data.vix9d && typeof data.vix9d.ratio_9d_30d === 'number') ? data.vix9d.ratio_9d_30d : null;
        const v1Live = (data.vix1d && typeof data.vix1d.current === 'number' && data.vix1d.current > 0) ? data.vix1d.current : null;
        const r19Live = (data.vix1d && typeof data.vix1d.ratio_1d_9d === 'number') ? data.vix1d.ratio_1d_9d : null;
        const r130Live = (data.vix1d && typeof data.vix1d.ratio_1d_30d === 'number') ? data.vix1d.ratio_1d_30d : null;
        const vvLive = (data.vvix && typeof data.vvix.current === 'number' && data.vvix.current > 0) ? data.vvix.current : null;
        const vvRatLive = (data.vvix && typeof data.vvix.vvix_vix_ratio === 'number') ? data.vvix.vvix_vix_ratio : null;

        if (d1.times.length > 0) {
          const lastT = d1.times[d1.times.length - 1];
          const lastDate = lastT.slice(0, 10);
          if (liveDate === lastDate) {
            if (lastT === liveDt || lastT.slice(11, 16) === liveDt.slice(11, 16)) {
              d1.vix[d1.vix.length - 1] = mkt.vix.current;
              d1.vix3m[d1.vix3m.length - 1] = mkt.vix3m.current;
              d1.ratio[d1.ratio.length - 1] = ts.ratio;
              d1.vix9d[d1.vix9d.length - 1] = v9Live;
              d1.ratio_9d_30d[d1.ratio_9d_30d.length - 1] = r9Live;
              d1.vix1d[d1.vix1d.length - 1] = v1Live;
              d1.ratio_1d_9d[d1.ratio_1d_9d.length - 1] = r19Live;
              d1.ratio_1d_30d[d1.ratio_1d_30d.length - 1] = r130Live;
              d1.vvix[d1.vvix.length - 1] = vvLive;
              d1.vvix_vix_ratio[d1.vvix_vix_ratio.length - 1] = vvRatLive;
            } else {
              d1.times.push(liveDt);
              d1.vix.push(mkt.vix.current);
              d1.vix3m.push(mkt.vix3m.current);
              d1.ratio.push(ts.ratio);
              d1.vix9d.push(v9Live);
              d1.ratio_9d_30d.push(r9Live);
              d1.vix1d.push(v1Live);
              d1.ratio_1d_9d.push(r19Live);
              d1.ratio_1d_30d.push(r130Live);
              d1.vvix.push(vvLive);
              d1.vvix_vix_ratio.push(vvRatLive);
            }
          } else {
            // New date session: reset 1D to today
            d1.times = [liveDt];
            d1.vix = [mkt.vix.current];
            d1.vix3m = [mkt.vix3m.current];
            d1.ratio = [ts.ratio];
            d1.vix9d = [v9Live];
            d1.ratio_9d_30d = [r9Live];
            d1.vix1d = [v1Live];
            d1.ratio_1d_9d = [r19Live];
            d1.ratio_1d_30d = [r130Live];
            d1.vvix = [vvLive];
            d1.vvix_vix_ratio = [vvRatLive];
          }
        } else {
          d1.times.push(liveDt);
          d1.vix.push(mkt.vix.current);
          d1.vix3m.push(mkt.vix3m.current);
          d1.ratio.push(ts.ratio);
          d1.vix9d.push(v9Live);
          d1.ratio_9d_30d.push(r9Live);
          d1.vix1d.push(v1Live);
          d1.ratio_1d_9d.push(r19Live);
          d1.ratio_1d_30d.push(r130Live);
          d1.vvix.push(vvLive);
          d1.vvix_vix_ratio.push(vvRatLive);
        }
        const tsSig = `SPX|${tsChartMode}|${showVix9dOnChart ? 1 : 0}|${showVix1dOnChart ? 1 : 0}|${liveDt.slice(0, 16)}|${mkt.vix.current}|${mkt.vix3m.current}|${ts.ratio}|${v9Live}|${v1Live}|${vvLive}|${d1.times.length}`;
        const tsMinuteChanged = lastTsRestyleSig.split('|')[4] !== liveDt.slice(0, 16);
        if (isTabHidden) {
          pendingVisibleChartSync = true;
        } else if (tsSig !== lastTsRestyleSig && (tsMinuteChanged || (nowMs - lastTsRestyleAt) >= LIVE_LIGHT_CHART_INTERVAL_MS)) {
          lastTsRestyleSig = tsSig;
          lastTsRestyleAt = nowMs;
          if (tsChartMode === 'vvix') {
            if (lastTsChartSig !== 'vvix') {
              renderTermStructureChart('1D');
            } else {
              Plotly.restyle('term-structure-chart', {
                x: [d1.times, d1.times, d1.times],
                y: [d1.vvix, d1.vix, d1.vvix_vix_ratio]
              }, [0, 1, 2]);
              const vvCd = buildVvixCustomdata(d1.times, d1.vvix, d1.vix, d1.vvix_vix_ratio);
              Plotly.restyle('term-structure-chart', {
                customdata: [vvCd, vvCd]
              }, [0, 2]);
              if (d1.times.length > 0) {
                Plotly.restyle('term-structure-chart', {
                  x: [[d1.times[0], liveDt], [d1.times[0], liveDt], [d1.times[0], liveDt]]
                }, [3, 4, 5]);
              }
            }
          } else {
            const hasV9 = Array.isArray(d1.vix9d) && d1.vix9d.some(v => typeof v === 'number' && !isNaN(v));
            const hasV1 = Array.isArray(d1.vix1d) && d1.vix1d.some(v => typeof v === 'number' && !isNaN(v));
            const useV9R = (showVix9dOnChart && hasV9);
            const useV1R = (showVix1dOnChart && hasV1);
            const hasFwd = showFwdVolOnChart && hasV9;
            const wantParts = [];
            if (useV9R) wantParts.push('v9');
            if (useV1R) wantParts.push('v1');
            if (hasFwd) wantParts.push('fwd');
            const wantSig = `ts|${wantParts.length ? wantParts.join('|') : 'base'}`;
            if (lastTsChartSig !== wantSig || hasFwd) {
              renderTermStructureChart('1D');
            } else {
              const rx = [d1.times, d1.times, d1.times];
              const ry = [d1.vix, d1.vix3m, d1.ratio];
              const rIdx = [0, 1, 2];
              let nextIdx = 5;
              if (useV9R) {
                rx.push(d1.times, d1.times);
                ry.push(d1.vix9d, d1.ratio_9d_30d);
                rIdx.push(nextIdx, nextIdx + 1);
                nextIdx += 2;
              }
              if (useV1R) {
                rx.push(d1.times, d1.times);
                ry.push(d1.vix1d, d1.ratio_1d_30d);
                rIdx.push(nextIdx, nextIdx + 1);
                nextIdx += 2;
              }
              Plotly.restyle('term-structure-chart', { x: rx, y: ry }, rIdx);
              const tsCd = buildTsCustomdata(d1.times, d1.vix, d1.vix3m, d1.ratio, d1.vix9d, d1.ratio_9d_30d, d1.vix1d, d1.ratio_1d_9d, d1.ratio_1d_30d);
              Plotly.restyle('term-structure-chart', { customdata: [tsCd, tsCd] }, [0, 2]);
              if (d1.times.length > 0) {
                Plotly.restyle('term-structure-chart', {
                  x: [[d1.times[0], liveDt], [d1.times[0], liveDt]]
                }, [3, 4]);
              }
            }
          }
        }
      }
    }
  }

  // 7. Update Intraday Correlation Real-Time (for 1D, 5D, 10D, 1M when market or GTH is live)
  const isSpxGthLiveCorr = (!isNdx && data.session_status === 'GTH_ACTIVE' && data.gth && data.gth.is_gth_active && data.gth.vix_pt_change !== undefined);
  if (data.datetime && (data.is_rth_active || isSpxGthLiveCorr)) {
    const liveDt = data.datetime;
    const liveDate = liveDt.slice(0, 10);
    const activeCorrTfs = ['1D', '5D', '10D', '1M'];

    const appendCorrPoint = (crObj, rawPctVal, rawPtVal, corrVal, spotRawVal, volRawVal, gthFlag, isSingleDay = false) => {
      if (!crObj) return;
      if (!crObj.times) crObj.times = [];
      if (!crObj.spx_pct) crObj.spx_pct = [];
      if (!crObj.vix_pt) crObj.vix_pt = [];
      if (!crObj.rolling_corr) crObj.rolling_corr = [];

      let pctVal = rawPctVal;
      let ptVal = rawPtVal;

      // For multi-day horizons (5D, 10D, 1M), percentage and point changes must be calculated
      // relative to the start of the horizon (spot_raw[0] / vol_raw[0]), NOT today's single-day move!
      if (!isSingleDay) {
        const refSpotArr = (Array.isArray(crObj.spx_raw) && crObj.spx_raw.length > 0) ? crObj.spx_raw : crObj.spot_raw;
        const refVolArr = (Array.isArray(crObj.vix_raw) && crObj.vix_raw.length > 0) ? crObj.vix_raw : crObj.vol_raw;
        if (spotRawVal !== null && spotRawVal !== undefined && Array.isArray(refSpotArr) && refSpotArr.length > 0) {
          const refSpot = refSpotArr[0];
          if (refSpot && refSpot > 0) {
            pctVal = ((spotRawVal - refSpot) / refSpot) * 100.0;
          }
        }
        if (volRawVal !== null && volRawVal !== undefined && Array.isArray(refVolArr) && refVolArr.length > 0) {
          const refVol = refVolArr[0];
          if (refVol !== null && refVol !== undefined) {
            ptVal = volRawVal - refVol;
          }
        }
      }

      const syncRawArrays = (mode) => {
        const pairs = [
          [spotRawVal, ['spot_raw', 'spx_raw']],
          [volRawVal, ['vol_raw', 'vix_raw']],
          [gthFlag, ['is_gth']]
        ];
        pairs.forEach(([val, keys]) => {
          if (val === undefined) return;
          keys.forEach(k => {
            if (!Array.isArray(crObj[k])) return;
            if (mode === 'reset') {
              crObj[k].length = 0;
              crObj[k].push(val);
            } else if (mode === 'replace' && crObj[k].length > 0) {
              crObj[k][crObj[k].length - 1] = val;
            } else {
              crObj[k].push(val);
            }
          });
        });
      };

      if (crObj.times.length > 0) {
        const lastT = crObj.times[crObj.times.length - 1];
        const lastDate = lastT.slice(0, 10);
        const sameBar = isSingleDay
          ? (lastT === liveDt || lastT.slice(11, 16) === liveDt.slice(11, 16))
          : (to5mBucket(lastT) === to5mBucket(liveDt));
        if (liveDate === lastDate) {
          if (sameBar) {
            if (!isSingleDay) crObj.times[crObj.times.length - 1] = liveDt;
            crObj.spx_pct[crObj.spx_pct.length - 1] = pctVal;
            crObj.vix_pt[crObj.vix_pt.length - 1] = ptVal;
            crObj.rolling_corr[crObj.rolling_corr.length - 1] = corrVal;
            syncRawArrays('replace');
          } else {
            crObj.times.push(liveDt);
            crObj.spx_pct.push(pctVal);
            crObj.vix_pt.push(ptVal);
            crObj.rolling_corr.push(corrVal);
            syncRawArrays('push');
          }
        } else if (isSingleDay) {
          crObj.times = [liveDt];
          crObj.spx_pct = [pctVal];
          crObj.vix_pt = [ptVal];
          crObj.rolling_corr = [corrVal];
          syncRawArrays('reset');
        } else {
          crObj.times.push(liveDt);
          crObj.spx_pct.push(pctVal);
          crObj.vix_pt.push(ptVal);
          crObj.rolling_corr.push(corrVal);
          syncRawArrays('push');
        }
      } else {
        crObj.times.push(liveDt);
        crObj.spx_pct.push(pctVal);
        crObj.vix_pt.push(ptVal);
        crObj.rolling_corr.push(corrVal);
        syncRawArrays('push');
      }
    };

    const maybeLiveRenderDualCharts = (spotVal, volVal, dtStr) => {
      if (isTabHidden) {
        if (activeCorrTfs.includes(currentCorrTf) || activeCorrTfs.includes(currentFvTf)) {
          pendingVisibleChartSync = true;
        }
        return;
      }
      const minuteKey = (dtStr || '').slice(0, 16);
      if (activeCorrTfs.includes(currentCorrTf)) {
        const corrSig = `${currentAssetPair}|${currentCorrTf}|${minuteKey}|${spotVal}|${volVal}`;
        const corrMinChanged = lastCorrLiveSig.split('|')[2] !== minuteKey;
        if (isMouseHoveringCorrChart) {
          if (corrSig !== lastCorrLiveSig) pendingLiveCorrRender = true;
        } else if (corrSig !== lastCorrLiveSig && (corrMinChanged || (nowMs - lastCorrLiveAt) >= LIVE_HEAVY_CHART_INTERVAL_MS)) {
          lastCorrLiveSig = corrSig;
          renderCorrelationChart('dual', currentCorrTf);
        }
      }
      if (activeCorrTfs.includes(currentFvTf)) {
        const fvSig = `${currentAssetPair}|${currentFvTf}|${currentFvBasis}|${minuteKey}|${spotVal}|${volVal}`;
        const fvMinChanged = lastFvLiveSig.split('|')[3] !== minuteKey;
        if (isMouseHoveringFvChart) {
          if (fvSig !== lastFvLiveSig) pendingLiveFvRender = true;
        } else if (fvSig !== lastFvLiveSig && (fvMinChanged || (nowMs - lastFvLiveAt) >= LIVE_HEAVY_CHART_INTERVAL_MS)) {
          lastFvLiveSig = fvSig;
          renderFairVixMonitorChart(currentFvTf);
        }
      }
    };

    if (isNdx && ndx && data.is_rth_active) {
      const ndxPct = ndx.market ? ndx.market.pct_change : 0;
      const ndxCurrVal = ndx.market ? ndx.market.current : null;
      const vxnPt = (ndx.market && ndx.market.vxn) ? ndx.market.vxn.pt_change : 0;
      const vxnCurrVal = (ndx.market && ndx.market.vxn) ? ndx.market.vxn.current : null;
      const corrVal = ndx.correlation ? ndx.correlation.rolling_corr : -0.75;

      const appendNdxPoint = (cr, isSingleDay = false) => {
        if (!cr) return;
        const pctArr = cr.ndx_pct || cr.spx_pct;
        const ptArr = cr.vxn_pt || cr.vix_pt;

        let effectiveNdxPct = ndxPct;
        let effectiveVxnPt = vxnPt;

        if (!isSingleDay) {
          const spotArr = cr.ndx_raw || cr.spot_raw;
          const volArr = cr.vxn_raw || cr.vol_raw;
          if (ndxCurrVal !== null && ndxCurrVal !== undefined && Array.isArray(spotArr) && spotArr.length > 0) {
            const refSpot = spotArr[0];
            if (refSpot && refSpot > 0) {
              effectiveNdxPct = ((ndxCurrVal - refSpot) / refSpot) * 100.0;
            }
          }
          if (vxnCurrVal !== null && vxnCurrVal !== undefined && Array.isArray(volArr) && volArr.length > 0) {
            const refVol = volArr[0];
            if (refVol !== null && refVol !== undefined) {
              effectiveVxnPt = vxnCurrVal - refVol;
            }
          }
        }

        const syncRawArrays = (mode) => {
          const pairs = [
            [ndxCurrVal, ['spot_raw', 'ndx_raw']],
            [vxnCurrVal, ['vol_raw', 'vxn_raw']]
          ];
          pairs.forEach(([val, keys]) => {
            if (val === null || val === undefined) return;
            keys.forEach(k => {
              if (!Array.isArray(cr[k])) return;
              if (mode === 'reset') {
                cr[k].length = 0;
                cr[k].push(val);
              } else if (mode === 'replace' && cr[k].length > 0) {
                cr[k][cr[k].length - 1] = val;
              } else {
                cr[k].push(val);
              }
            });
          });
        };

        if (cr.times && cr.times.length > 0) {
          const lastT = cr.times[cr.times.length - 1];
          const lastDate = lastT.slice(0, 10);
          if (liveDate === lastDate) {
            if (lastT === liveDt || lastT.slice(11, 16) === liveDt.slice(11, 16)) {
              pctArr[pctArr.length - 1] = effectiveNdxPct;
              ptArr[ptArr.length - 1] = effectiveVxnPt;
              cr.rolling_corr[cr.rolling_corr.length - 1] = corrVal;
              syncRawArrays('replace');
            } else {
              cr.times.push(liveDt);
              pctArr.push(effectiveNdxPct);
              ptArr.push(effectiveVxnPt);
              cr.rolling_corr.push(corrVal);
              syncRawArrays('push');
            }
          } else if (isSingleDay) {
            cr.times = [liveDt];
            pctArr.length = 0; pctArr.push(effectiveNdxPct);
            ptArr.length = 0; ptArr.push(effectiveVxnPt);
            cr.rolling_corr = [corrVal];
            syncRawArrays('reset');
          } else {
            cr.times.push(liveDt);
            pctArr.push(effectiveNdxPct);
            ptArr.push(effectiveVxnPt);
            cr.rolling_corr.push(corrVal);
            syncRawArrays('push');
          }
        } else {
          if (!cr.times) cr.times = [];
          cr.times.push(liveDt);
          pctArr.push(effectiveNdxPct);
          ptArr.push(effectiveVxnPt);
          cr.rolling_corr.push(corrVal);
          syncRawArrays('push');
        }
      };

      activeCorrTfs.forEach(tf => {
        if (!cachedCorrNdx[tf] && tf === '1D') {
          cachedCorrNdx['1D'] = { times: [], ndx_pct: [], vxn_pt: [], rolling_corr: [], spot_raw: [], vol_raw: [], ndx_raw: [], vxn_raw: [] };
        }
        if (cachedCorrNdx[tf]) {
          appendNdxPoint(cachedCorrNdx[tf], tf === '1D');
        }
      });

      maybeLiveRenderDualCharts(ndxCurrVal, vxnCurrVal, liveDt);
    } else if (!isNdx) {
      if (data.is_rth_active) {
        if (!cachedCorr['1D']) cachedCorr['1D'] = { times: [], spx_pct: [], vix_pt: [], rolling_corr: [], spot_raw: [], vol_raw: [] };
        activeCorrTfs.forEach(tf => {
          if (cachedCorr[tf]) {
            appendCorrPoint(cachedCorr[tf], mkt.spx.pct_change, mkt.vix.pt_change, corr ? corr.rolling_corr : -0.75, mkt.spx.current, mkt.vix.current, undefined, tf === '1D');
          }
        });
      }
      if (!cachedCorrGth['1D']) cachedCorrGth['1D'] = { times: [], spx_pct: [], vix_pt: [], rolling_corr: [], spot_raw: [], vol_raw: [], is_gth: [] };
      activeCorrTfs.forEach(tf => {
        if (cachedCorrGth[tf]) {
          if (isSpxGthLiveCorr) {
            appendCorrPoint(cachedCorrGth[tf], data.gth.spx_pct_change, data.gth.vix_pt_change, data.gth.rolling_corr || -0.75, data.gth.synthetic_spx, data.gth.vix, 1, tf === '1D');
          } else if (data.is_rth_active) {
            appendCorrPoint(cachedCorrGth[tf], mkt.spx.pct_change, mkt.vix.pt_change, (data.gth && data.gth.rolling_corr) ? data.gth.rolling_corr : (corr ? corr.rolling_corr : -0.75), mkt.spx.current, mkt.vix.current, 0, tf === '1D');
          }
        }
      });
      const spxLiveSpot = isSpxGthLiveCorr ? data.gth.synthetic_spx : (mkt && mkt.spx ? mkt.spx.current : null);
      const spxLiveVol = isSpxGthLiveCorr ? data.gth.vix : (mkt && mkt.vix ? mkt.vix.current : null);
      maybeLiveRenderDualCharts(spxLiveSpot, spxLiveVol, liveDt);
    }
  }
}

// ==============================================================================
// DATA BOOTSTRAP & WEBSOCKET CONNECTION
// ==============================================================================

function to5mBucket(ts) {
  if (!ts || ts.length < 16) return ts || '';
  const mm = parseInt(ts.slice(14, 16), 10);
  if (isNaN(mm)) return ts.slice(0, 16);
  return `${ts.slice(0, 14)}${String(Math.floor(mm / 5) * 5).padStart(2, '0')}`;
}

function syncMultiDayGthFrom1D() {
  const src1d = cachedCorrGth['1D'];
  if (!src1d || !Array.isArray(src1d.times) || src1d.times.length === 0) return;

  const sRaw1d = (Array.isArray(src1d.spx_raw) && src1d.spx_raw.length === src1d.times.length) ? src1d.spx_raw : src1d.spot_raw;
  const vRaw1d = (Array.isArray(src1d.vix_raw) && src1d.vix_raw.length === src1d.times.length) ? src1d.vix_raw : src1d.vol_raw;
  if (!Array.isArray(sRaw1d) || !Array.isArray(vRaw1d)) return;

  const resampledMap = new Map();
  for (let i = 0; i < src1d.times.length; i++) {
    const ts = src1d.times[i];
    const sVal = sRaw1d[i];
    const vVal = vRaw1d[i];
    if (!ts || ts.length < 16 || typeof sVal !== 'number' || typeof vVal !== 'number' || isNaN(sVal) || isNaN(vVal)) continue;
    const bucket = to5mBucket(ts);
    resampledMap.set(bucket, {
      time: bucket,
      spot: sVal,
      vol: vVal,
      corr: (Array.isArray(src1d.rolling_corr) && typeof src1d.rolling_corr[i] === 'number') ? src1d.rolling_corr[i] : -0.75,
      isGth: (Array.isArray(src1d.is_gth) && src1d.is_gth[i] !== undefined) ? src1d.is_gth[i] : 1
    });
  }
  if (resampledMap.size === 0) return;

  const buckets1d = Array.from(resampledMap.keys()).sort();
  const last1dBucket = buckets1d[buckets1d.length - 1];
  const last1dEntry = resampledMap.get(last1dBucket);

  [['5D', 5], ['10D', 10]].forEach(([tf, maxDays]) => {
    const target = cachedCorrGth[tf];
    if (!target || !Array.isArray(target.times) || target.times.length === 0) return;

    const tgtSpot = (Array.isArray(target.spx_raw) && target.spx_raw.length === target.times.length) ? target.spx_raw : target.spot_raw;
    const tgtVol = (Array.isArray(target.vix_raw) && target.vix_raw.length === target.times.length) ? target.vix_raw : target.vol_raw;
    if (!Array.isArray(tgtSpot) || !Array.isArray(tgtVol)) return;

    const existingSet = new Set(target.times);
    const hasMissing = buckets1d.some(b => !existingSet.has(b));
    const lastIdx = target.times.length - 1;
    const lastTgtTime = target.times[lastIdx];
    const lastDiffers = (lastTgtTime < last1dBucket) || (
      lastTgtTime === last1dBucket && (tgtSpot[lastIdx] !== last1dEntry.spot || tgtVol[lastIdx] !== last1dEntry.vol)
    );
    if (!hasMissing && !lastDiffers) return;

    const mergedMap = new Map();
    for (let i = 0; i < target.times.length; i++) {
      const t = target.times[i];
      const s = tgtSpot[i];
      const v = tgtVol[i];
      if (!t || typeof s !== 'number' || typeof v !== 'number') continue;
      mergedMap.set(t, {
        time: t,
        spot: s,
        vol: v,
        corr: (Array.isArray(target.rolling_corr) && typeof target.rolling_corr[i] === 'number') ? target.rolling_corr[i] : -0.75,
        isGth: (Array.isArray(target.is_gth) && target.is_gth[i] !== undefined) ? target.is_gth[i] : 0
      });
    }
    resampledMap.forEach((val, key) => {
      mergedMap.set(key, val);
    });

    const sortedKeys = Array.from(mergedMap.keys()).sort();
    const uniqueDays = [];
    const daySeen = new Set();
    for (let i = 0; i < sortedKeys.length; i++) {
      const d = sortedKeys[i].slice(0, 10);
      if (!daySeen.has(d)) {
        daySeen.add(d);
        uniqueDays.push(d);
      }
    }
    const keepDays = new Set(uniqueDays.slice(-maxDays));
    const finalKeys = sortedKeys.filter(k => keepDays.has(k.slice(0, 10)));
    if (finalKeys.length === 0) return;

    const refSpot = mergedMap.get(finalKeys[0]).spot;
    const refVol = mergedMap.get(finalKeys[0]).vol;
    const times = [];
    const spxPct = [];
    const vixPt = [];
    const spotRaw = [];
    const volRaw = [];
    const rollingCorr = [];
    const isGth = [];

    for (let i = 0; i < finalKeys.length; i++) {
      const row = mergedMap.get(finalKeys[i]);
      times.push(row.time);
      spxPct.push(refSpot > 0 ? Math.round(((row.spot - refSpot) / refSpot * 100.0) * 100) / 100 : 0);
      vixPt.push(Math.round((row.vol - refVol) * 100) / 100);
      spotRaw.push(row.spot);
      volRaw.push(row.vol);
      rollingCorr.push(row.corr);
      isGth.push(row.isGth);
    }

    target.times = times;
    target.dates = times.slice();
    target.spx_pct = spxPct;
    target.vix_pt = vixPt;
    target.ndx_pct = spxPct.slice();
    target.vxn_pt = vixPt.slice();
    target.spot_raw = spotRaw;
    target.vol_raw = volRaw;
    target.spx_raw = spotRaw.slice();
    target.vix_raw = volRaw.slice();
    target.rolling_corr = rollingCorr;
    target.is_gth = isGth;
  });
}

async function bootstrapData() {
  try {
    const res = await fetch('/api/bootstrap');
    if (!res.ok) throw new Error("Bootstrap endpoint failed");
    const data = await res.json();
    cachedBootstrap = data;
    if (data.skew_eod_fallback) cachedSkewEodFallback = data.skew_eod_fallback;
    cachedActiveSessionDate = data.session_date;
    cachedIsRthActive = data.is_rth_active;
    cachedGthSessionDate = data.gth ? data.gth.session_date : null;
    cachedGthStatus = data.session_status;
    if (data.hist_version !== undefined) cachedHistVersion = data.hist_version;
    applyAutoGthDefault(data);

    if (data.model && data.model.threshold_pts) {
      currentSpxThreshold = data.model.threshold_pts;
    }
    if (data.ndx && data.ndx.model && data.ndx.model.threshold_pts) {
      currentNdxThreshold = data.ndx.model.threshold_pts;
    }
    if (data.model && data.model.overvix_cal_mode) {
      currentOvCalMode = data.model.overvix_cal_mode;
    } else if (data.overvix && data.overvix.cal_mode) {
      currentOvCalMode = data.overvix.cal_mode;
    }
    const selOvCalModeBoot = document.getElementById('select-ov-cal-mode');
    if (selOvCalModeBoot) selOvCalModeBoot.value = currentOvCalMode;
    currentThreshold = (currentAssetPair === 'NDX') ? currentNdxThreshold : currentSpxThreshold;

    const dispThreshEl = document.getElementById('disp-thresh-pts');
    if (dispThreshEl) dispThreshEl.textContent = currentThreshold.toFixed(1);
    const inputSpx = document.getElementById('input-spx-threshold');
    if (inputSpx) inputSpx.value = currentSpxThreshold;
    const inputNdx = document.getElementById('input-ndx-threshold');
    if (inputNdx) inputNdx.value = currentNdxThreshold;
    const inputWin = document.getElementById('input-window');
    if (inputWin && data.model) inputWin.value = data.model.window_days;
    if (data.fair_vix && data.fair_vix.config) {
      currentVrpMode = data.fair_vix.config.vrp_mode || 'auto';
      currentVrpFixedPts = (typeof data.fair_vix.config.vrp_fixed_pts === 'number') ? data.fair_vix.config.vrp_fixed_pts : 4.0;
      if ((Date.now() - userBasisOverrideAt) > 4000) {
        currentFvBlend = data.fair_vix.config.blend_mode || 'r2_weighted';
        syncFvBasisFromBlend(currentFvBlend);
        updateFvBasisButtonsUI();
      }
    }

    // Cache multi-timeframe datasets across all 9 horizons (1D, 5D, 10D, 1M, 3M, 6M, YTD, 1Y, MAX)
    TF_STEPS.forEach(tf => {
      if (data.term_structure && data.term_structure[tf]) {
        cachedTs[tf] = data.term_structure[tf];
      }
      if (data.intraday_correlation && data.intraday_correlation[tf]) {
        cachedCorr[tf] = data.intraday_correlation[tf];
      }
      if (data.tech_vol && data.tech_vol[tf]) {
        cachedTechVol[tf] = data.tech_vol[tf];
      }
      if (data.ndx && data.ndx.correlation && data.ndx.correlation[tf]) {
        cachedCorrNdx[tf] = data.ndx.correlation[tf];
      }
    });

    // Fallbacks for legacy payload structures if present
    if (data.term_structure && data.term_structure.intraday_1d && (!cachedTs['1D'].times || !cachedTs['1D'].times.length)) {
      cachedTs['1D'] = data.term_structure.intraday_1d;
    }
    if (data.term_structure && data.term_structure.intraday_5d && (!cachedTs['5D'].times || !cachedTs['5D'].times.length)) {
      cachedTs['5D'] = data.term_structure.intraday_5d;
    }
    if (data.term_structure && data.term_structure.history_1y && (!cachedTs['1Y'].times || !cachedTs['1Y'].times.length)) {
      cachedTs['1Y'] = {
        times: data.term_structure.history_1y.dates || data.term_structure.history_1y.times || [],
        vix: data.term_structure.history_1y.vix || [],
        vix3m: data.term_structure.history_1y.vix3m || [],
        ratio: data.term_structure.history_1y.ratio || [],
        vix9d: data.term_structure.history_1y.vix9d || [],
        ratio_9d_30d: data.term_structure.history_1y.ratio_9d_30d || [],
        vix1d: data.term_structure.history_1y.vix1d || [],
        ratio_1d_9d: data.term_structure.history_1y.ratio_1d_9d || [],
        ratio_1d_30d: data.term_structure.history_1y.ratio_1d_30d || [],
        vvix: data.term_structure.history_1y.vvix || [],
        vvix_vix_ratio: data.term_structure.history_1y.vvix_vix_ratio || []
      };
    }

    if (data.intraday_correlation && data.intraday_correlation.metrics) {
      cachedCorr.metrics = data.intraday_correlation.metrics;
    }
    if (data.intraday_correlation) {
      if (data.intraday_correlation['1D_GTH']) cachedCorrGth['1D'] = data.intraday_correlation['1D_GTH'];
      if (data.intraday_correlation['5D_GTH']) cachedCorrGth['5D'] = data.intraday_correlation['5D_GTH'];
      if (data.intraday_correlation['10D_GTH']) cachedCorrGth['10D'] = data.intraday_correlation['10D_GTH'];
      if (data.intraday_correlation.metrics_gth) cachedCorrGth.metrics = data.intraday_correlation.metrics_gth;
      syncMultiDayGthFrom1D();
    }
    if (data.overvix && data.overvix.intraday_trail_gth) {
      cachedTrailGth = data.overvix.intraday_trail_gth;
    }
    if (data.ndx && data.ndx.correlation && data.ndx.correlation.metrics) {
      cachedCorrNdx.metrics = data.ndx.correlation.metrics;
    }
    if (data.swing_divergence) {
      cachedSwingDivSpx = data.swing_divergence;
      if (data.swing_divergence.config) {
        currentSdConfig = { ...currentSdConfig, ...data.swing_divergence.config };
      }
    }
    if (data.ndx && data.ndx.swing_divergence) {
      cachedSwingDivNdx = data.ndx.swing_divergence;
    }

    syncTsHeaderUI();
    updateGthToggleUI(data);
    renderOvervixChart(data);
    renderTermStructureChart(currentTimeframe);
    renderCorrelationChart(currentCorrMode, currentCorrTf);
    updateCorrMetricDisplay();
    lastFvLiveSig = '';
  renderFairVixMonitorChart(currentFvTf);
    updateUI(data);
    syncProbDistModule(data);

    connectWebSocket();
  } catch (err) {
    console.error("Bootstrap error:", err);
    setTimeout(bootstrapData, 3000);
  }
}

function connectWebSocket() {
  if (activeSocket && (activeSocket.readyState === WebSocket.OPEN || activeSocket.readyState === WebSocket.CONNECTING)) {
    return;
  }
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${protocol}//${window.location.host}/ws/live`;
  const ws = new WebSocket(wsUrl);
  activeSocket = ws;

  ws.onopen = () => {
    console.log("[WebSocket] Connected to live IBKR market stream.");
  };

  ws.onmessage = (event) => {
    try {
      const payload = JSON.parse(event.data);
      updateUI(payload);
    } catch (e) {
      console.error("[WebSocket] Failed to parse message:", e);
    }
  };

  ws.onclose = () => {
    console.warn("[WebSocket] Connection lost. Reconnecting in 2 seconds...");
    activeSocket = null;
    document.getElementById('connection-text').textContent = "Reconnecting...";
    setTimeout(connectWebSocket, 2000);
  };

  ws.onerror = (err) => {
    console.error("[WebSocket] Error:", err);
    ws.close();
  };
}

// ==============================================================================
// HISTORICAL INTRADAY SESSION REPLAY ENGINE
// ==============================================================================

async function refreshNotableDates(selectedDateToFocus = null) {
  const inputDate = document.getElementById('input-session-date');
  const selectNotable = document.getElementById('select-notable-date');
  if (!selectNotable) return;

  try {
    const res = await fetch('/api/available-dates');
    if (res.ok) {
      const data = await res.json();
      if (inputDate) {
        if (data.min_date) inputDate.min = data.min_date;
        if (data.max_date) inputDate.max = data.max_date;
      }

      selectNotable.innerHTML = '<option value="">Historical Sessions...</option>';
      if (data.notable && data.notable.length > 0) {
        data.notable.forEach(p => {
          const opt = document.createElement('option');
          opt.value = p.date;
          opt.textContent = p.label;
          if (selectedDateToFocus && p.date === selectedDateToFocus) {
            opt.selected = true;
          }
          selectNotable.appendChild(opt);
        });
      }

      if (data.cached && data.cached.length > 0) {
        const group = document.createElement('optgroup');
        group.label = '⚡ Cached on Disk';
        data.cached.forEach(d => {
          if (!data.notable || !data.notable.some(p => p.date === d)) {
            const opt = document.createElement('option');
            opt.value = d;
            opt.textContent = `${d} (Cached)`;
            group.appendChild(opt);
          }
        });
        if (group.children.length > 0) selectNotable.appendChild(group);
      }
    }
  } catch (e) {
    console.warn("Failed refreshing notable dates:", e);
  }
}

async function bookmarkCurrentDate() {
  const inputDate = document.getElementById('input-session-date');
  const d = selectedHistoricalDate || (inputDate ? inputDate.value : null);
  if (!d || d.length !== 10) {
    alert("Please select or load a valid date first (YYYY-MM-DD).");
    return;
  }

  const defaultLabel = `${d} (Custom Regime)`;
  const label = prompt(`Enter a descriptive label for preset ${d}:`, defaultLabel);
  if (!label || !label.trim()) return;

  try {
    const res = await fetch('/api/notable-dates', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ date: d, label: label.trim() })
    });
    if (res.ok) {
      await refreshNotableDates(d);
      alert(`Saved "${label.trim()}" to notable presets!`);
    } else {
      const err = await res.json();
      alert(`Failed saving preset: ${err.detail || 'Unknown error'}`);
    }
  } catch (e) {
    alert(`Error saving preset: ${e.message}`);
  }
}

async function initHistoricalControls() {
  const btnLive = document.getElementById('btn-mode-live');
  const btnReturnLive = document.getElementById('btn-return-live');
  const btnBannerReturnLive = document.getElementById('btn-banner-return-live');
  const btnBookmark = document.getElementById('btn-bookmark-date');
  const btnBannerBookmark = document.getElementById('btn-banner-bookmark');
  const inputDate = document.getElementById('input-session-date');
  const selectNotable = document.getElementById('select-notable-date');
  const btnSessionDropdown = document.getElementById('btn-session-dropdown');
  const sessionPopover = document.getElementById('session-popover');
  const btnCloseSessionPopover = document.getElementById('btn-close-session-popover');
  const btnPopoverReturnLive = document.getElementById('btn-popover-return-live');

  // Populate notable presets from API
  await refreshNotableDates();

  // Popover toggle handling
  if (btnSessionDropdown && sessionPopover) {
    btnSessionDropdown.addEventListener('click', (e) => {
      e.stopPropagation();
      sessionPopover.classList.toggle('hidden');
    });
  }

  if (btnCloseSessionPopover && sessionPopover) {
    btnCloseSessionPopover.addEventListener('click', (e) => {
      e.stopPropagation();
      sessionPopover.classList.add('hidden');
    });
  }

  if (btnPopoverReturnLive) {
    btnPopoverReturnLive.addEventListener('click', () => {
      returnToLiveMode();
      if (sessionPopover) sessionPopover.classList.add('hidden');
    });
  }

  document.addEventListener('click', (e) => {
    if (sessionPopover && !sessionPopover.classList.contains('hidden')) {
      if (!sessionPopover.contains(e.target) && (!btnSessionDropdown || !btnSessionDropdown.contains(e.target))) {
        sessionPopover.classList.add('hidden');
      }
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && sessionPopover && !sessionPopover.classList.contains('hidden')) {
      sessionPopover.classList.add('hidden');
    }
  });

  // Event handlers
  if (btnLive) btnLive.addEventListener('click', returnToLiveMode);
  if (btnReturnLive) btnReturnLive.addEventListener('click', returnToLiveMode);
  if (btnBannerReturnLive) btnBannerReturnLive.addEventListener('click', returnToLiveMode);
  if (btnBookmark) btnBookmark.addEventListener('click', bookmarkCurrentDate);
  if (btnBannerBookmark) btnBannerBookmark.addEventListener('click', bookmarkCurrentDate);

  const btnLoadDate = document.getElementById('btn-load-date');
  if (btnLoadDate) {
    btnLoadDate.addEventListener('click', () => {
      const d = inputDate ? inputDate.value : null;
      if (d) {
        if (sessionPopover) sessionPopover.classList.add('hidden');
        loadHistoricalSession(d);
      } else {
        alert("Please select or enter a date (YYYY-MM-DD).");
      }
    });
  }

  if (inputDate) {
    const handleDate = (e) => {
      const d = e.target.value;
      if (d && d.length === 10) {
        if (sessionPopover) sessionPopover.classList.add('hidden');
        loadHistoricalSession(d);
      }
    };
    inputDate.addEventListener('change', handleDate);
    inputDate.addEventListener('input', handleDate);
  }

  if (selectNotable) {
    selectNotable.addEventListener('change', (e) => {
      const d = e.target.value;
      if (d) {
        if (inputDate) inputDate.value = d;
        if (sessionPopover) sessionPopover.classList.add('hidden');
        loadHistoricalSession(d);
      }
    });
  }
}

async function loadHistoricalSession(dateStr) {
  if (!dateStr) return;

  const banner = document.getElementById('historical-archive-banner');
  const bannerText = document.getElementById('historical-banner-text');
  const cacheTag = document.getElementById('historical-cache-tag');
  const btnLive = document.getElementById('btn-mode-live');
  const btnReturnLive = document.getElementById('btn-return-live');
  const headerModeBadge = document.getElementById('header-mode-badge');

  // Save current live state snapshot before switching
  if (currentViewMode === 'live' && cachedBootstrap) {
    cachedLiveBootstrap = JSON.parse(JSON.stringify(cachedBootstrap));
    cachedLiveTs = JSON.parse(JSON.stringify(cachedTs));
    cachedLiveCorr = JSON.parse(JSON.stringify(cachedCorr));
    cachedLiveCorrGth = JSON.parse(JSON.stringify(cachedCorrGth));
    cachedLiveTechVol = JSON.parse(JSON.stringify(cachedTechVol));
    cachedLiveCorrNdx = JSON.parse(JSON.stringify(cachedCorrNdx));
  }

  banner.classList.remove('hidden');
  bannerText.textContent = `Loading ${dateStr} from IBKR / disk cache...`;
  cacheTag.textContent = '⏳ FETCHING BARS';
  cacheTag.className = 'text-[10px] text-amber-400 font-mono px-1.5 py-0.5 rounded bg-amber-950/60 border border-amber-800/40 animate-pulse';

  try {
    const res = await fetch(`/api/session?date=${dateStr}`);
    if (!res.ok) {
      const err = await res.json();
      alert(`Could not load session for ${dateStr}: ${err.detail || 'Market may have been closed or holiday.'}`);
      if (currentViewMode === 'live') {
        banner.classList.add('hidden');
      }
      return;
    }

    const data = await res.json();
    currentViewMode = 'historical';
    selectedHistoricalDate = dateStr;
    cachedHistoricalData = data;
    cachedBootstrap = data;

    // Update banner & controls
    bannerText.textContent = `Viewing Historical Session: ${dateStr} (${data.session_bars} 1-min bars)`;
    cacheTag.textContent = '⚡ ARCHIVE LOADED';
    cacheTag.className = 'text-[10px] text-emerald-400 font-mono px-1.5 py-0.5 rounded bg-emerald-950/60 border border-emerald-800/40';

    btnLive.className = "px-2.5 py-1 rounded text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-300 transition flex items-center space-x-1.5 cursor-pointer";
    btnReturnLive.classList.remove('hidden');

    if (headerModeBadge) {
      headerModeBadge.textContent = `ARCHIVE: ${dateStr}`;
      headerModeBadge.className = "text-[10px] uppercase tracking-wider px-2 py-0.5 rounded bg-amber-950/80 text-amber-300 border border-amber-800/60 font-semibold";
    }

    const sessionDropdownLabel = document.getElementById('session-dropdown-label');
    const btnSessionDropdown = document.getElementById('btn-session-dropdown');
    const sessionPopover = document.getElementById('session-popover');
    const popoverLiveSection = document.getElementById('popover-live-section');

    if (sessionDropdownLabel) sessionDropdownLabel.textContent = dateStr;
    if (btnSessionDropdown) {
      btnSessionDropdown.className = "px-2 py-0.5 rounded text-xs font-semibold text-amber-300 bg-amber-950/60 border border-amber-600/70 shadow-sm transition flex items-center space-x-1 cursor-pointer";
    }
    if (popoverLiveSection) popoverLiveSection.classList.remove('hidden');
    if (sessionPopover) sessionPopover.classList.add('hidden');

    // Cache intraday series for the charts
    if (data.term_structure && data.term_structure.intraday_1d) {
      cachedTs['1D'] = data.term_structure.intraday_1d;
    }
    if (data.intraday_correlation && data.intraday_correlation['1D']) {
      cachedCorr['1D'] = data.intraday_correlation['1D'];
      cachedCorr.metrics['1D'] = data.intraday_correlation.metrics ? data.intraday_correlation.metrics['1D'] : -0.75;
    }
    if (data.tech_vol && data.tech_vol.intraday_1d) {
      cachedTechVol['1D'] = data.tech_vol.intraday_1d;
    }
    if (data.ndx && data.ndx.intraday_correlation && data.ndx.intraday_correlation['1D']) {
      cachedCorrNdx['1D'] = data.ndx.intraday_correlation['1D'];
      cachedCorrNdx.metrics['1D'] = data.ndx.correlation ? data.ndx.correlation.rolling_corr : -0.75;
    }

    // Force timeframe to 1D to inspect that day's intraday bars
    currentTimeframe = '1D';
    currentCorrTf = '1D';
    currentFvTf = '1D';
    if (sliderTsTimeframe) sliderTsTimeframe.value = 0;
    if (sliderCorrTimeframe) sliderCorrTimeframe.value = 0;
    const sliderFv = document.getElementById('slider-fv-timeframe');
    if (sliderFv) sliderFv.value = 0;
    updateTsSliderUI('1D');
    updateCorrSliderUI('1D');
    updateFvSliderUI('1D');
    if (corrAnchor.mode !== 'daily_reset') {
      resetCorrAnchor(false);
    } else {
      updateAnchorUI();
    }

    if (tsLivePill) {
      tsLivePill.textContent = `${dateStr} 1m`;
      tsLivePill.className = "text-[10px] uppercase font-bold tracking-wider px-1.5 py-0.5 rounded bg-amber-950/80 text-amber-300 border border-amber-800/60";
    }
    if (corrTfPill) {
      corrTfPill.textContent = `${dateStr} 1M`;
      corrTfPill.className = "text-[10px] uppercase font-bold tracking-wider px-1.5 py-0.5 rounded bg-amber-950/80 text-amber-300 border border-amber-800/60";
    }

    // Render charts
    if (data.model && data.model.threshold_pts) {
      currentSpxThreshold = data.model.threshold_pts;
    }
    if (data.ndx && data.ndx.model && data.ndx.model.threshold_pts) {
      currentNdxThreshold = data.ndx.model.threshold_pts;
    }
    if (data.model && data.model.overvix_cal_mode) {
      currentOvCalMode = data.model.overvix_cal_mode;
    } else if (data.overvix && data.overvix.cal_mode) {
      currentOvCalMode = data.overvix.cal_mode;
    }
    const selOvCalModeBoot = document.getElementById('select-ov-cal-mode');
    if (selOvCalModeBoot) selOvCalModeBoot.value = currentOvCalMode;
    currentThreshold = (currentAssetPair === 'NDX') ? currentNdxThreshold : currentSpxThreshold;

    renderOvervixChart(data);
    renderTermStructureChart('1D');
    renderCorrelationChart(currentCorrMode, '1D');
    updateCorrMetricDisplay();
    renderFairVixMonitorChart('1D');
    updateGthToggleUI(data);
    updateUI(data);
    syncProbDistModule(data);

  } catch (e) {
    console.error("Historical session fetch error:", e);
    alert(`Error loading historical session for ${dateStr}: ${e.message}`);
    if (currentViewMode === 'live') banner.classList.add('hidden');
  }
}

function returnToLiveMode() {
  if (currentViewMode === 'live') return;

  currentViewMode = 'live';
  selectedHistoricalDate = null;
  cachedHistoricalData = null;

  const banner = document.getElementById('historical-archive-banner');
  const btnLive = document.getElementById('btn-mode-live');
  const btnReturnLive = document.getElementById('btn-return-live');
  const headerModeBadge = document.getElementById('header-mode-badge');
  const inputDate = document.getElementById('input-session-date');
  const selectNotable = document.getElementById('select-notable-date');

  banner.classList.add('hidden');
  btnLive.className = "px-2.5 py-1 rounded text-xs font-semibold bg-emerald-500 text-black shadow-sm transition flex items-center space-x-1.5";
  btnReturnLive.classList.add('hidden');

  const sessionDropdownLabel = document.getElementById('session-dropdown-label');
  const btnSessionDropdown = document.getElementById('btn-session-dropdown');
  const sessionPopover = document.getElementById('session-popover');
  const popoverLiveSection = document.getElementById('popover-live-section');

  if (sessionDropdownLabel) sessionDropdownLabel.textContent = 'Replay';
  if (btnSessionDropdown) {
    btnSessionDropdown.className = "px-2 py-0.5 rounded text-xs font-semibold text-slate-300 hover:text-white hover:bg-slate-800 transition flex items-center space-x-1 cursor-pointer";
  }
  if (popoverLiveSection) popoverLiveSection.classList.add('hidden');
  if (sessionPopover) sessionPopover.classList.add('hidden');

  if (headerModeBadge) {
    if (cachedBootstrap && cachedBootstrap.is_rth_active) {
      headerModeBadge.textContent = "IBKR Live";
      headerModeBadge.className = "text-[10px] uppercase tracking-wider px-2 py-0.5 rounded bg-cyan-950/80 text-cyan-400 border border-cyan-800/60 font-semibold";
    } else if (cachedBootstrap && cachedBootstrap.premarket && cachedBootstrap.premarket.is_premarket) {
      headerModeBadge.textContent = `PRE-MARKET (${cachedBootstrap.session_date || 'Prior'})`;
      headerModeBadge.className = "text-[10px] uppercase tracking-wider px-2 py-0.5 rounded bg-amber-950/80 text-amber-300 border border-amber-800/60 font-semibold";
    } else {
      headerModeBadge.textContent = `CLOSED (${cachedBootstrap ? cachedBootstrap.session_date : 'Prior'})`;
      headerModeBadge.className = "text-[10px] uppercase tracking-wider px-2 py-0.5 rounded bg-slate-800/80 text-slate-300 border border-slate-700/60 font-semibold";
    }
  }

  if (inputDate) inputDate.value = '';
  if (selectNotable) selectNotable.value = '';

  updateTsSliderUI(currentTimeframe);
  updateCorrSliderUI(currentCorrTf);

  // Restore live datasets
  if (cachedLiveBootstrap) {
    cachedBootstrap = cachedLiveBootstrap;
    cachedTs = cachedLiveTs;
    cachedCorr = cachedLiveCorr;
    if (cachedLiveCorrGth) cachedCorrGth = cachedLiveCorrGth;
    if (cachedLiveTechVol) cachedTechVol = cachedLiveTechVol;
    if (cachedLiveCorrNdx) cachedCorrNdx = cachedLiveCorrNdx;

    updateGthToggleUI(lastLiveUpdatePayload || cachedBootstrap);
    renderOvervixChart(cachedBootstrap);
    renderTermStructureChart(currentTimeframe);
    renderCorrelationChart(currentCorrMode, currentCorrTf);
    updateCorrMetricDisplay();
    lastFvLiveSig = '';
  renderFairVixMonitorChart(currentFvTf);
  }

  if (lastLiveUpdatePayload) {
    updateUI(lastLiveUpdatePayload);
  }
  syncProbDistModule(lastLiveUpdatePayload || cachedBootstrap);
}

let activeRr25Tab = 'd30';
let lastRr25Payload = null;
let lastRr25RefCloses = null;

function renderRr25Popover(rrData, refCloses) {
  const setEl = (id, txt, cls) => {
    const el = document.getElementById(id);
    if (el) {
      el.textContent = txt;
      if (cls) el.className = cls;
    }
  };

  const tenors = (rrData && rrData.tenors) ? rrData.tenors : {};
  const d1Smile = tenors.d1 || null;
  const d9Smile = tenors.d9 || null;
  const d90Smile = tenors.d90 || null;

  // Update tab DTE badges & active styling
  setEl('tab-rr25-d1-dte', d1Smile && d1Smile.dte ? `(${d1Smile.dte}d)` : '(--d)');
  setEl('tab-rr25-d9-dte', d9Smile && d9Smile.dte ? `(${d9Smile.dte}d)` : '(--d)');
  setEl('tab-rr25-d90-dte', d90Smile && d90Smile.dte ? `(${d90Smile.dte}d)` : '(--d)');
  document.querySelectorAll('.pop-rr25-tab').forEach(btn => {
    const tKey = btn.getAttribute('data-rr25-tab');
    const isAct = (tKey === activeRr25Tab);
    if (isAct) {
      btn.className = 'pop-rr25-tab py-1 px-2 rounded font-bold bg-amber-950/80 text-amber-200 border border-amber-700/70 transition cursor-pointer';
    } else {
      btn.className = 'pop-rr25-tab py-1 px-2 rounded font-semibold text-slate-400 hover:text-white hover:bg-slate-800/60 transition cursor-pointer';
    }
  });

  const isD1 = (activeRr25Tab === 'd1');
  const isD9 = (activeRr25Tab === 'd9');
  const isD90 = (activeRr25Tab === 'd90');
  const viewObj = isD1 ? d1Smile : (isD9 ? d9Smile : (isD90 ? d90Smile : rrData));
  const tenorTag = isD1 ? '1D' : (isD9 ? '9D' : (isD90 ? '3M' : '30D'));

  const popTitle = document.getElementById('pop-rr25-title');
  if (popTitle) {
    const titleTxt = isD1 ? 'SPX 1DTE 25Δ Skew (SPXW)' : (isD9 ? 'SPX 9D 25Δ Skew (SPXW)' : (isD90 ? 'SPX 3M (~90D) 25Δ Skew' : 'SPX Constant-30D 25Δ Skew'));
    popTitle.innerHTML = `<span>⚖️</span><span>${titleTxt}</span>`;
  }
  const subTxt = isD1
    ? 'ATM-Normalized Ultra-Short Smile • 1DTE Event / Gamma Window'
    : (isD9 ? 'ATM-Normalized Short-End Smile • 9D Weekly Horizon'
      : (isD90 ? 'ATM-Normalized Quarter-Out Smile • ~90D Horizon' : 'ATM-Normalized Smile • 2-Expiry Variance Interpolated'));
  setEl('pop-rr25-subtitle', subTxt);
  setEl('pop-rr25-skew-label', `Raw ${tenorTag} RR`);

  const normRr = (viewObj && typeof viewObj.norm_rr === 'number') ? viewObj.norm_rr : null;
  const rawRr = (viewObj && typeof viewObj.raw_rr === 'number') ? viewObj.raw_rr : ((viewObj && typeof viewObj.current === 'number') ? viewObj.current : null);
  const atmIv = (viewObj && typeof viewObj.atm_iv === 'number') ? viewObj.atm_iv : null;
  const putWing = (viewObj && typeof viewObj.put_wing === 'number') ? viewObj.put_wing : null;
  const callWing = (viewObj && typeof viewObj.call_wing === 'number') ? viewObj.call_wing : null;
  const butterfly = (viewObj && typeof viewObj.butterfly === 'number') ? viewObj.butterfly : null;
  const bfNorm = (viewObj && typeof viewObj.butterfly_norm === 'number') ? viewObj.butterfly_norm : null;
  const skewRatio = (viewObj && typeof viewObj.skew_ratio === 'number') ? viewObj.skew_ratio : null;
  const normSlope = (viewObj && typeof viewObj.norm_slope === 'number') ? viewObj.norm_slope : null;
  const putShare = (viewObj && typeof viewObj.put_share === 'number') ? viewObj.put_share : 0.5;
  const driver = (viewObj && viewObj.driver) ? viewObj.driver : 'BALANCED SMILE';
  const convexity = (viewObj && viewObj.convexity) ? viewObj.convexity : 'NORMAL CURVATURE';
  const viewRegime = (viewObj && viewObj.regime) ? viewObj.regime : 'NORMAL';

  const popBadge = document.getElementById('pop-rr25-badge');
  if (popBadge) {
    popBadge.textContent = (viewObj && viewObj.badge) ? viewObj.badge : (viewObj ? viewRegime : 'STANDBY');
    if (!viewObj) {
      popBadge.className = 'text-[10px] px-1.5 py-0.5 rounded font-bold uppercase bg-slate-800 text-slate-400 border border-slate-700';
    } else if (viewRegime === 'EXTREME') {
      popBadge.className = 'text-[10px] px-1.5 py-0.5 rounded font-bold uppercase bg-red-900 text-red-200 border border-red-500 animate-pulse';
    } else if (viewRegime === 'ELEVATED') {
      popBadge.className = 'text-[10px] px-1.5 py-0.5 rounded font-bold uppercase bg-amber-950/70 text-amber-300 border border-amber-800/60';
    } else if (viewRegime === 'EVENT_FLAT') {
      popBadge.className = 'text-[10px] px-1.5 py-0.5 rounded font-bold uppercase bg-violet-950/85 text-violet-200 border border-violet-500/70';
    } else if (viewRegime === 'COMPLACENT') {
      popBadge.className = 'text-[10px] px-1.5 py-0.5 rounded font-bold uppercase bg-cyan-950/70 text-cyan-300 border border-cyan-800/60';
    } else {
      popBadge.className = 'text-[10px] px-1.5 py-0.5 rounded font-bold uppercase bg-slate-800 text-slate-300 border border-slate-700';
    }
  }

  const pop10dBadge = document.getElementById('pop-rr25-10d-badge');
  if (pop10dBadge) {
    const rr10 = (viewObj && typeof viewObj.raw_rr_10d === 'number') ? viewObj.raw_rr_10d : null;
    const p10 = (viewObj && typeof viewObj.put10_iv === 'number') ? viewObj.put10_iv : null;
    const c10 = (viewObj && typeof viewObj.call10_iv === 'number') ? viewObj.call10_iv : null;
    if (rr10 !== null && p10 !== null && c10 !== null) {
      const sign10 = rr10 >= 0 ? '+' : '';
      pop10dBadge.textContent = `10Δ RR: ${sign10}${fmtNum(rr10, 1)}pt`;
      pop10dBadge.title = `10Δ Wing Risk Reversal: ${sign10}${fmtNum(rr10, 1)}pt (Put10 ${fmtNum(p10, 1)}% / Call10 ${fmtNum(c10, 1)}%)`;
      pop10dBadge.classList.remove('hidden');
    } else {
      pop10dBadge.classList.add('hidden');
    }
  }

  // Reference Spot Bar (shared across all 3 tabs)
  setEl('pop-rr25-ref-label', 'SPX Ref');
  const pop25RefPrice = document.getElementById('pop-rr25-ref-price');
  if (pop25RefPrice) {
    if (rrData && rrData.ref_spot) {
      pop25RefPrice.textContent = fmtNum(rrData.ref_spot, 2);
    } else if (refCloses && refCloses.spx) {
      pop25RefPrice.textContent = fmtNum(refCloses.spx, 2);
    }
  }
  const pop25RefBadge = document.getElementById('pop-rr25-ref-mode-badge');
  const pop25RefSub = document.getElementById('pop-rr25-ref-sub');
  if (pop25RefBadge && pop25RefSub) {
    const mode = (rrData && rrData.ref_mode) || 'session_close';
    const timeStr = (rrData && rrData.ref_time) ? ` @ ${rrData.ref_time}` : '';
    if (mode === 'live_spot' || mode === 'spot') {
      pop25RefBadge.textContent = 'Live Spot';
      pop25RefBadge.className = 'text-[9px] px-1 py-0.2 rounded font-semibold bg-cyan-950 text-cyan-300 border border-cyan-700';
      pop25RefSub.textContent = `Recalibrated to live spot & VIX${timeStr}`;
      pop25RefSub.className = 'text-[9px] text-cyan-400 font-mono mt-0.5';
    } else {
      pop25RefBadge.textContent = 'Close';
      pop25RefBadge.className = 'text-[9px] px-1 py-0.2 rounded font-semibold bg-slate-800 text-slate-300 border border-slate-700';
      pop25RefSub.textContent = `Session close baseline${timeStr} (strikes fixed)`;
      pop25RefSub.className = 'text-[9px] text-slate-500 font-mono mt-0.5';
    }
  }

  // 3-Column Metrics Strip
  setEl('pop-rr25-norm', normRr !== null ? fmtNum(normRr, 2) : '-.--');
  setEl('pop-rr25-ratio', skewRatio !== null ? `Ratio ${fmtNum(skewRatio, 2)}x` : 'Ratio -.--x');
  setEl('pop-rr25-skew', rawRr !== null && rawRr !== undefined ? `${fmtPts(rawRr)} pts` : '+--.-- pts');
  setEl('pop-rr25-slope', normSlope !== null ? `Slope ${fmtNum(normSlope * 100, 2)}%/1%` : 'Slope -.--/1%');
  setEl('pop-rr25-bf', butterfly !== null ? `${butterfly >= 0 ? '+' : ''}${fmtNum(butterfly, 2)} pts` : '+--.-- pts');
  setEl('pop-rr25-bf-norm', bfNorm !== null ? `${bfNorm >= 0 ? '+' : ''}${fmtNum(bfNorm, 3)} / ATM` : '-.--- / ATM');

  // Put Wing vs Call Wing Split
  const driverCls = driver.includes('PUT')
    ? 'px-1.5 py-0.5 rounded font-bold uppercase bg-rose-950/80 text-rose-300 border border-rose-700/70 text-[9px]'
    : (driver.includes('CALL')
      ? 'px-1.5 py-0.5 rounded font-bold uppercase bg-cyan-950/80 text-cyan-300 border border-cyan-700/70 text-[9px]'
      : 'px-1.5 py-0.5 rounded font-bold uppercase bg-slate-800 text-slate-300 border border-slate-700 text-[9px]');
  setEl('pop-rr25-driver', driver, driverCls);
  setEl('pop-rr25-convexity', convexity);

  const putPct = Math.max(5, Math.min(95, Math.round(putShare * 100)));
  const callPct = 100 - putPct;
  const putBarEl = document.getElementById('pop-rr25-put-bar');
  const callBarEl = document.getElementById('pop-rr25-call-bar');
  if (putBarEl) putBarEl.style.width = `${putPct}%`;
  if (callBarEl) callBarEl.style.width = `${callPct}%`;

  setEl('pop-rr25-put-wing', putWing !== null ? `Put: ${putWing >= 0 ? '+' : ''}${fmtNum(putWing, 1)} pts (${putPct}%)` : 'Put: +--.- pts (--%)');
  setEl('pop-rr25-call-wing', callWing !== null ? `Call: ${callWing >= 0 ? '+' : ''}${fmtNum(callWing, 1)} pts (${callPct}%)` : 'Call: +--.- pts (--%)');

  // Tenor Weights / Maturity header & ATM IV
  if (isD1 || isD9 || isD90) {
    const expLabel = (viewObj && viewObj.expiration) ? fmtMaturity(viewObj.expiration, viewObj.dte) : (isD1 ? '1D SPXW' : (isD9 ? '9D SPXW' : '3M (~90D) SPX'));
    setEl('pop-rr25-weights', `${tenorTag} Expiry: ${expLabel}`);
  } else if (tenors.near && tenors.far && rrData && rrData.weights) {
    const nDte = tenors.near.dte;
    const fDte = tenors.far.dte;
    const nw = Math.round((rrData.weights.near || 0) * 100);
    const fw = Math.round((rrData.weights.far || 0) * 100);
    setEl('pop-rr25-weights', `T1 ${nDte}d (${nw}%) + T2 ${fDte}d (${fw}%) → 30D`);
  } else if (rrData && rrData.dte) {
    setEl('pop-rr25-weights', `Single Tenor: ${rrData.dte} DTE`);
  } else {
    setEl('pop-rr25-weights', 'T1 --d (--%) + T2 --d (--%) → 30D');
  }
  setEl('pop-rr25-atm-iv', `${tenorTag} ATM: ${atmIv !== null ? fmtNum(atmIv, 1) + '%' : '--.-%'}${viewObj && viewObj.atm_estimated ? ' (est)' : ''}`);

  // Option Legs Table
  const legsBody = document.getElementById('pop-rr25-legs-body');
  if (legsBody) {
    const rowsHtml = [];
    const buildTenorRows = (tag, tObj) => {
      if (!tObj) return;
      const dStr = tObj.dte ? `${tObj.dte}d` : '--d';
      const fmtD = (v, fallback) => (typeof v === 'number') ? `${v >= 0 ? '+' : ''}${fmtNum(v, 3)}` : fallback;
      const fmtM = (v) => (typeof v === 'number') ? `$${fmtNum(v, 2)}` : '$--.--';
      const fmtI = (v, est) => (typeof v === 'number') ? `${fmtNum(v, 1)}%${est ? '*' : ''}` : '--.-%';
      const liqTag = (flag) => (flag === false ? ' <span class="text-[8px] px-1 rounded bg-amber-950 text-amber-300 border border-amber-700/60">illiq</span>' : '');
      const row10c = (tObj.call10_strike || typeof tObj.call10_iv === 'number') ? `
        <tr class="bg-slate-950/25">
          <td class="py-0.5 px-1.5 text-emerald-500/90">+10Δ Call${liqTag(tObj.call10_liquid)}</td>
          <td class="py-0.5 px-1.5 text-slate-200">${tObj.call10_strike ? tObj.call10_strike + 'C' : '--'}</td>
          <td class="py-0.5 px-1.5 text-right text-slate-400">${fmtM(tObj.call10_mid)}</td>
          <td class="py-0.5 px-1.5 text-right text-cyan-200/90">${fmtI(tObj.call10_iv, false)}</td>
          <td class="py-0.5 px-1.5 text-right text-slate-400">${fmtD(tObj.call10_delta, '+0.100')}</td>
        </tr>` : '';
      const row10p = (tObj.put10_strike || typeof tObj.put10_iv === 'number') ? `
        <tr class="bg-slate-950/25">
          <td class="py-0.5 px-1.5 text-rose-500/90">-10Δ Put${liqTag(tObj.put10_liquid)}</td>
          <td class="py-0.5 px-1.5 text-slate-200">${tObj.put10_strike ? tObj.put10_strike + 'P' : '--'}</td>
          <td class="py-0.5 px-1.5 text-right text-slate-400">${fmtM(tObj.put10_mid)}</td>
          <td class="py-0.5 px-1.5 text-right text-amber-200/90">${fmtI(tObj.put10_iv, false)}</td>
          <td class="py-0.5 px-1.5 text-right text-slate-400">${fmtD(tObj.put10_delta, '-0.100')}</td>
        </tr>` : '';
      rowsHtml.push(`
        <tr class="bg-slate-950/60 text-slate-400">
          <td colspan="5" class="py-0.5 px-1.5 text-[9px] font-bold tracking-wider uppercase">${tag} &bull; ${tObj.expiration ? fmtMaturity(tObj.expiration, null) : '--'} (${dStr}) &bull; Norm ${typeof tObj.norm_rr === 'number' ? fmtNum(tObj.norm_rr, 2) : '--'}</td>
        </tr>
        ${row10c}
        <tr>
          <td class="py-0.5 px-1.5 text-emerald-400">+25Δ Call</td>
          <td class="py-0.5 px-1.5 text-white">${tObj.call_strike ? tObj.call_strike + 'C' : '--'}</td>
          <td class="py-0.5 px-1.5 text-right text-slate-300">${fmtM(tObj.call_mid)}</td>
          <td class="py-0.5 px-1.5 text-right text-cyan-300">${fmtI(tObj.call_iv, false)}</td>
          <td class="py-0.5 px-1.5 text-right text-slate-300">${fmtD(tObj.call_delta, '+0.250')}</td>
        </tr>
        <tr>
          <td class="py-0.5 px-1.5 text-emerald-300">ATM Call</td>
          <td class="py-0.5 px-1.5 text-white">${tObj.atm_strike ? tObj.atm_strike + 'C' : '--'}</td>
          <td class="py-0.5 px-1.5 text-right text-slate-300">${fmtM(tObj.atm_mid)}</td>
          <td class="py-0.5 px-1.5 text-right text-emerald-300">${fmtI(tObj.atm_iv, tObj.atm_estimated)}</td>
          <td class="py-0.5 px-1.5 text-right text-slate-300">${fmtD(tObj.atm_delta, '+0.500')}</td>
        </tr>
        <tr>
          <td class="py-0.5 px-1.5 text-rose-400">-25Δ Put</td>
          <td class="py-0.5 px-1.5 text-white">${tObj.put_strike ? tObj.put_strike + 'P' : '--'}</td>
          <td class="py-0.5 px-1.5 text-right text-slate-300">${fmtM(tObj.put_mid)}</td>
          <td class="py-0.5 px-1.5 text-right text-amber-300">${fmtI(tObj.put_iv, false)}</td>
          <td class="py-0.5 px-1.5 text-right text-slate-300">${fmtD(tObj.put_delta, '-0.250')}</td>
        </tr>
        ${row10p}
      `);
    };
    if (isD1) {
      buildTenorRows('1D SPXW', d1Smile);
    } else if (isD9) {
      buildTenorRows('9D SPXW', d9Smile);
    } else if (isD90) {
      buildTenorRows('3M SPX', d90Smile);
    } else {
      buildTenorRows('T1 Near', tenors.near);
      buildTenorRows('T2 Far', tenors.far);
    }
    legsBody.innerHTML = rowsHtml.length > 0
      ? rowsHtml.join('')
      : `<tr><td colspan="5" class="py-2 px-1.5 text-center text-slate-500">Waiting for IBKR ${tenorTag} option chain Greeks...</td></tr>`;
  }

  const popDesc = document.getElementById('pop-rr25-desc');
  if (popDesc) {
    if (!viewObj || normRr === null) {
      popDesc.textContent = `ATM-normalized ${tenorTag} 25Δ skew removes volatility level distortion and separates downside crash demand from upside call overwriting.`;
    } else {
      const driverNote = driver.includes('PUT')
        ? 'Put wing leads (downside hedging bid).'
        : (driver.includes('CALL') ? 'Call wing leads (call overwriting/supply).' : 'Both wings balanced around ATM.');
      if (viewRegime === 'EXTREME') {
        popDesc.textContent = `Extreme normalized ${tenorTag} skew (${fmtNum(normRr, 2)}x ATM IV). ${driverNote} ${convexity === 'FAT TAILS' ? 'Fat-tail wing convexity bid up.' : ''}`;
      } else if (viewRegime === 'ELEVATED') {
        popDesc.textContent = `Elevated normalized ${tenorTag} skew (${fmtNum(normRr, 2)}x ATM IV). ${driverNote}`;
      } else if (viewRegime === 'EVENT_FLAT') {
        popDesc.textContent = `Two-sided event smile on ${tenorTag} (${fmtNum(normRr, 2)}x ATM IV): elevated ATM & wing bid ahead of catalyst compress normalized RR.`;
      } else if (viewRegime === 'COMPLACENT') {
        popDesc.textContent = (viewObj && viewObj.badge === 'FLAT SMILE')
          ? `Flat short-dated ${tenorTag} smile (${fmtNum(normRr, 2)}x ATM IV). Narrow strike span limits raw put-call spread.`
          : `Compressed normalized ${tenorTag} skew (${fmtNum(normRr, 2)}x ATM IV). Low crash-protection premium.`;
      } else {
        popDesc.textContent = `Normal ${tenorTag} skew regime (${fmtNum(normRr, 2)}x ATM IV). ${driverNote}`;
      }
    }
  }

  if (isD1 || isD9 || isD90) {
    setEl('pop-rr25-mat', `${tenorTag} Expiry (${viewObj && viewObj.dte ? viewObj.dte + 'D' : '--'})`);
  } else {
    setEl('pop-rr25-mat', rrData && rrData.is_constant_maturity ? 'Constant 30D Maturity' : `Single Expiry (${rrData && rrData.dte ? rrData.dte + 'D' : '--'})`);
  }
  const histDays = (rrData && typeof rrData.history_days === 'number') ? rrData.history_days : 0;
  const pctRank = (rrData && typeof rrData.percentile === 'number') ? rrData.percentile : null;
  setEl('pop-rr25-pct', pctRank !== null ? `1Y Pct: ${fmtNum(pctRank, 0)}th (${histDays}d)` : `History: ${histDays}/20d`);
}

function setupRiskReversalPopovers() {
  const popover25 = document.getElementById('popover-rr25');
  const popover4m = document.getElementById('popover-rr4m');
  const popoverTs = document.getElementById('popover-vix-futures');
  const popoverFv = document.getElementById('popover-fair-vix');
  const popoverOv = document.getElementById('popover-overvix-shield');

  const allPopovers = [popover25, popover4m, popoverTs, popoverFv, popoverOv];

  const attachPopoverHandler = (cardId, popoverId, closeBtnId) => {
    const card = document.getElementById(cardId);
    const popover = document.getElementById(popoverId);
    const btnClose = document.getElementById(closeBtnId);

    if (!card || !popover) return;

    card.addEventListener('click', (e) => {
      if (popoverId === 'popover-vix-futures' && currentAssetPair === 'NDX') {
        popover.classList.add('hidden');
        return;
      }
      if (popoverId === 'popover-overvix-shield' && currentAssetPair === 'NDX') {
        popover.classList.add('hidden');
        return;
      }
      // If click originated inside the popover (except close button), don't toggle
      if (popover.contains(e.target)) {
        if (e.target === btnClose || (btnClose && btnClose.contains(e.target))) {
          popover.classList.add('hidden');
        }
        return;
      }
      e.stopPropagation();
      const willOpen = popover.classList.contains('hidden');
      // Close other popovers
      allPopovers.forEach(p => { if (p && p !== popover) p.classList.add('hidden'); });
      if (willOpen) {
        popover.classList.remove('hidden');
        popover.style.transform = '';
        const pRect = popover.getBoundingClientRect();
        if (pRect.left < 8) {
          popover.style.transform = `translateX(${Math.ceil(8 - pRect.left)}px)`;
        } else if (pRect.right > window.innerWidth - 8) {
          popover.style.transform = `translateX(${Math.floor((window.innerWidth - 8) - pRect.right)}px)`;
        }
        if (popoverId === 'popover-vix-futures') {
          setTimeout(() => {
            renderVixFuturesCurveChart(lastVixFuturesData, lastSpotVixVal);
          }, 30);
        } else if (popoverId === 'popover-fair-vix') {
          setTimeout(() => {
            const fvBoot = getActiveFairVixModelBoot();
            const fvLive = lastFairVixData || getActiveFairVixPayload(lastLiveUpdatePayload || cachedBootstrap) || fvBoot;
            renderFairVixMiniChart(fvLive, fvBoot);
          }, 30);
        }
      } else {
        popover.classList.add('hidden');
      }
    });

    if (btnClose) {
      btnClose.addEventListener('click', (e) => {
        e.stopPropagation();
        popover.classList.add('hidden');
      });
    }
  };

  attachPopoverHandler('card-rr25', 'popover-rr25', 'btn-close-rr25-popover');
  attachPopoverHandler('card-rr4m', 'popover-rr4m', 'btn-close-rr4m-popover');
  attachPopoverHandler('card-term-structure', 'popover-vix-futures', 'btn-close-futures-popover');
  attachPopoverHandler('card-vix-fair', 'popover-fair-vix', 'btn-close-fair-vix-popover');
  attachPopoverHandler('card-overvix-residual', 'popover-overvix-shield', 'btn-close-ov-popover');

  document.querySelectorAll('.pop-rr25-tab').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const targetTab = btn.getAttribute('data-rr25-tab');
      if (targetTab && ['d1', 'd9', 'd30', 'd90'].includes(targetTab)) {
        activeRr25Tab = targetTab;
        renderRr25Popover(lastRr25Payload, lastRr25RefCloses);
      }
    });
  });

  const btnRr25OpenProb = document.getElementById('btn-rr25-open-prob');
  if (btnRr25OpenProb) {
    btnRr25OpenProb.addEventListener('click', (e) => {
      e.stopPropagation();
      const pop25 = document.getElementById('popover-rr25');
      if (pop25) pop25.classList.add('hidden');
      if (window.OvervixProbDist && typeof window.OvervixProbDist.inspectTenor === 'function') {
        window.OvervixProbDist.inspectTenor(activeRr25Tab);
      }
    });
  }
  const btnRr25OpenRibbon = document.getElementById('btn-rr25-open-ribbon');
  if (btnRr25OpenRibbon) {
    btnRr25OpenRibbon.addEventListener('click', (e) => {
      e.stopPropagation();
      const pop25 = document.getElementById('popover-rr25');
      if (pop25) pop25.classList.add('hidden');
      if (window.OvervixEqRibbon && typeof window.OvervixEqRibbon.scrollAndFlash === 'function') {
        window.OvervixEqRibbon.scrollAndFlash();
      }
    });
  }

  const btnToggleCalMode = document.getElementById('btn-toggle-ov-cal-mode');
  if (btnToggleCalMode) {
    btnToggleCalMode.addEventListener('click', async (e) => {
      e.stopPropagation();
      const nextMode = (currentOvCalMode === 'calendar_clean') ? 'raw' : 'calendar_clean';
      try {
        const res = await fetch('/api/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ overvix_cal_mode: nextMode })
        });
        if (res.ok) {
          currentOvCalMode = nextMode;
          const sel = document.getElementById('select-ov-cal-mode');
          if (sel) sel.value = nextMode;
          if (currentViewMode === 'historical' && cachedHistoricalData && cachedHistoricalData.overvix) {
            const ovh = cachedHistoricalData.overvix;
            const rawVal = (typeof ovh.raw_residual_pts === 'number') ? ovh.raw_residual_pts : ovh.residual_pts;
            const cleanVal = (typeof ovh.clean_residual_pts === 'number') ? ovh.clean_residual_pts : rawVal;
            const chosenRes = (nextMode === 'calendar_clean') ? cleanVal : rawVal;
            ovh.cal_mode = nextMode;
            ovh.residual_pts = chosenRes;
            ovh.is_overvixed = (chosenRes >= currentSpxThreshold);
            ovh.status = ovh.is_overvixed ? 'OVERVIXED' : 'NORMAL';
            updateUI(cachedHistoricalData);
          } else {
            const activePayload = lastLiveUpdatePayload || cachedBootstrap;
            if (activePayload && activePayload.overvix) {
              const ovp = activePayload.overvix;
              const rawVal = (typeof ovp.raw_residual_pts === 'number') ? ovp.raw_residual_pts : ovp.residual_pts;
              const cleanVal = (typeof ovp.clean_residual_pts === 'number') ? ovp.clean_residual_pts : rawVal;
              const chosenRes = (nextMode === 'calendar_clean') ? cleanVal : rawVal;
              ovp.cal_mode = nextMode;
              ovp.residual_pts = chosenRes;
              ovp.is_overvixed = (chosenRes >= currentSpxThreshold);
              ovp.status = ovp.is_overvixed ? 'OVERVIXED' : 'NORMAL';
              updateUI(activePayload);
            }
            bootstrapData();
          }
        }
      } catch (err) {
        console.warn('[Artifact Shield] Mode toggle failed:', err);
      }
    });
  }

  document.addEventListener('click', (e) => {
    const card25 = document.getElementById('card-rr25');
    const card4m = document.getElementById('card-rr4m');
    const cardTs = document.getElementById('card-term-structure');
    const cardFv = document.getElementById('card-vix-fair');
    const cardOv = document.getElementById('card-overvix-residual');
    if (popover25 && !popover25.classList.contains('hidden') && (!card25 || !card25.contains(e.target))) {
      popover25.classList.add('hidden');
    }
    if (popover4m && !popover4m.classList.contains('hidden') && (!card4m || !card4m.contains(e.target))) {
      popover4m.classList.add('hidden');
    }
    if (popoverTs && !popoverTs.classList.contains('hidden') && (!cardTs || !cardTs.contains(e.target))) {
      popoverTs.classList.add('hidden');
    }
    if (popoverFv && !popoverFv.classList.contains('hidden') && (!cardFv || !cardFv.contains(e.target))) {
      popoverFv.classList.add('hidden');
    }
    if (popoverOv && !popoverOv.classList.contains('hidden') && (!cardOv || !cardOv.contains(e.target))) {
      popoverOv.classList.add('hidden');
    }
  });

  // 4M Skew On-Demand Recalibration & Reset Handlers
  const btnRecalibrate = document.getElementById('btn-recalibrate-4m-spot');
  const btnReset = document.getElementById('btn-reset-4m-close');
  const spinRecalibrate = document.getElementById('spinner-recalibrate-4m');
  const iconRecalibrate = document.getElementById('icon-recalibrate-4m');

  const triggerRecalibration = async (mode) => {
    const isNdx = (currentAssetPair === 'NDX');
    const asset = isNdx ? 'NDX' : 'SPX';

    if (btnRecalibrate) btnRecalibrate.disabled = true;
    if (btnReset) btnReset.disabled = true;
    if (mode === 'spot' && spinRecalibrate && iconRecalibrate) {
      spinRecalibrate.classList.remove('hidden');
      iconRecalibrate.classList.add('hidden');
    }

    try {
      const resp = await fetch('/api/recalibrate_4m_skew', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ asset, mode })
      });
      if (resp.ok) {
        const result = await resp.json();
        if (result && result.rr_4m && lastLiveUpdatePayload) {
          if (isNdx) {
            if (!lastLiveUpdatePayload.ndx) lastLiveUpdatePayload.ndx = {};
            lastLiveUpdatePayload.ndx.rr_4m = result.rr_4m;
          } else {
            lastLiveUpdatePayload.rr_4m = result.rr_4m;
          }
          updateUI(lastLiveUpdatePayload);
        }
      } else {
        console.error('Failed to recalibrate 4M skew:', resp.statusText);
      }
    } catch (err) {
      console.error('Recalibration request error:', err);
    } finally {
      if (btnRecalibrate) btnRecalibrate.disabled = false;
      if (btnReset) btnReset.disabled = false;
      if (spinRecalibrate && iconRecalibrate) {
        spinRecalibrate.classList.add('hidden');
        iconRecalibrate.classList.remove('hidden');
      }
    }
  };

  if (btnRecalibrate) {
    btnRecalibrate.addEventListener('click', (e) => {
      e.stopPropagation();
      triggerRecalibration('spot');
    });
  }

  if (btnReset) {
    btnReset.addEventListener('click', (e) => {
      e.stopPropagation();
      triggerRecalibration('session_close');
    });
  }

  // 25Δ Skew On-Demand Recalibration & Reset Handlers
  const btnRecalibrate25 = document.getElementById('btn-recalibrate-25-spot');
  const btnReset25 = document.getElementById('btn-reset-25-close');
  const spinRecalibrate25 = document.getElementById('spinner-recalibrate-25');
  const iconRecalibrate25 = document.getElementById('icon-recalibrate-25');

  const triggerRecalibration25 = async (mode) => {
    if (currentAssetPair === 'NDX') return;
    const asset = 'SPX';

    if (btnRecalibrate25) btnRecalibrate25.disabled = true;
    if (btnReset25) btnReset25.disabled = true;
    if (mode === 'spot' && spinRecalibrate25 && iconRecalibrate25) {
      spinRecalibrate25.classList.remove('hidden');
      iconRecalibrate25.classList.add('hidden');
    }

    try {
      const resp = await fetch('/api/recalibrate_25d_skew', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ asset, mode })
      });
      if (resp.ok) {
        const result = await resp.json();
        if (result && result.risk_reversal && lastLiveUpdatePayload) {
          lastLiveUpdatePayload.risk_reversal = result.risk_reversal;
          updateUI(lastLiveUpdatePayload);
        }
      } else {
        console.error('Failed to recalibrate 25Δ skew:', resp.statusText);
      }
    } catch (err) {
      console.error('25Δ Recalibration request error:', err);
    } finally {
      if (btnRecalibrate25) btnRecalibrate25.disabled = false;
      if (btnReset25) btnReset25.disabled = false;
      if (spinRecalibrate25 && iconRecalibrate25) {
        spinRecalibrate25.classList.add('hidden');
        iconRecalibrate25.classList.remove('hidden');
      }
    }
  };

  if (btnRecalibrate25) {
    btnRecalibrate25.addEventListener('click', (e) => {
      e.stopPropagation();
      triggerRecalibration25('spot');
    });
  }

  if (btnReset25) {
    btnReset25.addEventListener('click', (e) => {
      e.stopPropagation();
      triggerRecalibration25('session_close');
    });
  }
}

function setupTermStructureModeControls() {
  const applyTsModeUpdate = () => {
    syncTsHeaderUI();
    lastTsRestyleSig = '';
    renderTermStructureChart(currentTimeframe);
    const activeData = (currentViewMode === 'historical' && cachedHistoricalData)
      ? cachedHistoricalData
      : (lastLiveUpdatePayload || cachedBootstrap);
    if (activeData) {
      updateUI(activeData);
    }
  };

  const btnCurve = document.getElementById('btn-ts-mode-curve');
  const btnVvix = document.getElementById('btn-ts-mode-vvix');
  const btnToggle1d = document.getElementById('btn-toggle-vix1d');
  const btnToggle9d = document.getElementById('btn-toggle-vix9d');
  const stripVix1d = document.getElementById('strip-vix1d-pill');
  const stripVix9d = document.getElementById('strip-vix9d-pill');
  const stripFwdVol = document.getElementById('strip-fwd-vol-pill');
  const stripVvix = document.getElementById('strip-vvix-pill');

  if (btnCurve) {
    btnCurve.addEventListener('click', () => {
      if (currentAssetPair === 'NDX' || tsChartMode === 'ts') return;
      tsChartMode = 'ts';
      applyTsModeUpdate();
    });
  }
  if (btnVvix) {
    btnVvix.addEventListener('click', () => {
      if (currentAssetPair === 'NDX' || tsChartMode === 'vvix') return;
      tsChartMode = 'vvix';
      applyTsModeUpdate();
    });
  }
  if (btnToggle1d) {
    btnToggle1d.addEventListener('click', () => {
      if (currentAssetPair === 'NDX') return;
      if (tsChartMode !== 'ts') {
        tsChartMode = 'ts';
        showVix1dOnChart = true;
      } else {
        showVix1dOnChart = !showVix1dOnChart;
      }
      applyTsModeUpdate();
    });
  }
  if (btnToggle9d) {
    btnToggle9d.addEventListener('click', () => {
      if (currentAssetPair === 'NDX') return;
      if (tsChartMode !== 'ts') {
        tsChartMode = 'ts';
        showVix9dOnChart = true;
      } else {
        showVix9dOnChart = !showVix9dOnChart;
      }
      applyTsModeUpdate();
    });
  }
  const btnToggleFwd = document.getElementById('btn-toggle-fwd-vol');
  if (btnToggleFwd) {
    btnToggleFwd.addEventListener('click', () => {
      if (currentAssetPair === 'NDX') return;
      if (tsChartMode !== 'ts') {
        tsChartMode = 'ts';
        showFwdVolOnChart = true;
      } else {
        showFwdVolOnChart = !showFwdVolOnChart;
      }
      applyTsModeUpdate();
    });
  }
  if (stripFwdVol) {
    stripFwdVol.addEventListener('click', () => {
      if (currentAssetPair === 'NDX') return;
      if (tsChartMode !== 'ts') {
        tsChartMode = 'ts';
        showFwdVolOnChart = true;
      } else {
        showFwdVolOnChart = !showFwdVolOnChart;
      }
      applyTsModeUpdate();
    });
  }
  if (stripVix1d) {
    stripVix1d.addEventListener('click', () => {
      if (currentAssetPair === 'NDX') return;
      if (tsChartMode !== 'ts') {
        tsChartMode = 'ts';
        showVix1dOnChart = true;
      } else {
        showVix1dOnChart = !showVix1dOnChart;
      }
      applyTsModeUpdate();
    });
  }
  if (stripVix9d) {
    stripVix9d.addEventListener('click', () => {
      if (currentAssetPair === 'NDX') return;
      if (tsChartMode !== 'ts') {
        tsChartMode = 'ts';
        showVix9dOnChart = true;
      } else {
        showVix9dOnChart = !showVix9dOnChart;
      }
      applyTsModeUpdate();
    });
  }
  if (stripVvix) {
    stripVvix.addEventListener('click', () => {
      if (currentAssetPair === 'NDX') return;
      tsChartMode = (tsChartMode === 'vvix') ? 'ts' : 'vvix';
      applyTsModeUpdate();
    });
  }
}

function getChartLayoutHeight(chartId, defaultHeight = 510) {
  const el = document.getElementById(chartId);
  if (el && el.closest('.chart-card-fullscreen')) {
    const h = Math.floor(el.getBoundingClientRect().height);
    if (h > 200) return h;
  }
  return defaultHeight;
}

function setupChartFullscreenButtons() {
  const FS_ICON_EXPAND = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6 2H2v4M10 2h4v4M6 14H2v-4M10 14h4v-4"/></svg>';
  const FS_ICON_COLLAPSE = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M2 6h4V2M14 6h-4V2M2 10h4v4M14 10h-4v4"/></svg>';
  const backdrop = document.getElementById('chart-fullscreen-backdrop');
  let activeFs = null;

  const resizeChartSafe = (chartId, fsTransition = null, nextUiRev = null) => {
    if (chartId === 'prob-smile-chart,prob-pdf-chart' || chartId === 'prob-smile-chart' || chartId === 'prob-pdf-chart') {
      const runProbResize = () => {
        if (window.OvervixProbDist && typeof window.OvervixProbDist.resize === 'function') {
          window.OvervixProbDist.resize();
        }
      };
      requestAnimationFrame(() => {
        runProbResize();
        setTimeout(runProbResize, 120);
      });
      return;
    }
    if (chartId && chartId.includes('eq-ribbon-')) {
      const runRibbonResize = () => {
        if (window.OvervixEqRibbon && typeof window.OvervixEqRibbon.resize === 'function') {
          window.OvervixEqRibbon.resize();
        }
      };
      requestAnimationFrame(() => {
        runRibbonResize();
        setTimeout(runRibbonResize, 120);
      });
      return;
    }
    if (chartId && chartId.includes(',')) {
      chartId.split(',').map((s) => s.trim()).filter(Boolean).forEach((subId) => {
        resizeChartSafe(subId, fsTransition, nextUiRev);
      });
      return;
    }
    const el = document.getElementById(chartId);
    if (!el || typeof Plotly === 'undefined') return;
    if (el._crosshairV) el._crosshairV.style.display = 'none';
    if (el._crosshairH) el._crosshairH.style.display = 'none';
    if (el._fsResizeTimer) {
      clearTimeout(el._fsResizeTimer);
      el._fsResizeTimer = null;
    }
    if (el._fsResizeRaf) {
      cancelAnimationFrame(el._fsResizeRaf);
      el._fsResizeRaf = null;
    }

    const doResize = () => {
      try {
        void el.offsetWidth;
        const isSliderChart = FS_RANGESLIDER_CHARTS.has(chartId);
        const updateObj = {};

        if (chartId === 'correlation-chart' || chartId === 'fair-vix-chart') {
          updateObj.autosize = true;
          updateObj.width = null;
          updateObj.height = getChartLayoutHeight(chartId, 510);
        }

        if (isSliderChart && fsTransition) {
          const xProps = getFullscreenRangesliderXAxisProps(chartId);
          updateObj['xaxis.fixedrange'] = xProps.fixedrange;
          updateObj['xaxis.rangeslider'] = xProps.rangeslider;
        }

        if (fsTransition === 'enter' || fsTransition === 'exit') {
          if (nextUiRev) {
            updateObj.uirevision = nextUiRev;
          }
          const defReset = el._defaultZoomReset;
          if (defReset && Array.isArray(defReset.xRange) && defReset.xRange.length === 2) {
            updateObj['xaxis.range'] = [...defReset.xRange];
            updateObj['xaxis.autorange'] = false;
          } else {
            updateObj['xaxis.autorange'] = true;
          }
          if (defReset && Array.isArray(defReset.yRange) && defReset.yRange.length === 2) {
            updateObj['yaxis.range'] = [...defReset.yRange];
            updateObj['yaxis.autorange'] = false;
          } else {
            const fl = el._fullLayout || {};
            ['yaxis', 'yaxis2', 'yaxis3'].forEach((ax) => {
              if (fl[ax] && !fl[ax].fixedrange) {
                updateObj[`${ax}.autorange`] = true;
              }
            });
          }
        }

        const finishResize = () => {
          if (chartId !== 'correlation-chart' && chartId !== 'fair-vix-chart') {
            try { Plotly.Plots.resize(el); } catch (e) {}
          }
        };
        if (Object.keys(updateObj).length > 0) {
          Promise.resolve(Plotly.relayout(el, updateObj)).then(finishResize).catch(finishResize);
        } else {
          finishResize();
        }
      } catch (err) {
        console.warn('[Fullscreen] Plotly resize warning:', err);
      }
    };

    el._fsResizeRaf = requestAnimationFrame(() => {
      el._fsResizeRaf = null;
      doResize();
    });
    el._fsResizeTimer = setTimeout(() => {
      el._fsResizeTimer = null;
      const svg = el.querySelector('svg.main-svg');
      const rect = el.getBoundingClientRect();
      if (!svg || !rect.width || !rect.height) return;
      const svgW = parseFloat(svg.getAttribute('width') || '0');
      const svgH = parseFloat(svg.getAttribute('height') || '0');
      if (Math.abs(svgW - rect.width) > 4 || Math.abs(svgH - rect.height) > 4) {
        doResize();
      }
    }, 120);
  };

  const exitChartFullscreen = () => {
    if (!activeFs) return;
    const { cardEl, chartId, btnEl } = activeFs;
    activeFs = null;
    if (cardEl) cardEl.classList.remove('chart-card-fullscreen');
    if (backdrop) backdrop.classList.add('hidden');
    document.body.style.overflow = '';
    if (btnEl) {
      btnEl.innerHTML = FS_ICON_EXPAND;
      btnEl.title = 'Fullscreen';
      btnEl.classList.remove('text-cyan-300', 'bg-slate-800/80', 'border-slate-700/80');
    }
    const nextUiRev = bumpChartFsZoomEpoch(chartId);
    resizeChartSafe(chartId, 'exit', nextUiRev);
  };

  const enterChartFullscreen = (cardEl, chartId, btnEl) => {
    if (!cardEl || !chartId) return;
    if (activeFs) {
      if (activeFs.cardEl === cardEl) {
        exitChartFullscreen();
        return;
      }
      exitChartFullscreen();
    }
    cardEl.classList.add('chart-card-fullscreen');
    if (backdrop) backdrop.classList.remove('hidden');
    document.body.style.overflow = 'hidden';
    if (btnEl) {
      btnEl.innerHTML = FS_ICON_COLLAPSE;
      btnEl.title = 'Exit Fullscreen (ESC)';
      btnEl.classList.add('text-cyan-300', 'bg-slate-800/80', 'border-slate-700/80');
    }
    activeFs = { cardEl, chartId, btnEl };
    const nextUiRev = bumpChartFsZoomEpoch(chartId);
    resizeChartSafe(chartId, 'enter', nextUiRev);
  };

  document.querySelectorAll('.btn-chart-fs').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const cardId = btn.getAttribute('data-fs-card');
      const chartId = btn.getAttribute('data-fs-chart');
      const cardEl = cardId ? document.getElementById(cardId) : btn.closest('div[class*="rounded-xl"]');
      enterChartFullscreen(cardEl, chartId, btn);
    });
  });

  if (backdrop) {
    backdrop.addEventListener('click', exitChartFullscreen);
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && activeFs) {
      exitChartFullscreen();
    }
  });

  window.addEventListener('resize', () => {
    if (activeFs) {
      resizeChartSafe(activeFs.chartId);
    }
  });
}

// ==============================================================================
// SPX OPTIONS TERM STRUCTURE & FORWARD IMPLIED VOLATILITY (FIV) CHART
// ==============================================================================
function _addIsoDays(isoDateStr, days) {
  const parts = String(isoDateStr || '').split('-').map(Number);
  if (parts.length !== 3 || parts.some(isNaN)) return isoDateStr;
  const d = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + days));
  return d.toISOString().slice(0, 10);
}

function _computeUsNyseHolidaysForRange(startIso, endIso) {
  const sYr = Number(String(startIso || '').slice(0, 4)) || new Date().getUTCFullYear();
  const eYr = Number(String(endIso || '').slice(0, 4)) || (sYr + 1);
  const out = new Set();
  const fmt = (d) => d.toISOString().slice(0, 10);
  const obs = (yr, mo, dy) => {
    const d = new Date(Date.UTC(yr, mo - 1, dy));
    if (d.getUTCDay() === 6) return new Date(Date.UTC(yr, mo - 1, dy - 1));
    if (d.getUTCDay() === 0) return new Date(Date.UTC(yr, mo - 1, dy + 1));
    return d;
  };
  const nth = (yr, mo, wd, n) => {
    const first = new Date(Date.UTC(yr, mo - 1, 1));
    const offset = (wd - first.getUTCDay() + 7) % 7;
    return new Date(Date.UTC(yr, mo - 1, 1 + offset + 7 * (n - 1)));
  };
  const lastWd = (yr, mo, wd) => {
    const last = new Date(Date.UTC(yr, mo, 0));
    const offset = (last.getUTCDay() - wd + 7) % 7;
    return new Date(Date.UTC(yr, mo, 0 - offset));
  };
  const goodFri = (yr) => {
    const a = yr % 19, b = Math.floor(yr / 100), c = yr % 100;
    const d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25);
    const g = Math.floor((b - f + 1) / 3);
    const h = (19 * a + b - d - g + 15) % 30;
    const i = Math.floor(c / 4), k = c % 4;
    const l = (32 + 2 * e + 2 * i - h - k) % 7;
    const m = Math.floor((a + 11 * h + 22 * l) / 451);
    const mo = Math.floor((h + l - 7 * m + 114) / 31);
    const dy = ((h + l - 7 * m + 114) % 31) + 1;
    return new Date(Date.UTC(yr, mo - 1, dy - 2));
  };
  for (let yr = sYr - 1; yr <= eYr + 1; yr += 1) {
    [
      obs(yr, 1, 1),          // New Year's Day
      nth(yr, 1, 1, 3),       // MLK Jr. Day (3rd Mon Jan)
      nth(yr, 2, 1, 3),       // Presidents' Day (3rd Mon Feb)
      goodFri(yr),            // Good Friday
      lastWd(yr, 5, 1),       // Memorial Day (last Mon May)
      obs(yr, 6, 19),         // Juneteenth
      obs(yr, 7, 4),          // Independence Day
      nth(yr, 9, 1, 1),       // Labor Day (1st Mon Sep)
      nth(yr, 11, 4, 4),      // Thanksgiving (4th Thu Nov)
      obs(yr, 12, 25),        // Christmas
    ].forEach((dt) => {
      if (dt.getUTCDay() >= 1 && dt.getUTCDay() <= 5) {
        const s = fmt(dt);
        if ((!startIso || s >= startIso) && (!endIso || s <= endIso)) out.add(s);
      }
    });
  }
  return Array.from(out).sort();
}

function renderCustomMacroEventsList(customEvents) {
  const listEl = document.getElementById('optts-custom-events-list');
  if (!listEl) return;
  const items = Array.isArray(customEvents) ? customEvents : [];
  if (!items.length) {
    listEl.innerHTML = '<div class="text-slate-500 italic">No custom events added.</div>';
    return;
  }
  listEl.innerHTML = '';
  items.forEach((ev) => {
    const row = document.createElement('div');
    row.className = 'flex items-center justify-between gap-2 bg-slate-950/70 border border-slate-800/80 rounded px-2 py-1';
    const info = document.createElement('div');
    info.className = 'min-w-0 truncate';
    const shortSpan = document.createElement('span');
    shortSpan.className = 'font-mono font-bold text-amber-300 mr-1';
    shortSpan.textContent = ev.short || ev.label;
    const dateSpan = document.createElement('span');
    dateSpan.className = 'font-mono text-slate-400 mr-1.5';
    dateSpan.textContent = ev.date;
    const lblSpan = document.createElement('span');
    lblSpan.className = 'text-slate-300';
    lblSpan.textContent = ev.label;
    info.appendChild(shortSpan);
    info.appendChild(dateSpan);
    info.appendChild(lblSpan);

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'text-slate-400 hover:text-rose-400 font-bold px-1 cursor-pointer flex-shrink-0';
    delBtn.textContent = '✕';
    delBtn.title = 'Delete event';
    delBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        const resp = await fetch(`/api/macro-events/${encodeURIComponent(ev.id)}`, { method: 'DELETE' });
        if (resp.ok) {
          optTsData = await resp.json();
          renderCustomMacroEventsList(optTsData.custom_events);
          updateOptTermStructureHUD();
          renderOptTermStructureChart();
        }
      } catch (err) {
        console.warn('[SPX Term Structure] Delete event failed:', err);
      }
    });

    row.appendChild(info);
    row.appendChild(delBtn);
    listEl.appendChild(row);
  });
}

function updateOptTermStructureHUD() {
  const snap = optTsData && optTsData.snapshot;
  const asofEl = document.getElementById('opt-ts-asof-pill');
  const basisEl = document.getElementById('opt-ts-basis-pill');
  const spotEl = document.getElementById('optts-hud-spot');
  const countEl = document.getElementById('optts-hud-count');
  const frontEl = document.getElementById('optts-hud-front');
  const d30El = document.getElementById('optts-hud-30d');
  const d90El = document.getElementById('optts-hud-90d');
  const slopeEl = document.getElementById('optts-hud-slope');
  const peakEl = document.getElementById('optts-hud-peak');

  if (basisEl) {
    basisEl.textContent = 'Variance-Time';
  }

  if (!snap || !Array.isArray(snap.points) || !snap.points.length) {
    if (asofEl) {
      asofEl.textContent = (optTsData && optTsData.is_refreshing)
        ? 'Fetching IBKR Chain...'
        : ((optTsData && optTsData.last_error) ? 'Snapshot Unavailable' : 'Awaiting Snapshot');
    }
    if (peakEl && optTsData && optTsData.last_error) {
      peakEl.textContent = optTsData.last_error;
      peakEl.className = 'text-amber-400';
    }
    return;
  }

  const sum = snap.summary || {};
  const zeroPt = optTsShow0Dte
    ? snap.points.find((p) => p && Number(p.dte_days) === 0)
    : null;
  const frontVal = zeroPt
    ? ((typeof zeroPt.atm_iv_var === 'number') ? zeroPt.atm_iv_var : zeroPt.atm_iv)
    : sum.front_iv;
  const d30Val = sum.iv_30d;
  const d90Val = sum.iv_90d;
  const slopeVal = (zeroPt && typeof d90Val === 'number' && typeof frontVal === 'number')
    ? (d90Val - frontVal)
    : sum.slope_front_90d;
  const expCountVal = zeroPt ? snap.points.length : ((sum.expiry_count != null) ? sum.expiry_count : snap.points.length);

  if (asofEl) {
    asofEl.textContent = snap.as_of_label || snap.as_of_et || snap.session_date || 'Live Snapshot';
  }
  if (spotEl) {
    if (typeof snap.spot === 'number') {
      const srcTag = (snap.spot_source === 'GTH_SYN_SPX')
        ? ' (GTH)'
        : ((snap.spot_source === 'OPT_UND_PRICE') ? ' (Fwd)' : '');
      spotEl.textContent = `${snap.spot.toFixed(2)}${srcTag}`;
      spotEl.title = `Anchor spot source: ${snap.spot_source || 'SPX'}`;
    } else {
      spotEl.textContent = '----.--';
      spotEl.title = '';
    }
  }
  if (countEl) countEl.textContent = `${expCountVal}`;
  if (frontEl) frontEl.textContent = (typeof frontVal === 'number') ? `${frontVal.toFixed(2)}%` : '--.--%';
  if (d30El) d30El.textContent = (typeof d30Val === 'number') ? `${d30Val.toFixed(2)}%` : '--.--%';
  if (d90El) d90El.textContent = (typeof d90Val === 'number') ? `${d90Val.toFixed(2)}%` : '--.--%';
  if (slopeEl) {
    if (typeof slopeVal === 'number') {
      const sVal = slopeVal;
      slopeEl.textContent = `${sVal >= 0 ? '+' : ''}${sVal.toFixed(2)} pts`;
      slopeEl.className = sVal < 0 ? 'text-rose-400 font-bold' : 'text-emerald-400 font-bold';
    } else {
      slopeEl.textContent = '-.-- pts';
      slopeEl.className = 'text-slate-200';
    }
  }

  if (peakEl) {
    const pk = sum.peak_fiv || sum.peak_fiv_cal;
    if (pk && typeof pk.fiv === 'number') {
      const evNames = (pk.events || []).filter(Boolean).slice(0, 2).join(', ');
      const mvStr = (typeof pk.fwd_move_pct === 'number' && typeof pk.fwd_move_pts === 'number')
        ? ` (±${pk.fwd_move_pct.toFixed(2)}% / ±${pk.fwd_move_pts.toFixed(0)} pts)`
        : '';
      const evSuffix = evNames ? ` [${evNames}]` : '';
      peakEl.textContent = `${pk.iso_date}: ${pk.fiv.toFixed(2)}%${mvStr}${evSuffix}`;
      peakEl.title = (typeof pk.event_move_pct === 'number' && typeof pk.event_move_pts === 'number')
        ? `Pure Catalyst Jump (ex-base drift): ±${pk.event_move_pct.toFixed(2)}% (±${pk.event_move_pts.toFixed(0)} pts)`
        : '';
      peakEl.className = 'text-amber-300 font-bold';
    } else {
      peakEl.textContent = '--';
      peakEl.className = 'text-slate-400';
    }
  }
}

function _computeOptTsY2Scale(maxMove) {
  const safeMax = (typeof maxMove === 'number' && Number.isFinite(maxMove) && maxMove > 0) ? maxMove : 1.0;
  const step = safeMax <= 1.0 ? 0.25 : (safeMax <= 2.2 ? 0.5 : (safeMax <= 4.5 ? 1.0 : 2.0));
  const topMult = Math.max(1, Math.ceil(safeMax / step));
  const tickvals = [];
  const ticktext = [];
  const decimals = step < 0.5 ? 2 : 1;
  for (let k = 1; k <= topMult; k += 1) {
    const val = Number((k * step).toFixed(4));
    tickvals.push(val);
    ticktext.push(`±${val.toFixed(decimals)}%`);
  }
  const topTick = tickvals[tickvals.length - 1] || safeMax;
  const y2Max = Number(Math.max(safeMax * 2.9, topTick * 2.6).toFixed(4));
  return { range: [0, y2Max], tickvals, ticktext, y2Max };
}

function renderOptTermStructureChart() {
  const chartEl = document.getElementById('opt-term-structure-chart');
  if (!chartEl || typeof Plotly === 'undefined') return;
  if (currentAssetPair === 'NDX') return;

  const snap = optTsData && optTsData.snapshot;
  const prevSnap = optTsData && optTsData.prev_close;
  const allEvents = Array.isArray(optTsData && optTsData.events) ? optTsData.events : [];

  if (!snap || !Array.isArray(snap.points) || !snap.points.length) {
    const msg = (optTsData && optTsData.is_refreshing)
      ? 'Fetching SPX / SPXW Option Term Structure across listed expirations...'
      : ((optTsData && optTsData.last_error) || 'No SPX option term structure snapshot available yet. Click Refresh.');
    Plotly.newPlot(chartEl, [], {
      paper_bgcolor: 'rgba(0,0,0,0)',
      plot_bgcolor: 'rgba(11, 18, 32, 0.45)',
      annotations: [{
        xref: 'paper', yref: 'paper', x: 0.5, y: 0.5,
        text: msg, showarrow: false,
        font: { color: '#94a3b8', size: 13 }
      }],
      xaxis: { visible: false },
      yaxis: { visible: false },
      margin: { t: 20, b: 20, l: 20, r: 20 },
    }, { responsive: true, displayModeBar: false });
    return;
  }

  const nonZeroPts = optTsShow0Dte ? snap.points : snap.points.filter((p) => p && Number(p.dte_days) >= 1);
  const points = nonZeroPts.length ? nonZeroPts : snap.points;
  const atmKey = 'atm_iv_var';
  const fivKey = 'fiv_var';
  const basisTitle = 'Forward IV (FIV)';
  const atmTitle = 'ATM IV';

  // Map previous close points by iso_date for delta comparison + optional dashed overlay
  const firstExp = points[0].iso_date;
  const lastExp = points[points.length - 1].iso_date;
  const prevByDate = new Map();
  const prevRawPts = (prevSnap && Array.isArray(prevSnap.points)) ? prevSnap.points : [];
  prevRawPts.forEach((p) => {
    if (p && p.iso_date) prevByDate.set(p.iso_date, p);
  });
  const prevPlotPts = prevRawPts.filter((p) => p && p.iso_date && p.iso_date >= firstExp && p.iso_date <= lastExp);

  const holidayVals = (Array.isArray(optTsData && optTsData.holidays) && optTsData.holidays.length)
    ? optTsData.holidays
    : _computeUsNyseHolidaysForRange(_addIsoDays(firstExp, -5), _addIsoDays(lastExp, 5));
  const holidaySet = new Set(holidayVals);
  const _countPrevRangebreakDays = (isoStr) => {
    let count = 0;
    let cur = _addIsoDays(isoStr, -1);
    for (let step = 0; step < 10; step += 1) {
      const parts = String(cur || '').split('-').map(Number);
      if (parts.length !== 3 || parts.some(isNaN)) break;
      const wd = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2])).getUTCDay();
      if (wd === 0 || wd === 6 || holidaySet.has(cur)) {
        count += 1;
        cur = _addIsoDays(cur, -1);
      } else {
        break;
      }
    }
    return count;
  };

  const snapByIso = new Map();
  snap.points.forEach((pt) => {
    if (pt && pt.iso_date) snapByIso.set(pt.iso_date, pt);
  });
  const EFF_DAYS_PER_YEAR = 261.06;

  const xDates = [];
  const yAtm = [];
  const yFiv = [];
  const yBase = [];
  const atmHoverCustom = [];
  const fivHoverCustom = [];

  let fwdBarRegime = 'daily';
  const fwdBarX = [];
  const fwdBaseMove = [];
  const fwdCatLift = [];
  const fwdBaseFillColors = [];
  const fwdBaseLineColors = [];
  const fwdBasePatternShapes = [];
  const fwdBarWidths = [];
  const fwdBarOffsets = [];
  const fwdBarMeta = [];
  let maxFwdMove = 0;
  let lastDailyBarIso = null;
  let firstWeeklyBarIso = null;
  const DAY_MS = 86400000;
  const HALF_DAILY_BAR_MS = 7 * 3600 * 1000;
  const HALF_WEEKLY_BAR_MS = 15 * 3600 * 1000;

  points.forEach((p) => {
    const atmVal = (typeof p[atmKey] === 'number') ? p[atmKey] : p.atm_iv;
    const baseVal = (typeof p.base_iv_var === 'number') ? p.base_iv_var : null;
    const prevP = prevByDate.get(p.iso_date);
    const prevAtmVal = prevP ? ((typeof prevP[atmKey] === 'number') ? prevP[atmKey] : prevP.atm_iv) : null;
    const atmDelta = (typeof prevAtmVal === 'number')
      ? `${(atmVal - prevAtmVal) >= 0 ? '+' : ''}${(atmVal - prevAtmVal).toFixed(2)} vs Prev`
      : '—';
    const quoteStr = (typeof p.mid === 'number')
      ? `$${p.mid.toFixed(2)}${(p.bid != null && p.ask != null) ? ` ($${p.bid.toFixed(1)}–$${p.ask.toFixed(1)})` : ''}`
      : '—';
    const totMvStr = (typeof p.total_move_pct === 'number')
      ? `±${p.total_move_pct.toFixed(2)}%${p.total_move_pts != null ? ` (±${p.total_move_pts.toFixed(0)} pts)` : ''}`
      : '—';
    const fwdMvStr = (typeof p.fwd_move_pct === 'number')
      ? `±${p.fwd_move_pct.toFixed(2)}%${p.fwd_move_pts != null ? ` (±${p.fwd_move_pts.toFixed(0)} pts)` : ''}`
      : '—';
    const fivVal = (typeof p[fivKey] === 'number') ? p[fivKey] : ((typeof p.fiv_trd === 'number') ? p.fiv_trd : p.fiv_cal);
    const fivStr = (fivVal != null) ? `${fivVal.toFixed(2)}%` : '—';
    const baseStr = (baseVal != null) ? `${baseVal.toFixed(2)}%` : '—';
    const catJumpStr = (typeof p.event_move_pct === 'number' && p.event_move_pct > 0)
      ? `±${p.event_move_pct.toFixed(2)}%${p.event_move_pts != null ? ` (±${p.event_move_pts.toFixed(0)} pts)` : ''}`
      : '— (Non-event / Flat)';
    const filteredIntervalEvs = (p.interval_events || []).filter(Boolean);
    const evStr = filteredIntervalEvs.length
      ? filteredIntervalEvs.map((ev) => ev.label || ev.short).join(' · ')
      : 'None in interval';

    const strikeLabel = (Array.isArray(p.bracket_strikes) && p.bracket_strikes.length === 2 && typeof p.forward_price === 'number')
      ? `Fwd ${p.forward_price.toFixed(1)} (${Math.round(p.bracket_strikes[0])}/${Math.round(p.bracket_strikes[1])}C)`
      : `${Math.round(p.atm_strike)}C`;

    let intervalLabel = 'First expiry';
    if (p.prev_exp_iso) {
      const prevExpPt = snapByIso.get(p.prev_exp_iso);
      let dtCalDays = null;
      if (typeof p.dt_cal_days === 'number' && Number.isFinite(p.dt_cal_days) && p.dt_cal_days > 0) {
        dtCalDays = p.dt_cal_days;
      } else if (
        prevExpPt &&
        typeof p.t_cal === 'number' && Number.isFinite(p.t_cal) &&
        typeof prevExpPt.t_cal === 'number' && Number.isFinite(prevExpPt.t_cal) &&
        p.t_cal > prevExpPt.t_cal
      ) {
        dtCalDays = (p.t_cal - prevExpPt.t_cal) * 365.0;
      }

      let dtVarDays = null;
      if (typeof p.dt_var_days === 'number' && Number.isFinite(p.dt_var_days) && p.dt_var_days > 0) {
        dtVarDays = p.dt_var_days;
      } else if (
        prevExpPt &&
        typeof p.t_var === 'number' && Number.isFinite(p.t_var) &&
        typeof prevExpPt.t_var === 'number' && Number.isFinite(prevExpPt.t_var) &&
        p.t_var > prevExpPt.t_var
      ) {
        dtVarDays = (p.t_var - prevExpPt.t_var) * EFF_DAYS_PER_YEAR;
      }

      const calTxt = (dtCalDays != null)
        ? (Math.abs(dtCalDays - Math.round(dtCalDays)) < 0.06 ? `${Math.round(dtCalDays)}d` : `${dtCalDays.toFixed(1)}d`)
        : null;
      const varTxt = (dtVarDays != null) ? `${dtVarDays.toFixed(2)}v` : null;
      if (calTxt && varTxt) {
        intervalLabel = `${p.prev_exp_iso} → ${p.iso_date} · ${calTxt} / ${varTxt}`;
      } else if (calTxt || varTxt) {
        intervalLabel = `${p.prev_exp_iso} → ${p.iso_date} · ${calTxt || varTxt}`;
      } else {
        intervalLabel = `${p.prev_exp_iso} → ${p.iso_date}`;
      }

      let dtTrdDays = null;
      if (
        prevExpPt &&
        typeof p.t_trd === 'number' && Number.isFinite(p.t_trd) &&
        typeof prevExpPt.t_trd === 'number' && Number.isFinite(prevExpPt.t_trd) &&
        p.t_trd > prevExpPt.t_trd
      ) {
        dtTrdDays = (p.t_trd - prevExpPt.t_trd) * 252.0;
      }

      const dteNum = Number(p.dte_days);
      if (fwdBarRegime === 'daily') {
        const isWeeklySwitch = (dtTrdDays != null)
          ? ((dteNum > 30 && dtTrdDays > 1.5) || dtTrdDays > 2.5)
          : ((dteNum > 30 && dtCalDays != null && dtCalDays > 4.5) || (dtCalDays != null && dtCalDays > 5.5));
        if (isWeeklySwitch) {
          fwdBarRegime = 'weekly';
        }
      }
      if (fwdBarRegime === 'weekly') {
        const isBeyondWeekly = (dtTrdDays != null && dtTrdDays > 6.5) || (dtCalDays != null && dtCalDays > 8.5);
        if (isBeyondWeekly) {
          fwdBarRegime = 'done';
        }
      }

      if (fwdBarRegime !== 'done' && typeof p.fwd_move_pct === 'number' && Number.isFinite(p.fwd_move_pct) && p.fwd_move_pct > 0) {
        const fwdMv = p.fwd_move_pct;
        const evMv = (typeof p.event_move_pct === 'number' && Number.isFinite(p.event_move_pct) && p.event_move_pct > 0)
          ? Math.min(p.event_move_pct, fwdMv)
          : 0;
        const baseMv = evMv > 0 ? Math.sqrt(Math.max(0, fwdMv * fwdMv - evMv * evMv)) : fwdMv;
        const catLift = Math.max(0, fwdMv - baseMv);
        const isWeeklyBar = (fwdBarRegime === 'weekly');
        const isMultiDayGap = (dtCalDays != null && dtCalDays > 1.5) || (dtTrdDays != null && dtTrdDays > 1.5);
        const isShortWeek = isWeeklyBar && (dtTrdDays != null && dtTrdDays < 4.5);
        const isShortDay = !isWeeklyBar && (dtVarDays != null && dtVarDays < 0.85);
        const halfBarMs = (isWeeklyBar && (dtTrdDays == null || dtTrdDays > 1.5)) ? HALF_WEEKLY_BAR_MS : HALF_DAILY_BAR_MS;
        const prevBreakDays = _countPrevRangebreakDays(p.iso_date);

        if (!isWeeklyBar) {
          lastDailyBarIso = p.iso_date;
        } else if (!firstWeeklyBarIso) {
          firstWeeklyBarIso = p.iso_date;
        }

        fwdBarX.push(p.iso_date);
        fwdBaseMove.push(Number(baseMv.toFixed(3)));
        fwdCatLift.push(catLift > 0 ? Number(catLift.toFixed(3)) : null);
        if (isWeeklyBar) {
          if (isShortWeek) {
            fwdBaseFillColors.push('rgba(56, 189, 248, 0.11)');
            fwdBaseLineColors.push('rgba(56, 189, 248, 0.34)');
            fwdBasePatternShapes.push('/');
          } else {
            fwdBaseFillColors.push('rgba(56, 189, 248, 0.17)');
            fwdBaseLineColors.push('rgba(56, 189, 248, 0.42)');
            fwdBasePatternShapes.push('');
          }
        } else if (isMultiDayGap || isShortDay) {
          fwdBaseFillColors.push('rgba(71, 85, 105, 0.16)');
          fwdBaseLineColors.push('rgba(100, 116, 139, 0.35)');
          fwdBasePatternShapes.push('/');
        } else {
          fwdBaseFillColors.push('rgba(100, 116, 139, 0.28)');
          fwdBaseLineColors.push('rgba(148, 163, 184, 0.42)');
          fwdBasePatternShapes.push('');
        }
        fwdBarOffsets.push(-(prevBreakDays * DAY_MS + halfBarMs));
        fwdBarWidths.push(prevBreakDays * DAY_MS + 2 * halfBarMs);
        fwdBarMeta.push({ iso: p.iso_date, total: fwdMv });
        maxFwdMove = Math.max(maxFwdMove, fwdMv);
      }
    }

    const rowTuple = [
      p.dte_days,
      `${p.settlement || 'PM'} ${p.trading_class || 'SPXW'}`,
      strikeLabel,
      quoteStr,
      `${atmVal.toFixed(2)}%`,
      atmDelta,
      fivStr,
      intervalLabel,
      totMvStr,
      fwdMvStr,
      evStr,
      baseStr,
      catJumpStr,
    ];

    xDates.push(p.iso_date);
    yAtm.push(atmVal);
    yFiv.push(fivVal);
    yBase.push(baseVal);
    atmHoverCustom.push(rowTuple);
    fivHoverCustom.push(rowTuple);
  });

  const hoverTpl = (
    '<b>%{x|%Y-%m-%d}</b> (%{customdata[0]}D · %{customdata[1]})<br>' +
    'ATM Strike: <b>%{customdata[2]}</b> · Mid %{customdata[3]}<br>' +
    `${atmTitle}: <b style="color:#4de8d6">%{customdata[4]}</b> (%{customdata[5]}) · Ex-Event Base: <b style="color:#c4b5fd">%{customdata[11]}</b><br>` +
    `${basisTitle}: <b style="color:#99f6e4">%{customdata[6]}</b> (%{customdata[7]})<br>` +
    'Total Implied Move: <b>%{customdata[8]}</b><br>' +
    'Interval Fwd Move: <b style="color:#93c5fd">%{customdata[9]}</b> · Catalyst Jump: <b style="color:#facc15">%{customdata[12]}</b><br>' +
    'Catalysts: <span style="color:#e2e8f0">%{customdata[10]}</span><extra></extra>'
  );

  const hasFwdBars = optTsShowFwdMove && fwdBarX.length > 0 && maxFwdMove > 0;
  const traces = [];

  if (hasFwdBars) {
    traces.push({
      x: fwdBarX,
      y: fwdBaseMove,
      type: 'bar',
      yaxis: 'y2',
      width: fwdBarWidths,
      offset: fwdBarOffsets,
      name: 'Base Fwd Move (±%)',
      legendrank: 1001,
      marker: {
        color: fwdBaseFillColors,
        line: { color: fwdBaseLineColors, width: 0.8 },
        pattern: {
          shape: fwdBasePatternShapes,
          fgcolor: 'rgba(148, 163, 184, 0.30)',
          solidity: 0.25,
          size: 6,
        },
      },
      hoverinfo: 'skip',
    });
    if (fwdCatLift.some((v) => v != null && v > 0)) {
      traces.push({
        x: fwdBarX,
        y: fwdCatLift,
        type: 'bar',
        yaxis: 'y2',
        width: fwdBarWidths,
        offset: fwdBarOffsets,
        name: 'Catalyst Premium (±%)',
        legendrank: 1002,
        marker: {
          color: 'rgba(250, 204, 21, 0.58)',
          line: { color: 'rgba(250, 204, 21, 0.85)', width: 0.8 },
        },
        hoverinfo: 'skip',
      });
    }
  }

  const prevAtmVals = (optTsShowPrev && prevPlotPts.length)
    ? prevPlotPts
        .map((p) => (typeof p[atmKey] === 'number' ? p[atmKey] : p.atm_iv))
        .filter((v) => typeof v === 'number' && Number.isFinite(v))
    : [];

  if (optTsShowPrev && prevPlotPts.length) {
    const px = prevPlotPts.map((p) => p.iso_date);
    const pyAtm = prevPlotPts.map((p) => (typeof p[atmKey] === 'number' ? p[atmKey] : p.atm_iv));
    const pyFiv = prevPlotPts.map((p) => (typeof p[fivKey] === 'number' ? p[fivKey] : null));
    const prevLbl = `${prevSnap.session_date || 'Prev Close'}${prevSnap.is_live_rth === false ? ' GTH' : ''}`;
    traces.push({
      x: px,
      y: pyAtm,
      type: 'scatter',
      mode: 'lines',
      name: `Prev ATM IV (${prevLbl})`,
      line: { color: 'rgba(77, 232, 214, 0.55)', width: 1.7, dash: 'dot' },
      hoverinfo: 'skip',
    });
    traces.push({
      x: px,
      y: pyFiv,
      type: 'scatter',
      mode: 'lines',
      connectgaps: false,
      visible: 'legendonly',
      name: `Prev FIV (${prevLbl})`,
      line: { color: 'rgba(125, 211, 252, 0.42)', width: 1.2, dash: 'dot' },
      hoverinfo: 'skip',
    });
  }

  traces.push({
    x: xDates,
    y: yAtm,
    customdata: atmHoverCustom,
    type: 'scatter',
    mode: 'lines+markers',
    name: 'ATM IV',
    line: { color: '#4de8d6', width: 2.2 },
    marker: { color: '#4de8d6', size: 5.5, line: { color: '#0f172a', width: 0.7 } },
    hovertemplate: hoverTpl,
  });

  traces.push({
    x: xDates,
    y: yFiv,
    type: 'scatter',
    mode: 'lines+markers',
    connectgaps: false,
    name: 'Forward IV (FIV)',
    line: { color: '#5fa8a8', width: 1.5 },
    marker: { color: '#7dd3fc', size: 4.5, opacity: 0.9 },
    hoverinfo: 'skip',
  });

  if (optTsShowBase && yBase.some((v) => v != null)) {
    traces.push({
      x: xDates,
      y: yBase,
      type: 'scatter',
      mode: 'lines',
      connectgaps: true,
      name: 'Ex-Event Base IV',
      line: { color: 'rgba(167, 139, 250, 0.85)', width: 1.6, dash: 'dash' },
      hoverinfo: 'skip',
    });
  }

  // Build vertical macro event lines & bottom rotated labels
  const visibleEvents = allEvents.filter((ev) => {
    if (!ev || !ev.date) return false;
    return ev.date >= firstExp && ev.date <= lastExp;
  });

  const eventsByDate = new Map();
  visibleEvents.forEach((ev) => {
    if (!eventsByDate.has(ev.date)) eventsByDate.set(ev.date, []);
    eventsByDate.get(ev.date).push(ev);
  });

  const shapes = [];
  const annotations = [];

  Array.from(eventsByDate.entries()).sort((a, b) => a[0].localeCompare(b[0])).forEach(([dStr, evs]) => {
    const isMajor = evs.some((ev) => ev.tier === 1 || ev.is_custom);
    shapes.push({
      type: 'line',
      xref: 'x',
      yref: 'paper',
      x0: dStr,
      x1: dStr,
      y0: 0,
      y1: 1,
      line: {
        color: isMajor ? 'rgba(148, 163, 184, 0.22)' : 'rgba(148, 163, 184, 0.12)',
        width: 1,
        dash: 'dot',
      },
      layer: 'below',
    });

    if (optTsShowEventLabels) {
      const bottomText = (evs.length === 1)
        ? (evs[0].label || evs[0].short).slice(0, 32)
        : evs.slice(0, 2).map((ev) => ev.short || ev.label).join(' · ');
      annotations.push({
        xref: 'x',
        yref: 'paper',
        x: dStr,
        y: 0.015,
        text: bottomText,
        textangle: -90,
        showarrow: false,
        xanchor: 'right',
        yanchor: 'bottom',
        font: {
          size: 9.5,
          color: isMajor ? 'rgba(203, 213, 225, 0.72)' : 'rgba(148, 163, 184, 0.56)',
          family: 'ui-sans-serif, system-ui, sans-serif',
        },
      });
    }
  });

  // Peak Catalyst Callouts (+ Callouts) snapped onto the FIV curve peak for Tier-1 / Custom events
  if (optTsShowCallouts) {
    const calloutByExp = new Map();
    const peakCandidates = visibleEvents.filter((ev) => ev.tier === 1 || ev.is_custom);
    peakCandidates.forEach((ev) => {
      // Find first listed expiry >= event date that has a valid FIV value
      let targetPt = points.find((p) => p.iso_date >= ev.date && typeof p[fivKey] === 'number');
      if (!targetPt) {
        targetPt = points.find((p) => p.iso_date >= ev.date);
      }
      if (!targetPt) return;
      if (!calloutByExp.has(targetPt.iso_date)) {
        calloutByExp.set(targetPt.iso_date, { pt: targetPt, tags: [] });
      }
      const bucket = calloutByExp.get(targetPt.iso_date);
      const tag = ev.short || ev.label;
      if (!bucket.tags.includes(tag)) bucket.tags.push(tag);
    });

    const sortedCallouts = Array.from(calloutByExp.values()).sort((a, b) =>
      a.pt.iso_date.localeCompare(b.pt.iso_date)
    );
    let lastCalloutDte = -999;
    let staggerIdx = 0;

    sortedCallouts.forEach(({ pt, tags }) => {
      const yAnchor = (typeof pt[fivKey] === 'number') ? pt[fivKey] : pt.atm_iv;
      const dteDiff = pt.dte_days - lastCalloutDte;
      staggerIdx = (dteDiff <= 4) ? (staggerIdx + 1) % 2 : 0;
      lastCalloutDte = pt.dte_days;
      const ayVal = staggerIdx === 0 ? -24 : -42;

      annotations.push({
        xref: 'x',
        yref: 'y',
        x: pt.iso_date,
        y: yAnchor,
        text: tags.join('<br>'),
        showarrow: true,
        arrowhead: 0,
        arrowwidth: 1,
        arrowcolor: 'rgba(250, 204, 21, 0.40)',
        ax: 0,
        ay: ayVal,
        font: {
          size: 11,
          color: '#facc15',
          family: 'ui-sans-serif, system-ui, sans-serif',
        },
        bgcolor: 'rgba(15, 23, 42, 0.72)',
        borderpad: 2,
      });
    });
  }

  // Watermark SPX tag in top-right corner + subtle SpotGamma-style centered subtle label
  annotations.push({
    xref: 'paper',
    yref: 'paper',
    x: 0.99,
    y: 0.99,
    text: 'SPX',
    showarrow: false,
    xanchor: 'right',
    yanchor: 'top',
    font: { size: 12, color: '#2dd4bf', family: 'ui-sans-serif, system-ui, sans-serif' },
  });

  if (hasFwdBars && lastDailyBarIso && firstWeeklyBarIso) {
    const midTradingDays = [];
    let curD = _addIsoDays(lastDailyBarIso, 1);
    for (let s = 0; s < 14 && curD < firstWeeklyBarIso; s += 1) {
      const parts = curD.split('-').map(Number);
      const wd = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2])).getUTCDay();
      if (wd >= 1 && wd <= 5 && !holidaySet.has(curD)) {
        midTradingDays.push(curD);
      }
      curD = _addIsoDays(curD, 1);
    }
    const divIso = midTradingDays.length
      ? midTradingDays[Math.floor(midTradingDays.length / 2)]
      : firstWeeklyBarIso;
    shapes.push({
      type: 'line',
      xref: 'x',
      yref: 'paper',
      x0: divIso,
      x1: divIso,
      y0: 0,
      y1: 0.36,
      line: { color: 'rgba(56, 189, 248, 0.34)', width: 1, dash: 'dot' },
      layer: 'below',
    });
    annotations.push({
      xref: 'x',
      yref: 'paper',
      x: divIso,
      y: 0.365,
      text: '← Daily | Weekly →',
      showarrow: false,
      xanchor: 'center',
      yanchor: 'bottom',
      font: { size: 9, color: 'rgba(148, 163, 184, 0.78)', family: 'ui-sans-serif, system-ui, sans-serif' },
      bgcolor: 'rgba(15, 23, 42, 0.68)',
      borderpad: 2,
    });
  }

  // Compute y-axis bounds cleanly with extra headroom above highest FIV peak for yellow callouts
  const allVals = yAtm.concat(yFiv.filter((v) => v != null), optTsShowBase ? yBase.filter((v) => v != null) : [], prevAtmVals);
  const minIv = Math.min(...allVals);
  const maxIv = Math.max(...allVals);
  const ivSpan = Math.max(2.0, maxIv - minIv);
  const yMin = Math.max(0, minIv - ivSpan * (hasFwdBars ? 0.42 : 0.34));
  const yMax = maxIv + ivSpan * 0.24;

  // Default 90-day initial visible X window matching SpotGamma while preserving user's rangeslider zoom across clicks/toggles
  let prevTradingDay = _addIsoDays(firstExp, -1);
  for (let s = 0; s < 6; s += 1) {
    const parts = prevTradingDay.split('-').map(Number);
    const wd = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2])).getUTCDay();
    if (wd >= 1 && wd <= 5 && !holidaySet.has(prevTradingDay)) break;
    prevTradingDay = _addIsoDays(prevTradingDay, -1);
  }
  const defaultEndIso = _addIsoDays(firstExp, 90);
  const defaultXEnd = (defaultEndIso < lastExp) ? defaultEndIso : _addIsoDays(lastExp, 2);
  const defaultXStart = prevTradingDay;
  const existingXAxis = (chartEl._fullLayout && chartEl._fullLayout.xaxis) ? chartEl._fullLayout.xaxis : null;
  const hasExistingDateRange = Boolean(
    existingXAxis &&
    existingXAxis.type === 'date' &&
    Array.isArray(existingXAxis.range) &&
    existingXAxis.range.length === 2
  );
  const existingStartIso = hasExistingDateRange ? String(existingXAxis.range[0]).slice(0, 10) : null;
  let xRangeStart = hasExistingDateRange ? existingXAxis.range[0] : defaultXStart;
  if (hasExistingDateRange && existingStartIso) {
    if (optTsShow0Dte && existingStartIso <= _addIsoDays(firstExp, 2) && defaultXStart < existingStartIso) {
      xRangeStart = defaultXStart;
    } else if (!optTsShow0Dte && existingStartIso < defaultXStart) {
      xRangeStart = defaultXStart;
    }
  }
  const xRangeEnd = hasExistingDateRange ? existingXAxis.range[1] : defaultXEnd;

  // Highlight up to 2 selected expirations on the chart (Slot A = Cyan, Slot B = Amber)
  const slotPalette = [
    { tag: 'A', color: '#00E5FF', bg: 'rgba(8, 51, 68, 0.92)' },
    { tag: 'B', color: '#F59E0B', bg: 'rgba(69, 26, 3, 0.92)' },
  ];
  optTsSelectedSlots.forEach((slot, sIdx) => {
    const pal = slotPalette[sIdx] || slotPalette[0];
    const matchPt = points.find((p) => p && p.exp === slot.exp && (p.trading_class || 'SPXW') === (slot.trading_class || 'SPXW'))
      || points.find((p) => p && p.iso_date === slot.iso_date);
    if (!matchPt) return;
    const atmY = (typeof matchPt[atmKey] === 'number') ? matchPt[atmKey] : matchPt.atm_iv;
    shapes.push({
      type: 'line',
      xref: 'x',
      yref: 'paper',
      x0: matchPt.iso_date,
      x1: matchPt.iso_date,
      y0: 0,
      y1: 1,
      line: { color: pal.color, width: 1.6, dash: 'dash' },
      layer: 'above',
    });
    traces.push({
      x: [matchPt.iso_date],
      y: [atmY],
      type: 'scatter',
      mode: 'markers',
      showlegend: false,
      hoverinfo: 'skip',
      marker: {
        size: 13,
        color: 'rgba(0, 0, 0, 0)',
        line: { color: pal.color, width: 2.5 },
      },
    });
    annotations.push({
      xref: 'x',
      yref: 'paper',
      x: matchPt.iso_date,
      y: 0.98,
      text: `<b>${pal.tag}</b>`,
      showarrow: false,
      yanchor: 'top',
      font: { size: 10, color: pal.color, family: 'ui-monospace, monospace' },
      bgcolor: pal.bg,
      bordercolor: pal.color,
      borderwidth: 1,
      borderpad: 2,
    });
  });

  const layout = {
    paper_bgcolor: 'transparent',
    plot_bgcolor: 'transparent',
    autosize: true,
    margin: { t: 42, b: 36, l: 58, r: hasFwdBars ? 58 : 22 },
    showlegend: true,
    legend: {
      orientation: 'h',
      x: 0.5,
      y: 1.07,
      xanchor: 'center',
      yanchor: 'bottom',
      font: { color: '#cbd5e1', size: 11 },
      bgcolor: 'rgba(0,0,0,0)',
    },
    hovermode: 'x',
    clickmode: 'event',
    dragmode: false,
    hoverdistance: 50,
    hoverlabel: {
      bgcolor: 'rgba(15, 23, 42, 0.95)',
      bordercolor: '#00E5FF',
      font: { family: 'monospace', size: 11, color: '#F8FAFC' },
      align: 'left',
    },
    xaxis: {
      type: 'date',
      title: { text: 'Expiration Date', font: { color: '#94a3b8', size: 11 }, standoff: 6 },
      range: [xRangeStart, xRangeEnd],
      rangebreaks: [
        { bounds: ['sat', 'mon'] },
        ...(holidayVals.length ? [{ values: holidayVals }] : []),
      ],
      tickformat: '%Y-%m-%d',
      tickfont: { color: '#94a3b8', size: 10 },
      gridcolor: 'rgba(148, 163, 184, 0.08)',
      linecolor: 'rgba(148, 163, 184, 0.25)',
      showspikes: false,
      rangeslider: {
        visible: true,
        bgcolor: '#0b1120',
        bordercolor: '#334155',
        borderwidth: 1,
        thickness: 0.08,
      },
    },
    yaxis: {
      title: { text: 'Implied Volatility', font: { color: '#94a3b8', size: 11 } },
      range: [yMin, yMax],
      tickformat: '.2f',
      ticksuffix: '%',
      tickfont: { color: '#94a3b8', size: 10 },
      gridcolor: 'rgba(148, 163, 184, 0.10)',
      griddash: 'dot',
      linecolor: 'rgba(148, 163, 184, 0.25)',
      zeroline: false,
    },
    shapes,
    annotations,
  };

  if (hasFwdBars) {
    const visStartIso = String(xRangeStart || '').slice(0, 10);
    const visEndIso = String(xRangeEnd || '').slice(0, 10);
    let visMaxFwd = 0;
    fwdBarMeta.forEach((b) => {
      if ((!visStartIso || b.iso >= visStartIso) && (!visEndIso || b.iso <= visEndIso)) {
        if (b.total > visMaxFwd) visMaxFwd = b.total;
      }
    });
    const y2Scale = _computeOptTsY2Scale(visMaxFwd > 0 ? visMaxFwd : maxFwdMove);
    layout.barmode = 'stack';
    layout.yaxis2 = {
      title: { text: 'Fwd Move (±%)', font: { color: 'rgba(147, 197, 253, 0.80)', size: 10 } },
      overlaying: 'y',
      side: 'right',
      range: y2Scale.range,
      tickmode: 'array',
      tickvals: y2Scale.tickvals,
      ticktext: y2Scale.ticktext,
      tickfont: { color: 'rgba(148, 163, 184, 0.85)', size: 9.5 },
      showgrid: false,
      zeroline: false,
      linecolor: 'rgba(148, 163, 184, 0.20)',
      fixedrange: true,
    };
    chartEl._optTsFwdBars = fwdBarMeta;
    chartEl._optTsFwdBarsMax = maxFwdMove;
    chartEl._optTsY2Max = y2Scale.y2Max;
  } else {
    chartEl._optTsFwdBars = null;
    chartEl._optTsFwdBarsMax = 0;
    chartEl._optTsY2Max = null;
  }

  layout.uirevision = getChartUiRevision('opt-term-structure-chart', 'optts');
  chartEl._defaultZoomReset = { xRange: [defaultXStart, defaultXEnd], yRange: [yMin, yMax] };
  Plotly.react(chartEl, traces, layout, {
    responsive: true,
    displayModeBar: false,
  }).then(() => {
    attachDualPaneCrosshair('opt-term-structure-chart', 'rgba(0, 229, 255, 0.35)');
    if (typeof chartEl.removeAllListeners === 'function') {
      chartEl.removeAllListeners('plotly_click');
      chartEl.removeAllListeners('plotly_relayout');
    }
    chartEl.on('plotly_click', (ev) => {
      if (!ev || !Array.isArray(ev.points) || !ev.points.length) return;
      const clickedX = String(ev.points[0].x || '').slice(0, 10);
      const curSnap = optTsData && optTsData.snapshot;
      const curPts = (curSnap && Array.isArray(curSnap.points)) ? curSnap.points : [];
      const targetPt = curPts.find((p) => p && p.iso_date === clickedX);
      if (targetPt) {
        toggleOptTsSkewSelection(targetPt);
      }
    });
    chartEl.on('plotly_relayout', (ev) => {
      if (!ev || !chartEl._optTsFwdBars || !chartEl._optTsFwdBars.length) return;
      const hasXRangeChange = (
        ev['xaxis.range[0]'] !== undefined ||
        ev['xaxis.range[1]'] !== undefined ||
        Array.isArray(ev['xaxis.range']) ||
        ev['xaxis.autorange'] !== undefined
      );
      if (!hasXRangeChange) return;
      const flX = (chartEl._fullLayout && chartEl._fullLayout.xaxis && Array.isArray(chartEl._fullLayout.xaxis.range))
        ? chartEl._fullLayout.xaxis.range
        : null;
      const r0 = ev['xaxis.range[0]'] ?? (Array.isArray(ev['xaxis.range']) ? ev['xaxis.range'][0] : (flX ? flX[0] : null));
      const r1 = ev['xaxis.range[1]'] ?? (Array.isArray(ev['xaxis.range']) ? ev['xaxis.range'][1] : (flX ? flX[1] : null));
      const sIso = r0 ? String(r0).slice(0, 10) : '';
      const eIso = r1 ? String(r1).slice(0, 10) : '';
      let visMax = 0;
      chartEl._optTsFwdBars.forEach((b) => {
        if ((!sIso || b.iso >= sIso) && (!eIso || b.iso <= eIso)) {
          if (b.total > visMax) visMax = b.total;
        }
      });
      const nextScale = _computeOptTsY2Scale(visMax > 0 ? visMax : chartEl._optTsFwdBarsMax);
      if (Math.abs((chartEl._optTsY2Max || 0) - nextScale.y2Max) > 1e-4) {
        chartEl._optTsY2Max = nextScale.y2Max;
        Plotly.relayout(chartEl, {
          'yaxis2.range': nextScale.range,
          'yaxis2.tickvals': nextScale.tickvals,
          'yaxis2.ticktext': nextScale.ticktext,
        });
      }
    });
  });
}

function _escOptTsHtml(val) {
  return String(val == null ? '' : val)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function _resizeOptTsChartIfFullscreen() {
  const chartEl = document.getElementById('opt-term-structure-chart');
  if (chartEl && typeof Plotly !== 'undefined' && isChartInFullscreen('opt-term-structure-chart')) {
    requestAnimationFrame(() => {
      try {
        Plotly.Plots.resize(chartEl);
      } catch (e) {}
    });
  }
}

function toggleOptTsSkewSelection(pt) {
  if (!pt || !pt.exp) return;
  const tc = pt.trading_class || 'SPXW';
  const key = `${pt.exp}_${tc}`;
  const existingIdx = optTsSelectedSlots.findIndex((s) => s.key === key);
  if (existingIdx !== -1) {
    optTsSelectedSlots.splice(existingIdx, 1);
    renderOptTermStructureChart();
    renderOptTsSkewPanel();
    _resizeOptTsChartIfFullscreen();
    return;
  }

  const slot = {
    key,
    exp: pt.exp,
    trading_class: tc,
    iso_date: pt.iso_date,
    dte_days: pt.dte_days,
    settlement: pt.settlement || (tc === 'SPX' ? 'AM' : 'PM'),
    pt,
    loading: true,
    error: null,
    data: null,
    reqSeq: ++optTsSkewSeqCounter,
  };
  if (optTsSelectedSlots.length >= 2) {
    optTsSelectedSlots.shift();
  }
  optTsSelectedSlots.push(slot);
  renderOptTermStructureChart();
  renderOptTsSkewPanel();
  _resizeOptTsChartIfFullscreen();
  fetchOptTsSkewSlot(slot, false);
}

function removeOptTsSkewSlot(key) {
  const idx = optTsSelectedSlots.findIndex((s) => s.key === key);
  if (idx === -1) return;
  optTsSelectedSlots.splice(idx, 1);
  renderOptTermStructureChart();
  renderOptTsSkewPanel();
  _resizeOptTsChartIfFullscreen();
}

function clearOptTsSkewSelections() {
  if (!optTsSelectedSlots.length) return;
  optTsSelectedSlots = [];
  renderOptTermStructureChart();
  renderOptTsSkewPanel();
  _resizeOptTsChartIfFullscreen();
}

async function fetchOptTsSkewSlot(slot, forceRefresh = false) {
  if (!slot) return;
  const reqSeq = ++optTsSkewSeqCounter;
  slot.reqSeq = reqSeq;
  slot.loading = true;
  slot.error = null;
  renderOptTsSkewPanel();

  try {
    const params = new URLSearchParams({
      exp: String(slot.exp),
      trading_class: String(slot.trading_class || 'SPXW'),
      iso_date: String(slot.iso_date || ''),
      force: forceRefresh ? 'true' : 'false',
    });
    const resp = await fetch(`/api/term-structure/options/skew?${params.toString()}`);
    const payload = await resp.json().catch(() => ({}));
    // Ignore stale response if slot was removed or superseded
    const liveSlot = optTsSelectedSlots.find((s) => s.key === slot.key);
    if (!liveSlot || liveSlot.reqSeq !== reqSeq) return;

    liveSlot.loading = false;
    if (!resp.ok || payload.status !== 'ok' || !payload.smile) {
      liveSlot.error = payload.detail || `Failed to load 25Δ skew (${resp.status})`;
    } else {
      liveSlot.data = payload;
      liveSlot.error = null;
    }
  } catch (err) {
    const liveSlot = optTsSelectedSlots.find((s) => s.key === slot.key);
    if (!liveSlot || liveSlot.reqSeq !== reqSeq) return;
    liveSlot.loading = false;
    liveSlot.error = (err && err.message) ? err.message : 'Network error while fetching 25Δ skew.';
  }
  renderOptTsSkewPanel();
  _resizeOptTsChartIfFullscreen();
}

function _buildOptTsSkewCardHtml(slot, sIdx) {
  const pal = (sIdx === 0)
    ? { tag: 'A', border: 'border-cyan-500/50', badgeBg: 'bg-cyan-500 text-slate-950' }
    : { tag: 'B', border: 'border-amber-500/50', badgeBg: 'bg-amber-400 text-slate-950' };

  const data = slot.data || {};
  const smile = data.smile || null;
  const isoStr = data.iso_date || slot.iso_date || '--';
  const dteStr = (typeof (data.dte_days ?? slot.dte_days) === 'number') ? `${data.dte_days ?? slot.dte_days}D` : '--D';
  const classStr = `${data.settlement || slot.settlement || 'PM'} ${data.trading_class || slot.trading_class || 'SPXW'}`;
  const rawEvents = Array.isArray(data.interval_events) ? data.interval_events : ((slot.pt && slot.pt.interval_events) || []);
  const visEvents = rawEvents.filter(Boolean).slice(0, 3);
  const eventsHtml = visEvents.map((ev) =>
    `<span class="text-[9px] px-1.5 py-0.5 rounded bg-amber-950/80 text-amber-300 border border-amber-700/60 font-semibold">${_escOptTsHtml(ev.short || ev.label)}</span>`
  ).join('');

  const regime = (smile && smile.regime) ? smile.regime : 'NORMAL';
  let regimeBadgeHtml = `<span class="text-[9px] px-1.5 py-0.5 rounded font-bold uppercase bg-slate-800 text-slate-400 border border-slate-700">LOADING</span>`;
  if (smile) {
    const rCls = (regime === 'EXTREME')
      ? 'bg-red-900 text-red-200 border border-red-500 animate-pulse'
      : (regime === 'ELEVATED')
        ? 'bg-amber-950/70 text-amber-300 border border-amber-800/60'
        : (regime === 'EVENT_FLAT')
          ? 'bg-violet-950/85 text-violet-200 border border-violet-500/70'
          : (regime === 'COMPLACENT')
            ? 'bg-cyan-950/70 text-cyan-300 border border-cyan-800/60'
            : 'bg-slate-800 text-slate-300 border border-slate-700';
    regimeBadgeHtml = `<span class="text-[9px] px-1.5 py-0.5 rounded font-bold uppercase ${rCls}">${_escOptTsHtml(smile.badge || regime)}</span>`;
  }

  let vs30Html = '';
  if (typeof data.vs_30d_norm_rr === 'number') {
    const dv = data.vs_30d_norm_rr;
    const dvCls = dv > 0.02
      ? 'bg-rose-950/80 text-rose-300 border-rose-700/60'
      : (dv < -0.02 ? 'bg-cyan-950/80 text-cyan-300 border-cyan-700/60' : 'bg-slate-800 text-slate-300 border-slate-700');
    vs30Html = `<span class="text-[9px] px-1.5 py-0.5 rounded font-mono font-semibold border ${dvCls}" title="Normalized RR difference vs live Constant-30D benchmark (${fmtNum(data.ref_30d_norm_rr, 2)})">vs 30D: ${dv >= 0 ? '+' : ''}${fmtNum(dv, 2)}</span>`;
  }

  const srcBadge = data.source
    ? `<span class="text-[9px] font-mono text-slate-400">${data.source === 'reused_stream' ? 'Stream' : (data.source === 'cached' ? 'Cached' : 'Live')}${data.fetched_at ? ` · ${_escOptTsHtml(data.fetched_at)}` : ''}</span>`
    : '';

  const probBtnHtml = smile
    ? `<button type="button" data-optts-skew-action="prob" data-optts-key="${_escOptTsHtml(slot.key)}" class="px-1.5 py-0.5 rounded bg-cyan-950/90 hover:bg-cyan-900 border border-cyan-600/70 text-[10px] font-semibold text-cyan-300 hover:text-white transition cursor-pointer" title="Load this expiry into the Vol Smile &amp; Implied Probability panel below">PDF &rarr;</button>`
    : '';

  const rr10BadgeHtml = (smile && typeof smile.raw_rr_10d === 'number')
    ? `<span class="text-[9px] px-1.5 py-0.5 rounded font-mono font-semibold bg-rose-950/70 text-rose-300 border border-rose-700/60" title="10Δ Wing Risk Reversal (Put10 - Call10)">10Δ RR: ${smile.raw_rr_10d >= 0 ? '+' : ''}${fmtNum(smile.raw_rr_10d, 1)}pt</span>`
    : '';

  const headerHtml = `
    <div class="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-800">
      <div class="flex flex-wrap items-center gap-1.5 min-w-0">
        <span class="w-4 h-4 rounded text-[10px] font-bold font-mono flex items-center justify-center ${pal.badgeBg}">${pal.tag}</span>
        <span class="text-xs font-bold font-mono text-white">${_escOptTsHtml(isoStr)}</span>
        <span class="text-[10px] font-mono text-slate-300">${_escOptTsHtml(dteStr)} &bull; ${_escOptTsHtml(classStr)}</span>
        ${eventsHtml}
      </div>
      <div class="flex items-center gap-1.5 flex-shrink-0">
        ${vs30Html}
        ${rr10BadgeHtml}
        ${regimeBadgeHtml}
        ${srcBadge}
        ${probBtnHtml}
        <button type="button" data-optts-skew-action="refresh" data-optts-key="${_escOptTsHtml(slot.key)}" class="px-1.5 py-0.5 rounded bg-slate-800 hover:bg-slate-700 border border-slate-700 text-[10px] text-cyan-300 hover:text-cyan-200 transition cursor-pointer" title="Force refresh live 25Δ legs from IBKR">&#8635;</button>
        <button type="button" data-optts-skew-action="close" data-optts-key="${_escOptTsHtml(slot.key)}" class="px-1.5 py-0.5 rounded bg-slate-800 hover:bg-slate-700 border border-slate-700 text-[10px] text-slate-300 hover:text-white transition cursor-pointer" title="Close expiry inspector">&times;</button>
      </div>
    </div>
  `;

  if (slot.loading) {
    return `
      <div class="bg-slate-900/95 border ${pal.border} rounded-xl p-3 space-y-2.5 shadow-lg">
        ${headerHtml}
        <div class="py-8 flex flex-col items-center justify-center text-xs text-slate-400 space-y-2">
          <div class="inline-block w-4 h-4 border-2 border-cyan-400 border-t-transparent rounded-full animate-spin"></div>
          <span>Fetching 25&Delta; Put / ATM / Call legs from IBKR for ${_escOptTsHtml(isoStr)}...</span>
        </div>
      </div>
    `;
  }

  if (slot.error || !smile) {
    return `
      <div class="bg-slate-900/95 border ${pal.border} rounded-xl p-3 space-y-2.5 shadow-lg">
        ${headerHtml}
        <div class="py-5 px-3 rounded-lg bg-rose-950/30 border border-rose-800/50 text-xs text-rose-300 flex items-center justify-between gap-2">
          <span>${_escOptTsHtml(slot.error || 'No 25Δ smile quotes available.')}</span>
          <button type="button" data-optts-skew-action="refresh" data-optts-key="${_escOptTsHtml(slot.key)}" class="px-2 py-1 rounded bg-rose-900/60 hover:bg-rose-800/80 border border-rose-700 text-[10px] font-semibold text-white cursor-pointer flex-shrink-0">Retry</button>
        </div>
      </div>
    `;
  }

  const normRr = typeof smile.norm_rr === 'number' ? smile.norm_rr : null;
  const rawRr = typeof smile.raw_rr === 'number' ? smile.raw_rr : null;
  const skewRatio = typeof smile.skew_ratio === 'number' ? smile.skew_ratio : null;
  const normSlope = typeof smile.norm_slope === 'number' ? smile.norm_slope : null;
  const bf = typeof smile.butterfly === 'number' ? smile.butterfly : null;
  const bfNorm = typeof smile.butterfly_norm === 'number' ? smile.butterfly_norm : null;
  const putWing = typeof smile.put_wing === 'number' ? smile.put_wing : null;
  const callWing = typeof smile.call_wing === 'number' ? smile.call_wing : null;
  const putShare = typeof smile.put_share === 'number' ? smile.put_share : 0.5;
  const driver = smile.driver || 'BALANCED SMILE';
  const convexity = smile.convexity || 'NORMAL CURVATURE';

  const putPct = Math.max(5, Math.min(95, Math.round(putShare * 100)));
  const callPct = 100 - putPct;
  const driverCls = driver.includes('PUT')
    ? 'bg-rose-950/80 text-rose-300 border-rose-700/70'
    : (driver.includes('CALL') ? 'bg-cyan-950/80 text-cyan-300 border-cyan-700/70' : 'bg-slate-800 text-slate-300 border-slate-700');

  const fmtD = (v, fb) => (typeof v === 'number') ? `${v >= 0 ? '+' : ''}${fmtNum(v, 3)}` : fb;
  const fmtM = (v) => (typeof v === 'number') ? `$${fmtNum(v, 2)}` : '$--.--';
  const fmtI = (v, est) => (typeof v === 'number') ? `${fmtNum(v, 1)}%${est ? '*' : ''}` : '--.-%';

  const atmCurveStr = (typeof data.atm_iv_curve === 'number') ? ` · Curve ATM ${fmtNum(data.atm_iv_curve, 2)}%` : '';
  const fivCurveStr = (typeof data.fiv_curve === 'number') ? ` · FIV ${fmtNum(data.fiv_curve, 2)}%` : '';
  const netCredStr = (typeof smile.net_credit === 'number') ? ` · Net Put-Call Credit: $${fmtNum(smile.net_credit, 2)}` : '';
  const driverNote = driver.includes('PUT')
    ? 'Put wing leads (downside hedging bid).'
    : (driver.includes('CALL') ? 'Call wing leads (upside overwriting/supply).' : 'Both wings balanced around ATM.');

  let readout = `Normal ${dteStr} skew (${fmtNum(normRr, 2)}x ATM IV). ${driverNote}`;
  if (regime === 'EXTREME') {
    readout = `Extreme ${dteStr} skew (${fmtNum(normRr, 2)}x ATM IV). ${driverNote} ${convexity === 'FAT TAILS' ? 'Wing convexity bid up.' : ''}`;
  } else if (regime === 'ELEVATED') {
    readout = `Elevated ${dteStr} skew (${fmtNum(normRr, 2)}x ATM IV). ${driverNote}`;
  } else if (regime === 'EVENT_FLAT') {
    const slopeNote = (normSlope !== null) ? ` despite ${fmtNum(normSlope * 100, 1)}%/1% slope` : '';
    readout = `Two-sided event smile (${fmtNum(normRr, 2)}x ATM IV): elevated ATM & wing bid ahead of catalyst compress normalized RR${slopeNote}.`;
  } else if (regime === 'COMPLACENT') {
    readout = (smile.badge === 'FLAT SMILE')
      ? `Flat short-dated smile (${fmtNum(normRr, 2)}x ATM IV). Narrow ${dteStr} strike span limits raw put-call spread.`
      : `Compressed ${dteStr} skew (${fmtNum(normRr, 2)}x ATM IV). Low crash-protection premium.`;
  }

  return `
    <div class="bg-slate-900/95 border ${pal.border} rounded-xl p-3 space-y-2.5 shadow-lg">
      ${headerHtml}

      <!-- 3-Column Key Metrics -->
      <div class="grid grid-cols-3 gap-2 bg-slate-950/75 rounded-lg p-2 border border-slate-800/80 text-center">
        <div>
          <div class="text-[9px] text-slate-400 uppercase font-semibold">Norm RR (RR/ATM)</div>
          <div class="text-sm font-bold font-mono text-amber-300">${normRr !== null ? fmtNum(normRr, 2) : '-.--'}</div>
          <div class="text-[9px] font-mono text-slate-400">Ratio ${skewRatio !== null ? fmtNum(skewRatio, 2) + 'x' : '-.--x'}</div>
        </div>
        <div>
          <div class="text-[9px] text-slate-400 uppercase font-semibold">Raw RR (P - C)</div>
          <div class="text-sm font-bold font-mono text-white">${rawRr !== null ? `${fmtPts(rawRr)} pts` : '+--.-- pts'}</div>
          <div class="text-[9px] font-mono text-slate-400">${normSlope !== null ? `Slope ${fmtNum(normSlope * 100, 2)}%/1%` : 'Slope -.--/1%'}</div>
        </div>
        <div>
          <div class="text-[9px] text-slate-400 uppercase font-semibold">25&Delta; Butterfly</div>
          <div class="text-sm font-bold font-mono text-cyan-300">${bf !== null ? `${bf >= 0 ? '+' : ''}${fmtNum(bf, 2)} pts` : '+--.-- pts'}</div>
          <div class="text-[9px] font-mono text-slate-400">${bfNorm !== null ? `${bfNorm >= 0 ? '+' : ''}${fmtNum(bfNorm, 3)} / ATM` : '-.--- / ATM'}</div>
        </div>
      </div>

      <!-- Wing Decomposition -->
      <div class="bg-slate-950/75 rounded-lg p-2 border border-slate-800/80 space-y-1.5">
        <div class="flex flex-wrap items-center justify-between gap-1 text-[10px]">
          <span class="font-semibold text-slate-400 uppercase">Wing Decomposition</span>
          <div class="flex items-center gap-1">
            <span class="px-1.5 py-0.5 rounded font-bold uppercase border text-[9px] ${driverCls}">${_escOptTsHtml(driver)}</span>
            <span class="px-1.5 py-0.5 rounded font-semibold uppercase bg-slate-800/70 text-cyan-300 border border-slate-700/70 text-[9px]">${_escOptTsHtml(convexity)}</span>
          </div>
        </div>
        <div class="w-full h-2 bg-slate-900 rounded-full overflow-hidden flex border border-slate-800">
          <div class="bg-rose-500 h-full transition-all duration-300" style="width: ${putPct}%"></div>
          <div class="bg-cyan-400 h-full transition-all duration-300" style="width: ${callPct}%"></div>
        </div>
        <div class="flex items-center justify-between text-[10px] font-mono">
          <span class="text-rose-300">Put Wing: ${putWing !== null ? `${putWing >= 0 ? '+' : ''}${fmtNum(putWing, 1)} pts (${putPct}%)` : '+--.- pts (--%)'}</span>
          <span class="text-cyan-300">Call Wing: ${callWing !== null ? `${callWing >= 0 ? '+' : ''}${fmtNum(callWing, 1)} pts (${callPct}%)` : '+--.- pts (--%)'}</span>
        </div>
      </div>

      <!-- 3-Leg Breakdown -->
      <div class="overflow-hidden rounded border border-slate-800 text-[10px] font-mono">
        <table class="w-full text-left">
          <thead class="bg-slate-950 text-[9px] text-slate-400 uppercase border-b border-slate-800">
            <tr>
              <th class="py-1 px-2">Leg (SPX Ref ${data.spot_ref ? fmtNum(data.spot_ref, 2) : '--'})</th>
              <th class="py-1 px-2">Strike</th>
              <th class="py-1 px-2 text-right">Mid</th>
              <th class="py-1 px-2 text-right">IV</th>
              <th class="py-1 px-2 text-right">Delta</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-800/60 bg-slate-900/80">
            ${(smile.call10_strike || typeof smile.call10_iv === 'number') ? `
            <tr class="bg-slate-950/25">
              <td class="py-1 px-2 text-emerald-500/90">+10&Delta; Call${smile.call10_liquid === false ? ' <span class="text-[8px] px-1 rounded bg-amber-950 text-amber-300 border border-amber-700/60">illiq</span>' : ''}</td>
              <td class="py-1 px-2 text-slate-200">${smile.call10_strike ? `${smile.call10_strike}C` : '--'}</td>
              <td class="py-1 px-2 text-right text-slate-400">${fmtM(smile.call10_mid)}</td>
              <td class="py-1 px-2 text-right text-cyan-200/90">${fmtI(smile.call10_iv, false)}</td>
              <td class="py-1 px-2 text-right text-slate-400">${fmtD(smile.call10_delta, '+0.100')}</td>
            </tr>` : ''}
            <tr>
              <td class="py-1 px-2 text-emerald-400">+25&Delta; Call</td>
              <td class="py-1 px-2 text-white">${smile.call_strike ? `${smile.call_strike}C` : '--'}</td>
              <td class="py-1 px-2 text-right text-slate-300">${fmtM(smile.call_mid)}</td>
              <td class="py-1 px-2 text-right text-cyan-300">${fmtI(smile.call_iv, false)}</td>
              <td class="py-1 px-2 text-right text-slate-300">${fmtD(smile.call_delta, '+0.250')}</td>
            </tr>
            <tr>
              <td class="py-1 px-2 text-emerald-300">ATM Call</td>
              <td class="py-1 px-2 text-white">${smile.atm_strike ? `${smile.atm_strike}C` : '--'}</td>
              <td class="py-1 px-2 text-right text-slate-300">${fmtM(smile.atm_mid)}</td>
              <td class="py-1 px-2 text-right text-emerald-300">${fmtI(smile.atm_iv, smile.atm_estimated)}</td>
              <td class="py-1 px-2 text-right text-slate-300">${fmtD(smile.atm_delta, '+0.500')}</td>
            </tr>
            <tr>
              <td class="py-1 px-2 text-rose-400">-25&Delta; Put</td>
              <td class="py-1 px-2 text-white">${smile.put_strike ? `${smile.put_strike}P` : '--'}</td>
              <td class="py-1 px-2 text-right text-slate-300">${fmtM(smile.put_mid)}</td>
              <td class="py-1 px-2 text-right text-amber-300">${fmtI(smile.put_iv, false)}</td>
              <td class="py-1 px-2 text-right text-slate-300">${fmtD(smile.put_delta, '-0.250')}</td>
            </tr>
            ${(smile.put10_strike || typeof smile.put10_iv === 'number') ? `
            <tr class="bg-slate-950/25">
              <td class="py-1 px-2 text-rose-500/90">-10&Delta; Put${smile.put10_liquid === false ? ' <span class="text-[8px] px-1 rounded bg-amber-950 text-amber-300 border border-amber-700/60">illiq</span>' : ''}</td>
              <td class="py-1 px-2 text-slate-200">${smile.put10_strike ? `${smile.put10_strike}P` : '--'}</td>
              <td class="py-1 px-2 text-right text-slate-400">${fmtM(smile.put10_mid)}</td>
              <td class="py-1 px-2 text-right text-amber-200/90">${fmtI(smile.put10_iv, false)}</td>
              <td class="py-1 px-2 text-right text-slate-400">${fmtD(smile.put10_delta, '-0.100')}</td>
            </tr>` : ''}
          </tbody>
        </table>
      </div>

      <!-- Smile Readout Footer -->
      <div class="text-[10px] text-slate-400 bg-slate-950/60 rounded px-2 py-1.5 border border-slate-800/70 leading-tight">
        <span class="text-slate-300 font-semibold">Smile Readout:</span> ${_escOptTsHtml(readout)}${_escOptTsHtml(atmCurveStr + fivCurveStr + netCredStr)}
      </div>
    </div>
  `;
}

function syncOptTsSkewToEqRibbon() {
  if (window.OvervixEqRibbon && typeof window.OvervixEqRibbon.setExternalExpirySlots === 'function') {
    window.OvervixEqRibbon.setExternalExpirySlots(optTsSelectedSlots);
  }
}

function renderOptTsSkewPanel() {
  const panelEl = document.getElementById('optts-skew-panel');
  const cardsEl = document.getElementById('optts-skew-cards');
  const compareEl = document.getElementById('optts-skew-compare-bar');
  const hintEl = document.getElementById('optts-skew-hint');
  if (!panelEl || !cardsEl) {
    syncOptTsSkewToEqRibbon();
    return;
  }

  if (!optTsSelectedSlots.length) {
    panelEl.classList.add('hidden');
    cardsEl.innerHTML = '';
    if (compareEl) compareEl.classList.add('hidden');
    syncOptTsSkewToEqRibbon();
    return;
  }

  panelEl.classList.remove('hidden');
  cardsEl.className = (optTsSelectedSlots.length >= 2)
    ? 'grid grid-cols-1 lg:grid-cols-2 gap-3'
    : 'grid grid-cols-1 gap-3';

  if (hintEl) {
    hintEl.textContent = (optTsSelectedSlots.length === 1)
      ? 'Click another expiry on the chart to compare side-by-side'
      : 'Comparing 2 expiries side-by-side · Click a 3rd point to replace A, or click × to remove';
  }

  if (compareEl) {
    const sA = optTsSelectedSlots[0] && optTsSelectedSlots[0].data && optTsSelectedSlots[0].data.smile;
    const sB = optTsSelectedSlots[1] && optTsSelectedSlots[1].data && optTsSelectedSlots[1].data.smile;
    if (optTsSelectedSlots.length === 2 && sA && sB) {
      const dA = optTsSelectedSlots[0].iso_date;
      const dB = optTsSelectedSlots[1].iso_date;
      const fmtDiff = (b, a, dec = 2, suffix = '') => {
        if (typeof b !== 'number' || typeof a !== 'number') return `<span class="text-slate-400">--</span>`;
        const dv = b - a;
        const cls = dv > 0 ? 'text-rose-300' : (dv < 0 ? 'text-emerald-300' : 'text-slate-300');
        return `<strong class="${cls}">${dv >= 0 ? '+' : ''}${dv.toFixed(dec)}${suffix}</strong>`;
      };
      compareEl.innerHTML = `
        <span class="text-slate-300 font-semibold">Spread (<span class="text-amber-300">B ${dB}</span> &minus; <span class="text-cyan-300">A ${dA}</span>):</span>
        <div class="flex flex-wrap items-center gap-x-4 gap-y-1">
          <span>&Delta; Norm RR: ${fmtDiff(sB.norm_rr, sA.norm_rr, 3)}</span>
          <span>&Delta; Raw RR: ${fmtDiff(sB.raw_rr, sA.raw_rr, 2, ' pts')}</span>
          <span>&Delta; 25&Delta; BF: ${fmtDiff(sB.butterfly, sA.butterfly, 2, ' pts')}</span>
          <span>&Delta; Put Wing: ${fmtDiff(sB.put_wing, sA.put_wing, 2, ' pts')}</span>
          <span>&Delta; ATM IV: ${fmtDiff(sB.atm_iv, sA.atm_iv, 2, '%')}</span>
        </div>
      `;
      compareEl.classList.remove('hidden');
    } else {
      compareEl.classList.add('hidden');
    }
  }

  cardsEl.innerHTML = optTsSelectedSlots.map((slot, idx) => _buildOptTsSkewCardHtml(slot, idx)).join('');
  syncOptTsSkewToEqRibbon();
}

async function loadOptTermStructure(forceRefresh = false, pollCount = 0) {
  const btnRefresh = document.getElementById('btn-optts-refresh');
  const iconEl = document.getElementById('optts-refresh-icon');
  const textEl = document.getElementById('optts-refresh-text');

  if (optTsPollTimer) {
    clearTimeout(optTsPollTimer);
    optTsPollTimer = null;
  }

  if (forceRefresh && btnRefresh) {
    btnRefresh.disabled = true;
    if (iconEl) iconEl.classList.add('animate-spin');
    if (textEl) textEl.textContent = 'Loading...';
  }

  try {
    const endpoint = forceRefresh
      ? '/api/term-structure/options/refresh'
      : '/api/term-structure/options';
    const resp = await fetch(endpoint, { method: forceRefresh ? 'POST' : 'GET' });
    if (resp.ok) {
      optTsData = await resp.json();
      if (typeof optTsData.opt_ts_version === 'number') {
        cachedOptTsVersion = optTsData.opt_ts_version;
      }
      renderCustomMacroEventsList(optTsData.custom_events);
      updateOptTermStructureHUD();
      renderOptTermStructureChart();
      syncProbDistModule();

      // If startup background fetch is still in flight and no cached snapshot exists yet, poll cleanly
      const hasSnap = !!(optTsData && optTsData.snapshot && Array.isArray(optTsData.snapshot.points) && optTsData.snapshot.points.length);
      if (!forceRefresh && !hasSnap && optTsData && optTsData.is_refreshing && pollCount < 6) {
        optTsPollTimer = setTimeout(() => loadOptTermStructure(false, pollCount + 1), 2500);
      }
    }
  } catch (err) {
    console.warn('[SPX Term Structure] Load warning:', err);
  } finally {
    if (forceRefresh && btnRefresh) {
      btnRefresh.disabled = false;
      if (iconEl) iconEl.classList.remove('animate-spin');
      if (textEl) textEl.textContent = 'Refresh';
    }
  }
}

function setupOptTermStructureControls() {
  const btn0Dte = document.getElementById('btn-optts-0dte');
  const btnPrev = document.getElementById('btn-optts-prev');
  const btnBase = document.getElementById('btn-optts-base');
  const btnFwdMove = document.getElementById('btn-optts-fwdmove');
  const btnCallouts = document.getElementById('btn-optts-callouts');
  const btnEventLabels = document.getElementById('btn-optts-event-labels');
  const btnEvents = document.getElementById('btn-optts-events');
  const popEvents = document.getElementById('popover-optts-events');
  const btnCloseEvents = document.getElementById('btn-close-optts-events');
  const formAddEvent = document.getElementById('form-optts-add-event');
  const btnRefresh = document.getElementById('btn-optts-refresh');
  const btnDownload = document.getElementById('btn-optts-download');
  const btnSkewClear = document.getElementById('btn-optts-skew-clear');
  const skewCardsEl = document.getElementById('optts-skew-cards');

  const btnCalc = document.getElementById('btn-optts-calc');
  const btnSkewCalc = document.getElementById('btn-optts-skew-calc');
  if (window.OvervixSpreadCalc && typeof window.OvervixSpreadCalc.setContextProvider === 'function') {
    window.OvervixSpreadCalc.setContextProvider(() => getSpreadCalcContext('Trade Book'));
  }
  if (btnCalc) {
    btnCalc.addEventListener('click', () => window.OvervixSpreadCalc?.open(getSpreadCalcContext('Term Structure')));
  }
  if (btnSkewCalc) {
    btnSkewCalc.addEventListener('click', () => window.OvervixSpreadCalc?.open(getSpreadCalcContext('Skew Inspector')));
  }
  if (btnSkewClear) {
    btnSkewClear.addEventListener('click', () => {
      clearOptTsSkewSelections();
    });
  }
  if (skewCardsEl) {
    skewCardsEl.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-optts-skew-action]');
      if (!btn) return;
      const action = btn.getAttribute('data-optts-skew-action');
      const key = btn.getAttribute('data-optts-key');
      if (!key) return;
      if (action === 'close') {
        removeOptTsSkewSlot(key);
      } else if (action === 'refresh') {
        const slot = optTsSelectedSlots.find((s) => s.key === key);
        if (slot) fetchOptTsSkewSlot(slot, true);
      } else if (action === 'prob') {
        const slot = optTsSelectedSlots.find((s) => s.key === key);
        if (slot && window.OvervixProbDist && typeof window.OvervixProbDist.inspectExpirySlot === 'function') {
          window.OvervixProbDist.inspectExpirySlot(slot);
        }
      }
    });
  }

  const syncOptTsButtons = () => {
    const setActive = (el, active, activeClasses, inactiveClasses) => {
      if (!el) return;
      el.className = `px-2 py-1 rounded-md text-[11px] font-semibold transition cursor-pointer whitespace-nowrap ${active ? activeClasses : inactiveClasses}`;
    };
    setActive(btn0Dte, optTsShow0Dte, 'bg-teal-500/85 text-black shadow-sm', 'text-slate-400 hover:text-teal-300');
    setActive(btnPrev, optTsShowPrev, 'bg-cyan-500/80 text-black shadow-sm', 'text-slate-400 hover:text-cyan-300');
    setActive(btnBase, optTsShowBase, 'bg-violet-500/85 text-white shadow-sm', 'text-slate-400 hover:text-violet-300');
    setActive(btnFwdMove, optTsShowFwdMove, 'bg-yellow-400/85 text-black shadow-sm', 'text-slate-400 hover:text-yellow-300');
    setActive(btnCallouts, optTsShowCallouts, 'bg-amber-500/90 text-black shadow-sm', 'text-slate-400 hover:text-amber-300');
    setActive(btnEventLabels, optTsShowEventLabels, 'bg-sky-500/90 text-black shadow-sm', 'text-slate-400 hover:text-sky-300');
  };

  if (btn0Dte) {
    btn0Dte.addEventListener('click', () => {
      optTsShow0Dte = !optTsShow0Dte;
      syncOptTsButtons();
      updateOptTermStructureHUD();
      renderOptTermStructureChart();
    });
  }
  if (btnPrev) {
    btnPrev.addEventListener('click', () => {
      optTsShowPrev = !optTsShowPrev;
      syncOptTsButtons();
      renderOptTermStructureChart();
    });
  }
  if (btnBase) {
    btnBase.addEventListener('click', () => {
      optTsShowBase = !optTsShowBase;
      syncOptTsButtons();
      renderOptTermStructureChart();
    });
  }
  if (btnFwdMove) {
    btnFwdMove.addEventListener('click', () => {
      optTsShowFwdMove = !optTsShowFwdMove;
      syncOptTsButtons();
      renderOptTermStructureChart();
    });
  }
  if (btnCallouts) {
    btnCallouts.addEventListener('click', () => {
      optTsShowCallouts = !optTsShowCallouts;
      syncOptTsButtons();
      renderOptTermStructureChart();
    });
  }
  if (btnEventLabels) {
    btnEventLabels.addEventListener('click', () => {
      optTsShowEventLabels = !optTsShowEventLabels;
      syncOptTsButtons();
      renderOptTermStructureChart();
    });
  }

  if (btnEvents && popEvents) {
    btnEvents.addEventListener('click', (e) => {
      e.stopPropagation();
      popEvents.classList.toggle('hidden');
    });
    if (btnCloseEvents) {
      btnCloseEvents.addEventListener('click', (e) => {
        e.stopPropagation();
        popEvents.classList.add('hidden');
      });
    }
    document.addEventListener('click', (e) => {
      if (!popEvents.classList.contains('hidden') && !popEvents.contains(e.target) && e.target !== btnEvents) {
        popEvents.classList.add('hidden');
      }
    });
  }

  if (formAddEvent) {
    formAddEvent.addEventListener('submit', async (e) => {
      e.preventDefault();
      const dateVal = (document.getElementById('input-optts-ev-date') || {}).value;
      const shortVal = (document.getElementById('input-optts-ev-short') || {}).value || '';
      const labelVal = (document.getElementById('input-optts-ev-label') || {}).value || '';
      const tierVal = parseInt((document.getElementById('select-optts-ev-tier') || {}).value || '1', 10);
      if (!dateVal || !labelVal.trim()) return;
      try {
        const resp = await fetch('/api/macro-events', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            date: dateVal,
            label: labelVal.trim(),
            short: shortVal.trim(),
            tier: tierVal,
            category: 'custom',
          }),
        });
        if (resp.ok) {
          optTsData = await resp.json();
          formAddEvent.reset();
          renderCustomMacroEventsList(optTsData.custom_events);
          updateOptTermStructureHUD();
          renderOptTermStructureChart();
        }
      } catch (err) {
        console.warn('[SPX Term Structure] Add event failed:', err);
      }
    });
  }

  if (btnRefresh) {
    btnRefresh.addEventListener('click', () => {
      loadOptTermStructure(true);
    });
  }

  if (btnDownload) {
    btnDownload.addEventListener('click', () => {
      const chartEl = document.getElementById('opt-term-structure-chart');
      if (chartEl && typeof Plotly !== 'undefined') {
        Plotly.downloadImage(chartEl, {
          format: 'png',
          width: 1440,
          height: 760,
          filename: `spx-term-structure-fiv-${new Date().toISOString().slice(0, 10)}`,
        });
      }
    });
  }

  syncOptTsButtons();
  loadOptTermStructure(false);
}

// =========================================================================
// PLAYBOOK SUB-SECTION: 3-PILLAR CAUSAL BREAKDOWN & LONG CONFIRMATION BOOSTERS
// =========================================================================
let tacticalSignalData = null;
let tacticalViewMode = 'auto'; // 'auto' | 'eod' | 'live'

const TACTICAL_SCORE_COLORS = {
  1: { pill: 'bg-rose-950/80 border-rose-700 text-rose-300' },
  2: { pill: 'bg-amber-950/70 border-amber-700/80 text-amber-300' },
  3: { pill: 'bg-slate-800 border-slate-600 text-slate-300' },
  4: { pill: 'bg-teal-950/70 border-teal-700/80 text-teal-300' },
  5: { pill: 'bg-emerald-950/80 border-emerald-700 text-emerald-300' },
};

function _tacticalStyle(score) {
  return TACTICAL_SCORE_COLORS[score] || TACTICAL_SCORE_COLORS[3];
}

function _syncTacticalButtons(hasLive) {
  const btnEod = document.getElementById('btn-tactical-eod');
  const btnLive = document.getElementById('btn-tactical-live');
  const effectiveLive = (tacticalViewMode === 'live' || (tacticalViewMode === 'auto' && hasLive)) && hasLive;

  if (btnEod) {
    btnEod.className = `px-1.5 py-0.5 rounded transition cursor-pointer ${
      !effectiveLive ? 'bg-indigo-500/85 text-white' : 'text-slate-400 hover:text-indigo-300'
    }`;
  }
  if (btnLive) {
    btnLive.disabled = !hasLive;
    btnLive.className = `px-1.5 py-0.5 rounded transition ${
      !hasLive
        ? 'text-slate-600 cursor-not-allowed opacity-50'
        : (effectiveLive ? 'bg-cyan-500/85 text-black cursor-pointer' : 'text-slate-400 hover:text-cyan-300 cursor-pointer')
    }`;
    btnLive.title = hasLive ? 'Show Live RTH Intraday Preview' : 'Available during RTH session (09:30-16:00 ET)';
  }
}

function renderTacticalSignalCard() {
  const pillEl = document.getElementById('tactical-score-pill');
  const pillarsEl = document.getElementById('tactical-pillars');
  const lcBadgeEl = document.getElementById('tactical-long-confirm-badge');
  const lcGridEl = document.getElementById('tactical-long-confirm-grid');

  if (!tacticalSignalData || !tacticalSignalData.ready) {
    if (pillEl) pillEl.textContent = 'Unavailable';
    _syncTacticalButtons(false);
    return;
  }

  const hasLive = Boolean(tacticalSignalData.live_preview);
  _syncTacticalButtons(hasLive);

  const useLive = (tacticalViewMode === 'live' || (tacticalViewMode === 'auto' && hasLive)) && hasLive;
  const activeSnap = useLive ? tacticalSignalData.live_preview : tacticalSignalData.official_eod;
  if (!activeSnap) return;

  const st = _tacticalStyle(activeSnap.score);
  if (pillEl) {
    const modeTag = useLive ? 'LIVE' : `EOD ${(activeSnap.date || '').slice(5)}`;
    pillEl.textContent = `${modeTag} ${activeSnap.score} · ${activeSnap.short_label || activeSnap.label} (${activeSnap.percentile.toFixed(0)}%)`;
    pillEl.title = `${activeSnap.label} · Comp ${activeSnap.composite_z >= 0 ? '+' : ''}${activeSnap.composite_z.toFixed(2)}σ · SPX ${activeSnap.spx.toFixed(2)}`;
    pillEl.className = `px-1.5 py-0.5 rounded border text-[9px] font-mono font-semibold ${st.pill}`;
  }

  // 3-Pillar Causal Breakdown
  if (pillarsEl) {
    const pillars = Array.isArray(activeSnap.pillars) ? activeSnap.pillars : [];
    pillarsEl.innerHTML = pillars.map((pl) => {
      const zVal = (typeof pl.z === 'number') ? pl.z : 0;
      const clamped = Math.max(-2.5, Math.min(2.5, zVal));
      const pctMag = Math.round((Math.abs(clamped) / 2.5) * 50);
      const isPos = clamped >= 0;
      const leftPos = isPos ? 50 : (50 - pctMag);
      const barCol = isPos ? 'bg-emerald-500/85' : 'bg-rose-500/85';
      const valCol = zVal >= 0.35 ? 'text-emerald-300' : (zVal <= -0.35 ? 'text-rose-300' : 'text-slate-200');
      return `
        <div class="space-y-1">
          <div class="flex items-center justify-between text-[11px]">
            <span class="font-semibold text-slate-200">${pl.name} <span class="text-slate-500 font-mono">(${Math.round(pl.weight * 100)}%)</span></span>
            <span class="font-mono font-bold ${valCol}">${zVal >= 0 ? '+' : ''}${zVal.toFixed(2)}σ</span>
          </div>
          <div class="relative h-2.5 rounded bg-slate-900 border border-slate-800 overflow-hidden">
            <div class="absolute left-1/2 top-0 bottom-0 w-px bg-slate-600/80"></div>
            <div class="absolute top-0 bottom-0 ${barCol}" style="left:${leftPos}%; width:${pctMag}%"></div>
          </div>
          <div class="flex items-center justify-between text-[10px] font-mono text-slate-400">
            <span>${pl.summary || ''}</span>
            <span class="text-slate-500">${isPos ? pl.bull_hint : pl.bear_hint}</span>
          </div>
        </div>`;
    }).join('');
  }

  // Long-Side Confirmation Boosters (Skew63 / VRP / CIR Low)
  const lc = activeSnap.long_confirmations || {};
  const btBoosters = (tacticalSignalData.backtest && tacticalSignalData.backtest.long_boosters) || {};
  if (lcBadgeEl) {
    lcBadgeEl.textContent = lc.badge || '0/3 CONFIRMED';
    if (lc.blocked_by_bear) {
      lcBadgeEl.className = 'px-1.5 py-0.5 rounded border border-rose-700/80 bg-rose-950/70 text-[10px] font-mono font-semibold text-rose-300';
    } else if ((lc.active_count || 0) > 0) {
      lcBadgeEl.className = 'px-1.5 py-0.5 rounded border border-emerald-700/80 bg-emerald-950/70 text-[10px] font-mono font-semibold text-emerald-300';
    } else {
      lcBadgeEl.className = 'px-1.5 py-0.5 rounded border border-slate-700 bg-slate-900 text-[10px] font-mono font-semibold text-slate-400';
    }
  }
  if (lcGridEl) {
    const items = Array.isArray(lc.items) ? lc.items : [];
    const blocked = Boolean(lc.blocked_by_bear);
    lcGridEl.innerHTML = items.map((it) => {
      const bStat = btBoosters[it.key] || {};
      const ps = bStat.short_ps_30d || {};
      const cd = bStat.call_diag_60_30 || {};
      const psStr = (ps.win_pct != null && ps.pf != null) ? `PS ${ps.win_pct.toFixed(0)}%/${ps.pf.toFixed(1)}` : '';
      const cdStr = (cd.win_pct != null && cd.pf != null) ? `CD ${cd.win_pct.toFixed(0)}%/${cd.pf.toFixed(1)}` : '';
      const isOn = Boolean(it.active) && !blocked;
      const boxCls = blocked && it.active
        ? 'border-amber-700/70 bg-amber-950/25 text-amber-200'
        : (isOn ? 'border-emerald-600/80 bg-emerald-950/35 text-emerald-200' : 'border-slate-800 bg-slate-900/60 text-slate-400');
      const dotCls = blocked && it.active
        ? 'text-amber-400'
        : (isOn ? 'text-emerald-400' : 'text-slate-600');
      const pctStr = (typeof it.pct === 'number') ? `${it.pct.toFixed(0)}%ile` : '--';
      return `
        <div class="rounded-lg border p-2 flex flex-col justify-between gap-1 ${boxCls}" title="${it.name}: ${it.target} (${psStr} · ${cdStr})">
          <div class="flex items-center justify-between gap-1">
            <span class="font-bold text-[10px] truncate">${it.name}</span>
            <span class="text-[11px] font-bold ${dotCls}">${isOn ? '✓' : (blocked && it.active ? '!' : '·')}</span>
          </div>
          <div class="flex items-baseline justify-between gap-1">
            <span class="text-[11px] font-bold text-white">${it.raw_label || '--'}</span>
            <span class="text-[9px] text-slate-400">${pctStr}</span>
          </div>
          <div class="text-[9px] text-slate-400 border-t border-slate-800/70 pt-1 leading-tight">
            <div>${psStr || it.target}</div>
            ${cdStr ? `<div>${cdStr}</div>` : ''}
          </div>
        </div>`;
    }).join('');
  }
}

async function loadTacticalSignal() {
  try {
    const resp = await fetch('/api/tactical-signal');
    if (resp.ok) {
      tacticalSignalData = await resp.json();
      renderTacticalSignalCard();
    }
  } catch (err) {
    console.warn('[Tactical Signal] Load warning:', err);
  }
}

function setupTacticalSignalControls() {
  const btnEod = document.getElementById('btn-tactical-eod');
  const btnLive = document.getElementById('btn-tactical-live');

  if (btnEod) {
    btnEod.addEventListener('click', () => {
      tacticalViewMode = 'eod';
      renderTacticalSignalCard();
    });
  }
  if (btnLive) {
    btnLive.addEventListener('click', () => {
      if (!tacticalSignalData || !tacticalSignalData.live_preview) return;
      tacticalViewMode = 'live';
      renderTacticalSignalCard();
    });
  }

  loadTacticalSignal();
}

// Start Dashboard on load
window.addEventListener('DOMContentLoaded', () => {
  setupTimeframeButtons();
  setupTrailButtons();
  setupCorrButtons();
  setupAssetSwitcher();
  setupGthToggle();
  setupRiskReversalPopovers();
  setupOvervixModeTabs();
  setupTermStructureModeControls();
  setupFairVixMonitorControls();
  setupSwingDivControls();
  setupVolPlaybookControls();
  setupOptTermStructureControls();
  if (window.OvervixTradeBook) window.OvervixTradeBook.init();
  if (window.OvervixSpreadCalc) window.OvervixSpreadCalc.init();
  if (window.OvervixProbDist) window.OvervixProbDist.init();
  if (window.OvervixEqRibbon) window.OvervixEqRibbon.init();
  setupTacticalSignalControls();
  setupChartFullscreenButtons();
  initHistoricalControls();
  bootstrapData();
});
