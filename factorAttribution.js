'use strict';

const { FACTOR_GROUPS } = require('./signalEngine');
const { getBeijingParts } = require('./tradingCalendar');
const {
  SIGNAL_EVENT_RETENTION_DAYS,
  readSignalEventLog,
  pruneOldEvents
} = require('./signalEventLog');

const FACTOR_ATTRIBUTION_HORIZONS = Object.freeze([3, 5, 10]);
const FACTOR_ATTRIBUTION_MIN_SAMPLE = 10;
const FACTOR_ATTRIBUTION_DISCLAIMER = '描述性统计，非未来收益预测或投资推荐；入场价取触发日日线收盘价，未含交易成本与滑点；样本仅含已触发信号，存在选择偏差；同一事件若命中多个因子标签会分别计入各因子，存在重复计入。';

const FACTOR_GROUP_KEY_SET = new Set(FACTOR_GROUPS.map(g => g.key));
const FACTOR_GROUP_ORDER = new Map(FACTOR_GROUPS.map((g, idx) => [g.key, idx]));
const KLINE_FETCH_PERIOD = '101';
const KLINE_FETCH_COUNT = 160;
const KLINE_FETCH_BATCH_SIZE = 8;

function round2(value) {
  if (!Number.isFinite(value)) return null;
  const rounded = Number(value.toFixed(2));
  return Object.is(rounded, -0) ? 0 : rounded;
}

