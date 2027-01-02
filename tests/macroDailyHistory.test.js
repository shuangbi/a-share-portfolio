'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { DATA_DIR_ENV, DataSafetyError, listBackups, listQuarantinedFiles } = require('../dataSafety');
const {
  SOURCE_COOLDOWN_MS,
  recordSourceFailure,
  isSourceCoolingDown,
  resetSourceDiagnosticsForTests
} = require('../datasourceDiagnostics');
const {
  DEFAULT_HISTORY_ASSETS,
  MIN_BACKFILL_GAP_MS,
  MIN_BACKFILL_COOLDOWN_MS,
  YAHOO_DAILY_SYMBOL_MAP,
  TENCENT_DAILY_SYMBOL_MAP,
  getMacroDailyHistoryFile,
  clampBackfillGapMs,
  clampBackfillCooldownMs,
  readMacroDailyHistoryStore,
  writeMacroDailyHistoryStore,
  resolveSnapshotMetaForAsset,
  upsertAssetRecord,
  detectHistoryGaps,
  recordDailySnapshotsFromQuotes,
  parseYahooDailyChart,
  parseTencentDailyKline,
  parseSinaGlobalFuturesDailyKLine,
  parseSinaForexDailyKLine,
  parseEastmoneyDailyKline,
  getProviderOrderForAsset,
  getBackfillRequestDays,
  getBackfillMinSufficientBars,
  mergeDailyBars,
  backfillMacroDailyHistory,
  validateDailyHistoryQuery,
  queryMacroDailyHistory,
  resetMacroDailyHistoryStateForTests
} = require('../macroDailyHistory');

async function withTempDataDir(fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashare-macro-daily-'));
  const prev = process.env[DATA_DIR_ENV];
  process.env[DATA_DIR_ENV] = tmpDir;
  resetMacroDailyHistoryStateForTests();
  try {
    return await fn(tmpDir);
  } finally {
    resetMacroDailyHistoryStateForTests();
    if (prev === undefined) delete process.env[DATA_DIR_ENV];
    else process.env[DATA_DIR_ENV] = prev;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function makeResponse({ status = 200, json = null, text = '' } = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => json,
    text: async () => text
  };
}

function findTmpFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(f => f.includes('.tmp'));
}

// --- 1. 16 资产清单与落盘格式 / 原子写 / 损坏隔离 ---

test('DEFAULT_HISTORY_ASSETS 包含 15 个默认宏观资产 + VIX 共 16 项', () => {
  assert.equal(DEFAULT_HISTORY_ASSETS.length, 16);
  const ids = new Set(DEFAULT_HISTORY_ASSETS.map(a => a.id));
  for (const expected of [
    'NDX', 'SPX', 'CN00Y', 'HSTECH', 'CL00Y', 'B00Y', 'GC00Y', 'USDCNH',
    'DXY', 'US10Y', 'NQ', 'HSI', 'HG', 'BTC', 'KS11', 'VIX'
  ]) {
    assert.ok(ids.has(expected), `应包含 ${expected}`);
  }
});

test('原子写落盘格式正确、无 tmp 残留且二次写入生成滚动备份', async () => {
  await withTempDataDir(tmpDir => {
    const filePath = getMacroDailyHistoryFile();
    assert.equal(filePath, path.join(tmpDir, 'macro-daily-history.json'));

    const res1 = recordDailySnapshotsFromQuotes(
      [{ id: 'CN00Y', price: 12800, prevClose: 12700, changePct: 0.79, source: 'sina' }],
      { now: new Date('2027-01-04T15:10:00+08:00'), calendarOverrides: {} }
    );
    assert.equal(res1.dirty, true);
    assert.equal(res1.results.CN00Y.status, 'inserted');
    assert.ok(fs.existsSync(filePath));
    assert.deepEqual(findTmpFiles(tmpDir), []);

    const stored = readMacroDailyHistoryStore();
    assert.equal(stored.version, 1);
    assert.ok(stored.updatedAt);
    const rec = stored.records.CN00Y[0];
    assert.equal(rec.assetId, 'CN00Y');
    assert.equal(rec.date, '2027-01-04');
    assert.equal(rec.close, 12800);
    assert.equal(rec.prevClose, 12700);
    assert.equal(rec.changePct, 0.79);
    assert.equal(rec.source, 'sina');
    assert.ok(rec.recordedAt);
    assert.equal(rec.kind, 'close');
    assert.equal(rec.timezone, 'Asia/Shanghai');
    assert.equal(rec.dateBasis, 'beijing_date');
    assert.equal(rec.stale, false);

    // 二次写入触发备份
    writeMacroDailyHistoryStore(stored, new Date('2027-01-04T15:20:00+08:00'));
    assert.ok(listBackups(filePath).length >= 1);
    assert.deepEqual(findTmpFiles(tmpDir), []);
  });
});

test('损坏的 macro-daily-history.json 会被隔离并抛错，绝不静默覆写丢历史', async () => {
  await withTempDataDir(tmpDir => {
    const filePath = getMacroDailyHistoryFile();
    fs.writeFileSync(filePath, '{corrupted json', 'utf8');
    const origError = console.error;
    console.error = () => {};
    try {
      assert.throws(
        () => readMacroDailyHistoryStore(),
        err => err instanceof DataSafetyError && err.dataCorrupt === true && Boolean(err.quarantinedPath)
      );
      assert.equal(listQuarantinedFiles(filePath).length, 1);
    } finally {
      console.error = origError;
    }
  });
});

