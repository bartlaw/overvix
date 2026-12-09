/* SPX Calendar & Diagonal Scenario Calculator (Live Overvix Integration) */
(function () {
  const RISK_FREE_RATE = 0.045;
  const DIV_YIELD = 0.013;
  const MULTIPLIER = 100;

  const SCEN_PRESETS = {
    pin:        { spotMove: 0.0,  backIvShift: -1.0, multFront: 1.0 },
    cool:       { spotMove: 1.2,  backIvShift: -2.0, multFront: 1.1 },
    hot:        { spotMove: -1.2, backIvShift: 2.0,  multFront: 0.5 },
    goldilocks: { spotMove: 2.2,  backIvShift: -3.0, multFront: 1.2 },
    shock:      { spotMove: -2.5, backIvShift: 5.5,  multFront: -0.25 },
  };

  const HM_SPOT_MOVES = [-2.5, -1.5, -1.0, -0.5, 0.0, 0.5, 1.0, 1.5, 2.5];
  const HM_IV_SHIFTS = [-5.0, -3.0, -1.5, 0.0, 2.0, 4.0, 8.0];

  const sc = {
    initialized: false,
    isOpen: false,
    expirations: [], // [{ key, exp, iso_date, dte_days, dteFrac, trading_class, settlement, atm_iv, atm_iv_var, base_iv_var, fiv_var, atm_strike, mid, catalyst, events }]
    skewByKey: {},   // key ("YYYYMMDD_TC") -> smile object from optTsSelectedSlots
    frontKey: '',
    backKey: '',
    activePreset: 'atm_call_cal',
    mode: 'single',  // 'single' | 'double'
    type: 'call',    // 'call' | 'put'
    spot: 7220.0,
    qty: 1,
    // Single Spread
    shortStrike: 7220,
    shortIV: 22.0,
    shortDTE: 1.4,
    shortOverride: null,
    longStrike: 7220,
    longIV: 18.5,
    longDTE: 13.4,
    longOverride: null,
    // Double Calendar
    dblPutStrike: 7100,
    dblPutShortIV: 25.0,
    dblPutLongIV: 21.0,
    dblPutShortOverride: null,
    dblPutLongOverride: null,
    dblCallStrike: 7325,
    dblCallShortIV: 20.0,
    dblCallLongIV: 17.5,
    dblCallShortOverride: null,
    dblCallLongOverride: null,
    // Scenario Controls
    spotMovePct: 0.0,
    evalTimePct: 55,
    defaultFrontCrush: -3.0,
    frontIvShift: -3.0,
    ivShift: -1.0,
    spotVolBetaEnabled: true,
    spotVolBeta: 1.5,
  };

  let chartData = null;
  let hoverIdx = null;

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

  function _expKey(p) {
    return `${p.exp}_${(p.trading_class || 'SPXW').toUpperCase()}`;
  }

  function _getExpByKey(key) {
    return sc.expirations.find((e) => e.key === key) || sc.expirations[0] || null;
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

    const fAtm = _legInfoForExpiry(frontExp, 'atm');
    const bAtm = _legInfoForExpiry(backExp, 'atm');
    const fC25 = _legInfoForExpiry(frontExp, 'call25');
    const bC25 = _legInfoForExpiry(backExp, 'call25');
    const fP25 = _legInfoForExpiry(frontExp, 'put25');
    const bP25 = _legInfoForExpiry(backExp, 'put25');

    if (presetId === 'double_cal_25d') {
      sc.mode = 'double';
      sc.dblPutStrike = fP25.strike;
      sc.dblPutShortIV = fP25.iv;
      sc.dblPutLongIV = bP25.iv;
      sc.dblPutShortOverride = fP25.mid;
      sc.dblPutLongOverride = (bP25.strike === fP25.strike) ? bP25.mid : null;

      sc.dblCallStrike = fC25.strike;
      sc.dblCallShortIV = fC25.iv;
      sc.dblCallLongIV = bC25.iv;
      sc.dblCallShortOverride = fC25.mid;
      sc.dblCallLongOverride = (bC25.strike === fC25.strike) ? bC25.mid : null;
    } else if (presetId === 'upside_call_cal') {
      sc.mode = 'single';
      sc.type = 'call';
      sc.shortStrike = fC25.strike;
      sc.shortIV = fC25.iv;
      sc.shortOverride = fC25.mid;
      sc.longStrike = fC25.strike;
      sc.longIV = (bC25.strike === fC25.strike) ? bC25.iv : bAtm.iv;
      sc.longOverride = (bC25.strike === fC25.strike) ? bC25.mid : null;
    } else if (presetId === 'atm_call_diag') {
      sc.mode = 'single';
      sc.type = 'call';
      sc.shortStrike = fAtm.strike;
      sc.shortIV = fAtm.iv;
      sc.shortOverride = fAtm.mid;
      sc.longStrike = bAtm.strike !== fAtm.strike ? bAtm.strike : fAtm.strike + _strikeStep(backExp);
      sc.longIV = bAtm.iv;
      sc.longOverride = (bAtm.strike === sc.longStrike) ? bAtm.mid : null;
    } else if (presetId === 'put_25d_diag') {
      sc.mode = 'single';
      sc.type = 'put';
      sc.shortStrike = fP25.strike;
      sc.shortIV = fP25.iv;
      sc.shortOverride = fP25.mid;
      sc.longStrike = bP25.strike;
      sc.longIV = bP25.iv;
      sc.longOverride = bP25.mid;
    } else {
      // 'atm_call_cal'
      sc.mode = 'single';
      sc.type = 'call';
      sc.shortStrike = fAtm.strike;
      sc.shortIV = fAtm.iv;
      sc.shortOverride = fAtm.mid;
      sc.longStrike = fAtm.strike;
      sc.longIV = (bAtm.strike === fAtm.strike) ? bAtm.iv : +Number(backExp.atm_iv || bAtm.iv).toFixed(1);
      sc.longOverride = (bAtm.strike === fAtm.strike) ? bAtm.mid : null;
    }
  }

  function getActiveLegs() {
    if (sc.mode === 'double') {
      return [
        { id: 'putShort',  side: -1, bucket: 'front', type: 'put',  strike: sc.dblPutStrike,  iv: sc.dblPutShortIV,  dte: sc.shortDTE, override: sc.dblPutShortOverride },
        { id: 'putLong',   side:  1, bucket: 'back',  type: 'put',  strike: sc.dblPutStrike,  iv: sc.dblPutLongIV,   dte: sc.longDTE,  override: sc.dblPutLongOverride },
        { id: 'callShort', side: -1, bucket: 'front', type: 'call', strike: sc.dblCallStrike, iv: sc.dblCallShortIV, dte: sc.shortDTE, override: sc.dblCallShortOverride },
        { id: 'callLong',  side:  1, bucket: 'back',  type: 'call', strike: sc.dblCallStrike, iv: sc.dblCallLongIV,  dte: sc.longDTE,  override: sc.dblCallLongOverride },
      ];
    }
    return [
      { id: 'shortA', side: -1, bucket: 'front', type: sc.type, strike: sc.shortStrike, iv: sc.shortIV, dte: sc.shortDTE, override: sc.shortOverride },
      { id: 'longB',  side:  1, bucket: 'back',  type: sc.type, strike: sc.longStrike,  iv: sc.longIV,  dte: sc.longDTE,  override: sc.longOverride },
    ];
  }

  function evaluateSpreadPnL(evalSpot, elapsedDays, frontIvShiftPts, backIvShiftPts, useSpotVolBeta, entryDebitPts) {
    const legs = getActiveLegs();
    const spotMovePct = ((evalSpot - sc.spot) / sc.spot) * 100;
    const betaAdj = useSpotVolBeta ? (-spotMovePct * sc.spotVolBeta) : 0;

    let spreadValPts = 0;
    let frontIvSum = 0;
    let frontCount = 0;
    let backIvSum = 0;
    let backCount = 0;

    for (let i = 0; i < legs.length; i++) {
      const leg = legs[i];
      const remDTE = Math.max(0, leg.dte - elapsedDays);
      const shift = leg.bucket === 'front' ? frontIvShiftPts : backIvShiftPts;
      const effIVPct = Math.max(1.0, leg.iv + shift + betaAdj);
      const res = bsm(evalSpot, leg.strike, remDTE / 365.0, RISK_FREE_RATE, DIV_YIELD, effIVPct / 100.0, leg.type);
      spreadValPts += leg.side * res.price;
      if (leg.bucket === 'front') { frontIvSum += effIVPct; frontCount++; }
      else { backIvSum += effIVPct; backCount++; }
    }

    const pnlPts = spreadValPts - entryDebitPts;
    const pnlDollar = pnlPts * MULTIPLIER * sc.qty;
    return {
      spreadValPts,
      pnlPts,
      pnlDollar,
      effFrontIVPct: frontCount > 0 ? frontIvSum / frontCount : 0,
      effBackIVPct: backCount > 0 ? backIvSum / backCount : 0,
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

  function syncInputsFromState() {
    _setVal('sc-input-spot', sc.spot);
    _setVal('sc-input-qty', sc.qty);
    _setVal('sc-select-front-exp', sc.frontKey);
    _setVal('sc-select-back-exp', sc.backKey);

    _setVal('sc-short-strike', sc.shortStrike);
    _setVal('sc-short-iv', sc.shortIV);
    _setVal('sc-short-dte', sc.shortDTE);
    _setVal('sc-short-mid', sc.shortOverride !== null ? sc.shortOverride : '');
    _setVal('sc-long-strike', sc.longStrike);
    _setVal('sc-long-iv', sc.longIV);
    _setVal('sc-long-dte', sc.longDTE);
    _setVal('sc-long-mid', sc.longOverride !== null ? sc.longOverride : '');

    _setVal('sc-dbl-put-strike', sc.dblPutStrike);
    _setVal('sc-dbl-put-siv', sc.dblPutShortIV);
    _setVal('sc-dbl-put-liv', sc.dblPutLongIV);
    _setVal('sc-dbl-put-smid', sc.dblPutShortOverride !== null ? sc.dblPutShortOverride : '');
    _setVal('sc-dbl-put-lmid', sc.dblPutLongOverride !== null ? sc.dblPutLongOverride : '');
    _setVal('sc-dbl-call-strike', sc.dblCallStrike);
    _setVal('sc-dbl-call-siv', sc.dblCallShortIV);
    _setVal('sc-dbl-call-liv', sc.dblCallLongIV);
    _setVal('sc-dbl-call-smid', sc.dblCallShortOverride !== null ? sc.dblCallShortOverride : '');
    _setVal('sc-dbl-call-lmid', sc.dblCallLongOverride !== null ? sc.dblCallLongOverride : '');

    const isDouble = sc.mode === 'double';
    document.getElementById('sc-single-legs-wrap')?.classList.toggle('hidden', isDouble);
    document.getElementById('sc-double-legs-wrap')?.classList.toggle('hidden', !isDouble);

    const btnC = document.getElementById('sc-btn-type-call');
    const btnP = document.getElementById('sc-btn-type-put');
    const btnD = document.getElementById('sc-btn-type-double');
    const baseBtn = 'px-2 py-0.5 rounded-md text-[11px] font-semibold transition-all cursor-pointer';
    if (btnC) btnC.className = (!isDouble && sc.type === 'call') ? `${baseBtn} bg-emerald-500/20 text-emerald-300 border border-emerald-500/40` : `${baseBtn} text-slate-400 hover:text-white border border-transparent`;
    if (btnP) btnP.className = (!isDouble && sc.type === 'put') ? `${baseBtn} bg-rose-500/20 text-rose-300 border border-rose-500/40` : `${baseBtn} text-slate-400 hover:text-white border border-transparent`;
    if (btnD) btnD.className = isDouble ? `${baseBtn} bg-cyan-500/20 text-cyan-300 border border-cyan-500/40` : `${baseBtn} text-slate-400 hover:text-white border border-transparent`;

    document.querySelectorAll('.sc-preset-btn').forEach((btn) => {
      btn.className = (btn.dataset.scPreset === sc.activePreset)
        ? 'sc-preset-btn px-2 py-1 rounded-lg text-[11px] font-semibold bg-cyan-500/20 text-cyan-300 border border-cyan-400/50 transition-all cursor-pointer'
        : 'sc-preset-btn px-2 py-1 rounded-lg text-[11px] font-medium bg-[#0b0f19] text-slate-300 border border-slate-700/80 hover:border-slate-500 transition-all cursor-pointer';
    });

    _setVal('sc-slider-spot-move', sc.spotMovePct);
    _setVal('sc-slider-eval-time', sc.evalTimePct);
    _setVal('sc-slider-front-iv', sc.frontIvShift);
    _setVal('sc-slider-back-iv', sc.ivShift);
    const betaChk = document.getElementById('sc-toggle-beta');
    if (betaChk) betaChk.checked = sc.spotVolBetaEnabled;
    _setVal('sc-slider-beta', sc.spotVolBeta);
    const betaWrap = document.getElementById('sc-beta-wrap');
    if (betaWrap) betaWrap.style.opacity = sc.spotVolBetaEnabled ? '1' : '0.4';
  }

  function recalculateAll() {
    if (!sc.expirations.length && sc.spot <= 0) return;
    const legs = getActiveLegs();
    const bsmById = {};
    const entryPriceById = {};

    let netDebitPts = 0;
    let netDelta = 0;
    let netGamma = 0;
    let netThetaDollar = 0;
    let netVegaDollar = 0;
    let netVanna = 0;

    legs.forEach((leg) => {
      const res = bsm(sc.spot, leg.strike, leg.dte / 365.0, RISK_FREE_RATE, DIV_YIELD, leg.iv / 100.0, leg.type);
      bsmById[leg.id] = res;
      const entryPx = (leg.override !== null && !isNaN(leg.override)) ? leg.override : res.price;
      entryPriceById[leg.id] = entryPx;
      netDebitPts += leg.side * entryPx;
      netDelta += leg.side * res.delta * sc.qty;
      netGamma += leg.side * res.gamma * sc.qty;
      netThetaDollar += leg.side * res.theta * MULTIPLIER * sc.qty;
      netVegaDollar += leg.side * res.vega * MULTIPLIER * sc.qty;
      netVanna += leg.side * res.vanna * sc.qty;
    });

    const netDebitDollar = netDebitPts * MULTIPLIER * sc.qty;
    const frontExp = _getExpByKey(sc.frontKey);
    const backExp = _getExpByKey(sc.backKey);
    const frontLbl = frontExp ? `${frontExp.dte_days}D ${frontExp.iso_date.slice(5)}` : `${Math.round(sc.shortDTE)}D`;
    const backLbl = backExp ? `${backExp.dte_days}D ${backExp.iso_date.slice(5)}` : `${Math.round(sc.longDTE)}D`;
    const catTag = (frontExp && frontExp.catalyst) ? `${frontExp.catalyst} ` : '';

    _setText('sc-header-spot', sc.spot.toFixed(2));
    _setText('sc-header-expiry-badge', `${catTag}${frontLbl} vs ${backLbl}`);
    _setText('sc-leg-a-title', frontExp ? `${frontExp.iso_date} (${frontExp.dte_days}D ${frontExp.trading_class}${frontExp.catalyst ? ' · ' + frontExp.catalyst : ''})` : `${Math.round(sc.shortDTE)}D`);
    _setText('sc-leg-b-title', backExp ? `${backExp.iso_date} (${backExp.dte_days}D ${backExp.trading_class}${backExp.catalyst ? ' · ' + backExp.catalyst : ''})` : `${Math.round(sc.longDTE)}D`);
    _setText('sc-dbl-put-title', `${frontLbl} / ${backLbl}`);
    _setText('sc-dbl-call-title', `${frontLbl} / ${backLbl}`);
    _setText('sc-scenario-title', catTag ? `Post-${catTag.trim()} Scenario Engine` : 'Scenario Engine');
    _setText('sc-back-iv-lbl', `Back ${Math.round(sc.longDTE)}DTE IV Shift (Δ IV)`);
    _setText('sc-tt-back-lbl', sc.mode === 'double' ? `Avg Back ${Math.round(sc.longDTE)}D IV:` : `Eff. Back ${Math.round(sc.longDTE)}D IV:`);

    if (sc.mode === 'double') {
      _setText('sc-header-summary', `Double Cal (${sc.dblPutStrike}P + ${sc.dblCallStrike}C)`);
      const putDeb = entryPriceById.putLong - entryPriceById.putShort;
      const callDeb = entryPriceById.callLong - entryPriceById.callShort;
      _setText('sc-dbl-put-theo', `Debit: $${putDeb.toFixed(2)}`);
      _setText('sc-dbl-call-theo', `Debit: $${callDeb.toFixed(2)}`);
    } else {
      const sfx = sc.type === 'call' ? 'C' : 'P';
      const kind = sc.shortStrike === sc.longStrike ? 'Calendar' : 'Diagonal';
      _setText('sc-header-summary', `${sc.type.toUpperCase()} ${kind} (${sc.shortStrike}${sfx} / ${sc.longStrike}${sfx})`);
      _setText('sc-leg-a-theo', `Theo: $${bsmById.shortA.price.toFixed(2)}`);
      _setText('sc-leg-b-theo', `Theo: $${bsmById.longB.price.toFixed(2)}`);
    }

    // Build payoff curves
    const elapsedDays = (sc.evalTimePct / 100) * sc.shortDTE;
    const steps = 140;
    const minPct = -3.5;
    const maxPct = 3.5;
    const spots = [];
    const pcts = [];
    const evalCurve = [];
    const baseCurve = [];
    const nowCurve = [];
    const effFrontIVs = [];
    const effBackIVs = [];

    let maxProfitDollar = -Infinity;
    let maxProfitPts = -Infinity;

    for (let i = 0; i <= steps; i++) {
      const pct = minPct + (i / steps) * (maxPct - minPct);
      const s = sc.spot * (1 + pct / 100);
      spots.push(s);
      pcts.push(pct);

      const ev = evaluateSpreadPnL(s, elapsedDays, sc.frontIvShift, sc.ivShift, sc.spotVolBetaEnabled, netDebitPts);
      const bs = evaluateSpreadPnL(s, elapsedDays, 0, 0, false, netDebitPts);
      const nw = evaluateSpreadPnL(s, 0, 0, 0, false, netDebitPts);
      evalCurve.push(ev.pnlDollar);
      baseCurve.push(bs.pnlDollar);
      nowCurve.push(nw.pnlDollar);
      effFrontIVs.push(ev.effFrontIVPct);
      effBackIVs.push(ev.effBackIVPct);
      if (ev.pnlDollar > maxProfitDollar) {
        maxProfitDollar = ev.pnlDollar;
        maxProfitPts = ev.pnlPts;
      }
    }

    const crossings = [];
    for (let i = 1; i < spots.length; i++) {
      const y0 = evalCurve[i - 1];
      const y1 = evalCurve[i];
      if ((y0 < 0 && y1 >= 0) || (y0 >= 0 && y1 < 0)) {
        const frac = Math.abs(y0) / (Math.abs(y0) + Math.abs(y1) || 1);
        crossings.push(spots[i - 1] + frac * (spots[i] - spots[i - 1]));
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
      if (evalCurve[0] < 0) lowerBE = lbl;
      else upperBE = lbl;
    }

    const scenarioSpot = sc.spot * (1 + sc.spotMovePct / 100);
    const scenRes = evaluateSpreadPnL(scenarioSpot, elapsedDays, sc.frontIvShift, sc.ivShift, sc.spotVolBetaEnabled, netDebitPts);

    const costBase = Math.max(1, Math.abs(netDebitDollar));
    _setText('sc-metric-debit-lbl', netDebitPts >= 0 ? 'Net Debit / Cost' : 'Net Credit Recv.');
    _setText('sc-metric-debit-dollar', fmtCostDollar(netDebitDollar));
    _setText('sc-metric-debit-pts', `${netDebitPts >= 0 ? '' : '-'}${Math.abs(netDebitPts).toFixed(2)} pts / ${sc.mode === 'double' ? 'dbl cal' : 'spread'}`);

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
    const frontTag = sc.evalTimePct >= 100 ? 'A Exp' : `${Math.round(sc.shortDTE)}D ${sc.frontIvShift >= 0 ? '+' : ''}${sc.frontIvShift.toFixed(1)}v`;
    _setText('sc-metric-scen-sub', `${sc.spotMovePct >= 0 ? '+' : ''}${sc.spotMovePct.toFixed(1)}% · ${frontTag} / ${Math.round(sc.longDTE)}D ${sc.ivShift >= 0 ? '+' : ''}${sc.ivShift.toFixed(1)}v (${scenRoi >= 0 ? '+' : ''}${scenRoi.toFixed(0)}%)`);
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
    if (sc.evalTimePct === 0) _setText('sc-val-eval-time', 'T+0 (Now)');
    else if (sc.evalTimePct === 100) _setText('sc-val-eval-time', 'At Front Expiry (100%)');
    else _setText('sc-val-eval-time', `${sc.evalTimePct}% (${Math.max(0, sc.shortDTE - elapsedDays).toFixed(2)}d left)`);

    const isShortExpired = sc.evalTimePct >= 100;
    const baseFrontIV = sc.mode === 'double' ? (sc.dblPutShortIV + sc.dblCallShortIV) / 2 : sc.shortIV;
    const baseBackIV = sc.mode === 'double' ? (sc.dblPutLongIV + sc.dblCallLongIV) / 2 : sc.longIV;
    _setText('sc-val-front-iv', isShortExpired ? 'Settled' : `${sc.frontIvShift >= 0 ? '+' : ''}${sc.frontIvShift.toFixed(1)}v (→ ${Math.max(1, baseFrontIV + sc.frontIvShift).toFixed(1)}%)`);
    const frontWrap = document.getElementById('sc-front-iv-wrap');
    if (frontWrap) frontWrap.style.opacity = isShortExpired ? '0.45' : '1';
    document.getElementById('sc-front-expired-badge')?.classList.toggle('hidden', !isShortExpired);

    _setText('sc-val-back-iv', `${sc.ivShift >= 0 ? '+' : ''}${sc.ivShift.toFixed(1)}v (→ ${Math.max(1, baseBackIV + sc.ivShift).toFixed(1)}%)`);
    _setText('sc-val-beta', `+${sc.spotVolBeta.toFixed(2)}v / -1%`);

    const frontNote = isShortExpired ? 'Front: Expired' : `Front ΔIV: ${sc.frontIvShift >= 0 ? '+' : ''}${sc.frontIvShift.toFixed(1)}v`;
    _setText('sc-heatmap-note', sc.spotVolBetaEnabled ? `${frontNote} · Spot-Vol Beta: ON (+${sc.spotVolBeta.toFixed(1)}v/-1%)` : `${frontNote} · Spot-Vol Beta: OFF`);

    document.querySelectorAll('.sc-eval-btn').forEach((btn) => {
      const isAct = parseInt(btn.dataset.scEval, 10) === sc.evalTimePct;
      btn.className = isAct
        ? 'sc-eval-btn flex-1 py-1 px-1.5 rounded text-[10px] sc-mono-num border border-amber-400/60 bg-amber-500/20 text-amber-300 font-semibold cursor-pointer transition-all'
        : 'sc-eval-btn flex-1 py-1 px-1.5 rounded text-[10px] sc-mono-num border border-slate-700/80 bg-[#0b0f19] text-slate-300 hover:border-cyan-400/60 cursor-pointer transition-all';
    });

    chartData = { spots, pcts, evalCurve, baseCurve, nowCurve, effFrontIVs, effBackIVs, isShortExpired, scenarioSpot, scenarioPnL: scenRes.pnlDollar };
    renderPayoffChart();
    renderHeatmap(elapsedDays, netDebitPts);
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
    [-3, -2, -1, 0, 1, 2, 3].forEach((pct) => {
      const s = sc.spot * (1 + pct / 100);
      const x = xOf(s);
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
      ctx.fillText(`${pct > 0 ? '+' : ''}${pct}%`, x, H - pad.bottom + 17);
      ctx.font = '10px monospace';
    });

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
    _setText('sc-tt-front-iv', chartData.isShortExpired ? 'Expired' : `${chartData.effFrontIVs[idx].toFixed(1)}%`);
    _setText('sc-tt-back-iv', `${chartData.effBackIVs[idx].toFixed(1)}%`);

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

  function renderHeatmap(elapsedDays, entryDebitPts) {
    const table = document.getElementById('sc-heatmap-table');
    if (!table) return;
    const grid = [];
    let maxAbs = 1;

    HM_SPOT_MOVES.forEach((pct) => {
      const s = sc.spot * (1 + pct / 100);
      const row = HM_IV_SHIFTS.map((ivSh) => {
        const res = evaluateSpreadPnL(s, elapsedDays, sc.frontIvShift, ivSh, sc.spotVolBetaEnabled, entryDebitPts);
        maxAbs = Math.max(maxAbs, Math.abs(res.pnlDollar));
        return res.pnlDollar;
      });
      grid.push(row);
    });

    let html = '<thead><tr class="border-b border-slate-800">';
    html += '<th class="py-1.5 px-2 text-left text-[10px] uppercase text-slate-400 bg-[#0b0f19] rounded-tl-lg">Spot \\ &Delta;Back IV</th>';
    HM_IV_SHIFTS.forEach((ivSh) => {
      const activeCol = Math.abs(sc.ivShift - ivSh) < 0.25;
      html += `<th class="py-1.5 px-2 text-[11px] bg-[#0b0f19] ${activeCol ? 'text-amber-300 font-bold' : 'text-slate-400'}">${ivSh > 0 ? '+' : ''}${ivSh.toFixed(1)}v</th>`;
    });
    html += '</tr></thead><tbody>';

    HM_SPOT_MOVES.forEach((pct, rIdx) => {
      const s = sc.spot * (1 + pct / 100);
      const activeRow = Math.abs(sc.spotMovePct - pct) < 0.15;
      html += '<tr class="border-b border-slate-800/50">';
      html += `<td class="py-1.5 px-2 text-left whitespace-nowrap bg-[#0b0f19]/60 ${activeRow ? 'text-cyan-300 font-bold' : 'text-slate-300'}"><span>${pct > 0 ? '+' : ''}${pct.toFixed(1)}%</span> <span class="text-[10px] text-slate-500">(${s.toFixed(0)})</span></td>`;
      HM_IV_SHIFTS.forEach((ivSh, cIdx) => {
        const val = grid[rIdx][cIdx];
        const intensity = Math.min(0.42, (Math.abs(val) / maxAbs) * 0.42 + 0.05);
        const bg = val >= 0 ? `rgba(16, 185, 129, ${intensity.toFixed(2)})` : `rgba(244, 63, 94, ${intensity.toFixed(2)})`;
        const txtCol = val >= 0 ? 'text-emerald-200' : 'text-rose-200';
        const isSel = activeRow && Math.abs(sc.ivShift - ivSh) < 0.25;
        const ring = isSel ? 'ring-2 ring-inset ring-cyan-400 font-bold' : '';
        html += `<td data-sc-hm-spot="${pct}" data-sc-hm-iv="${ivSh}" style="background-color:${bg}" class="sc-hm-cell py-1.5 px-2 cursor-pointer transition-all hover:brightness-125 ${txtCol} ${ring}">${fmtDollar(val)}</td>`;
      });
      html += '</tr>';
    });
    html += '</tbody>';
    table.innerHTML = html;

    table.querySelectorAll('.sc-hm-cell').forEach((cell) => {
      cell.addEventListener('click', () => {
        sc.spotMovePct = parseFloat(cell.dataset.scHmSpot);
        sc.ivShift = parseFloat(cell.dataset.scHmIv);
        syncInputsFromState();
        recalculateAll();
      });
    });
  }

  function _populateExpiryDropdowns() {
    const selF = document.getElementById('sc-select-front-exp');
    const selB = document.getElementById('sc-select-back-exp');
    if (!selF || !selB) return;
    const optsHtml = sc.expirations.map((e) => {
      const cat = e.catalyst ? ` · ${e.catalyst}` : '';
      const fiv = e.fiv_var ? ` FIV ${Number(e.fiv_var).toFixed(1)}%` : '';
      return `<option value="${e.key}">${e.iso_date} (${e.dte_days}D${cat} · ATM ${Number(e.atm_iv || 0).toFixed(1)}%${fiv})</option>`;
    }).join('');
    selF.innerHTML = optsHtml;
    selB.innerHTML = optsHtml;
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

      syncInputsFromState();
      recalculateAll();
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
    sc.isOpen = false;
    document.getElementById('modal-spread-calc')?.classList.add('hidden');
  }

  function open(ctx) {
    const optData = ctx && ctx.optTsData ? ctx.optTsData : null;
    const snap = optData && optData.snapshot ? optData.snapshot : null;
    const ptsRaw = (snap && Array.isArray(snap.points)) ? snap.points : [];
    const selSlots = Array.isArray(ctx && ctx.selectedSlots) ? ctx.selectedSlots : [];

    // Collect cached 25d smile data from inspected slots
    sc.skewByKey = {};
    selSlots.forEach((slot) => {
      if (slot && slot.key && slot.data && slot.data.smile) {
        sc.skewByKey[slot.key] = slot.data.smile;
      }
    });

    const selectedKeys = new Set(selSlots.map((s) => s && s.key).filter(Boolean));
    sc.expirations = ptsRaw
      .filter((p) => p && (Number(p.dte_days) >= 1 || selectedKeys.has(_expKey(p))))
      .map((p) => {
        const t1Evs = (p.interval_events || []).filter((ev) => ev && (ev.tier === 1 || ev.is_custom));
        const cat = t1Evs.length ? (t1Evs[0].short || t1Evs[0].label || '') : '';
        return {
          key: _expKey(p),
          exp: String(p.exp || '').slice(0, 8),
          iso_date: p.iso_date,
          dte_days: Number(p.dte_days || 1),
          dteFrac: Math.max(0.25, Number(p.t_cal || (Number(p.dte_days || 1) / 365)) * 365),
          trading_class: (p.trading_class || 'SPXW').toUpperCase(),
          settlement: p.settlement || 'PM',
          atm_iv: Number(p.atm_iv || p.atm_iv_var || 18),
          atm_iv_var: Number(p.atm_iv_var || p.atm_iv || 18),
          base_iv_var: Number(p.base_iv_var || p.atm_iv_var || p.atm_iv || 18),
          fiv_var: p.fiv_var != null ? Number(p.fiv_var) : null,
          atm_strike: Number(p.atm_strike || 7200),
          mid: typeof p.mid === 'number' ? Number(p.mid) : null,
          catalyst: cat,
        };
      });

    if (!sc.expirations.length) {
      // Fallback placeholder if snapshot hasn't arrived yet
      const fallbackSpot = Number((ctx && ctx.liveSpot) || 7200);
      sc.expirations = [
        { key: 'FRONT_SPXW', exp: '', iso_date: 'Front 1D', dte_days: 1, dteFrac: 1.4, trading_class: 'SPXW', settlement: 'PM', atm_iv: 22.0, atm_iv_var: 22.0, base_iv_var: 19.0, fiv_var: 22.0, atm_strike: Math.round(fallbackSpot / 5) * 5, mid: null, catalyst: '' },
        { key: 'BACK_SPXW',  exp: '', iso_date: 'Back 14D', dte_days: 14, dteFrac: 14.0, trading_class: 'SPXW', settlement: 'PM', atm_iv: 18.5, atm_iv_var: 18.5, base_iv_var: 18.0, fiv_var: 18.0, atm_strike: Math.round(fallbackSpot / 5) * 5, mid: null, catalyst: '' },
      ];
    }

    const spotVal = Number((ctx && ctx.liveSpot) || (snap && snap.spot) || 7200);
    sc.spot = +(spotVal.toFixed(2));
    if (ctx && typeof ctx.spotVolBeta === 'number' && isFinite(ctx.spotVolBeta) && Math.abs(ctx.spotVolBeta) > 0.1) {
      sc.spotVolBeta = Math.min(3.0, Math.max(0.4, +Math.abs(ctx.spotVolBeta).toFixed(2)));
    }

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
    document.getElementById('sc-fetch-status')?.classList.add('hidden');

    applyPreset(sc.activePreset || 'atm_call_cal');
    syncInputsFromState();
    recalculateAll();

    sc.isOpen = true;
    document.getElementById('modal-spread-calc')?.classList.remove('hidden');
    requestAnimationFrame(() => resizeCanvas());
  }

  function init() {
    if (sc.initialized) return;
    const modal = document.getElementById('modal-spread-calc');
    if (!modal) return;
    sc.initialized = true;

    document.getElementById('sc-btn-close')?.addEventListener('click', close);
    modal.addEventListener('click', (e) => {
      if (e.target === modal) close();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && sc.isOpen) close();
    });

    document.querySelectorAll('.sc-preset-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        applyPreset(btn.dataset.scPreset);
        syncInputsFromState();
        recalculateAll();
      });
    });

    const onExpChange = () => {
      sc.frontKey = document.getElementById('sc-select-front-exp')?.value || sc.frontKey;
      sc.backKey = document.getElementById('sc-select-back-exp')?.value || sc.backKey;
      const fExp = _getExpByKey(sc.frontKey);
      const bExp = _getExpByKey(sc.backKey);
      sc.defaultFrontCrush = _estimateDefaultFrontCrush(fExp, bExp);
      sc.frontIvShift = sc.defaultFrontCrush;
      applyPreset(sc.activePreset || 'atm_call_cal');
      syncInputsFromState();
      recalculateAll();
    };
    document.getElementById('sc-select-front-exp')?.addEventListener('change', onExpChange);
    document.getElementById('sc-select-back-exp')?.addEventListener('change', onExpChange);

    const setSingleOptionType = (nextType) => {
      if (sc.type !== nextType) {
        sc.shortOverride = null;
        sc.longOverride = null;
        document.getElementById('sc-fetch-status')?.classList.add('hidden');
      }
      sc.mode = 'single';
      sc.type = nextType;
      sc.activePreset = '';
      syncInputsFromState();
      recalculateAll();
    };
    document.getElementById('sc-btn-type-call')?.addEventListener('click', () => setSingleOptionType('call'));
    document.getElementById('sc-btn-type-put')?.addEventListener('click', () => setSingleOptionType('put'));
    document.getElementById('sc-btn-type-double')?.addEventListener('click', () => {
      sc.mode = 'double'; sc.activePreset = '';
      syncInputsFromState(); recalculateAll();
    });

    document.querySelectorAll('.sc-scen-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const c = SCEN_PRESETS[btn.dataset.scScen];
        if (!c) return;
        sc.spotMovePct = c.spotMove;
        sc.frontIvShift = +(Math.max(-20, Math.min(15, sc.defaultFrontCrush * c.multFront)).toFixed(1));
        sc.ivShift = c.backIvShift;
        syncInputsFromState();
        recalculateAll();
      });
    });

    document.querySelectorAll('.sc-eval-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        sc.evalTimePct = parseInt(btn.dataset.scEval, 10);
        syncInputsFromState();
        recalculateAll();
      });
    });

    document.getElementById('sc-btn-reset')?.addEventListener('click', () => {
      sc.spotMovePct = 0.0;
      sc.evalTimePct = 55;
      sc.frontIvShift = sc.defaultFrontCrush;
      sc.ivShift = -1.0;
      sc.spotVolBetaEnabled = true;
      syncInputsFromState();
      recalculateAll();
    });

    const numBindings = [
      ['sc-input-spot', 'spot', 100],
      ['sc-input-qty', 'qty', 1],
      ['sc-short-strike', 'shortStrike', 100],
      ['sc-short-iv', 'shortIV', 1],
      ['sc-short-dte', 'shortDTE', 0.01],
      ['sc-long-strike', 'longStrike', 100],
      ['sc-long-iv', 'longIV', 1],
      ['sc-long-dte', 'longDTE', 0.1],
      ['sc-dbl-put-strike', 'dblPutStrike', 100],
      ['sc-dbl-put-siv', 'dblPutShortIV', 1],
      ['sc-dbl-put-liv', 'dblPutLongIV', 1],
      ['sc-dbl-call-strike', 'dblCallStrike', 100],
      ['sc-dbl-call-siv', 'dblCallShortIV', 1],
      ['sc-dbl-call-liv', 'dblCallLongIV', 1],
    ];
    numBindings.forEach(([id, key, minVal]) => {
      document.getElementById(id)?.addEventListener('input', (e) => {
        const val = parseFloat(e.target.value);
        if (!isNaN(val) && val >= minVal) {
          sc[key] = val;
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
      const wrap = document.getElementById('sc-beta-wrap');
      if (wrap) wrap.style.opacity = sc.spotVolBetaEnabled ? '1' : '0.4';
      recalculateAll();
    });
    document.getElementById('sc-slider-beta')?.addEventListener('input', (e) => {
      sc.spotVolBeta = parseFloat(e.target.value);
      recalculateAll();
    });

    document.getElementById('sc-btn-fetch-mids')?.addEventListener('click', fetchLiveMids);

    const canvas = document.getElementById('sc-payoff-canvas');
    if (canvas) {
      canvas.addEventListener('mousemove', (e) => handleCanvasPointer(e.clientX));
      canvas.addEventListener('mouseleave', hideTooltip);
      canvas.addEventListener('touchstart', (e) => { if (e.touches.length > 0) handleCanvasPointer(e.touches[0].clientX); }, { passive: true });
      canvas.addEventListener('touchmove', (e) => { if (e.touches.length > 0) handleCanvasPointer(e.touches[0].clientX); }, { passive: true });
      canvas.addEventListener('touchend', hideTooltip);
    }

    const container = document.getElementById('sc-chart-container');
    if (container && typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => {
        if (sc.isOpen) resizeCanvas();
      });
      ro.observe(container);
    }
    window.addEventListener('resize', () => {
      if (sc.isOpen) resizeCanvas();
    });
  }

  window.OvervixSpreadCalc = { init, open, close };
})();
