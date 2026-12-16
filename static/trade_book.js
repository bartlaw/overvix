/* Global Saved Trades Book & Strategy-Agnostic Pricing Registry */
(function () {
  const RISK_FREE_RATE = 0.045;
  const DIV_YIELD = 0.013;
  const MULTIPLIER = 100;

  const tb = {
    initialized: false,
    trades: [],
    filter: 'open', // 'open' | 'closed' | 'all'
    liveSpot: 7200,
    spotVolBeta: 1.5,
    lastPillSpot: 0,
    lastPillRenderMs: 0,
    calculators: {},
    isMarkingAll: false,
  };

  function escHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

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

  function computeRemainingDte(isoDate, settlement) {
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

  function formatElapsed(createdAtUtc) {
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

  function _vc() {
    return window.OvervixVarClock || null;
  }

  function _legPriceAt(S, leg, dteDays, ivPct) {
    const rType = leg.right === 'P' ? 'put' : 'call';
    if (dteDays <= 0) {
      if (leg.settled_price != null && isFinite(Number(leg.settled_price))) {
        return Number(leg.settled_price);
      }
      return rType === 'call' ? Math.max(0, S - Number(leg.strike)) : Math.max(0, Number(leg.strike) - S);
    }
    return bsm(S, Number(leg.strike), dteDays / 365.0, RISK_FREE_RATE, DIV_YIELD, Math.max(1.0, ivPct) / 100.0, rType).price;
  }

  /**
   * Compute live BSM mark estimate (or latest IBKR mark), remaining DTEs, and 4-way
   * P&L attribution (Spot / Theta / Vega / Basis) for any 1-4 leg trade.
   */
  function estimateTradeLiveState(trade, spotOverride, opts = {}) {
    if (!trade) return null;
    const legs = trade.legs || [];
    const qty = Math.max(1, Number(trade.qty || 1));
    const entrySpot = Number(trade.entry_spot || tb.liveSpot || 7200);
    const refSpot = Number((spotOverride && spotOverride > 0) ? spotOverride : (tb.liveSpot > 0 ? tb.liveSpot : entrySpot));
    const entryDebitPts = Number(trade.entry_debit_pts || 0);
    const costBase = Math.max(1.0, Math.abs(entryDebitPts));

    const vc = _vc();
    const useVarTime = opts.useVarTime !== undefined ? Boolean(opts.useVarTime) : true;
    const useVar = Boolean(useVarTime && vc);

    const asOfUtcMs = opts.asOfUtc ? Date.parse(opts.asOfUtc) : NaN;
    const isAsOfMode = Number.isFinite(asOfUtcMs);
    const evalEtMs = vc ? (isAsOfMode ? vc.utcMsToEtPseudoMs(asOfUtcMs) : vc.nowEtPseudoMs()) : null;
    const createdUtcMs = trade.created_at_utc ? Date.parse(trade.created_at_utc) : NaN;
    const entryEtMs = (vc && Number.isFinite(createdUtcMs)) ? vc.utcMsToEtPseudoMs(createdUtcMs) : null;

    const snaps = Array.isArray(trade.snapshots) ? trade.snapshots : [];
    const cleanSnaps = snaps.filter((s) => {
      if (!s || s.source === 'ibkr_stale') return false;
      return !(Array.isArray(s.legs) && s.legs.some((sl) => sl && sl.source === 'ibkr_stale'));
    });
    const lastSnap = cleanSnaps.length ? cleanSnaps[cleanSnaps.length - 1] : (snaps.length ? snaps[snaps.length - 1] : null);
    const hasPostSnap = !!(lastSnap && lastSnap.source && lastSnap.source !== 'entry');
    const hasIbkrLegAnchor = !!(
      lastSnap &&
      Array.isArray(lastSnap.legs) &&
      lastSnap.legs.some((sl) => sl && (sl.source === 'ibkr' || sl.source === 'ibkr_model') && typeof sl.mid === 'number')
    );
    const isModelEntry = hasIbkrLegAnchor && lastSnap.legs.some((sl) => sl && sl.source === 'ibkr_model');
    const hasAnchorSnap = hasPostSnap || hasIbkrLegAnchor;
    const snapLegById = {};
    if (lastSnap && Array.isArray(lastSnap.legs)) {
      lastSnap.legs.forEach((sl) => { if (sl && sl.id) snapLegById[sl.id] = sl; });
    }

    let v0 = 0;
    let v1 = 0;
    let v2 = 0;
    let v3 = 0;
    let frontVegaPts = 0;
    let backVegaPts = 0;
    let liveSpreadValPts = 0;
    let frontRem = null;
    let backRem = null;
    let frontRemVar = null;
    let backRemVar = null;
    let minRem = Infinity;
    let anyExpired = false;
    let srcLabel = hasPostSnap
      ? `Est from ${String(lastSnap.source || 'IBKR').toUpperCase()} (${lastSnap.as_of_et || '--'})`
      : (hasIbkrLegAnchor
        ? (isModelEntry ? `Est from IBKR Model Entry (${lastSnap.as_of_et || '--'})` : `Est from IBKR Entry (${lastSnap.as_of_et || '--'})`)
        : 'Live BSM Curve Est');

    const spotMovePct = entrySpot > 0 ? ((refSpot - entrySpot) / entrySpot) * 100 : 0;
    const refNowUtcMs = isAsOfMode ? asOfUtcMs : Date.now();
    const snapAgeMin = hasAnchorSnap && lastSnap.ts_utc ? (refNowUtcMs - Date.parse(lastSnap.ts_utc)) / 60000 : Infinity;
    const exactSnapMatch = hasAnchorSnap && snapAgeMin >= -1 && snapAgeMin <= 5 && Math.abs(refSpot - Number(lastSnap.spot || refSpot)) <= 1.2;

    const legMarks = legs.map((leg) => {
      const sLeg = snapLegById[leg.id];
      let remDte;
      if (isAsOfMode && vc && evalEtMs !== null && leg.iso_date) {
        remDte = vc.computeCalDaysToExpiry(evalEtMs, leg.iso_date, leg.settlement);
      } else if (isAsOfMode && sLeg && typeof sLeg.dte_rem === 'number' && isFinite(sLeg.dte_rem)) {
        remDte = Math.max(0, Number(sLeg.dte_rem));
      } else {
        remDte = computeRemainingDte(leg.iso_date, leg.settlement);
      }
      const remVarRaw = (vc && evalEtMs !== null && leg.iso_date && remDte > 0)
        ? vc.computeVarDaysToExpiry(evalEtMs, leg.iso_date, leg.settlement)
        : null;
      const remVarDays = (remVarRaw !== null && isFinite(remVarRaw)) ? remVarRaw : remDte;

      if (remDte <= 0) anyExpired = true;
      minRem = Math.min(minRem, remDte);
      if (leg.bucket === 'front' && (frontRem === null || remDte < frontRem)) {
        frontRem = remDte;
        frontRemVar = remVarDays;
      }
      if (leg.bucket === 'back' && (backRem === null || remDte > backRem)) {
        backRem = remDte;
        backRemVar = remVarDays;
      }

      const curIv = (hasAnchorSnap && sLeg && typeof sLeg.iv === 'number' && sLeg.iv > 0) ? sLeg.iv : Number(leg.entry_iv || 18);
      const entryDte = Math.max(0, Number(leg.entry_dte || 0));
      const entryIv = Number(leg.entry_iv || curIv);
      const rType = leg.right === 'P' ? 'put' : 'call';

      const p0 = _legPriceAt(entrySpot, leg, entryDte, entryIv);
      const p1 = _legPriceAt(refSpot, leg, entryDte, entryIv);

      let p2;
      if (remDte <= 0) {
        p2 = _legPriceAt(refSpot, leg, 0, 0);
      } else if (useVar && leg.iso_date) {
        const closeMs = vc.getExpiryCloseEtMs(leg.iso_date, leg.settlement);
        const legEntryEtMs = entryEtMs !== null ? entryEtMs : (closeMs !== null ? closeMs - entryDte * 86400000 : null);
        const entryVarDays = legEntryEtMs !== null ? vc.computeVarDaysToExpiry(legEntryEtMs, leg.iso_date, leg.settlement) : null;
        if (entryVarDays !== null && entryVarDays > 1e-6 && entryDte > 1e-6 && remVarDays > 1e-6) {
          const entryTCal = Math.max(1e-8, entryDte / 365.0);
          const entryTVar = Math.max(1e-8, entryVarDays / vc.EFF_DAYS_PER_YEAR);
          const remTCal = remDte / 365.0;
          const remTVar = Math.max(1e-8, remVarDays / vc.EFF_DAYS_PER_YEAR);
          const entryVarIv = vc.calIvToVarIv(entryIv, entryTCal, entryTVar);
          p2 = vc.bsmVar(refSpot, Number(leg.strike), remTCal, remTVar, RISK_FREE_RATE, DIV_YIELD, Math.max(1.0, entryVarIv) / 100.0, rType).price;
        } else {
          p2 = _legPriceAt(refSpot, leg, remDte, entryIv);
        }
      } else {
        p2 = _legPriceAt(refSpot, leg, remDte, entryIv);
      }

      const p3 = _legPriceAt(refSpot, leg, remDte, curIv);

      let markPx = p3;
      if (remDte <= 0) {
        markPx = _legPriceAt(refSpot, leg, 0, 0);
      } else if (hasAnchorSnap && sLeg && typeof sLeg.mid === 'number' && (sLeg.source === 'ibkr' || sLeg.source === 'ibkr_model' || lastSnap.source === 'entry')) {
        const snapDte = Math.max(0.001, Number(sLeg.dte_rem || remDte));
        let bsmAtSnap = _legPriceAt(Number(lastSnap.spot || refSpot), leg, snapDte, curIv);
        let p3Ext = p3;
        if (!isAsOfMode && lastSnap.ts_utc && vc && evalEtMs !== null) {
          const snapUtcMs = Date.parse(lastSnap.ts_utc);
          const snapEtMs = Number.isFinite(snapUtcMs) ? vc.utcMsToEtPseudoMs(snapUtcMs) : null;
          if (snapEtMs !== null) {
            const snapSpot = Number(lastSnap.spot || refSpot);
            const b = _legClockBoundsTb(leg, snapEtMs, Math.max(snapEtMs, evalEtMs), curIv, vc);
            const ivSnap = _resolveLegAttrIv(leg, sLeg, snapSpot, b.tCal0, b.tVar0, curIv, useVar, vc);
            bsmAtSnap = _priceLegVarOrCal(leg, snapSpot, b.tCal0, b.tVar0, ivSnap, useVar, vc);
            p3Ext = _priceLegVarOrCal(leg, refSpot, b.tCalK, b.tVarK, ivSnap, useVar, vc);
          }
        }
        markPx = Math.max(0, Number(sLeg.mid) + (p3Ext - bsmAtSnap));
      }

      const mult = Number(leg.side || 1) * Math.max(1, Number(leg.ratio || 1));
      v0 += mult * p0;
      v1 += mult * p1;
      v2 += mult * p2;
      v3 += mult * p3;
      if (leg.bucket === 'back') backVegaPts += mult * (p3 - p2);
      else frontVegaPts += mult * (p3 - p2);
      liveSpreadValPts += mult * markPx;
      return { id: leg.id, remDte, remVarDays, curIv, markPx, expired: remDte <= 0 };
    });

    if (!isFinite(minRem)) minRem = 0;
    if (frontRem === null) {
      frontRem = minRem;
      frontRemVar = legMarks.length ? legMarks.reduce((mn, m) => Math.min(mn, m.remVarDays), Infinity) : minRem;
      if (!isFinite(frontRemVar)) frontRemVar = frontRem;
    }
    if (backRem === null) {
      backRem = legMarks.reduce((mx, m) => Math.max(mx, m.remDte), 0);
      backRemVar = legMarks.reduce((mx, m) => Math.max(mx, m.remVarDays), 0);
    }

    if (exactSnapMatch && !anyExpired) {
      liveSpreadValPts = Number(lastSnap.spread_val_pts);
      srcLabel = hasPostSnap
        ? `${String(lastSnap.source || 'IBKR').toUpperCase()} @ ${lastSnap.as_of_et || '--'}`
        : (isModelEntry ? `IBKR MODEL ENTRY @ ${lastSnap.as_of_et || '--'}` : `IBKR ENTRY @ ${lastSnap.as_of_et || '--'}`);
    } else if (anyExpired && trade.status === 'open') {
      srcLabel = `${srcLabel} · Front Expired`;
    }

    const isClosed = trade.status === 'closed' && trade.close_spread_val_pts != null;
    const finalValPts = isClosed ? Number(trade.close_spread_val_pts) : liveSpreadValPts;
    const pnlPts = finalValPts - entryDebitPts;
    const pnlUsd = pnlPts * MULTIPLIER * qty;
    const roiPct = (pnlPts / costBase) * 100;

    const spotPts = v1 - v0;
    const thetaPts = v2 - v1;
    const vegaPts = v3 - v2;
    const basisPts = pnlPts - (spotPts + thetaPts + vegaPts);

    return {
      isClosed,
      clockMode: useVar ? 'var' : 'cal',
      entryDebitPts,
      entryDebitUsd: entryDebitPts * MULTIPLIER * qty,
      liveSpreadValPts: finalValPts,
      liveSpreadValUsd: finalValPts * MULTIPLIER * qty,
      pnlPts,
      pnlUsd,
      roiPct,
      frontRem,
      backRem,
      frontRemVar,
      backRemVar,
      minRem,
      anyExpired,
      exactSnapMatch,
      hasUrgentExpiry: !isClosed && minRem <= 1.0,
      elapsedLabel: formatElapsed(trade.created_at_utc),
      srcLabel: isClosed ? `Closed @ ${trade.closed_at_et || '--'}` : srcLabel,
      spotMovePct,
      legMarks,
      attributionUsd: {
        spot: spotPts * MULTIPLIER * qty,
        theta: thetaPts * MULTIPLIER * qty,
        vega: vegaPts * MULTIPLIER * qty,
        frontVega: frontVegaPts * MULTIPLIER * qty,
        backVega: backVegaPts * MULTIPLIER * qty,
        basis: basisPts * MULTIPLIER * qty,
      },
    };
  }

  const chainedAttrCache = new Map();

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
    return trade.snapshots.filter(hasCompleteLegs);
  }

  function _legClockBoundsTb(leg, t0EtMs, tKEtMs, iv0Cal, vc) {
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

  function _priceLegVarOrCal(leg, spot, tCal, tVar, ivPct, useVar, vc) {
    const rType = leg.right === 'P' ? 'put' : 'call';
    if (tCal <= 1e-8) {
      if (leg.settled_price != null && isFinite(Number(leg.settled_price))) {
        return Number(leg.settled_price);
      }
      return bsm(spot, Number(leg.strike), 0, RISK_FREE_RATE, DIV_YIELD, 0.2, rType).price;
    }
    return (useVar && vc)
      ? vc.bsmVar(spot, Number(leg.strike), tCal, tVar, RISK_FREE_RATE, DIV_YIELD, Math.max(0.01, ivPct) / 100.0, rType).price
      : bsm(spot, Number(leg.strike), tCal, RISK_FREE_RATE, DIV_YIELD, Math.max(0.01, ivPct) / 100.0, rType).price;
  }

  function _resolveLegAttrIv(leg, sLeg, spot, tCal, tVar, fallbackCalIv, useVar, vc) {
    const fallbackActive = (useVar && vc && tVar > 1e-8)
      ? vc.calIvToVarIv(fallbackCalIv, tCal, tVar)
      : fallbackCalIv;
    if (sLeg && typeof sLeg.mid === 'number' && isFinite(sLeg.mid) && sLeg.mid > 0 && vc && typeof vc.impliedVolVar === 'function' && tCal > 1e-8) {
      const rType = leg.right === 'P' ? 'put' : 'call';
      const tVarEff = (useVar && tVar > 1e-8) ? tVar : tCal;
      return vc.impliedVolVar(Number(sLeg.mid), spot, Number(leg.strike), tCal, tVarEff, RISK_FREE_RATE, DIV_YIELD, rType, fallbackActive);
    }
    return fallbackActive;
  }

  function computeTradeChainedAttribution(trade, spotOverride, estOverride = null, opts = {}) {
    const est = estOverride || estimateTradeLiveState(trade, spotOverride, opts);
    if (!trade || !est) return null;
    const vc = _vc();
    const useVarTime = opts.useVarTime !== undefined ? Boolean(opts.useVarTime) : true;
    const useVar = Boolean(useVarTime && vc);
    const asOfUtcMs = opts.asOfUtc ? Date.parse(opts.asOfUtc) : NaN;
    const isAsOfMode = Number.isFinite(asOfUtcMs);
    const qty = Math.max(1, Number(trade.qty || 1));
    const entryDebitPts = Number(trade.entry_debit_pts || 0);
    const legs = Array.isArray(trade.legs) ? trade.legs : [];
    const snaps = _getAttrSnaps(trade);

    let spotUsd = 0;
    let timeUsd = 0;
    let frontVolUsd = 0;
    let backVolUsd = 0;
    let slipUsd = 0;
    let steps = 0;

    if (snaps.length >= 2 && legs.length > 0) {
      const sFirst = snaps[0];
      const sLast = snaps[snaps.length - 1];
      const cacheKey = `v2|${trade.id}|${snaps.length}|${sFirst.ts_utc}|${sLast.ts_utc}|${entryDebitPts}|${qty}|${useVar ? 'var' : 'cal'}`;
      let base = chainedAttrCache.get(cacheKey);
      if (!base) {
        let cSpot = 0;
        let cTime = 0;
        let cFront = 0;
        let cBack = 0;
        for (let k = 1; k < snaps.length; k++) {
          const s0 = snaps[k - 1];
          const s1 = snaps[k];
          const t0EtMs = vc ? vc.utcMsToEtPseudoMs(Date.parse(s0.ts_utc)) : Date.parse(s0.ts_utc);
          const t1EtMs = vc ? vc.utcMsToEtPseudoMs(Date.parse(s1.ts_utc)) : Date.parse(s1.ts_utc);
          const sp0 = Number(s0.spot);
          const sp1 = Number(s1.spot);
          const map0 = {};
          s0.legs.forEach((sl) => { if (sl && sl.id) map0[sl.id] = sl; });
          const map1 = {};
          s1.legs.forEach((sl) => { if (sl && sl.id) map1[sl.id] = sl; });

          for (let i = 0; i < legs.length; i++) {
            const leg = legs[i];
            const l0 = map0[leg.id];
            const l1 = map1[leg.id];
            if (!l0 || !l1) continue;
            const multUsd = Number(leg.side || 1) * Math.max(1, Number(leg.ratio || 1)) * MULTIPLIER * qty;
            const iv0Cal = Number(l0.iv || leg.entry_iv || 18);
            const iv1Cal = Number(l1.iv || iv0Cal);
            const b = _legClockBoundsTb(leg, t0EtMs, t1EtMs, iv0Cal, vc);
            const iv0Act = _resolveLegAttrIv(leg, l0, sp0, b.tCal0, b.tVar0, iv0Cal, useVar, vc);
            const iv1Act = _resolveLegAttrIv(leg, l1, sp1, b.tCalK, b.tVarK, iv1Cal, useVar, vc);

            const p0 = _priceLegVarOrCal(leg, sp0, b.tCal0, b.tVar0, iv0Act, useVar, vc);
            const pSpotF = _priceLegVarOrCal(leg, sp1, b.tCal0, b.tVar0, iv0Act, useVar, vc);
            const pTimeF = _priceLegVarOrCal(leg, sp1, b.tCalK, b.tVarK, iv0Act, useVar, vc);
            const p1 = _priceLegVarOrCal(leg, sp1, b.tCalK, b.tVarK, iv1Act, useVar, vc);

            const pVolR = _priceLegVarOrCal(leg, sp0, b.tCal0, b.tVar0, iv1Act, useVar, vc);
            const pTimeR = _priceLegVarOrCal(leg, sp0, b.tCalK, b.tVarK, iv1Act, useVar, vc);

            cSpot += multUsd * 0.5 * ((pSpotF - p0) + (p1 - pTimeR));
            cTime += multUsd * 0.5 * ((pTimeF - pSpotF) + (pTimeR - pVolR));
            const dVolUsd = multUsd * 0.5 * ((p1 - pTimeF) + (pVolR - p0));
            if (leg.bucket === 'back') cBack += dVolUsd;
            else cFront += dVolUsd;
          }
        }
        let sFirstMarkPts = 0;
        let hasAllFirstMids = true;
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

        base = {
          spotUsd: cSpot,
          timeUsd: cTime,
          frontVolUsd: cFront,
          backVolUsd: cBack,
          slipUsd: (sFirstMarkPts - entryDebitPts) * MULTIPLIER * qty,
          steps: snaps.length - 1,
        };
        if (chainedAttrCache.size >= 128) {
          chainedAttrCache.delete(chainedAttrCache.keys().next().value);
        }
        chainedAttrCache.set(cacheKey, base);
      }

      spotUsd = base.spotUsd;
      timeUsd = base.timeUsd;
      frontVolUsd = base.frontVolUsd;
      backVolUsd = base.backVolUsd;
      slipUsd = base.slipUsd;
      steps = base.steps;

      if (!est.isClosed && !isAsOfMode && !(est.exactSnapMatch && !est.anyExpired)) {
        const liveSp = Number((spotOverride && spotOverride > 0) ? spotOverride : (tb.liveSpot > 0 ? tb.liveSpot : sLast.spot));
        const spLast = Number(sLast.spot);
        const tLastEtMs = vc ? vc.utcMsToEtPseudoMs(Date.parse(sLast.ts_utc)) : Date.parse(sLast.ts_utc);
        const nowEtMs = vc ? vc.nowEtPseudoMs() : Date.now();
        const lastMap = {};
        sLast.legs.forEach((sl) => { if (sl && sl.id) lastMap[sl.id] = sl; });

        for (let i = 0; i < legs.length; i++) {
          const leg = legs[i];
          const ll = lastMap[leg.id];
          if (!ll) continue;
          const multUsd = Number(leg.side || 1) * Math.max(1, Number(leg.ratio || 1)) * MULTIPLIER * qty;
          const ivLastCal = Number(ll.iv || leg.entry_iv || 18);
          const b = _legClockBoundsTb(leg, tLastEtMs, Math.max(tLastEtMs, nowEtMs), ivLastCal, vc);
          const ivLastAct = _resolveLegAttrIv(leg, ll, spLast, b.tCal0, b.tVar0, ivLastCal, useVar, vc);
          const p0 = _priceLegVarOrCal(leg, spLast, b.tCal0, b.tVar0, ivLastAct, useVar, vc);
          const pSpot = _priceLegVarOrCal(leg, liveSp, b.tCal0, b.tVar0, ivLastAct, useVar, vc);
          const pTime = _priceLegVarOrCal(leg, liveSp, b.tCalK, b.tVarK, ivLastAct, useVar, vc);
          spotUsd += multUsd * (pSpot - p0);
          timeUsd += multUsd * (pTime - pSpot);
        }
      }
    } else {
      spotUsd = est.attributionUsd.spot;
      timeUsd = est.attributionUsd.theta;
      frontVolUsd = est.attributionUsd.frontVega;
      backVolUsd = est.attributionUsd.backVega;
    }

    const volUsd = frontVolUsd + backVolUsd;
    const pnlUsd = est.pnlUsd;
    const residUsd = pnlUsd - (spotUsd + timeUsd + volUsd);
    return {
      spotUsd,
      timeUsd,
      frontVolUsd,
      backVolUsd,
      volUsd,
      residUsd,
      slipUsd,
      pnlUsd,
      entryDebitUsd: est.entryDebitUsd,
      steps,
      isChained: snaps.length >= 2,
      est,
    };
  }

  function computePortfolioAttribution(tradesList, spotOverride) {
    const list = Array.isArray(tradesList) ? tradesList : [];
    const byTradeId = {};
    const total = {
      spotUsd: 0,
      timeUsd: 0,
      frontVolUsd: 0,
      backVolUsd: 0,
      volUsd: 0,
      residUsd: 0,
      slipUsd: 0,
      pnlUsd: 0,
      costUsd: 0,
      roiPct: 0,
      steps: 0,
      tradeCount: 0,
      chainedCount: 0,
    };
    list.forEach((t) => {
      const est = estimateTradeLiveState(t, spotOverride);
      const attr = computeTradeChainedAttribution(t, spotOverride, est);
      if (!attr) return;
      byTradeId[t.id] = attr;
      total.spotUsd += attr.spotUsd;
      total.timeUsd += attr.timeUsd;
      total.frontVolUsd += attr.frontVolUsd;
      total.backVolUsd += attr.backVolUsd;
      total.volUsd += attr.volUsd;
      total.residUsd += attr.residUsd;
      total.slipUsd += attr.slipUsd;
      total.pnlUsd += attr.pnlUsd;
      total.costUsd += Math.abs(attr.entryDebitUsd);
      total.steps += attr.steps;
      total.tradeCount += 1;
      if (attr.isChained) total.chainedCount += 1;
    });
    total.roiPct = total.costUsd > 0 ? (total.pnlUsd / total.costUsd) * 100 : 0;
    return { total, byTradeId };
  }

  function buildSparklineSvg(snapshots, width = 148, height = 28) {
    const list = Array.isArray(snapshots) ? snapshots : [];
    if (list.length < 2) {
      return '<span class="text-[10px] sc-mono-num text-slate-500">1 pt (Mark to log)</span>';
    }
    const vals = list.map((s) => Number(s.pnl_usd || 0));
    let minV = Math.min(0, ...vals);
    let maxV = Math.max(0, ...vals);
    if (Math.abs(maxV - minV) < 10) { maxV += 25; minV -= 25; }
    const padX = 4;
    const padY = 4;
    const plotW = width - padX * 2;
    const plotH = height - padY * 2;
    const xAt = (i) => padX + (i / (vals.length - 1)) * plotW;
    const yAt = (v) => padY + ((maxV - v) / (maxV - minV)) * plotH;
    const pts = vals.map((v, i) => `${xAt(i).toFixed(1)},${yAt(v).toFixed(1)}`).join(' ');
    const lastV = vals[vals.length - 1];
    const col = lastV >= 0 ? '#10b981' : '#f43f5e';
    const zy = yAt(0).toFixed(1);
    return `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" class="overflow-visible">
      <line x1="${padX}" y1="${zy}" x2="${width - padX}" y2="${zy}" stroke="rgba(148,163,184,0.35)" stroke-dasharray="2,2" stroke-width="1" />
      <polyline fill="none" stroke="${col}" stroke-width="1.6" stroke-linejoin="round" points="${pts}" />
      <circle cx="${xAt(vals.length - 1).toFixed(1)}" cy="${yAt(lastV).toFixed(1)}" r="2.5" fill="${col}" />
    </svg>`;
  }

  function _summarizeLegs(trade) {
    const legs = trade.legs || [];
    if (!legs.length) return '--';
    if (trade.mode === 'double' && legs.length === 4) {
      const p = legs.find((l) => l.right === 'P');
      const c = legs.find((l) => l.right === 'C');
      return `${p ? p.strike : '--'}P + ${c ? c.strike : '--'}C`;
    }
    const allOneExp = new Set(legs.map((l) => l.iso_date)).size <= 1;
    if (allOneExp && legs.length > 1) {
      return legs.map((l) => {
        const r = Number(l.ratio || 1);
        const sgn = Number(l.side || 1) < 0 ? '-' : '+';
        return `${sgn}${r > 1 ? r + 'x' : ''}${l.strike}${l.right}`;
      }).join(' ');
    }
    return legs.map((l) => {
      const r = Number(l.ratio || 1);
      const sgn = Number(l.side || 1) < 0 ? '-' : '+';
      const d = l.iso_date ? l.iso_date.slice(5) : '';
      return `${sgn}${r > 1 ? r + 'x' : ''}${l.strike}${l.right}(${d})`;
    }).join(' ');
  }

  function _renderPill() {
    const dot = document.getElementById('tb-pill-dot');
    const txt = document.getElementById('tb-pill-text');
    const btn = document.getElementById('btn-trade-book');
    if (!dot || !txt || !btn) return;

    const openTrades = (tb.trades || []).filter((t) => t.status === 'open');
    const openCnt = openTrades.length;
    if (openCnt === 0) {
      dot.className = 'w-2 h-2 rounded-full bg-slate-500';
      txt.textContent = 'Trades';
      btn.className = 'flex items-center space-x-1.5 px-2.5 py-1 rounded-md text-[11px] font-mono font-semibold bg-slate-800/90 hover:bg-slate-700 text-slate-300 border border-slate-700 transition cursor-pointer';
      return;
    }

    let netPnlUsd = 0;
    let urgent = false;
    openTrades.forEach((t) => {
      const est = estimateTradeLiveState(t, tb.liveSpot);
      if (est) {
        netPnlUsd += est.pnlUsd;
        if (est.hasUrgentExpiry) urgent = true;
      }
    });

    txt.textContent = `Trades · ${openCnt} (${fmtDollar(netPnlUsd)})`;
    if (urgent) {
      dot.className = 'w-2 h-2 rounded-full bg-amber-400 animate-pulse';
      btn.className = 'flex items-center space-x-1.5 px-2.5 py-1 rounded-md text-[11px] font-mono font-semibold bg-amber-950/60 hover:bg-amber-900/70 text-amber-200 border border-amber-500/50 transition cursor-pointer';
    } else if (netPnlUsd >= 0) {
      dot.className = 'w-2 h-2 rounded-full bg-emerald-400';
      btn.className = 'flex items-center space-x-1.5 px-2.5 py-1 rounded-md text-[11px] font-mono font-semibold bg-emerald-950/60 hover:bg-emerald-900/70 text-emerald-200 border border-emerald-500/50 transition cursor-pointer';
    } else {
      dot.className = 'w-2 h-2 rounded-full bg-rose-400';
      btn.className = 'flex items-center space-x-1.5 px-2.5 py-1 rounded-md text-[11px] font-mono font-semibold bg-rose-950/60 hover:bg-rose-900/70 text-rose-200 border border-rose-500/50 transition cursor-pointer';
    }
  }

  function renderPopoverList() {
    const listEl = document.getElementById('tb-list');
    const sumEl = document.getElementById('tb-summary-bar');
    if (!listEl) return;

    document.querySelectorAll('.tb-filter-btn').forEach((btn) => {
      const act = btn.dataset.tbFilter === tb.filter;
      btn.className = act
        ? 'tb-filter-btn px-2 py-0.5 rounded text-[10px] font-semibold bg-cyan-500/20 text-cyan-300 border border-cyan-400/50 cursor-pointer'
        : 'tb-filter-btn px-2 py-0.5 rounded text-[10px] font-medium text-slate-400 hover:text-white border border-transparent cursor-pointer';
    });

    const filtered = (tb.trades || []).filter((t) => (tb.filter === 'all' ? true : t.status === tb.filter));
    const btnMarkAll = document.getElementById('tb-btn-mark-all');
    const openCount = (tb.trades || []).filter((t) => t.status === 'open').length;
    if (btnMarkAll) btnMarkAll.classList.toggle('hidden', openCount === 0);

    const portAttr = filtered.length ? computePortfolioAttribution(filtered, tb.liveSpot) : null;

    if (sumEl) {
      if (!filtered.length || !portAttr) {
        sumEl.classList.add('hidden');
      } else {
        const tot = portAttr.total;
        const pCls = tot.pnlUsd >= 0 ? 'text-emerald-400' : 'text-rose-400';
        const valCol = (v, neutralZero = false) => {
          if (neutralZero && Math.abs(v) < 0.5) return 'text-slate-400';
          return v >= 0 ? 'text-emerald-300' : 'text-rose-300';
        };
        const scopeLbl = tb.filter === 'all' ? 'All Trades' : (tb.filter === 'closed' ? 'Closed Realized' : 'Open Portfolio');
        const spotSub = tb.liveSpot > 0 ? `SPX ${tb.liveSpot.toFixed(1)}` : 'Live SPX --';
        const timeSub = tot.steps > 0 ? `${tot.steps} chained step${tot.steps === 1 ? '' : 's'}` : 'BSM Var-T est';
        const slipBadge = Math.abs(tot.slipUsd) >= 1 ? `<span>&middot; Slip ${fmtDollar(tot.slipUsd)}</span>` : '';
        const card4Title = `Exact mark-inverted Var-T attribution | Resid ${fmtDollar(tot.residUsd)}${Math.abs(tot.slipUsd) >= 1 ? ' | Entry Slip ' + fmtDollar(tot.slipUsd) : ''}`;

        sumEl.innerHTML = `<div class="flex flex-wrap items-center justify-between gap-2">
            <span class="flex items-center gap-1.5 text-slate-400">
              <span>${scopeLbl} (<strong class="text-slate-200">${filtered.length}</strong>)</span>
              <span class="px-1 py-0.2 rounded text-[8px] font-bold bg-teal-950/80 text-teal-300 border border-teal-700/60">VAR-T</span>
            </span>
            <span class="flex items-center gap-2">
              <span class="text-slate-400">Net P&amp;L:</span>
              <strong class="${pCls}">${fmtDollar(tot.pnlUsd)}</strong>
              <span class="${pCls}">(${tot.roiPct >= 0 ? '+' : ''}${tot.roiPct.toFixed(1)}%)</span>
            </span>
          </div>
          <div class="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
            <div class="bg-[#0b0f19]/90 border border-slate-800 rounded-lg px-2 py-1.5">
              <div class="text-[8px] uppercase tracking-wider text-slate-400">&Delta;Spot</div>
              <div class="text-xs font-bold ${valCol(tot.spotUsd, true)} mt-0.5">${fmtDollar(tot.spotUsd)}</div>
              <div class="text-[9px] text-slate-500 truncate">${spotSub}</div>
            </div>
            <div class="bg-[#0b0f19]/90 border border-slate-800 rounded-lg px-2 py-1.5">
              <div class="text-[8px] uppercase tracking-wider text-slate-400">&Delta;Time (Var-T &Theta;)</div>
              <div class="text-xs font-bold ${valCol(tot.timeUsd, true)} mt-0.5">${fmtDollar(tot.timeUsd)}</div>
              <div class="text-[9px] text-slate-500 truncate">${timeSub}</div>
            </div>
            <div class="bg-[#0b0f19]/90 border border-slate-800 rounded-lg px-2 py-1.5">
              <div class="text-[8px] uppercase tracking-wider text-slate-400">&Delta;Vol (Front / Back)</div>
              <div class="text-xs font-bold ${valCol(tot.volUsd, true)} mt-0.5">${fmtDollar(tot.volUsd)}</div>
              <div class="text-[9px] text-slate-400 truncate">A ${fmtDollar(tot.frontVolUsd)} &middot; B ${fmtDollar(tot.backVolUsd)}</div>
            </div>
            <div class="bg-[#0b0f19]/90 border border-slate-800 rounded-lg px-2 py-1.5" title="${escHtml(card4Title)}">
              <div class="text-[8px] uppercase tracking-wider text-slate-400">Net P&amp;L &amp; Resid</div>
              <div class="text-xs font-bold ${pCls} mt-0.5">${fmtDollar(tot.pnlUsd)}</div>
              <div class="text-[9px] text-slate-400 flex flex-wrap items-center gap-x-1 leading-tight mt-0.5"><span>Resid ${fmtDollar(tot.residUsd)}</span>${slipBadge}</div>
            </div>
          </div>`;
        sumEl.classList.remove('hidden');
      }
    }

    if (!filtered.length) {
      const hint = tb.filter === 'closed'
        ? 'No closed trades yet.'
        : 'No saved trades yet. Open any calculator and click <strong class="text-emerald-300">Save Trade</strong>.';
      listEl.innerHTML = `<div class="rounded-lg bg-slate-950/70 border border-slate-800 p-5 text-center text-[11px] text-slate-400">${hint}</div>`;
      return;
    }

    listEl.innerHTML = filtered.map((t) => {
      const attr = portAttr ? portAttr.byTradeId[t.id] : null;
      const est = attr ? attr.est : estimateTradeLiveState(t, tb.liveSpot);
      const isClosed = t.status === 'closed';
      const stCls = isClosed
        ? 'bg-slate-700/80 text-slate-300 border-slate-600'
        : (est.frontRem <= 0 ? 'bg-amber-500/20 text-amber-300 border-amber-500/40' : 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40');
      const stText = isClosed ? 'CLOSED' : (est.frontRem <= 0 ? 'FRONT EXP' : 'OPEN');
      const pnlCol = est.pnlUsd >= 0 ? 'text-emerald-400' : 'text-rose-400';
      const miniCol = (v) => (Math.abs(v) < 0.5 ? 'text-slate-400' : (v >= 0 ? 'text-emerald-300' : 'text-rose-300'));
      const strategy = t.strategy || (t.mode === 'double' ? 'Double Calendar' : 'Calendar');
      const sourceTag = t.source || 'Term Structure';
      const legsStr = _summarizeLegs(t);
      const spark = buildSparklineSvg(t.snapshots, 108, 22);
      const attrTitle = attr
        ? `Front IV ${fmtDollar(attr.frontVolUsd)} | Back IV ${fmtDollar(attr.backVolUsd)} | Resid ${fmtDollar(attr.residUsd)}${Math.abs(attr.slipUsd) >= 1 ? ' | Slip ' + fmtDollar(attr.slipUsd) : ''}`
        : '';
      const attrStrip = attr
        ? `<div class="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[10px] sc-mono-num text-slate-400" title="${escHtml(attrTitle)}">
            <span>Spot <strong class="${miniCol(attr.spotUsd)}">${fmtDollar(attr.spotUsd)}</strong></span>
            <span>Time <strong class="${miniCol(attr.timeUsd)}">${fmtDollar(attr.timeUsd)}</strong></span>
            <span>Vol <strong class="${miniCol(attr.volUsd)}">${fmtDollar(attr.volUsd)}</strong> <span class="text-slate-500">(A ${fmtDollar(attr.frontVolUsd)} / B ${fmtDollar(attr.backVolUsd)})</span></span>
            <span>Resid <strong class="${miniCol(attr.residUsd)}">${fmtDollar(attr.residUsd)}</strong></span>
          </div>`
        : '';

      return `<div class="rounded-lg bg-slate-950/85 border border-slate-800 hover:border-slate-700 p-2.5 space-y-1.5 transition">
        <div class="flex items-start justify-between gap-2">
          <div class="space-y-0.5 min-w-0">
            <div class="flex flex-wrap items-center gap-1.5">
              <span class="px-1.5 py-0.2 rounded text-[9px] font-bold border ${stCls}">${stText}</span>
              <span class="text-xs font-bold text-white truncate">${escHtml(t.name)}</span>
              <span class="px-1.5 py-0.2 rounded text-[9px] font-semibold bg-cyan-950/80 text-cyan-300 border border-cyan-800/60">${escHtml(strategy)}</span>
              <span class="px-1.5 py-0.2 rounded text-[9px] bg-slate-800 text-slate-300">${escHtml(sourceTag)}</span>
            </div>
            <div class="text-[10px] sc-mono-num text-slate-400 truncate">
              ${escHtml(legsStr)} · x${Number(t.qty || 1)} · ${escHtml(est.elapsedLabel)} · Rem ${est.frontRem.toFixed(1)}D/${est.backRem.toFixed(1)}D
            </div>
          </div>
          <div class="text-right sc-mono-num flex-shrink-0">
            <div class="text-xs font-bold ${pnlCol}">${fmtDollar(est.pnlUsd)}</div>
            <div class="text-[10px] ${pnlCol}">${est.roiPct >= 0 ? '+' : ''}${est.roiPct.toFixed(1)}% ROI</div>
          </div>
        </div>
        ${attrStrip}

        <div class="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-slate-800/70">
          <div class="flex items-center gap-2.5 text-[10px] sc-mono-num text-slate-400">
            <span>Entry <strong class="text-slate-200">${fmtCostDollar(est.entryDebitUsd)}</strong></span>
            <span>→</span>
            <span>${isClosed ? 'Exit' : 'Mark'} <strong class="text-cyan-300">${fmtCostDollar(est.liveSpreadValUsd)}</strong></span>
            <span class="hidden sm:inline">${spark}</span>
          </div>
          <div class="flex items-center gap-1.5">
            <button data-tb-act="open" data-tb-id="${escHtml(t.id)}" type="button" class="px-2 py-0.5 rounded text-[10px] font-semibold bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-500/50 text-cyan-200 cursor-pointer">Open in Calc</button>
            ${!isClosed ? `<button data-tb-act="mark" data-tb-id="${escHtml(t.id)}" type="button" class="px-2 py-0.5 rounded text-[10px] font-medium bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 cursor-pointer">Mark</button>` : ''}
            <button data-tb-act="delete" data-tb-id="${escHtml(t.id)}" type="button" class="px-2 py-0.5 rounded text-[10px] font-medium bg-rose-950/60 hover:bg-rose-900/70 border border-rose-700/50 text-rose-300 cursor-pointer">Del</button>
          </div>
        </div>
      </div>`;
    }).join('');

    listEl.querySelectorAll('button[data-tb-act]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = btn.dataset.tbId;
        const act = btn.dataset.tbAct;
        if (act === 'open') _openTradeInCalculator(id);
        else if (act === 'mark') refreshMark(id, btn);
        else if (act === 'delete') deleteTrade(id);
      });
    });
  }

  function _dispatchTradesChanged(detail = {}) {
    window.dispatchEvent(new CustomEvent('overvix:trades-changed', {
      detail: { trades: tb.trades, ...detail },
    }));
  }

  function syncTrades(trades, detail = {}) {
    if (Array.isArray(trades)) {
      tb.trades = trades;
      _renderPill();
      const pop = document.getElementById('popover-trade-book');
      if (pop && !pop.classList.contains('hidden')) {
        renderPopoverList();
      }
      _dispatchTradesChanged(detail);
    }
  }

  async function fetchTrades() {
    try {
      const resp = await fetch('/api/spread-trades');
      if (!resp.ok) return tb.trades;
      const data = await resp.json().catch(() => ({}));
      if (data && data.status === 'ok' && Array.isArray(data.trades)) {
        syncTrades(data.trades);
      }
    } catch (_) {
      // ignore startup offline state quietly
    }
    return tb.trades;
  }

  function _openTradeInCalculator(tradeId) {
    const trade = tb.trades.find((t) => t.id === tradeId);
    if (!trade) return;
    closePopover();
    const calcType = trade.calculator_type || 'calendar_diagonal';
    const opener = tb.calculators[calcType] || tb.calculators.calendar_diagonal;
    if (typeof opener === 'function') {
      opener(trade);
    }
  }

  async function refreshMark(tradeId, btnEl = null) {
    const stEl = document.getElementById('tb-status');
    const origText = btnEl ? btnEl.textContent : '';
    if (btnEl) { btnEl.disabled = true; btnEl.textContent = '...'; }
    if (stEl) {
      stEl.textContent = 'Marking via IBKR...';
      stEl.className = 'text-[10px] font-mono text-cyan-300';
    }
    try {
      const resp = await fetch(`/api/spread-trades/${encodeURIComponent(tradeId)}/mark`, { method: 'POST' });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || data.status !== 'ok') {
        throw new Error(data.detail || `HTTP ${resp.status}`);
      }
      if (data.snapshot && typeof data.snapshot.spot === 'number' && data.snapshot.spot > 0) {
        tb.liveSpot = data.snapshot.spot;
      }
      syncTrades(data.trades, { updatedTradeId: tradeId, trade: data.trade });
      if (stEl) {
        stEl.textContent = (data.warnings && data.warnings.length)
          ? `Marked (${data.warnings[0]})`
          : `Marked @ ${data.snapshot?.as_of_et || 'IBKR'}`;
        stEl.className = `text-[10px] font-mono ${data.warnings?.length ? 'text-amber-300' : 'text-emerald-300'}`;
      }
      return data;
    } catch (err) {
      if (stEl) {
        stEl.textContent = err.message || 'Mark failed';
        stEl.className = 'text-[10px] font-mono text-rose-300';
      }
      throw err;
    } finally {
      if (btnEl) { btnEl.disabled = false; btnEl.textContent = origText || 'Mark'; }
    }
  }

  async function markAllOpenTrades() {
    if (tb.isMarkingAll) return;
    const openTrades = (tb.trades || []).filter((t) => t.status === 'open');
    if (!openTrades.length) return;
    tb.isMarkingAll = true;
    const btn = document.getElementById('tb-btn-mark-all');
    const icon = document.getElementById('tb-mark-all-icon');
    const lbl = document.getElementById('tb-mark-all-lbl');
    const stEl = document.getElementById('tb-status');
    if (btn) btn.disabled = true;
    if (icon) icon.classList.add('animate-spin');

    let okCnt = 0;
    let lastErr = '';
    for (let i = 0; i < openTrades.length; i++) {
      if (lbl) lbl.textContent = `Marking ${i + 1}/${openTrades.length}...`;
      try {
        await refreshMark(openTrades[i].id, null);
        okCnt++;
      } catch (e) {
        lastErr = e.message || 'Mark failed';
        if (lastErr.toLowerCase().includes('offline') || lastErr.toLowerCase().includes('disconnected')) {
          break;
        }
      }
    }

    tb.isMarkingAll = false;
    if (btn) btn.disabled = false;
    if (icon) icon.classList.remove('animate-spin');
    if (lbl) lbl.textContent = 'Mark All Open';
    if (stEl) {
      if (okCnt > 0 && !lastErr) {
        stEl.textContent = `Marked ${okCnt} open trade${okCnt > 1 ? 's' : ''}`;
        stEl.className = 'text-[10px] font-mono text-emerald-300';
      } else if (lastErr) {
        stEl.textContent = okCnt > 0 ? `Marked ${okCnt}/${openTrades.length}: ${lastErr}` : lastErr;
        stEl.className = 'text-[10px] font-mono text-rose-300';
      }
    }
  }

  async function deleteTrade(tradeId) {
    const stEl = document.getElementById('tb-status');
    try {
      const resp = await fetch(`/api/spread-trades/${encodeURIComponent(tradeId)}`, { method: 'DELETE' });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || data.status !== 'ok') {
        throw new Error(data.detail || `HTTP ${resp.status}`);
      }
      syncTrades(data.trades || [], { deletedTradeId: tradeId });
      if (stEl) {
        stEl.textContent = 'Trade deleted';
        stEl.className = 'text-[10px] font-mono text-slate-400';
      }
    } catch (err) {
      if (stEl) {
        stEl.textContent = err.message || 'Delete failed';
        stEl.className = 'text-[10px] font-mono text-rose-300';
      }
    }
  }

  async function deleteSnapshot(tradeId, snapIdx, tsUtc = '') {
    const qs = tsUtc ? `?ts_utc=${encodeURIComponent(tsUtc)}` : '';
    const url = `/api/spread-trades/${encodeURIComponent(tradeId)}/snapshots/${encodeURIComponent(snapIdx)}${qs}`;
    const resp = await fetch(url, { method: 'DELETE' });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data.status !== 'ok') {
      throw new Error(data.detail || `HTTP ${resp.status}`);
    }
    syncTrades(data.trades || []);
    return data;
  }

  function setLiveSpot(spot) {
    const num = Number(spot);
    if (!isFinite(num) || num <= 0) return;
    tb.liveSpot = num;
    const now = Date.now();
    if (Math.abs(num - tb.lastPillSpot) >= 0.25 || (now - tb.lastPillRenderMs) >= 1500) {
      tb.lastPillSpot = num;
      tb.lastPillRenderMs = now;
      _renderPill();
      const pop = document.getElementById('popover-trade-book');
      if (pop && !pop.classList.contains('hidden')) {
        renderPopoverList();
      }
    }
  }

  function registerCalculator(calculatorType, openerFn) {
    if (calculatorType && typeof openerFn === 'function') {
      tb.calculators[calculatorType] = openerFn;
    }
  }

  function openPopover() {
    const pop = document.getElementById('popover-trade-book');
    if (!pop) return;
    document.getElementById('popover-vol-playbook')?.classList.add('hidden');
    document.getElementById('popover-swing-div')?.classList.add('hidden');
    pop.classList.remove('hidden');
    renderPopoverList();
    fetchTrades();
  }

  function closePopover() {
    document.getElementById('popover-trade-book')?.classList.add('hidden');
  }

  function init() {
    if (tb.initialized) return;
    tb.initialized = true;

    const btn = document.getElementById('btn-trade-book');
    const pop = document.getElementById('popover-trade-book');
    if (btn && pop) {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (pop.classList.contains('hidden')) {
          openPopover();
        } else {
          closePopover();
        }
      });
      pop.addEventListener('click', (e) => e.stopPropagation());
      document.addEventListener('click', () => {
        if (!pop.classList.contains('hidden')) closePopover();
      });
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && !pop.classList.contains('hidden')) closePopover();
      });
    }

    document.querySelectorAll('.tb-filter-btn').forEach((fBtn) => {
      fBtn.addEventListener('click', () => {
        tb.filter = fBtn.dataset.tbFilter || 'open';
        renderPopoverList();
      });
    });

    document.getElementById('tb-btn-mark-all')?.addEventListener('click', markAllOpenTrades);

    fetchTrades();
  }

  window.OvervixTradeBook = {
    init,
    fetchTrades,
    syncTrades,
    getTrades: () => tb.trades,
    getVisibleTrades: () => (tb.trades || []).filter((t) => (tb.filter === 'all' ? true : t.status === tb.filter)),
    getTradeById: (id) => (tb.trades || []).find((t) => t.id === id) || null,
    getLiveSpot: () => tb.liveSpot,
    setLiveSpot,
    registerCalculator,
    openPopover,
    closePopover,
    refreshMark,
    deleteTrade,
    deleteSnapshot,
    bsm,
    fmtDollar,
    fmtCostDollar,
    escHtml,
    computeRemainingDte,
    formatElapsed,
    buildSparklineSvg,
    estimateTradeLiveState,
    computeTradeChainedAttribution,
    computePortfolioAttribution,
  };
})();
