/**
 * A-Share Indices, Broad-Based ETFs & Sector ETFs Volume/Turnover Monitor
 * Compares intraday turnover against previous trading day's turnover
 * (both pace-adjusted projected full-day ratio and raw intraday ratio).
 */

const { fetchMarketBreadthSnapshot, getShanghaiIndexAttribution, getSectorAnomalies } = require('./sectorEngine');
const { fetchLimitUpLadder } = require('./limitUpEngine');
const { getMarketSession, sessionKeyFor, isSnapshotBaseValid } = require('./tradingCalendar');

let cachedFutures = { list: [], fetchedAt: 0 };

async function fetchChinaIndexFutures() {
  if (cachedFutures.list.length > 0 && (Date.now() - cachedFutures.fetchedAt) < 10000) {
    return cachedFutures.list;
  }
  const defs = [
    { code: 'IH0', label: '上证50期指', node: 'szgz_qh', spotSymbol: 'sh000016' },
    { code: 'IF0', label: '沪深300期指', node: 'qz_qh', spotSymbol: 'sh000300' },
    { code: 'IC0', label: '中证500期指', node: 'zzgz_qh', spotSymbol: 'sh000905' },
    { code: 'IM0', label: '中证1000期指', node: 'im_qh', spotSymbol: 'sh000852' }
  ];
  try {
    const results = await Promise.all(defs.map(async d => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3000);
      try {
        const url = `https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQFuturesData?page=1&sort=position&asc=0&base=futures&node=${d.node}`;
        const res = await fetch(url, {
          signal: controller.signal,
          headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://finance.sina.com.cn/' }
        });
        if (!res.ok) return null;
        const rows = await res.json();
        if (!Array.isArray(rows) || rows.length === 0) return null;
        const main = rows.find(r => r.symbol === d.code) || rows[0];
        const activeContract = rows.find(r => r.symbol && r.symbol !== d.code)?.symbol || d.code;
        const price = Number(main?.trade) || 0;
        const prevSettle = Number(main?.prevsettlement) || price;
        const rawPct = Number(main?.changepercent);
        const changePct = Number.isFinite(rawPct)
          ? Number((rawPct * 100).toFixed(2))
          : (prevSettle > 0 ? Number((((price - prevSettle) / prevSettle) * 100).toFixed(2)) : 0);
        if (price <= 0) return null;
        return {
          code: d.code,
          contract: activeContract,
          name: d.label,
          spotSymbol: d.spotSymbol,
          price: Number(price.toFixed(2)),
          prevSettle: Number(prevSettle.toFixed(2)),
          change: Number((price - prevSettle).toFixed(2)),
          changePct
        };
      } catch {
        return null;
      } finally {
        clearTimeout(timeout);
      }
    }));
    const valid = results.filter(Boolean);
    if (valid.length > 0) {
      cachedFutures = { list: valid, fetchedAt: Date.now() };
      return valid;
    }
  } catch {
    // ignore
  }
  return cachedFutures.list;
}

const etfSnapshotRing = []; // [{ ts, sessionKey, items: Map<symbol, { symbol, name, group, price, changePct, todayAmountYi }> }]

