'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  REGIME_WEIGHTS,
  REGIME_THRESHOLDS,
  REGIME_DISCLAIMER,
  computeRegimeThermometer,
  buildRegimeThermometer
} = require('../regimeEngine');
const {
  buildLimitUpPayload,
  classifySentiment
} = require('../limitUpEngine');

test('导出常量与免责声明符合口径', () => {
  assert.deepEqual(REGIME_WEIGHTS, { breadth: 0.5, limit: 0.3, zb: 0.2 });
  assert.equal(REGIME_THRESHOLDS.strong, 65);
  assert.equal(REGIME_THRESHOLDS.range, 35);
  assert.match(REGIME_DISCLAIMER, /描述性/);
  assert.match(REGIME_DISCLAIMER, /不自动调整仓位/);
  assert.match(REGIME_DISCLAIMER, /9\.8%/);
  assert.match(REGIME_DISCLAIMER, /申万/);
});

test('三锚点手算核验（主升 / 冰点 / 震荡）', () => {
  // 主升例：upRatio 65% + zt60/dt5 + zbRate20
  // ratioScore = 60/65*100 = 92.307692..., scaleScore = 100
  // limitScore = 0.6*92.307692... + 0.4*100 = 95.384615...
  // total = 65*0.5 + 95.384615...*0.3 + 80*0.2 = 77.115384... -> 77.1
  // 注：简报口算把 limitScore 约作 95 得 77.0，精确按公式计算为 77.1。
  const strong = computeRegimeThermometer(
    {
      breadth: { total: 1000, up: 650, flat: 0, down: 350, limitUp: 60, limitDown: 5 },
      limitUp: { source: 'eastmoney', summary: { ztCount: 60, zbCount: 15, zbRate: 20 } }
    },
    { asOf: '2027-01-02T07:00:00.000Z' }
  );
  assert.equal(strong.status, 'ok');
  assert.equal(strong.temperature, 77.1);
  assert.equal(strong.regime, 'strong');
  assert.equal(strong.label, '主升');
  assert.deepEqual(strong.missing, []);
  assert.equal(strong.components.breadth.upRatioPct, 65);
  assert.equal(strong.components.breadth.score, 65);
  assert.equal(strong.components.limit.ztCount, 60);
  assert.equal(strong.components.limit.dtCountApprox, 5);
  assert.equal(strong.components.limit.scaleScore, 100);
  assert.equal(strong.components.limit.ratioScore, 92.3);
  assert.equal(strong.components.limit.score, 95.4);
  assert.equal(strong.components.zb.score, 80);
  assert.equal(strong.sources.breadth, 'shenwan_tencent');
  assert.equal(strong.sources.limitUp, 'eastmoney');
  assert.equal(strong.asOf, '2027-01-02T07:00:00.000Z');
  assert.ok(strong.reasons.some(r => r.includes('近似')));
  assert.ok(strong.reasons.some(r => r.includes('65.0%')));
  assert.ok(strong.reasons.some(r => r.includes('20.0%')));

  // 冰点例：upRatio 15% + zt8/dt60 + zbRate50
  // ratioScore = 8/68*100 = 11.764705..., scaleScore = 8/60*100 = 13.333333...
  // limitScore = 12.392156..., total = 15*0.5 + 12.392156...*0.3 + 50*0.2 = 21.217647... -> 21.2
  const ice = computeRegimeThermometer({
    breadth: { total: 1000, up: 150, flat: 0, down: 850, limitUp: 8, limitDown: 60 },
    limitUp: { source: 'eastmoney', summary: { ztCount: 8, zbCount: 8, zbRate: 50 } }
  });
  assert.equal(ice.status, 'ok');
  assert.equal(ice.temperature, 21.2);
  assert.equal(ice.regime, 'ice');
  assert.equal(ice.label, '冰点');
  assert.match(ice.hint, /不自动调整仓位/);
  assert.doesNotMatch(ice.hint, /\d+%|买入|卖出|加仓|减仓/);

  // 震荡例：upRatio 50% + zt35/dt15 + zbRate35
  // ratioScore = 35/50*100 = 70, scaleScore = 35/60*100 = 58.333333...
  // limitScore = 65.333333..., total = 50*0.5 + 65.333333...*0.3 + 65*0.2 = 57.6
  const range = computeRegimeThermometer({
    breadth: { total: 1000, up: 500, flat: 0, down: 500, limitUp: 35, limitDown: 15 },
    limitUp: { source: 'eastmoney', summary: { ztCount: 35, zbCount: 19, zbRate: 35 } }
  });
  assert.equal(range.status, 'ok');
  assert.equal(range.temperature, 57.6);
  assert.equal(range.regime, 'range');
  assert.equal(range.label, '震荡');
});

