import { initScreenerAndDigest } from './screenerDigest.js';
import { initSectorHeatmap } from './sectorHeatmap.js';
import { initStrategiesView } from './strategiesView.js';
import { initT0Trainer } from './t0Trainer.js';
import { initMacroMonitor } from './macroMonitor.js';
import { initCorrelationMatrix } from './correlationMatrix.js';
import { initLeadLagExposure } from './leadLagExposure.js';
import { initEtfVolumeMonitor } from './etfMonitor.js';
import { initLimitUpView } from './limitUpView.js';
import { initPortfolioRisk } from './portfolioRisk.js';
import { initRegimeThermometer } from './regimeThermometer.js';
import { initIntradayMicro } from './intradayMicro.js';
import { getLang, setLang, applyI18n } from './i18n.js';
import { renderIntradayChartPro, renderKlineChartPro } from './chartPro.js';

// Attach API_AUTH_TOKEN automatically to same-origin /api/* calls when configured
(function installApiTokenFetchWrapper() {
  const nativeFetch = window.fetch.bind(window);
  let promptPromise = null;

  function readStoredApiToken() {
    try {
      return (sessionStorage.getItem('ashare_api_token') || localStorage.getItem('ashare_api_token') || '').trim();
    } catch {
      return '';
    }
  }

  function storeApiToken(token) {
    try {
      if (token) sessionStorage.setItem('ashare_api_token', token);
      else sessionStorage.removeItem('ashare_api_token');
    } catch {
      // ignore storage errors
    }
  }

  function isSameOriginApi(input) {
    try {
      const raw = typeof input === 'string' ? input : (input instanceof URL ? input.href : input?.url);
      if (!raw) return false;
      const u = new URL(raw, window.location.origin);
      return u.origin === window.location.origin && u.pathname.startsWith('/api/');
    } catch {
      return false;
    }
  }

  function withTokenHeaders(input, init, token) {
    const headers = new Headers(init?.headers || (input instanceof Request ? input.headers : undefined));
    if (token && !headers.has('X-API-Token') && !headers.has('Authorization')) {
      headers.set('X-API-Token', token);
    }
    return { ...init, headers };
  }

  async function requestApiToken() {
    if (!promptPromise) {
      promptPromise = Promise.resolve().then(() => {
        const entered = window.prompt('后端已启用 API_AUTH_TOKEN 鉴权，请输入访问令牌（仅保存在当前标签页 sessionStorage）：', '');
        const clean = String(entered || '').trim();
        if (clean) storeApiToken(clean);
        return clean;
      }).finally(() => {
        promptPromise = null;
      });
    }
    return promptPromise;
  }

  window.fetch = async (input, init = undefined) => {
    if (!isSameOriginApi(input)) return nativeFetch(input, init);
    const token = readStoredApiToken();
    const res = await nativeFetch(input, token ? withTokenHeaders(input, init, token) : init);
    if (res.status !== 401) return res;
    const retryToken = await requestApiToken();
    if (!retryToken) return res;
    return nativeFetch(input, withTokenHeaders(input, init, retryToken));
  };
})();

const INDICES = ['sh000001', 'sz399001', 'sz399006', 'sh000688'];
const DONUT_COLORS = ['#3b82f6', '#ef4444', '#f59e0b', '#10b981', '#8b5cf6', '#ec4899', '#06b6d4', '#64748b'];

const state = {
  portfolio: {
    cash: 0,
    holdings: [],
    watchlist: [],
    alerts: [],
    dynamicStops: [],
    dynamicStopOptOut: [],
    alertHistory: [],
    trades: []
  },
  quotes: {},
  quotesSourceErrorSummary: '',
  marketMedianError: '',
  macroQuotes: {},
  macroSourceErrorSummary: '',
  macroFetchedAt: 0,
  indexSparklines: {},
  indexSparkFetchedAt: 0,
  prevPrices: {},
  klines: {},
  signals: {},
  signalPeriod: '15',
  autoSignalNotify: true,
  toastAutoDismissSec: Number(localStorage.getItem('toastAutoDismissSec') ?? 60),
  lastNotifiedSignal: {},
  lastNotifiedRisk: {},
  klineModalSymbol: null,
  pollMs: 3000,
  pollTimer: null,
  simMode: false,
  soundEnabled: true,
  colorScheme: 'cn', // 'cn' (红涨绿跌) | 'intl' (绿涨红跌)
  showTotalMarketValue: true,
  tradeSide: 'BUY',
  tradeResolvedSymbol: null,
  tradeFilterText: '',
  tradeFilterMatchedSymbols: null,
  resonanceMap: new Map()
};

let screenerDigestApi = null;
let portfolioRiskApi = null;

function applyMarketValueVisibility(showMv) {
  state.showTotalMarketValue = Boolean(showMv);
  document.body.classList.toggle('hide-mv', !state.showTotalMarketValue);

  const btn = document.getElementById('btn-privacy-toggle');
  if (btn) {
    btn.textContent = state.showTotalMarketValue ? '👁 市值: 显' : '🙈 市值: 隐';
    btn.classList.toggle('active', !state.showTotalMarketValue);
  }

  document.getElementById('kpi-card-assets')?.classList.toggle('hidden', !state.showTotalMarketValue);
  document.getElementById('kpi-card-market-value')?.classList.toggle('hidden', !state.showTotalMarketValue);
  document.getElementById('kpi-grid')?.classList.toggle('compact-kpi', !state.showTotalMarketValue);
  portfolioRiskApi?.syncVisibility();
}

// --- Formatting & Helpers ---
function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isFiniteNum(val) {
  return val !== null && val !== undefined && val !== '' && Number.isFinite(Number(val));
}

function fmtMoney(val, showSign = false) {
  if (!isFiniteNum(val)) return '—';
  const num = Number(val);
  const abs = Math.abs(num).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (showSign) {
    if (num > 0) return `+¥${abs}`;
    if (num < 0) return `-¥${abs}`;
  }
  return num < 0 ? `-¥${abs}` : `¥${abs}`;
}

function fmtNum(val, digits = 2, fallback = '—') {
  return isFiniteNum(val) ? Number(val).toFixed(digits) : fallback;
}

function fmtPct(val, showSign = true) {
  if (!isFiniteNum(val)) return '—';
  const num = Number(val);
  const sign = showSign && num > 0 ? '+' : '';
  return `${sign}${num.toFixed(2)}%`;
}

function dirClass(val) {
  if (!isFiniteNum(val)) return 'flat';
  const n = Number(val);
  if (n > 0) return 'up';
  if (n < 0) return 'down';
  return 'flat';
}

function normalizeCodeInput(raw) {
  const clean = (raw || '').trim().toLowerCase().replace(/\.(sh|sz|bj)$/i, '');
  if (/^(sh|sz|bj)\d{6}$/.test(clean)) return clean;
  const m = clean.match(/(\d{6})/);
  if (!m) return null;
  const code = m[1];
  if (code.startsWith('6') || code.startsWith('9')) return `sh${code}`;
  if (code.startsWith('0') || code.startsWith('3') || code.startsWith('2')) return `sz${code}`;
  if (code.startsWith('8') || code.startsWith('4') || code.startsWith('92')) return `bj${code}`;
  return `sh${code}`;
}

function getAllTrackedSymbols() {
  const set = new Set(INDICES);
  for (const h of state.portfolio.holdings) set.add(h.symbol);
  for (const w of state.portfolio.watchlist) set.add(w);
  for (const a of state.portfolio.alerts) set.add(a.symbol);
  return [...set];
}

// --- Beijing Clock & A-Share Market Status ---
let marketSessionCache = null; // { dateStr, isTradingDay, holidayName }
let marketSessionFetchInFlight = false;

async function refreshMarketSessionCache() {
  if (marketSessionFetchInFlight) return;
  marketSessionFetchInFlight = true;
  try {
    const res = await fetch(`/api/market/session?_t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    if (data && typeof data.dateStr === 'string' && typeof data.isTradingDay === 'boolean') {
      marketSessionCache = {
        dateStr: data.dateStr,
        isTradingDay: data.isTradingDay,
        holidayName: data.holidayName || null
      };
    }
  } catch {
    // Fallback to weekend rule when /api/market/session is unreachable
  } finally {
    marketSessionFetchInFlight = false;
  }
}

function updateMarketClock() {
  const now = new Date();
  const bjStr = now.toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
  document.getElementById('beijing-clock').textContent = `北京时间 ${bjStr}`;

  const bjParts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(now);

  const partMap = Object.fromEntries(bjParts.map(p => [p.type, p.value]));
  const todayStr = `${partMap.year}-${partMap.month}-${partMap.day}`;
  const hourVal = partMap.hour === '24' ? 0 : Number(partMap.hour);
  const isWeekend = partMap.weekday === 'Sat' || partMap.weekday === 'Sun';
  const mins = hourVal * 60 + Number(partMap.minute);

  const hasFreshSession = Boolean(marketSessionCache && marketSessionCache.dateStr === todayStr);
  const badge = document.getElementById('market-status-badge');
  if (hasFreshSession && !marketSessionCache.isTradingDay) {
    badge.textContent = marketSessionCache.holidayName
      ? `休市（${marketSessionCache.holidayName}）`
      : '休市 (周末)';
    badge.className = 'badge badge-neutral';
  } else if (!hasFreshSession && isWeekend) {
    badge.textContent = '休市 (周末)';
    badge.className = 'badge badge-neutral';
  } else if (mins < 555) {
    badge.textContent = '盘前准备';
    badge.className = 'badge badge-neutral';
  } else if (mins >= 555 && mins < 560) {
    badge.textContent = '集合竞价 (可撤单)';
    badge.className = 'badge badge-info';
  } else if (mins >= 560 && mins < 565) {
    badge.textContent = '集合竞价 (不可撤)';
    badge.className = 'badge badge-info';
  } else if (mins >= 565 && mins < 570) {
    badge.textContent = '撮合待开盘';
    badge.className = 'badge badge-info';
  } else if (mins >= 570 && mins < 690) {
    badge.textContent = '盘中交易 (早盘)';
    badge.className = 'badge badge-live';
  } else if (mins >= 690 && mins < 780) {
    badge.textContent = '午间休市';
    badge.className = 'badge badge-sim';
  } else if (mins >= 780 && mins < 897) {
    badge.textContent = '盘中交易 (午盘)';
    badge.className = 'badge badge-live';
  } else if (mins >= 897 && mins < 900) {
    badge.textContent = '尾盘集合竞价';
    badge.className = 'badge badge-info';
  } else {
    badge.textContent = '已收盘';
    badge.className = 'badge badge-neutral';
  }
}

// --- Audio & Notifications ---
let sharedAudioCtx = null;

function playAlertChime() {
  if (!state.soundEnabled) return;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
      sharedAudioCtx = new AudioCtx();
    }
    const ctx = sharedAudioCtx;
    if (ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }
    const now = ctx.currentTime;
    [880, 1174.66].forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + idx * 0.12);
      gain.gain.setValueAtTime(0.001, now + idx * 0.12);
      gain.gain.exponentialRampToValueAtTime(0.14, now + idx * 0.12 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.12 + 0.28);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.12);
      osc.stop(now + idx * 0.12 + 0.3);
    });
  } catch {
    // Ignore audio context restriction
  }
}

let toastCollapsed = false;
const TOAST_MAX_VISIBLE = 5;
const TOAST_DEDUP_WINDOW_MS = 10000;

function syncToastStackBar() {
  const container = document.getElementById('toast-container');
  if (!container) return;
  const toasts = [...container.querySelectorAll('.toast')].filter(t => t.dataset.dismissing !== '1');
  let bar = document.getElementById('toast-stack-bar');

  if (toasts.length < 2) {
    if (bar) bar.remove();
    toastCollapsed = false;
    container.classList.remove('collapsed');
    return;
  }

  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'toast-stack-bar';
    bar.className = 'toast-stack-bar';
    bar.innerHTML = `
      <span class="toast-stack-count"></span>
      <div class="btn-row">
        <button type="button" class="btn btn-ghost btn-xs" id="btn-toast-collapse"></button>
        <button type="button" class="btn btn-danger-ghost btn-xs" id="btn-toast-clear-all">全部关闭</button>
      </div>
    `;
    bar.querySelector('#btn-toast-collapse').addEventListener('click', () => {
      toastCollapsed = !toastCollapsed;
      syncToastStackBar();
    });
    bar.querySelector('#btn-toast-clear-all').addEventListener('click', () => {
      container.querySelectorAll('.toast').forEach(t => {
        t._cancelAuto?.();
        t.remove();
      });
      toastCollapsed = false;
      syncToastStackBar();
    });
    container.prepend(bar);
  }

  container.classList.toggle('collapsed', toastCollapsed);
  bar.querySelector('.toast-stack-count').textContent = `🔔 ${toasts.length} 条提醒`;
  bar.querySelector('#btn-toast-collapse').textContent = toastCollapsed ? `展开 (${toasts.length})` : '全部折叠';
}

function showToast(title, message, isAlert = false, onClick = null) {
  const container = document.getElementById('toast-container');
  if (!container) return;

  const nowTs = Date.now();
  const dedupKey = `${isAlert ? '1' : '0'}|${String(title ?? '')}|${String(message ?? '')}`;
  const existing = [...container.querySelectorAll('.toast')].find(
    t => t.dataset.dismissing !== '1'
      && t.dataset.dedupKey === dedupKey
      && (nowTs - Number(t.dataset.lastAt || 0)) <= TOAST_DEDUP_WINDOW_MS
  );
  if (existing) {
    const nextCount = (Number(existing.dataset.count) || 1) + 1;
    existing.dataset.count = String(nextCount);
    existing.dataset.lastAt = String(nowTs);
    if (typeof onClick === 'function') {
      existing._onClick = onClick;
      existing.style.cursor = 'pointer';
    }
    const titleEl = existing.querySelector('.toast-title');
    if (titleEl) {
      let badge = titleEl.querySelector('.toast-repeat-badge');
      if (!badge) {
        badge = document.createElement('span');
        badge.className = 'toast-repeat-badge';
        titleEl.appendChild(badge);
      }
      badge.textContent = `×${nextCount}`;
    }
    existing._rescheduleAuto?.();
    syncToastStackBar();
    return;
  }

  const el = document.createElement('div');
  el.className = `toast ${isAlert ? 'alert-toast' : ''}`;
  el.dataset.dedupKey = dedupKey;
  el.dataset.count = '1';
  el.dataset.lastAt = String(nowTs);
  el._onClick = typeof onClick === 'function' ? onClick : null;
  if (el._onClick) {
    el.style.cursor = 'pointer';
  }
  const head = document.createElement('div');
  head.className = 'toast-head';
  const titleEl = document.createElement('div');
  titleEl.className = 'toast-title';
  titleEl.textContent = String(title ?? '');
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'toast-close';
  closeBtn.title = '关闭';
  closeBtn.textContent = '×';
  head.append(titleEl, closeBtn);

  const msgEl = document.createElement('div');
  msgEl.className = 'toast-msg';
  msgEl.textContent = String(message ?? '');

  el.append(head, msgEl);
  let autoTimer = null;
  const cancelAuto = () => {
    if (autoTimer) {
      clearTimeout(autoTimer);
      autoTimer = null;
    }
  };
  const dismiss = () => {
    if (el.dataset.dismissing === '1') return;
    el.dataset.dismissing = '1';
    cancelAuto();
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.2s ease';
    setTimeout(() => {
      el.remove();
      syncToastStackBar();
    }, 220);
  };
  const getAutoMs = () => {
    if (!isAlert) return 4500;
    const sec = Number(state.toastAutoDismissSec);
    return Number.isFinite(sec) && sec > 0 ? sec * 1000 : 0;
  };
  const scheduleAuto = () => {
    cancelAuto();
    const ms = getAutoMs();
    if (ms > 0) autoTimer = setTimeout(dismiss, ms);
  };
  el._cancelAuto = cancelAuto;
  el._rescheduleAuto = scheduleAuto;
  el.addEventListener('mouseenter', cancelAuto);
  el.addEventListener('mouseleave', scheduleAuto);
  el.querySelector('.toast-close')?.addEventListener('click', e => {
    e.stopPropagation();
    dismiss();
  });
  el.addEventListener('click', () => {
    if (typeof el._onClick === 'function') {
      el._onClick();
      dismiss();
    }
  });
  container.appendChild(el);

  const activeToasts = [...container.querySelectorAll('.toast')].filter(t => t.dataset.dismissing !== '1');
  while (activeToasts.length > TOAST_MAX_VISIBLE) {
    const oldest = activeToasts.shift();
    oldest._cancelAuto?.();
    oldest.remove();
  }

  syncToastStackBar();
  scheduleAuto();
}

function sendDesktopNotification(title, body) {
  if ('Notification' in window && Notification.permission === 'granted') {
    try {
      new Notification(title, { body });
    } catch {
      // Ignore
    }
  }
}

// --- API Calls & Race Guards ---
let quotesFetchSeq = 0;
let quotesInFlight = false;
let quotesLastFailed = false;
let quotesLastOkStr = '';
let signalsFetchSeq = 0;
let signalsLastFailed = false;
let macroFetchSeq = 0;
let linkageFetchSeq = 0;
let indexSparkFetchSeq = 0;
let orderbookFetchSeq = 0;
let lastOrderbookSymbol = null;
let klineLoadSeq = 0;
let klineLastLoadedKey = '';
let klineLastOkStr = '';
let watchlistSearchSeq = 0;
let tradeSearchSeq = 0;
let tradePreviewSeq = 0;
let tradeFilterSeq = 0;
let editHoldingSearchSeq = 0;
let editHoldingPreviewSeq = 0;
let overlaySearchSeq = 0;

function renderPortfolioErrorBanner() {
  const banner = document.getElementById('portfolio-error-banner');
  if (!banner) return;
  const info = state.portfolioError;
  if (!info) {
    banner.classList.add('hidden');
    banner.innerHTML = '';
    return;
  }

  const title = info.dataCorrupt
    ? '持仓数据文件已损坏（已隔离，未回退演示数据）'
    : '持仓数据加载失败（已阻止覆盖写入）';
  const metaParts = [];
  if (info.quarantinedPath) metaParts.push(`已隔离文件：${info.quarantinedPath}`);
  if (info.latestBackup) metaParts.push(`最近可用备份：${info.latestBackup}`);
  else if (info.dataCorrupt) metaParts.push('最近可用备份：暂无');

  banner.innerHTML = `
    <div class="data-error-banner-body">
      <div class="data-error-banner-title">⚠️ ${esc(title)}</div>
      <div class="data-error-banner-detail">${esc(info.message || '无法读取持仓数据')}</div>
      ${metaParts.length ? `<div class="data-error-banner-meta mono">${metaParts.map(m => esc(m)).join('<br />')}</div>` : ''}
    </div>
    <div class="btn-row" style="flex-shrink:0;">
      <button type="button" id="btn-portfolio-error-retry" class="btn btn-ghost btn-xs">重试加载</button>
    </div>
  `;
  banner.classList.remove('hidden');
  banner.querySelector('#btn-portfolio-error-retry')?.addEventListener('click', async () => {
    try {
      await loadPortfolio();
      await ensureKlinesForWatchlist();
      await fetchQuotes();
      renderAll();
      showToast('已恢复', '持仓数据加载成功');
    } catch (err) {
      showToast('仍无法加载', err?.message || '请检查持仓数据文件或备份', true);
    }
  });
}

async function loadPortfolio() {
  const res = await fetch('/api/portfolio');
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error(data?.error || `HTTP ${res.status}`);
    err.code = data?.code || null;
    err.quarantinedPath = data?.quarantinedPath || null;
    err.latestBackup = data?.latestBackup || null;
    err.dataCorrupt = Boolean(data?.dataCorrupt);
    state.portfolioLoadFailed = true;
    state.portfolioError = {
      message: err.message,
      code: err.code,
      quarantinedPath: err.quarantinedPath,
      latestBackup: err.latestBackup,
      dataCorrupt: err.dataCorrupt
    };
    renderPortfolioErrorBanner();
    throw err;
  }
  if (!data || typeof data !== 'object') {
    const err = new Error('组合数据格式异常');
    state.portfolioLoadFailed = true;
    state.portfolioError = { message: err.message, dataCorrupt: false };
    renderPortfolioErrorBanner();
    throw err;
  }
  state.portfolio = {
    ...state.portfolio,
    ...data
  };
  state.portfolioLoadFailed = false;
  state.portfolioError = null;
  renderPortfolioErrorBanner();
  return true;
}

async function savePortfolio(partialPayload = null) {
  if (state.portfolioLoadFailed) {
    showToast('保存已阻止', '组合数据尚未成功加载，已阻止写入以避免覆盖原数据，请刷新重试', true);
    return false;
  }
  const body = partialPayload ? { ...partialPayload, _explicit: true } : { ...state.portfolio, _explicit: true };
  try {
    const res = await fetch('/api/portfolio', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      const msg = errData.error || `HTTP ${res.status}`;
      console.error('Failed to save portfolio:', msg);
      showToast('保存失败', `组合数据未能保存 (${msg})`, true);
      return false;
    }
    return true;
  } catch (err) {
    console.error('Failed to save portfolio:', err);
    showToast('保存失败', `网络或服务异常 (${err?.message || '请求失败'})`, true);
    return false;
  }
}

const feedHealthChannels = new Map();

function formatSourceLabel(src) {
  const s = String(src || '').toLowerCase();
  if (s === 'tencent' || s === 'shenwan_tencent') return '腾讯财经';
  if (s === 'sina' || s === 'sina_etf_top20' || s === 'sina_5m') return '新浪财经';
  if (s === 'eastmoney') return '东方财富';
  if (s === 'akshare_em') return 'AkShare';
  if (s === 'yahoo') return 'Yahoo';
  if (s === 'python_tdx') return 'Python TDX';
  if (s === 'sim') return '模拟(sim)';
  if (s === 'no_data') return 'No Data';
  if (s === 'error') return '连接异常';
  return src || '--';
}

function renderFeedHealthIndicator() {
  const btn = document.getElementById('feed-health-indicator');
  const labelEl = document.getElementById('feed-health-label');
  const popEl = document.getElementById('feed-health-popover');
  if (!btn || !labelEl || !popEl) return;

  const entries = [...feedHealthChannels.values()];
  if (entries.length === 0) return;

  const hasError = entries.some(e => e.level === 'error');
  const hasWarn = entries.some(e => e.level === 'warn');
  const overall = hasError ? 'error' : (hasWarn ? 'warn' : 'ok');

  btn.classList.remove('status-ok', 'status-warn', 'status-error');
  btn.classList.add(`status-${overall}`);

  const uniqueSources = [...new Set(entries.flatMap(e => e.sources || [e.source]).filter(Boolean).map(formatSourceLabel))];
  if (overall === 'error') {
    const bad = entries.filter(e => e.level === 'error').map(e => e.label).join('/');
    labelEl.textContent = `数据异常 (${bad})`;
  } else if (overall === 'warn') {
    labelEl.textContent = `部分降级 (${uniqueSources.length}源)`;
  } else {
    labelEl.textContent = `多源实时 (${uniqueSources.length}源)`;
  }

  popEl.innerHTML = `
    <div class="fh-pop-head">
      <strong>多数据源运行状态</strong>
      <span class="muted">${esc(uniqueSources.join(' · '))}</span>
    </div>
    <ul class="fh-pop-list">
      ${entries.map(e => {
        const lvl = e.level === 'error' || e.level === 'warn' ? e.level : 'ok';
        return `
        <li class="fh-pop-item">
          <span class="fh-pop-left">
            <span class="health-dot dot-${lvl}"></span>
            <span>${esc(e.label)}</span>
          </span>
          <span class="fh-pop-right mono">
            <span class="health-text-${lvl}">${esc((e.sources || [e.source]).map(formatSourceLabel).join(' + '))}</span>
            ${e.detail ? `<span class="muted"> · ${esc(e.detail)}</span>` : ''}
          </span>
        </li>
      `;
      }).join('')}
    </ul>
  `;
}

window.__updateFeedHealth = function updateFeedHealth(key, info) {
  feedHealthChannels.set(key, {
    label: info.label || key,
    source: info.source || '',
    sources: info.sources || null,
    level: info.level || 'ok',
    detail: info.detail || '',
    updatedAt: Date.now()
  });
  renderFeedHealthIndicator();
};

async function fetchQuotes() {
  const symbols = getAllTrackedSymbols();
  if (!symbols.length) return;
  const seq = ++quotesFetchSeq;
  quotesInFlight = true;
  const mode = state.simMode ? 'sim' : 'auto';
  try {
    const res = await fetch(`/api/quotes?symbols=${encodeURIComponent(symbols.join(','))}&mode=${mode}`);
    const data = await res.json().catch(() => null);
    if (seq !== quotesFetchSeq) return;
    if (!res.ok) {
      throw new Error(data?.error || `HTTP ${res.status}`);
    }
    if (!data || typeof data !== 'object') {
      throw new Error('行情响应格式异常');
    }

    for (const [sym, q] of Object.entries(data.quotes || {})) {
      if (state.quotes[sym]) {
        state.prevPrices[sym] = state.quotes[sym].price;
      }
      state.quotes[sym] = q;
      // Record rolling 5-min speed ring
      if (!state.quoteSpeedRing) state.quoteSpeedRing = new Map();
      let ring = state.quoteSpeedRing.get(sym);
      if (!ring) {
        ring = [];
        state.quoteSpeedRing.set(sym, ring);
      }
      const nowTs = Date.now();
      if (Number.isFinite(q.changePct)) {
        ring.push({ ts: nowTs, changePct: q.changePct });
        while (ring.length > 2 && (nowTs - ring[0].ts) > 8 * 60 * 1000) {
          ring.shift();
        }
      }
      // Append to intraday sparkline cache
      if (!state.klines[sym]) state.klines[sym] = [];
      state.klines[sym].push(q.price);
      if (state.klines[sym].length > 36) state.klines[sym].shift();
    }

    if (data.marketMedian) {
      state.marketMedian = data.marketMedian;
    }
    state.quotesSourceErrorSummary = typeof data.sourceErrorSummary === 'string' ? data.sourceErrorSummary.trim() : '';
    state.marketMedianError = typeof data.marketMedianError === 'string' ? data.marketMedianError.trim() : '';

    const feedBadge = document.getElementById('feed-source-badge');
    const sourceLabels = {
      eastmoney: '实时行情 · 东方财富',
      tencent: '实时行情 · 腾讯财经',
      sina: '实时行情 · 新浪财经'
    };
    if (data.source === 'error') {
      const lastOkNote = quotesLastOkStr ? `（上次成功 ${quotesLastOkStr}）` : '';
      if (feedBadge) {
        feedBadge.textContent = `行情异常 (数据源错误)${quotesLastOkStr ? ` · ${quotesLastOkStr}` : ''}`;
        feedBadge.className = 'badge badge-sim';
      }
      window.__updateFeedHealth?.('quotes', {
        label: 'A股/自选行情',
        source: 'error',
        level: 'error',
        detail: `${data.error || '数据源返回异常'}${lastOkNote}`
      });
      if (!quotesLastFailed) {
        quotesLastFailed = true;
        showToast('行情更新异常', `${data.error || '数据源返回异常'}，当前价格可能滞后${lastOkNote}`, true);
      }
    } else {
      quotesLastFailed = false;
      quotesLastOkStr = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      if (feedBadge) {
        if (sourceLabels[data.source] && !state.simMode) {
          feedBadge.textContent = sourceLabels[data.source];
          feedBadge.className = 'badge badge-live';
        } else {
          feedBadge.textContent = state.simMode ? '模拟波动测试' : '模拟行情 (离线)';
          feedBadge.className = 'badge badge-sim';
        }
      }
      const medDetail = state.marketMedian?.source
        ? `中位数:${formatSourceLabel(state.marketMedian.source)}`
        : (state.marketMedianError ? `中位数异常:${state.marketMedianError}` : '');
      const quotesDetail = (!state.simMode && data.source === 'sim' && state.quotesSourceErrorSummary)
        ? state.quotesSourceErrorSummary
        : medDetail;
      window.__updateFeedHealth?.('quotes', {
        label: 'A股/自选行情',
        source: state.simMode ? 'sim' : data.source,
        level: state.simMode || data.source === 'sim' ? 'error' : 'ok',
        detail: quotesDetail
      });
    }

    evaluateAlerts();
    if ((Date.now() - state.macroFetchedAt) >= 15000) {
      state.macroFetchedAt = Date.now();
      const mSeq = ++macroFetchSeq;
      fetch('/api/macro/state')
        .then(r => {
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return r.json();
        })
        .then(md => {
          if (mSeq !== macroFetchSeq) return;
          state.macroSourceErrorSummary = typeof md?.sourceErrorSummary === 'string' ? md.sourceErrorSummary.trim() : '';
          if (Array.isArray(md?.quotes)) {
            const map = {};
            for (const mq of md.quotes) map[mq.id] = mq;
            state.macroQuotes = map;
            renderIndices();
          }
        })
        .catch(() => {});
    }
    if ((Date.now() - state.indexSparkFetchedAt) >= 20000) {
      state.indexSparkFetchedAt = Date.now();
      const spSeq = ++indexSparkFetchSeq;
      fetch(`/api/indices/sparklines?symbols=${encodeURIComponent([...INDICES, 'KS11', 'N225'].join(','))}`)
        .then(r => {
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return r.json();
        })
        .then(sd => {
          if (spSeq !== indexSparkFetchSeq) return;
          if (sd?.sparklines) {
            state.indexSparklines = sd.sparklines;
            renderIndices();
          }
        })
        .catch(() => {});
    }
    await fetchWatchlistSignals();
    if (seq !== quotesFetchSeq) return;
    renderAll();
  } catch (err) {
    if (seq !== quotesFetchSeq) return;
    console.error('Failed to fetch quotes:', err);
    const errMsg = err?.message || '请求失败';
    const lastOkNote = quotesLastOkStr ? `（上次成功 ${quotesLastOkStr}）` : '';
    const feedBadge = document.getElementById('feed-source-badge');
    if (feedBadge) {
      feedBadge.textContent = `行情异常 (${errMsg.slice(0, 20)})${quotesLastOkStr ? ` · ${quotesLastOkStr}` : ''}`;
      feedBadge.className = 'badge badge-sim';
    }
    window.__updateFeedHealth?.('quotes', {
      label: 'A股/自选行情',
      source: 'error',
      level: 'error',
      detail: `${errMsg}${lastOkNote}`
    });
    if (!quotesLastFailed) {
      quotesLastFailed = true;
      showToast('行情刷新失败', `${errMsg}${lastOkNote}（页面保留上次价格，待网络恢复后自动更新）`, true);
    }
  } finally {
    if (seq === quotesFetchSeq) quotesInFlight = false;
  }
}

async function fetchWatchlistSignals() {
  const symbols = [...new Set([
    ...(state.portfolio.holdings || []).map(h => h.symbol),
    ...(state.portfolio.watchlist || [])
  ])];
  if (!symbols.length) return;
  const seq = ++signalsFetchSeq;
  const period = state.signalPeriod;
  try {
    const res = await fetch(`/api/signals?symbols=${encodeURIComponent(symbols.join(','))}&period=${period}`);
    const data = await res.json().catch(() => null);
    if (seq !== signalsFetchSeq || period !== state.signalPeriod) return;
    if (!res.ok) {
      throw new Error(data?.error || `HTTP ${res.status}`);
    }
    signalsLastFailed = false;
    state.signals = data?.signals || {};
    evaluateSignalNotifications();
  } catch (err) {
    if (seq !== signalsFetchSeq || period !== state.signalPeriod) return;
    console.error('Failed to fetch signals:', err);
    if (!signalsLastFailed) {
      signalsLastFailed = true;
      showToast('短线信号刷新失败', err?.message || '请求失败', true);
    }
  }
}

function evaluateSignalNotifications() {
  let changed = false;
  const heldSet = new Set((state.portfolio.holdings || []).map(h => h.symbol));
  const allSyms = [...new Set([
    ...heldSet,
    ...(state.portfolio.watchlist || [])
  ])];
  const nowMs = Date.now();
  const nowStr = new Date(nowMs).toLocaleTimeString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' });
  const periodLabel = state.signalPeriod === '101' ? '日线' : state.signalPeriod === '120' ? '2小时' : state.signalPeriod + '分钟';
  const periodMins = state.signalPeriod === '5' ? 5 : state.signalPeriod === '15' ? 15 : state.signalPeriod === '60' ? 30 : 60;
  const sigCooldownMs = periodMins * 60 * 1000;
  const riskCooldownMs = 10 * 60 * 1000;
  if (!state.signalCooldowns) state.signalCooldowns = {};
  if (!state.riskCooldowns) state.riskCooldowns = {};

  for (const sym of allSyms) {
    const sig = state.signals[sym];
    const q = state.quotes[sym];
    if (!sig || !q) continue;
    const isHeld = heldSet.has(sym);

    // 1. Dedicated VSA / BOLL Risk Alert popup (always active for holdings; follows autoSignalNotify for watchlist)
    const risk = sig.indicators?.riskAlert;
    if (risk && (isHeld || state.autoSignalNotify)) {
      const riskKey = `${sym}:${risk.level}`;
      const lastRiskTs = state.riskCooldowns[riskKey] || 0;
      if (state.lastNotifiedRisk[sym] !== risk.level && (nowMs - lastRiskTs) >= riskCooldownMs) {
        state.lastNotifiedRisk[sym] = risk.level;
        state.riskCooldowns[riskKey] = nowMs;
        const title = `持仓风控预警 · ${risk.label} · ${q.name} (${q.code})`;
        const msg = `${periodLabel}周期 · ${risk.detail} · 现价 ¥${fmtNum(q.price)} (${fmtPct(q.changePct)})`;
        const ruleText = `${risk.label}: ${risk.detail}`;
        const recentDup = (state.portfolio.alertHistory || []).slice(0, 10).some(
          item => item.symbol === sym && String(item.rule || '').startsWith(risk.label) && Math.abs(nowMs - Number(String(item.id || '').split('-')[1] || 0)) < riskCooldownMs
        );
        if (!recentDup) {
          state.portfolio.alertHistory.unshift({
            id: `risk-${nowMs}-${sym}`,
            time: nowStr,
            symbol: sym,
            name: q.name,
            code: q.code,
            rule: ruleText,
            price: q.price,
            changePct: q.changePct
          });
          state.portfolio.alertHistory = state.portfolio.alertHistory.slice(0, 30);
          changed = true;
          playAlertChime();
          showToast(title, msg, true);
          sendDesktopNotification(title, msg);
        }
      }
    } else if (!risk) {
      state.lastNotifiedRisk[sym] = null;
    }

    // 2. General strong_buy / strong_sell signal notifications
    if (!state.autoSignalNotify) continue;
    const isActionable = sig.actionLevel === 'strong_buy' || sig.actionLevel === 'strong_sell';
    if (!isActionable) {
      state.lastNotifiedSignal[sym] = null;
      continue;
    }

    const sigKey = `${sym}:${sig.actionLevel}`;
    const lastSigTs = state.signalCooldowns[sigKey] || 0;
    if (state.lastNotifiedSignal[sym] === sig.actionLevel || (nowMs - lastSigTs) < sigCooldownMs) continue;
    state.lastNotifiedSignal[sym] = sig.actionLevel;
    state.signalCooldowns[sigKey] = nowMs;

    const title = `${sig.action} · ${q.name} (${q.code})`;
    const reasonStr = (sig.reasons || []).slice(0, 2).join('，');
    const ruleText = `${sig.action} (${reasonStr})`;
    const msg = `${periodLabel}评分 ${sig.score} · ${reasonStr} · 现价 ¥${fmtNum(q.price)}`;

    const recentDup = (state.portfolio.alertHistory || []).slice(0, 15).some(
      item => item.symbol === sym && String(item.rule || '').startsWith(sig.action) && Math.abs(nowMs - Number(String(item.id || '').split('-')[1] || 0)) < sigCooldownMs
    );
    if (recentDup) continue;

    state.portfolio.alertHistory.unshift({
      id: `sig-${nowMs}-${sym}`,
      time: nowStr,
      symbol: sym,
      name: q.name,
      code: q.code,
      rule: ruleText,
      price: q.price,
      changePct: q.changePct
    });
    state.portfolio.alertHistory = state.portfolio.alertHistory.slice(0, 30);
    changed = true;

    playAlertChime();
    showToast(title, msg, true);
    sendDesktopNotification(title, msg);
  }
  if (changed) savePortfolio({ alertHistory: state.portfolio.alertHistory });
}

async function ensureKlinesForWatchlist() {
  const missing = state.portfolio.watchlist.filter(sym => !state.klines[sym] || state.klines[sym].length < 5);
  await Promise.all(missing.map(async sym => {
    try {
      const res = await fetch(`/api/kline?symbol=${encodeURIComponent(sym)}`);
      if (!res.ok) return;
      const data = await res.json();
      if (Array.isArray(data.points)) {
        state.klines[sym] = data.points.map(p => p.price);
      }
    } catch {
      // Ignore
    }
  }));
}

// --- Alert Evaluation ---
function formatRuleLabel(alert) {
  const thNum = isFiniteNum(alert?.threshold) ? Number(alert.threshold) : null;
  const map = {
    price_above: `价格 ≥ ${thNum !== null ? `¥${fmtNum(thNum)}` : '—'}`,
    price_below: `价格 ≤ ${thNum !== null ? `¥${fmtNum(thNum)}` : '—'}`,
    pct_above: `日涨幅 ≥ ${thNum !== null ? `+${fmtNum(thNum)}%` : '—'}`,
    pct_below: `日跌幅 ≤ ${thNum !== null ? `-${Math.abs(thNum).toFixed(2)}%` : '—'}`
  };
  return map[alert?.type] || '';
}

const riskSentinelCooldown = new Map();

function triggerRiskSentinel(key, q, ruleText, title, msg, cooldownMs = 15 * 60 * 1000) {
  const now = Date.now();
  const last = riskSentinelCooldown.get(key) || 0;
  if (now - last < cooldownMs) return false;
  riskSentinelCooldown.set(key, now);

  const nowStr = new Date().toLocaleTimeString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' });
  state.portfolio.alertHistory.unshift({
    id: `rs-${now}-${Math.random().toString(36).slice(2, 6)}`,
    time: nowStr,
    symbol: q.symbol,
    name: q.name,
    code: q.code,
    rule: ruleText,
    price: q.price,
    changePct: q.changePct
  });
  state.portfolio.alertHistory = state.portfolio.alertHistory.slice(0, 30);

  playAlertChime();
  showToast(title, msg, true);
  sendDesktopNotification(title, msg);
  return true;
}

function evaluateAlerts() {
  let alertsChanged = false;
  let dsChanged = false;
  let histChanged = false;
  const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
  for (const alert of state.portfolio.alerts) {
    // Daily pct alerts auto-reset on a new trading day
    if ((alert.type === 'pct_above' || alert.type === 'pct_below') && alert.triggeredAt && alert.triggeredDate !== todayStr) {
      alert.triggeredAt = null;
      alert.triggeredDate = null;
      alertsChanged = true;
    }
    if (!alert.enabled || alert.triggeredAt) continue;
    const q = state.quotes[alert.symbol];
    if (!q) continue;

    let hit = false;
    if (alert.type === 'price_above' && q.price >= Number(alert.threshold)) hit = true;
    if (alert.type === 'price_below' && q.price <= Number(alert.threshold)) hit = true;
    if (alert.type === 'pct_above' && q.changePct >= Number(alert.threshold)) hit = true;
    if (alert.type === 'pct_below' && q.changePct <= -Math.abs(Number(alert.threshold))) hit = true;

    if (hit) {
      const nowStr = new Date().toLocaleTimeString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' });
      alert.triggeredAt = nowStr;
      alert.triggeredDate = todayStr;
      alertsChanged = true;
      histChanged = true;
      const ruleText = formatRuleLabel(alert);
      const title = `预警触发 · ${q.name} (${q.code})`;
      const msg = `${ruleText}，当前现价 ¥${fmtNum(q.price)} (${fmtPct(q.changePct)})`;

      state.portfolio.alertHistory.unshift({
        id: `ah-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        time: nowStr,
        symbol: q.symbol,
        name: q.name,
        code: q.code,
        rule: ruleText,
        price: q.price,
        changePct: q.changePct
      });
      state.portfolio.alertHistory = state.portfolio.alertHistory.slice(0, 30);

      playAlertChime();
      showToast(title, msg, true);
      sendDesktopNotification(title, msg);
    }
  }

  // Dynamic Trailing Stop-Loss & Step-Up Take-Profit (real-time trigger check)
  if (!Array.isArray(state.portfolio.dynamicStops)) state.portfolio.dynamicStops = [];
  for (const ds of state.portfolio.dynamicStops) {
    if (!ds.enabled) continue;
    const q = state.quotes[ds.symbol];
    if (!q || !Number.isFinite(q.price) || q.price <= 0) continue;

    const holding = (state.portfolio.holdings || []).find(h => h.symbol === ds.symbol);
    const baseCost = holding?.avgCost > 0 ? holding.avgCost : (ds.baseCost || q.price);
    if (!ds.baseCost) {
      ds.baseCost = baseCost;
      dsChanged = true;
    }

    const stopPct = Math.max(0.5, Number(ds.trailDrawdownPct) || 5);
    const tpPct = Math.max(0.5, Number(ds.takeProfitStepPct) || 5);

    const prevPeak = Number(ds.peakPrice) || q.price;
    const nextPeak = Math.max(prevPeak, q.price, Number(q.high) || 0);
    if (nextPeak > prevPeak) {
      ds.peakPrice = Number(nextPeak.toFixed(2));
      dsChanged = true;
    }

    if (!ds.stopPrice) {
      ds.stopPrice = Number((Math.max(baseCost, ds.peakPrice || q.price) * (1 - stopPct / 100)).toFixed(2));
      dsChanged = true;
    }
    if (!ds.targetPrice) {
      ds.targetPrice = Number((Math.max(baseCost, q.price) * (1 + tpPct / 100)).toFixed(2));
      dsChanged = true;
    }

    // Dynamic Take-Profit hit -> notify & step up both targetPrice and stopPrice
    if (q.price >= ds.targetPrice) {
      const hitTarget = ds.targetPrice;
      const nextTarget = Number((q.price * (1 + tpPct / 100)).toFixed(2));
      const raisedStop = Number(Math.max(Number(ds.stopPrice) || 0, baseCost * 1.005, q.price * (1 - stopPct / 100)).toFixed(2));
      ds.targetPrice = nextTarget;
      ds.stopPrice = raisedStop;
      ds.breakevenLocked = raisedStop >= baseCost;
      dsChanged = true;
      histChanged = true;
      const nowStr = new Date().toLocaleTimeString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' });
      const title = `动态止盈触发 · ${q.name} (${q.code})`;
      const msg = `现价 ¥${fmtNum(q.price)} 突破止盈线 ¥${fmtNum(hitTarget)}，止损线上移至 ¥${fmtNum(raisedStop)}，新止盈 ¥${fmtNum(nextTarget)}`;
      state.portfolio.alertHistory.unshift({
        id: `ds-tp-${Date.now()}-${ds.symbol}`,
        time: nowStr,
        symbol: q.symbol,
        name: q.name,
        code: q.code,
        rule: `动态止盈 ≥ ¥${fmtNum(hitTarget)} (止损→¥${fmtNum(raisedStop)})`,
        price: q.price,
        changePct: q.changePct
      });
      state.portfolio.alertHistory = state.portfolio.alertHistory.slice(0, 30);
      playAlertChime();
      showToast(title, msg, true);
      sendDesktopNotification(title, msg);
    }

    // Dynamic Stop-Loss hit
    if (!ds.triggeredAt && q.price <= ds.stopPrice) {
      const nowStr = new Date().toLocaleTimeString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' });
      ds.triggeredAt = nowStr;
      ds.triggeredDate = todayStr;
      dsChanged = true;
      histChanged = true;
      const kind = ds.breakevenLocked ? '移动锁盈触发' : '动态止损触发';
      const title = `${kind} · ${q.name} (${q.code})`;
      const msg = `现价 ¥${fmtNum(q.price)} 跌破动态止损线 ¥${fmtNum(ds.stopPrice)} (基准 ${stopPct}%)，建议减仓防守`;
      state.portfolio.alertHistory.unshift({
        id: `ds-sl-${Date.now()}-${ds.symbol}`,
        time: nowStr,
        symbol: q.symbol,
        name: q.name,
        code: q.code,
        rule: `${kind} ≤ ¥${fmtNum(ds.stopPrice)}`,
        price: q.price,
        changePct: q.changePct
      });
      state.portfolio.alertHistory = state.portfolio.alertHistory.slice(0, 30);
      playAlertChime();
      showToast(title, msg, true);
      sendDesktopNotification(title, msg);
    }
  }

  // Automated Holding Risk Sentinel (VWAP Pullback & Cost Protection)
  for (const h of state.portfolio.holdings || []) {
    const q = state.quotes[h.symbol];
    if (!q || !q.price) continue;
    const vwap = q.micro?.vwap;
    if (vwap > 0 && q.high > vwap * 1.012 && q.price < vwap * 0.995) {
      if (triggerRiskSentinel(
        `vwap-pullback:${h.symbol}`,
        q,
        '冲高跌破分时均价线',
        `⚠️ 冲高回落预警 · ${q.name}`,
        `最高 ¥${fmtNum(q.high)}，现价 ¥${fmtNum(q.price)} 已跌破分时均价线 ¥${fmtNum(vwap)}，注意锁定利润`
      )) histChanged = true;
    }
    if (h.avgCost > 0 && q.high >= h.avgCost * 1.02 && q.price <= h.avgCost * 1.004) {
      if (triggerRiskSentinel(
        `cost-guard:${h.symbol}`,
        q,
        '盈利回落至成本线附近',
        `🛡 成本保卫预警 · ${q.name}`,
        `盘中曾高于成本 ≥2%，现回落至成本 ¥${fmtNum(h.avgCost)} 附近（现价 ¥${fmtNum(q.price)}）`
      )) histChanged = true;
    }
  }

  if (alertsChanged || dsChanged || histChanged) {
    const payload = {};
    if (alertsChanged) payload.alerts = state.portfolio.alerts;
    if (dsChanged) payload.dynamicStops = state.portfolio.dynamicStops;
    if (histChanged) payload.alertHistory = state.portfolio.alertHistory;
    savePortfolio(payload);
  }
}

