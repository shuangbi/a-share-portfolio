const path = require('path');
const { BUILTIN_STOCKS, normalizeSymbol, getBoardInfo } = require('./aShareCatalog');
const { detectRecentLimitUp, calcPriceRangePosition } = require('./signalEngine');
const { resolveStockSector } = require('./sectorEngine');
const { enrichAlphaBeta, ALPHA_BETA_DISCLAIMER } = require('./alphaBetaEngine');
const {
  DEFAULT_BACKUP_KEEP,
  resolveDataDir,
  isPlainObject,
  atomicWriteJson,
  readJsonSafe,
  createCorruptDataError
} = require('./dataSafety');

const PATTERN_INDICATOR_MAP = {
  three_red_soldiers: 'threeRedSoldiers',
  bullish_engulfing: 'bullishEngulfing',
  minervini_sepa: 'minerviniTrend',
  bollinger_squeeze: 'bollingerSqueeze',
  darvas_breakout: 'darvasBreakout',
  wyckoff_lps: 'wyckoffAccumulation',
  macd_zero_cross: 'macdZeroCross'
};

const VALID_PATTERNS = ['any', ...Object.keys(PATTERN_INDICATOR_MAP)];
const DEFAULT_DATA_DIR = path.join(__dirname, 'data');
const ANALYZE_CAP = 80;

const EXCLUSION_REASON_META = {
  invalid_quote: { label: '行情数据不可用', category: 'dataUnavailable' },
  index_excluded: { label: '指数排除', category: 'quote' },
  board_mismatch: { label: '板块不符', category: 'quote' },
  keyword_mismatch: { label: '关键词不符', category: 'quote' },
  price_range: { label: '价格超范围', category: 'quote' },
  change_pct_range: { label: '涨跌幅超范围', category: 'quote' },
  amount_below_min: { label: '成交额不足', category: 'quote' },
  kline_unavailable: { label: 'K线数据不可用', category: 'dataUnavailable' },
  kline_error: { label: 'K线拉取异常', category: 'dataUnavailable' },
  tech_no_analysis: { label: '技术分析无结果', category: 'dataUnavailable' },
  volume_ratio: { label: '量比不符', category: 'technical' },
  rsi6: { label: 'RSI6 超限', category: 'technical' },
  rsi14: { label: 'RSI14 不足', category: 'technical' },
  risk_alert: { label: '风控警示剔除', category: 'technical' },
  min_score: { label: '评分不足', category: 'technical' },
  action_level: { label: '信号级别不符', category: 'technical' },
  ma_trend: { label: '均线/MACD趋势不符', category: 'technical' },
  pattern: { label: 'K线形态不符', category: 'technical' },
  daily_kline_unavailable: { label: '日线数据不可用', category: 'dataUnavailable' },
  daily_kline_error: { label: '日线拉取异常', category: 'dataUnavailable' },
  limit_up: { label: '近期无涨停', category: 'limitUp' },
  price_pos_no_data: { label: '价格位置数据不足', category: 'dataUnavailable' },
  price_position: { label: '60日位置过高', category: 'pricePosition' },
  rs10_index_unavailable: { label: 'RS基准沪指不可用', category: 'dataUnavailable' },
  rs10_bars_insufficient: { label: 'RS日线不足11根', category: 'dataUnavailable' },
  rs10: { label: '相对强弱RS10不足', category: 'rs10' }
};

function getScreenersFile() {
  return path.join(resolveDataDir(DEFAULT_DATA_DIR), 'screeners.json');
}

function getLastResultFile() {
  return path.join(resolveDataDir(DEFAULT_DATA_DIR), 'last-screener-result.json');
}

