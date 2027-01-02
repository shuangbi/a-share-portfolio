'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  SOURCE_COOLDOWN_MS,
  LOG_THROTTLE_MS,
  createHttpError,
  recordSourceSuccess,
  recordSourceFailure,
  isSourceCoolingDown,
  getCooldownRemainingMs,
  getSourceDiagnostics,
  summarizeSourceErrors,
  getProxyEnvSummary,
  decideProxyAction,
  ensureProxySupport,
  resetSourceDiagnosticsForTests
} = require('../datasourceDiagnostics');

const {
  mergeDatasourceConfig,
  getDatasourceConfigIssues
} = require('../dataSourceBridge');

const {
  mergeMacroConfigWithDefaults
} = require('../macroMonitor');

function makeAbortError(msg = 'The operation was aborted') {
  const err = new Error(msg);
  err.name = 'AbortError';
  return err;
}

function makeConnectError(code) {
  const err = new Error('fetch failed');
  err.cause = { code };
  return err;
}

// --- 1. 三源全失败：分类、摘要与冷却过期 ---

test('三源全失败记录超时/HTTP 403/ECONNREFUSED，摘要准确且冷却过期后自动重试', () => {
  resetSourceDiagnosticsForTests();
  const baseNow = 1_700_000_000_000;
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    recordSourceFailure('tencent', makeAbortError(), { latencyMs: 5003, now: baseNow });
    recordSourceFailure('sina', createHttpError('Sina', 403), { latencyMs: 240, httpStatus: 403, now: baseNow + 10 });
    recordSourceFailure('eastmoney', makeConnectError('ECONNREFUSED'), { latencyMs: 120, now: baseNow + 20 });

    const summary = summarizeSourceErrors(['tencent', 'sina', 'eastmoney']);
    assert.ok(summary.includes('腾讯超时'), `期望包含腾讯超时，实际: ${summary}`);
    assert.ok(summary.includes('新浪 HTTP 403'), `期望包含新浪 HTTP 403，实际: ${summary}`);
    assert.ok(summary.includes('东财') && summary.includes('连接失败'), `期望包含东财连接失败，实际: ${summary}`);
    assert.ok(summary.includes('ECONNREFUSED'), `期望包含 ECONNREFUSED，实际: ${summary}`);

    const list = getSourceDiagnostics(baseNow + 100);
    assert.equal(list.length, 3);
    for (const item of list) {
      assert.equal(item.status, 'error');
      assert.ok(item.cooldownRemainingMs > 0);
      assert.equal(item.consecutiveFailures, 1);
    }

    assert.equal(isSourceCoolingDown('tencent', baseNow + 100), true);
    assert.equal(isSourceCoolingDown('tencent', baseNow + SOURCE_COOLDOWN_MS), false);
    assert.equal(getCooldownRemainingMs('tencent', baseNow + SOURCE_COOLDOWN_MS + 1), 0);
  } finally {
    console.warn = origWarn;
  }
});

// --- 2. 一源成功恢复 ---

test('源失败后成功恢复会清零连续失败与冷却，并不再出现在 summary', () => {
  resetSourceDiagnosticsForTests();
  const baseNow = 1_700_000_010_000;
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    recordSourceFailure('tencent', makeAbortError(), { latencyMs: 5001, now: baseNow });
    recordSourceFailure('sina', createHttpError('Sina', 403), { latencyMs: 300, httpStatus: 403, now: baseNow });
    recordSourceSuccess('sina', { latencyMs: 95, now: baseNow + 1000 });

    const list = getSourceDiagnostics(baseNow + 1000);
    const sina = list.find(x => x.name === 'sina');
    assert.ok(sina);
    assert.equal(sina.status, 'ok');
    assert.equal(sina.consecutiveFailures, 0);
    assert.equal(sina.cooldownRemainingMs, 0);
    assert.equal(sina.lastLatencyMs, 95);
    assert.equal(isSourceCoolingDown('sina', baseNow + 1000), false);

    const summary = summarizeSourceErrors(['tencent', 'sina']);
    assert.ok(summary.includes('腾讯超时'));
    assert.ok(!summary.includes('新浪'));
  } finally {
    console.warn = origWarn;
  }
});

// --- 3. 代理环境变量脱敏与决策分支 ---