function computeEtfPulse(broadItems, sectorItems, session, windowMinutes = 3, nowTs = Date.now()) {
  const now = nowTs;
  const curSessionKey = sessionKeyFor(new Date(now));
  const allTracked = [...broadItems, ...sectorItems].filter(it => !it.noData && it.price !== null);
  const allEtfs = allTracked.filter(it => it.group !== 'index');

  let cur = null;
  if (curSessionKey) {
    const last = etfSnapshotRing[etfSnapshotRing.length - 1];
    if (!last || last.sessionKey !== curSessionKey || (now - last.ts) >= 10000) {
      const itemsMap = new Map();
      for (const it of allTracked) {
        itemsMap.set(it.symbol, {
          symbol: it.symbol,
          name: it.name,
          group: it.group,
          price: it.price,
          changePct: it.changePct,
          todayAmountYi: it.todayAmountYi
        });
      }
      etfSnapshotRing.push({ ts: now, sessionKey: curSessionKey, items: itemsMap });
      while (etfSnapshotRing.length > 64) etfSnapshotRing.shift();
    }
    const latest = etfSnapshotRing[etfSnapshotRing.length - 1];
    if (latest && latest.sessionKey === curSessionKey) {
      cur = latest;
    }
  }

  let base = null;
  if (cur && curSessionKey) {
    const targetTs = cur.ts - Math.max(1, windowMinutes) * 60 * 1000;
    let bestDiff = Infinity;
    for (const snap of etfSnapshotRing) {
      if (snap === cur) continue;
      if (snap.sessionKey !== curSessionKey) continue;
      if (!isSnapshotBaseValid(cur.ts, snap.ts, windowMinutes)) continue;
      const diff = Math.abs(snap.ts - targetTs);
      if (diff < bestDiff) {
        bestDiff = diff;
        base = snap;
      }
    }
  }

  const windowSec = (cur && base) ? Math.max(0, Math.round((cur.ts - base.ts) / 1000)) : 0;
  const dtMin = Math.max(0.25, windowSec / 60);
  const elapsedMins = Math.max(5, Math.round((session?.elapsedFraction || 0.5) * 240));

  const deltas = [];
  for (const it of allEtfs) {
    const b = base ? base.items.get(it.symbol) : null;
    const deltaPct = b ? Number((it.changePct - b.changePct).toFixed(2)) : 0;
    const deltaAmountYi = b ? Math.max(0, Number((it.todayAmountYi - b.todayAmountYi).toFixed(2))) : 0;
    const avgRate = it.todayAmountYi / elapsedMins;
    const pulseRate = deltaAmountYi / dtMin;
    const surgeRatio = (b && avgRate > 0 && windowSec >= 10) ? Number((pulseRate / avgRate).toFixed(2)) : 1;
    deltas.push({
      symbol: it.symbol,
      name: it.name,
      group: it.group,
      changePct: it.changePct,
      todayAmountYi: it.todayAmountYi,
      deltaPct,
      deltaAmountYi,
      surgeRatio,
      score: deltaPct * Math.min(4, Math.max(0.5, surgeRatio))
    });
  }

  const topEtfInflow = [...deltas]
    .filter(d => d.deltaPct > 0 || d.deltaAmountYi > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 4);

  const topEtfSurge = [...deltas]
    .filter(d => d.deltaAmountYi >= 0.05)
    .sort((a, b) => b.surgeRatio - a.surgeRatio)
    .slice(0, 4);

  const topEtfDayActive = [...deltas]
    .sort((a, b) => Math.abs(b.changePct) - Math.abs(a.changePct))
    .slice(0, 4);

  // Detect 10-minute broad market shock and attribute primary drivers
  let marketShock = null;
  if (session?.isTrading && cur && curSessionKey && etfSnapshotRing.length >= 2) {
    const target10m = cur.ts - 10 * 60 * 1000;
    let base10m = null;
    let diff10m = Infinity;
    for (const snap of etfSnapshotRing) {
      if (snap === cur) continue;
      if (snap.sessionKey !== curSessionKey) continue;
      if (!isSnapshotBaseValid(cur.ts, snap.ts, 10)) continue;
      const d = Math.abs(snap.ts - target10m);
      if (d < diff10m) {
        diff10m = d;
        base10m = snap;
      }
    }
    const sec10m = base10m ? Math.round((cur.ts - base10m.ts) / 1000) : 0;
    if (base10m && sec10m >= 60) {
      const candidates = [
        { symbol: 'sh000001', name: '上证指数', threshold: 0.25 },
        { symbol: 'sz399006', name: '创业板指', threshold: 0.45 },
        { symbol: 'sh000680', name: '科创综指', threshold: 0.45 },
        { symbol: 'sh000016', name: '上证50', threshold: 0.30 },
        { symbol: 'sh000688', name: '科创50', threshold: 0.45 },
        { symbol: 'sh000300', name: '沪深300', threshold: 0.30 }
      ];
      let picked = null;
      for (const c of candidates) {
        const curIt = cur.items.get(c.symbol);
        const baseIt = base10m.items.get(c.symbol);
        if (!curIt || !baseIt) continue;
        const dPct = Number((curIt.changePct - baseIt.changePct).toFixed(2));
        if (Math.abs(dPct) >= c.threshold) {
          const score = Math.abs(dPct) / c.threshold;
          if (!picked || score > picked.score) {
            picked = { ...c, deltaPct: dPct, direction: dPct >= 0 ? 'up' : 'down', score };
          }
        }
      }
      if (picked) {
        const attr10m = getShanghaiIndexAttribution(10);
        const secList = picked.direction === 'down' ? (attr10m?.topImpulseDown || []) : (attr10m?.topImpulseUp || []);
        const sectorDrivers = secList.slice(0, 3).map(s => ({
          name: s.name,
          deltaPct: s.deltaPct,
          deltaContribPct: s.deltaContribPct
        }));
        const etfDrivers = [...cur.items.values()]
          .filter(it => it.group === 'sector_etf' && !/恒生|港股|H股|香港/i.test(it.name || '') && !isNonAShareOrHkEtf(it.name))
          .map(it => {
            const b = base10m.items.get(it.symbol);
            const dPct = b ? Number((it.changePct - b.changePct).toFixed(2)) : 0;
            return { symbol: it.symbol, name: it.name, deltaPct: dPct };
          })
          .filter(x => (picked.direction === 'down' ? x.deltaPct < 0 : x.deltaPct > 0))
          .sort((a, b) => (picked.direction === 'down' ? a.deltaPct - b.deltaPct : b.deltaPct - a.deltaPct))
          .slice(0, 3);
        marketShock = {
          symbol: picked.symbol,
          name: picked.name,
          direction: picked.direction,
          deltaPct: picked.deltaPct,
          windowMin: Math.max(1, Math.round(sec10m / 60)),
          sectorDrivers,
          etfDrivers
        };
      }
    }
  }

  return {
    windowSec,
    topEtfInflow,
    topEtfSurge,
    topEtfDayActive,
    marketShock
  };
}

const ETF_INDEX_CATALOG = [
  // Core A-Share Indices
  { symbol: 'sh000001', name: '上证指数', group: 'index', desc: '沪市综合' },
  { symbol: 'sz399001', name: '深证成指', group: 'index', desc: '深市核心' },
  { symbol: 'sz399006', name: '创业板指', group: 'index', desc: '创业成长' },
  { symbol: 'sh000688', name: '科创50', group: 'index', desc: '硬科技' },
  { symbol: 'sh000680', name: '科创综指', group: 'index', desc: '科创全市场' },
  { symbol: 'sh000300', name: '沪深300', group: 'index', desc: '核心蓝筹' },
  { symbol: 'sh000016', name: '上证50', group: 'index', desc: '超大盘蓝筹' },
  { symbol: 'sh000905', name: '中证500', group: 'index', desc: '中盘成长' },
  { symbol: 'sh000852', name: '中证1000', group: 'index', desc: '小盘活跃' },
  { symbol: 'bj899050', name: '北证50', group: 'index', desc: '北交所' },

  // Largest Broad-Based ETFs
  { symbol: 'sh510300', name: '沪深300ETF', group: 'broad_etf', desc: '华泰柏瑞' },
  { symbol: 'sh510330', name: '沪深300ETF华夏', group: 'broad_etf', desc: '华夏基金' },
  { symbol: 'sh510050', name: '上证50ETF', group: 'broad_etf', desc: '超大盘权重' },
  { symbol: 'sh510500', name: '中证500ETF', group: 'broad_etf', desc: '南方中证500' },
  { symbol: 'sz159915', name: '创业板ETF', group: 'broad_etf', desc: '易方达创业板' },
  { symbol: 'sh588000', name: '科创50ETF', group: 'broad_etf', desc: '华夏科创50' },
  { symbol: 'sh512100', name: '中证1000ETF', group: 'broad_etf', desc: '南方中证1000' },
  { symbol: 'sh510880', name: '红利ETF', group: 'broad_etf', desc: '高股息红利' },

  // Major Sector ETFs
  { symbol: 'sh512480', name: '半导体ETF', group: 'sector_etf', desc: '芯片半导体' },
  { symbol: 'sh512880', name: '证券ETF', group: 'sector_etf', desc: '券商牛市旗手' },
  { symbol: 'sh512800', name: '银行ETF', group: 'sector_etf', desc: '国有大行/股份行' },
  { symbol: 'sh512010', name: '医药ETF', group: 'sector_etf', desc: '医药生物' },
  { symbol: 'sh512690', name: '酒ETF', group: 'sector_etf', desc: '白酒消费' },
  { symbol: 'sh515030', name: '新能源车ETF', group: 'sector_etf', desc: '锂电汽车' },
  { symbol: 'sh515790', name: '光伏ETF', group: 'sector_etf', desc: '光伏产业链' },
  { symbol: 'sh512660', name: '军工ETF', group: 'sector_etf', desc: '国防军工' },
  { symbol: 'sh512400', name: '有色金属ETF', group: 'sector_etf', desc: '工业/稀缺金属' },
  { symbol: 'sh518880', name: '黄金ETF', group: 'sector_etf', desc: '黄金避险' }
];

