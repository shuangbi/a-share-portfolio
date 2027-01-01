/**
 * A-Share Indices, Broad-Based ETFs & Sector ETFs Volume/Turnover Monitor UI.
 * Single main tab (#tab-etfvol) with inner sub-tabs: Broad/Index vs Sector ETFs.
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

function fmtLocale(v, digits = 2, fallback = '—') {
  return isFiniteNum(v)
    ? Number(v).toLocaleString('zh-CN', { minimumFractionDigits: digits, maximumFractionDigits: digits })
    : fallback;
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

function volBadgeClass(level, pacePct = 0) {
  if (level === 'surge' || level === 'expand') return 'badge-up';
  if (level === 'shrink' || level === 'dry') return 'badge-down';
  if (pacePct > 0) return 'badge-up';
  if (pacePct < 0) return 'badge-down';
  return 'badge-neutral';
}

function groupLabel(group) {
  if (group === 'index') return '指数';
  if (group === 'broad_etf') return '宽基ETF';
  return '行业ETF';
}

function sortItems(items, sortKey, sortDir) {
  const list = [...items];
  const mult = sortDir === 'asc' ? 1 : -1;
  list.sort((a, b) => {
    const va = isFiniteNum(a?.[sortKey]) ? Number(a[sortKey]) : -Infinity;
    const vb = isFiniteNum(b?.[sortKey]) ? Number(b[sortKey]) : -Infinity;
    if (va === vb) return 0;
    return (va - vb) * mult;
  });
  return list;
}

function renderSummary(el, list) {
  if (!el) return;
  const expandCnt = list.filter(x => isFiniteNum(x.paceRatio) && Number(x.paceRatio) >= 1.15).length;
  const shrinkCnt = list.filter(x => isFiniteNum(x.paceRatio) && Number(x.paceRatio) < 0.85).length;
  const flatCnt = list.length - expandCnt - shrinkCnt;
  el.innerHTML = `
    <span class="badge badge-up">放量 ${expandCnt}</span>
    <span class="badge badge-neutral">平量 ${flatCnt}</span>
    <span class="badge badge-down">缩量 ${shrinkCnt}</span>
  `;
}

function renderRows(tbody, list) {
  if (!tbody) return;
  if (list.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7" class="muted" style="text-align:center;padding:18px;">暂无数据</td></tr>';
    return;
  }
  tbody.innerHTML = list.map(it => {
    if (it.noData || !isFiniteNum(it.price)) {
      return `
        <tr>
          <td>
            <div class="stock-cell">
              <span><strong>${esc(it.name || '—')}</strong> <span class="scr-tag">${esc(groupLabel(it.group))}</span></span>
              <span class="muted mono">${esc(it.code || '—')} · ${esc(it.desc || '—')}</span>
            </div>
          </td>
          <td class="num mono muted">No Data</td>
          <td class="num mono muted">No Data</td>
          <td class="num mono muted">—</td>
          <td class="num mono muted">—</td>
          <td><span class="badge badge-neutral">No Data</span></td>
          <td class="actions-col"></td>
        </tr>
      `;
    }
    const paceRatio = isFiniteNum(it.paceRatio) ? Number(it.paceRatio) : null;
    const pacePct = isFiniteNum(it.pacePct) ? Number(it.pacePct) : null;
    const diffYi = isFiniteNum(it.diffYi) ? Number(it.diffYi) : null;
    const barPct = paceRatio !== null ? Math.min(100, Math.round((paceRatio / 2.2) * 100)) : 0;
    const barColor = paceRatio === null ? '#64748b' : paceRatio >= 1.15 ? 'var(--up, #ef4444)' : paceRatio < 0.85 ? 'var(--down, #10b981)' : '#64748b';
    const paceSign = pacePct !== null && pacePct >= 0 ? '+' : '';
    const paceText = paceRatio !== null ? `${paceRatio.toFixed(2)}x${pacePct !== null ? ` (${paceSign}${pacePct}%)` : ''}` : '—';
    return `
      <tr class="clickable-row etfvol-row" data-symbol="${esc(it.symbol)}" data-name="${esc(it.name || '—')}" title="点击查看 ${esc(it.name || '—')} 分时与K线">
        <td>
          <div class="stock-cell">
            <span><strong>${esc(it.name || '—')}</strong> <span class="scr-tag">${esc(groupLabel(it.group))}</span></span>
            <span class="muted mono">${esc(it.code || '—')} · ${esc(it.desc || '—')}</span>
          </div>
        </td>
        <td class="num mono ${pctClass(it.changePct)}">
          <div>${fmtNum(it.price, it.group === 'index' ? 2 : 3)}</div>
          <div style="font-size:11px;">${fmtPct(it.changePct)}</div>
        </td>
        <td class="num mono">
          <div>${isFiniteNum(it.todayAmountYi) ? `${fmtNum(it.todayAmountYi)} 亿` : '—'}</div>
          <div class="muted" style="font-size:11px;">预估 ${isFiniteNum(it.projectedAmountYi) ? `${fmtNum(it.projectedAmountYi)} 亿` : '—'}</div>
        </td>
        <td class="num mono">
          <div>${isFiniteNum(it.prevAmountYi) ? `${fmtNum(it.prevAmountYi)} 亿` : '—'}</div>
          <div class="muted" style="font-size:11px;">${esc(it.prevDate || '上交易日')}</div>
        </td>
        <td class="num mono ${diffYi === null ? 'muted' : diffYi >= 0 ? 'up-text' : 'down-text'}">
          ${diffYi === null ? '—' : `${diffYi >= 0 ? '+' : ''}${diffYi.toFixed(2)} 亿`}
        </td>
        <td>
          <div style="display:flex;align-items:center;gap:6px;">
            <span class="badge ${volBadgeClass(it.volumeLevel, pacePct ?? 0)}">${esc(it.volumeStatus || '—')}</span>
            <span class="mono ${paceRatio === null ? 'muted' : paceRatio >= 1 ? 'up-text' : 'down-text'}" style="font-weight:700;">
              ${paceText}
            </span>
          </div>
          <div style="height:4px;background:rgba(255,255,255,0.08);border-radius:2px;margin-top:4px;overflow:hidden;">
            <div style="width:${barPct}%;height:100%;background:${barColor};"></div>
          </div>
        </td>
        <td class="actions-col">
          <button type="button" class="btn btn-ghost btn-xs etfvol-kline-btn" data-symbol="${esc(it.symbol)}" data-name="${esc(it.name || '—')}">K线</button>
        </td>
      </tr>
    `;
  }).join('');
}

export function initEtfVolumeMonitor({ showToast, openKlineModal }) {
  let allItems = [];
  let lastSuccessTimeStr = '';
  let activeSubTab = 'broad';
  let broadFilter = 'all';
  let sectorRankBy = 'amount';
  let sortKey = 'paceRatio';
  let sortDir = 'desc';
  let refreshTimer = null;

  const els = {
    tabRoot: document.getElementById('tab-etfvol'),
    marketTotalBar: document.getElementById('etfvol-market-total-bar'),
    futuresStrip: document.getElementById('index-futures-strip'),
    pulseBar: document.getElementById('etfvol-pulse-bar'),
    subtabPills: document.getElementById('etf-subtab-pills'),
    paneBroad: document.getElementById('etf-pane-broad'),
    paneSector: document.getElementById('etf-pane-sector'),
    sectorRankPills: document.getElementById('sectoretf-rank-pills'),
    meta: document.getElementById('etfvol-status-meta'),
    summary: document.getElementById('etfvol-summary-badges'),
    sortSelect: document.getElementById('etfvol-sort'),
    refreshInterval: document.getElementById('etfvol-refresh-interval'),
    btnRefresh: document.getElementById('btn-refresh-etfvol'),
    broadPills: document.getElementById('broadetf-group-pills'),
    broadTbody: document.getElementById('broadetf-tbody'),
    sectorTbody: document.getElementById('sectoretf-tbody')
  };

  function updateSortHeaders() {
    els.tabRoot?.querySelectorAll('.sortable-th').forEach(th => {
      const ind = th.querySelector('.sort-ind');
      if (!ind) return;
      ind.textContent = th.dataset.sort === sortKey ? (sortDir === 'asc' ? '▲' : '▼') : '';
    });
  }

  function renderMarketTotal(mt, limitUpSummary = null) {
    if (!els.marketTotalBar) return;
    if (!mt) {
      els.marketTotalBar.classList.add('hidden');
      return;
    }
    els.marketTotalBar.classList.remove('hidden');
    const pacePct = isFiniteNum(mt.pacePct) ? Number(mt.pacePct) : null;
    const diffYi = isFiniteNum(mt.diffYi) ? Number(mt.diffYi) : null;
    const paceSign = pacePct !== null && pacePct >= 0 ? '+' : '';
    const diffSign = diffYi !== null && diffYi >= 0 ? '+' : '';
    const deltaCls = diffYi === null ? 'muted' : diffYi >= 0 ? 'up-text' : 'down-text';
    const b = mt.breadth;
    let breadthHtml = '';
    if (b && b.total > 0) {
      const bk = b.buckets || {};
      const tot = b.total || 1;
      const segs = [
        { key: 'up7', label: '≥7%', count: bk.up7 || 0, color: '#e11d48', cls: 'up-text' },
        { key: 'up3_7', label: '+3~7', count: bk.up3_7 || 0, color: '#f43f5e', cls: 'up-text' },
        { key: 'up0_3', label: '0~3', count: bk.up0_3 || 0, color: '#fb7185', cls: 'up-text' },
        { key: 'flat', label: '平', count: bk.flat || 0, color: '#64748b', cls: 'muted' },
        { key: 'dn0_3', label: '-3~0', count: bk.dn0_3 || 0, color: '#34d399', cls: 'down-text' },
        { key: 'dn3_7', label: '-7~-3', count: bk.dn3_7 || 0, color: '#10b981', cls: 'down-text' },
        { key: 'dn7', label: '≤-7%', count: bk.dn7 || 0, color: '#059669', cls: 'down-text' }
      ];
      const barSegs = segs.map(s => {
        const w = ((s.count / tot) * 100).toFixed(2);
        return `<span style="width:${w}%;background:${s.color};" title="${s.label}: ${s.count}只 (${w}%)"></span>`;
      }).join('');
      const bucketItems = segs.map(s => `
        <span class="breadth-bucket" title="${s.label}: ${s.count}只">
          <span class="muted">${s.label}</span>
          <strong class="mono ${s.cls}">${s.count}</strong>
        </span>
      `).join('');

      const luBadge = limitUpSummary
        ? `<button type="button" class="limitup-summary-link" id="btn-jump-limitup" title="点击查看连板梯队详情">🔥 ${limitUpSummary.maxStreak ?? 0}板 · 连板${limitUpSummary.lianbanCount ?? 0} · 炸${limitUpSummary.zbRate ?? 0}%</button>`
        : `<span class="muted mono" style="font-size:11px;">大涨 <strong class="up-text">${b.limitUp ?? 0}</strong> / 大跌 <strong class="down-text">${b.limitDown ?? 0}</strong></span>`;

      breadthHtml = `
        <div class="market-total-cell market-breadth-cell">
          <div class="breadth-head-row">
            <span class="market-total-label">涨跌平 (${b.total}只)：<strong class="up-text">涨 ${b.up ?? 0}</strong> · <span class="muted">平 ${b.flat ?? 0}</span> · <strong class="down-text">跌 ${b.down ?? 0}</strong></span>
            ${luBadge}
          </div>
          <div class="market-dist-bar">${barSegs}</div>
          <div class="breadth-buckets-row">${bucketItems}</div>
        </div>
      `;
    }

    const sameTimeDiff = isFiniteNum(mt.sameTimeDiffYi) ? Number(mt.sameTimeDiffYi) : null;
    els.marketTotalBar.innerHTML = `
      <div class="market-turnover-half">
        <div class="market-total-cell">
          <span class="market-total-label">沪深京三市总成交额</span>
          <span class="market-total-val mono">${isFiniteNum(mt.todayTotalYi) ? `${fmtLocale(mt.todayTotalYi)} 亿` : '—'}</span>
          <span class="muted mono" style="font-size:11px;">沪 ${fmtNum(mt.shTodayYi, 1)} + 深 ${fmtNum(mt.szTodayYi, 1)}${Number(mt.bjTodayYi) > 0 ? ` + 京 ${fmtNum(mt.bjTodayYi, 1)}` : ''}亿</span>
        </div>
        <div class="market-total-cell">
          <span class="market-total-label">预估全天总成交</span>
          <span class="market-total-val mono">${isFiniteNum(mt.projectedTotalYi) ? `${fmtLocale(mt.projectedTotalYi)} 亿` : '—'}</span>
          <span class="muted mono" style="font-size:11px;">上日 ${isFiniteNum(mt.prevTotalYi) ? `${fmtLocale(mt.prevTotalYi)} 亿` : '—'}</span>
        </div>
        <div class="market-total-cell">
          <span class="market-total-label">较上交易日增减</span>
          <span class="market-total-val mono ${deltaCls}">${diffYi === null ? '—' : `${diffSign}${diffYi.toFixed(2)} 亿`}</span>
          <span class="muted mono" style="font-size:11px;">${sameTimeDiff !== null ? `同期 ${sameTimeDiff >= 0 ? '+' : ''}${sameTimeDiff.toFixed(1)}亿` : `对比 ${esc(mt.prevDate || '上交易日')}`}</span>
        </div>
        <div class="market-total-cell">
          <span class="market-total-label">全市场量能状态</span>
          <div style="display:flex;align-items:center;gap:6px;margin-top:2px;">
            <span class="badge ${volBadgeClass(mt.volumeLevel, pacePct ?? 0)}">${esc(mt.volumeStatus || '—')}</span>
            <span class="mono ${pacePct === null ? 'muted' : pacePct > 0 ? 'up-text' : pacePct < 0 ? 'down-text' : 'muted'}" style="font-weight:700;font-size:15px;">${isFiniteNum(mt.paceRatio) ? `${fmtNum(mt.paceRatio)}x` : '—'}${pacePct !== null ? ` (${paceSign}${pacePct}%)` : ''}</span>
          </div>
        </div>
      </div>
      ${breadthHtml}
    `;
  }

  let pulseMode = 'impulse'; // 'impulse' | 'day'
  let lastPulseData = null;
  const marketRiskCooldown = new Map();

  function checkMarketRiskSentinel(data) {
    const now = Date.now();
    const cooldown = 20 * 60 * 1000;
    const zbRate = data?.limitUpSummary?.zbRate;
    if (Number.isFinite(zbRate) && zbRate >= 45) {
      if (now - (marketRiskCooldown.get('zbRate') || 0) >= cooldown) {
        marketRiskCooldown.set('zbRate', now);
        showToast('⚠️ 情绪退潮预警', `当前连板炸板率达 ${zbRate}%（≥45%），短线注意防范冲高回落`, true);
      }
    }
    const pace = data?.marketTotal?.paceRatio;
    if (data?.session?.isTrading && Number.isFinite(pace) && pace > 0 && pace <= 0.82) {
      if (now - (marketRiskCooldown.get('shrink') || 0) >= cooldown) {
        marketRiskCooldown.set('shrink', now);
        showToast('📉 全市场缩量警示', `当前预估量能仅上日 ${pace.toFixed(2)}x，谨防无量冲高回落`, true);
      }
    }
    const im = (data?.indexFutures || []).find(f => f.code === 'IM0');
    if (im && isFiniteNum(im.changePct) && Number(im.changePct) <= -1.8) {
      if (now - (marketRiskCooldown.get('imDrop') || 0) >= cooldown) {
        marketRiskCooldown.set('imDrop', now);
        showToast('⚠️ 期指风险预警', `中证1000期指(IM0) 日内跌幅 ${fmtNum(im.changePct)}%，留意中小盘回撤风险`, true);
      }
    }
    for (const f of data?.indexFutures || []) {
      if (isFiniteNum(f.delta5mPct) && Math.abs(Number(f.delta5mPct)) >= 0.4) {
        const key = `fut5m:${f.code}`;
        if (now - (marketRiskCooldown.get(key) || 0) >= cooldown) {
          marketRiskCooldown.set(key, now);
          const d5 = Number(f.delta5mPct);
          const dir = d5 >= 0 ? '急拉' : '急跌';
          showToast(`⚡ 期指5分钟${dir} · ${f.name || f.code}`, `${f.code} 近5分钟波动 ${d5 >= 0 ? '+' : ''}${d5.toFixed(2)}%，现价 ${fmtNum(f.price)}`, true);
        }
      }
    }
    const shock = data?.pulse?.marketShock;
    if (shock && isFiniteNum(shock.deltaPct)) {
      const sKey = `shock:${shock.symbol}:${shock.direction}`;
      if (now - (marketRiskCooldown.get(sKey) || 0) >= 12 * 60 * 1000) {
        marketRiskCooldown.set(sKey, now);
        const dirWord = shock.direction === 'up' ? '急拉' : '急跌';
        const drivers = [
          ...(shock.etfDrivers || []).map(x => `${x.name || '—'} ${isFiniteNum(x.deltaPct) && Number(x.deltaPct) >= 0 ? '+' : ''}${fmtNum(x.deltaPct)}%`),
          ...(shock.sectorDrivers || []).map(x => `${x.name || '—'} ${isFiniteNum(x.deltaPct) && Number(x.deltaPct) >= 0 ? '+' : ''}${fmtNum(x.deltaPct)}%`)
        ].slice(0, 3);
        const title = `🚨 大盘${shock.windowMin ?? '—'}分钟${dirWord} · ${shock.name || '—'} ${Number(shock.deltaPct) >= 0 ? '+' : ''}${fmtNum(shock.deltaPct)}%`;
        const msg = drivers.length > 0 ? `主因：${drivers.join(' / ')}` : '请留意盘面情绪切换';
        showToast(title, msg, true);
        if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
          try { new Notification(title, { body: msg }); } catch { /* ignore */ }
        }
      }
    }
    const secAnomalies = (data?.pulse?.sectorAnomalies || []).filter(a => isFiniteNum(a.deltaPct) && Math.abs(Number(a.deltaPct)) >= 0.65).slice(0, 2);
    for (const a of secAnomalies) {
      const key = `sec:${a.code}:${a.direction}`;
      if (now - (marketRiskCooldown.get(key) || 0) >= cooldown) {
        marketRiskCooldown.set(key, now);
        const dirWord = a.direction === 'up' ? '急拉' : '急跌';
        const dPct = Number(a.deltaPct);
        const dSign = dPct >= 0 ? '+' : '';
        const dayText = isFiniteNum(a.dayPct) ? `${Number(a.dayPct) >= 0 ? '+' : ''}${fmtNum(a.dayPct)}%` : '—';
        const title = `⚡ 板块${a.windowMin ?? '—'}分钟${dirWord} · ${a.name || '—'} ${dSign}${dPct.toFixed(2)}%`;
        const plainMsg = `日内 ${dayText} · 涨 ${a.upCount ?? 0} / 跌 ${a.downCount ?? 0} 家`;
        const toastMsg = `${plainMsg} · 点击查看 ${a.name || '板块'} 分时与成份股 →`;
        showToast(title, toastMsg, true, () => window.openSectorDetail?.(a.code, a.name));
        if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
          try { new Notification(title, { body: plainMsg }); } catch { /* ignore */ }
        }
      }
    }
  }

  function formatWindowLabel(sec) {
    if (!sec || sec < 15) return '采样中';
    if (sec < 60) return `近${sec}秒`;
    const mins = Math.round(sec / 60);
    return `近${mins}分钟`;
  }

  function buildFuturesSparklineSvg(prices, prevSettle, isUp) {
    if (!Array.isArray(prices) || prices.length < 2) return '';
    const w = 140;
    const h = 20;
    const ref = prevSettle > 0 ? prevSettle : prices[0];
    const min = Math.min(...prices, ref);
    const max = Math.max(...prices, ref);
    const span = max - min || 1;
    const pts = prices.map((p, i) => {
      const x = (i / (prices.length - 1)) * w;
      const y = h - 2 - ((p - min) / span) * (h - 4);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(' ');
    const yRef = (h - 2 - ((ref - min) / span) * (h - 4)).toFixed(1);
    const color = isUp ? '#ef4444' : '#10b981';
    return `
      <svg class="index-spark-svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">
        <line x1="0" y1="${yRef}" x2="${w}" y2="${yRef}" stroke="rgba(148,163,184,0.3)" stroke-width="0.8" stroke-dasharray="2,2"/>
        <polyline fill="none" stroke="${color}" stroke-width="1.4" points="${pts}"/>
      </svg>
    `;
  }

  function renderFuturesStrip(indexFutures = []) {
    if (!els.futuresStrip) return;
    if (!Array.isArray(indexFutures) || indexFutures.length === 0) {
      els.futuresStrip.classList.add('hidden');
      return;
    }
    els.futuresStrip.classList.remove('hidden');
    els.futuresStrip.innerHTML = indexFutures.map(f => {
      const chgPct = isFiniteNum(f.changePct) ? Number(f.changePct) : null;
      const chg = isFiniteNum(f.change) ? Number(f.change) : null;
      const cls = chgPct === null ? 'flat' : chgPct > 0 ? 'up' : chgPct < 0 ? 'down' : 'flat';
      const sign = chgPct !== null && chgPct >= 0 ? '+' : '';
      const chgSign = chg !== null && chg >= 0 ? '+' : '';
      const shortName = String(f.name || '').replace('期指', '');
      const basisStr = isFiniteNum(f.basis)
        ? `基差 ${Number(f.basis) >= 0 ? '+' : ''}${fmtNum(f.basis, 1)}`
        : `昨结 ${fmtNum(f.prevSettle, 1)}`;
      const pulse5m = isFiniteNum(f.delta5mPct)
        ? ` <span class="fut-5m-tag ${Number(f.delta5mPct) >= 0 ? 'up-text' : 'down-text'}">5m ${Number(f.delta5mPct) >= 0 ? '+' : ''}${fmtNum(f.delta5mPct)}%</span>`
        : '';
      const sparkSvg = buildFuturesSparklineSvg(f.sparkPrices, f.prevSettle, (chgPct ?? 0) >= 0);
      const changeText = chg !== null || chgPct !== null
        ? `${chg !== null ? `${chgSign}${chg.toFixed(2)}` : '—'} (${chgPct !== null ? `${sign}${chgPct.toFixed(2)}%` : '—'})`
        : '—';
      return `
        <div class="index-card futures-card clickable has-spark" data-futures-code="${esc(f.code)}" data-futures-name="${esc(f.name || f.code)}" title="点击查看 ${esc(f.name || f.code)} 分时与基差走势 · 昨结 ${fmtNum(f.prevSettle)}${isFiniteNum(f.basisPct) ? ` · 贴水 ${fmtNum(f.basisPct)}%` : ''}">
          <div class="index-card-top">
            <div>
              <div class="index-name">${esc(f.code || '—')} <span class="muted">${esc(shortName)}</span>${pulse5m}</div>
              <div class="index-code mono">${basisStr}</div>
            </div>
            <div>
              <div class="index-price mono ${cls}">${fmtNum(f.price)}</div>
              <div class="index-change mono ${cls}">${changeText}</div>
            </div>
          </div>
          ${sparkSvg ? `<div class="index-spark-wrap">${sparkSvg}</div>` : ''}
        </div>
      `;
    }).join('');
  }

  function renderPulseBar(pulse) {
    lastPulseData = pulse;
    if (!els.pulseBar) return;
    const attr = pulse?.shAttribution;
    if (!pulse || !attr) {
      els.pulseBar.classList.add('hidden');
      return;
    }
    els.pulseBar.classList.remove('hidden');
    const hasImpulse = (attr.actualWindowSec || 0) >= 15;
    const effectiveMode = (pulseMode === 'impulse' && hasImpulse) ? 'impulse' : 'day';
    const winLabel = effectiveMode === 'impulse' ? formatWindowLabel(attr.actualWindowSec) : '全天累计';

    const upSectors = effectiveMode === 'impulse' ? (attr.topImpulseUp || []) : (attr.topDayUp || []);
    const dnSectors = effectiveMode === 'impulse' ? (attr.topImpulseDown || []) : (attr.topDayDown || []);
    const etfList = (effectiveMode === 'impulse' && (pulse.windowSec || 0) >= 15)
      ? (pulse.topEtfInflow?.length ? pulse.topEtfInflow : pulse.topEtfSurge || [])
      : (pulse.topEtfDayActive || []);

    const secUpHtml = upSectors.map(s => {
      const rawPct = effectiveMode === 'impulse' ? s.deltaPct : s.dayPct;
      const rawContrib = effectiveMode === 'impulse' ? s.deltaContribPct : s.dayContribPct;
      const pct = isFiniteNum(rawPct) ? Number(rawPct) : null;
      const contrib = isFiniteNum(rawContrib) ? Number(rawContrib) : null;
      const sign = pct !== null && pct >= 0 ? '+' : '';
      const breadthTxt = (s.upCount || s.downCount) ? ` <span class="muted mono" style="font-size:10px;">${s.upCount ?? 0}↑/${s.downCount ?? 0}↓</span>` : '';
      const narrowTag = s.isNarrowSupport ? ` <span class="narrow-tag" title="多数成分股下跌、权重拉升">护盘</span>` : '';
      return `<span class="pulse-chip up" title="沪市权重 ${s.shWeightPct ?? '—'}% · 板块涨跌 ${pct !== null ? `${sign}${pct.toFixed(2)}%` : '—'} · 板块内涨${s.upCount || 0}/跌${s.downCount || 0}">${esc(s.name || '—')} <strong class="mono">${pct !== null ? `${sign}${pct.toFixed(2)}%` : '—'}</strong> <span class="muted mono">(${contrib !== null ? `+${contrib.toFixed(3)}%` : '—'})</span>${breadthTxt}${narrowTag}</span>`;
    }).join('') || '<span class="muted" style="font-size:11px;">暂无明显拉升</span>';

    const secDnHtml = dnSectors.slice(0, 2).map(s => {
      const rawPct = effectiveMode === 'impulse' ? s.deltaPct : s.dayPct;
      const rawContrib = effectiveMode === 'impulse' ? s.deltaContribPct : s.dayContribPct;
      const pct = isFiniteNum(rawPct) ? Number(rawPct) : null;
      const contrib = isFiniteNum(rawContrib) ? Number(rawContrib) : null;
      return `<span class="pulse-chip down" title="沪市权重 ${s.shWeightPct ?? '—'}%">${esc(s.name || '—')} <strong class="mono">${pct !== null ? `${pct.toFixed(2)}%` : '—'}</strong> <span class="muted mono">(${contrib !== null ? `${contrib.toFixed(3)}%` : '—'})</span></span>`;
    }).join('');

    const etfHtml = etfList.map(e => {
      const rawPct = (effectiveMode === 'impulse' && (pulse.windowSec || 0) >= 15) ? e.deltaPct : e.changePct;
      const pct = isFiniteNum(rawPct) ? Number(rawPct) : null;
      const cls = pct === null ? 'flat' : pct >= 0 ? 'up' : 'down';
      const sign = pct !== null && pct >= 0 ? '+' : '';
      const extra = (effectiveMode === 'impulse' && (pulse.windowSec || 0) >= 15)
        ? `${isFiniteNum(e.surgeRatio) && Number(e.surgeRatio) >= 1.2 ? ` · ${fmtNum(e.surgeRatio, 1)}x量` : ''}${isFiniteNum(e.deltaAmountYi) && Number(e.deltaAmountYi) > 0 ? ` · +${fmtNum(e.deltaAmountYi)}亿` : ''}`
        : ` · ${isFiniteNum(e.todayAmountYi) ? `${fmtNum(e.todayAmountYi, 1)}亿` : '—'}`;
      return `<button type="button" class="pulse-chip clickable ${cls}" data-pulse-sym="${esc(e.symbol)}" data-pulse-name="${esc(e.name || '—')}">${esc(e.name || '—')} <strong class="mono">${pct !== null ? `${sign}${pct.toFixed(2)}%` : '—'}</strong><span class="muted mono">${extra}</span></button>`;
    }).join('') || '<span class="muted" style="font-size:11px;">采样中...</span>';

    const shDelta = effectiveMode === 'impulse' && isFiniteNum(attr.shIndexDeltaPct) ? Number(attr.shIndexDeltaPct) : null;
    const shDeltaBadge = shDelta !== null
      ? `<span class="mono ${shDelta >= 0 ? 'up-text' : 'down-text'}" style="font-weight:700;">上证 ${shDelta >= 0 ? '+' : ''}${shDelta.toFixed(3)}%</span>`
      : '';

    const shock = pulse?.marketShock;
    const shockBannerHtml = shock ? (() => {
      const dirWord = shock.direction === 'up' ? '急拉' : '急跌';
      const cls = shock.direction === 'up' ? 'up' : 'down';
      const sign = isFiniteNum(shock.deltaPct) && Number(shock.deltaPct) >= 0 ? '+' : '';
      const drivers = [
        ...(shock.etfDrivers || []).map(x => `${esc(x.name || '—')} ${isFiniteNum(x.deltaPct) && Number(x.deltaPct) >= 0 ? '+' : ''}${fmtNum(x.deltaPct)}%`),
        ...(shock.sectorDrivers || []).map(x => `${esc(x.name || '—')} ${isFiniteNum(x.deltaPct) && Number(x.deltaPct) >= 0 ? '+' : ''}${fmtNum(x.deltaPct)}%`)
      ].slice(0, 4);
      return `
        <div class="market-shock-banner ${cls}">
          <strong>🚨 近${shock.windowMin ?? '—'}分钟 ${esc(shock.name || '—')}${dirWord} ${sign}${fmtNum(shock.deltaPct)}%</strong>
          ${drivers.length ? `<span class="muted">主因：</span><span class="mono">${drivers.join(' · ')}</span>` : ''}
        </div>
      `;
    })() : '';

    const secAnomalies = pulse?.sectorAnomalies || [];
    const anomalyBannerHtml = secAnomalies.length ? `
      <div class="market-shock-banner ${secAnomalies[0].direction === 'up' ? 'up' : 'down'}" style="margin-top:4px;flex-wrap:wrap;gap:6px;">
        <strong>🔥 5分钟板块异动：</strong>
        ${secAnomalies.slice(0, 4).map(a => {
          const dSign = isFiniteNum(a.deltaPct) && Number(a.deltaPct) >= 0 ? '+' : '';
          return `<button type="button" class="pulse-chip clickable ${a.direction === 'up' ? 'up' : 'down'}" data-sec-code="${esc(a.code)}" data-sec-name="${esc(a.name || '—')}">${esc(a.name || '—')} <strong class="mono">${dSign}${fmtNum(a.deltaPct)}%</strong> <span class="muted mono">${a.upCount ?? 0}↑/${a.downCount ?? 0}↓</span></button>`;
        }).join('')}
      </div>
    ` : '';

    els.pulseBar.innerHTML = `
      ${shockBannerHtml}
      ${anomalyBannerHtml}
      <div class="pulse-col">
        <div class="pulse-col-head">
          <span class="pulse-title">⚡ 上证板块归因 <span class="badge badge-info">${winLabel}</span> ${shDeltaBadge}</span>
          <span class="pulse-mode-switch">
            <button type="button" class="chip-btn btn-xs ${effectiveMode === 'impulse' ? 'active' : ''}" data-pulse-mode="impulse" ${hasImpulse ? '' : 'disabled title="等待15秒采样"'}>短时脉冲</button>
            <button type="button" class="chip-btn btn-xs ${effectiveMode === 'day' ? 'active' : ''}" data-pulse-mode="day">全天贡献</button>
          </span>
        </div>
        <div class="pulse-chips-wrap">
          ${secUpHtml}${secDnHtml}
        </div>
      </div>
      <div class="pulse-col pulse-col-right">
        <div class="pulse-col-head">
          <span class="pulse-title">💰 ETF 资金脉冲 <span class="muted" style="font-size:11px;">(${winLabel}放量/领涨)</span></span>
        </div>
        <div class="pulse-chips-wrap">
          ${etfHtml}
        </div>
      </div>
    `;
  }

  function renderActiveViews() {
    updateSortHeaders();
    const broadBase = allItems.filter(it => it.group === 'index' || it.group === 'broad_etf');
    const broadFiltered = broadFilter === 'all' ? broadBase : broadBase.filter(it => it.group === broadFilter);
    const broadSorted = sortItems(broadFiltered, sortKey, sortDir);

    const sectorSorted = sortItems(allItems.filter(it => it.group === 'sector_etf'), sortKey, sortDir);

    renderRows(els.broadTbody, broadSorted);
    renderRows(els.sectorTbody, sectorSorted);
    renderSummary(els.summary, activeSubTab === 'broad' ? broadSorted : sectorSorted);
  }

  async function loadEtfVolume() {
    if (els.btnRefresh) els.btnRefresh.disabled = true;
    try {
      const res = await fetch(`/api/etf/volume-monitor?sectorRankBy=${encodeURIComponent(sectorRankBy)}&_t=${Date.now()}`, { cache: 'no-store' });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      if (!data || typeof data !== 'object') throw new Error('响应格式异常');
      allItems = Array.isArray(data.items) ? data.items : [];

      const timeStr = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      lastSuccessTimeStr = timeStr;
      const sess = data.session?.sessionLabel || '';
      if (els.meta) {
        els.meta.textContent = `状态：${sess || '—'} · 数据源：${data.source || '—'} · 更新于 ${timeStr}`;
      }
      renderMarketTotal(data.marketTotal, data.limitUpSummary);
      renderFuturesStrip(data.indexFutures);
      renderPulseBar(data.pulse);
      renderActiveViews();
      checkMarketRiskSentinel(data);

      const etfSources = [data.source, data.sectorSource].filter(Boolean);
      window.__updateFeedHealth?.('etf', {
        label: '两市量能与ETF',
        sources: [...new Set(etfSources)],
        level: data.source === 'sim' ? 'error' : (data.marketTotal?.breadth ? 'ok' : 'warn'),
        detail: data.marketTotal?.breadth ? `全A ${data.marketTotal.breadth.total}只` : '广度缺失'
      });
      window.__updateFeedHealth?.('futures', {
        label: '国内股指期货',
        source: data.indexFutures?.length ? 'sina' : 'error',
        level: data.indexFutures?.length ? 'ok' : 'error',
        detail: data.indexFutures?.length ? `${data.indexFutures.length}主力` : '无数据'
      });
    } catch (err) {
      const errMsg = err?.message || '请求失败';
      const lastOkNote = lastSuccessTimeStr ? `（上次成功 ${lastSuccessTimeStr}）` : '';
      if (els.meta) {
        els.meta.textContent = `加载失败：${errMsg}${lastOkNote}`;
      }
      if (allItems.length === 0) {
        const errRow = `<tr><td colspan="7" class="muted" style="text-align:center;padding:18px;">加载失败：${esc(errMsg)}${esc(lastOkNote)}</td></tr>`;
        if (els.broadTbody) els.broadTbody.innerHTML = errRow;
        if (els.sectorTbody) els.sectorTbody.innerHTML = errRow;
      }
      window.__updateFeedHealth?.('etf', { label: '两市量能与ETF', source: 'error', level: 'error', detail: `${errMsg}${lastOkNote}` });
      showToast('加载指数/ETF量能失败', `${errMsg}${lastOkNote}`, true);
    } finally {
      if (els.btnRefresh) els.btnRefresh.disabled = false;
    }
  }

  function applyAutoRefresh() {
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
    const sec = Number(els.refreshInterval?.value ?? 15);
    if (sec > 0) {
      refreshTimer = setInterval(() => {
        if (!document.hidden) {
          loadEtfVolume();
        }
      }, sec * 1000);
    }
  }

  els.subtabPills?.addEventListener('click', e => {
    const btn = e.target.closest('[data-etf-subtab]');
    if (!btn) return;
    activeSubTab = btn.dataset.etfSubtab;
    els.subtabPills.querySelectorAll('.chip-btn').forEach(b => b.classList.toggle('active', b === btn));
    els.paneBroad?.classList.toggle('hidden', activeSubTab !== 'broad');
    els.paneSector?.classList.toggle('hidden', activeSubTab !== 'sector');
    renderActiveViews();
  });

  els.broadPills?.addEventListener('click', e => {
    const btn = e.target.closest('[data-group]');
    if (!btn) return;
    broadFilter = btn.dataset.group;
    els.broadPills.querySelectorAll('.chip-btn').forEach(b => b.classList.toggle('active', b === btn));
    renderActiveViews();
  });

  els.sectorRankPills?.addEventListener('click', e => {
    const btn = e.target.closest('[data-rank]');
    if (!btn) return;
    sectorRankBy = btn.dataset.rank;
    els.sectorRankPills.querySelectorAll('.chip-btn').forEach(b => b.classList.toggle('active', b === btn));
    loadEtfVolume();
  });

  els.sortSelect?.addEventListener('change', () => {
    const val = els.sortSelect.value;
    if (val === 'pace_desc') { sortKey = 'paceRatio'; sortDir = 'desc'; }
    else if (val === 'pace_asc') { sortKey = 'paceRatio'; sortDir = 'asc'; }
    else if (val === 'amt_desc') { sortKey = 'todayAmountYi'; sortDir = 'desc'; }
    else if (val === 'pct_desc') { sortKey = 'changePct'; sortDir = 'desc'; }
    renderActiveViews();
  });

  els.tabRoot?.querySelectorAll('.sortable-th').forEach(th => {
    th.addEventListener('click', () => {
      const key = th.dataset.sort;
      if (!key) return;
      if (sortKey === key) {
        sortDir = sortDir === 'desc' ? 'asc' : 'desc';
      } else {
        sortKey = key;
        sortDir = 'desc';
      }
      renderActiveViews();
    });
  });
  els.btnRefresh?.addEventListener('click', loadEtfVolume);
  els.refreshInterval?.addEventListener('change', applyAutoRefresh);

  const handleRowClick = (e, subsetFilter) => {
    const row = e.target.closest('.etfvol-row, .etfvol-kline-btn');
    if (!row) return;
    const navList = allItems.filter(subsetFilter).map(it => ({
      symbol: it.symbol,
      code: it.code,
      name: it.name,
      changePct: it.changePct,
      period: '15'
    }));
    openKlineModal(row.dataset.symbol, row.dataset.name, '15', navList);
  };

  els.broadTbody?.addEventListener('click', e => handleRowClick(e, it => it.group !== 'sector_etf'));
  els.sectorTbody?.addEventListener('click', e => handleRowClick(e, it => it.group === 'sector_etf'));

  async function openFuturesModal(code, name) {
    let modal = document.getElementById('futures-chart-modal');
    if (!modal) {
      modal = document.createElement('div');
      modal.id = 'futures-chart-modal';
      modal.className = 'modal-backdrop hidden';
      modal.innerHTML = `
        <div class="modal-card modal-lg">
          <div class="modal-header">
            <h3 id="futures-modal-title">期指分时与基差走势</h3>
            <button type="button" class="icon-btn" id="btn-close-futures-modal">✕</button>
          </div>
          <div id="futures-modal-body" style="padding:14px;"></div>
        </div>
      `;
      document.body.appendChild(modal);
      modal.addEventListener('click', e => {
        if (e.target === modal || e.target.closest('#btn-close-futures-modal')) {
          modal.classList.add('hidden');
        }
      });
    }
    const titleEl = document.getElementById('futures-modal-title');
    const bodyEl = document.getElementById('futures-modal-body');
    titleEl.textContent = `${name} (${code}) · 盘中分时与基差走势`;
    bodyEl.innerHTML = '<div class="muted">正在加载分时轨迹...</div>';
    modal.classList.remove('hidden');
    try {
      const res = await fetch(`/api/futures/${encodeURIComponent(code)}/intraday`);
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      const pts = Array.isArray(data?.points) ? data.points.filter(p => isFiniteNum(p?.price)) : [];
      if (pts.length < 2) {
        bodyEl.innerHTML = '<div class="empty-state">盘中采样点尚不足 2 个（每 10~15 秒自动采集一次，稍等片刻即可显示分时与基差曲线）</div>';
        return;
      }
      const renderCurve = (vals, color, label, unit = '') => {
        const w = 680;
        const h = 135;
        const min = Math.min(...vals);
        const max = Math.max(...vals);
        const span = max - min || 1;
        const line = vals.map((v, i) => {
          const x = 10 + (i / (vals.length - 1)) * (w - 20);
          const y = h - 16 - ((v - min) / span) * (h - 32);
          return `${x.toFixed(1)},${y.toFixed(1)}`;
        }).join(' ');
        const lastV = vals[vals.length - 1];
        return `
          <div style="margin-bottom:12px;">
            <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:4px;">
              <strong>${esc(label)}</strong>
              <span class="mono">最新: <strong>${fmtNum(lastV)}${esc(unit)}</strong> (区间 ${fmtNum(min)} ~ ${fmtNum(max)})</span>
            </div>
            <svg viewBox="0 0 ${w} ${h}" width="100%" height="135" style="background:rgba(15,23,42,0.6);border:1px solid var(--border);border-radius:8px;">
              <polyline fill="none" stroke="${color}" stroke-width="2" points="${line}"/>
              <text x="10" y="${h - 4}" fill="#94a3b8" font-size="10">${esc(pts[0]?.t || '—')}</text>
              <text x="${w - 42}" y="${h - 4}" fill="#94a3b8" font-size="10">${esc(pts[pts.length - 1]?.t || '—')}</text>
            </svg>
          </div>
        `;
      };
      const prices = pts.map(p => Number(p.price));
      const basisVals = pts.map(p => p.basis).filter(isFiniteNum).map(Number);
      const lastPct = isFiniteNum(pts[pts.length - 1].changePct) ? Number(pts[pts.length - 1].changePct) : 0;
      const pColor = lastPct >= 0 ? '#ef4444' : '#10b981';
      bodyEl.innerHTML =
        renderCurve(prices, pColor, `${name || code} 盘中点位`) +
        (basisVals.length >= 2 ? renderCurve(basisVals, '#f59e0b', '期现基差（期货 - 现货）') : '<div class="muted" style="font-size:12px;">暂无基差历史点</div>');
    } catch (err) {
      bodyEl.innerHTML = `<div class="empty-state">加载失败: ${esc(err?.message || '请求异常')}</div>`;
    }
  }

  els.futuresStrip?.addEventListener('click', e => {
    const card = e.target.closest('.futures-card[data-futures-code]');
    if (card) openFuturesModal(card.dataset.futuresCode, card.dataset.futuresName);
  });

  els.marketTotalBar?.addEventListener('click', e => {
    if (e.target.closest('#btn-jump-limitup')) {
      document.querySelector('.tab-btn[data-tab="limitup"]')?.click();
    }
  });

  els.pulseBar?.addEventListener('click', e => {
    const modeBtn = e.target.closest('[data-pulse-mode]');
    if (modeBtn && !modeBtn.disabled) {
      pulseMode = modeBtn.dataset.pulseMode;
      renderPulseBar(lastPulseData);
      return;
    }
    const chip = e.target.closest('[data-pulse-sym]');
    if (chip && openKlineModal) {
      openKlineModal(chip.dataset.pulseSym, chip.dataset.pulseName, '15', []);
      return;
    }
    const secChip = e.target.closest('[data-sec-code]');
    if (secChip) {
      window.openSectorDetail?.(secChip.dataset.secCode, secChip.dataset.secName);
    }
  });

  document.querySelector('.tab-btn[data-tab="etfvol"]')?.addEventListener('click', () => {
    loadEtfVolume();
  });

  applyAutoRefresh();
  loadEtfVolume();
}
