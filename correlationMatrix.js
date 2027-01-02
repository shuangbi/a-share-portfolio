'use strict';

/**
 * 16-Asset Rolling Correlation Matrix (Batch C-1, #47)
 *
 * Descriptive statistics only: computes pairwise complete Pearson correlation
 * from daily simple returns derived from adjacent valid close records in
 * macro-daily-history.json.
 *
 * No prediction, no scoring, no position/trading advice, no simulated fallback data.
 * Pure CommonJS module with zero network calls; store can be injected for unit tests.
 */

const {
  DEFAULT_HISTORY_ASSETS,
  readMacroDailyHistoryStore,
  detectHistoryGaps,
  isValidDateStr,
  normalizeAssetId
} = require('./macroDailyHistory');

const ALLOWED_WINDOWS = Object.freeze([20, 60]);
const DEFAULT_WINDOW = 20;
const EXTREME_DELTA_THRESHOLD = 0.5;
const SIGN_FLIP_MIN_ABS_R = 0.3;
const MAX_EXTREMES = 10;
const MAX_GAPS_DETAIL = 20;
const ZERO_VAR_REL_EPS = 1e-24;
const EXCLUDED_SOURCES = Object.freeze(new Set(['no_data', 'sim', 'init']));
const WINDOW_INT_RE = /^\d+$/;

const CORRELATION_DISCLAIMER = '描述性统计：相关性不等于因果关系；各资产按市场本地交易日配对存在时区非同步性（美股收盘晚于亚洲同日收盘），不得据此做领先/滞后推断；小样本相关系数稳定性有限；本模块不预测、不评分、不构成任何仓位或投资建议。';

const METHODOLOGY_TEMPLATE = Object.freeze({
  returnType: '日简单收益：使用相邻两条可用收盘记录重算 close / prevCloseRecord - 1，收益日期取后一条记录日期；不使用落盘 changePct。',
  alignment: '配对完整样本（pairwise complete）：两资产收益日期取交集，按日期升序排列后截取最近 window 个配对收益。',
  dedupeRule: '同 asset + date 多条可用收盘记录去重时，按输入顺序后到覆盖（保留最后一条）；被替换记录计入 excludedBreakdown.duplicate。',
  zeroVarianceRule: '任一序列零方差时 r 置为 null 并标注 zero_variance，不产生 NaN 或 Infinity。',
  timezoneNote: '日期为各资产市场本地交易日（见 macroDailyHistory 时区口径）。同日配对为约定口径，美股收盘晚于亚洲同日收盘，存在非同步性，不得做领先/滞后推断。',
  us10yNote: 'US10Y 原始序列为收益率水平，其“日收益”表示收益率水平的相对变化（y_t / y_{t-1} - 1），并非债券价格收益。'
});

function roundTo(val, digits) {
  if (!Number.isFinite(val)) return null;
  const r = Number(val.toFixed(digits));
  return Object.is(r, -0) ? 0 : r;
}

function round3(val) {
  return roundTo(val, 3);
}

function getMinSample(window) {
  return Math.max(10, Math.ceil(window / 2));
}

function isDisallowedSource(source) {
  const s = String(source ?? '').trim().toLowerCase();
  return !s || EXCLUDED_SOURCES.has(s);
}

/**
 * Pure validator for GET /api/macro/correlation?window=20|60.
 * Defaults to 20 when window is omitted / empty. Rejects anything other than 20 or 60 with 400.
 */
function validateCorrelationQuery(params = {}) {
  const raw = params && params.window !== undefined && params.window !== null
    ? String(params.window).trim()
    : '';
  if (raw === '') {
    return { ok: true, window: DEFAULT_WINDOW };
  }
  if (!WINDOW_INT_RE.test(raw)) {
    return {
      ok: false,
      statusCode: 400,
      code: 'INVALID_WINDOW',
      error: `window 仅允许 ${ALLOWED_WINDOWS.join(' 或 ')}，收到: ${raw}`,
      allowedWindows: [...ALLOWED_WINDOWS]
    };
  }
  const parsed = Number(raw);
  if (!ALLOWED_WINDOWS.includes(parsed)) {
    return {
      ok: false,
      statusCode: 400,
      code: 'INVALID_WINDOW',
      error: `window 仅允许 ${ALLOWED_WINDOWS.join(' 或 ')}，收到: ${raw}`,
      allowedWindows: [...ALLOWED_WINDOWS]
    };
  }
  return { ok: true, window: parsed };
}

/**
 * Filter raw records for one asset, deduplicate by date (last valid wins),
 * and compute daily simple returns from adjacent valid close records.
 */
