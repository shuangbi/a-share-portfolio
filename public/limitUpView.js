/**
 * Limit-Up Streak Ladder (连板梯队) & Market Sentiment UI module.
 */

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function isFiniteNum(v) {
  return v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
}

function fmtNum(v, digits = 2, fallback = '—') {
  return isFiniteNum(v) ? Number(v).toFixed(digits) : fallback;
}

function sentimentBadgeClass(level) {
  if (level === 'hot') return 'sentiment-hot';
  if (level === 'warm') return 'sentiment-warm';
  if (level === 'cold') return 'sentiment-cold';
  if (level === 'no_data') return 'sentiment-insufficient';
  return 'sentiment-neutral';
}

export function initLimitUpView({ showToast, openKlineModal }) {
  let onlyLianban = false;
  let lastData = null;
  let lastSuccessTimeStr = '';

  const els = {
    meta: document.getElementById('limitup-meta'),
    btnRefresh: document.getElementById('btn-refresh-limitup'),
    btnToggleLianban: document.getElementById('btn-toggle-only-lianban'),
    summary: document.getElementById('limitup-summary'),
    industries: document.getElementById('limitup-industries'),
    ladder: document.getElementById('limitup-ladder'),
    zbList: document.getElementById('limitup-zb-list')
  };

  function renderData(data) {
    lastData = data;
    if (!data) return;

    const s = data.summary || {};
    const isNoData = data.source === 'no_data';
    const missingPools = Array.isArray(data.missingPools) ? data.missingPools : [];
    const timeStr = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    if (els.meta) {
      if (isNoData) {
        els.meta.textContent = `日期：${data.date || '—'} · 涨停股池数据缺失（no_data） · 更新于 ${timeStr}`;
      } else if (missingPools.length > 0) {
        const poolText = missingPools.map(p => (p === 'zt' ? '涨停池' : p === 'zb' ? '炸板池' : p)).join('/');
        els.meta.textContent = `日期：${data.date || '—'} · 数据源：东方财富（部分缺失：${poolText}） · 更新于 ${timeStr}`;
      } else {
        els.meta.textContent = `日期：${data.date || '—'} · 数据源：东方财富涨停股池 · 更新于 ${timeStr}`;
      }
    }

    if (els.summary) {
      const zbRate = isFiniteNum(s.zbRate) ? Number(s.zbRate) : null;
      const maxStreakText = isFiniteNum(s.maxStreak) ? `${Number(s.maxStreak)} 连板` : '—';
      const ztCountText = isFiniteNum(s.ztCount) ? `${Number(s.ztCount)} 只` : '—';
      const lianbanText = isFiniteNum(s.lianbanCount) ? `${Number(s.lianbanCount)} 只` : '—';
      const zbCountText = isFiniteNum(s.zbCount) ? `${Number(s.zbCount)} 只` : '—';
      const badgeLevel = isNoData ? 'no_data' : s.sentimentLevel;
      const badgeLabel = s.sentimentLabel || (isNoData ? '数据缺失' : '震荡分化');
      els.summary.innerHTML = `
        <div class="limitup-kpi-card">
          <div class="muted">最高连板</div>
          <div class="mono up-text limitup-kpi-val">${maxStreakText}</div>
        </div>
        <div class="limitup-kpi-card">
          <div class="muted">涨停家数</div>
          <div class="mono up-text limitup-kpi-val">${ztCountText}</div>
        </div>
        <div class="limitup-kpi-card">
          <div class="muted">连板梯队 (≥2板)</div>
          <div class="mono up-text limitup-kpi-val">${lianbanText}</div>
        </div>
        <div class="limitup-kpi-card">
          <div class="muted">炸板家数 / 炸板率</div>
          <div class="mono limitup-kpi-val">${zbCountText} · <span class="${zbRate !== null && zbRate >= 40 ? 'down-text' : ''}">${zbRate !== null ? `${zbRate}%` : '—'}</span></div>
        </div>
        <div class="limitup-kpi-card">
          <div class="muted">市场情绪温度</div>
          <div><span class="sentiment-badge ${sentimentBadgeClass(badgeLevel)}">${esc(badgeLabel)}</span></div>
        </div>
      `;
    }

    if (els.industries) {
      const inds = Array.isArray(data.topIndustries) ? data.topIndustries : [];
      els.industries.innerHTML = inds.length
        ? `<span class="muted" style="font-size:12px;">涨停主线行业：</span>` +
          inds.map(ind => `<span class="limitup-ind-chip">${esc(ind.name || '—')} <strong class="mono up-text">${ind.count ?? '—'}</strong></span>`).join('')
        : '';
    }

    if (els.ladder) {
      const tiers = (Array.isArray(data.tiers) ? data.tiers : []).filter(t => !onlyLianban || (Number(t.streak) || 0) >= 2);
      if (!tiers.length) {
        const emptyMsg = (isNoData || missingPools.includes('zt'))
          ? '涨停股池数据缺失，请稍后重试'
          : (onlyLianban ? '当前暂无2板及以上连板标的' : '当前暂无涨停数据');
        els.ladder.innerHTML = `<div class="empty-state">${esc(emptyMsg)}</div>`;
      } else {
        els.ladder.innerHTML = tiers.map(tier => {
          const isHigh = (Number(tier.streak) || 0) >= 3;
          const stocks = Array.isArray(tier.stocks) ? tier.stocks : [];
          const cards = stocks.map(st => {
            const firstTime = String(st.firstLimitTime || '').slice(0, 5) || '—';
            const sealText = isFiniteNum(st.sealFundYi) ? `${fmtNum(st.sealFundYi)}亿` : '—';
            return `
            <button type="button" class="limitup-stock-card ${isHigh ? 'high-streak' : ''}" data-lu-sym="${esc(st.symbol)}" data-lu-name="${esc(st.name || '—')}" title="点击查看 ${esc(st.name || '—')} 分时/K线">
              <div class="lu-card-top">
                <strong>${esc(st.name || '—')}</strong>
                <span class="muted mono">${esc(st.code || '—')}</span>
              </div>
              <div class="lu-card-mid">
                <span class="lu-ind-tag">${esc(st.industry || '—')}</span>
                <span class="mono muted">${esc(firstTime)}封</span>
              </div>
              <div class="lu-card-bot mono">
                <span>封单 ${sealText}</span>
                <span>${Number(st.openCount) > 0 ? `${st.openCount}炸` : '一字/零炸'}</span>
              </div>
            </button>
          `;
          }).join('');

          return `
            <div class="limitup-tier-row">
              <div class="limitup-tier-label ${isHigh ? 'high' : ''}">
                <span class="tier-name">${esc(tier.label || '—')}</span>
                <span class="tier-count mono">${tier.count ?? stocks.length}只</span>
              </div>
              <div class="limitup-tier-stocks">${cards}</div>
            </div>
          `;
        }).join('');
      }
    }

    if (els.zbList) {
      const zbs = Array.isArray(data.zbStocks) ? data.zbStocks : [];
      els.zbList.innerHTML = zbs.length
        ? zbs.map(st => {
            const pct = isFiniteNum(st.changePct) ? Number(st.changePct) : null;
            const cls = pct === null ? 'muted' : pct >= 0 ? 'up-text' : 'down-text';
            const sign = pct !== null && pct >= 0 ? '+' : '';
            return `
              <button type="button" class="zb-chip" data-lu-sym="${esc(st.symbol)}" data-lu-name="${esc(st.name || '—')}">
                <span>${esc(st.name || '—')}</span>
                <span class="mono ${cls}">${pct !== null ? `${sign}${pct.toFixed(2)}%` : '—'}</span>
                <span class="muted">${esc(st.industry || '—')}</span>
              </button>
            `;
          }).join('')
        : `<span class="muted" style="font-size:12px;">${esc((isNoData || missingPools.includes('zb')) ? '炸板股池数据缺失' : '当前无炸板标的')}</span>`;
    }
  }

  async function loadLimitUp() {
    if (els.btnRefresh) els.btnRefresh.disabled = true;
    try {
      const res = await fetch(`/api/market/limit-up?_t=${Date.now()}`, { cache: 'no-store' });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      if (!data || typeof data !== 'object') throw new Error('响应格式异常');
      lastSuccessTimeStr = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      renderData(data);
      const missingPools = Array.isArray(data.missingPools) ? data.missingPools : [];
      if (data.source === 'no_data') {
        window.__updateFeedHealth?.('limitup', {
          label: '连板梯队/涨停池',
          source: 'no_data',
          level: 'warn',
          detail: '涨停股池数据缺失'
        });
      } else if (missingPools.length > 0) {
        window.__updateFeedHealth?.('limitup', {
          label: '连板梯队/涨停池',
          source: data.source || 'eastmoney',
          level: 'warn',
          detail: `部分缺失(${missingPools.join('/')})`
        });
      } else {
        window.__updateFeedHealth?.('limitup', {
          label: '连板梯队/涨停池',
          source: data.source || 'eastmoney',
          level: 'ok',
          detail: `${isFiniteNum(data.summary?.ztCount) ? Number(data.summary.ztCount) : '—'}涨停`
        });
      }
    } catch (err) {
      const errMsg = err?.message || '请求失败';
      const lastOkNote = lastSuccessTimeStr ? `（上次成功 ${lastSuccessTimeStr}）` : '';
      if (els.meta) {
        els.meta.textContent = `加载失败：${errMsg}${lastOkNote}`;
      }
      if (!lastData && els.ladder) {
        els.ladder.innerHTML = `<div class="empty-state">加载连板梯队失败：${esc(errMsg)}${esc(lastOkNote)}</div>`;
      }
      window.__updateFeedHealth?.('limitup', { label: '连板梯队/涨停池', source: 'error', level: 'error', detail: `${errMsg}${lastOkNote}` });
      showToast('加载连板梯队失败', `${errMsg}${lastOkNote}`, true);
    } finally {
      if (els.btnRefresh) els.btnRefresh.disabled = false;
    }
  }

  els.btnRefresh?.addEventListener('click', loadLimitUp);

  els.btnToggleLianban?.addEventListener('click', () => {
    onlyLianban = !onlyLianban;
    els.btnToggleLianban.classList.toggle('active', onlyLianban);
    renderData(lastData);
  });

  const handleStockClick = e => {
    const btn = e.target.closest('[data-lu-sym]');
    if (btn && openKlineModal) {
      openKlineModal(btn.dataset.luSym, btn.dataset.luName, '101', []);
    }
  };
  els.ladder?.addEventListener('click', handleStockClick);
  els.zbList?.addEventListener('click', handleStockClick);

  document.querySelector('.tab-btn[data-tab="limitup"]')?.addEventListener('click', loadLimitUp);
}
