'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  FACTOR_ATTRIBUTION_HORIZONS,
  FACTOR_ATTRIBUTION_MIN_SAMPLE,
  FACTOR_ATTRIBUTION_DISCLAIMER,
  extractFactorTags,
  evaluateEventOutcome,
  aggregateFactorAttribution,
  buildFactorAttribution
} = require('../factorAttribution');

function makeEvent({ date, symbol, screenerId = 's1', source = 'tencent', groups = null }) {
  const ev = {
    date,
    symbol,
    screenerId,
    screenerName: screenerId,
    source
  };
  if (groups !== null) {
    ev.factorBreakdown = { groups };
  }
  return ev;
}

test('导出常量符合约定口径', () => {
  assert.deepEqual([...FACTOR_ATTRIBUTION_HORIZONS], [3, 5, 10]);
  assert.equal(FACTOR_ATTRIBUTION_MIN_SAMPLE, 10);
  assert.match(FACTOR_ATTRIBUTION_DISCLAIMER, /描述性/);
  assert.match(FACTOR_ATTRIBUTION_DISCLAIMER, /收盘/);
  assert.match(FACTOR_ATTRIBUTION_DISCLAIMER, /成本/);
  assert.match(FACTOR_ATTRIBUTION_DISCLAIMER, /选择偏差/);
  assert.match(FACTOR_ATTRIBUTION_DISCLAIMER, /重复计入/);
});

test('extractFactorTags 只取 subtotal>0 的组并保持固定组序', () => {
  const tags = extractFactorTags({
    factorBreakdown: {
      groups: [
        { key: 'other', label: '其他', subtotal: 5 },
        { key: 'trend_ma', label: '趋势均线', subtotal: -12 },
        { key: 'volume_flow', label: '资金量能', subtotal: 18 },
        { key: 'momentum_rsi', label: '动量RSI', subtotal: 0 },
        { key: 'pattern_position', label: '形态位置', subtotal: 22 },
        { key: 'unknown_group', label: '未知', subtotal: 99 }
      ]
    }
  });
  assert.deepEqual(tags, ['volume_flow', 'pattern_position', 'other']);
  assert.deepEqual(extractFactorTags({}), []);
  assert.deepEqual(extractFactorTags({
    factorBreakdown: {
      groups: [
        { key: 'volume_flow', subtotal: 0 },
        { key: 'trend_ma', subtotal: -10 }
      ]
    }
  }), []);
});

test('evaluateEventOutcome 兼容 time/date 前10字符、严格限定回撤窗口并标记 pending', () => {
  const bars = [
    { time: '2026-10-01 15:00', close: 9, low: 5 },
    { date: '2026-10-02', close: 10, low: 7 },
    { time: '2026-10-05', close: 10.2, low: 9.5 },
    { date: '2026-10-06 15:00', close: 10.5, low: 9.2 },
    { time: '2026-10-07', close: 11, low: 9.8 },
    { date: '2026-10-08', close: 10.8, low: 9.0 },
    { time: '2026-10-09', close: 9.5, low: 9.4 }
  ];

  const out = evaluateEventOutcome({ date: '2026-10-02', symbol: 'sh600519' }, bars, [3, 5, 10]);
  assert.equal(out.status, 'ok');
  assert.equal(out.entryDate, '2026-10-02');
  assert.equal(out.entryPrice, 10);

  // T+3: close 11/10-1 = +10%, low in [idx+1..idx+3] = [9.5, 9.2, 9.8] => -8%
  assert.equal(out.outcomes[3].status, 'mature');
  assert.equal(out.outcomes[3].exitDate, '2026-10-07');
  assert.equal(out.outcomes[3].exitPrice, 11);
  assert.equal(out.outcomes[3].returnPct, 10);
  assert.equal(out.outcomes[3].maxDrawdownPct, -8);

  // T+5: close 9.5/10-1 = -5%, low in [idx+1..idx+5] includes 9.0 => -10%
  assert.equal(out.outcomes[5].status, 'mature');
  assert.equal(out.outcomes[5].exitDate, '2026-10-09');
  assert.equal(out.outcomes[5].exitPrice, 9.5);
  assert.equal(out.outcomes[5].returnPct, -5);
  assert.equal(out.outcomes[5].maxDrawdownPct, -10);

  // T+10: window not finished => pending
  assert.equal(out.outcomes[10].status, 'pending');
  assert.equal(out.outcomes[10].returnPct, null);
  assert.equal(out.outcomes[10].maxDrawdownPct, null);

  // Positive lows clamp maxDrawdownPct to 0 (not positive)
  const upBars = [
    { date: '2026-10-01', close: 10, low: 9.9 },
    { date: '2026-10-02', close: 10.5, low: 10.1 },
    { date: '2026-10-05', close: 11, low: 10.2 },
    { date: '2026-10-06', close: 12, low: 10.5 }
  ];
  const upOut = evaluateEventOutcome({ date: '2026-10-01', symbol: 'sh600519' }, upBars, [3]);
  assert.equal(upOut.outcomes[3].returnPct, 20);
  assert.equal(upOut.outcomes[3].maxDrawdownPct, 0);

  // Missing entry date bar
  const missOut = evaluateEventOutcome({ date: '2026-12-31', symbol: 'sh600519' }, bars, [3, 5, 10]);
  assert.equal(missOut.status, 'no_entry_bar');
});

