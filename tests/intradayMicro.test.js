'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  VWAP_BANDS,
  TURNOVER_EXTREME_PCT,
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
} = require('../intradayMicroEngine');
const { analyzeShortTermSignals } = require('../signalEngine');

function makeDailyBars(count, endDateStr, { volume = 1000, turnoverPct = undefined } = {}) {
  const bars = [];
  const end = new Date(`${endDateStr}T00:00:00Z`);
  for (let i = count - 1; i >= 0; i--) {
    const d = new Date(end.getTime() - i * 86400000);
    const time = d.toISOString().slice(0, 10);
    const bar = { time, open: 10, close: 10, high: 10.1, low: 9.9, volume };
    if (turnoverPct !== undefined) {
      bar.turnoverPct = typeof turnoverPct === 'function' ? turnoverPct(i) : turnoverPct;
    }
    bars.push(bar);
  }
  return bars;
}

test('导出常量与免责声明符合口径', () => {
  assert.deepEqual(VWAP_BANDS, { strongAbove: 0.25, huggingAbove: 0, pullback: -0.35 });
  assert.equal(TURNOVER_EXTREME_PCT, 90);
  assert.deepEqual(UPPER_SHADOW_THRESHOLDS, { minShadowPct: 1.2, bodyMultiplier: 1.8 });
  assert.match(VOLUME_PROXY_DISCLOSURE, /量能分位/);
  assert.match(VOLUME_PROXY_DISCLOSURE, /换手代理/);
  assert.match(INTRADAY_MICRO_DISCLAIMER, /描述性/);
  assert.match(INTRADAY_MICRO_DISCLAIMER, /不调整/);
  assert.match(INTRADAY_MICRO_DISCLAIMER, /VWAP/);
  assert.match(INTRADAY_MICRO_DISCLAIMER, /Tick/);
  assert.match(INTRADAY_MICRO_DISCLAIMER, /换手代理/);
});

test('简报锚点1：4只 dev = +0.50 / +0.10 / -0.20 / -0.80 聚合核验', () => {
  const items = [
    { symbol: 'sh600519', name: '贵州茅台', groups: ['watchlist'], source: 'tencent', price: 1500, vwap: 1492.5, vwapDevPct: 0.50 },
    { symbol: 'sz300750', name: '宁德时代', groups: ['watchlist'], source: 'tencent', price: 240, vwap: 239.76, vwapDevPct: 0.10 },
    { symbol: 'sh600036', name: '招商银行', groups: ['watchlist', 'resonance'], hitCount: 2, source: 'tencent', price: 38, vwap: 38.08, vwapDevPct: -0.20 },
    { symbol: 'sh688981', name: '中芯国际', groups: ['resonance'], hitCount: 3, source: 'tencent', price: 90, vwap: 90.73, vwapDevPct: -0.80 }
  ];
  const res = summarizeIntradayMicro(items, { asOf: '2027-01-02T07:00:00.000Z' });
  assert.equal(res.status, 'ok');
  assert.equal(res.asOf, '2027-01-02T07:00:00.000Z');
  assert.equal(res.overall.totalCount, 4);
  assert.equal(res.overall.validCount, 4);
  assert.equal(res.overall.aboveCount, 2);
  assert.equal(res.overall.aboveRatioPct, 50.0);
  assert.equal(res.overall.strongAboveCount, 1);
  assert.equal(res.overall.huggingAboveCount, 1);
  assert.equal(res.overall.pullbackCount, 1);
  assert.equal(res.overall.belowCount, 1);
  assert.equal(res.overall.pullbackAvgDevPct, -0.5);
  assert.equal(res.overall.deepestPullback.symbol, 'sh688981');
  assert.equal(res.overall.deepestPullback.vwapDevPct, -0.8);
  // 分组独立统计（同一标的可同时在两组）
  assert.equal(res.groups.watchlist.totalCount, 3);
  assert.equal(res.groups.watchlist.aboveCount, 2);
  assert.equal(res.groups.watchlist.aboveRatioPct, 66.7);
  assert.equal(res.groups.resonance.totalCount, 2);
  assert.equal(res.groups.resonance.aboveCount, 0);
  assert.equal(res.groups.resonance.aboveRatioPct, 0);
  assert.equal(res.groups.resonance.pullbackAvgDevPct, -0.5);
});

