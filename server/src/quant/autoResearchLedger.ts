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
 *   - 台账**读取**失败（文件损坏或结构不合法）不再静默当成空台账：readStore 返回 degraded
 *     标记，写回拒绝覆盖源文件，累计试验计数由调用方 fail-closed；只有**写入**失败仍按
 *     「返回 null、不阻断主流程」处理（主流程的结论不因台账写不进去而作废）。
 *
 * 可复核性（借鉴 PrismQuant 的预注册与试验计数纪律，Apache-2.0；仅借思路，未复制代码）：
 *   - 每条运行记录携带 registration（研究计划指纹 / 数据指纹与区间 / 声明候选 / 累计试验数），
 *     事后改假设、改门禁或换数据，都会与台账里留下的指纹对不上；
 *   - 累计试验与留出盲测计数严格单调持久化：台账明细按容量上限（默认 MAX_AUTO_RESEARCH_RUNS = 200）
 *     淘汰最旧运行记录时，被淘汰记录携带的试验数按 `(mode, stockCode, dataRange)` 精确折叠进
 *     独立持久化的 `archivedCounters.trialBuckets`，被淘汰记录的留出盲测指纹计数同步折叠进
 *     `archivedCounters.holdoutEvaluations`。因此 `countPriorAutoResearchTrials`（DSR 搜索次数 N
 *     与 `budget.maxCumulativeTrials`）及 `countPriorHoldoutEvaluations` 跨越容量淘汰仍严格单调、
 *     永不回落；对旧版无 `archivedCounters` 字段的台账 100% 向后兼容，若 `archivedCounters`
 *     被篡改或畸形则与 `items` 一样严格 fail-closed（返回 degraded 且拒绝覆盖源文件）。
 */
import * as fs from 'fs';
import * as path from 'path';

import { DATA_ROOT } from '../dataRoot.js';
import type { MonteCarloRobustness, RobustnessGrade } from './monteCarlo.js';

/** 研究目标函数 */
export type AutoResearchObjective = 'sharpe' | 'ic_ir' | 'calmar' | 'composite';

/** 研究模式：策略回测 / 因子表达式 */
export type AutoResearchMode = 'strategy' | 'factor';

/** 单轮迭代的显式采信决策 */
export type AutoResearchDecision = 'keep' | 'discard';

/** 循环停止原因（budget_trials = 同一标的的累计试验预算用尽） */
export type AutoResearchStopReason =
  'completed' | 'budget_iterations' | 'budget_duration' | 'budget_trials' | 'no_hypotheses';

/** 预算约束 */
export interface ResearchBudget {
  /** 最大迭代次数（夹紧至 [1, 100]） */
  maxIterations: number;
  /** 最大执行时长（毫秒，夹紧至 [100, 60000]） */
  maxDurationMs: number;
  /**
   * 累计试验预算：台账内同一标的、同一数据上「历史已评估次数 + 本次评估次数」的上限（正整数）。
   * 缺省 = 不设上限。超出即停止评估并以 budget_trials 收尾——预算用尽后正确的动作是换数据
   * 或放弃该假设，而不是继续在同一份数据上试到通过为止。
   */
  maxCumulativeTrials?: number;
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
  /**
   * 以下为稳健性门禁：均默认关闭，且只在策略模式生效（因子模式没有「成交」与买入持有基准，
   * 解析时会提示不适用）。三项分别对应 PrismQuant 判定门的 (a)(b) 跑赢基准、(d) 执行延迟
   * 衰减、(f) 高成本下仍成立。
   */
  /** 是否要求候选夏普跑赢买入持有基准 */
  requireBeatBenchmark?: boolean;
  /** 跑赢基准的年化夏普超额下限（仅 requireBeatBenchmark 时生效；缺省 0 = 严格跑赢即可） */
  minSharpeExcess?: number;
  /** 执行延迟稳健性：成交再顺延一根 bar 后，相对基准的夏普超额保留率下限 ∈ [0, 1]（0/缺省 = 关闭） */
  minDelayRetention?: number;
  /** 成本压力：买卖单边各加计的基点数（0/缺省 = 关闭） */
  costStressBps?: number;
  /** 成本压力下相对基准的年化夏普超额下限（缺省 0 = 加压后仍须跑赢基准） */
  minStressedSharpeExcess?: number;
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
  /** 买入持有基准的年化夏普（仅策略模式内置评估器提供；因子模式 / 自定义评估器未给出时缺省） */
  benchmarkSharpe?: number | null;
  /** 相对基准的年化夏普超额 = sharpeRatio − benchmarkSharpe */
  sharpeExcess?: number | null;
  /** 成交再顺延一根 bar（T+2 开盘）后的年化夏普；未启用延迟门禁时为 null */
  delayedSharpe?: number | null;
  /** 延迟一日后的夏普超额保留率（下限 0）；原超额 ≤ 0 时无定义、记 null（门禁不适用）；未启用延迟门禁时为 null */
  delayRetention?: number | null;
  /** 单边加计 costStressBps 后的年化夏普；未启用成本压力门禁时为 null */
  stressedSharpe?: number | null;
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
  /** 截至本轮的累计试验序号（含台账内历史试验），即本轮 DSR 所用的搜索次数 N */
  trialsSoFar?: number;
  /** 蒙特卡洛路径稳健性评级（仅在最终胜出者且具备充足收益序列时附加） */
  robustnessGrade?: RobustnessGrade | null;
}

