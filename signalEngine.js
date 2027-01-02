/**
 * Short-term A-share technical indicator & buy/sell signal engine.
 * Computes MA, RSI, MACD, BOLL, and Volume Ratio on OHLCV bars.
 */

function calcSMA(values, period) {
  const out = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = Number((sum / period).toFixed(3));
  }
  return out;
}

function calcEMA(values, period) {
  const out = new Array(values.length).fill(null);
  if (values.length === 0) return out;
  const k = 2 / (period + 1);
  let ema = values[0];
  out[0] = ema;
  for (let i = 1; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
    out[i] = ema;
  }
  return out;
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
  const rsiOf = (g, l) => (g === 0 && l === 0 ? 50 : l === 0 ? 100 : g === 0 ? 0 : Number((100 - 100 / (1 + g / l)).toFixed(2)));
  out[period] = rsiOf(avgGain, avgLoss);

  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const g = diff > 0 ? diff : 0;
    const l = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + g) / period;
    avgLoss = (avgLoss * (period - 1) + l) / period;
    out[i] = rsiOf(avgGain, avgLoss);
  }
  return out;
}

function calcMACD(closes, fast = 12, slow = 26, signal = 9) {
  const emaFast = calcEMA(closes, fast);
  const emaSlow = calcEMA(closes, slow);
  const dif = closes.map((_, i) =>
    emaFast[i] !== null && emaSlow[i] !== null ? emaFast[i] - emaSlow[i] : 0
  );
  const dea = calcEMA(dif, signal);
  const hist = dif.map((d, i) => Number(((d - dea[i]) * 2).toFixed(4)));
  return {
    dif: dif.map(v => Number(v.toFixed(4))),
    dea: dea.map(v => Number(v.toFixed(4))),
    hist
  };
}

function calcBOLL(closes, period = 20, mult = 2) {
  const mid = calcSMA(closes, period);
  const upper = new Array(closes.length).fill(null);
  const lower = new Array(closes.length).fill(null);
  for (let i = period - 1; i < closes.length; i++) {
    const slice = closes.slice(i - period + 1, i + 1);
    const mean = mid[i];
    const variance = slice.reduce((acc, v) => acc + (v - mean) ** 2, 0) / period;
    const std = Math.sqrt(variance);
    upper[i] = Number((mean + mult * std).toFixed(3));
    lower[i] = Number((mean - mult * std).toFixed(3));
  }
  return { mid, upper, lower };
}

/**
 * Analyze OHLCV bars + optional real-time microstructure data
 * and produce short-term signals + chart markers.
 * Each bar: { time, open, high, low, close, volume }
 * micro: { vwap, vwapDevPct, tickFlowRatio, bid1Vol, ask1Vol, orderImbalance, marketMakerSymmetric }
 */
