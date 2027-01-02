'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  AIHOT_HOT_TOPICS_URL,
  AIHOT_SELECTED_ITEMS_URL,
  AIHOT_HEADERS,
  MIN_POLL_INTERVAL_MS,
  clampPollIntervalMs,
  sanitizeHttpUrl,
  tagAShareRelevance,
  parseHotTopicsPayload,
  parseItemsPayload,
  createAihotMonitor
} = require('../aihotMonitor');

const {
  getSourceEntry,
  resetSourceDiagnosticsForTests
} = require('../datasourceDiagnostics');

const {
  buildAiHeadlinesSectionMarkdown
} = require('../digestEngine');

function makeResponse({ status = 200, json = null, headers = {} } = {}) {
  const headerMap = new Map(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])
  );
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get: name => headerMap.get(String(name).toLowerCase()) || null
    },
    json: async () => json
  };
}

function sampleHotTopics(etag = '"ht-v1"') {
  return {
    etag,
    body: {
      schemaVersion: '2.0.0',
      count: 3,
      items: [
        {
          rank: 1,
          id: 't1',
          storyPublicId: 's1',
          title: 'OpenAI 发布新办公工具',
          source: { name: 'TechCrunch' },
          links: {
            aihot: 'https://aihot.news/story/s1',
            original: 'https://techcrunch.com/a1',
            story: 'https://aihot.news/story/s1'
          },
          sourceCount: 5,
          signalCount: 12,
          latestAt: '2027-01-02T01:00:00.000Z'
        },
        {
          rank: 2,
          id: 't2',
          storyPublicId: 's2',
          title: 'NVIDIA 宣布新一代 GPU 算力集群',
          source: { name: 'Reuters' },
          links: {
            aihot: 'https://aihot.news/story/s2',
            original: 'https://reuters.com/a2',
            story: 'https://aihot.news/story/s2'
          },
          sourceCount: 8,
          signalCount: 20,
          latestAt: '2027-01-02T02:00:00.000Z'
        },
        {
          rank: 3,
          id: 't3',
          storyPublicId: 's3',
          title: 'deepseek 与华为昇腾完成适配',
          source: { name: '36Kr' },
          links: {
            aihot: 'https://aihot.news/story/s3',
            original: null,
            story: 'https://aihot.news/story/s3'
          },
          sourceCount: 4,
          signalCount: 9,
          latestAt: '2027-01-02T01:30:00.000Z'
        }
      ]
    }
  };
}

function sampleItems(etag = '"it-v1"') {
  return {
    etag,
    body: {
      schemaVersion: '2.0.0',
      query: { mode: 'selected', window: '24h', limit: 20 },
      items: [
        {
          id: 'i1',
          title: 'Product management workflow update',
          originalTitle: 'Product management workflow update',
          summary: 'A general note with no AI chain keyword.',
          source: { name: 'Blog' },
          links: {
            aihot: 'https://aihot.news/item/i1',
            original: 'https://example.com/i1'
          },
          publishedAt: '2027-01-02T02:10:00.000Z',
          discoveredAt: '2027-01-02T02:12:00.000Z'
        },
        {
          id: 'i2',
          title: '智谱与月之暗面加速布局 ai agent',
          originalTitle: 'Kimi & GLM Agent push',
          summary: '关注大模型与具身机器人应用落地。',
          source: { name: '晚点' },
          links: {
            aihot: 'https://aihot.news/item/i2',
            original: 'https://example.com/i2'
          },
          publishedAt: '2027-01-02T01:50:00.000Z',
          discoveredAt: '2027-01-02T01:55:00.000Z'
        }
      ],
      page: { hasMore: false }
    }
  };
}

// --- 1. A股AI链打标与相关优先排序 ---

