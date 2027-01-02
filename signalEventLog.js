'use strict';

const path = require('path');
const { getBeijingParts } = require('./tradingCalendar');
const {
  DEFAULT_BACKUP_KEEP,
  resolveDataDir,
  isPlainObject,
  atomicWriteJson,
  readJsonSafe,
  createCorruptDataError
} = require('./dataSafety');

const DEFAULT_DATA_DIR = path.join(__dirname, 'data');
const SIGNAL_EVENT_RETENTION_DAYS = 90;
const SIGNAL_EVENTS_FILENAME = 'signal-events.json';
const SIGNAL_EVENTS_SCHEMA_VERSION = 1;

function getSignalEventsFile() {
  return path.join(resolveDataDir(DEFAULT_DATA_DIR), SIGNAL_EVENTS_FILENAME);
}

function getCutoffDateStr(now = new Date(), retentionDays = SIGNAL_EVENT_RETENTION_DAYS) {
  const days = Number.isInteger(retentionDays) && retentionDays > 0
    ? retentionDays
    : SIGNAL_EVENT_RETENTION_DAYS;
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  const baseMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const cutoffMs = baseMs - days * 24 * 60 * 60 * 1000;
  return getBeijingParts(new Date(cutoffMs)).dateStr;
}

function resolveEventDateStr(event) {
  if (event && typeof event.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(event.date)) {
    return event.date;
  }
  const ts = event?.timestamp ? Date.parse(event.timestamp) : NaN;
  if (Number.isFinite(ts)) {
    return getBeijingParts(new Date(ts)).dateStr;
  }
  return null;
}

function validateSignalEventLogShape(data) {
  if (!isPlainObject(data)) {
    return { ok: false, reason: '信号事件日志根节点必须为对象' };
  }
  if (!Array.isArray(data.events)) {
    return { ok: false, reason: '信号事件日志缺少 events 数组' };
  }
  for (let i = 0; i < data.events.length; i++) {
    const ev = data.events[i];
    if (!isPlainObject(ev)) {
      return { ok: false, reason: `第 ${i} 条信号事件不是对象` };
    }
    if (typeof ev.symbol !== 'string' || !ev.symbol.trim()) {
      return { ok: false, reason: `第 ${i} 条信号事件缺少 symbol` };
    }
    if (typeof ev.screenerId !== 'string' || !ev.screenerId.trim()) {
      return { ok: false, reason: `第 ${i} 条信号事件缺少 screenerId` };
    }
    if (!resolveEventDateStr(ev)) {
      return { ok: false, reason: `第 ${i} 条信号事件缺少有效 date/timestamp` };
    }
  }
  return { ok: true };
}

function readSignalEventLog(options = {}) {
  const filePath = options.filePath || getSignalEventsFile();
  const res = readJsonSafe(filePath, {
    validate: validateSignalEventLogShape,
    label: '信号事件日志'
  });
  if (res.status === 'missing') {
    return {
      version: SIGNAL_EVENTS_SCHEMA_VERSION,
      retentionDays: SIGNAL_EVENT_RETENTION_DAYS,
      updatedAt: null,
      events: []
    };
  }
  if (!res.ok) {
    throw createCorruptDataError('信号事件日志', res, {
      code: 'DATA_FILE_CORRUPT',
      filePath
    });
  }
  return {
    version: SIGNAL_EVENTS_SCHEMA_VERSION,
    retentionDays: Number.isInteger(res.data.retentionDays) && res.data.retentionDays > 0
      ? res.data.retentionDays
      : SIGNAL_EVENT_RETENTION_DAYS,
    updatedAt: res.data.updatedAt || null,
    events: res.data.events
  };
}

function writeSignalEventLog(log, options = {}) {
  const filePath = options.filePath || getSignalEventsFile();
  const retentionDays = Number.isInteger(options.retentionDays) && options.retentionDays > 0
    ? options.retentionDays
    : SIGNAL_EVENT_RETENTION_DAYS;
  const payload = {
    version: SIGNAL_EVENTS_SCHEMA_VERSION,
    retentionDays,
    updatedAt: log?.updatedAt || new Date().toISOString(),
    events: Array.isArray(log?.events) ? log.events : []
  };
  return atomicWriteJson(filePath, payload, {
    backup: true,
    maxBackups: options.maxBackups ?? DEFAULT_BACKUP_KEEP
  });
}

