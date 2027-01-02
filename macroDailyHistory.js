'use strict';

/**
 * Macro 16-Asset Daily History Persistence & 60-Day Backfill Module (Batch A-3, #36)
 *
 * Scope: accumulation & read-only query API only (no frontend changes).
 *
 * Persistence:
 *   data/macro-daily-history.json (dynamically resolved via dataSafety.resolveDataDir,
 *   atomic write with rolling backup N=5; corrupt files are quarantined, never silently overwritten).
 *
 * Date & Timezone Conventions:
 *   - A-share calendar assets (CN00Y): follow tradingCalendar.js (Asia/Shanghai dateStr).
 *     Non-trading days (weekends, statutory holidays, makeup workdays) NEVER write new rows.
 *   - HK / APAC equities (HSTECH, HSI -> Asia/Hong_Kong; KS11 -> Asia/Seoul):
 *     archived by market local trade date. Weekends do not write new rows.
 *   - US equities / futures / rates / VIX / commodities (NDX, SPX, NQ, US10Y, VIX, CL00Y, B00Y, GC00Y, HG -> America/New_York):
 *     archived by the latest complete market local trade date in America/New_York.
 *     Before 16:15 ET on weekdays, intraday quotes are tagged kind:'intraday' (or skipped in close-only runs).
 *     On weekends, snapshots map back to Friday only when price is fresh and non-duplicate.
 *   - FX (USDCNH -> Asia/Shanghai beijing_date; DXY -> America/New_York market_local_trade_date):
 *     weekends do not write new rows.
 *   - Crypto (BTC -> UTC, 7x24): archived by UTC date.
 *   - Holiday duplicate guard: for non-A-share assets where foreign holiday tables are not built in,
 *     if a quote matches the latest prior recorded date's close AND prevClose identically, it is skipped
 *     so frozen holiday prices are never disguised as new daily bars.
 *
 * Startup Backfill vs Manual Trigger Choice:
 *   Automatic non-blocking gap-check backfill is scheduled shortly after server start (never blocks boot).
 *   Rationale: #36 has no frontend UI button, so manual-only triggering would leave a fresh deployment empty.
 *   Safety guards: only assets with fewer than target days or detected gaps are queried; per-asset request
 *   spacing is clamped >= 400ms (default 600ms) and repeated backfill runs are clamped >= 5 minutes
 *   (default 30 minutes). Failed assets are recorded with gaps and source:'no_data', never fake data.
 *
 * Verification note:
 *   Backfill symbol mappings beyond existing macroMonitor/server code (^TNX, ^VIX, ^KS11,
 *   TENCENT_MACRO_MAP, SINA_MACRO_MAP, eastmoney secid) are standard provider conventions and should be
 *   verified against live upstream endpoints during review.
 */

const fs = require('fs');
const path = require('path');
const {
  getBeijingParts,
  isTradingDay,
  getHolidayName
} = require('./tradingCalendar');
const {
  DEFAULT_BACKUP_KEEP,
  resolveDataDir,
  isPlainObject,
  atomicWriteJson,
  readJsonSafe,
  createCorruptDataError
} = require('./dataSafety');
const {
  recordSourceSuccess,
  recordSourceFailure,
  isSourceCoolingDown,
  getCooldownRemainingMs,
  createHttpError
} = require('./datasourceDiagnostics');
const {
  DEFAULT_MACRO_ASSETS,
  TENCENT_MACRO_MAP,
  SINA_MACRO_MAP,
  getMacroState,
  pollMacroQuotes
} = require('./macroMonitor');

const DEFAULT_DATA_DIR = path.join(__dirname, 'data');
const HISTORY_FILE_NAME = 'macro-daily-history.json';
const HISTORY_VERSION = 1;
const DATE_CONVENTION = 'a_share_bj_and_global_local_trade_date';

const DEFAULT_QUERY_DAYS = 60;
const MIN_QUERY_DAYS = 1;
const MAX_QUERY_DAYS = 365;
const DEFAULT_BACKFILL_DAYS = 60;
const DEFAULT_SPARSE_SOURCE_RATIO = 0.5;

const MIN_BACKFILL_GAP_MS = 400;
const DEFAULT_BACKFILL_GAP_MS = 600;
const MIN_BACKFILL_COOLDOWN_MS = 5 * 60 * 1000;
const DEFAULT_BACKFILL_COOLDOWN_MS = 30 * 60 * 1000;
const SCHEDULER_CHECK_INTERVAL_MS = 5 * 60 * 1000;
const STARTUP_BACKFILL_DELAY_MS = 8 * 1000;
const FETCH_TIMEOUT_MS = 5000;

const DEFAULT_COOLDOWN_RETRY_MAX_ATTEMPTS = 2;
const DEFAULT_COOLDOWN_RETRY_SINGLE_WAIT_MS = 25 * 1000;
const DEFAULT_COOLDOWN_RETRY_TOTAL_WAIT_MS = 60 * 1000;
const COOLDOWN_RETRY_BUFFER_MS = 50;
const COOLDOWN_RETRY_TIE_PREFER_MS = 2000;

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ASSET_ID_RE = /^[A-Z0-9_.-]{1,20}$/;
const POSITIVE_INT_RE = /^\d+$/;

const VIX_MACRO_ASSET = Object.freeze({
  id: 'VIX',
  secid: 'yahoo.^VIX',
  name: 'VIX恐慌指数',
  category: '波动率',
  unit: ''
});

/**
 * Per-asset timezone / trading calendar / close-time metadata for the 16 macro assets.
 */
const ASSET_TIMEZONE_META = Object.freeze({
  CN00Y: Object.freeze({ timezone: 'Asia/Shanghai', dateBasis: 'beijing_date', calendarPolicy: 'a_share', closeAfterHhmm: '15:05' }),
  HSTECH: Object.freeze({ timezone: 'Asia/Hong_Kong', dateBasis: 'market_local_trade_date', calendarPolicy: 'hk', closeAfterHhmm: '16:15' }),
  HSI: Object.freeze({ timezone: 'Asia/Hong_Kong', dateBasis: 'market_local_trade_date', calendarPolicy: 'hk', closeAfterHhmm: '16:15' }),
  KS11: Object.freeze({ timezone: 'Asia/Seoul', dateBasis: 'market_local_trade_date', calendarPolicy: 'kr', closeAfterHhmm: '15:40' }),
  NDX: Object.freeze({ timezone: 'America/New_York', dateBasis: 'market_local_trade_date', calendarPolicy: 'us', closeAfterHhmm: '16:15' }),
  SPX: Object.freeze({ timezone: 'America/New_York', dateBasis: 'market_local_trade_date', calendarPolicy: 'us', closeAfterHhmm: '16:15' }),
  NQ: Object.freeze({ timezone: 'America/New_York', dateBasis: 'market_local_trade_date', calendarPolicy: 'us', closeAfterHhmm: '17:05' }),
  US10Y: Object.freeze({ timezone: 'America/New_York', dateBasis: 'market_local_trade_date', calendarPolicy: 'us', closeAfterHhmm: '17:05' }),
  VIX: Object.freeze({ timezone: 'America/New_York', dateBasis: 'market_local_trade_date', calendarPolicy: 'us', closeAfterHhmm: '16:20' }),
  CL00Y: Object.freeze({ timezone: 'America/New_York', dateBasis: 'market_local_trade_date', calendarPolicy: 'global_24h', closeAfterHhmm: '17:05' }),
  B00Y: Object.freeze({ timezone: 'America/New_York', dateBasis: 'market_local_trade_date', calendarPolicy: 'global_24h', closeAfterHhmm: '17:05' }),
  GC00Y: Object.freeze({ timezone: 'America/New_York', dateBasis: 'market_local_trade_date', calendarPolicy: 'global_24h', closeAfterHhmm: '17:05' }),
  HG: Object.freeze({ timezone: 'America/New_York', dateBasis: 'market_local_trade_date', calendarPolicy: 'global_24h', closeAfterHhmm: '17:05' }),
  USDCNH: Object.freeze({ timezone: 'Asia/Shanghai', dateBasis: 'beijing_date', calendarPolicy: 'global_24h', closeAfterHhmm: '17:00' }),
  DXY: Object.freeze({ timezone: 'America/New_York', dateBasis: 'market_local_trade_date', calendarPolicy: 'global_24h', closeAfterHhmm: '17:05' }),
  BTC: Object.freeze({ timezone: 'UTC', dateBasis: 'utc_date', calendarPolicy: 'crypto_24x7', closeAfterHhmm: '00:05' })
});

/**
 * Yahoo Finance chart symbols for 60-day daily backfill.
 * Verified in existing codebase: US10Y (^TNX), VIX (^VIX), KS11 (^KS11).
 * Note: HSTECH is intentionally omitted because ^HSTECH returns HTTP 404 on Yahoo;
 * HSTECH uses Tencent hkHSTECH fqkline as primary source.
 */