test('tagAShareRelevance 中英文大小写不敏感打标，且避免 management 误命中 Agent', () => {
  const hitCn = tagAShareRelevance({ title: '华为昇腾出口管制与算力芯片进展' });
  assert.equal(hitCn.aShareRelevant, true);
  assert.ok(hitCn.matchedKeywords.includes('华为'));
  assert.ok(hitCn.matchedKeywords.includes('昇腾'));
  assert.ok(hitCn.matchedKeywords.includes('出口管制'));
  assert.ok(hitCn.matchedKeywords.includes('算力'));
  assert.ok(hitCn.matchedKeywords.includes('芯片'));

  const hitEn = tagAShareRelevance({ title: 'deepseek vs gpt and claude-4 with nvidia gpu' });
  assert.equal(hitEn.aShareRelevant, true);
  assert.ok(hitEn.matchedKeywords.includes('DeepSeek'));
  assert.ok(hitEn.matchedKeywords.includes('GPT'));
  assert.ok(hitEn.matchedKeywords.includes('Claude'));
  assert.ok(hitEn.matchedKeywords.includes('NVIDIA'));
  assert.ok(hitEn.matchedKeywords.includes('GPU'));

  const hitAgent = tagAShareRelevance({ title: '智能体Agent协同框架发布' });
  assert.equal(hitAgent.aShareRelevant, true);
  assert.ok(hitAgent.matchedKeywords.includes('Agent'));

  const missMgmt = tagAShareRelevance({ title: 'Product management workflow update' });
  assert.equal(missMgmt.aShareRelevant, false);
  assert.deepEqual(missMgmt.matchedKeywords, []);
});

test('parseHotTopicsPayload 与 parseItemsPayload 不删不相关条目且相关优先排序', () => {
  const topics = parseHotTopicsPayload(sampleHotTopics().body);
  assert.equal(topics.length, 3);
  assert.equal(topics[0].id, 't2');
  assert.equal(topics[0].aShareRelevant, true);
  assert.equal(topics[1].id, 't3');
  assert.equal(topics[1].aShareRelevant, true);
  assert.equal(topics[2].id, 't1');
  assert.equal(topics[2].aShareRelevant, false);

  const items = parseItemsPayload(sampleItems().body);
  assert.equal(items.length, 2);
  assert.equal(items[0].id, 'i2');
  assert.equal(items[0].aShareRelevant, true);
  assert.equal(items[1].id, 'i1');
  assert.equal(items[1].aShareRelevant, false);
});

// --- 2. 间隔钳制 >= 5 分钟与请求头约束 ---

test('clampPollIntervalMs 下限钳制 >= 5 分钟，且连续 poll 不会打爆上游', async () => {
  assert.equal(clampPollIntervalMs(1000), MIN_POLL_INTERVAL_MS);
  assert.equal(clampPollIntervalMs(0), MIN_POLL_INTERVAL_MS);
  assert.equal(clampPollIntervalMs(-5), MIN_POLL_INTERVAL_MS);
  assert.equal(clampPollIntervalMs(NaN), MIN_POLL_INTERVAL_MS);
  assert.equal(clampPollIntervalMs(10 * 60 * 1000), 10 * 60 * 1000);

  let nowMs = 1_700_000_000_000;
  const calls = [];
  const monitor = createAihotMonitor({
    pollIntervalMs: 1000, // 应被钳制到 5 分钟
    nowFn: () => nowMs,
    diagnostics: { recordSourceSuccess: () => {}, recordSourceFailure: () => {}, summarizeSourceErrors: () => '' },
    fetchFn: async (url, init) => {
      calls.push({ url, headers: init?.headers || {} });
      if (url === AIHOT_HOT_TOPICS_URL) {
        const s = sampleHotTopics();
        return makeResponse({ status: 200, json: s.body, headers: { etag: s.etag } });
      }
      const s = sampleItems();
      return makeResponse({ status: 200, json: s.body, headers: { etag: s.etag } });
    }
  });

  assert.equal(monitor.getPollIntervalMs(), MIN_POLL_INTERVAL_MS);

  await monitor.poll();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].headers['User-Agent'], AIHOT_HEADERS['User-Agent']);
  assert.equal(calls[0].headers['Accept-Encoding'], AIHOT_HEADERS['Accept-Encoding']);

  // 1 分钟后再次调用：受 5 分钟间隔钳制，不应发起请求
  nowMs += 60 * 1000;
  await monitor.poll();
  assert.equal(calls.length, 2);

  // 满 5 分钟后应再次发起请求
  nowMs += 4 * 60 * 1000;
  await monitor.poll();
  assert.equal(calls.length, 4);
});

// --- 3. ETag 缓存与 304 Not Modified ---

