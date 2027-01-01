/**
 * A-Share T+0 Intraday Replay Trainer & Performance Statistics Module.
 */

const FEE_CONFIG = {
  commissionRate: 0.00025,
  minCommission: 5.0,
  stampDutyRate: 0.0005,
  transferFeeRate: 0.00001
};

function round(n, digits = 2) {
  const p = 10 ** digits;
  return Math.round(n * p) / p;
}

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

function fmtMoney(v, sign = false) {
  if (!isFiniteNum(v)) return '—';
  const n = Number(v);
  const abs = Math.abs(n).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (sign) return n > 0 ? `+¥${abs}` : n < 0 ? `-¥${abs}` : `¥${abs}`;
  return n < 0 ? `-¥${abs}` : `¥${abs}`;
}

function calcTradeFee(side, price, quantity) {
  const grossAmount = round(price * quantity, 2);
  const commission = round(Math.max(FEE_CONFIG.minCommission, grossAmount * FEE_CONFIG.commissionRate), 2);
  const stampDuty = side === 'SELL' ? round(grossAmount * FEE_CONFIG.stampDutyRate, 2) : 0;
  const transferFee = round(grossAmount * FEE_CONFIG.transferFeeRate, 2);
  return {
    grossAmount,
    commission,
    stampDuty,
    transferFee,
    totalFee: round(commission + stampDuty + transferFee, 2)
  };
}

function computeT0Metrics(account, prevClose, currentPrice) {
  const S0 = account.initialBaseShares;
  const C0 = account.initialCash;
  const S1 = account.availableSellShares + account.todayBuyShares;
  const C1 = account.cash;

  const initialEquity = round(C0 + S0 * prevClose, 2);
  const finalEquity = round(C1 + S1 * currentPrice, 2);
  const totalDayPnl = round(finalEquity - initialEquity, 2);
  const holdPnl = round(S0 * (currentPrice - prevClose), 2);
  const t0Pnl = round(totalDayPnl - holdPnl, 2);
  const holdingNotional = round(S0 * prevClose, 2);
  const t0ReturnPct = holdingNotional > 0 ? round((t0Pnl / holdingNotional) * 100, 3) : 0;
  const costReductionPerShare = S0 > 0 ? round(t0Pnl / S0, 4) : 0;

  return {
    currentTotalShares: S1,
    holdPnl,
    t0Pnl,
    t0ReturnPct,
    costReductionPerShare,
    totalDayPnl,
    totalFees: account.totalFees,
    tradeCount: account.trades.length
  };
}

function renderPriorCandlesSvg(container, candles) {
  if (!candles || candles.length < 2) {
    container.innerHTML = '<div class="empty-state">暂无前日K线参考数据</div>';
    return;
  }
  const w = 440;
  const h = 210;
  const padL = 8;
  const padR = 46;
  const padT = 12;
  const padB = 18;

  const maxP = Math.max(...candles.map(c => c.high));
  const minP = Math.min(...candles.map(c => c.low));
  const span = maxP - minP || 1;
  const toX = i => padL + (i / (candles.length - 1)) * (w - padL - padR);
  const toY = p => padT + ((maxP - p) / span) * (h - padT - padB);
  const barW = Math.max(3, Math.floor((w - padL - padR) / candles.length * 0.58));

  let svg = `<svg viewBox="0 0 ${w} ${h}" width="100%" height="210">`;
  for (let g = 0; g <= 3; g++) {
    const p = minP + (span * g) / 3;
    const y = toY(p);
    svg += `<line x1="${padL}" y1="${y}" x2="${w - padR}" y2="${y}" stroke="rgba(148,163,184,0.12)" stroke-dasharray="3,3"/>`;
    svg += `<text x="${w - padR + 4}" y="${y + 3}" fill="#94a3b8" font-size="9" class="mono">${fmtNum(p)}</text>`;
  }

  candles.forEach((c, i) => {
    const x = toX(i);
    const col = c.close >= c.open ? 'var(--up)' : 'var(--down)';
    const top = Math.min(toY(c.open), toY(c.close));
    const bh = Math.max(1.5, Math.abs(toY(c.open) - toY(c.close)));
    svg += `<line x1="${x}" y1="${toY(c.high)}" x2="${x}" y2="${toY(c.low)}" stroke="${col}" stroke-width="1"/>`;
    svg += `<rect x="${x - barW / 2}" y="${top}" width="${barW}" height="${bh}" fill="${col}"/>`;
  });
  svg += `</svg>`;
  container.innerHTML = svg;
}

