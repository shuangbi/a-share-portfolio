'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  LEAD_LAG_ASSETS,
  EXCLUDED_ASSETS,
  DIRECTION_THRESHOLDS,
  MIN_SAMPLE,
  SMALL_BUCKET,
  FETCH_BATCH_SIZE,
  DISCLAIMER,
  alignOvernightToNextTradingDay,
  buildTargetSeries,
  summarizeLeadLag,
  selectSectorConstituents,
  buildSectorTargetSeries,
  computeExposureSummary,
  summarizeIncidentReview,
  buildLeadLagExposure
} = require('../leadLagExposure');

function makeCalendar(tradingDayList) {
  const set = new Set(tradingDayList);
  return dateStr => set.has(dateStr);
}

function makeBars(specs, source = 'tencent') {
  return {
    source,
    bars: specs.map(([date, open, close]) => ({ time: date, open, close }))
  };
}

test('导出常量符合简报口径：14资产、排CN00Y与BTC、阈值与MIN_SAMPLE', () => {
  assert.equal(LEAD_LAG_ASSETS.length, 14);
  const ids = LEAD_LAG_ASSETS.map(a => a.id);
  assert.ok(!ids.includes('CN00Y'));
  assert.ok(!ids.includes('BTC'));
  assert.deepEqual(
    ids,
    ['NDX', 'SPX', 'NQ', 'US10Y', 'VIX', 'CL00Y', 'B00Y', 'GC00Y', 'HG', 'DXY', 'USDCNH', 'HSI', 'HSTECH', 'KS11']
  );
  assert.deepEqual(LEAD_LAG_ASSETS.filter(a => a.group === 'overnight').length, 11);
  assert.deepEqual(LEAD_LAG_ASSETS.filter(a => a.group === 'apac').length, 3);
  assert.deepEqual(EXCLUDED_ASSETS.map(a => a.id), ['CN00Y', 'BTC']);
  assert.ok(EXCLUDED_ASSETS.every(a => a.reason && a.reason.length > 0));
  assert.equal(DIRECTION_THRESHOLDS.US10Y.unit, 'bp');
  assert.equal(DIRECTION_THRESHOLDS.US10Y.threshold, 5);
  assert.equal(DIRECTION_THRESHOLDS.VIX.unit, '%');
  assert.equal(DIRECTION_THRESHOLDS.VIX.threshold, 3);
  assert.equal(DIRECTION_THRESHOLDS.DEFAULT.unit, '%');
  assert.equal(DIRECTION_THRESHOLDS.DEFAULT.threshold, 0.5);
  assert.equal(MIN_SAMPLE, 20);
  assert.equal(SMALL_BUCKET, 5);
  assert.equal(FETCH_BATCH_SIZE, 6);
  assert.match(DISCLAIMER, /描述性统计/);
  assert.match(DISCLAIMER, /不构成因果/);
  assert.match(DISCLAIMER, /未含交易成本/);
});

