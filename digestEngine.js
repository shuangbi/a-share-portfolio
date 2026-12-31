const fs = require('fs');
const path = require('path');
const { BUILTIN_STOCKS, normalizeSymbol } = require('./aShareCatalog');
const { readScreeners, runScreener } = require('./screenerEngine');

const DATA_DIR = path.join(__dirname, 'data');
const REPORTS_DIR = path.join(DATA_DIR, 'reports');
const DIGEST_CONFIG_FILE = path.join(DATA_DIR, 'digest-config.json');

const INDEX_SYMBOLS = ['sh000001', 'sz399001', 'sz399006', 'sh000688'];

function getDefaultDigestConfig() {
  return {
    autoRunEnabled: true,
    scheduleTime: '15:05',
    weekdaysOnly: true,
    showTotalMarketValue: true,
    webhookUrl: '',
    webhookType: 'auto',
    lastRunDate: null,
    lastRunAt: null
  };
}

function ensureDirs() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(REPORTS_DIR)) fs.mkdirSync(REPORTS_DIR, { recursive: true });
}

function readDigestConfig() {
  ensureDirs();
  if (!fs.existsSync(DIGEST_CONFIG_FILE)) {
    const def = getDefaultDigestConfig();
    fs.writeFileSync(DIGEST_CONFIG_FILE, JSON.stringify(def, null, 2), 'utf8');
    return def;
  }
  try {
    const raw = fs.readFileSync(DIGEST_CONFIG_FILE, 'utf8');
    return { ...getDefaultDigestConfig(), ...JSON.parse(raw) };
  } catch {
    return getDefaultDigestConfig();
  }
}

function writeDigestConfig(cfg) {
  ensureDirs();
  const current = readDigestConfig();
  const merged = { ...current, ...cfg };
  if (merged.showTotalMarketValue !== undefined) {
    merged.showTotalMarketValue = Boolean(merged.showTotalMarketValue);
  }
  fs.writeFileSync(DIGEST_CONFIG_FILE, JSON.stringify(merged, null, 2), 'utf8');
  return merged;
}

function getBeijingTimeParts(date = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
    weekday: 'short'
  });
  const parts = {};
  for (const p of fmt.formatToParts(date)) {
    parts[p.type] = p.value;
  }
  const dateStr = `${parts.year}-${parts.month}-${parts.day}`;
  const timeStr = `${parts.hour}:${parts.minute}:${parts.second}`;
  const hhmm = `${parts.hour}:${parts.minute}`;
  const isWeekday = !['Sat', 'Sun'].includes(parts.weekday);
  return { dateStr, timeStr, hhmm, isWeekday, weekday: parts.weekday };
}

/**
 * Fetch live sector performance (top gainers & losers) from Eastmoney.
 */
