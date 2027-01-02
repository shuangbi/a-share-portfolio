'use strict';

/**
 * Lead-Lag Descriptive Statistics, Portfolio Sector Exposure & Macro Incident Review (#48)
 *
 * Strictly descriptive historical statistics:
 *   - NO correlation coefficients (kept separate from #47 correlation matrix).
 *   - NO predictions, rankings by hit rate, or trading/position recommendations.
 *   - NO simulated / fabricated data: sim, no_data, stale, intraday records are excluded and counted.
 *   - Pending target trading days are never replaced by latest prices.
 *   - Sector exposure reuses portfolioRiskEngine.valueHoldings / buildSymbolSectorMap / computeSectorExposure.
 *   - Incident review is purely read-only derived from macroMonitor.readMacroIncidents (no new persistence).
 */

const { normalizeSymbol } = require('./aShareCatalog');
const { isTradingDay: defaultIsTradingDay, getBeijingParts } = require('./tradingCalendar');
const { queryMacroDailyHistory } = require('./macroDailyHistory');
const {
  UNCLASSIFIED_CODE,
  UNCLASSIFIED_NAME,
  buildSymbolSectorMap,
  valueHoldings,
  computeSectorExposure
} = require('./portfolioRiskEngine');
const { loadShenwanSectors } = require('./sectorEngine');
const { readMacroIncidents } = require('./macroMonitor');
const { readPortfolio } = require('./portfolioStore');

const INDEX_SYMBOL = 'sh000001';
const INDEX_NAME = '上证指数';
const KLINE_PERIOD = '101';
const KLINE_COUNT = 120;
const MIN_INDEX_BARS = 10;
const MIN_CONSTITUENT_BARS = 2;
const MIN_SECTOR_CONSTITUENTS_PER_DAY = 3;
const MAX_SECTOR_CONSTITUENTS = 8;
const MAX_EXPOSURE_SECTORS = 3;
const FETCH_BATCH_SIZE = 6;
const MAX_LOOKAHEAD_DAYS = 15;
const MIN_SAMPLE = 20;
const SMALL_BUCKET = 5;
const RECENT_INCIDENTS_LIMIT = 20;
const HISTORY_WINDOW_DAYS = 60;

const DIRECTION_THRESHOLDS = Object.freeze({
  US10Y: Object.freeze({ unit: 'bp', threshold: 5 }),
  VIX: Object.freeze({ unit: '%', threshold: 3 }),
  DEFAULT: Object.freeze({ unit: '%', threshold: 0.5 })
});

const LEAD_LAG_ASSETS = Object.freeze([
  // 隔夜组（欧美市场/商品/汇率/利率/波动率）
  Object.freeze({ id: 'NDX', name: '纳斯达克', group: 'overnight', unit: '%', threshold: 0.5, inverse: false }),
  Object.freeze({ id: 'SPX', name: '标普500', group: 'overnight', unit: '%', threshold: 0.5, inverse: false }),
  Object.freeze({ id: 'NQ', name: '纳指期货', group: 'overnight', unit: '%', threshold: 0.5, inverse: false }),
  Object.freeze({ id: 'US10Y', name: '美债10Y收益率', group: 'overnight', unit: 'bp', threshold: 5, inverse: true }),
  Object.freeze({ id: 'VIX', name: 'VIX恐慌指数', group: 'overnight', unit: '%', threshold: 3, inverse: true }),
  Object.freeze({ id: 'CL00Y', name: 'WTI原油', group: 'overnight', unit: '%', threshold: 0.5, inverse: false }),
  Object.freeze({ id: 'B00Y', name: '布伦特原油', group: 'overnight', unit: '%', threshold: 0.5, inverse: false }),
  Object.freeze({ id: 'GC00Y', name: 'COMEX黄金', group: 'overnight', unit: '%', threshold: 0.5, inverse: false }),
  Object.freeze({ id: 'HG', name: 'COMEX铜', group: 'overnight', unit: '%', threshold: 0.5, inverse: false }),
  Object.freeze({ id: 'DXY', name: '美元指数', group: 'overnight', unit: '%', threshold: 0.5, inverse: true }),
  Object.freeze({ id: 'USDCNH', name: '离岸人民币', group: 'overnight', unit: '%', threshold: 0.5, inverse: true }),
  // 亚太组（收盘在A股收盘后，同样映射次一A股交易日）
  Object.freeze({ id: 'HSI', name: '恒生指数', group: 'apac', unit: '%', threshold: 0.5, inverse: false }),
  Object.freeze({ id: 'HSTECH', name: '恒生科技', group: 'apac', unit: '%', threshold: 0.5, inverse: false }),
  Object.freeze({ id: 'KS11', name: '韩国KOSPI', group: 'apac', unit: '%', threshold: 0.5, inverse: false })
]);

const EXCLUDED_ASSETS = Object.freeze([
  Object.freeze({
    id: 'CN00Y',
    name: '富时A50期指',
    reason: 'A50本身是A股代理，属同日口径，不纳入隔夜领先滞后'
  }),
  Object.freeze({
    id: 'BTC',
    name: '比特币',
    reason: '7×24连续交易无隔夜概念，沿联动批次「只简报不告警」先例排除'
  })
]);

const DISCLAIMER = '描述性统计，非预测/推荐；隔夜资产与次日 A 股同向只是历史共现，不构成因果；样本为近 60 日窗口，长假映射只取最近隔夜时段；板块为代表股等权近似；未含交易成本。';
const SECTOR_PROXY_NOTE = '代表股等权，非申万指数；成分截取上限 8 只';
const SURVIVORSHIP_NOTE = '异动记录最多保留 100 条且可被清空，复盘样本为已保留记录，存在幸存者偏差；同向≠因果。';
const DIRECTION_NOTE = '方向为原始方向不翻转：VIX、USDCNH、DXY、US10Y 上涨本身通常对应风险偏好偏空或汇率/利率承压，表中「同向率」仍按目标收益与该资产原始涨跌同号计算，请结合宏观含义解读。';
const CASH_EXCLUDED_NOTE = '现金不计入分母（与持仓页风险面板口径一致）';

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const RULE_TYPE_LABELS = Object.freeze({
  daily_move: '日内涨跌阈值',
  spike_15m: '15分钟急变',
  breaking_news: '突发快讯'
});

