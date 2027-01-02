'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  ALPHA_LABEL_THRESHOLD_PP,
  RS_WINDOW_DAYS,
  RS_BENCHMARKS,
  ALPHA_BETA_DISCLAIMER,
  computeAlphaBeta,
  computeRsSlope,
  enrichAlphaBeta
} = require('../alphaBetaEngine');
const { runScreener } = require('../screenerEngine');

function makeSequentialDates(count, startYear = 2026, startMonth = 12, startDay = 1) {
  const dates = [];
  const d = new Date(Date.UTC(startYear, startMonth - 1, startDay));
  for (let i = 0; i < count; i++) {
    dates.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return dates;
}

test('导出常量符合约定口径', () => {
  assert.equal(ALPHA_LABEL_THRESHOLD_PP, 1.0);
  assert.equal(RS_WINDOW_DAYS, 10);
  assert.equal(RS_BENCHMARKS.length, 2);
  assert.deepEqual(
    RS_BENCHMARKS.map(b => ({ key: b.key, symbol: b.symbol })),
    [
      { key: 'csi300', symbol: 'sh000300' },
      { key: 'csi1000', symbol: 'sh000852' }
    ]
  );
  assert.match(ALPHA_BETA_DISCLAIMER, /描述/);
  assert.match(ALPHA_BETA_DISCLAIMER, /推荐/);
  assert.match(ALPHA_BETA_DISCLAIMER, /不以 0 冒充/);
});

test('computeAlphaBeta 手算与描述性标注阈值边界（恰 ±1.0）', () => {
  const heatmap = {
    source: 'shenwan_tencent',
    sectors: [
      { code: 'SW_801081', name: '半导体', changePct: 2.16 },
      { code: 'SW_801125', name: '白酒Ⅱ', changePct: -2.0 },
      { code: 'SW_801780', name: '银行', changePct: -1.0 },
      { code: 'SW_801050', name: '有色金属', changePct: 4.0 }
    ]
  };

  // 个股 +5.16 / 行业 +2.16 -> alpha +3.00 领涨
  const lead = computeAlphaBeta({
    stockChangePct: 5.16,
    sectorCode: 'SW_801081',
    sectorName: '半导体',
    sectorHeatmap: heatmap
  });
  assert.equal(lead.status, 'ok');
  assert.equal(lead.reason, null);
  assert.equal(lead.betaPct, 2.16);
  assert.equal(lead.sectorChangePct, 2.16);
  assert.equal(lead.alphaPct, 3);
  assert.equal(lead.label, '领涨');
  assert.equal(lead.source, 'shenwan_tencent');

  // 边界：恰 +1.0 且个股涨幅 > 0 -> 领涨
  const leadBoundary = computeAlphaBeta({
    stockChangePct: 3.16,
    sectorCode: 'SW_801081',
    sectorHeatmap: heatmap
  });
  assert.equal(leadBoundary.alphaPct, 1);
  assert.equal(leadBoundary.label, '领涨');

  // 边界：恰 +1.0 且个股涨幅 == 0 (<=0) -> 抗跌
  const resilientZero = computeAlphaBeta({
    stockChangePct: 0,
    sectorCode: 'SW_801780',
    sectorHeatmap: heatmap
  });
  assert.equal(resilientZero.alphaPct, 1);
  assert.equal(resilientZero.label, '抗跌');

  // 个股下跌但大幅跑赢行业 -> 抗跌
  const resilientNeg = computeAlphaBeta({
    stockChangePct: -0.5,
    sectorCode: 'SW_801125',
    sectorHeatmap: heatmap
  });
  assert.equal(resilientNeg.alphaPct, 1.5);
  assert.equal(resilientNeg.label, '抗跌');

  // 边界：恰 -1.0 -> 跟风（弱于行业）
  const lagBoundary = computeAlphaBeta({
    stockChangePct: 3.0,
    sectorCode: 'SW_801050',
    sectorHeatmap: heatmap
  });
  assert.equal(lagBoundary.alphaPct, -1);
  assert.equal(lagBoundary.label, '跟风（弱于行业）');

  // 同步区间 (-1, +1)
  const syncPos = computeAlphaBeta({
    stockChangePct: 3.15,
    sectorCode: 'SW_801081',
    sectorHeatmap: heatmap
  });
  assert.equal(syncPos.alphaPct, 0.99);
  assert.equal(syncPos.label, '同步');

  const syncNeg = computeAlphaBeta({
    stockChangePct: 1.17,
    sectorCode: 'SW_801081',
    sectorHeatmap: heatmap
  });
  assert.equal(syncNeg.alphaPct, -0.99);
  assert.equal(syncNeg.label, '同步');

  // shenwan_tencent_cached 允许对齐
  const cachedRes = computeAlphaBeta({
    stockChangePct: 2.16,
    sectorCode: 'sw_801081',
    sectorHeatmap: { ...heatmap, source: 'shenwan_tencent_cached' }
  });
  assert.equal(cachedRes.status, 'ok');
  assert.equal(cachedRes.alphaPct, 0);
  assert.equal(cachedRes.label, '同步');
  assert.equal(cachedRes.source, 'shenwan_tencent_cached');
});

test('computeAlphaBeta 五种 no_data reason 且非申万源绝不按名硬凑', () => {
  const validHeatmap = {
    source: 'shenwan_tencent',
    sectors: [
      { code: 'SW_801081', name: '半导体', changePct: 2.16 },
      { code: 'SW_801999', name: '缺涨幅行业', changePct: null }
    ]
  };

  // 1. stock_change_missing
  for (const badVal of [null, undefined, '', NaN, Infinity, -Infinity, false]) {
    const r = computeAlphaBeta({
      stockChangePct: badVal,
      sectorCode: 'SW_801081',
      sectorName: '半导体',
      sectorHeatmap: validHeatmap
    });
    assert.equal(r.status, 'no_data');
    assert.equal(r.reason, 'stock_change_missing');
    assert.equal(r.alphaPct, null);
    assert.equal(r.betaPct, null);
    assert.equal(r.sectorChangePct, null);
    assert.equal(r.label, null);
  }

  // 2. sector_unmapped
  const unmapped = computeAlphaBeta({
    stockChangePct: 3.5,
    sectorCode: '',
    sectorName: null,
    sectorHeatmap: validHeatmap
  });
  assert.equal(unmapped.status, 'no_data');
  assert.equal(unmapped.reason, 'sector_unmapped');
  assert.equal(unmapped.alphaPct, null);

  // 3. sector_source_mismatch（即使名称完全相同也不得硬凑）
  for (const badSource of ['eastmoney', 'sina', 'python_tdx', 'no_data']) {
    const mismatch = computeAlphaBeta({
      stockChangePct: 3.5,
      sectorCode: 'SW_801081',
      sectorName: '半导体',
      sectorHeatmap: {
        source: badSource,
        sectors: [{ code: 'BK1036', name: '半导体', changePct: 2.0 }]
      }
    });
    assert.equal(mismatch.status, 'no_data');
    assert.equal(mismatch.reason, 'sector_source_mismatch');
    assert.equal(mismatch.alphaPct, null);
    assert.equal(mismatch.betaPct, null);
  }

  // 4. sector_not_found（申万腾讯源，名称一致但 code 不存在，绝不按名硬凑）
  const notFound = computeAlphaBeta({
    stockChangePct: 3.5,
    sectorCode: 'SW_801777',
    sectorName: '半导体',
    sectorHeatmap: validHeatmap
  });
  assert.equal(notFound.status, 'no_data');
  assert.equal(notFound.reason, 'sector_not_found');
  assert.equal(notFound.alphaPct, null);

  // 5. sector_change_missing
  const secMissing = computeAlphaBeta({
    stockChangePct: 3.5,
    sectorCode: 'SW_801999',
    sectorName: '缺涨幅行业',
    sectorHeatmap: validHeatmap
  });
  assert.equal(secMissing.status, 'no_data');
  assert.equal(secMissing.reason, 'sector_change_missing');
  assert.equal(secMissing.alphaPct, null);
  assert.equal(secMissing.betaPct, null);
});

test('computeRsSlope 线性 RS 序列手算断言斜率与 rs10Pct（含正/负斜率与非平基准）', () => {
  const dates = makeSequentialDates(11);

  // 基准恒定 100，个股 S_t = 10 * (1 + 0.005 * t) -> RS_t = 0.5 * t (%) -> 斜率 0.500, rs10 5.00
  const benchFlat = dates.map(date => ({ date, close: 100 }));
  const stockPos = dates.map((date, t) => ({ date, close: 10 * (1 + 0.005 * t) }));
  const posRes = computeRsSlope(stockPos, benchFlat, { window: 10 });
  assert.equal(posRes.status, 'ok');
  assert.equal(posRes.reason, null);
  assert.equal(posRes.windowDays, 10);
  assert.equal(posRes.sampleDays, 11);
  assert.equal(posRes.startDate, dates[0]);
  assert.equal(posRes.endDate, dates[10]);
  assert.equal(posRes.rsSlopePctPerDay, 0.5);
  assert.equal(posRes.rs10Pct, 5);

  // 非平基准：B_t = 3000 + 10*t，S_t = B_t * 0.02 * (1 + 0.0025 * t) -> RS_t = 0.25 * t (%)
  const benchMoving = dates.map((date, t) => ({ date, close: 3000 + 10 * t }));
  const stockMoving = dates.map((date, t) => ({ date, close: (3000 + 10 * t) * 0.02 * (1 + 0.0025 * t) }));
  const movingRes = computeRsSlope(stockMoving, benchMoving);
  assert.equal(movingRes.status, 'ok');
  assert.equal(movingRes.rsSlopePctPerDay, 0.25);
  assert.equal(movingRes.rs10Pct, 2.5);

  // 负斜率：S_t = 50 * (1 - 0.003 * t)，B_t = 100 -> 斜率 -0.300, rs10 -3.00
  const stockNeg = dates.map((date, t) => ({ date, close: 50 * (1 - 0.003 * t) }));
  const negRes = computeRsSlope(stockNeg, benchFlat);
  assert.equal(negRes.status, 'ok');
  assert.equal(negRes.rsSlopePctPerDay, -0.3);
  assert.equal(negRes.rs10Pct, -3);
});

test('computeRsSlope 日期对齐：兼容 date/time 前10位、去重、升序、错位截取最近11日与不足11日 no_data', () => {
  const allDates = makeSequentialDates(15); // 0..14
  // 故意打乱顺序、混用 date/time 带时间戳、插入重复日期、非正收盘价与基准独有/个股独有日期
  const common13 = allDates.slice(0, 13); // 0..12
  const stockBars = [
    ...common13.map((d, idx) => ({
      ...(idx % 2 === 0 ? { date: d } : { time: `${d} 15:00:00` }),
      close: idx >= 2 ? 10 * (1 + 0.004 * (idx - 2)) : 9.9
    })).reverse(),
    // 重复日期（后者覆盖前者，用有效值覆盖无效旧值）
    { date: common13[12], close: 10 * (1 + 0.004 * 10) },
    // 非正 close 应被过滤
    { date: allDates[13], close: 0 },
    { date: allDates[14], close: -5 },
    // 个股独有日期
    { date: '2026-11-30', close: 8.0 }
  ];
  const benchBars = [
    ...common13.map(d => ({ time: `${d} 15:00`, close: 100 })),
    { date: allDates[13], close: 101 },
    { date: '2026-11-29', close: 99 }
  ];

  const aligned = computeRsSlope(stockBars, benchBars, { window: 10 });
  assert.equal(aligned.status, 'ok');
  assert.equal(aligned.sampleDays, 11);
  assert.equal(aligned.startDate, common13[2]);
  assert.equal(aligned.endDate, common13[12]);
  assert.equal(aligned.rsSlopePctPerDay, 0.4);
  assert.equal(aligned.rs10Pct, 4);

  // 共同日不足 11（仅 10 日）-> no_data
  const shortRes = computeRsSlope(stockBars.slice(0, 10), benchBars.slice(0, 10), { window: 10 });
  assert.equal(shortRes.status, 'no_data');
  assert.equal(shortRes.reason, 'insufficient_overlap');
  assert.equal(shortRes.rsSlopePctPerDay, null);
  assert.equal(shortRes.rs10Pct, null);

  // 缺失数组 -> no_data
  assert.equal(computeRsSlope([], benchBars).reason, 'stock_bars_missing');
  assert.equal(computeRsSlope(stockBars, []).reason, 'bench_bars_missing');
});

test('enrichAlphaBeta：热力图与双指数各取一次、并发<=8、单股失败隔离、双基准独立、缺失 deps 不抛错', async () => {
  const dates = makeSequentialDates(12);
  const bench300Bars = dates.map(date => ({ date, close: 4000 }));
  const bench1000Bars = dates.map((date, t) => ({ date, close: 6000 * (1 + 0.001 * t) }));

  const rows = Array.from({ length: 18 }, (_, i) => ({
    symbol: `sh600${String(100 + i)}`,
    name: `样本${i}`,
    changePct: i === 0 ? 5.16 : 1.0,
    sectorCode: 'SW_801081',
    sectorName: '半导体',
    score: 100 - i
  }));

  let heatmapCalls = 0;
  let csi300Calls = 0;
  let csi1000Calls = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const stockCallArgs = [];

  const enriched = await enrichAlphaBeta(rows, {
    fetchSectorHeatmap: async () => {
      heatmapCalls += 1;
      return {
        source: 'shenwan_tencent',
        sectors: [{ code: 'SW_801081', name: '半导体', changePct: 2.16 }]
      };
    },
    fetchKlineBars: async (symbol, period, count) => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      await new Promise(resolve => setTimeout(resolve, 4));
      inFlight -= 1;

      if (symbol === 'sh000300') {
        csi300Calls += 1;
        assert.equal(period, '101');
        assert.equal(count, 20);
        return { source: 'tencent', bars: bench300Bars };
      }
      if (symbol === 'sh000852') {
        csi1000Calls += 1;
        assert.equal(period, '101');
        assert.equal(count, 20);
        return { source: 'tencent', bars: bench1000Bars };
      }
      stockCallArgs.push({ symbol, period, count });
      if (symbol === rows[1].symbol) {
        throw new Error('single stock network failure');
      }
      if (symbol === rows[2].symbol) {
        return { source: 'sim', bars: dates.map(date => ({ date, close: 10 })) };
      }
      return {
        source: 'tencent',
        bars: dates.map((date, t) => ({ date, close: 10 * (1 + 0.005 * t) }))
      };
    }
  });

  assert.equal(heatmapCalls, 1);
  assert.equal(csi300Calls, 1);
  assert.equal(csi1000Calls, 1);
  assert.equal(stockCallArgs.length, 18);
  assert.ok(stockCallArgs.every(a => a.period === '101' && a.count === 20));
  assert.ok(maxInFlight <= 8, `并发数不应超过 8，实际 ${maxInFlight}`);

  assert.equal(enriched.sectorSource, 'shenwan_tencent');
  assert.equal(enriched.rows[0].alphaBeta.alphaPct, 3);
  assert.equal(enriched.rows[0].alphaBeta.label, '领涨');
  assert.equal(enriched.rows[0].rs.benchmarks.csi300.status, 'ok');
  assert.equal(enriched.rows[0].rs.benchmarks.csi1000.status, 'ok');

  // 单股失败隔离：rows[1] 和 rows[2] 的 RS 为 no_data，但不影响 Alpha 或其他股票
  assert.equal(enriched.rows[1].rs.status, 'no_data');
  assert.equal(enriched.rows[1].rs.benchmarks.csi300.reason, 'stock_fetch_failed');
  assert.equal(enriched.rows[1].alphaBeta.status, 'ok');
  assert.equal(enriched.rows[2].rs.status, 'no_data');
  assert.equal(enriched.rows[2].rs.benchmarks.csi300.reason, 'stock_source_sim');
  assert.equal(enriched.rows[3].rs.status, 'ok');

  // 双基准独立：沪深300 sim，中证1000 正常
  const splitBench = await enrichAlphaBeta([rows[0]], {
    fetchSectorHeatmap: async () => ({ source: 'shenwan_tencent', sectors: [{ code: 'SW_801081', name: '半导体', changePct: 2.16 }] }),
    fetchKlineBars: async (symbol) => {
      if (symbol === 'sh000300') return { source: 'sim', bars: bench300Bars };
      if (symbol === 'sh000852') return { source: 'tencent', bars: bench1000Bars };
      return { source: 'tencent', bars: dates.map((date, t) => ({ date, close: 10 * (1 + 0.005 * t) })) };
    }
  });
  assert.equal(splitBench.rows[0].rs.status, 'ok');
  assert.equal(splitBench.rows[0].rs.benchmarks.csi300.status, 'no_data');
  assert.equal(splitBench.rows[0].rs.benchmarks.csi300.reason, 'bench_source_sim');
  assert.equal(splitBench.rows[0].rs.benchmarks.csi1000.status, 'ok');

  // 缺失 deps：不抛错、不联网、全部 no_data
  const noDeps = await enrichAlphaBeta([rows[0]], {});
  assert.equal(noDeps.sectorSource, null);
  assert.equal(noDeps.rows[0].alphaBeta.status, 'no_data');
  assert.equal(noDeps.rows[0].alphaBeta.reason, 'sector_source_mismatch');
  assert.equal(noDeps.rows[0].rs.status, 'no_data');
  assert.equal(noDeps.rows[0].rs.benchmarks.csi300.reason, 'kline_dep_missing');
  assert.equal(noDeps.rows[0].rs.benchmarks.csi1000.reason, 'kline_dep_missing');
});

