const fs = require('fs');
const path = require('path');
const { BUILTIN_STOCKS, STOCK_MAP, normalizeSymbol, getBoardInfo } = require('./aShareCatalog');
const { readDatasourceConfig, fetchJsonWithTimeout, validateServiceUrl, getTdxAuthHeaders } = require('./dataSourceBridge');
const { computeRsiWilder } = require('./strategyEngine');
const {
  DEFAULT_BACKUP_KEEP,
  resolveDataDir,
  atomicWriteJson,
  readJsonSafe,
  createCorruptDataError
} = require('./dataSafety');

const DEFAULT_DATA_DIR = path.join(__dirname, 'data');

function getDataDir() {
  return resolveDataDir(DEFAULT_DATA_DIR);
}

function getT0RecordsFile() {
  return path.join(getDataDir(), 't0-records.json');
}

function getT0CacheDir() {
  return path.join(getDataDir(), 't0-cache');
}

const BLIND_STOCK_POOL = BUILTIN_STOCKS.filter(s => !s.isIndex);

function ensureDirs() {
  const dataDir = getDataDir();
  const cacheDir = getT0CacheDir();
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
  if (!fs.existsSync(cacheDir)) fs.mkdirSync(cacheDir, { recursive: true });
}

function round(n, digits = 4) {
  const p = 10 ** digits;
  return Math.round(n * p) / p;
}

function getBeijingYmd(date = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });
  return fmt.format(date).replace(/-/g, '');
}

function calcPriceLimits(prevClose, symbol) {
  const info = getBoardInfo(symbol);
  const pct = info.limitPct > 0 ? info.limitPct / 100 : 0.1;
  return {
    upLimit: round(prevClose * (1 + pct), 2),
    downLimit: round(prevClose * (1 - pct), 2),
    limitPct: info.limitPct || 10
  };
}

function buildT0SessionIndicators(points) {
  const closes = points.map(p => Number(p.close));
  const rsi5List = computeRsiWilder(closes, 5);
  const rsi14List = computeRsiWilder(closes, 14);

  let cumAmt = 0;
  let cumVolShares = 0;

  return points.map((p, idx) => {
    const rawVol = Number(p.vol ?? 0);
    const rawAmt = Number(p.amount ?? 0);
    let volShares = rawVol;
    if (rawVol > 0 && rawAmt > 0 && p.close > 0 && rawAmt / rawVol > p.close * 30) {
      volShares = rawVol * 100;
    }
    const notional = rawAmt > 0 ? rawAmt : volShares * p.close;
    cumAmt += notional;
    cumVolShares += volShares;

    const vwap = p.avgPrice != null
      ? Number(p.avgPrice)
      : (cumVolShares > 0 && cumAmt > 0 ? round(cumAmt / cumVolShares, 3) : p.close);

    return {
      t: p.t,
      open: Number(p.open ?? p.close),
      high: Number(p.high ?? p.close),
      low: Number(p.low ?? p.close),
      close: Number(p.close),
      vol: rawVol,
      vwap,
      rsi5: rsi5List[idx] ?? null,
      rsi14: rsi14List[idx] ?? null
    };
  });
}

function generateSyntheticIntraday240(symbol, prevClose, tradeDate) {
  const isoDate = `${tradeDate.slice(0, 4)}-${tradeDate.slice(4, 6)}-${tradeDate.slice(6, 8)}`;
  const seed = (symbol + tradeDate).split('').reduce((a, c) => a + c.charCodeAt(0), 0);
  const info = getBoardInfo(symbol);
  const maxSwing = (info.limitPct || 10) / 100 * 0.65;
  const upCap = prevClose * (1 + maxSwing);
  const dnCap = prevClose * (1 - maxSwing);

  const points = [];
  let price = round(prevClose * (1 + Math.sin(seed * 0.7) * 0.012), 2);
  let cumAmt = 0;
  let cumVol = 0;

  for (let i = 0; i < 240; i++) {
    const mins = i < 120 ? 571 + i : 781 + (i - 120);
    const hh = String(Math.floor(mins / 60)).padStart(2, '0');
    const mm = String(mins % 60).padStart(2, '0');
    const t = `${isoDate} ${hh}:${mm}`;

    const wave =
      Math.sin((i + seed) * 0.08) * 0.0022 +
      Math.cos((i + seed * 3) * 0.03) * 0.0014 +
      (Math.sin(i * 0.45 + seed) * 0.0012);
    const open = price;
    let next = open * (1 + wave);
    next = Math.min(upCap, Math.max(dnCap, next));
    const close = round(next, 2);
    const high = round(Math.max(open, close) * (1 + Math.abs(Math.sin(i + seed)) * 0.0018), 2);
    const low = round(Math.min(open, close) * (1 - Math.abs(Math.cos(i + seed)) * 0.0018), 2);
    const vol = Math.floor(300 + Math.abs(wave) * 180000 + (i < 15 || i > 220 ? 900 : 180));
    const amount = round(vol * 100 * close, 2);

    cumAmt += amount;
    cumVol += vol * 100;

    points.push({
      t,
      open,
      high,
      low,
      close,
      vol,
      amount,
      avgPrice: round(cumAmt / cumVol, 3)
    });
    price = close;
  }

  return points;
}

