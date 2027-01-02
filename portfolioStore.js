const path = require('path');
const {
  DEFAULT_BACKUP_KEEP,
  DataSafetyError,
  resolveDataDir,
  isPlainObject,
  backupFile,
  atomicWriteJson,
  readJsonSafe,
  createCorruptDataError,
  assertResetConfirmed
} = require('./dataSafety');

const DEFAULT_DATA_DIR = path.join(__dirname, 'data');

function getDataDir(options = {}) {
  if (options && typeof options.dataDir === 'string' && options.dataDir.trim()) {
    return path.resolve(options.dataDir.trim());
  }
  return resolveDataDir(DEFAULT_DATA_DIR);
}

function getPortfolioFile(options = {}) {
  if (options && typeof options.filePath === 'string' && options.filePath.trim()) {
    return path.resolve(options.filePath.trim());
  }
  return path.join(getDataDir(options), 'portfolio.json');
}

function getDefaultPortfolio() {
  const now = new Date().toISOString();
  const defaultHoldings = [
    { symbol: 'sh600519', code: '600519', name: '贵州茅台', shares: 100, avgCost: 1492.00 },
    { symbol: 'sz300750', code: '300750', name: '宁德时代', shares: 400, avgCost: 236.50 },
    { symbol: 'sh600036', code: '600036', name: '招商银行', shares: 2500, avgCost: 36.80 },
    { symbol: 'sh688981', code: '688981', name: '中芯国际', shares: 600, avgCost: 88.40 }
  ];
  const defaultTrades = [
    {
      id: 'tr-init-1',
      time: '2026-11-20 10:15:00',
      symbol: 'sh600519',
      name: '贵州茅台',
      side: 'BUY',
      shares: 100,
      price: 1492.00,
      amount: 149200.00,
      note: '核心消费龙头建仓'
    },
    {
      id: 'tr-init-2',
      time: '2026-11-21 14:05:00',
      symbol: 'sz300750',
      name: '宁德时代',
      side: 'BUY',
      shares: 400,
      price: 236.50,
      amount: 94600.00,
      note: '新能源电池配置'
    },
    {
      id: 'tr-init-3',
      time: '2026-11-24 09:42:00',
      symbol: 'sh600036',
      name: '招商银行',
      side: 'BUY',
      shares: 2500,
      price: 36.80,
      amount: 92000.00,
      note: '高股息银行底仓'
    },
    {
      id: 'tr-init-4',
      time: '2026-11-25 13:20:00',
      symbol: 'sh688981',
      name: '中芯国际',
      side: 'BUY',
      shares: 600,
      price: 88.40,
      amount: 53040.00,
      note: '半导体国产替代'
    }
  ];

  return {
    activePortfolioId: 'pf-default',
    portfolios: [
      {
        id: 'pf-default',
        name: '主账户',
        cash: 150000,
        holdings: defaultHoldings,
        trades: defaultTrades,
        createdAt: now,
        updatedAt: now
      }
    ],
    watchlist: ['sh600519', 'sz300750', 'sh600036', 'sh688981', 'sz002594', 'sh688256', 'sz300059'],
    alerts: [
      {
        id: 'alert-demo-1',
        symbol: 'sh600519',
        name: '贵州茅台',
        type: 'price_above',
        threshold: 1560,
        enabled: true,
        triggeredAt: null,
        createdAt: now
      },
      {
        id: 'alert-demo-2',
        symbol: 'sz300750',
        name: '宁德时代',
        type: 'pct_above',
        threshold: 3.0,
        enabled: true,
        triggeredAt: null,
        createdAt: now
      }
    ],
    dynamicStops: [],
    dynamicStopOptOut: [],
    alertHistory: []
  };
}

function validatePortfolioShape(raw) {
  if (!isPlainObject(raw)) {
    return { ok: false, reason: '持仓文件根节点必须为对象' };
  }
  if (raw.portfolios !== undefined) {
    if (!Array.isArray(raw.portfolios) || raw.portfolios.length === 0) {
      return { ok: false, reason: 'portfolios 必须为非空数组' };
    }
    if (!raw.portfolios.every(p => isPlainObject(p))) {
      return { ok: false, reason: 'portfolios 内每项必须为对象' };
    }
    return { ok: true };
  }
  // Compatible with legacy single-portfolio shape
  if (!Array.isArray(raw.holdings)) {
    return { ok: false, reason: '持仓文件缺少有效的 portfolios 或 holdings 数组' };
  }
  if (raw.trades !== undefined && !Array.isArray(raw.trades)) {
    return { ok: false, reason: 'trades 字段必须为数组' };
  }
  return { ok: true };
}

