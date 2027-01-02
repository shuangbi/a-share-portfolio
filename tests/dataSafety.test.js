'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  DEFAULT_BACKUP_KEEP,
  DATA_DIR_ENV,
  DataSafetyError,
  listBackups,
  getLatestBackup,
  listQuarantinedFiles,
  getLatestQuarantinedFile,
  atomicWriteJson,
  readJsonSafe
} = require('../dataSafety');

const {
  getPortfolioFile,
  readRawStore,
  readPortfolio,
  writePortfolio,
  resetPortfolio,
  resetPortfolioWithBackup
} = require('../portfolioStore');

const {
  getStrategiesFile,
  readStrategyConfig,
  writeStrategyConfig,
  resetStrategyConfig,
  resetStrategyConfigWithBackup
} = require('../strategyEngine');

const {
  readDatasourceConfig,
  writeDatasourceConfig
} = require('../dataSourceBridge');

const {
  readDigestConfig,
  writeDigestConfig
} = require('../digestEngine');

const {
  readMacroConfig,
  writeMacroConfig,
  readMacroIncidents,
  clearMacroIncidents
} = require('../macroMonitor');

const {
  readScreeners,
  writeScreeners,
  readLastScreenerResult,
  writeLastScreenerResult
} = require('../screenerEngine');

const {
  getT0HistorySummary,
  saveT0Record
} = require('../t0Engine');

