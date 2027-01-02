'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MTF_TIMEFRAMES,
  MTF_DISCLAIMER,
  computeTimeframeState,
  aggregateDailyToWeekly,
  summarizeMatrix,
  createMatrixCache,
  buildMultiTimeframeMatrix
} = require('../multiTimeframeEngine');

function makeBarsFromCloses(closes) {
  return closes.map((c, i) => ({
    time: `2026-01-${String((i % 28) + 1).padStart(2, '0')}`,
    open: c,
    high: c + 0.5,
    low: Math.max(0.01, c - 0.5),
    close: c,
    volume: 1000 + i
  }));
}

function makeWeekdayDailyBars(count, basePrice = 10, step = 0.2) {
  const bars = [];
  const startMs = Date.UTC(2026, 0, 5); // Monday 2026-01-05
  let dayOffset = 0;
  while (bars.length < count) {
    const dt = new Date(startMs + dayOffset * 86400000);
    dayOffset += 1;
    const dow = dt.getUTCDay();
    if (dow === 0 || dow === 6) continue;
    const yyyy = dt.getUTCFullYear();
    const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(dt.getUTCDate()).padStart(2, '0');
    const close = Number((basePrice + bars.length * step).toFixed(2));
    bars.push({
      time: `${yyyy}-${mm}-${dd}`,
      open: Number((close - 0.1).toFixed(2)),
      high: Number((close + 0.3).toFixed(2)),
      low: Number(Math.max(0.01, close - 0.3).toFixed(2)),
      close,
      volume: 1000 + bars.length * 10
    });
  }
  return bars;
}

test('导出常量与免责声明符合简报口径', () => {
  assert.equal(MTF_TIMEFRAMES.length, 4);
  assert.deepEqual(
    MTF_TIMEFRAMES.map(t => ({ key: t.key, period: t.period, count: t.count, derivedFrom: t.derivedFrom })),
    [
      { key: '15', period: '15', count: 120, derivedFrom: null },
      { key: '60', period: '60', count: 120, derivedFrom: null },
      { key: '101', period: '101', count: 320, derivedFrom: null },
      { key: 'weekly', period: 'weekly', count: 320, derivedFrom: '101' }
    ]
  );
  assert.match(MTF_DISCLAIMER, /描述性/);
  assert.match(MTF_DISCLAIMER, /非预测/);
  assert.match(MTF_DISCLAIMER, /周线由日线/);
  assert.match(MTF_DISCLAIMER, /no_data/);
});

test('上升序列：trend=up + RSI6 高位 + MACD 柱正值', () => {
  const closes = Array.from({ length: 30 }, (_, i) => 10 + i);
  const state = computeTimeframeState(makeBarsFromCloses(closes));
  assert.equal(state.status, 'ok');
  assert.equal(state.trend, 'up');
  assert.equal(state.trendLabel, '向上');
  assert.equal(state.rsi6, 100);
  assert.ok(state.macdHist > 0);
  assert.equal(state.macdHistDir, 'positive');
  assert.ok(state.ma5 > state.ma20);
  assert.ok(state.close >= state.ma20);
  assert.equal(state.barCount, 30);
});

test('下降序列：trend=down + RSI6 低位 + MACD 柱负值', () => {
  const closes = Array.from({ length: 30 }, (_, i) => 100 - i);
  const state = computeTimeframeState(makeBarsFromCloses(closes));
  assert.equal(state.status, 'ok');
  assert.equal(state.trend, 'down');
  assert.equal(state.trendLabel, '向下');
  assert.equal(state.rsi6, 0);
  assert.ok(state.macdHist < 0);
  assert.equal(state.macdHistDir, 'negative');
  assert.ok(state.ma5 < state.ma20);
  assert.ok(state.close <= state.ma20);
});