test('简报锚点2：分位 today=5, prior=[1..10] -> 45.0；等值与边界', () => {
  const anchor = computeTurnoverPercentile({
    todayTurnoverPct: 5,
    priorTurnoverPcts: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
  });
  assert.equal(anchor.turnoverPercentile, 45.0);
  assert.equal(anchor.percentileBasis, 'turnover');
  assert.equal(anchor.sampleDays, 10);

  // 全等值 -> 50.0
  const allTie = computeTurnoverPercentile({
    todayVolume: 100,
    priorVolumes: Array(12).fill(100)
  });
  assert.equal(allTie.turnoverPercentile, 50.0);
  assert.equal(allTie.percentileBasis, 'volume_proxy');
  assert.equal(allTie.sampleDays, 12);
  assert.equal(allTie.basisLabel, VOLUME_PROXY_DISCLOSURE);

  // 最大 / 最小
  const maxPct = computeTurnoverPercentile({ todayVolume: 999, priorVolumes: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] });
  assert.equal(maxPct.turnoverPercentile, 100.0);
  const minPct = computeTurnoverPercentile({ todayVolume: 0, priorVolumes: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] });
  assert.equal(minPct.turnoverPercentile, 0.0);
});

test('简报锚点3：上影线 open=10, price=10.1, high=10.4 预警；边界与 body=0', () => {
  const anchor = computeUpperShadow({ open: 10, price: 10.1, high: 10.4 });
  assert.equal(anchor.valid, true);
  assert.equal(anchor.upperShadow, 0.3);
  assert.equal(anchor.upperShadowPct, 2.97);
  assert.equal(anchor.body, 0.1);
  assert.equal(anchor.alert, true);

  // shadowPct 恰 1.2（含浮点 10.12 - 10 场景）且 body=0
  const exact12DojiA = computeUpperShadow({ open: 100, price: 100, high: 101.2 });
  assert.equal(exact12DojiA.upperShadowPct, 1.2);
  assert.equal(exact12DojiA.alert, true);

  const exact12DojiB = computeUpperShadow({ open: 10, price: 10, high: 10.12 });
  assert.equal(exact12DojiB.upperShadowPct, 1.2);
  assert.equal(exact12DojiB.alert, true);

  // body=0 但 shadow=0 不预警
  const flatDoji = computeUpperShadow({ open: 10, price: 10, high: 10 });
  assert.equal(flatDoji.alert, false);

  // shadow 恰等于 1.8 * body 不预警（严格 >）
  const exactRatio = computeUpperShadow({ open: 10, price: 10.1, high: 10.28 });
  assert.equal(exactRatio.alert, false);

  // shadowPct < 1.2 不预警
  const shortShadow = computeUpperShadow({ open: 10, price: 10.01, high: 10.11 });
  assert.equal(shortShadow.alert, false);

  // OHLC 缺失或 price<=0 -> valid:false, upperShadowPct:null
  const bad1 = computeUpperShadow({ open: 10, price: 0, high: 10.5 });
  assert.equal(bad1.valid, false);
  assert.equal(bad1.upperShadowPct, null);
  assert.equal(bad1.alert, false);
  const bad2 = computeUpperShadow({ open: null, price: 10, high: 10.5 });
  assert.equal(bad2.valid, false);
  assert.equal(bad2.upperShadowPct, null);
});

test('classifyVwapBand 分档边界 0.25 / 0 / -0.35 与非有限值', () => {
  assert.equal(classifyVwapBand(0.25).key, 'strong_above');
  assert.equal(classifyVwapBand(0.249).key, 'hugging_above');
  assert.equal(classifyVwapBand(0).key, 'hugging_above');
  assert.equal(classifyVwapBand(-0.001).key, 'pullback');
  assert.equal(classifyVwapBand(-0.35).key, 'pullback');
  assert.equal(classifyVwapBand(-0.351).key, 'below');
  for (const bad of [null, undefined, '', NaN, Infinity, -Infinity, true, 'abc']) {
    assert.equal(classifyVwapBand(bad), null);
  }
});