function withTempDataDir(fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashare-datasafety-'));
  const prev = process.env[DATA_DIR_ENV];
  process.env[DATA_DIR_ENV] = tmpDir;
  try {
    return fn(tmpDir);
  } finally {
    if (prev === undefined) delete process.env[DATA_DIR_ENV];
    else process.env[DATA_DIR_ENV] = prev;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function captureConsoleError(fn) {
  const logs = [];
  const orig = console.error;
  console.error = (...args) => {
    logs.push(args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  };
  try {
    const result = fn();
    return { result, logs };
  } finally {
    console.error = orig;
  }
}

function findTmpFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(f => f.includes('.tmp'));
}

function findCorruptFiles(dir, baseName) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(f => f.startsWith(`${baseName}.corrupt-`));
}

// --- 1. 首次运行（文件不存在）初始化默认演示数据 ---

test('首次运行 portfolio.json 不存在时初始化演示组合，无 corrupt/tmp 残留', () => {
  withTempDataDir(tmpDir => {
    const pfFile = getPortfolioFile();
    assert.equal(pfFile, path.join(tmpDir, 'portfolio.json'));
    assert.equal(fs.existsSync(pfFile), false);

    const store = readRawStore();
    assert.equal(store.activePortfolioId, 'pf-default');
    assert.ok(Array.isArray(store.portfolios) && store.portfolios.length === 1);
    assert.ok(fs.existsSync(pfFile));
    assert.deepEqual(findCorruptFiles(tmpDir, 'portfolio.json'), []);
    assert.deepEqual(findTmpFiles(tmpDir), []);
  });
});

// --- 2. 损坏 JSON 隔离且绝不回退演示数据 ---

test('portfolio.json 损坏 JSON：隔离改名保留原文、console.error、显式抛错绝不回退演示数据', () => {
  withTempDataDir(tmpDir => {
    const pfFile = getPortfolioFile();
    const corruptContent = '{"activePortfolioId": "pf-real", BROKEN';
    fs.writeFileSync(pfFile, corruptContent, 'utf8');

    const { logs } = captureConsoleError(() => {
      assert.throws(
        () => readPortfolio(),
        err => {
          assert.ok(err instanceof DataSafetyError);
          assert.equal(err.code, 'PORTFOLIO_DATA_CORRUPT');
          assert.equal(err.statusCode, 500);
          assert.equal(err.dataCorrupt, true);
          assert.ok(err.quarantinedPath && fs.existsSync(err.quarantinedPath));
          assert.equal(fs.readFileSync(err.quarantinedPath, 'utf8'), corruptContent);
          assert.ok(err.message.includes('绝不回退演示数据'));
          return true;
        }
      );
    });

    assert.equal(fs.existsSync(pfFile), false, '不得用演示数据覆写原路径');
    assert.equal(findCorruptFiles(tmpDir, 'portfolio.json').length, 1);
    assert.ok(logs.length >= 1, '应输出 console.error 日志');
  });
});

// --- 3. 半写截断 JSON 同上，且错误中指明最近可用备份 ---

test('portfolio.json 半写截断：隔离保留原内容、不回演示数据，并指明最近可用备份', () => {
  withTempDataDir(tmpDir => {
    const pfFile = getPortfolioFile();
    const realStore = {
      activePortfolioId: 'pf-mine',
      portfolios: [
        {
          id: 'pf-mine',
          name: '我的实盘',
          cash: 88888,
          holdings: [{ symbol: 'sh600519', code: '600519', name: '贵州茅台', shares: 200, avgCost: 1500 }],
          trades: []
        }
      ],
      watchlist: ['sh600519'],
      alerts: [],
      dynamicStops: [],
      dynamicStopOptOut: [],
      alertHistory: []
    };
    atomicWriteJson(pfFile, realStore, { backup: false });
    // 触发一次滚动备份
    atomicWriteJson(pfFile, { ...realStore, watchlist: ['sh600519', 'sz300750'] }, { backup: true });
    const latestBak = getLatestBackup(pfFile);
    assert.ok(latestBak && fs.existsSync(latestBak));

    // 模拟断电/半写截断
    const truncated = '{"activePortfolioId":"pf-mine","portfolios":[{"id":"pf-mine","name":"我的实盘","cash":88888,"holdings":[{"symbol":"sh600519"';
    fs.writeFileSync(pfFile, truncated, 'utf8');

    captureConsoleError(() => {
      assert.throws(
        () => readRawStore(),
        err => {
          assert.ok(err instanceof DataSafetyError);
          assert.equal(err.code, 'PORTFOLIO_DATA_CORRUPT');
          assert.equal(err.latestBackup, latestBak);
          assert.ok(err.quarantinedPath);
          assert.equal(fs.readFileSync(err.quarantinedPath, 'utf8'), truncated);
          assert.ok(err.message.includes(latestBak));
          return true;
        }
      );
    });

    assert.equal(fs.existsSync(pfFile), false);
    const bakData = JSON.parse(fs.readFileSync(latestBak, 'utf8'));
    assert.equal(bakData.portfolios[0].name, '我的实盘');
  });
});

// --- 4. 结构非法 JSON 同样隔离报错不回演示 ---

test('portfolio.json 结构非法（null/数组/空对象/错误portfolios）均隔离并报错', () => {
  const invalidPayloads = [
    'null',
    '[]',
    '{}',
    '{"foo":"bar"}',
    '{"portfolios":"bad"}',
    '{"portfolios":[]}',
    '{"portfolios":[null]}'
  ];

  for (const payload of invalidPayloads) {
    withTempDataDir(tmpDir => {
      const pfFile = getPortfolioFile();
      fs.writeFileSync(pfFile, payload, 'utf8');

      captureConsoleError(() => {
        assert.throws(
          () => readRawStore(),
          err => {
            assert.ok(err instanceof DataSafetyError);
            assert.equal(err.code, 'PORTFOLIO_DATA_CORRUPT');
            assert.ok(err.quarantinedPath);
            assert.equal(fs.readFileSync(err.quarantinedPath, 'utf8'), payload);
            return true;
          }
        );
      });

      assert.equal(fs.existsSync(pfFile), false);
      assert.equal(findCorruptFiles(tmpDir, 'portfolio.json').length, 1);
    });
  }
});

// --- 5. 合法旧单组合格式兼容 ---

test('portfolio.json 合法旧格式（含 holdings 数组）正常归一化不误判损坏', () => {
  withTempDataDir(() => {
    const pfFile = getPortfolioFile();
    fs.writeFileSync(
      pfFile,
      JSON.stringify({
        cash: 12345,
        holdings: [{ symbol: 'sh600519', code: '600519', name: '贵州茅台', shares: 100, avgCost: 1400 }],
        trades: []
      }),
      'utf8'
    );
    const view = readPortfolio();
    assert.equal(view.cash, 12345);
    assert.equal(view.holdings.length, 1);
    assert.equal(view.holdings[0].symbol, 'sh600519');
  });
});

// --- 6. 连续原子写完整可解析、无 tmp 残留、序列化失败不毁原文件 ---

test('atomicWriteJson 连续写 30 次最终完整可解析且无 tmp 残留；序列化失败不毁原文件', () => {
  withTempDataDir(tmpDir => {
    const target = path.join(tmpDir, 'seq.json');
    for (let i = 1; i <= 30; i++) {
      atomicWriteJson(target, { seq: i, items: Array.from({ length: i }, (_, k) => k) }, { backup: false });
    }
    const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
    assert.equal(parsed.seq, 30);
    assert.equal(parsed.items.length, 30);
    assert.deepEqual(findTmpFiles(tmpDir), []);

    // 循环引用序列化失败不应破坏原文件或残留 tmp
    const circular = { name: 'bad' };
    circular.self = circular;
    assert.throws(() => atomicWriteJson(target, circular, { backup: true }), TypeError);
    assert.equal(JSON.parse(fs.readFileSync(target, 'utf8')).seq, 30);
    assert.deepEqual(findTmpFiles(tmpDir), []);
    assert.equal(listBackups(target).length, 0);
  });
});

// --- 7. 滚动备份保留 N=5 份清理最旧 & 备份失败不阻断主写 ---

test('滚动备份保留最近 N=5 份并清理最旧；备份失败只记日志不阻断主写', () => {
  withTempDataDir(tmpDir => {
    assert.equal(DEFAULT_BACKUP_KEEP, 5);
    const target = path.join(tmpDir, 'portfolio.json');

    atomicWriteJson(target, { v: 0 }, { backup: false });
    for (let v = 1; v <= 9; v++) {
      atomicWriteJson(target, { v }, { backup: true, maxBackups: DEFAULT_BACKUP_KEEP });
    }

    assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { v: 9 });
    const backups = listBackups(target);
    assert.equal(backups.length, DEFAULT_BACKUP_KEEP);
    const backupVersions = backups.map(p => JSON.parse(fs.readFileSync(p, 'utf8')).v);
    assert.deepEqual(backupVersions, [4, 5, 6, 7, 8]);
    assert.deepEqual(findTmpFiles(tmpDir), []);

    // 模拟备份 copyFileSync 失败：主写仍成功且 console.error 有日志
    const origCopy = fs.copyFileSync;
    fs.copyFileSync = () => {
      const e = new Error('mock EACCES');
      e.code = 'EACCES';
      throw e;
    };
    try {
      const { logs } = captureConsoleError(() => {
        atomicWriteJson(target, { v: 10 }, { backup: true, maxBackups: DEFAULT_BACKUP_KEEP });
      });
      assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { v: 10 });
      assert.ok(logs.some(line => line.includes('Backup failed')));
    } finally {
      fs.copyFileSync = origCopy;
    }
  });
});

