/**
 * Real-Time Global Macro & Commodity Incident Monitor UI module.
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

export function initMacroMonitor({ showToast, notifyIncident }) {
  const els = {
    countBadge: document.getElementById('count-macro-incidents'),
    meta: document.getElementById('macro-status-meta'),
    quotesGrid: document.getElementById('macro-quotes-grid'),
    incidentsList: document.getElementById('macro-incidents-list'),
    newsList: document.getElementById('macro-news-list'),
    sideTickers: document.getElementById('side-macro-tickers'),
    sideIncidents: document.getElementById('side-macro-incidents'),
    sideNews: document.getElementById('side-macro-news'),
    btnSidePoll: document.getElementById('btn-side-macro-poll'),
    btnSideMore: document.getElementById('btn-side-macro-more'),
    enabled: document.getElementById('macro-enabled'),
    dailyThreshold: document.getElementById('macro-daily-threshold'),
    spikeThreshold: document.getElementById('macro-spike-threshold'),
    pollInterval: document.getElementById('macro-poll-interval'),
    webhookEnabled: document.getElementById('macro-webhook-enabled'),
    btnSave: document.getElementById('btn-save-macro-config'),
    btnPollNow: document.getElementById('btn-poll-macro-now'),
    btnClear: document.getElementById('btn-clear-macro-incidents'),
    presetsRow: document.getElementById('macro-presets-row'),
    customSecid: document.getElementById('macro-custom-secid'),
    customName: document.getElementById('macro-custom-name'),
    customCat: document.getElementById('macro-custom-cat'),
    btnAddAsset: document.getElementById('btn-add-macro-asset')
  };

  const SEEN_STORAGE_KEY = 'macro_seen_incident_ids_v1';
  const MAX_SEEN_IDS = 300;

  function loadSeenIds() {
    try {
      const raw = localStorage.getItem(SEEN_STORAGE_KEY);
      if (!raw) return [];
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr.filter(id => typeof id === 'string' && id) : [];
    } catch {
      return [];
    }
  }

  function saveSeenIds(idsSet) {
    try {
      const list = [...idsSet].slice(-MAX_SEEN_IDS);
      localStorage.setItem(SEEN_STORAGE_KEY, JSON.stringify(list));
    } catch {
      // ignore storage errors
    }
  }

  let initialized = false;
  let hasLoadedOnce = false;
  let lastSuccessTimeStr = '';
  let configDirty = false;
  const seenIncidentIds = new Set(loadSeenIds());

  [els.enabled, els.dailyThreshold, els.spikeThreshold, els.pollInterval, els.webhookEnabled].forEach(el => {
    if (!el) return;
    el.addEventListener('input', () => { configDirty = true; });
    el.addEventListener('change', () => { configDirty = true; });
  });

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

  function renderState(data) {
    const cfg = data.config || {};
    if (!configDirty) {
      if (els.enabled && document.activeElement !== els.enabled) {
        els.enabled.checked = Boolean(cfg.enabled);
      }
      if (els.dailyThreshold && document.activeElement !== els.dailyThreshold) {
        els.dailyThreshold.value = cfg.dailyPctThreshold ?? 1.5;
      }
      if (els.spikeThreshold && document.activeElement !== els.spikeThreshold) {
        els.spikeThreshold.value = cfg.spikePctThreshold ?? 0.8;
      }
      if (els.pollInterval && document.activeElement !== els.pollInterval) {
        els.pollInterval.value = cfg.pollIntervalSec ?? 30;
      }
      if (els.webhookEnabled && document.activeElement !== els.webhookEnabled) {
        els.webhookEnabled.checked = Boolean(cfg.webhookEnabled);
      }
    }

    const quotes = Array.isArray(data.quotes) ? data.quotes : [];
    const presets = Array.isArray(data.presets) ? data.presets : [];
    const news = Array.isArray(data.news) ? data.news : [];

    const quoteSources = [...new Set(quotes.map(q => q.source).filter(s => s && s !== 'no_data'))];
    const noDataItems = quotes.filter(q => q.source === 'no_data' || !isFiniteNum(q.price));
    const simItems = quotes.filter(q => q.source === 'sim');
    const macroErrSummary = typeof data.sourceErrorSummary === 'string' ? data.sourceErrorSummary.trim() : '';
    const macroErrShort = (() => {
      if (!macroErrSummary) return '';
      const parts = macroErrSummary.split(' / ').map(p => p.trim()).filter(Boolean);
      const hasMore = parts.length > 1;
      const first = parts[0] || macroErrSummary;
      const suffix = hasMore ? ' 等' : '';
      const max = 34;
      const budget = Math.max(1, max - suffix.length);
      if (first.length > budget) {
        return `${first.slice(0, Math.max(1, budget - 1))}…${suffix}`;
      }
      return `${first}${suffix}`;
    })();
    const macroLevel = quotes.length === 0 || data.source === 'no_data' || data.source === 'sim'
      ? 'error'
      : ((noDataItems.length > 0 || simItems.length > 0) ? 'warn' : 'ok');
    const macroDetail = noDataItems.length > 0
      ? `${noDataItems.map(x => x.name || '—').join(',')} No Data${macroErrSummary ? `（${macroErrSummary}）` : ''}`
      : '';
    window.__updateFeedHealth?.('macro', {
      label: '全球宏观/亚太',
      sources: quoteSources.length ? quoteSources : [data.source || 'no_data'],
      level: macroLevel,
      detail: macroDetail
    });
    const incidents = Array.isArray(data.incidents) ? data.incidents : [];
    const activeIds = new Set((cfg.assets || quotes).map(a => a.id));
    if (els.countBadge) els.countBadge.textContent = String(incidents.length);

    if (els.presetsRow) {
      els.presetsRow.innerHTML = presets.map(p => {
        const added = activeIds.has(p.id);
        return `<button type="button" class="chip-btn macro-preset-btn" data-id="${esc(p.id)}" data-secid="${esc(p.secid)}" ${added ? 'disabled' : ''}>${added ? '✓ ' : '+ '}${esc(p.name || p.id || '—')}</button>`;
      }).join('');
    }

    const timeStr = data.lastPollAt
      ? new Date(data.lastPollAt).toLocaleTimeString('zh-CN', { hour12: false })
      : (lastSuccessTimeStr || '—');
    lastSuccessTimeStr = data.lastPollAt ? timeStr : (lastSuccessTimeStr || new Date().toLocaleTimeString('zh-CN', { hour12: false }));
    hasLoadedOnce = true;

    if (els.meta) {
      const errSuffix = macroErrSummary && data.source === 'no_data' ? ` · 异常: ${macroErrSummary}` : '';
      els.meta.textContent = `数据源: ${data.source || '—'} · 最近更新: ${timeStr} · 监控 ${quotes.length} 项全球资产${errSuffix}`;
    }

    if (els.quotesGrid) {
      els.quotesGrid.innerHTML = quotes.map(q => {
        if (q.source === 'no_data' || !isFiniteNum(q.price)) {
          const cardTitleAttr = macroErrSummary ? ` title="数据源不可用：${esc(macroErrSummary)}"` : '';
          const cardErrText = macroErrSummary ? macroErrShort : '数据源暂不可用';
          return `
            <div class="macro-card"${cardTitleAttr}>
              <div class="macro-card-head">
                <div><strong>${esc(q.name || '—')}</strong> <span class="scr-tag" style="margin-left:4px;">${esc(q.category || '—')}</span></div>
                <span class="mono muted">No Data</span>
              </div>
              <div class="macro-price-row mono"><span class="macro-price muted">No Data</span></div>
              <div class="muted macro-impact"${cardTitleAttr}>${esc(cardErrText)}</div>
            </div>
          `;
        }
        const chgVal = isFiniteNum(q.changePct) ? Number(q.changePct) : 0;
        const spikeVal = isFiniteNum(q.spike15mPct) ? Number(q.spike15mPct) : 0;
        const isHot = Math.abs(chgVal) >= (cfg.dailyPctThreshold || 1.5)
          || Math.abs(spikeVal) >= (cfg.spikePctThreshold || 0.8);
        return `
          <div class="macro-card ${isHot ? 'hot' : ''}">
            <div class="macro-card-head">
              <div>
                <strong>${esc(q.name || '—')}</strong>
                <span class="scr-tag" style="margin-left:4px;">${esc(q.category || '—')}</span>
              </div>
              <span class="mono ${pctClass(q.changePct)}" style="font-weight:700;">${fmtPct(q.changePct)}</span>
            </div>
            <div class="macro-price-row mono">
              <span class="macro-price">${fmtNum(q.price, q.id === 'USDCNH' ? 4 : 2)}</span>
              <span class="muted" style="font-size:11px;">15m: <span class="${pctClass(q.spike15mPct)}">${fmtPct(q.spike15mPct)}</span></span>
            </div>
            <div class="muted macro-impact">${esc(q.impactHint || '')}</div>
            <div class="btn-row" style="margin-top:6px;justify-content:flex-end;">
              <button type="button" class="chip-btn macro-pin-btn ${q.pinned !== false ? 'active' : ''}" data-id="${esc(q.id)}" title="固定/取消固定到右侧边栏">
                ${q.pinned !== false ? '📌 侧栏' : '固定'}
              </button>
              <button type="button" class="chip-btn macro-del-btn" data-id="${esc(q.id)}" title="移除该监控标的">✕</button>
            </div>
          </div>
        `;
      }).join('') || '<div class="empty-state">暂无全球行情数据</div>';
    }

    if (els.incidentsList) {
      if (incidents.length === 0) {
        els.incidentsList.innerHTML = '<div class="empty-state">暂无触发异动（当15分钟急涨急跌或日内涨跌幅突破阈值时将自动记录并提醒）</div>';
      } else {
        els.incidentsList.innerHTML = incidents.map(inc => `
          <div class="macro-incident-item ${inc.direction === 'up' ? 'up' : 'down'}">
            <div class="macro-incident-head">
              <div>
                <span class="badge ${inc.direction === 'up' ? 'badge-up' : 'badge-down'}">
                  ${inc.direction === 'up' ? '📈 急涨' : '📉 急跌'}
                </span>
                <strong style="margin-left:6px;">${esc(inc.name || '—')}</strong>
                <span class="muted mono" style="margin-left:6px;">${esc(inc.price ?? '—')} (${fmtPct(inc.changePct)})</span>
              </div>
              <span class="muted mono" style="font-size:11px;">${esc(inc.triggeredAtLocal || '—')}</span>
            </div>
            <div style="font-size:12px;margin-top:4px;">${esc(inc.headline || '—')}</div>
            <div class="muted" style="font-size:11px;margin-top:2px;">A股映射：${esc(inc.impactHint || '—')}</div>
          </div>
        `).join('');
      }
    }

    // Render right sidebar compact tickers & latest incidents
    if (els.sideTickers) {
      const pinned = quotes.filter(q => q.pinned !== false);
      const shown = pinned.length > 0 ? pinned : quotes.slice(0, 6);
      els.sideTickers.innerHTML = shown.map(q => {
        if (q.source === 'no_data' || !isFiniteNum(q.price)) {
          const pillTitle = macroErrSummary
            ? `${q.name || '—'} · 数据源不可用：${macroErrSummary}`
            : `${q.name || '—'} · 数据源不可用`;
          return `
            <div class="side-macro-pill" title="${esc(pillTitle)}">
              <span>${esc(q.name || '—')}</span>
              <span class="mono muted">No Data</span>
            </div>
          `;
        }
        const chgVal = isFiniteNum(q.changePct) ? Number(q.changePct) : 0;
        const spikeVal = isFiniteNum(q.spike15mPct) ? Number(q.spike15mPct) : 0;
        const isHot = Math.abs(chgVal) >= (cfg.dailyPctThreshold || 1.5)
          || Math.abs(spikeVal) >= (cfg.spikePctThreshold || 0.8);
        return `
          <div class="side-macro-pill ${isHot ? 'hot' : ''}" title="${esc(q.name || '—')} · 15m: ${fmtPct(q.spike15mPct)}">
            <span>${esc(q.name || '—')}</span>
            <span class="mono ${pctClass(q.changePct)}" style="font-weight:700;">${fmtPct(q.changePct)}</span>
          </div>
        `;
      }).join('');
    }

    if (els.sideIncidents) {
      const recent = incidents.slice(0, 3);
      if (recent.length === 0) {
        els.sideIncidents.innerHTML = '<div class="muted" style="font-size:11px;padding:4px 0;">暂无全球异动，后台实时盯盘中...</div>';
      } else {
        els.sideIncidents.innerHTML = recent.map(inc => {
          const isNews = inc.ruleType === 'breaking_news';
          const titleLine = isNews
            ? `📰 ${esc(inc.name || '—')}`
            : `${inc.direction === 'up' ? '📈' : '📉'} ${esc(inc.name || '—')} ${fmtPct(inc.changePct)}`;
          const subLine = (isNews ? inc.headline : inc.impactHint) || '—';
          return `
            <div class="side-macro-inc ${inc.direction === 'up' ? 'up' : 'down'}">
              <div style="display:flex;justify-content:space-between;gap:6px;">
                <strong>${titleLine}</strong>
                <span class="muted mono">${esc(String(inc.triggeredAtLocal || '').slice(11, 16) || '—')}</span>
              </div>
              <div class="muted" style="margin-top:2px;">${esc(subLine)}</div>
            </div>
          `;
        }).join('');
      }
    }

    if (els.newsList) {
      if (news.length === 0) {
        els.newsList.innerHTML = '<div class="empty-state">暂无快讯数据</div>';
      } else {
        els.newsList.innerHTML = news.map(n => `
          <div class="macro-incident-item ${n.urgent ? 'up' : ''}">
            <div class="macro-incident-head">
              <div>
                <span class="scr-tag accent">${esc(n.sourceLabel || '快讯')}</span>
                ${n.urgent ? `<span class="badge badge-warn" style="margin-left:4px;">⚡ ${esc((n.keywords || []).join('/'))}</span>` : ''}
              </div>
              <span class="muted mono" style="font-size:11px;">${esc(n.time || '—')}</span>
            </div>
            <div style="font-size:12px;margin-top:4px;line-height:1.45;">${esc(n.text ?? '—')}</div>
          </div>
        `).join('');
      }
    }

    if (els.sideNews) {
      const topNews = news.slice(0, 2);
      els.sideNews.innerHTML = topNews.length
        ? `<div class="muted" style="font-size:11px;font-weight:600;">📰 7×24 突发快讯</div>` + topNews.map(n => {
            const textStr = String(n.text ?? '');
            return `
            <div class="side-macro-news-item ${n.urgent ? 'urgent' : ''}">
              <span class="muted mono">${esc(String(n.time || '').slice(11, 16) || '—')}</span>
              <span class="scr-tag" style="padding:0 4px;font-size:10px;">${esc(n.sourceLabel || '快讯')}</span>
              ${n.urgent ? `<span style="color:#f59e0b;font-weight:700;">[${esc((n.keywords || [])[0] || '重要')}]</span>` : ''}
              <span>${esc(textStr ? `${textStr.slice(0, 62)}${textStr.length > 62 ? '…' : ''}` : '—')}</span>
            </div>
          `;
          }).join('')
        : '';
    }

    // Notify on newly arrived incidents (and first-time recent alert on initial load)
    const formatIncidentPopup = inc => {
      const srcTag = inc.sourceLabel || (inc.assetId === 'VIX' ? 'Yahoo VIX' : (data.source || '全球行情'));
      if (inc.ruleType === 'breaking_news') {
        return {
          title: `📰 突发快讯 [${srcTag}]`,
          body: `${inc.headline} · ${inc.impactHint}`
        };
      }
      return {
        title: `🚨 全球异动 [${srcTag}]：${inc.name} (${fmtPct(inc.changePct)})`,
        body: `${inc.headline} · ${inc.impactHint}`
      };
    };

    const fireAlert = notifyIncident || ((t, m, err) => showToast(t, m, err));
    let seenDirty = false;
    const markSeen = id => {
      if (!id || seenIncidentIds.has(id)) return false;
      seenIncidentIds.add(id);
      if (seenIncidentIds.size > MAX_SEEN_IDS) {
        const excess = seenIncidentIds.size - MAX_SEEN_IDS;
        let removed = 0;
        for (const k of seenIncidentIds) {
          if (removed++ >= excess) break;
          seenIncidentIds.delete(k);
        }
      }
      seenDirty = true;
      return true;
    };

    if (!initialized && incidents.length > 0) {
      const latest = incidents[0];
      const ageMin = latest.triggeredAt ? (Date.now() - Date.parse(latest.triggeredAt)) / 60000 : 999;
      if (latest.id && !seenIncidentIds.has(latest.id) && ageMin <= 120) {
        const msg = formatIncidentPopup(latest);
        showToast(msg.title, msg.body, latest.direction === 'down');
      }
    }
    for (const inc of [...incidents].reverse()) {
      if (!inc?.id) continue;
      if (markSeen(inc.id) && initialized) {
        const msg = formatIncidentPopup(inc);
        fireAlert(msg.title, msg.body, inc.direction === 'down');
      }
    }
    if (seenDirty) saveSeenIds(seenIncidentIds);
    initialized = true;
  }

  async function loadState() {
    try {
      const data = await api('/api/macro/state');
      renderState(data);
    } catch (err) {
      const errMsg = err?.message || '请求失败';
      const lastOkNote = lastSuccessTimeStr ? `（上次成功 ${lastSuccessTimeStr}）` : '';
      if (els.meta) {
        els.meta.textContent = `加载失败：${errMsg}${lastOkNote}`;
      }
      if (!hasLoadedOnce) {
        if (els.quotesGrid) {
          els.quotesGrid.innerHTML = `<div class="empty-state">全球行情加载失败：${esc(errMsg)}${esc(lastOkNote)}</div>`;
        }
        if (els.sideIncidents) {
          els.sideIncidents.innerHTML = `<div class="muted" style="font-size:11px;padding:4px 0;">加载失败：${esc(errMsg)}</div>`;
        }
      }
      window.__updateFeedHealth?.('macro', {
        label: '全球宏观/亚太',
        source: 'error',
        level: 'error',
        detail: `${errMsg}${lastOkNote}`
      });
    }
  }

  els.btnPollNow?.addEventListener('click', async () => {
    try {
      const data = await api('/api/macro/poll', { method: 'POST', body: '{}' });
      renderState(data);
      showToast('全球行情已更新', `数据源: ${data.source}，共 ${data.quotes?.length || 0} 项`, false);
    } catch (err) {
      showToast('刷新失败', err.message, true);
    }
  });

  els.btnSidePoll?.addEventListener('click', async () => {
    try {
      const data = await api('/api/macro/poll', { method: 'POST', body: '{}' });
      renderState(data);
      showToast('全球行情已更新', `数据源: ${data.source}`, false);
    } catch (err) {
      showToast('刷新失败', err.message, true);
    }
  });

  document.getElementById('btn-side-macro-all')?.addEventListener('click', () => {
    document.querySelector('.tab-btn[data-tab="macro"]')?.click();
  });

  els.btnSideMore?.addEventListener('click', () => {
    document.querySelector('.tab-btn[data-tab="macro"]')?.click();
  });

  els.btnSave?.addEventListener('click', async () => {
    try {
      const payload = {
        enabled: Boolean(els.enabled?.checked),
        dailyPctThreshold: Number(els.dailyThreshold?.value) || 1.5,
        spikePctThreshold: Number(els.spikeThreshold?.value) || 0.8,
        pollIntervalSec: Number(els.pollInterval?.value) || 30,
        webhookEnabled: Boolean(els.webhookEnabled?.checked)
      };
      await api('/api/macro/config', { method: 'PUT', body: JSON.stringify(payload) });
      configDirty = false;
      showToast('监控配置已保存', `日阈值 ±${payload.dailyPctThreshold}% · 15分钟阈值 ±${payload.spikePctThreshold}%`, false);
    } catch (err) {
      showToast('保存失败', err.message, true);
    }
  });

  els.btnClear?.addEventListener('click', async () => {
    try {
      await api('/api/macro/incidents/clear', { method: 'POST', body: '{}' });
      await loadState();
      showToast('已清空', '全球异动记录已清空', false);
    } catch (err) {
      showToast('清空失败', err.message, true);
    }
  });

  els.presetsRow?.addEventListener('click', async e => {
    const btn = e.target.closest('.macro-preset-btn');
    if (!btn || btn.disabled) return;
    try {
      const data = await api('/api/macro/assets', {
        method: 'POST',
        body: JSON.stringify({ id: btn.dataset.id, secid: btn.dataset.secid })
      });
      renderState(data);
      showToast('已添加监控', `${btn.textContent.replace(/^[+✓]\s*/, '')} 已加入并固定到侧栏`, false);
    } catch (err) {
      showToast('添加失败', err.message, true);
    }
  });

  els.btnAddAsset?.addEventListener('click', async () => {
    const secid = els.customSecid?.value.trim();
    const name = els.customName?.value.trim();
    const category = els.customCat?.value.trim() || '全球';
    if (!secid) return showToast('提示', '请输入 Eastmoney SecID（例如 100.KS11）', true);
    try {
      const data = await api('/api/macro/assets', {
        method: 'POST',
        body: JSON.stringify({ secid, name: name || secid, category, pinned: true })
      });
      if (els.customSecid) els.customSecid.value = '';
      if (els.customName) els.customName.value = '';
      if (els.customCat) els.customCat.value = '';
      renderState(data);
      showToast('已添加监控', `${name || secid} 已加入全球监控`, false);
    } catch (err) {
      showToast('添加失败', err.message, true);
    }
  });

  els.quotesGrid?.addEventListener('click', async e => {
    const pinBtn = e.target.closest('.macro-pin-btn');
    if (pinBtn) {
      try {
        const data = await api(`/api/macro/assets/${encodeURIComponent(pinBtn.dataset.id)}/pin`, { method: 'POST', body: '{}' });
        renderState(data);
      } catch (err) {
        showToast('操作失败', err.message, true);
      }
      return;
    }
    const delBtn = e.target.closest('.macro-del-btn');
    if (delBtn) {
      try {
        const data = await api(`/api/macro/assets/${encodeURIComponent(delBtn.dataset.id)}`, { method: 'DELETE' });
        renderState(data);
        showToast('已移除', '监控标的已移除', false);
      } catch (err) {
        showToast('移除失败', err.message, true);
      }
    }
  });

  loadState();
  setInterval(loadState, 15000);
}