// --- 2. 去重与覆盖规则 ---

test('同 asset+date 去重：真实收盘覆盖盘中快照并标注；盘中不覆盖收盘；拒收 stale/sim/no_data', () => {
  const intraday = {
    assetId: 'NDX',
    date: '2027-01-04',
    close: 24900,
    prevClose: 24800,
    changePct: 0.4,
    source: 'yahoo',
    recordedAt: '2027-01-04T18:00:00.000Z',
    kind: 'intraday'
  };
  const step1 = upsertAssetRecord([], intraday);
  assert.equal(step1.action, 'inserted');
  assert.equal(step1.records.length, 1);
  assert.equal(step1.records[0].kind, 'intraday');

  // 后到真实收盘覆盖盘中快照并显式标注
  const realClose = {
    assetId: 'NDX',
    date: '2027-01-04',
    close: 25048,
    prevClose: 24800,
    changePct: 1.0,
    source: 'yahoo',
    recordedAt: '2027-01-04T21:20:00.000Z',
    kind: 'close'
  };
  const step2 = upsertAssetRecord(step1.records, realClose);
  assert.equal(step2.action, 'overwrote_intraday');
  assert.equal(step2.records.length, 1);
  assert.equal(step2.records[0].close, 25048);
  assert.equal(step2.records[0].kind, 'close');
  assert.equal(step2.records[0].overwroteIntraday, true);
  assert.equal(step2.records[0].replacedKind, 'intraday');

  // 后续盘中快照不得覆盖真实收盘
  const lateIntraday = { ...intraday, close: 24100, recordedAt: '2027-01-04T22:00:00.000Z' };
  const step3 = upsertAssetRecord(step2.records, lateIntraday);
  assert.equal(step3.action, 'kept_close');
  assert.equal(step3.records[0].close, 25048);

  // stale 不得覆盖 fresh
  const staleRec = { ...realClose, close: 20000, stale: true };
  const step4 = upsertAssetRecord(step2.records, staleRec);
  assert.equal(step4.action, 'kept_fresh');
  assert.equal(step4.records[0].close, 25048);

  // sim / no_data / 非正价被拒收
  assert.equal(upsertAssetRecord([], { ...realClose, source: 'sim' }).action, 'rejected_invalid');
  assert.equal(upsertAssetRecord([], { ...realClose, source: 'no_data' }).action, 'rejected_invalid');
  assert.equal(upsertAssetRecord([], { ...realClose, close: 0 }).action, 'rejected_invalid');
  assert.equal(upsertAssetRecord([], { ...realClose, close: -10 }).action, 'rejected_invalid');

  // 回补模式遇到已有非 stale close 不覆盖，仅补齐缺失字段
  const noPrev = upsertAssetRecord([], {
    assetId: 'SPX',
    date: '2027-01-04',
    close: 6000,
    prevClose: null,
    changePct: null,
    source: 'yahoo',
    kind: 'close'
  });
  const enriched = upsertAssetRecord(noPrev.records, {
    assetId: 'SPX',
    date: '2027-01-04',
    close: 5999,
    prevClose: 5940,
    changePct: 1.01,
    source: 'tencent',
    kind: 'close'
  }, { captureMode: 'backfill' });
  assert.equal(enriched.action, 'enriched_existing');
  assert.equal(enriched.records[0].close, 6000, '应保留原真实收盘价');
  assert.equal(enriched.records[0].prevClose, 5940, '应补齐缺失的 prevClose');
  assert.equal(enriched.records[0].changePct, 1.01);
});

// --- 3. 交易日历与假期口径 + 全球资产时区/防重复价 ---

test('A股口径资产 CN00Y 在元旦/春节/补班周末不写新日线，交易日收盘正常写入', () => {
  const nonTradingDates = [
    { iso: '2027-01-01T15:10:00+08:00', expected: 'holiday', holidayName: '元旦' },
    { iso: '2027-02-05T15:10:00+08:00', expected: 'holiday', holidayName: '春节' },
    { iso: '2027-02-14T15:10:00+08:00', expected: 'weekend', holidayName: null },
    { iso: '2027-10-09T15:10:00+08:00', expected: 'weekend', holidayName: null }
  ];
  for (const tc of nonTradingDates) {
    const meta = resolveSnapshotMetaForAsset('CN00Y', new Date(tc.iso), {});
    assert.equal(meta.shouldWrite, false, `${tc.iso} 不应写新日线`);
    assert.equal(meta.status, tc.expected);
    assert.equal(meta.holidayName, tc.holidayName);
  }

  const tradingPreClose = resolveSnapshotMetaForAsset('CN00Y', new Date('2027-01-04T14:30:00+08:00'), {});
  assert.equal(tradingPreClose.shouldWrite, true);
  assert.equal(tradingPreClose.kind, 'intraday');
  assert.equal(tradingPreClose.date, '2027-01-04');

  const tradingAfterClose = resolveSnapshotMetaForAsset('CN00Y', new Date('2027-01-04T15:05:00+08:00'), {});
  assert.equal(tradingAfterClose.shouldWrite, true);
  assert.equal(tradingAfterClose.kind, 'close');
  assert.equal(tradingAfterClose.date, '2027-01-04');
  assert.equal(tradingAfterClose.timezone, 'Asia/Shanghai');
  assert.equal(tradingAfterClose.dateBasis, 'beijing_date');
});