// --- 8. reset 无确认被拒，有确认先备份后重置 ---

test('portfolio 与 strategies reset：缺失 confirm 被拒 (400)，带 {confirm:true} 先备份后重置', () => {
  withTempDataDir(() => {
    // 准备真实持仓数据
    const pfFile = getPortfolioFile();
    const initial = readRawStore();
    initial.portfolios[0].name = '实盘主账';
    initial.portfolios[0].cash = 66666;
    atomicWriteJson(pfFile, initial, { backup: false });

    for (const badArg of [undefined, {}, { confirm: false }, { confirm: 'true' }, { confirm: 1 }]) {
      assert.throws(
        () => resetPortfolio(badArg),
        err => {
          assert.ok(err instanceof DataSafetyError);
          assert.equal(err.statusCode, 400);
          assert.equal(err.code, 'CONFIRM_REQUIRED');
          return true;
        }
      );
    }
    assert.equal(readPortfolio().activePortfolioName, '实盘主账');
    assert.equal(listBackups(pfFile).length, 0);

    const pfReset = resetPortfolioWithBackup({ confirm: true });
    assert.ok(pfReset.backupPath && fs.existsSync(pfReset.backupPath));
    const pfBackupData = JSON.parse(fs.readFileSync(pfReset.backupPath, 'utf8'));
    assert.equal(pfBackupData.portfolios[0].name, '实盘主账');
    assert.equal(pfBackupData.portfolios[0].cash, 66666);
    assert.equal(pfReset.portfolio.activePortfolioName, '主账户');

    // 策略配置 reset
    const strFile = getStrategiesFile();
    const customStr = readStrategyConfig();
    customStr.rsiBuy.defaults.rsi5Lower = 18;
    writeStrategyConfig(customStr);
    const bakCountBefore = listBackups(strFile).length;

    for (const badArg of [undefined, {}, { confirm: false }, { confirm: 'true' }]) {
      assert.throws(
        () => resetStrategyConfig(badArg),
        err => {
          assert.ok(err instanceof DataSafetyError);
          assert.equal(err.statusCode, 400);
          assert.equal(err.code, 'CONFIRM_REQUIRED');
          return true;
        }
      );
    }
    assert.equal(readStrategyConfig().rsiBuy.defaults.rsi5Lower, 18);

    const strReset = resetStrategyConfigWithBackup({ confirm: true });
    assert.ok(strReset.backupPath && fs.existsSync(strReset.backupPath));
    assert.equal(listBackups(strFile).length, bakCountBefore + 1);
    const strBackupData = JSON.parse(fs.readFileSync(strReset.backupPath, 'utf8'));
    assert.equal(strBackupData.rsiBuy.defaults.rsi5Lower, 18);
    assert.equal(strReset.config.rsiBuy.defaults.rsi5Lower, 30);
  });
});