test('换手分位三档：真换手 / 量能代理 / 样本不足(<10)', () => {
  const real = computeTurnoverPercentile({
    todayTurnoverPct: 8,
    priorTurnoverPcts: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    todayVolume: 50000,
    priorVolumes: Array(15).fill(100)
  });
  assert.equal(real.percentileBasis, 'turnover');
  assert.equal(real.turnoverPercentile, 75.0);

  // priorTurnoverPcts 空 -> 退化为量能代理并披露
  const proxy = computeTurnoverPercentile({
    todayTurnoverPct: 8,
    priorTurnoverPcts: [],
    todayVolume: 9,
    priorVolumes: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
  });
  assert.equal(proxy.percentileBasis, 'volume_proxy');
  assert.equal(proxy.turnoverPercentile, 85.0);
  assert.equal(proxy.basisLabel, VOLUME_PROXY_DISCLOSURE);

  // 样本 9 个 (<10) -> null
  const insufficient = computeTurnoverPercentile({
    todayTurnoverPct: 5,
    priorTurnoverPcts: [1, 2, 3, 4, 5, 6, 7, 8, 9],
    todayVolume: 5,
    priorVolumes: [1, 2, 3, 4, 5, 6, 7, 8, 9]
  });
  assert.equal(insufficient.turnoverPercentile, null);
  assert.equal(insufficient.percentileBasis, null);
  assert.equal(insufficient.sampleDays, 9);
  assert.match(insufficient.reason, /样本不足/);
});

test('全缺失 no_data 与部分缺失 ok + missing 明细', () => {
  const allMissing = summarizeIntradayMicro([
    { symbol: 'sh600519', name: '贵州茅台', groups: ['watchlist'], source: 'no_data', vwapDevPct: null },
    { symbol: 'sz300750', name: '宁德时代', groups: ['watchlist'], source: 'sim', vwapDevPct: 1.2 }
  ]);
  assert.equal(allMissing.status, 'no_data');
  assert.equal(allMissing.overall.validCount, 0);
  assert.equal(allMissing.overall.aboveRatioPct, null);
  assert.equal(allMissing.overall.pullbackAvgDevPct, null);
  assert.equal(allMissing.overall.deepestPullback, null);
  assert.equal(allMissing.groups.resonance.emptyReason, '当日无多策略共振标的');
  assert.ok(allMissing.missing.length >= 2);

  const partial = summarizeIntradayMicro([
    { symbol: 'sh600519', name: '贵州茅台', groups: ['watchlist'], source: 'tencent', price: 1500, vwap: 1490, vwapDevPct: 0.67 },
    { symbol: 'sz300750', name: '宁德时代', groups: ['watchlist'], source: 'sina', price: 240, vwap: null, vwapDevPct: null }
  ]);
  assert.equal(partial.status, 'ok');
  assert.equal(partial.overall.totalCount, 2);
  assert.equal(partial.overall.validCount, 1);
  assert.equal(partial.overall.missingCount, 1);
  assert.equal(partial.overall.aboveRatioPct, 100.0);
  assert.equal(partial.overall.pullbackAvgDevPct, null);
  assert.ok(partial.missing.some(m => m.includes('宁德时代')));
});