async function fetchSectorDigest() {
  const baseUrl = 'https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=8&np=1&ut=bd1d9ddb04089700cf9c27f6f7426281&fltt=2&invt=2&fid=f3&fs=m:90+t:2+f:!50&fields=f2,f3,f12,f14,f128,f136';
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3500);
  try {
    const [topRes, botRes] = await Promise.all([
      fetch(`${baseUrl}&po=1`, { signal: controller.signal, headers: { 'User-Agent': 'Mozilla/5.0' } }),
      fetch(`${baseUrl}&po=0`, { signal: controller.signal, headers: { 'User-Agent': 'Mozilla/5.0' } })
    ]);
    if (!topRes.ok || !botRes.ok) throw new Error('Sector API error');
    const topJson = await topRes.json();
    const botJson = await botRes.json();

    const mapRow = r => ({
      code: r.f12,
      name: r.f14,
      changePct: Number((Number(r.f3) || 0).toFixed(2)),
      leaderName: r.f128 || '',
      leaderPct: r.f136 !== undefined ? Number((Number(r.f136) || 0).toFixed(2)) : null
    });

    const topSectors = (topJson?.data?.diff || []).slice(0, 5).map(mapRow);
    const bottomSectors = (botJson?.data?.diff || []).slice(0, 5).map(mapRow);
    return { source: 'eastmoney', topSectors, bottomSectors };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Fetch market breadth sample from Eastmoney (top 200 active or market summary).
 */
async function fetchMarketBreadth(catalogQuotes) {
  try {
    const url = 'https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=200&po=1&np=1&ut=bd1d9ddb04089700cf9c27f6f7426281&fltt=2&invt=2&fid=f6&fs=m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23&fields=f2,f3,f6,f12,f14';
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3500);
    const res = await fetch(url, { signal: controller.signal, headers: { 'User-Agent': 'Mozilla/5.0' } });
    clearTimeout(timeout);
    if (!res.ok) throw new Error('Breadth HTTP error');
    const json = await res.json();
    const total = Number(json?.data?.total) || 0;
    const diff = json?.data?.diff || [];
    if (diff.length === 0) throw new Error('Empty breadth');

    let up = 0;
    let down = 0;
    let flat = 0;
    let limitUp = 0;
    let limitDown = 0;
    let sampleAmountYi = 0;

    for (const item of diff) {
      const pct = Number(item.f3) || 0;
      const amt = Number(item.f6) || 0;
      sampleAmountYi += amt / 1e8;
      if (pct > 0) up++;
      else if (pct < 0) down++;
      else flat++;
      if (pct >= 9.8) limitUp++;
      if (pct <= -9.8) limitDown++;
    }

    return {
      scope: `全市场成交额前 ${diff.length} 活跃股样本 (全市场共 ${total} 只)`,
      sampleCount: diff.length,
      up,
      down,
      flat,
      limitUp,
      limitDown,
      sampleAmountYi: Number(sampleAmountYi.toFixed(1)),
      source: 'eastmoney'
    };
  } catch {
    let up = 0;
    let down = 0;
    let flat = 0;
    let limitUp = 0;
    let limitDown = 0;
    let sampleAmountYi = 0;
    for (const q of catalogQuotes) {
      if (q.isIndex) continue;
      sampleAmountYi += (q.amount || 0) / 1e8;
      if (q.changePct > 0) up++;
      else if (q.changePct < 0) down++;
      else flat++;
      if (q.changePct >= 9.8) limitUp++;
      if (q.changePct <= -9.8) limitDown++;
    }
    return {
      scope: `内置核心股池 (${up + down + flat} 只样本)`,
      sampleCount: up + down + flat,
      up,
      down,
      flat,
      limitUp,
      limitDown,
      sampleAmountYi: Number(sampleAmountYi.toFixed(1)),
      source: 'catalog'
    };
  }
}

function formatSignPct(val) {
  const n = Number(val) || 0;
  return `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`;
}