test('对齐：周末映射、长假 supersededByHoliday（顺序无关）及排除计数', () => {
  // Using real 2027 tradingCalendar rules via default isTradingDay
  const records = [
    // 周五 -> 下周一 2027-01-11
    { assetId: 'NDX', date: '2027-01-08', changePct: 1.2, source: 'yahoo', kind: 'close', stale: false },
    // 春节长假期间三条都映射 2027-02-15，只保留最晚的 2027-02-12（故意乱序）
    { assetId: 'NDX', date: '2027-02-09', changePct: -0.8, source: 'yahoo', kind: 'close', stale: false },
    { assetId: 'NDX', date: '2027-02-12', changePct: 0.7, source: 'yahoo', kind: 'close', stale: false },
    { assetId: 'NDX', date: '2027-02-05', changePct: 2.0, source: 'yahoo', kind: 'close', stale: false },
    // 排除项
    { assetId: 'NDX', date: '2027-01-12', changePct: 1.0, source: 'yahoo', kind: 'intraday', stale: false },
    { assetId: 'NDX', date: '2027-01-13', changePct: 1.0, source: 'yahoo', kind: 'close', stale: true },
    { assetId: 'NDX', date: '2027-01-14', changePct: 1.0, source: 'sim', kind: 'close', stale: false },
    { assetId: 'NDX', date: '2027-01-15', changePct: 1.0, source: 'no_data', kind: 'close', stale: false },
    { assetId: 'NDX', date: 'bad-date', changePct: 1.0, source: 'yahoo', kind: 'close', stale: false },
    { assetId: 'NDX', date: '2027-01-18', changePct: null, close: 100, prevClose: null, source: 'yahoo', kind: 'close', stale: false },
    // changePct 缺失但 close/prevClose 有效 -> 自动计算
    { assetId: 'NDX', date: '2027-01-19', changePct: null, close: 101, prevClose: 100, source: 'yahoo', kind: 'close', stale: false }
  ];

  const { pairs, excluded } = alignOvernightToNextTradingDay(records);
  assert.equal(pairs.length, 3);
  assert.deepEqual(pairs[0], { assetDate: '2027-01-08', targetDate: '2027-01-11', move: 1.2, moveUnit: '%', bucket: 'up' });
  assert.deepEqual(pairs[1], { assetDate: '2027-01-19', targetDate: '2027-01-20', move: 1, moveUnit: '%', bucket: 'up' });
  assert.deepEqual(pairs[2], { assetDate: '2027-02-12', targetDate: '2027-02-15', move: 0.7, moveUnit: '%', bucket: 'up' });
  assert.equal(excluded.supersededByHoliday, 2);
  assert.equal(excluded.intraday, 1);
  assert.equal(excluded.stale, 1);
  assert.equal(excluded.sim, 1);
  assert.equal(excluded.noData, 1);
  assert.equal(excluded.invalidDate, 1);
  assert.equal(excluded.missingMove, 1);
  assert.equal(excluded.noNextTradingDay, 0);

  // 找不到 15 天内下一个交易日 -> noNextTradingDay 计数
  const noNext = alignOvernightToNextTradingDay(
    [{ assetId: 'NDX', date: '2027-01-04', changePct: 1.0, source: 'yahoo', kind: 'close' }],
    { isTradingDay: makeCalendar([]) }
  );
  assert.equal(noNext.pairs.length, 0);
  assert.equal(noNext.excluded.noNextTradingDay, 1);
});

test('US10Y bp 阈值（禁止用 changePct 反推）、VIX ±3%、默认 ±0.5% 边界分桶', () => {
  const isTd = makeCalendar(['2027-01-05', '2027-01-06', '2027-01-07', '2027-01-08']);

  // US10Y: 恰 5bp (4.25-4.20) -> flat; 5.1bp -> up; -5.1bp -> down; 缺 prevClose -> 排除
  const us10y = alignOvernightToNextTradingDay([
    { assetId: 'US10Y', date: '2027-01-04', close: 4.25, prevClose: 4.20, changePct: 1.19, source: 'yahoo', kind: 'close' },
    { assetId: 'US10Y', date: '2027-01-05', close: 4.251, prevClose: 4.20, source: 'yahoo', kind: 'close' },
    { assetId: 'US10Y', date: '2027-01-06', close: 4.149, prevClose: 4.20, source: 'yahoo', kind: 'close' },
    { assetId: 'US10Y', date: '2027-01-07', close: 4.30, prevClose: null, changePct: 2.5, source: 'yahoo', kind: 'close' }
  ], { isTradingDay: isTd });
  assert.equal(us10y.pairs.length, 3);
  assert.equal(us10y.excluded.missingMove, 1);
  assert.deepEqual(us10y.pairs.map(p => [p.move, p.moveUnit, p.bucket]), [
    [5, 'bp', 'flat'],
    [5.1, 'bp', 'up'],
    [-5.1, 'bp', 'down']
  ]);

  // VIX: ±3%
  const vix = alignOvernightToNextTradingDay([
    { assetId: 'VIX', date: '2027-01-04', changePct: 3.0, source: 'yahoo', kind: 'close' },
    { assetId: 'VIX', date: '2027-01-05', changePct: 3.01, source: 'yahoo', kind: 'close' },
    { assetId: 'VIX', date: '2027-01-06', changePct: -3.01, source: 'yahoo', kind: 'close' }
  ], { isTradingDay: isTd });
  assert.deepEqual(vix.pairs.map(p => p.bucket), ['flat', 'up', 'down']);

  // 默认 ±0.5%
  const spx = alignOvernightToNextTradingDay([
    { assetId: 'SPX', date: '2027-01-04', changePct: 0.5, source: 'yahoo', kind: 'close' },
    { assetId: 'SPX', date: '2027-01-05', changePct: 0.51, source: 'yahoo', kind: 'close' },
    { assetId: 'SPX', date: '2027-01-06', changePct: -0.51, source: 'yahoo', kind: 'close' }
  ], { isTradingDay: isTd });
  assert.deepEqual(spx.pairs.map(p => p.bucket), ['flat', 'up', 'down']);
});

