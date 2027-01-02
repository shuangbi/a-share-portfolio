'use strict';

/**
 * Intraday Microstructure & VWAP Hugging Engine (日内微观承接：VWAP 贴合度 + 量价异常)
 * Pure descriptive module only. Never predicts, recommends, or alters thresholds,
 * weights, scores, rankings, or positions.
 * Missing or simulated data is surfaced explicitly as no_data / null (never 0 / 0.5).
 */

const { normalizeSymbol, getBoardInfo } = require('./aShareCatalog');

const VWAP_BANDS = Object.freeze({
  strongAbove: 0.25,
  huggingAbove: 0,
  pullback: -0.35
});

const VWAP_BAND_LABELS = Object.freeze({
  strong_above: '站稳上方',
  hugging_above: '贴合上方',
  pullback: '回踩均价下方贴合',
  below: '明显低于均价'
});

const TURNOVER_EXTREME_PCT = 90;
const TURNOVER_LOOKBACK_DAYS = 20;
const TURNOVER_MIN_SAMPLE_DAYS = 10;

const UPPER_SHADOW_THRESHOLDS = Object.freeze({
  minShadowPct: 1.2,
  bodyMultiplier: 1.8
});

const FLOW_DIVERGENCE_THRESHOLDS = Object.freeze({
  devPctMin: 0.25,
  tickFlowMax: 0.38
});

const DIP_ABSORPTION_THRESHOLDS = Object.freeze({
  devPctMax: -0.35,
  tickFlowMin: 0.62
});

const VOLUME_PROXY_DISCLOSURE = '量能分位（换手代理，假设流通股本近20日不变）';

const INTRADAY_MICRO_DISCLAIMER =
  '描述性统计，不构成预测或投资推荐，不调整任何阈值、权重、评分、排序或仓位；' +
  'VWAP 为当日成交额/成交量均价；Tick 流向为本服务采样窗口内方向成交量占比（首次采样可能缺失）；' +
  '历史日线无换手率字段时采用量能分位作为换手代理（假设流通股本近20日不变）。';