function formatMoney(val) {
  const n = Number(val) || 0;
  return `¥${n.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function buildDigestMarkdown(report) {
  const lines = [];
  lines.push(`# 📊 A股每日市场复盘与选股简报 (${report.date})`);
  lines.push(`> 生成时间：${report.generatedAtLocal} (北京时间) | 触发方式：${report.trigger === 'auto' ? '收盘后自动执行' : '手动触发'}`);
  lines.push('');

  lines.push('## 一、主要指数表现');
  lines.push('| 指数名称 | 最新点位 | 涨跌幅 | 成交额(亿) |');
  lines.push('| --- | ---: | ---: | ---: |');
  for (const idx of report.indices) {
    lines.push(`| ${idx.name} (${idx.code}) | ${idx.price.toFixed(2)} | ${formatSignPct(idx.changePct)} | ${idx.amountYi.toFixed(1)} |`);
  }
  lines.push('');

  lines.push('## 二、市场广度与板块热点');
  const b = report.breadth;
  lines.push(`- **样本范围**：${b.scope}`);
  lines.push(`- **涨跌分布**：上涨 **${b.up}** 家 / 下跌 **${b.down}** 家 / 平盘 **${b.flat}** 家（大涨 ≥9.8%: ${b.limitUp} 家，大跌 ≤-9.8%: ${b.limitDown} 家）`);
  lines.push(`- **样本合计成交额**：${b.sampleAmountYi} 亿元`);
  if (report.sectors.topSectors.length > 0) {
    const topStr = report.sectors.topSectors.map(s => `${s.name} (${formatSignPct(s.changePct)})`).join('、');
    const botStr = report.sectors.bottomSectors.map(s => `${s.name} (${formatSignPct(s.changePct)})`).join('、');
    lines.push(`- **领涨行业**：${topStr}`);
    lines.push(`- **领跌行业**：${botStr}`);
  }
  lines.push('');

  lines.push('## 三、持仓与自选股复盘');
  const p = report.portfolioSummary;
  const showMv = report.showTotalMarketValue !== false;
  if (showMv) {
    lines.push(`- **总资产**：${formatMoney(p.totalAssets)}（持仓市值 ${formatMoney(p.marketValue)}，可用现金 ${formatMoney(p.cash)}）`);
    lines.push(`- **当日参考盈亏**：${p.dayPnl >= 0 ? '+' : ''}${formatMoney(p.dayPnl)} (${formatSignPct(p.dayPnlPct)})`);
    lines.push(`- **累计浮动盈亏**：${p.totalPnl >= 0 ? '+' : ''}${formatMoney(p.totalPnl)} (${formatSignPct(p.totalPnlPct)})`);
  } else {
    const posRatio = p.totalAssets > 0 ? ((p.marketValue / p.totalAssets) * 100).toFixed(1) : '0.0';
    lines.push(`- **仓位占比**：${posRatio}%`);
    lines.push(`- **当日参考收益率**：${formatSignPct(p.dayPnlPct)}`);
    lines.push(`- **累计浮动收益率**：${formatSignPct(p.totalPnlPct)}`);
  }
  if (p.holdings.length > 0) {
    lines.push('');
    lines.push('**持仓明细：**');
    for (const h of p.holdings) {
      if (showMv) {
        lines.push(`- ${h.name} (${h.code})：现价 ¥${h.price.toFixed(2)} (${formatSignPct(h.changePct)}) | 持仓 ${h.shares} 股 | 浮盈 ${h.pnl >= 0 ? '+' : ''}${formatMoney(h.pnl)}`);
      } else {
        const costTotal = (h.avgCost || 0) * (h.shares || 0);
        const pnlPct = costTotal > 0 ? ((h.pnl / costTotal) * 100) : 0;
        lines.push(`- ${h.name} (${h.code})：现价 ¥${h.price.toFixed(2)} (${formatSignPct(h.changePct)}) | 浮动盈亏率 ${formatSignPct(pnlPct)}`);
      }
    }
  }
  if (report.watchlistSignals.length > 0) {
    lines.push('');
    lines.push('**自选股短线信号：**');
    for (const w of report.watchlistSignals) {
      lines.push(`- ${w.name} (${w.code})：¥${w.price.toFixed(2)} (${formatSignPct(w.changePct)}) | 信号：**${w.action}** (评分 ${w.score}, RSI6 ${w.rsi6 ?? '--'})`);
    }
  }
  lines.push('');

  lines.push('## 四、自定义选股器今日命中');
  if (report.screenerResults.length === 0) {
    lines.push('- 暂无启用并加入简报的选股器。');
  } else {
    const resMap = new Map();
    for (const sr of report.screenerResults) {
      for (const r of (sr.results || [])) {
        if (!resMap.has(r.symbol)) resMap.set(r.symbol, { name: r.name, code: r.code, screeners: [] });
        const entry = resMap.get(r.symbol);
        if (!entry.screeners.includes(sr.screenerName)) entry.screeners.push(sr.screenerName);
      }
    }
    const resonant = [...resMap.values()].filter(x => x.screeners.length >= 2).sort((a, b) => b.screeners.length - a.screeners.length);
    if (resonant.length > 0) {
      lines.push(`**🔥 多策略共振标的 (${resonant.length} 只)：**`);
      for (const item of resonant) {
        lines.push(`- **${item.name} (${item.code})** — 命中 ${item.screeners.length} 项：${item.screeners.join(' + ')}`);
      }
      lines.push('');
    }
    for (const sr of report.screenerResults) {
      lines.push(`### 🔍 ${sr.screenerName}（命中 ${sr.matchedCount} 只 / 扫描 ${sr.scannedCount} 只）`);
      if (sr.description) lines.push(`> ${sr.description}`);
      if (sr.results.length === 0) {
        lines.push('- 今日无符合条件的标的。');
      } else {
        lines.push('| 代码 | 名称 | 板块 | 现价 | 涨跌幅 | 信号 | RSI6 | 量比 |');
        lines.push('| --- | --- | --- | ---: | ---: | --- | ---: | ---: |');
        for (const r of sr.results.slice(0, 12)) {
          lines.push(`| ${r.code} | ${r.name} | ${r.board} | ${r.price.toFixed(2)} | ${formatSignPct(r.changePct)} | ${r.action}(${r.score}) | ${r.rsi6 ?? '--'} | ${r.volumeRatio ?? '--'} |`);
        }
      }
      lines.push('');
    }
  }

  return lines.join('\n');
}