test('buildTargetSeries：手算 openGapPct/closePct，sim/no_data/不足10根返回 null', () => {
  const tenBars = makeBars([
    ['2027-01-04', 100, 100],
    ['2027-01-05', 101, 102],
    ['2027-01-06', 100.98, 99.96],
    ['2027-01-07', 100, 100],
    ['2027-01-08', 100, 100],
    ['2027-01-11', 100, 100],
    ['2027-01-12', 100, 100],
    ['2027-01-13', 100, 100],
    ['2027-01-14', 100, 100],
    ['2027-01-15', 100, 100]
  ]);
  const s = buildTargetSeries(tenBars);
  assert.ok(s instanceof Map);
  assert.equal(s.has('2027-01-04'), false); // 首根无前收
  assert.equal(s.size, 9);
  assert.deepEqual(s.get('2027-01-05'), { openGapPct: 1, closePct: 2 });
  assert.deepEqual(s.get('2027-01-06'), { openGapPct: -1, closePct: -2 });

  assert.equal(buildTargetSeries(tenBars.bars, { source: 'sim' }), null);
  assert.equal(buildTargetSeries({ source: 'sim', bars: tenBars.bars }), null);
  assert.equal(buildTargetSeries({ source: 'no_data', bars: tenBars.bars }), null);
  assert.equal(buildTargetSeries({ source: 'tencent', bars: tenBars.bars.slice(0, 9) }), null);
});