test('横盘序列与边界：全平盘 RSI6=50 / MACD=0 / ma5===ma20 归 flat，背离归 flat', () => {
  const flatCloses = Array.from({ length: 30 }, () => 10);
  const flat = computeTimeframeState(makeBarsFromCloses(flatCloses));
  assert.equal(flat.status, 'ok');
  assert.equal(flat.trend, 'flat');
  assert.equal(flat.trendLabel, '横盘');
  assert.equal(flat.ma5, flat.ma20);
  assert.equal(flat.rsi6, 50);
  assert.equal(flat.macdHist, 0);
  assert.equal(flat.macdHistDir, 'zero');
  assert.equal(flat.tdUp, 0);
  assert.equal(flat.tdDown, 0);
  assert.equal(flat.tdLabel, '—');

  // ma5 (11.4) > ma20 (10.45) 但 close (9) < ma20 -> flat
  const mixedUp = [...Array(24).fill(10), 12, 12, 12, 12, 12, 9];
  const sMixedUp = computeTimeframeState(makeBarsFromCloses(mixedUp));
  assert.equal(sMixedUp.status, 'ok');
  assert.equal(sMixedUp.trend, 'flat');

  // ma5 (8.6) < ma20 (9.55) 但 close (11) > ma20 -> flat
  const mixedDown = [...Array(24).fill(10), 8, 8, 8, 8, 8, 11];
  const sMixedDown = computeTimeframeState(makeBarsFromCloses(mixedDown));
  assert.equal(sMixedDown.status, 'ok');
  assert.equal(sMixedDown.trend, 'flat');
});

test('有效性：<26 根与非数组返回 no_data，指标字段全 null', () => {
  for (const input of [null, undefined, 'bad', {}, [], makeBarsFromCloses(Array(25).fill(10))]) {
    const state = computeTimeframeState(input);
    assert.equal(state.status, 'no_data');
    assert.equal(state.trend, null);
    assert.equal(state.trendLabel, null);
    assert.equal(state.close, null);
    assert.equal(state.ma5, null);
    assert.equal(state.ma20, null);
    assert.equal(state.rsi6, null);
    assert.equal(state.macdHist, null);
    assert.equal(state.macdHistDir, null);
    assert.equal(state.tdUp, null);
    assert.equal(state.tdDown, null);
    assert.equal(state.tdLabel, null);
    assert.ok(typeof state.reason === 'string' && state.reason.length > 0);
  }
  const short25 = computeTimeframeState(makeBarsFromCloses(Array(25).fill(10)));
  assert.equal(short25.barCount, 25);
  assert.match(short25.reason, /25/);
});

test('畸形 bar 剔除不抛错', () => {
  const valid26 = makeBarsFromCloses(Array.from({ length: 26 }, (_, i) => 10 + i * 0.5));
  const dirty = [
    null,
    undefined,
    'oops',
    { close: NaN },
    { close: Infinity },
    { close: -Infinity },
    { close: 0 },
    { close: -5 },
    { close: '' },
    { close: true },
    ...valid26
  ];
  const state = computeTimeframeState(dirty);
  assert.equal(state.status, 'ok');
  assert.equal(state.barCount, 26);
  assert.equal(state.trend, 'up');

  // 剔除畸形后仅剩 25 根 -> no_data
  const tooShortAfterClean = [{ close: NaN }, { close: 0 }, ...valid26.slice(0, 25)];
  const shortState = computeTimeframeState(tooShortAfterClean);
  assert.equal(shortState.status, 'no_data');
  assert.equal(shortState.barCount, 25);
});