const YAHOO_DAILY_SYMBOL_MAP = Object.freeze({
  NDX: '^NDX',
  SPX: '^GSPC',
  HSI: '^HSI',
  KS11: '^KS11',
  US10Y: '^TNX',
  VIX: '^VIX',
  NQ: 'NQ=F',
  CL00Y: 'CL=F',
  B00Y: 'BZ=F',
  GC00Y: 'GC=F',
  HG: 'HG=F',
  USDCNH: 'CNH=X',
  DXY: 'DX-Y.NYB',
  BTC: 'BTC-USD'
});

/**
 * Sina Global Futures daily kline symbols (derived from SINA_MACRO_MAP hf_* entries + CL/OIL).
 */
const SINA_FUTURES_DAILY_MAP = Object.freeze({
  CN00Y: 'CHA50CFD',
  NQ: 'NQ',
  CL00Y: 'CL',
  B00Y: 'OIL',
  GC00Y: 'GC',
  HG: 'HG',
  BTC: 'BTC'
});

/**
 * Sina Forex daily kline symbols (derived from SINA_MACRO_MAP).
 */
const SINA_FOREX_DAILY_MAP = Object.freeze({
  USDCNH: 'fx_susdcnh',
  DXY: 'DINIW'
});

/**
 * Tencent daily fqkline symbols (subset of verified TENCENT_MACRO_MAP equity indices).
 */
const TENCENT_DAILY_SYMBOL_MAP = Object.freeze({
  NDX: TENCENT_MACRO_MAP.NDX?.sym || 'us.IXIC',
  SPX: TENCENT_MACRO_MAP.SPX?.sym || 'us.INX',
  HSTECH: TENCENT_MACRO_MAP.HSTECH?.sym || 'hkHSTECH',
  HSI: TENCENT_MACRO_MAP.HSI?.sym || 'hkHSI'
});

const DEFAULT_HISTORY_ASSETS = Object.freeze([
  ...DEFAULT_MACRO_ASSETS.map(a => Object.freeze({
    id: a.id,
    secid: a.secid,
    name: a.name,
    category: a.category,
    unit: a.unit
  })),
  VIX_MACRO_ASSET
]);

const DEFAULT_ASSET_BY_ID = new Map(DEFAULT_HISTORY_ASSETS.map(a => [a.id, a]));

let schedulerBootTimer = null;
let schedulerIntervalTimer = null;
let inFlightBackfill = null;
let lastBackfillAttemptMs = 0;

function getDataDir() {
  return resolveDataDir(DEFAULT_DATA_DIR);
}

function getMacroDailyHistoryFile() {
  return path.join(getDataDir(), HISTORY_FILE_NAME);
}

