/**
 * China A-Share stock catalog, symbol normalization, and market data utilities.
 */

const BUILTIN_STOCKS = [
  // Indices
  { symbol: 'sh000001', code: '000001', name: '上证指数', pinyin: 'szzs', board: '指数', limitPct: 0, basePrice: 3285.40, isIndex: true },
  { symbol: 'sz399001', code: '399001', name: '深证成指', pinyin: 'szcz', board: '指数', limitPct: 0, basePrice: 10542.80, isIndex: true },
  { symbol: 'sz399006', code: '399006', name: '创业板指', pinyin: 'cybz', board: '指数', limitPct: 0, basePrice: 2198.60, isIndex: true },
  { symbol: 'sh000688', code: '000688', name: '科创50', pinyin: 'kc50', board: '指数', limitPct: 0, basePrice: 986.25, isIndex: true },

  // Popular A-Shares
  { symbol: 'sh600519', code: '600519', name: '贵州茅台', pinyin: 'gzmt', board: '沪市主板', limitPct: 10, basePrice: 1528.00 },
  { symbol: 'sz300750', code: '300750', name: '宁德时代', pinyin: 'ndsd', board: '创业板', limitPct: 20, basePrice: 248.50 },
  { symbol: 'sh600036', code: '600036', name: '招商银行', pinyin: 'zsyh', board: '沪市主板', limitPct: 10, basePrice: 38.45 },
  { symbol: 'sh688981', code: '688981', name: '中芯国际', pinyin: 'zxgj', board: '科创板', limitPct: 20, basePrice: 92.80 },
  { symbol: 'sz002594', code: '002594', name: '比亚迪', pinyin: 'byd', board: '深市主板', limitPct: 10, basePrice: 286.40 },
  { symbol: 'sh601318', code: '601318', name: '中国平安', pinyin: 'zgpa', board: '沪市主板', limitPct: 10, basePrice: 54.20 },
  { symbol: 'sz000858', code: '000858', name: '五粮液', pinyin: 'wly', board: '深市主板', limitPct: 10, basePrice: 142.30 },
  { symbol: 'sh601899', code: '601899', name: '紫金矿业', pinyin: 'zjky', board: '沪市主板', limitPct: 10, basePrice: 16.85 },
  { symbol: 'sh601398', code: '601398', name: '工商银行', pinyin: 'gsyh', board: '沪市主板', limitPct: 10, basePrice: 6.18 },
  { symbol: 'sz300760', code: '300760', name: '迈瑞医疗', pinyin: 'mryl', board: '创业板', limitPct: 20, basePrice: 268.90 },
  { symbol: 'sh601012', code: '601012', name: '隆基绿能', pinyin: 'ljln', board: '沪市主板', limitPct: 10, basePrice: 18.42 },
  { symbol: 'sz002415', code: '002415', name: '海康威视', pinyin: 'hkws', board: '深市主板', limitPct: 10, basePrice: 31.25 },
  { symbol: 'sz000333', code: '000333', name: '美的集团', pinyin: 'mdjt', board: '深市主板', limitPct: 10, basePrice: 72.60 },
  { symbol: 'sz300059', code: '300059', name: '东方财富', pinyin: 'dfcf', board: '创业板', limitPct: 20, basePrice: 24.18 },
  { symbol: 'sh688256', code: '688256', name: '寒武纪', pinyin: 'hwj', board: '科创板', limitPct: 20, basePrice: 412.50 },
  { symbol: 'sh600900', code: '600900', name: '长江电力', pinyin: 'cjdl', board: '沪市主板', limitPct: 10, basePrice: 28.95 },
  { symbol: 'sz000001', code: '000001', name: '平安银行', pinyin: 'payh', board: '深市主板', limitPct: 10, basePrice: 11.68 },
  { symbol: 'sh600276', code: '600276', name: '恒瑞医药', pinyin: 'hryy', board: '沪市主板', limitPct: 10, basePrice: 48.30 },
  { symbol: 'sh600030', code: '600030', name: '中信证券', pinyin: 'zxzq', board: '沪市主板', limitPct: 10, basePrice: 27.85 },
  { symbol: 'sz002475', code: '002475', name: '立讯精密', pinyin: 'lxjm', board: '深市主板', limitPct: 10, basePrice: 41.20 },
  { symbol: 'sh601138', code: '601138', name: '工业富联', pinyin: 'gyfl', board: '沪市主板', limitPct: 10, basePrice: 23.45 },
  { symbol: 'sh688041', code: '688041', name: '海光信息', pinyin: 'hgxx', board: '科创板', limitPct: 20, basePrice: 118.60 },
  { symbol: 'sz300308', code: '300308', name: '中际旭创', pinyin: 'zjxc', board: '创业板', limitPct: 20, basePrice: 136.40 },
  { symbol: 'bj830799', code: '830799', name: '艾融软件', pinyin: 'arrj', board: '北交所', limitPct: 30, basePrice: 52.30 },
  { symbol: 'sh603259', code: '603259', name: '药明康德', pinyin: 'ymkd', board: '沪市主板', limitPct: 10, basePrice: 53.80 },
  { symbol: 'sz000651', code: '000651', name: '格力电器', pinyin: 'gldq', board: '深市主板', limitPct: 10, basePrice: 43.15 },
  { symbol: 'sh601888', code: '601888', name: '中国中免', pinyin: 'zgzm', board: '沪市主板', limitPct: 10, basePrice: 68.40 },
  { symbol: 'sh600887', code: '600887', name: '伊利股份', pinyin: 'ylgf', board: '沪市主板', limitPct: 10, basePrice: 27.90 },
  { symbol: 'sz300124', code: '300124', name: '汇川技术', pinyin: 'hcjs', board: '创业板', limitPct: 20, basePrice: 58.70 },
  { symbol: 'sh601668', code: '601668', name: '中国建筑', pinyin: 'zgjz', board: '沪市主板', limitPct: 10, basePrice: 5.82 },
  { symbol: 'sh600400', code: '600400', name: '红豆股份', pinyin: 'hdgf', board: '沪市主板', limitPct: 10, basePrice: 2.68 },
  { symbol: 'sh688820', code: '688820', name: '盛合晶微', pinyin: 'shjw', board: '科创板', limitPct: 20, basePrice: 89.99 },
  { symbol: 'sh600000', code: '600000', name: '浦发银行', pinyin: 'pfyh', board: '沪市主板', limitPct: 10, basePrice: 9.85 },
  { symbol: 'sh600016', code: '600016', name: '民生银行', pinyin: 'msyh', board: '沪市主板', limitPct: 10, basePrice: 4.12 },
  { symbol: 'sh601988', code: '601988', name: '中国银行', pinyin: 'zgyh', board: '沪市主板', limitPct: 10, basePrice: 5.15 },
  { symbol: 'sh601288', code: '601288', name: '农业银行', pinyin: 'nyyh', board: '沪市主板', limitPct: 10, basePrice: 4.92 },
  { symbol: 'sh601857', code: '601857', name: '中国石油', pinyin: 'zgsy', board: '沪市主板', limitPct: 10, basePrice: 8.45 },
  { symbol: 'sh600028', code: '600028', name: '中国石化', pinyin: 'zgsh', board: '沪市主板', limitPct: 10, basePrice: 6.32 },
  { symbol: 'sh601088', code: '601088', name: '中国神华', pinyin: 'zgsh', board: '沪市主板', limitPct: 10, basePrice: 39.60 },
  { symbol: 'sh600050', code: '600050', name: '中国联通', pinyin: 'zglt', board: '沪市主板', limitPct: 10, basePrice: 5.48 },
  { symbol: 'sh600941', code: '600941', name: '中国移动', pinyin: 'zgyd', board: '沪市主板', limitPct: 10, basePrice: 106.20 },
  { symbol: 'sh601728', code: '601728', name: '中国电信', pinyin: 'zgdx', board: '沪市主板', limitPct: 10, basePrice: 6.75 },
  { symbol: 'sz000002', code: '000002', name: '万科A', pinyin: 'wka', board: '深市主板', limitPct: 10, basePrice: 8.65 },
  { symbol: 'sz000725', code: '000725', name: '京东方A', pinyin: 'jdfa', board: '深市主板', limitPct: 10, basePrice: 4.38 },
  { symbol: 'sz002230', code: '002230', name: '科大讯飞', pinyin: 'kdxf', board: '深市主板', limitPct: 10, basePrice: 49.80 },
  { symbol: 'sz002371', code: '002371', name: '北方华创', pinyin: 'bfhc', board: '深市主板', limitPct: 10, basePrice: 398.50 },
  { symbol: 'sz300274', code: '300274', name: '阳光电源', pinyin: 'ygdy', board: '创业板', limitPct: 20, basePrice: 86.40 },
  { symbol: 'sh603501', code: '603501', name: '韦尔股份', pinyin: 'wegf', board: '沪市主板', limitPct: 10, basePrice: 104.20 },
  { symbol: 'sh688012', code: '688012', name: '中微公司', pinyin: 'zwgs', board: '科创板', limitPct: 20, basePrice: 192.30 },
  { symbol: 'sh600438', code: '600438', name: '通威股份', pinyin: 'twgf', board: '沪市主板', limitPct: 10, basePrice: 24.60 },
  { symbol: 'sz002460', code: '002460', name: '赣锋锂业', pinyin: 'gfly', board: '深市主板', limitPct: 10, basePrice: 38.90 }
];