test('aggregateFactorAttribution 验证胜/负/零口径、盈亏比与 null、pending 不进分母与固定组序', () => {
  const samples = [
    // volume_flow: +10, -5, 0, pending
    { tags: ['volume_flow'], outcomes: { 3: { status: 'mature', returnPct: 10, maxDrawdownPct: -4 } } },
    { tags: ['volume_flow'], outcomes: { 3: { status: 'mature', returnPct: -5, maxDrawdownPct: -10 } } },
    { tags: ['volume_flow'], outcomes: { 3: { status: 'mature', returnPct: 0, maxDrawdownPct: -2 } } },
    { tags: ['volume_flow'], outcomes: { 3: { status: 'pending' } } },
    // trend_ma: no win -> payoffRatio null
    { tags: ['trend_ma'], outcomes: { 3: { status: 'mature', returnPct: -6, maxDrawdownPct: -8 } } },
    { tags: ['trend_ma'], outcomes: { 3: { status: 'mature', returnPct: 0, maxDrawdownPct: -1 } } },
    // momentum_rsi: no loss -> payoffRatio null
    { tags: ['momentum_rsi'], outcomes: { 3: { status: 'mature', returnPct: 8, maxDrawdownPct: -1 } } },
    { tags: ['momentum_rsi'], outcomes: { 3: { status: 'mature', returnPct: 0, maxDrawdownPct: 0 } } },
    // pattern_position: all zero -> payoffRatio null
    { tags: ['pattern_position'], outcomes: { 3: { status: 'mature', returnPct: 0, maxDrawdownPct: 0 } } }
  ];

  const agg = aggregateFactorAttribution(samples, { horizons: [3, 5, 10], minSample: 10 });
  assert.equal(agg.status, 'ok');
  assert.deepEqual(
    agg.factors.map(f => f.key),
    ['volume_flow', 'trend_ma', 'momentum_rsi', 'pattern_position', 'other']
  );

  const vf = agg.factors[0].horizons[3];
  assert.equal(vf.sampleCount, 3);
  assert.equal(vf.pendingCount, 1);
  assert.equal(vf.winCount, 1);
  assert.equal(vf.lossCount, 1);
  assert.equal(vf.flatCount, 1);
  assert.equal(vf.winRatePct, 33.33);
  assert.equal(vf.avgReturnPct, 1.67);
  assert.equal(vf.avgWinPct, 10);
  assert.equal(vf.avgLossPct, -5);
  assert.equal(vf.payoffRatio, 2);
  assert.equal(vf.maxDrawdownPct, -10);
  assert.equal(vf.avgMaxDrawdownPct, -5.33);
  assert.equal(vf.status, 'insufficient');

  const tm = agg.factors[1].horizons[3];
  assert.equal(tm.sampleCount, 2);
  assert.equal(tm.winCount, 0);
  assert.equal(tm.winRatePct, 0);
  assert.equal(tm.avgReturnPct, -3);
  assert.equal(tm.avgWinPct, null);
  assert.equal(tm.avgLossPct, -6);
  assert.equal(tm.payoffRatio, null);
  assert.equal(tm.maxDrawdownPct, -8);
  assert.equal(tm.avgMaxDrawdownPct, -4.5);

  const mr = agg.factors[2].horizons[3];
  assert.equal(mr.sampleCount, 2);
  assert.equal(mr.winCount, 1);
  assert.equal(mr.winRatePct, 50);
  assert.equal(mr.avgReturnPct, 4);
  assert.equal(mr.avgWinPct, 8);
  assert.equal(mr.avgLossPct, null);
  assert.equal(mr.payoffRatio, null);
  assert.equal(mr.maxDrawdownPct, -1);
  assert.equal(mr.avgMaxDrawdownPct, -0.5);

  const pp = agg.factors[3].horizons[3];
  assert.equal(pp.sampleCount, 1);
  assert.equal(pp.winCount, 0);
  assert.equal(pp.winRatePct, 0);
  assert.equal(pp.avgReturnPct, 0);
  assert.equal(pp.avgWinPct, null);
  assert.equal(pp.avgLossPct, null);
  assert.equal(pp.payoffRatio, null);
  assert.equal(pp.maxDrawdownPct, 0);
  assert.equal(pp.avgMaxDrawdownPct, 0);

  const other = agg.factors[4].horizons[3];
  assert.equal(other.sampleCount, 0);
  assert.equal(other.winRatePct, null);
  assert.equal(other.payoffRatio, null);
  assert.equal(other.status, 'insufficient');

  // All pending => overall status insufficient
  const allPending = aggregateFactorAttribution([
    { tags: ['volume_flow'], outcomes: { 3: { status: 'pending' } } }
  ], { horizons: [3] });
  assert.equal(allPending.status, 'insufficient');
  assert.equal(allPending.factors[0].horizons[3].sampleCount, 0);
  assert.equal(allPending.factors[0].horizons[3].pendingCount, 1);
});