function detectVolumeBollRisks(bars, boll, rsi6) {
  const n = bars.length;
  const climaxFlags = new Array(n).fill(false);
  const breakdownFlags = new Array(n).fill(false);
  const bandWalkDownFlags = new Array(n).fill(false);

  for (let i = 20; i < n; i++) {
    const winVols = [];
    for (let k = i - 20; k < i; k++) winVols.push(bars[k].volume || 0);
    const meanV = winVols.reduce((a, b) => a + b, 0) / 20;
    const varV = winVols.reduce((a, b) => a + (b - meanV) ** 2, 0) / 20;
    const stdV = Math.sqrt(varV) || 1;
    const curV = bars[i].volume || 0;
    const volRatio20 = meanV > 0 ? curV / meanV : 0;
    const volZ = (curV - meanV) / stdV;

    const b = bars[i];
    const span = Math.max(0.0001, b.high - b.low);
    const closePos = (b.close - b.low) / span;
    const nearUpper = boll.upper[i] !== null && b.high >= boll.upper[i] * 0.995;
    const highRsi = rsi6[i] !== null && rsi6[i] >= 72;

    if ((volRatio20 >= 2.5 || volZ >= 2.5) && (b.close < b.open || closePos < 0.35) && (nearUpper || highRsi)) {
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

    if (
      boll.lower[i] !== null &&
      boll.lower[i - 1] !== null &&
      b.close < boll.lower[i] &&
      boll.lower[i] < boll.lower[i - 1] &&
      b.close < b.open
    ) {
      bandWalkDownFlags[i] = true;
    }
  }

  return { climaxFlags, breakdownFlags, bandWalkDownFlags };
}

const FACTOR_GROUPS = [
  { key: 'volume_flow', label: '资金量能' },
  { key: 'trend_ma', label: '趋势均线' },
  { key: 'momentum_rsi', label: '动量RSI' },
  { key: 'pattern_position', label: '形态位置' },
  { key: 'other', label: '其他' }
];
const FACTOR_GROUP_KEY_SET = new Set(FACTOR_GROUPS.map(g => g.key));
const FACTOR_DISCLAIMER = '分组为解释用途，非新评分体系';

function classifyReasonGroup(reason) {
  const text = String(reason || '');
  if (/资金量能|量比|放量拉升|放量下跌|巨量派发|算法吸筹|资金派发|涨停封单|涨停铁板强封|涨停弱封/.test(text)) {
    return 'volume_flow';
  }
  if (/趋势均线|MA\d|均线|Minervini|SEPA|趋势模板/.test(text)) {
    return 'trend_ma';
  }
  if (/动量RSI|RSI|MACD|超卖|超买|高位兑现|高位钝化|动能/.test(text)) {
    return 'momentum_rsi';
  }
  if (/形态位置|布林|BOLL|箱体|达瓦斯|威科夫|LPS|SOW|Spring|Upthrust|下影|冲高回落|三红兵|阳包阴|吞没|VCP|烂板|封板锁仓|支撑|承压|杀跌|破位/.test(text)) {
    return 'pattern_position';
  }
  return 'other';
}

/**
 * Group scored reason entries into explainability factor buckets without altering weights.
 * Guarantees sum(groups.subtotal) === totalScore (unclassified -> 'other', clamp diff -> 'other').
 */
function groupSignalReasons(entries, totalScore = null) {
  const buckets = new Map();
  for (const g of FACTOR_GROUPS) {
    buckets.set(g.key, { key: g.key, label: g.label, subtotal: 0, items: [] });
  }

  let rawSum = 0;
  for (const entry of (Array.isArray(entries) ? entries : [])) {
    if (!entry || typeof entry !== 'object') continue;
    const delta = Number(entry.delta);
    if (!Number.isFinite(delta) || delta === 0) continue;
    const roundedDelta = Math.round(delta);
    const reasonText = String(entry.reason || '未命名依据');
    const explicitKey = typeof entry.group === 'string' && FACTOR_GROUP_KEY_SET.has(entry.group)
      ? entry.group
      : classifyReasonGroup(reasonText);
    const bucket = buckets.get(explicitKey) || buckets.get('other');
    bucket.subtotal += roundedDelta;
    bucket.items.push({ reason: reasonText, delta: roundedDelta });
    rawSum += roundedDelta;
  }

  const finalTotal = Number.isFinite(Number(totalScore)) ? Math.round(Number(totalScore)) : rawSum;
  const clampedDelta = finalTotal - rawSum;
  if (clampedDelta !== 0) {
    const otherBucket = buckets.get('other');
    otherBucket.subtotal += clampedDelta;
    otherBucket.items.push({
      reason: '总分区间截断(-100~100)',
      delta: clampedDelta
    });
  }

  const groups = FACTOR_GROUPS.map(g => buckets.get(g.key));
  const sumCheck = groups.reduce((acc, g) => acc + g.subtotal, 0);

  return {
    disclaimer: FACTOR_DISCLAIMER,
    totalScore: finalTotal,
    rawScore: rawSum,
    clampedDelta,
    sumCheck,
    groups
  };
}

function analyzeShortTermSignals(bars, micro = null) {
  if (!bars || bars.length < 26) {
    return {
      score: 0,
      action: '观望',
      actionLevel: 'neutral',
      reasons: ['K线数据不足'],
      factorBreakdown: groupSignalReasons([], 0),
      indicators: {},
      markers: []
    };
  }

  const closes = bars.map(b => b.close);
  const volumes = bars.map(b => b.volume || 0);
  const ma5 = calcSMA(closes, 5);
  const ma10 = calcSMA(closes, 10);
  const ma20 = calcSMA(closes, 20);
  const rsi6 = calcRSI(closes, 6);
  const rsi12 = calcRSI(closes, 12);
  const rsi14 = calcRSI(closes, 14);
  const macd = calcMACD(closes);
  const boll = calcBOLL(closes, 20, 2);
  const { climaxFlags, breakdownFlags, bandWalkDownFlags } = detectVolumeBollRisks(bars, boll, rsi6);

  // Compute historical B/S markers across bars (debounced to avoid consecutive clutter)
  const markers = [];
  let lastMarkerIdx = -10;
  let lastMarkerType = null;
  for (let i = 20; i < bars.length; i++) {
    const crossUpMA = ma5[i - 1] <= ma10[i - 1] && ma5[i] > ma10[i];
    const crossDownMA = ma5[i - 1] >= ma10[i - 1] && ma5[i] < ma10[i];
    const crossUpMACD = macd.dif[i - 1] <= macd.dea[i - 1] && macd.dif[i] > macd.dea[i];
    const crossDownMACD = macd.dif[i - 1] >= macd.dea[i - 1] && macd.dif[i] < macd.dea[i];
    const inBandWalk = bandWalkDownFlags[i] || bandWalkDownFlags[i - 1];
    const macdHealthy = macd.dif[i] >= macd.dea[i] || macd.hist[i] > macd.hist[i - 1] || (rsi6[i] !== null && rsi6[i] <= 30);
    const trendConstructive = (rsi14[i] !== null && rsi14[i] >= 50) || (ma10[i] !== null && ma20[i] !== null && ma10[i] > ma20[i]);
    const priceStabilized = bars[i].close >= bars[i].open || bars[i].close > bars[i - 1].close;
    const deepOversoldRebound = rsi6[i] !== null && rsi6[i] <= 20 && ((rsi14[i] !== null && rsi14[i] >= 50) || (rsi6[i - 1] !== null && rsi6[i] > rsi6[i - 1]));
    const pullbackOversoldRebound = trendConstructive && priceStabilized && rsi6[i] !== null && rsi6[i - 1] !== null && (rsi6[i] <= 32 || rsi6[i - 1] <= 32) && rsi6[i] > rsi6[i - 1];
    const rsiOversoldRebound = !inBandWalk && (deepOversoldRebound || pullbackOversoldRebound);
    const inUptrend = ma5[i] !== null && ma10[i] !== null && ma20[i] !== null && ma5[i] > ma10[i] && ma10[i] > ma20[i] && macd.dif[i] > macd.dea[i] && bars[i].close >= ma5[i];
    const rsiOverboughtSell = rsi6[i] !== null && rsi6[i] >= 80 && !inUptrend;
    const isBuy = (crossUpMA && macdHealthy) || rsiOversoldRebound || (crossUpMACD && rsi6[i] < 55);
    const isSell = (crossDownMA && !inUptrend) || rsiOverboughtSell || climaxFlags[i] || breakdownFlags[i] || (crossDownMACD && rsi6[i] > 50);

    if (isBuy && (lastMarkerType !== 'BUY' || i - lastMarkerIdx >= 4)) {
      markers.push({ index: i, time: bars[i].time, type: 'BUY', price: bars[i].low });
      lastMarkerIdx = i;
      lastMarkerType = 'BUY';
    } else if (isSell && (lastMarkerType !== 'SELL' || i - lastMarkerIdx >= 4)) {
      markers.push({ index: i, time: bars[i].time, type: 'SELL', price: bars[i].high });
      lastMarkerIdx = i;
      lastMarkerType = 'SELL';
    }
  }

  // Evaluate latest bar
  const n = bars.length - 1;
  const last = bars[n];
  const prev = bars[n - 1];
  let score = 0;
  const reasons = [];
  const factorEntries = [];
  const addScore = (delta, group, label, pushReason = false, unshiftReason = false) => {
    score += delta;
    factorEntries.push({ group, delta, reason: label });
    if (pushReason) {
      if (unshiftReason) reasons.unshift(label);
      else reasons.push(label);
    }
  };

  const isLimitUpSealed = last.open === last.close && last.high === last.low && last.close >= prev.close &&
    (ma20[n] === null || last.close >= ma20[n]) &&
    ((micro?.orderImbalance !== null && micro?.orderImbalance !== undefined && micro.orderImbalance >= 0.85) ||
     (prev && prev.open === prev.close && prev.high === prev.low && prev.close === last.close));

  // 1. MA5 / MA10 Cross & Alignment
  if (ma5[n - 1] !== null && ma10[n - 1] !== null) {
    if (ma5[n - 1] <= ma10[n - 1] && ma5[n] > ma10[n]) {
      addScore(32, 'trend_ma', 'MA5上穿MA10金叉', true);
    } else if (ma5[n - 1] >= ma10[n - 1] && ma5[n] < ma10[n]) {
      addScore(-32, 'trend_ma', 'MA5下穿MA10死叉', true);
    } else if (ma5[n] > ma10[n] && ma10[n] > (ma20[n] || 0)) {
      addScore(12, 'trend_ma', '短期均线多头排列', true);
    } else if (ma5[n] < ma10[n] && ma10[n] < (ma20[n] || Infinity)) {
      addScore(-12, 'trend_ma', '短期均线空头压制', true);
    }
  }

  // 2. RSI6 / RSI14 Overbought (80) / Oversold (20) with Trend & BOLL Band-Walk Filter
  const curRsi6 = rsi6[n];
  const prevRsi6 = rsi6[n - 1];
  const curRsi14 = rsi14[n];
  const curBandWalkDown = bandWalkDownFlags[n] || bandWalkDownFlags[n - 1];
  if (curRsi6 !== null) {
    if (curRsi6 <= 20) {
      if (curBandWalkDown) {
        addScore(-10, 'momentum_rsi', `RSI6超卖但BOLL开口向下，屏蔽抄底 (${curRsi6})`, true);
      } else if (curRsi14 !== null && curRsi14 >= 50) {
        addScore(32, 'momentum_rsi', `超卖反弹 (RSI6=${curRsi6}≤20, RSI14=${curRsi14}≥50)`, true);
      } else if (prevRsi6 !== null && curRsi6 > prevRsi6) {
        addScore(24, 'momentum_rsi', `超卖拐头反弹 (RSI6=${curRsi6}≤20)`, true);
      } else {
        addScore(12, 'momentum_rsi', `RSI6超卖钝化 (${curRsi6}≤20, 防接飞刀)`, true);
      }
    } else if (curRsi6 <= 32 || (prevRsi6 !== null && prevRsi6 <= 32)) {
      const curTrendConstructive = (curRsi14 !== null && curRsi14 >= 50) || (ma10[n] !== null && ma20[n] !== null && ma10[n] > ma20[n]);
      const curPriceStabilized = last.close >= last.open || last.close > prev.close;
      if (!curBandWalkDown && curTrendConstructive && curPriceStabilized && prevRsi6 !== null && curRsi6 > prevRsi6) {
        addScore(26, 'momentum_rsi', `强势回踩超卖拐头 (RSI6=${curRsi6}←${prevRsi6}, RSI14=${curRsi14 ?? '--'})`, true);
      } else if (curRsi6 <= 30) {
        addScore(12, 'momentum_rsi', `RSI6偏低 (${curRsi6})`, true);
      }
    } else if (curRsi6 >= 80) {
      const curInUptrend = ma5[n] !== null && ma10[n] !== null && ma20[n] !== null && ma5[n] > ma10[n] && ma10[n] > ma20[n] && macd.dif[n] > macd.dea[n] && last.close >= ma5[n];
      if (isLimitUpSealed) {
        const sealWan = micro?.sealAmountWan || 0;
        const sealRatio = micro?.sealRatioToTurnover ?? null;
        const sealCapPct = micro?.sealCapRatioPct ?? null;
        const openCnt = micro?.openBoardCount || 0;
        const sealLeakWan = micro?.sealLeakWan || 0;
        const sealStr = sealWan >= 10000 ? `封单${(sealWan / 10000).toFixed(2)}亿` : sealWan > 0 ? `封单${sealWan}万` : '';
        const ratioStr = sealRatio !== null ? `封成比${sealRatio}` : '';
        const capStr = sealCapPct !== null ? `封流比${sealCapPct}%` : '';
        const metaTxt = [sealStr, ratioStr, capStr].filter(Boolean).join(' · ');
        if (micro?.sealWithdrawing || sealLeakWan >= 2000) {
          addScore(-22, 'volume_flow', `⚠️ 涨停封单异动(${micro?.sealWithdrawing ? '撤单骤减' : `漏单${sealLeakWan}万`})${metaTxt ? ` · ${metaTxt}` : ''}`, true);
        } else if (openCnt >= 2) {
          addScore(-12, 'pattern_position', `曾炸板${openCnt}次烂板风险${metaTxt ? ` (${metaTxt})` : ''}`, true);
        } else if (sealWan >= 10000 || (sealRatio !== null && sealRatio >= 0.5) || (sealCapPct !== null && sealCapPct >= 1.0)) {
          addScore(20, 'volume_flow', `涨停铁板强封 (${metaTxt || `RSI6=${curRsi6}`})`, true);
        } else if (sealWan > 0 && sealWan < 2000 && sealRatio !== null && sealRatio < 0.1 && (sealCapPct === null || sealCapPct < 0.3)) {
          addScore(-8, 'volume_flow', `涨停弱封防炸板 (${metaTxt})`, true);
        } else {
          addScore(8, 'pattern_position', `涨停封板锁仓 (${metaTxt || `RSI6=${curRsi6}≥80，多头封死`})`, true);
        }
      } else if (curInUptrend) {
        addScore(-6, 'momentum_rsi', `RSI6高位钝化 (${curRsi6}≥80，多头主升守MA5)`, true);
      } else {
        addScore(-32, 'momentum_rsi', `高位兑现 (RSI6=${curRsi6}≥80)`, true);
      }
    } else if (curRsi6 >= 70) {
      addScore(-10, 'momentum_rsi', `RSI6偏高 (${curRsi6})`, true);
    }
  }

  // 2b. VSA High-Volume Climax / BOLL Mid Breakdown / Band-Walk Sentinel
  let riskAlert = null;
  if (micro?.sealWithdrawing || (micro?.sealLeakWan || 0) >= 2000) {
    riskAlert = {
      level: 'caution',
      label: micro?.sealWithdrawing ? '🟡 封单撤离' : '🟡 封板漏单',
      detail: micro?.sealWithdrawing
        ? '涨停买一封单骤减50%以上或出现卖盘，警惕炸板风险'
        : `涨停封板期间漏单成交已达 ${micro.sealLeakWan} 万，留意筹码松动`
    };
  } else if (bandWalkDownFlags[n]) {
    addScore(-25, 'pattern_position', '🔴 BOLL开口向下杀跌 (屏蔽RSI抄底)', true, true);
    riskAlert = { level: 'danger', label: '🔴 开口杀跌', detail: '跌破BOLL下轨且下轨拐头向下，屏蔽超卖抄底' };
  } else if (breakdownFlags[n]) {
    addScore(-30, 'pattern_position', '🟠 巨量后跌破BOLL中轨 (破位确认)', true, true);
    riskAlert = { level: 'warn', label: '🟠 破位确认', detail: '高位巨量后跌破15m BOLL中轨，建议减仓防守' };
  } else if (climaxFlags[n]) {
    addScore(-35, 'volume_flow', '🟡 高位巨量派发 (Climax ≥2.5x)', true, true);
    riskAlert = { level: 'caution', label: '🟡 巨量派发', detail: '高位放量≥2.5倍且收阴/长上影，警惕派发' };
  } else {
    for (let k = Math.max(20, n - 5); k < n; k++) {
      if (climaxFlags[k]) {
        riskAlert = { level: 'caution', label: '🟡 近期巨量派发', detail: '近5根K线出现高位巨量派发，关注BOLL中轨支撑' };
        break;
      }
    }
  }

  // 3. MACD Momentum
  if (macd.dif[n - 1] <= macd.dea[n - 1] && macd.dif[n] > macd.dea[n]) {
    addScore(25, 'momentum_rsi', 'MACD金叉动能转强', true);
  } else if (macd.dif[n - 1] >= macd.dea[n - 1] && macd.dif[n] < macd.dea[n]) {
    addScore(-25, 'momentum_rsi', 'MACD死叉动能转弱', true);
  } else if (macd.hist[n] > 0 && macd.hist[n] > macd.hist[n - 1]) {
    addScore(8, 'momentum_rsi', 'MACD红柱动能增强', false);
  } else if (macd.hist[n] < 0 && macd.hist[n] < macd.hist[n - 1]) {
    addScore(-8, 'momentum_rsi', 'MACD绿柱动能减弱', false);
  }

  // 4. BOLL Bands
  if (boll.lower[n] !== null && boll.upper[n] !== null) {
    if (last.close <= boll.lower[n] * 1.004) {
      addScore(20, 'pattern_position', '触及布林下轨支撑', true);
    } else if (last.close >= boll.upper[n] * 0.996) {
      addScore(-20, 'pattern_position', '触及布林上轨压力', true);
    }
  }

  // 5. Volume Ratio (vs 5-bar avg volume)
  const avgVol5 = volumes.slice(Math.max(0, n - 5), n).reduce((a, b) => a + b, 0) / 5 || 1;
  const volRatio = Number((last.volume / avgVol5).toFixed(2));
  const barChangePct = prev.close > 0 ? ((last.close - prev.close) / prev.close) * 100 : 0;

  if (volRatio >= 1.5 && barChangePct > 0.6) {
    addScore(18, 'volume_flow', `放量拉升 (量比 ${volRatio})`, true);
  } else if (volRatio >= 1.5 && barChangePct < -0.6) {
    addScore(-18, 'volume_flow', `放量下跌 (量比 ${volRatio})`, true);
  }

  // 6. Darvas Box (20-bar range) & Wyckoff VSA (LPS / SOW)
  const boxBars = bars.slice(Math.max(0, n - 20), n);
  const boxHigh = Math.max(...boxBars.map(b => b.high));
  const boxLow = Math.min(...boxBars.map(b => b.low));
  const boxSpan = boxHigh - boxLow || 1;
  const boxPos = Number((((last.close - boxLow) / boxSpan) * 100).toFixed(1));

  const hadSurgeRecently = bars.slice(Math.max(5, n - 10), n).some((b, idx, arr) => {
    const baseIdx = Math.max(5, n - 10) + idx;
    const avgV = volumes.slice(Math.max(0, baseIdx - 5), baseIdx).reduce((a, c) => a + c, 0) / 5 || 1;
    return b.close > b.open && b.volume / avgV >= 1.8;
  });

  const isWyckoffLps = hadSurgeRecently && volRatio <= 0.78 && last.close >= boxLow && last.close >= (ma20[n] || 0) * 0.995;
  if (isWyckoffLps) {
    addScore(22, 'pattern_position', `威科夫缩量回踩LPS (箱体${boxPos}%)`, true);
  } else if (volRatio >= 1.5 && last.close < boxLow) {
    addScore(-28, 'pattern_position', '放量跌破箱体下沿(SOW)', true);
  } else if (boxPos <= 15) {
    addScore(12, 'pattern_position', `箱体下沿支撑 (${boxPos}%)`, true);
  } else if (boxPos >= 92 && !isLimitUpSealed) {
    addScore(-12, 'pattern_position', `箱体上沿承压 (${boxPos}%)`, true);
  }

  // 7. Stop-Hunt Spring (长下影扫损收回) / Upthrust (长上影诱多)
  const body = Math.abs(last.close - last.open);
  const lowerShadow = Math.min(last.open, last.close) - last.low;
  const upperShadow = last.high - Math.max(last.open, last.close);
  const vwapRef = micro?.vwap || ma5[n] || last.open;

  const isSpring = lowerShadow > body * 1.8 && last.close > 0 && lowerShadow / last.close >= 0.012 && last.close >= vwapRef * 0.998;
  if (isSpring) {
    addScore(24, 'pattern_position', '下影扫损收回(Spring)', true);
  } else if (upperShadow > body * 1.8 && last.close > 0 && upperShadow / last.close >= 0.012 && last.close < vwapRef) {
    addScore(-24, 'pattern_position', '冲高回落(Upthrust)', true);
  }

  // 8. Real-time VWAP & Tick Flow (算法净买度 / 做市商提示)
  if (micro) {
    if (Number.isFinite(micro.vwapDevPct) && Number.isFinite(micro.tickFlowRatio)) {
      if (micro.vwapDevPct >= 0.25 && micro.tickFlowRatio >= 0.62) {
        addScore(14, 'volume_flow', `均价线上方算法吸筹 (流向${Math.round(micro.tickFlowRatio * 100)}%)`, true);
      } else if (micro.vwapDevPct <= -0.35 && micro.tickFlowRatio <= 0.38) {
        addScore(-14, 'volume_flow', `均价线下方资金派发 (流向${Math.round(micro.tickFlowRatio * 100)}%)`, true);
      }
    }
    if (micro.marketMakerSymmetric) {
      reasons.push('做市商双边对称报价');
    }
  }

  // 9. Three Red Soldiers (三红兵连阳推进形态) & Bullish Engulfing (阳包阴)
  const soldiers = detectThreeRedSoldiers(bars);
  if (soldiers.matched) {
    addScore(24, 'pattern_position', `三红兵连阳推进 (+${soldiers.gainPct}%)`, true);
  }
  const engulfing = detectBullishEngulfing(bars);
  if (engulfing) {
    addScore(18, 'pattern_position', '阳包阴看涨吞没', true);
  }

  // 10. Industry-standard quant detectors (Minervini SEPA, Bollinger Squeeze, Darvas Breakout, MACD Zero Cross)
  const minerviniTrend = detectMinerviniTrend(bars);
  if (minerviniTrend) {
    addScore(20, 'trend_ma', 'Minervini趋势模板(SEPA)', true);
  }
  const bollingerSqueeze = detectBollingerSqueezeBreakout(bars, boll, volRatio);
  if (bollingerSqueeze) {
    addScore(22, 'pattern_position', '布林收口放量突破(VCP)', true);
  }
  const darvasBreakout = last.close > boxHigh && last.close > last.open && volRatio >= 1.5;
  if (darvasBreakout) {
    addScore(22, 'pattern_position', `达瓦斯箱体放量突破 (量比 ${volRatio})`, true);
  }
  const macdZeroCross = macd.dif[n - 1] <= macd.dea[n - 1] && macd.dif[n] > macd.dea[n] && macd.dif[n] >= -0.05;
  const wyckoffAccumulation = Boolean(isWyckoffLps || isSpring);

  score = Math.max(-100, Math.min(100, Math.round(score)));
  const factorBreakdown = groupSignalReasons(factorEntries, score);

  let action = '观望震荡';
  let actionLevel = 'neutral';
  if (score >= 40) {
    action = '短线买点';
    actionLevel = 'strong_buy';
  } else if (score >= 16) {
    action = '偏多关注';
    actionLevel = 'buy';
  } else if (score <= -40) {
    action = '短线卖点';
    actionLevel = 'strong_sell';
  } else if (score <= -16) {
    action = '偏空高抛';
    actionLevel = 'sell';
  }

  return {
    score,
    action,
    actionLevel,
    reasons: reasons.length ? reasons : ['多空均衡，暂无明显突破信号'],
    factorBreakdown,
    indicators: {
      ma5: ma5[n],
      ma10: ma10[n],
      ma20: ma20[n],
      rsi6: curRsi6,
      rsi12: rsi12[n],
      rsi14: curRsi14,
      riskAlert,
      macdDif: macd.dif[n],
      macdDea: macd.dea[n],
      macdHist: macd.hist[n],
      bollUpper: boll.upper[n],
      bollMid: boll.mid[n],
      bollLower: boll.lower[n],
      volRatio,
      boxHigh: Number(boxHigh.toFixed(2)),
      boxLow: Number(boxLow.toFixed(2)),
      boxPos,
      vwap: micro?.vwap ?? null,
      vwapDevPct: micro?.vwapDevPct ?? null,
      tickFlowRatio: micro?.tickFlowRatio ?? null,
      orderImbalance: micro?.orderImbalance ?? null,
      marketMakerSymmetric: micro?.marketMakerSymmetric ?? false,
      threeRedSoldiers: soldiers.matched,
      threeRedSoldiersGainPct: soldiers.gainPct,
      bullishEngulfing: engulfing,
      minerviniTrend,
      bollingerSqueeze,
      darvasBreakout,
      wyckoffAccumulation,
      macdZeroCross
    },
    series: { ma5, ma10, ma20, boll },
    markers
  };
}

/**
 * Detect Three White Soldiers (三红兵) on the latest 3 bars, adapted for A-share launches:
 * - Bar 1 allows small setup candle (>= 0.1% body) and moderate upper wick
 * - Bar 2 & Bar 3 require steady follow-through (>= 0.2% body) and controlled upper wick
 * - Rising closes & stepping opens, combined 3-bar gain >= 0.8%
 */
function detectThreeRedSoldiers(bars) {
  if (!Array.isArray(bars) || bars.length < 3) {
    return { matched: false, gainPct: 0 };
  }
  const b1 = bars[bars.length - 3];
  const b2 = bars[bars.length - 2];
  const b3 = bars[bars.length - 1];
  const trio = [b1, b2, b3];

  for (let i = 0; i < trio.length; i++) {
    const b = trio[i];
    if (!(b && b.open > 0 && b.close > b.open)) {
      return { matched: false, gainPct: 0 };
    }
    const body = b.close - b.open;
    const bodyPct = body / b.open;
    const minBodyPct = i === 0 ? 0.001 : 0.002;
    if (bodyPct < minBodyPct) {
      return { matched: false, gainPct: 0 };
    }
    const upperShadow = b.high - b.close;
    const maxShadow = i === 0
      ? Math.max(body * 1.5, b.close * 0.008)
      : Math.max(body * 1.2, b.close * 0.006);
    if (upperShadow > maxShadow) {
      return { matched: false, gainPct: 0 };
    }
  }

  const risingCloses = b1.close < b2.close && b2.close < b3.close;
  const openStepOk =
    b2.open >= b1.open * 0.995 && b2.open <= b1.close * 1.015 &&
    b3.open >= b2.open * 0.995 && b3.open <= b2.close * 1.015;
  const gainRatio = (b3.close - b1.open) / b1.open;

  if (!risingCloses || !openStepOk || gainRatio < 0.008) {
    return { matched: false, gainPct: 0 };
  }

  return { matched: true, gainPct: Number((gainRatio * 100).toFixed(2)) };
}

function detectBullishEngulfing(bars) {
  if (!Array.isArray(bars) || bars.length < 2) return false;
  const prev = bars[bars.length - 2];
  const curr = bars[bars.length - 1];
  if (!(prev && curr && prev.open > 0 && curr.open > 0)) return false;
  return (
    prev.close < prev.open &&
    curr.close > curr.open &&
    curr.open <= prev.close * 1.003 &&
    curr.close >= prev.open &&
    (curr.close - curr.open) / curr.open >= 0.01
  );
}

/**
 * Check whether daily bars had at least one limit-up within the latest N trading days.
 */
function detectRecentLimitUp(dailyBars, limitPct = 10, name = '', lookbackDays = 5) {
  const n = Math.max(1, Math.min(60, Math.floor(Number(lookbackDays) || 5)));
  if (!Array.isArray(dailyBars) || dailyBars.length < 2) {
    return { matched: false, count: 0, latestDaysAgo: null, latestDate: null, latestPct: null };
  }
  const isST = /st/i.test(String(name || ''));
  const threshold = isST ? 4.7 : limitPct >= 30 ? 29.5 : limitPct >= 20 ? 19.6 : 9.7;

  const startIdx = Math.max(1, dailyBars.length - n);
  let count = 0;
  let latestIdx = -1;
  let latestPct = null;

  for (let i = startIdx; i < dailyBars.length; i++) {
    const prevClose = dailyBars[i - 1]?.close;
    const close = dailyBars[i]?.close;
    if (!(prevClose > 0 && close > 0)) continue;
    const pct = ((close - prevClose) / prevClose) * 100;
    if (pct >= threshold) {
      count++;
      latestIdx = i;
      latestPct = Number(pct.toFixed(2));
    }
  }

  return {
    matched: count > 0,
    count,
    latestDaysAgo: latestIdx >= 0 ? (dailyBars.length - 1 - latestIdx) : null,
    latestDate: latestIdx >= 0 ? dailyBars[latestIdx].time : null,
    latestPct
  };
}

/**
 * Compute price position percentile within recent N daily bars (0% = lowest low, 100% = highest high).
 */
function calcPriceRangePosition(dailyBars, lookback = 60) {
  if (!Array.isArray(dailyBars) || dailyBars.length < 5) {
    return null;
  }
  const slice = dailyBars.slice(-Math.max(5, Math.min(120, Number(lookback) || 60)));
  const minLow = Math.min(...slice.map(b => b.low));
  const maxHigh = Math.max(...slice.map(b => b.high));
  const lastClose = slice[slice.length - 1].close;
  const span = maxHigh - minLow;
  const posPct = span > 0 ? Number((((lastClose - minLow) / span) * 100).toFixed(1)) : 50;
  const drawdownFromHighPct = maxHigh > 0 ? Number((((maxHigh - lastClose) / maxHigh) * 100).toFixed(1)) : 0;

  return {
    posPct,
    minLow: Number(minLow.toFixed(2)),
    maxHigh: Number(maxHigh.toFixed(2)),
    drawdownFromHighPct,
    barCount: slice.length
  };
}

/**
 * Mark Minervini SEPA Trend Template (uses MA50/150/200 when >= 220 bars available, else MA10/20/60 fallback).
 */
function detectMinerviniTrend(bars) {
  if (!Array.isArray(bars) || bars.length < 60) return false;
  const closes = bars.map(b => b.close);
  const n = closes.length - 1;
  const lastClose = closes[n];

  if (closes.length >= 220) {
    const ma50 = calcSMA(closes, 50);
    const ma150 = calcSMA(closes, 150);
    const ma200 = calcSMA(closes, 200);
    if (!(ma50[n] && ma150[n] && ma200[n] && ma200[n - 20])) return false;
    const slice = bars.slice(-250);
    const low52 = Math.min(...slice.map(b => b.low));
    const high52 = Math.max(...slice.map(b => b.high));
    return (
      lastClose > ma50[n] &&
      ma50[n] > ma150[n] &&
      ma150[n] > ma200[n] &&
      ma200[n] > ma200[n - 20] &&
      lastClose >= low52 * 1.25 &&
      lastClose >= high52 * 0.75
    );
  }

  const ma10 = calcSMA(closes, 10);
  const ma20 = calcSMA(closes, 20);
  const ma60 = calcSMA(closes, 60);
  if (!(ma10[n] && ma20[n] && ma60[n] && ma60[n - 10])) return false;
  const slice = bars.slice(-60);
  const low60 = Math.min(...slice.map(b => b.low));
  const high60 = Math.max(...slice.map(b => b.high));
  return (
    lastClose > ma10[n] &&
    ma10[n] > ma20[n] &&
    ma20[n] > ma60[n] &&
    ma60[n] > ma60[n - 10] &&
    lastClose >= low60 * 1.15 &&
    lastClose >= high60 * 0.8
  );
}

/**
 * Detect Bollinger Band Squeeze (volatility contraction) followed by volume breakout.
 */
function detectBollingerSqueezeBreakout(bars, boll, volRatio) {
  if (!Array.isArray(bars) || bars.length < 40 || !boll?.mid) return false;
  const n = bars.length - 1;
  const last = bars[n];
  if (!(last.close > last.open && volRatio >= 1.3 && boll.mid[n] && last.close > boll.mid[n])) {
    return false;
  }

  const widths = [];
  for (let i = Math.max(20, n - 40); i <= n; i++) {
    if (boll.upper[i] !== null && boll.lower[i] !== null && boll.mid[i] > 0) {
      widths.push({ idx: i, w: (boll.upper[i] - boll.lower[i]) / boll.mid[i] });
    }
  }
  if (widths.length < 15) return false;
  const sorted = [...widths].sort((a, b) => a.w - b.w);
  const q25 = sorted[Math.floor(sorted.length * 0.25)].w;
  const hadRecentSqueeze = widths.slice(-6, -1).some(x => x.w <= q25);
  return hadRecentSqueeze;
}

module.exports = {
  FACTOR_GROUPS,
  FACTOR_DISCLAIMER,
  classifyReasonGroup,
  groupSignalReasons,
  analyzeShortTermSignals,
  detectThreeRedSoldiers,
  detectBullishEngulfing,
  detectRecentLimitUp,
  calcPriceRangePosition,
  detectMinerviniTrend,
  detectBollingerSqueezeBreakout
};
