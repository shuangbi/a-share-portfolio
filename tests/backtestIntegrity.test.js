'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  backtestScreener,
  selectDailyBarsAsOf,
  ROUND_TRIP_COST_PCT
} = require('../backtestEngine');

function makeDailyDatesEndingAt(endIso, count) {
  const [y, m, d] = endIso.split('-').map(Number);
  const endMs = Date.UTC(y, m - 1, d);
  const dates = [];
  for (let i = count - 1; i >= 0; i--) {
    const dt = new Date(endMs - i * 86400000);
    const yyyy = dt.getUTCFullYear();
    const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(dt.getUTCDate()).padStart(2, '0');
    dates.push(`${yyyy}-${mm}-${dd}`);
  }
  return dates;
}

function makeDailyBars(dates, barFn = () => ({})) {
  return dates.map((date, idx) => {
    const overrides = barFn(date, idx) || {};
    const close = overrides.close ?? 10;
    return {
      time: date,
      open: overrides.open ?? close,
      high: overrides.high ?? close,
      low: overrides.low ?? close,
      close,
      volume: overrides.volume ?? 10000,
      amount: overrides.amount ?? 5e8
    };
  });
}

/**
 * 90 minute bars across 3 days:
 * - idx 0..59  -> 2027-01-03 (warmup only, not evaluated)
 * - idx 60..79 -> 2027-01-04 (20 bars, the ONLY signal date evaluated with MAX_HORIZON=10)
 * - idx 80..89 -> 2027-01-05 (forward horizon tail only)
 */
function makeMinuteBars90(barFn = () => ({})) {
  const bars = [];
  for (let i = 0; i < 90; i++) {
    let time;
    let date;
    if (i < 60) {
      date = '2027-01-03';
      time = `${date} 09:${String(i).padStart(2, '0')}`;
    } else if (i < 80) {
      date = '2027-01-04';
      time = `${date} 10:${String(i - 60).padStart(2, '0')}`;
    } else {
      date = '2027-01-05';
      time = `${date} 11:${String(i - 80).padStart(2, '0')}`;
    }
    const overrides = barFn(i, date, time) || {};
    const close = overrides.close ?? 10;
    bars.push({
      time,
      open: overrides.open ?? close,
      high: overrides.high ?? close + 0.1,
      low: overrides.low ?? Math.max(0.01, close - 0.1),
      close,
      volume: overrides.volume ?? 1000,
      amount: overrides.amount !== undefined ? overrides.amount : 1e8
    });
  }
  return bars;
}

function makeBaseCriteria(overrides = {}) {
  return {
    boards: [],
    minPrice: null,
    maxPrice: null,
    minChangePct: null,
    maxChangePct: null,
    minAmountYi: null,
    minVolumeRatio: null,
    maxVolumeRatio: null,
    minRsi6: null,
    maxRsi6: null,
    minRsi14: null,
    minRs10Pct: null,
    excludeRiskAlert: false,
    minScore: null,
    actionLevels: [],
    maTrend: 'any',
    pattern: 'any',
    limitUpLookbackDays: null,
    maxPricePosPct: null,
    keywords: '',
    ...overrides
  };
}

function makeQuote(symbol = 'sh600519', overrides = {}) {
  return {
    symbol,
    code: symbol.slice(2),
    name: symbol === 'sh600519' ? '贵州茅台' : '测试股',
    board: '沪主板',
    limitPct: 10,
    isIndex: false,
    price: 10,
    prevClose: 10,
    changePct: 0,
    amount: 5e8,
    source: 'tencent',
    ...overrides
  };
}

function makePassingAnalysis() {
  return {
    score: 50,
    action: '短线买点',
    actionLevel: 'strong_buy',
    reasons: ['mock'],
    indicators: {
      ma5: 12,
      ma10: 11,
      ma20: 10,
      rsi6: 50,
      rsi14: 55,
      volRatio: 1.5,
      macdDif: 0.2,
      macdDea: 0.1,
      minerviniTrend: true
    }
  };
}

function makeDeps({
  symbols = ['sh600519'],
  quoteMap = null,
  klineHandler,
  analyzeHandler = () => makePassingAnalysis()
}) {
  const map = quoteMap || new Map(symbols.map(s => [s, makeQuote(s)]));
  return {
    portfolio: {
      holdings: symbols.map(s => ({ symbol: s })),
      watchlist: []
    },
    fetchLiveQuotesMultiSource: async () => ({ map, source: 'tencent' }),
    fetchKlineBars: klineHandler,
    analyzeShortTermSignals: analyzeHandler
  };
}

