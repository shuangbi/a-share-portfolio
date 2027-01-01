/**
 * Futu NiuNiu-style Interactive Financial Chart Engine (Zero-dependency SVG + Crosshair)
 * Supports:
 *  - Intraday Time-Sharing (分时 + 均价线 + 昨收 + 成交量)
 *  - Multi-timeframe Candlesticks (5m / 15m / 60m / 120m / Daily) with mouse-wheel zoom
 *  - Main Overlays: MA (5/10/20/60), BOLL (20,2), VWAP / Darvas Box / B&S Signals
 *  - Sub-chart Oscillators: VOL + MACD / KDJ / RSI
 *  - Symbol / Benchmark Overlay (品种叠加 normalized % comparison)
 *  - Interactive Crosshair & Live OHLCV / Indicator HUD
 */

function calcMA(closes, period) {
  return closes.map((_, i) => {
    if (i < period - 1) return null;
    let sum = 0;
    for (let k = i - period + 1; k <= i; k++) sum += closes[k];
    return sum / period;
  });
}

function calcBOLL(closes, period = 20, mult = 2) {
  const upper = [];
  const mid = [];
  const lower = [];
  for (let i = 0; i < closes.length; i++) {
    if (i < period - 1) {
      upper.push(null);
      mid.push(null);
      lower.push(null);
      continue;
    }
    let sum = 0;
    for (let k = i - period + 1; k <= i; k++) sum += closes[k];
    const m = sum / period;
    let sq = 0;
    for (let k = i - period + 1; k <= i; k++) sq += (closes[k] - m) ** 2;
    const sd = Math.sqrt(sq / period);
    mid.push(m);
    upper.push(m + mult * sd);
    lower.push(m - mult * sd);
  }
  return { upper, mid, lower };
}

function calcEMA(values, period) {
  const k = 2 / (period + 1);
  const out = [];
  let prev = values[0] ?? 0;
  for (let i = 0; i < values.length; i++) {
    prev = i === 0 ? values[i] : values[i] * k + prev * (1 - k);
    out.push(prev);
  }
  return out;
}

function calcTDSetup(bars) {
  const up = new Array(bars.length).fill(0);
  const down = new Array(bars.length).fill(0);
  let uCnt = 0;
  let dCnt = 0;
  for (let i = 4; i < bars.length; i++) {
    const c = bars[i].close;
    const c4 = bars[i - 4].close;
    if (c > c4) {
      uCnt = uCnt >= 9 ? 1 : uCnt + 1;
      dCnt = 0;
      up[i] = uCnt;
    } else if (c < c4) {
      dCnt = dCnt >= 9 ? 1 : dCnt + 1;
      uCnt = 0;
      down[i] = dCnt;
    } else {
      uCnt = 0;
      dCnt = 0;
    }
  }
  return { up, down };
}

function calcMACD(closes, fast = 12, slow = 26, sig = 9) {
  if (!closes.length) return { dif: [], dea: [], hist: [] };
  const emaFast = calcEMA(closes, fast);
  const emaSlow = calcEMA(closes, slow);
  const dif = emaFast.map((v, i) => v - emaSlow[i]);
  const dea = calcEMA(dif, sig);
  const hist = dif.map((v, i) => (v - dea[i]) * 2);
  return { dif, dea, hist };
}

function calcKDJ(bars, n = 9) {
  const kArr = [];
  const dArr = [];
  const jArr = [];
  let k = 50;
  let d = 50;
  for (let i = 0; i < bars.length; i++) {
    const start = Math.max(0, i - n + 1);
    let lowN = Infinity;
    let highN = -Infinity;
    for (let idx = start; idx <= i; idx++) {
      if (bars[idx].low < lowN) lowN = bars[idx].low;
      if (bars[idx].high > highN) highN = bars[idx].high;
    }
    const rsv = highN === lowN ? 50 : ((bars[i].close - lowN) / (highN - lowN)) * 100;
    k = (2 / 3) * k + (1 / 3) * rsv;
    d = (2 / 3) * d + (1 / 3) * k;
    const j = 3 * k - 2 * d;
    kArr.push(k);
    dArr.push(d);
    jArr.push(j);
  }
  return { k: kArr, d: dArr, j: jArr };
}

function calcRSI(closes, period = 6) {
  const out = new Array(closes.length).fill(null);
  if (closes.length <= period) return out;
  let gains = 0;
  let losses = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gains += diff;
    else losses -= diff;
  }
  let avgGain = gains / period;
  let avgLoss = losses / period;
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    avgGain = (avgGain * (period - 1) + (diff > 0 ? diff : 0)) / period;
    avgLoss = (avgLoss * (period - 1) + (diff < 0 ? -diff : 0)) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

function isFiniteNum(v) {
  return v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
}

function fmtNum(v, digits = 2, fallback = '—') {
  return isFiniteNum(v) ? Number(v).toFixed(digits) : fallback;
}

