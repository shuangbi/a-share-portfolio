/**
 * A-Share Exchange Trading Calendar & Market Session Helper (Single Source of Truth)
 *
 * Data source:
 *   沪深北交易所 2026-12-23 同日公告（证监办发〔2026〕105号）
 *   2027 年全年 18 个工作日因节假日休市。
 *
 * CRITICAL CONVENTION (do NOT "fix" to match government workday calendar):
 *   调休补班日交易所仍休市！
 *   2027-01-31（周日）、2027-02-14（周日）、2027-05-08（周六）、
 *   2027-09-26（周日）、2027-10-09（周六）均为政府补班日，但 A 股不开市。
 *   春节 2027-02-15（周一）开市；国庆 2027-10-08（周五）开市、10-09（周六）仍休市。
 *   因此日历只能按交易所休市表建模，不能用政府工作日历推导。
 *
 * Maintenance note:
 *   每年 12 月交易所发布下一年休市公告后，需在本文件的 HOLIDAY_RANGES_BY_YEAR
 *   中补录次年区间表。对于未覆盖年份，模块会回退为「周一至周五为交易日」，
 *   返回 calendarCovered: false，并按年份每进程 console.warn 一次。
 *   不接任何外部节假日 API。
 *
 * Local overrides:
 *   data/trading-calendar.json（已 gitignore，不入库）：
 *   { "extraHolidays": ["2027-01-04"], "extraTradingDays": [] }
 *   优先级：extraTradingDays > extraHolidays > 内置假期表 > 周末规则。
 */

const fs = require('fs');
const path = require('path');

const DEFAULT_OVERRIDES_PATH = path.join(__dirname, 'data', 'trading-calendar.json');

const HOLIDAY_RANGES_BY_YEAR = {
  2027: [
    // 元旦：2027-01-01（周五）~ 01-03（周日），含工作日 01-01（1天）
    { name: '元旦', start: '2027-01-01', end: '2027-01-03' },
    // 春节：2027-02-05（周五）~ 02-13（周六），含工作日 02-05、02-08~02-12（6天）
    { name: '春节', start: '2027-02-05', end: '2027-02-13' },
    // 清明节：2027-04-03（周六）~ 04-05（周一），含工作日 04-05（1天）
    { name: '清明节', start: '2027-04-03', end: '2027-04-05' },
    // 劳动节：2027-05-01（周六）~ 05-05（周三），含工作日 05-03~05-05（3天）
    { name: '劳动节', start: '2027-05-01', end: '2027-05-05' },
    // 端午节：2027-06-09（周三）（1天）
    { name: '端午节', start: '2027-06-09', end: '2027-06-09' },
    // 中秋节：2027-09-15（周三）（1天）
    { name: '中秋节', start: '2027-09-15', end: '2027-09-15' },
    // 国庆节：2027-10-01（周五）~ 10-07（周四），含工作日 10-01、10-04~10-07（5天）
    { name: '国庆节', start: '2027-10-01', end: '2027-10-07' }
  ]
};

const COVERED_YEARS = new Set(Object.keys(HOLIDAY_RANGES_BY_YEAR).map(Number));
const warnedUncoveredYears = new Set();

const DATE_STR_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const overridesCache = {
  filePath: null,
  mtimeMs: -1,
  exists: false,
  data: { extraHolidays: [], extraTradingDays: [] }
};

function isValidDateStr(value) {
  if (typeof value !== 'string') return false;
  const m = value.match(DATE_STR_RE);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === mo - 1 &&
    dt.getUTCDate() === d
  );
}

function emptyOverrides() {
  return { extraHolidays: [], extraTradingDays: [] };
}

function sanitizeOverrideList(list, fieldName, warnLabel) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) {
    console.warn(`[tradingCalendar] Invalid ${fieldName} in ${warnLabel}: expected array, ignored.`);
    return [];
  }
  const valid = [];
  for (const item of list) {
    if (isValidDateStr(item)) {
      valid.push(item);
    } else {
      console.warn(`[tradingCalendar] Ignoring invalid date "${String(item)}" in ${fieldName} (${warnLabel}).`);
    }
  }
  return valid;
}

function sanitizeOverrides(raw, warnLabel = 'overrides') {
  if (raw === undefined || raw === null) return emptyOverrides();
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    console.warn(`[tradingCalendar] Invalid calendar overrides in ${warnLabel}: expected object, ignored.`);
    return emptyOverrides();
  }
  return {
    extraHolidays: sanitizeOverrideList(raw.extraHolidays, 'extraHolidays', warnLabel),
    extraTradingDays: sanitizeOverrideList(raw.extraTradingDays, 'extraTradingDays', warnLabel)
  };
}

/**
 * Thin fs loader for local overrides (cached by mtimeMs).
 * Never throws: missing file returns empty overrides silently;
 * corrupted JSON or invalid entries warn and are ignored.
 */
