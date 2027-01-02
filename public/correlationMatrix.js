/**
 * 16-Asset Rolling Correlation Matrix UI module (Batch C-1, #47).
 * Descriptive only: diverging blue/orange heatmap (avoids red/green up/down semantics).
 * Fetches only on init, window toggle (20/60), or manual refresh button.
 */

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isFiniteNum(v) {
  return v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
}

function fmt2(v) {
  return isFiniteNum(v) ? Number(v).toFixed(2) : '—';
}

function fmt3(v) {
  return isFiniteNum(v) ? Number(v).toFixed(3) : '—';
}

function fmtSigned3(v) {
  if (!isFiniteNum(v)) return '—';
  const n = Number(v);
  const fixed = Math.abs(n).toFixed(3);
  if (Number(fixed) === 0) return '0.000';
  return `${n > 0 ? '+' : '-'}${fixed}`;
}

function fmtTime(iso) {
  if (!iso) return '—';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return String(iso);
  return dt.toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function corrStatusLabel(status) {
  if (status === 'ok') return 'ok';
  if (status === 'partial') return 'partial（部分不足）';
  if (status === 'no_data') return 'no_data（暂无足够历史）';
  if (status === 'zero_variance') return '零方差';
  if (status === 'insufficient_data') return '样本不足';
  return String(status || '—');
}

function flagLabel(flag) {
  if (flag === 'large_change') return '大幅变化';
  if (flag === 'sign_flip') return '符号翻转';
  return String(flag || '');
}

/**
 * Diverging color scale: blue (positive) / orange (negative), avoiding up/down red/green semantics.
 */
function getCellStyle(r, isDiag) {
  if (!isFiniteNum(r)) return '';
  const val = Math.max(-1, Math.min(1, Number(r)));
  const abs = Math.abs(val);
  if (abs === 0) {
    return 'background:rgba(148,163,184,0.12);color:var(--text);';
  }
  const alpha = (0.12 + 0.68 * abs).toFixed(3);
  const textColor = abs >= 0.58 ? '#f8fafc' : 'var(--text)';
  if (val > 0) {
    const diagAlpha = isDiag ? '0.32' : alpha;
    return `background:rgba(59,130,246,${diagAlpha});color:${textColor};`;
  }
  return `background:rgba(249,115,22,${alpha});color:${textColor};`;
}

export function initCorrelationMatrix({ showToast } = {}) {
  const els = {
    section: document.getElementById('macro-corr-section'),
    windowBtns: [...document.querySelectorAll('[data-corr-window]')],
    btnRefresh: document.getElementById('btn-refresh-corr'),
    meta: document.getElementById('corr-meta'),
    error: document.getElementById('corr-error'),
    empty: document.getElementById('corr-empty'),
    matrixWrap: document.getElementById('corr-matrix-wrap'),
    legend: document.getElementById('corr-legend'),
    matrixContainer: document.getElementById('corr-matrix-container'),
    extremesWrap: document.getElementById('corr-extremes-wrap'),
    extremesList: document.getElementById('corr-extremes-list'),
    assetsSummary: document.getElementById('corr-assets-summary'),
    disclaimer: document.getElementById('corr-disclaimer')
  };

  if (!els.section) return null;

  let currentWindow = 20;
  let fetchSeq = 0;

  function syncWindowButtons() {
    for (const btn of els.windowBtns) {
      const w = Number(btn.dataset.corrWindow);
      btn.classList.toggle('active', w === currentWindow);
    }
  }

  function showError(msg) {
    if (els.error) {
      els.error.textContent = `相关矩阵加载失败：${msg}`;
      els.error.classList.remove('hidden');
    }
    if (els.empty) {
      els.empty.classList.add('hidden');
      els.empty.innerHTML = '';
    }
    if (els.matrixWrap) els.matrixWrap.classList.add('hidden');
    if (els.extremesWrap) els.extremesWrap.classList.add('hidden');
    if (els.meta) els.meta.textContent = `窗口 ${currentWindow}日 · 加载失败`;
  }

  function clearError() {
    if (els.error) {
      els.error.textContent = '';
      els.error.classList.add('hidden');
    }
  }

  function renderLegend() {
    if (!els.legend) return;
    els.legend.innerHTML = `
      <span class="corr-legend-item"><span class="corr-swatch corr-swatch-neg"></span>负相关 (-1.00)</span>
      <span class="corr-legend-item"><span class="corr-swatch corr-swatch-zero"></span>零相关 (0.00)</span>
      <span class="corr-legend-item"><span class="corr-swatch corr-swatch-pos"></span>正相关 (+1.00)</span>
      <span class="corr-legend-item"><span class="corr-swatch corr-swatch-empty"></span>— 样本不足 / 无数据 / 零方差</span>
    `;
  }

  function renderAssetsSummary(assets, minSample, win) {
    if (!els.assetsSummary) return;
    if (!Array.isArray(assets) || assets.length === 0) {
      els.assetsSummary.innerHTML = '<div class="muted">暂无资产样本信息</div>';
      return;
    }
    const rows = assets.map(a => {
      const srcStr = Array.isArray(a.sources) && a.sources.length > 0 ? a.sources.join('/') : '—';
      const rangeStr = a.firstDate && a.lastDate ? `${a.firstDate} ~ ${a.lastDate}` : '—';
      const retCls = Number(a.returnCount) >= minSample ? 'corr-sample-ok' : 'corr-sample-low';
      const gapTitle = a.gapNote ? `${a.gapNote}${a.gapsTruncated ? '（明细已截断）' : ''}` : '';
      const excl = a.excludedBreakdown || {};
      const exclTitle = `盘中:${excl.intraday || 0} / 过期:${excl.stale || 0} / 来源:${excl.invalidSource || 0} / 重复:${excl.duplicate || 0} / 价格:${excl.invalidPrice || 0} / 日期:${excl.invalidDate || 0}`;
      return `
        <tr>
          <td class="mono" title="${esc(a.name)}">${esc(a.id)}</td>
          <td>${esc(a.name || a.id)}</td>
          <td class="num mono">${esc(a.recordCount ?? 0)}</td>
          <td class="num mono ${retCls}">${esc(a.returnCount ?? 0)}</td>
          <td class="num mono" title="${esc(gapTitle)}">${esc(a.gapCount ?? 0)}</td>
          <td class="num mono" title="${esc(exclTitle)}">${esc(a.excludedCount ?? 0)}</td>
          <td class="mono">${esc(srcStr)}</td>
          <td class="mono">${esc(rangeStr)}</td>
        </tr>
      `;
    }).join('');
    els.assetsSummary.innerHTML = `
      <div class="muted corr-assets-note">窗口 ${esc(win)} 日 · 最小配对样本门槛 ${esc(minSample)} · 缺口数按各资产交易日历口径统计，排除项含盘中/stale/sim/no_data/重复等记录。</div>
      <div class="corr-table-wrap">
        <table class="data-table corr-assets-table">
          <thead>
            <tr>
              <th>ID</th>
              <th>名称</th>
              <th class="num">有效收盘</th>
              <th class="num">可用收益</th>
              <th class="num">缺口数</th>
              <th class="num">排除数</th>
              <th>来源</th>
              <th>日期区间</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    `;
  }

  function renderHeatmap(data) {
    if (!els.matrixContainer) return;
    const assets = Array.isArray(data.assets) ? data.assets : [];
    const matrix = Array.isArray(data.matrix) ? data.matrix : [];
    const sampleMatrix = Array.isArray(data.sampleMatrix) ? data.sampleMatrix : [];
    const statusMatrix = Array.isArray(data.statusMatrix) ? data.statusMatrix : [];
    const dateRangeMatrix = Array.isArray(data.dateRangeMatrix) ? data.dateRangeMatrix : [];
    const deltaMatrix = Array.isArray(data.deltaMatrix) ? data.deltaMatrix : [];
    const minSample = Number(data.minSample) || 10;

    const headCols = assets.map(a => {
      const tip = `${a.id} · ${a.name || a.id}${a.category ? `（${a.category}）` : ''}`;
      return `<th scope="col" class="corr-col-head" title="${esc(tip)}">${esc(a.id)}</th>`;
    }).join('');

    const bodyRows = assets.map((rowAsset, i) => {
      const rowTip = `${rowAsset.id} · ${rowAsset.name || rowAsset.id}${rowAsset.category ? `（${rowAsset.category}）` : ''}`;
      const cells = assets.map((colAsset, j) => {
        const r = matrix[i]?.[j];
        const n = sampleMatrix[i]?.[j] ?? 0;
        const st = statusMatrix[i]?.[j] || (isFiniteNum(r) ? 'ok' : 'no_data');
        const dr = dateRangeMatrix[i]?.[j];
        const delta = deltaMatrix[i]?.[j];
        const isDiag = i === j;

        const titleParts = [
          `${rowAsset.id}(${rowAsset.name || rowAsset.id}) × ${colAsset.id}(${colAsset.name || colAsset.id})`
        ];
        if (isFiniteNum(r)) {
          titleParts.push(`r = ${fmt3(r)}`);
        } else {
          titleParts.push(`r = null（${corrStatusLabel(st)}）`);
        }
        titleParts.push(`样本 n = ${n}（门槛 ${minSample}）`);
        if (dr && dr.startDate && dr.endDate) {
          titleParts.push(`区间 ${dr.startDate} ~ ${dr.endDate}`);
        }
        if (isFiniteNum(delta)) {
          titleParts.push(`较前窗 delta = ${fmtSigned3(delta)}`);
        }

        if (!isFiniteNum(r)) {
          return `<td class="corr-cell corr-cell-empty mono${isDiag ? ' corr-cell-diag' : ''}" title="${esc(titleParts.join(' | '))}">—</td>`;
        }
        const styleAttr = getCellStyle(r, isDiag);
        return `<td class="corr-cell mono${isDiag ? ' corr-cell-diag' : ''}" style="${esc(styleAttr)}" title="${esc(titleParts.join(' | '))}">${esc(fmt2(r))}</td>`;
      }).join('');

      return `
        <tr>
          <th scope="row" class="corr-row-head mono" title="${esc(rowTip)}">${esc(rowAsset.id)}</th>
          ${cells}
        </tr>
      `;
    }).join('');

    els.matrixContainer.innerHTML = `
      <table class="corr-table" aria-label="16资产滚动相关矩阵热力图">
        <thead>
          <tr>
            <th scope="col" class="corr-corner">资产</th>
            ${headCols}
          </tr>
        </thead>
        <tbody>${bodyRows}</tbody>
      </table>
    `;
  }

  function renderExtremes(data) {
    if (!els.extremesWrap || !els.extremesList) return;
    els.extremesWrap.classList.remove('hidden');

    const priorStatus = data.priorStatus || data.summary?.priorStatus || 'prior_insufficient_data';
    const minSample = Number(data.minSample) || 10;
    const win = Number(data.window) || currentWindow;
    const extremes = Array.isArray(data.extremes) ? data.extremes : [];

    if (priorStatus === 'prior_insufficient_data' || extremes.length === 0) {
      els.extremesList.innerHTML = `
        <div class="corr-extremes-empty muted">
          暂无可比较的前一窗口（prior_insufficient_data）：需在当前最近 ${esc(win)} 个配对收益之前再有至少 ${esc(minSample)} 个不重叠配对收益，历史不足时不硬算。
        </div>
      `;
      return;
    }

    const partialNote = priorStatus === 'partial'
      ? `<div class="muted corr-extremes-note">部分资产对前窗样本不足（${esc(data.summary?.priorInsufficientPairs ?? 0)} 对未纳入比较），以下仅展示可比资产对中 |delta| 最大的至多 10 对（描述性较前窗变化）。</div>`
      : `<div class="muted corr-extremes-note">展示与紧邻前一不重叠同长窗口相比 |delta| 最大的至多 10 对（描述性较前窗变化）。</div>`;

    const rows = extremes.map(item => {
      const flags = Array.isArray(item.flags) ? item.flags : [];
      const flagsHtml = flags.length > 0
        ? flags.map(f => `<span class="corr-flag corr-flag-${esc(f)}">${esc(flagLabel(f))}</span>`).join(' ')
        : '<span class="muted">无极端标注</span>';
      const pairTip = `${item.aName || item.a} × ${item.bName || item.b} | 当前 ${item.startDate || '—'}~${item.endDate || '—'} | 前窗 ${item.priorStartDate || '—'}~${item.priorEndDate || '—'}`;
      const deltaCls = Number(item.delta) > 0 ? 'corr-delta-pos' : (Number(item.delta) < 0 ? 'corr-delta-neg' : 'muted');
      return `
        <tr title="${esc(pairTip)}">
          <td class="mono">${esc(item.a)} / ${esc(item.b)} <span class="muted">${esc(item.aName || item.a)}·${esc(item.bName || item.b)}</span></td>
          <td class="num mono">${esc(fmt3(item.rPrior))} → ${esc(fmt3(item.r))}</td>
          <td class="num mono ${deltaCls}">${esc(fmtSigned3(item.delta))}</td>
          <td class="num mono">${esc(item.n ?? 0)} / ${esc(item.nPrior ?? 0)}</td>
          <td>${flagsHtml}</td>
        </tr>
      `;
    }).join('');

    els.extremesList.innerHTML = `
      ${partialNote}
      <div class="corr-table-wrap">
        <table class="data-table corr-extremes-table">
          <thead>
            <tr>
              <th>资产对</th>
              <th class="num">rPrior → r</th>
              <th class="num">delta</th>
              <th class="num">n / nPrior</th>
              <th>较前窗标注</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    `;
  }

  function renderData(data) {
    clearError();
    const status = data.status || 'no_data';
    const win = Number(data.window) || currentWindow;
    const minSample = Number(data.minSample) || Math.max(10, Math.ceil(win / 2));
    const summary = data.summary || {};

    if (els.meta) {
      const pairInfo = status === 'no_data'
        ? `可算资产对 0/${summary.totalPairs ?? 0}`
        : `可算资产对 ${summary.computedPairs ?? 0}/${summary.totalPairs ?? 0}`;
      els.meta.textContent = `窗口 ${win}日 · 最小样本 ${minSample} · 状态: ${corrStatusLabel(status)} · ${pairInfo} · 历史更新: ${fmtTime(data.updatedAt)}`;
    }

    if (status === 'no_data') {
      if (els.empty) {
        els.empty.innerHTML = `暂无足够日线历史（no_data）：当前 ${esc(win)} 日窗口最小样本门槛为 ${esc(minSample)} 个配对收益，尚无任何资产对可计算相关系数。`;
        els.empty.classList.remove('hidden');
      }
      if (els.matrixWrap) els.matrixWrap.classList.add('hidden');
      if (els.extremesWrap) els.extremesWrap.classList.add('hidden');
    } else {
      if (els.empty) {
        els.empty.classList.add('hidden');
        els.empty.innerHTML = '';
      }
      if (els.matrixWrap) els.matrixWrap.classList.remove('hidden');
      renderLegend();
      renderHeatmap(data);
      renderExtremes(data);
    }

    renderAssetsSummary(data.assets, minSample, win);

    if (els.disclaimer) {
      const meth = data.methodology || {};
      const lines = [
        meth.returnType,
        meth.alignment,
        meth.timezoneNote,
        meth.us10yNote,
        data.disclaimer
      ].filter(Boolean);
      els.disclaimer.textContent = lines.join(' ');
    }
  }

  async function load(manual = false) {
    const seq = ++fetchSeq;
    const win = currentWindow;
    if (els.btnRefresh) els.btnRefresh.disabled = true;
    try {
      const res = await fetch(`/api/macro/correlation?window=${encodeURIComponent(win)}`, { cache: 'no-store' });
      const data = await res.json().catch(() => null);
      if (seq !== fetchSeq) return;
      if (!res.ok) {
        throw new Error(data?.error || `HTTP ${res.status}`);
      }
      if (!data || typeof data !== 'object') {
        throw new Error('响应格式异常');
      }
      renderData(data);
      if (manual && typeof showToast === 'function') {
        showToast('相关矩阵已刷新', `窗口 ${data.window}日 · 状态 ${data.status}`, false);
      }
    } catch (err) {
      if (seq !== fetchSeq) return;
      const msg = err?.message || '请求失败';
      showError(msg);
      if (manual && typeof showToast === 'function') {
        showToast('相关矩阵刷新失败', msg, true);
      }
    } finally {
      if (seq === fetchSeq && els.btnRefresh) {
        els.btnRefresh.disabled = false;
      }
    }
  }

  for (const btn of els.windowBtns) {
    btn.addEventListener('click', () => {
      const next = Number(btn.dataset.corrWindow);
      if (!Number.isFinite(next) || (next !== 20 && next !== 60)) return;
      if (next === currentWindow) return;
      currentWindow = next;
      syncWindowButtons();
      load(false);
    });
  }

  els.btnRefresh?.addEventListener('click', () => {
    load(true);
  });

  syncWindowButtons();
  load(false);

  return {
    refresh: () => load(true)
  };
}
