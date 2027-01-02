const path = require('path');
const {
  recordSourceSuccess,
  recordSourceFailure,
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

function getConfigFile() {
  return path.join(resolveDataDir(DEFAULT_DATA_DIR), 'datasource.json');
}

const VALID_PROVIDERS = ['tencent', 'sina', 'eastmoney'];
const RECOMMENDED_QUOTE_ORDER = ['tencent', 'sina', 'eastmoney'];
const RECOMMENDED_KLINE_ORDER = ['tencent', 'sina', 'eastmoney'];
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const BLOCKED_SERVICE_PORTS = new Set([
  1433, 1521, 3306, 3389, 5432, 6379, 11211, 27017
]);

function isPrivateDatasourceAllowed() {
  const raw = String(process.env.ALLOW_PRIVATE_DATASOURCE_URLS || '').trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

function getTdxAuthHeaders() {
  const token = String(process.env.SECTOR_API_TOKEN || '').trim()
    || String(process.env.API_AUTH_TOKEN || '').trim();
  return token ? { 'X-API-Token': token } : {};
}

function normalizeHostname(hostname) {
  const h = String(hostname || '').trim().toLowerCase();
  return h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h;
}

function parseIpv4Octets(host) {
  const m = String(host || '').match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const octets = m.slice(1).map(Number);
  if (octets.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return octets;
}

function isPrivateIpv4(octets) {
  if (!octets) return false;
  const [a, b] = octets;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function isPrivateIpv6Ula(host) {
  const h = String(host || '').toLowerCase();
  return h.includes(':') && !h.includes('.') && /^f[cd][0-9a-f]{0,2}:/i.test(h);
}

function validateServiceUrl(rawUrl, fieldName = 'serviceUrl') {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) return { ok: true, url: '' };

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: `${fieldName} 不是合法的 URL` };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: `${fieldName} 仅允许 http:// 或 https:// 协议` };
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, reason: `${fieldName} 禁止包含用户名或密码凭据` };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, reason: `${fieldName} 禁止包含查询参数或锚点` };
  }

  if (parsed.port !== '') {
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { ok: false, reason: `${fieldName} 端口号无效 (${parsed.port})` };
    }
    const isStandardHttpPort = port === 80 || port === 443;
    if ((!isStandardHttpPort && port < 1024) || BLOCKED_SERVICE_PORTS.has(port)) {
      return { ok: false, reason: `${fieldName} 禁止使用异常或非 HTTP 服务端口 (${port})` };
    }
  }

  const host = normalizeHostname(parsed.hostname);
  const isLoopback = LOOPBACK_HOSTS.has(host);
  const allowPrivate = isPrivateDatasourceAllowed();
  const isPrivate = allowPrivate && (isPrivateIpv4(parseIpv4Octets(host)) || isPrivateIpv6Ula(host));

  if (!isLoopback && !isPrivate) {
    return {
      ok: false,
      reason: allowPrivate
        ? `${fieldName} 仅允许回环地址 (127.0.0.1/localhost/::1) 或 RFC1918/ULA 私网地址`
        : `${fieldName} 默认仅允许回环地址 (127.0.0.1/localhost/::1)，如需私网请显式设置 ALLOW_PRIVATE_DATASOURCE_URLS=1`
    };
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return { ok: true, url: `${parsed.origin}${cleanPath}` };
}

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

function mergeDatasourceConfig(raw) {
  const def = getDefaultConfig();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return def;
  }
  return {
    ...def,
    ...raw,
    preferPythonServices: raw.preferPythonServices !== undefined
      ? Boolean(raw.preferPythonServices)
      : def.preferPythonServices,
    quoteProviderOrder: normalizeProviderOrder(raw.quoteProviderOrder, RECOMMENDED_QUOTE_ORDER),
    klineProviderOrder: normalizeProviderOrder(raw.klineProviderOrder, RECOMMENDED_KLINE_ORDER),
    aktoolsUrl: raw.aktoolsUrl !== undefined ? String(raw.aktoolsUrl ?? '').trim() : def.aktoolsUrl,
    tdxSectorUrl: raw.tdxSectorUrl !== undefined ? String(raw.tdxSectorUrl ?? '').trim() : def.tdxSectorUrl,
    tushareToken: raw.tushareToken !== undefined ? String(raw.tushareToken ?? '').trim() : def.tushareToken
  };
}

function getDatasourceConfigIssues(cfg) {
  const target = cfg && typeof cfg === 'object' ? cfg : readDatasourceConfig();
  const issues = [];
  for (const field of ['aktoolsUrl', 'tdxSectorUrl']) {
    const check = validateServiceUrl(target[field], field);
    if (!check.ok) {
      issues.push({ field, reason: check.reason });
    }
  }
  return issues;
}

