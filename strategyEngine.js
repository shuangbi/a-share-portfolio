const fs = require('fs');
const path = require('path');
const { normalizeSymbol, getBoardInfo } = require('./aShareCatalog');

const DATA_DIR = path.join(__dirname, 'data');
const STRATEGIES_FILE = path.join(DATA_DIR, 'strategies.json');

function getDefaultStrategyConfig() {
  return {
    rsiBuy: {
      defaults: {
        rsi5Lower: 30,
        rsi14Lower: 40
      },
      perStock: {}
    },
    rsiSell: {
      defaults: {
        rsi5Upper: 70,
        rsi14Upper: 60,
        risePctMinMain: 4,
        risePctMinChinext: 8
      },
      perStock: {}
    }
  };
}

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function readStrategyConfig() {
  ensureDir();
  if (!fs.existsSync(STRATEGIES_FILE)) {
    const def = getDefaultStrategyConfig();
    fs.writeFileSync(STRATEGIES_FILE, JSON.stringify(def, null, 2), 'utf8');
    return def;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(STRATEGIES_FILE, 'utf8'));
    const def = getDefaultStrategyConfig();
    return {
      rsiBuy: {
        defaults: { ...def.rsiBuy.defaults, ...(parsed?.rsiBuy?.defaults || {}) },
        perStock: parsed?.rsiBuy?.perStock || {}
      },
      rsiSell: {
        defaults: { ...def.rsiSell.defaults, ...(parsed?.rsiSell?.defaults || {}) },
        perStock: parsed?.rsiSell?.perStock || {}
      }
    };
  } catch {
    return getDefaultStrategyConfig();
  }
}

function writeStrategyConfig(next) {
  ensureDir();
  const def = getDefaultStrategyConfig();
  const merged = {
    rsiBuy: {
      defaults: {
        rsi5Lower: Number(next?.rsiBuy?.defaults?.rsi5Lower ?? def.rsiBuy.defaults.rsi5Lower),
        rsi14Lower: Number(next?.rsiBuy?.defaults?.rsi14Lower ?? def.rsiBuy.defaults.rsi14Lower)
      },
      perStock: next?.rsiBuy?.perStock || {}
    },
    rsiSell: {
      defaults: {
        rsi5Upper: Number(next?.rsiSell?.defaults?.rsi5Upper ?? def.rsiSell.defaults.rsi5Upper),
        rsi14Upper: Number(next?.rsiSell?.defaults?.rsi14Upper ?? def.rsiSell.defaults.rsi14Upper),
        risePctMinMain: Number(next?.rsiSell?.defaults?.risePctMinMain ?? def.rsiSell.defaults.risePctMinMain),
        risePctMinChinext: Number(next?.rsiSell?.defaults?.risePctMinChinext ?? def.rsiSell.defaults.risePctMinChinext)
      },
      perStock: next?.rsiSell?.perStock || {}
    }
  };
  fs.writeFileSync(STRATEGIES_FILE, JSON.stringify(merged, null, 2), 'utf8');
  return merged;
}

function resetStrategyConfig() {
  const def = getDefaultStrategyConfig();
  ensureDir();
  fs.writeFileSync(STRATEGIES_FILE, JSON.stringify(def, null, 2), 'utf8');
  return def;
}

function round(n, digits = 4) {
  const p = 10 ** digits;
  return Math.round(n * p) / p;
}

function computeRsiWilder(closes, period) {
  const out = new Array(closes.length).fill(null);
  if (closes.length < period + 1) return out;

  let gainSum = 0;
  let lossSum = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gainSum += diff;
    else lossSum += -diff;
  }

  let avgGain = gainSum / period;
  let avgLoss = lossSum / period;
  const rsiOf = (g, l) => (g === 0 && l === 0 ? 50 : l === 0 ? 100 : g === 0 ? 0 : 100 - 100 / (1 + g / l));
  out[period] = round(rsiOf(avgGain, avgLoss), 2);

  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const g = diff > 0 ? diff : 0;
    const l = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + g) / period;
    avgLoss = (avgLoss * (period - 1) + l) / period;
    out[i] = round(rsiOf(avgGain, avgLoss), 2);
  }
  return out;
}

function computeEma(series, period) {
  if (!series.length) return [];
  const alpha = 2 / (period + 1);
  const out = [series[0]];
  for (let i = 1; i < series.length; i++) {
    out.push(alpha * series[i] + (1 - alpha) * out[i - 1]);
  }
  return out;
}

function computeMacd(closes, fast = 12, slow = 26, signal = 9) {
  const emaFast = computeEma(closes, fast);
  const emaSlow = computeEma(closes, slow);
  const rawMacd = closes.map((_, i) => emaFast[i] - emaSlow[i]);
  const rawSig = computeEma(rawMacd, signal);
  const macd = new Array(closes.length).fill(null);
  const macdSignal = new Array(closes.length).fill(null);
  const macdHist = new Array(closes.length).fill(null);
  const macdStart = slow - 1;
  const sigStart = macdStart + signal - 1;
  for (let i = 0; i < closes.length; i++) {
    if (i >= macdStart) macd[i] = round(rawMacd[i], 4);
    if (i >= sigStart) {
      macdSignal[i] = round(rawSig[i], 4);
      macdHist[i] = round(rawMacd[i] - rawSig[i], 4);
    }
  }
  return { macd, macdSignal, macdHist };
}

/**
 * Build intraday items with VWAP, RSI5, RSI14, MACD, and B/S signals ported from intraday_mon.
 */
