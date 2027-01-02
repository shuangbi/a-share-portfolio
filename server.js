const {
  ensureProxySupport,
  getLastProxyStatus,
  getProxyEnvSummary,
  getSourceLabel,
  getSourceEntry,
  recordSourceSuccess,
  recordSourceFailure,
  isSourceCoolingDown,
  getCooldownRemainingMs,
  getSourceDiagnostics,
  summarizeSourceErrors,
  createHttpError
} = require('./datasourceDiagnostics');
if (ensureProxySupport().reexec) return;

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const {
  BUILTIN_STOCKS,
  STOCK_MAP,
  normalizeSymbol,
  getBoardInfo
} = require('./aShareCatalog');
const { analyzeShortTermSignals } = require('./signalEngine');
const {
  readScreeners,
  writeScreeners,
  readLastScreenerResult,
  writeLastScreenerResult,
  sanitizeScreener,
  runScreener
} = require('./screenerEngine');
const {
  recordScreenerRunEvents,
  querySignalEvents,
  getDailySignalEventSummary
} = require('./signalEventLog');
const { buildFactorAttribution } = require('./factorAttribution');
const { backtestScreener } = require('./backtestEngine');
const {
  readDigestConfig,
  writeDigestConfig,
  generateDailyDigest,
  listDigestReports,
  readDigestReport,
  startDigestScheduler
} = require('./digestEngine');
const {
  writeMacroConfig,
  addMacroAsset,
  removeMacroAsset,
  toggleMacroAssetPin,
  readMacroIncidents,
  clearMacroIncidents,
  pollMacroQuotes,
  getMacroState,
  buildLinkageBrief,
  startMacroScheduler
} = require('./macroMonitor');
const {
  queryMacroDailyHistory,
  startMacroDailyHistoryScheduler
} = require('./macroDailyHistory');
const {
  queryMacroCorrelation
} = require('./correlationMatrix');
const { buildLeadLagExposure } = require('./leadLagExposure');
const { getEtfIndexVolumeMonitor, getFuturesIntraday } = require('./etfMonitor');
const { getMarketSession } = require('./tradingCalendar');
const { getAihotState, pollAihotHotspots, startAihotScheduler } = require('./aihotMonitor');
const {
  readPortfolio,
  writePortfolio,
  resetPortfolio,
  resetPortfolioWithBackup,
  listPortfolios,
  createPortfolio,
  renamePortfolio,
  activatePortfolio,
  deletePortfolio
} = require('./portfolioStore');
const {
  DataSafetyError,
  resolveDataDir,
  atomicWriteJson
} = require('./dataSafety');
const {
  readDatasourceConfig,
  writeDatasourceConfig,
  sanitizeConfigForClient,
  getDatasourceConfigIssues,
  checkDatasourceHealth,
  fetchJsonWithTimeout
} = require('./dataSourceBridge');
const {
  loadShenwanSectors,
  resolveStockSector,
  fetchSectorHeatmap,
  fetchSectorIntraday,
  fetchSectorStocks,
  fetchMarketBreadthSnapshot
} = require('./sectorEngine');
const {
  analyzePortfolioRisk,
  loadNavSeriesFromDigestReports
} = require('./portfolioRiskEngine');

const PY_LETTERS = 'abcdefghjklmnopqrstwxyz'.split('');
const PY_BOUNDS = '啊芭擦搭蛾发噶哈击喀垃妈拿哦啪期然撒塌挖昔压匝'.split('');
function toPinyinInitials(str) {
  let out = '';
  for (const ch of String(str || '')) {
    if (/[a-zA-Z0-9]/.test(ch)) { out += ch.toLowerCase(); continue; }
    if (!/[\u4e00-\u9fa5]/.test(ch)) continue;
    let idx = -1;
    for (let i = PY_BOUNDS.length - 1; i >= 0; i--) {
      if (ch.localeCompare(PY_BOUNDS[i], 'zh-CN') >= 0) { idx = i; break; }
    }
    if (idx >= 0) out += PY_LETTERS[idx];
  }
  return out;
}
const { fetchLimitUpLadder } = require('./limitUpEngine');
const { buildRegimeThermometer } = require('./regimeEngine');
const { buildIntradayMicro } = require('./intradayMicroEngine');
const {
  createMatrixCache,
  buildMultiTimeframeMatrix
} = require('./multiTimeframeEngine');
const multiTimeframeCache = createMatrixCache({ ttlMs: 120000, maxEntries: 50 });
const {
  readStrategyConfig,
  writeStrategyConfig,
  resetStrategyConfig,
  resetStrategyConfigWithBackup,
  evaluateIntradayStrategies
} = require('./strategyEngine');
const {
  drawT0Session,
  listCachedT0Sessions,
  getT0HistorySummary,
  saveT0Record,
  deleteT0Record,
  clearT0Records
} = require('./t0Engine');

const HOST = (process.env.HOST || '127.0.0.1').trim() || '127.0.0.1';
const PORT = Number(process.env.PORT) || 3456;
const API_AUTH_TOKEN = String(process.env.API_AUTH_TOKEN || '').trim();
const PUBLIC_DIR = path.join(__dirname, 'public');

function formatBeijingTimestamp(date, includeSeconds = false) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    ...(includeSeconds ? { second: '2-digit' } : {}),
    hour12: false
  }).formatToParts(date);
  const map = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  const hour = map.hour === '24' ? '00' : (map.hour || '00');
  const base = `${map.year}-${map.month}-${map.day} ${hour}:${map.minute}`;
  return includeSeconds ? `${base}:${map.second || '00'}` : base;
}