test('全球资产时区标注与假期重复价防护：不得把冻结昨收冒充新日线', async () => {
  // 美东 2027-01-04 16:30 EST (= 2027-01-04T21:30:00Z, 冬季 UTC-5) -> 美股已收盘
  const usAfterClose = resolveSnapshotMetaForAsset('NDX', new Date('2027-01-04T21:30:00Z'), {});
  assert.equal(usAfterClose.shouldWrite, true);
  assert.equal(usAfterClose.date, '2027-01-04');
  assert.equal(usAfterClose.kind, 'close');
  assert.equal(usAfterClose.timezone, 'America/New_York');
  assert.equal(usAfterClose.dateBasis, 'market_local_trade_date');

  // 美东周末 (2027-01-02 周六) -> 不写新行，标注回退最近完整交易日周五 2027-01-01
  const usWeekend = resolveSnapshotMetaForAsset('NDX', new Date('2027-01-02T15:00:00Z'), {});
  assert.equal(usWeekend.shouldWrite, false);
  assert.equal(usWeekend.status, 'weekend');
  assert.equal(usWeekend.date, '2027-01-01');

  // 假期重复价防护：2027-01-05 与 2027-01-04 的 close+prevClose 完全一致，拒收新日线
  await withTempDataDir(() => {
    const first = recordDailySnapshotsFromQuotes(
      [{ id: 'NDX', price: 25000, prevClose: 24900, changePct: 0.4, source: 'yahoo' }],
      { now: new Date('2027-01-04T21:30:00Z'), assets: [{ id: 'NDX' }] }
    );
    assert.equal(first.results.NDX.status, 'inserted');

    const dup = recordDailySnapshotsFromQuotes(
      [{ id: 'NDX', price: 25000, prevClose: 24900, changePct: 0.4, source: 'yahoo' }],
      { now: new Date('2027-01-05T21:30:00Z'), assets: [{ id: 'NDX' }] }
    );
    assert.equal(dup.dirty, false);
    assert.equal(dup.results.NDX.status, 'skipped_duplicate_prev_close');
    const store = readMacroDailyHistoryStore();
    assert.equal(store.records.NDX.length, 1);

    // 真实新价正常追加
    const fresh = recordDailySnapshotsFromQuotes(
      [{ id: 'NDX', price: 25125, prevClose: 25000, changePct: 0.5, source: 'yahoo' }],
      { now: new Date('2027-01-05T21:30:00Z'), assets: [{ id: 'NDX' }] }
    );
    assert.equal(fresh.results.NDX.status, 'inserted');
    assert.equal(readMacroDailyHistoryStore().records.NDX.length, 2);
  });
});

// --- 4. 回补解析纯函数 ---

test('parseYahooDailyChart 按市场时区转换日期、同日去重、过滤 null 并计算 prevClose/changePct', () => {
  const sample = {
    chart: {
      result: [{
        meta: { exchangeTimezoneName: 'America/New_York' },
        timestamp: [
          Date.parse('2026-12-30T21:00:00Z') / 1000,
          Date.parse('2026-12-31T20:00:00Z') / 1000,
          Date.parse('2026-12-31T21:00:00Z') / 1000, // 同日覆盖
          Date.parse('2027-01-01T21:00:00Z') / 1000  // null close 跳过
        ],
        indicators: {
          quote: [{ close: [20000, 20100, 20200, null] }]
        }
      }]
    }
  };
  const bars = parseYahooDailyChart(sample, 'NDX', { recordedAt: '2027-01-02T00:00:00.000Z' });
  assert.equal(bars.length, 2);
  assert.equal(bars[0].date, '2026-12-30');
  assert.equal(bars[0].close, 20000);
  assert.equal(bars[0].prevClose, null);
  assert.equal(bars[0].changePct, null);
  assert.equal(bars[1].date, '2026-12-31');
  assert.equal(bars[1].close, 20200);
  assert.equal(bars[1].prevClose, 20000);
  assert.equal(bars[1].changePct, 1);
  assert.equal(bars[1].source, 'yahoo');
});

test('parseTencentDailyKline / parseSinaGlobalFuturesDailyKLine / parseSinaForexDailyKLine / parseEastmoneyDailyKline', () => {
  const tq = parseTencentDailyKline({
    data: {
      hkHSTECH: {
        day: [
          ['2026-12-30', '4400', '4500', '4520', '4390', '100'],
          ['2026-12-31', '4500', '4590', '4600', '4480', '120']
        ]
      }
    }
  }, 'hkHSTECH', 'HSTECH');
  assert.equal(tq.length, 2);
  assert.equal(tq[1].source, 'tencent');
  assert.equal(tq[1].close, 4590);
  assert.equal(tq[1].prevClose, 4500);
  assert.equal(tq[1].changePct, 2);

  const sinaFut = parseSinaGlobalFuturesDailyKLine(
    '/*script*/var _x=([{date:"2026-12-30",open:"12700",close:"12800"},{date:"2026-12-31",open:"12810",close:"12928"}]);',
    'CN00Y'
  );
  assert.equal(sinaFut.length, 2);
  assert.equal(sinaFut[1].source, 'sina');
  assert.equal(sinaFut[1].close, 12928);
  assert.equal(sinaFut[1].changePct, 1);

  const sinaFx = parseSinaForexDailyKLine(
    'var _x=("2026-12-30,6.65,6.64,6.67,6.66|2026-12-31,6.66,6.65,6.68,6.67");',
    'USDCNH'
  );
  assert.equal(sinaFx.length, 2);
  assert.equal(sinaFx[1].source, 'sina');
  assert.equal(sinaFx[1].close, 6.67);
  assert.equal(sinaFx[1].prevClose, 6.66);

  const em = parseEastmoneyDailyKline({
    data: {
      klines: [
        '2026-12-30,100,102,103,99,500',
        '2026-12-31,102,104.04,105,101,600'
      ]
    }
  }, 'DXY');
  assert.equal(em.length, 2);
  assert.equal(em[1].source, 'eastmoney');
  assert.equal(em[1].changePct, 2);
});

