'use strict';

/**
 * Market Regime Thermometer (市场环境温度计：主升 / 震荡 / 冰点)
 * Pure descriptive indicator only. Never modifies positions, thresholds, weights, or rankings.
 */

const REGIME_WEIGHTS = Object.freeze({
  breadth: 0.5,
  limit: 0.3,
  zb: 0.2
});

const REGIME_THRESHOLDS = Object.freeze({
  strong: 65,
  range: 35,
  limitScaleCap: 60
});

const REGIME_DISCLAIMER = '市场温度为基于当日 A 股盘面指标的描述性统计，不构成预测或投资推荐，不自动调整仓位、阈值、权重或评分排序；跌停家数为涨跌幅 ≤-9.8% 的近似计数（20% 涨跌停板个股未必计入），广度为申万成分股样本。';

const COMPONENT_LABELS = Object.freeze({
  breadth: '广度',
  limit: '涨跌停',
  zb: '炸板'
});

function toFiniteNumber(val) {
  if (typeof val === 'number') {
    return Number.isFinite(val) ? val : null;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function toFiniteNonNegative(val) {
  const n = toFiniteNumber(val);
  return n !== null && n >= 0 ? n : null;
}

function roundTo(val, digits = 1) {
  const r = Number(val.toFixed(digits));
  return Object.is(r, -0) ? 0 : r;
}

function normalizeAsOf(nowOpt) {
  try {
    const raw = typeof nowOpt === 'function' ? nowOpt() : nowOpt;
    if (raw instanceof Date) {
      return Number.isNaN(raw.getTime()) ? new Date().toISOString() : raw.toISOString();
    }
    if (typeof raw === 'number' || typeof raw === 'string') {
      const d = new Date(raw);
      return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
    }
  } catch {
    // fallback below
  }
  return new Date().toISOString();
}

function formatErrorBrief(err) {
  const raw = err?.message || String(err || '未知错误');
  return raw.replace(/\s+/g, ' ').trim().slice(0, 80);
}

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function classifyRegime(temperature) {
  if (temperature >= REGIME_THRESHOLDS.strong) {
    return {
      regime: 'strong',
      label: '主升',
      hint: '盘面偏强，仅作环境描述提示，不构成追高建议，不自动调整仓位或阈值'
    };
  }
  if (temperature >= REGIME_THRESHOLDS.range) {
    return {
      regime: 'range',
      label: '震荡',
      hint: '盘面分化震荡，仅作环境描述提示，不构成买卖建议，不自动调整仓位或阈值'
    };
  }
  return {
    regime: 'ice',
    label: '冰点',
    hint: '盘面极弱，仅提示留意风险，不自动调整仓位或阈值'
  };
}

/**
 * Pure synchronous computation of Market Regime Thermometer.
 * Tolerates null/undefined/malformed snapshots without throwing.
 *
 * @param {object} snapshots
 * @param {object|null} [snapshots.breadth] - sectorEngine.fetchMarketBreadthSnapshot() shape
 * @param {object|null} [snapshots.limitUp] - limitUpEngine.fetchLimitUpLadder() shape
 * @param {object} [options]
 * @param {Date|string|number|Function} [options.asOf]
 * @param {{breadth?: string|null, limitUp?: string|null}} [options.errors]
 */
function computeRegimeThermometer(snapshots = {}, options = {}) {
  const safeInput = isPlainObject(snapshots) ? snapshots : {};
  const safeOpts = isPlainObject(options) ? options : {};
  const errors = isPlainObject(safeOpts.errors) ? safeOpts.errors : {};
  const asOf = normalizeAsOf(safeOpts.asOf !== undefined ? safeOpts.asOf : safeOpts.now);

  const breadth = isPlainObject(safeInput.breadth) ? safeInput.breadth : null;
  const limitUp = isPlainObject(safeInput.limitUp) ? safeInput.limitUp : null;

  // --- 1. Breadth Component (50%) ---
  const breadthRawSource = breadth && typeof breadth.source === 'string' && breadth.source.trim()
    ? breadth.source.trim()
    : null;
  const breadthBlockedSource = breadthRawSource === 'no_data' || breadthRawSource === 'sim';
  const breadthUsableObj = Boolean(breadth) && !breadthBlockedSource;

  const up = breadthUsableObj ? toFiniteNonNegative(breadth.up) : null;
  const down = breadthUsableObj ? toFiniteNonNegative(breadth.down) : null;
  const flat = breadthUsableObj ? toFiniteNonNegative(breadth.flat) : null;
  const total = breadthUsableObj ? toFiniteNonNegative(breadth.total) : null;
  const limitUpApprox = breadthUsableObj ? toFiniteNonNegative(breadth.limitUp) : null;
  const dtCountApprox = breadthUsableObj ? toFiniteNonNegative(breadth.limitDown) : null;

  let breadthValid = false;
  let breadthScoreRaw = null;
  let breadthReason = null;

  if (up !== null && down !== null && (up + down) > 0) {
    breadthValid = true;
    breadthScoreRaw = (up / (up + down)) * 100;
  } else if (errors.breadth) {
    breadthReason = `广度数据获取失败（${errors.breadth}）`;
  } else if (breadthBlockedSource) {
    breadthReason = `广度数据缺失（source=${breadthRawSource}）`;
  } else if (!breadth) {
    breadthReason = '广度数据缺失';
  } else if (up === null || down === null) {
    breadthReason = '广度涨跌家数字段无效';
  } else {
    breadthReason = '涨跌家数之和为 0，上涨占比无定义';
  }

  const breadthSource = breadthValid
    ? (breadthRawSource || 'shenwan_tencent')
    : (breadthRawSource === 'sim' ? 'sim' : 'no_data');

  // --- 2. Limit-Up / Limit-Down Component (30%) ---
  const limitRawSource = limitUp && typeof limitUp.source === 'string' && limitUp.source.trim()
    ? limitUp.source.trim()
    : null;
  const limitBlocked = !limitUp || limitRawSource === 'no_data' || limitRawSource === 'sim';
  const summary = !limitBlocked && isPlainObject(limitUp.summary) ? limitUp.summary : null;

  const ztCount = summary ? toFiniteNonNegative(summary.ztCount) : null;
  const zbCount = summary ? toFiniteNonNegative(summary.zbCount) : null;
  const zbRateRaw = summary ? toFiniteNumber(summary.zbRate) : null;

  const scaleScoreRaw = ztCount !== null
    ? Math.min(ztCount / REGIME_THRESHOLDS.limitScaleCap, 1) * 100
    : null;

  let limitValid = false;
  let ratioScoreRaw = null;
  let limitScoreRaw = null;
  let limitReason = null;

  if (ztCount === null) {
    if (errors.limitUp) {
      limitReason = `涨停股池获取失败（${errors.limitUp}）`;
    } else if (limitRawSource === 'no_data' || limitRawSource === 'sim') {
      limitReason = `涨停股池数据缺失（source=${limitRawSource}）`;
    } else if (!limitUp) {
      limitReason = '涨停股池数据缺失';
    } else {
      limitReason = '涨停家数字段缺失或无效';
    }
  } else if (dtCountApprox === null) {
    limitReason = '近似跌停家数缺失（广度 ≤-9.8% 近似字段不可用）';
  } else if ((ztCount + dtCountApprox) === 0) {
    limitReason = '涨停与近似跌停家数均为 0，涨跌停比无定义';
  } else {
    limitValid = true;
    ratioScoreRaw = (ztCount / (ztCount + dtCountApprox)) * 100;
    limitScoreRaw = 0.6 * ratioScoreRaw + 0.4 * scaleScoreRaw;
  }

  // --- 3. Broken-Limit (ZB) Rate Component (20%) ---
  let zbValid = false;
  let zbScoreRaw = null;
  let zbReason = null;

  if (limitBlocked) {
    if (errors.limitUp) {
      zbReason = `炸板股池获取失败（${errors.limitUp}）`;
    } else if (limitRawSource === 'no_data' || limitRawSource === 'sim') {
      zbReason = `炸板股池数据缺失（source=${limitRawSource}）`;
    } else {
      zbReason = '炸板股池数据缺失';
    }
  } else if (zbRateRaw === null) {
    zbReason = '炸板率缺失或非有限数值';
  } else if (zbRateRaw < 0 || zbRateRaw > 100) {
    zbReason = `炸板率越界（${roundTo(zbRateRaw, 1)}%），须在 0–100 范围内`;
  } else if (ztCount !== null && zbCount !== null && (ztCount + zbCount) === 0) {
    zbReason = '涨停与炸板尝试均为 0，炸板率无定义';
  } else {
    zbValid = true;
    zbScoreRaw = 100 - zbRateRaw;
  }

  const limitUpSource = !limitBlocked && (ztCount !== null || zbValid)
    ? (limitRawSource || 'eastmoney')
    : (limitRawSource === 'sim' ? 'sim' : 'no_data');

  // --- Aggregate & Gate ---
  const missing = [];
  const validItems = [];

  if (breadthValid) {
    validItems.push({ key: 'breadth', weight: REGIME_WEIGHTS.breadth, rawScore: breadthScoreRaw });
  } else {
    missing.push('breadth');
  }
  if (limitValid) {
    validItems.push({ key: 'limit', weight: REGIME_WEIGHTS.limit, rawScore: limitScoreRaw });
  } else {
    missing.push('limit');
  }
  if (zbValid) {
    validItems.push({ key: 'zb', weight: REGIME_WEIGHTS.zb, rawScore: zbScoreRaw });
  } else {
    missing.push('zb');
  }

  const canCompute = breadthValid && validItems.length >= 2;
  const reasons = [];
  const effectiveWeights = { breadth: 0, limit: 0, zb: 0 };

  let status = 'no_data';
  let temperature = null;
  let regime = null;
  let label = null;
  let hint = '当前盘面数据不足，暂不生成市场温度标签；仅提示核查数据源，不自动调整仓位或阈值';

  if (canCompute) {
    const weightSum = validItems.reduce((sum, item) => sum + item.weight, 0);
    for (const item of validItems) {
      effectiveWeights[item.key] = roundTo(item.weight / weightSum, 3);
    }
    const weightedRaw = validItems.reduce((sum, item) => sum + item.rawScore * item.weight, 0) / weightSum;
    temperature = roundTo(Math.max(0, Math.min(100, weightedRaw)), 1);

    const classified = classifyRegime(temperature);
    status = 'ok';
    regime = classified.regime;
    label = classified.label;
    hint = classified.hint;

    const upRatioPct = roundTo(breadthScoreRaw, 1);
    const flatPart = flat !== null ? ` / 平 ${flat}` : '';
    reasons.push(`涨 ${up} / 跌 ${down}${flatPart}（上涨占比 ${upRatioPct.toFixed(1)}%，申万成分样本）`);

    if (limitValid) {
      reasons.push(`涨停 ${ztCount} 家（东财精确） / 跌停约 ${dtCountApprox} 家（≤-9.8% 近似）`);
    } else {
      const approxRef = ztCount === null && limitUpApprox !== null
        ? `；参考：大涨≥9.8%近似 ${limitUpApprox} 家（不计入涨停分）`
        : '';
      reasons.push(`涨跌停分缺失：${limitReason}${approxRef}`);
    }

    if (zbValid) {
      const zbPrefix = zbCount !== null ? `炸板 ${zbCount} 家，` : '';
      reasons.push(`${zbPrefix}炸板率 ${roundTo(zbRateRaw, 1).toFixed(1)}%`);
    } else {
      reasons.push(`炸板分缺失：${zbReason}`);
    }

    if (missing.length > 0) {
      const missingText = missing.map(k => COMPONENT_LABELS[k] || k).join('、');
      reasons.push(`部分数据缺失（${missingText}），温度按剩余项权重重归一计算`);
    }
  } else {
    if (!breadthValid) {
      reasons.push(`广度分缺失：${breadthReason}`);
    } else {
      reasons.push(`有效指标不足 2 项（当前仅广度有效），暂不计算温度`);
    }
    if (!limitValid) {
      const approxRef = ztCount === null && limitUpApprox !== null
        ? `；参考：大涨≥9.8%近似 ${limitUpApprox} 家（不计入涨停分）`
        : '';
      reasons.push(`涨跌停分缺失：${limitReason}${approxRef}`);
    }
    if (!zbValid) {
      reasons.push(`炸板分缺失：${zbReason}`);
    }
  }

  return {
    status,
    temperature,
    regime,
    label,
    hint,
    reasons,
    missing,
    weights: {
      configured: { ...REGIME_WEIGHTS },
      effective: effectiveWeights
    },
    components: {
      breadth: {
        status: breadthValid ? 'ok' : 'no_data',
        up,
        down,
        flat,
        total,
        limitUpApprox,
        limitDownApprox: dtCountApprox,
        upRatioPct: breadthValid ? roundTo(breadthScoreRaw, 1) : null,
        score: breadthValid ? roundTo(breadthScoreRaw, 1) : null,
        weight: REGIME_WEIGHTS.breadth,
        reason: breadthValid ? null : breadthReason
      },
      limit: {
        status: limitValid ? 'ok' : 'no_data',
        ztCount,
        dtCountApprox,
        limitUpApprox,
        ratioScore: limitValid ? roundTo(ratioScoreRaw, 1) : null,
        scaleScore: scaleScoreRaw !== null ? roundTo(scaleScoreRaw, 1) : null,
        score: limitValid ? roundTo(limitScoreRaw, 1) : null,
        weight: REGIME_WEIGHTS.limit,
        reason: limitValid ? null : limitReason
      },
      zb: {
        status: zbValid ? 'ok' : 'no_data',
        zbCount,
        zbRate: zbValid ? roundTo(zbRateRaw, 1) : null,
        score: zbValid ? roundTo(zbScoreRaw, 1) : null,
        weight: REGIME_WEIGHTS.zb,
        reason: zbValid ? null : zbReason
      }
    },
    sources: {
      breadth: breadthSource,
      limitUp: limitUpSource
    },
    disclaimer: REGIME_DISCLAIMER,
    asOf
  };
}

/**
 * Async builder with dependency injection.
 * Never throws; never performs network access if fetch deps are omitted.
 *
 * @param {object} [deps]
 * @param {Function} [deps.fetchBreadth]
 * @param {Function} [deps.fetchLimitUp]
 * @param {Date|string|number|Function} [deps.now]
 */
async function buildRegimeThermometer(deps = {}) {
  const safeDeps = isPlainObject(deps) ? deps : {};
  const fetchBreadth = typeof safeDeps.fetchBreadth === 'function' ? safeDeps.fetchBreadth : null;
  const fetchLimitUp = typeof safeDeps.fetchLimitUp === 'function' ? safeDeps.fetchLimitUp : null;
  const asOf = normalizeAsOf(safeDeps.now);

  const errors = { breadth: null, limitUp: null };

  const [breadth, limitUp] = await Promise.all([
    fetchBreadth
      ? Promise.resolve()
        .then(() => fetchBreadth())
        .catch(err => {
          errors.breadth = formatErrorBrief(err);
          return null;
        })
      : Promise.resolve(null),
    fetchLimitUp
      ? Promise.resolve()
        .then(() => fetchLimitUp())
        .catch(err => {
          errors.limitUp = formatErrorBrief(err);
          return null;
        })
      : Promise.resolve(null)
  ]);

  return computeRegimeThermometer({ breadth, limitUp }, { asOf, errors });
}

module.exports = {
  REGIME_WEIGHTS,
  REGIME_THRESHOLDS,
  REGIME_DISCLAIMER,
  computeRegimeThermometer,
  buildRegimeThermometer
};