test('边界值：恰 65.0 为主升，恰 35.0 为震荡，64.9 震荡，34.9 冰点', () => {
  // 缺失 limit（dt=null），用广度 + 炸板重归一精准构造边界温度
  const at65 = computeRegimeThermometer({
    breadth: { total: 1000, up: 650, flat: 0, down: 350, limitUp: 20, limitDown: null },
    limitUp: { source: 'eastmoney', summary: { ztCount: 20, zbCount: 10, zbRate: 35 } }
  });
  assert.equal(at65.status, 'ok');
  assert.equal(at65.temperature, 65.0);
  assert.equal(at65.regime, 'strong');
  assert.equal(at65.label, '主升');

  const at649 = computeRegimeThermometer({
    breadth: { total: 1000, up: 649, flat: 0, down: 351, limitUp: 20, limitDown: null },
    limitUp: { source: 'eastmoney', summary: { ztCount: 20, zbCount: 10, zbRate: 35.1 } }
  });
  assert.equal(at649.status, 'ok');
  assert.equal(at649.temperature, 64.9);
  assert.equal(at649.regime, 'range');
  assert.equal(at649.label, '震荡');

  const at35 = computeRegimeThermometer({
    breadth: { total: 1000, up: 350, flat: 0, down: 650, limitUp: 10, limitDown: null },
    limitUp: { source: 'eastmoney', summary: { ztCount: 10, zbCount: 18, zbRate: 65 } }
  });
  assert.equal(at35.status, 'ok');
  assert.equal(at35.temperature, 35.0);
  assert.equal(at35.regime, 'range');
  assert.equal(at35.label, '震荡');

  const at349 = computeRegimeThermometer({
    breadth: { total: 1000, up: 349, flat: 0, down: 651, limitUp: 10, limitDown: null },
    limitUp: { source: 'eastmoney', summary: { ztCount: 10, zbCount: 18, zbRate: 65.1 } }
  });
  assert.equal(at349.status, 'ok');
  assert.equal(at349.temperature, 34.9);
  assert.equal(at349.regime, 'ice');
  assert.equal(at349.label, '冰点');
});

test('广度缺失或仅广度有效时必须返回 no_data（绝不编造温度）', () => {
  const noBreadth = computeRegimeThermometer({
    breadth: null,
    limitUp: { source: 'eastmoney', summary: { ztCount: 60, zbCount: 10, zbRate: 14.3 } }
  });
  assert.equal(noBreadth.status, 'no_data');
  assert.equal(noBreadth.temperature, null);
  assert.equal(noBreadth.regime, null);
  assert.equal(noBreadth.label, null);
  assert.ok(noBreadth.missing.includes('breadth'));
  assert.ok(noBreadth.missing.includes('limit'));

  // 股池 no_data 时仅广度有效，且绝不以广度 limitUp 冒充 ztCount
  const onlyBreadth = computeRegimeThermometer({
    breadth: { total: 1000, up: 600, flat: 50, down: 350, limitUp: 55, limitDown: 5 },
    limitUp: { source: 'no_data', summary: { ztCount: null, zbCount: null, zbRate: null } }
  });
  assert.equal(onlyBreadth.status, 'no_data');
  assert.equal(onlyBreadth.temperature, null);
  assert.equal(onlyBreadth.regime, null);
  assert.equal(onlyBreadth.label, null);
  assert.deepEqual(onlyBreadth.missing, ['limit', 'zb']);
  assert.equal(onlyBreadth.components.limit.ztCount, null);
  assert.ok(onlyBreadth.reasons.some(r => r.includes('55') && r.includes('不计入')));
});

test('缺炸板按剩余权重重归一并明示 missing', () => {
  // breadth=60 (w=0.5), limit: zt=60, dt=40 -> ratio=60, scale=100 -> limitScore=76 (w=0.3)
  // renormalized: (60*0.5 + 76*0.3) / 0.8 = 52.8 / 0.8 = 66.0
  const res = computeRegimeThermometer({
    breadth: { total: 1000, up: 600, flat: 0, down: 400, limitUp: 60, limitDown: 40 },
    limitUp: { source: 'eastmoney', summary: { ztCount: 60, zbCount: null, zbRate: null } }
  });
  assert.equal(res.status, 'ok');
  assert.equal(res.temperature, 66.0);
  assert.equal(res.regime, 'strong');
  assert.deepEqual(res.missing, ['zb']);
  assert.deepEqual(res.weights.effective, { breadth: 0.625, limit: 0.375, zb: 0 });
  assert.ok(res.reasons.some(r => r.includes('重归一')));
});