// --- Rendering ---
function buildIndexSparklineSvg(sparkData, isUp) {
  const prices = sparkData?.prices || [];
  if (prices.length < 2) return '';
  const w = 140;
  const h = 20;
  const prevClose = sparkData.prevClose > 0 ? sparkData.prevClose : prices[0];
  const min = Math.min(...prices, prevClose);
  const max = Math.max(...prices, prevClose);
  const span = max - min || 1;
  const pts = prices.map((p, i) => {
    const x = (i / (prices.length - 1)) * w;
    const y = h - 2 - ((p - min) / span) * (h - 4);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
  const yRef = (h - 2 - ((prevClose - min) / span) * (h - 4)).toFixed(1);
  const color = isUp ? '#ef4444' : '#10b981';
  return `
    <svg class="index-spark-svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">
      <line x1="0" y1="${yRef}" x2="${w}" y2="${yRef}" stroke="rgba(148,163,184,0.3)" stroke-width="0.8" stroke-dasharray="2,2"/>
      <polyline fill="none" stroke="${color}" stroke-width="1.4" points="${pts}"/>
    </svg>
  `;
}

function renderIndices() {
  const strip = document.getElementById('index-strip');
  const extraStrip = document.getElementById('index-strip-extra');
  const truncErr = (s, max = 20) => {
    const clean = String(s || '').trim();
    if (!clean) return '';
    const parts = clean.split(' / ').map(p => p.trim()).filter(Boolean);
    const hasMore = parts.length > 1;
    const rawFirst = parts[0] || clean;
    const first = rawFirst.replace(/\s*[(（][^()（）]*[)）]/g, '').trim() || rawFirst;
    const suffix = hasMore ? ' 等' : '';
    const budget = Math.max(1, max - suffix.length);
    if (first.length > budget) {
      return `${first.slice(0, Math.max(1, budget - 1))}…${suffix}`;
    }
    return `${first}${suffix}`;
  };
  const quotesErr = state.quotesSourceErrorSummary || '';
  const medianErr = state.marketMedianError || '';
  const macroErr = state.macroSourceErrorSummary || '';
  const cards = INDICES.map(sym => {
    const q = state.quotes[sym];
    if (!q || q.source === 'no_data' || !isFiniteNum(q.price)) {
      const errTitle = quotesErr ? ` title="数据源不可用：${esc(quotesErr)}"` : '';
      const errLine = quotesErr ? truncErr(quotesErr) : '数据源不可用';
      return `
        <div class="index-card"${errTitle}>
          <div>
            <div class="index-name">${esc(q?.name || sym)}</div>
            <div class="index-code mono">${esc(q?.code || String(sym || '').slice(2))}</div>
          </div>
          <div>
            <div class="index-price mono muted">No Data</div>
            <div class="index-change mono muted">${esc(errLine)}</div>
          </div>
        </div>
      `;
    }
    const cls = dirClass(q.change);
    const chgSign = isFiniteNum(q.change) && Number(q.change) >= 0 ? '+' : '';
    const sparkSvg = buildIndexSparklineSvg(state.indexSparklines?.[sym], Number(q.change) >= 0);
    return `
      <div class="index-card clickable has-spark" data-index-symbol="${esc(sym)}" data-index-name="${esc(q.name || sym)}" title="点击查看 ${esc(q.name || sym)} 分时图与K线">
        <div class="index-card-top">
          <div>
            <div class="index-name">${esc(q.name || sym)}</div>
            <div class="index-code mono">${esc(q.code || String(sym || '').slice(2))}</div>
          </div>
          <div>
            <div class="index-price mono ${cls}">${fmtNum(q.price)}</div>
            <div class="index-change mono ${cls}">${chgSign}${fmtNum(q.change)} (${fmtPct(q.changePct)})</div>
          </div>
        </div>
        ${sparkSvg ? `<div class="index-spark-wrap">${sparkSvg}</div>` : ''}
      </div>
    `;
  });

  strip.innerHTML = cards.join('');

  const extraCards = [];
  const m = state.marketMedian;
  if (m && isFiniteNum(m.medianPct)) {
    const mCls = dirClass(m.medianPct);
    const shPct = state.quotes.sh000001?.changePct;
    const vsIdx = isFiniteNum(shPct) ? Number((Number(m.medianPct) - Number(shPct)).toFixed(2)) : null;
    const moodText = vsIdx !== null
      ? `较沪指 ${vsIdx >= 0 ? '+' : ''}${vsIdx}%`
      : (Number(m.medianPct) >= 0 ? '赚钱效应偏暖' : '赚钱效应偏弱');
    extraCards.push(`
      <div class="index-card extra-median-card" title="全A ${esc(m.totalCount ?? '—')} 只个股涨跌幅中位数${m.medianStock ? ` (中位股: ${esc(m.medianStock)})` : ''}">
        <div>
          <div class="index-name">全A个股中位数</div>
          <div class="index-code mono">${esc(m.totalCount ?? '—')}只 · ${esc(m.medianStock || '—')}</div>
        </div>
        <div>
          <div class="index-price mono ${mCls}">${fmtPct(m.medianPct)}</div>
          <div class="index-change mono ${mCls}">${esc(moodText)}</div>
        </div>
      </div>
    `);
  } else {
    const medTitle = medianErr ? ` title="数据源不可用：${esc(medianErr)}"` : '';
    const medLine = medianErr ? truncErr(medianErr) : '数据源不可用';
    extraCards.push(`
      <div class="index-card extra-median-card"${medTitle}>
        <div>
          <div class="index-name">全A个股中位数</div>
          <div class="index-code">全市场涨跌中位数</div>
        </div>
        <div>
          <div class="index-price mono muted">No Data</div>
          <div class="index-change mono muted">${esc(medLine)}</div>
        </div>
      </div>
    `);
  }

  for (const [id, label, code] of [['KS11', '韩国KOSPI', 'KS11'], ['N225', '日经225', 'N225']]) {
    const mq = state.macroQuotes?.[id];
    if (mq && mq.source !== 'no_data' && isFiniteNum(mq.price)) {
      const mCls = dirClass(mq.changePct);
      const chgSign = isFiniteNum(mq.change) && Number(mq.change) >= 0 ? '+' : '';
      const sparkSvg = buildIndexSparklineSvg(state.indexSparklines?.[id], (Number(mq.changePct) || 0) >= 0);
      extraCards.push(`
        <div class="index-card ${sparkSvg ? 'has-spark' : ''}" title="${esc(label)} (${mq.source === 'sim' ? '模拟' : '实时'})">
          <div class="${sparkSvg ? 'index-card-top' : ''}" style="${sparkSvg ? '' : 'display:flex;justify-content:space-between;align-items:center;gap:6px;width:100%;'}">
            <div>
              <div class="index-name">${esc(label)}</div>
              <div class="index-code mono">${esc(code)}</div>
            </div>
            <div>
              <div class="index-price mono ${mCls}">${fmtNum(mq.price)}</div>
              <div class="index-change mono ${mCls}">${chgSign}${fmtNum(mq.change)} (${fmtPct(mq.changePct)})</div>
            </div>
          </div>
          ${sparkSvg ? `<div class="index-spark-wrap">${sparkSvg}</div>` : ''}
        </div>
      `);
    } else {
      const mTitle = macroErr ? ` title="数据源不可用：${esc(macroErr)}"` : '';
      const mLine = macroErr ? truncErr(macroErr) : '数据源不可用';
      extraCards.push(`
        <div class="index-card"${mTitle}>
          <div>
            <div class="index-name">${esc(label)}</div>
            <div class="index-code mono">${esc(code)}</div>
          </div>
          <div>
            <div class="index-price mono muted">No Data</div>
            <div class="index-change mono muted">${esc(mLine)}</div>
          </div>
        </div>
      `);
    }
  }

  if (extraStrip) {
    extraStrip.innerHTML = extraCards.join('');
  }
}

function renderKPIs() {
  let marketValue = 0;
  let totalCost = 0;
  let dayPnl = 0;
  const costFallbackSymbols = [];

  for (const h of state.portfolio.holdings) {
    const q = state.quotes[h.symbol];
    const hasQ = q && q.source !== 'no_data' && isFiniteNum(q.price) && Number(q.price) > 0;
    const shares = isFiniteNum(h.shares) ? Number(h.shares) : 0;
    const avgCost = isFiniteNum(h.avgCost) ? Number(h.avgCost) : 0;
    if (!hasQ) costFallbackSymbols.push(h.symbol);
    const price = hasQ ? Number(q.price) : avgCost;
    const prevClose = hasQ && isFiniteNum(q.prevClose) && Number(q.prevClose) > 0 ? Number(q.prevClose) : avgCost;
    marketValue += price * shares;
    totalCost += avgCost * shares;
    dayPnl += (price - prevClose) * shares;
  }

  // Adjust today's P&L for intraday BUYs and SELLs so newly bought shares measure from buy price (not prevClose)
  const todayStr = getBeijingDateStr();
  for (const t of (state.portfolio.trades || [])) {
    const tDate = String(t.time || '').replace(/\//g, '-').slice(0, 10);
    if (tDate !== todayStr) continue;
    if (!isFiniteNum(t.price) || !isFiniteNum(t.shares)) continue;
    const q = state.quotes[t.symbol];
    const h = state.portfolio.holdings.find(x => x.symbol === t.symbol);
    const hasPrevClose = q && q.source !== 'no_data' && isFiniteNum(q.prevClose) && Number(q.prevClose) > 0;
    const prevClose = hasPrevClose ? Number(q.prevClose) : (h && isFiniteNum(h.avgCost) ? Number(h.avgCost) : Number(t.price));
    const diff = (Number(t.price) - prevClose) * Number(t.shares);
    if (t.side === 'SELL') dayPnl += diff;
    else if (t.side === 'BUY') dayPnl -= diff;
  }

  const cash = Number(state.portfolio.cash) || 0;
  const totalAssets = marketValue + cash;
  const totalPnl = marketValue - totalCost;
  const totalPnlPct = totalCost > 0 ? (totalPnl / totalCost) * 100 : 0;
  const prevMarketValue = marketValue - dayPnl;
  const dayPnlPct = prevMarketValue > 0 ? (dayPnl / prevMarketValue) * 100 : 0;
  const positionRatio = totalAssets > 0 ? (marketValue / totalAssets) * 100 : 0;

  document.getElementById('kpi-total-assets').textContent = fmtMoney(totalAssets);
  document.getElementById('kpi-cash-inline').textContent = fmtMoney(cash);
  document.getElementById('kpi-market-value').textContent = fmtMoney(marketValue);
  document.getElementById('kpi-position-ratio').textContent = `${positionRatio.toFixed(1)}%`;

  const dayEl = document.getElementById('kpi-day-pnl');
  const dayPctEl = document.getElementById('kpi-day-pnl-pct');
  const totEl = document.getElementById('kpi-total-pnl');
  const totPctEl = document.getElementById('kpi-total-pnl-pct');

  if (state.showTotalMarketValue) {
    dayEl.textContent = fmtMoney(dayPnl, true);
    dayPctEl.textContent = fmtPct(dayPnlPct);
    totEl.textContent = fmtMoney(totalPnl, true);
    totPctEl.textContent = fmtPct(totalPnlPct);
  } else {
    dayEl.textContent = fmtPct(dayPnlPct);
    dayPctEl.textContent = `仓位 ${positionRatio.toFixed(1)}%`;
    totEl.textContent = fmtPct(totalPnlPct);
    totPctEl.textContent = `${state.portfolio.holdings.length} 只持仓`;
  }

  dayEl.className = `kpi-value mono ${dirClass(dayPnl)}`;
  dayPctEl.className = `mono ${state.showTotalMarketValue ? dirClass(dayPnl) : 'muted'}`;
  totEl.className = `kpi-value mono ${dirClass(totalPnl)}`;
  totPctEl.className = `mono ${state.showTotalMarketValue ? dirClass(totalPnl) : 'muted'}`;

  const hasCostFallback = costFallbackSymbols.length > 0;
  const fallbackNames = costFallbackSymbols.map(sym => {
    const h = state.portfolio.holdings.find(x => x.symbol === sym);
    const q = state.quotes[sym];
    return q?.name || h?.name || sym;
  });
  const fallbackTitle = hasCostFallback
    ? `以下持仓暂无有效行情，已按成本价估算：${fallbackNames.join('、')}`
    : '';
  const fallbackNote = hasCostFallback ? ` · 含${costFallbackSymbols.length}只按成本` : '';
  const kpiCards = [
    document.getElementById('kpi-card-assets'),
    document.getElementById('kpi-card-market-value'),
    dayEl?.closest('.kpi-card'),
    totEl?.closest('.kpi-card')
  ].filter(Boolean);
  for (const card of kpiCards) {
    if (hasCostFallback) card.title = fallbackTitle;
    else card.removeAttribute('title');
    const sub = card.querySelector('.kpi-sub');
    if (!sub) continue;
    let noteEl = sub.querySelector('[data-cost-fallback-note]');
    if (hasCostFallback) {
      if (!noteEl) {
        noteEl = document.createElement('span');
        noteEl.className = 'muted';
        noteEl.dataset.costFallbackNote = '1';
        sub.appendChild(noteEl);
      }
      noteEl.textContent = fallbackNote;
    } else if (noteEl) {
      noteEl.remove();
    }
  }

  return { marketValue, cash, totalAssets, costFallbackSymbols };
}

function getBeijingDateStr(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(date);
}

function extractDateYmd(raw) {
  const m = String(raw || '').match(/(\d{4})[/-](\d{1,2})[/-](\d{1,2})/);
  if (!m) return null;
  return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
}

function getHoldingStartDate(holding) {
  if (holding.openedAt) return extractDateYmd(holding.openedAt);
  const buyDates = (state.portfolio.trades || [])
    .filter(t => t.symbol === holding.symbol && t.side === 'BUY')
    .map(t => extractDateYmd(t.time))
    .filter(Boolean)
    .sort();
  return buyDates[0] || null;
}

function formatHoldingDuration(startYmd) {
  if (!startYmd) return { dateText: '--', spanText: '' };
  const today = getBeijingDateStr();
  const diffDays = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${startYmd}T00:00:00Z`)) / 86400000);
  if (!Number.isFinite(diffDays) || diffDays < 0) {
    return { dateText: startYmd, spanText: '未来日期' };
  }
  return {
    dateText: startYmd,
    spanText: diffDays === 0 ? '今日建仓' : `已持 ${diffDays} 天`
  };
}

function buildSparklineSvg(points, isUp) {
  if (!Array.isArray(points) || points.length < 2) {
    return '<span class="muted">--</span>';
  }
  const w = 80;
  const h = 24;
  const min = Math.min(...points);
  const max = Math.max(...points);
  const span = max - min || 1;
  const coords = points.map((p, i) => {
    const x = (i / (points.length - 1)) * w;
    const y = h - 3 - ((p - min) / span) * (h - 6);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
  const color = isUp ? '#ef4444' : '#10b981';
  return `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" style="display:block"><polyline fill="none" stroke="${color}" stroke-width="1.5" points="${coords}"/></svg>`;
}

let hwFilter = 'all'; // 'all' | 'holding' | 'watch'
let hwSort = { key: null, dir: 'desc' }; // key: 'price'|'changePct'|'speed'|'pnlPct'|'score'|'rsi6'

function getQuoteSpeed5m(sym) {
  const qSpd = state.quotes[sym]?.speed5mPct;
  if (Number.isFinite(qSpd)) return qSpd;
  const ring = state.quoteSpeedRing?.get(sym);
  if (!ring || ring.length < 2) return null;
  const cur = ring[ring.length - 1];
  const targetTs = cur.ts - 5 * 60 * 1000;
  let base = ring[0];
  let bestDiff = Math.abs(base.ts - targetTs);
  for (let i = 0; i < ring.length - 1; i++) {
    const d = Math.abs(ring[i].ts - targetTs);
    if (d < bestDiff) {
      bestDiff = d;
      base = ring[i];
    }
  }
  if ((cur.ts - base.ts) < 5 * 1000) return null;
  return Number((cur.changePct - base.changePct).toFixed(2));
}

function getHwSortVal(sym, holding, key) {
  const q = state.quotes[sym];
  const sig = state.signals[sym];
  if (key === 'price') return q?.price ?? (holding?.avgCost ?? -Infinity);
  if (key === 'changePct') return q?.changePct ?? -Infinity;
  if (key === 'speed') return getQuoteSpeed5m(sym) ?? -Infinity;
  if (key === 'pnlPct') {
    if (!holding || !holding.avgCost) return -Infinity;
    const p = q?.price ?? holding.avgCost;
    return ((p - holding.avgCost) / holding.avgCost) * 100;
  }
  if (key === 'score') return sig?.score ?? -Infinity;
  if (key === 'rsi6') return sig?.indicators?.rsi6 ?? -Infinity;
  return 0;
}

function computeTTradeSummary(trades) {
  const byDaySym = new Map();
  for (const t of trades || []) {
    const date = String(t.time || '').replace(/\//g, '-').slice(0, 10);
    if (!date || !t.symbol) continue;
    const key = `${date}|${t.symbol}`;
    if (!byDaySym.has(key)) {
      byDaySym.set(key, { date, symbol: t.symbol, name: t.name || t.symbol, buys: [], sells: [] });
    }
    const bucket = byDaySym.get(key);
    if (t.side === 'BUY') bucket.buys.push(t);
    else if (t.side === 'SELL') bucket.sells.push(t);
  }

  const records = [];
  const bySymbol = new Map();
  for (const b of byDaySym.values()) {
    if (!b.buys.length || !b.sells.length) continue;
    const buyShares = b.buys.reduce((s, x) => s + (isFiniteNum(x.shares) ? Number(x.shares) : 0), 0);
    const sellShares = b.sells.reduce((s, x) => s + (isFiniteNum(x.shares) ? Number(x.shares) : 0), 0);
    const buyAmt = b.buys.reduce((s, x) => s + (isFiniteNum(x.amount) ? Number(x.amount) : (isFiniteNum(x.price) && isFiniteNum(x.shares) ? Number(x.price) * Number(x.shares) : 0)), 0);
    const sellAmt = b.sells.reduce((s, x) => s + (isFiniteNum(x.amount) ? Number(x.amount) : (isFiniteNum(x.price) && isFiniteNum(x.shares) ? Number(x.price) * Number(x.shares) : 0)), 0);
    const matched = Math.min(buyShares, sellShares);
    if (matched <= 0 || buyShares <= 0 || sellShares <= 0) continue;
    const avgBuy = buyAmt / buyShares;
    const avgSell = sellAmt / sellShares;
    const pnl = Number(((avgSell - avgBuy) * matched).toFixed(2));
    const diffPerShare = Number((avgSell - avgBuy).toFixed(3));
    const rec = { date: b.date, symbol: b.symbol, name: b.name, matched, avgBuy, avgSell, diffPerShare, pnl };
    records.push(rec);
    bySymbol.set(b.symbol, (bySymbol.get(b.symbol) || 0) + pnl);
  }

  records.sort((a, b) => b.date.localeCompare(a.date));
  const totalPnl = Number(records.reduce((s, r) => s + r.pnl, 0).toFixed(2));
  const wins = records.filter(r => r.pnl > 0).length;
  const winRate = records.length ? Math.round((wins / records.length) * 100) : 0;
  return { records, bySymbol, totalPnl, count: records.length, wins, winRate };
}

function renderHoldings(totalAssets) {
  const tbody = document.getElementById('holdings-tbody');
  const holdings = state.portfolio.holdings || [];
  const tSummary = computeTTradeSummary(state.portfolio.trades || []);
  const holdingSet = new Set(holdings.map(h => h.symbol));
  const watchOnly = (state.portfolio.watchlist || []).filter(sym => !holdingSet.has(sym));

  const countHoldEl = document.getElementById('count-holdings');
  const countWatchEl = document.getElementById('count-watchlist');
  if (countHoldEl) countHoldEl.textContent = holdings.length;
  if (countWatchEl) countWatchEl.textContent = watchOnly.length;

  const showHoldings = hwFilter === 'all' || hwFilter === 'holding';
  const showWatch = hwFilter === 'all' || hwFilter === 'watch';
  let displayedHoldings = showHoldings ? [...holdings] : [];
  let displayedWatch = showWatch ? [...watchOnly] : [];

  if (hwSort.key) {
    const mult = hwSort.dir === 'asc' ? 1 : -1;
    displayedHoldings.sort((a, b) => (getHwSortVal(a.symbol, a, hwSort.key) - getHwSortVal(b.symbol, b, hwSort.key)) * mult);
    displayedWatch.sort((a, b) => (getHwSortVal(a, null, hwSort.key) - getHwSortVal(b, null, hwSort.key)) * mult);
  }

  document.querySelectorAll('#hw-table th.sortable').forEach(th => {
    const isAct = th.dataset.sort === hwSort.key;
    th.classList.toggle('active-sort', isAct);
    const ind = th.querySelector('.sort-ind');
    if (ind) ind.textContent = isAct ? (hwSort.dir === 'asc' ? '▲' : '▼') : '';
  });

  if (!displayedHoldings.length && !displayedWatch.length) {
    tbody.innerHTML = `<tr><td colspan="10" class="empty-state">暂无持仓或自选股票，请在上方搜索添加或点击「+ 记一笔交易」</td></tr>`;
    return;
  }

  const fmtSpeedCell = sym => {
    const spd = getQuoteSpeed5m(sym);
    if (!isFiniteNum(spd)) return `<td class="num muted">—</td>`;
    const n = Number(spd);
    const cls = n > 0 ? 'up-text' : n < 0 ? 'down-text' : 'muted';
    const sign = n >= 0 ? '+' : '';
    const strong = Math.abs(n) >= 0.5 ? 'font-weight:700;' : '';
    return `<td class="num mono ${cls}" style="${strong}">${sign}${n.toFixed(2)}%</td>`;
  };

  const renderSignalCell = sym => {
    const sig = state.signals[sym];
    const scoreTxt = isFiniteNum(sig?.score) ? `${Number(sig.score) > 0 ? '+' : ''}${sig.score}` : '—';
    return sig
      ? `<span class="signal-badge ${esc(sig.actionLevel || 'neutral')}">${esc(sig.action || '—')} (${esc(scoreTxt)})</span>
         <div class="signal-reason" title="${esc((sig.reasons || []).join('；'))}">${esc(sig.reasons?.[0] || '')}</div>`
      : `<span class="muted">计算中...</span>`;
  };

  const holdingRows = displayedHoldings.map(h => {
    const q = state.quotes[h.symbol];
    const hasPrice = q && q.source !== 'no_data' && isFiniteNum(q.price);
    const avgCost = isFiniteNum(h.avgCost) ? Number(h.avgCost) : 0;
    const shares = isFiniteNum(h.shares) ? Number(h.shares) : 0;
    const price = hasPrice ? Number(q.price) : avgCost;
    const prev = state.prevPrices[h.symbol];
    const flashCls = hasPrice && prev !== undefined && price > prev ? 'flash-up' : hasPrice && prev !== undefined && price < prev ? 'flash-down' : '';
    const changePct = hasPrice ? q.changePct : null;
    const mv = price * shares;
    const weight = totalAssets > 0 ? (mv / totalAssets) * 100 : 0;
    const pnl = (price - avgCost) * shares;
    const pnlPct = avgCost > 0 ? ((price - avgCost) / avgCost) * 100 : 0;
    const board = q?.board || 'A股';
    const hd = formatHoldingDuration(getHoldingStartDate(h));
    const spark = buildSparklineSvg(state.klines[h.symbol], (Number(changePct) || 0) >= 0);
    const sig = state.signals[h.symbol];
    const rsiVal = sig?.indicators?.rsi6 ?? '—';
    const volRatio = sig?.indicators?.volRatio ?? '—';

    const resHits = state.resonanceMap.get(h.symbol);
    const resTag = resHits && resHits.length >= 2
      ? `<span class="resonance-badge ${resHits.length >= 3 ? 'high' : ''}" title="命中策略：${esc(resHits.join(' + '))}">🔥 ${resHits.length}共振</span>`
      : '';

    return `
      <tr class="hw-holding-row ${flashCls} ${resTag ? 'resonance-row' : ''}">
        <td>
          <div class="stock-cell stock-link" data-kline-symbol="${esc(h.symbol)}" data-kline-name="${esc(q?.name || h.name || h.symbol)}" title="点击查看行情与K线">
            <div class="stock-name-row">
              <span class="holding-pin-badge">持仓</span>
              <span>${esc(q?.name || h.name || h.symbol)}</span>
              <span class="badge-board">${esc(board)}</span>
              ${resTag}
            </div>
            <div class="stock-code-row mono">${esc(String(h.symbol || '').toUpperCase())} · ${esc(hd.spanText)}</div>
          </div>
        </td>
        <td class="num ${hasPrice ? dirClass(changePct) : 'muted'}"><strong>${hasPrice ? fmtNum(price) : 'No Data'}</strong></td>
        <td class="num"><span class="pct-pill ${hasPrice ? dirClass(changePct) : 'flat'}">${hasPrice ? fmtPct(changePct) : 'No Data'}</span></td>
        ${fmtSpeedCell(h.symbol)}
        <td class="num">
          <div class="mono">${isFiniteNum(h.shares) ? `${shares.toLocaleString('zh-CN')}股` : '—'}</div>
          <div class="muted mono">成本 ${isFiniteNum(h.avgCost) ? `¥${fmtNum(h.avgCost)}` : '—'}${tSummary.bySymbol.has(h.symbol) ? ` · <span class="${tSummary.bySymbol.get(h.symbol) >= 0 ? 'up-text' : 'down-text'}">做T ${fmtMoney(tSummary.bySymbol.get(h.symbol), true)}</span>` : ''}</div>
        </td>
        <td class="num ${dirClass(pnl)}">
          <div>${state.showTotalMarketValue ? `${fmtMoney(pnl, true)} ` : ''}<span class="${dirClass(pnl)}">${fmtPct(pnlPct)}</span></div>
          <div class="muted mono">仓位 ${fmtNum(weight, 1)}%${state.showTotalMarketValue ? ` · ${fmtMoney(mv)}` : ''}</div>
        </td>
        <td>${renderSignalCell(h.symbol)}</td>
        <td class="num muted">${esc(rsiVal)} / ${esc(volRatio)}</td>
        <td>${spark}</td>
        <td class="actions-col">
          <button class="btn btn-ghost btn-xs" data-action="edit-holding" data-symbol="${esc(h.symbol)}">编辑</button>
          <button class="btn btn-ghost btn-xs" data-action="trade" data-symbol="${esc(h.symbol)}">交易</button>
          <button class="btn btn-ghost btn-xs" data-action="alert" data-symbol="${esc(h.symbol)}">预警</button>
          <button class="btn btn-danger-ghost btn-xs" data-action="remove-holding" data-symbol="${esc(h.symbol)}">删</button>
        </td>
      </tr>
    `;
  });

  const dividerRow = (displayedHoldings.length > 0 && displayedWatch.length > 0)
    ? [`<tr class="hw-divider-row"><td colspan="10"><span>自选监控 (${displayedWatch.length})</span></td></tr>`]
    : [];

  const watchRows = displayedWatch.map((sym, idx) => {
    const q = state.quotes[sym];
    const isFirst = idx === 0;
    const isLast = idx === displayedWatch.length - 1;
    if (!q || q.source === 'no_data' || !isFiniteNum(q.price)) {
      return `
        <tr>
          <td colspan="9" class="muted">${esc(q?.name || String(sym || '').toUpperCase())} · No Data（数据源暂不可用）</td>
          <td class="actions-col">
            <button class="btn btn-danger-ghost btn-xs" data-action="remove-watch" data-symbol="${esc(sym)}">删</button>
          </td>
        </tr>
      `;
    }
    const cls = dirClass(q.change);
    const spark = buildSparklineSvg(state.klines[sym], (Number(q.change) || 0) >= 0);
    const sig = state.signals[sym];
    const rsiVal = sig?.indicators?.rsi6 ?? '—';
    const volRatio = sig?.indicators?.volRatio ?? '—';

    const resHits = state.resonanceMap.get(sym);
    const resTag = resHits && resHits.length >= 2
      ? `<span class="resonance-badge ${resHits.length >= 3 ? 'high' : ''}" title="命中策略：${esc(resHits.join(' + '))}">🔥 ${resHits.length}共振</span>`
      : '';

    return `
      <tr class="${resTag ? 'resonance-row' : ''}">
        <td>
          <div class="stock-cell stock-link" data-kline-symbol="${esc(sym)}" data-kline-name="${esc(q.name)}" title="点击查看行情与K线">
            <div class="stock-name-row">
              <span>${esc(q.name)}</span>
              <span class="badge-board">${esc(q.board)}</span>
              ${resTag}
            </div>
            <div class="stock-code-row mono">${esc(q.symbol.toUpperCase())}</div>
          </div>
        </td>
        <td class="num ${cls}"><strong>${fmtNum(q.price)}</strong></td>
        <td class="num"><span class="pct-pill ${cls}">${fmtPct(q.changePct)}</span></td>
        ${fmtSpeedCell(sym)}
        <td class="num muted">未持仓</td>
        <td class="num muted">--</td>
        <td>${renderSignalCell(sym)}</td>
        <td class="num muted">${esc(rsiVal)} / ${esc(volRatio)}</td>
        <td>${spark}</td>
        <td class="actions-col">
          <button class="btn btn-ghost btn-xs" data-action="watch-top" data-symbol="${esc(sym)}" title="置顶" ${isFirst ? 'disabled' : ''}>置顶</button>
          <button class="btn btn-ghost btn-xs" data-action="watch-up" data-symbol="${esc(sym)}" title="上移一位" ${isFirst ? 'disabled' : ''}>↑</button>
          <button class="btn btn-ghost btn-xs" data-action="watch-down" data-symbol="${esc(sym)}" title="下移一位" ${isLast ? 'disabled' : ''}>↓</button>
          <button class="btn btn-ghost btn-xs" data-action="watch-bottom" data-symbol="${esc(sym)}" title="置底" ${isLast ? 'disabled' : ''}>置底</button>
          <button class="btn btn-ghost btn-xs" data-action="trade" data-symbol="${esc(sym)}">买</button>
          <button class="btn btn-danger-ghost btn-xs" data-action="remove-watch" data-symbol="${esc(sym)}">删</button>
        </td>
      </tr>
    `;
  });

  tbody.innerHTML = [...holdingRows, ...dividerRow, ...watchRows].join('');
}

function renderWatchlist() {
  // Handled inside unified renderHoldings()
}

function renderTrades() {
  const tbody = document.getElementById('trades-tbody');
  const allTrades = state.portfolio.trades || [];
  document.getElementById('count-trades').textContent = allTrades.length;

  const tBox = document.getElementById('t-profit-summary');
  if (tBox) {
    const tSum = computeTTradeSummary(allTrades);
    if (!tSum.count) {
      tBox.classList.add('hidden');
    } else {
      tBox.classList.remove('hidden');
      const totCls = tSum.totalPnl >= 0 ? 'up-text' : 'down-text';
      const chipsHtml = tSum.records.slice(0, 6).map(r => {
        const cls = r.pnl >= 0 ? 'up-text' : 'down-text';
        const dNum = isFiniteNum(r.diffPerShare) ? Number(r.diffPerShare) : null;
        const dSign = dNum !== null && dNum >= 0 ? '+' : '';
        return `<span class="t-chip mono">${esc(String(r.date || '').slice(5) || '—')} ${esc(r.name || '—')} ${esc(r.matched ?? '—')}股 (${dNum !== null ? `${dSign}${dNum.toFixed(2)}` : '—'}) <strong class="${cls}">${fmtMoney(r.pnl, true)}</strong></span>`;
      }).join('');
      tBox.innerHTML = `
        <div class="t-profit-head">
          <span>🎯 累计做 T 收益：<strong class="mono ${totCls}">${fmtMoney(tSum.totalPnl, true)}</strong></span>
          <span class="muted mono">共 ${tSum.count} 次 · 胜率 ${tSum.winRate}% (${tSum.wins}/${tSum.count})</span>
        </div>
        <div class="t-profit-chips">${chipsHtml}</div>
      `;
    }
  }

  const q = (state.tradeFilterText || '').trim().toLowerCase();
  const matchedSet = state.tradeFilterMatchedSymbols;
  const trades = q
    ? allTrades.filter(t => {
        const hay = `${t.symbol || ''} ${(t.symbol || '').slice(2)} ${t.name || ''} ${t.note || ''}`.toLowerCase();
        return hay.includes(q) || (matchedSet && matchedSet.has(t.symbol));
      })
    : allTrades;

  if (!trades.length) {
    tbody.innerHTML = `<tr><td colspan="8" class="empty-state">${q ? '未找到匹配的交易记录' : '暂无交易记录'}</td></tr>`;
    return;
  }

  tbody.innerHTML = trades.map(t => {
    const isBuy = t.side === 'BUY';
    const sharesText = isFiniteNum(t.shares) ? Number(t.shares).toLocaleString('zh-CN') : '—';
    return `
      <tr>
        <td class="mono muted">${esc(t.time || '—')}</td>
        <td><span class="pct-pill ${isBuy ? 'up' : 'down'}">${isBuy ? '买入' : '卖出'}</span></td>
        <td><span class="stock-link" data-kline-symbol="${esc(t.symbol)}" data-kline-name="${esc(t.name || t.symbol || '—')}" title="点击查看行情与K线"><strong>${esc(t.name || '—')}</strong> <span class="mono muted">${esc(String(t.symbol || '').toUpperCase() || '—')}</span></span></td>
        <td class="num">${fmtNum(t.price)}</td>
        <td class="num">${sharesText}</td>
        <td class="num">${fmtMoney(t.amount)}</td>
        <td class="muted">${esc(t.note || '-')}</td>
        <td class="num">
          <button class="btn btn-xs btn-ghost trade-edit-btn" data-trade-id="${esc(t.id)}">编辑</button>
          <button class="btn btn-xs btn-ghost trade-del-btn" data-trade-id="${esc(t.id)}" style="color:#f87171;">删除</button>
        </td>
      </tr>
    `;
  }).join('');
}

function renderAllocation(marketValue, cash, totalAssets, costFallbackSymbols = []) {
  const chartEl = document.getElementById('allocation-chart');
  const legendEl = document.getElementById('allocation-legend');
  const allocCard = document.getElementById('kpi-card-allocation');
  const fallbackSet = new Set(costFallbackSymbols || []);

  const slices = state.portfolio.holdings.map((h, i) => {
    const q = state.quotes[h.symbol];
    const hasQ = q && q.source !== 'no_data' && isFiniteNum(q.price) && Number(q.price) > 0;
    const isCostFallback = !hasQ || fallbackSet.has(h.symbol);
    const price = hasQ ? Number(q.price) : (isFiniteNum(h.avgCost) ? Number(h.avgCost) : 0);
    const shares = isFiniteNum(h.shares) ? Number(h.shares) : 0;
    const val = price * shares;
    return {
      symbol: h.symbol,
      label: q?.name || h.name || h.symbol || '—',
      value: val,
      color: DONUT_COLORS[i % (DONUT_COLORS.length - 1)],
      isCostFallback
    };
  });

  const fallbackLabels = slices.filter(s => s.isCostFallback).map(s => s.label);
  if (allocCard) {
    if (fallbackLabels.length) {
      allocCard.title = `以下持仓暂无有效行情，已按成本价估算：${fallbackLabels.join('、')}`;
    } else {
      allocCard.removeAttribute('title');
    }
  }

  if (cash > 0) {
    slices.push({ label: '可用现金', value: cash, color: '#475569', isCostFallback: false });
  }

  if (totalAssets <= 0 || !slices.length) {
    chartEl.innerHTML = `<div class="muted" style="font-size:11px;">--</div>`;
    legendEl.innerHTML = `<li class="muted" style="font-size:11px;">暂无资产数据</li>`;
    return;
  }

  const r = 18;
  const cx = 24;
  const cy = 24;
  const circumference = 2 * Math.PI * r;
  let offset = 0;

  const circles = slices.map(s => {
    const pct = totalAssets > 0 && isFiniteNum(s.value) ? Number(s.value) / totalAssets : 0;
    const dash = pct * circumference;
    const circle = `<circle cx="${cx}" cy="${cy}" r="${r}" fill="transparent" stroke="${s.color}" stroke-width="7" stroke-dasharray="${dash} ${circumference - dash}" stroke-dashoffset="${-offset}" transform="rotate(-90 ${cx} ${cy})" />`;
    offset += dash;
    return circle;
  }).join('');

  chartEl.innerHTML = `
    <svg width="48" height="48" viewBox="0 0 48 48">
      ${circles}
      <text x="24" y="27" text-anchor="middle" fill="#f1f5f9" font-size="10" font-weight="700">${totalAssets > 0 ? `${((marketValue / totalAssets) * 100).toFixed(0)}%` : '—'}</text>
    </svg>
  `;

  legendEl.innerHTML = slices.map(s => {
    const pct = totalAssets > 0 && isFiniteNum(s.value) ? `${((Number(s.value) / totalAssets) * 100).toFixed(1)}%` : '—';
    const costTag = s.isCostFallback ? `<span class="muted" title="暂无有效行情，按成本价估算">（按成本）</span>` : '';
    return `
      <li class="legend-item">
        <span class="legend-left ${s.symbol ? 'stock-link' : ''}" ${s.symbol ? `data-kline-symbol="${esc(s.symbol)}" data-kline-name="${esc(s.label)}" title="点击查看行情与K线"` : ''}><span class="legend-dot" style="background:${s.color}"></span>${esc(s.label)}${costTag}</span>
        <span class="mono">${pct}${state.showTotalMarketValue ? ` · ${fmtMoney(s.value)}` : ''}</span>
      </li>
    `;
  }).join('');
}

function renderAlerts() {
  const selectEl = document.getElementById('alert-symbol');
  const currentVal = selectEl.value;
  const symbols = [...new Set([
    ...state.portfolio.holdings.map(h => h.symbol),
    ...state.portfolio.watchlist
  ])];
  selectEl.innerHTML = symbols.map(sym => {
    const q = state.quotes[sym];
    const name = q ? q.name : sym;
    return `<option value="${esc(sym)}">${esc(name)} (${esc(sym.toUpperCase())})</option>`;
  }).join('');
  if (currentVal && symbols.includes(currentVal)) selectEl.value = currentVal;

  const alerts = state.portfolio.alerts || [];
  const activeCount = alerts.filter(a => a.enabled && !a.triggeredAt).length;
  document.getElementById('alert-active-count').textContent = `${activeCount} 条生效`;

  const rulesList = document.getElementById('alert-rules-list');
  if (!alerts.length) {
    rulesList.innerHTML = `<li class="muted" style="padding: 6px 0;">暂无监控规则</li>`;
  } else {
    rulesList.innerHTML = alerts.map(a => {
      const q = state.quotes[a.symbol];
      const name = q?.name || a.name || a.symbol || '—';
      const statusText = a.triggeredAt
        ? `已触发 ${a.triggeredDate ? a.triggeredDate + ' ' : ''}${a.triggeredAt}`
        : (a.enabled ? '监控中' : '已暂停');
      return `
        <li class="alert-item ${a.triggeredAt ? 'triggered' : ''}">
          <div>
            <div><strong>${esc(name)}</strong> <span class="muted">${esc(formatRuleLabel(a))}</span></div>
            <div class="muted">${esc(statusText)}</div>
          </div>
          <div class="btn-row">
            ${a.triggeredAt ? `<button class="btn btn-ghost btn-sm" data-action="reset-alert" data-id="${esc(a.id)}">重设</button>` : ''}
            <button class="btn btn-danger-ghost btn-sm" data-action="delete-alert" data-id="${esc(a.id)}">删</button>
          </div>
        </li>
      `;
    }).join('');
  }

  const dsSelectEl = document.getElementById('ds-symbol');
  if (dsSelectEl) {
    const prevDs = dsSelectEl.value;
    dsSelectEl.innerHTML = selectEl.innerHTML;
    if (prevDs && symbols.includes(prevDs)) dsSelectEl.value = prevDs;
  }

  const dynStops = state.portfolio.dynamicStops || [];
  const dsActiveCount = dynStops.filter(d => d.enabled && !d.triggeredAt).length;
  const dsCountEl = document.getElementById('ds-active-count');
  if (dsCountEl) dsCountEl.textContent = `${dsActiveCount} 条追踪中`;
  const dsListEl = document.getElementById('dynamic-stops-list');
  if (dsListEl) {
    if (!dynStops.length) {
      dsListEl.innerHTML = `<li class="muted" style="padding:6px 0;">暂无动态移动止盈止损规则</li>`;
    } else {
      dsListEl.innerHTML = dynStops.map(ds => {
        const q = state.quotes[ds.symbol];
        const name = q?.name || ds.name || ds.symbol || '—';
        const lockBadge = ds.breakevenLocked ? `<span class="badge badge-live" style="margin-left:6px;">已锁盈保本</span>` : '';
        const statusTxt = ds.triggeredAt
          ? `已触发 ${esc(ds.triggeredDate ? ds.triggeredDate + ' ' : '')}${esc(ds.triggeredAt)} (线 ¥${fmtNum(ds.stopPrice)})`
          : `动态止损 <strong>¥${fmtNum(ds.stopPrice)}</strong> · 动态止盈 <strong>¥${fmtNum(ds.targetPrice)}</strong> · 峰值 ¥${fmtNum(ds.peakPrice)}`;
        return `
          <li class="alert-item ${ds.triggeredAt ? 'triggered' : ''}">
            <div>
              <div><strong>${esc(name)}</strong> <span class="muted">止盈+${esc(ds.takeProfitStepPct ?? '—')}% / 止损-${esc(ds.trailDrawdownPct ?? '—')}%</span>${lockBadge}</div>
              <div class="muted mono" style="font-size:11.5px;">${statusTxt}</div>
            </div>
            <div class="btn-row">
              ${ds.triggeredAt ? `<button class="btn btn-ghost btn-sm" data-action="reset-ds" data-id="${esc(ds.id)}">重设</button>` : ''}
              <button class="btn btn-danger-ghost btn-sm" data-action="delete-ds" data-id="${esc(ds.id)}">删</button>
            </div>
          </li>
        `;
      }).join('');
    }
  }

  const histList = document.getElementById('alert-history-list');
  const hist = state.portfolio.alertHistory || [];
  if (!hist.length) {
    histList.innerHTML = `<li class="muted" style="padding: 6px 0;">暂无触发记录</li>`;
  } else {
    histList.innerHTML = hist.map(h => `
      <li class="alert-history-item">
        <div><strong>${esc(h.name || '—')} (${esc(h.code || '—')})</strong> · <span class="mono">${esc(h.time || '—')}</span></div>
        <div class="muted">${esc(h.rule || '—')} → 现价 ${isFiniteNum(h.price) ? `¥${fmtNum(h.price)}` : '—'} (${fmtPct(h.changePct)})</div>
      </li>
    `).join('');
  }
}

function renderPortfolioSelector() {
  const select = document.getElementById('portfolio-select');
  const list = state.portfolio.portfolios || [];
  if (!select) return;
  select.innerHTML = list.map(p =>
    `<option value="${esc(p.id)}" ${p.id === state.portfolio.activePortfolioId ? 'selected' : ''}>${esc(p.name)} (${esc(p.holdingsCount ?? (p.holdings || []).length)})</option>`
  ).join('');

  const manageList = document.getElementById('portfolio-manage-list');
  if (manageList) {
    manageList.innerHTML = list.map(p => {
      const isAct = p.id === state.portfolio.activePortfolioId;
      return `
        <li class="alert-item">
          <div>
            <strong>${esc(p.name)}</strong> ${isAct ? '<span class="badge badge-info">当前</span>' : ''}
            <div class="muted">现金 ${fmtMoney(p.cash)} · 持仓 ${(p.holdings || []).length} 只</div>
          </div>
          <div class="btn-row">
            ${!isAct ? `<button class="btn btn-ghost btn-xs pf-act-btn" data-id="${esc(p.id)}">切换</button>` : ''}
            <button class="btn btn-ghost btn-xs pf-ren-btn" data-id="${esc(p.id)}" data-name="${esc(p.name)}">改名</button>
            ${list.length > 1 ? `<button class="btn btn-danger-ghost btn-xs pf-del-btn" data-id="${esc(p.id)}">删</button>` : ''}
          </div>
        </li>
      `;
    }).join('');
  }
}

let riskTickerIdx = 0;
let riskTickerTick = 0;
let riskTickerTimer = null;

function renderHoldingsRiskTicker() {
  const el = document.getElementById('holdings-risk-ticker');
  if (!el) return;
  const holdings = state.portfolio.holdings || [];
  if (!holdings.length) {
    el.classList.add('hidden');
    return;
  }
  el.classList.remove('hidden');

  // Sort by risk severity first so dangerous holdings surface prominently while still rotating
  const rankLevel = lvl => (lvl === 'danger' ? 0 : lvl === 'warn' ? 1 : lvl === 'caution' ? 2 : 3);
  const items = [...holdings].sort((a, b) => {
    const ra = rankLevel(state.signals[a.symbol]?.indicators?.riskAlert?.level);
    const rb = rankLevel(state.signals[b.symbol]?.indicators?.riskAlert?.level);
    return ra - rb;
  });

  if (riskTickerIdx >= items.length) riskTickerIdx = 0;
  const h = items[riskTickerIdx];
  const q = state.quotes[h.symbol];
  const sig = state.signals[h.symbol];
  const ind = sig?.indicators || {};
  const risk = ind.riskAlert;
  const lvl = risk?.level || 'ok';
  const statusLabel = risk?.label || '🟢 量价正常';
  const hasPrice = q && q.source !== 'no_data' && isFiniteNum(q.price);
  const priceStr = hasPrice ? `¥${fmtNum(q.price)} (${fmtPct(q.changePct)})` : '';
  const rsiStr = `RSI6:${ind.rsi6 ?? '—'}/14:${ind.rsi14 ?? '—'}`;
  const volStr = `量比:${ind.volRatio ?? '—'}`;
  const reasonStr = risk?.detail || sig?.reasons?.[0] || '量价与布林带结构正常';

  el.className = `risk-ticker-bar level-${lvl}`;
  el.innerHTML = `
    <div class="risk-ticker-left">
      <span class="risk-ticker-tag">🛡️ 持仓风控${items.length > 1 ? ` ${riskTickerIdx + 1}/${items.length}` : ''}</span>
      <span class="risk-ticker-stock" data-kline-symbol="${esc(h.symbol)}" data-kline-name="${esc(q?.name || h.name || h.symbol)}" title="点击查看K线与VSA/BOLL风控图">
        <span>${esc(q?.name || h.name || h.symbol)}</span>
        <span class="mono muted">${esc(String(h.symbol || '').toUpperCase())}</span>
        ${priceStr ? `<span class="mono ${dirClass(q.changePct)}">${esc(priceStr)}</span>` : ''}
      </span>
      <span class="risk-ticker-status ${esc(lvl)}">${esc(statusLabel)}</span>
      <span class="risk-ticker-detail mono">${esc(rsiStr)} · ${esc(volStr)} · ${esc(reasonStr)}</span>
    </div>
    <div class="risk-ticker-actions">
      ${items.length > 1 ? `
        <button type="button" class="btn btn-ghost btn-xs" id="btn-risk-prev" title="上一只">‹</button>
        <button type="button" class="btn btn-ghost btn-xs" id="btn-risk-next" title="下一只">›</button>
      ` : ''}
    </div>
  `;

  el.querySelector('#btn-risk-prev')?.addEventListener('click', e => {
    e.stopPropagation();
    riskTickerIdx = (riskTickerIdx - 1 + items.length) % items.length;
    renderHoldingsRiskTicker();
  });
  el.querySelector('#btn-risk-next')?.addEventListener('click', e => {
    e.stopPropagation();
    riskTickerIdx = (riskTickerIdx + 1) % items.length;
    renderHoldingsRiskTicker();
  });
}

function startRiskTickerTimer() {
  if (riskTickerTimer) clearInterval(riskTickerTimer);
  riskTickerTimer = setInterval(async () => {
    const holdings = state.portfolio.holdings || [];
    if (!holdings.length) return;
    riskTickerTick += 1;
    if (holdings.length > 1) {
      riskTickerIdx = (riskTickerIdx + 1) % holdings.length;
    }
    if (riskTickerTick % 3 === 0) {
      await fetchWatchlistSignals();
    }
    renderHoldingsRiskTicker();
  }, 5000);
}

async function recalibrateDynamicStops(showNotice = false) {
  if (state.portfolioLoadFailed) {
    if (showNotice) showToast('无法校准', '组合数据尚未成功加载，请刷新页面重试', true);
    return;
  }
  const holdings = state.portfolio.holdings || [];
  if (!Array.isArray(state.portfolio.dynamicStops)) state.portfolio.dynamicStops = [];
  if (!Array.isArray(state.portfolio.dynamicStopOptOut)) state.portfolio.dynamicStopOptOut = [];
  const prevDsJson = JSON.stringify(state.portfolio.dynamicStops);
  const optOutSet = new Set(state.portfolio.dynamicStopOptOut);
  let changed = false;

  // Auto-ensure every non-opted-out held stock has a dynamic stop rule (default 5% / 5%)
  for (const h of holdings) {
    if (optOutSet.has(h.symbol)) continue;
    if (!state.portfolio.dynamicStops.some(d => d.symbol === h.symbol)) {
      const q = state.quotes[h.symbol];
      const curP = q?.price > 0 ? q.price : h.avgCost;
      state.portfolio.dynamicStops.push({
        id: `ds-${Date.now()}-${h.symbol}`,
        symbol: h.symbol,
        name: q?.name || h.name,
        enabled: true,
        baseCost: h.avgCost,
        trailDrawdownPct: 5,
        hardStopPct: 5,
        takeProfitStepPct: 5,
        peakPrice: Math.max(h.avgCost, curP),
        stopPrice: Number((curP * 0.95).toFixed(2)),
        targetPrice: Number((curP * 1.05).toFixed(2)),
        breakevenLocked: false,
        triggeredAt: null,
        triggeredDate: null
      });
      changed = true;
    }
  }

  for (const ds of state.portfolio.dynamicStops) {
    if (!ds.enabled) continue;
    const q = state.quotes[ds.symbol];
    if (!q || !Number.isFinite(q.price) || q.price <= 0) continue;
    const holding = holdings.find(h => h.symbol === ds.symbol);
    const baseCost = holding?.avgCost > 0 ? holding.avgCost : (ds.baseCost || q.price);
    const stopPct = Math.max(0.5, Number(ds.trailDrawdownPct) || 5);
    const tpPct = Math.max(0.5, Number(ds.takeProfitStepPct) || 5);

    const refPeak = Math.max(Number(ds.peakPrice) || 0, q.price, Number(q.high) || 0);
    if (refPeak > (Number(ds.peakPrice) || 0)) {
      ds.peakPrice = Number(refPeak.toFixed(2));
      changed = true;
    }

    // Recalculate dynamic stop (ratchets up only) and dynamic take-profit
    const nextStop = Number(Math.max(Number(ds.stopPrice) || 0, refPeak * (1 - stopPct / 100)).toFixed(2));
    const nextTarget = Number(Math.max(q.price * (1 + tpPct / 100), Number(ds.targetPrice) || 0).toFixed(2));
    if (nextStop > (Number(ds.stopPrice) || 0)) {
      ds.stopPrice = nextStop;
      ds.breakevenLocked = nextStop >= baseCost;
      changed = true;
    }
    if (nextTarget !== ds.targetPrice) {
      ds.targetPrice = nextTarget;
      changed = true;
    }
  }

  const nowStr = new Date().toLocaleTimeString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' });
  const lbl = document.getElementById('ds-last-adjust');
  if (lbl) lbl.textContent = `每5分钟自动校准 · 上次 ${nowStr}`;

  const saved = changed ? await savePortfolio({ dynamicStops: state.portfolio.dynamicStops }) : true;
  if (changed && !saved) {
    state.portfolio.dynamicStops = JSON.parse(prevDsJson);
  }
  renderAlerts();
  if (showNotice && saved) showToast('动态止盈止损已校准', `已按最新行情与基准幅度刷新 (${nowStr})`);
}

function renderAll() {
  renderPortfolioSelector();
  renderHoldingsRiskTicker();
  renderIndices();
  const { marketValue, cash, totalAssets, costFallbackSymbols } = renderKPIs();
  renderHoldings(totalAssets);
  renderWatchlist();
  renderTrades();
  renderAllocation(marketValue, cash, totalAssets, costFallbackSymbols);
  renderAlerts();
  if (portfolioRiskApi) {
    const pfSig = [
      state.portfolio.activePortfolioId || '',
      state.portfolio.cash ?? 0,
      ...(state.portfolio.holdings || []).map(h => `${h.symbol}:${h.shares}:${h.avgCost}`)
    ].join('|');
    portfolioRiskApi.refresh(false, pfSig);
  }
  if (document.getElementById('tab-quote')?.classList.contains('active')) {
    renderQuoteStockSidebar();
  }
}

// --- Modals & Actions ---
function openTradeModal(symbol = '', editTrade = null) {
  tradeSearchSeq += 1;
  tradePreviewSeq += 1;
  const modal = document.getElementById('trade-modal');
  const symInput = document.getElementById('trade-symbol');
  const priceInput = document.getElementById('trade-price');
  const sharesInput = document.getElementById('trade-shares');
  const noteInput = document.getElementById('trade-note');
  const dateInput = document.getElementById('trade-date');
  const preview = document.getElementById('trade-stock-preview');
  const dropdown = document.getElementById('trade-search-dropdown');
  const titleEl = modal.querySelector('.modal-header h3');
  const submitBtn = modal.querySelector('button[type="submit"]');

  if (dropdown) dropdown.classList.add('hidden');
  if (editTrade) {
    state.editingTradeId = editTrade.id;
    state.tradeResolvedSymbol = editTrade.symbol;
    state.tradeSide = editTrade.side === 'SELL' ? 'SELL' : 'BUY';
    document.querySelectorAll('#trade-modal .side-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.side === state.tradeSide);
    });
    symInput.value = `${(editTrade.symbol || '').slice(2)} ${editTrade.name || ''}`.trim();
    symInput.disabled = true;
    priceInput.value = editTrade.price;
    sharesInput.value = editTrade.shares;
    if (noteInput) noteInput.value = editTrade.note || '';
    if (dateInput) {
      const m = String(editTrade.time || '').replace(/\//g, '-').match(/^(\d{4}-\d{1,2}-\d{1,2})/);
      dateInput.value = m ? m[1].split('-').map((x, idx) => idx > 0 ? x.padStart(2, '0') : x).join('-') : getBeijingDateStr();
    }
    const q = state.quotes[editTrade.symbol];
    preview.textContent = q ? `${q.name} (${q.board}) · 当前现价 ¥${fmtNum(q.price)}` : (editTrade.name || '');
    if (titleEl) titleEl.textContent = '编辑交易记录';
    if (submitBtn) submitBtn.textContent = '保存修改';
  } else {
    state.editingTradeId = null;
    state.tradeResolvedSymbol = symbol || null;
    symInput.disabled = false;
    symInput.value = symbol ? symbol.slice(2) : '';
    const q = symbol ? state.quotes[symbol] : null;
    priceInput.value = q ? fmtNum(q.price) : '';
    sharesInput.value = 100;
    if (noteInput) noteInput.value = '';
    if (dateInput) dateInput.value = getBeijingDateStr();
    preview.textContent = q ? `${q.name} (${q.board}) · 当前现价 ¥${fmtNum(q.price)}` : '';
    if (titleEl) titleEl.textContent = '记录交易';
    if (submitBtn) submitBtn.textContent = '确认提交';
  }

  modal.classList.remove('hidden');
}

function openEditHoldingModal(symbol) {
  const h = state.portfolio.holdings.find(x => x.symbol === symbol);
  if (!h) return;
  editHoldingSearchSeq += 1;
  editHoldingPreviewSeq += 1;
  const modal = document.getElementById('edit-holding-modal');
  const origInput = document.getElementById('edit-holding-orig-symbol');
  const symInput = document.getElementById('edit-holding-symbol');
  const sharesInput = document.getElementById('edit-holding-shares');
  const costInput = document.getElementById('edit-holding-cost');
  const dateInput = document.getElementById('edit-holding-date');
  const syncCash = document.getElementById('edit-holding-sync-cash');
  const preview = document.getElementById('edit-holding-preview');
  const dropdown = document.getElementById('edit-holding-dropdown');

  state.editHoldingResolvedSymbol = h.symbol;
  origInput.value = h.symbol;
  symInput.value = `${h.code || h.symbol.slice(2)} ${h.name || ''}`.trim();
  sharesInput.value = h.shares;
  costInput.value = h.avgCost;
  dateInput.value = getHoldingStartDate(h) || getBeijingDateStr();
  syncCash.checked = false;
  if (dropdown) dropdown.classList.add('hidden');

  const q = state.quotes[h.symbol];
  preview.textContent = q
    ? `${q.name} (${q.board}) · 当前现价 ¥${fmtNum(q.price)}`
    : `${h.name || h.symbol} (${h.symbol.toUpperCase()})`;

  modal.classList.remove('hidden');
}

function closeModal(id) {
  document.getElementById(id).classList.add('hidden');
}

function setupPolling() {
  if (state.pollTimer) clearInterval(state.pollTimer);
  if (state.pollMs > 0) {
    state.pollTimer = setInterval(() => {
      if (!quotesInFlight) fetchQuotes();
    }, state.pollMs);
  }
}

function switchMainTab(tabName) {
  if (tabName !== 'quote') {
    state.lastNonQuoteTab = tabName;
    stopOrderbookPolling();
  }
  document.body.classList.toggle('quote-mode', tabName === 'quote');
  document.querySelectorAll('.tab-btn[data-tab]').forEach(b => {
    b.classList.toggle('active', b.dataset.tab === tabName);
  });
  document.querySelectorAll('.tab-content').forEach(c => {
    c.classList.toggle('active', c.id === `tab-${tabName}`);
  });
  if (tabName === 'quote' && state.klineModalSymbol) {
    startOrderbookPolling(state.klineModalSymbol);
  }
}

// --- Event Listeners ---
function bindEvents() {
  document.getElementById('hw-filter-pills')?.addEventListener('click', e => {
    const btn = e.target.closest('[data-hw-filter]');
    if (!btn) return;
    hwFilter = btn.dataset.hwFilter;
    document.querySelectorAll('#hw-filter-pills .chip-btn').forEach(b => b.classList.toggle('active', b === btn));
    renderAll();
  });

  // Main panel tabs
  document.querySelectorAll('.tab-btn[data-tab]').forEach(btn => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.tab;
      switchMainTab(tab);
      if (tab === 'quote' && !state.klineModalSymbol) {
        const defaultSym = state.portfolio.holdings?.[0]?.symbol || state.portfolio.watchlist?.[0] || 'sh000001';
        openKlineModal(defaultSym, state.quotes[defaultSym]?.name || '', state.signalPeriod || '15');
      }
    });
  });

  document.getElementById('btn-quote-back')?.addEventListener('click', () => {
    switchMainTab(state.lastNonQuoteTab || 'holdings');
  });

  document.getElementById('btn-lang-toggle')?.addEventListener('click', () => {
    const next = setLang(getLang() === 'zh' ? 'en' : 'zh');
    showToast(next === 'en' ? 'Language Switched' : '语言已切换', next === 'en' ? 'Interface switched to English' : '界面已切换为中文');
  });

  // Toolbar
  document.querySelector('#hw-table thead')?.addEventListener('click', e => {
    const th = e.target.closest('th.sortable');
    if (!th) return;
    const key = th.dataset.sort;
    if (hwSort.key !== key) {
      hwSort = { key, dir: 'desc' };
    } else if (hwSort.dir === 'desc') {
      hwSort = { key, dir: 'asc' };
    } else {
      hwSort = { key: null, dir: 'desc' };
    }
    renderAll();
  });

  document.getElementById('poll-interval').addEventListener('change', e => {
    state.pollMs = Number(e.target.value);
    setupPolling();
  });

  document.getElementById('btn-refresh-now').addEventListener('click', fetchQuotes);

  document.getElementById('btn-sim-toggle').addEventListener('click', e => {
    state.simMode = !state.simMode;
    e.currentTarget.textContent = `⚡ 模拟波动: ${state.simMode ? '开' : '关'}`;
    e.currentTarget.classList.toggle('active', state.simMode);
    fetchQuotes();
  });

  document.getElementById('btn-color-scheme').addEventListener('click', e => {
    state.colorScheme = state.colorScheme === 'cn' ? 'intl' : 'cn';
    document.body.classList.remove('scheme-cn', 'scheme-intl');
    document.body.classList.add(`scheme-${state.colorScheme}`);
    e.currentTarget.textContent = state.colorScheme === 'cn' ? '🎨 红涨绿跌' : '🎨 绿涨红跌';
  });

  document.getElementById('btn-privacy-toggle')?.addEventListener('click', async () => {
    const nextVal = !state.showTotalMarketValue;
    applyMarketValueVisibility(nextVal);
    renderAll();
    if (screenerDigestApi) screenerDigestApi.syncShowMarketValue(nextVal);
    try {
      const res = await fetch('/api/digest/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ showTotalMarketValue: nextVal })
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || `HTTP ${res.status}`);
      }
      showToast(nextVal ? '已显示总市值' : '已隐藏总市值', '主页与每日简报显示设置已同步保存');
    } catch (err) {
      showToast('保存失败', err.message, true);
    }
  });

  document.getElementById('btn-sound-toggle').addEventListener('click', e => {
    state.soundEnabled = !state.soundEnabled;
    e.currentTarget.textContent = `🔔 提示音: ${state.soundEnabled ? '开' : '关'}`;
  });

  document.getElementById('btn-desktop-notify').addEventListener('click', async () => {
    if (!('Notification' in window)) {
      showToast('提示', '当前浏览器不支持桌面通知');
      return;
    }
    const perm = await Notification.requestPermission();
    if (perm === 'granted') {
      showToast('通知已开启', '触发价格预警时将弹出桌面通知');
    } else {
      showToast('通知未授权', '请在浏览器设置中允许通知权限');
    }
  });

  // Modals close
  document.querySelectorAll('[data-close]').forEach(btn => {
    btn.addEventListener('click', () => closeModal(btn.dataset.close));
  });

  // Cash modal
  document.getElementById('index-strip')?.addEventListener('click', e => {
    const card = e.target.closest('.index-card[data-index-symbol]');
    if (!card) return;
    const navList = INDICES.map(s => ({ symbol: s, name: state.quotes[s]?.name || s }));
    openKlineModal(card.dataset.indexSymbol, card.dataset.indexName, '1m', navList);
  });

  document.getElementById('feed-health-indicator')?.addEventListener('click', e => {
    e.stopPropagation();
    document.getElementById('feed-health-popover')?.classList.toggle('hidden');
  });
  document.addEventListener('click', e => {
    const pop = document.getElementById('feed-health-popover');
    if (pop && !e.target.closest('.feed-health-wrap')) {
      pop.classList.add('hidden');
    }
    if (!e.target.closest('button, a, input, select')) {
      const stockEl = e.target.closest('[data-kline-symbol]');
      if (stockEl) {
        openKlineModal(stockEl.dataset.klineSymbol, stockEl.dataset.klineName || '');
      }
    }
  });

  document.getElementById('btn-edit-cash').addEventListener('click', () => {
    document.getElementById('cash-input').value = Number(state.portfolio.cash || 0).toFixed(2);
    document.getElementById('cash-modal').classList.remove('hidden');
  });

  document.getElementById('cash-form').addEventListener('submit', async e => {
    e.preventDefault();
    const prevCash = state.portfolio.cash;
    state.portfolio.cash = Math.max(0, Number(document.getElementById('cash-input').value) || 0);
    const saved = await savePortfolio();
    if (!saved) {
      state.portfolio.cash = prevCash;
      return;
    }
    closeModal('cash-modal');
    renderAll();
    showToast('已更新', '可用现金余额已保存');
  });

  // Trade modal
  document.getElementById('btn-open-trade').addEventListener('click', () => openTradeModal());

  document.querySelectorAll('.side-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.side-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.tradeSide = btn.dataset.side;
    });
  });

  document.querySelectorAll('.chip-btn[data-shares]').forEach(btn => {
    btn.addEventListener('click', () => {
      document.getElementById('trade-shares').value = btn.dataset.shares;
    });
  });

  document.getElementById('btn-sell-all').addEventListener('click', () => {
    const sym = state.tradeResolvedSymbol || normalizeCodeInput(document.getElementById('trade-symbol').value);
    const h = state.portfolio.holdings.find(x => x.symbol === sym);
    if (h) document.getElementById('trade-shares').value = h.shares;
  });

  const tradeSymbolInput = document.getElementById('trade-symbol');
  const tradeDropdown = document.getElementById('trade-search-dropdown');
  let tradeSearchTimer = null;

  async function selectTradeStock(sym, fallbackName = '') {
    const seq = ++tradePreviewSeq;
    state.tradeResolvedSymbol = sym;
    const preview = document.getElementById('trade-stock-preview');
    if (tradeDropdown) tradeDropdown.classList.add('hidden');

    if (!state.quotes[sym]) {
      try {
        const res = await fetch(`/api/quotes?symbols=${encodeURIComponent(sym)}&mode=${state.simMode ? 'sim' : 'auto'}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (data.quotes?.[sym]) state.quotes[sym] = data.quotes[sym];
      } catch (err) {
        if (seq !== tradePreviewSeq || state.tradeResolvedSymbol !== sym) return;
        preview.textContent = fallbackName
          ? `${fallbackName} (${sym.toUpperCase()}) · 行情获取失败`
          : `${sym.toUpperCase()} · 行情获取失败 (${err?.message || '请手动输入价格'})`;
        return;
      }
    }
    if (seq !== tradePreviewSeq || state.tradeResolvedSymbol !== sym) return;
    const q = state.quotes[sym];
    if (q) {
      preview.textContent = `${q.name} (${q.board}) · 现价 ¥${fmtNum(q.price)}`;
      document.getElementById('trade-price').value = fmtNum(q.price);
    } else if (fallbackName) {
      preview.textContent = `${fallbackName} (${sym.toUpperCase()})`;
    }
  }

  tradeSymbolInput.addEventListener('input', e => {
    const raw = e.target.value.trim();
    const preview = document.getElementById('trade-stock-preview');
    state.tradeResolvedSymbol = null;
    tradeSearchSeq += 1;
    tradePreviewSeq += 1;
    clearTimeout(tradeSearchTimer);

    if (!raw) {
      preview.textContent = '';
      if (tradeDropdown) tradeDropdown.classList.add('hidden');
      return;
    }

    const directSym = /^\d{6}$/.test(raw) || /^(sh|sz|bj)\d{6}$/i.test(raw) ? normalizeCodeInput(raw) : null;
    if (directSym) {
      selectTradeStock(directSym);
      return;
    }

    const seq = tradeSearchSeq;
    tradeSearchTimer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/search?q=${encodeURIComponent(raw)}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (seq !== tradeSearchSeq || tradeSymbolInput.value.trim() !== raw) return;
        const results = data.results || [];
        if (!results.length) {
          tradeDropdown.innerHTML = `<div class="search-item muted">未找到匹配的股票（支持代码/名称/拼音首字母）</div>`;
        } else {
          tradeDropdown.innerHTML = results.map(r => `
            <div class="search-item" data-trade-pick="${esc(r.symbol)}" data-code="${esc(r.code)}" data-name="${esc(r.name)}">
              <div><strong>${esc(r.name)}</strong> <span class="mono muted">${esc(r.code)}</span></div>
              <span class="badge-board">${esc(r.board)}</span>
            </div>
          `).join('');
        }
        tradeDropdown.classList.remove('hidden');
      } catch (err) {
        if (seq !== tradeSearchSeq || tradeSymbolInput.value.trim() !== raw) return;
        if (tradeDropdown) {
          tradeDropdown.innerHTML = `<div class="search-item muted">搜索失败 (${esc(err?.message || '请求异常')})</div>`;
          tradeDropdown.classList.remove('hidden');
        }
      }
    }, 180);
  });

  tradeDropdown?.addEventListener('click', async e => {
    const item = e.target.closest('[data-trade-pick]');
    if (!item) return;
    const sym = item.dataset.tradePick;
    tradeSymbolInput.value = `${item.dataset.code} ${item.dataset.name}`;
    await selectTradeStock(sym, item.dataset.name);
  });

  // Filter trade history by code, name, or pinyin initials
  let tradeFilterTimer = null;
  document.getElementById('trades-search-input')?.addEventListener('input', e => {
    const val = e.target.value.trim();
    state.tradeFilterText = val;
    state.tradeFilterMatchedSymbols = null;
    tradeFilterSeq += 1;
    renderTrades();

    clearTimeout(tradeFilterTimer);
    if (!val) return;
    const seq = tradeFilterSeq;
    tradeFilterTimer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/search?q=${encodeURIComponent(val)}`);
        if (!res.ok) return;
        const data = await res.json();
        const matched = new Set((data.results || []).map(r => r.symbol));
        if (seq === tradeFilterSeq && state.tradeFilterText.trim() === val) {
          state.tradeFilterMatchedSymbols = matched;
          renderTrades();
        }
      } catch {
        // ignore
      }
    }, 180);
  });

  document.getElementById('trade-form').addEventListener('submit', async e => {
    e.preventDefault();
    const rawInput = document.getElementById('trade-symbol').value.trim();
    let sym = state.tradeResolvedSymbol || normalizeCodeInput(rawInput);
    if (!sym && rawInput) {
      try {
        const res = await fetch(`/api/search?q=${encodeURIComponent(rawInput)}`);
        if (res.ok) {
          const data = await res.json();
          if (data.results?.length) {
            sym = data.results[0].symbol;
            await selectTradeStock(sym, data.results[0].name);
          }
        }
      } catch {
        // ignore
      }
    }
    if (!sym) return showToast('股票未识别', '请输入 6 位股票代码、名称或拼音缩写并从下拉列表选择');

    const price = Number(document.getElementById('trade-price').value);
    const shares = Math.floor(Number(document.getElementById('trade-shares').value));
    const tradeDate = document.getElementById('trade-date')?.value || getBeijingDateStr();
    const note = document.getElementById('trade-note').value.trim();
    const syncCash = document.getElementById('trade-sync-cash').checked;
    if (price <= 0 || shares <= 0) return;

    const q = state.quotes[sym];
    const name = q ? q.name : `股票 ${sym.slice(2)}`;
    const amount = Number((price * shares).toFixed(2));
    const prevPortfolioJson = JSON.stringify(state.portfolio);
    const holdings = state.portfolio.holdings;
    const applyHoldingEffect = (side, qty, amt, dateStr, reverse = false) => {
      const idx = holdings.findIndex(h => h.symbol === sym);
      if (side === 'BUY' && !reverse) {
        if (idx >= 0) {
          const cur = holdings[idx];
          const newShares = cur.shares + qty;
          cur.avgCost = Number(((cur.avgCost * cur.shares + amt) / newShares).toFixed(3));
          cur.shares = newShares;
          if (!cur.openedAt || dateStr < cur.openedAt) cur.openedAt = dateStr;
        } else {
          holdings.push({ symbol: sym, code: sym.slice(2), name, shares: qty, avgCost: Number((amt / qty).toFixed(3)), openedAt: dateStr });
        }
        if (syncCash) state.portfolio.cash = Math.max(0, Number((state.portfolio.cash - amt).toFixed(2)));
        return true;
      }
      if (side === 'SELL' && !reverse) {
        if (idx < 0 || holdings[idx].shares < qty) return false;
        const cur = holdings[idx];
        const remShares = cur.shares - qty;
        if (remShares === 0) {
          holdings.splice(idx, 1);
        } else {
          // Moving-average cost basis: reduce total cost by avgCost * qty so unit cost stays unchanged
          const remCost = cur.avgCost * cur.shares - cur.avgCost * qty;
          cur.avgCost = Number((remCost / remShares).toFixed(3));
          cur.shares = remShares;
        }
        if (syncCash) state.portfolio.cash = Number((state.portfolio.cash + amt).toFixed(2));
        return true;
      }
      if (side === 'BUY' && reverse) {
        // Reversing a BUY: deduct original buy amount from cost basis
        if (idx < 0 || holdings[idx].shares < qty) return false;
        const cur = holdings[idx];
        const remShares = cur.shares - qty;
        if (remShares === 0) {
          holdings.splice(idx, 1);
        } else {
          const nextTotal = cur.avgCost * cur.shares - amt;
          cur.avgCost = nextTotal >= 0 ? Number((nextTotal / remShares).toFixed(3)) : cur.avgCost;
          cur.shares = remShares;
        }
        if (syncCash) state.portfolio.cash = Number((state.portfolio.cash + amt).toFixed(2));
        return true;
      }
      // Reversing a SELL: restore shares while keeping existing unit cost unchanged
      if (idx >= 0) {
        const cur = holdings[idx];
        cur.shares = cur.shares + qty;
        if (!cur.openedAt || dateStr < cur.openedAt) cur.openedAt = dateStr;
      } else {
        holdings.push({ symbol: sym, code: sym.slice(2), name, shares: qty, avgCost: Number((amt / qty).toFixed(3)), openedAt: dateStr });
      }
      if (syncCash) state.portfolio.cash = Math.max(0, Number((state.portfolio.cash - amt).toFixed(2)));
      return true;
    };

    if (state.editingTradeId) {
      const tIdx = state.portfolio.trades.findIndex(t => t.id === state.editingTradeId);
      if (tIdx < 0) return showToast('未找到原记录', '请刷新后重试');
      const old = state.portfolio.trades[tIdx];
      const oldDate = String(old.time || '').replace(/\//g, '-').slice(0, 10);
      const oldTimePart = String(old.time || '').slice(11) || '15:00:00';
      // Reverse old holding effect first; abort and restore snapshot if reversal fails
      if (!applyHoldingEffect(old.side, Number(old.shares), Number(old.amount), oldDate, true)) {
        state.portfolio = JSON.parse(prevPortfolioJson);
        renderAll();
        return showToast('回滚原交易失败', '当前持仓不足以撤销原交易记录，已中止修改', true);
      }
      if (!applyHoldingEffect(state.tradeSide, shares, amount, tradeDate, false)) {
        // Rollback to exact pre-edit snapshot if applying new trade fails
        state.portfolio = JSON.parse(prevPortfolioJson);
        renderAll();
        return showToast('持仓不足', '修改后的卖出股数不能大于当前持仓数量，已中止并回滚原交易', true);
      }
      state.portfolio.trades[tIdx] = {
        ...old,
        time: `${tradeDate} ${tradeDate === oldDate ? oldTimePart : '15:00:00'}`,
        side: state.tradeSide,
        shares,
        price,
        amount,
        note
      };
      state.portfolio.trades.sort((a, b) =>
        String(b.time || '').replace(/\//g, '-').localeCompare(String(a.time || '').replace(/\//g, '-'))
      );
      const saved = await savePortfolio();
      if (!saved) {
        state.portfolio = JSON.parse(prevPortfolioJson);
        renderAll();
        return;
      }
      state.editingTradeId = null;
      closeModal('trade-modal');
      await fetchQuotes();
      renderTrades();
      return showToast('交易已修改', `${state.tradeSide === 'BUY' ? '买入' : '卖出'} ${old.name || name} ${shares}股 @ ¥${fmtNum(price)}`);
    }

    if (!applyHoldingEffect(state.tradeSide, shares, amount, tradeDate, false)) {
      return showToast('持仓不足', '卖出股数不能大于当前持仓数量');
    }
    if (state.tradeSide === 'BUY' && !state.portfolio.watchlist.includes(sym)) {
      state.portfolio.watchlist.push(sym);
    }

    const todayStr = getBeijingDateStr();
    const timePart = tradeDate === todayStr
      ? new Date().toLocaleTimeString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' })
      : '15:00:00';
    state.portfolio.trades.unshift({
      id: `tr-${Date.now()}`,
      time: `${tradeDate} ${timePart}`,
      symbol: sym,
      name,
      side: state.tradeSide,
      shares,
      price,
      amount,
      note
    });
    state.portfolio.trades.sort((a, b) =>
      String(b.time || '').replace(/\//g, '-').localeCompare(String(a.time || '').replace(/\//g, '-'))
    );

    const saved = await savePortfolio();
    if (!saved) {
      state.portfolio = JSON.parse(prevPortfolioJson);
      renderAll();
      return;
    }
    closeModal('trade-modal');
    await fetchQuotes();
    showToast('交易已记录', `${state.tradeSide === 'BUY' ? '买入' : '卖出'} ${name} ${shares}股 @ ¥${fmtNum(price)}`);
  });

  // Trades table edit/delete delegation
  document.getElementById('trades-tbody')?.addEventListener('click', async e => {
    const editBtn = e.target.closest('.trade-edit-btn');
    if (editBtn) {
      const t = (state.portfolio.trades || []).find(x => x.id === editBtn.dataset.tradeId);
      if (t) openTradeModal(t.symbol, t);
      return;
    }
    const delBtn = e.target.closest('.trade-del-btn');
    if (delBtn) {
      const tIdx = (state.portfolio.trades || []).findIndex(x => x.id === delBtn.dataset.tradeId);
      if (tIdx < 0) return;
      const t = state.portfolio.trades[tIdx];
      if (!confirm(`确认删除这条交易记录？\n${t.time} ${t.side === 'BUY' ? '买入' : '卖出'} ${t.name} ${t.shares}股 @ ¥${t.price}`)) return;
      const prevPortfolioJson = JSON.stringify(state.portfolio);
      const holdings = state.portfolio.holdings;
      const hIdx = holdings.findIndex(h => h.symbol === t.symbol);
      if (t.side === 'BUY' && hIdx >= 0) {
        const cur = holdings[hIdx];
        const rem = cur.shares - Number(t.shares);
        if (rem <= 0) holdings.splice(hIdx, 1);
        else {
          cur.avgCost = Number(((cur.avgCost * cur.shares - Number(t.amount)) / rem).toFixed(3));
          cur.shares = rem;
        }
      } else if (t.side === 'SELL') {
        if (hIdx >= 0) {
          const cur = holdings[hIdx];
          cur.shares = cur.shares + Number(t.shares);
        } else {
          holdings.push({ symbol: t.symbol, code: t.symbol.slice(2), name: t.name, shares: Number(t.shares), avgCost: Number(t.price), openedAt: String(t.time || '').slice(0, 10) });
        }
      }
      state.portfolio.trades.splice(tIdx, 1);
      const saved = await savePortfolio();
      if (!saved) {
        state.portfolio = JSON.parse(prevPortfolioJson);
        renderAll();
        return;
      }
      await fetchQuotes();
      renderTrades();
      showToast('交易已删除', `${t.name} ${t.shares}股记录已移除并重算持仓`);
    }
  });

  // Table row action delegation
  document.body.addEventListener('click', async e => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;
    const sym = btn.dataset.symbol;

    if (action === 'edit-holding') {
      openEditHoldingModal(sym);
    } else if (action === 'trade') {
      openTradeModal(sym);
    } else if (action === 'kline') {
      openKlineModal(sym);
    } else if (action === 'alert') {
      document.getElementById('alert-symbol').value = sym;
      const q = state.quotes[sym];
      if (q) document.getElementById('alert-threshold').value = fmtNum(q.price * 1.03);
      document.getElementById('alert-threshold').focus();
    } else if (action === 'remove-holding') {
      const prevHoldings = [...state.portfolio.holdings];
      state.portfolio.holdings = state.portfolio.holdings.filter(h => h.symbol !== sym);
      if (!(await savePortfolio())) {
        state.portfolio.holdings = prevHoldings;
        return;
      }
      renderAll();
    } else if (action === 'watch-top' || action === 'watch-up' || action === 'watch-down' || action === 'watch-bottom') {
      const heldSet = new Set(state.portfolio.holdings.map(h => h.symbol));
      const watchOnly = state.portfolio.watchlist.filter(w => !heldSet.has(w));
      const heldInWatch = state.portfolio.watchlist.filter(w => heldSet.has(w));
      const idx = watchOnly.indexOf(sym);
      if (idx !== -1) {
        if (action === 'watch-top' && idx > 0) {
          watchOnly.splice(idx, 1);
          watchOnly.unshift(sym);
        } else if (action === 'watch-up' && idx > 0) {
          [watchOnly[idx - 1], watchOnly[idx]] = [watchOnly[idx], watchOnly[idx - 1]];
        } else if (action === 'watch-down' && idx < watchOnly.length - 1) {
          [watchOnly[idx], watchOnly[idx + 1]] = [watchOnly[idx + 1], watchOnly[idx]];
        } else if (action === 'watch-bottom' && idx < watchOnly.length - 1) {
          watchOnly.splice(idx, 1);
          watchOnly.push(sym);
        }
        const prevWatchlist = [...state.portfolio.watchlist];
        state.portfolio.watchlist = [...heldInWatch, ...watchOnly];
        if (!(await savePortfolio())) {
          state.portfolio.watchlist = prevWatchlist;
          return;
        }
        renderAll();
      }
    } else if (action === 'remove-watch') {
      const prevWatchlist = [...state.portfolio.watchlist];
      state.portfolio.watchlist = state.portfolio.watchlist.filter(w => w !== sym);
      if (!(await savePortfolio())) {
        state.portfolio.watchlist = prevWatchlist;
        return;
      }
      renderAll();
    } else if (action === 'delete-alert') {
      const prevAlerts = [...state.portfolio.alerts];
      state.portfolio.alerts = state.portfolio.alerts.filter(a => a.id !== btn.dataset.id);
      if (!(await savePortfolio())) {
        state.portfolio.alerts = prevAlerts;
        return;
      }
      renderAlerts();
    } else if (action === 'reset-alert') {
      const a = state.portfolio.alerts.find(x => x.id === btn.dataset.id);
      if (a) {
        const prevState = { triggeredAt: a.triggeredAt, triggeredDate: a.triggeredDate, enabled: a.enabled };
        a.triggeredAt = null;
        a.triggeredDate = null;
        a.enabled = true;
        if (!(await savePortfolio())) {
          Object.assign(a, prevState);
          return;
        }
        renderAlerts();
      }
    } else if (action === 'delete-ds') {
      const prevDsJson = JSON.stringify(state.portfolio.dynamicStops || []);
      const prevOptOut = [...(state.portfolio.dynamicStopOptOut || [])];
      const targetDs = (state.portfolio.dynamicStops || []).find(x => x.id === btn.dataset.id);
      state.portfolio.dynamicStops = (state.portfolio.dynamicStops || []).filter(x => x.id !== btn.dataset.id);
      if (!Array.isArray(state.portfolio.dynamicStopOptOut)) state.portfolio.dynamicStopOptOut = [];
      if (targetDs?.symbol && !state.portfolio.dynamicStopOptOut.includes(targetDs.symbol)) {
        state.portfolio.dynamicStopOptOut.push(targetDs.symbol);
      }
      const saved = await savePortfolio({
        dynamicStops: state.portfolio.dynamicStops,
        dynamicStopOptOut: state.portfolio.dynamicStopOptOut
      });
      if (!saved) {
        state.portfolio.dynamicStops = JSON.parse(prevDsJson);
        state.portfolio.dynamicStopOptOut = prevOptOut;
        return;
      }
      renderAlerts();
    } else if (action === 'reset-ds') {
      const ds = (state.portfolio.dynamicStops || []).find(x => x.id === btn.dataset.id);
      if (ds) {
        const prevDsJson = JSON.stringify(state.portfolio.dynamicStops || []);
        const prevOptOut = [...(state.portfolio.dynamicStopOptOut || [])];
        const q = state.quotes[ds.symbol];
        ds.triggeredAt = null;
        ds.triggeredDate = null;
        if (q?.price > 0) ds.peakPrice = q.price;
        ds.enabled = true;
        if (!Array.isArray(state.portfolio.dynamicStopOptOut)) state.portfolio.dynamicStopOptOut = [];
        state.portfolio.dynamicStopOptOut = state.portfolio.dynamicStopOptOut.filter(s => s !== ds.symbol);
        const saved = await savePortfolio({
          dynamicStops: state.portfolio.dynamicStops,
          dynamicStopOptOut: state.portfolio.dynamicStopOptOut
        });
        if (!saved) {
          state.portfolio.dynamicStops = JSON.parse(prevDsJson);
          state.portfolio.dynamicStopOptOut = prevOptOut;
          return;
        }
        renderAlerts();
      }
    }
  });

  // Search box in Watchlist
  const searchInput = document.getElementById('stock-search-input');
  const dropdown = document.getElementById('search-dropdown');
  let searchTimer = null;

  searchInput.addEventListener('input', () => {
    clearTimeout(searchTimer);
    watchlistSearchSeq += 1;
    const seq = watchlistSearchSeq;
    const q = searchInput.value.trim();
    if (!q) {
      dropdown.classList.add('hidden');
      return;
    }
    searchTimer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/search?q=${encodeURIComponent(q)}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (seq !== watchlistSearchSeq || searchInput.value.trim() !== q) return;
        const results = data.results || [];
        if (!results.length) {
          dropdown.innerHTML = `<div class="search-item muted">未找到匹配的 A 股代码或名称</div>`;
        } else {
          dropdown.innerHTML = results.map(r => `
            <div class="search-item" data-pick-symbol="${esc(r.symbol)}">
              <div><strong>${esc(r.name)}</strong> <span class="mono muted">${esc(r.code)}</span></div>
              <span class="badge-board">${esc(r.board)}</span>
            </div>
          `).join('');
        }
        dropdown.classList.remove('hidden');
      } catch (err) {
        if (seq !== watchlistSearchSeq || searchInput.value.trim() !== q) return;
        dropdown.innerHTML = `<div class="search-item muted">搜索失败 (${esc(err?.message || '请求异常')})</div>`;
        dropdown.classList.remove('hidden');
      }
    }, 180);
  });

  dropdown.addEventListener('click', async e => {
    const item = e.target.closest('[data-pick-symbol]');
    if (!item) return;
    const sym = item.dataset.pickSymbol;
    if (!state.portfolio.watchlist.includes(sym)) {
      const prevWatchlist = [...state.portfolio.watchlist];
      state.portfolio.watchlist.push(sym);
      const saved = await savePortfolio({ watchlist: state.portfolio.watchlist });
      if (!saved) {
        state.portfolio.watchlist = prevWatchlist;
        return;
      }
      await ensureKlinesForWatchlist();
      await fetchQuotes();
      showToast('已加入自选', sym.toUpperCase());
    }
    searchInput.value = '';
    dropdown.classList.add('hidden');
  });

  document.addEventListener('click', e => {
    if (!e.target.closest('.search-box')) {
      dropdown.classList.add('hidden');
      tradeDropdown?.classList.add('hidden');
      document.getElementById('edit-holding-dropdown')?.classList.add('hidden');
    }
  });

  // Edit Holding Modal search & submit
  const editSymInput = document.getElementById('edit-holding-symbol');
  const editDropdown = document.getElementById('edit-holding-dropdown');
  let editSearchTimer = null;

  async function selectEditHoldingStock(sym, fallbackName = '') {
    const seq = ++editHoldingPreviewSeq;
    state.editHoldingResolvedSymbol = sym;
    const preview = document.getElementById('edit-holding-preview');
    if (editDropdown) editDropdown.classList.add('hidden');
    if (!state.quotes[sym]) {
      try {
        const res = await fetch(`/api/quotes?symbols=${encodeURIComponent(sym)}&mode=${state.simMode ? 'sim' : 'auto'}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (data.quotes?.[sym]) state.quotes[sym] = data.quotes[sym];
      } catch (err) {
        if (seq !== editHoldingPreviewSeq || state.editHoldingResolvedSymbol !== sym) return;
        preview.textContent = fallbackName
          ? `${fallbackName} (${sym.toUpperCase()}) · 行情获取失败`
          : `${sym.toUpperCase()} · 行情获取失败 (${err?.message || '请求异常'})`;
        return;
      }
    }
    if (seq !== editHoldingPreviewSeq || state.editHoldingResolvedSymbol !== sym) return;
    const q = state.quotes[sym];
    preview.textContent = q
      ? `${q.name} (${q.board}) · 当前现价 ¥${fmtNum(q.price)}`
      : `${fallbackName || sym} (${sym.toUpperCase()})`;
  }

  editSymInput?.addEventListener('input', e => {
    const raw = e.target.value.trim();
    const preview = document.getElementById('edit-holding-preview');
    state.editHoldingResolvedSymbol = null;
    editHoldingSearchSeq += 1;
    editHoldingPreviewSeq += 1;
    clearTimeout(editSearchTimer);

    if (!raw) {
      preview.textContent = '';
      editDropdown?.classList.add('hidden');
      return;
    }

    const directSym = /^\d{6}$/.test(raw) || /^(sh|sz|bj)\d{6}$/i.test(raw) ? normalizeCodeInput(raw) : null;
    if (directSym) {
      selectEditHoldingStock(directSym);
      return;
    }

    const seq = editHoldingSearchSeq;
    editSearchTimer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/search?q=${encodeURIComponent(raw)}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (seq !== editHoldingSearchSeq || editSymInput.value.trim() !== raw) return;
        const results = data.results || [];
        if (!results.length) {
          editDropdown.innerHTML = `<div class="search-item muted">未找到匹配的股票（支持代码/名称/拼音首字母）</div>`;
        } else {
          editDropdown.innerHTML = results.map(r => `
            <div class="search-item" data-edit-pick="${esc(r.symbol)}" data-code="${esc(r.code)}" data-name="${esc(r.name)}">
              <div><strong>${esc(r.name)}</strong> <span class="mono muted">${esc(r.code)}</span></div>
              <span class="badge-board">${esc(r.board)}</span>
            </div>
          `).join('');
        }
        editDropdown.classList.remove('hidden');
      } catch (err) {
        if (seq !== editHoldingSearchSeq || editSymInput.value.trim() !== raw) return;
        if (editDropdown) {
          editDropdown.innerHTML = `<div class="search-item muted">搜索失败 (${esc(err?.message || '请求异常')})</div>`;
          editDropdown.classList.remove('hidden');
        }
      }
    }, 180);
  });

  editDropdown?.addEventListener('click', async e => {
    const item = e.target.closest('[data-edit-pick]');
    if (!item) return;
    editSymInput.value = `${item.dataset.code} ${item.dataset.name}`;
    await selectEditHoldingStock(item.dataset.editPick, item.dataset.name);
  });

  document.getElementById('edit-holding-form')?.addEventListener('submit', async e => {
    e.preventDefault();
    const origSym = document.getElementById('edit-holding-orig-symbol').value;
    const holdings = state.portfolio.holdings;
    const idx = holdings.findIndex(h => h.symbol === origSym);
    if (idx < 0) return showToast('错误', '未找到要修改的持仓', true);

    const rawInput = editSymInput.value.trim();
    let newSym = state.editHoldingResolvedSymbol || normalizeCodeInput(rawInput);
    if (!newSym && rawInput) {
      try {
        const res = await fetch(`/api/search?q=${encodeURIComponent(rawInput)}`);
        if (res.ok) {
          const data = await res.json();
          if (data.results?.length) {
            newSym = data.results[0].symbol;
            await selectEditHoldingStock(newSym, data.results[0].name);
          }
        }
      } catch {
        // ignore
      }
    }
    if (!newSym) return showToast('股票未识别', '请输入 6 位股票代码、名称或拼音缩写');

    if (newSym !== origSym && holdings.some(h => h.symbol === newSym)) {
      return showToast('股票重复', '持仓列表中已存在目标股票，请通过交易加减仓合并', true);
    }

    const shares = Math.floor(Number(document.getElementById('edit-holding-shares').value));
    const avgCost = Number(document.getElementById('edit-holding-cost').value);
    const openedAt = document.getElementById('edit-holding-date').value || getBeijingDateStr();
    const syncCash = document.getElementById('edit-holding-sync-cash').checked;
    if (shares <= 0 || avgCost <= 0) return;

    const prevPortfolioJson = JSON.stringify(state.portfolio);
    const oldCostTotal = holdings[idx].shares * holdings[idx].avgCost;
    const newCostTotal = shares * avgCost;
    if (syncCash) {
      state.portfolio.cash = Math.max(0, Number((state.portfolio.cash - (newCostTotal - oldCostTotal)).toFixed(2)));
    }

    const q = state.quotes[newSym];
    const resolvedName = q ? q.name : (newSym === origSym ? holdings[idx].name : `股票 ${newSym.slice(2)}`);
    holdings[idx] = {
      ...holdings[idx],
      symbol: newSym,
      code: newSym.slice(2),
      name: resolvedName,
      shares,
      avgCost: Number(avgCost.toFixed(3)),
      openedAt
    };

    if (!state.portfolio.watchlist.includes(newSym)) {
      state.portfolio.watchlist.push(newSym);
    }

    const saved = await savePortfolio();
    if (!saved) {
      state.portfolio = JSON.parse(prevPortfolioJson);
      renderAll();
      return;
    }
    closeModal('edit-holding-modal');
    await fetchQuotes();
    showToast('持仓已更新', `${resolvedName}：${shares}股 · 成本 ¥${fmtNum(avgCost)} · 建仓 ${openedAt}`);
  });

  document.getElementById('btn-recalibrate-ds')?.addEventListener('click', () => {
    recalibrateDynamicStops(true);
  });

  document.getElementById('dynamic-stop-form')?.addEventListener('submit', async e => {
    e.preventDefault();
    const sym = document.getElementById('ds-symbol')?.value;
    if (!sym) return;
    const q = state.quotes[sym];
    const h = (state.portfolio.holdings || []).find(x => x.symbol === sym);
    const baseCost = h?.avgCost > 0 ? h.avgCost : (q?.price || 0);
    const curPrice = q?.price > 0 ? q.price : baseCost;
    const trailDrawdownPct = Math.max(1, Number(document.getElementById('ds-trail-pct')?.value) || 5);
    const takeProfitStepPct = Math.max(1, Number(document.getElementById('ds-step-pct')?.value) || 5);
    const stopPrice = Number((curPrice * (1 - trailDrawdownPct / 100)).toFixed(2));
    const targetPrice = Number((curPrice * (1 + takeProfitStepPct / 100)).toFixed(2));

    if (!Array.isArray(state.portfolio.dynamicStops)) state.portfolio.dynamicStops = [];
    if (!Array.isArray(state.portfolio.dynamicStopOptOut)) state.portfolio.dynamicStopOptOut = [];
    const prevDsJson = JSON.stringify(state.portfolio.dynamicStops);
    const prevOptOut = [...state.portfolio.dynamicStopOptOut];
    state.portfolio.dynamicStopOptOut = state.portfolio.dynamicStopOptOut.filter(s => s !== sym);
    const existing = state.portfolio.dynamicStops.find(d => d.symbol === sym);
    if (existing) {
      existing.trailDrawdownPct = trailDrawdownPct;
      existing.hardStopPct = trailDrawdownPct;
      existing.takeProfitStepPct = takeProfitStepPct;
      existing.baseCost = baseCost;
      existing.peakPrice = Math.max(existing.peakPrice || 0, curPrice);
      existing.stopPrice = stopPrice;
      existing.targetPrice = targetPrice;
      existing.triggeredAt = null;
      existing.triggeredDate = null;
      existing.enabled = true;
    } else {
      state.portfolio.dynamicStops.unshift({
        id: `ds-${Date.now()}`,
        symbol: sym,
        name: q?.name || h?.name || sym,
        enabled: true,
        baseCost,
        trailDrawdownPct,
        hardStopPct: trailDrawdownPct,
        takeProfitStepPct,
        peakPrice: curPrice,
        stopPrice,
        targetPrice,
        breakevenLocked: false,
        triggeredAt: null,
        triggeredDate: null
      });
    }
    const saved = await savePortfolio({
      dynamicStops: state.portfolio.dynamicStops,
      dynamicStopOptOut: state.portfolio.dynamicStopOptOut
    });
    if (!saved) {
      state.portfolio.dynamicStops = JSON.parse(prevDsJson);
      state.portfolio.dynamicStopOptOut = prevOptOut;
      return;
    }
    evaluateAlerts();
    renderAlerts();
    showToast('动态止盈止损已更新', `${q?.name || sym} · 止损 ¥${fmtNum(stopPrice)} (-${trailDrawdownPct}%) · 止盈 ¥${fmtNum(targetPrice)} (+${takeProfitStepPct}%)`);
  });

  // Alert form
  document.getElementById('alert-form').addEventListener('submit', async e => {
    e.preventDefault();
    const sym = document.getElementById('alert-symbol').value;
    const type = document.getElementById('alert-type').value;
    const threshold = Number(document.getElementById('alert-threshold').value);
    if (!sym || Number.isNaN(threshold)) return;

    const q = state.quotes[sym];
    const prevAlerts = [...state.portfolio.alerts];
    state.portfolio.alerts.unshift({
      id: `al-${Date.now()}`,
      symbol: sym,
      name: q ? q.name : sym,
      type,
      threshold,
      enabled: true,
      triggeredAt: null,
      createdAt: new Date().toISOString()
    });
    if (!(await savePortfolio())) {
      state.portfolio.alerts = prevAlerts;
      return;
    }
    document.getElementById('alert-threshold').value = '';
    renderAlerts();
    evaluateAlerts();
    showToast('预警已添加', `${q ? q.name : sym} 监控规则已生效`);
  });

  document.getElementById('btn-clear-alert-history').addEventListener('click', async () => {
    const prevHist = [...state.portfolio.alertHistory];
    state.portfolio.alertHistory = [];
    if (!(await savePortfolio())) {
      state.portfolio.alertHistory = prevHist;
      return;
    }
    renderAlerts();
  });

  // Export / Import / Reset
  document.getElementById('btn-export-json').addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(state.portfolio, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `a-share-portfolio-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  });

  document.getElementById('input-import-json').addEventListener('change', async e => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      if (Array.isArray(parsed.holdings)) {
        const prevPortfolio = state.portfolio;
        state.portfolio = {
          ...parsed,
          dynamicStops: Array.isArray(parsed.dynamicStops) ? parsed.dynamicStops : [],
          dynamicStopOptOut: Array.isArray(parsed.dynamicStopOptOut) ? parsed.dynamicStopOptOut : []
        };
        const saved = await savePortfolio();
        if (!saved) {
          state.portfolio = prevPortfolio;
          renderAll();
          e.target.value = '';
          return;
        }
        await ensureKlinesForWatchlist();
        await fetchQuotes();
        showToast('导入成功', '持仓与监控数据已恢复');
      }
    } catch {
      showToast('导入失败', 'JSON 文件格式无效');
    }
    e.target.value = '';
  });

  document.getElementById('btn-reset-demo').addEventListener('click', async () => {
    if (!window.confirm('确认要恢复为默认 A 股示例组合吗？\n当前持仓数据将先自动备份至 .bak-* 文件，确认继续？')) {
      return;
    }
    try {
      const res = await fetch('/api/portfolio/reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: true })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.portfolio) {
        return showToast('重置失败', data.error || `HTTP ${res.status}`, true);
      }
      state.portfolio = data.portfolio;
      state.portfolioLoadFailed = false;
      state.portfolioError = null;
      renderPortfolioErrorBanner();
      await ensureKlinesForWatchlist();
      await fetchQuotes();
      const backupNote = data.backupPath ? `（已备份至 ${data.backupPath}）` : '';
      showToast('已重置', `已恢复为默认 A 股示例组合${backupNote}`);
    } catch (err) {
      showToast('重置失败', err?.message || '请求异常', true);
    }
  });

  // Short-term signal controls & K-line modal
  document.getElementById('signal-period').addEventListener('change', async e => {
    state.signalPeriod = e.target.value;
    state.lastNotifiedSignal = {};
    await fetchWatchlistSignals();
    renderAll();
  });

  document.getElementById('btn-auto-signal').addEventListener('click', e => {
    state.autoSignalNotify = !state.autoSignalNotify;
    e.currentTarget.textContent = `📡 买卖点提醒: ${state.autoSignalNotify ? '开' : '关'}`;
    e.currentTarget.classList.toggle('active', state.autoSignalNotify);
  });

  const toastDismissSel = document.getElementById('toast-dismiss-select');
  if (toastDismissSel) {
    toastDismissSel.value = String(state.toastAutoDismissSec);
    toastDismissSel.addEventListener('change', e => {
      const sec = Math.max(0, Number(e.target.value) || 0);
      state.toastAutoDismissSec = sec;
      localStorage.setItem('toastAutoDismissSec', String(sec));
      showToast('弹窗设置已保存', sec > 0 ? `预警弹窗将在 ${sec >= 60 ? `${sec / 60}分钟` : `${sec}秒`} 后自动关闭` : '预警弹窗已设为常驻不自动关闭');
    });
  }

  document.getElementById('kline-period-pills').addEventListener('click', async e => {
    const btn = e.target.closest('[data-period]');
    if (!btn || !state.klineModalSymbol) return;
    document.querySelectorAll('#kline-period-pills .chip-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    await loadAndRenderKlineModal(state.klineModalSymbol, btn.dataset.period);
  });

  document.getElementById('kline-main-ind-pills')?.addEventListener('click', e => {
    const tdBtn = e.target.closest('#kline-td9-toggle');
    if (tdBtn) {
      state.klineShowTd9 = !(state.klineShowTd9 !== false);
      tdBtn.classList.toggle('active', state.klineShowTd9);
      localStorage.setItem('klineShowTd9', state.klineShowTd9 ? '1' : '0');
      rerenderCurrentChartPro();
      return;
    }
    const btn = e.target.closest('[data-main-ind]');
    if (!btn) return;
    state.klineMainInd = btn.dataset.mainInd;
    document.querySelectorAll('#kline-main-ind-pills .chip-btn').forEach(b => b.classList.toggle('active', b === btn));
    rerenderCurrentChartPro();
  });

  document.getElementById('kline-sub-ind-pills')?.addEventListener('click', e => {
    const btn = e.target.closest('[data-sub-ind]');
    if (!btn) return;
    state.klineSubInd = btn.dataset.subInd;
    document.querySelectorAll('#kline-sub-ind-pills .chip-btn').forEach(b => b.classList.toggle('active', b === btn));
    rerenderCurrentChartPro();
  });

  document.getElementById('kline-overlay-select')?.addEventListener('change', async e => {
    const val = e.target.value;
    const customWrap = document.getElementById('kline-overlay-custom-wrap');
    const customInput = document.getElementById('kline-overlay-custom');
    const customDd = document.getElementById('kline-overlay-dropdown');
    if (val === 'custom') {
      customWrap?.classList.remove('hidden');
      customInput?.focus();
      return;
    }
    overlaySearchSeq += 1;
    customWrap?.classList.add('hidden');
    customDd?.classList.add('hidden');
    state.klineOverlaySymbol = val;
    if (state.klineModalSymbol) {
      await loadAndRenderKlineModal(state.klineModalSymbol, state.klineModalPeriod || '15');
    }
  });

  const ovCustomInput = document.getElementById('kline-overlay-custom');
  const ovCustomDd = document.getElementById('kline-overlay-dropdown');
  let ovSearchTimer = null;

  const selectOverlayItem = async (sym, name) => {
    if (!sym) return;
    if (name) OVERLAY_NAMES[sym] = name;
    state.klineOverlaySymbol = sym;
    if (ovCustomInput) ovCustomInput.value = name || sym;
    ovCustomDd?.classList.add('hidden');
    if (state.klineModalSymbol) {
      await loadAndRenderKlineModal(state.klineModalSymbol, state.klineModalPeriod || '15');
    }
  };

  ovCustomInput?.addEventListener('input', () => {
    clearTimeout(ovSearchTimer);
    overlaySearchSeq += 1;
    const seq = overlaySearchSeq;
    const q = ovCustomInput.value.trim();
    if (!q) {
      ovCustomDd?.classList.add('hidden');
      return;
    }
    ovSearchTimer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/search?q=${encodeURIComponent(q)}&includeOverlay=1`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (seq !== overlaySearchSeq || ovCustomInput.value.trim() !== q) return;
        const items = data.results || [];
        if (!items.length) {
          ovCustomDd.innerHTML = '<div class="search-item muted">未找到匹配板块/品种</div>';
          ovCustomDd.classList.remove('hidden');
          return;
        }
        ovCustomDd.innerHTML = items.map(s => `
          <div class="search-item" data-ov-sym="${esc(s.symbol)}" data-ov-name="${esc(s.name)}">
            <div><strong>${esc(s.name)}</strong> <span class="mono muted">${esc(s.code)}</span></div>
            <span class="board-badge">${esc(s.board)}</span>
          </div>
        `).join('');
        ovCustomDd.classList.remove('hidden');
      } catch {
        if (seq !== overlaySearchSeq || ovCustomInput.value.trim() !== q) return;
        ovCustomDd?.classList.add('hidden');
      }
    }, 180);
  });

  ovCustomDd?.addEventListener('click', async e => {
    const item = e.target.closest('.search-item[data-ov-sym]');
    if (!item) return;
    await selectOverlayItem(item.dataset.ovSym, item.dataset.ovName);
  });

  ovCustomInput?.addEventListener('keydown', async e => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const first = ovCustomDd?.querySelector('.search-item[data-ov-sym]');
    if (first && !ovCustomDd.classList.contains('hidden')) {
      await selectOverlayItem(first.dataset.ovSym, first.dataset.ovName);
      return;
    }
    const q = ovCustomInput.value.trim();
    const norm = normalizeCodeInput(q);
    if (norm) {
      await selectOverlayItem(norm, '');
      return;
    }
    try {
      const res = await fetch(`/api/search?q=${encodeURIComponent(q)}&includeOverlay=1`);
      if (res.ok) {
        const data = await res.json();
        if (data.results?.length) {
          await selectOverlayItem(data.results[0].symbol, data.results[0].name);
        }
      }
    } catch {
      // ignore
    }
  });

  document.getElementById('kline-btn-pan-left')?.addEventListener('click', () => {
    const total = state.klineLastData?.bars?.length || 0;
    const vis = state.klineVisibleCount || 60;
    const maxOffset = Math.max(0, total - vis);
    const step = Math.max(10, Math.floor(vis / 3));
    state.klineViewOffset = Math.min(maxOffset, (state.klineViewOffset || 0) + step);
    rerenderCurrentChartPro();
  });

  document.getElementById('kline-btn-pan-right')?.addEventListener('click', () => {
    const vis = state.klineVisibleCount || 60;
    const step = Math.max(10, Math.floor(vis / 3));
    state.klineViewOffset = Math.max(0, (state.klineViewOffset || 0) - step);
    rerenderCurrentChartPro();
  });

  document.getElementById('kline-btn-pan-latest')?.addEventListener('click', () => {
    state.klineViewOffset = 0;
    rerenderCurrentChartPro();
  });

  document.getElementById('kline-btn-zoom-in')?.addEventListener('click', () => {
    const cur = state.klineVisibleCount || 60;
    state.klineVisibleCount = Math.max(24, cur - 15);
    rerenderCurrentChartPro();
  });

  document.getElementById('kline-btn-zoom-out')?.addEventListener('click', () => {
    const maxLen = state.klineLastData?.bars?.length || 320;
    const cur = state.klineVisibleCount || 60;
    state.klineVisibleCount = Math.min(maxLen, cur + 15);
    rerenderCurrentChartPro();
  });

  document.getElementById('kline-btn-watch')?.addEventListener('click', async () => {
    const sym = state.klineModalSymbol;
    if (!sym) return;
    const name = state.quotes[sym]?.name || state.klineModalName || sym;
    if (!state.portfolio.watchlist.includes(sym)) {
      const prevWatchlist = [...state.portfolio.watchlist];
      state.portfolio.watchlist.push(sym);
      const saved = await savePortfolio({ watchlist: state.portfolio.watchlist });
      if (!saved) {
        state.portfolio.watchlist = prevWatchlist;
        return;
      }
      await ensureKlinesForWatchlist();
      await fetchQuotes();
      showToast('已加入自选', `${name} 已加入自选监控`);
    } else {
      showToast('提示', `${name} 已在自选列表中`);
    }
  });

  document.getElementById('kline-btn-trade')?.addEventListener('click', () => {
    const sym = state.klineModalSymbol;
    if (!sym) return;
    openTradeModal(sym);
  });

  document.getElementById('kline-btn-prev')?.addEventListener('click', () => {
    stepKlineModalStock(-1);
  });

  document.getElementById('kline-btn-next')?.addEventListener('click', () => {
    stepKlineModalStock(1);
  });

  document.getElementById('kline-stock-select')?.addEventListener('change', e => {
    const idx = Number(e.target.value);
    if (Number.isInteger(idx)) jumpKlineModalStock(idx);
  });

  document.addEventListener('keydown', e => {
    const tabQuote = document.getElementById('tab-quote');
    if (!tabQuote || !tabQuote.classList.contains('active')) return;
    const tag = e.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      stepKlineModalStock(-1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      stepKlineModalStock(1);
    }
  });

  // Multi-portfolio switching & management
  document.getElementById('portfolio-select')?.addEventListener('change', async e => {
    const id = e.target.value;
    try {
      const res = await fetch(`/api/portfolios/${encodeURIComponent(id)}/activate`, { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.portfolio) {
        renderPortfolioSelector();
        return showToast('切换失败', data.error || `HTTP ${res.status}`, true);
      }
      state.portfolio = data.portfolio;
      state.portfolioLoadFailed = false;
      await fetchQuotes();
      showToast('已切换组合', `当前组合：${state.portfolio.activePortfolioName}`);
    } catch (err) {
      renderPortfolioSelector();
      showToast('切换失败', err?.message || '请求异常', true);
    }
  });

  document.getElementById('btn-manage-portfolios')?.addEventListener('click', () => {
    renderPortfolioSelector();
    document.getElementById('portfolio-modal').classList.remove('hidden');
  });

  document.getElementById('new-portfolio-form')?.addEventListener('submit', async e => {
    e.preventDefault();
    const name = document.getElementById('new-pf-name').value.trim();
    const cash = Number(document.getElementById('new-pf-cash').value) || 0;
    if (!name) return;
    try {
      const res = await fetch('/api/portfolios', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, cash })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.portfolio) {
        return showToast('创建失败', data.error || `HTTP ${res.status}`, true);
      }
      state.portfolio = data.portfolio;
      state.portfolioLoadFailed = false;
      document.getElementById('new-pf-name').value = '';
      await fetchQuotes();
      showToast('组合已创建', `已切换至「${name}」`);
    } catch (err) {
      showToast('创建失败', err?.message || '请求异常', true);
    }
  });

  document.getElementById('portfolio-manage-list')?.addEventListener('click', async e => {
    const actBtn = e.target.closest('.pf-act-btn');
    if (actBtn) {
      try {
        const res = await fetch(`/api/portfolios/${encodeURIComponent(actBtn.dataset.id)}/activate`, { method: 'POST' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.portfolio) return showToast('切换失败', data.error || `HTTP ${res.status}`, true);
        state.portfolio = data.portfolio;
        state.portfolioLoadFailed = false;
        await fetchQuotes();
      } catch (err) {
        showToast('切换失败', err?.message || '请求异常', true);
      }
      return;
    }
    const renBtn = e.target.closest('.pf-ren-btn');
    if (renBtn) {
      const nextName = window.prompt('输入新组合名称', renBtn.dataset.name);
      if (!nextName || !nextName.trim()) return;
      try {
        const res = await fetch(`/api/portfolios/${encodeURIComponent(renBtn.dataset.id)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: nextName.trim() })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.portfolio) return showToast('改名失败', data.error || `HTTP ${res.status}`, true);
        state.portfolio = data.portfolio;
        renderPortfolioSelector();
      } catch (err) {
        showToast('改名失败', err?.message || '请求异常', true);
      }
      return;
    }
    const delBtn = e.target.closest('.pf-del-btn');
    if (delBtn) {
      try {
        const res = await fetch(`/api/portfolios/${encodeURIComponent(delBtn.dataset.id)}`, { method: 'DELETE' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || data.error) return showToast('无法删除', data.error || `HTTP ${res.status}`, true);
        if (data.portfolio) {
          state.portfolio = data.portfolio;
          state.portfolioLoadFailed = false;
          await fetchQuotes();
          showToast('已删除', '投资组合已移除');
        }
      } catch (err) {
        showToast('删除失败', err?.message || '请求异常', true);
      }
    }
  });

  // Datasource settings & health check
  const PROVIDER_LABELS = {
    tencent: '腾讯财经 (稳定·带五档盘口)',
    sina: '新浪财经 (备用快照)',
    eastmoney: '东方财富 (字段全·K线佳)'
  };
  let dsQuoteOrder = ['tencent', 'sina', 'eastmoney'];
  let dsKlineOrder = ['tencent', 'sina', 'eastmoney'];

  function renderOrderList(elId, order, kind) {
    const ul = document.getElementById(elId);
    if (!ul) return;
    ul.innerHTML = order.map((key, idx) => `
      <li class="alert-item" style="padding:6px 8px;">
        <span style="font-size:12px;"><strong>${idx + 1}.</strong> ${esc(PROVIDER_LABELS[key] || key)}</span>
        <div class="btn-row">
          <button type="button" class="btn btn-ghost btn-xs ds-move-btn" data-kind="${esc(kind)}" data-idx="${idx}" data-dir="-1" ${idx === 0 ? 'disabled' : ''}>↑</button>
          <button type="button" class="btn btn-ghost btn-xs ds-move-btn" data-kind="${esc(kind)}" data-idx="${idx}" data-dir="1" ${idx === order.length - 1 ? 'disabled' : ''}>↓</button>
        </div>
      </li>
    `).join('');
  }

  function renderAllOrderLists() {
    renderOrderList('ds-quote-order-list', dsQuoteOrder, 'quote');
    renderOrderList('ds-kline-order-list', dsKlineOrder, 'kline');
  }

  async function loadDatasourceModal() {
    const healthBox = document.getElementById('ds-health-box');
    healthBox.innerHTML = '<div class="muted">正在检测各数据源连通性...</div>';
    try {
      const res = await fetch('/api/datasource/status');
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      if (!data || typeof data !== 'object') throw new Error('响应格式异常');
      const cfg = data.config || {};
      const h = data.health || {};
      dsQuoteOrder = Array.isArray(cfg.quoteProviderOrder) ? [...cfg.quoteProviderOrder] : ['tencent', 'sina', 'eastmoney'];
      dsKlineOrder = Array.isArray(cfg.klineProviderOrder) ? [...cfg.klineProviderOrder] : ['tencent', 'sina', 'eastmoney'];
      renderAllOrderLists();

      document.getElementById('ds-prefer-python').checked = Boolean(cfg.preferPythonServices);
      document.getElementById('ds-tdx-url').value = cfg.tdxSectorUrl || 'http://127.0.0.1:5002';
      document.getElementById('ds-aktools-url').value = cfg.aktoolsUrl || 'http://127.0.0.1:8888';
      document.getElementById('ds-tushare-token').value = '';
      document.getElementById('ds-tushare-token').placeholder = cfg.hasTushareToken
        ? `已配置 (${cfg.tushareTokenMasked})，留空不改`
        : '可选：输入 Tushare Pro Token';

      const pill = (ok, label) => `<span class="badge ${ok ? 'badge-live' : 'badge-neutral'}">${esc(label)}</span>`;
      healthBox.innerHTML = `
        <div class="digest-mini-card"><div class="muted" style="font-size:11px;">直连腾讯</div><div>${pill(h.directTencent?.ok, h.directTencent?.ok ? `在线 (${h.directTencent.latencyMs}ms)` : '不可达')}</div></div>
        <div class="digest-mini-card"><div class="muted" style="font-size:11px;">直连新浪</div><div>${pill(h.directSina?.ok, h.directSina?.ok ? `在线 (${h.directSina.latencyMs}ms)` : '不可达')}</div></div>
        <div class="digest-mini-card"><div class="muted" style="font-size:11px;">直连东财</div><div>${pill(h.directEastmoney?.ok, h.directEastmoney?.ok ? `在线 (${h.directEastmoney.latencyMs}ms)` : '不可达')}</div></div>
        <div class="digest-mini-card"><div class="muted" style="font-size:11px;">Python TDX</div><div>${pill(h.pythonTdx?.ok, h.pythonTdx?.ok ? '运行中' : '未启动')}</div></div>
        <div class="digest-mini-card"><div class="muted" style="font-size:11px;">Python AKTools</div><div>${pill(h.pythonAktools?.ok, h.pythonAktools?.ok ? '运行中' : '未启动')}</div></div>
        <div class="digest-mini-card"><div class="muted" style="font-size:11px;">Tushare Token</div><div>${pill(h.tushareConfigured, h.tushareConfigured ? '已配置' : '未配置')}</div></div>
      `;
    } catch (err) {
      healthBox.innerHTML = `<div class="muted">检测失败: ${esc(err?.message || '请求异常')}</div>`;
    }
  }

  document.getElementById('datasource-modal')?.addEventListener('click', e => {
    const moveBtn = e.target.closest('.ds-move-btn');
    if (!moveBtn) return;
    const kind = moveBtn.dataset.kind;
    const idx = Number(moveBtn.dataset.idx);
    const dir = Number(moveBtn.dataset.dir);
    const arr = kind === 'quote' ? dsQuoteOrder : dsKlineOrder;
    const target = idx + dir;
    if (target < 0 || target >= arr.length) return;
    [arr[idx], arr[target]] = [arr[target], arr[idx]];
    renderAllOrderLists();
  });

  document.getElementById('btn-reset-ds-order')?.addEventListener('click', () => {
    dsQuoteOrder = ['tencent', 'sina', 'eastmoney'];
    dsKlineOrder = ['tencent', 'sina', 'eastmoney'];
    renderAllOrderLists();
    showToast('已重置顺序', '已恢复推荐优先级（点击保存生效）');
  });

  document.getElementById('btn-datasource-modal')?.addEventListener('click', () => {
    document.getElementById('datasource-modal').classList.remove('hidden');
    loadDatasourceModal();
  });

  document.getElementById('btn-test-ds')?.addEventListener('click', loadDatasourceModal);

  document.getElementById('datasource-form')?.addEventListener('submit', async e => {
    e.preventDefault();
    const payload = {
      preferPythonServices: document.getElementById('ds-prefer-python').checked,
      quoteProviderOrder: dsQuoteOrder,
      klineProviderOrder: dsKlineOrder,
      tdxSectorUrl: document.getElementById('ds-tdx-url').value.trim(),
      aktoolsUrl: document.getElementById('ds-aktools-url').value.trim()
    };
    const tokenVal = document.getElementById('ds-tushare-token').value.trim();
    if (tokenVal) payload.tushareToken = tokenVal;

    try {
      const res = await fetch('/api/datasource/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showToast('保存失败', data.error || `HTTP ${res.status}`, true);
        return;
      }
      closeModal('datasource-modal');
      showToast('数据源已保存', '优先级与数据源配置已更新');
      fetchQuotes();
    } catch (err) {
      showToast('保存失败', err?.message || '请求异常', true);
    }
  });
}

