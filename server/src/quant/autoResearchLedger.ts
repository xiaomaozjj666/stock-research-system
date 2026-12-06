/**
 * 自主研究台账（AutoResearch Ledger）
 * ----------------------------------------------------------------------------
 * 受 karpathy/autoresearch 启发，把每一次声明式 `program.md` 自主研究循环的
 * 全部迭代过程落盘为「双格式可复现资产」：
 *   1. JSON 台账（结构化查询、API 回放、统计汇总）
 *   2. Markdown 台账（人类可读研究日志、实验决策表、可直接纳入复盘报告）
 *
 * 与 factorLedger / improvementLedger 同范式：
 *   - 环境变量重定向（AUTO_RESEARCH_LEDGER_FILE / AUTO_RESEARCH_LEDGER_MD_FILE）
 *   - 支持函数级路径注入（opts.ledgerPath / opts.markdownPath），测试零污染
 *   - tmp + rename 原子写 + 进程内串行锁 + 容量上限淘汰（MAX_AUTO_RESEARCH_RUNS）
 *   - IO 失败静默降级返回 null，绝不阻断主流程
 */
import * as fs from 'fs';
import * as path from 'path';

import { DATA_ROOT } from '../dataRoot.js';

/** 研究目标函数 */
export type AutoResearchObjective = 'sharpe' | 'ic_ir' | 'calmar' | 'composite';

/** 研究模式：策略回测 / 因子表达式 */
export type AutoResearchMode = 'strategy' | 'factor';

/** 单轮迭代的显式采信决策 */
export type AutoResearchDecision = 'keep' | 'discard';

/** 循环停止原因 */
export type AutoResearchStopReason =
  'completed' | 'budget_iterations' | 'budget_duration' | 'no_hypotheses';

/** 预算约束 */
export interface ResearchBudget {
  /** 最大迭代次数（夹紧至 [1, 100]） */
  maxIterations: number;
  /** 最大执行时长（毫秒，夹紧至 [100, 60000]） */
  maxDurationMs: number;
}

/** 过拟合与稳健性门禁阈值 */
export interface ResearchGates {
  /** 滚动样本外/样本内比率下限（Walk-Forward ratio） */
  minWalkForwardRatio: number;
  /** 最大回撤上限（百分比，如 25 表示 ≤ 25%） */
  maxDrawdown: number;
  /** Deflated Sharpe Ratio 下限 ∈ [0, 1] */
  minDsr: number;
  /** Probabilistic Sharpe Ratio 下限 ∈ [0, 1]（可选，默认 0） */
  minPsr: number;
  /** 最小有效样本数（日收益数或因子截面观测数） */
  minSamples: number;
  /** 是否强制要求 CSCV 过拟合检验通过（pbo ≤ maxPbo） */
  requireCscvPass: boolean;
  /** CSCV 回测过拟合概率 PBO 上限 ∈ [0, 1]（默认 0.5） */
  maxPbo: number;
}

/** 单个候选研究假设 */
export interface ResearchHypothesis {
  id: string;
  label: string;
  kind: AutoResearchMode;
  strategyType?: 'ma_cross' | 'momentum' | 'mean_reversion';
  params?: Record<string, number>;
  expression?: string;
  rationale?: string;
}

/** 单轮迭代评估得到的完整统计指标 */
export interface AutoResearchIterationMetrics {
  /** 按 program.objective 计算的标量目标分 */
  objectiveScore: number;
  /** 年化夏普比率 */
  sharpeRatio: number;
  /** 卡玛比率（年化收益 / 最大回撤） */
  calmarRatio: number;
  /** 因子信息比率 IC IR（因子模式下为真实 IC IR，策略模式下为 null） */
  icIr: number | null;
  /** 因子截面 IC 均值（因子模式下存在，策略模式下为 null） */
  icMean: number | null;
  /** 滚动样本外比率（策略模式：WF oosRatio；因子模式：OOS/IS IC 保持率） */
  walkForwardRatio: number;
  /** Walk-Forward 窗口数 */
  walkForwardFolds: number;
  /** 最大回撤（百分比 ≥ 0） */
  maxDrawdown: number;
  /** 年化收益率（百分比） */
  annualizedReturn: number;
  /** 总收益率（百分比） */
  totalReturn: number;
  /** Probabilistic Sharpe Ratio ∈ [0, 1] */
  psr: number;
  /** Deflated Sharpe Ratio ∈ [0, 1]（已按累计试验次数校正） */
  dsr: number;
  /** 截至本轮候选池的 CSCV PBO ∈ [0, 1]（无法计算时为 null） */
  cscvPbo: number | null;
  /** 有效样本量（日收益数或因子观测数） */
  samples: number;
  /** 交易次数（策略模式；因子模式为 0） */
  tradeCount: number;
}