function fmtVol(v) {
  if (!isFiniteNum(v)) return '—';
  const n = Number(v);
  if (n >= 1e8) return `${(n / 1e8).toFixed(2)}亿`;
  if (n >= 1e4) return `${(n / 1e4).toFixed(1)}万`;
  return String(Math.round(n));
}

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function parseTradeDateTime(raw) {
  const s = String(raw || '').trim().replace(/\//g, '-');
  const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (!m) return { date: '', hhmm: '15:00', sortKey: s };
  const date = `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  const hhmm = m[4] ? `${m[4].padStart(2, '0')}:${m[5]}` : '15:00';
  const sec = m[6] || '00';
  return { date, hhmm, sortKey: `${date} ${hhmm}:${sec}` };
}

function hhmmToMin(hhmm) {
  const [h, m] = String(hhmm || '15:00').split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

function classifyPortfolioTrades(trades) {
  if (!Array.isArray(trades) || !trades.length) return [];
  const enriched = trades.map(t => {
    const dt = parseTradeDateTime(t.time);
    return { ...t, ...dt };
  }).filter(t => t.date && Number(t.shares) > 0 && Number(t.price) > 0);
  enriched.sort((a, b) => a.sortKey.localeCompare(b.sortKey));

  let runningShares = 0;
  const daySides = new Map();
  return enriched.map(t => {
    const side = String(t.side || '').toUpperCase() === 'SELL' ? 'SELL' : 'BUY';
    const seen = daySides.get(t.date) || new Set();
    const isFirst = side === 'BUY' && runningShares === 0;
    const isT = (side === 'BUY' && seen.has('SELL')) || (side === 'SELL' && seen.has('BUY'));
    const tag = isFirst ? '首次B' : isT ? (side === 'BUY' ? 'T买' : 'T卖') : (side === 'BUY' ? 'B' : 'S');
    seen.add(side);
    daySides.set(t.date, seen);
    runningShares = side === 'BUY' ? runningShares + Number(t.shares) : Math.max(0, runningShares - Number(t.shares));
    return { ...t, side, tag, isFirst, isT };
  });
}

function mapTradesToIntradayIndices(classifiedTrades, points) {
  const map = new Map();
  if (!classifiedTrades.length || !points.length) return map;
  const todayStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
  const ptMins = points.map(pt => hhmmToMin(String(pt.time || '').slice(-5)));
  for (const t of classifiedTrades) {
    if (t.date !== todayStr) continue;
    const tMin = hhmmToMin(t.hhmm);
    let bestIdx = 0;
    let bestDiff = Infinity;
    for (let i = 0; i < ptMins.length; i++) {
      const diff = Math.abs(ptMins[i] - tMin);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestIdx = i;
      }
    }
    if (!map.has(bestIdx)) map.set(bestIdx, []);
    map.get(bestIdx).push(t);
  }
  return map;
}

function normalizeBarDateTime(raw) {
  const s = String(raw || '').trim();
  if (/^\d{12}$/.test(s)) {
    return { date: `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`, hhmm: `${s.slice(8, 10)}:${s.slice(10, 12)}` };
  }
  if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(s)) {
    return { date: s.slice(0, 10), hhmm: s.slice(11, 16) };
  }
  return { date: s.slice(0, 10), hhmm: null };
}

function mapTradesToKlineIndices(classifiedTrades, bars) {
  const map = new Map();
  if (!classifiedTrades.length || !bars.length) return map;
  const barMeta = bars.map(b => normalizeBarDateTime(b.time));
  for (const t of classifiedTrades) {
    const tMin = hhmmToMin(t.hhmm);
    let bestIdx = -1;
    let bestDiff = Infinity;
    for (let i = 0; i < barMeta.length; i++) {
      if (barMeta[i].date !== t.date) continue;
      if (!barMeta[i].hhmm) {
        bestIdx = i;
        break;
      }
      const bMin = hhmmToMin(barMeta[i].hhmm);
      const diff = bMin >= tMin ? (bMin - tMin) : (tMin - bMin + 1000);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0) {
      if (!map.has(bestIdx)) map.set(bestIdx, []);
      map.get(bestIdx).push(t);
    }
  }
  return map;
}

function getTradeTagStyle(t) {
  if (t.isFirst) return { border: '#fbbf24', bg: 'rgba(120, 53, 15, 0.95)', text: '#fef3c7' };
  if (t.side === 'BUY') return { border: '#f87171', bg: 'rgba(127, 29, 29, 0.95)', text: '#fee2e2' };
  return { border: '#34d399', bg: 'rgba(6, 78, 59, 0.95)', text: '#d1fae5' };
}

function renderTradeExecutionMarkers(tradesByIdx, toX, toY, bounds) {
  let out = '';
  const { padL, padR, padT, priceBottom, w } = bounds;
  for (const [idx, list] of tradesByIdx.entries()) {
    const x = toX(idx);
    list.forEach((t, k) => {
      const st = getTradeTagStyle(t);
      const rawY = toY(Number(t.price));
      const dotY = Math.max(padT + 4, Math.min(priceBottom - 4, rawY));
      const dir = t.side === 'BUY' ? 1 : -1;
      const offset = 15 + k * 17;
      const cy = t.side === 'BUY'
        ? Math.min(priceBottom - 9, dotY + offset)
        : Math.max(padT + 9, dotY - offset);
      const pw = Math.max(18, t.tag.length * 9 + 8);
      const ph = 15;
      const rx = Math.max(padL, Math.min(w - padR - pw, x - pw / 2));
      const ry = Math.max(padT + 1, Math.min(priceBottom - ph - 1, cy - ph / 2));
      out += `<line x1="${x.toFixed(1)}" y1="${dotY.toFixed(1)}" x2="${x.toFixed(1)}" y2="${(ry + (dir > 0 ? 0 : ph)).toFixed(1)}" stroke="${st.border}" stroke-width="1.1" stroke-dasharray="2,2"/>`;
      out += `<circle cx="${x.toFixed(1)}" cy="${dotY.toFixed(1)}" r="3.2" fill="${st.border}" stroke="#0f172a" stroke-width="1"/>`;
      out += `<rect x="${rx.toFixed(1)}" y="${ry.toFixed(1)}" width="${pw}" height="${ph}" rx="4" fill="${st.bg}" stroke="${st.border}" stroke-width="1.2"/>`;
      out += `<text x="${(rx + pw / 2).toFixed(1)}" y="${(ry + 11).toFixed(1)}" text-anchor="middle" fill="${st.text}" font-size="9" font-weight="800">${esc(t.tag)}</text>`;
    });
  }
  return out;
}

function buildTradeHudBadges(list, dec) {
  if (!list || !list.length) return '';
  return list.map(t => {
    const col = t.isFirst ? '#fbbf24' : t.side === 'BUY' ? '#f87171' : '#34d399';
    return `<span style="color:${col};font-weight:700;">[${esc(t.tag)} ¥${fmtNum(t.price, dec)} × ${t.shares ?? '—'}股]</span>`;
  }).join(' ');
}

function updateCrosshairTradeTip(tipEl, list, cx, cy, bounds, dec) {
  if (!tipEl) return;
  if (!list || !list.length) {
    tipEl.style.display = 'none';
    tipEl.innerHTML = '';
    return;
  }
  const { padL, padR, padT, priceBottom, w } = bounds;
  const lines = list.map(t => `${t.tag} ¥${fmtNum(t.price, dec)} · ${t.shares ?? '—'}股`);
  const maxLen = Math.max(...lines.map(s => s.length));
  const bw = Math.max(108, maxLen * 7.2 + 16);
  const bh = lines.length * 16 + 10;
  const tx = cx + 10 + bw <= w - padR ? cx + 10 : Math.max(padL, cx - bw - 10);
  const ty = Math.max(padT + 2, Math.min(priceBottom - bh - 2, cy - bh / 2));
  let inner = `<rect x="${tx.toFixed(1)}" y="${ty.toFixed(1)}" width="${bw.toFixed(1)}" height="${bh}" rx="5" fill="rgba(15, 23, 42, 0.94)" stroke="#64748b" stroke-width="1"/>`;
  list.forEach((t, i) => {
    const col = t.isFirst ? '#fbbf24' : t.side === 'BUY' ? '#f87171' : '#34d399';
    inner += `<text x="${(tx + 8).toFixed(1)}" y="${(ty + 15 + i * 16).toFixed(1)}" fill="${col}" font-size="10.5" font-weight="700" class="mono">${esc(lines[i])}</text>`;
  });
  tipEl.innerHTML = inner;
  tipEl.style.display = '';
}

/**
 * Render interactive Intraday Time-Sharing (分时图) with optional symbol overlay.
 */
export function renderIntradayChartPro(container, data, options = {}) {
  const points = data?.points || [];
  if (points.length < 2) {
    container.innerHTML = '<div class="empty-state">暂无分时数据</div>';
    return;
  }

  const overlay = options.overlay || null; // { name, prevClose, points: [{ time, price, changePct }] }
  const prevClose = Number(data.prevClose) || points[0].price;

  const w = Math.max(360, Math.round((container.clientWidth || 740) - 22));
  const h = 445;
  const padL = 14;
  const padR = 56;
  const padT = 18;
  const priceBottom = 320;
  const volTop = 336;
  const volBottom = 418;

  // Symmetric range around prevClose so 0% line sits in the center
  let maxAbsPct = 0.5;
  for (const pt of points) {
    const pct = prevClose > 0 ? Math.abs(((pt.price - prevClose) / prevClose) * 100) : 0;
    if (pct > maxAbsPct) maxAbsPct = pct;
    if (pt.avgPrice > 0 && prevClose > 0) {
      const avgPct = Math.abs(((pt.avgPrice - prevClose) / prevClose) * 100);
      if (avgPct > maxAbsPct) maxAbsPct = avgPct;
    }
  }
  if (overlay?.points?.length) {
    for (const op of overlay.points) {
      if (Math.abs(op.changePct || 0) > maxAbsPct) maxAbsPct = Math.abs(op.changePct || 0);
    }
  }
  maxAbsPct = Math.ceil(maxAbsPct * 11.5) / 10; // slight headroom

  const minP = prevClose * (1 - maxAbsPct / 100);
  const maxP = prevClose * (1 + maxAbsPct / 100);
  const spanP = maxP - minP || 1;
  const vols = points.map(p => Number(p.volume) || 0);
  const maxVol = Math.max(...vols, 1);

  const n = points.length;
  const toX = i => padL + (i / Math.max(1, n - 1)) * (w - padL - padR);
  const toYFromPct = pct => {
    const ratio = (maxAbsPct - pct) / (2 * maxAbsPct);
    return padT + ratio * (priceBottom - padT);
  };
  const toY = p => padT + ((maxP - p) / spanP) * (priceBottom - padT);
  const toVolY = v => volBottom - (v / maxVol) * (volBottom - volTop);
  const barW = Math.max(1.5, ((w - padL - padR) / n) * 0.65);

  const dec = prevClose < 20 ? 3 : 2;
  let svg = `<svg id="chart-pro-svg" viewBox="0 0 ${w} ${h}" width="100%" height="${h}" style="display:block;cursor:crosshair;">`;
  svg += `<defs><linearGradient id="intraAreaGrad" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#38bdf8" stop-opacity="0.28"/><stop offset="100%" stop-color="#38bdf8" stop-opacity="0.02"/></linearGradient></defs>`;

  // Grid lines & symmetric % labels
  [-maxAbsPct, -maxAbsPct / 2, 0, maxAbsPct / 2, maxAbsPct].forEach(pct => {
    const y = toYFromPct(pct);
    const pVal = prevClose * (1 + pct / 100);
    const isZero = Math.abs(pct) < 1e-6;
    const lblColor = pct > 0 ? '#ef4444' : pct < 0 ? '#10b981' : '#94a3b8';
    svg += `<line x1="${padL}" y1="${y}" x2="${w - padR}" y2="${y}" stroke="${isZero ? 'rgba(148,163,184,0.45)' : 'rgba(148,163,184,0.12)'}" stroke-dasharray="${isZero ? '5,4' : '3,3'}"/>`;
    svg += `<text x="${padL + 3}" y="${y - 3}" fill="${lblColor}" font-size="9" class="mono">${pVal.toFixed(dec)}</text>`;
    svg += `<text x="${w - padR + 5}" y="${y + 3}" fill="${lblColor}" font-size="9" class="mono">${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%</text>`;
  });

  // Area + Price + AvgPrice
  const pricePts = points.map((pt, i) => `${toX(i).toFixed(1)},${toY(pt.price).toFixed(1)}`);
  const avgPts = points.map((pt, i) => `${toX(i).toFixed(1)},${toY(pt.avgPrice || pt.price).toFixed(1)}`);
  const areaPts = `${toX(0).toFixed(1)},${priceBottom} ${pricePts.join(' ')} ${toX(n - 1).toFixed(1)},${priceBottom}`;
  svg += `<polygon points="${areaPts}" fill="url(#intraAreaGrad)"/>`;
  svg += `<polyline fill="none" stroke="#f59e0b" stroke-width="1.3" points="${avgPts.join(' ')}"/>`;
  svg += `<polyline fill="none" stroke="#38bdf8" stroke-width="1.7" points="${pricePts.join(' ')}"/>`;

  // Overlay symbol normalized % curve
  let overlayByTime = null;
  if (overlay?.points?.length > 1) {
    overlayByTime = new Map(overlay.points.map(op => [String(op.time).slice(-5), op]));
    const ovPts = [];
    points.forEach((pt, i) => {
      const tKey = String(pt.time).slice(-5);
      const match = overlayByTime.get(tKey) || overlay.points[Math.min(i, overlay.points.length - 1)];
      if (match) {
        ovPts.push(`${toX(i).toFixed(1)},${toYFromPct(match.changePct || 0).toFixed(1)}`);
      }
    });
    if (ovPts.length > 1) {
      svg += `<polyline fill="none" stroke="#f472b6" stroke-width="1.5" stroke-dasharray="4,2" points="${ovPts.join(' ')}"/>`;
    }
  }

  // Volume bars
  svg += `<line x1="${padL}" y1="${volTop - 6}" x2="${w - padR}" y2="${volTop - 6}" stroke="rgba(148,163,184,0.2)"/>`;
  svg += `<text x="${padL}" y="${volTop + 6}" fill="#64748b" font-size="9" class="mono">VOL</text>`;
  svg += `<text x="${w - padR + 5}" y="${volTop + 8}" fill="#94a3b8" font-size="9" class="mono">${fmtVol(maxVol)}</text>`;
  points.forEach((pt, i) => {
    const prevP = i === 0 ? prevClose : points[i - 1].price;
    const color = pt.price >= prevP ? 'var(--up)' : 'var(--down)';
    const vy = toVolY(vols[i]);
    svg += `<rect x="${(toX(i) - barW / 2).toFixed(1)}" y="${vy.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1, volBottom - vy).toFixed(1)}" fill="${color}" opacity="0.72"/>`;
  });

  const classifiedTrades = classifyPortfolioTrades(options.trades || []);
  const intraTradesByIdx = mapTradesToIntradayIndices(classifiedTrades, points);

  // Real execution markers (首次B / B / S / T买 / T卖)
  svg += renderTradeExecutionMarkers(intraTradesByIdx, toX, toY, { padL, padR, padT, priceBottom, w });

  // Time labels
  svg += `<text x="${padL}" y="${h - 4}" fill="#64748b" font-size="9" class="mono">${esc(String(points[0].time).slice(-5))}</text>`;
  svg += `<text x="${(padL + w - padR) / 2}" y="${h - 4}" text-anchor="middle" fill="#64748b" font-size="9" class="mono">11:30 / 13:00</text>`;
  svg += `<text x="${w - padR}" y="${h - 4}" text-anchor="end" fill="#64748b" font-size="9" class="mono">${esc(String(points[n - 1].time).slice(-5))}</text>`;

  // Crosshair group
  svg += `<g id="chart-pro-crosshair" style="display:none;">
    <line id="ch-vline" x1="0" y1="${padT}" x2="0" y2="${volBottom}" stroke="rgba(226,232,240,0.45)" stroke-dasharray="3,3"/>
    <line id="ch-hline" x1="${padL}" y1="0" x2="${w - padR}" y2="0" stroke="rgba(226,232,240,0.45)" stroke-dasharray="3,3"/>
    <g id="ch-trade-tip" style="display:none;"></g>
  </g>`;
  svg += `</svg>`;

  const lastPt = points[n - 1];
  const lastChg = isFiniteNum(lastPt.changePct) ? Number(lastPt.changePct) : (prevClose > 0 && isFiniteNum(lastPt.price) ? ((Number(lastPt.price) - prevClose) / prevClose) * 100 : null);
  const lastTimeStr = String(lastPt.time || '').slice(-5) || '—';
  const hudHtml = `
    <div id="chart-pro-hud" class="chart-hud mono">
      <span>分时 ${esc(lastTimeStr)}</span>
      <span>现价 <strong>${fmtNum(lastPt.price, dec)}</strong></span>
      <span class="${lastChg === null ? 'muted' : lastChg >= 0 ? 'up-text' : 'down-text'}">${lastChg !== null ? `${lastChg >= 0 ? '+' : ''}${lastChg.toFixed(2)}%` : '—'}</span>
      <span style="color:#f59e0b;">均价 ${fmtNum(isFiniteNum(lastPt.avgPrice) ? lastPt.avgPrice : lastPt.price, dec)}</span>
      <span>量 ${fmtVol(lastPt.volume || 0)}</span>
      ${overlay ? `<span style="color:#f472b6;">叠加 ${esc(overlay.name)}</span>` : ''}
      ${buildTradeHudBadges(intraTradesByIdx.get(n - 1), dec)}
    </div>
  `;

  container.innerHTML = hudHtml + svg;

  const svgEl = container.querySelector('#chart-pro-svg');
  const chGroup = container.querySelector('#chart-pro-crosshair');
  const vline = container.querySelector('#ch-vline');
  const hline = container.querySelector('#ch-hline');
  const tipEl = container.querySelector('#ch-trade-tip');
  const hudEl = container.querySelector('#chart-pro-hud');

  svgEl?.addEventListener('mousemove', e => {
    const rect = svgEl.getBoundingClientRect();
    const scaleX = w / rect.width;
    const mx = (e.clientX - rect.left) * scaleX;
    const ratio = Math.max(0, Math.min(1, (mx - padL) / (w - padL - padR)));
    const idx = Math.round(ratio * (n - 1));
    const pt = points[idx];
    if (!pt) return;

    const cx = toX(idx);
    const cy = toY(pt.price);
    chGroup.style.display = '';
    vline.setAttribute('x1', cx);
    vline.setAttribute('x2', cx);
    hline.setAttribute('y1', cy);
    hline.setAttribute('y2', cy);
    const tradesAtIdx = intraTradesByIdx.get(idx);
    updateCrosshairTradeTip(tipEl, tradesAtIdx, cx, cy, { padL, padR, padT, priceBottom, w }, dec);

    let ovHtml = '';
    if (overlayByTime) {
      const m = overlayByTime.get(String(pt.time || '').slice(-5)) || overlay.points[Math.min(idx, overlay.points.length - 1)];
      if (m) {
        const mPct = isFiniteNum(m.changePct) ? Number(m.changePct) : null;
        ovHtml = `<span style="color:#f472b6;">${esc(overlay.name)} ${mPct !== null ? `${mPct >= 0 ? '+' : ''}${mPct.toFixed(2)}%` : '—'}</span>`;
      }
    }
    const ptChg = isFiniteNum(pt.changePct) ? Number(pt.changePct) : null;
    hudEl.innerHTML = `
      <span>分时 ${esc(String(pt.time || '').slice(-5) || '—')}</span>
      <span>价 <strong>${fmtNum(pt.price, dec)}</strong></span>
      <span class="${ptChg === null ? 'muted' : ptChg >= 0 ? 'up-text' : 'down-text'}">${ptChg !== null ? `${ptChg >= 0 ? '+' : ''}${ptChg.toFixed(2)}%` : '—'}</span>
      <span style="color:#f59e0b;">均 ${fmtNum(isFiniteNum(pt.avgPrice) ? pt.avgPrice : pt.price, dec)}</span>
      <span>量 ${fmtVol(pt.volume || 0)}</span>
      ${ovHtml}
      ${buildTradeHudBadges(tradesAtIdx, dec)}
    `;
  });

  svgEl?.addEventListener('mouseleave', () => {
    if (chGroup) chGroup.style.display = 'none';
  });
}

/**
 * Render Futu-style multi-indicator Candlestick Chart with zoom, crosshair & symbol overlay.
 */
export function renderKlineChartPro(container, bars, analysis, options = {}) {
  if (!bars || !bars.length) {
    container.innerHTML = '<div class="empty-state">暂无 K 线数据</div>';
    return;
  }

  const mainInd = options.mainIndicator || 'MA'; // 'MA' | 'BOLL' | 'BOX'
  const subInd = options.subIndicator || 'MACD';  // 'MACD' | 'KDJ' | 'RSI' | 'NONE'
  const showTd9 = options.showTd9 !== false;
  const overlay = options.overlay || null;        // { name, bars }
  const visibleCount = Math.min(bars.length, Math.max(24, Number(options.visibleCount) || 60));
  const maxOffset = Math.max(0, bars.length - visibleCount);
  const viewOffset = Math.max(0, Math.min(maxOffset, Number(options.viewOffset) || 0));
  const endIdx = bars.length - viewOffset;
  const startIdx = Math.max(0, endIdx - visibleCount);
  const visBars = bars.slice(startIdx, endIdx);

  const closes = bars.map(b => b.close);
  const ma5 = calcMA(closes, 5).slice(startIdx, endIdx);
  const ma10 = calcMA(closes, 10).slice(startIdx, endIdx);
  const ma20 = calcMA(closes, 20).slice(startIdx, endIdx);
  const ma60 = calcMA(closes, 60).slice(startIdx, endIdx);
  const boll = calcBOLL(closes, 20, 2);
  const bUp = boll.upper.slice(startIdx, endIdx);
  const bMid = boll.mid.slice(startIdx, endIdx);
  const bLow = boll.lower.slice(startIdx, endIdx);
  const macd = calcMACD(closes);
  const kdj = calcKDJ(bars, 9);
  const rsi6 = calcRSI(closes, 6);
  const rsi14 = calcRSI(closes, 14);
  const td9 = showTd9 ? calcTDSetup(bars) : null;

  // 3-Level VSA Climax / BOLL Mid Breakdown / Band-Walk Down flags
  const climaxFlags = new Array(bars.length).fill(false);
  const breakdownFlags = new Array(bars.length).fill(false);
  const bandWalkDownFlags = new Array(bars.length).fill(false);
  for (let i = 20; i < bars.length; i++) {
    let sumV = 0;
    for (let k = i - 20; k < i; k++) sumV += bars[k].volume || 0;
    const meanV = sumV / 20;
    let varV = 0;
    for (let k = i - 20; k < i; k++) varV += ((bars[k].volume || 0) - meanV) ** 2;
    const stdV = Math.sqrt(varV / 20) || 1;
    const curV = bars[i].volume || 0;
    const volRatio20 = meanV > 0 ? curV / meanV : 0;
    const volZ = (curV - meanV) / stdV;
    const b = bars[i];
    const closePos = (b.close - b.low) / Math.max(0.0001, b.high - b.low);
    const nearUp = boll.upper[i] !== null && b.high >= boll.upper[i] * 0.995;
    const highRsi = rsi6[i] !== null && rsi6[i] >= 72;
    if ((volRatio20 >= 2.5 || volZ >= 2.5) && (b.close < b.open || closePos < 0.35) && (nearUp || highRsi)) {
      climaxFlags[i] = true;
    }
    if (boll.mid[i] !== null && boll.mid[i - 1] !== null && b.close < boll.mid[i] && bars[i - 1].close >= boll.mid[i - 1]) {
      for (let k = Math.max(20, i - 8); k < i; k++) {
        if (climaxFlags[k]) {
          breakdownFlags[i] = true;
          break;
        }
      }
    }
    if (boll.lower[i] !== null && boll.lower[i - 1] !== null && b.close < boll.lower[i] && boll.lower[i] < boll.lower[i - 1] && b.close < b.open) {
      bandWalkDownFlags[i] = true;
    }
  }

  const hasSub = subInd !== 'NONE';
  const w = Math.max(360, Math.round((container.clientWidth || 740) - 22));
  const h = hasSub ? 450 : 340;
  const padL = 14;
  const padR = 56;
  const padT = 16;
  const priceBottom = 228;
  const volTop = 242;
  const volBottom = 302;
  const subTop = 320;
  const subBottom = 426;

  // Price bounds (include BOLL if active)
  const highs = visBars.map(b => b.high);
  const lows = visBars.map(b => b.low);
  if (mainInd === 'BOLL') {
    bUp.forEach(v => { if (v !== null) highs.push(v); });
    bLow.forEach(v => { if (v !== null) lows.push(v); });
  }
  const maxP = Math.max(...highs);
  const minP = Math.min(...lows);
  const spanP = maxP - minP || 1;
  const dec = maxP < 20 ? 3 : 2;

  const vols = visBars.map(b => Number(b.volume) || 0);
  const maxVol = Math.max(...vols, 1);

  const n = visBars.length;
  const toX = i => padL + (i / Math.max(1, n - 1)) * (w - padL - padR);
  const toY = p => padT + ((maxP - p) / spanP) * (priceBottom - padT);
  const toVolY = v => volBottom - (v / maxVol) * (volBottom - volTop);
  const barW = Math.max(2.5, Math.floor(((w - padL - padR) / n) * 0.62));

  let svg = `<svg id="chart-pro-svg" viewBox="0 0 ${w} ${h}" width="100%" height="${h}" style="display:block;cursor:crosshair;">`;

  // Price grid
  for (let g = 0; g <= 4; g++) {
    const p = minP + (spanP * g) / 4;
    const y = toY(p);
    svg += `<line x1="${padL}" y1="${y}" x2="${w - padR}" y2="${y}" stroke="rgba(148,163,184,0.12)" stroke-dasharray="3,3"/>`;
    svg += `<text x="${w - padR + 5}" y="${y + 4}" fill="#94a3b8" font-size="9.5" class="mono">${p.toFixed(dec)}</text>`;
  }

  // BOLL shaded band
  if (mainInd === 'BOLL') {
    const upPts = [];
    const lowPts = [];
    for (let i = 0; i < n; i++) {
      if (bUp[i] !== null && bLow[i] !== null) {
        upPts.push(`${toX(i).toFixed(1)},${toY(bUp[i]).toFixed(1)}`);
        lowPts.unshift(`${toX(i).toFixed(1)},${toY(bLow[i]).toFixed(1)}`);
      }
    }
    if (upPts.length > 1) {
      svg += `<polygon points="${upPts.join(' ')} ${lowPts.join(' ')}" fill="rgba(56,189,248,0.08)"/>`;
    }
  }

  // Darvas Box & VWAP (when BOX mode or always subtle)
  const ind = analysis?.indicators || {};
  if (mainInd === 'BOX') {
    if (ind.boxHigh && ind.boxHigh >= minP && ind.boxHigh <= maxP) {
      svg += `<line x1="${padL}" y1="${toY(ind.boxHigh)}" x2="${w - padR}" y2="${toY(ind.boxHigh)}" stroke="rgba(248,113,113,0.6)" stroke-dasharray="5,4"/>`;
    }
    if (ind.boxLow && ind.boxLow >= minP && ind.boxLow <= maxP) {
      svg += `<line x1="${padL}" y1="${toY(ind.boxLow)}" x2="${w - padR}" y2="${toY(ind.boxLow)}" stroke="rgba(52,211,153,0.6)" stroke-dasharray="5,4"/>`;
    }
    if (ind.vwap && ind.vwap >= minP && ind.vwap <= maxP) {
      svg += `<line x1="${padL}" y1="${toY(ind.vwap)}" x2="${w - padR}" y2="${toY(ind.vwap)}" stroke="#06b6d4" stroke-width="1.3" stroke-dasharray="4,3"/>`;
    }
  }

  // Candlesticks + Volume
  visBars.forEach((b, i) => {
    const x = toX(i);
    const color = b.close >= b.open ? 'var(--up)' : 'var(--down)';
    const yHigh = toY(b.high);
    const yLow = toY(b.low);
    const yOpen = toY(b.open);
    const yClose = toY(b.close);
    svg += `<line x1="${x}" y1="${yHigh}" x2="${x}" y2="${yLow}" stroke="${color}" stroke-width="1.1"/>`;
    svg += `<rect x="${(x - barW / 2).toFixed(1)}" y="${Math.min(yOpen, yClose).toFixed(1)}" width="${barW}" height="${Math.max(1.5, Math.abs(yOpen - yClose)).toFixed(1)}" fill="${color}"/>`;

    if (vols[i] > 0) {
      const vy = toVolY(vols[i]);
      svg += `<rect x="${(x - barW / 2).toFixed(1)}" y="${vy.toFixed(1)}" width="${barW}" height="${Math.max(1, volBottom - vy).toFixed(1)}" fill="${color}" opacity="0.72"/>`;
    }
  });

  // Helper to draw polyline
  const drawLine = (arr, color, width = 1.3, dash = '') => {
    const pts = arr.map((v, i) => (v !== null ? `${toX(i).toFixed(1)},${toY(v).toFixed(1)}` : null)).filter(Boolean);
    return pts.length > 1
      ? `<polyline fill="none" stroke="${color}" stroke-width="${width}" ${dash ? `stroke-dasharray="${dash}"` : ''} points="${pts.join(' ')}"/>`
      : '';
  };

  if (mainInd === 'MA' || mainInd === 'BOX') {
    svg += drawLine(ma5, '#f59e0b', 1.3);
    svg += drawLine(ma10, '#3b82f6', 1.3);
    svg += drawLine(ma20, '#a855f7', 1.3);
    svg += drawLine(ma60, '#ec4899', 1.1, '3,2');
  } else if (mainInd === 'BOLL') {
    svg += drawLine(bUp, '#38bdf8', 1.2);
    svg += drawLine(bMid, '#f59e0b', 1.3);
    svg += drawLine(bLow, '#a855f7', 1.2);
    const lastMid = bMid[n - 1];
    if (isFiniteNum(lastMid)) {
      const midY = Math.max(padT + 8, Math.min(priceBottom - 8, toY(Number(lastMid))));
      svg += `<rect x="${w - padR + 2}" y="${(midY - 7).toFixed(1)}" width="${padR - 4}" height="14" rx="3" fill="rgba(245, 158, 11, 0.22)" stroke="#f59e0b" stroke-width="0.9"/>`;
      svg += `<text x="${w - padR + 5}" y="${(midY + 3).toFixed(1)}" fill="#fbbf24" font-size="8.5" font-weight="700" class="mono">${fmtNum(lastMid, dec)}</text>`;
    }
  }

  // Symbol Overlay (品种叠加 normalized % mapped onto price panel)
  let ovAligned = null;
  if (overlay?.bars?.length > 1) {
    const ovMap = new Map(overlay.bars.map(ob => [ob.time, ob.close]));
    const baseMain = visBars[0].close;
    const firstOvClose = ovMap.get(visBars[0].time) ?? overlay.bars[Math.max(0, overlay.bars.length - n)]?.close;
    if (baseMain > 0 && firstOvClose > 0) {
      ovAligned = visBars.map((b, i) => {
        const oc = ovMap.get(b.time) ?? overlay.bars[Math.max(0, overlay.bars.length - n + i)]?.close;
        if (!oc) return null;
        const ovPct = (oc - firstOvClose) / firstOvClose;
        const mappedPrice = baseMain * (1 + ovPct);
        return { mappedPrice, ovPct: ovPct * 100 };
      });
      const ovPts = ovAligned.map((item, i) => {
        if (!item) return null;
        const clampedY = Math.max(padT, Math.min(priceBottom, toY(item.mappedPrice)));
        return `${toX(i).toFixed(1)},${clampedY.toFixed(1)}`;
      }).filter(Boolean);
      if (ovPts.length > 1) {
        svg += `<polyline fill="none" stroke="#f472b6" stroke-width="1.6" stroke-dasharray="4,2" points="${ovPts.join(' ')}"/>`;
      }
    }
  }

  // Real execution markers on K-line (首次B / B / S / T买 / T卖)
  const classifiedKlineTrades = classifyPortfolioTrades(options.trades || []);
  const klineTradesByVisIdx = mapTradesToKlineIndices(classifiedKlineTrades, visBars);
  svg += renderTradeExecutionMarkers(klineTradesByVisIdx, toX, toY, { padL, padR, padT, priceBottom, w });

  // B / S Markers (high-contrast pill badges with pointer stem)
  (analysis?.markers || []).forEach(m => {
    const vi = m.index - startIdx;
    if (vi < 0 || vi >= n) return;
    const x = toX(vi);
    const isBuy = m.type === 'BUY';
    const anchorY = toY(m.price);
    const cy = isBuy
      ? Math.min(priceBottom - 10, anchorY + 18)
      : Math.max(padT + 10, anchorY - 15);
    const borderCol = isBuy ? '#f87171' : '#34d399';
    const bgCol = isBuy ? 'rgba(69, 10, 10, 0.94)' : 'rgba(6, 78, 59, 0.94)';
    const textCol = isBuy ? '#fecaca' : '#a7f3d0';
    const label = isBuy ? '▲买' : '▼卖';
    const pw = 28;
    const ph = 15;
    const rx = Math.max(padL, Math.min(w - padR - pw, x - pw / 2));
    const ry = Math.max(padT + 1, Math.min(priceBottom - ph - 1, cy - ph / 2));
    svg += `<line x1="${x.toFixed(1)}" y1="${anchorY.toFixed(1)}" x2="${x.toFixed(1)}" y2="${cy.toFixed(1)}" stroke="${borderCol}" stroke-width="1.2" stroke-opacity="0.8"/>`;
    svg += `<rect x="${rx.toFixed(1)}" y="${ry.toFixed(1)}" width="${pw}" height="${ph}" rx="4" fill="${bgCol}" stroke="${borderCol}" stroke-width="1.2"/>`;
    svg += `<text x="${(rx + pw / 2).toFixed(1)}" y="${(ry + 11).toFixed(1)}" text-anchor="middle" fill="${textCol}" font-size="9.5" font-weight="800">${label}</text>`;
  });

  // 3-Level VSA / BOLL Risk Markers on Main Chart (high-contrast pill badges)
  const markerSet = new Set((analysis?.markers || []).map(m => m.index));
  const drawRiskPill = (cx, yCenter, text, borderCol, textCol, bgCol) => {
    const pw = text.length * 9 + 10;
    const ph = 15;
    const rx = Math.max(padL, Math.min(w - padR - pw, cx - pw / 2));
    const ry = Math.max(padT + 1, Math.min(priceBottom - ph - 1, yCenter - ph / 2));
    return `
      <g>
        <rect x="${rx.toFixed(1)}" y="${ry.toFixed(1)}" width="${pw}" height="${ph}" rx="4" fill="${bgCol}" stroke="${borderCol}" stroke-width="1"/>
        <text x="${(rx + pw / 2).toFixed(1)}" y="${(ry + 11).toFixed(1)}" text-anchor="middle" fill="${textCol}" font-size="9.5" font-weight="700">${text}</text>
      </g>
    `;
  };
  let lastRiskX = -56;
  visBars.forEach((b, vi) => {
    const gi = startIdx + vi;
    const x = toX(vi);
    if (x - lastRiskX < 46) return;
    const hasBs = markerSet.has(gi);
    if (climaxFlags[gi]) {
      const y = Math.max(padT + 9, toY(b.high) - (hasBs ? 28 : 16));
      svg += drawRiskPill(x, y, '⚠派发', '#f59e0b', '#fde68a', 'rgba(30,27,18,0.92)');
      lastRiskX = x;
    } else if (breakdownFlags[gi]) {
      const y = Math.max(padT + 9, toY(b.high) - (hasBs ? 28 : 16));
      svg += drawRiskPill(x, y, '▼破位', '#f97316', '#fed7aa', 'rgba(38,20,12,0.92)');
      lastRiskX = x;
    } else if (bandWalkDownFlags[gi]) {
      const y = Math.min(priceBottom - 9, toY(b.low) + (hasBs ? 28 : 16));
      svg += drawRiskPill(x, y, '●开口', '#ef4444', '#fecaca', 'rgba(40,14,18,0.92)');
      lastRiskX = x;
    }
  });

  // TD9 (神奇九转 1-9)
  if (showTd9 && td9) {
    visBars.forEach((b, vi) => {
      const gi = startIdx + vi;
      const u = td9.up[gi];
      const d = td9.down[gi];
      const x = toX(vi);
      if (u > 0) {
        const y = Math.max(padT + 9, toY(b.high) - 7);
        if (u === 9) {
          svg += `<circle cx="${x.toFixed(1)}" cy="${(y - 2).toFixed(1)}" r="6.5" fill="rgba(6, 78, 59, 0.95)" stroke="#10b981" stroke-width="1.2"/>`;
          svg += `<text x="${x.toFixed(1)}" y="${(y + 1.5).toFixed(1)}" text-anchor="middle" fill="#a7f3d0" font-size="9.5" font-weight="800" class="mono">9</text>`;
        } else {
          svg += `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" text-anchor="middle" fill="#34d399" fill-opacity="0.88" font-size="9" font-weight="700" class="mono">${u}</text>`;
        }
      } else if (d > 0) {
        const y = Math.min(priceBottom - 5, toY(b.low) + 11);
        if (d === 9) {
          svg += `<circle cx="${x.toFixed(1)}" cy="${(y - 3).toFixed(1)}" r="6.5" fill="rgba(127, 29, 29, 0.95)" stroke="#ef4444" stroke-width="1.2"/>`;
          svg += `<text x="${x.toFixed(1)}" y="${(y + 0.5).toFixed(1)}" text-anchor="middle" fill="#fecaca" font-size="9.5" font-weight="800" class="mono">9</text>`;
        } else {
          svg += `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" text-anchor="middle" fill="#f87171" fill-opacity="0.88" font-size="9" font-weight="700" class="mono">${d}</text>`;
        }
      }
    });
  }

  // Volume divider & VOL5
  svg += `<line x1="${padL}" y1="${volTop - 6}" x2="${w - padR}" y2="${volTop - 6}" stroke="rgba(148,163,184,0.2)"/>`;
  svg += `<text x="${padL}" y="${volTop + 6}" fill="#64748b" font-size="9" class="mono">VOL</text>`;
  svg += `<text x="${w - padR + 5}" y="${volTop + 8}" fill="#94a3b8" font-size="9" class="mono">${fmtVol(maxVol)}</text>`;
  const volMa5 = vols.map((_, i) => {
    if (i < 4) return null;
    const avg = (vols[i] + vols[i - 1] + vols[i - 2] + vols[i - 3] + vols[i - 4]) / 5;
    return `${toX(i).toFixed(1)},${toVolY(avg).toFixed(1)}`;
  }).filter(Boolean);
  if (volMa5.length > 1) {
    svg += `<polyline fill="none" stroke="#f59e0b" stroke-width="1.1" points="${volMa5.join(' ')}"/>`;
  }

  // Sub-chart Oscillator (MACD / KDJ / RSI)
  if (hasSub) {
    svg += `<line x1="${padL}" y1="${subTop - 7}" x2="${w - padR}" y2="${subTop - 7}" stroke="rgba(148,163,184,0.2)"/>`;
    svg += `<text x="${padL}" y="${subTop + 5}" fill="#64748b" font-size="9" class="mono">${subInd}</text>`;

    if (subInd === 'MACD') {
      const dSlice = macd.dif.slice(startIdx, endIdx);
      const aSlice = macd.dea.slice(startIdx, endIdx);
      const hSlice = macd.hist.slice(startIdx, endIdx);
      const maxM = Math.max(0.001, ...dSlice.map(Math.abs), ...aSlice.map(Math.abs), ...hSlice.map(Math.abs));
      const toMY = v => subTop + ((maxM - v) / (2 * maxM)) * (subBottom - subTop);
      const yZero = toMY(0);
      svg += `<line x1="${padL}" y1="${yZero}" x2="${w - padR}" y2="${yZero}" stroke="rgba(148,163,184,0.4)" stroke-width="1"/>`;
      hSlice.forEach((hv, i) => {
        const yv = toMY(hv);
        const top = Math.min(yv, yZero);
        const bh = Math.max(1.5, Math.abs(yv - yZero));
        svg += `<rect x="${(toX(i) - barW / 2).toFixed(1)}" y="${top.toFixed(1)}" width="${barW}" height="${bh.toFixed(1)}" fill="${hv >= 0 ? 'var(--up)' : 'var(--down)'}" opacity="0.88"/>`;
      });
      svg += `<polyline fill="none" stroke="#f59e0b" stroke-width="1.6" points="${dSlice.map((v, i) => `${toX(i).toFixed(1)},${toMY(v).toFixed(1)}`).join(' ')}"/>`;
      svg += `<polyline fill="none" stroke="#38bdf8" stroke-width="1.5" points="${aSlice.map((v, i) => `${toX(i).toFixed(1)},${toMY(v).toFixed(1)}`).join(' ')}"/>`;
      // MACD Golden Cross / Death Cross dots
      let lastMcX = -32;
      for (let i = 1; i < dSlice.length; i++) {
        const golden = dSlice[i - 1] <= aSlice[i - 1] && dSlice[i] > aSlice[i];
        const death = dSlice[i - 1] >= aSlice[i - 1] && dSlice[i] < aSlice[i];
        if (!golden && !death) continue;
        const cx = toX(i);
        if (cx - lastMcX < 24) continue;
        lastMcX = cx;
        const cy = toMY(dSlice[i]);
        const col = golden ? '#ef4444' : '#10b981';
        svg += `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="3.2" fill="${col}" stroke="#0b111e" stroke-width="1"/>`;
      }
      svg += `<text x="${w - padR + 5}" y="${subTop + 8}" fill="#94a3b8" font-size="8.5" class="mono">+${maxM.toFixed(3)}</text>`;
      svg += `<text x="${w - padR + 5}" y="${subBottom - 2}" fill="#94a3b8" font-size="8.5" class="mono">-${maxM.toFixed(3)}</text>`;
    } else if (subInd === 'KDJ') {
      const kS = kdj.k.slice(startIdx, endIdx);
      const dS = kdj.d.slice(startIdx, endIdx);
      const jS = kdj.j.slice(startIdx, endIdx);
      const minK = Math.min(0, ...jS);
      const maxK = Math.max(100, ...jS);
      const toKY = v => subTop + ((maxK - v) / (maxK - minK || 1)) * (subBottom - subTop);
      [20, 80].forEach(ref => {
        svg += `<line x1="${padL}" y1="${toKY(ref)}" x2="${w - padR}" y2="${toKY(ref)}" stroke="rgba(148,163,184,0.2)" stroke-dasharray="3,3"/>`;
      });
      svg += `<polyline fill="none" stroke="#f59e0b" stroke-width="1.2" points="${kS.map((v, i) => `${toX(i).toFixed(1)},${toKY(v).toFixed(1)}`).join(' ')}"/>`;
      svg += `<polyline fill="none" stroke="#38bdf8" stroke-width="1.2" points="${dS.map((v, i) => `${toX(i).toFixed(1)},${toKY(v).toFixed(1)}`).join(' ')}"/>`;
      svg += `<polyline fill="none" stroke="#c084fc" stroke-width="1.2" points="${jS.map((v, i) => `${toX(i).toFixed(1)},${toKY(v).toFixed(1)}`).join(' ')}"/>`;
      svg += `<text x="${w - padR + 5}" y="${toKY(80)}" fill="#94a3b8" font-size="8.5" class="mono">80</text>`;
      svg += `<text x="${w - padR + 5}" y="${toKY(20)}" fill="#94a3b8" font-size="8.5" class="mono">20</text>`;
    } else if (subInd === 'RSI') {
      const r6 = rsi6.slice(startIdx, endIdx);
      const r14 = rsi14.slice(startIdx, endIdx);
      const toRY = v => subTop + ((100 - v) / 100) * (subBottom - subTop);
      svg += `<line x1="${padL}" y1="${toRY(80)}" x2="${w - padR}" y2="${toRY(80)}" stroke="#ef4444" stroke-opacity="0.45" stroke-dasharray="3,3"/>`;
      svg += `<line x1="${padL}" y1="${toRY(50)}" x2="${w - padR}" y2="${toRY(50)}" stroke="#94a3b8" stroke-opacity="0.3" stroke-dasharray="3,3"/>`;
      svg += `<line x1="${padL}" y1="${toRY(20)}" x2="${w - padR}" y2="${toRY(20)}" stroke="#10b981" stroke-opacity="0.45" stroke-dasharray="3,3"/>`;
      const drawR = (arr, col, sw = 1.2) => {
        const pts = arr.map((v, i) => (v !== null ? `${toX(i).toFixed(1)},${toRY(v).toFixed(1)}` : null)).filter(Boolean);
        return pts.length > 1 ? `<polyline fill="none" stroke="${col}" stroke-width="${sw}" points="${pts.join(' ')}"/>` : '';
      };
      svg += drawR(r14, '#f59e0b', 1.2) + drawR(r6, '#f8fafc', 1.3);

      // RSI 80/20 High-Sell / Oversold-Rebound markers with RSI14>=50 trend filter
      let lastObIdx = -6;
      let lastOsIdx = -6;
      for (let i = 1; i < r6.length; i++) {
        const cur6 = r6[i];
        const prev6 = r6[i - 1];
        const cur14 = r14[i];
        if (cur6 === null || prev6 === null) continue;
        const xPos = toX(i).toFixed(1);
        if (((prev6 < 80 && cur6 >= 80) || (prev6 >= 80 && cur6 < prev6 && prev6 >= 80)) && i - lastObIdx >= 4) {
          svg += `<text x="${xPos}" y="${(toRY(80) - 3).toFixed(1)}" text-anchor="middle" fill="#10b981" font-size="8.5" font-weight="600">▼高位兑现</text>`;
          lastObIdx = i;
        } else if (
          (
            ((prev6 > 20 && cur6 <= 20) || (prev6 <= 20 && cur6 > prev6)) ||
            (cur14 !== null && cur14 >= 50 && (cur6 <= 32 || prev6 <= 32) && cur6 > prev6 && (visBars[i].close >= visBars[i].open || visBars[i].close > visBars[i - 1].close))
          ) &&
          i - lastOsIdx >= 4
        ) {
          const gi = startIdx + i;
          const inBandWalk = bandWalkDownFlags[gi] || bandWalkDownFlags[gi - 1] || bandWalkDownFlags[gi - 2];
          if (inBandWalk) {
            svg += `<text x="${xPos}" y="${(toRY(20) + 10).toFixed(1)}" text-anchor="middle" fill="#94a3b8" opacity="0.7" font-size="8.5" font-weight="600">✖开口钝化</text>`;
          } else {
            const isStrongRebound = (cur14 !== null && cur14 >= 50) || cur6 > prev6;
            const label = cur6 > 20 && prev6 > 20 ? '▲回踩反弹' : (isStrongRebound ? '▲超卖反弹' : '▲超卖');
            const opacity = isStrongRebound ? '1' : '0.55';
            svg += `<text x="${xPos}" y="${(toRY(20) + 10).toFixed(1)}" text-anchor="middle" fill="#ef4444" opacity="${opacity}" font-size="8.5" font-weight="600">${label}</text>`;
          }
          lastOsIdx = i;
        }
      }

      svg += `<text x="${w - padR + 5}" y="${toRY(80)}" fill="#ef4444" font-size="8.5" class="mono">80</text>`;
      svg += `<text x="${w - padR + 5}" y="${toRY(50)}" fill="#94a3b8" font-size="8.5" class="mono">50</text>`;
      svg += `<text x="${w - padR + 5}" y="${toRY(20)}" fill="#10b981" font-size="8.5" class="mono">20</text>`;
    }
  }

  const fmtBarTime = t => {
    const s = String(t || '').trim();
    if (/^\d{12}$/.test(s)) {
      return `${s.slice(2, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)} ${s.slice(8, 10)}:${s.slice(10, 12)}`;
    }
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
      return s.slice(2, 16);
    }
    return s.slice(0, 16);
  };

  // Time axis labels
  const firstT = fmtBarTime(visBars[0]?.time);
  const midT = fmtBarTime(visBars[Math.floor(n / 2)]?.time);
  const lastT = fmtBarTime(visBars[n - 1]?.time);
  svg += `<text x="${padL}" y="${h - 4}" fill="#64748b" font-size="9" class="mono">${esc(firstT)}</text>`;
  svg += `<text x="${(padL + w - padR) / 2}" y="${h - 4}" text-anchor="middle" fill="#64748b" font-size="9" class="mono">${esc(midT)}</text>`;
  svg += `<text x="${w - padR}" y="${h - 4}" text-anchor="end" fill="#64748b" font-size="9" class="mono">${esc(lastT)}</text>`;

  // Crosshair
  svg += `<g id="chart-pro-crosshair" style="display:none;">
    <line id="ch-vline" x1="0" y1="${padT}" x2="0" y2="${hasSub ? subBottom : volBottom}" stroke="rgba(226,232,240,0.45)" stroke-dasharray="3,3"/>
    <line id="ch-hline" x1="${padL}" y1="0" x2="${w - padR}" y2="0" stroke="rgba(226,232,240,0.45)" stroke-dasharray="3,3"/>
    <g id="ch-trade-tip" style="display:none;"></g>
  </g>`;
  svg += `</svg>`;

  const buildHud = idx => {
    const b = visBars[idx];
    if (!b) return '';
    const prevC = idx > 0 ? visBars[idx - 1].close : b.open;
    const chg = isFiniteNum(prevC) && Number(prevC) > 0 && isFiniteNum(b.close)
      ? ((Number(b.close) - Number(prevC)) / Number(prevC)) * 100
      : null;
    const gIdx = startIdx + idx;
    let subTxt = '';
    if (subInd === 'MACD') {
      subTxt = `DIF:${fmtNum(macd.dif[gIdx], 3)} DEA:${fmtNum(macd.dea[gIdx], 3)}`;
    } else if (subInd === 'KDJ') {
      subTxt = `K:${fmtNum(kdj.k[gIdx], 1)} D:${fmtNum(kdj.d[gIdx], 1)} J:${fmtNum(kdj.j[gIdx], 1)}`;
    } else if (subInd === 'RSI') {
      subTxt = `RSI6:${fmtNum(rsi6[gIdx], 1)} RSI14:${fmtNum(rsi14[gIdx], 1)} (OB:80 / OS:20)`;
    }
    const ovPct = ovAligned?.[idx]?.ovPct;
    const ovTxt = isFiniteNum(ovPct)
      ? `<span style="color:#f472b6;">叠加 ${esc(overlay.name)} ${Number(ovPct) >= 0 ? '+' : ''}${fmtNum(ovPct)}%</span>`
      : '';
    const bollTxt = mainInd === 'BOLL' && isFiniteNum(bMid[idx])
      ? `<span>BOLL <span style="color:#38bdf8;">上:${fmtNum(bUp[idx], dec)}</span> <span style="color:#f59e0b;font-weight:700;">中:${fmtNum(bMid[idx], dec)}</span> <span style="color:#a855f7;">下:${fmtNum(bLow[idx], dec)}</span></span>`
      : '';
    const tdTxt = (showTd9 && td9)
      ? (td9.up[gIdx] > 0 ? `<span style="color:#34d399;">九转:高${td9.up[gIdx]}</span>` : td9.down[gIdx] > 0 ? `<span style="color:#f87171;">九转:低${td9.down[gIdx]}</span>` : '')
      : '';
    const tradeTxt = buildTradeHudBadges(klineTradesByVisIdx.get(idx), dec);
    return `
      <span>${esc(fmtBarTime(b.time) || '—')}</span>
      <span>开:${fmtNum(b.open, dec)} 高:${fmtNum(b.high, dec)} 低:${fmtNum(b.low, dec)} 收:<strong>${fmtNum(b.close, dec)}</strong></span>
      <span class="${chg === null ? 'muted' : chg >= 0 ? 'up-text' : 'down-text'}">${chg !== null ? `${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%` : '—'}</span>
      <span>量:${fmtVol(b.volume || 0)}</span>
      ${bollTxt}
      ${tdTxt}
      <span class="muted">${subTxt}</span>
      ${ovTxt}
      ${tradeTxt}
    `;
  };

  container.innerHTML = `<div id="chart-pro-hud" class="chart-hud mono">${buildHud(n - 1)}</div>${svg}`;

  const svgEl = container.querySelector('#chart-pro-svg');
  const chGroup = container.querySelector('#chart-pro-crosshair');
  const vline = container.querySelector('#ch-vline');
  const hline = container.querySelector('#ch-hline');
  const tipEl = container.querySelector('#ch-trade-tip');
  const hudEl = container.querySelector('#chart-pro-hud');

  svgEl?.addEventListener('mousemove', e => {
    if (window.__activeKlineDrag) return;
    const rect = svgEl.getBoundingClientRect();
    const scaleX = w / rect.width;
    const mx = (e.clientX - rect.left) * scaleX;
    const ratio = Math.max(0, Math.min(1, (mx - padL) / (w - padL - padR)));
    const idx = Math.round(ratio * (n - 1));
    const b = visBars[idx];
    if (!b) return;
    const cx = toX(idx);
    const cy = toY(b.close);
    chGroup.style.display = '';
    vline.setAttribute('x1', cx);
    vline.setAttribute('x2', cx);
    hline.setAttribute('y1', cy);
    hline.setAttribute('y2', cy);
    updateCrosshairTradeTip(tipEl, klineTradesByVisIdx.get(idx), cx, cy, { padL, padR, padT, priceBottom, w }, dec);
    hudEl.innerHTML = buildHud(idx);
  });

  svgEl?.addEventListener('mouseleave', () => {
    if (window.__activeKlineDrag) return;
    if (chGroup) chGroup.style.display = 'none';
    hudEl.innerHTML = buildHud(n - 1);
  });

  if (typeof options.onPan === 'function') {
    if (svgEl) {
      svgEl.style.cursor = window.__activeKlineDrag ? 'grabbing' : 'grab';
      svgEl.style.userSelect = 'none';
      svgEl.addEventListener('mousedown', e => {
        if (e.button !== 0) return;
        e.preventDefault();
        const rect = svgEl.getBoundingClientRect();
        const plotPx = Math.max(40, rect.width * ((w - padL - padR) / w));
        const pxPerBar = plotPx / Math.max(1, visibleCount);
        window.__activeKlineDrag = {
          startX: e.clientX,
          startOffset: viewOffset,
          lastOffset: viewOffset,
          pxPerBar,
          maxOffset,
          onPan: options.onPan,
          container
        };
        svgEl.style.cursor = 'grabbing';
        if (chGroup) chGroup.style.display = 'none';
      });
    }

    if (!window.__klineDragBound) {
      window.__klineDragBound = true;
      window.addEventListener('mousemove', e => {
        const d = window.__activeKlineDrag;
        if (!d) return;
        const dx = e.clientX - d.startX;
        const deltaBars = Math.round(dx / d.pxPerBar);
        const nextOffset = Math.max(0, Math.min(d.maxOffset, d.startOffset + deltaBars));
        if (nextOffset !== d.lastOffset) {
          d.lastOffset = nextOffset;
          d.onPan(nextOffset);
        }
      });
      window.addEventListener('mouseup', () => {
        const d = window.__activeKlineDrag;
        if (!d) return;
        window.__activeKlineDrag = null;
        const curSvg = d.container?.querySelector('#chart-pro-svg');
        if (curSvg) curSvg.style.cursor = 'grab';
      });
    }
  }

  if (typeof options.onZoom === 'function') {
    svgEl?.addEventListener('wheel', e => {
      e.preventDefault();
      if (Math.abs(e.deltaY) < 1) return;
      const step = Math.max(6, Math.round(visibleCount * 0.15));
      const delta = e.deltaY > 0 ? step : -step;
      const nextCount = Math.min(bars.length, Math.max(24, visibleCount + delta));
      if (nextCount !== visibleCount) options.onZoom(nextCount);
    }, { passive: false });
  }
}
