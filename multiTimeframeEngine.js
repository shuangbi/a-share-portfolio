'use strict';

/**
 * Multi-Timeframe Resonance Matrix Engine (15m / 60m / Daily / Weekly)
 * Pure descriptive state snapshot per timeframe.
 * Never predicts prices, never alters screener weights/scores/ranking, never shows simulated bars.
 */

const MTF_MIN_BARS = 26;
const MTF_DEFAULT_TTL_MS = 120 * 1000;
const MTF_DEFAULT_MAX_ENTRIES = 50;

const MTF_TIMEFRAMES = Object.freeze([
  Object.freeze({ key: '15', period: '15', label: '15分钟', count: 120, derivedFrom: null }),
  Object.freeze({ key: '60', period: '60', label: '60分钟', count: 120, derivedFrom: null }),
  Object.freeze({ key: '101', period: '101', label: '日线', count: 320, derivedFrom: null }),
  Object.freeze({ key: 'weekly', period: 'weekly', label: '周线', count: 320, derivedFrom: '101' })
]);

const MTF_DISCLAIMER = '多周期状态为描述性统计（趋势方向 / RSI6 / MACD 柱 / TD9 计数），非预测或投资推荐，不改变选股权重、评分与排序；周线由日线按 ISO 周（周一为起点）本地聚合；缺失或模拟周期明示 no_data，不以 0 冒充。';

function toFinitePositive(val) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') return null;
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function toFiniteNonNegativeOrZero(val) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') return 0;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function roundTo(val, digits = 2) {
  const r = Number(val.toFixed(digits));
  return Object.is(r, -0) ? 0 : r;
}

function normalizeNowMs(nowOpt) {
  try {
    const raw = typeof nowOpt === 'function' ? nowOpt() : nowOpt;
    if (raw instanceof Date) {
      const t = raw.getTime();
      return Number.isNaN(t) ? Date.now() : t;
    }
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      return raw;
    }
    if (typeof raw === 'string') {
      const t = Date.parse(raw);
      return Number.isNaN(t) ? Date.now() : t;
    }
  } catch {
    // fallback below
  }
  return Date.now();
}

function normalizeAsOf(nowOpt) {
  return new Date(normalizeNowMs(nowOpt)).toISOString();
}

function formatErrorBrief(err) {
  const raw = err?.message || String(err || '未知错误');
  return raw.replace(/\s+/g, ' ').trim().slice(0, 80);
}

function calcEMA(values, period) {
  const out = new Array(values.length);
  if (values.length === 0) return out;
  const k = 2 / (period + 1);
  let ema = values[0];
  out[0] = ema;
  for (let i = 1; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
    out[i] = ema;
  }
  return out;
}

function calcSMAValueAtEnd(values, period) {
  if (values.length < period) return null;
  let sum = 0;
  for (let i = values.length - period; i < values.length; i++) {
    sum += values[i];
  }
  return sum / period;
}

/**
 * Wilder RSI matching signalEngine.calcRSI / chartPro.calcRSI.
 * Double-zero -> 50, gain-only -> 100, loss-only -> 0.
 * Returns final value rounded to 1 decimal place.
 */
function calcLatestRSIWilder(closes, period = 6) {
  if (closes.length <= period) return null;
  let gains = 0;
  let losses = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gains += diff;
    else losses -= diff;
  }
  let avgGain = gains / period;
  let avgLoss = losses / period;
  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const g = diff > 0 ? diff : 0;
    const l = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + g) / period;
    avgLoss = (avgLoss * (period - 1) + l) / period;
  }
  if (avgGain === 0 && avgLoss === 0) return 50;
  if (avgLoss === 0) return 100;
  if (avgGain === 0) return 0;
  return roundTo(100 - 100 / (1 + avgGain / avgLoss), 1);
}

/**
 * MACD histogram = (DIF - DEA) * 2 using EMA12 / EMA26 / EMA9.
 * Matching signalEngine.calcMACD / chartPro.calcMACD.
 */
function calcLatestMACDHist(closes, fast = 12, slow = 26, signal = 9) {
  if (closes.length === 0) return null;
  const emaFast = calcEMA(closes, fast);
  const emaSlow = calcEMA(closes, slow);
  const dif = closes.map((_, i) => emaFast[i] - emaSlow[i]);
  const dea = calcEMA(dif, signal);
  const last = closes.length - 1;
  return roundTo((dif[last] - dea[last]) * 2, 4);
}

/**
 * TD9 Sequential setup matching chartPro.calcTDSetup.
 * Compares close[i] against close[i - 4]; resets to 1 after 9 in the same direction;
 * reverses clear opposite side; equal clears both.
 */