function readPackageVersion(baseDir = __dirname) {
  try {
    const pkgRaw = fs.readFileSync(path.join(baseDir, 'package.json'), 'utf8');
    const pkg = JSON.parse(pkgRaw);
    const ver = typeof pkg?.version === 'string' ? pkg.version.trim() : '';
    return ver || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function isValidCommitHash(val) {
  return typeof val === 'string' && /^[0-9a-f]{7,40}$/i.test(val);
}

function readGitRefFromDir(dir, ref) {
  try {
    const normalizedRef = ref.replace(/\\/g, '/');
    if (!normalizedRef || normalizedRef.startsWith('/') || normalizedRef.split('/').includes('..')) {
      return null;
    }
    const refPath = path.join(dir, normalizedRef);
    if (fs.existsSync(refPath) && fs.statSync(refPath).isFile()) {
      const hash = fs.readFileSync(refPath, 'utf8').trim();
      if (isValidCommitHash(hash)) return hash.toLowerCase();
    }
  } catch {
    // ignore missing or unreadable ref
  }
  return null;
}

function readGitPackedRef(dir, ref) {
  try {
    const packedPath = path.join(dir, 'packed-refs');
    if (!fs.existsSync(packedPath) || !fs.statSync(packedPath).isFile()) return null;
    const content = fs.readFileSync(packedPath, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith('^')) continue;
      const parts = line.split(/\s+/);
      if (parts.length >= 2 && parts[1] === ref && isValidCommitHash(parts[0])) {
        return parts[0].toLowerCase();
      }
    }
  } catch {
    // ignore missing or unreadable packed-refs
  }
  return null;
}

function resolveGitCommitShort(baseDir = __dirname) {
  try {
    const dotGitPath = path.join(baseDir, '.git');
    if (!fs.existsSync(dotGitPath)) return null;
    const stat = fs.statSync(dotGitPath);
    let gitDir = null;
    if (stat.isDirectory()) {
      gitDir = dotGitPath;
    } else if (stat.isFile()) {
      const content = fs.readFileSync(dotGitPath, 'utf8');
      const m = content.match(/^gitdir:\s*(.+)$/m);
      if (!m) return null;
      gitDir = path.resolve(baseDir, m[1].trim());
    }
    if (!gitDir || !fs.existsSync(gitDir)) return null;

    let commonDir = gitDir;
    try {
      const commonDirFile = path.join(gitDir, 'commondir');
      if (fs.existsSync(commonDirFile) && fs.statSync(commonDirFile).isFile()) {
        const rel = fs.readFileSync(commonDirFile, 'utf8').trim();
        if (rel) {
          const resolvedCommon = path.resolve(gitDir, rel);
          if (fs.existsSync(resolvedCommon)) commonDir = resolvedCommon;
        }
      }
    } catch {
      commonDir = gitDir;
    }

    const headPath = path.join(gitDir, 'HEAD');
    if (!fs.existsSync(headPath)) return null;
    const head = fs.readFileSync(headPath, 'utf8').trim();
    if (!head) return null;

    if (isValidCommitHash(head)) {
      return head.toLowerCase().slice(0, 7);
    }

    const refMatch = head.match(/^ref:\s*(.+)$/);
    if (!refMatch) return null;
    const ref = refMatch[1].trim();

    const fullHash =
      readGitRefFromDir(gitDir, ref) ||
      (commonDir !== gitDir ? readGitRefFromDir(commonDir, ref) : null) ||
      readGitPackedRef(gitDir, ref) ||
      (commonDir !== gitDir ? readGitPackedRef(commonDir, ref) : null);

    return fullHash ? fullHash.slice(0, 7) : null;
  } catch {
    return null;
  }
}

function buildVersionInfo(baseDir = __dirname, now = new Date()) {
  const version = readPackageVersion(baseDir);
  const commit = resolveGitCommitShort(baseDir);
  const startedAt = now.toISOString();
  let startedDisplay = startedAt.slice(0, 16).replace('T', ' ');
  try {
    startedDisplay = formatBeijingTimestamp(now, false);
  } catch {
    // fallback to UTC slice above
  }
  const label = commit || `v${version}`;
  return Object.freeze({
    build: `${label} · ${startedDisplay}`,
    commit: commit || null,
    version,
    startedAt,
    node: process.version
  });
}

const BUILD_INFO = buildVersionInfo();

const WRITE_METHODS = new Set(['POST', 'PUT', 'DELETE', 'PATCH']);

function normalizeHostToken(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return s.startsWith('[') && s.endsWith(']') ? s.slice(1, -1) : s;
}

function isValidLoopbackIpv4(ip) {
  const m = String(ip || '').match(/^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  return Number(m[1]) <= 255 && Number(m[2]) <= 255 && Number(m[3]) <= 255;
}

function isLoopbackHostname(hostname) {
  const h = normalizeHostToken(hostname);
  return h === 'localhost' || h === '::1' || isValidLoopbackIpv4(h);
}

function isLoopbackAddress(remoteAddress) {
  const addr = String(remoteAddress || '').trim().toLowerCase();
  if (!addr) return false;
  if (addr === '::1' || isValidLoopbackIpv4(addr)) return true;
  if (addr.startsWith('::ffff:')) {
    return isValidLoopbackIpv4(addr.slice(7));
  }
  return false;
}

function parseHeaderHostname(rawHostHeader) {
  const raw = String(rawHostHeader || '').trim();
  if (!raw) return '';
  try {
    return normalizeHostToken(new URL(`http://${raw}`).hostname);
  } catch {
    return '';
  }
}

function isCrossSiteLoopbackRequest(req) {
  const fetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
  if (fetchSite === 'cross-site') return true;

  const hostHeader = req.headers['host'];
  if (hostHeader) {
    const hostName = parseHeaderHostname(hostHeader);
    if (!hostName || !isLoopbackHostname(hostName)) return true;
  }

  const origin = String(req.headers['origin'] || '').trim();
  if (origin) {
    if (origin.toLowerCase() === 'null') return true;
    try {
      const originHost = normalizeHostToken(new URL(origin).hostname);
      if (!isLoopbackHostname(originHost)) return true;
    } catch {
      return true;
    }
  }
  return false;
}

function extractAuthToken(req) {
  const auth = String(req.headers['authorization'] || '').trim();
  const bearerMatch = auth.match(/^Bearer\s+(.+)$/i);
  if (bearerMatch) return bearerMatch[1].trim();
  const xApiToken = req.headers['x-api-token'];
  if (typeof xApiToken === 'string' && xApiToken.trim()) return xApiToken.trim();
  const xAuthToken = req.headers['x-auth-token'];
  if (typeof xAuthToken === 'string' && xAuthToken.trim()) return xAuthToken.trim();
  return '';
}

function tokensEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function enforceApiAuth(req, res) {
  const isWrite = WRITE_METHODS.has(req.method);
  const remoteIsLoopback = isLoopbackAddress(req.socket?.remoteAddress);
  const providedToken = extractAuthToken(req);
  const hasValidToken = Boolean(API_AUTH_TOKEN) && tokensEqual(providedToken, API_AUTH_TOKEN);

  if (API_AUTH_TOKEN) {
    if (isWrite || !remoteIsLoopback) {
      if (!hasValidToken) {
        sendJson(
          res,
          401,
          { error: 'Unauthorized: valid API_AUTH_TOKEN required' },
          { 'WWW-Authenticate': 'Bearer' }
        );
        return false;
      }
      return true;
    }
  } else if (!remoteIsLoopback) {
    sendJson(res, 403, { error: 'Forbidden: API_AUTH_TOKEN must be configured for non-loopback access' });
    return false;
  }

  if (!hasValidToken && isCrossSiteLoopbackRequest(req)) {
    sendJson(res, 403, { error: 'Forbidden: cross-origin loopback request rejected without valid API_AUTH_TOKEN' });
    return false;
  }

  return true;
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

// In-memory simulation state for offline/demo mode or simulated tick testing
const simState = new Map();
const simKlineCache = new Map();
const tickHistory = new Map();
const limitSealTracker = new Map(); // sym -> { date, firstSealTime, openBoardCount, wasSealed, sealLeakWan }

function recordTickAndGetMicrostructure(quote) {
  const sym = quote.symbol;
  if (!tickHistory.has(sym)) tickHistory.set(sym, []);
  const hist = tickHistory.get(sym);
  const prev = hist[hist.length - 1];
  const dVol = prev ? Math.max(0, (quote.volume || 0) - (prev.volume || 0)) : 0;
  const dir = prev ? (quote.price > prev.price ? 1 : quote.price < prev.price ? -1 : 0) : 0;

  hist.push({
    price: quote.price,
    changePct: Number(quote.changePct) || 0,
    volume: quote.volume || 0,
    dVol,
    dir,
    time: Date.now()
  });
  while (hist.length > 2 && (Date.now() - hist[0].time) > 8 * 60 * 1000) hist.shift();
  if (hist.length > 60) hist.shift();

  let speed5mPct = null;
  if (hist.length >= 2) {
    const curTick = hist[hist.length - 1];
    const target5m = curTick.time - 5 * 60 * 1000;
    let baseTick = hist[0];
    let bestDiff = Math.abs(baseTick.time - target5m);
    for (let i = 0; i < hist.length - 1; i++) {
      const d = Math.abs(hist[i].time - target5m);
      if (d < bestDiff) {
        bestDiff = d;
        baseTick = hist[i];
      }
    }
    if ((curTick.time - baseTick.time) >= 5000) {
      speed5mPct = Number((curTick.changePct - baseTick.changePct).toFixed(2));
    }
  }

  const hasVolAmt = Number.isFinite(Number(quote.volume)) && Number(quote.volume) > 0
    && Number.isFinite(Number(quote.amount)) && Number(quote.amount) > 0;
  const vwap = hasVolAmt
    ? Number((Number(quote.amount) / (Number(quote.volume) * 100)).toFixed(2))
    : null;
  const hasPrice = Number.isFinite(Number(quote.price)) && Number(quote.price) > 0;
  const vwapDevPct = (vwap !== null && vwap > 0 && hasPrice)
    ? Number((((Number(quote.price) - vwap) / vwap) * 100).toFixed(2))
    : null;

  let upVol = 0;
  let downVol = 0;
  for (const t of hist) {
    if (t.dir > 0) upVol += Math.max(1, t.dVol);
    else if (t.dir < 0) downVol += Math.max(1, t.dVol);
  }
  const tickFlowRatio = (upVol + downVol) > 0 ? Number((upVol / (upVol + downVol)).toFixed(2)) : null;

  const bid1Vol = quote.bid1Vol || 0;
  const ask1Vol = quote.ask1Vol || 0;
  const ratio1 = ask1Vol > 0 ? bid1Vol / ask1Vol : 1;
  const l1Sym = bid1Vol > 0 && ask1Vol > 0 && ratio1 >= 0.85 && ratio1 <= 1.15;

  const bid3Sum = quote.bid3Sum ?? bid1Vol;
  const ask3Sum = quote.ask3Sum ?? ask1Vol;
  const ratio3 = ask3Sum > 0 ? bid3Sum / ask3Sum : 1;
  const multiLevelSym = (quote.top3SymCount ?? (l1Sym ? 1 : 0)) >= 2 || (bid3Sum > 0 && ask3Sum > 0 && ratio3 >= 0.85 && ratio3 <= 1.15);
  const bid1Price = quote.bid1Price || 0;
  const ask1Price = quote.ask1Price || 0;
  const narrowSpread = bid1Price > 0 && ask1Price > 0 && quote.price > 0
    ? ((ask1Price - bid1Price) / quote.price) <= 0.005
    : true;
  const symNow = l1Sym && multiLevelSym && narrowSpread;

  const limitPct = quote.limitPct || getBoardInfo(sym).limitPct || 10;
  const isAtLimitUp = Number(quote.changePct) >= (limitPct - 0.5);
  const isSealedBid = isAtLimitUp && bid1Vol > 0 && ask1Vol === 0 && bid1Price > 0;
  const sealAmountWan = isSealedBid ? Math.round((bid1Price * bid1Vol * 100) / 1e4) : 0;
  const sealRatioToTurnover = (isSealedBid && quote.amount > 0)
    ? Number(((sealAmountWan * 1e4) / quote.amount).toFixed(2))
    : null;
  const circCapYi = Number(quote.circCapYi) || 0;
  const sealCapRatioPct = (isSealedBid && circCapYi > 0)
    ? Number(((sealAmountWan / (circCapYi * 1e4)) * 100).toFixed(2))
    : null;

  const todayDate = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
  let sealState = limitSealTracker.get(sym);
  if (!sealState || sealState.date !== todayDate) {
    sealState = { date: todayDate, firstSealTime: null, openBoardCount: 0, wasSealed: false, sealLeakWan: 0 };
    limitSealTracker.set(sym, sealState);
  }
  const hhmmss = String(quote.time || '');
  const isTradingTime = !hhmmss || (hhmmss >= '09:30:00' && hhmmss < '15:00:00');
  if (isSealedBid) {
    if (!sealState.firstSealTime) sealState.firstSealTime = quote.time || null;
    if (sealState.wasSealed && dVol > 0) {
      sealState.sealLeakWan = Number((sealState.sealLeakWan + (dVol * bid1Price * 100) / 1e4).toFixed(0));
    }
    sealState.wasSealed = true;
  } else {
    if (sealState.wasSealed && isTradingTime && ask1Vol > 0) {
      sealState.openBoardCount += 1;
      sealState.sealLeakWan = 0;
    }
    sealState.wasSealed = false;
  }

  const prevSealed = isAtLimitUp && prev && (prev.bid1Vol || 0) >= 3000 && (prev.ask1Vol || 0) === 0;
  const sealWithdrawing = Boolean(prevSealed && (ask1Vol > 0 || bid1Vol < prev.bid1Vol * 0.5));

  hist[hist.length - 1].symNow = symNow;
  hist[hist.length - 1].bid1Vol = bid1Vol;
  hist[hist.length - 1].ask1Vol = ask1Vol;
  const recentWindow = hist.slice(-4);
  const symTickCount = recentWindow.filter(t => t.symNow).length;
  const marketMakerSymmetric = recentWindow.length >= 3 && symTickCount >= 3;

  return {
    vwap,
    vwapDevPct,
    tickFlowRatio,
    speed5mPct,
    bid1Vol,
    ask1Vol,
    sealAmountWan,
    sealRatioToTurnover,
    sealCapRatioPct,
    openBoardCount: sealState.openBoardCount,
    firstSealTime: sealState.firstSealTime,
    sealLeakWan: sealState.sealLeakWan,
    sealWithdrawing,
    orderImbalance: (quote.orderImbalance !== null && quote.orderImbalance !== undefined && quote.orderImbalance !== '' && Number.isFinite(Number(quote.orderImbalance)))
      ? Number(quote.orderImbalance)
      : null,
    marketMakerSymmetric
  };
}

function initSimQuote(symbol) {
  if (simState.has(symbol)) return simState.get(symbol);
  const meta = STOCK_MAP.get(symbol);
  const boardInfo = getBoardInfo(symbol);
  const base = meta ? meta.basePrice : 25.00;
  const prevClose = Number(base.toFixed(2));
  const open = Number((prevClose * (1 + (Math.random() - 0.48) * 0.015)).toFixed(2));
  const price = Number((open * (1 + (Math.random() - 0.45) * 0.02)).toFixed(2));
  const state = {
    symbol,
    code: symbol.slice(2),
    name: meta ? meta.name : `股票 ${symbol.slice(2)}`,
    board: boardInfo.board,
    limitPct: boardInfo.limitPct,
    isIndex: boardInfo.isIndex,
    prevClose,
    open,
    price,
    high: Math.max(open, price, prevClose),
    low: Math.min(open, price, prevClose),
    volume: Math.floor(120000 + Math.random() * 850000),
    amount: 0
  };
  state.amount = Math.round(state.volume * state.price * 100);
  simState.set(symbol, state);
  return state;
}

function stepSimQuote(symbol) {
  const s = initSimQuote(symbol);
  const volatility = s.isIndex ? 0.0025 : 0.0075;
  const deltaPct = (Math.random() - 0.495) * volatility;
  let nextPrice = s.price * (1 + deltaPct);

  if (s.limitPct > 0) {
    const maxP = Number((s.prevClose * (1 + s.limitPct / 100)).toFixed(2));
    const minP = Number((s.prevClose * (1 - s.limitPct / 100)).toFixed(2));
    nextPrice = Math.min(maxP, Math.max(minP, nextPrice));
  }

  s.price = Number(nextPrice.toFixed(2));
  s.high = Number(Math.max(s.high, s.price).toFixed(2));
  s.low = Number(Math.min(s.low, s.price).toFixed(2));
  const volStep = Math.floor(Math.random() * 5500);
  s.volume += volStep;
  s.amount += Math.round(volStep * s.price * 100);

  // Update latest sim bar if cached
  for (const [key, bars] of simKlineCache.entries()) {
    if (key.startsWith(`${symbol}:`) && bars.length > 0) {
      const last = bars[bars.length - 1];
      last.close = s.price;
      last.high = Math.max(last.high, s.price);
      last.low = Math.min(last.low, s.price);
      last.volume += volStep;
    }
  }

  const change = Number((s.price - s.prevClose).toFixed(2));
  const changePct = s.prevClose > 0 ? Number(((change / s.prevClose) * 100).toFixed(2)) : 0;

  return {
    ...s,
    change,
    changePct,
    time: new Date().toLocaleTimeString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' }),
    source: 'sim'
  };
}

function toEastmoneySecid(symbol) {
  // 1 = SH, 0 = SZ/BJ
  const market = symbol.startsWith('sh') ? '1' : '0';
  return `${market}.${symbol.slice(2)}`;
}

/**
 * Provider 1: Eastmoney ulist batch quotes (JSON, UTF-8, very fast).
 */
async function fetchFromEastmoney(symbols) {
  const secids = symbols.map(toEastmoneySecid).join(',');
  const url = `https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&secids=${encodeURIComponent(secids)}&fields=f2,f3,f4,f5,f6,f12,f13,f14,f15,f16,f17,f18`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://quote.eastmoney.com/' }
    });
    if (!res.ok) throw createHttpError('Eastmoney', res.status);
    const json = await res.json();
    const diff = json?.data?.diff || [];
    const results = new Map();
    const nowStr = new Date().toLocaleTimeString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' });

    for (const item of diff) {
      const code = String(item.f12 || '');
      const prefix = item.f13 === 1 ? 'sh' : (code.startsWith('8') || code.startsWith('4') || code.startsWith('92')) ? 'bj' : 'sz';
      const symbol = `${prefix}${code}`;
      const price = Number(item.f2);
      const prevClose = Number(item.f18);
      if (!price || Number.isNaN(price)) continue;

      const boardInfo = getBoardInfo(symbol);
      const quote = {
        symbol,
        code,
        name: item.f14 || symbol,
        board: boardInfo.board,
        limitPct: boardInfo.limitPct,
        isIndex: boardInfo.isIndex,
        price: Number(price.toFixed(2)),
        prevClose: Number((prevClose || price).toFixed(2)),
        open: Number((Number(item.f17) || price).toFixed(2)),
        high: Number((Number(item.f15) || price).toFixed(2)),
        low: Number((Number(item.f16) || price).toFixed(2)),
        change: Number((Number(item.f4) || (price - prevClose)).toFixed(2)),
        changePct: Number((Number(item.f3) || 0).toFixed(2)),
        volume: Number(item.f5) || 0,
        amount: Number(item.f6) || 0,
        time: nowStr,
        source: 'eastmoney'
      };
      simState.set(symbol, { ...quote });
      results.set(symbol, quote);
    }
    if (results.size === 0) throw new Error('Empty Eastmoney response');
    return results;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Provider 2: Tencent Finance (qt.gtimg.cn) with GBK decoding.
 */
async function fetchFromTencent(symbols) {
  const url = `https://qt.gtimg.cn/q=${symbols.join(',')}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://gu.qq.com/' }
    });
    if (!res.ok) throw createHttpError('Tencent', res.status);
    const buffer = await res.arrayBuffer();
    const text = new TextDecoder('gbk').decode(buffer);
    const results = new Map();

    const lines = text.split(';').map(l => l.trim()).filter(Boolean);
    for (const line of lines) {
      const match = line.match(/^v_([a-z]{2}\d{6})="(.*)"$/);
      if (!match) continue;
      const symbol = match[1];
      const fields = match[2].split('~');
      if (fields.length < 35) continue;

      const price = parseFloat(fields[3]) || 0;
      const prevClose = parseFloat(fields[4]) || 0;
      if (!price) continue;

      const boardInfo = getBoardInfo(symbol);
      const timeRaw = fields[30] || '';
      const time = timeRaw.length >= 14
        ? `${timeRaw.slice(8, 10)}:${timeRaw.slice(10, 12)}:${timeRaw.slice(12, 14)}`
        : new Date().toLocaleTimeString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' });

      const quote = {
        symbol,
        code: fields[2] || symbol.slice(2),
        name: fields[1] || symbol,
        board: boardInfo.board,
        limitPct: boardInfo.limitPct,
        isIndex: boardInfo.isIndex,
        price: Number(price.toFixed(2)),
        prevClose: Number(prevClose.toFixed(2)),
        open: Number((parseFloat(fields[5]) || prevClose).toFixed(2)),
        high: Number((parseFloat(fields[33]) || price).toFixed(2)),
        low: Number((parseFloat(fields[34]) || price).toFixed(2)),
        change: Number((parseFloat(fields[31]) || (price - prevClose)).toFixed(2)),
        changePct: Number((parseFloat(fields[32]) || 0).toFixed(2)),
        volume: parseFloat(fields[6]) || 0,
        turnoverRate: parseFloat(fields[38]) || 0,
        circCapYi: parseFloat(fields[44]) || 0,
        amount: (parseFloat(fields[37]) || 0) * 10000,
        bid1Price: parseFloat(fields[9]) || 0,
        ask1Price: parseFloat(fields[19]) || 0,
        bid1Vol: parseFloat(fields[10]) || 0,
        ask1Vol: parseFloat(fields[20]) || 0,
        bid3Sum: [10, 12, 14].reduce((s, idx) => s + (parseFloat(fields[idx]) || 0), 0),
        ask3Sum: [20, 22, 24].reduce((s, idx) => s + (parseFloat(fields[idx]) || 0), 0),
        top3SymCount: [
          [10, 20],
          [12, 22],
          [14, 24]
        ].reduce((cnt, [bi, ai]) => {
          const bv = parseFloat(fields[bi]) || 0;
          const av = parseFloat(fields[ai]) || 0;
          const r = av > 0 ? bv / av : 0;
          return cnt + (bv > 0 && av > 0 && r >= 0.85 && r <= 1.15 ? 1 : 0);
        }, 0),
        orderImbalance: (() => {
          const b = [10, 12, 14, 16, 18].reduce((s, idx) => s + (parseFloat(fields[idx]) || 0), 0);
          const a = [20, 22, 24, 26, 28].reduce((s, idx) => s + (parseFloat(fields[idx]) || 0), 0);
          return (b + a) > 0 ? Number(((b - a) / (b + a)).toFixed(2)) : 0;
        })(),
        time,
        source: 'tencent'
      };
      simState.set(symbol, { ...quote });
      results.set(symbol, quote);
    }
    if (results.size === 0) throw new Error('Empty Tencent response');
    return results;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Provider 3: Sina Finance (hq.sinajs.cn).
 */
async function fetchFromSina(symbols) {
  const url = `https://hq.sinajs.cn/list=${symbols.join(',')}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://finance.sina.com.cn/' }
    });
    if (!res.ok) throw createHttpError('Sina', res.status);
    const buffer = await res.arrayBuffer();
    const text = new TextDecoder('gbk').decode(buffer);
    const results = new Map();

    for (const line of text.split('\n')) {
      const m = line.match(/hq_str_([a-z]{2}\d{6})="([^"]+)"/);
      if (!m) continue;
      const symbol = m[1];
      const f = m[2].split(',');
      if (f.length < 32) continue;

      const open = parseFloat(f[1]) || 0;
      const prevClose = parseFloat(f[2]) || 0;
      const price = parseFloat(f[3]) || 0;
      if (!price) continue;

      const boardInfo = getBoardInfo(symbol);
      const change = Number((price - prevClose).toFixed(2));
      const changePct = prevClose > 0 ? Number(((change / prevClose) * 100).toFixed(2)) : 0;
      const quote = {
        symbol,
        code: symbol.slice(2),
        name: f[0] || symbol,
        board: boardInfo.board,
        limitPct: boardInfo.limitPct,
        isIndex: boardInfo.isIndex,
        price: Number(price.toFixed(2)),
        prevClose: Number(prevClose.toFixed(2)),
        open: Number(open.toFixed(2)),
        high: Number((parseFloat(f[4]) || price).toFixed(2)),
        low: Number((parseFloat(f[5]) || price).toFixed(2)),
        change,
        changePct,
        volume: Math.round((parseFloat(f[8]) || 0) / 100),
        amount: parseFloat(f[9]) || 0,
        time: f[31] || new Date().toLocaleTimeString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' }),
        source: 'sina'
      };
      simState.set(symbol, { ...quote });
      results.set(symbol, quote);
    }
    if (results.size === 0) throw new Error('Empty Sina response');
    return results;
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchLiveQuotesMultiSource(symbols) {
  if (!symbols.length) {
    return { map: new Map(), source: 'empty', sourceErrors: [], sourceErrorSummary: '' };
  }
  const providerFns = {
    tencent: fetchFromTencent,
    sina: fetchFromSina,
    eastmoney: fetchFromEastmoney
  };
  const order = readDatasourceConfig().quoteProviderOrder || ['tencent', 'sina', 'eastmoney'];
  const sourceErrors = [];
  for (const name of order) {
    const fn = providerFns[name];
    if (!fn) continue;
    const now = Date.now();
    if (isSourceCoolingDown(name, now)) {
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
      continue;
    }
    const started = Date.now();
    try {
      const map = await fn(symbols);
      if (map.size > 0) {
        recordSourceSuccess(name, { latencyMs: Date.now() - started });
        return { map, source: name, sourceErrors, sourceErrorSummary: '' };
      }
      const emptyErr = new Error(`${getSourceLabel(name)}空响应`);
      emptyErr.kind = 'empty';
      throw emptyErr;
    } catch (err) {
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
    }
  }
  return {
    map: new Map(),
    source: 'sim',
    sourceErrors,
    sourceErrorSummary: summarizeSourceErrors(order)
  };
}

