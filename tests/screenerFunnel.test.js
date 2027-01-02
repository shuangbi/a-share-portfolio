'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { DATA_DIR_ENV, DataSafetyError } = require('../dataSafety');
const {
  FACTOR_DISCLAIMER,
  groupSignalReasons,
  analyzeShortTermSignals
} = require('../signalEngine');
const {
  ANALYZE_CAP,
  runScreener,
  writeLastScreenerResult,
  readLastScreenerResult
} = require('../screenerEngine');
const {
  SIGNAL_EVENT_RETENTION_DAYS,
  getSignalEventsFile,
  readSignalEventLog,
  pruneOldEvents,
  annotateResonance,
  sortSignalEvents,
  recordScreenerRunEvents,
  querySignalEvents,
  getDailySignalEventSummary
} = require('../signalEventLog');
const { buildSignalEventsSectionMarkdown } = require('../digestEngine');

function withTempDataDir(fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashare-funnel-'));
  const prev = process.env[DATA_DIR_ENV];
  process.env[DATA_DIR_ENV] = tmpDir;
  try {
    return fn(tmpDir);
  } finally {
    if (prev === undefined) delete process.env[DATA_DIR_ENV];
    else process.env[DATA_DIR_ENV] = prev;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function makeBars(count, basePrice = 10, step = 0.05, volBase = 1000) {
  const bars = [];
  let p = basePrice;
  for (let i = 0; i < count; i++) {
    const open = p;
    const close = Number((p + step).toFixed(2));
    const high = Number((Math.max(open, close) + 0.05).toFixed(2));
    const low = Number((Math.min(open, close) - 0.05).toFixed(2));
    const vol = i === count - 1 ? volBase * 2 : volBase;
    bars.push({
      time: `2026-12-${String((i % 28) + 1).padStart(2, '0')}`,
      open,
      high,
      low,
      close,
      volume: vol
    });
    p = close;
  }
  return bars;
}

function makeLiveQuote(idx, overrides = {}) {
  const code = String(600001 + idx).padStart(6, '0');
  const symbol = `sh${code}`;
  return {
    symbol,
    code,
    name: `测试股${idx}`,
    board: '沪市主板',
    limitPct: 10,
    isIndex: false,
    price: 12.5,
    prevClose: 12.0,
    open: 12.1,
    high: 12.6,
    low: 12.0,
    change: 0.5,
    changePct: 4.17,
    volume: 500000,
    amount: 3e8,
    source: 'tencent',
    ...overrides
  };
}

function assertFunnelConserved(funnel) {
  assert.ok(funnel && typeof funnel === 'object');
  assert.equal(funnel.conserved, true);
  assert.equal(
    funnel.excludedTotal + funnel.matched + funnel.truncated,
    funnel.scanned,
    '剔除 + 命中 + 截断 必须等于 扫描数'
  );
  const sumCategories = Object.values(funnel.exclusionSummary).reduce((a, b) => a + b, 0);
  assert.equal(sumCategories, funnel.excludedTotal, '分类剔除汇总之和必须等于 excludedTotal');
  const sumReasons = funnel.exclusionReasons.reduce((a, r) => a + r.count, 0);
  assert.equal(sumReasons, funnel.excludedTotal, '明细剔除原因之和必须等于 excludedTotal');
  const sumStageExclusions = funnel.stages.reduce((a, s) => a + s.excluded, 0);
  assert.equal(sumStageExclusions + funnel.matched, funnel.scanned, '各阶段剔除(含截断) + 命中 必须等于 扫描数');
}

// --- 1. 漏斗守恒 & 80 只截断披露 ---

test('runScreener 漏斗守恒：覆盖行情条件/数据不可用/技术条件/涨停/位置/RS10 剔除归类', async () => {
  const quotes = [
    makeLiveQuote(0, { board: '创业板' }), // board_mismatch
    makeLiveQuote(1, { amount: 0.5e8 }), // amount_below_min
    makeLiveQuote(2, { isIndex: true }), // index_excluded
    makeLiveQuote(3), // kline_unavailable (sim)
    makeLiveQuote(4), // kline_error (throw)
    makeLiveQuote(5), // technical excluded (low score)
    makeLiveQuote(6), // limit_up excluded (no limit-up bars)
    makeLiveQuote(7), // price_position excluded (near high)
    makeLiveQuote(8), // rs10 excluded (underperform index)
    makeLiveQuote(9)  // matched!
  ];
  const quoteMap = new Map(quotes.map(q => [q.symbol, q]));

  const flatBars = makeBars(65, 10, 0.01, 1000);
  const noLimitUpBars = makeBars(65, 10, 0.01, 1000);
  const limitUpLowBars = makeBars(65, 20, -0.1, 1000);
  // Make bar[-5] jump +10% limit-up then fall back low to pass limitUp & low posPct
  limitUpLowBars[58].close = 10.0;
  limitUpLowBars[59].open = 10.0;
  limitUpLowBars[59].close = 11.0;
  limitUpLowBars[59].high = 11.0;
  limitUpLowBars[59].low = 10.0;
  limitUpLowBars[60].close = 10.5;
  limitUpLowBars[61].close = 10.4;
  limitUpLowBars[62].close = 10.5;
  limitUpLowBars[63].close = 10.6;
  limitUpLowBars[64].close = 10.8;

  const limitUpHighBars = makeBars(65, 10, 0.1, 1000);
  limitUpHighBars[62].close = 15.0;
  limitUpHighBars[63].close = 16.5;
  limitUpHighBars[63].high = 16.5;
  limitUpHighBars[64].close = 17.0;
  limitUpHighBars[64].high = 17.0;

  // Bar 54 -> 64 return for quote 8: flat (< index)
  const limitUpRsLowBars = limitUpLowBars.map(b => ({ ...b }));
  limitUpRsLowBars[54].close = 11.5;
  limitUpRsLowBars[64].close = 10.8;

  // Bar 54 -> 64 return for quote 9: strong (> index)
  const limitUpMatchBars = limitUpLowBars.map(b => ({ ...b }));
  limitUpMatchBars[54].close = 9.0;
  limitUpMatchBars[64].close = 10.8;

  const screener = {
    id: 'scr-test-funnel',
    name: '漏斗守恒测试策略',
    universe: 'watchlist_holdings',
    period: '101',
    criteria: {
      boards: ['沪市主板'],
      minAmountYi: 1,
      minScore: 10,
      limitUpLookbackDays: 10,
      maxPricePosPct: 60,
      minRs10Pct: 2
    }
  };

  const res = await runScreener(screener, {
    portfolio: {
      holdings: [],
      watchlist: quotes.map(q => q.symbol)
    },
    fetchLiveQuotesMultiSource: async () => ({ map: quoteMap, source: 'tencent' }),
    fetchKlineBars: async (symbol) => {
      if (symbol === 'sh000001') {
        const idxBars = makeBars(15, 3000, 0, 1000);
        idxBars[4].close = 3000;
        idxBars[14].close = 3030; // +1%
        return { bars: idxBars, source: 'tencent' };
      }
      if (symbol === quotes[3].symbol) return { bars: flatBars, source: 'sim' };
      if (symbol === quotes[4].symbol) throw new Error('network error');
      if (symbol === quotes[5].symbol) return { bars: flatBars, source: 'tencent' };
      if (symbol === quotes[6].symbol) return { bars: noLimitUpBars, source: 'tencent' };
      if (symbol === quotes[7].symbol) return { bars: limitUpHighBars, source: 'tencent' };
      if (symbol === quotes[8].symbol) return { bars: limitUpRsLowBars, source: 'tencent' };
      if (symbol === quotes[9].symbol) return { bars: limitUpMatchBars, source: 'tencent' };
      return { bars: flatBars, source: 'tencent' };
    },
    recordTickAndGetMicrostructure: () => null,
    analyzeShortTermSignals: (bars) => {
      if (bars === flatBars) {
        return {
          score: 0,
          action: '观望',
          actionLevel: 'neutral',
          reasons: ['弱势'],
          factorBreakdown: groupSignalReasons([], 0),
          indicators: {}
        };
      }
      return {
        score: 30,
        action: '偏多关注',
        actionLevel: 'buy',
        reasons: ['MA5上穿MA10金叉'],
        factorBreakdown: groupSignalReasons([{ group: 'trend_ma', delta: 30, reason: 'MA5上穿MA10金叉' }], 30),
        indicators: {}
      };
    }
  });

  assert.equal(res.scannedCount, 10);
  assertFunnelConserved(res.funnel);
  assert.equal(res.funnel.scanned, 10);
  assert.equal(res.funnel.quotePassed, 7);
  assert.equal(res.funnel.truncated, 0);
  assert.equal(res.funnel.exclusionSummary.quote, 3);
  assert.equal(res.funnel.exclusionSummary.dataUnavailable, 2);
  assert.equal(res.funnel.exclusionSummary.technical, 1);
  assert.equal(res.funnel.exclusionSummary.limitUp, 1);
  assert.equal(res.funnel.exclusionSummary.pricePosition, 1);
  assert.equal(res.funnel.exclusionSummary.rs10, 1);
  assert.equal(res.funnel.matched, 1);
  assert.equal(res.results[0].symbol, quotes[9].symbol);
  assert.ok(res.results[0].factorBreakdown);
  assert.equal(res.results[0].factorBreakdown.sumCheck, 30);
});

test('runScreener 80 只截断披露与守恒（100只候选 -> 分析80只，截断20只）', async () => {
  const quotes = Array.from({ length: 100 }, (_, i) => makeLiveQuote(i));
  const quoteMap = new Map(quotes.map(q => [q.symbol, q]));
  const bars = makeBars(65, 10, 0.1, 1000);

  const screener = {
    id: 'scr-cap-test',
    name: '截断测试',
    universe: 'watchlist_holdings',
    period: '101',
    criteria: { minScore: 10 }
  };

  const res = await runScreener(screener, {
    portfolio: { holdings: [], watchlist: quotes.map(q => q.symbol) },
    fetchLiveQuotesMultiSource: async () => ({ map: quoteMap, source: 'tencent' }),
    fetchKlineBars: async () => ({ bars, source: 'tencent' }),
    recordTickAndGetMicrostructure: () => null,
    analyzeShortTermSignals: () => ({
      score: 20,
      action: '偏多关注',
      actionLevel: 'buy',
      reasons: ['短期均线多头排列'],
      factorBreakdown: groupSignalReasons([{ group: 'trend_ma', delta: 20, reason: '短期均线多头排列' }], 20),
      indicators: {}
    })
  });

  assert.equal(ANALYZE_CAP, 80);
  assert.equal(res.funnel.scanned, 100);
  assert.equal(res.funnel.quotePassed, 100);
  assert.equal(res.funnel.analyzed, 80);
  assert.equal(res.funnel.truncated, 20);
  assert.ok(res.funnel.truncatedReason.includes('80'));
  assert.ok(res.funnel.truncatedReason.includes('20'));
  assert.equal(res.funnel.matched, 80);
  assertFunnelConserved(res.funnel);
});

test('last-screener-result 缓存读写保留 funnel，且兼容无 funnel 旧结果', () => {
  withTempDataDir(() => {
    const sampleFunnel = {
      scanned: 10,
      quotePassed: 8,
      analyzed: 8,
      truncated: 0,
      matched: 2,
      excludedTotal: 8,
      conserved: true
    };
    writeLastScreenerResult({
      title: '测试',
      metaText: 'meta',
      period: '101',
      funnel: sampleFunnel,
      results: []
    });
    const saved = readLastScreenerResult();
    assert.deepEqual(saved.funnel, sampleFunnel);

    // 旧格式（无 funnel 字段）
    writeLastScreenerResult({
      title: '旧格式',
      metaText: 'meta',
      period: '101',
      results: []
    });
    const legacy = readLastScreenerResult();
    assert.equal(legacy.funnel, undefined);
  });
});

// --- 2. 因子分组小计 = 总分 & 无法归类归「其他」 ---

test('signalEngine factorBreakdown：短K线、趋势上涨、下跌及超限截断均满足分组小计之和=总分', () => {
  // 短 K 线 (<26)
  const shortRes = analyzeShortTermSignals(makeBars(10));
  assert.equal(shortRes.factorBreakdown.disclaimer, FACTOR_DISCLAIMER);
  assert.equal(shortRes.factorBreakdown.totalScore, shortRes.score);
  assert.equal(
    shortRes.factorBreakdown.groups.reduce((s, g) => s + g.subtotal, 0),
    shortRes.score
  );

  // 正常上涨
  const upRes = analyzeShortTermSignals(makeBars(70, 10, 0.15, 1000), {
    vwap: 15,
    vwapDevPct: 0.8,
    tickFlowRatio: 0.75,
    marketMakerSymmetric: true
  });
  assert.equal(upRes.factorBreakdown.disclaimer, '分组为解释用途，非新评分体系');
  assert.equal(upRes.factorBreakdown.sumCheck, upRes.score);
  assert.equal(
    upRes.factorBreakdown.groups.reduce((s, g) => s + g.subtotal, 0),
    upRes.score
  );

  // 正常下跌
  const downRes = analyzeShortTermSignals(makeBars(70, 30, -0.2, 1000), {
    vwap: 20,
    vwapDevPct: -0.9,
    tickFlowRatio: 0.2
  });
  assert.equal(downRes.factorBreakdown.sumCheck, downRes.score);
  assert.equal(
    downRes.factorBreakdown.groups.reduce((s, g) => s + g.subtotal, 0),
    downRes.score
  );

  // 无法归类理由归「其他」不丢分 + 区间截断(-100~100)差额归「其他」保证守恒
  const customFb = groupSignalReasons([
    { reason: '放量拉升 (量比 2.1)', delta: 18 },
    { reason: 'MA5上穿MA10金叉', delta: 32 },
    { reason: 'MACD金叉动能转强', delta: 25 },
    { reason: '三红兵连阳推进 (+5%)', delta: 24 },
    { reason: '神秘未归类信号XYZ', delta: 15 }
  ], 100);
  const byKey = new Map(customFb.groups.map(g => [g.key, g]));
  assert.equal(byKey.get('volume_flow').subtotal, 18);
  assert.equal(byKey.get('trend_ma').subtotal, 32);
  assert.equal(byKey.get('momentum_rsi').subtotal, 25);
  assert.equal(byKey.get('pattern_position').subtotal, 24);
  assert.equal(customFb.rawScore, 114);
  assert.equal(customFb.clampedDelta, -14);
  // other = +15(神秘未归类) + (-14)(总分区间截断) = +1
  assert.equal(byKey.get('other').subtotal, 1);
  assert.equal(customFb.sumCheck, 100);
  assert.equal(
    customFb.groups.reduce((s, g) => s + g.subtotal, 0),
    100
  );
  assert.ok(byKey.get('other').items.some(i => i.reason.includes('神秘未归类')));
});

// --- 3. 信号事件日志：落盘、90 天滚动淘汰、损坏隔离 ---

test('signalEventLog 落盘、同策略同日去重不误标共振、原子写无 tmp 残留', () => {
  withTempDataDir(tmpDir => {
    const now = new Date('2027-01-02T07:30:00.000Z'); // 2027-01-02 15:30 CST
    const r1 = recordScreenerRunEvents({
      screenerId: 'scr-a',
      screenerName: '策略A',
      source: 'tencent',
      runAt: now.toISOString(),
      results: [{
        symbol: 'sh600519',
        code: '600519',
        name: '贵州茅台',
        score: 40,
        action: '短线买点',
        actionLevel: 'strong_buy',
        price: 1500,
        changePct: 2.1,
        reasons: ['MA5上穿MA10金叉'],
        source: 'tencent'
      }]
    }, { now });

    assert.equal(r1.recorded, 1);
    assert.equal(r1.resonanceCount, 0);
    const file = getSignalEventsFile();
    assert.equal(file, path.join(tmpDir, 'signal-events.json'));
    assert.ok(fs.existsSync(file));
    assert.deepEqual(fs.readdirSync(tmpDir).filter(f => f.includes('.tmp')), []);

    // 同日同一策略再次运行 -> 去重覆盖，hitCount 仍为 1
    const r2 = recordScreenerRunEvents({
      screenerId: 'scr-a',
      screenerName: '策略A',
      source: 'tencent',
      runAt: new Date('2027-01-02T08:00:00.000Z').toISOString(),
      results: [{
        symbol: 'sh600519',
        code: '600519',
        name: '贵州茅台',
        score: 48,
        action: '短线买点',
        actionLevel: 'strong_buy',
        price: 1510,
        changePct: 2.8,
        reasons: ['MA5上穿MA10金叉', '放量拉升'],
        source: 'tencent'
      }]
    }, { now: new Date('2027-01-02T08:00:00.000Z') });

    assert.equal(r2.totalEvents, 1);
    assert.equal(r2.resonanceCount, 0);
    const log = readSignalEventLog();
    assert.equal(log.events.length, 1);
    assert.equal(log.events[0].score, 48);
    assert.equal(log.events[0].hitCount, 1);
    assert.equal(log.events[0].isResonance, false);
    assert.equal(log.retentionDays, SIGNAL_EVENT_RETENTION_DAYS);
  });
});

test('signalEventLog 90 天滚动淘汰：91天前剔除，90天内与当日保留', () => {
  const now = new Date('2027-01-02T04:00:00.000Z'); // 2027-01-02 12:00 CST
  // 90 days before 2027-01-02 is 2026-10-04
  const events = [
    { date: '2026-10-03', screenerId: 'scr-a', symbol: 'sh600001', timestamp: '2026-10-03T06:00:00.000Z' },
    { date: '2026-10-04', screenerId: 'scr-a', symbol: 'sh600002', timestamp: '2026-10-04T06:00:00.000Z' },
    { date: '2027-01-02', screenerId: 'scr-a', symbol: 'sh600003', timestamp: '2027-01-02T03:00:00.000Z' }
  ];
  const { kept, prunedCount, cutoffDateStr } = pruneOldEvents(events, now, 90);
  assert.equal(cutoffDateStr, '2026-10-04');
  assert.equal(prunedCount, 1);
  assert.deepEqual(kept.map(e => e.symbol), ['sh600002', 'sh600003']);

  withTempDataDir(() => {
    recordScreenerRunEvents({
      screenerId: 'scr-old',
      screenerName: '旧策略',
      source: 'tencent',
      runAt: '2026-10-03T06:00:00.000Z',
      results: [{ symbol: 'sh600001', code: '600001', name: '旧股', score: 10, source: 'tencent' }]
    }, { now: new Date('2026-10-03T06:00:00.000Z') });

    const r = recordScreenerRunEvents({
      screenerId: 'scr-new',
      screenerName: '新策略',
      source: 'tencent',
      runAt: now.toISOString(),
      results: [{ symbol: 'sh600009', code: '600009', name: '新股', score: 25, source: 'tencent' }]
    }, { now });

    assert.equal(r.prunedCount, 1);
    assert.equal(r.totalEvents, 1);
    const queried = querySignalEvents({ now });
    assert.equal(queried.events.length, 1);
    assert.equal(queried.events[0].symbol, 'sh600009');
  });
});

test('signalEventLog 损坏处理：非法 JSON 与缺字段隔离至 .corrupt-* 并抛错不静默吞', () => {
  withTempDataDir(tmpDir => {
    const file = getSignalEventsFile();
    fs.writeFileSync(file, '{ broken json !!!', 'utf8');

    const origErr = console.error;
    const logs = [];
    console.error = (...args) => logs.push(args.join(' '));
    try {
      assert.throws(
        () => readSignalEventLog(),
        err => err instanceof DataSafetyError && err.code === 'DATA_FILE_CORRUPT' && Boolean(err.quarantinedPath)
      );
    } finally {
      console.error = origErr;
    }

    const corruptFiles = fs.readdirSync(tmpDir).filter(f => f.startsWith('signal-events.json.corrupt-'));
    assert.equal(corruptFiles.length, 1);
    assert.ok(logs.length > 0);
  });

  withTempDataDir(tmpDir => {
    const file = getSignalEventsFile();
    fs.writeFileSync(file, JSON.stringify({ events: [{ foo: 'bar' }] }), 'utf8');
    const origErr = console.error;
    console.error = () => {};
    try {
      assert.throws(
        () => querySignalEvents(),
        err => err instanceof DataSafetyError && err.code === 'DATA_FILE_CORRUPT' && err.dataCorrupt === true
      );
    } finally {
      console.error = origErr;
    }
    const corruptFiles = fs.readdirSync(tmpDir).filter(f => f.startsWith('signal-events.json.corrupt-'));
    assert.equal(corruptFiles.length, 1);
  });
});

// --- 4. 共振标记（hitCount>=2）与日志/digest 置顶排序 ---

test('共振标记与排序：多选股器同日同标的 hitCount>=2 标共振，日志与 digest 置顶', () => {
  withTempDataDir(() => {
    const d1 = new Date('2027-01-02T07:00:00.000Z');
    const d0 = new Date('2027-01-01T07:00:00.000Z');

    // 前一日单策略高分
    recordScreenerRunEvents({
      screenerId: 'scr-1',
      screenerName: '策略1',
      source: 'tencent',
      runAt: d0.toISOString(),
      results: [{ symbol: 'sh600100', code: '600100', name: '昨日高分', score: 95, source: 'tencent' }]
    }, { now: d0 });

    // 今日：策略1 命中 单策略高分(sh600999:90) + 双共振(sh600200:35) + 三共振(sh600300:25)
    recordScreenerRunEvents({
      screenerId: 'scr-1',
      screenerName: '策略1',
      source: 'tencent',
      runAt: d1.toISOString(),
      results: [
        { symbol: 'sh600999', code: '600999', name: '单策高分', score: 90, source: 'tencent' },
        { symbol: 'sh600200', code: '600200', name: '双共振股', score: 35, source: 'tencent' },
        { symbol: 'sh600300', code: '600300', name: '三共振股', score: 25, source: 'tencent' }
      ]
    }, { now: d1 });

    // 今日：策略2 命中 双共振 + 三共振
    recordScreenerRunEvents({
      screenerId: 'scr-2',
      screenerName: '策略2',
      source: 'eastmoney',
      runAt: d1.toISOString(),
      results: [
        { symbol: 'sh600200', code: '600200', name: '双共振股', score: 32, source: 'eastmoney' },
        { symbol: 'sh600300', code: '600300', name: '三共振股', score: 28, source: 'eastmoney' }
      ]
    }, { now: d1 });

    // 今日：策略3 命中 三共振
    const rec3 = recordScreenerRunEvents({
      screenerId: 'scr-3',
      screenerName: '策略3',
      source: 'sina',
      runAt: d1.toISOString(),
      results: [
        { symbol: 'sh600300', code: '600300', name: '三共振股', score: 20, source: 'sina' }
      ]
    }, { now: d1 });

    assert.equal(rec3.resonanceCount, 2);

    const q = querySignalEvents({ now: d1 });
    assert.equal(q.resonanceTotal, 5); // 3 events for sh600300 + 2 events for sh600200
    // 最近日期优先，同日内：3共振 -> 2共振 -> 单策略高分，最后是前一日
    assert.equal(q.events[0].symbol, 'sh600300');
    assert.equal(q.events[0].hitCount, 3);
    assert.equal(q.events[0].isResonance, true);
    const firstDoubleIdx = q.events.findIndex(e => e.symbol === 'sh600200');
    const singleHighIdx = q.events.findIndex(e => e.symbol === 'sh600999');
    const prevDayIdx = q.events.findIndex(e => e.symbol === 'sh600100');
    assert.ok(firstDoubleIdx > 0 && firstDoubleIdx < singleHighIdx);
    assert.ok(singleHighIdx < prevDayIdx);

    // Digest summary 置顶共振标的
    const summary = getDailySignalEventSummary('2027-01-02', { now: d1 });
    assert.equal(summary.status, 'ok');
    assert.equal(summary.hitCount, 6);
    assert.equal(summary.uniqueSymbolCount, 3);
    assert.equal(summary.resonanceCount, 2);
    assert.deepEqual(summary.topSymbols.map(s => s.symbol), ['sh600300', 'sh600200', 'sh600999']);
    assert.equal(summary.topSymbols[0].isResonance, true);
    assert.equal(summary.topSymbols[0].hitCount, 3);
    assert.equal(summary.topSymbols[2].isResonance, false);

    const md = buildSignalEventsSectionMarkdown(summary);
    assert.ok(md.includes('当日信号事件摘要'));
    assert.ok(md.includes('共振标的**：2 只'));
    assert.ok(md.indexOf('三共振股') < md.indexOf('双共振股'));
    assert.ok(md.indexOf('双共振股') < md.indexOf('单策高分'));

    // Pure sort/annotate check
    const raw = [
      { date: '2027-01-02', screenerId: 'a', symbol: 's1', score: 80, timestamp: '2027-01-02T01:00:00Z' },
      { date: '2027-01-02', screenerId: 'a', symbol: 's2', score: 10, timestamp: '2027-01-02T01:00:00Z' },
      { date: '2027-01-02', screenerId: 'b', symbol: 's2', score: 15, timestamp: '2027-01-02T02:00:00Z' }
    ];
    const sorted = sortSignalEvents(annotateResonance(raw));
    assert.equal(sorted[0].symbol, 's2');
    assert.equal(sorted[0].isResonance, true);
    assert.equal(sorted[2].symbol, 's1');
    assert.equal(sorted[2].isResonance, false);

    // Digest error markdown 不静默吞错
    const errMd = buildSignalEventsSectionMarkdown({
      status: 'error',
      date: '2027-01-02',
      error: '信号事件日志已损坏',
      quarantinedPath: '/tmp/signal-events.json.corrupt-1'
    });
    assert.ok(errMd.includes('信号事件日志已损坏'));
    assert.ok(errMd.includes('corrupt-1'));
  });
});
