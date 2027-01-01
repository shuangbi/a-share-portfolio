/**
 * Sector Heatmap & Constituent Drill-down UI module.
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

function tileBgColor(pct) {
  const v = Number(pct) || 0;
  // Futu NiuNiu -3% .. 0% .. +3% color scale
  if (v >= 3.0) return '#e11d48';
  if (v >= 2.0) return '#be123c';
  if (v >= 1.0) return '#991b1b';
  if (v > 0.05) return '#5f1d24';
  if (v <= -3.0) return '#059669';
  if (v <= -2.0) return '#047857';
  if (v <= -1.0) return '#065f46';
  if (v < -0.05) return '#153e35';
  return '#2d3748';
}

/**
 * Squarified Treemap layout (Bruls, Huizing, van Wijk).
 * Returns each item with percentage coordinates { x, y, w, h } in [0..100].
 */
function computeSquarifiedTreemap(items, containerW = 900, containerH = 460) {
  const totalArea = containerW * containerH;
  const weights = items.map(it => Math.max(10, Number(it.marketCapYi) || 100));
  const sumWeight = weights.reduce((s, w) => s + w, 0) || 1;

  const nodes = items.map((item, idx) => ({
    item,
    area: (weights[idx] / sumWeight) * totalArea
  })).sort((a, b) => b.area - a.area);

  const rects = [];

  function worstAspect(row, sideLen) {
    if (row.length === 0) return Infinity;
    let sum = 0;
    let maxA = 0;
    let minA = Infinity;
    for (const r of row) {
      sum += r.area;
      if (r.area > maxA) maxA = r.area;
      if (r.area < minA) minA = r.area;
    }
    const s2 = sideLen * sideLen;
    return Math.max((s2 * maxA) / (sum * sum), (sum * sum) / (s2 * minA));
  }

  function layoutRow(row, x, y, w, h) {
    const rowSum = row.reduce((s, r) => s + r.area, 0);
    if (w >= h) {
      const rowW = rowSum / h;
      let curY = y;
      for (const r of row) {
        const rh = r.area / rowW;
        rects.push({
          item: r.item,
          x: (x / containerW) * 100,
          y: (curY / containerH) * 100,
          w: (rowW / containerW) * 100,
          h: (rh / containerH) * 100
        });
        curY += rh;
      }
      return { x: x + rowW, y, w: w - rowW, h };
    } else {
      const rowH = rowSum / w;
      let curX = x;
      for (const r of row) {
        const rw = r.area / rowH;
        rects.push({
          item: r.item,
          x: (curX / containerW) * 100,
          y: (y / containerH) * 100,
          w: (rw / containerW) * 100,
          h: (rowH / containerH) * 100
        });
        curX += rw;
      }
      return { x, y: y + rowH, w, h: h - rowH };
    }
  }

  let rem = [...nodes];
  let row = [];
  let box = { x: 0, y: 0, w: containerW, h: containerH };

  while (rem.length > 0) {
    const next = rem[0];
    const side = Math.min(box.w, box.h);
    const curWorst = worstAspect(row, side);
    const nextWorst = worstAspect([...row, next], side);
    if (row.length === 0 || nextWorst <= curWorst) {
      row.push(next);
      rem.shift();
    } else {
      box = layoutRow(row, box.x, box.y, box.w, box.h);
      row = [];
    }
  }
  if (row.length > 0) {
    layoutRow(row, box.x, box.y, box.w, box.h);
  }
  return rects;
}