test('selectDailyBarsAsOf：非日线严格 < barDate，日线 <= barDate，兼容 date 字段与空输入', () => {
  const daily = [
    { time: '2027-01-02', close: 10 },
    { time: '2027-01-03', close: 10.5 },
    { date: '2027-01-04', close: 11 },
    { time: '2027-01-05', close: 11.5 }
  ];

  assert.deepEqual(
    selectDailyBarsAsOf(daily, '2027-01-04 10:30', '15').map(b => b.close),
    [10, 10.5]
  );
  assert.deepEqual(
    selectDailyBarsAsOf(daily, '2027-01-04 14:00', '60').map(b => b.close),
    [10, 10.5]
  );
  assert.deepEqual(
    selectDailyBarsAsOf(daily, '2027-01-04', '101').map(b => b.close),
    [10, 10.5, 11]
  );
  assert.deepEqual(selectDailyBarsAsOf([], '2027-01-04', '15'), []);
  assert.deepEqual(selectDailyBarsAsOf(null, '2027-01-04', '15'), []);
  assert.deepEqual(selectDailyBarsAsOf(daily, '', '15'), []);
});

test('B09 未来函数（涨停回望）：信号当日日K涨停不触发，移至前一交易日则触发', async () => {
  const dates = makeDailyDatesEndingAt('2027-01-04', 30); // index 28='2027-01-03', index 29='2027-01-04'
  const minuteBars = makeMinuteBars90();

  // 修复前（<= barDate）会包含 2027-01-04 的 +10% 涨停并错误触发；
  // 修复后（< barDate）仅看到截至 2027-01-03 的平盘日K，不得触发。
  const dailyLimitUpOnSignalDay = makeDailyBars(dates, (date) => {
    if (date === '2027-01-04') return { close: 11.0, high: 11.0, low: 10.0 };
    return { close: 10.0, high: 10.1, low: 9.9 };
  });

  const resBlocked = await backtestScreener(
    {
      id: 'scr-lu-today',
      name: '涨停防未来',
      universe: 'watchlist_holdings',
      period: '15',
      criteria: makeBaseCriteria({ limitUpLookbackDays: 1 })
    },
    makeDeps({
      klineHandler: async (_sym, period) => ({
        bars: period === '101' ? dailyLimitUpOnSignalDay : minuteBars,
        source: 'tencent'
      })
    })
  );
  assert.equal(resBlocked.primary.totalSignals, 0);
  assert.equal(resBlocked.integrity.dailyConditionCutoff, 'lt_bar_date');

  // 将涨停移到前一交易日 2027-01-03（相对 2027-01-02 收盘 +10%），严格 < barDate 仍可见，应触发。
  const dailyLimitUpPrevDay = makeDailyBars(dates, (date) => {
    if (date === '2027-01-03' || date === '2027-01-04') return { close: 11.0, high: 11.0, low: 10.0 };
    return { close: 10.0, high: 10.1, low: 9.9 };
  });

  const resAllowed = await backtestScreener(
    {
      id: 'scr-lu-prev',
      name: '涨停前日触发',
      universe: 'watchlist_holdings',
      period: '15',
      criteria: makeBaseCriteria({ limitUpLookbackDays: 1 })
    },
    makeDeps({
      klineHandler: async (_sym, period) => ({
        bars: period === '101' ? dailyLimitUpPrevDay : minuteBars,
        source: 'tencent'
      })
    })
  );
  assert.ok(resAllowed.primary.totalSignals > 0);
  assert.ok(resAllowed.recentTrades.every(t => String(t.entryTime).startsWith('2027-01-04')));
});

