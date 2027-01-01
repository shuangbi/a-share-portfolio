/**
 * Portfolio Risk Analytics Engine (read-only pure analytics + digest NAV loader).
 *
 * Covers:
 * 1. Concentration: Top1 / Top3 / Top5 weights + HHI (0-10000 scale, market-value weighted,
 *    with explicit cost-basis fallback labeling when live quotes are missing or invalid).
 * 2. Sector Exposure: Aggregates using existing Shenwan L1/L2 sector mapping;
 *    unmapped symbols are explicitly grouped and labeled as "未分类".
 * 3. Max Drawdown: Uses existing historical daily digest reports / NAV series;
 *    returns explicit status: 'no_data' with null metrics when fewer than 2 valid points exist.
 */

const fs = require('fs');
const path = require('path');
const { normalizeSymbol, STOCK_MAP } = require('./aShareCatalog');
const { loadShenwanSectors } = require('./sectorEngine');

const DEFAULT_REPORTS_DIR = path.join(__dirname, 'data', 'reports');
const UNCLASSIFIED_CODE = 'UNCLASSIFIED';
const UNCLASSIFIED_NAME = '未分类';
const MIN_DRAWDOWN_POINTS = 2;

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

function round2(v) {
  return roundTo(v, 2);
}

function round4(v) {
  return roundTo(v, 4);
}

function isValidLiveQuote(q) {
  return Boolean(
    q &&
    q.source !== 'no_data' &&
    q.source !== 'sim' &&
    isPositiveFinite(q.price)
  );
}

function getQuoteFromSource(quotesInput, symbol) {
  if (!quotesInput || !symbol) return null;
  if (quotesInput instanceof Map) return quotesInput.get(symbol) || null;
  if (typeof quotesInput === 'object') return quotesInput[symbol] || null;
  return null;
}

function normalizeSymKey(raw) {
  if (!raw) return '';
  const norm = normalizeSymbol(String(raw));
  return norm || String(raw).trim().toLowerCase();
}

/**
 * Build symbol -> Shenwan sector info map from sectorEngine catalog.
 * First occurrence wins to stay aligned with /api/stock/sector-peers lookup.
 */
function buildSymbolSectorMap(swSectors) {
  const map = new Map();
  if (!Array.isArray(swSectors)) return map;
  for (const sec of swSectors) {
    if (!sec || !Array.isArray(sec.stocks)) continue;
    const sectorCode = String(sec.code || '').trim() || UNCLASSIFIED_CODE;
    const sectorName = String(sec.name || '').trim() || UNCLASSIFIED_NAME;
    const parentGroup = String(sec.parentGroup || '').trim() || UNCLASSIFIED_NAME;
    for (const st of sec.stocks) {
      const rawSym = typeof st === 'string' ? st : st?.symbol;
      const sym = normalizeSymKey(rawSym);
      if (!sym || map.has(sym)) continue;
      map.set(sym, { sectorCode, sectorName, parentGroup });
    }
  }
  return map;
}

/**
 * Value each holding by live market quote, falling back to avgCost when quote is unavailable/sim/no_data.
 * Holdings with shares <= 0 are skipped. Holdings with neither live quote nor positive avgCost are marked unvalued.
 */