test('zt+dt=0 与 zt+zb=0 边界', () => {
  // zt=0, dt=0, zb=5, zbRate=100 -> limit 缺失, zb 有效
  const zeroLimit = computeRegimeThermometer({
    breadth: { total: 500, up: 250, flat: 100, down: 150, limitUp: 0, limitDown: 0 },
    limitUp: { source: 'eastmoney', summary: { ztCount: 0, zbCount: 5, zbRate: 100 } }
  });
  assert.equal(zeroLimit.components.limit.status, 'no_data');
  assert.equal(zeroLimit.components.zb.status, 'ok');
  assert.equal(zeroLimit.status, 'ok');
  assert.deepEqual(zeroLimit.missing, ['limit']);

  // zt=0, zb=0, zbRate=0 -> zt+zb=0 时 zbRate 无定义，不以 0% 炸板冒充强势
  const zeroAttempts = computeRegimeThermometer({
    breadth: { total: 500, up: 250, flat: 100, down: 150, limitUp: 0, limitDown: 10 },
    limitUp: { source: 'eastmoney', summary: { ztCount: 0, zbCount: 0, zbRate: 0 } }
  });
  assert.equal(zeroAttempts.components.zb.status, 'no_data');
  assert.equal(zeroAttempts.components.limit.status, 'ok');
  assert.deepEqual(zeroAttempts.missing, ['zb']);
  assert.ok(zeroAttempts.components.zb.reason.includes('均为 0'));
});

test('zbRate 畸形/越界视为缺失，不抛错', () => {
  for (const badRate of [NaN, Infinity, -Infinity, null, undefined, '', true, -1, 100.1, 'abc']) {
    const res = computeRegimeThermometer({
      breadth: { total: 1000, up: 500, flat: 0, down: 500, limitUp: 20, limitDown: 10 },
      limitUp: { source: 'eastmoney', summary: { ztCount: 20, zbCount: 5, zbRate: badRate } }
    });
    assert.equal(res.components.zb.status, 'no_data');
    assert.ok(res.missing.includes('zb'));
    assert.equal(res.status, 'ok');
  }
});

test('breadth 畸形字段不抛错并返回 no_data', () => {
  const badInputs = [
    undefined,
    null,
    { breadth: null, limitUp: null },
    { breadth: 'oops', limitUp: 123 },
    { breadth: [], limitUp: [] },
    { breadth: { up: NaN, down: 10 }, limitUp: null },
    { breadth: { up: -5, down: 10 }, limitUp: null },
    { breadth: { up: 0, down: 0 }, limitUp: null },
    { breadth: { up: '', down: 'x' }, limitUp: null },
    { breadth: { source: 'sim', up: 600, down: 400, limitDown: 5 }, limitUp: { source: 'eastmoney', summary: { ztCount: 50, zbCount: 10, zbRate: 16.7 } } }
  ];
  for (const input of badInputs) {
    const res = computeRegimeThermometer(input);
    assert.equal(res.status, 'no_data');
    assert.equal(res.temperature, null);
    assert.equal(res.regime, null);
    assert.equal(res.label, null);
  }
});

test('buildRegimeThermometer 注入 fake deps：单源失败隔离 + 缺失 deps 不联网', async () => {
  // 无 deps：不联网，直接 no_data
  const noDeps = await buildRegimeThermometer();
  assert.equal(noDeps.status, 'no_data');
  assert.equal(noDeps.temperature, null);
  assert.equal(noDeps.sources.breadth, 'no_data');
  assert.equal(noDeps.sources.limitUp, 'no_data');

  // 单源失败隔离：limitUp 抛错，breadth 正常 -> 不抛错，返回 no_data 并记录异常原因
  const limitFailed = await buildRegimeThermometer({
    fetchBreadth: async () => ({ total: 1000, up: 600, flat: 0, down: 400, limitUp: 50, limitDown: 5 }),
    fetchLimitUp: async () => { throw new Error('upstream timeout'); },
    now: '2027-01-02T08:00:00.000Z'
  });
  assert.equal(limitFailed.status, 'no_data');
  assert.equal(limitFailed.asOf, '2027-01-02T08:00:00.000Z');
  assert.ok(limitFailed.reasons.some(r => r.includes('upstream timeout')));

  // 双源成功
  const ok = await buildRegimeThermometer({
    fetchBreadth: async () => ({ total: 1000, up: 500, flat: 0, down: 500, limitUp: 35, limitDown: 15 }),
    fetchLimitUp: async () => ({ source: 'eastmoney', summary: { ztCount: 35, zbCount: 19, zbRate: 35 } }),
    now: () => new Date('2027-01-02T08:30:00.000Z')
  });
  assert.equal(ok.status, 'ok');
  assert.equal(ok.temperature, 57.6);
  assert.equal(ok.regime, 'range');
  assert.equal(ok.asOf, '2027-01-02T08:30:00.000Z');
});