test('五类 flags 触发与 tick 缺失不触发 + orderImbalance 只透传', () => {
  const priorLowVols = Array.from({ length: 15 }, (_, i) => 100 + i);

  // upper_shadow + turnover_extreme + volume_price_anomaly + flow_divergence
  const highDiv = evaluateIntradaySymbol({
    symbol: 'sh600519',
    name: '贵州茅台',
    groups: ['watchlist'],
    source: 'tencent',
    open: 10,
    price: 10.1,
    high: 10.4,
    vwap: 10.05,
    vwapDevPct: 0.50,
    tickFlowRatio: 0.30,
    orderImbalance: -0.45,
    volume: 1000,
    priorVolumes: priorLowVols
  });
  const types1 = highDiv.flags.map(f => f.type);
  assert.ok(types1.includes('upper_shadow'));
  assert.ok(types1.includes('turnover_extreme'));
  assert.ok(types1.includes('volume_price_anomaly'));
  assert.ok(types1.includes('flow_divergence'));
  assert.ok(!types1.includes('dip_absorption'));
  assert.equal(highDiv.orderImbalance, -0.45);
  assert.equal(highDiv.percentileBasis, 'volume_proxy');

  // dip_absorption (dev <= -0.35 && tick >= 0.62)
  const dip = evaluateIntradaySymbol({
    symbol: 'sz300750',
    name: '宁德时代',
    groups: ['resonance'],
    hitCount: 2,
    source: 'tencent',
    open: 10,
    price: 9.9,
    high: 10,
    vwap: 10,
    vwapDevPct: -0.35,
    tickFlowRatio: 0.62,
    orderImbalance: 0.3,
    volume: 50,
    priorVolumes: priorLowVols
  });
  assert.deepEqual(dip.flags.map(f => f.type), ['dip_absorption']);
  assert.equal(dip.orderImbalance, 0.3);

  // tick 缺失：flow_divergence / dip_absorption / tick 版 volume_price_anomaly 均不触发
  const noTickHigh = evaluateIntradaySymbol({
    symbol: 'sh600036',
    name: '招商银行',
    source: 'sina',
    open: 10,
    price: 10.05,
    high: 10.08,
    vwap: 10,
    vwapDevPct: 0.50,
    tickFlowRatio: null,
    orderImbalance: null,
    volume: 1000,
    priorVolumes: priorLowVols
  });
  assert.deepEqual(noTickHigh.flags.map(f => f.type), ['turnover_extreme']);
  assert.equal(noTickHigh.tickFlowRatio, null);
  assert.equal(noTickHigh.orderImbalance, null);
  assert.ok(noTickHigh.missing.some(m => m.includes('Tick流向缺失')));

  const noTickLow = evaluateIntradaySymbol({
    symbol: 'sh688981',
    name: '中芯国际',
    source: 'sina',
    open: 10,
    price: 9.9,
    high: 9.95,
    vwap: 10,
    vwapDevPct: -0.80,
    tickFlowRatio: null,
    orderImbalance: null,
    volume: 50,
    priorVolumes: priorLowVols
  });
  assert.deepEqual(noTickLow.flags, []);
});

test('selectPriorBars：末根当日剔除取前20、末根昨日取末20、去重排序', () => {
  const barsWithToday = makeDailyBars(25, '2027-01-02');
  const prior1 = selectPriorBars(barsWithToday, '2027-01-02', 20);
  assert.equal(prior1.length, 20);
  assert.equal(prior1[prior1.length - 1].time, '2027-01-01');

  const barsEndedYesterday = makeDailyBars(25, '2027-01-01');
  const prior2 = selectPriorBars(barsEndedYesterday, '2027-01-02', 20);
  assert.equal(prior2.length, 20);
  assert.equal(prior2[prior2.length - 1].time, '2027-01-01');

  // 乱序 + 重复日期
  const dup = [...barsEndedYesterday].reverse().concat([barsEndedYesterday[barsEndedYesterday.length - 1]]);
  const prior3 = selectPriorBars(dup, '2027-01-02', 20);
  assert.equal(prior3.length, 20);
  assert.ok(prior3[0].time < prior3[19].time);
  assert.equal(prior3[19].time, '2027-01-01');

  assert.deepEqual(selectPriorBars([], '2027-01-02', 20), []);
  assert.deepEqual(selectPriorBars(null, '2027-01-02', 20), []);
});