function pruneOldEvents(events, now = new Date(), retentionDays = SIGNAL_EVENT_RETENTION_DAYS) {
  const cutoffDateStr = getCutoffDateStr(now, retentionDays);
  const kept = [];
  let prunedCount = 0;
  for (const ev of (Array.isArray(events) ? events : [])) {
    const dateStr = resolveEventDateStr(ev);
    if (!dateStr || dateStr < cutoffDateStr) {
      prunedCount += 1;
      continue;
    }
    kept.push(dateStr === ev.date ? ev : { ...ev, date: dateStr });
  }
  return { kept, prunedCount, cutoffDateStr };
}

/**
 * Compute same-day multi-screener resonance (distinct screenerId per date+symbol).
 * hitCount >= 2 => isResonance = true.
 */
function annotateResonance(events) {
  const groupMap = new Map();
  for (const ev of (Array.isArray(events) ? events : [])) {
    const dateStr = resolveEventDateStr(ev);
    const sym = ev?.symbol;
    if (!dateStr || !sym) continue;
    const key = `${dateStr}::${sym}`;
    if (!groupMap.has(key)) {
      groupMap.set(key, {
        screenersById: new Map()
      });
    }
    const g = groupMap.get(key);
    const scrId = String(ev.screenerId || '').trim();
    const scrName = String(ev.screenerName || scrId || '未命名策略').trim();
    if (scrId && !g.screenersById.has(scrId)) {
      g.screenersById.set(scrId, scrName);
    }
  }

  return (Array.isArray(events) ? events : []).map(ev => {
    const dateStr = resolveEventDateStr(ev);
    const key = `${dateStr}::${ev?.symbol}`;
    const g = groupMap.get(key);
    const matchedScreeners = g ? [...g.screenersById.values()] : [];
    const hitCount = matchedScreeners.length > 0 ? matchedScreeners.length : 1;
    return {
      ...ev,
      date: dateStr || ev.date,
      hitCount,
      matchedScreeners,
      isResonance: hitCount >= 2
    };
  });
}

/**
 * Sort events: latest date first; within same day, resonant (hitCount>=2) pinned first,
 * then higher hitCount, then higher score, then latest timestamp.
 */
function sortSignalEvents(events) {
  return [...(Array.isArray(events) ? events : [])].sort((a, b) => {
    const dateA = resolveEventDateStr(a) || '';
    const dateB = resolveEventDateStr(b) || '';
    if (dateA !== dateB) return dateB.localeCompare(dateA);

    const resA = a?.isResonance || (Number(a?.hitCount) || 0) >= 2 ? 1 : 0;
    const resB = b?.isResonance || (Number(b?.hitCount) || 0) >= 2 ? 1 : 0;
    if (resA !== resB) return resB - resA;

    const hitA = Number(a?.hitCount) || 1;
    const hitB = Number(b?.hitCount) || 1;
    if (hitA !== hitB) return hitB - hitA;

    const scoreA = Number.isFinite(Number(a?.score)) ? Number(a.score) : -Infinity;
    const scoreB = Number.isFinite(Number(b?.score)) ? Number(b.score) : -Infinity;
    if (scoreA !== scoreB) return scoreB - scoreA;

    const tsA = a?.timestamp ? Date.parse(a.timestamp) : 0;
    const tsB = b?.timestamp ? Date.parse(b.timestamp) : 0;
    return (Number.isFinite(tsB) ? tsB : 0) - (Number.isFinite(tsA) ? tsA : 0);
  });
}