/** 封存留出盲测（Sealed Holdout Blind Test）一次性评估结果 */
export interface AutoResearchHoldoutEvaluation {
  /** 留出窗口年化夏普比率 */
  sharpe: number;
  /** 留出窗口总收益率（%） */
  totalReturn: number;
  /** 留出窗口最大回撤（%，非负） */
  maxDrawdown: number;
  /** 留出窗口胜率（%） */
  winRate: number;
  /** 留出窗口交易次数 */
  tradeCount: number;
  /** 留出窗口起始日期（YYYY-MM-DD） */
  startDate: string;
  /** 留出窗口结束日期（YYYY-MM-DD） */
  endDate: string;
  /** 留出窗口数据点/K 线根数 */
  barsCount: number;
  /** 留出数据段的 SHA-256 指纹（用于识别跨运行重复窥视同一留出集） */
  holdoutFingerprint: string;
  /** 纪律标记：仅对最终胜出者一次性盲测，开发阶段候选全程不可见 */
  evaluatedOnce: true;
  /** 留出盲测是否通过（sharpe > 0 且 maxDrawdown ≤ gates.maxDrawdown） */
  passed: boolean;
  /** 本次运行之前，台账内对同一 holdoutFingerprint 已执行过的盲测次数 */
  priorEvaluationsOnSameHoldout: number;
  /** 当 priorEvaluationsOnSameHoldout > 0 时触发的显式重复窥视告警 */
  repeatedHoldoutWarning?: string;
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

/**
 * 预注册与可复现信息：把「跑之前声明了什么、用的是哪份数据、此前试过多少次」钉进台账。
 * 事后修改研究计划或更换数据重跑，新记录的指纹必然不同——「先看结果再改判据」会留下痕迹。
 */
export interface AutoResearchRegistration {
  /** 解析后研究计划的 SHA-256：假设、参数、门禁、预算任一改动都会改变指纹 */
  programHash: string;
  /** 计划声明的全部候选 id（含因预算截断而未评估者） */
  candidateIds: string[];
  /** 输入数据的 SHA-256（策略模式 = OHLCV 序列；因子模式 = 截面观测或多标的面板）；无数据时为 null */
  dataFingerprint: string | null;
  /** 输入数据区间与规模；无数据时为 null */
  dataRange: {
    start: string;
    end: string;
    /** 数据点数（策略模式 = K 线根数；因子模式 = 截面观测条数或面板 K 线总数） */
    points: number;
  } | null;
  /** 本次运行之前，台账内同一标的上已评估过的试验数（计入 DSR 的搜索次数 N） */
  priorTrials: number;
  /** 累计试验数 = priorTrials + 本次已评估数 */
  cumulativeTrials: number;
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
  /** 预注册指纹与试验计数（旧版台账的存量记录可能没有） */
  registration?: AutoResearchRegistration | null;
  incumbent: AutoResearchIterationRecord | null;
  iterations: AutoResearchIterationRecord[];
  summary: {
    totalCandidates: number;
    evaluated: number;
    kept: number;
    discarded: number;
    durationMs: number;
    stopReason: AutoResearchStopReason;
    /** 最终胜出者的块自助蒙特卡洛稳健性等级（A/B/C/D/F）；无胜出者或样本不足时为 null */
    robustnessGrade?: RobustnessGrade | null;
  };
  cscv: AutoResearchCscvSummary | null;
  /** 最终胜出者的块自助蒙特卡洛路径稳健性评估（可选，旧记录可能缺省） */
  monteCarlo?: MonteCarloRobustness | null;
  /** 封存留出盲测一次性评估结果（启用 holdoutRatio/holdoutBars 且存在胜出者时落盘） */
  holdoutEvaluation?: AutoResearchHoldoutEvaluation | null;
}

export type AutoResearchRunInput = Omit<AutoResearchRunRecord, 'id' | 'createdAt'>;

/** 路径注入与容量选项（便于测试完全隔离，绝不触碰 server/data/） */
export interface AutoResearchLedgerOptions {
  ledgerPath?: string;
  markdownPath?: string;
  /** 可选覆盖台账明细保留上限（正整数，默认 MAX_AUTO_RESEARCH_RUNS = 200） */
  maxRuns?: number;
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

/**
 * 被淘汰运行记录按 `(mode, stockCode, dataRange)` 精确折叠后的持久化试验计数桶。
 * 与当前仍保留在 `items` 中的活跃记录互不重叠，合并查询时与全量历史语义完全等价。
 */
export interface ArchivedTrialBucket {
  mode: AutoResearchMode;
  /** 策略模式按标的区分；因子模式统一归一化为空字符串 '' */
  stockCode: string;
  /** 数据区间；旧版无 registration/dataRange 的记录为 null（查询时保守计入） */
  dataRange: { start: string; end: string } | null;
  /** 该维度下已被淘汰运行的累计已评估试验数（正整数） */
  trials: number;
}

/** 独立持久化的淘汰归档累计计数器（跨容量上限淘汰保持严格单调） */
export interface ArchivedLedgerCounters {
  /** 已被淘汰归档的历史运行总条数（非负整数） */
  archivedRuns: number;
  /** 按 `(mode, stockCode, dataRange)` 折叠的已淘汰试验计数桶 */
  trialBuckets: ArchivedTrialBucket[];
  /** 按 `holdoutFingerprint` 折叠的已淘汰留出盲测次数（值为正整数） */
  holdoutEvaluations: Record<string, number>;
}

interface LedgerStore {
  items: AutoResearchRunRecord[];
  archivedCounters: ArchivedLedgerCounters;
}

const DEFAULT_LEDGER_FILE = path.join(DATA_ROOT, 'autoResearchLedger.json');

/** 台账容量上限：超出后淘汰最旧运行记录（试验与留出计数自动折叠进 archivedCounters） */
export const MAX_AUTO_RESEARCH_RUNS = 200;

function resolveMaxRuns(opts: AutoResearchLedgerOptions = {}): number {
  return typeof opts.maxRuns === 'number' && Number.isFinite(opts.maxRuns)
    ? Math.max(1, Math.floor(opts.maxRuns))
    : MAX_AUTO_RESEARCH_RUNS;
}

function emptyArchivedCounters(): ArchivedLedgerCounters {
  return {
    archivedRuns: 0,
    trialBuckets: [],
    holdoutEvaluations: {},
  };
}

function emptyStore(): LedgerStore {
  return {
    items: [],
    archivedCounters: emptyArchivedCounters(),
  };
}

function cloneArchivedCounters(counters: ArchivedLedgerCounters): ArchivedLedgerCounters {
  return {
    archivedRuns: counters.archivedRuns,
    trialBuckets: counters.trialBuckets.map((b) => ({
      mode: b.mode,
      stockCode: b.stockCode,
      dataRange: b.dataRange ? { start: b.dataRange.start, end: b.dataRange.end } : null,
      trials: b.trials,
    })),
    holdoutEvaluations: { ...counters.holdoutEvaluations },
  };
}

/** 读取结果缓存：键 = 路径 + mtime + size，外部写入后不会读到陈旧内容 */
let storeCache: { key: string; store: LedgerStore } | null = null;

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

/** 台账读取结果：degraded = 源文件不可读或结构不合法，空 items 不代表「没有历史」 */
interface StoreReadResult {
  store: LedgerStore;
  degraded: boolean;
}

/** 校验单条落盘记录的基础结构，防止篡改/损坏条目（如 {"items":[null]}）绕过 fail-closed */
function isValidRunRecord(item: unknown): item is AutoResearchRunRecord {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const r = item as Record<string, unknown>;
  if (typeof r.id !== 'string' || r.id.length === 0) return false;
  if (typeof r.createdAt !== 'string') return false;
  if (typeof r.programName !== 'string') return false;
  if (r.mode !== 'strategy' && r.mode !== 'factor') return false;
  if (
    r.objective !== 'sharpe' &&
    r.objective !== 'ic_ir' &&
    r.objective !== 'calmar' &&
    r.objective !== 'composite'
  ) {
    return false;
  }
  if (!Array.isArray(r.iterations)) return false;
  const s = r.summary as Record<string, unknown> | null | undefined;
  if (!s || typeof s !== 'object' || Array.isArray(s)) return false;
  if (
    typeof s.evaluated !== 'number' ||
    !Number.isInteger(s.evaluated) ||
    s.evaluated < 0 ||
    typeof s.kept !== 'number' ||
    !Number.isInteger(s.kept) ||
    s.kept < 0 ||
    typeof s.discarded !== 'number' ||
    !Number.isInteger(s.discarded) ||
    s.discarded < 0 ||
    typeof s.totalCandidates !== 'number' ||
    !Number.isInteger(s.totalCandidates) ||
    s.totalCandidates < 0
  ) {
    return false;
  }
  if (r.registration !== undefined && r.registration !== null) {
    const reg = r.registration as Record<string, unknown>;
    if (
      typeof reg !== 'object' ||
      Array.isArray(reg) ||
      typeof reg.programHash !== 'string' ||
      !Array.isArray(reg.candidateIds) ||
      typeof reg.priorTrials !== 'number' ||
      !Number.isFinite(reg.priorTrials) ||
      typeof reg.cumulativeTrials !== 'number' ||
      !Number.isFinite(reg.cumulativeTrials)
    ) {
      return false;
    }
    if (reg.dataRange !== undefined && reg.dataRange !== null) {
      const dr = reg.dataRange as Record<string, unknown>;
      if (
        typeof dr !== 'object' ||
        Array.isArray(dr) ||
        typeof dr.start !== 'string' ||
        dr.start.length === 0 ||
        typeof dr.end !== 'string' ||
        dr.end.length === 0 ||
        typeof dr.points !== 'number' ||
        !Number.isSafeInteger(dr.points) ||
        dr.points < 0
      ) {
        return false;
      }
    }
  }
  if (r.holdoutEvaluation !== undefined && r.holdoutEvaluation !== null) {
    const he = r.holdoutEvaluation as Record<string, unknown>;
    if (
      typeof he !== 'object' ||
      Array.isArray(he) ||
      typeof he.holdoutFingerprint !== 'string' ||
      he.holdoutFingerprint.length === 0 ||
      he.holdoutFingerprint === '__proto__' ||
      he.holdoutFingerprint === 'constructor' ||
      he.holdoutFingerprint === 'prototype' ||
      he.evaluatedOnce !== true
    ) {
      return false;
    }
  }
  return true;
}

/** 校验单条归档试验计数桶结构 */
function isValidArchivedTrialBucket(raw: unknown): raw is ArchivedTrialBucket {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const b = raw as Record<string, unknown>;
  if (b.mode !== 'strategy' && b.mode !== 'factor') return false;
  if (typeof b.stockCode !== 'string') return false;
  if (b.mode === 'factor' && b.stockCode !== '') return false;
  if (b.dataRange !== null) {
    if (!b.dataRange || typeof b.dataRange !== 'object' || Array.isArray(b.dataRange)) {
      return false;
    }
    const dr = b.dataRange as Record<string, unknown>;
    if (
      typeof dr.start !== 'string' ||
      dr.start.length === 0 ||
      typeof dr.end !== 'string' ||
      dr.end.length === 0
    ) {
      return false;
    }
  }
  if (typeof b.trials !== 'number' || !Number.isSafeInteger(b.trials) || b.trials <= 0) {
    return false;
  }
  return true;
}

/** 严格校验独立持久化归档计数器结构，防止篡改（负数、NaN、null、非对象、越界等）绕过 fail-closed */
function isValidArchivedCounters(raw: unknown): raw is ArchivedLedgerCounters {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const ac = raw as Record<string, unknown>;
  if (
    typeof ac.archivedRuns !== 'number' ||
    !Number.isSafeInteger(ac.archivedRuns) ||
    ac.archivedRuns < 0
  ) {
    return false;
  }
  if (!Array.isArray(ac.trialBuckets) || !ac.trialBuckets.every(isValidArchivedTrialBucket)) {
    return false;
  }
  const holdoutRaw = ac.holdoutEvaluations as Record<string, unknown> | null | undefined;
  if (!holdoutRaw || typeof holdoutRaw !== 'object' || Array.isArray(holdoutRaw)) {
    return false;
  }
  let totalArchivedHoldouts = 0;
  for (const [fp, count] of Object.entries(holdoutRaw)) {
    if (
      fp.length === 0 ||
      fp === '__proto__' ||
      fp === 'constructor' ||
      fp === 'prototype' ||
      typeof count !== 'number' ||
      !Number.isSafeInteger(count) ||
      count <= 0
    ) {
      return false;
    }
    totalArchivedHoldouts += count;
    if (!Number.isSafeInteger(totalArchivedHoldouts)) return false;
  }
  if (ac.archivedRuns === 0 && (ac.trialBuckets.length > 0 || totalArchivedHoldouts > 0)) {
    return false;
  }
  if (totalArchivedHoldouts > ac.archivedRuns) {
    return false;
  }
  return true;
}

function readStore(opts: AutoResearchLedgerOptions = {}): StoreReadResult {
  const { jsonPath } = resolveAutoResearchLedgerPaths(opts);
  let key = jsonPath;
  try {
    if (fs.existsSync(jsonPath)) {
      const stat = fs.statSync(jsonPath);
      key = `${jsonPath}|${stat.mtimeMs}|${stat.size}`;
    }
  } catch {
    /* stat 失败：沿用路径键，下面仍会走读取分支并按结果判定 degraded */
  }
  if (storeCache && storeCache.key === key) {
    return { store: storeCache.store, degraded: false };
  }

  if (!fs.existsSync(jsonPath)) {
    const store = emptyStore();
    storeCache = { key, store };
    return { store, degraded: false };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf-8')) as Record<string, unknown>;
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      Array.isArray(parsed.items) &&
      parsed.items.every(isValidRunRecord)
    ) {
      const hasArchived = Object.prototype.hasOwnProperty.call(parsed, 'archivedCounters');
      if (hasArchived && !isValidArchivedCounters(parsed.archivedCounters)) {
        return { store: emptyStore(), degraded: true };
      }
      const normalized: LedgerStore = {
        items: parsed.items,
        archivedCounters: hasArchived
          ? cloneArchivedCounters(parsed.archivedCounters as ArchivedLedgerCounters)
          : emptyArchivedCounters(),
      };
      storeCache = { key, store: normalized };
      return { store: normalized, degraded: false };
    }
    // 结构不合法（含单项畸形/null）：不缓存空台账——否则下一次写入会把历史覆盖成只剩新记录
    return { store: emptyStore(), degraded: true };
  } catch {
    // 文件损坏或瞬时读失败：同样不缓存，交由调用方 fail-closed
    return { store: emptyStore(), degraded: true };
  }
}

function writeStore(store: LedgerStore, opts: AutoResearchLedgerOptions = {}): boolean {
  const { jsonPath, markdownPath } = resolveAutoResearchLedgerPaths(opts);
  const maxRuns = resolveMaxRuns(opts);
  const jsonTmp = `${jsonPath}.tmp`;
  const mdTmp = `${markdownPath}.tmp`;
  const cleanupTmps = () => {
    for (const tmp of [jsonTmp, mdTmp]) {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {
        /* 尽力清理临时文件 */
      }
    }
  };
  // 两阶段提交：先写齐两个 tmp，再依次 rename；Markdown 先落位、JSON 最后落位，
  // 任何一步失败都回滚到「双文件均为旧内容」，杜绝 JSON 新 / Markdown 旧的半提交。
  try {
    fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
    fs.mkdirSync(path.dirname(markdownPath), { recursive: true });
    fs.writeFileSync(jsonTmp, JSON.stringify(store, null, 2), 'utf-8');
    fs.writeFileSync(
      mdTmp,
      renderAutoResearchLedgerMarkdown(store.items, store.archivedCounters, maxRuns),
      'utf-8',
    );
  } catch {
    cleanupTmps();
    storeCache = null;
    return false;
  }
  const prevMd = fs.existsSync(markdownPath) ? fs.readFileSync(markdownPath, 'utf-8') : null;
  try {
    fs.renameSync(mdTmp, markdownPath);
  } catch {
    cleanupTmps();
    storeCache = null;
    return false;
  }
  try {
    fs.renameSync(jsonTmp, jsonPath);
  } catch {
    // JSON 落位失败：把已落位的 Markdown 回滚到写入前内容（原先不存在则删除）
    try {
      if (prevMd === null) fs.unlinkSync(markdownPath);
      else fs.writeFileSync(markdownPath, prevMd, 'utf-8');
    } catch {
      /* 回滚也失败时保留现场，交由人工核对 */
    }
    cleanupTmps();
    storeCache = null;
    return false;
  }
  // 不缓存写入结果：下次读取按 mtime/size 重新判定，外部同时写入也能读到最新内容
  storeCache = null;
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

/** 门禁一行摘要：既有五项 + 启用时的稳健性门禁 */
function describeGates(gates: ResearchGates): string {
  const base = `minWF=${gates.minWalkForwardRatio}, maxDD=${gates.maxDrawdown}%, minDSR=${gates.minDsr}, minSamples=${gates.minSamples}, CSCV=${gates.requireCscvPass ? `pbo<=${gates.maxPbo}` : 'off'}`;
  const robustness: string[] = [];
  if (gates.requireBeatBenchmark) {
    robustness.push(`跑赢基准(夏普超额>=${gates.minSharpeExcess ?? 0})`);
  }
  if ((gates.minDelayRetention ?? 0) > 0) {
    robustness.push(`延迟一日保留率>=${gates.minDelayRetention}`);
  }
  if ((gates.costStressBps ?? 0) > 0) {
    robustness.push(
      `成本压力${gates.costStressBps}bps(夏普超额>=${gates.minStressedSharpeExcess ?? 0})`,
    );
  }
  return robustness.length > 0 ? `${base}, 稳健性: ${robustness.join(', ')}` : base;
}

/** 预注册指纹与试验计数（旧版台账的存量记录没有 registration 时不渲染） */
function describeRegistration(run: AutoResearchRunRecord): string[] {
  const reg = run.registration;
  if (!reg) return [];
  const fp = (v: string | null | undefined): string => (v ? `\`${v.slice(0, 16)}\`` : '-');
  const range = reg.dataRange
    ? `${reg.dataRange.start} ~ ${reg.dataRange.end}（${reg.dataRange.points} 个数据点）`
    : '未提供';
  return [
    `- **预注册指纹**: program=${fp(reg.programHash)} · data=${fp(reg.dataFingerprint)} · 声明候选 ${reg.candidateIds.length} 个`,
    `- **数据区间**: ${range}`,
    `- **累计试验**: 历史 ${reg.priorTrials} + 本次 ${run.summary.evaluated} = ${reg.cumulativeTrials}（DSR 按累计试验次数校正）`,
  ];
}

/** 现任最优的稳健性指标（对应门禁启用且指标存在时才渲染） */
function describeRobustness(m: AutoResearchIterationMetrics): string[] {
  if (typeof m.benchmarkSharpe !== 'number') return [];
  const parts = [
    `夏普超额 ${fmtNum(m.sharpeExcess, 2)}（基准夏普 ${fmtNum(m.benchmarkSharpe, 2)}）`,
  ];
  if (typeof m.delayRetention === 'number') {
    parts.push(`延迟一日成交的夏普超额保留率 ${(m.delayRetention * 100).toFixed(0)}%`);
  }
  if (typeof m.stressedSharpe === 'number') {
    parts.push(`加压成本后夏普 ${fmtNum(m.stressedSharpe, 2)}`);
  }
  return [`- **稳健性（现任最优）**: ${parts.join(' · ')}`];
}

/** 将单次自主研究运行渲染为可复现 Markdown 报告片段 */
export function renderAutoResearchRunMarkdown(run: AutoResearchRunRecord): string {
  const lines: string[] = [
    `## ${escapeCell(run.programName)} (\`${run.id}\`)`,
    '',
    `- **时间**: ${run.createdAt}`,
    `- **模式 / 目标**: \`${run.mode}\` / \`${run.objective}\`${run.stockCode ? ` · 标的 \`${run.stockCode}\`` : ''}`,
    `- **结果**: 评估 ${run.summary.evaluated}/${run.summary.totalCandidates}，保留 ${run.summary.kept}，淘汰 ${run.summary.discarded}，耗时 ${run.summary.durationMs}ms，停止原因 \`${run.summary.stopReason}\``,
    `- **门禁**: ${describeGates(run.gates)}`,
    ...describeRegistration(run),
  ];

  if (run.incumbent) {
    lines.push(
      `- **现任最优**: \`${run.incumbent.hypothesis.id}\` (${escapeCell(run.incumbent.hypothesis.label)}) · score=${fmtNum(run.incumbent.metrics.objectiveScore, 4)}, sharpe=${fmtNum(run.incumbent.metrics.sharpeRatio, 2)}, maxDD=${fmtNum(run.incumbent.metrics.maxDrawdown, 2)}%, DSR=${fmtNum(run.incumbent.metrics.dsr, 3)}`,
      ...describeRobustness(run.incumbent.metrics),
    );
  } else {
    lines.push('- **现任最优**: 无（全部候选未通过门禁）');
  }

  if (run.cscv) {
    lines.push(
      `- **候选池 CSCV**: PBO=${fmtNum(run.cscv.pbo, 3)} (${run.cscv.passed ? 'PASS' : 'FAIL'}, blocks=${run.cscv.numBlocks}, strategies=${run.cscv.numStrategies}, combos=${run.cscv.nCombinations})`,
    );
  }

  if (run.monteCarlo) {
    const mc = run.monteCarlo;
    lines.push(
      `- **蒙特卡洛稳健性**: 等级 **${mc.robustnessGrade}**（${mc.iterations} 次，块长 ${mc.blockSize} 日，样本 ${mc.sampleDays} 日）· 终值收益 P5/P50/P95 = ${fmtNum(mc.terminalReturn.p5, 2)}% / ${fmtNum(mc.terminalReturn.p50, 2)}% / ${fmtNum(mc.terminalReturn.p95, 2)}% · 正收益概率 ${(mc.probPositive * 100).toFixed(1)}% · 最大回撤 P95 = ${fmtNum(mc.maxDrawdown.p95, 2)}%`,
    );
  }

  if (run.holdoutEvaluation) {
    const he = run.holdoutEvaluation;
    lines.push(
      `- **封存留出盲测（Holdout）**: ${he.passed ? 'PASS' : 'FAIL'} · 区间 ${he.startDate} ~ ${he.endDate}（${he.barsCount} 根）· 指纹 \`${he.holdoutFingerprint.slice(0, 16)}\` · evaluatedOnce=${he.evaluatedOnce} · Sharpe=${fmtNum(he.sharpe, 2)}, Return=${fmtNum(he.totalReturn, 2)}%, MaxDD=${fmtNum(he.maxDrawdown, 2)}%, WinRate=${fmtNum(he.winRate, 1)}%, Trades=${he.tradeCount} · 同指纹历史评估 ${he.priorEvaluationsOnSameHoldout} 次`,
    );
    if (he.repeatedHoldoutWarning) {
      lines.push(`- **留出重复窥视告警**: ${escapeCell(he.repeatedHoldoutWarning)}`);
    }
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
export function renderAutoResearchLedgerMarkdown(
  runs: AutoResearchRunRecord[],
  archivedCounters?: ArchivedLedgerCounters,
  maxRuns: number = MAX_AUTO_RESEARCH_RUNS,
): string {
  const header = [
    '# AutoResearch Experiment Ledger',
    '',
    `> 共记录 **${runs.length}** 次自主研究循环（上限 ${maxRuns} 条，按时间倒序）。`,
  ];
  const archivedRuns = archivedCounters?.archivedRuns ?? 0;
  if (archivedRuns > 0) {
    const archivedTrials = (archivedCounters?.trialBuckets ?? []).reduce(
      (sum, bucket) => sum + bucket.trials,
      0,
    );
    const archivedHoldouts = Object.values(archivedCounters?.holdoutEvaluations ?? {}).reduce(
      (sum, count) => sum + count,
      0,
    );
    header.push(
      `> 已归档早期运行 **${archivedRuns}** 次（累计归档试验 **${archivedTrials}** 次，留出盲测 **${archivedHoldouts}** 次），试验与留出计数跨淘汰严格单调保留。`,
    );
  }
  header.push('');
  if (runs.length === 0) {
    header.push('_尚无自主研究运行记录。_');
    return `${header.join('\n')}\n`;
  }
  const sections = runs.map((run) => renderAutoResearchRunMarkdown(run));
  return `${header.join('\n')}${sections.join('\n\n---\n\n')}\n`;
}

interface TrialWindowKey {
  mode: AutoResearchMode;
  stockCode: string;
  dataRange: { start: string; end: string } | null;
}

function extractTrialWindowKey(run: AutoResearchRunRecord): TrialWindowKey {
  const dr = run.registration?.dataRange ?? null;
  return {
    mode: run.mode,
    stockCode: run.mode === 'strategy' ? (run.stockCode ?? '') : '',
    dataRange: dr ? { start: dr.start, end: dr.end } : null,
  };
}

function trialBucketKey(entry: TrialWindowKey): string {
  return JSON.stringify([
    entry.mode,
    entry.stockCode,
    entry.dataRange?.start ?? null,
    entry.dataRange?.end ?? null,
  ]);
}

function matchesTrialScope(entry: TrialWindowKey, scope: TrialScope): boolean {
  if (entry.mode !== scope.mode) return false;
  if (scope.mode === 'strategy' && entry.stockCode !== scope.stockCode) return false;
  if (entry.dataRange !== null && scope.dataRange !== null) {
    const disjoint =
      entry.dataRange.start > scope.dataRange.end || entry.dataRange.end < scope.dataRange.start;
    if (disjoint) return false;
  }
  return true;
}

/** 将被淘汰的历史运行记录精确折叠进独立持久化计数器（不修改入参） */
function foldEvictedRuns(
  base: ArchivedLedgerCounters,
  evicted: AutoResearchRunRecord[],
): ArchivedLedgerCounters {
  if (evicted.length === 0) return cloneArchivedCounters(base);

  const bucketMap = new Map<string, ArchivedTrialBucket>();
  for (const b of base.trialBuckets) {
    const key = trialBucketKey(b);
    const existing = bucketMap.get(key);
    if (existing) {
      existing.trials += b.trials;
    } else {
      bucketMap.set(key, {
        mode: b.mode,
        stockCode: b.stockCode,
        dataRange: b.dataRange ? { start: b.dataRange.start, end: b.dataRange.end } : null,
        trials: b.trials,
      });
    }
  }

  const holdoutMap = new Map<string, number>(Object.entries(base.holdoutEvaluations));
  let archivedRuns = base.archivedRuns;

  for (const run of evicted) {
    archivedRuns += 1;
    const evaluated = run.summary?.evaluated ?? 0;
    if (evaluated > 0) {
      const windowKey = extractTrialWindowKey(run);
      const key = trialBucketKey(windowKey);
      const existing = bucketMap.get(key);
      if (existing) {
        existing.trials += evaluated;
      } else {
        bucketMap.set(key, {
          ...windowKey,
          trials: evaluated,
        });
      }
    }
    const fp = run.holdoutEvaluation?.holdoutFingerprint;
    if (fp) {
      holdoutMap.set(fp, (holdoutMap.get(fp) ?? 0) + 1);
    }
  }

  const trialBuckets = Array.from(bucketMap.entries())
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, bucket]) => bucket);