function renderSectorIntradaySvg(container, data) {
  const points = Array.isArray(data?.points) ? data.points.filter(p => isFiniteNum(p?.price)) : [];
  if (points.length < 2) {
    container.innerHTML = '<div class="empty-state">暂无该板块分时数据</div>';
    return;
  }

  const w = 520;
  const h = 185;
  const padL = 10;
  const padR = 46;
  const padT = 14;
  const padB = 20;

  const prices = points.map(p => Number(p.price));
  const prevClose = isFiniteNum(data.prevClose) ? Number(data.prevClose) : prices[0];
  const minP = Math.min(...prices, prevClose);
  const maxP = Math.max(...prices, prevClose);
  const span = maxP - minP || 1;

  const toX = i => padL + (i / (points.length - 1)) * (w - padL - padR);
  const toY = p => padT + ((maxP - p) / span) * (h - padT - padB);

  const linePts = points.map((p, i) => `${toX(i).toFixed(1)},${toY(Number(p.price)).toFixed(1)}`).join(' ');
  const avgPts = points.map((p, i) => `${toX(i).toFixed(1)},${toY(isFiniteNum(p.avgPrice) ? Number(p.avgPrice) : Number(p.price)).toFixed(1)}`).join(' ');
  const yRef = toY(prevClose);
  const lastPct = isFiniteNum(points[points.length - 1].changePct) ? Number(points[points.length - 1].changePct) : 0;
  const stroke = lastPct >= 0 ? 'var(--up)' : 'var(--down)';

  container.innerHTML = `
    <svg viewBox="0 0 ${w} ${h}" width="100%" height="185">
      <line x1="${padL}" y1="${yRef}" x2="${w - padR}" y2="${yRef}" stroke="rgba(148,163,184,0.35)" stroke-dasharray="4,3"/>
      <text x="${w - padR + 4}" y="${yRef + 4}" fill="#94a3b8" font-size="10" class="mono">${fmtNum(prevClose, 1)}</text>
      <polyline fill="none" stroke="#f59e0b" stroke-width="1.2" stroke-dasharray="3,3" points="${avgPts}"/>
      <polyline fill="none" stroke="${stroke}" stroke-width="1.8" points="${linePts}"/>
      <text x="${padL}" y="${h - 4}" fill="#94a3b8" font-size="10">${esc(String(points[0]?.t || '').slice(-5) || '—')}</text>
      <text x="${w - padR - 34}" y="${h - 4}" fill="#94a3b8" font-size="10">${esc(String(points[points.length - 1]?.t || '').slice(-5) || '—')}</text>
    </svg>
  `;
}

