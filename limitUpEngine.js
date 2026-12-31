/**
 * A-Share Limit-Up Streak Ladder (连板梯队) & Broken-Limit Rate (炸板率) Engine
 * Fetches live limit-up pool & broken-limit pool from Eastmoney push2ex.
 */

const { normalizeSymbol } = require('./aShareCatalog');

const EM_HEADERS = {
  'User-Agent': 'Mozilla/5.0',
  Referer: 'https://quote.eastmoney.com/'
};

let cachedLadder = { date: '', data: null, fetchedAt: 0 };
const CACHE_TTL_MS = 20 * 1000;

function getShanghaiYmd() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());
  return parts.replace(/-/g, '');
}

function formatLimitTime(raw) {
  const s = String(raw || '').padStart(6, '0');
  if (s.length !== 6) return '--:--:--';
  return `${s.slice(0, 2)}:${s.slice(2, 4)}:${s.slice(4, 6)}`;
}

async function fetchEmPool(endpoint, dateStr, pageSize = 300, sort = 'lbc:desc') {
  const url = `https://push2ex.eastmoney.com/${endpoint}?ut=7eea3edcaed734bea9cbfc24409ed989&dpt=wz.ztzt&Pageindex=0&pagesize=${pageSize}&sort=${sort}&date=${dateStr}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4000);
  try {
    const res = await fetch(url, { signal: controller.signal, headers: EM_HEADERS });
    if (!res.ok) return null;
    const json = await res.json();
    return json?.data || null;
  } finally {
    clearTimeout(timeout);
  }
}

function classifySentiment(ztCount, lianbanCount, zbRate, maxStreak) {
  if (ztCount >= 55 && zbRate < 25) return { label: '情绪高潮', level: 'hot' };
  if (zbRate >= 45 || (ztCount < 20 && zbRate >= 35)) return { label: '分歧退潮', level: 'cold' };
  if (lianbanCount >= 8 && zbRate < 35 && maxStreak >= 4) return { label: '情绪偏暖', level: 'warm' };
  return { label: '震荡分化', level: 'neutral' };
}

async function fetchLimitUpLadder(dateOpt = '') {
  const dateStr = String(dateOpt || '').replace(/-/g, '') || getShanghaiYmd();
  if (
    cachedLadder.data &&
    cachedLadder.date === dateStr &&
    (Date.now() - cachedLadder.fetchedAt) < CACHE_TTL_MS
  ) {
    return cachedLadder.data;
  }

  const [ztData, zbData] = await Promise.all([
    fetchEmPool('getTopicZTPool', dateStr, 300, 'lbc:desc').catch(() => null),
    fetchEmPool('getTopicZBPool', dateStr, 200, 'fbt:asc').catch(() => null)
  ]);

  if (!ztData && cachedLadder.data) {
    return cachedLadder.data;
  }

  const ztPool = Array.isArray(ztData?.pool) ? ztData.pool : [];
  const zbPool = Array.isArray(zbData?.pool) ? zbData.pool : [];
  const ztCount = Number(ztData?.tc ?? ztPool.length) || 0;
  const zbCount = Number(zbData?.tc ?? zbPool.length) || 0;
  const totalAttempts = ztCount + zbCount;
  const zbRate = totalAttempts > 0 ? Number(((zbCount / totalAttempts) * 100).toFixed(1)) : 0;

  const tierMap = new Map();
  const industryCounts = new Map();
  let maxStreak = 0;
  let lianbanCount = 0;

  for (const r of ztPool) {
    const code = String(r.c || '').padStart(6, '0');
    const sym = normalizeSymbol(code) || (Number(r.m) === 1 ? `sh${code}` : `sz${code}`);
    const streak = Math.max(1, Number(r.lbc) || 1);
    if (streak > maxStreak) maxStreak = streak;
    if (streak >= 2) lianbanCount++;

    const industry = String(r.hybk || '其他').trim();
    industryCounts.set(industry, (industryCounts.get(industry) || 0) + 1);

    const item = {
      symbol: sym,
      code,
      name: String(r.n || code).trim(),
      price: Number(((Number(r.p) || 0) / 1000).toFixed(2)),
      changePct: Number((Number(r.zdp) || 0).toFixed(2)),
      amountYi: Number(((Number(r.amount) || 0) / 1e8).toFixed(2)),
      floatCapYi: Number(((Number(r.ltsz) || 0) / 1e8).toFixed(1)),
      turnoverPct: Number((Number(r.hs) || 0).toFixed(2)),
      streak,
      firstLimitTime: formatLimitTime(r.fbt),
      lastLimitTime: formatLimitTime(r.lbt),
      sealFundYi: Number(((Number(r.fund) || 0) / 1e8).toFixed(2)),
      openCount: Number(r.zbc) || 0,
      industry,
      zttj: r.zttj ? `${r.zttj.days}天${r.zttj.ct}板` : `${streak}连板`
    };

    if (!tierMap.has(streak)) tierMap.set(streak, []);
    tierMap.get(streak).push(item);
  }

  const tiers = [...tierMap.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([streak, stocks]) => ({
      streak,
      label: streak === 1 ? '首板' : `${streak}连板`,
      count: stocks.length,
      stocks: stocks.sort((a, b) => {
        if (a.firstLimitTime !== b.firstLimitTime) {
          return a.firstLimitTime.localeCompare(b.firstLimitTime);
        }
        return b.sealFundYi - a.sealFundYi;
      })
    }));

  const zbStocks = zbPool.slice(0, 40).map(r => {
    const code = String(r.c || '').padStart(6, '0');
    const sym = normalizeSymbol(code) || (Number(r.m) === 1 ? `sh${code}` : `sz${code}`);
    return {
      symbol: sym,
      code,
      name: String(r.n || code).trim(),
      price: Number(((Number(r.p) || 0) / 1000).toFixed(2)),
      changePct: Number((Number(r.zdp) || 0).toFixed(2)),
      amountYi: Number(((Number(r.amount) || 0) / 1e8).toFixed(2)),
      firstLimitTime: formatLimitTime(r.fbt),
      openCount: Number(r.zbc) || 1,
      industry: String(r.hybk || '其他').trim()
    };
  });

  const topIndustries = [...industryCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([name, count]) => ({ name, count }));

  const sentiment = classifySentiment(ztCount, lianbanCount, zbRate, maxStreak);
  const qdate = String(ztData?.qdate || dateStr);
  const formattedDate = qdate.length === 8 ? `${qdate.slice(0, 4)}-${qdate.slice(4, 6)}-${qdate.slice(6, 8)}` : qdate;

  const payload = {
    date: formattedDate,
    source: 'eastmoney',
    updatedAt: new Date().toISOString(),
    summary: {
      ztCount,
      zbCount,
      zbRate,
      maxStreak,
      lianbanCount,
      sentimentLabel: sentiment.label,
      sentimentLevel: sentiment.level
    },
    topIndustries,
    tiers,
    zbStocks
  };

  cachedLadder = { date: dateStr, data: payload, fetchedAt: Date.now() };
  return payload;
}

module.exports = {
  fetchLimitUpLadder
};