test('summarizeLeadLag：条件均值、同向率（closePct=0算不同向）、大波动vs平稳、pending与样本不足', () => {
  const targetSeries = new Map([
    ['t1', { openGapPct: 1.0, closePct: 2.0 }],
    ['t2', { openGapPct: -0.5, closePct: 0.0 }],
    ['t3', { openGapPct: 0.4, closePct: -0.5 }],
    ['t4', { openGapPct: -1.0, closePct: -1.5 }],
    ['t5', { openGapPct: 0.2, closePct: 0.5 }],
    ['t6', { openGapPct: 0.2, closePct: 0.1 }],
    ['t7', { openGapPct: -0.4, closePct: -0.2 }]
  ]);
  const pairs = [
    { assetDate: 'a1', targetDate: 't1', move: 1.0, moveUnit: '%', bucket: 'up' },
    { assetDate: 'a2', targetDate: 't2', move: 1.0, moveUnit: '%', bucket: 'up' },
    { assetDate: 'a3', targetDate: 't3', move: 1.0, moveUnit: '%', bucket: 'up' },
    { assetDate: 'a4', targetDate: 't4', move: -1.0, moveUnit: '%', bucket: 'down' },
    { assetDate: 'a5', targetDate: 't5', move: -1.0, moveUnit: '%', bucket: 'down' },
    { assetDate: 'a6', targetDate: 't6', move: 0.1, moveUnit: '%', bucket: 'flat' },
    { assetDate: 'a7', targetDate: 't7', move: -0.1, moveUnit: '%', bucket: 'flat' },
    { assetDate: 'a8', targetDate: 't99', move: 2.0, moveUnit: '%', bucket: 'up' } // pending
  ];

  const sum = summarizeLeadLag(pairs, targetSeries);
  assert.equal(sum.status, 'insufficient');
  assert.equal(sum.insufficientSample, true);
  assert.equal(sum.n, 7);
  assert.equal(sum.pendingTarget, 1);

  assert.equal(sum.buckets.up.count, 3);
  assert.equal(sum.buckets.up.hitCount, 1);
  assert.equal(sum.buckets.up.hitRatePct, 33.33);
  assert.equal(sum.buckets.up.meanOpenGapPct, 0.3);
  assert.equal(sum.buckets.up.meanClosePct, 0.5);
  assert.equal(sum.buckets.up.smallBucket, true);

  assert.equal(sum.buckets.down.count, 2);
  assert.equal(sum.buckets.down.hitCount, 1);
  assert.equal(sum.buckets.down.hitRatePct, 50);
  assert.equal(sum.buckets.down.meanOpenGapPct, -0.4);
  assert.equal(sum.buckets.down.meanClosePct, -0.5);
  assert.equal(sum.buckets.down.smallBucket, true);

  assert.equal(sum.buckets.flat.count, 2);
  assert.equal(sum.buckets.flat.hitRatePct, null);
  assert.equal(sum.buckets.flat.meanOpenGapPct, -0.1);
  assert.equal(sum.buckets.flat.meanClosePct, -0.05);
  assert.equal(sum.buckets.flat.smallBucket, true);

  assert.equal(sum.bigMove.count, 5);
  assert.equal(sum.bigMove.meanAbsOpenGapPct, 0.62);
  assert.equal(sum.bigMove.smallBucket, false);
  assert.equal(sum.calm.count, 2);
  assert.equal(sum.calm.meanAbsOpenGapPct, 0.3);
  assert.equal(sum.calm.smallBucket, true);

  // n=19 -> insufficient, n=20 -> ok
  const bigSeries = new Map();
  const bigPairs = [];
  for (let i = 1; i <= 20; i += 1) {
    const d = `2027-03-${String(i).padStart(2, '0')}`;
    bigSeries.set(d, { openGapPct: 0.5, closePct: 1.0 });
    bigPairs.push({ assetDate: `p${i}`, targetDate: d, move: 1.0, moveUnit: '%', bucket: 'up' });
  }
  assert.equal(summarizeLeadLag(bigPairs.slice(0, 19), bigSeries).status, 'insufficient');
  assert.equal(summarizeLeadLag(bigPairs, bigSeries).status, 'ok');
  assert.equal(summarizeLeadLag(bigPairs, null).status, 'no_data');
});

