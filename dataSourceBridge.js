const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, 'data');
const CONFIG_FILE = path.join(DATA_DIR, 'datasource.json');

const VALID_PROVIDERS = ['tencent', 'sina', 'eastmoney'];
const RECOMMENDED_QUOTE_ORDER = ['tencent', 'sina', 'eastmoney'];
const RECOMMENDED_KLINE_ORDER = ['tencent', 'sina', 'eastmoney'];

function normalizeProviderOrder(input, fallback) {
  const rawList = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(',').map(s => s.trim().toLowerCase())
      : [];
  const seen = new Set();
  const clean = [];
  for (const item of rawList) {
    const key = String(item || '').trim().toLowerCase();
    if (VALID_PROVIDERS.includes(key) && !seen.has(key)) {
      seen.add(key);
      clean.push(key);
    }
  }
  for (const fb of fallback) {
    if (!seen.has(fb)) {
      seen.add(fb);
      clean.push(fb);
    }
  }
  return clean;
}

function getDefaultConfig() {
  return {
    preferPythonServices: false,
    quoteProviderOrder: [...RECOMMENDED_QUOTE_ORDER],
    klineProviderOrder: [...RECOMMENDED_KLINE_ORDER],
    aktoolsUrl: process.env.AKTOOLS_BASE_URL || 'http://127.0.0.1:8888',
    tdxSectorUrl: process.env.SECTOR_HEATMAP_URL || 'http://127.0.0.1:5002',
    tushareToken: process.env.TUSHARE_TOKEN || ''
  };
}

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function readDatasourceConfig() {
  ensureDir();
  if (!fs.existsSync(CONFIG_FILE)) {
    const def = getDefaultConfig();
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(def, null, 2), 'utf8');
    return def;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    const def = getDefaultConfig();
    return {
      ...def,
      ...raw,
      quoteProviderOrder: normalizeProviderOrder(raw.quoteProviderOrder, RECOMMENDED_QUOTE_ORDER),
      klineProviderOrder: normalizeProviderOrder(raw.klineProviderOrder, RECOMMENDED_KLINE_ORDER)
    };
  } catch {
    return getDefaultConfig();
  }
}

function writeDatasourceConfig(patch) {
  ensureDir();
  const current = readDatasourceConfig();
  const next = {
    preferPythonServices: patch.preferPythonServices !== undefined
      ? Boolean(patch.preferPythonServices)
      : current.preferPythonServices,
    quoteProviderOrder: patch.quoteProviderOrder !== undefined
      ? normalizeProviderOrder(patch.quoteProviderOrder, RECOMMENDED_QUOTE_ORDER)
      : current.quoteProviderOrder,
    klineProviderOrder: patch.klineProviderOrder !== undefined
      ? normalizeProviderOrder(patch.klineProviderOrder, RECOMMENDED_KLINE_ORDER)
      : current.klineProviderOrder,
    aktoolsUrl: String(patch.aktoolsUrl ?? current.aktoolsUrl).trim().replace(/\/$/, ''),
    tdxSectorUrl: String(patch.tdxSectorUrl ?? current.tdxSectorUrl).trim().replace(/\/$/, ''),
    tushareToken: patch.tushareToken !== undefined
      ? String(patch.tushareToken).trim()
      : current.tushareToken
  };
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

function sanitizeConfigForClient(cfg) {
  return {
    preferPythonServices: Boolean(cfg.preferPythonServices),
    quoteProviderOrder: normalizeProviderOrder(cfg.quoteProviderOrder, RECOMMENDED_QUOTE_ORDER),
    klineProviderOrder: normalizeProviderOrder(cfg.klineProviderOrder, RECOMMENDED_KLINE_ORDER),
    recommendedQuoteOrder: [...RECOMMENDED_QUOTE_ORDER],
    recommendedKlineOrder: [...RECOMMENDED_KLINE_ORDER],
    aktoolsUrl: cfg.aktoolsUrl || '',
    tdxSectorUrl: cfg.tdxSectorUrl || '',
    hasTushareToken: Boolean(cfg.tushareToken && cfg.tushareToken.length > 0),
    tushareTokenMasked: cfg.tushareToken
      ? `${cfg.tushareToken.slice(0, 4)}****${cfg.tushareToken.slice(-4)}`
      : ''
  };
}

async function pingHttp(url, timeoutMs = 1800, headers = {}) {
  if (!url) return { ok: false, reason: '未配置' };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const started = Date.now();
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers });
    return { ok: res.ok, status: res.status, latencyMs: Date.now() - started };
  } catch (err) {
    return { ok: false, reason: err.name === 'AbortError' ? '超时' : err.message };
  } finally {
    clearTimeout(timer);
  }
}

async function checkDatasourceHealth() {
  const cfg = readDatasourceConfig();
  const [tencent, sina, eastmoney, tdx, aktools] = await Promise.all([
    pingHttp('https://qt.gtimg.cn/q=sh000001', 2500, { 'User-Agent': 'Mozilla/5.0', Referer: 'https://gu.qq.com/' }),
    pingHttp('https://hq.sinajs.cn/list=sh000001', 2500, { 'User-Agent': 'Mozilla/5.0', Referer: 'https://finance.sina.com.cn/' }),
    pingHttp('https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&secids=1.000001&fields=f2', 2500, { 'User-Agent': 'Mozilla/5.0', Referer: 'https://quote.eastmoney.com/' }),
    pingHttp(cfg.tdxSectorUrl ? `${cfg.tdxSectorUrl}/api/sector_data` : '', 1800),
    pingHttp(cfg.aktoolsUrl ? `${cfg.aktoolsUrl}/version` : '', 1800)
  ]);

  return {
    config: sanitizeConfigForClient(cfg),
    health: {
      directTencent: tencent,
      directSina: sina,
      directEastmoney: eastmoney,
      pythonTdx: tdx,
      pythonAktools: aktools,
      tushareConfigured: Boolean(cfg.tushareToken)
    }
  };
}

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = 4500) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function queryTushare(apiName, params = {}, fields = '') {
  const cfg = readDatasourceConfig();
  if (!cfg.tushareToken) throw new Error('Tushare token not configured');
  const json = await fetchJsonWithTimeout('https://api.tushare.pro', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      api_name: apiName,
      token: cfg.tushareToken,
      params,
      fields
    })
  }, 6000);
  if (json.code !== 0) throw new Error(json.msg || 'Tushare API error');
  const colNames = json.data?.fields || [];
  const items = json.data?.items || [];
  return items.map(row => {
    const obj = {};
    colNames.forEach((c, idx) => { obj[c] = row[idx]; });
    return obj;
  });
}

module.exports = {
  readDatasourceConfig,
  writeDatasourceConfig,
  sanitizeConfigForClient,
  checkDatasourceHealth,
  fetchJsonWithTimeout,
  queryTushare
};
