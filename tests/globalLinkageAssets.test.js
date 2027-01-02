const test = require('node:test');
const assert = require('node:assert/strict');

const {
  DEFAULT_MACRO_ASSETS,
  DEFAULT_MACRO_CONFIG,
  LINKAGE_BATCH1_IDS,
  resolveThresholds,
  isAlertEnabled,
  getSessionLabel,
  getSessionInfo,
  evaluateMacroQuoteTriggers,
  mergeMacroConfigWithDefaults,
  sanitizeMacroAsset
} = require('../macroMonitor');

const EMPTY_OV = {};
const bj = isoWithOffset => new Date(isoWithOffset);

function getAsset(id) {
  return DEFAULT_MACRO_ASSETS.find(a => a.id === id);
}

// --- 1. 新增 6 资产存在且候选 secid 格式合法 ---

test('联动第一批 6 资产存在、字段齐全且候选 secid 格式合法', () => {
  const expected = [
    { id: 'DXY', secid: '100.UDI', dailyPct: 0.5, spikePct: 0.25, alertEnabled: true },
    { id: 'US10Y', secid: '171.US10Y', dailyBp: 8, alertEnabled: true },
    { id: 'NQ', secid: '103.NQ00Y', dailyPct: 1.5, spikePct: 0.8, alertEnabled: true },
    { id: 'HSI', secid: '100.HSI', dailyPct: 1.5, spikePct: 0.8, alertEnabled: true },
    { id: 'HG', secid: '101.HG00Y', dailyPct: 1.5, spikePct: 0.8, alertEnabled: true },
    { id: 'BTC', secid: '150.BTCUSD', dailyPct: 5, spikePct: 2.5, alertEnabled: false }
  ];

  assert.deepEqual(LINKAGE_BATCH1_IDS, ['DXY', 'US10Y', 'NQ', 'HSI', 'HG', 'BTC']);

  for (const exp of expected) {
    const asset = getAsset(exp.id);
    assert.ok(asset, `缺少资产 ${exp.id}`);
    assert.equal(asset.secid, exp.secid);
    assert.match(asset.secid, /^\d+\.[A-Z0-9]+$/);
    assert.ok(asset.name && asset.name.length > 0);
    assert.ok(asset.category && asset.category.length > 0);
    assert.ok(asset.unit && asset.unit.length > 0);
    assert.equal(typeof asset.pinned, 'boolean');
    assert.ok(asset.impactUp && asset.impactUp.length > 0);
    assert.ok(asset.impactDown && asset.impactDown.length > 0);
    assert.equal(isAlertEnabled(asset), exp.alertEnabled);

    if (exp.dailyBp !== undefined) {
      assert.equal(asset.dailyBpThreshold, exp.dailyBp);
    } else {
      assert.equal(asset.dailyPctThreshold, exp.dailyPct);
      assert.equal(asset.spikePctThreshold, exp.spikePct);
    }
  }
});

// --- 2. 分资产阈值解析与回退全局配置 ---