test('selectSectorConstituents 与 buildSectorTargetSeries：截取上限8、等权与当日<3只排除', () => {
  const swSectors = [
    { parentGroup: '电子', stocks: ['sh600009', 'sh600002', 'sh600005', 'sh600001', 'sh600001'] },
    { parentGroup: '电子', stocks: ['sh600003', 'sh600004', 'sh600006', 'sh600007', 'sh600008', 'sh600010'] }
  ];
  const sel = selectSectorConstituents('电子', swSectors, 8);
  assert.equal(sel.totalUniqueCount, 10);
  assert.equal(sel.truncated, true);
  assert.deepEqual(sel.symbols, [
    'sh600001', 'sh600002', 'sh600003', 'sh600004',
    'sh600005', 'sh600006', 'sh600007', 'sh600008'
  ]);

  const barsBySymbol = new Map([
    ['sh600001', makeBars([['2027-01-04', 10, 10], ['2027-01-05', 10.1, 10.2], ['2027-01-06', 10.2, 10.4]])],
    ['sh600002', makeBars([['2027-01-04', 20, 20], ['2027-01-05', 20.4, 20.8], ['2027-01-06', 20.8, 21.0]])],
    ['sh600003', makeBars([['2027-01-04', 50, 50], ['2027-01-05', 49.5, 49.0]])], // 2027-01-06 缺
    ['sh600004', makeBars([['2027-01-04', 100, 100], ['2027-01-05', 100, 100]])], // 2027-01-06 缺
    ['sh600005', makeBars([['2027-01-04', 10, 10], ['2027-01-05', 11, 12]], 'sim')] // sim 排除
  ]);

  const res = buildSectorTargetSeries(
    '电子',
    ['sh600001', 'sh600002', 'sh600003', 'sh600004', 'sh600005', 'sh600006'],
    barsBySymbol,
    { failedSymbols: new Set(['sh600006']) }
  );
  assert.equal(res.status, 'ok');
  assert.equal(res.validConstituentCount, 4);
  assert.equal(res.excludedConstituents.sim, 1);
  assert.equal(res.excludedConstituents.failed, 1);
  assert.equal(res.validDayCount, 1);
  assert.equal(res.excludedDayCount, 1); // 2027-01-06 仅 2 只有效 < 3
  assert.deepEqual(res.series.get('2027-01-05'), { openGapPct: 0.5, closePct: 1, count: 4 });
});

test('computeExposureSummary：HHI/Top1/Top3、未分类不入 top3Sectors、空仓 no_data', () => {
  const empty = computeExposureSummary({ status: 'no_data', items: [] });
  assert.equal(empty.status, 'no_data');
  assert.equal(empty.hhi, null);
  assert.equal(empty.top1WeightPct, null);
  assert.equal(empty.top3WeightPct, null);
  assert.deepEqual(empty.top3Sectors, []);

  const summary = computeExposureSummary({
    status: 'partial',
    mappedCount: 2,
    unmappedCount: 1,
    unmappedPct: 30,
    unmappedValue: 30000,
    unmappedSymbols: ['sh600999'],
    unmappedNames: ['测试股'],
    costFallbackCount: 1,
    items: [
      { code: '银行', name: '银行', weightPct: 20, count: 1, costFallbackCount: 0, isUnclassified: false },
      { code: 'UNCLASSIFIED', name: '未分类', weightPct: 30, count: 1, costFallbackCount: 1, isUnclassified: true },
      { code: '电子', name: '电子', weightPct: 50, count: 1, costFallbackCount: 0, isUnclassified: false }
    ]
  });
  assert.equal(summary.hhi, 3800);
  assert.equal(summary.top1WeightPct, 50);
  assert.equal(summary.top3WeightPct, 100);
  assert.deepEqual(summary.top3Sectors.map(s => s.name), ['电子', '银行']);
  assert.equal(summary.unmappedPct, 30);
  assert.equal(summary.costFallbackCount, 1);
  assert.match(summary.cashExcludedNote, /现金不计入分母/);
});

