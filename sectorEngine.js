const fs = require('fs');
const path = require('path');
const { getBoardInfo, normalizeSymbol, STOCK_MAP } = require('./aShareCatalog');
const { readDatasourceConfig, fetchJsonWithTimeout, validateServiceUrl, getTdxAuthHeaders } = require('./dataSourceBridge');
const { SHENWAN_L2_SECTORS } = require('./shenwanCatalog');
const { sessionKeyFor, isSnapshotBaseValid } = require('./tradingCalendar');

const SHENWAN_MAPPING_FILE = path.join(__dirname, 'data', 'shenwan-mapping.json');
let cachedShenwanMapping = null;
let cachedStockSectorMap = null;
let cachedTencentQuotes = { map: null, fetchedAt: 0 };

function loadShenwanSectors() {
  if (cachedShenwanMapping) return cachedShenwanMapping;
  try {
    if (fs.existsSync(SHENWAN_MAPPING_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(SHENWAN_MAPPING_FILE, 'utf8'));
      if (Array.isArray(parsed?.sectors) && parsed.sectors.length > 0) {
        cachedShenwanMapping = parsed.sectors;
        return cachedShenwanMapping;
      }
    }
  } catch {
    // Fallback to built-in catalog
  }
  return SHENWAN_L2_SECTORS;
}

function getStockSectorMap() {
  if (cachedStockSectorMap) return cachedStockSectorMap;
  const sectors = loadShenwanSectors();
  const map = new Map();
  for (const sec of sectors) {
    if (!sec || !sec.name || !Array.isArray(sec.stocks)) continue;
    const meta = {
      sectorCode: sec.code || null,
      sectorName: sec.name,
      parentGroup: sec.parentGroup || inferParentGroup(sec.code, sec.name) || '其他'
    };
    for (const rawSym of sec.stocks) {
      const symStr = typeof rawSym === 'string' ? rawSym : (rawSym?.symbol || rawSym?.code);
      const sym = normalizeSymbol(symStr);
      if (sym && !map.has(sym)) {
        map.set(sym, meta);
      }
    }
  }
  cachedStockSectorMap = map;
  return map;
}

function resolveStockSector(symbol) {
  const sym = normalizeSymbol(symbol);
  if (!sym) return null;
  return getStockSectorMap().get(sym) || null;
}

const EM_HEADERS = {
  'User-Agent': 'Mozilla/5.0',
  Referer: 'https://quote.eastmoney.com/'
};

const SECTOR_FALLBACK_MEMBERS = {
  BK1036: ['sh688981', 'sh688256', 'sh688041', 'sz002371', 'sh688012', 'sh603501', 'sh688820'],
  BK0486: ['sz002475', 'sh601138', 'sz002415', 'sz000725', 'sz300308'],
  BK0737: ['sz002230', 'sz300059', 'bj830799'],
  BK0451: ['sh600900', 'sh601088'],
  BK0475: ['sh600036', 'sh601398', 'sz000001', 'sh600000', 'sh601988', 'sh601288'],
  BK1033: ['sz300750', 'sz002460', 'sz300274'],
  BK0428: ['sh600030', 'sz300059'],
  BK0465: ['sh600276', 'sz300760', 'sh603259'],
  BK0477: ['sh600519', 'sz000858', 'sh600887'],
  BK0457: ['sz002594', 'sz000333', 'sz000651'],
  BK1031: ['sh601012', 'sh600438', 'sz300274'],
  BK0451_R: ['sz000002', 'sh601668']
};

const BUILTIN_SECTORS_FALLBACK = [
  { code: 'BK1036', name: '半导体', changePct: 2.84, marketCapYi: 42800, turnoverPct: 3.9, leaderName: '中芯国际', leaderPct: 5.42 },
  { code: 'BK0486', name: '消费电子', changePct: 1.92, marketCapYi: 31500, turnoverPct: 3.2, leaderName: '立讯精密', leaderPct: 4.18 },
  { code: 'BK0737', name: '软件开发', changePct: 1.65, marketCapYi: 24900, turnoverPct: 4.1, leaderName: '金山办公', leaderPct: 3.85 },
  { code: 'BK0451', name: '电力行业', changePct: 1.12, marketCapYi: 38600, turnoverPct: 1.3, leaderName: '长江电力', leaderPct: 2.15 },
  { code: 'BK0475', name: '银行', changePct: 0.74, marketCapYi: 112000, turnoverPct: 0.6, leaderName: '招商银行', leaderPct: 1.48 },
  { code: 'BK1033', name: '电池', changePct: 0.45, marketCapYi: 29800, turnoverPct: 2.5, leaderName: '宁德时代', leaderPct: 1.95 },
  { code: 'BK0428', name: '证券', changePct: -0.32, marketCapYi: 33400, turnoverPct: 2.2, leaderName: '中信证券', leaderPct: 0.85 },
  { code: 'BK0465', name: '医药制造', changePct: -0.68, marketCapYi: 39200, turnoverPct: 1.8, leaderName: '恒瑞医药', leaderPct: 1.24 },
  { code: 'BK0477', name: '酿酒行业', changePct: -1.15, marketCapYi: 45100, turnoverPct: 1.4, leaderName: '贵州茅台', leaderPct: -0.62 },
  { code: 'BK0457', name: '汽车整车', changePct: -1.48, marketCapYi: 26700, turnoverPct: 2.6, leaderName: '比亚迪', leaderPct: -1.12 },
  { code: 'BK1031', name: '光伏设备', changePct: -1.89, marketCapYi: 18400, turnoverPct: 2.9, leaderName: '隆基绿能', leaderPct: -2.05 },
  { code: 'BK0451_R', name: '房地产开发', changePct: -2.35, marketCapYi: 14200, turnoverPct: 2.1, leaderName: '万科A', leaderPct: -2.41 }
];