function toFiniteNumber(val) {
  if (typeof val === 'number') {
    return Number.isFinite(val) ? val : null;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function toFiniteNonNegative(val) {
  const n = toFiniteNumber(val);
  return n !== null && n >= 0 ? n : null;
}

function toFinitePositive(val) {
  const n = toFiniteNumber(val);
  return n !== null && n > 0 ? n : null;
}

function roundTo(val, digits = 1) {
  const r = Number(val.toFixed(digits));
  return Object.is(r, -0) ? 0 : r;
}

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function normalizeAsOf(nowOpt) {
  try {
    const raw = typeof nowOpt === 'function' ? nowOpt() : nowOpt;
    if (raw instanceof Date) {
      return Number.isNaN(raw.getTime()) ? new Date().toISOString() : raw.toISOString();
    }
    if (typeof raw === 'number' || typeof raw === 'string') {
      const d = new Date(raw);
      return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
    }
  } catch {
    // fallback below
  }
  return new Date().toISOString();
}

function getBeijingDateStrFromIso(isoOrDate) {
  try {
    const d = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate);
    if (Number.isNaN(d.getTime())) return null;
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(d);
  } catch {
    return null;
  }
}

function extractBarDate(bar) {
  if (!isPlainObject(bar)) return null;
  const raw = typeof bar.date === 'string' && bar.date.trim()
    ? bar.date.trim()
    : (typeof bar.time === 'string' ? bar.time.trim() : '');
  const m = raw.match(/^(\d{4})[-/](\d{2})[-/](\d{2})/);
  if (!m) return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

function formatErrorBrief(err) {
  const raw = err?.message || String(err || '未知错误');
  return raw.replace(/\s+/g, ' ').trim().slice(0, 80);
}

function normalizeCodeSym(raw) {
  if (typeof raw !== 'string') return null;
  const s = normalizeSymbol(raw);
  return s || null;
}

function isIndexSymbol(sym) {
  if (!sym) return false;
  try {
    return Boolean(getBoardInfo(sym).isIndex);
  } catch {
    return false;
  }
}

/**
 * Classify VWAP deviation percentage into descriptive bands (reuses signalEngine 0.25 / -0.35 boundaries).
 * Does not modify signalEngine scoring.
 */
function classifyVwapBand(devPct) {
  const dev = toFiniteNumber(devPct);
  if (dev === null) return null;
  if (dev >= VWAP_BANDS.strongAbove) {
    return { key: 'strong_above', label: VWAP_BAND_LABELS.strong_above };
  }
  if (dev >= VWAP_BANDS.huggingAbove) {
    return { key: 'hugging_above', label: VWAP_BAND_LABELS.hugging_above };
  }
  if (dev >= VWAP_BANDS.pullback) {
    return { key: 'pullback', label: VWAP_BAND_LABELS.pullback };
  }
  return { key: 'below', label: VWAP_BAND_LABELS.below };
}

/**
 * Select up to `lookback` prior daily bars strictly before `todayStr`.
 * - If the last bar's date === todayStr (intraday partial bar), drop it and take preceding `lookback` bars.
 * - If the last bar's date < todayStr (yesterday or earlier), take the last `lookback` bars.
 * Deduplicates by YYYY-MM-DD (keeping latest entry) and sorts ascending.
 */
function selectPriorBars(bars, todayStr = null, lookback = TURNOVER_LOOKBACK_DAYS) {
  if (!Array.isArray(bars) || bars.length === 0) return [];
  const cap = Number.isInteger(lookback) && lookback > 0 ? lookback : TURNOVER_LOOKBACK_DAYS;
  const normToday = typeof todayStr === 'string' && /^\d{4}[-/]\d{2}[-/]\d{2}/.test(todayStr.trim())
    ? todayStr.trim().slice(0, 10).replace(/\//g, '-')
    : null;

  const byDate = new Map();
  let datedCount = 0;
  for (const bar of bars) {
    if (!isPlainObject(bar)) continue;
    const d = extractBarDate(bar);
    if (d) {
      datedCount += 1;
      byDate.set(d, bar);
    }
  }

  if (datedCount === 0) {
    return bars.filter(isPlainObject).slice(-cap);
  }

  const sortedDates = [...byDate.keys()].sort();
  const filteredDates = normToday
    ? sortedDates.filter(d => d < normToday)
    : sortedDates;

  return filteredDates.slice(-cap).map(d => byDate.get(d));
}

function calcPercentileRank(todayVal, priorVals) {
  const today = toFiniteNonNegative(todayVal);
  const priors = Array.isArray(priorVals)
    ? priorVals.map(toFiniteNonNegative).filter(v => v !== null)
    : [];
  const sampleDays = priors.length;

  if (today === null) {
    return { percentile: null, sampleDays, reason: 'today_missing' };
  }
  if (sampleDays < TURNOVER_MIN_SAMPLE_DAYS) {
    return {
      percentile: null,
      sampleDays,
      reason: sampleDays === 0 ? 'no_prior_samples' : 'insufficient_samples'
    };
  }

  let lessCount = 0;
  let equalCount = 0;
  for (const p of priors) {
    if (p < today) lessCount += 1;
    else if (p === today) equalCount += 1;
  }
  const pct = ((lessCount + 0.5 * equalCount) / sampleDays) * 100;
  return { percentile: roundTo(pct, 1), sampleDays, reason: null };
}

/**
 * Compute 20-day turnover percentile.
 * Formula: pct = (#{prior < today} + 0.5 * #{prior == today}) / n * 100 (1 decimal place).
 * Prefers true turnover (`basis: 'turnover'`); falls back to volume proxy (`basis: 'volume_proxy'`);
 * returns null when neither has >= 10 valid prior samples and a finite non-negative today value.
 */
function computeTurnoverPercentile({
  todayTurnoverPct = null,
  priorTurnoverPcts = [],
  todayVolume = null,
  priorVolumes = []
} = {}) {
  const turnoverRes = calcPercentileRank(todayTurnoverPct, priorTurnoverPcts);
  if (turnoverRes.percentile !== null) {
    return {
      turnoverPercentile: turnoverRes.percentile,
      percentileBasis: 'turnover',
      sampleDays: turnoverRes.sampleDays,
      basisLabel: '20日换手率分位',
      reason: null
    };
  }

  const volumeRes = calcPercentileRank(todayVolume, priorVolumes);
  if (volumeRes.percentile !== null) {
    return {
      turnoverPercentile: volumeRes.percentile,
      percentileBasis: 'volume_proxy',
      sampleDays: volumeRes.sampleDays,
      basisLabel: VOLUME_PROXY_DISCLOSURE,
      reason: null
    };
  }

  const bestSamples = Math.max(turnoverRes.sampleDays, volumeRes.sampleDays);
  let reason = '换手与量能数据均不可用';
  if (turnoverRes.reason === 'insufficient_samples' || volumeRes.reason === 'insufficient_samples') {
    reason = `样本不足（${bestSamples}/${TURNOVER_MIN_SAMPLE_DAYS}日）`;
  } else if (toFiniteNonNegative(todayTurnoverPct) === null && toFiniteNonNegative(todayVolume) === null) {
    reason = '当日换手率与成交量缺失';
  } else if (bestSamples === 0) {
    reason = '历史日线样本缺失';
  }

  return {
    turnoverPercentile: null,
    percentileBasis: null,
    sampleDays: bestSamples,
    basisLabel: null,
    reason
  };
}

/**
 * Compute upper shadow warning (reuses Upthrust magnitude, purely descriptive).
 * upperShadow = high - max(open, price), shadowPct = upperShadow / price * 100.
 * Alert iff shadowPct >= 1.2 and (body === 0 ? upperShadow > 0 : upperShadow > 1.8 * body).
 */
function computeUpperShadow({ open, price, high } = {}) {
  const o = toFiniteNumber(open);
  const p = toFinitePositive(price);
  const h = toFiniteNumber(high);
  if (o === null || p === null || h === null) {
    return { upperShadow: null, upperShadowPct: null, body: null, alert: false, valid: false };
  }
  const topBody = Math.max(o, p);
  if (h < topBody) {
    return { upperShadow: null, upperShadowPct: null, body: null, alert: false, valid: false };
  }
  const upperShadow = h - topBody;
  const body = Math.abs(p - o);
  const shadowPctRaw = (upperShadow / p) * 100;
  const shadowPct = roundTo(shadowPctRaw, 2);
  const eps = 1e-12;
  const ratioOk = body === 0
    ? upperShadow > eps
    : upperShadow > UPPER_SHADOW_THRESHOLDS.bodyMultiplier * body + eps;
  const pctOk = shadowPctRaw >= UPPER_SHADOW_THRESHOLDS.minShadowPct - eps;
  return {
    upperShadow: roundTo(upperShadow, 4),
    upperShadowPct: shadowPct,
    body: roundTo(body, 4),
    alert: Boolean(pctOk && ratioOk),
    valid: true
  };
}

/**
 * Evaluate a single symbol's intraday microstructure, VWAP band, turnover percentile,
 * upper shadow warning, and descriptive volume/price anomaly flags.
 */
function evaluateIntradaySymbol(item = {}) {
  const safe = isPlainObject(item) ? item : {};
  const symbol = typeof safe.symbol === 'string' && safe.symbol.trim()
    ? safe.symbol.trim().toLowerCase()
    : '';
  const name = typeof safe.name === 'string' && safe.name.trim() ? safe.name.trim() : (symbol || '—');
  const groups = Array.isArray(safe.groups) ? [...new Set(safe.groups.filter(Boolean))] : [];
  const hitCount = toFiniteNonNegative(safe.hitCount);
  const source = typeof safe.source === 'string' && safe.source.trim() ? safe.source.trim() : null;
  const blockedSource = source === 'sim' || source === 'no_data';

  const missing = [];
  if (Array.isArray(safe.extraMissing)) {
    for (const m of safe.extraMissing) {
      if (typeof m === 'string' && m.trim()) missing.push(m.trim());
    }
  }

  const price = blockedSource ? null : toFinitePositive(safe.price);
  const changePct = blockedSource ? null : toFiniteNumber(safe.changePct);
  const open = blockedSource ? null : toFiniteNumber(safe.open);
  const high = blockedSource ? null : toFiniteNumber(safe.high);
  const vwap = blockedSource ? null : toFinitePositive(safe.vwap);
  const vwapDevPct = blockedSource ? null : toFiniteNumber(safe.vwapDevPct);
  const tickFlowRatio = blockedSource ? null : toFiniteNumber(safe.tickFlowRatio);
  const orderImbalance = blockedSource ? null : toFiniteNumber(safe.orderImbalance);
  const turnoverRate = blockedSource ? null : toFiniteNonNegative(safe.turnoverRate);
  const todayVolume = blockedSource ? null : toFiniteNonNegative(safe.volume);

  if (blockedSource) {
    missing.push(`行情不可用（source=${source}）`);
  } else if (price === null) {
    missing.push('现价缺失');
  }

  const bandInfo = vwapDevPct !== null ? classifyVwapBand(vwapDevPct) : null;
  if (!blockedSource && vwapDevPct === null) {
    missing.push('VWAP偏离缺失（缺成交量额）');
  }
  if (!blockedSource && tickFlowRatio === null) {
    missing.push('Tick流向缺失（首次采样或无方向量）');
  }
  if (!blockedSource && orderImbalance === null) {
    missing.push('委比缺失');
  }

  // Turnover 20-day percentile (true turnover or volume proxy)
  let pctInfo = {
    turnoverPercentile: null,
    percentileBasis: null,
    sampleDays: 0,
    basisLabel: null,
    reason: null
  };
  if (blockedSource) {
    pctInfo.reason = '行情不可用';
  } else if (isPlainObject(safe.turnoverStats)) {
    pctInfo = {
      turnoverPercentile: toFiniteNumber(safe.turnoverStats.turnoverPercentile),
      percentileBasis: safe.turnoverStats.percentileBasis || null,
      sampleDays: toFiniteNonNegative(safe.turnoverStats.sampleDays) ?? 0,
      basisLabel: safe.turnoverStats.basisLabel || null,
      reason: safe.turnoverStats.reason || null
    };
  } else {
    const priorBars = Array.isArray(safe.priorBars) ? safe.priorBars : null;
    const priorTurnoverPcts = Array.isArray(safe.priorTurnoverPcts)
      ? safe.priorTurnoverPcts
      : (priorBars ? priorBars.map(b => b?.turnoverPct) : []);
    const priorVolumes = Array.isArray(safe.priorVolumes)
      ? safe.priorVolumes
      : (priorBars ? priorBars.map(b => b?.volume) : []);
    pctInfo = computeTurnoverPercentile({
      todayTurnoverPct: turnoverRate,
      priorTurnoverPcts,
      todayVolume,
      priorVolumes
    });
  }
  if (!blockedSource && pctInfo.turnoverPercentile === null && pctInfo.reason) {
    missing.push(`换手分位缺失（${pctInfo.reason}）`);
  }

  // Upper shadow warning
  const shadow = blockedSource
    ? { upperShadow: null, upperShadowPct: null, body: null, alert: false, valid: false }
    : computeUpperShadow({ open, price, high });
  if (!blockedSource && !shadow.valid) {
    missing.push('上影线缺失（OHLC不完整）');
  }

  // Five descriptive flags (tick-dependent flags never fire when tickFlowRatio is null)
  const flags = [];
  const pctVal = pctInfo.turnoverPercentile;
  const pctPrefix = pctInfo.percentileBasis === 'turnover' ? '换手分位' : '量能分位';
  const proxyNote = pctInfo.percentileBasis === 'volume_proxy' ? '（换手代理）' : '';

  if (shadow.alert) {
    flags.push({
      type: 'upper_shadow',
      label: `上影线${shadow.upperShadowPct.toFixed(2)}%`,
      detail: `上影线 ${shadow.upperShadowPct.toFixed(2)}%（≥1.2% 且超实体 1.8 倍）`
    });
  }

  const isTurnoverExtreme = pctVal !== null && pctVal >= TURNOVER_EXTREME_PCT;
  if (isTurnoverExtreme) {
    flags.push({
      type: 'turnover_extreme',
      label: `${pctPrefix}${pctVal.toFixed(1)}`,
      detail: `${pctPrefix} ${pctVal.toFixed(1)}（≥${TURNOVER_EXTREME_PCT}，近${pctInfo.sampleDays}日${proxyNote}）`
    });
  }

  const hasTickOutflow = tickFlowRatio !== null && tickFlowRatio <= FLOW_DIVERGENCE_THRESHOLDS.tickFlowMax;
  if (isTurnoverExtreme && (shadow.alert || hasTickOutflow)) {
    const reasons = [];
    if (shadow.alert) reasons.push(`上影线${shadow.upperShadowPct.toFixed(2)}%`);
    if (hasTickOutflow) reasons.push(`Tick流向${Math.round(tickFlowRatio * 100)}%`);
    flags.push({
      type: 'volume_price_anomaly',
      label: `量价异常(${reasons.join('·')})`,
      detail: `${pctPrefix}${pctVal.toFixed(1)}${proxyNote}且${reasons.join('、')}`
    });
  }

  if (
    vwapDevPct !== null &&
    vwapDevPct >= FLOW_DIVERGENCE_THRESHOLDS.devPctMin &&
    tickFlowRatio !== null &&
    tickFlowRatio <= FLOW_DIVERGENCE_THRESHOLDS.tickFlowMax
  ) {
    flags.push({
      type: 'flow_divergence',
      label: `量价背离(偏离+${vwapDevPct.toFixed(2)}%·流向${Math.round(tickFlowRatio * 100)}%)`,
      detail: `价在均价上方（+${vwapDevPct.toFixed(2)}%）但主动流出占优（Tick流向${Math.round(tickFlowRatio * 100)}%）`
    });
  }

  if (
    vwapDevPct !== null &&
    vwapDevPct <= DIP_ABSORPTION_THRESHOLDS.devPctMax &&
    tickFlowRatio !== null &&
    tickFlowRatio >= DIP_ABSORPTION_THRESHOLDS.tickFlowMin
  ) {
    flags.push({
      type: 'dip_absorption',
      label: `低位承接(偏离${vwapDevPct.toFixed(2)}%·流向${Math.round(tickFlowRatio * 100)}%)`,
      detail: `均价下方（${vwapDevPct.toFixed(2)}%）主动买入占优（Tick流向${Math.round(tickFlowRatio * 100)}%），仅描述承接现象`
    });
  }

  return {
    symbol,
    name,
    groups,
    hitCount: hitCount !== null ? hitCount : null,
    source: source || 'no_data',
    price,
    changePct,
    vwap,
    vwapDevPct: vwapDevPct !== null ? roundTo(vwapDevPct, 2) : null,
    band: bandInfo ? bandInfo.key : null,
    bandLabel: bandInfo ? bandInfo.label : null,
    tickFlowRatio: tickFlowRatio !== null ? roundTo(tickFlowRatio, 2) : null,
    orderImbalance: orderImbalance !== null ? roundTo(orderImbalance, 2) : null,
    turnoverRate: turnoverRate !== null ? roundTo(turnoverRate, 2) : null,
    turnoverPercentile: pctVal,
    percentileBasis: pctInfo.percentileBasis,
    percentileBasisLabel: pctInfo.basisLabel,
    sampleDays: pctInfo.sampleDays,
    upperShadowPct: shadow.upperShadowPct,
    flags,
    missing: [...new Set(missing)]
  };
}

function computeAggregate(list, groupOptions = {}) {
  const totalCount = list.length;
  const validItems = list.filter(item =>
    item &&
    item.source !== 'sim' &&
    item.source !== 'no_data' &&
    toFiniteNumber(item.vwapDevPct) !== null
  );
  const validCount = validItems.length;
  const missingCount = totalCount - validCount;
  const flaggedCount = list.filter(item => Array.isArray(item?.flags) && item.flags.length > 0).length;

  const bandCounts = {
    strong_above: 0,
    hugging_above: 0,
    pullback: 0,
    below: 0
  };

  if (validCount === 0) {
    const emptyReason = totalCount === 0
      ? (groupOptions.emptyReason || '无候选标的')
      : '有效 VWAP 标的为 0（行情缺失/sim 或无成交量额）';
    return {
      status: 'no_data',
      totalCount,
      validCount: 0,
      missingCount,
      aboveCount: null,
      aboveRatioPct: null,
      strongAboveCount: null,
      huggingAboveCount: null,
      pullbackCount: null,
      belowCount: null,
      pullbackAvgDevPct: null,
      deepestPullback: null,
      flaggedCount,
      bandCounts,
      reason: emptyReason,
      ...(totalCount === 0 && groupOptions.emptyReason ? { emptyReason: groupOptions.emptyReason } : {})
    };
  }

  let aboveCount = 0;
  let strongAboveCount = 0;
  let huggingAboveCount = 0;
  let pullbackCount = 0;
  let belowCount = 0;
  const negItems = [];

  for (const item of validItems) {
    const dev = Number(item.vwapDevPct);
    if (dev >= VWAP_BANDS.strongAbove) {
      aboveCount += 1;
      strongAboveCount += 1;
      bandCounts.strong_above += 1;
    } else if (dev >= VWAP_BANDS.huggingAbove) {
      aboveCount += 1;
      huggingAboveCount += 1;
      bandCounts.hugging_above += 1;
    } else if (dev >= VWAP_BANDS.pullback) {
      pullbackCount += 1;
      bandCounts.pullback += 1;
      negItems.push(item);
    } else {
      belowCount += 1;
      bandCounts.below += 1;
      negItems.push(item);
    }
  }

  let pullbackAvgDevPct = null;
  let deepestPullback = null;
  if (negItems.length > 0) {
    const sum = negItems.reduce((acc, it) => acc + Number(it.vwapDevPct), 0);
    pullbackAvgDevPct = roundTo(sum / negItems.length, 2);
    let deepest = negItems[0];
    for (let i = 1; i < negItems.length; i++) {
      if (Number(negItems[i].vwapDevPct) < Number(deepest.vwapDevPct)) {
        deepest = negItems[i];
      }
    }
    deepestPullback = {
      symbol: deepest.symbol,
      name: deepest.name,
      vwapDevPct: roundTo(Number(deepest.vwapDevPct), 2)
    };
  }

  return {
    status: 'ok',
    totalCount,
    validCount,
    missingCount,
    aboveCount,
    aboveRatioPct: roundTo((aboveCount / validCount) * 100, 1),
    strongAboveCount,
    huggingAboveCount,
    pullbackCount,
    belowCount,
    pullbackAvgDevPct,
    deepestPullback,
    flaggedCount,
    bandCounts,
    reason: null
  };
}

/**
 * Pure summary aggregation across evaluated intraday symbol items.
 * Deduplicates `overall` by symbol while keeping `watchlist` and `resonance` groups separate
 * (the same symbol may appear in both groups).
 */
function summarizeIntradayMicro(items = [], options = {}) {
  const safeOpts = isPlainObject(options) ? options : {};
  const asOf = normalizeAsOf(safeOpts.asOf !== undefined ? safeOpts.asOf : safeOpts.now);
  const meta = isPlainObject(safeOpts.meta) ? safeOpts.meta : {};
  const rawList = Array.isArray(items) ? items : [];

  // Deduplicate by symbol (preserve merged groups & max hitCount)
  const bySymbol = new Map();
  for (const raw of rawList) {
    if (!isPlainObject(raw)) continue;
    const isEvaluated = typeof raw.band !== 'undefined' && Array.isArray(raw.flags) && Array.isArray(raw.missing);
    const ev = isEvaluated ? raw : evaluateIntradaySymbol(raw);
    const key = ev.symbol || `${ev.name}#${bySymbol.size}`;
    if (!bySymbol.has(key)) {
      bySymbol.set(key, {
        ...ev,
        groups: [...ev.groups]
      });
    } else {
      const prev = bySymbol.get(key);
      const mergedGroups = [...new Set([...prev.groups, ...ev.groups])];
      const mergedHit = Math.max(prev.hitCount ?? 0, ev.hitCount ?? 0) || null;
      const keepNew = (prev.vwapDevPct === null && ev.vwapDevPct !== null);
      const base = keepNew ? ev : prev;
      bySymbol.set(key, {
        ...base,
        groups: mergedGroups,
        hitCount: mergedHit
      });
    }
  }

  const symbols = [...bySymbol.values()];
  const watchlistItems = symbols.filter(s => s.groups.includes('watchlist'));
  const resonanceItems = symbols.filter(s => s.groups.includes('resonance'));

  const overall = computeAggregate(symbols);
  const groups = {
    watchlist: computeAggregate(watchlistItems, { emptyReason: '自选股为空（或剔除指数后为空）' }),
    resonance: computeAggregate(resonanceItems, { emptyReason: '当日无多策略共振标的' })
  };

  const missing = [];
  if (Array.isArray(meta.errors)) {
    for (const errText of meta.errors) {
      if (typeof errText === 'string' && errText.trim()) missing.push(errText.trim());
    }
  }
  if (meta.watchlistTruncated > 0) {
    missing.push(`自选股共 ${meta.watchlistTotal} 只，已截断至前 ${meta.watchlistUsed} 只`);
  }
  for (const symItem of symbols) {
    const isVwapMissing = symItem.source === 'sim' || symItem.source === 'no_data' || symItem.vwapDevPct === null;
    if (isVwapMissing) {
      const label = symItem.name || symItem.symbol;
      const detail = symItem.missing.length > 0 ? symItem.missing[0] : 'VWAP缺失';
      missing.push(`${label}：${detail}`);
    }
  }
  if (overall.status === 'no_data' && missing.length === 0 && overall.reason) {
    missing.push(overall.reason);
  }

  const usesVolumeProxy = symbols.some(s => s.percentileBasis === 'volume_proxy');
  const percentileNote = usesVolumeProxy ? VOLUME_PROXY_DISCLOSURE : null;

  return {
    status: overall.status,
    asOf,
    overall,
    groups,
    symbols,
    meta: {
      watchlistTotal: meta.watchlistTotal ?? watchlistItems.length,
      watchlistUsed: meta.watchlistUsed ?? watchlistItems.length,
      watchlistTruncated: meta.watchlistTruncated ?? 0,
      maxWatchlist: meta.maxWatchlist ?? 30,
      resonanceCount: resonanceItems.length,
      maxResonance: meta.maxResonance ?? 5,
      quoteSource: meta.quoteSource || (overall.status === 'ok' ? 'live' : 'no_data'),
      percentileNote
    },
    missing,
    disclaimer: INTRADAY_MICRO_DISCLAIMER
  };
}

async function mapWithConcurrency(list, limit, worker) {
  const results = new Array(list.length);
  const maxConc = Math.max(1, Math.min(Number(limit) || 1, list.length || 1));
  let cursor = 0;

  async function runOne() {
    while (cursor < list.length) {
      const idx = cursor++;
      results[idx] = await worker(list[idx], idx);
    }
  }

  const workers = [];
  for (let i = 0; i < maxConc; i++) workers.push(runOne());
  await Promise.all(workers);
  return results;
}

/**
 * Async builder with full dependency injection.
 * Never throws; never performs network access when fetch deps are omitted.
 */
async function buildIntradayMicro(deps = {}) {
  const safeDeps = isPlainObject(deps) ? deps : {};
  const asOf = normalizeAsOf(safeDeps.now);
  const todayStr = getBeijingDateStrFromIso(asOf);
  const maxWatchlist = Number.isInteger(safeDeps.maxWatchlist) && safeDeps.maxWatchlist > 0
    ? safeDeps.maxWatchlist
    : 30;
  const maxResonance = Number.isInteger(safeDeps.maxResonance) && safeDeps.maxResonance > 0
    ? safeDeps.maxResonance
    : 5;
  const dailyConcurrency = Number.isInteger(safeDeps.dailyConcurrency) && safeDeps.dailyConcurrency > 0
    ? Math.min(6, safeDeps.dailyConcurrency)
    : 6;

  const getWatchlist = typeof safeDeps.getWatchlist === 'function' ? safeDeps.getWatchlist : null;
  const getResonanceTop = typeof safeDeps.getResonanceTop === 'function' ? safeDeps.getResonanceTop : null;
  const fetchQuotes = typeof safeDeps.fetchQuotes === 'function' ? safeDeps.fetchQuotes : null;
  const fetchDailyBars = typeof safeDeps.fetchDailyBars === 'function' ? safeDeps.fetchDailyBars : null;

  const errors = [];

  if (!fetchQuotes) {
    errors.push('未注入行情数据源，无法计算日内承接');
    return summarizeIntradayMicro([], {
      asOf,
      meta: {
        watchlistTotal: 0,
        watchlistUsed: 0,
        watchlistTruncated: 0,
        maxWatchlist,
        maxResonance,
        quoteSource: 'no_data',
        errors
      }
    });
  }

  // 1. Gather watchlist (normalized, indices stripped, capped at maxWatchlist)
  let rawWatchlist = [];
  if (getWatchlist) {
    try {
      const res = await getWatchlist();
      rawWatchlist = Array.isArray(res) ? res : [];
    } catch (err) {
      errors.push(`自选列表读取失败（${formatErrorBrief(err)}）`);
    }
  }
  const watchDedup = [];
  const watchSeen = new Set();
  for (const raw of rawWatchlist) {
    const sym = normalizeCodeSym(typeof raw === 'string' ? raw : raw?.symbol);
    if (!sym || isIndexSymbol(sym) || watchSeen.has(sym)) continue;
    watchSeen.add(sym);
    watchDedup.push(sym);
  }
  const watchlistTotal = watchDedup.length;
  const watchlistUsedSyms = watchDedup.slice(0, maxWatchlist);
  const watchlistTruncated = Math.max(0, watchlistTotal - watchlistUsedSyms.length);

  // 2. Gather resonance Top (strictly isResonance === true, capped at maxResonance)
  let rawResonance = [];
  if (getResonanceTop) {
    try {
      const res = await getResonanceTop();
      rawResonance = Array.isArray(res) ? res : [];
    } catch (err) {
      errors.push(`共振标的读取失败（${formatErrorBrief(err)}）`);
    }
  }
  const resEntries = [];
  const resSeen = new Set();
  for (const r of rawResonance) {
    if (!isPlainObject(r) || r.isResonance !== true) continue;
    const sym = normalizeCodeSym(r.symbol);
    if (!sym || isIndexSymbol(sym) || resSeen.has(sym)) continue;
    resSeen.add(sym);
    resEntries.push({
      symbol: sym,
      name: typeof r.name === 'string' && r.name.trim() ? r.name.trim() : null,
      hitCount: toFiniteNonNegative(r.hitCount)
    });
    if (resEntries.length >= maxResonance) break;
  }

  // 3. Merge unique symbols while preserving group membership
  const targetMap = new Map();
  for (const sym of watchlistUsedSyms) {
    targetMap.set(sym, { symbol: sym, name: null, groups: ['watchlist'], hitCount: null });
  }
  for (const r of resEntries) {
    if (targetMap.has(r.symbol)) {
      const entry = targetMap.get(r.symbol);
      if (!entry.groups.includes('resonance')) entry.groups.push('resonance');
      entry.hitCount = r.hitCount;
      if (!entry.name && r.name) entry.name = r.name;
    } else {
      targetMap.set(r.symbol, { symbol: r.symbol, name: r.name, groups: ['resonance'], hitCount: r.hitCount });
    }
  }

  const targets = [...targetMap.values()];
  if (targets.length === 0) {
    return summarizeIntradayMicro([], {
      asOf,
      meta: {
        watchlistTotal,
        watchlistUsed: watchlistUsedSyms.length,
        watchlistTruncated,
        maxWatchlist,
        maxResonance,
        quoteSource: 'no_data',
        errors
      }
    });
  }

  // 4. Fetch live quotes (block sim / no_data)
  let quotesMap = new Map();
  let quoteSource = 'no_data';
  try {
    const qRes = await fetchQuotes(targets.map(t => t.symbol));
    if (qRes instanceof Map) {
      quotesMap = qRes;
      quoteSource = quotesMap.size > 0 ? 'live' : 'no_data';
    } else if (isPlainObject(qRes) && qRes.map instanceof Map) {
      quoteSource = typeof qRes.source === 'string' && qRes.source.trim() ? qRes.source.trim() : 'no_data';
      if (quoteSource !== 'sim' && quoteSource !== 'no_data') {
        quotesMap = qRes.map;
      } else {
        errors.push(`行情数据源不可用（source=${quoteSource}）`);
        if (typeof qRes.sourceErrorSummary === 'string' && qRes.sourceErrorSummary.trim()) {
          errors.push(qRes.sourceErrorSummary.trim());
        }
      }
    } else if (isPlainObject(qRes)) {
      for (const [k, v] of Object.entries(qRes)) {
        if (isPlainObject(v)) quotesMap.set(k, v);
      }
      quoteSource = quotesMap.size > 0 ? 'live' : 'no_data';
    }
  } catch (err) {
    quoteSource = 'no_data';
    errors.push(`行情获取失败（${formatErrorBrief(err)}）`);
  }

  // 5. Fetch daily bars concurrently (<= 6) for valid quoted symbols only
  const dailyResults = await mapWithConcurrency(targets, dailyConcurrency, async target => {
    const q = quotesMap.get(target.symbol);
    const qSrc = q?.source || (quoteSource !== 'sim' && quoteSource !== 'no_data' ? quoteSource : 'no_data');
    if (!fetchDailyBars || !q || qSrc === 'sim' || qSrc === 'no_data') {
      return { bars: null, source: null, error: null };
    }
    try {
      const dRes = await fetchDailyBars(target.symbol);
      if (Array.isArray(dRes)) {
        return { bars: dRes, source: 'daily', error: null };
      }
      if (isPlainObject(dRes)) {
        const dSrc = typeof dRes.source === 'string' ? dRes.source.trim() : 'daily';
        if (dSrc === 'sim' || dSrc === 'no_data') {
          return { bars: null, source: dSrc, error: `日线不可用（source=${dSrc}）` };
        }
        return { bars: Array.isArray(dRes.bars) ? dRes.bars : [], source: dSrc, error: null };
      }
      return { bars: null, source: 'no_data', error: '日线响应格式异常' };
    } catch (err) {
      return { bars: null, source: 'no_data', error: `日线获取失败（${formatErrorBrief(err)}）` };
    }
  });

  // 6. Evaluate each symbol
  const evaluated = targets.map((target, idx) => {
    const q = quotesMap.get(target.symbol);
    const dInfo = dailyResults[idx];
    const resolvedSource = q
      ? (q.source || (quoteSource !== 'sim' && quoteSource !== 'no_data' ? quoteSource : 'no_data'))
      : 'no_data';
    const micro = isPlainObject(q?.micro) ? q.micro : {};
    const extraMissing = [];
    if (dInfo?.error) extraMissing.push(dInfo.error);
    const priorBars = Array.isArray(dInfo?.bars)
      ? selectPriorBars(dInfo.bars, todayStr, TURNOVER_LOOKBACK_DAYS)
      : [];

    return evaluateIntradaySymbol({
      symbol: target.symbol,
      name: q?.name || target.name || target.symbol,
      groups: target.groups,
      hitCount: target.hitCount,
      source: resolvedSource,
      price: q?.price ?? null,
      changePct: q?.changePct ?? null,
      open: q?.open ?? null,
      high: q?.high ?? null,
      volume: q?.volume ?? null,
      turnoverRate: (q?.source === 'tencent' && !(toFiniteNumber(q?.turnoverRate) > 0))
        ? null
        : (q?.turnoverRate ?? null),
      vwap: micro.vwap ?? q?.vwap ?? null,
      vwapDevPct: micro.vwapDevPct ?? q?.vwapDevPct ?? null,
      tickFlowRatio: micro.tickFlowRatio ?? q?.tickFlowRatio ?? null,
      orderImbalance: micro.orderImbalance ?? q?.orderImbalance ?? null,
      priorBars,
      extraMissing
    });
  });

  return summarizeIntradayMicro(evaluated, {
    asOf,
    meta: {
      watchlistTotal,
      watchlistUsed: watchlistUsedSyms.length,
      watchlistTruncated,
      maxWatchlist,
      maxResonance,
      quoteSource,
      errors
    }
  });
}

module.exports = {
  VWAP_BANDS,
  VWAP_BAND_LABELS,
  TURNOVER_EXTREME_PCT,
  TURNOVER_LOOKBACK_DAYS,
  TURNOVER_MIN_SAMPLE_DAYS,
  UPPER_SHADOW_THRESHOLDS,
  VOLUME_PROXY_DISCLOSURE,
  INTRADAY_MICRO_DISCLAIMER,
  classifyVwapBand,
  selectPriorBars,
  computeTurnoverPercentile,
  computeUpperShadow,
  evaluateIntradaySymbol,
  summarizeIntradayMicro,
  buildIntradayMicro
};