test('B09 未来函数（60日价格位置）：信号当日日K极端高低不改变 posPct 判定', async () => {
  const dates = makeDailyDatesEndingAt('2027-01-04', 65);
  const minuteBars = makeMinuteBars90();

  // 截至 2027-01-03 的 60 日区间为 [9, 11]，末根 close=10 -> posPct=50.0%。
  // 若错误包含 2027-01-04 (low=1, high=100, close=10)，posPct 会被压到 9.1%，误过 maxPricePosPct=49。
  const dailyNormalSignalDay = makeDailyBars(dates, () => ({
    low: 9, high: 11, close: 10
  }));
  const dailyExtremeSignalDay = makeDailyBars(dates, (date) => (
    date === '2027-01-04'
      ? { low: 1, high: 100, close: 10 }
      : { low: 9, high: 11, close: 10 }
  ));

  const runWith = async (dailyBars, maxPricePosPct) => backtestScreener(
    {
      id: 'scr-pos',
      name: '价格位置防未来',
      universe: 'watchlist_holdings',
      period: '15',
      criteria: makeBaseCriteria({ maxPricePosPct })
    },
    makeDeps({
      klineHandler: async (_sym, period) => ({
        bars: period === '101' ? dailyBars : minuteBars,
        source: 'tencent'
      })
    })
  );

  const resNormal50 = await runWith(dailyNormalSignalDay, 50);
  const resExtreme50 = await runWith(dailyExtremeSignalDay, 50);
  assert.ok(resNormal50.primary.totalSignals > 0);
  assert.equal(resExtreme50.primary.totalSignals, resNormal50.primary.totalSignals);

  const resExtreme49 = await runWith(dailyExtremeSignalDay, 49);
  assert.equal(resExtreme49.primary.totalSignals, 0);
});

test('I37 RS10 补判：达标触发、未达标排除、指数整轮只拉一次、指数 sim 排除不放行', async () => {
  const dates = makeDailyDatesEndingAt('2027-01-04', 30); // idx 28='2027-01-03', idx 29='2027-01-04'
  const minuteBars = makeMinuteBars90();

  // 截至 2027-01-03：沪指倒数第11根 3000 -> 末根 3060 (+2.0%)；个股 10.0 -> 10.8 (+8.0%)；RS10 = +6.0%。
  // 2027-01-04 故意放诱饵价 20.0（若泄露未来则 RS10 远高于 7%）。
  const indexBars = makeDailyBars(dates, (date) => ({
    close: date === '2027-01-03' || date === '2027-01-04' ? 3060 : 3000
  }));
  const stockDailyBars = makeDailyBars(dates, (date) => ({
    close: date === '2027-01-04' ? 20.0 : (date === '2027-01-03' ? 10.8 : 10.0)
  }));

  let indexFetchCount = 0;
  let indexFetchArgCount = null;
  const multiDeps = makeDeps({
    symbols: ['sh600519', 'sh600036'],
    klineHandler: async (sym, period, count) => {
      if (sym === 'sh000001') {
        indexFetchCount += 1;
        indexFetchArgCount = count;
        return { bars: indexBars, source: 'tencent' };
      }
      return {
        bars: period === '101' ? stockDailyBars : minuteBars,
        source: 'tencent'
      };
    }
  });

  const resPass = await backtestScreener(
    {
      id: 'scr-rs-pass',
      name: 'RS10达标',
      universe: 'watchlist_holdings',
      period: '15',
      criteria: makeBaseCriteria({ minRs10Pct: 5 })
    },
    multiDeps
  );
  assert.equal(indexFetchCount, 1);
  assert.equal(indexFetchArgCount, 240);
  assert.ok(resPass.primary.totalSignals > 0);
  assert.equal(resPass.integrity.rs10Applied, true);
  assert.equal(resPass.integrity.rs10IndexAvailable, true);

  const resFail = await backtestScreener(
    {
      id: 'scr-rs-fail',
      name: 'RS10未达标',
      universe: 'watchlist_holdings',
      period: '15',
      criteria: makeBaseCriteria({ minRs10Pct: 7 })
    },
    makeDeps({
      klineHandler: async (sym, period) => {
        if (sym === 'sh000001') return { bars: indexBars, source: 'tencent' };
        return { bars: period === '101' ? stockDailyBars : minuteBars, source: 'tencent' };
      }
    })
  );
  assert.equal(resFail.primary.totalSignals, 0);

  const resSimIndex = await backtestScreener(
    {
      id: 'scr-rs-sim',
      name: 'RS10指数模拟',
      universe: 'watchlist_holdings',
      period: '15',
      criteria: makeBaseCriteria({ minRs10Pct: 5 })
    },
    makeDeps({
      klineHandler: async (sym, period) => {
        if (sym === 'sh000001') return { bars: indexBars, source: 'sim' };
        return { bars: period === '101' ? stockDailyBars : minuteBars, source: 'tencent' };
      }
    })
  );
  assert.equal(resSimIndex.primary.totalSignals, 0);
  assert.equal(resSimIndex.integrity.rs10Applied, true);
  assert.equal(resSimIndex.integrity.rs10IndexAvailable, false);
  assert.ok(resSimIndex.integrity.dataUnavailableBars > 0);
  assert.ok(resSimIndex.integrity.excludedCounts.rs10UnavailableBars > 0);
});

