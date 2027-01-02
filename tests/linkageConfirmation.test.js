const test = require('node:test');
const assert = require('node:assert/strict');

const {
  DEFAULT_MACRO_CONFIG,
  CORE_LINKAGE_IDS,
  LINKAGE_CONFIRM_WINDOW_MS,
  LINKAGE_COMBO_COOLDOWN_MS,
  riskDirection,
  buildLinkageComboKey,
  evaluateLinkageConfirmation,
  mergeMacroConfigWithDefaults
} = require('../macroMonitor');

const BASE_NOW = Date.parse('2027-01-04T10:15:00+08:00');
const MIN = 60 * 1000;

function makeIncident(assetId, direction, offsetMs = 0, extra = {}) {
  return {
    id: `inc-${BASE_NOW + offsetMs}-${assetId}-daily_move`,
    assetId,
    direction,
    ruleType: 'daily_move',
    triggeredAt: new Date(BASE_NOW + offsetMs).toISOString(),
    ...extra
  };
}

// --- 1. 核心资产常量与配置默认兼容 ---

test('CORE_LINKAGE_IDS 与 linkageConfirmEnabled 配置兼容旧配置', () => {
  assert.deepEqual(CORE_LINKAGE_IDS, ['CN00Y', 'USDCNH', 'HSTECH', 'HSI', 'NQ', 'KS11', 'DXY', 'US10Y']);
  assert.equal(DEFAULT_MACRO_CONFIG.linkageConfirmEnabled, true);

  const legacyCfg = mergeMacroConfigWithDefaults({
    enabled: true,
    pollIntervalSec: 30,
    webhookEnabled: true
  });
  assert.equal(legacyCfg.linkageConfirmEnabled, true);

  const disabledCfg = mergeMacroConfigWithDefaults({
    enabled: true,
    linkageConfirmEnabled: false
  });
  assert.equal(disabledCfg.linkageConfirmEnabled, false);
});

// --- 2. 方向归一化（USDCNH 上行 + CN00Y 下行 = 同向 cold） ---

test('riskDirection 方向归一化与 USDCNH上行 + CN00Y下行 = 同向cold', () => {
  assert.equal(riskDirection('USDCNH', 'up'), 'cold');
  assert.equal(riskDirection('USDCNH', 1), 'cold');
  assert.equal(riskDirection('USDCNH', 'down'), 'warm');
  assert.equal(riskDirection('DXY', 'up'), 'cold');
  assert.equal(riskDirection('DXY', 'down'), 'warm');
  assert.equal(riskDirection('US10Y', 'up'), 'cold');
  assert.equal(riskDirection('US10Y', -1), 'warm');

  assert.equal(riskDirection('CN00Y', 'up'), 'warm');
  assert.equal(riskDirection('CN00Y', 'down'), 'cold');
  assert.equal(riskDirection('HSTECH', 'up'), 'warm');
  assert.equal(riskDirection('HSI', 'down'), 'cold');
  assert.equal(riskDirection('NQ', 'up'), 'warm');
  assert.equal(riskDirection('KS11', 'up'), 'warm');
  assert.equal(riskDirection('KOSPI', 'down'), 'cold');
  assert.equal(riskDirection('CN00Y', 0), null);

  const recent = [makeIncident('USDCNH', 'up', -5 * MIN)];
  const incoming = makeIncident('CN00Y', 'down', 0);
  const res = evaluateLinkageConfirmation(recent, incoming, BASE_NOW);
  assert.equal(res.confirmed, true);
  assert.equal(res.direction, 'cold');
  assert.deepEqual(res.combo, ['CN00Y', 'USDCNH']);
  assert.match(res.reason, /偏冷/);
});

// --- 3. 同向 2 资产确认 ---

test('同向 2 核心资产在 15 分钟窗口内确认', () => {
  const recent = [makeIncident('CN00Y', 'up', -10 * MIN)];
  const incoming = makeIncident('HSTECH', 'up', 0);
  const res = evaluateLinkageConfirmation(recent, incoming, BASE_NOW);

  assert.equal(res.confirmed, true);
  assert.equal(res.direction, 'warm');
  assert.deepEqual(res.combo, ['CN00Y', 'HSTECH']);
  assert.match(res.reason, /CN00Y/);
  assert.match(res.reason, /HSTECH/);
});

// --- 4. 反向不确认 ---

test('反向异动不确认（包含反向资产与汇率反向情形）', () => {
  const recent = [makeIncident('CN00Y', 'up', -5 * MIN)];
  const oppositeEquity = makeIncident('HSTECH', 'down', 0);
  const res1 = evaluateLinkageConfirmation(recent, oppositeEquity, BASE_NOW);
  assert.equal(res1.confirmed, false);
  assert.equal(res1.direction, 'cold');
  assert.deepEqual(res1.combo, ['HSTECH']);

  const oppositeFx = makeIncident('USDCNH', 'up', 0);
  const res2 = evaluateLinkageConfirmation(recent, oppositeFx, BASE_NOW);
  assert.equal(res2.confirmed, false);
  assert.equal(res2.direction, 'cold');
  assert.deepEqual(res2.combo, ['USDCNH']);
});