test('getProxyEnvSummary 隐藏凭据，非法 URL 返回 set=true 且 host=null', () => {
  const s = getProxyEnvSummary({
    HTTPS_PROXY: 'http://alice:supersecret@127.0.0.1:7890',
    http_proxy: 'http://bob:pw123@proxy.local:8080',
    ALL_PROXY: 'socks5://carol:topsecret@127.0.0.1:1080',
    no_proxy: 'localhost,127.0.0.1',
    NODE_USE_ENV_PROXY: '1'
  });
  const serialized = JSON.stringify(s);
  assert.ok(!serialized.includes('alice'));
  assert.ok(!serialized.includes('supersecret'));
  assert.ok(!serialized.includes('bob'));
  assert.ok(!serialized.includes('pw123'));
  assert.ok(!serialized.includes('carol'));
  assert.ok(!serialized.includes('topsecret'));
  assert.deepEqual(s.httpsProxy, { set: true, protocol: 'http', host: '127.0.0.1', port: '7890' });
  assert.deepEqual(s.httpProxy, { set: true, protocol: 'http', host: 'proxy.local', port: '8080' });
  assert.deepEqual(s.allProxy, { set: true, protocol: 'socks5', host: '127.0.0.1', port: '1080' });
  assert.equal(s.noProxySet, true);
  assert.equal(s.nodeUseEnvProxy, true);

  const lowerAll = getProxyEnvSummary({ all_proxy: 'socks5://dave:pw@127.0.0.1:1081' });
  assert.ok(!JSON.stringify(lowerAll).includes('dave'));
  assert.ok(!JSON.stringify(lowerAll).includes('pw'));
  assert.deepEqual(lowerAll.allProxy, { set: true, protocol: 'socks5', host: '127.0.0.1', port: '1081' });

  const bad = getProxyEnvSummary({ HTTPS_PROXY: 'not-a-valid-url', ALL_PROXY: 'bad-all-proxy' });
  assert.equal(bad.httpsProxy.set, true);
  assert.equal(bad.httpsProxy.host, null);
  assert.equal(bad.allProxy.set, true);
  assert.equal(bad.allProxy.host, null);
});

test('decideProxyAction 覆盖 none / already-applied / undici / reexec / unsupported / reexecGuard', () => {
  const proxyEnv = { HTTPS_PROXY: 'http://127.0.0.1:7890' };
  const allProxyOnlyEnv = { ALL_PROXY: 'socks5://127.0.0.1:1080' };

  assert.equal(
    decideProxyAction({ env: {}, execArgv: [], undiciAvailable: true, envProxyFlagSupported: true }).action,
    'none'
  );
  const allOnlyDecision = decideProxyAction({
    env: allProxyOnlyEnv,
    execArgv: [],
    undiciAvailable: true,
    envProxyFlagSupported: true
  });
  assert.equal(allOnlyDecision.action, 'none');
  assert.equal(allOnlyDecision.reason, '检测到 ALL_PROXY 但 Node 不识别，请改设 HTTPS_PROXY/HTTP_PROXY');

  assert.equal(
    decideProxyAction({ env: { ...proxyEnv, NODE_USE_ENV_PROXY: '1' }, execArgv: [], undiciAvailable: false, envProxyFlagSupported: true }).action,
    'already-applied'
  );
  assert.equal(
    decideProxyAction({ env: proxyEnv, execArgv: ['--use-env-proxy'], undiciAvailable: false, envProxyFlagSupported: true }).action,
    'already-applied'
  );
  assert.equal(
    decideProxyAction({ env: proxyEnv, execArgv: [], undiciAvailable: true, envProxyFlagSupported: true }).action,
    'undici'
  );
  assert.equal(
    decideProxyAction({ env: proxyEnv, execArgv: [], undiciAvailable: false, envProxyFlagSupported: true, reexecGuard: false }).action,
    'reexec'
  );
  assert.equal(
    decideProxyAction({ env: proxyEnv, execArgv: [], undiciAvailable: false, envProxyFlagSupported: true, reexecGuard: true }).action,
    'unsupported'
  );
  assert.equal(
    decideProxyAction({ env: proxyEnv, execArgv: [], undiciAvailable: false, envProxyFlagSupported: false, reexecGuard: false }).action,
    'unsupported'
  );
});