test('I37 成交额诚实化：bar.amount=0 不冒充 quote.amount；分钟累计额达标后才触发', async () => {
  const zeroAmountBars = makeMinuteBars90(() => ({ amount: 0 }));
  const hugeQuoteMap = new Map([['sh600519', makeQuote('sh600519', { amount: 999e8 })]]);

  const resMissing = await backtestScreener(
    {
      id: 'scr-amt-miss',
      name: '成交额缺失排除',
      universe: 'watchlist_holdings',
      period: '15',
      criteria: makeBaseCriteria({ minAmountYi: 1 })
    },
    makeDeps({
      quoteMap: hugeQuoteMap,
      klineHandler: async () => ({ bars: zeroAmountBars, source: 'tencent' })
    })
  );
  assert.equal(resMissing.primary.totalSignals, 0);
  assert.equal(resMissing.integrity.amountBasis, 'intraday_cumulative_bar_amount');
  assert.ok(resMissing.integrity.dataUnavailableBars > 0);
  assert.ok(resMissing.integrity.excludedCounts.missingAmountBars > 0);

  // 2027-01-04（idx 60..79）：前10根每根 0.08 亿（累计 0.80 亿 < 1 亿），idx 70 加 0.25 亿（累计 1.05 亿 >= 1 亿）
  const cumBars = makeMinuteBars90((i) => ({
    amount: i >= 60 && i < 70 ? 0.08e8 : 0.25e8
  }));
  const resCum = await backtestScreener(
    {
      id: 'scr-amt-cum',
      name: '成交额累计达标',
      universe: 'watchlist_holdings',
      period: '15',
      criteria: makeBaseCriteria({ minAmountYi: 1 })
    },
    makeDeps({
      quoteMap: new Map([['sh600519', makeQuote('sh600519', { amount: 0.1e8 })]]),
      klineHandler: async () => ({ bars: cumBars, source: 'tencent' })
    })
  );
  assert.ok(resCum.primary.totalSignals > 0);
  const earliestTrade = [...resCum.recentTrades].sort((a, b) => a.entryTime.localeCompare(b.entryTime))[0];
  assert.equal(earliestTrade.entryTime, cumBars[70].time);
});

test('I37 changePct 口径：非日线相对前一交易日收盘计算，缺昨收时排除并计数', async () => {
  const dates = makeDailyDatesEndingAt('2027-01-04', 25);
  const dailyBars = makeDailyBars(dates, () => ({ close: 10.0 }));
  // 2027-01-03 尾盘与 2027-01-04 均横盘 10.5（分钟间涨幅 0%，相对昨收 10.0 为 +5.0%）
  const minuteBars = makeMinuteBars90((i) => ({ close: i >= 55 ? 10.5 : 10.0 }));

  const resPass = await backtestScreener(
    {
      id: 'scr-pct-pass',
      name: '昨收涨幅达标',
      universe: 'watchlist_holdings',
      period: '15',
      criteria: makeBaseCriteria({ minChangePct: 4 })
    },
    makeDeps({
      klineHandler: async (_sym, period) => ({
        bars: period === '101' ? dailyBars : minuteBars,
        source: 'tencent'
      })
    })
  );
  assert.ok(resPass.primary.totalSignals > 0);
  assert.equal(resPass.integrity.changePctBasis, 'prev_trading_day_close');

  const resFail = await backtestScreener(
    {
      id: 'scr-pct-fail',
      name: '昨收涨幅未达标',
      universe: 'watchlist_holdings',
      period: '15',
      criteria: makeBaseCriteria({ minChangePct: 6 })
    },
    makeDeps({
      klineHandler: async (_sym, period) => ({
        bars: period === '101' ? dailyBars : minuteBars,
        source: 'tencent'
      })
    })
  );
  assert.equal(resFail.primary.totalSignals, 0);

  const resNoPrevClose = await backtestScreener(
    {
      id: 'scr-pct-missing',
      name: '缺昨收排除',
      universe: 'watchlist_holdings',
      period: '15',
      criteria: makeBaseCriteria({ minChangePct: 1 })
    },
    makeDeps({
      klineHandler: async (_sym, period) => ({
        bars: period === '101' ? [] : minuteBars,
        source: period === '101' ? 'no_data' : 'tencent'
      })
    })
  );
  assert.equal(resNoPrevClose.primary.totalSignals, 0);
  assert.ok(resNoPrevClose.integrity.dataUnavailableBars > 0);
  assert.ok(resNoPrevClose.integrity.excludedCounts.missingPrevCloseBars > 0);
});