function readDatasourceConfig() {
  const configFile = getConfigFile();
  const res = readJsonSafe(configFile, {
    validate: isPlainObject,
    label: '数据源配置'
  });
  if (res.status === 'missing') {
    const def = getDefaultConfig();
    atomicWriteJson(configFile, def, { backup: false });
    return def;
  }
  if (!res.ok) {
    throw createCorruptDataError('数据源配置文件', res, {
      code: 'DATA_FILE_CORRUPT',
      filePath: configFile
    });
  }
  return mergeDatasourceConfig(res.data);
}

function writeDatasourceConfig(patch) {
  const configFile = getConfigFile();
  const current = readDatasourceConfig();
  let nextAktoolsUrl = current.aktoolsUrl;
  let nextTdxSectorUrl = current.tdxSectorUrl;

  if (patch.aktoolsUrl !== undefined) {
    const check = validateServiceUrl(patch.aktoolsUrl, 'aktoolsUrl');
    if (!check.ok) throw new Error(check.reason);
    nextAktoolsUrl = check.url;
  }
  if (patch.tdxSectorUrl !== undefined) {
    const check = validateServiceUrl(patch.tdxSectorUrl, 'tdxSectorUrl');
    if (!check.ok) throw new Error(check.reason);
    nextTdxSectorUrl = check.url;
  }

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
    aktoolsUrl: nextAktoolsUrl,
    tdxSectorUrl: nextTdxSectorUrl,
    tushareToken: patch.tushareToken !== undefined
      ? String(patch.tushareToken).trim()
      : current.tushareToken
  };
  atomicWriteJson(configFile, next, {
    backup: true,
    maxBackups: DEFAULT_BACKUP_KEEP
  });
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

async function pingHttp(url, timeoutMs = 5000, headers = {}, options = {}) {
  if (!url) return { ok: false, reason: '未配置' };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const started = Date.now();
  const sourceName = options.sourceName || '';
  try {
    const fetchOpts = { signal: ctrl.signal, headers };
    if (options.redirect) fetchOpts.redirect = options.redirect;
    const res = await fetch(url, fetchOpts);
    const latencyMs = Date.now() - started;
    if (res.ok) {
      if (sourceName) recordSourceSuccess(sourceName, { latencyMs });
      return { ok: true, status: res.status, latencyMs };
    }
    if (sourceName) {
      recordSourceFailure(sourceName, createHttpError(sourceName, res.status), {
        latencyMs,
        httpStatus: res.status
      });
    }
    return { ok: false, status: res.status, latencyMs, reason: `HTTP ${res.status}` };
  } catch (err) {
    const latencyMs = Date.now() - started;
    if (sourceName) recordSourceFailure(sourceName, err, { latencyMs });
    return {
      ok: false,
      latencyMs,
      reason: (err?.name === 'AbortError' || err?.name === 'TimeoutError') ? '超时' : (err?.message || '连接失败')
    };
  } finally {
    clearTimeout(timer);
  }
}

async function pingValidatedService(rawUrl, fieldName, suffix, timeoutMs = 5000, headers = {}, sourceName = '') {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) return { ok: false, reason: '未配置' };
  const check = validateServiceUrl(trimmed, fieldName);
  if (!check.ok) {
    if (sourceName) {
      const blockedErr = new Error(check.reason);
      blockedErr.blocked = true;
      recordSourceFailure(sourceName, blockedErr, { latencyMs: 0 });
    }
    return { ok: false, blocked: true, reason: check.reason };
  }
  return pingHttp(`${check.url}${suffix}`, timeoutMs, headers, { redirect: 'error', sourceName });
}

async function checkDatasourceHealth() {
  const cfg = readDatasourceConfig();
  const [tencent, sina, eastmoney, tdx, aktools] = await Promise.all([
    pingHttp('https://qt.gtimg.cn/q=sh000001', 5000, { 'User-Agent': 'Mozilla/5.0', Referer: 'https://gu.qq.com/' }, { sourceName: 'tencent' }),
    pingHttp('https://hq.sinajs.cn/list=sh000001', 5000, { 'User-Agent': 'Mozilla/5.0', Referer: 'https://finance.sina.com.cn/' }, { sourceName: 'sina' }),
    pingHttp('https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&secids=1.000001&fields=f2', 5000, { 'User-Agent': 'Mozilla/5.0', Referer: 'https://quote.eastmoney.com/' }, { sourceName: 'eastmoney' }),
    pingValidatedService(cfg.tdxSectorUrl, 'tdxSectorUrl', '/api/sector_data', 5000, getTdxAuthHeaders(), 'tdx'),
    pingValidatedService(cfg.aktoolsUrl, 'aktoolsUrl', '/version', 5000, {}, 'aktools')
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
  mergeDatasourceConfig,
  normalizeProviderOrder,
  getDatasourceConfigIssues,
  sanitizeConfigForClient,
  validateServiceUrl,
  getTdxAuthHeaders,
  checkDatasourceHealth,
  fetchJsonWithTimeout,
  queryTushare
};