test('resolveThresholds 优先使用资产级阈值，缺省回退全局配置', () => {
  const globalCfg = { dailyPctThreshold: 1.5, spikePctThreshold: 0.8 };

  assert.deepEqual(resolveThresholds(getAsset('USDCNH'), globalCfg), {
    mode: 'pct',
    dailyBpThreshold: null,
    dailyPctThreshold: 0.3,
    spikePctThreshold: 0.15
  });
  assert.deepEqual(resolveThresholds(getAsset('DXY'), globalCfg), {
    mode: 'pct',
    dailyBpThreshold: null,
    dailyPctThreshold: 0.5,
    spikePctThreshold: 0.25
  });
  assert.deepEqual(resolveThresholds(getAsset('CL00Y'), globalCfg), {
    mode: 'pct',
    dailyBpThreshold: null,
    dailyPctThreshold: 3,
    spikePctThreshold: 1.5
  });
  assert.deepEqual(resolveThresholds(getAsset('B00Y'), globalCfg), {
    mode: 'pct',
    dailyBpThreshold: null,
    dailyPctThreshold: 3,
    spikePctThreshold: 1.5
  });
  assert.deepEqual(resolveThresholds(getAsset('GC00Y'), globalCfg), {
    mode: 'pct',
    dailyBpThreshold: null,
    dailyPctThreshold: 1.5,
    spikePctThreshold: 0.8
  });
  assert.deepEqual(resolveThresholds(getAsset('BTC'), globalCfg), {
    mode: 'pct',
    dailyBpThreshold: null,
    dailyPctThreshold: 5,
    spikePctThreshold: 2.5
  });
  assert.deepEqual(resolveThresholds(getAsset('US10Y'), globalCfg), {
    mode: 'bp',
    dailyBpThreshold: 8,
    dailyPctThreshold: null,
    spikePctThreshold: null
  });

  // 自定义无资产级阈值时回退全局配置
  assert.deepEqual(
    resolveThresholds({ id: 'CUSTOM', secid: '100.CUSTOM' }, { dailyPctThreshold: 2.2, spikePctThreshold: 1.1 }),
    {
      mode: 'pct',
      dailyBpThreshold: null,
      dailyPctThreshold: 2.2,
      spikePctThreshold: 1.1
    }
  );
});

// --- 3. USDCNH 0.4% 触发而原油 0.4% 不触发 ---

test('分资产阈值判定：USDCNH 0.4% 触发，WTI/布伦特原油 0.4% 不触发', () => {
  const usdcnh = getAsset('USDCNH');
  const wti = getAsset('CL00Y');
  const brent = getAsset('B00Y');

  const rCnh = evaluateMacroQuoteTriggers(
    { id: 'USDCNH', price: 7.23, prevClose: 7.20, changePct: 0.4, source: 'eastmoney' },
    usdcnh,
    DEFAULT_MACRO_CONFIG
  );
  assert.equal(rCnh.alertEnabled, true);
  assert.equal(rCnh.crossedDir, 'up');
  assert.equal(rCnh.triggers.length, 1);
  assert.equal(rCnh.triggers[0].ruleType, 'daily_move');
  assert.match(rCnh.triggers[0].headline, /0\.3%/);

  for (const oilAsset of [wti, brent]) {
    const rOil = evaluateMacroQuoteTriggers(
      { id: oilAsset.id, price: 80.32, prevClose: 80.0, changePct: 0.4, source: 'tencent' },
      oilAsset,
      DEFAULT_MACRO_CONFIG
    );
    assert.equal(rOil.alertEnabled, true);
    assert.equal(rOil.crossedDir, null);
    assert.equal(rOil.triggers.length, 0);
  }

  // 原油达到 3.0% 时正常触发
  const rOilHit = evaluateMacroQuoteTriggers(
    { id: 'CL00Y', price: 82.4, prevClose: 80.0, changePct: 3.0, source: 'tencent' },
    wti,
    DEFAULT_MACRO_CONFIG
  );
  assert.equal(rOilHit.crossedDir, 'up');
  assert.equal(rOilHit.triggers.length, 1);
});

// --- 4. BTC alertEnabled=false 不触发任何告警 ---

test('BTC alertEnabled=false：即使暴涨 10% 且 15m 拉升 5% 也不产生触发', () => {
  const btc = getAsset('BTC');
  assert.equal(isAlertEnabled(btc), false);
  assert.equal(isAlertEnabled(getAsset('DXY')), true);
  assert.equal(isAlertEnabled({ id: 'LEGACY' }), true);

  const rBtc = evaluateMacroQuoteTriggers(
    { id: 'BTC', price: 110000, prevClose: 100000, changePct: 10, source: 'eastmoney' },
    btc,
    DEFAULT_MACRO_CONFIG,
    { spike15mPct: 5, hasSpikeRef: true }
  );
  assert.equal(rBtc.alertEnabled, false);
  assert.equal(rBtc.crossedDir, null);
  assert.equal(rBtc.triggers.length, 0);
});