let cachedHeatmap = null;

const SINA_SECTOR_META = {
  new_jrhy: { parent: '大金融', refCapYi: 155000 },
  new_fdc: { parent: '大金融', refCapYi: 16000 },
  new_dzxx: { parent: '电子信息', refCapYi: 68000 },
  new_dzqj: { parent: '电子信息', refCapYi: 58000 },
  new_yqyb: { parent: '电子信息', refCapYi: 15000 },
  new_cmyl: { parent: '传媒通信', refCapYi: 18000 },
  new_swzz: { parent: '医药生物', refCapYi: 46000 },
  new_ylqx: { parent: '医药生物', refCapYi: 18000 },
  new_syhy: { parent: '能源资源', refCapYi: 42000 },
  new_mthy: { parent: '能源资源', refCapYi: 24000 },
  new_ysjs: { parent: '能源资源', refCapYi: 34000 },
  new_gthy: { parent: '能源资源', refCapYi: 14000 },
  new_ljhy: { parent: '食品饮料', refCapYi: 42000 },
  new_sphy: { parent: '食品饮料', refCapYi: 16000 },
  new_dlhy: { parent: '公用交运', refCapYi: 34000 },
  new_jtys: { parent: '公用交运', refCapYi: 28000 },
  new_glql: { parent: '公用交运', refCapYi: 6500 },
  new_gsgq: { parent: '公用交运', refCapYi: 7500 },
  new_hbhy: { parent: '公用交运', refCapYi: 7000 },
  new_fdsb: { parent: '电力设备', refCapYi: 26000 },
  new_dqhy: { parent: '电力设备', refCapYi: 24000 },
  new_jxhy: { parent: '机械军工', refCapYi: 38000 },
  new_fjzz: { parent: '机械军工', refCapYi: 14000 },
  new_cbzz: { parent: '机械军工', refCapYi: 8500 },
  new_fzjx: { parent: '机械军工', refCapYi: 3000 },
  new_qczz: { parent: '汽车交通', refCapYi: 38000 },
  new_mtc: { parent: '汽车交通', refCapYi: 4500 },
  new_hghy: { parent: '基础化工', refCapYi: 32000 },
  new_nyhf: { parent: '基础化工', refCapYi: 11000 },
  new_hqhy: { parent: '基础化工', refCapYi: 7500 },
  new_slzp: { parent: '基础化工', refCapYi: 6500 },
  new_jdhy: { parent: '消费制造', refCapYi: 22000 },
  new_sybh: { parent: '消费制造', refCapYi: 14000 },
  new_jdly: { parent: '消费制造', refCapYi: 8500 },
  new_nlmy: { parent: '消费制造', refCapYi: 16000 },
  new_fzhy: { parent: '消费制造', refCapYi: 7500 },
  new_fzxl: { parent: '消费制造', refCapYi: 6500 },
  new_jjhy: { parent: '消费制造', refCapYi: 4500 },
  new_zzhy: { parent: '消费制造', refCapYi: 6000 },
  new_ysbz: { parent: '消费制造', refCapYi: 5000 },
  new_jzjc: { parent: '建筑建材', refCapYi: 19000 },
  new_snhy: { parent: '建筑建材', refCapYi: 6500 },
  new_blhy: { parent: '建筑建材', refCapYi: 5500 },
  new_tchy: { parent: '建筑建材', refCapYi: 3000 }
};

function inferParentGroup(code, name) {
  if (SINA_SECTOR_META[code]) return SINA_SECTOR_META[code].parent;
  const n = String(name || '');
  if (/电子|半导体|芯片|元件|光学/.test(n)) return '电子';
  if (/银行|证券|保险|金融|多元/.test(n)) return '大金融';
  if (/医药|生物|医疗|中药|制药/.test(n)) return '医药生物';
  if (/电池|光伏|电网|风电|电机|电源|发电/.test(n)) return '电力设备';
  if (/机械|自动化|轨交|仪器/.test(n)) return '机械设备';
  if (/软件|计算机|IT服务/.test(n)) return '计算机';
  if (/通信/.test(n)) return '通信';
  if (/石油|油气|煤炭|有色|金属|钢铁/.test(n)) return '能源资源';
  if (/白酒|饮料|食品|酿酒/.test(n)) return '食品饮料';
  if (/汽车|乘用车|商用车|摩托/.test(n)) return '汽车';
  if (/化工|化学|化肥|塑料|化纤/.test(n)) return '基础化工';
  if (/电力|燃气|航运|铁路|物流|航空|交通|环保|水/.test(n)) return '公用交运';
  if (/军工|航天|航海|飞机|船舶/.test(n)) return '国防军工';
  if (/建筑|建材|水泥|玻璃|地产/.test(n)) return '建筑地产';
  if (/家电|零售|百货|旅游|农业|养殖|纺织|服装|家居|造纸|传媒|游戏|出版/.test(n)) return '消费传媒';
  return '其他行业';
}