function extractAssetReturns(rawRecords) {
  const excludedBreakdown = {
    invalidRecord: 0,
    intraday: 0,
    stale: 0,
    invalidDate: 0,
    invalidPrice: 0,
    invalidSource: 0,
    duplicate: 0
  };

  const byDate = new Map();
  const list = Array.isArray(rawRecords) ? rawRecords : [];

  for (const r of list) {
    if (!r || typeof r !== 'object') {
      excludedBreakdown.invalidRecord += 1;
      continue;
    }
    if (r.kind !== 'close') {
      excludedBreakdown.intraday += 1;
      continue;
    }
    if (Boolean(r.stale)) {
      excludedBreakdown.stale += 1;
      continue;
    }
    const date = typeof r.date === 'string' ? r.date.trim() : '';
    if (!isValidDateStr(date)) {
      excludedBreakdown.invalidDate += 1;
      continue;
    }
    const close = Number(r.close);
    if (!Number.isFinite(close) || close <= 0) {
      excludedBreakdown.invalidPrice += 1;
      continue;
    }
    const source = String(r.source ?? '').trim().toLowerCase();
    if (isDisallowedSource(source)) {
      excludedBreakdown.invalidSource += 1;
      continue;
    }
    if (byDate.has(date)) {
      excludedBreakdown.duplicate += 1;
    }
    byDate.set(date, {
      ...r,
      date,
      close,
      source,
      kind: 'close',
      stale: false
    });
  }

  const validRecords = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  const returns = [];
  const returnsByDate = new Map();

  for (let i = 1; i < validRecords.length; i += 1) {
    const prev = validRecords[i - 1];
    const curr = validRecords[i];
    const ret = curr.close / prev.close - 1;
    if (!Number.isFinite(ret)) continue;
    returns.push({ date: curr.date, value: ret });
    returnsByDate.set(curr.date, ret);
  }

  const excludedCount =
    excludedBreakdown.invalidRecord +
    excludedBreakdown.intraday +
    excludedBreakdown.stale +
    excludedBreakdown.invalidDate +
    excludedBreakdown.invalidPrice +
    excludedBreakdown.invalidSource +
    excludedBreakdown.duplicate;

  const sources = [...new Set(validRecords.map(r => r.source).filter(Boolean))];

  return {
    validRecords,
    returns,
    returnsByDate,
    recordCount: validRecords.length,
    returnCount: returns.length,
    firstDate: validRecords.length > 0 ? validRecords[0].date : null,
    lastDate: validRecords.length > 0 ? validRecords[validRecords.length - 1].date : null,
    firstReturnDate: returns.length > 0 ? returns[0].date : null,
    lastReturnDate: returns.length > 0 ? returns[returns.length - 1].date : null,
    sources,
    excludedCount,
    excludedBreakdown
  };
}

/**
 * Standard Pearson correlation clamped to [-1, 1], rounded to 3 decimal places.
 * Returns { r: null, status: 'zero_variance' } on constant / zero-variance inputs.
 */
function computePearson(xs, ys) {
  if (!Array.isArray(xs) || !Array.isArray(ys) || xs.length !== ys.length || xs.length === 0) {
    return { r: null, status: 'no_data' };
  }
  const n = xs.length;
  let xConst = true;
  let yConst = true;
  let sumX = 0;
  let sumY = 0;

  for (let i = 0; i < n; i += 1) {
    const x = xs[i];
    const y = ys[i];
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return { r: null, status: 'no_data' };
    }
    if (i > 0 && x !== xs[0]) xConst = false;
    if (i > 0 && y !== ys[0]) yConst = false;
    sumX += x;
    sumY += y;
  }

  if (xConst || yConst) {
    return { r: null, status: 'zero_variance' };
  }

  const meanX = sumX / n;
  const meanY = sumY / n;
  let cov = 0;
  let varX = 0;
  let varY = 0;

  for (let i = 0; i < n; i += 1) {
    const dx = xs[i] - meanX;
    const dy = ys[i] - meanY;
    cov += dx * dy;
    varX += dx * dx;
    varY += dy * dy;
  }

  const xEps = ZERO_VAR_REL_EPS * Math.max(1, meanX * meanX);
  const yEps = ZERO_VAR_REL_EPS * Math.max(1, meanY * meanY);
  if (!(varX > xEps) || !(varY > yEps)) {
    return { r: null, status: 'zero_variance' };
  }

  const denom = Math.sqrt(varX * varY);
  if (!(denom > 0) || !Number.isFinite(denom)) {
    return { r: null, status: 'zero_variance' };
  }

  const rawR = cov / denom;
  if (!Number.isFinite(rawR)) {
    return { r: null, status: 'zero_variance' };
  }

  const clamped = Math.max(-1, Math.min(1, rawR));
  return { r: round3(clamped), status: 'ok' };
}