// --- 5. 回补流程、降级顺序、缺口标注与间隔钳制 ---

test('东财 push2his 永不作为唯一/首选源，且钳制间隔与冷却下限', () => {
  for (const asset of DEFAULT_HISTORY_ASSETS) {
    const order = getProviderOrderForAsset(asset.id);
    assert.ok(order.length >= 1, `${asset.id} 应有回补源顺序`);
    assert.notEqual(order[0], 'eastmoney', `${asset.id} 首选不应是 eastmoney`);
  }
  assert.equal(clampBackfillGapMs(10), MIN_BACKFILL_GAP_MS);
  assert.equal(clampBackfillGapMs(1200), 1200);
  assert.equal(clampBackfillCooldownMs(1000), MIN_BACKFILL_COOLDOWN_MS);
  assert.equal(clampBackfillCooldownMs(60 * 60 * 1000), 60 * 60 * 1000);
});

test('backfillMacroDailyHistory 支持 mock 回补、缺口标注与全失败不写假数据', async () => {
  await withTempDataDir(async () => {
    const slept = [];
    const requestedUrls = [];
    const fakeNow = Date.parse('2027-01-04T16:00:00+08:00');
    const res = await backfillMacroDailyHistory({
      days: 5,
      force: true,
      useDiagnostics: false,
      gapMs: 10, // 应被钳制到 MIN_BACKFILL_GAP_MS
      nowFn: () => fakeNow,
      sleepFn: async ms => { slept.push(ms); },
      assets: [
        { id: 'NDX', secid: '100.NDX', name: '纳斯达克' },
        { id: 'CN00Y', secid: '104.CN00Y', name: '富时A50期指' }
      ],
      fetchFn: async url => {
        requestedUrls.push(url);
        if (url.includes('query1.finance.yahoo.com')) {
          return makeResponse({
            status: 200,
            json: {
              chart: {
                result: [{
                  meta: { exchangeTimezoneName: 'America/New_York' },
                  timestamp: [
                    Date.parse('2026-12-29T21:00:00Z') / 1000,
                    Date.parse('2026-12-30T21:00:00Z') / 1000,
                    Date.parse('2026-12-31T21:00:00Z') / 1000
                  ],
                  indicators: { quote: [{ close: [19900, 20000, 20200] }] }
                }]
              }
            }
          });
        }
        // CN00Y 新浪和东财均失败
        return makeResponse({ status: 502 });
      }
    });

    assert.equal(res.skipped, false);
    assert.ok(slept.every(ms => ms >= MIN_BACKFILL_GAP_MS), '请求间隔必须钳制 >= MIN_BACKFILL_GAP_MS');
    assert.ok(!requestedUrls.some(u => u.includes('push2his.eastmoney.com') && u.includes('100.NDX')), 'NDX 主源成功不应打东财');

    assert.equal(res.assets.NDX.source, 'yahoo');
    assert.equal(res.assets.NDX.addedCount, 3);
    assert.equal(res.assets.NDX.status, 'partial');
    assert.ok(res.assets.NDX.gapCount > 0, '未满5个工作日应标缺口');

    assert.equal(res.assets.CN00Y.status, 'failed');
    assert.equal(res.assets.CN00Y.source, 'no_data');
    assert.equal(res.assets.CN00Y.addedCount, 0);
    assert.deepEqual(res.assets.CN00Y.attemptedSources, ['sina', 'eastmoney']);
    assert.ok(res.assets.CN00Y.error.includes('502'));

    const store = readMacroDailyHistoryStore();
    assert.equal(store.records.NDX.length, 3);
    assert.equal(store.records.CN00Y, undefined, '失败不得写入假数据');
  });
});