function buildSectorGroups(sectors) {
  const groupMap = new Map();
  for (const s of sectors) {
    const parent = s.parentGroup || inferParentGroup(s.code, s.name);
    if (!groupMap.has(parent)) {
      groupMap.set(parent, { name: parent, totalCapYi: 0, weightedPctSum: 0, children: [] });
    }
    const g = groupMap.get(parent);
    const w = Math.max(10, Number(s.marketCapYi) || 100);
    g.totalCapYi += w;
    g.weightedPctSum += (Number(s.changePct) || 0) * w;
    g.children.push({ ...s, parentGroup: parent });
  }
  return [...groupMap.values()]
    .map(g => ({
      name: g.name,
      marketCapYi: Number(g.totalCapYi.toFixed(1)),
      changePct: Number((g.weightedPctSum / (g.totalCapYi || 1)).toFixed(2)),
      children: g.children.sort((a, b) => (b.marketCapYi || 0) - (a.marketCapYi || 0))
    }))
    .sort((a, b) => b.marketCapYi - a.marketCapYi);
}

/**
 * Fetch industry sector heatmap from Eastmoney direct API, Sina industry fallback, Python TDX, or simulation.
 */
async function fetchTencentQuoteMap(symbols) {
  const unique = [...new Set(symbols.map(s => String(s || '').toLowerCase()).filter(Boolean))];
  const map = new Map();
  const chunkSize = 150;
  const chunks = [];
  for (let i = 0; i < unique.length; i += chunkSize) {
    chunks.push(unique.slice(i, i + chunkSize));
  }

  const concurrency = 8;
  for (let c = 0; c < chunks.length; c += concurrency) {
    const batch = chunks.slice(c, c + concurrency);
    await Promise.all(batch.map(async chunk => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      try {
        const res = await fetch(`https://qt.gtimg.cn/q=${chunk.join(',')}`, {
          signal: controller.signal,
          headers: { 'User-Agent': 'Mozilla/5.0' }
        });
        if (!res.ok) return;
        const buf = await res.arrayBuffer();
        const text = new TextDecoder('gbk').decode(buf);
        for (const line of text.split('\n')) {
          const eq = line.indexOf('=');
          if (eq === -1) continue;
          const sym = line.slice(2, eq).trim().toLowerCase();
          const body = line.slice(eq + 1).replace(/^"|"[\s;]*$/g, '');
          const f = body.split('~');
          const price = Number(f[3]);
          if (!sym || !Number.isFinite(price) || price <= 0) continue;
          const changePct = Number(f[32]) || 0;
          const mktCapYi = Number(f[45]) || 0;
          const floatCapYi = Number(f[44]) || mktCapYi;
          const turnoverPct = Number(f[38]) || 0;
          const amountYi = Number(((Number(f[37]) || 0) / 1e4).toFixed(2));
          map.set(sym, {
            symbol: sym,
            code: f[2] || sym.slice(2),
            name: f[1] || sym,
            price: Number(price.toFixed(2)),
            changePct: Number(changePct.toFixed(2)),
            mktCapYi: mktCapYi > 0 ? mktCapYi : 50,
            floatCapYi: floatCapYi > 0 ? Number(floatCapYi.toFixed(1)) : null,
            turnoverPct: Number(turnoverPct.toFixed(2)),
            amountYi
          });
        }
      } catch {
        // continue next chunk
      } finally {
        clearTimeout(timeout);
      }
    }));
  }
  return map;
}

async function fetchShenwanTencentHeatmap(minCap = 0) {
  const swSectors = loadShenwanSectors();
  const allSyms = [];
  for (const s of swSectors) {
    for (const st of s.stocks) {
      allSyms.push(typeof st === 'string' ? st : st.symbol);
    }
  }

  let quoteMap = cachedTencentQuotes.map;
  if (!quoteMap || (Date.now() - cachedTencentQuotes.fetchedAt) >= 10000) {
    quoteMap = await fetchTencentQuoteMap(allSyms);
    if (quoteMap.size >= 100) {
      cachedTencentQuotes = { map: quoteMap, fetchedAt: Date.now() };
    }
  }
  if (!quoteMap || quoteMap.size < 30) return null;

  const sectors = swSectors.map(sec => {
    let wSum = 0;
    let capSum = 0;
    let leader = null;
    for (const st of sec.stocks) {
      const sym = typeof st === 'string' ? st : st.symbol;
      const q = quoteMap.get(sym);
      if (!q) continue;
      const w = q.mktCapYi || 50;
      wSum += q.changePct * w;
      capSum += w;
      if (!leader || q.changePct > leader.changePct) leader = q;
    }
    const changePct = capSum > 0 ? Number((wSum / capSum).toFixed(2)) : 0;
    const marketCapYi = Number((capSum > 0 ? capSum : (sec.refCapYi || 100)).toFixed(1));
    return {
      code: sec.code,
      name: sec.name,
      parentGroup: sec.parentGroup,
      changePct,
      marketCapYi,
      turnoverPct: null,
      leaderName: leader?.name || '',
      leaderPct: leader ? leader.changePct : null
    };
  }).filter(s => minCap <= 0 || s.marketCapYi >= minCap);

  if (sectors.length === 0) return null;
  const sorted = [...sectors].sort((a, b) => b.marketCapYi - a.marketCapYi);
  cachedHeatmap = {
    source: 'shenwan_tencent',
    updatedAt: new Date().toISOString(),
    totalCount: sorted.length,
    sectors: sorted,
    groups: buildSectorGroups(sorted)
  };
  return cachedHeatmap;
}

