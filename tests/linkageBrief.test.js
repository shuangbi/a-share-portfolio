const test = require('node:test');
const assert = require('node:assert/strict');

const {
  DEFAULT_MACRO_ASSETS,
  LINKAGE_DISCLAIMER,
  buildLinkageBrief
} = require('../macroMonitor');
const { buildLinkageSectionMarkdown } = require('../digestEngine');

const EMPTY_OV = {};
const PREOPEN_TS = new Date('2027-01-04T08:50:00+08:00');
const INTRADAY_TS = new Date('2027-01-04T10:15:00+08:00');
const AFTERHOURS_TS = new Date('2027-01-04T16:30:00+08:00');
const HOLIDAY_TS = new Date('2027-01-01T10:00:00+08:00'); // 元旦休市

function makeState(quotes, lastPollAt = '2027-01-04T00:50:00.000Z') {
  return {
    config: {
      dailyPctThreshold: 1.5,
      spikePctThreshold: 0.8,
      assets: DEFAULT_MACRO_ASSETS
    },
    quotes,
    lastPollAt
  };
}

// --- 1. 偏暖（盘前模式） ---

test('buildLinkageBrief 偏暖：正向资产上涨 + 反向资产下行投票偏暖', () => {
  const state = makeState([
    { id: 'CN00Y', name: '富时A50期指', price: 13000, changePct: 1.2, source: 'eastmoney' },
    { id: 'NQ', name: '纳指期货', price: 21500, changePct: 1.5, source: 'eastmoney' },
    { id: 'NDX', name: '纳斯达克', price: 20100, changePct: 1.1, source: 'tencent' },
    { id: 'HSTECH', name: '恒生科技', price: 4600, changePct: 1.3, source: 'tencent' },
    { id: 'HSI', name: '恒生指数', price: 20500, changePct: 0.2, source: 'eastmoney' },
    { id: 'KS11', name: '韩国KOSPI', price: 2600, changePct: 0.9, source: 'tencent' },
    { id: 'USDCNH', name: '离岸人民币', price: 7.21, changePct: -0.25, source: 'eastmoney' },
    { id: 'DXY', name: '美元指数', price: 103.5, changePct: -0.4, source: 'eastmoney' },
    { id: 'US10Y', name: '美债10Y收益率', price: 4.44, prevClose: 4.5, changePct: -1.33, source: 'eastmoney' },
    { id: 'BTC', name: '比特币', price: 98000, changePct: 8.0, source: 'eastmoney' }
  ]);

  const brief = buildLinkageBrief(state, PREOPEN_TS, EMPTY_OV);
  assert.equal(brief.mode, 'preopen');
  assert.equal(brief.sentiment, '偏暖');
  assert.equal(brief.asOf, '2027-01-04T00:50:00.000Z');
  assert.equal(brief.disclaimer, LINKAGE_DISCLAIMER);
  assert.equal(brief.assets.length, 9);
  assert.ok(!brief.assets.some(a => a.id === 'BTC'), '非休市模式不应包含 BTC');
  assert.ok(!brief.assets.some(a => a.id === 'GC00Y'), '非休市模式不应包含 GC00Y');
  assert.ok(brief.reasons.some(r => r.includes('富时A50期指') && r.includes('+1.20%') && r.includes('偏暖')));
  assert.ok(brief.reasons.some(r => r.includes('离岸人民币') && r.includes('-0.25%') && r.includes('升值偏暖')));
  assert.ok(brief.reasons.some(r => r.includes('美债10Y收益率') && r.includes('-6bp') && r.includes('下行偏暖')));
});

// --- 2. 偏冷（盘前模式） ---

