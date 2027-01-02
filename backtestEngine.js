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
const MAX_TECH_SLICE = 240;
const DEFAULT_BARS_PER_STOCK = 240;
const MINERVINI_BARS_PER_STOCK = 480;
const DEFAULT_WARMUP = 60;
const MINERVINI_WARMUP = 220;

function round2(v) {
  return Number((Number(v) || 0).toFixed(2));
}

function isCriterionSet(val) {
  return val !== null && val !== undefined && val !== '' && Number.isFinite(Number(val));
}

/**
 * Filter daily bars as-of the signal bar date to prevent lookahead bias.
 * - Non-daily periods (period !== '101'): strictly earlier than barDate (< barDate).
 * - Daily period ('101'): evaluated after close, includes barDate (<= barDate).
 */
function selectDailyBarsAsOf(dailyBars, barDate, period = '101') {
  if (!Array.isArray(dailyBars) || dailyBars.length === 0) return [];
  const targetDate = String(barDate || '').slice(0, 10);
  if (!targetDate) return [];
  const isDaily = String(period || '101') === '101';
  return dailyBars.filter(d => {
    const dDate = String(d?.time || d?.date || '').slice(0, 10);
    if (!dDate) return false;
    return isDaily ? dDate <= targetDate : dDate < targetDate;
  });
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
  const period = String(screener.period || '101');
  const isDaily = period === '101';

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

  const hasChangePctFilter = isCriterionSet(criteria.minChangePct) || isCriterionSet(criteria.maxChangePct);
  const hasMinAmount = isCriterionSet(criteria.minAmountYi);
  const needLimitUp = isCriterionSet(criteria.limitUpLookbackDays) && Number(criteria.limitUpLookbackDays) > 0;
  const needMaxPos = isCriterionSet(criteria.maxPricePosPct) && Number(criteria.maxPricePosPct) > 0;
  const needRs10 = isCriterionSet(criteria.minRs10Pct);
  const needDailyConds = needLimitUp || needMaxPos || needRs10;
  const needDailyBars = !isDaily && (needDailyConds || hasChangePctFilter);

  const isMinervini = criteria.pattern === 'minervini_sepa';
  const barsPerStock = isMinervini ? MINERVINI_BARS_PER_STOCK : DEFAULT_BARS_PER_STOCK;
  const warmup = isMinervini ? MINERVINI_WARMUP : DEFAULT_WARMUP;

  let indexDailyBars = null;
  let indexDailyValid = false;
  if (needRs10) {
    try {
      const idxRes = await fetchKlineBars('sh000001', '101', 240);
      const ib = Array.isArray(idxRes?.bars) ? idxRes.bars : [];
      if (idxRes?.source !== 'sim' && idxRes?.source !== 'no_data' && ib.length >= 11) {
        indexDailyBars = ib;
        indexDailyValid = true;
      }
    } catch {
      indexDailyBars = null;
      indexDailyValid = false;
    }
  }

  const allTrades = [];
  let stocksTested = 0;
  let dataUnavailableBars = 0;
  let rs10UnavailableBars = 0;
  let missingAmountBars = 0;
  let missingPrevCloseBars = 0;
  let insufficientDailyBars = 0;

  const batchSize = 8;
  for (let idx = 0; idx < staticFiltered.length; idx += batchSize) {
    const batch = staticFiltered.slice(idx, idx + batchSize);
    await Promise.all(batch.map(async quote => {
      try {
        const klineRes = await fetchKlineBars(quote.symbol, period, barsPerStock);
        const bars = Array.isArray(klineRes?.bars) ? klineRes.bars : [];
        if (klineRes?.source === 'no_data' || (klineRes?.source === 'sim' && universeSource !== 'sim')) return;
        if (bars.length < warmup + MAX_HORIZON + 2) return;
        stocksTested++;

        let dailyBars = isDaily ? bars : null;
        if (needDailyBars) {
          const dRes = await fetchKlineBars(quote.symbol, '101', 240);
          if (dRes?.source === 'no_data' || (dRes?.source === 'sim' && universeSource !== 'sim')) {
            dailyBars = [];
          } else {
            dailyBars = Array.isArray(dRes?.bars) ? dRes.bars : [];
          }
        }

        // Precompute historical bar amount basis (never fall back to live quote.amount)
        const cumAmounts = new Array(bars.length).fill(0);
        const cumHasValidAmount = new Array(bars.length).fill(false);
        if (isDaily) {
          for (let bIdx = 0; bIdx < bars.length; bIdx++) {
            const amt = Number(bars[bIdx]?.amount);
            if (Number.isFinite(amt) && amt > 0) {
              cumAmounts[bIdx] = amt;
              cumHasValidAmount[bIdx] = true;
            }
          }
        } else {
          const dateSums = new Map();
          for (let bIdx = 0; bIdx < bars.length; bIdx++) {
            const dStr = String(bars[bIdx]?.time || bars[bIdx]?.date || '').slice(0, 10);
            const amt = Number(bars[bIdx]?.amount);
            const prevSum = dateSums.get(dStr) || 0;
            if (Number.isFinite(amt) && amt > 0) {
              const nextSum = prevSum + amt;
              dateSums.set(dStr, nextSum);
              cumAmounts[bIdx] = nextSum;
              cumHasValidAmount[bIdx] = true;
            } else if (prevSum > 0) {
              cumAmounts[bIdx] = prevSum;
              cumHasValidAmount[bIdx] = true;
            }
          }
        }

        const boardInfo = getBoardInfo(quote.symbol);
        for (let i = warmup; i <= bars.length - 1 - MAX_HORIZON; i++) {
          const bar = bars[i];
          const barDate = String(bar?.time || bar?.date || '').slice(0, 10);

          const hasBarAmount = cumHasValidAmount[i];
          if (hasMinAmount && !hasBarAmount) {
            dataUnavailableBars++;
            missingAmountBars++;
            continue;
          }
          const barAmount = hasBarAmount ? cumAmounts[i] : 0;

          const asOfDailyNonDaily = needDailyBars ? selectDailyBarsAsOf(dailyBars, barDate, period) : [];

          let prevClose = null;
          let changePct = null;
          if (isDaily) {
            const prevBarClose = Number(bars[i - 1]?.close);
            prevClose = prevBarClose > 0 ? prevBarClose : Number(bar.close);
            changePct = prevBarClose > 0 ? round2(((bar.close - prevBarClose) / prevBarClose) * 100) : 0;
          } else {
            const prevDayCloseRaw = asOfDailyNonDaily.length > 0
              ? Number(asOfDailyNonDaily[asOfDailyNonDaily.length - 1]?.close)
              : NaN;
            if (Number.isFinite(prevDayCloseRaw) && prevDayCloseRaw > 0) {
              prevClose = prevDayCloseRaw;
              changePct = round2(((bar.close - prevClose) / prevClose) * 100);
            } else if (hasChangePctFilter) {
              dataUnavailableBars++;
              missingPrevCloseBars++;
              continue;
            }
          }

          const syntheticQuote = {
            ...quote,
            price: bar.close,
            prevClose,
            changePct,
            amount: barAmount
          };

          if (!matchQuoteCriteria(syntheticQuote, criteria)) continue;

          const sliceStart = Math.max(0, i - (MAX_TECH_SLICE - 1));
          const slice = bars.slice(sliceStart, i + 1);
          const analysis = analyzeShortTermSignals(slice, null);
          if (!matchTechnicalCriteria(analysis, syntheticQuote, criteria)) continue;

          if (needDailyConds) {
            const dSlice = isDaily
              ? selectDailyBarsAsOf(slice, barDate, period)
              : asOfDailyNonDaily;

            if (needLimitUp || needMaxPos) {
              if (dSlice.length < 20) {
                dataUnavailableBars++;
                insufficientDailyBars++;
                continue;
              }
              if (needLimitUp) {
                const lu = detectRecentLimitUp(dSlice, boardInfo.limitPct, quote.name, criteria.limitUpLookbackDays);
                if (!lu.matched) continue;
              }
              if (needMaxPos) {
                const pos = calcPriceRangePosition(dSlice, 60);
                if (!pos || pos.posPct > criteria.maxPricePosPct) continue;
              }
            }

            if (needRs10) {
              if (!indexDailyValid || !indexDailyBars) {
                dataUnavailableBars++;
                rs10UnavailableBars++;
                continue;
              }
              const idxSlice = selectDailyBarsAsOf(indexDailyBars, barDate, period);
              if (idxSlice.length < 11 || dSlice.length < 11) {
                dataUnavailableBars++;
                rs10UnavailableBars++;
                continue;
              }
              const idxLastClose = Number(idxSlice[idxSlice.length - 1]?.close);
              const idxBaseClose = Number(idxSlice[idxSlice.length - 11]?.close);
              const stkLastClose = Number(dSlice[dSlice.length - 1]?.close);
              const stkBaseClose = Number(dSlice[dSlice.length - 11]?.close);
              if (!(idxBaseClose > 0 && idxLastClose > 0 && stkBaseClose > 0 && stkLastClose > 0)) {
                dataUnavailableBars++;
                rs10UnavailableBars++;
                continue;
              }
              const indexRet10Pct = ((idxLastClose - idxBaseClose) / idxBaseClose) * 100;
              const stockRet10Pct = ((stkLastClose - stkBaseClose) / stkBaseClose) * 100;
              const rs10 = stockRet10Pct - indexRet10Pct;
              if (rs10 < Number(criteria.minRs10Pct)) continue;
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

  const dailyConditionCutoff = isDaily ? 'lte_bar_date' : 'lt_bar_date';
  const amountBasis = isDaily ? 'daily_bar_amount' : 'intraday_cumulative_bar_amount';
  const integrity = {
    dailyConditionCutoff,
    dailyConditionCutoffLabel: isDaily
      ? '日线周期信号收盘后判定，含当日完整日K (<= barDate)'
      : '非日线周期日线条件严格截断至前一交易日 (< barDate)，不含当日完整日K',
    rs10Applied: Boolean(needRs10),
    rs10Benchmark: needRs10 ? 'sh000001' : null,
    rs10IndexAvailable: needRs10 ? Boolean(indexDailyValid) : null,
    amountBasis,
    amountBasisLabel: isDaily
      ? '当日日K成交额（缺失/0不以当前quote.amount替代）'
      : '信号bar当日截至该bar累计成交额（缺失/0不以当前quote.amount替代）',
    changePctBasis: isDaily ? 'prev_bar_close' : 'prev_trading_day_close',
    barsPerStock,
    warmupBars: warmup,
    maxTechSlice: MAX_TECH_SLICE,
    candidateCount: staticFiltered.length,
    rawCandidateCount: candidateQuotes.length,
    stocksTested,
    dataUnavailableBars,
    excludedCounts: {
      rs10UnavailableBars,
      missingAmountBars,
      missingPrevCloseBars,
      insufficientDailyBars
    }
  };

  const biasDisclosure = [
    `候选池幸存者偏差：样本取自当前候选池（今日成交额榜/自选与持仓/内置核心目录，静态预筛上限 40 只，当前候选 ${staticFiltered.length} 只、实测 ${stocksTested} 只）；退市与历史 ST 股票不在样本内，结果可能存在幸存者偏差。`,
    `入场与费用假设：入场价取信号 K 线收盘价，未含滑点与冲击成本；已扣除双边交易费用 ${ROUND_TRIP_COST_PCT}%（佣金/印花税/过户费估算）。`,
    `信号去重规则：同股触发后冷却 ${COOLDOWN_BARS} 根 K 线去重，避免连续 K 线重复计入同一信号。`,
    isDaily
      ? '日线时间口径：日线周期（101）按收盘后判定，日线派生条件（涨停回望/60日位置/RS10）包含信号当日完整日 K（<= barDate），入场取当日收盘。'
      : '分钟周期防未来口径：非日线周期日线派生条件（涨停回望/60日位置/RS10）及涨跌幅昨收基准只用前一交易日及以前（< barDate），绝不含信号当日完整日 K。',
    isDaily
      ? '成交额口径：使用当日日 K 成交额（bar.amount）；缺失或为 0 且已设 minAmountYi 时排除并计数，绝不以当前成交额 quote.amount 替代。'
      : '成交额口径：使用信号 K 线当日截至该 bar 的累计成交额（同日 bars <= 信号 bar 求和）；缺失或为 0 且已设 minAmountYi 时排除并计数，绝不以当前成交额 quote.amount 替代。',
    needRs10
      ? (indexDailyValid
        ? `RS10 过滤：已启用相对沪指 sh000001 的 10 日超额收益判定（>= ${Number(criteria.minRs10Pct)}%），指数与个股均按同口径 as-of 截断；不足 11 根或指数不可用时排除并计数。`
        : `RS10 过滤：已启用相对沪指 sh000001 的 10 日超额收益判定（>= ${Number(criteria.minRs10Pct)}%），但指数日线不可用（sim/no_data/不足11根），对应信号已排除并计数。`)
      : 'RS10 过滤：当前策略未设置 minRs10Pct。',
    isMinervini
      ? `技术切片：Minervini 趋势模板主周期拉取 ${barsPerStock} 根、warmup ${warmup} 根、切片上限 ${MAX_TECH_SLICE} 根（可达 MA50/150/200 真模板）。`
      : `技术切片：主周期拉取 ${barsPerStock} 根、warmup ${warmup} 根、切片上限 ${MAX_TECH_SLICE} 根。`
  ];
  if (dataUnavailableBars > 0) {
    biasDisclosure.push(`完整性排除：共排除 ${dataUnavailableBars} 根数据不足候选 K 线（RS10不可用 ${rs10UnavailableBars} / 成交额缺失 ${missingAmountBars} / 昨收缺失 ${missingPrevCloseBars} / 日线不足 ${insufficientDailyBars}），未静默放行。`);
  }

  return {
    screenerId: screener.id,
    screenerName: screener.name,
    period,
    universeSource,
    stocksTested,
    barsPerStock,
    roundTripCostPct: ROUND_TRIP_COST_PCT,
    integrity,
    biasDisclosure,
    horizons: horizonStats,
    primary: horizonStats[5],
    recentTrades,
    testedAt: new Date().toISOString()
  };
}

module.exports = {
  backtestScreener,
  selectDailyBarsAsOf,
  ROUND_TRIP_COST_PCT
};
