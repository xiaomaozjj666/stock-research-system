/**
 * Vitest 全局临时目录隔离与自动清理
 * ----------------------------------------------------------------------------
 * 为单次 Vitest 运行创建一个根临时目录（`%TEMP%/srs-test-run-*`），并通过
 * `SRS_TEST_RUN_DIR` 传递给所有 worker（见 `server/src/test/setup.ts`）。
 *
 * 为什么不能由 worker 自身清理：
 * Windows 上测试过程中打开的 SQLite `history.db` 句柄会在 worker 生命周期内
 * 保持打开，worker 内 `rmSync` 会命中 EBUSY；而 Vitest 5 在 `close()` 时先调用
 * `globalSetup.teardown()`、随后再 `pool.close()` 销毁 worker 进程。
 *
 * 因此这里双保险：
 * 1. `teardown()` 先尝试删除（无未关闭句柄的平台/用例立即清完）；
 * 2. 同时挂载主进程 `process.once('exit', ...)`，在 `pool.close()` 结束、所有
 *    worker 退出且操作系统释放 SQLite 文件句柄后再执行同步删除，确保 `%TEMP%`
 *    零残留 `srs-test-run-*` / `srs-test-data-*` 目录。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let runDir = null;
let exitHookRegistered = false;

function removeRunDir() {
  if (!runDir) return;
  try {
    rmSync(runDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    runDir = null;
  } catch {
    // Windows 上若 worker 尚未退出、SQLite 句柄仍占用，由主进程 exit 钩子兜底删除
  }
}

export function setup() {
  removeRunDir();
  runDir = mkdtempSync(join(tmpdir(), 'srs-test-run-'));
  process.env.SRS_TEST_RUN_DIR = runDir;
  if (!exitHookRegistered) {
    exitHookRegistered = true;
    process.once('exit', removeRunDir);
  }
}

export function teardown() {
  delete process.env.SRS_TEST_RUN_DIR;
  removeRunDir();
}