function renderKlineNavBar() {
  const bar = document.getElementById('kline-nav-bar');
  const select = document.getElementById('kline-stock-select');
  const pos = document.getElementById('kline-nav-pos');
  const btnPrev = document.getElementById('kline-btn-prev');
  const btnNext = document.getElementById('kline-btn-next');
  if (!bar || !select || !pos || !btnPrev || !btnNext) return;

  const list = state.klineModalList;
  if (!Array.isArray(list) || list.length <= 1) {
    bar.classList.add('hidden');
    return;
  }

  const idx = state.klineModalIndex >= 0 ? state.klineModalIndex : 0;
  bar.classList.remove('hidden');
  select.innerHTML = '';
  list.forEach((item, i) => {
    const pct = isFiniteNum(item.changePct)
      ? ` ${Number(item.changePct) >= 0 ? '+' : ''}${Number(item.changePct).toFixed(2)}%`
      : '';
    const code = item.code || String(item.symbol || '').slice(2);
    const opt = document.createElement('option');
    opt.value = String(i);
    opt.selected = i === idx;
    opt.textContent = `${i + 1}. ${item.name || item.symbol} (${code})${pct}`;
    select.appendChild(opt);
  });
  pos.textContent = `${idx + 1} / ${list.length} · ← → 切换`;
  btnPrev.disabled = idx <= 0;
  btnNext.disabled = idx >= list.length - 1;
}