test('TD9 口径：高9 / 低9 / 满9后同向重置为1 / 相等双清零', () => {
  // 31 根连涨：i=4..12(1..9), i=13..21(1..9), i=22..30(1..9) -> 高9
  const up31 = Array.from({ length: 31 }, (_, i) => 10 + i);
  const sUp9 = computeTimeframeState(makeBarsFromCloses(up31));
  assert.equal(sUp9.tdUp, 9);
  assert.equal(sUp9.tdDown, 0);
  assert.equal(sUp9.tdLabel, '高9');

  // 32 根连涨：第 32 根重置为 高1
  const up32 = Array.from({ length: 32 }, (_, i) => 10 + i);
  const sUp1 = computeTimeframeState(makeBarsFromCloses(up32));
  assert.equal(sUp1.tdUp, 1);
  assert.equal(sUp1.tdDown, 0);
  assert.equal(sUp1.tdLabel, '高1');

  // 31 根连跌 -> 低9
  const down31 = Array.from({ length: 31 }, (_, i) => 100 - i);
  const sDown9 = computeTimeframeState(makeBarsFromCloses(down31));
  assert.equal(sDown9.tdUp, 0);
  assert.equal(sDown9.tdDown, 9);
  assert.equal(sDown9.tdLabel, '低9');

  // 32 根连跌 -> 低1
  const down32 = Array.from({ length: 32 }, (_, i) => 100 - i);
  const sDown1 = computeTimeframeState(makeBarsFromCloses(down32));
  assert.equal(sDown1.tdUp, 0);
  assert.equal(sDown1.tdDown, 1);
  assert.equal(sDown1.tdLabel, '低1');

  // 相等双清零：index 31 等于 index 27
  const eqClear = [...up31, up31[27]];
  const sClear = computeTimeframeState(makeBarsFromCloses(eqClear));
  assert.equal(sClear.tdUp, 0);
  assert.equal(sClear.tdDown, 0);
  assert.equal(sClear.tdLabel, '—');
});

test('周线聚合 aggregateDailyToWeekly：ISO 周跨年分组 / OHLCV 合成 / 乱序 / 坏日期剔除', () => {
  // 2026-12-28(Mon), 2026-12-31(Thu), 2027-01-01(Fri) 同属 ISO 2026-W53
  // 2027-01-04(Mon), 2027-01-05(Tue) 同属 ISO 2027-W01
  const daily = [
    { time: '2027-01-05', open: 12.0, high: 12.8, low: 11.5, close: 12.4, volume: 250 },
    { time: '2026-12-28', open: 10.0, high: 11.0, low: 9.5, close: 10.5, volume: 100 },
    { time: 'bad-date', open: 99, high: 99, low: 99, close: 99, volume: 999 },
    { time: '2026-02-30', open: 88, high: 88, low: 88, close: 88, volume: 888 },
    null,
    { time: '2026-12-30', open: 10, high: 10, low: 10, close: -1, volume: 50 },
    { time: '2026-12-31', open: 10.6, high: 12.2, low: 10.2, close: 11.8, volume: 200 },
    { date: '2027-01-01', open: 11.8, high: 11.9, low: 10.0, close: 11.0, volume: 150 },
    { time: '2027-01-04', open: 11.2, high: 12.5, low: 11.0, close: 12.0, volume: 300 }
  ];

  const weekly = aggregateDailyToWeekly(daily);
  assert.equal(weekly.length, 2);
  assert.deepEqual(weekly[0], {
    time: '2027-01-01',
    open: 10.0,
    close: 11.0,
    high: 12.2,
    low: 9.5,
    volume: 450
  });
  assert.deepEqual(weekly[1], {
    time: '2027-01-05',
    open: 11.2,
    close: 12.4,
    high: 12.8,
    low: 11.0,
    volume: 550
  });

  assert.deepEqual(aggregateDailyToWeekly(null), []);
  assert.deepEqual(aggregateDailyToWeekly([]), []);
});

