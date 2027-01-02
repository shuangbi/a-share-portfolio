'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_BACKUP_KEEP = 5;
const DATA_DIR_ENV = 'A_SHARE_DATA_DIR';
const DEFAULT_DATA_DIR = path.join(__dirname, 'data');

const STAMP_SUFFIX_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)(?:-(\d+))?$/;
let stampSeq = 0;

class DataSafetyError extends Error {
  constructor(message, opts = {}) {
    super(message);
    this.name = 'DataSafetyError';
    this.code = opts.code || 'DATA_SAFETY_ERROR';
    this.statusCode = Number.isInteger(opts.statusCode) ? opts.statusCode : 500;
    this.filePath = opts.filePath || null;
    this.quarantinedPath = opts.quarantinedPath || null;
    this.latestBackup = opts.latestBackup || null;
    this.reason = opts.reason || null;
    this.dataCorrupt = Boolean(opts.dataCorrupt);
  }
}

function resolveDataDir(defaultDir = DEFAULT_DATA_DIR) {
  const override = String(process.env[DATA_DIR_ENV] || '').trim();
  return override ? path.resolve(override) : defaultDir;
}

function isPlainObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function ensureParentDir(filePath) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function formatSafeTimestamp(date = new Date()) {
  const dt = date instanceof Date ? date : new Date(date);
  return dt.toISOString().replace(/[:.]/g, '-');
}

function buildUniqueStampedPath(filePath, tag) {
  const ts = formatSafeTimestamp();
  for (let i = 0; i < 10000; i++) {
    stampSeq = (stampSeq + 1) % 1000000;
    const seq = String(stampSeq).padStart(6, '0');
    const candidate = `${filePath}.${tag}-${ts}-${seq}`;
    if (!fs.existsSync(candidate)) return candidate;
  }
  return `${filePath}.${tag}-${ts}-${crypto.randomBytes(4).toString('hex')}`;
}

function compareBackupNames(a, b, prefix) {
  const sa = a.slice(prefix.length);
  const sb = b.slice(prefix.length);
  const ma = STAMP_SUFFIX_RE.exec(sa);
  const mb = STAMP_SUFFIX_RE.exec(sb);
  if (ma && mb) {
    if (ma[1] !== mb[1]) return ma[1].localeCompare(mb[1]);
    const na = ma[2] ? Number(ma[2]) : 0;
    const nb = mb[2] ? Number(mb[2]) : 0;
    return na - nb;
  }
  return sa.localeCompare(sb);
}

/**
 * List rolling backups (<file>.bak-*) sorted chronologically from oldest to newest.
 */
function listBackups(filePath) {
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) return [];
    const baseName = path.basename(filePath);
    const prefix = `${baseName}.bak-`;
    return fs.readdirSync(dir)
      .filter(name => name.startsWith(prefix))
      .sort((a, b) => compareBackupNames(a, b, prefix))
      .map(name => path.join(dir, name));
  } catch (err) {
    console.error('[dataSafety] Failed to list backups:', { file: filePath, error: err?.message || String(err) });
    return [];
  }
}

function getLatestBackup(filePath) {
  const backups = listBackups(filePath);
  return backups.length > 0 ? backups[backups.length - 1] : null;
}

/**
 * List quarantined corrupt files (<file>.corrupt-*) sorted chronologically from oldest to newest.
 */
function listQuarantinedFiles(filePath) {
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) return [];
    const baseName = path.basename(filePath);
    const prefix = `${baseName}.corrupt-`;
    return fs.readdirSync(dir)
      .filter(name => name.startsWith(prefix))
      .sort((a, b) => compareBackupNames(a, b, prefix))
      .map(name => path.join(dir, name));
  } catch (err) {
    console.error('[dataSafety] Failed to list quarantined files:', { file: filePath, error: err?.message || String(err) });
    return [];
  }
}

function getLatestQuarantinedFile(filePath) {
  const quarantined = listQuarantinedFiles(filePath);
  return quarantined.length > 0 ? quarantined[quarantined.length - 1] : null;
}

/**
 * Create a rolling backup (<file>.bak-<ts>-<seq>) of an existing file and prune
 * the oldest backups beyond maxBackups (default N=5).
 * Never throws: backup failures are logged and must not block the primary write.
 */
