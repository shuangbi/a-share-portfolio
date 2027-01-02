'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT_DIR = path.resolve(__dirname, '..');
const TARGET_DIRS = [
  { relDir: '.', allowEsmRetry: false },
  { relDir: 'public', allowEsmRetry: true },
  { relDir: 'tests', allowEsmRetry: false }
];

const ESM_DETECT_ERROR_RE = /Cannot use import statement outside a module|Unexpected token 'export'/;

function collectJsFiles(relDir) {
  const fullDir = path.join(ROOT_DIR, relDir);
  if (!fs.existsSync(fullDir)) {
    return [];
  }
  const stat = fs.statSync(fullDir);
  if (!stat.isDirectory()) {
    return [];
  }
  return fs
    .readdirSync(fullDir, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.js'))
    .map(entry => path.join(fullDir, entry.name))
    .sort((a, b) => a.localeCompare(b));
}

function runNodeCheck(filePath) {
  return spawnSync(process.execPath, ['--check', filePath], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

function checkPublicAsEsm(filePath, relPath) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashare-syntax-'));
  const tmpFile = path.join(tmpDir, `${path.basename(filePath, '.js')}.mjs`);
  try {
    fs.copyFileSync(filePath, tmpFile);
    const res = runNodeCheck(tmpFile);
    const stderr = (res.stderr || '').split(tmpFile).join(relPath);
    const stdout = (res.stdout || '').split(tmpFile).join(relPath);
    return { status: res.status, error: res.error, stderr, stdout };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function main() {
  const targets = [];
  for (const target of TARGET_DIRS) {
    for (const filePath of collectJsFiles(target.relDir)) {
      targets.push({ filePath, allowEsmRetry: target.allowEsmRetry });
    }
  }

  if (targets.length === 0) {
    console.error('[check-syntax] 未找到待检查的 .js 文件。');
    process.exitCode = 1;
    return;
  }

  const failures = [];
  for (const { filePath, allowEsmRetry } of targets) {
    const relPath = path.relative(ROOT_DIR, filePath).replace(/\\/g, '/');
    let res = runNodeCheck(filePath);
    const combined = `${res.stderr || ''}\n${res.stdout || ''}`;

    // Root package.json stays CommonJS (no "type": "module").
    // On Node 18 / older Node 20 minors, node --check rejects ESM syntax in public/*.js.
    if (res.status !== 0 && allowEsmRetry && ESM_DETECT_ERROR_RE.test(combined)) {
      res = checkPublicAsEsm(filePath, relPath);
    }

    if (res.error || res.status !== 0) {
      const detail = res.error
        ? res.error.message
        : (res.stderr || res.stdout || `exit code ${res.status}`).trim();
      failures.push({ relPath, detail });
    }
  }

  if (failures.length > 0) {
    console.error(`[check-syntax] 失败：${failures.length}/${targets.length} 个文件存在语法错误：`);
    for (const failure of failures) {
      console.error(`\n--- ${failure.relPath} ---\n${failure.detail}`);
    }
    process.exitCode = 1;
    return;
  }

  console.log(`[check-syntax] 通过：已检查 ${targets.length} 个 .js 文件。`);
}

main();