// --- 9. 其余模块收敛与不污染真实 data/ ---

test('配置与缓存模块全部收敛至 A_SHARE_DATA_DIR：配置有备份、缓存无备份、损坏显式报错', () => {
  withTempDataDir(tmpDir => {
    // dataSourceBridge
    readDatasourceConfig();
    writeDatasourceConfig({ preferPythonServices: true });
    assert.equal(listBackups(path.join(tmpDir, 'datasource.json')).length, 1);

    // digestEngine
    readDigestConfig();
    writeDigestConfig({ scheduleTime: '15:10' });
    assert.equal(listBackups(path.join(tmpDir, 'digest-config.json')).length, 1);

    // macroMonitor
    readMacroConfig();
    writeMacroConfig({ pollIntervalSec: 45 });
    assert.equal(listBackups(path.join(tmpDir, 'macro-config.json')).length, 1);
    assert.deepEqual(readMacroIncidents(), []);
    clearMacroIncidents();

    // screenerEngine: screeners.json 有备份，last-screener-result.json 纯缓存无备份
    const scr = readScreeners();
    writeScreeners(scr);
    assert.equal(listBackups(path.join(tmpDir, 'screeners.json')).length, 1);
    writeLastScreenerResult({ title: '测试', results: [] });
    writeLastScreenerResult({ title: '测试2', results: [] });
    assert.equal(readLastScreenerResult().title, '测试2');
    assert.equal(listBackups(path.join(tmpDir, 'last-screener-result.json')).length, 0);

    // t0Engine
    saveT0Record({ sessionId: 's1', t0Pnl: 100, tradeCount: 2 });
    saveT0Record({ sessionId: 's2', t0Pnl: -50, tradeCount: 1 });
    assert.equal(getT0HistorySummary().records.length, 2);
    assert.equal(listBackups(path.join(tmpDir, 't0-records.json')).length, 2);

    // writePortfolio 也写入临时目录并生成备份
    writePortfolio({ cash: 99999, _explicit: true });
    assert.equal(readPortfolio().cash, 99999);
    assert.equal(listBackups(path.join(tmpDir, 'portfolio.json')).length, 1);

    // 验证配置损坏时隔离并显式抛错
    const badDsFile = path.join(tmpDir, 'datasource.json');
    fs.writeFileSync(badDsFile, '{bad', 'utf8');
    captureConsoleError(() => {
      assert.throws(() => readDatasourceConfig(), DataSafetyError);
    });
    assert.equal(findCorruptFiles(tmpDir, 'datasource.json').length, 1);

    // 验证纯缓存损坏时隔离并返回 null
    const badCacheFile = path.join(tmpDir, 'last-screener-result.json');
    fs.writeFileSync(badCacheFile, '{bad', 'utf8');
    captureConsoleError(() => {
      assert.equal(readLastScreenerResult(), null);
    });
    assert.equal(findCorruptFiles(tmpDir, 'last-screener-result.json').length, 1);

    // 确认无任何 tmp 残留
    assert.deepEqual(findTmpFiles(tmpDir), []);

    // 验证 readJsonSafe 对缺失文件返回 status='missing' 与 fallback
    const missingRes = readJsonSafe(path.join(tmpDir, 'never-existed.json'), { fallback: () => ({ init: true }) });
    assert.equal(missingRes.ok, true);
    assert.equal(missingRes.status, 'missing');
    assert.deepEqual(missingRes.data, { init: true });
  });
});

