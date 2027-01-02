'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { DEFAULT_HISTORY_ASSETS } = require('../macroDailyHistory');
const {
  ALLOWED_WINDOWS,
  DEFAULT_WINDOW,
  EXTREME_DELTA_THRESHOLD,
  SIGN_FLIP_MIN_ABS_R,
  MAX_EXTREMES,
  MAX_GAPS_DETAIL,
  getMinSample,
  validateCorrelationQuery,
  extractAssetReturns,
  computePearson,
  buildCorrelationMatrix,
  queryMacroCorrelation
} = require('../correlationMatrix');

function makeDates(count, startIso = '2026-06-01') {
  const dates = [];
  const dt = new Date(`${startIso}T00:00:00Z`);
  while (dates.length < count) {
    const wd = dt.getUTCDay();
    if (wd !== 0 && wd !== 6) {
      const y = dt.getUTCFullYear();
      const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
      const d = String(dt.getUTCDate()).padStart(2, '0');
      dates.push(`${y}-${m}-${d}`);
    }
    dt.setUTCDate(dt.getUTCDate() + 1);
  }
  return dates;
}

/**
 * Convert a return series into close records starting at baseClose.
 * Length of returned records = returns.length + 1.
 */
function buildCloseRecords(assetId, dates, returns, opts = {}) {
  assert.equal(dates.length, returns.length + 1, 'dates length must equal returns.length + 1');
  const source = opts.source || 'yahoo';
  const baseClose = opts.baseClose || 100;
  const rows = [];
  let price = baseClose;
  rows.push({
    assetId,
    date: dates[0],
    close: price,
    prevClose: null,
    changePct: null,
    source,
    recordedAt: `${dates[0]}T21:00:00.000Z`,
    kind: 'close',
    stale: false
  });
  for (let i = 0; i < returns.length; i += 1) {
    const prev = price;
    price = prev * (1 + returns[i]);
    rows.push({
      assetId,
      date: dates[i + 1],
      close: price,
      prevClose: prev,
      // Deliberately inject wrong changePct to prove correlationMatrix ignores stored changePct
      changePct: 999,
      source,
      recordedAt: `${dates[i + 1]}T21:00:00.000Z`,
      kind: 'close',
      stale: false
    });
  }
  return rows;
}

function makeStore(records = {}, updatedAt = '2027-01-02T00:00:00.000Z') {
  return {
    version: 1,
    updatedAt,
    dateConvention: 'a_share_bj_and_global_local_trade_date',
    records,
    backfill: { lastRunAt: null, assets: {} }
  };
}

function idxOf(assetId) {
  return DEFAULT_HISTORY_ASSETS.findIndex(a => a.id === assetId);
}

// --- 1. Constants & window validation ---

test('导出常量与窗口校验：缺省 20、20/60 合法、非法返回 400', () => {
  assert.deepEqual(ALLOWED_WINDOWS, [20, 60]);
  assert.equal(DEFAULT_WINDOW, 20);
  assert.equal(EXTREME_DELTA_THRESHOLD, 0.5);
  assert.equal(SIGN_FLIP_MIN_ABS_R, 0.3);
  assert.equal(MAX_EXTREMES, 10);
  assert.equal(getMinSample(20), 10);
  assert.equal(getMinSample(60), 30);

  assert.deepEqual(validateCorrelationQuery({}), { ok: true, window: 20 });
  assert.deepEqual(validateCorrelationQuery({ window: undefined }), { ok: true, window: 20 });
  assert.deepEqual(validateCorrelationQuery({ window: null }), { ok: true, window: 20 });
  assert.deepEqual(validateCorrelationQuery({ window: '' }), { ok: true, window: 20 });
  assert.deepEqual(validateCorrelationQuery({ window: '20' }), { ok: true, window: 20 });
  assert.deepEqual(validateCorrelationQuery({ window: 20 }), { ok: true, window: 20 });
  assert.deepEqual(validateCorrelationQuery({ window: '60' }), { ok: true, window: 60 });
  assert.deepEqual(validateCorrelationQuery({ window: 60 }), { ok: true, window: 60 });

  for (const bad of ['10', '30', '120', '0', '-20', '20.5', 'abc', '20d']) {
    const res = validateCorrelationQuery({ window: bad });
    assert.equal(res.ok, false, `window=${bad} should fail`);
    assert.equal(res.statusCode, 400);
    assert.equal(res.code, 'INVALID_WINDOW');
    const qRes = queryMacroCorrelation({ window: bad }, { store: makeStore() });
    assert.equal(qRes.ok, false);
    assert.equal(qRes.statusCode, 400);
    assert.equal(qRes.body.code, 'INVALID_WINDOW');
  }
});