test('buildIntradayMicro 注入 fake deps：缺 deps 不联网 / 单源失败 / 截断 / 共振空组 / 并发<=6', async () => {
  // 缺 deps：直接 no_data，不联网
  const noDeps = await buildIntradayMicro();
  assert.equal(noDeps.status, 'no_data');
  assert.equal(noDeps.overall.validCount, 0);
  assert.equal(noDeps.meta.quoteSource, 'no_data');

  // 共振空组明示且剔除非共振 (isResonance:false)
  const emptyRes = await buildIntradayMicro({
    getWatchlist: async () => ['sh600519', 'sh000001'], // 含指数将被剔除
    getResonanceTop: async () => [{ symbol: 'sz300750', name: '宁德时代', isResonance: false, hitCount: 1 }],
    fetchQuotes: async syms => {
      assert.deepEqual(syms, ['sh600519']);
      return {
        source: 'tencent',
        map: new Map([
          ['sh600519', { symbol: 'sh600519', name: '贵州茅台', source: 'tencent', price: 1500, open: 1490, high: 1505, volume: 1000, turnoverRate: 1.5, micro: { vwap: 1495, vwapDevPct: 0.33, tickFlowRatio: 0.7, orderImbalance: 0.2 } }]
        ])
      };
    },
    fetchDailyBars: async () => ({ source: 'tencent', bars: makeDailyBars(22, '2027-01-01', { volume: 800 }) }),
    now: '2027-01-02T07:00:00.000Z'
  });
  assert.equal(emptyRes.status, 'ok');
  assert.equal(emptyRes.groups.resonance.totalCount, 0);
  assert.equal(emptyRes.groups.resonance.emptyReason, '当日无多策略共振标的');
  assert.equal(emptyRes.symbols.length, 1);
  assert.equal(emptyRes.meta.percentileNote, VOLUME_PROXY_DISCLOSURE);

  // 单源失败隔离 + 上限 30 截断披露 + 并发 <= 6
  const manyWatch = Array.from({ length: 35 }, (_, i) => `sh${600000 + i + 10}`);
  let activeConc = 0;
  let maxConc = 0;
  const isoRes = await buildIntradayMicro({
    getWatchlist: async () => manyWatch,
    getResonanceTop: async () => { throw new Error('signal log corrupt'); },
    fetchQuotes: async syms => {
      assert.equal(syms.length, 30);
      const map = new Map();
      for (const s of syms) {
        map.set(s, {
          symbol: s,
          name: `股${s.slice(-2)}`,
          source: 'tencent',
          price: 10.1,
          open: 10,
          high: 10.15,
          volume: 500,
          micro: { vwap: 10, vwapDevPct: 1.0, tickFlowRatio: 0.5, orderImbalance: 0 }
        });
      }
      return { source: 'tencent', map };
    },
    fetchDailyBars: async sym => {
      activeConc += 1;
      if (activeConc > maxConc) maxConc = activeConc;
      await new Promise(r => setTimeout(r, 5));
      activeConc -= 1;
      if (sym === manyWatch[0]) throw new Error('kline timeout');
      return { source: 'tencent', bars: makeDailyBars(15, '2027-01-01', { volume: 400 }) };
    },
    now: '2027-01-02T07:00:00.000Z'
  });
  assert.equal(isoRes.status, 'ok');
  assert.equal(isoRes.meta.watchlistTotal, 35);
  assert.equal(isoRes.meta.watchlistUsed, 30);
  assert.equal(isoRes.meta.watchlistTruncated, 5);
  assert.ok(maxConc <= 6, `concurrency exceeded 6: ${maxConc}`);
  assert.ok(isoRes.missing.some(m => m.includes('signal log corrupt')));
  assert.ok(isoRes.missing.some(m => m.includes('已截断')));
  const firstSym = isoRes.symbols.find(s => s.symbol === manyWatch[0]);
  assert.equal(firstSym.turnoverPercentile, null);
  assert.ok(firstSym.missing.some(m => m.includes('kline timeout')));

  // sim 行情不进有效集
  const simBlocked = await buildIntradayMicro({
    getWatchlist: async () => ['sh600519'],
    fetchQuotes: async () => ({ source: 'sim', map: new Map([['sh600519', { symbol: 'sh600519', source: 'sim', price: 1500, micro: { vwap: 1490, vwapDevPct: 0.67 } }]]) }),
    now: '2027-01-02T07:00:00.000Z'
  });
  assert.equal(simBlocked.status, 'no_data');
  assert.equal(simBlocked.overall.validCount, 0);
});

test('signalEngine 消费 null tickFlowRatio 不误触发均价线下方资金派发', () => {
  const bars = makeDailyBars(30, '2027-01-02');
  const res = analyzeShortTermSignals(bars, { vwap: 10.5, vwapDevPct: -0.8, tickFlowRatio: null, orderImbalance: null });
  assert.ok(!res.reasons.some(r => r.includes('均价线下方资金派发')));
});
