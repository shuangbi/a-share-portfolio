/**
 * Real-Time Global Macro & Commodity Incident Monitor
 * Polls global indices, crude oil, gold, FX, and FTSE A50 futures,
 * detects sudden intraday spikes (15m velocity) and daily % threshold breaks,
 * maps each incident to A-share sector impacts, and optionally pushes to webhook.
 */

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { getBeijingParts, getMarketSession } = require('./tradingCalendar');
const {
  getSourceLabel,
  getSourceEntry,
  recordSourceSuccess,
  recordSourceFailure,
  isSourceCoolingDown,
  getCooldownRemainingMs,
  summarizeSourceErrors,
  createHttpError
} = require('./datasourceDiagnostics');
const {
  DEFAULT_BACKUP_KEEP,
  resolveDataDir,
  isPlainObject,
  atomicWriteJson,
  readJsonSafe,
  createCorruptDataError
} = require('./dataSafety');

const DEFAULT_DATA_DIR = path.join(__dirname, 'data');

function getDataDir() {
  return resolveDataDir(DEFAULT_DATA_DIR);
}

function getMacroConfigFile() {
  return path.join(getDataDir(), 'macro-config.json');
}

function getMacroIncidentsFile() {
  return path.join(getDataDir(), 'macro-incidents.json');
}

function getMacroDailyStateFile() {
  return path.join(getDataDir(), 'macro-daily-cross-state.json');
}

function getMacroLastGoodFile() {
  return path.join(getDataDir(), 'macro-last-good.json');
}

const HISTORY_RETENTION_MS = 30 * 60 * 1000;
const SPIKE_WINDOW_MS = 15 * 60 * 1000;
const SPIKE_MIN_AGE_MS = 10 * 60 * 1000; // 参考点年龄至少 10 分钟才参与 15 分钟 spike 判定

const MACRO_SOURCE_LABELS = {
  tencent: '腾讯财经',
  sina: '新浪财经',
  eastmoney: '东方财富',
  akshare_em: 'AkShare(东财)',
  yahoo: 'Yahoo',
  sim: '模拟',
  no_data: '无数据',
  init: '初始化'
};

// KS11 复用预设定义，同时纳入 DEFAULT_MACRO_ASSETS（老配置通过 linkageKs11Seeded 一次性补齐，防复活）
const KS11_MACRO_ASSET = {
  id: 'KS11',
  secid: '100.KS11',
  name: '韩国KOSPI',
  category: '亚太',
  unit: '点',
  pinned: true,
  dailyPctThreshold: 1.5,
  spikePctThreshold: 0.8,
  alertEnabled: true,
  impactUp: '亚太半导体/存储链情绪走强，留意A股半导体联动',
  impactDown: '亚太科技承压，留意消费电子与芯片情绪波动'
};

const DEFAULT_MACRO_ASSETS = [
  {
    id: 'NDX',
    secid: '100.NDX',
    name: '纳斯达克',
    category: '美股',
    unit: '点',
    pinned: true,
    dailyPctThreshold: 1.5,
    spikePctThreshold: 0.8,
    alertEnabled: true,
    impactUp: '利好A股科技/算力/半导体/AI应用情绪',
    impactDown: '压制A股高估值科技成长与算力板块'
  },
  {
    id: 'SPX',
    secid: '100.SPX',
    name: '标普500',
    category: '美股',
    unit: '点',
    pinned: false,
    dailyPctThreshold: 1.5,
    spikePctThreshold: 0.8,
    alertEnabled: true,
    impactUp: '全球风险偏好回升，利好权益资产',
    impactDown: '海外避险升温，留意北向与外资情绪波动'
  },
  {
    id: 'CN00Y',
    secid: '104.CN00Y',
    name: '富时A50期指',
    category: 'A50',
    unit: '点',
    pinned: true,
    dailyPctThreshold: 1.5,
    spikePctThreshold: 0.8,
    alertEnabled: true,
    impactUp: '直接提振A股开盘/盘中情绪与权重蓝筹',
    impactDown: '预示A股权重板块或面临短期抛压'
  },
  {
    id: 'HSTECH',
    secid: '124.HSTECH',
    name: '恒生科技',
    category: '港股',
    unit: '点',
    pinned: true,
    dailyPctThreshold: 1.5,
    spikePctThreshold: 0.8,
    alertEnabled: true,
    impactUp: '港股科技走强，联动催化A股互联网/软件/电子',
    impactDown: '港股科技回落，注意A股TMT板块联动承压'
  },
  {
    id: 'CL00Y',
    secid: '102.CL00Y',
    name: 'WTI原油',
    category: '能源',
    unit: '美元/桶',
    pinned: true,
    dailyPctThreshold: 3,
    spikePctThreshold: 1.5,
    alertEnabled: true,
    impactUp: '利好油气开采/油服/煤炭，利空航空与下游炼化',
    impactDown: '利好航空/航运/物流/下游化工，利空油气资源'
  },
  {
    id: 'B00Y',
    secid: '112.B00Y',
    name: '布伦特原油',
    category: '能源',
    unit: '美元/桶',
    pinned: false,
    dailyPctThreshold: 3,
    spikePctThreshold: 1.5,
    alertEnabled: true,
    impactUp: '输入性通胀预期抬升，利好上游资源品',
    impactDown: '原材料成本回落，利好交运与中下游制造业'
  },
  {
    id: 'GC00Y',
    secid: '101.GC00Y',
    name: 'COMEX黄金',
    category: '贵金属',
    unit: '美元/盎司',
    pinned: true,
    dailyPctThreshold: 1.5,
    spikePctThreshold: 0.8,
    alertEnabled: true,
    impactUp: '避险或降息预期升温，直接利好黄金/贵金属板块',
    impactDown: '避险情绪退潮或美元走强，黄金股短线承压'
  },
  {
    id: 'USDCNH',
    secid: '133.USDCNH',
    name: '离岸人民币',
    category: '汇率',
    unit: 'CNH',
    pinned: true,
    dailyPctThreshold: 0.3,
    spikePctThreshold: 0.15,
    alertEnabled: true,
    impactUp: '人民币走弱(汇率上行)，外资敏感型权重股承压，利好出口链',
    impactDown: '人民币走强(汇率下行)，利好北向资金回流与核心资产'
  },
  // --- 联动第一批新增 6 资产 ---
  // 注意：以下 6 个东财 secid 均为候选值（云端东财 502 不可达，未实测）；
  // 若东财/其他实盘源拿不到数据，统一显式返回 source: 'no_data'，绝不硬凑或模拟数据。
  // 真实 secid 需本地 Mac git pull 后实盘核对。
  {
    id: 'DXY',
    secid: '100.UDI', // 候选 secid，云端东财不可达未实测
    name: '美元指数',
    category: '汇率',
    unit: '点',
    pinned: true,
    dailyPctThreshold: 0.5,
    spikePctThreshold: 0.25,
    alertEnabled: true,
    impactUp: '美元走强压制非美权益与大宗商品，留意北向/黄金/有色承压',
    impactDown: '美元走弱利好人民币汇率、贵金属/有色与外资回流A股'
  },
  {
    id: 'US10Y',
    secid: '171.US10Y', // 候选 secid，云端东财不可达未实测；价格即收益率(%)，按 bp 触发
    name: '美债10Y收益率',
    category: '利率',
    unit: '%',
    pinned: true,
    dailyBpThreshold: 8,
    alertEnabled: true,
    impactUp: '美债收益率上行抬升无风险利率，压制A股高估值科技成长与港股',
    impactDown: '美债收益率下行缓释估值压力，利好科技成长/医药/贵金属'
  },
  {
    id: 'NQ',
    secid: '103.NQ00Y', // 候选 secid，云端东财不可达未实测
    name: '纳指期货',
    category: '美股',
    unit: '点',
    pinned: true,
    dailyPctThreshold: 1.5,
    spikePctThreshold: 0.8,
    alertEnabled: true,
    impactUp: '纳指期货走强提振隔夜/盘前科技风险偏好，利好A股算力与AI',
    impactDown: '纳指期货走弱警示美股科技承压，留意A股科技开盘情绪波动'
  },
  {
    id: 'HSI',
    secid: '100.HSI', // 候选 secid，云端东财不可达未实测
    name: '恒生指数',
    category: '港股',
    unit: '点',
    pinned: false,
    dailyPctThreshold: 1.5,
    spikePctThreshold: 0.8,
    alertEnabled: true,
    impactUp: '港股大盘走强，联动提振A股金融/消费与核心资产情绪',
    impactDown: '港股大盘走弱，留意A股权重蓝筹与外资偏好承压'
  },
  {
    id: 'HG',
    secid: '101.HG00Y', // 候选 secid，云端东财不可达未实测
    name: 'COMEX铜',
    category: '工业金属',
    unit: '美元/磅',
    pinned: false,
    dailyPctThreshold: 1.5,
    spikePctThreshold: 0.8,
    alertEnabled: true,
    impactUp: '全球复苏或供给偏紧预期升温，利好A股铜业与有色金属板块',
    impactDown: '工业需求担忧升温，A股铜与顺周期有色板块短线承压'
  },
  {
    id: 'BTC',
    secid: '150.BTCUSD', // 候选 secid，云端东财不可达未实测；仅进简报/state，不产生告警
    name: '比特币',
    category: '加密',
    unit: '美元',
    pinned: false,
    dailyPctThreshold: 5,
    spikePctThreshold: 2.5,
    alertEnabled: false,
    impactUp: '全球流动性与高风险偏好升温（仅参考，不触发告警）',
    impactDown: '高波动风险资产回落，留意情绪面外溢（仅参考，不触发告警）'
  },
  { ...KS11_MACRO_ASSET }
];

const LINKAGE_BATCH1_IDS = ['DXY', 'US10Y', 'NQ', 'HSI', 'HG', 'BTC'];
const LINKAGE_CORE_IDS = ['CN00Y', 'USDCNH', 'NQ', 'NDX', 'HSTECH', 'HSI', 'KS11', 'DXY', 'US10Y'];
const LINKAGE_HOLIDAY_EXTRA_IDS = ['BTC', 'GC00Y'];
const LINKAGE_INVERSE_IDS = new Set(['USDCNH', 'DXY', 'US10Y']);
const LINKAGE_DISCLAIMER = '隔夜信号只解释开盘情绪，不代表全天方向';
const LINKAGE_MIN_VALID_ASSETS = 3;

const CORE_LINKAGE_IDS = ['CN00Y', 'USDCNH', 'HSTECH', 'HSI', 'NQ', 'KS11', 'DXY', 'US10Y'];
const CORE_LINKAGE_SET = new Set(CORE_LINKAGE_IDS);
const LINKAGE_CONFIRM_WINDOW_MS = 15 * 60 * 1000;
const LINKAGE_COMBO_COOLDOWN_MS = 60 * 60 * 1000;
const LINKAGE_CONFIRM_MIN_ASSETS = 2;

const PRESET_MACRO_ASSETS = [
  { ...KS11_MACRO_ASSET },
  {
    id: 'N225',
    secid: '100.N225',
    name: '日经225',
    category: '亚太',
    unit: '点',
    pinned: true,
    dailyPctThreshold: 1.5,
    spikePctThreshold: 0.8,
    alertEnabled: true,
    impactUp: '亚太市场风险偏好回升',
    impactDown: '亚太市场避险或套息交易波动'
  },
  {
    id: 'GDAXI',
    secid: '100.GDAXI',
    name: '德国DAX30',
    category: '欧洲',
    unit: '点',
    pinned: false,
    dailyPctThreshold: 1.5,
    spikePctThreshold: 0.8,
    alertEnabled: true,
    impactUp: '欧洲工业与制造景气情绪偏暖',
    impactDown: '欧洲风险偏好回落'
  },
  {
    id: 'FTSE',
    secid: '100.FTSE',
    name: '英国富时100',
    category: '欧洲',
    unit: '点',
    pinned: false,
    dailyPctThreshold: 1.5,
    spikePctThreshold: 0.8,
    alertEnabled: true,
    impactUp: '欧洲蓝筹与资源板块偏强',
    impactDown: '欧洲市场承压'
  }
];

const DEFAULT_MACRO_CONFIG = {
  enabled: true,
  pollIntervalSec: 30,
  dailyPctThreshold: 1.5,
  spikePctThreshold: 0.8,
  cooldownMin: 30,
  webhookEnabled: false,
  linkageConfirmEnabled: true,
  assets: DEFAULT_MACRO_ASSETS
};

const historyMap = new Map(); // assetId -> [{ ts, price }]
const cooldownMap = new Map(); // `${assetId}:${ruleType}:${direction}` -> ts
const linkageComboCooldownMap = new Map(); // `${direction}:${sortedCombo.join('+')}` -> ts
const dailyCrossStateMap = new Map(); // assetId -> { activeDir: 'up' | 'down' | null, prevClose: number | null }
const lastGoodQuoteMap = new Map(); // assetId -> { ...quote, fetchedAt: string }
const seenNewsIds = new Set();
let latestQuotes = [];
let latestNews = [];
let lastPollAt = null;
let lastSource = 'init';
let latestSourceErrors = [];
let latestSourceErrorSummary = '';
let pollTimer = null;
let bootTimer = null;
let inFlightPoll = null;