// --- 2. Hand-calculated Pearson cases ---

test('手算用例：完美正相关 r=1、完美负相关 r=-1、已知中间值 r=9/19=0.474、零相关 r=0', () => {
  // x: mean=0, sum(x^2)=2*(0.0001+0.0004+0.0009+0.0001+0.0004)=0.0038
  const x = [0.01, -0.01, 0.02, -0.02, 0.03, -0.03, 0.01, -0.01, 0.02, -0.02];
  // y: mean=0, sum(y^2)=0.0038, sum(x*y)=0.0028 - 0.0010 = 0.0018 -> r=18/38=9/19=0.473684... -> 0.474
  const y = [0.01, -0.01, 0.02, -0.02, 0.03, -0.03, -0.01, 0.01, -0.02, 0.02];
  // neg: exact opposite of x -> r=-1
  const neg = x.map(v => -v);
  // orth: mean=0, sum(x*orth)=0 -> r=0
  const orth = [0.01, 0.01, -0.01, -0.01, 0.02, 0.02, -0.02, -0.02, 0, 0];

  assert.deepEqual(computePearson(x, x), { r: 1, status: 'ok' });
  assert.deepEqual(computePearson(x, neg), { r: -1, status: 'ok' });
  assert.deepEqual(computePearson(x, y), { r: 0.474, status: 'ok' });
  assert.deepEqual(computePearson(x, orth), { r: 0, status: 'ok' });

  // End-to-end through buildCorrelationMatrix (also verifies stored changePct=999 is ignored)
  const dates = makeDates(11);
  const store = makeStore({
    NDX: buildCloseRecords('NDX', dates, x),
    SPX: buildCloseRecords('SPX', dates, x),
    VIX: buildCloseRecords('VIX', dates, neg),
    DXY: buildCloseRecords('DXY', dates, y),
    GC00Y: buildCloseRecords('GC00Y', dates, orth)
  });

  const body = buildCorrelationMatrix({ window: 20, store, now: new Date('2026-06-30T12:00:00Z') });
  const iNDX = idxOf('NDX');
  const iSPX = idxOf('SPX');
  const iVIX = idxOf('VIX');
  const iDXY = idxOf('DXY');
  const iGC = idxOf('GC00Y');

  assert.equal(body.matrix[iNDX][iSPX], 1);
  assert.equal(body.matrix[iSPX][iNDX], 1);
  assert.equal(body.matrix[iNDX][iVIX], -1);
  assert.equal(body.matrix[iNDX][iDXY], 0.474);
  assert.equal(body.matrix[iNDX][iGC], 0);
  assert.equal(body.sampleMatrix[iNDX][iDXY], 10);
  assert.equal(body.status, 'partial');
});

// --- 3. Pairwise intersection & recent window truncation ---

test('配对交集与最近 window 截断：仅取共同收益日期的最近 20 个配对', () => {
  const dates = makeDates(26); // 25 returns
  // First 5 returns are perfectly negative; latest 20 returns are perfectly positive
  const rA = [
    0.01, -0.01, 0.02, -0.02, 0.01,
    ...Array.from({ length: 10 }, (_, k) => (k % 2 === 0 ? 0.01 : -0.02)),
    ...Array.from({ length: 10 }, (_, k) => (k % 2 === 0 ? 0.02 : -0.01))
  ];
  const rB = [
    -0.01, 0.01, -0.02, 0.02, -0.01,
    ...rA.slice(5)
  ];

  const store = makeStore({
    NDX: buildCloseRecords('NDX', dates, rA),
    SPX: buildCloseRecords('SPX', dates, rB)
  });

  const body = buildCorrelationMatrix({ window: 20, store, now: new Date('2026-08-01T12:00:00Z') });
  const iA = idxOf('NDX');
  const iB = idxOf('SPX');

  assert.equal(body.matrix[iA][iB], 1);
  assert.equal(body.sampleMatrix[iA][iB], 20);
  assert.equal(body.dateRangeMatrix[iA][iB].startDate, dates[6]);
  assert.equal(body.dateRangeMatrix[iA][iB].endDate, dates[25]);
  // Only 5 prior returns remain (< 10) -> prior_insufficient_data
  assert.equal(body.priorSampleMatrix[iA][iB], 5);
  assert.equal(body.priorStatusMatrix[iA][iB], 'prior_insufficient_data');
  assert.equal(body.deltaMatrix[iA][iB], null);
  assert.equal(body.priorStatus, 'prior_insufficient_data');
});

