/**
 * Intraday VWAP + RSI5/RSI14 B/S Strategy Chart & Per-Stock Parameter Manager.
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

function renderStrategyChartSvg(container, data) {
  const items = Array.isArray(data?.items) ? data.items.filter(it => isFiniteNum(it?.close)) : [];
  if (items.length < 2) {
    container.innerHTML = '<div class="empty-state">暂无分时指标数据</div>';
    return;
  }

  const w = 780;
  const hTop = 185;
  const hBot = 95;
  const totalH = hTop + hBot + 16;
  const padL = 12;
  const padR = 54;
  const padT = 16;

  const prices = items.flatMap(it => [Number(it.close), isFiniteNum(it.avgPrice) ? Number(it.avgPrice) : Number(it.close)]);
  if (isFiniteNum(data.prevClose)) prices.push(Number(data.prevClose));
  const maxP = Math.max(...prices);
  const minP = Math.min(...prices);
  const span = maxP - minP || 1;

  const toX = i => padL + (i / (items.length - 1)) * (w - padL - padR);
  const toYTop = p => padT + ((maxP - p) / span) * (hTop - padT - 14);
  const rsiTop = hTop + 16;
  const toYRsi = r => rsiTop + ((100 - Math.max(0, Math.min(100, r))) / 100) * (hBot - 16);

  let svg = `<svg viewBox="0 0 ${w} ${totalH}" width="100%" height="${totalH}">`;

  // Price grid
  for (let g = 0; g <= 3; g++) {
    const p = minP + (span * g) / 3;
    const y = toYTop(p);
    svg += `<line x1="${padL}" y1="${y}" x2="${w - padR}" y2="${y}" stroke="rgba(148,163,184,0.12)" stroke-dasharray="3,3"/>`;
    svg += `<text x="${w - padR + 5}" y="${y + 4}" fill="#94a3b8" font-size="10" class="mono">${fmtNum(p)}</text>`;
  }

  if (isFiniteNum(data.prevClose)) {
    const yRef = toYTop(Number(data.prevClose));
    svg += `<line x1="${padL}" y1="${yRef}" x2="${w - padR}" y2="${yRef}" stroke="rgba(148,163,184,0.4)" stroke-dasharray="4,4"/>`;
  }

  const pricePts = items.map((it, i) => `${toX(i).toFixed(1)},${toYTop(Number(it.close)).toFixed(1)}`).join(' ');
  const vwapPts = items.map((it, i) => `${toX(i).toFixed(1)},${toYTop(isFiniteNum(it.avgPrice) ? Number(it.avgPrice) : Number(it.close)).toFixed(1)}`).join(' ');
  svg += `<polyline fill="none" stroke="#f59e0b" stroke-width="1.3" stroke-dasharray="4,3" points="${vwapPts}"/>`;
  svg += `<polyline fill="none" stroke="#3b82f6" stroke-width="1.9" points="${pricePts}"/>`;

  // B / S signal markers
  for (const sig of (Array.isArray(data.signals) ? data.signals : [])) {
    if (!isFiniteNum(sig?.index) || !isFiniteNum(sig?.price)) continue;
    const x = toX(Number(sig.index));
    const y = toYTop(Number(sig.price));
    const isBuy = sig.type === 'BUY';
    const cy = isBuy ? y + 12 : y - 12;
    const bg = isBuy ? '#ef4444' : '#10b981';
    svg += `<circle cx="${x}" cy="${cy}" r="7.5" fill="${bg}"><title>${esc(sig.reason || '')}</title></circle>`;
    svg += `<text x="${x}" y="${cy + 3.5}" text-anchor="middle" fill="#fff" font-size="9" font-weight="700">${esc(sig.text || (isBuy ? 'B' : 'S'))}</text>`;
  }

  // RSI sub-panel
  const params = data.appliedParams || {};
  const yRsiLow = toYRsi(params.rsi5Lower ?? 30);
  const yRsiHigh = toYRsi(params.rsi5Upper ?? 70);
  svg += `<line x1="${padL}" y1="${rsiTop}" x2="${w - padR}" y2="${rsiTop}" stroke="rgba(148,163,184,0.2)"/>`;
  svg += `<line x1="${padL}" y1="${yRsiLow}" x2="${w - padR}" y2="${yRsiLow}" stroke="rgba(239,68,68,0.35)" stroke-dasharray="3,3"/>`;
  svg += `<line x1="${padL}" y1="${yRsiHigh}" x2="${w - padR}" y2="${yRsiHigh}" stroke="rgba(16,185,129,0.35)" stroke-dasharray="3,3"/>`;
  svg += `<text x="${w - padR + 5}" y="${yRsiHigh + 3}" fill="#10b981" font-size="9" class="mono">${params.rsi5Upper ?? 70}</text>`;
  svg += `<text x="${w - padR + 5}" y="${yRsiLow + 3}" fill="#ef4444" font-size="9" class="mono">${params.rsi5Lower ?? 30}</text>`;

  const drawRsi = (key, color) => {
    const pts = items.map((it, i) => (it[key] != null ? `${toX(i).toFixed(1)},${toYRsi(it[key]).toFixed(1)}` : null)).filter(Boolean);
    return pts.length > 1 ? `<polyline fill="none" stroke="${color}" stroke-width="1.3" points="${pts.join(' ')}"/>` : '';
  };
  svg += drawRsi('rsi5', '#06b6d4');
  svg += drawRsi('rsi14', '#a855f7');
  svg += `</svg>`;

  const legend = `
    <div style="display:flex;flex-wrap:wrap;gap:12px;font-size:11px;color:#94a3b8;padding:4px 4px 0;">
      <span><span style="color:#3b82f6;">━</span> 分时价</span>
      <span><span style="color:#f59e0b;">┄</span> 日内VWAP均价线</span>
      <span><span style="color:#06b6d4;">━</span> RSI(5)</span>
      <span><span style="color:#a855f7;">━</span> RSI(14)</span>
      <span><span style="color:#ef4444;">● B</span> RSI5买点</span>
      <span><span style="color:#10b981;">● S</span> RSI5卖点</span>
    </div>
  `;
  container.innerHTML = svg + legend;
}

export function initStrategiesView({ showToast, getAvailableSymbols, normalizeCode }) {
  let config = null;
  let currentSymbol = 'sh600519';
  let lastSuccessTimeStr = '';

  const els = {
    symSelect: document.getElementById('str-symbol-select'),
    customCode: document.getElementById('str-custom-code'),
    periodSelect: document.getElementById('str-period-select'),
    btnLoad: document.getElementById('btn-load-intraday-str'),
    chartBox: document.getElementById('str-intraday-chart'),
    chartMeta: document.getElementById('str-chart-meta'),

    gRsi5Lower: document.getElementById('str-g-rsi5-lower'),
    gRsi14Lower: document.getElementById('str-g-rsi14-lower'),
    gRsi5Upper: document.getElementById('str-g-rsi5-upper'),
    gRsi14Upper: document.getElementById('str-g-rsi14-upper'),
    gRiseMain: document.getElementById('str-g-rise-main'),
    gRiseChi: document.getElementById('str-g-rise-chi'),
    btnSaveGlobal: document.getElementById('btn-save-str-cfg'),
    btnResetGlobal: document.getElementById('btn-reset-str-cfg'),

    overrideTargetLabel: document.getElementById('str-override-target-label'),
    sRsi5Lower: document.getElementById('str-s-rsi5-lower'),
    sRsi5Upper: document.getElementById('str-s-rsi5-upper'),
    sRsi14Upper: document.getElementById('str-s-rsi14-upper'),
    sRiseMin: document.getElementById('str-s-rise-min'),
    btnSaveStock: document.getElementById('btn-save-stock-str'),
    overridesList: document.getElementById('str-overrides-list')
  };

  function syncSymbolOptions() {
    const syms = getAvailableSymbols();
    const prev = els.symSelect.value;
    els.symSelect.innerHTML = syms.map(s => `<option value="${esc(s.symbol)}">${esc(s.name)} (${esc(s.code)})</option>`).join('');
    if (prev && syms.some(s => s.symbol === prev)) {
      els.symSelect.value = prev;
    } else if (syms.length > 0) {
      els.symSelect.value = syms[0].symbol;
      currentSymbol = syms[0].symbol;
    }
  }

  function renderConfigForms() {
    if (!config) return;
    const bDef = config.rsiBuy?.defaults || {};
    const sDef = config.rsiSell?.defaults || {};
    els.gRsi5Lower.value = bDef.rsi5Lower ?? 30;
    els.gRsi14Lower.value = bDef.rsi14Lower ?? 40;
    els.gRsi5Upper.value = sDef.rsi5Upper ?? 70;
    els.gRsi14Upper.value = sDef.rsi14Upper ?? 60;
    els.gRiseMain.value = sDef.risePctMinMain ?? 4;
    els.gRiseChi.value = sDef.risePctMinChinext ?? 8;

    const buyOv = config.rsiBuy?.perStock?.[currentSymbol] || {};
    const sellOv = config.rsiSell?.perStock?.[currentSymbol] || {};
    els.overrideTargetLabel.textContent = `当前配置标的：${currentSymbol.toUpperCase()}`;
    els.sRsi5Lower.value = buyOv.rsi5Lower ?? '';
    els.sRsi5Upper.value = sellOv.rsi5Upper ?? '';
    els.sRsi14Upper.value = sellOv.rsi14Upper ?? '';
    els.sRiseMin.value = sellOv.risePctMin ?? '';

    const allKeys = [...new Set([
      ...Object.keys(config.rsiBuy?.perStock || {}),
      ...Object.keys(config.rsiSell?.perStock || {})
    ])];

    if (!allKeys.length) {
      els.overridesList.innerHTML = '<li class="muted" style="padding:4px 0;">暂无单股自定义参数</li>';
    } else {
      els.overridesList.innerHTML = allKeys.map(sym => {
        const bo = config.rsiBuy?.perStock?.[sym] || {};
        const so = config.rsiSell?.perStock?.[sym] || {};
        const desc = [
          bo.rsi5Lower != null ? `买RSI5<${bo.rsi5Lower}` : '',
          so.rsi5Upper != null ? `卖RSI5>${so.rsi5Upper}` : '',
          so.rsi14Upper != null ? `卖RSI14>${so.rsi14Upper}` : '',
          so.risePctMin != null ? `涨幅≥${so.risePctMin}%` : ''
        ].filter(Boolean).join(' / ');
        return `
          <li class="alert-item">
            <div><strong class="mono">${esc(sym.toUpperCase())}</strong> <span class="muted">${esc(desc)}</span></div>
            <button class="btn btn-danger-ghost btn-xs str-del-ov" data-symbol="${esc(sym)}">删</button>
          </li>
        `;
      }).join('');
    }
  }

  async function loadConfig() {
    try {
      const res = await fetch('/api/strategies/config');
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      if (!data?.config) throw new Error('策略配置格式异常');
      config = data.config;
      renderConfigForms();
    } catch (err) {
      showToast('加载策略配置失败', err?.message || '请求失败', true);
    }
  }

  async function loadIntraday() {
    syncSymbolOptions();
    const custom = els.customCode.value.trim();
    const resolved = custom ? normalizeCode(custom) : els.symSelect.value;
    if (!resolved) {
      return showToast('代码无效', '请输入合法的 6 位 A 股代码', true);
    }
    currentSymbol = resolved;
    renderConfigForms();

    const period = els.periodSelect.value;
    els.chartMeta.textContent = '加载分时与指标中...';
    try {
      const res = await fetch(`/api/strategies/intraday?symbol=${encodeURIComponent(currentSymbol)}&period=${encodeURIComponent(period)}`);
      let data = null;
      try {
        data = await res.json();
      } catch {
        data = null;
      }
      if (!res.ok) {
        const errMsg = data?.error || `HTTP ${res.status}`;
        throw new Error(errMsg);
      }
      if (!data || typeof data !== 'object') {
        throw new Error('响应格式无效');
      }
      const signals = Array.isArray(data.signals) ? data.signals : [];
      const buyCnt = signals.filter(s => s?.type === 'BUY').length;
      const sellCnt = signals.filter(s => s?.type === 'SELL').length;
      const p = data.appliedParams && typeof data.appliedParams === 'object' ? data.appliedParams : {};
      const name = data.name || '—';
      const code = data.code || '—';
      const source = data.source || '—';
      const rsi5Lower = p.rsi5Lower ?? '—';
      const rsi5Upper = p.rsi5Upper ?? '—';
      lastSuccessTimeStr = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      els.chartMeta.textContent = `${name} (${code}) · ${source} · B买点 ${buyCnt} / S卖点 ${sellCnt} · 参数(${p.isCustom ? '单股覆盖' : '全局'}: RSI5 ${rsi5Lower}/${rsi5Upper})`;
      renderStrategyChartSvg(els.chartBox, data);
    } catch (err) {
      const msg = err?.message || '未知错误';
      const lastOkNote = lastSuccessTimeStr ? `（上次成功 ${lastSuccessTimeStr}）` : '';
      els.chartMeta.textContent = `加载分时策略失败：${msg}${lastOkNote}`;
      els.chartBox.innerHTML = `<div class="empty-state">加载失败：${esc(msg)}${esc(lastOkNote)}</div>`;
      showToast('加载分时失败', `${msg}${lastOkNote}`, true);
    }
  }

  async function saveConfigPayload(nextCfg, toastMsg) {
    try {
      const res = await fetch('/api/strategies/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(nextCfg)
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      if (!data?.config) throw new Error('响应格式异常');
      config = data.config;
      renderConfigForms();
      showToast('策略已更新', toastMsg);
      await loadIntraday();
    } catch (err) {
      showToast('保存策略失败', err?.message || '请求失败', true);
    }
  }

  els.btnLoad?.addEventListener('click', loadIntraday);
  els.symSelect?.addEventListener('change', loadIntraday);

  els.btnSaveGlobal?.addEventListener('click', async () => {
    if (!config) await loadConfig();
    const next = structuredClone(config);
    next.rsiBuy.defaults.rsi5Lower = Number(els.gRsi5Lower.value) || 30;
    next.rsiBuy.defaults.rsi14Lower = Number(els.gRsi14Lower.value) || 40;
    next.rsiSell.defaults.rsi5Upper = Number(els.gRsi5Upper.value) || 70;
    next.rsiSell.defaults.rsi14Upper = Number(els.gRsi14Upper.value) || 60;
    next.rsiSell.defaults.risePctMinMain = Number(els.gRiseMain.value) || 4;
    next.rsiSell.defaults.risePctMinChinext = Number(els.gRiseChi.value) || 8;
    await saveConfigPayload(next, '全局 RSI5/14 阈值已保存并重新计算信号');
  });

  els.btnResetGlobal?.addEventListener('click', async () => {
    if (!window.confirm('确认要将策略参数重置为系统默认吗？\n当前策略配置将先自动备份至 .bak-* 文件，确认继续？')) {
      return;
    }
    try {
      const res = await fetch('/api/strategies/reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: true })
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      if (!data?.config) throw new Error('响应格式异常');
      config = data.config;
      renderConfigForms();
      const backupNote = data.backupPath ? `（已备份至 ${data.backupPath}）` : '';
      showToast('已恢复默认', `策略参数已重置为系统默认${backupNote}`);
      await loadIntraday();
    } catch (err) {
      showToast('重置策略失败', err?.message || '请求失败', true);
    }
  });

  els.btnSaveStock?.addEventListener('click', async () => {
    if (!config) await loadConfig();
    const next = structuredClone(config);
    const optNum = el => (el.value.trim() === '' ? null : Number(el.value));

    const bLower = optNum(els.sRsi5Lower);
    const sUpper = optNum(els.sRsi5Upper);
    const s14Upper = optNum(els.sRsi14Upper);
    const riseMin = optNum(els.sRiseMin);

    if (bLower !== null) {
      next.rsiBuy.perStock[currentSymbol] = { rsi5Lower: bLower };
    } else {
      delete next.rsiBuy.perStock[currentSymbol];
    }

    const sellObj = {};
    if (sUpper !== null) sellObj.rsi5Upper = sUpper;
    if (s14Upper !== null) sellObj.rsi14Upper = s14Upper;
    if (riseMin !== null) sellObj.risePctMin = riseMin;
    if (Object.keys(sellObj).length > 0) {
      next.rsiSell.perStock[currentSymbol] = sellObj;
    } else {
      delete next.rsiSell.perStock[currentSymbol];
    }

    await saveConfigPayload(next, `${currentSymbol.toUpperCase()} 单股参数已保存`);
  });

  els.overridesList?.addEventListener('click', async e => {
    const btn = e.target.closest('.str-del-ov');
    if (!btn || !config) return;
    const sym = btn.dataset.symbol;
    const next = structuredClone(config);
    delete next.rsiBuy.perStock[sym];
    delete next.rsiSell.perStock[sym];
    await saveConfigPayload(next, `已移除 ${sym.toUpperCase()} 单股覆盖`);
  });

  document.querySelector('.tab-btn[data-tab="strategies"]')?.addEventListener('click', async () => {
    syncSymbolOptions();
    if (!config) await loadConfig();
    await loadIntraday();
  });
}