function evaluateIntradayStrategies(points, symbol, prevClose = null, config = null) {
  const cfg = config || readStrategyConfig();
  const normSym = normalizeSymbol(symbol) || symbol;
  const boardInfo = getBoardInfo(normSym);
  const is20Pct = boardInfo.limitPct >= 20;

  const buyOverride = cfg.rsiBuy?.perStock?.[normSym] || {};
  const sellOverride = cfg.rsiSell?.perStock?.[normSym] || {};

  const rsi5Lower = Number(buyOverride.rsi5Lower ?? cfg.rsiBuy.defaults.rsi5Lower ?? 30);
  const rsi14Lower = Number(buyOverride.rsi14Lower ?? cfg.rsiBuy.defaults.rsi14Lower ?? 40);
  const rsi5Upper = Number(sellOverride.rsi5Upper ?? cfg.rsiSell.defaults.rsi5Upper ?? 70);
  const rsi14Upper = Number(sellOverride.rsi14Upper ?? cfg.rsiSell.defaults.rsi14Upper ?? 60);
  const defaultRisePct = is20Pct
    ? Number(cfg.rsiSell.defaults.risePctMinChinext ?? 8)
    : Number(cfg.rsiSell.defaults.risePctMinMain ?? 4);
  const risePctMin = Number(sellOverride.risePctMin ?? defaultRisePct);

  const closes = points.map(p => Number(p.close));
  const rsi5List = computeRsiWilder(closes, 5);
  const rsi14List = computeRsiWilder(closes, 14);
  const macdObj = computeMacd(closes);

  let cumAmt = 0;
  let cumVolShares = 0;

  const items = points.map((p, i) => {
    let avgPrice = p.avgPrice ?? p.vwap ?? null;
    if (avgPrice == null) {
      const vol = Number(p.vol ?? p.volume ?? 0);
      const amt = Number(p.amount ?? 0);
      let volShares = vol;
      if (vol > 0 && amt > 0 && p.close > 0 && amt / vol > p.close * 30) {
        volShares = vol * 100;
      }
      const notional = amt > 0 ? amt : volShares * p.close;
      cumAmt += notional;
      cumVolShares += volShares;
      avgPrice = cumVolShares > 0 && cumAmt > 0 ? round(cumAmt / cumVolShares, 3) : p.close;
    }

    return {
      t: p.t || p.time,
      open: Number(p.open ?? p.close),
      high: Number(p.high ?? p.close),
      low: Number(p.low ?? p.close),
      close: Number(p.close),
      vol: Number(p.vol ?? p.volume ?? 0),
      avgPrice: Number(avgPrice),
      rsi5: rsi5List[i],
      rsi14: rsi14List[i],
      macd: macdObj.macd[i],
      macdSignal: macdObj.macdSignal[i],
      macdHist: macdObj.macdHist[i]
    };
  });

  // Evaluate RSI5 Buy & Sell signals
  const signals = [];
  let prev1 = null;
  let prev2 = null;
  let prevRsi14 = null;
  let prevAvg1 = null;
  let prevAvg2 = null;

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const { rsi5, rsi14, avgPrice } = it;

    const rsi14Ok = rsi14 != null && rsi14 >= rsi14Lower;
    const vwapOk = avgPrice == null ? true : it.close <= avgPrice;
    const avgTurningFlatOrUp =
      prevAvg2 == null || prevAvg1 == null || !(prevAvg1 < prevAvg2) || avgPrice >= prevAvg1;

    if (rsi5 != null && prev2 != null && prev1 != null) {
      // Buy signal: RSI5 < rsi5Lower turning up or crossing up rsi5Lower
      const buyTurning = prev1 < prev2 && rsi5 >= prev1;
      const buyCross = prev1 < rsi5Lower && rsi5 >= rsi5Lower;
      if ((buyCross || (rsi5 < rsi5Lower && buyTurning)) && rsi14Ok && vwapOk && avgTurningFlatOrUp) {
        signals.push({
          index: i,
          t: it.t,
          price: it.close,
          type: 'BUY',
          text: 'B',
          reason: `RSI5=${rsi5} (≤${rsi5Lower}拐头), RSI14=${rsi14}, 低于均价线`
        });
      }

      // Sell signal: RSI5 > rsi5Upper turning down or crossing down rsi5Upper
      const sellTurning = prev1 > prev2 && rsi5 <= prev1;
      const sellCross = prev1 > rsi5Upper && rsi5 <= rsi5Upper;
      const risePct = prevClose && prevClose > 0 ? ((it.close - prevClose) / prevClose) * 100 : 0;
      const riseOk = risePctMin <= 0 || !prevClose || risePct >= risePctMin;
      if ((rsi5 > rsi5Upper || sellCross) && rsi14 != null && rsi14 > rsi14Upper && (sellTurning || sellCross) && (avgPrice == null || it.close > avgPrice) && riseOk) {
        signals.push({
          index: i,
          t: it.t,
          price: it.close,
          type: 'SELL',
          text: 'S',
          reason: `RSI5=${rsi5} (≥${rsi5Upper}拐头), RSI14=${rsi14}, 高于均价线`
        });
      }
    }

    prev2 = prev1;
    prev1 = rsi5;
    prevRsi14 = rsi14;
    prevAvg2 = prevAvg1;
    prevAvg1 = avgPrice;
  }

  return {
    items,
    signals,
    appliedParams: {
      rsi5Lower,
      rsi14Lower,
      rsi5Upper,
      rsi14Upper,
      risePctMin,
      isCustom: Boolean(Object.keys(buyOverride).length || Object.keys(sellOverride).length)
    }
  };
}

module.exports = {
  getDefaultStrategyConfig,
  readStrategyConfig,
  writeStrategyConfig,
  resetStrategyConfig,
  computeRsiWilder,
  computeMacd,
  evaluateIntradayStrategies
};