test('buildLinkageBrief 偏冷：正向资产下跌 + 反向资产上行投票偏冷', () => {
  const state = makeState([
    { id: 'CN00Y', name: '富时A50期指', price: 12650, changePct: -1.1, source: 'eastmoney' },
    { id: 'NQ', name: '纳指期货', price: 20800, changePct: -1.4, source: 'eastmoney' },
    { id: 'NDX', name: '纳斯达克', price: 19600, changePct: -1.0, source: 'tencent' },
    { id: 'HSTECH', name: '恒生科技', price: 4400, changePct: -1.2, source: 'tencent' },
    { id: 'HSI', name: '恒生指数', price: 19900, changePct: -0.9, source: 'eastmoney' },
    { id: 'KS11', name: '韩国KOSPI', price: 2520, changePct: -0.8, source: 'tencent' },
    { id: 'USDCNH', name: '离岸人民币', price: 7.29, changePct: 0.25, source: 'eastmoney' },
    { id: 'DXY', name: '美元指数', price: 105.1, changePct: 0.4, source: 'eastmoney' },
    { id: 'US10Y', name: '美债10Y收益率', price: 4.56, prevClose: 4.5, changePct: 1.33, source: 'eastmoney' }
  ]);

  const brief = buildLinkageBrief(state, PREOPEN_TS, EMPTY_OV);
  assert.equal(brief.mode, 'preopen');
  assert.equal(brief.sentiment, '偏冷');
  assert.ok(brief.reasons.some(r => r.includes('纳指期货') && r.includes('-1.40%') && r.includes('偏冷')));
  assert.ok(brief.reasons.some(r => r.includes('离岸人民币') && r.includes('+0.25%') && r.includes('贬值偏冷')));
  assert.ok(brief.reasons.some(r => r.includes('美元指数') && r.includes('+0.40%') && r.includes('上行偏冷')));
  assert.ok(brief.reasons.some(r => r.includes('美债10Y收益率') && r.includes('+6bp') && r.includes('上行偏冷')));
});

// --- 3. 中性（盘中分化 / 未达半阈值 / 盘后模式） ---

test('buildLinkageBrief 中性：多空抵消与波动未达半数阈值', () => {
  const mixedState = makeState([
    { id: 'CN00Y', name: '富时A50期指', price: 12950, changePct: 1.2, source: 'eastmoney' },
    { id: 'NQ', name: '纳指期货', price: 20900, changePct: -1.3, source: 'eastmoney' },
    { id: 'HSTECH', name: '恒生科技', price: 4510, changePct: 0.1, source: 'tencent' },
    { id: 'HSI', name: '恒生指数', price: 20100, changePct: -0.1, source: 'eastmoney' },
    { id: 'USDCNH', name: '离岸人民币', price: 7.25, changePct: 0.02, source: 'eastmoney' }
  ]);

  const intradayBrief = buildLinkageBrief(mixedState, INTRADAY_TS, EMPTY_OV);
  assert.equal(intradayBrief.mode, 'intraday');
  assert.equal(intradayBrief.sentiment, '中性');
  assert.ok(intradayBrief.reasons.some(r => r.includes('富时A50期指') && r.includes('+1.20%')));
  assert.ok(intradayBrief.reasons.some(r => r.includes('纳指期货') && r.includes('-1.30%')));
  assert.ok(intradayBrief.reasons.some(r => r.includes('缺失(已剔除)')));

  const flatState = makeState([
    { id: 'CN00Y', name: '富时A50期指', price: 12810, changePct: 0.2, source: 'eastmoney' },
    { id: 'NQ', name: '纳指期货', price: 21010, changePct: -0.1, source: 'eastmoney' },
    { id: 'HSTECH', name: '恒生科技', price: 4505, changePct: 0.3, source: 'tencent' },
    { id: 'USDCNH', name: '离岸人民币', price: 7.25, changePct: 0.05, source: 'eastmoney' }
  ]);
  const afterBrief = buildLinkageBrief(flatState, AFTERHOURS_TS, EMPTY_OV);
  assert.equal(afterBrief.mode, 'afterhours');
  assert.equal(afterBrief.sentiment, '中性');
  assert.ok(afterBrief.reasons.some(r => r.includes('未达半数阈值')));
});

// --- 4. 数据不足（no_data 剔除 + 有效资产 < 3） ---

