/**
 * Intraday Microstructure & VWAP Hugging Bar (#42) UI module.
 * Fetches /api/market/intraday-micro once on startup and on manual refresh.
 * Strictly descriptive: never hides no_data/error states, never renders 0 for missing data,
 * and escapes all dynamic text via esc().
 */

const MOUNT_ID = 'intraday-micro-bar';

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

function formatAsOf(asOf) {
  if (!asOf) return '待更新';
  const dt = new Date(asOf);
  if (Number.isNaN(dt.getTime())) return String(asOf).slice(0, 19);
  try {
    return dt.toLocaleString('zh-CN', {
      timeZone: 'Asia/Shanghai',
      hour12: false,
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    });
  } catch {
    return String(asOf).slice(0, 19);
  }
}

function formatSignedPct(val, digits = 2) {
  if (!isFiniteNum(val)) return '—';
  const n = Number(val);
  const sign = n > 0 ? '+' : '';
  return `${sign}${n.toFixed(digits)}%`;
}

function buildLoadingHtml() {
  return `
    <div class="imicro-main-row">
      <span class="imicro-tag">日内承接</span>
      <span class="imicro-pill imicro-loading">日内承接加载中…</span>
    </div>
    <div class="imicro-meta">
      <span class="imicro-disclaimer">描述性微观统计，不构成预测或投资推荐，不调整阈值、评分或仓位</span>
      <button type="button" class="btn btn-ghost btn-xs imicro-refresh-btn" title="刷新日内微观承接">↻</button>
    </div>
  `;
}

function buildErrorHtml(errMsg) {
  return `
    <div class="imicro-main-row">
      <span class="imicro-tag">日内承接</span>
      <span class="imicro-pill imicro-error">日内承接加载失败</span>
      <div class="imicro-reasons">
        <span class="imicro-chip imicro-chip-missing">原因：${esc(errMsg || '请求异常')}</span>
      </div>
    </div>
    <div class="imicro-meta">
      <span class="imicro-disclaimer">仅作描述性提示，暂无法获取日内承接统计</span>
      <button type="button" class="btn btn-ghost btn-xs imicro-refresh-btn" title="重试加载日内微观承接">↻ 重试</button>
    </div>
  `;
}

function buildGroupChip(label, grp, truncNote = '') {
  if (!grp || typeof grp !== 'object') return '';
  const total = isFiniteNum(grp.totalCount) ? Number(grp.totalCount) : 0;
  const valid = isFiniteNum(grp.validCount) ? Number(grp.validCount) : 0;
  if (total === 0) {
    const emptyText = grp.emptyReason ? `（${grp.emptyReason}）` : '（空）';
    return `<span class="imicro-chip imicro-chip-missing">${esc(label)} 0${esc(emptyText)}</span>`;
  }
  if (grp.status !== 'ok' || valid === 0 || !isFiniteNum(grp.aboveRatioPct)) {
    return `<span class="imicro-chip imicro-chip-missing">${esc(label)} ${esc(valid)}/${esc(total)} 数据不足${truncNote ? ` · ${esc(truncNote)}` : ''}</span>`;
  }
  const ratio = Number(grp.aboveRatioPct).toFixed(1);
  return `<span class="imicro-chip">${esc(label)} 站稳 ${esc(grp.aboveCount)}/${esc(valid)}（${esc(ratio)}%）${truncNote ? ` · ${esc(truncNote)}` : ''}</span>`;
}

function buildFlagPills(symbols) {
  const flagged = (Array.isArray(symbols) ? symbols : []).filter(
    s => s && Array.isArray(s.flags) && s.flags.length > 0
  );
  if (flagged.length === 0) return '';

  const shown = flagged.slice(0, 6);
  const moreCount = Math.max(0, flagged.length - shown.length);

  const pills = shown.map(s => {
    const labels = s.flags.map(f => f?.label || f?.type || '').filter(Boolean);
    const details = s.flags.map(f => f?.detail || f?.label || '').filter(Boolean);
    const extraInfo = [];
    if (isFiniteNum(s.vwapDevPct)) extraInfo.push(`VWAP偏离 ${formatSignedPct(s.vwapDevPct, 2)}`);
    if (isFiniteNum(s.tickFlowRatio)) extraInfo.push(`Tick流向 ${Math.round(Number(s.tickFlowRatio) * 100)}%`);
    if (isFiniteNum(s.orderImbalance)) extraInfo.push(`委比 ${Number(s.orderImbalance).toFixed(2)}`);
    if (s.percentileBasisLabel) extraInfo.push(s.percentileBasisLabel);
    const title = [s.name || s.symbol, ...details, ...extraInfo].filter(Boolean).join('；');
    return `<span class="imicro-flag-pill" title="${esc(title)}"><strong>${esc(s.name || s.symbol)}</strong> ${esc(labels.join('·'))}</span>`;
  });

  if (moreCount > 0) {
    pills.push(`<span class="imicro-chip">+${esc(moreCount)}只</span>`);
  }
  return pills.join('');
}