function loadCalendarOverrides(filePath = DEFAULT_OVERRIDES_PATH) {
  try {
    if (!fs.existsSync(filePath)) {
      overridesCache.filePath = filePath;
      overridesCache.mtimeMs = -1;
      overridesCache.exists = false;
      overridesCache.data = emptyOverrides();
      return overridesCache.data;
    }
    const stat = fs.statSync(filePath);
    if (
      overridesCache.filePath === filePath &&
      overridesCache.exists &&
      overridesCache.mtimeMs === stat.mtimeMs
    ) {
      return overridesCache.data;
    }
    const rawText = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(rawText);
    const sanitized = sanitizeOverrides(parsed, filePath);
    overridesCache.filePath = filePath;
    overridesCache.mtimeMs = stat.mtimeMs;
    overridesCache.exists = true;
    overridesCache.data = sanitized;
    return sanitized;
  } catch (err) {
    console.warn(`[tradingCalendar] Failed to load ${filePath}: ${err?.message || err}. Using built-in calendar.`);
    const fallback = emptyOverrides();
    overridesCache.filePath = filePath;
    overridesCache.mtimeMs = -1;
    overridesCache.exists = false;
    overridesCache.data = fallback;
    return fallback;
  }
}

function resolveOverrides(overrides) {
  if (overrides === undefined) {
    return loadCalendarOverrides();
  }
  return sanitizeOverrides(overrides, 'injected overrides');
}

function toValidDate(date) {
  if (date instanceof Date) return date;
  if (typeof date === 'number' || typeof date === 'string') return new Date(date);
  return new Date();
}

const bjFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
  weekday: 'short'
});

/**
 * Pure Beijing (Asia/Shanghai) time parts extractor.
 */
function getBeijingParts(date = new Date()) {
  const dt = toValidDate(date);
  const parts = {};
  for (const p of bjFormatter.formatToParts(dt)) {
    parts[p.type] = p.value;
  }
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  // Normalize midnight formatted as "24" by some Intl implementations when hour12: false
  const hourStr = parts.hour === '24' ? '00' : String(parts.hour).padStart(2, '0');
  const minuteStr = String(parts.minute).padStart(2, '0');
  const secondStr = String(parts.second).padStart(2, '0');
  const hour = Number(hourStr);
  const minute = Number(minuteStr);
  const second = Number(secondStr);
  const dateStr = `${parts.year}-${parts.month}-${parts.day}`;
  const weekday = parts.weekday;
  const isWeekend = weekday === 'Sat' || weekday === 'Sun';
  const hhmm = `${hourStr}${minuteStr}`;
  const colonHhmm = `${hourStr}:${minuteStr}`;
  const timeStr = `${hourStr}:${minuteStr}:${secondStr}`;
  const mins = hour * 60 + minute;

  return {
    year,
    month,
    day,
    dateStr,
    weekday,
    isWeekend,
    hour,
    minute,
    second,
    hhmm,
    colonHhmm,
    timeStr,
    mins
  };
}

function findBuiltinHolidayName(dateStr) {
  const year = Number(dateStr.slice(0, 4));
  const ranges = HOLIDAY_RANGES_BY_YEAR[year];
  if (!ranges) return null;
  for (const r of ranges) {
    if (dateStr >= r.start && dateStr <= r.end) {
      return r.name;
    }
  }
  return null;
}

function checkCalendarCoverage(year) {
  if (COVERED_YEARS.has(year)) return true;
  if (!warnedUncoveredYears.has(year)) {
    warnedUncoveredYears.add(year);
    console.warn(`[tradingCalendar] Year ${year} is not covered by built-in exchange holiday table; falling back to weekday-only rule (Mon-Fri). Please update HOLIDAY_RANGES_BY_YEAR after exchange announcement.`);
  }
  return false;
}

function evaluateDay(parts, overrides) {
  const ov = resolveOverrides(overrides);
  const { dateStr, year, isWeekend } = parts;
  const calendarCovered = checkCalendarCoverage(year);
  const builtinHoliday = findBuiltinHolidayName(dateStr);

  // Priority: extraTradingDays > extraHolidays > built-in holiday table > weekend rule
  if (ov.extraTradingDays.includes(dateStr)) {
    return { isTradingDay: true, holidayName: null, calendarCovered };
  }
  if (ov.extraHolidays.includes(dateStr)) {
    return {
      isTradingDay: false,
      holidayName: builtinHoliday || '临时休市',
      calendarCovered
    };
  }
  if (builtinHoliday) {
    return { isTradingDay: false, holidayName: builtinHoliday, calendarCovered };
  }
  if (isWeekend) {
    return { isTradingDay: false, holidayName: null, calendarCovered };
  }
  return { isTradingDay: true, holidayName: null, calendarCovered };
}

function getHolidayName(date = new Date(), overrides) {
  const parts = getBeijingParts(date);
  return evaluateDay(parts, overrides).holidayName;
}

function isTradingDay(date = new Date(), overrides) {
  const parts = getBeijingParts(date);
  return evaluateDay(parts, overrides).isTradingDay;
}

