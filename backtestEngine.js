/**
 * Event-study historical backtest engine for custom stock screeners.
 * Evaluates win rate, reward-to-risk ratio, expectancy, and max drawdown
 * across T+3, T+5, and T+10 bars (net of A-share round-trip trading costs).
 */

const { getBoardInfo } = require('./aShareCatalog');
const { detectRecentLimitUp, calcPriceRangePosition } = require('./signalEngine');
const {
  buildCandidateQuotes,
  matchQuoteCriteria,
  matchTechnicalCriteria
} = require('./screenerEngine');

const HORIZONS = [3, 5, 10];
const MAX_HORIZON = 10;
const COOLDOWN_BARS = 5;
const ROUND_TRIP_COST_PCT = 0.12; // ~0.03% buy comm + 0.03% sell comm + 0.05% stamp duty + transfer

function round2(v) {
  return Number((Number(v) || 0).toFixed(2));
}

function summarizeHorizon(trades, horizon, period) {
  const label = period === '101' ? `T+${horizon}` : `${horizon}根K线`;
  const returns = trades
    .map(t => t.horizons[horizon]?.netReturnPct)
    .filter(v => Number.isFinite(v));
  const mdds = trades
    .map(t => t.horizons[horizon]?.maxDrawdownPct)
    .filter(v => Number.isFinite(v));

  if (returns.length === 0) {
    return {
      horizon,
      label,
      totalSignals: 0,
      winCount: 0,
      winRate: 0,
      avgReturn: 0,
      medianReturn: 0,
      avgWin: 0,
      avgLoss: 0,
      rewardRiskRatio: null,
      expectancy: 0,
      avgMaxDrawdown: 0
    };
  }

  const wins = returns.filter(r => r > 0);
  const losses = returns.filter(r => r <= 0);
  const winRate = (wins.length / returns.length) * 100;
  const avgReturn = returns.reduce((s, v) => s + v, 0) / returns.length;
  const sorted = [...returns].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const medianReturn = sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];

  const avgWin = wins.length > 0 ? wins.reduce((s, v) => s + v, 0) / wins.length : 0;
  const avgLoss = losses.length > 0
    ? Math.abs(losses.reduce((s, v) => s + v, 0) / losses.length)
    : 0;
  const rewardRiskRatio = avgLoss > 0 ? round2(avgWin / avgLoss) : (avgWin > 0 ? 9.99 : null);
  const winProb = wins.length / returns.length;
  const expectancy = winProb * avgWin - (1 - winProb) * avgLoss;
  const avgMaxDrawdown = mdds.length > 0 ? mdds.reduce((s, v) => s + v, 0) / mdds.length : 0;

  return {
    horizon,
    label,
    totalSignals: returns.length,
    winCount: wins.length,
    winRate: Number(winRate.toFixed(1)),
    avgReturn: round2(avgReturn),
    medianReturn: round2(medianReturn),
    avgWin: round2(avgWin),
    avgLoss: round2(avgLoss),
    rewardRiskRatio,
    expectancy: round2(expectancy),
    avgMaxDrawdown: round2(avgMaxDrawdown)
  };
}

/**
 * Run a rolling historical backtest on a screener's universe and criteria.
 */