const STOCK_MAP = new Map(BUILTIN_STOCKS.map(s => [s.symbol, s]));

/**
 * Normalize raw A-share code or symbol (e.g., "600519", "SH600519", "300750.SZ")
 * into standard prefix format ("sh600519", "sz300750", "bj830799", "bj920001").
 * Explicit suffixes (.SH/.SZ/.BJ) take priority over prefix-based inference.
 */
function normalizeSymbol(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let clean = raw.trim().toLowerCase();
  let explicitMarket = null;
  const suffixMatch = clean.match(/\.(sh|sz|bj)$/);
  if (suffixMatch) {
    explicitMarket = suffixMatch[1];
    clean = clean.slice(0, -suffixMatch[0].length);
  }
  const prefixMatch = clean.match(/^(sh|sz|bj)(\d{6})$/);
  if (prefixMatch) {
    return `${explicitMarket || prefixMatch[1]}${prefixMatch[2]}`;
  }
  const match = clean.match(/(\d{6})/);
  if (!match) return null;
  const code = match[1];
  if (explicitMarket) {
    return `${explicitMarket}${code}`;
  }
  if (code.startsWith('92') || code.startsWith('8') || code.startsWith('4')) {
    return `bj${code}`;
  }
  if (code.startsWith('6') || code.startsWith('9')) {
    return `sh${code}`;
  }
  if (code.startsWith('0') || code.startsWith('3') || code.startsWith('2')) {
    return `sz${code}`;
  }
  return `sh${code}`;
}