/** 单次迭代的完整留痕 */
export interface AutoResearchIterationRecord {
  iteration: number;
  hypothesis: ResearchHypothesis;
  metrics: AutoResearchIterationMetrics;
  decision: AutoResearchDecision;
  /** 是否在本轮晋升为新的现任最优（incumbent） */
  promoted: boolean;
  /** 全部未通过门禁的精确原因（通过全部门禁时为空数组） */
  failedGates: string[];
  /** 决策说明（中文） */
  reason: string;
  /** 本轮评估耗时（毫秒） */
  durationMs: number;
}

/** 候选池 CSCV 汇总 */
export interface AutoResearchCscvSummary {
  pbo: number;
  nCombinations: number;
  numBlocks: number;
  numStrategies: number;
  passed: boolean;
  maxPbo: number;
}

/** 单次自主研究运行的台账记录 */
export interface AutoResearchRunRecord {
  id: string;
  createdAt: string;
  programName: string;
  objective: AutoResearchObjective;
  mode: AutoResearchMode;
  stockCode?: string;
  budget: ResearchBudget;
  gates: ResearchGates;
  incumbent: AutoResearchIterationRecord | null;
  iterations: AutoResearchIterationRecord[];
  summary: {
    totalCandidates: number;
    evaluated: number;
    kept: number;
    discarded: number;
    durationMs: number;
    stopReason: AutoResearchStopReason;
  };
  cscv: AutoResearchCscvSummary | null;
}

export type AutoResearchRunInput = Omit<AutoResearchRunRecord, 'id' | 'createdAt'>;

/** 路径注入选项（便于测试完全隔离，绝不触碰 server/data/） */
export interface AutoResearchLedgerOptions {
  ledgerPath?: string;
  markdownPath?: string;
}

export interface AutoResearchLedgerSummary {
  totalRuns: number;
  totalIterations: number;
  totalKept: number;
  totalDiscarded: number;
  keepRate: number;
  lastRunAt: string | null;
  lastProgramName: string | null;
  bestIncumbentScore: number | null;
}

interface LedgerStore {
  items: AutoResearchRunRecord[];
}

const DEFAULT_LEDGER_FILE = path.join(DATA_ROOT, 'autoResearchLedger.json');

/** 台账容量上限：超出后淘汰最旧运行记录 */
export const MAX_AUTO_RESEARCH_RUNS = 200;

let storeCache: { file: string; store: LedgerStore } | null = null;

/** 清空内存缓存（测试隔离或外部修改文件后重读） */
export function resetAutoResearchLedgerCache(): void {
  storeCache = null;
}

/** 进程内串行写锁（防并发读-改-写丢更新） */
let storeLock: Promise<void> = Promise.resolve();

export function withAutoResearchLedgerLock<T>(fn: () => Promise<T> | T): Promise<T> {
  const result = storeLock.then(() => fn());
  storeLock = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

/** 解析 JSON 与 Markdown 双台账路径（显式注入 > 环境变量 > DATA_ROOT 默认） */
export function resolveAutoResearchLedgerPaths(opts: AutoResearchLedgerOptions = {}): {
  jsonPath: string;
  markdownPath: string;
} {
  const envJson = process.env.AUTO_RESEARCH_LEDGER_FILE?.trim();
  const jsonPath = opts.ledgerPath?.trim() || envJson || DEFAULT_LEDGER_FILE;

  const envMd = process.env.AUTO_RESEARCH_LEDGER_MD_FILE?.trim();
  const derivedMd = jsonPath.toLowerCase().endsWith('.json')
    ? `${jsonPath.slice(0, -5)}.md`
    : `${jsonPath}.md`;
  // 显式注入 ledgerPath 时优先派生同目录 .md，避免 env 里的 md 路径把测试产物写到别处
  const markdownPath =
    opts.markdownPath?.trim() || (opts.ledgerPath ? derivedMd : envMd || derivedMd);

  return { jsonPath, markdownPath };
}

function readStore(opts: AutoResearchLedgerOptions = {}): LedgerStore {
  const { jsonPath } = resolveAutoResearchLedgerPaths(opts);
  if (storeCache && storeCache.file === jsonPath) return storeCache.store;
  let store: LedgerStore;
  try {
    if (!fs.existsSync(jsonPath)) {
      store = { items: [] };
    } else {
      const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf-8')) as LedgerStore;
      store = parsed && Array.isArray(parsed.items) ? parsed : { items: [] };
    }
  } catch {
    // 文件损坏或瞬时读失败：返回空台账但不钉进缓存，避免下次写入覆盖历史
    return { items: [] };
  }
  storeCache = { file: jsonPath, store };
  return store;
}

function atomicWriteFile(filePath: string, content: string): boolean {
  const tmp = `${filePath}.tmp`;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(tmp, content, 'utf-8');
    fs.renameSync(tmp, filePath);
    return true;
  } catch {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      /* 尽力清理临时文件 */
    }
    return false;
  }
}