test('limitUpEngine.buildLimitUpPayload 诚实性：两池缺失 no_data / 单池缺失 null / 真零 zbRate=null / 正常路径', () => {
  // 两池都取不到且无缓存 -> no_data，计数全 null
  const emptyNoData = buildLimitUpPayload({
    ztData: null,
    zbData: null,
    dateStr: '20270102',
    nowIso: '2027-01-02T08:00:00.000Z'
  });
  assert.equal(emptyNoData.source, 'no_data');
  assert.equal(emptyNoData.date, '2027-01-02');
  assert.equal(emptyNoData.summary.ztCount, null);
  assert.equal(emptyNoData.summary.zbCount, null);
  assert.equal(emptyNoData.summary.zbRate, null);
  assert.equal(emptyNoData.summary.maxStreak, null);
  assert.equal(emptyNoData.summary.lianbanCount, null);
  assert.equal(emptyNoData.summary.sentimentLevel, 'no_data');
  assert.equal(emptyNoData.summary.sentimentLabel, '数据缺失');
  assert.deepEqual(emptyNoData.tiers, []);
  assert.deepEqual(emptyNoData.zbStocks, []);

  // 仅 zt 池成功，zb 池缺失 -> zbCount=null, zbRate=null
  const onlyZt = buildLimitUpPayload({
    ztData: { qdate: '20270102', tc: 10, pool: [{ c: '600519', m: 1, n: '贵州茅台', p: 1500000, zdp: 10, lbc: 2, fbt: 93000, lbt: 93000, fund: 1e8, zbc: 0, hybk: '白酒' }] },
    zbData: null,
    dateStr: '20270102'
  });
  assert.equal(onlyZt.source, 'eastmoney');
  assert.deepEqual(onlyZt.missingPools, ['zb']);
  assert.equal(onlyZt.summary.ztCount, 10);
  assert.equal(onlyZt.summary.zbCount, null);
  assert.equal(onlyZt.summary.zbRate, null);
  assert.equal(onlyZt.summary.maxStreak, 2);
  assert.equal(onlyZt.summary.lianbanCount, 1);
  assert.equal(onlyZt.summary.sentimentLevel, 'no_data');

  // 仅 zb 池成功，zt 池缺失 -> ztCount/maxStreak/lianbanCount/zbRate 全 null
  const onlyZb = buildLimitUpPayload({
    ztData: null,
    zbData: { qdate: '20270102', tc: 5, pool: [{ c: '000001', m: 0, n: '平安银行', p: 11000, zdp: 5.5, fbt: 94500, zbc: 1, hybk: '银行' }] },
    dateStr: '20270102'
  });
  assert.equal(onlyZb.source, 'eastmoney');
  assert.deepEqual(onlyZb.missingPools, ['zt']);
  assert.equal(onlyZb.summary.ztCount, null);
  assert.equal(onlyZb.summary.zbCount, 5);
  assert.equal(onlyZb.summary.zbRate, null);
  assert.equal(onlyZb.summary.maxStreak, null);
  assert.equal(onlyZb.summary.lianbanCount, null);
  assert.equal(onlyZb.summary.sentimentLevel, 'no_data');

  // 两池都成功但真为 0（休市/盘前）-> zbRate=null，不误作 0% 炸板
  const trueZero = buildLimitUpPayload({
    ztData: { qdate: '20270102', tc: 0, pool: [] },
    zbData: { qdate: '20270102', tc: 0, pool: [] },
    dateStr: '20270102'
  });
  assert.equal(trueZero.source, 'eastmoney');
  assert.equal(trueZero.summary.ztCount, 0);
  assert.equal(trueZero.summary.zbCount, 0);
  assert.equal(trueZero.summary.zbRate, null);
  assert.equal(trueZero.summary.sentimentLabel, '暂无涨停');

  // 正常路径
  const normal = buildLimitUpPayload({
    ztData: { qdate: '20270102', tc: 60, pool: [{ c: '600519', m: 1, n: '贵州茅台', p: 1500000, zdp: 10, lbc: 3, fbt: 93000, lbt: 93000, fund: 1e8, zbc: 0, hybk: '白酒' }] },
    zbData: { qdate: '20270102', tc: 15, pool: [{ c: '000001', m: 0, n: '平安银行', p: 11000, zdp: 5.5, fbt: 94500, zbc: 1, hybk: '银行' }] },
    dateStr: '20270102'
  });
  assert.equal(normal.source, 'eastmoney');
  assert.equal(normal.missingPools, undefined);
  assert.equal(normal.summary.ztCount, 60);
  assert.equal(normal.summary.zbCount, 15);
  assert.equal(normal.summary.zbRate, 20);
  assert.equal(normal.summary.sentimentLevel, 'hot');
  assert.equal(normal.tiers.length, 1);
  assert.equal(normal.zbStocks.length, 1);

  assert.equal(classifySentiment(null, 0, null, 0).level, 'no_data');
  assert.equal(classifySentiment(10, 2, null, 2).level, 'no_data');
});
