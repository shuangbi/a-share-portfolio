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

function sentimentBadgeClass(level) {
  if (level === 'hot') return 'sentiment-hot';
  if (level === 'warm') return 'sentiment-warm';
  if (level === 'cold') return 'sentiment-cold';
  return 'sentiment-neutral';
}

export function initLimitUpView({ showToast, openKlineModal }) {
  let onlyLianban = false;
  let lastData = null;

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
    const timeStr = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    if (els.meta) {
      els.meta.textContent = `日期：${data.date || '--'} · 数据源：东方财富涨停股池 · 更新于 ${timeStr}`;
    }

    if (els.summary) {
      els.summary.innerHTML = `
        <div class="limitup-kpi-card">
          <div class="muted">最高连板</div>
          <div class="mono up-text limitup-kpi-val">${s.maxStreak || 0} 连板</div>
        </div>
        <div class="limitup-kpi-card">
          <div class="muted">涨停家数</div>
          <div class="mono up-text limitup-kpi-val">${s.ztCount || 0} 只</div>
        </div>
        <div class="limitup-kpi-card">
          <div class="muted">连板梯队 (≥2板)</div>
          <div class="mono up-text limitup-kpi-val">${s.lianbanCount || 0} 只</div>
        </div>
        <div class="limitup-kpi-card">
          <div class="muted">炸板家数 / 炸板率</div>
          <div class="mono limitup-kpi-val">${s.zbCount || 0} 只 · <span class="${(s.zbRate || 0) >= 40 ? 'down-text' : ''}">${s.zbRate ?? 0}%</span></div>
        </div>
        <div class="limitup-kpi-card">
          <div class="muted">市场情绪温度</div>
          <div><span class="sentiment-badge ${sentimentBadgeClass(s.sentimentLevel)}">${esc(s.sentimentLabel || '震荡分化')}</span></div>
        </div>
      `;
    }

    if (els.industries) {
      const inds = data.topIndustries || [];
      els.industries.innerHTML = inds.length
        ? `<span class="muted" style="font-size:12px;">涨停主线行业：</span>` +
          inds.map(ind => `<span class="limitup-ind-chip">${esc(ind.name)} <strong class="mono up-text">${ind.count}</strong></span>`).join('')
        : '';
    }

    if (els.ladder) {
      const tiers = (data.tiers || []).filter(t => !onlyLianban || t.streak >= 2);
      if (!tiers.length) {
        els.ladder.innerHTML = `<div class="empty-state">${onlyLianban ? '当前暂无2板及以上连板标的' : '当前暂无涨停数据'}</div>`;
      } else {
        els.ladder.innerHTML = tiers.map(tier => {
          const isHigh = tier.streak >= 3;
          const cards = tier.stocks.map(st => `
            <button type="button" class="limitup-stock-card ${isHigh ? 'high-streak' : ''}" data-lu-sym="${esc(st.symbol)}" data-lu-name="${esc(st.name)}" title="点击查看 ${esc(st.name)} 分时/K线">
              <div class="lu-card-top">
                <strong>${esc(st.name)}</strong>
                <span class="muted mono">${esc(st.code)}</span>
              </div>
              <div class="lu-card-mid">
                <span class="lu-ind-tag">${esc(st.industry)}</span>
                <span class="mono muted">${esc(st.firstLimitTime.slice(0, 5))}封</span>
              </div>
              <div class="lu-card-bot mono">
                <span>封单 ${st.sealFundYi.toFixed(2)}亿</span>
                <span>${st.openCount > 0 ? `${st.openCount}炸` : '一字/零炸'}</span>
              </div>
            </button>
          `).join('');

          return `
            <div class="limitup-tier-row">
              <div class="limitup-tier-label ${isHigh ? 'high' : ''}">
                <span class="tier-name">${esc(tier.label)}</span>
                <span class="tier-count mono">${tier.count}只</span>
              </div>
              <div class="limitup-tier-stocks">${cards}</div>
            </div>
          `;
        }).join('');
      }
    }

    if (els.zbList) {
      const zbs = data.zbStocks || [];
      els.zbList.innerHTML = zbs.length
        ? zbs.map(st => {
            const cls = st.changePct >= 0 ? 'up-text' : 'down-text';
            const sign = st.changePct >= 0 ? '+' : '';
            return `
              <button type="button" class="zb-chip" data-lu-sym="${esc(st.symbol)}" data-lu-name="${esc(st.name)}">
                <span>${esc(st.name)}</span>
                <span class="mono ${cls}">${sign}${st.changePct.toFixed(2)}%</span>
                <span class="muted">${esc(st.industry)}</span>
              </button>
            `;
          }).join('')
        : '<span class="muted" style="font-size:12px;">当前无炸板标的</span>';
    }
  }

  async function loadLimitUp() {
    if (els.btnRefresh) els.btnRefresh.disabled = true;
    try {
      const res = await fetch(`/api/market/limit-up?_t=${Date.now()}`, { cache: 'no-store' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      renderData(data);
      window.__updateFeedHealth?.('limitup', {
        label: '连板梯队/涨停池',
        source: data.source || 'eastmoney',
        level: 'ok',
        detail: `${data.summary?.ztCount ?? 0}涨停`
      });
    } catch (err) {
      window.__updateFeedHealth?.('limitup', { label: '连板梯队/涨停池', source: 'error', level: 'error', detail: err.message });
      showToast('加载连板梯队失败', err.message, true);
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