const prevTurnoverCache = new Map(); // symbol -> { prevDate, prevAmount, latestDate, latestAmount, fetchedAt }
const PREV_CACHE_TTL_MS = 15 * 60 * 1000;

function toEastmoneySecid(symbol) {
  const s = String(symbol || '').toLowerCase();
  const market = s.startsWith('sh') ? '1' : '0';
  return `${market}.${s.slice(2)}`;
}

function estimateIntradayVolumeFraction(elapsedMins) {
  const m = Math.max(0, Math.min(240, elapsedMins));
  // Calibrated A-share intraday cumulative turnover curve (includes ~3.5% call-auction volume at open)
  const knots = [
    [0, 0.035],
    [5, 0.10],
    [15, 0.22],
    [30, 0.32],
    [45, 0.39],
    [60, 0.44],
    [120, 0.62],
    [180, 0.78],
    [210, 0.88],
    [240, 1.0]
  ];
  for (let i = 1; i < knots.length; i++) {
    const [m0, f0] = knots[i - 1];
    const [m1, f1] = knots[i];
    if (m <= m1) {
      return f0 + ((m - m0) / (m1 - m0)) * (f1 - f0);
    }
  }
  return 1;
}

function getTradingSessionProgress(now = new Date(), overrides) {
  const s = getMarketSession(now, overrides);
  const elapsedFraction = !s.isTrading
    ? 1
    : (s.phase === 'lunch' ? 0.62 : estimateIntradayVolumeFraction(s.elapsedMins));
  return {
    isTrading: s.isTrading,
    elapsedFraction,
    hhmm: s.hhmm,
    sessionLabel: s.sessionLabel,
    dateStr: s.dateStr,
    isTradingDay: s.isTradingDay,
    isWeekend: s.isWeekend,
    holidayName: s.holidayName,
    calendarCovered: s.calendarCovered,
    phase: s.phase,
    elapsedMins: s.elapsedMins
  };
}

function formatYmd(raw) {
  const s = String(raw || '').replace(/-/g, '');
  if (s.length !== 8) return String(raw || '');
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
}