test('summarizeIncidentReview：北京时区换日、hit/miss/pending/unknown、分组汇总与最近20条上限', () => {
  const isTd = makeCalendar(['2027-01-04', '2027-01-05', '2027-01-06', '2027-01-07', '2027-01-08']);
  const targetSeries = new Map([
    ['2027-01-05', { openGapPct: 0.4, closePct: 1.8 }],
    ['2027-01-06', { openGapPct: -0.2, closePct: -0.6 }],
    ['2027-01-07', { openGapPct: 0.1, closePct: 0.0 }]
  ]);

  const incidents = [
    { id: '1', assetId: 'NDX', name: '纳指', direction: 'up', ruleType: 'daily_move', linkageCombo: ['NDX', 'NQ'], triggeredAt: '2027-01-04T08:00:00Z' },
    // UTC 16:30 = BJ 次日 00:30 (2027-01-05) -> 目标日 2027-01-06
    { id: '2', assetId: 'SPX', name: '标普', direction: 'down', ruleType: 'spike_15m', triggeredAt: '2027-01-04T16:30:00Z' },
    { id: '3', assetId: 'HSI', name: '恒指', direction: 'up', ruleType: 'daily_move', triggeredAt: '2027-01-05T02:00:00Z' },
    { id: '4', assetId: 'HSTECH', name: '恒科', direction: 'up', ruleType: 'daily_move', linkageCombo: ['HSI', 'HSTECH'], triggeredAt: '2027-01-06T02:00:00Z' },
    { id: '5', assetId: 'NQ', name: '纳指期货', direction: 'up', ruleType: 'daily_move', triggeredAt: '2027-01-07T02:00:00Z' }, // pending
    { id: '6', assetId: 'NEWS', name: '快讯', ruleType: 'breaking_news', triggeredAt: '2027-01-04T02:00:00Z' } // unknown
  ];

  const review = summarizeIncidentReview(incidents, targetSeries, { isTradingDay: isTd });
  assert.equal(review.status, 'insufficient');
  assert.equal(review.summary.total, 6);
  assert.equal(review.summary.resolvedCount, 4);
  assert.equal(review.summary.hitCount, 2);
  assert.equal(review.summary.missCount, 2);
  assert.equal(review.summary.pendingCount, 1);
  assert.equal(review.summary.unknownCount, 1);
  assert.equal(review.summary.hitRatePct, 50);
  assert.equal(review.summary.avgClosePct, 0.15);

  const byId = new Map(review.recent.map(r => [r.id, r]));
  assert.equal(byId.get('1').outcome, 'hit');
  assert.equal(byId.get('2').triggerDate, '2027-01-05');
  assert.equal(byId.get('2').targetDate, '2027-01-06');
  assert.equal(byId.get('2').outcome, 'hit');
  assert.equal(byId.get('3').outcome, 'miss');
  assert.equal(byId.get('4').outcome, 'miss'); // closePct=0 算 miss
  assert.equal(byId.get('5').outcome, 'pending');
  assert.equal(byId.get('6').outcome, 'unknown');

  const confirmed = review.groups.byLinkage.find(g => g.key === 'confirmed');
  const single = review.groups.byLinkage.find(g => g.key === 'single');
  assert.equal(confirmed.n, 2);
  assert.equal(confirmed.hitRatePct, 50);
  assert.equal(confirmed.smallBucket, true);
  assert.equal(single.n, 2);
  assert.equal(single.hitRatePct, 50);

  const dailyGrp = review.groups.byRuleType.find(g => g.key === 'daily_move');
  const spikeGrp = review.groups.byRuleType.find(g => g.key === 'spike_15m');
  assert.equal(dailyGrp.n, 3);
  assert.equal(dailyGrp.hitRatePct, 33.33);
  assert.equal(spikeGrp.n, 1);
  assert.equal(spikeGrp.hitRatePct, 100);

  // 最近 20 条上限
  const many = Array.from({ length: 25 }, (_, i) => ({
    id: `m${i}`,
    assetId: 'NDX',
    direction: 'up',
    ruleType: 'daily_move',
    triggeredAt: `2027-01-04T${String(i % 24).padStart(2, '0')}:00:00Z`
  }));
  assert.equal(summarizeIncidentReview(many, targetSeries, { isTradingDay: isTd }).recent.length, 20);
});