test('I37 Minervini 真模板可达：拉 480 根、warmup 220、技术切片上限 240 根（>=220）', async () => {
  const dates = makeDailyDatesEndingAt('2027-01-04', 24);
  const bars480 = Array.from({ length: 480 }, (_, idx) => {
    const date = dates[Math.floor(idx / 20)];
    const slot = idx % 20;
    const close = Number((10 + idx * 0.01).toFixed(2));
    return {
      time: `${date} 10:${String(slot).padStart(2, '0')}`,
      open: close,
      high: close + 0.1,
      low: close - 0.1,
      close,
      volume: 1000,
      amount: 1e8
    };
  });

  let requestedCount = null;
  const sliceLengths = [];
  const res = await backtestScreener(
    {
      id: 'scr-minervini',
      name: 'Minervini切片检查',
      universe: 'watchlist_holdings',
      period: '15',
      criteria: makeBaseCriteria({ pattern: 'minervini_sepa' })
    },
    makeDeps({
      klineHandler: async (_sym, _period, count) => {
        requestedCount = count;
        return { bars: bars480, source: 'tencent' };
      },
      analyzeHandler: (slice) => {
        sliceLengths.push(slice.length);
        return makePassingAnalysis();
      }
    })
  );

  assert.equal(requestedCount, 480);
  assert.equal(res.barsPerStock, 480);
  assert.equal(res.integrity.warmupBars, 220);
  assert.equal(res.integrity.maxTechSlice, 240);
  assert.ok(sliceLengths.length > 0);
  assert.ok(sliceLengths.every(len => len >= 220 && len <= 240));
  assert.equal(sliceLengths[0], 221);
  assert.equal(Math.max(...sliceLengths), 240);
});

test('披露字段完整：biasDisclosure 覆盖关键偏差声明，integrity.rs10Applied 与 criteria 一致', async () => {
  const minuteBars = makeMinuteBars90();
  const resNoRs = await backtestScreener(
    {
      id: 'scr-disc-nors',
      name: '披露校验-无RS',
      universe: 'watchlist_holdings',
      period: '15',
      criteria: makeBaseCriteria({ minRs10Pct: null })
    },
    makeDeps({
      klineHandler: async () => ({ bars: minuteBars, source: 'tencent' })
    })
  );

  assert.equal(resNoRs.integrity.rs10Applied, false);
  assert.equal(resNoRs.integrity.dailyConditionCutoff, 'lt_bar_date');
  assert.equal(resNoRs.integrity.amountBasis, 'intraday_cumulative_bar_amount');
  assert.equal(resNoRs.integrity.candidateCount, 1);
  assert.equal(resNoRs.integrity.stocksTested, 1);
  assert.equal(typeof resNoRs.integrity.dataUnavailableBars, 'number');
  assert.ok(Array.isArray(resNoRs.biasDisclosure));

  const joined = resNoRs.biasDisclosure.join('\n');
  assert.match(joined, /幸存者偏差/);
  assert.match(joined, /退市/);
  assert.match(joined, /40/);
  assert.match(joined, /滑点/);
  assert.match(joined, new RegExp(String(ROUND_TRIP_COST_PCT).replace('.', '\\.')));
  assert.match(joined, /5\s*根/);
  assert.match(joined, /前一交易日/);

  const dates = makeDailyDatesEndingAt('2027-01-04', 90);
  const resDailyRs = await backtestScreener(
    {
      id: 'scr-disc-rs',
      name: '披露校验-日线含RS',
      universe: 'watchlist_holdings',
      period: '101',
      criteria: makeBaseCriteria({ minRs10Pct: 0 })
    },
    makeDeps({
      klineHandler: async (sym) => ({
        bars: sym === 'sh000001' ? makeDailyBars(dates, () => ({ close: 3000 })) : makeDailyBars(dates, () => ({ close: 10 })),
        source: 'tencent'
      })
    })
  );
  assert.equal(resDailyRs.integrity.rs10Applied, true);
  assert.equal(resDailyRs.integrity.dailyConditionCutoff, 'lte_bar_date');
  assert.equal(resDailyRs.integrity.amountBasis, 'daily_bar_amount');
  assert.ok(resDailyRs.biasDisclosure.some(s => s.includes('<= barDate')));
});
