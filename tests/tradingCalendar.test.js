const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  getBeijingParts,
  isTradingDay,
  getHolidayName,
  getMarketSession,
  sessionKeyFor,
  isSnapshotBaseValid,
  loadCalendarOverrides
} = require('../tradingCalendar');
const { getTradingSessionProgress } = require('../etfMonitor');
const { getBeijingTimeParts, shouldAutoRunDigest } = require('../digestEngine');

const EMPTY_OV = {};
const bj = (isoWithOffset) => new Date(isoWithOffset);

function captureWarnings(fn) {
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => {
    warnings.push(args.map(String).join(' '));
  };
  try {
    const result = fn();
    return { result, warnings };
  } finally {
    console.warn = origWarn;
  }
}

// --- 日历与时段 (#1 - #12) ---

test('#1 2027-01-01 周五 10:00 元旦休市', () => {
  const d = bj('2027-01-01T10:00:00+08:00');
  const s = getMarketSession(d, EMPTY_OV);
  assert.equal(s.dateStr, '2027-01-01');
  assert.equal(s.isTradingDay, false);
  assert.equal(s.isWeekend, false);
  assert.equal(s.holidayName, '元旦');
  assert.equal(s.calendarCovered, true);
  assert.equal(s.phase, 'holiday');
  assert.equal(s.isTrading, false);
  assert.equal(s.hhmm, '1500');
  assert.equal(s.sessionLabel, '休市(元旦)');

  const etfSess = getTradingSessionProgress(d, EMPTY_OV);
  assert.equal(etfSess.isTrading, false);
  assert.equal(etfSess.elapsedFraction, 1);
  assert.equal(etfSess.hhmm, '1500');
  assert.equal(etfSess.sessionLabel, '休市(元旦)');
  assert.equal(etfSess.holidayName, '元旦');
});

test('#2 2027-01-02 周六 / 01-03 周日 10:00 仍标元旦休市', () => {
  for (const dateStr of ['2027-01-02', '2027-01-03']) {
    const d = bj(`${dateStr}T10:00:00+08:00`);
    const s = getMarketSession(d, EMPTY_OV);
    assert.equal(s.dateStr, dateStr);
    assert.equal(s.isTradingDay, false);
    assert.equal(s.isWeekend, true);
    assert.equal(s.holidayName, '元旦');
    assert.equal(s.phase, 'holiday');
    assert.equal(s.isTrading, false);
    assert.equal(s.sessionLabel, '休市(元旦)');
    assert.equal(getHolidayName(d, EMPTY_OV), '元旦');
  }
});

test('#3 2027-01-04 周一 09:29 / 09:30 / 10:00 盘前与早盘边界', () => {
  const sPre = getMarketSession(bj('2027-01-04T09:29:00+08:00'), EMPTY_OV);
  assert.equal(sPre.isTradingDay, true);
  assert.equal(sPre.phase, 'pre');
  assert.equal(sPre.isTrading, false);
  assert.equal(sPre.hhmm, '0930');
  assert.equal(sPre.sessionLabel, '盘前');

  const sOpen = getMarketSession(bj('2027-01-04T09:30:00+08:00'), EMPTY_OV);
  assert.equal(sOpen.phase, 'morning');
  assert.equal(sOpen.isTrading, true);
  assert.equal(sOpen.elapsedMins, 1);
  assert.equal(sOpen.hhmm, '0930');
  assert.equal(sOpen.sessionLabel, '盘中 (1/240分)');

  const s10 = getMarketSession(bj('2027-01-04T10:00:00+08:00'), EMPTY_OV);
  assert.equal(s10.phase, 'morning');
  assert.equal(s10.isTrading, true);
  assert.equal(s10.elapsedMins, 30);
  assert.equal(s10.hhmm, '1000');
  assert.equal(s10.sessionLabel, '盘中 (30/240分)');
});