  const holdoutEvaluations: Record<string, number> = {};
  for (const fp of Array.from(holdoutMap.keys()).sort()) {
    holdoutEvaluations[fp] = holdoutMap.get(fp)!;
  }

  return {
    archivedRuns,
    trialBuckets,
    holdoutEvaluations,
  };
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
  const { store, degraded } = readStore(opts);
  // 源文件不可读/结构不合法：拒绝写回，避免把可能仍可人工修复的历史覆盖成只剩新记录
  if (degraded) return null;
  const maxRuns = resolveMaxRuns(opts);
  const item: AutoResearchRunRecord = {
    ...input,
    id: makeRunId(),
    createdAt: new Date().toISOString(),
  };
  const combined = [item, ...store.items];
  const retained = combined.slice(0, maxRuns);
  const evicted = combined.slice(maxRuns);
  const next: LedgerStore = {
    items: retained,
    archivedCounters: foldEvictedRuns(store.archivedCounters, evicted),
  };
  return writeStore(next, opts) ? item : null;
}

/** 读取独立持久化的淘汰归档累计计数器（返回防御性拷贝） */
export function getAutoResearchArchivedCounters(opts: AutoResearchLedgerOptions = {}): {
  counters: ArchivedLedgerCounters;
  degraded: boolean;
} {
  const { store, degraded } = readStore(opts);
  if (degraded) return { counters: emptyArchivedCounters(), degraded: true };
  return { counters: cloneArchivedCounters(store.archivedCounters), degraded: false };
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
  const items = [...readStore(opts).store.items].sort(byCreatedAtDesc);
  const limit = Number.isFinite(opts.limit) ? Math.max(1, Math.floor(opts.limit!)) : 20;
  return items.slice(0, limit);
}

