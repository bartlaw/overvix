/**
 * Overvix Comprehensive Report Exporter (Human HTML + AI Markdown + Raw JSON + High-DPI PNG Charts + ZIP Bundle)
 */
(function () {
  'use strict';

  const BASE_CHART_SPECS = [
    { id: 'correlation-chart', file: '03_intraday_correlation_residual.png', title: 'Spot-Vol Overlay & Intraday Residual', section: 'corr', spxOnly: false },
    { id: 'fair-vix-chart', file: '04_composite_fair_vol_monitor.png', title: 'Composite Fair Vol & Structural Residual Monitor', section: 'fairvol', spxOnly: false },
    { id: 'opt-term-structure-chart', file: '05_spx_options_term_structure_fiv.png', title: 'SPX Options Term Structure & Forward IV (FIV)', section: 'optts', spxOnly: true },
    { id: 'eq-ribbon-iv-chart', file: '10_equal_delta_ribbon.png', title: 'Equal-Delta Term Structure & Volatility Ribbon (1D → 90D)', section: 'ribbon', spxOnly: true },
    { id: 'eq-ribbon-rr-chart', file: '11_25d_risk_reversal_term.png', title: '25Δ Risk Reversal Term Curve (Skew)', section: 'ribbon', spxOnly: true },
    { id: 'eq-ribbon-bf-chart', file: '12_25d_butterfly_term.png', title: '25Δ Butterfly Term Curve (Curvature)', section: 'ribbon', spxOnly: true },
  ];

  let menuOpen = false;
  let busy = false;

  const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
  const fmt = (v, d = 2, suffix = '') => (isNum(v) ? `${v.toFixed(d)}${suffix}` : '--');
  const fmtSigned = (v, d = 2, suffix = '') => (isNum(v) ? `${v >= 0 ? '+' : ''}${v.toFixed(d)}${suffix}` : '--');
  const escHtml = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

  const waitFrames = (ms = 140) => new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, ms)));
  });

  function makeFilenameStamp(snap) {
    const asset = (snap.meta.assetPair || 'SPX').toLowerCase();
    const sess = (snap.meta.sessionDate || new Date().toISOString().slice(0, 10)).replace(/[^0-9-]/g, '');
    const d = new Date();
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `overvix_${asset}_${sess}_${hh}${mm}`;
  }

  function setStatus(msg, isError = false) {
    const el = document.getElementById('report-menu-status');
    if (!el) return;
    el.textContent = msg;
    el.className = `text-[10px] font-mono px-2 py-1 rounded border ${
      isError
        ? 'bg-rose-950/70 text-rose-300 border-rose-800/60'
        : 'bg-slate-950/90 text-cyan-300 border-slate-800'
    }`;
  }

  function toggleMenu(forceState) {
    const pop = document.getElementById('popover-report-menu');
    if (!pop) return;
    menuOpen = (typeof forceState === 'boolean') ? forceState : pop.classList.contains('hidden');
    pop.classList.toggle('hidden', !menuOpen);
  }

  function readFairVolFields(fv) {
    const o = fv || {};
    const combined = isNum(o.combined) ? o.combined : (isNum(o.composite_fair_vix) ? o.composite_fair_vix : null);
    const gapPts = isNum(o.gap_pts) ? o.gap_pts : (isNum(o.fair_gap_pts) ? o.fair_gap_pts : null);
    const gapPct = isNum(o.gap_pct) ? o.gap_pct : null;
    const pdv = isNum(o.fair_pdv) ? o.fair_pdv : (isNum(o.pdv_fair_vix) ? o.pdv_fair_vix : null);
    const quad = isNum(o.fair_m4_quad) ? o.fair_m4_quad : (isNum(o.quad_fair_vix) ? o.quad_fair_vix : null);
    const har = isNum(o.fair_har) ? o.fair_har : (isNum(o.fair_m2_rv_vrp) ? o.fair_m2_rv_vrp : (isNum(o.har_fair_vix) ? o.har_fair_vix : null));
    return {
      combined,
      gapPts,
      gapPct,
      regime: o.regime || null,
      pdv,
      quad,
      har,
      drawdownPct: isNum(o.drawdown_pct) ? o.drawdown_pct : null,
      vrpLive: isNum(o.vrp_live) ? o.vrp_live : null,
      rv21d: isNum(o.rv_21d) ? o.rv_21d : null,
    };
  }

  function collectSnapshot() {
    const ctx = (typeof window.OvervixReportContext === 'function') ? window.OvervixReportContext() : {};
    const p = ctx.payload || {};
    const isNdx = (ctx.assetPair === 'NDX');
    const isGthActive = Boolean(
      !isNdx &&
      ctx.viewMode !== 'historical' &&
      ctx.isGthEnabled &&
      p.gth &&
      (p.session_status === 'GTH_ACTIVE' || p.session_status === 'OVERNIGHT_ES_ONLY')
    );

    let spotObj;
    let volObj;
    let modelObj;
    let overvixObj;
    let fairVolObj;
    let corrObj;
    let playbookObj;
    let confluenceObj;

    if (isNdx) {
      const ndx = p.ndx || {};
      const m = ndx.market || {};
      spotObj = { symbol: 'NDX', price: m.current, changePct: m.pct_change, source: m.source || 'NDX' };
      volObj = { symbol: 'VXN', price: m.vxn && m.vxn.current, changePts: m.vxn && m.vxn.pt_change, source: m.vxn && m.vxn.source };
      modelObj = ndx.model || {};
      overvixObj = ndx.overvix || {};
      fairVolObj = ndx.fair_vix || {};
      corrObj = ndx.correlation || {};
      playbookObj = null;
      confluenceObj = ndx.confluence || {};
    } else if (isGthActive) {
      const m = p.market || {};
      const g = p.gth || {};
      spotObj = {
        symbol: 'SPX (GTH Synth)',
        price: g.synthetic_spx || (m.spx && m.spx.current),
        changePct: isNum(g.spx_pct_change) ? g.spx_pct_change : (m.spx && m.spx.pct_change),
        esPrice: g.es_price,
        esBasis: g.basis,
        source: g.session_status || 'GTH',
      };
      volObj = {
        symbol: 'VIX (GTH)',
        price: isNum(g.vix) ? g.vix : (m.vix && m.vix.current),
        changePts: isNum(g.vix_pt_change) ? g.vix_pt_change : (m.vix && m.vix.pt_change),
        source: g.vix_opens_at || 'GTH',
      };
      modelObj = g.model || p.model || {};
      overvixObj = (g.overvix && isNum(g.overvix.residual_pts)) ? g.overvix : (p.overvix || {});
      fairVolObj = (g.fair_vix && (isNum(g.fair_vix.combined) || isNum(g.fair_vix.composite_fair_vix)))
        ? g.fair_vix
        : (p.fair_vix || {});
      corrObj = { ...(p.correlation || {}), rolling_corr: g.rolling_corr ?? (p.correlation && p.correlation.rolling_corr), corr_5d: g.corr_5d, corr_10d: g.corr_10d };
      playbookObj = g.vol_playbook || p.vol_playbook || null;
      confluenceObj = g.confluence || p.confluence || {};
    } else {
      const m = p.market || {};
      spotObj = { symbol: 'SPX', price: m.spx && m.spx.current, changePct: m.spx && m.spx.pct_change, source: m.spx && m.spx.source };
      volObj = { symbol: 'VIX', price: m.vix && m.vix.current, changePts: m.vix && m.vix.pt_change, source: m.vix && m.vix.source };
      modelObj = p.model || {};
      overvixObj = p.overvix || {};
      fairVolObj = p.fair_vix || {};
      corrObj = p.correlation || {};
      playbookObj = p.vol_playbook || null;
      confluenceObj = p.confluence || {};
    }

    const rrRoot = (!isNdx && p.risk_reversal) ? p.risk_reversal : null;
    const eqTenors = [];
    const eqSpreads = [];
    if (rrRoot) {
      const tMap = rrRoot.tenors || {};
      [
        ['1D', tMap.d1],
        ['9D', tMap.d9],
        ['30D', rrRoot],
        ['90D', tMap.d90],
      ].forEach(([lbl, obj]) => {
        if (!obj || !isNum(obj.atm_iv)) return;
        const putIv = Number(obj.put_iv);
        const atmIv = Number(obj.atm_iv);
        const callIv = Number(obj.call_iv);
        const rawRr = isNum(obj.raw_rr) ? obj.raw_rr : (isNum(obj.current) ? obj.current : (putIv - callIv));
        const bf = isNum(obj.butterfly) ? obj.butterfly : (0.5 * (putIv + callIv) - atmIv);
        eqTenors.push({
          tenor: lbl,
          dte: obj.dte,
          expiration: obj.expiration || '',
          put25Iv: Number(putIv.toFixed(2)),
          atmIv: Number(atmIv.toFixed(2)),
          call25Iv: Number(callIv.toFixed(2)),
          rawRr25: Number(rawRr.toFixed(2)),
          normRr25: isNum(obj.norm_rr) ? Number(obj.norm_rr.toFixed(3)) : Number((rawRr / atmIv).toFixed(3)),
          bf25: Number(bf.toFixed(2)),
          normBf25: isNum(obj.butterfly_norm) ? Number(obj.butterfly_norm.toFixed(4)) : Number((bf / atmIv).toFixed(4)),
          put10Iv: isNum(obj.put10_iv) ? Number(obj.put10_iv.toFixed(2)) : null,
          call10Iv: isNum(obj.call10_iv) ? Number(obj.call10_iv.toFixed(2)) : null,
          rawRr10: isNum(obj.raw_rr_10d) ? Number(obj.raw_rr_10d.toFixed(2)) : null,
          strikes: (obj.put_strike && obj.atm_strike && obj.call_strike)
            ? `P${Math.round(obj.put_strike)} / A${Math.round(obj.atm_strike)} / C${Math.round(obj.call_strike)}`
            : null,
        });
      });
      for (let i = 0; i < eqTenors.length - 1; i++) {
        const a = eqTenors[i];
        const b = eqTenors[i + 1];
        eqSpreads.push({
          pair: `${a.tenor}-${b.tenor}`,
          putSpread: Number((a.put25Iv - b.put25Iv).toFixed(2)),
          atmSpread: Number((a.atmIv - b.atmIv).toFixed(2)),
          callSpread: Number((a.call25Iv - b.call25Iv).toFixed(2)),
          rrSpread: Number((a.rawRr25 - b.rawRr25).toFixed(2)),
          bfSpread: Number((a.bf25 - b.bf25).toFixed(2)),
        });
      }
    }

    const optSnap = (!isNdx && ctx.optTsData && ctx.optTsData.snapshot) ? ctx.optTsData.snapshot : null;
    const optPoints = (optSnap && Array.isArray(optSnap.points))
      ? optSnap.points.map((pt) => {
          const evs = Array.isArray(pt.interval_events) ? pt.interval_events.map((e) => e.label || e.short).filter(Boolean) : [];
          return {
            isoDate: pt.iso_date || '',
            dte: pt.dte_days,
            tradingClass: pt.trading_class || 'SPXW',
            atmIv: isNum(pt.atm_iv_var) ? Number(pt.atm_iv_var.toFixed(2)) : (isNum(pt.atm_iv) ? Number(pt.atm_iv.toFixed(2)) : null),
            fiv: isNum(pt.fiv_var) ? Number(pt.fiv_var.toFixed(2)) : (isNum(pt.fiv_trd) ? Number(pt.fiv_trd.toFixed(2)) : null),
            baseIv: isNum(pt.base_iv_var) ? Number(pt.base_iv_var.toFixed(2)) : null,
            totalMovePct: isNum(pt.total_move_pct) ? Number(pt.total_move_pct.toFixed(2)) : null,
            totalMovePts: isNum(pt.total_move_pts) ? Math.round(pt.total_move_pts) : null,
            fwdMovePct: isNum(pt.fwd_move_pct) ? Number(pt.fwd_move_pct.toFixed(2)) : null,
            eventJumpPct: isNum(pt.event_move_pct) ? Number(pt.event_move_pct.toFixed(2)) : null,
            events: evs.join(', '),
          };
        })
      : [];

    const probDistSummary = (window.OvervixProbDist && typeof window.OvervixProbDist.getReportSummary === 'function')
      ? window.OvervixProbDist.getReportSummary()
      : null;

    const spotVixRef = isNum(volObj.price) ? Number(volObj.price) : null;
    const futContracts = (!isNdx && p.vix_futures && Array.isArray(p.vix_futures.contracts))
      ? p.vix_futures.contracts.map((c) => {
          const priceVal = isNum(c.price) ? Number(c.price.toFixed(2)) : null;
          const basis = isNum(c.spread_vs_spot)
            ? Number(c.spread_vs_spot.toFixed(2))
            : ((priceVal !== null && spotVixRef !== null) ? Number((priceVal - spotVixRef).toFixed(2)) : null);
          return {
            symbol: c.symbol,
            expiry: c.expiry || c.expiration || c.exp_date || c.exp_str || '',
            dte: c.dte,
            price: priceVal,
            ptChange: isNum(c.pt_change) ? Number(c.pt_change.toFixed(2)) : null,
            spreadVsSpot: basis,
          };
        })
      : [];

    const computedM1M2 = (futContracts.length >= 2 && isNum(futContracts[0].price) && isNum(futContracts[1].price))
      ? Number((futContracts[1].price - futContracts[0].price).toFixed(2))
      : null;

    return {
      meta: {
        generatedAtIso: new Date().toISOString(),
        generatedLocal: new Date().toLocaleString(),
        assetPair: ctx.assetPair || 'SPX',
        viewMode: ctx.viewMode || 'live',
        sessionDate: p.session_date || ctx.selectedHistoricalDate || '',
        timestampEt: p.datetime || p.timestamp || '',
        sessionStatus: p.session_status || '',
        modeLabel: p.mode || '',
        isGthActive,
        horizons: {
          ts: ctx.tsTimeframe || '1D',
          corr: ctx.corrTimeframe || '1D',
          fairVol: ctx.fvTimeframe || '1D',
          tsMode: ctx.tsChartMode || 'ts',
          overvixMode: ctx.overvixChartMode || 'linear',
        },
      },
      executive: {
        spot: spotObj,
        vol: volObj,
        vix1d: !isNdx ? (p.vix1d || null) : null,
        vix9d: !isNdx ? (p.vix9d || null) : null,
        vix3m: !isNdx && p.market ? (p.market.vix3m || null) : null,
        vvix: !isNdx ? (p.vvix || null) : null,
        cor1m: !isNdx ? (p.cor1m || null) : null,
        termStructure: !isNdx ? (p.term_structure || null) : null,
        model: modelObj,
        overvix: overvixObj,
        fairVol: fairVolObj,
        fairVolSummary: readFairVolFields(fairVolObj),
        correlation: corrObj,
        confluence: confluenceObj,
        playbook: playbookObj,
        rr4m: !isNdx ? (p.rr_4m || null) : null,
      },
      vixFutures: (!isNdx && p.vix_futures) ? {
        regime: p.vix_futures.regime || null,
        m1m2Spread: isNum(p.vix_futures.m1_m2_spread) ? Number(p.vix_futures.m1_m2_spread.toFixed(2)) : computedM1M2,
        vx30: p.vix_futures.vx30 || null,
        contracts: futContracts,
      } : null,
      equalDeltaSurface: !isNdx ? {
        refSpot: rrRoot ? rrRoot.ref_spot : null,
        refMode: rrRoot ? rrRoot.ref_mode : null,
        tenors: eqTenors,
        spreads: eqSpreads,
      } : null,
      optionsTermStructure: !isNdx && optSnap ? {
        asOf: optSnap.as_of_label || optSnap.as_of_et || optSnap.session_date || '',
        spot: optSnap.spot ?? null,
        summary: optSnap.summary || null,
        points: optPoints,
      } : null,
      probDist: probDistSummary,
    };
  }

  async function captureEl(el, meta) {
    if (!el || !el.data || !el.data.length || el.offsetParent === null) return null;
    const rect = el.getBoundingClientRect();
    const width = Math.max(480, Math.round(rect.width || 1100));
    const height = Math.max(260, Math.round(rect.height || 420));
    try {
      const dataUrl = await Plotly.toImage(el, { format: 'png', width, height, scale: 2 });
      return { ...meta, width, height, dataUrl };
    } catch (err) {
      console.warn(`[Report] Chart capture failed for ${meta.id}:`, err);
      return null;
    }
  }

  async function captureAllCharts(isNdx) {
    if (typeof Plotly === 'undefined') return [];
    const ctx = (typeof window.OvervixReportContext === 'function') ? window.OvervixReportContext() : {};
    const results = [];

    // 1. Capture BOTH Overvix Scatter views: Δ Linear AND Composite Fair Vol Scatter
    const ovEl = document.getElementById('overvix-chart');
    if (ovEl && ovEl.offsetParent !== null) {
      const origOvMode = ctx.overvixChartMode || 'linear';
      const btnLin = document.getElementById('btn-ov-mode-linear');
      const btnFair = document.getElementById('btn-ov-mode-fair');
      try {
        if (origOvMode !== 'linear' && btnLin) {
          btnLin.click();
          await waitFrames(150);
        }
        const linShot = await captureEl(ovEl, {
          id: 'overvix-linear',
          file: '01a_spot_vol_regression_linear.png',
          title: isNdx ? 'Nasdaq Spot-Vol Regression & Over-VXN (Δ Linear)' : 'Spot-Vol Regression & Overvix Zone (Δ Linear)',
          section: 'spotvol',
        });
        if (linShot) results.push(linShot);

        if (btnFair) {
          btnFair.click();
          await waitFrames(150);
          const fairShot = await captureEl(ovEl, {
            id: 'overvix-fair',
            file: '01b_fair_vol_scatter.png',
            title: isNdx ? 'Composite Fair VXN Regime Curve (Scatter)' : 'Composite Fair VIX Regime Curve (Scatter)',
            section: 'spotvol',
          });
          if (fairShot) results.push(fairShot);
        }
      } finally {
        const restoreBtn = origOvMode === 'fair' ? btnFair : btnLin;
        if (restoreBtn) {
          restoreBtn.click();
          await waitFrames(100);
        }
      }
    }

    // 2. Capture BOTH Volatility Term Structure & VVIX Vol-of-Vol on SPX (or Tech Vol Spread on NDX)
    const tsEl = document.getElementById('term-structure-chart');
    if (tsEl && tsEl.offsetParent !== null) {
      if (!isNdx) {
        const origTsMode = ctx.tsChartMode || 'ts';
        const btnCurve = document.getElementById('btn-ts-mode-curve');
        const btnVvix = document.getElementById('btn-ts-mode-vvix');
        try {
          if (origTsMode !== 'ts' && btnCurve) {
            btnCurve.click();
            await waitFrames(150);
          }
          const tsShot = await captureEl(tsEl, {
            id: 'ts-curve',
            file: '02a_volatility_term_structure.png',
            title: 'Volatility Term Structure (VIX / VIX3M)',
            section: 'ts',
          });
          if (tsShot) results.push(tsShot);

          if (btnVvix) {
            btnVvix.click();
            await waitFrames(150);
            const vvixShot = await captureEl(tsEl, {
              id: 'ts-vvix',
              file: '02b_vvix_vol_of_vol.png',
              title: 'VVIX Vol-of-Vol & VVIX / VIX Ratio',
              section: 'ts',
            });
            if (vvixShot) results.push(vvixShot);
          }
        } finally {
          const restoreBtn = origTsMode === 'vvix' ? btnVvix : btnCurve;
          if (restoreBtn) {
            restoreBtn.click();
            await waitFrames(100);
          }
        }
      } else {
        const techShot = await captureEl(tsEl, {
          id: 'ts-curve',
          file: '02_tech_vol_premium.png',
          title: 'Tech Vol Premium (VXN vs VIX Spread & Ratio)',
          section: 'ts',
        });
        if (techShot) results.push(techShot);
      }
    }

    // 3. Single-mode base charts (Corr, FairVol, OptTS, Equal-Delta Ribbon/RR/BF)
    for (let i = 0; i < BASE_CHART_SPECS.length; i++) {
      const spec = BASE_CHART_SPECS[i];
      if (isNdx && spec.spxOnly) continue;
      const el = document.getElementById(spec.id);
      const shot = await captureEl(el, spec);
      if (shot) results.push(shot);
    }

    // 4. Capture ALL 4 Row 5 Tenors (1D, 9D, 30D, 90D) of Implied Smile + Breeden-Litzenberger PDF on SPX
    const probCard = document.getElementById('card-panel-prob-dist');
    const smileEl = document.getElementById('prob-smile-chart');
    const pdfEl = document.getElementById('prob-pdf-chart');
    const pd = window.OvervixProbDist;
    if (
      !isNdx &&
      probCard && probCard.offsetParent !== null &&
      smileEl && pdfEl &&
      pd && typeof pd.getUiSnapshot === 'function' &&
      typeof pd.renderTenorForReport === 'function' &&
      typeof pd.restoreUiSnapshot === 'function'
    ) {
      const probTenors = [
        { key: 'd1', label: '1D', num: '06' },
        { key: 'd9', label: '9D', num: '07' },
        { key: 'd30', label: '30D', num: '08' },
        { key: 'd90', label: '90D', num: '09' },
      ];
      const savedUi = pd.getUiSnapshot();
      try {
        for (let i = 0; i < probTenors.length; i++) {
          const t = probTenors[i];
          const ok = pd.renderTenorForReport(t.key);
          if (!ok) continue;
          await waitFrames(150);
          const sShot = await captureEl(smileEl, {
            id: `prob-smile-${t.key}`,
            file: `${t.num}a_${t.key}_vol_smile.png`,
            title: `${t.label} — Implied Volatility Smile σ(K)`,
            section: 'prob',
            tenor: t.key,
          });
          if (sShot) results.push(sShot);
          const pShot = await captureEl(pdfEl, {
            id: `prob-pdf-${t.key}`,
            file: `${t.num}b_${t.key}_implied_pdf.png`,
            title: `${t.label} — Implied Probability Distribution (Breeden-Litzenberger PDF)`,
            section: 'prob',
            tenor: t.key,
          });
          if (pShot) results.push(pShot);
        }
      } finally {
        pd.restoreUiSnapshot(savedUi);
        await waitFrames(80);
      }
    }
    return results;
  }

  function extractPeakFivText(s) {
    if (!s || s.peak_fiv == null) return '-- (--)';
    if (typeof s.peak_fiv === 'object') {
      const val = isNum(s.peak_fiv.fiv_var) ? s.peak_fiv.fiv_var : (isNum(s.peak_fiv.fiv) ? s.peak_fiv.fiv : null);
      const dt = s.peak_fiv.iso_date || s.peak_fiv.date || '--';
      return `${fmt(val, 2, '%')} (${dt})`;
    }
    return `${fmt(s.peak_fiv, 2, '%')} (${s.peak_fiv_date || '--'})`;
  }

  function buildMarkdown(snap) {
    const m = snap.meta;
    const ex = snap.executive;
    const isNdx = m.assetPair === 'NDX';
    const fv = ex.fairVolSummary || readFairVolFields(ex.fairVol);
    const lines = [];

    lines.push(`# Overvix Market & Volatility Snapshot (${m.assetPair} — ${m.isGthActive ? 'GTH ES+VIX' : m.viewMode.toUpperCase()})`);
    lines.push('');
    lines.push(`> **Timestamp:** ${m.timestampEt || m.generatedLocal} | **Session Date:** ${m.sessionDate || '--'} | **Status:** ${m.modeLabel || m.sessionStatus || '--'} | **Chart Horizons:** TS ${m.horizons.ts} / Corr ${m.horizons.corr} / FairVol ${m.horizons.fairVol}`);
    lines.push('');
    lines.push('### Context for AI Analysis');
    lines.push('- **Overvix Residual:** Actual vol point change minus OLS spot-vol expected move (`Clean Residual = Raw Residual − Calendar Drift`). Look at `Futures Confirmation` (`VX30`) to distinguish mechanical Monday/Friday calendar rolls (`ARTIFACT?`) from genuine institutional repricing (`FUT CONFIRMED`).');
    lines.push('- **Composite Fair Vol:** Blends PDV-4 (path-dependent vol), EWM Quad (60D drawdown), and HAR-RV + VRP. Negative gap (`Spot < Fair`) signals vol is cheap vs. realized/drawdown fundamentals.');
    lines.push('- **Term Structure & Equal-Delta Surface:** `1D/9D/30D/90D` decomposes level (ATM), skew (`25Δ RR = Put − Call`), and tail curvature (`25Δ BF = 0.5*(Put+Call) − ATM`).');
    lines.push('- **Breeden-Litzenberger PDF & SVI:** Risk-neutral implied move distributions fitted to live 5-pt (`10Δ/25Δ/ATM`) options. `Full-Smile 68%` (`16th–84th` pct) captures true directional asymmetry vs. flat-vol ATM straddle moves.');
    lines.push('');

    lines.push('## 1. Executive Market & Overvix State');
    lines.push('| Metric | Value | Detail |');
    lines.push('|---|---|---|');
    lines.push(`| ${ex.spot.symbol} | ${fmt(ex.spot.price, 2)} | ${fmtSigned(ex.spot.changePct, 2, '%')} (${ex.spot.source || '--'})${ex.spot.esPrice ? ` · ES ${fmt(ex.spot.esPrice, 2)} (Basis ${fmtSigned(ex.spot.esBasis, 2)})` : ''} |`);
    lines.push(`| ${ex.vol.symbol} | ${fmt(ex.vol.price, 2)} | ${fmtSigned(ex.vol.changePts, 2, ' pts')} (${ex.vol.source || '--'}) |`);
    if (!isNdx) {
      if (ex.vix1d && isNum(ex.vix1d.current)) lines.push(`| VIX1D | ${fmt(ex.vix1d.current, 2)}% | 1D/9D ${fmt(ex.vix1d.ratio_1d_9d, 3)} · 1D/30D ${fmt(ex.vix1d.ratio_1d_30d, 3)} (${ex.vix1d.regime || '--'}) |`);
      if (ex.vix9d && isNum(ex.vix9d.current)) lines.push(`| VIX9D | ${fmt(ex.vix9d.current, 2)}% | 9D/30D ${fmt(ex.vix9d.ratio_9d_30d, 3)} (${ex.vix9d.regime || '--'}) |`);
      if (ex.vix3m && isNum(ex.vix3m.current)) lines.push(`| VIX3M | ${fmt(ex.vix3m.current, 2)}% | ${ex.termStructure ? `VIX/VIX3M ${fmt(ex.termStructure.ratio, 3)} (${ex.termStructure.regime})` : '--'} |`);
      if (ex.vvix && isNum(ex.vvix.current)) lines.push(`| VVIX | ${fmt(ex.vvix.current, 2)} | VVIX/VIX ${fmt(ex.vvix.vvix_vix_ratio, 2)} (${ex.vvix.regime || '--'}) |`);
      if (ex.cor1m && isNum(ex.cor1m.current)) lines.push(`| COR1M | ${fmt(ex.cor1m.current, 2)} | ${ex.cor1m.regime || '--'} |`);
    }
    const ov = ex.overvix || {};
    const ovConf = ov.confirmation || {};
    lines.push(`| Overvix Residual | ${fmtSigned(ov.residual_pts, 2, ' pts')} | Status: ${ov.status || '--'} · Expected: ${fmtSigned(ov.expected_vix_pt ?? ov.expected_vol_pt, 2, ' pts')} (R² ${fmt(ex.model.r_squared, 3)}, Beta ${fmt(ex.model.slope, 3)}) |`);
    if (!isNdx && (isNum(ovConf.clean_residual_pts) || ovConf.badge)) {
      lines.push(`| Artifact Shield | Clean ${fmtSigned(ovConf.clean_residual_pts, 2, ' pts')} | Raw ${fmtSigned(ovConf.raw_residual_pts, 2)} − Drift ${fmtSigned(ovConf.calendar_effect_pts, 2)} · ${ovConf.badge || '--'} (Fut-Imp ${fmtSigned(ovConf.fut_residual_pts, 2)}, Div ${fmtSigned(ovConf.divergence_pts, 2)}) |`);
    }
    if (isNum(fv.combined)) {
      lines.push(`| Composite Fair Vol | ${fmt(fv.combined, 2)} (${fv.regime || '--'}) | Gap ${fmtSigned(fv.gapPts, 2, ' pts')} (${fmtSigned(fv.gapPct, 1, '%')}) · PDV ${fmt(fv.pdv, 2)} · Quad ${fmt(fv.quad, 2)} · HAR-RV ${fmt(fv.har, 2)} · VRP ${fmtSigned(fv.vrpLive, 2)} · 60D DD ${fmt(fv.drawdownPct, 2, '%')} |`);
    }
    const cr = ex.correlation || {};
    lines.push(`| Rolling Correlation | ${fmt(cr.rolling_corr, 3)} | ${cr.status || '--'} (5D ${fmt(cr.corr_5d, 3)} / 10D ${fmt(cr.corr_10d, 3)} / 1Y ${fmt(cr.corr_1y, 3)}) |`);
    if (ex.confluence && ex.confluence.tag) lines.push(`| Confluence Signal | ${ex.confluence.tag} | ${ex.confluence.description || ''} |`);
    if (ex.playbook && Array.isArray(ex.playbook.plays)) {
      const activePlays = ex.playbook.plays.filter((pl) => pl.status === 'ACTIVE' || pl.status === 'FORMING');
      if (activePlays.length) {
        const pbTxt = activePlays.map((pl) => `[${pl.status} ${pl.score}] ${pl.title}: ${pl.summary}`).join(' || ');
        lines.push(`| Vol Playbook | ${activePlays[0].status}: ${activePlays[0].short_title || activePlays[0].title} | ${pbTxt} |`);
      }
    }
    lines.push('');

    if (!isNdx && snap.vixFutures && snap.vixFutures.contracts.length) {
      lines.push('## 2. VIX Futures Term Structure');
      const vx30 = snap.vixFutures.vx30 || {};
      lines.push(`Regime: **${snap.vixFutures.regime || '--'}** | M2−M1 Spread: **${fmtSigned(snap.vixFutures.m1m2Spread, 2, ' pts')}**${vx30.available ? ` | Constant 30D (VX30): **${fmt(vx30.price, 2)}** (${fmtSigned(vx30.pt_change, 2, ' pts')})` : ''}`);
      lines.push('');
      lines.push('| Contract | DTE | Price | Chg (pts) | Basis vs VIX |');
      lines.push('|---|---:|---:|---:|---:|');
      snap.vixFutures.contracts.forEach((c) => {
        lines.push(`| ${c.symbol || '--'} | ${c.dte ?? '--'} | ${fmt(c.price, 2)} | ${fmtSigned(c.ptChange, 2)} | ${fmtSigned(c.spreadVsSpot, 2)} |`);
      });
      lines.push('');
    }

    if (!isNdx && snap.equalDeltaSurface && snap.equalDeltaSurface.tenors.length) {
      lines.push('## 3. Equal-Delta Volatility Surface (1D / 9D / 30D / 90D)');
      lines.push(`Ref Spot: **${fmt(snap.equalDeltaSurface.refSpot, 2)}** (${snap.equalDeltaSurface.refMode || '--'})`);
      lines.push('');
      lines.push('| Tenor | DTE | 25Δ Put IV | ATM IV | 25Δ Call IV | 25Δ RR (Norm) | 25Δ BF (Norm) | 10Δ Put / Call | Strikes |');
      lines.push('|---|---:|---:|---:|---:|---:|---:|---|---|');
      snap.equalDeltaSurface.tenors.forEach((r) => {
        const wings = (r.put10Iv != null || r.call10Iv != null) ? `${fmt(r.put10Iv, 1)}% / ${fmt(r.call10Iv, 1)}%` : '--';
        lines.push(`| ${r.tenor} | ${r.dte ?? '--'} | ${fmt(r.put25Iv, 2, '%')} | ${fmt(r.atmIv, 2, '%')} | ${fmt(r.call25Iv, 2, '%')} | ${fmtSigned(r.rawRr25, 2, 'pt')} (${fmt(r.normRr25, 2)}x) | ${fmtSigned(r.bf25, 2, 'pt')} (${fmt(r.normBf25, 3)}x) | ${wings} | ${r.strikes || '--'} |`);
      });
      if (snap.equalDeltaSurface.spreads.length) {
        lines.push('');
        lines.push('**Calendar Spreads (Front − Back):** ' + snap.equalDeltaSurface.spreads.map((s) => (
          `${s.pair}: Put ${fmtSigned(s.putSpread, 2)} / ATM ${fmtSigned(s.atmSpread, 2)} / Call ${fmtSigned(s.callSpread, 2)} / RR ${fmtSigned(s.rrSpread, 2)} / BF ${fmtSigned(s.bfSpread, 2)}`
        )).join(' | '));
      }
      lines.push('');
    }

    if (!isNdx && snap.probDist && Object.keys(snap.probDist.tenors || {}).length) {
      lines.push('## 4. Implied Volatility Smile (SVI) & Breeden-Litzenberger PDF (All Tenors)');
      lines.push('| Tenor | Days | Fwd (F) | ATM IV | ATM Move | Full-Smile 68% (16–84) | Model-Free IV (vs Bench) | Mode | Left <-2σ | Right >+2σ | Inside ±1σ | Skew / ExKurt | SVI Model |');
      lines.push('|---|---:|---:|---:|---|---|---|---|---|---|---|---|---|');
      ['d1', 'd9', 'd30', 'd90'].forEach((k) => {
        const t = snap.probDist.tenors[k];
        if (!t) return;
        const benchTxt = t.vixBench != null ? `${t.vixLabel || 'Bench'} ${fmt(t.vixBench, 2)}% (${fmtSigned(t.mfVsBench, 2)})` : `${fmtSigned(t.mfVsAtm, 2)} vs ATM`;
        lines.push(`| ${t.tenor} | ${t.days}d | ${fmt(t.F, 0)} | ${fmt(t.atmIv, 2, '%')} | ±${fmt(t.atmMovePct, 2, '%')} (±${t.atmMovePts}pt) | ${fmtSigned(t.p16Pct, 2, '%')} / ${fmtSigned(t.p84Pct, 2, '%')} (${t.p16K}–${t.p84K}) | ${fmt(t.mfIvPct, 2, '%')} (${benchTxt}) | ${fmtSigned(t.modePct, 2, '%')} (${t.modeK}) | ${fmt(t.leftTailPct, 2, '%')} (${fmt(t.leftTailMult, 2)}x) | ${fmt(t.rightTailPct, 2, '%')} (${fmt(t.rightTailMult, 2)}x) | ${fmt(t.inside1SigPct, 1, '%')} (Flat ${fmt(t.inside1SigFlatPct, 1, '%')}) | ${fmtSigned(t.skewness, 2)} / ${fmtSigned(t.exKurtosis, 2)} | ${t.fitModel}${t.hasButterflyArb ? ' ⚠Arb' : ' ✓'} |`);
      });
      lines.push('');
    }

    if (!isNdx && snap.optionsTermStructure && snap.optionsTermStructure.points.length) {
      const ots = snap.optionsTermStructure;
      const s = ots.summary || {};
      lines.push('## 5. SPX Options Term Structure & Forward IV (FIV)');
      lines.push(`As of: **${ots.asOf}** | Spot: **${fmt(ots.spot, 2)}** | Expiries: **${s.expiry_count ?? ots.points.length}** | Front: **${fmt(s.front_iv, 2, '%')}** | 30D: **${fmt(s.iv_30d, 2, '%')}** | 90D: **${fmt(s.iv_90d, 2, '%')}** | Peak FIV: **${extractPeakFivText(s)}**`);
      lines.push('');
      lines.push('| Expiry | DTE | Class | ATM IV | Forward IV | Total Move | Event Jump | Events |');
      lines.push('|---|---:|---|---:|---:|---|---|---|');
      ots.points.forEach((pt) => {
        lines.push(`| ${pt.isoDate} | ${pt.dte ?? '--'} | ${pt.tradingClass} | ${fmt(pt.atmIv, 2, '%')} | ${fmt(pt.fiv, 2, '%')} | ${pt.totalMovePct != null ? `±${fmt(pt.totalMovePct, 2, '%')} (±${pt.totalMovePts}pt)` : '--'} | ${pt.eventJumpPct != null && pt.eventJumpPct > 0 ? `±${fmt(pt.eventJumpPct, 2, '%')}` : '--'} | ${pt.events || '--'} |`);
      });
      lines.push('');
    }

    return lines.join('\n');
  }

  function buildHtml(snap, charts, markdownText) {
    const m = snap.meta;
    const ex = snap.executive;
    const isNdx = m.assetPair === 'NDX';
    const fv = ex.fairVolSummary || readFairVolFields(ex.fairVol);
    const jsonPayload = JSON.stringify(snap).replace(/<\/script/gi, '<\\/script');
    const mdEsc = escHtml(markdownText || buildMarkdown(snap));

    const chartImgCard = (c, extraClass = '') => (
      `<div class="chart-card ${extraClass}">` +
      `<div class="chart-title">${escHtml(c.title)}</div>` +
      `<img src="${c.dataUrl}" alt="${escHtml(c.title)}" />` +
      `</div>`
    );

    const byId = Object.fromEntries(charts.map((c) => [c.id, c]));
    const scatterRow = (byId['overvix-linear'] || byId['overvix-fair'])
      ? `<div class="grid-2">${byId['overvix-linear'] ? chartImgCard(byId['overvix-linear']) : ''}${byId['overvix-fair'] ? chartImgCard(byId['overvix-fair']) : ''}</div>`
      : '';
    const tsRow = (byId['ts-curve'] && byId['ts-vvix'])
      ? `<div class="grid-2">${chartImgCard(byId['ts-curve'])}${chartImgCard(byId['ts-vvix'])}</div>`
      : (byId['ts-curve'] ? chartImgCard(byId['ts-curve']) : (byId['ts-vvix'] ? chartImgCard(byId['ts-vvix']) : ''));
    const midCharts = ['correlation-chart', 'fair-vix-chart', 'opt-term-structure-chart']
      .filter((id) => byId[id])
      .map((id) => chartImgCard(byId[id]))
      .join('\n');
    const probRow = ['d1', 'd9', 'd30', 'd90']
      .map((k) => {
        const s = byId[`prob-smile-${k}`];
        const p = byId[`prob-pdf-${k}`];
        if (!s && !p) return '';
        return `<div class="grid-prob">${s ? chartImgCard(s) : ''}${p ? chartImgCard(p) : ''}</div>`;
      })
      .join('\n');
    const ribbonRow = (byId['eq-ribbon-iv-chart'] || byId['eq-ribbon-rr-chart'] || byId['eq-ribbon-bf-chart'])
      ? `<div class="grid-3">${['eq-ribbon-iv-chart', 'eq-ribbon-rr-chart', 'eq-ribbon-bf-chart'].map((id) => (byId[id] ? chartImgCard(byId[id]) : '')).join('')}</div>`
      : '';

    const ov = ex.overvix || {};
    const ovConf = ov.confirmation || {};

    const probRowsHtml = (!isNdx && snap.probDist && snap.probDist.tenors)
      ? ['d1', 'd9', 'd30', 'd90'].map((k) => {
          const t = snap.probDist.tenors[k];
          if (!t) return '';
          const svi = t.sviParams ? `u=${t.sviParams.u}, r=${t.sviParams.r}, v=${t.sviParams.v}, m=${t.sviParams.m}, s=${t.sviParams.s} (ρ=${t.sviParams.rho})` : '--';
          return `<tr>
            <td><strong>${escHtml(t.tenor)}</strong> (${t.days}d)</td>
            <td>${fmt(t.F, 0)}</td>
            <td>${fmt(t.atmIv, 2, '%')}</td>
            <td>±${fmt(t.atmMovePct, 2, '%')} (±${t.atmMovePts}pt)</td>
            <td><span class="neg">${fmtSigned(t.p16Pct, 2, '%')}</span> / <span class="pos">${fmtSigned(t.p84Pct, 2, '%')}</span><br><small>${t.p16K}–${t.p84K}</small></td>
            <td>${fmt(t.mfIvPct, 2, '%')}<br><small>${t.vixBench != null ? `${escHtml(t.vixLabel)} ${fmt(t.vixBench, 2)}% (${fmtSigned(t.mfVsBench, 2)})` : `${fmtSigned(t.mfVsAtm, 2)} vs ATM`}</small></td>
            <td>${fmtSigned(t.modePct, 2, '%')} (${t.modeK})</td>
            <td>${fmt(t.leftTailPct, 2, '%')} (${fmt(t.leftTailMult, 2)}x) / ${fmt(t.rightTailPct, 2, '%')} (${fmt(t.rightTailMult, 2)}x)</td>
            <td>${fmt(t.inside1SigPct, 1, '%')} <small>(${fmtSigned(t.skewness, 2)} / ${fmtSigned(t.exKurtosis, 2)})</small></td>
            <td><code>${escHtml(t.fitModel || '--')}</code><br><small>${escHtml(svi)}</small></td>
          </tr>`;
        }).join('')
      : '';

    const eqRowsHtml = (!isNdx && snap.equalDeltaSurface && snap.equalDeltaSurface.tenors.length)
      ? snap.equalDeltaSurface.tenors.map((r) => `<tr>
          <td><strong>${escHtml(r.tenor)}</strong> (${r.dte ?? '--'}d)</td>
          <td>${fmt(r.put25Iv, 2, '%')}</td>
          <td>${fmt(r.atmIv, 2, '%')}</td>
          <td>${fmt(r.call25Iv, 2, '%')}</td>
          <td>${fmtSigned(r.rawRr25, 2, ' pt')} (${fmt(r.normRr25, 2)}x)</td>
          <td>${fmtSigned(r.bf25, 2, ' pt')} (${fmt(r.normBf25, 3)}x)</td>
          <td>${(r.put10Iv != null || r.call10Iv != null) ? `${fmt(r.put10Iv, 1)}% / ${fmt(r.call10Iv, 1)}%` : '--'}</td>
          <td><small>${escHtml(r.strikes || '--')}</small></td>
        </tr>`).join('')
      : '';

    const otsRowsHtml = (!isNdx && snap.optionsTermStructure && snap.optionsTermStructure.points.length)
      ? snap.optionsTermStructure.points.map((pt) => `<tr>
          <td><strong>${escHtml(pt.isoDate)}</strong></td>
          <td>${pt.dte ?? '--'}</td>
          <td>${escHtml(pt.tradingClass)}</td>
          <td>${fmt(pt.atmIv, 2, '%')}</td>
          <td>${fmt(pt.fiv, 2, '%')}</td>
          <td>${pt.totalMovePct != null ? `±${fmt(pt.totalMovePct, 2, '%')} (±${pt.totalMovePts}pt)` : '--'}</td>
          <td>${pt.eventJumpPct != null && pt.eventJumpPct > 0 ? `±${fmt(pt.eventJumpPct, 2, '%')}` : '--'}</td>
          <td><small>${escHtml(pt.events || '--')}</small></td>
        </tr>`).join('')
      : '';

    const futRowsHtml = (!isNdx && snap.vixFutures && snap.vixFutures.contracts.length)
      ? snap.vixFutures.contracts.map((c) => `<tr>
          <td><strong>${escHtml(c.symbol)}</strong></td>
          <td>${c.dte ?? '--'}</td>
          <td>${fmt(c.price, 2)}</td>
          <td>${fmtSigned(c.ptChange, 2)}</td>
          <td>${fmtSigned(c.spreadVsSpot, 2)}</td>
        </tr>`).join('')
      : '';

    const activePlays = (!isNdx && ex.playbook && Array.isArray(ex.playbook.plays))
      ? ex.playbook.plays.filter((pl) => pl.status === 'ACTIVE' || pl.status === 'FORMING')
      : [];
    const playbookHtml = activePlays.length
      ? `<section><h2>Active &amp; Forming Vol Playbook Setups</h2><div style="overflow-x:auto"><table><thead><tr><th>Status</th><th>Score</th><th>Setup</th><th>Thesis &amp; Preferred Structures</th></tr></thead><tbody>${activePlays.map((pl) => `<tr><td><span class="${pl.status === 'ACTIVE' ? 'pos' : 'warn'}">${escHtml(pl.status)}</span></td><td>${pl.score}</td><td><strong>${escHtml(pl.title)}</strong></td><td>${escHtml(pl.summary)}<br><small>${escHtml(pl.structures || '')}</small></td></tr>`).join('')}</tbody></table></div></section>`
      : '';

    const peakFivTxt = (!isNdx && snap.optionsTermStructure && snap.optionsTermStructure.summary)
      ? extractPeakFivText(snap.optionsTermStructure.summary)
      : '';

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Overvix Volatility Report — ${escHtml(m.assetPair)} (${escHtml(m.sessionDate || 'Live')})</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #080c14; color: #e2e8f0; line-height: 1.45; }
  .wrap { max-width: 1520px; margin: 0 auto; padding: 20px 24px 48px; }
  .topbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; border-bottom: 1px solid #1e293b; padding-bottom: 14px; margin-bottom: 18px; }
  h1 { margin: 0; font-size: 20px; letter-spacing: -0.01em; color: #f8fafc; }
  .sub { font-size: 12px; color: #94a3b8; margin-top: 3px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .actions { display: flex; gap: 8px; }
  .btn { border: 1px solid #334155; background: #0f172a; color: #e2e8f0; padding: 7px 12px; border-radius: 8px; font-size: 12px; font-weight: 600; cursor: pointer; }
  .btn-primary { background: #06b6d4; color: #082f49; border-color: #22d3ee; }
  .kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(215px, 1fr)); gap: 10px; margin-bottom: 18px; }
  .kpi { background: #0f172a; border: 1px solid #1e293b; border-radius: 10px; padding: 10px 12px; }
  .kpi-lbl { font-size: 10px; text-transform: uppercase; letter-spacing: 0.06em; color: #94a3b8; font-weight: 700; }
  .kpi-val { font-size: 18px; font-weight: 700; color: #f8fafc; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; margin: 3px 0; }
  .kpi-sub { font-size: 11px; color: #94a3b8; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  section { background: #0f172a; border: 1px solid #1e293b; border-radius: 12px; padding: 14px 16px; margin-bottom: 16px; }
  h2 { margin: 0 0 10px; font-size: 13px; text-transform: uppercase; letter-spacing: 0.05em; color: #38bdf8; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  th, td { border-bottom: 1px solid #1e293b; padding: 7px 8px; text-align: left; vertical-align: top; }
  th { color: #94a3b8; font-size: 10px; text-transform: uppercase; letter-spacing: 0.05em; }
  .pos { color: #34d399; } .neg { color: #fb7185; } .warn { color: #fbbf24; }
  .chart-card { background: #0b0f19; border: 1px solid #1e293b; border-radius: 10px; padding: 10px; margin-bottom: 14px; page-break-inside: avoid; }
  .chart-title { font-size: 12px; font-weight: 600; color: #cbd5e1; margin-bottom: 6px; }
  .chart-card img { width: 100%; height: auto; display: block; border-radius: 6px; }
  .grid-2 { display: grid; grid-template-columns: repeat(2, 1fr); gap: 12px; margin-bottom: 14px; }
  .grid-prob { display: grid; grid-template-columns: 1fr 2fr; gap: 12px; margin-bottom: 14px; }
  .grid-3 { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin-bottom: 14px; }
  pre.md-box { background: #0b0f19; border: 1px solid #1e293b; border-radius: 8px; padding: 12px; font-size: 11px; overflow-x: auto; white-space: pre-wrap; color: #cbd5e1; }
  @media (max-width: 960px) { .grid-2, .grid-prob, .grid-3 { grid-template-columns: 1fr; } }
  @media print {
    body { background: #fff; color: #0f172a; }
    .actions, details { display: none !important; }
    section, .kpi, .chart-card { background: #fff; border-color: #cbd5e1; color: #0f172a; }
    th, td { border-color: #e2e8f0; color: #0f172a; }
    h1, .kpi-val, .chart-title { color: #0f172a; }
    h2 { color: #0369a1; }
  }
</style>
</head>
<body>
<div class="wrap">
  <div class="topbar">
    <div>
      <h1>Overvix Quantitative Volatility Report &mdash; ${escHtml(m.assetPair)} (${escHtml(m.isGthActive ? 'GTH ES+VIX' : m.viewMode.toUpperCase())})</h1>
      <div class="sub">Generated: ${escHtml(m.generatedLocal)} &bull; Market Time: ${escHtml(m.timestampEt || '--')} &bull; Session: ${escHtml(m.sessionDate || '--')} &bull; Charts Captured: ${charts.length}</div>
    </div>
    <div class="actions">
      <button class="btn btn-primary" onclick="window.print()">Print / Save PDF</button>
      <button class="btn" id="btn-copy-embedded-md">Copy AI Markdown</button>
    </div>
  </div>

  <div class="kpi-grid">
    <div class="kpi">
      <div class="kpi-lbl">${escHtml(ex.spot.symbol)}</div>
      <div class="kpi-val">${fmt(ex.spot.price, 2)}</div>
      <div class="kpi-sub">${fmtSigned(ex.spot.changePct, 2, '%')} (${escHtml(ex.spot.source || '--')})</div>
    </div>
    <div class="kpi">
      <div class="kpi-lbl">${escHtml(ex.vol.symbol)}</div>
      <div class="kpi-val">${fmt(ex.vol.price, 2)}</div>
      <div class="kpi-sub">${fmtSigned(ex.vol.changePts, 2, ' pts')} (${escHtml(ex.vol.source || '--')})</div>
    </div>
    <div class="kpi">
      <div class="kpi-lbl">Overvix Residual</div>
      <div class="kpi-val">${fmtSigned(ov.residual_pts, 2, ' pts')}</div>
      <div class="kpi-sub">${escHtml(ov.status || '--')} &bull; Exp ${fmtSigned(ov.expected_vix_pt ?? ov.expected_vol_pt, 2)} &bull; ${escHtml(ovConf.badge || '')}${isNum(ovConf.clean_residual_pts) ? ` (Clean ${fmtSigned(ovConf.clean_residual_pts, 2)})` : ''}</div>
    </div>
    <div class="kpi">
      <div class="kpi-lbl">Composite Fair Vol ${fv.regime ? `(${escHtml(fv.regime)})` : ''}</div>
      <div class="kpi-val">${fmt(fv.combined, 2)}</div>
      <div class="kpi-sub">Gap ${fmtSigned(fv.gapPts, 2, ' pts')} &bull; PDV ${fmt(fv.pdv, 2)} &bull; Quad ${fmt(fv.quad, 2)} &bull; HAR ${fmt(fv.har, 2)}</div>
    </div>
    ${!isNdx && ex.termStructure ? `<div class="kpi"><div class="kpi-lbl">VIX / VIX3M &amp; VVIX</div><div class="kpi-val">${fmt(ex.termStructure.ratio, 3)} <span style="font-size:12px;color:#94a3b8">/ ${fmt(ex.vvix && ex.vvix.current, 1)}</span></div><div class="kpi-sub">${escHtml(ex.termStructure.regime)} &bull; VIX1D ${fmt(ex.vix1d && ex.vix1d.current, 2)} / VIX9D ${fmt(ex.vix9d && ex.vix9d.current, 2)}</div></div>` : ''}
    <div class="kpi">
      <div class="kpi-lbl">Spot-Vol Correlation</div>
      <div class="kpi-val">${fmt(ex.correlation && ex.correlation.rolling_corr, 3)}</div>
      <div class="kpi-sub">${escHtml((ex.correlation && ex.correlation.status) || '--')} &bull; ${escHtml((ex.confluence && ex.confluence.tag) || '--')}</div>
    </div>
  </div>

  ${playbookHtml}
  ${probRowsHtml ? `<section><h2>Implied Smile (SVI) &amp; Breeden-Litzenberger PDF &mdash; All Tenors</h2><div style="overflow-x:auto"><table><thead><tr><th>Tenor</th><th>Fwd</th><th>ATM IV</th><th>ATM Move</th><th>Full-Smile 68%</th><th>Model-Free IV</th><th>Mode</th><th>±2σ Tails (L / R)</th><th>Inside ±1σ (Skew/Kurt)</th><th>SVI Calibration</th></tr></thead><tbody>${probRowsHtml}</tbody></table></div></section>` : ''}
  ${eqRowsHtml ? `<section><h2>Equal-Delta Surface &amp; Calendar Spreads</h2><div style="overflow-x:auto"><table><thead><tr><th>Tenor</th><th>25Δ Put</th><th>ATM</th><th>25Δ Call</th><th>25Δ RR</th><th>25Δ BF</th><th>10Δ P / C</th><th>Strikes</th></tr></thead><tbody>${eqRowsHtml}</tbody></table></div></section>` : ''}
  ${futRowsHtml ? `<section><h2>VIX Futures Term Structure (${escHtml(snap.vixFutures.regime || '--')} &bull; M2–M1 ${fmtSigned(snap.vixFutures.m1m2Spread, 2, ' pts')})</h2><div style="overflow-x:auto"><table><thead><tr><th>Contract</th><th>DTE</th><th>Price</th><th>Change</th><th>Basis vs VIX</th></tr></thead><tbody>${futRowsHtml}</tbody></table></div></section>` : ''}
  ${otsRowsHtml ? `<section><h2>SPX Options Term Structure &amp; Forward IV (${escHtml(snap.optionsTermStructure.asOf)} &bull; Peak FIV ${escHtml(peakFivTxt)})</h2><div style="overflow-x:auto"><table><thead><tr><th>Expiry</th><th>DTE</th><th>Class</th><th>ATM IV</th><th>FIV</th><th>Total Move</th><th>Event Jump</th><th>Events</th></tr></thead><tbody>${otsRowsHtml}</tbody></table></div></section>` : ''}

  <section>
    <h2>Dashboard Charts (${charts.length})</h2>
    ${scatterRow}
    ${tsRow}
    ${midCharts}
    ${probRow}
    ${ribbonRow}
  </section>

  <details style="margin-top:14px">
    <summary style="cursor:pointer;color:#38bdf8;font-size:12px;font-weight:700">AI-Ready Markdown Brief (Expand / Copy)</summary>
    <pre class="md-box" id="embedded-md-pre">${mdEsc}</pre>
  </details>
</div>
<script type="application/json" id="overvix-report-data">${jsonPayload}</script>
<script>
  document.getElementById('btn-copy-embedded-md').addEventListener('click', function () {
    var txt = document.getElementById('embedded-md-pre').textContent || '';
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(txt);
      this.textContent = 'Copied!';
    }
  });
</script>
</body>
</html>`;
  }

  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let j = 0; j < 8; j++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      t[i] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function dataUrlToBytes(dataUrl) {
    const b64 = String(dataUrl).split(',')[1] || '';
    const bin = atob(b64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return arr;
  }

  function buildZipBlob(entries) {
    const enc = new TextEncoder();
    const localParts = [];
    const centralParts = [];
    let offset = 0;

    entries.forEach((entry) => {
      const nameBytes = enc.encode(entry.name);
      const dataBytes = (entry.bytes instanceof Uint8Array) ? entry.bytes : enc.encode(String(entry.text || ''));
      const crc = crc32(dataBytes);

      const lh = new Uint8Array(30 + nameBytes.length);
      const lv = new DataView(lh.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint16(6, 0x0800, true);
      lv.setUint16(8, 0, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, dataBytes.length, true);
      lv.setUint32(22, dataBytes.length, true);
      lv.setUint16(26, nameBytes.length, true);
      lh.set(nameBytes, 30);

      const ch = new Uint8Array(46 + nameBytes.length);
      const cv = new DataView(ch.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, 0, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, dataBytes.length, true);
      cv.setUint32(24, dataBytes.length, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint32(42, offset, true);
      ch.set(nameBytes, 46);

      localParts.push(lh, dataBytes);
      centralParts.push(ch);
      offset += lh.length + dataBytes.length;
    });

    const cdSize = centralParts.reduce((acc, a) => acc + a.length, 0);
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, entries.length, true);
    ev.setUint16(10, entries.length, true);
    ev.setUint32(12, cdSize, true);
    ev.setUint32(16, offset, true);

    return new Blob([...localParts, ...centralParts, eocd], { type: 'application/zip' });
  }

  function triggerDownload(blobOrText, filename, mimeType) {
    const blob = (blobOrText instanceof Blob) ? blobOrText : new Blob([blobOrText], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  async function copyMarkdown() {
    if (busy) return;
    busy = true;
    try {
      setStatus('Building AI Markdown brief...');
      const snap = collectSnapshot();
      const md = buildMarkdown(snap);
      let copied = false;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        try {
          await navigator.clipboard.writeText(md);
          copied = true;
        } catch (e) {}
      }
      if (!copied) {
        const ta = document.createElement('textarea');
        ta.value = md;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        copied = document.execCommand('copy');
        document.body.removeChild(ta);
      }
      setStatus(copied ? `Copied AI Markdown (${md.length.toLocaleString()} chars)` : 'Clipboard blocked — use Download .md');
      return md;
    } catch (err) {
      setStatus(`Error: ${err.message || err}`, true);
      throw err;
    } finally {
      busy = false;
    }
  }

  async function downloadMarkdown() {
    if (busy) return;
    busy = true;
    try {
      setStatus('Generating Markdown brief...');
      const snap = collectSnapshot();
      const md = buildMarkdown(snap);
      const fname = `${makeFilenameStamp(snap)}.md`;
      triggerDownload(md, fname, 'text/markdown;charset=utf-8');
      setStatus(`Downloaded ${fname}`);
    } catch (err) {
      setStatus(`Error: ${err.message || err}`, true);
    } finally {
      busy = false;
    }
  }

  async function downloadHtml() {
    if (busy) return;
    busy = true;
    try {
      setStatus('Capturing all charts & views...');
      const snap = collectSnapshot();
      const charts = await captureAllCharts(snap.meta.assetPair === 'NDX');
      const md = buildMarkdown(snap);
      const html = buildHtml(snap, charts, md);
      const fname = `${makeFilenameStamp(snap)}.html`;
      triggerDownload(html, fname, 'text/html;charset=utf-8');
      setStatus(`Downloaded ${fname} (${charts.length} charts)`);
    } catch (err) {
      setStatus(`Error: ${err.message || err}`, true);
    } finally {
      busy = false;
    }
  }

  async function downloadZip() {
    if (busy) return;
    busy = true;
    try {
      setStatus('Capturing all charts & packing ZIP...');
      const snap = collectSnapshot();
      const charts = await captureAllCharts(snap.meta.assetPair === 'NDX');
      const md = buildMarkdown(snap);
      const html = buildHtml(snap, charts, md);
      const stamp = makeFilenameStamp(snap);
      const entries = [
        { name: `${stamp}/report.html`, text: html },
        { name: `${stamp}/report.md`, text: md },
        { name: `${stamp}/snapshot.json`, text: JSON.stringify(snap, null, 2) },
        ...charts.map((c) => ({
          name: `${stamp}/charts/${c.file}`,
          bytes: dataUrlToBytes(c.dataUrl),
        })),
      ];
      const zipBlob = buildZipBlob(entries);
      triggerDownload(zipBlob, `${stamp}.zip`, 'application/zip');
      setStatus(`Downloaded ${stamp}.zip (${charts.length} charts)`);
    } catch (err) {
      setStatus(`Error: ${err.message || err}`, true);
    } finally {
      busy = false;
    }
  }

  function init() {
    const btn = document.getElementById('btn-report-menu');
    const pop = document.getElementById('popover-report-menu');
    if (!btn || !pop || btn._reportBound) return;
    btn._reportBound = true;

    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleMenu();
    });
    document.addEventListener('click', (e) => {
      if (menuOpen && !pop.contains(e.target) && e.target !== btn) toggleMenu(false);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && menuOpen) toggleMenu(false);
    });

    const wire = (id, fn) => {
      const el = document.getElementById(id);
      if (el) el.addEventListener('click', () => fn());
    };
    wire('btn-report-html', downloadHtml);
    wire('btn-report-copy-md', copyMarkdown);
    wire('btn-report-download-md', downloadMarkdown);
    wire('btn-report-zip', downloadZip);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  window.OvervixReport = {
    init,
    collectSnapshot,
    buildMarkdown,
    buildHtml,
    downloadHtml,
    copyMarkdown,
    downloadMarkdown,
    downloadZip,
  };
})();