function getDefaultScreeners() {
  const now = new Date().toISOString();
  return [
    {
      id: 'scr-preset-breakout',
      name: '放量短线买点',
      description: '短线信号偏多或强买，且量比 >= 1.2，捕捉放量启动标的',
      enabled: true,
      includeInDigest: true,
      universe: 'all_catalog',
      period: '101',
      criteria: {
        boards: [],
        minPrice: null,
        maxPrice: null,
        minChangePct: 0,
        maxChangePct: null,
        minAmountYi: 1,
        minVolumeRatio: 1.2,
        minRsi6: null,
        maxRsi6: 78,
        minScore: 2,
        actionLevels: ['strong_buy', 'buy'],
        maTrend: 'any',
        keywords: ''
      },
      createdAt: now,
      updatedAt: now
    },
    {
      id: 'scr-preset-oversold',
      name: 'RSI6 超跌反弹潜伏',
      description: 'RSI6 <= 32 的超跌标的，适合关注左侧企稳反弹机会',
      enabled: true,
      includeInDigest: true,
      universe: 'all_catalog',
      period: '101',
      criteria: {
        boards: [],
        minPrice: null,
        maxPrice: null,
        minChangePct: null,
        maxChangePct: 3,
        minAmountYi: null,
        minVolumeRatio: null,
        minRsi6: null,
        maxRsi6: 32,
        minScore: null,
        actionLevels: [],
        maTrend: 'any',
        keywords: ''
      },
      createdAt: now,
      updatedAt: now
    },
    {
      id: 'scr-preset-ma-bull',
      name: '均线多头趋势优选',
      description: 'MA5 > MA10 > MA20 多头排列且 MACD 处于多头区间',
      enabled: true,
      includeInDigest: true,
      universe: 'all_catalog',
      period: '101',
      criteria: {
        boards: [],
        minPrice: null,
        maxPrice: null,
        minChangePct: -2,
        maxChangePct: 9.5,
        minAmountYi: 2,
        minVolumeRatio: null,
        minRsi6: 40,
        maxRsi6: 80,
        minScore: 1,
        actionLevels: [],
        maTrend: 'bullish',
        keywords: ''
      },
      createdAt: now,
      updatedAt: now
    },
    {
      id: 'scr-preset-ma-pullback',
      name: '多头缩量回踩潜伏',
      description: 'MA5>MA10>MA20多头排列、涨跌幅-2%~+4%、成交≥0.8亿、RSI6 45~72的起爆前潜伏买点',
      enabled: true,
      includeInDigest: true,
      universe: 'all_catalog',
      period: '101',
      criteria: {
        boards: [],
        minPrice: null,
        maxPrice: null,
        minChangePct: -2,
        maxChangePct: 4,
        minAmountYi: 0.8,
        minVolumeRatio: null,
        minRsi6: 45,
        maxRsi6: 72,
        minScore: 15,
        actionLevels: [],
        maTrend: 'bullish',
        keywords: ''
      },
      createdAt: now,
      updatedAt: now
    },
    {
      id: 'scr-preset-2h-3soldiers',
      name: '2小时K线三红兵',
      description: '2小时(120分钟)周期连续三根稳步抬高的实体阳线，支持叠加前N日涨停条件',
      enabled: true,
      includeInDigest: true,
      universe: 'all_catalog',
      period: '120',
      criteria: {
        boards: [],
        minPrice: null,
        maxPrice: null,
        minChangePct: 0,
        maxChangePct: null,
        minAmountYi: 1,
        minVolumeRatio: null,
        minRsi6: null,
        maxRsi6: null,
        minScore: null,
        actionLevels: [],
        maTrend: 'any',
        pattern: 'three_red_soldiers',
        limitUpLookbackDays: null,
        keywords: ''
      },
      createdAt: now,
      updatedAt: now
    },
    {
      id: 'scr-preset-limitup-low',
      name: '近期涨停低位潜伏',
      description: '最近15个交易日有过涨停，且当前股价处于近60日高低点区间 50% 以下的相对低位标的',
      enabled: true,
      includeInDigest: true,
      universe: 'market_top',
      period: '101',
      criteria: {
        boards: [],
        minPrice: null,
        maxPrice: null,
        minChangePct: null,
        maxChangePct: null,
        minAmountYi: 1,
        minVolumeRatio: null,
        minRsi6: null,
        maxRsi6: null,
        minScore: null,
        actionLevels: [],
        maTrend: 'any',
        pattern: 'any',
        limitUpLookbackDays: 15,
        maxPricePosPct: 50,
        keywords: ''
      },
      createdAt: now,
      updatedAt: now
    },
    {
      id: 'scr-preset-growth-tech',
      name: '科创/创业活跃科技',
      description: '聚焦科创板与创业板中成交额 >= 3亿、涨幅靠前的活跃股',
      enabled: false,
      includeInDigest: false,
      universe: 'market_top',
      period: '101',
      criteria: {
        boards: ['创业板', '科创板'],
        minPrice: null,
        maxPrice: null,
        minChangePct: 1,
        maxChangePct: null,
        minAmountYi: 3,
        minVolumeRatio: 1.0,
        minRsi6: null,
        maxRsi6: null,
        minScore: null,
        actionLevels: [],
        maTrend: 'above_ma20',
        keywords: ''
      },
      createdAt: now,
      updatedAt: now
    }
  ];
}

function readScreeners() {
  const screenersFile = getScreenersFile();
  const res = readJsonSafe(screenersFile, {
    validate: Array.isArray,
    label: '选股器配置'
  });
  if (res.status === 'missing') {
    const defaults = getDefaultScreeners();
    atomicWriteJson(screenersFile, defaults, { backup: false });
    return defaults;
  }
  if (!res.ok) {
    throw createCorruptDataError('选股器配置文件', res, {
      code: 'DATA_FILE_CORRUPT',
      filePath: screenersFile
    });
  }
  return res.data;
}

function writeScreeners(screeners) {
  const screenersFile = getScreenersFile();
  atomicWriteJson(screenersFile, screeners, {
    backup: true,
    maxBackups: DEFAULT_BACKUP_KEEP
  });
}

function readLastScreenerResult() {
  // 纯缓存（上次选股结果快照），损坏时已隔离并记日志，返回 null 避免阻断主流程
  const lastResultFile = getLastResultFile();
  const res = readJsonSafe(lastResultFile, {
    validate: d => isPlainObject(d) && Array.isArray(d.results),
    label: '上次选股结果缓存'
  });
  if (res.status !== 'ok') return null;
  return res.data;
}

function writeLastScreenerResult(payload) {
  // 纯缓存（上次选股结果快照），仅原子写不做滚动备份
  const lastResultFile = getLastResultFile();
  const data = {
    title: String(payload?.title || '选股结果'),
    metaText: String(payload?.metaText || ''),
    period: String(payload?.period || '101'),
    results: Array.isArray(payload?.results) ? payload.results : [],
    ...(isPlainObject(payload?.funnel) ? { funnel: payload.funnel } : {}),
    ...(isPlainObject(payload?.alphaBetaMeta) ? { alphaBetaMeta: payload.alphaBetaMeta } : {}),
    savedAt: payload?.savedAt || new Date().toISOString()
  };
  atomicWriteJson(lastResultFile, data, { backup: false });
  return data;
}