// --- 10. 损坏→隔离→再次读取仍报错，绝不回退演示/默认数据 ---

test('portfolio.json 损坏隔离后再次读取仍报错且指明隔离文件与最近备份，绝不初始化演示数据', () => {
  withTempDataDir(tmpDir => {
    const pfFile = getPortfolioFile();
    const realStore = {
      activePortfolioId: 'pf-real',
      portfolios: [
        {
          id: 'pf-real',
          name: '实盘账户',
          cash: 55555,
          holdings: [{ symbol: 'sh600519', code: '600519', name: '贵州茅台', shares: 100, avgCost: 1500 }],
          trades: []
        }
      ],
      watchlist: ['sh600519'],
      alerts: [],
      dynamicStops: [],
      dynamicStopOptOut: [],
      alertHistory: []
    };
    atomicWriteJson(pfFile, realStore, { backup: false });
    atomicWriteJson(pfFile, { ...realStore, watchlist: ['sh600519', 'sz300750'] }, { backup: true });
    const latestBak = getLatestBackup(pfFile);
    assert.ok(latestBak && fs.existsSync(latestBak));

    const broken = '{"activePortfolioId":"pf-real", BROKEN';
    fs.writeFileSync(pfFile, broken, 'utf8');

    let quarantinedPath = null;
    captureConsoleError(() => {
      assert.throws(
        () => readPortfolio(),
        err => {
          assert.ok(err instanceof DataSafetyError);
          assert.equal(err.code, 'PORTFOLIO_DATA_CORRUPT');
          assert.equal(err.statusCode, 500);
          assert.equal(err.dataCorrupt, true);
          quarantinedPath = err.quarantinedPath;
          assert.ok(quarantinedPath && fs.existsSync(quarantinedPath));
          assert.equal(err.latestBackup, latestBak);
          return true;
        }
      );
    });

    assert.equal(fs.existsSync(pfFile), false);
    assert.equal(getLatestQuarantinedFile(pfFile), quarantinedPath);

    // 模拟刷新页面再次 GET：文件缺失但同目录存在 .corrupt-*，不得走首次运行初始化演示数据
    captureConsoleError(() => {
      assert.throws(
        () => readPortfolio(),
        err => {
          assert.ok(err instanceof DataSafetyError);
          assert.equal(err.code, 'PORTFOLIO_DATA_CORRUPT');
          assert.equal(err.statusCode, 500);
          assert.equal(err.dataCorrupt, true);
          assert.equal(err.quarantinedPath, quarantinedPath);
          assert.equal(err.latestBackup, latestBak);
          assert.ok(err.message.includes(quarantinedPath));
          assert.ok(err.message.includes(latestBak));
          assert.ok(err.message.includes('绝不回退演示数据'));
          return true;
        }
      );
    });

    assert.equal(fs.existsSync(pfFile), false, '再次读取不得重新生成演示 portfolio.json');
    assert.equal(fs.readFileSync(quarantinedPath, 'utf8'), broken);
    assert.equal(listQuarantinedFiles(pfFile).length, 1);

    // 连续第三次读取仍保持一致
    captureConsoleError(() => {
      assert.throws(() => readRawStore(), err => {
        assert.equal(err.code, 'PORTFOLIO_DATA_CORRUPT');
        assert.equal(err.quarantinedPath, quarantinedPath);
        return true;
      });
    });
    assert.equal(fs.existsSync(pfFile), false);
    assert.deepEqual(findTmpFiles(tmpDir), []);
  });
});

// --- 11. 配置类文件损坏隔离后再次读取仍报错不回默认数据 ---