function getCommonSortedDates(mapA, mapB) {
  const smaller = mapA.size <= mapB.size ? mapA : mapB;
  const larger = mapA.size <= mapB.size ? mapB : mapA;
  const dates = [];
  for (const date of smaller.keys()) {
    if (larger.has(date)) dates.push(date);
  }
  dates.sort((a, b) => a.localeCompare(b));
  return dates;
}

function computeWindowCorrelation(dates, mapA, mapB, minSample) {
  const n = dates.length;
  if (n === 0) {
    return { r: null, status: 'no_data', n: 0, startDate: null, endDate: null };
  }
  const startDate = dates[0];
  const endDate = dates[n - 1];
  if (n < minSample) {
    return { r: null, status: 'insufficient_data', n, startDate, endDate };
  }
  const xs = new Array(n);
  const ys = new Array(n);
  for (let i = 0; i < n; i += 1) {
    const d = dates[i];
    xs[i] = mapA.get(d);
    ys[i] = mapB.get(d);
  }
  const res = computePearson(xs, ys);
  return { r: res.r, status: res.status, n, startDate, endDate };
}

function evaluateFlags(r, rPrior, delta) {
  const flags = [];
  if (delta !== null && Math.abs(delta) >= EXTREME_DELTA_THRESHOLD) {
    flags.push('large_change');
  }
  if (
    r !== null &&
    rPrior !== null &&
    Math.abs(r) >= SIGN_FLIP_MIN_ABS_R &&
    Math.abs(rPrior) >= SIGN_FLIP_MIN_ABS_R &&
    ((r > 0 && rPrior < 0) || (r < 0 && rPrior > 0))
  ) {
    flags.push('sign_flip');
  }
  return flags;
}

/**
 * Build the 16-asset rolling correlation matrix payload.
 * Pure with respect to network and filesystem when `options.store` is provided.
 */