function buildIntradayMicroHtml(data) {
  const overall = data?.overall || {};
  const groups = data?.groups || {};
  const meta = data?.meta || {};
  const symbols = Array.isArray(data?.symbols) ? data.symbols : [];
  const missing = Array.isArray(data?.missing) ? data.missing.filter(m => typeof m === 'string' && m.trim()) : [];
  const asOfText = formatAsOf(data?.asOf);
  const disclaimer = typeof data?.disclaimer === 'string' && data.disclaimer.trim()
    ? data.disclaimer.trim()
    : '描述性统计，不构成预测或投资推荐，不调整阈值、权重、评分或仓位。';

  const truncNote = Number(meta.watchlistTruncated) > 0
    ? `截断至${meta.watchlistUsed}/${meta.watchlistTotal}`
    : '';
  const isOk = data?.status === 'ok' && overall.status === 'ok' && isFiniteNum(overall.validCount) && Number(overall.validCount) > 0;

  if (!isOk) {
    const reasonItems = missing.length > 0
      ? missing.slice(0, 4)
      : [overall.reason || '暂无有效 VWAP 数据'];
    const extraMissing = Math.max(0, missing.length - reasonItems.length);
    const reasonChips = reasonItems.map(r => `<span class="imicro-chip imicro-chip-missing">${esc(r)}</span>`).join('')
      + (extraMissing > 0 ? `<span class="imicro-chip imicro-chip-missing">+${esc(extraMissing)}项</span>` : '');
    const resEmptyChip = groups?.resonance?.emptyReason
      ? `<span class="imicro-chip imicro-chip-missing">共振 ${esc(groups.resonance.emptyReason)}</span>`
      : '';
    return {
      cls: 'imicro-no-data',
      tooltip: `${reasonItems.join('；')}。${disclaimer}`,
      html: `
        <div class="imicro-main-row">
          <span class="imicro-tag">日内承接</span>
          <span class="imicro-pill imicro-no-data">日内承接数据不足</span>
          <div class="imicro-reasons">${reasonChips}${resEmptyChip}</div>
        </div>
        <div class="imicro-meta">
          <span class="imicro-asof mono">时点 ${esc(asOfText)}</span>
          <span class="imicro-disclaimer">${esc(disclaimer)}</span>
          <button type="button" class="btn btn-ghost btn-xs imicro-refresh-btn" title="刷新日内微观承接">↻</button>
        </div>
      `
    };
  }

  const aboveRatio = Number(overall.aboveRatioPct).toFixed(1);
  const pullbackText = isFiniteNum(overall.pullbackAvgDevPct)
    ? `回踩偏离均值 ${Number(overall.pullbackAvgDevPct).toFixed(2)}%`
    : '回踩偏离均值 —（无低于均价标的）';
  const deepest = overall.deepestPullback;
  const deepestChip = deepest && isFiniteNum(deepest.vwapDevPct)
    ? `<span class="imicro-chip">最深 ${esc(deepest.name || deepest.symbol)} ${esc(Number(deepest.vwapDevPct).toFixed(2))}%</span>`
    : '';

  const wlChip = buildGroupChip('自选', groups.watchlist, truncNote);
  const resChip = buildGroupChip('共振', groups.resonance);
  const flagPillsHtml = buildFlagPills(symbols);
  const partialChip = Number(overall.missingCount) > 0
    ? `<span class="imicro-chip imicro-chip-missing">缺${esc(overall.missingCount)}只</span>`
    : '';
  const proxyChip = typeof meta.percentileNote === 'string' && meta.percentileNote.trim()
    ? `<span class="imicro-chip imicro-chip-proxy" title="${esc(meta.percentileNote)}">量能代理</span>`
    : '';

  const overlapNote = (Number(groups?.watchlist?.totalCount) > 0 && Number(groups?.resonance?.totalCount) > 0)
    ? '同标的可同时计入自选与共振分组'
    : '';

  return {
    cls: 'imicro-ok',
    tooltip: `${disclaimer}${overlapNote ? `（${overlapNote}）` : ''}`,
    html: `
      <div class="imicro-main-row">
        <span class="imicro-tag">日内承接</span>
        <span class="imicro-pill imicro-ok">站稳 <strong class="mono">${esc(overall.aboveCount)}/${esc(overall.validCount)}（${esc(aboveRatio)}%）</strong> · ${esc(pullbackText)}</span>
        ${deepestChip}
        ${partialChip}
        <div class="imicro-reasons">
          ${wlChip}
          ${resChip}
          ${proxyChip}
          ${flagPillsHtml}
        </div>
      </div>
      <div class="imicro-meta">
        <span class="imicro-asof mono">时点 ${esc(asOfText)}</span>
        ${overlapNote ? `<span class="imicro-note">${esc(overlapNote)}</span>` : ''}
        <span class="imicro-disclaimer">${esc(disclaimer)}</span>
        <button type="button" class="btn btn-ghost btn-xs imicro-refresh-btn" title="刷新日内微观承接">↻</button>
      </div>
    `
  };
}