async function jumpKlineModalStock(idx) {
  const list = state.klineModalList;
  if (!Array.isArray(list) || idx < 0 || idx >= list.length) return;
  const item = list[idx];
  state.klineModalIndex = idx;
  state.klineModalSymbol = item.symbol;
  state.klineModalName = item.name || '';
  renderKlineNavBar();
  const period = state.klineModalPeriod || item.period || state.signalPeriod;
  await loadAndRenderKlineModal(item.symbol, period);
}

async function stepKlineModalStock(delta) {
  if (!Array.isArray(state.klineModalList) || state.klineModalList.length <= 1) return;
  const nextIdx = (state.klineModalIndex >= 0 ? state.klineModalIndex : 0) + delta;
  await jumpKlineModalStock(nextIdx);
}

let orderbookTimer = null;
let lastOrderbookPayload = null;
let lastSectorPeersPayload = null;
state.orderbookUnit = localStorage.getItem('orderbookUnit') || 'vol';
state.orderbookTab = localStorage.getItem('orderbookTab') || 'book'; // 'book' | 'sector'

function stopOrderbookPolling() {
  orderbookFetchSeq += 1;
  if (orderbookTimer) {
    clearInterval(orderbookTimer);
    orderbookTimer = null;
  }
}

function startOrderbookPolling(symbol) {
  stopOrderbookPolling();
  if (!symbol) return;
  if (lastOrderbookSymbol !== symbol) {
    lastOrderbookSymbol = symbol;
    lastOrderbookPayload = null;
    lastSectorPeersPayload = null;
  }
  fetchAndRenderOrderbook(symbol);
  orderbookTimer = setInterval(() => {
    if (state.klineModalSymbol) fetchAndRenderOrderbook(state.klineModalSymbol);
  }, 3000);
}