function ensureDataDir() {
  const dir = getDataDir();
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function isValidPositiveNumber(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

function isValidDateStr(value) {
  if (typeof value !== 'string') return false;
  const m = DATE_RE.exec(value.trim());
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function normalizeAssetId(raw) {
  const upper = String(raw ?? '').trim().toUpperCase();
  if (upper === 'KOSPI') return 'KS11';
  return upper;
}

function getAssetTimezoneMeta(assetId) {
  const id = normalizeAssetId(assetId);
  return ASSET_TIMEZONE_META[id] || {
    timezone: 'Asia/Shanghai',
    dateBasis: 'beijing_date',
    calendarPolicy: 'a_share',
    closeAfterHhmm: '15:05'
  };
}

function getAssetInfo(assetId, extraAssets = []) {
  const id = normalizeAssetId(assetId);
  if (Array.isArray(extraAssets)) {
    const found = extraAssets.find(a => a && normalizeAssetId(a.id) === id);
    if (found) {
      return {
        id,
        secid: found.secid || DEFAULT_ASSET_BY_ID.get(id)?.secid || '',
        name: found.name || DEFAULT_ASSET_BY_ID.get(id)?.name || id,
        category: found.category || DEFAULT_ASSET_BY_ID.get(id)?.category || '',
        unit: found.unit || DEFAULT_ASSET_BY_ID.get(id)?.unit || ''
      };
    }
  }
  return DEFAULT_ASSET_BY_ID.get(id) || { id, secid: '', name: id, category: '', unit: '' };
}

function roundPrice(num) {
  if (!Number.isFinite(num)) return null;
  const abs = Math.abs(num);
  const digits = abs < 10 ? 4 : 2;
  return Number(num.toFixed(digits));
}

function computeChangePct(close, prevClose) {
  if (!isValidPositiveNumber(close) || !isValidPositiveNumber(prevClose)) return null;
  return Number((((close - prevClose) / prevClose) * 100).toFixed(2));
}

function isUsableSource(source) {
  const s = String(source || '').trim().toLowerCase();
  return Boolean(s && s !== 'no_data' && s !== 'sim' && s !== 'init');
}

function parseHhmmToMins(hhmm) {
  const m = /^(\d{2}):(\d{2})$/.exec(String(hhmm || ''));
  if (!m) return 15 * 60 + 5;
  return Number(m[1]) * 60 + Number(m[2]);
}

function getLocalTimeParts(date, timeZone) {
  const dt = date instanceof Date ? date : new Date(date);
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
    weekday: 'short'
  });
  const parts = {};
  for (const p of fmt.formatToParts(dt)) {
    parts[p.type] = p.value;
  }
  const hourStr = parts.hour === '24' ? '00' : String(parts.hour).padStart(2, '0');
  const minStr = String(parts.minute).padStart(2, '0');
  const dateStr = `${parts.year}-${parts.month}-${parts.day}`;
  const weekday = parts.weekday;
  const isWeekend = weekday === 'Sat' || weekday === 'Sun';
  const hour = Number(hourStr);
  const minute = Number(minStr);
  return {
    dateStr,
    weekday,
    isWeekend,
    hour,
    minute,
    mins: hour * 60 + minute,
    hhmm: `${hourStr}:${minStr}`
  };
}

function addDaysUtc(dateStr, deltaDays) {
  const m = DATE_RE.exec(dateStr);
  if (!m) return null;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays));
  const y = dt.getUTCFullYear();
  const mo = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${mo}-${d}`;
}

function getWeekdayUtc(dateStr) {
  const m = DATE_RE.exec(dateStr);
  if (!m) return -1;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).getUTCDay();
}

function prevWeekdayStr(dateStr) {
  let cursor = addDaysUtc(dateStr, -1);
  while (cursor) {
    const wd = getWeekdayUtc(cursor);
    if (wd !== 0 && wd !== 6) return cursor;
    cursor = addDaysUtc(cursor, -1);
  }
  return dateStr;
}

function formatTsInTimezone(tsMs, timeZone) {
  return getLocalTimeParts(new Date(tsMs), timeZone).dateStr;
}

function clampBackfillGapMs(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n)) return DEFAULT_BACKFILL_GAP_MS;
  return Math.max(MIN_BACKFILL_GAP_MS, Math.round(n));
}

function clampBackfillCooldownMs(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n)) return DEFAULT_BACKFILL_COOLDOWN_MS;
  return Math.max(MIN_BACKFILL_COOLDOWN_MS, Math.round(n));
}

function createEmptyHistoryStore() {
  return {
    version: HISTORY_VERSION,
    updatedAt: null,
    dateConvention: DATE_CONVENTION,
    records: {},
    backfill: {
      lastRunAt: null,
      assets: {}
    }
  };
}

function validateHistoryStoreShape(val) {
  if (!isPlainObject(val)) {
    return { ok: false, reason: '顶层结构必须为对象' };
  }
  if (!isPlainObject(val.records)) {
    return { ok: false, reason: 'records 字段必须为对象' };
  }
  for (const [assetId, list] of Object.entries(val.records)) {
    if (!assetId || !Array.isArray(list)) {
      return { ok: false, reason: `records.${assetId} 必须为数组` };
    }
  }
  if (val.backfill !== undefined && !isPlainObject(val.backfill)) {
    return { ok: false, reason: 'backfill 字段必须为对象' };
  }
  return { ok: true };
}

function readMacroDailyHistoryStore() {
  ensureDataDir();
  const filePath = getMacroDailyHistoryFile();
  const res = readJsonSafe(filePath, {
    validate: validateHistoryStoreShape,
    label: '宏观日线历史'
  });
  if (res.status === 'missing') {
    return createEmptyHistoryStore();
  }
  if (!res.ok) {
    throw createCorruptDataError('宏观日线历史文件', res, {
      code: 'DATA_FILE_CORRUPT',
      filePath
    });
  }
  return {
    version: Number(res.data.version) || HISTORY_VERSION,
    updatedAt: res.data.updatedAt || null,
    dateConvention: res.data.dateConvention || DATE_CONVENTION,
    records: { ...res.data.records },
    backfill: isPlainObject(res.data.backfill)
      ? {
          lastRunAt: res.data.backfill.lastRunAt || null,
          assets: isPlainObject(res.data.backfill.assets) ? { ...res.data.backfill.assets } : {}
        }
      : { lastRunAt: null, assets: {} }
  };
}

function writeMacroDailyHistoryStore(store, now = new Date()) {
  ensureDataDir();
  const filePath = getMacroDailyHistoryFile();
  const nowIso = (now instanceof Date ? now : new Date(now)).toISOString();
  const payload = {
    version: HISTORY_VERSION,
    updatedAt: nowIso,
    dateConvention: DATE_CONVENTION,
    records: isPlainObject(store?.records) ? store.records : {},
    backfill: isPlainObject(store?.backfill)
      ? {
          lastRunAt: store.backfill.lastRunAt || null,
          assets: isPlainObject(store.backfill.assets) ? store.backfill.assets : {}
        }
      : { lastRunAt: null, assets: {} }
  };
  atomicWriteJson(filePath, payload, {
    backup: true,
    maxBackups: DEFAULT_BACKUP_KEEP
  });
  return payload;
}

/**
 * Pure helper: determine snapshot write policy, target date, and close/intraday classification
 * for one asset at a given timestamp.
 *
 * A-share policy assets (CN00Y) reuse tradingCalendar.js directly and never write on non-trading days.
 */
function resolveSnapshotMetaForAsset(assetId, now = new Date(), calendarOverrides) {
  const id = normalizeAssetId(assetId);
  const meta = getAssetTimezoneMeta(id);
  const dt = now instanceof Date ? now : new Date(now);
  const closeMins = parseHhmmToMins(meta.closeAfterHhmm);

  if (meta.calendarPolicy === 'a_share') {
    const bj = getBeijingParts(dt);
    const trading = isTradingDay(dt, calendarOverrides);
    const holidayName = getHolidayName(dt, calendarOverrides);
    if (!trading) {
      return {
        assetId: id,
        shouldWrite: false,
        status: holidayName ? 'holiday' : 'weekend',
        holidayName: holidayName || null,
        reason: holidayName ? `A股休市（${holidayName}），不写新日线` : 'A股周末休市，不写新日线',
        date: bj.dateStr,
        kind: null,
        timezone: meta.timezone,
        dateBasis: meta.dateBasis,
        calendarPolicy: meta.calendarPolicy
      };
    }
    const isAfterClose = bj.mins >= closeMins;
    return {
      assetId: id,
      shouldWrite: true,
      status: 'ok',
      holidayName: null,
      reason: isAfterClose ? 'A股已收盘，归档当日收盘' : 'A股盘中快照',
      date: bj.dateStr,
      kind: isAfterClose ? 'close' : 'intraday',
      timezone: meta.timezone,
      dateBasis: meta.dateBasis,
      calendarPolicy: meta.calendarPolicy
    };
  }

  const local = getLocalTimeParts(dt, meta.timezone);
  if (meta.calendarPolicy === 'crypto_24x7') {
    return {
      assetId: id,
      shouldWrite: true,
      status: 'ok',
      holidayName: null,
      reason: '7x24加密资产，按UTC日期归档',
      date: local.dateStr,
      kind: local.mins >= closeMins ? 'close' : 'intraday',
      timezone: meta.timezone,
      dateBasis: meta.dateBasis,
      calendarPolicy: meta.calendarPolicy
    };
  }

  // Non-A-share exchange / global markets: skip weekends (no new session)
  if (local.isWeekend) {
    return {
      assetId: id,
      shouldWrite: false,
      status: 'weekend',
      holidayName: null,
      reason: `${meta.timezone} 周末休市，不写新日线`,
      date: prevWeekdayStr(local.dateStr),
      kind: null,
      timezone: meta.timezone,
      dateBasis: meta.dateBasis,
      calendarPolicy: meta.calendarPolicy
    };
  }

  const isAfterClose = local.mins >= closeMins;
  return {
    assetId: id,
    shouldWrite: true,
    status: 'ok',
    holidayName: null,
    reason: isAfterClose ? `${meta.timezone} 已收盘，归档当地完整交易日` : `${meta.timezone} 尚未收盘，标记盘中快照`,
    date: local.dateStr,
    kind: isAfterClose ? 'close' : 'intraday',
    timezone: meta.timezone,
    dateBasis: meta.dateBasis,
    calendarPolicy: meta.calendarPolicy
  };
}

/**
 * Pure helper: normalize one candidate daily history record. Returns null if invalid.
 */
function normalizeHistoryRecord(raw, fallbackAssetId = '') {
  if (!raw || typeof raw !== 'object') return null;
  const assetId = normalizeAssetId(raw.assetId || fallbackAssetId);
  if (!assetId || !ASSET_ID_RE.test(assetId)) return null;

  const date = typeof raw.date === 'string' ? raw.date.trim() : '';
  if (!isValidDateStr(date)) return null;

  const close = Number(raw.close);
  if (!isValidPositiveNumber(close)) return null;

  const source = String(raw.source || '').trim().toLowerCase();
  if (!isUsableSource(source)) return null;

  const rawPrev = raw.prevClose !== null && raw.prevClose !== undefined && raw.prevClose !== ''
    ? Number(raw.prevClose)
    : NaN;
  const prevClose = isValidPositiveNumber(rawPrev) ? rawPrev : null;

  const rawChg = raw.changePct !== null && raw.changePct !== undefined && raw.changePct !== ''
    ? Number(raw.changePct)
    : NaN;
  const changePct = Number.isFinite(rawChg)
    ? Number(rawChg.toFixed(2))
    : computeChangePct(close, prevClose);

  const meta = getAssetTimezoneMeta(assetId);
  const kind = raw.kind === 'intraday' ? 'intraday' : 'close';
  const recordedAt = (typeof raw.recordedAt === 'string' && raw.recordedAt.trim())
    ? raw.recordedAt.trim()
    : new Date().toISOString();

  const out = {
    assetId,
    date,
    close,
    prevClose,
    changePct,
    source,
    recordedAt,
    kind,
    timezone: raw.timezone || meta.timezone,
    dateBasis: raw.dateBasis || meta.dateBasis,
    stale: Boolean(raw.stale)
  };
  if (raw.overwroteIntraday === true) out.overwroteIntraday = true;
  if (raw.replacedKind) out.replacedKind = raw.replacedKind;
  if (raw.holidayName) out.holidayName = raw.holidayName;
  return out;
}

function isSamePrice(a, b) {
  if (!isValidPositiveNumber(a) || !isValidPositiveNumber(b)) return false;
  const tol = Math.max(1e-6, Math.abs(b) * 1e-8);
  return Math.abs(a - b) <= tol;
}

/**
 * Pure helper: upsert one record into an asset's sorted history array (mutates copy, never input).
 * Dedupes by (assetId, date):
 *   - Rejects invalid / sim / no_data records.
 *   - Never lets stale overwrite non-stale.
 *   - Never lets intraday overwrite real close.
 *   - Real close overwrites intraday and marks overwroteIntraday: true + replacedKind: 'intraday'.
 *   - For backfill mode, keeps an existing non-stale close record (only fills missing prevClose/changePct).
 *   - Optional holiday duplicate guard skips a new date whose (close, prevClose) matches the latest prior bar identically.
 */
function upsertAssetRecord(existingList, candidateRaw, options = {}) {
  const candidate = normalizeHistoryRecord(candidateRaw, candidateRaw?.assetId);
  if (!candidate) {
    return { records: Array.isArray(existingList) ? [...existingList] : [], action: 'rejected_invalid', record: null };
  }

  const list = Array.isArray(existingList)
    ? existingList.map(r => ({ ...r })).filter(r => isValidDateStr(r?.date) && isValidPositiveNumber(Number(r?.close)))
    : [];
  list.sort((a, b) => a.date.localeCompare(b.date));

  const idx = list.findIndex(r => r.date === candidate.date);
  if (idx === -1) {
    if (options.rejectDuplicateOfPrev && !candidate.stale) {
      let prev = null;
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i].date < candidate.date) {
          prev = list[i];
          break;
        }
      }
      if (prev && isSamePrice(candidate.close, Number(prev.close))) {
        const bothNoPrev = candidate.prevClose === null && (prev.prevClose === null || prev.prevClose === undefined);
        const samePrev = candidate.prevClose !== null && isValidPositiveNumber(Number(prev.prevClose)) && isSamePrice(candidate.prevClose, Number(prev.prevClose));
        if (bothNoPrev || samePrev) {
          return { records: list, action: 'skipped_duplicate_prev_close', record: null };
        }
      }
    }
    list.push(candidate);
    list.sort((a, b) => a.date.localeCompare(b.date));
    return { records: list, action: 'inserted', record: candidate };
  }

  const prev = list[idx];
  const prevKind = prev.kind === 'intraday' ? 'intraday' : 'close';
  const prevStale = Boolean(prev.stale);

  if (candidate.stale && !prevStale) {
    return { records: list, action: 'kept_fresh', record: prev };
  }

  if (prevKind === 'close' && candidate.kind === 'intraday' && !prevStale) {
    return { records: list, action: 'kept_close', record: prev };
  }

  if (prevKind === 'intraday' && candidate.kind === 'close') {
    const merged = {
      ...candidate,
      prevClose: candidate.prevClose ?? (isValidPositiveNumber(Number(prev.prevClose)) ? Number(prev.prevClose) : null),
      overwroteIntraday: true,
      replacedKind: 'intraday'
    };
    if (merged.changePct === null && merged.prevClose !== null) {
      merged.changePct = computeChangePct(merged.close, merged.prevClose);
    }
    list[idx] = merged;
    return { records: list, action: 'overwrote_intraday', record: merged };
  }

  // Same kind: backfill should not overwrite an existing non-stale close (only enrich missing prevClose/changePct)
  if (options.captureMode === 'backfill' && !prevStale && prevKind === candidate.kind) {
    const needPrev = !isValidPositiveNumber(Number(prev.prevClose)) && candidate.prevClose !== null;
    const prevChgValid = prev.changePct !== null && prev.changePct !== undefined && prev.changePct !== '' && Number.isFinite(Number(prev.changePct));
    const needChg = !prevChgValid && candidate.changePct !== null;
    if (needPrev || needChg) {
      const enriched = {
        ...prev,
        prevClose: needPrev ? candidate.prevClose : prev.prevClose,
        changePct: needChg ? candidate.changePct : prev.changePct
      };
      list[idx] = enriched;
      return { records: list, action: 'enriched_existing', record: enriched };
    }
    return { records: list, action: 'kept_existing', record: prev };
  }

  const updated = {
    ...candidate,
    prevClose: candidate.prevClose ?? (isValidPositiveNumber(Number(prev.prevClose)) ? Number(prev.prevClose) : null),
    ...(prev.overwroteIntraday ? { overwroteIntraday: true, replacedKind: prev.replacedKind || 'intraday' } : {})
  };
  if (updated.changePct === null && updated.prevClose !== null) {
    updated.changePct = computeChangePct(updated.close, updated.prevClose);
  }
  const unchanged =
    isSamePrice(Number(prev.close), updated.close) &&
    prev.source === updated.source &&
    prevStale === updated.stale &&
    prevKind === updated.kind &&
    (prev.prevClose ?? null) === (updated.prevClose ?? null) &&
    (prev.changePct ?? null) === (updated.changePct ?? null);
  if (unchanged) {
    return { records: list, action: 'unchanged', record: prev };
  }
  list[idx] = updated;
  return { records: list, action: 'updated', record: updated };
}

/**
 * Pure helper: derive missing prevClose/changePct along a sorted bar array from adjacent prior close.
 */
function fillPrevCloseAndChangePct(bars) {
  if (!Array.isArray(bars) || bars.length === 0) return [];
  const sorted = [...bars].sort((a, b) => a.date.localeCompare(b.date));
  return sorted.map((bar, i) => {
    const prev = i > 0 ? sorted[i - 1] : null;
    const prevClose = isValidPositiveNumber(bar.prevClose)
      ? bar.prevClose
      : (prev && isValidPositiveNumber(prev.close) ? prev.close : null);
    const changePct = Number.isFinite(bar.changePct)
      ? Number(bar.changePct.toFixed(2))
      : computeChangePct(bar.close, prevClose);
    return { ...bar, prevClose, changePct };
  });
}

/**
 * Pure helper: merge daily bars from multiple providers, deduplicating by date
 * (earlier/higher-priority provider wins on same date) and filling missing prevClose/changePct
 * across the stitched timeline.
 */
function mergeDailyBars(baseBars, incomingBars, options = {}) {
  const byDate = new Map();
  for (const bar of Array.isArray(baseBars) ? baseBars : []) {
    if (!bar || !isValidDateStr(bar.date) || !isValidPositiveNumber(Number(bar.close))) continue;
    byDate.set(bar.date, { ...bar });
  }
  let addedFromIncoming = 0;
  for (const bar of Array.isArray(incomingBars) ? incomingBars : []) {
    if (!bar || !isValidDateStr(bar.date) || !isValidPositiveNumber(Number(bar.close))) continue;
    if (!byDate.has(bar.date)) {
      byDate.set(bar.date, { ...bar });
      addedFromIncoming += 1;
    }
  }
  const merged = fillPrevCloseAndChangePct([...byDate.values()]);
  const maxDays = Number(options.maxDays);
  const bars = Number.isFinite(maxDays) && maxDays > 0 ? merged.slice(-maxDays) : merged;
  return { bars, addedFromIncoming };
}

/**
 * Pure helper: build expected dates for gap detection over the trailing window ending at endDateStr.
 */
function buildExpectedDates(assetId, days, endDate = new Date(), calendarOverrides) {
  const id = normalizeAssetId(assetId);
  const meta = getAssetTimezoneMeta(id);
  const n = Math.max(MIN_QUERY_DAYS, Math.min(MAX_QUERY_DAYS, Math.round(Number(days) || DEFAULT_QUERY_DAYS)));
  const dt = endDate instanceof Date ? endDate : new Date(endDate);
  const localEnd = meta.calendarPolicy === 'a_share'
    ? getBeijingParts(dt).dateStr
    : getLocalTimeParts(dt, meta.timezone).dateStr;

  const dates = [];
  let cursor = localEnd;
  let guard = 0;
  while (dates.length < n && guard < n * 3 + 60) {
    guard += 1;
    if (meta.calendarPolicy === 'a_share') {
      const checkDt = new Date(`${cursor}T12:00:00+08:00`);
      if (isTradingDay(checkDt, calendarOverrides)) {
        dates.push(cursor);
      }
    } else if (meta.calendarPolicy === 'crypto_24x7') {
      dates.push(cursor);
    } else {
      const wd = getWeekdayUtc(cursor);
      if (wd !== 0 && wd !== 6) {
        dates.push(cursor);
      }
    }
    cursor = addDaysUtc(cursor, -1);
    if (!cursor) break;
  }
  return dates.reverse();
}

/**
 * Pure helper: detect missing dates in a recorded asset history against expected calendar dates.
 */
function detectHistoryGaps(assetId, records, days = DEFAULT_QUERY_DAYS, endDate = new Date(), calendarOverrides) {
  const id = normalizeAssetId(assetId);
  const meta = getAssetTimezoneMeta(id);
  const expectedDates = buildExpectedDates(id, days, endDate, calendarOverrides);
  const presentDates = new Set(
    (Array.isArray(records) ? records : [])
      .filter(r => r && !r.stale && isValidDateStr(r.date) && isValidPositiveNumber(Number(r.close)))
      .map(r => r.date)
  );
  const gaps = expectedDates.filter(d => !presentDates.has(d));
  const gapNote = meta.calendarPolicy === 'a_share'
    ? '按 A 股交易所交易日历计算（已剔除周末/法定节假日/补班日）'
    : (meta.calendarPolicy === 'crypto_24x7'
      ? (gaps.length > 0 && gaps.every(d => { const wd = getWeekdayUtc(d); return wd === 0 || wd === 6; })
        ? '7x24 加密市场按自然日（UTC）计算（缺失日期均为周末，若来自期货回退源属正常交易日口径差异）'
        : '7x24 加密市场按自然日（UTC）计算')
      : '基于工作日估算（未内置外国法定节假日表），部分缺口可能为当地市场休市');
  return {
    expectedCount: expectedDates.length,
    presentInWindowCount: expectedDates.length - gaps.length,
    gaps,
    gapCount: gaps.length,
    gapNote
  };
}

/**
 * Record daily close (or intraday) snapshots from live quotes into macro-daily-history.json.
 * Respects A-share tradingCalendar, global timezone rules, and holiday duplicate-price guard.
 */
function recordDailySnapshotsFromQuotes(quotes, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const nowIso = now.toISOString();
  const closeOnly = options.closeOnly !== false;
  const allowIntraday = options.allowIntraday === true || !closeOnly;
  const calendarOverrides = options.calendarOverrides;
  const assetList = Array.isArray(options.assets) && options.assets.length > 0
    ? options.assets
    : DEFAULT_HISTORY_ASSETS;
  const quoteById = new Map();
  for (const q of Array.isArray(quotes) ? quotes : []) {
    if (q && q.id) quoteById.set(normalizeAssetId(q.id), q);
  }

  const store = options.store ? options.store : readMacroDailyHistoryStore();
  let dirty = false;
  const results = {};

  for (const asset of assetList) {
    const id = normalizeAssetId(asset?.id);
    if (!id) continue;
    const schedMeta = resolveSnapshotMetaForAsset(id, now, calendarOverrides);
    if (!schedMeta.shouldWrite) {
      results[id] = { status: schedMeta.status, reason: schedMeta.reason, date: schedMeta.date, holidayName: schedMeta.holidayName };
      continue;
    }
    if (closeOnly && !allowIntraday && schedMeta.kind !== 'close') {
      results[id] = { status: 'skipped_before_close', reason: schedMeta.reason, date: schedMeta.date, kind: schedMeta.kind };
      continue;
    }

    const q = quoteById.get(id);
    if (!q || q.stale === true || !isUsableSource(q.source) || !isValidPositiveNumber(Number(q.price))) {
      results[id] = {
        status: 'skipped_no_fresh_quote',
        reason: q?.stale ? '报价已标 stale，拒绝写入新日线' : '无有效实时报价，拒绝写入',
        date: schedMeta.date
      };
      continue;
    }

    const candidate = {
      assetId: id,
      date: schedMeta.date,
      close: Number(q.price),
      prevClose: isValidPositiveNumber(Number(q.prevClose)) ? Number(q.prevClose) : null,
      changePct: (q.changePct !== null && q.changePct !== undefined && q.changePct !== '' && Number.isFinite(Number(q.changePct)))
        ? Number(q.changePct)
        : null,
      source: String(q.source).trim().toLowerCase(),
      recordedAt: nowIso,
      kind: options.forceKind === 'intraday' || options.forceKind === 'close' ? options.forceKind : schedMeta.kind,
      timezone: schedMeta.timezone,
      dateBasis: schedMeta.dateBasis,
      stale: false
    };

    const existing = store.records[id] || [];
    const up = upsertAssetRecord(existing, candidate, {
      captureMode: 'snapshot',
      rejectDuplicateOfPrev: schedMeta.calendarPolicy !== 'a_share'
    });
    if (up.action === 'inserted' || up.action === 'updated' || up.action === 'overwrote_intraday' || up.action === 'enriched_existing') {
      store.records[id] = up.records;
      dirty = true;
    }
    results[id] = {
      status: up.action,
      date: schedMeta.date,
      kind: up.record?.kind || candidate.kind,
      source: up.record?.source || candidate.source,
      overwroteIntraday: Boolean(up.record?.overwroteIntraday)
    };
  }

  if (dirty && !options.dryRun) {
    writeMacroDailyHistoryStore(store, now);
  }
  return { dirty, results, store };
}

// --- Backfill Parsers (pure functions, unit-tested without network) ---

/**
 * Pure parser: Yahoo Finance v8 chart JSON (interval=1d) -> normalized daily bar array.
 * Deduplicates multiple bars sharing the same local market date (keeps the last valid close).
 */
function parseYahooDailyChart(json, assetId, options = {}) {
  const id = normalizeAssetId(assetId);
  const result = json?.chart?.result?.[0];
  if (!result || typeof result !== 'object') return [];
  const timestamps = Array.isArray(result.timestamp) ? result.timestamp : [];
  const closes = Array.isArray(result?.indicators?.quote?.[0]?.close)
    ? result.indicators.quote[0].close
    : [];
  const meta = getAssetTimezoneMeta(id);
  const timeZone = options.timezone || result?.meta?.exchangeTimezoneName || meta.timezone;
  const recordedAt = options.recordedAt || new Date().toISOString();

  const byDate = new Map();
  for (let i = 0; i < Math.min(timestamps.length, closes.length); i++) {
    const tsSec = Number(timestamps[i]);
    const close = Number(closes[i]);
    if (!Number.isFinite(tsSec) || tsSec <= 0 || !isValidPositiveNumber(close)) continue;
    const date = formatTsInTimezone(tsSec * 1000, timeZone);
    if (!isValidDateStr(date)) continue;
    byDate.set(date, {
      assetId: id,
      date,
      close: roundPrice(close),
      prevClose: null,
      changePct: null,
      source: 'yahoo',
      recordedAt,
      kind: 'close',
      timezone: meta.timezone,
      dateBasis: meta.dateBasis,
      stale: false
    });
  }
  return fillPrevCloseAndChangePct([...byDate.values()]);
}

/**
 * Pure parser: Tencent web.ifzq.gtimg.cn fqkline JSON -> normalized daily bar array.
 */
function parseTencentDailyKline(json, symbol, assetId, options = {}) {
  const id = normalizeAssetId(assetId);
  const node = json?.data?.[symbol];
  const rows = Array.isArray(node?.qfqday)
    ? node.qfqday
    : (Array.isArray(node?.day) ? node.day : []);
  if (rows.length === 0) return [];
  const meta = getAssetTimezoneMeta(id);
  const recordedAt = options.recordedAt || new Date().toISOString();
  const byDate = new Map();

  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 3) continue;
    const date = String(row[0] || '').trim().slice(0, 10);
    const close = Number(row[2]);
    if (!isValidDateStr(date) || !isValidPositiveNumber(close)) continue;
    byDate.set(date, {
      assetId: id,
      date,
      close: roundPrice(close),
      prevClose: null,
      changePct: null,
      source: 'tencent',
      recordedAt,
      kind: 'close',
      timezone: meta.timezone,
      dateBasis: meta.dateBasis,
      stale: false
    });
  }
  return fillPrevCloseAndChangePct([...byDate.values()]);
}

/**
 * Pure parser: Sina GlobalFuturesService.getGlobalFuturesDailyKLine response (JSON or JSONP)
 * without using eval / Function.
 */
function parseSinaGlobalFuturesDailyKLine(text, assetId, options = {}) {
  const id = normalizeAssetId(assetId);
  const raw = String(text || '').trim();
  if (!raw) return [];
  const meta = getAssetTimezoneMeta(id);
  const recordedAt = options.recordedAt || new Date().toISOString();
  const byDate = new Map();

  // Attempt direct JSON or JSONP array extraction
  let rows = null;
  const startIdx = raw.indexOf('[');
  const endIdx = raw.lastIndexOf(']');
  if (startIdx !== -1 && endIdx > startIdx) {
    const arrayText = raw.slice(startIdx, endIdx + 1);
    try {
      rows = JSON.parse(arrayText);
    } catch {
      // Handle JS object literals with unquoted keys (e.g., {date:"2026-12-31",close:"12800"})
      const quoted = arrayText.replace(/([{,]\s*)([A-Za-z_][A-Za-z0-9_]*)\s*:/g, '$1"$2":');
      try {
        rows = JSON.parse(quoted);
      } catch {
        rows = null;
      }
    }
  }

  if (Array.isArray(rows)) {
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const date = String(row.date || row.d || '').trim().slice(0, 10);
      const close = Number(row.close ?? row.c);
      if (!isValidDateStr(date) || !isValidPositiveNumber(close)) continue;
      byDate.set(date, {
        assetId: id,
        date,
        close: roundPrice(close),
        prevClose: null,
        changePct: null,
        source: 'sina',
        recordedAt,
        kind: 'close',
        timezone: meta.timezone,
        dateBasis: meta.dateBasis,
        stale: false
      });
    }
  }
  return fillPrevCloseAndChangePct([...byDate.values()]);
}

/**
 * Pure parser: Sina NewForexService.getDayKLine response (pipe-separated date,open,low,high,close).
 */
function parseSinaForexDailyKLine(text, assetId, options = {}) {
  const id = normalizeAssetId(assetId);
  const raw = String(text || '').trim();
  if (!raw) return [];
  const meta = getAssetTimezoneMeta(id);
  const recordedAt = options.recordedAt || new Date().toISOString();
  const byDate = new Map();

  const match = raw.match(/"([^"]*)"/);
  const body = match ? match[1] : raw;
  for (const chunk of body.split('|')) {
    const f = chunk.trim().split(',');
    if (f.length < 5) continue;
    const date = f[0].trim().slice(0, 10);
    const close = Number(f[4]);
    if (!isValidDateStr(date) || !isValidPositiveNumber(close)) continue;
    byDate.set(date, {
      assetId: id,
      date,
      close: roundPrice(close),
      prevClose: null,
      changePct: null,
      source: 'sina',
      recordedAt,
      kind: 'close',
      timezone: meta.timezone,
      dateBasis: meta.dateBasis,
      stale: false
    });
  }
  return fillPrevCloseAndChangePct([...byDate.values()]);
}

/**
 * Pure parser: Eastmoney push2his kline JSON (fallback only, never sole source).
 */
function parseEastmoneyDailyKline(json, assetId, options = {}) {
  const id = normalizeAssetId(assetId);
  const klines = json?.data?.klines;
  if (!Array.isArray(klines) || klines.length === 0) return [];
  const meta = getAssetTimezoneMeta(id);
  const recordedAt = options.recordedAt || new Date().toISOString();
  const byDate = new Map();

  for (const line of klines) {
    const parts = String(line || '').split(',');
    if (parts.length < 3) continue;
    const date = parts[0].trim().slice(0, 10);
    const close = Number(parts[2]);
    if (!isValidDateStr(date) || !isValidPositiveNumber(close)) continue;
    byDate.set(date, {
      assetId: id,
      date,
      close: roundPrice(close),
      prevClose: null,
      changePct: null,
      source: 'eastmoney',
      recordedAt,
      kind: 'close',
      timezone: meta.timezone,
      dateBasis: meta.dateBasis,
      stale: false
    });
  }
  return fillPrevCloseAndChangePct([...byDate.values()]);
}

// --- Network Fetchers (reusing verified URL patterns from macroMonitor.js / server.js) ---

async function fetchWithTimeout(url, headers, fetchFn, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchFn(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0', ...(headers || {}) }
    });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchYahooDailyBars(asset, days, deps) {
  const sym = YAHOO_DAILY_SYMBOL_MAP[asset.id];
  if (!sym) return null;
  const range = days > 180 ? '1y' : (days > 65 ? '6mo' : '3mo');
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=${range}&interval=1d`;
  const res = await fetchWithTimeout(url, {}, deps.fetchFn);
  if (!res.ok) throw createHttpError('Yahoo Daily', res.status);
  const json = await res.json();
  return parseYahooDailyChart(json, asset.id, { recordedAt: deps.nowIso });
}