test('HSTECH 去掉无效 Yahoo 映射，腾讯 hkHSTECH fqkline 为首选源', async () => {
  assert.equal(YAHOO_DAILY_SYMBOL_MAP.HSTECH, undefined, 'HSTECH 不得保留无效 ^HSTECH Yahoo 映射');
  assert.equal(TENCENT_DAILY_SYMBOL_MAP.HSTECH, 'hkHSTECH');
  assert.deepEqual(getProviderOrderForAsset('HSTECH'), ['tencent', 'eastmoney']);

  await withTempDataDir(async () => {
    const requestedUrls = [];
    const fakeNow = Date.parse('2027-01-04T09:00:00Z'); // HK 17:00
    const res = await backfillMacroDailyHistory({
      days: 2,
      force: true,
      useDiagnostics: false,
      providerOrderOverride: ['yahoo', 'tencent', 'eastmoney'],
      nowFn: () => fakeNow,
      sleepFn: async () => {},
      assets: [{ id: 'HSTECH', secid: '124.HSTECH', name: '恒生科技' }],
      fetchFn: async url => {
        requestedUrls.push(url);
        if (url.includes('query1.finance.yahoo.com')) {
          throw new Error('HSTECH 不应请求 Yahoo');
        }
        if (url.includes('web.ifzq.gtimg.cn') && url.includes('hkHSTECH')) {
          return makeResponse({
            status: 200,
            json: {
              data: {
                hkHSTECH: {
                  day: [
                    ['2027-01-01', '4400', '4500', '4520', '4390', '100'],
                    ['2027-01-04', '4500', '4590', '4600', '4480', '120']
                  ]
                }
              }
            }
          });
        }
        return makeResponse({ status: 502 });
      }
    });

    assert.equal(requestedUrls.length, 1);
    assert.ok(requestedUrls[0].includes('web.ifzq.gtimg.cn'));
    assert.ok(requestedUrls[0].includes('hkHSTECH'));
    assert.equal(res.assets.HSTECH.status, 'ok');
    assert.equal(res.assets.HSTECH.source, 'tencent');
    assert.equal(res.assets.HSTECH.addedCount, 2);
    assert.deepEqual(res.assets.HSTECH.attemptedSources, ['tencent']);
  });
});

