/**
 * Overvix Equal-Delta Term Structure & Volatility Ribbon Module (SPX-Only)
 * Visualizes 1D / 9D / 30D / 90D equal-delta IV curves (25Δ Put, ATM, 25Δ Call),
 * 25Δ Risk Reversal skew, and 25Δ Butterfly curvature side-by-side (1/3 each),
 * plus Calendar Spreads across tenors.
 */
(function () {
  'use strict';

  const LIVE_THROTTLE_MS = 900;

  const TENOR_DEFS = [
    { key: 'd1', label: '1D', sub: 'O/N', defaultDte: 1 },
    { key: 'd9', label: '9D', sub: 'Wkly', defaultDte: 9 },
    { key: 'd30', label: '30D', sub: 'Std', defaultDte: 30 },
    { key: 'd90', label: '90D', sub: 'Qtr', defaultDte: 90 },
  ];

  const state = {
    initialized: false,
    xScaleMode: 'cat', // 'cat' | 'sqrt'
    rrMetric: 'raw', // 'raw' | 'norm'
    show10dWings: false,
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
  };

  const els = {};

  function cacheDom() {
    const ids = [
      'card-panel-eq-ribbon',
      'eq-ribbon-status-pill',
      'eq-ribbon-iv-meta',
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
      'btn-ribbon-toggle-10d',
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

  function extractSurface(payload, meta) {
    const rr = payload && payload.risk_reversal ? payload.risk_reversal : null;
    const tenorsMap = (rr && rr.tenors) ? rr.tenors : {};
    const rows = [];

    TENOR_DEFS.forEach((def) => {
      const obj = def.key === 'd30' ? rr : tenorsMap[def.key];
      if (!obj) return;
      const putIv = Number(obj.put_iv);
      const atmIv = Number(obj.atm_iv);
      const callIv = Number(obj.call_iv);
      if (!isFinitePos(putIv) || !isFinitePos(atmIv) || !isFinitePos(callIv)) return;

      const dte = isFinitePos(obj.dte)
        ? Number(obj.dte)
        : (def.key === 'd30' && obj.is_constant_maturity ? 30 : def.defaultDte);
      const rawRr = isFiniteNum(obj.raw_rr)
        ? Number(obj.raw_rr)
        : (isFiniteNum(obj.current) ? Number(obj.current) : (putIv - callIv));
      const normRr = isFiniteNum(obj.norm_rr)
        ? Number(obj.norm_rr)
        : (atmIv > 0 ? rawRr / atmIv : null);
      const butterfly = isFiniteNum(obj.butterfly)
        ? Number(obj.butterfly)
        : (0.5 * (putIv + callIv) - atmIv);
      const normBf = isFiniteNum(obj.norm_bf)
        ? Number(obj.norm_bf)
        : (atmIv > 0 ? butterfly / atmIv : null);

      rows.push({
        key: def.key,
        label: def.label,
        sub: def.sub,
        dte,
        expiration: obj.expiration || '',
        isConstant: Boolean(def.key === 'd30' && obj.is_constant_maturity),
        putIv,
        atmIv,
        callIv,
        rawRr,
        normRr,
        butterfly,
        normBf,
        putStrike: isFinitePos(obj.put_strike) ? Number(obj.put_strike) : null,
        atmStrike: isFinitePos(obj.atm_strike) ? Number(obj.atm_strike) : null,
        callStrike: isFinitePos(obj.call_strike) ? Number(obj.call_strike) : null,
        put10Iv: (isFinitePos(obj.put10_iv) && obj.put10_liquid !== false) ? Number(obj.put10_iv) : null,
        call10Iv: (isFinitePos(obj.call10_iv) && obj.call10_liquid !== false) ? Number(obj.call10_iv) : null,
        rawRr10d: isFiniteNum(obj.raw_rr_10d) ? Number(obj.raw_rr_10d) : null,
      });
    });

    const isGth = Boolean(
      meta &&
      meta.isGthEnabled &&
      payload &&
      (payload.session_status === 'GTH_ACTIVE' || payload.session_status === 'OVERNIGHT_ES_ONLY')
    );

    const spreads = [];
    for (let i = 0; i < rows.length - 1; i++) {
      const a = rows[i];
      const b = rows[i + 1];
      spreads.push({
        label: `${a.label}–${b.label}`,
        put: a.putIv - b.putIv,
        atm: a.atmIv - b.atmIv,
        call: a.callIv - b.callIv,
        rr: a.rawRr - b.rawRr,
        bf: a.butterfly - b.butterfly,
      });
    }

    return {
      rows,
      spreads,
      isGth,
      isHistorical: Boolean(meta && meta.isHistorical),
      refSpot: rr && isFinitePos(rr.ref_spot) ? Number(rr.ref_spot) : null,
      refMode: rr && rr.ref_mode ? rr.ref_mode : 'session_close',
    };
  }

  function computeSurfaceSig(surface) {
    const rowSig = surface.rows
      .map((r) => `${r.key}:${r.dte}:${r.putIv.toFixed(2)}:${r.atmIv.toFixed(2)}:${r.callIv.toFixed(2)}:${r.rawRr.toFixed(2)}:${r.butterfly.toFixed(2)}:${r.put10Iv || 0}:${r.call10Iv || 0}`)
      .join('|');
    return `${state.xScaleMode}|${state.rrMetric}|${state.show10dWings ? 1 : 0}|${surface.isGth ? 1 : 0}|${rowSig}`;
  }

  function syncToggleButtons(surface) {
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

    if (els['eq-ribbon-status-pill']) {
      if (surface && surface.rows.length > 0) {
        const tenorStr = surface.rows.map((r) => r.label).join(' / ');
        const prefix = surface.isHistorical ? 'HISTORICAL' : (surface.isGth ? 'GTH SURFACE' : 'LIVE SURFACE');
        els['eq-ribbon-status-pill'].textContent = `${prefix} (${tenorStr})`;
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

    const segs = surface.spreads.map((sp) => (
      `<span class="inline-flex items-center gap-1.5 whitespace-nowrap">` +
      `<span class="text-slate-300 font-bold">${sp.label}:</span> ` +
      `${fmtSpreadMetric('Put', sp.put)} ` +
      `<span class="text-slate-600">|</span> ${fmtSpreadMetric('ATM', sp.atm)} ` +
      `<span class="text-slate-600">|</span> ${fmtSpreadMetric('Call', sp.call)} ` +
      `<span class="text-slate-600">|</span> ${fmtSpreadMetric('RR', sp.rr, 'rr')} ` +
      `<span class="text-slate-600">|</span> ${fmtSpreadMetric('BF', sp.bf, 'bf')}` +
      `</span>`
    ));

    bar.innerHTML =
      `<span class="text-slate-500 font-bold uppercase tracking-wider mr-1">Calendar Spreads:</span>` +
      segs.join('<span class="text-slate-700 mx-1">&bull;</span>');
  }

  function inspectTenorFromRibbon(tenorKey) {
    if (!tenorKey || !window.OvervixProbDist || typeof window.OvervixProbDist.inspectTenor !== 'function') return;
    const now = Date.now();
    if (now - state.lastInspectClickTs < 250) return;
    state.lastInspectClickTs = now;

    const card = els['card-panel-eq-ribbon'];
    if (card && card.classList.contains('chart-card-fullscreen')) {
      const fsBtn = card.querySelector('.btn-chart-fs');
      if (fsBtn) fsBtn.click();
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          window.OvervixProbDist.inspectTenor(tenorKey);
        });
      });
      return;
    }

    window.OvervixProbDist.inspectTenor(tenorKey);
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
          const matchedRow = state.lastRenderedRows.find((r) => r.label.toUpperCase() === m[1]);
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

  function renderCharts(surface) {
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

    const xVals = rows.map((r, i) => (isCat ? i : Math.sqrt(Math.max(1, r.dte))));
    state.lastRenderedRows = rows;
    state.lastRenderedX = xVals;
    const xTickText = rows.map((r) => (
      `<b>${r.label}</b><br><span style="font-size:8.5px;color:#64748b">${r.sub}</span>`
    ));

    const xPad = isCat ? 0.38 : Math.max(0.70, (xVals[xVals.length - 1] - xVals[0]) * 0.11);
    const xRange = [xVals[0] - xPad, xVals[xVals.length - 1] + xPad];

    const putArr = rows.map((r) => r.putIv);
    const atmArr = rows.map((r) => r.atmIv);
    const callArr = rows.map((r) => r.callIv);
    const rrArr = rows.map((r) => (isRawRr ? r.rawRr : (r.normRr !== null ? r.normRr : 0)));
    const bfArr = rows.map((r) => (isRawRr ? r.butterfly : (r.normBf !== null ? r.normBf : 0)));

    // Position ATM labels inside Put..Call gap without colliding with Put (above) or Call (below)
    const atmPositions = rows.map((r, i) => {
      const gapBelow = r.atmIv - r.callIv;
      const gapAbove = r.putIv - r.atmIv;
      if (gapBelow >= 1.3) return 'bottom center';
      if (gapAbove >= 1.3) return 'top center';
      return i === rows.length - 1 ? 'middle left' : 'middle right';
    });

    const customData = rows.map((r) => [
      r.key,
      r.isConstant ? '30D Const' : fmtMaturity(r.expiration, r.dte),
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
    ]);

    const ivHover =
      '<b>%{customdata[1]}</b><br>' +
      '25Δ Put: <b style="color:#fb7185">%{customdata[2]}</b> · ATM: <b style="color:#34d399">%{customdata[3]}</b> · 25Δ Call: <b style="color:#22d3ee">%{customdata[4]}</b><br>' +
      '25Δ RR: <b style="color:#fbbf24">%{customdata[5]}</b> (%{customdata[6]}) · BF: <b style="color:#e879f9">%{customdata[7]}</b><br>' +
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
        marker: { color: '#22d3ee', size: 8, line: { color: '#0b0f19', width: 1.5 } },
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
        marker: { color: '#fb7185', size: 8, line: { color: '#0b0f19', width: 1.5 } },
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
        marker: { color: '#34d399', size: 7, line: { color: '#0b0f19', width: 1.5 } },
        text: atmArr.map((v) => `${v.toFixed(1)}%`),
        textposition: atmPositions,
        textfont: { family: 'monospace', size: 10, color: '#6ee7b7' },
        customdata: customData,
        hoverinfo: 'skip',
      },
    ];

    const yValuesForRange = [...putArr, ...callArr, ...atmArr];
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
        title: { text: 'IV (%)', font: { size: 10.5, color: '#94a3b8' } },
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
      annotations: ivAnnotations,
    };

    bindContainerClick(ivEl);
    Promise.resolve(Plotly.react(ivEl, ivTraces, ivLayout, { responsive: true, displayModeBar: false, scrollZoom: false, doubleClick: false }))
      .then(() => bindPlotClick(ivEl));

    if (els['eq-ribbon-iv-meta']) {
      const dteSummary = rows.map((r) => `${r.label}:${r.dte}d`).join(' · ');
      const spotStr = surface.refSpot ? ` · Ref ${surface.refSpot.toFixed(0)}` : '';
      const ivMetaTxt = `${dteSummary}${spotStr} · ${isCat ? 'Cat' : '√DTE'}`;
      els['eq-ribbon-iv-meta'].textContent = ivMetaTxt;
      els['eq-ribbon-iv-meta'].title = ivMetaTxt;
    }

    // Middle Chart (1/3): 25Δ Risk Reversal Curve
    const rrLabels = rrArr.map((v) => (isRawRr ? fmtSigned(v, 2) : `${v.toFixed(2)}x`));
    const minRr = Math.min(...rrArr);
    const maxRr = Math.max(...rrArr);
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

    const rrTraces = [
      {
        x: xVals,
        y: rrArr,
        name: isRawRr ? '25Δ RR' : 'Norm 25Δ RR',
        type: 'scatter',
        mode: 'lines+markers+text',
        line: { color: '#fbbf24', width: 2.6, shape: 'spline', smoothing: 0.75 },
        fill: 'tozeroy',
        fillcolor: 'rgba(251, 191, 36, 0.14)',
        marker: { color: '#fbbf24', size: 8, line: { color: '#0b0f19', width: 1.5 } },
        text: rrLabels,
        textposition: 'top center',
        textfont: { family: 'monospace', size: 10, color: '#fde68a' },
        customdata: customData,
        hovertemplate:
          '<b>%{customdata[1]}</b><br>' +
          '25Δ RR: <b style="color:#fbbf24">%{customdata[5]}</b> · Norm: <b>%{customdata[6]}</b><br>' +
          'Put %{customdata[2]} / Call %{customdata[4]}<extra></extra>',
      },
    ];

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
      annotations: rrAnnotations,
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
    const minBf = Math.min(...bfArr);
    const maxBf = Math.max(...bfArr);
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

    const bfTraces = [
      {
        x: xVals,
        y: bfArr,
        name: isRawRr ? '25Δ BF' : 'Norm 25Δ BF',
        type: 'scatter',
        mode: 'lines+markers+text',
        line: { color: '#d946ef', width: 2.6, shape: 'spline', smoothing: 0.75 },
        fill: 'tozeroy',
        fillcolor: 'rgba(217, 70, 239, 0.15)',
        marker: { color: '#e879f9', size: 8, line: { color: '#0b0f19', width: 1.5 } },
        text: bfLabels,
        textposition: 'top center',
        textfont: { family: 'monospace', size: 10, color: '#f5d0fe' },
        customdata: customData,
        hovertemplate:
          '<b>%{customdata[1]}</b><br>' +
          '25Δ BF: <b style="color:#e879f9">%{customdata[7]}</b> · Norm: <b>%{customdata[9]}</b><br>' +
          'Put %{customdata[2]} · ATM %{customdata[3]} · Call %{customdata[4]}<br>' +
          'Strikes: %{customdata[8]}<extra></extra>',
      },
    ];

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
      annotations: bfAnnotations,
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

  function renderAll(force = false) {
    if (!state.initialized) return;
    const card = els['card-panel-eq-ribbon'];
    if (!card) return;
    const isNdx = state.assetPair === 'NDX';
    card.classList.toggle('hidden', isNdx);
    if (isNdx) return;

    const surface = extractSurface(state.lastPayload, {
      assetPair: state.assetPair,
      isHistorical: state.isHistorical,
      isGthEnabled: state.isGthEnabled,
    });
    const sig = computeSurfaceSig(surface);
    syncToggleButtons(surface);
    if (!force && sig === state.lastSig) return;
    state.lastSig = sig;
    renderSpreadsBar(surface);
    renderCharts(surface);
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

  function bindEvents() {
    bindContainerClick(els['eq-ribbon-iv-chart']);
    bindContainerClick(els['eq-ribbon-rr-chart']);
    bindContainerClick(els['eq-ribbon-bf-chart']);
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
  }

  function init() {
    if (state.initialized) return;
    cacheDom();
    if (!els['card-panel-eq-ribbon']) return;
    state.initialized = true;
    bindEvents();
    renderAll(true);
  }

  window.OvervixEqRibbon = {
    init,
    updateFromDashboard,
    resize,
    scrollAndFlash,
  };
})();