export function initIntradayMicro({ showToast } = {}) {
  const el = document.getElementById(MOUNT_ID);
  if (!el) {
    return { refresh: async () => null, getLastData: () => null };
  }

  let fetchSeq = 0;
  let lastData = null;

  function apply(stateCls, html, tooltip = '') {
    el.className = `intraday-micro-bar ${stateCls}`;
    el.title = tooltip;
    el.innerHTML = html;
  }

  function setRefreshDisabled(disabled) {
    const btn = el.querySelector('.imicro-refresh-btn');
    if (btn) btn.disabled = Boolean(disabled);
  }

  async function refresh() {
    const seq = ++fetchSeq;
    setRefreshDisabled(true);
    try {
      const res = await fetch(`/api/market/intraday-micro?_t=${Date.now()}`, { cache: 'no-store' });
      const data = await res.json().catch(() => null);
      if (seq !== fetchSeq) return lastData;
      if (!res.ok) {
        throw new Error(data?.error || `HTTP ${res.status}`);
      }
      if (!data || typeof data !== 'object' || (data.status !== 'ok' && data.status !== 'no_data')) {
        throw new Error('响应格式异常');
      }
      lastData = data;
      const view = buildIntradayMicroHtml(data);
      apply(view.cls, view.html, view.tooltip);
      window.__updateFeedHealth?.('intradayMicro', {
        label: '日内微观承接',
        source: data.meta?.quoteSource || 'no_data',
        level: data.status === 'ok' && Number(data.overall?.missingCount || 0) === 0 ? 'ok' : 'warn',
        detail: data.status === 'ok' && isFiniteNum(data.overall?.aboveRatioPct)
          ? `站稳 ${data.overall.aboveCount}/${data.overall.validCount}（${Number(data.overall.aboveRatioPct).toFixed(1)}%）`
          : '数据不足'
      });
      return data;
    } catch (err) {
      if (seq !== fetchSeq) return lastData;
      const errMsg = err?.message || '请求失败';
      apply('imicro-error', buildErrorHtml(errMsg), `日内承接加载失败：${errMsg}`);
      window.__updateFeedHealth?.('intradayMicro', {
        label: '日内微观承接',
        source: 'error',
        level: 'error',
        detail: errMsg
      });
      if (typeof showToast === 'function') {
        showToast('日内承接加载失败', errMsg, true);
      }
      return null;
    } finally {
      if (seq === fetchSeq) {
        setRefreshDisabled(false);
      }
    }
  }

  el.addEventListener('click', e => {
    if (e.target.closest('.imicro-refresh-btn')) {
      refresh();
    }
  });

  apply('imicro-loading', buildLoadingHtml(), '正在获取日内微观承接统计');
  refresh();

  return {
    refresh,
    getLastData: () => lastData
  };
}
