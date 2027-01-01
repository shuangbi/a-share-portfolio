/**
 * Portfolio Risk Analysis UI module (mounted inside the Holdings tab).
 * Fetches read-only GET /api/portfolio/risk and renders:
 * 1. Concentration: Top1 / Top3 / Top5 weights + HHI (market-value weighted, cost fallback labeled)
 * 2. Sector Exposure: Shenwan L1 aggregation (unmapped labeled "未分类")
 * 3. Max Drawdown: Historical digest NAV series (explicit no_data when insufficient)
 */

const BAR_COLORS = ['#3b82f6', '#ef4444', '#f59e0b', '#10b981', '#8b5cf6', '#ec4899', '#06b6d4', '#64748b'];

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

function fmtNum(val, digits = 2, fallback = '—') {
  return isFiniteNum(val) ? Number(val).toFixed(digits) : fallback;
}

function fmtPct(val, showSign = false, fallback = '—') {
  if (!isFiniteNum(val)) return fallback;
  const n = Number(val);
  const sign = showSign && n > 0 ? '+' : '';
  return `${sign}${n.toFixed(2)}%`;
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

function hhiBadgeClass(level) {
  if (level === 'low') return 'badge-live';
  if (level === 'moderate') return 'badge-info';
  if (level === 'high') return 'badge-sim';
  if (level === 'very_high') return 'badge-up';
  return 'badge-neutral';
}

function buildNavSparklineSvg(series) {
  if (!Array.isArray(series) || series.length < 2) return '';
  const values = series.map(p => Number(p?.totalAssets)).filter(Number.isFinite);
  if (values.length < 2) return '';
  const w = 320;
  const h = 48;
  const padX = 4;
  const padY = 6;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const pts = series.map((p, i) => {
    const x = padX + (i / (series.length - 1)) * (w - padX * 2);
    const y = h - padY - ((Number(p.totalAssets) - min) / span) * (h - padY * 2);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
  const isUp = values[values.length - 1] >= values[0];
  const color = isUp ? 'var(--up, #ef4444)' : 'var(--down, #10b981)';
  return `
    <svg class="risk-nav-spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-label="净值走势简图">
      <polyline fill="none" stroke="${color}" stroke-width="1.8" stroke-linejoin="round" points="${pts}" />
    </svg>
  `;
}

export function initPortfolioRisk({ showToast, openKlineModal, getShowMarketValue } = {}) {
  const panelEl = document.getElementById('portfolio-risk-panel');
  const bodyEl = document.getElementById('portfolio-risk-body');
  const badgesEl = document.getElementById('risk-status-badges');
  const updatedEl = document.getElementById('risk-updated-meta');
  const refreshBtn = document.getElementById('btn-refresh-risk');

  if (!panelEl || !bodyEl) {
    return { refresh() {}, syncVisibility() {} };
  }

  let fetchSeq = 0;
  let inFlight = false;
  let lastFetchAt = 0;
  let lastSig = '';
  let lastOkStr = '';
  let lastData = null;

  const AUTO_REFRESH_MS = 15000;

  function showMv() {
    return typeof getShowMarketValue === 'function' ? Boolean(getShowMarketValue()) : true;
  }

  function buildBadgesHtml(data) {
    const badges = [];
    const conc = data?.concentration || {};
    const sec = data?.sectorExposure || {};
    const mdd = data?.maxDrawdown || {};

    if (conc.status === 'no_data') {
      badges.push('<span class="badge badge-neutral">集中度 no_data</span>');
    } else if (conc.levelLabel) {
      badges.push(`<span class="badge ${hhiBadgeClass(conc.level)}">HHI ${fmtNum(conc.hhi, 0)} · ${esc(conc.levelLabel)}</span>`);
    }

    if (Number(data?.costFallbackCount) > 0) {
      const names = Array.isArray(data.costFallbackNames) ? data.costFallbackNames.join('、') : '';
      badges.push(`<span class="badge badge-sim" title="以下持仓无有效实时行情，已按成本价回退估算：${esc(names)}">含 ${esc(data.costFallbackCount)} 只按成本</span>`);
    }

    if (Number(data?.unvaluedCount) > 0) {
      const names = Array.isArray(data.unvaluedNames) ? data.unvaluedNames.join('、') : '';
      badges.push(`<span class="badge badge-neutral" title="以下持仓无行情且无有效成本，已排除权重计算：${esc(names)}">${esc(data.unvaluedCount)} 只无价排除</span>`);
    }

    if (Number(sec.unmappedCount) > 0) {
      const names = Array.isArray(sec.unmappedNames) ? sec.unmappedNames.join('、') : '';
      badges.push(`<span class="badge badge-sim" title="以下持仓未命中申万行业映射，已归入未分类：${esc(names)}">未分类 ${esc(sec.unmappedCount)} 只</span>`);
    }

    if (mdd.status === 'no_data') {
      badges.push('<span class="badge badge-neutral">回撤 no_data</span>');
    }

    return badges.join('');
  }

  function renderConcentrationSection(data) {
    const conc = data?.concentration || {};
    const mvVisible = showMv();

    if (conc.status === 'no_data' || !Array.isArray(conc.items) || conc.items.length === 0) {
      return `
        <div class="digest-section risk-block">
          <div class="risk-block-head">
            <h4>集中度（市值权重）</h4>
            <span class="badge badge-neutral">no_data</span>
          </div>
          <div class="muted" style="font-size:12px;">暂无有效持仓市值可用于计算集中度与 HHI</div>
        </div>
      `;
    }

    const top1Item = conc.items[0];
    const top1Sub = top1Item
      ? `${esc(top1Item.name || top1Item.symbol)}${top1Item.isCostFallback ? '（按成本）' : ''}`
      : '—';
    const top3Sub = conc.holdingCount < 3 ? `当前共 ${esc(conc.holdingCount)} 只持仓` : '前 3 大持仓合计';
    const top5Sub = conc.holdingCount < 5 ? `当前共 ${esc(conc.holdingCount)} 只持仓` : '前 5 大持仓合计';
    const effText = isFiniteNum(conc.effectiveN) ? `等效 ${fmtNum(conc.effectiveN, 2)} 只` : '—';

    const topChips = conc.items.slice(0, 5).map(item => {
      const costTag = item.isCostFallback ? '<span class="risk-inline-tag">按成本</span>' : '';
      const valText = mvVisible ? ` · ${fmtMoney(item.value)}` : '';
      return `
        <span class="risk-chip stock-link" data-kline-symbol="${esc(item.symbol)}" data-kline-name="${esc(item.name || item.symbol)}" title="点击查看 ${esc(item.name || item.symbol)} 行情与K线">
          <span class="muted mono">#${esc(item.rank)}</span>
          <strong>${esc(item.name || item.symbol)}</strong>
          <span class="mono">${fmtPct(item.weightPct)}</span>
          ${costTag}
          <span class="muted mono">${esc(valText)}</span>
        </span>
      `;
    }).join('');

    return `
      <div class="digest-section risk-block">
        <div class="risk-block-head">
          <h4>集中度（市值权重）</h4>
          <span class="badge ${hhiBadgeClass(conc.level)}">${esc(conc.levelLabel || '—')}</span>
        </div>
        <div class="digest-mini-grid">
          <div class="ind-card">
            <div class="ind-label">Top 1 占比</div>
            <div class="ind-val mono">${fmtPct(conc.top1Pct)}</div>
            <div class="muted" style="font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="${top1Sub}">${top1Sub}</div>
          </div>
          <div class="ind-card">
            <div class="ind-label">Top 3 占比</div>
            <div class="ind-val mono">${fmtPct(conc.top3Pct)}</div>
            <div class="muted" style="font-size:11px;">${top3Sub}</div>
          </div>
          <div class="ind-card">
            <div class="ind-label">Top 5 占比</div>
            <div class="ind-val mono">${fmtPct(conc.top5Pct)}</div>
            <div class="muted" style="font-size:11px;">${top5Sub}</div>
          </div>
          <div class="ind-card" title="赫芬达尔-赫希曼指数：0-10000 区间，&lt;1500 分散，1500-2500 适中，2500-4000 较集中，≥4000 高度集中">
            <div class="ind-label">HHI 指数</div>
            <div class="ind-val mono">${fmtNum(conc.hhi, 2)}</div>
            <div class="muted mono" style="font-size:11px;">${esc(effText)}</div>
          </div>
        </div>
        <div class="risk-chips-row">${topChips}</div>
      </div>
    `;
  }

  function renderSectorSection(data) {
    const sec = data?.sectorExposure || {};
    const mvVisible = showMv();

    if (sec.status === 'no_data' || !Array.isArray(sec.items) || sec.items.length === 0) {
      return `
        <div class="digest-section risk-block">
          <div class="risk-block-head">
            <h4>行业暴露（申万一级映射）</h4>
            <span class="badge badge-neutral">no_data</span>
          </div>
          <div class="muted" style="font-size:12px;">暂无有效持仓可用于行业暴露聚合</div>
        </div>
      `;
    }

    const headBadge = sec.unmappedCount > 0
      ? `<span class="badge badge-sim">含未分类 ${fmtPct(sec.unmappedPct)}</span>`
      : `<span class="badge badge-live">已映射 ${esc(sec.mappedCount)} 只</span>`;

    const rowsHtml = sec.items.map((item, idx) => {
      const pct = isFiniteNum(item.weightPct) ? Math.max(0, Math.min(100, Number(item.weightPct))) : 0;
      const color = item.isUnclassified ? '#64748b' : BAR_COLORS[idx % (BAR_COLORS.length - 1)];
      const namesTitle = Array.isArray(item.names) ? item.names.join('、') : '';
      const unclassifiedTag = item.isUnclassified ? '<span class="risk-inline-tag warn">未分类</span>' : '';
      const fallbackTag = Number(item.costFallbackCount) > 0 ? `<span class="risk-inline-tag">含${esc(item.costFallbackCount)}按成本</span>` : '';
      const mvText = mvVisible ? ` · ${fmtMoney(item.value)}` : '';
      return `
        <div class="risk-bar-row" title="成分：${esc(namesTitle)}">
          <div class="risk-bar-meta">
            <span class="risk-bar-name">
              <span class="legend-dot" style="background:${color};flex-shrink:0;"></span>
              <span>${esc(item.name || '未分类')}</span>
              <span class="muted mono">(${esc(item.count ?? 0)}只)</span>
              ${unclassifiedTag}
              ${fallbackTag}
            </span>
            <span class="mono" style="white-space:nowrap;"><strong>${fmtPct(item.weightPct)}</strong><span class="muted">${esc(mvText)}</span></span>
          </div>
          <div class="risk-bar-track">
            <div class="risk-bar-fill" style="width:${pct.toFixed(2)}%;background:${color};"></div>
          </div>
        </div>
      `;
    }).join('');

    return `
      <div class="digest-section risk-block">
        <div class="risk-block-head">
          <h4>行业暴露（申万一级映射）</h4>
          ${headBadge}
        </div>
        <div class="risk-bars-list">${rowsHtml}</div>
      </div>
    `;
  }

  function renderDrawdownSection(data) {
    const mdd = data?.maxDrawdown || {};
    const mvVisible = showMv();

    if (mdd.status !== 'ok') {
      const pointInfo = `当前可用 ${esc(mdd.pointCount ?? 0)} / ${esc(mdd.minRequiredPoints ?? 2)} 个交易日`;
      return `
        <div class="digest-section risk-block risk-block-wide">
          <div class="risk-block-head">
            <h4>最大回撤（历史简报净值序列）</h4>
            <span class="badge badge-neutral">no_data</span>
          </div>
          <div class="risk-no-data-box">
            <strong>no_data</strong> · ${esc(mdd.reason || '历史净值序列不足，无法计算最大回撤')}
            <span class="muted mono">（${pointInfo}，未编造数值）</span>
          </div>
        </div>
      `;
    }

    const mddVal = isFiniteNum(mdd.maxDrawdownPct) ? Number(mdd.maxDrawdownPct) : null;
    const mddCls = mddVal !== null && mddVal < 0 ? 'down-text' : '';
    const curDdVal = isFiniteNum(mdd.currentDrawdownPct) ? Number(mdd.currentDrawdownPct) : null;
    const curDdCls = curDdVal !== null && curDdVal < 0 ? 'down-text' : '';
    const retVal = isFiniteNum(mdd.totalReturnPct) ? Number(mdd.totalReturnPct) : null;
    const retCls = retVal !== null ? (retVal > 0 ? 'up-text' : retVal < 0 ? 'down-text' : '') : '';

    const recoveryText = !mdd.hasDrawdown
      ? '无回撤'
      : (mdd.recovered ? `已修复 (${esc(mdd.recoveryDate || '—')})` : '未修复');
    const recoveryCls = (!mdd.hasDrawdown || mdd.recovered) ? 'up-text' : 'warn-text';

    const spanText = mdd.hasDrawdown && mdd.peakDate && mdd.troughDate
      ? `回撤区间：${esc(mdd.peakDate)}${mvVisible && isFiniteNum(mdd.peakValue) ? ` (${fmtMoney(mdd.peakValue)})` : ''} → ${esc(mdd.troughDate)}${mvVisible && isFiniteNum(mdd.troughValue) ? ` (${fmtMoney(mdd.troughValue)})` : ''}`
      : `样本区间：${esc(mdd.startDate || '—')} 至 ${esc(mdd.endDate || '—')} 期间净值未出现回撤`;

    const sparkSvg = mvVisible ? buildNavSparklineSvg(mdd.series) : '';

    return `
      <div class="digest-section risk-block risk-block-wide">
        <div class="risk-block-head">
          <h4>最大回撤（历史简报净值序列）</h4>
          <span class="muted mono" style="font-size:11px;">${esc(mdd.startDate || '—')} ~ ${esc(mdd.endDate || '—')} · ${esc(mdd.pointCount ?? 0)} 个样本点</span>
        </div>
        <div class="risk-drawdown-layout">
          <div class="digest-mini-grid" style="flex:1;">
            <div class="ind-card">
              <div class="ind-label">最大回撤</div>
              <div class="ind-val mono ${mddCls}">${fmtPct(mdd.maxDrawdownPct)}</div>
              <div class="muted mono" style="font-size:11px;">${mvVisible ? fmtMoney(mdd.maxDrawdownAmount, true) : '金额已隐藏'}</div>
            </div>
            <div class="ind-card">
              <div class="ind-label">当前回撤</div>
              <div class="ind-val mono ${curDdCls}">${fmtPct(mdd.currentDrawdownPct)}</div>
              <div class="muted mono" style="font-size:11px;">高点 ${esc(mdd.currentPeakDate || '—')}</div>
            </div>
            <div class="ind-card">
              <div class="ind-label">区间收益</div>
              <div class="ind-val mono ${retCls}">${fmtPct(mdd.totalReturnPct, true)}</div>
              <div class="muted mono" style="font-size:11px;">共 ${esc(mdd.pointCount ?? 0)} 日</div>
            </div>
            <div class="ind-card">
              <div class="ind-label">修复状态</div>
              <div class="ind-val ${recoveryCls}" style="font-size:13px;">${recoveryText}</div>
              <div class="muted" style="font-size:11px;">相对峰值回升</div>
            </div>
          </div>
          ${sparkSvg ? `<div class="risk-nav-spark-wrap">${sparkSvg}</div>` : ''}
        </div>
        <div class="muted" style="font-size:11px;margin-top:6px;">
          ${spanText}${mdd.note ? ` · ${esc(mdd.note)}` : ''}
        </div>
      </div>
    `;
  }

  function render(data) {
    if (badgesEl) badgesEl.innerHTML = buildBadgesHtml(data);

    const fallbackNote = Number(data?.costFallbackCount) > 0
      ? `<div class="muted" style="font-size:11px;margin-top:8px;">⚠ 以下持仓无有效实时行情，已按成本价回退估算并标注：${esc((data.costFallbackNames || data.costFallbackSymbols || []).join('、'))}</div>`
      : '';

    bodyEl.innerHTML = `
      <div class="risk-view-grid">
        ${renderConcentrationSection(data)}
        ${renderSectorSection(data)}
        ${renderDrawdownSection(data)}
      </div>
      ${fallbackNote}
    `;

    if (updatedEl) {
      const srcLabel = data?.valuationSource === 'live'
        ? '实时市值'
        : data?.valuationSource === 'cost_fallback'
          ? '按成本回退'
          : data?.valuationSource === 'partial_cost_fallback'
            ? '混合(含成本回退)'
            : data?.valuationSource === 'empty'
              ? '空仓'
              : 'no_data';
      updatedEl.textContent = `${srcLabel}${lastOkStr ? ` · ${lastOkStr}` : ''}`;
    }
  }

  async function refresh(force = false, portfolioSig = '') {
    const now = Date.now();
    const sigChanged = Boolean(portfolioSig) && portfolioSig !== lastSig;
    if (!force && !sigChanged) {
      if (inFlight || (now - lastFetchAt) < AUTO_REFRESH_MS) return;
    }

    const seq = ++fetchSeq;
    inFlight = true;
    lastFetchAt = now;
    if (portfolioSig) lastSig = portfolioSig;
    if (refreshBtn) refreshBtn.disabled = true;

    try {
      const res = await fetch(`/api/portfolio/risk?_t=${Date.now()}`, { cache: 'no-store' });
      const data = await res.json().catch(() => null);
      if (seq !== fetchSeq) return;
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      if (!data || typeof data !== 'object') throw new Error('风险响应格式异常');

      lastData = data;
      lastOkStr = new Date().toLocaleTimeString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' });
      render(data);
    } catch (err) {
      if (seq !== fetchSeq) return;
      const msg = err?.message || '请求失败';
      const lastOkNote = lastOkStr ? `（上次成功 ${lastOkStr}）` : '';
      if (updatedEl) updatedEl.textContent = `加载异常${lastOkStr ? ` · ${lastOkStr}` : ''}`;
      if (!lastData) {
        if (badgesEl) badgesEl.innerHTML = '<span class="badge badge-neutral">no_data</span>';
        bodyEl.innerHTML = `<div class="muted" style="font-size:12px;padding:6px 0;">组合风险分析加载失败 (${esc(msg)}${esc(lastOkNote)})</div>`;
      }
      if (force) showToast?.('风险分析刷新失败', `${msg}${lastOkNote}`, true);
    } finally {
      if (seq === fetchSeq) {
        inFlight = false;
        if (refreshBtn) refreshBtn.disabled = false;
      }
    }
  }

  function syncVisibility() {
    if (lastData) render(lastData);
  }

  refreshBtn?.addEventListener('click', () => refresh(true, lastSig));

  bodyEl.addEventListener('click', e => {
    const stockEl = e.target.closest('[data-kline-symbol]');
    if (stockEl && typeof openKlineModal === 'function') {
      e.stopPropagation();
      openKlineModal(stockEl.dataset.klineSymbol, stockEl.dataset.klineName || '');
    }
  });

  refresh(true);

  return { refresh, syncVisibility };
}