test('USDCNH 新浪优先，且首源稀疏时继续尝试后续源合并去重并如实反映 source/attemptedSources', async () => {
  assert.deepEqual(getProviderOrderForAsset('USDCNH'), ['sina', 'yahoo', 'eastmoney']);
  assert.equal(getBackfillMinSufficientBars(60), 30);
  assert.equal(getBackfillMinSufficientBars(5), 3);
  assert.equal(getBackfillMinSufficientBars(2), 1);

  const makeWeekdaysEnding = (endDateStr, count) => {
    const dates = [];
    let dt = new Date(`${endDateStr}T12:00:00Z`);
    while (dates.length < count) {
      const wd = dt.getUTCDay();
      if (wd !== 0 && wd !== 6) {
        const y = dt.getUTCFullYear();
        const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
        const d = String(dt.getUTCDate()).padStart(2, '0');
        dates.push(`${y}-${m}-${d}`);
      }
      dt = new Date(dt.getTime() - 86400 * 1000);
    }
    return dates.reverse();
  };

  // 纯函数 mergeDailyBars：同日保留高优先级源、补齐缺失 prevClose/changePct
  const merged = mergeDailyBars(
    [{ assetId: 'USDCNH', date: '2027-01-04', close: 6.66, prevClose: null, changePct: null, source: 'yahoo', kind: 'close', stale: false }],
    [
      { assetId: 'USDCNH', date: '2027-01-01', close: 6.658, prevClose: null, changePct: null, source: 'sina', kind: 'close', stale: false },
      { assetId: 'USDCNH', date: '2027-01-04', close: 6.659, prevClose: 6.658, changePct: 0.02, source: 'sina', kind: 'close', stale: false }
    ]
  );
  assert.equal(merged.addedFromIncoming, 1);
  assert.equal(merged.bars.length, 2);
  assert.equal(merged.bars[1].source, 'yahoo');
  assert.equal(merged.bars[1].close, 6.66);
  assert.equal(merged.bars[1].prevClose, 6.658);
  assert.equal(merged.bars[1].changePct, 0.03);

  const origWarn = console.warn;
  console.warn = () => {};
  try {
    // 场景 1：首源 yahoo 仅返回 1 条（稀疏），自动补第二源 sina 满 60 条且不打 eastmoney
    await withTempDataDir(async () => {
      const requestedUrls = [];
      const fakeNow = Date.parse('2027-01-04T16:00:00+08:00');
      const dates60 = makeWeekdaysEnding('2027-01-04', 60);
      const sinaPayload = dates60
        .map((d, i) => {
          const p = (6.6 + i * 0.001).toFixed(4);
          return `${d},${p},${(6.59 + i * 0.001).toFixed(4)},${(6.61 + i * 0.001).toFixed(4)},${p}`;
        })
        .join('|');

      const res = await backfillMacroDailyHistory({
        days: 60,
        force: true,
        useDiagnostics: false,
        providerOrderOverride: ['yahoo', 'sina', 'eastmoney'],
        nowFn: () => fakeNow,
        sleepFn: async () => {},
        assets: [{ id: 'USDCNH', secid: '133.USDCNH', name: '离岸人民币' }],
        fetchFn: async url => {
          requestedUrls.push(url);
          if (url.includes('query1.finance.yahoo.com') && url.includes('CNH%3DX')) {
            return makeResponse({
              status: 200,
              json: {
                chart: {
                  result: [{
                    meta: { exchangeTimezoneName: 'Asia/Shanghai' },
                    timestamp: [Date.parse('2027-01-04T16:00:00+08:00') / 1000],
                    indicators: { quote: [{ close: [6.66] }] }
                  }]
                }
              }
            });
          }
          if (url.includes('vip.stock.finance.sina.com.cn') && url.includes('fx_susdcnh')) {
            return makeResponse({ status: 200, text: `var _x=("${sinaPayload}");` });
          }
          return makeResponse({ status: 502 });
        }
      });

      assert.equal(requestedUrls.length, 2, '首源稀疏应尝试第二源，达标后不再打 eastmoney');
      assert.ok(!requestedUrls.some(u => u.includes('push2his.eastmoney.com')));
      assert.deepEqual(res.assets.USDCNH.attemptedSources, ['yahoo', 'sina']);
      assert.equal(res.assets.USDCNH.source, 'yahoo+sina');
      assert.deepEqual(res.assets.USDCNH.sources, ['yahoo', 'sina']);
      assert.deepEqual(res.assets.USDCNH.sourceCounts, { yahoo: 1, sina: 60 });
      assert.equal(res.assets.USDCNH.fetchedCount, 60);
      assert.equal(res.assets.USDCNH.addedCount, 60);
      assert.equal(res.assets.USDCNH.gapCount, 0);
      assert.equal(res.assets.USDCNH.status, 'ok');

      const store = readMacroDailyHistoryStore();
      assert.equal(store.records.USDCNH.length, 60);
      const lastBar = store.records.USDCNH[59];
      assert.equal(lastBar.date, '2027-01-04');
      assert.equal(lastBar.source, 'yahoo');
      assert.equal(lastBar.close, 6.66);
      assert.equal(lastBar.prevClose, 6.658);
      assert.equal(lastBar.changePct, 0.03);
      assert.equal(store.records.USDCNH[0].source, 'sina');
    });

    // 场景 2：所有源耗尽仍低于目标，保留合并去重后的真实条数并标 partial
    await withTempDataDir(async () => {
      const fakeNow = Date.parse('2027-01-04T16:00:00+08:00');
      const res = await backfillMacroDailyHistory({
        days: 60,
        force: true,
        useDiagnostics: false,
        providerOrderOverride: ['yahoo', 'sina', 'eastmoney'],
        nowFn: () => fakeNow,
        sleepFn: async () => {},
        assets: [{ id: 'USDCNH', secid: '133.USDCNH', name: '离岸人民币' }],
        fetchFn: async url => {
          if (url.includes('query1.finance.yahoo.com')) {
            return makeResponse({
              status: 200,
              json: {
                chart: {
                  result: [{
                    meta: { exchangeTimezoneName: 'Asia/Shanghai' },
                    timestamp: [Date.parse('2027-01-04T16:00:00+08:00') / 1000],
                    indicators: { quote: [{ close: [6.66] }] }
                  }]
                }
              }
            });
          }
          if (url.includes('vip.stock.finance.sina.com.cn')) {
            return makeResponse({
              status: 200,
              text: 'var _x=("2027-01-01,6.65,6.64,6.66,6.65|2027-01-04,6.659,6.65,6.67,6.659");'
            });
          }
          return makeResponse({ status: 502 });
        }
      });

      assert.deepEqual(res.assets.USDCNH.attemptedSources, ['yahoo', 'sina', 'eastmoney']);
      assert.equal(res.assets.USDCNH.source, 'yahoo+sina');
      assert.deepEqual(res.assets.USDCNH.sources, ['yahoo', 'sina']);
      assert.deepEqual(res.assets.USDCNH.sourceCounts, { yahoo: 1, sina: 2 });
      assert.equal(res.assets.USDCNH.fetchedCount, 2);
      assert.equal(res.assets.USDCNH.addedCount, 2);
      assert.equal(res.assets.USDCNH.status, 'partial');
      assert.ok(res.assets.USDCNH.gapCount > 0);
      assert.ok(res.assets.USDCNH.error.includes('502'));

      const store = readMacroDailyHistoryStore();
      assert.equal(store.records.USDCNH.length, 2);
      assert.equal(store.records.USDCNH[1].source, 'yahoo');
      assert.equal(store.records.USDCNH[1].prevClose, 6.65);
    });

    // 场景 3：首源稀疏且第二源处于 cooling_down 时，Pass 2 等待冷却解除并补齐
    await withTempDataDir(async () => {
      resetSourceDiagnosticsForTests();
      let fakeNow = Date.parse('2027-01-04T16:00:00+08:00');
      const dates10 = makeWeekdaysEnding('2027-01-04', 10);
      const sinaPayload = dates10
        .map((d, i) => {
          const p = (6.65 + i * 0.001).toFixed(4);
          return `${d},${p},${p},${p},${p}`;
        })
        .join('|');
      recordSourceFailure('sina', new Error('Sina HTTP 502'), { httpStatus: 502, now: fakeNow });

      const res = await backfillMacroDailyHistory({
        days: 10,
        force: true,
        useDiagnostics: true,
        providerOrderOverride: ['yahoo', 'sina', 'eastmoney'],
        nowFn: () => fakeNow,
        sleepFn: async ms => { fakeNow += ms; },
        assets: [{ id: 'USDCNH', secid: '133.USDCNH', name: '离岸人民币' }],
        fetchFn: async url => {
          if (url.includes('query1.finance.yahoo.com')) {
            return makeResponse({
              status: 200,
              json: {
                chart: {
                  result: [{
                    meta: { exchangeTimezoneName: 'Asia/Shanghai' },
                    timestamp: [Date.parse('2027-01-04T16:00:00+08:00') / 1000],
                    indicators: { quote: [{ close: [6.66] }] }
                  }]
                }
              }
            });
          }
          if (url.includes('vip.stock.finance.sina.com.cn')) {
            return makeResponse({ status: 200, text: `var _x=("${sinaPayload}");` });
          }
          return makeResponse({ status: 502 });
        }
      });

      assert.deepEqual(res.assets.USDCNH.attemptedSources, ['yahoo', 'sina:cooling_down', 'eastmoney', 'sina:retry']);
      assert.equal(res.assets.USDCNH.source, 'yahoo+sina');
      assert.deepEqual(res.assets.USDCNH.sources, ['yahoo', 'sina']);
      assert.equal(res.assets.USDCNH.fetchedCount, 10);
      assert.equal(res.assets.USDCNH.addedCount, 10);
      assert.equal(res.assets.USDCNH.gapCount, 0);
      assert.equal(res.assets.USDCNH.status, 'ok');
      assert.equal(isSourceCoolingDown('sina', fakeNow), false);
    });
  } finally {
    resetSourceDiagnosticsForTests();
    console.warn = origWarn;
  }
});

