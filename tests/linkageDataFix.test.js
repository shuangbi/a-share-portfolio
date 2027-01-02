const test = require('node:test');
const assert = require('node:assert/strict');

const {
  DEFAULT_MACRO_ASSETS,
  MACRO_SOURCE_LABELS,
  TENCENT_MACRO_MAP,
  SINA_MACRO_MAP,
  parseSinaMacroFields,
  parseSinaMacroResponse,
  applyLastGoodFallback,
  evaluateMacroQuoteTriggers,
  buildLinkageBrief,
  mergeMacroConfigWithDefaults
} = require('../macroMonitor');

const EMPTY_OV = {};
const PREOPEN_TS = new Date('2027-01-04T08:50:00+08:00');

function getAsset(id) {
  return DEFAULT_MACRO_ASSETS.find(a => a.id === id);
}

// --- 1. 数据源中文标签与腾讯映射补齐 ---

test('MACRO_SOURCE_LABELS 与 TENCENT_MACRO_MAP 补齐 sina/yahoo/HSI/HG', () => {
  assert.equal(MACRO_SOURCE_LABELS.sina, '新浪财经');
  assert.equal(MACRO_SOURCE_LABELS.yahoo, 'Yahoo');
  assert.deepEqual(TENCENT_MACRO_MAP.HSI, { sym: 'hkHSI', kind: 'tilde' });
  assert.deepEqual(TENCENT_MACRO_MAP.HG, { sym: 'hf_HG', kind: 'hf' });
  assert.equal(SINA_MACRO_MAP.CN00Y.sym, 'hf_CHA50CFD');
  assert.equal(SINA_MACRO_MAP.USDCNH.sym, 'fx_susdcnh');
  assert.equal(SINA_MACRO_MAP.DXY.sym, 'DINIW');
});

// --- 2. 新浪 hf / fx / DINIW 纯函数解析 ---

test('parseSinaMacroResponse 正确解析 hf / fx_susdcnh / DINIW 实测样例', () => {
  const sample = [
    'var hq_str_hf_CHA50CFD="12900.0,0,12899.0,12901.0,12950.0,12810.0,06:00:00,12800.0,12820.0,0,0,0,2027-01-02,富时中国A50";',
    'var hq_str_hf_NQ="21210.0,0,21209.0,21211.0,21300.0,21000.0,06:00:00,21000.0,21050.0,0,0,0,2027-01-02,纳指期货";',
    'var hq_str_hf_HG="4.545,0,4.544,4.546,4.580,4.490,06:00:00,4.500,4.510,0,0,0,2027-01-02,美铜";',
    'var hq_str_hf_GC="2727.0,0,2726.0,2728.0,2740.0,2690.0,06:00:00,2700.0,2705.0,0,0,0,2027-01-02,纽约黄金";',
    'var hq_str_hf_BTC="96900.0,0,96890.0,96910.0,97500.0,94800.0,06:00:00,95000.0,95100.0,0,0,0,2027-01-02,比特币期货";',
    'var hq_str_fx_susdcnh="06:00:00,6.668100,6.668200,6.668100,20,6.669100,6.669200,6.667200,6.668100,离岸人民币（香港）,-0.010000,-0.000800";',
    'var hq_str_DINIW="06:05:01,107.4388,107.4388,107.4844,399,107.4734,107.4787,107.4388,107.4388,美元指数,2027-01-02";'
  ].join('\n');

  const assets = ['CN00Y', 'NQ', 'HG', 'GC00Y', 'BTC', 'USDCNH', 'DXY'].map(getAsset);
  const parsed = parseSinaMacroResponse(sample, assets);
  const byId = new Map(parsed.map(q => [q.id, q]));

  assert.equal(parsed.length, 7);

  // hf_CHA50CFD -> CN00Y
  const a50 = byId.get('CN00Y');
  assert.equal(a50.source, 'sina');
  assert.equal(a50.price, 12900);
  assert.equal(a50.prevClose, 12800);
  assert.equal(a50.open, 12820);
  assert.equal(a50.high, 12950);
  assert.equal(a50.low, 12810);
  assert.equal(a50.change, 100);
  assert.equal(a50.changePct, 0.78);

  // hf_NQ / hf_HG / hf_GC / hf_BTC
  assert.equal(byId.get('NQ').changePct, 1);
  assert.equal(byId.get('HG').changePct, 1);
  assert.equal(byId.get('GC00Y').changePct, 1);
  assert.equal(byId.get('BTC').changePct, 2);

  // fx_susdcnh -> USDCNH
  const cnh = byId.get('USDCNH');
  assert.equal(cnh.source, 'sina');
  assert.equal(cnh.price, 6.6681);
  assert.equal(cnh.changePct, -0.01);
  assert.ok(Math.abs(cnh.prevClose - 6.6681 / (1 - 0.0001)) < 1e-5);

  // DINIW -> DXY
  const dxy = byId.get('DXY');
  assert.equal(dxy.source, 'sina');
  assert.equal(dxy.price, 107.4388);
  assert.equal(dxy.prevClose, 107.4844);
  assert.equal(dxy.change, -0.0456);
  assert.equal(dxy.changePct, -0.04);
});

