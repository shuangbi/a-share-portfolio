const fs = require('fs');
const path = require('path');
const { BUILTIN_STOCKS, STOCK_MAP, normalizeSymbol } = require('./aShareCatalog');
const { readScreeners, runScreener } = require('./screenerEngine');
const { recordScreenerRunEvents, getDailySignalEventSummary } = require('./signalEventLog');
const { getBeijingParts, getMarketSession } = require('./tradingCalendar');
const { buildLinkageBrief, getMacroState } = require('./macroMonitor');
const { getTopAiHeadlines, sanitizeHttpUrl } = require('./aihotMonitor');
const {
  DEFAULT_BACKUP_KEEP,
  resolveDataDir,
  isPlainObject,
  atomicWriteJson,
  atomicWriteText,
  readJsonSafe,
  createCorruptDataError
} = require('./dataSafety');

const DEFAULT_DATA_DIR = path.join(__dirname, 'data');

function getDataDir() {
  return resolveDataDir(DEFAULT_DATA_DIR);
}

function getReportsDir() {
  return path.join(getDataDir(), 'reports');
}

function getDigestConfigFile() {
  return path.join(getDataDir(), 'digest-config.json');
}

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
  const dataDir = getDataDir();
  const reportsDir = getReportsDir();
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
  if (!fs.existsSync(reportsDir)) fs.mkdirSync(reportsDir, { recursive: true });
}

function readDigestConfig() {
  ensureDirs();
  const configFile = getDigestConfigFile();
  const res = readJsonSafe(configFile, {
    validate: isPlainObject,
    label: '简报配置'
  });
  if (res.status === 'missing') {
    const def = getDefaultDigestConfig();
    atomicWriteJson(configFile, def, { backup: false });
    return def;
  }
  if (!res.ok) {
    throw createCorruptDataError('简报配置文件', res, {
      code: 'DATA_FILE_CORRUPT',
      filePath: configFile
    });
  }
  return { ...getDefaultDigestConfig(), ...res.data };
}

function writeDigestConfig(cfg) {
  ensureDirs();
  const configFile = getDigestConfigFile();
  const current = readDigestConfig();
  const merged = { ...current, ...cfg };
  if (merged.showTotalMarketValue !== undefined) {
    merged.showTotalMarketValue = Boolean(merged.showTotalMarketValue);
  }
  atomicWriteJson(configFile, merged, {
    backup: true,
    maxBackups: DEFAULT_BACKUP_KEEP
  });
  return merged;
}

function getBeijingTimeParts(date = new Date(), overrides) {
  const parts = getBeijingParts(date);
  const session = getMarketSession(date, overrides);
  const isWeekday = !parts.isWeekend;
  return {
    dateStr: parts.dateStr,
    timeStr: parts.timeStr,
    hhmm: parts.colonHhmm,
    isWeekday,
    weekday: parts.weekday,
    isTradingDay: session.isTradingDay,
    holidayName: session.holidayName
  };
}