function buildDailySignalEventSummaryFromEvents(events, dateStr, options = {}) {
  const retentionDays = Number.isInteger(options.retentionDays) && options.retentionDays > 0
    ? options.retentionDays
    : SIGNAL_EVENT_RETENTION_DAYS;
  const topN = Number.isInteger(options.topN) && options.topN > 0 ? options.topN : 5;
  const dayEvents = sortSignalEvents(
    annotateResonance(
      (Array.isArray(events) ? events : []).filter(ev => resolveEventDateStr(ev) === dateStr)
    )
  );

  if (dayEvents.length === 0) {
    return {
      status: 'empty',
      date: dateStr,
      retentionDays,
      hitCount: 0,
      uniqueSymbolCount: 0,
      resonanceCount: 0,
      topSymbols: []
    };
  }

  const bySymbol = new Map();
  for (const ev of dayEvents) {
    const sym = ev.symbol;
    if (!bySymbol.has(sym)) {
      bySymbol.set(sym, {
        symbol: sym,
        code: ev.code || sym.slice(2),
        name: ev.name || sym,
        score: Number.isFinite(Number(ev.score)) ? Number(ev.score) : null,
        action: ev.action || '—',
        actionLevel: ev.actionLevel || 'neutral',
        hitCount: ev.hitCount || 1,
        isResonance: Boolean(ev.isResonance),
        matchedScreeners: Array.isArray(ev.matchedScreeners) ? ev.matchedScreeners : [],
        reasons: Array.isArray(ev.reasons) ? ev.reasons.slice(0, 3) : [],
        source: ev.source || 'no_data'
      });
    } else {
      const existing = bySymbol.get(sym);
      if (Number.isFinite(Number(ev.score)) && (!Number.isFinite(existing.score) || Number(ev.score) > existing.score)) {
        existing.score = Number(ev.score);
        existing.action = ev.action || existing.action;
        existing.actionLevel = ev.actionLevel || existing.actionLevel;
      }
    }
  }

  const uniqueList = [...bySymbol.values()].sort((a, b) => {
    const resDiff = (b.isResonance ? 1 : 0) - (a.isResonance ? 1 : 0);
    if (resDiff !== 0) return resDiff;
    const hitDiff = (b.hitCount || 1) - (a.hitCount || 1);
    if (hitDiff !== 0) return hitDiff;
    const scoreA = Number.isFinite(a.score) ? a.score : -Infinity;
    const scoreB = Number.isFinite(b.score) ? b.score : -Infinity;
    return scoreB - scoreA;
  });

  const resonanceCount = uniqueList.filter(x => x.isResonance).length;

  return {
    status: 'ok',
    date: dateStr,
    retentionDays,
    hitCount: dayEvents.length,
    uniqueSymbolCount: uniqueList.length,
    resonanceCount,
    topSymbols: uniqueList.slice(0, topN)
  };
}

/**
 * Record hits from a single runScreener result into data/signal-events.json.
 * Deduplicates by (date, screenerId, symbol), prunes older than retentionDays (90),
 * recomputes same-day resonance (hitCount >= 2 across distinct screeners),
 * sorts with resonant pinned first per day, and writes atomically via dataSafety.
 */
function recordScreenerRunEvents(runResult, options = {}) {
  const now = options.now instanceof Date
    ? options.now
    : (runResult?.runAt ? new Date(runResult.runAt) : new Date());
  const nowIso = Number.isFinite(now.getTime()) ? now.toISOString() : new Date().toISOString();
  const dateStr = getBeijingParts(now).dateStr;
  const retentionDays = Number.isInteger(options.retentionDays) && options.retentionDays > 0
    ? options.retentionDays
    : SIGNAL_EVENT_RETENTION_DAYS;

  const log = readSignalEventLog(options);
  const { kept: nonExpired, prunedCount } = pruneOldEvents(log.events, now, retentionDays);

  const rows = Array.isArray(runResult?.results) ? runResult.results : [];
  const screenerId = String(runResult?.screenerId || '').trim();
  const screenerName = String(runResult?.screenerName || screenerId || '未命名策略').trim();
  const runSource = String(runResult?.source || 'no_data').trim();

  if (!screenerId || rows.length === 0 || runSource === 'no_data') {
    const annotated = sortSignalEvents(annotateResonance(nonExpired));
    if (prunedCount > 0) {
      writeSignalEventLog({ updatedAt: nowIso, events: annotated }, { ...options, retentionDays });
    }
    const daySummary = buildDailySignalEventSummaryFromEvents(annotated, dateStr, { retentionDays });
    return {
      recorded: 0,
      prunedCount,
      resonanceCount: daySummary.resonanceCount,
      totalEvents: annotated.length,
      date: dateStr
    };
  }

  const byKey = new Map();
  for (const ev of nonExpired) {
    const evDate = resolveEventDateStr(ev);
    const key = `${evDate}::${ev.screenerId}::${ev.symbol}`;
    byKey.set(key, ev);
  }

  let recorded = 0;
  for (const row of rows) {
    if (!row || typeof row.symbol !== 'string' || !row.symbol.trim()) continue;
    const sym = row.symbol.trim();
    const key = `${dateStr}::${screenerId}::${sym}`;
    const rowSource = String(row.source || runSource || 'no_data').trim();
    const event = {
      id: `evt-${dateStr}-${screenerId}-${sym}`,
      date: dateStr,
      timestamp: nowIso,
      screenerId,
      screenerName,
      symbol: sym,
      code: row.code || sym.slice(2),
      name: row.name || sym,
      score: Number.isFinite(Number(row.score)) ? Number(row.score) : null,
      action: row.action || '—',
      actionLevel: row.actionLevel || 'neutral',
      price: Number.isFinite(Number(row.price)) ? Number(row.price) : null,
      changePct: Number.isFinite(Number(row.changePct)) ? Number(row.changePct) : null,
      reasons: Array.isArray(row.reasons) ? row.reasons.map(String) : [],
      ...(isPlainObject(row.factorBreakdown) ? { factorBreakdown: row.factorBreakdown } : {}),
      source: rowSource,
      ...(row.klineSource ? { klineSource: String(row.klineSource) } : {}),
      hitCount: 1,
      matchedScreeners: [screenerName],
      isResonance: false
    };
    byKey.set(key, event);
    recorded += 1;
  }

  const merged = sortSignalEvents(annotateResonance([...byKey.values()]));
  writeSignalEventLog({ updatedAt: nowIso, events: merged }, { ...options, retentionDays });
  const daySummary = buildDailySignalEventSummaryFromEvents(merged, dateStr, { retentionDays });

  return {
    recorded,
    prunedCount,
    resonanceCount: daySummary.resonanceCount,
    totalEvents: merged.length,
    date: dateStr
  };
}