test('#4 2027-01-04 11:30 / 12:00 / 13:00 / 14:59 / 15:00 午间/午盘/收盘边界', () => {
  const s1130 = getMarketSession(bj('2027-01-04T11:30:00+08:00'), EMPTY_OV);
  assert.equal(s1130.phase, 'morning');
  assert.equal(s1130.isTrading, true);
  assert.equal(s1130.elapsedMins, 120);
  assert.equal(s1130.hhmm, '1130');

  const s1200 = getMarketSession(bj('2027-01-04T12:00:00+08:00'), EMPTY_OV);
  assert.equal(s1200.phase, 'lunch');
  assert.equal(s1200.isTrading, true);
  assert.equal(s1200.elapsedMins, 120);
  assert.equal(s1200.hhmm, '1130');
  assert.equal(s1200.sessionLabel, '午间休市 (120/240分)');
  assert.equal(getTradingSessionProgress(bj('2027-01-04T12:00:00+08:00'), EMPTY_OV).elapsedFraction, 0.62);

  const s1300 = getMarketSession(bj('2027-01-04T13:00:00+08:00'), EMPTY_OV);
  assert.equal(s1300.phase, 'afternoon');
  assert.equal(s1300.isTrading, true);
  assert.equal(s1300.elapsedMins, 120);
  assert.equal(s1300.hhmm, '1300');

  const s1459 = getMarketSession(bj('2027-01-04T14:59:00+08:00'), EMPTY_OV);
  assert.equal(s1459.phase, 'afternoon');
  assert.equal(s1459.isTrading, true);
  assert.equal(s1459.elapsedMins, 239);
  assert.equal(s1459.hhmm, '1459');

  const s1500 = getMarketSession(bj('2027-01-04T15:00:00+08:00'), EMPTY_OV);
  assert.equal(s1500.phase, 'closed');
  assert.equal(s1500.isTrading, false);
  assert.equal(s1500.hhmm, '1500');
  assert.equal(s1500.sessionLabel, '已收盘');
});

test('#5 2027-02-05 周五 春节休市', () => {
  const s = getMarketSession(bj('2027-02-05T10:00:00+08:00'), EMPTY_OV);
  assert.equal(s.isTradingDay, false);
  assert.equal(s.holidayName, '春节');
  assert.equal(s.phase, 'holiday');
  assert.equal(s.isTrading, false);
  assert.equal(s.sessionLabel, '休市(春节)');
});

test('#6 2027-02-14 周日（调休补班）仍休市，02-15 周一开市', () => {
  const sSun = getMarketSession(bj('2027-02-14T10:00:00+08:00'), EMPTY_OV);
  assert.equal(sSun.isTradingDay, false);
  assert.equal(sSun.isWeekend, true);
  assert.equal(sSun.holidayName, null);
  assert.equal(sSun.phase, 'weekend');
  assert.equal(sSun.isTrading, false);
  assert.equal(sSun.sessionLabel, '休市(周末)');

  const sMon = getMarketSession(bj('2027-02-15T10:00:00+08:00'), EMPTY_OV);
  assert.equal(sMon.isTradingDay, true);
  assert.equal(sMon.phase, 'morning');
  assert.equal(sMon.isTrading, true);
});

test('#7 2027-06-09 端午休市 / 06-10 正常开市', () => {
  const sH = getMarketSession(bj('2027-06-09T10:00:00+08:00'), EMPTY_OV);
  assert.equal(sH.isTradingDay, false);
  assert.equal(sH.holidayName, '端午节');
  assert.equal(sH.phase, 'holiday');

  const sO = getMarketSession(bj('2027-06-10T10:00:00+08:00'), EMPTY_OV);
  assert.equal(sO.isTradingDay, true);
  assert.equal(sO.phase, 'morning');
  assert.equal(sO.isTrading, true);
});