function toOptionalNumber(val) {
  if (val === null || val === undefined || val === '') return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

function sanitizeScreener(input, existing = null) {
  const now = new Date().toISOString();
  const c = input.criteria || {};
  return {
    id: existing ? existing.id : (input.id || `scr-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`),
    name: String(input.name || '未命名选股器').trim().slice(0, 60),
    description: String(input.description || '').trim().slice(0, 200),
    enabled: input.enabled !== undefined ? Boolean(input.enabled) : true,
    includeInDigest: input.includeInDigest !== undefined ? Boolean(input.includeInDigest) : true,
    universe: ['all_catalog', 'market_top', 'watchlist_holdings'].includes(input.universe)
      ? input.universe
      : 'all_catalog',
    period: ['5', '15', '60', '120', '101'].includes(String(input.period || '101'))
      ? String(input.period || '101')
      : '101',
    criteria: {
      boards: Array.isArray(c.boards) ? c.boards.filter(Boolean) : [],
      minPrice: toOptionalNumber(c.minPrice),
      maxPrice: toOptionalNumber(c.maxPrice),
      minChangePct: toOptionalNumber(c.minChangePct),
      maxChangePct: toOptionalNumber(c.maxChangePct),
      minAmountYi: toOptionalNumber(c.minAmountYi),
      minVolumeRatio: toOptionalNumber(c.minVolumeRatio),
      maxVolumeRatio: toOptionalNumber(c.maxVolumeRatio),
      minRsi6: toOptionalNumber(c.minRsi6),
      maxRsi6: toOptionalNumber(c.maxRsi6),
      minRsi14: toOptionalNumber(c.minRsi14),
      minRs10Pct: toOptionalNumber(c.minRs10Pct),
      excludeRiskAlert: Boolean(c.excludeRiskAlert),
      minScore: toOptionalNumber(c.minScore),
      actionLevels: Array.isArray(c.actionLevels) ? c.actionLevels.filter(Boolean) : [],
      maTrend: ['any', 'bullish', 'above_ma20', 'macd_bull'].includes(c.maTrend) ? c.maTrend : 'any',
      pattern: VALID_PATTERNS.includes(c.pattern) ? c.pattern : 'any',
      limitUpLookbackDays: toOptionalNumber(c.limitUpLookbackDays) !== null
        ? Math.max(1, Math.min(60, Math.floor(Number(c.limitUpLookbackDays))))
        : null,
      maxPricePosPct: toOptionalNumber(c.maxPricePosPct) !== null
        ? Math.max(1, Math.min(100, Number(c.maxPricePosPct)))
        : null,
      keywords: String(c.keywords || '').trim().slice(0, 50)
    },
    backtestStats: input.backtestStats !== undefined ? input.backtestStats : (existing?.backtestStats || null),
    createdAt: existing ? existing.createdAt : now,
    updatedAt: now
  };
}

/**
 * Fetch top active A-shares from Eastmoney clist/get (sorted by turnover amount).
 */
async function fetchEastmoneyMarketTop(limit = 80) {
  const url = `https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=${limit}&po=1&np=1&ut=bd1d9ddb04089700cf9c27f6f7426281&fltt=2&invt=2&fid=f6&fs=m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23&fields=f2,f3,f4,f5,f6,f8,f10,f12,f13,f14,f15,f16,f17,f18`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3500);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://quote.eastmoney.com/' }
    });
    if (!res.ok) throw new Error(`Eastmoney clist HTTP ${res.status}`);
    const json = await res.json();
    const diff = json?.data?.diff || [];
    const quotes = [];
    const nowStr = new Date().toLocaleTimeString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' });
    for (const item of diff) {
      const code = String(item.f12 || '');
      if (!/^\d{6}$/.test(code)) continue;
      const prefix = item.f13 === 1 ? 'sh' : (code.startsWith('8') || code.startsWith('4') || code.startsWith('92')) ? 'bj' : 'sz';
      const symbol = `${prefix}${code}`;
      const price = Number(item.f2);
      const prevClose = Number(item.f18);
      if (!price || Number.isNaN(price)) continue;
      const boardInfo = getBoardInfo(symbol);
      quotes.push({
        symbol,
        code,
        name: item.f14 || symbol,
        board: boardInfo.board,
        limitPct: boardInfo.limitPct,
        isIndex: boardInfo.isIndex,
        price: Number(price.toFixed(2)),
        prevClose: Number((prevClose || price).toFixed(2)),
        open: Number((Number(item.f17) || price).toFixed(2)),
        high: Number((Number(item.f15) || price).toFixed(2)),
        low: Number((Number(item.f16) || price).toFixed(2)),
        change: Number((Number(item.f4) || (price - prevClose)).toFixed(2)),
        changePct: Number((Number(item.f3) || 0).toFixed(2)),
        volume: Number(item.f5) || 0,
        amount: Number(item.f6) || 0,
        turnoverRate: Number(item.f8) || null,
        marketVolumeRatio: Number(item.f10) || null,
        time: nowStr,
        source: 'eastmoney_market'
      });
    }
    return quotes;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Fetch top active A-shares from Sina Market_Center as fast failover when Eastmoney clist is throttled.
 */