test('buildLinkageBrief 数据不足：剔除 no_data/sim 资产并标注缺失，有效<3 时返回数据不足', () => {
  const state = makeState([
    { id: 'CN00Y', name: '富时A50期指', price: 12950, changePct: 1.8, source: 'eastmoney' },
    { id: 'NQ', name: '纳指期货', price: 21400, changePct: 1.9, source: 'eastmoney' },
    { id: 'NDX', name: '纳斯达克', price: null, changePct: null, source: 'no_data' },
    { id: 'HSTECH', name: '恒生科技', price: 4500, changePct: 2.0, source: 'sim' },
    { id: 'DXY', name: '美元指数', price: null, changePct: null, source: 'no_data' }
  ]);

  const brief = buildLinkageBrief(state, PREOPEN_TS, EMPTY_OV);
  assert.equal(brief.sentiment, '数据不足');
  assert.equal(brief.assets.length, 2);
  assert.ok(!brief.assets.some(a => a.source === 'no_data' || a.source === 'sim'));
  assert.ok(brief.reasons.some(r => r.includes('有效核心资产仅 2 个')));
  assert.ok(brief.reasons.some(r => r.includes('缺失(已剔除)') && r.includes('纳斯达克(NDX)') && r.includes('美元指数(DXY)')));

  const emptyBrief = buildLinkageBrief(null, PREOPEN_TS, EMPTY_OV);
  assert.equal(emptyBrief.sentiment, '数据不足');
  assert.deepEqual(emptyBrief.assets, []);
  assert.equal(emptyBrief.asOf, null);
});

// --- 5. 休市模式含 BTC 与 GC00Y ---

test('buildLinkageBrief 休市模式：纳入 BTC 与 GC00Y 并按半阈值计分', () => {
  const state = makeState([
    { id: 'CN00Y', name: '富时A50期指', price: 12820, changePct: 0.2, source: 'eastmoney' },
    { id: 'BTC', name: '比特币', price: 96000, changePct: 6.0, source: 'eastmoney' },
    { id: 'GC00Y', name: 'COMEX黄金', price: 2710, changePct: 1.2, source: 'tencent' }
  ], '2027-01-01T02:00:00.000Z');

  const brief = buildLinkageBrief(state, HOLIDAY_TS, EMPTY_OV);
  assert.equal(brief.mode, 'holiday');
  assert.equal(brief.sentiment, '偏暖');
  assert.ok(brief.assets.some(a => a.id === 'BTC'));
  assert.ok(brief.assets.some(a => a.id === 'GC00Y'));
  assert.ok(brief.reasons.some(r => r.includes('比特币') && r.includes('+6.00%') && r.includes('偏暖')));
  assert.ok(brief.reasons.some(r => r.includes('COMEX黄金') && r.includes('+1.20%') && r.includes('偏暖')));
});

// --- 6. US10Y bp 半阈值边界与 digest Markdown 渲染 ---

test('buildLinkageBrief US10Y bp 半阈值边界（±4bp）与 digestEngine 复用输出', () => {
  const bpBoundary = makeState([
    { id: 'CN00Y', name: '富时A50期指', price: 12950, changePct: 1.0, source: 'eastmoney' },
    { id: 'NQ', name: '纳指期货', price: 21000, changePct: 0.1, source: 'eastmoney' },
    { id: 'US10Y', name: '美债10Y收益率', price: 4.53, prevClose: 4.5, changePct: 0.67, source: 'eastmoney' }
  ]);
  const b3 = buildLinkageBrief(bpBoundary, PREOPEN_TS, EMPTY_OV);
  assert.equal(b3.sentiment, '中性');
  assert.ok(!b3.reasons.some(r => r.includes('美债10Y收益率')));

  const bpHit = makeState([
    { id: 'CN00Y', name: '富时A50期指', price: 12650, changePct: -1.0, source: 'eastmoney' },
    { id: 'NQ', name: '纳指期货', price: 21000, changePct: 0.1, source: 'eastmoney' },
    { id: 'US10Y', name: '美债10Y收益率', price: 4.54, prevClose: 4.5, changePct: 0.89, source: 'eastmoney' }
  ]);
  const b4 = buildLinkageBrief(bpHit, PREOPEN_TS, EMPTY_OV);
  assert.equal(b4.sentiment, '偏冷');
  assert.ok(b4.reasons.some(r => r.includes('美债10Y收益率') && r.includes('+4bp') && r.includes('上行偏冷')));

  const md = buildLinkageSectionMarkdown(b4);
  assert.ok(md.includes('## 隔夜联动'));
  assert.ok(md.includes('**偏冷**'));
  assert.ok(md.includes('+4bp'));
  assert.ok(md.includes(LINKAGE_DISCLAIMER));
});