function renderOrderbookPanel(panel, data) {
  if (!panel || !data) return;
  const prevClose = data.prevClose || data.price || 1;
  const vf = data.volumeForecast;
  const titleEl = document.getElementById('kline-modal-title');
  if (titleEl && isFiniteNum(data.price) && Number(data.price) > 0) {
    const pct = isFiniteNum(data.changePct)
      ? Number(data.changePct)
      : (isFiniteNum(prevClose) && Number(prevClose) > 0 ? ((Number(data.price) - Number(prevClose)) / Number(prevClose)) * 100 : null);
    const sign = pct !== null && pct >= 0 ? '+' : '';
    const amtYi = fmtNum(data.amountYi ?? 0);
    const dispName = data.name || state.quotes[data.symbol]?.name || state.klineModalName || data.symbol || '—';
    const dispCode = data.code || String(data.symbol || '').slice(2);
    const dispBoard = data.board || state.quotes[data.symbol]?.board || '';
    const vfTag = isFiniteNum(vf?.projectedAmountYi) && Number(vf.projectedAmountYi) > 0
      ? ` · 预估${fmtNum(vf.projectedAmountYi)}亿${isFiniteNum(vf.paceRatio) ? ` (${vf.status || '—'} ${fmtNum(vf.paceRatio)}x)` : ''}`
      : '';
    titleEl.textContent = `${dispName} (${dispCode})${dispBoard ? ` · ${dispBoard}` : ''} · ¥${fmtNum(data.price)} (${pct !== null ? `${sign}${fmtNum(pct)}%` : '—'}) · 成交${amtYi}亿${vfTag}`;
  }

  const isAmt = state.orderbookUnit === 'amt';
  const fmtAmt = a => {
    if (!isFiniteNum(a)) return '—';
    const n = Number(a);
    if (n >= 1e8) return `${(n / 1e8).toFixed(2)}亿`;
    if (n >= 1e4) return `${(n / 1e4).toFixed(1)}万`;
    if (n > 0) return `${Math.round(n)}`;
    return '—';
  };
  const fmtHands = v => {
    if (!isFiniteNum(v)) return '—';
    const n = Number(v);
    const abs = Math.abs(n);
    if (abs >= 100000) return `${(n / 10000).toFixed(1)}万`;
    if (abs >= 10000) return `${(n / 10000).toFixed(2)}万`;
    return `${Math.round(n)}`;
  };

  const levelVal = lv => (isAmt ? (Number(lv?.price) || 0) * (Number(lv?.vol) || 0) * 100 : (Number(lv?.vol) || 0));
  const maxVal = Math.max(1, ...(data.asks || []).map(levelVal), ...(data.bids || []).map(levelVal));
  const pCls = p => p > prevClose ? 'up' : p < prevClose ? 'down' : 'flat';
  const imb = isFiniteNum(data.imbalancePct) ? Number(data.imbalancePct) : null;
  const imbCls = imb === null ? 'muted' : imb >= 0 ? 'up-text' : 'down-text';
  const orderDiff = isFiniteNum(data.orderDiff) ? Number(data.orderDiff) : ((Number(data.bidSum) || 0) - (Number(data.askSum) || 0));
  const diffCls = orderDiff >= 0 ? 'up-text' : 'down-text';
  const outerVol = Number(data.outerVol) || 0;
  const innerVol = Number(data.innerVol) || 0;

  const asksHtml = (data.asks || []).map((lv, idx) => {
    const label = `卖${5 - idx}`;
    const val = levelVal(lv);
    const w = val > 0 ? Math.min(100, Math.round((val / maxVal) * 100)) : 0;
    const lvPrice = isFiniteNum(lv?.price) && Number(lv.price) > 0 ? Number(lv.price) : null;
    const disp = Number(lv?.vol) > 0 ? (isAmt ? fmtAmt(val) : lv.vol) : '—';
    return `
      <div class="ob-row ask">
        <span class="ob-lvl muted">${label}</span>
        <span class="ob-price mono ${lvPrice !== null ? pCls(lvPrice) : 'muted'}">${lvPrice !== null ? lvPrice.toFixed(2) : '—'}</span>
        <span class="ob-vol mono"><span class="ob-bar ask-bar" style="width:${w}%"></span><span class="ob-vol-num">${disp}</span></span>
      </div>
    `;
  }).join('');

  const bidsHtml = (data.bids || []).map((lv, idx) => {
    const label = `买${idx + 1}`;
    const val = levelVal(lv);
    const w = val > 0 ? Math.min(100, Math.round((val / maxVal) * 100)) : 0;
    const lvPrice = isFiniteNum(lv?.price) && Number(lv.price) > 0 ? Number(lv.price) : null;
    const disp = Number(lv?.vol) > 0 ? (isAmt ? fmtAmt(val) : lv.vol) : '—';
    return `
      <div class="ob-row bid">
        <span class="ob-lvl muted">${label}</span>
        <span class="ob-price mono ${lvPrice !== null ? pCls(lvPrice) : 'muted'}">${lvPrice !== null ? lvPrice.toFixed(2) : '—'}</span>
        <span class="ob-vol mono"><span class="ob-bar bid-bar" style="width:${w}%"></span><span class="ob-vol-num">${disp}</span></span>
      </div>
    `;
  }).join('');

  const ticksHtml = (data.ticks || []).length
    ? data.ticks.map(t => {
        const sCls = t.side === 'B' ? 'up-text' : t.side === 'S' ? 'down-text' : 'muted';
        const tPrice = isFiniteNum(t.price) ? Number(t.price) : null;
        const tDisp = isAmt ? fmtAmt((tPrice || 0) * (Number(t.vol) || 0) * 100) : (t.vol ?? '—');
        return `
          <div class="ob-tick-row mono">
            <span class="muted">${esc(t.time || '—')}</span>
            <span class="${tPrice !== null ? pCls(tPrice) : 'muted'}">${tPrice !== null ? tPrice.toFixed(2) : '—'}</span>
            <span class="${sCls}">${tDisp} ${esc(t.side || '')}</span>
          </div>
        `;
      }).join('')
    : '<div class="muted" style="font-size:11px;padding:6px 0;">暂无逐笔成交</div>';

  const vfPacePct = isFiniteNum(vf?.pacePct) ? Number(vf.pacePct) : null;
  const vfCls = vfPacePct === null ? 'muted' : vfPacePct > 0 ? 'up-text' : vfPacePct < 0 ? 'down-text' : 'muted';
  const vfSign = vfPacePct !== null && vfPacePct >= 0 ? '+' : '';
  const vfBlock = vf
    ? `
    <div class="ob-section-head" style="margin-top:8px;">
      <span>预估全天 / 放缩量</span>
      <span class="mono ${vfCls}">${esc(vf.status || '—')}${isFiniteNum(vf.paceRatio) ? ` ${fmtNum(vf.paceRatio)}x${vfPacePct !== null ? ` (${vfSign}${vfPacePct}%)` : ''}` : ''}</span>
    </div>
    <div class="muted mono" style="font-size:11px;padding:3px 0 2px;display:flex;justify-content:space-between;">
      <span>预估 ${isFiniteNum(vf.projectedAmountYi) ? `${fmtNum(vf.projectedAmountYi)}亿` : '—'} (${isFiniteNum(vf.projectedVol) ? `${(Number(vf.projectedVol) / 10000).toFixed(1)}万手` : '—'})</span>
      <span>${isFiniteNum(vf.vs5dRatio) && Number(vf.vs5dRatio) > 0 ? `5日均 ${fmtNum(vf.vs5dRatio)}x` : ''}</span>
    </div>
    `
    : '';

  const bidTotalAmt = (data.bids || []).reduce((s, lv) => s + (Number(lv?.price) || 0) * (Number(lv?.vol) || 0) * 100, 0);
  const askTotalAmt = (data.asks || []).reduce((s, lv) => s + (Number(lv?.price) || 0) * (Number(lv?.vol) || 0) * 100, 0);
  const bookSummary = isAmt
    ? `买${fmtAmt(bidTotalAmt)} / 卖${fmtAmt(askTotalAmt)}`
    : `买${fmtHands(data.bidSum || 0)} / 卖${fmtHands(data.askSum || 0)}`;

  const ls = data.limitSeal;
  const sealAmtTxt = isFiniteNum(ls?.sealAmountWan)
    ? (Number(ls.sealAmountWan) >= 10000 ? `${(Number(ls.sealAmountWan) / 10000).toFixed(2)}亿` : `${ls.sealAmountWan}万`)
    : '—';
  const sealBlock = ls?.isSealed
    ? `
    <div class="ob-section-head" style="margin-top:8px;">
      <span>🔒 涨停封板监控</span>
      <span class="mono up-text">${sealAmtTxt}</span>
    </div>
    <div class="muted mono" style="font-size:11px;padding:3px 0 2px;display:flex;justify-content:space-between;">
      <span>封成比 ${ls.sealRatioToTurnover ?? '—'}</span>
      <span>封流比 ${isFiniteNum(ls.sealCapRatioPct) ? ls.sealCapRatioPct + '%' : '—'}</span>
    </div>
    `
    : '';

  const tabBarHtml = `
    <div class="ob-panel-tabs">
      <button type="button" class="ob-panel-tab ${state.orderbookTab === 'book' ? 'active' : ''}" data-ob-tab="book">盘口</button>
      <button type="button" class="ob-panel-tab ${state.orderbookTab === 'sector' ? 'active' : ''}" data-ob-tab="sector">同板块</button>
    </div>
  `;

  const bindObHeaderEvents = () => {
    panel.querySelectorAll('.ob-panel-tab').forEach(btn => {
      btn.addEventListener('click', async () => {
        const nextTab = btn.dataset.obTab || 'book';
        if (state.orderbookTab === nextTab) return;
        state.orderbookTab = nextTab;
        localStorage.setItem('orderbookTab', nextTab);
        if (nextTab === 'sector') {
          await fetchAndRenderOrderbook(data.symbol || state.klineModalSymbol);
        } else {
          renderOrderbookPanel(panel, lastOrderbookPayload);
        }
      });
    });
  };

  if (state.orderbookTab === 'sector') {
    const sp = lastSectorPeersPayload;
    const rawPeers = sp?.peers || [];
    if (!state.obPeerSort) state.obPeerSort = { key: 'changePct', dir: 'desc' };
    const { key: sKey, dir: sDir } = state.obPeerSort;
    const mult = sDir === 'asc' ? 1 : -1;
    const peers = [...rawPeers].sort((a, b) => {
      const va = sKey === 'speed' ? (a.speed5mPct ?? -Infinity) : sKey === 'price' ? (a.price ?? -Infinity) : sKey === 'turnover' ? (a.turnoverRate ?? -Infinity) : (a.changePct ?? -Infinity);
      const vb = sKey === 'speed' ? (b.speed5mPct ?? -Infinity) : sKey === 'price' ? (b.price ?? -Infinity) : sKey === 'turnover' ? (b.turnoverRate ?? -Infinity) : (b.changePct ?? -Infinity);
      return (va - vb) * mult;
    });
    const curSym = data?.symbol || state.klineModalSymbol;
    const peerRowsHtml = peers.length
      ? peers.map(p => {
          const pPct = isFiniteNum(p.changePct) ? Number(p.changePct) : null;
          const chgCls = pPct === null ? 'muted' : pPct > 0 ? 'up-text' : pPct < 0 ? 'down-text' : 'muted';
          const chgSign = pPct !== null && pPct >= 0 ? '+' : '';
          const spd = isFiniteNum(p.speed5mPct) ? Number(p.speed5mPct) : null;
          const spdCls = spd === null ? 'muted' : spd > 0 ? 'up-text' : spd < 0 ? 'down-text' : 'muted';
          const spdTxt = spd !== null ? `${spd >= 0 ? '+' : ''}${spd.toFixed(2)}%` : '—';
          const turnTxt = isFiniteNum(p.turnoverRate) ? `${Number(p.turnoverRate).toFixed(1)}%` : '—';
          const pPrice = isFiniteNum(p.price) ? Number(p.price) : null;
          const isCur = p.symbol === curSym;
          return `
            <div class="ob-peer-row ${isCur ? 'current' : ''}" data-peer-sym="${esc(p.symbol)}" data-peer-name="${esc(p.name || '—')}" title="点击切换至 ${esc(p.name || '—')}">
              <span class="ob-peer-name">${esc(p.name || '—')}</span>
              <span class="mono ${chgCls}">${pPrice !== null ? pPrice.toFixed(pPrice < 10 ? 3 : 2) : '—'}</span>
              <span class="mono ${chgCls}">${pPct !== null ? `${chgSign}${pPct.toFixed(2)}%` : '—'}</span>
              <span class="mono ${spdCls}">${spdTxt}</span>
              <span class="mono muted">${turnTxt}</span>
            </div>
          `;
        }).join('')
      : '<div class="muted" style="font-size:11px;padding:10px 0;">暂无同板块成分股数据</div>';

    const indFor = k => (sKey === k ? (sDir === 'asc' ? '▲' : '▼') : '');
    panel.innerHTML = `
      ${tabBarHtml}
      <div class="ob-section-head">
        <span>${sp?.sectorName ? `${esc(sp.sectorName)} (${esc(sp.totalCount || peers.length)})` : '所属板块'}</span>
        <span class="muted mono" style="font-size:10px;">${esc(data?.time || '--')}</span>
      </div>
      <div class="ob-peer-head muted">
        <span>股票</span>
        <span class="ob-peer-sort ${sKey === 'price' ? 'active' : ''}" data-peer-sort="price">现价${indFor('price')}</span>
        <span class="ob-peer-sort ${sKey === 'changePct' ? 'active' : ''}" data-peer-sort="changePct">涨幅${indFor('changePct')}</span>
        <span class="ob-peer-sort ${sKey === 'speed' ? 'active' : ''}" data-peer-sort="speed">涨速${indFor('speed')}</span>
        <span class="ob-peer-sort ${sKey === 'turnover' ? 'active' : ''}" data-peer-sort="turnover">换手${indFor('turnover')}</span>
      </div>
      <div class="ob-peers-list">${peerRowsHtml}</div>
    `;
    bindObHeaderEvents();
    panel.querySelectorAll('.ob-peer-sort[data-peer-sort]').forEach(hd => {
      hd.addEventListener('click', () => {
        const k = hd.dataset.peerSort;
        if (state.obPeerSort.key === k) {
          state.obPeerSort.dir = state.obPeerSort.dir === 'desc' ? 'asc' : 'desc';
        } else {
          state.obPeerSort = { key: k, dir: 'desc' };
        }
        renderOrderbookPanel(panel, lastOrderbookPayload);
      });
    });
    panel.querySelectorAll('.ob-peer-row[data-peer-sym]').forEach(row => {
      row.addEventListener('click', () => {
        const pSym = row.dataset.peerSym;
        const pName = row.dataset.peerName;
        if (!pSym) return;
        const navList = peers.map(x => ({ symbol: x.symbol, name: x.name, code: x.code, changePct: x.changePct }));
        const idx = navList.findIndex(x => x.symbol === pSym);
        state.klineModalList = navList;
        state.klineModalIndex = idx >= 0 ? idx : 0;
        openKlineModal(pSym, pName, state.klineModalPeriod || '15', navList);
      });
    });
    return;
  }

  panel.innerHTML = `
    ${tabBarHtml}
    <div class="ob-metrics-grid">
      <div class="ob-metric-item">
        <span class="muted">委比</span>
        <span class="mono ${imbCls}">${imb !== null ? `${imb >= 0 ? '+' : ''}${imb.toFixed(1)}%` : '—'}</span>
      </div>
      <div class="ob-metric-item">
        <span class="muted">委差</span>
        <span class="mono ${diffCls}">${orderDiff >= 0 ? '+' : ''}${fmtHands(orderDiff)}手</span>
      </div>
      <div class="ob-metric-item">
        <span class="muted">外盘</span>
        <span class="mono up-text">${fmtHands(outerVol)}</span>
      </div>
      <div class="ob-metric-item">
        <span class="muted">内盘</span>
        <span class="mono down-text">${fmtHands(innerVol)}</span>
      </div>
    </div>
    <div class="ob-section-head">
      <span>五档盘口</span>
      <div class="ob-unit-toggle">
        <button type="button" class="ob-unit-btn ${!isAmt ? 'active' : ''}" data-ob-unit="vol">手数</button>
        <button type="button" class="ob-unit-btn ${isAmt ? 'active' : ''}" data-ob-unit="amt">金额</button>
      </div>
    </div>
    <div class="muted mono" style="font-size:10.5px;display:flex;justify-content:space-between;margin-bottom:3px;">
      <span>五档挂单</span>
      <span>${bookSummary}</span>
    </div>
    <div class="ob-book">${asksHtml}<div class="ob-divider"></div>${bidsHtml}</div>
    ${sealBlock}
    ${vfBlock}
    <div class="ob-section-head" style="margin-top:8px;">
      <span>实时成交明细</span>
      <span class="muted mono">${esc(data.time || '--')}</span>
    </div>
    <div class="ob-ticks">${ticksHtml}</div>
  `;

  bindObHeaderEvents();
  panel.querySelectorAll('.ob-unit-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const nextUnit = btn.dataset.obUnit || 'vol';
      if (state.orderbookUnit === nextUnit) return;
      state.orderbookUnit = nextUnit;
      localStorage.setItem('orderbookUnit', nextUnit);
      renderOrderbookPanel(panel, lastOrderbookPayload);
    });
  });
}