test('样本不足阈值 MIN_SAMPLE=10：n=9 为 insufficient，n=10 为 ok', () => {
  const samples = [];
  for (let i = 0; i < 9; i++) {
    samples.push({
      tags: ['volume_flow'],
      outcomes: { 3: { status: 'mature', returnPct: 5, maxDrawdownPct: -1 } }
    });
  }
  for (let i = 0; i < 10; i++) {
    samples.push({
      tags: ['trend_ma'],
      outcomes: { 3: { status: 'mature', returnPct: i < 6 ? 4 : -2, maxDrawdownPct: -2 } }
    });
  }

  const agg = aggregateFactorAttribution(samples, { horizons: [3], minSample: 10 });
  const vf = agg.factors[0].horizons[3];
  assert.equal(vf.sampleCount, 9);
  assert.equal(vf.status, 'insufficient');
  assert.equal(vf.winRatePct, 100);

  const tm = agg.factors[1].horizons[3];
  assert.equal(tm.sampleCount, 10);
  assert.equal(tm.status, 'ok');
  assert.equal(tm.winCount, 6);
  assert.equal(tm.winRatePct, 60);
});

test('buildFactorAttribution 同日同股去重取标签并集、多标签分计、排除计数与 mock K线隔离', async () => {
  const events = [
    makeEvent({ date: '2026-10-01', symbol: 'sh600519', screenerId: 's1', source: 'tencent', groups: [{ key: 'volume_flow', subtotal: 18 }] }),
    makeEvent({ date: '2026-10-01', symbol: 'sh600519', screenerId: 's2', source: 'eastmoney', groups: [{ key: 'trend_ma', subtotal: 20 }] }),
    makeEvent({ date: '2026-10-02', symbol: 'sz000001', screenerId: 's1', source: 'sim', groups: [{ key: 'volume_flow', subtotal: 15 }] }),
    makeEvent({ date: '2026-10-02', symbol: 'sz000002', screenerId: 's1', source: 'no_data', groups: [{ key: 'volume_flow', subtotal: 15 }] }),
    makeEvent({ date: '2026-10-02', symbol: 'sz000003', screenerId: 's1', source: 'tencent', groups: null }),
    makeEvent({ date: '2026-10-02', symbol: 'sh600000', screenerId: 's1', source: 'tencent', groups: [{ key: 'momentum_rsi', subtotal: 25 }] }),
    makeEvent({ date: '2026-10-02', symbol: 'sh600001', screenerId: 's1', source: 'tencent', groups: [{ key: 'momentum_rsi', subtotal: 25 }] }),
    makeEvent({ date: '2026-10-02', symbol: 'sh600002', screenerId: 's1', source: 'tencent', groups: [{ key: 'momentum_rsi', subtotal: 25 }] }),
    makeEvent({ date: '2026-10-20', symbol: 'sh600519', screenerId: 's1', source: 'tencent', groups: [{ key: 'pattern_position', subtotal: 12 }] })
  ];

  const calls = [];
  const fakeBars600519 = [
    { date: '2026-10-01', close: 10, low: 9.5 },
    { date: '2026-10-02', close: 10.5, low: 9.8 },
    { date: '2026-10-05', close: 10.8, low: 9.7 },
    { date: '2026-10-06', close: 11, low: 9.9 },
    { date: '2026-10-07', close: 10.2, low: 9.0 },
    { date: '2026-10-08', close: 9.5, low: 9.4 }
  ];

  const result = await buildFactorAttribution({
    events,
    now: new Date('2026-10-25T08:00:00Z'),
    fetchKlineBars: async (symbol, period, count) => {
      calls.push({ symbol, period, count });
      if (symbol === 'sh600000') throw new Error('network error');
      if (symbol === 'sh600001') return { source: 'sim', bars: fakeBars600519 };
      if (symbol === 'sh600002') return { source: 'no_data', bars: fakeBars600519 };
      return { source: 'tencent', bars: fakeBars600519 };
    }
  });

  assert.equal(calls.length, 4);
  assert.ok(calls.every(c => c.period === '101' && c.count === 160));
  assert.deepEqual(calls.map(c => c.symbol).sort(), ['sh600000', 'sh600001', 'sh600002', 'sh600519']);

  assert.equal(result.status, 'ok');
  assert.equal(result.generatedAt, '2026-10-25T08:00:00.000Z');
  assert.deepEqual(result.counts, {
    rawEventCount: 9,
    dedupedSampleCount: 6,
    excludedSimOrNoData: 2,
    noFactorData: 1,
    noEntryBar: 1,
    klineUnavailable: 3
  });

  const vf = result.factors.find(f => f.key === 'volume_flow');
  const tm = result.factors.find(f => f.key === 'trend_ma');
  for (const f of [vf, tm]) {
    assert.equal(f.horizons[3].sampleCount, 1);
    assert.equal(f.horizons[3].winCount, 1);
    assert.equal(f.horizons[3].winRatePct, 100);
    assert.equal(f.horizons[3].avgReturnPct, 10);
    assert.equal(f.horizons[3].maxDrawdownPct, -3);
    assert.equal(f.horizons[3].status, 'insufficient');

    assert.equal(f.horizons[5].sampleCount, 1);
    assert.equal(f.horizons[5].winCount, 0);
    assert.equal(f.horizons[5].winRatePct, 0);
    assert.equal(f.horizons[5].avgReturnPct, -5);
    assert.equal(f.horizons[5].maxDrawdownPct, -10);
    assert.equal(f.horizons[5].payoffRatio, null);

    assert.equal(f.horizons[10].sampleCount, 0);
    assert.equal(f.horizons[10].pendingCount, 1);
    assert.equal(f.horizons[10].winRatePct, null);
  }
});