function valueHoldings(holdings, quotesInput) {
  const list = Array.isArray(holdings) ? holdings : [];
  const valued = [];
  const unvalued = [];

  for (const h of list) {
    if (!h) continue;
    const symbol = normalizeSymKey(h.symbol || h.code);
    if (!symbol) continue;
    const shares = isFiniteNum(h.shares) ? Number(h.shares) : 0;
    if (shares <= 0) continue;

    const avgCost = isPositiveFinite(h.avgCost) ? Number(h.avgCost) : 0;
    const q = getQuoteFromSource(quotesInput, symbol);
    const hasLive = isValidLiveQuote(q);
    const meta = STOCK_MAP.get(symbol);
    const code = String(h.code || q?.code || symbol.slice(2));
    const name = String((hasLive && q.name) ? q.name : (h.name || q?.name || meta?.name || symbol));

    if (hasLive) {
      const price = Number(q.price);
      const rawValue = price * shares;
      valued.push({
        symbol,
        code,
        name,
        shares,
        avgCost: avgCost > 0 ? roundTo(avgCost, 4) : null,
        price: roundTo(price, 4),
        rawValue,
        value: round2(rawValue),
        isCostFallback: false,
        priceSource: q.source || 'live'
      });
    } else if (avgCost > 0) {
      const rawValue = avgCost * shares;
      valued.push({
        symbol,
        code,
        name,
        shares,
        avgCost: roundTo(avgCost, 4),
        price: roundTo(avgCost, 4),
        rawValue,
        value: round2(rawValue),
        isCostFallback: true,
        priceSource: 'cost_fallback'
      });
    } else {
      unvalued.push({
        symbol,
        code,
        name,
        shares,
        avgCost: null,
        price: null,
        value: null,
        isCostFallback: false,
        priceSource: 'no_data'
      });
    }
  }

  valued.sort((a, b) => {
    if (b.rawValue !== a.rawValue) return b.rawValue - a.rawValue;
    return a.symbol.localeCompare(b.symbol);
  });

  const totalMarketValueRaw = valued.reduce((sum, p) => sum + p.rawValue, 0);
  const costFallbackItems = valued.filter(p => p.isCostFallback);

  const positions = valued.map(p => {
    const weight = totalMarketValueRaw > 0 ? p.rawValue / totalMarketValueRaw : 0;
    return {
      symbol: p.symbol,
      code: p.code,
      name: p.name,
      shares: p.shares,
      avgCost: p.avgCost,
      price: p.price,
      value: p.value,
      rawValue: p.rawValue,
      weight: roundTo(weight, 6),
      weightPct: round2(weight * 100),
      isCostFallback: p.isCostFallback,
      priceSource: p.priceSource
    };
  });

  let valuationSource = 'no_data';
  if (valued.length === 0 && unvalued.length === 0) {
    valuationSource = 'empty';
  } else if (valued.length === 0) {
    valuationSource = 'no_data';
  } else if (costFallbackItems.length === 0 && unvalued.length === 0) {
    valuationSource = 'live';
  } else if (costFallbackItems.length === valued.length && unvalued.length === 0) {
    valuationSource = 'cost_fallback';
  } else {
    valuationSource = 'partial_cost_fallback';
  }

  return {
    positions,
    unvalued,
    totalMarketValueRaw,
    totalMarketValue: valued.length > 0 ? round2(totalMarketValueRaw) : (unvalued.length > 0 ? null : 0),
    valuationSource,
    costFallbackCount: costFallbackItems.length,
    costFallbackSymbols: costFallbackItems.map(p => p.symbol),
    costFallbackNames: costFallbackItems.map(p => p.name),
    unvaluedCount: unvalued.length,
    unvaluedSymbols: unvalued.map(p => p.symbol),
    unvaluedNames: unvalued.map(p => p.name)
  };
}

function classifyHhi(hhi) {
  if (!isFiniteNum(hhi)) return { level: 'no_data', label: '无数据' };
  if (hhi < 1500) return { level: 'low', label: '分散' };
  if (hhi < 2500) return { level: 'moderate', label: '适中' };
  if (hhi < 4000) return { level: 'high', label: '较集中' };
  return { level: 'very_high', label: '高度集中' };
}

/**
 * Compute Top1/Top3/Top5 concentration and Herfindahl-Hirschman Index (0-10000 scale).
 */