function isValidPositivePrice(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

function formatMacroSource(rawSource) {
  if (!rawSource) return '无数据';
  const parts = String(rawSource)
    .split('+')
    .map(s => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return '无数据';
  return [...new Set(parts.map(s => MACRO_SOURCE_LABELS[s] || s))].join(' + ');
}

function resolveMacroSourcePayload(rawSource) {
  const raw = rawSource || 'no_data';
  const sourceLabel = formatMacroSource(raw);
  const source = raw === 'no_data' || raw === 'sim' ? raw : sourceLabel;
  return { source, sourceRaw: raw, sourceLabel };
}

const URGENT_NEWS_KEYWORDS = [
  '美联储', '降息', '加息', '央行', '证监会', '国务院', '发改委',
  '关税', '制裁', '原油', 'OPEC', '黄金', '芯片', '半导体', '人工智能',
  'CPI', '非农', 'GDP', '突发', '暴跌', '暴涨', '熔断', '战争', '停火',
  'Fed', 'FOMC', 'rate cut', 'tariff', 'oil', 'gold', 'Nvidia', 'semiconductor', 'plunge', 'surge'
];

function ensureDataDir() {
  const dataDir = getDataDir();
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }
}

function loadDailyCrossState() {
  try {
    const file = getMacroDailyStateFile();
    if (!fs.existsSync(file)) return;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    for (const [assetId, entry] of Object.entries(parsed)) {
      if (!assetId || !entry || typeof entry !== 'object') continue;
      const activeDir = entry.activeDir === 'up' || entry.activeDir === 'down' ? entry.activeDir : null;
      const prevClose = isValidPositivePrice(Number(entry.prevClose)) ? Number(entry.prevClose) : null;
      dailyCrossStateMap.set(assetId, { activeDir, prevClose });
    }
  } catch {
    // Non-fatal: start with empty in-memory crossing state
  }
}

function saveDailyCrossState() {
  try {
    const obj = {};
    for (const [assetId, entry] of dailyCrossStateMap.entries()) {
      obj[assetId] = {
        activeDir: entry?.activeDir === 'up' || entry?.activeDir === 'down' ? entry.activeDir : null,
        prevClose: isValidPositivePrice(entry?.prevClose) ? entry.prevClose : null
      };
    }
    // 纯运行时状态缓存（当日阈值穿越状态），仅原子写不做滚动备份
    atomicWriteJson(getMacroDailyStateFile(), obj, { backup: false });
  } catch (err) {
    console.error('[macroMonitor] Failed to save daily cross state:', err?.message || err);
  }
}

loadDailyCrossState();

function loadLastGoodQuotes() {
  try {
    const file = getMacroLastGoodFile();
    if (!fs.existsSync(file)) return;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    for (const [id, entry] of Object.entries(parsed)) {
      if (!id || !entry || typeof entry !== 'object') continue;
      if (entry.source === 'no_data' || entry.source === 'sim') continue;
      const price = Number(entry.price);
      if (!isValidPositivePrice(price)) continue;
      const { stale, staleSince, ...clean } = entry;
      lastGoodQuoteMap.set(id, {
        ...clean,
        id,
        price,
        fetchedAt: entry.fetchedAt || null
      });
    }
  } catch {
    // Non-fatal: start with empty last-good snapshot
  }
}

function saveLastGoodQuotes() {
  try {
    const obj = {};
    for (const [id, entry] of lastGoodQuoteMap.entries()) {
      if (!id || !entry || !isValidPositivePrice(Number(entry.price))) continue;
      obj[id] = entry;
    }
    // 纯缓存（最近一次有效宏观报价快照），仅原子写不做滚动备份
    atomicWriteJson(getMacroLastGoodFile(), obj, { backup: false });
  } catch (err) {
    console.error('[macroMonitor] Failed to save last-good quotes:', err?.message || err);
  }
}

function getLastGoodEntry(lastGoodMap, id) {
  if (!lastGoodMap || !id) return null;
  const entry = lastGoodMap instanceof Map
    ? lastGoodMap.get(id)
    : (typeof lastGoodMap === 'object' && Object.prototype.hasOwnProperty.call(lastGoodMap, id)
      ? lastGoodMap[id]
      : null);
  if (!entry || typeof entry !== 'object') return null;
  const quote = entry.quote && typeof entry.quote === 'object' ? entry.quote : entry;
  const fetchedAt = entry.fetchedAt || quote.fetchedAt || quote.staleSince || null;
  if (!quote || quote.source === 'no_data' || quote.source === 'sim') return null;
  if (!isValidPositivePrice(Number(quote.price))) return null;
  return { quote, fetchedAt };
}

/**
 * Pure helper: fill no_data / invalid quotes from a last-good snapshot map/object.
 * Marks filled entries with stale: true and staleSince (original fetchedAt), keeping original source.
 */
function applyLastGoodFallback(quotes, lastGoodMap = lastGoodQuoteMap) {
  if (!Array.isArray(quotes)) return [];
  return quotes.map(q => {
    if (!q || typeof q !== 'object') return q;
    const isFreshLive = q.source !== 'no_data' && q.source !== 'sim' && isValidPositivePrice(Number(q.price));
    if (isFreshLive) return q;
    const lg = getLastGoodEntry(lastGoodMap, q.id);
    if (!lg) return q;
    const saved = lg.quote;
    return {
      ...saved,
      id: q.id,
      secid: q.secid || saved.secid,
      name: q.name || saved.name,
      category: q.category || saved.category,
      unit: q.unit || saved.unit,
      pinned: q.pinned !== undefined ? q.pinned : (saved.pinned !== false),
      source: saved.source || q.source,
      stale: true,
      staleSince: lg.fetchedAt || null
    };
  });
}

loadLastGoodQuotes();

function sanitizePositiveNumber(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function findKnownAssetDefaults(id, secid) {
  return (
    DEFAULT_MACRO_ASSETS.find(p => p.id === id || (secid && p.secid === secid)) ||
    PRESET_MACRO_ASSETS.find(p => p.id === id || (secid && p.secid === secid)) ||
    null
  );
}

/**
 * Pure helper: resolve per-asset alert thresholds with fallback to global config.
 * US10Y uses bp mode (dailyBpThreshold, price is yield %, 0.08pp = 8bp).
 */
function resolveThresholds(asset, config = DEFAULT_MACRO_CONFIG) {
  const cfg = config && typeof config === 'object' ? config : DEFAULT_MACRO_CONFIG;
  const fallbackDaily = sanitizePositiveNumber(cfg.dailyPctThreshold) ?? DEFAULT_MACRO_CONFIG.dailyPctThreshold;
  const fallbackSpike = sanitizePositiveNumber(cfg.spikePctThreshold) ?? DEFAULT_MACRO_CONFIG.spikePctThreshold;

  const assetDailyBp = sanitizePositiveNumber(asset?.dailyBpThreshold);
  const assetDailyPct = sanitizePositiveNumber(asset?.dailyPctThreshold);
  const assetSpikePct = sanitizePositiveNumber(asset?.spikePctThreshold);

  if (assetDailyBp !== null) {
    return {
      mode: 'bp',
      dailyBpThreshold: assetDailyBp,
      dailyPctThreshold: null,
      spikePctThreshold: assetSpikePct
    };
  }

  return {
    mode: 'pct',
    dailyBpThreshold: null,
    dailyPctThreshold: assetDailyPct ?? fallbackDaily,
    spikePctThreshold: assetSpikePct ?? fallbackSpike
  };
}

/**
 * Pure helper: whether an asset is allowed to generate incidents / webhooks.
 * Only explicit alertEnabled === false disables alerting (BTC default).
 */
function isAlertEnabled(asset) {
  if (!asset || typeof asset !== 'object') return true;
  return asset.alertEnabled !== false;
}

/**
 * Pure helper: classify Beijing time + A-share exchange trading calendar into
 * global linkage session labels (隔夜/盘前/盘中/午间/盘后/休市) and a session note.
 * Reuses tradingCalendar.getMarketSession and refines pre/closed into 隔夜/盘前/盘后.
 */
function getSessionInfo(date = new Date(), overrides) {
  const dt = date instanceof Date ? date : new Date(date);
  const market = getMarketSession(dt, overrides);
  const parts = getBeijingParts(dt);
  const { phase, isTradingDay: tradingDay, holidayName } = market;

  if (!tradingDay || phase === 'holiday' || phase === 'weekend') {
    const reason = holidayName || '周末';
    return {
      sessionLabel: '休市',
      sessionNote: `A股休市（${reason}），影响将在下一交易日开盘集中反映`,
      phase,
      isTradingDay: false,
      holidayName: holidayName || null
    };
  }

  if (phase === 'pre') {
    // 交易日 00:00~08:29 为隔夜（欧美盘波动），08:30~09:29 为盘前（含集合竞价窗口）
    if (parts.mins < 8 * 60 + 30) {
      return {
        sessionLabel: '隔夜',
        sessionNote: 'A股尚未开盘（隔夜时段），留意对早盘集合竞价与高开/低开的影响',
        phase,
        isTradingDay: true,
        holidayName: null
      };
    }
    return {
      sessionLabel: '盘前',
      sessionNote: 'A股盘前时段（含集合竞价窗口），留意对开盘定价的即时传导',
      phase,
      isTradingDay: true,
      holidayName: null
    };
  }

  if (phase === 'morning' || phase === 'afternoon') {
    return {
      sessionLabel: '盘中',
      sessionNote: 'A股交易时段，关注盘中资金情绪与相关板块即时联动',
      phase,
      isTradingDay: true,
      holidayName: null
    };
  }

  if (phase === 'lunch') {
    return {
      sessionLabel: '午间',
      sessionNote: 'A股午间休市，影响或于13:00午后开盘体现',
      phase,
      isTradingDay: true,
      holidayName: null
    };
  }

  // phase === 'closed' (>= 15:00): 15:00~20:59 为盘后，21:00~23:59 进入隔夜/欧美盘联动时段
  if (parts.mins >= 21 * 60) {
    return {
      sessionLabel: '隔夜',
      sessionNote: 'A股已收盘（隔夜/欧美盘时段），留意对次日开盘情绪的影响',
      phase,
      isTradingDay: true,
      holidayName: null
    };
  }
  return {
    sessionLabel: '盘后',
    sessionNote: 'A股已收盘（盘后时段），影响预计延续至下一交易日',
    phase,
    isTradingDay: true,
    holidayName: null
  };
}

function getSessionLabel(date = new Date(), overrides) {
  return getSessionInfo(date, overrides).sessionLabel;
}

function mapSessionLabelToLinkageMode(sessionLabel) {
  if (sessionLabel === '休市') return 'holiday';
  if (sessionLabel === '盘中' || sessionLabel === '午间') return 'intraday';
  if (sessionLabel === '盘后') return 'afterhours';
  return 'preopen';
}

function formatSignedValue(num, digits = 2, suffix = '%') {
  const n = Number(num);
  const sign = n > 0 ? '+' : '';
  return `${sign}${n.toFixed(digits)}${suffix}`;
}

/**
 * Pure function: build a qualitative overnight/pre-open/intraday linkage snapshot
 * from macro state quotes without mutating input or performing network/FS I/O
 * (aside from tradingCalendar when overrides is omitted).
 */
function buildLinkageBrief(state, date = new Date(), overrides) {
  const dt = date instanceof Date ? date : new Date(date);
  const session = getSessionInfo(dt, overrides);
  const mode = mapSessionLabelToLinkageMode(session.sessionLabel);
  const cfg = state && typeof state === 'object' && state.config && typeof state.config === 'object'
    ? state.config
    : DEFAULT_MACRO_CONFIG;
  const configAssets = Array.isArray(cfg.assets) ? cfg.assets : [];
  const rawQuotes = state && typeof state === 'object' && Array.isArray(state.quotes) ? state.quotes : [];
  const quoteById = new Map();
  for (const q of rawQuotes) {
    if (q && q.id) quoteById.set(String(q.id).toUpperCase(), q);
  }

  const targetIds = mode === 'holiday'
    ? [...LINKAGE_CORE_IDS, ...LINKAGE_HOLIDAY_EXTRA_IDS]
    : [...LINKAGE_CORE_IDS];

  const assets = [];
  const missingLabels = [];
  const staleLabels = [];
  const voteItems = [];
  let staleCount = 0;
  let warmVotes = 0;
  let coldVotes = 0;

  for (const id of targetIds) {
    const assetMeta = configAssets.find(a => String(a?.id || '').toUpperCase() === id) || findKnownAssetDefaults(id);
    const displayName = assetMeta?.name || id;
    const q = quoteById.get(id);

    const hasValidSource = Boolean(q && q.source !== 'no_data' && q.source !== 'sim');
    const isStale = Boolean(hasValidSource && q.stale === true);
    const price = hasValidSource && isValidPositivePrice(Number(q.price)) ? Number(q.price) : null;
    const hasChangePct = hasValidSource && q.changePct !== null && q.changePct !== undefined && q.changePct !== '' && Number.isFinite(Number(q.changePct));
    const changePct = hasChangePct ? Number(q.changePct) : null;

    const thresholds = resolveThresholds(assetMeta || { id }, cfg);
    let dailyBp = null;
    if (hasValidSource && thresholds.mode === 'bp') {
      if (q.dailyBp !== null && q.dailyBp !== undefined && q.dailyBp !== '' && Number.isFinite(Number(q.dailyBp))) {
        dailyBp = Number(Number(q.dailyBp).toFixed(2));
      } else if (price !== null && isValidPositivePrice(Number(q.prevClose))) {
        dailyBp = Number(((price - Number(q.prevClose)) * 100).toFixed(2));
      } else if (q.change !== null && q.change !== undefined && q.change !== '' && Number.isFinite(Number(q.change)) && Number(q.change) !== 0) {
        dailyBp = Number((Number(q.change) * 100).toFixed(2));
      }
    }

    if (!hasValidSource || price === null || (changePct === null && dailyBp === null)) {
      missingLabels.push(`${displayName}(${id})`);
      continue;
    }

    const name = q.name || displayName;
    const source = q.source || 'unknown';
    const assetEntry = {
      id,
      name,
      price,
      changePct,
      source
    };
    if (dailyBp !== null) assetEntry.dailyBp = dailyBp;
    if (isStale) {
      assetEntry.stale = true;
      if (q.staleSince) assetEntry.staleSince = q.staleSince;
      staleCount += 1;
      staleLabels.push(`${name}(${id})`);
    }
    assets.push(assetEntry);

    const isInverse = LINKAGE_INVERSE_IDS.has(id);
    let metric = null;
    let halfThreshold = null;
    let metricText = '';

    if (thresholds.mode === 'bp' && dailyBp !== null) {
      metric = dailyBp;
      halfThreshold = thresholds.dailyBpThreshold / 2;
      metricText = formatSignedValue(dailyBp, Number.isInteger(dailyBp) ? 0 : 1, 'bp');
    } else if (changePct !== null) {
      const pctThreshold = thresholds.mode === 'bp'
        ? (sanitizePositiveNumber(cfg.dailyPctThreshold) ?? DEFAULT_MACRO_CONFIG.dailyPctThreshold)
        : thresholds.dailyPctThreshold;
      metric = changePct;
      halfThreshold = pctThreshold / 2;
      metricText = formatSignedValue(changePct, 2, '%');
    }

    if (metric !== null && halfThreshold !== null && halfThreshold > 0 && Math.abs(metric) >= halfThreshold) {
      const isUp = metric > 0;
      const voteDir = isInverse ? (isUp ? 'cold' : 'warm') : (isUp ? 'warm' : 'cold');
      if (voteDir === 'warm') warmVotes += 1;
      else coldVotes += 1;
      const dirDesc = isInverse
        ? (id === 'USDCNH' ? (isUp ? '贬值偏冷' : '升值偏暖') : (isUp ? '上行偏冷' : '下行偏暖'))
        : (isUp ? '偏暖' : '偏冷');
      voteItems.push({
        strength: Math.abs(metric) / halfThreshold,
        text: `${name} ${metricText}（${dirDesc}）`
      });
    }
  }

  voteItems.sort((a, b) => b.strength - a.strength);
  const reasons = voteItems.map(v => v.text);

  let sentiment;
  if (assets.length === 0) {
    sentiment = '数据不足';
    reasons.unshift('数据源故障或暂未拉取到有效报价，请检查网络或稍后重试');
  } else if (assets.length < LINKAGE_MIN_VALID_ASSETS) {
    sentiment = '数据不足';
    reasons.unshift(`有效核心资产仅 ${assets.length} 个（需≥${LINKAGE_MIN_VALID_ASSETS}），暂不足以判定开盘情绪`);
  } else {
    const netVotes = warmVotes - coldVotes;
    if (netVotes >= 2) sentiment = '偏暖';
    else if (netVotes <= -2) sentiment = '偏冷';
    else sentiment = '中性';
    if (voteItems.length === 0) {
      reasons.push('核心资产波动均未达半数阈值，整体中性观望');
    }
  }

  if (staleCount > 0) {
    reasons.push(`含 ${staleCount} 项休市/源故障前最后价：${staleLabels.join('、')}`);
  }

  if (missingLabels.length > 0) {
    reasons.push(`缺失(已剔除)：${missingLabels.join('、')}`);
  }

  const sourceErrorSummary = (state && typeof state === 'object' && typeof state.sourceErrorSummary === 'string' && state.sourceErrorSummary.trim())
    ? state.sourceErrorSummary.trim()
    : (assets.length < LINKAGE_MIN_VALID_ASSETS
      ? summarizeSourceErrors(['tencent', 'sina', 'eastmoney', 'yahoo', 'akshare'])
      : '');

  return {
    mode,
    sentiment,
    reasons,
    assets,
    asOf: state && typeof state === 'object' && state.lastPollAt ? state.lastPollAt : null,
    staleCount,
    sourceErrorSummary,
    disclaimer: LINKAGE_DISCLAIMER
  };
}

function normalizeLinkageAssetId(asset) {
  const raw = typeof asset === 'string'
    ? asset
    : (asset?.id || asset?.assetId || '');
  const upper = String(raw).trim().toUpperCase();
  if (upper === 'KOSPI') return 'KS11';
  return upper;
}

/**
 * Pure helper: normalize an asset's price move sign into risk direction.
 * USDCNH / DXY / US10Y moving up => 'cold' (down => 'warm'); others opposite.
 */
function riskDirection(asset, changeSign) {
  const id = normalizeLinkageAssetId(asset);
  let isUp = null;
  if (changeSign === 'up' || changeSign === '+') {
    isUp = true;
  } else if (changeSign === 'down' || changeSign === '-') {
    isUp = false;
  } else if (typeof changeSign === 'number' && Number.isFinite(changeSign)) {
    if (changeSign > 0) isUp = true;
    else if (changeSign < 0) isUp = false;
  } else if (typeof changeSign === 'string') {
    const s = changeSign.trim().toLowerCase();
    if (s === 'up' || s === 'pos' || s === 'positive' || s === 'rise') isUp = true;
    else if (s === 'down' || s === 'neg' || s === 'negative' || s === 'fall') isUp = false;
    else {
      const n = Number(s);
      if (Number.isFinite(n) && n !== 0) isUp = n > 0;
    }
  }
  if (isUp === null) return null;
  return LINKAGE_INVERSE_IDS.has(id)
    ? (isUp ? 'cold' : 'warm')
    : (isUp ? 'warm' : 'cold');
}

function parseIncidentTs(inc) {
  if (!inc || typeof inc !== 'object') return null;
  const raw = inc.triggeredAt !== undefined ? inc.triggeredAt : inc.ts;
  if (raw === undefined || raw === null || raw === '') return null;
  if (raw instanceof Date) return Number.isFinite(raw.getTime()) ? raw.getTime() : null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  const parsed = Date.parse(String(raw));
  return Number.isFinite(parsed) ? parsed : null;
}

function buildLinkageComboKey(direction, combo) {
  const sorted = [...new Set((Array.isArray(combo) ? combo : []).map(normalizeLinkageAssetId).filter(Boolean))].sort();
  return `${direction}:${sorted.join('+')}`;
}

function readLastComboTimestamp(lastComboAt, comboKey) {
  if (!lastComboAt || !comboKey) return null;
  let raw;
  if (lastComboAt instanceof Map) {
    raw = lastComboAt.get(comboKey);
  } else if (typeof lastComboAt === 'object' && Object.prototype.hasOwnProperty.call(lastComboAt, comboKey)) {
    raw = lastComboAt[comboKey];
  }
  if (raw === undefined || raw === null || raw === '') return null;
  if (raw instanceof Date) return Number.isFinite(raw.getTime()) ? raw.getTime() : null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  const parsed = Date.parse(String(raw));
  return Number.isFinite(parsed) ? parsed : null;
}

function buildLinkageComboSummary(evalResult, incidents = []) {
  if (!evalResult || !Array.isArray(evalResult.combo) || evalResult.combo.length === 0) return '';
  const dirLabel = evalResult.direction === 'warm' ? '风险偏暖' : '风险偏冷';
  const nameById = new Map();
  for (const a of [...DEFAULT_MACRO_ASSETS, ...PRESET_MACRO_ASSETS]) {
    if (a && a.id) nameById.set(a.id, a.name);
  }
  for (const inc of Array.isArray(incidents) ? incidents : []) {
    if (inc && inc.assetId && inc.name) {
      nameById.set(normalizeLinkageAssetId(inc.assetId), inc.name);
    }
  }
  const parts = evalResult.combo.map(id => {
    const name = nameById.get(id);
    return name ? `${name}(${id})` : id;
  });
  return `${dirLabel}（${parts.join(' + ')}，15分钟窗口同向确认）`;
}

/**
 * Pure function: evaluate cross-asset confirmation for a new macro incident.
 * - Counts distinct CORE_LINKAGE_IDS assets moving in the same normalized risk direction
 *   within a 15-minute window (each asset counted once; BTC / non-core / breaking_news excluded).
 * - Applies a 60-minute cooldown per combo (direction + sorted asset set), injectable via options.lastComboAt.
 * - Returns { confirmed, direction, combo, reason }.
 */
function evaluateLinkageConfirmation(recentIncidents, newIncident, now = Date.now(), options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const windowMs = sanitizePositiveNumber(opts.windowMs) ?? LINKAGE_CONFIRM_WINDOW_MS;
  const cooldownMs = sanitizePositiveNumber(opts.cooldownMs) ?? LINKAGE_COMBO_COOLDOWN_MS;
  const minAssets = sanitizePositiveNumber(opts.minAssets) ?? LINKAGE_CONFIRM_MIN_ASSETS;
  const nowMs = now instanceof Date
    ? now.getTime()
    : (typeof now === 'number' && Number.isFinite(now)
      ? now
      : (typeof now === 'string' && Number.isFinite(Date.parse(now)) ? Date.parse(now) : Date.now()));

  if (!newIncident || typeof newIncident !== 'object') {
    return { confirmed: false, direction: null, combo: [], reason: '无效异动事件' };
  }
  if (newIncident.ruleType === 'breaking_news') {
    return { confirmed: false, direction: null, combo: [], reason: '突发快讯不参与跨资产印证' };
  }

  const newId = normalizeLinkageAssetId(newIncident.assetId || newIncident.symbol || '');
  if (newId === 'BTC') {
    return { confirmed: false, direction: null, combo: [], reason: 'BTC 不参与跨资产印证告警' };
  }
  if (!CORE_LINKAGE_SET.has(newId)) {
    return { confirmed: false, direction: null, combo: [], reason: `非核心资产（${newId || 'UNKNOWN'}），不参与跨资产印证告警` };
  }

  const newDir = riskDirection(newId, newIncident.direction);
  if (!newDir) {
    return { confirmed: false, direction: null, combo: [], reason: '无法归一化异动方向' };
  }

  const newTs = parseIncidentTs(newIncident);
  const effectiveNewTs = newTs !== null ? newTs : nowMs;
  const windowStart = nowMs - windowMs;

  const latestByAsset = new Map();
  const historyList = Array.isArray(recentIncidents) ? recentIncidents : [];
  for (const inc of historyList) {
    if (!inc || typeof inc !== 'object' || inc.ruleType === 'breaking_news') continue;
    const id = normalizeLinkageAssetId(inc.assetId || inc.symbol || '');
    if (id === 'BTC' || !CORE_LINKAGE_SET.has(id)) continue;
    const ts = parseIncidentTs(inc);
    if (ts === null || ts < windowStart || ts > nowMs) continue;
    const dir = riskDirection(id, inc.direction);
    if (!dir) continue;
    const prev = latestByAsset.get(id);
    if (!prev || ts >= prev.ts) {
      latestByAsset.set(id, { ts, dir });
    }
  }

  if (effectiveNewTs >= windowStart && effectiveNewTs <= nowMs) {
    latestByAsset.set(newId, { ts: effectiveNewTs, dir: newDir });
  }

  const combo = [];
  for (const [id, entry] of latestByAsset.entries()) {
    if (entry.dir === newDir) combo.push(id);
  }
  combo.sort();

  if (combo.length < minAssets) {
    return {
      confirmed: false,
      direction: newDir,
      combo,
      reason: `15分钟窗口内同向核心资产不足（${combo.length}/${minAssets}）`
    };
  }

  const comboKey = buildLinkageComboKey(newDir, combo);
  const lastFired = readLastComboTimestamp(opts.lastComboAt, comboKey);
  if (lastFired !== null && nowMs - lastFired < cooldownMs) {
    return {
      confirmed: false,
      direction: newDir,
      combo,
      reason: `同组合（${comboKey}）冷却中（${Math.round(cooldownMs / 60000)}分钟）`
    };
  }

  return {
    confirmed: true,
    direction: newDir,
    combo,
    reason: `15分钟窗口内 ${combo.length} 个核心资产同向（${newDir === 'warm' ? '偏暖' : '偏冷'}）：${combo.join(' + ')}`
  };
}

/**
 * Pure helper: evaluate spike_15m and daily_move triggers for a quote & asset.
 * - Rejects no_data / non-positive prices (never false-alerts).
 * - Respects alertEnabled === false (returns empty triggers).
 * - Uses bp math (toFixed(2) to eliminate IEEE-754 drift) when thresholds.mode === 'bp'.
 */
function evaluateMacroQuoteTriggers(quote, asset, config = DEFAULT_MACRO_CONFIG, options = {}) {
  const alertEnabled = isAlertEnabled(asset);
  const thresholds = resolveThresholds(asset, config);
  const empty = {
    alertEnabled,
    thresholds,
    mode: thresholds.mode,
    dailyBp: null,
    changePct: null,
    crossedDir: null,
    dailyCrossCandidate: null,
    triggers: []
  };

  if (!quote || typeof quote !== 'object' || quote.stale === true || quote.source === 'no_data' || !isValidPositivePrice(quote.price)) {
    return empty;
  }

  const changePct = Number.isFinite(quote.changePct) ? Number(quote.changePct) : null;
  let dailyBp = null;
  if (thresholds.mode === 'bp') {
    if (isValidPositivePrice(quote.prevClose)) {
      dailyBp = Number(((quote.price - quote.prevClose) * 100).toFixed(2));
    } else if (Number.isFinite(quote.change)) {
      dailyBp = Number((Number(quote.change) * 100).toFixed(2));
    }
  }

  if (!alertEnabled) {
    return {
      ...empty,
      dailyBp,
      changePct
    };
  }

  const triggers = [];
  const hasSpikeRef = Boolean(options.hasSpikeRef);
  const spike15mPct = Number.isFinite(options.spike15mPct) ? Number(options.spike15mPct) : null;

  if (
    hasSpikeRef &&
    thresholds.spikePctThreshold !== null &&
    spike15mPct !== null &&
    Math.abs(spike15mPct) >= thresholds.spikePctThreshold
  ) {
    triggers.push({
      ruleType: 'spike_15m',
      direction: spike15mPct >= 0 ? 'up' : 'down',
      headline: `15分钟快速${spike15mPct >= 0 ? '拉升' : '下挫'} ${spike15mPct >= 0 ? '+' : ''}${spike15mPct}% (阈值 ±${thresholds.spikePctThreshold}%)`
    });
  }

  let crossedDir = null;
  let dailyCrossCandidate = null;
  if (thresholds.mode === 'bp') {
    if (dailyBp !== null && Math.abs(dailyBp) >= thresholds.dailyBpThreshold) {
      crossedDir = dailyBp >= 0 ? 'up' : 'down';
      const headline = `日内收益率变动 ${dailyBp >= 0 ? '+' : ''}${dailyBp}bp (阈值 ±${thresholds.dailyBpThreshold}bp)`;
      dailyCrossCandidate = { crossedDir, headline };
      triggers.push({
        ruleType: 'daily_move',
        direction: crossedDir,
        headline
      });
    }
  } else if (changePct !== null && Math.abs(changePct) >= thresholds.dailyPctThreshold) {
    crossedDir = changePct >= 0 ? 'up' : 'down';
    const headline = `日内涨跌幅达 ${changePct >= 0 ? '+' : ''}${changePct}% (阈值 ±${thresholds.dailyPctThreshold}%)`;
    dailyCrossCandidate = { crossedDir, headline };
    triggers.push({
      ruleType: 'daily_move',
      direction: crossedDir,
      headline
    });
  }

  return {
    alertEnabled: true,
    thresholds,
    mode: thresholds.mode,
    dailyBp,
    changePct,
    crossedDir,
    dailyCrossCandidate,
    triggers
  };
}

function sanitizeMacroAsset(a) {
  const secid = String(a?.secid || '').trim();
  if (!secid || !secid.includes('.')) return null;
  const codePart = secid.split('.').slice(1).join('.') || secid;
  const id = String(a?.id || codePart).trim().toUpperCase().slice(0, 20);
  const defaults = findKnownAssetDefaults(id, secid);
  const out = {
    id,
    secid,
    name: String(a?.name || defaults?.name || id).trim().slice(0, 40),
    category: String(a?.category || defaults?.category || '全球').trim().slice(0, 16),
    unit: String(a?.unit || defaults?.unit || '点').trim().slice(0, 16),
    pinned: a?.pinned !== undefined
      ? Boolean(a.pinned)
      : (defaults?.pinned !== undefined ? defaults.pinned : true),
    impactUp: String(a?.impactUp || defaults?.impactUp || `${a?.name || id} 走强`).trim().slice(0, 120),
    impactDown: String(a?.impactDown || defaults?.impactDown || `${a?.name || id} 走弱`).trim().slice(0, 120),
    alertEnabled: a?.alertEnabled !== undefined
      ? Boolean(a.alertEnabled)
      : (defaults?.alertEnabled !== undefined ? defaults.alertEnabled : true)
  };

  const dailyBp = sanitizePositiveNumber(a?.dailyBpThreshold ?? defaults?.dailyBpThreshold);
  if (dailyBp !== null) {
    out.dailyBpThreshold = dailyBp;
  } else {
    const dailyPct = sanitizePositiveNumber(a?.dailyPctThreshold ?? defaults?.dailyPctThreshold);
    const spikePct = sanitizePositiveNumber(a?.spikePctThreshold ?? defaults?.spikePctThreshold);
    if (dailyPct !== null) out.dailyPctThreshold = dailyPct;
    if (spikePct !== null) out.spikePctThreshold = spikePct;
  }

  return out;
}

/**
 * Pure helper: merge a legacy parsed macro config with defaults.
 * - Backfills per-asset threshold/alertEnabled defaults without overwriting explicit user values.
 * - Preserves existing asset order and never resurrects old deleted assets.
 * - Appends missing Linkage Batch 1 assets once when linkageBatch1Seeded is not yet true.
 * - Appends KS11 once when linkageKs11Seeded is not yet true.
 */
function mergeMacroConfigWithDefaults(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ...DEFAULT_MACRO_CONFIG,
      linkageBatch1Seeded: true,
      linkageKs11Seeded: true,
      assets: DEFAULT_MACRO_ASSETS.map(a => ({ ...a }))
    };
  }
  const hasUserAssets = Array.isArray(parsed.assets) && parsed.assets.length > 0;
  const existingAssets = hasUserAssets
    ? parsed.assets.map(sanitizeMacroAsset).filter(Boolean)
    : DEFAULT_MACRO_ASSETS.map(a => ({ ...a }));

  const seeded = Boolean(parsed.linkageBatch1Seeded);
  const ks11Seeded = Boolean(parsed.linkageKs11Seeded);
  let assets = existingAssets;
  if (hasUserAssets) {
    const existingIds = new Set(existingAssets.map(a => a.id));
    const existingSecids = new Set(existingAssets.map(a => a.secid));
    const additions = [];
    if (!seeded) {
      for (const a of DEFAULT_MACRO_ASSETS) {
        if (LINKAGE_BATCH1_IDS.includes(a.id) && !existingIds.has(a.id) && !existingSecids.has(a.secid)) {
          additions.push({ ...a });
          existingIds.add(a.id);
          existingSecids.add(a.secid);
        }
      }
    }
    if (!ks11Seeded && !existingIds.has(KS11_MACRO_ASSET.id) && !existingSecids.has(KS11_MACRO_ASSET.secid)) {
      additions.push({ ...KS11_MACRO_ASSET });
      existingIds.add(KS11_MACRO_ASSET.id);
      existingSecids.add(KS11_MACRO_ASSET.secid);
    }
    if (additions.length > 0) {
      assets = [...existingAssets, ...additions];
    }
  }

  return {
    ...DEFAULT_MACRO_CONFIG,
    ...parsed,
    linkageConfirmEnabled: parsed.linkageConfirmEnabled !== undefined
      ? Boolean(parsed.linkageConfirmEnabled)
      : DEFAULT_MACRO_CONFIG.linkageConfirmEnabled,
    linkageBatch1Seeded: seeded,
    linkageKs11Seeded: ks11Seeded,
    assets
  };
}