// --- 5. 单资产不确认（含同资产重复只计一次与超 15 分钟窗口） ---

test('单资产不确认、同一资产只计一次、超 15 分钟窗口不计', () => {
  const single = evaluateLinkageConfirmation([], makeIncident('CN00Y', 'up', 0), BASE_NOW);
  assert.equal(single.confirmed, false);
  assert.equal(single.direction, 'warm');
  assert.deepEqual(single.combo, ['CN00Y']);

  const dupSameAsset = evaluateLinkageConfirmation(
    [makeIncident('CN00Y', 'up', -4 * MIN, { ruleType: 'spike_15m' })],
    makeIncident('CN00Y', 'up', 0, { ruleType: 'daily_move' }),
    BASE_NOW
  );
  assert.equal(dupSameAsset.confirmed, false);
  assert.equal(dupSameAsset.direction, 'warm');
  assert.deepEqual(dupSameAsset.combo, ['CN00Y']);

  const expired = evaluateLinkageConfirmation(
    [makeIncident('HSTECH', 'up', -(LINKAGE_CONFIRM_WINDOW_MS + 1000))],
    makeIncident('CN00Y', 'up', 0),
    BASE_NOW
  );
  assert.equal(expired.confirmed, false);
  assert.equal(expired.direction, 'warm');
  assert.deepEqual(expired.combo, ['CN00Y']);
});

// --- 6. BTC 与非核心资产不计 ---

test('BTC、非核心资产与 breaking_news 不参与印证', () => {
  const btcRecent = evaluateLinkageConfirmation(
    [makeIncident('BTC', 'up', -2 * MIN)],
    makeIncident('CN00Y', 'up', 0),
    BASE_NOW
  );
  assert.equal(btcRecent.confirmed, false);
  assert.deepEqual(btcRecent.combo, ['CN00Y']);

  const btcIncoming = evaluateLinkageConfirmation(
    [makeIncident('CN00Y', 'up', -2 * MIN)],
    makeIncident('BTC', 'up', 0),
    BASE_NOW
  );
  assert.equal(btcIncoming.confirmed, false);
  assert.equal(btcIncoming.direction, null);
  assert.deepEqual(btcIncoming.combo, []);

  const nonCore = evaluateLinkageConfirmation(
    [makeIncident('CL00Y', 'up', -2 * MIN)],
    makeIncident('CN00Y', 'up', 0),
    BASE_NOW
  );
  assert.equal(nonCore.confirmed, false);
  assert.deepEqual(nonCore.combo, ['CN00Y']);

  const news = evaluateLinkageConfirmation(
    [makeIncident('CN00Y', 'up', -2 * MIN)],
    makeIncident('NEWS', 'up', 0, { ruleType: 'breaking_news' }),
    BASE_NOW
  );
  assert.equal(news.confirmed, false);
  assert.equal(news.direction, null);
  assert.deepEqual(news.combo, []);
});

// --- 7. 冷却内不重复（可注入 options.lastComboAt） ---

test('同组合 60 分钟冷却内不重复确认，冷却过后恢复确认', () => {
  const recent = [makeIncident('CN00Y', 'up', -5 * MIN)];
  const incoming = makeIncident('HSTECH', 'up', 0);
  const comboKey = buildLinkageComboKey('warm', ['HSTECH', 'CN00Y']);
  assert.equal(comboKey, 'warm:CN00Y+HSTECH');

  const inCooldownObj = evaluateLinkageConfirmation(recent, incoming, BASE_NOW, {
    lastComboAt: { [comboKey]: BASE_NOW - 30 * MIN }
  });
  assert.equal(inCooldownObj.confirmed, false);
  assert.equal(inCooldownObj.direction, 'warm');
  assert.deepEqual(inCooldownObj.combo, ['CN00Y', 'HSTECH']);
  assert.match(inCooldownObj.reason, /冷却/);

  const inCooldownMap = evaluateLinkageConfirmation(recent, incoming, BASE_NOW, {
    lastComboAt: new Map([[comboKey, BASE_NOW - (LINKAGE_COMBO_COOLDOWN_MS - 1000)]])
  });
  assert.equal(inCooldownMap.confirmed, false);
  assert.match(inCooldownMap.reason, /冷却/);

  const afterCooldown = evaluateLinkageConfirmation(recent, incoming, BASE_NOW, {
    lastComboAt: { [comboKey]: BASE_NOW - LINKAGE_COMBO_COOLDOWN_MS }
  });
  assert.equal(afterCooldown.confirmed, true);
  assert.equal(afterCooldown.direction, 'warm');
  assert.deepEqual(afterCooldown.combo, ['CN00Y', 'HSTECH']);
});