/**
 * Fetch real OHLCV K-line bars with multi-source failover (Eastmoney -> Tencent -> Sina),
 * or generate deterministic simulated bars when offline.
 * period: '5' (5m), '15' (15m), '60' (60m), '101' (daily)
 */
async function fetchKlineFromEastmoney(symbol, period, count) {
  const secid = toEastmoneySecid(symbol);
  const url = `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${secid}&ut=fa5fd1943c7b386f172d6893dbfba10b&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57&klt=${period}&fqt=1&end=20500101&lmt=${count}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4500);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://quote.eastmoney.com/' }
    });
    if (!res.ok) throw new Error(`Eastmoney Kline HTTP ${res.status}`);
    const json = await res.json();
    const klines = json?.data?.klines || [];
    if (klines.length < 10) throw new Error('Insufficient Eastmoney klines');
    return klines.map(line => {
      const [time, open, close, high, low, volume] = line.split(',');
      return {
        time,
        open: parseFloat(open),
        close: parseFloat(close),
        high: parseFloat(high),
        low: parseFloat(low),
        volume: parseFloat(volume) || 0
      };
    });
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchKlineFromTencent(symbol, period, count) {
  const isDaily = period === '101';
  const url = isDaily
    ? `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${symbol},day,,,${count},qfq`
    : `https://ifzq.gtimg.cn/appstock/app/kline/mkline?param=${symbol},m${period},,${count}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4500);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://gu.qq.com/' }
    });
    if (!res.ok) throw new Error(`Tencent Kline HTTP ${res.status}`);
    const json = await res.json();
    const node = json?.data?.[symbol];
    const rows = isDaily ? (node?.qfqday || node?.day || []) : (node?.[`m${period}`] || []);
    if (!Array.isArray(rows) || rows.length < 10) throw new Error('Insufficient Tencent klines');
    return rows.map(r => ({
      time: String(r[0]),
      open: parseFloat(r[1]),
      close: parseFloat(r[2]),
      high: parseFloat(r[3]),
      low: parseFloat(r[4]),
      volume: parseFloat(r[5]) || 0
    }));
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchKlineFromSina(symbol, period, count) {
  const scale = period === '101' ? '240' : period;
  const url = `https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData?symbol=${symbol}&scale=${scale}&ma=no&datalen=${count}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4500);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://finance.sina.com.cn/' }
    });
    if (!res.ok) throw new Error(`Sina Kline HTTP ${res.status}`);
    const rows = await res.json();
    if (!Array.isArray(rows) || rows.length < 10) throw new Error('Insufficient Sina klines');
    return rows.map(r => ({
      time: String(r.day),
      open: parseFloat(r.open),
      close: parseFloat(r.close),
      high: parseFloat(r.high),
      low: parseFloat(r.low),
      volume: parseFloat(r.volume) || 0
    }));
  } finally {
    clearTimeout(timeout);
  }
}

function parseBarDateSession(timeStr) {
  const s = String(timeStr || '').trim();
  let m = s.match(/^(\d{4})[-/](\d{2})[-/](\d{2})[ T](\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}-${Number(m[4]) < 12 ? 'AM' : 'PM'}`;
  m = s.match(/^(\d{4})(\d{2})(\d{2})(\d{2})\d{2}/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}-${Number(m[4]) < 12 ? 'AM' : 'PM'}`;
  return null;
}

function aggregate60mTo120m(bars60, count = 60) {
  if (!Array.isArray(bars60) || bars60.length === 0) return [];
  const hasSessionKey = parseBarDateSession(bars60[0].time) !== null;
  const out = [];

  if (hasSessionKey) {
    let currentKey = null;
    let bucket = null;
    for (const b of bars60) {
      const key = parseBarDateSession(b.time) || String(b.time);
      if (key !== currentKey) {
        if (bucket) out.push(bucket);
        currentKey = key;
        bucket = { ...b };
      } else {
        bucket.high = Math.max(bucket.high, b.high);
        bucket.low = Math.min(bucket.low, b.low);
        bucket.close = b.close;
        bucket.volume = (bucket.volume || 0) + (b.volume || 0);
        bucket.time = b.time;
      }
    }
    if (bucket) out.push(bucket);
  } else {
    for (let i = 0; i < bars60.length; i += 2) {
      const a = bars60[i];
      const b = bars60[i + 1];
      out.push(b ? {
        time: b.time,
        open: a.open,
        close: b.close,
        high: Math.max(a.high, b.high),
        low: Math.min(a.low, b.low),
        volume: (a.volume || 0) + (b.volume || 0)
      } : { ...a });
    }
  }
  return out.slice(-count);
}

const DEFAULT_KLINE_DIR = path.join(__dirname, 'data', 'klines');
const CORE_INDEX_SET = new Set(['sh000001', 'sz399001', 'sz399006', 'sh000688', 'sh000300', 'sh000016', 'sh000680']);

function getKlineDir() {
  return path.join(resolveDataDir(path.join(__dirname, 'data')), 'klines');
}

function isWatchOrHeldSymbol(symbol) {
  if (!symbol) return false;
  if (CORE_INDEX_SET.has(symbol)) return true;
  try {
    const pf = readPortfolio();
    if ((pf.holdings || []).some(h => h.symbol === symbol)) return true;
    if ((pf.watchlist || []).includes(symbol)) return true;
  } catch {
    // ignore
  }
  return false;
}

function getKlineCachePath(symbol, period) {
  return path.join(getKlineDir(), `${symbol}_${period}.json`);
}

function readCachedKlines(symbol, period) {
  try {
    const p = getKlineCachePath(symbol, period);
    if (!fs.existsSync(p)) return [];
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function mergeAndPersistKlines(symbol, period, freshBars, source) {
  if (!Array.isArray(freshBars) || freshBars.length < 10 || source === 'sim') return freshBars;
  if (!isWatchOrHeldSymbol(symbol)) return freshBars;
  try {
    const klineDir = getKlineDir();
    if (!fs.existsSync(klineDir)) fs.mkdirSync(klineDir, { recursive: true });
    let cached = readCachedKlines(symbol, period);
    const freshMap = new Map(freshBars.map(b => [String(b.time), b]));

    // Check for ex-dividend price jump on earliest overlapping bar and scale older bars if needed
    if (cached.length > 0) {
      for (const oldBar of cached) {
        const matched = freshMap.get(String(oldBar.time));
        if (matched && oldBar.close > 0 && matched.close > 0) {
          const diffRatio = Math.abs(matched.close - oldBar.close) / oldBar.close;
          if (diffRatio > 0.005) {
            const factor = matched.close / oldBar.close;
            cached = cached.map(b => ({
              ...b,
              open: Number((b.open * factor).toFixed(3)),
              close: Number((b.close * factor).toFixed(3)),
              high: Number((b.high * factor).toFixed(3)),
              low: Number((b.low * factor).toFixed(3))
            }));
          }
          break;
        }
      }
    }

    const mergedMap = new Map();
    for (const b of cached) {
      if (b && b.time) mergedMap.set(String(b.time), b);
    }
    for (const b of freshBars) {
      if (b && b.time) mergedMap.set(String(b.time), b);
    }
    const merged = [...mergedMap.values()]
      .sort((a, b) => String(a.time).localeCompare(String(b.time)))
      .slice(-5000);

    // 纯缓存（K线本地缓存），仅原子写不做滚动备份
    atomicWriteJson(getKlineCachePath(symbol, period), merged, { spaces: 0, backup: false });
    return merged;
  } catch {
    return freshBars;
  }
}

async function fetchKlineBars(symbol, period = '15', count = 60) {
  if (String(period) === '120') {
    const raw60 = await fetchKlineBars(symbol, '60', Math.min(1000, count * 2));
    return {
      bars: aggregate60mTo120m(raw60.bars, count),
      source: raw60.source
    };
  }

  const providerFns = {
    eastmoney: fetchKlineFromEastmoney,
    tencent: fetchKlineFromTencent,
    sina: fetchKlineFromSina
  };
  const fetchCount = isWatchOrHeldSymbol(symbol) ? Math.max(count, 320) : count;
  const order = readDatasourceConfig().klineProviderOrder || ['tencent', 'sina', 'eastmoney'];
  for (const name of order) {
    const fn = providerFns[name];
    if (!fn) continue;
    try {
      const bars = await fn(symbol, period, Math.min(640, fetchCount));
      if (bars.length >= 10) {
        const merged = mergeAndPersistKlines(symbol, period, bars, name);
        return { bars: merged.slice(-count), source: name };
      }
    } catch {
      // Try next K-line provider
    }
  }

  const cachedFallback = readCachedKlines(symbol, period);
  if (cachedFallback.length >= 10) {
    return { bars: cachedFallback.slice(-count), source: 'local_cache' };
  }

  const cacheKey = `${symbol}:${period}`;
  if (simKlineCache.has(cacheKey)) {
    return { bars: simKlineCache.get(cacheKey), source: 'sim' };
  }

  const s = initSimQuote(symbol);
  const bars = [];
  let price = s.prevClose * 0.965;
  const seed = symbol.split('').reduce((a, c) => a + c.charCodeAt(0), 0);

  for (let i = 0; i < count; i++) {
    const wave = Math.sin((i + seed) * 0.38) * 0.012 + Math.cos((i + seed) * 0.17) * 0.006;
    const drift = i === count - 1 ? (s.price - price) / price : wave + (Math.random() - 0.49) * 0.008;
    const open = Number(price.toFixed(2));
    const close = i === count - 1 ? s.price : Number((open * (1 + drift)).toFixed(2));
    const high = Number((Math.max(open, close) * (1 + Math.random() * 0.006)).toFixed(2));
    const low = Number((Math.min(open, close) * (1 - Math.random() * 0.006)).toFixed(2));
    const volume = Math.floor(8000 + Math.abs(drift) * 450000 + Math.random() * 12000);
    const dt = new Date(Date.now() - (count - 1 - i) * Number(period) * 60 * 1000);
    const time = period === '101'
      ? dt.toISOString().slice(0, 10)
      : `${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;

    bars.push({ time, open, close, high, low, volume });
    price = close;
  }

  simKlineCache.set(cacheKey, bars);
  return { bars, source: 'sim' };
}