test('汇总 summarizeMatrix：全有效 / 部分缺失 / 全缺失', () => {
  const allOk = summarizeMatrix([
    { key: '15', label: '15分钟', status: 'ok', trend: 'up' },
    { key: '60', label: '60分钟', status: 'ok', trend: 'up' },
    { key: '101', label: '日线', status: 'ok', trend: 'up' },
    { key: 'weekly', label: '周线', status: 'ok', trend: 'down' }
  ]);
  assert.equal(allOk.status, 'ok');
  assert.equal(allOk.up, 3);
  assert.equal(allOk.down, 1);
  assert.equal(allOk.flat, 0);
  assert.equal(allOk.valid, 4);
  assert.equal(allOk.total, 4);
  assert.match(allOk.summaryText, /3 向上 \/ 1 向下 \/ 0 横盘（有效 4\/4）/);

  const partial = summarizeMatrix([
    { key: '15', label: '15分钟', status: 'ok', trend: 'up' },
    { key: '60', label: '60分钟', status: 'ok', trend: 'flat' },
    { key: '101', label: '日线', status: 'ok', trend: 'down' },
    { key: 'weekly', label: '周线', status: 'no_data', trend: null }
  ]);
  assert.equal(partial.status, 'ok');
  assert.equal(partial.valid, 3);
  assert.deepEqual(partial.missing, ['周线']);
  assert.match(partial.summaryText, /有效 3\/4，缺失：周线/);

  const none = summarizeMatrix([
    { key: '15', label: '15分钟', status: 'no_data', trend: null },
    { key: '60', label: '60分钟', status: 'no_data', trend: null },
    { key: '101', label: '日线', status: 'no_data', trend: null },
    { key: 'weekly', label: '周线', status: 'no_data', trend: null }
  ]);
  assert.equal(none.status, 'no_data');
  assert.equal(none.valid, 0);
  assert.equal(none.missing.length, 4);
});

test('buildMultiTimeframeMatrix：只调3次 fetchBars（周线本地聚合）+ local_cache 披露 + 缓存命中零调用', async () => {
  const calls = [];
  const upBars = makeBarsFromCloses(Array.from({ length: 40 }, (_, i) => 10 + i * 0.5));
  const downBars = makeBarsFromCloses(Array.from({ length: 40 }, (_, i) => 50 - i * 0.5));
  const dailyBars = makeWeekdayDailyBars(180, 10, 0.15); // ~36 周

  const fetchBars = async (symbol, period, count) => {
    calls.push({ symbol, period, count });
    if (period === '15') return { bars: upBars, source: 'tencent' };
    if (period === '60') return { bars: downBars, source: 'local_cache' };
    if (period === '101') return { bars: dailyBars, source: 'eastmoney' };
    throw new Error(`unexpected period ${period}`);
  };

  let fakeNow = 1000000;
  const cache = createMatrixCache({ ttlMs: 120000, maxEntries: 2, now: () => fakeNow });

  const r1 = await buildMultiTimeframeMatrix({
    symbol: 'sh600519',
    fetchBars,
    cache,
    now: () => fakeNow
  });
  assert.equal(calls.length, 3);
  assert.deepEqual(
    calls.map(c => [c.period, c.count]).sort(),
    [['101', 320], ['15', 120], ['60', 120]]
  );
  assert.equal(r1.status, 'ok');
  assert.equal(r1.cached, false);
  assert.equal(r1.rows.length, 4);
  assert.equal(r1.rows[0].trend, 'up');
  assert.equal(r1.rows[0].source, 'tencent');
  assert.equal(r1.rows[1].trend, 'down');
  assert.equal(r1.rows[1].source, 'local_cache');
  assert.equal(r1.rows[2].trend, 'up');
  assert.equal(r1.rows[2].source, 'eastmoney');
  assert.equal(r1.rows[3].key, 'weekly');
  assert.equal(r1.rows[3].status, 'ok');
  assert.equal(r1.rows[3].trend, 'up');
  assert.equal(r1.rows[3].source, 'eastmoney');
  assert.equal(r1.summary.up, 3);
  assert.equal(r1.summary.down, 1);
  assert.equal(r1.summary.valid, 4);

  // TTL 内第二次命中缓存 -> 零调用 + cached:true
  fakeNow += 60000;
  const r2 = await buildMultiTimeframeMatrix({
    symbol: 'sh600519',
    fetchBars,
    cache,
    now: () => fakeNow
  });
  assert.equal(calls.length, 3);
  assert.equal(r2.cached, true);
  assert.equal(r2.summary.up, 3);

  // TTL 过期后重新拉取
  fakeNow += 70000;
  const r3 = await buildMultiTimeframeMatrix({
    symbol: 'sh600519',
    fetchBars,
    cache,
    now: () => fakeNow
  });
  assert.equal(calls.length, 6);
  assert.equal(r3.cached, false);

  // LRU 容量=2：插入 sz000001 和 sz000002 后 sh600519 被淘汰
  await buildMultiTimeframeMatrix({ symbol: 'sz000001', fetchBars, cache, now: () => fakeNow });
  await buildMultiTimeframeMatrix({ symbol: 'sz000002', fetchBars, cache, now: () => fakeNow });
  assert.equal(cache.size, 2);
  assert.equal(cache.get('sh600519'), null);
  assert.ok(cache.get('sz000001') !== null);
  assert.ok(cache.get('sz000002') !== null);
});

