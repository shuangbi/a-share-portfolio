'use strict';

/**
 * AIHOT Official Open API Hotspot Monitor
 * Fetches AI hot topics and 24h selected items as event-side context
 * to cross-check against global asset price movements.
 * Read-only reference only — no trading signals or scoring.
 */

const {
  classifySourceError,
  recordSourceSuccess,
  recordSourceFailure,
  summarizeSourceErrors,
  createHttpError
} = require('./datasourceDiagnostics');

const AIHOT_SOURCE_NAME = 'aihot';
const AIHOT_SOURCE_DISPLAY = 'AIHOT';
const AIHOT_SOURCE_SITE_URL = 'https://aihot.news';
const AIHOT_HOT_TOPICS_URL = 'https://aihot.news/api/v1/hot-topics';
const AIHOT_SELECTED_ITEMS_URL = 'https://aihot.news/api/v1/items?mode=selected&window=24h&limit=20';

// Upstream requires User-Agent and gzip/br Accept-Encoding (otherwise HTTP 406)
const AIHOT_HEADERS = Object.freeze({
  'User-Agent': 'aihot-api/2.0.0',
  'Accept-Encoding': 'gzip, br',
  'Accept': 'application/json'
});

// Rate limit: 150 req/hr per IP, fastest 1 min per endpoint -> enforce >= 5 min floor
const MIN_POLL_INTERVAL_MS = 5 * 60 * 1000;
const DEFAULT_POLL_INTERVAL_MS = 5 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 8000;

const A_SHARE_AI_KEYWORDS = Object.freeze([
  '模型',
  '大模型',
  'GPT',
  'Claude',
  'Gemini',
  'Grok',
  'DeepSeek',
  '算力',
  'GPU',
  '芯片',
  '英伟达',
  'NVIDIA',
  '华为',
  '昇腾',
  '出口管制',
  '腾讯',
  '阿里',
  '字节',
  '百度',
  '智谱',
  '月之暗面',
  'Kimi',
  '机器人',
  '具身',
  'Agent'
]);

const AGENT_WORD_RE = /(?<![a-z])agent(?:s|ic)?(?![a-z])/i;
const ASCII_KEYWORD_RE = /^[a-z0-9]+$/i;

function clampPollIntervalMs(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_POLL_INTERVAL_MS;
  return Math.max(MIN_POLL_INTERVAL_MS, Math.round(n));
}

function toOptionalString(val) {
  if (typeof val === 'string') {
    const trimmed = val.trim();
    return trimmed || null;
  }
  if (typeof val === 'number' && Number.isFinite(val)) {
    return String(val);
  }
  return null;
}

function sanitizeHttpUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function normalizeSource(rawSource) {
  if (rawSource && typeof rawSource === 'object' && !Array.isArray(rawSource)) {
    const name = toOptionalString(rawSource.name);
    if (name) return { name };
  }
  const direct = toOptionalString(rawSource);
  return { name: direct || '未知来源' };
}

function normalizeLinks(rawLinks) {
  if (!rawLinks || typeof rawLinks !== 'object' || Array.isArray(rawLinks)) {
    return { original: null, aihot: null, story: null };
  }
  return {
    original: sanitizeHttpUrl(rawLinks.original),
    aihot: sanitizeHttpUrl(rawLinks.aihot),
    story: sanitizeHttpUrl(rawLinks.story)
  };
}

function normalizeCount(val) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') return null;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

function normalizeTimestamp(val) {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (!trimmed) return null;
  if (Number.isNaN(Date.parse(trimmed))) return null;
  return trimmed;
}

function tagAShareRelevance(entry) {
  const parts = [];
  if (entry && typeof entry === 'object') {
    if (typeof entry.title === 'string') parts.push(entry.title);
    if (typeof entry.originalTitle === 'string') parts.push(entry.originalTitle);
    if (typeof entry.summary === 'string') parts.push(entry.summary);
  } else if (typeof entry === 'string') {
    parts.push(entry);
  }

  const text = parts.join(' ');
  if (!text) {
    return { aShareRelevant: false, matchedKeywords: [] };
  }
  const lower = text.toLowerCase();
  const matchedKeywords = [];

  for (const kw of A_SHARE_AI_KEYWORDS) {
    let hit = false;
    if (kw === 'Agent') {
      hit = AGENT_WORD_RE.test(text);
    } else if (ASCII_KEYWORD_RE.test(kw)) {
      hit = lower.includes(kw.toLowerCase());
    } else {
      hit = text.includes(kw);
    }
    if (hit) matchedKeywords.push(kw);
  }

  return {
    aShareRelevant: matchedKeywords.length > 0,
    matchedKeywords
  };
}

