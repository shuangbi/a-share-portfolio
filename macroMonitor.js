/**
 * Real-Time Global Macro & Commodity Incident Monitor
 * Polls global indices, crude oil, gold, FX, and FTSE A50 futures,
 * detects sudden intraday spikes (15m velocity) and daily % threshold breaks,
 * maps each incident to A-share sector impacts, and optionally pushes to webhook.
 */

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const DATA_DIR = path.join(__dirname, 'data');
const MACRO_CONFIG_FILE = path.join(DATA_DIR, 'macro-config.json');
const MACRO_INCIDENTS_FILE = path.join(DATA_DIR, 'macro-incidents.json');
const MACRO_DAILY_STATE_FILE = path.join(DATA_DIR, 'macro-daily-cross-state.json');

const HISTORY_RETENTION_MS = 30 * 60 * 1000;
const SPIKE_WINDOW_MS = 15 * 60 * 1000;
const SPIKE_MIN_AGE_MS = 10 * 60 * 1000; // 参考点年龄至少 10 分钟才参与 15 分钟 spike 判定

const MACRO_SOURCE_LABELS = {
  tencent: '腾讯财经',
  eastmoney: '东方财富',
  akshare_em: 'AkShare(东财)',
  yahoo: 'Yahoo',
  sim: '模拟',
  no_data: '无数据',
  init: '初始化'
};

const DEFAULT_MACRO_ASSETS = [
  {
    id: 'NDX',
    secid: '100.NDX',
    name: '纳斯达克',
    category: '美股',
    unit: '点',
    pinned: true,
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
    impactUp: '人民币走弱(汇率上行)，外资敏感型权重股承压，利好出口链',
    impactDown: '人民币走强(汇率下行)，利好北向资金回流与核心资产'
  }
];