/**
 * Compute full market session info for an injected date & optional overrides.
 *
 * Session boundary semantics (intentionally aligned with existing codebase):
 *   - Holiday (including weekends inside a holiday range): phase='holiday', isTrading=false, hhmm='1500'
 *   - Weekend (outside holiday range, incl. makeup workdays): phase='weekend', isTrading=false, hhmm='1500'
 *   - < 09:30: phase='pre', isTrading=false, hhmm='0930'
 *   - 09:30 ~ 11:30 (inclusive, 11:30 => elapsed=120): phase='morning', isTrading=true
 *   - 11:31 ~ 12:59: phase='lunch', isTrading=true, elapsedMins=120, hhmm='1130'
 *   - 13:00 ~ 14:59: phase='afternoon', isTrading=true, elapsedMins=120+(mins-780)
 *   - >= 15:00: phase='closed', isTrading=false, hhmm='1500'
 */
function getMarketSession(date = new Date(), overrides) {
  const parts = getBeijingParts(date);
  const { isTradingDay: tradingDay, holidayName, calendarCovered } = evaluateDay(parts, overrides);
  const { dateStr, isWeekend, mins } = parts;

  if (!tradingDay) {
    const phase = holidayName ? 'holiday' : 'weekend';
    const sessionLabel = holidayName ? `休市(${holidayName})` : '休市(周末)';
    return {
      dateStr,
      isTradingDay: false,
      isWeekend,
      holidayName,
      calendarCovered,
      phase,
      isTrading: false,
      elapsedMins: 0,
      hhmm: '1500',
      sessionLabel
    };
  }

  if (mins < 9 * 60 + 30) {
    return {
      dateStr,
      isTradingDay: true,
      isWeekend,
      holidayName: null,
      calendarCovered,
      phase: 'pre',
      isTrading: false,
      elapsedMins: 0,
      hhmm: '0930',
      sessionLabel: '盘前'
    };
  }

  if (mins <= 11 * 60 + 30) {
    const elapsed = Math.max(1, mins - (9 * 60 + 30));
    return {
      dateStr,
      isTradingDay: true,
      isWeekend,
      holidayName: null,
      calendarCovered,
      phase: 'morning',
      isTrading: true,
      elapsedMins: elapsed,
      hhmm: parts.hhmm,
      sessionLabel: `盘中 (${elapsed}/240分)`
    };
  }

  if (mins < 13 * 60) {
    return {
      dateStr,
      isTradingDay: true,
      isWeekend,
      holidayName: null,
      calendarCovered,
      phase: 'lunch',
      isTrading: true,
      elapsedMins: 120,
      hhmm: '1130',
      sessionLabel: '午间休市 (120/240分)'
    };
  }

  if (mins < 15 * 60) {
    const elapsed = 120 + (mins - 13 * 60);
    return {
      dateStr,
      isTradingDay: true,
      isWeekend,
      holidayName: null,
      calendarCovered,
      phase: 'afternoon',
      isTrading: true,
      elapsedMins: elapsed,
      hhmm: parts.hhmm,
      sessionLabel: `盘中 (${elapsed}/240分)`
    };
  }

  return {
    dateStr,
    isTradingDay: true,
    isWeekend,
    holidayName: null,
    calendarCovered,
    phase: 'closed',
    isTrading: false,
    elapsedMins: 240,
    hhmm: '1500',
    sessionLabel: '已收盘'
  };
}

/**
 * Return continuous-trading session key ("YYYY-MM-DD-am" / "YYYY-MM-DD-pm")
 * or null when outside continuous trading (holiday/weekend/pre/lunch/closed).
 */
function sessionKeyFor(date = new Date(), overrides) {
  const session = getMarketSession(date, overrides);
  if (session.phase === 'morning') return `${session.dateStr}-am`;
  if (session.phase === 'afternoon') return `${session.dateStr}-pm`;
  return null;
}

/**
 * Validate whether a snapshot base timestamp can be compared with curTs
 * for a given window in minutes:
 *   1) Both timestamps must be in the same continuous trading sessionKey.
 *   2) baseTs <= curTs and (curTs - baseTs) <= (windowMinutes * 60 + 120) seconds.
 */
function isSnapshotBaseValid(curTs, baseTs, windowMinutes = 3, overrides) {
  const curMs = curTs instanceof Date ? curTs.getTime() : Number(curTs);
  const baseMs = baseTs instanceof Date ? baseTs.getTime() : Number(baseTs);
  if (!Number.isFinite(curMs) || !Number.isFinite(baseMs)) return false;
  if (baseMs > curMs) return false;

  const curKey = sessionKeyFor(new Date(curMs), overrides);
  const baseKey = sessionKeyFor(new Date(baseMs), overrides);
  if (!curKey || !baseKey || curKey !== baseKey) return false;

  const maxAgeMs = (Math.max(1, Number(windowMinutes) || 1) * 60 + 120) * 1000;
  return (curMs - baseMs) <= maxAgeMs;
}

module.exports = {
  HOLIDAY_RANGES_BY_YEAR,
  DEFAULT_OVERRIDES_PATH,
  loadCalendarOverrides,
  getBeijingParts,
  isTradingDay,
  getHolidayName,
  getMarketSession,
  sessionKeyFor,
  isSnapshotBaseValid
};