async function fetchTencentDailyBars(asset, days, deps) {
  const sym = TENCENT_DAILY_SYMBOL_MAP[asset.id];
  if (!sym) return null;
  const count = Math.min(200, Math.max(days + 10, 70));
  const url = `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${encodeURIComponent(sym)},day,,,${count},qfq`;
  const res = await fetchWithTimeout(url, { Referer: 'https://gu.qq.com/' }, deps.fetchFn);
  if (!res.ok) throw createHttpError('Tencent Daily', res.status);
  const json = await res.json();
  return parseTencentDailyKline(json, sym, asset.id, { recordedAt: deps.nowIso });
}

async function fetchSinaDailyBars(asset, _days, deps) {
  const futSym = SINA_FUTURES_DAILY_MAP[asset.id];
  if (futSym) {
    const url = `https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20_x=/GlobalFuturesService.getGlobalFuturesDailyKLine?symbol=${encodeURIComponent(futSym)}`;
    const res = await fetchWithTimeout(url, { Referer: 'https://finance.sina.com.cn' }, deps.fetchFn);
    if (!res.ok) throw createHttpError('Sina Futures Daily', res.status);
    const text = await res.text();
    return parseSinaGlobalFuturesDailyKLine(text, asset.id, { recordedAt: deps.nowIso });
  }
  const fxSym = SINA_FOREX_DAILY_MAP[asset.id];
  if (fxSym) {
    const url = `https://vip.stock.finance.sina.com.cn/forex/api/jsonp.php/var%20_x=/NewForexService.getDayKLine?symbol=${encodeURIComponent(fxSym)}`;
    const res = await fetchWithTimeout(url, { Referer: 'https://finance.sina.com.cn' }, deps.fetchFn);
    if (!res.ok) throw createHttpError('Sina Forex Daily', res.status);
    const text = await res.text();
    return parseSinaForexDailyKLine(text, asset.id, { recordedAt: deps.nowIso });
  }
  return null;
}