async function fetchSectorHeatmap(minCapYi = 0) {
  const cfg = readDatasourceConfig();
  const minCap = Math.max(0, Number(minCapYi) || 0);

  // 1. Primary: Futu-aligned Shenwan L1/L2 market-cap-weighted aggregation via Tencent live quotes
  try {
    const sw = await fetchShenwanTencentHeatmap(minCap);
    if (sw) return sw;
  } catch {
    // Fallback below
  }

  if (cfg.preferPythonServices && cfg.tdxSectorUrl) {
    const tdxCheck = validateServiceUrl(cfg.tdxSectorUrl, 'tdxSectorUrl');
    if (tdxCheck.ok && tdxCheck.url) {
      try {
        const tdx = await fetchJsonWithTimeout(`${tdxCheck.url}/api/sector_data`, {
          headers: getTdxAuthHeaders(),
          redirect: 'error'
        }, 2500);
        if (Array.isArray(tdx.sectors) && tdx.sectors.length > 0) {
          const sectors = tdx.sectors.map((s, idx) => ({
            code: `TDX${idx}`,
            name: s.name,
            changePct: Number((Number(s.value) || 0).toFixed(2)),
            marketCapYi: null,
            turnoverPct: null,
            leaderName: '',
            leaderPct: null
          }));
          return {
            source: 'python_tdx',
            updatedAt: new Date().toISOString(),
            totalCount: sectors.length,
            sectors: sectors.slice(0, 36)
          };
        }
      } catch {
        // Fallback to Eastmoney direct
      }
    }
  }

  try {
    const url = 'https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=100&po=1&np=1&ut=bd1d9ddb04089700cf9c27f6f7426281&fltt=2&invt=2&fid=f20&fs=m:90+t:2+f:!50&fields=f2,f3,f8,f12,f14,f20,f128,f136';
    const json = await fetchJsonWithTimeout(url, { headers: EM_HEADERS }, 3800);
    const diff = json?.data?.diff || [];
    if (diff.length > 0) {
      const allSectors = diff.map(r => {
        const code = String(r.f12 || '');
        const name = String(r.f14 || '');
        return {
          code,
          name,
          parentGroup: inferParentGroup(code, name),
          changePct: Number((Number(r.f3) || 0).toFixed(2)),
          marketCapYi: r.f20 ? Number((Number(r.f20) / 1e8).toFixed(1)) : null,
          turnoverPct: r.f8 !== undefined ? Number((Number(r.f8) || 0).toFixed(2)) : null,
          leaderName: r.f128 || '',
          leaderPct: r.f136 !== undefined ? Number((Number(r.f136) || 0).toFixed(2)) : null
        };
      });

      const filtered = minCap > 0
        ? allSectors.filter(s => (s.marketCapYi || 0) >= minCap)
        : allSectors;

      // Sort by market cap descending (Futu-style treemap) so both rising and declining major sectors appear
      const picked = [...filtered]
        .sort((a, b) => (b.marketCapYi || 0) - (a.marketCapYi || 0))
        .slice(0, 50);

      cachedHeatmap = {
        source: 'eastmoney',
        updatedAt: new Date().toISOString(),
        totalCount: json?.data?.total || filtered.length,
        sectors: picked,
        groups: buildSectorGroups(picked)
      };
      return cachedHeatmap;
    }
  } catch {
    // Try Python TDX fallback if Eastmoney direct failed
  }

  try {
    const sinaRes = await fetch('https://vip.stock.finance.sina.com.cn/q/view/newSinaHy.php', {
      headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://finance.sina.com.cn/' }
    });
    if (sinaRes.ok) {
      const buf = await sinaRes.arrayBuffer();
      const text = new TextDecoder('gbk').decode(buf);
      const eqIdx = text.indexOf('{');
      if (eqIdx !== -1) {
        const obj = JSON.parse(text.slice(eqIdx).replace(/;?\s*$/, ''));
        const allSectors = Object.values(obj).map(line => {
          const p = String(line).split(',');
          const code = String(p[0] || '');
          const name = String(p[1] || '');
          const meta = SINA_SECTOR_META[code];
          if (!meta) return null;
          const amtYi = Number(((Number(p[7]) || 0) / 1e8).toFixed(1));
          return {
            code,
            name,
            parentGroup: meta.parent,
            changePct: Number((Number(p[5]) || 0).toFixed(2)),
            marketCapYi: meta.refCapYi,
            amountYi: amtYi,
            turnoverPct: null,
            leaderName: String(p[12] || ''),
            leaderPct: p[9] !== undefined ? Number((Number(p[9]) || 0).toFixed(2)) : null
          };
        }).filter(Boolean);

        const filtered = minCap > 0
          ? allSectors.filter(s => (s.marketCapYi || 0) >= minCap)
          : allSectors;

        if (filtered.length > 0) {
          const picked = [...filtered]
            .sort((a, b) => (b.marketCapYi || 0) - (a.marketCapYi || 0))
            .slice(0, 50);
          cachedHeatmap = {
            source: 'sina',
            updatedAt: new Date().toISOString(),
            totalCount: filtered.length,
            sectors: picked,
            groups: buildSectorGroups(picked)
          };
          return cachedHeatmap;
        }
      }
    }
  } catch {
    // Try Python TDX or cached fallback below
  }

  if (cfg.tdxSectorUrl) {
    const tdxCheck = validateServiceUrl(cfg.tdxSectorUrl, 'tdxSectorUrl');
    if (tdxCheck.ok && tdxCheck.url) {
      try {
        const tdx = await fetchJsonWithTimeout(`${tdxCheck.url}/api/sector_data`, {
          headers: getTdxAuthHeaders(),
          redirect: 'error'
        }, 2500);
        if (Array.isArray(tdx.sectors) && tdx.sectors.length > 0) {
          const sectors = tdx.sectors.slice(0, 32).map((s, idx) => ({
            code: `TDX${idx}`,
            name: s.name,
            changePct: Number((Number(s.value) || 0).toFixed(2)),
            marketCapYi: null,
            turnoverPct: null,
            leaderName: '',
            leaderPct: null
          }));
          return {
            source: 'python_tdx',
            updatedAt: new Date().toISOString(),
            totalCount: sectors.length,
            sectors
          };
        }
      } catch {
        // ignore
      }
    }
  }

  if (cachedHeatmap) return { ...cachedHeatmap, source: `${cachedHeatmap.source}_cached` };

  return {
    source: 'no_data',
    updatedAt: new Date().toISOString(),
    totalCount: 0,
    sectors: [],
    groups: []
  };
}

