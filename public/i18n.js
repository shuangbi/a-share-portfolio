/**
 * Lightweight Bilingual (ZH / EN) i18n module for A-Share Portfolio Monitor.
 */

const STORAGE_KEY = 'ashare_lang';

const DICT = {
  zh: {
    'app.title': 'A股智投',
    'app.subtitle': 'Portfolio & Price Monitor',
    'toolbar.portfolio': '组合',
    'toolbar.manage': '⚙ 管理',
    'toolbar.refresh': '刷新',
    'toolbar.refreshNow': '↻ 刷新',
    'toolbar.datasource': '📡 数据源',
    'toolbar.addTrade': '+ 记一笔交易',
    'kpi.totalAssets': '总资产 (CNY)',
    'kpi.marketValue': '持仓总市值',
    'kpi.dayPnl': '当日参考盈亏',
    'kpi.totalPnl': '累计浮动盈亏',
    'tab.holdings': '持仓',
    'tab.quote': '行情',
    'tab.watchlist': '自选监控',
    'tab.trades': '交易',
    'tab.screeners': '选股',
    'tab.digest': '简报',
    'tab.heatmap': '热力图',
    'tab.strategies': '分时策略',
    'tab.t0': '做T训练',
    'tab.etfvol': '指数/ETF',
    'tab.macro': '全球异动',
    'panel.allocation': '资产配置占比',
    'panel.alerts': '价格预警与通知',
    'panel.macroSide': '🌍 全球异动速递',
    'col.stock': '股票 / 代码',
    'col.shares': '持仓股数',
    'col.cost': '成本价',
    'col.price': '现价',
    'col.dayChange': '今日涨跌',
    'col.mktVal': '持仓市值',
    'col.weight': '仓位',
    'col.pnl': '浮动盈亏',
    'col.holdDays': '持仓时间',
    'col.actions': '操作',
    'alert.priceAbove': '价格 ≥ (元)',
    'alert.priceBelow': '价格 ≤ (元)',
    'alert.pctAbove': '日涨幅 ≥ (%)',
    'alert.pctBelow': '日跌幅 ≤ (-%)',
    'alert.threshold': '阈值',
    'alert.add': '+ 添加监控预警',
    'alert.rules': '监控规则',
    'alert.history': '触发记录',
    'common.clear': '清空',
    'modal.manageTitle': '组合与偏好管理',
    'modal.existingPortfolios': '已有组合列表',
    'modal.prefsTitle': '显示、通知与测试偏好',
    'pref.desktopNotify': '🖥 桌面通知',
    'pref.lang': '🌐 语言: 中文'
  },
  en: {
    'app.title': 'A-Share Pro',
    'app.subtitle': 'Portfolio & Price Monitor',
    'toolbar.portfolio': 'Portfolio',
    'toolbar.manage': '⚙ Manage',
    'toolbar.refresh': 'Refresh',
    'toolbar.refreshNow': '↻ Refresh',
    'toolbar.datasource': '📡 Feeds',
    'toolbar.addTrade': '+ Log Trade',
    'kpi.totalAssets': 'Total Assets (CNY)',
    'kpi.marketValue': 'Market Value',
    'kpi.dayPnl': "Day's P&L",
    'kpi.totalPnl': 'Unrealized P&L',
    'tab.holdings': 'Hold',
    'tab.quote': 'Quote',
    'tab.watchlist': 'Watchlist',
    'tab.trades': 'Trades',
    'tab.screeners': 'Screener',
    'tab.digest': 'Digest',
    'tab.heatmap': 'Heatmap',
    'tab.strategies': 'Strategies',
    'tab.t0': 'T+0',
    'tab.etfvol': 'Index/ETF',
    'tab.macro': 'Global Macro',
    'panel.allocation': 'Asset Allocation',
    'panel.alerts': 'Price Alerts & Notifications',
    'panel.macroSide': '🌍 Global Macro Feed',
    'col.stock': 'Stock / Code',
    'col.shares': 'Shares',
    'col.cost': 'Avg Cost',
    'col.price': 'Price',
    'col.dayChange': 'Day Chg',
    'col.mktVal': 'Market Val',
    'col.weight': 'Weight',
    'col.pnl': 'Unrealized P&L',
    'col.holdDays': 'Held',
    'col.actions': 'Actions',
    'alert.priceAbove': 'Price ≥ (CNY)',
    'alert.priceBelow': 'Price ≤ (CNY)',
    'alert.pctAbove': 'Day Gain ≥ (%)',
    'alert.pctBelow': 'Day Drop ≤ (-%)',
    'alert.threshold': 'Threshold',
    'alert.add': '+ Add Price Alert',
    'alert.rules': 'Active Rules',
    'alert.history': 'Triggered Log',
    'common.clear': 'Clear',
    'modal.manageTitle': 'Portfolio & Preferences',
    'modal.existingPortfolios': 'Portfolios',
    'modal.prefsTitle': 'Display, Alerts & Testing Preferences',
    'pref.desktopNotify': '🖥 Desktop Alerts',
    'pref.lang': '🌐 Language: EN'
  }
};