/**
 * Determine A-share board and daily price limit percentage from symbol.
 */
function getBoardInfo(symbol) {
  if (!symbol || typeof symbol !== 'string') {
    return { board: '未知', limitPct: null, isIndex: false };
  }
  const normalized = normalizeSymbol(symbol);
  if (!normalized) {
    return { board: '未知', limitPct: null, isIndex: false };
  }
  const known = STOCK_MAP.get(normalized);
  if (known) {
    return { board: known.board, limitPct: known.limitPct, isIndex: Boolean(known.isIndex) };
  }
  const code = normalized.slice(2);
  if (normalized.startsWith('sh')) {
    if (code === '000001' || code === '000688' || code === '000300' || code === '000016') {
      return { board: '指数', limitPct: 0, isIndex: true };
    }
    if (code.startsWith('688') || code.startsWith('689')) {
      return { board: '科创板', limitPct: 20, isIndex: false };
    }
    return { board: '沪市主板', limitPct: 10, isIndex: false };
  }
  if (normalized.startsWith('sz')) {
    if (code.startsWith('399')) {
      return { board: '指数', limitPct: 0, isIndex: true };
    }
    if (code.startsWith('300') || code.startsWith('301')) {
      return { board: '创业板', limitPct: 20, isIndex: false };
    }
    return { board: '深市主板', limitPct: 10, isIndex: false };
  }
  if (normalized.startsWith('bj')) {
    return { board: '北交所', limitPct: 30, isIndex: false };
  }
  return { board: 'A股', limitPct: 10, isIndex: false };
}

module.exports = {
  BUILTIN_STOCKS,
  STOCK_MAP,
  normalizeSymbol,
  getBoardInfo
};