test('buildFactorAttribution 按批次并发拉取日线且并发不超过 8', async () => {
  const events = Array.from({ length: 18 }, (_, i) =>
    makeEvent({
      date: '2026-10-01',
      symbol: `sh600${String(100 + i)}`,
      source: 'tencent',
      groups: [{ key: 'volume_flow', subtotal: 10 }]
    })
  );

  let inFlight = 0;
  let maxInFlight = 0;
  let totalCalls = 0;

  const res = await buildFactorAttribution({
    events,
    fetchKlineBars: async () => {
      totalCalls += 1;
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      await new Promise(resolve => setTimeout(resolve, 5));
      inFlight -= 1;
      return {
        source: 'tencent',
        bars: [
          { date: '2026-10-01', close: 10, low: 9.8 },
          { date: '2026-10-02', close: 10.1, low: 9.9 },
          { date: '2026-10-05', close: 10.2, low: 10 },
          { date: '2026-10-06', close: 10.5, low: 10.1 }
        ]
      };
    }
  });

  assert.equal(totalCalls, 18);
  assert.ok(maxInFlight <= 8, `并发数不应超过 8，实际 ${maxInFlight}`);
  assert.equal(res.factors[0].horizons[3].sampleCount, 18);
  assert.equal(res.factors[0].horizons[3].status, 'ok');
});