function backupFile(filePath, options = {}) {
  const rawKeep = options.maxBackups !== undefined ? Number(options.maxBackups) : DEFAULT_BACKUP_KEEP;
  const maxBackups = Number.isInteger(rawKeep) && rawKeep >= 0 ? rawKeep : DEFAULT_BACKUP_KEEP;
  if (maxBackups === 0) {
    return { ok: true, skipped: true, backupPath: null, pruned: [] };
  }
  try {
    if (!fs.existsSync(filePath)) {
      return { ok: true, skipped: true, backupPath: null, pruned: [] };
    }
    ensureParentDir(filePath);
    const backupPath = buildUniqueStampedPath(filePath, 'bak');
    fs.copyFileSync(filePath, backupPath);

    const backups = listBackups(filePath);
    const pruned = [];
    while (backups.length > maxBackups) {
      const oldest = backups.shift();
      try {
        fs.unlinkSync(oldest);
        pruned.push(oldest);
      } catch (unlinkErr) {
        console.error('[dataSafety] Failed to prune old backup:', {
          file: filePath,
          oldBackup: oldest,
          error: unlinkErr?.message || String(unlinkErr)
        });
      }
    }

    return { ok: true, backupPath, pruned };
  } catch (err) {
    console.error('[dataSafety] Backup failed (primary write continues):', {
      file: filePath,
      error: err?.message || String(err)
    });
    return { ok: false, backupPath: null, pruned: [], error: err?.message || String(err) };
  }
}

/**
 * Quarantine a corrupt or structurally invalid file by renaming it to
 * <file>.corrupt-<ts>-<seq> in the same directory. Never overwrites or deletes original data.
 */
function quarantineCorruptFile(filePath, reason = '') {
  try {
    if (!fs.existsSync(filePath)) {
      return { quarantinedPath: null, error: 'file_missing' };
    }
    const quarantinedPath = buildUniqueStampedPath(filePath, 'corrupt');
    fs.renameSync(filePath, quarantinedPath);
    console.error('[dataSafety] Quarantined corrupt file:', {
      file: filePath,
      quarantinedPath,
      reason: reason || 'unknown'
    });
    return { quarantinedPath };
  } catch (err) {
    console.error('[dataSafety] Failed to quarantine corrupt file:', {
      file: filePath,
      reason: reason || 'unknown',
      error: err?.message || String(err)
    });
    return { quarantinedPath: null, error: err?.message || String(err) };
  }
}

/**
 * Atomically write text via a unique temp file in the same directory + rename.
 * Optionally creates a rolling backup before replacing an existing file.
 */
function atomicWriteText(filePath, content, options = {}) {
  const dir = ensureParentDir(filePath);
  const baseName = path.basename(filePath);
  let backupResult = null;

  if (options.backup) {
    backupResult = backupFile(filePath, { maxBackups: options.maxBackups });
  }

  const tmpFile = path.join(
    dir,
    `${baseName}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`
  );
  const buf = Buffer.from(String(content ?? ''), 'utf8');
  let renamed = false;

  try {
    const fd = fs.openSync(tmpFile, 'w');
    try {
      fs.writeFileSync(fd, buf);
      try {
        fs.fsyncSync(fd);
      } catch {
        // Ignore fsync errors on filesystems that do not support it
      }
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpFile, filePath);
    renamed = true;
    return {
      filePath,
      backupPath: backupResult?.backupPath || null
    };
  } catch (err) {
    if (!renamed) {
      try {
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
      } catch {
        // Best-effort temp cleanup
      }
    }
    throw err;
  }
}

/**
 * Atomically write JSON via same-directory unique tmp + rename.
 * Serializes BEFORE touching backups or temp files so serialization errors leave disk intact.
 */
function atomicWriteJson(filePath, obj, options = {}) {
  const spaces = options.spaces === undefined ? 2 : options.spaces;
  const serialized = JSON.stringify(obj, null, spaces);
  if (serialized === undefined) {
    throw new TypeError(`Cannot serialize value as JSON for ${filePath}`);
  }
  return atomicWriteText(filePath, serialized, {
    backup: Boolean(options.backup),
    maxBackups: options.maxBackups
  });
}

/**
 * Safely read and validate a JSON file.
 * - Missing (ENOENT) -> { ok: true, status: 'missing', data: fallback, ... }
 * - Parse failure / invalid structure -> quarantines file to <file>.corrupt-<ts>-<seq>,
 *   logs console.error, and returns { ok: false, status: 'corrupt'|'invalid', quarantinedPath, latestBackup, error }
 * - Non-ENOENT I/O error -> logs console.error and returns { ok: false, status: 'error', ... } without quarantining
 */