async function fetchIntradayWithVwap(symbol, period = '1m') {
  if (period === '5m') {
    const { bars, source } = await fetchKlineBars(symbol, '5', 80);
    const quote = simState.get(symbol);
    const prevClose = quote?.prevClose || (bars[0] ? bars[0].open : null);
    return {
      points: bars.map(b => ({ ...b, t: b.time })),
      prevClose,
      source
    };
  }

  const code = symbol.slice(2);
  const market = symbol.startsWith('sh') ? '1' : '0';
  try {
    const url = `https://push2his.eastmoney.com/api/qt/stock/trends2/get?fields1=f1,f2,f3,f4,f5,f6,f7,f8,f9,f10,f11,f12,f13&fields2=f51,f52,f53,f54,f55,f56,f57,f58&iscr=0&ndays=1&secid=${market}.${code}`;
    const json = await fetchJsonWithTimeout(url, {
      headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://quote.eastmoney.com/' }
    }, 3500);
    const trends = json?.data?.trends || [];
    const preClose = Number(json?.data?.preClose) || null;
    if (trends.length >= 10) {
      const points = trends.map(line => {
        const parts = line.split(',');
        return {
          t: parts[0],
          open: Number(parts[1]),
          close: Number(parts[2]),
          high: Number(parts[3]),
          low: Number(parts[4]),
          vol: Number(parts[5]) || 0,
          amount: Number(parts[6]) || 0,
          avgPrice: Number(parts[7]) || Number(parts[2])
        };
      });
      return { points, prevClose: preClose, source: 'eastmoney_1m' };
    }
  } catch {
    // Fallback to simulated/5m bars below
  }

  const { bars, source } = await fetchKlineBars(symbol, '5', 60);
  const quote = simState.get(symbol);
  const prevClose = quote?.prevClose || (bars[0] ? bars[0].open : null);
  return {
    points: bars.map(b => ({ ...b, t: b.time })),
    prevClose,
    source
  };
}

function sendJson(res, status, payload, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(JSON.stringify(payload));
}