function writeStore(store: LedgerStore, opts: AutoResearchLedgerOptions = {}): boolean {
  const { jsonPath, markdownPath } = resolveAutoResearchLedgerPaths(opts);
  const okJson = atomicWriteFile(jsonPath, JSON.stringify(store, null, 2));
  if (!okJson) {
    storeCache = null;
    return false;
  }
  const md = renderAutoResearchLedgerMarkdown(store.items);
  const okMd = atomicWriteFile(markdownPath, md);
  if (!okMd) {
    storeCache = null;
    return false;
  }
  storeCache = { file: jsonPath, store };
  return true;
}

let seq = 0;
function makeRunId(): string {
  seq += 1;
  return `ar-${Date.now().toString(36)}-${seq.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

/** 清理 Markdown 表格单元格中的竖线与换行，确保渲染结构不破坏 */
function escapeCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function fmtNum(v: number | null | undefined, digits = 3): string {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '-';
  return v.toFixed(digits);
}

/** 将单次自主研究运行渲染为可复现 Markdown 报告片段 */
export function renderAutoResearchRunMarkdown(run: AutoResearchRunRecord): string {
  const lines: string[] = [
    `## ${escapeCell(run.programName)} (\`${run.id}\`)`,
    '',
    `- **时间**: ${run.createdAt}`,
    `- **模式 / 目标**: \`${run.mode}\` / \`${run.objective}\`${run.stockCode ? ` · 标的 \`${run.stockCode}\`` : ''}`,
    `- **结果**: 评估 ${run.summary.evaluated}/${run.summary.totalCandidates}，保留 ${run.summary.kept}，淘汰 ${run.summary.discarded}，耗时 ${run.summary.durationMs}ms，停止原因 \`${run.summary.stopReason}\``,
    `- **门禁**: minWF=${run.gates.minWalkForwardRatio}, maxDD=${run.gates.maxDrawdown}%, minDSR=${run.gates.minDsr}, minSamples=${run.gates.minSamples}, CSCV=${run.gates.requireCscvPass ? `pbo<=${run.gates.maxPbo}` : 'off'}`,
  ];

  if (run.incumbent) {
    lines.push(
      `- **现任最优**: \`${run.incumbent.hypothesis.id}\` (${escapeCell(run.incumbent.hypothesis.label)}) · score=${fmtNum(run.incumbent.metrics.objectiveScore, 4)}, sharpe=${fmtNum(run.incumbent.metrics.sharpeRatio, 2)}, maxDD=${fmtNum(run.incumbent.metrics.maxDrawdown, 2)}%, DSR=${fmtNum(run.incumbent.metrics.dsr, 3)}`,
    );
  } else {
    lines.push('- **现任最优**: 无（全部候选未通过门禁）');
  }

  if (run.cscv) {
    lines.push(
      `- **候选池 CSCV**: PBO=${fmtNum(run.cscv.pbo, 3)} (${run.cscv.passed ? 'PASS' : 'FAIL'}, blocks=${run.cscv.numBlocks}, strategies=${run.cscv.numStrategies}, combos=${run.cscv.nCombinations})`,
    );
  }

  lines.push(
    '',
    '| # | Hypothesis | Decision | Score | Sharpe | IC IR | WF Ratio | MaxDD(%) | DSR | PSR | CSCV PBO | Samples | Reason |',
    '|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|',
  );

  for (const it of run.iterations) {
    const decisionTag = it.decision === 'keep' ? '**keep**' : 'discard';
    lines.push(
      `| ${it.iteration} | ${escapeCell(it.hypothesis.label)} | ${decisionTag} | ${fmtNum(it.metrics.objectiveScore, 4)} | ${fmtNum(it.metrics.sharpeRatio, 2)} | ${fmtNum(it.metrics.icIr, 3)} | ${fmtNum(it.metrics.walkForwardRatio, 2)} | ${fmtNum(it.metrics.maxDrawdown, 2)} | ${fmtNum(it.metrics.dsr, 3)} | ${fmtNum(it.metrics.psr, 3)} | ${fmtNum(it.metrics.cscvPbo, 3)} | ${it.metrics.samples} | ${escapeCell(it.reason)} |`,
    );
  }

  return lines.join('\n');
}