const PRESET_MACRO_ASSETS = [
  {
    id: 'KS11',
    secid: '100.KS11',
    name: '韩国KOSPI',
    category: '亚太',
    unit: '点',
    pinned: true,
    impactUp: '亚太半导体/存储链情绪走强，留意A股半导体联动',
    impactDown: '亚太科技承压，留意消费电子与芯片情绪波动'
  },
  {
    id: 'N225',
    secid: '100.N225',
    name: '日经225',
    category: '亚太',
    unit: '点',
    pinned: true,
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
  assets: DEFAULT_MACRO_ASSETS
};

const historyMap = new Map(); // assetId -> [{ ts, price }]
const cooldownMap = new Map(); // `${assetId}:${ruleType}:${direction}` -> ts
const dailyCrossStateMap = new Map(); // assetId -> { activeDir: 'up' | 'down' | null, prevClose: number | null }
const seenNewsIds = new Set();
let latestQuotes = [];
let latestNews = [];
let lastPollAt = null;
let lastSource = 'init';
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
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function loadDailyCrossState() {
  try {
    if (!fs.existsSync(MACRO_DAILY_STATE_FILE)) return;
    const parsed = JSON.parse(fs.readFileSync(MACRO_DAILY_STATE_FILE, 'utf8'));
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
    ensureDataDir();
    const obj = {};
    for (const [assetId, entry] of dailyCrossStateMap.entries()) {
      obj[assetId] = {
        activeDir: entry?.activeDir === 'up' || entry?.activeDir === 'down' ? entry.activeDir : null,
        prevClose: isValidPositivePrice(entry?.prevClose) ? entry.prevClose : null
      };
    }
    const tmpFile = `${MACRO_DAILY_STATE_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(obj, null, 2), 'utf8');
    fs.renameSync(tmpFile, MACRO_DAILY_STATE_FILE);
  } catch {
    // Non-fatal persistence failure
  }
}

loadDailyCrossState();

function sanitizeMacroAsset(a) {
  const secid = String(a?.secid || '').trim();
  if (!secid || !secid.includes('.')) return null;
  const codePart = secid.split('.').slice(1).join('.') || secid;
  const id = String(a?.id || codePart).trim().toUpperCase().slice(0, 20);
  return {
    id,
    secid,
    name: String(a?.name || id).trim().slice(0, 40),
    category: String(a?.category || '全球').trim().slice(0, 16),
    unit: String(a?.unit || '点').trim().slice(0, 16),
    pinned: a?.pinned !== undefined ? Boolean(a.pinned) : true,
    impactUp: String(a?.impactUp || `${a?.name || id} 走强`).trim().slice(0, 120),
    impactDown: String(a?.impactDown || `${a?.name || id} 走弱`).trim().slice(0, 120)
  };
}

function readMacroConfig() {
  ensureDataDir();
  if (!fs.existsSync(MACRO_CONFIG_FILE)) {
    fs.writeFileSync(MACRO_CONFIG_FILE, JSON.stringify(DEFAULT_MACRO_CONFIG, null, 2), 'utf8');
    return { ...DEFAULT_MACRO_CONFIG, assets: DEFAULT_MACRO_ASSETS.map(a => ({ ...a })) };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(MACRO_CONFIG_FILE, 'utf8'));
    const assets = Array.isArray(parsed.assets) && parsed.assets.length > 0
      ? parsed.assets.map(sanitizeMacroAsset).filter(Boolean)
      : DEFAULT_MACRO_ASSETS.map(a => ({ ...a }));
    return { ...DEFAULT_MACRO_CONFIG, ...parsed, assets };
  } catch {
    return { ...DEFAULT_MACRO_CONFIG, assets: DEFAULT_MACRO_ASSETS.map(a => ({ ...a })) };
  }
}

function writeMacroConfig(input) {
  ensureDataDir();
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
    assets: assets.length > 0 ? assets : prev.assets
  };
  fs.writeFileSync(MACRO_CONFIG_FILE, JSON.stringify(next, null, 2), 'utf8');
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
  if (!fs.existsSync(MACRO_INCIDENTS_FILE)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(MACRO_INCIDENTS_FILE, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeMacroIncidents(list) {
  ensureDataDir();
  fs.writeFileSync(MACRO_INCIDENTS_FILE, JSON.stringify(list.slice(0, 100), null, 2), 'utf8');
}

function clearMacroIncidents() {
  writeMacroIncidents([]);
  return [];
}

const TENCENT_MACRO_MAP = {
  NDX: { sym: 'us.IXIC', kind: 'tilde' },
  SPX: { sym: 'us.INX', kind: 'tilde' },
  HSTECH: { sym: 'hkHSTECH', kind: 'tilde' },
  KS11: { sym: 'gzKS11', kind: 'gz' },
  N225: { sym: 'gzN225', kind: 'gz' },
  CL00Y: { sym: 'hf_CL', kind: 'hf' },
  B00Y: { sym: 'hf_OIL', kind: 'hf' },
  GC00Y: { sym: 'hf_GC', kind: 'hf' }
};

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
  const timeout = setTimeout(() => controller.abort(), 3500);
  try {
    const res = await fetch(`https://qt.gtimg.cn/q=${syms}`, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0' }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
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
        changePct = hasChangePct ? Number(f[5]) : null;
        const derivedPrevClose = hasChange ? Number((price - change).toFixed(2)) : NaN;
        prevClose = isValidPositivePrice(derivedPrevClose) ? derivedPrevClose : null;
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
  const timeout = setTimeout(() => controller.abort(), 4500);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0' }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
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
      const changePct = hasChangePct ? Number(row.f3) : NaN;
      const change = Number(row.f4);
      const high = Number(row.f15);
      const low = Number(row.f16);
      const open = Number(row.f17);
      const prevClose = Number(row.f18);
      return {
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

async function fetchVixPanicIndex() {
  const url = 'https://query1.finance.yahoo.com/v8/finance/chart/%5EVIX?range=5d&interval=1d';
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4500);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0' }
    });
    if (!res.ok) return null;
    const json = await res.json();
    const result = json?.chart?.result?.[0];
    const meta = result?.meta;
    const price = Number(meta?.regularMarketPrice);
    if (!Number.isFinite(price) || price <= 0) return null;
    const closes = result?.indicators?.quote?.[0]?.close?.filter(v => Number.isFinite(v)) || [];
    const rawPrevClose = closes.length >= 2 ? Number(closes[closes.length - 2]) : Number(meta?.chartPreviousClose);
    const prevClose = isValidPositivePrice(rawPrevClose) ? rawPrevClose : null;
    const changePct = prevClose !== null ? Number((((price - prevClose) / prevClose) * 100).toFixed(2)) : null;
    const panicLevel = price >= 30 ? '高度恐慌' : price >= 20 ? '警惕升温' : price >= 15 ? '正常波动' : '极度平静';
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
  } catch {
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

  // 1. Primary: Tencent for mapped symbols
  try {
    const tencentQuotes = await fetchTencentMacroQuotes(assets);
    for (const q of tencentQuotes) {
      if (q && isValidPositivePrice(q.price)) {
        quoteById.set(q.id, q);
      }
    }
  } catch {
    // Non-fatal: fall through to Eastmoney for all missing assets
  }

  // 2. Fallback: Eastmoney for any assets missing from Tencent
  const missingAfterTencent = assets.filter(a => !quoteById.has(a.id));
  if (missingAfterTencent.length > 0) {
    try {
      const emQuotes = await fetchEastmoneyMacroQuotes(missingAfterTencent);
      for (const q of emQuotes) {
        if (q && isValidPositivePrice(q.price)) {
          quoteById.set(q.id, q);
        }
      }
    } catch {
      // Non-fatal: fall through to AkShare for remaining missing assets
    }
  }

  // 3. Fallback: AkShare global spot for any still-missing assets
  const missingAfterEm = assets.filter(a => !quoteById.has(a.id));
  if (missingAfterEm.length > 0) {
    const akMap = await fetchAkshareGlobalSpot().catch(() => null);
    if (akMap && typeof akMap === 'object') {
      for (const asset of missingAfterEm) {
        const secidCode = String(asset.secid || '').split('.').slice(1).join('.');
        const live = akMap[asset.id] || (secidCode ? akMap[secidCode] : null);
        if (live && isValidPositivePrice(Number(live.price))) {
          const price = Number(live.price);
          const hasChangePct = live.changePct !== null && live.changePct !== undefined && live.changePct !== '';
          const changePct = hasChangePct ? Number(live.changePct) : NaN;
          const change = Number(live.change);
          const high = Number(live.high);
          const low = Number(live.low);
          const open = Number(live.open);
          const prevClose = Number(live.prevClose);
          quoteById.set(asset.id, {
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
            source: 'akshare_em'
          });
        }
      }
    }
  }

  const quotes = assets.map(asset => quoteById.get(asset.id) || makeNoDataMacroQuote(asset));
  const liveSources = [...new Set(quotes.map(q => q.source).filter(s => s && s !== 'no_data'))];
  const rawSource = liveSources.length === 0 ? 'no_data' : liveSources.join('+');
  return { quotes, ...resolveMacroSourcePayload(rawSource) };
}

async function pollMacroQuotes({ getDigestConfig } = {}) {
  if (inFlightPoll) return inFlightPoll;
  inFlightPoll = (async () => {
    const config = readMacroConfig();
    const assets = config.assets || DEFAULT_MACRO_ASSETS;
    const { quotes: fetchedQuotes, sourceRaw } = await fetchMacroQuotesMerged(assets);
    const quotes = [...fetchedQuotes];

    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const nowLocal = new Date(now).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' });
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
              triggeredAt: nowIso,
              triggeredAtLocal: item.time || nowLocal
            });
          }
        }
      }
      latestNews = newsItems;
    }

    let crossStateDirty = false;
    const enrichedQuotes = quotes.map(q => {
      const cutoff30m = now - HISTORY_RETENTION_MS;
      const prevHist = (historyMap.get(q.id) || []).filter(
        p => p && p.ts >= cutoff30m && isValidPositivePrice(p.price)
      );

      // B05: Never record invalid/null prices or evaluate spike/daily triggers on no_data
      if (!isValidPositivePrice(q.price)) {
        historyMap.set(q.id, prevHist);
        return {
          ...q,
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

      const assetMeta = assets.find(a => a.id === q.id);
      const triggers = [];
      if (refPoint && Math.abs(spike15mPct) >= config.spikePctThreshold) {
        triggers.push({
          ruleType: 'spike_15m',
          direction: spike15mPct >= 0 ? 'up' : 'down',
          headline: `15分钟快速${spike15mPct >= 0 ? '拉升' : '下挫'} ${spike15mPct >= 0 ? '+' : ''}${spike15mPct}%`
        });
      }

      // I29: Edge/crossing trigger for daily_move; missing prevClose never resets session state,
      // and activeDir is committed only after cooldown passes so suppressed crossings retry later.
      const changePct = Number.isFinite(q.changePct) ? q.changePct : null;
      let pendingDailyCross = null;
      if (changePct !== null) {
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
        const crossedDir = Math.abs(changePct) >= config.dailyPctThreshold
          ? (changePct >= 0 ? 'up' : 'down')
          : null;

        if (crossedDir !== null) {
          if (prevActiveDir !== crossedDir) {
            pendingDailyCross = { crossedDir, prevActiveDir, storedPrevClose };
            triggers.push({
              ruleType: 'daily_move',
              direction: crossedDir,
              headline: `日内涨跌幅达 ${changePct >= 0 ? '+' : ''}${changePct}% (阈值 ±${config.dailyPctThreshold}%)`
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
            spike15mPct,
            ruleType: trig.ruleType,
            direction: trig.direction,
            headline: trig.headline,
            impactHint: trig.direction === 'up' ? (assetMeta?.impactUp || '') : (assetMeta?.impactDown || ''),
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
        : ((changePct ?? 0) >= 0 ? (assetMeta?.impactUp || '') : (assetMeta?.impactDown || ''));

      return {
        ...q,
        spike15mPct,
        impactHint: defaultImpact
      };
    });

    if (crossStateDirty) {
      saveDailyCrossState();
    }

    if (newIncidents.length > 0) {
      writeMacroIncidents([...newIncidents, ...existingIncidents]);
      if (config.webhookEnabled && typeof getDigestConfig === 'function') {
        const dCfg = getDigestConfig();
        if (dCfg?.webhookUrl) {
          for (const inc of newIncidents) {
            await sendMacroWebhook(dCfg.webhookUrl, dCfg.webhookType, inc);
          }
        }
      }
    }

    latestQuotes = enrichedQuotes;
    lastPollAt = nowIso;
    lastSource = sourceRaw;

    return {
      config,
      presets: PRESET_MACRO_ASSETS,
      quotes: latestQuotes,
      news: latestNews,
      incidents: readMacroIncidents(),
      newIncidents,
      lastPollAt,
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
    const cfg = readMacroConfig();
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
  startMacroScheduler
};