function detectWebhookType(url, configuredType) {
  if (configuredType && configuredType !== 'auto') return configuredType;
  if (url.includes('qyapi.weixin.qq.com')) return 'wecom';
  if (url.includes('oapi.dingtalk.com')) return 'dingtalk';
  if (url.includes('open.feishu.cn') || url.includes('larksuite.com')) return 'feishu';
  return 'generic';
}

async function sendDigestWebhook(config, report) {
  const url = (config.webhookUrl || '').trim();
  if (!url) {
    return { sent: false, channel: 'none', reason: '未配置 Webhook 地址' };
  }
  const type = detectWebhookType(url, config.webhookType);
  let payload;
  if (type === 'wecom') {
    payload = { msgtype: 'markdown', markdown: { content: report.markdown.slice(0, 4000) } };
  } else if (type === 'dingtalk') {
    payload = {
      msgtype: 'markdown',
      markdown: {
        title: `A股每日复盘简报 (${report.date})`,
        text: report.markdown.slice(0, 4500)
      }
    };
  } else if (type === 'feishu') {
    payload = {
      msg_type: 'text',
      content: { text: report.markdown.slice(0, 4500) }
    };
  } else {
    payload = {
      event: 'a_share_daily_digest',
      date: report.date,
      generatedAt: report.generatedAt,
      markdown: report.markdown,
      summary: {
        indices: report.indices,
        portfolioSummary: report.showTotalMarketValue !== false
          ? report.portfolioSummary
          : {
              dayPnlPct: report.portfolioSummary?.dayPnlPct,
              totalPnlPct: report.portfolioSummary?.totalPnlPct
            },
        screenerHits: report.screenerResults.map(s => ({
          name: s.screenerName,
          matchedCount: s.matchedCount,
          topSymbols: s.results.slice(0, 5).map(r => `${r.name}(${r.code})`)
        }))
      }
    };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const text = await res.text();
    if (!res.ok) {
      return { sent: false, channel: type, reason: `HTTP ${res.status}: ${text.slice(0, 120)}` };
    }
    return { sent: true, channel: type, response: text.slice(0, 120) };
  } catch (err) {
    return { sent: false, channel: type, reason: err.message };
  } finally {
    clearTimeout(timeout);
  }
}