function renderReplaySvg(container, session, currentIdx, trades) {
  const allPts = session?.points || [];
  if (!allPts.length) {
    container.innerHTML = '<div class="empty-state">请点击「🎲 双盲随机抽题」开始练习</div>';
    return;
  }

  const visible = allPts.slice(0, currentIdx + 1);
  const totalSlots = Math.max(allPts.length, 240);
  const w = 520;
  const h = 210;
  const padL = 8;
  const padR = 46;
  const padT = 14;
  const padB = 18;

  const prices = visible.flatMap(p => [p.close, p.vwap || p.close]);
  prices.push(session.prevClose);
  const maxP = Math.max(...prices);
  const minP = Math.min(...prices);
  const span = maxP - minP || 1;

  const toX = i => padL + (i / (totalSlots - 1)) * (w - padL - padR);
  const toY = p => padT + ((maxP - p) / span) * (h - padT - padB);

  let svg = `<svg viewBox="0 0 ${w} ${h}" width="100%" height="210">`;
  const yRef = toY(session.prevClose);
  svg += `<line x1="${padL}" y1="${yRef}" x2="${w - padR}" y2="${yRef}" stroke="rgba(148,163,184,0.35)" stroke-dasharray="4,3"/>`;
  svg += `<text x="${w - padR + 4}" y="${yRef + 3}" fill="#94a3b8" font-size="9" class="mono">${fmtNum(session.prevClose)}</text>`;
  svg += `<text x="${w - padR + 4}" y="${padT + 8}" fill="var(--up)" font-size="9" class="mono">${fmtNum(maxP)}</text>`;
  svg += `<text x="${w - padR + 4}" y="${h - padB}" fill="var(--down)" font-size="9" class="mono">${fmtNum(minP)}</text>`;

  const vwapPts = visible.map((p, i) => `${toX(i).toFixed(1)},${toY(p.vwap || p.close).toFixed(1)}`).join(' ');
  const pricePts = visible.map((p, i) => `${toX(i).toFixed(1)},${toY(p.close).toFixed(1)}`).join(' ');
  svg += `<polyline fill="none" stroke="#f59e0b" stroke-width="1.2" stroke-dasharray="3,3" points="${vwapPts}"/>`;
  svg += `<polyline fill="none" stroke="#3b82f6" stroke-width="1.8" points="${pricePts}"/>`;

  const last = visible[visible.length - 1];
  svg += `<circle cx="${toX(visible.length - 1)}" cy="${toY(last.close)}" r="3.5" fill="#60a5fa"/>`;

  for (const tr of trades) {
    if (tr.barIndex > currentIdx) continue;
    const x = toX(tr.barIndex);
    const y = toY(tr.price);
    const isBuy = tr.side === 'BUY';
    const cy = isBuy ? y + 11 : y - 11;
    const col = isBuy ? '#ef4444' : '#10b981';
    svg += `<circle cx="${x}" cy="${cy}" r="6.5" fill="${col}"/>`;
    svg += `<text x="${x}" y="${cy + 3}" text-anchor="middle" fill="#fff" font-size="8.5" font-weight="700">${isBuy ? 'B' : 'S'}</text>`;
  }

  svg += `</svg>`;
  container.innerHTML = svg;
}