function readMacroConfig() {
  ensureDataDir();
  const configFile = getMacroConfigFile();
  const res = readJsonSafe(configFile, {
    validate: isPlainObject,
    label: '宏观监控配置'
  });
  if (res.status === 'missing') {
    const fresh = {
      ...DEFAULT_MACRO_CONFIG,
      linkageBatch1Seeded: true,
      linkageKs11Seeded: true,
      assets: DEFAULT_MACRO_ASSETS.map(a => ({ ...a }))
    };
    atomicWriteJson(configFile, fresh, { backup: false });
    return fresh;
  }
  if (!res.ok) {
    throw createCorruptDataError('宏观监控配置文件', res, {
      code: 'DATA_FILE_CORRUPT',
      filePath: configFile
    });
  }
  return mergeMacroConfigWithDefaults(res.data);
}

function writeMacroConfig(input) {
  ensureDataDir();
  const configFile = getMacroConfigFile();
  const prev = readMacroConfig();
  const assets = Array.isArray(input.assets)
    ? input.assets.map(sanitizeMacroAsset).filter(Boolean)
    : prev.assets;
  const next = {
    enabled: input.enabled !== undefined ? Boolean(input.enabled) : prev.enabled,
    pollIntervalSec: Math.max(15, Math.min(300, Number(input.pollIntervalSec) || prev.pollIntervalSec)),
    dailyPctThreshold: Math.max(0.3, Math.min(20, Number(input.dailyPctThreshold) || prev.dailyPctThreshold)),
    spikePctThreshold: Math.max(0.2, Math.min(10, Number(input.spikePctThreshold) || prev.spikePctThreshold)),
    cooldownMin: Math.max(1, Math.min(240, Number(input.cooldownMin) || prev.cooldownMin)),
    webhookEnabled: input.webhookEnabled !== undefined ? Boolean(input.webhookEnabled) : prev.webhookEnabled,
    linkageConfirmEnabled: input.linkageConfirmEnabled !== undefined
      ? Boolean(input.linkageConfirmEnabled)
      : prev.linkageConfirmEnabled,
    linkageBatch1Seeded: true,
    linkageKs11Seeded: true,
    assets: assets.length > 0 ? assets : prev.assets
  };
  atomicWriteJson(configFile, next, {
    backup: true,
    maxBackups: DEFAULT_BACKUP_KEEP
  });
  return next;
}