/** 汇总自主研究台账统计 */
export function summarizeAutoResearchLedger(
  opts: AutoResearchLedgerOptions = {},
): AutoResearchLedgerSummary {
  const items = [...readStore(opts).store.items].sort(byCreatedAtDesc);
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

/** 试验计数的归属范围：判定一条历史记录算不算「在同一份数据上试过」 */
export interface TrialScope {
  mode: AutoResearchMode;
  /** 策略模式按标的区分；因子模式是截面研究，不按标的区分 */
  stockCode: string;
  /** 本次运行的数据区间；未知时传 null（此时同范围内的历史运行全部计入） */
  dataRange: { start: string; end: string } | null;
}

/** 累计试验计数的读取结果 */
export interface PriorTrialCount {
  /** 台账内可计入的历史试验数；degraded 为 true 时不可信 */
  trials: number;
  /** 台账不可读或结构不合法：调用方必须 fail-closed，不能把「读不出」当成「没有历史」 */
  degraded: boolean;
}

/**
 * 汇总本次运行之前的累计试验数（供 DSR 的搜索次数 N 使用）。
 *
 * 只有「同一研究模式 + 同一标的（策略模式）+ 数据区间重叠」的历史运行才计入——换一段
 * 不重叠的数据重做研究，是对新样本的独立检验，不该被旧账拖累。三条取舍：
 *   - 历史记录没有数据区间（旧版台账）时无法证明用的是另一段数据，照常计入；
 *   - 只统计已入账的运行：dryRun 演练不落盘，因此不计数（演练同样会看到结果，
 *     想靠反复演练搜索参数再「正式」跑一次的，属于使用纪律问题，台账无法替人把关）；
 *   - 台账不可读/结构不合法时返回 degraded（计数为 0 但**不可用**），由调用方拒绝运行，
 *     避免把「读不出历史」当成「历史 0 次试验」而放宽 DSR 与累计预算；
 *   - 跨容量淘汰严格单调：超出容量上限被淘汰的早期运行会先按 `(mode, stockCode, dataRange)`
 *     精确折叠进独立持久化的 `archivedCounters.trialBuckets`，与当前保留的 `items` 求和得到完整
 *     历史试验数，超过 MAX_AUTO_RESEARCH_RUNS 后计数仍严格不减（见模块头注释）。
 */
export function countPriorAutoResearchTrials(
  scope: TrialScope,
  opts: AutoResearchLedgerOptions = {},
): PriorTrialCount {
  const { store, degraded } = readStore(opts);
  if (degraded) return { trials: 0, degraded: true };
  let trials = 0;
  for (const bucket of store.archivedCounters.trialBuckets) {
    if (matchesTrialScope(bucket, scope)) {
      trials += bucket.trials;
    }
  }
  for (const run of store.items) {
    if (!matchesTrialScope(extractTrialWindowKey(run), scope)) continue;
    trials += run.summary?.evaluated ?? 0;
  }
  return { trials, degraded: false };
}

/** 统计台账内对同一留出盲测指纹已执行过的评估次数（跨容量淘汰严格单调，防止静默多次窥视同一留出集） */
export function countPriorHoldoutEvaluations(
  holdoutFingerprint: string,
  opts: AutoResearchLedgerOptions = {},
): { count: number; degraded: boolean } {
  const { store, degraded } = readStore(opts);
  if (degraded) return { count: 0, degraded: true };
  let count = Object.prototype.hasOwnProperty.call(
    store.archivedCounters.holdoutEvaluations,
    holdoutFingerprint,
  )
    ? store.archivedCounters.holdoutEvaluations[holdoutFingerprint]
    : 0;
  for (const run of store.items) {
    if (run.holdoutEvaluation?.holdoutFingerprint === holdoutFingerprint) {
      count += 1;
    }
  }
  return { count, degraded: false };
}

/** 清空台账（测试隔离用） */
export function clearAutoResearchLedger(opts: AutoResearchLedgerOptions = {}): void {
  writeStore(emptyStore(), opts);
}