test('parseSinaMacroFields 无效价拒收，缺失 prevClose/changePct 保持 null 不造 0', () => {
  assert.equal(parseSinaMacroFields('0,0,0,0,0,0,0,0,0', 'hf', getAsset('CN00Y')), null);
  assert.equal(parseSinaMacroFields('', 'fx', getAsset('USDCNH')), null);

  const hfNoPrev = parseSinaMacroFields('12800,0,0,0,12850,12750,06:00:00,,12790', 'hf', getAsset('CN00Y'));
  assert.equal(hfNoPrev.price, 12800);
  assert.equal(hfNoPrev.prevClose, null);
  assert.equal(hfNoPrev.change, null);
  assert.equal(hfNoPrev.changePct, null);

  const fxNoPct = parseSinaMacroFields('06:00:00,6.6681,0,0,0,6.6691,6.6692,6.6672,6.6681,离岸人民币,,', 'fx', getAsset('USDCNH'));
  assert.equal(fxNoPct.price, 6.6681);
  assert.equal(fxNoPct.prevClose, null);
  assert.equal(fxNoPct.changePct, null);

  const diniwNoPrev = parseSinaMacroFields('06:05:01,107.4388,107.4388,,399', 'diniw', getAsset('DXY'));
  assert.equal(diniwNoPrev.price, 107.4388);
  assert.equal(diniwNoPrev.prevClose, null);
  assert.equal(diniwNoPrev.changePct, null);
});

// --- 3. last-good 填充与 stale 不告警 ---

test('applyLastGoodFallback 用有效快照填充 no_data，保留原 source 并标 stale/staleSince', () => {
  const fetchedAt = '2027-01-02T01:00:00.000Z';
  const lastGoodMap = new Map([
    ['CN00Y', { id: 'CN00Y', secid: '104.CN00Y', name: '富时A50期指', price: 12803, changePct: 0.9, prevClose: 12689, source: 'sina', fetchedAt }],
    ['NQ', { id: 'NQ', secid: '103.NQ00Y', name: '纳指期货', price: 21000, changePct: 0.5, prevClose: 20895, source: 'sina', fetchedAt }],
    ['BTC', { id: 'BTC', secid: '150.BTCUSD', name: '比特币', price: 95000, changePct: 2.0, source: 'sim', fetchedAt }]
  ]);

  const input = [
    { id: 'CN00Y', secid: '104.CN00Y', name: '富时A50期指', price: null, changePct: null, source: 'no_data' },
    { id: 'NQ', secid: '103.NQ00Y', name: '纳指期货', price: 21200, changePct: 1.4, source: 'sina' },
    { id: 'HG', secid: '101.HG00Y', name: 'COMEX铜', price: null, changePct: null, source: 'no_data' },
    { id: 'BTC', secid: '150.BTCUSD', name: '比特币', price: null, changePct: null, source: 'no_data' }
  ];

  const out = applyLastGoodFallback(input, lastGoodMap);
  const byId = new Map(out.map(q => [q.id, q]));

  // no_data + 有效 last-good -> 填充且标 stale
  assert.equal(byId.get('CN00Y').price, 12803);
  assert.equal(byId.get('CN00Y').source, 'sina');
  assert.equal(byId.get('CN00Y').stale, true);
  assert.equal(byId.get('CN00Y').staleSince, fetchedAt);

  // 实时新价不被 last-good 覆盖
  assert.equal(byId.get('NQ').price, 21200);
  assert.equal(byId.get('NQ').stale, undefined);

  // 无 last-good 保持 no_data
  assert.equal(byId.get('HG').source, 'no_data');
  assert.equal(byId.get('HG').price, null);

  // last-good 中 sim 源被拒收
  assert.equal(byId.get('BTC').source, 'no_data');
  assert.equal(byId.get('BTC').price, null);
});