function addMacroAsset(input) {
  const cfg = readMacroConfig();
  const preset = PRESET_MACRO_ASSETS.find(p => p.id === input.id || p.secid === input.secid);
  const candidate = sanitizeMacroAsset(preset ? { ...preset, ...input } : input);
  if (!candidate) {
    throw new Error('请输入有效的 Eastmoney SecID（例如 100.KS11）');
  }
  const existsIdx = cfg.assets.findIndex(a => a.id === candidate.id || a.secid === candidate.secid);
  if (existsIdx !== -1) {
    cfg.assets[existsIdx] = { ...cfg.assets[existsIdx], ...candidate };
  } else {
    cfg.assets.push(candidate);
  }
  return writeMacroConfig(cfg);
}

function removeMacroAsset(idOrSecid) {
  const cfg = readMacroConfig();
  const nextAssets = cfg.assets.filter(a => a.id !== idOrSecid && a.secid !== idOrSecid);
  if (nextAssets.length === cfg.assets.length) {
    throw new Error('未找到该监控标的');
  }
  if (nextAssets.length === 0) {
    throw new Error('至少保留一个监控标的');
  }
  return writeMacroConfig({ ...cfg, assets: nextAssets });
}

function toggleMacroAssetPin(idOrSecid) {
  const cfg = readMacroConfig();
  const idx = cfg.assets.findIndex(a => a.id === idOrSecid || a.secid === idOrSecid);
  if (idx === -1) throw new Error('未找到该监控标的');
  cfg.assets[idx] = { ...cfg.assets[idx], pinned: !cfg.assets[idx].pinned };
  return writeMacroConfig(cfg);
}

function readMacroIncidents() {
  ensureDataDir();
  const incidentsFile = getMacroIncidentsFile();
  const res = readJsonSafe(incidentsFile, {
    validate: Array.isArray,
    label: '宏观异动记录'
  });
  if (res.status === 'missing') return [];
  if (!res.ok) {
    throw createCorruptDataError('宏观异动记录文件', res, {
      code: 'DATA_FILE_CORRUPT',
      filePath: incidentsFile
    });
  }
  return res.data;
}

function writeMacroIncidents(list) {
  ensureDataDir();
  atomicWriteJson(getMacroIncidentsFile(), list.slice(0, 100), {
    backup: true,
    maxBackups: DEFAULT_BACKUP_KEEP
  });
}

function clearMacroIncidents() {
  writeMacroIncidents([]);
  return [];
}

