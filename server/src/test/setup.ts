/**
 * 服务端测试全局隔离
 * ----------------------------------------------------------------------------
 * 把运行时数据文件（审计日志 / 对话历史）默认重定向到 per-worker 系统临时目录，
 * 避免路由级集成测试（import 真实 app 触发全局 auditLogger / chatMemory 落盘）
 * 污染 server/src/data/ 下的真实数据文件。
 *
 * 各测试文件自身管理的 env（WATCHLIST_FILE / PAPER_TRADING_FILE / DATA_CACHE_DIR /
 * AUDIT_LOG_FILE）会在 beforeAll 中覆盖这里的默认值，互不冲突。
 *
 * ── 临时目录生命周期（Vitest globalSetup 统一收口）──
 * 正常经 Vitest 运行时，由 `scripts/vitest-global-setup.mjs` 在测试开始前创建
 * 单次运行根目录 `%TEMP%/srs-test-run-*` 并写入 `SRS_TEST_RUN_DIR`；各 worker
 * 把自身的 `srs-test-data-<pid>` 建在该根目录下，待测试结束、全部 worker 退出
 * 且操作系统释放 SQLite 文件句柄后由主进程统一递归删除，彻底消除 Windows 上
 * `%TEMP%` 无限累积 `srs-test-data-*` 目录的问题。
 * 若在未走 `globalSetup` 的环境下直接引入本文件，则回退到 `tmpdir()` 下的
 * `srs-test-data-<pid>`，保持向后兼容。
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdirSync, rmSync } from 'node:fs';
import { setLogLevel } from '../utils/logger.js';

// 优先落在 globalSetup 分配的本次运行目录内（运行结束后整目录自动清理）；
// 未设置时回退到系统 tmpdir，pid 作后缀保证并发 worker 之间不冲突。
// Windows 上目录名不能含 ':'，故用 '-' 连接。
const baseDir = process.env.SRS_TEST_RUN_DIR?.trim() || tmpdir();
const testDataDir = join(baseDir, `srs-test-data-${process.pid}`);
// pid 会被复用（进程退出后 pid 可能被新进程接手）。先清空再建，保证拿到干净目录。
try {
  rmSync(testDataDir, { recursive: true, force: true, maxRetries: 0 });
} catch {
  /* 目录不存在或被占用（另一个同名 worker 正在用）——保留原样即可 */
}
mkdirSync(testDataDir, { recursive: true });
process.env.AUDIT_LOG_FILE = join(testDataDir, 'audit.log');
process.env.CHAT_HISTORY_FILE = join(testDataDir, 'chatHistory.json');
// 路由级测试（security/features 等）会经真实 app 写自选股/模拟盘/缓存：
// 未显式重定向的测试一律落到临时目录，杜绝污染 server/src/data/
process.env.WATCHLIST_FILE = join(testDataDir, 'watchlist.json');
process.env.PAPER_TRADING_FILE = join(testDataDir, 'paperTrading.json');
process.env.DATA_CACHE_DIR = join(testDataDir, 'cache');
// 研究报告历史与研究库此前漏了重定向：全量跑一次会把测试快照写进
// server/data/history.json 与研究库索引（表现为「历史」里多出一条测试报告）。
// 两者都支持 env 覆盖，这里一并指向临时目录。
process.env.HISTORY_FILE = join(testDataDir, 'history.json');
// 历史已改为 SQLite：HISTORY_DB_FILE 优先于由 HISTORY_FILE 推导的路径，
// 显式指向临时目录，避免外部环境变量把测试写进真实 server/data/history.db。
process.env.HISTORY_DB_FILE = join(testDataDir, 'history.db');
// 运行时设置（Webhook / 历史容量）同理：不允许读到开发机上的真实设置。
process.env.SETTINGS_FILE = join(testDataDir, 'settings.json');
process.env.RESEARCH_LIBRARY_DIR = join(testDataDir, 'research-runs');
// 深度研究断点同理：续跑路由/服务测试若忘了各自重定向，也不该写进真实 server/data。
process.env.RESEARCH_CHECKPOINT_DIR = join(testDataDir, 'research-checkpoints');
// 其余所有落盘到 DATA_ROOT（或 server/src/data）的存储一并重定向到临时目录：
// 防止路由/集成测试（如 routes.quantDateRangeGate / analyzeInFlight 等）在不显式设置
// 对应 env 时把测试记录写进开发机真实 server/data/（factorExperiments.json / outcomes.json 等）。
process.env.MODEL_CALIBRATION_FILE = join(testDataDir, 'modelCalibration.json');
process.env.FACTOR_LEDGER_FILE = join(testDataDir, 'factorExperiments.json');
process.env.HARNESS_POLICY_FILE = join(testDataDir, 'harnessPolicy.json');
process.env.IMPROVEMENT_LEDGER_FILE = join(testDataDir, 'improvements.json');
process.env.AUTO_RESEARCH_LEDGER_FILE = join(testDataDir, 'autoResearchLedger.json');
process.env.AUTO_RESEARCH_LEDGER_MD_FILE = join(testDataDir, 'autoResearchLedger.md');
process.env.RESEARCH_DIGEST_FILE = join(testDataDir, 'researchDigests.json');
process.env.QUANT_SCREENER_FILE = join(testDataDir, 'screenerLatest.json');
process.env.ANALYSIS_CHECKPOINT_DIR = join(testDataDir, 'checkpoints');
process.env.OUTCOME_FILE = join(testDataDir, 'outcomes.json');
process.env.THESIS_FILE = join(testDataDir, 'theses.json');
process.env.WATCHLIST_ALERTS_FILE = join(testDataDir, 'watchlistAlerts.json');
process.env.MASTER_CACHE = join(testDataDir, 'stockMaster.json');
// 基本面（年报/季度财报）缓存默认关闭：路由级集成测试逐用例 mock 其返回值，
// 缓存会让后序用例读到前序用例的数据（与 beforeEach 的 mockReset 语义冲突）。
// 需要验证缓存行为的测试在用例内显式把 TTL 设为正数即可。
process.env.QUANT_FINANCIAL_CACHE_TTL_HOURS = '0';
process.env.QUANT_QUARTERLY_CACHE_TTL_HOURS = '0';

// 静音结构化日志（路由级测试 import 真实 app 会产生大量 HTTP request / warn 噪音）。
// 依赖日志输出的测试（env.test.ts / telemetry.test.ts）会在用例内显式 setLogLevel 恢复。
setLogLevel('error');