/**
 * Fetch intraday points for an Eastmoney sector board (e.g., BK1036).
 */
async function fetchSectorIntraday(sectorCode) {
  const cleanCode = String(sectorCode || '').trim();
  let swName = '';
  if (/^SW_/i.test(cleanCode)) {
    const swSectors = loadShenwanSectors();
    const sec = swSectors.find(s => s.code.toUpperCase() === cleanCode.toUpperCase());
    if (sec) {
      swName = sec.name;
      try {
        const qMap = cachedTencentQuotes.map;
        const candidates = [...sec.stocks]
          .map(st => {
            const sym = typeof st === 'string' ? st : st.symbol;
            const w = (typeof st === 'object' && st.weight) ? Number(st.weight) : (qMap?.get(sym)?.mktCapYi || 1);
            return { sym, w: Math.max(0.01, w) };
          })
          .sort((a, b) => b.w - a.w)
          .slice(0, 5);

        const seriesList = await Promise.all(candidates.map(async ({ sym, w }) => {
          try {
            const url = `https://ifzq.gtimg.cn/appstock/app/minute/query?code=${encodeURIComponent(sym)}`;
            const json = await fetchJsonWithTimeout(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, 3000);
            const rows = json?.data?.[sym]?.data?.data || [];
            const qt = json?.data?.[sym]?.qt?.[sym];
            const preClose = qt ? Number(qt[4]) || 0 : 0;
            if (rows.length < 2 || preClose <= 0) return null;
            const ptMap = new Map();
            for (const row of rows) {
              const parts = String(row).split(' ');
              const hhmm = parts[0];
              const close = Number(parts[1]);
              if (hhmm && Number.isFinite(close) && close > 0) {
                const tLabel = hhmm.length === 4 ? `${hhmm.slice(0, 2)}:${hhmm.slice(2, 4)}` : hhmm;
                ptMap.set(tLabel, ((close - preClose) / preClose) * 100);
              }
            }
            return { w, ptMap };
          } catch {
            return null;
          }
        }));

        const valid = seriesList.filter(Boolean);
        if (valid.length > 0) {
          const timeSet = new Set();
          for (const s of valid) {
            for (const t of s.ptMap.keys()) timeSet.add(t);
          }
          const times = [...timeSet].sort();
          const base = 1000;
          let sumP = 0;
          const points = [];
          for (const t of times) {
            let wSum = 0;
            let pctSum = 0;
            for (const s of valid) {
              const pct = s.ptMap.get(t);
              if (pct !== undefined) {
                pctSum += pct * s.w;
                wSum += s.w;
              }
            }
            if (wSum <= 0) continue;
            const changePct = Number((pctSum / wSum).toFixed(2));
            const price = Number((base * (1 + changePct / 100)).toFixed(2));
            sumP += price;
            points.push({
              t,
              price,
              avgPrice: Number((sumP / (points.length + 1)).toFixed(2)),
              changePct
            });
          }
          if (points.length >= 2) {
            return {
              code: cleanCode,
              name: sec.name,
              prevClose: base,
              source: 'shenwan_weighted',
              points
            };
          }
        }
      } catch {
        // Fallback to simulated curve below
      }
    }
  }

  if (/^BK\d+$/i.test(cleanCode)) {
    try {
      const url = `https://push2his.eastmoney.com/api/qt/stock/trends2/get?fields1=f1,f2,f3,f4,f5,f6,f7,f8,f9,f10,f11,f12,f13&fields2=f51,f52,f53,f54,f55,f56,f57,f58&iscr=0&ndays=1&secid=90.${cleanCode.toUpperCase()}`;
      const json = await fetchJsonWithTimeout(url, { headers: EM_HEADERS }, 3500);
      const data = json?.data;
      const trends = data?.trends || [];
      if (trends.length > 0) {
        const prevClose = Number(data.preClose) || Number(trends[0].split(',')[2]) || 1000;
        const points = trends.map(row => {
          const parts = row.split(',');
          const close = Number(parts[2]) || prevClose;
          return {
            t: parts[0],
            price: Number(close.toFixed(2)),
            avgPrice: Number((Number(parts[7]) || close).toFixed(2)),
            changePct: prevClose > 0 ? Number((((close - prevClose) / prevClose) * 100).toFixed(2)) : 0
          };
        });
        return {
          code: cleanCode,
          name: data.name || cleanCode,
          prevClose,
          source: 'eastmoney',
          points
        };
      }
    } catch {
      // fallback to simulated curve below
    }
  }

  return {
    code: cleanCode,
    name: swName || cleanCode,
    prevClose: 0,
    source: 'no_data',
    points: []
  };
}

