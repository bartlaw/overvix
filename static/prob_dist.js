/* Vol Smile vs. Implied Probability & Expected Move (Overvix Live SVI Integration) */
(function () {
  'use strict';

  const DAYS_PER_YEAR = 365;
  const MIN_DAYS = 1800 / 86400; // 30-min floor (~0.0208D) matching backend expiry-skew t_cal
  const RISK_FREE_RATE = 0.045;
  const DIV_YIELD = 0.013;
  const GRID_POINTS = 460;
  const LIVE_THROTTLE_MS = 500;

  const PRESETS = {
    flat:   { normRr: 0.00,  normBf: 0.000 },
    spx:    { normRr: 0.42,  normBf: 0.045 },
    crash:  { normRr: 0.65,  normBf: 0.090 },
    binary: { normRr: 0.00,  normBf: 0.120 },
    meltup: { normRr: -0.25, normBf: 0.050 },
  };

  const state = {
    initialized: false,
    liveSync: true,
    activeTenor: 'd30', // 'd9' | 'd30' | 'd90' | 'expiry'
    assetPair: 'SPX',   // 'SPX' | 'NDX'
    xAxisMode: 'pct',   // 'pct' | 'price'
    F: 7000,
    days: 30,
    atmIv: 20.0,        // percent
    normRr: 0.42,       // (Put25 - Call25) / ATM
    normBf: 0.045,      // (0.5*(Put25 + Call25) - ATM) / ATM
    vixBench: null,     // percent (e.g. VIX9D / VIX / VIX3M / VXN)
    vixLabel: 'VIX',
    spotHint: 'Carry-adjusted forward (r=4.5%, q=1.3%)',
    sourceBadge: 'Awaiting Data',
    anchors: null,      // Optional [{ label, K, iv, delta }]
    anchors10d: null,   // Optional [{ label, K, iv, delta, mid, liquid, spreadPct }]
    wing10Meta: null,   // { put10Iv, call10Iv, rawRr10d, normRr10d, bf10d, put10Liquid, call10Liquid, activeCount }
    liveAnchorMeta: null, // { putStrike, callStrike, putIv, atmIv, callIv, points5 }
    customExpirySlot: null,
    lastPayload: null,
    lastMeta: null,
    lastGthEnabled: null,
    lastSyncSig: '',
    lastRenderTs: 0,
    pendingTimer: null,
    lastAutoRecenterTs: 0,
    autoRecenterInFlight: false,
  };

  const els = {};

  function cacheDom() {
    const ids = [
      'card-panel-prob-dist',
      'prob-source-pill',
      'prob-10d-pill',
      'prob-arb-pill',
      'prob-arb-dot',
      'prob-arb-text',
      'btn-prob-tenor-d9',
      'btn-prob-tenor-d30',
      'btn-prob-tenor-d90',
      'btn-prob-tenor-expiry',
      'btn-prob-live-sync',
      'btn-prob-axis-pct',
      'btn-prob-axis-price',
      'prob-slider-fwd',
      'prob-val-fwd',
      'prob-hint-fwd',
      'prob-slider-days',
      'prob-val-days',
      'prob-slider-atm-iv',
      'prob-val-atm-iv',
      'prob-hint-atm-iv',
      'prob-slider-skew',
      'prob-val-skew',
      'prob-hint-skew',
      'prob-slider-curv',
      'prob-val-curv',
      'prob-hint-curv',
      'prob-kpi-atm-move',
      'prob-kpi-atm-sub',
      'prob-kpi-smile-move',
      'prob-kpi-smile-sub',
      'prob-kpi-mf-iv',
      'prob-kpi-mf-spread',
      'prob-kpi-mf-bench',
      'prob-kpi-mode',
      'prob-kpi-mode-sub',
      'prob-kpi-left-tail',
      'prob-kpi-left-mult',
      'prob-kpi-left-flat',
      'prob-kpi-right-tail',
      'prob-kpi-right-mult',
      'prob-kpi-right-flat',
      'prob-kpi-inside-1sig',
      'prob-kpi-moments',
      'prob-smile-meta',
      'prob-smile-chart',
      'prob-pdf-meta',
      'prob-pdf-chart',
    ];
    ids.forEach((id) => {
      els[id] = document.getElementById(id);
    });
    els.presetBtns = document.querySelectorAll('.prob-preset-btn');
    els.dayChips = document.querySelectorAll('.prob-day-chip');
    els.tenorBtns = document.querySelectorAll('.prob-tenor-btn');
  }

  // ============================================================
  // Quantitative Math Engine
  // ============================================================

  function normCDF(x) {
    const sign = x < 0 ? -1 : 1;
    const absX = Math.abs(x) / Math.SQRT2;
    const t = 1.0 / (1.0 + 0.3275911 * absX);
    const y =
      1.0 -
      (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
        t *
        Math.exp(-absX * absX));
    return 0.5 * (1.0 + sign * y);
  }

  function bsCall(F, K, T, sigma) {
    if (K <= 0) return F;
    const volSqrtT = sigma * Math.sqrt(T);
    if (volSqrtT < 1e-8) return Math.max(0, F - K);
    const d1 = (Math.log(F / K) + 0.5 * volSqrtT * volSqrtT) / volSqrtT;
    const d2 = d1 - volSqrtT;
    return F * normCDF(d1) - K * normCDF(d2);
  }

  function bsPut(F, K, T, sigma) {
    return bsCall(F, K, T, sigma) - (F - K);
  }

  function formatDaysLabel(days) {
    if (!Number.isFinite(days)) return '--';
    if (Math.abs(days - Math.round(days)) < 0.005) return `${Math.round(days)}D`;
    if (days < 10) return `${days.toFixed(2)}D`;
    return `${days.toFixed(1)}D`;
  }

  function resolveExactCalendarDays({
    tCal = null,
    dteExact = null,
    expiration = '',
    settlement = 'PM',
    fallbackDays = 30,
    isHistorical = false,
    preferLiveClock = false,
  }) {
    const liveClockDays = () => {
      if (
        !isHistorical &&
        expiration &&
        window.OvervixTradeBook &&
        typeof window.OvervixTradeBook.computeRemainingDte === 'function'
      ) {
        const rem = window.OvervixTradeBook.computeRemainingDte(expiration, settlement);
        if (Number.isFinite(rem) && rem > 0) return Math.max(MIN_DAYS, rem);
      }
      return null;
    };

    if (preferLiveClock) {
      const lc = liveClockDays();
      if (lc !== null) return lc;
    }
    if (typeof tCal === 'number' && Number.isFinite(tCal) && tCal > 0) {
      return Math.max(MIN_DAYS, tCal * DAYS_PER_YEAR);
    }
    if (typeof dteExact === 'number' && Number.isFinite(dteExact) && dteExact > 0) {
      return Math.max(MIN_DAYS, dteExact);
    }
    if (!preferLiveClock) {
      const lc = liveClockDays();
      if (lc !== null) return lc;
    }
    const fb = Number(fallbackDays);
    return Math.max(MIN_DAYS, Number.isFinite(fb) && fb > 0 ? fb : 1);
  }

  function carryForward(spot, days) {
    const T = Math.max(MIN_DAYS, days) / DAYS_PER_YEAR;
    return spot * Math.exp((RISK_FREE_RATE - DIV_YIELD) * T);
  }

  function anchorVolsFromParams(atmIvDec, normRr, normBf) {
    const sigAtm = Math.max(0.02, atmIvDec);
    const sigP = Math.max(0.02, sigAtm * (1 + normBf + 0.5 * normRr));
    const sigC = Math.max(0.02, sigAtm * (1 + normBf - 0.5 * normRr));
    return { sigAtm, sigP, sigC };
  }

  function evalGatheralMinG(atmMove, u, rPar, vPar, m, s) {
    const steps = 120;
    const kStart = -4.5 * atmMove;
    const kStep = (9.0 * atmMove) / (steps - 1);
    let minG = Infinity;
    for (let i = 0; i < steps; i++) {
      const k = kStart + i * kStep;
      const dx = k - m;
      const sq = Math.hypot(dx, s);
      const w = u + rPar * dx + vPar * sq;
      if (w <= 1e-9) return -1.0;
      const wp = rPar + (vPar * dx) / sq;
      const wpp = (vPar * s * s) / (sq * sq * sq);
      const t1 = 1.0 - (k * wp) / (2.0 * w);
      const g = t1 * t1 - 0.25 * wp * wp * (1.0 / w + 0.25) + 0.5 * wpp;
      if (g < minG) minG = g;
    }
    return minG;
  }

  function fastCarrMadanMfIv(F, T, u, rPar, vPar, m, s, atmMove) {
    const n = 72;
    const kMin = Math.max(F * 0.05, F * Math.exp(-4.2 * atmMove));
    const kMax = F * Math.exp(4.2 * atmMove);
    const dK = (kMax - kMin) / (n - 1);
    let integral = 0;
    for (let i = 0; i < n; i++) {
      const K = kMin + i * dK;
      const k = Math.log(K / F);
      const w = Math.max(1e-8, u + rPar * (k - m) + vPar * Math.hypot(k - m, s));
      const sig = Math.sqrt(w / T);
      const otm = K < F ? bsPut(F, K, T, sig) : bsCall(F, K, T, sig);
      const wt = (i === 0 || i === n - 1) ? 0.5 : 1.0;
      integral += wt * (otm / (K * K)) * dK;
    }
    return Math.sqrt(Math.max(0, (2 / T) * integral));
  }

  function fitDampedPoly3Point(F, T, sigAtm, sigP, sigC, kP, kC) {
    const atmMove = Math.max(1e-4, sigAtm * Math.sqrt(T));
    const zP = 4.2 * Math.tanh((kP / atmMove) / 4.2);
    const zC = 4.2 * Math.tanh((kC / atmMove) / 4.2);
    const rP = sigP / sigAtm - 1;
    const rC = sigC / sigAtm - 1;
    const det = zP * zC * (zC - zP);
    let a = 0;
    let b = 0;
    if (Math.abs(det) > 1e-12) {
      a = (rP * zC * zC - rC * zP * zP) / det;
      b = (zP * rC - zC * rP) / det;
    }
    // Never draw an inverted concave parabola into the tails if live quotes dip slightly
    if (b < 0) {
      b = 0;
      const denom = zP * zP + zC * zC;
      a = denom > 1e-12 ? (rP * zP + rC * zC) / denom : 0;
    }
    return { model: 'damped_poly', a, b, sigAtm, atmMove, kP, kC, exact: true };
  }

  function fitSVI3Point(F, T, sigAtm, sigP, sigC, opts = {}) {
    const sqrtT = Math.sqrt(T);
    const atmMove = Math.max(1e-4, sigAtm * sqrtT);

    const kP = (opts.putStrike && opts.putStrike > 0 && opts.putStrike < F)
      ? Math.log(opts.putStrike / F)
      : (-0.6745 * sigP * sqrtT + 0.5 * sigP * sigP * T);
    const kC = (opts.callStrike && opts.callStrike > F)
      ? Math.log(opts.callStrike / F)
      : (+0.6745 * sigC * sqrtT + 0.5 * sigC * sigC * T);
    const rawKA = (opts.atmStrike && opts.atmStrike > 0) ? Math.log(opts.atmStrike / F) : 0;
    const kA = (rawKA > kP + 1e-4 && rawKA < kC - 1e-4) ? rawKA : 0;

    const w0 = sigAtm * sigAtm * T;
    const wp = sigP * sigP * T;
    const wc = sigC * sigC * T;

    if (Math.abs(sigP - sigAtm) < 1e-5 && Math.abs(sigC - sigAtm) < 1e-5) {
      return {
        model: 'svi',
        u: w0,
        v: 0,
        r: 0,
        m: 0,
        s: atmMove,
        rho: 0,
        kP,
        kC,
        exact: true,
      };
    }

    const skewSign = sigP >= sigC ? 1.0 : -1.0;
    const mMults = [-0.25 * skewSign, 0.0, 0.25 * skewSign, 0.55 * skewSign, 0.90 * skewSign, 1.35 * skewSign, 1.90 * skewSign, 2.50 * skewSign];
    const sMults = [0.55, 0.85, 1.20, 1.65, 2.25, 3.00];
    const vixTarget = (typeof opts.vixTarget === 'number' && opts.vixTarget > 0) ? opts.vixTarget : null;

    let best = null;
    for (let mi = 0; mi < mMults.length; mi++) {
      const mm = mMults[mi];
      const m = mm * atmMove;
      for (let si = 0; si < sMults.length; si++) {
        const sm = sMults[si];
        const s = Math.max(1e-4, sm * atmMove);
        const sqa = Math.hypot(kA - m, s);
        const sqp = Math.hypot(kP - m, s);
        const sqc = Math.hypot(kC - m, s);
        const dp = sqp - sqa;
        const dc = sqc - sqa;
        const kpA = kP - kA;
        const kcA = kC - kA;
        const det = kpA * dc - kcA * dp;
        if (Math.abs(det) < 1e-15) continue;

        const rPar = ((wp - w0) * dc - (wc - w0) * dp) / det;
        const vPar = (kpA * (wc - w0) - kcA * (wp - w0)) / det;
        const uPar = w0 - rPar * (kA - m) - vPar * sqa;
        if (vPar < 0) continue;

        const rho = vPar > 1e-12 ? rPar / vPar : 0;
        if (Math.abs(rho) > 0.995) continue;

        const minW = uPar + vPar * s * Math.sqrt(Math.max(0, 1.0 - Math.min(0.999999, rho * rho)));
        if (minW <= 0.03 * w0) continue;
        if ((vPar + Math.abs(rPar)) > 1.85) continue;

        const minG = evalGatheralMinG(atmMove, uPar, rPar, vPar, m, s);
        if (minG < 0) continue;

        const wingSlope = vPar + Math.abs(rPar);
        const kL = -2.5 * atmMove;
        const kR = +2.5 * atmMove;
        const ivL = Math.sqrt(Math.max(1e-8, uPar + rPar * (kL - m) + vPar * Math.hypot(kL - m, s)) / T);
        const ivR = Math.sqrt(Math.max(1e-8, uPar + rPar * (kR - m) + vPar * Math.hypot(kR - m, s)) / T);

        let bouncePen = 0;
        if (sigC < sigAtm && ivR > sigAtm) bouncePen += ((ivR - sigAtm) / sigAtm) * 4.0;
        if (sigP < sigAtm && ivL > sigAtm) bouncePen += ((ivL - sigAtm) / sigAtm) * 4.0;

        let vixPen = 0;
        if (vixTarget !== null) {
          const mfFast = fastCarrMadanMfIv(F, T, uPar, rPar, vPar, m, s, atmMove);
          vixPen = (Math.abs(mfFast - vixTarget) / sigAtm) * 6.0;
        }

        const cost = wingSlope * 1.8 + bouncePen + vixPen + 0.08 * Math.abs(mm);
        if (!best || cost < best.cost) {
          best = {
            model: 'svi',
            u: uPar,
            v: vPar,
            r: rPar,
            m,
            s,
            rho,
            kP,
            kC,
            exact: true,
            cost,
          };
        }
      }
    }

    if (best) return best;
    return fitDampedPoly3Point(F, T, sigAtm, sigP, sigC, kP, kC);
  }

  function fitSVI5Point(F, T, points, opts = {}) {
    // Unpinned normalized 3x3 + fixed-rho 2x2 weighted least squares Raw SVI fit across live quotes.
    const atmPt = points.find((pt) => pt.label === 'ATM') || points.find((pt) => Math.abs(pt.k) < 1e-6) || points[0];
    if (!atmPt) return null;
    const wRef = Math.max(1e-9, atmPt.sig * atmPt.sig * T);
    const atmMove = Math.max(1e-4, atmPt.sig * Math.sqrt(T));
    const sigAtmObs = atmPt.sig;
    const activePts = points
      .filter((pt) => pt && Number.isFinite(pt.k) && pt.sig > 0 && pt.weight > 0)
      .map((pt) => ({
        k: pt.k,
        yNorm: (pt.sig * pt.sig * T) / wRef,
        ivObs: pt.sig * 100,
        wt: pt.weight,
      }));
    if (activePts.length < 4) return null;

    const rightPts = activePts.filter((p) => p.k > atmPt.k + 1e-4);
    const leftPts = activePts.filter((p) => p.k < atmPt.k - 1e-4);
    const sigRightObs = rightPts.length ? Math.min(...rightPts.map((p) => p.ivObs / 100)) : sigAtmObs;
    const sigLeftObs = leftPts.length ? Math.min(...leftPts.map((p) => p.ivObs / 100)) : sigAtmObs;
    const isPutSkew = sigRightObs < sigAtmObs * 0.995;
    const isCallSkew = !isPutSkew && sigLeftObs < sigAtmObs * 0.995;

    const scaleSlope = wRef / atmMove;
    const vixTarget = (typeof opts.vixTarget === 'number' && opts.vixTarget > 0) ? opts.vixTarget : null;

    const ivAtK = (kVal, uPar, rPar, vPar, m, s) => {
      const w = Math.max(1e-8, uPar + rPar * (kVal - m) + vPar * Math.hypot(kVal - m, s));
      return Math.sqrt(w / T);
    };

    const evalCandidate = (uPar, rPar, vPar, m, s) => {
      if (!Number.isFinite(uPar) || !Number.isFinite(rPar) || !Number.isFinite(vPar) || vPar < 0) return null;
      const rho = vPar > 1e-12 ? rPar / vPar : 0;
      if (Math.abs(rho) > 0.995) return null;

      const minW = uPar + vPar * s * Math.sqrt(Math.max(0, 1.0 - Math.min(0.999999, rho * rho)));
      if (minW <= 0.03 * wRef) return null;
      // Roger Lee wing slope bound b*(1+|rho|) < 2 in total variance units
      if ((vPar + Math.abs(rPar)) >= 1.95) return null;
      if (evalGatheralMinG(atmMove, uPar, rPar, vPar, m, s) < 0) return null;

      let errSum = 0;
      let wSum = 0;
      for (let i = 0; i < activePts.length; i++) {
        const pt = activePts[i];
        const wHat = Math.max(1e-8, uPar + rPar * (pt.k - m) + vPar * Math.hypot(pt.k - m, s));
        const ivHat = Math.sqrt(wHat / T) * 100;
        const diff = ivHat - pt.ivObs;
        errSum += pt.wt * diff * diff;
        wSum += pt.wt;
      }
      const rmse = Math.sqrt(errSum / Math.max(1e-9, wSum));

      const sRightNorm = Math.max(0, (vPar + rPar) / scaleSlope);
      const sLeftNorm = Math.max(0, (vPar - rPar) / scaleSlope);
      const kL = -2.8 * atmMove;
      const kR = +2.8 * atmMove;
      const kL3 = -3.8 * atmMove;
      const kR3 = +3.8 * atmMove;
      const ivL = ivAtK(kL, uPar, rPar, vPar, m, s);
      const ivR = ivAtK(kR, uPar, rPar, vPar, m, s);
      const ivL3 = ivAtK(kL3, uPar, rPar, vPar, m, s);
      const ivR3 = ivAtK(kR3, uPar, rPar, vPar, m, s);

      let bouncePen = 0;
      let wingReg = 0;
      if (isPutSkew) {
        bouncePen += Math.max(0, (ivR - sigRightObs * 1.03) / sigAtmObs) * 7.0;
        bouncePen += Math.max(0, (ivR - sigAtmObs) / sigAtmObs) * 14.0;
        bouncePen += Math.max(0, (ivR3 - sigAtmObs) / sigAtmObs) * 18.0;
        wingReg = 0.25 * sRightNorm * sRightNorm + 0.03 * sLeftNorm * sLeftNorm;
      } else if (isCallSkew) {
        bouncePen += Math.max(0, (ivL - sigLeftObs * 1.03) / sigAtmObs) * 7.0;
        bouncePen += Math.max(0, (ivL - sigAtmObs) / sigAtmObs) * 14.0;
        bouncePen += Math.max(0, (ivL3 - sigAtmObs) / sigAtmObs) * 18.0;
        wingReg = 0.25 * sLeftNorm * sLeftNorm + 0.03 * sRightNorm * sRightNorm;
      } else {
        wingReg = 0.03 * (sLeftNorm * sLeftNorm + sRightNorm * sRightNorm);
      }

      let cost = rmse + bouncePen + wingReg;
      if (vixTarget !== null && activePts.length < 5) {
        const mfFast = fastCarrMadanMfIv(F, T, uPar, rPar, vPar, m, s, atmMove);
        cost += 0.08 * Math.abs(mfFast - vixTarget) * 100;
      }
      return { model: 'svi_5pt', u: uPar, v: vPar, r: rPar, m, s, rho, rmse, cost, exact: false };
    };

    const solveMs = (m, s) => {
      let a11 = 0, a12 = 0, a13 = 0, a22 = 0, a23 = 0, a33 = 0;
      let b1 = 0, b2 = 0, b3 = 0;
      for (let i = 0; i < activePts.length; i++) {
        const pt = activePts[i];
        const wt = pt.wt;
        const x2 = (pt.k - m) / atmMove;
        const x3 = Math.hypot(pt.k - m, s) / atmMove;
        const y = pt.yNorm;
        a11 += wt;
        a12 += wt * x2;
        a13 += wt * x3;
        a22 += wt * x2 * x2;
        a23 += wt * x2 * x3;
        a33 += wt * x3 * x3;
        b1 += wt * y;
        b2 += wt * x2 * y;
        b3 += wt * x3 * y;
      }
      const c11 = a22 * a33 - a23 * a23;
      const c12 = a13 * a23 - a12 * a33;
      const c13 = a12 * a23 - a13 * a22;
      const det = a11 * c11 + a12 * c12 + a13 * c13;
      if (Math.abs(det) < 1e-12) return null;

      const c22 = a11 * a33 - a13 * a13;
      const c23 = a12 * a13 - a11 * a23;
      const c33 = a11 * a22 - a12 * a12;

      const uNorm = (b1 * c11 + b2 * c12 + b3 * c13) / det;
      const rNorm = (b1 * c12 + b2 * c22 + b3 * c23) / det;
      const vNorm = (b1 * c13 + b2 * c23 + b3 * c33) / det;

      const uPar = uNorm * wRef;
      const rPar = (rNorm * wRef) / atmMove;
      const vPar = (vNorm * wRef) / atmMove;
      return evalCandidate(uPar, rPar, vPar, m, s);
    };

    const solveMsRho = (m, s, rhoFixed) => {
      let s00 = 0, s01 = 0, s11 = 0, t0 = 0, t1 = 0;
      for (let i = 0; i < activePts.length; i++) {
        const pt = activePts[i];
        const wt = pt.wt;
        const psi = (rhoFixed * (pt.k - m) + Math.hypot(pt.k - m, s)) / atmMove;
        s00 += wt;
        s01 += wt * psi;
        s11 += wt * psi * psi;
        t0 += wt * pt.yNorm;
        t1 += wt * psi * pt.yNorm;
      }
      const det2 = s00 * s11 - s01 * s01;
      if (Math.abs(det2) < 1e-12) return null;
      const uNorm = (t0 * s11 - t1 * s01) / det2;
      const vNorm = (s00 * t1 - s01 * t0) / det2;
      if (vNorm < 0) return null;
      const uPar = uNorm * wRef;
      const vPar = (vNorm * wRef) / atmMove;
      const rPar = rhoFixed * vPar;
      return evalCandidate(uPar, rPar, vPar, m, s);
    };

    const solveMsClampedV = (m, s) => {
      const vMults = [0.02, 0.06, 0.14, 0.28, 0.50];
      let bestC = null;
      let s00 = 0, s01 = 0, s11 = 0;
      for (let i = 0; i < activePts.length; i++) {
        const pt = activePts[i];
        const x2 = (pt.k - m) / atmMove;
        s00 += pt.wt;
        s01 += pt.wt * x2;
        s11 += pt.wt * x2 * x2;
      }
      const det2 = s00 * s11 - s01 * s01;
      if (Math.abs(det2) < 1e-12) return null;

      for (let vi = 0; vi < vMults.length; vi++) {
        const vNorm = vMults[vi];
        let t0 = 0, t1 = 0;
        for (let i = 0; i < activePts.length; i++) {
          const pt = activePts[i];
          const x2 = (pt.k - m) / atmMove;
          const x3 = Math.hypot(pt.k - m, s) / atmMove;
          const z = pt.yNorm - vNorm * x3;
          t0 += pt.wt * z;
          t1 += pt.wt * x2 * z;
        }
        let uNorm = (t0 * s11 - t1 * s01) / det2;
        let rNorm = (s00 * t1 - s01 * t0) / det2;
        if (Math.abs(rNorm) > 0.99 * vNorm) {
          rNorm = Math.sign(rNorm) * 0.99 * vNorm;
          uNorm = (t0 - rNorm * s01) / s00;
        }
        const cand = evalCandidate(uNorm * wRef, (rNorm * wRef) / atmMove, (vNorm * wRef) / atmMove, m, s);
        if (cand && (!bestC || cand.cost < bestC.cost)) bestC = cand;
      }
      return bestC;
    };

    let best = null;
    const mMults = [-1.6, -1.0, -0.5, 0.0, 0.4, 0.8, 1.3, 1.9, 2.5];
    const sMults = [0.75, 1.05, 1.45, 2.0, 2.75, 3.60];
    const rhoList = isPutSkew ? [-0.98, -0.94, -0.88] : (isCallSkew ? [0.98, 0.94, 0.88] : [-0.85, 0.0, 0.85]);

    for (let mi = 0; mi < mMults.length; mi++) {
      const mVal = mMults[mi] * atmMove;
      for (let si = 0; si < sMults.length; si++) {
        const sVal = Math.max(0.70 * atmMove, sMults[si] * atmMove);
        const cand = solveMs(mVal, sVal);
        if (cand && (!best || cand.cost < best.cost)) best = cand;
        for (let ri = 0; ri < rhoList.length; ri++) {
          const candR = solveMsRho(mVal, sVal, rhoList[ri]);
          if (candR && (!best || candR.cost < best.cost)) best = candR;
        }
      }
    }

    if (best) {
      const m0 = best.m;
      const s0 = best.s;
      const refineRhos = Number.isFinite(best.rho)
        ? Array.from(new Set([...rhoList, Math.max(-0.99, Math.min(0.99, best.rho))]))
        : rhoList;
      const dmList = [-0.30, -0.15, 0.0, 0.15, 0.30];
      const dsList = [0.80, 0.90, 1.0, 1.14, 1.30];
      for (let i = 0; i < dmList.length; i++) {
        const mCand = m0 + dmList[i] * atmMove;
        for (let j = 0; j < dsList.length; j++) {
          const sCand = Math.max(0.70 * atmMove, s0 * dsList[j]);
          const cand = solveMs(mCand, sCand);
          if (cand && cand.cost < best.cost) best = cand;
          for (let ri = 0; ri < refineRhos.length; ri++) {
            const candR = solveMsRho(mCand, sCand, refineRhos[ri]);
            if (candR && candR.cost < best.cost) best = candR;
          }
        }
      }
    }

    // Convexity-guaranteed fallback pass if noisy live butterfly dipped negative
    if (!best) {
      for (let mi = 0; mi < mMults.length; mi++) {
        for (let si = 0; si < sMults.length; si++) {
          const cand = solveMsClampedV(mMults[mi] * atmMove, Math.max(0.70 * atmMove, sMults[si] * atmMove));
          if (cand && (!best || cand.cost < best.cost)) best = cand;
        }
      }
    }

    return best;
  }

  function evalSmileVol(K, F, T, fit) {
    if (fit.model === 'svi' || fit.model === 'svi_5pt') {
      const k = Math.log(K / F);
      const w = Math.max(1e-8, fit.u + fit.r * (k - fit.m) + fit.v * Math.hypot(k - fit.m, fit.s));
      return Math.max(0.02, Math.sqrt(w / T));
    }
    const zRaw = Math.log(K / F) / fit.atmMove;
    const z = 4.2 * Math.tanh(zRaw / 4.2);
    return Math.max(Math.max(0.02, 0.35 * fit.sigAtm), fit.sigAtm * (1 + fit.a * z + fit.b * z * z));
  }

  function runModelWithParams(p) {
    const F = p.F;
    const T = Math.max(MIN_DAYS, p.days) / DAYS_PER_YEAR;
    const sigmaAtm = Math.max(0.02, p.atmIv / 100);
    const atmMove = sigmaAtm * Math.sqrt(T);

    let sigP;
    let sigC;
    let putStrike = null;
    let atmStrike = null;
    let callStrike = null;
    if (p.liveSync && p.liveAnchorMeta) {
      sigP = Math.max(0.02, p.liveAnchorMeta.putIv / 100);
      sigC = Math.max(0.02, p.liveAnchorMeta.callIv / 100);
      putStrike = p.liveAnchorMeta.putStrike;
      atmStrike = p.liveAnchorMeta.atmStrike;
      callStrike = p.liveAnchorMeta.callStrike;
    } else {
      const vols = anchorVolsFromParams(sigmaAtm, p.normRr, p.normBf);
      sigP = vols.sigP;
      sigC = vols.sigC;
    }

    const vixTarget = (p.liveSync && typeof p.vixBench === 'number' && p.vixBench > 0)
      ? p.vixBench / 100
      : null;

    let fit = null;
    if (
      p.liveSync &&
      p.liveAnchorMeta &&
      Array.isArray(p.liveAnchorMeta.points5) &&
      p.liveAnchorMeta.points5.filter((pt) => pt.weight > 0).length >= 4
    ) {
      fit = fitSVI5Point(F, T, p.liveAnchorMeta.points5, { vixTarget });
    }
    if (!fit) {
      fit = fitSVI3Point(F, T, sigmaAtm, sigP, sigC, {
        putStrike,
        atmStrike,
        callStrike,
        vixTarget,
      });
    }

    const kMin = Math.max(F * 0.05, F * Math.exp(-4.5 * atmMove));
    const kMax = F * Math.exp(4.5 * atmMove);
    const dK = (kMax - kMin) / (GRID_POINTS - 1);

    const K = new Float64Array(GRID_POINTS);
    const pctMove = new Float64Array(GRID_POINTS);
    const ivSmile = new Float64Array(GRID_POINTS);
    const callPrices = new Float64Array(GRID_POINTS);
    const otmPrices = new Float64Array(GRID_POINTS);

    for (let i = 0; i < GRID_POINTS; i++) {
      const strike = kMin + i * dK;
      K[i] = strike;
      pctMove[i] = ((strike - F) / F) * 100;
      const sig = evalSmileVol(strike, F, T, fit);
      ivSmile[i] = sig;
      callPrices[i] = bsCall(F, strike, T, sig);
      otmPrices[i] = strike < F ? bsPut(F, strike, T, sig) : callPrices[i];
    }

    const pSmile = new Float64Array(GRID_POINTS);
    const pFlat = new Float64Array(GRID_POINTS);
    const cdfSmile = new Float64Array(GRID_POINTS);

    let minRawDensity = Infinity;
    let sumSmile = 0;
    let sumFlat = 0;
    const invSqrt2Pi = 1 / Math.sqrt(2 * Math.PI);

    for (let i = 0; i < GRID_POINTS; i++) {
      let d2 = 0;
      if (i > 0 && i < GRID_POINTS - 1) {
        d2 = (callPrices[i + 1] - 2 * callPrices[i] + callPrices[i - 1]) / (dK * dK);
      }
      if (i > 2 && i < GRID_POINTS - 3 && d2 < minRawDensity) {
        minRawDensity = d2;
      }
      const floored = Math.max(0, d2);
      pSmile[i] = floored;
      sumSmile += floored * dK;

      const lnKF = Math.log(K[i] / F);
      const zFlat = (lnKF + 0.5 * atmMove * atmMove) / atmMove;
      const flatDensity = (invSqrt2Pi / (K[i] * atmMove)) * Math.exp(-0.5 * zFlat * zFlat);
      pFlat[i] = flatDensity;
      sumFlat += flatDensity * dK;
    }

    const normSmile = sumSmile > 0 ? 1 / sumSmile : 1;
    const normFlat = sumFlat > 0 ? 1 / sumFlat : 1;
    let cumProb = 0;
    for (let i = 0; i < GRID_POINTS; i++) {
      pSmile[i] *= normSmile;
      pFlat[i] *= normFlat;
      if (i > 0) {
        cumProb += 0.5 * (pSmile[i - 1] + pSmile[i]) * dK;
      }
      cdfSmile[i] = Math.min(1, Math.max(0, cumProb));
    }

    function interpQuantile(cdfArr, valArr, q) {
      if (cdfArr[0] >= q) return valArr[0];
      for (let i = 1; i < cdfArr.length; i++) {
        if (cdfArr[i] >= q) {
          const denom = cdfArr[i] - cdfArr[i - 1];
          const frac = denom > 1e-12 ? (q - cdfArr[i - 1]) / denom : 0;
          return valArr[i - 1] + frac * (valArr[i] - valArr[i - 1]);
        }
      }
      return valArr[valArr.length - 1];
    }

    const p16K = interpQuantile(cdfSmile, K, 0.16);
    const p84K = interpQuantile(cdfSmile, K, 0.84);
    const p16Pct = ((p16K - F) / F) * 100;
    const p84Pct = ((p84K - F) / F) * 100;
    const p16Pts = p16K - F;
    const p84Pts = p84K - F;
    const fullSmileSpanPct = p84Pct - p16Pct;

    const hasButterflyArb = minRawDensity < -1e-6;

    // Carr-Madan Model-Free Variance Integral
    let stripIntegral = 0;
    for (let i = 0; i < GRID_POINTS; i++) {
      const weight = (i === 0 || i === GRID_POINTS - 1) ? 0.5 : 1.0;
      stripIntegral += weight * (otmPrices[i] / (K[i] * K[i])) * dK;
    }
    const varMF = (2 / T) * stripIntegral;
    const sigmaMF = Math.sqrt(Math.max(0, varMF));

    const atmStraddle = 2 * bsCall(F, F, T, sigmaAtm);

    let maxSmileIdx = 0;
    let maxFlatIdx = 0;
    for (let i = 1; i < GRID_POINTS; i++) {
      if (pSmile[i] > pSmile[maxSmileIdx]) maxSmileIdx = i;
      if (pFlat[i] > pFlat[maxFlatIdx]) maxFlatIdx = i;
    }

    const oneSigPct = atmMove * 100;
    const twoSigPct = 2 * oneSigPct;

    let pLeftSmile = 0;
    let pLeftFlat = 0;
    let pRightSmile = 0;
    let pRightFlat = 0;
    let pInsideSmile = 0;
    let pInsideFlat = 0;
    let meanR = 0;

    for (let i = 0; i < GRID_POINTS; i++) {
      const probS = pSmile[i] * dK;
      const probF = pFlat[i] * dK;
      const m = pctMove[i];

      if (m < -twoSigPct) {
        pLeftSmile += probS;
        pLeftFlat += probF;
      } else if (m > twoSigPct) {
        pRightSmile += probS;
        pRightFlat += probF;
      }
      if (Math.abs(m) <= oneSigPct) {
        pInsideSmile += probS;
        pInsideFlat += probF;
      }
      meanR += Math.log(K[i] / F) * probS;
    }

    let m2 = 0;
    let m3 = 0;
    let m4 = 0;
    for (let i = 0; i < GRID_POINTS; i++) {
      const probS = pSmile[i] * dK;
      const diff = Math.log(K[i] / F) - meanR;
      const d2 = diff * diff;
      m2 += d2 * probS;
      m3 += d2 * diff * probS;
      m4 += d2 * d2 * probS;
    }
    const stdR = Math.sqrt(Math.max(1e-12, m2));
    const impliedSkewness = m3 / Math.pow(stdR, 3);
    const excessKurtosis = m4 / (m2 * m2) - 3;

    return {
      F,
      T,
      sigmaAtm,
      atmMove,
      oneSigPct,
      twoSigPct,
      dK,
      K,
      pctMove,
      ivSmile,
      pSmile,
      pFlat,
      cdfSmile,
      p16K,
      p84K,
      p16Pct,
      p84Pct,
      p16Pts,
      p84Pts,
      fullSmileSpanPct,
      fit,
      hasButterflyArb,
      sigmaMF,
      atmStraddle,
      modeSmileIdx: maxSmileIdx,
      modeFlatIdx: maxFlatIdx,
      pLeftSmile,
      pLeftFlat,
      pRightSmile,
      pRightFlat,
      pInsideSmile,
      pInsideFlat,
      impliedSkewness,
      excessKurtosis,
    };
  }

  function runModel() {
    return runModelWithParams(state);
  }

  // ============================================================
  // Formatting & KPI Rendering
  // ============================================================

  function formatSigned(val, decimals = 2, suffix = '') {
    if (!Number.isFinite(val)) return '--';
    const sign = val > 0 ? '+' : '';
    return `${sign}${val.toFixed(decimals)}${suffix}`;
  }

  function formatStrike(val) {
    return Math.round(val).toLocaleString('en-US');
  }

  function updateKPIs(res) {
    // 0. Arb, Source & 10Δ Pills
    if (els['prob-arb-pill'] && els['prob-arb-text']) {
      if (res.hasButterflyArb) {
        els['prob-arb-pill'].className = 'inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[10px] font-mono font-bold border bg-rose-950/80 text-rose-300 border-rose-500/60';
        els['prob-arb-text'].textContent = 'Butterfly Arb Detected';
      } else {
        els['prob-arb-pill'].className = 'inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[10px] font-mono font-bold border bg-emerald-950/80 text-emerald-300 border-emerald-700/60';
        els['prob-arb-text'].textContent = (res.fit.model === 'svi' || res.fit.model === 'svi_5pt') ? 'No-Arb Valid (SVI)' : 'No-Arb Valid';
      }
    }

    if (els['prob-source-pill']) {
      if (state.liveSync) {
        els['prob-source-pill'].textContent = state.sourceBadge;
        els['prob-source-pill'].className = 'text-[10px] font-mono font-bold tracking-wider px-2 py-0.5 rounded bg-cyan-950/90 text-cyan-300 border border-cyan-700/70';
      } else {
        els['prob-source-pill'].textContent = 'What-If Sandbox';
        els['prob-source-pill'].className = 'text-[10px] font-mono font-bold tracking-wider px-2 py-0.5 rounded bg-amber-950/90 text-amber-300 border border-amber-700/70';
      }
    }

    if (els['prob-10d-pill']) {
      const w10 = state.wing10Meta;
      if (state.liveSync && w10 && (w10.put10Iv !== null || w10.call10Iv !== null)) {
        els['prob-10d-pill'].classList.remove('hidden');
        if (w10.activeCount === 0) {
          els['prob-10d-pill'].textContent = '10Δ: Illiquid (GTH Filtered)';
          els['prob-10d-pill'].className = 'text-[10px] font-mono font-semibold px-2 py-0.5 rounded bg-amber-950/80 text-amber-300 border border-amber-700/60';
          els['prob-10d-pill'].title = '10Δ wing quotes filtered due to zero bid or wide bid/ask spread';
        } else {
          const pStr = w10.put10Iv !== null ? `P ${w10.put10Iv.toFixed(1)}%${w10.put10Liquid === false ? '*' : ''}` : 'P --';
          const cStr = w10.call10Iv !== null ? `C ${w10.call10Iv.toFixed(1)}%${w10.call10Liquid === false ? '*' : ''}` : 'C --';
          const rrStr = w10.rawRr10d !== null ? ` · RR ${formatSigned(w10.rawRr10d, 1)}pt` : '';
          els['prob-10d-pill'].textContent = `10Δ: ${pStr} · ${cStr}${rrStr}`;
          els['prob-10d-pill'].className = 'text-[10px] font-mono font-semibold px-2 py-0.5 rounded bg-slate-950/90 text-rose-300 border border-rose-700/60';
          const normStr = w10.normRr10d !== null ? `Norm 10Δ RR: ${w10.normRr10d.toFixed(2)}` : '';
          const bfStr = w10.bf10d !== null ? `10Δ BF: ${formatSigned(w10.bf10d, 1)}pt` : '';
          els['prob-10d-pill'].title = [normStr, bfStr, '* = excluded from SVI fit (illiquid)'].filter(Boolean).join(' · ');
        }
      } else {
        els['prob-10d-pill'].classList.add('hidden');
      }
    }

    // 1. ATM Expected Move
    const atmPts = res.F * res.atmMove;
    if (els['prob-kpi-atm-move']) {
      els['prob-kpi-atm-move'].textContent = `±${res.oneSigPct.toFixed(2)}%`;
    }
    if (els['prob-kpi-atm-sub']) {
      els['prob-kpi-atm-sub'].textContent = `±${Math.round(atmPts).toLocaleString('en-US')} pts · Straddle $${Math.round(res.atmStraddle).toLocaleString('en-US')}`;
    }

    // 1b. Full-Smile Move (16th-84th Percentile / 68% Asymmetric Range)
    if (els['prob-kpi-smile-move']) {
      els['prob-kpi-smile-move'].innerHTML =
        `<span class="text-rose-300">${formatSigned(res.p16Pct, 2, '%')}</span> ` +
        `<span class="text-slate-500 font-normal">/</span> ` +
        `<span class="text-emerald-300">${formatSigned(res.p84Pct, 2, '%')}</span>`;
    }
    if (els['prob-kpi-smile-sub']) {
      els['prob-kpi-smile-sub'].textContent =
        `${formatStrike(res.p16K)}–${formatStrike(res.p84K)} · ${formatSigned(res.p16Pts, 0)}/${formatSigned(res.p84Pts, 0)} pts`;
      els['prob-kpi-smile-sub'].title =
        `16th–84th Percentile (68% Full-Smile Range): ${formatSigned(res.p16Pct, 2, '%')} to ${formatSigned(res.p84Pct, 2, '%')} ` +
        `(${formatStrike(res.p16K)}–${formatStrike(res.p84K)} · Span ${res.fullSmileSpanPct.toFixed(2)}% · Half ±${(res.fullSmileSpanPct * 0.5).toFixed(2)}%)`;
    }

    // 2. Model-Free IV vs Live VIX Benchmark
    const mfPct = res.sigmaMF * 100;
    const spreadVol = mfPct - state.atmIv;
    const mfMovePct = res.sigmaMF * Math.sqrt(res.T) * 100;
    if (els['prob-kpi-mf-iv']) {
      els['prob-kpi-mf-iv'].textContent = `${mfPct.toFixed(2)}%`;
    }
    if (els['prob-kpi-mf-spread']) {
      els['prob-kpi-mf-spread'].textContent = `${formatSigned(spreadVol, 2)} vs ATM`;
      els['prob-kpi-mf-spread'].className = `px-1.5 py-0.2 rounded text-[10px] font-semibold shrink-0 whitespace-nowrap ${
        spreadVol >= 0 ? 'bg-cyan-500/15 text-cyan-300' : 'bg-amber-500/15 text-amber-300'
      }`;
    }
    if (els['prob-kpi-mf-bench']) {
      if (typeof state.vixBench === 'number' && state.vixBench > 0) {
        const diffVix = mfPct - state.vixBench;
        const benchLbl = String(state.vixLabel || 'VIX').replace(/\s*\(GTH\)/i, '');
        els['prob-kpi-mf-bench'].textContent = `${benchLbl} ${state.vixBench.toFixed(2)}% (${formatSigned(diffVix, 2)})`;
        els['prob-kpi-mf-bench'].title = `${state.vixLabel} ${state.vixBench.toFixed(2)}% (${formatSigned(diffVix, 2)})`;
      } else {
        els['prob-kpi-mf-bench'].textContent = `1σ: ±${mfMovePct.toFixed(2)}%`;
        els['prob-kpi-mf-bench'].title = '';
      }
    }

    // 3. Mode (Peak Prob)
    const modeSmilePct = res.pctMove[res.modeSmileIdx];
    const modeSmilePts = res.K[res.modeSmileIdx] - res.F;
    const modeFlatPct = res.pctMove[res.modeFlatIdx];
    if (els['prob-kpi-mode']) {
      els['prob-kpi-mode'].textContent = formatSigned(modeSmilePct, 2, '%');
    }
    if (els['prob-kpi-mode-sub']) {
      els['prob-kpi-mode-sub'].textContent = `${formatSigned(modeSmilePts, 0)} pts · Flat: ${formatSigned(modeFlatPct, 2, '%')}`;
    }

    // 4. Left Tail (< -2σ)
    const leftMult = res.pLeftFlat > 1e-6 ? res.pLeftSmile / res.pLeftFlat : 1;
    const kM2 = res.F * (1 - 2 * res.atmMove);
    if (els['prob-kpi-left-tail']) {
      els['prob-kpi-left-tail'].textContent = `${(res.pLeftSmile * 100).toFixed(2)}%`;
    }
    if (els['prob-kpi-left-mult']) {
      els['prob-kpi-left-mult'].textContent = `${leftMult.toFixed(2)}x flat`;
    }
    if (els['prob-kpi-left-flat']) {
      els['prob-kpi-left-flat'].textContent = `Flat: ${(res.pLeftFlat * 100).toFixed(2)}% · <${formatStrike(kM2)}`;
    }

    // 5. Right Tail (> +2σ)
    const rightMult = res.pRightFlat > 1e-6 ? res.pRightSmile / res.pRightFlat : 1;
    const kP2 = res.F * (1 + 2 * res.atmMove);
    if (els['prob-kpi-right-tail']) {
      els['prob-kpi-right-tail'].textContent = `${(res.pRightSmile * 100).toFixed(2)}%`;
    }
    if (els['prob-kpi-right-mult']) {
      els['prob-kpi-right-mult'].textContent = `${rightMult.toFixed(2)}x flat`;
    }
    if (els['prob-kpi-right-flat']) {
      els['prob-kpi-right-flat'].textContent = `Flat: ${(res.pRightFlat * 100).toFixed(2)}% · >${formatStrike(kP2)}`;
    }

    // 6. Inside ±1σ & Moments
    if (els['prob-kpi-inside-1sig']) {
      els['prob-kpi-inside-1sig'].innerHTML = `${(res.pInsideSmile * 100).toFixed(1)}% <span class="text-[11px] font-normal text-slate-400">(Flat ${(res.pInsideFlat * 100).toFixed(1)}%)</span>`;
    }
    if (els['prob-kpi-moments']) {
      els['prob-kpi-moments'].textContent = `Skew: ${formatSigned(res.impliedSkewness, 2)} · ExKurt: ${formatSigned(res.excessKurtosis, 2)}`;
    }
  }

  // ============================================================
  // Dual Synchronized Plotly Charts
  // ============================================================

  function renderCharts(res) {
    if (!els['prob-smile-chart'] || !els['prob-pdf-chart'] || typeof Plotly === 'undefined') return;

    const isPct = state.xAxisMode === 'pct';
    const xArr = Array.from(isPct ? res.pctMove : res.K);
    const ivArr = Array.from(res.ivSmile, (v) => v * 100);
    const flatIvArr = new Array(GRID_POINTS).fill(state.atmIv);

    const densityScale = isPct ? res.F / 100 : 1;
    const pdfSmileArr = Array.from(res.pSmile, (v) => v * densityScale);
    const pdfFlatArr = Array.from(res.pFlat, (v) => v * densityScale);

    const xFwd = isPct ? 0 : res.F;
    const xM1 = isPct ? -res.oneSigPct : res.F * (1 - res.atmMove);
    const xP1 = isPct ? res.oneSigPct : res.F * (1 + res.atmMove);
    const xM2 = isPct ? -res.twoSigPct : res.F * (1 - 2 * res.atmMove);
    const xP2 = isPct ? res.twoSigPct : res.F * (1 + 2 * res.atmMove);
    const xMode = isPct ? res.pctMove[res.modeSmileIdx] : res.K[res.modeSmileIdx];
    const xP16 = isPct ? res.p16Pct : res.p16K;
    const xP84 = isPct ? res.p84Pct : res.p84K;

    const xMinView = isPct ? -3.6 * res.oneSigPct : Math.max(res.K[0], res.F * (1 - 3.6 * res.atmMove));
    const xMaxView = isPct ? 3.6 * res.oneSigPct : res.F * (1 + 3.6 * res.atmMove);

    const smileCustom = xArr.map((_, i) => [
      res.K[i].toFixed(0),
      formatSigned(res.pctMove[i], 2, '%'),
      formatSigned(ivArr[i] - state.atmIv, 2, ' vol'),
    ]);

    const pdfCustom = xArr.map((_, i) => [
      res.K[i].toFixed(0),
      formatSigned(res.pctMove[i], 2, '%'),
      pdfFlatArr[i].toFixed(4),
      `${(res.cdfSmile[i] * 100).toFixed(1)}%`,
      `${((1 - res.cdfSmile[i]) * 100).toFixed(1)}%`,
    ]);

    const refLines = [
      { x: xM2, color: 'rgba(251, 113, 133, 0.35)', dash: 'dot', label: '-2σ' },
      { x: xM1, color: 'rgba(148, 163, 184, 0.25)', dash: 'dot', label: '-1σ' },
      { x: xFwd, color: 'rgba(241, 245, 249, 0.35)', dash: 'dash', label: 'Fwd' },
      { x: xP1, color: 'rgba(148, 163, 184, 0.25)', dash: 'dot', label: '+1σ' },
      { x: xP2, color: 'rgba(52, 211, 153, 0.35)', dash: 'dot', label: '+2σ' },
    ];

    const smileShapes = refLines.map((r) => ({
      type: 'line',
      x0: r.x,
      x1: r.x,
      y0: 0,
      y1: 1,
      yref: 'paper',
      line: { color: r.color, width: 1, dash: r.dash },
    }));

    const smileAnnotations = refLines.map((r) => ({
      x: r.x,
      y: 1,
      yref: 'paper',
      text: r.label,
      showarrow: false,
      yshift: 8,
      font: { family: 'monospace', size: 10, color: '#94a3b8' },
    }));

    if (typeof state.vixBench === 'number' && state.vixBench > 0) {
      smileShapes.push({
        type: 'line',
        x0: xMinView,
        x1: xMaxView,
        y0: state.vixBench,
        y1: state.vixBench,
        line: { color: 'rgba(251, 191, 36, 0.65)', width: 1.4, dash: 'dot' },
      });
      smileAnnotations.push({
        x: xMaxView,
        y: state.vixBench,
        xanchor: 'right',
        yanchor: 'bottom',
        text: `${state.vixLabel} ${state.vixBench.toFixed(2)}%`,
        showarrow: false,
        xshift: -4,
        yshift: 2,
        font: { family: 'monospace', size: 10, color: '#fbbf24' },
        bgcolor: 'rgba(11, 15, 25, 0.85)',
      });
    }

    const smileTraces = [
      {
        x: xArr,
        y: flatIvArr,
        name: 'Flat ATM IV',
        type: 'scatter',
        mode: 'lines',
        line: { color: '#a78bfa', width: 1.8, dash: 'dash' },
        hoverinfo: 'skip',
      },
      {
        x: xArr,
        y: ivArr,
        name: res.fit.model === 'svi_5pt' ? '5-Pt SVI Smile σ(K)' : (res.fit.model === 'svi' ? 'SVI Vol Smile σ(K)' : 'Vol Smile σ(K)'),
        type: 'scatter',
        mode: 'lines',
        line: { color: '#22d3ee', width: 2.5 },
        customdata: smileCustom,
        hovertemplate:
          '<b>Strike:</b> %{customdata[0]} (%{customdata[1]})<br>' +
          '<b>Smile IV:</b> %{y:.2f}% (%{customdata[2]})<extra></extra>',
      },
    ];

    if (state.liveSync && Array.isArray(state.anchors10d) && state.anchors10d.length) {
      const wX = [];
      const wY = [];
      const wColors = [];
      const wSymbols = [];
      const wCustom = [];
      state.anchors10d.forEach((pt) => {
        if (!pt || !(pt.K > 0) || !(pt.iv > 0)) return;
        const pct = ((pt.K - res.F) / res.F) * 100;
        wX.push(isPct ? pct : pt.K);
        wY.push(pt.iv);
        const isLiq = pt.liquid !== false;
        wColors.push(pt.label.includes('Put') ? '#f43f5e' : '#10b981');
        wSymbols.push(isLiq ? 'star' : 'diamond-open');
        const spreadTxt = typeof pt.spreadPct === 'number' ? ` · Spread ${(pt.spreadPct * 100).toFixed(1)}%` : '';
        wCustom.push([
          pt.label,
          Math.round(pt.K),
          formatSigned(pct, 2, '%'),
          typeof pt.delta === 'number' ? pt.delta.toFixed(3) : '--',
          isLiq ? `Fitted${spreadTxt}` : 'Illiquid / Excluded from Fit',
        ]);
      });
      if (wX.length) {
        smileTraces.push({
          x: wX,
          y: wY,
          name: 'Live 10Δ Wings',
          type: 'scatter',
          mode: 'markers',
          marker: {
            size: 11,
            symbol: wSymbols,
            color: wColors,
            line: { color: '#f8fafc', width: 1.2 },
          },
          customdata: wCustom,
          hovertemplate:
            '<b>%{customdata[0]}:</b> K=%{customdata[1]} (%{customdata[2]})<br>' +
            '<b>Quote IV:</b> %{y:.2f}% · Δ %{customdata[3]}<br>' +
            '<b>Status:</b> %{customdata[4]}<extra></extra>',
        });
      }
    }

    if (state.liveSync && Array.isArray(state.anchors) && state.anchors.length) {
      const aX = [];
      const aY = [];
      const aColors = [];
      const aCustom = [];
      state.anchors.forEach((pt) => {
        if (!pt || !(pt.K > 0) || !(pt.iv > 0)) return;
        const pct = ((pt.K - res.F) / res.F) * 100;
        aX.push(isPct ? pct : pt.K);
        aY.push(pt.iv);
        aColors.push(pt.label.includes('Put') ? '#fb7185' : (pt.label.includes('Call') ? '#34d399' : '#f1f5f9'));
        aCustom.push([
          pt.label,
          Math.round(pt.K),
          formatSigned(pct, 2, '%'),
          typeof pt.delta === 'number' ? pt.delta.toFixed(3) : '--',
        ]);
      });
      if (aX.length) {
        smileTraces.push({
          x: aX,
          y: aY,
          name: 'Live 25Δ Quotes',
          type: 'scatter',
          mode: 'markers',
          marker: {
            size: 9,
            symbol: 'diamond',
            color: aColors,
            line: { color: '#0b0f19', width: 1.5 },
          },
          customdata: aCustom,
          hovertemplate:
            '<b>%{customdata[0]}:</b> K=%{customdata[1]} (%{customdata[2]})<br>' +
            '<b>Quote IV:</b> %{y:.2f}% · Δ %{customdata[3]}<extra></extra>',
        });
      }
    }

    const getChartH = (el, defH) => {
      if (els['card-panel-prob-dist'] && els['card-panel-prob-dist'].classList.contains('chart-card-fullscreen') && el) {
        const h = Math.floor(el.getBoundingClientRect().height);
        if (h > 120) return h;
      }
      return defH;
    };

    const smileLayout = {
      autosize: true,
      height: getChartH(els['prob-smile-chart'], 450),
      paper_bgcolor: 'rgba(0,0,0,0)',
      plot_bgcolor: '#0b0f19',
      font: { family: 'Inter, -apple-system, sans-serif', color: '#94a3b8', size: 11 },
      margin: { t: 54, r: 12, b: 44, l: 48 },
      dragmode: false,
      hovermode: 'x unified',
      hoverlabel: {
        bgcolor: '#131a2a',
        bordercolor: '#2d3c54',
        font: { family: 'monospace', size: 11, color: '#f1f5f9' },
      },
      xaxis: {
        title: {
          text: isPct ? '% Move from Forward' : `${state.assetPair} Price Level (K)`,
          font: { size: 11, color: '#cbd5e1' },
          standoff: 8,
        },
        range: [xMinView, xMaxView],
        fixedrange: true,
        ticksuffix: isPct ? '%' : '',
        gridcolor: '#162032',
        zeroline: false,
        linecolor: '#1e293b',
        tickfont: { family: 'monospace', size: 10 },
      },
      yaxis: {
        title: { text: 'IV (%)', font: { size: 11, color: '#94a3b8' } },
        ticksuffix: '%',
        fixedrange: true,
        gridcolor: '#162032',
        zeroline: false,
        linecolor: '#1e293b',
        tickfont: { family: 'monospace', size: 10 },
      },
      legend: {
        orientation: 'h',
        x: 0,
        y: 1.07,
        yanchor: 'bottom',
        font: { size: 9.5, color: '#cbd5e1' },
        bgcolor: 'rgba(0,0,0,0)',
      },
      shapes: smileShapes,
      annotations: smileAnnotations,
    };

    Plotly.react(els['prob-smile-chart'], smileTraces, smileLayout, {
      responsive: true,
      displayModeBar: false,
      scrollZoom: false,
      doubleClick: false,
    });

    // Chart 2: Implied PDF
    const leftTailX = [];
    const leftTailY = [];
    const rightTailX = [];
    const rightTailY = [];

    for (let i = 0; i < GRID_POINTS; i++) {
      if (res.pctMove[i] <= -res.twoSigPct) {
        leftTailX.push(xArr[i]);
        leftTailY.push(pdfSmileArr[i]);
      }
      if (res.pctMove[i] >= res.twoSigPct) {
        rightTailX.push(xArr[i]);
        rightTailY.push(pdfSmileArr[i]);
      }
    }

    const pdfTraces = [
      {
        x: leftTailX,
        y: leftTailY,
        name: 'Left Tail (< −2σ)',
        type: 'scatter',
        mode: 'lines',
        line: { color: 'rgba(251, 113, 133, 0.7)', width: 1 },
        fill: 'tozeroy',
        fillcolor: 'rgba(251, 113, 133, 0.30)',
        hoverinfo: 'skip',
      },
      {
        x: rightTailX,
        y: rightTailY,
        name: 'Right Tail (> +2σ)',
        type: 'scatter',
        mode: 'lines',
        line: { color: 'rgba(52, 211, 153, 0.7)', width: 1 },
        fill: 'tozeroy',
        fillcolor: 'rgba(52, 211, 153, 0.28)',
        hoverinfo: 'skip',
      },
      {
        x: xArr,
        y: pdfFlatArr,
        name: 'Flat-Vol Log-Normal PDF',
        type: 'scatter',
        mode: 'lines',
        line: { color: '#a78bfa', width: 2, dash: 'dash' },
        hoverinfo: 'skip',
      },
      {
        x: xArr,
        y: pdfSmileArr,
        name: 'Smile-Implied PDF',
        type: 'scatter',
        mode: 'lines',
        line: { color: '#22d3ee', width: 2.5 },
        fill: 'tozeroy',
        fillcolor: 'rgba(34, 211, 238, 0.11)',
        customdata: pdfCustom,
        hovertemplate:
          '<b>Strike:</b> %{customdata[0]} (%{customdata[1]})<br>' +
          '<b>Smile PDF:</b> %{y:.4f} · <b>Flat:</b> %{customdata[2]}<br>' +
          '<b>P(&lt; K):</b> %{customdata[3]} · <b>P(&gt; K):</b> %{customdata[4]}<extra></extra>',
      },
    ];

    const pdfShapes = [
      {
        type: 'rect',
        x0: xP16,
        x1: xP84,
        y0: 0,
        y1: 1,
        yref: 'paper',
        fillcolor: 'rgba(56, 189, 248, 0.065)',
        line: { width: 0 },
        layer: 'below',
      },
      {
        type: 'line',
        x0: xP16,
        x1: xP16,
        y0: 0,
        y1: 1,
        yref: 'paper',
        line: { color: 'rgba(251, 113, 133, 0.65)', width: 1.35, dash: 'dashdot' },
      },
      {
        type: 'line',
        x0: xP84,
        x1: xP84,
        y0: 0,
        y1: 1,
        yref: 'paper',
        line: { color: 'rgba(52, 211, 153, 0.65)', width: 1.35, dash: 'dashdot' },
      },
      {
        type: 'line',
        x0: xFwd,
        x1: xFwd,
        y0: 0,
        y1: 1,
        yref: 'paper',
        line: { color: 'rgba(241, 245, 249, 0.4)', width: 1.2, dash: 'dash' },
      },
      {
        type: 'line',
        x0: xMode,
        x1: xMode,
        y0: 0,
        y1: 1,
        yref: 'paper',
        line: { color: '#fbbf24', width: 1.6, dash: 'dot' },
      },
    ];

    const modePct = res.pctMove[res.modeSmileIdx];
    const pdfAnnotations = [
      {
        x: xFwd,
        y: 1,
        yref: 'paper',
        text: 'Fwd (0%)',
        showarrow: false,
        yshift: 10,
        font: { family: 'monospace', size: 10, color: '#cbd5e1' },
      },
      {
        x: xMode,
        y: 0.92,
        yref: 'paper',
        text: `Mode ${formatSigned(modePct, 1, '%')}`,
        showarrow: false,
        xanchor: modePct >= 0 ? 'left' : 'right',
        xshift: modePct >= 0 ? 6 : -6,
        font: { family: 'monospace', size: 10, color: '#fbbf24' },
        bgcolor: 'rgba(19, 26, 42, 0.85)',
        bordercolor: 'rgba(251, 191, 36, 0.4)',
        borderwidth: 1,
        borderpad: 2,
      },
      {
        x: xP16,
        y: 0.78,
        yref: 'paper',
        text: isPct ? `16th (${formatSigned(res.p16Pct, 2, '%')})` : `16th (${formatStrike(res.p16K)})`,
        showarrow: false,
        xanchor: 'right',
        xshift: -5,
        font: { family: 'monospace', size: 10, color: '#fda4af' },
        bgcolor: 'rgba(19, 26, 42, 0.85)',
        bordercolor: 'rgba(251, 113, 133, 0.45)',
        borderwidth: 1,
        borderpad: 2,
      },
      {
        x: xP84,
        y: 0.78,
        yref: 'paper',
        text: isPct ? `84th (${formatSigned(res.p84Pct, 2, '%')})` : `84th (${formatStrike(res.p84K)})`,
        showarrow: false,
        xanchor: 'left',
        xshift: 5,
        font: { family: 'monospace', size: 10, color: '#6ee7b7' },
        bgcolor: 'rgba(19, 26, 42, 0.85)',
        bordercolor: 'rgba(52, 211, 153, 0.45)',
        borderwidth: 1,
        borderpad: 2,
      },
    ];

    const pdfLayout = {
      autosize: true,
      height: getChartH(els['prob-pdf-chart'], 450),
      paper_bgcolor: 'rgba(0,0,0,0)',
      plot_bgcolor: '#0b0f19',
      font: { family: 'Inter, -apple-system, sans-serif', color: '#94a3b8', size: 11 },
      margin: { t: 26, r: 16, b: 44, l: 54 },
      dragmode: false,
      hovermode: 'x unified',
      hoverlabel: {
        bgcolor: '#131a2a',
        bordercolor: '#2d3c54',
        font: { family: 'monospace', size: 11, color: '#f1f5f9' },
      },
      xaxis: {
        title: {
          text: isPct ? '% Move from Forward' : `${state.assetPair} Underlying Price Level (K)`,
          font: { size: 11, color: '#cbd5e1' },
          standoff: 8,
        },
        range: [xMinView, xMaxView],
        fixedrange: true,
        ticksuffix: isPct ? '%' : '',
        gridcolor: '#162032',
        zeroline: false,
        linecolor: '#1e293b',
        tickfont: { family: 'monospace', size: 10 },
      },
      yaxis: {
        title: {
          text: isPct ? 'Density (per 1% move)' : 'Density (per 1 pt)',
          font: { size: 11, color: '#94a3b8' },
        },
        rangemode: 'tozero',
        fixedrange: true,
        gridcolor: '#162032',
        zeroline: false,
        linecolor: '#1e293b',
        tickfont: { family: 'monospace', size: 10 },
      },
      legend: {
        orientation: 'h',
        x: 0,
        y: 1.12,
        font: { size: 10.5, color: '#cbd5e1' },
        bgcolor: 'rgba(0,0,0,0)',
      },
      shapes: pdfShapes,
      annotations: pdfAnnotations,
    };

    Plotly.react(els['prob-pdf-chart'], pdfTraces, pdfLayout, {
      responsive: true,
      displayModeBar: false,
      scrollZoom: false,
      doubleClick: false,
    });
  }

  // ============================================================
  // Control Sync & Live Dashboard Ingestion
  // ============================================================

  function syncForwardBounds(F) {
    const slider = els['prob-slider-fwd'];
    if (!slider || !Number.isFinite(F) || F <= 0) return;
    const step = F > 10000 ? 100 : 25;
    const minVal = Math.max(100, Math.round((F * 0.75) / 50) * 50);
    const maxVal = Math.round((F * 1.25) / 50) * 50;
    slider.min = String(minVal);
    slider.max = String(Math.max(minVal + step * 4, maxVal));
    slider.step = String(step);
    slider.value = String(Math.round(F / step) * step);
  }

  function syncControlReadouts() {
    if (els['prob-val-fwd']) els['prob-val-fwd'].textContent = Math.round(state.F).toLocaleString('en-US');
    if (els['prob-hint-fwd']) {
      els['prob-hint-fwd'].textContent = state.liveSync ? state.spotHint : 'Manual What-If forward';
    }
    if (els['prob-val-days']) els['prob-val-days'].textContent = formatDaysLabel(state.days);
    if (els['prob-val-atm-iv']) els['prob-val-atm-iv'].textContent = `${state.atmIv.toFixed(2)}%`;

    const rawRrPts = state.atmIv * state.normRr;
    if (els['prob-val-skew']) {
      els['prob-val-skew'].textContent = `${formatSigned(state.normRr, 2)} (${formatSigned(rawRrPts, 1)}pt)`;
    }

    const rawBfPts = state.atmIv * state.normBf;
    if (els['prob-val-curv']) {
      els['prob-val-curv'].textContent = `${state.normBf.toFixed(3)} (${formatSigned(rawBfPts, 1)}pt)`;
    }

    if (els['prob-slider-fwd']) {
      const sMin = Number(els['prob-slider-fwd'].min);
      const sMax = Number(els['prob-slider-fwd'].max);
      if (state.F < sMin || state.F > sMax) syncForwardBounds(state.F);
      else els['prob-slider-fwd'].value = String(state.F);
    }
    if (els['prob-slider-days']) els['prob-slider-days'].value = String(Math.min(252, Math.max(1, Math.round(state.days))));
    if (els['prob-slider-atm-iv']) els['prob-slider-atm-iv'].value = String(state.atmIv);
    if (els['prob-slider-skew']) els['prob-slider-skew'].value = String(state.normRr);
    if (els['prob-slider-curv']) els['prob-slider-curv'].value = String(state.normBf);

    els.dayChips.forEach((chip) => {
      const active = Math.abs(Number(chip.dataset.probDays) - state.days) < 0.05;
      chip.className = `prob-day-chip flex-1 font-mono text-[10px] py-0.5 rounded border text-center transition cursor-pointer ${
        active
          ? 'bg-cyan-500/20 text-cyan-300 border-cyan-500/50 font-bold'
          : 'bg-slate-950 text-slate-400 border-slate-800 hover:text-white hover:border-slate-700'
      }`;
    });

    els.presetBtns.forEach((btn) => {
      const key = btn.dataset.probPreset;
      let isActive = false;
      if (key === 'live') {
        isActive = state.liveSync;
      } else if (!state.liveSync && PRESETS[key]) {
        const p = PRESETS[key];
        isActive = Math.abs(p.normRr - state.normRr) < 1e-4 && Math.abs(p.normBf - state.normBf) < 1e-4;
      }
      if (key === 'live') {
        btn.className = `prob-preset-btn px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition cursor-pointer ${
          isActive
            ? 'bg-emerald-500/20 border-emerald-500/60 text-emerald-300'
            : 'bg-slate-950/80 border-slate-800 text-slate-400 hover:text-white hover:border-slate-700'
        }`;
      } else {
        btn.className = `prob-preset-btn px-2.5 py-1 rounded-lg text-[11px] font-medium border transition cursor-pointer ${
          isActive
            ? 'bg-cyan-500/20 border-cyan-500/50 text-cyan-300 font-semibold'
            : 'bg-slate-950/80 border-slate-800 text-slate-400 hover:text-white hover:border-slate-700'
        }`;
      }
    });

    // Tenor pills
    els.tenorBtns.forEach((btn) => {
      const tKey = btn.dataset.probTenor;
      const isAct = state.liveSync && state.activeTenor === tKey;
      btn.className = `prob-tenor-btn px-2 py-0.5 rounded-md text-[10px] font-mono transition cursor-pointer whitespace-nowrap ${
        isAct
          ? 'bg-cyan-500 text-black font-bold shadow-sm'
          : 'text-slate-400 hover:text-white font-semibold'
      }`;
    });

    if (els['btn-prob-tenor-expiry']) {
      if (state.customExpirySlot) {
        els['btn-prob-tenor-expiry'].classList.remove('hidden');
        const sd = state.customExpirySlot.data || {};
        const iso = state.customExpirySlot.iso_date || sd.iso_date || '';
        const dteDisp = (typeof sd.dte_exact === 'number' && sd.dte_exact > 0)
          ? sd.dte_exact
          : ((typeof sd.t_cal === 'number' && sd.t_cal > 0)
            ? sd.t_cal * DAYS_PER_YEAR
            : ((typeof state.customExpirySlot.pt?.t_cal === 'number' && state.customExpirySlot.pt.t_cal > 0)
              ? state.customExpirySlot.pt.t_cal * DAYS_PER_YEAR
              : (sd.dte_days ?? state.customExpirySlot.dte_days)));
        els['btn-prob-tenor-expiry'].textContent = iso ? `${iso.slice(5)}${typeof dteDisp === 'number' && dteDisp > 0 ? ` (${formatDaysLabel(dteDisp)})` : ''}` : 'Expiry';
      } else {
        els['btn-prob-tenor-expiry'].classList.add('hidden');
      }
    }

    if (els['btn-prob-live-sync']) {
      els['btn-prob-live-sync'].className = `px-2 py-1 rounded-md text-[10px] font-mono font-semibold border transition cursor-pointer whitespace-nowrap ${
        state.liveSync
          ? 'bg-emerald-950/80 text-emerald-300 border-emerald-700/70'
          : 'bg-amber-500/20 text-amber-300 border-amber-500/60 hover:bg-amber-500/30'
      }`;
      els['btn-prob-live-sync'].textContent = state.liveSync ? '● Live Sync' : '↺ Live Sync';
    }

    if (els['btn-prob-axis-pct'] && els['btn-prob-axis-price']) {
      const isPct = state.xAxisMode === 'pct';
      els['btn-prob-axis-pct'].className = `px-2 py-0.5 rounded text-[10px] font-semibold transition cursor-pointer ${
        isPct ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/40' : 'text-slate-400 hover:text-white border border-transparent'
      }`;
      els['btn-prob-axis-price'].className = `px-2 py-0.5 rounded text-[10px] font-semibold transition cursor-pointer ${
        !isPct ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/40' : 'text-slate-400 hover:text-white border border-transparent'
      }`;
    }

    if (els['prob-smile-meta']) {
      const modeStr = state.liveSync ? `${state.assetPair} ${state.activeTenor.toUpperCase()} SVI Calibration` : 'Manual What-If Smile';
      const has5pt = Boolean(state.liveSync && state.wing10Meta && state.wing10Meta.activeCount > 0);
      const metaText = `${modeStr} · ${has5pt ? '10Δ / 25Δ / ATM · 5-Pt Fit' : '25Δ Put / ATM / 25Δ Call'}`;
      els['prob-smile-meta'].textContent = metaText;
      els['prob-smile-meta'].title = metaText;
    }
  }

  function updateAll() {
    if (!state.initialized) return;
    syncControlReadouts();
    const res = runModel();
    updateKPIs(res);
    renderCharts(res);
  }

  function maybeAutoRecenterStrikes(spxSpot, smile, tenorKey) {
    if (!spxSpot || !smile || !(smile.atm_strike > 0) || state.autoRecenterInFlight) return;
    const driftPts = Math.abs(Number(spxSpot) - Number(smile.atm_strike));
    const threshold = tenorKey === 'd1' ? 15 : 25;
    if (driftPts < threshold) return;
    const now = Date.now();
    if (now - state.lastAutoRecenterTs < 90000) return;

    state.autoRecenterInFlight = true;
    state.lastAutoRecenterTs = now;
    fetch('/api/recalibrate_25d_skew', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ asset: 'SPX', mode: 'spot' }),
    })
      .catch(() => {})
      .finally(() => {
        state.autoRecenterInFlight = false;
      });
  }

  function extractTenorSnapshot(tenorKey, payload, meta) {
    const m = meta || {};
    const pair = m.assetPair || 'SPX';
    const isHistorical = Boolean(m.isHistorical);
    const optTsData = m.optTsData || null;
    const eodFb = m.skewEodFallback || null;
    const isGthSpx = Boolean(
      !isHistorical &&
      m.isGthEnabled &&
      payload &&
      payload.gth &&
      (payload.session_status === 'GTH_ACTIVE' || payload.session_status === 'OVERNIGHT_ES_ONLY') &&
      typeof payload.gth.synthetic_spx === 'number' &&
      payload.gth.synthetic_spx > 0
    );
    const isGthVix = Boolean(
      !isHistorical &&
      m.isGthEnabled &&
      payload &&
      payload.gth &&
      payload.session_status === 'GTH_ACTIVE' &&
      typeof payload.gth.vix === 'number' &&
      payload.gth.vix > 0
    );
    const spotHint = isGthSpx
      ? 'GTH ES-Adj forward (r=4.5%, q=1.3%)'
      : 'Carry-adjusted forward (r=4.5%, q=1.3%)';

    function buildSmileAnchorsBundle(smile, F, days) {
      const T = Math.max(MIN_DAYS, days) / DAYS_PER_YEAR;
      const sqrtT = Math.sqrt(T);
      const sigAtm = Number(smile.atm_iv) / 100;
      const sigP = Number(smile.put_iv) / 100;
      const sigC = Number(smile.call_iv) / 100;

      const hasAtmStrike = typeof smile.atm_strike === 'number' && smile.atm_strike > 0;
      const kAtm = hasAtmStrike ? Math.log(smile.atm_strike / F) : 0;

      const kP = (smile.put_strike && smile.put_strike > 0 && (hasAtmStrike ? smile.put_strike < smile.atm_strike : smile.put_strike < F))
        ? Math.log(smile.put_strike / F)
        : (-0.6745 * sigP * sqrtT + 0.5 * sigP * sigP * T);
      const kC = (smile.call_strike && smile.call_strike > 0 && (hasAtmStrike ? smile.call_strike > smile.atm_strike : smile.call_strike > F))
        ? Math.log(smile.call_strike / F)
        : (0.6745 * sigC * sqrtT + 0.5 * sigC * sigC * T);

      const points5 = [
        { label: '25Δ Put', k: kP, sig: sigP, weight: 3.0 },
        { label: 'ATM', k: kAtm, sig: sigAtm, weight: 8.0 },
        { label: '25Δ Call', k: kC, sig: sigC, weight: 3.0 },
      ];

      const anchors = (smile.put_strike && smile.atm_strike && smile.call_strike)
        ? [
            { label: '25Δ Put', K: smile.put_strike, iv: smile.put_iv, delta: smile.put_delta },
            { label: 'ATM', K: smile.atm_strike, iv: smile.atm_iv, delta: smile.atm_delta },
            { label: '25Δ Call', K: smile.call_strike, iv: smile.call_iv, delta: smile.call_delta },
          ]
        : null;

      const anchors10d = [];
      let active10Count = 0;

      const add10dLeg = (label, kStrike, ivPct, delVal, midVal, liqFlag, spreadPct, zEst) => {
        if (!(typeof ivPct === 'number' && ivPct > 0)) return;
        const sig = ivPct / 100;
        const refBase = hasAtmStrike ? smile.atm_strike : F;
        const isValidStrike = kStrike && kStrike > 0 && (zEst < 0 ? kStrike < refBase : kStrike > refBase);
        const kLog = isValidStrike ? Math.log(kStrike / F) : (zEst * sig * sqrtT + 0.5 * sig * sig * T);
        const effStrike = isValidStrike ? kStrike : F * Math.exp(kLog);
        const isLiq = liqFlag !== false;
        let wt = 0;
        if (isLiq) {
          wt = (typeof spreadPct === 'number')
            ? Math.min(1.6, Math.max(0.30, 0.12 / Math.max(0.05, spreadPct)))
            : 1.4;
          active10Count += 1;
        }
        points5.push({ label, k: kLog, sig, weight: wt });
        anchors10d.push({
          label,
          K: effStrike,
          iv: ivPct,
          delta: delVal,
          mid: midVal,
          liquid: isLiq,
          spreadPct,
        });
      };

      add10dLeg(
        '10Δ Put',
        smile.put10_strike,
        smile.put10_iv,
        smile.put10_delta,
        smile.put10_mid,
        smile.put10_liquid,
        smile.put10_spread_pct,
        -1.28155
      );
      add10dLeg(
        '10Δ Call',
        smile.call10_strike,
        smile.call10_iv,
        smile.call10_delta,
        smile.call10_mid,
        smile.call10_liquid,
        smile.call10_spread_pct,
        +1.28155
      );

      const wing10Meta = (typeof smile.put10_iv === 'number' || typeof smile.call10_iv === 'number')
        ? {
            put10Iv: typeof smile.put10_iv === 'number' ? Number(smile.put10_iv) : null,
            call10Iv: typeof smile.call10_iv === 'number' ? Number(smile.call10_iv) : null,
            rawRr10d: typeof smile.raw_rr_10d === 'number' ? Number(smile.raw_rr_10d) : null,
            normRr10d: typeof smile.norm_rr_10d === 'number' ? Number(smile.norm_rr_10d) : null,
            bf10d: typeof smile.butterfly_10d === 'number' ? Number(smile.butterfly_10d) : null,
            put10Liquid: smile.put10_liquid,
            call10Liquid: smile.call10_liquid,
            activeCount: active10Count,
          }
        : null;

      return {
        anchors,
        anchors10d: anchors10d.length ? anchors10d : null,
        wing10Meta,
        liveAnchorMeta: {
          putStrike: smile.put_strike || null,
          atmStrike: hasAtmStrike ? smile.atm_strike : null,
          callStrike: smile.call_strike || null,
          putIv: Number(smile.put_iv),
          atmIv: Number(smile.atm_iv),
          callIv: Number(smile.call_iv),
          points5: active10Count > 0 ? points5 : null,
        },
        has5Pt: active10Count > 0,
      };
    }

    if (pair === 'NDX') {
      const ndxSpot = payload?.ndx?.market?.current || payload?.reference_closes?.ndx || 22000;
      const vxn = payload?.ndx?.market?.vxn?.current || payload?.reference_closes?.vxn || 22.0;
      const days = tenorKey === 'd1' ? 1 : (tenorKey === 'd9' ? 9 : (tenorKey === 'd90' ? 90 : 30));
      const F = carryForward(ndxSpot, days);
      return {
        F,
        days,
        atmIv: Number(vxn),
        normRr: 0.32,
        normBf: 0.045,
        vixBench: Number(vxn) > 0 ? Number(vxn) : null,
        vixLabel: 'VXN',
        spotHint: 'Carry-adjusted forward (r=4.5%, q=1.3%)',
        anchors: null,
        anchors10d: null,
        wing10Meta: null,
        liveAnchorMeta: null,
        sourceBadge: isHistorical ? 'Replay · VXN Smirk' : 'VXN Benchmark · Default Smirk',
      };
    }

    // SPX Spot resolution (prefer live ES basis-adjusted GTH synthetic SPX when GTH is active & toggled on)
    let spxSpot = isGthSpx ? payload.gth.synthetic_spx : payload?.market?.spx?.current;
    if (!(spxSpot > 0)) {
      spxSpot = optTsData?.snapshot?.spot || payload?.reference_closes?.spx || 7000;
    }

    // Custom Row 4 Expiry Slot
    if (tenorKey === 'expiry' && state.customExpirySlot && state.customExpirySlot.data && state.customExpirySlot.data.smile) {
      const slot = state.customExpirySlot;
      const d = slot.data;
      const sm = d.smile;
      const iso = d.iso_date || slot.iso_date || '';
      const settlement = d.settlement || slot.pt?.settlement || (String(d.trading_class || slot.pt?.trading_class || '').toUpperCase() === 'SPX' ? 'AM' : 'PM');
      const days = resolveExactCalendarDays({
        tCal: (typeof d.t_cal === 'number' && d.t_cal > 0) ? d.t_cal : slot.pt?.t_cal,
        dteExact: d.dte_exact,
        expiration: iso || d.exp || slot.pt?.exp,
        settlement,
        fallbackDays: d.dte_days ?? slot.dte_days ?? 30,
        isHistorical,
        preferLiveClock: true,
      });
      const fwd = (slot.pt && slot.pt.forward_price > 0)
        ? slot.pt.forward_price
        : (d.forward_price > 0 ? d.forward_price : carryForward(d.spot_ref || spxSpot, days));

      let vixBench = null;
      let vixLabel = 'VIX';
      if (days <= 3 && payload?.vix1d?.current > 0) {
        vixBench = payload.vix1d.current;
        vixLabel = 'VIX1D';
      } else if (days <= 12 && payload?.vix9d?.current > 0) {
        vixBench = payload.vix9d.current;
        vixLabel = 'VIX9D';
      } else if (days >= 60 && payload?.market?.vix3m?.current > 0) {
        vixBench = payload.market.vix3m.current;
        vixLabel = 'VIX3M';
      } else if (isGthVix) {
        vixBench = payload.gth.vix;
        vixLabel = 'VIX (GTH)';
      } else if (payload?.market?.vix?.current > 0) {
        vixBench = payload.market.vix.current;
        vixLabel = 'VIX';
      }

      const bundle = buildSmileAnchorsBundle(sm, fwd, days);
      return {
        F: fwd,
        days,
        atmIv: Number(sm.atm_iv),
        normRr: Number(sm.norm_rr ?? 0),
        normBf: Number(sm.butterfly_norm ?? 0),
        vixBench,
        vixLabel,
        spotHint: 'Row 4 chain forward',
        anchors: bundle.anchors,
        anchors10d: bundle.anchors10d,
        wing10Meta: bundle.wing10Meta,
        liveAnchorMeta: bundle.liveAnchorMeta,
        sourceBadge: `Row 4${bundle.has5Pt ? ' 5-Pt' : ''} · ${iso || 'Expiry'} (${formatDaysLabel(days)})`,
      };
    }

    // Standard SPX 9D / 30D / 90D
    const rrRoot = payload?.risk_reversal || null;
    let smile = null;
    let vixBench = null;
    let vixLabel = 'VIX';
    let defaultDays = 30;

    if (tenorKey === 'd1') {
      smile = rrRoot?.tenors?.d1 || null;
      vixBench = payload?.vix1d?.current ?? payload?.market?.vix1d?.current ?? null;
      vixLabel = 'VIX1D';
      defaultDays = resolveExactCalendarDays({
        tCal: smile?.t_cal,
        dteExact: smile?.dte_exact,
        expiration: smile?.expiration,
        settlement: smile?.settlement || 'PM',
        fallbackDays: (smile && smile.dte) ? Number(smile.dte) : 1,
        isHistorical,
        preferLiveClock: false,
      });
    } else if (tenorKey === 'd9') {
      smile = rrRoot?.tenors?.d9 || null;
      vixBench = payload?.vix9d?.current ?? payload?.market?.vix9d?.current ?? null;
      vixLabel = 'VIX9D';
      defaultDays = resolveExactCalendarDays({
        tCal: smile?.t_cal,
        dteExact: smile?.dte_exact,
        expiration: smile?.expiration,
        settlement: smile?.settlement || 'PM',
        fallbackDays: (smile && smile.dte) ? Number(smile.dte) : 9,
        isHistorical,
        preferLiveClock: false,
      });
    } else if (tenorKey === 'd90') {
      smile = rrRoot?.tenors?.d90 || null;
      vixBench = payload?.market?.vix3m?.current ?? payload?.reference_closes?.vix3m ?? null;
      vixLabel = 'VIX3M';
      defaultDays = resolveExactCalendarDays({
        tCal: smile?.t_cal,
        dteExact: smile?.dte_exact,
        expiration: smile?.expiration,
        settlement: smile?.settlement || 'PM',
        fallbackDays: (smile && smile.dte) ? Number(smile.dte) : 90,
        isHistorical,
        preferLiveClock: false,
      });
    } else {
      smile = rrRoot;
      vixBench = isGthVix
        ? payload.gth.vix
        : (payload?.market?.vix?.current ?? payload?.reference_closes?.vix ?? null);
      vixLabel = isGthVix ? 'VIX (GTH)' : 'VIX';
      defaultDays = 30;
    }

    const F = carryForward(spxSpot, defaultDays);
    const hasLiveSmile = Boolean(
      smile &&
      typeof smile.atm_iv === 'number' && smile.atm_iv > 0 &&
      typeof smile.put_iv === 'number' && smile.put_iv > 0 &&
      typeof smile.call_iv === 'number' && smile.call_iv > 0
    );

    if (hasLiveSmile) {
      if (!isHistorical && !m.skipAutoRecenter) {
        maybeAutoRecenterStrikes(spxSpot, smile, tenorKey);
      }
      const bundle = buildSmileAnchorsBundle(smile, F, defaultDays);
      const modePrefix = isHistorical ? 'Replay' : (isGthSpx ? 'GTH' : 'Live');
      const ptsSuffix = bundle.has5Pt ? '5-Pt' : '25Δ';
      return {
        F,
        days: defaultDays,
        atmIv: Number(smile.atm_iv),
        normRr: Number(smile.norm_rr ?? 0),
        normBf: Number(smile.butterfly_norm ?? 0),
        vixBench: (typeof vixBench === 'number' && vixBench > 0) ? Number(vixBench) : null,
        vixLabel,
        spotHint,
        anchors: bundle.anchors,
        anchors10d: bundle.anchors10d,
        wing10Meta: bundle.wing10Meta,
        liveAnchorMeta: bundle.liveAnchorMeta,
        sourceBadge: `${modePrefix} ${ptsSuffix} · SVI Fit`,
      };
    }

    // Fallback when IBKR 25Δ stream is offline / warming up / historical replay
    const fbAtm = (typeof vixBench === 'number' && vixBench > 0)
      ? Number(vixBench)
      : (eodFb && typeof eodFb.atm_iv === 'number' ? Number(eodFb.atm_iv) : 20.0);
    const fbRr = (eodFb && typeof eodFb.norm_rr === 'number') ? Number(eodFb.norm_rr) : 0.42;
    const fbBf = (eodFb && typeof eodFb.butterfly_norm === 'number') ? Number(eodFb.butterfly_norm) : 0.045;
    const dateTag = eodFb && eodFb.date ? ` (${String(eodFb.date).slice(5)})` : '';

    return {
      F,
      days: defaultDays,
      atmIv: fbAtm,
      normRr: fbRr,
      normBf: fbBf,
      vixBench: (typeof vixBench === 'number' && vixBench > 0) ? Number(vixBench) : null,
      vixLabel,
      spotHint,
      anchors: null,
      anchors10d: null,
      wing10Meta: null,
      liveAnchorMeta: null,
      sourceBadge: isHistorical
        ? `Replay · ${vixLabel} + EOD Skew`
        : (eodFb ? `${isGthSpx ? 'GTH ' : ''}${vixLabel} + EOD Skew${dateTag}` : `${vixLabel}-Seeded · SPX Smirk`),
    };
  }

  function applyLiveSnapshot(force = false) {
    if (!state.initialized || !state.liveSync || !state.lastPayload) return;

    const snap = extractTenorSnapshot(state.activeTenor, state.lastPayload, state.lastMeta);
    const anchorSig = snap.liveAnchorMeta
      ? `${snap.liveAnchorMeta.putStrike}_${snap.liveAnchorMeta.putIv}_${snap.liveAnchorMeta.callStrike}_${snap.liveAnchorMeta.callIv}`
      : 'none';
    const w10Sig = snap.wing10Meta
      ? `${snap.wing10Meta.put10Iv}_${snap.wing10Meta.call10Iv}_${snap.wing10Meta.put10Liquid}_${snap.wing10Meta.call10Liquid}_${snap.wing10Meta.activeCount}`
      : 'none';
    const sig = [
      state.assetPair,
      state.activeTenor,
      Math.round(snap.F * 10),
      snap.days.toFixed(3),
      snap.atmIv.toFixed(2),
      snap.normRr.toFixed(4),
      snap.normBf.toFixed(4),
      snap.vixBench ? snap.vixBench.toFixed(2) : 'na',
      snap.vixLabel,
      snap.spotHint,
      snap.sourceBadge,
      anchorSig,
      w10Sig,
    ].join('|');

    if (!force && sig === state.lastSyncSig) return;
    state.lastSyncSig = sig;

    const prevF = state.F;
    state.F = snap.F;
    state.days = snap.days;
    state.atmIv = snap.atmIv;
    state.normRr = snap.normRr;
    state.normBf = snap.normBf;
    state.vixBench = snap.vixBench;
    state.vixLabel = snap.vixLabel;
    state.spotHint = snap.spotHint || 'Carry-adjusted forward (r=4.5%, q=1.3%)';
    state.anchors = snap.anchors;
    state.anchors10d = snap.anchors10d || null;
    state.wing10Meta = snap.wing10Meta || null;
    state.liveAnchorMeta = snap.liveAnchorMeta;
    state.sourceBadge = snap.sourceBadge;

    if (force || Math.abs(prevF - state.F) / Math.max(1, prevF) > 0.05) {
      syncForwardBounds(state.F);
    }
    updateAll();
  }

  function enterWhatIfMode() {
    state.liveSync = false;
    state.liveAnchorMeta = null;
    state.anchors = null;
    state.anchors10d = null;
    state.wing10Meta = null;
    state.lastSyncSig = '';
  }

  function scrollAndFlashPanel() {
    const card = els['card-panel-prob-dist'];
    if (!card) return;
    card.scrollIntoView({ behavior: 'smooth', block: 'start' });
    card.classList.remove('prob-panel-flash');
    void card.offsetWidth;
    card.classList.add('prob-panel-flash');
    setTimeout(() => card.classList.remove('prob-panel-flash'), 1400);
  }

  // ============================================================
  // Event Binding & Public API
  // ============================================================

  function bindEvents() {
    if (els['prob-slider-fwd']) {
      els['prob-slider-fwd'].addEventListener('input', (e) => {
        enterWhatIfMode();
        state.F = Number(e.target.value);
        updateAll();
      });
    }
    if (els['prob-slider-days']) {
      els['prob-slider-days'].addEventListener('input', (e) => {
        enterWhatIfMode();
        state.days = Number(e.target.value);
        updateAll();
      });
    }
    if (els['prob-slider-atm-iv']) {
      els['prob-slider-atm-iv'].addEventListener('input', (e) => {
        enterWhatIfMode();
        state.atmIv = Number(e.target.value);
        updateAll();
      });
    }
    if (els['prob-slider-skew']) {
      els['prob-slider-skew'].addEventListener('input', (e) => {
        enterWhatIfMode();
        state.normRr = Number(e.target.value);
        updateAll();
      });
    }
    if (els['prob-slider-curv']) {
      els['prob-slider-curv'].addEventListener('input', (e) => {
        enterWhatIfMode();
        state.normBf = Number(e.target.value);
        updateAll();
      });
    }

    els.dayChips.forEach((chip) => {
      chip.addEventListener('click', () => {
        enterWhatIfMode();
        state.days = Number(chip.dataset.probDays);
        updateAll();
      });
    });

    els.presetBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.probPreset;
        if (key === 'live') {
          state.liveSync = true;
          applyLiveSnapshot(true);
          return;
        }
        const p = PRESETS[key];
        if (!p) return;
        enterWhatIfMode();
        state.normRr = p.normRr;
        state.normBf = p.normBf;
        updateAll();
      });
    });

    els.tenorBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const tKey = btn.dataset.probTenor;
        if (!tKey) return;
        if (tKey === 'expiry' && !state.customExpirySlot) return;
        state.activeTenor = tKey;
        state.liveSync = true;
        applyLiveSnapshot(true);
      });
    });

    if (els['btn-prob-live-sync']) {
      els['btn-prob-live-sync'].addEventListener('click', () => {
        state.liveSync = true;
        applyLiveSnapshot(true);
      });
    }

    if (els['btn-prob-axis-pct']) {
      els['btn-prob-axis-pct'].addEventListener('click', () => {
        if (state.xAxisMode !== 'pct') {
          state.xAxisMode = 'pct';
          updateAll();
        }
      });
    }

    if (els['btn-prob-axis-price']) {
      els['btn-prob-axis-price'].addEventListener('click', () => {
        if (state.xAxisMode !== 'price') {
          state.xAxisMode = 'price';
          updateAll();
        }
      });
    }
  }

  function init() {
    if (state.initialized) return;
    cacheDom();
    if (!els['card-panel-prob-dist']) return;
    state.initialized = true;
    bindEvents();
    syncForwardBounds(state.F);
    updateAll();
  }

  function updateFromDashboard(payload, meta = {}) {
    if (!state.initialized) init();
    if (!state.initialized || !payload) return;

    const prevPair = state.assetPair;
    const prevGthEnabled = state.lastGthEnabled;
    const nextGthEnabled = Boolean(meta.isGthEnabled);
    state.lastPayload = payload;
    state.lastMeta = meta;
    state.assetPair = meta.assetPair || 'SPX';
    state.lastGthEnabled = nextGthEnabled;

    const isNdx = state.assetPair === 'NDX';
    if (els['card-panel-prob-dist']) {
      els['card-panel-prob-dist'].classList.toggle('hidden', isNdx);
    }
    if (isNdx) {
      if (state.pendingTimer) {
        clearTimeout(state.pendingTimer);
        state.pendingTimer = null;
      }
      return;
    }

    if (prevPair !== state.assetPair && state.assetPair === 'NDX' && state.activeTenor === 'expiry') {
      state.activeTenor = 'd30';
    }

    if (prevPair === 'NDX' && !isNdx) {
      requestAnimationFrame(() => resize());
    }

    if (!state.liveSync) return;

    const immediate = (prevPair !== state.assetPair) || (prevGthEnabled !== null && prevGthEnabled !== nextGthEnabled);
    const now = Date.now();
    if (immediate || now - state.lastRenderTs >= LIVE_THROTTLE_MS) {
      state.lastRenderTs = now;
      if (state.pendingTimer) {
        clearTimeout(state.pendingTimer);
        state.pendingTimer = null;
      }
      applyLiveSnapshot(immediate);
    } else if (!state.pendingTimer) {
      state.pendingTimer = setTimeout(() => {
        state.pendingTimer = null;
        state.lastRenderTs = Date.now();
        applyLiveSnapshot(false);
      }, LIVE_THROTTLE_MS);
    }
  }

  function inspectTenor(tenorKey) {
    if (!state.initialized) init();
    if (['d1', 'd9', 'd30', 'd90'].includes(tenorKey)) {
      state.activeTenor = tenorKey;
    }
    state.liveSync = true;
    applyLiveSnapshot(true);
    scrollAndFlashPanel();
  }

  function inspectExpirySlot(slot) {
    if (!state.initialized) init();
    if (!slot || !slot.data || !slot.data.smile) return;
    state.customExpirySlot = slot;
    state.activeTenor = 'expiry';
    state.liveSync = true;
    applyLiveSnapshot(true);
    scrollAndFlashPanel();
  }

  function resize() {
    if (typeof Plotly === 'undefined') return;
    const isFs = Boolean(els['card-panel-prob-dist'] && els['card-panel-prob-dist'].classList.contains('chart-card-fullscreen'));
    [
      ['prob-smile-chart', 450],
      ['prob-pdf-chart', 450],
    ].forEach(([id, defH]) => {
      const el = document.getElementById(id);
      if (!el || !el.data) return;
      try {
        void el.offsetWidth;
        const rectH = Math.floor(el.getBoundingClientRect().height);
        const targetH = (isFs && rectH > 120) ? rectH : defH;
        Promise.resolve(Plotly.relayout(el, { autosize: true, width: null, height: targetH }))
          .then(() => { try { Plotly.Plots.resize(el); } catch (e) {} })
          .catch(() => { try { Plotly.Plots.resize(el); } catch (e) {} });
      } catch (e) {}
    });
  }

  function summarizeModelResult(tenorKey, params, res) {
    const mfIvPct = res.sigmaMF * 100;
    const atmIvPct = res.sigmaAtm * 100;
    const flatLeft = res.pLeftFlat * 100;
    const flatRight = res.pRightFlat * 100;
    const smileLeft = res.pLeftSmile * 100;
    const smileRight = res.pRightSmile * 100;
    const r2 = (v) => (typeof v === 'number' && Number.isFinite(v)) ? Number(v.toFixed(2)) : null;
    const r4 = (v) => (typeof v === 'number' && Number.isFinite(v)) ? Number(v.toFixed(4)) : null;
    const modeK = res.K[res.modeSmileIdx];
    const modePct = res.pctMove[res.modeSmileIdx];
    return {
      tenor: tenorKey.toUpperCase(),
      days: Number.isFinite(params.days) ? Number(params.days.toFixed(4)) : params.days,
      F: r2(res.F),
      atmIv: r2(atmIvPct),
      normRr: r4(params.normRr),
      normBf: r4(params.normBf),
      vixBench: (typeof params.vixBench === 'number' && params.vixBench > 0) ? r2(params.vixBench) : null,
      vixLabel: params.vixLabel || null,
      sourceBadge: params.sourceBadge || null,
      atmMovePct: r2(res.oneSigPct),
      atmMovePts: Math.round(res.F * res.atmMove),
      straddle: r2(res.atmStraddle),
      p16Pct: r2(res.p16Pct),
      p84Pct: r2(res.p84Pct),
      p16K: Math.round(res.p16K),
      p84K: Math.round(res.p84K),
      p16Pts: Math.round(res.p16Pts),
      p84Pts: Math.round(res.p84Pts),
      fullSmileSpanPct: r2(res.fullSmileSpanPct),
      mfIvPct: r2(mfIvPct),
      mfVsAtm: r2(mfIvPct - atmIvPct),
      mfVsBench: (typeof params.vixBench === 'number' && params.vixBench > 0) ? r2(mfIvPct - params.vixBench) : null,
      modePct: r2(modePct),
      modeK: Math.round(modeK),
      modePts: Math.round(modeK - res.F),
      leftTailPct: r2(smileLeft),
      leftTailFlatPct: r2(flatLeft),
      leftTailMult: flatLeft > 0 ? r2(smileLeft / flatLeft) : null,
      rightTailPct: r2(smileRight),
      rightTailFlatPct: r2(flatRight),
      rightTailMult: flatRight > 0 ? r2(smileRight / flatRight) : null,
      inside1SigPct: r2(res.pInsideSmile * 100),
      inside1SigFlatPct: r2(res.pInsideFlat * 100),
      skewness: r2(res.impliedSkewness),
      exKurtosis: r2(res.excessKurtosis),
      fitModel: res.fit ? res.fit.model : null,
      hasButterflyArb: Boolean(res.hasButterflyArb),
      sviParams: res.fit && (res.fit.model === 'svi' || res.fit.model === 'svi_5pt')
        ? {
            u: r4(res.fit.u),
            v: r4(res.fit.v),
            r: r4(res.fit.r),
            m: r4(res.fit.m),
            s: r4(res.fit.s),
            rho: r4(res.fit.rho),
            rmse: typeof res.fit.rmse === 'number' ? r4(res.fit.rmse) : null,
          }
        : null,
      anchors: params.anchors || null,
      anchors10d: params.anchors10d || null,
    };
  }

  function getReportSummary() {
    const activeRes = runModelWithParams(state);
    const activeSummary = summarizeModelResult(state.activeTenor || 'd30', state, activeRes);
    const tenors = {};
    if (state.lastPayload && state.assetPair !== 'NDX') {
      const safeMeta = { ...(state.lastMeta || {}), skipAutoRecenter: true };
      ['d1', 'd9', 'd30', 'd90'].forEach((tKey) => {
        const snap = extractTenorSnapshot(tKey, state.lastPayload, safeMeta);
        if (snap) {
          const p = { ...snap, liveSync: true };
          const r = runModelWithParams(p);
          tenors[tKey] = summarizeModelResult(tKey, p, r);
        }
      });
    }
    return {
      assetPair: state.assetPair,
      activeTenor: state.activeTenor,
      liveSync: state.liveSync,
      xAxisMode: state.xAxisMode,
      activeView: activeSummary,
      tenors,
    };
  }

  function getUiSnapshot() {
    return {
      activeTenor: state.activeTenor,
      liveSync: state.liveSync,
      F: state.F,
      days: state.days,
      atmIv: state.atmIv,
      normRr: state.normRr,
      normBf: state.normBf,
      vixBench: state.vixBench,
      vixLabel: state.vixLabel,
      spotHint: state.spotHint,
      sourceBadge: state.sourceBadge,
      anchors: state.anchors,
      anchors10d: state.anchors10d,
      wing10Meta: state.wing10Meta,
      liveAnchorMeta: state.liveAnchorMeta,
      customExpirySlot: state.customExpirySlot,
    };
  }

  function renderTenorForReport(tenorKey) {
    if (!state.initialized || !state.lastPayload || state.assetPair === 'NDX') return false;
    const snap = extractTenorSnapshot(tenorKey, state.lastPayload, { ...(state.lastMeta || {}), skipAutoRecenter: true });
    if (!snap) return false;
    state.activeTenor = tenorKey;
    state.liveSync = true;
    state.F = snap.F;
    state.days = snap.days;
    state.atmIv = snap.atmIv;
    state.normRr = snap.normRr;
    state.normBf = snap.normBf;
    state.vixBench = snap.vixBench;
    state.vixLabel = snap.vixLabel;
    state.spotHint = snap.spotHint || 'Carry-adjusted forward (r=4.5%, q=1.3%)';
    state.anchors = snap.anchors;
    state.anchors10d = snap.anchors10d || null;
    state.wing10Meta = snap.wing10Meta || null;
    state.liveAnchorMeta = snap.liveAnchorMeta;
    state.sourceBadge = snap.sourceBadge;
    syncForwardBounds(state.F);
    updateAll();
    return true;
  }

  function restoreUiSnapshot(saved) {
    if (!saved || !state.initialized) return;
    Object.assign(state, saved);
    state.lastSyncSig = '';
    syncForwardBounds(state.F);
    updateAll();
  }

  window.OvervixProbDist = {
    init,
    updateFromDashboard,
    inspectTenor,
    inspectExpirySlot,
    resize,
    getReportSummary,
    getUiSnapshot,
    renderTenorForReport,
    restoreUiSnapshot,
    fitSVI3Point,
    fitDampedPoly3Point,
    fitSVI5Point,
    evalSmileVol,
    anchorVolsFromParams,
    // Expose pure math helpers for diagnostics/testing if needed
    _fitSVI3Point: fitSVI3Point,
    _runModel: runModel,
  };
})();
