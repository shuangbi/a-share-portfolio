---
name: a-share-review
description: >-
  A-share post-market review, breakout/pullback pattern recognition, and interactive K-line visualization skill.
  Use when the user asks to review a stock ("复盘 688046", "看看这只股怎么选出来"), visualize key K-line phases and indicators,
  or scan for bullish pullback setups ("按复盘模板选股", "多头缩量回踩潜伏").
---

# A-Share Post-Market Review & Pattern Screening

Use this workflow whenever the user asks to review an A-share stock, visualize its K-line structure with indicator annotations, or run post-market pullback screening against the local `http://localhost:3456` service.

## 1. Gather Live Data from the Local Server

Query `http://localhost:3456` (using Node `fetch` with `BypassSandbox: true` if needed) before analyzing:
- **Orderbook & Volume Forecast**: `GET /api/orderbook?symbol=<sym>` (price, `changePct`, `amountYi`, `outerVol`, `innerVol`, `imbalancePct`, `volumeForecast`)
- **Daily & Intraday K-Lines**:
  - `GET /api/kline?symbol=<sym>&period=101&count=30` (Daily structure, `MA5/10/20`, `BOLL(20,2)`, `RSI6/14`, `MACD`, `analysis`)
  - `GET /api/kline?symbol=<sym>&period=15&count=60` (15-min intraday rhythm & `B/S` markers)
- **Portfolio & Trades (if held)**: `GET /api/portfolio` (current `shares`, `avgCost`, `trades` for `sym`)

Never invent prices, volumes, or indicator values; cite only what was returned.

## 2. Identify the 4-Stage Trend & Pullback Structure

Evaluate the daily bars against the textbook **Bullish MA Pullback (多头缩量回踩)** template:
1. **Stage ① 缩量横盘蓄势**: Narrow-range consolidation with contracting volume and converging `MA5/MA10/MA20` / tight `BOLL`.
2. **Stage ② 放量推升突破**: Volume expansion (`>= 1.5x` recent average) breaking above consolidation, establishing `MA5 > MA10 > MA20`.
3. **Stage ★ 复盘潜伏点 (缩量回踩不破)**: Pullback to `MA5` or `MA10` with volume contracting (`<= 60%` of prior surge bar), small candle/doji closing above `MA5/MA10`, and `RSI6` in `45–72` (not overheated `>= 80`).
4. **Stage ③ 放量起爆确认**: Next-day volume expansion breaking above the pullback day's high with price holding above intraday VWAP.

For held-stock execution reviews, also compare:
- `outerVol` vs `innerVol` (active buying vs selling pressure)
- `volumeForecast.paceRatio` and `projectedAmountYi`
- Entry/exit timing relative to `MA5/MA10`, `BOLL` upper/mid bands, and intraday `VWAP`.

## 3. Generate Interactive K-Line Chart (`generative_ui`)

When the user asks for a chart or visual review:
1. Follow the `generative_ui` skill constraints (`tailwindcss.min.js`, semantic CSS variables `var(--foreground)`, `var(--muted-foreground)`, `var(--card-border)`, `var(--primary)`, minimum `12px` text, compact `<= 430px` height for inline embed).
2. Save an HTML artifact `<sym>_kline_review.html` in the conversation's artifact directory (`UserFacing: true, RequestFeedback: false`) and embed it with `<agent-embed src="file:///..."></agent-embed>`.
3. Include:
   - Real daily candlesticks + volume bars
   - Toggleable `MA5/10/20` and `BOLL(20,2)` overlays
   - Mouse-hover crosshair updating a live HUD (`日期 收盘 涨跌幅 量 MA5 MA10 MA20`)
   - Direct callout badges on the chart for Stage ①, Stage ②, Stage ★ (`缩量踩MA5`), Stage ③ (`放量起爆`), and any user `首次B / B / S / T买 / T卖` trades.

## 4. Explicit Buy/Sell Verdict & Timing — Dual Standard (Mandatory)

Every stock review **must** output explicit, unambiguous actionable verdicts under **both** standards below (never leave vague "watch closely" language):

### Standard A: 波段 / 新开仓模式（以日线为主周期）
- **Primary Basis**: Daily `MA5/10/20` alignment, `BOLL(20,2)` upper/mid/lower bands, daily `RSI6/14`, box position, and daily volume ratio.
- **Required Output**:
  1. **明确结论（三选一 + 建议仓位）**：`建议买入/潜伏 (X成)` / `建议观望/等待确认 (空仓)` / `建议减仓/高抛防守`。
  2. **右侧稳健买点（优先）**：需要放量突破并站稳哪条日线均线或前高价位（及量能倍数要求）。
  3. **左侧试错买点（如适用）**：缩量回踩日线支撑/BOLL下轨的具体价格带与轻仓上限。
  4. **波段止损位**：有效跌破哪个日线支撑位无条件止损/放弃。

### Standard B: 日内做 T / 超短模式（以 15 分钟 + 分时为主周期）
- **Primary Basis**: 15-min `MA5/10`, 15-min `BOLL` upper/mid/lower bands, 15-min `RSI6`, intraday `VWAP` (分时均价线), `outerVol` vs `innerVol`, `imbalancePct`, and `volumeForecast`.
- **Required Output**:
  1. **明确短线节奏定性**：当前 15 分钟处于多头冲高、回踩支撑、还是弱势破位。
  2. **低吸做 T（先买后卖）时机**：15 分钟回踩下轨/中轨或 `RSI6 ≤ 32` 拐头企稳的具体价格带 + 对应盘中冲高兑现位（如 15m 上轨或分时压力位）。
  3. **高抛做 T（先卖后买）时机**：冲高触及 15m 上轨、或跌破分时均价线且内盘反超外盘时的卖出触发位 + 下方接回支撑位。
  4. **做 T 纪律防线**：明确若跌破支撑位禁止再补仓加码（防止把 T 仓做成套牢仓）。

## 5. Post-Market Screener Criteria (多头缩量回踩潜伏)

When screening or advising how to screen in the app's **选股器**:
- **Universe / Period**: `日K (101)`
- **Trend**: `MA5 > MA10 > MA20` (`maTrend: 'bullish'`)
- **Daily Change**: `-2% ~ +4%` (catch pullback/doji days before breakout)
- **Min Turnover**: `0.8 亿` (avoids missing active Sci-Tech / ChiNext mid-caps before volume surge)
- **RSI6**: `45 ~ 72`
- **Min Score**: `>= 15`
- **Manual 3-Check Filter**:
  1. Up-bars expand volume, pullback bars shrink volume (`阳放阴缩`)
  2. Low touches `MA5`/`MA10` and closes above it (`踩线不破`)
  3. No heavy overhead distribution candle (`无近期巨量套牢阴线`)