function normalizeHotTopic(raw, index = 0) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = toOptionalString(raw.id);
  const storyPublicId = toOptionalString(raw.storyPublicId);
  const title = toOptionalString(raw.title) || toOptionalString(raw.originalTitle);
  const originalTitle = toOptionalString(raw.originalTitle);
  const links = normalizeLinks(raw.links);

  if (!id && !title && !links.original && !links.aihot && !links.story) {
    return null;
  }

  const rawRank = raw.rank;
  const rankNum = rawRank === null || rawRank === undefined || rawRank === '' || typeof rawRank === 'boolean'
    ? NaN
    : Number(rawRank);
  const rank = Number.isInteger(rankNum) && rankNum > 0 ? rankNum : (index + 1);
  const displayTitle = title || '（无标题）';
  const source = normalizeSource(raw.source);
  const tag = tagAShareRelevance({ title: displayTitle, originalTitle });

  return {
    rank,
    id: id || storyPublicId || `topic-${rank}`,
    storyPublicId,
    title: displayTitle,
    source,
    links,
    url: links.original || links.aihot || links.story || null,
    sourceCount: normalizeCount(raw.sourceCount),
    signalCount: normalizeCount(raw.signalCount),
    latestAt: normalizeTimestamp(raw.latestAt),
    aShareRelevant: tag.aShareRelevant,
    matchedKeywords: tag.matchedKeywords
  };
}

function normalizeItem(raw, index = 0) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = toOptionalString(raw.id);
  const title = toOptionalString(raw.title) || toOptionalString(raw.originalTitle);
  const originalTitle = toOptionalString(raw.originalTitle);
  const summary = typeof raw.summary === 'string' ? raw.summary.trim() : '';
  const links = normalizeLinks(raw.links);

  if (!id && !title && !summary && !links.original && !links.aihot) {
    return null;
  }

  const displayTitle = title || '（无标题）';
  const source = normalizeSource(raw.source);
  const tag = tagAShareRelevance({ title: displayTitle, originalTitle, summary });

  return {
    id: id || `item-${index + 1}`,
    title: displayTitle,
    originalTitle,
    summary,
    source,
    links,
    url: links.original || links.aihot || links.story || null,
    publishedAt: normalizeTimestamp(raw.publishedAt),
    discoveredAt: normalizeTimestamp(raw.discoveredAt),
    aShareRelevant: tag.aShareRelevant,
    matchedKeywords: tag.matchedKeywords
  };
}

function sortRelevantFirst(list, tieBreak) {
  return list
    .map((entry, idx) => ({ entry, idx }))
    .sort((a, b) => {
      if (a.entry.aShareRelevant !== b.entry.aShareRelevant) {
        return a.entry.aShareRelevant ? -1 : 1;
      }
      const cmp = tieBreak(a.entry, b.entry);
      return cmp !== 0 ? cmp : (a.idx - b.idx);
    })
    .map(w => w.entry);
}

function parseHotTopicsPayload(json) {
  if (!json || typeof json !== 'object' || !Array.isArray(json.items)) {
    return [];
  }
  const normalized = [];
  for (let i = 0; i < json.items.length; i++) {
    const entry = normalizeHotTopic(json.items[i], i);
    if (entry) normalized.push(entry);
  }
  return sortRelevantFirst(normalized, (a, b) => a.rank - b.rank);
}

function parseItemsPayload(json) {
  if (!json || typeof json !== 'object' || !Array.isArray(json.items)) {
    return [];
  }
  const normalized = [];
  for (let i = 0; i < json.items.length; i++) {
    const entry = normalizeItem(json.items[i], i);
    if (entry) normalized.push(entry);
  }
  return sortRelevantFirst(normalized, (a, b) => {
    const tsA = Date.parse(a.publishedAt || a.discoveredAt || '') || 0;
    const tsB = Date.parse(b.publishedAt || b.discoveredAt || '') || 0;
    return tsB - tsA;
  });
}

