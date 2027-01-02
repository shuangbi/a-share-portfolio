'use strict';

const ALPHA_LABEL_THRESHOLD_PP = 1.0;
const RS_WINDOW_DAYS = 10;
const RS_FETCH_BAR_COUNT = 20;
const RS_FETCH_CONCURRENCY = 8;

const RS_BENCHMARKS = Object.freeze([
  Object.freeze({ key: 'csi300', symbol: 'sh000300', name: '沪深300' }),
  Object.freeze({ key: 'csi1000', symbol: 'sh000852', name: '中证1000' })
]);

const ALPHA_BETA_DISCLAIMER = 'Alpha/Beta 拆解与 RS 斜率仅描述当日及近10日相对强弱位置，不构成预测、买卖信号或投资推荐；行业涨幅仅在申万腾讯同源编码对齐时计算，缺失项不以 0 冒充。';

function toFiniteNumber(value) {
  if (value === null || value === undefined || typeof value === 'boolean') {
    return null;
  }
  if (typeof value === 'string' && value.trim() === '') {
    return null;
  }
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function roundFixed(value, digits) {
  const num = Number(value.toFixed(digits));
  return num === 0 ? 0 : num;
}

function isShenwanTencentSource(source) {
  return source === 'shenwan_tencent' || source === 'shenwan_tencent_cached';
}

function classifyAlphaLabel(alphaPct, stockChangePct) {
  if (alphaPct >= ALPHA_LABEL_THRESHOLD_PP) {
    return stockChangePct > 0 ? '领涨' : '抗跌';
  }
  if (alphaPct <= -ALPHA_LABEL_THRESHOLD_PP) {
    return '跟风（弱于行业）';
  }
  return '同步';
}

function makeAlphaBetaNoData(reason, { sectorName = null, sectorCode = null, source = null } = {}) {
  return {
    status: 'no_data',
    reason,
    sectorName,
    sectorCode,
    sectorChangePct: null,
    betaPct: null,
    alphaPct: null,
    label: null,
    source
  };
}

/**
 * Compute same-day stock Alpha vs Shenwan sector Beta (in percentage points).
 * Strictly aligns by Shenwan sector code when heatmap source is shenwan_tencent (or _cached).
 * Never matches by sector name and never substitutes 0 for missing data.
 */
function computeAlphaBeta({ stockChangePct, sectorCode, sectorName = null, sectorHeatmap = null } = {}) {
  const cleanCode = typeof sectorCode === 'string' ? sectorCode.trim() : '';
  const cleanSectorName = typeof sectorName === 'string' && sectorName.trim() ? sectorName.trim() : null;
  const heatmapSource = typeof sectorHeatmap?.source === 'string' ? sectorHeatmap.source : null;

  const stockChange = toFiniteNumber(stockChangePct);
  if (stockChange === null) {
    return makeAlphaBetaNoData('stock_change_missing', {
      sectorName: cleanSectorName,
      sectorCode: cleanCode || null,
      source: heatmapSource
    });
  }

  if (!cleanCode) {
    return makeAlphaBetaNoData('sector_unmapped', {
      sectorName: cleanSectorName,
      sectorCode: null,
      source: heatmapSource
    });
  }

  if (!sectorHeatmap || !isShenwanTencentSource(heatmapSource) || !Array.isArray(sectorHeatmap.sectors)) {
    return makeAlphaBetaNoData('sector_source_mismatch', {
      sectorName: cleanSectorName,
      sectorCode: cleanCode,
      source: heatmapSource
    });
  }

  const targetCodeUpper = cleanCode.toUpperCase();
  const matchedSector = sectorHeatmap.sectors.find(sec => {
    if (!sec || typeof sec.code !== 'string') return false;
    return sec.code.trim().toUpperCase() === targetCodeUpper;
  });

  if (!matchedSector) {
    return makeAlphaBetaNoData('sector_not_found', {
      sectorName: cleanSectorName,
      sectorCode: cleanCode,
      source: heatmapSource
    });
  }

  const sectorChange = toFiniteNumber(matchedSector.changePct);
  if (sectorChange === null) {
    return makeAlphaBetaNoData('sector_change_missing', {
      sectorName: (typeof matchedSector.name === 'string' && matchedSector.name.trim()) ? matchedSector.name.trim() : cleanSectorName,
      sectorCode: matchedSector.code.trim() || cleanCode,
      source: heatmapSource
    });
  }

  const betaPct = roundFixed(sectorChange, 2);
  const alphaPct = roundFixed(stockChange - betaPct, 2);
  const label = classifyAlphaLabel(alphaPct, stockChange);
  const resolvedName = (typeof matchedSector.name === 'string' && matchedSector.name.trim())
    ? matchedSector.name.trim()
    : cleanSectorName;

  return {
    status: 'ok',
    reason: null,
    sectorName: resolvedName,
    sectorCode: matchedSector.code.trim() || cleanCode,
    sectorChangePct: betaPct,
    betaPct,
    alphaPct,
    label,
    source: heatmapSource
  };
}

function extractDateKey(bar) {
  const raw = bar?.date ?? bar?.time;
  if (typeof raw !== 'string') return null;
  const key = raw.trim().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(key) ? key : null;
}

function normalizeDailyBars(bars) {
  if (!Array.isArray(bars)) return [];
  const byDate = new Map();
  for (const bar of bars) {
    const date = extractDateKey(bar);
    const close = toFiniteNumber(bar?.close);
    if (!date || close === null || close <= 0) continue;
    byDate.set(date, close);
  }
  return [...byDate.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([date, close]) => ({ date, close }));
}

function makeRsNoData(reason, windowDays = RS_WINDOW_DAYS, sampleDays = 0) {
  return {
    status: 'no_data',
    reason,
    windowDays,
    sampleDays,
    startDate: null,
    endDate: null,
    rsSlopePctPerDay: null,
    rs10Pct: null
  };
}

/**
 * Compute OLS linear regression slope of relative strength (RS_t in %) over the last `window + 1`
 * aligned common trading days.
 * RS_t = ((S_t / B_t) / (S_0 / B_0) - 1) * 100
 */
function computeRsSlope(stockBars, benchBars, { window = RS_WINDOW_DAYS } = {}) {
  const windowDays = Number.isInteger(window) && window >= 1 ? window : null;
  if (windowDays === null) {
    return makeRsNoData('invalid_window', RS_WINDOW_DAYS, 0);
  }

  const normalizedStock = normalizeDailyBars(stockBars);
  if (normalizedStock.length === 0) {
    return makeRsNoData('stock_bars_missing', windowDays, 0);
  }

  const normalizedBench = normalizeDailyBars(benchBars);
  if (normalizedBench.length === 0) {
    return makeRsNoData('bench_bars_missing', windowDays, 0);
  }

  const benchMap = new Map(normalizedBench.map(b => [b.date, b.close]));
  const overlap = [];
  for (const item of normalizedStock) {
    const benchClose = benchMap.get(item.date);
    if (benchClose !== undefined && benchClose > 0) {
      overlap.push({ date: item.date, stockClose: item.close, benchClose });
    }
  }

  const requiredDays = windowDays + 1;
  if (overlap.length < requiredDays) {
    return makeRsNoData('insufficient_overlap', windowDays, overlap.length);
  }

  const aligned = overlap.slice(-requiredDays);
  const baseRatio = aligned[0].stockClose / aligned[0].benchClose;
  if (!Number.isFinite(baseRatio) || baseRatio <= 0) {
    return makeRsNoData('invalid_base_ratio', windowDays, aligned.length);
  }

  const rsSeries = aligned.map(item => ((item.stockClose / item.benchClose) / baseRatio - 1) * 100);
  const n = rsSeries.length;
  const tMean = (n - 1) / 2;
  let ySum = 0;
  for (let i = 0; i < n; i++) ySum += rsSeries[i];
  const yMean = ySum / n;

  let numerator = 0;
  let denominator = 0;
  for (let t = 0; t < n; t++) {
    const dt = t - tMean;
    numerator += dt * (rsSeries[t] - yMean);
    denominator += dt * dt;
  }

  if (denominator <= 0 || !Number.isFinite(numerator)) {
    return makeRsNoData('invalid_regression', windowDays, n);
  }

  return {
    status: 'ok',
    reason: null,
    windowDays,
    sampleDays: n,
    startDate: aligned[0].date,
    endDate: aligned[n - 1].date,
    rsSlopePctPerDay: roundFixed(numerator / denominator, 3),
    rs10Pct: roundFixed(rsSeries[n - 1], 2)
  };
}

function buildBenchNoDataEntry(bench, reason, source = null) {
  return {
    ...makeRsNoData(reason, RS_WINDOW_DAYS, 0),
    symbol: bench.symbol,
    name: bench.name,
    source
  };
}

async function fetchDailyBarsSafe(fetchKlineBars, symbol, kind) {
  try {
    const res = await fetchKlineBars(symbol, '101', RS_FETCH_BAR_COUNT);
    const source = typeof res?.source === 'string' ? res.source : null;
    if (!res || source === 'sim' || source === 'no_data' || !Array.isArray(res.bars)) {
      const reason = source === 'sim' || source === 'no_data'
        ? `${kind}_source_${source}`
        : `${kind}_bars_missing`;
      return { ok: false, source, reason, bars: [] };
    }
    return { ok: true, source, reason: null, bars: res.bars };
  } catch {
    return { ok: false, source: null, reason: `${kind}_fetch_failed`, bars: [] };
  }
}

/**
 * Enrich screener result rows with same-day Alpha/Beta decomposition and dual-benchmark RS slopes.
 * - Fetches sector heatmap at most once.
 * - Fetches each benchmark daily series ('101', 20) at most once.
 * - Fetches unique stock daily series ('101', 20) in batches with concurrency <= 8.
 * - Never throws on missing deps or individual stock/benchmark failures.
 */
async function enrichAlphaBeta(rows, { fetchSectorHeatmap, fetchKlineBars } = {}) {
  const inputRows = Array.isArray(rows) ? rows : [];
  if (inputRows.length === 0) {
    return {
      rows: [],
      sectorSource: null,
      benchmarkSources: { csi300: null, csi1000: null },
      disclaimer: ALPHA_BETA_DISCLAIMER
    };
  }

  let sectorHeatmap = null;
  if (typeof fetchSectorHeatmap === 'function') {
    try {
      const fetched = await fetchSectorHeatmap();
      if (fetched && typeof fetched === 'object') {
        sectorHeatmap = fetched;
      }
    } catch {
      sectorHeatmap = null;
    }
  }
  const sectorSource = typeof sectorHeatmap?.source === 'string' ? sectorHeatmap.source : null;

  const benchMap = {};
  if (typeof fetchKlineBars === 'function') {
    await Promise.all(RS_BENCHMARKS.map(async bench => {
      benchMap[bench.key] = await fetchDailyBarsSafe(fetchKlineBars, bench.symbol, 'bench');
    }));
  } else {
    for (const bench of RS_BENCHMARKS) {
      benchMap[bench.key] = { ok: false, source: null, reason: 'kline_dep_missing', bars: [] };
    }
  }

  const stockKlineMap = new Map();
  const anyBenchOk = RS_BENCHMARKS.some(b => benchMap[b.key]?.ok);
  const uniqueSymbols = [...new Set(
    inputRows
      .map(r => (typeof r?.symbol === 'string' ? r.symbol.trim() : ''))
      .filter(Boolean)
  )];

  if (typeof fetchKlineBars === 'function' && anyBenchOk && uniqueSymbols.length > 0) {
    for (let i = 0; i < uniqueSymbols.length; i += RS_FETCH_CONCURRENCY) {
      const batch = uniqueSymbols.slice(i, i + RS_FETCH_CONCURRENCY);
      await Promise.all(batch.map(async symbol => {
        const fetched = await fetchDailyBarsSafe(fetchKlineBars, symbol, 'stock');
        stockKlineMap.set(symbol, fetched);
      }));
    }
  }

  const enrichedRows = inputRows.map(row => {
    try {
      const alphaBeta = computeAlphaBeta({
        stockChangePct: row?.changePct,
        sectorCode: row?.sectorCode,
        sectorName: row?.sectorName,
        sectorHeatmap
      });

      const symbol = typeof row?.symbol === 'string' ? row.symbol.trim() : '';
      const stockInfo = symbol ? stockKlineMap.get(symbol) : null;
      const benchmarks = {};

      for (const bench of RS_BENCHMARKS) {
        const benchInfo = benchMap[bench.key];
        if (!benchInfo?.ok) {
          benchmarks[bench.key] = buildBenchNoDataEntry(bench, benchInfo?.reason || 'bench_bars_missing', benchInfo?.source ?? null);
          continue;
        }
        if (typeof fetchKlineBars !== 'function') {
          benchmarks[bench.key] = buildBenchNoDataEntry(bench, 'kline_dep_missing', benchInfo.source);
          continue;
        }
        if (!symbol) {
          benchmarks[bench.key] = buildBenchNoDataEntry(bench, 'stock_symbol_missing', benchInfo.source);
          continue;
        }
        if (!stockInfo?.ok) {
          benchmarks[bench.key] = {
            ...buildBenchNoDataEntry(bench, stockInfo?.reason || 'stock_bars_missing', benchInfo.source),
            stockSource: stockInfo?.source ?? null
          };
          continue;
        }
        benchmarks[bench.key] = {
          ...computeRsSlope(stockInfo.bars, benchInfo.bars, { window: RS_WINDOW_DAYS }),
          symbol: bench.symbol,
          name: bench.name,
          source: benchInfo.source,
          stockSource: stockInfo.source
        };
      }

      const csi300 = benchmarks.csi300;
      const csi1000 = benchmarks.csi1000;
      const rsStatus = csi300?.status === 'ok' || csi1000?.status === 'ok' ? 'ok' : 'no_data';
      const rs = {
        status: rsStatus,
        reason: rsStatus === 'ok' ? null : (csi300?.reason || csi1000?.reason || 'rs_unavailable'),
        windowDays: RS_WINDOW_DAYS,
        primaryBenchmark: 'csi300',
        benchmarks
      };

      return { ...row, alphaBeta, rs };
    } catch {
      const benchmarks = {};
      for (const bench of RS_BENCHMARKS) {
        benchmarks[bench.key] = buildBenchNoDataEntry(bench, 'enrich_error', null);
      }
      return {
        ...row,
        alphaBeta: makeAlphaBetaNoData('sector_source_mismatch', {
          sectorName: typeof row?.sectorName === 'string' ? row.sectorName : null,
          sectorCode: typeof row?.sectorCode === 'string' ? row.sectorCode : null,
          source: sectorSource
        }),
        rs: {
          status: 'no_data',
          reason: 'enrich_error',
          windowDays: RS_WINDOW_DAYS,
          primaryBenchmark: 'csi300',
          benchmarks
        }
      };
    }
  });

  return {
    rows: enrichedRows,
    sectorSource,
    benchmarkSources: {
      csi300: benchMap.csi300?.source ?? null,
      csi1000: benchMap.csi1000?.source ?? null
    },
    disclaimer: ALPHA_BETA_DISCLAIMER
  };
}

module.exports = {
  ALPHA_LABEL_THRESHOLD_PP,
  RS_WINDOW_DAYS,
  RS_BENCHMARKS,
  ALPHA_BETA_DISCLAIMER,
  computeAlphaBeta,
  computeRsSlope,
  enrichAlphaBeta
};