test('ETag 缓存携带 If-None-Match，收到 304 沿用缓存并标记非 stale', async () => {
  resetSourceDiagnosticsForTests();
  let nowMs = 1_700_000_100_000;
  const calls = [];
  let round = 0;

  const monitor = createAihotMonitor({
    nowFn: () => nowMs,
    fetchFn: async (url, init) => {
      calls.push({ url, headers: init?.headers || {} });
      if (round === 0) {
        if (url === AIHOT_HOT_TOPICS_URL) {
          const s = sampleHotTopics();
          return makeResponse({ status: 200, json: s.body, headers: { ETag: s.etag } });
        }
        const s = sampleItems();
        return makeResponse({ status: 200, json: s.body, headers: { ETag: s.etag } });
      }
      return makeResponse({ status: 304, headers: { ETag: url === AIHOT_HOT_TOPICS_URL ? '"ht-v1"' : '"it-v1"' } });
    }
  });

  const first = await monitor.poll();
  assert.equal(first.source, 'AIHOT');
  assert.equal(first.stale, false);
  assert.equal(first.hotTopics.length, 3);
  assert.equal(first.items.length, 2);
  const firstFetchedAt = first.fetchedAt;
  assert.ok(firstFetchedAt);

  // 第二轮满 5 分钟，应带上 If-None-Match，收到 304 后沿用缓存
  round = 1;
  nowMs += MIN_POLL_INTERVAL_MS;
  const second = await monitor.poll();
  const secondCalls = calls.slice(2);
  const htCall = secondCalls.find(c => c.url === AIHOT_HOT_TOPICS_URL);
  const itCall = secondCalls.find(c => c.url === AIHOT_SELECTED_ITEMS_URL);
  assert.equal(htCall.headers['If-None-Match'], '"ht-v1"');
  assert.equal(itCall.headers['If-None-Match'], '"it-v1"');
  assert.equal(second.stale, false);
  assert.equal(second.error, null);
  assert.equal(second.hotTopics.length, 3);
  assert.equal(second.items.length, 2);
  assert.equal(second.fetchedAt, firstFetchedAt);

  const diag = getSourceEntry('aihot', nowMs);
  assert.ok(diag);
  assert.equal(diag.status, 'ok');
});

// --- 4. 失败保留 last-good 并标 stale，登记 datasourceDiagnostics ---

test('拉取失败保留 last-good 数据并标 stale，同时错误写入 datasourceDiagnostics (aihot)', async () => {
  resetSourceDiagnosticsForTests();
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    let nowMs = 1_700_000_200_000;
    let shouldFail = false;

    const monitor = createAihotMonitor({
      nowFn: () => nowMs,
      fetchFn: async url => {
        if (shouldFail) {
          return makeResponse({ status: 406 });
        }
        if (url === AIHOT_HOT_TOPICS_URL) {
          const s = sampleHotTopics();
          return makeResponse({ status: 200, json: s.body, headers: { etag: s.etag } });
        }
        const s = sampleItems();
        return makeResponse({ status: 200, json: s.body, headers: { etag: s.etag } });
      }
    });

    const okState = await monitor.poll();
    assert.equal(okState.stale, false);
    assert.equal(okState.hotTopics.length, 3);

    shouldFail = true;
    nowMs += MIN_POLL_INTERVAL_MS;
    const staleState = await monitor.poll();
    assert.equal(staleState.stale, true);
    assert.equal(staleState.hotTopics.length, 3, '失败应保留上次成功的 hotTopics');
    assert.equal(staleState.items.length, 2, '失败应保留上次成功的 items');
    assert.equal(staleState.fetchedAt, okState.fetchedAt);
    assert.ok(staleState.error && staleState.error.includes('406'));

    const diag = getSourceEntry('aihot', nowMs);
    assert.ok(diag);
    assert.equal(diag.status, 'error');
    assert.equal(diag.label, 'AIHOT');
    assert.equal(diag.lastError.httpStatus, 406);
  } finally {
    console.warn = origWarn;
  }
});

test('空状态首次失败后，5 分钟内的重复 poll 仍受间隔钳制不打爆上游', async () => {
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    let nowMs = 1_700_000_300_000;
    let calls = 0;
    const monitor = createAihotMonitor({
      nowFn: () => nowMs,
      fetchFn: async () => {
        calls += 1;
        throw new Error('network down');
      }
    });

    await monitor.poll();
    assert.equal(calls, 2);

    nowMs += 30 * 1000;
    const retry = await monitor.poll();
    assert.equal(calls, 2, '失败后未满 5 分钟不应再次打上游');
    assert.equal(retry.stale, true);
    assert.equal(retry.hotTopics.length, 0);
  } finally {
    console.warn = origWarn;
  }
});