const TENCENT_MACRO_MAP = {
  NDX: { sym: 'us.IXIC', kind: 'tilde' },
  SPX: { sym: 'us.INX', kind: 'tilde' },
  HSTECH: { sym: 'hkHSTECH', kind: 'tilde' },
  HSI: { sym: 'hkHSI', kind: 'tilde' },
  KS11: { sym: 'gzKS11', kind: 'gz' },
  N225: { sym: 'gzN225', kind: 'gz' },
  CL00Y: { sym: 'hf_CL', kind: 'hf' },
  B00Y: { sym: 'hf_OIL', kind: 'hf' },
  GC00Y: { sym: 'hf_GC', kind: 'hf' },
  HG: { sym: 'hf_HG', kind: 'hf' }
};

const SINA_MACRO_MAP = {
  CN00Y: { sym: 'hf_CHA50CFD', kind: 'hf' },
  NQ: { sym: 'hf_NQ', kind: 'hf' },
  HG: { sym: 'hf_HG', kind: 'hf' },
  GC00Y: { sym: 'hf_GC', kind: 'hf' },
  BTC: { sym: 'hf_BTC', kind: 'hf' },
  USDCNH: { sym: 'fx_susdcnh', kind: 'fx' },
  DXY: { sym: 'DINIW', kind: 'diniw' }
};

/**
 * Pure helper: parse one Sina hq_str quote body according to its field format (hf / fx / diniw).
 * Returns normalized quote with source:'sina', or null when price is missing/invalid/non-positive.
 * Never fabricates changePct=0 when changePct cannot be read or derived from prevClose.
 */
function parseSinaMacroFields(body, kind, asset) {
  if (!body || !asset || !asset.id) return null;
  const f = String(body).split(',');
  let price = NaN;
  let prevClose = null;
  let open = NaN;
  let high = NaN;
  let low = NaN;
  let change = null;
  let changePct = null;

  if (kind === 'hf') {
    // hf 字段: [0]现价 [4]高 [5]低 [7]昨结(prevClose) [8]今开
    price = Number(f[0]);
    if (!isValidPositivePrice(price)) return null;
    const rawPrevClose = f[7] !== undefined && f[7] !== '' ? Number(f[7]) : NaN;
    prevClose = isValidPositivePrice(rawPrevClose) ? rawPrevClose : null;
    high = f[4] !== undefined && f[4] !== '' ? Number(f[4]) : NaN;
    low = f[5] !== undefined && f[5] !== '' ? Number(f[5]) : NaN;
    open = f[8] !== undefined && f[8] !== '' ? Number(f[8]) : NaN;
    if (prevClose !== null) {
      change = Number((price - prevClose).toFixed(4));
      changePct = Number((((price - prevClose) / prevClose) * 100).toFixed(2));
    }
  } else if (kind === 'fx') {
    // fx_susdcnh 样例: "06:00:00,6.668100,6.668200,6.668100,20,6.669100,6.669200,6.667200,6.668100,离岸人民币（香港）,-0.010000,-0.000800,..."
    // 取 [1] 为 price，[10] 为 changePct(%)，prevClose 由 price / (1 + changePct / 100) 推导
    price = Number(f[1]);
    if (!isValidPositivePrice(price)) return null;
    const hasChangePct = f[10] !== undefined && f[10] !== '' && Number.isFinite(Number(f[10]));
    changePct = hasChangePct ? Number(Number(f[10]).toFixed(4)) : null;
    if (changePct !== null) {
      const denom = 1 + changePct / 100;
      const derivedPrevClose = denom > 0 ? price / denom : NaN;
      prevClose = isValidPositivePrice(derivedPrevClose) ? Number(derivedPrevClose.toFixed(6)) : null;
      change = prevClose !== null ? Number((price - prevClose).toFixed(4)) : null;
    }
    open = f[5] !== undefined && f[5] !== '' ? Number(f[5]) : NaN;
    high = f[6] !== undefined && f[6] !== '' ? Number(f[6]) : NaN;
    low = f[7] !== undefined && f[7] !== '' ? Number(f[7]) : NaN;
  } else if (kind === 'diniw') {
    // DINIW 实测样例: "06:05:01,107.4388,107.4388,107.4844,399,107.4734,107.4787,107.4388,107.4388,美元指数,2027-01-02"
    // 注：[2] 亦为昨收候选，但实测中与现价一致；当前更稳取 [1] 为 price，[3] 为 prevClose，据此计算 changePct
    price = Number(f[1]);
    if (!isValidPositivePrice(price)) return null;
    const rawPrevClose = f[3] !== undefined && f[3] !== '' ? Number(f[3]) : NaN;
    prevClose = isValidPositivePrice(rawPrevClose) ? rawPrevClose : null;
    if (prevClose !== null) {
      change = Number((price - prevClose).toFixed(4));
      changePct = Number((((price - prevClose) / prevClose) * 100).toFixed(2));
    }
    open = f[5] !== undefined && f[5] !== '' ? Number(f[5]) : NaN;
    high = f[6] !== undefined && f[6] !== '' ? Number(f[6]) : NaN;
    low = f[7] !== undefined && f[7] !== '' ? Number(f[7]) : NaN;
  } else {
    return null;
  }

  return {
    id: asset.id,
    secid: asset.secid,
    name: asset.name,
    category: asset.category,
    unit: asset.unit,
    pinned: asset.pinned !== false,
    price,
    changePct: Number.isFinite(changePct) ? changePct : null,
    change: Number.isFinite(change) ? change : null,
    high: isValidPositivePrice(high) ? high : price,
    low: isValidPositivePrice(low) ? low : price,
    open: isValidPositivePrice(open) ? open : price,
    prevClose: isValidPositivePrice(prevClose) ? prevClose : null,
    source: 'sina'
  };
}

/**
 * Pure helper: parse a full Sina hq.sinajs.cn response string into macro quotes.
 */
function parseSinaMacroResponse(text, assets) {
  if (!text || !Array.isArray(assets) || assets.length === 0) return [];
  const rawMap = new Map();
  const re = /var\s+hq_str_([A-Za-z0-9_]+)\s*=\s*"([^"]*)"/g;
  let m;
  while ((m = re.exec(String(text))) !== null) {
    if (m[1] && m[2]) rawMap.set(m[1], m[2]);
  }

  const out = [];
  for (const asset of assets) {
    if (!asset || !asset.id) continue;
    const meta = SINA_MACRO_MAP[asset.id];
    if (!meta) continue;
    const body = rawMap.get(meta.sym);
    if (!body) continue;
    const quote = parseSinaMacroFields(body, meta.kind, asset);
    if (quote && isValidPositivePrice(quote.price)) {
      out.push(quote);
    }
  }
  return out;
}

async function fetchSinaMacroQuotes(assets) {
  const mapped = (Array.isArray(assets) ? assets : [])
    .map(a => ({ asset: a, meta: SINA_MACRO_MAP[a.id] }))
    .filter(x => x.meta);
  if (mapped.length === 0) return [];
  const syms = [...new Set(mapped.map(x => x.meta.sym))].join(',');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(`https://hq.sinajs.cn/list=${syms}`, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0',
        'Referer': 'https://finance.sina.com.cn'
      }
    });
    if (!res.ok) throw createHttpError('Sina Macro', res.status);
    const text = new TextDecoder('gbk').decode(await res.arrayBuffer());
    return parseSinaMacroResponse(text, mapped.map(x => x.asset));
  } finally {
    clearTimeout(timeout);
  }
}

function makeNoDataMacroQuote(asset) {
  return {
    id: asset.id,
    secid: asset.secid,
    name: asset.name,
    category: asset.category,
    unit: asset.unit,
    pinned: asset.pinned !== false,
    price: null,
    changePct: null,
    change: null,
    high: null,
    low: null,
    open: null,
    prevClose: null,
    source: 'no_data'
  };
}