async function fetchEastmoneyDailyBars(asset, days, deps) {
  if (!asset.secid || !String(asset.secid).includes('.') || String(asset.secid).startsWith('yahoo.')) {
    return null;
  }
  const count = Math.min(200, Math.max(days + 10, 70));
  const url = `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${encodeURIComponent(asset.secid)}&ut=fa5fd1943c7b386f172d6893dbfba10b&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57&klt=101&fqt=1&end=20500101&lmt=${count}`;
  const res = await fetchWithTimeout(url, { Referer: 'https://quote.eastmoney.com/' }, deps.fetchFn);
  if (!res.ok) throw createHttpError('Eastmoney Daily', res.status);
  const json = await res.json();
  return parseEastmoneyDailyKline(json, asset.id, { recordedAt: deps.nowIso });
}

function getProviderOrderForAsset(assetId) {
  const id = normalizeAssetId(assetId);
  if (id === 'CN00Y') return ['sina', 'eastmoney'];
  if (id === 'HSTECH') return ['tencent', 'eastmoney'];
  if (id === 'USDCNH') return ['sina', 'yahoo', 'eastmoney'];
  if (id === 'NDX' || id === 'SPX' || id === 'HSI') {
    return ['yahoo', 'tencent', 'eastmoney'];
  }
  if (SINA_FUTURES_DAILY_MAP[id] || SINA_FOREX_DAILY_MAP[id]) {
    return ['yahoo', 'sina', 'eastmoney'];
  }
  return ['yahoo', 'eastmoney'];
}