async function fetchSinaMarketTop(limit = 80) {
  const url = `https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeData?page=1&num=${limit}&sort=amount&asc=0&node=hs_a`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4500);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://finance.sina.com.cn/' }
    });
    if (!res.ok) throw new Error(`Sina market HTTP ${res.status}`);
    const rows = await res.json();
    if (!Array.isArray(rows) || rows.length === 0) throw new Error('Empty Sina market');
    const nowStr = new Date().toLocaleTimeString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' });
    const quotes = [];
    for (const r of rows) {
      const symbol = normalizeSymbol(r.symbol || r.code);
      const price = Number(r.trade);
      const prevClose = Number(r.settlement) || price;
      if (!symbol || !price || Number.isNaN(price)) continue;
      const boardInfo = getBoardInfo(symbol);
      quotes.push({
        symbol,
        code: symbol.slice(2),
        name: r.name || symbol,
        board: boardInfo.board,
        limitPct: boardInfo.limitPct,
        isIndex: boardInfo.isIndex,
        price: Number(price.toFixed(2)),
        prevClose: Number(prevClose.toFixed(2)),
        open: Number((Number(r.open) || price).toFixed(2)),
        high: Number((Number(r.high) || price).toFixed(2)),
        low: Number((Number(r.low) || price).toFixed(2)),
        change: Number((Number(r.pricechange) || (price - prevClose)).toFixed(2)),
        changePct: Number((Number(r.changepercent) || 0).toFixed(2)),
        volume: Math.round((Number(r.volume) || 0) / 100),
        amount: Number(r.amount) || 0,
        turnoverRate: r.turnoverratio !== undefined ? Number(r.turnoverratio) : null,
        marketVolumeRatio: null,
        time: nowStr,
        source: 'sina_market'
      });
    }
    return quotes;
  } finally {
    clearTimeout(timeout);
  }
}

function isCriterionSet(val) {
  return val !== null && val !== undefined;
}

function needsTechnicalEvaluation(criteria) {
  return (
    isCriterionSet(criteria.minVolumeRatio) ||
    isCriterionSet(criteria.maxVolumeRatio) ||
    isCriterionSet(criteria.minRsi6) ||
    isCriterionSet(criteria.maxRsi6) ||
    isCriterionSet(criteria.minRsi14) ||
    isCriterionSet(criteria.minRs10Pct) ||
    Boolean(criteria.excludeRiskAlert) ||
    isCriterionSet(criteria.minScore) ||
    (criteria.actionLevels && criteria.actionLevels.length > 0) ||
    (criteria.maTrend && criteria.maTrend !== 'any') ||
    (criteria.pattern && criteria.pattern !== 'any') ||
    (isCriterionSet(criteria.limitUpLookbackDays) && criteria.limitUpLookbackDays > 0) ||
    (isCriterionSet(criteria.maxPricePosPct) && criteria.maxPricePosPct > 0)
  );
}

function isValidLiveQuote(quote) {
  return Boolean(
    quote &&
    quote.source !== 'sim' &&
    quote.source !== 'no_data' &&
    Number.isFinite(Number(quote.price)) &&
    Number(quote.price) > 0
  );
}

function classifyQuoteExclusion(quote, criteria) {
  if (!isValidLiveQuote(quote)) return 'invalid_quote';
  if (quote.isIndex) return 'index_excluded';
  if (criteria.boards && criteria.boards.length > 0 && !criteria.boards.includes(quote.board)) {
    return 'board_mismatch';
  }
  if (criteria.keywords) {
    const kw = criteria.keywords.toLowerCase();
    const hay = `${quote.symbol} ${quote.code} ${quote.name}`.toLowerCase();
    if (!hay.includes(kw)) return 'keyword_mismatch';
  }
  const price = Number(quote.price);
  if (isCriterionSet(criteria.minPrice) && price < criteria.minPrice) return 'price_range';
  if (isCriterionSet(criteria.maxPrice) && price > criteria.maxPrice) return 'price_range';
  if (isCriterionSet(criteria.minChangePct) && (!Number.isFinite(Number(quote.changePct)) || Number(quote.changePct) < criteria.minChangePct)) return 'change_pct_range';
  if (isCriterionSet(criteria.maxChangePct) && (!Number.isFinite(Number(quote.changePct)) || Number(quote.changePct) > criteria.maxChangePct)) return 'change_pct_range';

  const amountYi = (Number(quote.amount) || 0) / 1e8;
  if (isCriterionSet(criteria.minAmountYi) && amountYi < criteria.minAmountYi) return 'amount_below_min';
  return null;
}

function matchQuoteCriteria(quote, criteria) {
  return classifyQuoteExclusion(quote, criteria) === null;
}