function calcLatestTDSetup(closes) {
  let uCnt = 0;
  let dCnt = 0;
  for (let i = 4; i < closes.length; i++) {
    const c = closes[i];
    const c4 = closes[i - 4];
    if (c > c4) {
      uCnt = uCnt >= 9 ? 1 : uCnt + 1;
      dCnt = 0;
    } else if (c < c4) {
      dCnt = dCnt >= 9 ? 1 : dCnt + 1;
      uCnt = 0;
    } else {
      uCnt = 0;
      dCnt = 0;
    }
  }
  const tdLabel = uCnt > 0 ? `高${uCnt}` : dCnt > 0 ? `低${dCnt}` : '—';
  return { tdUp: uCnt, tdDown: dCnt, tdLabel };
}

function makeEmptyState(barCount, reason) {
  return {
    status: 'no_data',
    trend: null,
    trendLabel: null,
    close: null,
    ma5: null,
    ma20: null,
    rsi6: null,
    macdHist: null,
    macdHistDir: null,
    tdUp: null,
    tdDown: null,
    tdLabel: null,
    barCount,
    reason
  };
}

/**
 * Pure state calculation for a single timeframe.
 */
function computeTimeframeState(bars) {
  if (!Array.isArray(bars)) {
    return makeEmptyState(0, 'K线数据非数组');
  }

  const closes = [];
  for (const bar of bars) {
    if (!bar || typeof bar !== 'object') continue;
    const c = toFinitePositive(bar.close);
    if (c !== null) closes.push(c);
  }

  if (closes.length < MTF_MIN_BARS) {
    return makeEmptyState(closes.length, `有效K线根数不足（需≥${MTF_MIN_BARS}根，当前 ${closes.length} 根）`);
  }

  const lastClose = closes[closes.length - 1];
  const ma5Raw = calcSMAValueAtEnd(closes, 5);
  const ma20Raw = calcSMAValueAtEnd(closes, 20);

  let trend = 'flat';
  let trendLabel = '横盘';
  if (ma5Raw > ma20Raw && lastClose >= ma20Raw) {
    trend = 'up';
    trendLabel = '向上';
  } else if (ma5Raw < ma20Raw && lastClose <= ma20Raw) {
    trend = 'down';
    trendLabel = '向下';
  }

  const rsi6 = calcLatestRSIWilder(closes, 6);
  const macdHist = calcLatestMACDHist(closes, 12, 26, 9);
  const macdHistDir = macdHist > 0 ? 'positive' : macdHist < 0 ? 'negative' : 'zero';
  const { tdUp, tdDown, tdLabel } = calcLatestTDSetup(closes);

  return {
    status: 'ok',
    trend,
    trendLabel,
    close: roundTo(lastClose, 3),
    ma5: roundTo(ma5Raw, 3),
    ma20: roundTo(ma20Raw, 3),
    rsi6,
    macdHist,
    macdHistDir,
    tdUp,
    tdDown,
    tdLabel,
    barCount: closes.length,
    reason: null
  };
}

function parseIsoDateParts(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  const m = s.match(/^(\d{4})[-/](\d{2})[-/](\d{2})(?:$|[\sT])/);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() + 1 !== month ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  const dateStr = `${m[1]}-${m[2]}-${m[3]}`;
  return { year, month, day, dateStr, ts: dt.getTime() };
}

function getIsoWeekKey(year, month, day) {
  const dt = new Date(Date.UTC(year, month - 1, day));
  const dow = dt.getUTCDay() || 7; // 1=Mon .. 7=Sun
  dt.setUTCDate(dt.getUTCDate() + 4 - dow); // ISO week belongs to the year of its Thursday
  const isoYear = dt.getUTCFullYear();
  const yearStart = new Date(Date.UTC(isoYear, 0, 1));
  const isoWeek = Math.ceil((((dt - yearStart) / 86400000) + 1) / 7);
  return `${isoYear}-W${String(isoWeek).padStart(2, '0')}`;
}

/**
 * Aggregate daily OHLCV bars into ISO weekly bars (Monday start).
 * Unparseable dates or malformed close prices are skipped.
 */