async function fetchAndRenderOrderbook(symbol) {
  const panel = document.getElementById('kline-orderbook-panel');
  const tabQuote = document.getElementById('tab-quote');
  if (!panel || !tabQuote || !tabQuote.classList.contains('active')) {
    stopOrderbookPolling();
    return;
  }
  const isIdx = INDICES.includes(symbol) || /^sh000\d{3}|sz399\d{3}$/.test(symbol) && state.quotes[symbol]?.isIndex;
  if (isIdx) {
    panel.classList.add('hidden');
    stopOrderbookPolling();
    return;
  }
  const seq = ++orderbookFetchSeq;
  const reqTab = state.orderbookTab;
  const isStale = () => seq !== orderbookFetchSeq
    || state.klineModalSymbol !== symbol
    || state.orderbookTab !== reqTab
    || !tabQuote.classList.contains('active');
  panel.classList.remove('hidden');
  try {
    const reqs = [fetch(`/api/orderbook?symbol=${encodeURIComponent(symbol)}&_t=${Date.now()}`, { cache: 'no-store' })];
    if (reqTab === 'sector') {
      reqs.push(fetch(`/api/stock/sector-peers?symbol=${encodeURIComponent(symbol)}&_t=${Date.now()}`, { cache: 'no-store' }));
    }
    const [res, peerRes] = await Promise.all(reqs);
    if (isStale()) return;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (isStale()) return;
    if (peerRes && peerRes.ok) {
      const peerJson = await peerRes.json().catch(() => null);
      if (isStale()) return;
      lastSectorPeersPayload = peerJson;
    } else if (reqTab === 'sector') {
      lastSectorPeersPayload = null;
    }
    if (data.isIndex || data.source === 'no_data') {
      if (data.isIndex) {
        panel.classList.add('hidden');
        stopOrderbookPolling();
      } else {
        panel.innerHTML = '<div class="muted" style="font-size:12px;padding:12px;">盘口与成交明细：No Data</div>';
      }
      return;
    }
    lastOrderbookPayload = data;
    renderOrderbookPanel(panel, data);
  } catch (err) {
    if (isStale()) return;
    panel.innerHTML = `<div class="muted" style="font-size:12px;padding:12px;">盘口加载失败 (${esc(err?.message || '请求异常')})</div>`;
  }
}

