import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { DATA_ROOT } from '../../dataRoot.js';

/**
 * 服务端测试数据隔离守卫
 * ----------------------------------------------------------------------------
 * 防止路由/集成测试在不显式重定向 env 时写进开发机真实 `server/data/`
 * （历史事故：`routes.quantDateRangeGate` 与 `analyzeInFlight` 每次跑全量测试
 * 都会向真实 `factorExperiments.json` / `outcomes.json` 追加测试条目）。
 *
 * 1. 验证全部 21 个持久化路径 env 均已由 `server/src/test/setup.ts` 指向临时目录，
 *    绝不落在真实 `DATA_ROOT` 或 `server/src/data` 下；
 * 2. 扫描 `server/src/` 下所有引用 `DATA_ROOT` 的生产模块，提取其持久化 env 名，
 *    确保新增 `DATA_ROOT` 存储模块时同步补进 `setup.ts`。
 */

const EXPECTED_ISOLATED_ENV_VARS = [
  'AUDIT_LOG_FILE',
  'CHAT_HISTORY_FILE',
  'WATCHLIST_FILE',
  'PAPER_TRADING_FILE',
  'DATA_CACHE_DIR',
  'HISTORY_FILE',
  'HISTORY_DB_FILE',
  'SETTINGS_FILE',
  'RESEARCH_LIBRARY_DIR',
  'RESEARCH_CHECKPOINT_DIR',
  'MODEL_CALIBRATION_FILE',
  'FACTOR_LEDGER_FILE',
  'HARNESS_POLICY_FILE',
  'IMPROVEMENT_LEDGER_FILE',
  'RESEARCH_DIGEST_FILE',
  'QUANT_SCREENER_FILE',
  'ANALYSIS_CHECKPOINT_DIR',
  'OUTCOME_FILE',
  'THESIS_FILE',
  'WATCHLIST_ALERTS_FILE',
  'MASTER_CACHE',
] as const;

function isInsideDir(targetPath: string, dirPath: string): boolean {
  const rel = relative(resolve(dirPath), resolve(targetPath));
  return rel === '' || (!rel.startsWith('..') && !/^[A-Za-z]:/.test(rel));
}

function collectProdTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'test') continue;
      collectProdTsFiles(full, out);
    } else if (entry.name.endsWith('.ts') && !entry.name.includes('.test.')) {
      out.push(full);
    }
  }
  return out;
}

describe('test/setup.ts 持久化路径隔离守卫', () => {
  it('所有已知持久化 env 均已重定向到临时目录且不在真实 data 目录下', () => {
    const srcDataDir = resolve(import.meta.dirname, '..', '..', 'data');
    for (const key of EXPECTED_ISOLATED_ENV_VARS) {
      const value = process.env[key];
      expect(value, `setup.ts 缺少 ${key} 的隔离重定向`).toBeTruthy();
      expect(
        isInsideDir(String(value), DATA_ROOT),
        `${key}=${value} 不得落在真实 DATA_ROOT (${DATA_ROOT}) 下`,
      ).toBe(false);
      expect(
        isInsideDir(String(value), srcDataDir),
        `${key}=${value} 不得落在 server/src/data (${srcDataDir}) 下`,
      ).toBe(false);
    }
  });

  it('server/src 中所有使用 DATA_ROOT 的模块，其存储 env 均被 setup.ts 覆盖', () => {
    const serverSrc = resolve(import.meta.dirname, '..', '..');
    const files = collectProdTsFiles(serverSrc);
    const missing: string[] = [];

    for (const file of files) {
      const content = readFileSync(file, 'utf-8');
      if (!content.includes('DATA_ROOT') || file.endsWith('dataRoot.ts')) continue;
      const matches = content.matchAll(/process\.env\.([A-Z0-9_]+(?:_FILE|_DIR|_CACHE|_PATH))\b/g);
      for (const m of matches) {
        const envKey = m[1];
        if (!process.env[envKey]) {
          missing.push(`${relative(serverSrc, file)} -> ${envKey}`);
        }
      }
    }

    expect(missing).toEqual([]);
  });
});
