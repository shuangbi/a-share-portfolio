/**
 * Market Regime Thermometer (市场环境温度计：主升 / 震荡 / 冰点) UI module.
 * Fetches /api/market/regime once per refresh and renders the exact same payload
 * into both Home (#regime-thermometer-bar) and Screener (#regime-thermometer-bar-screener).
 * Strictly descriptive: never hides no_data/error states and never renders 0 for missing data.
 */

const MOUNT_IDS = ['regime-thermometer-bar', 'regime-thermometer-bar-screener'];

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

function formatRegimeAsOf(asOf) {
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

function regimeClass(regime) {
  if (regime === 'strong') return 'regime-strong';
  if (regime === 'range') return 'regime-range';
  if (regime === 'ice') return 'regime-ice';
  return 'regime-no-data';
}

function buildMissingPill(text) {
  return `<span class="regime-reason-pill regime-reason-missing">${esc(text)}</span>`;
}

function buildLoadingHtml() {
  return `
    <div class="regime-main-row">
      <span class="regime-tag">市场环境</span>
      <span class="regime-pill regime-loading">市场温度加载中…</span>
    </div>
    <div class="regime-meta">
      <span class="regime-disclaimer">描述性环境提示，不自动调整仓位、阈值或排序</span>
      <button type="button" class="btn btn-ghost btn-xs regime-refresh-btn" title="刷新市场温度">↻</button>
    </div>
  `;
}

function buildErrorHtml(errMsg) {
  return `
    <div class="regime-main-row">
      <span class="regime-tag">市场环境</span>
      <span class="regime-pill regime-error">市场温度加载失败</span>
      <div class="regime-reasons">
        ${buildMissingPill(`原因：${errMsg || '请求异常'}`)}
      </div>
    </div>
    <div class="regime-meta">
      <span class="regime-hint">仅作环境描述提示，暂无法获取温度，不自动调整仓位或阈值</span>
      <button type="button" class="btn btn-ghost btn-xs regime-refresh-btn" title="重试加载市场温度">↻ 重试</button>
    </div>
  `;
}

function buildRegimeHtml(data) {
  const isOk = data?.status === 'ok' && isFiniteNum(data?.temperature);
  const missing = Array.isArray(data?.missing) ? data.missing : [];
  const reasons = Array.isArray(data?.reasons) ? data.reasons.filter(r => typeof r === 'string' && r.trim()) : [];
  const asOfText = formatRegimeAsOf(data?.asOf);
  const hint = typeof data?.hint === 'string' && data.hint.trim()
    ? data.hint.trim()
    : '仅作环境描述提示，不自动调整仓位或阈值';
  const disclaimer = typeof data?.disclaimer === 'string' && data.disclaimer.trim()
    ? data.disclaimer.trim()
    : '描述性统计，非预测或投资推荐；跌停为 ≤-9.8% 近似，广度为申万成分样本。';

  if (!isOk) {
    const missingPills = reasons.length > 0
      ? reasons.map(r => buildMissingPill(r)).join('')
      : buildMissingPill('广度或涨停股池数据缺失');
    return {
      cls: 'regime-no-data',
      tooltip: reasons.length ? reasons.join('；') : disclaimer,
      html: `
        <div class="regime-main-row">
          <span class="regime-tag">市场环境</span>
          <span class="regime-pill regime-no-data">市场温度数据不足</span>
          <div class="regime-reasons">${missingPills}</div>
        </div>
        <div class="regime-meta">
          <span class="regime-asof mono">时点 ${esc(asOfText)}</span>
          <span class="regime-hint">${esc(hint)}</span>
          <span class="regime-disclaimer">${esc(disclaimer)}</span>
          <button type="button" class="btn btn-ghost btn-xs regime-refresh-btn" title="刷新市场温度">↻</button>
        </div>
      `
    };
  }

  const tempStr = Number(data.temperature).toFixed(1);
  const label = typeof data.label === 'string' && data.label.trim() ? data.label.trim() : '震荡';
  const rCls = regimeClass(data.regime);

  const pillsHtml = reasons.map(r => {
    const isWarn = r.includes('缺失') || r.includes('部分数据缺失');
    return isWarn
      ? buildMissingPill(r)
      : `<span class="regime-reason-pill">${esc(r)}</span>`;
  }).join('');

  const partialTag = missing.length > 0
    ? `<span class="regime-partial-tag">缺${esc(missing.length)}项 · 重归一</span>`
    : '';

  return {
    cls: rCls,
    tooltip: reasons.length ? `${reasons.join('；')}。${disclaimer}` : disclaimer,
    html: `
      <div class="regime-main-row">
        <span class="regime-tag">市场环境</span>
        <span class="regime-pill ${esc(rCls)}">市场温度 <strong class="mono">${esc(tempStr)}</strong> · ${esc(label)}</span>
        ${partialTag}
        <div class="regime-reasons">${pillsHtml}</div>
      </div>
      <div class="regime-meta">
        <span class="regime-asof mono">时点 ${esc(asOfText)}</span>
        <span class="regime-hint">${esc(hint)}</span>
        <span class="regime-disclaimer">${esc(disclaimer)}</span>
        <button type="button" class="btn btn-ghost btn-xs regime-refresh-btn" title="刷新市场温度">↻</button>
      </div>
    `
  };
}

export function initRegimeThermometer({ showToast } = {}) {
  const els = MOUNT_IDS
    .map(id => document.getElementById(id))
    .filter(Boolean);

  if (els.length === 0) {
    return { refresh: async () => null, getLastData: () => null };
  }

  let fetchSeq = 0;
  let lastData = null;

  function applyToAll(stateCls, html, tooltip = '') {
    for (const el of els) {
      const isCompact = el.id === 'regime-thermometer-bar-screener';
      el.className = `regime-thermometer-bar${isCompact ? ' regime-thermometer-compact' : ''} ${stateCls}`;
      el.title = tooltip;
      el.innerHTML = html;
    }
  }

  function setRefreshDisabled(disabled) {
    for (const el of els) {
      const btn = el.querySelector('.regime-refresh-btn');
      if (btn) btn.disabled = Boolean(disabled);
    }
  }

  async function refresh() {
    const seq = ++fetchSeq;
    setRefreshDisabled(true);
    try {
      const res = await fetch(`/api/market/regime?_t=${Date.now()}`, { cache: 'no-store' });
      const data = await res.json().catch(() => null);
      if (seq !== fetchSeq) return lastData;
      if (!res.ok) {
        throw new Error(data?.error || `HTTP ${res.status}`);
      }
      if (!data || typeof data !== 'object' || (data.status !== 'ok' && data.status !== 'no_data')) {
        throw new Error('响应格式异常');
      }
      lastData = data;
      const view = buildRegimeHtml(data);
      applyToAll(view.cls, view.html, view.tooltip);
      window.__updateFeedHealth?.('regime', {
        label: '市场环境温度计',
        source: data.sources?.breadth || 'no_data',
        sources: [data.sources?.breadth, data.sources?.limitUp].filter(Boolean),
        level: data.status === 'ok' && (!Array.isArray(data.missing) || data.missing.length === 0) ? 'ok' : 'warn',
        detail: data.status === 'ok' && isFiniteNum(data.temperature)
          ? `${Number(data.temperature).toFixed(1)} · ${data.label || ''}`
          : '数据不足'
      });
      return data;
    } catch (err) {
      if (seq !== fetchSeq) return lastData;
      const errMsg = err?.message || '请求失败';
      applyToAll('regime-error', buildErrorHtml(errMsg), `市场温度加载失败：${errMsg}`);
      window.__updateFeedHealth?.('regime', {
        label: '市场环境温度计',
        source: 'error',
        level: 'error',
        detail: errMsg
      });
      if (typeof showToast === 'function') {
        showToast('市场温度加载失败', errMsg, true);
      }
      return null;
    } finally {
      if (seq === fetchSeq) {
        setRefreshDisabled(false);
      }
    }
  }

  for (const el of els) {
    el.addEventListener('click', e => {
      if (e.target.closest('.regime-refresh-btn')) {
        refresh();
      }
    });
  }

  applyToAll('regime-loading', buildLoadingHtml(), '正在获取市场环境温度');
  refresh();

  return {
    refresh,
    getLastData: () => lastData
  };
}