/** 将整份自主研究台账渲染为 Markdown 文档 */
export function renderAutoResearchLedgerMarkdown(runs: AutoResearchRunRecord[]): string {
  const header = [
    '# AutoResearch Experiment Ledger',
    '',
    `> 共记录 **${runs.length}** 次自主研究循环（上限 ${MAX_AUTO_RESEARCH_RUNS} 条，按时间倒序）。`,
    '',
  ];
  if (runs.length === 0) {
    header.push('_尚无自主研究运行记录。_');
    return `${header.join('\n')}\n`;
  }
  const sections = runs.map((run) => renderAutoResearchRunMarkdown(run));
  return `${header.join('\n')}${sections.join('\n\n---\n\n')}\n`;
}

/** 时间倒序比较器（相等返回 0，保证同毫秒写入按数组原序稳定排列） */
function byCreatedAtDesc(a: { createdAt: string }, b: { createdAt: string }): number {
  if (a.createdAt === b.createdAt) return 0;
  return a.createdAt < b.createdAt ? 1 : -1;
}

/** 写入一次自主研究运行（JSON + Markdown 双文件原子写）；失败返回 null */
export function recordAutoResearchRun(
  input: AutoResearchRunInput,
  opts: AutoResearchLedgerOptions = {},
): AutoResearchRunRecord | null {
  const store = readStore(opts);
  const item: AutoResearchRunRecord = {
    ...input,
    id: makeRunId(),
    createdAt: new Date().toISOString(),
  };
  const next: LedgerStore = {
    items: [item, ...store.items].slice(0, MAX_AUTO_RESEARCH_RUNS),
  };
  return writeStore(next, opts) ? item : null;
}

/** 异步串行写入自主研究运行 */
export function recordAutoResearchRunAsync(
  input: AutoResearchRunInput,
  opts: AutoResearchLedgerOptions = {},
): Promise<AutoResearchRunRecord | null> {
  return withAutoResearchLedgerLock(() => recordAutoResearchRun(input, opts));
}

/** 查询自主研究运行历史（按时间倒序） */
export function listAutoResearchRuns(
  opts: AutoResearchLedgerOptions & { limit?: number } = {},
): AutoResearchRunRecord[] {
  const items = [...readStore(opts).items].sort(byCreatedAtDesc);
  const limit = Number.isFinite(opts.limit) ? Math.max(1, Math.floor(opts.limit!)) : 20;
  return items.slice(0, limit);
}

/** 汇总自主研究台账统计 */
export function summarizeAutoResearchLedger(
  opts: AutoResearchLedgerOptions = {},
): AutoResearchLedgerSummary {
  const items = [...readStore(opts).items].sort(byCreatedAtDesc);
  let totalIterations = 0;
  let totalKept = 0;
  let totalDiscarded = 0;
  let bestScore: number | null = null;

  for (const run of items) {
    totalIterations += run.summary.evaluated;
    totalKept += run.summary.kept;
    totalDiscarded += run.summary.discarded;
    if (run.incumbent && Number.isFinite(run.incumbent.metrics.objectiveScore)) {
      if (bestScore === null || run.incumbent.metrics.objectiveScore > bestScore) {
        bestScore = run.incumbent.metrics.objectiveScore;
      }
    }
  }

  return {
    totalRuns: items.length,
    totalIterations,
    totalKept,
    totalDiscarded,
    keepRate: totalIterations > 0 ? Math.round((totalKept / totalIterations) * 10000) / 10000 : 0,
    lastRunAt: items.length > 0 ? items[0].createdAt : null,
    lastProgramName: items.length > 0 ? items[0].programName : null,
    bestIncumbentScore: bestScore === null ? null : Math.round(bestScore * 10000) / 10000,
  };
}

/** 清空台账（测试隔离用） */
export function clearAutoResearchLedger(opts: AutoResearchLedgerOptions = {}): void {
  writeStore({ items: [] }, opts);
}