// --- 4. Minimum sample, diagonal rule, zero variance ---

test('最小样本不足→null+insufficient_data；零方差→null+zero_variance；对角线同规则', () => {
  const dates9 = makeDates(10); // 9 returns (< 10)
  const dates10 = makeDates(11); // 10 returns (>= 10)
  const varying9 = [0.01, -0.01, 0.02, -0.02, 0.01, -0.01, 0.02, -0.02, 0.01];
  const varying10 = [0.01, -0.01, 0.02, -0.02, 0.01, -0.01, 0.02, -0.02, 0.01, -0.01];
  const flat10 = Array(10).fill(0);
  const constPct10 = Array(10).fill(0.01); // constant +1% daily return -> zero variance in returns

  const store = makeStore({
    NDX: buildCloseRecords('NDX', dates10, varying10),
    SPX: buildCloseRecords('SPX', dates9, varying9),
    CL00Y: buildCloseRecords('CL00Y', dates10, flat10),
    B00Y: buildCloseRecords('B00Y', dates10, constPct10)
  });

  const body = buildCorrelationMatrix({ window: 20, store, now: new Date('2026-06-30T12:00:00Z') });
  const iNDX = idxOf('NDX');
  const iSPX = idxOf('SPX');
  const iCL = idxOf('CL00Y');
  const iB = idxOf('B00Y');
  const iHSI = idxOf('HSI');

  // Diagonal rules
  assert.equal(body.matrix[iNDX][iNDX], 1);
  assert.equal(body.statusMatrix[iNDX][iNDX], 'ok');
  assert.equal(body.matrix[iSPX][iSPX], null);
  assert.equal(body.statusMatrix[iSPX][iSPX], 'insufficient_data');
  assert.equal(body.matrix[iHSI][iHSI], null);
  assert.equal(body.statusMatrix[iHSI][iHSI], 'no_data');
  assert.equal(body.matrix[iCL][iCL], null);
  assert.equal(body.statusMatrix[iCL][iCL], 'zero_variance');

  // Pair rules
  assert.equal(body.matrix[iNDX][iSPX], null);
  assert.equal(body.statusMatrix[iNDX][iSPX], 'insufficient_data');
  assert.equal(body.sampleMatrix[iNDX][iSPX], 9);

  assert.equal(body.matrix[iNDX][iCL], null);
  assert.equal(body.statusMatrix[iNDX][iCL], 'zero_variance');

  assert.equal(body.matrix[iNDX][iB], null);
  assert.equal(body.statusMatrix[iNDX][iB], 'zero_variance');

  // No off-diagonal pair could be computed -> overall no_data
  assert.equal(body.status, 'no_data');
});

// --- 5. Record filtering & deduplication ---