// --- 5. US10Y bp 语义判定 ---

test('US10Y 按 bp 判定：±0.07pp 不触发，±0.08pp(8bp) 精准触发且避免浮点误差', () => {
  const us10y = getAsset('US10Y');

  // +7bp 不触发
  const rUp7 = evaluateMacroQuoteTriggers(
    { id: 'US10Y', price: 4.57, prevClose: 4.50, changePct: 1.56, source: 'eastmoney' },
    us10y,
    DEFAULT_MACRO_CONFIG,
    { spike15mPct: 1.2, hasSpikeRef: true }
  );
  assert.equal(rUp7.mode, 'bp');
  assert.equal(rUp7.dailyBp, 7);
  assert.equal(rUp7.crossedDir, null);
  assert.equal(rUp7.triggers.length, 0);

  // +8bp（4.58 - 4.50 浮点原值 0.07999999999999963）应精准触发
  const rUp8 = evaluateMacroQuoteTriggers(
    { id: 'US10Y', price: 4.58, prevClose: 4.50, changePct: 1.78, source: 'eastmoney' },
    us10y,
    DEFAULT_MACRO_CONFIG
  );
  assert.equal(rUp8.mode, 'bp');
  assert.equal(rUp8.dailyBp, 8);
  assert.equal(rUp8.crossedDir, 'up');
  assert.equal(rUp8.triggers.length, 1);
  assert.equal(rUp8.triggers[0].ruleType, 'daily_move');
  assert.match(rUp8.triggers[0].headline, /\+8bp/);

  // -8bp 触发急跌方向
  const rDown8 = evaluateMacroQuoteTriggers(
    { id: 'US10Y', price: 4.42, prevClose: 4.50, changePct: -1.78, source: 'eastmoney' },
    us10y,
    DEFAULT_MACRO_CONFIG
  );
  assert.equal(rDown8.dailyBp, -8);
  assert.equal(rDown8.crossedDir, 'down');
  assert.equal(rDown8.triggers.length, 1);
  assert.match(rDown8.triggers[0].headline, /-8bp/);
});

// --- 6. no_data 不误报 ---

test('no_data 或无效价格绝不触发异动告警', () => {
  const cases = [
    { id: 'DXY', price: null, prevClose: 105, changePct: 10, source: 'no_data' },
    { id: 'US10Y', price: null, prevClose: 4.5, change: 0.5, source: 'no_data' },
    { id: 'NQ', price: 0, prevClose: 20000, changePct: -100, source: 'eastmoney' },
    { id: 'HSI', price: 20000, prevClose: 19000, changePct: 5, source: 'no_data' }
  ];
  for (const q of cases) {
    const r = evaluateMacroQuoteTriggers(q, getAsset(q.id), DEFAULT_MACRO_CONFIG, {
      spike15mPct: 9,
      hasSpikeRef: true
    });
    assert.equal(r.crossedDir, null);
    assert.equal(r.triggers.length, 0);
  }
});

// --- 7. 时段标签（复用 tradingCalendar.js + 北京时间） ---