test('buildMultiTimeframeMatrix：sim 源转 no_data / 单周期抛错隔离 / in-flight 去重 / deps 缺失', async () => {
  // 1) deps 缺失不联网直接 no_data
  const noDeps = await buildMultiTimeframeMatrix({ symbol: 'sh600519' });
  assert.equal(noDeps.status, 'no_data');
  assert.equal(noDeps.cached, false);
  assert.equal(noDeps.summary.valid, 0);
  assert.ok(noDeps.rows.every(r => r.status === 'no_data' && r.source === 'no_data'));

  // 2) sim 源转 no_data（日线 sim 连带周线也转 no_data，绝不展示模拟指标）+ 15分抛错隔离
  const barsOk = makeBarsFromCloses(Array.from({ length: 40 }, (_, i) => 10 + i * 0.2));
  const mixedRes = await buildMultiTimeframeMatrix({
    symbol: 'sz300750',
    fetchBars: async (_sym, period) => {
      if (period === '15') throw new Error('upstream timeout');
      if (period === '60') return { bars: barsOk, source: 'tencent' };
      if (period === '101') return { bars: makeWeekdayDailyBars(180), source: 'sim' };
      return { bars: [], source: 'no_data' };
    }
  });
  assert.equal(mixedRes.status, 'ok');
  assert.equal(mixedRes.rows[0].status, 'no_data');
  assert.match(mixedRes.rows[0].reason, /upstream timeout/);
  assert.equal(mixedRes.rows[1].status, 'ok');
  assert.equal(mixedRes.rows[1].trend, 'up');
  assert.equal(mixedRes.rows[2].status, 'no_data');
  assert.equal(mixedRes.rows[2].source, 'sim');
  assert.equal(mixedRes.rows[2].rsi6, null);
  assert.equal(mixedRes.rows[3].status, 'no_data');
  assert.equal(mixedRes.rows[3].source, 'sim');
  assert.equal(mixedRes.rows[3].rsi6, null);
  assert.equal(mixedRes.summary.valid, 1);

  // 3) in-flight 并发去重：3 个并发调用只触发 1 轮（3次）fetchBars
  let fetchCount = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const cache = createMatrixCache({ ttlMs: 120000, maxEntries: 50 });
  const slowFetch = async (_sym, period) => {
    fetchCount += 1;
    await gate;
    if (period === '101') return { bars: makeWeekdayDailyBars(180), source: 'tencent' };
    return { bars: barsOk, source: 'tencent' };
  };

  const p1 = buildMultiTimeframeMatrix({ symbol: 'sh601318', fetchBars: slowFetch, cache });
  const p2 = buildMultiTimeframeMatrix({ symbol: 'sh601318', fetchBars: slowFetch, cache });
  const p3 = buildMultiTimeframeMatrix({ symbol: 'sh601318', fetchBars: slowFetch, cache });
  release();
  const [a, b, c] = await Promise.all([p1, p2, p3]);
  assert.equal(fetchCount, 3);
  assert.equal(a.status, 'ok');
  assert.equal(b.status, 'ok');
  assert.equal(c.status, 'ok');
});