// --- 5. 防御式解析与链接协议校验 ---

test('防御式解析：字段缺失、类型异常、非法链接不抛错并降级展示', () => {
  assert.equal(sanitizeHttpUrl('javascript:alert(1)'), null);
  assert.equal(sanitizeHttpUrl('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(sanitizeHttpUrl('not a url'), null);
  assert.equal(sanitizeHttpUrl('https://aihot.news/topic/1'), 'https://aihot.news/topic/1');
  assert.equal(sanitizeHttpUrl('http://example.com/path'), 'http://example.com/path');

  const weirdTopics = parseHotTopicsPayload({
    items: [
      null,
      'string-entry',
      123,
      {},
      { title: '只有标题的条目' },
      {
        id: 42,
        rank: 'not-a-number',
        title: '恶意链接降级',
        source: 999,
        links: {
          original: 'javascript:alert(1)',
          aihot: 'https://aihot.news/topic/42'
        },
        sourceCount: 'abc',
        latestAt: 'invalid-date'
      }
    ]
  });

  assert.equal(weirdTopics.length, 2);
  assert.equal(weirdTopics[0].title, '只有标题的条目');
  assert.equal(weirdTopics[0].source.name, '未知来源');
  assert.equal(weirdTopics[0].links.original, null);
  assert.equal(weirdTopics[0].latestAt, null);

  assert.equal(weirdTopics[1].id, '42');
  assert.equal(weirdTopics[1].links.original, null);
  assert.equal(weirdTopics[1].links.aihot, 'https://aihot.news/topic/42');
  assert.equal(weirdTopics[1].url, 'https://aihot.news/topic/42');
  assert.equal(weirdTopics[1].sourceCount, null);
  assert.equal(weirdTopics[1].latestAt, null);

  assert.deepEqual(parseHotTopicsPayload(null), []);
  assert.deepEqual(parseItemsPayload({ items: 'bad' }), []);
});

// --- 6. Top3 头条与 digest Markdown 引用 ---

test('getTopAiHeadlines 与 buildAiHeadlinesSectionMarkdown 正常输出及空值省略', async () => {
  const monitor = createAihotMonitor({
    fetchFn: async url => {
      if (url === AIHOT_HOT_TOPICS_URL) {
        const s = sampleHotTopics();
        return makeResponse({ status: 200, json: s.body });
      }
      const s = sampleItems();
      return makeResponse({ status: 200, json: s.body });
    }
  });

  assert.deepEqual(monitor.getTopAiHeadlines(3), []);
  assert.equal(buildAiHeadlinesSectionMarkdown([]), '');
  assert.equal(buildAiHeadlinesSectionMarkdown(null), '');

  await monitor.poll();
  const top3 = monitor.getTopAiHeadlines(3);
  assert.equal(top3.length, 3);
  assert.equal(top3[0].title, 'NVIDIA 宣布新一代 GPU 算力集群');
  assert.equal(top3[0].source, 'Reuters');
  assert.equal(top3[0].url, 'https://reuters.com/a2');
  // original 为 null 时回退到 links.aihot
  assert.equal(top3[1].url, 'https://aihot.news/story/s3');

  const md = buildAiHeadlinesSectionMarkdown([
    ...top3,
    { title: '应被截断的第四条', source: 'X', url: 'https://example.com/4' }
  ]);
  assert.ok(md.includes('## 当日 AI 头条（AIHOT）'));
  assert.ok(md.includes('[NVIDIA 宣布新一代 GPU 算力集群](https://reuters.com/a2) — Reuters'));
  assert.ok(md.includes('数据来源：[AIHOT](https://aihot.news)'));
  assert.ok(!md.includes('应被截断的第四条'));

  const badUrlMd = buildAiHeadlinesSectionMarkdown([
    { title: '危险链接标题', source: 'Test', url: 'javascript:alert(1)' }
  ]);
  assert.ok(!badUrlMd.includes('javascript:'));
  assert.ok(badUrlMd.includes('1. 危险链接标题 — Test'));
});