export function initT0Trainer({ showToast }) {
  let session = null;
  let barIdx = 0;
  let playing = false;
  let playTimer = null;
  let revealIdentity = false;
  let settled = false;
  let account = null;
  let lastHistoryOkStr = '';

  const els = {
    subWork: document.getElementById('t0-subtab-work'),
    subHist: document.getElementById('t0-subtab-hist'),
    viewWork: document.getElementById('t0-view-work'),
    viewHist: document.getElementById('t0-view-history'),
    identityBadge: document.getElementById('t0-identity-badge'),
    btnReveal: document.getElementById('t0-btn-reveal'),
    btnBlind: document.getElementById('t0-btn-blind'),
    customSym: document.getElementById('t0-custom-symbol'),
    customDate: document.getElementById('t0-custom-date'),
    btnCustom: document.getElementById('t0-btn-custom'),
    priorMeta: document.getElementById('t0-prior-meta'),
    priorChart: document.getElementById('t0-prior-chart'),
    replayMeta: document.getElementById('t0-replay-meta'),
    replayChart: document.getElementById('t0-replay-chart'),
    barReadout: document.getElementById('t0-bar-readout'),
    btnStep1: document.getElementById('t0-step-1'),
    btnStep5: document.getElementById('t0-step-5'),
    btnStep15: document.getElementById('t0-step-15'),
    btnPlay: document.getElementById('t0-play-toggle'),
    speedSelect: document.getElementById('t0-speed'),
    btnSettle: document.getElementById('t0-settle'),
    accountStats: document.getElementById('t0-account-stats'),
    orderQty: document.getElementById('t0-order-qty'),
    btnQtyHalf: document.getElementById('t0-qty-half'),
    btnQtyAll: document.getElementById('t0-qty-all'),
    btnBuy: document.getElementById('t0-btn-buy'),
    btnSell: document.getElementById('t0-btn-sell'),
    metricsGrid: document.getElementById('t0-metrics-grid'),
    fillsTbody: document.getElementById('t0-fills-tbody'),
    histSummary: document.getElementById('t0-history-summary'),
    histTbody: document.getElementById('t0-history-tbody'),
    btnClearHist: document.getElementById('t0-clear-history')
  };

  function stopPlay() {
    playing = false;
    if (playTimer) {
      clearInterval(playTimer);
      playTimer = null;
    }
    if (els.btnPlay) els.btnPlay.textContent = '▶ 自动播放 (Space)';
  }

  function renderWorkbench() {
    if (!session || !account) return;

    const limits = session.priceLimits || {};
    const limitPct = limits.limitPct ?? '—';
    const showName = settled || revealIdentity || session.mode === 'custom';
    els.identityBadge.textContent = showName
      ? `${session.stockName || '—'} (${session.code || '—'}) · ${session.tradeDate || '—'} · ${session.source || '—'}`
      : `双盲隐藏 · 神秘个股 (??????) · 涨跌停 ±${limitPct}%`;
    els.btnReveal.classList.toggle('hidden', showName);

    const bar = session.points?.[barIdx];
    if (!bar) return;
    const hasPrev = isFiniteNum(session.prevClose) && Number(session.prevClose) > 0;
    const hasClose = isFiniteNum(bar.close);
    const chgPct = hasPrev && hasClose ? ((Number(bar.close) - Number(session.prevClose)) / Number(session.prevClose)) * 100 : null;
    const chgCls = chgPct === null ? 'flat' : chgPct > 0 ? 'up' : chgPct < 0 ? 'down' : 'flat';

    const barTime = String(bar.t || '').slice(-5) || '—';
    els.replayMeta.textContent = `${barIdx + 1} / ${session.points.length} · ${barTime}`;
    els.barReadout.innerHTML = `
      现价 <strong class="${chgCls}">${hasClose ? `¥${fmtNum(bar.close)}` : '—'} (${chgPct !== null ? `${chgPct >= 0 ? '+' : ''}${chgPct.toFixed(2)}%` : '—'})</strong>
      · VWAP ${isFiniteNum(bar.vwap) ? `¥${fmtNum(bar.vwap)}` : '—'}
      · RSI5 ${bar.rsi5 ?? '—'} / RSI14 ${bar.rsi14 ?? '—'}
    `;

    renderReplaySvg(els.replayChart, session, barIdx, account.trades);

    els.accountStats.innerHTML = `
      <span>可用现金: <strong>${fmtMoney(account.cash)}</strong></span>
      <span>可卖底仓: <strong>${account.availableSellShares ?? '—'}</strong> 股</span>
      <span>今日买入(T+1锁定): <strong>${account.todayBuyShares ?? '—'}</strong> 股</span>
      <span>涨跌停: <strong class="up">${fmtNum(limits.upLimit)}</strong> / <strong class="down">${fmtNum(limits.downLimit)}</strong></span>
    `;

    const m = computeT0Metrics(account, session.prevClose, bar.close);
    const t0Cls = m.t0Pnl > 0 ? 'up' : m.t0Pnl < 0 ? 'down' : 'flat';
    const holdCls = m.holdPnl > 0 ? 'up' : m.holdPnl < 0 ? 'down' : 'flat';
    const t0RetTxt = isFiniteNum(m.t0ReturnPct) ? `${Number(m.t0ReturnPct) >= 0 ? '+' : ''}${m.t0ReturnPct}%` : '—';
    els.metricsGrid.innerHTML = `
      <div class="digest-mini-card"><div class="muted" style="font-size:11px;">做T净收益</div><div class="mono ${t0Cls}" style="font-weight:700;">${fmtMoney(m.t0Pnl, true)} (${t0RetTxt})</div></div>
      <div class="digest-mini-card"><div class="muted" style="font-size:11px;">每股降本</div><div class="mono ${t0Cls}" style="font-weight:700;">${isFiniteNum(m.costReductionPerShare) ? `¥${fmtNum(m.costReductionPerShare, 3)}/股` : '—'}</div></div>
      <div class="digest-mini-card"><div class="muted" style="font-size:11px;">持股不动</div><div class="mono ${holdCls}" style="font-weight:700;">${fmtMoney(m.holdPnl, true)}</div></div>
      <div class="digest-mini-card"><div class="muted" style="font-size:11px;">规费合计</div><div class="mono" style="font-weight:700;">${fmtMoney(m.totalFees)}</div></div>
    `;

    if (!account.trades.length) {
      els.fillsTbody.innerHTML = '<tr><td colspan="5" class="muted">暂无做T成交</td></tr>';
    } else {
      els.fillsTbody.innerHTML = [...account.trades].reverse().map(t => `
        <tr>
          <td class="mono">${esc(String(t.t || '').slice(-5) || '—')}</td>
          <td><span class="pct-pill ${t.side === 'BUY' ? 'up' : 'down'}">${t.side === 'BUY' ? '买入' : '卖出'}</span></td>
          <td class="num mono">${fmtNum(t.price)}</td>
          <td class="num mono">${t.quantity ?? '—'}</td>
          <td class="num mono">${fmtNum(t.fee)}</td>
        </tr>
      `).join('');
    }
  }

  async function drawSession(mode = 'blind') {
    stopPlay();
    settled = false;
    revealIdentity = mode === 'custom';
    try {
      const payload = {
        mode,
        symbol: els.customSym.value.trim(),
        tradeDate: els.customDate.value.trim()
      };
      const res = await fetch('/api/t0/draw', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      if (!data || !Array.isArray(data.points) || !data.points.length) {
        throw new Error('抽题返回分时数据为空');
      }

      session = data;
      barIdx = Math.min(14, session.points.length - 1);
      const baseShares = 2000;
      const prevCloseNum = isFiniteNum(session.prevClose) ? Number(session.prevClose) : 0;
      const baseCash = round(Math.max(80000, prevCloseNum * baseShares), 0);
      account = {
        initialBaseShares: baseShares,
        initialCash: baseCash,
        availableSellShares: baseShares,
        todayBuyShares: 0,
        todaySellShares: 0,
        cash: baseCash,
        totalFees: 0,
        trades: []
      };

      els.priorMeta.textContent = `昨收 ${isFiniteNum(session.prevClose) ? `¥${fmtNum(session.prevClose)}` : '—'} · 涨跌停 ±${session.priceLimits?.limitPct ?? '—'}%`;
      renderPriorCandlesSvg(els.priorChart, session.priorDailyCandles);
      renderWorkbench();
      showToast('已发题', mode === 'blind' ? '双盲题目已就绪，请开始盘中做T' : `${session.stockName} (${session.tradeDate}) 已加载`);
    } catch (err) {
      showToast('抽题失败', err.message, true);
    }
  }

  async function settleSession() {
    if (!session || !account || settled) return;
    stopPlay();
    barIdx = session.points.length - 1;
    settled = true;
    revealIdentity = true;
    renderWorkbench();

    const closePrice = session.points[barIdx].close;
    const m = computeT0Metrics(account, session.prevClose, closePrice);
    const dayChangePct = session.prevClose > 0 ? round(((closePrice - session.prevClose) / session.prevClose) * 100, 2) : 0;

    try {
      const res = await fetch('/api/t0/records', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId: session.sessionId,
          mode: session.mode,
          tsCode: session.symbol,
          stockName: session.stockName,
          tradeDate: session.tradeDate,
          prevClose: session.prevClose,
          closePrice,
          dayChangePct,
          baseShares: account.initialBaseShares,
          initialCash: account.initialCash,
          finalShares: m.currentTotalShares,
          finalCash: account.cash,
          totalFees: m.totalFees,
          tradeCount: m.tradeCount,
          t0Pnl: m.t0Pnl,
          t0ReturnPct: m.t0ReturnPct,
          costReductionPerShare: m.costReductionPerShare,
          holdPnl: m.holdPnl,
          totalDayPnl: m.totalDayPnl,
          trades: account.trades
        })
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => null);
        throw new Error(errData?.error || `HTTP ${res.status}`);
      }
      showToast('收盘结算完成', `揭晓：${session.stockName || '—'} (${session.code || '—'}) · 做T净收益 ${fmtMoney(m.t0Pnl, true)}`);
      await loadHistory();
    } catch (err) {
      showToast('保存战绩失败', err?.message || '请求失败', true);
    }
  }

  function stepBars(n) {
    if (!session || settled) return;
    if (barIdx >= session.points.length - 1) {
      settleSession();
      return;
    }
    barIdx = Math.min(session.points.length - 1, barIdx + n);
    renderWorkbench();
    if (barIdx === session.points.length - 1) {
      settleSession();
    }
  }

  function placeOrder(side) {
    if (!session || !account || settled) {
      return showToast('提示', settled ? '本局已收盘结算，请重新抽题' : '请先抽题', true);
    }
    const qty = Math.floor(Number(els.orderQty.value) || 0);
    if (qty <= 0 || qty % 100 !== 0) {
      return showToast('数量无效', 'A股做T委托股数必须为 100 的整数倍', true);
    }
    const bar = session.points[barIdx];
    const price = bar.close;
    const fee = calcTradeFee(side, price, qty);

    if (side === 'BUY') {
      const needed = fee.grossAmount + fee.totalFee;
      if (account.cash < needed) {
        return showToast('资金不足', `需 ${fmtMoney(needed)}，可用 ${fmtMoney(account.cash)}`, true);
      }
      account.cash = round(account.cash - needed, 2);
      account.todayBuyShares += qty;
    } else {
      if (account.availableSellShares < qty) {
        return showToast('可卖底仓不足', `仅剩可卖底仓 ${account.availableSellShares} 股（今日买入 ${account.todayBuyShares} 股 T+1 锁定）`, true);
      }
      account.cash = round(account.cash + (fee.grossAmount - fee.totalFee), 2);
      account.availableSellShares -= qty;
      account.todaySellShares += qty;
    }

    account.totalFees = round(account.totalFees + fee.totalFee, 2);
    account.trades.push({
      id: `fill-${Date.now()}`,
      side,
      barIndex: barIdx,
      t: bar.t,
      price,
      quantity: qty,
      grossAmount: fee.grossAmount,
      fee: fee.totalFee
    });

    renderWorkbench();
  }

  async function loadHistory() {
    try {
      const res = await fetch('/api/t0/records');
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      if (!data || typeof data !== 'object') throw new Error('响应格式异常');
      lastHistoryOkStr = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      const s = data.summary || {};
      const t0Cls = s.totalT0Pnl > 0 ? 'up' : s.totalT0Pnl < 0 ? 'down' : 'flat';
      els.histSummary.innerHTML = `
        <div class="digest-mini-card"><div class="muted" style="font-size:11px;">累计场次</div><div class="mono" style="font-weight:700;">${s.totalSessions ?? '—'} 场</div></div>
        <div class="digest-mini-card"><div class="muted" style="font-size:11px;">做T胜率</div><div class="mono" style="font-weight:700;">${s.winRate ?? '—'}%</div></div>
        <div class="digest-mini-card"><div class="muted" style="font-size:11px;">累计做T净收益</div><div class="mono ${t0Cls}" style="font-weight:700;">${fmtMoney(s.totalT0Pnl, true)}</div></div>
        <div class="digest-mini-card"><div class="muted" style="font-size:11px;">总成交 / 规费</div><div class="mono" style="font-weight:700;">${s.totalTrades ?? '—'} 笔 / ${fmtMoney(s.totalFees)}</div></div>
      `;

      const rows = Array.isArray(data.records) ? data.records : [];
      if (!rows.length) {
        els.histTbody.innerHTML = '<tr><td colspan="9" class="empty-state">暂无历史做T战绩</td></tr>';
      } else {
        els.histTbody.innerHTML = rows.map(r => {
          const c1 = r.t0Pnl > 0 ? 'up' : r.t0Pnl < 0 ? 'down' : 'flat';
          const c2 = r.holdPnl > 0 ? 'up' : r.holdPnl < 0 ? 'down' : 'flat';
          return `
            <tr>
              <td class="mono">${esc(r.tradeDate || '—')}</td>
              <td><strong>${esc(r.stockName || '—')}</strong> <span class="muted mono">${esc(r.tsCode || '—')}</span></td>
              <td><span class="badge badge-neutral">${r.mode === 'blind' ? '双盲' : '指定'}</span></td>
              <td class="num mono">${r.tradeCount ?? '—'}</td>
              <td class="num mono ${c1}">${fmtMoney(r.t0Pnl, true)}</td>
              <td class="num mono ${c1}">${isFiniteNum(r.costReductionPerShare) ? `¥${fmtNum(r.costReductionPerShare, 3)}` : '—'}</td>
              <td class="num mono ${c2}">${fmtMoney(r.holdPnl, true)}</td>
              <td class="num mono">${fmtMoney(r.totalFees)}</td>
              <td class="actions-col"><button class="btn btn-danger-ghost btn-xs t0-del-rec" data-id="${esc(r.id)}">删</button></td>
            </tr>
          `;
        }).join('');
      }
    } catch (err) {
      const errMsg = err?.message || '请求失败';
      const lastOkNote = lastHistoryOkStr ? `（上次成功 ${lastHistoryOkStr}）` : '';
      if (els.histTbody) {
        els.histTbody.innerHTML = `<tr><td colspan="9" class="empty-state">加载历史战绩失败：${esc(errMsg)}${esc(lastOkNote)}</td></tr>`;
      }
      showToast('加载战绩失败', `${errMsg}${lastOkNote}`, true);
    }
  }

  // Events
  els.subWork?.addEventListener('click', () => {
    els.subWork.classList.add('active');
    els.subHist.classList.remove('active');
    els.viewWork.classList.remove('hidden');
    els.viewHist.classList.add('hidden');
  });

  els.subHist?.addEventListener('click', () => {
    els.subHist.classList.add('active');
    els.subWork.classList.remove('active');
    els.viewHist.classList.remove('hidden');
    els.viewWork.classList.add('hidden');
    loadHistory();
  });

  els.btnBlind?.addEventListener('click', () => drawSession('blind'));
  els.btnCustom?.addEventListener('click', () => drawSession('custom'));
  els.btnReveal?.addEventListener('click', () => {
    revealIdentity = true;
    renderWorkbench();
  });
  els.btnStep1?.addEventListener('click', () => stepBars(1));
  els.btnStep5?.addEventListener('click', () => stepBars(5));
  els.btnStep15?.addEventListener('click', () => stepBars(15));
  els.btnSettle?.addEventListener('click', settleSession);

  els.btnPlay?.addEventListener('click', () => {
    if (!session || settled) return;
    if (playing) {
      stopPlay();
    } else {
      playing = true;
      els.btnPlay.textContent = '⏸ 暂停 (Space)';
      const ms = Number(els.speedSelect.value) || 250;
      playTimer = setInterval(() => stepBars(1), ms);
    }
  });

  document.querySelectorAll('.t0-qty-chip').forEach(btn => {
    btn.addEventListener('click', () => {
      els.orderQty.value = btn.dataset.qty;
    });
  });

  els.btnQtyHalf?.addEventListener('click', () => {
    if (!account) return;
    const half = Math.floor((account.availableSellShares / 2) / 100) * 100;
    els.orderQty.value = Math.max(100, half);
  });

  els.btnQtyAll?.addEventListener('click', () => {
    if (!account) return;
    els.orderQty.value = Math.max(100, account.availableSellShares);
  });

  els.btnBuy?.addEventListener('click', () => placeOrder('BUY'));
  els.btnSell?.addEventListener('click', () => placeOrder('SELL'));

  els.histTbody?.addEventListener('click', async e => {
    const btn = e.target.closest('.t0-del-rec');
    if (!btn) return;
    try {
      const res = await fetch(`/api/t0/records/${encodeURIComponent(btn.dataset.id)}`, { method: 'DELETE' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await loadHistory();
    } catch (err) {
      showToast('删除战绩失败', err?.message || '请求失败', true);
    }
  });

  els.btnClearHist?.addEventListener('click', async () => {
    try {
      const res = await fetch('/api/t0/records', { method: 'DELETE' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await loadHistory();
    } catch (err) {
      showToast('清空战绩失败', err?.message || '请求失败', true);
    }
  });

  window.addEventListener('keydown', e => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
    const t0TabActive = document.getElementById('tab-t0')?.classList.contains('active');
    if (t0TabActive && e.code === 'Space' && session && !settled) {
      e.preventDefault();
      els.btnPlay.click();
    }
  });

  document.querySelector('.tab-btn[data-tab="t0"]')?.addEventListener('click', () => {
    if (!session) drawSession('blind');
    loadHistory();
  });
}