async function fetchTencentMacroQuotes(assets) {
  const mapped = assets.map(a => ({ asset: a, meta: TENCENT_MACRO_MAP[a.id] })).filter(x => x.meta);
  if (mapped.length === 0) return [];
  const syms = mapped.map(x => x.meta.sym).join(',');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(`https://qt.gtimg.cn/q=${syms}`, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0' }
    });
    if (!res.ok) throw createHttpError('Tencent Macro', res.status);
    const text = new TextDecoder('gbk').decode(await res.arrayBuffer());
    const rawMap = new Map();
    for (const line of text.split('\n')) {
      const eq = line.indexOf('=');
      if (eq === -1) continue;
      const key = line.slice(2, eq).trim();
      const body = line.slice(eq + 1).replace(/^"|"[\s;]*$/g, '');
      if (key && body) rawMap.set(key, body);
    }

    const out = [];
    for (const { asset, meta } of mapped) {
      const body = rawMap.get(meta.sym);
      if (!body) continue;

      let price = 0;
      let prevClose = null;
      let open = 0;
      let high = 0;
      let low = 0;
      let change = 0;
      let changePct = null;

      if (meta.kind === 'tilde') {
        const f = body.split('~');
        price = Number(f[3]) || 0;
        const rawPrevClose = Number(f[4]);
        prevClose = isValidPositivePrice(rawPrevClose) ? rawPrevClose : null;
        open = Number(f[5]) || price;
        change = Number(f[31]) || 0;
        const hasChangePct = f[32] !== undefined && f[32] !== '' && Number.isFinite(Number(f[32]));
        changePct = hasChangePct
          ? Number(f[32])
          : (prevClose !== null ? Number((((price - prevClose) / prevClose) * 100).toFixed(2)) : null);
        high = Number(f[33]) || price;
        low = Number(f[34]) || price;
      } else if (meta.kind === 'gz') {
        const f = body.split('~');
        price = Number(f[3]) || 0;
        const hasChange = f[4] !== undefined && f[4] !== '' && Number.isFinite(Number(f[4]));
        const hasChangePct = f[5] !== undefined && f[5] !== '' && Number.isFinite(Number(f[5]));
        change = hasChange ? Number(f[4]) : 0;
        const derivedPrevClose = hasChange ? Number((price - change).toFixed(2)) : NaN;
        prevClose = isValidPositivePrice(derivedPrevClose) ? derivedPrevClose : null;
        changePct = hasChangePct
          ? Number(f[5])
          : (prevClose !== null ? Number((((price - prevClose) / prevClose) * 100).toFixed(2)) : null);
        open = prevClose !== null ? prevClose : price;
        high = price;
        low = price;
      } else if (meta.kind === 'hf') {
        const f = body.split(',');
        price = Number(f[0]) || 0;
        const rawPrevClose = Number(f[7]);
        prevClose = isValidPositivePrice(rawPrevClose) ? rawPrevClose : null;
        open = Number(f[8]) || price;
        high = Number(f[4]) || price;
        low = Number(f[5]) || price;
        change = prevClose !== null ? Number((price - prevClose).toFixed(2)) : 0;
        changePct = prevClose !== null ? Number((((price - prevClose) / prevClose) * 100).toFixed(2)) : null;
      }

      if (!isValidPositivePrice(price)) continue;
      out.push({
        id: asset.id,
        secid: asset.secid,
        name: asset.name,
        category: asset.category,
        unit: asset.unit,
        pinned: asset.pinned !== false,
        price,
        changePct: Number.isFinite(changePct) ? changePct : null,
        change: Number.isFinite(change) ? change : 0,
        high: isValidPositivePrice(high) ? high : price,
        low: isValidPositivePrice(low) ? low : price,
        open: isValidPositivePrice(open) ? open : price,
        prevClose: isValidPositivePrice(prevClose) ? prevClose : null,
        source: 'tencent'
      });
    }
    return out;
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchEastmoneyMacroQuotes(assets) {
  if (!assets || assets.length === 0) return [];
  const secids = assets.map(a => a.secid).join(',');
  const url = `https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&fields=f2,f3,f4,f12,f13,f14,f15,f16,f17,f18&secids=${encodeURIComponent(secids)}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0' }
    });
    if (!res.ok) throw createHttpError('Eastmoney Macro', res.status);
    const json = await res.json();
    const diff = json?.data?.diff;
    if (!Array.isArray(diff) || diff.length === 0) throw new Error('Empty Eastmoney macro response');

    const bySecid = new Map();
    for (const row of diff) {
      bySecid.set(`${row.f13}.${row.f12}`, row);
    }

    return assets.map(asset => {
      const row = bySecid.get(asset.secid);
      if (!row || row.f2 === '-' || row.f2 === undefined) return null;
      const price = Number(row.f2);
      if (!isValidPositivePrice(price)) return null;
      const hasChangePct = row.f3 !== null && row.f3 !== undefined && row.f3 !== '' && row.f3 !== '-';
      const rawChangePct = hasChangePct ? Number(row.f3) : NaN;
      const change = Number(row.f4);
      const high = Number(row.f15);
      const low = Number(row.f16);
      const open = Number(row.f17);
      const rawPrevClose = Number(row.f18);
      const validPrevClose = isValidPositivePrice(rawPrevClose) ? rawPrevClose : null;
      const changePct = Number.isFinite(rawChangePct)
        ? rawChangePct
        : (validPrevClose !== null ? Number((((price - validPrevClose) / validPrevClose) * 100).toFixed(2)) : null);
      return {
        id: asset.id,
        secid: asset.secid,
        name: asset.name,
        category: asset.category,
        unit: asset.unit,
        pinned: asset.pinned !== false,
        price,
        changePct,
        change: Number.isFinite(change) ? change : 0,
        high: isValidPositivePrice(high) ? high : price,
        low: isValidPositivePrice(low) ? low : price,
        open: isValidPositivePrice(open) ? open : price,
        prevClose: validPrevClose,
        source: 'eastmoney'
      };
    }).filter(Boolean);
  } finally {
    clearTimeout(timeout);
  }
}

function stepSimMacroQuotes(assets) {
  const baseDefaults = {
    NDX: 24888.18,
    SPX: 7301.33,
    CN00Y: 12803,
    HSTECH: 3552.74,
    CL00Y: 81.05,
    B00Y: 88.3,
    GC00Y: 3675.1,
    USDCNH: 6.7122,
    KS11: 5150.48,
    N225: 60482.35
  };
  const prevMap = new Map(latestQuotes.map(q => [q.id, q]));
  return assets.map(asset => {
    const prev = prevMap.get(asset.id);
    const base = prev ? prev.price : (baseDefaults[asset.id] || 100);
    const prevClose = prev ? prev.prevClose : base;
    const delta = (Math.random() - 0.5) * 0.002 * base;
    const price = Number((base + delta).toFixed(asset.id === 'USDCNH' ? 4 : 2));
    const changePct = prevClose > 0 ? Number((((price - prevClose) / prevClose) * 100).toFixed(2)) : 0;
    return {
      id: asset.id,
      secid: asset.secid,
      name: asset.name,
      category: asset.category,
      unit: asset.unit,
      pinned: asset.pinned !== false,
      price,
      changePct,
      change: Number((price - prevClose).toFixed(asset.id === 'USDCNH' ? 4 : 2)),
      high: Math.max(prev?.high || price, price),
      low: Math.min(prev?.low || price, price),
      open: prev?.open || prevClose,
      prevClose,
      source: 'sim'
    };
  });
}

async function sendMacroWebhook(webhookUrl, webhookType, incident) {
  const url = String(webhookUrl || '').trim();
  if (!url) return;
  const arrow = incident.direction === 'up' ? '📈 急涨' : '📉 急跌';
  const text = [
    `🚨 **全球宏观异动提醒 · ${incident.name} ${arrow}**`,
    `- 最新价: ${incident.price} (${incident.changePct >= 0 ? '+' : ''}${incident.changePct}%)`,
    incident.spike15mPct !== null ? `- 15分钟波动: ${incident.spike15mPct >= 0 ? '+' : ''}${incident.spike15mPct}%` : '',
    incident.linkageSummary ? `- 跨资产印证: ${incident.linkageSummary}` : '',
    `- 触发规则: ${incident.headline}`,
    `- A股映射: ${incident.impactHint}`,
    `- 时间: ${incident.triggeredAtLocal}`
  ].filter(Boolean).join('\n');

  let payload;
  if (webhookType === 'wecom' || url.includes('qyapi.weixin.qq.com')) {
    payload = { msgtype: 'markdown', markdown: { content: text } };
  } else if (webhookType === 'dingtalk' || url.includes('oapi.dingtalk.com')) {
    payload = { msgtype: 'markdown', markdown: { title: `全球异动: ${incident.name}`, text } };
  } else if (webhookType === 'feishu' || url.includes('open.feishu.cn')) {
    payload = { msg_type: 'text', content: { text } };
  } else {
    payload = { event: 'macro_incident', incident };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4500);
  try {
    await fetch(url, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
  } catch {
    // non-fatal webhook delivery failure
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchYahooUs10y(asset) {
  if (!asset) return null;
  const url = 'https://query1.finance.yahoo.com/v8/finance/chart/%5ETNX?range=5d&interval=1d';
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0' }
    });
    if (!res.ok) throw createHttpError('Yahoo US10Y', res.status);
    const json = await res.json();
    const result = json?.chart?.result?.[0];
    const meta = result?.meta;
    const rawPrice = Number(meta?.regularMarketPrice);
    if (!isValidPositivePrice(rawPrice)) return null;
    const price = Number(rawPrice.toFixed(4));
    const closes = (result?.indicators?.quote?.[0]?.close || [])
      .map(Number)
      .filter(v => isValidPositivePrice(v));
    const rawPrevClose = isValidPositivePrice(Number(meta?.previousClose))
      ? Number(meta.previousClose)
      : (closes.length >= 2 ? Number(closes[closes.length - 2]) : Number(meta?.chartPreviousClose));
    const prevClose = isValidPositivePrice(rawPrevClose) ? Number(rawPrevClose.toFixed(4)) : null;
    const change = prevClose !== null ? Number((price - prevClose).toFixed(4)) : null;
    const changePct = prevClose !== null ? Number((((price - prevClose) / prevClose) * 100).toFixed(2)) : null;
    const dailyBp = prevClose !== null ? Number(((price - prevClose) * 100).toFixed(2)) : null;
    const rawHigh = Number(meta?.regularMarketDayHigh);
    const rawLow = Number(meta?.regularMarketDayLow);
    return {
      id: asset.id,
      secid: asset.secid,
      name: asset.name,
      category: asset.category,
      unit: asset.unit,
      pinned: asset.pinned !== false,
      price,
      changePct,
      change,
      ...(dailyBp !== null ? { dailyBp } : {}),
      high: isValidPositivePrice(rawHigh) ? rawHigh : price,
      low: isValidPositivePrice(rawLow) ? rawLow : price,
      open: price,
      prevClose,
      source: 'yahoo'
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchVixPanicIndex() {
  if (isSourceCoolingDown('yahoo')) return null;
  const url = 'https://query1.finance.yahoo.com/v8/finance/chart/%5EVIX?range=5d&interval=1d';
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  const started = Date.now();
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0' }
    });
    if (!res.ok) throw createHttpError('Yahoo VIX', res.status);
    const json = await res.json();
    const result = json?.chart?.result?.[0];
    const meta = result?.meta;
    const price = Number(meta?.regularMarketPrice);
    if (!Number.isFinite(price) || price <= 0) {
      const emptyErr = new Error('Yahoo VIX 空响应');
      emptyErr.kind = 'empty';
      throw emptyErr;
    }
    const closes = result?.indicators?.quote?.[0]?.close?.filter(v => Number.isFinite(v)) || [];
    const rawPrevClose = closes.length >= 2 ? Number(closes[closes.length - 2]) : Number(meta?.chartPreviousClose);
    const prevClose = isValidPositivePrice(rawPrevClose) ? rawPrevClose : null;
    const changePct = prevClose !== null ? Number((((price - prevClose) / prevClose) * 100).toFixed(2)) : null;
    const panicLevel = price >= 30 ? '高度恐慌' : price >= 20 ? '警惕升温' : price >= 15 ? '正常波动' : '极度平静';
    recordSourceSuccess('yahoo', { latencyMs: Date.now() - started });
    return {
      id: 'VIX',
      secid: 'yahoo.^VIX',
      name: 'VIX恐慌指数',
      category: panicLevel,
      unit: '',
      pinned: true,
      price: Number(price.toFixed(2)),
      changePct,
      change: prevClose !== null ? Number((price - prevClose).toFixed(2)) : 0,
      high: Number(meta?.regularMarketDayHigh || price),
      low: Number(meta?.regularMarketDayLow || price),
      open: price,
      prevClose: prevClose !== null ? Number(prevClose.toFixed(2)) : null,
      source: 'yahoo',
      panicLevel
    };
  } catch (err) {
    recordSourceFailure('yahoo', err, {
      latencyMs: Date.now() - started,
      httpStatus: err?.httpStatus
    });
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

function matchUrgentKeywords(text) {
  const str = String(text || '');
  return URGENT_NEWS_KEYWORDS.filter(kw => {
    if (/^[a-zA-Z\s]+$/.test(kw)) {
      return new RegExp(`\\b${kw.replace(/\s+/g, '\\s+')}\\b`, 'i').test(str);
    }
    return str.includes(kw);
  }).slice(0, 3);
}

function formatTsShanghai(tsMs) {
  return new Date(tsMs).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' });
}

async function fetchSinaBreakingNews() {
  const url = 'https://zhibo.sina.com.cn/api/zhibo/feed?page=1&page_size=15&zhibo_id=152';
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4500);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0' }
    });
    if (!res.ok) return [];
    const json = await res.json();
    const list = json?.result?.data?.feed?.list || [];
    return list.map(item => {
      const text = String(item.rich_text || '').replace(/<[^>]+>/g, '').trim();
      const keywords = matchUrgentKeywords(text);
      const ts = item.create_time ? Date.parse(String(item.create_time).replace(' ', 'T') + '+08:00') || Date.now() : Date.now();
      return {
        id: `sina-${item.id || ts}`,
        sourceLabel: '新浪7x24',
        text,
        time: String(item.create_time || formatTsShanghai(ts)),
        ts,
        urgent: keywords.length > 0,
        keywords
      };
    }).filter(n => n.text);
  } catch {
    return [];
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchWallstreetcnNews() {
  const url = 'https://api-one-wscn.awtmt.com/apiv1/content/lives?channel=global-channel&limit=15';
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4500);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0' }
    });
    if (!res.ok) return [];
    const json = await res.json();
    const list = json?.data?.items || [];
    return list.map(item => {
      const rawText = item.title
        ? `${item.title}${item.content_text ? ` — ${item.content_text}` : ''}`
        : (item.content_text || item.content || '');
      const text = String(rawText).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
      const keywords = matchUrgentKeywords(text);
      const ts = item.display_time ? Number(item.display_time) * 1000 : Date.now();
      return {
        id: `wscn-${item.id || ts}`,
        sourceLabel: '华尔街见闻',
        text,
        time: formatTsShanghai(ts),
        ts,
        urgent: keywords.length > 0,
        keywords
      };
    }).filter(n => n.text);
  } catch {
    return [];
  } finally {
    clearTimeout(timeout);
  }
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/<[^>]+>/g, '')
    .trim();
}

async function fetchCnbcRssNews() {
  const url = 'https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=10000664';
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4500);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0' }
    });
    if (!res.ok) return [];
    const xml = await res.text();
    const items = [];
    const itemRe = /<item>([\s\S]*?)<\/item>/g;
    let m;
    while ((m = itemRe.exec(xml)) !== null && items.length < 12) {
      const block = m[1];
      const titleMatch = block.match(/<title>([\s\S]*?)<\/title>/);
      const pubMatch = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/);
      const guidMatch = block.match(/<guid[^>]*>([\s\S]*?)<\/guid>/);
      const title = decodeXmlEntities(titleMatch?.[1] || '');
      if (!title) continue;
      const ts = pubMatch?.[1] ? (Date.parse(pubMatch[1]) || Date.now()) : Date.now();
      const keywords = matchUrgentKeywords(title);
      items.push({
        id: `cnbc-${decodeXmlEntities(guidMatch?.[1] || title.slice(0, 24))}`,
        sourceLabel: 'CNBC RSS',
        text: title,
        time: formatTsShanghai(ts),
        ts,
        urgent: keywords.length > 0,
        keywords
      });
    }
    return items;
  } catch {
    return [];
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchBreakingNews() {
  const [sina, wscn, cnbc] = await Promise.all([
    fetchSinaBreakingNews(),
    fetchWallstreetcnNews(),
    fetchCnbcRssNews()
  ]);
  const combined = [...wscn, ...sina, ...cnbc];
  combined.sort((a, b) => (b.ts || 0) - (a.ts || 0));
  // Deduplicate cross-wire identical/near-identical headlines
  const deduped = [];
  const seenPrefixes = new Set();
  for (const item of combined) {
    const key = item.text.replace(/[【】\[\]\s—\-:：,，.。]/g, '').slice(0, 24);
    if (seenPrefixes.has(key)) continue;
    seenPrefixes.add(key);
    deduped.push(item);
  }
  return deduped.slice(0, 30);
}

const AKSHARE_CACHE_TTL_MS = 120 * 1000; // 2分钟缓存（> 默认30s轮询），避免每轮spawn子进程
const AKSHARE_BACKOFF_BASE_MS = 60 * 1000;
const AKSHARE_BACKOFF_MAX_MS = 10 * 60 * 1000;
let akshareGlobalCache = { map: null, fetchedAt: 0, retryAfter: 0, failCount: 0, inFlight: null };

function fetchAkshareGlobalSpot() {
  const now = Date.now();
  if (akshareGlobalCache.map && (now - akshareGlobalCache.fetchedAt) < AKSHARE_CACHE_TTL_MS) {
    return Promise.resolve(akshareGlobalCache.map);
  }
  if (now < akshareGlobalCache.retryAfter) {
    return Promise.resolve(akshareGlobalCache.map || null);
  }
  if (akshareGlobalCache.inFlight) {
    return akshareGlobalCache.inFlight;
  }
  const pyBin = path.join(__dirname, '.venv', 'bin', 'python');
  const script = `
import json, akshare as ak
df = ak.index_global_spot_em()
out = {}
for _, r in df.iterrows():
    code = str(r.get('代码', '')).strip()
    if code:
        out[code] = {
            'price': float(r.get('最新价') or 0),
            'changePct': float(r.get('涨跌幅') or 0),
            'change': float(r.get('涨跌额') or 0),
            'high': float(r.get('最高') or 0),
            'low': float(r.get('最低') or 0),
            'open': float(r.get('今开') or 0),
            'prevClose': float(r.get('昨收') or 0)
        }
print(json.dumps(out))
`;
  const p = new Promise(resolve => {
    const recordFailure = () => {
      const failCount = akshareGlobalCache.failCount + 1;
      const delay = Math.min(
        AKSHARE_BACKOFF_MAX_MS,
        AKSHARE_BACKOFF_BASE_MS * Math.pow(2, Math.min(failCount - 1, 4))
      );
      akshareGlobalCache = {
        ...akshareGlobalCache,
        failCount,
        retryAfter: Date.now() + delay
      };
      resolve(akshareGlobalCache.map || null);
    };
    execFile(pyBin, ['-c', script], { timeout: 7000 }, (err, stdout) => {
      if (err || !stdout) return recordFailure();
      try {
        const parsed = JSON.parse(stdout.trim());
        akshareGlobalCache = {
          map: parsed,
          fetchedAt: Date.now(),
          retryAfter: 0,
          failCount: 0,
          inFlight: null
        };
        resolve(parsed);
      } catch {
        recordFailure();
      }
    });
  }).finally(() => {
    akshareGlobalCache.inFlight = null;
  });
  akshareGlobalCache.inFlight = p;
  return p;
}

async function fetchMacroQuotesMerged(assets) {
  const quoteById = new Map();
  const sourceErrors = [];
  const attemptedSources = [];

  const pushCoolingSkip = name => {
    const now = Date.now();
    const entry = getSourceEntry(name, now);
    const lastErr = entry?.lastError;
    sourceErrors.push({
      name,
      label: getSourceLabel(name),
      kind: lastErr?.kind || 'unknown',
      message: lastErr?.message || '冷却中已跳过',
      httpStatus: lastErr?.httpStatus ?? null,
      at: lastErr?.at || null,
      coolingDown: true,
      cooldownRemainingMs: getCooldownRemainingMs(name, now)
    });
  };

  const pushRecordedFailure = (name, err, started) => {
    const recorded = recordSourceFailure(name, err, {
      latencyMs: Date.now() - started,
      httpStatus: err?.httpStatus
    });
    sourceErrors.push({
      name,
      label: getSourceLabel(name),
      kind: recorded?.kind || 'unknown',
      message: recorded?.message || '',
      httpStatus: recorded?.httpStatus ?? null,
      at: recorded?.at || new Date().toISOString(),
      coolingDown: isSourceCoolingDown(name),
      cooldownRemainingMs: getCooldownRemainingMs(name)
    });
  };

  // 1. Primary: Tencent for mapped symbols
  const tencentMapped = assets.filter(a => TENCENT_MACRO_MAP[a.id]);
  if (tencentMapped.length > 0) {
    attemptedSources.push('tencent');
    if (isSourceCoolingDown('tencent')) {
      pushCoolingSkip('tencent');
    } else {
      const started = Date.now();
      try {
        const tencentQuotes = await fetchTencentMacroQuotes(assets);
        let added = 0;
        for (const q of tencentQuotes) {
          if (q && isValidPositivePrice(q.price)) {
            quoteById.set(q.id, q);
            added += 1;
          }
        }
        if (added > 0) {
          recordSourceSuccess('tencent', { latencyMs: Date.now() - started });
        } else {
          const emptyErr = new Error('腾讯宏观返回 0 条有效报价');
          emptyErr.kind = 'empty';
          throw emptyErr;
        }
      } catch (err) {
        pushRecordedFailure('tencent', err, started);
      }
    }
  }

  // 2. Fallback: Sina for mapped assets missing from Tencent
  const missingAfterTencent = assets.filter(a => !quoteById.has(a.id));
  const sinaMapped = missingAfterTencent.filter(a => SINA_MACRO_MAP[a.id]);
  if (sinaMapped.length > 0) {
    attemptedSources.push('sina');
    if (isSourceCoolingDown('sina')) {
      pushCoolingSkip('sina');
    } else {
      const started = Date.now();
      try {
        const sinaQuotes = await fetchSinaMacroQuotes(missingAfterTencent);
        let added = 0;
        for (const q of sinaQuotes) {
          if (q && isValidPositivePrice(q.price)) {
            quoteById.set(q.id, q);
            added += 1;
          }
        }
        if (added > 0) {
          recordSourceSuccess('sina', { latencyMs: Date.now() - started });
        } else {
          const emptyErr = new Error('新浪宏观返回 0 条有效报价');
          emptyErr.kind = 'empty';
          throw emptyErr;
        }
      } catch (err) {
        pushRecordedFailure('sina', err, started);
      }
    }
  }

  // 3. Fallback: Yahoo chart API (^TNX) for US10Y
  const us10yAsset = assets.find(a => a.id === 'US10Y' && !quoteById.has(a.id));
  if (us10yAsset) {
    attemptedSources.push('yahoo');
    if (isSourceCoolingDown('yahoo')) {
      pushCoolingSkip('yahoo');
    } else {
      const started = Date.now();
      try {
        const us10yQuote = await fetchYahooUs10y(us10yAsset);
        if (us10yQuote && isValidPositivePrice(us10yQuote.price)) {
          quoteById.set(us10yQuote.id, us10yQuote);
          recordSourceSuccess('yahoo', { latencyMs: Date.now() - started });
        } else {
          const emptyErr = new Error('Yahoo US10Y 返回 0 条有效报价');
          emptyErr.kind = 'empty';
          throw emptyErr;
        }
      } catch (err) {
        pushRecordedFailure('yahoo', err, started);
      }
    }
  }

  // 4. Fallback: Eastmoney for any assets missing after Tencent/Sina/Yahoo
  const missingAfterYahoo = assets.filter(a => !quoteById.has(a.id));
  if (missingAfterYahoo.length > 0) {
    attemptedSources.push('eastmoney');
    if (isSourceCoolingDown('eastmoney')) {
      pushCoolingSkip('eastmoney');
    } else {
      const started = Date.now();
      try {
        const emQuotes = await fetchEastmoneyMacroQuotes(missingAfterYahoo);
        let added = 0;
        for (const q of emQuotes) {
          if (q && isValidPositivePrice(q.price)) {
            quoteById.set(q.id, q);
            added += 1;
          }
        }
        if (added > 0) {
          recordSourceSuccess('eastmoney', { latencyMs: Date.now() - started });
        } else {
          const emptyErr = new Error('东财宏观返回 0 条有效报价');
          emptyErr.kind = 'empty';
          throw emptyErr;
        }
      } catch (err) {
        pushRecordedFailure('eastmoney', err, started);
      }
    }
  }

  // 5. Fallback: AkShare global spot for any still-missing assets
  const missingAfterEm = assets.filter(a => !quoteById.has(a.id));
  if (missingAfterEm.length > 0) {
    attemptedSources.push('akshare');
    if (isSourceCoolingDown('akshare')) {
      pushCoolingSkip('akshare');
    } else {
      const started = Date.now();
      try {
        const akMap = await fetchAkshareGlobalSpot();
        if (!akMap || typeof akMap !== 'object') {
          const emptyErr = new Error('AkShare 未返回可用数据');
          emptyErr.kind = 'empty';
          throw emptyErr;
        }
        let added = 0;
        for (const asset of missingAfterEm) {
          const secidCode = String(asset.secid || '').split('.').slice(1).join('.');
          const live = akMap[asset.id] || (secidCode ? akMap[secidCode] : null);
          if (live && isValidPositivePrice(Number(live.price))) {
            const price = Number(live.price);
            const hasChangePct = live.changePct !== null && live.changePct !== undefined && live.changePct !== '';
            const rawChangePct = hasChangePct ? Number(live.changePct) : NaN;
            const change = Number(live.change);
            const high = Number(live.high);
            const low = Number(live.low);
            const open = Number(live.open);
            const rawPrevClose = Number(live.prevClose);
            const validPrevClose = isValidPositivePrice(rawPrevClose) ? rawPrevClose : null;
            const changePct = Number.isFinite(rawChangePct)
              ? rawChangePct
              : (validPrevClose !== null ? Number((((price - validPrevClose) / validPrevClose) * 100).toFixed(2)) : null);
            quoteById.set(asset.id, {
              id: asset.id,
              secid: asset.secid,
              name: asset.name,
              category: asset.category,
              unit: asset.unit,
              pinned: asset.pinned !== false,
              price,
              changePct,
              change: Number.isFinite(change) ? change : 0,
              high: isValidPositivePrice(high) ? high : price,
              low: isValidPositivePrice(low) ? low : price,
              open: isValidPositivePrice(open) ? open : price,
              prevClose: validPrevClose,
              source: 'akshare_em'
            });
            added += 1;
          }
        }
        if (added > 0) {
          recordSourceSuccess('akshare', { latencyMs: Date.now() - started });
        } else if (Object.keys(akMap).length === 0) {
          const emptyErr = new Error('AkShare 返回空映射');
          emptyErr.kind = 'empty';
          throw emptyErr;
        }
      } catch (err) {
        pushRecordedFailure('akshare', err, started);
      }
    }
  }

  const quotes = assets.map(asset => quoteById.get(asset.id) || makeNoDataMacroQuote(asset));
  const liveSources = [...new Set(quotes.map(q => q.source).filter(s => s && s !== 'no_data'))];
  const rawSource = liveSources.length === 0 ? 'no_data' : liveSources.join('+');
  const sourceErrorSummary = summarizeSourceErrors(attemptedSources);
  return { quotes, ...resolveMacroSourcePayload(rawSource), sourceErrors, sourceErrorSummary };
}

async function pollMacroQuotes({ getDigestConfig } = {}) {
  if (inFlightPoll) return inFlightPoll;
  inFlightPoll = (async () => {
    const config = readMacroConfig();
    const assets = config.assets || DEFAULT_MACRO_ASSETS;
    const {
      quotes: fetchedQuotes,
      sourceRaw,
      sourceErrors,
      sourceErrorSummary
    } = await fetchMacroQuotesMerged(assets);
    const quotes = [...fetchedQuotes];

    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const nowLocal = new Date(now).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' });
    const nowSession = getSessionInfo(now);
    const cooldownMs = config.cooldownMin * 60 * 1000;
    const newIncidents = [];
    const existingIncidents = readMacroIncidents();

    const [vixQuote, newsItems] = await Promise.all([
      fetchVixPanicIndex(),
      fetchBreakingNews()
    ]);
    if (vixQuote && isValidPositivePrice(vixQuote.price)) {
      quotes.unshift(vixQuote);
    }
    if (newsItems.length > 0) {
      const firstBatch = seenNewsIds.size === 0;
      const existingIds = new Set(existingIncidents.map(i => i.id));
      for (const item of newsItems) {
        if (!seenNewsIds.has(item.id)) {
          seenNewsIds.add(item.id);
          const isFresh = item.ts && (now - item.ts) <= 30 * 60 * 1000;
          const incId = `news-${item.id}`;
          if (!firstBatch && item.urgent && isFresh && !existingIds.has(incId)) {
            const newsSession = getSessionInfo(item.ts || now);
            newIncidents.push({
              id: incId,
              assetId: 'NEWS',
              sourceLabel: item.sourceLabel || '快讯',
              name: `${item.sourceLabel || '快讯'} · ${item.keywords.join('/')}`,
              category: item.sourceLabel || '快讯',
              price: '--',
              changePct: 0,
              spike15mPct: 0,
              ruleType: 'breaking_news',
              direction: 'up',
              headline: item.text.slice(0, 140),
              impactHint: `来源：${item.sourceLabel || '快讯'} · 关键词：${item.keywords.join('、')}`,
              sessionLabel: newsSession.sessionLabel,
              sessionNote: newsSession.sessionNote,
              triggeredAt: nowIso,
              triggeredAtLocal: item.time || nowLocal
            });
          }
        }
      }
      latestNews = newsItems;
    }

    const quotesWithFallback = applyLastGoodFallback(quotes, lastGoodQuoteMap);

    let crossStateDirty = false;
    const enrichedQuotes = quotesWithFallback.map(q => {
      const cutoff30m = now - HISTORY_RETENTION_MS;
      const prevHist = (historyMap.get(q.id) || []).filter(
        p => p && p.ts >= cutoff30m && isValidPositivePrice(p.price)
      );
      const assetMeta = assets.find(a => a.id === q.id);
      const alertEnabled = isAlertEnabled(assetMeta);

      // B05 + stale guard: Never record invalid/null/stale prices or evaluate spike/daily triggers
      if (q.stale === true || q.source === 'no_data' || !isValidPositivePrice(q.price)) {
        historyMap.set(q.id, prevHist);
        return {
          ...q,
          alertEnabled,
          spike15mPct: 0,
          impactHint: ''
        };
      }

      // I28: 15-min rolling velocity using only valid prior samples aged [10m, 15m]
      const cutoff15m = now - SPIKE_WINDOW_MS;
      const maxRefTs = now - SPIKE_MIN_AGE_MS;
      const refPoint = prevHist.find(
        p => p.ts >= cutoff15m && p.ts <= maxRefTs && isValidPositivePrice(p.price)
      );
      const spike15mPct = refPoint
        ? Number((((q.price - refPoint.price) / refPoint.price) * 100).toFixed(2))
        : 0;

      prevHist.push({ ts: now, price: q.price });
      historyMap.set(q.id, prevHist);

      const evalResult = evaluateMacroQuoteTriggers(q, assetMeta, config, {
        spike15mPct,
        hasSpikeRef: Boolean(refPoint)
      });
      const changePct = evalResult.changePct;
      const triggers = [];
      let pendingDailyCross = null;

      // alertEnabled === false (e.g. BTC): skip incident/webhook & cross state, keep quote in state list
      if (evalResult.alertEnabled) {
        for (const t of evalResult.triggers) {
          if (t.ruleType === 'spike_15m') triggers.push(t);
        }

        // I29: Edge/crossing trigger for daily_move (supports pct & bp modes);
        // missing prevClose never resets session state, and activeDir is committed
        // only after cooldown passes so suppressed crossings retry later.
        const canEvaluateDaily = evalResult.mode === 'bp'
          ? evalResult.dailyBp !== null
          : changePct !== null;
        if (canEvaluateDaily) {
          const prevState = dailyCrossStateMap.get(q.id);
          const hasValidPrevClose = isValidPositivePrice(q.prevClose);
          const hasPrevValidClose = Boolean(prevState && isValidPositivePrice(prevState.prevClose));
          const sameSession = !prevState ||
            !hasValidPrevClose ||
            !hasPrevValidClose ||
            Math.abs(prevState.prevClose - q.prevClose) <= 1e-6;
          const prevActiveDir = sameSession && prevState ? prevState.activeDir : null;
          const storedPrevClose = hasValidPrevClose
            ? q.prevClose
            : (hasPrevValidClose ? prevState.prevClose : null);
          const crossedDir = evalResult.crossedDir;

          if (crossedDir !== null) {
            if (prevActiveDir !== crossedDir) {
              pendingDailyCross = { crossedDir, prevActiveDir, storedPrevClose };
              triggers.push({
                ruleType: 'daily_move',
                direction: crossedDir,
                headline: evalResult.dailyCrossCandidate.headline
              });
            } else {
              const nextState = { activeDir: crossedDir, prevClose: storedPrevClose };
              if (
                !prevState ||
                prevState.activeDir !== nextState.activeDir ||
                prevState.prevClose !== nextState.prevClose
              ) {
                dailyCrossStateMap.set(q.id, nextState);
                crossStateDirty = true;
              }
            }
          } else {
            const nextState = { activeDir: null, prevClose: storedPrevClose };
            if (
              !prevState ||
              prevState.activeDir !== nextState.activeDir ||
              prevState.prevClose !== nextState.prevClose
            ) {
              dailyCrossStateMap.set(q.id, nextState);
              crossStateDirty = true;
            }
          }
        }
      }

      for (const trig of triggers) {
        const cdKey = `${q.id}:${trig.ruleType}:${trig.direction}`;
        const lastFired = cooldownMap.get(cdKey) || 0;
        if (now - lastFired >= cooldownMs) {
          cooldownMap.set(cdKey, now);
          if (trig.ruleType === 'daily_move' && pendingDailyCross) {
            dailyCrossStateMap.set(q.id, {
              activeDir: pendingDailyCross.crossedDir,
              prevClose: pendingDailyCross.storedPrevClose
            });
            crossStateDirty = true;
          }
          const incident = {
            id: `inc-${now}-${q.id}-${trig.ruleType}`,
            assetId: q.id,
            name: q.name,
            category: q.category,
            price: q.price,
            changePct: changePct ?? 0,
            ...(evalResult.dailyBp !== null ? { dailyBp: evalResult.dailyBp } : {}),
            spike15mPct,
            ruleType: trig.ruleType,
            direction: trig.direction,
            headline: trig.headline,
            impactHint: trig.direction === 'up' ? (assetMeta?.impactUp || '') : (assetMeta?.impactDown || ''),
            sessionLabel: nowSession.sessionLabel,
            sessionNote: nowSession.sessionNote,
            triggeredAt: nowIso,
            triggeredAtLocal: nowLocal
          };
          newIncidents.push(incident);
        } else if (trig.ruleType === 'daily_move' && pendingDailyCross) {
          // Cooldown swallowed this crossing: keep prevActiveDir so it retries once cooldown expires
          const prevState = dailyCrossStateMap.get(q.id);
          const nextState = {
            activeDir: pendingDailyCross.prevActiveDir,
            prevClose: pendingDailyCross.storedPrevClose
          };
          if (
            !prevState ||
            prevState.activeDir !== nextState.activeDir ||
            prevState.prevClose !== nextState.prevClose
          ) {
            dailyCrossStateMap.set(q.id, nextState);
            crossStateDirty = true;
          }
        }
      }

      const defaultImpact = q.id === 'VIX'
        ? (q.price >= 25 ? '市场恐慌升温，注意控制仓位与回撤' : '全球波动率处于可控区间')
        : ((evalResult.mode === 'bp' ? (evalResult.dailyBp ?? 0) : (changePct ?? 0)) >= 0
          ? (assetMeta?.impactUp || '')
          : (assetMeta?.impactDown || ''));

      return {
        ...q,
        alertEnabled: evalResult.alertEnabled,
        ...(evalResult.dailyBp !== null ? { dailyBp: evalResult.dailyBp } : {}),
        spike15mPct,
        impactHint: defaultImpact
      };
    });

    if (crossStateDirty) {
      saveDailyCrossState();
    }

    let lastGoodDirty = false;
    for (const q of enrichedQuotes) {
      if (!q || q.stale === true || q.source === 'no_data' || q.source === 'sim') continue;
      if (!isValidPositivePrice(Number(q.price))) continue;
      const { stale, staleSince, spike15mPct, ...clean } = q;
      lastGoodQuoteMap.set(q.id, {
        ...clean,
        price: Number(q.price),
        fetchedAt: nowIso
      });
      lastGoodDirty = true;
    }
    if (lastGoodDirty) {
      saveLastGoodQuotes();
    }

    if (newIncidents.length > 0) {
      if (!config.linkageConfirmEnabled) {
        writeMacroIncidents([...newIncidents, ...existingIncidents]);
        if (config.webhookEnabled && typeof getDigestConfig === 'function') {
          const dCfg = getDigestConfig();
          if (dCfg?.webhookUrl) {
            for (const inc of newIncidents) {
              await sendMacroWebhook(dCfg.webhookUrl, dCfg.webhookType, inc);
            }
          }
        }
      } else {
        const dCfg = (config.webhookEnabled && typeof getDigestConfig === 'function')
          ? getDigestConfig()
          : null;
        const canSendWebhook = Boolean(config.webhookEnabled && dCfg?.webhookUrl);
        const seenInBatch = [];

        for (const inc of newIncidents) {
          if (inc.ruleType === 'breaking_news') {
            if (canSendWebhook) {
              await sendMacroWebhook(dCfg.webhookUrl, dCfg.webhookType, inc);
              inc.webhookSent = true;
              inc.webhookSentAt = nowIso;
            }
            continue;
          }

          const windowPool = [...existingIncidents, ...seenInBatch];
          const evalConfirm = evaluateLinkageConfirmation(windowPool, inc, now, {
            lastComboAt: linkageComboCooldownMap
          });

          if (evalConfirm.confirmed) {
            const comboKey = buildLinkageComboKey(evalConfirm.direction, evalConfirm.combo);
            const comboSummary = buildLinkageComboSummary(evalConfirm, [...windowPool, inc]);
            if (canSendWebhook) {
              linkageComboCooldownMap.set(comboKey, now);
              const webhookPayload = {
                ...inc,
                linkageDirection: evalConfirm.direction,
                linkageCombo: evalConfirm.combo,
                linkageComboKey: comboKey,
                linkageSummary: comboSummary
              };
              await sendMacroWebhook(dCfg.webhookUrl, dCfg.webhookType, webhookPayload);
              const comboSet = new Set(evalConfirm.combo);
              for (const rel of [...windowPool, inc]) {
                if (!rel || rel.ruleType === 'breaking_news') continue;
                const relId = normalizeLinkageAssetId(rel.assetId);
                if (!comboSet.has(relId)) continue;
                const relTs = parseIncidentTs(rel);
                if (relTs === null || relTs < now - LINKAGE_CONFIRM_WINDOW_MS || relTs > now) continue;
                if (riskDirection(relId, rel.direction) !== evalConfirm.direction) continue;
                rel.webhookSent = true;
                rel.webhookSentAt = nowIso;
                rel.linkageDirection = evalConfirm.direction;
                rel.linkageCombo = evalConfirm.combo;
                rel.linkageSummary = comboSummary;
                delete rel.webhookSuppressed;
              }
            } else {
              inc.webhookSuppressed = 'awaiting_confirmation';
            }
          } else {
            inc.webhookSuppressed = 'awaiting_confirmation';
          }
          seenInBatch.push(inc);
        }

        writeMacroIncidents([...newIncidents, ...existingIncidents]);
      }
    }

    latestQuotes = enrichedQuotes;
    lastPollAt = nowIso;
    lastSource = sourceRaw;
    latestSourceErrors = Array.isArray(sourceErrors) ? sourceErrors : [];
    latestSourceErrorSummary = sourceErrorSummary || '';

    return {
      config,
      presets: PRESET_MACRO_ASSETS,
      quotes: latestQuotes,
      news: latestNews,
      incidents: readMacroIncidents(),
      newIncidents,
      lastPollAt,
      sourceErrors: latestSourceErrors,
      sourceErrorSummary: latestSourceErrorSummary,
      ...resolveMacroSourcePayload(lastSource)
    };
  })().finally(() => {
    inFlightPoll = null;
  });
  return inFlightPoll;
}

function getMacroState() {
  return {
    config: readMacroConfig(),
    presets: PRESET_MACRO_ASSETS,
    quotes: latestQuotes,
    news: latestNews,
    incidents: readMacroIncidents(),
    lastPollAt,
    sourceErrors: latestSourceErrors,
    sourceErrorSummary: latestSourceErrorSummary,
    ...resolveMacroSourcePayload(lastSource)
  };
}

function startMacroScheduler({ getDigestConfig } = {}) {
  if (bootTimer) clearTimeout(bootTimer);
  if (pollTimer) clearInterval(pollTimer);
  const runTick = async () => {
    if (inFlightPoll) return;
    const cfg = readMacroConfig();
    if (!cfg.enabled) return;
    try {
      await pollMacroQuotes({ getDigestConfig });
    } catch {
      // Non-fatal: next scheduled tick will retry
    }
  };
  // Initial poll shortly after boot
  bootTimer = setTimeout(runTick, 1500);
  pollTimer = setInterval(async () => {
    if (inFlightPoll) return;
    let cfg;
    try {
      cfg = readMacroConfig();
    } catch (err) {
      console.error('[MacroScheduler] Failed to read macro config:', err?.message || err);
      return;
    }
    if (!cfg.enabled) return;
    // Respect configured pollIntervalSec dynamically
    const elapsedSec = lastPollAt ? (Date.now() - Date.parse(lastPollAt)) / 1000 : 999;
    if (elapsedSec >= cfg.pollIntervalSec) {
      await runTick();
    }
  }, 5000);
}

module.exports = {
  readMacroConfig,
  writeMacroConfig,
  addMacroAsset,
  removeMacroAsset,
  toggleMacroAssetPin,
  readMacroIncidents,
  clearMacroIncidents,
  pollMacroQuotes,
  getMacroState,
  startMacroScheduler,
  DEFAULT_MACRO_ASSETS,
  PRESET_MACRO_ASSETS,
  DEFAULT_MACRO_CONFIG,
  LINKAGE_BATCH1_IDS,
  LINKAGE_CORE_IDS,
  LINKAGE_HOLIDAY_EXTRA_IDS,
  LINKAGE_INVERSE_IDS,
  LINKAGE_DISCLAIMER,
  CORE_LINKAGE_IDS,
  LINKAGE_CONFIRM_WINDOW_MS,
  LINKAGE_COMBO_COOLDOWN_MS,
  buildLinkageBrief,
  riskDirection,
  buildLinkageComboKey,
  evaluateLinkageConfirmation,
  resolveThresholds,
  isAlertEnabled,
  getSessionLabel,
  getSessionInfo,
  evaluateMacroQuoteTriggers,
  mergeMacroConfigWithDefaults,
  sanitizeMacroAsset,
  MACRO_SOURCE_LABELS,
  TENCENT_MACRO_MAP,
  SINA_MACRO_MAP,
  parseSinaMacroFields,
  parseSinaMacroResponse,
  applyLastGoodFallback
};