test('样本过滤：排除 stale/intraday/sim/no_data/init/空来源/非正价/非法日期并按最后一条去重', () => {
  const raw = [
    null,
    { date: '2026-06-01', close: 100, source: 'yahoo', kind: 'close', stale: false },
    // Duplicate date -> later valid record wins
    { date: '2026-06-01', close: 101, source: 'tencent', kind: 'close', stale: false },
    { date: '2026-06-02', close: 102, source: 'yahoo', kind: 'intraday', stale: false },
    { date: '2026-06-03', close: 103, source: 'yahoo', kind: 'close', stale: true },
    { date: '2026-06-04', close: 104, source: 'sim', kind: 'close', stale: false },
    { date: '2026-06-05', close: 105, source: 'no_data', kind: 'close', stale: false },
    { date: '2026-06-08', close: 106, source: 'init', kind: 'close', stale: false },
    { date: '2026-06-09', close: 107, source: '', kind: 'close', stale: false },
    { date: '2026-06-10', close: 0, source: 'yahoo', kind: 'close', stale: false },
    { date: '2026-02-30', close: 108, source: 'yahoo', kind: 'close', stale: false },
    { date: '2026-06-11', close: 111.1, source: 'yahoo', kind: 'close', stale: false }
  ];

  const extracted = extractAssetReturns(raw);
  assert.equal(extracted.recordCount, 2);
  assert.equal(extracted.returnCount, 1);
  assert.equal(extracted.excludedCount, 10);
  assert.equal(extracted.excludedBreakdown.invalidRecord, 1);
  assert.equal(extracted.excludedBreakdown.duplicate, 1);
  assert.equal(extracted.excludedBreakdown.intraday, 1);
  assert.equal(extracted.excludedBreakdown.stale, 1);
  assert.equal(extracted.excludedBreakdown.invalidSource, 4);
  assert.equal(extracted.excludedBreakdown.invalidPrice, 1);
  assert.equal(extracted.excludedBreakdown.invalidDate, 1);
  // Last valid record on 2026-06-01 had close=101 -> 111.1 / 101 - 1 = 0.1
  assert.ok(Math.abs(extracted.returns[0].value - 0.1) < 1e-12);
  assert.equal(extracted.returns[0].date, '2026-06-11');
  assert.deepEqual(extracted.sources, ['tencent', 'yahoo']);
});

// --- 6. Empty store ---

test('空 store → no_data 且 16×16 矩阵全 null 无 NaN', () => {
  const res = queryMacroCorrelation({}, { store: makeStore({}), now: new Date('2027-01-02T12:00:00Z') });
  assert.equal(res.ok, true);
  assert.equal(res.statusCode, 200);
  const body = res.body;

  assert.equal(body.status, 'no_data');
  assert.equal(body.window, 20);
  assert.equal(body.minSample, 10);
  assert.equal(body.assets.length, 16);
  assert.equal(body.matrix.length, 16);
  assert.equal(body.sampleMatrix.length, 16);
  assert.equal(body.extremes.length, 0);
  assert.equal(body.priorStatus, 'prior_insufficient_data');
  assert.ok(body.disclaimer.includes('描述性'));
  assert.ok(body.methodology.us10yNote.includes('US10Y'));
  assert.ok(body.methodology.timezoneNote.includes('非同步'));

  for (let i = 0; i < 16; i += 1) {
    assert.equal(body.assets[i].id, DEFAULT_HISTORY_ASSETS[i].id);
    for (let j = 0; j < 16; j += 1) {
      assert.equal(body.matrix[i][j], null);
      assert.equal(body.sampleMatrix[i][j], 0);
      assert.equal(body.deltaMatrix[i][j], null);
      assert.equal(Number.isNaN(body.matrix[i][j]), false);
    }
  }
});

// --- 7. Prior window delta, large_change, sign_flip, prior_insufficient_data ---