function isFiniteNum(v) {
  return v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
}

function isPositiveFinite(v) {
  return isFiniteNum(v) && Number(v) > 0;
}

function roundTo(v, digits = 2) {
  if (!isFiniteNum(v)) return null;
  const f = 10 ** digits;
  const n = Math.round((Number(v) + Number.EPSILON) * f) / f;
  return Object.is(n, -0) ? 0 : n;
}

function isValidDateStr(value) {
  if (typeof value !== 'string') return false;
  const m = DATE_RE.exec(value.trim());
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function normalizeDateStr(val) {
  if (typeof val !== 'string') return null;
  const s = val.trim().slice(0, 10);
  return isValidDateStr(s) ? s : null;
}

function addDaysUtc(dateStr, deltaDays) {
  const m = DATE_RE.exec(dateStr);
  if (!m) return null;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays));
  const y = dt.getUTCFullYear();
  const mo = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${mo}-${d}`;
}

function getThresholdSpec(assetId, thresholds = DIRECTION_THRESHOLDS) {
  const id = String(assetId || '').trim().toUpperCase();
  const tbl = thresholds && typeof thresholds === 'object' ? thresholds : DIRECTION_THRESHOLDS;
  const entry = tbl[id] || tbl.DEFAULT || DIRECTION_THRESHOLDS.DEFAULT;
  return {
    unit: entry.unit || '%',
    threshold: isPositiveFinite(entry.threshold) ? Number(entry.threshold) : 0.5
  };
}

function classifyDirection(move, threshold) {
  if (!isFiniteNum(move) || !isPositiveFinite(threshold)) return null;
  const n = Number(move);
  const t = Number(threshold);
  if (n > t) return 'up';
  if (n < -t) return 'down';
  return 'flat';
}

function createEmptyExcludedCounts() {
  return {
    intraday: 0,
    stale: 0,
    sim: 0,
    noData: 0,
    invalidDate: 0,
    missingMove: 0,
    noNextTradingDay: 0,
    supersededByHoliday: 0
  };
}

function addExcludedCounts(target, src) {
  if (!target || !src) return target;
  for (const key of Object.keys(target)) {
    target[key] += Number(src[key]) || 0;
  }
  return target;
}

function findNextTradingDay(dateStr, isTradingDayFn, maxLookaheadDays = MAX_LOOKAHEAD_DAYS) {
  if (!isValidDateStr(dateStr)) return null;
  const fn = typeof isTradingDayFn === 'function' ? isTradingDayFn : defaultIsTradingDay;
  const limit = Math.max(1, Math.floor(Number(maxLookaheadDays) || MAX_LOOKAHEAD_DAYS));
  for (let offset = 1; offset <= limit; offset += 1) {
    const candidate = addDaysUtc(dateStr, offset);
    if (!candidate) return null;
    if (fn(candidate)) return candidate;
  }
  return null;
}

/**
 * Pure helper: align one asset's daily history records to the strictly-next A-share trading day.
 * Multiple records mapping to the same target trading day (e.g. during holidays/weekends)
 * keep ONLY the latest assetDate; earlier records are counted in excluded.supersededByHoliday.
 *
 * Returns: { pairs: [{ assetDate, targetDate, move, moveUnit, bucket }], excluded: {...} }
 */
function alignOvernightToNextTradingDay(records, options = {}) {
  const excluded = createEmptyExcludedCounts();
  const list = Array.isArray(records) ? records : [];
  const isTradingDayFn = typeof options.isTradingDay === 'function'
    ? options.isTradingDay
    : defaultIsTradingDay;
  const maxLookaheadDays = options.maxLookaheadDays ?? MAX_LOOKAHEAD_DAYS;
  const fallbackAssetId = String(options.assetId || '').trim().toUpperCase();
  const thresholds = options.thresholds || DIRECTION_THRESHOLDS;

  const byTarget = new Map();

  for (const rec of list) {
    if (!rec || typeof rec !== 'object') {
      excluded.invalidDate += 1;
      continue;
    }

    const source = String(rec.source || '').trim().toLowerCase();
    if (source === 'sim') {
      excluded.sim += 1;
      continue;
    }
    if (source === 'no_data') {
      excluded.noData += 1;
      continue;
    }
    if (rec.kind === 'intraday') {
      excluded.intraday += 1;
      continue;
    }
    if (rec.stale === true) {
      excluded.stale += 1;
      continue;
    }

    const assetDate = normalizeDateStr(rec.date);
    if (!assetDate) {
      excluded.invalidDate += 1;
      continue;
    }

    const assetId = String(rec.assetId || fallbackAssetId).trim().toUpperCase();
    const spec = getThresholdSpec(assetId, thresholds);

    let moveRaw = null;
    let moveUnit = spec.unit;

    if (assetId === 'US10Y') {
      // Yield moves are strictly computed in bp from close - prevClose; never inverted from changePct.
      if (!isPositiveFinite(rec.close) || !isPositiveFinite(rec.prevClose)) {
        excluded.missingMove += 1;
        continue;
      }
      moveRaw = roundTo((Number(rec.close) - Number(rec.prevClose)) * 100, 4);
      moveUnit = 'bp';
    } else {
      if (isFiniteNum(rec.changePct)) {
        moveRaw = roundTo(Number(rec.changePct), 4);
      } else if (isPositiveFinite(rec.close) && isPositiveFinite(rec.prevClose)) {
        moveRaw = roundTo(((Number(rec.close) / Number(rec.prevClose)) - 1) * 100, 4);
      } else {
        excluded.missingMove += 1;
        continue;
      }
      moveUnit = '%';
    }

    const bucket = classifyDirection(moveRaw, spec.threshold);
    if (!bucket) {
      excluded.missingMove += 1;
      continue;
    }

    const targetDate = findNextTradingDay(assetDate, isTradingDayFn, maxLookaheadDays);
    if (!targetDate) {
      excluded.noNextTradingDay += 1;
      continue;
    }

    const candidate = {
      assetDate,
      targetDate,
      move: roundTo(moveRaw, 2),
      moveUnit,
      bucket
    };

    const existing = byTarget.get(targetDate);
    if (!existing) {
      byTarget.set(targetDate, candidate);
    } else {
      excluded.supersededByHoliday += 1;
      if (assetDate >= existing.assetDate) {
        byTarget.set(targetDate, candidate);
      }
    }
  }

  const pairs = [...byTarget.values()].sort((a, b) => {
    if (a.targetDate !== b.targetDate) return a.targetDate.localeCompare(b.targetDate);
    return a.assetDate.localeCompare(b.assetDate);
  });

  return { pairs, excluded };
}

/**
 * Pure helper: convert daily OHLC bars into Map<date, { openGapPct, closePct }>.
 * Units are percentage points (e.g. 1.25 means +1.25%).
 * Accepts either { bars, source } or (barsArray, { source, minBars }).
 * Returns null when source is 'sim'/'no_data' or valid bars < minBars (default 10).
 */
function buildTargetSeries(barsInput, options = {}) {
  let rawBars = null;
  let source = '';
  let opts = options && typeof options === 'object' ? options : {};

  if (Array.isArray(barsInput)) {
    rawBars = barsInput;
    source = String(opts.source || '').trim().toLowerCase();
  } else if (barsInput && typeof barsInput === 'object') {
    rawBars = Array.isArray(barsInput.bars) ? barsInput.bars : null;
    source = String(barsInput.source || opts.source || '').trim().toLowerCase();
  } else {
    return null;
  }

  if (source === 'sim' || source === 'no_data') return null;
  if (!Array.isArray(rawBars) || rawBars.length === 0) return null;

  const minBars = Number.isInteger(Number(opts.minBars)) && Number(opts.minBars) >= 2
    ? Number(opts.minBars)
    : MIN_INDEX_BARS;

  const byDate = new Map();
  for (const bar of rawBars) {
    if (!bar || typeof bar !== 'object') continue;
    const date = normalizeDateStr(bar.date ?? bar.time);
    if (!date || !isPositiveFinite(bar.close)) continue;
    const open = isPositiveFinite(bar.open) ? Number(bar.open) : null;
    byDate.set(date, { date, open, close: Number(bar.close) });
  }

  const sorted = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  if (sorted.length < minBars) return null;

  const series = new Map();
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = sorted[i - 1];
    const cur = sorted[i];
    const closePct = roundTo(((cur.close / prev.close) - 1) * 100, 4);
    const openGapPct = cur.open !== null ? roundTo(((cur.open / prev.close) - 1) * 100, 4) : null;
    series.set(cur.date, { openGapPct, closePct });
  }

  return series.size > 0 ? series : null;
}

function summarizeBucket(bucketKey, items, smallBucketThreshold = SMALL_BUCKET) {
  const count = items.length;
  if (count === 0) {
    return {
      count: 0,
      hitCount: 0,
      meanOpenGapPct: null,
      meanClosePct: null,
      meanAbsOpenGapPct: null,
      hitRatePct: null,
      smallBucket: false
    };
  }

  let openSum = 0;
  let openCount = 0;
  let absOpenSum = 0;
  let closeSum = 0;
  let closeCount = 0;
  let hitCount = 0;

  for (const item of items) {
    if (isFiniteNum(item.openGapPct)) {
      const og = Number(item.openGapPct);
      openSum += og;
      absOpenSum += Math.abs(og);
      openCount += 1;
    }
    if (isFiniteNum(item.closePct)) {
      const cp = Number(item.closePct);
      closeSum += cp;
      closeCount += 1;
      // Same-sign check against original direction; closePct === 0 counts as miss.
      if (bucketKey === 'up' && cp > 0) hitCount += 1;
      else if (bucketKey === 'down' && cp < 0) hitCount += 1;
    }
  }

  const hitRatePct = (bucketKey === 'up' || bucketKey === 'down') && closeCount > 0
    ? roundTo((hitCount / closeCount) * 100, 2)
    : null;

  return {
    count,
    hitCount: (bucketKey === 'up' || bucketKey === 'down') ? hitCount : null,
    meanOpenGapPct: openCount > 0 ? roundTo(openSum / openCount, 2) : null,
    meanClosePct: closeCount > 0 ? roundTo(closeSum / closeCount, 2) : null,
    meanAbsOpenGapPct: openCount > 0 ? roundTo(absOpenSum / openCount, 2) : null,
    hitRatePct,
    smallBucket: count < smallBucketThreshold
  };
}

/**
 * Pure helper: compute descriptive conditional means & same-sign hit rates for one asset vs one target.
 * Original asset direction is NEVER flipped.
 */
function summarizeLeadLag(pairs, targetSeries, options = {}) {
  const minSample = Number.isInteger(Number(options.minSample)) && Number(options.minSample) > 0
    ? Number(options.minSample)
    : MIN_SAMPLE;
  const smallBucketThreshold = Number.isInteger(Number(options.smallBucket)) && Number(options.smallBucket) > 0
    ? Number(options.smallBucket)
    : SMALL_BUCKET;

  const list = Array.isArray(pairs) ? pairs : [];
  const hasSeries = targetSeries instanceof Map && targetSeries.size > 0;

  let pendingTarget = 0;
  const buckets = { up: [], down: [], flat: [] };

  for (const p of list) {
    if (!p || !p.targetDate || !p.bucket) continue;
    const target = hasSeries ? targetSeries.get(p.targetDate) : null;
    if (!target || !isFiniteNum(target.closePct)) {
      pendingTarget += 1;
      continue;
    }
    if (p.bucket === 'up' || p.bucket === 'down' || p.bucket === 'flat') {
      buckets[p.bucket].push({
        assetDate: p.assetDate,
        targetDate: p.targetDate,
        move: p.move,
        openGapPct: target.openGapPct,
        closePct: target.closePct
      });
    }
  }

  const up = summarizeBucket('up', buckets.up, smallBucketThreshold);
  const down = summarizeBucket('down', buckets.down, smallBucketThreshold);
  const flat = summarizeBucket('flat', buckets.flat, smallBucketThreshold);
  const n = up.count + down.count + flat.count;

  const bigItems = [...buckets.up, ...buckets.down];
  const bigOpenItems = bigItems.filter(it => isFiniteNum(it.openGapPct));
  const calmOpenItems = buckets.flat.filter(it => isFiniteNum(it.openGapPct));

  const bigMove = {
    count: bigItems.length,
    meanAbsOpenGapPct: bigOpenItems.length > 0
      ? roundTo(bigOpenItems.reduce((s, it) => s + Math.abs(Number(it.openGapPct)), 0) / bigOpenItems.length, 2)
      : null,
    smallBucket: bigItems.length > 0 && bigItems.length < smallBucketThreshold
  };

  const calm = {
    count: buckets.flat.length,
    meanAbsOpenGapPct: calmOpenItems.length > 0
      ? roundTo(calmOpenItems.reduce((s, it) => s + Math.abs(Number(it.openGapPct)), 0) / calmOpenItems.length, 2)
      : null,
    smallBucket: buckets.flat.length > 0 && buckets.flat.length < smallBucketThreshold
  };

  let status = 'ok';
  if (!hasSeries || n === 0) status = 'no_data';
  else if (n < minSample) status = 'insufficient';

  return {
    status,
    n,
    pendingTarget,
    minSample,
    insufficientSample: n > 0 && n < minSample,
    buckets: { up, down, flat },
    bigMove,
    calm
  };
}

/**
 * Pure helper: pick deduplicated, code-sorted representative constituents for one Shenwan L1 group.
 */
function selectSectorConstituents(l1Name, swSectors, maxConstituents = MAX_SECTOR_CONSTITUENTS) {
  const target = String(l1Name || '').trim();
  const list = Array.isArray(swSectors) ? swSectors : [];
  const unique = new Set();

  for (const sec of list) {
    if (!sec || !Array.isArray(sec.stocks)) continue;
    const parent = String(sec.parentGroup || '').trim() || UNCLASSIFIED_NAME;
    if (parent !== target) continue;
    for (const st of sec.stocks) {
      const raw = typeof st === 'string' ? st : st?.symbol;
      const sym = normalizeSymbol(raw) || String(raw || '').trim().toLowerCase();
      if (sym) unique.add(sym);
    }
  }

  const sorted = [...unique].sort((a, b) => a.localeCompare(b));
  const limit = Math.max(1, Math.floor(Number(maxConstituents) || MAX_SECTOR_CONSTITUENTS));
  return {
    symbols: sorted.slice(0, limit),
    totalUniqueCount: sorted.length,
    truncated: sorted.length > limit
  };
}

function getFromMapOrObject(store, key) {
  if (!store || !key) return undefined;
  if (store instanceof Map) return store.get(key);
  if (typeof store === 'object' && Object.prototype.hasOwnProperty.call(store, key)) return store[key];
  return undefined;
}

/**
 * Pure helper: aggregate equal-weight daily returns for one L1 sector from its constituents' bars.
 * Any date with fewer than minConstituentsPerDay (default 3) valid constituents is omitted.
 */
function buildSectorTargetSeries(sector, constituents, barsBySymbol, options = {}) {
  const sectorName = typeof sector === 'string' ? sector : String(sector?.name || sector?.code || '');
  const maxConstituents = Math.max(1, Math.floor(Number(options.maxConstituents) || MAX_SECTOR_CONSTITUENTS));
  const minConstituentsPerDay = Math.max(
    1,
    Math.floor(Number(options.minConstituentsPerDay) || MIN_SECTOR_CONSTITUENTS_PER_DAY)
  );
  const minBars = Number.isInteger(Number(options.minBars)) && Number(options.minBars) >= 2
    ? Number(options.minBars)
    : MIN_CONSTITUENT_BARS;
  const failedSet = options.failedSymbols instanceof Set
    ? options.failedSymbols
    : new Set(Array.isArray(options.failedSymbols) ? options.failedSymbols : []);

  const rawList = Array.isArray(constituents) ? constituents : [];
  const deduped = [...new Set(rawList.map(s => String(s || '').trim().toLowerCase()).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b))
    .slice(0, maxConstituents);

  const excludedConstituents = {
    sim: 0,
    noData: 0,
    insufficient: 0,
    failed: 0,
    symbols: []
  };
  const validConstituents = [];
  const perSymbolSeries = [];

  for (const sym of deduped) {
    if (failedSet.has(sym)) {
      excludedConstituents.failed += 1;
      excludedConstituents.symbols.push(sym);
      continue;
    }
    const payload = getFromMapOrObject(barsBySymbol, sym);
    if (!payload) {
      excludedConstituents.noData += 1;
      excludedConstituents.symbols.push(sym);
      continue;
    }
    const src = Array.isArray(payload) ? '' : String(payload.source || '').trim().toLowerCase();
    if (src === 'sim') {
      excludedConstituents.sim += 1;
      excludedConstituents.symbols.push(sym);
      continue;
    }
    if (src === 'no_data') {
      excludedConstituents.noData += 1;
      excludedConstituents.symbols.push(sym);
      continue;
    }
    const s = buildTargetSeries(payload, { minBars });
    if (!s) {
      excludedConstituents.insufficient += 1;
      excludedConstituents.symbols.push(sym);
      continue;
    }
    validConstituents.push(sym);
    perSymbolSeries.push(s);
  }

  const byDate = new Map();
  for (const s of perSymbolSeries) {
    for (const [date, vals] of s.entries()) {
      if (!isFiniteNum(vals?.closePct)) continue;
      if (!byDate.has(date)) byDate.set(date, { closePcts: [], openGapPcts: [] });
      const bucket = byDate.get(date);
      bucket.closePcts.push(Number(vals.closePct));
      if (isFiniteNum(vals.openGapPct)) {
        bucket.openGapPcts.push(Number(vals.openGapPct));
      }
    }
  }

  const series = new Map();
  let excludedDayCount = 0;
  const sortedDates = [...byDate.keys()].sort((a, b) => a.localeCompare(b));
  for (const date of sortedDates) {
    const bucket = byDate.get(date);
    if (bucket.closePcts.length < minConstituentsPerDay) {
      excludedDayCount += 1;
      continue;
    }
    const meanClose = bucket.closePcts.reduce((a, b) => a + b, 0) / bucket.closePcts.length;
    const meanOpen = bucket.openGapPcts.length > 0
      ? bucket.openGapPcts.reduce((a, b) => a + b, 0) / bucket.openGapPcts.length
      : null;
    series.set(date, {
      openGapPct: meanOpen !== null ? roundTo(meanOpen, 4) : null,
      closePct: roundTo(meanClose, 4),
      count: bucket.closePcts.length
    });
  }

  return {
    sector: sectorName,
    status: series.size > 0 ? 'ok' : 'no_data',
    series: series.size > 0 ? series : null,
    requestedConstituents: deduped,
    totalConstituentCount: deduped.length,
    validConstituents,
    validConstituentCount: validConstituents.length,
    excludedConstituents,
    validDayCount: series.size,
    excludedDayCount,
    minConstituentsPerDay,
    maxConstituents,
    note: SECTOR_PROXY_NOTE
  };
}

/**
 * Pure helper: derive HHI (0-10000), Top1/Top3 weights, and top 3 classified sectors
 * from portfolioRiskEngine.computeSectorExposure output.
 */
function computeExposureSummary(exposure) {
  if (!exposure || exposure.status === 'no_data' || !Array.isArray(exposure.items) || exposure.items.length === 0) {
    return {
      status: 'no_data',
      hhi: null,
      top1WeightPct: null,
      top3WeightPct: null,
      top3Sectors: [],
      items: [],
      mappedCount: Number(exposure?.mappedCount) || 0,
      unmappedCount: Number(exposure?.unmappedCount) || 0,
      unmappedPct: exposure?.unmappedPct ?? null,
      unmappedValue: exposure?.unmappedValue ?? null,
      unmappedSymbols: Array.isArray(exposure?.unmappedSymbols) ? exposure.unmappedSymbols : [],
      unmappedNames: Array.isArray(exposure?.unmappedNames) ? exposure.unmappedNames : [],
      costFallbackCount: Number(exposure?.costFallbackCount) || 0,
      cashExcludedNote: CASH_EXCLUDED_NOTE
    };
  }

  const sorted = [...exposure.items].sort((a, b) => {
    const wa = isFiniteNum(a?.weightPct) ? Number(a.weightPct) : 0;
    const wb = isFiniteNum(b?.weightPct) ? Number(b.weightPct) : 0;
    if (wb !== wa) return wb - wa;
    return String(a?.name || '').localeCompare(String(b?.name || ''), 'zh-CN');
  });

  const hhiRaw = sorted.reduce((sum, it) => {
    const w = isFiniteNum(it?.weightPct) ? Number(it.weightPct) : 0;
    return sum + w * w;
  }, 0);
  const top1Raw = isFiniteNum(sorted[0]?.weightPct) ? Number(sorted[0].weightPct) : 0;
  const top3Raw = sorted.slice(0, 3).reduce(
    (sum, it) => sum + (isFiniteNum(it?.weightPct) ? Number(it.weightPct) : 0),
    0
  );

  const top3Sectors = sorted
    .filter(it => !it?.isUnclassified && it?.code !== UNCLASSIFIED_CODE && it?.name !== UNCLASSIFIED_NAME)
    .slice(0, MAX_EXPOSURE_SECTORS)
    .map(it => ({
      code: it.code,
      name: it.name,
      weightPct: roundTo(it.weightPct, 2),
      count: Number(it.count) || 0,
      costFallbackCount: Number(it.costFallbackCount) || 0
    }));

  return {
    status: exposure.status || 'ok',
    hhi: roundTo(hhiRaw, 2),
    top1WeightPct: roundTo(top1Raw, 2),
    top3WeightPct: roundTo(top3Raw, 2),
    top3Sectors,
    items: sorted,
    mappedCount: Number(exposure.mappedCount) || 0,
    unmappedCount: Number(exposure.unmappedCount) || 0,
    unmappedPct: isFiniteNum(exposure.unmappedPct) ? roundTo(exposure.unmappedPct, 2) : null,
    unmappedValue: isFiniteNum(exposure.unmappedValue) ? roundTo(exposure.unmappedValue, 2) : null,
    unmappedSymbols: Array.isArray(exposure.unmappedSymbols) ? exposure.unmappedSymbols : [],
    unmappedNames: Array.isArray(exposure.unmappedNames) ? exposure.unmappedNames : [],
    costFallbackCount: Number(exposure.costFallbackCount) || 0,
    cashExcludedNote: CASH_EXCLUDED_NOTE
  };
}

function resolveBeijingDateFromTimestamp(ts) {
  if (!ts) return null;
  const ms = typeof ts === 'number' ? ts : Date.parse(String(ts));
  if (!Number.isFinite(ms)) return null;
  return getBeijingParts(new Date(ms)).dateStr;
}

function buildIncidentGroupSummary(key, label, items, smallBucketThreshold = SMALL_BUCKET) {
  const hitCount = items.filter(it => it.outcome === 'hit').length;
  const missCount = items.filter(it => it.outcome === 'miss').length;
  const pendingCount = items.filter(it => it.outcome === 'pending').length;
  const unknownCount = items.filter(it => it.outcome === 'unknown').length;
  const resolved = items.filter(it => it.outcome === 'hit' || it.outcome === 'miss');
  const n = resolved.length;
  const closeVals = resolved.filter(it => isFiniteNum(it.closePct)).map(it => Number(it.closePct));
  return {
    key,
    label,
    total: items.length,
    n,
    hitCount,
    missCount,
    pendingCount,
    unknownCount,
    hitRatePct: n > 0 ? roundTo((hitCount / n) * 100, 2) : null,
    avgClosePct: closeVals.length > 0
      ? roundTo(closeVals.reduce((a, b) => a + b, 0) / closeVals.length, 2)
      : null,
    smallBucket: n > 0 && n < smallBucketThreshold
  };
}

/**
 * Pure helper: read-only post-hoc review of macroMonitor incidents against next-trading-day index bars.
 */
function summarizeIncidentReview(incidents, targetSeries, options = {}) {
  const list = Array.isArray(incidents) ? incidents : [];
  const isTradingDayFn = typeof options.isTradingDay === 'function'
    ? options.isTradingDay
    : defaultIsTradingDay;
  const maxLookaheadDays = options.maxLookaheadDays ?? MAX_LOOKAHEAD_DAYS;
  const smallBucketThreshold = Number.isInteger(Number(options.smallBucket)) && Number(options.smallBucket) > 0
    ? Number(options.smallBucket)
    : SMALL_BUCKET;
  const recentLimit = Number.isInteger(Number(options.recentLimit)) && Number(options.recentLimit) > 0
    ? Number(options.recentLimit)
    : RECENT_INCIDENTS_LIMIT;
  const hasSeries = targetSeries instanceof Map && targetSeries.size > 0;

  const evaluated = list.map((inc, idx) => {
    const rawDir = String(inc?.direction || '').trim().toLowerCase();
    const direction = (rawDir === 'up' || rawDir === 'down') ? rawDir : null;
    const ruleType = String(inc?.ruleType || 'unknown').trim() || 'unknown';
    const linkageCombo = Array.isArray(inc?.linkageCombo) && inc.linkageCombo.length > 0
      ? inc.linkageCombo.map(String)
      : [];
    const hasLinkage = linkageCombo.length > 0;
    const triggerDate = resolveBeijingDateFromTimestamp(inc?.triggeredAt);
    const targetDate = triggerDate
      ? findNextTradingDay(triggerDate, isTradingDayFn, maxLookaheadDays)
      : null;

    let outcome = 'unknown';
    let openGapPct = null;
    let closePct = null;

    if (!direction) {
      outcome = 'unknown';
    } else if (!targetDate || !hasSeries || !targetSeries.has(targetDate)) {
      outcome = 'pending';
    } else {
      const bar = targetSeries.get(targetDate);
      openGapPct = isFiniteNum(bar?.openGapPct) ? roundTo(Number(bar.openGapPct), 2) : null;
      closePct = isFiniteNum(bar?.closePct) ? roundTo(Number(bar.closePct), 2) : null;
      if (closePct === null) {
        outcome = 'pending';
      } else {
        const hit = (direction === 'up' && Number(bar.closePct) > 0) ||
          (direction === 'down' && Number(bar.closePct) < 0);
        outcome = hit ? 'hit' : 'miss';
      }
    }

    const tsMs = inc?.triggeredAt ? Date.parse(String(inc.triggeredAt)) : NaN;
    return {
      _idx: idx,
      _tsMs: Number.isFinite(tsMs) ? tsMs : -Infinity,
      id: inc?.id || null,
      assetId: inc?.assetId || '',
      name: inc?.name || inc?.assetId || '',
      direction,
      ruleType,
      ruleTypeLabel: RULE_TYPE_LABELS[ruleType] || ruleType,
      headline: inc?.headline || '',
      changePct: isFiniteNum(inc?.changePct) ? roundTo(Number(inc.changePct), 2) : null,
      triggeredAt: inc?.triggeredAt || null,
      triggeredAtLocal: inc?.triggeredAtLocal || null,
      triggerDate,
      targetDate,
      hasLinkage,
      linkageCombo,
      linkageDirection: inc?.linkageDirection || null,
      linkageSummary: inc?.linkageSummary || null,
      openGapPct,
      closePct,
      outcome
    };
  });

  const overall = buildIncidentGroupSummary('all', '全部异动', evaluated, smallBucketThreshold);

  const ruleMap = new Map();
  for (const it of evaluated) {
    if (!ruleMap.has(it.ruleType)) ruleMap.set(it.ruleType, []);
    ruleMap.get(it.ruleType).push(it);
  }
  const byRuleType = [...ruleMap.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([key, items]) => buildIncidentGroupSummary(key, RULE_TYPE_LABELS[key] || key, items, smallBucketThreshold));

  const byDirection = [
    buildIncidentGroupSummary('up', '看涨/上行 (up)', evaluated.filter(it => it.direction === 'up'), smallBucketThreshold),
    buildIncidentGroupSummary('down', '看跌/下行 (down)', evaluated.filter(it => it.direction === 'down'), smallBucketThreshold)
  ];
  const unknownDir = evaluated.filter(it => !it.direction);
  if (unknownDir.length > 0) {
    byDirection.push(buildIncidentGroupSummary('unknown', '方向未知', unknownDir, smallBucketThreshold));
  }

  const byLinkage = [
    buildIncidentGroupSummary('confirmed', '跨资产印证', evaluated.filter(it => it.hasLinkage), smallBucketThreshold),
    buildIncidentGroupSummary('single', '单资产', evaluated.filter(it => !it.hasLinkage), smallBucketThreshold)
  ];

  const recent = [...evaluated]
    .sort((a, b) => {
      if (b._tsMs !== a._tsMs) return b._tsMs - a._tsMs;
      return a._idx - b._idx;
    })
    .slice(0, recentLimit)
    .map(({ _idx, _tsMs, ...rest }) => rest);

  let status = 'ok';
  if (list.length === 0 || !hasSeries) status = 'no_data';
  else if (overall.n === 0) status = 'pending';
  else if (overall.n < MIN_SAMPLE) status = 'insufficient';

  return {
    status,
    survivorshipNote: SURVIVORSHIP_NOTE,
    summary: {
      total: overall.total,
      resolvedCount: overall.n,
      hitCount: overall.hitCount,
      missCount: overall.missCount,
      pendingCount: overall.pendingCount,
      unknownCount: overall.unknownCount,
      hitRatePct: overall.hitRatePct,
      avgClosePct: overall.avgClosePct,
      smallBucket: overall.smallBucket
    },
    groups: {
      byRuleType,
      byDirection,
      byLinkage
    },
    recent
  };
}

function normalizeHistoryAssetsMap(raw) {
  if (!raw || typeof raw !== 'object') return { assets: {}, updatedAt: null };
  // queryMacroDailyHistory return shape: { ok, statusCode, body: { assets, updatedAt } }
  if (raw.body && typeof raw.body === 'object' && raw.body.assets && typeof raw.body.assets === 'object') {
    return { assets: raw.body.assets, updatedAt: raw.body.updatedAt || null };
  }
  if (raw.assets && typeof raw.assets === 'object') {
    return { assets: raw.assets, updatedAt: raw.updatedAt || null };
  }
  if (raw.records && typeof raw.records === 'object') {
    const assets = {};
    for (const [k, v] of Object.entries(raw.records)) {
      assets[k] = { records: Array.isArray(v) ? v : [] };
    }
    return { assets, updatedAt: raw.updatedAt || null };
  }
  return { assets: raw, updatedAt: raw.updatedAt || null };
}

function extractRecordsForAsset(assetsMap, assetId) {
  const entry = getFromMapOrObject(assetsMap, assetId);
  if (!entry) return [];
  if (Array.isArray(entry)) return entry;
  if (Array.isArray(entry.records)) return entry.records;
  return [];
}

async function fetchBarsInBatches(symbols, fetchKlineBars, batchSize = FETCH_BATCH_SIZE) {
  const barsBySymbol = new Map();
  const failedSymbols = new Set();
  if (!Array.isArray(symbols) || symbols.length === 0 || typeof fetchKlineBars !== 'function') {
    return { barsBySymbol, failedSymbols };
  }

  const size = Math.max(1, Math.min(FETCH_BATCH_SIZE, Math.floor(Number(batchSize) || FETCH_BATCH_SIZE)));
  for (let i = 0; i < symbols.length; i += size) {
    const batch = symbols.slice(i, i + size);
    await Promise.all(batch.map(async sym => {
      try {
        const res = await fetchKlineBars(sym, KLINE_PERIOD, KLINE_COUNT);
        barsBySymbol.set(sym, res || { bars: [], source: 'no_data' });
      } catch {
        failedSymbols.add(sym);
      }
    }));
  }

  return { barsBySymbol, failedSymbols };
}

/**
 * Dependency-injected async builder for GET /api/macro/lead-lag-exposure.
 * Default dependencies read existing local modules without introducing new persistence.
 */
async function buildLeadLagExposure(deps = {}) {
  const now = deps.now instanceof Date ? deps.now : new Date(deps.now || Date.now());
  const isTradingDayFn = typeof deps.isTradingDay === 'function'
    ? deps.isTradingDay
    : defaultIsTradingDay;

  let historyPayload = null;
  if (typeof deps.queryHistory === 'function') {
    historyPayload = await deps.queryHistory({ days: HISTORY_WINDOW_DAYS });
  } else if (deps.historyStore) {
    historyPayload = queryMacroDailyHistory({ days: HISTORY_WINDOW_DAYS }, { store: deps.historyStore, now });
  } else {
    historyPayload = queryMacroDailyHistory({ days: HISTORY_WINDOW_DAYS }, { now });
  }
  const { assets: historyAssets, updatedAt: historyUpdatedAt } = normalizeHistoryAssetsMap(historyPayload);

  const portfolio = typeof deps.portfolio === 'function'
    ? await deps.portfolio()
    : (deps.portfolio !== undefined ? deps.portfolio : readPortfolio());

  const quotes = typeof deps.quotes === 'function'
    ? await deps.quotes(portfolio)
    : (deps.quotes !== undefined ? deps.quotes : new Map());

  const swSectors = typeof deps.sectors === 'function'
    ? await deps.sectors()
    : (Array.isArray(deps.sectors) ? deps.sectors : loadShenwanSectors());

  const incidents = typeof deps.incidents === 'function'
    ? await deps.incidents()
    : (Array.isArray(deps.incidents) ? deps.incidents : readMacroIncidents());

  const fetchKlineBars = typeof deps.fetchKlineBars === 'function' ? deps.fetchKlineBars : null;

  // 1. Portfolio sector exposure (reusing portfolioRiskEngine directly)
  const valuation = valueHoldings(portfolio?.holdings || [], quotes);
  const sectorMap = buildSymbolSectorMap(swSectors);
  const rawExposure = computeSectorExposure(valuation.positions, sectorMap);
  const exposureSummary = computeExposureSummary(rawExposure);
  const exposure = {
    ...exposureSummary,
    valuationSource: valuation.valuationSource,
    holdingsCount: Array.isArray(portfolio?.holdings) ? portfolio.holdings.length : 0,
    valuedHoldingsCount: valuation.positions.length,
    totalMarketValue: valuation.totalMarketValue,
    cash: isFiniteNum(portfolio?.cash) ? roundTo(Math.max(0, Number(portfolio.cash)), 2) : 0,
    costFallbackSymbols: valuation.costFallbackSymbols,
    costFallbackNames: valuation.costFallbackNames,
    unvaluedCount: valuation.unvaluedCount,
    unvaluedSymbols: valuation.unvaluedSymbols,
    unvaluedNames: valuation.unvaluedNames
  };

  // 2. Index target series (sh000001)
  let indexBarsRes = { bars: [], source: 'no_data' };
  if (fetchKlineBars) {
    try {
      const res = await fetchKlineBars(INDEX_SYMBOL, KLINE_PERIOD, KLINE_COUNT);
      if (res && typeof res === 'object') indexBarsRes = res;
    } catch {
      indexBarsRes = { bars: [], source: 'no_data' };
    }
  }
  const indexSource = String(indexBarsRes?.source || 'no_data').trim().toLowerCase() || 'no_data';
  const indexTargetSeries = buildTargetSeries(indexBarsRes, { minBars: MIN_INDEX_BARS });

  // 3. Align 14 macro assets once (fixed order, never ranked by hit rate)
  const totalExcludedCounts = createEmptyExcludedCounts();
  const alignedAssets = LEAD_LAG_ASSETS.map(asset => {
    const records = extractRecordsForAsset(historyAssets, asset.id);
    const aligned = alignOvernightToNextTradingDay(records, {
      assetId: asset.id,
      isTradingDay: isTradingDayFn,
      maxLookaheadDays: MAX_LOOKAHEAD_DAYS,
      thresholds: DIRECTION_THRESHOLDS
    });
    addExcludedCounts(totalExcludedCounts, aligned.excluded);
    return { asset, aligned };
  });

  const buildRowsForTarget = targetSeries => alignedAssets.map(({ asset, aligned }) => ({
    assetId: asset.id,
    name: asset.name,
    group: asset.group,
    unit: asset.unit,
    threshold: asset.threshold,
    inverse: asset.inverse,
    excluded: aligned.excluded,
    ...summarizeLeadLag(aligned.pairs, targetSeries, {
      minSample: MIN_SAMPLE,
      smallBucket: SMALL_BUCKET
    })
  }));

  const indexRows = buildRowsForTarget(indexTargetSeries);
  const indexHasAnySample = indexRows.some(r => r.n > 0);
  const indexStatus = (indexTargetSeries && indexHasAnySample) ? 'ok' : 'no_data';

  // 4. Top 3 classified L1 sectors target series (max 8 constituents each, batch concurrency <= 6)
  const top3Sectors = exposure.top3Sectors || [];
  let sectorsStatus = 'no_data';
  let sectorsReason = null;
  let sectorItems = [];

  if (top3Sectors.length === 0) {
    sectorsReason = exposure.status === 'no_data'
      ? '暂无有效持仓，无法选择板块目标'
      : '持仓全部未命中申万分类（未分类不入选）';
  } else if (!fetchKlineBars) {
    sectorsReason = '缺少 K 线拉取器，板块目标暂不可用';
  } else {
    const sectorConstituentPlans = top3Sectors.map(sec => ({
      sector: sec,
      plan: selectSectorConstituents(sec.name, swSectors, MAX_SECTOR_CONSTITUENTS)
    }));
    const allSyms = [...new Set(sectorConstituentPlans.flatMap(p => p.plan.symbols))];
    const { barsBySymbol, failedSymbols } = await fetchBarsInBatches(allSyms, fetchKlineBars, FETCH_BATCH_SIZE);

    sectorItems = sectorConstituentPlans.map(({ sector, plan }) => {
      const built = buildSectorTargetSeries(sector.name, plan.symbols, barsBySymbol, {
        maxConstituents: MAX_SECTOR_CONSTITUENTS,
        minConstituentsPerDay: MIN_SECTOR_CONSTITUENTS_PER_DAY,
        minBars: MIN_CONSTITUENT_BARS,
        failedSymbols
      });
      const rows = buildRowsForTarget(built.series);
      const hasSample = rows.some(r => r.n > 0);
      return {
        targetId: `sector:${sector.code}`,
        targetCode: sector.code,
        targetName: sector.name,
        weightPct: sector.weightPct,
        status: (built.status === 'ok' && hasSample) ? 'ok' : 'no_data',
        validConstituentCount: built.validConstituentCount,
        totalConstituentCount: built.totalConstituentCount,
        totalUniqueConstituentCount: plan.totalUniqueCount,
        truncatedConstituents: plan.truncated,
        validConstituents: built.validConstituents,
        excludedConstituents: built.excludedConstituents,
        validDayCount: built.validDayCount,
        excludedDayCount: built.excludedDayCount,
        note: SECTOR_PROXY_NOTE,
        rows
      };
    });

    sectorsStatus = sectorItems.some(it => it.status === 'ok') ? 'ok' : 'no_data';
    if (sectorsStatus === 'no_data') {
      sectorsReason = '板块有效成分日线不足（需当日至少 3 只有效成分股）或无可对齐样本';
    }
  }

  // 5. Read-only post-hoc incident review
  const incidentReview = summarizeIncidentReview(incidents, indexTargetSeries, {
    isTradingDay: isTradingDayFn,
    maxLookaheadDays: MAX_LOOKAHEAD_DAYS,
    smallBucket: SMALL_BUCKET,
    recentLimit: RECENT_INCIDENTS_LIMIT
  });

  return {
    generatedAt: now.toISOString(),
    windowDays: HISTORY_WINDOW_DAYS,
    disclaimer: DISCLAIMER,
    meta: {
      assets: LEAD_LAG_ASSETS,
      excludedAssets: EXCLUDED_ASSETS,
      directionThresholds: DIRECTION_THRESHOLDS,
      minSample: MIN_SAMPLE,
      smallBucketThreshold: SMALL_BUCKET,
      maxSectorConstituents: MAX_SECTOR_CONSTITUENTS,
      minSectorConstituentsPerDay: MIN_SECTOR_CONSTITUENTS_PER_DAY,
      fetchBatchSize: FETCH_BATCH_SIZE,
      indexSymbol: INDEX_SYMBOL,
      indexName: INDEX_NAME,
      indexSource,
      indexBarCount: Array.isArray(indexBarsRes?.bars) ? indexBarsRes.bars.length : 0,
      indexTargetDays: indexTargetSeries ? indexTargetSeries.size : 0,
      historyUpdatedAt,
      excludedCounts: totalExcludedCounts,
      sectorNote: SECTOR_PROXY_NOTE,
      survivorshipNote: SURVIVORSHIP_NOTE,
      directionNote: DIRECTION_NOTE,
      cashExcludedNote: CASH_EXCLUDED_NOTE
    },
    exposure,
    leadLag: {
      status: indexStatus === 'ok' || sectorsStatus === 'ok' ? 'ok' : 'no_data',
      index: {
        targetId: INDEX_SYMBOL,
        targetName: INDEX_NAME,
        source: indexSource,
        status: indexStatus,
        reason: !indexTargetSeries
          ? (indexSource === 'sim'
            ? '上证指数日线源为 sim，已按规则排除，不编造数据'
            : '上证指数日线缺失或不足 10 根')
          : (!indexHasAnySample ? '近 60 日宏观历史与指数交易日暂无可对齐样本' : null),
        rows: indexRows
      },
      sectors: {
        status: sectorsStatus,
        reason: sectorsReason,
        note: SECTOR_PROXY_NOTE,
        items: sectorItems
      }
    },
    incidentReview
  };
}

module.exports = {
  LEAD_LAG_ASSETS,
  EXCLUDED_ASSETS,
  DIRECTION_THRESHOLDS,
  MIN_SAMPLE,
  SMALL_BUCKET,
  MIN_INDEX_BARS,
  MAX_SECTOR_CONSTITUENTS,
  MIN_SECTOR_CONSTITUENTS_PER_DAY,
  FETCH_BATCH_SIZE,
  DISCLAIMER,
  SECTOR_PROXY_NOTE,
  SURVIVORSHIP_NOTE,
  DIRECTION_NOTE,
  CASH_EXCLUDED_NOTE,
  alignOvernightToNextTradingDay,
  buildTargetSeries,
  summarizeLeadLag,
  selectSectorConstituents,
  buildSectorTargetSeries,
  computeExposureSummary,
  summarizeIncidentReview,
  buildLeadLagExposure
};