async function fetchPrevDayTurnover(symbol) {
  const cached = prevTurnoverCache.get(symbol);
  if (cached && (Date.now() - cached.fetchedAt) < PREV_CACHE_TTL_MS) {
    return cached;
  }

  // 1. Primary: Tencent 5-day minute query (exact RMB amount + historical intraday curve)
  try {
    const qUrl = `https://web.ifzq.gtimg.cn/appstock/app/day/query?code=${encodeURIComponent(symbol)}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000);
    const res = await fetch(qUrl, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0' }
    });
    clearTimeout(timeout);
    if (res.ok) {
      const json = await res.json();
      const days = json?.data?.[symbol]?.data || [];
      if (Array.isArray(days) && days.length >= 2) {
        const parsedDays = days.map(d => {
          const rows = d.data || [];
          const last = rows[rows.length - 1] || '';
          const parts = last.split(' ');
          const totalAmt = Number(parts[3]) || 0;
          const totalVol = Number(parts[2]) || 0;
          const byTime = new Map();
          for (const row of rows) {
            const p = row.split(' ');
            if (p[0] && p[3] !== undefined) {
              byTime.set(p[0], Number(p[3]) || 0);
            }
          }
          return {
            date: formatYmd(d.date),
            totalAmount: totalAmt,
            totalVolume: totalVol,
            isComplete: rows.length >= 200,
            byTime
          };
        }).filter(d => d.totalAmount > 0);

        if (parsedDays.length >= 2) {
          const latest = parsedDays[0];
          const prior = parsedDays[1];
          const completedDays = parsedDays.slice(1).filter(d => d.isComplete && d.totalAmount > 0);
          const curveByTime = new Map();
          if (completedDays.length > 0) {
            const allTimes = new Set();
            for (const cd of completedDays) {
              for (const t of cd.byTime.keys()) allTimes.add(t);
            }
            for (const t of allTimes) {
              let sumFrac = 0;
              let cnt = 0;
              for (const cd of completedDays) {
                const amt = cd.byTime.get(t);
                if (amt > 0) {
                  sumFrac += amt / cd.totalAmount;
                  cnt += 1;
                }
              }
              if (cnt > 0) curveByTime.set(t, sumFrac / cnt);
            }
          }
          const entry = {
            latestDate: latest.date,
            latestAmount: latest.totalAmount,
            latestVolume: latest.totalVolume,
            prevDate: prior.date,
            prevAmount: prior.totalAmount,
            prevVolume: prior.totalVolume,
            prevByTime: prior.isComplete ? prior.byTime : null,
            curveByTime,
            fetchedAt: Date.now()
          };
          prevTurnoverCache.set(symbol, entry);
          return entry;
        }
      }
    }
  } catch {
    // Fallback to Eastmoney below
  }

  // 2. Fallback: Eastmoney daily kline (exact RMB amount in f57)
  const secid = toEastmoneySecid(symbol);
  const url = `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${encodeURIComponent(secid)}&klt=101&fqt=0&lmt=3&end=20500101&fields1=f1&fields2=f51,f56,f57`;
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2500);
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0' }
    });
    clearTimeout(timeout);
    if (res.ok) {
      const json = await res.json();
      const klines = json?.data?.klines || [];
      if (klines.length > 0) {
        const parsed = klines.map(line => {
          const [date, vol, amt] = String(line).split(',');
          return { date, volume: Number(vol) || 0, amount: Number(amt) || 0 };
        });
        const latest = parsed[parsed.length - 1];
        const prior = parsed.length >= 2 ? parsed[parsed.length - 2] : latest;
        const entry = {
          latestDate: latest.date,
          latestAmount: latest.amount,
          latestVolume: latest.volume,
          prevDate: prior.date,
          prevAmount: prior.amount,
          prevVolume: prior.volume,
          fetchedAt: Date.now()
        };
        prevTurnoverCache.set(symbol, entry);
        return entry;
      }
    }
  } catch {
    // Fallback to Sina daily kline below
  }

  // 2. Fallback: Tencent daily kline (volume in lots, exact same unit as Tencent/Sina live q.volume)
  try {
    const tUrl = `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${encodeURIComponent(symbol)},day,,,3,qfq`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000);
    const res = await fetch(tUrl, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0' }
    });
    clearTimeout(timeout);
    if (res.ok) {
      const json = await res.json();
      const sData = json?.data?.[symbol];
      const rows = sData?.day || sData?.qfqday || [];
      if (Array.isArray(rows) && rows.length > 0) {
        const parsed = rows.map(r => {
          const vol = Number(r[5]) || 0;
          const avgP = ((Number(r[1]) || 0) + (Number(r[2]) || 0)) / 2;
          return {
            date: String(r[0] || ''),
            volume: vol,
            amount: vol * 100 * avgP
          };
        });
        const latest = parsed[parsed.length - 1];
        const prior = parsed.length >= 2 ? parsed[parsed.length - 2] : latest;
        const entry = {
          latestDate: latest.date,
          latestAmount: latest.amount,
          latestVolume: latest.volume,
          prevDate: prior.date,
          prevAmount: prior.amount,
          prevVolume: prior.volume,
          volUnit: 'lots',
          isVolumeEstimated: true,
          fetchedAt: Date.now()
        };
        prevTurnoverCache.set(symbol, entry);
        return entry;
      }
    }
  } catch {
    // Fallback to Sina daily kline below
  }

  // 3. Fallback: Sina daily kline (volume in shares)
  try {
    const sUrl = `https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData?symbol=${encodeURIComponent(symbol)}&scale=240&ma=no&datalen=3`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000);
    const res = await fetch(sUrl, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0' }
    });
    clearTimeout(timeout);
    if (res.ok) {
      const rows = await res.json();
      if (Array.isArray(rows) && rows.length > 0) {
        const parsed = rows.map(r => {
          const vol = Number(r.volume) || 0;
          const avgP = ((Number(r.open) || 0) + (Number(r.close) || 0)) / 2;
          return {
            date: String(r.day || ''),
            volume: Math.round(vol / 100),
            amount: vol * avgP
          };
        });
        const latest = parsed[parsed.length - 1];
        const prior = parsed.length >= 2 ? parsed[parsed.length - 2] : latest;
        const entry = {
          latestDate: latest.date,
          latestAmount: latest.amount,
          latestVolume: latest.volume,
          prevDate: prior.date,
          prevAmount: prior.amount,
          prevVolume: prior.volume,
          volUnit: 'lots',
          isVolumeEstimated: true,
          fetchedAt: Date.now()
        };
        prevTurnoverCache.set(symbol, entry);
        return entry;
      }
    }
  } catch {
    // ignore
  }

  return cached || null;
}

function classifyVolumePace(paceRatio) {
  if (paceRatio >= 1.5) return { label: '显著放量', level: 'surge' };
  if (paceRatio >= 1.15) return { label: '温和放量', level: 'expand' };
  if (paceRatio >= 0.85) return { label: '平量', level: 'flat' };
  if (paceRatio >= 0.65) return { label: '温和缩量', level: 'shrink' };
  return { label: '显著缩量', level: 'dry' };
}

function isBondOrMoneyEtf(symbol, name) {
  const code = String(symbol || '').slice(2);
  if (code.startsWith('511')) return true;
  return /短融|国债|政金|城投|可转债|公司债|信用债|货币|日利|添益|现金|存单|理财|基准做市/.test(name || '');
}

function isPureBroadEtf(symbol, name, broadSet) {
  if (broadSet.has(symbol)) return true;
  const n = String(name || '');
  const hasIndustry = /半导体|芯片|医药|医疗|消费|酒|食品|能源|光伏|电池|军工|证券|券商|银行|金融|有色|黄金|传媒|游戏|通信|算力|机器人|软件|互联网|计算机|电子|汽车|化工|煤炭|电力|钢铁|地产|基建|养殖|农牧/.test(n);
  if (hasIndustry) return false;
  return /^(沪深300|上证50|上证180|中证500|中证800|中证1000|中证2000|中证A500|中证A50|中证A100|创业板|科创50|科创100|科创综指|深证100|深证50|双创50|MSCI|红利)/.test(n);
}

function isNonAShareOrHkEtf(name) {
  return /巴西|标普|纳斯达克|纳指|道琼斯|美国|美股|费城|德国|法国|欧洲|印度|沙特|日经|日本|东证|韩国|中韩|中日|中美|中概|跨境|越南|东南亚|亚太|中东|全球|海外|原油|豆粕/.test(name || '');
}

async function fetchSinaTopSectorEtfs(rankBy = 'amount', broadSet = new Set()) {
  const sortField = rankBy === 'changePct' ? 'changepercent' : 'amount';
  const url = `https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeData?page=1&num=100&sort=${sortField}&asc=0&node=etf_hq_fund`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 7000);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://finance.sina.com.cn/' }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const rows = await res.json();
    if (!Array.isArray(rows) || rows.length === 0) return [];

    const picked = [];
    for (const r of rows) {
      const symbol = String(r.symbol || '').toLowerCase();
      const name = String(r.name || '').trim();
      const price = Number(r.trade);
      if (!symbol || !name || !Number.isFinite(price) || price <= 0) continue;
      if (isBondOrMoneyEtf(symbol, name)) continue;
      if (isNonAShareOrHkEtf(name)) continue;
      if (isPureBroadEtf(symbol, name, broadSet)) continue;
      picked.push({
        meta: { symbol, name, group: 'sector_etf', desc: '全市场Top20' },
        quote: {
          symbol,
          price: Number(price.toFixed(3)),
          changePct: Number((Number(r.changepercent) || 0).toFixed(2)),
          amount: Number(r.amount) || 0
        }
      });
      if (picked.length >= 20) break;
    }
    return picked;
  } catch {
    return [];
  } finally {
    clearTimeout(timeout);
  }
}

function buildVolumeRow(meta, q, prevInfo, session, todayStr) {
  if (!q || q.source === 'no_data' || !Number.isFinite(Number(q.price))) {
    return {
      symbol: meta.symbol,
      code: meta.symbol.slice(2),
      name: meta.name,
      group: meta.group,
      desc: meta.desc,
      price: null,
      changePct: null,
      todayAmountYi: null,
      prevAmountYi: null,
      prevDate: '',
      projectedAmountYi: null,
      paceRatio: null,
      rawRatio: null,
      pacePct: null,
      diffYi: null,
      volumeStatus: 'No Data',
      volumeLevel: 'no_data',
      noData: true
    };
  }
  const todayAmount = Number(q.amount) || 0;
  let refPrevAmount = 0;
  let refPrevDate = '';
  if (prevInfo) {
    const usePrior = prevInfo.latestDate === todayStr || !session.isTrading;
    if (prevInfo.isVolumeEstimated && meta.group === 'index' && todayAmount > 0) {
      const refVol = usePrior ? prevInfo.prevVolume : prevInfo.latestVolume;
      const curVol = (Number(q.volume) > 0 ? Number(q.volume) : 0) || (usePrior ? prevInfo.latestVolume : 0);
      refPrevAmount = (curVol > 0 && refVol > 0) ? todayAmount * (refVol / curVol) : todayAmount;
      refPrevDate = usePrior ? prevInfo.prevDate : prevInfo.latestDate;
    } else if (usePrior) {
      refPrevAmount = prevInfo.prevAmount;
      refPrevDate = prevInfo.prevDate;
    } else {
      refPrevAmount = prevInfo.latestAmount;
      refPrevDate = prevInfo.latestDate;
    }
  }
  if (!refPrevAmount && todayAmount > 0) {
    refPrevAmount = todayAmount;
  }

  let effectiveFraction = session.elapsedFraction;
  let prevSameTimeYi = null;
  if (session.isTrading) {
    // Prefer yesterday's exact intraday fraction at the same HHMM (consistent with Eastmoney/Tonghuashun same-time pace)
    if (prevInfo?.prevByTime?.size > 0 && prevInfo.prevAmount > 0) {
      let amt = prevInfo.prevByTime.get(session.hhmm);
      if (!(amt > 0)) {
        let bestT = '';
        for (const t of prevInfo.prevByTime.keys()) {
          if (t <= session.hhmm && t > bestT) bestT = t;
        }
        if (bestT) amt = prevInfo.prevByTime.get(bestT);
      }
      if (amt > 0) {
        prevSameTimeYi = Number((amt / 1e8).toFixed(2));
        effectiveFraction = amt / prevInfo.prevAmount;
      }
    }
    if (prevSameTimeYi === null && prevInfo?.curveByTime?.size > 0) {
      const exactFrac = prevInfo.curveByTime.get(session.hhmm);
      if (exactFrac > 0) {
        effectiveFraction = exactFrac;
      } else {
        let bestT = '';
        for (const t of prevInfo.curveByTime.keys()) {
          if (t <= session.hhmm && t > bestT) bestT = t;
        }
        if (bestT) effectiveFraction = prevInfo.curveByTime.get(bestT);
      }
    }
  }

  const todayYi = Number((todayAmount / 1e8).toFixed(2));
  const prevYi = Number((refPrevAmount / 1e8).toFixed(2));
  const projectedYi = (session.isTrading && prevSameTimeYi !== null && prevYi > prevSameTimeYi)
    ? Number((todayYi + (prevYi - prevSameTimeYi)).toFixed(2))
    : Number((todayYi / Math.max(0.01, effectiveFraction)).toFixed(2));
  const paceRatio = prevYi > 0 ? Number((projectedYi / prevYi).toFixed(2)) : 1;
  const rawRatio = prevYi > 0 ? Number((todayYi / prevYi).toFixed(2)) : 1;
  const pacePct = Number(((paceRatio - 1) * 100).toFixed(1));
  const diffYi = Number((projectedYi - prevYi).toFixed(2));
  const status = classifyVolumePace(paceRatio);

  return {
    symbol: meta.symbol,
    code: meta.symbol.slice(2),
    name: meta.name,
    group: meta.group,
    desc: meta.desc,
    price: q.price,
    changePct: q.changePct,
    todayAmountYi: todayYi,
    prevAmountYi: prevYi,
    prevSameTimeYi,
    prevDate: refPrevDate,
    projectedAmountYi: projectedYi,
    paceRatio,
    rawRatio,
    pacePct,
    diffYi,
    volumeStatus: status.label,
    volumeLevel: status.level
  };
}

async function fetchPrevTurnoversBatched(symbols, batchSize = 5) {
  const results = new Array(symbols.length).fill(null);
  for (let i = 0; i < symbols.length; i += batchSize) {
    const slice = symbols.slice(i, i + batchSize);
    const batchRes = await Promise.all(slice.map(sym => fetchPrevDayTurnover(sym)));
    for (let j = 0; j < batchRes.length; j++) {
      results[i + j] = batchRes[j];
    }
  }
  return results;
}

let cachedBseMetrics = { data: null, fetchedAt: 0 };

async function fetchBseTurnoverMetrics(session) {
  if (cachedBseMetrics.data && (Date.now() - cachedBseMetrics.fetchedAt) < 15000) {
    return cachedBseMetrics.data;
  }
  try {
    const [pages, dayRes] = await Promise.all([
      Promise.all([1, 2, 3].map(p =>
        fetch(`https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeData?page=${p}&num=100&sort=amount&asc=0&node=hs_bjs`, {
          headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://finance.sina.com.cn/' }
        }).then(r => r.ok ? r.json() : []).catch(() => [])
      )),
      fetch('https://web.ifzq.gtimg.cn/appstock/app/day/query?code=bj899050', {
        headers: { 'User-Agent': 'Mozilla/5.0' }
      }).then(r => r.ok ? r.json() : null).catch(() => null)
    ]);

    const allBse = pages.flat();
    const todayAmt = allBse.reduce((s, r) => s + (Number(r.amount) || 0), 0);
    const bjTodayYi = Number((todayAmt / 1e8).toFixed(2));
    if (bjTodayYi <= 0) return cachedBseMetrics.data;

    let bjPrevYi = bjTodayYi;
    let bjPrevSameTimeYi = bjTodayYi;
    const days = dayRes?.data?.bj899050?.data || [];
    if (days.length >= 2) {
      const todayRows = days[0]?.data || [];
      const prevRows = days[1]?.data || [];
      const todayVol = Number(String(todayRows[todayRows.length - 1] || '').split(' ')[2]) || 0;
      const prevTotalVol = Number(String(prevRows[prevRows.length - 1] || '').split(' ')[2]) || 0;
      let prevSameVol = prevTotalVol;
      if (session?.isTrading && prevRows.length > 0) {
        let bestRow = prevRows[0];
        for (const row of prevRows) {
          const t = String(row).split(' ')[0];
          if (t && t <= session.hhmm) bestRow = row;
        }
        prevSameVol = Number(String(bestRow || '').split(' ')[2]) || prevTotalVol;
      }
      if (todayVol > 0 && prevTotalVol > 0) {
        bjPrevYi = Number((bjTodayYi * (prevTotalVol / todayVol)).toFixed(2));
        bjPrevSameTimeYi = Number((bjTodayYi * (prevSameVol / todayVol)).toFixed(2));
      }
    }

    const bjProjectedYi = (session?.isTrading && bjPrevYi > bjPrevSameTimeYi)
      ? Number((bjTodayYi + (bjPrevYi - bjPrevSameTimeYi)).toFixed(2))
      : bjTodayYi;
    const result = { bjTodayYi, bjPrevYi, bjPrevSameTimeYi, bjProjectedYi };
    cachedBseMetrics = { data: result, fetchedAt: Date.now() };
    return result;
  } catch {
    return cachedBseMetrics.data;
  }
}

async function getEtfIndexVolumeMonitor({ fetchLiveQuotesMultiSource, stepSimQuote, sectorRankBy = 'amount' }) {
  const broadCatalog = ETF_INDEX_CATALOG.filter(x => x.group !== 'sector_etf');
  const fallbackSectorCatalog = ETF_INDEX_CATALOG.filter(x => x.group === 'sector_etf');
  const broadSet = new Set(broadCatalog.map(x => x.symbol));

  const session = getTradingSessionProgress();
  const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });

  const [broadLive, broadPrev, dynamicSectors, breadth, limitUpData, indexFutures, bseMetrics] = await Promise.all([
    fetchLiveQuotesMultiSource(broadCatalog.map(x => x.symbol)),
    fetchPrevTurnoversBatched(broadCatalog.map(x => x.symbol), 5),
    fetchSinaTopSectorEtfs(sectorRankBy, broadSet),
    fetchMarketBreadthSnapshot().catch(() => null),
    fetchLimitUpLadder().catch(() => null),
    fetchChinaIndexFutures().catch(() => []),
    fetchBseTurnoverMetrics(session).catch(() => null)
  ]);

  const broadItems = broadCatalog.map((meta, idx) => {
    const q = broadLive.map.get(meta.symbol) || null;
    return buildVolumeRow(meta, q, broadPrev[idx], session, todayStr);
  });

  let sectorItems = [];
  if (dynamicSectors.length > 0) {
    const sectorPrev = await fetchPrevTurnoversBatched(dynamicSectors.map(s => s.meta.symbol), 5);
    sectorItems = dynamicSectors.map((s, idx) => buildVolumeRow(s.meta, s.quote, sectorPrev[idx], session, todayStr));
  } else {
    const [secLive, secPrev] = await Promise.all([
      fetchLiveQuotesMultiSource(fallbackSectorCatalog.map(x => x.symbol)),
      fetchPrevTurnoversBatched(fallbackSectorCatalog.map(x => x.symbol), 5)
    ]);
    sectorItems = fallbackSectorCatalog.map((meta, idx) => {
      const q = secLive.map.get(meta.symbol) || null;
      return buildVolumeRow(meta, q, secPrev[idx], session, todayStr);
    });
  }

  const shIdx = broadItems.find(x => x.symbol === 'sh000001');
  const szIdx = broadItems.find(x => x.symbol === 'sz399001');
  let marketTotal = null;
  if (shIdx && szIdx && !shIdx.noData && !szIdx.noData) {
    const bjTodayYi = bseMetrics?.bjTodayYi || 0;
    const bjPrevYi = bseMetrics?.bjPrevYi || 0;
    const bjPrevSameYi = bseMetrics?.bjPrevSameTimeYi || 0;
    const bjProjectedYi = bseMetrics?.bjProjectedYi || 0;

    const todayTotalYi = Number((shIdx.todayAmountYi + szIdx.todayAmountYi + bjTodayYi).toFixed(2));
    const prevTotalYi = Number((shIdx.prevAmountYi + szIdx.prevAmountYi + bjPrevYi).toFixed(2));
    const projectedTotalYi = Number((shIdx.projectedAmountYi + szIdx.projectedAmountYi + bjProjectedYi).toFixed(2));
    const paceRatio = prevTotalYi > 0 ? Number((projectedTotalYi / prevTotalYi).toFixed(2)) : 1;
    const pacePct = Number(((paceRatio - 1) * 100).toFixed(1));
    const diffYi = Number((projectedTotalYi - prevTotalYi).toFixed(2));
    const status = classifyVolumePace(paceRatio);
    const sameTimePrevYi = (shIdx.prevSameTimeYi > 0 && szIdx.prevSameTimeYi > 0)
      ? Number((shIdx.prevSameTimeYi + szIdx.prevSameTimeYi + bjPrevSameYi).toFixed(2))
      : null;
    const sameTimeDiffYi = sameTimePrevYi !== null
      ? Number((todayTotalYi - sameTimePrevYi).toFixed(2))
      : null;
    marketTotal = {
      shTodayYi: shIdx.todayAmountYi,
      szTodayYi: szIdx.todayAmountYi,
      bjTodayYi,
      todayTotalYi,
      prevTotalYi,
      prevSameTimeYi: sameTimePrevYi,
      sameTimeDiffYi,
      prevDate: shIdx.prevDate || szIdx.prevDate || '',
      projectedTotalYi,
      paceRatio,
      pacePct,
      diffYi,
      volumeStatus: status.label,
      volumeLevel: status.level,
      breadth: breadth || null
    };
  }

  const shAttribution = getShanghaiIndexAttribution(3);
  const sectorAnomalies = getSectorAnomalies(5, 0.55);
  const etfPulse = computeEtfPulse(broadItems, sectorItems, session, 3);

  const spotMap = new Map(broadItems.map(x => [x.symbol, x]));
  const enrichedFutures = (indexFutures || []).map(f => {
    const spot = spotMap.get(f.spotSymbol);
    const spotPrice = Number(spot?.price) || 0;
    const basis = spotPrice > 0 ? Number((f.price - spotPrice).toFixed(2)) : null;
    const basisPct = spotPrice > 0 ? Number(((basis / spotPrice) * 100).toFixed(2)) : null;
    return { ...f, spotPrice, basis, basisPct };
  });

  const futuresWithPulse = recordAndComputeFuturesPulse(enrichedFutures, todayStr, session);
  const futuresWithSparks = await Promise.all(futuresWithPulse.map(async f => {
    try {
      const intra = await getFuturesIntraday(f.code);
      const pts = intra?.points || [];
      return { ...f, sparkPrices: pts.map(p => p.price) };
    } catch {
      return { ...f, sparkPrices: [] };
    }
  }));

  return {
    source: broadLive.source,
    sectorSource: dynamicSectors.length > 0 ? 'sina_etf_top20' : broadLive.source,
    sectorRankBy,
    session,
    marketTotal,
    pulse: {
      shAttribution,
      sectorAnomalies,
      ...etfPulse
    },
    limitUpSummary: limitUpData?.summary || null,
    indexFutures: futuresWithSparks,
    updatedAt: new Date().toISOString(),
    items: [...broadItems, ...sectorItems]
  };
}

const futuresIntradayMap = new Map(); // code -> { date, points: [{ ts, t, price, spotPrice, basis, changePct }] }
const futuresWebhookCooldown = new Map();

function recordAndComputeFuturesPulse(enrichedFutures, todayStr, session, nowTs = Date.now()) {
  const now = nowTs;
  const curSessionKey = sessionKeyFor(new Date(now));
  const hhmm = new Date(now).toLocaleTimeString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' }).slice(0, 5);
  return enrichedFutures.map(f => {
    let rec = futuresIntradayMap.get(f.code);
    if (!rec || rec.date !== todayStr || (rec.prevSettle && rec.prevSettle !== f.prevSettle)) {
      rec = { date: todayStr, prevSettle: f.prevSettle, points: [] };
      futuresIntradayMap.set(f.code, rec);
    }
    if (curSessionKey) {
      const last = rec.points[rec.points.length - 1];
      if (!last || last.sessionKey !== curSessionKey || (now - last.ts) >= 10000) {
        rec.points.push({
          ts: now,
          sessionKey: curSessionKey,
          t: hhmm,
          price: f.price,
          spotPrice: f.spotPrice,
          basis: f.basis,
          prevSettle: f.prevSettle,
          changePct: f.changePct
        });
        if (rec.points.length > 1500) rec.points.shift();
      }
    }

    if (!session?.isTrading || !curSessionKey) {
      return { ...f, delta5mPct: null, windowSec5m: 0 };
    }

    // Find baseline ~5 minutes ago (at least 45s ago) within same continuous trading session & max age
    let base5m = null;
    const targetTs = now - 5 * 60 * 1000;
    let bestDiff = Infinity;
    for (const pt of rec.points) {
      if (now - pt.ts < 45000) continue;
      if (pt.prevSettle && pt.prevSettle !== f.prevSettle) continue;
      if (pt.sessionKey !== curSessionKey) continue;
      if (!isSnapshotBaseValid(now, pt.ts, 5)) continue;
      const diff = Math.abs(pt.ts - targetTs);
      if (diff < bestDiff) {
        bestDiff = diff;
        base5m = pt;
      }
    }
    const delta5mPct = base5m ? Number((f.changePct - base5m.changePct).toFixed(2)) : null;
    const windowSec5m = base5m ? Math.round((now - base5m.ts) / 1000) : 0;

    if (delta5mPct !== null && Math.abs(delta5mPct) >= 0.4) {
      const lastSent = futuresWebhookCooldown.get(f.code) || 0;
      if (now - lastSent >= 20 * 60 * 1000) {
        futuresWebhookCooldown.set(f.code, now);
        notifyFuturesWebhook(f, delta5mPct, windowSec5m).catch(() => {});
      }
    }

    return { ...f, delta5mPct, windowSec5m };
  });
}

async function notifyFuturesWebhook(f, delta5mPct, windowSec) {
  const fs = require('fs');
  const path = require('path');
  const cfgPath = path.join(__dirname, 'data', 'digest-config.json');
  if (!fs.existsSync(cfgPath)) return;
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const url = String(cfg?.webhookUrl || '').trim();
  if (!url) return;
  const dir = delta5mPct >= 0 ? '📈 急拉' : '📉 急跌';
  const text = `⚡ **期指短时脉冲预警 · ${f.name} (${f.code}) ${dir}**\n- 近 ${Math.max(1, Math.round(windowSec / 60))} 分钟波动: ${delta5mPct >= 0 ? '+' : ''}${delta5mPct}%\n- 最新价: ${f.price} (日内 ${f.changePct >= 0 ? '+' : ''}${f.changePct}%)\n- 基差: ${f.basis !== null ? f.basis : '--'}`;
  const type = cfg.webhookType;
  let payload = { text };
  if (type === 'wecom' || url.includes('qyapi.weixin.qq.com')) payload = { msgtype: 'markdown', markdown: { content: text } };
  else if (type === 'dingtalk' || url.includes('oapi.dingtalk.com')) payload = { msgtype: 'markdown', markdown: { title: `期指脉冲: ${f.name}`, text } };
  else if (type === 'feishu' || url.includes('open.feishu.cn')) payload = { msg_type: 'text', content: { text } };
  await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
}

const futuresIntradayCache = new Map();

async function getFuturesIntraday(code) {
  const clean = String(code || '').trim().toUpperCase();
  const cached = futuresIntradayCache.get(clean);
  if (cached && (Date.now() - cached.fetchedAt) < 20000) {
    return cached.data;
  }
  const rec = futuresIntradayMap.get(clean);
  const futuresList = cachedFutures.list.length > 0 ? cachedFutures.list : await fetchChinaIndexFutures().catch(() => []);
  const meta = futuresList.find(f => f.code === clean);
  const contract = meta?.contract || clean;
  const spotSymbol = meta?.spotSymbol || '';
  const prevSettle = meta?.prevSettle || 0;

  try {
    const [futRes, spotRes] = await Promise.all([
      fetch(`https://stock2.finance.sina.com.cn/futures/api/jsonp.php/=/InnerFuturesNewService.getFewMinLine?symbol=${encodeURIComponent(contract)}&type=5`, {
        headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://finance.sina.com.cn/' }
      }).then(r => r.ok ? r.text() : ''),
      spotSymbol
        ? fetch(`https://web.ifzq.gtimg.cn/appstock/app/minute/query?code=${encodeURIComponent(spotSymbol)}`, {
            headers: { 'User-Agent': 'Mozilla/5.0' }
          }).then(r => r.ok ? r.json() : null).catch(() => null)
        : Promise.resolve(null)
    ]);

    const match = futRes.match(/=\(([\s\S]*?)\);?\s*$/);
    if (match) {
      const bars = JSON.parse(match[1]);
      if (Array.isArray(bars) && bars.length > 0) {
        const latestDate = String(bars[bars.length - 1].d || '').slice(0, 10);
        const todayBars = bars.filter(b => String(b.d || '').startsWith(latestDate));

        const spotMap = new Map();
        const spotRows = spotRes?.data?.[spotSymbol]?.data?.data || [];
        for (const row of spotRows) {
          const [hhmm, pStr] = String(row).split(' ');
          if (hhmm && pStr) {
            spotMap.set(`${hhmm.slice(0, 2)}:${hhmm.slice(2, 4)}`, Number(pStr));
          }
        }

        const points = todayBars.map(b => {
          const dt = String(b.d || '');
          const hhmm = dt.slice(11, 16);
          const price = Number(b.c) || 0;
          const spotPrice = spotMap.get(hhmm) || null;
          const basis = (spotPrice && price > 0) ? Number((price - spotPrice).toFixed(2)) : null;
          const changePct = prevSettle > 0 ? Number((((price - prevSettle) / prevSettle) * 100).toFixed(2)) : 0;
          return { t: hhmm, price, spotPrice, basis, changePct };
        }).filter(p => p.price > 0);

        if (points.length >= 2) {
          const payload = { code: clean, contract, date: latestDate, source: 'sina_5m', points };
          futuresIntradayCache.set(clean, { data: payload, fetchedAt: Date.now() });
          return payload;
        }
      }
    }
  } catch {
    // Fallback to in-memory ring below
  }

  return {
    code: clean,
    contract,
    date: rec?.date || '',
    source: 'memory',
    points: rec?.points || []
  };
}

module.exports = {
  getEtfIndexVolumeMonitor,
  getFuturesIntraday,
  getTradingSessionProgress
};
