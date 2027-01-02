/**
 * Custom Stock Screener & Daily Market Digest UI module.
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

function fmtPct(v) {
  if (!isFiniteNum(v)) return '—';
  const n = Number(v);
  return `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`;
}

function pctClass(v) {
  if (!isFiniteNum(v)) return 'flat-text';
  const n = Number(v);
  if (n > 0) return 'up-text';
  if (n < 0) return 'down-text';
  return 'flat-text';
}

function fmtMoney(v) {
  if (!isFiniteNum(v)) return '—';
  const n = Number(v);
  return `¥${n.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function signalBadgeClass(level) {
  if (level === 'strong_buy') return 'badge-up';
  if (level === 'buy') return 'badge-info';
  if (level === 'sell') return 'badge-warn';
  if (level === 'strong_sell') return 'badge-down';
  return 'badge-neutral';
}

function buildCriteriaTags(scr) {
  const c = scr.criteria || {};
  const tags = [];
  const uniMap = {
    all_catalog: '核心股池+自选',
    market_top: '全市场前80活跃股',
    watchlist_holdings: '仅自选与持仓'
  };
  tags.push({ text: uniMap[scr.universe] || scr.universe || '—', accent: true });
  tags.push({ text: scr.period === '101' ? '日线' : scr.period === '120' ? '2小时' : `${scr.period || '—'}分`, accent: false });
  if (c.boards?.length) tags.push({ text: c.boards.join('/'), accent: false });
  if (c.minPrice != null || c.maxPrice != null) {
    tags.push({ text: `价 ${c.minPrice ?? '0'}~${c.maxPrice ?? '∞'}`, accent: false });
  }
  if (c.minChangePct != null || c.maxChangePct != null) {
    tags.push({ text: `涨幅 ${c.minChangePct ?? '-∞'}%~${c.maxChangePct ?? '+∞'}%`, accent: false });
  }
  if (c.minAmountYi != null) tags.push({ text: `成交≥${c.minAmountYi}亿`, accent: false });
  if (c.minVolumeRatio != null) tags.push({ text: `量比≥${c.minVolumeRatio}`, accent: false });
  if (c.minRsi6 != null || c.maxRsi6 != null) {
    tags.push({ text: `RSI6 ${c.minRsi6 ?? 0}~${c.maxRsi6 ?? 100}`, accent: false });
  }
  if (c.maTrend && c.maTrend !== 'any') {
    const map = { bullish: '均线多头', above_ma20: '站上MA20', macd_bull: 'MACD多头' };
    tags.push({ text: map[c.maTrend] || c.maTrend, accent: true });
  }
  const patternLabels = {
    three_red_soldiers: '三红兵形态',
    bullish_engulfing: '阳包阴形态',
    minervini_sepa: 'Minervini趋势模板',
    bollinger_squeeze: '布林收口VCP突破',
    darvas_breakout: '箱体放量突破',
    wyckoff_lps: '威科夫弹簧/回踩',
    macd_zero_cross: 'MACD零轴金叉'
  };
  if (c.pattern && patternLabels[c.pattern]) {
    tags.push({ text: patternLabels[c.pattern], accent: true });
  }
  if (c.limitUpLookbackDays != null && c.limitUpLookbackDays > 0) {
    tags.push({ text: `近${c.limitUpLookbackDays}日有涨停`, accent: true });
  }
  if (c.maxPricePosPct != null && c.maxPricePosPct > 0) {
    tags.push({ text: `60日位置≤${c.maxPricePosPct}%`, accent: true });
  }
  if (c.minScore != null) tags.push({ text: `评分≥${c.minScore}`, accent: false });
  return tags;
}

export function initScreenerAndDigest({ showToast, addToWatchlist, openKlineModal, getShowMarketValue, onShowMarketValueChange, onResonanceChange }) {
  let screeners = [];
  let reports = [];
  let currentReport = null;
  let lastScreenersOkStr = '';
  let lastReportsOkStr = '';

  function buildResonanceMap(screenerResults) {
    const map = new Map();
    for (const sr of (screenerResults || [])) {
      const label = sr.screenerName || sr.name || '策略';
      for (const r of (sr.results || [])) {
        if (!r.symbol) continue;
        if (!map.has(r.symbol)) {
          map.set(r.symbol, {
            symbol: r.symbol,
            code: r.code,
            name: r.name,
            price: r.price,
            changePct: r.changePct,
            period: sr.period || '101',
            screeners: []
          });
        }
        const entry = map.get(r.symbol);
        if (!entry.screeners.includes(label)) {
          entry.screeners.push(label);
        }
      }
    }
    return map;
  }

  const els = {
    countScreeners: document.getElementById('count-screeners'),
    countReports: document.getElementById('count-reports'),
    screenerCards: document.getElementById('screener-cards-list'),
    resultsPanel: document.getElementById('screener-results-panel'),
    resultsTitle: document.getElementById('screener-results-title'),
    resultsMeta: document.getElementById('screener-results-meta'),
    funnelBar: document.getElementById('screener-funnel-bar'),
    sectorCrowding: document.getElementById('screener-sector-crowding'),
    mtfMatrix: document.getElementById('screener-mtf-matrix'),
    resultsTbody: document.getElementById('screener-results-tbody'),
    signalEventsMeta: document.getElementById('signal-events-meta'),
    signalEventsError: document.getElementById('signal-events-error'),
    signalEventsList: document.getElementById('signal-events-list'),
    btnSignalEventsResonance: document.getElementById('btn-signal-events-resonance'),
    btnRefreshSignalEvents: document.getElementById('btn-refresh-signal-events'),
    btnCalcFactorAttr: document.getElementById('btn-calc-factor-attribution'),
    factorAttrPanel: document.getElementById('factor-attribution-panel'),
    factorAttrStatusBadge: document.getElementById('factor-attribution-status-badge'),
    factorAttrMeta: document.getElementById('factor-attribution-meta'),
    factorAttrError: document.getElementById('factor-attribution-error'),
    factorAttrBody: document.getElementById('factor-attribution-body'),
    paginationBar: document.getElementById('screener-pagination'),
    pageInfo: document.getElementById('screener-page-info'),
    pageSize: document.getElementById('screener-page-size'),
    pageButtons: document.getElementById('screener-page-buttons'),
    btnNewScreener: document.getElementById('btn-new-screener'),
    btnRunAll: document.getElementById('btn-run-all-screeners'),
    backtestPanel: document.getElementById('screener-backtest-panel'),
    backtestTitle: document.getElementById('backtest-title'),
    backtestMeta: document.getElementById('backtest-meta'),
    backtestDisclosure: document.getElementById('backtest-disclosure'),
    backtestCards: document.getElementById('backtest-horizon-cards'),
    backtestTbody: document.getElementById('backtest-trades-tbody'),
    btnCloseBacktest: document.getElementById('btn-close-backtest'),
    modal: document.getElementById('screener-modal'),
    modalTitle: document.getElementById('screener-modal-title'),
    form: document.getElementById('screener-form'),

    // Digest
    autoEnabled: document.getElementById('digest-auto-enabled'),
    scheduleTime: document.getElementById('digest-schedule-time'),
    weekdaysOnly: document.getElementById('digest-weekdays-only'),
    showMarketValue: document.getElementById('digest-show-market-value'),
    webhookUrl: document.getElementById('digest-webhook-url'),
    webhookType: document.getElementById('digest-webhook-type'),
    btnSaveConfig: document.getElementById('btn-save-digest-config'),
    btnRunDigestNow: document.getElementById('btn-run-digest-now'),
    historySelect: document.getElementById('digest-history-select'),
    viewerTitle: document.getElementById('digest-viewer-title'),
    viewer: document.getElementById('digest-report-viewer'),
    btnCopyMd: document.getElementById('btn-copy-digest-md'),
    btnDownloadMd: document.getElementById('btn-download-digest-md')
  };

  async function api(url, opts = {}) {
    const res = await fetch(url, {
      headers: { 'Content-Type': 'application/json' },
      ...opts
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
    if (!data || typeof data !== 'object') throw new Error('响应格式异常');
    return data;
  }

  function renderScreeners() {
    els.countScreeners.textContent = String(screeners.length);
    if (screeners.length === 0) {
      els.screenerCards.innerHTML = '<div class="empty-state">暂无自定义选股器，点击右上角「+ 新建选股器」创建</div>';
      return;
    }

    els.screenerCards.innerHTML = screeners.map(scr => {
      const tags = buildCriteriaTags(scr)
        .map(t => `<span class="scr-tag ${t.accent ? 'accent' : ''}">${esc(t.text)}</span>`)
        .join('');
      const bs = scr.backtestStats;
      const winRateOk = isFiniteNum(bs?.winRate);
      const expOk = isFiniteNum(bs?.expectancy);
      const btHtml = bs ? `
        <div class="backtest-stat-strip mono">
          📊 ${esc(bs.label || 'T+5')} 胜率 <strong class="${winRateOk && Number(bs.winRate) >= 50 ? 'up-text' : ''}">${winRateOk ? `${bs.winRate}%` : '—'}</strong>
          · 盈亏比 <strong>${bs.rewardRiskRatio ?? '—'}</strong>
          · 期望 <strong class="${pctClass(bs.expectancy)}">${expOk ? `${Number(bs.expectancy) >= 0 ? '+' : ''}${bs.expectancy}%` : '—'}</strong>
          <span class="muted">(${bs.totalSignals ?? '—'}次)</span>
        </div>
      ` : '';
      return `
        <div class="screener-card ${scr.enabled ? '' : 'disabled'}" data-id="${esc(scr.id)}">
          <div class="screener-card-head">
            <div>
              <div class="screener-name">${esc(scr.name)}</div>
              ${scr.description ? `<div class="screener-desc">${esc(scr.description)}</div>` : ''}
            </div>
            <span class="badge ${scr.includeInDigest ? 'badge-info' : 'badge-neutral'}">
              ${scr.includeInDigest ? '纳入简报' : '仅手动'}
            </span>
          </div>
          <div class="screener-tags">${tags}</div>
          ${btHtml}
          <div class="screener-card-foot">
            <label class="checkbox-row" style="font-size:12px;">
              <input type="checkbox" class="scr-toggle-enabled" data-id="${esc(scr.id)}" ${scr.enabled ? 'checked' : ''} />
              <span>启用</span>
            </label>
            <div class="btn-row">
              <button class="btn btn-primary btn-xs scr-run-btn" data-id="${esc(scr.id)}">▶ 选股</button>
              <button class="btn btn-ghost btn-xs scr-backtest-btn" data-id="${esc(scr.id)}">📊 回测</button>
              <button class="btn btn-ghost btn-xs scr-edit-btn" data-id="${esc(scr.id)}">编辑</button>
              <button class="btn btn-danger-ghost btn-xs scr-del-btn" data-id="${esc(scr.id)}">删除</button>
            </div>
          </div>
        </div>
      `;
    }).join('');
  }

  let resultRows = [];
  let resultPeriod = '101';
  let resultPage = 1;
  let resultPageSize = 10;
  let currentFunnel = null;
  let selectedSectorFilter = null;
  let expandedFactorKeys = new Set();

  function buildSectorCrowdingClient(rows) {
    const groups = new Map();
    for (const r of (Array.isArray(rows) ? rows : [])) {
      if (!r) continue;
      const sectorName = r.sectorName || '未分类';
      if (!groups.has(sectorName)) {
        groups.set(sectorName, {
          sectorName,
          parentGroup: r.sectorGroup || null,
          stockCount: 0,
          resonanceCount: 0,
          scores: [],
          pcts: []
        });
      }
      const g = groups.get(sectorName);
      g.stockCount += 1;
      const hitCount = Number.isFinite(Number(r.hitCount))
        ? Number(r.hitCount)
        : (Array.isArray(r.matchedScreeners) && r.matchedScreeners.length > 0 ? r.matchedScreeners.length : 1);
      if (hitCount >= 2) g.resonanceCount += 1;
      if (isFiniteNum(r.score)) g.scores.push(Number(r.score));
      if (isFiniteNum(r.changePct)) g.pcts.push(Number(r.changePct));
    }
    const sectors = [...groups.values()].map(g => ({
      sectorName: g.sectorName,
      parentGroup: g.parentGroup,
      stockCount: g.stockCount,
      resonanceCount: g.resonanceCount,
      avgScore: g.scores.length ? Number((g.scores.reduce((a, b) => a + b, 0) / g.scores.length).toFixed(1)) : null,
      avgChangePct: g.pcts.length ? Number((g.pcts.reduce((a, b) => a + b, 0) / g.pcts.length).toFixed(2)) : null
    }));
    sectors.sort((a, b) => {
      const aUn = a.sectorName === '未分类' ? 1 : 0;
      const bUn = b.sectorName === '未分类' ? 1 : 0;
      if (aUn !== bUn) return aUn - bUn;
      return (b.resonanceCount - a.resonanceCount)
        || (b.stockCount - a.stockCount)
        || ((b.avgScore ?? -Infinity) - (a.avgScore ?? -Infinity))
        || ((b.avgChangePct ?? -Infinity) - (a.avgChangePct ?? -Infinity));
    });
    return sectors;
  }

  function renderSectorCrowding(rows) {
    if (!els.sectorCrowding) return;
    const list = Array.isArray(rows) ? rows : [];
    if (list.length === 0) {
      els.sectorCrowding.classList.add('hidden');
      els.sectorCrowding.innerHTML = '';
      return;
    }
    const sectors = buildSectorCrowdingClient(list);
    const classified = sectors.filter(s => s.sectorName !== '未分类');
    if (classified.length === 0) {
      els.sectorCrowding.classList.add('hidden');
      els.sectorCrowding.innerHTML = '';
      return;
    }
    const topLeader = classified[0];
    const shown = sectors.slice(0, 12);
    const pillsHtml = shown.map(s => {
      const isActive = selectedSectorFilter === s.sectorName;
      const resTag = s.resonanceCount > 0 ? ` <span class="sector-res-mini">🔥${s.resonanceCount}</span>` : '';
      const scoreTag = s.avgScore !== null ? ` · 均分${s.avgScore >= 0 ? '+' : ''}${s.avgScore}` : '';
      const pctTag = s.avgChangePct !== null ? ` · <span class="${pctClass(s.avgChangePct)}">${fmtPct(s.avgChangePct)}</span>` : '';
      return `<button type="button" class="sector-crowding-pill ${isActive ? 'active' : ''}" data-sector="${esc(s.sectorName)}" title="${esc(s.parentGroup ? `${s.parentGroup} · ` : '')}${esc(s.sectorName)}：点击筛选该行业">${esc(s.sectorName)} <strong>${s.stockCount}</strong>${resTag}${scoreTag}${pctTag}</button>`;
    }).join('');
    const resetPill = `<button type="button" class="sector-crowding-pill ${!selectedSectorFilter ? 'active' : ''}" data-sector="">全部 (${list.length})</button>`;
    els.sectorCrowding.innerHTML = `
      <div class="sector-crowding-head">
        <span>🧭 申万行业主线聚合 <span class="muted">(${classified.length} 个行业 · 主线领先：${esc(topLeader.sectorName)} ${topLeader.stockCount}只${topLeader.resonanceCount > 0 ? ` / ${topLeader.resonanceCount}共振` : ''})</span></span>
        ${selectedSectorFilter ? `<span class="muted" style="font-size:11px;">已筛选：${esc(selectedSectorFilter)}</span>` : '<span class="muted" style="font-size:11px;">点击行业标签可筛选下表</span>'}
      </div>
      <div class="sector-crowding-pills">${resetPill}${pillsHtml}</div>
    `;
    els.sectorCrowding.classList.remove('hidden');
  }
  let signalEventsResonanceOnly = false;
  let signalEventsReqSeq = 0;
  let factorAttrLoading = false;
  let mtfTopRows = [];
  let mtfExpandedSymbol = null;
  const mtfCache = new Map();
  let mtfLoadingSymbol = null;
  let mtfReqSeq = 0;
  let mtfLastError = null;

  function getMtfHitCount(r) {
    if (!r) return 0;
    if (isFiniteNum(r.hitCount)) return Number(r.hitCount);
    if (Array.isArray(r.matchedScreeners) && r.matchedScreeners.length > 0) return r.matchedScreeners.length;
    return 1;
  }

  function pickResonanceTop10(rows) {
    const dedup = new Map();
    for (const r of (Array.isArray(rows) ? rows : [])) {
      if (!r || !r.symbol) continue;
      const hitCount = getMtfHitCount(r);
      if (hitCount < 2) continue;
      const scoreNum = isFiniteNum(r.score) ? Number(r.score) : -Infinity;
      const prev = dedup.get(r.symbol);
      if (!prev || hitCount > prev.hitCount || (hitCount === prev.hitCount && scoreNum > prev.scoreNum)) {
        dedup.set(r.symbol, {
          symbol: r.symbol,
          code: r.code || String(r.symbol).slice(2),
          name: r.name || r.symbol,
          hitCount,
          score: isFiniteNum(r.score) ? Number(r.score) : null,
          scoreNum
        });
      }
    }
    return [...dedup.values()]
      .sort((a, b) => (b.hitCount - a.hitCount) || (b.scoreNum - a.scoreNum))
      .slice(0, 10);
  }

  function formatMtfSource(source) {
    if (source === 'local_cache') return '本地缓存';
    if (source === 'eastmoney') return '东财';
    if (source === 'tencent') return '腾讯';
    if (source === 'sina') return '新浪';
    if (source === 'sim') return '模拟源(已屏蔽)';
    if (!source || source === 'no_data') return '无数据';
    return String(source);
  }

  function renderMtfDetailHtml() {
    if (!mtfExpandedSymbol) return '';
    const item = mtfTopRows.find(x => x.symbol === mtfExpandedSymbol);
    const titleLabel = item ? `${item.name} (${item.code})` : mtfExpandedSymbol;

    if (mtfLoadingSymbol === mtfExpandedSymbol) {
      return `<div class="mtf-detail"><div class="mtf-status-msg muted">⏳ 正在按需加载 ${esc(titleLabel)} 四周期状态（15分/60分/日线，周线本地聚合）...</div></div>`;
    }
    if (mtfLastError && mtfLastError.symbol === mtfExpandedSymbol) {
      return `<div class="mtf-detail"><div class="mtf-status-msg mtf-error">加载失败（${esc(titleLabel)}）：${esc(mtfLastError.message)}</div></div>`;
    }
    const data = mtfCache.get(mtfExpandedSymbol);
    if (!data) return '';

    const summaryText = data.summary?.summaryText || '暂无四周期汇总';
    const cacheBadge = data.cached ? '<span class="badge badge-neutral">服务端缓存</span>' : '';
    const overallNoData = data.status === 'no_data';
    const rows = Array.isArray(data.rows) ? data.rows : [];
    const rowsHtml = rows.map(row => {
      const srcLabel = formatMtfSource(row.source);
      const srcClass = row.source === 'local_cache' ? 'mtf-source-cache' : (row.source === 'sim' || row.source === 'no_data' ? 'mtf-source-missing' : 'muted');
      if (row.status !== 'ok') {
        const reasonText = row.reason || '数据缺失（数据源不可用）';
        return `
          <tr class="mtf-row-nodata">
            <td class="mtf-tf-cell">${esc(row.label || row.key || '—')}</td>
            <td colspan="4" class="mtf-nodata-reason"><span class="badge badge-neutral">no_data</span> ${esc(reasonText)}</td>
            <td class="mono ${srcClass}">${esc(srcLabel)}</td>
          </tr>
        `;
      }
      const trendCls = row.trend === 'up' ? 'is-up' : (row.trend === 'down' ? 'is-down' : 'is-flat');
      const rsiText = isFiniteNum(row.rsi6) ? Number(row.rsi6).toFixed(1) : '—';
      const macdNum = isFiniteNum(row.macdHist) ? Number(row.macdHist) : null;
      const macdCls = row.macdHistDir === 'positive' ? 'up-text' : (row.macdHistDir === 'negative' ? 'down-text' : 'flat-text');
      const macdText = macdNum !== null ? `${macdNum > 0 ? '+' : ''}${macdNum.toFixed(4)}` : '—';
      const tdText = row.tdLabel || '—';
      const tdCls = row.tdUp > 0 ? 'up-text' : (row.tdDown > 0 ? 'down-text' : 'flat-text');
      return `
        <tr>
          <td class="mtf-tf-cell">${esc(row.label || row.key || '—')}</td>
          <td><span class="mtf-trend-pill ${trendCls}">${esc(row.trendLabel || '—')}</span></td>
          <td class="num mono">${esc(rsiText)}</td>
          <td class="num mono ${macdCls}">${esc(macdText)}</td>
          <td class="num mono ${tdCls}">${esc(tdText)}</td>
          <td class="mono ${srcClass}">${esc(srcLabel)}</td>
        </tr>
      `;
    }).join('');

    const disclaimer = data.disclaimer || '多周期状态为描述性统计（趋势方向 / RSI6 / MACD 柱 / TD9 计数），非预测或投资推荐，不改变选股权重、评分与排序；周线由日线按 ISO 周（周一为起点）本地聚合；缺失或模拟周期明示 no_data，不以 0 冒充。';

    return `
      <div class="mtf-detail">
        <div class="mtf-detail-head">
          <div class="mtf-summary-line">
            <strong>${esc(titleLabel)}</strong>
            <span class="${overallNoData ? 'mtf-error' : ''}">${esc(summaryText)}</span>
            ${cacheBadge}
          </div>
          <button type="button" class="btn btn-ghost btn-xs mtf-collapse-btn">收起</button>
        </div>
        <div class="table-wrap">
          <table class="data-table mtf-table">
            <thead>
              <tr>
                <th>周期</th>
                <th>趋势方向</th>
                <th class="num">RSI6</th>
                <th class="num">MACD柱</th>
                <th class="num">TD9</th>
                <th>数据源</th>
              </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        </div>
        <div class="mtf-disclaimer">${esc(disclaimer)}</div>
      </div>
    `;
  }

  function renderMtfMatrix() {
    if (!els.mtfMatrix) return;
    els.mtfMatrix.classList.remove('hidden');

    if (mtfTopRows.length === 0) {
      els.mtfMatrix.innerHTML = `
        <div class="mtf-head">
          <span>📐 多周期共振矩阵 <span class="muted">（15分 / 60分 / 日 / 周 · 按需加载）</span></span>
        </div>
        <div class="mtf-empty muted">暂无多策略共振标的（运行「全部已启用选股器」且同股命中 ≥2 个策略后展示 Top10）</div>
      `;
      return;
    }

    const chipsHtml = mtfTopRows.map(item => {
      const isActive = mtfExpandedSymbol === item.symbol;
      const isLoading = mtfLoadingSymbol === item.symbol;
      const scoreText = item.score !== null ? ` · 分${formatSignedScore(item.score)}` : '';
      return `<button type="button" class="mtf-chip ${isActive ? 'active' : ''}" data-symbol="${esc(item.symbol)}" aria-expanded="${isActive ? 'true' : 'false'}" ${isLoading ? 'disabled' : ''}><span>${esc(item.name)}</span> <span class="mono muted">${esc(item.code)}</span> <span class="mtf-hit-tag mono">🔥${item.hitCount}${esc(scoreText)}</span></button>`;
    }).join('');

    els.mtfMatrix.innerHTML = `
      <div class="mtf-head">
        <span>📐 多周期共振矩阵 <span class="muted">（Top ${mtfTopRows.length} · 点击展开按需加载 15分/60分/日/周，渲染零请求）</span></span>
      </div>
      <div class="mtf-chips">${chipsHtml}</div>
      ${renderMtfDetailHtml()}
    `;
  }

  function updateMtfMatrixFromRows(rows) {
    mtfTopRows = pickResonanceTop10(rows);
    mtfExpandedSymbol = null;
    mtfLoadingSymbol = null;
    mtfLastError = null;
    mtfReqSeq += 1;
    renderMtfMatrix();
  }

  async function toggleMtfMatrixSymbol(symbol) {
    if (!symbol) return;
    if (mtfLoadingSymbol === symbol) return;
    if (mtfExpandedSymbol === symbol) {
      mtfExpandedSymbol = null;
      mtfLastError = null;
      renderMtfMatrix();
      return;
    }
    mtfExpandedSymbol = symbol;
    mtfLastError = null;
    if (mtfCache.has(symbol)) {
      mtfLoadingSymbol = null;
      renderMtfMatrix();
      return;
    }
    const seq = ++mtfReqSeq;
    mtfLoadingSymbol = symbol;
    renderMtfMatrix();
    try {
      const data = await api(`/api/stock/multi-timeframe?symbol=${encodeURIComponent(symbol)}`);
      if (seq !== mtfReqSeq) return;
      mtfCache.set(symbol, data);
      mtfLoadingSymbol = null;
      renderMtfMatrix();
    } catch (err) {
      if (seq !== mtfReqSeq) return;
      mtfLoadingSymbol = null;
      mtfLastError = { symbol, message: err?.message || '网络请求失败' };
      renderMtfMatrix();
    }
  }

  function formatSignedScore(v) {
    if (!isFiniteNum(v)) return '—';
    const n = Number(v);
    return `${n >= 0 ? '+' : ''}${n}`;
  }

  function renderFunnelBar(funnel) {
    const el = els.funnelBar;
    if (!el) return;
    if (!funnel || typeof funnel !== 'object' || !isFiniteNum(funnel.scanned)) {
      el.classList.add('hidden');
      el.innerHTML = '';
      return;
    }

    const scanned = Number(funnel.scanned) || 0;
    const quotePassed = isFiniteNum(funnel.quotePassed) ? Number(funnel.quotePassed) : null;
    const analyzed = isFiniteNum(funnel.analyzed) ? Number(funnel.analyzed) : null;
    const analyzeCap = isFiniteNum(funnel.analyzeCap) ? Number(funnel.analyzeCap) : 80;
    const truncated = Math.max(0, Number(funnel.truncated) || 0);
    const matched = Number(funnel.matched) || 0;
    const excludedTotal = isFiniteNum(funnel.excludedTotal) ? Number(funnel.excludedTotal) : null;
    const missingQuotes = Math.max(0, Number(funnel.missingQuotes) || 0);
    const isAggregated = Boolean(funnel.aggregated);
    const conserved = excludedTotal !== null
      ? (excludedTotal + matched + truncated) === scanned
      : Boolean(funnel.conserved);

    const flowParts = [
      `<span class="funnel-step"><strong>扫描</strong> <span class="mono">${scanned}</span></span>`
    ];
    if (quotePassed !== null) {
      flowParts.push(`<span class="funnel-arrow">→</span><span class="funnel-step"><strong>候选(行情通过)</strong> <span class="mono">${quotePassed}</span></span>`);
    }
    if (truncated > 0) {
      flowParts.push(`<span class="funnel-arrow">→</span><span class="funnel-step is-truncated"><strong>截断</strong> <span class="mono">${truncated}</span></span>`);
    }
    if (analyzed !== null) {
      flowParts.push(`<span class="funnel-arrow">→</span><span class="funnel-step"><strong>分析</strong> <span class="mono">${analyzed}</span></span>`);
    }
    flowParts.push(`<span class="funnel-arrow">→</span><span class="funnel-step is-matched"><strong>命中</strong> <span class="mono">${matched}</span></span>`);

    const reasons = Array.isArray(funnel.exclusionReasons) ? funnel.exclusionReasons.filter(r => r && Number(r.count) > 0) : [];
    const reasonsHtml = reasons.length > 0
      ? `<div class="funnel-reasons-row">
          <span class="muted" style="font-size:11px;">剔除原因：</span>
          ${reasons.map(r => {
            const cls = r.category === 'dataUnavailable' ? 'is-nodata' : '';
            return `<span class="funnel-reason-chip ${cls}">${esc(r.label || r.key)} <span class="mono">${Number(r.count)}</span></span>`;
          }).join('')}
        </div>`
      : '';

    const truncHtml = truncated > 0
      ? `<div class="funnel-trunc-banner">⚠️ ${esc(funnel.truncatedReason || `受单次分析上限 ${analyzeCap} 只限制，已截断 ${truncated} 只未进入技术/日线分析`)}</div>`
      : '';

    const conserveHtml = excludedTotal !== null
      ? `<span class="funnel-conserve ${conserved ? 'ok' : 'warn'}" title="各阶段剔除 + 命中 + 截断 = 扫描总数">
          ${conserved ? '✓ 守恒' : '⚠ 不守恒'}：${excludedTotal} + ${matched} + ${truncated} = ${scanned}
        </span>`
      : '';

    const missingHtml = missingQuotes > 0
      ? `<span class="muted" style="font-size:11px;">行情缺失 ${missingQuotes} 只（未计入扫描数）</span>`
      : '';

    const scopeNote = isAggregated
      ? `<span class="muted" style="font-size:11px;">${esc(funnel.scopeNote || '多策略累计人次')}</span>`
      : '';

    el.innerHTML = `
      <div class="funnel-head-row">
        <div class="funnel-flow">${flowParts.join('')}</div>
        <div class="funnel-meta">${scopeNote}${missingHtml}${conserveHtml}</div>
      </div>
      ${truncHtml}
      ${reasonsHtml}
    `;
    el.classList.remove('hidden');
  }

  function aggregateFunnels(funnelList, strategyCount) {
    const valid = (Array.isArray(funnelList) ? funnelList : []).filter(f => f && typeof f === 'object' && isFiniteNum(f.scanned));
    if (valid.length === 0) return null;
    let scanned = 0;
    let missingQuotes = 0;
    let quotePassed = 0;
    let analyzed = 0;
    let truncated = 0;
    let matched = 0;
    let excludedTotal = 0;
    const reasonMap = new Map();
    for (const f of valid) {
      scanned += Number(f.scanned) || 0;
      missingQuotes += Number(f.missingQuotes) || 0;
      quotePassed += Number(f.quotePassed) || 0;
      analyzed += Number(f.analyzed) || 0;
      truncated += Number(f.truncated) || 0;
      matched += Number(f.matched) || 0;
      excludedTotal += Number(f.excludedTotal) || 0;
      for (const r of (Array.isArray(f.exclusionReasons) ? f.exclusionReasons : [])) {
        if (!r || !r.key || !(Number(r.count) > 0)) continue;
        const prev = reasonMap.get(r.key);
        if (prev) prev.count += Number(r.count);
        else reasonMap.set(r.key, { key: r.key, label: r.label || r.key, category: r.category || 'quote', count: Number(r.count) });
      }
    }
    const exclusionReasons = [...reasonMap.values()].sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
    return {
      aggregated: true,
      scopeNote: `${strategyCount} 个策略累计口径（命中数未去重）`,
      scanned,
      missingQuotes,
      quotePassed,
      analyzed,
      analyzeCap: 80,
      truncated,
      truncatedReason: truncated > 0 ? `合计有 ${truncated} 次候选因单策略 80 只分析上限被截断` : null,
      matched,
      excludedTotal,
      conserved: (excludedTotal + matched + truncated) === scanned,
      exclusionReasons
    };
  }

  function buildFactorBreakdownHtml(fb) {
    if (!fb || typeof fb !== 'object' || !Array.isArray(fb.groups)) return '';
    const groupsHtml = fb.groups.map(g => {
      const items = Array.isArray(g.items) ? g.items : [];
      const subtotal = Number(g.subtotal) || 0;
      const isZero = subtotal === 0 && items.length === 0;
      const itemsHtml = items.length > 0
        ? `<ul class="factor-item-list">${items.map(it => {
            const d = Number(it.delta) || 0;
            const cls = d > 0 ? 'up-text' : d < 0 ? 'down-text' : 'flat-text';
            return `<li><span>${esc(it.reason || '—')}</span><span class="mono ${cls}">${formatSignedScore(d)}</span></li>`;
          }).join('')}</ul>`
        : '<div class="muted" style="font-size:10.5px;">无触发项</div>';
      const subCls = subtotal > 0 ? 'up-text' : subtotal < 0 ? 'down-text' : 'flat-text';
      return `
        <div class="factor-group-card ${isZero ? 'is-empty' : ''}">
          <div class="factor-group-head">
            <span>${esc(g.label || g.key || '其他')}</span>
            <strong class="mono ${subCls}">${formatSignedScore(subtotal)}</strong>
          </div>
          ${itemsHtml}
        </div>
      `;
    }).join('');
    const totalScore = isFiniteNum(fb.totalScore) ? Number(fb.totalScore) : null;
    const sumCheck = isFiniteNum(fb.sumCheck) ? Number(fb.sumCheck) : null;
    const clampedNote = isFiniteNum(fb.clampedDelta) && Number(fb.clampedDelta) !== 0
      ? `（原始 ${formatSignedScore(fb.rawScore)}，截断调整 ${formatSignedScore(fb.clampedDelta)} 已归入「其他」）`
      : '';
    return `
      <div class="factor-breakdown-box">
        <div class="factor-breakdown-head">
          <span>因子分组小计汇总${totalScore !== null ? ` · 总分 <strong class="mono">${formatSignedScore(totalScore)}</strong>` : ''}${sumCheck !== null && totalScore !== null ? ` <span class="muted mono">(${sumCheck === totalScore ? '✓ 小计和=总分' : `小计和=${sumCheck}`})</span>` : ''}${esc(clampedNote)}</span>
          <span class="factor-disclaimer-tag">${esc(fb.disclaimer || '分组为解释用途，非新评分体系')}</span>
        </div>
        <div class="factor-groups-grid">${groupsHtml}</div>
      </div>
    `;
  }

  const ALPHA_NO_DATA_REASON_LABELS = {
    stock_change_missing: '个股涨幅缺失',
    sector_unmapped: '未映射申万行业',
    sector_source_mismatch: '行业源非申万腾讯（编码不可对齐）',
    sector_not_found: '行业不在热力图',
    sector_change_missing: '行业涨幅缺失'
  };

  function fmtSignedPp(v, digits = 2) {
    if (!isFiniteNum(v)) return null;
    const n = Number(v);
    const clean = n === 0 ? 0 : n;
    return `${clean >= 0 ? '+' : ''}${clean.toFixed(digits)}pp`;
  }

  function fmtSignedSlope(v, digits = 3) {
    if (!isFiniteNum(v)) return null;
    const n = Number(v);
    const clean = n === 0 ? 0 : n;
    return `${clean >= 0 ? '+' : ''}${clean.toFixed(digits)}/日`;
  }

  function alphaLabelClass(label) {
    if (label === '领涨') return 'is-lead';
    if (label === '抗跌') return 'is-resilient';
    if (label === '跟风（弱于行业）') return 'is-lag';
    return 'is-sync';
  }

  function buildAlphaBetaRsCellHtml(row) {
    const ab = row?.alphaBeta && typeof row.alphaBeta === 'object' ? row.alphaBeta : null;
    const rs = row?.rs && typeof row.rs === 'object' ? row.rs : null;
    const csi300 = rs?.benchmarks?.csi300 && typeof rs.benchmarks.csi300 === 'object' ? rs.benchmarks.csi300 : null;
    const csi1000 = rs?.benchmarks?.csi1000 && typeof rs.benchmarks.csi1000 === 'object' ? rs.benchmarks.csi1000 : null;

    let alphaLineHtml = '<div class="ab-line ab-missing">行业数据缺失</div>';
    let alphaTip = ab
      ? `行业Alpha缺失：${ALPHA_NO_DATA_REASON_LABELS[ab.reason] || ab.reason || '无数据'}`
      : '行业Alpha缺失（旧结果无字段）';

    if (ab && ab.status === 'ok' && isFiniteNum(ab.alphaPct)) {
      const alphaText = fmtSignedPp(ab.alphaPct, 2);
      const labelText = ab.label || '同步';
      const betaVal = isFiniteNum(ab.sectorChangePct) ? ab.sectorChangePct : ab.betaPct;
      alphaLineHtml = `<div class="ab-line"><span class="mono ${pctClass(ab.alphaPct)}">Alpha ${esc(alphaText)}</span> · <span class="ab-label ${alphaLabelClass(labelText)}">${esc(labelText)}</span></div>`;
      alphaTip = `行业涨幅(${ab.sectorName || ab.sectorCode || '申万'})：${fmtPct(betaVal)} | Alpha：${alphaText}（${labelText}） | 数据源：${ab.source || '—'}`;
    }

    let rsLineHtml = '<div class="ab-line ab-missing">RS数据缺失</div>';
    let csi300Tip = csi300
      ? `沪深300 RS缺失：${csi300.reason || '无数据'}`
      : (rs ? `沪深300 RS缺失：${rs.reason || '无数据'}` : '沪深300 RS缺失（旧结果无字段）');

    if (csi300 && csi300.status === 'ok' && isFiniteNum(csi300.rsSlopePctPerDay)) {
      const slopeText = fmtSignedSlope(csi300.rsSlopePctPerDay, 3);
      const rs10Text = fmtSignedPp(csi300.rs10Pct, 2) || '—';
      rsLineHtml = `<div class="ab-line muted">RS斜率 <span class="mono ${pctClass(csi300.rsSlopePctPerDay)}">${esc(slopeText)}</span>（沪深300）</div>`;
      csi300Tip = `沪深300：RS斜率 ${slopeText} | RS10 ${rs10Text}（${csi300.startDate || '—'}~${csi300.endDate || '—'}）`;
    }

    let csi1000Tip = csi1000
      ? `中证1000 RS缺失：${csi1000.reason || '无数据'}`
      : '中证1000 RS缺失（旧结果无字段）';
    if (csi1000 && csi1000.status === 'ok' && isFiniteNum(csi1000.rsSlopePctPerDay)) {
      const slope1000 = fmtSignedSlope(csi1000.rsSlopePctPerDay, 3);
      const rs10_1000 = fmtSignedPp(csi1000.rs10Pct, 2) || '—';
      csi1000Tip = `中证1000：RS斜率 ${slope1000} | RS10 ${rs10_1000}（${csi1000.startDate || '—'}~${csi1000.endDate || '—'}）`;
    }

    const fullTitle = [
      alphaTip,
      csi300Tip,
      csi1000Tip,
      '口径：仅描述当日及近10日相对位置，非预测或投资推荐'
    ].join('\n');

    return `<td class="alpha-beta-cell" title="${esc(fullTitle)}">${alphaLineHtml}${rsLineHtml}</td>`;
  }

  function renderScreenerResultsPage() {
    const filteredRows = selectedSectorFilter
      ? (resultRows || []).filter(r => (r.sectorName || '未分类') === selectedSectorFilter)
      : (resultRows || []);

    if (!filteredRows || filteredRows.length === 0) {
      els.resultsTbody.innerHTML = `<tr><td colspan="9" class="empty-state">${selectedSectorFilter ? `「${esc(selectedSectorFilter)}」行业下暂无命中股票` : '未筛选出符合条件的股票'}</td></tr>`;
      els.paginationBar?.classList.add('hidden');
      return;
    }

    const total = filteredRows.length;
    const totalPages = Math.max(1, Math.ceil(total / resultPageSize));
    if (resultPage > totalPages) resultPage = totalPages;
    if (resultPage < 1) resultPage = 1;

    const startIdx = (resultPage - 1) * resultPageSize;
    const pageRows = filteredRows.slice(startIdx, startIdx + resultPageSize);

    els.resultsTbody.innerHTML = pageRows.map(r => {
      const hitCount = r.hitCount || (r.matchedScreeners?.length ?? 1);
      const isResonance = hitCount >= 2;
      const rowCls = isResonance ? (hitCount >= 3 ? 'clickable-row resonance-row resonance-high' : 'clickable-row resonance-row') : 'clickable-row';
      const resBadge = isResonance
        ? `<span class="resonance-badge ${hitCount >= 3 ? 'high' : ''}" title="命中策略：${esc((r.matchedScreeners || []).join(' + '))}">🔥 ${hitCount}策略共振</span>`
        : '';
      const hasFb = Boolean(r.factorBreakdown && Array.isArray(r.factorBreakdown.groups) && r.factorBreakdown.groups.length > 0);
      const rowKey = `${r.symbol || ''}::${r.period || resultPeriod}`;
      const isExpanded = hasFb && expandedFactorKeys.has(rowKey);
      const factorBtn = hasFb
        ? `<button type="button" class="btn btn-ghost btn-xs factor-toggle-btn ${isExpanded ? 'active' : ''}" data-factor-key="${esc(rowKey)}" title="展开/收起因子分组小计">${isExpanded ? '收起因子 ▴' : '因子拆分 ▾'}</button>`
        : '';
      const mainRow = `
      <tr class="${rowCls}" data-symbol="${esc(r.symbol)}" data-name="${esc(r.name)}" data-period="${esc(r.period || resultPeriod)}" title="点击查看个股详情与K线">
        <td>
          <div class="stock-cell">
            <div class="stock-name-row">
              <span class="stock-name">${esc(r.name || '—')}</span>
              ${resBadge}
            </div>
            <span class="stock-code mono">${esc(r.code || '—')}</span>
          </div>
        </td>
        <td>
          <span class="badge badge-neutral">${esc(r.board || '—')}</span>
          ${r.sectorName ? `<span class="scr-tag accent" style="margin-left:4px;">${esc(r.sectorName)}</span>` : ''}
        </td>
        <td class="num mono ${pctClass(r.changePct)}">${isFiniteNum(r.price) ? `¥${fmtNum(r.price)}` : '—'}</td>
        <td class="num mono ${pctClass(r.changePct)}">${fmtPct(r.changePct)}</td>
        <td class="num mono">${fmtNum(r.amountYi)}</td>
        <td>
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <span class="badge ${signalBadgeClass(r.actionLevel)}" title="${esc((r.reasons || []).join('；'))}">
              ${esc(r.action || '—')} (${formatSignedScore(r.score)})
            </span>
            ${factorBtn}
          </div>
          ${r.reasons?.length ? `<div class="muted" style="font-size:11px;max-width:240px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="${esc(r.reasons.join('；'))}">${esc(r.reasons.slice(0, 2).join(' · '))}</div>` : ''}
        </td>
        <td class="num mono">${r.rsi6 ?? '—'} / ${r.volumeRatio ?? '—'}</td>
        ${buildAlphaBetaRsCellHtml(r)}
        <td class="actions-col">
          <div class="btn-row">
            <button class="btn btn-ghost btn-xs scr-add-watch" data-symbol="${esc(r.symbol)}" data-name="${esc(r.name)}">+自选</button>
            <button class="btn btn-ghost btn-xs scr-open-kline" data-symbol="${esc(r.symbol)}" data-name="${esc(r.name)}">K线</button>
          </div>
        </td>
      </tr>
    `;
      const detailRow = isExpanded
        ? `<tr class="factor-detail-row"><td colspan="9">${buildFactorBreakdownHtml(r.factorBreakdown)}</td></tr>`
        : '';
      return mainRow + detailRow;
    }).join('');

    if (els.paginationBar && els.pageInfo && els.pageButtons) {
      els.paginationBar.classList.remove('hidden');
      const endIdx = Math.min(startIdx + pageRows.length, total);
      els.pageInfo.textContent = `第 ${startIdx + 1}–${endIdx} 条 / 共 ${total} 条 (第 ${resultPage}/${totalPages} 页)`;

      const btns = [];
      btns.push(`<button type="button" class="chip-btn" data-page="${resultPage - 1}" ${resultPage <= 1 ? 'disabled' : ''}>上一页</button>`);
      const startP = Math.max(1, resultPage - 2);
      const endP = Math.min(totalPages, resultPage + 2);
      if (startP > 1) {
        btns.push(`<button type="button" class="chip-btn" data-page="1">1</button>`);
        if (startP > 2) btns.push(`<span class="muted">…</span>`);
      }
      for (let p = startP; p <= endP; p++) {
        btns.push(`<button type="button" class="chip-btn ${p === resultPage ? 'active' : ''}" data-page="${p}">${p}</button>`);
      }
      if (endP < totalPages) {
        if (endP < totalPages - 1) btns.push(`<span class="muted">…</span>`);
        btns.push(`<button type="button" class="chip-btn" data-page="${totalPages}">${totalPages}</button>`);
      }
      btns.push(`<button type="button" class="chip-btn" data-page="${resultPage + 1}" ${resultPage >= totalPages ? 'disabled' : ''}>下一页</button>`);
      els.pageButtons.innerHTML = btns.join('');
    }
  }

  function renderScreenerResults(title, metaText, rows, period = '101', funnel = null) {
    els.resultsPanel.classList.remove('hidden');
    els.resultsTitle.textContent = title;
    els.resultsMeta.textContent = metaText;
    currentFunnel = funnel || null;
    renderFunnelBar(currentFunnel);
    resultRows = Array.isArray(rows) ? rows : [];
    selectedSectorFilter = null;
    renderSectorCrowding(resultRows);
    updateMtfMatrixFromRows(resultRows);
    resultPeriod = period;
    resultPage = 1;
    expandedFactorKeys = new Set();
    renderScreenerResultsPage();
  }

  function showSignalEventsError(errObj) {
    if (!els.signalEventsError) return;
    if (!errObj) {
      els.signalEventsError.classList.add('hidden');
      els.signalEventsError.innerHTML = '';
      return;
    }
    const msg = errObj.message || String(errObj);
    const qNote = errObj.quarantinedPath ? `隔离路径：${errObj.quarantinedPath}` : '';
    const bNote = errObj.latestBackup ? `最近可用备份：${errObj.latestBackup}` : '';
    const meta = [qNote, bNote].filter(Boolean).join(' · ');
    els.signalEventsError.innerHTML = `
      <div class="data-error-banner-body">
        <div class="data-error-banner-title">信号事件日志异常（未静默吞错）</div>
        <div class="data-error-banner-detail">${esc(msg)}</div>
        ${meta ? `<div class="data-error-banner-meta mono">${esc(meta)}</div>` : ''}
      </div>
    `;
    els.signalEventsError.classList.remove('hidden');
  }

  function fmtEventTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    try {
      return d.toLocaleTimeString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' });
    } catch {
      return String(iso).slice(11, 19) || '—';
    }
  }

  function renderSignalEvents(data) {
    if (!els.signalEventsList) return;
    const retention = Number(data?.retentionDays) || 90;
    const total = Number(data?.total) || 0;
    const resTotal = Number(data?.resonanceTotal) || 0;
    const daySum = data?.dailySummary;
    if (els.signalEventsMeta) {
      const todayNote = daySum?.status === 'ok'
        ? ` · 今日命中 ${daySum.hitCount} / 共振 ${daySum.resonanceCount}`
        : '';
      els.signalEventsMeta.textContent = `滚动保留 ${retention} 天 · 共 ${total} 条 · 共振 ${resTotal} 条${todayNote}`;
    }

    const events = Array.isArray(data?.events) ? data.events : [];
    if (events.length === 0) {
      els.signalEventsList.innerHTML = `<div class="empty-state">${signalEventsResonanceOnly ? '暂无多策略共振事件' : '暂无信号事件记录（运行选股后自动落盘，滚动保留 90 天）'}</div>`;
      return;
    }

    let lastDate = '';
    const html = [];
    for (const ev of events) {
      const evDate = ev.date || '';
      if (evDate && evDate !== lastDate) {
        lastDate = evDate;
        html.push(`<div class="signal-event-date-hdr mono">${esc(evDate)}</div>`);
      }
      const hitCnt = Number(ev.hitCount) || 1;
      const isRes = Boolean(ev.isResonance || hitCnt >= 2);
      const resBadge = isRes
        ? `<span class="resonance-badge ${hitCnt >= 3 ? 'high' : ''}" title="同日命中：${esc((ev.matchedScreeners || []).join(' + '))}">🔥 ${hitCnt}共振</span>`
        : '';
      const reasonsArr = Array.isArray(ev.reasons) ? ev.reasons : [];
      const reasonsStr = reasonsArr.join('；');
      html.push(`
        <div class="signal-event-row ${isRes ? 'is-resonance' : ''} clickable-row" data-symbol="${esc(ev.symbol)}" data-name="${esc(ev.name || ev.symbol)}">
          <div class="signal-event-main">
            <span class="mono muted signal-event-time">${esc(fmtEventTime(ev.timestamp))}</span>
            <span class="scr-tag accent">${esc(ev.screenerName || ev.screenerId || '—')}</span>
            <strong class="signal-event-stock">${esc(ev.name || '—')}</strong>
            <span class="mono muted">${esc(ev.code || '')}</span>
            ${resBadge}
            <span class="badge ${signalBadgeClass(ev.actionLevel)}">${esc(ev.action || '—')} (${formatSignedScore(ev.score)})</span>
            <span class="badge badge-neutral mono">${esc(ev.source || 'no_data')}</span>
          </div>
          ${reasonsArr.length > 0 ? `<div class="signal-event-reasons muted" title="${esc(reasonsStr)}">依据：${esc(reasonsArr.join(' · '))}</div>` : ''}
        </div>
      `);
    }
    els.signalEventsList.innerHTML = html.join('');
  }

  function showFactorAttributionError(message) {
    if (!els.factorAttrError) return;
    if (!message) {
      els.factorAttrError.classList.add('hidden');
      els.factorAttrError.innerHTML = '';
      return;
    }
    els.factorAttrError.innerHTML = `
      <div class="data-error-banner-body">
        <div class="data-error-banner-title">因子历史胜率归因计算失败</div>
        <div class="data-error-banner-detail">${esc(message)}</div>
      </div>
    `;
    els.factorAttrError.classList.remove('hidden');
  }

  function fmtAttrTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    try {
      return d.toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' });
    } catch {
      return String(iso).slice(0, 19).replace('T', ' ');
    }
  }

  function renderFactorAttribution(data) {
    if (!els.factorAttrPanel || !els.factorAttrBody) return;
    els.factorAttrPanel.classList.remove('hidden');

    const horizons = Array.isArray(data?.horizons) && data.horizons.length > 0 ? data.horizons : [3, 5, 10];
    const minSample = isFiniteNum(data?.minSample) ? Number(data.minSample) : 10;
    const overallStatus = data?.status === 'ok' ? 'ok' : 'insufficient';
    const counts = data?.counts && typeof data.counts === 'object' ? data.counts : {};
    const factors = Array.isArray(data?.factors) ? data.factors : [];

    if (els.factorAttrStatusBadge) {
      els.factorAttrStatusBadge.className = `badge ${overallStatus === 'ok' ? 'badge-info' : 'badge-warn'}`;
      els.factorAttrStatusBadge.textContent = overallStatus === 'ok'
        ? `描述性统计 (最小样本 n≥${minSample})`
        : '样本不足 · 暂无成熟样本，不下结论';
    }
    if (els.factorAttrMeta) {
      els.factorAttrMeta.textContent = data?.generatedAt ? `计算时间 ${fmtAttrTime(data.generatedAt)}` : '';
    }

    const countsItems = [
      `原始事件 ${Number(counts.rawEventCount) || 0}`,
      `去重样本 ${Number(counts.dedupedSampleCount) || 0}`,
      `排除模拟/无数据 ${Number(counts.excludedSimOrNoData) || 0}`,
      `无因子旧事件 ${Number(counts.noFactorData) || 0}`,
      `无入场日线 ${Number(counts.noEntryBar) || 0}`,
      `K线不可用 ${Number(counts.klineUnavailable) || 0}`
    ];

    const headerCells = horizons.map(h => `<th>${esc(`T+${h}`)}</th>`).join('');
    const rowsHtml = factors.map(f => {
      const cells = horizons.map(h => {
        const s = f?.horizons?.[h] || (Array.isArray(f?.horizons) ? f.horizons.find(x => Number(x?.horizon) === Number(h)) : null);
        if (!s) {
          return `<td class="factor-attr-cell"><span class="muted">—</span></td>`;
        }
        const sampleCount = Number(s.sampleCount) || 0;
        const winCount = Number(s.winCount) || 0;
        const pendingCount = Number(s.pendingCount) || 0;
        const isInsufficient = s.status !== 'ok' || sampleCount < minSample;
        const winRateText = isFiniteNum(s.winRatePct) ? `${Number(s.winRatePct).toFixed(2)}%` : '—';
        const avgRetText = isFiniteNum(s.avgReturnPct) ? fmtPct(s.avgReturnPct) : '—';
        const payoffText = isFiniteNum(s.payoffRatio) ? Number(s.payoffRatio).toFixed(2) : '—';
        const maxDdText = isFiniteNum(s.maxDrawdownPct) ? `${Number(s.maxDrawdownPct).toFixed(2)}%` : '—';
        const avgDdText = isFiniteNum(s.avgMaxDrawdownPct) ? `${Number(s.avgMaxDrawdownPct).toFixed(2)}%` : '—';
        const badgeHtml = isInsufficient
          ? `<span class="factor-attr-insufficient-badge">样本不足·不下结论</span>`
          : '';
        const pendingHtml = pendingCount > 0
          ? `<span class="factor-attr-pending-tag mono">pending ${pendingCount}</span>`
          : '';
        return `
          <td class="factor-attr-cell ${isInsufficient ? 'is-insufficient' : ''}">
            <div class="factor-attr-metric-row">
              <span class="muted">胜率</span>
              <span class="mono"><strong>${esc(winRateText)}</strong> <span class="muted">(${winCount}/${sampleCount})</span></span>
            </div>
            <div class="factor-attr-metric-row">
              <span class="muted">均收益</span>
              <span class="mono ${pctClass(s.avgReturnPct)}">${esc(avgRetText)}</span>
            </div>
            <div class="factor-attr-metric-row">
              <span class="muted">盈亏比</span>
              <span class="mono">${esc(payoffText)}</span>
            </div>
            <div class="factor-attr-metric-row">
              <span class="muted">最大回撤</span>
              <span class="mono ${isFiniteNum(s.maxDrawdownPct) && Number(s.maxDrawdownPct) < 0 ? 'down-text' : 'flat-text'}">${esc(maxDdText)} <span class="muted">(均 ${esc(avgDdText)})</span></span>
            </div>
            ${(badgeHtml || pendingHtml) ? `<div class="factor-attr-tags">${badgeHtml}${pendingHtml}</div>` : ''}
          </td>
        `;
      }).join('');
      return `
        <tr>
          <td class="factor-attr-factor-col">
            <div class="factor-attr-factor-label">${esc(f?.label || f?.key || '—')}</div>
            <div class="mono muted" style="font-size:10.5px;">${esc(f?.key || '')}</div>
          </td>
          ${cells}
        </tr>
      `;
    }).join('');

    const disclaimerText = data?.disclaimer
      || '描述性统计，非未来收益预测或投资推荐；入场价取触发日日线收盘价，未含交易成本与滑点；样本仅含已触发信号，存在选择偏差；同一事件若命中多个因子标签会分别计入各因子，存在重复计入。';

    els.factorAttrBody.innerHTML = `
      <div class="factor-attr-counts-strip">
        ${countsItems.map(txt => `<span class="factor-attr-count-chip mono">${esc(txt)}</span>`).join('')}
      </div>
      <div class="table-wrap">
        <table class="data-table factor-attr-table">
          <thead>
            <tr>
              <th>因子（固定组序）</th>
              ${headerCells}
            </tr>
          </thead>
          <tbody>
            ${rowsHtml || `<tr><td colspan="${horizons.length + 1}" class="empty-state">暂无因子数据</td></tr>`}
          </tbody>
        </table>
      </div>
      <div class="factor-attr-disclaimer">${esc(disclaimerText)}</div>
    `;
  }

  async function loadFactorAttribution() {
    if (!els.btnCalcFactorAttr || !els.factorAttrPanel || factorAttrLoading) return;
    factorAttrLoading = true;
    els.btnCalcFactorAttr.disabled = true;
    const origText = els.btnCalcFactorAttr.textContent;
    els.btnCalcFactorAttr.textContent = '⏳ 计算中...';
    els.factorAttrPanel.classList.remove('hidden');
    showFactorAttributionError(null);
    if (els.factorAttrStatusBadge) {
      els.factorAttrStatusBadge.className = 'badge badge-neutral';
      els.factorAttrStatusBadge.textContent = '计算中...';
    }
    try {
      const data = await api('/api/signal-events/factor-attribution');
      showFactorAttributionError(null);
      renderFactorAttribution(data);
    } catch (err) {
      const msg = err?.message || '网络请求失败';
      showFactorAttributionError(msg);
      if (els.factorAttrStatusBadge) {
        els.factorAttrStatusBadge.className = 'badge badge-down';
        els.factorAttrStatusBadge.textContent = '计算失败';
      }
      if (els.factorAttrBody) {
        els.factorAttrBody.innerHTML = '<div class="empty-state">因子历史胜率归因计算失败，请查看上方错误提示</div>';
      }
      showToast('因子归因失败', msg, 'warn');
    } finally {
      factorAttrLoading = false;
      els.btnCalcFactorAttr.disabled = false;
      els.btnCalcFactorAttr.textContent = origText;
    }
  }

  async function loadSignalEvents() {
    if (!els.signalEventsList) return;
    const seq = ++signalEventsReqSeq;
    try {
      const url = `/api/signal-events?limit=100${signalEventsResonanceOnly ? '&resonanceOnly=1' : ''}`;
      const res = await fetch(url, { headers: { 'Content-Type': 'application/json' } });
      const data = await res.json().catch(() => null);
      if (seq !== signalEventsReqSeq) return;
      if (!res.ok) {
        showSignalEventsError({
          message: data?.error || `HTTP ${res.status}`,
          quarantinedPath: data?.quarantinedPath || null,
          latestBackup: data?.latestBackup || null
        });
        els.signalEventsList.innerHTML = '<div class="empty-state">信号事件日志加载失败，请查看上方错误提示</div>';
        return;
      }
      showSignalEventsError(null);
      renderSignalEvents(data);
    } catch (err) {
      if (seq !== signalEventsReqSeq) return;
      showSignalEventsError({ message: err?.message || '网络请求失败' });
      els.signalEventsList.innerHTML = '<div class="empty-state">信号事件日志加载失败</div>';
    }
  }

  function openScreenerModal(scr = null) {
    els.modalTitle.textContent = scr ? `编辑选股器：${scr.name}` : '新建自定义选股器';
    document.getElementById('scr-id').value = scr?.id || '';
    document.getElementById('scr-name').value = scr?.name || '';
    document.getElementById('scr-desc').value = scr?.description || '';
    document.getElementById('scr-universe').value = scr?.universe || 'all_catalog';
    document.getElementById('scr-period').value = scr?.period || '101';

    const c = scr?.criteria || {};
    document.querySelectorAll('#scr-boards-group input[type="checkbox"]').forEach(cb => {
      cb.checked = Array.isArray(c.boards) && c.boards.includes(cb.value);
    });
    document.querySelectorAll('#scr-actions-group input[type="checkbox"]').forEach(cb => {
      cb.checked = Array.isArray(c.actionLevels) && c.actionLevels.includes(cb.value);
    });

    document.getElementById('scr-min-price').value = c.minPrice ?? '';
    document.getElementById('scr-max-price').value = c.maxPrice ?? '';
    document.getElementById('scr-min-amount').value = c.minAmountYi ?? '';
    document.getElementById('scr-min-pct').value = c.minChangePct ?? '';
    document.getElementById('scr-max-pct').value = c.maxChangePct ?? '';
    document.getElementById('scr-min-volratio').value = c.minVolumeRatio ?? '';
    document.getElementById('scr-min-rsi').value = c.minRsi6 ?? '';
    document.getElementById('scr-max-rsi').value = c.maxRsi6 ?? '';
    document.getElementById('scr-ma-trend').value = c.maTrend || 'any';
    document.getElementById('scr-pattern').value = c.pattern || 'any';
    document.getElementById('scr-limitup-days').value = c.limitUpLookbackDays ?? '';
    document.getElementById('scr-max-pos-pct').value = c.maxPricePosPct ?? '';
    document.getElementById('scr-min-score').value = c.minScore ?? '';
    document.getElementById('scr-keywords').value = c.keywords || '';
    document.getElementById('scr-enabled').checked = scr ? Boolean(scr.enabled) : true;
    document.getElementById('scr-in-digest').checked = scr ? Boolean(scr.includeInDigest) : true;

    els.modal.classList.remove('hidden');
  }

  async function loadScreeners() {
    try {
      const data = await api('/api/screeners');
      screeners = Array.isArray(data.screeners) ? data.screeners : [];
      lastScreenersOkStr = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      renderScreeners();
    } catch (err) {
      const msg = err?.message || '请求失败';
      const lastOkNote = lastScreenersOkStr ? `（上次成功 ${lastScreenersOkStr}）` : '';
      if (els.screenerCards && screeners.length === 0) {
        els.screenerCards.innerHTML = `<div class="empty-state">加载选股器失败：${esc(msg)}${esc(lastOkNote)}</div>`;
      }
      showToast('加载选股器失败', `${msg}${lastOkNote}`, 'warn');
    }
  }

  function renderBacktestPanel(bt) {
    if (!els.backtestPanel) return;
    els.backtestPanel.classList.remove('hidden');
    els.backtestTitle.textContent = `历史回测：${bt.screenerName || '—'}`;
    els.backtestMeta.textContent = `样本 ${bt.stocksTested ?? '—'} 只 × ${bt.barsPerStock ?? '—'} 根K线 · 扣双边费用 ${bt.roundTripCostPct ?? '—'}% · 数据源 ${bt.universeSource || '—'}`;

    if (els.backtestDisclosure) {
      const disclosures = Array.isArray(bt.biasDisclosure) ? bt.biasDisclosure.filter(Boolean) : [];
      const integ = bt.integrity && typeof bt.integrity === 'object' ? bt.integrity : null;
      const integChips = [];
      if (integ) {
        if (integ.dailyConditionCutoff) {
          integChips.push(`日线截断: ${integ.dailyConditionCutoff === 'lt_bar_date' ? '< barDate (前一交易日)' : '<= barDate (含当日)'}`);
        }
        if (typeof integ.rs10Applied === 'boolean') {
          integChips.push(`RS10: ${integ.rs10Applied ? '已启用' : '未启用'}`);
        }
        if (integ.amountBasis) {
          integChips.push(`成交额: ${integ.amountBasis === 'intraday_cumulative_bar_amount' ? '当日累计' : '日K成交额'}`);
        }
        if (isFiniteNum(integ.candidateCount) || isFiniteNum(integ.stocksTested)) {
          integChips.push(`候选/实测: ${integ.candidateCount ?? '—'}/${integ.stocksTested ?? '—'}`);
        }
        if (isFiniteNum(integ.dataUnavailableBars) && Number(integ.dataUnavailableBars) > 0) {
          integChips.push(`缺数排除: ${integ.dataUnavailableBars}根`);
        }
      }
      if (disclosures.length === 0 && integChips.length === 0) {
        els.backtestDisclosure.classList.add('hidden');
        els.backtestDisclosure.innerHTML = '';
      } else {
        const chipHtml = integChips.length > 0
          ? `<div class="mono" style="margin-bottom:4px;">${integChips.map(c => `<span class="scr-tag" style="margin-right:4px;">${esc(c)}</span>`).join('')}</div>`
          : '';
        const listHtml = disclosures.length > 0
          ? `<ul style="margin:0;padding-left:16px;">${disclosures.map(d => `<li>${esc(d)}</li>`).join('')}</ul>`
          : '';
        els.backtestDisclosure.innerHTML = chipHtml + listHtml;
        els.backtestDisclosure.classList.remove('hidden');
      }
    }

    const cards = [3, 5, 10].map(h => {
      const s = bt.horizons?.[h];
      if (!s) return '';
      const wrOk = isFiniteNum(s.winRate);
      return `
        <div class="backtest-card ${h === 5 ? 'primary' : ''}">
          <div class="backtest-card-head">
            <span>${esc(s.label || `T+${h}`)} 持有评估</span>
            <span class="muted mono" style="font-size:11px;">触发 ${s.totalSignals ?? '—'} 次</span>
          </div>
          <div class="backtest-kv mono">
            <div>胜率: <strong class="${wrOk && Number(s.winRate) >= 50 ? 'up-text' : 'down-text'}">${wrOk ? `${s.winRate}%` : '—'}</strong></div>
            <div>期望值: <strong class="${pctClass(s.expectancy)}">${fmtPct(s.expectancy)}</strong></div>
            <div>盈亏比: <strong>${s.rewardRiskRatio ?? '—'} : 1</strong></div>
            <div>均收益: <strong class="${pctClass(s.avgReturn)}">${fmtPct(s.avgReturn)}</strong></div>
            <div>均盈利: <span class="up-text">${isFiniteNum(s.avgWin) ? `+${s.avgWin}%` : '—'}</span></div>
            <div>均亏损: <span class="down-text">${isFiniteNum(s.avgLoss) ? `-${s.avgLoss}%` : '—'}</span></div>
            <div>中位数: <span class="${pctClass(s.medianReturn)}">${fmtPct(s.medianReturn)}</span></div>
            <div>均回撤: <span class="down-text">${isFiniteNum(s.avgMaxDrawdown) ? `${s.avgMaxDrawdown}%` : '—'}</span></div>
          </div>
        </div>
      `;
    }).join('');
    els.backtestCards.innerHTML = cards;

    const trades = Array.isArray(bt.recentTrades) ? bt.recentTrades : [];
    if (trades.length === 0) {
      els.backtestTbody.innerHTML = '<tr><td colspan="7" class="muted" style="text-align:center;padding:14px;">历史区间内未触发符合条件的信号，可尝试放宽筛选阈值</td></tr>';
    } else {
      els.backtestTbody.innerHTML = trades.map(t => `
        <tr class="clickable-row bt-trade-row" data-symbol="${esc(t.symbol)}" data-name="${esc(t.name || '—')}" data-period="${esc(bt.period || '101')}">
          <td class="mono muted">${esc(t.entryTime || '—')}</td>
          <td><strong>${esc(t.name || '—')}</strong> <span class="muted mono">${esc(t.code || '—')}</span></td>
          <td class="num mono">${isFiniteNum(t.entryPrice) ? `¥${fmtNum(t.entryPrice)}` : '—'}</td>
          <td class="num mono ${pctClass(t.ret3Pct)}">${fmtPct(t.ret3Pct)}</td>
          <td class="num mono ${pctClass(t.ret5Pct)}">${fmtPct(t.ret5Pct)}</td>
          <td class="num mono ${pctClass(t.ret10Pct)}">${fmtPct(t.ret10Pct)}</td>
          <td class="num mono down-text">${isFiniteNum(t.mdd5Pct) ? `${fmtNum(t.mdd5Pct)}%` : '—'}</td>
        </tr>
      `).join('');
    }
  }

  async function runScreenerBacktest(id) {
    const scr = screeners.find(s => s.id === id);
    if (!scr) return;
    showToast('正在回测...', `正在对「${scr.name}」进行 240 根历史 K 线滚动回测`, 'info');
    try {
      const bt = await api(`/api/screeners/${encodeURIComponent(id)}/backtest`, { method: 'POST', body: '{}' });
      if (bt.screener) {
        const idx = screeners.findIndex(s => s.id === id);
        if (idx !== -1) screeners[idx] = bt.screener;
        renderScreeners();
      }
      renderBacktestPanel(bt);
      showToast('回测完成', `「${scr.name}」${bt.primary.label} 胜率 ${bt.primary.winRate}% (触发 ${bt.primary.totalSignals} 次)`, 'info');
    } catch (err) {
      showToast('回测失败', err.message, 'warn');
    }
  }

  async function runSingleScreener(id) {
    const scr = screeners.find(s => s.id === id);
    if (!scr) return;
    showToast('选股中...', `正在扫描「${scr.name}」`, 'info');
    try {
      const res = await api(`/api/screeners/${encodeURIComponent(id)}/run`, { method: 'POST', body: '{}' });
      const missingNote = res.missingCount > 0 ? ` · 缺失 ${res.missingCount} 只` : '';
      const truncNote = res.funnel?.truncated > 0 ? ` · 截断 ${res.funnel.truncated} 只(80上限)` : '';
      renderScreenerResults(
        `选股结果：${res.screenerName}`,
        `扫描 ${res.scannedCount} 只 · 命中 ${res.matchedCount} 只${missingNote}${truncNote} · 数据源 ${res.source}`,
        res.results,
        res.period || scr.period || '101',
        res.funnel || null
      );
      if (res.eventLogError) {
        showSignalEventsError(res.eventLogError);
        showToast('事件日志写入异常', res.eventLogError.message || '信号事件日志损坏或不可写', 'warn');
      } else {
        loadSignalEvents();
      }
      showToast('选股完成', `「${res.screenerName}」命中 ${res.matchedCount} 只标的`, 'info');
    } catch (err) {
      showToast('选股失败', err.message, 'warn');
    }
  }

  async function runAllEnabledScreeners() {
    const enabled = screeners.filter(s => s.enabled);
    if (enabled.length === 0) {
      return showToast('提示', '没有已启用的选股器', 'warn');
    }
    showToast('批量选股中...', `正在运行 ${enabled.length} 个已启用的选股器`, 'info');
    const mergedMap = new Map();
    const resMap = new Map();
    let scannedTotal = 0;
    const funnelList = [];
    const failedNames = [];
    let lastEventLogErr = null;
    for (const scr of enabled) {
      try {
        const res = await api(`/api/screeners/${encodeURIComponent(scr.id)}/run`, { method: 'POST', body: '{}' });
        scannedTotal += res.scannedCount || 0;
        if (res.funnel) funnelList.push(res.funnel);
        if (res.eventLogError) lastEventLogErr = res.eventLogError;
        for (const r of (Array.isArray(res.results) ? res.results : [])) {
          if (!mergedMap.has(r.symbol)) {
            mergedMap.set(r.symbol, {
              ...r,
              period: res.period || scr.period || '101',
              matchedScreeners: [scr.name],
              hitCount: 1,
              reasons: [`[${scr.name}]`, ...(r.reasons || [])]
            });
          } else {
            const existing = mergedMap.get(r.symbol);
            if (!existing.matchedScreeners.includes(scr.name)) {
              existing.matchedScreeners.push(scr.name);
              existing.hitCount = existing.matchedScreeners.length;
              existing.reasons.unshift(`[${scr.name}]`);
              if ((Number(r.score) || -Infinity) > (Number(existing.score) || -Infinity)) {
                existing.score = r.score;
                if (r.factorBreakdown) existing.factorBreakdown = r.factorBreakdown;
              }
            }
          }
          resMap.set(r.symbol, mergedMap.get(r.symbol).matchedScreeners);
        }
      } catch {
        failedNames.push(scr.name || scr.id);
      }
    }
    const merged = [...mergedMap.values()].sort(
      (a, b) => (b.hitCount - a.hitCount) || ((Number(b.score) || -Infinity) - (Number(a.score) || -Infinity)) || ((Number(b.changePct) || -Infinity) - (Number(a.changePct) || -Infinity))
    );
    const resonanceCount = merged.filter(x => x.hitCount >= 2).length;
    const aggFunnel = aggregateFunnels(funnelList, enabled.length);
    if (onResonanceChange) onResonanceChange(resMap);
    const title = `全部已启用选股器汇总 (${enabled.length} 个策略)`;
    const failNote = failedNames.length ? ` · 失败 ${failedNames.length} 个 (${failedNames.join('、')})` : '';
    const truncNote = aggFunnel?.truncated > 0 ? ` · 截断 ${aggFunnel.truncated} 次` : '';
    const metaText = `累计扫描 ${scannedTotal} 次 · 去重命中 ${merged.length} 只 · 多策略共振 ${resonanceCount} 只${truncNote}${failNote}`;
    renderScreenerResults(title, metaText, merged, '101', aggFunnel);
    if (lastEventLogErr) {
      showSignalEventsError(lastEventLogErr);
      showToast('事件日志写入异常', lastEventLogErr.message || '信号事件日志损坏或不可写', 'warn');
    } else {
      loadSignalEvents();
    }
    if (failedNames.length) {
      showToast('部分选股器运行失败', `失败策略：${failedNames.join('、')}`, 'warn');
    }
    try {
      await api('/api/screeners/last-result', {
        method: 'PUT',
        body: JSON.stringify({
          title,
          metaText,
          period: '101',
          funnel: aggFunnel,
          results: merged,
          savedAt: new Date().toISOString()
        })
      });
    } catch {
      // ignore persistence failure
    }
  }

  async function loadLastScreenerResult() {
    try {
      const data = await api('/api/screeners/last-result');
      const last = data?.lastResult;
      if (!last || !Array.isArray(last.results)) return;
      if (onResonanceChange) {
        const resMap = new Map();
        for (const r of last.results) {
          if (Array.isArray(r.matchedScreeners) && r.matchedScreeners.length >= 2) {
            resMap.set(r.symbol, r.matchedScreeners);
          }
        }
        onResonanceChange(resMap);
      }
      renderScreenerResults(last.title, last.metaText, last.results, last.period || '101', last.funnel || null);
    } catch {
      // ignore
    }
  }

  // --- Digest ---
  async function loadDigestConfig() {
    try {
      const { config } = await api('/api/digest/config');
      els.autoEnabled.checked = Boolean(config.autoRunEnabled);
      els.scheduleTime.value = config.scheduleTime || '15:05';
      els.weekdaysOnly.checked = Boolean(config.weekdaysOnly);
      const showMv = config.showTotalMarketValue !== false;
      if (els.showMarketValue) els.showMarketValue.checked = showMv;
      if (onShowMarketValueChange) onShowMarketValueChange(showMv);
      els.webhookUrl.value = config.webhookUrl || '';
      els.webhookType.value = config.webhookType || 'auto';
    } catch (err) {
      showToast('加载简报配置失败', err.message, 'warn');
    }
  }

  function renderReportHistory() {
    els.countReports.textContent = String(reports.length);
    if (!els.historySelect) return;
    if (reports.length === 0) {
      els.historySelect.innerHTML = '<option value="">暂无历史简报</option>';
      return;
    }
    els.historySelect.innerHTML = reports.map(r => {
      const selected = currentReport && currentReport.date === r.date ? 'selected' : '';
      return `<option value="${esc(r.date)}" ${selected}>${esc(r.date)} (${r.trigger === 'auto' ? '自动' : '手动'} · 命中${r.screenerHitTotal ?? 0})</option>`;
    }).join('');
  }

  function renderReportViewer(report) {
    currentReport = report;
    renderReportHistory();
    if (!report) {
      els.btnCopyMd.disabled = true;
      els.btnDownloadMd.disabled = true;
      return;
    }

    els.btnCopyMd.disabled = false;
    els.btnDownloadMd.disabled = false;
    const deliveryNote = report.delivery?.sent
      ? ` · 已推送 (${report.delivery.channel})`
      : '';
    els.viewerTitle.textContent = `${report.date} 市场复盘简报 (${report.generatedAtLocal}${deliveryNote})`;

    const idxHtml = (report.indices || []).map(idx => {
      const noData = idx.source === 'no_data' || !isFiniteNum(idx.price);
      return `
      <div class="digest-mini-card">
        <div class="muted" style="font-size:11px;">${esc(idx.name || '—')} (${esc(idx.code || '—')})${noData ? ' · no_data' : ''}</div>
        <div class="mono ${noData ? 'flat-text' : pctClass(idx.changePct)}" style="font-size:16px;font-weight:700;margin:2px 0;">
          ${noData ? 'no_data' : fmtNum(idx.price)}
        </div>
        <div class="mono ${noData ? 'flat-text' : pctClass(idx.changePct)}" style="font-size:12px;">
          ${noData ? 'no_data' : `${fmtPct(idx.changePct)} · ${idx.amountYi ?? '—'}亿`}
        </div>
      </div>
    `;
    }).join('');

    const b = report.breadth || {};
    const totalB = Math.max(1, (b.up || 0) + (b.flat || 0) + (b.down || 0));
    const upPctB = (((b.up || 0) / totalB) * 100).toFixed(1);
    const flatPctB = (((b.flat || 0) / totalB) * 100).toFixed(1);
    const downPctB = (((b.down || 0) / totalB) * 100).toFixed(1);

    const hasSectors = (report.sectors?.topSectors?.length || 0) > 0 || (report.sectors?.bottomSectors?.length || 0) > 0;
    const topSec = (report.sectors?.topSectors || []).map(s =>
      `<li><span>${esc(s.name)} ${s.leaderName ? `<small class="muted">(${esc(s.leaderName)})</small>` : ''}</span><span class="mono up-text">${fmtPct(s.changePct)}</span></li>`
    ).join('');
    const botSec = (report.sectors?.bottomSectors || []).map(s =>
      `<li><span>${esc(s.name)}</span><span class="mono down-text">${fmtPct(s.changePct)}</span></li>`
    ).join('');

    const p = report.portfolioSummary || {};
    const resMap = buildResonanceMap(report.screenerResults);
    if (onResonanceChange) {
      const simpleMap = new Map([...resMap.entries()].map(([k, v]) => [k, v.screeners]));
      onResonanceChange(simpleMap);
    }
    const resonantStocks = [...resMap.values()]
      .filter(v => v.screeners.length >= 2)
      .sort((a, b) => b.screeners.length - a.screeners.length);

    const resonanceStripHtml = resonantStocks.length > 0 ? `
      <div class="resonance-strip">
        ${resonantStocks.map(item => `
          <div class="resonance-chip digest-stock-row" data-symbol="${esc(item.symbol)}" data-name="${esc(item.name)}" data-period="${esc(item.period)}">
            <div>
              <strong>${esc(item.name)}</strong> <span class="mono muted">${esc(item.code)}</span>
              <span class="resonance-badge ${item.screeners.length >= 3 ? 'high' : ''}">🔥 ${item.screeners.length}策略共振</span>
            </div>
            <div class="muted" style="font-size:11px;margin-top:2px;">${esc(item.screeners.join(' + '))}</div>
          </div>
        `).join('')}
      </div>
    ` : '';

    const allScreeners = report.screenerResults || [];
    const hitScreeners = allScreeners.filter(sr => sr.results?.length > 0);
    const emptyScreeners = allScreeners.filter(sr => !sr.results?.length);

    const scrHtml = hitScreeners.map(sr => {
      const rows = (sr.results || []).slice(0, 12).map(r => {
        const hitInfo = resMap.get(r.symbol);
        const cnt = hitInfo ? hitInfo.screeners.length : 1;
        const rowCls = cnt >= 2 ? (cnt >= 3 ? 'clickable-row digest-stock-row resonance-row resonance-high' : 'clickable-row digest-stock-row resonance-row') : 'clickable-row digest-stock-row';
        const resTag = cnt >= 2
          ? `<span class="resonance-badge ${cnt >= 3 ? 'high' : ''}" title="同时命中：${esc(hitInfo.screeners.join(' + '))}">🔥 ${cnt}共振</span>`
          : '';
        return `
        <tr class="${rowCls}" data-symbol="${esc(r.symbol)}" data-name="${esc(r.name || '—')}" data-period="${esc(sr.period || '101')}" title="点击查看 ${esc(r.name || '—')} 个股详情与K线">
          <td><strong>${esc(r.name || '—')}</strong> <span class="muted mono">${esc(r.code || '—')}</span> ${resTag}</td>
          <td class="num mono ${pctClass(r.changePct)}">${isFiniteNum(r.price) ? `¥${fmtNum(r.price)}` : '—'}</td>
          <td class="num mono ${pctClass(r.changePct)}">${fmtPct(r.changePct)}</td>
          <td><span class="badge ${signalBadgeClass(r.actionLevel)}" title="${esc((r.reasons || []).join('；'))}">${esc(r.action || '—')} (${r.score ?? '—'})</span></td>
          <td class="num mono">${r.rsi6 ?? '—'}</td>
        </tr>
      `;
      }).join('');
      return `
        <div class="digest-screener-card">
          <div style="font-size:12px;font-weight:700;margin-bottom:6px;display:flex;justify-content:space-between;">
            <span>🔍 ${esc(sr.screenerName)}</span>
            <span class="muted mono">命中 ${sr.matchedCount} / ${sr.scannedCount}</span>
          </div>
          <table class="data-table">
            <thead><tr><th>股票</th><th class="num">现价</th><th class="num">涨跌幅</th><th>信号</th><th class="num">RSI6</th></tr></thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
      `;
    }).join('');

    const emptyScrHtml = emptyScreeners.length > 0 ? `
      <div class="digest-empty-screeners">
        <span class="muted">今日无命中：</span>
        ${emptyScreeners.map(sr => `<span class="digest-empty-chip">🔍 ${esc(sr.screenerName)} <span class="mono">0/${sr.scannedCount}${sr.source === 'no_data' ? ' · no_data' : ''}</span></span>`).join('')}
      </div>
    ` : '';

    const eventSum = report.signalEventSummary;
    let eventSummaryHtml = '';
    if (eventSum && typeof eventSum === 'object') {
      if (eventSum.status === 'error') {
        eventSummaryHtml = `
          <div class="digest-event-summary is-error">
            <span>🧾 当日信号事件日志异常：${esc(eventSum.error || '读取失败')}</span>
          </div>
        `;
      } else if (eventSum.status === 'ok' && Number(eventSum.hitCount) > 0) {
        const topChips = (Array.isArray(eventSum.topSymbols) ? eventSum.topSymbols : []).map(item => {
          const isRes = Boolean(item.isResonance || (Number(item.hitCount) || 0) >= 2);
          return `<span class="digest-event-chip digest-stock-row ${isRes ? 'is-resonance' : ''}" data-symbol="${esc(item.symbol)}" data-name="${esc(item.name || item.symbol)}" data-period="101">${isRes ? '🔥 ' : ''}<strong>${esc(item.name || item.code || '—')}</strong> <span class="mono">${formatSignedScore(item.score)}</span></span>`;
        }).join('');
        eventSummaryHtml = `
          <div class="digest-event-summary">
            <div class="digest-event-summary-head">
              <span>🧾 当日信号事件摘要（滚动90天）</span>
              <span class="mono">命中 <strong>${Number(eventSum.hitCount) || 0}</strong> · 去重 <strong>${Number(eventSum.uniqueSymbolCount) || 0}</strong> · 共振 <strong class="up-text">${Number(eventSum.resonanceCount) || 0}</strong></span>
            </div>
            ${topChips ? `<div class="digest-event-chips">${topChips}</div>` : ''}
          </div>
        `;
      }
    }

    els.viewer.innerHTML = `
      <div class="digest-section">
        <h4>一、主要指数表现</h4>
        <div class="digest-mini-grid">${idxHtml}</div>
      </div>
      <div class="digest-section">
        <h4>二、市场广度${hasSectors ? '与板块热点' : ''}</h4>
        ${b.source === 'no_data' || b.sampleCount === 0 ? `
          <div style="font-size:12px;"><span class="muted">${esc(b.scope || '')}：</span><strong class="flat-text">no_data</strong></div>
        ` : `
          <div style="font-size:12px;display:flex;justify-content:space-between;flex-wrap:wrap;gap:6px;">
            <span><span class="muted">${esc(b.scope || '')}：</span>上涨 <strong class="up-text">${b.up ?? 0}</strong> 家 / 下跌 <strong class="down-text">${b.down ?? 0}</strong> 家 / 平盘 <strong>${b.flat ?? 0}</strong> 家</span>
            <span class="muted">大涨≥9.8%: ${b.limitUp ?? 0} · 大跌≤-9.8%: ${b.limitDown ?? 0}</span>
          </div>
          <div class="breadth-bar" title="涨 ${upPctB}% / 平 ${flatPctB}% / 跌 ${downPctB}%">
            <div class="breadth-seg-up" style="width:${upPctB}%"></div>
            <div class="breadth-seg-flat" style="width:${flatPctB}%"></div>
            <div class="breadth-seg-down" style="width:${downPctB}%"></div>
          </div>
        `}
        ${hasSectors ? `
          <div class="digest-sector-cols">
            <div>
              <div class="muted" style="font-size:11px;margin-bottom:4px;">领涨行业 Top 5</div>
              <ul class="digest-sector-list">${topSec}</ul>
            </div>
            <div>
              <div class="muted" style="font-size:11px;margin-bottom:4px;">领跌行业 Top 5</div>
              <ul class="digest-sector-list">${botSec}</ul>
            </div>
          </div>
        ` : ''}
      </div>
      <div class="digest-section">
        <h4>三、持仓账户当日表现</h4>
        <div class="digest-mini-grid">
          ${(getShowMarketValue ? getShowMarketValue() : true) && report.showTotalMarketValue !== false ? `
            <div class="digest-mini-card"><div class="muted" style="font-size:11px;">总资产${p.missingHoldingsCount > 0 ? ` (缺${p.missingHoldingsCount}只)` : ''}</div><div class="mono" style="font-weight:700;">${p.source === 'no_data' ? 'no_data' : fmtMoney(p.totalAssets)}</div></div>
            <div class="digest-mini-card"><div class="muted" style="font-size:11px;">当日参考盈亏</div><div class="mono ${p.dayPnl == null ? 'flat-text' : pctClass(p.dayPnl)}" style="font-weight:700;">${p.dayPnl == null ? 'no_data' : `${isFiniteNum(p.dayPnl) && Number(p.dayPnl) >= 0 ? '+' : ''}${fmtMoney(p.dayPnl)} (${fmtPct(p.dayPnlPct)})`}</div></div>
            <div class="digest-mini-card"><div class="muted" style="font-size:11px;">累计浮动盈亏</div><div class="mono ${p.totalPnl == null ? 'flat-text' : pctClass(p.totalPnl)}" style="font-weight:700;">${p.totalPnl == null ? 'no_data' : `${isFiniteNum(p.totalPnl) && Number(p.totalPnl) >= 0 ? '+' : ''}${fmtMoney(p.totalPnl)} (${fmtPct(p.totalPnlPct)})`}</div></div>
          ` : `
            <div class="digest-mini-card"><div class="muted" style="font-size:11px;">仓位占比${p.missingHoldingsCount > 0 ? ` (缺${p.missingHoldingsCount}只)` : ''}</div><div class="mono" style="font-weight:700;">${p.source === 'no_data' ? 'no_data' : (isFiniteNum(p.totalAssets) && Number(p.totalAssets) > 0 && isFiniteNum(p.marketValue) ? `${((Number(p.marketValue) / Number(p.totalAssets)) * 100).toFixed(1)}%` : '—')}</div></div>
            <div class="digest-mini-card"><div class="muted" style="font-size:11px;">当日参考收益率</div><div class="mono ${p.dayPnlPct == null ? 'flat-text' : pctClass(p.dayPnlPct)}" style="font-weight:700;">${p.dayPnlPct == null ? 'no_data' : fmtPct(p.dayPnlPct)}</div></div>
            <div class="digest-mini-card"><div class="muted" style="font-size:11px;">累计浮动收益率</div><div class="mono ${p.totalPnlPct == null ? 'flat-text' : pctClass(p.totalPnlPct)}" style="font-weight:700;">${p.totalPnlPct == null ? 'no_data' : fmtPct(p.totalPnlPct)}</div></div>
          `}
        </div>
      </div>
      <div class="digest-section">
        <h4>四、自定义选股器今日命中</h4>
        ${eventSummaryHtml}
        ${resonanceStripHtml}
        ${allScreeners.length === 0 ? '<div class="muted" style="font-size:12px;">暂无纳入简报的选股器</div>' : `
          ${hitScreeners.length > 0 ? `<div class="digest-screener-grid">${scrHtml}</div>` : ''}
          ${emptyScrHtml}
        `}
      </div>
    `;
  }

  async function loadReportList(autoOpenLatest = false) {
    try {
      const data = await api('/api/digest/reports');
      reports = Array.isArray(data.reports) ? data.reports : [];
      lastReportsOkStr = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      renderReportHistory();
      if (autoOpenLatest && reports.length > 0 && !currentReport) {
        await openReport(reports[0].date);
      }
    } catch (err) {
      const msg = err?.message || '请求失败';
      const lastOkNote = lastReportsOkStr ? `（上次成功 ${lastReportsOkStr}）` : '';
      if (els.viewer && !currentReport) {
        const eventSum = report.signalEventSummary;
    let eventSummaryHtml = '';
    if (eventSum && typeof eventSum === 'object') {
      if (eventSum.status === 'error') {
        eventSummaryHtml = `
          <div class="digest-event-summary is-error">
            <span>🧾 当日信号事件日志异常：${esc(eventSum.error || '读取失败')}</span>
          </div>
        `;
      } else if (eventSum.status === 'ok' && Number(eventSum.hitCount) > 0) {
        const topChips = (Array.isArray(eventSum.topSymbols) ? eventSum.topSymbols : []).map(item => {
          const isRes = Boolean(item.isResonance || (Number(item.hitCount) || 0) >= 2);
          return `<span class="digest-event-chip digest-stock-row ${isRes ? 'is-resonance' : ''}" data-symbol="${esc(item.symbol)}" data-name="${esc(item.name || item.symbol)}" data-period="101">${isRes ? '🔥 ' : ''}<strong>${esc(item.name || item.code || '—')}</strong> <span class="mono">${formatSignedScore(item.score)}</span></span>`;
        }).join('');
        eventSummaryHtml = `
          <div class="digest-event-summary">
            <div class="digest-event-summary-head">
              <span>🧾 当日信号事件摘要（滚动90天）</span>
              <span class="mono">命中 <strong>${Number(eventSum.hitCount) || 0}</strong> · 去重 <strong>${Number(eventSum.uniqueSymbolCount) || 0}</strong> · 共振 <strong class="up-text">${Number(eventSum.resonanceCount) || 0}</strong></span>
            </div>
            ${topChips ? `<div class="digest-event-chips">${topChips}</div>` : ''}
          </div>
        `;
      }
    }

    els.viewer.innerHTML = `<div class="empty-state">加载简报列表失败：${esc(msg)}${esc(lastOkNote)}</div>`;
      }
      showToast('加载简报列表失败', `${msg}${lastOkNote}`, 'warn');
    }
  }

  async function openReport(dateStr) {
    try {
      const data = await api(`/api/digest/reports/${encodeURIComponent(dateStr)}`);
      renderReportViewer(data.report);
    } catch (err) {
      const msg = err?.message || '请求失败';
      if (els.viewer && !currentReport) {
        const eventSum = report.signalEventSummary;
    let eventSummaryHtml = '';
    if (eventSum && typeof eventSum === 'object') {
      if (eventSum.status === 'error') {
        eventSummaryHtml = `
          <div class="digest-event-summary is-error">
            <span>🧾 当日信号事件日志异常：${esc(eventSum.error || '读取失败')}</span>
          </div>
        `;
      } else if (eventSum.status === 'ok' && Number(eventSum.hitCount) > 0) {
        const topChips = (Array.isArray(eventSum.topSymbols) ? eventSum.topSymbols : []).map(item => {
          const isRes = Boolean(item.isResonance || (Number(item.hitCount) || 0) >= 2);
          return `<span class="digest-event-chip digest-stock-row ${isRes ? 'is-resonance' : ''}" data-symbol="${esc(item.symbol)}" data-name="${esc(item.name || item.symbol)}" data-period="101">${isRes ? '🔥 ' : ''}<strong>${esc(item.name || item.code || '—')}</strong> <span class="mono">${formatSignedScore(item.score)}</span></span>`;
        }).join('');
        eventSummaryHtml = `
          <div class="digest-event-summary">
            <div class="digest-event-summary-head">
              <span>🧾 当日信号事件摘要（滚动90天）</span>
              <span class="mono">命中 <strong>${Number(eventSum.hitCount) || 0}</strong> · 去重 <strong>${Number(eventSum.uniqueSymbolCount) || 0}</strong> · 共振 <strong class="up-text">${Number(eventSum.resonanceCount) || 0}</strong></span>
            </div>
            ${topChips ? `<div class="digest-event-chips">${topChips}</div>` : ''}
          </div>
        `;
      }
    }

    els.viewer.innerHTML = `<div class="empty-state">读取简报失败：${esc(msg)}</div>`;
      }
      showToast('读取简报失败', msg, 'warn');
    }
  }

  // --- Event Listeners ---
  els.btnNewScreener?.addEventListener('click', () => openScreenerModal(null));
  els.btnRunAll?.addEventListener('click', runAllEnabledScreeners);

  els.screenerCards?.addEventListener('click', async e => {
    const runBtn = e.target.closest('.scr-run-btn');
    if (runBtn) return runSingleScreener(runBtn.dataset.id);

    const btBtn = e.target.closest('.scr-backtest-btn');
    if (btBtn) return runScreenerBacktest(btBtn.dataset.id);

    const editBtn = e.target.closest('.scr-edit-btn');
    if (editBtn) {
      const scr = screeners.find(s => s.id === editBtn.dataset.id);
      if (scr) openScreenerModal(scr);
      return;
    }

    const delBtn = e.target.closest('.scr-del-btn');
    if (delBtn) {
      const id = delBtn.dataset.id;
      try {
        await api(`/api/screeners/${encodeURIComponent(id)}`, { method: 'DELETE' });
        screeners = screeners.filter(s => s.id !== id);
        renderScreeners();
        showToast('已删除', '选股器已移除', 'info');
      } catch (err) {
        showToast('删除失败', err.message, 'warn');
      }
    }
  });

  els.screenerCards?.addEventListener('change', async e => {
    const toggle = e.target.closest('.scr-toggle-enabled');
    if (!toggle) return;
    const scr = screeners.find(s => s.id === toggle.dataset.id);
    if (!scr) return;
    try {
      const updated = { ...scr, enabled: toggle.checked };
      const res = await api(`/api/screeners/${encodeURIComponent(scr.id)}`, {
        method: 'PUT',
        body: JSON.stringify(updated)
      });
      const idx = screeners.findIndex(s => s.id === scr.id);
      if (idx !== -1) screeners[idx] = res.screener;
      renderScreeners();
    } catch (err) {
      showToast('更新失败', err.message, 'warn');
    }
  });

  els.pageSize?.addEventListener('change', () => {
    resultPageSize = Math.max(5, Number(els.pageSize.value) || 10);
    resultPage = 1;
    renderScreenerResultsPage();
  });

  els.pageButtons?.addEventListener('click', e => {
    const btn = e.target.closest('[data-page]');
    if (!btn || btn.disabled) return;
    resultPage = Number(btn.dataset.page) || 1;
    renderScreenerResultsPage();
  });

  els.resultsTbody?.addEventListener('click', e => {
    const factorBtn = e.target.closest('.factor-toggle-btn');
    if (factorBtn) {
      e.stopPropagation();
      const key = factorBtn.dataset.factorKey;
      if (key) {
        if (expandedFactorKeys.has(key)) expandedFactorKeys.delete(key);
        else expandedFactorKeys.add(key);
        renderScreenerResultsPage();
      }
      return;
    }
    if (e.target.closest('.factor-detail-row')) {
      return;
    }
    const addBtn = e.target.closest('.scr-add-watch');
    if (addBtn) {
      addToWatchlist(addBtn.dataset.symbol, addBtn.dataset.name);
      return;
    }
    const getResultNavList = () => resultRows.map(r => ({
      symbol: r.symbol,
      code: r.code,
      name: r.name,
      changePct: r.changePct,
      period: r.period || resultPeriod || '101'
    }));

    const klineBtn = e.target.closest('.scr-open-kline');
    if (klineBtn) {
      openKlineModal(klineBtn.dataset.symbol, klineBtn.dataset.name, resultPeriod, getResultNavList());
      return;
    }
    const row = e.target.closest('tr[data-symbol]');
    if (row) {
      openKlineModal(row.dataset.symbol, row.dataset.name, row.dataset.period, getResultNavList());
    }
  });

  els.sectorCrowding?.addEventListener('click', e => {
    const pill = e.target.closest('.sector-crowding-pill');
    if (!pill) return;
    const sec = pill.dataset.sector || '';
    selectedSectorFilter = sec ? (selectedSectorFilter === sec ? null : sec) : null;
    resultPage = 1;
    renderSectorCrowding(resultRows);
    renderScreenerResultsPage();
  });

  els.mtfMatrix?.addEventListener('click', e => {
    const collapseBtn = e.target.closest('.mtf-collapse-btn');
    if (collapseBtn) {
      mtfExpandedSymbol = null;
      mtfLastError = null;
      renderMtfMatrix();
      return;
    }
    const chip = e.target.closest('.mtf-chip[data-symbol]');
    if (!chip || chip.disabled) return;
    toggleMtfMatrixSymbol(chip.dataset.symbol);
  });

  els.btnCloseBacktest?.addEventListener('click', () => {
    els.backtestPanel?.classList.add('hidden');
  });

  els.backtestTbody?.addEventListener('click', e => {
    const row = e.target.closest('.bt-trade-row');
    if (row && row.dataset.symbol) {
      openKlineModal(row.dataset.symbol, row.dataset.name, row.dataset.period);
    }
  });

  els.viewer?.addEventListener('click', e => {
    const row = e.target.closest('.digest-stock-row');
    if (row && row.dataset.symbol) {
      const seen = new Set();
      const digestNavList = [];
      els.viewer.querySelectorAll('.digest-stock-row[data-symbol]').forEach(el => {
        const sym = el.dataset.symbol;
        if (!sym || seen.has(sym)) return;
        seen.add(sym);
        digestNavList.push({
          symbol: sym,
          name: el.dataset.name || sym,
          period: el.dataset.period || '101'
        });
      });
      openKlineModal(row.dataset.symbol, row.dataset.name, row.dataset.period, digestNavList);
    }
  });

  els.form?.addEventListener('submit', async e => {
    e.preventDefault();
    const id = document.getElementById('scr-id').value.trim();
    const boards = [...document.querySelectorAll('#scr-boards-group input:checked')].map(cb => cb.value);
    const actionLevels = [...document.querySelectorAll('#scr-actions-group input:checked')].map(cb => cb.value);
    const numVal = elId => {
      const v = document.getElementById(elId).value.trim();
      return v === '' ? null : Number(v);
    };

    const payload = {
      name: document.getElementById('scr-name').value.trim(),
      description: document.getElementById('scr-desc').value.trim(),
      universe: document.getElementById('scr-universe').value,
      period: document.getElementById('scr-period').value,
      enabled: document.getElementById('scr-enabled').checked,
      includeInDigest: document.getElementById('scr-in-digest').checked,
      criteria: {
        boards,
        actionLevels,
        minPrice: numVal('scr-min-price'),
        maxPrice: numVal('scr-max-price'),
        minAmountYi: numVal('scr-min-amount'),
        minChangePct: numVal('scr-min-pct'),
        maxChangePct: numVal('scr-max-pct'),
        minVolumeRatio: numVal('scr-min-volratio'),
        minRsi6: numVal('scr-min-rsi'),
        maxRsi6: numVal('scr-max-rsi'),
        minScore: numVal('scr-min-score'),
        maTrend: document.getElementById('scr-ma-trend').value,
        pattern: document.getElementById('scr-pattern').value,
        limitUpLookbackDays: numVal('scr-limitup-days'),
        maxPricePosPct: numVal('scr-max-pos-pct'),
        keywords: document.getElementById('scr-keywords').value.trim()
      }
    };

    try {
      if (id) {
        await api(`/api/screeners/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(payload) });
        showToast('已更新', `选股器「${payload.name}」已保存`, 'info');
      } else {
        await api('/api/screeners', { method: 'POST', body: JSON.stringify(payload) });
        showToast('已创建', `选股器「${payload.name}」已创建`, 'info');
      }
      els.modal.classList.add('hidden');
      await loadScreeners();
    } catch (err) {
      showToast('保存失败', err.message, 'warn');
    }
  });

  els.btnSaveConfig?.addEventListener('click', async () => {
    try {
      const showMv = els.showMarketValue ? els.showMarketValue.checked : true;
      await api('/api/digest/config', {
        method: 'PUT',
        body: JSON.stringify({
          autoRunEnabled: els.autoEnabled.checked,
          scheduleTime: els.scheduleTime.value || '15:05',
          weekdaysOnly: els.weekdaysOnly.checked,
          showTotalMarketValue: showMv,
          webhookUrl: els.webhookUrl.value.trim(),
          webhookType: els.webhookType.value
        })
      });
      if (onShowMarketValueChange) onShowMarketValueChange(showMv);
      if (currentReport) renderReportViewer(currentReport);
      else renderReportHistory();
      showToast('配置已保存', '每日收盘自动执行与市值显示设置已更新', 'info');
    } catch (err) {
      showToast('保存失败', err.message, 'warn');
    }
  });

  els.btnRunDigestNow?.addEventListener('click', async () => {
    els.btnRunDigestNow.disabled = true;
    els.btnRunDigestNow.textContent = '⏳ 生成中...';
    try {
      const { report } = await api('/api/digest/run', { method: 'POST', body: '{}' });
      renderReportViewer(report);
      await loadReportList(false);
      showToast('今日简报已生成', `已保存至 data/reports/${report.date}.md`, 'info');
    } catch (err) {
      showToast('生成失败', err.message, 'warn');
    } finally {
      els.btnRunDigestNow.disabled = false;
      els.btnRunDigestNow.textContent = '⚡ 立即生成今日简报';
    }
  });

  els.historySelect?.addEventListener('change', () => {
    if (els.historySelect.value) openReport(els.historySelect.value);
  });

  els.btnCopyMd?.addEventListener('click', async () => {
    if (!currentReport?.markdown) return;
    try {
      await navigator.clipboard.writeText(currentReport.markdown);
      showToast('已复制', 'Markdown 简报内容已复制到剪贴板', 'info');
    } catch (err) {
      showToast('复制失败', err?.message || '无法访问剪贴板', 'warn');
    }
  });

  els.btnDownloadMd?.addEventListener('click', () => {
    if (!currentReport?.markdown) return;
    const blob = new Blob([currentReport.markdown], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `ashare-digest-${currentReport.date}.md`;
    a.click();
    URL.revokeObjectURL(url);
  });

  els.btnRefreshSignalEvents?.addEventListener('click', () => {
    loadSignalEvents();
  });

  els.btnCalcFactorAttr?.addEventListener('click', () => {
    loadFactorAttribution();
  });

  els.btnSignalEventsResonance?.addEventListener('click', () => {
    signalEventsResonanceOnly = !signalEventsResonanceOnly;
    els.btnSignalEventsResonance.classList.toggle('active', signalEventsResonanceOnly);
    loadSignalEvents();
  });

  els.signalEventsList?.addEventListener('click', e => {
    const row = e.target.closest('.signal-event-row[data-symbol]');
    if (row && row.dataset.symbol) {
      openKlineModal(row.dataset.symbol, row.dataset.name || row.dataset.symbol, '101');
    }
  });

  // Initial load
  loadScreeners();
  loadLastScreenerResult();
  loadSignalEvents();
  loadDigestConfig();
  loadReportList(true);

  return {
    syncShowMarketValue: showMv => {
      if (els.showMarketValue) els.showMarketValue.checked = Boolean(showMv);
      if (currentReport) renderReportViewer(currentReport);
      else renderReportHistory();
    }
  };
}