function querySignalEvents(options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const retentionDays = Number.isInteger(options.retentionDays) && options.retentionDays > 0
    ? options.retentionDays
    : SIGNAL_EVENT_RETENTION_DAYS;
  const log = readSignalEventLog(options);
  const { kept } = pruneOldEvents(log.events, now, retentionDays);
  const allSorted = sortSignalEvents(annotateResonance(kept));

  const dateFilter = typeof options.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(options.date.trim())
    ? options.date.trim()
    : null;
  const resonanceOnly = Boolean(options.resonanceOnly);
  const daysParam = options.days !== undefined && options.days !== null && options.days !== ''
    ? Math.max(1, Math.min(retentionDays, Math.floor(Number(options.days) || retentionDays)))
    : null;
  const limitParam = options.limit !== undefined && options.limit !== null && options.limit !== ''
    ? Math.max(1, Math.min(500, Math.floor(Number(options.limit) || 100)))
    : 100;

  let filtered = allSorted;
  if (dateFilter) {
    filtered = filtered.filter(ev => ev.date === dateFilter);
  } else if (daysParam !== null) {
    const daysCutoff = getCutoffDateStr(now, daysParam);
    filtered = filtered.filter(ev => ev.date >= daysCutoff);
  }
  if (resonanceOnly) {
    filtered = filtered.filter(ev => ev.isResonance);
  }

  const summaryDate = dateFilter || getBeijingParts(now).dateStr;
  const dailySummary = buildDailySignalEventSummaryFromEvents(allSorted, summaryDate, { retentionDays });

  return {
    retentionDays,
    updatedAt: log.updatedAt,
    total: allSorted.length,
    filteredTotal: filtered.length,
    resonanceTotal: allSorted.filter(ev => ev.isResonance).length,
    dateFilter,
    events: filtered.slice(0, limitParam),
    dailySummary
  };
}

function getDailySignalEventSummary(dateStr, options = {}) {
  const targetDate = typeof dateStr === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateStr)
    ? dateStr
    : getBeijingParts(options.now instanceof Date ? options.now : new Date()).dateStr;
  const log = readSignalEventLog(options);
  const retentionDays = Number.isInteger(options.retentionDays) && options.retentionDays > 0
    ? options.retentionDays
    : SIGNAL_EVENT_RETENTION_DAYS;
  const { kept } = pruneOldEvents(log.events, options.now instanceof Date ? options.now : new Date(), retentionDays);
  return buildDailySignalEventSummaryFromEvents(kept, targetDate, { retentionDays, topN: options.topN });
}

module.exports = {
  SIGNAL_EVENT_RETENTION_DAYS,
  SIGNAL_EVENTS_FILENAME,
  getSignalEventsFile,
  getCutoffDateStr,
  validateSignalEventLogShape,
  readSignalEventLog,
  writeSignalEventLog,
  pruneOldEvents,
  annotateResonance,
  sortSignalEvents,
  buildDailySignalEventSummaryFromEvents,
  recordScreenerRunEvents,
  querySignalEvents,
  getDailySignalEventSummary
};