/**
 * Fetch top constituent stocks for a sector board code (Eastmoney) or name (Python TDX).
 */
async function fetchSectorStocks(sectorCode, sectorName = '') {
  const cleanCode = String(sectorCode || '').trim();
  const cfg = readDatasourceConfig();

  if (/^SW_/i.test(cleanCode)) {
    const swSectors = loadShenwanSectors();
    const sec = swSectors.find(s => s.code.toUpperCase() === cleanCode.toUpperCase());
    if (sec) {
      const syms = sec.stocks.map(st => (typeof st === 'string' ? st : st.symbol));
      const qMap = cachedTencentQuotes.map && (Date.now() - cachedTencentQuotes.fetchedAt) < 15000
        ? cachedTencentQuotes.map
        : await fetchTencentQuoteMap(syms);
      const stocks = syms
        .map(sym => qMap.get(sym))
        .filter(q => q && Number.isFinite(Number(q.price)) && Number(q.price) > 0)
        .map(q => ({
          symbol: q.symbol,
          code: q.code,
          name: q.name,
          board: getBoardInfo(q.symbol).board,
          price: q.price,
          changePct: q.changePct,
          turnoverPct: q.turnoverPct,
          floatCapYi: q.floatCapYi,
          amountYi: q.amountYi,
          source: 'shenwan_tencent'
        }))
        .sort((a, b) => b.changePct - a.changePct)
        .slice(0, 30);
      if (stocks.length > 0) {
        return { code: cleanCode, name: sectorName || sec.name, source: 'shenwan_tencent', stocks };
      }
    }
  }

  if (/^BK\d+$/i.test(cleanCode)) {
    try {
      const url = `https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=20&po=1&np=1&ut=bd1d9ddb04089700cf9c27f6f7426281&fltt=2&invt=2&fid=f3&fs=b:${cleanCode.toUpperCase()}+f:!50&fields=f2,f3,f5,f6,f8,f12,f13,f14,f21`;
      const json = await fetchJsonWithTimeout(url, { headers: EM_HEADERS }, 3800);
      const diff = json?.data?.diff || [];
      if (diff.length > 0) {
        const stocks = diff
          .filter(item => Number.isFinite(Number(item.f2)) && Number(item.f2) > 0)
          .map(item => {
            const code = String(item.f12 || '');
            const symbol = normalizeSymbol(code) || (item.f13 === 1 ? `sh${code}` : `sz${code}`);
            const boardInfo = getBoardInfo(symbol);
            return {
              symbol,
              code,
              name: item.f14 || code,
              board: boardInfo.board,
              price: Number(Number(item.f2).toFixed(2)),
              changePct: Number.isFinite(Number(item.f3)) ? Number(Number(item.f3).toFixed(2)) : null,
              turnoverPct: Number.isFinite(Number(item.f8)) ? Number(Number(item.f8).toFixed(2)) : null,
              floatCapYi: item.f21 ? Number((Number(item.f21) / 1e8).toFixed(1)) : null,
              amountYi: item.f6 ? Number((Number(item.f6) / 1e8).toFixed(2)) : 0,
              source: 'eastmoney'
            };
          });
        if (stocks.length > 0) {
          return { code: cleanCode, name: sectorName || cleanCode, source: 'eastmoney', stocks };
        }
      }
    } catch {
      // Fallback to Python TDX or empty
    }
  }

  if (/^new_/i.test(cleanCode)) {
    try {
      const url = `https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeData?page=1&num=20&sort=changepercent&asc=0&node=${encodeURIComponent(cleanCode)}`;
      const rows = await fetchJsonWithTimeout(url, {
        headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://finance.sina.com.cn/' }
      }, 3800);
      if (Array.isArray(rows) && rows.length > 0) {
        const stocks = rows
          .filter(item => Number.isFinite(Number(item.trade)) && Number(item.trade) > 0)
          .map(item => {
            const symbol = normalizeSymbol(item.symbol || item.code);
            const code = symbol ? symbol.slice(2) : String(item.code || '');
            const boardInfo = getBoardInfo(symbol || code);
            return {
              symbol: symbol || `sh${code}`,
              code,
              name: item.name || code,
              board: boardInfo.board,
              price: Number(Number(item.trade).toFixed(2)),
              changePct: Number.isFinite(Number(item.changepercent)) ? Number(Number(item.changepercent).toFixed(2)) : null,
              turnoverPct: Number.isFinite(Number(item.turnoverratio)) ? Number(Number(item.turnoverratio).toFixed(2)) : null,
              floatCapYi: null,
              amountYi: item.amount ? Number((Number(item.amount) / 1e8).toFixed(2)) : 0,
              source: 'sina'
            };
          });
        if (stocks.length > 0) {
          return { code: cleanCode, name: sectorName || cleanCode, source: 'sina', stocks };
        }
      }
    } catch {
      // Fallback below
    }
  }

  if (cfg.tdxSectorUrl && sectorName) {
    const tdxCheck = validateServiceUrl(cfg.tdxSectorUrl, 'tdxSectorUrl');
    if (tdxCheck.ok && tdxCheck.url) {
      try {
        const tdx = await fetchJsonWithTimeout(
          `${tdxCheck.url}/api/sector_stocks/${encodeURIComponent(sectorName)}`,
          {
            headers: getTdxAuthHeaders(),
            redirect: 'error'
          },
          3000
        );
        if (Array.isArray(tdx.stocks)) {
          const stocks = tdx.stocks
            .filter(s => Number.isFinite(Number(s?.latest_price)) && Number(s.latest_price) > 0)
            .map(s => {
              const sym = normalizeSymbol(s.code) || `sh${s.code}`;
              return {
                symbol: sym,
                code: s.code,
                name: s.name,
                board: getBoardInfo(sym).board,
                price: Number(s.latest_price),
                changePct: Number.isFinite(Number(s.change_pct)) ? Number(s.change_pct) : null,
                turnoverPct: Number.isFinite(Number(s.turnover_pct)) ? Number(s.turnover_pct) : null,
                floatCapYi: s.float_market_cap_100m ?? null,
                amountYi: 0,
                source: 'python_tdx'
              };
            });
          if (stocks.length > 0) {
            return { code: cleanCode, name: sectorName, source: 'python_tdx', stocks };
          }
        }
      } catch {
        // ignore
      }
    }
  }

  return { code: cleanCode, name: sectorName || cleanCode, source: 'no_data', stocks: [] };
}