/**
 * Fetch 1-minute intraday bars for T0 session from:
 * 1) Local JSON cache (data/t0-cache/)
 * 2) Eastmoney today's trends2/get (1-minute with real VWAP avgPrice)
 * 3) Optional Python TDX service (/api/history_minute/<code>?date=YYYYMMDD)
 * 4) High-fidelity synthetic 240-bar intraday session
 */
async function loadT0IntradaySession(symbol, targetDate, fetchKlineBars) {
  ensureDirs();
  const code = symbol.slice(2);
  const t0CacheDir = getT0CacheDir();
  const cacheFile = path.join(t0CacheDir, `${symbol}_${targetDate}.json`);

  if (fs.existsSync(cacheFile)) {
    try {
      const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (Array.isArray(cached.points) && cached.points.length >= 60) {
        return { ...cached, source: `${cached.source || 'cache'}_cached` };
      }
    } catch {
      // ignore corrupt cache
    }
  }

  const cfg = readDatasourceConfig();

  // Try Python TDX historical minute endpoint if configured/available
  if (cfg.tdxSectorUrl) {
    const tdxCheck = validateServiceUrl(cfg.tdxSectorUrl, 'tdxSectorUrl');
    if (tdxCheck.ok && tdxCheck.url) {
      try {
        const tdx = await fetchJsonWithTimeout(
          `${tdxCheck.url}/api/history_minute/${code}?date=${targetDate}`,
          {
            headers: getTdxAuthHeaders(),
            redirect: 'error'
          },
          3000
        );
        if (Array.isArray(tdx.points) && tdx.points.length >= 60) {
          const payload = { points: tdx.points, tradeDate: targetDate, prevClose: null, source: 'python_tdx' };
          // 纯缓存（做T分时行情缓存），仅原子写不做滚动备份
          atomicWriteJson(cacheFile, payload, { spaces: 0, backup: false });
          return payload;
        }
      } catch {
        // continue
      }
    }
  }

  // Try Eastmoney real-time 1-min trends2 (latest trading day)
  try {
    const market = symbol.startsWith('sh') ? '1' : '0';
    const url = `https://push2his.eastmoney.com/api/qt/stock/trends2/get?fields1=f1,f2,f3,f4,f5,f6,f7,f8,f9,f10,f11,f12,f13&fields2=f51,f52,f53,f54,f55,f56,f57,f58&iscr=0&ndays=1&secid=${market}.${code}`;
    const json = await fetchJsonWithTimeout(url, {
      headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://quote.eastmoney.com/' }
    }, 3500);
    const trends = json?.data?.trends || [];
    const preClose = Number(json?.data?.preClose);
    if (trends.length >= 60) {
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
      const inferredDate = String(points[0].t || '').slice(0, 10).replace(/-/g, '') || targetDate;
      const payload = {
        points,
        tradeDate: inferredDate,
        prevClose: preClose > 0 ? preClose : null,
        source: 'eastmoney_1m'
      };
      // 纯缓存（做T分时行情缓存），仅原子写不做滚动备份
      atomicWriteJson(path.join(t0CacheDir, `${symbol}_${inferredDate}.json`), payload, { spaces: 0, backup: false });
      return payload;
    }
  } catch {
    // fallback below
  }

  // Try 5-min K-lines expanded or daily K-lines to anchor prevClose
  let basePrevClose = STOCK_MAP.get(symbol)?.basePrice || 25.0;
  try {
    const { bars } = await fetchKlineBars(symbol, '101', 60);
    if (bars && bars.length >= 2) {
      basePrevClose = bars[bars.length - 2].close;
    }
  } catch {
    // ignore
  }

  const simPoints = generateSyntheticIntraday240(symbol, basePrevClose, targetDate);
  return {
    points: simPoints,
    tradeDate: targetDate,
    prevClose: basePrevClose,
    source: 'sim_1m'
  };
}