async function backtestScreener(screener, deps) {
  const { fetchKlineBars, analyzeShortTermSignals } = deps;
  const criteria = screener.criteria || {};
  const period = screener.period || '101';

  const { candidateQuotes, universeSource } = await buildCandidateQuotes(screener, deps);
  // Pre-filter static attributes (board/keywords) and cap at 40 stocks for responsive execution
  const staticFiltered = candidateQuotes.filter(q => {
    if (q.isIndex) return false;
    if (criteria.boards && criteria.boards.length > 0 && !criteria.boards.includes(q.board)) return false;
    if (criteria.keywords) {
      const kw = criteria.keywords.toLowerCase();
      const hay = `${q.symbol} ${q.code} ${q.name}`.toLowerCase();
      if (!hay.includes(kw)) return false;
    }
    return true;
  }).slice(0, 40);

  const needLimitUp = criteria.limitUpLookbackDays !== null && criteria.limitUpLookbackDays > 0;
  const needMaxPos = criteria.maxPricePosPct !== null && criteria.maxPricePosPct > 0;
  const warmup = criteria.pattern === 'minervini_sepa' ? 150 : 60;
  const allTrades = [];
  let stocksTested = 0;

  const batchSize = 8;
  for (let idx = 0; idx < staticFiltered.length; idx += batchSize) {
    const batch = staticFiltered.slice(idx, idx + batchSize);
    await Promise.all(batch.map(async quote => {
      try {
        const klineRes = await fetchKlineBars(quote.symbol, period, 240);
        const bars = klineRes?.bars || [];
        if (klineRes?.source === 'sim' && universeSource !== 'sim') return;
        if (bars.length < warmup + MAX_HORIZON + 2) return;
        stocksTested++;

        let dailyBars = period === '101' ? bars : null;
        if ((needLimitUp || needMaxPos) && period !== '101') {
          const dRes = await fetchKlineBars(quote.symbol, '101', 240);
          if (dRes?.source === 'sim' && universeSource !== 'sim') return;
          dailyBars = dRes?.bars || [];
        }

        const boardInfo = getBoardInfo(quote.symbol);
        for (let i = warmup; i <= bars.length - 1 - MAX_HORIZON; i++) {
          const bar = bars[i];
          const prevClose = bars[i - 1]?.close || bar.close;
          const changePct = prevClose > 0 ? round2(((bar.close - prevClose) / prevClose) * 100) : 0;
          const syntheticQuote = {
            ...quote,
            price: bar.close,
            prevClose,
            changePct,
            amount: bar.amount > 0 ? bar.amount : quote.amount
          };

          if (!matchQuoteCriteria(syntheticQuote, criteria)) continue;

          const sliceStart = Math.max(0, i - 200);
          const slice = bars.slice(sliceStart, i + 1);
          const analysis = analyzeShortTermSignals(slice, null);
          if (!matchTechnicalCriteria(analysis, syntheticQuote, criteria)) continue;

          if (needLimitUp || needMaxPos) {
            const barDate = String(bar.time || '').slice(0, 10);
            const dSlice = period === '101'
              ? slice
              : (dailyBars || []).filter(d => String(d.time || '').slice(0, 10) <= barDate);
            if (dSlice.length < 20) continue;

            if (needLimitUp) {
              const lu = detectRecentLimitUp(dSlice, boardInfo.limitPct, quote.name, criteria.limitUpLookbackDays);
              if (!lu.matched) continue;
            }
            if (needMaxPos) {
              const pos = calcPriceRangePosition(dSlice, 60);
              if (!pos || pos.posPct > criteria.maxPricePosPct) continue;
            }
          }

          const entryPrice = bar.close;
          if (!(entryPrice > 0)) continue;

          const horizons = {};
          for (const h of HORIZONS) {
            const exitBar = bars[i + h];
            const netReturnPct = round2(((exitBar.close / entryPrice) - 1) * 100 - ROUND_TRIP_COST_PCT);
            let minLow = entryPrice;
            for (let k = i + 1; k <= i + h; k++) {
              if (bars[k].low < minLow) minLow = bars[k].low;
            }
            const maxDrawdownPct = round2(Math.min(0, ((minLow / entryPrice) - 1) * 100));
            horizons[h] = {
              exitPrice: exitBar.close,
              exitTime: exitBar.time,
              netReturnPct,
              maxDrawdownPct
            };
          }

          allTrades.push({
            symbol: quote.symbol,
            code: quote.code,
            name: quote.name,
            entryTime: bar.time,
            entryPrice,
            score: analysis.score ?? 0,
            horizons
          });

          // Prevent double-counting consecutive bars of the same signal
          i += COOLDOWN_BARS - 1;
        }
      } catch {
        // skip symbol on transient fetch error
      }
    }));
  }

  const horizonStats = {};
  for (const h of HORIZONS) {
    horizonStats[h] = summarizeHorizon(allTrades, h, period);
  }

  const recentTrades = [...allTrades]
    .sort((a, b) => String(b.entryTime).localeCompare(String(a.entryTime)))
    .slice(0, 15)
    .map(t => ({
      symbol: t.symbol,
      code: t.code,
      name: t.name,
      entryTime: t.entryTime,
      entryPrice: t.entryPrice,
      score: t.score,
      ret3Pct: t.horizons[3]?.netReturnPct ?? null,
      ret5Pct: t.horizons[5]?.netReturnPct ?? null,
      ret10Pct: t.horizons[10]?.netReturnPct ?? null,
      mdd5Pct: t.horizons[5]?.maxDrawdownPct ?? null
    }));

  return {
    screenerId: screener.id,
    screenerName: screener.name,
    period,
    universeSource,
    stocksTested,
    barsPerStock: 240,
    roundTripCostPct: ROUND_TRIP_COST_PCT,
    horizons: horizonStats,
    primary: horizonStats[5],
    recentTrades,
    testedAt: new Date().toISOString()
  };
}

module.exports = {
  backtestScreener,
  ROUND_TRIP_COST_PCT
};
