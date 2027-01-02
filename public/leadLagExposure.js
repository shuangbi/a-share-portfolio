/**
 * Lead-Lag Descriptive Statistics, Portfolio Sector Exposure & Incident Review UI module (#48).
 * Mounted inside the Global Macro tab (#lead-lag-exposure-panel).
 * On-demand only: fetches GET /api/macro/lead-lag-exposure only when the user clicks "计算复盘".
 * All dynamic text is escaped via esc().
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

function isFiniteNum(v) {
  return v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
}

function fmtNum(v, digits = 2, fallback = '—') {
  return isFiniteNum(v) ? Number(v).toFixed(digits) : fallback;
}

function fmtPct(v, showSign = false, fallback = '—') {
  if (!isFiniteNum(v)) return fallback;
  const n = Number(v);
  const sign = showSign && n > 0 ? '+' : '';
  return `${sign}${n.toFixed(2)}%`;
}

function pctColorClass(v) {
  if (!isFiniteNum(v)) return 'muted';
  const n = Number(v);
  if (n > 0) return 'up-text';
  if (n < 0) return 'down-text';
  return 'muted';
}

function outcomeBadgeHtml(outcome) {
  if (outcome === 'hit') return '<span class="badge badge-live">hit</span>';
  if (outcome === 'miss') return '<span class="badge badge-up">miss</span>';
  if (outcome === 'pending') return '<span class="badge badge-sim">pending</span>';
  return '<span class="badge badge-neutral">unknown</span>';
}

function formatTriggerTime(item) {
  if (item?.triggeredAtLocal) return String(item.triggeredAtLocal);
  if (item?.triggerDate) return String(item.triggerDate);
  if (!item?.triggeredAt) return '—';
  const dt = new Date(item.triggeredAt);
  if (Number.isNaN(dt.getTime())) return String(item.triggeredAt).slice(0, 19);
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
    return String(item.triggeredAt).slice(0, 19);
  }
}

function formatExcludedSummary(excludedCounts) {
  if (!excludedCounts || typeof excludedCounts !== 'object') return '';
  const labels = [
    ['intraday', '盘中'],
    ['stale', '陈旧'],
    ['sim', 'sim'],
    ['noData', 'no_data'],
    ['invalidDate', '日期非法'],
    ['missingMove', '缺涨跌/bp'],
    ['noNextTradingDay', '无下交易日'],
    ['supersededByHoliday', '长假被替代']
  ];
  const parts = [];
  for (const [k, label] of labels) {
    const cnt = Number(excludedCounts[k]) || 0;
    if (cnt > 0) parts.push(`${label} ${cnt}`);
  }
  return parts.length > 0 ? parts.join(' / ') : '无排除记录';
}

function renderBucketCell(bucket, isFlat = false) {
  if (!bucket || Number(bucket.count) === 0) {
    return '<span class="muted">0</span>';
  }
  const dagger = bucket.smallBucket ? '<span class="warn-text" title="桶内样本少于5">†</span>' : '';
  const openStr = fmtPct(bucket.meanOpenGapPct, true);
  const closeStr = fmtPct(bucket.meanClosePct, true);
  const hitPart = isFlat
    ? ''
    : ` · 同向 <strong>${fmtPct(bucket.hitRatePct)}</strong>`;
  return `
    <div class="mono" style="font-size:11px;line-height:1.45;white-space:nowrap;">
      <span>n=${esc(bucket.count)}${dagger}</span>${hitPart}
      <div class="muted">开 <span class="${pctColorClass(bucket.meanOpenGapPct)}">${esc(openStr)}</span> / 收 <span class="${pctColorClass(bucket.meanClosePct)}">${esc(closeStr)}</span></div>
    </div>
  `;
}

function renderExposureBlock(exposure) {
  if (!exposure || exposure.status === 'no_data' || !Array.isArray(exposure.items) || exposure.items.length === 0) {
    return `
      <div class="digest-section" style="margin-bottom:12px;">
        <div class="sub-section-title" style="margin-top:0;padding:0;justify-content:space-between;flex-wrap:wrap;gap:6px;">
          <span>1. 持仓板块暴露（申万 L1 · 复盘上下文）</span>
          <span class="badge badge-neutral">no_data</span>
        </div>
        <div class="risk-no-data-box">当前空仓或无有效持仓估值，板块暴露为 no_data（${esc(exposure?.cashExcludedNote || '现金不计入分母')}）。</div>
      </div>
    `;
  }

  const headBadges = [];
  if (Number(exposure.unmappedCount) > 0) {
    headBadges.push(`<span class="badge badge-sim">未分类 ${fmtPct(exposure.unmappedPct)} (${esc(exposure.unmappedCount)}只)</span>`);
  }
  if (Number(exposure.costFallbackCount) > 0) {
    const names = Array.isArray(exposure.costFallbackNames) ? exposure.costFallbackNames.join('、') : '';
    headBadges.push(`<span class="badge badge-sim" title="${esc(names)}">成本回退 ${esc(exposure.costFallbackCount)} 只</span>`);
  }
  if (Number(exposure.unvaluedCount) > 0) {
    headBadges.push(`<span class="badge badge-neutral">无价排除 ${esc(exposure.unvaluedCount)} 只</span>`);
  }

  const barsHtml = exposure.items.map((item, idx) => {
    const pct = isFiniteNum(item.weightPct) ? Math.max(0, Math.min(100, Number(item.weightPct))) : 0;
    const color = item.isUnclassified ? '#64748b' : BAR_COLORS[idx % (BAR_COLORS.length - 1)];
    const unclassifiedTag = item.isUnclassified ? '<span class="risk-inline-tag warn">未分类</span>' : '';
    const fallbackTag = Number(item.costFallbackCount) > 0
      ? `<span class="risk-inline-tag">含${esc(item.costFallbackCount)}按成本</span>`
      : '';
    return `
      <div class="risk-bar-row" title="成分：${esc((item.names || []).join('、'))}">
        <div class="risk-bar-meta">
          <span class="risk-bar-name">
            <span class="legend-dot" style="background:${color};flex-shrink:0;"></span>
            <span>${esc(item.name || '未分类')}</span>
            <span class="muted mono">(${esc(item.count ?? 0)}只)</span>
            ${unclassifiedTag}
            ${fallbackTag}
          </span>
          <span class="mono"><strong>${esc(fmtPct(item.weightPct))}</strong></span>
        </div>
        <div class="risk-bar-track">
          <div class="risk-bar-fill" style="width:${pct.toFixed(2)}%;background:${color};"></div>
        </div>
      </div>
    `;
  }).join('');

  const top3Names = Array.isArray(exposure.top3Sectors) && exposure.top3Sectors.length > 0
    ? exposure.top3Sectors.map(s => `${s.name}(${fmtPct(s.weightPct)})`).join('、')
    : '无已分类板块入选';

  return `
    <div class="digest-section" style="margin-bottom:12px;">
      <div class="sub-section-title" style="margin-top:0;padding:0;justify-content:space-between;flex-wrap:wrap;gap:6px;">
        <span>1. 持仓板块暴露（申万 L1 · 复用组合风险计算）</span>
        <div class="btn-row" style="gap:5px;flex-wrap:wrap;">${headBadges.join('')}</div>
      </div>
      <div class="digest-mini-grid" style="margin:8px 0;">
        <div class="ind-card">
          <div class="ind-label">板块 HHI</div>
          <div class="ind-val mono">${esc(fmtNum(exposure.hhi, 2))}</div>
          <div class="muted" style="font-size:11px;">Σ weightPct² (0-10000)</div>
        </div>
        <div class="ind-card">
          <div class="ind-label">Top 1 板块权重</div>
          <div class="ind-val mono">${esc(fmtPct(exposure.top1WeightPct))}</div>
          <div class="muted" style="font-size:11px;">含未分类占比</div>
        </div>
        <div class="ind-card">
          <div class="ind-label">Top 3 板块权重</div>
          <div class="ind-val mono">${esc(fmtPct(exposure.top3WeightPct))}</div>
          <div class="muted" style="font-size:11px;">前3合计</div>
        </div>
        <div class="ind-card">
          <div class="ind-label">入选领先滞后板块</div>
          <div class="muted" style="font-size:11px;margin-top:4px;line-height:1.4;">${esc(top3Names)}</div>
        </div>
      </div>
      <div class="risk-bars-list">${barsHtml}</div>
      <div class="muted" style="font-size:11px;margin-top:6px;">
        ${esc(exposure.cashExcludedNote || '现金不计入分母')} · 已映射 ${esc(exposure.mappedCount ?? 0)} 只 · 未分类 ${esc(exposure.unmappedCount ?? 0)} 只${Number(exposure.unmappedCount) > 0 ? `（${esc(fmtPct(exposure.unmappedPct))}）` : ''} · 成本回退 ${esc(exposure.costFallbackCount ?? 0)} 只
      </div>
    </div>
  `;
}

function renderLeadLagTableRows(rows) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return '<tr><td colspan="7" class="empty-state">暂无资产行</td></tr>';
  }
  const renderGroupHeader = (label, colSpan = 7) => `
    <tr>
      <td colspan="${colSpan}" class="muted" style="font-size:11px;font-weight:600;padding:6px 8px;background:rgba(148,163,184,0.08);">
        ${esc(label)}
      </td>
    </tr>
  `;

  const renderRow = row => {
    const threshText = row.unit === 'bp'
      ? `±${fmtNum(row.threshold, 0)}bp`
      : `±${fmtNum(row.threshold, 1)}%`;
    const invTag = row.inverse ? ' <span class="muted" style="font-size:10px;" title="方向不翻转，上涨偏空含义见脚注">反向含义</span>' : '';
    const pendingText = Number(row.pendingTarget) > 0
      ? `<div class="muted mono" style="font-size:10px;">pending ${esc(row.pendingTarget)}</div>`
      : '';

    let statusBadge = '<span class="badge badge-live">ok</span>';
    if (row.status === 'no_data') {
      statusBadge = '<span class="badge badge-neutral">no_data</span>';
    } else if (row.status === 'insufficient') {
      statusBadge = '<span class="badge badge-sim">样本不足(n&lt;20)，不下结论</span>';
    }

    const bigDagger = row.bigMove?.smallBucket ? '<span class="warn-text">†</span>' : '';
    const calmDagger = row.calm?.smallBucket ? '<span class="warn-text">†</span>' : '';
    const volText = row.n > 0
      ? `<div class="mono" style="font-size:11px;line-height:1.45;white-space:nowrap;">
          <div>大波 ${esc(fmtPct(row.bigMove?.meanAbsOpenGapPct))} (${esc(row.bigMove?.count ?? 0)}${bigDagger})</div>
          <div class="muted">平稳 ${esc(fmtPct(row.calm?.meanAbsOpenGapPct))} (${esc(row.calm?.count ?? 0)}${calmDagger})</div>
        </div>`
      : '<span class="muted">—</span>';

    return `
      <tr>
        <td style="white-space:nowrap;">
          <strong>${esc(row.name || row.assetId)}</strong>
          <span class="muted mono" style="font-size:11px;">${esc(row.assetId)}</span>
          <div class="muted mono" style="font-size:10px;">阈值 ${esc(threshText)}${invTag}</div>
        </td>
        <td class="num mono">${esc(row.n ?? 0)}${pendingText}</td>
        <td>${renderBucketCell(row.buckets?.up, false)}</td>
        <td>${renderBucketCell(row.buckets?.down, false)}</td>
        <td>${renderBucketCell(row.buckets?.flat, true)}</td>
        <td>${volText}</td>
        <td style="white-space:nowrap;">${statusBadge}</td>
      </tr>
    `;
  };

  const overnight = rows.filter(r => r.group === 'overnight');
  const apac = rows.filter(r => r.group === 'apac');
  const parts = [];
  if (overnight.length > 0) {
    parts.push(renderGroupHeader('隔夜组（欧美市场 / 商品 / 汇率 / 利率 / 波动率 → 次一 A 股交易日）'));
    parts.push(...overnight.map(renderRow));
  }
  if (apac.length > 0) {
    parts.push(renderGroupHeader('亚太组（收盘在 A 股收盘后，同样映射次一 A 股交易日）'));
    parts.push(...apac.map(renderRow));
  }
  return parts.join('');
}

function renderLeadLagBlock(data, activeTargetId) {
  const ll = data?.leadLag || {};
  const meta = data?.meta || {};
  const idxTarget = ll.index || {};
  const sectorItems = Array.isArray(ll.sectors?.items) ? ll.sectors.items : [];

  const targets = [
    { id: idxTarget.targetId || 'sh000001', label: idxTarget.targetName || '上证指数', type: 'index', payload: idxTarget },
    ...sectorItems.map(it => ({
      id: it.targetId,
      label: `${it.targetName} (${fmtPct(it.weightPct)})`,
      type: 'sector',
      payload: it
    }))
  ];
  const selected = targets.find(t => t.id === activeTargetId) || targets[0];

  const tabsHtml = targets.map(t => {
    const activeCls = t.id === selected.id ? 'active' : '';
    const dot = t.payload?.status === 'no_data' ? ' · 无数据' : '';
    return `<button type="button" class="chip-btn ${activeCls}" data-ll-target="${esc(t.id)}">${esc(t.label)}${esc(dot)}</button>`;
  }).join('');

  let targetMetaHtml = '';
  let contentHtml = '';

  if (selected.type === 'index') {
    const src = selected.payload?.source || meta.indexSource || 'no_data';
    targetMetaHtml = `目标：上证指数 (${esc(meta.indexSymbol || 'sh000001')}) · 数据源 ${esc(src)} · 有效目标日 ${esc(meta.indexTargetDays ?? 0)}`;
  } else {
    const s = selected.payload || {};
    const excl = s.excludedConstituents || {};
    const exclCount = (Number(excl.sim) || 0) + (Number(excl.noData) || 0) + (Number(excl.insufficient) || 0) + (Number(excl.failed) || 0);
    targetMetaHtml = `目标：${esc(s.targetName)} · 有效成分 ${esc(s.validConstituentCount ?? 0)}/${esc(s.totalConstituentCount ?? 0)}（排除 ${esc(exclCount)}）· 有效日 ${esc(s.validDayCount ?? 0)} / 缺口日 ${esc(s.excludedDayCount ?? 0)} · ${esc(s.note || meta.sectorNote || '')}`;
  }

  if (selected.payload?.status === 'no_data') {
    const reason = selected.payload?.reason
      || (selected.type === 'sector' ? '该板块有效成分日线不足（需当日至少3只）或无可对齐样本' : '暂无可对齐样本');
    contentHtml = `<div class="risk-no-data-box"><strong>no_data</strong> · ${esc(reason)}</div>`;
  } else {
    contentHtml = `
      <div class="table-wrap" style="margin-top:8px;">
        <table class="data-table">
          <thead>
            <tr>
              <th>资产（固定序，不排名）</th>
              <th class="num">样本 n</th>
              <th>上涨桶 (up &gt; 阈值)</th>
              <th>下跌桶 (down &lt; -阈值)</th>
              <th>平稳桶 (flat)</th>
              <th>|开盘跳空| 对比</th>
              <th>状态</th>
            </tr>
          </thead>
          <tbody>${renderLeadLagTableRows(selected.payload?.rows || [])}</tbody>
        </table>
      </div>
    `;
  }

  const excludedAssetsText = Array.isArray(meta.excludedAssets) && meta.excludedAssets.length > 0
    ? meta.excludedAssets.map(a => `${a.id}(${a.name})：${a.reason}`).join('；')
    : '';
  const exclSummary = formatExcludedSummary(meta.excludedCounts);

  const sectorNoDataBanner = sectorItems.length === 0 && ll.sectors?.reason
    ? `<div class="muted" style="font-size:11px;margin-top:6px;">板块目标状态：no_data（${esc(ll.sectors.reason)}）</div>`
    : '';

  return `
    <div class="digest-section" style="margin-bottom:12px;">
      <div class="sub-section-title" style="margin-top:0;padding:0;justify-content:space-between;flex-wrap:wrap;gap:6px;">
        <span>2. 领先滞后描述性统计（固定资产序 · 不按同向率排名 · 不算相关系数）</span>
        <div class="btn-row" style="gap:5px;flex-wrap:wrap;">${tabsHtml}</div>
      </div>
      <div class="muted" style="font-size:11px;margin-top:6px;">${targetMetaHtml}</div>
      ${sectorNoDataBanner}
      ${contentHtml}
      <div class="muted" style="font-size:11px;line-height:1.55;margin-top:8px;">
        <div><strong>排除记录统计</strong>：${esc(exclSummary)} · † 表示桶内样本 &lt; 5。</div>
        ${excludedAssetsText ? `<div><strong>排除资产</strong>：${esc(excludedAssetsText)}</div>` : ''}
        <div><strong>方向脚注</strong>：${esc(meta.directionNote || '')}</div>
        <div><strong>阈值口径</strong>：US10Y 按 bp（close - prevClose）×100，阈值 ±5bp；VIX ±3%；其余 ±0.5%。</div>
      </div>
    </div>
  `;
}

function renderIncidentGroupRows(groups) {
  if (!Array.isArray(groups) || groups.length === 0) {
    return '<span class="muted">—</span>';
  }
  return groups.map(g => {
    const dagger = g.smallBucket ? '<span class="warn-text">†</span>' : '';
    const rate = g.n > 0 ? fmtPct(g.hitRatePct) : '—';
    return `<span class="risk-inline-tag" style="margin-right:4px;margin-bottom:4px;display:inline-block;">${esc(g.label)}: n=${esc(g.n)}${dagger} · ${esc(rate)}</span>`;
  }).join('');
}

function renderIncidentReviewBlock(review) {
  if (!review) {
    return `
      <div class="digest-section">
        <div class="sub-section-title" style="margin-top:0;padding:0;">3. 异动复盘日志（只读派生）</div>
        <div class="risk-no-data-box">暂无异动复盘数据</div>
      </div>
    `;
  }

  const s = review.summary || {};
  const smallBadge = s.smallBucket ? ' <span class="warn-text">†</span>' : '';
  const statusBadge = review.status === 'ok'
    ? '<span class="badge badge-live">ok</span>'
    : review.status === 'insufficient'
      ? '<span class="badge badge-sim">样本不足</span>'
      : review.status === 'pending'
        ? '<span class="badge badge-sim">待目标日</span>'
        : '<span class="badge badge-neutral">no_data</span>';

  const recentRows = Array.isArray(review.recent) && review.recent.length > 0
    ? review.recent.map(it => {
        const comboText = Array.isArray(it.linkageCombo) && it.linkageCombo.length > 0
          ? it.linkageCombo.join(' + ')
          : '—';
        const dirText = it.direction === 'up' ? 'up' : (it.direction === 'down' ? 'down' : '—');
        return `
          <tr>
            <td class="mono" style="white-space:nowrap;font-size:11px;">${esc(formatTriggerTime(it))}</td>
            <td style="white-space:nowrap;">${esc(it.name || it.assetId)} <span class="muted mono" style="font-size:10px;">${esc(it.assetId)}</span></td>
            <td class="mono">${esc(dirText)}</td>
            <td style="white-space:nowrap;font-size:11px;">${esc(it.ruleTypeLabel || it.ruleType)}</td>
            <td class="mono" style="font-size:11px;">${esc(comboText)}</td>
            <td class="num mono ${pctColorClass(it.openGapPct)}">${esc(fmtPct(it.openGapPct, true))}</td>
            <td class="num mono ${pctColorClass(it.closePct)}">${esc(fmtPct(it.closePct, true))}</td>
            <td>${outcomeBadgeHtml(it.outcome)}</td>
          </tr>
        `;
      }).join('')
    : '<tr><td colspan="8" class="empty-state">暂无异动记录</td></tr>';

  return `
    <div class="digest-section">
      <div class="sub-section-title" style="margin-top:0;padding:0;justify-content:space-between;flex-wrap:wrap;gap:6px;">
        <span>3. 异动复盘日志（只读派生 · 最近 20 条）</span>
        ${statusBadge}
      </div>
      <div class="digest-mini-grid" style="margin:8px 0;">
        <div class="ind-card">
          <div class="ind-label">记录总数</div>
          <div class="ind-val mono">${esc(s.total ?? 0)}</div>
          <div class="muted mono" style="font-size:11px;">未知方向 ${esc(s.unknownCount ?? 0)}</div>
        </div>
        <div class="ind-card">
          <div class="ind-label">已兑现样本</div>
          <div class="ind-val mono">${esc(s.resolvedCount ?? 0)}${smallBadge}</div>
          <div class="muted mono" style="font-size:11px;">hit ${esc(s.hitCount ?? 0)} / miss ${esc(s.missCount ?? 0)}</div>
        </div>
        <div class="ind-card">
          <div class="ind-label">pending 待目标日</div>
          <div class="ind-val mono">${esc(s.pendingCount ?? 0)}</div>
          <div class="muted" style="font-size:11px;">不用最新价冒充</div>
        </div>
        <div class="ind-card">
          <div class="ind-label">整体同向率 / 次日均收</div>
          <div class="ind-val mono">${esc(fmtPct(s.hitRatePct))}</div>
          <div class="muted mono" style="font-size:11px;">均收 <span class="${pctColorClass(s.avgClosePct)}">${esc(fmtPct(s.avgClosePct, true))}</span></div>
        </div>
      </div>

      <div class="muted" style="font-size:11px;line-height:1.7;margin-bottom:8px;">
        <div><strong>按规则</strong>：${renderIncidentGroupRows(review.groups?.byRuleType)}</div>
        <div><strong>按方向</strong>：${renderIncidentGroupRows(review.groups?.byDirection)}</div>
        <div><strong>按印证</strong>：${renderIncidentGroupRows(review.groups?.byLinkage)}</div>
      </div>

      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>触发时间</th>
              <th>资产</th>
              <th>方向</th>
              <th>规则</th>
              <th>印证组合</th>
              <th class="num">次日开盘</th>
              <th class="num">次日收盘</th>
              <th>兑现</th>
            </tr>
          </thead>
          <tbody>${recentRows}</tbody>
        </table>
      </div>
      <div class="muted" style="font-size:11px;margin-top:6px;">
        ${esc(review.survivorshipNote || '')}
      </div>
    </div>
  `;
}

export function initLeadLagExposure({ showToast } = {}) {
  const btn = document.getElementById('btn-calc-lead-lag-exposure');
  const bodyEl = document.getElementById('lead-lag-exposure-body');
  const badgeEl = document.getElementById('lead-lag-status-badge');
  const metaEl = document.getElementById('lead-lag-meta');
  const errEl = document.getElementById('lead-lag-exposure-error');

  if (!btn || !bodyEl) return;

  let inFlight = false;
  let lastData = null;
  let activeTargetId = 'sh000001';

  function setBadge(status) {
    if (!badgeEl) return;
    if (status === 'loading') {
      badgeEl.className = 'badge badge-info';
      badgeEl.textContent = '计算中...';
    } else if (status === 'ok') {
      badgeEl.className = 'badge badge-live';
      badgeEl.textContent = '已计算';
    } else if (status === 'no_data') {
      badgeEl.className = 'badge badge-neutral';
      badgeEl.textContent = 'no_data';
    } else if (status === 'error') {
      badgeEl.className = 'badge badge-up';
      badgeEl.textContent = '计算失败';
    } else {
      badgeEl.className = 'badge badge-neutral';
      badgeEl.textContent = '待计算';
    }
  }

  function render(data) {
    const overallStatus = data?.leadLag?.status === 'ok' || data?.exposure?.status === 'ok' || data?.incidentReview?.status === 'ok'
      ? 'ok'
      : 'no_data';
    setBadge(overallStatus);

    if (metaEl) {
      const tsStr = data?.generatedAt
        ? new Date(data.generatedAt).toLocaleTimeString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' })
        : '';
      metaEl.textContent = `窗口 ${data?.windowDays ?? 60} 日 · 行情源 ${data?.quoteSource || 'empty'}${tsStr ? ` · ${tsStr}` : ''}`;
    }

    const disclaimerHtml = `<div class="muted" style="font-size:11px;margin-top:10px;line-height:1.5;">${esc(data?.disclaimer || '')}</div>`;
    bodyEl.innerHTML = `
      ${renderExposureBlock(data?.exposure)}
      ${renderLeadLagBlock(data, activeTargetId)}
      ${renderIncidentReviewBlock(data?.incidentReview)}
      ${disclaimerHtml}
    `;
  }

  async function runCalculation() {
    if (inFlight) return;
    inFlight = true;
    btn.disabled = true;
    btn.textContent = '计算中...';
    setBadge('loading');
    errEl?.classList.add('hidden');
    if (errEl) errEl.textContent = '';

    try {
      const res = await fetch(`/api/macro/lead-lag-exposure?_t=${Date.now()}`, { cache: 'no-store' });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      if (!data || typeof data !== 'object') throw new Error('响应格式异常');
      lastData = data;
      activeTargetId = data?.leadLag?.index?.targetId || 'sh000001';
      render(data);
    } catch (err) {
      const msg = err?.message || '请求失败';
      setBadge('error');
      if (errEl) {
        errEl.textContent = `领先滞后与暴露复盘计算失败：${msg}`;
        errEl.classList.remove('hidden');
      }
      showToast?.('复盘计算失败', msg, true);
    } finally {
      inFlight = false;
      btn.disabled = false;
      btn.textContent = '计算复盘';
    }
  }

  btn.addEventListener('click', runCalculation);

  bodyEl.addEventListener('click', e => {
    const tabBtn = e.target.closest('[data-ll-target]');
    if (!tabBtn || !lastData) return;
    activeTargetId = tabBtn.dataset.llTarget;
    render(lastData);
  });
}