async function drawT0Session({ mode = 'blind', symbol = '', tradeDate = '' }, { fetchKlineBars }) {
  ensureDirs();
  let targetStock = null;

  if (mode === 'custom' && symbol) {
    const norm = normalizeSymbol(symbol);
    if (norm) {
      const known = STOCK_MAP.get(norm);
      targetStock = {
        symbol: norm,
        code: norm.slice(2),
        name: known ? known.name : `股票 ${norm.slice(2)}`
      };
    } else {
      const q = symbol.trim().toLowerCase();
      const found = BLIND_STOCK_POOL.find(
        s => s.name.toLowerCase().includes(q) || s.pinyin.includes(q) || s.code === q
      );
      if (found) targetStock = found;
    }
  }

  if (!targetStock) {
    targetStock = BLIND_STOCK_POOL[Math.floor(Math.random() * BLIND_STOCK_POOL.length)];
  }

  const cleanDate = /^\d{8}$/.test(tradeDate) ? tradeDate : getBeijingYmd();
  const sessionData = await loadT0IntradaySession(targetStock.symbol, cleanDate, fetchKlineBars);

  // Prior daily candles (exclude current tradeDate)
  let priorDailyCandles = [];
  try {
    const { bars } = await fetchKlineBars(targetStock.symbol, '101', 60);
    const isoTarget = `${sessionData.tradeDate.slice(0, 4)}-${sessionData.tradeDate.slice(4, 6)}-${sessionData.tradeDate.slice(6, 8)}`;
    priorDailyCandles = (bars || []).filter(b => String(b.time).slice(0, 10) < isoTarget).slice(-35);
    if (priorDailyCandles.length === 0) priorDailyCandles = (bars || []).slice(0, -1).slice(-35);
  } catch {
    priorDailyCandles = [];
  }

  const prevClose =
    sessionData.prevClose ||
    (priorDailyCandles.length > 0 ? priorDailyCandles[priorDailyCandles.length - 1].close : null) ||
    sessionData.points[0].open;

  const indicators = buildT0SessionIndicators(sessionData.points);
  const priceLimits = calcPriceLimits(prevClose, targetStock.symbol);

  return {
    ok: true,
    sessionId: `t0_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    mode,
    symbol: targetStock.symbol,
    code: targetStock.code,
    stockName: targetStock.name,
    board: getBoardInfo(targetStock.symbol).board,
    tradeDate: sessionData.tradeDate,
    source: sessionData.source,
    prevClose: round(prevClose, 2),
    priceLimits,
    priorDailyCandles,
    points: indicators
  };
}

function listCachedT0Sessions() {
  ensureDirs();
  const files = fs.readdirSync(getT0CacheDir()).filter(f => f.endsWith('.json')).sort().reverse();
  return files.slice(0, 40).map(f => {
    const base = f.replace('.json', '');
    const [symbol, tradeDate] = base.split('_');
    const known = STOCK_MAP.get(symbol);
    return {
      symbol,
      stockName: known?.name || symbol,
      tradeDate
    };
  });
}

function readT0Records() {
  ensureDirs();
  const recordsFile = getT0RecordsFile();
  const res = readJsonSafe(recordsFile, {
    validate: Array.isArray,
    label: '做T训练战绩'
  });
  if (res.status === 'missing') {
    atomicWriteJson(recordsFile, [], { backup: false });
    return [];
  }
  if (!res.ok) {
    throw createCorruptDataError('做T训练战绩文件', res, {
      code: 'DATA_FILE_CORRUPT',
      filePath: recordsFile
    });
  }
  return res.data;
}

function writeT0Records(records) {
  ensureDirs();
  atomicWriteJson(getT0RecordsFile(), records, {
    backup: true,
    maxBackups: DEFAULT_BACKUP_KEEP
  });
}

function getT0HistorySummary() {
  const records = readT0Records();
  const totalSessions = records.length;
  const winningSessions = records.filter(r => Number(r.t0Pnl) > 0).length;
  const totalT0Pnl = records.reduce((s, r) => s + (Number(r.t0Pnl) || 0), 0);
  const totalFees = records.reduce((s, r) => s + (Number(r.totalFees) || 0), 0);
  const totalTrades = records.reduce((s, r) => s + (Number(r.tradeCount) || 0), 0);
  const avgT0ReturnPct = totalSessions > 0
    ? records.reduce((s, r) => s + (Number(r.t0ReturnPct) || 0), 0) / totalSessions
    : 0;

  return {
    summary: {
      totalSessions,
      winningSessions,
      winRate: totalSessions > 0 ? round((winningSessions / totalSessions) * 100, 2) : 0,
      totalT0Pnl: round(totalT0Pnl, 2),
      totalFees: round(totalFees, 2),
      totalTrades,
      avgT0ReturnPct: round(avgT0ReturnPct, 2)
    },
    records: [...records].reverse()
  };
}

function saveT0Record(body) {
  const records = readT0Records();
  const existingIdx = records.findIndex(r => body.sessionId && r.sessionId === body.sessionId);
  if (existingIdx !== -1) {
    records[existingIdx] = { ...records[existingIdx], ...body, updatedAt: new Date().toISOString() };
    writeT0Records(records);
    return records[existingIdx];
  }
  const rec = {
    id: `rec_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    createdAt: new Date().toISOString(),
    ...body
  };
  records.push(rec);
  writeT0Records(records);
  return rec;
}

function deleteT0Record(id) {
  const records = readT0Records();
  const next = records.filter(r => r.id !== id);
  if (next.length === records.length) return false;
  writeT0Records(next);
  return true;
}

function clearT0Records() {
  writeT0Records([]);
}

module.exports = {
  drawT0Session,
  listCachedT0Sessions,
  getT0HistorySummary,
  saveT0Record,
  deleteT0Record,
  clearT0Records
};