function shouldAutoRunDigest(cfg, bj) {
  if (!cfg || !cfg.autoRunEnabled) return false;
  if (!bj || !bj.dateStr || !bj.hhmm) return false;
  const weekdaysOnly = cfg.weekdaysOnly !== false;
  if (weekdaysOnly) {
    const trading = typeof bj.isTradingDay === 'boolean' ? bj.isTradingDay : Boolean(bj.isWeekday);
    if (!trading) return false;
  }
  if (cfg.lastRunDate === bj.dateStr) return false;
  const target = /^\d{2}:\d{2}$/.test(cfg.scheduleTime || '') ? cfg.scheduleTime : '15:05';
  return bj.hhmm >= target;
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
    const validCatalog = (catalogQuotes || []).filter(
      q => isValidLiveQuote(q) && !q.isIndex && Number.isFinite(Number(q.changePct))
    );
    if (validCatalog.length === 0) {
      return {
        scope: '内置核心股池 (无可用行情)',
        sampleCount: 0,
        up: 0,
        down: 0,
        flat: 0,
        limitUp: 0,
        limitDown: 0,
        sampleAmountYi: 0,
        source: 'no_data'
      };
    }
    let up = 0;
    let down = 0;
    let flat = 0;
    let limitUp = 0;
    let limitDown = 0;
    let sampleAmountYi = 0;
    for (const q of validCatalog) {
      sampleAmountYi += (Number(q.amount) || 0) / 1e8;
      const pct = Number(q.changePct);
      if (pct > 0) up++;
      else if (pct < 0) down++;
      else flat++;
      if (pct >= 9.8) limitUp++;
      if (pct <= -9.8) limitDown++;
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

function isValidLiveQuote(q) {
  return Boolean(
    q &&
    q.source !== 'sim' &&
    q.source !== 'no_data' &&
    Number.isFinite(Number(q.price)) &&
    Number(q.price) > 0
  );
}

function formatSignPct(val) {
  if (val === null || val === undefined || val === '' || !Number.isFinite(Number(val))) return 'no_data';
  const n = Number(val);
  return `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`;
}

function formatMoney(val) {
  if (val === null || val === undefined || val === '' || !Number.isFinite(Number(val))) return 'no_data';
  const n = Number(val);
  return `¥${n.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatSignedMoney(val) {
  if (val === null || val === undefined || val === '' || !Number.isFinite(Number(val))) return 'no_data';
  const n = Number(val);
  return `${n >= 0 ? '+' : ''}${formatMoney(n)}`;
}

function buildLinkageSectionMarkdown(linkage) {
  const modeMap = {
    preopen: '盘前/隔夜',
    intraday: '盘中印证',
    holiday: '休市参考',
    afterhours: '盘后参考'
  };
  const lines = [];
  lines.push('## 隔夜联动');
  if (!linkage || typeof linkage !== 'object') {
    lines.push('- **开盘情绪**：数据不足');
    lines.push('- *隔夜信号只解释开盘情绪，不代表全天方向*');
    return lines.join('\n');
  }
  const modeText = modeMap[linkage.mode] || linkage.mode || '—';
  const asOfText = linkage.asOf || '暂无时点';
  lines.push(`- **时段口径**：${modeText} | **开盘情绪**：**${linkage.sentiment || '数据不足'}** | **数据时点**：${asOfText}`);
  const reasons = Array.isArray(linkage.reasons) ? linkage.reasons : [];
  if (reasons.length > 0) {
    lines.push(`- **依据条目**：${reasons.join('；')}`);
  }
  const assets = Array.isArray(linkage.assets) ? linkage.assets : [];
  if (assets.length > 0) {
    lines.push('');
    lines.push('| 资产 | 最新价 | 涨跌幅 | 来源 |');
    lines.push('| --- | ---: | ---: | --- |');
    for (const a of assets) {
      const priceStr = Number.isFinite(Number(a.price)) ? Number(a.price).toFixed(a.id === 'USDCNH' ? 4 : 2) : 'no_data';
      const hasBp = a.dailyBp !== null && a.dailyBp !== undefined && Number.isFinite(Number(a.dailyBp));
      const hasPct = a.changePct !== null && a.changePct !== undefined && Number.isFinite(Number(a.changePct));
      const bpText = hasBp ? `${Number(a.dailyBp) > 0 ? '+' : ''}${a.dailyBp}bp` : '';
      const changeText = hasPct
        ? `${formatSignPct(a.changePct)}${bpText ? ` (${bpText})` : ''}`
        : (bpText || 'no_data');
      lines.push(`| ${a.name} (${a.id}) | ${priceStr} | ${changeText} | ${a.source || '—'} |`);
    }
  }
  lines.push(`- *${linkage.disclaimer || '隔夜信号只解释开盘情绪，不代表全天方向'}*`);
  return lines.join('\n');
}

function buildAiHeadlinesSectionMarkdown(headlines) {
  if (!Array.isArray(headlines) || headlines.length === 0) return '';
  const valid = headlines
    .filter(h => h && typeof h === 'object' && typeof h.title === 'string' && h.title.trim())
    .slice(0, 3);
  if (valid.length === 0) return '';

  const lines = ['## 当日 AI 头条（AIHOT）'];
  for (let i = 0; i < valid.length; i++) {
    const item = valid[i];
    const cleanTitle = item.title.trim().replace(/[\r\n]+/g, ' ');
    const mdTitle = cleanTitle.replace(/\[/g, '\\[').replace(/\]/g, '\\]');
    const src = typeof item.source === 'string' && item.source.trim()
      ? item.source.trim()
      : (item.source && typeof item.source.name === 'string' && item.source.name.trim() ? item.source.name.trim() : 'AIHOT');
    const safeUrl = sanitizeHttpUrl(item.url || item.links?.original || item.links?.aihot || '');
    if (safeUrl) {
      lines.push(`${i + 1}. [${mdTitle}](${safeUrl}) — ${src}`);
    } else {
      lines.push(`${i + 1}. ${cleanTitle} — ${src}`);
    }
  }
  lines.push('- *数据来源：[AIHOT](https://aihot.news)*');
  return lines.join('\n');
}

function buildSignalEventsSectionMarkdown(summary) {
  if (!summary || typeof summary !== 'object') return '';
  const lines = ['### 🧾 当日信号事件摘要（滚动保留 90 天）'];
  if (summary.status === 'error') {
    lines.push(`- 事件日志读取失败：${summary.error || '未知错误'}${summary.quarantinedPath ? `（已隔离至 ${summary.quarantinedPath}）` : ''}`);
    return lines.join('\n');
  }
  if (summary.status === 'empty' || !(summary.hitCount > 0)) {
    lines.push(`- ${summary.date || '今日'} 暂无落盘信号事件。`);
    return lines.join('\n');
  }
  lines.push(`- **日期**：${summary.date} | **命中记录**：${summary.hitCount} 条（去重 ${summary.uniqueSymbolCount} 只） | **共振标的**：${summary.resonanceCount} 只`);
  const topSymbols = Array.isArray(summary.topSymbols) ? summary.topSymbols : [];
  if (topSymbols.length > 0) {
    lines.push('- **Top 标的（共振置顶）**：');
    for (const item of topSymbols) {
      const resTag = item.isResonance ? `🔥 ${item.hitCount}共振` : '单策略';
      const scrList = Array.isArray(item.matchedScreeners) && item.matchedScreeners.length > 0
        ? item.matchedScreeners.join(' + ')
        : '—';
      const scoreText = Number.isFinite(Number(item.score)) ? `${Number(item.score) >= 0 ? '+' : ''}${item.score}` : '--';
      lines.push(`  - **[${resTag}] ${item.name} (${item.code})** — 评分 ${scoreText} · ${scrList} · 来源 ${item.source || 'no_data'}`);
    }
  }
  return lines.join('\n');
}

function buildDigestMarkdown(report) {
  const lines = [];
  lines.push(`# 📊 A股每日市场复盘与选股简报 (${report.date})`);
  lines.push(`> 生成时间：${report.generatedAtLocal} (北京时间) | 触发方式：${report.trigger === 'auto' ? '收盘后自动执行' : '手动触发'}`);
  lines.push('');

  lines.push(buildLinkageSectionMarkdown(report.linkage));
  lines.push('');

  const aiSection = buildAiHeadlinesSectionMarkdown(report.aiHeadlines);
  if (aiSection) {
    lines.push(aiSection);
    lines.push('');
  }

  lines.push('## 一、主要指数表现');
  lines.push('| 指数名称 | 最新点位 | 涨跌幅 | 成交额(亿) |');
  lines.push('| --- | ---: | ---: | ---: |');
  for (const idx of report.indices) {
    if (idx.source === 'no_data' || !Number.isFinite(Number(idx.price))) {
      lines.push(`| ${idx.name} (${idx.code}) | no_data | no_data | no_data |`);
    } else {
      const amtText = Number.isFinite(Number(idx.amountYi)) ? Number(idx.amountYi).toFixed(1) : 'no_data';
      lines.push(`| ${idx.name} (${idx.code}) | ${Number(idx.price).toFixed(2)} | ${formatSignPct(idx.changePct)} | ${amtText} |`);
    }
  }
  lines.push('');

  lines.push('## 二、市场广度与板块热点');
  const b = report.breadth;
  lines.push(`- **样本范围**：${b.scope}`);
  if (b.source === 'no_data' || b.sampleCount === 0) {
    lines.push('- **涨跌分布**：no_data');
  } else {
    lines.push(`- **涨跌分布**：上涨 **${b.up}** 家 / 下跌 **${b.down}** 家 / 平盘 **${b.flat}** 家（大涨 ≥9.8%: ${b.limitUp} 家，大跌 ≤-9.8%: ${b.limitDown} 家）`);
    lines.push(`- **样本合计成交额**：${b.sampleAmountYi} 亿元`);
  }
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
  const missingHoldingsCount = Number(p.missingHoldingsCount) || 0;
  if (showMv) {
    if (p.source === 'no_data') {
      lines.push(`- **总资产**：no_data（持仓市值 no_data，可用现金 ${formatMoney(p.cash)}；${missingHoldingsCount || p.holdings.length} 只持仓缺失行情，已排除计算）`);
      lines.push('- **当日参考盈亏**：no_data');
      lines.push('- **累计浮动盈亏**：no_data');
    } else {
      const missingNote = missingHoldingsCount > 0 ? `；另 ${missingHoldingsCount} 只缺失行情已排除` : '';
      lines.push(`- **总资产**：${formatMoney(p.totalAssets)}（持仓市值 ${formatMoney(p.marketValue)}，可用现金 ${formatMoney(p.cash)}${missingNote}）`);
      lines.push(`- **当日参考盈亏**：${p.dayPnl !== null && p.dayPnl !== undefined ? `${formatSignedMoney(p.dayPnl)} (${formatSignPct(p.dayPnlPct)})` : 'no_data'}`);
      lines.push(`- **累计浮动盈亏**：${p.totalPnl !== null && p.totalPnl !== undefined ? `${formatSignedMoney(p.totalPnl)} (${formatSignPct(p.totalPnlPct)})` : 'no_data'}`);
    }
  } else {
    if (p.source === 'no_data') {
      lines.push(`- **仓位占比**：no_data（${missingHoldingsCount || p.holdings.length} 只持仓缺失行情，已排除计算）`);
      lines.push('- **当日参考收益率**：no_data');
      lines.push('- **累计浮动收益率**：no_data');
    } else {
      const posRatio = Number.isFinite(Number(p.totalAssets)) && Number(p.totalAssets) > 0 && Number.isFinite(Number(p.marketValue))
        ? `${((Number(p.marketValue) / Number(p.totalAssets)) * 100).toFixed(1)}%`
        : 'no_data';
      const missingNote = missingHoldingsCount > 0 ? `（不含 ${missingHoldingsCount} 只缺失行情持仓）` : '';
      lines.push(`- **仓位占比**：${posRatio}${missingNote}`);
      lines.push(`- **当日参考收益率**：${formatSignPct(p.dayPnlPct)}`);
      lines.push(`- **累计浮动收益率**：${formatSignPct(p.totalPnlPct)}`);
    }
  }
  if (p.holdings.length > 0) {
    lines.push('');
    lines.push('**持仓明细：**');
    for (const h of p.holdings) {
      if (h.source === 'no_data' || !Number.isFinite(Number(h.price))) {
        if (showMv) {
          lines.push(`- ${h.name} (${h.code})：现价 no_data | 持仓 ${h.shares} 股 | 浮盈 no_data [no_data]`);
        } else {
          lines.push(`- ${h.name} (${h.code})：现价 no_data | 浮动盈亏率 no_data [no_data]`);
        }
      } else if (showMv) {
        lines.push(`- ${h.name} (${h.code})：现价 ¥${Number(h.price).toFixed(2)} (${formatSignPct(h.changePct)}) | 持仓 ${h.shares} 股 | 浮盈 ${formatSignedMoney(h.pnl)}`);
      } else {
        const costTotal = (Number(h.avgCost) || 0) * (Number(h.shares) || 0);
        const pnlPct = costTotal > 0 && Number.isFinite(Number(h.pnl)) ? ((Number(h.pnl) / costTotal) * 100) : null;
        lines.push(`- ${h.name} (${h.code})：现价 ¥${Number(h.price).toFixed(2)} (${formatSignPct(h.changePct)}) | 浮动盈亏率 ${formatSignPct(pnlPct)}`);
      }
    }
  }
  if (report.watchlistSignals.length > 0) {
    lines.push('');
    lines.push('**自选股短线信号：**');
    for (const w of report.watchlistSignals) {
      if (w.source === 'no_data' || !Number.isFinite(Number(w.price))) {
        lines.push(`- ${w.name} (${w.code})：现价 no_data | 信号：**no_data**`);
      } else {
        const sigText = w.action === 'no_data' ? '**no_data**' : `**${w.action}** (评分 ${w.score ?? '--'}, RSI6 ${w.rsi6 ?? '--'})`;
        lines.push(`- ${w.name} (${w.code})：¥${Number(w.price).toFixed(2)} (${formatSignPct(w.changePct)}) | 信号：${sigText}`);
      }
    }
  }
  lines.push('');

  lines.push('## 四、自定义选股器今日命中');
  const eventSummaryMd = buildSignalEventsSectionMarkdown(report.signalEventSummary);
  if (eventSummaryMd) {
    lines.push(eventSummaryMd);
    lines.push('');
  }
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
      const srcTag = sr.source === 'no_data' ? ' · 数据源 no_data' : '';
      lines.push(`### 🔍 ${sr.screenerName}（命中 ${sr.matchedCount} 只 / 扫描 ${sr.scannedCount} 只${srcTag}）`);
      if (sr.description) lines.push(`> ${sr.description}`);
      if (sr.source === 'no_data') {
        lines.push('- 数据源不可用 (no_data)，未产出有效选股结果。');
      } else if (sr.results.length === 0) {
        lines.push('- 今日无符合条件的标的。');
      } else {
        lines.push('| 代码 | 名称 | 板块 | 现价 | 涨跌幅 | 信号 | RSI6 | 量比 |');
        lines.push('| --- | --- | --- | ---: | ---: | --- | ---: | ---: |');
        for (const r of sr.results.slice(0, 12)) {
          const priceStr = Number.isFinite(Number(r.price)) ? Number(r.price).toFixed(2) : 'no_data';
          lines.push(`| ${r.code} | ${r.name} | ${r.board} | ${priceStr} | ${formatSignPct(r.changePct)} | ${r.action}(${r.score ?? '--'}) | ${r.rsi6 ?? '--'} | ${r.volumeRatio ?? '--'} |`);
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
  const liveMap = live?.map instanceof Map ? live.map : new Map();
  const liveSource = live?.source;
  const getLiveQ = sym => {
    const q = liveMap.get(sym);
    if (!isValidLiveQuote(q)) return null;
    const resolvedSource = q.source || (liveSource && liveSource !== 'sim' && liveSource !== 'no_data' ? liveSource : 'no_data');
    if (resolvedSource === 'sim' || resolvedSource === 'no_data') return null;
    return q.source ? q : { ...q, source: resolvedSource };
  };

  const indices = INDEX_SYMBOLS.map(sym => {
    const q = getLiveQ(sym);
    if (!q) {
      const meta = STOCK_MAP.get(sym);
      return {
        symbol: sym,
        code: sym.slice(2),
        name: meta?.name || sym,
        price: null,
        change: null,
        changePct: null,
        amountYi: null,
        source: 'no_data'
      };
    }
    const amt = Number(q.amount);
    return {
      symbol: sym,
      code: q.code || sym.slice(2),
      name: q.name || STOCK_MAP.get(sym)?.name || sym,
      price: Number(q.price),
      change: Number.isFinite(Number(q.change)) ? Number(q.change) : null,
      changePct: Number.isFinite(Number(q.changePct)) ? Number(q.changePct) : null,
      amountYi: Number.isFinite(amt) ? Number((amt / 1e8).toFixed(1)) : null,
      source: q.source
    };
  });

  // Portfolio summary (exclude holdings without valid live quote)
  let marketValueSum = 0;
  let dayPnlSum = 0;
  let prevMarketValueSum = 0;
  let totalCostSum = 0;
  let pricedHoldingsCount = 0;
  let dayPricedCount = 0;
  let missingHoldingsCount = 0;
  const holdingsList = portfolio.holdings || [];

  const holdingsSummary = holdingsList.map(h => {
    const sym = normalizeSymbol(h.symbol);
    const q = sym ? getLiveQ(sym) : null;
    const shares = Number(h.shares) || 0;
    const avgCost = Number(h.avgCost) || 0;
    if (!q) {
      missingHoldingsCount += 1;
      return {
        symbol: sym || h.symbol,
        code: sym ? sym.slice(2) : String(h.symbol || ''),
        name: h.name || STOCK_MAP.get(sym)?.name || h.symbol,
        shares,
        avgCost,
        price: null,
        changePct: null,
        marketValue: null,
        pnl: null,
        source: 'no_data'
      };
    }
    const price = Number(q.price);
    const mv = price * shares;
    const cost = avgCost * shares;
    const pnl = mv - cost;
    const prevClose = Number(q.prevClose);
    const hasPrevClose = Number.isFinite(prevClose) && prevClose > 0;
    pricedHoldingsCount += 1;
    marketValueSum += mv;
    totalCostSum += cost;
    if (hasPrevClose) {
      dayPnlSum += (price - prevClose) * shares;
      prevMarketValueSum += prevClose * shares;
      dayPricedCount += 1;
    }
    return {
      symbol: sym,
      code: q.code || sym.slice(2),
      name: q.name || h.name,
      shares,
      avgCost,
      price,
      changePct: Number.isFinite(Number(q.changePct)) ? Number(q.changePct) : null,
      marketValue: Number(mv.toFixed(2)),
      pnl: Number(pnl.toFixed(2)),
      source: q.source
    };
  });

  const cash = Number(portfolio.cash) || 0;
  let totalAssets = null;
  let marketValue = null;
  let dayPnl = null;
  let dayPnlPct = null;
  let totalPnl = null;
  let totalPnlPct = null;
  let portfolioSource = 'no_data';

  if (holdingsList.length === 0) {
    marketValue = 0;
    totalAssets = Number(cash.toFixed(2));
    dayPnl = 0;
    dayPnlPct = 0;
    totalPnl = 0;
    totalPnlPct = 0;
    portfolioSource = 'empty';
  } else if (pricedHoldingsCount > 0) {
    marketValue = Number(marketValueSum.toFixed(2));
    totalAssets = Number((cash + marketValueSum).toFixed(2));
    const hasDayPnl = dayPricedCount > 0 && prevMarketValueSum > 0;
    dayPnl = hasDayPnl ? Number(dayPnlSum.toFixed(2)) : null;
    dayPnlPct = hasDayPnl ? Number(((dayPnlSum / prevMarketValueSum) * 100).toFixed(2)) : null;
    totalPnl = Number((marketValueSum - totalCostSum).toFixed(2));
    totalPnlPct = totalCostSum > 0 ? Number(((totalPnl / totalCostSum) * 100).toFixed(2)) : 0;
    const pricedSources = [...new Set(holdingsSummary.filter(h => h.source !== 'no_data').map(h => h.source))];
    portfolioSource = missingHoldingsCount > 0
      ? 'partial'
      : (pricedSources.length === 1 ? pricedSources[0] : 'mixed');
  }

  // Watchlist signals
  const watchlistSignals = [];
  for (const sym of watchSyms.slice(0, 20)) {
    const q = getLiveQ(sym);
    if (!q) {
      const meta = STOCK_MAP.get(sym);
      watchlistSignals.push({
        symbol: sym,
        code: sym.slice(2),
        name: meta?.name || sym,
        price: null,
        changePct: null,
        score: null,
        action: 'no_data',
        actionLevel: 'neutral',
        rsi6: null,
        source: 'no_data'
      });
      continue;
    }
    try {
      const klineRes = await fetchKlineBars(sym, '101', 60);
      if (klineRes?.source === 'sim' || klineRes?.source === 'no_data') {
        watchlistSignals.push({
          symbol: sym,
          code: q.code || sym.slice(2),
          name: q.name,
          price: q.price,
          changePct: q.changePct,
          score: null,
          action: 'no_data',
          actionLevel: 'neutral',
          rsi6: null,
          source: q.source,
          klineSource: klineRes.source
        });
        continue;
      }
      const micro = recordTickAndGetMicrostructure(q);
      const analysis = analyzeShortTermSignals(klineRes.bars, micro);
      watchlistSignals.push({
        symbol: sym,
        code: q.code || sym.slice(2),
        name: q.name,
        price: q.price,
        changePct: q.changePct,
        score: analysis.score,
        action: analysis.action,
        actionLevel: analysis.actionLevel,
        rsi6: analysis.indicators?.rsi6 ?? null,
        source: q.source
      });
    } catch {
      watchlistSignals.push({
        symbol: sym,
        code: q.code || sym.slice(2),
        name: q.name,
        price: q.price,
        changePct: q.changePct,
        score: null,
        action: 'no_data',
        actionLevel: 'neutral',
        rsi6: null,
        source: q.source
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
  const catalogQuotes = catalogNonIndex.slice(0, 30).map(getLiveQ).filter(Boolean);
  const breadth = await fetchMarketBreadth(catalogQuotes);

  // Run enabled screeners included in digest
  const screeners = readScreeners().filter(s => s.enabled && s.includeInDigest);
  const recordEventsFn = typeof deps?.recordSignalEvents === 'function'
    ? deps.recordSignalEvents
    : recordScreenerRunEvents;
  const getSummaryFn = typeof deps?.getSignalEventSummary === 'function'
    ? deps.getSignalEventSummary
    : getDailySignalEventSummary;

  const screenerResults = [];
  let signalEventError = null;
  for (const scr of screeners) {
    const res = await runScreener(scr, { ...deps, portfolio });
    screenerResults.push(res);
    try {
      recordEventsFn(res);
    } catch (err) {
      console.error('[Digest] Failed to record signal events:', err?.message || err);
      signalEventError = {
        status: 'error',
        date: bj.dateStr,
        error: err?.message || String(err),
        dataCorrupt: Boolean(err?.dataCorrupt),
        quarantinedPath: err?.quarantinedPath || null,
        latestBackup: err?.latestBackup || null
      };
    }
  }

  let signalEventSummary;
  if (signalEventError) {
    signalEventSummary = signalEventError;
  } else {
    try {
      signalEventSummary = getSummaryFn(bj.dateStr);
    } catch (err) {
      console.error('[Digest] Failed to read signal event summary:', err?.message || err);
      signalEventSummary = {
        status: 'error',
        date: bj.dateStr,
        error: err?.message || String(err),
        dataCorrupt: Boolean(err?.dataCorrupt),
        quarantinedPath: err?.quarantinedPath || null,
        latestBackup: err?.latestBackup || null
      };
    }
  }

  const macroStateProvider = typeof deps?.getMacroState === 'function' ? deps.getMacroState : getMacroState;
  const linkage = buildLinkageBrief(macroStateProvider());

  let aiHeadlines = [];
  try {
    const aiProvider = typeof deps?.getAiHeadlines === 'function' ? deps.getAiHeadlines : getTopAiHeadlines;
    const rawHeadlines = aiProvider(3);
    if (Array.isArray(rawHeadlines)) {
      aiHeadlines = rawHeadlines
        .filter(h => h && typeof h === 'object' && typeof h.title === 'string' && h.title.trim())
        .slice(0, 3);
    }
  } catch {
    aiHeadlines = [];
  }

  const report = {
    id: bj.dateStr,
    date: bj.dateStr,
    generatedAt: new Date().toISOString(),
    generatedAtLocal: `${bj.dateStr} ${bj.timeStr}`,
    trigger,
    showTotalMarketValue: config.showTotalMarketValue !== false,
    linkage,
    ...(aiHeadlines.length > 0 ? { aiHeadlines } : {}),
    indices,
    breadth,
    sectors,
    portfolioSummary: {
      totalAssets,
      marketValue,
      cash: Number(cash.toFixed(2)),
      dayPnl,
      dayPnlPct,
      totalPnl,
      totalPnlPct,
      source: portfolioSource,
      pricedHoldingsCount,
      missingHoldingsCount,
      holdings: holdingsSummary
    },
    watchlistSignals,
    screenerResults,
    signalEventSummary
  };

  report.markdown = buildDigestMarkdown(report);
  report.delivery = await sendDigestWebhook(config, report);

  // Persist JSON & Markdown（按日期命名的历史简报归档，仅原子写不做滚动备份）
  const reportsDir = getReportsDir();
  const jsonPath = path.join(reportsDir, `${bj.dateStr}.json`);
  const mdPath = path.join(reportsDir, `${bj.dateStr}.md`);
  atomicWriteJson(jsonPath, report, { backup: false });
  atomicWriteText(mdPath, report.markdown, { backup: false });

  writeDigestConfig({
    ...config,
    lastRunDate: bj.dateStr,
    lastRunAt: report.generatedAt
  });

  return report;
}

function listDigestReports() {
  ensureDirs();
  const reportsDir = getReportsDir();
  const files = fs.readdirSync(reportsDir)
    .filter(f => f.endsWith('.json'))
    .sort()
    .reverse();

  return files.slice(0, 30).map(f => {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(reportsDir, f), 'utf8'));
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
  const filePath = path.join(getReportsDir(), `${safeId}.json`);
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function startDigestScheduler(deps) {
  let running = false;
  const tick = async () => {
    if (running) return;
    let cfg;
    let bj;
    try {
      cfg = readDigestConfig();
      bj = getBeijingTimeParts();
    } catch (err) {
      console.error('[DigestScheduler] Failed to read digest config:', err?.message || err);
      return;
    }
    if (!shouldAutoRunDigest(cfg, bj)) return;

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
  getBeijingTimeParts,
  shouldAutoRunDigest,
  buildLinkageSectionMarkdown,
  buildAiHeadlinesSectionMarkdown,
  buildSignalEventsSectionMarkdown,
  buildDigestMarkdown
};