test('前窗 delta 与 sign_flip / large_change 标注，及无极端阈值边界', () => {
  // 40 returns (41 dates): prior 20 [0..19], current 20 [20..39]
  const dates = makeDates(41);
  const basePair = [0.01, -0.01];
  const rA = Array.from({ length: 40 }, (_, i) => basePair[i % 2]);
  // B: prior rPrior=-1, current r=1 -> delta=2, flags=['large_change', 'sign_flip']
  const rB = [
    ...Array.from({ length: 20 }, (_, i) => -basePair[i % 2]),
    ...Array.from({ length: 20 }, (_, i) => basePair[i % 2])
  ];
  // C: prior rPrior=1, current matches 6 pairs (+12) and flips 4 pairs (-8) -> r=0.2, delta=-0.8, flags=['large_change'] only
  const rC = [
    ...Array.from({ length: 20 }, (_, i) => basePair[i % 2]),
    ...Array.from({ length: 12 }, (_, i) => basePair[i % 2]),
    ...Array.from({ length: 8 }, (_, i) => -basePair[i % 2])
  ];
  // D: prior rPrior=-0.2 (4 match, 6 flip), current r=0.2 (6 match, 4 flip) -> delta=0.4, flags=[]
  const rD = [
    ...Array.from({ length: 8 }, (_, i) => basePair[i % 2]),
    ...Array.from({ length: 12 }, (_, i) => -basePair[i % 2]),
    ...Array.from({ length: 12 }, (_, i) => basePair[i % 2]),
    ...Array.from({ length: 8 }, (_, i) => -basePair[i % 2])
  ];

  const store = makeStore({
    NDX: buildCloseRecords('NDX', dates, rA),
    SPX: buildCloseRecords('SPX', dates, rB),
    HSI: buildCloseRecords('HSI', dates, rC),
    DXY: buildCloseRecords('DXY', dates, rD)
  });

  const body = buildCorrelationMatrix({ window: 20, store, now: new Date('2026-09-01T12:00:00Z') });
  assert.equal(body.priorStatus, 'partial');

  const ab = body.extremes.find(e => e.a === 'NDX' && e.b === 'SPX');
  assert.ok(ab);
  assert.equal(ab.rPrior, -1);
  assert.equal(ab.r, 1);
  assert.equal(ab.delta, 2);
  assert.equal(ab.n, 20);
  assert.equal(ab.nPrior, 20);
  assert.deepEqual(ab.flags, ['large_change', 'sign_flip']);

  const ac = body.extremes.find(e => e.a === 'NDX' && e.b === 'HSI');
  assert.ok(ac);
  assert.equal(ac.rPrior, 1);
  assert.equal(ac.r, 0.2);
  assert.equal(ac.delta, -0.8);
  assert.deepEqual(ac.flags, ['large_change']);

  const ad = body.extremes.find(e => e.a === 'NDX' && e.b === 'DXY');
  assert.ok(ad);
  assert.equal(ad.rPrior, -0.2);
  assert.equal(ad.r, 0.2);
  assert.equal(ad.delta, 0.4);
  assert.deepEqual(ad.flags, []);

  // Sorted descending by |delta|
  assert.equal(body.extremes[0].a, 'NDX');
  assert.equal(body.extremes[0].b, 'SPX');
});

test('60 日窗口仅 60 条历史（59 收益）时，当前可算、前窗诚实标 prior_insufficient_data', () => {
  const dates = makeDates(60); // 59 returns
  const records = {};
  for (let i = 0; i < DEFAULT_HISTORY_ASSETS.length; i += 1) {
    const id = DEFAULT_HISTORY_ASSETS[i].id;
    const rets = Array.from({ length: 59 }, (_, k) => (k % 2 === 0 ? 0.01 : -0.01) * (1 + i * 0.05));
    records[id] = buildCloseRecords(id, dates, rets);
  }
  const store = makeStore(records);
  const body = buildCorrelationMatrix({ window: 60, store, now: new Date('2026-09-01T12:00:00Z') });

  // All 120 off-diagonal pairs computed -> status='ok'
  assert.equal(body.status, 'ok');
  assert.equal(body.minSample, 30);
  assert.equal(body.summary.computedPairs, 120);
  assert.equal(body.sampleMatrix[0][1], 59);
  assert.equal(body.matrix[0][1], 1);
  // Prior window has 0 < 30 returns -> prior_insufficient_data
  assert.equal(body.priorStatus, 'prior_insufficient_data');
  assert.equal(body.summary.priorInsufficientPairs, 120);
  assert.equal(body.extremes.length, 0);
  assert.equal(body.deltaMatrix[0][1], null);
});

// --- 8. Gap & sample fields, gap truncation ---

test('样本与缺口标注字段存在且 gapCount 真实（明细可截断）', () => {
  const dates = makeDates(60);
  // Give CN00Y only 2 recent records while querying window=60
  const store = makeStore({
    CN00Y: buildCloseRecords('CN00Y', [dates[58], dates[59]], [0.01])
  });
  const now = new Date(`${dates[59]}T16:00:00+08:00`);
  const body = buildCorrelationMatrix({ window: 60, store, now, calendarOverrides: {} });

  const cn = body.assets.find(a => a.id === 'CN00Y');
  assert.ok(cn);
  assert.equal(cn.recordCount, 2);
  assert.equal(cn.returnCount, 1);
  assert.equal(cn.firstDate, dates[58]);
  assert.equal(cn.lastDate, dates[59]);
  assert.deepEqual(cn.sources, ['yahoo']);
  assert.equal(cn.excludedCount, 0);
  assert.ok(cn.gapCount > MAX_GAPS_DETAIL);
  assert.equal(cn.gaps.length, MAX_GAPS_DETAIL);
  assert.equal(cn.gapsTruncated, true);
  assert.ok(typeof cn.gapNote === 'string' && cn.gapNote.length > 0);
});