function normalizeStoreShape(raw) {
  const now = new Date().toISOString();
  const check = validatePortfolioShape(raw);
  if (!check.ok) {
    throw new DataSafetyError(`持仓数据结构非法：${check.reason}`, {
      code: 'PORTFOLIO_DATA_CORRUPT',
      statusCode: 500,
      reason: check.reason,
      dataCorrupt: true
    });
  }

  let portfolios = Array.isArray(raw.portfolios) && raw.portfolios.length > 0
    ? raw.portfolios.map(p => ({
        id: String(p.id || `pf-${Date.now()}`),
        name: String(p.name || '未命名组合').trim().slice(0, 40),
        cash: Number(p.cash) || 0,
        holdings: Array.isArray(p.holdings) ? p.holdings : [],
        trades: Array.isArray(p.trades) ? p.trades : [],
        createdAt: p.createdAt || now,
        updatedAt: p.updatedAt || now
      }))
    : [
        {
          id: 'pf-default',
          name: '主账户',
          cash: Number(raw.cash) || 0,
          holdings: Array.isArray(raw.holdings) ? raw.holdings : [],
          trades: Array.isArray(raw.trades) ? raw.trades : [],
          createdAt: now,
          updatedAt: now
        }
      ];

  let activeId = raw.activePortfolioId;
  if (!activeId || !portfolios.some(p => p.id === activeId)) {
    activeId = portfolios[0].id;
  }

  return {
    activePortfolioId: activeId,
    portfolios,
    watchlist: Array.isArray(raw.watchlist) ? raw.watchlist : [],
    alerts: Array.isArray(raw.alerts) ? raw.alerts : [],
    dynamicStops: Array.isArray(raw.dynamicStops) ? raw.dynamicStops : [],
    dynamicStopOptOut: Array.isArray(raw.dynamicStopOptOut)
      ? [...new Set(raw.dynamicStopOptOut.map(s => String(s || '').trim().toLowerCase()).filter(Boolean))]
      : [],
    alertHistory: Array.isArray(raw.alertHistory) ? raw.alertHistory : []
  };
}

function buildPortfolioView(store) {
  const active = store.portfolios.find(p => p.id === store.activePortfolioId) || store.portfolios[0];
  return {
    activePortfolioId: active.id,
    activePortfolioName: active.name,
    portfolios: store.portfolios.map(p => ({
      id: p.id,
      name: p.name,
      cash: p.cash,
      holdingsCount: (p.holdings || []).length,
      tradesCount: (p.trades || []).length,
      holdings: p.holdings,
      trades: p.trades,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt
    })),
    cash: active.cash,
    holdings: active.holdings,
    trades: active.trades,
    watchlist: store.watchlist,
    alerts: store.alerts,
    dynamicStops: store.dynamicStops || [],
    dynamicStopOptOut: store.dynamicStopOptOut || [],
    alertHistory: store.alertHistory
  };
}

function readRawStore(options = {}) {
  const portfolioFile = getPortfolioFile(options);
  const res = readJsonSafe(portfolioFile, {
    validate: validatePortfolioShape,
    label: '持仓数据'
  });

  if (res.status === 'missing') {
    const def = getDefaultPortfolio();
    atomicWriteJson(portfolioFile, def, { backup: false });
    return def;
  }

  if (!res.ok) {
    throw createCorruptDataError('持仓数据文件', res, {
      code: 'PORTFOLIO_DATA_CORRUPT',
      filePath: portfolioFile,
      extraNote: '绝不回退演示数据，请检查隔离文件、从备份手动恢复，或执行带 confirm:true 的重置'
    });
  }

  return normalizeStoreShape(res.data);
}

function writeRawStore(store, options = {}) {
  const portfolioFile = getPortfolioFile(options);
  atomicWriteJson(portfolioFile, store, {
    backup: true,
    maxBackups: DEFAULT_BACKUP_KEEP
  });
}

function readPortfolio(options = {}) {
  return buildPortfolioView(readRawStore(options));
}