function computeConcentration(positions) {
  const valid = (Array.isArray(positions) ? positions : [])
    .map(p => {
      const val = isPositiveFinite(p?.rawValue) ? Number(p.rawValue) : (isPositiveFinite(p?.value) ? Number(p.value) : 0);
      return val > 0 ? { ...p, _val: val } : null;
    })
    .filter(Boolean)
    .sort((a, b) => {
      if (b._val !== a._val) return b._val - a._val;
      return String(a.symbol || '').localeCompare(String(b.symbol || ''));
    });

  const total = valid.reduce((sum, p) => sum + p._val, 0);
  if (valid.length === 0 || total <= 0) {
    return {
      status: 'no_data',
      holdingCount: 0,
      top1Pct: null,
      top3Pct: null,
      top5Pct: null,
      top3Count: 0,
      top5Count: 0,
      hhi: null,
      hhiNormalized: null,
      effectiveN: null,
      level: 'no_data',
      levelLabel: '无数据',
      costFallbackCount: 0,
      costFallbackSymbols: [],
      items: []
    };
  }

  const weights = valid.map(p => p._val / total);
  const topSumPct = k => weights.slice(0, k).reduce((sum, w) => sum + w, 0) * 100;
  const top1Pct = round2(topSumPct(1));
  const top3Pct = round2(topSumPct(3));
  const top5Pct = round2(topSumPct(5));
  const hhiUnit = weights.reduce((sum, w) => sum + w * w, 0);
  const hhi = round2(hhiUnit * 10000);
  const hhiNormalized = round4(hhiUnit);
  const effectiveN = hhiUnit > 0 ? round2(1 / hhiUnit) : null;
  const band = classifyHhi(hhi);
  const costFallbackItems = valid.filter(p => Boolean(p.isCostFallback));

  const items = valid.map((p, i) => ({
    rank: i + 1,
    symbol: p.symbol,
    code: p.code || String(p.symbol || '').slice(2),
    name: p.name || p.symbol,
    value: round2(p._val),
    weightPct: round2(weights[i] * 100),
    isCostFallback: Boolean(p.isCostFallback),
    priceSource: p.priceSource || (p.isCostFallback ? 'cost_fallback' : 'live')
  }));

  return {
    status: costFallbackItems.length > 0 ? 'partial_cost_fallback' : 'ok',
    holdingCount: valid.length,
    top1Pct,
    top3Pct,
    top5Pct,
    top3Count: Math.min(3, valid.length),
    top5Count: Math.min(5, valid.length),
    hhi,
    hhiNormalized,
    effectiveN,
    level: band.level,
    levelLabel: band.label,
    costFallbackCount: costFallbackItems.length,
    costFallbackSymbols: costFallbackItems.map(p => p.symbol),
    items
  };
}

/**
 * Aggregate valued holdings by Shenwan L1 (parentGroup) and L2 sector mapping.
 * Symbols absent from mapping are grouped under "未分类" with explicit flag.
 */