function sendApiError(res, err, fallbackStatus = 500) {
  const isSafety = err instanceof DataSafetyError || Boolean(err?.dataCorrupt);
  const status = (err && Number.isInteger(err.statusCode)) ? err.statusCode : (isSafety ? 500 : fallbackStatus);
  const body = {
    error: err?.message || 'Internal server error'
  };
  if (err?.code) body.code = err.code;
  if (err?.quarantinedPath) body.quarantinedPath = err.quarantinedPath;
  if (err?.latestBackup) body.latestBackup = err.latestBackup;
  if (err?.dataCorrupt) body.dataCorrupt = true;
  return sendJson(res, status, body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => {
      data += chunk;
      if (data.length > 2 * 1024 * 1024) {
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function buildDatasourceDiagnosticsSnapshot(cfg = null) {
  const resolvedCfg = cfg || readDatasourceConfig();
  const proxyStatus = getLastProxyStatus();
  return {
    nodeVersion: process.version,
    platform: process.platform,
    proxy: {
      ...getProxyEnvSummary(),
      applied: Boolean(proxyStatus?.applied),
      mode: proxyStatus?.mode || 'direct',
      hint: proxyStatus?.hint || ''
    },
    sources: getSourceDiagnostics(),
    sourceErrorSummary: summarizeSourceErrors(),
    config: sanitizeConfigForClient(resolvedCfg),
    configIssues: getDatasourceConfigIssues(resolvedCfg),
    checkedAt: new Date().toISOString()
  };
}

async function handleApi(req, res, parsedUrl) {
  if (!enforceApiAuth(req, res)) return;
  const pathname = parsedUrl.pathname;

let cachedAllAMedian = { data: null, fetchedAt: 0 };

async function fetchAllAShareMedian(mode = 'auto') {
  if (mode === 'sim') {
    const simulated = Number(((Math.random() - 0.48) * 2.5).toFixed(2));
    return { medianPct: simulated, totalCount: 5500, medianStock: '模拟样本', source: 'sim' };
  }
  if (cachedAllAMedian.data && (Date.now() - cachedAllAMedian.fetchedAt) < 20000) {
    return cachedAllAMedian.data;
  }
  if (isSourceCoolingDown('sina_median')) {
    return cachedAllAMedian.data;
  }
  const started = Date.now();
  try {
    const cRes = await fetch('https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeStockCount?node=hs_a', {
      signal: AbortSignal.timeout(5000),
      headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://finance.sina.com.cn/' }
    });
    if (!cRes.ok) throw createHttpError('新浪中位数', cRes.status);
    const total = Number(await cRes.json());
    if (!Number.isFinite(total) || total < 100) throw new Error('Invalid count');
    const midIdx = Math.floor(total / 2);
    const pageSize = 80;
    const page = Math.floor(midIdx / pageSize) + 1;
    const offset = midIdx % pageSize;
    const dRes = await fetch(`https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeData?page=${page}&num=${pageSize}&sort=changepercent&asc=0&node=hs_a`, {
      signal: AbortSignal.timeout(5000),
      headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://finance.sina.com.cn/' }
    });
    if (!dRes.ok) throw createHttpError('新浪中位数', dRes.status);
    const rows = await dRes.json();
    const row = Array.isArray(rows) ? rows[offset] : null;
    if (row && row.changepercent !== undefined) {
      const result = {
        medianPct: Number(Number(row.changepercent).toFixed(2)),
        totalCount: total,
        medianStock: row.name || '',
        source: 'sina'
      };
      cachedAllAMedian = { data: result, fetchedAt: Date.now() };
      recordSourceSuccess('sina_median', { latencyMs: Date.now() - started });
      return result;
    }
    const emptyErr = new Error('新浪中位数空响应');
    emptyErr.kind = 'empty';
    throw emptyErr;
  } catch (err) {
    recordSourceFailure('sina_median', err, {
      latencyMs: Date.now() - started,
      httpStatus: err?.httpStatus
    });
  }
  return cachedAllAMedian.data;
}

  if (pathname === '/api/version' && req.method === 'GET') {
    return sendJson(res, 200, BUILD_INFO);
  }

  if (pathname === '/api/quotes' && req.method === 'GET') {
    const rawSymbols = (parsedUrl.searchParams.get('symbols') || '').split(',').filter(Boolean);
    const mode = parsedUrl.searchParams.get('mode') || 'auto';
    const symbols = [...new Set(rawSymbols.map(normalizeSymbol).filter(Boolean))];

    if (symbols.length === 0) {
      return sendJson(res, 200, {
        quotes: {},
        source: 'empty',
        sourceErrors: [],
        sourceErrorSummary: '',
        marketMedianError: '',
        timestamp: Date.now()
      });
    }

    let quotesMap = new Map();
    let source = 'sim';
    let sourceErrors = [];
    let sourceErrorSummary = '';

    if (mode !== 'sim') {
      const live = await fetchLiveQuotesMultiSource(symbols);
      quotesMap = live.map;
      source = live.source;
      sourceErrors = Array.isArray(live.sourceErrors) ? live.sourceErrors : [];
      sourceErrorSummary = live.sourceErrorSummary || '';
    }

    const quotesObj = {};
    for (const sym of symbols) {
      let q = quotesMap.get(sym);
      if (!q) {
        if (mode === 'sim') {
          q = stepSimQuote(sym);
          q.micro = recordTickAndGetMicrostructure(q);
        } else {
          const bInfo = getBoardInfo(sym);
          const meta = STOCK_MAP.get(sym);
          q = {
            symbol: sym,
            code: sym.slice(2),
            name: meta ? meta.name : sym.slice(2),
            board: bInfo.board,
            limitPct: bInfo.limitPct,
            isIndex: bInfo.isIndex,
            price: null,
            prevClose: null,
            open: null,
            high: null,
            low: null,
            change: null,
            changePct: null,
            volume: 0,
            amount: 0,
            source: 'no_data',
            micro: null
          };
        }
      } else {
        q.micro = recordTickAndGetMicrostructure(q);
      }
      q.speed5mPct = q.micro?.speed5mPct ?? null;
      quotesObj[sym] = q;
    }

    const marketMedian = symbols.includes('sh000001')
      ? await fetchAllAShareMedian(mode)
      : null;
    const marketMedianError = mode !== 'sim' ? summarizeSourceErrors(['sina_median']) : '';

    return sendJson(res, 200, {
      quotes: quotesObj,
      marketMedian,
      source,
      sourceErrors,
      sourceErrorSummary,
      marketMedianError,
      timestamp: Date.now()
    });
  }

  if (pathname === '/api/search' && req.method === 'GET') {
    const q = (parsedUrl.searchParams.get('q') || '').trim().toLowerCase();
    const includeOverlay = parsedUrl.searchParams.get('includeOverlay') === '1';
    if (!q) {
      return sendJson(res, 200, { results: BUILTIN_STOCKS.filter(s => includeOverlay || !s.isIndex).slice(0, 12) });
    }

    const sectorMatches = includeOverlay
      ? loadShenwanSectors()
          .map(sec => ({
            symbol: sec.code,
            code: sec.code.replace(/^SW_/i, ''),
            name: sec.name,
            pinyin: toPinyinInitials(sec.name),
            board: '行业板块',
            limitPct: 10
          }))
          .filter(s =>
            s.code.toLowerCase().includes(q) ||
            s.symbol.toLowerCase().includes(q) ||
            s.name.toLowerCase().includes(q) ||
            s.pinyin.includes(q)
          )
      : [];

    const localMatches = BUILTIN_STOCKS.filter(s =>
      (includeOverlay || !s.isIndex) && (
        s.code.includes(q) ||
        s.symbol.includes(q) ||
        s.name.toLowerCase().includes(q) ||
        s.pinyin.includes(q)
      )
    );

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 2000);
      const emUrl = `https://searchapi.eastmoney.com/api/suggest/get?input=${encodeURIComponent(q)}&type=14&token=D43BF722C8E33BDC906FB84D85E726E8&count=12`;
      const emRes = await fetch(emUrl, { signal: controller.signal });
      clearTimeout(timeout);
      if (emRes.ok) {
        const emJson = await emRes.json();
        const rows = emJson?.QuotationCodeTable?.Data || [];
        const remoteMatches = [];
        for (const r of rows) {
          const isAShareMkt = ['0', '1'].includes(String(r.MktNum));
          const isAShareClassify = ['AStock', '1', '2', '23', '80'].includes(String(r.Classify))
            || (includeOverlay && ['Index', 'ETF', 'LOF', 'Fund', '3', '5'].includes(String(r.Classify)))
            || /沪A|深A|京A|科创板|创业板|北交所/.test(String(r.SecurityTypeName || ''))
            || (includeOverlay && /指数|基金|ETF/i.test(String(r.SecurityTypeName || '')));
          if (!isAShareMkt || !isAShareClassify) continue;
          const prefix = String(r.MktNum) === '1' ? 'sh' : 'sz';
          const sym = includeOverlay && /^(000|399|51|56|58|15|16)/.test(String(r.Code || ''))
            ? `${prefix}${r.Code}`
            : normalizeSymbol(r.Code);
          if (!sym) continue;
          const bInfo = getBoardInfo(sym);
          if (!includeOverlay && bInfo.isIndex) continue;
          remoteMatches.push({
            symbol: sym,
            code: r.Code,
            name: r.Name,
            pinyin: (r.PinYin || '').toLowerCase(),
            board: bInfo.isIndex ? '指数' : /基金|ETF/i.test(String(r.SecurityTypeName || '')) ? 'ETF' : bInfo.board,
            limitPct: bInfo.limitPct
          });
        }
        const preMatches = [...sectorMatches, ...localMatches];
        if (remoteMatches.length > 0 || preMatches.length > 0) {
          const combined = [...sectorMatches, ...remoteMatches, ...localMatches];
          const seen = new Set();
          const deduped = [];
          for (const item of combined) {
            if (seen.has(item.symbol)) continue;
            seen.add(item.symbol);
            deduped.push(item);
            if (deduped.length >= 12) break;
          }
          return sendJson(res, 200, { results: deduped });
        }
      }
    } catch {
      // Offline fallback to localMatches
    }

    if (sectorMatches.length === 0 && localMatches.length === 0 && /^\d{6}$/.test(q)) {
      const sym = normalizeSymbol(q);
      if (sym) {
        const bInfo = getBoardInfo(sym);
        localMatches.push({
          symbol: sym,
          code: q,
          name: `A股 ${q}`,
          pinyin: q,
          board: bInfo.board,
          limitPct: bInfo.limitPct
        });
      }
    }

    return sendJson(res, 200, { results: [...sectorMatches, ...localMatches].slice(0, 12) });
  }

  if (pathname === '/api/kline' && req.method === 'GET') {
    const rawSym = (parsedUrl.searchParams.get('symbol') || 'sh600519').trim();
    const period = parsedUrl.searchParams.get('period') || '15';
    const count = Math.min(1500, Math.max(30, Number(parsedUrl.searchParams.get('count')) || 60));

    if (/^SW_\d+$/i.test(rawSym)) {
      const sec = loadShenwanSectors().find(s => s.code.toUpperCase() === rawSym.toUpperCase());
      if (!sec) return sendJson(res, 404, { error: 'Sector not found' });
      const topSyms = (sec.stocks || []).slice(0, 4).map(st => typeof st === 'string' ? st : st.symbol).filter(Boolean);
      const series = await Promise.all(topSyms.map(s => fetchKlineBars(s, period, count).catch(() => ({ bars: [] }))));
      const valid = series.map(s => s.bars || []).filter(b => b.length > 0);
      if (!valid.length) return sendJson(res, 200, { symbol: sec.code, name: sec.name, period, source: 'sector_empty', bars: [], points: [] });
      const baseTimes = valid[0].map(b => b.time);
      const maps = valid.map(arr => {
        const firstClose = arr[0].close || 1;
        return new Map(arr.map(b => [b.time, b.close / firstClose]));
      });
      const bars = baseTimes.map(t => {
        let sum = 0;
        let cnt = 0;
        for (const m of maps) {
          if (m.has(t)) { sum += m.get(t); cnt++; }
        }
        const val = cnt > 0 ? Number(((sum / cnt) * 1000).toFixed(2)) : 1000;
        return { time: t, open: val, high: val, low: val, close: val, volume: 0 };
      });
      return sendJson(res, 200, {
        symbol: sec.code,
        name: sec.name,
        period,
        source: 'shenwan_weighted',
        bars,
        points: bars.map(b => ({ time: b.time, price: b.close }))
      });
    }

    const sym = normalizeSymbol(rawSym);
    if (!sym) return sendJson(res, 400, { error: 'Invalid symbol' });

    const { bars, source } = await fetchKlineBars(sym, period, count);
    const quote = simState.get(sym);
    const micro = quote ? recordTickAndGetMicrostructure(quote) : null;
    const analysis = analyzeShortTermSignals(bars, micro);
    return sendJson(res, 200, {
      symbol: sym,
      period,
      source,
      bars,
      points: bars.map(b => ({ time: b.time, price: b.close })),
      analysis
    });
  }

  if (pathname === '/api/intraday' && req.method === 'GET') {
    const rawSym = (parsedUrl.searchParams.get('symbol') || 'sh600519').trim();
    if (/^SW_\d+$/i.test(rawSym)) {
      const secData = await fetchSectorIntraday(rawSym);
      return sendJson(res, 200, {
        symbol: rawSym.toUpperCase(),
        name: secData.name || rawSym,
        prevClose: secData.prevClose || 1000,
        source: secData.source || 'shenwan_tencent',
        points: (secData.points || []).map(p => ({ ...p, time: p.time || p.t }))
      });
    }
    const sym = normalizeSymbol(rawSym);
    if (!sym) return sendJson(res, 400, { error: 'Invalid symbol' });
    const market = sym.startsWith('sh') ? '1' : '0';
    const secid = `${market}.${sym.slice(2)}`;
    const url = `https://push2his.eastmoney.com/api/qt/stock/trends2/get?secid=${encodeURIComponent(secid)}&fields1=f1,f2,f3,f4,f5,f6,f7,f8&fields2=f51,f52,f53,f54,f55,f56,f57,f58&iscr=0&ndays=1`;
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 4500);
      const resEm = await fetch(url, {
        signal: controller.signal,
        headers: { 'User-Agent': 'Mozilla/5.0' }
      });
      clearTimeout(timeout);
      const json = await resEm.json();
      const rawTrends = json?.data?.trends || [];
      const prevClose = Number(json?.data?.preClose) || 0;
      if (rawTrends.length > 0) {
        const points = rawTrends.map(line => {
          const [time, open, close, high, low, volume, amount, avgPrice] = String(line).split(',');
          const p = Number(close) || Number(open) || 0;
          const avg = Number(avgPrice) || p;
          const pct = prevClose > 0 ? Number((((p - prevClose) / prevClose) * 100).toFixed(2)) : 0;
          return {
            time,
            price: p,
            avgPrice: avg,
            high: Number(high) || p,
            low: Number(low) || p,
            volume: Number(volume) || 0,
            amount: Number(amount) || 0,
            changePct: pct
          };
        });
        return sendJson(res, 200, {
          symbol: sym,
          name: json?.data?.name || sym,
          prevClose,
          source: 'eastmoney',
          points
        });
      }
    } catch {
      // fallback to simulated intraday curve below
    }
    const q = simState.get(sym) || stepSimQuote(sym);
    const prevClose = q.prevClose || q.price || 10;
    const points = [];
    let p = prevClose;
    let cumAmt = 0;
    let cumVol = 0;
    for (let i = 0; i < 120; i++) {
      const hh = i < 60 ? 9 + Math.floor((30 + i * 2) / 60) : 13 + Math.floor(((i - 60) * 2) / 60);
      const mm = i < 60 ? (30 + i * 2) % 60 : ((i - 60) * 2) % 60;
      const tStr = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
      p = Number((p * (1 + (Math.random() - 0.495) * 0.003)).toFixed(2));
      const vol = Math.round(500 + Math.random() * 2500);
      cumVol += vol;
      cumAmt += vol * p;
      points.push({
        time: tStr,
        price: p,
        avgPrice: Number((cumAmt / cumVol).toFixed(2)),
        volume: vol,
        changePct: Number((((p - prevClose) / prevClose) * 100).toFixed(2))
      });
    }
    return sendJson(res, 200, { symbol: sym, prevClose, source: 'sim', points });
  }

  if (pathname === '/api/signals' && req.method === 'GET') {
    const rawSymbols = (parsedUrl.searchParams.get('symbols') || '').split(',').filter(Boolean);
    const period = parsedUrl.searchParams.get('period') || '15';
    const symbols = [...new Set(rawSymbols.map(normalizeSymbol).filter(Boolean))];
    const signals = {};

    await Promise.all(symbols.map(async sym => {
      const { bars, source } = await fetchKlineBars(sym, period, 60);
      const quote = simState.get(sym);
      const micro = quote ? recordTickAndGetMicrostructure(quote) : null;
      const analysis = analyzeShortTermSignals(bars, micro);
      signals[sym] = {
        symbol: sym,
        period,
        source,
        score: analysis.score,
        action: analysis.action,
        actionLevel: analysis.actionLevel,
        reasons: analysis.reasons,
        indicators: analysis.indicators
      };
    }));

    return sendJson(res, 200, { signals, period, timestamp: Date.now() });
  }

  if (pathname === '/api/portfolio' && req.method === 'GET') {
    try {
      const portfolio = readPortfolio();
      return sendJson(res, 200, portfolio);
    } catch (err) {
      return sendApiError(res, err, 500);
    }
  }

  if (pathname === '/api/portfolio/risk' && req.method === 'GET') {
    try {
      const portfolio = readPortfolio();
      const holdingSyms = [...new Set(
        (portfolio.holdings || []).map(h => normalizeSymbol(h?.symbol)).filter(Boolean)
      )];
      const live = holdingSyms.length > 0
        ? await fetchLiveQuotesMultiSource(holdingSyms)
        : { map: new Map(), source: 'empty' };
      const quotesMap = live?.source === 'sim' ? new Map() : (live?.map || new Map());
      const sectors = loadShenwanSectors();
      const navSeries = loadNavSeriesFromDigestReports();
      const risk = analyzePortfolioRisk({
        portfolio,
        quotes: quotesMap,
        sectors,
        navSeries
      });
      return sendJson(res, 200, {
        ...risk,
        quoteSource: live?.source || 'empty'
      });
    } catch (err) {
      return sendApiError(res, err, 500);
    }
  }

  if (pathname === '/api/portfolio' && req.method === 'PUT') {
    try {
      const body = await readBody(req);
      const updated = writePortfolio(body);
      return sendJson(res, 200, { ok: true, portfolio: updated });
    } catch (err) {
      return sendApiError(res, err, 400);
    }
  }

  if (pathname === '/api/portfolio/reset' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      if (!body || body.confirm !== true) {
        return sendJson(res, 400, {
          error: '重置持仓组合需要显式确认参数 { confirm: true }',
          code: 'CONFIRM_REQUIRED'
        });
      }
      const { portfolio, backupPath } = resetPortfolioWithBackup({ confirm: true });
      return sendJson(res, 200, { ok: true, portfolio, backupPath });
    } catch (err) {
      return sendApiError(res, err, 400);
    }
  }

  // --- Multi-Portfolio Management API ---
  if (pathname === '/api/portfolios' && req.method === 'GET') {
    try {
      return sendJson(res, 200, listPortfolios());
    } catch (err) {
      return sendApiError(res, err, 500);
    }
  }

  if (pathname === '/api/portfolios' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const view = createPortfolio({ name: body.name, cash: body.cash });
      return sendJson(res, 201, { ok: true, portfolio: view });
    } catch (err) {
      return sendApiError(res, err, 400);
    }
  }

  const pfActMatch = pathname.match(/^\/api\/portfolios\/([^/]+)\/activate$/);
  if (pfActMatch && req.method === 'POST') {
    try {
      const id = decodeURIComponent(pfActMatch[1]);
      const view = activatePortfolio(id);
      if (!view) return sendJson(res, 404, { error: 'Portfolio not found' });
      return sendJson(res, 200, { ok: true, portfolio: view });
    } catch (err) {
      return sendApiError(res, err, 500);
    }
  }

  const pfIdMatch = pathname.match(/^\/api\/portfolios\/([^/]+)$/);
  if (pfIdMatch && req.method === 'PUT') {
    try {
      const id = decodeURIComponent(pfIdMatch[1]);
      const body = await readBody(req);
      const view = renamePortfolio(id, body.name);
      if (!view) return sendJson(res, 404, { error: 'Portfolio not found' });
      return sendJson(res, 200, { ok: true, portfolio: view });
    } catch (err) {
      return sendApiError(res, err, 400);
    }
  }

  if (pfIdMatch && req.method === 'DELETE') {
    try {
      const id = decodeURIComponent(pfIdMatch[1]);
      const out = deletePortfolio(id);
      if (out.error) return sendJson(res, 400, { error: out.error });
      return sendJson(res, 200, { ok: true, portfolio: out.view });
    } catch (err) {
      return sendApiError(res, err, 500);
    }
  }

  // --- Datasource Config & Health API ---
  if (pathname === '/api/datasource/diagnostics' && req.method === 'GET') {
    return sendJson(res, 200, buildDatasourceDiagnosticsSnapshot());
  }

  if (pathname === '/api/datasource/status' && req.method === 'GET') {
    const status = await checkDatasourceHealth();
    return sendJson(res, 200, {
      ...status,
      diagnostics: buildDatasourceDiagnosticsSnapshot()
    });
  }

  if (pathname === '/api/datasource/config' && req.method === 'PUT') {
    try {
      const body = await readBody(req);
      const updated = writeDatasourceConfig(body);
      return sendJson(res, 200, { ok: true, config: sanitizeConfigForClient(updated) });
    } catch (err) {
      return sendApiError(res, err, 400);
    }
  }

  // --- Sector Heatmap API ---
  if (pathname === '/api/sectors/heatmap' && req.method === 'GET') {
    const minCap = Number(parsedUrl.searchParams.get('minCapYi')) || 0;
    const data = await fetchSectorHeatmap(minCap);
    return sendJson(res, 200, data);
  }

  const secIntradayMatch = pathname.match(/^\/api\/sectors\/([^/]+)\/intraday$/);
  if (secIntradayMatch && req.method === 'GET') {
    const code = decodeURIComponent(secIntradayMatch[1]);
    const data = await fetchSectorIntraday(code);
    return sendJson(res, 200, data);
  }

  const secStocksMatch = pathname.match(/^\/api\/sectors\/([^/]+)\/stocks$/);
  if (secStocksMatch && req.method === 'GET') {
    const code = decodeURIComponent(secStocksMatch[1]);
    const name = parsedUrl.searchParams.get('name') || '';
    const data = await fetchSectorStocks(code, name);
    return sendJson(res, 200, data);
  }

  // --- Intraday VWAP + RSI5/RSI14 Strategy API ---
  if (pathname === '/api/strategies/intraday' && req.method === 'GET') {
    const sym = normalizeSymbol(parsedUrl.searchParams.get('symbol') || 'sh600519');
    const period = parsedUrl.searchParams.get('period') === '5m' ? '5m' : '1m';
    if (!sym) return sendJson(res, 400, { error: 'Invalid symbol' });

    const { points, prevClose, source } = await fetchIntradayWithVwap(sym, period);
    const evaluated = evaluateIntradayStrategies(points, sym, prevClose);
    const meta = STOCK_MAP.get(sym);
    return sendJson(res, 200, {
      symbol: sym,
      code: sym.slice(2),
      name: meta?.name || sym,
      period,
      source,
      prevClose,
      items: evaluated.items,
      signals: evaluated.signals,
      appliedParams: evaluated.appliedParams
    });
  }

  if (pathname === '/api/strategies/config' && req.method === 'GET') {
    try {
      return sendJson(res, 200, { config: readStrategyConfig() });
    } catch (err) {
      return sendApiError(res, err, 500);
    }
  }

  if (pathname === '/api/strategies/config' && req.method === 'PUT') {
    try {
      const body = await readBody(req);
      const saved = writeStrategyConfig(body);
      return sendJson(res, 200, { ok: true, config: saved });
    } catch (err) {
      return sendApiError(res, err, 400);
    }
  }

  if (pathname === '/api/strategies/reset' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      if (!body || body.confirm !== true) {
        return sendJson(res, 400, {
          error: '重置策略参数需要显式确认参数 { confirm: true }',
          code: 'CONFIRM_REQUIRED'
        });
      }
      const { config, backupPath } = resetStrategyConfigWithBackup({ confirm: true });
      return sendJson(res, 200, { ok: true, config, backupPath });
    } catch (err) {
      return sendApiError(res, err, 400);
    }
  }

  // --- T0 Intraday Trainer API ---
  if (pathname === '/api/t0/cached-sessions' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, sessions: listCachedT0Sessions() });
  }

  if (pathname === '/api/t0/draw' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const session = await drawT0Session(
        { mode: body.mode || 'blind', symbol: body.symbol || '', tradeDate: body.tradeDate || '' },
        { fetchKlineBars }
      );
      return sendJson(res, 200, session);
    } catch (err) {
      return sendJson(res, 500, { error: err.message });
    }
  }

  if (pathname === '/api/t0/records' && req.method === 'GET') {
    return sendJson(res, 200, getT0HistorySummary());
  }

  if (pathname === '/api/t0/records' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const record = saveT0Record(body);
      return sendJson(res, 200, { ok: true, record });
    } catch (err) {
      return sendApiError(res, err, 400);
    }
  }

  const t0RecMatch = pathname.match(/^\/api\/t0\/records\/([^/]+)$/);
  if (t0RecMatch && req.method === 'DELETE') {
    const id = decodeURIComponent(t0RecMatch[1]);
    const ok = deleteT0Record(id);
    if (!ok) return sendJson(res, 404, { error: 'Record not found' });
    return sendJson(res, 200, { ok: true });
  }

  if (pathname === '/api/t0/records' && req.method === 'DELETE') {
    clearT0Records();
    return sendJson(res, 200, { ok: true });
  }

  // --- Signal Events Log API (90-day rolling retention, resonance pinned) ---
  if (pathname === '/api/signal-events' && req.method === 'GET') {
    try {
      const dateParam = parsedUrl.searchParams.get('date') || '';
      const daysParam = parsedUrl.searchParams.get('days');
      const limitParam = parsedUrl.searchParams.get('limit');
      const resonanceRaw = parsedUrl.searchParams.get('resonanceOnly') || '';
      const resonanceOnly = resonanceRaw === '1' || resonanceRaw === 'true';
      const data = querySignalEvents({
        date: dateParam || undefined,
        days: daysParam !== null && daysParam !== '' ? Number(daysParam) : undefined,
        limit: limitParam !== null && limitParam !== '' ? Number(limitParam) : undefined,
        resonanceOnly
      });
      return sendJson(res, 200, { ok: true, ...data });
    } catch (err) {
      return sendApiError(res, err, 500);
    }
  }

  if (pathname === '/api/signal-events/factor-attribution' && req.method === 'GET') {
    try {
      const data = await buildFactorAttribution({ fetchKlineBars });
      return sendJson(res, 200, { ok: true, ...data });
    } catch (err) {
      return sendApiError(res, err, 500);
    }
  }

  // --- Custom Screeners API ---
  if (pathname === '/api/screeners' && req.method === 'GET') {
    return sendJson(res, 200, { screeners: readScreeners() });
  }

  if (pathname === '/api/screeners' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const list = readScreeners();
      const created = sanitizeScreener(body);
      list.unshift(created);
      writeScreeners(list);
      return sendJson(res, 201, { ok: true, screener: created });
    } catch (err) {
      return sendApiError(res, err, 400);
    }
  }

  const scrRunMatch = pathname.match(/^\/api\/screeners\/([^/]+)\/run$/);
  if (scrRunMatch && req.method === 'POST') {
    const id = decodeURIComponent(scrRunMatch[1]);
    const list = readScreeners();
    const scr = list.find(s => s.id === id);
    if (!scr) return sendJson(res, 404, { error: 'Screener not found' });
    const result = await runScreener(scr, {
      portfolio: readPortfolio(),
      fetchLiveQuotesMultiSource,
      fetchKlineBars,
      fetchSectorHeatmap,
      stepSimQuote,
      recordTickAndGetMicrostructure,
      analyzeShortTermSignals
    });
    let eventLog = null;
    let eventLogError = null;
    try {
      eventLog = recordScreenerRunEvents(result);
    } catch (err) {
      console.error('[SignalEventLog] Failed to record screener events:', err?.message || err);
      eventLogError = {
        code: err?.code || 'SIGNAL_EVENT_LOG_ERROR',
        message: err?.message || String(err),
        dataCorrupt: Boolean(err?.dataCorrupt),
        quarantinedPath: err?.quarantinedPath || null,
        latestBackup: err?.latestBackup || null
      };
    }
    const truncNote = result.funnel?.truncated > 0 ? ` · 截断 ${result.funnel.truncated} 只(80上限)` : '';
    writeLastScreenerResult({
      title: `选股结果：${result.screenerName}`,
      metaText: `扫描 ${result.scannedCount} 只 · 命中 ${result.matchedCount} 只${truncNote} · 数据源 ${result.source}`,
      period: result.period || scr.period || '101',
      funnel: result.funnel || null,
      alphaBetaMeta: result.alphaBetaMeta || null,
      results: result.results,
      savedAt: result.runAt
    });
    return sendJson(res, 200, {
      ...result,
      ...(eventLog ? { eventLog } : {}),
      ...(eventLogError ? { eventLogError } : {})
    });
  }

  const scrBacktestMatch = pathname.match(/^\/api\/screeners\/([^/]+)\/backtest$/);
  if (scrBacktestMatch && req.method === 'POST') {
    const id = decodeURIComponent(scrBacktestMatch[1]);
    const list = readScreeners();
    const idx = list.findIndex(s => s.id === id);
    if (idx === -1) return sendJson(res, 404, { error: 'Screener not found' });
    const bt = await backtestScreener(list[idx], {
      portfolio: readPortfolio(),
      fetchLiveQuotesMultiSource,
      fetchKlineBars,
      stepSimQuote,
      analyzeShortTermSignals
    });
    list[idx] = {
      ...list[idx],
      backtestStats: {
        label: bt.primary.label,
        winRate: bt.primary.winRate,
        avgReturn: bt.primary.avgReturn,
        rewardRiskRatio: bt.primary.rewardRiskRatio,
        expectancy: bt.primary.expectancy,
        totalSignals: bt.primary.totalSignals,
        testedAt: bt.testedAt
      }
    };
    writeScreeners(list);
    return sendJson(res, 200, { ...bt, screener: list[idx] });
  }

  if (pathname === '/api/screeners/last-result' && req.method === 'GET') {
    const lastResult = readLastScreenerResult();
    if (lastResult && Array.isArray(lastResult.results)) {
      lastResult.results = lastResult.results.map(r => {
        if (!r || r.sectorName) return r;
        const sec = resolveStockSector(r.symbol);
        return sec
          ? { ...r, sectorCode: sec.sectorCode, sectorName: sec.sectorName, sectorGroup: sec.parentGroup }
          : r;
      });
    }
    return sendJson(res, 200, { lastResult });
  }

  if (pathname === '/api/screeners/last-result' && req.method === 'PUT') {
    try {
      const body = await readBody(req);
      const saved = writeLastScreenerResult(body);
      return sendJson(res, 200, { ok: true, lastResult: saved });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  const scrIdMatch = pathname.match(/^\/api\/screeners\/([^/]+)$/);
  if (scrIdMatch && req.method === 'PUT') {
    try {
      const id = decodeURIComponent(scrIdMatch[1]);
      const body = await readBody(req);
      const list = readScreeners();
      const idx = list.findIndex(s => s.id === id);
      if (idx === -1) return sendJson(res, 404, { error: 'Screener not found' });
      const updated = sanitizeScreener(body, list[idx]);
      list[idx] = updated;
      writeScreeners(list);
      return sendJson(res, 200, { ok: true, screener: updated });
    } catch (err) {
      return sendApiError(res, err, 400);
    }
  }

  if (scrIdMatch && req.method === 'DELETE') {
    const id = decodeURIComponent(scrIdMatch[1]);
    const list = readScreeners();
    const next = list.filter(s => s.id !== id);
    if (next.length === list.length) return sendJson(res, 404, { error: 'Screener not found' });
    writeScreeners(next);
    return sendJson(res, 200, { ok: true });
  }

  // --- Daily Market Digest & Scheduler API ---
  if (pathname === '/api/digest/config' && req.method === 'GET') {
    return sendJson(res, 200, { config: readDigestConfig() });
  }

  if (pathname === '/api/digest/config' && req.method === 'PUT') {
    try {
      const body = await readBody(req);
      const updated = writeDigestConfig(body);
      return sendJson(res, 200, { ok: true, config: updated });
    } catch (err) {
      return sendApiError(res, err, 400);
    }
  }

  if (pathname === '/api/digest/reports' && req.method === 'GET') {
    return sendJson(res, 200, { reports: listDigestReports() });
  }

  const reportMatch = pathname.match(/^\/api\/digest\/reports\/([^/]+)$/);
  if (reportMatch && req.method === 'GET') {
    const dateId = decodeURIComponent(reportMatch[1]);
    const report = readDigestReport(dateId);
    if (!report) return sendJson(res, 404, { error: 'Report not found' });
    return sendJson(res, 200, { report });
  }

  if (pathname === '/api/digest/run' && req.method === 'POST') {
    try {
      const report = await generateDailyDigest({
        readPortfolio,
        fetchLiveQuotesMultiSource,
        fetchKlineBars,
        fetchSectorHeatmap,
        stepSimQuote,
        recordTickAndGetMicrostructure,
        analyzeShortTermSignals
      }, 'manual');
      return sendJson(res, 200, { ok: true, report });
    } catch (err) {
      return sendJson(res, 500, { error: err.message });
    }
  }

  if (pathname === '/api/etf/volume-monitor' && req.method === 'GET') {
    try {
      const sectorRankBy = parsedUrl.searchParams.get('sectorRankBy') || 'amount';
      const data = await getEtfIndexVolumeMonitor({ fetchLiveQuotesMultiSource, stepSimQuote, sectorRankBy });
      return sendJson(res, 200, data);
    } catch (err) {
      return sendJson(res, 500, { error: err.message });
    }
  }

  const futIntradayMatch = pathname.match(/^\/api\/futures\/([^/]+)\/intraday$/);
  if (futIntradayMatch && req.method === 'GET') {
    const code = decodeURIComponent(futIntradayMatch[1]);
    const data = await getFuturesIntraday(code);
    return sendJson(res, 200, data);
  }

  if (pathname === '/api/market/session' && req.method === 'GET') {
    try {
      return sendJson(res, 200, getMarketSession());
    } catch (err) {
      return sendJson(res, 500, { error: err.message });
    }
  }

  if (pathname === '/api/market/limit-up' && req.method === 'GET') {
    try {
      const dateStr = parsedUrl.searchParams.get('date') || '';
      const data = await fetchLimitUpLadder(dateStr);
      return sendJson(res, 200, data);
    } catch (err) {
      return sendJson(res, 500, { error: err.message });
    }
  }

  if (pathname === '/api/market/regime' && req.method === 'GET') {
    try {
      const data = await buildRegimeThermometer({
        fetchBreadth: fetchMarketBreadthSnapshot,
        fetchLimitUp: () => fetchLimitUpLadder()
      });
      return sendJson(res, 200, data);
    } catch (err) {
      return sendApiError(res, err, 500);
    }
  }

  if (pathname === '/api/market/intraday-micro' && req.method === 'GET') {
    try {
      const data = await buildIntradayMicro({
        getWatchlist: () => {
          const pf = readPortfolio();
          return Array.isArray(pf?.watchlist) ? pf.watchlist : [];
        },
        getResonanceTop: () => {
          const todayStr = new Intl.DateTimeFormat('en-CA', {
            timeZone: 'Asia/Shanghai',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit'
          }).format(new Date());
          const summary = getDailySignalEventSummary(todayStr, { topN: 20 });
          const tops = Array.isArray(summary?.topSymbols) ? summary.topSymbols : [];
          return tops.filter(item => item && item.isResonance === true);
        },
        fetchQuotes: async symbols => {
          const live = await fetchLiveQuotesMultiSource(symbols);
          if (live.source === 'sim' || live.source === 'no_data') {
            return {
              map: new Map(),
              source: live.source,
              sourceErrorSummary: live.sourceErrorSummary || ''
            };
          }
          for (const q of live.map.values()) {
            if (q && q.source !== 'sim' && q.source !== 'no_data') {
              q.micro = recordTickAndGetMicrostructure(q);
            }
          }
          return {
            map: live.map,
            source: live.source,
            sourceErrorSummary: live.sourceErrorSummary || ''
          };
        },
        fetchDailyBars: sym => fetchKlineBars(sym, '101', 30)
      });
      return sendJson(res, 200, data);
    } catch (err) {
      return sendApiError(res, err, 500);
    }
  }

  if (pathname === '/api/orderbook' && req.method === 'GET') {
    const sym = normalizeSymbol(parsedUrl.searchParams.get('symbol') || '');
    if (!sym) return sendJson(res, 400, { error: 'Invalid symbol' });
    const bInfo = getBoardInfo(sym);
    if (bInfo.isIndex) {
      return sendJson(res, 200, { symbol: sym, isIndex: true, bids: [], asks: [], ticks: [], source: 'index' });
    }
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3000);
      const qRes = await fetch(`https://qt.gtimg.cn/q=${encodeURIComponent(sym)}`, {
        signal: controller.signal,
        headers: { 'User-Agent': 'Mozilla/5.0' }
      });
      clearTimeout(timeout);
      if (!qRes.ok) throw new Error(`HTTP ${qRes.status}`);
      const text = new TextDecoder('gbk').decode(await qRes.arrayBuffer());
      const eq = text.indexOf('=');
      if (eq === -1) throw new Error('Empty orderbook');
      const body = text.slice(eq + 1).replace(/^"|"[\s;]*$/g, '');
      const f = body.split('~');
      const price = Number(f[3]) || 0;
      const prevClose = Number(f[4]) || price;
      if (price <= 0) throw new Error('No price');

      const bids = [];
      for (const [pIdx, vIdx] of [[9, 10], [11, 12], [13, 14], [15, 16], [17, 18]]) {
        bids.push({ price: Number(f[pIdx]) || 0, vol: Number(f[vIdx]) || 0 });
      }
      const asks = [];
      for (const [pIdx, vIdx] of [[19, 20], [21, 22], [23, 24], [25, 26], [27, 28]]) {
        asks.push({ price: Number(f[pIdx]) || 0, vol: Number(f[vIdx]) || 0 });
      }
      const bidSum = bids.reduce((s, x) => s + x.vol, 0);
      const askSum = asks.reduce((s, x) => s + x.vol, 0);
      const orderDiff = bidSum - askSum;
      const imbalancePct = (bidSum + askSum) > 0 ? Number((((bidSum - askSum) / (bidSum + askSum)) * 100).toFixed(1)) : 0;
      const outerVol = Number(f[7]) || 0;
      const innerVol = Number(f[8]) || 0;
      const circCapYi = Number(f[44]) || 0;
      const amountYi = Number(((Number(f[37]) || 0) / 1e4).toFixed(2));
      const chgPctVal = Number(f[32]) || (prevClose > 0 ? Number((((price - prevClose) / prevClose) * 100).toFixed(2)) : 0);
      const isAtLimitUp = chgPctVal >= ((bInfo.limitPct || 10) - 0.5);
      const isSealedBid = isAtLimitUp && bids[0]?.vol > 0 && asks[0]?.vol === 0 && bids[0]?.price > 0;
      const sealAmountWan = isSealedBid ? Math.round((bids[0].price * bids[0].vol * 100) / 1e4) : 0;
      const sealRatioToTurnover = (isSealedBid && amountYi > 0)
        ? Number(((sealAmountWan / (amountYi * 1e4))).toFixed(2))
        : null;
      const sealCapRatioPct = (isSealedBid && circCapYi > 0)
        ? Number(((sealAmountWan / (circCapYi * 1e4)) * 100).toFixed(2))
        : null;

      const hhmmss = f[30] ? String(f[30]).slice(8, 14) : '';
      const isBeforeContinuousOpen = hhmmss && hhmmss < '093000';

      if (!global.__tickHistoryMap) global.__tickHistoryMap = new Map();
      let tickMap = global.__tickHistoryMap.get(sym);
      if (isBeforeContinuousOpen && tickMap) {
        tickMap.clear();
      }
      if (!tickMap) {
        tickMap = new Map();
        global.__tickHistoryMap.set(sym, tickMap);
      }
      if (tickMap.size === 0 && !isBeforeContinuousOpen) {
        // Seed initial ticks from Tencent detail endpoint during/after continuous trading
        try {
          const dCtrl = new AbortController();
          const dTimer = setTimeout(() => dCtrl.abort(), 2500);
          const dRes = await fetch(`https://stock.gtimg.cn/data/index.php?appn=detail&action=data&c=${encodeURIComponent(sym)}&p=0`, {
            signal: dCtrl.signal,
            headers: { 'User-Agent': 'Mozilla/5.0' }
          });
          clearTimeout(dTimer);
          if (dRes.ok) {
            const dTxt = new TextDecoder('gbk').decode(await dRes.arrayBuffer());
            const m = dTxt.match(/\[0,"([^"]*)"/);
            if (m && m[1]) {
              for (const row of m[1].split('|').slice(-40)) {
                const p = row.split('/');
                if (p.length >= 7) {
                  const k = `${p[1]}-${p[2]}-${p[4]}`;
                  tickMap.set(k, { time: p[1], price: Number(p[2]) || 0, vol: Number(p[4]) || 0, side: p[6] || 'M' });
                }
              }
            }
          }
        } catch {
          // ignore seed error
        }
      }

      const rawTicks = String(f[29] || '').split('|').filter(Boolean);
      for (const row of rawTicks) {
        const p = row.split('/');
        if (p.length >= 4) {
          const k = `${p[0]}-${p[1]}-${p[2]}`;
          tickMap.set(k, { time: p[0], price: Number(p[1]) || 0, vol: Number(p[2]) || 0, side: p[3] || 'M' });
        }
      }
      if (tickMap.size > 60) {
        const excess = tickMap.size - 60;
        let i = 0;
        for (const k of tickMap.keys()) {
          if (i++ >= excess) break;
          tickMap.delete(k);
        }
      }
      const ticks = [...tickMap.values()].sort((a, b) => b.time.localeCompare(a.time)).slice(0, 30);

      // Stock intraday projected volume & expansion/contraction vs previous day and 5-day avg
      let volumeForecast = null;
      try {
        if (!global.__stockVolRefCache) global.__stockVolRefCache = new Map();
        const nowMs = Date.now();
        let ref = global.__stockVolRefCache.get(sym);
        if (!ref || nowMs - ref.ts > 60000) {
          const dRes = await fetchKlineBars(sym, '101', 10);
          const todayDate = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
          const completed = (dRes?.bars || []).filter(b => String(b.time) < todayDate && (b.volume || 0) > 0);
          const prevVol = completed.length ? completed[completed.length - 1].volume : 0;
          const last5 = completed.slice(-5);
          const avg5Vol = last5.length ? Math.round(last5.reduce((s, b) => s + b.volume, 0) / last5.length) : 0;
          ref = { prevVol, avg5Vol, ts: nowMs };
          global.__stockVolRefCache.set(sym, ref);
        }

        const bjParts = new Intl.DateTimeFormat('en-GB', {
          timeZone: 'Asia/Shanghai',
          hour: '2-digit',
          minute: '2-digit',
          hour12: false
        }).formatToParts(new Date());
        const bjH = Number(bjParts.find(p => p.type === 'hour')?.value || 0);
        const bjM = Number(bjParts.find(p => p.type === 'minute')?.value || 0);
        const mins = bjH * 60 + bjM;
        let elapsedMin = 240;
        if (mins >= 570 && mins < 690) elapsedMin = Math.max(5, mins - 570);
        else if (mins >= 690 && mins < 780) elapsedMin = 120;
        else if (mins >= 780 && mins < 900) elapsedMin = 120 + (mins - 780);
        const elapsedFrac = Math.min(1, elapsedMin / 240);

        const todayVol = Number(f[6]) || 0;
        const amountYi = Number(((Number(f[37]) || 0) / 1e4).toFixed(2));
        const projectedVol = elapsedFrac > 0 ? Math.round(todayVol / elapsedFrac) : todayVol;
        const projectedAmountYi = elapsedFrac > 0 ? Number((amountYi / elapsedFrac).toFixed(2)) : amountYi;
        const paceRatio = ref.prevVol > 0 ? Number((projectedVol / ref.prevVol).toFixed(2)) : null;
        const pacePct = paceRatio !== null ? Math.round((paceRatio - 1) * 100) : null;
        const vs5dRatio = ref.avg5Vol > 0 ? Number((projectedVol / ref.avg5Vol).toFixed(2)) : null;
        const status = paceRatio === null ? '正常'
          : paceRatio >= 1.8 ? '巨量'
          : paceRatio >= 1.2 ? '放量'
          : paceRatio <= 0.65 ? '大幅缩量'
          : paceRatio <= 0.85 ? '缩量'
          : '平量';

        volumeForecast = {
          todayVol,
          projectedVol,
          projectedAmountYi,
          prevVol: ref.prevVol,
          paceRatio,
          pacePct,
          vs5dRatio,
          status
        };
      } catch {
        // ignore forecast error
      }

      return sendJson(res, 200, {
        symbol: sym,
        name: f[1] || sym,
        code: f[2] || sym.slice(2),
        board: bInfo.board,
        price,
        prevClose,
        changePct: Number(f[32]) || (prevClose > 0 ? Number((((price - prevClose) / prevClose) * 100).toFixed(2)) : 0),
        amountYi: Number(((Number(f[37]) || 0) / 1e4).toFixed(2)),
        volumeForecast,
        time: f[30] ? `${String(f[30]).slice(8, 10)}:${String(f[30]).slice(10, 12)}:${String(f[30]).slice(12, 14)}` : '',
        bidSum,
        askSum,
        orderDiff,
        imbalancePct,
        outerVol,
        innerVol,
        limitSeal: isSealedBid ? {
          isSealed: true,
          sealAmountWan,
          sealRatioToTurnover,
          sealCapRatioPct
        } : null,
        asks: [...asks].reverse(), // 卖5..卖1
        bids, // 买1..买5
        ticks,
        source: 'tencent'
      });
    } catch (err) {
      return sendJson(res, 200, { symbol: sym, bids: [], asks: [], ticks: [], source: 'no_data', error: err.message });
    }
  }

  if (pathname === '/api/stock/sector-peers' && req.method === 'GET') {
    const sym = normalizeSymbol(parsedUrl.searchParams.get('symbol') || '');
    if (!sym) return sendJson(res, 400, { error: 'Invalid symbol' });
    const secs = loadShenwanSectors();
    const sec = secs.find(s => (s.stocks || []).some(st => (typeof st === 'string' ? st : st.symbol) === sym));
    if (!sec) {
      return sendJson(res, 200, { symbol: sym, sectorCode: null, sectorName: '未匹配行业', peers: [] });
    }
    const rawSyms = (sec.stocks || []).map(st => (typeof st === 'string' ? st : st.symbol)).filter(Boolean);
    const peerSyms = [...new Set([sym, ...rawSyms.slice(0, 45)])];
    try {
      const live = await fetchLiveQuotesMultiSource(peerSyms);
      const peers = [];
      for (const pSym of peerSyms) {
        const q = live.map.get(pSym);
        if (!q || !Number.isFinite(q.price)) continue;
        const micro = recordTickAndGetMicrostructure(q);
        peers.push({
          symbol: pSym,
          code: q.code || pSym.slice(2),
          name: q.name || pSym,
          price: q.price,
          changePct: q.changePct,
          speed5mPct: micro?.speed5mPct ?? null,
          turnoverRate: q.turnoverRate ?? null
        });
      }
      peers.sort((a, b) => (b.changePct ?? -999) - (a.changePct ?? -999));
      return sendJson(res, 200, {
        symbol: sym,
        sectorCode: sec.code,
        sectorName: sec.name,
        totalCount: rawSyms.length,
        peers: peers.slice(0, 25)
      });
    } catch (err) {
      return sendJson(res, 200, { symbol: sym, sectorCode: sec.code, sectorName: sec.name, peers: [], error: err.message });
    }
  }

  if (pathname === '/api/stock/multi-timeframe' && req.method === 'GET') {
    const sym = normalizeSymbol(parsedUrl.searchParams.get('symbol') || '');
    if (!sym) return sendJson(res, 400, { error: 'Invalid symbol' });
    try {
      const payload = await buildMultiTimeframeMatrix({
        symbol: sym,
        fetchBars: fetchKlineBars,
        cache: multiTimeframeCache
      });
      return sendJson(res, 200, payload);
    } catch (err) {
      return sendApiError(res, err, 500);
    }
  }

  if (pathname === '/api/indices/sparklines' && req.method === 'GET') {
    const rawList = (parsedUrl.searchParams.get('symbols') || 'sh000001,sz399001,sz399006,sh000688,KS11,N225')
      .split(',').map(s => s.trim()).filter(Boolean);
    const now = Date.now();
    if (!global.__idxSparkCache) global.__idxSparkCache = new Map();
    const out = {};
    const yahooMap = { KS11: '^KS11', N225: '^N225' };

    await Promise.all(rawList.map(async raw => {
      const yahooSym = yahooMap[raw.toUpperCase()];
      const key = yahooSym ? raw.toUpperCase() : normalizeSymbol(raw);
      if (!key) return;
      const cached = global.__idxSparkCache.get(key);
      if (cached && (now - cached.fetchedAt) < 20000) {
        out[key] = cached.data;
        return;
      }
      try {
        if (yahooSym) {
          const yJson = await fetchJsonWithTimeout(
            `https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSym)}?interval=5m&range=1d`,
            { headers: { 'User-Agent': 'Mozilla/5.0' } },
            3500
          );
          const res0 = yJson?.chart?.result?.[0];
          const prevClose = Number(res0?.meta?.chartPreviousClose) || 0;
          const prices = (res0?.indicators?.quote?.[0]?.close || [])
            .map(Number)
            .filter(p => Number.isFinite(p) && p > 0);
          const entry = { prevClose, prices };
          if (prices.length >= 2) {
            global.__idxSparkCache.set(key, { data: entry, fetchedAt: now });
            out[key] = entry;
          } else if (cached) {
            out[key] = cached.data;
          }
          return;
        }

        const resMin = await fetchJsonWithTimeout(
          `https://web.ifzq.gtimg.cn/appstock/app/minute/query?code=${encodeURIComponent(key)}`,
          { headers: { 'User-Agent': 'Mozilla/5.0' } },
          3000
        );
        const rows = resMin?.data?.[key]?.data?.data || [];
        const qt = resMin?.data?.[key]?.qt?.[key];
        const prevClose = qt ? Number(qt[4]) || 0 : 0;
        const step = Math.max(1, Math.floor(rows.length / 48));
        const prices = [];
        for (let i = 0; i < rows.length; i += step) {
          const p = Number(String(rows[i]).split(' ')[1]);
          if (Number.isFinite(p) && p > 0) prices.push(p);
        }
        if (rows.length > 0) {
          const lastP = Number(String(rows[rows.length - 1]).split(' ')[1]);
          if (Number.isFinite(lastP) && lastP > 0 && prices[prices.length - 1] !== lastP) {
            prices.push(lastP);
          }
        }
        const entry = { prevClose, prices };
        if (prices.length >= 2) {
          global.__idxSparkCache.set(key, { data: entry, fetchedAt: now });
          out[key] = entry;
        } else if (cached) {
          out[key] = cached.data;
        }
      } catch {
        if (cached) out[key] = cached.data;
      }
    }));
    return sendJson(res, 200, { sparklines: out });
  }

  // --- AIHOT AI Hotspots API ---
  if (pathname === '/api/aihot/hotspots' && req.method === 'GET') {
    let state = getAihotState();
    const isEmpty = state.hotTopics.length === 0 && state.items.length === 0;
    if (isEmpty) {
      try {
        state = await pollAihotHotspots();
      } catch {
        // Non-fatal: return current cached/stale state
      }
    }
    return sendJson(res, 200, {
      fetchedAt: state.fetchedAt,
      stale: Boolean(state.stale),
      hotTopics: state.hotTopics,
      items: state.items,
      source: 'AIHOT',
      error: state.error || null
    });
  }

  // --- Global Macro & Incident Monitor API ---
  if (pathname === '/api/macro/state' && req.method === 'GET') {
    const state = getMacroState();
    if (state.quotes.length === 0) {
      return sendJson(res, 200, await pollMacroQuotes({ getDigestConfig: readDigestConfig }));
    }
    return sendJson(res, 200, state);
  }

  if (pathname === '/api/macro/daily-history' && req.method === 'GET') {
    try {
      const result = queryMacroDailyHistory({
        asset: parsedUrl.searchParams.get('asset'),
        days: parsedUrl.searchParams.get('days')
      });
      return sendJson(res, result.statusCode, result.body);
    } catch (err) {
      return sendApiError(res, err, 500);
    }
  }

  if (pathname === '/api/macro/correlation' && req.method === 'GET') {
    try {
      const result = queryMacroCorrelation({
        window: parsedUrl.searchParams.get('window')
      });
      return sendJson(res, result.statusCode, result.body);
    } catch (err) {
      return sendApiError(res, err, 500);
    }
  }

  if (pathname === '/api/macro/lead-lag-exposure' && req.method === 'GET') {
    try {
      const portfolio = readPortfolio();
      const holdingSyms = [...new Set(
        (portfolio.holdings || []).map(h => normalizeSymbol(h?.symbol)).filter(Boolean)
      )];
      const live = holdingSyms.length > 0
        ? await fetchLiveQuotesMultiSource(holdingSyms)
        : { map: new Map(), source: 'empty' };
      const quotesMap = live?.source === 'sim' ? new Map() : (live?.map || new Map());
      const result = await buildLeadLagExposure({
        portfolio,
        quotes: quotesMap,
        sectors: loadShenwanSectors(),
        incidents: readMacroIncidents(),
        fetchKlineBars
      });
      return sendJson(res, 200, {
        ...result,
        quoteSource: live?.source || 'empty'
      });
    } catch (err) {
      return sendApiError(res, err, 500);
    }
  }

  if (pathname === '/api/macro/linkage-brief' && req.method === 'GET') {
    let state = getMacroState();
    const pollIntervalSec = Number(state?.config?.pollIntervalSec) || 30;
    const maxAgeMs = Math.max(15, pollIntervalSec) * 2 * 1000;
    const lastPollMs = state?.lastPollAt ? Date.parse(state.lastPollAt) : NaN;
    const isStalePoll = !Number.isFinite(lastPollMs) || (Date.now() - lastPollMs) > maxAgeMs;
    if (!Array.isArray(state?.quotes) || state.quotes.length === 0 || isStalePoll) {
      try {
        state = await pollMacroQuotes({ getDigestConfig: readDigestConfig });
      } catch {
        // Non-fatal: fall back to current state
      }
    }
    return sendJson(res, 200, buildLinkageBrief(state));
  }

  if (pathname === '/api/macro/poll' && req.method === 'POST') {
    try {
      const state = await pollMacroQuotes({ getDigestConfig: readDigestConfig });
      return sendJson(res, 200, state);
    } catch (err) {
      return sendJson(res, 500, { error: err.message });
    }
  }

  if (pathname === '/api/macro/config' && req.method === 'PUT') {
    try {
      const body = await readBody(req);
      const config = writeMacroConfig(body);
      return sendJson(res, 200, { ok: true, config });
    } catch (err) {
      return sendApiError(res, err, 400);
    }
  }

  if (pathname === '/api/macro/incidents/clear' && req.method === 'POST') {
    return sendJson(res, 200, { ok: true, incidents: clearMacroIncidents() });
  }

  if (pathname === '/api/macro/assets' && req.method === 'POST') {
    try {
      const body = await readBody(req);
      addMacroAsset(body);
      const state = await pollMacroQuotes({ getDigestConfig: readDigestConfig });
      return sendJson(res, 200, { ok: true, ...state });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  const macroPinMatch = pathname.match(/^\/api\/macro\/assets\/([^/]+)\/pin$/);
  if (macroPinMatch && req.method === 'POST') {
    try {
      const id = decodeURIComponent(macroPinMatch[1]);
      toggleMacroAssetPin(id);
      const state = await pollMacroQuotes({ getDigestConfig: readDigestConfig });
      return sendJson(res, 200, { ok: true, ...state });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  const macroDelMatch = pathname.match(/^\/api\/macro\/assets\/([^/]+)$/);
  if (macroDelMatch && req.method === 'DELETE') {
    try {
      const id = decodeURIComponent(macroDelMatch[1]);
      removeMacroAsset(id);
      const state = await pollMacroQuotes({ getDigestConfig: readDigestConfig });
      return sendJson(res, 200, { ok: true, ...state });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }

  sendJson(res, 404, { error: 'API route not found' });
}

function serveStatic(req, res, parsedUrl) {
  let reqPath = parsedUrl.pathname === '/' ? '/index.html' : parsedUrl.pathname;
  const safePath = path.normalize(reqPath).replace(/^(\.\.[/\\])+/, '');
  const filePath = path.join(PUBLIC_DIR, safePath);

  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not Found');
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache'
    });
    res.end(content);
  });
}

