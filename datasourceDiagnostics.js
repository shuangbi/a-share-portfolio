'use strict';

const { spawn } = require('child_process');

const SOURCE_LABELS = Object.freeze({
  tencent: '腾讯',
  sina: '新浪',
  eastmoney: '东财',
  yahoo: 'Yahoo',
  akshare: 'AkShare',
  aktools: 'AkTools',
  tdx: 'TDX板块服务',
  sina_median: '新浪中位数',
  aihot: 'AIHOT'
});

const SOURCE_COOLDOWN_MS = 20000;
const LOG_THROTTLE_MS = 60000;
const MAX_ERROR_MESSAGE_LEN = 200;

const DNS_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL', 'EAI_NODATA']);
const CONNECT_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ECONNABORTED',
  'UND_ERR_SOCKET'
]);
const TLS_CODE_RE = /^(CERT_|DEPTH_ZERO_|SELF_SIGNED_|UNABLE_TO_VERIFY_|UNABLE_TO_GET_ISSUER_|ERR_TLS_|ERR_SSL_|HOSTNAME_MISMATCH)/i;
const TIMEOUT_CODE_RE = /^(ABORT_ERR|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT)$/i;

const registry = new Map(); // name -> entry
const lastWarnAtMap = new Map(); // `${name}:${kind}` -> timestamp ms
let lastProxyStatus = null;

function resolveNow(now) {
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  if (now instanceof Date && Number.isFinite(now.getTime())) return now.getTime();
  return Date.now();
}

function getSourceLabel(name) {
  const key = String(name || '').trim();
  if (!key) return '未知源';
  return SOURCE_LABELS[key] || key;
}

function ensureEntry(name) {
  const key = String(name || '').trim();
  if (!registry.has(key)) {
    registry.set(key, {
      name: key,
      label: getSourceLabel(key),
      status: 'unknown',
      lastSuccessAt: null,
      lastErrorAt: null,
      lastError: null,
      consecutiveFailures: 0,
      cooldownUntil: 0,
      lastLatencyMs: null
    });
  }
  return registry.get(key);
}

function createHttpError(label, status) {
  const code = Number(status);
  const err = new Error(`${label || 'HTTP'} HTTP ${Number.isFinite(code) ? code : status}`);
  if (Number.isFinite(code)) err.httpStatus = code;
  return err;
}