/**
 * Pure helper: minimum bar count required before accepting backfill result without trying
 * subsequent providers (defaults to ceil(targetDays * 0.5)).
 */
function getBackfillMinSufficientBars(targetDays = DEFAULT_BACKFILL_DAYS, ratio = DEFAULT_SPARSE_SOURCE_RATIO) {
  const target = Math.max(MIN_QUERY_DAYS, Math.min(MAX_QUERY_DAYS, Math.round(Number(targetDays) || DEFAULT_BACKFILL_DAYS)));
  const r = Number.isFinite(Number(ratio)) ? Math.max(0, Math.min(1, Number(ratio))) : DEFAULT_SPARSE_SOURCE_RATIO;
  return Math.max(1, Math.ceil(target * r));
}

/**
 * Pure helper: compute upstream fetch window size for an asset given target stored days.
 * 7x24 / global 24h assets expand the request window (e.g., 60 -> 90 days) so weekend /
 * holiday boundaries never truncate the trailing target window before slicing back to `targetDays`.
 */
function getBackfillRequestDays(assetId, targetDays = DEFAULT_BACKFILL_DAYS) {
  const target = Math.max(MIN_QUERY_DAYS, Math.min(MAX_QUERY_DAYS, Math.round(Number(targetDays) || DEFAULT_BACKFILL_DAYS)));
  const meta = getAssetTimezoneMeta(assetId);
  if (meta.calendarPolicy === 'crypto_24x7' || meta.calendarPolicy === 'global_24h') {
    return Math.min(MAX_QUERY_DAYS, Math.max(target, Math.ceil(target * 1.5)));
  }
  return target;
}

function isProviderEligibleForAsset(provider, asset) {
  const id = asset.id;
  if (provider === 'yahoo') return Boolean(YAHOO_DAILY_SYMBOL_MAP[id]);
  if (provider === 'tencent') return Boolean(TENCENT_DAILY_SYMBOL_MAP[id]);
  if (provider === 'sina') return Boolean(SINA_FUTURES_DAILY_MAP[id] || SINA_FOREX_DAILY_MAP[id]);
  if (provider === 'eastmoney') return Boolean(asset.secid && !String(asset.secid).startsWith('yahoo.'));
  return false;
}

function defaultSleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Backfill up to `days` (default 60) of daily history per asset with provider failover,
 * clamped request spacing, cooldown guard, gap annotation, and zero fake data.
 */