test('配置类文件损坏隔离后再次读取仍显式报错不回默认；纯缓存仍返回 null', () => {
  const configCases = [
    { name: 'strategies.json', read: () => readStrategyConfig() },
    { name: 'datasource.json', read: () => readDatasourceConfig() },
    { name: 'digest-config.json', read: () => readDigestConfig() },
    { name: 'macro-config.json', read: () => readMacroConfig() },
    { name: 'macro-incidents.json', read: () => readMacroIncidents() },
    { name: 'screeners.json', read: () => readScreeners() },
    { name: 't0-records.json', read: () => getT0HistorySummary() }
  ];

  for (const tc of configCases) {
    withTempDataDir(tmpDir => {
      const target = path.join(tmpDir, tc.name);
      fs.writeFileSync(target, '{corrupt', 'utf8');

      let quarantinedPath = null;
      captureConsoleError(() => {
        assert.throws(
          tc.read,
          err => {
            assert.ok(err instanceof DataSafetyError);
            assert.equal(err.code, 'DATA_FILE_CORRUPT');
            assert.equal(err.statusCode, 500);
            assert.equal(err.dataCorrupt, true);
            quarantinedPath = err.quarantinedPath;
            assert.ok(quarantinedPath && fs.existsSync(quarantinedPath));
            return true;
          }
        );
      });

      assert.equal(fs.existsSync(target), false);

      // 第二次读取仍抛错，绝不静默初始化默认配置
      captureConsoleError(() => {
        assert.throws(
          tc.read,
          err => {
            assert.ok(err instanceof DataSafetyError);
            assert.equal(err.code, 'DATA_FILE_CORRUPT');
            assert.equal(err.statusCode, 500);
            assert.equal(err.dataCorrupt, true);
            assert.equal(err.quarantinedPath, quarantinedPath);
            assert.ok(err.message.includes(quarantinedPath));
            return true;
          }
        );
      });

      assert.equal(fs.existsSync(target), false, `${tc.name} 再次读取不得重新生成默认文件`);
      assert.equal(findCorruptFiles(tmpDir, tc.name).length, 1);
    });
  }

  // 纯缓存 last-screener-result.json 损坏隔离后再次读取仍返回 null，不阻断主流程
  withTempDataDir(tmpDir => {
    const cacheFile = path.join(tmpDir, 'last-screener-result.json');
    fs.writeFileSync(cacheFile, '{corrupt', 'utf8');
    captureConsoleError(() => {
      assert.equal(readLastScreenerResult(), null);
      assert.equal(readLastScreenerResult(), null);
    });
    assert.equal(fs.existsSync(cacheFile), false);
    assert.equal(findCorruptFiles(tmpDir, 'last-screener-result.json').length, 1);
  });
});

// --- 12. 损坏隔离后显式处理路径：reset confirm 成功、手动从备份恢复成功 ---