function computeSectorExposure(positions, symbolSectorMap) {
  const sectorLookup = symbolSectorMap instanceof Map
    ? symbolSectorMap
    : buildSymbolSectorMap(Array.isArray(symbolSectorMap) ? symbolSectorMap : []);

  const valid = (Array.isArray(positions) ? positions : [])
    .map(p => {
      const val = isPositiveFinite(p?.rawValue) ? Number(p.rawValue) : (isPositiveFinite(p?.value) ? Number(p.value) : 0);
      return val > 0 ? { ...p, _val: val } : null;
    })
    .filter(Boolean);

  const total = valid.reduce((sum, p) => sum + p._val, 0);
  if (valid.length === 0 || total <= 0) {
    return {
      status: 'no_data',
      mappedCount: 0,
      unmappedCount: 0,
      unmappedValue: null,
      unmappedPct: null,
      unmappedSymbols: [],
      unmappedNames: [],
      costFallbackCount: 0,
      items: [],
      level2: []
    };
  }

  const l1Map = new Map();
  const l2Map = new Map();
  let mappedCount = 0;
  let unmappedCount = 0;
  let unmappedValueRaw = 0;
  let costFallbackCount = 0;
  const unmappedSymbols = [];
  const unmappedNames = [];

  for (const p of valid) {
    const sym = normalizeSymKey(p.symbol || p.code);
    const mapped = sectorLookup.get(sym);
    const isUnclassified = !mapped;
    const parentGroup = mapped?.parentGroup || UNCLASSIFIED_NAME;
    const sectorCode = mapped?.sectorCode || UNCLASSIFIED_CODE;
    const sectorName = mapped?.sectorName || UNCLASSIFIED_NAME;

    if (isUnclassified) {
      unmappedCount += 1;
      unmappedValueRaw += p._val;
      unmappedSymbols.push(p.symbol || sym);
      unmappedNames.push(p.name || p.symbol || sym);
    } else {
      mappedCount += 1;
    }

    if (p.isCostFallback) costFallbackCount += 1;

    if (!l1Map.has(parentGroup)) {
      l1Map.set(parentGroup, {
        code: isUnclassified ? UNCLASSIFIED_CODE : parentGroup,
        name: parentGroup,
        rawValue: 0,
        count: 0,
        costFallbackCount: 0,
        isUnclassified,
        symbols: [],
        names: []
      });
    }
    const g1 = l1Map.get(parentGroup);
    g1.rawValue += p._val;
    g1.count += 1;
    if (p.isCostFallback) g1.costFallbackCount += 1;
    g1.symbols.push(p.symbol || sym);
    g1.names.push(p.name || p.symbol || sym);

    if (!l2Map.has(sectorCode)) {
      l2Map.set(sectorCode, {
        code: sectorCode,
        name: sectorName,
        parentGroup,
        rawValue: 0,
        count: 0,
        costFallbackCount: 0,
        isUnclassified,
        symbols: [],
        names: []
      });
    }
    const g2 = l2Map.get(sectorCode);
    g2.rawValue += p._val;
    g2.count += 1;
    if (p.isCostFallback) g2.costFallbackCount += 1;
    g2.symbols.push(p.symbol || sym);
    g2.names.push(p.name || p.symbol || sym);
  }

  const finalize = map => [...map.values()]
    .sort((a, b) => {
      if (b.rawValue !== a.rawValue) return b.rawValue - a.rawValue;
      return a.name.localeCompare(b.name, 'zh-CN');
    })
    .map(g => ({
      code: g.code,
      name: g.name,
      ...(g.parentGroup !== undefined ? { parentGroup: g.parentGroup } : {}),
      value: round2(g.rawValue),
      weightPct: round2((g.rawValue / total) * 100),
      count: g.count,
      costFallbackCount: g.costFallbackCount,
      isUnclassified: g.isUnclassified,
      symbols: g.symbols,
      names: g.names
    }));

  const status = unmappedCount === 0
    ? 'ok'
    : (mappedCount === 0 ? 'unclassified' : 'partial');

  return {
    status,
    mappedCount,
    unmappedCount,
    unmappedValue: round2(unmappedValueRaw),
    unmappedPct: round2((unmappedValueRaw / total) * 100),
    unmappedSymbols,
    unmappedNames,
    costFallbackCount,
    items: finalize(l1Map),
    level2: finalize(l2Map)
  };
}

/**
 * Extract valid chronological NAV observations (totalAssets) from daily digest reports.
 * Excludes reports with missing/non-positive totalAssets or source in ('no_data', 'sim').
 */