const shSnapshotRing = []; // [{ ts, sessionKey, shTotalCapYi, sectors: Map<code, { code, name, parentGroup, shCapYi, weightedPct }> }]

function recordShanghaiSnapshot(swSectors, quoteMap, nowTs = Date.now()) {
  const now = nowTs;
  const sessionKey = sessionKeyFor(new Date(now));
  if (!sessionKey) return;
  const last = shSnapshotRing[shSnapshotRing.length - 1];
  if (last && last.sessionKey === sessionKey && (now - last.ts) < 10000) return;

  let shTotalCapYi = 0;
  const sectors = new Map();
  for (const sec of swSectors) {
    let shCapYi = 0;
    let shWeightedSum = 0;
    let upCount = 0;
    let downCount = 0;
    for (const st of sec.stocks) {
      const sym = typeof st === 'string' ? st : st.symbol;
      const q = quoteMap.get(sym);
      if (!q) continue;
      if (q.changePct > 0) upCount++;
      else if (q.changePct < 0) downCount++;
      if (!sym.startsWith('sh')) continue;
      const cap = q.mktCapYi || 50;
      shCapYi += cap;
      shWeightedSum += q.changePct * cap;
    }
    if (shCapYi > 0) {
      shTotalCapYi += shCapYi;
      sectors.set(sec.code, {
        code: sec.code,
        name: sec.name,
        parentGroup: sec.parentGroup,
        shCapYi,
        weightedPct: shWeightedSum / shCapYi,
        upCount,
        downCount
      });
    }
  }
  if (shTotalCapYi > 0 && sectors.size > 0) {
    shSnapshotRing.push({ ts: now, sessionKey, shTotalCapYi, sectors });
    while (shSnapshotRing.length > 64) shSnapshotRing.shift();
  }
}

function getShanghaiIndexAttribution(windowMinutes = 3, nowTs = Date.now()) {
  if (shSnapshotRing.length === 0) return null;
  const curKey = sessionKeyFor(new Date(nowTs));
  const cur = shSnapshotRing[shSnapshotRing.length - 1];
  if (!curKey || cur.sessionKey !== curKey) return null;
  const targetTs = cur.ts - Math.max(1, windowMinutes) * 60 * 1000;

  let base = null;
  let bestDiff = Infinity;
  for (const snap of shSnapshotRing) {
    if (snap === cur) continue;
    if (snap.sessionKey !== curKey) continue;
    if (!isSnapshotBaseValid(cur.ts, snap.ts, windowMinutes)) continue;
    const diff = Math.abs(snap.ts - targetTs);
    if (diff < bestDiff) {
      bestDiff = diff;
      base = snap;
    }
  }
  if (!base) return null;

  const actualWindowSec = Math.max(0, Math.round((cur.ts - base.ts) / 1000));
  const rows = [];
  let shIndexDeltaPct = 0;

  for (const [code, s] of cur.sectors.entries()) {
    const weight = s.shCapYi / (cur.shTotalCapYi || 1);
    const dayContribPct = s.weightedPct * weight;
    const baseSec = base.sectors.get(code);
    const deltaPct = baseSec ? (s.weightedPct - baseSec.weightedPct) : 0;
    const deltaContribPct = deltaPct * weight;
    shIndexDeltaPct += deltaContribPct;
    rows.push({
      code,
      name: s.name,
      parentGroup: s.parentGroup,
      shWeightPct: Number((weight * 100).toFixed(2)),
      dayPct: Number(s.weightedPct.toFixed(2)),
      dayContribPct: Number(dayContribPct.toFixed(4)),
      deltaPct: Number(deltaPct.toFixed(2)),
      deltaContribPct: Number(deltaContribPct.toFixed(4)),
      upCount: s.upCount || 0,
      downCount: s.downCount || 0,
      isNarrowSupport: s.weightedPct > 0 && (s.upCount || 0) < (s.downCount || 0)
    });
  }

  const topImpulseUp = [...rows]
    .filter(r => r.deltaContribPct > 0)
    .sort((a, b) => b.deltaContribPct - a.deltaContribPct)
    .slice(0, 4);
  const topImpulseDown = [...rows]
    .filter(r => r.deltaContribPct < 0)
    .sort((a, b) => a.deltaContribPct - b.deltaContribPct)
    .slice(0, 3);
  const topDayUp = [...rows]
    .filter(r => r.dayContribPct > 0)
    .sort((a, b) => b.dayContribPct - a.dayContribPct)
    .slice(0, 4);
  const topDayDown = [...rows]
    .filter(r => r.dayContribPct < 0)
    .sort((a, b) => a.dayContribPct - b.dayContribPct)
    .slice(0, 3);

  return {
    actualWindowSec,
    shIndexDeltaPct: Number(shIndexDeltaPct.toFixed(3)),
    topImpulseUp,
    topImpulseDown,
    topDayUp,
    topDayDown
  };
}