async function generateDailyDigest(deps, trigger = 'manual') {
  ensureDirs();
  const {
    readPortfolio,
    fetchLiveQuotesMultiSource,
    fetchKlineBars,
    stepSimQuote,
    recordTickAndGetMicrostructure,
    analyzeShortTermSignals
  } = deps;

  const bj = getBeijingTimeParts();
  const portfolio = readPortfolio();
  const config = readDigestConfig();

  // Gather symbols for indices, portfolio, watchlist, and catalog breadth fallback
  const catalogNonIndex = BUILTIN_STOCKS.filter(s => !s.isIndex).map(s => s.symbol);
  const holdingSyms = (portfolio.holdings || []).map(h => normalizeSymbol(h.symbol)).filter(Boolean);
  const watchSyms = (portfolio.watchlist || []).map(w => normalizeSymbol(w)).filter(Boolean);
  const allSyms = [...new Set([...INDEX_SYMBOLS, ...holdingSyms, ...watchSyms, ...catalogNonIndex.slice(0, 30)])];

  const live = await fetchLiveQuotesMultiSource(allSyms);
  const getQ = sym => live.map.get(sym) || stepSimQuote(sym);

  const indices = INDEX_SYMBOLS.map(sym => {
    const q = getQ(sym);
    return {
      symbol: sym,
      code: q.code,
      name: q.name,
      price: q.price,
      change: q.change,
      changePct: q.changePct,
      amountYi: Number(((q.amount || 0) / 1e8).toFixed(1)),
      source: q.source
    };
  });

  // Portfolio summary
  let marketValue = 0;
  let dayPnl = 0;
  let totalCost = 0;
  const holdingsSummary = (portfolio.holdings || []).map(h => {
    const sym = normalizeSymbol(h.symbol);
    const q = getQ(sym);
    const mv = q.price * h.shares;
    const cost = h.avgCost * h.shares;
    const pnl = mv - cost;
    const dPnl = (q.price - q.prevClose) * h.shares;
    marketValue += mv;
    dayPnl += dPnl;
    totalCost += cost;
    return {
      symbol: sym,
      code: q.code,
      name: q.name || h.name,
      shares: h.shares,
      avgCost: h.avgCost,
      price: q.price,
      changePct: q.changePct,
      marketValue: Number(mv.toFixed(2)),
      pnl: Number(pnl.toFixed(2))
    };
  });

  const cash = Number(portfolio.cash) || 0;
  const totalAssets = cash + marketValue;
  const prevMarketValue = marketValue - dayPnl;
  const dayPnlPct = prevMarketValue > 0 ? Number(((dayPnl / prevMarketValue) * 100).toFixed(2)) : 0;
  const totalPnl = marketValue - totalCost;
  const totalPnlPct = totalCost > 0 ? Number(((totalPnl / totalCost) * 100).toFixed(2)) : 0;

  // Watchlist signals
  const watchlistSignals = [];
  for (const sym of watchSyms.slice(0, 20)) {
    const q = getQ(sym);
    try {
      const { bars } = await fetchKlineBars(sym, '101', 60);
      const micro = recordTickAndGetMicrostructure(q);
      const analysis = analyzeShortTermSignals(bars, micro);
      watchlistSignals.push({
        symbol: sym,
        code: q.code,
        name: q.name,
        price: q.price,
        changePct: q.changePct,
        score: analysis.score,
        action: analysis.action,
        actionLevel: analysis.actionLevel,
        rsi6: analysis.indicators?.rsi6 ?? null
      });
    } catch {
      watchlistSignals.push({
        symbol: sym,
        code: q.code,
        name: q.name,
        price: q.price,
        changePct: q.changePct,
        score: 0,
        action: '观望',
        actionLevel: 'neutral',
        rsi6: null
      });
    }
  }

  // Sectors & Breadth
  let sectors = { source: 'unavailable', topSectors: [], bottomSectors: [] };
  try {
    sectors = await fetchSectorDigest();
  } catch {
    // Offline fallback
  }
  const catalogQuotes = catalogNonIndex.slice(0, 30).map(getQ);
  const breadth = await fetchMarketBreadth(catalogQuotes);

  // Run enabled screeners included in digest
  const screeners = readScreeners().filter(s => s.enabled && s.includeInDigest);
  const screenerResults = [];
  for (const scr of screeners) {
    const res = await runScreener(scr, { ...deps, portfolio });
    screenerResults.push(res);
  }

  const report = {
    id: bj.dateStr,
    date: bj.dateStr,
    generatedAt: new Date().toISOString(),
    generatedAtLocal: `${bj.dateStr} ${bj.timeStr}`,
    trigger,
    showTotalMarketValue: config.showTotalMarketValue !== false,
    indices,
    breadth,
    sectors,
    portfolioSummary: {
      totalAssets: Number(totalAssets.toFixed(2)),
      marketValue: Number(marketValue.toFixed(2)),
      cash: Number(cash.toFixed(2)),
      dayPnl: Number(dayPnl.toFixed(2)),
      dayPnlPct,
      totalPnl: Number(totalPnl.toFixed(2)),
      totalPnlPct,
      holdings: holdingsSummary
    },
    watchlistSignals,
    screenerResults
  };

  report.markdown = buildDigestMarkdown(report);
  report.delivery = await sendDigestWebhook(config, report);

  // Persist JSON & Markdown
  const jsonPath = path.join(REPORTS_DIR, `${bj.dateStr}.json`);
  const mdPath = path.join(REPORTS_DIR, `${bj.dateStr}.md`);
  fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2), 'utf8');
  fs.writeFileSync(mdPath, report.markdown, 'utf8');

  writeDigestConfig({
    ...config,
    lastRunDate: bj.dateStr,
    lastRunAt: report.generatedAt
  });

  return report;
}