function readHeaderValue(headers, name) {
  if (!headers) return null;
  const target = String(name).toLowerCase();
  if (typeof headers.get === 'function') {
    const v = headers.get(name) || headers.get(target);
    return typeof v === 'string' && v.trim() ? v.trim() : null;
  }
  if (typeof headers === 'object') {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === target && typeof v === 'string' && v.trim()) {
        return v.trim();
      }
    }
  }
  return null;
}

function createAihotMonitor(options = {}) {
  const fetchFn = typeof options.fetchFn === 'function' ? options.fetchFn : globalThis.fetch;
  const nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();
  const pollIntervalMs = clampPollIntervalMs(options.pollIntervalMs);
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
    ? Number(options.timeoutMs)
    : REQUEST_TIMEOUT_MS;
  const diagnostics = options.diagnostics || {
    recordSourceSuccess,
    recordSourceFailure,
    summarizeSourceErrors,
    classifySourceError
  };

  const hotTopicsCache = { data: [], etag: null, fetchedAt: null };
  const itemsCache = { data: [], etag: null, fetchedAt: null };

  let fetchedAt = null;
  let stale = false;
  let lastError = null;
  let lastAttemptAt = null;
  let inFlightPoll = null;
  let bootTimer = null;
  let pollTimer = null;

  function resolveNowMs() {
    const val = nowFn();
    return typeof val === 'number' && Number.isFinite(val) ? val : Date.now();
  }

  async function fetchEndpoint(url, cacheSlot, parseFn, label) {
    if (typeof fetchFn !== 'function') {
      throw new Error('AIHOT fetch 不可用');
    }
    const headers = { ...AIHOT_HEADERS };
    if (cacheSlot.etag) {
      headers['If-None-Match'] = cacheSlot.etag;
    }

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      const res = await fetchFn(url, {
        method: 'GET',
        headers,
        ...(controller ? { signal: controller.signal } : {})
      });
      if (!res || typeof res !== 'object') {
        const emptyErr = new Error(`${label} 空响应`);
        emptyErr.kind = 'empty';
        throw emptyErr;
      }

      if (res.status === 304) {
        const updatedEtag = readHeaderValue(res.headers, 'etag');
        if (updatedEtag) cacheSlot.etag = updatedEtag;
        return { status: 'not_modified', data: cacheSlot.data };
      }

      if (!res.ok) {
        throw createHttpError(label, res.status);
      }

      let json;
      try {
        json = await res.json();
      } catch {
        throw new Error(`${label} JSON 解析失败`);
      }

      if (!json || typeof json !== 'object' || !Array.isArray(json.items)) {
        const emptyErr = new Error(`${label} 响应缺少 items 数组`);
        emptyErr.kind = 'empty';
        throw emptyErr;
      }

      const parsed = parseFn(json);
      const etag = readHeaderValue(res.headers, 'etag');
      const nowIso = new Date(resolveNowMs()).toISOString();
      cacheSlot.data = parsed;
      cacheSlot.etag = etag;
      cacheSlot.fetchedAt = nowIso;
      return { status: 'updated', data: parsed, fetchedAt: nowIso };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function getState() {
    let sourceErrorSummary = '';
    try {
      if (typeof diagnostics.summarizeSourceErrors === 'function') {
        sourceErrorSummary = diagnostics.summarizeSourceErrors([AIHOT_SOURCE_NAME]) || '';
      }
    } catch {
      sourceErrorSummary = '';
    }
    return {
      fetchedAt,
      stale: Boolean(stale),
      hotTopics: hotTopicsCache.data.map(item => ({ ...item, source: { ...item.source }, links: { ...item.links }, matchedKeywords: [...item.matchedKeywords] })),
      items: itemsCache.data.map(item => ({ ...item, source: { ...item.source }, links: { ...item.links }, matchedKeywords: [...item.matchedKeywords] })),
      source: AIHOT_SOURCE_DISPLAY,
      error: lastError,
      sourceErrorSummary
    };
  }

  function getTopAiHeadlines(limit = 3) {
    const n = Number.isInteger(limit) && limit > 0 ? limit : 3;
    const pool = hotTopicsCache.data.length > 0 ? hotTopicsCache.data : itemsCache.data;
    if (!Array.isArray(pool) || pool.length === 0) return [];
    return pool.slice(0, n).map(entry => ({
      title: entry.title,
      source: entry.source?.name || AIHOT_SOURCE_DISPLAY,
      url: sanitizeHttpUrl(entry.links?.original)
        || sanitizeHttpUrl(entry.links?.aihot)
        || sanitizeHttpUrl(entry.links?.story)
        || null
    }));
  }

  async function poll({ force = false } = {}) {
    if (inFlightPoll) return inFlightPoll;
    const startMs = resolveNowMs();
    if (!force && lastAttemptAt !== null && (startMs - lastAttemptAt) < pollIntervalMs) {
      return getState();
    }

    lastAttemptAt = startMs;
    inFlightPoll = (async () => {
      const [topicsRes, itemsRes] = await Promise.allSettled([
        fetchEndpoint(AIHOT_HOT_TOPICS_URL, hotTopicsCache, parseHotTopicsPayload, 'AIHOT热点榜'),
        fetchEndpoint(AIHOT_SELECTED_ITEMS_URL, itemsCache, parseItemsPayload, 'AIHOT精选')
      ]);

      const endMs = resolveNowMs();
      const latencyMs = Math.max(0, endMs - startMs);
      const topicsOk = topicsRes.status === 'fulfilled';
      const itemsOk = itemsRes.status === 'fulfilled';

      if (topicsOk && itemsOk) {
        const updated = topicsRes.value.status === 'updated' || itemsRes.value.status === 'updated';
        if (updated || !fetchedAt) {
          fetchedAt = new Date(endMs).toISOString();
        }
        stale = false;
        lastError = null;
        try {
          diagnostics.recordSourceSuccess?.(AIHOT_SOURCE_NAME, { latencyMs, now: endMs });
        } catch {
          // ignore diagnostics error
        }
      } else {
        const err = !topicsOk ? topicsRes.reason : itemsRes.reason;
        const info = (diagnostics.classifySourceError || classifySourceError)(err);
        lastError = info.message || 'AIHOT 拉取失败';
        stale = true;
        if (topicsOk && topicsRes.value.status === 'updated') {
          fetchedAt = topicsRes.value.fetchedAt || fetchedAt;
        } else if (itemsOk && itemsRes.value.status === 'updated') {
          fetchedAt = itemsRes.value.fetchedAt || fetchedAt;
        }
        try {
          diagnostics.recordSourceFailure?.(AIHOT_SOURCE_NAME, err, {
            latencyMs,
            httpStatus: info.httpStatus,
            now: endMs
          });
        } catch {
          // ignore diagnostics error
        }
      }

      return getState();
    })().finally(() => {
      inFlightPoll = null;
    });

    return inFlightPoll;
  }

  function startScheduler(initialDelayMs = 2000) {
    stopScheduler();
    const delay = Number.isFinite(Number(initialDelayMs)) && Number(initialDelayMs) >= 0
      ? Number(initialDelayMs)
      : 2000;

    bootTimer = setTimeout(() => {
      poll().catch(() => {});
    }, delay);
    if (bootTimer.unref) bootTimer.unref();

    pollTimer = setInterval(() => {
      poll().catch(() => {});
    }, pollIntervalMs);
    if (pollTimer.unref) pollTimer.unref();
  }

  function stopScheduler() {
    if (bootTimer) {
      clearTimeout(bootTimer);
      bootTimer = null;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  return {
    poll,
    getState,
    getTopAiHeadlines,
    startScheduler,
    stopScheduler,
    getPollIntervalMs: () => pollIntervalMs
  };
}

const defaultMonitor = createAihotMonitor();

module.exports = {
  AIHOT_SOURCE_NAME,
  AIHOT_SOURCE_DISPLAY,
  AIHOT_SOURCE_SITE_URL,
  AIHOT_HOT_TOPICS_URL,
  AIHOT_SELECTED_ITEMS_URL,
  AIHOT_HEADERS,
  MIN_POLL_INTERVAL_MS,
  DEFAULT_POLL_INTERVAL_MS,
  A_SHARE_AI_KEYWORDS,
  clampPollIntervalMs,
  sanitizeHttpUrl,
  tagAShareRelevance,
  normalizeHotTopic,
  normalizeItem,
  parseHotTopicsPayload,
  parseItemsPayload,
  createAihotMonitor,
  pollAihotHotspots: opts => defaultMonitor.poll(opts),
  getAihotState: () => defaultMonitor.getState(),
  getTopAiHeadlines: limit => defaultMonitor.getTopAiHeadlines(limit),
  startAihotScheduler: delayMs => defaultMonitor.startScheduler(delayMs),
  stopAihotScheduler: () => defaultMonitor.stopScheduler()
};