function renderQuoteStockSidebar() {
  const listEl = document.getElementById('quote-stock-list');
  if (!listEl) return;

  const holdings = state.portfolio.holdings || [];
  const heldSet = new Set(holdings.map(h => h.symbol));
  const watchOnly = (state.portfolio.watchlist || []).filter(sym => !heldSet.has(sym));
  const coreIndices = ['sh000001', 'sz399001', 'sz399006', 'sh000688'];

  const renderItem = (sym, fallbackName, isHeld = false) => {
    const q = state.quotes[sym];
    const hasPrice = q && q.source !== 'no_data' && isFiniteNum(q.price);
    const name = q?.name || fallbackName || sym || '—';
    const cls = hasPrice ? dirClass(q.changePct) : 'muted';
    const activeCls = state.klineModalSymbol === sym ? 'active' : '';
    return `
      <div class="quote-stock-item ${activeCls}" data-quote-sym="${esc(sym)}" data-quote-name="${esc(name)}">
        <div class="quote-stock-left">
          <div class="quote-stock-name">
            ${isHeld ? '<span class="holding-pin-badge">持</span>' : ''}
            <span>${esc(name)}</span>
          </div>
          <div class="quote-stock-code mono">${esc(String(sym || '').slice(2).toUpperCase() || '—')}</div>
        </div>
        <div class="quote-stock-right mono ${cls}">
          <div><strong>${hasPrice ? fmtNum(q.price) : '—'}</strong></div>
          <div style="font-size:11px;">${hasPrice ? fmtPct(q.changePct) : '—'}</div>
        </div>
      </div>
    `;
  };

  const parts = [];
  holdings.forEach(h => parts.push(renderItem(h.symbol, h.name, true)));
  watchOnly.forEach(sym => parts.push(renderItem(sym, sym, false)));
  parts.push('<div class="quote-stock-divider">主要指数</div>');
  coreIndices.forEach(sym => parts.push(renderItem(sym, sym, false)));

  listEl.innerHTML = parts.join('');
  listEl.querySelectorAll('.quote-stock-item').forEach(row => {
    row.addEventListener('click', () => {
      openKlineModal(row.dataset.quoteSym, row.dataset.quoteName, state.klineModalPeriod || state.signalPeriod);
    });
  });
}

async function openKlineModal(symbol, name = '', preferredPeriod = null, navList = null) {
  state.klineModalSymbol = symbol;
  state.klineModalName = name || '';
  if (Array.isArray(navList) && navList.length > 1) {
    state.klineModalList = navList;
  } else {
    const held = (state.portfolio.holdings || []).map(h => ({ symbol: h.symbol, name: state.quotes[h.symbol]?.name || h.name }));
    const heldSet = new Set(held.map(x => x.symbol));
    const watch = (state.portfolio.watchlist || [])
      .filter(s => !heldSet.has(s))
      .map(s => ({ symbol: s, name: state.quotes[s]?.name || s }));
    const combined = [...held, ...watch];
    state.klineModalList = combined.length > 1 ? combined : null;
  }
  state.klineModalIndex = state.klineModalList
    ? state.klineModalList.findIndex(item => item.symbol === symbol)
    : -1;
  const period = ['intraday', '5', '15', '60', '120', '101'].includes(String(preferredPeriod))
    ? String(preferredPeriod)
    : state.signalPeriod;
  state.klineModalPeriod = period;
  document.querySelectorAll('#kline-period-pills .chip-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.period === period);
  });
  renderKlineNavBar();
  renderQuoteStockSidebar();
  switchMainTab('quote');
  document.getElementById('tab-quote')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  startOrderbookPolling(symbol);
  await loadAndRenderKlineModal(symbol, period);
}

const OVERLAY_NAMES = {
  sh000001: '上证指数',
  sh000300: '沪深300',
  sz399006: '创业板指',
  sh000688: '科创50'
};

function rerenderCurrentChartPro() {
  const box = document.getElementById('kline-chart-container');
  if (!box || !state.klineLastData) return;
  const sym = state.klineModalSymbol;
  const isHeld = (state.portfolio?.holdings || []).some(h => h.symbol === sym);
  const stockTrades = isHeld ? (state.portfolio?.trades || []).filter(t => t.symbol === sym) : [];
  if (state.klineModalPeriod === 'intraday') {
    renderIntradayChartPro(box, state.klineLastData, {
      overlay: state.klineOverlayData,
      trades: stockTrades
    });
  } else {
    const bars = state.klineLastData.bars || [];
    const vis = state.klineVisibleCount || 60;
    const maxOffset = Math.max(0, bars.length - Math.min(bars.length, vis));
    const offset = Math.max(0, Math.min(maxOffset, state.klineViewOffset || 0));
    state.klineViewOffset = offset;
    const latestBtn = document.getElementById('kline-btn-pan-latest');
    const rightBtn = document.getElementById('kline-btn-pan-right');
    const leftBtn = document.getElementById('kline-btn-pan-left');
    if (latestBtn) latestBtn.disabled = offset === 0;
    if (rightBtn) rightBtn.disabled = offset === 0;
    if (leftBtn) leftBtn.disabled = offset >= maxOffset;

    const tdBtn = document.getElementById('kline-td9-toggle');
    if (tdBtn) {
      if (state.klineShowTd9 === undefined) {
        state.klineShowTd9 = localStorage.getItem('klineShowTd9') !== '0';
      }
      tdBtn.classList.toggle('active', state.klineShowTd9 !== false);
    }

    renderKlineChartPro(box, bars, state.klineLastData.analysis || {}, {
      mainIndicator: state.klineMainInd || 'MA',
      subIndicator: state.klineSubInd || 'MACD',
      showTd9: state.klineShowTd9 !== false,
      visibleCount: vis,
      viewOffset: offset,
      overlay: state.klineOverlayData,
      trades: stockTrades,
      onZoom: nextCount => {
        state.klineVisibleCount = nextCount;
        rerenderCurrentChartPro();
      },
      onPan: nextOffset => {
        state.klineViewOffset = nextOffset;
        rerenderCurrentChartPro();
      }
    });
  }
}

async function loadAndRenderKlineModal(symbol, period) {
  const seq = ++klineLoadSeq;
  state.klineModalPeriod = period;
  state.klineViewOffset = 0;
  const loadKey = `${symbol}|${period}`;
  if (klineLastLoadedKey !== loadKey) {
    state.klineLastData = null;
    state.klineOverlayData = null;
  }
  const isStale = () => seq !== klineLoadSeq || state.klineModalSymbol !== symbol || state.klineModalPeriod !== period;

  let q = state.quotes[symbol];
  const fallbackName = q?.name || state.klineModalName || symbol;
  document.getElementById('kline-modal-title').textContent = `${fallbackName} (${symbol.toUpperCase()}) · 个股详情与短线分析`;
  document.getElementById('kline-modal-sub').textContent = '正在加载行情、K 线与技术指标...';

  const ovSym = state.klineOverlaySymbol && state.klineOverlaySymbol !== symbol ? state.klineOverlaySymbol : '';
  const isIntraday = period === 'intraday';
  const klineFetchPeriod = isIntraday ? '15' : period;

  try {
    const [klineRes, quoteRes, intraRes, ovRes] = await Promise.all([
      fetch(`/api/kline?symbol=${encodeURIComponent(symbol)}&period=${klineFetchPeriod}&count=500`),
      !q ? fetch(`/api/quotes?symbols=${encodeURIComponent(symbol)}&mode=${state.simMode ? 'sim' : 'auto'}`).catch(() => null) : Promise.resolve(null),
      isIntraday ? fetch(`/api/intraday?symbol=${encodeURIComponent(symbol)}`).catch(() => null) : Promise.resolve(null),
      ovSym
        ? fetch(isIntraday
            ? `/api/intraday?symbol=${encodeURIComponent(ovSym)}`
            : `/api/kline?symbol=${encodeURIComponent(ovSym)}&period=${klineFetchPeriod}&count=500`).catch(() => null)
        : Promise.resolve(null)
    ]);

    if (isStale()) return;

    if (quoteRes && quoteRes.ok) {
      try {
        const qData = await quoteRes.json();
        if (qData.quotes?.[symbol]) {
          state.quotes[symbol] = qData.quotes[symbol];
          q = qData.quotes[symbol];
        }
      } catch {
        // ignore
      }
    }

    if (isStale()) return;
    const data = await klineRes.json().catch(() => null);
    if (isStale()) return;
    if (!klineRes.ok) {
      throw new Error(data?.error || `HTTP ${klineRes.status}`);
    }
    if (!data || typeof data !== 'object') {
      throw new Error('K 线响应格式异常');
    }

    const intraData = intraRes && intraRes.ok ? await intraRes.json().catch(() => null) : null;
    if (isStale()) return;
    let overlayData = null;
    if (ovRes && ovRes.ok) {
      try {
        const ovJson = await ovRes.json();
        const ovName = OVERLAY_NAMES[ovSym] || state.quotes[ovSym]?.name || ovJson.name || ovSym.toUpperCase();
        overlayData = isIntraday
          ? { name: ovName, prevClose: ovJson.prevClose, points: ovJson.points || [] }
          : { name: ovName, bars: ovJson.bars || [] };
      } catch {
        // ignore
      }
    }
    if (isStale()) return;

    const analysis = data.analysis || {};
    const ind = analysis.indicators || {};

    if (q) {
      const sign = isFiniteNum(q.changePct) && Number(q.changePct) >= 0 ? '+' : '';
      const amtYi = isFiniteNum(q.amount) ? (Number(q.amount) / 1e8).toFixed(2) : '—';
      document.getElementById('kline-modal-title').textContent =
        `${q.name || '—'} (${q.code || '—'}) · ${q.board || '—'} · ¥${fmtNum(q.price)} (${isFiniteNum(q.changePct) ? `${sign}${fmtNum(q.changePct)}%` : '—'}) · 成交${amtYi}亿`;
    }

    const activeSource = isIntraday && intraData ? intraData.source : data.source;
    const sourceTag = activeSource === 'eastmoney' ? '真实行情(东方财富)' : activeSource === 'tencent' ? '真实K线(腾讯)' : activeSource === 'sina' ? '真实K线(新浪)' : '模拟数据(离线)';
    const periodLabel = isIntraday ? '分时' : period === '101' ? '日线' : period === '120' ? '2小时' : period + '分钟';
    const scoreTxt = isFiniteNum(analysis.score) ? `${Number(analysis.score) > 0 ? '+' : ''}${analysis.score}` : '—';
    klineLastOkStr = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    document.getElementById('kline-modal-sub').textContent =
      `[${sourceTag}] 周期: ${periodLabel} · 综合判断: ${analysis.action || '观望'} (${scoreTxt}) · ${(analysis.reasons || []).join('；')}`;

    klineLastLoadedKey = loadKey;
    state.klineLastData = isIntraday && intraData ? intraData : data;
    state.klineOverlayData = overlayData;
    rerenderCurrentChartPro();

    document.getElementById('kline-signal-details').innerHTML = `
      <div class="ind-card"><div class="ind-label">MA5 / MA10 / MA20</div><div class="ind-val mono">${esc(ind.ma5 ?? '—')} / ${esc(ind.ma10 ?? '—')} / ${esc(ind.ma20 ?? '—')}</div></div>
      <div class="ind-card"><div class="ind-label">RSI (6 / 14)</div><div class="ind-val mono">${esc(ind.rsi6 ?? '—')} / ${esc(ind.rsi14 ?? ind.rsi12 ?? '—')}</div></div>
      <div class="ind-card"><div class="ind-label">MACD (DIF / DEA)</div><div class="ind-val mono">${esc(ind.macdDif ?? '—')} / ${esc(ind.macdDea ?? '—')}</div></div>
      <div class="ind-card"><div class="ind-label">量比 / 布林中轨</div><div class="ind-val mono">${esc(ind.volRatio ?? '—')} / ${esc(ind.bollMid ?? '—')}</div></div>
      <div class="ind-card"><div class="ind-label">日内 VWAP / 偏离</div><div class="ind-val mono">${esc(ind.vwap ?? '—')} (${isFiniteNum(ind.vwapDevPct) ? (Number(ind.vwapDevPct) >= 0 ? '+' : '') + esc(ind.vwapDevPct) + '%' : '—'})</div></div>
      <div class="ind-card"><div class="ind-label">达瓦斯箱体 (位置)</div><div class="ind-val mono">${esc(ind.boxLow ?? '—')}~${esc(ind.boxHigh ?? '—')} (${esc(ind.boxPos ?? '—')}%)</div></div>
      <div class="ind-card"><div class="ind-label">Tick资金流向 / 委比</div><div class="ind-val mono">${isFiniteNum(ind.tickFlowRatio) ? Math.round(Number(ind.tickFlowRatio) * 100) + '%' : '—'} / ${esc(ind.orderImbalance ?? '—')}</div></div>
      <div class="ind-card"><div class="ind-label">盘口结构</div><div class="ind-val">${ind.marketMakerSymmetric ? '做市商双边报价' : '常规撮合盘口'}</div></div>
      <div class="ind-card"><div class="ind-label">量价风控 (VSA/BOLL)</div><div class="ind-val" title="${esc(ind.riskAlert?.detail || '量价与布林带结构正常')}">${esc(ind.riskAlert?.label || '🟢 正常')}</div></div>
    `;
  } catch (err) {
    if (isStale()) return;
    console.error('Failed to load kline:', err);
    klineLastLoadedKey = '';
    state.klineLastData = null;
    state.klineOverlayData = null;
    const errMsg = err?.message || '请求失败';
    const lastOkNote = klineLastOkStr ? `（上次成功 ${klineLastOkStr}）` : '';
    document.getElementById('kline-modal-sub').textContent = `K 线加载失败：${errMsg}${lastOkNote}`;
    const box = document.getElementById('kline-chart-container');
    if (box) box.innerHTML = `<div class="empty-state">K 线加载失败 (${esc(errMsg)}${esc(lastOkNote)})</div>`;
  }
}