function aggregateDailyToWeekly(dailyBars) {
  if (!Array.isArray(dailyBars) || dailyBars.length === 0) return [];

  const valid = [];
  for (let i = 0; i < dailyBars.length; i++) {
    const b = dailyBars[i];
    if (!b || typeof b !== 'object') continue;
    const dateParts = parseIsoDateParts(b.time !== undefined && b.time !== null ? b.time : b.date);
    if (!dateParts) continue;
    const close = toFinitePositive(b.close);
    if (close === null) continue;
    const open = toFinitePositive(b.open) ?? close;
    const rawHigh = toFinitePositive(b.high);
    const rawLow = toFinitePositive(b.low);
    const high = rawHigh !== null ? Math.max(rawHigh, open, close) : Math.max(open, close);
    const low = rawLow !== null ? Math.min(rawLow, open, close) : Math.min(open, close);
    const volume = toFiniteNonNegativeOrZero(b.volume);
    valid.push({
      dateStr: dateParts.dateStr,
      ts: dateParts.ts,
      weekKey: getIsoWeekKey(dateParts.year, dateParts.month, dateParts.day),
      idx: i,
      open,
      close,
      high,
      low,
      volume
    });
  }

  valid.sort((a, b) => (a.ts - b.ts) || (a.idx - b.idx));

  const buckets = new Map();
  for (const b of valid) {
    const cur = buckets.get(b.weekKey);
    if (!cur) {
      buckets.set(b.weekKey, {
        time: b.dateStr,
        open: b.open,
        close: b.close,
        high: b.high,
        low: b.low,
        volume: b.volume
      });
    } else {
      cur.close = b.close;
      cur.high = Math.max(cur.high, b.high);
      cur.low = Math.min(cur.low, b.low);
      cur.volume += b.volume;
      cur.time = b.dateStr;
    }
  }

  return [...buckets.values()];
}

/**
 * Pure descriptive summary across timeframe rows. No composite score, no rating.
 */
function summarizeMatrix(rows) {
  const safeRows = Array.isArray(rows) ? rows : [];
  const total = safeRows.length;
  let up = 0;
  let down = 0;
  let flat = 0;
  let valid = 0;
  const missing = [];

  for (const r of safeRows) {
    if (r && r.status === 'ok') {
      valid += 1;
      if (r.trend === 'up') up += 1;
      else if (r.trend === 'down') down += 1;
      else flat += 1;
    } else {
      missing.push((r && (r.label || r.key)) || '未知周期');
    }
  }

  if (valid === 0) {
    const suffix = missing.length > 0 ? `，缺失：${missing.join('、')}` : '';
    return {
      status: 'no_data',
      up: 0,
      down: 0,
      flat: 0,
      valid: 0,
      total,
      missing,
      summaryText: `四周期数据缺失（有效 0/${total}）${suffix}`
    };
  }

  const missingSuffix = missing.length > 0 ? `，缺失：${missing.join('、')}` : '';
  return {
    status: 'ok',
    up,
    down,
    flat,
    valid,
    total,
    missing,
    summaryText: `四周期方向：${up} 向上 / ${down} 向下 / ${flat} 横盘（有效 ${valid}/${total}${missingSuffix}）`
  };
}

/**
 * LRU + TTL cache with in-flight Promise de-duplication.
 */
function createMatrixCache({
  ttlMs = MTF_DEFAULT_TTL_MS,
  maxEntries = MTF_DEFAULT_MAX_ENTRIES,
  now = () => Date.now()
} = {}) {
  const parsedTtl = Number(ttlMs);
  const safeTtlMs = Number.isFinite(parsedTtl) && parsedTtl >= 0 ? parsedTtl : MTF_DEFAULT_TTL_MS;
  const parsedMax = Number(maxEntries);
  const safeMaxEntries = Number.isFinite(parsedMax) && parsedMax >= 1 ? Math.floor(parsedMax) : MTF_DEFAULT_MAX_ENTRIES;

  const store = new Map();
  const inFlight = new Map();

  function get(key) {
    const entry = store.get(key);
    if (!entry) return null;
    const nowMs = normalizeNowMs(now);
    if ((nowMs - entry.storedAt) >= safeTtlMs) {
      store.delete(key);
      return null;
    }
    // Refresh LRU position
    store.delete(key);
    store.set(key, entry);
    return entry.value;
  }

  function set(key, value) {
    if (store.has(key)) store.delete(key);
    while (store.size >= safeMaxEntries) {
      const oldestKey = store.keys().next().value;
      if (oldestKey === undefined) break;
      store.delete(oldestKey);
    }
    store.set(key, { value, storedAt: normalizeNowMs(now) });
  }

  function getInFlight(key) {
    return inFlight.get(key) || null;
  }

  function setInFlight(key, promise) {
    inFlight.set(key, promise);
  }

  function clearInFlight(key) {
    inFlight.delete(key);
  }

  function clear() {
    store.clear();
    inFlight.clear();
  }

  return {
    get,
    set,
    getInFlight,
    setInFlight,
    clearInFlight,
    clear,
    get size() {
      return store.size;
    }
  };
}

function makeMatrixRow(tf, state, source) {
  return {
    key: tf.key,
    label: tf.label,
    ...state,
    source
  };
}

function buildNoDataMatrix(symbol, asOf, reason) {
  const rows = MTF_TIMEFRAMES.map(tf => makeMatrixRow(tf, makeEmptyState(0, reason), 'no_data'));
  const summary = summarizeMatrix(rows);
  return {
    status: 'no_data',
    symbol,
    rows,
    summary,
    cached: false,
    disclaimer: MTF_DISCLAIMER,
    asOf
  };
}