function getSectorAnomalies(windowMinutes = 5, thresholdPct = 0.55, nowTs = Date.now()) {
  if (shSnapshotRing.length < 2) return [];
  const curKey = sessionKeyFor(new Date(nowTs));
  const cur = shSnapshotRing[shSnapshotRing.length - 1];
  if (!curKey || cur.sessionKey !== curKey) return [];
  const targetTs = cur.ts - Math.max(1, windowMinutes) * 60 * 1000;
  let base = null;
  let bestDiff = Infinity;
  for (const snap of shSnapshotRing) {
    if (snap === cur) continue;
    if (snap.sessionKey !== curKey) continue;
    if (!isSnapshotBaseValid(cur.ts, snap.ts, windowMinutes)) continue;
    const diff = Math.abs(snap.ts - targetTs);
    if (diff < bestDiff) {
      bestDiff = diff;
      base = snap;
    }
  }
  if (!base) return [];
  const actualWindowSec = Math.round((cur.ts - base.ts) / 1000);
  if (actualWindowSec < 60) return [];
  const windowMin = Math.max(1, Math.round(actualWindowSec / 60));

  const anomalies = [];
  for (const [code, s] of cur.sectors.entries()) {
    const baseSec = base.sectors.get(code);
    if (!baseSec) continue;
    const deltaPct = Number((s.weightedPct - baseSec.weightedPct).toFixed(2));
    if (Math.abs(deltaPct) >= thresholdPct) {
      anomalies.push({
        code,
        name: s.name,
        dayPct: Number(s.weightedPct.toFixed(2)),
        deltaPct,
        direction: deltaPct >= 0 ? 'up' : 'down',
        upCount: s.upCount || 0,
        downCount: s.downCount || 0,
        windowMin
      });
    }
  }
  anomalies.sort((a, b) => Math.abs(b.deltaPct) - Math.abs(a.deltaPct));
  return anomalies.slice(0, 8);
}

async function fetchMarketBreadthSnapshot() {
  const swSectors = loadShenwanSectors();
  const allSyms = [];
  for (const s of swSectors) {
    for (const st of s.stocks) {
      allSyms.push(typeof st === 'string' ? st : st.symbol);
    }
  }
  let quoteMap = cachedTencentQuotes.map;
  if (!quoteMap || (Date.now() - cachedTencentQuotes.fetchedAt) >= 15000) {
    quoteMap = await fetchTencentQuoteMap(allSyms);
    if (quoteMap.size >= 100) {
      cachedTencentQuotes = { map: quoteMap, fetchedAt: Date.now() };
    }
  }
  if (!quoteMap || quoteMap.size < 30) return null;

  recordShanghaiSnapshot(swSectors, quoteMap);

  let up = 0;
  let down = 0;
  let flat = 0;
  let limitUp = 0;
  let limitDown = 0;
  const buckets = {
    up7: 0,
    up3_7: 0,
    up0_3: 0,
    flat: 0,
    dn0_3: 0,
    dn3_7: 0,
    dn7: 0
  };

  for (const q of quoteMap.values()) {
    const pct = Number(q.changePct) || 0;
    if (pct > 0) up++;
    else if (pct < 0) down++;
    else flat++;

    if (pct >= 9.8) limitUp++;
    if (pct <= -9.8) limitDown++;

    if (pct >= 7) buckets.up7++;
    else if (pct >= 3) buckets.up3_7++;
    else if (pct > 0) buckets.up0_3++;
    else if (pct === 0) buckets.flat++;
    else if (pct > -3) buckets.dn0_3++;
    else if (pct > -7) buckets.dn3_7++;
    else buckets.dn7++;
  }

  return {
    total: quoteMap.size,
    up,
    flat,
    down,
    limitUp,
    limitDown,
    buckets
  };
}

module.exports = {
  loadShenwanSectors,
  getStockSectorMap,
  resolveStockSector,
  fetchSectorHeatmap,
  fetchSectorIntraday,
  fetchSectorStocks,
  fetchMarketBreadthSnapshot,
  getShanghaiIndexAttribution,
  getSectorAnomalies
};