function buildCorrelationMatrix(options = {}) {
  const rawWindow = options.window !== undefined && options.window !== null
    ? options.window
    : DEFAULT_WINDOW;
  const validation = validateCorrelationQuery({ window: rawWindow });
  if (!validation.ok) {
    const err = new Error(validation.error);
    err.code = validation.code;
    err.statusCode = validation.statusCode;
    throw err;
  }

  const window = validation.window;
  const minSample = getMinSample(window);
  const store = options.store ? options.store : readMacroDailyHistoryStore();
  const recordsMap = store && typeof store.records === 'object' && store.records !== null
    ? store.records
    : {};
  const endDate = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const generatedAt = endDate.toISOString();
  const calendarOverrides = options.calendarOverrides;

  // Fixed order matching DEFAULT_HISTORY_ASSETS (never duplicated).
  const assetDefs = Array.isArray(options.assets) && options.assets.length > 0
    ? options.assets
    : DEFAULT_HISTORY_ASSETS;

  const seriesByAsset = [];
  const assets = [];

  for (const def of assetDefs) {
    const id = normalizeAssetId(def.id);
    const rawList = Array.isArray(recordsMap[id]) ? recordsMap[id] : [];
    const extracted = extractAssetReturns(rawList);
    const gapInfo = detectHistoryGaps(id, extracted.validRecords, window, endDate, calendarOverrides);
    const truncatedGaps = gapInfo.gaps.length > MAX_GAPS_DETAIL
      ? gapInfo.gaps.slice(-MAX_GAPS_DETAIL)
      : gapInfo.gaps;

    seriesByAsset.push(extracted);
    assets.push({
      id,
      name: def.name || id,
      category: def.category || '',
      unit: def.unit || '',
      recordCount: extracted.recordCount,
      returnCount: extracted.returnCount,
      firstDate: extracted.firstDate,
      lastDate: extracted.lastDate,
      firstReturnDate: extracted.firstReturnDate,
      lastReturnDate: extracted.lastReturnDate,
      sources: extracted.sources,
      gapCount: gapInfo.gapCount,
      gaps: truncatedGaps,
      gapsTruncated: gapInfo.gaps.length > MAX_GAPS_DETAIL,
      gapNote: gapInfo.gapNote,
      excludedCount: extracted.excludedCount,
      excludedBreakdown: extracted.excludedBreakdown
    });
  }

  const size = assets.length;
  const matrix = Array.from({ length: size }, () => new Array(size).fill(null));
  const sampleMatrix = Array.from({ length: size }, () => new Array(size).fill(0));
  const statusMatrix = Array.from({ length: size }, () => new Array(size).fill('no_data'));
  const dateRangeMatrix = Array.from({ length: size }, () => new Array(size).fill(null));
  const deltaMatrix = Array.from({ length: size }, () => new Array(size).fill(null));
  const priorSampleMatrix = Array.from({ length: size }, () => new Array(size).fill(0));
  const priorStatusMatrix = Array.from({ length: size }, () => new Array(size).fill('not_applicable'));

  const extremeCandidates = [];
  const totalOffDiagPairs = (size * (size - 1)) / 2;
  let computedOffDiagPairs = 0;
  let insufficientOffDiagPairs = 0;
  let zeroVarianceOffDiagPairs = 0;
  let noDataOffDiagPairs = 0;
  let priorComparablePairs = 0;
  let priorInsufficientPairs = 0;
  let flaggedExtremePairs = 0;

  for (let i = 0; i < size; i += 1) {
    const serA = seriesByAsset[i];
    // Diagonal follows the exact same sample & variance rules.
    const diagDates = serA.returns.map(pt => pt.date);
    const diagWindowDates = diagDates.slice(-window);
    const diagRes = computeWindowCorrelation(diagWindowDates, serA.returnsByDate, serA.returnsByDate, minSample);
    matrix[i][i] = diagRes.r;
    sampleMatrix[i][i] = diagRes.n;
    statusMatrix[i][i] = diagRes.status;
    dateRangeMatrix[i][i] = diagRes.startDate && diagRes.endDate
      ? { startDate: diagRes.startDate, endDate: diagRes.endDate }
      : null;
    deltaMatrix[i][i] = null;
    priorSampleMatrix[i][i] = 0;
    priorStatusMatrix[i][i] = 'not_applicable';

    for (let j = i + 1; j < size; j += 1) {
      const serB = seriesByAsset[j];
      const commonDates = getCommonSortedDates(serA.returnsByDate, serB.returnsByDate);
      const curDates = commonDates.slice(-window);
      const curRes = computeWindowCorrelation(curDates, serA.returnsByDate, serB.returnsByDate, minSample);

      const curRange = curRes.startDate && curRes.endDate
        ? { startDate: curRes.startDate, endDate: curRes.endDate }
        : null;

      matrix[i][j] = curRes.r;
      matrix[j][i] = curRes.r;
      sampleMatrix[i][j] = curRes.n;
      sampleMatrix[j][i] = curRes.n;
      statusMatrix[i][j] = curRes.status;
      statusMatrix[j][i] = curRes.status;
      dateRangeMatrix[i][j] = curRange;
      dateRangeMatrix[j][i] = curRange;

      if (curRes.status === 'ok') {
        computedOffDiagPairs += 1;
      } else if (curRes.status === 'insufficient_data') {
        insufficientOffDiagPairs += 1;
      } else if (curRes.status === 'zero_variance') {
        zeroVarianceOffDiagPairs += 1;
      } else {
        noDataOffDiagPairs += 1;
      }

      // Immediately preceding non-overlapping same-length window
      const priorEnd = Math.max(0, commonDates.length - window);
      const priorStart = Math.max(0, priorEnd - window);
      const priorDates = commonDates.slice(priorStart, priorEnd);
      priorSampleMatrix[i][j] = priorDates.length;
      priorSampleMatrix[j][i] = priorDates.length;

      if (curRes.r === null) {
        priorStatusMatrix[i][j] = 'not_applicable';
        priorStatusMatrix[j][i] = 'not_applicable';
        continue;
      }

      if (priorDates.length < minSample) {
        priorStatusMatrix[i][j] = 'prior_insufficient_data';
        priorStatusMatrix[j][i] = 'prior_insufficient_data';
        priorInsufficientPairs += 1;
        continue;
      }

      const priorRes = computeWindowCorrelation(priorDates, serA.returnsByDate, serB.returnsByDate, minSample);
      if (priorRes.r === null) {
        const pStatus = priorRes.status === 'zero_variance' ? 'zero_variance' : 'prior_insufficient_data';
        priorStatusMatrix[i][j] = pStatus;
        priorStatusMatrix[j][i] = pStatus;
        if (pStatus === 'prior_insufficient_data') priorInsufficientPairs += 1;
        continue;
      }

      const delta = round3(curRes.r - priorRes.r);
      const flags = evaluateFlags(curRes.r, priorRes.r, delta);
      if (flags.length > 0) flaggedExtremePairs += 1;

      deltaMatrix[i][j] = delta;
      deltaMatrix[j][i] = delta;
      priorStatusMatrix[i][j] = 'ok';
      priorStatusMatrix[j][i] = 'ok';
      priorComparablePairs += 1;

      extremeCandidates.push({
        a: assets[i].id,
        b: assets[j].id,
        aName: assets[i].name,
        bName: assets[j].name,
        r: curRes.r,
        rPrior: priorRes.r,
        delta,
        n: curRes.n,
        nPrior: priorRes.n,
        startDate: curRes.startDate,
        endDate: curRes.endDate,
        priorStartDate: priorRes.startDate,
        priorEndDate: priorRes.endDate,
        flags
      });
    }
  }

  extremeCandidates.sort((x, y) => {
    const diff = Math.abs(y.delta) - Math.abs(x.delta);
    if (diff !== 0) return diff;
    if (x.a !== y.a) return x.a.localeCompare(y.a);
    return x.b.localeCompare(y.b);
  });
  const extremes = extremeCandidates.slice(0, MAX_EXTREMES);

  let status = 'no_data';
  if (computedOffDiagPairs === 0) {
    status = 'no_data';
  } else if (totalOffDiagPairs > 0 && computedOffDiagPairs === totalOffDiagPairs) {
    status = 'ok';
  } else {
    status = 'partial';
  }

  let priorStatus = 'prior_insufficient_data';
  if (priorComparablePairs === 0) {
    priorStatus = 'prior_insufficient_data';
  } else if (totalOffDiagPairs > 0 && priorComparablePairs === totalOffDiagPairs) {
    priorStatus = 'ok';
  } else {
    priorStatus = 'partial';
  }

  return {
    status,
    window,
    allowedWindows: [...ALLOWED_WINDOWS],
    minSample,
    generatedAt,
    updatedAt: store && store.updatedAt ? store.updatedAt : null,
    methodology: {
      ...METHODOLOGY_TEMPLATE,
      minSampleRule: `n >= max(10, ceil(window / 2))；当前窗口 ${window} 日最小样本门槛为 ${minSample} 个配对收益。`,
      priorWindow: `与紧邻的前一个不重叠同长窗口（最多 ${window} 个配对收益，同样需满足最小样本 >= ${minSample}）比较 delta = r - rPrior；|delta| >= ${EXTREME_DELTA_THRESHOLD} 标 large_change，两窗 |r| >= ${SIGN_FLIP_MIN_ABS_R} 且符号翻转标 sign_flip。`
    },
    summary: {
      assetCount: size,
      totalPairs: totalOffDiagPairs,
      computedPairs: computedOffDiagPairs,
      insufficientPairs: insufficientOffDiagPairs,
      zeroVariancePairs: zeroVarianceOffDiagPairs,
      noDataPairs: noDataOffDiagPairs,
      priorComparablePairs,
      priorInsufficientPairs,
      flaggedExtremePairs,
      priorStatus
    },
    priorStatus,
    assets,
    matrix,
    sampleMatrix,
    statusMatrix,
    dateRangeMatrix,
    deltaMatrix,
    priorSampleMatrix,
    priorStatusMatrix,
    extremes,
    disclaimer: CORRELATION_DISCLAIMER
  };
}

/**
 * Read-only query handler backing GET /api/macro/correlation?window=20|60.
 * Returns { ok, statusCode, body } matching queryMacroDailyHistory style.
 */
function queryMacroCorrelation(params = {}, options = {}) {
  const validation = validateCorrelationQuery(params);
  if (!validation.ok) {
    return {
      ok: false,
      statusCode: validation.statusCode,
      body: {
        error: validation.error,
        code: validation.code,
        allowedWindows: validation.allowedWindows
      }
    };
  }

  const body = buildCorrelationMatrix({
    window: validation.window,
    store: options.store,
    now: options.now,
    assets: options.assets,
    calendarOverrides: options.calendarOverrides
  });

  return {
    ok: true,
    statusCode: 200,
    body
  };
}

module.exports = {
  ALLOWED_WINDOWS,
  DEFAULT_WINDOW,
  EXTREME_DELTA_THRESHOLD,
  SIGN_FLIP_MIN_ABS_R,
  MAX_EXTREMES,
  MAX_GAPS_DETAIL,
  CORRELATION_DISCLAIMER,
  getMinSample,
  validateCorrelationQuery,
  extractAssetReturns,
  computePearson,
  buildCorrelationMatrix,
  queryMacroCorrelation
};