test('backfillMacroDailyHistory 在全部源 cooling_down 时有界等待并重试成功，超预算则终止', async () => {
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    await withTempDataDir(async () => {
      resetSourceDiagnosticsForTests();
      let fakeNow = Date.parse('2027-01-04T16:00:00Z'); // NY 11:00 EST
      const slept = [];
      recordSourceFailure('yahoo', new Error('Yahoo HTTP 502'), { httpStatus: 502, now: fakeNow });
      recordSourceFailure('eastmoney', new Error('Eastmoney HTTP 502'), { httpStatus: 502, now: fakeNow });
      assert.equal(isSourceCoolingDown('yahoo', fakeNow), true);
      assert.equal(isSourceCoolingDown('eastmoney', fakeNow), true);

      const res = await backfillMacroDailyHistory({
        days: 2,
        force: true,
        useDiagnostics: true,
        nowFn: () => fakeNow,
        sleepFn: async ms => {
          slept.push(ms);
          fakeNow += ms;
        },
        assets: [{ id: 'US10Y', secid: '100.US10Y', name: '10Y美债收益率' }],
        fetchFn: async url => {
          if (url.includes('query1.finance.yahoo.com') && url.includes('%5ETNX')) {
            return makeResponse({
              status: 200,
              json: {
                chart: {
                  result: [{
                    meta: { exchangeTimezoneName: 'America/New_York' },
                    timestamp: [
                      Date.parse('2027-01-01T21:00:00Z') / 1000,
                      Date.parse('2027-01-04T21:00:00Z') / 1000
                    ],
                    indicators: { quote: [{ close: [4.25, 4.31] }] }
                  }]
                }
              }
            });
          }
          return makeResponse({ status: 502 });
        }
      });

      assert.equal(res.assets.US10Y.status, 'ok');
      assert.equal(res.assets.US10Y.source, 'yahoo');
      assert.equal(res.assets.US10Y.addedCount, 2);
      assert.deepEqual(res.assets.US10Y.attemptedSources, ['yahoo:cooling_down', 'eastmoney:cooling_down', 'yahoo:retry']);
      assert.ok(slept.some(ms => ms > SOURCE_COOLDOWN_MS), '应等待冷却期结束后再重试');
      assert.ok(res.totalCooldownWaitMs > SOURCE_COOLDOWN_MS && res.totalCooldownWaitMs <= 60 * 1000);
      assert.equal(isSourceCoolingDown('yahoo', fakeNow), false, '重试成功后应解除 cooling_down');
    });

    // 超出总等待预算时不无限等待，如实标记 failed
    await withTempDataDir(async () => {
      resetSourceDiagnosticsForTests();
      let fakeNow = Date.parse('2027-01-04T16:00:00Z');
      const slept = [];
      let fetchCalls = 0;
      recordSourceFailure('yahoo', new Error('Yahoo HTTP 502'), { httpStatus: 502, now: fakeNow });
      recordSourceFailure('eastmoney', new Error('Eastmoney HTTP 502'), { httpStatus: 502, now: fakeNow });

      const res = await backfillMacroDailyHistory({
        days: 2,
        force: true,
        useDiagnostics: true,
        cooldownRetryTotalWaitMs: 5000,
        nowFn: () => fakeNow,
        sleepFn: async ms => {
          slept.push(ms);
          fakeNow += ms;
        },
        assets: [{ id: 'US10Y', secid: '100.US10Y', name: '10Y美债收益率' }],
        fetchFn: async () => {
          fetchCalls += 1;
          return makeResponse({ status: 502 });
        }
      });

      assert.equal(fetchCalls, 0);
      assert.equal(slept.length, 0);
      assert.equal(res.totalCooldownWaitMs, 0);
      assert.equal(res.assets.US10Y.status, 'failed');
      assert.equal(res.assets.US10Y.source, 'no_data');
      assert.ok(res.assets.US10Y.error.includes('预算'));
    });
  } finally {
    resetSourceDiagnosticsForTests();
    console.warn = origWarn;
  }
});