function sanitizeErrorMessage(raw) {
  let msg = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!msg) return '';
  // Redact URL userinfo credentials if any
  msg = msg.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, '$1***@');
  // Redact query-style or key=value secret tokens
  msg = msg.replace(/([?&#\s])(token|access_token|api_?key|key|secret|password|passwd|auth|signature|sig)=([^&#\s]*)/gi, '$1$2=***');
  msg = msg.replace(/^(token|access_token|api_?key|key|secret|password|passwd|auth|signature|sig)=([^&#\s]*)/gi, '$1=***');
  if (msg.length > MAX_ERROR_MESSAGE_LEN) {
    msg = `${msg.slice(0, MAX_ERROR_MESSAGE_LEN - 1)}…`;
  }
  return msg;
}

function extractErrorCode(err) {
  if (!err || typeof err !== 'object') return null;
  const direct = typeof err.code === 'string' && err.code.trim() ? err.code.trim() : null;
  const cause = err.cause && typeof err.cause === 'object' && typeof err.cause.code === 'string' && err.cause.code.trim()
    ? err.cause.code.trim()
    : null;
  return cause || direct || null;
}

function extractHttpStatus(err, opts = {}) {
  const candidates = [opts?.httpStatus, err?.httpStatus, err?.status];
  for (const c of candidates) {
    const n = Number(c);
    if (Number.isInteger(n) && n >= 100 && n <= 599) return n;
  }
  const msg = String(err?.message || (typeof err === 'string' ? err : ''));
  const m = msg.match(/\bHTTP\s+(\d{3})\b/i);
  if (m) {
    const n = Number(m[1]);
    if (Number.isInteger(n) && n >= 100 && n <= 599) return n;
  }
  return null;
}

function classifySourceError(err, opts = {}) {
  const rawMessage = err instanceof Error
    ? err.message
    : (err && typeof err === 'object' && typeof err.message === 'string'
      ? err.message
      : String(err ?? ''));
  const message = sanitizeErrorMessage(rawMessage);
  const errName = err && typeof err === 'object' ? String(err.name || '') : '';
  const code = extractErrorCode(err);
  const httpStatus = extractHttpStatus(err, opts);

  let kind = 'unknown';
  if (err?.blocked === true || err?.kind === 'blocked' || /allowlist|仅允许回环|禁止使用异常|禁止包含/i.test(rawMessage)) {
    kind = 'blocked';
  } else if (
    errName === 'AbortError' ||
    errName === 'TimeoutError' ||
    (code && TIMEOUT_CODE_RE.test(code)) ||
    /\b(timeout|timed out|aborted)\b|超时/i.test(rawMessage)
  ) {
    kind = 'timeout';
  } else if (httpStatus !== null) {
    kind = 'http';
  } else if (code && DNS_CODES.has(code)) {
    kind = 'dns';
  } else if (code && TLS_CODE_RE.test(code)) {
    kind = 'tls';
  } else if (code && CONNECT_CODES.has(code)) {
    kind = 'connect';
  } else if (err?.kind === 'empty' || /\bempty\b|空响应|返回\s*0\s*条|no valid quotes|insufficient/i.test(rawMessage)) {
    kind = 'empty';
  }

  return { kind, message, httpStatus, code };
}

function formatErrorDetail(info, includeLabel = false, label = '') {
  const prefix = includeLabel ? label : '';
  switch (info.kind) {
    case 'timeout':
      return `${prefix}超时`;
    case 'http':
      return info.httpStatus ? `${prefix} HTTP ${info.httpStatus}` : `${prefix} HTTP错误`;
    case 'dns':
      return `${prefix} DNS失败${info.code ? `(${info.code})` : ''}`;
    case 'connect':
      return `${prefix}连接失败${info.code ? `(${info.code})` : ''}`;
    case 'tls':
      return `${prefix} TLS失败${info.code ? `(${info.code})` : ''}`;
    case 'empty':
      return `${prefix}空响应`;
    case 'blocked':
      return `${prefix}被策略拦截`;
    default: {
      const short = info.message ? info.message.slice(0, 32) : '';
      return includeLabel
        ? `${prefix}失败${short ? `(${short})` : ''}`
        : (short || '未知错误');
    }
  }
}

function recordSourceSuccess(name, opts = {}) {
  const key = String(name || '').trim();
  if (!key) return null;
  const now = resolveNow(opts?.now);
  const latencyMs = Number.isFinite(opts?.latencyMs) ? Math.max(0, Math.round(Number(opts.latencyMs))) : null;
  const entry = ensureEntry(key);
  entry.status = 'ok';
  entry.lastSuccessAt = new Date(now).toISOString();
  entry.consecutiveFailures = 0;
  entry.cooldownUntil = 0;
  if (latencyMs !== null) entry.lastLatencyMs = latencyMs;
  return { ...entry };
}

function recordSourceFailure(name, err, opts = {}) {
  const key = String(name || '').trim();
  if (!key) return null;
  const now = resolveNow(opts?.now);
  const latencyMs = Number.isFinite(opts?.latencyMs) ? Math.max(0, Math.round(Number(opts.latencyMs))) : null;
  const info = classifySourceError(err, opts);
  const entry = ensureEntry(key);
  const at = new Date(now).toISOString();

  entry.status = 'error';
  entry.lastErrorAt = at;
  entry.lastError = {
    kind: info.kind,
    message: info.message,
    httpStatus: info.httpStatus,
    code: info.code,
    latencyMs,
    at
  };
  entry.consecutiveFailures += 1;
  entry.cooldownUntil = now + SOURCE_COOLDOWN_MS;
  if (latencyMs !== null) entry.lastLatencyMs = latencyMs;

  const throttleKey = `${key}:${info.kind}`;
  const lastWarnAt = lastWarnAtMap.get(throttleKey);
  if (lastWarnAt === undefined || (now - lastWarnAt) >= LOG_THROTTLE_MS) {
    lastWarnAtMap.set(throttleKey, now);
    const detail = formatErrorDetail(info, false);
    const latencyStr = latencyMs !== null ? ` (${latencyMs}ms)` : '';
    console.warn(`[datasource] ${entry.label}失败: ${detail}${latencyStr}`);
  }

  return { ...entry.lastError };
}

function getCooldownRemainingMs(name, now = Date.now()) {
  const entry = registry.get(String(name || '').trim());
  if (!entry || !entry.cooldownUntil) return 0;
  const rem = entry.cooldownUntil - resolveNow(now);
  return rem > 0 ? rem : 0;
}

function isSourceCoolingDown(name, now = Date.now()) {
  return getCooldownRemainingMs(name, now) > 0;
}

function getSourceEntry(name, now = Date.now()) {
  const entry = registry.get(String(name || '').trim());
  if (!entry) return null;
  const nowMs = resolveNow(now);
  return {
    ...entry,
    lastError: entry.lastError ? { ...entry.lastError } : null,
    cooldownRemainingMs: entry.cooldownUntil ? Math.max(0, entry.cooldownUntil - nowMs) : 0
  };
}

function getSourceDiagnostics(now = Date.now()) {
  const nowMs = resolveNow(now);
  const out = [];
  for (const entry of registry.values()) {
    out.push({
      ...entry,
      lastError: entry.lastError ? { ...entry.lastError } : null,
      cooldownRemainingMs: entry.cooldownUntil ? Math.max(0, entry.cooldownUntil - nowMs) : 0
    });
  }
  return out;
}

function summarizeSourceErrors(names) {
  const keys = Array.isArray(names)
    ? [...new Set(names.map(n => String(n || '').trim()).filter(Boolean))]
    : [...registry.keys()];
  const parts = [];
  for (const key of keys) {
    const entry = registry.get(key);
    if (!entry || entry.status !== 'error' || !entry.lastError) continue;
    parts.push(formatErrorDetail(entry.lastError, true, entry.label));
  }
  return parts.join(' / ');
}

function parseProxyUrlSummary(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) {
    return { set: false, protocol: null, host: null, port: null };
  }
  try {
    const parsed = new URL(trimmed);
    return {
      set: true,
      protocol: parsed.protocol ? parsed.protocol.replace(/:$/, '') : null,
      host: parsed.hostname || null,
      port: parsed.port ? String(parsed.port) : null
    };
  } catch {
    return { set: true, protocol: null, host: null, port: null };
  }
}

function readEnvProxyPair(env, upper, lower) {
  const safeEnv = env && typeof env === 'object' ? env : {};
  const u = typeof safeEnv[upper] === 'string' ? safeEnv[upper].trim() : '';
  if (u) return u;
  const l = typeof safeEnv[lower] === 'string' ? safeEnv[lower].trim() : '';
  return l;
}

function getProxyEnvSummary(env = process.env) {
  const httpProxy = parseProxyUrlSummary(readEnvProxyPair(env, 'HTTP_PROXY', 'http_proxy'));
  const httpsProxy = parseProxyUrlSummary(readEnvProxyPair(env, 'HTTPS_PROXY', 'https_proxy'));
  const allProxy = parseProxyUrlSummary(readEnvProxyPair(env, 'ALL_PROXY', 'all_proxy'));
  const noProxySet = Boolean(readEnvProxyPair(env, 'NO_PROXY', 'no_proxy'));
  const safeEnv = env && typeof env === 'object' ? env : {};
  const nodeUseEnvProxy = String(safeEnv.NODE_USE_ENV_PROXY || '').trim() === '1';
  return {
    httpProxy,
    httpsProxy,
    allProxy,
    noProxySet,
    nodeUseEnvProxy
  };
}

function decideProxyAction({
  env = process.env,
  execArgv = process.execArgv,
  undiciAvailable = false,
  envProxyFlagSupported = false,
  reexecGuard = false
} = {}) {
  const proxyEnv = getProxyEnvSummary(env);
  if (!proxyEnv.httpProxy.set && !proxyEnv.httpsProxy.set) {
    return {
      action: 'none',
      reason: proxyEnv.allProxy.set
        ? '检测到 ALL_PROXY 但 Node 不识别，请改设 HTTPS_PROXY/HTTP_PROXY'
        : '未检测到 HTTP_PROXY/HTTPS_PROXY 环境变量'
    };
  }
  const hasFlagInArgv = Array.isArray(execArgv) && execArgv.some(arg => {
    const s = String(arg || '');
    return s === '--use-env-proxy' || s.startsWith('--use-env-proxy=');
  });
  if (proxyEnv.nodeUseEnvProxy || hasFlagInArgv) {
    return { action: 'already-applied', reason: '已启用 NODE_USE_ENV_PROXY 或 --use-env-proxy' };
  }
  if (undiciAvailable) {
    return { action: 'undici', reason: '检测到 undici 可用，将设置全局 EnvHttpProxyAgent' };
  }
  if (envProxyFlagSupported && !reexecGuard) {
    return { action: 'reexec', reason: '当前 Node 支持 --use-env-proxy，将以 NODE_USE_ENV_PROXY=1 重启进程' };
  }
  return {
    action: 'unsupported',
    reason: reexecGuard
      ? '已尝试以 NODE_USE_ENV_PROXY=1 重启但未生效'
      : '当前 Node 不支持 --use-env-proxy 且未安装 undici'
  };
}

function probeUndiciAvailable() {
  try {
    require.resolve('undici');
    return true;
  } catch {
    return false;
  }
}

function ensureProxySupport() {
  const proxyEnv = getProxyEnvSummary(process.env);
  const envProxyFlagSupported = Boolean(
    process.allowedNodeEnvironmentFlags &&
    typeof process.allowedNodeEnvironmentFlags.has === 'function' &&
    process.allowedNodeEnvironmentFlags.has('--use-env-proxy')
  );
  const reexecGuard = String(process.env.DATASOURCE_PROXY_REEXEC || '').trim() === '1';
  const undiciAvailable = probeUndiciAvailable();

  let decision = decideProxyAction({
    env: process.env,
    execArgv: process.execArgv,
    undiciAvailable,
    envProxyFlagSupported,
    reexecGuard
  });

  if (decision.action === 'undici') {
    try {
      // eslint-disable-next-line global-require
      const { EnvHttpProxyAgent, setGlobalDispatcher } = require('undici');
      setGlobalDispatcher(new EnvHttpProxyAgent());
      lastProxyStatus = {
        proxyEnv,
        applied: true,
        mode: 'undici',
        reexec: false,
        hint: '已通过 undici EnvHttpProxyAgent 启用环境代理'
      };
      return lastProxyStatus;
    } catch {
      decision = decideProxyAction({
        env: process.env,
        execArgv: process.execArgv,
        undiciAvailable: false,
        envProxyFlagSupported,
        reexecGuard
      });
    }
  }

  if (decision.action === 'none') {
    lastProxyStatus = {
      proxyEnv,
      applied: false,
      mode: 'direct',
      reexec: false,
      hint: proxyEnv.allProxy.set
        ? '检测到 ALL_PROXY 但 Node 不识别，请改设 HTTPS_PROXY/HTTP_PROXY'
        : ''
    };
    return lastProxyStatus;
  }

  if (decision.action === 'already-applied') {
    lastProxyStatus = {
      proxyEnv,
      applied: true,
      mode: 'env-proxy',
      reexec: false,
      hint: '已通过 NODE_USE_ENV_PROXY=1 / --use-env-proxy 启用环境代理'
    };
    return lastProxyStatus;
  }

  if (decision.action === 'reexec') {
    const entryFile = process.argv[1];
    if (entryFile) {
      const child = spawn(
        process.execPath,
        [...process.execArgv, entryFile, ...process.argv.slice(2)],
        {
          stdio: 'inherit',
          env: {
            ...process.env,
            NODE_USE_ENV_PROXY: '1',
            DATASOURCE_PROXY_REEXEC: '1'
          }
        }
      );
      const forwardSignal = sig => {
        if (!child.killed) {
          try {
            child.kill(sig);
          } catch {
            // ignore
          }
        }
      };
      process.on('SIGINT', () => forwardSignal('SIGINT'));
      process.on('SIGTERM', () => forwardSignal('SIGTERM'));
      child.on('exit', (code, signal) => {
        process.exit(typeof code === 'number' ? code : (signal ? 1 : 0));
      });
      child.on('error', err => {
        console.warn(`[datasource] 代理子进程启动失败: ${sanitizeErrorMessage(err?.message || String(err))}`);
        process.exit(1);
      });
      lastProxyStatus = {
        proxyEnv,
        applied: false,
        mode: 'reexec',
        reexec: true,
        hint: '正在以 NODE_USE_ENV_PROXY=1 重启进程以启用环境代理'
      };
      return lastProxyStatus;
    }
  }

  lastProxyStatus = {
    proxyEnv,
    applied: false,
    mode: 'unsupported',
    reexec: false,
    hint: '检测到代理环境变量但当前 Node 无法自动启用：请升级 Node≥24、开启系统 TUN 模式，或手动使用 NODE_USE_ENV_PROXY=1 node server.js 启动'
  };
  return lastProxyStatus;
}

function getLastProxyStatus() {
  if (lastProxyStatus) {
    return {
      ...lastProxyStatus,
      proxyEnv: getProxyEnvSummary(process.env)
    };
  }
  const proxyEnv = getProxyEnvSummary(process.env);
  const applied = Boolean(
    (proxyEnv.httpProxy.set || proxyEnv.httpsProxy.set) &&
    proxyEnv.nodeUseEnvProxy
  );
  return {
    proxyEnv,
    applied,
    mode: applied ? 'env-proxy' : 'direct',
    reexec: false,
    hint: ''
  };
}

function resetSourceDiagnosticsForTests() {
  registry.clear();
  lastWarnAtMap.clear();
  lastProxyStatus = null;
}

module.exports = {
  SOURCE_LABELS,
  SOURCE_COOLDOWN_MS,
  LOG_THROTTLE_MS,
  getSourceLabel,
  createHttpError,
  classifySourceError,
  recordSourceSuccess,
  recordSourceFailure,
  isSourceCoolingDown,
  getCooldownRemainingMs,
  getSourceEntry,
  getSourceDiagnostics,
  summarizeSourceErrors,
  getProxyEnvSummary,
  decideProxyAction,
  ensureProxySupport,
  getLastProxyStatus,
  resetSourceDiagnosticsForTests
};
