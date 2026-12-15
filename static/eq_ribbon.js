/**
 * Overvix Equal-Delta Term Structure & Volatility Ribbon Module (SPX-Only)
 * Visualizes 1D / 9D / 30D / 90D equal-delta IV curves (25Δ Put, ATM, 25Δ Call),
 * 25Δ Risk Reversal skew, and 25Δ Butterfly curvature side-by-side (1/3 each),
 * plus Calendar Spreads across tenors.
 */
(function () {
  'use strict';

  const LIVE_THROTTLE_MS = 900;
  const ROT_HISTORY_FETCH_MS = 30000;

  const TENOR_DEFS = [
    { key: 'd1', label: '1D', sub: 'O/N', defaultDte: 1 },
    { key: 'd9', label: '9D', sub: 'Wkly', defaultDte: 9 },
    { key: 'd30', label: '30D', sub: 'Std', defaultDte: 30 },
    { key: 'd90', label: '90D', sub: 'Qtr', defaultDte: 90 },
  ];

  const ROT_SEGMENTS = [
    { key: '1_9', label: '1D–9D' },
    { key: '9_30', label: '9D–30D' },
    { key: '30_90', label: '30D–90D' },
  ];

  const state = {
    initialized: false,
    xScaleMode: 'cat', // 'cat' | 'sqrt'
    rrMetric: 'raw', // 'raw' | 'norm'
    show10dWings: false,
    ghostMode: '2h', // 'off' | '1h' | '2h' | 'open' | 'custom'
    customRefTs: null,
    externalExpirySlots: [],
    showRotationPanel: true,
    rotSegment: null, // null -> auto-follow Playbook leader ('1_9' | '9_30' | '30_90')
    matrixScaleMode: 'scaled', // 'scaled' | 'raw'
    matrixUseVarTime: true,
    matrixTradeMode: 'carry', // 'carry' | 'fade'
    selectedMatrixKey: null,
    lastMatrixClickKey: null,
    lastMatrixClickTs: 0,
    lastRot: null,
    lastSurface: null,
    assetPair: 'SPX',
    isHistorical: false,
    isGthEnabled: false,
    lastPayload: null,
    lastMeta: null,
    lastSig: '',
    lastRenderTs: 0,
    pendingTimer: null,
    lastRenderedRows: [],
    lastRenderedX: [],
    lastInspectClickTs: 0,
    lastRotRenderedSamples: [],
    lastRotRenderedXMs: [],
    lastRotClickTs: 0,
    rotHistorySamples: [],
    rotHistorySessionDate: '',
    rotHistoryLastFetchTs: 0,
    rotHistoryInFlight: false,
    clientFallbackSamples: [],
    clientFallbackSessionDate: '',
  };

  const els = {};

  function cacheDom() {
    const ids = [
      'card-panel-eq-ribbon',
      'eq-ribbon-status-pill',
      'eq-ribbon-iv-meta',
      'eq-ribbon-iv-clock-badge',
      'eq-ribbon-iv-chart',
      'eq-ribbon-rr-title',
      'eq-ribbon-rr-meta',
      'eq-ribbon-rr-chart',
      'eq-ribbon-bf-title',
      'eq-ribbon-bf-meta',
      'eq-ribbon-bf-chart',
      'eq-ribbon-spreads-bar',
      'btn-ribbon-scale-cat',
      'btn-ribbon-scale-sqrt',
      'btn-ribbon-rr-raw',
      'btn-ribbon-rr-norm',
      'btn-ribbon-clock-var',
      'btn-ribbon-clock-cal',
      'btn-ribbon-toggle-10d',
      'btn-ribbon-ghost-off',
      'btn-ribbon-ghost-1h',
      'btn-ribbon-ghost-2h',
      'btn-ribbon-ghost-open',
      'btn-ribbon-ghost-custom',
      'btn-ribbon-toggle-rot',
      'eq-ribbon-rot-panel',
      'btn-rot-seg-1_9',
      'btn-rot-seg-9_30',
      'btn-rot-seg-30_90',
      'eq-ribbon-rot-meta',
      'eq-ribbon-rot-chart',
      'eq-ribbon-matrix-leader',
      'eq-ribbon-rot-matrix',
      'btn-rot-matrix-scaled',
      'btn-rot-matrix-raw',
      'btn-rot-trade-carry',
      'btn-rot-trade-fade',
    ];
    ids.forEach((id) => {
      els[id] = document.getElementById(id);
    });
  }

  function isFinitePos(v) {
    return typeof v === 'number' && Number.isFinite(v) && v > 0;
  }

  function isFiniteNum(v) {
    return typeof v === 'number' && Number.isFinite(v);
  }

  function fmtSigned(v, dec = 2, suffix = '') {
    if (!isFiniteNum(v)) return '--';
    return `${v >= 0 ? '+' : ''}${v.toFixed(dec)}${suffix}`;
  }

  function fmtStrike(k) {
    if (!isFinitePos(k)) return '--';
    return Math.round(k).toLocaleString('en-US');
  }

  function fmtMaturity(expStr, dteVal) {
    if (!expStr || String(expStr).length < 8) {
      return isFiniteNum(dteVal) ? `${dteVal}D` : '--';
    }
    const s = String(expStr);
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const mIdx = Math.max(0, Math.min(11, Number(s.slice(4, 6)) - 1));
    const day = Number(s.slice(6, 8));
    const yr = s.slice(2, 4);
    const dtePart = isFiniteNum(dteVal) ? ` (${dteVal}d)` : '';
    return `${day} ${months[mIdx]} '${yr}${dtePart}`;
  }

  function getChartH(el, defaultH) {
    const card = els['card-panel-eq-ribbon'];
    if (card && card.classList.contains('chart-card-fullscreen') && el) {
      const h = Math.floor(el.getBoundingClientRect().height);
      if (h > 110) return h;
    }
    return defaultH;
  }

  function fmtShortExpDate(expStr, isoDate) {
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    if (expStr && String(expStr).length >= 8) {
      const s = String(expStr);
      const mIdx = Math.max(0, Math.min(11, Number(s.slice(4, 6)) - 1));
      const day = Number(s.slice(6, 8));
      return `${day} ${months[mIdx]}`;
    }
    if (isoDate && String(isoDate).length >= 10) {
      const s = String(isoDate);
      const mIdx = Math.max(0, Math.min(11, Number(s.slice(5, 7)) - 1));
      const day = Number(s.slice(8, 10));
      return `${day} ${months[mIdx]}`;
    }
    return '';
  }

  function extractSurface(payload, meta, rot = null) {
    const rr = payload && payload.risk_reversal ? payload.risk_reversal : null;
    const tenorsMap = (rr && rr.tenors) ? rr.tenors : {};
    const useVar = Boolean(state.matrixUseVarTime);
    const varFactors = (rot && rot.var_factors) ? rot.var_factors : {};
    const varDaysMap = (rot && rot.var_days) ? rot.var_days : {};
    const baseRows = [];

    TENOR_DEFS.forEach((def) => {
      const obj = def.key === 'd30' ? rr : tenorsMap[def.key];
      if (!obj) return;
      const putIvRaw = Number(obj.put_iv);
      const atmIvRaw = Number(obj.atm_iv);
      const callIvRaw = Number(obj.call_iv);
      if (!isFinitePos(putIvRaw) || !isFinitePos(atmIvRaw) || !isFinitePos(callIvRaw)) return;

      const dte = isFinitePos(obj.dte)
        ? Number(obj.dte)
        : (def.key === 'd30' && obj.is_constant_maturity ? 30 : def.defaultDte);
      const varFactor = (useVar && isFinitePos(varFactors[def.key])) ? Number(varFactors[def.key]) : 1.0;
      const varDays = isFinitePos(varDaysMap[def.key]) ? Number(varDaysMap[def.key]) : dte;

      const putIv = putIvRaw * varFactor;
      const atmIv = atmIvRaw * varFactor;
      const callIv = callIvRaw * varFactor;
      const rawRrRaw = isFiniteNum(obj.raw_rr)
        ? Number(obj.raw_rr)
        : (isFiniteNum(obj.current) ? Number(obj.current) : (putIvRaw - callIvRaw));
      const rawRr = useVar ? (putIv - callIv) : rawRrRaw;
      const normRr = isFiniteNum(obj.norm_rr)
        ? Number(obj.norm_rr)
        : (atmIvRaw > 0 ? rawRrRaw / atmIvRaw : null);
      const bfRaw = isFiniteNum(obj.butterfly)
        ? Number(obj.butterfly)
        : (0.5 * (putIvRaw + callIvRaw) - atmIvRaw);
      const butterfly = useVar ? (0.5 * (putIv + callIv) - atmIv) : bfRaw;
      const normBf = isFiniteNum(obj.norm_bf)
        ? Number(obj.norm_bf)
        : (atmIvRaw > 0 ? bfRaw / atmIvRaw : null);

      const put10IvRaw = (isFinitePos(obj.put10_iv) && obj.put10_liquid !== false) ? Number(obj.put10_iv) : null;
      const call10IvRaw = (isFinitePos(obj.call10_iv) && obj.call10_liquid !== false) ? Number(obj.call10_iv) : null;

      baseRows.push({
        key: def.key,
        isPicked: false,
        pickTag: null,
        pickKey: null,
        slotRef: null,
        label: def.label,
        sub: def.sub,
        dte,
        dteDisplay: dte,
        varDays,
        varFactor,
        useVarTime: useVar,
        expiration: obj.expiration || '',
        isConstant: Boolean(def.key === 'd30' && obj.is_constant_maturity),
        putIv,
        atmIv,
        callIv,
        putIvRaw,
        atmIvRaw,
        callIvRaw,
        rawRr,
        normRr,
        butterfly,
        normBf,
        putStrike: isFinitePos(obj.put_strike) ? Number(obj.put_strike) : null,
        atmStrike: isFinitePos(obj.atm_strike) ? Number(obj.atm_strike) : null,
        callStrike: isFinitePos(obj.call_strike) ? Number(obj.call_strike) : null,
        put10Iv: put10IvRaw !== null ? put10IvRaw * varFactor : null,
        call10Iv: call10IvRaw !== null ? call10IvRaw * varFactor : null,
        put10IvRaw,
        call10IvRaw,
        rawRr10d: isFiniteNum(obj.raw_rr_10d) ? Number(obj.raw_rr_10d) * varFactor : null,
      });
    });

    const extraPickedRows = [];
    const allPickedRefs = [];
    const normExp8 = (s) => String(s || '').replace(/\D/g, '').slice(0, 8);
    const extSlots = Array.isArray(state.externalExpirySlots) ? state.externalExpirySlots : [];
    extSlots.forEach((slot, idx) => {
      const d = slot && slot.data ? slot.data : null;
      const smile = d && d.smile ? d.smile : null;
      if (!smile) return;
      const putIvRaw = Number(smile.put_iv);
      const atmIvRaw = Number(smile.atm_iv);
      const callIvRaw = Number(smile.call_iv);
      if (!isFinitePos(putIvRaw) || !isFinitePos(atmIvRaw) || !isFinitePos(callIvRaw)) return;

      const dteRaw = isFiniteNum(d.dte_days ?? slot.dte_days) ? Number(d.dte_days ?? slot.dte_days) : 0;
      const dte = Math.max(0.25, dteRaw);
      let varFactor = 1.0;
      let varDays = dte;
      const ptObj = (slot && slot.pt) ? slot.pt : null;
      const tCalVal = (ptObj && isFinitePos(ptObj.t_cal))
        ? Number(ptObj.t_cal)
        : (isFinitePos(d.t_cal) ? Number(d.t_cal) : null);
      const tVarVal = (ptObj && isFinitePos(ptObj.t_var))
        ? Number(ptObj.t_var)
        : (isFinitePos(d.t_var) ? Number(d.t_var) : null);
      if (tCalVal !== null && tVarVal !== null) {
        const rawFac = Math.sqrt(tCalVal / tVarVal);
        if (useVar) varFactor = Math.max(0.45, Math.min(1.35, rawFac));
        varDays = tVarVal * 261.06;
      }
      const putIv = putIvRaw * varFactor;
      const atmIv = atmIvRaw * varFactor;
      const callIv = callIvRaw * varFactor;

      const pickTag = idx === 0 ? 'A' : 'B';
      const expStr = slot.exp || '';
      const isoStr = d.iso_date || slot.iso_date || '';
      const shortDate = fmtShortExpDate(expStr, isoStr);
      const pickSub = shortDate ? `${pickTag} ${shortDate}` : pickTag;

      const pickExp8 = normExp8(expStr || isoStr);
      const matchedBase = baseRows.find((r) => {
        if (!r || r.pickTag) return false;
        const baseExp8 = normExp8(r.expiration);
        if (pickExp8 && baseExp8 && pickExp8 === baseExp8) return true;
        if (r.key === 'd30' && r.isConstant && dteRaw === 30) return true;
        return false;
      });
      if (matchedBase) {
        matchedBase.pickTag = pickTag;
        matchedBase.pickKey = slot.key;
        matchedBase.slotRef = slot;
        matchedBase.pickSub = pickSub;
        allPickedRefs.push(matchedBase);
        return;
      }

      const rawRrRaw = isFiniteNum(smile.raw_rr) ? Number(smile.raw_rr) : (putIvRaw - callIvRaw);
      const rawRr = useVar ? (putIv - callIv) : rawRrRaw;
      const normRr = isFiniteNum(smile.norm_rr) ? Number(smile.norm_rr) : (atmIvRaw > 0 ? rawRrRaw / atmIvRaw : null);
      const bfRaw = isFiniteNum(smile.butterfly) ? Number(smile.butterfly) : (0.5 * (putIvRaw + callIvRaw) - atmIvRaw);
      const butterfly = useVar ? (0.5 * (putIv + callIv) - atmIv) : bfRaw;
      const normBf = isFiniteNum(smile.butterfly_norm)
        ? Number(smile.butterfly_norm)
        : (atmIvRaw > 0 ? bfRaw / atmIvRaw : null);

      const put10IvRaw = (isFinitePos(smile.put10_iv) && smile.put10_liquid !== false) ? Number(smile.put10_iv) : null;
      const call10IvRaw = (isFinitePos(smile.call10_iv) && smile.call10_liquid !== false) ? Number(smile.call10_iv) : null;

      const pickedRow = {
        key: `pick_${slot.key}`,
        isPicked: true,
        pickTag,
        pickKey: slot.key,
        slotRef: slot,
        label: `${dteRaw}D`,
        sub: pickSub,
        pickSub,
        dte,
        dteDisplay: dteRaw,
        varDays,
        varFactor,
        useVarTime: useVar,
        expiration: expStr || isoStr,
        isConstant: false,
        putIv,
        atmIv,
        callIv,
        putIvRaw,
        atmIvRaw,
        callIvRaw,
        rawRr,
        normRr,
        butterfly,
        normBf,
        putStrike: isFinitePos(smile.put_strike) ? Number(smile.put_strike) : null,
        atmStrike: isFinitePos(smile.atm_strike) ? Number(smile.atm_strike) : null,
        callStrike: isFinitePos(smile.call_strike) ? Number(smile.call_strike) : null,
        put10Iv: put10IvRaw !== null ? put10IvRaw * varFactor : null,
        call10Iv: call10IvRaw !== null ? call10IvRaw * varFactor : null,
        put10IvRaw,
        call10IvRaw,
        rawRr10d: isFiniteNum(smile.raw_rr_10d) ? Number(smile.raw_rr_10d) * varFactor : null,
      };
      extraPickedRows.push(pickedRow);
      allPickedRefs.push(pickedRow);
    });

    const rows = [...baseRows, ...extraPickedRows].sort((a, b) => (
      (a.dte - b.dte) || ((a.isPicked ? 1 : 0) - (b.isPicked ? 1 : 0))
    ));

    const isGth = Boolean(
      meta &&
      meta.isGthEnabled &&
      payload &&
      (payload.session_status === 'GTH_ACTIVE' || payload.session_status === 'OVERNIGHT_ES_ONLY')
    );

    const spreads = [];
    for (let i = 0; i < baseRows.length - 1; i++) {
      const a = baseRows[i];
      const b = baseRows[i + 1];
      spreads.push({
        label: `${a.label}–${b.label}`,
        isPickedSpread: false,
        put: a.putIv - b.putIv,
        atm: a.atmIv - b.atmIv,
        call: a.callIv - b.callIv,
        rr: a.rawRr - b.rawRr,
        bf: a.butterfly - b.butterfly,
      });
    }
    if (allPickedRefs.length === 2) {
      const pA = allPickedRefs.find((r) => r.pickTag === 'A') || allPickedRefs[0];
      const pB = allPickedRefs.find((r) => r.pickTag === 'B') || allPickedRefs[1];
      spreads.push({
        label: 'Picked A–B',
        isPickedSpread: true,
        put: pA.putIv - pB.putIv,
        atm: pA.atmIv - pB.atmIv,
        call: pA.callIv - pB.callIv,
        rr: pA.rawRr - pB.rawRr,
        bf: pA.butterfly - pB.butterfly,
      });
    }

    return {
      rows,
      baseRows,
      pickedCount: allPickedRefs.length,
      pickedTags: allPickedRefs.map((r) => r.pickTag),
      spreads,
      useVarTime: useVar,
      isGth,
      isHistorical: Boolean(meta && meta.isHistorical),
      refSpot: rr && isFinitePos(rr.ref_spot) ? Number(rr.ref_spot) : null,
      refMode: rr && rr.ref_mode ? rr.ref_mode : 'session_close',
    };
  }

  function getRotationData(payload, isGth) {
    if (!payload) return null;
    if (isGth && payload.gth && payload.gth.vol_playbook && payload.gth.vol_playbook.rotation) {
      return payload.gth.vol_playbook.rotation;
    }
    return (payload.vol_playbook && payload.vol_playbook.rotation) ? payload.vol_playbook.rotation : null;
  }

  function parseSegmentFromMetric(metricKey) {
    if (!metricKey || typeof metricKey !== 'string') return null;
    if (metricKey.endsWith('_1_9')) return '1_9';
    if (metricKey.endsWith('_9_30')) return '9_30';
    if (metricKey.endsWith('_30_90')) return '30_90';
    return null;
  }

  function getActiveRotSegment(rot) {
    if (state.rotSegment) return state.rotSegment;
    const domSeg = parseSegmentFromMetric(rot && rot.dominant_metric);
    if (domSeg) return domSeg;
    if (rot && rot.has_d1) return '1_9';
    return '9_30';
  }

  function formatEtDateTime(epochSec) {
    const d = new Date(Number(epochSec) * 1000);
    if (Number.isNaN(d.getTime())) return '';
    try {
      const fmt = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/New_York',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
      });
      const parts = {};
      fmt.formatToParts(d).forEach((p) => { parts[p.type] = p.value; });
      const hr = parts.hour === '24' ? '00' : parts.hour;
      return `${parts.year}-${parts.month}-${parts.day} ${hr}:${parts.minute}:${parts.second}`;
    } catch (e) {
      return d.toISOString().slice(0, 19).replace('T', ' ');
    }
  }

  function formatEtHHMM(epochSec) {
    const et = formatEtDateTime(epochSec);
    return et && et.length >= 16 ? et.slice(11, 16) : '--:--';
  }

  function parsePlotlyDateX(val) {
    if (typeof val === 'number' && Number.isFinite(val)) return val;
    if (typeof val === 'string' && val.trim()) {
      const norm = val.trim().replace(' ', 'T');
      const ms = Date.parse(norm.endsWith('Z') ? norm : `${norm}Z`);
      return Number.isFinite(ms) ? ms : null;
    }
    return null;
  }

  function getActiveSamplesPool(rot) {
    if (rot && rot.history_api && state.rotHistorySamples.length >= 1) {
      return state.rotHistorySamples;
    }
    if (state.rotHistorySamples.length >= 1) {
      return state.rotHistorySamples;
    }
    return state.clientFallbackSamples;
  }

  function findRotationSampleByTs(targetTs, rot = null) {
    if (!isFiniteNum(targetTs)) return null;
    const pool = getActiveSamplesPool(rot);
    if (!pool || pool.length === 0) return null;
    let best = null;
    let bestDist = Infinity;
    for (let i = 0; i < pool.length; i += 1) {
      const s = pool[i];
      if (!s || !isFiniteNum(s.ts)) continue;
      const dist = Math.abs(Number(s.ts) - Number(targetTs));
      if (dist < bestDist) {
        bestDist = dist;
        best = s;
      }
    }
    return best;
  }

  function setCustomReference(tsVal) {
    if (!isFiniteNum(tsVal)) return;
    const now = Date.now();
    if (now - state.lastRotClickTs < 180) return;
    state.lastRotClickTs = now;
    state.customRefTs = Number(tsVal);
    state.ghostMode = 'custom';
    renderAll(true);
  }

  function clearCustomReference(nextMode = '2h') {
    state.customRefTs = null;
    state.ghostMode = nextMode || '2h';
    renderAll(true);
  }

  function resolveGhostOverlay(surface, rot, mode) {
    if (!mode || mode === 'off' || !rot || !rot.available || !surface || surface.rows.length < 2) {
      return null;
    }
    const useVar = Boolean(state.matrixUseVarTime);
    const liveVf = rot.var_factors || {};

    if (mode === 'custom') {
      const sample = findRotationSampleByTs(state.customRefTs, rot);
      if (!sample) return null;
      const hhmm = formatEtHHMM(sample.ts);

      const exactByKey = {};
      surface.rows.forEach((r) => {
        const pRaw = Number(sample[`${r.key}_put`]);
        const aRaw = Number(sample[`${r.key}_atm`]);
        const cRaw = Number(sample[`${r.key}_call`]);
        if (!isFinitePos(pRaw) || !isFinitePos(aRaw) || !isFinitePos(cRaw)) return;
        const fac = useVar
          ? (isFinitePos(sample[`vf_${r.key}`]) ? Number(sample[`vf_${r.key}`]) : (isFinitePos(liveVf[r.key]) ? Number(liveVf[r.key]) : 1.0))
          : 1.0;
        const p = pRaw * fac;
        const a = aRaw * fac;
        const c = cRaw * fac;
        const rawRr = p - c;
        const normRr = a > 0 ? rawRr / a : null;
        const butterfly = 0.5 * (p + c) - a;
        const normBf = a > 0 ? butterfly / a : null;
        exactByKey[r.key] = { key: r.key, putIv: p, atmIv: a, callIv: c, rawRr, normRr, butterfly, normBf };
      });
      if (Object.keys(exactByKey).length >= 2) {
        return { mode, exactIv: true, label: `${hhmm} ET`, ageMin: null, byKey: exactByKey };
      }

      const r30c = surface.rows.find((r) => r.key === 'd30');
      if (!r30c) return null;
      const sVal = (k) => (
        (useVar && isFiniteNum(sample[`v_${k}`]))
          ? Number(sample[`v_${k}`])
          : (isFiniteNum(sample[k]) ? Number(sample[k]) : null)
      );
      const legFromSlopes = (cur30, s19, s930, s3090) => {
        const d9 = isFiniteNum(s930) ? (cur30 + s930) : null;
        const d1 = (d9 !== null && isFiniteNum(s19)) ? (d9 + s19) : null;
        const d90 = isFiniteNum(s3090) ? (cur30 - s3090) : null;
        return { d1, d9, d30: cur30, d90 };
      };
      const pMap = legFromSlopes(r30c.putIv, sVal('put_1_9'), sVal('put_9_30'), sVal('put_30_90'));
      const aMap = legFromSlopes(r30c.atmIv, sVal('atm_1_9'), sVal('atm_9_30'), sVal('atm_30_90'));
      const cMap = legFromSlopes(r30c.callIv, sVal('call_1_9'), sVal('call_9_30'), sVal('call_30_90'));
      const anchByKey = {};
      surface.rows.forEach((r) => {
        const p = pMap[r.key];
        const a = aMap[r.key];
        const c = cMap[r.key];
        if (!isFinitePos(p) || !isFinitePos(a) || !isFinitePos(c)) return;
        const rawRr = p - c;
        const normRr = a > 0 ? rawRr / a : null;
        const butterfly = 0.5 * (p + c) - a;
        const normBf = a > 0 ? butterfly / a : null;
        anchByKey[r.key] = { key: r.key, putIv: p, atmIv: a, callIv: c, rawRr, normRr, butterfly, normBf };
      });
      if (Object.keys(anchByKey).length < 2) return null;
      return { mode, exactIv: false, label: `${hhmm} Tilt (30D-anch)`, ageMin: null, byKey: anchByKey };
    }

    const snaps = rot.snapshots || null;
    const snap = snaps ? snaps[mode] : null;
    const snapTenors = snap ? ((useVar && snap.tenors_var && Object.keys(snap.tenors_var).length >= 2) ? snap.tenors_var : snap.tenors) : null;
    const needFallbackScale = Boolean(useVar && snap && !(snap.tenors_var && Object.keys(snap.tenors_var).length >= 2));
    if (snap && snap.exact_iv && snapTenors) {
      const byKey = {};
      surface.rows.forEach((r) => {
        const t = snapTenors[r.key];
        if (!t || !isFinitePos(t.put_iv) || !isFinitePos(t.atm_iv) || !isFinitePos(t.call_iv)) return;
        const fac = needFallbackScale && isFinitePos(liveVf[r.key]) ? Number(liveVf[r.key]) : 1.0;
        const putIv = Number(t.put_iv) * fac;
        const atmIv = Number(t.atm_iv) * fac;
        const callIv = Number(t.call_iv) * fac;
        const rawRr = (!needFallbackScale && isFiniteNum(t.raw_rr)) ? Number(t.raw_rr) : (putIv - callIv);
        const normRr = atmIv > 0 ? rawRr / atmIv : null;
        const butterfly = (!needFallbackScale && isFiniteNum(t.butterfly)) ? Number(t.butterfly) : (0.5 * (putIv + callIv) - atmIv);
        const normBf = atmIv > 0 ? butterfly / atmIv : null;
        byKey[r.key] = { key: r.key, putIv, atmIv, callIv, rawRr, normRr, butterfly, normBf };
      });
      if (Object.keys(byKey).length >= 2) {
        const ageMin = isFiniteNum(snap.age_min) ? Number(snap.age_min) : null;
        let label = mode === 'open' ? 'Open' : `${mode} Ago`;
        if (mode !== 'open' && ageMin !== null) {
          const minThresh = mode === '2h' ? 105 : 45;
          if (ageMin < minThresh) {
            label = `~${Math.max(1, Math.round(ageMin))}m Ago`;
          }
        }
        return { mode, exactIv: true, label, ageMin, byKey };
      }
    }

    // 30D-Anchored Slope Reconstruction fallback for legacy slope-only samples / pre-restart server
    const r30 = surface.rows.find((r) => r.key === 'd30');
    if (!r30) return null;

    const metrics = rot.metrics || {};
    const snapSlopes = snap ? ((useVar && snap.slopes_var) ? snap.slopes_var : snap.slopes) : null;
    const slopeFor = (key) => {
      if (snapSlopes && isFiniteNum(snapSlopes[key])) {
        return Number(snapSlopes[key]);
      }
      const m = metrics[key];
      if (!m) return null;
      if (mode === 'open') {
        if (useVar && isFiniteNum(m.open_var)) return Number(m.open_var);
        return isFiniteNum(m.open) ? Number(m.open) : null;
      }
      if (mode === '2h') {
        if (useVar && isFiniteNum(m.current_var) && isFiniteNum(m.delta_2h_var)) {
          return Number(m.current_var) - Number(m.delta_2h_var);
        }
        return (isFiniteNum(m.current) && isFiniteNum(m.delta_2h)) ? (Number(m.current) - Number(m.delta_2h)) : null;
      }
      return null;
    };

    if (mode === '1h' && (!snap || !snap.slopes)) {
      return { mode, exactIv: false, label: '1h', unavailableReason: 'Restart server for 1h snapshot', byKey: null };
    }

    const legIvAt = (legField, cur30, s19, s930, s3090) => {
      const d30 = cur30;
      const d9 = isFiniteNum(s930) ? (d30 + s930) : null;
      const d1 = (d9 !== null && isFiniteNum(s19)) ? (d9 + s19) : null;
      const d90 = isFiniteNum(s3090) ? (d30 - s3090) : null;
      return { d1, d9, d30, d90 };
    };

    const putMap = legIvAt('putIv', r30.putIv, slopeFor('put_1_9'), slopeFor('put_9_30'), slopeFor('put_30_90'));
    const atmMap = legIvAt('atmIv', r30.atmIv, slopeFor('atm_1_9'), slopeFor('atm_9_30'), slopeFor('atm_30_90'));
    const callMap = legIvAt('callIv', r30.callIv, slopeFor('call_1_9'), slopeFor('call_9_30'), slopeFor('call_30_90'));

    const byKey = {};
    surface.rows.forEach((r) => {
      const p = putMap[r.key];
      const a = atmMap[r.key];
      const c = callMap[r.key];
      if (!isFinitePos(p) || !isFinitePos(a) || !isFinitePos(c)) return;
      const rawRr = p - c;
      const normRr = a > 0 ? rawRr / a : null;
      const butterfly = 0.5 * (p + c) - a;
      const normBf = a > 0 ? butterfly / a : null;
      byKey[r.key] = { key: r.key, putIv: p, atmIv: a, callIv: c, rawRr, normRr, butterfly, normBf };
    });

    if (Object.keys(byKey).length < 2) return null;
    const label = mode === 'open' ? 'Open Tilt (30D-anch)' : `${mode} Tilt (30D-anch)`;
    return { mode, exactIv: false, label, ageMin: snap && isFiniteNum(snap.age_min) ? Number(snap.age_min) : null, byKey };
  }

  function computeSurfaceSig(surface, rot) {
    const rowSig = surface.rows
      .map((r) => `${r.key}:${r.pickTag || ''}:${r.dte}:${r.putIv.toFixed(2)}:${r.atmIv.toFixed(2)}:${r.callIv.toFixed(2)}:${r.rawRr.toFixed(2)}:${r.butterfly.toFixed(2)}:${r.put10Iv || 0}:${r.call10Iv || 0}`)
      .join('|');
    const seg = getActiveRotSegment(rot);
    const rotSig = rot
      ? `${rot.available ? 1 : 0}:${rot.sample_count || 0}:${rot.max_abs_delta || 0}:${rot.max_scaled_delta || 0}:${rot.norm_method || ''}:${rot.history_days || 0}:${rot.dominant_metric || ''}:${rot.history_api ? 1 : 0}`
      : '0';
    return `${state.xScaleMode}|${state.rrMetric}|${state.show10dWings ? 1 : 0}|${state.ghostMode}|${state.customRefTs || 0}|${state.showRotationPanel ? 1 : 0}|${seg}|${state.matrixScaleMode}|${state.matrixUseVarTime ? 1 : 0}|${state.matrixTradeMode}|${surface.isGth ? 1 : 0}|${surface.pickedTags.join(',')}|${rowSig}|${rotSig}|h${state.rotHistorySamples.length}|c${state.clientFallbackSamples.length}`;
  }

  function syncToggleButtons(surface, rot) {
    const isCat = state.xScaleMode === 'cat';
    if (els['btn-ribbon-scale-cat']) {
      els['btn-ribbon-scale-cat'].className = `px-2 py-0.5 rounded text-[10px] font-semibold transition cursor-pointer whitespace-nowrap ${
        isCat ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/40' : 'text-slate-400 hover:text-white border border-transparent'
      }`;
    }
    if (els['btn-ribbon-scale-sqrt']) {
      els['btn-ribbon-scale-sqrt'].className = `px-2 py-0.5 rounded text-[10px] font-semibold transition cursor-pointer whitespace-nowrap ${
        !isCat ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/40' : 'text-slate-400 hover:text-white border border-transparent'
      }`;
      els['btn-ribbon-scale-sqrt'].textContent = state.matrixUseVarTime ? '√Tvar' : '√DTE';
    }

    const isVarClock = Boolean(state.matrixUseVarTime);
    if (els['btn-ribbon-clock-var']) {
      els['btn-ribbon-clock-var'].className = `px-2 py-0.5 rounded text-[10px] font-semibold transition cursor-pointer whitespace-nowrap ${
        isVarClock ? 'bg-teal-500/20 text-teal-300 border border-teal-500/45' : 'text-slate-400 hover:text-white border border-transparent'
      }`;
    }
    if (els['btn-ribbon-clock-cal']) {
      els['btn-ribbon-clock-cal'].className = `px-2 py-0.5 rounded text-[10px] font-semibold transition cursor-pointer whitespace-nowrap ${
        !isVarClock ? 'bg-amber-500/20 text-amber-300 border border-amber-500/50' : 'text-slate-400 hover:text-white border border-transparent'
      }`;
    }
    if (els['eq-ribbon-iv-clock-badge']) {
      els['eq-ribbon-iv-clock-badge'].textContent = isVarClock ? 'VAR-T' : 'CAL BS';
      els['eq-ribbon-iv-clock-badge'].className = isVarClock
        ? 'font-mono text-[9px] font-bold tracking-wider px-1.5 py-0.25 rounded bg-teal-950/80 text-teal-300 border border-teal-700/60'
        : 'font-mono text-[9px] font-bold tracking-wider px-1.5 py-0.25 rounded bg-slate-800/90 text-amber-300 border border-amber-700/50';
    }

    const isRaw = state.rrMetric === 'raw';
    if (els['btn-ribbon-rr-raw']) {
      els['btn-ribbon-rr-raw'].className = `px-2 py-0.5 rounded text-[10px] font-semibold transition cursor-pointer whitespace-nowrap ${
        isRaw ? 'bg-amber-500/20 text-amber-300 border border-amber-500/50' : 'text-slate-400 hover:text-white border border-transparent'
      }`;
    }
    if (els['btn-ribbon-rr-norm']) {
      els['btn-ribbon-rr-norm'].className = `px-2 py-0.5 rounded text-[10px] font-semibold transition cursor-pointer whitespace-nowrap ${
        !isRaw ? 'bg-amber-500/20 text-amber-300 border border-amber-500/50' : 'text-slate-400 hover:text-white border border-transparent'
      }`;
    }

    ['off', '1h', '2h', 'open'].forEach((m) => {
      const btn = els[`btn-ribbon-ghost-${m}`];
      if (!btn) return;
      const active = state.ghostMode === m;
      const activeCls = m === 'off'
        ? 'bg-slate-700/80 text-white border border-slate-600'
        : 'bg-teal-500/20 text-teal-300 border border-teal-500/45';
      btn.className = `px-1.5 py-0.5 rounded text-[10px] font-semibold transition cursor-pointer whitespace-nowrap ${
        active ? activeCls : 'text-slate-400 hover:text-white border border-transparent'
      }`;
    });
    if (els['btn-ribbon-ghost-custom']) {
      const isCustom = state.ghostMode === 'custom' && isFiniteNum(state.customRefTs);
      els['btn-ribbon-ghost-custom'].classList.toggle('hidden', !isCustom);
      if (isCustom) {
        els['btn-ribbon-ghost-custom'].textContent = `@ ${formatEtHHMM(state.customRefTs)} ×`;
      }
    }

    if (els['btn-ribbon-toggle-rot']) {
      els['btn-ribbon-toggle-rot'].className = `px-2 py-0.5 rounded-md text-[10px] font-mono font-semibold transition cursor-pointer whitespace-nowrap border ${
        state.showRotationPanel
          ? 'bg-emerald-950/80 text-emerald-300 border-emerald-700/70 hover:bg-emerald-900/70'
          : 'bg-slate-900 text-slate-400 border-slate-700 hover:text-emerald-300'
      }`;
      els['btn-ribbon-toggle-rot'].innerHTML = state.showRotationPanel ? 'Rotation &#9662;' : 'Rotation &#9656;';
    }
    if (els['eq-ribbon-rot-panel']) {
      els['eq-ribbon-rot-panel'].classList.toggle('hidden', !state.showRotationPanel);
    }

    const activeSeg = getActiveRotSegment(rot);
    const domSeg = parseSegmentFromMetric(rot && rot.dominant_metric);
    ROT_SEGMENTS.forEach((segDef) => {
      const btn = els[`btn-rot-seg-${segDef.key}`];
      if (!btn) return;
      const isAct = activeSeg === segDef.key;
      const isLead = domSeg === segDef.key;
      btn.className = `px-1.5 py-0.5 rounded text-[10px] font-mono font-semibold transition cursor-pointer whitespace-nowrap border ${
        isAct ? 'bg-cyan-500/20 text-cyan-300 border-cyan-500/40' : 'text-slate-400 hover:text-white border-transparent'
      }`;
      btn.innerHTML = isLead ? `${segDef.label} <span class="text-emerald-400">&bull;</span>` : segDef.label;
    });

    const hasAny10d = Boolean(surface && surface.rows.some((r) => r.put10Iv !== null || r.call10Iv !== null));
    if (els['btn-ribbon-toggle-10d']) {
      els['btn-ribbon-toggle-10d'].disabled = !hasAny10d;
      els['btn-ribbon-toggle-10d'].className = `px-2 py-0.5 rounded-md text-[10px] font-mono transition cursor-pointer whitespace-nowrap border ${
        !hasAny10d
          ? 'bg-slate-950/60 text-slate-600 border-slate-800/70 cursor-not-allowed'
          : (state.show10dWings
            ? 'bg-rose-950/80 text-rose-300 border-rose-700/70 font-bold hover:bg-rose-900/70'
            : 'bg-slate-900 text-slate-400 border-slate-700 hover:text-rose-300 font-semibold')
      }`;
      els['btn-ribbon-toggle-10d'].textContent = state.show10dWings ? '+ 10Δ ✓' : '+ 10Δ';
    }

    const isScaled = state.matrixScaleMode === 'scaled';
    const isZActive = Boolean(rot && rot.norm_method === 'zscore');
    const histDays = rot && isFiniteNum(rot.history_days) ? Number(rot.history_days) : 0;
    const minZDays = rot && isFiniteNum(rot.min_zscore_days) ? Number(rot.min_zscore_days) : 10;
    if (els['btn-rot-matrix-scaled']) {
      els['btn-rot-matrix-scaled'].className = `px-1.5 py-0.5 rounded font-semibold transition cursor-pointer whitespace-nowrap border ${
        isScaled ? 'bg-cyan-500/20 text-cyan-300 border-cyan-500/40' : 'text-slate-400 hover:text-white border-transparent'
      }`;
      els['btn-rot-matrix-scaled'].textContent = isZActive ? `Z (${histDays}d)` : 'Scaled';
      els['btn-rot-matrix-scaled'].title = isZActive
        ? `Rolling multi-day Z-score across ${histDays} archived sessions`
        : `Tenor vol-of-vol scaled moves (T_short/30)^0.45 · Archive ${histDays}/${minZDays}d for rolling Z-score`;
    }
    if (els['btn-rot-matrix-raw']) {
      els['btn-rot-matrix-raw'].className = `px-1.5 py-0.5 rounded font-semibold transition cursor-pointer whitespace-nowrap border ${
        !isScaled ? 'bg-cyan-500/20 text-cyan-300 border-cyan-500/40' : 'text-slate-400 hover:text-white border-transparent'
      }`;
    }
    const isCarry = state.matrixTradeMode !== 'fade';
    if (els['btn-rot-trade-carry']) {
      els['btn-rot-trade-carry'].className = `px-1.5 py-0.5 rounded font-semibold transition cursor-pointer whitespace-nowrap border ${
        isCarry ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40' : 'text-slate-400 hover:text-white border-transparent'
      }`;
    }
    if (els['btn-rot-trade-fade']) {
      els['btn-rot-trade-fade'].className = `px-1.5 py-0.5 rounded font-semibold transition cursor-pointer whitespace-nowrap border ${
        !isCarry ? 'bg-amber-500/20 text-amber-300 border-amber-500/40' : 'text-slate-400 hover:text-white border-transparent'
      }`;
    }

    if (els['eq-ribbon-status-pill']) {
      if (surface && surface.rows.length > 0) {
        const baseLabels = (surface.baseRows && surface.baseRows.length ? surface.baseRows : surface.rows).map((r) => r.label).join(' / ');
        const pickedSuffix = surface.pickedCount > 0 ? ` + ${surface.pickedTags.join('/')}` : '';
        const prefix = surface.isHistorical ? 'HISTORICAL' : (surface.isGth ? 'GTH SURFACE' : 'LIVE SURFACE');
        els['eq-ribbon-status-pill'].textContent = `${prefix} (${baseLabels}${pickedSuffix})`;
        els['eq-ribbon-status-pill'].className = `text-[10px] font-mono font-bold tracking-wider px-2 py-0.5 rounded border ${
          surface.isGth
            ? 'bg-indigo-950/90 text-indigo-300 border-indigo-700/70'
            : 'bg-teal-950/90 text-teal-300 border-teal-700/70'
        }`;
      } else {
        els['eq-ribbon-status-pill'].textContent = surface && surface.isHistorical ? 'REPLAY (UNAVAILABLE)' : 'STANDBY';
        els['eq-ribbon-status-pill'].className = 'text-[10px] font-mono font-bold tracking-wider px-2 py-0.5 rounded bg-slate-800 text-slate-400 border border-slate-700';
      }
    }

    if (els['eq-ribbon-rr-title']) {
      els['eq-ribbon-rr-title'].textContent = isRaw
        ? '25Δ Risk Reversal (Skew)'
        : 'Norm 25Δ RR (RR / ATM)';
    }
    if (els['eq-ribbon-bf-title']) {
      els['eq-ribbon-bf-title'].textContent = isRaw
        ? '25Δ Butterfly (Curvature)'
        : 'Norm 25Δ BF (BF / ATM)';
    }
  }

  function renderSpreadsBar(surface) {
    const bar = els['eq-ribbon-spreads-bar'];
    if (!bar) return;

    if (!surface || surface.rows.length < 2) {
      bar.innerHTML = surface && surface.isHistorical
        ? '<span class="text-slate-500">Live 25Δ option Greeks are not archived in historical session replays.</span>'
        : '<span class="text-slate-500">Waiting for live 1D / 9D / 30D / 90D 25Δ option Greeks from IBKR...</span>';
      return;
    }

    const fmtSpreadMetric = (lbl, val, mode = 'std') => {
      let cls;
      if (mode === 'rr') {
        cls = val < 0 ? 'text-amber-300' : 'text-emerald-300';
      } else if (mode === 'bf') {
        cls = val >= 0.05 ? 'text-fuchsia-300' : (val <= -0.05 ? 'text-sky-300' : 'text-slate-200');
      } else {
        cls = val >= 0.75 ? 'text-rose-300' : (val <= -0.75 ? 'text-emerald-300' : 'text-slate-200');
      }
      return `${lbl} <span class="${cls} font-semibold">${fmtSigned(val, 2)}</span>`;
    };

    const segs = surface.spreads.map((sp) => {
      const lblCls = sp.isPickedSpread ? 'text-cyan-300 font-bold' : 'text-slate-300 font-bold';
      const wrapCls = sp.isPickedSpread
        ? 'inline-flex items-center gap-1.5 whitespace-nowrap px-1.5 py-0.5 rounded bg-cyan-950/50 border border-cyan-700/60'
        : 'inline-flex items-center gap-1.5 whitespace-nowrap';
      return `<span class="${wrapCls}">` +
        `<span class="${lblCls}">${sp.label}:</span> ` +
        `${fmtSpreadMetric('Put', sp.put)} ` +
        `<span class="text-slate-600">|</span> ${fmtSpreadMetric('ATM', sp.atm)} ` +
        `<span class="text-slate-600">|</span> ${fmtSpreadMetric('Call', sp.call)} ` +
        `<span class="text-slate-600">|</span> ${fmtSpreadMetric('RR', sp.rr, 'rr')} ` +
        `<span class="text-slate-600">|</span> ${fmtSpreadMetric('BF', sp.bf, 'bf')}` +
        `</span>`;
    });

    const spreadTitle = surface.useVarTime ? 'Calendar Spreads (Var-T):' : 'Calendar Spreads (Cal BS):';
    bar.innerHTML =
      `<span class="text-slate-500 font-bold uppercase tracking-wider mr-1">${spreadTitle}</span>` +
      segs.join('<span class="text-slate-700 mx-1">&bull;</span>');
  }

  function inspectTenorFromRibbon(rowKey) {
    if (!rowKey || !window.OvervixProbDist) return;
    const matchedRow = state.lastRenderedRows.find((r) => r.key === rowKey) || null;
    const isPicked = Boolean(matchedRow && matchedRow.isPicked && matchedRow.slotRef);
    if (isPicked && typeof window.OvervixProbDist.inspectExpirySlot !== 'function') return;
    if (!isPicked && typeof window.OvervixProbDist.inspectTenor !== 'function') return;

    const now = Date.now();
    if (now - state.lastInspectClickTs < 250) return;
    state.lastInspectClickTs = now;

    const runInspect = () => {
      if (isPicked) {
        window.OvervixProbDist.inspectExpirySlot(matchedRow.slotRef);
      } else {
        window.OvervixProbDist.inspectTenor(rowKey);
      }
    };

    const card = els['card-panel-eq-ribbon'];
    if (card && card.classList.contains('chart-card-fullscreen')) {
      const fsBtn = card.querySelector('.btn-chart-fs');
      if (fsBtn) fsBtn.click();
      requestAnimationFrame(() => {
        requestAnimationFrame(runInspect);
      });
      return;
    }

    runInspect();
  }

  function bindPlotClick(el) {
    if (!el || el._eqRibbonClickBound || typeof el.on !== 'function') return;
    el._eqRibbonClickBound = true;
    el.on('plotly_click', (evt) => {
      const pts = evt && Array.isArray(evt.points) ? evt.points : [];
      for (let i = 0; i < pts.length; i += 1) {
        const pt = pts[i];
        const customKey = pt && Array.isArray(pt.customdata) ? pt.customdata[0] : null;
        const rowKey = customKey || (typeof pt?.pointIndex === 'number' && state.lastRenderedRows[pt.pointIndex] ? state.lastRenderedRows[pt.pointIndex].key : null);
        if (rowKey) {
          inspectTenorFromRibbon(rowKey);
          return;
        }
      }
    });
  }

  function bindContainerClick(el) {
    if (!el || el._eqRibbonDomClickBound) return;
    el._eqRibbonDomClickBound = true;
    let downX = 0;
    let downY = 0;
    let pointerActive = false;

    el.addEventListener('mousedown', (e) => {
      if (e.button !== 0) {
        pointerActive = false;
        return;
      }
      pointerActive = true;
      downX = e.clientX;
      downY = e.clientY;
    });

    el.addEventListener('click', (e) => {
      if (pointerActive && Math.hypot(e.clientX - downX, e.clientY - downY) > 6) {
        pointerActive = false;
        return;
      }
      pointerActive = false;

      if (e.target && typeof e.target.closest === 'function' && e.target.closest('.legend, .legendtoggle, .modebar, button')) {
        return;
      }
      if (!state.lastRenderedRows.length || !state.lastRenderedX.length) return;

      const tickEl = e.target && typeof e.target.closest === 'function' ? e.target.closest('.xtick') : null;
      if (tickEl) {
        const txt = String(tickEl.textContent || '').toUpperCase();
        const m = txt.match(/\b(1D|9D|30D|90D)\b/);
        if (m) {
          const matchedRow = state.lastRenderedRows.find((r) => !r.isPicked && r.label.toUpperCase() === m[1]);
          if (matchedRow) {
            inspectTenorFromRibbon(matchedRow.key);
            return;
          }
        }
      }

      const fl = el._fullLayout;
      const xaxis = fl && fl.xaxis;
      const yaxis = fl && fl.yaxis;
      if (!xaxis || !yaxis || typeof xaxis.p2d !== 'function') return;

      const svgEl = el.querySelector('.main-svg') || el;
      const rect = svgEl.getBoundingClientRect();
      const relX = e.clientX - rect.left - xaxis._offset;
      const relY = e.clientY - rect.top - yaxis._offset;
      if (relX < -24 || relX > xaxis._length + 24 || relY < -12 || relY > yaxis._length + 56) {
        return;
      }

      const dataX = xaxis.p2d(relX);
      if (!isFiniteNum(dataX)) return;

      let bestIdx = -1;
      let bestDist = Infinity;
      for (let i = 0; i < state.lastRenderedX.length; i += 1) {
        const d = Math.abs(state.lastRenderedX[i] - dataX);
        if (d < bestDist) {
          bestDist = d;
          bestIdx = i;
        }
      }
      if (bestIdx === -1) return;

      const threshold = state.lastRenderedX.length <= 1
        ? Infinity
        : (state.xScaleMode === 'cat'
          ? 0.45
          : Math.max(1, state.lastRenderedX[state.lastRenderedX.length - 1] - state.lastRenderedX[0]) * 0.28);
      if (bestDist <= threshold) {
        inspectTenorFromRibbon(state.lastRenderedRows[bestIdx].key);
      }
    });
  }

  function renderCharts(surface, rot) {
    const ivEl = els['eq-ribbon-iv-chart'];
    const rrEl = els['eq-ribbon-rr-chart'];
    const bfEl = els['eq-ribbon-bf-chart'];
    if (!ivEl || !rrEl || !bfEl || typeof Plotly === 'undefined') return;

    const rows = surface.rows;
    if (rows.length === 0) {
      state.lastRenderedRows = [];
      state.lastRenderedX = [];
      Plotly.purge(ivEl);
      Plotly.purge(rrEl);
      Plotly.purge(bfEl);
      ivEl._eqRibbonClickBound = false;
      rrEl._eqRibbonClickBound = false;
      bfEl._eqRibbonClickBound = false;
      if (els['eq-ribbon-iv-meta']) els['eq-ribbon-iv-meta'].textContent = 'Awaiting live equal-delta term structure feed';
      if (els['eq-ribbon-rr-meta']) els['eq-ribbon-rr-meta'].textContent = '--';
      if (els['eq-ribbon-bf-meta']) els['eq-ribbon-bf-meta'].textContent = '--';
      return;
    }

    const isCat = state.xScaleMode === 'cat';
    const isRawRr = state.rrMetric === 'raw';
    const useVar = Boolean(surface.useVarTime);
    const ghost = resolveGhostOverlay(surface, rot, state.ghostMode);
    const hasGhost = Boolean(ghost && ghost.byKey);

    const xVals = rows.map((r, i) => (
      isCat ? i : Math.sqrt(Math.max(0.25, useVar && isFinitePos(r.varDays) ? r.varDays : r.dte))
    ));
    state.lastRenderedRows = rows;
    state.lastRenderedX = xVals;
    const xTickText = rows.map((r) => {
      if (r.pickTag) {
        const tagClr = r.pickTag === 'B' ? '#fbbf24' : '#22d3ee';
        return `<b style="color:${tagClr}">${r.label}</b><br><span style="font-size:8.5px;color:${tagClr};font-weight:700">${r.pickSub || r.sub}</span>`;
      }
      return `<b>${r.label}</b><br><span style="font-size:8.5px;color:#64748b">${r.sub}</span>`;
    });

    const pickColorFor = (r) => (r.pickTag === 'B' ? '#fbbf24' : '#22d3ee');
    const mkMarkerStyle = (r, baseClr, baseSize) => (
      r.pickTag
        ? { symbol: 'diamond', size: baseSize + 2, color: baseClr, lineClr: pickColorFor(r), lineW: 2 }
        : { symbol: 'circle', size: baseSize, color: baseClr, lineClr: '#0b0f19', lineW: 1.5 }
    );
    const buildMarkerObj = (baseClr, baseSize) => {
      const styles = rows.map((r) => mkMarkerStyle(r, baseClr, baseSize));
      return {
        symbol: styles.map((s) => s.symbol),
        size: styles.map((s) => s.size),
        color: styles.map((s) => s.color),
        line: {
          color: styles.map((s) => s.lineClr),
          width: styles.map((s) => s.lineW),
        },
      };
    };

    const pickedShapes = [];
    const pickedBadgeAnns = [];
    rows.forEach((r, idx) => {
      if (!r.pickTag) return;
      const clr = r.pickTag === 'B' ? 'rgba(251, 191, 36, 0.55)' : 'rgba(34, 211, 238, 0.55)';
      const txtClr = r.pickTag === 'B' ? '#fbbf24' : '#22d3ee';
      const xPos = xVals[idx];
      pickedShapes.push({
        type: 'line',
        xref: 'x',
        x0: xPos,
        x1: xPos,
        yref: 'paper',
        y0: 0,
        y1: 1,
        line: { color: clr, width: 1.3, dash: 'dot' },
      });
      pickedBadgeAnns.push({
        xref: 'x',
        x: xPos,
        xanchor: 'center',
        yref: 'paper',
        y: 0.99,
        yanchor: 'top',
        text: `<b>${r.pickTag}</b>`,
        showarrow: false,
        bgcolor: 'rgba(11, 15, 25, 0.85)',
        bordercolor: clr,
        borderwidth: 1,
        borderpad: 2,
        font: { family: 'monospace', size: 9, color: txtClr },
      });
    });

    const xPad = isCat ? 0.38 : Math.max(0.70, (xVals[xVals.length - 1] - xVals[0]) * 0.11);
    const xRange = [xVals[0] - xPad, xVals[xVals.length - 1] + xPad];

    const putArr = rows.map((r) => r.putIv);
    const atmArr = rows.map((r) => r.atmIv);
    const callArr = rows.map((r) => r.callIv);
    const rrArr = rows.map((r) => (isRawRr ? r.rawRr : (r.normRr !== null ? r.normRr : 0)));
    const bfArr = rows.map((r) => (isRawRr ? r.butterfly : (r.normBf !== null ? r.normBf : 0)));

    const ghostPutArr = hasGhost ? rows.map((r) => (ghost.byKey[r.key] ? ghost.byKey[r.key].putIv : null)) : [];
    const ghostAtmArr = hasGhost ? rows.map((r) => (ghost.byKey[r.key] ? ghost.byKey[r.key].atmIv : null)) : [];
    const ghostCallArr = hasGhost ? rows.map((r) => (ghost.byKey[r.key] ? ghost.byKey[r.key].callIv : null)) : [];
    const ghostRrArr = hasGhost
      ? rows.map((r) => {
          const g = ghost.byKey[r.key];
          if (!g) return null;
          return isRawRr ? g.rawRr : g.normRr;
        })
      : [];
    const ghostBfArr = hasGhost
      ? rows.map((r) => {
          const g = ghost.byKey[r.key];
          if (!g) return null;
          return isRawRr ? g.butterfly : g.normBf;
        })
      : [];

    // Position ATM labels inside Put..Call gap without colliding with Put (above) or Call (below)
    const atmPositions = rows.map((r, i) => {
      const gapBelow = r.atmIv - r.callIv;
      const gapAbove = r.putIv - r.atmIv;
      if (gapBelow >= 1.3) return 'bottom center';
      if (gapAbove >= 1.3) return 'top center';
      return i === rows.length - 1 ? 'middle left' : 'middle right';
    });

    const customData = rows.map((r) => {
      const g = hasGhost ? ghost.byKey[r.key] : null;
      const dP = g ? fmtSigned(r.putIv - g.putIv, 2, 'pt') : '--';
      const dA = g ? fmtSigned(r.atmIv - g.atmIv, 2, 'pt') : '--';
      const dC = g ? fmtSigned(r.callIv - g.callIv, 2, 'pt') : '--';
      const dRr = g
        ? (isRawRr
          ? fmtSigned(r.rawRr - g.rawRr, 2, ' pt')
          : ((isFiniteNum(r.normRr) && isFiniteNum(g.normRr)) ? fmtSigned(r.normRr - g.normRr, 3, 'x') : '--'))
        : '--';
      const dBf = g
        ? (isRawRr
          ? fmtSigned(r.butterfly - g.butterfly, 2, ' pt')
          : ((isFiniteNum(r.normBf) && isFiniteNum(g.normBf)) ? fmtSigned(r.normBf - g.normBf, 3, 'x') : '--'))
        : '--';
      const brokerLine = (useVar && isFinitePos(r.putIvRaw) && isFinitePos(r.atmIvRaw) && isFinitePos(r.callIvRaw))
        ? `Cal BS (Broker): P ${r.putIvRaw.toFixed(2)}% · A ${r.atmIvRaw.toFixed(2)}% · C ${r.callIvRaw.toFixed(2)}% (×${(r.varFactor || 1.0).toFixed(2)})`
        : '';
      return [
        r.key,
        r.isConstant
          ? (r.pickTag ? `${r.pickTag} · 30D Const` : '30D Const')
          : (r.pickTag ? `${r.pickTag} · ${fmtMaturity(r.expiration, r.dteDisplay)}` : fmtMaturity(r.expiration, r.dteDisplay)),
        `${r.putIv.toFixed(2)}%`,
        `${r.atmIv.toFixed(2)}%`,
        `${r.callIv.toFixed(2)}%`,
        `${fmtSigned(r.rawRr, 2, ' pt')}`,
        isFiniteNum(r.normRr) ? `${r.normRr.toFixed(2)}x` : '--',
        `${fmtSigned(r.butterfly, 2, ' pt')}`,
        (r.putStrike && r.atmStrike && r.callStrike)
          ? `P${fmtStrike(r.putStrike)} / A${fmtStrike(r.atmStrike)} / C${fmtStrike(r.callStrike)}`
          : '--',
        isFiniteNum(r.normBf) ? `${r.normBf.toFixed(3)}x` : '--',
        g ? `Put ${dP} · ATM ${dA} · Call ${dC}` : (r.isPicked ? '-- (Picked expiry)' : `Put ${dP} · ATM ${dA} · Call ${dC}`),
        g ? dRr : (r.isPicked ? '-- (Picked expiry)' : dRr),
        g ? dBf : (r.isPicked ? '-- (Picked expiry)' : dBf),
        brokerLine,
      ];
    });

    const ivHover =
      '<b>%{customdata[1]}</b><br>' +
      '25Δ Put: <b style="color:#fb7185">%{customdata[2]}</b> · ATM: <b style="color:#34d399">%{customdata[3]}</b> · 25Δ Call: <b style="color:#22d3ee">%{customdata[4]}</b><br>' +
      (useVar ? '<span style="color:#94a3b8">%{customdata[13]}</span><br>' : '') +
      '25Δ RR: <b style="color:#fbbf24">%{customdata[5]}</b> (%{customdata[6]}) · BF: <b style="color:#e879f9">%{customdata[7]}</b><br>' +
      (hasGhost ? `vs ${ghost.label}: <b style="color:#5eead4">%{customdata[10]}</b><br>` : '') +
      'Strikes: %{customdata[8]}<extra></extra>';

    // Draw 25Δ Call first, then 25Δ Put with tonexty so shading always stays strictly Put <-> Call
    const ivTraces = [
      {
        x: xVals,
        y: callArr,
        name: '25Δ Call',
        type: 'scatter',
        mode: 'lines+markers+text',
        line: { color: '#22d3ee', width: 2.6, shape: 'spline', smoothing: 0.75 },
        marker: buildMarkerObj('#22d3ee', 8),
        text: callArr.map((v) => `${v.toFixed(1)}%`),
        textposition: 'bottom center',
        textfont: { family: 'monospace', size: 10, color: '#22d3ee' },
        customdata: customData,
        hoverinfo: 'skip',
      },
      {
        x: xVals,
        y: putArr,
        name: '25Δ Put',
        type: 'scatter',
        mode: 'lines+markers+text',
        line: { color: '#fb7185', width: 2.6, shape: 'spline', smoothing: 0.75 },
        fill: 'tonexty',
        fillcolor: 'rgba(251, 113, 133, 0.14)',
        marker: buildMarkerObj('#fb7185', 8),
        text: putArr.map((v) => `${v.toFixed(1)}%`),
        textposition: 'top center',
        textfont: { family: 'monospace', size: 10, color: '#fb7185' },
        customdata: customData,
        hovertemplate: ivHover,
      },
      {
        x: xVals,
        y: atmArr,
        name: 'ATM',
        type: 'scatter',
        mode: 'lines+markers+text',
        line: { color: '#34d399', width: 2.1, dash: 'dash', shape: 'spline', smoothing: 0.75 },
        marker: buildMarkerObj('#34d399', 7),
        text: atmArr.map((v) => `${v.toFixed(1)}%`),
        textposition: atmPositions,
        textfont: { family: 'monospace', size: 10, color: '#6ee7b7' },
        customdata: customData,
        hoverinfo: 'skip',
      },
    ];

    const yValuesForRange = [...putArr, ...callArr, ...atmArr];
    if (hasGhost) {
      ivTraces.push(
        {
          x: xVals,
          y: ghostPutArr,
          name: `Ghost (${ghost.label})`,
          type: 'scatter',
          mode: 'lines+markers',
          connectgaps: true,
          line: { color: 'rgba(251, 113, 133, 0.48)', width: 1.5, dash: 'dot', shape: 'spline', smoothing: 0.75 },
          marker: { color: 'rgba(251, 113, 133, 0.65)', size: 5, symbol: 'circle-open' },
          customdata: customData,
          hoverinfo: 'skip',
        },
        {
          x: xVals,
          y: ghostAtmArr,
          name: 'ATM Ghost',
          showlegend: false,
          type: 'scatter',
          mode: 'lines+markers',
          connectgaps: true,
          line: { color: 'rgba(52, 211, 153, 0.45)', width: 1.4, dash: 'dot', shape: 'spline', smoothing: 0.75 },
          marker: { color: 'rgba(52, 211, 153, 0.65)', size: 5, symbol: 'circle-open' },
          customdata: customData,
          hoverinfo: 'skip',
        },
        {
          x: xVals,
          y: ghostCallArr,
          name: 'Call Ghost',
          showlegend: false,
          type: 'scatter',
          mode: 'lines+markers',
          connectgaps: true,
          line: { color: 'rgba(34, 211, 238, 0.48)', width: 1.5, dash: 'dot', shape: 'spline', smoothing: 0.75 },
          marker: { color: 'rgba(34, 211, 238, 0.65)', size: 5, symbol: 'circle-open' },
          customdata: customData,
          hoverinfo: 'skip',
        }
      );
      [...ghostPutArr, ...ghostAtmArr, ...ghostCallArr].forEach((v) => {
        if (isFinitePos(v)) yValuesForRange.push(v);
      });
    }

    if (state.show10dWings) {
      const p10Arr = rows.map((r) => r.put10Iv);
      const c10Arr = rows.map((r) => r.call10Iv);
      if (p10Arr.some((v) => v !== null)) {
        ivTraces.push({
          x: xVals,
          y: p10Arr,
          name: '10Δ Put',
          type: 'scatter',
          mode: 'lines+markers',
          connectgaps: true,
          line: { color: '#f43f5e', width: 1.5, dash: 'dot', shape: 'spline', smoothing: 0.75 },
          marker: { color: '#f43f5e', size: 6, symbol: 'star', line: { color: '#0b0f19', width: 1 } },
          customdata: customData,
          hovertemplate: '<b>10Δ Put IV:</b> %{y:.2f}%<extra></extra>',
        });
        p10Arr.forEach((v) => { if (v !== null) yValuesForRange.push(v); });
      }
      if (c10Arr.some((v) => v !== null)) {
        ivTraces.push({
          x: xVals,
          y: c10Arr,
          name: '10Δ Call',
          type: 'scatter',
          mode: 'lines+markers',
          connectgaps: true,
          line: { color: '#38bdf8', width: 1.5, dash: 'dot', shape: 'spline', smoothing: 0.75 },
          marker: { color: '#38bdf8', size: 6, symbol: 'star', line: { color: '#0b0f19', width: 1 } },
          customdata: customData,
          hovertemplate: '<b>10Δ Call IV:</b> %{y:.2f}%<extra></extra>',
        });
        c10Arr.forEach((v) => { if (v !== null) yValuesForRange.push(v); });
      }
    }

    const minIv = Math.min(...yValuesForRange);
    const maxIv = Math.max(...yValuesForRange);
    const ivSpan = Math.max(4, maxIv - minIv);
    const ivRange = [Math.max(2, minIv - ivSpan * 0.22), maxIv + ivSpan * 0.28];

    // Regime annotations for front & back term segments
    const ivAnnotations = [];
    const idxD1 = rows.findIndex((r) => r.key === 'd1');
    const idxD9 = rows.findIndex((r) => r.key === 'd9');
    if (idxD1 !== -1 && idxD9 !== -1) {
      const r1 = rows[idxD1];
      const r9 = rows[idxD9];
      const diff19 = r1.atmIv - r9.atmIv;
      const frontTxt = diff19 >= 0.75
        ? 'Backwardation'
        : (diff19 <= -0.75 ? 'Front Contango' : 'Front Flat');
      const midX = 0.5 * (xVals[idxD1] + xVals[idxD9]);
      const midY = Math.min(ivRange[1] - 0.6, Math.max(r1.putIv, r9.putIv) + ivSpan * 0.14);
      ivAnnotations.push({
        x: midX,
        y: midY,
        text: frontTxt,
        showarrow: false,
        align: 'center',
        font: { family: 'Inter, -apple-system, sans-serif', size: 9.5, color: diff19 >= 0.75 ? '#fda4af' : '#cbd5e1' },
      });
    }

    const idxD30 = rows.findIndex((r) => r.key === 'd30');
    const idxD90 = rows.findIndex((r) => r.key === 'd90');
    if (idxD30 !== -1 && idxD90 !== -1) {
      const r30 = rows[idxD30];
      const r90 = rows[idxD90];
      const diff3090 = r30.atmIv - r90.atmIv;
      const backTxt = diff3090 >= 0.75
        ? 'Back Inversion'
        : 'Contango / Flat';
      const midX = 0.5 * (xVals[idxD30] + xVals[idxD90]);
      const ribbonMid = 0.25 * (r30.putIv + r30.atmIv + r90.putIv + r90.atmIv);
      ivAnnotations.push({
        x: midX,
        y: ribbonMid,
        text: backTxt,
        showarrow: false,
        align: 'center',
        font: { family: 'Inter, -apple-system, sans-serif', size: 9.5, color: diff3090 >= 0.75 ? '#fbbf24' : '#94a3b8' },
      });
    }

    const ivLayout = {
      autosize: true,
      height: getChartH(ivEl, 360),
      paper_bgcolor: 'rgba(0,0,0,0)',
      plot_bgcolor: '#0b0f19',
      font: { family: 'Inter, -apple-system, sans-serif', color: '#94a3b8', size: 11 },
      margin: { t: 44, r: 12, b: 44, l: 46 },
      dragmode: false,
      hovermode: 'x unified',
      hoverlabel: {
        bgcolor: '#131a2a',
        bordercolor: '#2d3c54',
        font: { family: 'monospace', size: 11, color: '#f1f5f9' },
      },
      xaxis: {
        type: 'linear',
        range: xRange,
        fixedrange: true,
        tickvals: xVals,
        ticktext: xTickText,
        gridcolor: '#162032',
        zeroline: false,
        linecolor: '#1e293b',
        tickfont: { family: 'monospace', size: 10.5, color: '#cbd5e1' },
      },
      yaxis: {
        title: { text: useVar ? 'Var-T IV (%)' : 'IV (%)', font: { size: 10.5, color: '#94a3b8' } },
        range: ivRange,
        fixedrange: true,
        ticksuffix: '%',
        gridcolor: '#162032',
        zeroline: false,
        linecolor: '#1e293b',
        tickfont: { family: 'monospace', size: 10 },
      },
      legend: {
        orientation: 'h',
        x: 0,
        xanchor: 'left',
        y: 1.03,
        yanchor: 'bottom',
        font: { size: 9.5, color: '#cbd5e1' },
        bgcolor: 'rgba(0,0,0,0)',
      },
      shapes: pickedShapes,
      annotations: [...ivAnnotations, ...pickedBadgeAnns],
    };

    bindContainerClick(ivEl);
    Promise.resolve(Plotly.react(ivEl, ivTraces, ivLayout, { responsive: true, displayModeBar: false, scrollZoom: false, doubleClick: false }))
      .then(() => bindPlotClick(ivEl));

    if (els['eq-ribbon-iv-meta']) {
      const dteSummary = rows.map((r) => `${r.pickTag ? `[${r.pickTag}]${r.label}` : r.label}:${r.isPicked ? r.dteDisplay : r.dte}d`).join(' · ');
      const spotStr = surface.refSpot ? ` · Ref ${surface.refSpot.toFixed(0)}` : '';
      const ghostSuffix = hasGhost
        ? ` · Ghost: ${ghost.label}`
        : (ghost && ghost.unavailableReason ? ` · ${ghost.unavailableReason}` : '');
      const clockTxt = useVar ? 'Var-T' : 'Cal BS';
      const xModeTxt = isCat ? 'Cat' : (useVar ? '√Tvar' : '√DTE');
      const ivMetaTxt = `${dteSummary}${spotStr} · ${clockTxt} · ${xModeTxt}${ghostSuffix}`;
      els['eq-ribbon-iv-meta'].textContent = ivMetaTxt;
      els['eq-ribbon-iv-meta'].title = ivMetaTxt;
    }

    // Middle Chart (1/3): 25Δ Risk Reversal Curve
    const rrLabels = rrArr.map((v) => (isRawRr ? fmtSigned(v, 2) : `${v.toFixed(2)}x`));
    const rrValsForRange = [...rrArr, ...(hasGhost ? ghostRrArr.filter(isFiniteNum) : [])];
    const minRr = Math.min(...rrValsForRange);
    const maxRr = Math.max(...rrValsForRange);
    const rrSpan = Math.max(isRawRr ? 2.0 : 0.14, maxRr - minRr);
    const rrPadBot = rrSpan * 0.25;
    const rrPadTop = rrSpan * 0.48;
    const rrRange = [minRr >= 0 ? Math.max(0, minRr - rrPadBot) : (minRr - rrPadBot), maxRr + rrPadTop];

    const rrAnnotations = [];
    if (rows.length >= 2) {
      const firstVal = rrArr[0];
      const lastVal = rrArr[rows.length - 1];
      const fStr = isRawRr ? fmtSigned(firstVal, 2, 'pt') : `${firstVal.toFixed(2)}x`;
      const lStr = isRawRr ? fmtSigned(lastVal, 2, 'pt') : `${lastVal.toFixed(2)}x`;
      const thr = isRawRr ? 0.35 : 0.03;
      const slopeTxt = (lastVal - firstVal) > thr
        ? `Skew steepens (${rows[0].label} ${fStr} → ${rows[rows.length - 1].label} ${lStr})`
        : ((firstVal - lastVal) > thr
          ? `Front-end skew spike (${rows[0].label} ${fStr} > ${rows[rows.length - 1].label} ${lStr})`
          : `Flat 25Δ skew (${rows[0].label} ${fStr} ≈ ${rows[rows.length - 1].label} ${lStr})`);
      rrAnnotations.push({
        x: 0.5 * (xVals[0] + xVals[rows.length - 1]),
        y: rrRange[0] + (rrRange[1] - rrRange[0]) * 0.90,
        text: slopeTxt,
        showarrow: false,
        align: 'center',
        font: { family: 'Inter, -apple-system, sans-serif', size: 9.5, color: '#cbd5e1' },
      });
    }

    const rrHover =
      '<b>%{customdata[1]}</b><br>' +
      '25Δ RR: <b style="color:#fbbf24">%{customdata[5]}</b> · Norm: <b>%{customdata[6]}</b><br>' +
      (hasGhost ? `vs ${ghost.label}: <b style="color:#5eead4">%{customdata[11]}</b><br>` : '') +
      'Put %{customdata[2]} / Call %{customdata[4]}<extra></extra>';

    const rrTraces = [
      {
        x: xVals,
        y: xVals.map(() => rrRange[0]),
        type: 'scatter',
        mode: 'lines',
        line: { width: 0, color: 'rgba(0,0,0,0)' },
        hoverinfo: 'skip',
        showlegend: false,
      },
      {
        x: xVals,
        y: rrArr,
        name: isRawRr ? '25Δ RR' : 'Norm 25Δ RR',
        type: 'scatter',
        mode: 'lines+markers+text',
        line: { color: '#fbbf24', width: 2.6, shape: 'spline', smoothing: 0.75 },
        fill: 'tonexty',
        fillcolor: 'rgba(251, 191, 36, 0.14)',
        marker: buildMarkerObj('#fbbf24', 8),
        text: rrLabels,
        textposition: 'top center',
        textfont: { family: 'monospace', size: 10, color: '#fde68a' },
        customdata: customData,
        hovertemplate: rrHover,
      },
    ];
    if (hasGhost) {
      rrTraces.push({
        x: xVals,
        y: ghostRrArr,
        name: `RR (${ghost.label})`,
        type: 'scatter',
        mode: 'lines+markers',
        connectgaps: true,
        line: { color: 'rgba(251, 191, 36, 0.52)', width: 1.7, dash: 'dot', shape: 'spline', smoothing: 0.75 },
        marker: { color: 'rgba(251, 191, 36, 0.70)', size: 5, symbol: 'circle-open' },
        customdata: customData,
        hoverinfo: 'skip',
      });
    }

    const rrLayout = {
      autosize: true,
      height: getChartH(rrEl, 360),
      paper_bgcolor: 'rgba(0,0,0,0)',
      plot_bgcolor: '#0b0f19',
      font: { family: 'Inter, -apple-system, sans-serif', color: '#94a3b8', size: 11 },
      margin: { t: 44, r: 12, b: 44, l: 48 },
      dragmode: false,
      hovermode: 'x unified',
      hoverlabel: {
        bgcolor: '#131a2a',
        bordercolor: '#2d3c54',
        font: { family: 'monospace', size: 11, color: '#f1f5f9' },
      },
      xaxis: {
        type: 'linear',
        range: xRange,
        fixedrange: true,
        tickvals: xVals,
        ticktext: xTickText,
        gridcolor: '#162032',
        zeroline: false,
        linecolor: '#1e293b',
        tickfont: { family: 'monospace', size: 10.5, color: '#cbd5e1' },
      },
      yaxis: {
        title: { text: isRawRr ? '25Δ RR (Skew pt)' : 'Norm RR (x)', font: { size: 10.5, color: '#94a3b8' } },
        range: rrRange,
        fixedrange: true,
        ticksuffix: isRawRr ? '' : 'x',
        gridcolor: '#162032',
        zeroline: false,
        linecolor: '#1e293b',
        tickfont: { family: 'monospace', size: 10 },
      },
      showlegend: false,
      shapes: pickedShapes,
      annotations: [...rrAnnotations, ...pickedBadgeAnns],
    };

    bindContainerClick(rrEl);
    Promise.resolve(Plotly.react(rrEl, rrTraces, rrLayout, { responsive: true, displayModeBar: false, scrollZoom: false, doubleClick: false }))
      .then(() => bindPlotClick(rrEl));

    if (els['eq-ribbon-rr-meta']) {
      const rFirst = rows[0];
      const rLast = rows[rows.length - 1];
      const fVal = isRawRr ? fmtSigned(rFirst.rawRr, 2, ' pt') : `${(rFirst.normRr || 0).toFixed(2)}x`;
      const lVal = isRawRr ? fmtSigned(rLast.rawRr, 2, ' pt') : `${(rLast.normRr || 0).toFixed(2)}x`;
      els['eq-ribbon-rr-meta'].textContent = `${rFirst.label} ${fVal} → ${rLast.label} ${lVal}`;
    }

    // Right Chart (1/3): 25Δ Butterfly Curvature Curve
    const bfLabels = bfArr.map((v) => (isRawRr ? fmtSigned(v, 2) : `${v.toFixed(3)}x`));
    const bfValsForRange = [...bfArr, ...(hasGhost ? ghostBfArr.filter(isFiniteNum) : [])];
    const minBf = Math.min(...bfValsForRange);
    const maxBf = Math.max(...bfValsForRange);
    const bfSpan = Math.max(isRawRr ? 0.45 : 0.025, maxBf - minBf);
    const bfPadBot = bfSpan * 0.28;
    const bfPadTop = bfSpan * 0.48;
    const bfRange = [minBf >= 0 ? Math.max(0, minBf - bfPadBot) : (minBf - bfPadBot), maxBf + bfPadTop];

    const bfAnnotations = [];
    if (rows.length >= 2) {
      const firstBf = bfArr[0];
      const lastBf = bfArr[rows.length - 1];
      const fStr = isRawRr ? fmtSigned(firstBf, 2, 'pt') : `${firstBf.toFixed(3)}x`;
      const lStr = isRawRr ? fmtSigned(lastBf, 2, 'pt') : `${lastBf.toFixed(3)}x`;
      const thr = isRawRr ? 0.12 : 0.008;
      const bfSlopeTxt = (lastBf - firstBf) > thr
        ? `Convexity expands (${rows[0].label} ${fStr} → ${rows[rows.length - 1].label} ${lStr})`
        : ((firstBf - lastBf) > thr
          ? `Front wing spike (${rows[0].label} ${fStr} > ${rows[rows.length - 1].label} ${lStr})`
          : `Flat wing convexity (${rows[0].label} ${fStr} ≈ ${rows[rows.length - 1].label} ${lStr})`);
      bfAnnotations.push({
        x: 0.5 * (xVals[0] + xVals[rows.length - 1]),
        y: bfRange[0] + (bfRange[1] - bfRange[0]) * 0.90,
        text: bfSlopeTxt,
        showarrow: false,
        align: 'center',
        font: { family: 'Inter, -apple-system, sans-serif', size: 9.5, color: '#cbd5e1' },
      });
    }

    const bfHover =
      '<b>%{customdata[1]}</b><br>' +
      '25Δ BF: <b style="color:#e879f9">%{customdata[7]}</b> · Norm: <b>%{customdata[9]}</b><br>' +
      (hasGhost ? `vs ${ghost.label}: <b style="color:#5eead4">%{customdata[12]}</b><br>` : '') +
      'Put %{customdata[2]} · ATM %{customdata[3]} · Call %{customdata[4]}<br>' +
      'Strikes: %{customdata[8]}<extra></extra>';

    const bfTraces = [
      {
        x: xVals,
        y: xVals.map(() => bfRange[0]),
        type: 'scatter',
        mode: 'lines',
        line: { width: 0, color: 'rgba(0,0,0,0)' },
        hoverinfo: 'skip',
        showlegend: false,
      },
      {
        x: xVals,
        y: bfArr,
        name: isRawRr ? '25Δ BF' : 'Norm 25Δ BF',
        type: 'scatter',
        mode: 'lines+markers+text',
        line: { color: '#d946ef', width: 2.6, shape: 'spline', smoothing: 0.75 },
        fill: 'tonexty',
        fillcolor: 'rgba(217, 70, 239, 0.15)',
        marker: buildMarkerObj('#e879f9', 8),
        text: bfLabels,
        textposition: 'top center',
        textfont: { family: 'monospace', size: 10, color: '#f5d0fe' },
        customdata: customData,
        hovertemplate: bfHover,
      },
    ];
    if (hasGhost) {
      bfTraces.push({
        x: xVals,
        y: ghostBfArr,
        name: `BF (${ghost.label})`,
        type: 'scatter',
        mode: 'lines+markers',
        connectgaps: true,
        line: { color: 'rgba(232, 121, 249, 0.52)', width: 1.7, dash: 'dot', shape: 'spline', smoothing: 0.75 },
        marker: { color: 'rgba(232, 121, 249, 0.70)', size: 5, symbol: 'circle-open' },
        customdata: customData,
        hoverinfo: 'skip',
      });
    }

    const bfLayout = {
      autosize: true,
      height: getChartH(bfEl, 360),
      paper_bgcolor: 'rgba(0,0,0,0)',
      plot_bgcolor: '#0b0f19',
      font: { family: 'Inter, -apple-system, sans-serif', color: '#94a3b8', size: 11 },
      margin: { t: 44, r: 12, b: 44, l: 50 },
      dragmode: false,
      hovermode: 'x unified',
      hoverlabel: {
        bgcolor: '#131a2a',
        bordercolor: '#2d3c54',
        font: { family: 'monospace', size: 11, color: '#f1f5f9' },
      },
      xaxis: {
        type: 'linear',
        range: xRange,
        fixedrange: true,
        tickvals: xVals,
        ticktext: xTickText,
        gridcolor: '#162032',
        zeroline: false,
        linecolor: '#1e293b',
        tickfont: { family: 'monospace', size: 10.5, color: '#cbd5e1' },
      },
      yaxis: {
        title: { text: isRawRr ? '25Δ BF (Curv pt)' : 'Norm BF (x)', font: { size: 10.5, color: '#94a3b8' } },
        range: bfRange,
        fixedrange: true,
        ticksuffix: isRawRr ? '' : 'x',
        gridcolor: '#162032',
        zeroline: false,
        linecolor: '#1e293b',
        tickfont: { family: 'monospace', size: 10 },
      },
      showlegend: false,
      shapes: pickedShapes,
      annotations: [...bfAnnotations, ...pickedBadgeAnns],
    };

    bindContainerClick(bfEl);
    Promise.resolve(Plotly.react(bfEl, bfTraces, bfLayout, { responsive: true, displayModeBar: false, scrollZoom: false, doubleClick: false }))
      .then(() => bindPlotClick(bfEl));

    if (els['eq-ribbon-bf-meta']) {
      const rFirst = rows[0];
      const rLast = rows[rows.length - 1];
      const fVal = isRawRr ? fmtSigned(rFirst.butterfly, 2, ' pt') : `${(rFirst.normBf || 0).toFixed(3)}x`;
      const lVal = isRawRr ? fmtSigned(rLast.butterfly, 2, ' pt') : `${(rLast.normBf || 0).toFixed(3)}x`;
      els['eq-ribbon-bf-meta'].textContent = `${rFirst.label} ${fVal} → ${rLast.label} ${lVal}`;
    }
  }

  function recordClientFallbackSample(rot) {
    if (!rot || !rot.available || rot.history_api || state.isHistorical) return;
    const metrics = rot.metrics || {};
    const sess = String(rot.session_date || '');
    if (state.clientFallbackSessionDate && sess && state.clientFallbackSessionDate !== sess) {
      state.clientFallbackSamples = [];
    }
    if (sess) state.clientFallbackSessionDate = sess;

    const nowSec = Math.floor(Date.now() / 1000);
    if (state.clientFallbackSamples.length === 0) {
      const spanSec = Math.max(7200, Math.min(28800, Number(rot.sample_count || 120) * 60));
      const openSample = { ts: nowSec - spanSec };
      const anchor2hSample = { ts: nowSec - 7200 };
      let hasOpen = false;
      let has2h = false;
      ['put', 'atm', 'call'].forEach((leg) => {
        ROT_SEGMENTS.forEach((seg) => {
          const k = `${leg}_${seg.key}`;
          const m = metrics[k];
          if (!m) return;
          if (isFiniteNum(m.open)) {
            openSample[k] = Number(m.open);
            hasOpen = true;
          }
          if (isFiniteNum(m.current) && isFiniteNum(m.delta_2h)) {
            anchor2hSample[k] = Number(m.current) - Number(m.delta_2h);
            has2h = true;
          }
        });
      });
      if (hasOpen && spanSec > 7260) state.clientFallbackSamples.push(openSample);
      if (has2h) state.clientFallbackSamples.push(anchor2hSample);
    }

    const last = state.clientFallbackSamples[state.clientFallbackSamples.length - 1];
    if (!last || nowSec - Number(last.ts) >= 28) {
      const liveRow = { ts: nowSec };
      let hasAny = false;
      ['put', 'atm', 'call'].forEach((leg) => {
        ROT_SEGMENTS.forEach((seg) => {
          const k = `${leg}_${seg.key}`;
          const m = metrics[k];
          if (m && isFiniteNum(m.current)) {
            liveRow[k] = Number(m.current);
            hasAny = true;
          }
        });
      });
      if (hasAny) {
        state.clientFallbackSamples.push(liveRow);
        if (state.clientFallbackSamples.length > 240) {
          state.clientFallbackSamples.splice(0, state.clientFallbackSamples.length - 240);
        }
      }
    }
  }

  function maybeFetchRotationHistory(rot, force = false) {
    if (!rot || !rot.history_api || state.isHistorical || !state.showRotationPanel) return;
    if (state.rotHistoryInFlight) return;
    const now = Date.now();
    if (!force && (now - state.rotHistoryLastFetchTs) < ROT_HISTORY_FETCH_MS && state.rotHistorySamples.length > 0) {
      return;
    }
    state.rotHistoryInFlight = true;
    state.rotHistoryLastFetchTs = now;
    fetch('/api/eq-delta-rotation-history')
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => {
        if (json && json.status === 'ok' && Array.isArray(json.samples)) {
          state.rotHistorySamples = json.samples;
          state.rotHistorySessionDate = json.session_date || '';
          const curRot = getRotationData(state.lastPayload, state.isGthEnabled);
          renderRotationChart(curRot);
        }
      })
      .catch(() => {})
      .finally(() => {
        state.rotHistoryInFlight = false;
      });
  }

  function bindRotPlotClick(el) {
    if (!el || el._eqRotPlotClickBound || typeof el.on !== 'function') return;
    el._eqRotPlotClickBound = true;
    el.on('plotly_click', (evt) => {
      const pts = evt && Array.isArray(evt.points) ? evt.points : [];
      for (let i = 0; i < pts.length; i += 1) {
        const pt = pts[i];
        const tsCustom = pt && isFiniteNum(pt.customdata) ? Number(pt.customdata) : null;
        if (tsCustom !== null) {
          setCustomReference(tsCustom);
          return;
        }
        const xMs = pt ? parsePlotlyDateX(pt.x) : null;
        if (xMs !== null && state.lastRotRenderedSamples.length) {
          let bestIdx = -1;
          let bestDist = Infinity;
          for (let j = 0; j < state.lastRotRenderedXMs.length; j += 1) {
            const d = Math.abs(state.lastRotRenderedXMs[j] - xMs);
            if (d < bestDist) {
              bestDist = d;
              bestIdx = j;
            }
          }
          if (bestIdx !== -1 && state.lastRotRenderedSamples[bestIdx]) {
            setCustomReference(state.lastRotRenderedSamples[bestIdx].ts);
            return;
          }
        }
      }
    });
  }

  function bindRotContainerClick(el) {
    if (!el || el._eqRotDomClickBound) return;
    el._eqRotDomClickBound = true;
    let downX = 0;
    let downY = 0;
    let pointerActive = false;

    el.addEventListener('mousedown', (e) => {
      if (e.button !== 0) {
        pointerActive = false;
        return;
      }
      pointerActive = true;
      downX = e.clientX;
      downY = e.clientY;
    });

    el.addEventListener('click', (e) => {
      if (pointerActive && Math.hypot(e.clientX - downX, e.clientY - downY) > 6) {
        pointerActive = false;
        return;
      }
      pointerActive = false;

      if (e.target && typeof e.target.closest === 'function' && e.target.closest('.legend, .legendtoggle, .modebar, button')) {
        return;
      }
      if (!state.lastRotRenderedSamples.length || !state.lastRotRenderedXMs.length) return;

      const fl = el._fullLayout;
      const xaxis = fl && fl.xaxis;
      const yaxis = fl && fl.yaxis;
      if (!xaxis || !yaxis || typeof xaxis.p2d !== 'function') return;

      const svgEl = el.querySelector('.main-svg') || el;
      const rect = svgEl.getBoundingClientRect();
      const relX = e.clientX - rect.left - xaxis._offset;
      const relY = e.clientY - rect.top - yaxis._offset;
      if (relX < -10 || relX > xaxis._length + 10 || relY < -10 || relY > yaxis._length + 24) {
        return;
      }

      const rawX = xaxis.p2d(relX);
      const xMs = parsePlotlyDateX(rawX);
      if (xMs === null) return;

      let bestIdx = -1;
      let bestDist = Infinity;
      for (let i = 0; i < state.lastRotRenderedXMs.length; i += 1) {
        const d = Math.abs(state.lastRotRenderedXMs[i] - xMs);
        if (d < bestDist) {
          bestDist = d;
          bestIdx = i;
        }
      }
      if (bestIdx !== -1 && state.lastRotRenderedSamples[bestIdx]) {
        setCustomReference(state.lastRotRenderedSamples[bestIdx].ts);
      }
    });
  }

  function renderRotationChart(rot) {
    const chartEl = els['eq-ribbon-rot-chart'];
    if (!chartEl || typeof Plotly === 'undefined' || !state.showRotationPanel) return;

    const seg = getActiveRotSegment(rot);
    const segLabel = (ROT_SEGMENTS.find((s) => s.key === seg) || {}).label || seg;
    const isArchive = Boolean(rot && rot.history_api && state.rotHistorySamples.length >= 2);
    const samples = isArchive ? state.rotHistorySamples : state.clientFallbackSamples;

    const putKey = `put_${seg}`;
    const atmKey = `atm_${seg}`;
    const callKey = `call_${seg}`;
    const useVar = Boolean(state.matrixUseVarTime);
    const pickVal = (sample, key) => {
      if (!sample) return null;
      if (useVar && isFiniteNum(sample[`v_${key}`])) return Number(sample[`v_${key}`]);
      return isFiniteNum(sample[key]) ? Number(sample[key]) : null;
    };

    const xArr = [];
    const putArr = [];
    const atmArr = [];
    const callArr = [];
    const tsNums = [];
    const xMsArr = [];
    const validSamples = [];

    (samples || []).forEach((s) => {
      if (!s || !isFiniteNum(s.ts)) return;
      const pVal = pickVal(s, putKey);
      const aVal = pickVal(s, atmKey);
      const cVal = pickVal(s, callKey);
      if (pVal === null && aVal === null && cVal === null) return;
      const tsNum = Number(s.ts);
      const etStr = formatEtDateTime(tsNum);
      const msVal = parsePlotlyDateX(etStr);
      tsNums.push(tsNum);
      xArr.push(etStr);
      xMsArr.push(msVal !== null ? msVal : tsNum * 1000);
      validSamples.push(s);
      putArr.push(pVal);
      atmArr.push(aVal);
      callArr.push(cVal);
    });

    if (xArr.length === 0) {
      state.lastRotRenderedSamples = [];
      state.lastRotRenderedXMs = [];
      Plotly.purge(chartEl);
      chartEl._eqRotPlotClickBound = false;
      if (els['eq-ribbon-rot-meta']) {
        els['eq-ribbon-rot-meta'].textContent = state.isHistorical
          ? `${segLabel} · Historical replay (live 25Δ history unavailable)`
          : `${segLabel} · Waiting for intraday rotation samples`;
      }
      return;
    }

    state.lastRotRenderedSamples = validSamples;
    state.lastRotRenderedXMs = xMsArr;

    const validVals = [...putArr, ...atmArr, ...callArr].filter(isFiniteNum);
    const minY = validVals.length ? Math.min(...validVals, 0) : -1;
    const maxY = validVals.length ? Math.max(...validVals, 0) : 1;
    const padY = Math.max(0.45, (maxY - minY) * 0.16);
    const yRange = [minY - padY, maxY + padY];

    // Identify leading/focus leg for shaded intraday H-L range & Open baseline
    const metrics = (rot && rot.metrics) ? rot.metrics : {};
    const domMetric = rot && rot.dominant_metric;
    let focusKey = [putKey, atmKey, callKey].includes(domMetric) ? domMetric : putKey;
    if (![putKey, atmKey, callKey].includes(domMetric)) {
      const rangePick = [
        [putKey, metrics[putKey] && isFiniteNum(metrics[putKey].intraday_range) ? Number(metrics[putKey].intraday_range) : -1],
        [atmKey, metrics[atmKey] && isFiniteNum(metrics[atmKey].intraday_range) ? Number(metrics[atmKey].intraday_range) : -1],
        [callKey, metrics[callKey] && isFiniteNum(metrics[callKey].intraday_range) ? Number(metrics[callKey].intraday_range) : -1],
      ].sort((a, b) => b[1] - a[1]);
      if (rangePick[0][1] >= 0) focusKey = rangePick[0][0];
    }

    const focusSeries = focusKey === putKey
      ? putArr.filter(isFiniteNum)
      : (focusKey === atmKey ? atmArr.filter(isFiniteNum) : callArr.filter(isFiniteNum));
    const focusOpen = (metrics[focusKey] && useVar && isFiniteNum(metrics[focusKey].open_var))
      ? Number(metrics[focusKey].open_var)
      : ((metrics[focusKey] && isFiniteNum(metrics[focusKey].open))
        ? Number(metrics[focusKey].open)
        : (focusSeries.length ? focusSeries[0] : null));

    const shapes = [
      {
        type: 'line',
        xref: 'paper',
        x0: 0,
        x1: 1,
        yref: 'y',
        y0: 0,
        y1: 0,
        line: { color: 'rgba(148, 163, 184, 0.35)', width: 1, dash: 'dot' },
      },
    ];
    const annotations = [];

    if (focusSeries.length >= 2) {
      const bandMin = Math.min(...focusSeries);
      const bandMax = Math.max(...focusSeries);
      if (bandMax - bandMin > 0.05) {
        shapes.push({
          type: 'rect',
          xref: 'paper',
          x0: 0,
          x1: 1,
          yref: 'y',
          y0: bandMin,
          y1: bandMax,
          fillcolor: 'rgba(56, 189, 248, 0.05)',
          line: { width: 0 },
          layer: 'below',
        });
      }
    }

    if (isFiniteNum(focusOpen)) {
      shapes.push({
        type: 'line',
        xref: 'paper',
        x0: 0,
        x1: 1,
        yref: 'y',
        y0: focusOpen,
        y1: focusOpen,
        line: { color: 'rgba(148, 163, 184, 0.45)', width: 1, dash: 'dashdot' },
      });
      annotations.push({
        xref: 'paper',
        x: 0.01,
        xanchor: 'left',
        yref: 'y',
        y: focusOpen,
        yanchor: 'bottom',
        text: `Open ${fmtSigned(focusOpen, 2)}`,
        showarrow: false,
        font: { family: 'monospace', size: 9, color: '#94a3b8' },
      });
    }

    const firstTs = tsNums[0];
    const lastTs = tsNums[tsNums.length - 1];
    const customSample = (state.ghostMode === 'custom' && isFiniteNum(state.customRefTs))
      ? findRotationSampleByTs(state.customRefTs, rot)
      : null;

    if (customSample) {
      const xRef = formatEtDateTime(customSample.ts);
      const refHhmm = formatEtHHMM(customSample.ts);
      shapes.push({
        type: 'line',
        xref: 'x',
        x0: xRef,
        x1: xRef,
        yref: 'paper',
        y0: 0,
        y1: 1,
        line: { color: 'rgba(251, 191, 36, 0.85)', width: 1.8, dash: 'dash' },
      });
      annotations.push({
        xref: 'x',
        x: xRef,
        xanchor: 'left',
        yref: 'paper',
        y: 0.98,
        yanchor: 'top',
        text: ` Ref ${refHhmm}`,
        showarrow: false,
        font: { family: 'monospace', size: 9.5, color: '#fcd34d' },
      });
    } else if (state.ghostMode === '1h' && lastTs - firstTs >= 900) {
      const target1h = Math.max(firstTs, lastTs - 3600);
      const x1h = formatEtDateTime(target1h);
      shapes.push({
        type: 'line',
        xref: 'x',
        x0: x1h,
        x1: x1h,
        yref: 'paper',
        y0: 0,
        y1: 1,
        line: { color: 'rgba(45, 212, 191, 0.55)', width: 1.3, dash: 'dash' },
      });
      annotations.push({
        xref: 'x',
        x: x1h,
        xanchor: 'left',
        yref: 'paper',
        y: 0.98,
        yanchor: 'top',
        text: target1h > firstTs + 120 ? ' -1h' : ' Start',
        showarrow: false,
        font: { family: 'monospace', size: 9.5, color: '#5eead4' },
      });
    } else if (state.ghostMode === 'open' && lastTs - firstTs >= 60) {
      const xOpen = formatEtDateTime(firstTs);
      shapes.push({
        type: 'line',
        xref: 'x',
        x0: xOpen,
        x1: xOpen,
        yref: 'paper',
        y0: 0,
        y1: 1,
        line: { color: 'rgba(45, 212, 191, 0.55)', width: 1.3, dash: 'dash' },
      });
      annotations.push({
        xref: 'x',
        x: xOpen,
        xanchor: 'left',
        yref: 'paper',
        y: 0.98,
        yanchor: 'top',
        text: ' Open',
        showarrow: false,
        font: { family: 'monospace', size: 9.5, color: '#5eead4' },
      });
    } else if (lastTs - firstTs >= 900) {
      const target2h = Math.max(firstTs, lastTs - 7200);
      const x2h = formatEtDateTime(target2h);
      shapes.push({
        type: 'line',
        xref: 'x',
        x0: x2h,
        x1: x2h,
        yref: 'paper',
        y0: 0,
        y1: 1,
        line: { color: 'rgba(45, 212, 191, 0.55)', width: 1.3, dash: 'dash' },
      });
      annotations.push({
        xref: 'x',
        x: x2h,
        xanchor: 'left',
        yref: 'paper',
        y: 0.98,
        yanchor: 'top',
        text: target2h > firstTs + 120 ? ' -2h' : ' Start',
        showarrow: false,
        font: { family: 'monospace', size: 9.5, color: '#5eead4' },
      });
    }

    const traces = [
      {
        x: xArr,
        y: putArr,
        name: `25Δ Put (${segLabel})`,
        type: 'scatter',
        mode: xArr.length <= 4 ? 'lines+markers' : 'lines',
        connectgaps: true,
        line: { color: '#fb7185', width: 2.2 },
        marker: { color: '#fb7185', size: 6 },
        customdata: tsNums,
        hovertemplate: '25Δ Put: <b>%{y:+.2f} pt</b><extra></extra>',
      },
      {
        x: xArr,
        y: atmArr,
        name: `ATM (${segLabel})`,
        type: 'scatter',
        mode: xArr.length <= 4 ? 'lines+markers' : 'lines',
        connectgaps: true,
        line: { color: '#34d399', width: 1.5 },
        marker: { color: '#34d399', size: 5 },
        customdata: tsNums,
        hovertemplate: 'ATM: <b>%{y:+.2f} pt</b><extra></extra>',
      },
      {
        x: xArr,
        y: callArr,
        name: `25Δ Call (${segLabel})`,
        type: 'scatter',
        mode: xArr.length <= 4 ? 'lines+markers' : 'lines',
        connectgaps: true,
        line: { color: '#22d3ee', width: 2.2 },
        marker: { color: '#22d3ee', size: 6 },
        customdata: tsNums,
        hovertemplate: '25Δ Call: <b>%{y:+.2f} pt</b><extra></extra>',
      },
    ];

    if (customSample) {
      const refXStr = formatEtDateTime(customSample.ts);
      const markX = [];
      const markY = [];
      const markColor = [];
      [
        [putKey, '#fb7185'],
        [atmKey, '#34d399'],
        [callKey, '#22d3ee'],
      ].forEach(([mk, clr]) => {
        const refVal = pickVal(customSample, mk);
        if (refVal !== null) {
          markX.push(refXStr);
          markY.push(refVal);
          markColor.push(clr);
        }
      });
      if (markX.length > 0) {
        traces.push({
          x: markX,
          y: markY,
          name: 'Pinned Ref',
          showlegend: false,
          type: 'scatter',
          mode: 'markers',
          marker: {
            size: 9,
            color: markColor,
            line: { color: '#fbbf24', width: 2 },
          },
          hoverinfo: 'skip',
        });
      }
    }

    const layout = {
      autosize: true,
      height: getChartH(chartEl, 250),
      paper_bgcolor: 'rgba(0,0,0,0)',
      plot_bgcolor: '#0b0f19',
      font: { family: 'Inter, -apple-system, sans-serif', color: '#94a3b8', size: 10.5 },
      margin: { t: 34, r: 14, b: 36, l: 46 },
      dragmode: false,
      hovermode: 'x unified',
      hoverlabel: {
        bgcolor: '#131a2a',
        bordercolor: '#2d3c54',
        font: { family: 'monospace', size: 11, color: '#f1f5f9' },
      },
      xaxis: {
        type: 'date',
        fixedrange: true,
        tickformat: '%H:%M',
        gridcolor: '#162032',
        zeroline: false,
        linecolor: '#1e293b',
        tickfont: { family: 'monospace', size: 9.5, color: '#94a3b8' },
      },
      yaxis: {
        title: { text: useVar ? 'Var-T Slope (vol pt)' : 'Cal Slope (vol pt)', font: { size: 10, color: '#94a3b8' } },
        range: yRange,
        fixedrange: true,
        gridcolor: '#162032',
        zeroline: false,
        linecolor: '#1e293b',
        tickfont: { family: 'monospace', size: 9.5 },
      },
      legend: {
        orientation: 'h',
        x: 0,
        xanchor: 'left',
        y: 1.04,
        yanchor: 'bottom',
        font: { size: 9.5, color: '#cbd5e1' },
        bgcolor: 'rgba(0,0,0,0)',
      },
      shapes,
      annotations,
    };

    bindRotContainerClick(chartEl);
    Promise.resolve(Plotly.react(chartEl, traces, layout, { responsive: true, displayModeBar: false, scrollZoom: false, doubleClick: false }))
      .then(() => bindRotPlotClick(chartEl));

    if (els['eq-ribbon-rot-meta']) {
      const clockTag = useVar ? 'Var-T' : 'Cal BS';
      const maxD = rot && isFiniteNum(rot.max_abs_delta) ? Number(rot.max_abs_delta).toFixed(2) : '--';
      const maxScaledD = rot && isFiniteNum(rot.max_scaled_delta) ? Number(rot.max_scaled_delta).toFixed(2) : null;
      const maxZ = rot && rot.norm_method === 'zscore' && isFiniteNum(rot.max_z_score) ? Number(rot.max_z_score).toFixed(2) : null;
      const maxR = rot && isFiniteNum(rot.max_range) ? Number(rot.max_range).toFixed(2) : '--';
      const srcStr = isArchive
        ? `${rot.sample_count || xArr.length}m archive`
        : 'Open → -2h → Live (restart server for full 1m archive)';
      const deltaStr = state.matrixScaleMode === 'scaled'
        ? (maxZ !== null ? `Max Z ${maxZ}σ` : (maxScaledD !== null ? `EqΔ ${maxScaledD}` : `Max Δ ${maxD}`))
        : `Max Δ ${maxD}`;
      const refHint = customSample
        ? `Ref ${formatEtHHMM(customSample.ts)} ET`
        : 'Click chart to set ref';
      els['eq-ribbon-rot-meta'].textContent = `${segLabel} (${clockTag}) · ${srcStr} · ${deltaStr} · Rng ${maxR} · ${refHint}`;
    }
  }

  const ROT_SEG_CALC_META = {
    '1_9':   { frontKey: 'd1',  backKey: 'd9',  frontDte: 1,  frontMin: 1,  frontMax: 4,  backDte: 9,  backMin: 5,  backMax: 15,  frontLbl: '1D',  backLbl: '9D',  segLbl: '1D–9D' },
    '9_30':  { frontKey: 'd9',  backKey: 'd30', frontDte: 9,  frontMin: 5,  frontMax: 15, backDte: 30, backMin: 21, backMax: 45,  frontLbl: '9D',  backLbl: '30D', segLbl: '9D–30D' },
    '30_90': { frontKey: 'd30', backKey: 'd90', frontDte: 30, frontMin: 21, frontMax: 45, backDte: 90, backMin: 60, backMax: 120, frontLbl: '30D', backLbl: '90D', segLbl: '30D–90D' },
  };

  function getMatrixRefDelta(metricKey, m, rot, useVarTime = state.matrixUseVarTime) {
    const useVar = Boolean(useVarTime);
    const curNum = (useVar && m && isFiniteNum(m.current_var))
      ? Number(m.current_var)
      : ((m && isFiniteNum(m.current)) ? Number(m.current) : null);
    const customSample = (state.ghostMode === 'custom' && isFiniteNum(state.customRefTs))
      ? findRotationSampleByTs(state.customRefTs, rot)
      : null;

    if (customSample && curNum !== null) {
      const refCustom = (useVar && isFiniteNum(customSample[`v_${metricKey}`]))
        ? Number(customSample[`v_${metricKey}`])
        : (isFiniteNum(customSample[metricKey]) ? Number(customSample[metricKey]) : null);
      if (refCustom !== null) return curNum - refCustom;
    }

    const snap1h = (state.ghostMode === '1h' && rot && rot.snapshots && rot.snapshots['1h']) ? rot.snapshots['1h'] : null;
    if (snap1h && curNum !== null) {
      const sMap = (useVar && snap1h.slopes_var) ? snap1h.slopes_var : snap1h.slopes;
      if (sMap && isFiniteNum(sMap[metricKey])) return curNum - Number(sMap[metricKey]);
    }

    if (state.ghostMode === 'open') {
      if (useVar && m && isFiniteNum(m.session_delta_var)) return Number(m.session_delta_var);
      return (m && isFiniteNum(m.session_delta)) ? Number(m.session_delta) : null;
    }
    if (useVar && m && isFiniteNum(m.delta_2h_var)) return Number(m.delta_2h_var);
    if (m && isFiniteNum(m.delta_2h)) return Number(m.delta_2h);
    if (useVar && m && isFiniteNum(m.session_delta_var)) return Number(m.session_delta_var);
    return (m && isFiniteNum(m.session_delta)) ? Number(m.session_delta) : null;
  }

  function buildRotationTradeSpec(metricKey, rot, surface) {
    const match = String(metricKey || '').match(/^(put|atm|call)_(1_9|9_30|30_90)$/);
    if (!match) return null;
    const rowKey = match[1];
    const segKey = match[2];
    const segCfg = ROT_SEG_CALC_META[segKey];
    if (!segCfg) return null;

    const metrics = (rot && rot.metrics) ? rot.metrics : {};
    const m = metrics[metricKey] || {};
    const useVar = Boolean(state.matrixUseVarTime);
    const tradeMode = state.matrixTradeMode || 'carry';
    const curRaw = isFiniteNum(m.current) ? Number(m.current) : null;
    const curVar = isFiniteNum(m.current_var) ? Number(m.current_var) : null;
    const adjCur = (useVar && curVar !== null) ? curVar : curRaw;
    const refDelta = getMatrixRefDelta(metricKey, m, rot, useVar);
    const sessDelta = (useVar && isFiniteNum(m.session_delta_var))
      ? Number(m.session_delta_var)
      : (isFiniteNum(m.session_delta) ? Number(m.session_delta) : null);

    let flowDelta = refDelta;
    if (state.ghostMode === 'open') {
      flowDelta = sessDelta;
    } else if (state.ghostMode !== 'custom' && state.ghostMode !== '1h') {
      if (sessDelta !== null && (refDelta === null || Math.abs(sessDelta) > Math.abs(refDelta))) {
        flowDelta = sessDelta;
      }
    }

    const wT = isFiniteNum(m.tenor_weight)
      ? Number(m.tenor_weight)
      : (segKey === '1_9' ? 0.2165 : (segKey === '9_30' ? 0.5818 : 1.0));
    const scaledFlow = flowDelta !== null ? flowDelta * wT : null;
    const isZ = Boolean(rot && rot.norm_method === 'zscore' && isFiniteNum(m.z_score));
    const zVal = isZ ? Number(m.z_score) : null;
    const isAlignedFlow = isZ
      ? Math.abs(zVal) >= 0.50
      : (scaledFlow !== null && Math.abs(scaledFlow) >= 0.12);
    const isSignificantMove = isZ
      ? Math.abs(zVal) >= 1.25
      : (scaledFlow !== null && Math.abs(scaledFlow) >= 0.25);

    let isReverse = false;
    let alignmentTag = 'CARRY';
    let alignmentCls = 'bg-cyan-950/90 text-cyan-300 border-cyan-600/70';
    let status = 'ROTATION';

    if (tradeMode === 'fade') {
      isReverse = (flowDelta !== null && flowDelta < 0);
      if (isSignificantMove) {
        alignmentTag = isReverse ? 'FADE FLUSH' : 'FADE SPIKE';
        alignmentCls = 'bg-amber-950/80 text-amber-300 border-amber-600/60';
        status = alignmentTag;
      } else {
        alignmentTag = 'SMALL MOVE';
        alignmentCls = 'bg-slate-900 text-slate-400 border-slate-700';
        status = 'MEAN-REV';
      }
    } else {
      isReverse = (adjCur !== null && adjCur < 0);
      const isStrongLevel = (adjCur !== null && Math.abs(adjCur) >= 0.50);
      const flowDisagrees = isStrongLevel && isSignificantMove && flowDelta !== null
        && ((!isReverse && flowDelta < 0) || (isReverse && flowDelta > 0));
      const flowAgrees = isStrongLevel && isAlignedFlow && flowDelta !== null
        && ((!isReverse && flowDelta > 0) || (isReverse && flowDelta < 0));
      if (flowDisagrees) {
        alignmentTag = '⚠ Chasing';
        alignmentCls = 'bg-amber-950/90 text-amber-300 border-amber-500/70';
        status = 'CHASING MOVE';
      } else if (flowAgrees) {
        alignmentTag = 'ALIGNED';
        alignmentCls = 'bg-emerald-950/90 text-emerald-300 border-emerald-600/70';
        status = isReverse ? 'ALIGNED CRUSH' : 'ALIGNED RICH';
      } else if (!isStrongLevel) {
        alignmentTag = 'FLAT';
        alignmentCls = 'bg-slate-900 text-slate-400 border-slate-700';
        status = 'FLAT LEVEL';
      } else {
        alignmentTag = 'CARRY';
        alignmentCls = 'bg-cyan-950/90 text-cyan-300 border-cyan-600/70';
        status = isReverse ? 'FRONT CHEAP' : 'FRONT RICH';
      }
    }

    const optType = rowKey === 'put' ? 'put' : 'call';
    const delta = rowKey === 'atm' ? 0.50 : 0.25;
    const deltaLbl = rowKey === 'put' ? '25Δ Put' : (rowKey === 'call' ? '25Δ Call' : 'ATM');
    const shortWing = rowKey === 'put' ? 'Put' : (rowKey === 'call' ? 'Call' : 'ATM');

    const baseRows = (surface && Array.isArray(surface.baseRows)) ? surface.baseRows : [];
    const frontRow = baseRows.find((r) => r && r.key === segCfg.frontKey) || null;
    const backRow = baseRows.find((r) => r && r.key === segCfg.backKey) || null;

    const extractRowStrikeIv = (row) => {
      if (!row || row.isConstant) return { expStr: null, strike: null, iv: null };
      const expStr = /^\d{8}$/.test(String(row.expiration || '')) ? String(row.expiration) : null;
      const strike = rowKey === 'put' ? row.putStrike : (rowKey === 'call' ? row.callStrike : row.atmStrike);
      // Pass raw broker Cal BS IVs into Black-Scholes Scenario Calculator
      const iv = rowKey === 'put'
        ? (isFinitePos(row.putIvRaw) ? row.putIvRaw : row.putIv)
        : (rowKey === 'call'
          ? (isFinitePos(row.callIvRaw) ? row.callIvRaw : row.callIv)
          : (isFinitePos(row.atmIvRaw) ? row.atmIvRaw : row.atmIv));
      return {
        expStr,
        strike: isFinitePos(strike) ? Number(strike) : null,
        iv: isFinitePos(iv) ? Number(iv) : null,
      };
    };

    const fMeta = extractRowStrikeIv(frontRow);
    const bMeta = extractRowStrikeIv(backRow);
    const curTxt = adjCur !== null ? fmtSigned(adjCur, 2) : '--';
    const clockLbl = useVar ? 'Var-T' : 'Cal';
    const dteRatioLabel = `${segCfg.frontLbl}/${segCfg.backLbl}`;

    const baseSpec = {
      metricKey,
      segKey,
      rowKey,
      segLbl: segCfg.segLbl,
      deltaLbl,
      curNum: adjCur,
      curTxt,
      isReverse,
      tradeMode,
      clockLabel: clockLbl,
      alignmentTag,
      alignmentCls,
      frontDte: segCfg.frontDte,
      frontMin: segCfg.frontMin,
      frontMax: segCfg.frontMax,
      backDte: segCfg.backDte,
      backMin: segCfg.backMin,
      backMax: segCfg.backMax,
      frontExpStr: fMeta.expStr,
      frontStrike: fMeta.strike,
      frontIv: fMeta.iv,
      backExpStr: bMeta.expStr,
      backStrike: bMeta.strike,
      backIv: bMeta.iv,
      setupTitle: `3×3 Rotation Matrix (${tradeMode === 'fade' ? 'Mean-Rev' : 'Carry'})`,
      status,
    };

    const flowNote = alignmentTag === '⚠ Chasing'
      ? ` · ⚠ Chasing intraday move (${fmtSigned(flowDelta, 2)})`
      : '';

    if (isReverse) {
      return {
        ...baseSpec,
        mode: 'custom',
        legsSpec: [
          { side: 1, ratio: 1, bucket: 'front', type: optType, delta },
          { side: -1, ratio: 1, bucket: 'back', type: optType, delta },
        ],
        spotMove: 0.0,
        evalTimePct: 50,
        frontIvShift: 1.5,
        ivShift: 0.0,
        heatmapMode: 'front',
        shortAction: `Buy ${segCfg.frontLbl} / Sell ${segCfg.backLbl} ${shortWing}`,
        strategyLabel: `Rev ${dteRatioLabel} ${shortWing}`,
        structureText: `${segCfg.segLbl} ${deltaLbl} (Signal ${clockLbl} ${curTxt}): Buy ${segCfg.frontLbl} / Sell ${segCfg.backLbl}${flowNote}`,
        hint: `Buy ${segCfg.frontLbl} ${deltaLbl} / Sell ${segCfg.backLbl} ${deltaLbl} (Signal: ${clockLbl} ${curTxt} · ${alignmentTag}${useVar ? ' · Priced in Cal BS' : ''})`,
      };
    }

    return {
      ...baseSpec,
      mode: 'single',
      type: optType,
      frontDelta: delta,
      backDelta: delta,
      spotMove: 0.0,
      evalTimePct: segKey === '30_90' ? 45 : 50,
      frontIvShift: -1.5,
      ivShift: -0.5,
      heatmapMode: 'back',
      shortAction: `Sell ${segCfg.frontLbl} / Buy ${segCfg.backLbl} ${shortWing}`,
      strategyLabel: `${dteRatioLabel} ${shortWing} ${delta === 0.5 ? 'Cal' : 'Diag'}`,
      structureText: `${segCfg.segLbl} ${deltaLbl} (Signal ${clockLbl} ${curTxt}): Sell ${segCfg.frontLbl} / Buy ${segCfg.backLbl}${flowNote}`,
      hint: `Sell ${segCfg.frontLbl} ${deltaLbl} / Buy ${segCfg.backLbl} ${deltaLbl} (Signal: ${clockLbl} ${curTxt} · ${alignmentTag}${useVar ? ' · Priced in Cal BS' : ''})`,
    };
  }

  function openRotationCellInCalc(metricKey) {
    const spec = buildRotationTradeSpec(metricKey, state.lastRot, state.lastSurface);
    if (!spec || !window.OvervixSpreadCalc || typeof window.OvervixSpreadCalc.openRotationTrade !== 'function') return;

    const launch = () => window.OvervixSpreadCalc.openRotationTrade(spec);
    const card = els['card-panel-eq-ribbon'];
    if (card && card.classList.contains('chart-card-fullscreen')) {
      const fsBtn = card.querySelector('.btn-chart-fs');
      if (fsBtn) fsBtn.click();
      requestAnimationFrame(() => {
        requestAnimationFrame(launch);
      });
      return;
    }
    launch();
  }

  function renderRotationMatrix(rot, surface) {
    const container = els['eq-ribbon-rot-matrix'];
    const leaderBadge = els['eq-ribbon-matrix-leader'];
    if (!container) return;

    if (!rot || !rot.available || !rot.metrics) {
      if (leaderBadge) leaderBadge.textContent = state.isHistorical ? 'Historical' : 'Standby';
      container.innerHTML = `<div class="text-slate-500 text-center py-8">${
        state.isHistorical
          ? 'Live 25Δ option Greeks are not archived in historical replays.'
          : 'Waiting for live Equal-Delta rotation feed...'
      }</div>`;
      return;
    }

    const metrics = rot.metrics;
    const activeSeg = getActiveRotSegment(rot);
    const domKey = rot.dominant_metric || '';
    const domMetricObj = domKey ? metrics[domKey] : null;
    const useVar = Boolean(state.matrixUseVarTime);
    const isScaledMode = state.matrixScaleMode === 'scaled';
    const normMethod = String(rot.norm_method || 'tenor_scale');
    const histDays = isFiniteNum(rot.history_days) ? Number(rot.history_days) : 0;
    const minZDays = isFiniteNum(rot.min_zscore_days) ? Number(rot.min_zscore_days) : 10;

    if (leaderBadge) {
      if (domMetricObj) {
        if (normMethod === 'zscore' && isFiniteNum(domMetricObj.z_score)) {
          const z2 = isFiniteNum(domMetricObj.z_2h) ? Number(domMetricObj.z_2h) : 0;
          const zs = isFiniteNum(domMetricObj.z_session) ? Number(domMetricObj.z_session) : 0;
          const zH = Math.abs(z2) >= Math.abs(zs) ? '2h' : 'S';
          leaderBadge.textContent = `★ ${domMetricObj.label} · Z${zH} ${fmtSigned(Number(domMetricObj.z_score), 2)}σ (${histDays}d)`;
        } else {
          const hasS2 = isFiniteNum(domMetricObj.scaled_delta_2h);
          const hasSS = isFiniteNum(domMetricObj.scaled_session_delta);
          if (hasS2 || hasSS) {
            const s2 = hasS2 ? Number(domMetricObj.scaled_delta_2h) : 0;
            const ss = hasSS ? Number(domMetricObj.scaled_session_delta) : 0;
            const domH = Math.abs(s2) >= Math.abs(ss) ? '2h' : 'S';
            const domScaled = domH === '2h' ? s2 : ss;
            leaderBadge.textContent = `★ ${domMetricObj.label} · eqΔ${domH} ${fmtSigned(domScaled, 2)}`;
          } else {
            const leadShift = Math.max(Math.abs(domMetricObj.delta_2h || 0), Math.abs(domMetricObj.session_delta || 0));
            leaderBadge.textContent = `★ ${domMetricObj.label} · Δ${leadShift.toFixed(2)}`;
          }
        }
      } else {
        leaderBadge.textContent = `${rot.sample_count || 0}m sampled`;
      }
    }

    const shiftCellTone = (toneVal, isActiveCol, isDom, isSel, toneMode) => {
      let bg = 'bg-slate-950/70';
      let border = 'border-slate-800/80';
      let txt = 'text-slate-300';
      const softThr = toneMode === 'zscore' ? 1.0 : (toneMode === 'scaled' ? 0.25 : 0.75);
      const strongThr = toneMode === 'zscore' ? 1.75 : (toneMode === 'scaled' ? 0.50 : 1.50);
      if (isFiniteNum(toneVal)) {
        const absV = Math.abs(toneVal);
        if (toneVal >= softThr) {
          bg = absV >= strongThr ? 'bg-rose-950/55' : 'bg-rose-950/30';
          border = absV >= strongThr ? 'border-rose-700/70' : 'border-rose-800/50';
          txt = 'text-rose-300';
        } else if (toneVal <= -softThr) {
          bg = absV >= strongThr ? 'bg-emerald-950/55' : 'bg-emerald-950/30';
          border = absV >= strongThr ? 'border-emerald-700/70' : 'border-emerald-800/50';
          txt = 'text-emerald-300';
        }
      }
      let ring = '';
      if (isSel) {
        border = 'border-cyan-400';
        ring = 'ring-1 ring-cyan-400/90';
      } else if (isDom) {
        border = 'border-emerald-400/80';
        ring = 'ring-1 ring-emerald-400/80';
      } else if (isActiveCol) {
        border = 'border-cyan-500/45';
      }
      return { cls: `${bg} ${border} ${ring}`.trim(), txt };
    };

    const headerCols = ROT_SEGMENTS.map((seg) => {
      const isAct = seg.key === activeSeg;
      return `<button type="button" data-matrix-seg="${seg.key}" class="px-1.5 py-1 rounded text-center text-[10px] font-bold tracking-wider uppercase transition cursor-pointer ${
        isAct ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/40' : 'text-slate-400 hover:text-white border border-slate-800/70 bg-slate-950/60'
      }" title="Show ${seg.label} on Intraday Slope Rotation chart">${seg.label}</button>`;
    }).join('');

    const customSample = (state.ghostMode === 'custom' && isFiniteNum(state.customRefTs))
      ? findRotationSampleByTs(state.customRefTs, rot)
      : null;
    const snap1hSlopes = (state.ghostMode === '1h' && rot.snapshots && rot.snapshots['1h'] && rot.snapshots['1h'].slopes)
      ? rot.snapshots['1h'].slopes
      : null;

    let refModeLabel = 'Δ2h';
    if (customSample) {
      refModeLabel = 'ΔRef';
    } else if (state.ghostMode === '1h' && snap1hSlopes) {
      refModeLabel = 'Δ1h';
    } else if (state.ghostMode === 'open') {
      refModeLabel = 'ΔOpn';
    }

    const fallbackKey = domKey && metrics[domKey] ? domKey : `call_${activeSeg}`;
    const selectedKey = (state.selectedMatrixKey && /^(put|atm|call)_(1_9|9_30|30_90)$/.test(state.selectedMatrixKey))
      ? state.selectedMatrixKey
      : fallbackKey;
    const selectedSpec = buildRotationTradeSpec(selectedKey, rot, surface);

    const deltaRows = [
      { key: 'put', label: '25Δ Put', labelCls: 'text-rose-300' },
      { key: 'atm', label: 'ATM', labelCls: 'text-emerald-300' },
      { key: 'call', label: '25Δ Call', labelCls: 'text-cyan-300' },
    ].map((dRow) => {
      const cells = ROT_SEGMENTS.map((seg) => {
        const mk = `${dRow.key}_${seg.key}`;
        const m = metrics[mk] || {};
        const curRawNum = isFiniteNum(m.current) ? Number(m.current) : null;
        const curVarNum = isFiniteNum(m.current_var) ? Number(m.current_var) : null;
        const curNum = (useVar && curVarNum !== null) ? curVarNum : curRawNum;
        const curVal = curNum !== null ? fmtSigned(curNum, 2) : '--';
        const refDelta = getMatrixRefDelta(mk, m, rot, useVar);

        const wT = isFiniteNum(m.tenor_weight)
          ? Number(m.tenor_weight)
          : (seg.key === '1_9' ? 0.2165 : (seg.key === '9_30' ? 0.5818 : 1.0));
        const scaledRefDelta = isFiniteNum(refDelta) ? Number(refDelta) * wT : null;

        const baseSessDelta = (useVar && isFiniteNum(m.session_delta_var))
          ? Number(m.session_delta_var)
          : (isFiniteNum(m.session_delta) ? Number(m.session_delta) : null);
        const baseRange = (useVar && isFiniteNum(m.intraday_range_var))
          ? Number(m.intraday_range_var)
          : (isFiniteNum(m.intraday_range) ? Number(m.intraday_range) : null);

        const dispSessDelta = baseSessDelta !== null ? (isScaledMode ? baseSessDelta * wT : baseSessDelta) : null;
        const dispRange = baseRange !== null ? (isScaledMode ? baseRange * wT : baseRange) : null;

        const hasZ = (normMethod === 'zscore' && isFiniteNum(m.z_score));
        const zScoreNum = hasZ ? Number(m.z_score) : null;
        let toneMode = 'raw';
        let toneVal = refDelta;
        let refTxt = isFiniteNum(refDelta) ? `${refModeLabel} ${fmtSigned(refDelta, 2)}` : `${refModeLabel} --`;
        if (isScaledMode) {
          if (hasZ) {
            toneMode = 'zscore';
            toneVal = zScoreNum;
            refTxt = `Z ${fmtSigned(zScoreNum, 2)}σ`;
          } else {
            toneMode = 'scaled';
            toneVal = scaledRefDelta;
            refTxt = isFiniteNum(scaledRefDelta) ? `eq${refModeLabel} ${fmtSigned(scaledRefDelta, 2)}` : `eq${refModeLabel} --`;
          }
        }

        const dSessTxt = dispSessDelta !== null ? fmtSigned(dispSessDelta, 1) : '--';
        const rngTxt = dispRange !== null ? dispRange.toFixed(1) : '--';
        const bottomMeta = isScaledMode ? `S:${dSessTxt} · R:${rngTxt} · ×${wT.toFixed(2)}` : `S:${dSessTxt} · R:${rngTxt}`;

        const isDom = mk === domKey;
        const isSel = mk === selectedKey;
        const isAct = seg.key === activeSeg;
        const tone = shiftCellTone(toneVal, isAct, isDom, isSel, toneMode);
        const cellSpec = buildRotationTradeSpec(mk, rot, surface);

        const rawCurTxt = curRawNum !== null ? fmtSigned(curRawNum, 2) : '--';
        const varCurTxt = curVarNum !== null ? fmtSigned(curVarNum, 2) : '--';
        const zArchiveLine = hasZ
          ? `&#10;Rolling Z-Score: ${fmtSigned(zScoreNum, 2)}σ (${histDays}d archive)`
          : `&#10;Z-Score Archive: ${histDays}/${minZDays}d (using tenor scale ×${wT.toFixed(2)})`;
        const propLine = cellSpec ? `&#10;Proposed (${cellSpec.alignmentTag}): ${cellSpec.shortAction} (Click ↗ or dbl-click)` : '';

        return `<div role="button" tabindex="0" data-matrix-seg="${seg.key}" data-matrix-key="${mk}" class="group relative text-left rounded-lg border px-2 py-1.5 transition hover:brightness-110 cursor-pointer ${tone.cls}" title="${m.label || mk}&#10;Var-T Level: ${varCurTxt} · Cal BS Level: ${rawCurTxt}&#10;Raw Ref Δ: ${isFiniteNum(refDelta) ? fmtSigned(refDelta, 2) : '--'} · Tenor EqΔ: ${isFiniteNum(scaledRefDelta) ? fmtSigned(scaledRefDelta, 2) : '--'}${zArchiveLine}&#10;Session Shift: ${baseSessDelta !== null ? fmtSigned(baseSessDelta, 2) : '--'} · Range: ${baseRange !== null ? baseRange.toFixed(2) : '--'}${propLine}">
          <div class="flex items-center justify-between gap-1">
            <span class="font-bold text-slate-100 text-[11px]">${curVal}</span>
            <span class="flex items-center gap-0.5">
              ${isDom ? '<span class="text-emerald-300 text-[9px]" title="Normalized Dominant Rotation">★</span>' : ''}
              <button type="button" data-matrix-calc="${mk}" class="text-[9.5px] leading-none px-1 py-0.5 rounded text-slate-400 hover:text-cyan-200 hover:bg-cyan-950/90 transition cursor-pointer" title="Open ${cellSpec ? cellSpec.shortAction : mk} in Scenario Calculator">↗</button>
            </span>
          </div>
          <div class="text-[9.5px] font-semibold ${tone.txt}">${refTxt}</div>
          <div class="text-[8.5px] text-slate-400 truncate">${bottomMeta}</div>
        </div>`;
      }).join('');
      return `
        <div class="flex items-center font-bold ${dRow.labelCls} text-[10px] pl-1">${dRow.label}</div>
        ${cells}
      `;
    }).join('');

    const footerSummary = selectedSpec
      ? `<span class="truncate min-w-0 flex items-center gap-1.5"><span class="text-slate-300 font-semibold whitespace-nowrap">${selectedSpec.segLbl} ${selectedSpec.deltaLbl}</span><span class="px-1.5 py-0.25 rounded border text-[8.5px] font-semibold whitespace-nowrap ${selectedSpec.alignmentCls}">${selectedSpec.alignmentTag}</span><span class="truncate ${selectedSpec.isReverse ? 'text-emerald-300' : 'text-cyan-300'}">${selectedSpec.shortAction}</span></span>
         <button type="button" data-matrix-open-selected="${selectedKey}" class="px-2 py-0.5 rounded bg-cyan-950/90 hover:bg-cyan-900 border border-cyan-600/70 text-cyan-200 hover:text-white text-[9.5px] font-semibold transition cursor-pointer whitespace-nowrap flex-shrink-0" title="Open ${selectedSpec.shortAction} in SPX Scenario Calculator">Open in Calc ↗</button>`
      : `<span class="text-slate-500">Click cell to plot &amp; select</span>`;

    container.innerHTML = `
      <div class="grid grid-cols-4 gap-1.5 items-stretch flex-1">
        <div class="flex items-center text-[9px] uppercase tracking-wider text-slate-500 pl-1">Delta</div>
        ${headerCols}
        ${deltaRows}
      </div>
      <div class="mt-2 pt-1.5 border-t border-slate-800/70 flex items-center justify-between gap-2 text-[9px]">
        ${footerSummary}
      </div>
    `;
  }

  function renderAll(force = false) {
    if (!state.initialized) return;
    const card = els['card-panel-eq-ribbon'];
    if (!card) return;
    const isNdx = state.assetPair === 'NDX';
    card.classList.toggle('hidden', isNdx);
    if (isNdx) return;

    const rot = getRotationData(state.lastPayload, state.isGthEnabled);
    recordClientFallbackSample(rot);
    maybeFetchRotationHistory(rot, false);

    const surface = extractSurface(state.lastPayload, {
      assetPair: state.assetPair,
      isHistorical: state.isHistorical,
      isGthEnabled: state.isGthEnabled,
    }, rot);
    state.lastRot = rot;
    state.lastSurface = surface;
    const sig = computeSurfaceSig(surface, rot);
    syncToggleButtons(surface, rot);
    if (!force && sig === state.lastSig) return;
    state.lastSig = sig;
    renderSpreadsBar(surface);
    renderCharts(surface, rot);
    if (state.showRotationPanel) {
      renderRotationChart(rot);
      renderRotationMatrix(rot, surface);
    }
  }

  function updateFromDashboard(payload, meta = {}) {
    if (!state.initialized) init();
    if (!state.initialized || !payload) return;

    const prevPair = state.assetPair;
    state.lastPayload = payload;
    state.lastMeta = meta;
    state.assetPair = meta.assetPair || 'SPX';
    state.isHistorical = Boolean(meta.isHistorical);
    state.isGthEnabled = Boolean(meta.isGthEnabled);

    const immediate = prevPair !== state.assetPair;
    const now = Date.now();
    if (immediate || now - state.lastRenderTs >= LIVE_THROTTLE_MS) {
      state.lastRenderTs = now;
      if (state.pendingTimer) {
        clearTimeout(state.pendingTimer);
        state.pendingTimer = null;
      }
      renderAll(immediate);
    } else if (!state.pendingTimer) {
      state.pendingTimer = setTimeout(() => {
        state.pendingTimer = null;
        state.lastRenderTs = Date.now();
        renderAll(false);
      }, LIVE_THROTTLE_MS);
    }
  }

  function resize() {
    if (typeof Plotly === 'undefined') return;
    const card = els['card-panel-eq-ribbon'];
    const isFs = Boolean(card && card.classList.contains('chart-card-fullscreen'));
    [
      ['eq-ribbon-iv-chart', 360],
      ['eq-ribbon-rr-chart', 360],
      ['eq-ribbon-bf-chart', 360],
      ['eq-ribbon-rot-chart', 250],
    ].forEach(([id, defH]) => {
      const el = document.getElementById(id);
      if (!el || !el.data) return;
      try {
        void el.offsetWidth;
        const rectH = Math.floor(el.getBoundingClientRect().height);
        const targetH = (isFs && rectH > 110) ? rectH : defH;
        Promise.resolve(Plotly.relayout(el, { autosize: true, width: null, height: targetH }))
          .then(() => { try { Plotly.Plots.resize(el); } catch (e) {} })
          .catch(() => { try { Plotly.Plots.resize(el); } catch (e) {} });
      } catch (e) {}
    });
  }

  function scrollAndFlash() {
    const card = els['card-panel-eq-ribbon'];
    if (!card || card.classList.contains('hidden')) return;
    card.scrollIntoView({ behavior: 'smooth', block: 'start' });
    card.classList.remove('prob-panel-flash');
    void card.offsetWidth;
    card.classList.add('prob-panel-flash');
    setTimeout(() => card.classList.remove('prob-panel-flash'), 1400);
  }

  function inspectRotation(dominantMetric = null) {
    if (!state.initialized) init();
    state.customRefTs = null;
    state.ghostMode = '2h';
    state.showRotationPanel = true;
    const parsedSeg = parseSegmentFromMetric(dominantMetric);
    if (parsedSeg) {
      state.rotSegment = parsedSeg;
    }
    const rot = getRotationData(state.lastPayload, state.isGthEnabled);
    maybeFetchRotationHistory(rot, true);
    renderAll(true);
    scrollAndFlash();
    requestAnimationFrame(() => resize());
  }

  function bindEvents() {
    bindContainerClick(els['eq-ribbon-iv-chart']);
    bindContainerClick(els['eq-ribbon-rr-chart']);
    bindContainerClick(els['eq-ribbon-bf-chart']);
    bindRotContainerClick(els['eq-ribbon-rot-chart']);
    if (els['btn-ribbon-scale-cat']) {
      els['btn-ribbon-scale-cat'].addEventListener('click', () => {
        if (state.xScaleMode !== 'cat') {
          state.xScaleMode = 'cat';
          renderAll(true);
        }
      });
    }
    if (els['btn-ribbon-scale-sqrt']) {
      els['btn-ribbon-scale-sqrt'].addEventListener('click', () => {
        if (state.xScaleMode !== 'sqrt') {
          state.xScaleMode = 'sqrt';
          renderAll(true);
        }
      });
    }
    if (els['btn-ribbon-rr-raw']) {
      els['btn-ribbon-rr-raw'].addEventListener('click', () => {
        if (state.rrMetric !== 'raw') {
          state.rrMetric = 'raw';
          renderAll(true);
        }
      });
    }
    if (els['btn-ribbon-rr-norm']) {
      els['btn-ribbon-rr-norm'].addEventListener('click', () => {
        if (state.rrMetric !== 'norm') {
          state.rrMetric = 'norm';
          renderAll(true);
        }
      });
    }
    if (els['btn-ribbon-toggle-10d']) {
      els['btn-ribbon-toggle-10d'].addEventListener('click', () => {
        if (els['btn-ribbon-toggle-10d'].disabled) return;
        state.show10dWings = !state.show10dWings;
        renderAll(true);
      });
    }
    ['off', '1h', '2h', 'open'].forEach((m) => {
      const btn = els[`btn-ribbon-ghost-${m}`];
      if (!btn) return;
      btn.addEventListener('click', () => {
        if (state.ghostMode !== m || state.customRefTs !== null) {
          clearCustomReference(m);
        }
      });
    });
    if (els['btn-ribbon-ghost-custom']) {
      els['btn-ribbon-ghost-custom'].addEventListener('click', () => {
        clearCustomReference('2h');
      });
    }
    if (els['btn-ribbon-toggle-rot']) {
      els['btn-ribbon-toggle-rot'].addEventListener('click', () => {
        state.showRotationPanel = !state.showRotationPanel;
        const rot = getRotationData(state.lastPayload, state.isGthEnabled);
        if (state.showRotationPanel) {
          maybeFetchRotationHistory(rot, true);
        }
        renderAll(true);
        if (state.showRotationPanel) {
          requestAnimationFrame(() => resize());
        }
      });
    }
    ROT_SEGMENTS.forEach((seg) => {
      const btn = els[`btn-rot-seg-${seg.key}`];
      if (!btn) return;
      btn.addEventListener('click', () => {
        state.rotSegment = seg.key;
        renderAll(true);
      });
    });
    if (els['btn-rot-matrix-scaled']) {
      els['btn-rot-matrix-scaled'].addEventListener('click', () => {
        state.matrixScaleMode = 'scaled';
        renderAll(true);
      });
    }
    if (els['btn-rot-matrix-raw']) {
      els['btn-rot-matrix-raw'].addEventListener('click', () => {
        state.matrixScaleMode = 'raw';
        renderAll(true);
      });
    }
    if (els['btn-ribbon-clock-var']) {
      els['btn-ribbon-clock-var'].addEventListener('click', () => {
        if (!state.matrixUseVarTime) {
          state.matrixUseVarTime = true;
          renderAll(true);
        }
      });
    }
    if (els['btn-ribbon-clock-cal']) {
      els['btn-ribbon-clock-cal'].addEventListener('click', () => {
        if (state.matrixUseVarTime) {
          state.matrixUseVarTime = false;
          renderAll(true);
        }
      });
    }
    if (els['btn-rot-trade-carry']) {
      els['btn-rot-trade-carry'].addEventListener('click', () => {
        state.matrixTradeMode = 'carry';
        renderAll(true);
      });
    }
    if (els['btn-rot-trade-fade']) {
      els['btn-rot-trade-fade'].addEventListener('click', () => {
        state.matrixTradeMode = 'fade';
        renderAll(true);
      });
    }
    if (els['eq-ribbon-rot-matrix']) {
      els['eq-ribbon-rot-matrix'].addEventListener('click', (e) => {
        const calcBtn = e.target && typeof e.target.closest === 'function'
          ? (e.target.closest('[data-matrix-calc]') || e.target.closest('[data-matrix-open-selected]'))
          : null;
        if (calcBtn) {
          e.stopPropagation();
          const mk = calcBtn.getAttribute('data-matrix-calc') || calcBtn.getAttribute('data-matrix-open-selected');
          if (mk) openRotationCellInCalc(mk);
          return;
        }
        const cellEl = e.target && typeof e.target.closest === 'function'
          ? e.target.closest('[data-matrix-key]')
          : null;
        if (cellEl) {
          const mk = cellEl.getAttribute('data-matrix-key');
          const segKey = cellEl.getAttribute('data-matrix-seg');
          const nowTs = Date.now();
          if (mk && state.lastMatrixClickKey === mk && (nowTs - state.lastMatrixClickTs) <= 380) {
            state.lastMatrixClickKey = null;
            state.lastMatrixClickTs = 0;
            openRotationCellInCalc(mk);
            return;
          }
          state.lastMatrixClickKey = mk || null;
          state.lastMatrixClickTs = nowTs;
          if (mk) state.selectedMatrixKey = mk;
          if (segKey && ROT_SEGMENTS.some((s) => s.key === segKey)) state.rotSegment = segKey;
          renderAll(true);
          return;
        }
        const targetBtn = e.target && typeof e.target.closest === 'function'
          ? e.target.closest('[data-matrix-seg]')
          : null;
        if (!targetBtn) return;
        const segKey = targetBtn.getAttribute('data-matrix-seg');
        if (segKey && ROT_SEGMENTS.some((s) => s.key === segKey)) {
          state.rotSegment = segKey;
          renderAll(true);
        }
      });
    }
  }

  function init() {
    if (state.initialized) return;
    cacheDom();
    if (!els['card-panel-eq-ribbon']) return;
    state.initialized = true;
    bindEvents();
    renderAll(true);
  }

  function setExternalExpirySlots(slots) {
    state.externalExpirySlots = Array.isArray(slots) ? slots.slice() : [];
    if (!state.initialized) init();
    renderAll(true);
  }

  window.OvervixEqRibbon = {
    init,
    updateFromDashboard,
    resize,
    scrollAndFlash,
    inspectRotation,
    setExternalExpirySlots,
  };
})();