function readJsonSafe(filePath, options = {}) {
  const { validate = null, fallback = undefined, label = '' } = options;
  const fileTag = label || path.basename(filePath);

  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      const quarantinedPath = getLatestQuarantinedFile(filePath);
      if (quarantinedPath && !options.allowMissingWhenQuarantined) {
        const reason = `文件缺失，但同目录存在已隔离的损坏文件 ${quarantinedPath}`;
        console.error('[dataSafety] Missing file blocked by existing quarantined corrupt file:', {
          file: filePath,
          quarantinedPath
        });
        return {
          ok: false,
          status: 'quarantined',
          data: null,
          error: reason,
          quarantinedPath,
          latestBackup: getLatestBackup(filePath)
        };
      }
      return {
        ok: true,
        status: 'missing',
        data: typeof fallback === 'function' ? fallback() : fallback,
        error: null,
        quarantinedPath: null,
        latestBackup: getLatestBackup(filePath)
      };
    }
    const errMsg = `${fileTag} 读取失败: ${err?.message || String(err)}`;
    console.error('[dataSafety] Read error:', { file: filePath, error: err?.message || String(err) });
    return {
      ok: false,
      status: 'error',
      data: null,
      error: errMsg,
      quarantinedPath: null,
      latestBackup: getLatestBackup(filePath)
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (parseErr) {
    const reason = `JSON 解析失败: ${parseErr?.message || String(parseErr)}`;
    const q = quarantineCorruptFile(filePath, reason);
    return {
      ok: false,
      status: 'corrupt',
      data: null,
      error: reason,
      quarantinedPath: q.quarantinedPath || null,
      latestBackup: getLatestBackup(filePath)
    };
  }

  if (typeof validate === 'function') {
    let check;
    try {
      check = validate(parsed);
    } catch (valErr) {
      check = { ok: false, reason: `结构校验异常: ${valErr?.message || String(valErr)}` };
    }
    const valid = typeof check === 'boolean' ? check : Boolean(check && check.ok !== false);
    if (!valid) {
      const reason = (check && typeof check === 'object' && check.reason) ? check.reason : '数据结构非法';
      const q = quarantineCorruptFile(filePath, reason);
      return {
        ok: false,
        status: 'invalid',
        data: null,
        error: reason,
        quarantinedPath: q.quarantinedPath || null,
        latestBackup: getLatestBackup(filePath)
      };
    }
  }

  return {
    ok: true,
    status: 'ok',
    data: parsed,
    error: null,
    quarantinedPath: null,
    latestBackup: null
  };
}

function createCorruptDataError(label, readRes, options = {}) {
  const isQuarantinedMissing = readRes?.status === 'quarantined';
  const parts = [
    isQuarantinedMissing
      ? `${label}缺失且存在未处理的隔离文件`
      : `${label}已损坏或无法读取`
  ];
  if (readRes?.quarantinedPath) {
    parts.push(
      isQuarantinedMissing
        ? `隔离文件：${readRes.quarantinedPath}`
        : `已隔离至 ${readRes.quarantinedPath}`
    );
  }
  if (readRes?.latestBackup) {
    parts.push(`最近可用备份：${readRes.latestBackup}`);
  } else {
    parts.push('暂无可用备份');
  }
  if (options.extraNote) {
    parts.push(options.extraNote);
  }
  if (readRes?.error) {
    parts.push(`原因：${readRes.error}`);
  }
  return new DataSafetyError(parts.join('；'), {
    code: options.code || 'DATA_FILE_CORRUPT',
    statusCode: 500,
    filePath: options.filePath || null,
    quarantinedPath: readRes?.quarantinedPath || null,
    latestBackup: readRes?.latestBackup || null,
    reason: readRes?.error || null,
    dataCorrupt: true
  });
}

function assertResetConfirmed(input, label = '数据') {
  if (!input || typeof input !== 'object' || input.confirm !== true) {
    throw new DataSafetyError(`重置${label}需要显式确认参数 { confirm: true }`, {
      code: 'CONFIRM_REQUIRED',
      statusCode: 400
    });
  }
}

module.exports = {
  DEFAULT_BACKUP_KEEP,
  DATA_DIR_ENV,
  DEFAULT_DATA_DIR,
  DataSafetyError,
  resolveDataDir,
  isPlainObject,
  ensureParentDir,
  formatSafeTimestamp,
  listBackups,
  getLatestBackup,
  listQuarantinedFiles,
  getLatestQuarantinedFile,
  backupFile,
  quarantineCorruptFile,
  atomicWriteText,
  atomicWriteJson,
  readJsonSafe,
  createCorruptDataError,
  assertResetConfirmed
};