export function getLang() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    return saved === 'en' ? 'en' : 'zh';
  } catch {
    return 'zh';
  }
}

export function setLang(lang) {
  const next = lang === 'en' ? 'en' : 'zh';
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // ignore
  }
  applyI18n(next);
  return next;
}

export function t(key, lang = getLang()) {
  return DICT[lang]?.[key] ?? DICT.zh[key] ?? key;
}

function setTabPrefix(tabName, label) {
  const btn = document.querySelector(`.tab-btn[data-tab="${tabName}"]`);
  if (!btn) return;
  const span = btn.querySelector('span');
  if (!span) {
    btn.textContent = label;
    return;
  }
  // Replace leading text node while preserving the count <span>
  const firstNode = btn.firstChild;
  if (firstNode && firstNode.nodeType === Node.TEXT_NODE) {
    firstNode.nodeValue = `${label} (`;
  }
}

export function applyI18n(lang = getLang()) {
  const d = DICT[lang] || DICT.zh;
  document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN';

  document.querySelectorAll('[data-i18n]').forEach(el => {
    const key = el.dataset.i18n;
    if (d[key]) el.textContent = d[key];
  });
  document.querySelectorAll('[data-i18n-placeholder]').forEach(el => {
    const key = el.dataset.i18nPlaceholder;
    if (d[key]) el.placeholder = d[key];
  });

  // Header & Toolbar
  const setTxt = (sel, key) => {
    const el = document.querySelector(sel);
    if (el && d[key]) el.textContent = d[key];
  };
  setTxt('.brand h1', 'app.title');
  setTxt('label[for="portfolio-select"]', 'toolbar.portfolio');
  setTxt('#btn-manage-portfolios', 'toolbar.manage');
  setTxt('label[for="poll-interval"]', 'toolbar.refresh');
  setTxt('#btn-refresh-now', 'toolbar.refreshNow');
  setTxt('#btn-datasource-modal', 'toolbar.datasource');
  setTxt('#btn-open-trade', 'toolbar.addTrade');

  // KPI labels
  setTxt('#kpi-card-assets .kpi-label', 'kpi.totalAssets');
  setTxt('#kpi-card-market-value .kpi-label', 'kpi.marketValue');
  const kpiLabels = document.querySelectorAll('#kpi-grid .kpi-card .kpi-label');
  if (kpiLabels[2]) kpiLabels[2].textContent = d['kpi.dayPnl'];
  if (kpiLabels[3]) kpiLabels[3].textContent = d['kpi.totalPnl'];

  // Main Tabs
  setTabPrefix('holdings', d['tab.holdings']);
  setTabPrefix('quote', d['tab.quote']);
  setTabPrefix('watchlist', d['tab.watchlist']);
  setTabPrefix('trades', d['tab.trades']);
  setTabPrefix('screeners', d['tab.screeners']);
  setTabPrefix('digest', d['tab.digest']);
  setTabPrefix('heatmap', d['tab.heatmap']);
  setTabPrefix('strategies', d['tab.strategies']);
  setTabPrefix('t0', d['tab.t0']);
  setTabPrefix('etfvol', d['tab.etfvol']);
  setTabPrefix('macro', d['tab.macro']);

  // Right sidebar
  setTxt('#side-macro-panel .panel-title', 'panel.macroSide');

  // Manage Modal
  setTxt('#portfolio-modal .modal-header h3', 'modal.manageTitle');
  const subTitles = document.querySelectorAll('#portfolio-modal .sub-section-title');
  if (subTitles[0]) subTitles[0].textContent = d['modal.existingPortfolios'];
  if (subTitles[1]) subTitles[1].textContent = d['modal.prefsTitle'];
  setTxt('#btn-desktop-notify', 'pref.desktopNotify');
  setTxt('#btn-lang-toggle', 'pref.lang');
}