test('#8 2027-10-08 周五开市 / 10-09 周六（调休补班）仍休市', () => {
  const sFri = getMarketSession(bj('2027-10-08T10:00:00+08:00'), EMPTY_OV);
  assert.equal(sFri.isTradingDay, true);
  assert.equal(sFri.phase, 'morning');
  assert.equal(sFri.isTrading, true);

  const sSat = getMarketSession(bj('2027-10-09T10:00:00+08:00'), EMPTY_OV);
  assert.equal(sSat.isTradingDay, false);
  assert.equal(sSat.isWeekend, true);
  assert.equal(sSat.phase, 'weekend');
  assert.equal(sSat.isTrading, false);
  assert.equal(sSat.sessionLabel, '休市(周末)');
});

test('#9 2028-01-03 未覆盖年份回退工作日并 warn 一次', () => {
  const { result: s1, warnings: w1 } = captureWarnings(() =>
    getMarketSession(bj('2028-01-03T10:00:00+08:00'), EMPTY_OV)
  );
  assert.equal(s1.isTradingDay, true);
  assert.equal(s1.calendarCovered, false);
  assert.equal(s1.phase, 'morning');
  assert.equal(w1.length, 1);
  assert.match(w1[0], /2028/);

  const { result: s2, warnings: w2 } = captureWarnings(() =>
    getMarketSession(bj('2028-01-04T10:00:00+08:00'), EMPTY_OV)
  );
  assert.equal(s2.calendarCovered, false);
  assert.equal(w2.length, 0);
});

test('#10 overrides extraHolidays 将 2027-01-04 设为休市', () => {
  const ov = { extraHolidays: ['2027-01-04'], extraTradingDays: [] };
  const s = getMarketSession(bj('2027-01-04T10:00:00+08:00'), ov);
  assert.equal(s.isTradingDay, false);
  assert.equal(s.phase, 'holiday');
  assert.equal(s.isTrading, false);
  assert.equal(isTradingDay(bj('2027-01-04T10:00:00+08:00'), ov), false);
});

test('#11 overrides extraTradingDays 优先级最高（覆盖内置表与 extraHolidays）', () => {
  const ov = { extraHolidays: ['2027-01-01'], extraTradingDays: ['2027-01-01'] };
  const s = getMarketSession(bj('2027-01-01T10:00:00+08:00'), ov);
  assert.equal(s.isTradingDay, true);
  assert.equal(s.holidayName, null);
  assert.equal(s.phase, 'morning');
  assert.equal(s.isTrading, true);
});