function renderCandlestickSvg(bars, analysis) {
  const box = document.getElementById('kline-chart-container');
  if (!bars.length) {
    box.innerHTML = '<div class="empty-state">暂无 K 线数据</div>';
    return;
  }
  const w = 720;
  const h = 314;
  const padL = 12;
  const padR = 54;
  const padT = 16;
  const priceBottom = 216;
  const volTop = 230;
  const volBottom = 294;

  const highs = bars.map(b => b.high);
  const lows = bars.map(b => b.low);
  const maxP = Math.max(...highs);
  const minP = Math.min(...lows);
  const span = maxP - minP || 1;

  const vols = bars.map(b => Number(b.volume) || 0);
  const maxVol = Math.max(...vols, 1);

  const toX = i => padL + (i / Math.max(1, bars.length - 1)) * (w - padL - padR);
  const toY = p => padT + ((maxP - p) / span) * (priceBottom - padT);
  const toVolY = v => volBottom - (v / maxVol) * (volBottom - volTop);
  const barW = Math.max(3, Math.floor((w - padL - padR) / bars.length * 0.6));

  const fmtVolAxis = v => {
    if (v >= 1e8) return `${(v / 1e8).toFixed(1)}亿`;
    if (v >= 1e4) return `${(v / 1e4).toFixed(1)}万`;
    return String(Math.round(v));
  };

  let svg = `<svg viewBox="0 0 ${w} ${h}" width="100%" height="314">`;

  // Horizontal grid + price labels
  for (let g = 0; g <= 4; g++) {
    const p = minP + (span * g) / 4;
    const y = toY(p);
    svg += `<line x1="${padL}" y1="${y}" x2="${w - padR}" y2="${y}" stroke="rgba(148,163,184,0.12)" stroke-dasharray="3,3"/>`;
    svg += `<text x="${w - padR + 5}" y="${y + 4}" fill="#94a3b8" font-size="10" class="mono">${fmtNum(p, maxP < 20 ? 3 : 2)}</text>`;
  }

  // Darvas Box upper/lower bounds & VWAP reference line
  const ind = analysis.indicators || {};
  if (ind.boxHigh && ind.boxHigh >= minP && ind.boxHigh <= maxP) {
    const yH = toY(ind.boxHigh);
    svg += `<line x1="${padL}" y1="${yH}" x2="${w - padR}" y2="${yH}" stroke="rgba(248,113,113,0.45)" stroke-width="1" stroke-dasharray="5,4"/>`;
  }
  if (ind.boxLow && ind.boxLow >= minP && ind.boxLow <= maxP) {
    const yL = toY(ind.boxLow);
    svg += `<line x1="${padL}" y1="${yL}" x2="${w - padR}" y2="${yL}" stroke="rgba(52,211,153,0.45)" stroke-width="1" stroke-dasharray="5,4"/>`;
  }
  if (ind.vwap && ind.vwap >= minP && ind.vwap <= maxP) {
    const yV = toY(ind.vwap);
    svg += `<line x1="${padL}" y1="${yV}" x2="${w - padR}" y2="${yV}" stroke="#06b6d4" stroke-width="1.3" stroke-dasharray="4,3"/>`;
  }

  // Candlesticks + Volume bars
  bars.forEach((b, i) => {
    const x = toX(i);
    const isUp = b.close >= b.open;
    const color = isUp ? 'var(--up)' : 'var(--down)';
    const yHigh = toY(b.high);
    const yLow = toY(b.low);
    const yOpen = toY(b.open);
    const yClose = toY(b.close);
    const top = Math.min(yOpen, yClose);
    const bodyH = Math.max(1.5, Math.abs(yOpen - yClose));
    svg += `<line x1="${x}" y1="${yHigh}" x2="${x}" y2="${yLow}" stroke="${color}" stroke-width="1.2"/>`;
    svg += `<rect x="${x - barW / 2}" y="${top}" width="${barW}" height="${bodyH}" fill="${color}"/>`;

    const v = vols[i];
    if (v > 0) {
      const vy = toVolY(v);
      const vh = Math.max(1, volBottom - vy);
      svg += `<rect x="${x - barW / 2}" y="${vy}" width="${barW}" height="${vh}" fill="${color}" opacity="0.72"/>`;
    }
  });

  // Volume panel divider, max label & VOL MA5
  svg += `<line x1="${padL}" y1="${volTop - 6}" x2="${w - padR}" y2="${volTop - 6}" stroke="rgba(148,163,184,0.2)"/>`;
  svg += `<text x="${padL}" y="${volTop + 6}" fill="#64748b" font-size="9" class="mono">VOL</text>`;
  svg += `<text x="${w - padR + 5}" y="${volTop + 8}" fill="#94a3b8" font-size="9" class="mono">${fmtVolAxis(maxVol)}</text>`;

  const volMa5Pts = vols.map((_, i) => {
    if (i < 4) return null;
    const avg = (vols[i] + vols[i - 1] + vols[i - 2] + vols[i - 3] + vols[i - 4]) / 5;
    return `${toX(i).toFixed(1)},${toVolY(avg).toFixed(1)}`;
  }).filter(Boolean);
  if (volMa5Pts.length > 1) {
    svg += `<polyline fill="none" stroke="#f59e0b" stroke-width="1.1" opacity="0.85" points="${volMa5Pts.join(' ')}"/>`;
  }

  // Time axis labels
  const firstT = String(bars[0]?.time || '').slice(5, 16) || '—';
  const midT = String(bars[Math.floor(bars.length / 2)]?.time || '').slice(5, 16) || '—';
  const lastT = String(bars[bars.length - 1]?.time || '').slice(5, 16) || '—';
  svg += `<text x="${padL}" y="${h - 4}" fill="#64748b" font-size="9" class="mono">${esc(firstT)}</text>`;
  svg += `<text x="${(padL + w - padR) / 2}" y="${h - 4}" text-anchor="middle" fill="#64748b" font-size="9" class="mono">${esc(midT)}</text>`;
  svg += `<text x="${w - padR}" y="${h - 4}" text-anchor="end" fill="#64748b" font-size="9" class="mono">${esc(lastT)}</text>`;

  // MA5 & MA10 polylines
  const drawLine = (arr, color) => {
    if (!arr) return '';
    const pts = arr.map((v, i) => (v !== null ? `${toX(i).toFixed(1)},${toY(v).toFixed(1)}` : null)).filter(Boolean);
    return pts.length > 1 ? `<polyline fill="none" stroke="${color}" stroke-width="1.4" points="${pts.join(' ')}"/>` : '';
  };
  svg += drawLine(analysis.series?.ma5, '#f59e0b');
  svg += drawLine(analysis.series?.ma10, '#3b82f6');
  svg += drawLine(analysis.series?.ma20, '#a855f7');

  // Buy / Sell markers
  (analysis.markers || []).forEach(m => {
    const x = toX(m.index);
    const isBuy = m.type === 'BUY';
    const y = isBuy ? toY(m.price) + 14 : toY(m.price) - 8;
    const bg = isBuy ? '#ef4444' : '#10b981';
    svg += `<circle cx="${x}" cy="${y - 3}" r="7.5" fill="${bg}"/>`;
    svg += `<text x="${x}" y="${y + 1}" text-anchor="middle" fill="#fff" font-size="9" font-weight="700">${isBuy ? 'B' : 'S'}</text>`;
  });

  svg += `</svg>`;
  const legendHtml = `
    <div style="display:flex;flex-wrap:wrap;gap:12px;font-size:11px;color:#94a3b8;padding:4px 4px 0;">
      <span><span style="color:#f59e0b;">━</span> MA5 / VOL5</span>
      <span><span style="color:#3b82f6;">━</span> MA10</span>
      <span><span style="color:#a855f7;">━</span> MA20</span>
      <span><span style="color:#06b6d4;">┄</span> 日内VWAP</span>
      <span><span style="color:#f87171;">┄</span> 箱体上沿</span>
      <span><span style="color:#34d399;">┄</span> 箱体下沿</span>
      <span><span style="color:#ef4444;">● B</span> 短线买点</span>
      <span><span style="color:#10b981;">● S</span> 短线卖点</span>
    </div>
  `;
  box.innerHTML = svg + legendHtml;
}

// --- Boot ---
function formatLinkageAsOf(asOf) {
  if (!asOf) return '待更新';
  const dt = new Date(asOf);
  if (Number.isNaN(dt.getTime())) return String(asOf).slice(0, 19);
  return dt.toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour12: false,
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function buildIntradayConsistencyHtml(assets) {
  const list = Array.isArray(assets) ? assets : [];
  const specs = [
    { id: 'CN00Y', label: 'A50', inverse: false },
    { id: 'HSTECH', label: '恒科', inverse: false },
    { id: 'USDCNH', label: 'USDCNH', inverse: true }
  ];
  const byId = new Map(list.map(a => [String(a?.id || '').toUpperCase(), a]));
  const chips = [];
  let warm = 0;
  let cold = 0;
  let validCount = 0;

  for (const sp of specs) {
    const a = byId.get(sp.id);
    if (!a || !isFiniteNum(a.changePct)) {
      chips.push(`<span class="linkage-check-chip flat">${esc(sp.label)} 缺失</span>`);
      continue;
    }
    validCount += 1;
    const pct = Number(a.changePct);
    const dir = Math.abs(pct) < 0.05
      ? 'flat'
      : (sp.inverse ? (pct > 0 ? 'cold' : 'warm') : (pct > 0 ? 'warm' : 'cold'));
    if (dir === 'warm') warm += 1;
    else if (dir === 'cold') cold += 1;
    const cls = dir === 'warm' ? 'up-text' : dir === 'cold' ? 'down-text' : 'flat';
    chips.push(`<span class="linkage-check-chip ${cls}">${esc(sp.label)} ${esc(fmtPct(pct))}</span>`);
  }

  let verdict = '印证样本不足';
  let verdictCls = 'flat';
  if (validCount >= 2) {
    if (warm > 0 && cold > 0) {
      verdict = '信号分化';
      verdictCls = 'flat';
    } else if (warm >= 2) {
      verdict = '一致偏暖';
      verdictCls = 'up-text';
    } else if (cold >= 2) {
      verdict = '一致偏冷';
      verdictCls = 'down-text';
    } else {
      verdict = '方向待明';
      verdictCls = 'flat';
    }
  }

  return `<span class="linkage-consistency">盘中印证 <strong class="${verdictCls}">${esc(verdict)}</strong> ${chips.join('')}</span>`;
}

function renderLinkageSignalBar(data) {
  const bar = document.getElementById('linkage-signal-bar');
  if (!bar) return;
  if (!data || typeof data !== 'object' || typeof data.sentiment !== 'string') {
    bar.classList.add('hidden');
    bar.innerHTML = '';
    return;
  }

  const modeLabels = {
    preopen: '盘前情绪',
    intraday: '盘中印证',
    holiday: '休市参考',
    afterhours: '盘后参考'
  };
  const sentimentClassMap = {
    偏暖: 'sentiment-warm',
    偏冷: 'sentiment-cold',
    中性: 'sentiment-neutral',
    数据不足: 'sentiment-insufficient'
  };

  const mode = typeof data.mode === 'string' ? data.mode : 'preopen';
  const modeLabel = modeLabels[mode] || '隔夜联动';
  const sentiment = data.sentiment;
  const sentCls = sentimentClassMap[sentiment] || 'sentiment-neutral';
  const reasons = Array.isArray(data.reasons) ? data.reasons.filter(r => typeof r === 'string' && r.trim()) : [];
  const missingReasons = reasons.filter(r => r.startsWith('缺失'));
  const normalReasons = reasons.filter(r => !r.startsWith('缺失'));
  const shownReasons = normalReasons.slice(0, 4);
  const moreCount = Math.max(0, normalReasons.length - shownReasons.length);

  const srcErrSummary = (sentiment === '数据不足' && typeof data.sourceErrorSummary === 'string')
    ? data.sourceErrorSummary.trim()
    : '';
  const srcErrPillHtml = srcErrSummary
    ? `<span class="linkage-reason-pill linkage-reason-missing" title="${esc(srcErrSummary)}">${esc(srcErrSummary)}</span>`
    : '';
  const reasonsHtml = shownReasons.map(r =>
    `<span class="linkage-reason-pill">${esc(r)}</span>`
  ).join('') + (moreCount > 0 ? `<span class="linkage-reason-pill muted">+${moreCount}项</span>` : '')
    + srcErrPillHtml
    + missingReasons.map(r => `<span class="linkage-reason-pill linkage-reason-missing">${esc(r)}</span>`).join('');

  const intradayHtml = mode === 'intraday' ? buildIntradayConsistencyHtml(data.assets) : '';
  const asOfText = formatLinkageAsOf(data.asOf);
  const disclaimerText = typeof data.disclaimer === 'string' && data.disclaimer
    ? data.disclaimer
    : '隔夜信号只解释开盘情绪，不代表全天方向';
  const tooltipParts = [...reasons];
  if (srcErrSummary && !tooltipParts.some(t => t.includes(srcErrSummary))) {
    tooltipParts.push(srcErrSummary);
  }
  const tooltip = tooltipParts.length ? tooltipParts.join('；') : disclaimerText;

  bar.classList.remove('hidden');
  bar.className = `linkage-signal-bar ${sentCls}`;
  bar.title = tooltip;
  bar.innerHTML = `
    <div class="linkage-main-row">
      <span class="linkage-mode-tag">${esc(modeLabel)}</span>
      <span class="linkage-sentiment-pill ${esc(sentCls)}">${esc(sentiment)}</span>
      ${intradayHtml}
      <div class="linkage-reasons">${reasonsHtml}</div>
    </div>
    <div class="linkage-meta">
      <span class="linkage-asof mono">时点 ${esc(asOfText)}</span>
      <span class="linkage-disclaimer">${esc(disclaimerText)}</span>
    </div>
  `;
}

async function fetchLinkageBrief() {
  const bar = document.getElementById('linkage-signal-bar');
  if (!bar) return;
  const seq = ++linkageFetchSeq;
  try {
    const res = await fetch('/api/macro/linkage-brief', { cache: 'no-store' });
    if (seq !== linkageFetchSeq) return;
    if (!res.ok) {
      bar.classList.add('hidden');
      bar.innerHTML = '';
      return;
    }
    const data = await res.json().catch(() => null);
    if (seq !== linkageFetchSeq) return;
    renderLinkageSignalBar(data);
  } catch {
    if (seq !== linkageFetchSeq) return;
    bar.classList.add('hidden');
    bar.innerHTML = '';
  }
}

function formatVersionStartedAt(raw) {
  if (!raw || typeof raw !== 'string') return '—';
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return raw;
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    }).formatToParts(dt);
    const map = {};
    for (const p of parts) {
      if (p.type !== 'literal') map[p.type] = p.value;
    }
    const hour = map.hour === '24' ? '00' : (map.hour || '00');
    return `${map.year}-${map.month}-${map.day} ${hour}:${map.minute}:${map.second || '00'} (UTC+8)`;
  } catch {
    return raw;
  }
}

async function fetchBuildVersion() {
  const el = document.getElementById('app-build-version');
  if (!el) return;
  try {
    const res = await fetch('/api/version', { cache: 'no-store' });
    if (!res.ok) {
      el.classList.add('hidden');
      return;
    }
    const data = await res.json().catch(() => null);
    if (!data || typeof data !== 'object' || typeof data.build !== 'string' || !data.build.trim()) {
      el.classList.add('hidden');
      return;
    }
    const buildText = data.build.trim();
    const commitText = typeof data.commit === 'string' && data.commit.trim() ? data.commit.trim() : '无 git（已降级）';
    const versionText = typeof data.version === 'string' && data.version.trim()
      ? `v${data.version.trim().replace(/^v/i, '')}`
      : '—';
    const startedText = formatVersionStartedAt(data.startedAt);
    const nodeText = typeof data.node === 'string' && data.node.trim() ? data.node.trim() : '—';

    el.textContent = `build ${buildText}`;
    el.title = [
      `构建标识: ${buildText}`,
      `Commit: ${commitText}`,
      `Package Version: ${versionText}`,
      `启动时间: ${startedText}`,
      `Node 版本: ${nodeText}`
    ].join('\n');
    el.classList.remove('hidden');
  } catch {
    el.classList.add('hidden');
  }
}

let aihotFetchSeq = 0;

function safeHttpUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.href;
  } catch {
    return '';
  }
}

function truncateAihotText(raw, maxLen = 78) {
  const s = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  if (s.length <= maxLen) return s;
  return `${s.slice(0, Math.max(1, maxLen - 1))}…`;
}

function formatAihotTime(raw) {
  if (!raw || typeof raw !== 'string') return '—';
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return '—';
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Shanghai',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).formatToParts(dt);
    const map = {};
    for (const p of parts) {
      if (p.type !== 'literal') map[p.type] = p.value;
    }
    const hour = map.hour === '24' ? '00' : (map.hour || '00');
    return `${map.month}-${map.day} ${hour}:${map.minute}`;
  } catch {
    return '—';
  }
}

function buildAihotLinkHtml(entry, text) {
  const href = safeHttpUrl(entry?.links?.original) || safeHttpUrl(entry?.links?.aihot);
  if (href) {
    return `<a class="aihot-link" href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(text)}</a>`;
  }
  return `<span class="aihot-link aihot-no-link">${esc(text)}</span>`;
}

function renderAihotHotspots(data) {
  const badgeEl = document.getElementById('aihot-status-badge');
  const metaEl = document.getElementById('aihot-meta');
  const errEl = document.getElementById('aihot-error');
  const topicsEl = document.getElementById('aihot-hot-topics');
  const itemsEl = document.getElementById('aihot-selected-items');
  if (!metaEl || !topicsEl || !itemsEl) return;

  const hotTopics = Array.isArray(data?.hotTopics) ? data.hotTopics : [];
  const items = Array.isArray(data?.items) ? data.items : [];
  const stale = Boolean(data?.stale);
  const fetchedAt = typeof data?.fetchedAt === 'string' && data.fetchedAt ? data.fetchedAt : null;
  const errMsg = typeof data?.error === 'string' && data.error.trim() ? data.error.trim() : '';

  const relevantCount = [...hotTopics.slice(0, 10), ...items].filter(x => x && x.aShareRelevant === true).length;

  if (badgeEl) {
    if (stale) {
      badgeEl.textContent = '已过期';
      badgeEl.className = 'badge aihot-badge-stale';
    } else if (relevantCount > 0) {
      badgeEl.textContent = `A股相关 ${relevantCount}`;
      badgeEl.className = 'badge aihot-badge-ashare';
    } else {
      badgeEl.textContent = '';
      badgeEl.className = 'badge badge-neutral hidden';
    }
  }

  const fetchedLabel = fetchedAt ? formatAihotTime(fetchedAt) : '';
  if (stale) {
    metaEl.textContent = fetchedLabel
      ? `抓取于 ${fetchedLabel} · 数据已过期（保留上次结果）`
      : '数据已过期或暂不可用';
  } else if (fetchedLabel) {
    metaEl.textContent = `抓取于 ${fetchedLabel} · 榜单 ${hotTopics.length} / 精选 ${items.length}`;
  } else {
    metaEl.textContent = '暂无热点数据';
  }

  if (errEl) {
    if (errMsg) {
      errEl.textContent = `获取异常：${errMsg}`;
      errEl.classList.remove('hidden');
    } else {
      errEl.textContent = '';
      errEl.classList.add('hidden');
    }
  }

  const top10 = hotTopics.slice(0, 10);
  if (top10.length === 0) {
    topicsEl.innerHTML = `<li class="aihot-empty muted">暂无热点榜单</li>`;
  } else {
    topicsEl.innerHTML = top10.map((t, idx) => {
      const rank = Number.isInteger(Number(t?.rank)) && Number(t.rank) > 0 ? Number(t.rank) : (idx + 1);
      const title = typeof t?.title === 'string' && t.title.trim() ? t.title.trim() : '（无标题）';
      const sourceName = typeof t?.source?.name === 'string' && t.source.name.trim() ? t.source.name.trim() : '未知来源';
      const timeStr = formatAihotTime(t?.latestAt);
      const kws = Array.isArray(t?.matchedKeywords) ? t.matchedKeywords.filter(k => typeof k === 'string') : [];
      const relBadge = t?.aShareRelevant
        ? `<span class="aihot-badge-ashare" title="命中关键词：${esc(kws.join('、'))}">A股相关</span>`
        : '';
      return `
        <li class="aihot-topic-row ${t?.aShareRelevant ? 'is-relevant' : ''}">
          <span class="aihot-rank mono ${rank <= 3 ? 'top3' : ''}">${esc(rank)}</span>
          <div class="aihot-row-main">
            <div class="aihot-title-line">${buildAihotLinkHtml(t, title)}</div>
            <div class="aihot-row-meta">
              ${relBadge}
              <span>${esc(sourceName)}</span>
              <span class="mono">${esc(timeStr)}</span>
            </div>
          </div>
        </li>
      `;
    }).join('');
  }

  if (items.length === 0) {
    itemsEl.innerHTML = `<li class="aihot-empty muted">暂无精选条目</li>`;
  } else {
    itemsEl.innerHTML = items.map(item => {
      const title = typeof item?.title === 'string' && item.title.trim() ? item.title.trim() : '（无标题）';
      const summary = truncateAihotText(item?.summary, 78);
      const sourceName = typeof item?.source?.name === 'string' && item.source.name.trim() ? item.source.name.trim() : '未知来源';
      const timeStr = formatAihotTime(item?.publishedAt || item?.discoveredAt);
      const kws = Array.isArray(item?.matchedKeywords) ? item.matchedKeywords.filter(k => typeof k === 'string') : [];
      const relBadge = item?.aShareRelevant
        ? `<span class="aihot-badge-ashare" title="命中关键词：${esc(kws.join('、'))}">A股相关</span>`
        : '';
      return `
        <li class="aihot-item-row ${item?.aShareRelevant ? 'is-relevant' : ''}">
          <div class="aihot-title-line">${buildAihotLinkHtml(item, title)}</div>
          ${summary ? `<div class="aihot-summary muted">${esc(summary)}</div>` : ''}
          <div class="aihot-row-meta">
            ${relBadge}
            <span>${esc(sourceName)}</span>
            <span class="mono">${esc(timeStr)}</span>
          </div>
        </li>
      `;
    }).join('');
  }
}

async function fetchAihotHotspots() {
  const panel = document.getElementById('side-aihot-panel');
  if (!panel) return;
  const errEl = document.getElementById('aihot-error');
  const metaEl = document.getElementById('aihot-meta');
  const badgeEl = document.getElementById('aihot-status-badge');
  const refreshBtn = document.getElementById('btn-side-aihot-refresh');
  const seq = ++aihotFetchSeq;

  if (refreshBtn) refreshBtn.disabled = true;
  try {
    const res = await fetch('/api/aihot/hotspots', { cache: 'no-store' });
    if (seq !== aihotFetchSeq) return;
    if (!res.ok) {
      const errData = await res.json().catch(() => null);
      throw new Error(errData?.error || `HTTP ${res.status}`);
    }
    const data = await res.json().catch(() => null);
    if (seq !== aihotFetchSeq) return;
    if (!data || typeof data !== 'object') {
      throw new Error('响应格式异常');
    }
    renderAihotHotspots(data);
  } catch (err) {
    if (seq !== aihotFetchSeq) return;
    const msg = err?.message || '网络异常';
    if (errEl) {
      errEl.textContent = `加载失败：${msg}`;
      errEl.classList.remove('hidden');
    }
    if (badgeEl) {
      badgeEl.textContent = '异常';
      badgeEl.className = 'badge aihot-badge-stale';
    }
    if (metaEl && !metaEl.textContent.includes('抓取于')) {
      metaEl.textContent = '暂未获取到 AI 热点数据';
    }
  } finally {
    if (refreshBtn) refreshBtn.disabled = false;
  }
}

function initAihotPanel() {
  const panel = document.getElementById('side-aihot-panel');
  if (!panel) return;
  document.getElementById('btn-side-aihot-refresh')?.addEventListener('click', () => {
    fetchAihotHotspots();
  });
  fetchAihotHotspots();
  setInterval(fetchAihotHotspots, 5 * 60 * 1000);
}

async function init() {
  const safeRunModule = (label, fn) => {
    try {
      return fn();
    } catch (err) {
      console.error(`Failed to init ${label}:`, err);
      showToast('模块初始化失败', `${label} 启动异常 (${err?.message || '未知错误'})`, true);
      return null;
    }
  };

  fetchBuildVersion();
  updateMarketClock();
  setInterval(updateMarketClock, 1000);
  refreshMarketSessionCache().then(() => updateMarketClock());
  setInterval(refreshMarketSessionCache, 60 * 1000);
  fetchLinkageBrief();
  setInterval(fetchLinkageBrief, 60 * 1000);
  safeRunModule('市场环境温度计', () => initRegimeThermometer({
    showToast: (title, msg, isErr) => showToast(title, msg, isErr)
  }));
  safeRunModule('日内微观承接', () => initIntradayMicro({
    showToast: (title, msg, isErr) => showToast(title, msg, isErr)
  }));
  safeRunModule('AIHOT热点', () => initAihotPanel());
  safeRunModule('事件绑定', () => bindEvents());
  safeRunModule('持仓风控轮播', () => startRiskTickerTimer());

  let portfolioLoaded = false;
  try {
    portfolioLoaded = await loadPortfolio();
  } catch (err) {
    console.error('Failed to load portfolio:', err);
    state.portfolioLoadFailed = true;
    state.portfolioError = state.portfolioError || {
      message: err?.message || '无法连接 /api/portfolio',
      code: err?.code || null,
      quarantinedPath: err?.quarantinedPath || null,
      latestBackup: err?.latestBackup || null,
      dataCorrupt: Boolean(err?.dataCorrupt)
    };
    renderPortfolioErrorBanner();
    showToast('组合加载失败', `${err?.message || '无法连接 /api/portfolio'}；其余模块已继续加载，暂已阻止覆盖保存`, true);
    window.__updateFeedHealth?.('portfolio', {
      label: '持仓组合',
      source: 'error',
      level: 'error',
      detail: err?.message || '加载失败'
    });
    renderAll();
  }

  try {
    await ensureKlinesForWatchlist();
  } catch (err) {
    console.error('Failed to ensure watchlist klines:', err);
  }

  try {
    await fetchQuotes();
  } catch (err) {
    console.error('Initial fetchQuotes failed:', err);
  }

  if (portfolioLoaded) {
    recalibrateDynamicStops(false);
  }
  setInterval(() => recalibrateDynamicStops(false), 5 * 60 * 1000);
  setupPolling();

  const addWatchlistHelper = async (sym, name) => {
    if (!state.portfolio.watchlist.includes(sym)) {
      const prevWatchlist = [...state.portfolio.watchlist];
      state.portfolio.watchlist.push(sym);
      const saved = await savePortfolio({ watchlist: state.portfolio.watchlist });
      if (!saved) {
        state.portfolio.watchlist = prevWatchlist;
        return;
      }
      await ensureKlinesForWatchlist();
      await fetchQuotes();
      showToast('已加入自选', `${name || sym} 已加入自选监控`);
    } else {
      showToast('提示', `${name || sym} 已在自选列表中`);
    }
  };

  screenerDigestApi = safeRunModule('选股与简报', () => initScreenerAndDigest({
    showToast: (title, msg, level) => showToast(title, msg, level === 'warn'),
    addToWatchlist: addWatchlistHelper,
    openKlineModal: (sym, name, period, navList) => openKlineModal(sym, name, period, navList),
    getShowMarketValue: () => state.showTotalMarketValue,
    onShowMarketValueChange: val => {
      applyMarketValueVisibility(val);
      renderAll();
    },
    onResonanceChange: map => {
      state.resonanceMap = map || new Map();
      renderAll();
    }
  }));

  safeRunModule('行业热力图', () => initSectorHeatmap({
    showToast: (title, msg, isErr) => showToast(title, msg, isErr),
    addToWatchlist: addWatchlistHelper,
    openKlineModal: (sym, name, period) => openKlineModal(sym, name, period)
  }));

  safeRunModule('宏观监控', () => initMacroMonitor({
    showToast: (title, msg, isErr) => showToast(title, msg, isErr),
    notifyIncident: (title, msg, isErr) => {
      showToast(title, msg, isErr);
      playAlertChime();
      sendDesktopNotification(title, msg);
    }
  }));

  safeRunModule('16资产相关矩阵', () => initCorrelationMatrix({
    showToast: (title, msg, isErr) => showToast(title, msg, isErr)
  }));

  safeRunModule('领先滞后与暴露复盘', () => initLeadLagExposure({
    showToast: (title, msg, isErr) => showToast(title, msg, isErr)
  }));

  safeRunModule('ETF量能监控', () => initEtfVolumeMonitor({
    showToast: (title, msg, isErr, onClick) => showToast(title, msg, isErr, onClick),
    openKlineModal: (sym, name, period, navList) => openKlineModal(sym, name, period, navList)
  }));

  safeRunModule('连板梯队', () => initLimitUpView({
    showToast: (title, msg, isErr, onClick) => showToast(title, msg, isErr, onClick),
    openKlineModal: (sym, name, period, navList) => openKlineModal(sym, name, period, navList)
  }));

  safeRunModule('多语言', () => applyI18n(getLang()));

  safeRunModule('分时策略', () => initStrategiesView({
    showToast: (title, msg, isErr) => showToast(title, msg, isErr),
    normalizeCode: normalizeCodeInput,
    getAvailableSymbols: () => {
      const syms = [...new Set([
        ...state.portfolio.holdings.map(h => h.symbol),
        ...state.portfolio.watchlist
      ])];
      if (!syms.length) syms.push('sh600519');
      return syms.map(sym => {
        const q = state.quotes[sym];
        const h = state.portfolio.holdings.find(x => x.symbol === sym);
        return { symbol: sym, code: sym.slice(2), name: q?.name || h?.name || sym };
      });
    }
  }));

  safeRunModule('做T训练', () => initT0Trainer({
    showToast: (title, msg, isErr) => showToast(title, msg, isErr)
  }));

  portfolioRiskApi = safeRunModule('组合风险分析', () => initPortfolioRisk({
    showToast: (title, msg, isErr) => showToast(title, msg, isErr),
    openKlineModal: (sym, name, period) => openKlineModal(sym, name, period),
    getShowMarketValue: () => state.showTotalMarketValue
  }));
}

init();