function classifyTechnicalExclusion(analysis, quote, criteria) {
  const ind = analysis?.indicators || {};
  const volRatio = ind.volRatio ?? ind.volumeRatio ?? quote.marketVolumeRatio ?? null;
  const rsi6 = ind.rsi6 ?? null;

  if (isCriterionSet(criteria.minVolumeRatio) && (volRatio === null || volRatio < criteria.minVolumeRatio)) {
    return 'volume_ratio';
  }
  if (isCriterionSet(criteria.maxVolumeRatio) && (volRatio === null || volRatio > criteria.maxVolumeRatio)) {
    return 'volume_ratio';
  }
  if (isCriterionSet(criteria.minRsi6) && (rsi6 === null || rsi6 < criteria.minRsi6)) {
    return 'rsi6';
  }
  if (isCriterionSet(criteria.maxRsi6) && (rsi6 === null || rsi6 > criteria.maxRsi6)) {
    return 'rsi6';
  }
  if (isCriterionSet(criteria.minRsi14) && (ind.rsi14 === null || ind.rsi14 === undefined || ind.rsi14 < criteria.minRsi14)) {
    return 'rsi14';
  }
  if (criteria.excludeRiskAlert && ind.riskAlert && ['danger', 'warn', 'caution'].includes(ind.riskAlert.level)) {
    return 'risk_alert';
  }
  if (isCriterionSet(criteria.minScore) && (analysis.score === undefined || analysis.score === null || analysis.score < criteria.minScore)) {
    return 'min_score';
  }
  if (criteria.actionLevels && criteria.actionLevels.length > 0) {
    if (!criteria.actionLevels.includes(analysis.actionLevel)) return 'action_level';
  }
  if (criteria.maTrend === 'bullish') {
    if (!(ind.ma5 && ind.ma10 && ind.ma20 && ind.ma5 > ind.ma10 && ind.ma10 > ind.ma20)) {
      return 'ma_trend';
    }
  } else if (criteria.maTrend === 'above_ma20') {
    if (!(ind.ma20 && quote.price >= ind.ma20)) {
      return 'ma_trend';
    }
  } else if (criteria.maTrend === 'macd_bull') {
    const dif = ind.macdDif ?? ind.dif;
    const dea = ind.macdDea ?? ind.dea;
    if (!(dif !== undefined && dea !== undefined && dif > dea)) {
      return 'ma_trend';
    }
  }
  const patternKey = PATTERN_INDICATOR_MAP[criteria.pattern];
  if (patternKey && !ind[patternKey]) {
    return 'pattern';
  }
  return null;
}

function matchTechnicalCriteria(analysis, quote, criteria) {
  return classifyTechnicalExclusion(analysis, quote, criteria) === null;
}

async function buildCandidateQuotes(screener, deps) {
  const { portfolio, fetchLiveQuotesMultiSource } = deps;
  let candidateQuotes = [];
  let missingSymbols = [];
  let universeSource = 'catalog';

  if (screener.universe === 'market_top') {
    try {
      const topQuotes = await fetchEastmoneyMarketTop(80);
      if (topQuotes.length > 0) {
        candidateQuotes = topQuotes;
        universeSource = 'eastmoney_market';
      }
    } catch {
      // Try Sina active market top before catalog fallback
    }
    if (candidateQuotes.length === 0) {
      try {
        const sinaTop = await fetchSinaMarketTop(80);
        if (sinaTop.length > 0) {
          candidateQuotes = sinaTop;
          universeSource = 'sina_market';
        }
      } catch {
        // Fallback to catalog below
      }
    }
  }

  if (candidateQuotes.length === 0) {
    const symbolSet = new Set();
    if (screener.universe === 'watchlist_holdings') {
      for (const h of portfolio.holdings || []) {
        const s = normalizeSymbol(h.symbol);
        if (s) symbolSet.add(s);
      }
      for (const w of portfolio.watchlist || []) {
        const s = normalizeSymbol(w);
        if (s) symbolSet.add(s);
      }
    } else {
      for (const s of BUILTIN_STOCKS) {
        if (!s.isIndex) symbolSet.add(s.symbol);
      }
      for (const h of portfolio.holdings || []) {
        const s = normalizeSymbol(h.symbol);
        if (s) symbolSet.add(s);
      }
      for (const w of portfolio.watchlist || []) {
        const s = normalizeSymbol(w);
        if (s) symbolSet.add(s);
      }
    }

    const symbols = [...symbolSet];
    if (symbols.length > 0) {
      const live = await fetchLiveQuotesMultiSource(symbols);
      const liveMap = live?.map instanceof Map ? live.map : new Map();
      const liveSource = live?.source;
      const validQuotes = [];
      for (const sym of symbols) {
        const q = liveMap.get(sym);
        const resolvedSource = q?.source || (liveSource && liveSource !== 'sim' && liveSource !== 'no_data' ? liveSource : 'no_data');
        if (!isValidLiveQuote(q) || resolvedSource === 'sim' || resolvedSource === 'no_data') {
          missingSymbols.push(sym);
          continue;
        }
        validQuotes.push(q.source ? q : { ...q, source: resolvedSource });
      }
      candidateQuotes = validQuotes;
      if (candidateQuotes.length === 0) {
        universeSource = 'no_data';
      } else {
        const rowSources = [...new Set(candidateQuotes.map(q => q.source))];
        universeSource = rowSources.length === 1
          ? rowSources[0]
          : (liveSource && liveSource !== 'sim' && liveSource !== 'no_data' ? liveSource : 'mixed');
      }
    }
  }

  return { candidateQuotes, universeSource, missingSymbols };
}