function writePortfolio(payload, options = {}) {
  const store = readRawStore(options);
  const targetId = payload.activePortfolioId && store.portfolios.some(p => p.id === payload.activePortfolioId)
    ? payload.activePortfolioId
    : store.activePortfolioId;

  store.activePortfolioId = targetId;
  const active = store.portfolios.find(p => p.id === targetId) || store.portfolios[0];

  const isLegacyFullDump = !payload._explicit && Array.isArray(payload.holdings) && Array.isArray(payload.alerts) && Array.isArray(payload.watchlist);

  if (!isLegacyFullDump) {
    if (payload.cash !== undefined) active.cash = Math.max(0, Number(payload.cash) || 0);
    if (Array.isArray(payload.holdings)) active.holdings = payload.holdings;
    if (Array.isArray(payload.trades)) active.trades = payload.trades;
    if (Array.isArray(payload.watchlist)) store.watchlist = payload.watchlist;
  }
  active.updatedAt = new Date().toISOString();

  if (Array.isArray(payload.alerts)) store.alerts = payload.alerts;
  if (Array.isArray(payload.dynamicStops)) store.dynamicStops = payload.dynamicStops;
  if (Array.isArray(payload.dynamicStopOptOut)) {
    store.dynamicStopOptOut = [...new Set(payload.dynamicStopOptOut.map(s => String(s || '').trim().toLowerCase()).filter(Boolean))];
  }
  if (Array.isArray(payload.alertHistory)) store.alertHistory = payload.alertHistory;

  writeRawStore(store, options);
  return buildPortfolioView(store);
}

function resetPortfolioWithBackup(options = {}) {
  assertResetConfirmed(options, '持仓组合');
  const portfolioFile = getPortfolioFile(options);
  const backupRes = backupFile(portfolioFile, { maxBackups: DEFAULT_BACKUP_KEEP });
  const def = getDefaultPortfolio();
  atomicWriteJson(portfolioFile, def, { backup: false });
  return {
    portfolio: buildPortfolioView(def),
    backupPath: backupRes?.backupPath || null
  };
}

function resetPortfolio(options = {}) {
  return resetPortfolioWithBackup(options).portfolio;
}

function listPortfolios(options = {}) {
  const store = readRawStore(options);
  return {
    activePortfolioId: store.activePortfolioId,
    portfolios: store.portfolios
  };
}

function createPortfolio({ name, cash = 100000 }, options = {}) {
  const store = readRawStore(options);
  const now = new Date().toISOString();
  const cleanName = String(name || '').trim().slice(0, 40) || `组合 ${store.portfolios.length + 1}`;
  const id = `pf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
  const item = {
    id,
    name: cleanName,
    cash: Math.max(0, Number(cash) || 0),
    holdings: [],
    trades: [],
    createdAt: now,
    updatedAt: now
  };
  store.portfolios.push(item);
  store.activePortfolioId = id;
  writeRawStore(store, options);
  return buildPortfolioView(store);
}

function renamePortfolio(id, name, options = {}) {
  const store = readRawStore(options);
  const pf = store.portfolios.find(p => p.id === id);
  if (!pf) return null;
  const cleanName = String(name || '').trim().slice(0, 40);
  if (cleanName) {
    pf.name = cleanName;
    pf.updatedAt = new Date().toISOString();
    writeRawStore(store, options);
  }
  return buildPortfolioView(store);
}

function activatePortfolio(id, options = {}) {
  const store = readRawStore(options);
  if (!store.portfolios.some(p => p.id === id)) return null;
  store.activePortfolioId = id;
  writeRawStore(store, options);
  return buildPortfolioView(store);
}

function deletePortfolio(id, options = {}) {
  const store = readRawStore(options);
  if (store.portfolios.length <= 1) {
    return { error: '至少保留一个投资组合' };
  }
  const next = store.portfolios.filter(p => p.id !== id);
  if (next.length === store.portfolios.length) return { error: '组合不存在' };
  store.portfolios = next;
  if (store.activePortfolioId === id) {
    store.activePortfolioId = next[0].id;
  }
  writeRawStore(store, options);
  return { view: buildPortfolioView(store) };
}

module.exports = {
  getDataDir,
  getPortfolioFile,
  validatePortfolioShape,
  getDefaultPortfolio,
  readRawStore,
  readPortfolio,
  writePortfolio,
  resetPortfolio,
  resetPortfolioWithBackup,
  listPortfolios,
  createPortfolio,
  renamePortfolio,
  activatePortfolio,
  deletePortfolio
};