function listDigestReports() {
  ensureDirs();
  const files = fs.readdirSync(REPORTS_DIR)
    .filter(f => f.endsWith('.json'))
    .sort()
    .reverse();

  return files.slice(0, 30).map(f => {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(REPORTS_DIR, f), 'utf8'));
      return {
        id: data.id || f.replace('.json', ''),
        date: data.date || f.replace('.json', ''),
        generatedAtLocal: data.generatedAtLocal,
        trigger: data.trigger,
        delivery: data.delivery,
        indices: data.indices,
        portfolioSummary: {
          totalAssets: data.portfolioSummary?.totalAssets,
          dayPnl: data.portfolioSummary?.dayPnl,
          dayPnlPct: data.portfolioSummary?.dayPnlPct
        },
        screenerHitTotal: (data.screenerResults || []).reduce((sum, s) => sum + (s.matchedCount || 0), 0)
      };
    } catch {
      return null;
    }
  }).filter(Boolean);
}

function readDigestReport(dateId) {
  ensureDirs();
  const safeId = String(dateId || '').replace(/[^0-9-]/g, '');
  if (!safeId) return null;
  const filePath = path.join(REPORTS_DIR, `${safeId}.json`);
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function startDigestScheduler(deps) {
  let running = false;
  const tick = async () => {
    if (running) return;
    const cfg = readDigestConfig();
    if (!cfg.autoRunEnabled) return;
    const bj = getBeijingTimeParts();
    if (cfg.weekdaysOnly && !bj.isWeekday) return;
    if (cfg.lastRunDate === bj.dateStr) return;

    const target = /^\d{2}:\d{2}$/.test(cfg.scheduleTime || '') ? cfg.scheduleTime : '15:05';
    if (bj.hhmm >= target) {
      running = true;
      try {
        console.log(`[DigestScheduler] Auto-generating daily market digest for ${bj.dateStr} at ${bj.timeStr} CST...`);
        const report = await generateDailyDigest(deps, 'auto');
        console.log(`[DigestScheduler] Report saved: data/reports/${report.date}.md (webhook: ${JSON.stringify(report.delivery)})`);
      } catch (err) {
        console.error('[DigestScheduler] Failed to generate daily digest:', err);
      } finally {
        running = false;
      }
    }
  };

  // Check every 30 seconds
  const timer = setInterval(tick, 30 * 1000);
  if (timer.unref) timer.unref();
  return timer;
}

module.exports = {
  readDigestConfig,
  writeDigestConfig,
  generateDailyDigest,
  listDigestReports,
  readDigestReport,
  startDigestScheduler,
  getBeijingTimeParts
};
