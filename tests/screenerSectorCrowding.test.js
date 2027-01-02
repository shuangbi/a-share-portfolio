const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveStockSector } = require('../sectorEngine');
const { buildSectorCrowding, runScreener } = require('../screenerEngine');

test('resolveStockSector 支持规范化代码并返回申万行业归属', () => {
  const maotai = resolveStockSector('600519');
  assert.ok(maotai, '贵州茅台应命中申万行业');
  assert.ok(maotai.sectorName.startsWith('白酒'), `预期白酒行业，实际: ${maotai.sectorName}`);
  assert.equal(maotai.parentGroup, '食品饮料');

  const lx = resolveStockSector('sz002475');
  assert.ok(lx, '立讯精密应命中申万行业');
  assert.equal(lx.sectorName, '消费电子');

  assert.equal(resolveStockSector('invalid_sym'), null);
  assert.equal(resolveStockSector(''), null);
});

test('buildSectorCrowding 按共振数/命中数/均分排序并正确汇总未分类', () => {
  const summary = buildSectorCrowding([
    { symbol: 'sh600519', code: '600519', name: '贵州茅台', score: 60, changePct: 1.5, hitCount: 1 },
    { symbol: 'sz002475', code: '002475', name: '立讯精密', score: 89, changePct: 5.16, matchedScreeners: ['A', 'B', 'C'] },
    { symbol: 'sh601138', code: '601138', name: '工业富联', score: 71, changePct: 3.1, hitCount: 2 },
    { symbol: 'sh688999', code: '688999', name: '未知样本', score: 50, changePct: 0.5, hitCount: 1 }
  ]);

  assert.equal(summary.totalStocks, 4);
  assert.equal(summary.sectorCount, 2);
  assert.equal(summary.sectors[0].sectorName, '消费电子');
  assert.equal(summary.sectors[0].stockCount, 2);
  assert.equal(summary.sectors[0].resonanceCount, 2);
  assert.equal(summary.sectors[0].avgScore, 80);
  assert.equal(summary.sectors[0].avgChangePct, 4.13);
  assert.equal(summary.sectors[0].topStocks[0].symbol, 'sz002475');

  const lastSector = summary.sectors[summary.sectors.length - 1];
  assert.equal(lastSector.sectorName, '未分类');
  assert.equal(lastSector.stockCount, 1);
});

test('runScreener 返回结果自动附带申万行业字段与 sectorSummary', async () => {
  const screener = {
    id: 'test-sector-crowding',
    name: '行业归属测试策略',
    period: '101',
    universe: 'watchlist',
    enabled: true,
    includeInDigest: true,
    criteria: {}
  };

  const fakeQuotes = new Map([
    ['sz002475', { symbol: 'sz002475', code: '002475', name: '立讯精密', price: 48.94, changePct: 5.16, amount: 5.2e9, source: 'tencent' }],
    ['sh600519', { symbol: 'sh600519', code: '600519', name: '贵州茅台', price: 1500, changePct: 1.2, amount: 4.1e9, source: 'tencent' }]
  ]);

  const fakeBars = Array.from({ length: 30 }, (_, i) => ({
    date: `2026-12-${String(i + 1).padStart(2, '0')}`,
    open: 10 + i * 0.1,
    high: 10.5 + i * 0.1,
    low: 9.8 + i * 0.1,
    close: 10.2 + i * 0.1,
    volume: 100000
  }));

  const out = await runScreener(screener, {
    portfolio: { watchlist: ['sz002475', 'sh600519'], holdings: [] },
    fetchLiveQuotesMultiSource: async () => ({ map: fakeQuotes, source: 'tencent' }),
    fetchKline: async () => ({ bars: fakeBars, source: 'tencent' }),
    analyzeShortTermSignals: () => ({
      score: 65,
      action: '短线买点',
      actionLevel: 'strong_buy',
      reasons: ['测试买点'],
      indicators: { rsi6: 60, volRatio: 1.5, ma5: 12, ma10: 11.5, ma20: 11 }
    })
  });

  assert.equal(out.matchedCount, 2);
  assert.ok(out.results.every(r => typeof r.sectorName === 'string' && r.sectorName.length > 0));
  assert.ok(out.sectorSummary);
  assert.equal(out.sectorSummary.sectorCount, 2);
});