function normalizeDateStr(val) {
  if (typeof val !== 'string') return null;
  const s = val.trim().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

function resolveEventDateStr(event) {
  const direct = normalizeDateStr(event?.date);
  if (direct) return direct;
  const ts = event?.timestamp ? Date.parse(event.timestamp) : NaN;
  if (Number.isFinite(ts)) {
    return getBeijingParts(new Date(ts)).dateStr;
  }
  return null;
}

function isExcludedSource(source) {
  const s = String(source || '').trim().toLowerCase();
  return s === 'sim' || s === 'no_data';
}

function hasValidFactorBreakdown(event) {
  return Boolean(
    event &&
    typeof event === 'object' &&
    event.factorBreakdown &&
    typeof event.factorBreakdown === 'object' &&
    Array.isArray(event.factorBreakdown.groups)
  );
}

function normalizeHorizons(horizons) {
  const source = Array.isArray(horizons) && horizons.length > 0
    ? horizons
    : FACTOR_ATTRIBUTION_HORIZONS;
  const out = [];
  const seen = new Set();
  for (const h of source) {
    const n = Math.floor(Number(h));
    if (Number.isInteger(n) && n > 0 && !seen.has(n)) {
      seen.add(n);
      out.push(n);
    }
  }
  out.sort((a, b) => a - b);
  return out.length > 0 ? out : [...FACTOR_ATTRIBUTION_HORIZONS];
}

function normalizeBars(bars) {
  if (!Array.isArray(bars) || bars.length === 0) return [];
  const byDate = new Map();
  for (const bar of bars) {
    if (!bar || typeof bar !== 'object') continue;
    const dateStr = normalizeDateStr(bar.time ?? bar.date);
    const close = Number(bar.close);
    if (!dateStr || !Number.isFinite(close) || close <= 0) continue;
    const rawLow = Number(bar.low);
    const low = Number.isFinite(rawLow) && rawLow > 0 ? rawLow : close;
    byDate.set(dateStr, { date: dateStr, close, low });
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Extract factor group keys with subtotal > 0 from event.factorBreakdown.groups.
 * Returned in canonical FACTOR_GROUPS order with duplicates removed.
 */
function extractFactorTags(event) {
  if (!hasValidFactorBreakdown(event)) return [];
  const found = new Set();
  for (const group of event.factorBreakdown.groups) {
    if (!group || typeof group !== 'object') continue;
    const key = typeof group.key === 'string' ? group.key.trim() : '';
    if (!FACTOR_GROUP_KEY_SET.has(key)) continue;
    const subtotal = Number(group.subtotal);
    if (Number.isFinite(subtotal) && subtotal > 0) {
      found.add(key);
    }
  }
  return FACTOR_GROUPS.map(g => g.key).filter(k => found.has(k));
}

/**
 * Evaluate forward return and max drawdown for a single event against daily bars.
 * Entry price = close of trigger date bar.
 * Return(T+h) = close[idx+h] / close[idx] - 1.
 * MaxDrawdown(T+h) = min(0, min(low[idx+1..idx+h] / entry - 1)).
 * Incomplete horizon window => status: 'pending' (never uses latest price as proxy).
 */
function evaluateEventOutcome(event, bars, horizons = FACTOR_ATTRIBUTION_HORIZONS) {
  const normHorizons = normalizeHorizons(horizons);
  const eventDate = resolveEventDateStr(event);
  if (!eventDate) {
    return {
      status: 'no_entry_bar',
      entryDate: null,
      entryPrice: null,
      outcomes: {}
    };
  }

  const sortedBars = normalizeBars(bars);
  const idx = sortedBars.findIndex(b => b.date === eventDate);
  if (idx === -1) {
    return {
      status: 'no_entry_bar',
      entryDate: eventDate,
      entryPrice: null,
      outcomes: {}
    };
  }

  const entryPrice = sortedBars[idx].close;
  const outcomes = {};
  for (const h of normHorizons) {
    const exitIdx = idx + h;
    if (exitIdx >= sortedBars.length) {
      outcomes[h] = {
        horizon: h,
        status: 'pending',
        exitDate: null,
        exitPrice: null,
        returnRatio: null,
        returnPct: null,
        maxDrawdownRatio: null,
        maxDrawdownPct: null
      };
      continue;
    }

    const exitBar = sortedBars[exitIdx];
    const returnRatio = exitBar.close / entryPrice - 1;
    let minDdRatio = 0;
    for (let k = idx + 1; k <= exitIdx; k++) {
      const dd = sortedBars[k].low / entryPrice - 1;
      if (dd < minDdRatio) minDdRatio = dd;
    }
    const maxDrawdownRatio = Math.min(0, minDdRatio);

    outcomes[h] = {
      horizon: h,
      status: 'mature',
      exitDate: exitBar.date,
      exitPrice: exitBar.close,
      returnRatio,
      returnPct: round2(returnRatio * 100),
      maxDrawdownRatio,
      maxDrawdownPct: round2(maxDrawdownRatio * 100)
    };
  }

  return {
    status: 'ok',
    entryDate: eventDate,
    entryPrice,
    outcomes
  };
}

function createEmptyHorizonBucket(horizon) {
  return {
    horizon,
    sampleCount: 0,
    pendingCount: 0,
    winCount: 0,
    lossCount: 0,
    flatCount: 0,
    returns: [],
    wins: [],
    losses: [],
    drawdowns: []
  };
}

function finalizeHorizonBucket(bucket, minSample) {
  const sampleCount = bucket.sampleCount;
  const winCount = bucket.winCount;
  const lossCount = bucket.lossCount;
  const flatCount = bucket.flatCount;
  const pendingCount = bucket.pendingCount;

  if (sampleCount === 0) {
    return {
      horizon: bucket.horizon,
      sampleCount: 0,
      pendingCount,
      winCount: 0,
      lossCount: 0,
      flatCount: 0,
      winRatePct: null,
      avgReturnPct: null,
      avgWinPct: null,
      avgLossPct: null,
      payoffRatio: null,
      maxDrawdownPct: null,
      avgMaxDrawdownPct: null,
      status: 'insufficient'
    };
  }

  const avgReturnRatio = bucket.returns.reduce((a, b) => a + b, 0) / sampleCount;
  const avgWinRatio = winCount > 0 ? bucket.wins.reduce((a, b) => a + b, 0) / winCount : null;
  const avgLossRatio = lossCount > 0 ? bucket.losses.reduce((a, b) => a + b, 0) / lossCount : null;

  let payoffRatio = null;
  if (avgWinRatio !== null && avgLossRatio !== null && Math.abs(avgLossRatio) > 0) {
    payoffRatio = round2(avgWinRatio / Math.abs(avgLossRatio));
  }

  let worstDdRatio = 0;
  let ddSum = 0;
  for (const dd of bucket.drawdowns) {
    if (dd < worstDdRatio) worstDdRatio = dd;
    ddSum += dd;
  }
  const avgDdRatio = ddSum / sampleCount;

  return {
    horizon: bucket.horizon,
    sampleCount,
    pendingCount,
    winCount,
    lossCount,
    flatCount,
    winRatePct: round2((winCount / sampleCount) * 100),
    avgReturnPct: round2(avgReturnRatio * 100),
    avgWinPct: avgWinRatio !== null ? round2(avgWinRatio * 100) : null,
    avgLossPct: avgLossRatio !== null ? round2(avgLossRatio * 100) : null,
    payoffRatio,
    maxDrawdownPct: round2(Math.min(0, worstDdRatio) * 100),
    avgMaxDrawdownPct: round2(Math.min(0, avgDdRatio) * 100),
    status: sampleCount < minSample ? 'insufficient' : 'ok'
  };
}

/**
 * Aggregate evaluated samples by factor group in fixed FACTOR_GROUPS order.
 * Multi-tag samples are counted once in each of their tagged factor groups.
 */
function aggregateFactorAttribution(samples, options = {}) {
  const horizons = normalizeHorizons(options.horizons);
  const minSample = Number.isInteger(Number(options.minSample)) && Number(options.minSample) > 0
    ? Math.floor(Number(options.minSample))
    : FACTOR_ATTRIBUTION_MIN_SAMPLE;

  const groupBuckets = new Map();
  for (const g of FACTOR_GROUPS) {
    const hMap = new Map();
    for (const h of horizons) {
      hMap.set(h, createEmptyHorizonBucket(h));
    }
    groupBuckets.set(g.key, hMap);
  }

  let totalMatureEntries = 0;
  for (const sample of (Array.isArray(samples) ? samples : [])) {
    if (!sample || typeof sample !== 'object') continue;
    const rawTags = Array.isArray(sample.tags) ? sample.tags : [];
    const uniqueTags = [];
    const seenTags = new Set();
    for (const t of rawTags) {
      const key = typeof t === 'string' ? t.trim() : '';
      if (FACTOR_GROUP_KEY_SET.has(key) && !seenTags.has(key)) {
        seenTags.add(key);
        uniqueTags.push(key);
      }
    }
    uniqueTags.sort((a, b) => (FACTOR_GROUP_ORDER.get(a) ?? 99) - (FACTOR_GROUP_ORDER.get(b) ?? 99));
    if (uniqueTags.length === 0) continue;

    const outcomes = sample.outcomes && typeof sample.outcomes === 'object' ? sample.outcomes : {};
    for (const h of horizons) {
      const out = outcomes[h];
      if (!out || typeof out !== 'object') continue;

      if (out.status === 'pending') {
        for (const tag of uniqueTags) {
          groupBuckets.get(tag).get(h).pendingCount += 1;
        }
        continue;
      }

      if (out.status !== 'mature') continue;

      const returnRatio = Number.isFinite(Number(out.returnRatio)) && out.returnRatio !== null
        ? Number(out.returnRatio)
        : (Number.isFinite(Number(out.returnPct)) && out.returnPct !== null ? Number(out.returnPct) / 100 : NaN);
      if (!Number.isFinite(returnRatio)) continue;

      const rawDdRatio = Number.isFinite(Number(out.maxDrawdownRatio)) && out.maxDrawdownRatio !== null
        ? Number(out.maxDrawdownRatio)
        : (Number.isFinite(Number(out.maxDrawdownPct)) && out.maxDrawdownPct !== null ? Number(out.maxDrawdownPct) / 100 : 0);
      const ddRatio = Math.min(0, Number.isFinite(rawDdRatio) ? rawDdRatio : 0);

      totalMatureEntries += 1;
      for (const tag of uniqueTags) {
        const bucket = groupBuckets.get(tag).get(h);
        bucket.sampleCount += 1;
        bucket.returns.push(returnRatio);
        bucket.drawdowns.push(ddRatio);
        if (returnRatio > 0) {
          bucket.winCount += 1;
          bucket.wins.push(returnRatio);
        } else if (returnRatio < 0) {
          bucket.lossCount += 1;
          bucket.losses.push(returnRatio);
        } else {
          bucket.flatCount += 1;
        }
      }
    }
  }

  const factors = FACTOR_GROUPS.map(g => {
    const hMap = groupBuckets.get(g.key);
    const finalizedHorizons = {};
    for (const h of horizons) {
      finalizedHorizons[h] = finalizeHorizonBucket(hMap.get(h), minSample);
    }
    return {
      key: g.key,
      label: g.label,
      horizons: finalizedHorizons
    };
  });

  return {
    status: totalMatureEntries > 0 ? 'ok' : 'insufficient',
    horizons,
    minSample,
    disclaimer: FACTOR_ATTRIBUTION_DISCLAIMER,
    ...(options.counts ? { counts: options.counts } : {}),
    factors
  };
}

/**
 * Build historical factor win-rate attribution from signal events log and daily K-lines.
 * Does NOT modify scoring weights or signal event log format.
 */
async function buildFactorAttribution({
  events,
  fetchKlineBars,
  horizons = FACTOR_ATTRIBUTION_HORIZONS,
  minSample = FACTOR_ATTRIBUTION_MIN_SAMPLE,
  now = new Date(),
  retentionDays = SIGNAL_EVENT_RETENTION_DAYS,
  filePath
} = {}) {
  if (typeof fetchKlineBars !== 'function') {
    throw new Error('buildFactorAttribution requires a fetchKlineBars function');
  }

  const resolvedNow = now instanceof Date ? now : new Date(now);
  const generatedAt = Number.isFinite(resolvedNow.getTime())
    ? resolvedNow.toISOString()
    : new Date().toISOString();
  const normHorizons = normalizeHorizons(horizons);
  const resolvedMinSample = Number.isInteger(Number(minSample)) && Number(minSample) > 0
    ? Math.floor(Number(minSample))
    : FACTOR_ATTRIBUTION_MIN_SAMPLE;

  let sourceEvents;
  if (events !== undefined) {
    sourceEvents = Array.isArray(events) ? events : [];
  } else {
    const log = readSignalEventLog(filePath ? { filePath } : {});
    const { kept } = pruneOldEvents(log.events, resolvedNow, retentionDays);
    sourceEvents = kept;
  }

  const counts = {
    rawEventCount: sourceEvents.length,
    dedupedSampleCount: 0,
    excludedSimOrNoData: 0,
    noFactorData: 0,
    noEntryBar: 0,
    klineUnavailable: 0
  };

  // Deduplicate valid events by date+symbol across strategies; union positive factor tags.
  const dedupedMap = new Map();
  let unkeyedNoEntryCount = 0;

  for (const ev of sourceEvents) {
    if (!ev || typeof ev !== 'object') {
      counts.excludedSimOrNoData += 1;
      continue;
    }
    if (isExcludedSource(ev.source)) {
      counts.excludedSimOrNoData += 1;
      continue;
    }
    const symbol = typeof ev.symbol === 'string' ? ev.symbol.trim() : '';
    const dateStr = resolveEventDateStr(ev);
    if (!symbol || !dateStr) {
      unkeyedNoEntryCount += 1;
      continue;
    }

    const dedupKey = `${dateStr}::${symbol}`;
    if (!dedupedMap.has(dedupKey)) {
      dedupedMap.set(dedupKey, {
        date: dateStr,
        symbol,
        hasFactorBreakdown: false,
        tagSet: new Set()
      });
    }
    const entry = dedupedMap.get(dedupKey);
    if (hasValidFactorBreakdown(ev)) {
      entry.hasFactorBreakdown = true;
      for (const tag of extractFactorTags(ev)) {
        entry.tagSet.add(tag);
      }
    }
  }

  const dedupedEntries = [...dedupedMap.values()];
  counts.dedupedSampleCount = dedupedEntries.length;
  counts.noEntryBar += unkeyedNoEntryCount;

  const eligibleEntries = [];
  const symbolsToFetch = new Set();

  for (const entry of dedupedEntries) {
    if (!entry.hasFactorBreakdown) {
      counts.noFactorData += 1;
      continue;
    }
    const tags = FACTOR_GROUPS.map(g => g.key).filter(k => entry.tagSet.has(k));
    if (tags.length === 0) {
      continue;
    }
    eligibleEntries.push({ ...entry, tags });
    symbolsToFetch.add(entry.symbol);
  }

  // Fetch daily bars once per unique symbol in batches <= 8.
  const barsBySymbol = new Map();
  const uniqueSymbols = [...symbolsToFetch];
  for (let i = 0; i < uniqueSymbols.length; i += KLINE_FETCH_BATCH_SIZE) {
    const batch = uniqueSymbols.slice(i, i + KLINE_FETCH_BATCH_SIZE);
    await Promise.all(batch.map(async symbol => {
      try {
        const res = await fetchKlineBars(symbol, KLINE_FETCH_PERIOD, KLINE_FETCH_COUNT);
        const source = String(res?.source || '').trim().toLowerCase();
        const bars = Array.isArray(res?.bars) ? res.bars : null;
        if (!bars || bars.length === 0 || isExcludedSource(source)) {
          barsBySymbol.set(symbol, { ok: false, bars: null, source: source || 'no_data' });
          return;
        }
        barsBySymbol.set(symbol, { ok: true, bars, source: source || 'unknown' });
      } catch {
        barsBySymbol.set(symbol, { ok: false, bars: null, source: 'error' });
      }
    }));
  }

  const evaluatedSamples = [];
  for (const entry of eligibleEntries) {
    const klineRes = barsBySymbol.get(entry.symbol);
    if (!klineRes || !klineRes.ok) {
      counts.klineUnavailable += 1;
      continue;
    }
    const evalResult = evaluateEventOutcome({ date: entry.date, symbol: entry.symbol }, klineRes.bars, normHorizons);
    if (evalResult.status === 'no_entry_bar') {
      counts.noEntryBar += 1;
      continue;
    }
    evaluatedSamples.push({
      date: entry.date,
      symbol: entry.symbol,
      tags: entry.tags,
      entryPrice: evalResult.entryPrice,
      outcomes: evalResult.outcomes
    });
  }

  const aggregated = aggregateFactorAttribution(evaluatedSamples, {
    horizons: normHorizons,
    minSample: resolvedMinSample,
    counts
  });

  return {
    status: aggregated.status,
    generatedAt,
    horizons: aggregated.horizons,
    minSample: aggregated.minSample,
    disclaimer: aggregated.disclaimer,
    counts,
    factors: aggregated.factors
  };
}

module.exports = {
  FACTOR_ATTRIBUTION_HORIZONS,
  FACTOR_ATTRIBUTION_MIN_SAMPLE,
  FACTOR_ATTRIBUTION_DISCLAIMER,
  extractFactorTags,
  evaluateEventOutcome,
  aggregateFactorAttribution,
  buildFactorAttribution
};