test('buildLeadLagExposure 全链路注入：并发<=6、sim指数整体no_data、固定资产序不排名', async () => {
  const dates = Array.from({ length: 12 }, (_, i) => `2027-01-${String(i + 4).padStart(2, '0')}`);
  const isTd = makeCalendar(dates);
  const indexBars = dates.map((d, i) => [d, 3000 + i, 3002 + i]);
  const stockBars = dates.map((d, i) => [d, 10 + i * 0.1, 10.1 + i * 0.1]);

  let active = 0;
  let maxActive = 0;
  const fakeFetch = async (sym) => {
    active += 1;
    if (active > maxActive) maxActive = active;
    await new Promise(r => setTimeout(r, 5));
    active -= 1;
    if (sym === 'sh000001') return makeBars(indexBars, 'tencent');
    if (sym === 'sh600009') throw new Error('network error');
    return makeBars(stockBars, 'tencent');
  };

  const sectors = [{
    code: 'SW_ELEC',
    name: '半导体',
    parentGroup: '电子',
    stocks: ['sh600001', 'sh600002', 'sh600003', 'sh600004', 'sh600005', 'sh600006', 'sh600007', 'sh600008', 'sh600009']
  }];

  const result = await buildLeadLagExposure({
    now: new Date('2027-01-20T08:00:00Z'),
    isTradingDay: isTd,
    queryHistory: async () => ({
      ok: true,
      body: {
        updatedAt: '2027-01-15T00:00:00Z',
        assets: {
          NDX: { records: [{ assetId: 'NDX', date: '2027-01-04', changePct: 1.5, source: 'yahoo', kind: 'close', stale: false }] },
          CN00Y: { records: [{ assetId: 'CN00Y', date: '2027-01-04', changePct: 1.5, source: 'sina', kind: 'close', stale: false }] }
        }
      }
    }),
    portfolio: {
      cash: 50000,
      holdings: [
        { symbol: 'sh600001', name: '甲', shares: 100, avgCost: 10 },
        { symbol: 'sh600999', name: '未分类股', shares: 100, avgCost: 10 }
      ]
    },
    quotes: new Map([
      ['sh600001', { symbol: 'sh600001', name: '甲', price: 20, source: 'tencent' }]
    ]),
    sectors,
    incidents: [
      { id: 'i1', assetId: 'NDX', direction: 'up', ruleType: 'daily_move', triggeredAt: '2027-01-04T08:00:00Z' }
    ],
    fetchKlineBars: fakeFetch
  });

  assert.ok(maxActive <= 6, `concurrency exceeded 6: ${maxActive}`);
  assert.equal(result.exposure.status, 'partial');
  assert.equal(result.exposure.costFallbackCount, 1); // sh600999 无行情按成本
  assert.equal(result.exposure.unmappedCount, 1);
  assert.deepEqual(result.exposure.top3Sectors.map(s => s.name), ['电子']);
  assert.equal(result.leadLag.index.status, 'ok');
  assert.equal(result.leadLag.index.rows.length, 14);
  assert.equal(result.leadLag.index.rows[0].assetId, 'NDX');
  assert.equal(result.leadLag.index.rows[0].n, 1);
  assert.equal(result.leadLag.index.rows[0].status, 'insufficient');
  assert.equal(result.leadLag.sectors.status, 'ok');
  assert.equal(result.leadLag.sectors.items[0].totalConstituentCount, 8);
  assert.equal(result.leadLag.sectors.items[0].validConstituentCount, 8);
  assert.equal(result.incidentReview.summary.hitCount, 1);

  // sim 指数源 -> 指数目标整体 no_data
  const simIdx = await buildLeadLagExposure({
    isTradingDay: isTd,
    queryHistory: async () => ({ ok: true, body: { assets: {} } }),
    portfolio: { cash: 1000, holdings: [] },
    quotes: new Map(),
    sectors,
    incidents: [],
    fetchKlineBars: async () => makeBars(indexBars, 'sim')
  });
  assert.equal(simIdx.leadLag.index.status, 'no_data');
  assert.match(simIdx.leadLag.index.reason, /sim/);
  assert.equal(simIdx.exposure.status, 'no_data');
  assert.equal(simIdx.leadLag.sectors.status, 'no_data');
  assert.equal(simIdx.incidentReview.status, 'no_data');
});