const server = http.createServer(async (req, res) => {
  const parsedUrl = new URL(req.url, `http://localhost:${PORT}`);
  if (parsedUrl.pathname.startsWith('/api/')) {
    try {
      return await handleApi(req, res, parsedUrl);
    } catch (err) {
      if (!res.headersSent) {
        return sendApiError(res, err, 500);
      }
      return res.end();
    }
  }
  return serveStatic(req, res, parsedUrl);
});

server.listen(PORT, HOST, () => {
  const addr = server.address();
  const bindHost = typeof addr === 'object' && addr ? addr.address : HOST;
  const bindPort = typeof addr === 'object' && addr ? addr.port : PORT;
  const displayHost = String(bindHost).includes(':') ? `[${bindHost}]` : bindHost;
  console.log(`A-Share Portfolio & Price Monitor listening on http://${displayHost}:${bindPort}`);
  if (!isLoopbackHostname(bindHost) && !API_AUTH_TOKEN) {
    console.warn(`[SECURITY WARNING] Bound to non-loopback host (${bindHost}) without API_AUTH_TOKEN; non-loopback /api/* requests will be rejected (403). Set API_AUTH_TOKEN to enable remote authenticated access.`);
  } else if (API_AUTH_TOKEN) {
    console.log('[AUTH] API_AUTH_TOKEN enabled: write endpoints and non-loopback API requests require token authentication.');
  } else {
    console.log('[AUTH] Loopback-only write mode active (set API_AUTH_TOKEN to enforce token auth on write endpoints).');
  }
  startDigestScheduler({
    readPortfolio,
    fetchLiveQuotesMultiSource,
    fetchKlineBars,
    fetchSectorHeatmap,
    stepSimQuote,
    recordTickAndGetMicrostructure,
    analyzeShortTermSignals
  });
  startMacroScheduler({ getDigestConfig: readDigestConfig });
  startMacroDailyHistoryScheduler();
  startAihotScheduler();
});
