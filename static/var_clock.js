/* Unified Variance-Weighted Time (Var-T) Clock & BSM Helpers for Overvix */
(function () {
  'use strict';

  const W_RTH = 0.70;
  const W_ON = 0.30;
  const W_OFF = 0.08;
  const W_HALF = W_ON + 0.50 * W_RTH; // 0.65
  const EFF_DAYS_PER_YEAR = 252.0 + 113.25 * W_OFF; // 261.06
  const MIN_VAR_DAYS = 0.02;

  const MS_PER_HOUR = 3600000;
  const MS_PER_DAY = 86400000;

  const _holidayCache = new Map();

  function _pad2(n) {
    return String(n).padStart(2, '0');
  }

  function _isoFromYmd(y, m, d) {
    return `${y}-${_pad2(m)}-${_pad2(d)}`;
  }

  function _isoFromUtcDate(dt) {
    return _isoFromYmd(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
  }

  function _easterSundayUtc(year) {
    const a = year % 19;
    const b = Math.floor(year / 100);
    const c = year % 100;
    const d = Math.floor(b / 4);
    const e = b % 4;
    const f = Math.floor((b + 8) / 25);
    const g = Math.floor((b - f + 1) / 3);
    const h = (19 * a + b - d - g + 15) % 30;
    const i = Math.floor(c / 4);
    const k = c % 4;
    const l = (32 + 2 * e + 2 * i - h - k) % 7;
    const m = Math.floor((a + 11 * h + 22 * l) / 451);
    const month = Math.floor((h + l - 7 * m + 114) / 31);
    const day = ((h + l - 7 * m + 114) % 31) + 1;
    return new Date(Date.UTC(year, month - 1, day));
  }

  function _observedHolidayUtc(year, month, day) {
    const dt = new Date(Date.UTC(year, month - 1, day));
    const wd = dt.getUTCDay();
    if (wd === 6) return new Date(Date.UTC(year, month - 1, day - 1));
    if (wd === 0) return new Date(Date.UTC(year, month - 1, day + 1));
    return dt;
  }

  function _nthWeekdayUtc(year, month, weekday, n) {
    const first = new Date(Date.UTC(year, month - 1, 1));
    const offset = (weekday - first.getUTCDay() + 7) % 7;
    return new Date(Date.UTC(year, month - 1, 1 + offset + 7 * (n - 1)));
  }

  function _lastWeekdayUtc(year, month, weekday) {
    const last = new Date(Date.UTC(year, month, 0));
    const offset = (last.getUTCDay() - weekday + 7) % 7;
    return new Date(Date.UTC(year, month, 0 - offset));
  }

  function usNyseHolidays(year) {
    const yr = parseInt(year, 10);
    if (_holidayCache.has(yr)) return _holidayCache.get(yr);

    const holidays = new Set();
    const nyd = _observedHolidayUtc(yr, 1, 1);
    if (nyd.getUTCFullYear() === yr) holidays.add(_isoFromUtcDate(nyd));
    const nextNyd = _observedHolidayUtc(yr + 1, 1, 1);
    if (nextNyd.getUTCFullYear() === yr) holidays.add(_isoFromUtcDate(nextNyd));

    if (yr >= 1998) holidays.add(_isoFromUtcDate(_nthWeekdayUtc(yr, 1, 1, 3))); // MLK Jr. Day
    holidays.add(_isoFromUtcDate(_nthWeekdayUtc(yr, 2, 1, 3))); // Presidents' Day

    const easter = _easterSundayUtc(yr);
    const goodFri = new Date(easter.getTime() - 2 * MS_PER_DAY);
    holidays.add(_isoFromUtcDate(goodFri));

    holidays.add(_isoFromUtcDate(_lastWeekdayUtc(yr, 5, 1))); // Memorial Day
    if (yr >= 2022) holidays.add(_isoFromUtcDate(_observedHolidayUtc(yr, 6, 19))); // Juneteenth
    holidays.add(_isoFromUtcDate(_observedHolidayUtc(yr, 7, 4))); // Independence Day
    holidays.add(_isoFromUtcDate(_nthWeekdayUtc(yr, 9, 1, 1))); // Labor Day
    holidays.add(_isoFromUtcDate(_nthWeekdayUtc(yr, 11, 4, 4))); // Thanksgiving
    holidays.add(_isoFromUtcDate(_observedHolidayUtc(yr, 12, 25))); // Christmas

    _holidayCache.set(yr, holidays);
    return holidays;
  }

  function isNyseTradingDay(y, m, d) {
    const dt = new Date(Date.UTC(y, m - 1, d));
    const wd = dt.getUTCDay();
    if (wd === 0 || wd === 6) return false;
    return !usNyseHolidays(y).has(_isoFromYmd(y, m, d));
  }

  function isNyseHalfDay(y, m, d) {
    if (!isNyseTradingDay(y, m, d)) return false;
    if (m === 12 && d === 24) return true;
    const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    if (m === 11 && wd === 5 && d >= 23 && d <= 29) return true;
    if (m === 7 && d === 3) return true;
    return false;
  }

  const _etFormatter = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });

  function utcMsToEtPseudoMs(utcMs) {
    if (!Number.isFinite(utcMs)) return null;
    const parts = _etFormatter.formatToParts(new Date(utcMs));
    const map = {};
    for (let i = 0; i < parts.length; i++) {
      map[parts[i].type] = parts[i].value;
    }
    return Date.UTC(
      parseInt(map.year, 10),
      parseInt(map.month, 10) - 1,
      parseInt(map.day, 10),
      parseInt(map.hour, 10) % 24,
      parseInt(map.minute, 10),
      parseInt(map.second, 10)
    );
  }

  function nowEtPseudoMs() {
    return utcMsToEtPseudoMs(Date.now());
  }

  function parseIsoDateParts(isoDate) {
    const clean = String(isoDate || '').replace(/-/g, '').slice(0, 8);
    if (!/^\d{8}$/.test(clean)) return null;
    const y = parseInt(clean.slice(0, 4), 10);
    const m = parseInt(clean.slice(4, 6), 10);
    const d = parseInt(clean.slice(6, 8), 10);
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== m || dt.getUTCDate() !== d) {
      return null;
    }
    return { y, m, d };
  }

  function getExpiryCloseEtMs(isoDate, settlement) {
    const p = parseIsoDateParts(isoDate);
    if (!p) return null;
    const isAm = String(settlement || '').toUpperCase() === 'AM';
    if (isAm) {
      return Date.UTC(p.y, p.m - 1, p.d, 9, 30, 0);
    }
    const closeHour = isNyseHalfDay(p.y, p.m, p.d) ? 13 : 16;
    return Date.UTC(p.y, p.m - 1, p.d, closeHour, 0, 0);
  }

  function computeCalDaysToExpiry(etMs, isoDate, settlement) {
    const closeMs = getExpiryCloseEtMs(isoDate, settlement);
    if (closeMs === null || !Number.isFinite(etMs)) return 0;
    return Math.max(0, (closeMs - etMs) / MS_PER_DAY);
  }

  function _segmentOverlapFraction(a0, a1, b0, b1) {
    const lo = Math.max(a0, b0);
    const hi = Math.min(a1, b1);
    if (hi <= lo || b1 <= b0) return 0;
    return (hi - lo) / (b1 - b0);
  }

  function computeVarDaysBetween(startEtMs, endEtMs) {
    if (!Number.isFinite(startEtMs) || !Number.isFinite(endEtMs) || endEtMs <= startEtMs) {
      return 0;
    }

    const sDate = new Date(startEtMs);
    let curDayUtcMs = Date.UTC(sDate.getUTCFullYear(), sDate.getUTCMonth(), sDate.getUTCDate());
    if (sDate.getUTCHours() >= 16) {
      curDayUtcMs += MS_PER_DAY;
    }

    let total = 0;
    let safety = 0;
    while (safety < 4000) {
      safety += 1;
      const bucketEnd = curDayUtcMs + 16 * MS_PER_HOUR;
      const bucketStart = bucketEnd - MS_PER_DAY;
      if (bucketStart >= endEtMs) break;

      const d = new Date(curDayUtcMs);
      const y = d.getUTCFullYear();
      const m = d.getUTCMonth() + 1;
      const day = d.getUTCDate();

      if (isNyseTradingDay(y, m, day)) {
        const rthOpen = curDayUtcMs + 9 * MS_PER_HOUR + 30 * 60000;
        const isHalf = isNyseHalfDay(y, m, day);
        const rthClose = isHalf ? (curDayUtcMs + 13 * MS_PER_HOUR) : bucketEnd;
        const rthWeight = isHalf ? (0.5 * W_RTH) : W_RTH;

        total += W_ON * _segmentOverlapFraction(startEtMs, endEtMs, bucketStart, rthOpen);
        total += rthWeight * _segmentOverlapFraction(startEtMs, endEtMs, rthOpen, rthClose);
      } else {
        total += W_OFF * _segmentOverlapFraction(startEtMs, endEtMs, bucketStart, bucketEnd);
      }

      curDayUtcMs += MS_PER_DAY;
    }

    return Math.max(0, total);
  }

  function computeVarDaysToExpiry(etMs, isoDate, settlement) {
    const closeMs = getExpiryCloseEtMs(isoDate, settlement);
    if (closeMs === null || !Number.isFinite(etMs)) return null;
    if (etMs >= closeMs) return 0;
    return computeVarDaysBetween(etMs, closeMs);
  }

  function computeVarTimeYears(etMs, isoDate, settlement) {
    const vd = computeVarDaysToExpiry(etMs, isoDate, settlement);
    if (vd === null) return null;
    return vd / EFF_DAYS_PER_YEAR;
  }

  function calIvToVarIv(calIvPct, tCalYears, tVarYears) {
    if (!(tCalYears > 1e-10) || !(tVarYears > 1e-10)) return calIvPct;
    return calIvPct * Math.sqrt(tCalYears / tVarYears);
  }

  function varIvToCalIv(varIvPct, tCalYears, tVarYears) {
    if (!(tCalYears > 1e-10) || !(tVarYears > 1e-10)) return varIvPct;
    return varIvPct * Math.sqrt(tVarYears / tCalYears);
  }

  function classifyEtTimestamp(etMs) {
    if (!Number.isFinite(etMs)) return 'CLOSED';
    const d = new Date(etMs);
    const y = d.getUTCFullYear();
    const m = d.getUTCMonth() + 1;
    const day = d.getUTCDate();
    const wd = d.getUTCDay();
    const mins = d.getUTCHours() * 60 + d.getUTCMinutes();

    if (wd === 0 || wd === 6) return 'WKND';
    if (!isNyseTradingDay(y, m, day)) return 'HOL';

    const closeMins = isNyseHalfDay(y, m, day) ? 13 * 60 : 16 * 60;
    if (mins >= 9 * 60 + 30 && mins < closeMins) return 'RTH';
    return 'O/N';
  }

  const _WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  function formatEtTimestamp(etMs, opts = {}) {
    if (!Number.isFinite(etMs)) return '--';
    const d = new Date(etMs);
    const wd = _WEEKDAYS[d.getUTCDay()];
    const mm = _pad2(d.getUTCMonth() + 1);
    const dd = _pad2(d.getUTCDate());
    const hh = _pad2(d.getUTCHours());
    const min = _pad2(d.getUTCMinutes());
    if (opts.shortDay) return `${wd} ${hh}:${min}`;
    if (opts.compact) return `${mm}-${dd} ${hh}:${min}`;
    return `${wd} ${mm}-${dd} ${hh}:${min} ET`;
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

    let price;
    let delta;
    let thetaAnnual;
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

  function bsmVar(S, K, T_cal, T_var, r, q, sigma_var, type) {
    if (T_cal <= 1e-8 || T_var <= 1e-8) {
      const intrinsic = type === 'call' ? Math.max(0, S - K) : Math.max(0, K - S);
      let delta = 0;
      if (type === 'call') delta = S > K ? 1 : (S === K ? 0.5 : 0);
      else delta = S < K ? -1 : (S === K ? -0.5 : 0);
      return { price: intrinsic, delta, gamma: 0, theta: 0, vega: 0, vanna: 0 };
    }
    const vol = Math.max(1e-4, sigma_var);
    const sqrtTVar = Math.sqrt(T_var);
    const totalVar = vol * vol * T_var;
    const totalStd = vol * sqrtTVar;
    const d1 = (Math.log(S / K) + (r - q) * T_cal + 0.5 * totalVar) / totalStd;
    const d2 = d1 - totalStd;
    const discQ = Math.exp(-q * T_cal);
    const discR = Math.exp(-r * T_cal);
    const pdfD1 = normPDF(d1);

    let price;
    let delta;
    let carryAnnual;
    if (type === 'call') {
      price = S * discQ * normCDF(d1) - K * discR * normCDF(d2);
      delta = discQ * normCDF(d1);
      carryAnnual = -r * K * discR * normCDF(d2) + q * S * discQ * normCDF(d1);
    } else {
      price = K * discR * normCDF(-d2) - S * discQ * normCDF(-d1);
      delta = discQ * (normCDF(d1) - 1);
      carryAnnual = r * K * discR * normCDF(-d2) - q * S * discQ * normCDF(-d1);
    }

    const gamma = (discQ * pdfD1) / (S * totalStd);
    const vega = (S * discQ * pdfD1 * sqrtTVar) / 100;
    const thetaVolPerVarDay = -(S * discQ * pdfD1 * vol) / (2 * sqrtTVar * EFF_DAYS_PER_YEAR);
    const theta = thetaVolPerVarDay + carryAnnual / 365;
    const vanna = (-discQ * pdfD1 * d2 / vol) / 100;
    return { price: Math.max(0, price), delta, gamma, theta, vega, vanna };
  }

  function impliedVolVar(targetPrice, S, K, T_cal, T_var, r, q, type, fallbackPct = null) {
    if (!(S > 0) || !(K > 0) || !(T_cal > 1e-8) || !(T_var > 1e-8) || typeof targetPrice !== 'number' || !isFinite(targetPrice) || targetPrice <= 0) {
      return fallbackPct;
    }
    let lo = 1e-4;
    let hi = 5.0;
    const pxLo = bsmVar(S, K, T_cal, T_var, r, q, lo, type).price;
    if (targetPrice <= pxLo + 1e-6) return lo * 100.0;
    const pxHi = bsmVar(S, K, T_cal, T_var, r, q, hi, type).price;
    if (targetPrice >= pxHi - 1e-6) return hi * 100.0;

    let vol = (typeof fallbackPct === 'number' && isFinite(fallbackPct) && fallbackPct > 0.05 && fallbackPct < 450)
      ? (fallbackPct / 100.0)
      : 0.25;
    if (vol <= lo || vol >= hi) vol = 0.5 * (lo + hi);

    for (let iter = 0; iter < 40; iter++) {
      const res = bsmVar(S, K, T_cal, T_var, r, q, vol, type);
      const diff = res.price - targetPrice;
      if (Math.abs(diff) < 1e-6) break;
      if (diff > 0) hi = Math.min(hi, vol);
      else lo = Math.max(lo, vol);
      const vegaUnit = res.vega * 100.0;
      if (vegaUnit > 1e-7) {
        const next = vol - diff / vegaUnit;
        vol = (next > lo && next < hi) ? next : 0.5 * (lo + hi);
      } else {
        vol = 0.5 * (lo + hi);
      }
    }
    return vol * 100.0;
  }

  window.OvervixVarClock = {
    W_RTH,
    W_ON,
    W_OFF,
    W_HALF,
    EFF_DAYS_PER_YEAR,
    MIN_VAR_DAYS,
    usNyseHolidays,
    isNyseTradingDay,
    isNyseHalfDay,
    utcMsToEtPseudoMs,
    nowEtPseudoMs,
    parseIsoDateParts,
    getExpiryCloseEtMs,
    computeCalDaysToExpiry,
    computeVarDaysBetween,
    computeVarDaysToExpiry,
    computeVarTimeYears,
    calIvToVarIv,
    varIvToCalIv,
    classifyEtTimestamp,
    formatEtTimestamp,
    normPDF,
    normCDF,
    bsm,
    bsmVar,
    impliedVolVar,
  };
})();