test('ensureProxySupport 仅有 ALL_PROXY 时保持 direct 并给出明确提示', () => {
  const keys = ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'];
  const saved = {};
  for (const k of keys) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  try {
    process.env.ALL_PROXY = 'socks5://alice:secret@127.0.0.1:1080';
    const status = ensureProxySupport();
    assert.equal(status.mode, 'direct');
    assert.equal(status.applied, false);
    assert.equal(status.reexec, false);
    assert.equal(status.hint, '检测到 ALL_PROXY 但 Node 不识别，请改设 HTTPS_PROXY/HTTP_PROXY');
    assert.deepEqual(status.proxyEnv.allProxy, { set: true, protocol: 'socks5', host: '127.0.0.1', port: '1080' });
    assert.ok(!JSON.stringify(status).includes('secret'));
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    resetSourceDiagnosticsForTests();
  }
});

// --- 4. 配置自愈与 allowlist issue ---

test('mergeDatasourceConfig 补齐三源并容错非法输入，getDatasourceConfigIssues 检测非法 URL 不抛错', () => {
  const fromSingle = mergeDatasourceConfig({ quoteProviderOrder: ['sina'] });
  assert.deepEqual(fromSingle.quoteProviderOrder, ['sina', 'tencent', 'eastmoney']);
  assert.deepEqual(fromSingle.klineProviderOrder, ['tencent', 'sina', 'eastmoney']);

  for (const invalidRaw of [null, 'bad', [1, 2, 3]]) {
    const fallback = mergeDatasourceConfig(invalidRaw);
    assert.deepEqual(fallback.quoteProviderOrder, ['tencent', 'sina', 'eastmoney']);
    assert.deepEqual(fallback.klineProviderOrder, ['tencent', 'sina', 'eastmoney']);
  }

  const badCfg = {
    aktoolsUrl: 'http://example.com:8888',
    tdxSectorUrl: 'http://127.0.0.1:5002'
  };
  const issues = getDatasourceConfigIssues(badCfg);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].field, 'aktoolsUrl');
  assert.ok(issues[0].reason.length > 0);
  // 不改写用户原值
  assert.equal(badCfg.aktoolsUrl, 'http://example.com:8888');
});

// --- 5. 日志节流与消息脱敏截断 ---

test('同源同 kind 60 秒内只输出一次 warn，超期或换 kind 会再次输出', () => {
  resetSourceDiagnosticsForTests();
  const baseNow = 1_700_000_020_000;
  const warnings = [];
  const origWarn = console.warn;
  console.warn = msg => warnings.push(String(msg));
  try {
    recordSourceFailure('tencent', makeAbortError(), { latencyMs: 5003, now: baseNow });
    recordSourceFailure('tencent', makeAbortError(), { latencyMs: 5004, now: baseNow + 10_000 });
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].includes('[datasource] 腾讯失败: 超时 (5003ms)'));

    recordSourceFailure('tencent', makeAbortError(), { latencyMs: 5005, now: baseNow + LOG_THROTTLE_MS });
    assert.equal(warnings.length, 2);

    recordSourceFailure('tencent', createHttpError('Tencent', 502), { latencyMs: 300, httpStatus: 502, now: baseNow + LOG_THROTTLE_MS + 100 });
    assert.equal(warnings.length, 3);
  } finally {
    console.warn = origWarn;
  }
});

test('错误消息脱敏 token/凭据并截断到 <=200 字', () => {
  resetSourceDiagnosticsForTests();
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    const longMsg = `request https://alice:secret@example.com/api?token=abc123def&x=1 ${'a'.repeat(260)}`;
    const err = recordSourceFailure('eastmoney', new Error(longMsg), { now: 1_700_000_030_000 });
    assert.ok(err.message.length <= 200);
    assert.ok(!err.message.includes('abc123def'));
    assert.ok(!err.message.includes('secret'));
  } finally {
    console.warn = origWarn;
  }
});

// --- 6. macro 配置缺字段补齐 ---

test('mergeMacroConfigWithDefaults 保留用户值并补齐缺省字段', () => {
  const merged = mergeMacroConfigWithDefaults({ pollIntervalSec: 45 });
  assert.equal(merged.pollIntervalSec, 45);
  assert.equal(merged.enabled, true);
  assert.equal(merged.dailyPctThreshold, 1.5);
  assert.equal(merged.spikePctThreshold, 0.8);
  assert.ok(Array.isArray(merged.assets) && merged.assets.length > 0);
});