function evaluateFetchedSeries(tf, fetched, barsOverride = null) {
  if (!fetched || typeof fetched !== 'object') {
    return makeMatrixRow(tf, makeEmptyState(0, '数据缺失（数据源不可用）'), 'no_data');
  }
  const source = typeof fetched.source === 'string' && fetched.source.trim()
    ? fetched.source.trim()
    : 'no_data';

  if (fetched.error) {
    return makeMatrixRow(tf, makeEmptyState(0, `周期拉取失败（${fetched.error}）`), 'no_data');
  }
  if (source === 'sim') {
    return makeMatrixRow(tf, makeEmptyState(0, '数据缺失（数据源不可用）'), 'sim');
  }
  if (source === 'no_data') {
    return makeMatrixRow(tf, makeEmptyState(0, '数据缺失（数据源不可用）'), 'no_data');
  }

  const bars = barsOverride !== null ? barsOverride : fetched.bars;
  const state = computeTimeframeState(bars);
  if (state.status !== 'ok' && tf.key === 'weekly') {
    state.reason = `有效周线根数不足（需≥${MTF_MIN_BARS}周，当前 ${state.barCount} 周）`;
  }
  return makeMatrixRow(tf, state, source);
}

/**
 * Async builder with dependency injection.
 * Fetches only 3 periods ('15', '60', '101'); weekly is aggregated locally from daily bars.
 * Never performs network calls if fetchBars is omitted.
 */
async function buildMultiTimeframeMatrix({ symbol, fetchBars, cache = null, now = () => Date.now() } = {}) {
  const sym = String(symbol || '').trim();
  const asOf = normalizeAsOf(now);

  if (!sym) {
    return buildNoDataMatrix('', asOf, '标的代码为空');
  }

  if (typeof fetchBars !== 'function') {
    return buildNoDataMatrix(sym, asOf, '未注入数据源（fetchBars）');
  }

  const hasCache = Boolean(cache && typeof cache.get === 'function' && typeof cache.set === 'function');
  if (hasCache) {
    const cachedHit = cache.get(sym);
    if (cachedHit) {
      return { ...cachedHit, cached: true };
    }
    const existingFlight = typeof cache.getInFlight === 'function' ? cache.getInFlight(sym) : null;
    if (existingFlight) {
      return existingFlight;
    }
  }

  const work = (async () => {
    const fetchDefs = MTF_TIMEFRAMES.filter(tf => !tf.derivedFrom);
    const resultsMap = new Map();

    await Promise.all(fetchDefs.map(async tf => {
      try {
        const res = await fetchBars(sym, tf.period, tf.count);
        resultsMap.set(tf.key, res && typeof res === 'object' ? res : { bars: [], source: 'no_data' });
      } catch (err) {
        resultsMap.set(tf.key, { bars: [], source: 'no_data', error: formatErrorBrief(err) });
      }
    }));

    const tf15 = MTF_TIMEFRAMES[0];
    const tf60 = MTF_TIMEFRAMES[1];
    const tfDaily = MTF_TIMEFRAMES[2];
    const tfWeekly = MTF_TIMEFRAMES[3];

    const dailyFetched = resultsMap.get('101');
    const dailyUsableForWeekly = Boolean(
      dailyFetched &&
      !dailyFetched.error &&
      dailyFetched.source !== 'sim' &&
      dailyFetched.source !== 'no_data' &&
      Array.isArray(dailyFetched.bars)
    );
    const weeklyBars = dailyUsableForWeekly ? aggregateDailyToWeekly(dailyFetched.bars) : [];

    const rows = [
      evaluateFetchedSeries(tf15, resultsMap.get('15')),
      evaluateFetchedSeries(tf60, resultsMap.get('60')),
      evaluateFetchedSeries(tfDaily, dailyFetched),
      evaluateFetchedSeries(tfWeekly, dailyFetched, weeklyBars)
    ];

    const summary = summarizeMatrix(rows);
    const payload = {
      status: summary.status,
      symbol: sym,
      rows,
      summary,
      cached: false,
      disclaimer: MTF_DISCLAIMER,
      asOf: normalizeAsOf(now)
    };

    if (hasCache) {
      cache.set(sym, payload);
    }
    return payload;
  })();

  if (hasCache && typeof cache.setInFlight === 'function') {
    cache.setInFlight(sym, work);
  }
  try {
    return await work;
  } finally {
    if (hasCache && typeof cache.clearInFlight === 'function') {
      cache.clearInFlight(sym);
    }
  }
}

module.exports = {
  MTF_TIMEFRAMES,
  MTF_DISCLAIMER,
  computeTimeframeState,
  aggregateDailyToWeekly,
  summarizeMatrix,
  createMatrixCache,
  buildMultiTimeframeMatrix
};