test('#12 overrides 含非法条目 / 文件损坏时忽略并 warn，不抛错', () => {
  const { result: s1, warnings: w1 } = captureWarnings(() =>
    getMarketSession(bj('2027-01-01T10:00:00+08:00'), {
      extraHolidays: ['2027-02-30', 'not-a-date', 123],
      extraTradingDays: 'oops'
    })
  );
  assert.equal(s1.isTradingDay, false);
  assert.equal(s1.holidayName, '元旦');
  assert.ok(w1.length >= 2);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-corrupt-'));
  const badFile = path.join(tmpDir, 'trading-calendar.json');
  try {
    fs.writeFileSync(badFile, '{broken json!!!', 'utf8');
    const { result: ov, warnings: w2 } = captureWarnings(() => loadCalendarOverrides(badFile));
    assert.deepEqual(ov, { extraHolidays: [], extraTradingDays: [] });
    assert.equal(w2.length, 1);

    const s2 = getMarketSession(bj('2027-01-01T10:00:00+08:00'), ov);
    assert.equal(s2.isTradingDay, false);
    assert.equal(s2.holidayName, '元旦');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('getBeijingParts 午夜 00:05 归一化正常', () => {
  const p = getBeijingParts(bj('2027-01-04T00:05:12+08:00'));
  assert.equal(p.dateStr, '2027-01-04');
  assert.equal(p.hour, 0);
  assert.equal(p.minute, 5);
  assert.equal(p.hhmm, '0005');
  assert.equal(p.colonHhmm, '00:05');
  assert.equal(p.mins, 5);
});

// --- 简报调度 (#13 - #16) ---

test('#13 weekdaysOnly:true 且 2027-01-01 15:05 不自动跑', () => {
  const cfg = { autoRunEnabled: true, weekdaysOnly: true, scheduleTime: '15:05', lastRunDate: null };
  const parts = getBeijingTimeParts(bj('2027-01-01T15:05:00+08:00'), EMPTY_OV);
  assert.equal(parts.isWeekday, true);
  assert.equal(parts.isTradingDay, false);
  assert.equal(parts.holidayName, '元旦');
  assert.equal(parts.hhmm, '15:05');
  assert.equal(shouldAutoRunDigest(cfg, parts), false);
});

test('#14 weekdaysOnly:true 且 2027-01-04 15:04 不跑 / 15:05 跑', () => {
  const cfg = { autoRunEnabled: true, weekdaysOnly: true, scheduleTime: '15:05', lastRunDate: null };
  const p1504 = getBeijingTimeParts(bj('2027-01-04T15:04:00+08:00'), EMPTY_OV);
  const p1505 = getBeijingTimeParts(bj('2027-01-04T15:05:00+08:00'), EMPTY_OV);
  assert.equal(p1504.isTradingDay, true);
  assert.equal(shouldAutoRunDigest(cfg, p1504), false);
  assert.equal(shouldAutoRunDigest(cfg, p1505), true);
});

test('#15 weekdaysOnly:false 且 2027-01-01 15:05 照常跑', () => {
  const cfg = { autoRunEnabled: true, weekdaysOnly: false, scheduleTime: '15:05', lastRunDate: null };
  const parts = getBeijingTimeParts(bj('2027-01-01T15:05:00+08:00'), EMPTY_OV);
  assert.equal(shouldAutoRunDigest(cfg, parts), true);
});

test('#16 lastRunDate 为当天时不重复跑', () => {
  const cfg = { autoRunEnabled: true, weekdaysOnly: true, scheduleTime: '15:05', lastRunDate: '2027-01-04' };
  const parts = getBeijingTimeParts(bj('2027-01-04T15:05:00+08:00'), EMPTY_OV);
  assert.equal(shouldAutoRunDigest(cfg, parts), false);
});

// --- 快照守卫 I26 (#18 - #21) ---

test('#18 跨假期隔夜 base 2026-12-31 14:57 / cur 2027-01-04 09:32 在 3/5/10 分钟窗口均无效', () => {
  const base = bj('2026-12-31T14:57:00+08:00').getTime();
  const cur = bj('2027-01-04T09:32:00+08:00').getTime();
  assert.equal(sessionKeyFor(cur, EMPTY_OV), '2027-01-04-am');
  for (const w of [3, 5, 10]) {
    assert.equal(isSnapshotBaseValid(cur, base, w, EMPTY_OV), false);
  }
});

test('#19 跨午休 base 11:28 / cur 13:02 无效', () => {
  const base = bj('2027-01-04T11:28:00+08:00');
  const cur = bj('2027-01-04T13:02:00+08:00');
  assert.equal(sessionKeyFor(base, EMPTY_OV), '2027-01-04-am');
  assert.equal(sessionKeyFor(cur, EMPTY_OV), '2027-01-04-pm');
  assert.equal(isSnapshotBaseValid(cur.getTime(), base.getTime(), 5, EMPTY_OV), false);
  assert.equal(sessionKeyFor(bj('2027-01-04T12:00:00+08:00'), EMPTY_OV), null);
});

test('#20 同段内 base 10:00 / cur 10:03（3分钟窗口）有效', () => {
  const base = bj('2027-01-04T10:00:00+08:00').getTime();
  const cur = bj('2027-01-04T10:03:00+08:00').getTime();
  assert.equal(isSnapshotBaseValid(cur, base, 3, EMPTY_OV), true);
});

test('#21 同段内轮询中断恢复 base 10:00 / cur 10:20（3分钟窗口）无效', () => {
  const base = bj('2027-01-04T10:00:00+08:00').getTime();
  const cur = bj('2027-01-04T10:20:00+08:00').getTime();
  assert.equal(isSnapshotBaseValid(cur, base, 3, EMPTY_OV), false);
});