test('evaluateMacroQuoteTriggers 对 stale:true 报价绝不触发告警', () => {
  const staleA50 = {
    id: 'CN00Y',
    price: 13500,
    prevClose: 12800,
    changePct: 5.47,
    source: 'sina',
    stale: true,
    staleSince: '2027-01-01T10:00:00.000Z'
  };
  const rA50 = evaluateMacroQuoteTriggers(staleA50, getAsset('CN00Y'), undefined, {
    spike15mPct: 3.0,
    hasSpikeRef: true
  });
  assert.equal(rA50.crossedDir, null);
  assert.equal(rA50.triggers.length, 0);

  const staleUs10y = {
    id: 'US10Y',
    price: 4.70,
    prevClose: 4.50,
    changePct: 4.44,
    source: 'yahoo',
    stale: true
  };
  const rUs10y = evaluateMacroQuoteTriggers(staleUs10y, getAsset('US10Y'));
  assert.equal(rUs10y.crossedDir, null);
  assert.equal(rUs10y.triggers.length, 0);
});

// --- 4. buildLinkageBrief stale 计票与全缺失文案区分 ---

test('buildLinkageBrief 支持 stale 资产计票、输出 staleCount，且全缺失标注数据源故障', () => {
  const stateWithStale = {
    config: { dailyPctThreshold: 1.5, spikePctThreshold: 0.8, assets: DEFAULT_MACRO_ASSETS },
    lastPollAt: '2027-01-04T00:50:00.000Z',
    quotes: [
      { id: 'CN00Y', name: '富时A50期指', price: 13000, changePct: 1.2, source: 'sina', stale: true, staleSince: '2027-01-02T00:00:00.000Z' },
      { id: 'NQ', name: '纳指期货', price: 21400, changePct: 1.5, source: 'sina', stale: true, staleSince: '2027-01-02T00:00:00.000Z' },
      { id: 'HSTECH', name: '恒生科技', price: 4600, changePct: 1.3, source: 'tencent' }
    ]
  };
  const brief = buildLinkageBrief(stateWithStale, PREOPEN_TS, EMPTY_OV);
  assert.equal(brief.sentiment, '偏暖');
  assert.equal(brief.asOf, '2027-01-04T00:50:00.000Z');
  assert.equal(brief.staleCount, 2);
  assert.equal(brief.assets.length, 3);
  assert.equal(brief.assets.find(a => a.id === 'CN00Y').stale, true);
  assert.ok(brief.reasons.some(r => r.includes('休市/源故障前最后价') && r.includes('富时A50期指')));

  const allMissing = {
    config: { dailyPctThreshold: 1.5, spikePctThreshold: 0.8, assets: DEFAULT_MACRO_ASSETS },
    lastPollAt: '2027-01-04T00:50:00.000Z',
    quotes: [{ id: 'CN00Y', price: null, changePct: null, source: 'no_data' }]
  };
  const missBrief = buildLinkageBrief(allMissing, PREOPEN_TS, EMPTY_OV);
  assert.equal(missBrief.sentiment, '数据不足');
  assert.equal(missBrief.staleCount, 0);
  assert.ok(missBrief.reasons.some(r => r.includes('数据源故障')));
  assert.ok(!missBrief.reasons.some(r => r.includes('休市无价')));
});

// --- 5. KS11 默认存在与旧配置一次性补齐防复活 ---

test('KS11 在 DEFAULT_MACRO_ASSETS 中默认存在，旧配置一次性补齐且删除后不复活', () => {
  const ks11 = getAsset('KS11');
  assert.ok(ks11, 'DEFAULT_MACRO_ASSETS 应包含 KS11');
  assert.equal(ks11.secid, '100.KS11');
  assert.equal(ks11.name, '韩国KOSPI');

  const legacy = {
    linkageBatch1Seeded: true,
    assets: [{ id: 'CN00Y', secid: '104.CN00Y', name: '富时A50期指' }]
  };
  const merged = mergeMacroConfigWithDefaults(legacy);
  assert.ok(merged.assets.some(a => a.id === 'KS11'), '未标记 linkageKs11Seeded 时应补齐 KS11');

  const afterDelete = mergeMacroConfigWithDefaults({
    ...merged,
    linkageKs11Seeded: true,
    assets: merged.assets.filter(a => a.id !== 'KS11')
  });
  assert.equal(afterDelete.assets.some(a => a.id === 'KS11'), false, '已标记 linkageKs11Seeded 后删除不应复活');
});