async function backfillMacroDailyHistory(options = {}) {
  const nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();
  const nowMs = nowFn();
  const nowDate = new Date(nowMs);
  const nowIso = nowDate.toISOString();
  const fetchFn = typeof options.fetchFn === 'function' ? options.fetchFn : global.fetch;
  const sleepFn = typeof options.sleepFn === 'function' ? options.sleepFn : defaultSleep;
  const days = Math.max(MIN_QUERY_DAYS, Math.min(MAX_QUERY_DAYS, Math.round(Number(options.days) || DEFAULT_BACKFILL_DAYS)));
  const minSufficientBars = getBackfillMinSufficientBars(days, options.sparseSourceRatio);
  const gapMs = clampBackfillGapMs(options.gapMs);
  const cooldownMs = clampBackfillCooldownMs(options.cooldownMs);
  const onlyMissing = options.onlyMissing !== false;
  const force = options.force === true;
  const useDiagnostics = options.useDiagnostics !== false;
  const cooldownRetryAttempts = Number.isFinite(Number(options.cooldownRetryAttempts))
    ? Math.max(0, Math.min(5, Math.floor(Number(options.cooldownRetryAttempts))))
    : DEFAULT_COOLDOWN_RETRY_MAX_ATTEMPTS;
  const cooldownRetrySingleWaitMs = Number.isFinite(Number(options.cooldownRetrySingleWaitMs))
    ? Math.max(0, Math.min(60 * 1000, Math.round(Number(options.cooldownRetrySingleWaitMs))))
    : DEFAULT_COOLDOWN_RETRY_SINGLE_WAIT_MS;
  const cooldownRetryTotalWaitMs = Number.isFinite(Number(options.cooldownRetryTotalWaitMs))
    ? Math.max(0, Math.min(180 * 1000, Math.round(Number(options.cooldownRetryTotalWaitMs))))
    : DEFAULT_COOLDOWN_RETRY_TOTAL_WAIT_MS;
  const calendarOverrides = options.calendarOverrides;
  const assets = Array.isArray(options.assets) && options.assets.length > 0
    ? options.assets
    : DEFAULT_HISTORY_ASSETS;

  if (!force && lastBackfillAttemptMs > 0 && (nowMs - lastBackfillAttemptMs) < cooldownMs) {
    return {
      skipped: true,
      reason: 'cooldown',
      cooldownRemainingMs: cooldownMs - (nowMs - lastBackfillAttemptMs),
      assets: {}
    };
  }
  if (inFlightBackfill) {
    return inFlightBackfill;
  }

  const run = (async () => {
    lastBackfillAttemptMs = nowMs;
    const store = options.store ? options.store : readMacroDailyHistoryStore();
    const providerFns = {
      yahoo: fetchYahooDailyBars,
      tencent: fetchTencentDailyBars,
      sina: fetchSinaDailyBars,
      eastmoney: fetchEastmoneyDailyBars
    };

    const assetReports = {};
    let storeDirty = false;
    let requestCount = 0;
    let totalCooldownWaitMs = 0;

    for (const rawAsset of assets) {
      const id = normalizeAssetId(rawAsset?.id);
      if (!id) continue;
      const asset = getAssetInfo(id, assets);
      const existing = Array.isArray(store.records[id]) ? store.records[id] : [];
      const requestDays = getBackfillRequestDays(id, days);
      const preGap = detectHistoryGaps(id, existing, days, nowDate, calendarOverrides);

      if (onlyMissing && !force && preGap.gapCount === 0) {
        assetReports[id] = {
          status: 'complete',
          source: null,
          sources: [],
          sourceCounts: {},
          requestDays,
          fetchedCount: 0,
          addedCount: 0,
          gaps: [],
          gapCount: 0,
          gapNote: preGap.gapNote,
          attemptedSources: [],
          cooldownWaitMs: 0,
          error: null
        };
        continue;
      }

      const order = Array.isArray(options.providerOrderOverride) && options.providerOrderOverride.length > 0
        ? options.providerOrderOverride
        : getProviderOrderForAsset(id);

      let mergedBars = [];
      const successfulProviders = [];
      const sourceCounts = {};
      const attemptedSources = [];
      const errors = [];
      const coolingCandidates = [];
      let assetCooldownWaitMs = 0;

      const tryProvider = async (provider, isRetry) => {
        const fn = providerFns[provider];
        if (requestCount > 0 && gapMs > 0) {
          await sleepFn(gapMs);
        }
        requestCount += 1;
        attemptedSources.push(isRetry ? `${provider}:retry` : provider);

        const started = nowFn();
        try {
          const bars = await fn(asset, requestDays, { fetchFn, nowIso });
          if (Array.isArray(bars) && bars.length > 0) {
            if (useDiagnostics) recordSourceSuccess(provider, { latencyMs: Math.max(0, nowFn() - started), now: nowFn() });
            sourceCounts[provider] = Math.max(sourceCounts[provider] || 0, bars.length);
            if (!successfulProviders.includes(provider)) successfulProviders.push(provider);
            mergedBars = mergeDailyBars(mergedBars, bars).bars;
            if (mergedBars.length >= minSufficientBars) {
              return true;
            }
            console.warn(`[macroDailyHistory] ${provider} 返回稀疏日线 asset=${id} count=${bars.length} (merged=${mergedBars.length}/${days}, min=${minSufficientBars})，继续尝试后续源`);
            return false;
          }
          const emptyErr = new Error(`${provider} 返回空日线`);
          emptyErr.kind = 'empty';
          throw emptyErr;
        } catch (err) {
          const msg = err?.message || String(err);
          errors.push(`${isRetry ? `${provider}:retry` : provider}: ${msg}`);
          if (useDiagnostics) {
            if (err?.httpStatus === 404) {
              console.warn(`[macroDailyHistory] ${provider} 符号不存在 (HTTP 404) asset=${id}，不触发全局源冷却`);
            } else {
              recordSourceFailure(provider, err, {
                latencyMs: Math.max(0, nowFn() - started),
                httpStatus: err?.httpStatus,
                now: nowFn()
              });
            }
          }
          return false;
        }
      };

      // Pass 1: try all non-cooling eligible providers in order until merged bars reach minSufficientBars.
      for (const provider of order) {
        const fn = providerFns[provider];
        if (!fn || !isProviderEligibleForAsset(provider, asset)) continue;

        if (useDiagnostics && isSourceCoolingDown(provider, nowFn())) {
          attemptedSources.push(`${provider}:cooling_down`);
          coolingCandidates.push(provider);
          continue;
        }

        const sufficient = await tryProvider(provider, false);
        if (sufficient) break;
      }

      // Pass 2: if merged bars are still below minSufficientBars and eligible providers were skipped
      // solely due to cooling_down, wait boundedly for cooldown expiry and retry instead of stopping sparse/failed.
      if (mergedBars.length < minSufficientBars && useDiagnostics && coolingCandidates.length > 0 && cooldownRetryAttempts > 0) {
        let remainingCooling = [...coolingCandidates];
        let retryCount = 0;

        while (mergedBars.length < minSufficientBars && remainingCooling.length > 0 && retryCount < cooldownRetryAttempts) {
          const withRem = remainingCooling.map(provider => ({
            provider,
            rem: getCooldownRemainingMs(provider, nowFn())
          }));
          const minRem = Math.min(...withRem.map(item => item.rem));
          const maxAllowedRem = Math.max(
            0,
            Math.min(cooldownRetrySingleWaitMs, cooldownRetryTotalWaitMs - totalCooldownWaitMs) - COOLDOWN_RETRY_BUFFER_MS
          );
          const affordable = withRem.filter(item => item.rem <= maxAllowedRem);
          if (affordable.length === 0) {
            errors.push(`cooldown_retry: 冷却等待超出预算(min=${minRem}ms, budgetLeft=${Math.max(0, cooldownRetryTotalWaitMs - totalCooldownWaitMs)}ms)`);
            break;
          }
          const affordableMinRem = Math.min(...affordable.map(item => item.rem));
          const preferredSoon = affordable.find(item => item.rem <= affordableMinRem + COOLDOWN_RETRY_TIE_PREFER_MS);
          const next = preferredSoon || affordable.reduce((a, b) => (a.rem <= b.rem ? a : b));

          remainingCooling = remainingCooling.filter(p => p !== next.provider);

          let rem = next.rem;
          let waitedForProvider = 0;
          let budgetExhausted = false;
          let clockStalled = false;

          while (rem > 0) {
            const remainingTotalBudget = cooldownRetryTotalWaitMs - totalCooldownWaitMs;
            const remainingSingleBudget = cooldownRetrySingleWaitMs - waitedForProvider;
            const waitMs = rem + COOLDOWN_RETRY_BUFFER_MS;
            if (waitMs > remainingTotalBudget || waitMs > remainingSingleBudget) {
              budgetExhausted = true;
              break;
            }
            const prevNow = nowFn();
            await sleepFn(waitMs);
            totalCooldownWaitMs += waitMs;
            assetCooldownWaitMs += waitMs;
            waitedForProvider += waitMs;

            const afterRem = getCooldownRemainingMs(next.provider, nowFn());
            if (afterRem >= rem && nowFn() <= prevNow) {
              clockStalled = true;
              break;
            }
            rem = afterRem;
          }

          if (budgetExhausted) {
            errors.push(`${next.provider}: 冷却等待超出预算(${rem}ms remaining)`);
            continue;
          }
          if (clockStalled) {
            errors.push(`${next.provider}: 冷却未解除(${rem}ms remaining)`);
            continue;
          }

          retryCount += 1;
          const sufficient = await tryProvider(next.provider, true);
          if (sufficient) break;
        }
      }

      const chosenBars = mergedBars.length > 0 ? mergedBars.slice(-days) : [];
      const presentSourceSet = new Set(chosenBars.map(b => b.source).filter(Boolean));
      const contributingSources = [];
      for (const s of successfulProviders) {
        if (presentSourceSet.has(s) && !contributingSources.includes(s)) {
          contributingSources.push(s);
        }
      }
      for (const s of presentSourceSet) {
        if (!contributingSources.includes(s)) contributingSources.push(s);
      }
      const chosenSource = contributingSources.length > 0 ? contributingSources.join('+') : null;

      if (chosenBars.length > 0 && chosenSource) {
        let current = existing;
        let addedCount = 0;
        let updatedCount = 0;
        for (const bar of chosenBars) {
          const up = upsertAssetRecord(current, bar, { captureMode: 'backfill' });
          current = up.records;
          if (up.action === 'inserted') addedCount += 1;
          else if (up.action === 'overwrote_intraday' || up.action === 'enriched_existing' || up.action === 'updated') {
            updatedCount += 1;
          }
        }
        if (addedCount > 0 || updatedCount > 0) {
          store.records[id] = current;
          storeDirty = true;
        }
        const postGap = detectHistoryGaps(id, current, days, nowDate, calendarOverrides);
        assetReports[id] = {
          status: postGap.gapCount > 0 ? 'partial' : 'ok',
          source: chosenSource,
          sources: contributingSources,
          sourceCounts,
          requestDays,
          fetchedCount: chosenBars.length,
          addedCount,
          updatedCount,
          gaps: postGap.gaps,
          gapCount: postGap.gapCount,
          gapNote: postGap.gapNote,
          attemptedSources,
          cooldownWaitMs: assetCooldownWaitMs,
          error: errors.length > 0 ? errors.join(' | ') : null
        };
      } else {
        assetReports[id] = {
          status: 'failed',
          source: 'no_data',
          sources: [],
          sourceCounts: {},
          requestDays,
          fetchedCount: 0,
          addedCount: 0,
          updatedCount: 0,
          gaps: preGap.gaps,
          gapCount: preGap.gapCount,
          gapNote: preGap.gapNote,
          attemptedSources,
          cooldownWaitMs: assetCooldownWaitMs,
          error: errors.length > 0 ? errors.join(' | ') : '无可用数据源'
        };
      }

      store.backfill.assets[id] = {
        ...assetReports[id],
        updatedAt: nowIso
      };
    }

    store.backfill.lastRunAt = nowIso;
    if (!options.dryRun && (storeDirty || requestCount > 0)) {
      writeMacroDailyHistoryStore(store, nowDate);
    }

    return {
      skipped: false,
      lastRunAt: nowIso,
      days,
      totalCooldownWaitMs,
      assets: assetReports,
      dirty: storeDirty
    };
  })().finally(() => {
    inFlightBackfill = null;
  });

  inFlightBackfill = run;
  return run;
}

// --- Read-Only Query API Helpers ---

/**
 * Pure validator for GET /api/macro/daily-history?asset=<id>&days=<n>.
 */