async function runScreener(screener, deps) {
  const {
    fetchKlineBars,
    fetchSectorHeatmap,
    recordTickAndGetMicrostructure,
    analyzeShortTermSignals
  } = deps;

  const criteria = screener.criteria || {};
  const period = screener.period || '101';

  const { candidateQuotes, universeSource, missingSymbols = [] } = await buildCandidateQuotes(screener, deps);

  const exclusionCounts = {};
  const addExclusion = (reasonKey) => {
    const key = EXCLUSION_REASON_META[reasonKey] ? reasonKey : 'kline_unavailable';
    exclusionCounts[key] = (exclusionCounts[key] || 0) + 1;
  };

  const quotePassed = [];
  let quoteStageExcluded = 0;
  for (const q of candidateQuotes) {
    const reason = classifyQuoteExclusion(q, criteria);
    if (reason) {
      addExclusion(reason);
      quoteStageExcluded += 1;
    } else {
      quotePassed.push(q);
    }
  }

  const checkTech = needsTechnicalEvaluation(criteria);
  const needLimitUp = isCriterionSet(criteria.limitUpLookbackDays) && criteria.limitUpLookbackDays > 0;
  const needMaxPos = isCriterionSet(criteria.maxPricePosPct) && criteria.maxPricePosPct > 0;
  const needRs10 = isCriterionSet(criteria.minRs10Pct);
  const needDailyEval = needLimitUp || needMaxPos || needRs10;

  let indexRet10Pct = null;
  if (needRs10) {
    try {
      const idxRes = await fetchKlineBars('sh000001', '101', 15);
      const ib = idxRes?.bars || [];
      if (
        idxRes?.source !== 'sim' &&
        idxRes?.source !== 'no_data' &&
        ib.length >= 11 &&
        ib[ib.length - 11].close > 0
      ) {
        indexRet10Pct = ((ib[ib.length - 1].close - ib[ib.length - 11].close) / ib[ib.length - 11].close) * 100;
      }
    } catch {
      indexRet10Pct = null;
    }
  }
  const toAnalyze = quotePassed.slice(0, ANALYZE_CAP);
  const truncatedCount = Math.max(0, quotePassed.length - toAnalyze.length);
  let techStageExcluded = 0;
  let dailyStageExcluded = 0;

  const results = [];
  const batchSize = 8;
  for (let i = 0; i < toAnalyze.length; i += batchSize) {
    const batch = toAnalyze.slice(i, i + batchSize);
    await Promise.all(batch.map(async quote => {
      let analysis = null;
      let primaryBars = null;
      let primarySource = null;
      let klineUnavailable = false;
      if (checkTech || results.length < 30) {
        try {
          const minNeed = criteria.pattern === 'minervini_sepa' ? 240 : 60;
          const klineCount = period === '101' && needDailyEval
            ? Math.max(minNeed, (criteria.limitUpLookbackDays || 0) + 5)
            : minNeed;
          const klineRes = await fetchKlineBars(quote.symbol, period, klineCount);
          primaryBars = klineRes.bars;
          primarySource = klineRes.source;
          if (primarySource === 'sim' || primarySource === 'no_data') {
            if (checkTech) {
              addExclusion('kline_unavailable');
              techStageExcluded += 1;
              return;
            }
            klineUnavailable = true;
          } else {
            const micro = recordTickAndGetMicrostructure(quote);
            analysis = analyzeShortTermSignals(primaryBars, micro);
          }
        } catch {
          if (checkTech) {
            addExclusion('kline_error');
            techStageExcluded += 1;
            return;
          }
          analysis = null;
        }
      }

      if (checkTech) {
        if (!analysis) {
          addExclusion('tech_no_analysis');
          techStageExcluded += 1;
          return;
        }
        const techReason = classifyTechnicalExclusion(analysis, quote, criteria);
        if (techReason) {
          addExclusion(techReason);
          techStageExcluded += 1;
          return;
        }
      }

      let extraReasons = [];
      let limitUpInfo = null;
      let posInfo = null;
      if (needDailyEval) {
        try {
          let dailyBars = primaryBars;
          let dailySource = primarySource;
          if (period !== '101' || !dailyBars) {
            const dRes = await fetchKlineBars(quote.symbol, '101', Math.max(60, (criteria.limitUpLookbackDays || 0) + 5));
            dailyBars = dRes.bars;
            dailySource = dRes.source;
          }
          if (dailySource === 'sim' || dailySource === 'no_data') {
            addExclusion('daily_kline_unavailable');
            dailyStageExcluded += 1;
            return;
          }
          if (needLimitUp) {
            const bInfo = getBoardInfo(quote.symbol);
            limitUpInfo = detectRecentLimitUp(dailyBars, bInfo.limitPct, quote.name, criteria.limitUpLookbackDays);
            if (!limitUpInfo.matched) {
              addExclusion('limit_up');
              dailyStageExcluded += 1;
              return;
            }
            const dayLabel = limitUpInfo.latestDaysAgo === 0 ? '今日' : `${limitUpInfo.latestDaysAgo}日前`;
            extraReasons.push(`近${criteria.limitUpLookbackDays}日有涨停(${limitUpInfo.count}次, ${dayLabel})`);
          }
          if (needMaxPos) {
            posInfo = calcPriceRangePosition(dailyBars, 60);
            if (!posInfo) {
              addExclusion('price_pos_no_data');
              dailyStageExcluded += 1;
              return;
            }
            if (posInfo.posPct > criteria.maxPricePosPct) {
              addExclusion('price_position');
              dailyStageExcluded += 1;
              return;
            }
            extraReasons.push(`近60日低位(${posInfo.posPct}%, 回撤${posInfo.drawdownFromHighPct}%)`);
          }
          if (needRs10) {
            if (indexRet10Pct === null) {
              addExclusion('rs10_index_unavailable');
              dailyStageExcluded += 1;
              return;
            }
            if (!Array.isArray(dailyBars) || dailyBars.length < 11 || dailyBars[dailyBars.length - 11].close <= 0) {
              addExclusion('rs10_bars_insufficient');
              dailyStageExcluded += 1;
              return;
            }
            const stockRet10Pct = ((dailyBars[dailyBars.length - 1].close - dailyBars[dailyBars.length - 11].close) / dailyBars[dailyBars.length - 11].close) * 100;
            const rs10 = stockRet10Pct - indexRet10Pct;
            if (rs10 < criteria.minRs10Pct) {
              addExclusion('rs10');
              dailyStageExcluded += 1;
              return;
            }
            extraReasons.push(`相对沪指10日+${rs10.toFixed(1)}%`);
          }
        } catch {
          addExclusion('daily_kline_error');
          dailyStageExcluded += 1;
          return;
        }
      }

      const ind = analysis?.indicators || {};
      const rowSource = (quote.source && quote.source !== 'sim' && quote.source !== 'no_data')
        ? quote.source
        : ((universeSource && universeSource !== 'sim') ? universeSource : 'no_data');
      const sectorInfo = resolveStockSector(quote.symbol);
      results.push({
        symbol: quote.symbol,
        code: quote.code,
        name: quote.name,
        board: quote.board,
        sectorCode: sectorInfo?.sectorCode || null,
        sectorName: sectorInfo?.sectorName || null,
        sectorGroup: sectorInfo?.parentGroup || null,
        price: quote.price,
        changePct: quote.changePct,
        amountYi: Number(((quote.amount || 0) / 1e8).toFixed(2)),
        score: analysis?.score ?? (klineUnavailable ? null : 0),
        action: analysis?.action ?? (klineUnavailable ? 'no_data' : '观望'),
        actionLevel: analysis?.actionLevel ?? 'neutral',
        rsi6: ind.rsi6 ?? null,
        volumeRatio: ind.volRatio ?? ind.volumeRatio ?? quote.marketVolumeRatio ?? null,
        ma5: ind.ma5 ?? null,
        ma10: ind.ma10 ?? null,
        ma20: ind.ma20 ?? null,
        limitUpCount: limitUpInfo?.count ?? null,
        limitUpDaysAgo: limitUpInfo?.latestDaysAgo ?? null,
        pricePos60Pct: posInfo?.posPct ?? null,
        reasons: [...extraReasons, ...(analysis?.reasons ?? [])],
        ...(isPlainObject(analysis?.factorBreakdown) ? { factorBreakdown: analysis.factorBreakdown } : {}),
        source: rowSource,
        ...(primarySource ? { klineSource: primarySource } : {})
      });
    }));
  }

  results.sort((a, b) => {
    const scoreDiff = (Number.isFinite(b.score) ? b.score : -Infinity) - (Number.isFinite(a.score) ? a.score : -Infinity);
    if (scoreDiff !== 0 && !Number.isNaN(scoreDiff)) return scoreDiff;
    const pctDiff = (Number.isFinite(b.changePct) ? b.changePct : -Infinity) - (Number.isFinite(a.changePct) ? a.changePct : -Infinity);
    return Number.isNaN(pctDiff) ? 0 : pctDiff;
  });

  const exclusionSummary = {
    quote: 0,
    dataUnavailable: 0,
    technical: 0,
    limitUp: 0,
    pricePosition: 0,
    rs10: 0
  };
  const exclusionReasons = [];
  for (const [key, count] of Object.entries(exclusionCounts)) {
    if (!count) continue;
    const meta = EXCLUSION_REASON_META[key] || { label: key, category: 'dataUnavailable' };
    exclusionSummary[meta.category] = (exclusionSummary[meta.category] || 0) + count;
    exclusionReasons.push({ key, label: meta.label, category: meta.category, count });
  }
  exclusionReasons.sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));

  const excludedTotal = quoteStageExcluded + techStageExcluded + dailyStageExcluded;
  const techPassedCount = toAnalyze.length - techStageExcluded;
  const funnel = {
    scanned: candidateQuotes.length,
    missingQuotes: missingSymbols.length,
    quotePassed: quotePassed.length,
    analyzed: toAnalyze.length,
    analyzeCap: ANALYZE_CAP,
    truncated: truncatedCount,
    truncatedReason: truncatedCount > 0
      ? `行情初筛通过 ${quotePassed.length} 只，受单次深度分析上限 ${ANALYZE_CAP} 只限制，截断 ${truncatedCount} 只`
      : null,
    matched: results.length,
    excludedTotal,
    conserved: (excludedTotal + results.length + truncatedCount) === candidateQuotes.length,
    stages: [
      { key: 'quote', label: '行情初筛', input: candidateQuotes.length, passed: quotePassed.length, excluded: quoteStageExcluded },
      { key: 'truncate', label: `分析截断(${ANALYZE_CAP}上限)`, input: quotePassed.length, passed: toAnalyze.length, excluded: truncatedCount },
      { key: 'technical', label: '技术条件', input: toAnalyze.length, passed: techPassedCount, excluded: techStageExcluded },
      { key: 'daily', label: '涨停/位置/RS', input: techPassedCount, passed: results.length, excluded: dailyStageExcluded }
    ],
    exclusionSummary,
    exclusionReasons,
    exclusionCounts
  };

  let alphaBetaMeta = {
    sectorSource: null,
    benchmarkSources: { csi300: null, csi1000: null },
    disclaimer: ALPHA_BETA_DISCLAIMER
  };
  let enrichedResults = results;
  try {
    const enriched = await enrichAlphaBeta(results, {
      fetchSectorHeatmap,
      fetchKlineBars
    });
    if (enriched && Array.isArray(enriched.rows)) {
      enrichedResults = enriched.rows;
    }
    alphaBetaMeta = {
      sectorSource: enriched?.sectorSource ?? null,
      benchmarkSources: enriched?.benchmarkSources ?? { csi300: null, csi1000: null },
      disclaimer: enriched?.disclaimer || ALPHA_BETA_DISCLAIMER
    };
  } catch {
    // Alpha/Beta 与 RS 富集失败不得拖垮选股主流程
  }

  const sectorSummary = buildSectorCrowding(enrichedResults);

  return {
    screenerId: screener.id,
    screenerName: screener.name,
    description: screener.description,
    period,
    universe: screener.universe,
    source: universeSource,
    scannedCount: candidateQuotes.length,
    missingCount: missingSymbols.length,
    matchedCount: enrichedResults.length,
    funnel,
    sectorSummary,
    alphaBetaMeta,
    runAt: new Date().toISOString(),
    results: enrichedResults
  };
}

