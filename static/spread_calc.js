/* SPX Calendar & Diagonal Scenario Calculator (Live Overvix Integration) */
(function () {
  const RISK_FREE_RATE = 0.045;
  const DIV_YIELD = 0.013;
  const MULTIPLIER = 100;

  const SCEN_PRESETS = {
    pin:        { spotMove: 0.0,  beta: { multFront: 1.0, addFront: 0.0,  backIvShift: -0.5 }, noBeta: { multFront: 1.0, addFront: 0.0,  backIvShift: -0.5 } },
    cool:       { spotMove: 1.2,  beta: { multFront: 0.5, addFront: 0.0,  backIvShift: 0.0  }, noBeta: { multFront: 1.0, addFront: -1.5, backIvShift: -1.5 } },
    hot:        { spotMove: -1.2, beta: { multFront: 0.0, addFront: 0.0,  backIvShift: 0.0  }, noBeta: { multFront: 0.0, addFront: 2.5,  backIvShift: 1.5  } },
    goldilocks: { spotMove: 2.2,  beta: { multFront: 0.5, addFront: 0.0,  backIvShift: -0.5 }, noBeta: { multFront: 1.0, addFront: -2.5, backIvShift: -2.5 } },
    shock:      { spotMove: -2.5, beta: { multFront: 0.0, addFront: 3.0,  backIvShift: 1.5  }, noBeta: { multFront: 0.0, addFront: 8.0,  backIvShift: 4.5  } },
  };

  const HM_SPOT_MOVES = [-2.5, -1.5, -1.0, -0.5, 0.0, 0.5, 1.0, 1.5, 2.5];
  const HM_IV_SHIFTS = [-5.0, -3.0, -1.5, 0.0, 2.0, 4.0, 8.0];
  const HM_FRONT_IV_SHIFTS = [-15.0, -10.0, -6.0, -3.0, 0.0, 4.0, 8.0];
  const CHART_RANGE_MIN = 1.0;
  const CHART_RANGE_MAX = 15.0;
  const CHART_RANGE_DEFAULT = 3.5;

  const BETA_TERM_ALPHA = 0.38;
  const BETA_VAR_T30 = 30.0 * (261.06 / 365.0);
  const BETA_VAR_TMIN = 2.0;
  const BETA_CAL_T30 = 30.0;
  const BETA_CAL_TMIN = 2.0 * (365.0 / 261.06);
  const BETA_LOG_SAT = 1.35;

  const sc = {
    initialized: false,
    isOpen: false,
    expirations: [], // [{ key, exp, iso_date, dte_days, dteFrac, trading_class, settlement, atm_iv, atm_iv_var, base_iv_var, fiv_var, atm_strike, mid, catalyst, events }]
    skewByKey: {},   // key ("YYYYMMDD_TC") -> smile object from optTsSelectedSlots
    surfaceSmiles: [], // [{ dte, smile }] from dashboard risk_reversal surface (1D/9D/30D/90D)
    frontKey: '',
    backKey: '',
    activePreset: 'atm_call_cal',
    mode: 'single',  // 'single' | 'double' | 'custom'
    type: 'call',    // 'call' | 'put'
    strikeInputMode: 'strike', // 'strike' | 'delta'
    spot: 7220.0,
    qty: 1,
    // Single Spread
    shortStrike: 7220,
    shortTargetDelta: 50,
    shortIV: 22.0,
    shortDTE: 1.4,
    shortOverride: null,
    longStrike: 7220,
    longTargetDelta: 50,
    longIV: 18.5,
    longDTE: 13.4,
    longOverride: null,
    // Double Calendar
    dblPutStrike: 7100,
    dblPutTargetDelta: 25,
    dblPutShortIV: 25.0,
    dblPutLongIV: 21.0,
    dblPutShortOverride: null,
    dblPutLongOverride: null,
    dblCallStrike: 7325,
    dblCallTargetDelta: 25,
    dblCallShortIV: 20.0,
    dblCallLongIV: 17.5,
    dblCallShortOverride: null,
    dblCallLongOverride: null,
    // Custom Multi-Leg Spread (1-4 legs)
    customLegs: [],
    // Playbook Context
    playbookMeta: null,
    // TWS Staged Order Drawer
    twsUnderlying: 'SPX',
    twsXspStrikeOverrides: {},
    // Scenario Controls
    clockMode: 'var', // 'var' | 'cal'
    evalTimestampEtMs: null,
    evalMilestones: [],
    spotMovePct: 0.0,
    evalTimePct: 55,
    defaultFrontCrush: -3.0,
    frontIvShift: -3.0,
    ivShift: -1.0,
    spotVolBetaEnabled: true,
    defaultSpotVolBeta: 1.5,
    spotVolBeta: 1.5,
    heatmapMode: 'back', // 'back' | 'front' | 'front_back'
    chartRangePct: CHART_RANGE_DEFAULT,
    // Saved Trade Tracker State (Trade Book list owned by window.OvervixTradeBook)
    launchSource: 'Term Structure',
    returnToPopover: null,
    contextProvider: null,
    activeTradeId: null,
    activeTrade: null,
    lockedEntryDebitPts: null,
    liveMarkState: null,
    activeHistorySnapIdx: null,
    liveSpotBeforeReplay: null,
    histTab: 'checkins', // 'checkins' | 'accuracy' | 'attribution'
    accScope: 'trade',   // 'trade' | 'all'
    accMode: 'entry',    // 'entry' | 'step'
    accFitStatus: '',
    attrMode: 'cum',     // 'cum' | 'step'
    attrVolMode: 'total',// 'total' | 'beta'
    showPayoffTrail: true,
    savedExpByKey: {},
  };

  let chartData = null;
  let hoverIdx = null;
  let accChartData = null;
  let accHoverIdx = null;

  function normPDF(x) {
    return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
  }

  function normCDF(x) {
    const sign = x < 0 ? -1 : 1;
    const absX = Math.abs(x) / Math.SQRT2;
    const t = 1.0 / (1.0 + 0.3275911 * absX);
    const a1 = 0.254829592;
    const a2 = -0.284496736;
    const a3 = 1.421413741;
    const a4 = -1.453152027;
    const a5 = 1.061405429;
    const erf = 1.0 - (((((a5 * t + a4) * t) + a3) * t + a2) * t + a1) * t * Math.exp(-absX * absX);
    return 0.5 * (1.0 + sign * erf);
  }

  function normInv(p) {
    const prob = Math.min(1 - 1e-6, Math.max(1e-6, p));
    let x = prob >= 0.5 ? Math.sqrt(-2 * Math.log(1 - prob)) * 0.7 : -Math.sqrt(-2 * Math.log(prob)) * 0.7;
    for (let i = 0; i < 6; i++) {
      const err = normCDF(x) - prob;
      const pdf = Math.max(1e-12, normPDF(x));
      x -= err / pdf;
    }
    return x;
  }

  function bsm(S, K, T, r, q, sigma, type) {
    if (T <= 1e-8) {
      const intrinsic = type === 'call' ? Math.max(0, S - K) : Math.max(0, K - S);
      let delta = 0;
      if (type === 'call') delta = S > K ? 1 : (S === K ? 0.5 : 0);
      else delta = S < K ? -1 : (S === K ? -0.5 : 0);
      return { price: intrinsic, delta, gamma: 0, theta: 0, vega: 0, vanna: 0 };
    }
    const vol = Math.max(1e-4, sigma);
    const sqrtT = Math.sqrt(T);
    const d1 = (Math.log(S / K) + (r - q + 0.5 * vol * vol) * T) / (vol * sqrtT);
    const d2 = d1 - vol * sqrtT;
    const discQ = Math.exp(-q * T);
    const discR = Math.exp(-r * T);
    const pdfD1 = normPDF(d1);

    let price, delta, thetaAnnual;
    if (type === 'call') {
      price = S * discQ * normCDF(d1) - K * discR * normCDF(d2);
      delta = discQ * normCDF(d1);
      thetaAnnual = -(S * discQ * pdfD1 * vol) / (2 * sqrtT) - r * K * discR * normCDF(d2) + q * S * discQ * normCDF(d1);
    } else {
      price = K * discR * normCDF(-d2) - S * discQ * normCDF(-d1);
      delta = discQ * (normCDF(d1) - 1);
      thetaAnnual = -(S * discQ * pdfD1 * vol) / (2 * sqrtT) + r * K * discR * normCDF(-d2) - q * S * discQ * normCDF(-d1);
    }

    const gamma = (discQ * pdfD1) / (S * vol * sqrtT);
    const vega = (S * discQ * pdfD1 * sqrtT) / 100;
    const theta = thetaAnnual / 365;
    const vanna = (-discQ * pdfD1 * d2 / vol) / 100;
    return { price: Math.max(0, price), delta, gamma, theta, vega, vanna };
  }

  function fmtDollar(val, showPlus = true) {
    if (!isFinite(val)) return '$0';
    const rounded = Math.round(val);
    if (rounded === 0) return '$0';
    const sign = rounded > 0 ? (showPlus ? '+' : '') : '-';
    return `${sign}$${Math.abs(rounded).toLocaleString('en-US')}`;
  }

  function fmtCostDollar(val) {
    if (!isFinite(val)) return '$0';
    const rounded = Math.round(Math.abs(val));
    const prefix = val < 0 ? 'CR ' : '';
    return `${prefix}$${rounded.toLocaleString('en-US')}`;
  }

  function _escHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function _nowEtParts() {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).formatToParts(new Date());
    const map = {};
    parts.forEach((p) => { map[p.type] = p.value; });
    return {
      y: parseInt(map.year, 10),
      m: parseInt(map.month, 10),
      d: parseInt(map.day, 10),
      hh: parseInt(map.hour, 10) % 24,
      mm: parseInt(map.minute, 10),
      ss: parseInt(map.second, 10),
    };
  }

  function _computeRemainingDte(isoDate, settlement) {
    const clean = String(isoDate || '').replace(/-/g, '').slice(0, 8);
    if (clean.length !== 8 || !/^\d{8}$/.test(clean)) return 0;
    const expY = parseInt(clean.slice(0, 4), 10);
    const expM = parseInt(clean.slice(4, 6), 10);
    const expD = parseInt(clean.slice(6, 8), 10);
    const isAm = String(settlement || '').toUpperCase() === 'AM';
    const expMs = Date.UTC(expY, expM - 1, expD, isAm ? 9 : 16, isAm ? 30 : 0, 0);
    const et = _nowEtParts();
    const nowEtMs = Date.UTC(et.y, et.m - 1, et.d, et.hh, et.mm, et.ss);
    return Math.max(0, (expMs - nowEtMs) / 86400000);
  }

  function _formatElapsed(createdAtUtc) {
    if (!createdAtUtc) return 'Just saved';
    const ts = Date.parse(createdAtUtc);
    if (!isFinite(ts)) return '--';
    const diffMs = Math.max(0, Date.now() - ts);
    const mins = diffMs / 60000;
    if (mins < 60) return `+${Math.max(0, Math.round(mins))}m elapsed`;
    const hrs = mins / 60;
    if (hrs < 48) return `+${hrs.toFixed(1)}h elapsed`;
    return `+${(hrs / 24).toFixed(1)}d elapsed`;
  }

  const svi5FitCache = new Map();

  function _expKey(p) {
    return `${p.exp}_${(p.trading_class || 'SPXW').toUpperCase()}`;
  }

  function _getExpByKey(key) {
    return sc.expirations.find((e) => e.key === key) || sc.savedExpByKey[key] || sc.expirations[0] || null;
  }

  function _divYieldForExp(expObj) {
    return (expObj && typeof expObj.implied_q === 'number' && isFinite(expObj.implied_q))
      ? expObj.implied_q
      : DIV_YIELD;
  }

  function _divYieldForBucket(bucket) {
    return _divYieldForExp(_getExpByKey(bucket === 'back' ? sc.backKey : sc.frontKey));
  }

  function _vc() {
    return window.OvervixVarClock || null;
  }

  function _pd() {
    return window.OvervixProbDist || null;
  }

  function _collectNormalizedSurfaceSmiles() {
    const out = [];
    const seen = new Set();
    const ingest = (sm, dteHint) => {
      if (!sm || typeof sm !== 'object') return;
      const a = Number(sm.atm_iv);
      const p = Number(sm.put_iv);
      const c = Number(sm.call_iv);
      if (!(a > 0 && p > 0 && c > 0)) return;
      const dte = Math.max(0.25, Number(dteHint || sm.dte_exact || sm.dte || 30));
      const key = `${dte.toFixed(2)}_${a.toFixed(2)}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({
        dte,
        normRr: (p - c) / a,
        normBf: (0.5 * (p + c) - a) / a,
      });
    };
    Object.entries(sc.skewByKey || {}).forEach(([k, sm]) => {
      const meta = _getExpByKey(k);
      ingest(sm, sm && (sm.dte_exact || sm.dte) || (meta && meta.dteFrac));
    });
    (sc.surfaceSmiles || []).forEach((entry) => {
      if (entry && entry.smile) ingest(entry.smile, entry.dte);
    });
    out.sort((x, y) => x.dte - y.dte);
    return out;
  }

  function _interpSurfaceShape(targetCalDte, sortedSmiles) {
    if (!sortedSmiles || !sortedSmiles.length) {
      return { normRr: 0.22, normBf: 0.035, source: 'default' };
    }
    const d = Math.max(0.25, Number(targetCalDte || 30));
    if (d <= sortedSmiles[0].dte || sortedSmiles.length === 1) {
      return { normRr: sortedSmiles[0].normRr, normBf: sortedSmiles[0].normBf, source: 'surface' };
    }
    const last = sortedSmiles[sortedSmiles.length - 1];
    if (d >= last.dte) {
      return { normRr: last.normRr, normBf: last.normBf, source: 'surface' };
    }
    const lnD = Math.log(d);
    for (let i = 1; i < sortedSmiles.length; i++) {
      const s0 = sortedSmiles[i - 1];
      const s1 = sortedSmiles[i];
      if (d <= s1.dte) {
        const l0 = Math.log(Math.max(0.25, s0.dte));
        const l1 = Math.log(Math.max(0.25, s1.dte));
        const w = (l1 - l0) > 1e-6 ? Math.max(0, Math.min(1, (lnD - l0) / (l1 - l0))) : 0;
        return {
          normRr: s0.normRr + w * (s1.normRr - s0.normRr),
          normBf: s0.normBf + w * (s1.normBf - s0.normBf),
          source: 'surface',
        };
      }
    }
    return { normRr: last.normRr, normBf: last.normBf, source: 'surface' };
  }

  function _evalBucketSmileVol(K, F, bf) {
    const pd = _pd();
    const evalSmile = (pd && typeof pd.evalSmileVol === 'function') ? pd.evalSmileVol : null;
    if (!evalSmile || !bf || !(K > 0) || !(F > 0)) return null;
    const v3 = bf.fitSmooth3 ? evalSmile(K, F, bf.tEff, bf.fitSmooth3) : null;
    let v5 = null;
    if (bf.fitLive5 && bf.wLive > 1e-6 && bf.v5Atm0 > 1e-6) {
      const kScaled = Math.log(K / F) * bf.kScale5;
      const kStrike = bf.f0Live5 * Math.exp(kScaled);
      const rawV5 = evalSmile(kStrike, bf.f0Live5, bf.t0Live5, bf.fitLive5);
      if (rawV5 > 1e-6) {
        v5 = bf.sigAtm * (rawV5 / bf.v5Atm0);
      }
    }
    if (v5 !== null && v3 !== null) {
      return Math.pow(v5, bf.wLive) * Math.pow(v3, 1.0 - bf.wLive);
    }
    return v5 !== null ? v5 : v3;
  }

  function _fitBucketSvi(bucket, expObj, dteCal0, remCalDays, tEffYears, atmActiveIvPct, qEff, sortedSmiles, t0EffYears = null) {
    const pd = _pd();
    const evalSmile = (pd && typeof pd.evalSmileVol === 'function') ? pd.evalSmileVol : null;
    const tRemCalYr = Math.max(1e-6, remCalDays / 365.0);
    const carryFactor = Math.exp((RISK_FREE_RATE - qEff) * tRemCalYr);
    const fRef = sc.spot * carryFactor;
    const sigAtm = Math.max(0.02, atmActiveIvPct / 100.0);
    const tEff = Math.max(1800.0 / (365.0 * 86400.0), tEffYears);
    const sm = (expObj && expObj.key) ? sc.skewByKey[expObj.key] : null;
    const surfShape = _interpSurfaceShape(remCalDays, sortedSmiles);

    const hasLive3 = Boolean(
      sm &&
      typeof sm.atm_iv === 'number' && sm.atm_iv > 0 &&
      typeof sm.put_iv === 'number' && sm.put_iv > 0 &&
      typeof sm.call_iv === 'number' && sm.call_iv > 0
    );
    const remFrac = remCalDays / Math.max(0.1, dteCal0);
    const rawU = Math.max(0, Math.min(1, (remFrac - 0.45) / 0.35));
    const wLive = hasLive3 ? (rawU * rawU * (3.0 - 2.0 * rawU)) : 0.0;

    const liveNormRr = hasLive3 ? ((Number(sm.put_iv) - Number(sm.call_iv)) / Number(sm.atm_iv)) : surfShape.normRr;
    const liveNormBf = hasLive3 ? ((0.5 * (Number(sm.put_iv) + Number(sm.call_iv)) - Number(sm.atm_iv)) / Number(sm.atm_iv)) : surfShape.normBf;
    const effNormRr = wLive * liveNormRr + (1.0 - wLive) * surfShape.normRr;
    const effNormBf = wLive * liveNormBf + (1.0 - wLive) * surfShape.normBf;

    let fitSmooth3 = null;
    if (pd && typeof pd.fitDampedPoly3Point === 'function') {
      const sqrtT = Math.sqrt(tEff);
      const sigP = Math.max(0.02, sigAtm * (1.0 + effNormBf + 0.5 * effNormRr));
      const sigC = Math.max(0.02, sigAtm * (1.0 + effNormBf - 0.5 * effNormRr));
      const kP = -0.6745 * sigP * sqrtT + 0.5 * sigP * sigP * tEff;
      const kC = +0.6745 * sigC * sqrtT + 0.5 * sigC * sigC * tEff;
      fitSmooth3 = pd.fitDampedPoly3Point(fRef, tEff, sigAtm, sigP, sigC, kP, kC);
    }

    let fitLive5 = null;
    let t0Live5 = tEff;
    let f0Live5 = fRef;
    let v5Atm0 = sigAtm;
    if (hasLive3 && wLive > 1e-6 && pd && typeof pd.fitSVI5Point === 'function' && evalSmile) {
      t0Live5 = Math.max(tEff, t0EffYears || tEff);
      const tCal0Yr = Math.max(1e-6, dteCal0 / 365.0);
      f0Live5 = sc.spot * Math.exp((RISK_FREE_RATE - qEff) * tCal0Yr);
      const cacheKey = `${expObj.key}|${sm.atm_iv}|${sm.put_iv}|${sm.call_iv}|${sm.put10_iv || ''}|${sm.call10_iv || ''}|${sc.spot.toFixed(1)}|${t0Live5.toFixed(4)}|${qEff.toFixed(4)}`;
      let cached = svi5FitCache.get(cacheKey);
      if (cached === undefined) {
        const sigAtm0 = Math.max(0.02, Number(sm.atm_iv) / 100.0);
        const sqrtT0 = Math.sqrt(t0Live5);
        const sigP0 = Math.max(0.02, Number(sm.put_iv) / 100.0);
        const sigC0 = Math.max(0.02, Number(sm.call_iv) / 100.0);
        const hasAtmK = typeof sm.atm_strike === 'number' && sm.atm_strike > 0;
        const kAtm = hasAtmK ? Math.log(sm.atm_strike / f0Live5) : 0;
        const kP = (sm.put_strike && sm.put_strike > 0 && (hasAtmK ? sm.put_strike < sm.atm_strike : sm.put_strike < f0Live5))
          ? Math.log(sm.put_strike / f0Live5)
          : (-0.6745 * sigP0 * sqrtT0 + 0.5 * sigP0 * sigP0 * t0Live5);
        const kC = (sm.call_strike && sm.call_strike > 0 && (hasAtmK ? sm.call_strike > sm.atm_strike : sm.call_strike > f0Live5))
          ? Math.log(sm.call_strike / f0Live5)
          : (0.6745 * sigC0 * sqrtT0 + 0.5 * sigC0 * sigC0 * t0Live5);
        const pts5 = [
          { label: '25Δ Put', k: kP, sig: sigP0, weight: 3.0 },
          { label: 'ATM', k: kAtm, sig: sigAtm0, weight: 8.0 },
          { label: '25Δ Call', k: kC, sig: sigC0, weight: 3.0 },
        ];
        const add10 = (lbl, kStr, ivRaw, liqFlag, spreadPct, zEst) => {
          if (!(typeof ivRaw === 'number' && ivRaw > 0) || liqFlag === false) return;
          const sig10 = Math.max(0.02, Number(ivRaw) / 100.0);
          const refBase = hasAtmK ? sm.atm_strike : f0Live5;
          const okK = kStr && kStr > 0 && (zEst < 0 ? kStr < refBase : kStr > refBase);
          const kLog = okK ? Math.log(kStr / f0Live5) : (zEst * sig10 * sqrtT0 + 0.5 * sig10 * sig10 * t0Live5);
          const wt = typeof spreadPct === 'number' ? Math.min(1.6, Math.max(0.30, 0.12 / Math.max(0.05, spreadPct))) : 1.4;
          pts5.push({ label: lbl, k: kLog, sig: sig10, weight: wt });
        };
        add10('10Δ Put', sm.put10_strike, sm.put10_iv, sm.put10_liquid, sm.put10_spread_pct, -1.2816);
        add10('10Δ Call', sm.call10_strike, sm.call10_iv, sm.call10_liquid, sm.call10_spread_pct, +1.2816);

        let solved = pts5.filter((pt) => pt.weight > 0).length >= 4 ? pd.fitSVI5Point(f0Live5, t0Live5, pts5) : null;
        if (solved && solved.model !== 'svi_5pt') solved = null;
        const vAtm = solved ? evalSmile(f0Live5, f0Live5, t0Live5, solved) : null;
        cached = (solved && vAtm > 1e-6) ? { fit: solved, vAtm } : null;
        if (svi5FitCache.size >= 64) {
          const oldestKey = svi5FitCache.keys().next().value;
          svi5FitCache.delete(oldestKey);
        }
        svi5FitCache.set(cacheKey, cached);
      }
      if (cached) {
        fitLive5 = cached.fit;
        v5Atm0 = cached.vAtm;
      }
    }

    const kScale5 = (fitLive5 && tEff > 1e-8) ? Math.sqrt(t0Live5 / tEff) : 1.0;
    const source = fitSmooth3
      ? ((fitLive5 && wLive >= 0.5) ? 'SVI-5pt' : 'Smile-3pt')
      : 'RR-Slope';

    return {
      fit: fitSmooth3,
      fitSmooth3,
      fitLive5,
      t0Live5,
      f0Live5,
      v5Atm0,
      kScale5,
      wLive,
      sigAtm,
      fRef,
      carryFactor,
      tEff,
      source,
      normRr: effNormRr,
    };
  }

  function _buildBetaModelsForLegs(legs, legMetricsById, evalCtx) {
    const vc = _vc();
    const useVar = Boolean(evalCtx && evalCtx.useVarTime && vc);
    const sortedSmiles = _collectNormalizedSurfaceSmiles();
    const bucketCache = {};
    const modelsById = {};
    const slideWeight = sc.spotVolBeta <= 0.01 ? 0 : Math.min(1.0, sc.spotVolBeta / 0.5);

    for (let i = 0; i < legs.length; i++) {
      const leg = legs[i];
      const remCalDays = Math.max(0, leg.dte - evalCtx.elapsedCalDays);
      if (remCalDays <= 1e-8) {
        modelsById[leg.id] = { expired: true };
        continue;
      }

      const m = (legMetricsById && legMetricsById[leg.id]) ? legMetricsById[leg.id] : _getLegClockMetrics(leg, evalCtx.anchorEtMs || null);
      const baseActiveIv = useVar ? m.varIvPct : leg.iv;
      const remVarDays = evalCtx.isAtStart ? m.varDays0 : Math.max(0, m.varDays0 - evalCtx.varBurnedDays);
      const effRemDays = useVar ? remVarDays : remCalDays;
      const t30 = useVar ? BETA_VAR_T30 : BETA_CAL_T30;
      const tMin = useVar ? BETA_VAR_TMIN : BETA_CAL_TMIN;
      const effSmileDays = Math.max(effRemDays, tMin);
      const betaScale = Math.pow(effSmileDays / t30, -BETA_TERM_ALPHA);
      const betaAtm = sc.spotVolBeta * betaScale;

      const expObj = _getExpByKey(leg.bucket === 'back' ? sc.backKey : sc.frontKey);
      const qEff = _divYieldForBucket(leg.bucket);
      const tEffYears = useVar ? (effSmileDays / vc.EFF_DAYS_PER_YEAR) : (effSmileDays / 365.0);
      const t0EffYears = useVar ? (Math.max(m.varDays0, tMin) / vc.EFF_DAYS_PER_YEAR) : (Math.max(m.dteCal0, tMin) / 365.0);

      let atmActiveIv = baseActiveIv;
      if (expObj && expObj.atm_iv > 0) {
        if (useVar && vc) {
          if (typeof expObj.atm_iv_var === 'number' && expObj.atm_iv_var > 0 && Math.abs(m.dteCal0 - (expObj.dteFrac || m.dteCal0)) < 0.08) {
            atmActiveIv = Number(expObj.atm_iv_var);
          } else {
            atmActiveIv = (m.tVar0 > 1e-8 && m.tCal0 > 1e-8) ? vc.calIvToVarIv(Number(expObj.atm_iv), m.tCal0, m.tVar0) : Number(expObj.atm_iv);
          }
        } else {
          atmActiveIv = Number(expObj.atm_iv);
        }
      }

      if (!bucketCache[leg.bucket]) {
        bucketCache[leg.bucket] = _fitBucketSvi(leg.bucket, expObj, m.dteCal0, remCalDays, tEffYears, atmActiveIv, qEff, sortedSmiles, t0EffYears);
      }
      const bf = bucketCache[leg.bucket];
      const sigRefSvi = _evalBucketSmileVol(leg.strike, bf.fRef, bf);
      const fallbackSkewSlope = Math.max(0, (bf.normRr * atmActiveIv) / (1.35 * Math.max(0.5, atmActiveIv * Math.sqrt(bf.tEff))));

      let betaFixedLocal;
      if (sigRefSvi !== null && sigRefSvi > 1e-6) {
        const sigDown = _evalBucketSmileVol(leg.strike, bf.fRef * 0.995, bf);
        const sigUp = _evalBucketSmileVol(leg.strike, bf.fRef * 1.005, bf);
        if (sigDown !== null && sigUp !== null) {
          const mSkew = ((sigUp - sigDown) / sigRefSvi) * baseActiveIv;
          betaFixedLocal = betaAtm * (baseActiveIv / Math.max(1.0, atmActiveIv)) - slideWeight * mSkew;
        } else {
          betaFixedLocal = betaAtm * (baseActiveIv / Math.max(1.0, atmActiveIv)) - slideWeight * fallbackSkewSlope;
        }
      } else {
        betaFixedLocal = betaAtm * (baseActiveIv / Math.max(1.0, atmActiveIv)) - slideWeight * fallbackSkewSlope;
      }

      modelsById[leg.id] = {
        expired: false,
        betaAtm,
        betaScale,
        atmActiveIv: Math.max(5.0, atmActiveIv),
        baseActiveIv: Math.max(1.0, baseActiveIv),
        slideWeight,
        bucketFit: bf,
        sviFit: bf.fit,
        carryFactor: bf.carryFactor,
        tEff: bf.tEff,
        sigRefSvi,
        fallbackSkewSlope,
        betaFixedLocal,
        source: bf.source,
      };
    }
    return modelsById;
  }

  function _isVarClock() {
    return sc.clockMode === 'var' && Boolean(_vc());
  }

  function _getAnchorEtMs() {
    const vc = _vc();
    if (!vc) return null;
    if (sc.activeTrade && sc.activeHistorySnapIdx !== null && Array.isArray(sc.activeTrade.snapshots)) {
      const rSnap = sc.activeTrade.snapshots[sc.activeHistorySnapIdx];
      if (rSnap && rSnap.ts_utc) {
        const parsed = Date.parse(rSnap.ts_utc);
        if (Number.isFinite(parsed)) return vc.utcMsToEtPseudoMs(parsed);
      }
    }
    const nowEt = vc.nowEtPseudoMs();
    const fExp = _getExpByKey(sc.frontKey);
    if (fExp && vc.parseIsoDateParts(fExp.iso_date)) {
      const closeMs = vc.getExpiryCloseEtMs(fExp.iso_date, fExp.settlement);
      const liveRem = vc.computeCalDaysToExpiry(nowEt, fExp.iso_date, fExp.settlement);
      if (closeMs !== null && Math.abs(Number(sc.shortDTE || 0) - liveRem) >= 0.08) {
        return closeMs - Math.max(0, Number(sc.shortDTE || 0)) * 86400000;
      }
    }
    return nowEt;
  }

  function _getLegClockMetrics(leg, anchorEtMs) {
    const vc = _vc();
    const dteCal0 = Math.max(0, Number(leg.dte || 0));
    const tCal0 = dteCal0 / 365.0;
    const expObj = _getExpByKey(leg.bucket === 'back' ? sc.backKey : sc.frontKey);
    const hasIso = Boolean(vc && expObj && vc.parseIsoDateParts(expObj.iso_date) && anchorEtMs !== null);
    if (hasIso && dteCal0 > 0) {
      const rawVarDays0 = vc.computeVarDaysToExpiry(anchorEtMs, expObj.iso_date, expObj.settlement);
      const rawCalDays0 = vc.computeCalDaysToExpiry(anchorEtMs, expObj.iso_date, expObj.settlement);
      let varDays0 = (rawVarDays0 !== null && isFinite(rawVarDays0)) ? rawVarDays0 : dteCal0;
      if (rawCalDays0 > 0.01 && Math.abs(dteCal0 - rawCalDays0) >= 0.08) {
        varDays0 = varDays0 * (dteCal0 / rawCalDays0);
      }
      const tVar0 = varDays0 / vc.EFF_DAYS_PER_YEAR;
      const varIvPct = (tVar0 > 1e-8 && tCal0 > 1e-8) ? vc.calIvToVarIv(leg.iv, tCal0, tVar0) : leg.iv;
      return {
        dteCal0,
        tCal0,
        varDays0,
        tVar0,
        varIvPct,
        calIvPct: leg.iv,
        hasCalendar: true,
      };
    }
    return {
      dteCal0,
      tCal0,
      varDays0: dteCal0,
      tVar0: tCal0,
      varIvPct: leg.iv,
      calIvPct: leg.iv,
      hasCalendar: false,
    };
  }

  function _buildEvalMilestones(anchorEtMs, evalEndEtMs, isSingleFront, baseExp) {
    const vc = _vc();
    const spanMs = (anchorEtMs !== null && evalEndEtMs !== null) ? Math.max(0, evalEndEtMs - anchorEtMs) : 0;
    const endLbl = isSingleFront ? 'Expiry' : 'A Exp';
    if (!vc || anchorEtMs === null || evalEndEtMs === null || spanMs < 4 * 3600000 || !baseExp || !vc.parseIsoDateParts(baseExp.iso_date)) {
      return [
        { etMs: anchorEtMs, pct: 0, label: 'T+0 (Now)', title: 'Current evaluation time' },
        { etMs: anchorEtMs !== null ? anchorEtMs + 0.55 * spanMs : null, pct: 55, label: 'Mid (55%)', title: '55% elapsed' },
        { etMs: evalEndEtMs, pct: 100, label: endLbl, title: isSingleFront ? 'At expiry' : 'At front expiry' },
      ];
    }

    const loBound = anchorEtMs + 0.06 * spanMs;
    const hiBound = evalEndEtMs - 0.06 * spanMs;
    const candidates = [];
    const sDate = new Date(anchorEtMs);
    const eDate = new Date(evalEndEtMs);
    const endDayMs = Date.UTC(eDate.getUTCFullYear(), eDate.getUTCMonth(), eDate.getUTCDate());

    for (let dayMs = Date.UTC(sDate.getUTCFullYear(), sDate.getUTCMonth(), sDate.getUTCDate()); dayMs <= endDayMs; dayMs += 86400000) {
      const dt = new Date(dayMs);
      const y = dt.getUTCFullYear();
      const m = dt.getUTCMonth() + 1;
      const d = dt.getUTCDate();
      if (!vc.isNyseTradingDay(y, m, d)) continue;

      const prevDt = new Date(dayMs - 86400000);
      const postGap = !vc.isNyseTradingDay(prevDt.getUTCFullYear(), prevDt.getUTCMonth() + 1, prevDt.getUTCDate());
      const openMs = dayMs + 9 * 3600000 + 30 * 60000;
      const closeHr = vc.isNyseHalfDay(y, m, d) ? 13 : 16;
      const closeMs = dayMs + closeHr * 3600000;

      if (openMs > loBound && openMs < hiBound) {
        candidates.push({ ms: openMs, kind: 'open', postGap });
      }
      if (closeMs > loBound && closeMs < hiBound) {
        candidates.push({ ms: closeMs, kind: 'close', postGap: false });
      }
    }

    if (!candidates.length) {
      return [
        { etMs: anchorEtMs, pct: 0, label: 'T+0 (Now)', title: vc.formatEtTimestamp(anchorEtMs) },
        { etMs: anchorEtMs + 0.55 * spanMs, pct: 55, label: vc.formatEtTimestamp(anchorEtMs + 0.55 * spanMs, { shortDay: true }), title: vc.formatEtTimestamp(anchorEtMs + 0.55 * spanMs) },
        { etMs: evalEndEtMs, pct: 100, label: endLbl, title: vc.formatEtTimestamp(evalEndEtMs) },
      ];
    }

    const totalVar = vc.computeVarDaysBetween(anchorEtMs, evalEndEtMs);
    const targetVar = 0.55 * totalVar;
    let cMid = candidates[0];
    let bestDiff = Infinity;
    candidates.forEach((c) => {
      const vd = totalVar > 1e-6 ? vc.computeVarDaysBetween(anchorEtMs, c.ms) : (c.ms - anchorEtMs) / 86400000;
      const target = totalVar > 1e-6 ? targetVar : (0.55 * spanMs) / 86400000;
      const diff = Math.abs(vd - target);
      if (diff < bestDiff) {
        bestDiff = diff;
        cMid = c;
      }
    });

    const chosen = [cMid];
    const minSepMs = 0.12 * spanMs;
    const postGapOpen = candidates.find((c) => c.kind === 'open' && c.postGap && Math.abs(c.ms - cMid.ms) >= minSepMs);
    if (postGapOpen) {
      chosen.push(postGapOpen);
    } else {
      let bestAlt = null;
      let bestScore = -1;
      candidates.forEach((c) => {
        const sep = Math.abs(c.ms - cMid.ms);
        if (sep < minSepMs) return;
        const score = (c.kind === 'close' ? 1.2 : 1.0) * Math.min(sep, spanMs * 0.45);
        if (score > bestScore) {
          bestScore = score;
          bestAlt = c;
        }
      });
      if (bestAlt) chosen.push(bestAlt);
    }

    chosen.sort((a, b) => a.ms - b.ms);
    const anchorDayKey = `${sDate.getUTCFullYear()}-${sDate.getUTCMonth()}-${sDate.getUTCDate()}`;
    const fmtMidLabel = (ms) => {
      const dt = new Date(ms);
      const dk = `${dt.getUTCFullYear()}-${dt.getUTCMonth()}-${dt.getUTCDate()}`;
      if (dk === anchorDayKey) {
        const hh = String(dt.getUTCHours()).padStart(2, '0');
        const mm = String(dt.getUTCMinutes()).padStart(2, '0');
        return `Today ${hh}:${mm}`;
      }
      return vc.formatEtTimestamp(ms, { shortDay: true });
    };

    const list = [
      { etMs: anchorEtMs, pct: 0, label: 'T+0 (Now)', title: vc.formatEtTimestamp(anchorEtMs) },
    ];
    chosen.forEach((c) => {
      list.push({
        etMs: c.ms,
        pct: spanMs > 0 ? Math.round(((c.ms - anchorEtMs) / spanMs) * 100) : 50,
        label: fmtMidLabel(c.ms),
        title: vc.formatEtTimestamp(c.ms),
      });
    });
    list.push({
      etMs: evalEndEtMs,
      pct: 100,
      label: endLbl,
      title: `${isSingleFront ? 'Expiry' : 'Front Expiry'}: ${vc.formatEtTimestamp(evalEndEtMs)}`,
    });
    return list;
  }

  function _resolveEvalContext(hasFrontLegs, isSingleFront, anchorEtMs) {
    const vc = _vc();
    const baseExp = _getExpByKey(hasFrontLegs ? sc.frontKey : sc.backKey);
    const evalBaseDte = hasFrontLegs ? sc.shortDTE : sc.longDTE;
    const spanMs = Math.max(0, Number(evalBaseDte || 0) * 86400000);
    const evalEndEtMs = anchorEtMs !== null ? anchorEtMs + spanMs : null;

    let evalEtMs = null;
    if (anchorEtMs !== null && evalEndEtMs !== null) {
      if (sc.evalTimestampEtMs !== null && isFinite(sc.evalTimestampEtMs)) {
        evalEtMs = Math.max(anchorEtMs, Math.min(evalEndEtMs, sc.evalTimestampEtMs));
        sc.evalTimePct = spanMs > 0 ? Math.round(((evalEtMs - anchorEtMs) / spanMs) * 100) : 0;
      } else {
        evalEtMs = anchorEtMs + (sc.evalTimePct / 100) * spanMs;
      }
    }

    const elapsedCalDays = (anchorEtMs !== null && evalEtMs !== null)
      ? Math.max(0, (evalEtMs - anchorEtMs) / 86400000)
      : (sc.evalTimePct / 100) * evalBaseDte;
    const varBurnedDays = (vc && anchorEtMs !== null && evalEtMs !== null)
      ? vc.computeVarDaysBetween(anchorEtMs, evalEtMs)
      : elapsedCalDays;
    const isAtStart = sc.evalTimePct <= 0 || (anchorEtMs !== null && evalEtMs !== null && (evalEtMs - anchorEtMs) <= 60000);
    const isAtEnd = sc.evalTimePct >= 100 || (evalEndEtMs !== null && evalEtMs !== null && (evalEndEtMs - evalEtMs) <= 60000);
    const milestones = _buildEvalMilestones(anchorEtMs, evalEndEtMs, isSingleFront, baseExp);

    return {
      useVarTime: _isVarClock(),
      anchorEtMs,
      evalEndEtMs,
      evalEtMs,
      evalBaseDte,
      elapsedCalDays,
      varBurnedDays,
      isAtStart,
      isAtEnd,
      milestones,
    };
  }

  function _strikeStep(expObj) {
    if (!expObj) return 5;
    if (expObj.trading_class === 'SPX') return 25;
    const dte = Number(expObj.dte_days || 0);
    if (dte <= 14) return 5;
    const dt = new Date(`${expObj.iso_date}T12:00:00Z`);
    const wd = dt.getUTCDay();
    if (wd === 5 && dte <= 45) return 5;
    return 25;
  }

  function _snapStrike(raw, step) {
    return Math.max(100, Math.round(raw / step) * step);
  }

  function _legInfoForExpiry(expObj, role) {
    if (!expObj) return { strike: _snapStrike(sc.spot, 5), iv: 18.0, mid: null };
    const smile = sc.skewByKey[expObj.key];
    const step = _strikeStep(expObj);
    const atmBaseIV = Number(expObj.atm_iv || expObj.atm_iv_var || 18.0);
    const tYr = Math.max(expObj.dteFrac / 365.0, 0.25 / 365.0);
    const fwd = sc.spot * Math.exp((RISK_FREE_RATE - DIV_YIELD) * tYr);

    if (smile) {
      if (role === 'atm' && smile.atm_strike && typeof smile.atm_iv === 'number') {
        return {
          strike: Number(smile.atm_strike),
          iv: Number(smile.atm_iv),
          mid: (typeof smile.atm_mid === 'number') ? Number(smile.atm_mid) : null,
        };
      }
      if (role === 'call25' && smile.call_strike && typeof smile.call_iv === 'number') {
        return {
          strike: Number(smile.call_strike),
          iv: Number(smile.call_iv),
          mid: (typeof smile.call_mid === 'number') ? Number(smile.call_mid) : null,
        };
      }
      if (role === 'put25' && smile.put_strike && typeof smile.put_iv === 'number') {
        return {
          strike: Number(smile.put_strike),
          iv: Number(smile.put_iv),
          mid: (typeof smile.put_mid === 'number') ? Number(smile.put_mid) : null,
        };
      }
    }

    const sig = Math.max(0.05, atmBaseIV / 100.0);
    const sqT = Math.sqrt(tYr);
    if (role === 'call25') {
      const rawK = fwd * Math.exp(0.6745 * sig * sqT + 0.5 * sig * sig * tYr);
      return { strike: _snapStrike(rawK, step), iv: Math.max(5, +(atmBaseIV - 1.5).toFixed(1)), mid: null };
    }
    if (role === 'put25') {
      const rawK = fwd * Math.exp(-0.6745 * sig * sqT + 0.5 * sig * sig * tYr);
      return { strike: _snapStrike(rawK, step), iv: Math.max(5, +(atmBaseIV + 3.0).toFixed(1)), mid: null };
    }
    const atmK = _snapStrike(fwd, step);
    const midEst = (step === 5 && typeof expObj.mid === 'number' && Math.abs(atmK - (expObj.atm_strike || atmK)) <= 5) ? Number(expObj.mid) : null;
    return { strike: atmK, iv: +atmBaseIV.toFixed(1), mid: midEst };
  }

  function _legInfoForDelta(expObj, optType, absDelta) {
    return _solveLegForTargetDelta(expObj, optType, Number(absDelta || 0.5) * 100);
  }

  function _currentBsmDeltaPts(strike, dteDays, ivPct, optType, expObj = null) {
    const tYr = Math.max(0.02, Number(dteDays || 1)) / 365.0;
    const sig = Math.max(1, Number(ivPct || 18)) / 100.0;
    const qEff = _divYieldForExp(expObj);
    const d = bsm(sc.spot, Number(strike || sc.spot), tYr, RISK_FREE_RATE, qEff, sig, optType === 'put' ? 'put' : 'call').delta;
    return Math.min(99, Math.max(1, Math.round(Math.abs(d) * 100)));
  }

  function _estimateWingIvFromSmile(smile, atmBaseIV, type, dAbs, effDte = 30) {
    const interpOne = (sm, baseAtm) => {
      const aIv = Number(sm.atm_iv);
      if (!(aIv > 0)) return null;
      if (Math.abs(dAbs - 0.5) < 1e-6) return baseAtm;
      const ratio = baseAtm / aIv;
      if (type === 'put' && typeof sm.put_iv === 'number') {
        const p25Iv = Number(sm.put_iv);
        let rawIv;
        if (dAbs < 0.25 && typeof sm.put10_iv === 'number' && sm.put10_liquid !== false) {
          rawIv = p25Iv + (0.25 - dAbs) * ((Number(sm.put10_iv) - p25Iv) / 0.15);
        } else {
          const slope25 = (p25Iv - aIv) / 0.25;
          rawIv = dAbs <= 0.5 ? aIv + (0.5 - dAbs) * slope25 : aIv - (dAbs - 0.5) * Math.max(3, slope25 * 0.4);
        }
        return rawIv * ratio;
      }
      if (type === 'call' && typeof sm.call_iv === 'number') {
        const c25Iv = Number(sm.call_iv);
        let rawIv;
        if (dAbs < 0.25 && typeof sm.call10_iv === 'number' && sm.call10_liquid !== false) {
          rawIv = c25Iv + (0.25 - dAbs) * ((Number(sm.call10_iv) - c25Iv) / 0.15);
        } else {
          const slope25 = (c25Iv - aIv) / 0.25;
          rawIv = dAbs <= 0.5 ? aIv + (0.5 - dAbs) * slope25 : aIv - (dAbs - 0.5) * Math.min(-3, slope25 * 0.4);
        }
        return rawIv * ratio;
      }
      return null;
    };

    if (smile && typeof smile.atm_iv === 'number') {
      const exact = interpOne(smile, Number(smile.atm_iv));
      if (exact !== null) return { iv: exact, hasLive: true };
    }

    const loadedEntries = [];
    Object.entries(sc.skewByKey || {}).forEach(([k, sm]) => {
      if (sm && typeof sm.atm_iv === 'number') {
        const expMeta = _getExpByKey(k);
        const smDte = Number(sm.dte_exact || sm.dte || expMeta?.dteFrac || effDte);
        loadedEntries.push({ sm, dteDiff: Math.abs(smDte - effDte) });
      }
    });
    (sc.surfaceSmiles || []).forEach((entry) => {
      const sm = entry && entry.smile;
      if (sm && typeof sm.atm_iv === 'number') {
        const smDte = Number(entry.dte || sm.dte_exact || sm.dte || effDte);
        loadedEntries.push({ sm, dteDiff: Math.abs(smDte - effDte) });
      }
    });
    loadedEntries.sort((a, b) => a.dteDiff - b.dteDiff);
    if (loadedEntries.length) {
      for (let i = 0; i < loadedEntries.length; i++) {
        const cand = interpOne(loadedEntries[i].sm, atmBaseIV);
        if (cand !== null) return { iv: cand, hasLive: false };
      }
    }

    const fallback = (type === 'put')
      ? (dAbs <= 0.5 ? atmBaseIV + (0.5 - dAbs) * 16.0 : atmBaseIV - (dAbs - 0.5) * 12.0)
      : (dAbs <= 0.5 ? atmBaseIV - (0.5 - dAbs) * 12.0 : atmBaseIV + (dAbs - 0.5) * 16.0);
    return { iv: fallback, hasLive: false };
  }

  function _solveLegForTargetDelta(expObj, optType, targetDeltaPts, dteOverride = null) {
    const fallbackExp = expObj || {
      dteFrac: (Number.isFinite(dteOverride) && dteOverride > 0) ? dteOverride : 30,
      atm_iv: 18.0,
      trading_class: 'SPXW',
      dte_days: Math.round(dteOverride || 30),
      iso_date: '',
    };
    const type = optType === 'put' ? 'put' : 'call';
    const dAbs = Math.min(0.99, Math.max(0.01, Math.abs(Number(targetDeltaPts || 50)) / 100.0));
    const effDte = (Number.isFinite(dteOverride) && dteOverride > 0) ? dteOverride : Math.max(0.02, Number(fallbackExp.dteFrac || 1));
    const smile = fallbackExp.key ? sc.skewByKey[fallbackExp.key] : null;
    const hasCustomDteDrift = smile && Math.abs(effDte - Number(fallbackExp.dteFrac || effDte)) >= 0.5;

    const step = _strikeStep(fallbackExp);
    const atmBaseIV = Number(fallbackExp.atm_iv || fallbackExp.atm_iv_var || 18.0);
    const ivInfo = _estimateWingIvFromSmile(smile, atmBaseIV, type, dAbs, effDte);
    const estIV = Math.min(120, Math.max(5, +(ivInfo.iv).toFixed(ivInfo.hasLive ? 2 : 1)));

    const tYr = Math.max(effDte / 365.0, 1800.0 / (365.0 * 86400.0));
    const qEff = _divYieldForExp(fallbackExp);
    const fwd = sc.spot * Math.exp((RISK_FREE_RATE - qEff) * tYr);
    const discQ = Math.exp(qEff * tYr);
    const targetN = type === 'call'
      ? Math.min(0.995, Math.max(0.005, dAbs * discQ))
      : Math.min(0.995, Math.max(0.005, (1 - dAbs) * discQ));
    const d1 = normInv(targetN);
    const sig = estIV / 100.0;
    const sqT = Math.sqrt(tYr);
    const rawK = fwd * Math.exp(-d1 * sig * sqT + 0.5 * sig * sig * tYr);

    const kLo = Math.max(100, Math.floor(rawK / step) * step);
    const kHi = Math.max(100, Math.ceil(rawK / step) * step);
    const errLo = Math.abs(Math.abs(bsm(sc.spot, kLo, tYr, RISK_FREE_RATE, qEff, sig, type).delta) - dAbs);
    const errHi = Math.abs(Math.abs(bsm(sc.spot, kHi, tYr, RISK_FREE_RATE, qEff, sig, type).delta) - dAbs);
    const bestK = (errHi < errLo) ? kHi : kLo;

    let midVal = null;
    if (smile && !hasCustomDteDrift) {
      if (bestK === Number(smile.atm_strike) && type === 'call' && typeof smile.atm_mid === 'number') midVal = Number(smile.atm_mid);
      else if (type === 'put' && bestK === Number(smile.put_strike) && typeof smile.put_mid === 'number') midVal = Number(smile.put_mid);
      else if (type === 'call' && bestK === Number(smile.call_strike) && typeof smile.call_mid === 'number') midVal = Number(smile.call_mid);
      else if (type === 'put' && bestK === Number(smile.put10_strike) && typeof smile.put10_mid === 'number') midVal = Number(smile.put10_mid);
      else if (type === 'call' && bestK === Number(smile.call10_strike) && typeof smile.call10_mid === 'number') midVal = Number(smile.call10_mid);
    }

    return { strike: bestK, iv: estIV, mid: midVal };
  }

  function _estimateIvAtStrikeForExp(expObj, optType, strike, dteOverride = null) {
    if (!expObj) return 18.0;
    const effDte = (Number.isFinite(dteOverride) && dteOverride > 0) ? dteOverride : Math.max(0.02, Number(expObj.dteFrac || 1));
    const atmBaseIV = Number(expObj.atm_iv || expObj.atm_iv_var || 18.0);
    const qEff = _divYieldForExp(expObj);
    const dAtStrike = bsm(sc.spot, strike, effDte / 365.0, RISK_FREE_RATE, qEff, Math.max(5, atmBaseIV) / 100.0, optType === 'put' ? 'put' : 'call').delta;
    return _solveLegForTargetDelta(expObj, optType, Math.abs(dAtStrike) * 100, effDte).iv;
  }

  function _syncTargetDeltasFromCurrentStrikes() {
    const fExp = _getExpByKey(sc.frontKey);
    const bExp = _getExpByKey(sc.backKey);
    sc.shortTargetDelta = _currentBsmDeltaPts(sc.shortStrike, sc.shortDTE, sc.shortIV, sc.type, fExp);
    sc.longTargetDelta = _currentBsmDeltaPts(sc.longStrike, sc.longDTE, sc.longIV, sc.type, bExp);
    sc.dblPutTargetDelta = _currentBsmDeltaPts(sc.dblPutStrike, sc.shortDTE, sc.dblPutShortIV, 'put', fExp);
    sc.dblCallTargetDelta = _currentBsmDeltaPts(sc.dblCallStrike, sc.shortDTE, sc.dblCallShortIV, 'call', fExp);
    (sc.customLegs || []).forEach((leg) => {
      const isBack = leg.bucket === 'back';
      leg.targetDelta = _currentBsmDeltaPts(leg.strike, isBack ? sc.longDTE : sc.shortDTE, leg.iv, leg.type, isBack ? bExp : fExp);
    });
  }

  function _applyTargetDeltaToLeg(role, deltaPts, opts = {}) {
    const updateDom = opts.updateDom !== false;
    const dClamped = Math.min(99, Math.max(1, Math.abs(Number(deltaPts || 50))));
    const fExp = _getExpByKey(sc.frontKey);
    const bExp = _getExpByKey(sc.backKey);

    if (role && typeof role === 'object' && typeof role.customIdx === 'number') {
      const idx = role.customIdx;
      const leg = sc.customLegs[idx];
      if (!leg) return;
      leg.targetDelta = dClamped;
      const isBack = leg.bucket === 'back';
      const expObj = isBack ? bExp : fExp;
      const dte = isBack ? sc.longDTE : sc.shortDTE;
      const solved = _solveLegForTargetDelta(expObj, leg.type, dClamped, dte);
      leg.strike = solved.strike;
      leg.iv = solved.iv;
      leg.override = null;
      if (updateDom) {
        const ivInp = document.querySelector(`input[data-sc-cleg-field="iv"][data-sc-cleg-idx="${idx}"]`);
        const ovrInp = document.querySelector(`input[data-sc-cleg-field="override"][data-sc-cleg-idx="${idx}"]`);
        if (ivInp) ivInp.value = String(leg.iv);
        if (ovrInp) ovrInp.value = '';
      }
      return;
    }

    if (role === 'short') {
      sc.shortTargetDelta = dClamped;
      const solved = _solveLegForTargetDelta(fExp, sc.type, dClamped, sc.shortDTE);
      sc.shortStrike = solved.strike;
      sc.shortIV = solved.iv;
      sc.shortOverride = null;
      if (updateDom) { _setVal('sc-short-iv', sc.shortIV); _setVal('sc-short-mid', ''); }
    } else if (role === 'long') {
      sc.longTargetDelta = dClamped;
      const solved = _solveLegForTargetDelta(bExp, sc.type, dClamped, sc.longDTE);
      sc.longStrike = solved.strike;
      sc.longIV = solved.iv;
      sc.longOverride = null;
      if (updateDom) { _setVal('sc-long-iv', sc.longIV); _setVal('sc-long-mid', ''); }
    } else if (role === 'dblPut' || role === 'dblCall') {
      const isPut = role === 'dblPut';
      const solvedFront = _solveLegForTargetDelta(fExp, isPut ? 'put' : 'call', dClamped, sc.shortDTE);
      const backIv = _estimateIvAtStrikeForExp(bExp, isPut ? 'put' : 'call', solvedFront.strike, sc.longDTE);
      if (isPut) {
        sc.dblPutTargetDelta = dClamped;
        sc.dblPutStrike = solvedFront.strike;
        sc.dblPutShortIV = solvedFront.iv;
        sc.dblPutLongIV = backIv;
        sc.dblPutShortOverride = null;
        sc.dblPutLongOverride = null;
        if (updateDom) {
          _setVal('sc-dbl-put-siv', sc.dblPutShortIV);
          _setVal('sc-dbl-put-liv', sc.dblPutLongIV);
          _setVal('sc-dbl-put-smid', '');
          _setVal('sc-dbl-put-lmid', '');
        }
      } else {
        sc.dblCallTargetDelta = dClamped;
        sc.dblCallStrike = solvedFront.strike;
        sc.dblCallShortIV = solvedFront.iv;
        sc.dblCallLongIV = backIv;
        sc.dblCallShortOverride = null;
        sc.dblCallLongOverride = null;
        if (updateDom) {
          _setVal('sc-dbl-call-siv', sc.dblCallShortIV);
          _setVal('sc-dbl-call-liv', sc.dblCallLongIV);
          _setVal('sc-dbl-call-smid', '');
          _setVal('sc-dbl-call-lmid', '');
        }
      }
    }
  }

  function _reapplyAllTargetDeltas(opts = { updateDom: true }) {
    if (sc.mode === 'double') {
      _applyTargetDeltaToLeg('dblPut', sc.dblPutTargetDelta, opts);
      _applyTargetDeltaToLeg('dblCall', sc.dblCallTargetDelta, opts);
    } else if (sc.mode === 'custom') {
      (sc.customLegs || []).forEach((_, idx) => _applyTargetDeltaToLeg({ customIdx: idx }, sc.customLegs[idx].targetDelta, opts));
    } else {
      _applyTargetDeltaToLeg('short', sc.shortTargetDelta, opts);
      _applyTargetDeltaToLeg('long', sc.longTargetDelta, opts);
    }
  }

  function _findClosestExpiry(targetDte, minDte, maxDte, excludeKey) {
    const list = sc.expirations || [];
    if (!list.length) return null;
    const pool = list.filter((e) => e && e.key !== excludeKey);
    const candidates = pool.length ? pool : list;
    const inBand = candidates.filter((e) => e.dte_days >= minDte && e.dte_days <= maxDte);
    const search = inBand.length ? inBand : candidates;
    return search.reduce((best, cur) => (Math.abs(cur.dte_days - targetDte) < Math.abs(best.dte_days - targetDte) ? cur : best), search[0]);
  }

  function resolvePlaybookTradeSpec(setupId, structureText) {
    const txt = String(structureText || '').trim();
    if (!txt) return null;

    if (/vx1\s*\/\s*.*vx2|futures calendar/i.test(txt)) return null;
    if (/vix call spread/i.test(txt) && !/put diagonal/i.test(txt)) return null;
    if (/roll long put strikes down/i.test(txt)) return null;

    if (/double calendar/i.test(txt)) {
      return {
        mode: 'double',
        frontDte: 9, frontMin: 5, frontMax: 14,
        backDte: 30, backMin: 21, backMax: 45,
        strategyLabel: 'Double Calendar',
        spotMove: 0.0, evalTimePct: 55, ivShift: -1.0, heatmapMode: 'back',
        hint: '25Δ Put + 25Δ Call Double Calendar (Front vs Back)',
      };
    }

    if (/long 30d\s*\/\s*short 10-14d spx put calendar/i.test(txt)) {
      return {
        mode: 'single', type: 'put',
        frontDte: 12, frontMin: 7, frontMax: 16,
        backDte: 30, backMin: 23, backMax: 45,
        frontDelta: 0.50, backDelta: 0.50,
        spotMove: 0.5, evalTimePct: 55, frontIvShift: -2.5, ivShift: -1.0, heatmapMode: 'back',
        strategyLabel: 'Put Calendar',
        hint: 'Long 30D / Short 10-14D ATM Put Calendar',
      };
    }

    if (/long calendar.*7-10d/i.test(txt)) {
      return {
        mode: 'single', type: 'call',
        frontDte: 9, frontMin: 5, frontMax: 14,
        backDte: 30, backMin: 21, backMax: 45,
        frontDelta: 0.50, backDelta: 0.50,
        spotMove: 0.0, evalTimePct: 55, ivShift: -1.0, heatmapMode: 'back',
        strategyLabel: 'ATM Call Calendar',
        hint: 'Short 7-10D / Long 30D ATM Call Calendar',
      };
    }

    if (/7dte short 30.*15.*put spread/i.test(txt)) {
      return {
        mode: 'custom', singleExp: true,
        frontDte: 7, frontMin: 5, frontMax: 11,
        backDte: 21, backMin: 14, backMax: 35,
        legsSpec: [
          { side: -1, ratio: 1, bucket: 'front', type: 'put', delta: 0.30 },
          { side:  1, ratio: 1, bucket: 'front', type: 'put', delta: 0.15 },
        ],
        spotMove: 1.0, evalTimePct: 55, frontIvShift: -2.0, ivShift: 0.0, heatmapMode: 'front',
        strategyLabel: 'Short Put Spread',
        hint: '7DTE Short 30Δ / Long 15Δ Bull Put Credit Spread',
      };
    }

    if (/7dte short 30.*15.*call spread/i.test(txt)) {
      return {
        mode: 'custom', singleExp: true,
        frontDte: 7, frontMin: 5, frontMax: 11,
        backDte: 21, backMin: 14, backMax: 35,
        legsSpec: [
          { side: -1, ratio: 1, bucket: 'front', type: 'call', delta: 0.30 },
          { side:  1, ratio: 1, bucket: 'front', type: 'call', delta: 0.15 },
        ],
        spotMove: -1.0, evalTimePct: 55, frontIvShift: 0.0, ivShift: 0.0, heatmapMode: 'front',
        strategyLabel: 'Short Call Spread',
        hint: '7DTE Short 30Δ / Long 15Δ Bear Call Credit Spread',
      };
    }

    if (/bull risk reversal/i.test(txt)) {
      return {
        mode: 'custom', singleExp: true,
        frontDte: 21, frontMin: 14, frontMax: 35,
        backDte: 45, backMin: 30, backMax: 65,
        legsSpec: [
          { side: -1, ratio: 1, bucket: 'front', type: 'put',  delta: 0.25 },
          { side:  1, ratio: 1, bucket: 'front', type: 'call', delta: 0.25 },
        ],
        spotMove: 1.5, evalTimePct: 55, frontIvShift: -2.0, ivShift: 0.0, heatmapMode: 'front',
        strategyLabel: 'Bull Risk Reversal',
        hint: 'Short 25Δ Put + Long 25Δ Call (Put-Skew Financed)',
      };
    }

    if (/otm call spread/i.test(txt)) {
      return {
        mode: 'custom', singleExp: true,
        frontDte: 14, frontMin: 7, frontMax: 25,
        backDte: 35, backMin: 25, backMax: 50,
        legsSpec: [
          { side:  1, ratio: 1, bucket: 'front', type: 'call', delta: 0.35 },
          { side: -1, ratio: 1, bucket: 'front', type: 'call', delta: 0.15 },
        ],
        spotMove: 1.5, evalTimePct: 55, frontIvShift: -2.0, ivShift: 0.0, heatmapMode: 'front',
        strategyLabel: 'OTM Call Spread',
        hint: 'Long 35Δ / Short 15Δ Bull Call Vertical',
      };
    }

    if (/broken-wing call fly/i.test(txt)) {
      return {
        mode: 'custom', singleExp: true, brokenWingCallFly: true,
        frontDte: 14, frontMin: 7, frontMax: 25,
        backDte: 35, backMin: 25, backMax: 50,
        legsSpec: [
          { side:  1, ratio: 1, bucket: 'front', type: 'call', delta: 0.40 },
          { side: -1, ratio: 2, bucket: 'front', type: 'call', delta: 0.25 },
          { side:  1, ratio: 1, bucket: 'front', type: 'call', delta: 0.10 },
        ],
        spotMove: 1.5, evalTimePct: 55, frontIvShift: -2.0, ivShift: 0.0, heatmapMode: 'front',
        strategyLabel: 'Broken-Wing Call Fly',
        hint: '+1 40Δ / -2 25Δ / +1 10Δ Call Broken-Wing Fly',
      };
    }

    if (/1x2 call ratio backspread/i.test(txt)) {
      return {
        mode: 'custom', singleExp: true,
        frontDte: 10, frontMin: 5, frontMax: 16,
        backDte: 30, backMin: 21, backMax: 45,
        legsSpec: [
          { side: -1, ratio: 1, bucket: 'front', type: 'call', delta: 0.50 },
          { side:  1, ratio: 2, bucket: 'front', type: 'call', delta: 0.25 },
        ],
        spotMove: 2.2, evalTimePct: 55, frontIvShift: -2.0, ivShift: 0.0, heatmapMode: 'front',
        strategyLabel: '1x2 Call Backspread',
        hint: 'Short 1x ATM Call / Long 2x 25Δ Call (Gap Convexity)',
      };
    }

    if (/long 21d 60.*short 7d 30.*put diagonal/i.test(txt)) {
      return {
        mode: 'single', type: 'put',
        frontDte: 7, frontMin: 5, frontMax: 11,
        backDte: 21, backMin: 16, backMax: 30,
        frontDelta: 0.30, backDelta: 0.60,
        spotMove: -1.2, evalTimePct: 55, frontIvShift: 1.0, ivShift: 1.5, heatmapMode: 'back',
        strategyLabel: 'Put Diagonal',
        hint: 'Short 7D 30Δ Put / Long 21D 60Δ ITM Put Diagonal',
      };
    }

    if (/short calendar/i.test(txt)) {
      return {
        mode: 'custom', singleExp: false,
        frontDte: 10, frontMin: 7, frontMax: 15,
        backDte: 45, backMin: 30, backMax: 65,
        legsSpec: [
          { side:  1, ratio: 1, bucket: 'front', type: 'put', delta: 0.50 },
          { side: -1, ratio: 1, bucket: 'back',  type: 'put', delta: 0.50 },
        ],
        spotMove: -1.5, evalTimePct: 45, frontIvShift: 3.0, ivShift: 1.0, heatmapMode: 'front',
        strategyLabel: 'Short Calendar',
        hint: 'Long 7-14D Gamma / Short 30-60D Vega (Reverse Calendar)',
      };
    }

    if (/put diagonal \(30-60d otm/i.test(txt)) {
      return {
        mode: 'single', type: 'put',
        frontDte: 7, frontMin: 5, frontMax: 11,
        backDte: 45, backMin: 30, backMax: 65,
        frontDelta: 0.25, backDelta: 0.35,
        spotMove: -1.5, evalTimePct: 55, frontIvShift: 1.5, ivShift: 2.0, heatmapMode: 'back',
        strategyLabel: 'Put Diagonal',
        hint: 'Short 5-10D 25Δ Put / Long 30-60D 35Δ OTM Put Diagonal',
      };
    }

    if (/1x2 put ratio backspread|put backspread/i.test(txt)) {
      const isTakeProfit = /take profit/i.test(txt);
      return {
        mode: 'custom', singleExp: true,
        frontDte: 30, frontMin: 21, frontMax: 45,
        backDte: 60, backMin: 45, backMax: 90,
        legsSpec: [
          { side: -1, ratio: 1, bucket: 'front', type: 'put', delta: 0.50 },
          { side:  1, ratio: 2, bucket: 'front', type: 'put', delta: 0.25 },
        ],
        spotMove: isTakeProfit ? 1.2 : -2.5,
        evalTimePct: isTakeProfit ? 30 : 45,
        frontIvShift: isTakeProfit ? -3.0 : 3.0,
        ivShift: 0.0,
        heatmapMode: 'front',
        strategyLabel: '1x2 Put Backspread',
        hint: isTakeProfit ? 'Existing -1/+2 Put Backspread (Monetize / Vol Crush Risk)' : 'Short 1x ATM Put / Long 2x 25Δ Put Backspread',
      };
    }

    if (/hold \/ add 21-60d put spreads/i.test(txt)) {
      return {
        mode: 'custom', singleExp: true,
        frontDte: 35, frontMin: 21, frontMax: 60,
        backDte: 60, backMin: 45, backMax: 90,
        legsSpec: [
          { side:  1, ratio: 1, bucket: 'front', type: 'put', delta: 0.40 },
          { side: -1, ratio: 1, bucket: 'front', type: 'put', delta: 0.20 },
        ],
        spotMove: -2.0, evalTimePct: 45, frontIvShift: 2.5, ivShift: 0.0, heatmapMode: 'front',
        strategyLabel: 'Bear Put Spread',
        hint: '21-60D Long 40Δ / Short 20Δ Put Vertical',
      };
    }

    if (/put spread \/ diagonal|vix call spreads \/ put diagonals/i.test(txt)) {
      return {
        mode: 'single', type: 'put',
        frontDte: 10, frontMin: 5, frontMax: 15,
        backDte: 35, backMin: 21, backMax: 60,
        frontDelta: 0.25, backDelta: 0.40,
        spotMove: -1.5, evalTimePct: 50, frontIvShift: 2.0, ivShift: 2.5, heatmapMode: 'back',
        strategyLabel: 'Put Diagonal',
        hint: 'Short 7-14D 25Δ Put / Long 21-60D 40Δ Put Diagonal',
      };
    }

    if (/scale out 21-60d long puts/i.test(txt)) {
      return {
        mode: 'custom', singleExp: true,
        frontDte: 35, frontMin: 21, frontMax: 60,
        backDte: 60, backMin: 45, backMax: 90,
        legsSpec: [
          { side: 1, ratio: 1, bucket: 'front', type: 'put', delta: 0.30 },
        ],
        spotMove: 1.2, evalTimePct: 30, frontIvShift: -3.0, ivShift: 0.0, heatmapMode: 'front',
        strategyLabel: 'Long Put',
        hint: '21-60D Long 30Δ Put (Evaluate Rebound / Vol-Crush Exit)',
      };
    }

    if (/30d 25d put rich vs 90d/i.test(txt)) {
      return {
        mode: 'single', type: 'put',
        frontDte: 30, frontMin: 21, frontMax: 42,
        backDte: 90, backMin: 70, backMax: 120,
        frontDelta: 0.25, backDelta: 0.25,
        spotMove: 0.0, evalTimePct: 45, frontIvShift: -1.5, ivShift: -0.5, heatmapMode: 'back',
        strategyLabel: '30D/90D Put Cal',
        hint: 'Sell 30D 25Δ Put / Buy 90D 25Δ Put',
      };
    }

    if (/25d call crushed|buy short-dated otm call|buy 9d 25d call/i.test(txt)) {
      return {
        mode: 'custom', singleExp: false,
        frontDte: 9, frontMin: 5, frontMax: 15,
        backDte: 30, backMin: 21, backMax: 45,
        legsSpec: [
          { side:  1, ratio: 1, bucket: 'front', type: 'call', delta: 0.25 },
          { side: -1, ratio: 1, bucket: 'back',  type: 'call', delta: 0.25 },
        ],
        spotMove: 1.0, evalTimePct: 50, frontIvShift: 1.5, ivShift: 0.0, heatmapMode: 'front',
        strategyLabel: 'Reverse Call Cal',
        hint: 'Long Near 25Δ Call / Short 30D 25Δ Call (Equal-Delta Skew)',
      };
    }

    if (/30d\/90d call|30d 25d call rich/i.test(txt)) {
      return {
        mode: 'single', type: 'call',
        frontDte: 30, frontMin: 21, frontMax: 45,
        backDte: 90, backMin: 60, backMax: 120,
        frontDelta: 0.25, backDelta: 0.25,
        spotMove: 0.0, evalTimePct: 45, frontIvShift: -1.5, ivShift: -0.5, heatmapMode: 'back',
        strategyLabel: '30D/90D Call Cal',
        hint: 'Sell 30D 25Δ Call / Buy 90D 25Δ Call',
      };
    }

    if (/25d call rich|sell 9d 25d call|sell front 25d call/i.test(txt)) {
      return {
        mode: 'single', type: 'call',
        frontDte: 9, frontMin: 5, frontMax: 15,
        backDte: 30, backMin: 21, backMax: 45,
        frontDelta: 0.25, backDelta: 0.25,
        spotMove: 0.0, evalTimePct: 50, frontIvShift: -1.5, ivShift: -0.5, heatmapMode: 'back',
        strategyLabel: 'Eq-Delta Call Diag',
        hint: 'Sell Near 25Δ Call / Buy 30D 25Δ Call (Equal-Delta Surface)',
      };
    }

    if (/put rich|equal-delta|eq-delta/i.test(txt)) {
      return {
        mode: 'single', type: 'put',
        frontDte: 9, frontMin: 5, frontMax: 15,
        backDte: 30, backMin: 21, backMax: 45,
        frontDelta: 0.25, backDelta: 0.25,
        spotMove: 0.0, evalTimePct: 50, frontIvShift: -1.5, ivShift: -0.5, heatmapMode: 'back',
        strategyLabel: 'Eq-Delta Put Diag',
        hint: 'Sell Near 25Δ Put / Buy 30D 25Δ Put (Equal-Delta Surface)',
      };
    }

    return null;
  }

  function canOpenPlaybookTrade(setupId, structureText) {
    return Boolean(resolvePlaybookTradeSpec(setupId, structureText));
  }

  function _estimateDefaultFrontCrush(frontExp, backExp) {
    if (!frontExp) return -3.0;
    const fiv = Number(frontExp.fiv_var || frontExp.atm_iv_var || frontExp.atm_iv || 18);
    const baseAtm = Number(frontExp.base_iv_var || (backExp ? (backExp.atm_iv_var || backExp.atm_iv) : fiv) || 18);
    const atmFront = Number(frontExp.atm_iv_var || frontExp.atm_iv || 18);
    const excess = Math.max(0, (atmFront - baseAtm) * 1.15, (fiv - baseAtm) * 0.85);
    if (excess >= 0.8) {
      return -Math.min(18.0, Math.max(1.5, Math.round(excess * 2) / 2));
    }
    const frontDiff = Math.max(0, atmFront - Number((backExp && (backExp.atm_iv_var || backExp.atm_iv)) || atmFront));
    if (frontDiff > 0.5) {
      return -Math.min(15.0, Math.max(1.0, Math.round(frontDiff * 2) / 2));
    }
    return -1.5;
  }

  function applyPreset(presetId) {
    const frontExp = _getExpByKey(sc.frontKey);
    const backExp = _getExpByKey(sc.backKey);
    if (!frontExp || !backExp) return;

    sc.activePreset = presetId;
    sc.shortDTE = +frontExp.dteFrac.toFixed(2);
    sc.longDTE = +Math.max(frontExp.dteFrac + 0.5, backExp.dteFrac).toFixed(2);

    const fAtm = _solveLegForTargetDelta(frontExp, 'call', 50, sc.shortDTE);
    const bAtm = _solveLegForTargetDelta(backExp, 'call', 50, sc.longDTE);
    const fC25 = _solveLegForTargetDelta(frontExp, 'call', 25, sc.shortDTE);
    const bC25 = _solveLegForTargetDelta(backExp, 'call', 25, sc.longDTE);
    const fP25 = _solveLegForTargetDelta(frontExp, 'put', 25, sc.shortDTE);
    const bP25 = _solveLegForTargetDelta(backExp, 'put', 25, sc.longDTE);

    if (presetId === 'double_cal_25d') {
      sc.mode = 'double';
      sc.dblPutTargetDelta = 25;
      sc.dblCallTargetDelta = 25;
      sc.dblPutStrike = fP25.strike;
      sc.dblPutShortIV = fP25.iv;
      sc.dblPutLongIV = (bP25.strike === fP25.strike) ? bP25.iv : _estimateIvAtStrikeForExp(backExp, 'put', fP25.strike, sc.longDTE);
      sc.dblPutShortOverride = fP25.mid;
      sc.dblPutLongOverride = (bP25.strike === fP25.strike) ? bP25.mid : null;

      sc.dblCallStrike = fC25.strike;
      sc.dblCallShortIV = fC25.iv;
      sc.dblCallLongIV = (bC25.strike === fC25.strike) ? bC25.iv : _estimateIvAtStrikeForExp(backExp, 'call', fC25.strike, sc.longDTE);
      sc.dblCallShortOverride = fC25.mid;
      sc.dblCallLongOverride = (bC25.strike === fC25.strike) ? bC25.mid : null;
    } else if (presetId === 'upside_call_cal') {
      sc.mode = 'single';
      sc.type = 'call';
      sc.shortStrike = fC25.strike;
      sc.shortIV = fC25.iv;
      sc.shortOverride = fC25.mid;
      sc.longStrike = fC25.strike;
      sc.longIV = (bC25.strike === fC25.strike) ? bC25.iv : _estimateIvAtStrikeForExp(backExp, 'call', fC25.strike, sc.longDTE);
      sc.longOverride = (bC25.strike === fC25.strike) ? bC25.mid : null;
      sc.shortTargetDelta = 25;
      sc.longTargetDelta = _currentBsmDeltaPts(sc.longStrike, sc.longDTE, sc.longIV, 'call', backExp);
    } else if (presetId === 'atm_call_diag') {
      sc.mode = 'single';
      sc.type = 'call';
      sc.shortStrike = fAtm.strike;
      sc.shortIV = fAtm.iv;
      sc.shortOverride = fAtm.mid;
      sc.longStrike = bAtm.strike !== fAtm.strike ? bAtm.strike : fAtm.strike + _strikeStep(backExp);
      sc.longIV = (sc.longStrike === bAtm.strike) ? bAtm.iv : _estimateIvAtStrikeForExp(backExp, 'call', sc.longStrike, sc.longDTE);
      sc.longOverride = (bAtm.strike === sc.longStrike) ? bAtm.mid : null;
      sc.shortTargetDelta = 50;
      sc.longTargetDelta = _currentBsmDeltaPts(sc.longStrike, sc.longDTE, sc.longIV, 'call', backExp);
    } else if (presetId === 'put_25d_diag') {
      sc.mode = 'single';
      sc.type = 'put';
      sc.shortStrike = fP25.strike;
      sc.shortIV = fP25.iv;
      sc.shortOverride = fP25.mid;
      sc.longStrike = bP25.strike;
      sc.longIV = bP25.iv;
      sc.longOverride = bP25.mid;
      sc.shortTargetDelta = 25;
      sc.longTargetDelta = 25;
    } else {
      // 'atm_call_cal'
      sc.mode = 'single';
      sc.type = 'call';
      sc.shortStrike = fAtm.strike;
      sc.shortIV = fAtm.iv;
      sc.shortOverride = fAtm.mid;
      sc.longStrike = fAtm.strike;
      sc.longIV = (bAtm.strike === fAtm.strike) ? bAtm.iv : _estimateIvAtStrikeForExp(backExp, 'call', fAtm.strike, sc.longDTE);
      sc.longOverride = (bAtm.strike === fAtm.strike) ? bAtm.mid : null;
      sc.shortTargetDelta = 50;
      sc.longTargetDelta = _currentBsmDeltaPts(sc.longStrike, sc.longDTE, sc.longIV, 'call', backExp);
    }
  }

  function clampChartRange(val) {
    if (typeof val !== 'number' || isNaN(val)) return CHART_RANGE_DEFAULT;
    const snapped = Math.round(val * 2) / 2;
    return Math.max(CHART_RANGE_MIN, Math.min(CHART_RANGE_MAX, snapped));
  }

  function getHeatmapSpotMoves(rangePct) {
    const r = clampChartRange(rangePct);
    if (Math.abs(r - CHART_RANGE_DEFAULT) < 0.05) return HM_SPOT_MOVES;
    const stepUnit = r <= 2.5 ? 0.1 : 0.5;
    const pos = [];
    let prev = 0;
    [0.15, 0.35, 0.60, 0.85].forEach((f) => {
      let v = +(Math.round((f * r) / stepUnit) * stepUnit).toFixed(1);
      if (v <= prev) v = +(prev + stepUnit).toFixed(1);
      if (v < r) {
        pos.push(v);
        prev = v;
      }
    });
    const neg = pos.slice().reverse().map((v) => +(v === 0 ? 0 : -v).toFixed(1));
    return [...neg, 0.0, ...pos];
  }

  function computeFitRangePct() {
    if (!sc.spot || sc.spot <= 0) return CHART_RANGE_DEFAULT;
    let maxDist = Math.abs(sc.spotMovePct || 0);
    getActiveLegs().forEach((leg) => {
      if (leg && leg.strike > 0) {
        maxDist = Math.max(maxDist, Math.abs(((leg.strike - sc.spot) / sc.spot) * 100));
      }
    });
    if (chartData && Array.isArray(chartData.kpiCrossings)) {
      chartData.kpiCrossings.forEach((c) => {
        if (isFinite(c)) {
          const beDist = Math.min(14.0, Math.abs(((c - sc.spot) / sc.spot) * 100));
          maxDist = Math.max(maxDist, beDist);
        }
      });
    }
    if (chartData && chartData.isTracking && typeof chartData.entrySpotPin === 'number' && isFinite(chartData.entrySpotPin)) {
      maxDist = Math.max(maxDist, Math.abs(((chartData.entrySpotPin - sc.spot) / sc.spot) * 100));
    }
    const target = Math.max(1.5, Math.ceil((Math.max(1.2, maxDist) * 1.25) * 2) / 2);
    return clampChartRange(target);
  }

  function ensureStrikesVisibleRange() {
    if (!sc.spot || sc.spot <= 0) {
      sc.chartRangePct = CHART_RANGE_DEFAULT;
      return;
    }
    let maxDist = 0;
    getActiveLegs().forEach((leg) => {
      if (leg && leg.strike > 0) {
        maxDist = Math.max(maxDist, Math.abs(((leg.strike - sc.spot) / sc.spot) * 100));
      }
    });
    if (sc.activeTrade && sc.activeTrade.entry_spot > 0) {
      maxDist = Math.max(maxDist, Math.abs(((Number(sc.activeTrade.entry_spot) - sc.spot) / sc.spot) * 100));
    }
    if (maxDist > 3.0) {
      sc.chartRangePct = clampChartRange(Math.max(CHART_RANGE_DEFAULT, Math.ceil((maxDist * 1.25) * 2) / 2));
    } else {
      sc.chartRangePct = CHART_RANGE_DEFAULT;
    }
  }

  function getActiveLegs() {
    if (sc.mode === 'double') {
      return [
        { id: 'putShort',  side: -1, ratio: 1, bucket: 'front', type: 'put',  strike: sc.dblPutStrike,  iv: sc.dblPutShortIV,  dte: sc.shortDTE, override: sc.dblPutShortOverride },
        { id: 'putLong',   side:  1, ratio: 1, bucket: 'back',  type: 'put',  strike: sc.dblPutStrike,  iv: sc.dblPutLongIV,   dte: sc.longDTE,  override: sc.dblPutLongOverride },
        { id: 'callShort', side: -1, ratio: 1, bucket: 'front', type: 'call', strike: sc.dblCallStrike, iv: sc.dblCallShortIV, dte: sc.shortDTE, override: sc.dblCallShortOverride },
        { id: 'callLong',  side:  1, ratio: 1, bucket: 'back',  type: 'call', strike: sc.dblCallStrike, iv: sc.dblCallLongIV,  dte: sc.longDTE,  override: sc.dblCallLongOverride },
      ];
    }
    if (sc.mode === 'custom') {
      if (!sc.customLegs || !sc.customLegs.length) {
        const step = 5;
        const baseK = _snapStrike(sc.spot, step);
        sc.customLegs = [
          { id: 'c1', side:  1, ratio: 1, bucket: 'front', type: 'call', strike: baseK,          iv: Number(sc.shortIV || 20), override: null },
          { id: 'c2', side: -1, ratio: 1, bucket: 'front', type: 'call', strike: baseK + 50,     iv: Number(Math.max(5, (sc.shortIV || 20) - 1.5).toFixed(1)), override: null },
        ];
      }
      return sc.customLegs.map((cl, idx) => ({
        id: cl.id || `c${idx + 1}`,
        side: Number(cl.side) < 0 ? -1 : 1,
        ratio: Math.max(1, Math.min(10, parseInt(cl.ratio || 1, 10) || 1)),
        bucket: cl.bucket === 'back' ? 'back' : 'front',
        type: cl.type === 'put' ? 'put' : 'call',
        strike: Number(cl.strike || sc.spot),
        iv: Math.max(1, Number(cl.iv || 18)),
        dte: cl.bucket === 'back' ? sc.longDTE : sc.shortDTE,
        override: (cl.override !== null && cl.override !== undefined && !isNaN(cl.override)) ? Number(cl.override) : null,
      }));
    }
    return [
      { id: 'shortA', side: -1, ratio: 1, bucket: 'front', type: sc.type, strike: sc.shortStrike, iv: sc.shortIV, dte: sc.shortDTE, override: sc.shortOverride },
      { id: 'longB',  side:  1, ratio: 1, bucket: 'back',  type: sc.type, strike: sc.longStrike,  iv: sc.longIV,  dte: sc.longDTE,  override: sc.longOverride },
    ];
  }

  function evaluateSpreadPnL(evalSpot, evalCtxOrElapsed, frontIvShiftPts, backIvShiftPts, useSpotVolBeta, entryDebitPts, legMetricsById = null, betaModelsById = null) {
    const legs = getActiveLegs();
    const vc = _vc();
    const pd = _pd();
    const evalSmile = (pd && typeof pd.evalSmileVol === 'function') ? pd.evalSmileVol : null;
    const ctx = (evalCtxOrElapsed && typeof evalCtxOrElapsed === 'object')
      ? evalCtxOrElapsed
      : {
          elapsedCalDays: Number(evalCtxOrElapsed || 0),
          varBurnedDays: Number(evalCtxOrElapsed || 0),
          isAtStart: Number(evalCtxOrElapsed || 0) <= 0,
          isAtEnd: false,
          useVarTime: false,
        };
    const useVar = Boolean(ctx.useVarTime && vc);
    const spotMovePct = ((evalSpot - sc.spot) / sc.spot) * 100;
    const applyBeta = Boolean(useSpotVolBeta && sc.spotVolBeta > 0.01 && Math.abs(spotMovePct) >= 1e-9);
    const effBetaModels = (applyBeta && !betaModelsById) ? _buildBetaModelsForLegs(legs, legMetricsById, ctx) : betaModelsById;

    let spreadValPts = 0;
    let frontIvSum = 0;
    let frontCalIvSum = 0;
    let frontCount = 0;
    let backIvSum = 0;
    let backCalIvSum = 0;
    let backCount = 0;

    for (let i = 0; i < legs.length; i++) {
      const leg = legs[i];
      const mult = leg.side * Math.max(1, Number(leg.ratio || 1));
      const remCalDays = Math.max(0, leg.dte - ctx.elapsedCalDays);
      const shift = leg.bucket === 'front' ? frontIvShiftPts : backIvShiftPts;
      const qEff = _divYieldForBucket(leg.bucket);

      let res;
      let effDispIvPct;
      let effCalIvPct;
      if (remCalDays <= 1e-8) {
        effDispIvPct = 0;
        effCalIvPct = 0;
        res = bsm(evalSpot, leg.strike, 0, RISK_FREE_RATE, qEff, 0.2, leg.type);
      } else {
        const m = useVar
          ? ((legMetricsById && legMetricsById[leg.id]) ? legMetricsById[leg.id] : _getLegClockMetrics(leg, ctx.anchorEtMs || null))
          : null;
        const baseActiveIv = useVar ? m.varIvPct : leg.iv;
        let scaledActiveIv = baseActiveIv;
        if (applyBeta) {
          const bm = effBetaModels && effBetaModels[leg.id];
          if (bm && !bm.expired) {
            const rawArg = (-bm.betaAtm * spotMovePct) / bm.atmActiveIv;
            const mFloat = Math.exp(BETA_LOG_SAT * Math.tanh(rawArg / BETA_LOG_SAT));
            let mSlide = 1.0;
            if (bm.bucketFit && bm.sigRefSvi > 1e-6) {
              const sigNew = _evalBucketSmileVol(leg.strike, evalSpot * bm.carryFactor, bm.bucketFit);
              if (sigNew !== null) {
                const rawRatio = Math.max(0.25, Math.min(3.0, sigNew / bm.sigRefSvi));
                mSlide = Math.pow(rawRatio, bm.slideWeight);
              }
            } else if (bm.sviFit && bm.sigRefSvi > 1e-6 && evalSmile) {
              const sigNew = evalSmile(leg.strike, evalSpot * bm.carryFactor, bm.tEff, bm.sviFit);
              const rawRatio = Math.max(0.25, Math.min(3.0, sigNew / bm.sigRefSvi));
              mSlide = Math.pow(rawRatio, bm.slideWeight);
            } else {
              const slideArg = (bm.fallbackSkewSlope * bm.slideWeight * spotMovePct) / Math.max(5.0, baseActiveIv);
              mSlide = Math.exp(0.85 * Math.tanh(slideArg / 0.85));
            }
            scaledActiveIv = baseActiveIv * mFloat * mSlide;
          }
        }
        effDispIvPct = Math.max(1.0, scaledActiveIv + shift);

        if (useVar) {
          const remVarDays = ctx.isAtStart ? m.varDays0 : Math.max(0, m.varDays0 - ctx.varBurnedDays);
          const tCal = remCalDays / 365.0;
          const tVar = remVarDays / vc.EFF_DAYS_PER_YEAR;
          res = vc.bsmVar(evalSpot, leg.strike, tCal, tVar, RISK_FREE_RATE, qEff, effDispIvPct / 100.0, leg.type);
          effCalIvPct = vc.varIvToCalIv(effDispIvPct, tCal, tVar);
        } else {
          effCalIvPct = effDispIvPct;
          res = bsm(evalSpot, leg.strike, remCalDays / 365.0, RISK_FREE_RATE, qEff, effCalIvPct / 100.0, leg.type);
        }
      }

      spreadValPts += mult * res.price;
      const absRatio = Math.max(1, Number(leg.ratio || 1));
      if (leg.bucket === 'front') {
        frontIvSum += effDispIvPct * absRatio;
        frontCalIvSum += effCalIvPct * absRatio;
        frontCount += absRatio;
      } else {
        backIvSum += effDispIvPct * absRatio;
        backCalIvSum += effCalIvPct * absRatio;
        backCount += absRatio;
      }
    }

    const pnlPts = spreadValPts - entryDebitPts;
    const pnlDollar = pnlPts * MULTIPLIER * sc.qty;
    return {
      spreadValPts,
      pnlPts,
      pnlDollar,
      effFrontIVPct: frontCount > 0 ? frontIvSum / frontCount : 0,
      effBackIVPct: backCount > 0 ? backIvSum / backCount : 0,
      effFrontCalIVPct: frontCount > 0 ? frontCalIvSum / frontCount : 0,
      effBackCalIVPct: backCount > 0 ? backCalIvSum / backCount : 0,
    };
  }

  function _setVal(id, v) {
    const el = document.getElementById(id);
    if (el) el.value = v;
  }

  function _setText(id, txt) {
    const el = document.getElementById(id);
    if (el) el.textContent = txt;
  }

  function _configureStrikeOrDeltaInput(inputId, labelId, strikeVal, targetDeltaVal, isDelta, stepStrike) {
    const lbl = document.getElementById(labelId);
    if (lbl) lbl.textContent = isDelta ? 'Δ (|%|)' : 'Strike';
    const inp = document.getElementById(inputId);
    if (!inp) return;
    inp.min = isDelta ? '1' : '100';
    if (isDelta) inp.max = '99';
    else inp.removeAttribute('max');
    inp.step = isDelta ? '1' : String(stepStrike);
    if (document.activeElement !== inp) {
      inp.value = isDelta ? targetDeltaVal : strikeVal;
    }
  }

  function syncInputsFromState() {
    _setVal('sc-input-spot', sc.spot);
    _setVal('sc-input-qty', sc.qty);
    _setVal('sc-select-front-exp', sc.frontKey);
    _setVal('sc-select-back-exp', sc.backKey);

    const isDeltaMode = sc.strikeInputMode === 'delta';
    const frontStep = _strikeStep(_getExpByKey(sc.frontKey));
    const backStep = _strikeStep(_getExpByKey(sc.backKey));

    _configureStrikeOrDeltaInput('sc-short-strike', 'sc-lbl-short-strike', sc.shortStrike, sc.shortTargetDelta, isDeltaMode, frontStep);
    _setVal('sc-short-iv', sc.shortIV);
    _setVal('sc-short-dte', sc.shortDTE);
    _setVal('sc-short-mid', sc.shortOverride !== null ? sc.shortOverride : '');
    _configureStrikeOrDeltaInput('sc-long-strike', 'sc-lbl-long-strike', sc.longStrike, sc.longTargetDelta, isDeltaMode, backStep);
    _setVal('sc-long-iv', sc.longIV);
    _setVal('sc-long-dte', sc.longDTE);
    _setVal('sc-long-mid', sc.longOverride !== null ? sc.longOverride : '');

    _configureStrikeOrDeltaInput('sc-dbl-put-strike', 'sc-lbl-dbl-put-strike', sc.dblPutStrike, sc.dblPutTargetDelta, isDeltaMode, frontStep);
    _setVal('sc-dbl-put-siv', sc.dblPutShortIV);
    _setVal('sc-dbl-put-liv', sc.dblPutLongIV);
    _setVal('sc-dbl-put-smid', sc.dblPutShortOverride !== null ? sc.dblPutShortOverride : '');
    _setVal('sc-dbl-put-lmid', sc.dblPutLongOverride !== null ? sc.dblPutLongOverride : '');
    _configureStrikeOrDeltaInput('sc-dbl-call-strike', 'sc-lbl-dbl-call-strike', sc.dblCallStrike, sc.dblCallTargetDelta, isDeltaMode, frontStep);
    _setVal('sc-dbl-call-siv', sc.dblCallShortIV);
    _setVal('sc-dbl-call-liv', sc.dblCallLongIV);
    _setVal('sc-dbl-call-smid', sc.dblCallShortOverride !== null ? sc.dblCallShortOverride : '');
    _setVal('sc-dbl-call-lmid', sc.dblCallLongOverride !== null ? sc.dblCallLongOverride : '');

    const btnInK = document.getElementById('sc-btn-input-strike');
    const btnInD = document.getElementById('sc-btn-input-delta');
    const inBase = 'px-1.5 py-0.5 rounded-md text-[10px] font-semibold transition-all cursor-pointer';
    if (btnInK) btnInK.className = !isDeltaMode ? `${inBase} bg-cyan-500/20 text-cyan-300 border border-cyan-500/40` : `${inBase} text-slate-400 hover:text-white border border-transparent`;
    if (btnInD) btnInD.className = isDeltaMode ? `${inBase} bg-cyan-500/20 text-cyan-300 border border-cyan-500/40` : `${inBase} text-slate-400 hover:text-white border border-transparent`;

    const isDouble = sc.mode === 'double';
    const isCustom = sc.mode === 'custom';
    document.getElementById('sc-single-legs-wrap')?.classList.toggle('hidden', isDouble || isCustom);
    document.getElementById('sc-double-legs-wrap')?.classList.toggle('hidden', !isDouble);
    document.getElementById('sc-custom-legs-wrap')?.classList.toggle('hidden', !isCustom);

    const btnC = document.getElementById('sc-btn-type-call');
    const btnP = document.getElementById('sc-btn-type-put');
    const btnD = document.getElementById('sc-btn-type-double');
    const btnM = document.getElementById('sc-btn-type-custom');
    const baseBtn = 'px-2 py-0.5 rounded-md text-[11px] font-semibold transition-all cursor-pointer';
    if (btnC) btnC.className = (!isDouble && !isCustom && sc.type === 'call') ? `${baseBtn} bg-emerald-500/20 text-emerald-300 border border-emerald-500/40` : `${baseBtn} text-slate-400 hover:text-white border border-transparent`;
    if (btnP) btnP.className = (!isDouble && !isCustom && sc.type === 'put') ? `${baseBtn} bg-rose-500/20 text-rose-300 border border-rose-500/40` : `${baseBtn} text-slate-400 hover:text-white border border-transparent`;
    if (btnD) btnD.className = isDouble ? `${baseBtn} bg-cyan-500/20 text-cyan-300 border border-cyan-500/40` : `${baseBtn} text-slate-400 hover:text-white border border-transparent`;
    if (btnM) btnM.className = isCustom ? `${baseBtn} bg-violet-500/20 text-violet-300 border border-violet-500/40` : `${baseBtn} text-slate-400 hover:text-white border border-transparent`;

    document.querySelectorAll('.sc-preset-btn').forEach((btn) => {
      btn.className = (btn.dataset.scPreset === sc.activePreset)
        ? 'sc-preset-btn px-2 py-1 rounded-lg text-[11px] font-semibold bg-cyan-500/20 text-cyan-300 border border-cyan-400/50 transition-all cursor-pointer'
        : 'sc-preset-btn px-2 py-1 rounded-lg text-[11px] font-medium bg-[#0b0f19] text-slate-300 border border-slate-700/80 hover:border-slate-500 transition-all cursor-pointer';
    });

    const spotSlider = document.getElementById('sc-slider-spot-move');
    if (spotSlider) {
      const spotBound = Math.max(CHART_RANGE_DEFAULT, clampChartRange(sc.chartRangePct), Math.ceil(Math.abs(sc.spotMovePct) * 2) / 2);
      spotSlider.min = (-spotBound).toFixed(1);
      spotSlider.max = spotBound.toFixed(1);
      spotSlider.value = sc.spotMovePct;
    }
    _setVal('sc-slider-range', clampChartRange(sc.chartRangePct));
    _setVal('sc-slider-eval-time', sc.evalTimePct);
    _setVal('sc-slider-front-iv', sc.frontIvShift);
    _setVal('sc-slider-back-iv', sc.ivShift);
    const betaChk = document.getElementById('sc-toggle-beta');
    if (betaChk) betaChk.checked = sc.spotVolBetaEnabled;
    _setVal('sc-slider-beta', sc.spotVolBeta);
    const betaWrap = document.getElementById('sc-beta-wrap');
    if (betaWrap) betaWrap.style.opacity = sc.spotVolBetaEnabled ? '1' : '0.4';
  }

  function syncPlaybookBanner() {
    const banner = document.getElementById('sc-playbook-banner');
    if (!banner) return;
    const pb = sc.playbookMeta;
    if (!pb || sc.activeTrade) {
      banner.classList.add('hidden');
      return;
    }
    banner.classList.remove('hidden');
    _setText('sc-pb-setup-title', `${pb.setupTitle || 'Vol Playbook'}${pb.score != null ? ` (${pb.score})` : ''}`);
    const stBadge = document.getElementById('sc-pb-status-badge');
    if (stBadge) {
      const st = String(pb.status || 'INFO').toUpperCase();
      stBadge.textContent = st;
      stBadge.className = st === 'ACTIVE'
        ? 'px-1.5 py-0.2 rounded text-[9px] sc-mono-num font-bold bg-emerald-950 text-emerald-300 border border-emerald-600'
        : st === 'FORMING'
          ? 'px-1.5 py-0.2 rounded text-[9px] sc-mono-num font-bold bg-amber-950 text-amber-300 border border-amber-700'
          : st === 'VETOED'
            ? 'px-1.5 py-0.2 rounded text-[9px] sc-mono-num font-bold bg-rose-950 text-rose-300 border border-rose-700'
            : 'px-1.5 py-0.2 rounded text-[9px] sc-mono-num font-bold bg-slate-800 text-slate-300 border border-slate-700';
    }
    _setText('sc-pb-struct-name', pb.structureText || pb.strategyLabel || '--');
    _setText('sc-pb-hint', pb.hint || '--');
  }

  function renderCustomLegsUI() {
    const listEl = document.getElementById('sc-custom-legs-list');
    if (!listEl) return;
    const legs = sc.customLegs || [];
    const frontExp = _getExpByKey(sc.frontKey);
    const backExp = _getExpByKey(sc.backKey);
    const fLbl = frontExp ? `${frontExp.dte_days}D ${frontExp.iso_date.slice(5)}` : `${Math.round(sc.shortDTE)}D`;
    const bLbl = backExp ? `${backExp.dte_days}D ${backExp.iso_date.slice(5)}` : `${Math.round(sc.longDTE)}D`;
    const isDeltaMode = sc.strikeInputMode === 'delta';

    listEl.innerHTML = legs.map((leg, idx) => {
      const isLong = Number(leg.side) >= 0;
      const isBack = leg.bucket === 'back';
      const isPut = leg.type === 'put';
      const dteForLeg = isBack ? sc.longDTE : sc.shortDTE;
      if (leg.targetDelta == null || isNaN(leg.targetDelta)) {
        const expForLeg = isBack ? backExp : frontExp;
        leg.targetDelta = _currentBsmDeltaPts(leg.strike || sc.spot, dteForLeg, leg.iv || 18, leg.type, expForLeg);
      }
      const step = _strikeStep(isBack ? backExp : frontExp);
      const ratio = Math.max(1, Math.min(10, parseInt(leg.ratio || 1, 10) || 1));
      const borderCls = isLong ? 'border-emerald-500/35' : 'border-rose-500/35';
      const sideBtnCls = isLong
        ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
        : 'bg-rose-500/20 text-rose-300 border-rose-500/40';
      const typeBtnCls = isPut
        ? 'bg-rose-500/15 text-rose-300 border-rose-500/40'
        : 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40';
      const bktBtnCls = isBack
        ? 'bg-amber-500/15 text-amber-300 border-amber-500/40'
        : 'bg-sky-500/15 text-sky-300 border-sky-500/40';
      const rmBtn = legs.length > 1
        ? `<button data-sc-cleg-remove="${idx}" type="button" class="text-slate-500 hover:text-rose-400 text-xs px-1 cursor-pointer" title="Remove leg">&times;</button>`
        : '';

      const firstColHtml = isDeltaMode
        ? `<div>
              <label class="block text-[9px] uppercase text-slate-400 mb-0.5">&Delta; (|%|)</label>
              <input data-sc-cleg-field="delta" data-sc-cleg-idx="${idx}" type="number" min="1" max="99" step="1" value="${Number(leg.targetDelta)}" class="w-full bg-[#131a2a] border border-slate-700 rounded-md px-1.5 py-1 text-xs sc-mono-num text-white focus:border-cyan-400 focus:outline-none" />
            </div>`
        : `<div>
              <label class="block text-[9px] uppercase text-slate-400 mb-0.5">Strike</label>
              <input data-sc-cleg-field="strike" data-sc-cleg-idx="${idx}" type="number" min="100" step="${step}" value="${Number(leg.strike || sc.spot)}" class="w-full bg-[#131a2a] border border-slate-700 rounded-md px-1.5 py-1 text-xs sc-mono-num text-white focus:border-cyan-400 focus:outline-none" />
            </div>`;

      return `
        <div class="bg-[#0b0f19]/80 border ${borderCls} rounded-xl p-2 space-y-1.5">
          <div class="flex items-center justify-between gap-1.5 flex-wrap">
            <div class="flex items-center gap-1 flex-wrap">
              <button data-sc-cleg-toggle-side="${idx}" type="button" class="px-1.5 py-0.5 rounded text-[10px] font-bold border ${sideBtnCls} cursor-pointer" title="Toggle Long / Short">${isLong ? 'LONG' : 'SHORT'}</button>
              <button data-sc-cleg-cycle-ratio="${idx}" type="button" class="px-1.5 py-0.5 rounded text-[10px] sc-mono-num font-bold bg-slate-800 text-slate-200 border border-slate-700 hover:border-cyan-400 cursor-pointer" title="Click to cycle ratio (1x / 2x / 3x)">${ratio}x</button>
              <button data-sc-cleg-toggle-type="${idx}" type="button" class="px-1.5 py-0.5 rounded text-[10px] font-bold border ${typeBtnCls} cursor-pointer" title="Toggle Call / Put">${isPut ? 'PUT' : 'CALL'}</button>
              <button data-sc-cleg-toggle-bucket="${idx}" type="button" class="px-1.5 py-0.5 rounded text-[10px] sc-mono-num font-semibold border ${bktBtnCls} cursor-pointer" title="Toggle Expiry A / Expiry B">${isBack ? `B · ${_escHtml(bLbl)}` : `A · ${_escHtml(fLbl)}`}</button>
            </div>
            <div class="flex items-center gap-1.5">
              <span data-sc-cleg-theo="${idx}" class="text-[10px] sc-mono-num text-cyan-300">Theo: $0.00</span>
              ${rmBtn}
            </div>
          </div>
          <div class="grid grid-cols-3 gap-1.5">
            ${firstColHtml}
            <div>
              <label class="block text-[9px] uppercase text-slate-400 mb-0.5">IV (%)</label>
              <input data-sc-cleg-field="iv" data-sc-cleg-idx="${idx}" type="number" step="0.1" min="1" value="${Number(leg.iv || 18)}" class="w-full bg-[#131a2a] border border-slate-700 rounded-md px-1.5 py-1 text-xs sc-mono-num text-white focus:border-cyan-400 focus:outline-none" />
            </div>
            <div>
              <label class="block text-[9px] uppercase text-slate-400 mb-0.5">Mid $</label>
              <input data-sc-cleg-field="override" data-sc-cleg-idx="${idx}" type="number" step="0.05" value="${(leg.override !== null && leg.override !== undefined && !isNaN(leg.override)) ? Number(leg.override) : ''}" placeholder="Auto" class="w-full bg-[#131a2a] border border-slate-700 rounded-md px-1.5 py-1 text-xs sc-mono-num text-amber-300 placeholder-slate-500 focus:border-amber-400 focus:outline-none" />
            </div>
          </div>
          <div data-sc-cleg-var-meta="${idx}" class="text-[10px] sc-mono-num text-teal-300/90 flex items-center justify-between gap-2 pt-0.5"></div>
        </div>`;
    }).join('');

    listEl.querySelectorAll('[data-sc-cleg-toggle-side]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = parseInt(btn.dataset.scClegToggleSide, 10);
        if (!sc.customLegs[idx]) return;
        sc.customLegs[idx].side = sc.customLegs[idx].side < 0 ? 1 : -1;
        renderCustomLegsUI();
        recalculateAll();
      });
    });
    listEl.querySelectorAll('[data-sc-cleg-cycle-ratio]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = parseInt(btn.dataset.scClegCycleRatio, 10);
        if (!sc.customLegs[idx]) return;
        const cur = parseInt(sc.customLegs[idx].ratio || 1, 10) || 1;
        sc.customLegs[idx].ratio = cur >= 3 ? 1 : cur + 1;
        renderCustomLegsUI();
        recalculateAll();
      });
    });
    listEl.querySelectorAll('[data-sc-cleg-toggle-type]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = parseInt(btn.dataset.scClegToggleType, 10);
        if (!sc.customLegs[idx]) return;
        sc.customLegs[idx].type = sc.customLegs[idx].type === 'put' ? 'call' : 'put';
        sc.customLegs[idx].override = null;
        if (sc.strikeInputMode === 'delta') {
          _applyTargetDeltaToLeg({ customIdx: idx }, sc.customLegs[idx].targetDelta, { updateDom: false });
        }
        renderCustomLegsUI();
        recalculateAll();
      });
    });
    listEl.querySelectorAll('[data-sc-cleg-toggle-bucket]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = parseInt(btn.dataset.scClegToggleBucket, 10);
        if (!sc.customLegs[idx]) return;
        sc.customLegs[idx].bucket = sc.customLegs[idx].bucket === 'back' ? 'front' : 'back';
        sc.customLegs[idx].override = null;
        if (sc.strikeInputMode === 'delta') {
          _applyTargetDeltaToLeg({ customIdx: idx }, sc.customLegs[idx].targetDelta, { updateDom: false });
        }
        renderCustomLegsUI();
        recalculateAll();
      });
    });
    listEl.querySelectorAll('[data-sc-cleg-remove]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = parseInt(btn.dataset.scClegRemove, 10);
        if (sc.customLegs.length <= 1) return;
        sc.customLegs.splice(idx, 1);
        renderCustomLegsUI();
        recalculateAll();
      });
    });
    listEl.querySelectorAll('input[data-sc-cleg-field]').forEach((inp) => {
      inp.addEventListener('input', (e) => {
        const idx = parseInt(inp.dataset.scClegIdx, 10);
        const field = inp.dataset.scClegField;
        const leg = sc.customLegs[idx];
        if (!leg) return;
        if (field === 'override') {
          const raw = e.target.value.trim();
          leg.override = raw === '' ? null : Math.max(0, parseFloat(raw));
          recalculateAll();
        } else if (field === 'delta') {
          const v = parseFloat(e.target.value);
          if (!isNaN(v) && Math.abs(v) >= 1 && Math.abs(v) <= 99) {
            _applyTargetDeltaToLeg({ customIdx: idx }, Math.abs(v), { updateDom: true });
            sc.activePreset = '';
            recalculateAll();
          }
        } else {
          const v = parseFloat(e.target.value);
          if (!isNaN(v) && ((field === 'strike' && v >= 100) || (field === 'iv' && v >= 1))) {
            leg[field] = v;
            const dte = leg.bucket === 'back' ? sc.longDTE : sc.shortDTE;
            const expForLeg = _getExpByKey(leg.bucket === 'back' ? sc.backKey : sc.frontKey);
            leg.targetDelta = _currentBsmDeltaPts(leg.strike, dte, leg.iv, leg.type, expForLeg);
            sc.activePreset = '';
            recalculateAll();
          }
        }
      });
    });
  }

  function recalculateAll() {
    if (!sc.expirations.length && sc.spot <= 0) return;
    const vc = _vc();
    const useVar = _isVarClock();
    const anchorEtMs = _getAnchorEtMs();
    const legs = getActiveLegs();
    const bsmById = {};
    const legMetricsById = {};
    const entryPriceById = {};

    let netDebitPts = 0;
    let netDelta = 0;
    let netGamma = 0;
    let netThetaDollar = 0;
    let netVegaDollar = 0;
    let netVanna = 0;

    const isDeltaMode = sc.strikeInputMode === 'delta';
    legs.forEach((leg, idx) => {
      const mult = leg.side * Math.max(1, Number(leg.ratio || 1));
      const qEff = _divYieldForBucket(leg.bucket);
      const m = _getLegClockMetrics(leg, anchorEtMs);
      legMetricsById[leg.id] = m;
      const res = (useVar && vc)
        ? vc.bsmVar(sc.spot, leg.strike, m.tCal0, m.tVar0, RISK_FREE_RATE, qEff, m.varIvPct / 100.0, leg.type)
        : bsm(sc.spot, leg.strike, m.tCal0, RISK_FREE_RATE, qEff, leg.iv / 100.0, leg.type);
      bsmById[leg.id] = res;
      const entryPx = (leg.override !== null && !isNaN(leg.override)) ? leg.override : res.price;
      entryPriceById[leg.id] = entryPx;
      netDebitPts += mult * entryPx;
      netDelta += mult * res.delta * sc.qty;
      netGamma += mult * res.gamma * sc.qty;
      netThetaDollar += mult * res.theta * MULTIPLIER * sc.qty;
      netVegaDollar += mult * res.vega * MULTIPLIER * sc.qty;
      netVanna += mult * res.vanna * sc.qty;
      if (sc.mode === 'custom') {
        const thEl = document.querySelector(`[data-sc-cleg-theo="${idx}"]`);
        if (thEl) {
          const dPts = Math.round(Math.abs(res.delta) * 100);
          thEl.textContent = isDeltaMode
            ? `K ${leg.strike} (${dPts}Δ) · Theo: $${res.price.toFixed(2)}`
            : `${dPts}Δ · Theo: $${res.price.toFixed(2)}`;
        }
        const vmEl = document.querySelector(`[data-sc-cleg-var-meta="${idx}"]`);
        if (vmEl) {
          if (useVar) {
            vmEl.className = 'text-[10px] sc-mono-num text-teal-300/90 flex items-center justify-between gap-2 pt-0.5';
            vmEl.innerHTML = `<span>Var-T: <strong>${m.varIvPct.toFixed(1)}%</strong> &middot; ${m.varDays0.toFixed(2)}vd</span><span class="text-slate-500">Cal: ${Number(leg.iv).toFixed(1)}% &middot; ${m.dteCal0.toFixed(2)}d</span>`;
          } else {
            vmEl.className = 'text-[10px] sc-mono-num text-slate-400 flex items-center justify-between gap-2 pt-0.5';
            vmEl.innerHTML = `<span>Cal BS: ${Number(leg.iv).toFixed(1)}% &middot; ${m.dteCal0.toFixed(2)}d</span><span class="text-slate-500">Var-T: ${m.varIvPct.toFixed(1)}% &middot; ${m.varDays0.toFixed(2)}vd</span>`;
          }
        }
      }
    });

    // Update Clock Toggle Pill & Greek labels
    const btnClkVar = document.getElementById('sc-btn-clock-var');
    const btnClkCal = document.getElementById('sc-btn-clock-cal');
    const clkBase = 'px-2 py-0.5 rounded text-[10px] font-semibold transition cursor-pointer whitespace-nowrap';
    if (btnClkVar) {
      btnClkVar.className = useVar
        ? `${clkBase} bg-teal-500/20 text-teal-300 border border-teal-500/45`
        : `${clkBase} text-slate-400 hover:text-white border border-transparent`;
    }
    if (btnClkCal) {
      btnClkCal.className = !useVar
        ? `${clkBase} bg-sky-500/20 text-sky-300 border border-sky-500/45`
        : `${clkBase} text-slate-400 hover:text-white border border-transparent`;
    }
    const greeksBadge = document.getElementById('sc-greeks-clock-badge');
    if (greeksBadge) {
      greeksBadge.textContent = useVar ? 'VAR-T' : 'CAL BS';
      greeksBadge.className = useVar
        ? 'px-1.5 py-0.25 rounded text-[9px] font-bold tracking-wider bg-teal-950/80 text-teal-300 border border-teal-700/60'
        : 'px-1.5 py-0.25 rounded text-[9px] font-bold tracking-wider bg-slate-800 text-sky-300 border border-slate-700';
    }
    _setText('sc-lbl-theta', useVar ? 'Theta/vd:' : 'Theta/d:');
    _setText('sc-lbl-vega', 'Vega/+1v:');

    const netDebitDollar = netDebitPts * MULTIPLIER * sc.qty;
    const isTracking = !!(sc.activeTrade && sc.lockedEntryDebitPts !== null && isFinite(sc.lockedEntryDebitPts));
    const entryBaselinePts = isTracking ? sc.lockedEntryDebitPts : netDebitPts;
    const entryBaselineDollar = entryBaselinePts * MULTIPLIER * sc.qty;

    const frontLegs = legs.filter((l) => l.bucket === 'front');
    const backLegs = legs.filter((l) => l.bucket === 'back');
    const hasFrontLegs = frontLegs.length > 0;
    const hasBackLegs = backLegs.length > 0;
    const isSingleFront = hasFrontLegs && !hasBackLegs;
    const isSingleBack = !hasFrontLegs && hasBackLegs;
    const isSingleExpiry = isSingleFront || isSingleBack || (sc.frontKey === sc.backKey);

    const frontExp = _getExpByKey(sc.frontKey);
    const backExp = _getExpByKey(sc.backKey);
    const frontLbl = frontExp ? `${frontExp.dte_days}D ${frontExp.iso_date.slice(5)}` : `${Math.round(sc.shortDTE)}D`;
    const backLbl = backExp ? `${backExp.dte_days}D ${backExp.iso_date.slice(5)}` : `${Math.round(sc.longDTE)}D`;
    const catTag = (frontExp && frontExp.catalyst) ? `${frontExp.catalyst} ` : '';

    _setText('sc-header-spot', sc.spot.toFixed(2));
    _setText('sc-header-expiry-badge', isSingleFront ? `${catTag}${frontLbl}` : (isSingleBack ? backLbl : `${catTag}${frontLbl} vs ${backLbl}`));
    _setText('sc-lbl-front-exp', isSingleBack ? 'Expiry A (Unused)' : 'Expiry A');
    _setText('sc-lbl-back-exp', isSingleFront ? 'Expiry B (Unused)' : 'Expiry B');
    const backExpWrap = document.getElementById('sc-back-exp-wrap');
    if (backExpWrap) backExpWrap.style.opacity = isSingleFront ? '0.45' : '1';
    _setText('sc-leg-a-title', frontExp ? `${frontExp.iso_date} (${frontExp.dte_days}D ${frontExp.trading_class}${frontExp.catalyst ? ' · ' + frontExp.catalyst : ''})` : `${Math.round(sc.shortDTE)}D`);
    _setText('sc-leg-b-title', backExp ? `${backExp.iso_date} (${backExp.dte_days}D ${backExp.trading_class}${backExp.catalyst ? ' · ' + backExp.catalyst : ''})` : `${Math.round(sc.longDTE)}D`);
    _setText('sc-dbl-put-title', `${frontLbl} / ${backLbl}`);
    _setText('sc-dbl-call-title', `${frontLbl} / ${backLbl}`);
    _setText('sc-scenario-title', 'Scenario Engine');

    const volSpreadEl = document.getElementById('sc-header-vol-spread');
    if (volSpreadEl) {
      if (sc.mode === 'single' && !isSingleExpiry && legMetricsById.shortA && legMetricsById.longB) {
        const mA = legMetricsById.shortA;
        const mB = legMetricsById.longB;
        const varSpd = mA.varIvPct - mB.varIvPct;
        const calSpd = Number(sc.shortIV) - Number(sc.longIV);
        const fmtS = (v) => `${v >= 0 ? '+' : ''}${v.toFixed(1)}v`;
        if (useVar) {
          volSpreadEl.textContent = `A−B: ${fmtS(varSpd)} Var-T (Cal ${fmtS(calSpd)})`;
          volSpreadEl.className = 'px-1.5 py-0.25 rounded text-[10px] sc-mono-num bg-teal-950/70 text-teal-300 border border-teal-700/50';
        } else {
          volSpreadEl.textContent = `A−B: ${fmtS(calSpd)} Cal BS (Var-T ${fmtS(varSpd)})`;
          volSpreadEl.className = 'px-1.5 py-0.25 rounded text-[10px] sc-mono-num bg-slate-800/80 text-sky-300 border border-slate-700/70';
        }
      } else {
        volSpreadEl.className = 'hidden';
      }
    }

    const avgBucketVarIv = (arr, fallback) => {
      if (!arr.length) return fallback;
      let sum = 0; let w = 0;
      arr.forEach((l) => {
        const r = Math.max(1, Number(l.ratio || 1));
        const m = legMetricsById[l.id];
        sum += (m ? m.varIvPct : l.iv) * r;
        w += r;
      });
      return w > 0 ? sum / w : fallback;
    };
    const avgBucketVarDays = (arr, fallback) => {
      if (!arr.length) return fallback;
      let sum = 0; let w = 0;
      arr.forEach((l) => {
        const r = Math.max(1, Number(l.ratio || 1));
        const m = legMetricsById[l.id];
        sum += (m ? m.varDays0 : l.dte) * r;
        w += r;
      });
      return w > 0 ? sum / w : fallback;
    };
    const frontVarDaysDisp = avgBucketVarDays(frontLegs, sc.shortDTE);
    const backVarDaysDisp = avgBucketVarDays(backLegs, sc.longDTE);

    const frontLblSpan = document.querySelector('#sc-front-iv-lbl > span:first-child');
    if (frontLblSpan) {
      frontLblSpan.textContent = isSingleFront ? 'Expiry Δ IV' : 'Front Δ IV';
    }
    const backLblSpan = document.querySelector('#sc-back-iv-lbl > span:first-child');
    if (backLblSpan) {
      backLblSpan.textContent = 'Back Δ IV';
    }
    _setText('sc-tt-front-lbl', useVar ? 'Eff. Front Var-T:' : 'Eff. Front IV:');
    const backShortTag = useVar ? `${backVarDaysDisp.toFixed(1)}vd` : `${Math.round(sc.longDTE)}D`;
    _setText('sc-tt-back-lbl', sc.mode === 'double' ? `Avg Back ${backShortTag} ${useVar ? 'Var-T' : 'IV'}:` : `Eff. Back ${backShortTag} ${useVar ? 'Var-T' : 'IV'}:`);
    _setText('sc-legend-const-iv', useVar ? 'Const. Var-T IV' : 'Const. Cal IV');
    _setText('sc-tt-base-lbl', useVar ? 'Const-Var-T P&L:' : 'Const-Cal-IV P&L:');

    const renderVarStrip = (elId, m, calIv) => {
      const el = document.getElementById(elId);
      if (!el || !m) return;
      if (useVar) {
        el.className = 'text-[10px] sc-mono-num text-teal-300/90 flex items-center justify-between gap-2 pt-0.5';
        el.innerHTML = `<span>Var-T IV: <strong>${m.varIvPct.toFixed(1)}%</strong> &middot; ${m.varDays0.toFixed(2)}vd</span><span class="text-slate-500">Cal: ${Number(calIv).toFixed(1)}% &middot; ${m.dteCal0.toFixed(2)}d</span>`;
      } else {
        el.className = 'text-[10px] sc-mono-num text-slate-400 flex items-center justify-between gap-2 pt-0.5';
        el.innerHTML = `<span>Cal BS: ${Number(calIv).toFixed(1)}% &middot; ${m.dteCal0.toFixed(2)}d</span><span class="text-slate-500">Var-T: ${m.varIvPct.toFixed(1)}% &middot; ${m.varDays0.toFixed(2)}vd</span>`;
      }
    };

    if (sc.mode === 'double') {
      _setText('sc-header-summary', `Double Cal (${sc.dblPutStrike}P + ${sc.dblCallStrike}C)`);
      const putDeb = entryPriceById.putLong - entryPriceById.putShort;
      const callDeb = entryPriceById.callLong - entryPriceById.callShort;
      const dP = Math.round(Math.abs(bsmById.putShort.delta) * 100);
      const dC = Math.round(Math.abs(bsmById.callShort.delta) * 100);
      _setText('sc-dbl-put-theo', isDeltaMode ? `K ${sc.dblPutStrike} (${dP}Δ) · Debit: $${putDeb.toFixed(2)}` : `${dP}Δ · Debit: $${putDeb.toFixed(2)}`);
      _setText('sc-dbl-call-theo', isDeltaMode ? `K ${sc.dblCallStrike} (${dC}Δ) · Debit: $${callDeb.toFixed(2)}` : `${dC}Δ · Debit: $${callDeb.toFixed(2)}`);
      const mpS = legMetricsById.putShort;
      const mpL = legMetricsById.putLong;
      const mcS = legMetricsById.callShort;
      const mcL = legMetricsById.callLong;
      const putMeta = document.getElementById('sc-dbl-put-var-meta');
      if (putMeta && mpS && mpL) {
        putMeta.className = `text-[10px] sc-mono-num ${useVar ? 'text-teal-300/90' : 'text-slate-400'} flex items-center justify-between gap-2 pt-0.5`;
        putMeta.innerHTML = useVar
          ? `<span>Var-T: ${mpS.varIvPct.toFixed(1)}% / ${mpL.varIvPct.toFixed(1)}%</span><span class="text-slate-500">${mpS.varDays0.toFixed(2)}vd / ${mpL.varDays0.toFixed(1)}vd</span>`
          : `<span>Cal: ${sc.dblPutShortIV.toFixed(1)}% / ${sc.dblPutLongIV.toFixed(1)}%</span><span class="text-slate-500">Var-T: ${mpS.varIvPct.toFixed(1)}% / ${mpL.varIvPct.toFixed(1)}%</span>`;
      }
      const callMeta = document.getElementById('sc-dbl-call-var-meta');
      if (callMeta && mcS && mcL) {
        callMeta.className = `text-[10px] sc-mono-num ${useVar ? 'text-teal-300/90' : 'text-slate-400'} flex items-center justify-between gap-2 pt-0.5`;
        callMeta.innerHTML = useVar
          ? `<span>Var-T: ${mcS.varIvPct.toFixed(1)}% / ${mcL.varIvPct.toFixed(1)}%</span><span class="text-slate-500">${mcS.varDays0.toFixed(2)}vd / ${mcL.varDays0.toFixed(1)}vd</span>`
          : `<span>Cal: ${sc.dblCallShortIV.toFixed(1)}% / ${sc.dblCallLongIV.toFixed(1)}%</span><span class="text-slate-500">Var-T: ${mcS.varIvPct.toFixed(1)}% / ${mcL.varIvPct.toFixed(1)}%</span>`;
      }
    } else if (sc.mode === 'custom') {
      const legTags = legs.map((l) => `${l.side < 0 ? '-' : '+'}${l.ratio > 1 ? l.ratio + 'x' : ''}${l.strike}${l.type === 'put' ? 'P' : 'C'}`);
      const stratTag = (sc.playbookMeta && sc.playbookMeta.strategyLabel) ? `${sc.playbookMeta.strategyLabel}: ` : 'Multi: ';
      _setText('sc-header-summary', `${stratTag}${legTags.join(' / ')}`);
    } else {
      const sfx = sc.type === 'call' ? 'C' : 'P';
      const kind = sc.shortStrike === sc.longStrike ? 'Calendar' : 'Diagonal';
      const dA = Math.round(Math.abs(bsmById.shortA.delta) * 100);
      const dB = Math.round(Math.abs(bsmById.longB.delta) * 100);
      _setText('sc-header-summary', `${sc.type.toUpperCase()} ${kind} (${sc.shortStrike}${sfx} / ${sc.longStrike}${sfx})`);
      _setText('sc-leg-a-theo', isDeltaMode ? `K ${sc.shortStrike} (${dA}Δ) · Theo: $${bsmById.shortA.price.toFixed(2)}` : `${dA}Δ · Theo: $${bsmById.shortA.price.toFixed(2)}`);
      _setText('sc-leg-b-theo', isDeltaMode ? `K ${sc.longStrike} (${dB}Δ) · Theo: $${bsmById.longB.price.toFixed(2)}` : `${dB}Δ · Theo: $${bsmById.longB.price.toFixed(2)}`);
      renderVarStrip('sc-leg-a-var-meta', legMetricsById.shortA, sc.shortIV);
      renderVarStrip('sc-leg-b-var-meta', legMetricsById.longB, sc.longIV);
    }

    // Build payoff curves
    const rangePct = clampChartRange(sc.chartRangePct);
    sc.chartRangePct = rangePct;
    const evalCtx = _resolveEvalContext(hasFrontLegs, isSingleFront, anchorEtMs);
    sc.evalMilestones = evalCtx.milestones;
    const evalBaseDte = evalCtx.evalBaseDte;
    const elapsedDays = evalCtx.elapsedCalDays;
    const nowCtx = { ...evalCtx, elapsedCalDays: 0, varBurnedDays: 0, isAtStart: true, isAtEnd: false };
    const betaModelsById = _buildBetaModelsForLegs(legs, legMetricsById, evalCtx);

    const steps = 160;
    const minPct = -rangePct;
    const maxPct = rangePct;
    const spots = [];
    const pcts = [];
    const evalCurve = [];
    const baseCurve = [];
    const nowCurve = [];
    const effFrontIVs = [];
    const effBackIVs = [];
    const effFrontCalIVs = [];
    const effBackCalIVs = [];

    for (let i = 0; i <= steps; i++) {
      const pct = minPct + (i / steps) * (maxPct - minPct);
      const s = sc.spot * (1 + pct / 100);
      spots.push(s);
      pcts.push(pct);

      const ev = evaluateSpreadPnL(s, evalCtx, sc.frontIvShift, sc.ivShift, sc.spotVolBetaEnabled, entryBaselinePts, legMetricsById, betaModelsById);
      const bs = evaluateSpreadPnL(s, evalCtx, 0, 0, false, entryBaselinePts, legMetricsById, betaModelsById);
      const nw = evaluateSpreadPnL(s, nowCtx, 0, 0, false, entryBaselinePts, legMetricsById, betaModelsById);
      evalCurve.push(ev.pnlDollar);
      baseCurve.push(bs.pnlDollar);
      nowCurve.push(nw.pnlDollar);
      effFrontIVs.push(ev.effFrontIVPct);
      effBackIVs.push(ev.effBackIVPct);
      effFrontCalIVs.push(ev.effFrontCalIVPct);
      effBackCalIVs.push(ev.effBackCalIVPct);
    }

    // Compute KPI Max Profit & Breakevens over a wide evaluation domain so zoom never clips KPIs
    const maxStrikeDistPct = legs.reduce((m, l) => (l && l.strike > 0 && sc.spot > 0 ? Math.max(m, Math.abs(((l.strike - sc.spot) / sc.spot) * 100)) : m), 0);
    const kpiRangePct = Math.min(25.0, Math.max(rangePct, 10.0, maxStrikeDistPct + 3.0));
    let kpiSpots = spots;
    let kpiEvalCurve = evalCurve;
    let maxProfitDollar = -Infinity;
    let maxProfitPts = -Infinity;

    if (Math.abs(kpiRangePct - rangePct) < 1e-6) {
      for (let i = 0; i < evalCurve.length; i++) {
        if (evalCurve[i] > maxProfitDollar) {
          maxProfitDollar = evalCurve[i];
          maxProfitPts = evalCurve[i] / (MULTIPLIER * sc.qty);
        }
      }
    } else {
      const kpiSteps = Math.max(200, Math.round(kpiRangePct * 20));
      kpiSpots = [];
      kpiEvalCurve = [];
      for (let i = 0; i <= kpiSteps; i++) {
        const pct = -kpiRangePct + (i / kpiSteps) * (2 * kpiRangePct);
        const s = sc.spot * (1 + pct / 100);
        const ev = evaluateSpreadPnL(s, evalCtx, sc.frontIvShift, sc.ivShift, sc.spotVolBetaEnabled, entryBaselinePts, legMetricsById, betaModelsById);
        kpiSpots.push(s);
        kpiEvalCurve.push(ev.pnlDollar);
        if (ev.pnlDollar > maxProfitDollar) {
          maxProfitDollar = ev.pnlDollar;
          maxProfitPts = ev.pnlPts;
        }
      }
    }

    const crossings = [];
    for (let i = 1; i < kpiSpots.length; i++) {
      const y0 = kpiEvalCurve[i - 1];
      const y1 = kpiEvalCurve[i];
      if ((y0 < 0 && y1 >= 0) || (y0 >= 0 && y1 < 0)) {
        const frac = Math.abs(y0) / (Math.abs(y0) + Math.abs(y1) || 1);
        crossings.push(kpiSpots[i - 1] + frac * (kpiSpots[i] - kpiSpots[i - 1]));
      }
    }

    let lowerBE = '--';
    let upperBE = '--';
    if (crossings.length >= 2) {
      const lo = crossings[0];
      const hi = crossings[crossings.length - 1];
      lowerBE = `${lo.toFixed(0)} (${(((lo - sc.spot) / sc.spot) * 100).toFixed(1)}%)`;
      const hiPct = ((hi - sc.spot) / sc.spot) * 100;
      upperBE = `${hi.toFixed(0)} (${hiPct >= 0 ? '+' : ''}${hiPct.toFixed(1)}%)`;
    } else if (crossings.length === 1) {
      const c = crossings[0];
      const cPct = ((c - sc.spot) / sc.spot) * 100;
      const lbl = `${c.toFixed(0)} (${cPct >= 0 ? '+' : ''}${cPct.toFixed(1)}%)`;
      if (kpiEvalCurve[0] < 0) lowerBE = lbl;
      else upperBE = lbl;
    }

    const scenarioSpot = sc.spot * (1 + sc.spotMovePct / 100);
    const scenRes = evaluateSpreadPnL(scenarioSpot, evalCtx, sc.frontIvShift, sc.ivShift, sc.spotVolBetaEnabled, entryBaselinePts, legMetricsById, betaModelsById);

    const costBase = Math.max(1, Math.abs(entryBaselineDollar));
    const displayCostDollar = isTracking ? entryBaselineDollar : netDebitDollar;
    const displayCostPts = isTracking ? entryBaselinePts : netDebitPts;
    _setText('sc-metric-debit-lbl', isTracking ? 'Locked Entry Debit' : (displayCostPts >= 0 ? 'Net Debit / Cost' : 'Net Credit Recv.'));
    _setText('sc-metric-debit-dollar', fmtCostDollar(displayCostDollar));
    _setText('sc-metric-debit-pts', `${displayCostPts >= 0 ? '' : '-'}${Math.abs(displayCostPts).toFixed(2)} pts / ${sc.mode === 'double' ? 'dbl cal' : 'spread'}`);

    const maxRoi = (maxProfitDollar / costBase) * 100;
    const maxEl = document.getElementById('sc-metric-max-dollar');
    if (maxEl) {
      maxEl.textContent = fmtDollar(maxProfitDollar);
      maxEl.className = `text-lg font-bold sc-mono-num mt-0.5 ${maxProfitDollar >= 0 ? 'text-emerald-400' : 'text-rose-400'}`;
    }
    _setText('sc-metric-max-pts', `${maxProfitPts >= 0 ? '+' : ''}${maxProfitPts.toFixed(2)} pts · ${maxRoi >= 0 ? '+' : ''}${maxRoi.toFixed(1)}% ROI`);

    const scenRoi = (scenRes.pnlDollar / costBase) * 100;
    const scenEl = document.getElementById('sc-metric-scen-pnl');
    if (scenEl) {
      scenEl.textContent = fmtDollar(scenRes.pnlDollar);
      scenEl.className = `text-lg font-bold sc-mono-num mt-0.5 ${scenRes.pnlDollar >= 0 ? 'text-emerald-400' : 'text-rose-400'}`;
    }
    const frontClockUnit = useVar ? `${frontVarDaysDisp.toFixed(1)}vd` : `${Math.round(evalBaseDte)}D`;
    const backClockUnit = useVar ? `${backVarDaysDisp.toFixed(1)}vd` : `${Math.round(sc.longDTE)}D`;
    const frontTag = (evalCtx.isAtEnd && hasFrontLegs)
      ? 'A Exp'
      : `${frontClockUnit} ${sc.frontIvShift >= 0 ? '+' : ''}${sc.frontIvShift.toFixed(1)}v`;
    const clkTag = useVar ? 'Var-T' : 'Cal';
    const subTxt = isSingleFront
      ? `${sc.spotMovePct >= 0 ? '+' : ''}${sc.spotMovePct.toFixed(1)}% · ${frontTag} (${scenRoi >= 0 ? '+' : ''}${scenRoi.toFixed(0)}%) · ${clkTag}`
      : `${sc.spotMovePct >= 0 ? '+' : ''}${sc.spotMovePct.toFixed(1)}% · ${frontTag} / ${backClockUnit} ${sc.ivShift >= 0 ? '+' : ''}${sc.ivShift.toFixed(1)}v (${scenRoi >= 0 ? '+' : ''}${scenRoi.toFixed(0)}%)`;
    _setText('sc-metric-scen-sub', subTxt);
    _setText('sc-metric-lower-be', lowerBE);
    _setText('sc-metric-upper-be', upperBE);

    const deltaEl = document.getElementById('sc-metric-delta');
    if (deltaEl) {
      deltaEl.textContent = `${netDelta >= 0 ? '+' : ''}${netDelta.toFixed(3)}`;
      deltaEl.className = `font-semibold ${netDelta >= 0 ? 'text-emerald-300' : 'text-rose-300'}`;
    }
    const gammaEl = document.getElementById('sc-metric-gamma');
    if (gammaEl) {
      gammaEl.textContent = `${netGamma >= 0 ? '+' : ''}${netGamma.toFixed(4)}`;
      gammaEl.className = `font-semibold ${netGamma >= 0 ? 'text-emerald-400' : 'text-rose-400'}`;
    }
    const thetaEl = document.getElementById('sc-metric-theta');
    if (thetaEl) {
      thetaEl.textContent = fmtDollar(netThetaDollar);
      thetaEl.className = `font-semibold ${netThetaDollar >= 0 ? 'text-emerald-400' : 'text-rose-400'}`;
    }
    const vegaEl = document.getElementById('sc-metric-vega');
    if (vegaEl) {
      vegaEl.textContent = fmtDollar(netVegaDollar);
      vegaEl.className = `font-semibold ${netVegaDollar >= 0 ? 'text-cyan-400' : 'text-rose-400'}`;
    }
    _setText('sc-metric-vanna', `${netVanna >= 0 ? '+' : ''}${netVanna.toFixed(4)}`);

    _setText('sc-val-spot-move', `${sc.spotMovePct >= 0 ? '+' : ''}${sc.spotMovePct.toFixed(1)}% (${scenarioSpot.toFixed(2)})`);
    const spotSliderEl = document.getElementById('sc-slider-spot-move');
    if (spotSliderEl) {
      const spotBound = Math.max(CHART_RANGE_DEFAULT, rangePct, Math.ceil(Math.abs(sc.spotMovePct) * 2) / 2);
      spotSliderEl.min = (-spotBound).toFixed(1);
      spotSliderEl.max = spotBound.toFixed(1);
      spotSliderEl.value = sc.spotMovePct;
    }
    _setVal('sc-slider-range', rangePct);
    const minSpotDisp = sc.spot * (1 - rangePct / 100);
    const maxSpotDisp = sc.spot * (1 + rangePct / 100);
    const rangePctTxt = Number.isInteger(rangePct) ? `${rangePct}` : rangePct.toFixed(1);
    _setText('sc-val-range', `±${rangePctTxt}% (${minSpotDisp.toFixed(0)}–${maxSpotDisp.toFixed(0)})`);
    document.querySelectorAll('.sc-range-btn').forEach((btn) => {
      const targetR = parseFloat(btn.dataset.scRange);
      const isAct = Math.abs(targetR - rangePct) < 0.05;
      btn.className = isAct
        ? 'sc-range-btn px-1.5 py-0.5 rounded text-[10px] font-semibold bg-cyan-500/20 text-cyan-300 border border-cyan-400/50 transition-all cursor-pointer'
        : 'sc-range-btn px-1.5 py-0.5 rounded text-[10px] font-medium bg-[#0b0f19] text-slate-400 hover:text-white border border-slate-700/80 hover:border-slate-500 transition-all cursor-pointer';
    });

    const isReplayMode = Boolean(isTracking && sc.activeHistorySnapIdx !== null);
    const evalSliderEl = document.getElementById('sc-slider-eval-time');
    if (evalSliderEl && document.activeElement !== evalSliderEl) {
      evalSliderEl.value = sc.evalTimePct;
    }
    const remFrontCal = Math.max(0, evalBaseDte - elapsedDays);
    const remFrontVar = evalCtx.isAtStart ? frontVarDaysDisp : Math.max(0, frontVarDaysDisp - evalCtx.varBurnedDays);
    const remBackCal = Math.max(0, sc.longDTE - elapsedDays);
    const remBackVar = evalCtx.isAtStart ? backVarDaysDisp : Math.max(0, backVarDaysDisp - evalCtx.varBurnedDays);

    if (evalCtx.isAtStart) {
      const nowTag = isReplayMode ? 'T+0 (Replay)' : 'T+0 (Now)';
      const tsNow = (vc && evalCtx.evalEtMs !== null) ? ` · ${vc.formatEtTimestamp(evalCtx.evalEtMs, { compact: true })}` : '';
      _setText('sc-val-eval-time', `${nowTag}${tsNow}`);
    } else if (evalCtx.isAtEnd) {
      const expTs = (vc && evalCtx.evalEtMs !== null) ? vc.formatEtTimestamp(evalCtx.evalEtMs) : 'At Expiry';
      _setText('sc-val-eval-time', `${expTs} (${isSingleFront ? 'Exp' : 'A Exp'})`);
    } else if (vc && evalCtx.evalEtMs !== null) {
      const sess = vc.classifyEtTimestamp(evalCtx.evalEtMs);
      const sessLbl = sess === 'WKND' ? ' · Wknd' : (sess === 'HOL' ? ' · Hol' : (sess === 'O/N' ? ' · O/N' : ''));
      const remTxt = useVar ? `${remFrontVar.toFixed(2)}vd left` : `${remFrontCal.toFixed(2)}d left`;
      _setText('sc-val-eval-time', `${vc.formatEtTimestamp(evalCtx.evalEtMs)}${sessLbl} · ${remTxt}`);
    } else {
      _setText('sc-val-eval-time', `${sc.evalTimePct}% (${remFrontCal.toFixed(2)}d left)`);
    }

    const milContainer = document.getElementById('sc-eval-milestones');
    if (milContainer) {
      const mList = evalCtx.milestones || [];
      milContainer.className = `grid ${mList.length === 3 ? 'grid-cols-3' : 'grid-cols-4'} gap-1 mt-1.5`;
      milContainer.innerHTML = mList.map((m, idx) => {
        const isAct = (m.etMs !== null && evalCtx.evalEtMs !== null)
          ? Math.abs(m.etMs - evalCtx.evalEtMs) <= 120000
          : (m.pct === sc.evalTimePct);
        const cls = isAct
          ? 'sc-eval-btn py-1 px-1 rounded text-[10px] sc-mono-num border border-amber-400/60 bg-amber-500/20 text-amber-300 font-semibold cursor-pointer transition-all truncate'
          : 'sc-eval-btn py-1 px-1 rounded text-[10px] sc-mono-num border border-slate-700/80 bg-[#0b0f19] text-slate-300 hover:border-cyan-400/60 cursor-pointer transition-all truncate';
        return `<button data-sc-milestone-idx="${idx}" type="button" class="${cls}" title="${_escHtml(m.title || m.label)}">${_escHtml(m.label)}</button>`;
      }).join('');
    }

    const evalSubEl = document.getElementById('sc-eval-var-sub');
    if (evalSubEl) {
      if (useVar) {
        const pctRemA = frontVarDaysDisp > 1e-6 ? Math.round((remFrontVar / frontVarDaysDisp) * 100) : 0;
        const pctRemB = backVarDaysDisp > 1e-6 ? Math.round((remBackVar / backVarDaysDisp) * 100) : 0;
        const remBPart = isSingleFront ? '' : ` · B: ${remBackVar.toFixed(1)}vd (${pctRemB}%)`;
        evalSubEl.innerHTML = `<span class="text-teal-300/90">Var-T Burned: ${evalCtx.varBurnedDays.toFixed(2)}vd</span><span class="text-slate-400">Rem A: ${remFrontVar.toFixed(2)}vd (${pctRemA}%)${remBPart}</span>`;
      } else {
        const pctRemA = evalBaseDte > 1e-6 ? Math.round((remFrontCal / evalBaseDte) * 100) : 0;
        const pctRemB = sc.longDTE > 1e-6 ? Math.round((remBackCal / sc.longDTE) * 100) : 0;
        const remBPart = isSingleFront ? '' : ` · B: ${remBackCal.toFixed(1)}d (${pctRemB}%)`;
        evalSubEl.innerHTML = `<span class="text-slate-400">Elapsed: ${elapsedDays.toFixed(2)}d</span><span class="text-slate-400">Rem A: ${remFrontCal.toFixed(2)}d (${pctRemA}%)${remBPart}</span>`;
      }
    }

    const isShortExpired = evalCtx.isAtEnd;
    const avgBucketIv = (arr, fallback) => {
      if (!arr.length) return fallback;
      let sum = 0; let w = 0;
      arr.forEach((l) => { const r = Math.max(1, Number(l.ratio || 1)); sum += l.iv * r; w += r; });
      return w > 0 ? sum / w : fallback;
    };
    const baseFrontCalIV = sc.mode === 'double'
      ? (sc.dblPutShortIV + sc.dblCallShortIV) / 2
      : (sc.mode === 'custom' ? avgBucketIv(frontLegs, sc.shortIV) : sc.shortIV);
    const baseBackCalIV = sc.mode === 'double'
      ? (sc.dblPutLongIV + sc.dblCallLongIV) / 2
      : (sc.mode === 'custom' ? avgBucketIv(backLegs, sc.longIV) : sc.longIV);
    const baseFrontActiveIV = useVar ? avgBucketVarIv(frontLegs, baseFrontCalIV) : baseFrontCalIV;
    const baseBackActiveIV = useVar ? avgBucketVarIv(backLegs, baseBackCalIV) : baseBackCalIV;

    _setText('sc-val-front-iv', isShortExpired ? 'Settled' : `${sc.frontIvShift >= 0 ? '+' : ''}${sc.frontIvShift.toFixed(1)}v (→ ${Math.max(1, baseFrontActiveIV + sc.frontIvShift).toFixed(1)}%${useVar ? ' Var-T' : ''})`);
    const frontWrap = document.getElementById('sc-front-iv-wrap');
    if (frontWrap) frontWrap.style.opacity = isShortExpired ? '0.45' : '1';
    document.getElementById('sc-front-expired-badge')?.classList.toggle('hidden', !isShortExpired);

    _setText('sc-val-back-iv', isSingleFront ? 'N/A' : `${sc.ivShift >= 0 ? '+' : ''}${sc.ivShift.toFixed(1)}v (→ ${Math.max(1, baseBackActiveIV + sc.ivShift).toFixed(1)}%${useVar ? ' Var-T' : ''})`);
    const backWrap = document.getElementById('sc-back-iv-wrap');
    if (backWrap) backWrap.style.opacity = isSingleFront ? '0.4' : '1';
    document.getElementById('sc-back-unused-badge')?.classList.toggle('hidden', !isSingleFront);
    _setText('sc-val-beta', `+${sc.spotVolBeta.toFixed(2)}v / -1%`);
    const avgBucketFixedBeta = (arr) => {
      let sum = 0; let w = 0;
      let anyActive = false;
      arr.forEach((l) => {
        const bm = betaModelsById[l.id];
        if (bm && !bm.expired) {
          const r = Math.max(1, Number(l.ratio || 1));
          sum += bm.betaFixedLocal * r;
          w += r;
          anyActive = true;
        }
      });
      return anyActive && w > 0 ? sum / w : null;
    };
    const effBetaA = avgBucketFixedBeta(frontLegs);
    const effBetaB = avgBucketFixedBeta(backLegs);
    const firstActiveBm = Object.values(betaModelsById).find((bm) => bm && !bm.expired);
    const betaSrc = firstActiveBm ? firstActiveBm.source : 'SVI';
    const fmtBeta = (v) => `${v >= 0 ? '+' : ''}${v.toFixed(1)}v`;
    const betaEffEl = document.getElementById('sc-beta-eff-sub');
    let betaEffSummary = '';
    if (!sc.spotVolBetaEnabled || sc.spotVolBeta <= 0.01) {
      if (betaEffEl) betaEffEl.innerHTML = '<span class="text-slate-500">Off (Sticky-Strike Flat IV)</span><span></span>';
    } else {
      const parts = [];
      if (hasFrontLegs) parts.push(effBetaA !== null ? `A ${fmtBeta(effBetaA)}` : 'A Exp');
      if (hasBackLegs) parts.push(effBetaB !== null ? `B ${fmtBeta(effBetaB)}` : 'B Exp');
      betaEffSummary = parts.join(' · ');
      if (betaEffEl) {
        betaEffEl.innerHTML = `<span class="text-cyan-300/90">Fixed-K &beta;: ${_escHtml(betaEffSummary)}</span><span class="text-slate-500">${_escHtml(betaSrc)} &middot; T^-${BETA_TERM_ALPHA}</span>`;
      }
    }

    const hmMode = sc.heatmapMode || 'back';
    const hmTitles = {
      back: '2D Scenario Matrix (Spot Move vs. Back-Month Δ IV)',
      front: isSingleFront ? '2D Scenario Matrix (Spot Move vs. Expiry Δ IV)' : '2D Scenario Matrix (Spot Move vs. Front-Month Δ IV)',
      front_back: '2D Scenario Matrix (Front-Month Δ IV vs. Back-Month Δ IV)',
    };
    _setText('sc-heatmap-title', hmTitles[hmMode] || hmTitles.back);

    const betaNote = sc.spotVolBetaEnabled
      ? `30D β: +${sc.spotVolBeta.toFixed(1)}v (${betaEffSummary ? 'Fixed-K ' + betaEffSummary : 'T^-' + BETA_TERM_ALPHA})`
      : 'Spot-Vol Beta: OFF';
    const expWarn = (isShortExpired && hmMode !== 'back') ? ' · Front expired at 100% eval (lower Eval Time for Front IV sensitivity)' : '';
    const clockNote = useVar ? 'Var-T Clock' : 'Cal BS Clock';
    const evalShortTag = (vc && evalCtx.evalEtMs !== null) ? vc.formatEtTimestamp(evalCtx.evalEtMs, { compact: true }) : `${sc.evalTimePct}%`;
    let hmNote = '';
    if (hmMode === 'front') {
      hmNote = isSingleFront
        ? `${clockNote} (${evalShortTag}) · ${betaNote}${expWarn}`
        : `${clockNote} (${evalShortTag}) · Back ΔIV: ${sc.ivShift >= 0 ? '+' : ''}${sc.ivShift.toFixed(1)}v · ${betaNote}${expWarn}`;
    } else if (hmMode === 'front_back') {
      hmNote = `${clockNote} · Spot: ${sc.spotMovePct >= 0 ? '+' : ''}${sc.spotMovePct.toFixed(1)}% (${scenarioSpot.toFixed(0)}) · Eval: ${evalShortTag} · ${betaNote}${expWarn}`;
    } else {
      const frontNote = isShortExpired ? 'Front: Expired' : `Front ΔIV: ${sc.frontIvShift >= 0 ? '+' : ''}${sc.frontIvShift.toFixed(1)}v`;
      hmNote = `${clockNote} (${evalShortTag}) · ${frontNote} · ${betaNote}`;
    }
    _setText('sc-heatmap-note', hmNote);

    document.querySelectorAll('.sc-hm-mode-btn').forEach((btn) => {
      const isAct = btn.dataset.scHmMode === hmMode;
      btn.className = isAct
        ? 'sc-hm-mode-btn px-2 py-0.5 rounded-md text-[10px] font-semibold bg-cyan-500/20 text-cyan-300 border border-cyan-400/50 transition-all cursor-pointer'
        : 'sc-hm-mode-btn px-2 py-0.5 rounded-md text-[10px] font-medium text-slate-400 hover:text-white border border-transparent transition-all cursor-pointer';
    });

    const liveNowRes = evaluateSpreadPnL(sc.spot, nowCtx, 0, 0, false, entryBaselinePts, legMetricsById);
    let replayLabel = '';
    if (isTracking && sc.activeHistorySnapIdx !== null && Array.isArray(sc.activeTrade.snapshots)) {
      const rSnap = sc.activeTrade.snapshots[sc.activeHistorySnapIdx];
      if (rSnap) {
        const shortTime = String(rSnap.as_of_et || '').slice(5, 16).trim();
        replayLabel = shortTime ? `Replay ${shortTime}` : 'Replay';
      }
    }
    let trailPoints = [];
    if (isTracking && Array.isArray(sc.activeTrade.snapshots)) {
      sc.activeTrade.snapshots.forEach((s, idx) => {
        if (s && typeof s.spot === 'number' && isFinite(s.spot) && s.spot > 0 && typeof s.pnl_usd === 'number' && isFinite(s.pnl_usd)) {
          const hasStaleLeg = Array.isArray(s.legs) && s.legs.some((l) => l && l.source === 'ibkr_stale');
          const isBadSnap = s.source === 'ibkr_partial' || s.source === 'ibkr_stale' || hasStaleLeg;
          if (isBadSnap && idx !== sc.activeHistorySnapIdx) return;
          trailPoints.push({
            origIdx: idx,
            spot: Number(s.spot),
            pnlUsd: Number(s.pnl_usd),
            asOfEt: s.as_of_et || '',
            source: s.source || 'mark',
            isReplay: idx === sc.activeHistorySnapIdx,
          });
        }
      });
    }
    const trailBtn = document.getElementById('sc-btn-toggle-trail');
    if (trailBtn) {
      const canShowTrail = isTracking && trailPoints.length >= 2;
      trailBtn.classList.toggle('hidden', !canShowTrail);
      if (canShowTrail) {
        trailBtn.className = sc.showPayoffTrail
          ? 'px-1.5 py-0.5 rounded text-[10px] sc-mono-num font-semibold bg-emerald-500/20 text-emerald-300 border border-emerald-500/45 transition cursor-pointer'
          : 'px-1.5 py-0.5 rounded text-[10px] sc-mono-num font-medium bg-[#0b0f19] text-slate-400 hover:text-white border border-slate-700/80 transition cursor-pointer';
      }
    }

    chartData = {
      spots,
      pcts,
      evalCurve,
      baseCurve,
      nowCurve,
      effFrontIVs,
      effBackIVs,
      effFrontCalIVs,
      effBackCalIVs,
      useVarTime: useVar,
      isShortExpired,
      scenarioSpot,
      scenarioPnL: scenRes.pnlDollar,
      entrySpotPin: isTracking ? Number(sc.activeTrade.entry_spot) : null,
      liveNowPnL: isTracking ? (netDebitDollar - entryBaselineDollar) : liveNowRes.pnlDollar,
      trailPoints,
      showPayoffTrail: Boolean(isTracking && sc.showPayoffTrail && trailPoints.length >= 2),
      replayLabel,
      isTracking,
      rangePct,
      kpiCrossings: crossings,
    };
    renderPayoffChart();
    renderHeatmap(evalCtx, entryBaselinePts, legMetricsById, baseFrontActiveIV, betaModelsById);
    syncPlaybookBanner();
    if (isTracking) _refreshTrackerBanner();
  }

  function resizeCanvas() {
    const canvas = document.getElementById('sc-payoff-canvas');
    const container = document.getElementById('sc-chart-container');
    if (!canvas || !container) return;
    const rect = container.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    renderPayoffChart();
  }

  function renderPayoffChart() {
    if (!chartData) return;
    const canvas = document.getElementById('sc-payoff-canvas');
    const container = document.getElementById('sc-chart-container');
    if (!canvas || !container) return;
    const W = container.clientWidth;
    const H = container.clientHeight;
    if (W <= 0 || H <= 0) return;

    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, W, H);
    const pad = { top: 28, right: 20, bottom: 32, left: 66 };
    const plotW = W - pad.left - pad.right;
    const plotH = H - pad.top - pad.bottom;

    const { spots, evalCurve, baseCurve, nowCurve, scenarioSpot, scenarioPnL } = chartData;
    const minSpot = spots[0];
    const maxSpot = spots[spots.length - 1];

    let minY = 0;
    let maxY = 0;
    for (let i = 0; i < evalCurve.length; i++) {
      minY = Math.min(minY, evalCurve[i], baseCurve[i], nowCurve[i]);
      maxY = Math.max(maxY, evalCurve[i], baseCurve[i], nowCurve[i]);
    }
    const rangeY = Math.max(400, maxY - minY);
    minY -= rangeY * 0.14;
    maxY += rangeY * 0.14;

    const xOf = (s) => pad.left + ((s - minSpot) / (maxSpot - minSpot)) * plotW;
    const yOf = (v) => pad.top + ((maxY - v) / (maxY - minY)) * plotH;
    const zeroY = yOf(0);

    ctx.font = '10px monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (let i = 0; i <= 5; i++) {
      const val = minY + (i / 5) * (maxY - minY);
      const y = yOf(val);
      ctx.strokeStyle = 'rgba(51, 65, 85, 0.35)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(W - pad.right, y);
      ctx.stroke();
      ctx.fillStyle = '#94a3b8';
      ctx.fillText(fmtDollar(val, val > 0), pad.left - 8, y);
    }

    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const rangePct = chartData.rangePct || CHART_RANGE_DEFAULT;
    let tickStep = 1.0;
    if (rangePct <= 1.5) tickStep = 0.5;
    else if (rangePct <= 4.0) tickStep = 1.0;
    else if (rangePct <= 8.0) tickStep = 2.0;
    else if (rangePct <= 12.0) tickStep = 3.0;
    else tickStep = 5.0;
    const maxTickIdx = Math.floor((rangePct + 1e-9) / tickStep);
    for (let m = -maxTickIdx; m <= maxTickIdx; m++) {
      const pct = +(m * tickStep).toFixed(2);
      const s = sc.spot * (1 + pct / 100);
      const x = xOf(s);
      if (x < pad.left - 1 || x > W - pad.right + 1) continue;
      ctx.strokeStyle = pct === 0 ? 'rgba(148, 163, 184, 0.3)' : 'rgba(51, 65, 85, 0.28)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, pad.top);
      ctx.lineTo(x, H - pad.bottom);
      ctx.stroke();
      ctx.fillStyle = pct === 0 ? '#e2e8f0' : '#94a3b8';
      ctx.fillText(`${s.toFixed(0)}`, x, H - pad.bottom + 5);
      ctx.fillStyle = '#64748b';
      ctx.font = '9px monospace';
      const pctLbl = Number.isInteger(pct) ? `${pct}` : pct.toFixed(1);
      ctx.fillText(`${pct > 0 ? '+' : ''}${pctLbl}%`, x, H - pad.bottom + 17);
      ctx.font = '10px monospace';
    }

    if (zeroY >= pad.top && zeroY <= H - pad.bottom) {
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.65)';
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      ctx.moveTo(pad.left, zeroY);
      ctx.lineTo(W - pad.right, zeroY);
      ctx.stroke();
    }

    const drawStrike = (strike, lbl, col) => {
      if (strike < minSpot || strike > maxSpot) return;
      const sx = xOf(strike);
      ctx.save();
      ctx.strokeStyle = col;
      ctx.setLineDash([3, 3]);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(sx, pad.top);
      ctx.lineTo(sx, H - pad.bottom);
      ctx.stroke();
      ctx.fillStyle = col;
      ctx.font = '10px monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      ctx.fillText(lbl, sx, pad.top - 4);
      ctx.restore();
    };
    if (sc.mode === 'double') {
      drawStrike(sc.dblPutStrike, `P ${sc.dblPutStrike}`, 'rgba(244, 63, 94, 0.85)');
      drawStrike(sc.dblCallStrike, `C ${sc.dblCallStrike}`, 'rgba(16, 185, 129, 0.85)');
    } else if (sc.mode === 'custom') {
      const byStrike = {};
      getActiveLegs().forEach((leg) => {
        const k = Number(leg.strike);
        if (!byStrike[k]) byStrike[k] = { strike: k, netQty: 0, tags: [] };
        const signedQty = leg.side * Math.max(1, Number(leg.ratio || 1));
        byStrike[k].netQty += signedQty;
        byStrike[k].tags.push(`${signedQty > 0 ? '+' : ''}${signedQty} ${leg.type === 'put' ? 'P' : 'C'}`);
      });
      Object.values(byStrike).forEach((g) => {
        const col = g.netQty > 0 ? 'rgba(16, 185, 129, 0.85)' : (g.netQty < 0 ? 'rgba(244, 63, 94, 0.85)' : 'rgba(56, 189, 248, 0.85)');
        drawStrike(g.strike, `${g.tags.join('/')} ${g.strike}`, col);
      });
    } else {
      const same = sc.shortStrike === sc.longStrike;
      drawStrike(sc.shortStrike, same ? `K ${sc.shortStrike}` : `A ${sc.shortStrike}`, 'rgba(56, 189, 248, 0.85)');
      if (!same) drawStrike(sc.longStrike, `B ${sc.longStrike}`, 'rgba(251, 191, 36, 0.85)');
    }

    // Profit/Loss Shading
    ctx.save();
    ctx.beginPath();
    ctx.rect(pad.left, pad.top, plotW, Math.max(0, zeroY - pad.top));
    ctx.clip();
    ctx.beginPath();
    ctx.moveTo(xOf(spots[0]), zeroY);
    for (let i = 0; i < spots.length; i++) ctx.lineTo(xOf(spots[i]), yOf(evalCurve[i]));
    ctx.lineTo(xOf(spots[spots.length - 1]), zeroY);
    ctx.closePath();
    const gp = ctx.createLinearGradient(0, pad.top, 0, zeroY);
    gp.addColorStop(0, 'rgba(16, 185, 129, 0.25)');
    gp.addColorStop(1, 'rgba(16, 185, 129, 0.02)');
    ctx.fillStyle = gp;
    ctx.fill();
    ctx.restore();

    ctx.save();
    ctx.beginPath();
    ctx.rect(pad.left, zeroY, plotW, Math.max(0, H - pad.bottom - zeroY));
    ctx.clip();
    ctx.beginPath();
    ctx.moveTo(xOf(spots[0]), zeroY);
    for (let i = 0; i < spots.length; i++) ctx.lineTo(xOf(spots[i]), yOf(evalCurve[i]));
    ctx.lineTo(xOf(spots[spots.length - 1]), zeroY);
    ctx.closePath();
    const gn = ctx.createLinearGradient(0, zeroY, 0, H - pad.bottom);
    gn.addColorStop(0, 'rgba(244, 63, 94, 0.03)');
    gn.addColorStop(1, 'rgba(244, 63, 94, 0.22)');
    ctx.fillStyle = gn;
    ctx.fill();
    ctx.restore();

    const drawLine = (arr, col, w, dash) => {
      ctx.save();
      ctx.strokeStyle = col;
      ctx.lineWidth = w;
      ctx.setLineDash(dash);
      ctx.lineJoin = 'round';
      ctx.beginPath();
      for (let i = 0; i < spots.length; i++) {
        const x = xOf(spots[i]);
        const y = yOf(arr[i]);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.restore();
    };
    drawLine(nowCurve, 'rgba(148, 163, 184, 0.5)', 1.25, [4, 4]);
    drawLine(baseCurve, 'rgba(251, 191, 36, 0.72)', 1.5, [6, 4]);
    drawLine(evalCurve, '#38bdf8', 2.4, []);

    if (chartData.isTracking && chartData.showPayoffTrail && Array.isArray(chartData.trailPoints) && chartData.trailPoints.length >= 2) {
      const tp = chartData.trailPoints;
      ctx.save();
      ctx.beginPath();
      ctx.rect(pad.left, pad.top, plotW, plotH);
      ctx.clip();

      ctx.strokeStyle = 'rgba(226, 232, 240, 0.42)';
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      for (let i = 0; i < tp.length; i++) {
        const tx = xOf(tp[i].spot);
        const ty = yOf(tp[i].pnlUsd);
        if (i === 0) ctx.moveTo(tx, ty);
        else ctx.lineTo(tx, ty);
      }
      ctx.stroke();

      for (let i = 0; i < tp.length; i++) {
        const pt = tp[i];
        const tx = xOf(pt.spot);
        const ty = yOf(pt.pnlUsd);
        const ageAlpha = 0.35 + 0.65 * (i / Math.max(1, tp.length - 1));
        ctx.beginPath();
        ctx.arc(tx, ty, pt.isReplay ? 4.2 : (i === 0 ? 3.4 : 2.5), 0, Math.PI * 2);
        ctx.fillStyle = pt.pnlUsd >= 0
          ? `rgba(16, 185, 129, ${ageAlpha.toFixed(2)})`
          : `rgba(244, 63, 94, ${ageAlpha.toFixed(2)})`;
        ctx.fill();
        if (i === 0 || pt.isReplay) {
          ctx.strokeStyle = pt.isReplay ? '#fbbf24' : 'rgba(251, 191, 36, 0.85)';
          ctx.lineWidth = 1.3;
          ctx.stroke();
        }
      }
      ctx.restore();
    }

    if (chartData.isTracking && typeof chartData.entrySpotPin === 'number' && isFinite(chartData.entrySpotPin)) {
      const es = chartData.entrySpotPin;
      if (es >= minSpot && es <= maxSpot) {
        const ex = xOf(es);
        ctx.save();
        ctx.strokeStyle = 'rgba(251, 191, 36, 0.55)';
        ctx.setLineDash([2, 4]);
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(ex, pad.top);
        ctx.lineTo(ex, H - pad.bottom);
        ctx.stroke();
        ctx.fillStyle = 'rgba(251, 191, 36, 0.85)';
        ctx.font = '9px monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        ctx.fillText(`Entry ${es.toFixed(0)}`, ex, pad.top + 3);
        ctx.restore();
      }
      if (sc.spot >= minSpot && sc.spot <= maxSpot && typeof chartData.liveNowPnL === 'number') {
        const nx = xOf(sc.spot);
        const ny = yOf(chartData.liveNowPnL);
        ctx.save();
        ctx.beginPath();
        ctx.arc(nx, ny, 5, 0, Math.PI * 2);
        ctx.fillStyle = chartData.liveNowPnL >= 0 ? '#10b981' : '#f43f5e';
        ctx.strokeStyle = '#fbbf24';
        ctx.lineWidth = 1.8;
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = chartData.replayLabel ? '#fcd34d' : '#e2e8f0';
        ctx.font = '9px monospace';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(`${chartData.replayLabel || 'Now'} ${fmtDollar(chartData.liveNowPnL)}`, nx + 8, ny);
        ctx.restore();
      }
    }

    if (scenarioSpot >= minSpot && scenarioSpot <= maxSpot) {
      const sx = xOf(scenarioSpot);
      const sy = yOf(scenarioPnL);
      ctx.save();
      ctx.beginPath();
      ctx.arc(sx, sy, 6, 0, Math.PI * 2);
      ctx.fillStyle = scenarioPnL >= 0 ? 'rgba(16, 185, 129, 0.28)' : 'rgba(244, 63, 94, 0.28)';
      ctx.fill();
      ctx.beginPath();
      ctx.arc(sx, sy, 3.8, 0, Math.PI * 2);
      ctx.fillStyle = scenarioPnL >= 0 ? '#10b981' : '#f43f5e';
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1.5;
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    if (hoverIdx !== null && hoverIdx >= 0 && hoverIdx < spots.length) {
      const hx = xOf(spots[hoverIdx]);
      const hy = yOf(evalCurve[hoverIdx]);
      ctx.save();
      ctx.strokeStyle = 'rgba(226, 232, 240, 0.35)';
      ctx.setLineDash([3, 3]);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(hx, pad.top);
      ctx.lineTo(hx, H - pad.bottom);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(hx, hy, 4.5, 0, Math.PI * 2);
      ctx.fillStyle = '#38bdf8';
      ctx.strokeStyle = '#0b0f19';
      ctx.lineWidth = 1.5;
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }
  }

  function handleCanvasPointer(clientX) {
    const canvas = document.getElementById('sc-payoff-canvas');
    if (!chartData || !canvas) return;
    const rect = canvas.getBoundingClientRect();
    const plotW = rect.width - 86;
    const relX = clientX - rect.left - 66;
    if (relX < 0 || relX > plotW || plotW <= 0) {
      hideTooltip();
      return;
    }
    const idx = Math.max(0, Math.min(chartData.spots.length - 1, Math.round((relX / plotW) * (chartData.spots.length - 1))));
    hoverIdx = idx;

    _setText('sc-tt-spot', chartData.spots[idx].toFixed(2));
    const pct = chartData.pcts[idx];
    _setText('sc-tt-pct', `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`);
    const ev = chartData.evalCurve[idx];
    const ttEval = document.getElementById('sc-tt-eval');
    if (ttEval) {
      ttEval.textContent = fmtDollar(ev);
      ttEval.className = `font-bold ${ev >= 0 ? 'text-emerald-400' : 'text-rose-400'}`;
    }
    _setText('sc-tt-base', fmtDollar(chartData.baseCurve[idx]));
    _setText('sc-tt-now', fmtDollar(chartData.nowCurve[idx]));
    if (chartData.isShortExpired) {
      _setText('sc-tt-front-iv', 'Expired');
    } else if (chartData.useVarTime && chartData.effFrontCalIVs) {
      _setText('sc-tt-front-iv', `${chartData.effFrontIVs[idx].toFixed(1)}% (Cal ${chartData.effFrontCalIVs[idx].toFixed(1)}%)`);
    } else {
      _setText('sc-tt-front-iv', `${chartData.effFrontIVs[idx].toFixed(1)}%`);
    }
    if (chartData.useVarTime && chartData.effBackCalIVs && chartData.effBackCalIVs[idx] > 0) {
      _setText('sc-tt-back-iv', `${chartData.effBackIVs[idx].toFixed(1)}% (Cal ${chartData.effBackCalIVs[idx].toFixed(1)}%)`);
    } else {
      _setText('sc-tt-back-iv', `${chartData.effBackIVs[idx].toFixed(1)}%`);
    }

    const tt = document.getElementById('sc-chart-tooltip');
    if (tt) {
      tt.classList.remove('hidden');
      if (relX > plotW * 0.55) { tt.style.left = '14px'; tt.style.right = 'auto'; }
      else { tt.style.left = 'auto'; tt.style.right = '14px'; }
    }
    renderPayoffChart();
  }

  function hideTooltip() {
    hoverIdx = null;
    document.getElementById('sc-chart-tooltip')?.classList.add('hidden');
    renderPayoffChart();
  }

  function renderHeatmap(evalCtx, entryDebitPts, legMetricsById = null, baseFrontActiveIV = null, betaModelsById = null) {
    const table = document.getElementById('sc-heatmap-table');
    if (!table) return;
    const hmMode = sc.heatmapMode || 'back';
    const baseFrontIV = (typeof baseFrontActiveIV === 'number' && isFinite(baseFrontActiveIV))
      ? baseFrontActiveIV
      : (sc.mode === 'double' ? (sc.dblPutShortIV + sc.dblCallShortIV) / 2 : sc.shortIV);
    const scenarioSpot = sc.spot * (1 + sc.spotMovePct / 100);

    let cornerLbl = 'Spot \\ &Delta;Back IV';
    let rows = getHeatmapSpotMoves(sc.chartRangePct);
    let cols = HM_IV_SHIFTS;
    const spotTol = Math.max(0.15, clampChartRange(sc.chartRangePct) * 0.045);
    let isActiveRow = (pct) => Math.abs(sc.spotMovePct - pct) < spotTol;
    let isActiveCol = (ivSh) => Math.abs(sc.ivShift - ivSh) < 0.25;
    let fmtRowLbl = (pct) => {
      const s = sc.spot * (1 + pct / 100);
      return `<span>${pct > 0 ? '+' : ''}${pct.toFixed(1)}%</span> <span class="text-[10px] text-slate-500">(${s.toFixed(0)})</span>`;
    };
    let fmtColLbl = (ivSh) => `${ivSh > 0 ? '+' : ''}${ivSh.toFixed(1)}v`;
    let evalCell = (pct, bSh) => evaluateSpreadPnL(sc.spot * (1 + pct / 100), evalCtx, sc.frontIvShift, bSh, sc.spotVolBetaEnabled, entryDebitPts, legMetricsById, betaModelsById).pnlDollar;

    if (hmMode === 'front') {
      cornerLbl = 'Spot \\ &Delta;Front IV';
      cols = HM_FRONT_IV_SHIFTS;
      isActiveCol = (fSh) => Math.abs(sc.frontIvShift - fSh) < 0.35;
      evalCell = (pct, fSh) => evaluateSpreadPnL(sc.spot * (1 + pct / 100), evalCtx, fSh, sc.ivShift, sc.spotVolBetaEnabled, entryDebitPts, legMetricsById, betaModelsById).pnlDollar;
    } else if (hmMode === 'front_back') {
      cornerLbl = '&Delta;Front \\ &Delta;Back IV';
      rows = HM_FRONT_IV_SHIFTS;
      cols = HM_IV_SHIFTS;
      isActiveRow = (fSh) => Math.abs(sc.frontIvShift - fSh) < 0.35;
      fmtRowLbl = (fSh) => {
        const effF = Math.max(1, baseFrontIV + fSh);
        return `<span>${fSh > 0 ? '+' : ''}${fSh.toFixed(1)}v</span> <span class="text-[10px] text-slate-500">(${effF.toFixed(1)}%)</span>`;
      };
      evalCell = (fSh, bSh) => evaluateSpreadPnL(scenarioSpot, evalCtx, fSh, bSh, sc.spotVolBetaEnabled, entryDebitPts, legMetricsById, betaModelsById).pnlDollar;
    }

    const grid = [];
    let maxAbs = 1;
    rows.forEach((rVal) => {
      const row = cols.map((cVal) => {
        const pnl = evalCell(rVal, cVal);
        maxAbs = Math.max(maxAbs, Math.abs(pnl));
        return pnl;
      });
      grid.push(row);
    });

    let html = '<thead><tr class="border-b border-slate-800">';
    html += `<th class="py-1.5 px-2 text-left text-[10px] uppercase text-slate-400 bg-[#0b0f19] rounded-tl-lg">${cornerLbl}</th>`;
    const activeColCls = hmMode === 'front' ? 'text-sky-300 font-bold' : 'text-amber-300 font-bold';
    cols.forEach((cVal) => {
      html += `<th class="py-1.5 px-2 text-[11px] bg-[#0b0f19] ${isActiveCol(cVal) ? activeColCls : 'text-slate-400'}">${fmtColLbl(cVal)}</th>`;
    });
    html += '</tr></thead><tbody>';

    const activeRowCls = hmMode === 'front_back' ? 'text-sky-300 font-bold' : 'text-cyan-300 font-bold';
    rows.forEach((rVal, rIdx) => {
      const rowAct = isActiveRow(rVal);
      html += '<tr class="border-b border-slate-800/50">';
      html += `<td class="py-1.5 px-2 text-left whitespace-nowrap bg-[#0b0f19]/60 ${rowAct ? activeRowCls : 'text-slate-300'}">${fmtRowLbl(rVal)}</td>`;
      cols.forEach((cVal, cIdx) => {
        const val = grid[rIdx][cIdx];
        const intensity = Math.min(0.42, (Math.abs(val) / maxAbs) * 0.42 + 0.05);
        const bg = val >= 0 ? `rgba(16, 185, 129, ${intensity.toFixed(2)})` : `rgba(244, 63, 94, ${intensity.toFixed(2)})`;
        const txtCol = val >= 0 ? 'text-emerald-200' : 'text-rose-200';
        const isSel = rowAct && isActiveCol(cVal);
        const ring = isSel ? 'ring-2 ring-inset ring-cyan-400 font-bold' : '';
        html += `<td data-sc-hm-r="${rVal}" data-sc-hm-c="${cVal}" style="background-color:${bg}" class="sc-hm-cell py-1.5 px-2 cursor-pointer transition-all hover:brightness-125 ${txtCol} ${ring}">${fmtDollar(val)}</td>`;
      });
      html += '</tr>';
    });
    html += '</tbody>';
    table.innerHTML = html;

    table.querySelectorAll('.sc-hm-cell').forEach((cell) => {
      cell.addEventListener('click', () => {
        const rv = parseFloat(cell.dataset.scHmR);
        const cv = parseFloat(cell.dataset.scHmC);
        if (hmMode === 'front') {
          sc.spotMovePct = rv;
          sc.frontIvShift = cv;
        } else if (hmMode === 'front_back') {
          sc.frontIvShift = rv;
          sc.ivShift = cv;
        } else {
          sc.spotMovePct = rv;
          sc.ivShift = cv;
        }
        syncInputsFromState();
        recalculateAll();
      });
    });
  }

  function _populateExpiryDropdowns() {
    const selF = document.getElementById('sc-select-front-exp');
    const selB = document.getElementById('sc-select-back-exp');
    if (!selF || !selB) return;
    const seen = new Set();
    const combined = [];
    sc.expirations.forEach((e) => {
      if (!seen.has(e.key)) { seen.add(e.key); combined.push(e); }
    });
    Object.values(sc.savedExpByKey || {}).forEach((e) => {
      if (e && e.key && !seen.has(e.key)) { seen.add(e.key); combined.push(e); }
    });
    const useVar = _isVarClock();
    const prevF = sc.frontKey;
    const prevB = sc.backKey;
    const optsHtml = combined.map((e) => {
      const cat = e.catalyst ? ` · ${e.catalyst}` : '';
      const fiv = e.fiv_var ? ` FIV ${Number(e.fiv_var).toFixed(1)}%` : '';
      const atmDisp = useVar
        ? `ATM ${Number(e.atm_iv_var || e.atm_iv || 0).toFixed(1)}%v`
        : `ATM ${Number(e.atm_iv || 0).toFixed(1)}%`;
      const dteTxt = e.isSavedFallback ? `${e.dte_days.toFixed(1)}D Saved` : `${e.dte_days}D${cat} · ${atmDisp}${fiv}`;
      return `<option value="${_escHtml(e.key)}">${_escHtml(e.iso_date)} (${_escHtml(dteTxt)})</option>`;
    }).join('');
    selF.innerHTML = optsHtml;
    selB.innerHTML = optsHtml;
    if (prevF) selF.value = prevF;
    if (prevB) selB.value = prevB;
  }

  function _tb() {
    return window.OvervixTradeBook || null;
  }

  function _escHtml(s) {
    return _tb() ? _tb().escHtml(s) : String(s == null ? '' : s);
  }

  function _computeRemainingDte(isoDate, settlement) {
    return _tb() ? _tb().computeRemainingDte(isoDate, settlement) : 0;
  }

  function _formatElapsed(createdAtUtc) {
    return _tb() ? _tb().formatElapsed(createdAtUtc) : '--';
  }

  function _estimateTradeLiveState(trade, opts = {}) {
    return _tb() ? _tb().estimateTradeLiveState(trade, sc.spot, opts) : null;
  }

  function _buildSparklineSvg(snapshots, width = 148, height = 28) {
    if (!_tb()) return '';
    const arr = Array.isArray(snapshots) ? snapshots : [];
    const clean = arr.filter((s) => {
      if (!s) return false;
      if (s.source === 'ibkr_stale') return false;
      return !(Array.isArray(s.legs) && s.legs.some((l) => l && l.source === 'ibkr_stale'));
    });
    return _tb().buildSparklineSvg(clean.length >= 2 ? clean : arr, width, height);
  }

  function _getCleanIbkrSnaps(trade) {
    if (!trade || !Array.isArray(trade.snapshots) || !Array.isArray(trade.legs) || !trade.legs.length) return [];
    const tradeLegIds = trade.legs.map((l) => l.id);
    const hasCompleteLegs = (s) => {
      if (!s || !s.ts_utc || !(Number(s.spot) > 0) || typeof s.spread_val_pts !== 'number' || !isFinite(s.spread_val_pts)) return false;
      const parsedMs = Date.parse(s.ts_utc);
      if (!Number.isFinite(parsedMs)) return false;
      const slArr = Array.isArray(s.legs) ? s.legs : [];
      const byId = {};
      slArr.forEach((sl) => { if (sl && sl.id) byId[sl.id] = sl; });
      return tradeLegIds.every((id) => byId[id] && byId[id].source !== 'ibkr_stale' && typeof byId[id].iv === 'number' && isFinite(byId[id].iv) && byId[id].iv > 0);
    };

    const pureIbkr = [];
    const fallbackAll = [];
    trade.snapshots.forEach((s, origIdx) => {
      if (!hasCompleteLegs(s)) return;
      const rec = { ...s, origIdx };
      if (s.source === 'ibkr') pureIbkr.push(rec);
      if (s.source === 'ibkr' || s.source === 'ibkr_model' || s.source === 'entry') fallbackAll.push(rec);
    });
    return pureIbkr.length >= 2 ? pureIbkr : fallbackAll;
  }

  function _getAttrSnaps(trade) {
    if (!trade || !Array.isArray(trade.snapshots) || !Array.isArray(trade.legs) || !trade.legs.length) return [];
    const tradeLegIds = trade.legs.map((l) => l.id);
    const allowedSources = new Set(['entry', 'ibkr', 'ibkr_model', 'close']);
    const hasCompleteLegs = (s) => {
      if (!s || !allowedSources.has(s.source) || !s.ts_utc || !(Number(s.spot) > 0) || typeof s.spread_val_pts !== 'number' || !isFinite(s.spread_val_pts)) return false;
      if (!Number.isFinite(Date.parse(s.ts_utc))) return false;
      const byId = {};
      (Array.isArray(s.legs) ? s.legs : []).forEach((sl) => { if (sl && sl.id) byId[sl.id] = sl; });
      return tradeLegIds.every((id) => {
        const sl = byId[id];
        if (!sl || sl.source === 'ibkr_stale') return false;
        const hasMid = typeof sl.mid === 'number' && isFinite(sl.mid) && sl.mid >= 0;
        const hasIv = typeof sl.iv === 'number' && isFinite(sl.iv) && sl.iv > 0;
        return hasMid || hasIv;
      });
    };
    const res = [];
    trade.snapshots.forEach((s, origIdx) => {
      if (hasCompleteLegs(s)) res.push({ ...s, origIdx });
    });
    return res;
  }

  function _legClockBounds(leg, t0EtMs, tKEtMs, iv0Cal, vc) {
    const closeMs = (vc && leg.iso_date) ? vc.getExpiryCloseEtMs(leg.iso_date, leg.settlement) : null;
    let c0;
    let ck;
    let v0;
    let vk;
    if (vc && closeMs !== null && t0EtMs !== null && tKEtMs !== null) {
      c0 = Math.max(1e-5, (closeMs - t0EtMs) / 86400000);
      ck = Math.max(0.0, (closeMs - tKEtMs) / 86400000);
      v0 = Math.max(1e-5, vc.computeVarDaysToExpiry(t0EtMs, leg.iso_date, leg.settlement) || c0);
      vk = Math.max(0.0, vc.computeVarDaysToExpiry(tKEtMs, leg.iso_date, leg.settlement) || 0);
    } else {
      c0 = Math.max(1e-5, Number(leg.dte0 || leg.entry_dte || 1));
      const dtDays = (t0EtMs !== null && tKEtMs !== null) ? Math.max(0, (tKEtMs - t0EtMs) / 86400000) : 0;
      ck = Math.max(0.0, c0 - dtDays);
      v0 = c0;
      vk = ck;
    }
    const tCal0 = c0 / 365.0;
    const tVar0 = vc ? (v0 / vc.EFF_DAYS_PER_YEAR) : tCal0;
    const tCalK = ck / 365.0;
    const tVarK = vc ? (vk / vc.EFF_DAYS_PER_YEAR) : tCalK;
    const iv0Var = (vc && tVar0 > 1e-8) ? vc.calIvToVarIv(iv0Cal, tCal0, tVar0) : iv0Cal;
    return { c0, ck, v0, vk, tCal0, tVar0, tCalK, tVarK, iv0Var };
  }

  function _priceLegAtClock(leg, spot, tCal, tVar, ivPct, useVar, vc) {
    const optType = leg.right === 'P' ? 'put' : 'call';
    const qEff = DIV_YIELD;
    if (tCal <= 1e-8) {
      if (leg.settled_price != null && isFinite(Number(leg.settled_price))) {
        return Number(leg.settled_price);
      }
      return bsm(spot, leg.strike, 0, RISK_FREE_RATE, qEff, 0.2, optType).price;
    }
    return (useVar && vc)
      ? vc.bsmVar(spot, leg.strike, tCal, tVar, RISK_FREE_RATE, qEff, Math.max(0.01, ivPct) / 100.0, optType).price
      : bsm(spot, leg.strike, tCal, RISK_FREE_RATE, qEff, Math.max(0.01, ivPct) / 100.0, optType).price;
  }

  function _resolveLegAttrIv(leg, sLeg, spot, tCal, tVar, fallbackCalIv, useVar, vc) {
    const fallbackActive = (useVar && vc && tVar > 1e-8)
      ? vc.calIvToVarIv(fallbackCalIv, tCal, tVar)
      : fallbackCalIv;
    if (sLeg && typeof sLeg.mid === 'number' && isFinite(sLeg.mid) && sLeg.mid > 0 && vc && typeof vc.impliedVolVar === 'function' && tCal > 1e-8) {
      const optType = leg.right === 'P' ? 'put' : 'call';
      const tVarEff = (useVar && tVar > 1e-8) ? tVar : tCal;
      return vc.impliedVolVar(Number(sLeg.mid), spot, Number(leg.strike), tCal, tVarEff, RISK_FREE_RATE, DIV_YIELD, optType, fallbackActive);
    }
    return fallbackActive;
  }

  function _predictLegAtTarget(leg, spot0, t0EtMs, iv0Cal, spotK, tKEtMs, opts = {}) {
    const vc = _vc();
    const pd = _pd();
    const evalSmile = (pd && typeof pd.evalSmileVol === 'function') ? pd.evalSmileVol : null;
    const optType = leg.right === 'P' ? 'put' : 'call';
    const qEff = DIV_YIELD;
    const useVar = opts.useVar !== undefined ? Boolean(opts.useVar) : _isVarClock();
    const useBeta = opts.useBeta !== undefined ? Boolean(opts.useBeta) : (sc.spotVolBetaEnabled && sc.spotVolBeta > 0.01);
    const beta30 = opts.beta30 !== undefined ? Number(opts.beta30) : sc.spotVolBeta;
    const sortedSmiles = opts.sortedSmiles || _collectNormalizedSurfaceSmiles();

    const { ck, vk, tCal0, tVar0, tCalK, tVarK, iv0Var } = _legClockBounds(leg, t0EtMs, tKEtMs, iv0Cal, vc);
    const spotMovePct = spot0 > 0 ? ((spotK - spot0) / spot0) * 100.0 : 0.0;

    // Anchor T0 prices
    const p0Legacy = bsm(spot0, leg.strike, tCal0, RISK_FREE_RATE, qEff, iv0Cal / 100.0, optType).price;
    const p0Var = (vc && tVar0 > 1e-8)
      ? vc.bsmVar(spot0, leg.strike, tCal0, tVar0, RISK_FREE_RATE, qEff, iv0Var / 100.0, optType).price
      : p0Legacy;
    const p0Active = useVar ? p0Var : p0Legacy;

    // 1. Legacy Cal BS + Flat Beta
    const ivLegacyCal = Math.max(1.0, iv0Cal - (useBeta ? spotMovePct * beta30 : 0.0));
    const pkLegacy = ck <= 1e-8
      ? bsm(spotK, leg.strike, 0, RISK_FREE_RATE, qEff, 0.2, optType).price
      : bsm(spotK, leg.strike, tCalK, RISK_FREE_RATE, qEff, ivLegacyCal / 100.0, optType).price;

    // 2. Const Var-T IV (beta = 0)
    const pkConst = ck <= 1e-8
      ? bsm(spotK, leg.strike, 0, RISK_FREE_RATE, qEff, 0.2, optType).price
      : (vc
        ? vc.bsmVar(spotK, leg.strike, tCalK, tVarK, RISK_FREE_RATE, qEff, iv0Var / 100.0, optType).price
        : bsm(spotK, leg.strike, tCalK, RISK_FREE_RATE, qEff, iv0Cal / 100.0, optType).price);

    // 3. Active Model (active clock + term-decay + SVI fixed-K slide + log-vol)
    let predActiveDispIv = useVar ? iv0Var : iv0Cal;
    let betaFixedLocal = 0.0;
    let pkActive;
    if (ck <= 1e-8) {
      predActiveDispIv = 0;
      pkActive = bsm(spotK, leg.strike, 0, RISK_FREE_RATE, qEff, 0.2, optType).price;
    } else {
      const baseActiveIv = useVar ? iv0Var : iv0Cal;
      const effRemDays = useVar ? vk : ck;
      const t30 = useVar ? BETA_VAR_T30 : BETA_CAL_T30;
      const tMin = useVar ? BETA_VAR_TMIN : BETA_CAL_TMIN;
      const effSmileDays = Math.max(effRemDays, tMin);
      const betaScale = Math.pow(effSmileDays / t30, -BETA_TERM_ALPHA);
      const betaAtm = beta30 * betaScale;
      const slideWeight = beta30 <= 0.01 ? 0 : Math.min(1.0, beta30 / 0.5);

      const tEff = useVar ? (effSmileDays / vc.EFF_DAYS_PER_YEAR) : (effSmileDays / 365.0);
      const shape = _interpSurfaceShape(ck, sortedSmiles);
      const carryFactor = Math.exp((RISK_FREE_RATE - qEff) * tCalK);
      const fRef = spot0 * carryFactor;
      const sigAtm = Math.max(0.02, baseActiveIv / 100.0);
      let fit = null;
      if (pd && typeof pd.fitDampedPoly3Point === 'function') {
        const sqrtT = Math.sqrt(tEff);
        const sigP = Math.max(0.02, sigAtm * (1.0 + shape.normBf + 0.5 * shape.normRr));
        const sigC = Math.max(0.02, sigAtm * (1.0 + shape.normBf - 0.5 * shape.normRr));
        const kP = -0.6745 * sigP * sqrtT + 0.5 * sigP * sigP * tEff;
        const kC = +0.6745 * sigC * sqrtT + 0.5 * sigC * sigC * tEff;
        fit = pd.fitDampedPoly3Point(fRef, tEff, sigAtm, sigP, sigC, kP, kC);
      } else if (pd && typeof pd.fitSVI3Point === 'function') {
        const sigP = Math.max(0.02, sigAtm * (1.0 + shape.normBf + 0.5 * shape.normRr));
        const sigC = Math.max(0.02, sigAtm * (1.0 + shape.normBf - 0.5 * shape.normRr));
        fit = pd.fitSVI3Point(fRef, tEff, sigAtm, sigP, sigC);
      }
      const sigRef = (fit && evalSmile) ? evalSmile(leg.strike, fRef, tEff, fit) : null;
      const fallbackSkewSlope = Math.max(0, (shape.normRr * baseActiveIv) / (1.35 * Math.max(0.5, baseActiveIv * Math.sqrt(tEff))));

      if (fit && evalSmile && sigRef > 1e-6) {
        const sigDown = evalSmile(leg.strike, fRef * 0.995, tEff, fit);
        const sigUp = evalSmile(leg.strike, fRef * 1.005, tEff, fit);
        const mSkew = ((sigUp - sigDown) / sigRef) * baseActiveIv;
        betaFixedLocal = betaAtm - slideWeight * mSkew;
      } else {
        betaFixedLocal = betaAtm - slideWeight * fallbackSkewSlope;
      }

      if (useBeta && beta30 > 0.01 && Math.abs(spotMovePct) >= 1e-9) {
        const rawArg = (-betaAtm * spotMovePct) / Math.max(5.0, baseActiveIv);
        const mFloat = Math.exp(BETA_LOG_SAT * Math.tanh(rawArg / BETA_LOG_SAT));
        let mSlide = 1.0;
        if (fit && evalSmile && sigRef > 1e-6) {
          const sigNew = evalSmile(leg.strike, spotK * carryFactor, tEff, fit);
          const rawRatio = Math.max(0.25, Math.min(3.0, sigNew / sigRef));
          mSlide = Math.pow(rawRatio, slideWeight);
        } else {
          const slideArg = (fallbackSkewSlope * slideWeight * spotMovePct) / Math.max(5.0, baseActiveIv);
          mSlide = Math.exp(0.85 * Math.tanh(slideArg / 0.85));
        }
        predActiveDispIv = Math.max(1.0, baseActiveIv * mFloat * mSlide);
      }

      pkActive = (useVar && vc)
        ? vc.bsmVar(spotK, leg.strike, tCalK, tVarK, RISK_FREE_RATE, qEff, predActiveDispIv / 100.0, optType).price
        : bsm(spotK, leg.strike, tCalK, RISK_FREE_RATE, qEff, predActiveDispIv / 100.0, optType).price;
    }

    const predIvActiveVar = (useVar || !vc || ck <= 1e-8)
      ? predActiveDispIv
      : vc.calIvToVarIv(predActiveDispIv, tCalK, tVarK);
    const predIvLegacyVar = (vc && ck > 1e-8 && tVarK > 1e-8)
      ? vc.calIvToVarIv(ivLegacyCal, tCalK, tVarK)
      : ivLegacyCal;

    return {
      dPxActive: pkActive - p0Active,
      dPxConst: pkConst - p0Var,
      dPxLegacy: pkLegacy - p0Legacy,
      predActiveDispIv,
      predIvActiveVar,
      predIvLegacyCal: ivLegacyCal,
      predIvLegacyVar,
      iv0Var,
      betaFixedLocal: useBeta ? betaFixedLocal : 0.0,
    };
  }

  function _evaluateTradeForecastAccuracy(trade, mode = 'entry', opts = null) {
    const vc = _vc();
    const snaps = _getCleanIbkrSnaps(trade);
    if (!trade || snaps.length < 2) {
      return { valid: false, points: [], count: 0 };
    }
    const qty = Math.max(1, Number(trade.qty || 1));
    const entryDebitPts = Number(trade.entry_debit_pts || 0);
    const legs = Array.isArray(trade.legs) ? trade.legs : [];
    const sortedSmiles = _collectNormalizedSurfaceSmiles();
    const useVar = _isVarClock();
    const hasOverride = Boolean(opts && typeof opts.betaOverride === 'number' && isFinite(opts.betaOverride));
    const beta30 = hasOverride ? Math.max(0.0, Number(opts.betaOverride)) : sc.spotVolBeta;
    const useBeta = hasOverride ? beta30 > 0.01 : (sc.spotVolBetaEnabled && beta30 > 0.01);

    const legIvVarAt = (leg, ivCal, etMs) => {
      if (!vc || !leg.iso_date || etMs === null) return ivCal;
      const c = vc.computeCalDaysToExpiry(etMs, leg.iso_date, leg.settlement);
      const v = vc.computeVarDaysToExpiry(etMs, leg.iso_date, leg.settlement);
      if (!(c > 1e-6) || !(v > 1e-6)) return ivCal;
      return vc.calIvToVarIv(ivCal, c / 365.0, v / vc.EFF_DAYS_PER_YEAR);
    };

    const points = [];
    const sFirst = snaps[0];
    const costBasisUsd = Math.max(
      100 * qty,
      Math.abs(entryDebitPts > 0 ? entryDebitPts : Number(sFirst.spread_val_pts || 0)) * MULTIPLIER * qty
    );
    if (mode === 'entry') {
      const s0Legs = {};
      sFirst.legs.forEach((sl) => { if (sl && sl.id) s0Legs[sl.id] = sl; });
      const t0EtMs = vc ? vc.utcMsToEtPseudoMs(Date.parse(sFirst.ts_utc)) : null;
      const anchorPnl = (Number(sFirst.spread_val_pts) - entryDebitPts) * MULTIPLIER * qty;
      const fLeg0 = legs.find((l) => l.bucket === 'front') || legs[0];
      const bLeg0 = legs.find((l) => l.bucket === 'back') || (legs.length > 1 ? legs[legs.length - 1] : null);
      const fIv0Var = fLeg0 && s0Legs[fLeg0.id] ? legIvVarAt(fLeg0, Number(s0Legs[fLeg0.id].iv), t0EtMs) : null;
      const bIv0Var = (bLeg0 && bLeg0 !== fLeg0 && s0Legs[bLeg0.id]) ? legIvVarAt(bLeg0, Number(s0Legs[bLeg0.id].iv), t0EtMs) : null;
      points.push({
        isAnchor: true,
        origIdx: sFirst.origIdx,
        asOfEt: sFirst.as_of_et || '--',
        tsUtc: sFirst.ts_utc,
        spot: Number(sFirst.spot),
        spotMovePct: 0.0,
        actPnl: anchorPnl,
        predActive: anchorPnl,
        predConst: anchorPnl,
        predLegacy: anchorPnl,
        errActive: 0,
        errConst: 0,
        errLegacy: 0,
        grossActive: 0,
        grossConst: 0,
        grossLegacy: 0,
        errRoiActive: 0,
        errRoiConst: 0,
        errRoiLegacy: 0,
        actFrontIvVar: fIv0Var,
        predFrontIvVar: fIv0Var,
        predFrontIvConst: fIv0Var,
        predFrontIvLegVar: fIv0Var,
        actBackIvVar: bIv0Var,
        predBackIvVar: bIv0Var,
        predBackIvConst: bIv0Var,
        predBackIvLegVar: bIv0Var,
        actFrontIvCal: fLeg0 && s0Legs[fLeg0.id] ? Number(s0Legs[fLeg0.id].iv) : null,
        predFrontIvLegacy: fLeg0 && s0Legs[fLeg0.id] ? Number(s0Legs[fLeg0.id].iv) : null,
        actBackIvCal: (bLeg0 && bLeg0 !== fLeg0 && s0Legs[bLeg0.id]) ? Number(s0Legs[bLeg0.id].iv) : null,
        predBackIvLegacy: (bLeg0 && bLeg0 !== fLeg0 && s0Legs[bLeg0.id]) ? Number(s0Legs[bLeg0.id].iv) : null,
        dFrontIvAct: 0,
        dBackIvAct: 0,
        modelBetaA: null,
        modelBetaB: null,
      });
    }

    let sumAbsActive = 0;
    let sumErrActive = 0;
    let sumAbsConst = 0;
    let sumAbsLegacy = 0;
    let sumGrossActive = 0;
    let sumGrossConst = 0;
    let sumGrossLegacy = 0;
    let cntGross = 0;
    let sumRoiActive = 0;
    let sumRoiConst = 0;
    let sumRoiLegacy = 0;
    let sumAbsFrontIv = 0;
    let sumAbsFrontIvConst = 0;
    let cntFrontIv = 0;
    let sumAbsBackIv = 0;
    let sumAbsBackIvConst = 0;
    let cntBackIv = 0;
    let sumAbsFrontIvLeg = 0;
    let sumAbsBackIvLeg = 0;

    let xxBetaA = 0;
    let xyBetaA = 0;
    let xxBetaB = 0;
    let xyBetaB = 0;
    let sumModBetaA = 0;
    let cntModBetaA = 0;
    let sumModBetaB = 0;
    let cntModBetaB = 0;

    for (let k = 1; k < snaps.length; k++) {
      const sAnchor = mode === 'step' ? snaps[k - 1] : sFirst;
      const sTarget = snaps[k];
      const t0EtMs = vc ? vc.utcMsToEtPseudoMs(Date.parse(sAnchor.ts_utc)) : Date.parse(sAnchor.ts_utc);
      const tKEtMs = vc ? vc.utcMsToEtPseudoMs(Date.parse(sTarget.ts_utc)) : Date.parse(sTarget.ts_utc);
      const spot0 = Number(sAnchor.spot);
      const spotK = Number(sTarget.spot);
      const spotMovePct = spot0 > 0 ? ((spotK - spot0) / spot0) * 100.0 : 0.0;

      const anchorLegs = {};
      sAnchor.legs.forEach((sl) => { if (sl && sl.id) anchorLegs[sl.id] = sl; });
      const targetLegs = {};
      sTarget.legs.forEach((sl) => { if (sl && sl.id) targetLegs[sl.id] = sl; });

      let dSpreadActive = 0;
      let dSpreadConst = 0;
      let dSpreadLegacy = 0;
      let grossLegActive = 0;
      let grossLegConst = 0;
      let grossLegLegacy = 0;
      let hasGrossLegs = false;
      let fActVarSum = 0; let fPredVarSum = 0; let fPredConstSum = 0; let fActCalSum = 0; let fPredLegSum = 0; let fPredLegVarSum = 0; let fW = 0; let fBetaSum = 0; let fDvAct = 0;
      let bActVarSum = 0; let bPredVarSum = 0; let bPredConstSum = 0; let bActCalSum = 0; let bPredLegSum = 0; let bPredLegVarSum = 0; let bW = 0; let bBetaSum = 0; let bDvAct = 0;

      for (let i = 0; i < legs.length; i++) {
        const leg = legs[i];
        const l0 = anchorLegs[leg.id];
        const lk = targetLegs[leg.id];
        if (!l0 || !lk) continue;
        const ratio = Math.max(1, Number(leg.ratio || 1));
        const mult = Number(leg.side || 1) * ratio;
        const res = _predictLegAtTarget(leg, spot0, t0EtMs, Number(l0.iv), spotK, tKEtMs, {
          useVar,
          useBeta,
          beta30,
          sortedSmiles,
        });
        dSpreadActive += mult * res.dPxActive;
        dSpreadConst += mult * res.dPxConst;
        dSpreadLegacy += mult * res.dPxLegacy;

        if (typeof l0.mid === 'number' && isFinite(l0.mid) && typeof lk.mid === 'number' && isFinite(lk.mid)) {
          const dPxActLeg = Number(lk.mid) - Number(l0.mid);
          const legMult = ratio * MULTIPLIER * qty;
          grossLegActive += Math.abs(res.dPxActive - dPxActLeg) * legMult;
          grossLegConst += Math.abs(res.dPxConst - dPxActLeg) * legMult;
          grossLegLegacy += Math.abs(res.dPxLegacy - dPxActLeg) * legMult;
          hasGrossLegs = true;
        }

        const actCalK = Number(lk.iv);
        const actVarK = legIvVarAt(leg, actCalK, tKEtMs);
        const isBack = leg.bucket === 'back';
        if (!isBack) {
          fActVarSum += actVarK * ratio;
          fPredVarSum += res.predIvActiveVar * ratio;
          fPredConstSum += res.iv0Var * ratio;
          fActCalSum += actCalK * ratio;
          fPredLegSum += res.predIvLegacyCal * ratio;
          fPredLegVarSum += res.predIvLegacyVar * ratio;
          fBetaSum += res.betaFixedLocal * ratio;
          fDvAct += (actVarK - res.iv0Var) * ratio;
          fW += ratio;
        } else {
          bActVarSum += actVarK * ratio;
          bPredVarSum += res.predIvActiveVar * ratio;
          bPredConstSum += res.iv0Var * ratio;
          bActCalSum += actCalK * ratio;
          bPredLegSum += res.predIvLegacyCal * ratio;
          bPredLegVarSum += res.predIvLegacyVar * ratio;
          bBetaSum += res.betaFixedLocal * ratio;
          bDvAct += (actVarK - res.iv0Var) * ratio;
          bW += ratio;
        }
      }

      const actPnl = mode === 'step'
        ? (Number(sTarget.spread_val_pts) - Number(sAnchor.spread_val_pts)) * MULTIPLIER * qty
        : (Number(sTarget.spread_val_pts) - entryDebitPts) * MULTIPLIER * qty;
      const baseAnchorPnl = mode === 'step' ? 0 : (Number(sAnchor.spread_val_pts) - entryDebitPts) * MULTIPLIER * qty;
      const predActive = baseAnchorPnl + dSpreadActive * MULTIPLIER * qty;
      const predConst = baseAnchorPnl + dSpreadConst * MULTIPLIER * qty;
      const predLegacy = baseAnchorPnl + dSpreadLegacy * MULTIPLIER * qty;

      const errActive = predActive - actPnl;
      const errConst = predConst - actPnl;
      const errLegacy = predLegacy - actPnl;
      const errRoiActive = (Math.abs(errActive) / costBasisUsd) * 100.0;
      const errRoiConst = (Math.abs(errConst) / costBasisUsd) * 100.0;
      const errRoiLegacy = (Math.abs(errLegacy) / costBasisUsd) * 100.0;
      sumAbsActive += Math.abs(errActive);
      sumErrActive += errActive;
      sumAbsConst += Math.abs(errConst);
      sumAbsLegacy += Math.abs(errLegacy);
      sumRoiActive += errRoiActive;
      sumRoiConst += errRoiConst;
      sumRoiLegacy += errRoiLegacy;
      if (hasGrossLegs) {
        sumGrossActive += grossLegActive;
        sumGrossConst += grossLegConst;
        sumGrossLegacy += grossLegLegacy;
        cntGross += 1;
      }

      const actFrontIvVar = fW > 0 ? fActVarSum / fW : null;
      const predFrontIvVar = fW > 0 ? fPredVarSum / fW : null;
      const predFrontIvConst = fW > 0 ? fPredConstSum / fW : null;
      const actBackIvVar = bW > 0 ? bActVarSum / bW : null;
      const predBackIvVar = bW > 0 ? bPredVarSum / bW : null;
      const predBackIvConst = bW > 0 ? bPredConstSum / bW : null;
      const actFrontIvCal = fW > 0 ? fActCalSum / fW : null;
      const predFrontIvLegacy = fW > 0 ? fPredLegSum / fW : null;
      const predFrontIvLegVar = fW > 0 ? fPredLegVarSum / fW : null;
      const actBackIvCal = bW > 0 ? bActCalSum / bW : null;
      const predBackIvLegacy = bW > 0 ? bPredLegSum / bW : null;
      const predBackIvLegVar = bW > 0 ? bPredLegVarSum / bW : null;
      const dFrontIvAct = fW > 0 ? fDvAct / fW : null;
      const dBackIvAct = bW > 0 ? bDvAct / bW : null;
      const modelBetaA = fW > 0 ? fBetaSum / fW : null;
      const modelBetaB = bW > 0 ? bBetaSum / bW : null;

      if (actFrontIvVar !== null && predFrontIvVar !== null) {
        sumAbsFrontIv += Math.abs(predFrontIvVar - actFrontIvVar);
        if (predFrontIvConst !== null) sumAbsFrontIvConst += Math.abs(predFrontIvConst - actFrontIvVar);
        if (predFrontIvLegVar !== null) sumAbsFrontIvLeg += Math.abs(predFrontIvLegVar - actFrontIvVar);
        cntFrontIv += 1;
      }
      if (actBackIvVar !== null && predBackIvVar !== null) {
        sumAbsBackIv += Math.abs(predBackIvVar - actBackIvVar);
        if (predBackIvConst !== null) sumAbsBackIvConst += Math.abs(predBackIvConst - actBackIvVar);
        if (predBackIvLegVar !== null) sumAbsBackIvLeg += Math.abs(predBackIvLegVar - actBackIvVar);
        cntBackIv += 1;
      }
      if (modelBetaA !== null) { sumModBetaA += modelBetaA; cntModBetaA += 1; }
      if (modelBetaB !== null) { sumModBetaB += modelBetaB; cntModBetaB += 1; }
      if (Math.abs(spotMovePct) >= 0.15) {
        if (dFrontIvAct !== null) {
          xxBetaA += spotMovePct * spotMovePct;
          xyBetaA += (-spotMovePct) * dFrontIvAct;
        }
        if (dBackIvAct !== null) {
          xxBetaB += spotMovePct * spotMovePct;
          xyBetaB += (-spotMovePct) * dBackIvAct;
        }
      }

      points.push({
        isAnchor: false,
        origIdx: sTarget.origIdx,
        asOfEt: sTarget.as_of_et || '--',
        tsUtc: sTarget.ts_utc,
        spot: spotK,
        spotMovePct,
        actPnl,
        predActive,
        predConst,
        predLegacy,
        errActive,
        errConst,
        errLegacy,
        grossActive: hasGrossLegs ? grossLegActive : null,
        grossConst: hasGrossLegs ? grossLegConst : null,
        grossLegacy: hasGrossLegs ? grossLegLegacy : null,
        errRoiActive,
        errRoiConst,
        errRoiLegacy,
        actFrontIvVar,
        predFrontIvVar,
        predFrontIvConst,
        predFrontIvLegVar,
        actBackIvVar,
        predBackIvVar,
        predBackIvConst,
        predBackIvLegVar,
        actFrontIvCal,
        predFrontIvLegacy,
        actBackIvCal,
        predBackIvLegacy,
        dFrontIvAct,
        dBackIvAct,
        modelBetaA,
        modelBetaB,
      });
    }

    const n = snaps.length - 1;
    const spotsAll = snaps.map((s) => Number(s.spot));
    const spMin = Math.min(...spotsAll);
    const spMax = Math.max(...spotsAll);
    const spotSpanPct = spMin > 0 ? ((spMax - spMin) / spMin) * 100.0 : 0.0;

    return {
      valid: n > 0,
      count: n,
      mode,
      points,
      spotSpanPct,
      maeActive: sumAbsActive / n,
      biasActive: sumErrActive / n,
      maeConst: sumAbsConst / n,
      maeLegacy: sumAbsLegacy / n,
      maeGrossActive: cntGross > 0 ? sumGrossActive / cntGross : null,
      maeGrossConst: cntGross > 0 ? sumGrossConst / cntGross : null,
      maeGrossLegacy: cntGross > 0 ? sumGrossLegacy / cntGross : null,
      maeRoiActive: sumRoiActive / n,
      maeRoiConst: sumRoiConst / n,
      maeRoiLegacy: sumRoiLegacy / n,
      maeFrontIv: cntFrontIv > 0 ? sumAbsFrontIv / cntFrontIv : null,
      maeBackIv: cntBackIv > 0 ? sumAbsBackIv / cntBackIv : null,
      maeFrontIvConst: cntFrontIv > 0 ? sumAbsFrontIvConst / cntFrontIv : null,
      maeBackIvConst: cntBackIv > 0 ? sumAbsBackIvConst / cntBackIv : null,
      maeFrontIvLegacy: cntFrontIv > 0 ? sumAbsFrontIvLeg / cntFrontIv : null,
      maeBackIvLegacy: cntBackIv > 0 ? sumAbsBackIvLeg / cntBackIv : null,
      realBetaA: xxBetaA >= 0.05 ? xyBetaA / xxBetaA : null,
      realBetaB: xxBetaB >= 0.05 ? xyBetaB / xxBetaB : null,
      avgModelBetaA: cntModBetaA > 0 ? sumModBetaA / cntModBetaA : null,
      avgModelBetaB: cntModBetaB > 0 ? sumModBetaB / cntModBetaB : null,
      _olsStats: { xxBetaA, xyBetaA, xxBetaB, xyBetaB },
    };
  }

  function _evaluatePortfolioAccuracy(mode = 'entry', opts = null) {
    const trades = _tb() ? (_tb().getTrades() || []) : [];
    const rows = [];
    let totCount = 0;
    let sumAbsActive = 0;
    let sumErrActive = 0;
    let sumAbsConst = 0;
    let sumAbsLegacy = 0;
    let sumGrossActive = 0;
    let sumGrossConst = 0;
    let sumGrossLegacy = 0;
    let cntGross = 0;
    let sumRoiActive = 0;
    let sumRoiConst = 0;
    let sumRoiLegacy = 0;
    let sumAbsFrontIv = 0;
    let sumAbsFrontIvConst = 0;
    let cntFrontIv = 0;
    let sumAbsBackIv = 0;
    let sumAbsBackIvConst = 0;
    let cntBackIv = 0;
    let sumAbsFrontIvLeg = 0;
    let sumAbsBackIvLeg = 0;
    let xxA = 0; let xyA = 0;
    let xxB = 0; let xyB = 0;
    let sumModA = 0; let cntModA = 0;
    let sumModB = 0; let cntModB = 0;

    trades.forEach((t) => {
      const res = _evaluateTradeForecastAccuracy(t, mode, opts);
      if (!res.valid) return;
      rows.push({
        id: t.id,
        name: t.name || 'Saved Spread',
        strategy: t.strategy || t.mode || 'Spread',
        ...res,
      });
      res.points.forEach((p) => {
        if (p.isAnchor) return;
        totCount += 1;
        sumAbsActive += Math.abs(p.errActive);
        sumErrActive += p.errActive;
        sumAbsConst += Math.abs(p.errConst);
        sumAbsLegacy += Math.abs(p.errLegacy);
        sumRoiActive += p.errRoiActive || 0;
        sumRoiConst += p.errRoiConst || 0;
        sumRoiLegacy += p.errRoiLegacy || 0;
        if (p.grossActive !== null && isFinite(p.grossActive)) {
          sumGrossActive += p.grossActive;
          sumGrossConst += p.grossConst;
          sumGrossLegacy += p.grossLegacy;
          cntGross += 1;
        }
        if (p.actFrontIvVar !== null && p.predFrontIvVar !== null) {
          sumAbsFrontIv += Math.abs(p.predFrontIvVar - p.actFrontIvVar);
          if (p.predFrontIvConst !== null) sumAbsFrontIvConst += Math.abs(p.predFrontIvConst - p.actFrontIvVar);
          if (p.predFrontIvLegVar !== null) sumAbsFrontIvLeg += Math.abs(p.predFrontIvLegVar - p.actFrontIvVar);
          cntFrontIv += 1;
        }
        if (p.actBackIvVar !== null && p.predBackIvVar !== null) {
          sumAbsBackIv += Math.abs(p.predBackIvVar - p.actBackIvVar);
          if (p.predBackIvConst !== null) sumAbsBackIvConst += Math.abs(p.predBackIvConst - p.actBackIvVar);
          if (p.predBackIvLegVar !== null) sumAbsBackIvLeg += Math.abs(p.predBackIvLegVar - p.actBackIvVar);
          cntBackIv += 1;
        }
        if (p.modelBetaA !== null) { sumModA += p.modelBetaA; cntModA += 1; }
        if (p.modelBetaB !== null) { sumModB += p.modelBetaB; cntModB += 1; }
      });
      xxA += res._olsStats.xxBetaA;
      xyA += res._olsStats.xyBetaA;
      xxB += res._olsStats.xxBetaB;
      xyB += res._olsStats.xyBetaB;
    });

    return {
      valid: totCount > 0,
      tradeCount: rows.length,
      count: totCount,
      rows,
      maeActive: totCount > 0 ? sumAbsActive / totCount : 0,
      biasActive: totCount > 0 ? sumErrActive / totCount : 0,
      maeConst: totCount > 0 ? sumAbsConst / totCount : 0,
      maeLegacy: totCount > 0 ? sumAbsLegacy / totCount : 0,
      maeGrossActive: cntGross > 0 ? sumGrossActive / cntGross : null,
      maeGrossConst: cntGross > 0 ? sumGrossConst / cntGross : null,
      maeGrossLegacy: cntGross > 0 ? sumGrossLegacy / cntGross : null,
      maeRoiActive: totCount > 0 ? sumRoiActive / totCount : 0,
      maeRoiConst: totCount > 0 ? sumRoiConst / totCount : 0,
      maeRoiLegacy: totCount > 0 ? sumRoiLegacy / totCount : 0,
      maeFrontIv: cntFrontIv > 0 ? sumAbsFrontIv / cntFrontIv : null,
      maeBackIv: cntBackIv > 0 ? sumAbsBackIv / cntBackIv : null,
      maeFrontIvConst: cntFrontIv > 0 ? sumAbsFrontIvConst / cntFrontIv : null,
      maeBackIvConst: cntBackIv > 0 ? sumAbsBackIvConst / cntBackIv : null,
      maeFrontIvLegacy: cntFrontIv > 0 ? sumAbsFrontIvLeg / cntFrontIv : null,
      maeBackIvLegacy: cntBackIv > 0 ? sumAbsBackIvLeg / cntBackIv : null,
      realBetaA: xxA >= 0.05 ? xyA / xxA : null,
      realBetaB: xxB >= 0.05 ? xyB / xxB : null,
      avgModelBetaA: cntModA > 0 ? sumModA / cntModA : null,
      avgModelBetaB: cntModB > 0 ? sumModB / cntModB : null,
    };
  }

  function _fitBetaToHistory() {
    const evalAt = (b) => (sc.accScope === 'all'
      ? _evaluatePortfolioAccuracy(sc.accMode, { betaOverride: b })
      : _evaluateTradeForecastAccuracy(sc.activeTrade, sc.accMode, { betaOverride: b }));

    const probe = evalAt(0.0);
    if (!probe || !probe.valid) return;

    let bestBeta = 0.0;
    let bestRes = probe;
    let bestObjVal = (probe.maeGrossActive !== null && isFinite(probe.maeGrossActive))
      ? probe.maeGrossActive
      : probe.maeActive;
    let bestObjLabel = (probe.maeGrossActive !== null && isFinite(probe.maeGrossActive)) ? 'Gross' : 'Net';

    for (let i = 1; i <= 30; i++) {
      const b = +(i * 0.1).toFixed(1);
      const res = evalAt(b);
      if (!res || !res.valid) continue;
      const hasGross = res.maeGrossActive !== null && isFinite(res.maeGrossActive);
      const objVal = hasGross ? res.maeGrossActive : res.maeActive;
      const objLabel = hasGross ? 'Gross' : 'Net';
      if (objVal < bestObjVal - 1e-6 || (Math.abs(objVal - bestObjVal) <= 1e-6 && res.maeActive < bestRes.maeActive - 1e-6)) {
        bestBeta = b;
        bestRes = res;
        bestObjVal = objVal;
        bestObjLabel = objLabel;
      }
    }

    sc.spotVolBetaEnabled = true;
    sc.spotVolBeta = bestBeta;
    const betaWrap = document.getElementById('sc-beta-wrap');
    if (betaWrap) betaWrap.style.opacity = '1';
    sc.accFitStatus = bestObjLabel === 'Net'
      ? `Fitted β = ${bestBeta.toFixed(1)}v (Net ${fmtDollar(bestRes.maeActive, false)})`
      : `Fitted β = ${bestBeta.toFixed(1)}v (${bestObjLabel} ${fmtDollar(bestObjVal, false)} · Net ${fmtDollar(bestRes.maeActive, false)})`;
    syncInputsFromState();
    recalculateAll();
  }

  function _evaluateTradeAttribution(trade) {
    const vc = _vc();
    const snaps = _getAttrSnaps(trade);
    if (!trade || snaps.length < 2) {
      return { valid: false, rows: [], count: 0 };
    }
    const qty = Math.max(1, Number(trade.qty || 1));
    const entryDebitPts = Number(trade.entry_debit_pts || 0);
    const legs = Array.isArray(trade.legs) ? trade.legs : [];
    const sortedSmiles = _collectNormalizedSurfaceSmiles();
    const useVar = _isVarClock();
    const useBeta = sc.spotVolBetaEnabled && sc.spotVolBeta > 0.01;
    const beta30 = sc.spotVolBeta;

    const sFirst = snaps[0];
    const spotFirst = Number(sFirst.spot || 0);
    let sFirstMarkPts = 0;
    let hasAllFirstMids = legs.length > 0;
    const firstMap = {};
    (Array.isArray(sFirst.legs) ? sFirst.legs : []).forEach((sl) => { if (sl && sl.id) firstMap[sl.id] = sl; });
    for (let i = 0; i < legs.length; i++) {
      const leg = legs[i];
      const lFirst = firstMap[leg.id];
      if (!lFirst || typeof lFirst.mid !== 'number' || !isFinite(lFirst.mid)) {
        hasAllFirstMids = false;
        break;
      }
      const mult = Number(leg.side || 1) * Math.max(1, Number(leg.ratio || 1));
      sFirstMarkPts += mult * Number(lFirst.mid);
    }
    if (!hasAllFirstMids) sFirstMarkPts = Number(sFirst.spread_val_pts);
    const anchorSlipUsd = (sFirstMarkPts - entryDebitPts) * MULTIPLIER * qty;

    let cumSpot = 0;
    let cumTime = 0;
    let cumFrontIv = 0;
    let cumBackIv = 0;
    let cumBetaVol = 0;
    let cumCrush = 0;
    let cumFrontIvPts = 0;
    let cumBackIvPts = 0;
    const rows = [];

    for (let k = 1; k < snaps.length; k++) {
      const sPrev = snaps[k - 1];
      const sCurr = snaps[k];
      const t0EtMs = vc ? vc.utcMsToEtPseudoMs(Date.parse(sPrev.ts_utc)) : Date.parse(sPrev.ts_utc);
      const tKEtMs = vc ? vc.utcMsToEtPseudoMs(Date.parse(sCurr.ts_utc)) : Date.parse(sCurr.ts_utc);
      const spot0 = Number(sPrev.spot);
      const spotK = Number(sCurr.spot);
      const spotMovePctStep = spot0 > 0 ? ((spotK - spot0) / spot0) * 100.0 : 0.0;
      const spotMovePctCum = spotFirst > 0 ? ((spotK - spotFirst) / spotFirst) * 100.0 : 0.0;

      const prevLegs = {};
      sPrev.legs.forEach((sl) => { if (sl && sl.id) prevLegs[sl.id] = sl; });
      const currLegs = {};
      sCurr.legs.forEach((sl) => { if (sl && sl.id) currLegs[sl.id] = sl; });

      let dSpot = 0;
      let dTime = 0;
      let dFrontIv = 0;
      let dBackIv = 0;
      let dBetaVol = 0;
      let dCrush = 0;
      let fDvSum = 0;
      let fW = 0;
      let bDvSum = 0;
      let bW = 0;

      for (let i = 0; i < legs.length; i++) {
        const leg = legs[i];
        const l0 = prevLegs[leg.id];
        const lk = currLegs[leg.id];
        if (!l0 || !lk) continue;
        const ratio = Math.max(1, Number(leg.ratio || 1));
        const multUsd = Number(leg.side || 1) * ratio * MULTIPLIER * qty;
        const iv0Cal = Number(l0.iv || leg.entry_iv || 18);
        const ivKCal = Number(lk.iv || iv0Cal);

        const bounds = _legClockBounds(leg, t0EtMs, tKEtMs, iv0Cal, vc);
        const iv0Active = _resolveLegAttrIv(leg, l0, spot0, bounds.tCal0, bounds.tVar0, iv0Cal, useVar, vc);
        const ivKActive = _resolveLegAttrIv(leg, lk, spotK, bounds.tCalK, bounds.tVarK, ivKCal, useVar, vc);
        const iv0CalMark = (useVar && vc && bounds.tVar0 > 1e-8)
          ? vc.varIvToCalIv(iv0Active, bounds.tCal0, bounds.tVar0)
          : iv0Active;

        const predRes = _predictLegAtTarget(leg, spot0, t0EtMs, iv0CalMark, spotK, tKEtMs, {
          useVar,
          useBeta,
          beta30,
          sortedSmiles,
        });
        const ivBeta = predRes.predActiveDispIv;

        const p0 = _priceLegAtClock(leg, spot0, bounds.tCal0, bounds.tVar0, iv0Active, useVar, vc);
        const pSpotF = _priceLegAtClock(leg, spotK, bounds.tCal0, bounds.tVar0, iv0Active, useVar, vc);
        const pTimeF = _priceLegAtClock(leg, spotK, bounds.tCalK, bounds.tVarK, iv0Active, useVar, vc);
        const pBetaF = _priceLegAtClock(leg, spotK, bounds.tCalK, bounds.tVarK, ivBeta, useVar, vc);
        const p1 = _priceLegAtClock(leg, spotK, bounds.tCalK, bounds.tVarK, ivKActive, useVar, vc);

        const pBetaR = _priceLegAtClock(leg, spot0, bounds.tCal0, bounds.tVar0, ivBeta, useVar, vc);
        const pVolR = _priceLegAtClock(leg, spot0, bounds.tCal0, bounds.tVar0, ivKActive, useVar, vc);
        const pTimeR = _priceLegAtClock(leg, spot0, bounds.tCalK, bounds.tVarK, ivKActive, useVar, vc);

        dSpot += multUsd * 0.5 * ((pSpotF - p0) + (p1 - pTimeR));
        dTime += multUsd * 0.5 * ((pTimeF - pSpotF) + (pTimeR - pVolR));
        dBetaVol += multUsd * 0.5 * ((pBetaF - pTimeF) + (pBetaR - p0));
        dCrush += multUsd * 0.5 * ((p1 - pBetaF) + (pVolR - pBetaR));
        const dVolUsd = multUsd * 0.5 * ((p1 - pTimeF) + (pVolR - p0));

        if (leg.bucket === 'back') {
          dBackIv += dVolUsd;
          bDvSum += (ivKActive - iv0Active) * ratio;
          bW += ratio;
        } else {
          dFrontIv += dVolUsd;
          fDvSum += (ivKActive - iv0Active) * ratio;
          fW += ratio;
        }
      }

      const dFrontIvPts = fW > 0 ? fDvSum / fW : 0;
      const dBackIvPts = bW > 0 ? bDvSum / bW : 0;
      const actStepPnl = (Number(sCurr.spread_val_pts) - Number(sPrev.spread_val_pts)) * MULTIPLIER * qty;
      const residStep = actStepPnl - (dSpot + dTime + dFrontIv + dBackIv);

      cumSpot += dSpot;
      cumTime += dTime;
      cumFrontIv += dFrontIv;
      cumBackIv += dBackIv;
      cumBetaVol += dBetaVol;
      cumCrush += dCrush;
      cumFrontIvPts += dFrontIvPts;
      cumBackIvPts += dBackIvPts;

      const actCumPnl = (Number(sCurr.spread_val_pts) - entryDebitPts) * MULTIPLIER * qty;
      const cumResid = actCumPnl - (cumSpot + cumTime + cumFrontIv + cumBackIv);

      rows.push({
        origIdx: sCurr.origIdx,
        asOfEt: sCurr.as_of_et || '--',
        spot: spotK,
        spotMovePctStep,
        spotMovePctCum,
        dSpot,
        dTime,
        dFrontIv,
        dBackIv,
        dBetaVol,
        dCrush,
        residStep,
        actStepPnl,
        dFrontIvPts,
        dBackIvPts,
        cumSpot,
        cumTime,
        cumFrontIv,
        cumBackIv,
        cumBetaVol,
        cumCrush,
        cumResid,
        actCumPnl,
        cumFrontIvPts,
        cumBackIvPts,
      });
    }

    return {
      valid: rows.length > 0,
      rows,
      count: rows.length,
      anchorSlipUsd,
      useVar,
      useBeta,
      beta30,
    };
  }

  function _resizeAccuracyCanvas() {
    const canvas = document.getElementById('sc-acc-canvas');
    const container = document.getElementById('sc-acc-chart-container');
    if (!canvas || !container) return;
    const rect = container.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    _renderAccuracyChart();
  }

  function _renderAccuracyChart() {
    const canvas = document.getElementById('sc-acc-canvas');
    const container = document.getElementById('sc-acc-chart-container');
    if (!canvas || !container) return;
    const W = container.clientWidth;
    const H = container.clientHeight;
    if (W <= 0 || H <= 0) return;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, W, H);

    if (!accChartData || !accChartData.points || accChartData.points.length < 2) {
      ctx.fillStyle = '#64748b';
      ctx.font = '11px monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('Need at least 2 live IBKR check-ins to chart forecast accuracy', W / 2, H / 2);
      return;
    }

    const pts = accChartData.points;
    const pad = { top: 14, right: 16, bottom: 24, left: 58 };
    const plotW = W - pad.left - pad.right;
    const plotH = H - pad.top - pad.bottom;

    let minY = 0;
    let maxY = 0;
    pts.forEach((p) => {
      minY = Math.min(minY, p.actPnl, p.predActive, p.predConst, p.predLegacy);
      maxY = Math.max(maxY, p.actPnl, p.predActive, p.predConst, p.predLegacy);
    });
    const spanY = Math.max(150, maxY - minY);
    minY -= spanY * 0.14;
    maxY += spanY * 0.14;

    const xOf = (i) => pad.left + (i / Math.max(1, pts.length - 1)) * plotW;
    const yOf = (v) => pad.top + ((maxY - v) / (maxY - minY)) * plotH;
    const zeroY = yOf(0);

    ctx.font = '9px monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (let i = 0; i <= 4; i++) {
      const val = minY + (i / 4) * (maxY - minY);
      const y = yOf(val);
      ctx.strokeStyle = 'rgba(51, 65, 85, 0.35)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(W - pad.right, y);
      ctx.stroke();
      ctx.fillStyle = '#94a3b8';
      ctx.fillText(fmtDollar(val, val > 0), pad.left - 6, y);
    }

    if (zeroY >= pad.top && zeroY <= H - pad.bottom) {
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.55)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(pad.left, zeroY);
      ctx.lineTo(W - pad.right, zeroY);
      ctx.stroke();
    }

    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const xLabelIdxs = pts.length <= 4
      ? pts.map((_, i) => i)
      : [0, Math.floor((pts.length - 1) / 3), Math.floor((2 * (pts.length - 1)) / 3), pts.length - 1];
    xLabelIdxs.forEach((idx) => {
      const raw = String(pts[idx].asOfEt || '');
      const lbl = raw.slice(5, 16).replace(' ET', '').trim() || `#${idx + 1}`;
      ctx.fillStyle = '#64748b';
      ctx.fillText(lbl, xOf(idx), H - pad.bottom + 6);
    });

    const drawSeries = (key, col, w, dash) => {
      ctx.save();
      ctx.strokeStyle = col;
      ctx.lineWidth = w;
      ctx.setLineDash(dash);
      ctx.lineJoin = 'round';
      ctx.beginPath();
      pts.forEach((p, i) => {
        const x = xOf(i);
        const y = yOf(p[key]);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();
      ctx.restore();
    };

    drawSeries('predLegacy', 'rgba(148, 163, 184, 0.55)', 1.2, [2, 3]);
    drawSeries('predConst', 'rgba(251, 191, 36, 0.78)', 1.5, [5, 4]);
    drawSeries('predActive', '#38bdf8', 2.0, []);
    drawSeries('actPnl', '#f8fafc', 2.1, []);

    pts.forEach((p, i) => {
      const x = xOf(i);
      const yA = yOf(p.actPnl);
      const isRep = p.origIdx === sc.activeHistorySnapIdx;
      ctx.beginPath();
      ctx.arc(x, yA, isRep ? 4.2 : 2.7, 0, Math.PI * 2);
      ctx.fillStyle = p.actPnl >= 0 ? '#10b981' : '#f43f5e';
      ctx.strokeStyle = isRep ? '#fbbf24' : '#f8fafc';
      ctx.lineWidth = isRep ? 1.8 : 1.1;
      ctx.fill();
      ctx.stroke();
    });

    if (accHoverIdx !== null && accHoverIdx >= 0 && accHoverIdx < pts.length) {
      const hx = xOf(accHoverIdx);
      const hy = yOf(pts[accHoverIdx].actPnl);
      ctx.save();
      ctx.strokeStyle = 'rgba(226, 232, 240, 0.35)';
      ctx.setLineDash([3, 3]);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(hx, pad.top);
      ctx.lineTo(hx, H - pad.bottom);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(hx, hy, 4.5, 0, Math.PI * 2);
      ctx.fillStyle = '#38bdf8';
      ctx.strokeStyle = '#0b0f19';
      ctx.lineWidth = 1.5;
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }
  }

  function _handleAccCanvasPointer(clientX) {
    const canvas = document.getElementById('sc-acc-canvas');
    if (!accChartData || !accChartData.points || !accChartData.points.length || !canvas) return;
    const rect = canvas.getBoundingClientRect();
    const plotW = rect.width - 74;
    const relX = clientX - rect.left - 58;
    if (relX < 0 || relX > plotW || plotW <= 0) {
      _hideAccTooltip();
      return;
    }
    const pts = accChartData.points;
    const idx = Math.max(0, Math.min(pts.length - 1, Math.round((relX / plotW) * Math.max(1, pts.length - 1))));
    accHoverIdx = idx;
    const p = pts[idx];

    _setText('sc-acc-tt-time', String(p.asOfEt || '--').slice(5, 16));
    _setText('sc-acc-tt-spot', `${p.spot.toFixed(1)} (${p.spotMovePct >= 0 ? '+' : ''}${p.spotMovePct.toFixed(2)}%)`);
    _setText('sc-acc-tt-act', fmtDollar(p.actPnl));
    _setText('sc-acc-tt-pred', fmtDollar(p.predActive));
    _setText('sc-acc-tt-err', `${fmtDollar(p.errActive)}${p.grossActive !== null ? ` (Gross ${fmtDollar(p.grossActive, false)})` : ''}`);
    _setText('sc-acc-tt-const', fmtDollar(p.predConst));
    _setText('sc-acc-tt-legacy', fmtDollar(p.predLegacy));
    _setText('sc-acc-tt-iva', (p.actFrontIvVar !== null && p.predFrontIvVar !== null) ? `${p.actFrontIvVar.toFixed(1)}% / ${p.predFrontIvVar.toFixed(1)}%` : '--');
    _setText('sc-acc-tt-ivb', (p.actBackIvVar !== null && p.predBackIvVar !== null) ? `${p.actBackIvVar.toFixed(1)}% / ${p.predBackIvVar.toFixed(1)}%` : '--');

    const tt = document.getElementById('sc-acc-tooltip');
    if (tt) {
      tt.classList.remove('hidden');
      if (relX > plotW * 0.55) { tt.style.left = '10px'; tt.style.right = 'auto'; }
      else { tt.style.left = 'auto'; tt.style.right = '10px'; }
    }
    _renderAccuracyChart();
  }

  function _hideAccTooltip() {
    accHoverIdx = null;
    document.getElementById('sc-acc-tooltip')?.classList.add('hidden');
    _renderAccuracyChart();
  }

  function _syncHistoryTabs() {
    const tab = sc.histTab;
    const isAcc = tab === 'accuracy';
    const isAttr = tab === 'attribution';
    const isCheck = !isAcc && !isAttr;
    const tabBase = 'px-2 py-0.5 rounded text-[10px] cursor-pointer transition';
    const setTabCls = (id, active) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.className = active
        ? `${tabBase} font-semibold bg-cyan-500/20 text-cyan-300 border border-cyan-500/40`
        : `${tabBase} font-medium text-slate-400 hover:text-white border border-transparent`;
    };
    setTabCls('sc-btn-hist-tab-checkins', isCheck);
    setTabCls('sc-btn-hist-tab-accuracy', isAcc);
    setTabCls('sc-btn-hist-tab-attribution', isAttr);
    document.getElementById('sc-trk-hist-checkins-pane')?.classList.toggle('hidden', !isCheck);
    document.getElementById('sc-trk-hist-accuracy-pane')?.classList.toggle('hidden', !isAcc);
    document.getElementById('sc-trk-hist-attribution-pane')?.classList.toggle('hidden', !isAttr);
  }

  function _renderAccuracyPanel() {
    _syncHistoryTabs();
    const isAcc = sc.histTab === 'accuracy';
    if (!isAcc) return;
    const tabBase = 'px-2 py-0.5 rounded text-[10px] cursor-pointer transition';

    const scopeBtnTrade = document.getElementById('sc-btn-acc-scope-trade');
    const scopeBtnAll = document.getElementById('sc-btn-acc-scope-all');
    const isAll = sc.accScope === 'all';
    if (scopeBtnTrade) {
      scopeBtnTrade.className = !isAll
        ? `${tabBase} font-semibold bg-cyan-500/20 text-cyan-300 border border-cyan-500/40`
        : `${tabBase} font-medium text-slate-400 hover:text-white border border-transparent`;
    }
    if (scopeBtnAll) {
      scopeBtnAll.className = isAll
        ? `${tabBase} font-semibold bg-cyan-500/20 text-cyan-300 border border-cyan-500/40`
        : `${tabBase} font-medium text-slate-400 hover:text-white border border-transparent`;
    }

    const modeBtnEntry = document.getElementById('sc-btn-acc-mode-entry');
    const modeBtnStep = document.getElementById('sc-btn-acc-mode-step');
    const isStep = sc.accMode === 'step';
    if (modeBtnEntry) {
      modeBtnEntry.className = !isStep
        ? `${tabBase} font-semibold bg-amber-500/20 text-amber-300 border border-amber-500/40`
        : `${tabBase} font-medium text-slate-400 hover:text-white border border-transparent`;
    }
    if (modeBtnStep) {
      modeBtnStep.className = isStep
        ? `${tabBase} font-semibold bg-amber-500/20 text-amber-300 border border-amber-500/40`
        : `${tabBase} font-medium text-slate-400 hover:text-white border border-transparent`;
    }

    const stats = isAll
      ? _evaluatePortfolioAccuracy(sc.accMode)
      : _evaluateTradeForecastAccuracy(sc.activeTrade, sc.accMode);

    document.getElementById('sc-acc-chart-wrap')?.classList.toggle('hidden', isAll);
    document.getElementById('sc-acc-chart-legend')?.classList.toggle('hidden', isAll);

    const fitBtn = document.getElementById('sc-btn-acc-fit-beta');
    if (fitBtn) fitBtn.disabled = !stats || !stats.valid;
    const fitStatusEl = document.getElementById('sc-acc-fit-status');
    if (fitStatusEl) {
      const hasFit = Boolean(stats && stats.valid && sc.accFitStatus);
      fitStatusEl.textContent = hasFit ? sc.accFitStatus : '';
      fitStatusEl.classList.toggle('hidden', !hasFit);
    }

    if (!stats || !stats.valid) {
      _setText('sc-acc-kpi-active', '--');
      _setText('sc-acc-kpi-active-sub', 'Need >=2 IBKR check-ins');
      _setText('sc-acc-kpi-active-sub2', '--');
      _setText('sc-acc-kpi-const', '--');
      _setText('sc-acc-kpi-const-sub', 'β=0 sticky-strike');
      _setText('sc-acc-kpi-const-sub2', '--');
      _setText('sc-acc-kpi-iv', 'A -- · B --');
      _setText('sc-acc-kpi-iv-sub', '--');
      _setText('sc-acc-kpi-iv-sub2', '--');
      _setText('sc-acc-kpi-beta', 'A -- · B --');
      _setText('sc-acc-kpi-beta-sub', '--');
      _setText('sc-acc-kpi-beta-sub2', 'Var-T ΔIV per -1% SPX (|ΔS|≥0.15%)');
      accChartData = null;
      _renderAccuracyChart();
      const thead = document.getElementById('sc-acc-thead');
      const tbody = document.getElementById('sc-acc-tbody');
      if (thead) thead.innerHTML = '';
      if (tbody) tbody.innerHTML = '<tr><td class="py-3 text-center text-slate-500">Record at least 2 live IBKR marks to compute forecast accuracy.</td></tr>';
      return;
    }

    const legPct = stats.maeLegacy > 1 ? ((stats.maeActive - stats.maeLegacy) / stats.maeLegacy) * 100 : 0;
    const vsLegTxt = stats.maeLegacy > 1 ? ` (${legPct >= 0 ? '+' : ''}${legPct.toFixed(0)}% vs Legacy ${fmtDollar(stats.maeLegacy, false)})` : '';
    const kpiActEl = document.getElementById('sc-acc-kpi-active');
    if (kpiActEl) {
      kpiActEl.innerHTML = `${_escHtml(fmtDollar(stats.maeActive, false))} <span class="text-[11px] font-normal text-slate-400">(${stats.maeRoiActive.toFixed(1)}% ROI)</span>`;
    }
    _setText('sc-acc-kpi-active-sub', `Gross Legs: ${stats.maeGrossActive !== null ? fmtDollar(stats.maeGrossActive, false) : '--'} · Bias ${fmtDollar(stats.biasActive)}`);
    _setText('sc-acc-kpi-active-sub2', `${stats.count} pts${vsLegTxt}`);

    const constWin = stats.maeConst < stats.maeActive ? 'Sticky-strike tighter' : 'Beta adds value';
    const kpiConEl = document.getElementById('sc-acc-kpi-const');
    if (kpiConEl) {
      kpiConEl.innerHTML = `${_escHtml(fmtDollar(stats.maeConst, false))} <span class="text-[11px] font-normal text-slate-400">(${stats.maeRoiConst.toFixed(1)}% ROI)</span>`;
    }
    _setText('sc-acc-kpi-const-sub', `Gross Legs: ${stats.maeGrossConst !== null ? fmtDollar(stats.maeGrossConst, false) : '--'} · ${constWin}`);
    _setText('sc-acc-kpi-const-sub2', `Legacy: Net ${fmtDollar(stats.maeLegacy, false)} · Gross ${stats.maeGrossLegacy !== null ? fmtDollar(stats.maeGrossLegacy, false) : '--'}`);

    const ivA = stats.maeFrontIv !== null ? `${stats.maeFrontIv.toFixed(2)}v` : '--';
    const ivB = stats.maeBackIv !== null ? `${stats.maeBackIv.toFixed(2)}v` : '--';
    const ivAConst = stats.maeFrontIvConst !== null ? `${stats.maeFrontIvConst.toFixed(2)}v` : '--';
    const ivBConst = stats.maeBackIvConst !== null ? `${stats.maeBackIvConst.toFixed(2)}v` : '--';
    const ivALeg = stats.maeFrontIvLegacy !== null ? `${stats.maeFrontIvLegacy.toFixed(2)}v` : '--';
    const ivBLeg = stats.maeBackIvLegacy !== null ? `${stats.maeBackIvLegacy.toFixed(2)}v` : '--';
    _setText('sc-acc-kpi-iv', `A ${ivA} · B ${ivB}`);
    _setText('sc-acc-kpi-iv-sub', `Const Var-T: A ${ivAConst} · B ${ivBConst}`);
    _setText('sc-acc-kpi-iv-sub2', `Legacy (eqVar): A ${ivALeg} · B ${ivBLeg}`);

    const fmtB = (v) => (v !== null && isFinite(v) ? `${v >= 0 ? '+' : ''}${v.toFixed(2)}v` : '--');
    _setText('sc-acc-kpi-beta', `A ${fmtB(stats.realBetaA)} · B ${fmtB(stats.realBetaB)}`);
    _setText('sc-acc-kpi-beta-sub', `Model Fixed-K: A ${fmtB(stats.avgModelBetaA)} · B ${fmtB(stats.avgModelBetaB)}`);
    _setText('sc-acc-kpi-beta-sub2', 'Var-T ΔIV per -1% SPX (|ΔS|≥0.15%)');

    const thead = document.getElementById('sc-acc-thead');
    const tbody = document.getElementById('sc-acc-tbody');

    if (isAll) {
      accChartData = null;
      if (thead) {
        thead.innerHTML = `<tr class="text-slate-400 border-b border-slate-800">
          <th class="py-1 px-2">Trade</th>
          <th class="py-1 px-2">Pts</th>
          <th class="py-1 px-2">Spot Span</th>
          <th class="py-1 px-2">Active Net (ROI)</th>
          <th class="py-1 px-2">Gross Leg</th>
          <th class="py-1 px-2">Const-IV Net (ROI)</th>
          <th class="py-1 px-2">Legacy Net</th>
          <th class="py-1 px-2">Realized &beta; (A / B)</th>
        </tr>`;
      }
      if (tbody) {
        tbody.innerHTML = stats.rows.map((r) => {
          const isCur = sc.activeTradeId === r.id;
          const rowCls = isCur
            ? 'bg-cyan-500/10 ring-1 ring-inset ring-cyan-500/40 cursor-pointer hover:bg-cyan-500/15 transition-colors'
            : 'cursor-pointer hover:bg-slate-800/70 transition-colors';
          const beatLeg = r.maeActive <= r.maeLegacy;
          const grossStr = r.maeGrossActive !== null ? fmtDollar(r.maeGrossActive, false) : '--';
          const grossTitle = `Const Gross ${r.maeGrossConst !== null ? fmtDollar(r.maeGrossConst, false) : '--'} · Legacy Gross ${r.maeGrossLegacy !== null ? fmtDollar(r.maeGrossLegacy, false) : '--'}`;
          const maskedErr = r.maeGrossActive !== null && r.maeGrossActive > r.maeActive * 2.5;
          return `<tr data-acc-trade-id="${_escHtml(r.id)}" class="${rowCls}" title="Click to open this trade in calculator">
            <td class="py-1 px-2 text-slate-200 truncate max-w-[200px]">${_escHtml(r.name)}</td>
            <td class="py-1 px-2 text-slate-400">${r.count}</td>
            <td class="py-1 px-2 text-slate-300">${r.spotSpanPct.toFixed(2)}%</td>
            <td class="py-1 px-2 font-semibold ${beatLeg ? 'text-cyan-300' : 'text-amber-300'}">${fmtDollar(r.maeActive, false)} <span class="text-[10px] font-normal text-slate-400">(${r.maeRoiActive.toFixed(1)}%)</span></td>
            <td class="py-1 px-2 ${maskedErr ? 'text-amber-300' : 'text-slate-300'}" title="${_escHtml(grossTitle)}">${_escHtml(grossStr)}</td>
            <td class="py-1 px-2 text-amber-200">${fmtDollar(r.maeConst, false)} <span class="text-[10px] font-normal text-slate-400">(${r.maeRoiConst.toFixed(1)}%)</span></td>
            <td class="py-1 px-2 text-slate-400">${fmtDollar(r.maeLegacy, false)}</td>
            <td class="py-1 px-2 text-teal-300">${fmtB(r.realBetaA)} / ${fmtB(r.realBetaB)}</td>
          </tr>`;
        }).join('');
      }
      return;
    }

    accChartData = stats;
    requestAnimationFrame(_resizeAccuracyCanvas);

    if (thead) {
      thead.innerHTML = `<tr class="text-slate-400 border-b border-slate-800">
        <th class="py-1 px-2">Time (ET)</th>
        <th class="py-1 px-2">&Delta;Spot</th>
        <th class="py-1 px-2">Actual P&amp;L</th>
        <th class="py-1 px-2">Pred P&amp;L</th>
        <th class="py-1 px-2">Error</th>
        <th class="py-1 px-2">Gross Leg</th>
        <th class="py-1 px-2">Const-IV</th>
        <th class="py-1 px-2">A IV (Act/Pred)</th>
        <th class="py-1 px-2">B IV (Act/Pred)</th>
      </tr>`;
    }
    if (tbody) {
      const evalPts = [...stats.points].filter((p) => !p.isAnchor).reverse();
      tbody.innerHTML = evalPts.map((p) => {
        const isSel = p.origIdx === sc.activeHistorySnapIdx;
        const rowCls = isSel
          ? 'bg-amber-500/15 ring-1 ring-inset ring-amber-400/60 cursor-pointer hover:bg-amber-500/20 transition-colors'
          : 'cursor-pointer hover:bg-slate-800/70 transition-colors';
        const actCol = p.actPnl >= 0 ? 'text-emerald-300' : 'text-rose-300';
        const errAbs = Math.abs(p.errActive);
        const errCol = errAbs <= 150 ? 'text-emerald-300' : (errAbs <= 350 ? 'text-amber-300' : 'text-rose-300');
        const grossStr = p.grossActive !== null ? fmtDollar(p.grossActive, false) : '--';
        const maskedErr = p.grossActive !== null && p.grossActive > errAbs * 2.5;
        const ivAStr = (p.actFrontIvVar !== null && p.predFrontIvVar !== null) ? `${p.actFrontIvVar.toFixed(1)}/${p.predFrontIvVar.toFixed(1)}` : '--';
        const ivBStr = (p.actBackIvVar !== null && p.predBackIvVar !== null) ? `${p.actBackIvVar.toFixed(1)}/${p.predBackIvVar.toFixed(1)}` : '--';
        return `<tr data-snap-idx="${p.origIdx}" class="${rowCls}" title="Click to inspect check-in in Replay">
          <td class="py-1 px-2 text-slate-300">${_escHtml(String(p.asOfEt || '--').slice(5, 16))}</td>
          <td class="py-1 px-2 text-slate-300">${p.spotMovePct >= 0 ? '+' : ''}${p.spotMovePct.toFixed(2)}%</td>
          <td class="py-1 px-2 font-semibold ${actCol}">${fmtDollar(p.actPnl)}</td>
          <td class="py-1 px-2 text-cyan-300">${fmtDollar(p.predActive)}</td>
          <td class="py-1 px-2 font-semibold ${errCol}">${fmtDollar(p.errActive)}</td>
          <td class="py-1 px-2 ${maskedErr ? 'text-amber-300' : 'text-slate-300'}">${_escHtml(grossStr)}</td>
          <td class="py-1 px-2 text-amber-200">${fmtDollar(p.predConst)}</td>
          <td class="py-1 px-2 text-sky-300">${_escHtml(ivAStr)}</td>
          <td class="py-1 px-2 text-amber-300">${_escHtml(ivBStr)}</td>
        </tr>`;
      }).join('');
    }
  }

  function _renderAttributionPanel() {
    _syncHistoryTabs();
    if (sc.histTab !== 'attribution') return;

    const tabBase = 'px-2 py-0.5 rounded text-[10px] cursor-pointer transition';
    const isStep = sc.attrMode === 'step';
    const isBetaVol = sc.attrVolMode === 'beta';

    const setPill = (id, active, tone) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.className = active
        ? `${tabBase} font-semibold ${tone}`
        : `${tabBase} font-medium text-slate-400 hover:text-white border border-transparent`;
    };
    setPill('sc-btn-attr-mode-cum', !isStep, 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/40');
    setPill('sc-btn-attr-mode-step', isStep, 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/40');
    setPill('sc-btn-attr-vol-total', !isBetaVol, 'bg-amber-500/20 text-amber-300 border border-amber-500/40');
    setPill('sc-btn-attr-vol-beta', isBetaVol, 'bg-amber-500/20 text-amber-300 border border-amber-500/40');

    const data = _evaluateTradeAttribution(sc.activeTrade);
    const badgeEl = document.getElementById('sc-attr-context-badge');
    const thead = document.getElementById('sc-attr-thead');
    const tbody = document.getElementById('sc-attr-tbody');

    const setKpiVal = (id, val) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.textContent = fmtDollar(val);
      el.className = `text-sm font-bold sc-mono-num mt-0.5 ${val >= 0 ? 'text-emerald-300' : 'text-rose-300'}`;
    };

    if (!data || !data.valid) {
      if (badgeEl) badgeEl.textContent = '--';
      _setText('sc-attr-kpi-spot', '--');
      _setText('sc-attr-kpi-spot-sub', 'Need >=2 check-ins');
      _setText('sc-attr-kpi-time', '--');
      _setText('sc-attr-kpi-time-sub', '--');
      _setText('sc-attr-kpi-vol-lbl', isBetaVol ? 'Beta Vol & Pure Crush' : 'ΔVol (Front / Back)');
      _setText('sc-attr-kpi-vol', '--');
      _setText('sc-attr-kpi-vol-sub', '--');
      _setText('sc-attr-kpi-pnl-lbl', isStep ? 'Step P&L & Resid' : 'Actual P&L & Resid');
      _setText('sc-attr-kpi-pnl', '--');
      _setText('sc-attr-kpi-pnl-sub', '--');
      if (thead) thead.innerHTML = '';
      if (tbody) tbody.innerHTML = '<tr><td class="py-3 text-center text-slate-500">Record at least 1 live IBKR mark after entry to attribute trade P&amp;L.</td></tr>';
      return;
    }

    const activeRow = (sc.activeHistorySnapIdx !== null ? data.rows.find((r) => r.origIdx === sc.activeHistorySnapIdx) : null)
      || data.rows[data.rows.length - 1];
    if (badgeEl) {
      const timeTag = (sc.activeHistorySnapIdx !== null && activeRow.origIdx === sc.activeHistorySnapIdx)
        ? ` · @ ${String(activeRow.asOfEt || '').slice(5, 16)}`
        : '';
      badgeEl.textContent = `Chained ${data.useVar ? 'Var-T' : 'Cal BS'} · ${data.useBeta ? `β ${data.beta30.toFixed(1)}v` : 'β Off'}${timeTag}`;
    }

    const spotUsd = isStep ? activeRow.dSpot : activeRow.cumSpot;
    const timeUsd = isStep ? activeRow.dTime : activeRow.cumTime;
    const frontIvUsd = isStep ? activeRow.dFrontIv : activeRow.cumFrontIv;
    const backIvUsd = isStep ? activeRow.dBackIv : activeRow.cumBackIv;
    const betaVolUsd = isStep ? activeRow.dBetaVol : activeRow.cumBetaVol;
    const crushUsd = isStep ? activeRow.dCrush : activeRow.cumCrush;
    const residUsd = isStep ? activeRow.residStep : activeRow.cumResid;
    const actPnlUsd = isStep ? activeRow.actStepPnl : activeRow.actCumPnl;
    const spotPct = isStep ? activeRow.spotMovePctStep : activeRow.spotMovePctCum;
    const fIvPts = isStep ? activeRow.dFrontIvPts : activeRow.cumFrontIvPts;
    const bIvPts = isStep ? activeRow.dBackIvPts : activeRow.cumBackIvPts;

    setKpiVal('sc-attr-kpi-spot', spotUsd);
    _setText('sc-attr-kpi-spot-sub', `${spotPct >= 0 ? '+' : ''}${spotPct.toFixed(2)}% SPX (${activeRow.spot.toFixed(1)})`);
    setKpiVal('sc-attr-kpi-time', timeUsd);
    _setText('sc-attr-kpi-time-sub', isStep ? 'Step Theta + Charm' : `${data.count} chained steps vs entry`);

    if (isBetaVol) {
      _setText('sc-attr-kpi-vol-lbl', 'Beta Vol & Pure Crush');
      setKpiVal('sc-attr-kpi-vol', betaVolUsd + crushUsd);
      _setText('sc-attr-kpi-vol-sub', `Beta ${fmtDollar(betaVolUsd)} · Crush ${fmtDollar(crushUsd)}`);
    } else {
      _setText('sc-attr-kpi-vol-lbl', 'ΔVol (Front / Back)');
      setKpiVal('sc-attr-kpi-vol', frontIvUsd + backIvUsd);
      _setText('sc-attr-kpi-vol-sub', `A ${fmtDollar(frontIvUsd)} (${fIvPts >= 0 ? '+' : ''}${fIvPts.toFixed(1)}v) · B ${fmtDollar(backIvUsd)} (${bIvPts >= 0 ? '+' : ''}${bIvPts.toFixed(1)}v)`);
    }

    _setText('sc-attr-kpi-pnl-lbl', isStep ? 'Step P&L & Resid' : 'Actual P&L & Resid');
    setKpiVal('sc-attr-kpi-pnl', actPnlUsd);
    const slipNote = (!isStep && Math.abs(data.anchorSlipUsd) >= 1) ? ` · Slip ${fmtDollar(data.anchorSlipUsd)}` : '';
    _setText('sc-attr-kpi-pnl-sub', `Resid ${fmtDollar(residUsd)}${slipNote}`);

    if (thead) {
      const volHeaders = isBetaVol
        ? '<th class="py-1 px-2">Beta Vol</th><th class="py-1 px-2">Pure Crush</th>'
        : '<th class="py-1 px-2">&Delta;Front IV</th><th class="py-1 px-2">&Delta;Back IV</th>';
      thead.innerHTML = `<tr class="text-slate-400 border-b border-slate-800">
        <th class="py-1 px-2">Time (ET)</th>
        <th class="py-1 px-2">&Delta;Spot</th>
        <th class="py-1 px-2">&Delta;Time</th>
        ${volHeaders}
        <th class="py-1 px-2">Resid</th>
        <th class="py-1 px-2">${isStep ? 'Step P&amp;L' : 'Actual P&amp;L'}</th>
      </tr>`;
    }

    if (tbody) {
      const pnlColCls = (v, mutedZero = false) => {
        if (mutedZero && Math.abs(v) < 0.5) return 'text-slate-500';
        return v >= 0 ? 'text-emerald-300' : 'text-rose-300';
      };
      const rowsDesc = [...data.rows].reverse();
      tbody.innerHTML = rowsDesc.map((r) => {
        const isSel = r.origIdx === sc.activeHistorySnapIdx;
        const rowCls = isSel
          ? 'bg-amber-500/15 ring-1 ring-inset ring-amber-400/60 cursor-pointer hover:bg-amber-500/20 transition-colors'
          : 'cursor-pointer hover:bg-slate-800/70 transition-colors';
        const vSpot = isStep ? r.dSpot : r.cumSpot;
        const vTime = isStep ? r.dTime : r.cumTime;
        const vFront = isStep ? r.dFrontIv : r.cumFrontIv;
        const vBack = isStep ? r.dBackIv : r.cumBackIv;
        const vBeta = isStep ? r.dBetaVol : r.cumBetaVol;
        const vCrush = isStep ? r.dCrush : r.cumCrush;
        const vRes = isStep ? r.residStep : r.cumResid;
        const vAct = isStep ? r.actStepPnl : r.actCumPnl;
        const fPts = isStep ? r.dFrontIvPts : r.cumFrontIvPts;
        const bPts = isStep ? r.dBackIvPts : r.cumBackIvPts;
        const sPct = isStep ? r.spotMovePctStep : r.spotMovePctCum;

        const volCols = isBetaVol
          ? `<td class="py-1 px-2 text-cyan-300">${fmtDollar(vBeta)}</td>
             <td class="py-1 px-2 ${pnlColCls(vCrush, true)}">${fmtDollar(vCrush)}</td>`
          : `<td class="py-1 px-2 ${pnlColCls(vFront, true)}" title="Front Var-T ${fPts >= 0 ? '+' : ''}${fPts.toFixed(2)}v">${fmtDollar(vFront)}</td>
             <td class="py-1 px-2 ${pnlColCls(vBack, true)}" title="Back Var-T ${bPts >= 0 ? '+' : ''}${bPts.toFixed(2)}v">${fmtDollar(vBack)}</td>`;

        return `<tr data-snap-idx="${r.origIdx}" class="${rowCls}" title="Click to inspect check-in in Replay (SPX ${sPct >= 0 ? '+' : ''}${sPct.toFixed(2)}%)">
          <td class="py-1 px-2 text-slate-300">${_escHtml(String(r.asOfEt || '--').slice(5, 16))}</td>
          <td class="py-1 px-2 ${pnlColCls(vSpot, true)}" title="SPX ${sPct >= 0 ? '+' : ''}${sPct.toFixed(2)}%">${fmtDollar(vSpot)}</td>
          <td class="py-1 px-2 ${pnlColCls(vTime, true)}">${fmtDollar(vTime)}</td>
          ${volCols}
          <td class="py-1 px-2 text-slate-400">${fmtDollar(vRes)}</td>
          <td class="py-1 px-2 font-semibold ${pnlColCls(vAct)}">${fmtDollar(vAct)}</td>
        </tr>`;
      }).join('');
    }
  }

  function _refreshTrackerBanner() {
    const trade = sc.activeTrade;
    const banner = document.getElementById('sc-tracker-banner');
    if (!banner) return;
    if (!trade) {
      banner.classList.add('hidden');
      return;
    }
    banner.classList.remove('hidden');

    const snapsChron = Array.isArray(trade.snapshots) ? trade.snapshots : [];
    const isReplay = (
      sc.activeHistorySnapIdx !== null
      && sc.activeHistorySnapIdx >= 0
      && sc.activeHistorySnapIdx < snapsChron.length
    );
    const replaySnap = isReplay ? snapsChron[sc.activeHistorySnapIdx] : null;
    const estTrade = isReplay
      ? { ...trade, status: (replaySnap.source === 'close' ? 'closed' : 'open'), snapshots: snapsChron.slice(0, sc.activeHistorySnapIdx + 1) }
      : trade;
    const useVar = _isVarClock();
    const est = _estimateTradeLiveState(estTrade, {
      useVarTime: useVar,
      asOfUtc: isReplay && replaySnap ? replaySnap.ts_utc : null,
    });
    if (!est) return;
    sc.liveMarkState = est;

    const stBadge = document.getElementById('sc-trk-status-badge');
    if (stBadge) {
      if (isReplay) {
        stBadge.textContent = 'REPLAY';
        stBadge.className = 'px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-amber-500/20 text-amber-300 border border-amber-500/40';
      } else if (est.isClosed) {
        stBadge.textContent = 'CLOSED';
        stBadge.className = 'px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-slate-700 text-slate-300 border border-slate-600';
      } else if (est.frontRem <= 0) {
        stBadge.textContent = 'FRONT EXPIRED';
        stBadge.className = 'px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-amber-500/20 text-amber-300 border border-amber-500/40';
      } else {
        stBadge.textContent = 'OPEN';
        stBadge.className = 'px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-emerald-500/20 text-emerald-300 border border-emerald-500/40';
      }
    }

    _setText('sc-trk-name', trade.name || 'Saved Spread');
    const dispSpot = (isReplay && typeof replaySnap.spot === 'number' && replaySnap.spot > 0) ? Number(replaySnap.spot) : Number(sc.spot || 0);
    const entrySpotNum = Number(trade.entry_spot || 0);
    const spotDiffPct = entrySpotNum > 0 ? ((dispSpot - entrySpotNum) / entrySpotNum) * 100 : est.spotMovePct;
    _setText('sc-trk-meta', `Entered ${trade.created_at_et || '--'} @ SPX ${entrySpotNum.toFixed(2)} (Spot ${spotDiffPct >= 0 ? '+' : ''}${spotDiffPct.toFixed(2)}%)${trade.notes ? ' · ' + trade.notes : ''}`);

    const qtyNum = Math.max(1, Number(trade.qty || 1));
    const valPts = (isReplay && typeof replaySnap.spread_val_pts === 'number') ? Number(replaySnap.spread_val_pts) : est.liveSpreadValPts;
    const valUsd = valPts * MULTIPLIER * qtyNum;
    const pnlUsd = (isReplay && typeof replaySnap.pnl_usd === 'number') ? Number(replaySnap.pnl_usd) : est.pnlUsd;
    const pnlPts = (isReplay && typeof replaySnap.pnl_pts === 'number') ? Number(replaySnap.pnl_pts) : est.pnlPts;
    const roiPct = (isReplay && typeof replaySnap.roi_pct === 'number') ? Number(replaySnap.roi_pct) : est.roiPct;
    const fRem = (isReplay && typeof replaySnap.front_dte_rem === 'number') ? Number(replaySnap.front_dte_rem) : est.frontRem;
    const bRem = (isReplay && typeof replaySnap.back_dte_rem === 'number') ? Number(replaySnap.back_dte_rem) : est.backRem;
    const srcText = isReplay
      ? `REPLAY · ${String(replaySnap.source || 'MARK').toUpperCase()} @ ${replaySnap.as_of_et || '--'}`
      : est.srcLabel;

    _setText('sc-trk-entry-debit', fmtCostDollar(est.entryDebitUsd));
    _setText('sc-trk-entry-sub', `${est.entryDebitPts.toFixed(2)} pts × ${qtyNum}`);
    _setText('sc-trk-live-val', fmtCostDollar(valUsd));
    _setText('sc-trk-live-src', `${valPts.toFixed(2)} pts · ${srcText}`);

    _setText('sc-trk-pnl-lbl', isReplay ? 'Replay Check-In P&L' : (est.isClosed ? 'Realized P&L' : 'Unrealized P&L'));
    const pnlEl = document.getElementById('sc-trk-pnl');
    if (pnlEl) {
      pnlEl.textContent = fmtDollar(pnlUsd);
      pnlEl.className = `text-sm font-bold sc-mono-num mt-0.5 ${pnlUsd >= 0 ? 'text-emerald-400' : 'text-rose-400'}`;
    }
    _setText('sc-trk-roi', `${pnlPts >= 0 ? '+' : ''}${pnlPts.toFixed(2)} pts · ${roiPct >= 0 ? '+' : ''}${roiPct.toFixed(1)}% ROI`);
    if (useVar && est.frontRemVar != null && est.backRemVar != null) {
      const fv = est.frontRemVar;
      const bv = est.backRemVar;
      _setText('sc-trk-dte', `${fv <= 0 ? '0vd (Exp)' : fv.toFixed(2) + 'vd'} / ${bv.toFixed(2)}vd`);
      _setText('sc-trk-elapsed', `${est.elapsedLabel} · Cal ${fRem.toFixed(1)}d/${bRem.toFixed(1)}d`);
    } else {
      _setText('sc-trk-dte', `${fRem <= 0 ? '0D (Exp)' : fRem.toFixed(2) + 'D'} / ${bRem.toFixed(2)}D`);
      _setText('sc-trk-elapsed', est.elapsedLabel);
    }

    const attrBadge = document.getElementById('sc-trk-attr-clock-badge');
    if (attrBadge) {
      attrBadge.textContent = useVar ? 'VAR-T' : 'CAL BS';
      attrBadge.className = useVar
        ? 'ml-1 px-1 py-0.2 rounded text-[8px] font-mono font-bold bg-teal-950/80 text-teal-300 border border-teal-700/60'
        : 'ml-1 px-1 py-0.2 rounded text-[8px] font-mono font-bold bg-slate-800 text-sky-300 border border-slate-700';
    }

    const chainedAttr = (_tb() && typeof _tb().computeTradeChainedAttribution === 'function')
      ? _tb().computeTradeChainedAttribution(estTrade, dispSpot, est, {
          useVarTime: useVar,
          asOfUtc: isReplay && replaySnap ? replaySnap.ts_utc : null,
        })
      : null;
    const attrSpot = (chainedAttr && chainedAttr.isChained) ? chainedAttr.spotUsd : est.attributionUsd.spot;
    const attrTime = (chainedAttr && chainedAttr.isChained) ? chainedAttr.timeUsd : est.attributionUsd.theta;
    const attrVol = (chainedAttr && chainedAttr.isChained) ? chainedAttr.volUsd : est.attributionUsd.vega;
    const attrResid = (chainedAttr && chainedAttr.isChained)
      ? (pnlUsd - (attrSpot + attrTime + attrVol))
      : est.attributionUsd.basis;

    const setAttr = (id, v) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.textContent = fmtDollar(v);
      if (Math.abs(v) < 0.5) el.className = 'text-slate-400';
      else el.className = v >= 0 ? 'text-emerald-300' : 'text-rose-300';
    };
    setAttr('sc-trk-attr-spot', attrSpot);
    setAttr('sc-trk-attr-theta', attrTime);
    setAttr('sc-trk-attr-vega', attrVol);
    setAttr('sc-trk-attr-basis', attrResid);

    const btnClose = document.getElementById('sc-btn-trk-close');
    if (btnClose) btnClose.textContent = (trade.status === 'closed') ? 'Reopen Trade' : 'Close Trade';
    const btnMark = document.getElementById('sc-btn-trk-mark');
    if (btnMark) btnMark.classList.toggle('hidden', trade.status === 'closed');

    const replayBadge = document.getElementById('sc-trk-replay-badge');
    if (replayBadge) {
      if (isReplay) {
        replayBadge.textContent = `REPLAY ${sc.activeHistorySnapIdx + 1}/${snapsChron.length} · ${replaySnap.as_of_et || '--'}`;
        replayBadge.className = 'text-[10px] sc-mono-num px-1.5 py-0.5 rounded bg-amber-950/90 text-amber-300 border border-amber-500/60 font-semibold';
      } else {
        replayBadge.textContent = snapsChron.length ? `Live (${snapsChron.length} check-ins · click row to replay)` : 'No check-ins yet';
        replayBadge.className = 'text-[10px] sc-mono-num px-1.5 py-0.5 rounded bg-slate-800/80 text-slate-400 border border-slate-700/70';
      }
    }
    const btnHistLive = document.getElementById('sc-btn-trk-hist-live');
    if (btnHistLive) btnHistLive.classList.toggle('hidden', !isReplay);
    const btnHistPrev = document.getElementById('sc-btn-trk-hist-prev');
    if (btnHistPrev) btnHistPrev.disabled = snapsChron.length === 0 || (isReplay && sc.activeHistorySnapIdx <= 0);
    const btnHistNext = document.getElementById('sc-btn-trk-hist-next');
    if (btnHistNext) btnHistNext.disabled = snapsChron.length === 0 || (isReplay && sc.activeHistorySnapIdx >= snapsChron.length - 1);

    const sparkEl = document.getElementById('sc-trk-sparkline');
    if (sparkEl) sparkEl.innerHTML = _buildSparklineSvg(trade.snapshots);

    const tbody = document.getElementById('sc-trk-history-tbody');
    if (tbody) {
      const snaps = [...snapsChron].reverse();
      tbody.innerHTML = snaps.map((s, revIdx) => {
        const origIdx = snapsChron.length - 1 - revIdx;
        const isSelRow = isReplay && origIdx === sc.activeHistorySnapIdx;
        const legsArr = Array.isArray(s.legs) ? s.legs : [];
        const fIv = (legsArr.find((l) => l.id === 'shortA' || l.id === 'callShort') || legsArr[0])?.iv;
        const bIv = (legsArr.find((l) => l.id === 'longB' || l.id === 'callLong') || legsArr[legsArr.length - 1])?.iv;
        const ivStr = (fIv != null && bIv != null) ? `${Number(fIv).toFixed(1)}% / ${Number(bIv).toFixed(1)}%` : '--';
        const pVal = Number(s.pnl_usd || 0);
        const pCol = pVal >= 0 ? 'text-emerald-300' : 'text-rose-300';
        const baseSrc = s.source === 'entry' ? 'ENTRY' : String(s.source || 'MARK').toUpperCase();
        const srcTag = s.auto ? `${baseSrc} · AUTO` : baseSrc;
        const rowCls = isSelRow
          ? 'bg-amber-500/15 ring-1 ring-inset ring-amber-400/60 cursor-pointer hover:bg-amber-500/20 transition-colors'
          : 'cursor-pointer hover:bg-slate-800/70 transition-colors';
        return `<tr data-snap-idx="${origIdx}" class="${rowCls}" title="Click to load this check-in into the calculator (click again to return live)">
          <td class="py-1 px-2 ${isSelRow ? 'text-amber-200 font-semibold' : 'text-slate-300'}">${isSelRow ? '<span class="text-amber-300 mr-1">&#9654;</span>' : ''}${_escHtml(s.as_of_et || '--')}</td>
          <td class="py-1 px-2 text-cyan-300">${_escHtml(srcTag)}</td>
          <td class="py-1 px-2 text-slate-200">${Number(s.spot || 0).toFixed(2)}</td>
          <td class="py-1 px-2 text-slate-400">${Number(s.front_dte_rem || 0).toFixed(2)}D / ${Number(s.back_dte_rem || 0).toFixed(2)}D</td>
          <td class="py-1 px-2 text-white">${Number(s.spread_val_pts || 0).toFixed(2)}</td>
          <td class="py-1 px-2 font-semibold ${pCol}">${fmtDollar(pVal)}</td>
          <td class="py-1 px-2 ${pCol}">${Number(s.roi_pct || 0) >= 0 ? '+' : ''}${Number(s.roi_pct || 0).toFixed(1)}%</td>
          <td class="py-1 px-2 text-slate-300">${_escHtml(ivStr)}</td>
          <td class="py-1 px-1.5 text-right"><button type="button" data-del-snap-idx="${origIdx}" data-del-snap-ts="${_escHtml(s.ts_utc || '')}" class="px-1.5 py-0.5 rounded text-[10px] leading-none text-slate-500 hover:text-rose-300 hover:bg-rose-950/60 border border-transparent hover:border-rose-700/50 cursor-pointer transition disabled:opacity-40" title="Delete this check-in row">&times;</button></td>
        </tr>`;
      }).join('');
    }
    const histBoxEl = document.getElementById('sc-trk-history-box');
    if (histBoxEl && !histBoxEl.classList.contains('hidden')) {
      if (sc.histTab === 'accuracy') _renderAccuracyPanel();
      else if (sc.histTab === 'attribution') _renderAttributionPanel();
    }
  }

  function exitTrackingMode(skipRecalc = false) {
    if (sc.activeHistorySnapIdx !== null && typeof sc.liveSpotBeforeReplay === 'number' && isFinite(sc.liveSpotBeforeReplay) && sc.liveSpotBeforeReplay > 0) {
      sc.spot = sc.liveSpotBeforeReplay;
    }
    sc.activeTradeId = null;
    sc.activeTrade = null;
    sc.lockedEntryDebitPts = null;
    sc.liveMarkState = null;
    sc.activeHistorySnapIdx = null;
    sc.liveSpotBeforeReplay = null;
    accHoverIdx = null;
    document.getElementById('sc-tracker-banner')?.classList.add('hidden');
    document.getElementById('sc-trk-edit-box')?.classList.add('hidden');
    document.getElementById('sc-trk-close-box')?.classList.add('hidden');
    if (!skipRecalc) recalculateAll();
  }

  function _scrollActiveHistoryRowIntoView(idx) {
    let activeRow = null;
    if (sc.histTab === 'accuracy' && sc.accScope === 'all') {
      const tid = String(sc.activeTradeId || '');
      if (tid) {
        if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
          activeRow = document.querySelector(`#sc-acc-tbody tr[data-acc-trade-id="${CSS.escape(tid)}"]`);
        } else {
          const rows = document.querySelectorAll('#sc-acc-tbody tr[data-acc-trade-id]');
          for (let i = 0; i < rows.length; i++) {
            if (rows[i].getAttribute('data-acc-trade-id') === tid) {
              activeRow = rows[i];
              break;
            }
          }
        }
      }
    } else if (idx !== null && idx !== undefined) {
      const tbodyId = sc.histTab === 'accuracy'
        ? 'sc-acc-tbody'
        : (sc.histTab === 'attribution' ? 'sc-attr-tbody' : 'sc-trk-history-tbody');
      activeRow = document.querySelector(`#${tbodyId} tr[data-snap-idx="${idx}"]`);
    }
    if (!activeRow) return;
    const scrollBox = activeRow.closest('.overflow-y-auto');
    if (scrollBox) {
      if (!activeRow.previousElementSibling) {
        scrollBox.scrollTop = 0;
        return;
      }
      const boxRect = scrollBox.getBoundingClientRect();
      const rowRect = activeRow.getBoundingClientRect();
      if (rowRect.top < boxRect.top) {
        scrollBox.scrollTop -= (boxRect.top - rowRect.top);
      } else if (rowRect.bottom > boxRect.bottom) {
        scrollBox.scrollTop += (rowRect.bottom - boxRect.bottom);
      }
    } else if (typeof activeRow.scrollIntoView === 'function') {
      activeRow.scrollIntoView({ block: 'nearest' });
    }
  }

  function loadHistorySnapshotIntoCalc(snapIdx) {
    const trade = sc.activeTrade;
    if (!trade) return;
    const snaps = Array.isArray(trade.snapshots) ? trade.snapshots : [];
    const idx = Number(snapIdx);
    if (!Number.isInteger(idx) || idx < 0 || idx >= snaps.length) return;
    const snap = snaps[idx];
    if (!snap) return;

    if (sc.activeHistorySnapIdx === null) {
      sc.liveSpotBeforeReplay = sc.spot;
    }
    sc.activeHistorySnapIdx = idx;

    if (typeof snap.spot === 'number' && isFinite(snap.spot) && snap.spot > 0) {
      sc.spot = +Number(snap.spot).toFixed(2);
    }
    if (typeof snap.front_dte_rem === 'number' && isFinite(snap.front_dte_rem)) {
      sc.shortDTE = +Math.max(0, Number(snap.front_dte_rem)).toFixed(2);
    }
    if (typeof snap.back_dte_rem === 'number' && isFinite(snap.back_dte_rem)) {
      sc.longDTE = +Math.max(0.05, Number(snap.back_dte_rem)).toFixed(2);
    }

    const snapLegById = {};
    const snapLegs = Array.isArray(snap.legs) ? snap.legs : [];
    snapLegs.forEach((sl) => {
      if (sl && sl.id) snapLegById[sl.id] = sl;
    });
    const tradeLegs = Array.isArray(trade.legs) ? trade.legs : [];

    if (sc.mode === 'double') {
      const applyDbl = (legId, ivKey, ovrKey) => {
        const tl = tradeLegs.find((l) => l.id === legId);
        const sl = snapLegById[legId];
        if (sl && typeof sl.iv === 'number' && isFinite(sl.iv)) {
          sc[ivKey] = +Number(sl.iv).toFixed(2);
        } else if (tl) {
          sc[ivKey] = +Number(tl.entry_iv || sc[ivKey]).toFixed(2);
        }
        sc[ovrKey] = (sl && typeof sl.mid === 'number' && isFinite(sl.mid)) ? +Number(sl.mid).toFixed(2) : null;
      };
      applyDbl('putShort', 'dblPutShortIV', 'dblPutShortOverride');
      applyDbl('putLong', 'dblPutLongIV', 'dblPutLongOverride');
      applyDbl('callShort', 'dblCallShortIV', 'dblCallShortOverride');
      applyDbl('callLong', 'dblCallLongIV', 'dblCallLongOverride');
    } else if (sc.mode === 'custom') {
      sc.customLegs.forEach((leg, i) => {
        const tl = tradeLegs.find((l) => l.id === leg.id) || tradeLegs[i];
        const sl = snapLegById[leg.id] || snapLegs[i];
        if (sl && typeof sl.iv === 'number' && isFinite(sl.iv)) {
          leg.iv = +Number(sl.iv).toFixed(2);
        } else if (tl) {
          leg.iv = +Number(tl.entry_iv || leg.iv).toFixed(2);
        }
        leg.override = (sl && typeof sl.mid === 'number' && isFinite(sl.mid)) ? +Number(sl.mid).toFixed(2) : null;
      });
      renderCustomLegsUI();
    } else {
      const tShort = tradeLegs.find((l) => l.id === 'shortA') || tradeLegs[0];
      const tLong = tradeLegs.find((l) => l.id === 'longB') || tradeLegs[tradeLegs.length - 1];
      const sA = snapLegById.shortA || snapLegs[0];
      const lB = snapLegById.longB || snapLegs[snapLegs.length - 1];
      if (sA && typeof sA.iv === 'number' && isFinite(sA.iv)) {
        sc.shortIV = +Number(sA.iv).toFixed(2);
      } else if (tShort) {
        sc.shortIV = +Number(tShort.entry_iv || sc.shortIV).toFixed(2);
      }
      sc.shortOverride = (sA && typeof sA.mid === 'number' && isFinite(sA.mid)) ? +Number(sA.mid).toFixed(2) : null;

      if (lB && typeof lB.iv === 'number' && isFinite(lB.iv)) {
        sc.longIV = +Number(lB.iv).toFixed(2);
      } else if (tLong) {
        sc.longIV = +Number(tLong.entry_iv || sc.longIV).toFixed(2);
      }
      sc.longOverride = (lB && typeof lB.mid === 'number' && isFinite(lB.mid)) ? +Number(lB.mid).toFixed(2) : null;
    }

    sc.spotMovePct = 0.0;
    sc.evalTimePct = 0;
    sc.evalTimestampEtMs = null;
    sc.frontIvShift = 0.0;
    sc.ivShift = 0.0;

    ensureStrikesVisibleRange();
    syncInputsFromState();
    recalculateAll();

    _scrollActiveHistoryRowIntoView(idx);
  }

  function exitHistoryReplay() {
    if (!sc.activeTrade) return;
    if (typeof sc.liveSpotBeforeReplay === 'number' && isFinite(sc.liveSpotBeforeReplay) && sc.liveSpotBeforeReplay > 0) {
      sc.spot = sc.liveSpotBeforeReplay;
    }
    loadTradeIntoTracker(sc.activeTrade);
  }

  async function deleteHistorySnapshot(snapIdx, tsUtc, btnEl) {
    if (!sc.activeTradeId || !_tb() || typeof _tb().deleteSnapshot !== 'function') return;
    const statusEl = document.getElementById('sc-trk-action-status');
    if (btnEl) btnEl.disabled = true;
    try {
      const prevReplayIdx = sc.activeHistorySnapIdx;
      const wasReplayedRow = prevReplayIdx !== null && prevReplayIdx === snapIdx;
      const data = await _tb().deleteSnapshot(sc.activeTradeId, snapIdx, tsUtc);
      const updatedTrade = data.trade || _tb().getTradeById(sc.activeTradeId);
      const deletedIdx = typeof data.deleted_idx === 'number' ? data.deleted_idx : snapIdx;

      if (wasReplayedRow) {
        if (typeof sc.liveSpotBeforeReplay === 'number' && isFinite(sc.liveSpotBeforeReplay) && sc.liveSpotBeforeReplay > 0) {
          sc.spot = sc.liveSpotBeforeReplay;
        }
        sc.activeHistorySnapIdx = null;
        sc.liveSpotBeforeReplay = null;
        if (updatedTrade) {
          loadTradeIntoTracker(updatedTrade);
        } else {
          recalculateAll();
        }
      } else {
        if (prevReplayIdx !== null && prevReplayIdx > deletedIdx) {
          sc.activeHistorySnapIdx = prevReplayIdx - 1;
        }
        if (updatedTrade) {
          sc.activeTrade = updatedTrade;
        }
        recalculateAll();
      }
      if (statusEl) {
        statusEl.textContent = 'Check-in deleted';
        statusEl.className = 'text-[10px] sc-mono-num text-slate-400';
        statusEl.classList.remove('hidden');
      }
    } catch (err) {
      if (btnEl) btnEl.disabled = false;
      if (statusEl) {
        statusEl.textContent = err.message || 'Delete failed';
        statusEl.className = 'text-[10px] sc-mono-num text-rose-300';
        statusEl.classList.remove('hidden');
      }
    }
  }

  function stepHistorySnapshot(delta) {
    const snaps = Array.isArray(sc.activeTrade?.snapshots) ? sc.activeTrade.snapshots : [];
    if (!snaps.length) return;
    let target;
    if (sc.activeHistorySnapIdx === null) {
      target = delta < 0 ? snaps.length - 1 : 0;
    } else {
      target = Math.max(0, Math.min(snaps.length - 1, sc.activeHistorySnapIdx + delta));
    }
    loadHistorySnapshotIntoCalc(target);
  }

  function stepActiveTrade(delta) {
    if (!sc.isOpen || sc.returnToPopover !== 'trade_book' || !sc.activeTradeId || !_tb()) return;
    let list = (typeof _tb().getVisibleTrades === 'function' ? _tb().getVisibleTrades() : _tb().getTrades()) || [];
    if (!list.some((t) => t && t.id === sc.activeTradeId)) {
      list = _tb().getTrades() || [];
    }
    if (list.length < 2) return;
    const curIdx = list.findIndex((t) => t && t.id === sc.activeTradeId);
    const nextIdx = curIdx < 0 ? 0 : (curIdx + delta + list.length) % list.length;
    const nextTrade = list[nextIdx];
    if (!nextTrade || nextTrade.id === sc.activeTradeId) return;
    if (sc.activeHistorySnapIdx !== null && typeof sc.liveSpotBeforeReplay === 'number' && isFinite(sc.liveSpotBeforeReplay) && sc.liveSpotBeforeReplay > 0) {
      sc.spot = sc.liveSpotBeforeReplay;
    }
    loadTradeIntoTracker(nextTrade);
    _scrollActiveHistoryRowIntoView(null);
  }

  function loadTradeIntoTracker(tradeOrId) {
    const trade = (typeof tradeOrId === 'string') ? _tb()?.getTradeById(tradeOrId) : tradeOrId;
    if (!trade) return;
    sc.activeTradeId = trade.id;
    sc.activeTrade = trade;
    sc.lockedEntryDebitPts = Number(trade.entry_debit_pts || 0);
    sc.activeHistorySnapIdx = null;
    sc.liveSpotBeforeReplay = null;
    accHoverIdx = null;
    sc.accFitStatus = '';
    sc.activePreset = '';

    const legs = trade.legs || [];
    const frontLeg = legs.find((l) => l.bucket === 'front') || legs[0];
    const backLeg = legs.find((l) => l.bucket === 'back') || legs[legs.length - 1];

    const ensureSavedExp = (leg) => {
      if (!leg) return '';
      const cleanExp = String(leg.exp || leg.iso_date || '').replace(/-/g, '').slice(0, 8);
      const tc = String(leg.trading_class || 'SPXW').toUpperCase();
      const key = `${cleanExp}_${tc}`;
      if (!sc.expirations.some((e) => e.key === key)) {
        const rem = _computeRemainingDte(leg.iso_date, leg.settlement);
        sc.savedExpByKey[key] = {
          key,
          exp: cleanExp,
          iso_date: leg.iso_date || cleanExp,
          dte_days: Math.max(0, Math.round(rem)),
          dteFrac: rem,
          trading_class: tc,
          settlement: leg.settlement || (tc === 'SPX' ? 'AM' : 'PM'),
          atm_iv: Number(leg.entry_iv || 18),
          atm_iv_var: Number(leg.entry_iv || 18),
          base_iv_var: Number(leg.entry_iv || 18),
          fiv_var: null,
          atm_strike: Number(leg.strike || sc.spot),
          mid: null,
          catalyst: '',
          isSavedFallback: true,
        };
      }
      return key;
    };

    sc.frontKey = ensureSavedExp(frontLeg);
    sc.backKey = ensureSavedExp(backLeg);
    _populateExpiryDropdowns();

    const est = _estimateTradeLiveState(trade);
    const markById = {};
    ((est && est.legMarks) || []).forEach((m) => { markById[m.id] = m; });

    sc.mode = trade.mode === 'double' ? 'double' : 'single';
    sc.type = trade.type === 'put' ? 'put' : 'call';
    sc.qty = Math.max(1, Number(trade.qty || 1));

    const fRem = _computeRemainingDte(frontLeg?.iso_date, frontLeg?.settlement);
    const bRem = _computeRemainingDte(backLeg?.iso_date, backLeg?.settlement);
    sc.shortDTE = +Math.max(0, fRem).toFixed(2);
    sc.longDTE = +Math.max(0.1, bRem).toFixed(2);

    const lastSnap = (trade.snapshots && trade.snapshots.length) ? trade.snapshots[trade.snapshots.length - 1] : null;
    const hasFreshIbkr = !!(
      lastSnap && (
        (lastSnap.source && lastSnap.source !== 'entry') ||
        (Array.isArray(lastSnap.legs) && lastSnap.legs.some((sl) => sl && (sl.source === 'ibkr' || sl.source === 'ibkr_model') && typeof sl.mid === 'number'))
      )
    );
    const isCustomTrade = trade.mode === 'custom' || (sc.mode !== 'double' && (legs.length !== 2 || legs.some((l) => (l.ratio || 1) > 1)));

    if (sc.mode === 'double') {
      const ps = legs.find((l) => l.id === 'putShort');
      const pl = legs.find((l) => l.id === 'putLong');
      const cs = legs.find((l) => l.id === 'callShort');
      const cl = legs.find((l) => l.id === 'callLong');
      if (ps) {
        sc.dblPutStrike = Number(ps.strike);
        sc.dblPutShortIV = +(markById.putShort?.curIv || ps.entry_iv).toFixed(2);
        sc.dblPutShortOverride = hasFreshIbkr ? +(markById.putShort?.markPx || 0).toFixed(2) : null;
      }
      if (pl) {
        sc.dblPutLongIV = +(markById.putLong?.curIv || pl.entry_iv).toFixed(2);
        sc.dblPutLongOverride = hasFreshIbkr ? +(markById.putLong?.markPx || 0).toFixed(2) : null;
      }
      if (cs) {
        sc.dblCallStrike = Number(cs.strike);
        sc.dblCallShortIV = +(markById.callShort?.curIv || cs.entry_iv).toFixed(2);
        sc.dblCallShortOverride = hasFreshIbkr ? +(markById.callShort?.markPx || 0).toFixed(2) : null;
      }
      if (cl) {
        sc.dblCallLongIV = +(markById.callLong?.curIv || cl.entry_iv).toFixed(2);
        sc.dblCallLongOverride = hasFreshIbkr ? +(markById.callLong?.markPx || 0).toFixed(2) : null;
      }
    } else if (isCustomTrade) {
      sc.mode = 'custom';
      sc.customLegs = legs.map((l, idx) => ({
        id: l.id || `c${idx + 1}`,
        side: Number(l.side) < 0 ? -1 : 1,
        ratio: Math.max(1, Number(l.ratio || 1)),
        bucket: l.bucket === 'back' ? 'back' : 'front',
        type: l.right === 'P' ? 'put' : 'call',
        strike: Number(l.strike),
        iv: +(markById[l.id]?.curIv || l.entry_iv).toFixed(2),
        override: hasFreshIbkr ? +(markById[l.id]?.markPx || 0).toFixed(2) : null,
      }));
      renderCustomLegsUI();
    } else {
      const sA = legs.find((l) => l.id === 'shortA') || frontLeg;
      const lB = legs.find((l) => l.id === 'longB') || backLeg;
      if (sA) {
        sc.type = sA.right === 'P' ? 'put' : 'call';
        sc.shortStrike = Number(sA.strike);
        sc.shortIV = +(markById[sA.id]?.curIv || sA.entry_iv).toFixed(2);
        sc.shortOverride = hasFreshIbkr ? +(markById[sA.id]?.markPx || 0).toFixed(2) : null;
      }
      if (lB) {
        sc.longStrike = Number(lB.strike);
        sc.longIV = +(markById[lB.id]?.curIv || lB.entry_iv).toFixed(2);
        sc.longOverride = hasFreshIbkr ? +(markById[lB.id]?.markPx || 0).toFixed(2) : null;
      }
    }

    const fExp = _getExpByKey(sc.frontKey);
    const bExp = _getExpByKey(sc.backKey);
    sc.defaultFrontCrush = _estimateDefaultFrontCrush(fExp, bExp);
    sc.spotMovePct = 0.0;
    sc.evalTimePct = sc.shortDTE <= 0 ? 0 : 55;
    sc.evalTimestampEtMs = null;
    sc.frontIvShift = 0.0;
    sc.ivShift = 0.0;

    document.getElementById('sc-trk-edit-box')?.classList.add('hidden');
    document.getElementById('sc-trk-close-box')?.classList.add('hidden');
    document.getElementById('sc-save-drawer')?.classList.add('hidden');
    document.getElementById('sc-tws-drawer')?.classList.add('hidden');
    document.getElementById('sc-trk-action-status')?.classList.add('hidden');
    sc.playbookMeta = null;
    sc.strikeInputMode = 'strike';
    _syncTargetDeltasFromCurrentStrikes();

    ensureStrikesVisibleRange();
    syncInputsFromState();
    recalculateAll();
  }

  function _buildCurrentSpreadTradePayload(name, notes) {
    const frontExp = _getExpByKey(sc.frontKey);
    const backExp = _getExpByKey(sc.backKey);
    const activeLegs = getActiveLegs();
    let entryDebitPts = 0;
    let netDelta = 0, netGamma = 0, netTheta = 0, netVega = 0, netVanna = 0;

    const legsPayload = activeLegs.map((leg) => {
      const ratio = Math.max(1, Number(leg.ratio || 1));
      const mult = leg.side * ratio;
      const expObj = leg.bucket === 'front' ? frontExp : backExp;
      const res = bsm(sc.spot, leg.strike, leg.dte / 365.0, RISK_FREE_RATE, _divYieldForExp(expObj), leg.iv / 100.0, leg.type);
      const hasMid = leg.override !== null && !isNaN(leg.override);
      const px = hasMid ? Number(leg.override) : +res.price.toFixed(2);
      entryDebitPts += mult * px;
      netDelta += mult * res.delta * sc.qty;
      netGamma += mult * res.gamma * sc.qty;
      netTheta += mult * res.theta * MULTIPLIER * sc.qty;
      netVega += mult * res.vega * MULTIPLIER * sc.qty;
      netVanna += mult * res.vanna * sc.qty;
      return {
        id: leg.id,
        side: leg.side,
        ratio,
        bucket: leg.bucket,
        right: leg.type === 'put' ? 'P' : 'C',
        exp: expObj ? expObj.exp : '',
        iso_date: expObj ? expObj.iso_date : '',
        trading_class: expObj ? expObj.trading_class : 'SPXW',
        settlement: expObj ? expObj.settlement : 'PM',
        strike: Number(leg.strike),
        entry_iv: Number(leg.iv),
        entry_dte: Number(leg.dte),
        entry_price: +px.toFixed(4),
        entry_price_source: hasMid ? 'mid' : 'theo',
      };
    });

    let strategyLbl = sc.mode === 'double'
      ? 'Double Calendar'
      : (sc.shortStrike === sc.longStrike ? 'Calendar' : 'Diagonal');
    if (sc.mode === 'custom') {
      strategyLbl = (sc.playbookMeta && sc.playbookMeta.strategyLabel)
        ? sc.playbookMeta.strategyLabel
        : (legsPayload.length === 1 ? 'Single Leg' : (legsPayload.some((l) => l.ratio > 1) ? 'Ratio / Fly' : 'Custom Spread'));
    }

    return {
      name,
      notes,
      strategy: strategyLbl,
      source: sc.launchSource || 'Term Structure',
      calculator_type: 'calendar_diagonal',
      underlying: 'SPX',
      mode: sc.mode,
      type: sc.type,
      qty: sc.qty,
      entry_spot: sc.spot,
      entry_debit_pts: +entryDebitPts.toFixed(4),
      entry_greeks: {
        delta: +netDelta.toFixed(4),
        gamma: +netGamma.toFixed(5),
        theta: +netTheta.toFixed(2),
        vega: +netVega.toFixed(2),
        vanna: +netVanna.toFixed(5),
      },
      legs: legsPayload,
    };
  }

  function openSaveDrawer() {
    const drawer = document.getElementById('sc-save-drawer');
    if (!drawer) return;
    const frontExp = _getExpByKey(sc.frontKey);
    const backExp = _getExpByKey(sc.backKey);
    const fTag = frontExp ? frontExp.iso_date.slice(5) : `${Math.round(sc.shortDTE)}D`;
    const bTag = backExp ? backExp.iso_date.slice(5) : `${Math.round(sc.longDTE)}D`;
    let defName;
    if (sc.mode === 'double') {
      defName = `${fTag}/${bTag} ${sc.dblPutStrike}P+${sc.dblCallStrike}C 2x Cal`;
    } else if (sc.mode === 'custom') {
      const legs = getActiveLegs();
      const singleFront = legs.every((l) => l.bucket === 'front');
      const expTag = singleFront ? fTag : `${fTag}/${bTag}`;
      const legTags = legs.map((l) => `${l.side < 0 ? '-' : '+'}${l.ratio > 1 ? l.ratio + 'x' : ''}${l.strike}${l.type === 'put' ? 'P' : 'C'}`);
      const lbl = (sc.playbookMeta && sc.playbookMeta.strategyLabel) ? ` ${sc.playbookMeta.strategyLabel}` : ' Spread';
      defName = `${expTag} ${legTags.join('/')}${lbl}`;
    } else {
      defName = `${fTag}/${bTag} ${sc.shortStrike}${sc.type === 'put' ? 'P' : 'C'}${sc.longStrike !== sc.shortStrike ? '/' + sc.longStrike : ''} ${sc.shortStrike === sc.longStrike ? 'Cal' : 'Diag'}`;
    }

    const draft = _buildCurrentSpreadTradePayload(defName, '');
    const needsLiveMids = Array.isArray(draft.legs) && draft.legs.some((l) => l.entry_price_source !== 'mid');
    document.getElementById('sc-tws-drawer')?.classList.add('hidden');
    _setVal('sc-save-name', defName);
    _setVal('sc-save-notes', '');
    _setText('sc-save-preview', `Entry Cost: ${fmtCostDollar(draft.entry_debit_pts * MULTIPLIER * sc.qty)} (${draft.entry_debit_pts.toFixed(2)} pts × ${sc.qty}) @ SPX ${sc.spot.toFixed(2)}${needsLiveMids ? ' · locks live IBKR mids on Save' : ''}`);
    document.getElementById('sc-save-error')?.classList.add('hidden');
    drawer.classList.remove('hidden');
    document.getElementById('sc-save-name')?.focus();
  }

  function roundOptionTick(val, isSingleLeg, sym) {
    if (!isFinite(val)) return sym === 'XSP' ? 0.01 : 0.05;
    if (sym === 'XSP') {
      if (isSingleLeg) {
        const a = Math.abs(val);
        const r = a < 3.0 ? Math.round(a * 100) / 100 : Math.round(a * 20) / 20;
        return +(Math.max(0.01, r).toFixed(2));
      }
      return +(Math.round(val * 100) / 100).toFixed(2);
    }
    if (isSingleLeg) {
      const a = Math.abs(val);
      const r = a < 3.0 ? Math.round(a * 20) / 20 : Math.round(a * 10) / 10;
      return +(Math.max(0.05, r).toFixed(2));
    }
    return +(Math.round(val * 20) / 20).toFixed(2);
  }

  function _resolveTwsLegExpiry(expObj, sym) {
    const rawExp = expObj ? String(expObj.exp || '') : '';
    const rawIso = expObj ? String(expObj.iso_date || '') : '';
    if (sym === 'XSP' && expObj && String(expObj.settlement || '').toUpperCase() === 'AM' && /^\d{4}-\d{2}-\d{2}$/.test(rawIso)) {
      const dt = new Date(`${rawIso}T12:00:00Z`);
      if (dt.getUTCDay() === 4) {
        dt.setUTCDate(dt.getUTCDate() + 1);
        const y = dt.getUTCFullYear();
        const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
        const d = String(dt.getUTCDate()).padStart(2, '0');
        return { exp: `${y}${m}${d}`, iso_date: `${y}-${m}-${d}` };
      }
    }
    return { exp: rawExp, iso_date: rawIso };
  }

  function buildTwsOrderDraft(symOverride) {
    const sym = String(symOverride || sc.twsUnderlying || 'SPX').toUpperCase() === 'XSP' ? 'XSP' : 'SPX';
    const frontExp = _getExpByKey(sc.frontKey);
    const backExp = _getExpByKey(sc.backKey);
    const activeLegs = getActiveLegs();
    let netDebitPts = 0;
    const twsLegs = activeLegs.map((leg, idx) => {
      const ratio = Math.max(1, Number(leg.ratio || 1));
      const expObj = leg.bucket === 'front' ? frontExp : backExp;
      const resolvedExp = _resolveTwsLegExpiry(expObj, sym);
      const res = bsm(sc.spot, leg.strike, leg.dte / 365.0, RISK_FREE_RATE, _divYieldForExp(expObj), leg.iv / 100.0, leg.type);
      const hasMid = leg.override !== null && !isNaN(leg.override);
      const px = hasMid ? Number(leg.override) : +res.price.toFixed(2);
      netDebitPts += leg.side * ratio * px;

      let outStrike = Number(leg.strike);
      let outTc = expObj ? expObj.trading_class : 'SPXW';
      if (sym === 'XSP') {
        const ovK = sc.twsXspStrikeOverrides && sc.twsXspStrikeOverrides[idx];
        outStrike = (typeof ovK === 'number' && isFinite(ovK) && ovK >= 10)
          ? Math.round(ovK)
          : Math.round(outStrike / 10);
        outTc = 'XSP';
      }
      return {
        id: leg.id,
        exp: resolvedExp.exp,
        iso_date: resolvedExp.iso_date,
        strike: outStrike,
        right: leg.type === 'put' ? 'P' : 'C',
        trading_class: outTc,
        side: leg.side < 0 ? -1 : 1,
        ratio,
      };
    });
    const isSingleLeg = twsLegs.length === 1;
    const scaledPts = sym === 'XSP' ? (netDebitPts / 10.0) : netDebitPts;
    const defaultLimitPrice = roundOptionTick(scaledPts, isSingleLeg, sym);

    const drawerVisible = !document.getElementById('sc-tws-drawer')?.classList.contains('hidden');
    const qtyInputVal = parseInt(document.getElementById('sc-tws-qty')?.value, 10);
    const effectiveQty = (drawerVisible && !isNaN(qtyInputVal) && qtyInputVal >= 1)
      ? Math.min(500, qtyInputVal)
      : Math.max(1, parseInt(sc.qty || 1, 10) || 1);

    const strategy = (sc.playbookMeta && sc.playbookMeta.strategyLabel)
      || (isSingleLeg ? 'SingleLeg' : (sc.mode === 'double' ? 'DblCal' : (sc.shortStrike === sc.longStrike ? 'Calendar' : 'Diagonal')));
    return {
      underlying: sym,
      legs: twsLegs,
      qty: effectiveQty,
      defaultLimitPrice,
      isSingleLeg,
      strategy,
    };
  }

  function updateTwsPriceHint() {
    const hintEl = document.getElementById('sc-tws-price-hint');
    if (!hintEl) return;
    const draft = buildTwsOrderDraft();
    const sym = draft.underlying;
    const tif = (document.getElementById('sc-tws-tif')?.value || 'DAY').toUpperCase();
    const raw = parseFloat(document.getElementById('sc-tws-limit-price')?.value);
    if (isNaN(raw)) {
      hintEl.textContent = `Enter ${sym} limit price · ${tif} · Transmit OFF`;
      return;
    }
    if (draft.isSingleLeg) {
      const leg = draft.legs[0];
      const act = leg.side < 0 ? 'SELL' : 'BUY';
      const px = roundOptionTick(Math.abs(raw), true, sym);
      hintEl.textContent = `${act} ${draft.qty * leg.ratio}x ${sym} ${leg.strike}${leg.right} @ $${px.toFixed(2)} LMT · ${tif} · Transmit OFF`;
    } else {
      const r = roundOptionTick(raw, false, sym);
      const act = r < 0 ? 'SELL' : 'BUY';
      const kind = r < 0 ? 'Net Credit' : 'Net Debit';
      hintEl.textContent = `${act} ${draft.qty}x ${sym} BAG @ $${Math.abs(r).toFixed(2)} LMT (${kind}) · ${tif} · Transmit OFF`;
    }
  }

  function renderTwsDrawerContents(resetInputs = true) {
    const sym = sc.twsUnderlying === 'XSP' ? 'XSP' : 'SPX';
    document.querySelectorAll('.sc-tws-sym-btn').forEach((btn) => {
      const isAct = btn.dataset.scTwsSym === sym;
      btn.className = isAct
        ? 'sc-tws-sym-btn px-2 py-0.5 rounded text-[10px] sc-mono-num font-bold bg-amber-500/20 text-amber-300 border border-amber-500/50 transition cursor-pointer'
        : 'sc-tws-sym-btn px-2 py-0.5 rounded text-[10px] sc-mono-num font-semibold text-slate-400 hover:text-white border border-transparent transition cursor-pointer';
    });

    const draft = buildTwsOrderDraft(sym);
    const previewEl = document.getElementById('sc-tws-legs-preview');
    if (previewEl) {
      previewEl.innerHTML = draft.legs.map((l, idx) => {
        const isBuy = l.side > 0;
        const cls = isBuy
          ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40'
          : 'bg-rose-500/15 text-rose-300 border-rose-500/40';
        const dTag = l.iso_date ? l.iso_date.slice(5) : (l.exp ? `${l.exp.slice(4, 6)}-${l.exp.slice(6, 8)}` : '--');
        if (sym === 'XSP') {
          return `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded border ${cls}"><span>${isBuy ? 'BUY' : 'SELL'} ${l.ratio}x ${_escHtml(dTag)}</span><input data-sc-tws-xsp-k="${idx}" type="number" step="1" min="50" value="${l.strike}" class="w-12 bg-[#0b0f19] border border-slate-600/80 rounded px-1 py-0 text-[11px] sc-mono-num text-white text-center focus:border-amber-400 focus:outline-none" title="Adjust XSP strike" /><span>${l.right} (XSP)</span></span>`;
        }
        return `<span class="px-2 py-0.5 rounded border ${cls}">${isBuy ? 'BUY' : 'SELL'} ${l.ratio}x ${_escHtml(dTag)} ${l.strike}${l.right} (${_escHtml(l.trading_class)})</span>`;
      }).join('');

      if (sym === 'XSP') {
        previewEl.querySelectorAll('[data-sc-tws-xsp-k]').forEach((inp) => {
          inp.addEventListener('input', () => {
            const idx = parseInt(inp.dataset.scTwsXspK, 10);
            const v = parseFloat(inp.value);
            if (!isNaN(v) && v >= 50) {
              sc.twsXspStrikeOverrides[idx] = Math.round(v);
              updateTwsPriceHint();
            }
          });
        });
      }
    }

    const lmtEl = document.getElementById('sc-tws-limit-price');
    if (lmtEl) {
      lmtEl.step = sym === 'XSP' ? '0.01' : '0.05';
      if (resetInputs) lmtEl.value = draft.defaultLimitPrice.toFixed(2);
    }
    if (resetInputs) {
      _setVal('sc-tws-qty', Math.max(1, parseInt(sc.qty || 1, 10) || 1));
    }
    updateTwsPriceHint();
  }

  function openTwsStageDrawer() {
    const drawer = document.getElementById('sc-tws-drawer');
    if (!drawer) return;
    document.getElementById('sc-save-drawer')?.classList.add('hidden');
    const wasHidden = drawer.classList.contains('hidden');
    drawer.classList.toggle('hidden', !wasHidden);
    if (!wasHidden) return;

    sc.twsXspStrikeOverrides = {};
    const stEl = document.getElementById('sc-tws-status');
    if (stEl) {
      stEl.textContent = '';
      stEl.className = 'hidden text-[11px] sc-mono-num text-amber-300';
    }
    renderTwsDrawerContents(true);
  }

  async function confirmStageTwsOrder() {
    const stEl = document.getElementById('sc-tws-status');
    const btn = document.getElementById('sc-btn-confirm-tws');
    const draft = buildTwsOrderDraft();
    const sym = draft.underlying;
    const minTick = sym === 'XSP' ? 0.01 : 0.05;
    const limitVal = parseFloat(document.getElementById('sc-tws-limit-price')?.value);
    const tif = (document.getElementById('sc-tws-tif')?.value || 'DAY').toUpperCase();
    const outsideRth = Boolean(document.getElementById('sc-tws-outside-rth')?.checked);

    const showErr = (msg) => {
      if (stEl) {
        stEl.textContent = msg;
        stEl.className = 'text-[11px] sc-mono-num text-rose-300';
        stEl.classList.remove('hidden');
      }
    };

    if (!draft.legs.length || draft.legs.some((l) => !/^\d{8}$/.test(String(l.exp || '')))) {
      showErr('Live calendar expiration required (fallback dates cannot be staged in TWS).');
      return;
    }
    if (isNaN(limitVal)) {
      showErr('Enter a valid numeric limit price.');
      return;
    }
    if (draft.isSingleLeg && roundOptionTick(Math.abs(limitVal), true, sym) < minTick) {
      showErr(`Single-leg ${sym} limit price must be at least $${minTick.toFixed(2)}.`);
      return;
    }

    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Staging...';
    }
    if (stEl) {
      stEl.textContent = `Qualifying ${sym} contracts & staging untransmitted order in TWS...`;
      stEl.className = 'text-[11px] sc-mono-num text-cyan-300';
      stEl.classList.remove('hidden');
    }

    try {
      const resp = await fetch('/api/tws/stage-order', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          underlying: sym,
          legs: draft.legs.map((l) => ({
            id: l.id,
            exp: l.exp,
            strike: l.strike,
            right: l.right,
            trading_class: l.trading_class,
            side: l.side,
            ratio: l.ratio,
          })),
          qty: draft.qty,
          limit_price: draft.isSingleLeg ? Math.abs(limitVal) : limitVal,
          tif,
          outside_rth: outsideRth,
          strategy: draft.strategy,
        }),
      });
      if (resp.status === 404) {
        throw new Error('Restart Overvix server to enable /api/tws/stage-order');
      }
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || data.status !== 'ok') {
        throw new Error(data.detail || `HTTP ${resp.status}`);
      }
      if (stEl) {
        const ordIdTxt = data.order_id ? `Order #${data.order_id}` : 'Staged';
        const usedSym = data.underlying || sym;
        stEl.textContent = `Staged in TWS · ${ordIdTxt} · ${data.action} ${data.quantity}x ${usedSym} @ $${Number(data.limit_price || 0).toFixed(2)} LMT (${data.tif}, No Transmit)`;
        stEl.className = 'text-[11px] sc-mono-num text-emerald-300 font-semibold';
        stEl.classList.remove('hidden');
      }
    } catch (err) {
      showErr(err.message || 'TWS staging failed');
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Stage in TWS (No Transmit)';
      }
    }
  }

  async function confirmSaveTrade() {
    const nameEl = document.getElementById('sc-save-name');
    const notesEl = document.getElementById('sc-save-notes');
    const errEl = document.getElementById('sc-save-error');
    const btn = document.getElementById('sc-btn-confirm-save');
    const name = (nameEl?.value || '').trim();
    if (!name) {
      if (errEl) { errEl.textContent = 'Enter a trade name.'; errEl.classList.remove('hidden'); }
      return;
    }
    const payload = _buildCurrentSpreadTradePayload(name, (notesEl?.value || '').trim());
    const origBtnText = btn ? btn.textContent : '';
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Fetching IBKR Entry...';
    }
    try {
      const resp = await fetch('/api/spread-trades', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || data.status !== 'ok') {
        throw new Error(data.detail || `HTTP ${resp.status}`);
      }
      _tb()?.syncTrades(data.trades, { updatedTradeId: data.trade?.id });
      document.getElementById('sc-save-drawer')?.classList.add('hidden');
      if (data.trade) {
        if (typeof data.trade.entry_spot === 'number' && data.trade.entry_spot > 0) {
          sc.spot = data.trade.entry_spot;
        }
        loadTradeIntoTracker(data.trade);
        const stEl = document.getElementById('sc-trk-action-status');
        if (stEl) {
          if (data.warnings && data.warnings.length) {
            stEl.textContent = `Saved (${data.warnings[0]})`;
            stEl.className = 'text-[10px] sc-mono-num text-amber-300 mr-1';
            stEl.classList.remove('hidden');
          } else if (data.entry_priced_live) {
            stEl.textContent = 'Saved @ live IBKR mids';
            stEl.className = 'text-[10px] sc-mono-num text-emerald-300 mr-1';
            stEl.classList.remove('hidden');
          }
        }
      }
    } catch (err) {
      if (errEl) {
        errEl.textContent = err.message || 'Save failed';
        errEl.classList.remove('hidden');
      }
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = origBtnText || 'Save Trade';
      }
    }
  }

  async function refreshTradeMark(tradeId) {
    const targetId = tradeId || sc.activeTradeId;
    if (!targetId) return;
    const btn = document.getElementById('sc-btn-trk-mark');
    const stEl = document.getElementById('sc-trk-action-status');
    const icon = document.getElementById('sc-trk-mark-icon');
    const lbl = document.getElementById('sc-trk-mark-label');

    if (btn) btn.disabled = true;
    if (icon) icon.classList.add('animate-spin');
    if (lbl) lbl.textContent = 'Marking...';
    if (stEl) {
      stEl.textContent = 'Fetching live IBKR mark...';
      stEl.className = 'text-[10px] sc-mono-num text-cyan-300 mr-1';
      stEl.classList.remove('hidden');
    }

    try {
      const data = _tb()
        ? await _tb().refreshMark(targetId, null)
        : await fetch(`/api/spread-trades/${encodeURIComponent(targetId)}/mark`, { method: 'POST' }).then((r) => r.json());
      if (!data || data.status !== 'ok') {
        throw new Error((data && data.detail) || 'Mark failed');
      }
      if (data.snapshot && typeof data.snapshot.spot === 'number' && data.snapshot.spot > 0 && sc.activeTradeId === targetId) {
        sc.spot = data.snapshot.spot;
      }
      if (sc.activeTradeId === targetId && data.trade) {
        loadTradeIntoTracker(data.trade);
      }
      const msg = (data.warnings && data.warnings.length)
        ? `Marked (${data.warnings[0]})`
        : `Marked @ ${data.snapshot?.as_of_et || 'IBKR'}`;
      if (stEl) {
        stEl.textContent = msg;
        stEl.className = `text-[10px] sc-mono-num ${data.warnings?.length ? 'text-amber-300' : 'text-emerald-300'} mr-1`;
        stEl.classList.remove('hidden');
      }
    } catch (err) {
      if (stEl) {
        stEl.textContent = err.message || 'Mark failed';
        stEl.className = 'text-[10px] sc-mono-num text-rose-300 mr-1';
        stEl.classList.remove('hidden');
      }
    } finally {
      if (btn) btn.disabled = false;
      if (icon) icon.classList.remove('animate-spin');
      if (lbl) lbl.textContent = 'Refresh Live Mark';
    }
  }

  function openEditEntryBox() {
    const trade = sc.activeTrade;
    const box = document.getElementById('sc-trk-edit-box');
    const legsEl = document.getElementById('sc-trk-edit-legs');
    if (!trade || !box || !legsEl) return;
    document.getElementById('sc-trk-close-box')?.classList.add('hidden');
    const wasHidden = box.classList.contains('hidden');
    box.classList.toggle('hidden', !wasHidden);
    if (!wasHidden) return;

    const legs = trade.legs || [];
    legsEl.innerHTML = legs.map((l) => {
      const roleLbl = `${l.side < 0 ? 'SHORT' : 'LONG'} ${l.strike}${l.right}`;
      return `<div>
        <label class="block text-[10px] uppercase text-slate-400 mb-0.5">${_escHtml(roleLbl)} (${_escHtml(l.iso_date.slice(5))})</label>
        <input data-sc-edit-leg="${_escHtml(l.id)}" data-sc-side="${l.side}" data-sc-ratio="${Number(l.ratio || 1)}" type="number" step="0.05" min="0" value="${Number(l.entry_price || 0).toFixed(2)}" class="sc-edit-leg-px w-full bg-[#131a2a] border border-slate-700 rounded px-2 py-1 text-xs sc-mono-num text-white focus:border-cyan-400 focus:outline-none" />
      </div>`;
    }).join('');
    _setVal('sc-trk-edit-debit', Number(trade.entry_debit_pts || 0).toFixed(2));
    _setVal('sc-trk-edit-notes', trade.notes || '');

    legsEl.querySelectorAll('.sc-edit-leg-px').forEach((inp) => {
      inp.addEventListener('input', () => {
        let sum = 0;
        legsEl.querySelectorAll('.sc-edit-leg-px').forEach((el) => {
          const v = parseFloat(el.value);
          const s = (parseInt(el.dataset.scSide, 10) || 1) * Math.max(1, parseInt(el.dataset.scRatio, 10) || 1);
          if (!isNaN(v)) sum += s * v;
        });
        _setVal('sc-trk-edit-debit', sum.toFixed(2));
      });
    });
  }

  async function saveEntryFillEdits() {
    const trade = sc.activeTrade;
    if (!trade) return;
    const legPrices = {};
    document.querySelectorAll('#sc-trk-edit-legs .sc-edit-leg-px').forEach((el) => {
      const val = parseFloat(el.value);
      if (!isNaN(val) && val >= 0) legPrices[el.dataset.scEditLeg] = val;
    });
    const debitVal = parseFloat(document.getElementById('sc-trk-edit-debit')?.value);
    const notesVal = document.getElementById('sc-trk-edit-notes')?.value || '';
    const stEl = document.getElementById('sc-trk-action-status');
    try {
      const body = {
        leg_entry_prices: legPrices,
        notes: notesVal,
      };
      if (!isNaN(debitVal)) body.entry_debit_pts = debitVal;
      const resp = await fetch(`/api/spread-trades/${encodeURIComponent(trade.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || data.status !== 'ok') throw new Error(data.detail || `HTTP ${resp.status}`);
      sc.activeTrade = data.trade;
      sc.lockedEntryDebitPts = Number(data.trade.entry_debit_pts);
      _tb()?.syncTrades(data.trades, { updatedTradeId: data.trade?.id });
      document.getElementById('sc-trk-edit-box')?.classList.add('hidden');
      if (stEl) {
        stEl.textContent = 'Entry fill updated';
        stEl.className = 'text-[10px] sc-mono-num text-emerald-300 mr-1';
        stEl.classList.remove('hidden');
      }
      recalculateAll();
    } catch (err) {
      if (stEl) {
        stEl.textContent = err.message || 'Update failed';
        stEl.className = 'text-[10px] sc-mono-num text-rose-300 mr-1';
        stEl.classList.remove('hidden');
      }
    }
  }

  function handleCloseOrReopenClick() {
    const trade = sc.activeTrade;
    if (!trade) return;
    if (trade.status === 'closed') {
      reopenTrade(trade.id);
      return;
    }
    const box = document.getElementById('sc-trk-close-box');
    if (!box) return;
    document.getElementById('sc-trk-edit-box')?.classList.add('hidden');
    const wasHidden = box.classList.contains('hidden');
    box.classList.toggle('hidden', !wasHidden);
    if (!wasHidden) return;
    const estVal = sc.liveMarkState ? sc.liveMarkState.liveSpreadValPts : trade.entry_debit_pts;
    _setVal('sc-trk-close-val', Number(estVal || 0).toFixed(2));
    const updatePreview = () => {
      const ev = parseFloat(document.getElementById('sc-trk-close-val')?.value);
      if (isNaN(ev)) return;
      const pnlUsd = (ev - Number(trade.entry_debit_pts || 0)) * MULTIPLIER * Math.max(1, Number(trade.qty || 1));
      _setText('sc-trk-close-preview', `Realized P&L: ${fmtDollar(pnlUsd)}`);
    };
    updatePreview();
    document.getElementById('sc-trk-close-val').oninput = updatePreview;
  }

  async function confirmCloseTrade() {
    const trade = sc.activeTrade;
    if (!trade) return;
    const exitVal = parseFloat(document.getElementById('sc-trk-close-val')?.value);
    if (isNaN(exitVal)) return;
    const stEl = document.getElementById('sc-trk-action-status');
    try {
      const resp = await fetch(`/api/spread-trades/${encodeURIComponent(trade.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'closed', close_spread_val_pts: exitVal }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || data.status !== 'ok') throw new Error(data.detail || `HTTP ${resp.status}`);
      sc.activeTrade = data.trade;
      _tb()?.syncTrades(data.trades, { updatedTradeId: data.trade?.id });
      document.getElementById('sc-trk-close-box')?.classList.add('hidden');
      if (stEl) {
        stEl.textContent = 'Trade closed';
        stEl.className = 'text-[10px] sc-mono-num text-amber-300 mr-1';
        stEl.classList.remove('hidden');
      }
      recalculateAll();
    } catch (err) {
      if (stEl) {
        stEl.textContent = err.message || 'Close failed';
        stEl.className = 'text-[10px] sc-mono-num text-rose-300 mr-1';
        stEl.classList.remove('hidden');
      }
    }
  }

  async function reopenTrade(tradeId) {
    const stEl = document.getElementById('sc-trk-action-status');
    try {
      const resp = await fetch(`/api/spread-trades/${encodeURIComponent(tradeId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'open' }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || data.status !== 'ok') throw new Error(data.detail || `HTTP ${resp.status}`);
      sc.activeTrade = data.trade;
      _tb()?.syncTrades(data.trades, { updatedTradeId: data.trade?.id });
      if (stEl) {
        stEl.textContent = 'Trade reopened';
        stEl.className = 'text-[10px] sc-mono-num text-emerald-300 mr-1';
        stEl.classList.remove('hidden');
      }
      recalculateAll();
    } catch (err) {
      if (stEl) {
        stEl.textContent = err.message || 'Reopen failed';
        stEl.className = 'text-[10px] sc-mono-num text-rose-300 mr-1';
        stEl.classList.remove('hidden');
      }
    }
  }

  async function fetchLiveMids() {
    const btn = document.getElementById('sc-btn-fetch-mids');
    const icon = document.getElementById('sc-fetch-icon');
    const lbl = document.getElementById('sc-fetch-label');
    const stEl = document.getElementById('sc-fetch-status');

    const frontExp = _getExpByKey(sc.frontKey);
    const backExp = _getExpByKey(sc.backKey);
    if (!frontExp || !backExp) return;

    const reqLegs = (sc.mode === 'double')
      ? [
          { id: 'putShort',  exp: frontExp.exp, trading_class: frontExp.trading_class, strike: sc.dblPutStrike,  right: 'P' },
          { id: 'putLong',   exp: backExp.exp,  trading_class: backExp.trading_class,  strike: sc.dblPutStrike,  right: 'P' },
          { id: 'callShort', exp: frontExp.exp, trading_class: frontExp.trading_class, strike: sc.dblCallStrike, right: 'C' },
          { id: 'callLong',  exp: backExp.exp,  trading_class: backExp.trading_class,  strike: sc.dblCallStrike, right: 'C' },
        ]
      : (sc.mode === 'custom')
        ? getActiveLegs().slice(0, 4).map((l) => {
            const legExp = l.bucket === 'back' ? backExp : frontExp;
            return { id: l.id, exp: legExp.exp, trading_class: legExp.trading_class, strike: l.strike, right: l.type === 'put' ? 'P' : 'C' };
          })
        : [
            { id: 'shortA', exp: frontExp.exp, trading_class: frontExp.trading_class, strike: sc.shortStrike, right: sc.type === 'put' ? 'P' : 'C' },
            { id: 'longB',  exp: backExp.exp,  trading_class: backExp.trading_class,  strike: sc.longStrike,  right: sc.type === 'put' ? 'P' : 'C' },
          ];

    if (btn) btn.disabled = true;
    if (icon) icon.classList.add('animate-spin');
    if (lbl) lbl.textContent = 'Fetching...';
    if (stEl) {
      stEl.textContent = 'Subscribing IBKR legs...';
      stEl.className = 'text-[10px] sc-mono-num text-cyan-300';
      stEl.classList.remove('hidden');
    }

    try {
      const resp = await fetch('/api/term-structure/options/quotes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ legs: reqLegs }),
      });
      const payload = await resp.json().catch(() => ({}));
      if (!resp.ok || payload.status !== 'ok') {
        throw new Error(payload.detail || `HTTP ${resp.status}`);
      }
      if (typeof payload.spot_ref === 'number' && payload.spot_ref > 0) {
        sc.spot = payload.spot_ref;
      }
      const q = payload.quotes || {};
      const errs = [];
      if (sc.mode === 'double') {
        if (q.putShort && !q.putShort.error) {
          if (q.putShort.strike) sc.dblPutStrike = q.putShort.strike;
          if (typeof q.putShort.iv === 'number') sc.dblPutShortIV = q.putShort.iv;
          if (typeof q.putShort.mid === 'number') sc.dblPutShortOverride = q.putShort.mid;
        } else if (q.putShort && q.putShort.error) errs.push(q.putShort.error);
        if (q.putLong && !q.putLong.error) {
          if (typeof q.putLong.iv === 'number') sc.dblPutLongIV = q.putLong.iv;
          if (typeof q.putLong.mid === 'number') sc.dblPutLongOverride = q.putLong.mid;
        }
        if (q.callShort && !q.callShort.error) {
          if (q.callShort.strike) sc.dblCallStrike = q.callShort.strike;
          if (typeof q.callShort.iv === 'number') sc.dblCallShortIV = q.callShort.iv;
          if (typeof q.callShort.mid === 'number') sc.dblCallShortOverride = q.callShort.mid;
        } else if (q.callShort && q.callShort.error) errs.push(q.callShort.error);
        if (q.callLong && !q.callLong.error) {
          if (typeof q.callLong.iv === 'number') sc.dblCallLongIV = q.callLong.iv;
          if (typeof q.callLong.mid === 'number') sc.dblCallLongOverride = q.callLong.mid;
        }
      } else if (sc.mode === 'custom') {
        sc.customLegs.forEach((leg, idx) => {
          const lid = leg.id || `c${idx + 1}`;
          const ql = q[lid];
          if (ql && !ql.error) {
            if (ql.strike) leg.strike = ql.strike;
            if (typeof ql.iv === 'number') leg.iv = ql.iv;
            if (typeof ql.mid === 'number') leg.override = ql.mid;
          } else if (ql && ql.error) {
            errs.push(ql.error);
          }
        });
        renderCustomLegsUI();
      } else {
        if (q.shortA && !q.shortA.error) {
          if (q.shortA.strike) sc.shortStrike = q.shortA.strike;
          if (typeof q.shortA.iv === 'number') sc.shortIV = q.shortA.iv;
          if (typeof q.shortA.mid === 'number') sc.shortOverride = q.shortA.mid;
        } else if (q.shortA && q.shortA.error) errs.push(q.shortA.error);
        if (q.longB && !q.longB.error) {
          if (q.longB.strike) sc.longStrike = q.longB.strike;
          if (typeof q.longB.iv === 'number') sc.longIV = q.longB.iv;
          if (typeof q.longB.mid === 'number') sc.longOverride = q.longB.mid;
        } else if (q.longB && q.longB.error) errs.push(q.longB.error);
      }

      if (sc.strikeInputMode !== 'delta') _syncTargetDeltasFromCurrentStrikes();
      syncInputsFromState();
      recalculateAll();
      const missingTwoSided = Object.values(q).some((ql) => (
        ql && !ql.error && typeof ql.mid === 'number' &&
        !(typeof ql.bid === 'number' && typeof ql.ask === 'number' && ql.bid > 0 && ql.ask > 0 && ql.ask >= ql.bid)
      ));
      if (missingTwoSided && !errs.length) {
        errs.push(`Model prices @ ${payload.as_of_et || 'IBKR'} (no live bid/ask)`);
      }
      if (stEl) {
        stEl.textContent = errs.length ? errs[0] : `Live Mids @ ${payload.as_of_et || 'IBKR'}`;
        stEl.className = `text-[10px] sc-mono-num ${errs.length ? 'text-amber-300' : 'text-emerald-300'}`;
      }
    } catch (err) {
      if (stEl) {
        stEl.textContent = err.message || 'Quote fetch failed';
        stEl.className = 'text-[10px] sc-mono-num text-rose-300';
      }
    } finally {
      if (btn) btn.disabled = false;
      if (icon) icon.classList.remove('animate-spin');
      if (lbl) lbl.textContent = 'Fetch Live Mids';
    }
  }

  function close() {
    const returnTarget = sc.returnToPopover;
    sc.isOpen = false;
    sc.returnToPopover = null;
    document.getElementById('modal-spread-calc')?.classList.add('hidden');
    if (returnTarget === 'trade_book') {
      setTimeout(() => {
        _tb()?.openPopover();
      }, 0);
    } else if (returnTarget === 'vol_playbook') {
      setTimeout(() => {
        document.getElementById('popover-swing-div')?.classList.add('hidden');
        document.getElementById('popover-trade-book')?.classList.add('hidden');
        document.getElementById('popover-vol-playbook')?.classList.remove('hidden');
      }, 0);
    }
  }

  function setContextProvider(fn) {
    sc.contextProvider = typeof fn === 'function' ? fn : null;
  }

  function _seedContext(ctx) {
    const optData = ctx && ctx.optTsData ? ctx.optTsData : null;
    const snap = optData && optData.snapshot ? optData.snapshot : null;
    const ptsRaw = (snap && Array.isArray(snap.points)) ? snap.points : [];
    const selSlots = Array.isArray(ctx && ctx.selectedSlots) ? ctx.selectedSlots : [];
    sc.launchSource = (ctx && ctx.source) || 'Term Structure';
    if (ctx && ctx.returnToPopover) {
      sc.returnToPopover = ctx.returnToPopover;
    } else if (ctx && ctx.fromTradeBook) {
      sc.returnToPopover = 'trade_book';
    } else if (ctx && (ctx.fromVolPlaybook || ctx.source === 'Vol Playbook')) {
      sc.returnToPopover = 'vol_playbook';
    } else {
      sc.returnToPopover = null;
    }

    // Collect cached 25d smile data from inspected slots
    sc.skewByKey = {};
    selSlots.forEach((slot) => {
      if (slot && slot.key && slot.data && slot.data.smile) {
        sc.skewByKey[slot.key] = slot.data.smile;
      }
    });

    const selectedKeys = new Set(selSlots.map((s) => s && s.key).filter(Boolean));
    const snapSpot = Number(snap && snap.spot) || 0;
    sc.expirations = ptsRaw
      .filter((p) => p && (Number(p.dte_days) >= 1 || selectedKeys.has(_expKey(p))))
      .map((p) => {
        const t1Evs = (p.interval_events || []).filter((ev) => ev && (ev.tier === 1 || ev.is_custom));
        const cat = t1Evs.length ? (t1Evs[0].short || t1Evs[0].label || '') : '';
        const tCalNum = Number(p.t_cal || (Number(p.dte_days || 1) / 365));
        const fwdPx = (typeof p.forward_price === 'number' && p.forward_price > 0) ? Number(p.forward_price) : null;
        let impliedQ = DIV_YIELD;
        if (snapSpot > 0 && fwdPx !== null && tCalNum >= 2.0 / 365.0) {
          const qRaw = RISK_FREE_RATE - Math.log(fwdPx / snapSpot) / tCalNum;
          if (isFinite(qRaw) && qRaw >= -0.02 && qRaw <= 0.06) {
            impliedQ = qRaw;
          }
        }
        return {
          key: _expKey(p),
          exp: String(p.exp || '').slice(0, 8),
          iso_date: p.iso_date,
          dte_days: Number(p.dte_days || 1),
          dteFrac: Math.max(0.25, tCalNum * 365),
          trading_class: (p.trading_class || 'SPXW').toUpperCase(),
          settlement: p.settlement || 'PM',
          atm_iv: Number(p.atm_iv || p.atm_iv_var || 18),
          atm_iv_var: Number(p.atm_iv_var || p.atm_iv || 18),
          base_iv_var: Number(p.base_iv_var || p.atm_iv_var || p.atm_iv || 18),
          fiv_var: p.fiv_var != null ? Number(p.fiv_var) : null,
          atm_strike: Number(p.atm_strike || 7200),
          t_var: (typeof p.t_var === 'number' && p.t_var > 0) ? Number(p.t_var) : null,
          forward_price: fwdPx,
          implied_q: impliedQ,
          mid: typeof p.mid === 'number' ? Number(p.mid) : null,
          catalyst: cat,
        };
      });

    if (!sc.expirations.length) {
      const fallbackSpot = Number((ctx && ctx.liveSpot) || (_tb() ? _tb().getLiveSpot() : 7200) || 7200);
      sc.expirations = [
        { key: 'FRONT_SPXW', exp: '', iso_date: 'Front 1D', dte_days: 1, dteFrac: 1.4, trading_class: 'SPXW', settlement: 'PM', atm_iv: 22.0, atm_iv_var: 22.0, base_iv_var: 19.0, fiv_var: 22.0, atm_strike: Math.round(fallbackSpot / 5) * 5, mid: null, catalyst: '' },
        { key: 'BACK_SPXW',  exp: '', iso_date: 'Back 14D', dte_days: 14, dteFrac: 14.0, trading_class: 'SPXW', settlement: 'PM', atm_iv: 18.5, atm_iv_var: 18.5, base_iv_var: 18.0, fiv_var: 18.0, atm_strike: Math.round(fallbackSpot / 5) * 5, mid: null, catalyst: '' },
      ];
    }

    // Seed live 1D/9D/30D/90D skew surface from risk_reversal without overwriting Row 4 selSlots
    sc.surfaceSmiles = [];
    const rr = ctx && ctx.riskReversal ? ctx.riskReversal : null;
    if (rr && typeof rr === 'object') {
      if (typeof rr.atm_iv === 'number' && (typeof rr.put_iv === 'number' || typeof rr.call_iv === 'number')) {
        sc.surfaceSmiles.push({ dte: Number(rr.dte || 30), smile: rr });
      }
      const tenors = rr.tenors && typeof rr.tenors === 'object' ? rr.tenors : {};
      [['d1', 1], ['d9', 9], ['d90', 90]].forEach(([tKey, fbDte]) => {
        const sm = tenors[tKey];
        if (sm && typeof sm === 'object' && typeof sm.atm_iv === 'number') {
          sc.surfaceSmiles.push({ dte: Number(sm.dte_exact || sm.dte || fbDte), smile: sm });
          const cleanExp = String(sm.expiration || '').replace(/-/g, '').slice(0, 8);
          if (/^\d{8}$/.test(cleanExp)) {
            const matched = sc.expirations.find((e) => e && e.exp === cleanExp && e.trading_class === (sm.settlement === 'AM' ? 'SPX' : 'SPXW'))
              || sc.expirations.find((e) => e && e.exp === cleanExp);
            if (matched && !sc.skewByKey[matched.key]) {
              sc.skewByKey[matched.key] = sm;
            }
          }
        }
      });
    }

    const spotVal = Number((ctx && ctx.liveSpot) || (snap && snap.spot) || (_tb() ? _tb().getLiveSpot() : 7200) || 7200);
    sc.spot = +(spotVal.toFixed(2));
    if (ctx && typeof ctx.spotVolBeta === 'number' && isFinite(ctx.spotVolBeta) && Math.abs(ctx.spotVolBeta) > 0.1) {
      sc.spotVolBeta = Math.min(3.0, Math.max(0.4, +Math.abs(ctx.spotVolBeta).toFixed(2)));
      sc.defaultSpotVolBeta = sc.spotVolBeta;
    }
    return { snap, selSlots };
  }

  function open(ctx) {
    const effectiveCtx = ctx || (typeof sc.contextProvider === 'function' ? sc.contextProvider() : {});
    const { snap, selSlots } = _seedContext(effectiveCtx);

    _populateExpiryDropdowns();

    // Auto-select Front A & Back B
    if (selSlots.length >= 2) {
      const sorted = [...selSlots].sort((a, b) => Number((a.pt && a.pt.dte_days) || 0) - Number((b.pt && b.pt.dte_days) || 0));
      sc.frontKey = sorted[0].key;
      sc.backKey = sorted[1].key;
    } else if (selSlots.length === 1) {
      sc.frontKey = selSlots[0].key;
      const fObj = _getExpByKey(sc.frontKey);
      const candidates = sc.expirations.filter((e) => e.dteFrac > fObj.dteFrac && e.dte_days <= fObj.dte_days + 35);
      const trough = candidates.length
        ? candidates.reduce((best, cur) => ((cur.fiv_var ?? cur.atm_iv_var) < (best.fiv_var ?? best.atm_iv_var) ? cur : best), candidates[0])
        : (sc.expirations.find((e) => e.dteFrac > fObj.dteFrac) || sc.expirations[sc.expirations.length - 1]);
      sc.backKey = trough.key;
    } else {
      const pk = snap && snap.summary && snap.summary.peak_fiv;
      const pkMatch = pk ? sc.expirations.find((e) => e.iso_date === pk.iso_date) : null;
      const frontObj = pkMatch || sc.expirations[0];
      sc.frontKey = frontObj.key;
      const postTroughPool = sc.expirations.filter((e) => e.dteFrac > frontObj.dteFrac + 2 && e.dte_days <= frontObj.dte_days + 30);
      const backObj = postTroughPool.length
        ? postTroughPool.reduce((best, cur) => ((cur.fiv_var ?? cur.atm_iv_var) < (best.fiv_var ?? best.atm_iv_var) ? cur : best), postTroughPool[0])
        : (sc.expirations.find((e) => e.dteFrac > frontObj.dteFrac) || sc.expirations[sc.expirations.length - 1]);
      sc.backKey = backObj.key;
    }

    const fExp = _getExpByKey(sc.frontKey);
    const bExp = _getExpByKey(sc.backKey);
    sc.defaultFrontCrush = _estimateDefaultFrontCrush(fExp, bExp);
    sc.frontIvShift = sc.defaultFrontCrush;
    sc.ivShift = -1.0;
    sc.spotMovePct = 0.0;
    sc.evalTimePct = 55;
    sc.evalTimestampEtMs = null;
    document.getElementById('sc-fetch-status')?.classList.add('hidden');
    document.getElementById('sc-save-drawer')?.classList.add('hidden');
    document.getElementById('sc-tws-drawer')?.classList.add('hidden');
    sc.playbookMeta = null;
    if (sc.mode === 'custom') sc.mode = 'single';
    exitTrackingMode(true);

    applyPreset(sc.activePreset || 'atm_call_cal');
    ensureStrikesVisibleRange();
    syncInputsFromState();
    recalculateAll();

    sc.isOpen = true;
    document.getElementById('modal-spread-calc')?.classList.remove('hidden');
    requestAnimationFrame(() => resizeCanvas());
  }

  function openPlaybookTrade(setup, structureText, ctx) {
    const spec = resolvePlaybookTradeSpec(setup && setup.id, structureText);
    if (!spec) {
      open(ctx);
      return;
    }
    const effectiveCtx = ctx || (typeof sc.contextProvider === 'function' ? sc.contextProvider() : {});
    _seedContext(effectiveCtx);
    _populateExpiryDropdowns();

    const frontExp = _findClosestExpiry(spec.frontDte, spec.frontMin, spec.frontMax, null) || sc.expirations[0];
    sc.frontKey = frontExp ? frontExp.key : sc.frontKey;
    let backExp = _findClosestExpiry(spec.backDte || 30, spec.backMin || 21, spec.backMax || 45, sc.frontKey);
    if (!spec.singleExp && frontExp && backExp && backExp.dteFrac <= frontExp.dteFrac) {
      const later = sc.expirations.filter((e) => e.dteFrac > frontExp.dteFrac);
      if (later.length) {
        backExp = later.reduce((best, cur) => (Math.abs(cur.dte_days - (spec.backDte || 30)) < Math.abs(best.dte_days - (spec.backDte || 30)) ? cur : best), later[0]);
      }
    }
    sc.backKey = backExp ? backExp.key : sc.frontKey;

    sc.shortDTE = +(frontExp ? frontExp.dteFrac : 7).toFixed(2);
    sc.longDTE = +(backExp ? Math.max(frontExp ? frontExp.dteFrac + 0.5 : 14, backExp.dteFrac) : 30).toFixed(2);
    sc.activePreset = '';
    sc.launchSource = 'Vol Playbook';
    sc.playbookMeta = {
      setupId: setup && setup.id ? setup.id : '',
      setupTitle: (setup && (setup.title || setup.short_title)) || 'Vol Playbook',
      status: (setup && setup.status) || '',
      score: setup && setup.score != null ? setup.score : null,
      structureText: structureText || '',
      strategyLabel: spec.strategyLabel || 'Spread',
      hint: spec.hint || '',
    };

    document.getElementById('sc-fetch-status')?.classList.add('hidden');
    document.getElementById('sc-save-drawer')?.classList.add('hidden');
    document.getElementById('sc-tws-drawer')?.classList.add('hidden');
    exitTrackingMode(true);

    const isDeltaPlay = Boolean(
      spec.mode === 'double' ||
      typeof spec.frontDelta === 'number' ||
      typeof spec.backDelta === 'number' ||
      (Array.isArray(spec.legsSpec) && spec.legsSpec.some((ls) => typeof ls.delta === 'number'))
    );
    sc.strikeInputMode = isDeltaPlay ? 'delta' : 'strike';

    if (spec.mode === 'double') {
      sc.mode = 'double';
      sc.dblPutTargetDelta = 25;
      sc.dblCallTargetDelta = 25;
      const putFront = _solveLegForTargetDelta(frontExp, 'put', 25, sc.shortDTE);
      const putBackIv = _estimateIvAtStrikeForExp(backExp, 'put', putFront.strike, sc.longDTE);
      const callFront = _solveLegForTargetDelta(frontExp, 'call', 25, sc.shortDTE);
      const callBackIv = _estimateIvAtStrikeForExp(backExp, 'call', callFront.strike, sc.longDTE);
      sc.dblPutStrike = putFront.strike;
      sc.dblPutShortIV = putFront.iv;
      sc.dblPutLongIV = putBackIv;
      sc.dblPutShortOverride = putFront.mid;
      sc.dblPutLongOverride = null;
      sc.dblCallStrike = callFront.strike;
      sc.dblCallShortIV = callFront.iv;
      sc.dblCallLongIV = callBackIv;
      sc.dblCallShortOverride = callFront.mid;
      sc.dblCallLongOverride = null;
    } else if (spec.mode === 'single') {
      sc.mode = 'single';
      sc.type = spec.type === 'put' ? 'put' : 'call';
      const fDeltaPts = Math.round((spec.frontDelta || 0.50) * 100);
      const bDeltaPts = Math.round((spec.backDelta || 0.50) * 100);
      sc.shortTargetDelta = fDeltaPts;
      sc.longTargetDelta = bDeltaPts;
      const fLeg = _solveLegForTargetDelta(frontExp, sc.type, fDeltaPts, sc.shortDTE);
      const bLeg = _solveLegForTargetDelta(backExp, sc.type, bDeltaPts, sc.longDTE);
      sc.shortStrike = fLeg.strike;
      sc.shortIV = fLeg.iv;
      sc.shortOverride = fLeg.mid;
      sc.longStrike = bLeg.strike;
      sc.longIV = bLeg.iv;
      sc.longOverride = bLeg.mid;
    } else {
      sc.mode = 'custom';
      const fExpObj = _getExpByKey(sc.frontKey);
      const bExpObj = _getExpByKey(sc.backKey);
      sc.customLegs = (spec.legsSpec || []).map((ls, idx) => {
        const isBack = ls.bucket === 'back';
        const useExp = isBack ? bExpObj : fExpObj;
        const legDte = isBack ? sc.longDTE : sc.shortDTE;
        const targetD = Math.round((ls.delta || 0.50) * 100);
        const info = _solveLegForTargetDelta(useExp, ls.type, targetD, legDte);
        return {
          id: `c${idx + 1}`,
          side: ls.side < 0 ? -1 : 1,
          ratio: Math.max(1, Number(ls.ratio || 1)),
          bucket: isBack ? 'back' : 'front',
          type: ls.type === 'put' ? 'put' : 'call',
          strike: info.strike,
          targetDelta: targetD,
          iv: info.iv,
          override: info.mid,
        };
      });

      const origStrikes = sc.customLegs.map((l) => l.strike);
      const step = _strikeStep(fExpObj);
      if (spec.brokenWingCallFly && sc.customLegs.length === 3) {
        const [l0, l1, l2] = sc.customLegs;
        if (l1.strike <= l0.strike) l1.strike = l0.strike + step;
        if (l2.strike <= l1.strike) l2.strike = l1.strike + 2 * step;
        const w1 = l1.strike - l0.strike;
        const w2 = l2.strike - l1.strike;
        if (w2 <= w1) l2.strike = l1.strike + w1 + Math.max(step, 10);
      } else if (spec.singleExp && sc.customLegs.length === 2 && sc.customLegs[0].type === sc.customLegs[1].type && sc.customLegs[0].strike === sc.customLegs[1].strike) {
        const l1 = sc.customLegs[1];
        l1.strike = l1.type === 'put' ? Math.max(100, l1.strike - step) : l1.strike + step;
      }
      sc.customLegs.forEach((leg, i) => {
        if (leg.strike !== origStrikes[i]) {
          const useExp = leg.bucket === 'back' ? bExpObj : fExpObj;
          const legDte = leg.bucket === 'back' ? sc.longDTE : sc.shortDTE;
          leg.iv = _estimateIvAtStrikeForExp(useExp, leg.type, leg.strike, legDte);
          leg.targetDelta = _currentBsmDeltaPts(leg.strike, legDte, leg.iv, leg.type, useExp);
          leg.override = null;
        }
      });
      renderCustomLegsUI();
    }

    const fExp = _getExpByKey(sc.frontKey);
    const bExp = _getExpByKey(sc.backKey);
    sc.defaultFrontCrush = _estimateDefaultFrontCrush(fExp, bExp);
    sc.frontIvShift = typeof spec.frontIvShift === 'number' ? spec.frontIvShift : sc.defaultFrontCrush;
    sc.ivShift = typeof spec.ivShift === 'number' ? spec.ivShift : -1.0;
    sc.spotMovePct = typeof spec.spotMove === 'number' ? spec.spotMove : 0.0;
    sc.evalTimePct = typeof spec.evalTimePct === 'number' ? spec.evalTimePct : 55;
    sc.evalTimestampEtMs = null;
    sc.heatmapMode = spec.heatmapMode || 'back';
    if (!isDeltaPlay) _syncTargetDeltasFromCurrentStrikes();

    ensureStrikesVisibleRange();
    syncInputsFromState();
    recalculateAll();

    sc.isOpen = true;
    document.getElementById('modal-spread-calc')?.classList.remove('hidden');
    requestAnimationFrame(() => resizeCanvas());
  }

  function openRotationTrade(spec, ctx) {
    if (!spec) {
      open(ctx);
      return;
    }
    const baseCtx = typeof sc.contextProvider === 'function' ? sc.contextProvider() : {};
    const effectiveCtx = { ...baseCtx, ...(ctx || {}), source: 'Rotation Matrix', returnToPopover: null };
    _seedContext(effectiveCtx);
    _populateExpiryDropdowns();

    let frontExp = null;
    if (spec.frontExpStr && /^\d{8}$/.test(String(spec.frontExpStr))) {
      frontExp = sc.expirations.find((e) => e && e.exp === String(spec.frontExpStr)) || null;
    }
    if (!frontExp) {
      frontExp = _findClosestExpiry(spec.frontDte || 9, spec.frontMin || 1, spec.frontMax || 15, null) || sc.expirations[0];
    }
    sc.frontKey = frontExp ? frontExp.key : sc.frontKey;

    let backExp = null;
    if (spec.backExpStr && /^\d{8}$/.test(String(spec.backExpStr))) {
      backExp = sc.expirations.find((e) => e && e.exp === String(spec.backExpStr) && (!frontExp || e.key !== frontExp.key)) || null;
    }
    if (!backExp) {
      backExp = _findClosestExpiry(spec.backDte || 30, spec.backMin || 21, spec.backMax || 45, sc.frontKey);
    }
    if (frontExp && backExp && backExp.dteFrac <= frontExp.dteFrac) {
      const later = sc.expirations.filter((e) => e && e.dteFrac > frontExp.dteFrac);
      if (later.length) {
        backExp = later.reduce((best, cur) => (Math.abs(cur.dte_days - (spec.backDte || 30)) < Math.abs(best.dte_days - (spec.backDte || 30)) ? cur : best), later[0]);
      }
    }
    sc.backKey = backExp ? backExp.key : sc.frontKey;

    sc.shortDTE = +(frontExp ? frontExp.dteFrac : 7).toFixed(2);
    sc.longDTE = +(backExp ? Math.max(frontExp ? frontExp.dteFrac + 0.5 : 14, backExp.dteFrac) : 30).toFixed(2);
    sc.activePreset = '';
    sc.launchSource = 'Rotation Matrix';
    sc.playbookMeta = {
      setupId: 'EQUAL_DELTA_ROTATION',
      setupTitle: spec.setupTitle || '3×3 Rotation Matrix',
      status: spec.status || 'ROTATION',
      score: null,
      structureText: spec.structureText || '',
      strategyLabel: spec.strategyLabel || 'Spread',
      hint: spec.hint || '',
    };

    document.getElementById('sc-fetch-status')?.classList.add('hidden');
    document.getElementById('sc-save-drawer')?.classList.add('hidden');
    document.getElementById('sc-tws-drawer')?.classList.add('hidden');
    exitTrackingMode(true);
    sc.strikeInputMode = 'delta';

    const resolveBucketLeg = (bucket, optType, absDelta) => {
      const isBack = bucket === 'back';
      const expObj = isBack ? backExp : frontExp;
      const legDte = isBack ? sc.longDTE : sc.shortDTE;
      const targetD = Math.round(Math.abs(Number(absDelta || 0.5)) * 100);
      const solved = _solveLegForTargetDelta(expObj, optType, targetD, legDte);
      return { ...solved, targetDelta: targetD };
    };

    if (spec.mode === 'single') {
      sc.mode = 'single';
      sc.type = spec.type === 'put' ? 'put' : 'call';
      const fLeg = resolveBucketLeg('front', sc.type, spec.frontDelta || 0.50);
      const bLeg = resolveBucketLeg('back', sc.type, spec.backDelta || 0.50);
      sc.shortStrike = fLeg.strike;
      sc.shortTargetDelta = fLeg.targetDelta;
      sc.shortIV = fLeg.iv;
      sc.shortOverride = fLeg.mid;
      sc.longStrike = bLeg.strike;
      sc.longTargetDelta = bLeg.targetDelta;
      sc.longIV = bLeg.iv;
      sc.longOverride = bLeg.mid;
    } else {
      sc.mode = 'custom';
      sc.customLegs = (spec.legsSpec || []).map((ls, idx) => {
        const bucket = ls.bucket === 'back' ? 'back' : 'front';
        const info = resolveBucketLeg(bucket, ls.type, ls.delta);
        return {
          id: `c${idx + 1}`,
          side: ls.side < 0 ? -1 : 1,
          ratio: Math.max(1, Number(ls.ratio || 1)),
          bucket,
          type: ls.type === 'put' ? 'put' : 'call',
          strike: info.strike,
          targetDelta: info.targetDelta,
          iv: info.iv,
          override: info.mid,
        };
      });
      renderCustomLegsUI();
    }

    const fExp = _getExpByKey(sc.frontKey);
    const bExp = _getExpByKey(sc.backKey);
    sc.defaultFrontCrush = _estimateDefaultFrontCrush(fExp, bExp);
    sc.frontIvShift = typeof spec.frontIvShift === 'number' ? spec.frontIvShift : sc.defaultFrontCrush;
    sc.ivShift = typeof spec.ivShift === 'number' ? spec.ivShift : -1.0;
    sc.spotMovePct = typeof spec.spotMove === 'number' ? spec.spotMove : 0.0;
    sc.evalTimePct = typeof spec.evalTimePct === 'number' ? spec.evalTimePct : 55;
    sc.evalTimestampEtMs = null;
    sc.heatmapMode = spec.heatmapMode || 'back';

    ensureStrikesVisibleRange();
    syncInputsFromState();
    recalculateAll();

    sc.isOpen = true;
    document.getElementById('modal-spread-calc')?.classList.remove('hidden');
    requestAnimationFrame(() => resizeCanvas());
  }

  function openSavedTrade(tradeOrId, ctx) {
    const effectiveCtx = ctx || (typeof sc.contextProvider === 'function' ? sc.contextProvider() : {});
    _seedContext(effectiveCtx);
    sc.isOpen = true;
    document.getElementById('modal-spread-calc')?.classList.remove('hidden');
    loadTradeIntoTracker(tradeOrId);
    requestAnimationFrame(() => resizeCanvas());
  }

  function init() {
    if (sc.initialized) return;
    const modal = document.getElementById('modal-spread-calc');
    if (!modal) return;
    sc.initialized = true;

    document.getElementById('sc-btn-close')?.addEventListener('click', (e) => {
      e.stopPropagation();
      close();
    });
    modal.addEventListener('click', (e) => {
      if (e.target === modal) {
        e.stopPropagation();
        close();
      }
    });
    document.addEventListener('keydown', (e) => {
      if (!sc.isOpen) return;
      if (e.key === 'Escape') {
        e.stopImmediatePropagation();
        close();
        return;
      }
      const histBox = document.getElementById('sc-trk-history-box');
      const isHistOpen = Boolean(sc.activeTrade && histBox && !histBox.classList.contains('hidden'));
      const isField = Boolean(e.target && (/^(INPUT|TEXTAREA|SELECT)$/i.test(e.target.tagName) || e.target.isContentEditable));
      const hasMod = Boolean(e.altKey || e.ctrlKey || e.metaKey);
      if (!isField && !hasMod) {
        if (sc.returnToPopover === 'trade_book' && sc.activeTrade) {
          if (e.key === 'ArrowLeft') {
            e.preventDefault();
            stepActiveTrade(-1);
            return;
          }
          if (e.key === 'ArrowRight') {
            e.preventDefault();
            stepActiveTrade(1);
            return;
          }
        }
        if (isHistOpen) {
          if (e.key === 'ArrowUp') {
            e.preventDefault();
            stepHistorySnapshot(1);
          } else if (e.key === 'ArrowDown') {
            e.preventDefault();
            stepHistorySnapshot(-1);
          }
        }
      }
    });

    document.querySelectorAll('.sc-preset-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (sc.activeTrade) exitTrackingMode(true);
        applyPreset(btn.dataset.scPreset);
        syncInputsFromState();
        recalculateAll();
      });
    });

    const onExpChange = () => {
      if (sc.activeTrade) exitTrackingMode(true);
      const prevFront = sc.frontKey;
      const prevBack = sc.backKey;
      sc.frontKey = document.getElementById('sc-select-front-exp')?.value || sc.frontKey;
      sc.backKey = document.getElementById('sc-select-back-exp')?.value || sc.backKey;
      const fExp = _getExpByKey(sc.frontKey);
      const bExp = _getExpByKey(sc.backKey);
      sc.evalTimestampEtMs = null;
      sc.defaultFrontCrush = _estimateDefaultFrontCrush(fExp, bExp);
      sc.frontIvShift = sc.defaultFrontCrush;
      if (sc.strikeInputMode === 'delta') {
        sc.shortDTE = +((fExp && fExp.dteFrac) || sc.shortDTE).toFixed(2);
        sc.longDTE = +((bExp && bExp.dteFrac) || sc.longDTE).toFixed(2);
        _reapplyAllTargetDeltas({ updateDom: false });
        if (sc.mode === 'custom') renderCustomLegsUI();
      } else if (sc.mode === 'custom') {
        sc.shortDTE = +((fExp && fExp.dteFrac) || sc.shortDTE).toFixed(2);
        sc.longDTE = +((bExp && bExp.dteFrac) || sc.longDTE).toFixed(2);
        sc.customLegs.forEach((leg) => {
          const expChanged = (leg.bucket === 'back' && sc.backKey !== prevBack) || (leg.bucket !== 'back' && sc.frontKey !== prevFront);
          if (expChanged) {
            const targetExp = leg.bucket === 'back' ? bExp : fExp;
            if (targetExp) {
              const atmBase = Number(targetExp.atm_iv || targetExp.atm_iv_var || leg.iv || 18);
              const d = bsm(sc.spot, leg.strike, Math.max(0.25, targetExp.dteFrac) / 365.0, RISK_FREE_RATE, DIV_YIELD, atmBase / 100.0, leg.type).delta;
              leg.iv = _legInfoForDelta(targetExp, leg.type, Math.abs(d)).iv;
              leg.override = null;
            }
          }
        });
        renderCustomLegsUI();
      } else {
        applyPreset(sc.activePreset || 'atm_call_cal');
      }
      syncInputsFromState();
      recalculateAll();
    };
    document.getElementById('sc-select-front-exp')?.addEventListener('change', onExpChange);
    document.getElementById('sc-select-back-exp')?.addEventListener('change', onExpChange);

    document.getElementById('sc-btn-input-strike')?.addEventListener('click', () => {
      if (sc.strikeInputMode === 'strike') return;
      sc.strikeInputMode = 'strike';
      if (sc.mode === 'custom') renderCustomLegsUI();
      syncInputsFromState();
      recalculateAll();
    });
    document.getElementById('sc-btn-input-delta')?.addEventListener('click', () => {
      if (sc.strikeInputMode === 'delta') return;
      _syncTargetDeltasFromCurrentStrikes();
      sc.strikeInputMode = 'delta';
      if (sc.mode === 'custom') renderCustomLegsUI();
      syncInputsFromState();
      recalculateAll();
    });

    const setSingleOptionType = (nextType) => {
      const changed = sc.type !== nextType;
      if (changed) {
        sc.shortOverride = null;
        sc.longOverride = null;
        document.getElementById('sc-fetch-status')?.classList.add('hidden');
      }
      sc.mode = 'single';
      sc.type = nextType;
      sc.activePreset = '';
      if (changed && sc.strikeInputMode === 'delta') {
        _reapplyAllTargetDeltas({ updateDom: true });
      }
      syncInputsFromState();
      recalculateAll();
    };
    document.getElementById('sc-btn-type-call')?.addEventListener('click', () => setSingleOptionType('call'));
    document.getElementById('sc-btn-type-put')?.addEventListener('click', () => setSingleOptionType('put'));
    document.getElementById('sc-btn-type-double')?.addEventListener('click', () => {
      sc.mode = 'double'; sc.activePreset = '';
      syncInputsFromState(); recalculateAll();
    });
    document.getElementById('sc-btn-type-custom')?.addEventListener('click', () => {
      if (sc.mode !== 'custom') {
        sc.customLegs = getActiveLegs().map((l, idx) => ({
          id: `c${idx + 1}`,
          side: l.side,
          ratio: l.ratio || 1,
          bucket: l.bucket,
          type: l.type,
          strike: l.strike,
          targetDelta: _currentBsmDeltaPts(l.strike, l.dte, l.iv, l.type, _getExpByKey(l.bucket === 'back' ? sc.backKey : sc.frontKey)),
          iv: l.iv,
          override: l.override,
        }));
      }
      sc.mode = 'custom';
      sc.activePreset = '';
      renderCustomLegsUI();
      syncInputsFromState();
      recalculateAll();
    });
    document.getElementById('sc-btn-add-leg')?.addEventListener('click', () => {
      if (sc.customLegs.length >= 4) return;
      const last = sc.customLegs[sc.customLegs.length - 1];
      const step = _strikeStep(_getExpByKey(sc.frontKey));
      const newStrike = last ? last.strike + step : _snapStrike(sc.spot, step);
      const newType = last ? last.type : 'call';
      const newBucket = last ? last.bucket : 'front';
      const newIv = last ? last.iv : 18.0;
      const newDte = newBucket === 'back' ? sc.longDTE : sc.shortDTE;
      const newExp = _getExpByKey(newBucket === 'back' ? sc.backKey : sc.frontKey);
      sc.customLegs.push({
        id: `c${Date.now().toString(36).slice(-4)}`,
        side: last ? -last.side : 1,
        ratio: 1,
        bucket: newBucket,
        type: newType,
        strike: newStrike,
        targetDelta: _currentBsmDeltaPts(newStrike, newDte, newIv, newType, newExp),
        iv: newIv,
        override: null,
      });
      renderCustomLegsUI();
      recalculateAll();
    });
    document.getElementById('sc-btn-flip-legs')?.addEventListener('click', () => {
      sc.customLegs.forEach((l) => { l.side = l.side < 0 ? 1 : -1; });
      renderCustomLegsUI();
      recalculateAll();
    });

    document.querySelectorAll('.sc-scen-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const c = SCEN_PRESETS[btn.dataset.scScen];
        if (!c) return;
        const betaActive = Boolean(sc.spotVolBetaEnabled && sc.spotVolBeta > 0.01);
        const spec = betaActive ? c.beta : c.noBeta;
        sc.spotMovePct = c.spotMove;
        sc.frontIvShift = +(Math.max(-20, Math.min(15, sc.defaultFrontCrush * spec.multFront + spec.addFront)).toFixed(1));
        sc.ivShift = spec.backIvShift;
        syncInputsFromState();
        recalculateAll();
      });
    });

    const setClockMode = (nextMode) => {
      const normalized = nextMode === 'cal' ? 'cal' : 'var';
      if (sc.clockMode === normalized) return;
      sc.clockMode = normalized;
      _populateExpiryDropdowns();
      if (sc.mode === 'custom') renderCustomLegsUI();
      syncInputsFromState();
      recalculateAll();
    };
    document.getElementById('sc-btn-clock-var')?.addEventListener('click', () => setClockMode('var'));
    document.getElementById('sc-btn-clock-cal')?.addEventListener('click', () => setClockMode('cal'));

    document.getElementById('sc-eval-milestones')?.addEventListener('click', (e) => {
      const btn = e.target && typeof e.target.closest === 'function' ? e.target.closest('button[data-sc-milestone-idx]') : null;
      if (!btn) return;
      const idx = parseInt(btn.dataset.scMilestoneIdx, 10);
      const m = Array.isArray(sc.evalMilestones) ? sc.evalMilestones[idx] : null;
      if (!m) return;
      sc.evalTimestampEtMs = m.etMs !== null ? m.etMs : null;
      sc.evalTimePct = m.pct;
      syncInputsFromState();
      recalculateAll();
    });

    document.getElementById('sc-btn-reset')?.addEventListener('click', () => {
      sc.spotMovePct = 0.0;
      sc.evalTimePct = 55;
      sc.evalTimestampEtMs = null;
      sc.frontIvShift = 0.0;
      sc.ivShift = 0.0;
      sc.spotVolBetaEnabled = true;
      sc.spotVolBeta = sc.defaultSpotVolBeta;
      sc.accFitStatus = '';
      syncInputsFromState();
      recalculateAll();
    });

    const strikeOrDeltaBindings = [
      ['sc-short-strike', 'shortStrike', 'short', () => _currentBsmDeltaPts(sc.shortStrike, sc.shortDTE, sc.shortIV, sc.type, _getExpByKey(sc.frontKey)), 'shortTargetDelta'],
      ['sc-long-strike', 'longStrike', 'long', () => _currentBsmDeltaPts(sc.longStrike, sc.longDTE, sc.longIV, sc.type, _getExpByKey(sc.backKey)), 'longTargetDelta'],
      ['sc-dbl-put-strike', 'dblPutStrike', 'dblPut', () => _currentBsmDeltaPts(sc.dblPutStrike, sc.shortDTE, sc.dblPutShortIV, 'put', _getExpByKey(sc.frontKey)), 'dblPutTargetDelta'],
      ['sc-dbl-call-strike', 'dblCallStrike', 'dblCall', () => _currentBsmDeltaPts(sc.dblCallStrike, sc.shortDTE, sc.dblCallShortIV, 'call', _getExpByKey(sc.frontKey)), 'dblCallTargetDelta'],
    ];
    strikeOrDeltaBindings.forEach(([id, strikeKey, role, calcDelta, deltaKey]) => {
      document.getElementById(id)?.addEventListener('input', (e) => {
        const val = parseFloat(e.target.value);
        if (isNaN(val)) return;
        if (sc.strikeInputMode === 'delta') {
          const absD = Math.abs(val);
          if (absD >= 1 && absD <= 99) {
            _applyTargetDeltaToLeg(role, absD, { updateDom: true });
            sc.activePreset = '';
            recalculateAll();
          }
        } else if (val >= 100) {
          sc[strikeKey] = val;
          sc[deltaKey] = calcDelta();
          sc.activePreset = '';
          recalculateAll();
        }
      });
    });

    const numBindings = [
      ['sc-input-spot', 'spot', 100],
      ['sc-input-qty', 'qty', 1],
      ['sc-short-iv', 'shortIV', 1],
      ['sc-short-dte', 'shortDTE', 0],
      ['sc-long-iv', 'longIV', 1],
      ['sc-long-dte', 'longDTE', 0.1],
      ['sc-dbl-put-siv', 'dblPutShortIV', 1],
      ['sc-dbl-put-liv', 'dblPutLongIV', 1],
      ['sc-dbl-call-siv', 'dblCallShortIV', 1],
      ['sc-dbl-call-liv', 'dblCallLongIV', 1],
    ];
    numBindings.forEach(([id, key, minVal]) => {
      document.getElementById(id)?.addEventListener('input', (e) => {
        const val = parseFloat(e.target.value);
        if (!isNaN(val) && val >= minVal) {
          sc[key] = val;
          if (key === 'spot' && sc.strikeInputMode === 'delta' && !sc.activeTrade) {
            _reapplyAllTargetDeltas({ updateDom: true });
            if (sc.mode === 'custom') renderCustomLegsUI();
          }
          if (key === 'shortDTE' || key === 'longDTE') {
            sc.evalTimestampEtMs = null;
          }
          if (key !== 'spot' && key !== 'qty') sc.activePreset = '';
          recalculateAll();
        }
      });
    });

    const midBindings = [
      ['sc-short-mid', 'shortOverride'],
      ['sc-long-mid', 'longOverride'],
      ['sc-dbl-put-smid', 'dblPutShortOverride'],
      ['sc-dbl-put-lmid', 'dblPutLongOverride'],
      ['sc-dbl-call-smid', 'dblCallShortOverride'],
      ['sc-dbl-call-lmid', 'dblCallLongOverride'],
    ];
    midBindings.forEach(([id, key]) => {
      document.getElementById(id)?.addEventListener('input', (e) => {
        const raw = e.target.value.trim();
        sc[key] = raw === '' ? null : Math.max(0, parseFloat(raw));
        recalculateAll();
      });
    });

    document.getElementById('sc-slider-spot-move')?.addEventListener('input', (e) => {
      sc.spotMovePct = parseFloat(e.target.value);
      recalculateAll();
    });
    document.getElementById('sc-slider-eval-time')?.addEventListener('input', (e) => {
      sc.evalTimePct = parseInt(e.target.value, 10);
      const anchorEtMs = _getAnchorEtMs();
      const hasFrontLegs = getActiveLegs().some((l) => l.bucket === 'front');
      const evalBaseDte = hasFrontLegs ? sc.shortDTE : sc.longDTE;
      const spanMs = Math.max(0, Number(evalBaseDte || 0) * 86400000);
      if (anchorEtMs !== null && spanMs > 0) {
        if (sc.evalTimePct <= 0) {
          sc.evalTimestampEtMs = anchorEtMs;
        } else if (sc.evalTimePct >= 100) {
          sc.evalTimestampEtMs = anchorEtMs + spanMs;
        } else {
          const rawMs = anchorEtMs + (sc.evalTimePct / 100) * spanMs;
          const snapStepMs = spanMs >= 12 * 3600000 ? 15 * 60000 : 5 * 60000;
          const snapped = Math.round(rawMs / snapStepMs) * snapStepMs;
          sc.evalTimestampEtMs = Math.max(anchorEtMs, Math.min(anchorEtMs + spanMs, snapped));
        }
      } else {
        sc.evalTimestampEtMs = null;
      }
      recalculateAll();
    });
    document.getElementById('sc-slider-front-iv')?.addEventListener('input', (e) => {
      sc.frontIvShift = parseFloat(e.target.value);
      recalculateAll();
    });
    document.getElementById('sc-slider-back-iv')?.addEventListener('input', (e) => {
      sc.ivShift = parseFloat(e.target.value);
      recalculateAll();
    });
    document.getElementById('sc-toggle-beta')?.addEventListener('change', (e) => {
      sc.spotVolBetaEnabled = e.target.checked;
      sc.accFitStatus = '';
      const wrap = document.getElementById('sc-beta-wrap');
      if (wrap) wrap.style.opacity = sc.spotVolBetaEnabled ? '1' : '0.4';
      recalculateAll();
    });
    document.getElementById('sc-slider-beta')?.addEventListener('input', (e) => {
      sc.spotVolBeta = parseFloat(e.target.value);
      sc.accFitStatus = '';
      recalculateAll();
    });

    document.getElementById('sc-slider-range')?.addEventListener('input', (e) => {
      sc.chartRangePct = clampChartRange(parseFloat(e.target.value));
      recalculateAll();
    });
    document.querySelectorAll('.sc-range-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        sc.chartRangePct = clampChartRange(parseFloat(btn.dataset.scRange));
        syncInputsFromState();
        recalculateAll();
      });
    });
    document.getElementById('sc-btn-range-fit')?.addEventListener('click', () => {
      sc.chartRangePct = computeFitRangePct();
      syncInputsFromState();
      recalculateAll();
    });

    document.querySelectorAll('.sc-hm-mode-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        sc.heatmapMode = btn.dataset.scHmMode || 'back';
        recalculateAll();
      });
    });

    document.getElementById('sc-btn-fetch-mids')?.addEventListener('click', fetchLiveMids);
    document.getElementById('sc-btn-save-trade')?.addEventListener('click', openSaveDrawer);
    document.getElementById('sc-btn-cancel-save')?.addEventListener('click', () => {
      document.getElementById('sc-save-drawer')?.classList.add('hidden');
    });
    document.getElementById('sc-btn-confirm-save')?.addEventListener('click', confirmSaveTrade);

    document.getElementById('sc-btn-stage-tws')?.addEventListener('click', openTwsStageDrawer);
    document.querySelectorAll('.sc-tws-sym-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextSym = btn.dataset.scTwsSym === 'XSP' ? 'XSP' : 'SPX';
        if (sc.twsUnderlying !== nextSym) {
          sc.twsUnderlying = nextSym;
          sc.twsXspStrikeOverrides = {};
          renderTwsDrawerContents(true);
        }
      });
    });
    document.getElementById('sc-btn-cancel-tws')?.addEventListener('click', () => {
      document.getElementById('sc-tws-drawer')?.classList.add('hidden');
    });
    document.getElementById('sc-btn-confirm-tws')?.addEventListener('click', confirmStageTwsOrder);
    document.getElementById('sc-tws-limit-price')?.addEventListener('input', updateTwsPriceHint);
    document.getElementById('sc-tws-qty')?.addEventListener('input', updateTwsPriceHint);
    document.getElementById('sc-tws-tif')?.addEventListener('change', updateTwsPriceHint);

    document.getElementById('sc-btn-trk-mark')?.addEventListener('click', () => refreshTradeMark(sc.activeTradeId));
    document.getElementById('sc-btn-trk-edit')?.addEventListener('click', openEditEntryBox);
    document.getElementById('sc-btn-trk-cancel-edit')?.addEventListener('click', () => {
      document.getElementById('sc-trk-edit-box')?.classList.add('hidden');
    });
    document.getElementById('sc-btn-trk-save-edit')?.addEventListener('click', saveEntryFillEdits);
    document.getElementById('sc-btn-trk-close')?.addEventListener('click', handleCloseOrReopenClick);
    document.getElementById('sc-btn-trk-cancel-close')?.addEventListener('click', () => {
      document.getElementById('sc-trk-close-box')?.classList.add('hidden');
    });
    document.getElementById('sc-btn-trk-confirm-close')?.addEventListener('click', confirmCloseTrade);
    document.getElementById('sc-btn-trk-history')?.addEventListener('click', () => {
      const box = document.getElementById('sc-trk-history-box');
      if (!box) return;
      const isNowHidden = box.classList.toggle('hidden');
      if (isNowHidden && sc.activeHistorySnapIdx !== null) {
        exitHistoryReplay();
      } else if (!isNowHidden) {
        if (sc.histTab === 'accuracy') _renderAccuracyPanel();
        else if (sc.histTab === 'attribution') _renderAttributionPanel();
      }
    });
    document.getElementById('sc-btn-hist-tab-checkins')?.addEventListener('click', () => {
      sc.histTab = 'checkins';
      _syncHistoryTabs();
      _scrollActiveHistoryRowIntoView(sc.activeHistorySnapIdx);
    });
    document.getElementById('sc-btn-hist-tab-accuracy')?.addEventListener('click', () => {
      sc.histTab = 'accuracy';
      _renderAccuracyPanel();
      _scrollActiveHistoryRowIntoView(sc.activeHistorySnapIdx);
    });
    document.getElementById('sc-btn-hist-tab-attribution')?.addEventListener('click', () => {
      sc.histTab = 'attribution';
      _renderAttributionPanel();
      _scrollActiveHistoryRowIntoView(sc.activeHistorySnapIdx);
    });
    document.getElementById('sc-btn-attr-mode-cum')?.addEventListener('click', () => {
      sc.attrMode = 'cum';
      _renderAttributionPanel();
      _scrollActiveHistoryRowIntoView(sc.activeHistorySnapIdx);
    });
    document.getElementById('sc-btn-attr-mode-step')?.addEventListener('click', () => {
      sc.attrMode = 'step';
      _renderAttributionPanel();
      _scrollActiveHistoryRowIntoView(sc.activeHistorySnapIdx);
    });
    document.getElementById('sc-btn-attr-vol-total')?.addEventListener('click', () => {
      sc.attrVolMode = 'total';
      _renderAttributionPanel();
      _scrollActiveHistoryRowIntoView(sc.activeHistorySnapIdx);
    });
    document.getElementById('sc-btn-attr-vol-beta')?.addEventListener('click', () => {
      sc.attrVolMode = 'beta';
      _renderAttributionPanel();
      _scrollActiveHistoryRowIntoView(sc.activeHistorySnapIdx);
    });
    document.getElementById('sc-attr-tbody')?.addEventListener('click', (e) => {
      const snapTr = e.target && typeof e.target.closest === 'function' ? e.target.closest('tr[data-snap-idx]') : null;
      if (!snapTr) return;
      const idx = Number(snapTr.getAttribute('data-snap-idx'));
      if (!Number.isInteger(idx)) return;
      if (idx === sc.activeHistorySnapIdx) exitHistoryReplay();
      else loadHistorySnapshotIntoCalc(idx);
    });
    document.getElementById('sc-btn-acc-scope-trade')?.addEventListener('click', () => {
      sc.accScope = 'trade';
      sc.accFitStatus = '';
      _renderAccuracyPanel();
      _scrollActiveHistoryRowIntoView(sc.activeHistorySnapIdx);
    });
    document.getElementById('sc-btn-acc-scope-all')?.addEventListener('click', () => {
      sc.accScope = 'all';
      sc.accFitStatus = '';
      _renderAccuracyPanel();
      _scrollActiveHistoryRowIntoView(sc.activeHistorySnapIdx);
    });
    document.getElementById('sc-btn-acc-mode-entry')?.addEventListener('click', () => {
      sc.accMode = 'entry';
      sc.accFitStatus = '';
      _renderAccuracyPanel();
      _scrollActiveHistoryRowIntoView(sc.activeHistorySnapIdx);
    });
    document.getElementById('sc-btn-acc-mode-step')?.addEventListener('click', () => {
      sc.accMode = 'step';
      sc.accFitStatus = '';
      _renderAccuracyPanel();
      _scrollActiveHistoryRowIntoView(sc.activeHistorySnapIdx);
    });
    document.getElementById('sc-btn-acc-fit-beta')?.addEventListener('click', _fitBetaToHistory);
    document.getElementById('sc-acc-tbody')?.addEventListener('click', (e) => {
      const tradeTr = e.target && typeof e.target.closest === 'function' ? e.target.closest('tr[data-acc-trade-id]') : null;
      if (tradeTr) {
        const tid = tradeTr.getAttribute('data-acc-trade-id');
        if (tid) loadTradeIntoTracker(tid);
        return;
      }
      const snapTr = e.target && typeof e.target.closest === 'function' ? e.target.closest('tr[data-snap-idx]') : null;
      if (!snapTr) return;
      const idx = Number(snapTr.getAttribute('data-snap-idx'));
      if (!Number.isInteger(idx)) return;
      if (idx === sc.activeHistorySnapIdx) exitHistoryReplay();
      else loadHistorySnapshotIntoCalc(idx);
    });
    const accCanvas = document.getElementById('sc-acc-canvas');
    if (accCanvas) {
      accCanvas.addEventListener('mousemove', (e) => _handleAccCanvasPointer(e.clientX));
      accCanvas.addEventListener('mouseleave', _hideAccTooltip);
      accCanvas.addEventListener('touchstart', (e) => { if (e.touches.length > 0) _handleAccCanvasPointer(e.touches[0].clientX); }, { passive: true });
      accCanvas.addEventListener('touchmove', (e) => { if (e.touches.length > 0) _handleAccCanvasPointer(e.touches[0].clientX); }, { passive: true });
      accCanvas.addEventListener('touchend', _hideAccTooltip);
    }
    document.getElementById('sc-btn-toggle-trail')?.addEventListener('click', () => {
      sc.showPayoffTrail = !sc.showPayoffTrail;
      recalculateAll();
    });
    document.getElementById('sc-btn-trk-hist-prev')?.addEventListener('click', () => stepHistorySnapshot(-1));
    document.getElementById('sc-btn-trk-hist-next')?.addEventListener('click', () => stepHistorySnapshot(1));
    document.getElementById('sc-btn-trk-hist-live')?.addEventListener('click', exitHistoryReplay);
    document.getElementById('sc-trk-history-tbody')?.addEventListener('click', (e) => {
      const delBtn = e.target && typeof e.target.closest === 'function' ? e.target.closest('button[data-del-snap-idx]') : null;
      if (delBtn) {
        e.stopPropagation();
        const delIdx = Number(delBtn.getAttribute('data-del-snap-idx'));
        const delTs = delBtn.getAttribute('data-del-snap-ts') || '';
        if (Number.isInteger(delIdx)) {
          deleteHistorySnapshot(delIdx, delTs, delBtn);
        }
        return;
      }
      const tr = e.target && typeof e.target.closest === 'function' ? e.target.closest('tr[data-snap-idx]') : null;
      if (!tr) return;
      const idx = Number(tr.getAttribute('data-snap-idx'));
      if (!Number.isInteger(idx)) return;
      if (idx === sc.activeHistorySnapIdx) {
        exitHistoryReplay();
      } else {
        loadHistorySnapshotIntoCalc(idx);
      }
    });
    document.getElementById('sc-btn-trk-exit')?.addEventListener('click', () => exitTrackingMode(false));

    if (_tb()) {
      _tb().registerCalculator('calendar_diagonal', (trade) => {
        const baseCtx = typeof sc.contextProvider === 'function' ? sc.contextProvider() : {};
        openSavedTrade(trade, { ...baseCtx, fromTradeBook: true });
      });
    }
    window.addEventListener('overvix:trades-changed', (ev) => {
      if (!sc.activeTradeId) return;
      const list = (ev.detail && ev.detail.trades) || [];
      const found = list.find((t) => t.id === sc.activeTradeId);
      if (!found) {
        exitTrackingMode(!sc.isOpen);
      } else {
        sc.activeTrade = found;
        sc.lockedEntryDebitPts = Number(found.entry_debit_pts);
        if (sc.isOpen) _refreshTrackerBanner();
      }
    });

    const canvas = document.getElementById('sc-payoff-canvas');
    if (canvas) {
      canvas.addEventListener('mousemove', (e) => handleCanvasPointer(e.clientX));
      canvas.addEventListener('mouseleave', hideTooltip);
      canvas.addEventListener('touchstart', (e) => { if (e.touches.length > 0) handleCanvasPointer(e.touches[0].clientX); }, { passive: true });
      canvas.addEventListener('touchmove', (e) => { if (e.touches.length > 0) handleCanvasPointer(e.touches[0].clientX); }, { passive: true });
      canvas.addEventListener('touchend', hideTooltip);
      canvas.addEventListener('wheel', (e) => {
        if (!sc.isOpen) return;
        e.preventDefault();
        const delta = e.deltaY > 0 ? 0.5 : -0.5;
        const next = clampChartRange(sc.chartRangePct + delta);
        if (next !== sc.chartRangePct) {
          sc.chartRangePct = next;
          syncInputsFromState();
          recalculateAll();
          handleCanvasPointer(e.clientX);
        }
      }, { passive: false });
      canvas.addEventListener('dblclick', () => {
        if (!sc.isOpen) return;
        sc.chartRangePct = CHART_RANGE_DEFAULT;
        syncInputsFromState();
        recalculateAll();
      });
    }

    const container = document.getElementById('sc-chart-container');
    if (container && typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => {
        if (sc.isOpen) resizeCanvas();
      });
      ro.observe(container);
    }
    window.addEventListener('resize', () => {
      if (sc.isOpen) {
        resizeCanvas();
        if (sc.histTab === 'accuracy' && sc.accScope === 'trade') _resizeAccuracyCanvas();
      }
    });
  }

  window.OvervixSpreadCalc = {
    init,
    open,
    close,
    openSavedTrade,
    openPlaybookTrade,
    openRotationTrade,
    canOpenPlaybookTrade,
    setContextProvider,
  };
})();