test('BTC 等 7x24 资产回补请求窗口放大（60->90），仍截 60 条且自然日 gap=0', async () => {
  assert.equal(getBackfillRequestDays('BTC', 60), 90);
  assert.equal(getBackfillRequestDays('CL00Y', 60), 90);
  assert.equal(getBackfillRequestDays('NDX', 60), 60);
  assert.equal(getBackfillRequestDays('CN00Y', 60), 60);
  assert.equal(getBackfillRequestDays('BTC', 365), 365);

  await withTempDataDir(async () => {
    const requestedUrls = [];
    const fakeNow = Date.parse('2027-01-04T12:00:00Z');
    const timestamps = [];
    const closes = [];
    for (let i = 89; i >= 0; i--) {
      timestamps.push(Date.UTC(2027, 0, 4 - i, 12, 0, 0) / 1000);
      closes.push(90000 + (90 - i) * 10);
    }

    const res = await backfillMacroDailyHistory({
      days: 60,
      force: true,
      useDiagnostics: false,
      nowFn: () => fakeNow,
      sleepFn: async () => {},
      assets: [{ id: 'BTC', secid: 'yahoo.BTC-USD', name: '比特币' }],
      fetchFn: async url => {
        requestedUrls.push(url);
        return makeResponse({
          status: 200,
          json: {
            chart: {
              result: [{
                meta: { exchangeTimezoneName: 'UTC' },
                timestamp: timestamps,
                indicators: { quote: [{ close: closes }] }
              }]
            }
          }
        });
      }
    });

    assert.equal(requestedUrls.length, 1);
    assert.ok(requestedUrls[0].includes('BTC-USD'));
    assert.ok(requestedUrls[0].includes('range=6mo'), '90日请求窗口应使用 Yahoo range=6mo');
    assert.equal(res.assets.BTC.requestDays, 90);
    assert.equal(res.assets.BTC.fetchedCount, 60);
    assert.equal(res.assets.BTC.addedCount, 60);
    assert.equal(res.assets.BTC.gapCount, 0);
    assert.equal(res.assets.BTC.status, 'ok');

    const store = readMacroDailyHistoryStore();
    assert.equal(store.records.BTC.length, 60);
    assert.equal(store.records.BTC[0].date, '2026-11-06');
    assert.equal(store.records.BTC[59].date, '2027-01-04');
  });
});

test('detectHistoryGaps 对 A 股口径 CN00Y 自动剔除元旦假期与周末', () => {
  const gaps = detectHistoryGaps(
    'CN00Y',
    [{ date: '2027-01-04', close: 12800, stale: false }],
    2,
    new Date('2027-01-04T16:00:00+08:00'),
    {}
  );
  // 2027-01-01~03 为元旦假期，前一个交易日应为 2026-12-31
  assert.deepEqual(gaps.gaps, ['2026-12-31']);
  assert.equal(gaps.gapCount, 1);
  assert.ok(gaps.gapNote.includes('A 股交易所交易日历'));
});

// --- 6. 参数校验纯函数与只读查询 ---

test('validateDailyHistoryQuery 参数校验与归一化', () => {
  assert.deepEqual(validateDailyHistoryQuery({}), { ok: true, assetId: null, days: 60 });
  assert.deepEqual(validateDailyHistoryQuery({ asset: 'ndx', days: '30' }), { ok: true, assetId: 'NDX', days: 30 });
  assert.deepEqual(validateDailyHistoryQuery({ asset: 'kospi', days: '10' }), { ok: true, assetId: 'KS11', days: 10 });

  assert.equal(validateDailyHistoryQuery({ asset: 'BAD!ID' }).code, 'INVALID_ASSET');
  assert.equal(validateDailyHistoryQuery({ asset: 'UNKNOWN_ASSET' }).code, 'INVALID_ASSET');
  assert.equal(validateDailyHistoryQuery({ days: '0' }).code, 'INVALID_DAYS');
  assert.equal(validateDailyHistoryQuery({ days: '-5' }).code, 'INVALID_DAYS');
  assert.equal(validateDailyHistoryQuery({ days: '1.5' }).code, 'INVALID_DAYS');
  assert.equal(validateDailyHistoryQuery({ days: 'abc' }).code, 'INVALID_DAYS');
  assert.equal(validateDailyHistoryQuery({ days: '366' }).code, 'INVALID_DAYS');
});

test('queryMacroDailyHistory 返回序列、来源与缺口', () => {
  const store = {
    version: 1,
    updatedAt: '2027-01-04T08:00:00.000Z',
    dateConvention: 'a_share_bj_and_global_local_trade_date',
    records: {
      CN00Y: [
        { assetId: 'CN00Y', date: '2026-12-30', close: 12700, prevClose: 12650, changePct: 0.4, source: 'sina', recordedAt: '2026-12-30T07:10:00.000Z', kind: 'close', stale: false },
        { assetId: 'CN00Y', date: '2027-01-04', close: 12800, prevClose: 12700, changePct: 0.79, source: 'eastmoney', recordedAt: '2027-01-04T07:10:00.000Z', kind: 'close', stale: false }
      ]
    },
    backfill: { lastRunAt: null, assets: {} }
  };

  const single = queryMacroDailyHistory(
    { asset: 'CN00Y', days: '3' },
    { store, now: new Date('2027-01-04T16:00:00+08:00'), calendarOverrides: {} }
  );
  assert.equal(single.ok, true);
  assert.equal(single.statusCode, 200);
  assert.equal(single.body.assetId, 'CN00Y');
  assert.equal(single.body.count, 2);
  assert.deepEqual(single.body.sources, ['sina', 'eastmoney']);
  assert.deepEqual(single.body.gaps, ['2026-12-31']);

  const all = queryMacroDailyHistory(
    { days: '2' },
    { store, now: new Date('2027-01-04T16:00:00+08:00'), calendarOverrides: {} }
  );
  assert.equal(all.ok, true);
  assert.equal(all.body.assetCount, 16);
  assert.equal(all.body.totalRecords, 2);

  const bad = queryMacroDailyHistory({ asset: 'NOPE' }, { store });
  assert.equal(bad.ok, false);
  assert.equal(bad.statusCode, 400);
});