function extractNavSeriesFromReports(reports) {
  if (!Array.isArray(reports)) return [];
  const byDate = new Map();

  for (const r of reports) {
    if (!r || typeof r !== 'object') continue;
    const date = String(r.date || r.id || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    const ps = r.portfolioSummary;
    if (!ps || typeof ps !== 'object') continue;
    if (ps.source === 'no_data' || ps.source === 'sim' || ps.source === 'partial') continue;
    if (!isPositiveFinite(ps.totalAssets)) continue;

    const entry = {
      date,
      totalAssets: round2(Number(ps.totalAssets)),
      dayPnlPct: isFiniteNum(ps.dayPnlPct) ? round2(Number(ps.dayPnlPct)) : null,
      source: ps.source || 'report',
      generatedAt: String(r.generatedAt || '')
    };

    const existing = byDate.get(date);
    if (!existing || (entry.generatedAt && entry.generatedAt >= existing.generatedAt)) {
      byDate.set(date, entry);
    }
  }

  return [...byDate.values()]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map(({ date, totalAssets, dayPnlPct, source }) => ({
      date,
      totalAssets,
      dayPnlPct,
      source
    }));
}

/**
 * Compute max drawdown from a NAV / totalAssets series.
 * Returns explicit status: 'no_data' with null metrics when fewer than 2 valid points exist.
 * Sign convention matches backtestEngine.js: maxDrawdownPct <= 0 (e.g. -25.00 means -25%).
 */
function computeMaxDrawdown(navSeries) {
  const byDate = new Map();
  for (const pt of (Array.isArray(navSeries) ? navSeries : [])) {
    if (!pt || typeof pt !== 'object') continue;
    if (pt.source === 'no_data' || pt.source === 'sim' || pt.source === 'partial') continue;
    const date = String(pt.date || '').trim();
    if (!date) continue;
    const val = isPositiveFinite(pt.totalAssets)
      ? Number(pt.totalAssets)
      : (isPositiveFinite(pt.nav)
          ? Number(pt.nav)
          : (isPositiveFinite(pt.value) ? Number(pt.value) : null));
    if (val === null) continue;
    byDate.set(date, {
      date,
      totalAssets: val,
      source: pt.source || 'nav'
    });
  }

  const valid = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  if (valid.length < MIN_DRAWDOWN_POINTS) {
    return {
      status: 'no_data',
      source: 'digest_reports',
      reason: valid.length === 0
        ? '暂无可用历史简报净值序列'
        : '历史简报净值点不足（需至少 2 个交易日）',
      pointCount: valid.length,
      minRequiredPoints: MIN_DRAWDOWN_POINTS,
      maxDrawdownPct: null,
      maxDrawdownAmount: null,
      currentDrawdownPct: null,
      totalReturnPct: null,
      peakDate: null,
      peakValue: null,
      troughDate: null,
      troughValue: null,
      currentPeakDate: null,
      currentPeakValue: null,
      recoveryDate: null,
      recovered: null,
      startDate: valid[0]?.date || null,
      endDate: valid[0]?.date || null,
      series: valid.map(p => ({ date: p.date, totalAssets: round2(p.totalAssets) }))
    };
  }

  let runPeakVal = valid[0].totalAssets;
  let runPeakDate = valid[0].date;

  let maxDdRatio = 0;
  let ddPeakVal = null;
  let ddPeakDate = null;
  let ddTroughVal = null;
  let ddTroughDate = null;
  let ddTroughIdx = -1;

  for (let i = 1; i < valid.length; i++) {
    const cur = valid[i];
    if (cur.totalAssets >= runPeakVal) {
      runPeakVal = cur.totalAssets;
      runPeakDate = cur.date;
    } else {
      const ddRatio = (cur.totalAssets - runPeakVal) / runPeakVal;
      if (ddRatio < maxDdRatio) {
        maxDdRatio = ddRatio;
        ddPeakVal = runPeakVal;
        ddPeakDate = runPeakDate;
        ddTroughVal = cur.totalAssets;
        ddTroughDate = cur.date;
        ddTroughIdx = i;
      }
    }
  }

  let recoveryDate = null;
  let recovered = true;
  if (ddTroughIdx >= 0 && ddPeakVal !== null) {
    recovered = false;
    for (let j = ddTroughIdx + 1; j < valid.length; j++) {
      if (valid[j].totalAssets >= ddPeakVal) {
        recovered = true;
        recoveryDate = valid[j].date;
        break;
      }
    }
  }

  const first = valid[0];
  const last = valid[valid.length - 1];
  const currentDrawdownPct = runPeakVal > 0
    ? round2(((last.totalAssets - runPeakVal) / runPeakVal) * 100)
    : 0;
  const maxDrawdownPct = round2(maxDdRatio * 100);
  const maxDrawdownAmount = ddPeakVal !== null ? round2(ddTroughVal - ddPeakVal) : 0;
  const totalReturnPct = first.totalAssets > 0
    ? round2(((last.totalAssets - first.totalAssets) / first.totalAssets) * 100)
    : null;

  return {
    status: 'ok',
    source: 'digest_reports',
    reason: null,
    note: '基于历史每日简报总资产快照计算（未剔除期间资金转入转出影响）',
    pointCount: valid.length,
    minRequiredPoints: MIN_DRAWDOWN_POINTS,
    maxDrawdownPct,
    maxDrawdownAmount,
    currentDrawdownPct,
    totalReturnPct,
    hasDrawdown: maxDdRatio < 0,
    peakDate: ddPeakDate,
    peakValue: ddPeakVal !== null ? round2(ddPeakVal) : null,
    troughDate: ddTroughDate,
    troughValue: ddTroughVal !== null ? round2(ddTroughVal) : null,
    currentPeakDate: runPeakDate,
    currentPeakValue: round2(runPeakVal),
    recoveryDate,
    recovered,
    startDate: first.date,
    endDate: last.date,
    series: valid.slice(-120).map(p => ({ date: p.date, totalAssets: round2(p.totalAssets) }))
  };
}

/**
 * Load all historical digest report JSON files (read-only) and extract NAV series.
 */
function loadNavSeriesFromDigestReports(reportsDir = DEFAULT_REPORTS_DIR) {
  try {
    if (!fs.existsSync(reportsDir)) return [];
    const files = fs.readdirSync(reportsDir).filter(f => f.endsWith('.json')).sort();
    const reports = [];
    for (const file of files) {
      try {
        const raw = fs.readFileSync(path.join(reportsDir, file), 'utf8');
        reports.push(JSON.parse(raw));
      } catch {
        // skip corrupted report file
      }
    }
    return extractNavSeriesFromReports(reports);
  } catch {
    return [];
  }
}

/**
 * Full portfolio risk analytics snapshot.
 */
function analyzePortfolioRisk({ portfolio = {}, quotes = null, sectors = null, navSeries = null } = {}) {
  const holdings = Array.isArray(portfolio?.holdings) ? portfolio.holdings : [];
  const cash = isFiniteNum(portfolio?.cash) ? round2(Math.max(0, Number(portfolio.cash))) : 0;
  const swSectors = Array.isArray(sectors) ? sectors : loadShenwanSectors();
  const sectorMap = buildSymbolSectorMap(swSectors);
  const valuation = valueHoldings(holdings, quotes);
  const concentration = computeConcentration(valuation.positions);
  const sectorExposure = computeSectorExposure(valuation.positions, sectorMap);
  const series = Array.isArray(navSeries) ? navSeries : loadNavSeriesFromDigestReports();
  const maxDrawdown = computeMaxDrawdown(series);

  const totalAssets = valuation.totalMarketValue !== null
    ? round2(valuation.totalMarketValue + cash)
    : null;

  return {
    portfolioId: portfolio?.activePortfolioId || null,
    portfolioName: portfolio?.activePortfolioName || null,
    generatedAt: new Date().toISOString(),
    holdingsCount: holdings.length,
    valuedHoldingsCount: valuation.positions.length,
    totalMarketValue: valuation.totalMarketValue,
    cash,
    totalAssets,
    valuationSource: valuation.valuationSource,
    costFallbackCount: valuation.costFallbackCount,
    costFallbackSymbols: valuation.costFallbackSymbols,
    costFallbackNames: valuation.costFallbackNames,
    unvaluedCount: valuation.unvaluedCount,
    unvaluedSymbols: valuation.unvaluedSymbols,
    unvaluedNames: valuation.unvaluedNames,
    concentration,
    sectorExposure,
    maxDrawdown,
    holdings: valuation.positions.map(({ rawValue, ...rest }) => rest)
  };
}

module.exports = {
  UNCLASSIFIED_CODE,
  UNCLASSIFIED_NAME,
  MIN_DRAWDOWN_POINTS,
  isFiniteNum,
  isPositiveFinite,
  isValidLiveQuote,
  buildSymbolSectorMap,
  valueHoldings,
  computeConcentration,
  computeSectorExposure,
  extractNavSeriesFromReports,
  computeMaxDrawdown,
  loadNavSeriesFromDigestReports,
  analyzePortfolioRisk
};