/**
 * Aggregate matched stocks by Shenwan sector to surface main-line crowding.
 */
function buildSectorCrowding(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const groups = new Map();

  for (const r of list) {
    if (!r) continue;
    const resolved = r.sectorName ? null : resolveStockSector(r.symbol);
    const sectorName = r.sectorName || resolved?.sectorName || '未分类';
    const sectorCode = r.sectorCode || resolved?.sectorCode || null;
    const parentGroup = r.sectorGroup || resolved?.parentGroup || (sectorName === '未分类' ? '其他' : null);

    if (!groups.has(sectorName)) {
      groups.set(sectorName, {
        sectorName,
        sectorCode,
        parentGroup,
        stocks: []
      });
    }
    const g = groups.get(sectorName);
    const hitCount = Number.isFinite(Number(r.hitCount))
      ? Number(r.hitCount)
      : (Array.isArray(r.matchedScreeners) && r.matchedScreeners.length > 0 ? r.matchedScreeners.length : 1);
    g.stocks.push({
      symbol: r.symbol,
      code: r.code || (r.symbol ? String(r.symbol).slice(2) : ''),
      name: r.name || r.symbol || '—',
      score: Number.isFinite(Number(r.score)) ? Number(r.score) : null,
      changePct: Number.isFinite(Number(r.changePct)) ? Number(r.changePct) : null,
      hitCount
    });
  }

  const sectors = [];
  for (const g of groups.values()) {
    const stockCount = g.stocks.length;
    const resonanceCount = g.stocks.filter(s => s.hitCount >= 2).length;
    const totalHits = g.stocks.reduce((acc, s) => acc + s.hitCount, 0);
    const scores = g.stocks.map(s => s.score).filter(Number.isFinite);
    const pcts = g.stocks.map(s => s.changePct).filter(Number.isFinite);
    const avgScore = scores.length ? Number((scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(1)) : null;
    const maxScore = scores.length ? Math.max(...scores) : null;
    const avgChangePct = pcts.length ? Number((pcts.reduce((a, b) => a + b, 0) / pcts.length).toFixed(2)) : null;

    const topStocks = [...g.stocks]
      .sort((a, b) => (b.hitCount - a.hitCount)
        || ((b.score ?? -Infinity) - (a.score ?? -Infinity))
        || ((b.changePct ?? -Infinity) - (a.changePct ?? -Infinity)))
      .slice(0, 3);

    sectors.push({
      sectorName: g.sectorName,
      sectorCode: g.sectorCode,
      parentGroup: g.parentGroup,
      stockCount,
      resonanceCount,
      totalHits,
      avgScore,
      maxScore,
      avgChangePct,
      topStocks
    });
  }

  sectors.sort((a, b) => {
    const aUnclassified = a.sectorName === '未分类' ? 1 : 0;
    const bUnclassified = b.sectorName === '未分类' ? 1 : 0;
    if (aUnclassified !== bUnclassified) return aUnclassified - bUnclassified;
    return (b.resonanceCount - a.resonanceCount)
      || (b.stockCount - a.stockCount)
      || ((b.avgScore ?? -Infinity) - (a.avgScore ?? -Infinity))
      || ((b.avgChangePct ?? -Infinity) - (a.avgChangePct ?? -Infinity));
  });

  return {
    totalStocks: list.length,
    sectorCount: sectors.filter(s => s.sectorName !== '未分类').length,
    sectors
  };
}

module.exports = {
  ANALYZE_CAP,
  EXCLUSION_REASON_META,
  readScreeners,
  writeScreeners,
  readLastScreenerResult,
  writeLastScreenerResult,
  sanitizeScreener,
  buildCandidateQuotes,
  classifyQuoteExclusion,
  classifyTechnicalExclusion,
  matchQuoteCriteria,
  matchTechnicalCriteria,
  buildSectorCrowding,
  runScreener,
  getDefaultScreeners
};