test('runScreener 集成：不改评分/排序、附带 alphaBetaMeta、缺失 deps 安全降级', async () => {
  const quotes = new Map([
    ['sz002475', { symbol: 'sz002475', code: '002475', name: '立讯精密', board: '深市主板', price: 40, changePct: 2.0, amount: 5e9, source: 'tencent' }],
    ['sh600519', { symbol: 'sh600519', code: '600519', name: '贵州茅台', board: '沪市主板', price: 1500, changePct: 5.0, amount: 4e9, source: 'tencent' }]
  ]);

  const out = await runScreener(
    { id: 'scr-ab', name: 'Alpha/Beta 测试', period: '101', universe: 'watchlist_holdings', criteria: {} },
    {
      portfolio: { watchlist: ['sz002475', 'sh600519'], holdings: [] },
      fetchLiveQuotesMultiSource: async () => ({ map: quotes, source: 'tencent' }),
      recordTickAndGetMicrostructure: () => null,
      analyzeShortTermSignals: () => ({ score: 50, action: '偏多', actionLevel: 'buy', reasons: [], indicators: {} })
    }
  );

  assert.equal(out.matchedCount, 2);
  // 同分按 changePct 降序，顺序未被改动
  assert.deepEqual(out.results.map(r => r.symbol), ['sh600519', 'sz002475']);
  assert.ok(out.alphaBetaMeta);
  assert.equal(out.alphaBetaMeta.sectorSource, null);
  assert.equal(out.results[0].alphaBeta.status, 'no_data');
  assert.equal(out.results[0].rs.status, 'no_data');
});