function validateDailyHistoryQuery(params = {}, knownAssetIds = DEFAULT_HISTORY_ASSETS.map(a => a.id)) {
  const rawAsset = params.asset !== undefined && params.asset !== null ? String(params.asset).trim() : '';
  const rawDays = params.days !== undefined && params.days !== null ? String(params.days).trim() : '';
  const supportedSet = new Set(
    (Array.isArray(knownAssetIds) ? knownAssetIds : []).map(normalizeAssetId).filter(Boolean)
  );
  for (const a of DEFAULT_HISTORY_ASSETS) supportedSet.add(a.id);

  let assetId = null;
  if (rawAsset !== '') {
    const normalized = normalizeAssetId(rawAsset);
    if (!ASSET_ID_RE.test(normalized)) {
      return {
        ok: false,
        statusCode: 400,
        code: 'INVALID_ASSET',
        error: `非法的资产代码: ${rawAsset}`,
        supportedAssets: [...supportedSet]
      };
    }
    if (!supportedSet.has(normalized)) {
      return {
        ok: false,
        statusCode: 400,
        code: 'INVALID_ASSET',
        error: `未知宏观资产: ${normalized}`,
        supportedAssets: [...supportedSet]
      };
    }
    assetId = normalized;
  }

  let days = DEFAULT_QUERY_DAYS;
  if (rawDays !== '') {
    if (!POSITIVE_INT_RE.test(rawDays)) {
      return {
        ok: false,
        statusCode: 400,
        code: 'INVALID_DAYS',
        error: `days 必须为 ${MIN_QUERY_DAYS}-${MAX_QUERY_DAYS} 的整数`
      };
    }
    const parsed = Number(rawDays);
    if (!Number.isInteger(parsed) || parsed < MIN_QUERY_DAYS || parsed > MAX_QUERY_DAYS) {
      return {
        ok: false,
        statusCode: 400,
        code: 'INVALID_DAYS',
        error: `days 必须为 ${MIN_QUERY_DAYS}-${MAX_QUERY_DAYS} 的整数`
      };
    }
    days = parsed;
  }

  return { ok: true, assetId, days };
}

function buildAssetQueryPayload(assetId, store, days, endDate, calendarOverrides) {
  const info = getAssetInfo(assetId);
  const meta = getAssetTimezoneMeta(assetId);
  const allRows = Array.isArray(store?.records?.[assetId]) ? store.records[assetId] : [];
  const sorted = [...allRows]
    .filter(r => r && isValidDateStr(r.date) && isValidPositiveNumber(Number(r.close)))
    .sort((a, b) => a.date.localeCompare(b.date));
  const records = sorted.slice(-days);
  const sources = [...new Set(records.map(r => r.source).filter(Boolean))];
  const gapInfo = detectHistoryGaps(assetId, sorted, days, endDate, calendarOverrides);
  const backfill = store?.backfill?.assets?.[assetId] || null;
  return {
    assetId,
    name: info.name,
    category: info.category,
    unit: info.unit,
    timezone: meta.timezone,
    dateBasis: meta.dateBasis,
    calendarPolicy: meta.calendarPolicy,
    days,
    count: records.length,
    sources,
    records,
    gaps: gapInfo.gaps,
    gapCount: gapInfo.gapCount,
    gapNote: gapInfo.gapNote,
    backfill
  };
}

/**
 * Pure read-only query handler backing GET /api/macro/daily-history.
 */
function queryMacroDailyHistory(params = {}, options = {}) {
  const store = options.store ? options.store : readMacroDailyHistoryStore();
  const knownIds = [
    ...DEFAULT_HISTORY_ASSETS.map(a => a.id),
    ...Object.keys(store.records || {})
  ];
  const validation = validateDailyHistoryQuery(params, knownIds);
  if (!validation.ok) {
    return {
      ok: false,
      statusCode: validation.statusCode,
      body: {
        error: validation.error,
        code: validation.code,
        ...(validation.supportedAssets ? { supportedAssets: validation.supportedAssets } : {})
      }
    };
  }

  const endDate = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const calendarOverrides = options.calendarOverrides;

  if (validation.assetId) {
    const payload = buildAssetQueryPayload(validation.assetId, store, validation.days, endDate, calendarOverrides);
    return {
      ok: true,
      statusCode: 200,
      body: {
        ...payload,
        updatedAt: store.updatedAt || null,
        dateConvention: store.dateConvention || DATE_CONVENTION
      }
    };
  }

  const allAssetIds = [...new Set(knownIds.map(normalizeAssetId).filter(Boolean))];
  const assets = {};
  let totalRecords = 0;
  for (const id of allAssetIds) {
    const payload = buildAssetQueryPayload(id, store, validation.days, endDate, calendarOverrides);
    assets[id] = payload;
    totalRecords += payload.count;
  }
  return {
    ok: true,
    statusCode: 200,
    body: {
      days: validation.days,
      assetCount: allAssetIds.length,
      totalRecords,
      updatedAt: store.updatedAt || null,
      dateConvention: store.dateConvention || DATE_CONVENTION,
      backfillLastRunAt: store.backfill?.lastRunAt || null,
      assets
    }
  };
}

/**
 * Start background daily-close snapshot & startup gap-check backfill scheduler.
 * Non-blocking: startup backfill failures are logged and never stop server startup.
 */
function startMacroDailyHistoryScheduler(options = {}) {
  if (schedulerBootTimer) clearTimeout(schedulerBootTimer);
  if (schedulerIntervalTimer) clearInterval(schedulerIntervalTimer);

  const getQuotesFn = typeof options.getQuotesFn === 'function'
    ? options.getQuotesFn
    : async () => {
        const state = getMacroState();
        if (Array.isArray(state?.quotes) && state.quotes.length > 0) return state.quotes;
        const polled = await pollMacroQuotes();
        return polled?.quotes || [];
      };

  const runCloseSnapshotTick = async () => {
    try {
      const quotes = await getQuotesFn();
      if (!Array.isArray(quotes) || quotes.length === 0) return;
      recordDailySnapshotsFromQuotes(quotes, { closeOnly: true, allowIntraday: false });
    } catch (err) {
      console.error('[macroDailyHistory] Snapshot tick failed:', err?.message || err);
    }
  };

  schedulerBootTimer = setTimeout(async () => {
    try {
      await backfillMacroDailyHistory({
        days: DEFAULT_BACKFILL_DAYS,
        onlyMissing: true
      });
    } catch (err) {
      console.error('[macroDailyHistory] Startup backfill failed (non-fatal):', err?.message || err);
    }
    await runCloseSnapshotTick();
  }, Number.isFinite(options.startupDelayMs) ? options.startupDelayMs : STARTUP_BACKFILL_DELAY_MS);

  schedulerIntervalTimer = setInterval(runCloseSnapshotTick, SCHEDULER_CHECK_INTERVAL_MS);
}

function stopMacroDailyHistoryScheduler() {
  if (schedulerBootTimer) {
    clearTimeout(schedulerBootTimer);
    schedulerBootTimer = null;
  }
  if (schedulerIntervalTimer) {
    clearInterval(schedulerIntervalTimer);
    schedulerIntervalTimer = null;
  }
}

function resetMacroDailyHistoryStateForTests() {
  stopMacroDailyHistoryScheduler();
  inFlightBackfill = null;
  lastBackfillAttemptMs = 0;
}

module.exports = {
  HISTORY_FILE_NAME,
  HISTORY_VERSION,
  DATE_CONVENTION,
  DEFAULT_QUERY_DAYS,
  MIN_QUERY_DAYS,
  MAX_QUERY_DAYS,
  DEFAULT_BACKFILL_DAYS,
  DEFAULT_SPARSE_SOURCE_RATIO,
  MIN_BACKFILL_GAP_MS,
  DEFAULT_BACKFILL_GAP_MS,
  MIN_BACKFILL_COOLDOWN_MS,
  DEFAULT_BACKFILL_COOLDOWN_MS,
  DEFAULT_COOLDOWN_RETRY_MAX_ATTEMPTS,
  DEFAULT_COOLDOWN_RETRY_SINGLE_WAIT_MS,
  DEFAULT_COOLDOWN_RETRY_TOTAL_WAIT_MS,
  VIX_MACRO_ASSET,
  ASSET_TIMEZONE_META,
  YAHOO_DAILY_SYMBOL_MAP,
  SINA_FUTURES_DAILY_MAP,
  SINA_FOREX_DAILY_MAP,
  TENCENT_DAILY_SYMBOL_MAP,
  DEFAULT_HISTORY_ASSETS,
  getMacroDailyHistoryFile,
  isValidDateStr,
  normalizeAssetId,
  getAssetTimezoneMeta,
  clampBackfillGapMs,
  clampBackfillCooldownMs,
  createEmptyHistoryStore,
  validateHistoryStoreShape,
  readMacroDailyHistoryStore,
  writeMacroDailyHistoryStore,
  resolveSnapshotMetaForAsset,
  normalizeHistoryRecord,
  upsertAssetRecord,
  fillPrevCloseAndChangePct,
  mergeDailyBars,
  buildExpectedDates,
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
  backfillMacroDailyHistory,
  validateDailyHistoryQuery,
  queryMacroDailyHistory,
  startMacroDailyHistoryScheduler,
  stopMacroDailyHistoryScheduler,
  resetMacroDailyHistoryStateForTests
};