test('损坏隔离后：reset 无确认仍 400；reset confirm:true 成功并保留隔离文件；备份恢复可用', () => {
  // portfolio reset 路径
  withTempDataDir(tmpDir => {
    const pfFile = getPortfolioFile();
    fs.writeFileSync(pfFile, '{broken-portfolio', 'utf8');

    let quarantinedPath = null;
    captureConsoleError(() => {
      assert.throws(() => readPortfolio(), err => {
        quarantinedPath = err.quarantinedPath;
        return true;
      });
    });
    assert.ok(quarantinedPath && fs.existsSync(quarantinedPath));

    // 无确认 reset 仍拒绝且不写入文件
    assert.throws(
      () => resetPortfolioWithBackup({ confirm: false }),
      err => {
        assert.ok(err instanceof DataSafetyError);
        assert.equal(err.statusCode, 400);
        assert.equal(err.code, 'CONFIRM_REQUIRED');
        return true;
      }
    );
    assert.equal(fs.existsSync(pfFile), false);

    // confirm:true 成功重置，保留隔离文件供核查
    const resetRes = resetPortfolioWithBackup({ confirm: true });
    assert.equal(resetRes.portfolio.activePortfolioId, 'pf-default');
    assert.equal(resetRes.backupPath, null);
    assert.ok(fs.existsSync(pfFile));
    assert.ok(fs.existsSync(quarantinedPath), '原隔离文件应保留以便核查');
    assert.equal(fs.readFileSync(quarantinedPath, 'utf8'), '{broken-portfolio');

    // 重置后正常读取不再 500
    assert.equal(readPortfolio().activePortfolioId, 'pf-default');
    assert.deepEqual(findTmpFiles(tmpDir), []);
  });

  // strategies reset 路径
  withTempDataDir(() => {
    const strFile = getStrategiesFile();
    fs.writeFileSync(strFile, '{broken-strategies', 'utf8');

    let quarantinedPath = null;
    captureConsoleError(() => {
      assert.throws(() => readStrategyConfig(), err => {
        quarantinedPath = err.quarantinedPath;
        return true;
      });
    });
    assert.ok(quarantinedPath && fs.existsSync(quarantinedPath));

    const strReset = resetStrategyConfigWithBackup({ confirm: true });
    assert.equal(strReset.config.rsiBuy.defaults.rsi5Lower, 30);
    assert.equal(strReset.backupPath, null);
    assert.ok(fs.existsSync(strFile));
    assert.ok(fs.existsSync(quarantinedPath));
    assert.equal(readStrategyConfig().rsiBuy.defaults.rsi5Lower, 30);
  });

  // 从备份手动恢复路径（即使同目录仍有 .corrupt-*）
  withTempDataDir(() => {
    const pfFile = getPortfolioFile();
    const realStore = {
      activePortfolioId: 'pf-bak',
      portfolios: [
        {
          id: 'pf-bak',
          name: '备份实盘',
          cash: 77777,
          holdings: [{ symbol: 'sz300750', code: '300750', name: '宁德时代', shares: 300, avgCost: 210 }],
          trades: []
        }
      ],
      watchlist: ['sz300750'],
      alerts: [],
      dynamicStops: [],
      dynamicStopOptOut: [],
      alertHistory: []
    };
    atomicWriteJson(pfFile, realStore, { backup: false });
    atomicWriteJson(pfFile, { ...realStore, watchlist: ['sz300750', 'sh600036'] }, { backup: true });
    const latestBak = getLatestBackup(pfFile);
    assert.ok(latestBak && fs.existsSync(latestBak));

    fs.writeFileSync(pfFile, '{broken-after-backup', 'utf8');
    let quarantinedPath = null;
    captureConsoleError(() => {
      assert.throws(() => readPortfolio(), err => {
        quarantinedPath = err.quarantinedPath;
        return true;
      });
    });
    captureConsoleError(() => {
      assert.throws(() => readPortfolio(), err => {
        assert.equal(err.latestBackup, latestBak);
        assert.equal(err.quarantinedPath, quarantinedPath);
        return true;
      });
    });

    // 手动从备份恢复后立即恢复正常
    fs.copyFileSync(latestBak, pfFile);
    const restored = readPortfolio();
    assert.equal(restored.activePortfolioId, 'pf-bak');
    assert.equal(restored.activePortfolioName, '备份实盘');
    assert.equal(restored.cash, 77777);
    assert.ok(fs.existsSync(quarantinedPath));
  });
});

// --- 13. 真正首次运行（无文件、无隔离文件）初始化不受影响 ---

test('真正首次运行（无文件、无隔离文件）仍正常初始化默认数据', () => {
  withTempDataDir(tmpDir => {
    const pfFile = getPortfolioFile();
    const strFile = getStrategiesFile();
    assert.equal(listQuarantinedFiles(pfFile).length, 0);
    assert.equal(listQuarantinedFiles(strFile).length, 0);

    const pf = readPortfolio();
    assert.equal(pf.activePortfolioId, 'pf-default');
    assert.ok(fs.existsSync(pfFile));

    const strCfg = readStrategyConfig();
    assert.equal(strCfg.rsiBuy.defaults.rsi5Lower, 30);
    assert.ok(fs.existsSync(strFile));

    assert.equal(findCorruptFiles(tmpDir, 'portfolio.json').length, 0);
    assert.equal(findCorruptFiles(tmpDir, 'strategies.json').length, 0);
    assert.deepEqual(findTmpFiles(tmpDir), []);
  });
});