test('getSessionLabel / getSessionInfo 准确覆盖 隔夜/盘前/盘中/午间/盘后/休市', () => {
  // 元旦假期（2027-01-01 周五）
  const holiday = getSessionInfo(bj('2027-01-01T10:00:00+08:00'), EMPTY_OV);
  assert.equal(holiday.sessionLabel, '休市');
  assert.match(holiday.sessionNote, /元旦/);

  // 调休补班日（2027-02-14 周日）A股仍休市
  assert.equal(getSessionLabel(bj('2027-02-14T10:00:00+08:00'), EMPTY_OV), '休市');

  // 交易日（2027-01-04 周一）全时段切分
  assert.equal(getSessionLabel(bj('2027-01-04T02:30:00+08:00'), EMPTY_OV), '隔夜');
  assert.equal(getSessionLabel(bj('2027-01-04T08:29:00+08:00'), EMPTY_OV), '隔夜');
  assert.equal(getSessionLabel(bj('2027-01-04T08:30:00+08:00'), EMPTY_OV), '盘前');
  assert.equal(getSessionLabel(bj('2027-01-04T09:29:00+08:00'), EMPTY_OV), '盘前');
  assert.equal(getSessionLabel(bj('2027-01-04T09:30:00+08:00'), EMPTY_OV), '盘中');
  assert.equal(getSessionLabel(bj('2027-01-04T11:30:00+08:00'), EMPTY_OV), '盘中');
  assert.equal(getSessionLabel(bj('2027-01-04T12:00:00+08:00'), EMPTY_OV), '午间');
  assert.equal(getSessionLabel(bj('2027-01-04T13:00:00+08:00'), EMPTY_OV), '盘中');
  assert.equal(getSessionLabel(bj('2027-01-04T14:59:00+08:00'), EMPTY_OV), '盘中');
  assert.equal(getSessionLabel(bj('2027-01-04T15:00:00+08:00'), EMPTY_OV), '盘后');
  assert.equal(getSessionLabel(bj('2027-01-04T20:59:00+08:00'), EMPTY_OV), '盘后');
  assert.equal(getSessionLabel(bj('2027-01-04T21:00:00+08:00'), EMPTY_OV), '隔夜');
});

// --- 8. 旧用户配置兼容 ---

test('mergeMacroConfigWithDefaults 兼容旧配置：保留顺序与旧删除、补齐新资产与阈值', () => {
  // 旧配置：用户把 USDCNH 排在最前、删除了旧资产 B00Y、自定义了 CL00Y 阈值
  const legacy = {
    enabled: true,
    pollIntervalSec: 30,
    dailyPctThreshold: 1.5,
    spikePctThreshold: 0.8,
    cooldownMin: 30,
    webhookEnabled: false,
    assets: [
      { id: 'USDCNH', secid: '133.USDCNH', name: '离岸人民币' },
      { id: 'CL00Y', secid: '102.CL00Y', name: 'WTI原油', dailyPctThreshold: 4.0 }
    ]
  };

  const merged = mergeMacroConfigWithDefaults(legacy);
  assert.equal(merged.assets[0].id, 'USDCNH');
  assert.equal(merged.assets[0].dailyPctThreshold, 0.3);
  assert.equal(merged.assets[0].spikePctThreshold, 0.15);
  assert.equal(merged.assets[0].alertEnabled, true);

  assert.equal(merged.assets[1].id, 'CL00Y');
  assert.equal(merged.assets[1].dailyPctThreshold, 4.0); // 保留用户自定义
  assert.equal(merged.assets[1].spikePctThreshold, 1.5); // 补齐默认

  // 旧资产 B00Y 未被强行复活
  assert.equal(merged.assets.some(a => a.id === 'B00Y'), false);

  // 联动第一批 6 个新资产已补齐到末尾
  const mergedIds = merged.assets.map(a => a.id);
  for (const id of LINKAGE_BATCH1_IDS) {
    assert.ok(mergedIds.includes(id), `应补齐新资产 ${id}`);
  }
  assert.equal(merged.assets.find(a => a.id === 'BTC').alertEnabled, false);
  assert.equal(merged.assets.find(a => a.id === 'US10Y').dailyBpThreshold, 8);

  // 已标记 linkageBatch1Seeded=true 后，用户删除 BTC 不会被再次补回
  const afterDelete = mergeMacroConfigWithDefaults({
    ...merged,
    linkageBatch1Seeded: true,
    assets: merged.assets.filter(a => a.id !== 'BTC')
  });
  assert.equal(afterDelete.assets.some(a => a.id === 'BTC'), false);

  // sanitizeMacroAsset 对自定义无默认资产仍保持可用
  const custom = sanitizeMacroAsset({ secid: '100.DJI', name: '道琼斯' });
  assert.equal(custom.id, 'DJI');
  assert.equal(custom.alertEnabled, true);
  assert.equal(custom.dailyPctThreshold, undefined);
});