export function initSectorHeatmap({ showToast, addToWatchlist, openKlineModal }) {
  let selectedCode = null;
  let selectedName = null;
  let refreshTimer = null;
  let hasLoadedOnce = false;
  let lastSuccessTimeStr = '';
  let lastDetailOkStr = '';

  const els = {
    grid: document.getElementById('heatmap-grid'),
    statusMeta: document.getElementById('heatmap-status-meta'),
    minCap: document.getElementById('heatmap-min-cap'),
    refreshInterval: document.getElementById('heatmap-refresh-interval'),
    btnRefresh: document.getElementById('btn-refresh-heatmap'),
    detailPanel: document.getElementById('heatmap-detail-panel'),
    sectorTitle: document.getElementById('heatmap-sector-title'),
    sectorMeta: document.getElementById('heatmap-sector-meta'),
    intradayChart: document.getElementById('heatmap-intraday-chart'),
    stocksTbody: document.getElementById('heatmap-stocks-tbody')
  };

  async function loadHeatmap() {
    const minCap = Number(els.minCap?.value) || 0;
    els.btnRefresh.disabled = true;
    try {
      const res = await fetch(`/api/sectors/heatmap?minCapYi=${encodeURIComponent(minCap)}&_t=${Date.now()}`, {
        cache: 'no-store'
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      if (!data || typeof data !== 'object') throw new Error('响应格式异常');
      const sectors = Array.isArray(data.sectors) ? data.sectors : [];

      const srcLabel = data.source === 'shenwan_tencent'
        ? '申万一/二级市值加权(腾讯实时)'
        : data.source === 'eastmoney'
          ? '东方财富直连'
          : data.source === 'sina'
            ? '新浪财经直连'
            : data.source === 'python_tdx'
              ? 'Python TDX'
              : data.source === 'no_data'
                ? 'no_data'
                : (data.source || 'no_data');
      const timeStr = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      hasLoadedOnce = true;
      lastSuccessTimeStr = timeStr;
      els.statusMeta.textContent = `数据源：${srcLabel} · 展示 ${sectors.length} / 共 ${data.totalCount ?? sectors.length} 个行业板块 · 更新于 ${timeStr}`;

      if (!sectors.length) {
        els.grid.innerHTML = `<div class="empty-state">${data.source === 'no_data' ? '暂无可用板块数据 (no_data)' : '暂无满足市值条件的板块'}</div>`;
        return;
      }

      const boxW = els.grid.clientWidth || 900;
      const boxH = 520;
      const groups = Array.isArray(data.groups) && data.groups.length > 0 ? data.groups : null;

      const renderTileHtml = (s, x, y, w, h, pxW, pxH) => {
        const pct = isFiniteNum(s.changePct) ? Number(s.changePct) : null;
        const sign = pct !== null && pct >= 0 ? '+' : '';
        const pctText = pct !== null ? `${sign}${pct.toFixed(2)}%` : '—';
        const active = selectedCode === s.code ? 'active' : '';
        const isTooSmall = pxW < 40 || pxH < 20;
        const isInline = !isTooSmall && pxH < 38 && pxW >= 64;
        const isLarge = pxW >= 120 && pxH >= 86;
        const isTiny = !isInline && (pxW < 82 || pxH < 54);
        const sizeCls = isTooSmall
          ? 'tile-hide'
          : isInline
            ? 'tile-inline'
            : isLarge
              ? 'tile-lg'
              : isTiny
                ? 'tile-xs'
                : 'tile-md';
        const capInfo = s.marketCapYi != null ? `总市值 ${s.marketCapYi}亿` : '';
        const tip = `${s.name || '—'} (${pctText}) · ${capInfo}${s.leaderName ? ` · 领涨 ${s.leaderName}` : ''}`;
        return `
          <div class="heatmap-tile ${active} ${sizeCls}"
               data-code="${esc(s.code)}"
               data-name="${esc(s.name || '—')}"
               title="${esc(tip)}"
               style="left:${x.toFixed(3)}%;top:${y.toFixed(3)}%;width:${w.toFixed(3)}%;height:${h.toFixed(3)}%;background:${tileBgColor(pct ?? 0)};">
            ${isTooSmall ? '' : `
              <div class="heatmap-tile-name">${esc(s.name || '—')}</div>
              <div class="heatmap-tile-pct mono">${pctText}</div>
              ${isLarge ? `<div class="heatmap-tile-sub">${s.leaderName ? `领涨 ${esc(s.leaderName)}` : `${s.marketCapYi ?? '—'}亿`}</div>` : ''}
            `}
          </div>
        `;
      };

      if (groups) {
        const groupRects = computeSquarifiedTreemap(groups, boxW, boxH);
        els.grid.innerHTML = groupRects.map(({ item: g, x, y, w, h }) => {
          const gPxW = (w / 100) * boxW;
          const gPxH = (h / 100) * boxH;
          const isSingleSmall = (g.children?.length || 0) <= 1 && gPxH < 92;
          const showHeader = !isSingleSmall && gPxW >= 62 && gPxH >= 44;
          const headerPx = showHeader ? 19 : 0;
          const innerPxH = Math.max(20, gPxH - headerPx);
          const childRects = computeSquarifiedTreemap(g.children || [], gPxW, innerPxH);
          const gPct = isFiniteNum(g.changePct) ? Number(g.changePct) : null;
          const gSign = gPct !== null && gPct >= 0 ? '+' : '';
          const gCls = gPct === null ? 'muted' : gPct > 0 ? 'up-text' : gPct < 0 ? 'down-text' : 'muted';
          const childrenHtml = childRects.map(({ item: s, x: cx, y: cy, w: cw, h: ch }) =>
            renderTileHtml(s, cx, cy, cw, ch, (cw / 100) * gPxW, (ch / 100) * innerPxH)
          ).join('');
          return `
            <div class="heatmap-group-box" style="left:${x.toFixed(3)}%;top:${y.toFixed(3)}%;width:${w.toFixed(3)}%;height:${h.toFixed(3)}%;">
              ${showHeader ? `
                <div class="heatmap-group-head">
                  <span class="heatmap-group-title">${esc(g.name || '—')}</span>
                  <span class="mono ${gCls}">${gPct !== null ? `${gSign}${gPct.toFixed(2)}%` : '—'}</span>
                </div>
              ` : ''}
              <div class="heatmap-group-body" style="height:${showHeader ? 'calc(100% - 19px)' : '100%'};">
                ${childrenHtml}
              </div>
            </div>
          `;
        }).join('');
      } else {
        const rects = computeSquarifiedTreemap(sectors, boxW, boxH);
        els.grid.innerHTML = rects.map(({ item: s, x, y, w, h }) =>
          renderTileHtml(s, x, y, w, h, (w / 100) * boxW, (h / 100) * boxH)
        ).join('');
      }

      if (selectedCode && selectedName && els.detailPanel && !els.detailPanel.classList.contains('hidden')) {
        loadSectorDetail(selectedCode, selectedName, true);
      }
    } catch (err) {
      const msg = err?.message || '请求失败';
      const lastOkNote = lastSuccessTimeStr ? `（上次成功 ${lastSuccessTimeStr}）` : '';
      if (els.statusMeta) {
        els.statusMeta.textContent = `加载板块失败：${msg}${lastOkNote}`;
      }
      if (!hasLoadedOnce && els.grid) {
        els.grid.innerHTML = `<div class="empty-state">加载板块失败：${esc(msg)}${esc(lastOkNote)}</div>`;
      }
      showToast('加载板块失败', `${msg}${lastOkNote}`, true);
    } finally {
      els.btnRefresh.disabled = false;
    }
  }

  async function loadSectorDetail(code, name, silent = false) {
    selectedCode = code;
    selectedName = name;
    document.querySelectorAll('.heatmap-tile').forEach(el => {
      el.classList.toggle('active', el.dataset.code === code);
    });

    els.detailPanel.classList.remove('hidden');
    els.sectorTitle.textContent = `${name} (${code}) · 板块分时`;
    if (!silent) {
      els.sectorMeta.textContent = '加载中...';
      els.stocksTbody.innerHTML = '<tr><td colspan="5" class="muted">正在加载成份股...</td></tr>';
    }

    try {
      const [intradayRes, stocksRes] = await Promise.all([
        fetch(`/api/sectors/${encodeURIComponent(code)}/intraday`),
        fetch(`/api/sectors/${encodeURIComponent(code)}/stocks?name=${encodeURIComponent(name)}`)
      ]);
      const intraday = await intradayRes.json().catch(() => null);
      const stocksData = await stocksRes.json().catch(() => null);
      if (!intradayRes.ok) throw new Error(intraday?.error || `板块分时 HTTP ${intradayRes.status}`);
      if (!stocksRes.ok) throw new Error(stocksData?.error || `成份股 HTTP ${stocksRes.status}`);

      lastDetailOkStr = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      const intradaySrcLabel = intraday?.source === 'eastmoney'
        ? '东方财富'
        : intraday?.source === 'shenwan_weighted'
          ? '申万成分加权分时'
          : intraday?.source === 'no_data'
            ? 'no_data'
            : (intraday?.source || 'no_data');
      const stocksSrcLabel = stocksData?.source === 'no_data' ? ' · 成分 no_data' : '';
      els.sectorMeta.textContent = `数据源：${intradaySrcLabel}${stocksSrcLabel}`;
      renderSectorIntradaySvg(els.intradayChart, intraday);

      const stocks = Array.isArray(stocksData?.stocks) ? stocksData.stocks : [];
      lastSectorStocks = stocks;
      lastSectorStocksSource = stocksData?.source || '';
      renderSectorStocksTable();
    } catch (err) {
      const msg = err?.message || '请求失败';
      const lastOkNote = lastDetailOkStr ? `（上次成功 ${lastDetailOkStr}）` : '';
      els.sectorMeta.textContent = `加载失败：${msg}${lastOkNote}`;
      if (!silent) {
        els.intradayChart.innerHTML = `<div class="empty-state">板块分时加载失败：${esc(msg)}${esc(lastOkNote)}</div>`;
        els.stocksTbody.innerHTML = `<tr><td colspan="5" class="empty-state">成份股加载失败：${esc(msg)}${esc(lastOkNote)}</td></tr>`;
      }
      showToast('钻取板块失败', `${msg}${lastOkNote}`, true);
    }
  }

  let lastSectorStocks = [];
  let lastSectorStocksSource = '';
  let hmSort = { key: 'changePct', dir: 'desc' };

  function renderSectorStocksTable() {
    const mult = hmSort.dir === 'asc' ? 1 : -1;
    const sorted = [...lastSectorStocks].sort((a, b) => {
      const pick = it => {
        const raw = hmSort.key === 'price' ? it.price : hmSort.key === 'turnoverPct' ? it.turnoverPct : it.changePct;
        return isFiniteNum(raw) ? Number(raw) : -Infinity;
      };
      return (pick(a) - pick(b)) * mult;
    });
    document.querySelectorAll('#heatmap-stocks-table th.sortable').forEach(th => {
      const isAct = th.dataset.hmSort === hmSort.key;
      th.classList.toggle('active-sort', isAct);
      const ind = th.querySelector('.sort-ind');
      if (ind) ind.textContent = isAct ? (hmSort.dir === 'asc' ? '▲' : '▼') : '';
    });
    if (!sorted.length) {
      els.stocksTbody.innerHTML = `<tr><td colspan="5" class="empty-state">${lastSectorStocksSource === 'no_data' ? '暂无成份股数据 (no_data)' : '暂无成份股数据'}</td></tr>`;
      return;
    }
    els.stocksTbody.innerHTML = sorted.map(st => {
      const pct = isFiniteNum(st.changePct) ? Number(st.changePct) : null;
      const cls = pct === null ? 'flat' : pct > 0 ? 'up' : pct < 0 ? 'down' : 'flat';
      const sign = pct !== null && pct >= 0 ? '+' : '';
      return `
        <tr>
          <td>
            <div class="stock-cell stock-link" data-kline-symbol="${esc(st.symbol)}" data-kline-name="${esc(st.name || '—')}" title="点击查看行情与K线">
              <span><strong>${esc(st.name || '—')}</strong></span>
              <span class="muted mono">${esc(st.code || '—')} · ${esc(st.board || '—')}</span>
            </div>
          </td>
          <td class="num mono ${cls}">${fmtNum(st.price)}</td>
          <td class="num mono ${cls}">${pct !== null ? `${sign}${pct.toFixed(2)}%` : '—'}</td>
          <td class="num mono muted">${isFiniteNum(st.turnoverPct) ? `${fmtNum(st.turnoverPct)}%` : '—'}</td>
          <td class="actions-col">
            <button class="btn btn-ghost btn-xs hm-add-watch" data-symbol="${esc(st.symbol)}" data-name="${esc(st.name || '—')}">+自选</button>
            <button class="btn btn-ghost btn-xs hm-open-kline" data-symbol="${esc(st.symbol)}">K线</button>
          </td>
        </tr>
      `;
    }).join('');
  }

  function applyRefreshInterval() {
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
    const sec = Number(els.refreshInterval?.value ?? 30);
    try {
      localStorage.setItem('ashare_heatmap_refresh_sec', String(sec));
    } catch {
      // ignore
    }
    if (sec > 0) {
      refreshTimer = setInterval(() => {
        if (document.getElementById('tab-heatmap')?.classList.contains('active')) {
          loadHeatmap();
        }
      }, sec * 1000);
    }
  }

  try {
    const savedSec = localStorage.getItem('ashare_heatmap_refresh_sec');
    if (savedSec !== null && els.refreshInterval) {
      els.refreshInterval.value = savedSec;
    }
  } catch {
    // ignore
  }
  applyRefreshInterval();

  els.btnRefresh?.addEventListener('click', loadHeatmap);
  els.minCap?.addEventListener('change', loadHeatmap);
  els.refreshInterval?.addEventListener('change', () => {
    applyRefreshInterval();
    const sec = Number(els.refreshInterval.value);
    showToast('热力图自动刷新', sec > 0 ? `已设为每 ${sec} 秒自动刷新` : '已关闭自动刷新', false);
  });

  els.grid?.addEventListener('click', e => {
    const tile = e.target.closest('.heatmap-tile');
    if (tile) loadSectorDetail(tile.dataset.code, tile.dataset.name);
  });

  els.stocksTbody?.addEventListener('click', e => {
    const addBtn = e.target.closest('.hm-add-watch');
    if (addBtn) return addToWatchlist(addBtn.dataset.symbol, addBtn.dataset.name);
    const klineBtn = e.target.closest('.hm-open-kline');
    if (klineBtn) return openKlineModal(klineBtn.dataset.symbol);
  });

  document.querySelector('#heatmap-stocks-table thead')?.addEventListener('click', e => {
    const th = e.target.closest('th.sortable[data-hm-sort]');
    if (!th) return;
    const k = th.dataset.hmSort;
    if (hmSort.key === k) {
      hmSort.dir = hmSort.dir === 'desc' ? 'asc' : 'desc';
    } else {
      hmSort = { key: k, dir: 'desc' };
    }
    renderSectorStocksTable();
  });

  // Refresh immediately whenever the heatmap tab is opened
  document.querySelector('.tab-btn[data-tab="heatmap"]')?.addEventListener('click', () => {
    requestAnimationFrame(() => loadHeatmap());
  });

  window.openSectorDetail = async (code, name) => {
    const tabBtn = document.querySelector('.tab-btn[data-tab="heatmap"]');
    if (tabBtn && !tabBtn.classList.contains('active')) {
      tabBtn.click();
    }
    await loadSectorDetail(code, name || code);
    els.detailPanel?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
}
