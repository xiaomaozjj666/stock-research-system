/**
 * 声明式自主研究循环（Declarative `program.md` AutoResearch Engine）
 * ----------------------------------------------------------------------------
 * 受 karpathy/autoresearch 启发，把「读研究计划 → 有界迭代实验 → 过拟合门禁判定
 * → keep/discard 晋升 → 双格式台账留痕」做成一个确定性、零外部依赖的量化内核模块。
 *
 * 核心纪律：
 *   1. 声明式输入（`program.md`）：人类或 Agent 通过 Markdown 编写研究契约
 *      （name / objective / budget / gates / hypotheses / parameterGrid），
 *      绝不执行任意代码，所有表达式仍受限于白名单 DSL（factorExpression）。
 *   2. 严格过拟合门禁：每个候选都经既有统计与回测引擎评估
 *      （Walk-Forward 样本外比率 / 最大回撤 / PSR / 按累计试验数校正的 DSR /
 *       CSCV 组合对称交叉验证 PBO / 最小样本量），任一门禁不通过即显式 `discard`
 *      并列出精确失败原因。
 *   3. 有界且确定性：严格遵守 `maxIterations` 与 `maxDurationMs` 预算，无随机源；
 *      同输入同结果，便于回归测试与复核。
 *   4. 双格式台账：每轮结果经 autoResearchLedger 原子写入 JSON + Markdown。
 *   5. 预注册可复核：运行把研究计划指纹、数据指纹与区间、声明候选、累计试验数写进台账
 *      （autoResearchLedger.registration），事后改判据或换数据重跑都会留下指纹差异。
 *   6. 试验计数只增：DSR 的搜索次数 N = 台账内同一标的历史试验数 + 本轮序号；
 *      可选 budget.maxCumulativeTrials 给「在同一份数据上试到通过为止」设上限。
 *   7. 稳健性门禁（默认关闭、仅策略模式）：跑赢买入持有基准 / 执行延迟一日后的超额
 *      保留率 / 成本压力下仍成立。
 *
 * 第 5~7 项的思路借鉴自 PrismQuant（Apache-2.0）的预注册模板、试验计数器与判定门：
 * 仅借设计思路，未复制其代码或文本。
 */
import { createHash } from 'node:crypto';

import { computePerformance, sharpeRatioAnalyzer } from './analyzers.js';
import { runBacktest } from './backtestEngine.js';
import {
  dailyReturns,
  deflatedSharpeRatio,
  excessKurtosis,
  probabilisticSharpeRatio,
  skewness,
} from './backtestEvaluator.js';
import { computePbo } from './cscv.js';
import { A_SHARE_COST_MODEL, type CostModel } from './costModel.js';
import {
  computeForwardReturn,
  evaluateFactor,
  factorReturns,
  type FactorObservation,
  type ForwardReturnEntryPriceMode,
} from './factorEvaluation.js';
import {
  buildExpressionContext,
  evaluateFactorSeries,
  parseFactorExpression,
} from './factorExpression.js';
import {
  MIN_MONTE_CARLO_DAYS,
  runBlockBootstrapMonteCarlo,
  type MonteCarloRobustness,
  type RobustnessGrade,
} from './monteCarlo.js';
import { computeBacktestTearsheet } from './tearsheet.js';
import type { OHLCVData, StrategyConfig } from './types.js';
import { walkForwardBacktest } from './walkForward.js';
import {
  countPriorAutoResearchTrials,
  countPriorHoldoutEvaluations,
  recordAutoResearchRun,
  renderAutoResearchRunMarkdown,
  type AutoResearchCscvSummary,
  type AutoResearchDecision,
  type AutoResearchHoldoutEvaluation,
  type AutoResearchIterationMetrics,
  type AutoResearchIterationRecord,
  type AutoResearchLedgerOptions,
  type AutoResearchMode,
  type AutoResearchObjective,
  type AutoResearchRegistration,
  type AutoResearchRunRecord,
  type AutoResearchStopReason,
  type ResearchBudget,
  type ResearchGates,
  type ResearchHypothesis,
} from './autoResearchLedger.js';

export type {
  AutoResearchCscvSummary,
  AutoResearchDecision,
  AutoResearchHoldoutEvaluation,
  AutoResearchIterationMetrics,
  AutoResearchIterationRecord,
  AutoResearchLedgerOptions,
  AutoResearchMode,
  AutoResearchObjective,
  AutoResearchRegistration,
  AutoResearchRunRecord,
  AutoResearchStopReason,
  MonteCarloRobustness,
  ResearchBudget,
  ResearchGates,
  ResearchHypothesis,
  RobustnessGrade,
};

/** 参数网格声明（按笛卡尔积确定性展开为候选假设） */
export interface ParameterGridSpec {
  strategyType: 'ma_cross' | 'momentum' | 'mean_reversion';
  params: Record<string, number[]>;
}

/** 解析后的研究计划（program.md 规范结构） */
export interface ResearchProgram {
  name: string;
  description?: string;
  objective: AutoResearchObjective;
  mode: AutoResearchMode;
  budget: ResearchBudget;
  gates: ResearchGates;
  hypotheses: ResearchHypothesis[];
  parameterGrid?: ParameterGridSpec;
  /** 可选：封存留出盲测比例 ∈ (0, 0.5]（缺省 0 = 关闭，保持既有行为完全兼容） */
  holdoutRatio?: number;
  /** 可选：封存留出盲测固定尾部根数/截面日数（优先级高于 holdoutRatio；缺省 0 = 关闭） */
  holdoutBars?: number;
}

export interface ParseResearchProgramResult {
  valid: boolean;
  program: ResearchProgram | null;
  errors: string[];
  warnings: string[];
  /** 合并显式假设与参数网格展开去重后的总候选数 */
  expandedHypotheses: number;
}

/** 因子面板输入（多标的 OHLCV，供因子表达式假设离线求值） */
export interface AutoResearchPanelItem {
  symbol: string;
  bars: OHLCVData[];
}

/** 自定义评估器返回（主要用于单测注入确定性桩指标，生产默认走真实量化内核） */
export interface CustomEvaluationOutput {
  metrics: Omit<AutoResearchIterationMetrics, 'objectiveScore' | 'cscvPbo'> & {
    cscvPbo?: number | null;
  };
  /** 本候选的日收益序列（供候选池 CSCV 计算） */
  dailyReturnSeries?: number[];
}

export type HypothesisEvaluator = (ctx: {
  hypothesis: ResearchHypothesis;
  iteration: number;
  program: ResearchProgram;
  stockCode: string;
}) => CustomEvaluationOutput;

/** 终态复算 DSR 所需的未舍入统计输入；N 必须取完整候选池评估完毕后的累计试验数。 */
interface DsrInput {
  sharpe: number;
  samples: number;
  skew: number;
  kurt: number;
}

interface PendingEvaluation {
  hypothesis: ResearchHypothesis;
  rawMetrics: Omit<AutoResearchIterationMetrics, 'objectiveScore' | 'cscvPbo'>;
  dailySeries: number[];
  overrideCscvPbo: number | null | undefined;
  dsrInput: DsrInput | null;
  durationMs: number;
  trialsSoFar: number;
}

function customDsrInput(dailySeries: number[]): DsrInput | null {
  if (dailySeries.length < 2) return null;
  const mean = dailySeries.reduce((sum, value) => sum + value, 0) / dailySeries.length;
  const variance =
    dailySeries.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (dailySeries.length - 1);
  return {
    sharpe: variance > 1e-24 ? mean / Math.sqrt(variance) : 0,
    samples: dailySeries.length,
    skew: skewness(dailySeries),
    kurt: excessKurtosis(dailySeries),
  };
}

export interface AutoResearchRunInputParams {
  /** 声明式 program.md 原文，或已解析的 ResearchProgram 对象 */
  program?: string | ResearchProgram;
  /** 标的代码（用于策略配置与台账标注，默认 '000001'） */
  stockCode?: string;
  /** 策略模式（或单股因子表达式）离线 K 线序列 */
  ohlcv?: OHLCVData[];
  /** 因子模式离线截面观测面板 */
  observations?: FactorObservation[];
  /** 因子模式多标的 OHLCV 面板（自动运行受限 DSL 表达式装配截面） */
  panel?: AutoResearchPanelItem[];
  /** 演练模式：只执行不写台账（默认 false） */
  dryRun?: boolean;
  /** 可选：封存留出盲测比例 ∈ [0, 0.5]（覆盖 program.md 中声明的 holdoutRatio；默认 0 关闭） */
  holdoutRatio?: number;
  /** 可选：封存留出盲测固定尾部根数（覆盖 program.md 中声明的 holdoutBars；优先级高于 holdoutRatio） */
  holdoutBars?: number;
  /** 注入台账存储路径（测试隔离用） */
  ledgerOptions?: AutoResearchLedgerOptions;
  /** 注入时钟函数（便于单测确定性覆盖 maxDurationMs 预算截断） */
  now?: () => number;
  /** 可选自定义评估器（覆盖默认回测/因子评估器） */
  evaluator?: HypothesisEvaluator;
}

export interface AutoResearchRunResult {
  runId: string;
  createdAt: string;
  program: ResearchProgram;
  mode: AutoResearchMode;
  stockCode: string;
  dryRun: boolean;
  /** 透明披露：dryRun=true 时本轮试验未落盘，不计入后续运行的累计试验计数 */
  dryRunExcludedFromCumulativeTrials: boolean;
  ledgerSaved: boolean;
  /** 预注册指纹与累计试验数（与研究计划、输入数据一一对应） */
  registration: AutoResearchRegistration;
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
    robustnessGrade: RobustnessGrade | null;
  };
  cscv: AutoResearchCscvSummary | null;
  /** 最终胜出者的块自助蒙特卡洛路径稳健性评估（无胜出者或收益序列 < 20 日时为 null） */
  monteCarlo: MonteCarloRobustness | null;
  /** 封存留出盲测一次性评估结果（未配置留出或无胜出者时为 null） */
  holdoutEvaluation: AutoResearchHoldoutEvaluation | null;
  markdownReport: string;
}

const VALID_OBJECTIVES = new Set<AutoResearchObjective>(['sharpe', 'ic_ir', 'calmar', 'composite']);
const VALID_MODES = new Set<AutoResearchMode>(['strategy', 'factor']);
const VALID_STRATEGY_TYPES = new Set<'ma_cross' | 'momentum' | 'mean_reversion'>([
  'ma_cross',
  'momentum',
  'mean_reversion',
]);

export const DEFAULT_RESEARCH_BUDGET: ResearchBudget = {
  maxIterations: 12,
  maxDurationMs: 10_000,
};

export const DEFAULT_RESEARCH_GATES: ResearchGates = {
  minWalkForwardRatio: 0.5,
  maxDrawdown: 25,
  minDsr: 0.5,
  minPsr: 0,
  minSamples: 30,
  requireCscvPass: true,
  maxPbo: 0.5,
};

const MAX_ITERATIONS_CAP = 100;
const MIN_DURATION_MS = 100;
const MAX_DURATION_MS = 60_000;
const MAX_GRID_EXPANSION = 200;

/** 内置默认声明式研究计划模板（可直接经 parseResearchProgram 解析并运行） */
export const DEFAULT_RESEARCH_PROGRAM_MD = `# A股量化策略自主研究计划

name: A股趋势与均值回归自主研究
description: 基于均线交叉、动量突破与均值回归候选族的有界自主筛选循环，执行 Walk-Forward / DSR / CSCV 防过拟合门禁与稳健性门禁。
objective: composite
mode: strategy

## Budget
- maxIterations: 8
- maxDurationMs: 10000
<!-- 可选：同一标的的累计试验预算（含台账内历史运行），超出即以 budget_trials 停止 -->
<!-- - maxCumulativeTrials: 60 -->
<!-- 可选：封存留出盲测（如 holdout_ratio: 0.2 或 holdout_bars: 40），开发阶段不可见，仅对胜出者一次性盲测 -->
<!-- - holdout_ratio: 0.2 -->

## Gates
- minWalkForwardRatio: 0.5
- maxDrawdown: 25
- minDsr: 0.5
- minPsr: 0.5
- minSamples: 40
- requireCscvPass: true
- maxPbo: 0.5
<!-- 稳健性门禁（仅策略模式）：跑赢买入持有基准 / 成交再延迟一日后的超额保留率 / 单边加计 10bps 成本后仍跑赢基准 -->
- requireBeatBenchmark: true
- minDelayRetention: 0.5
- costStressBps: 10

## Hypotheses
- id: ma_5_20 | label: 均线交叉 5/20（基准） | type: ma_cross | params: shortPeriod=5, longPeriod=20 | rationale: 经典短中趋势跟踪基线
- id: ma_10_30 | label: 均线交叉 10/30 | type: ma_cross | params: shortPeriod=10, longPeriod=30 | rationale: 降噪过滤震荡假突破
- id: mom_20 | label: 20日动量突破 | type: momentum | params: lookback=20, buyThreshold=4, sellThreshold=-3 | rationale: 中期趋势延续
- id: mr_20 | label: 20日均值回归 | type: mean_reversion | params: maPeriod=20, buyDeviation=-4, sellDeviation=4 | rationale: 震荡市超跌反弹

## Parameter Grid
- strategyType: ma_cross
- shortPeriod: [5, 8]
- longPeriod: [20, 40]
`;

function round4(v: number): number {
  if (!Number.isFinite(v)) return 0;
  const r = Math.round(v * 10000) / 10000;
  return Object.is(r, -0) ? 0 : r;
}

function round2(v: number): number {
  if (!Number.isFinite(v)) return 0;
  const r = Math.round(v * 100) / 100;
  return Object.is(r, -0) ? 0 : r;
}

function parseBool(raw: string): boolean | null {
  const s = raw.trim().toLowerCase();
  if (s === 'true' || s === 'yes' || s === '1' || s === 'on') return true;
  if (s === 'false' || s === 'no' || s === '0' || s === 'off') return false;
  return null;
}

function parseNumberStrict(raw: string): number | null {
  const cleaned = raw.trim().replace(/_/g, '');
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

/** 解析最大回撤阈值（支持 "25" / "25%" / "0.25" 统一归一到百分比口径 (0, 100]） */
function parseDrawdownPct(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.endsWith('%')) {
    const n = parseNumberStrict(trimmed.slice(0, -1));
    return n !== null && n > 0 && n <= 100 ? n : null;
  }
  const n = parseNumberStrict(trimmed);
  if (n === null || n <= 0) return null;
  const pct = n < 1 ? n * 100 : n;
  return pct > 0 && pct <= 100 ? pct : null;
}

/** 解析数字数组，如 "[5, 10, 20]" 或 "5, 10, 20" */
function parseNumberList(raw: string): number[] | null {
  const inner = raw.trim().replace(/^\[/, '').replace(/\]$/, '').trim();
  if (!inner) return null;
  const parts = inner.split(/[,，]/).map((s) => s.trim());
  const nums: number[] = [];
  for (const part of parts) {
    const n = parseNumberStrict(part);
    if (n === null) return null;
    nums.push(n);
  }
  return nums.length > 0 ? nums : null;
}

/** 解析参数串，如 "shortPeriod=5, longPeriod=20" 或 JSON 对象 */
function parseParamsRecord(raw: string): Record<string, number> | null {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
      const out: Record<string, number> = {};
      for (const [k, v] of Object.entries(obj)) {
        const n = Number(v);
        if (!Number.isFinite(n)) return null;
        out[k.trim()] = n;
      }
      return out;
    } catch {
      return null;
    }
  }
  const out: Record<string, number> = {};
  for (const pair of trimmed.split(/[,;，；]/)) {
    const p = pair.trim();
    if (!p) continue;
    const eq = p.indexOf('=');
    if (eq <= 0) return null;
    const k = p.slice(0, eq).trim();
    const v = parseNumberStrict(p.slice(eq + 1));
    if (!k || v === null) return null;
    out[k] = v;
  }
  return out;
}

/** 解析留出盲测比例（支持 "0.2" / "20%" / "0"，归一到 [0, 0.5]） */
function parseHoldoutRatio(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.endsWith('%')) {
    const n = parseNumberStrict(trimmed.slice(0, -1));
    if (n === null || n < 0 || n > 50) return null;
    return round4(n / 100);
  }
  const n = parseNumberStrict(trimmed);
  if (n === null || n < 0 || n > 0.5) return null;
  return round4(n);
}

/** 归一化节标题名称 */
function normalizeSectionName(raw: string): string {
  const s = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '');
  if (s === 'budget' || s === '预算') return 'budget';
  if (s === 'gates' || s === 'gate' || s === '门禁' || s === '门槛') return 'gates';
  if (s === 'holdout' || s === '留出' || s === '盲测' || s === '封存留出') return 'holdout';
  if (
    s === 'hypotheses' ||
    s === 'hypothesis' ||
    s === 'candidates' ||
    s === '假设' ||
    s === '候选'
  )
    return 'hypotheses';
  if (
    s === 'parametergrid' ||
    s === 'grid' ||
    s === 'paramgrid' ||
    s === '参数网格' ||
    s === '网格'
  )
    return 'grid';
  if (s === 'objective' || s === '目标') return 'objective';
  return 'root';
}

function normalizeKey(raw: string): string {
  return raw
    .trim()
    .replace(/^[-*•]\s*/, '')
    .replace(/`/g, '')
    .trim();
}

/** 生成假设去重键（同一策略与参数或同一表达式不会重复评估） */
function hypothesisSignature(h: ResearchHypothesis): string {
  if (h.kind === 'factor') {
    const expr = (h.expression ?? '').replace(/\s+/g, '');
    const pEntries = Object.entries(h.params ?? {})
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${k}=${v}`)
      .join(',');
    return `factor|${expr}|${pEntries}`;
  }
  const pEntries = Object.entries(h.params ?? {})
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join(',');
  return `strategy|${h.strategyType ?? 'ma_cross'}|${pEntries}`;
}

/** 解析单条假设行（支持 JSON / 管道键值 / 函数调用 / expression: ... 四种写法） */
function parseHypothesisLine(
  rawLine: string,
  index: number,
  defaultMode: AutoResearchMode,
  errors: string[],
): ResearchHypothesis | null {
  const line = rawLine
    .trim()
    .replace(/^[-*•]\s*/, '')
    .replace(/^\d+\.\s*/, '')
    .trim();
  if (!line) return null;

  // 1) JSON 行
  if (line.startsWith('{') && line.endsWith('}')) {
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      const expr = typeof obj.expression === 'string' ? obj.expression.trim() : undefined;
      const stRaw =
        typeof obj.strategyType === 'string'
          ? obj.strategyType.trim()
          : typeof obj.type === 'string'
            ? obj.type.trim()
            : undefined;
      const kind: AutoResearchMode =
        obj.kind === 'factor' || expr
          ? 'factor'
          : obj.kind === 'strategy' || stRaw
            ? 'strategy'
            : defaultMode;
      const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : `h${index + 1}`;
      const label = typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim() : id;
      const params: Record<string, number> = {};
      if (obj.params && typeof obj.params === 'object' && !Array.isArray(obj.params)) {
        for (const [k, v] of Object.entries(obj.params as Record<string, unknown>)) {
          const n = Number(v);
          if (!Number.isFinite(n)) {
            errors.push(`假设 #${index + 1} 参数 ${k} 需为有限数值`);
            return null;
          }
          params[k] = n;
        }
      }
      if (kind === 'strategy') {
        const st = (stRaw ?? 'ma_cross') as 'ma_cross' | 'momentum' | 'mean_reversion';
        if (!VALID_STRATEGY_TYPES.has(st)) {
          errors.push(`假设 #${index + 1} 不支持的策略类型：${stRaw}`);
          return null;
        }
        return {
          id,
          label,
          kind,
          strategyType: st,
          params,
          ...(typeof obj.rationale === 'string' ? { rationale: obj.rationale.trim() } : {}),
        };
      }
      return {
        id,
        label,
        kind: 'factor',
        ...(expr ? { expression: expr } : {}),
        ...(Object.keys(params).length > 0 ? { params } : {}),
        ...(typeof obj.rationale === 'string' ? { rationale: obj.rationale.trim() } : {}),
      };
    } catch {
      errors.push(`假设 #${index + 1} JSON 解析失败`);
      return null;
    }
  }

  // 2) 函数调用简写：ma_cross(shortPeriod=5, longPeriod=20)
  const fnMatch = /^(ma_cross|momentum|mean_reversion)\(([^)]*)\)$/.exec(line);
  if (fnMatch) {
    const strategyType = fnMatch[1] as 'ma_cross' | 'momentum' | 'mean_reversion';
    const params = parseParamsRecord(fnMatch[2]);
    if (params === null) {
      errors.push(`假设 #${index + 1} 参数格式无效：${line}`);
      return null;
    }
    return {
      id: `h${index + 1}`,
      label: line,
      kind: 'strategy',
      strategyType,
      params,
    };
  }

  // 3) 管道分隔键值：id: h1 | label: ... | type: ma_cross | params: a=1, b=2
  const segments = line
    .split('|')
    .map((s) => s.trim())
    .filter(Boolean);
  const fields: Record<string, string> = {};
  for (const seg of segments) {
    const colon = seg.indexOf(':');
    if (colon <= 0) {
      errors.push(`假设 #${index + 1} 无法识别片段（缺少 key: value）：${seg}`);
      return null;
    }
    const k = seg.slice(0, colon).trim().toLowerCase();
    const v = seg.slice(colon + 1).trim();
    fields[k] = v;
  }

  const expr = fields.expression ?? fields.expr;
  const stRaw = fields.type ?? fields.strategytype ?? fields.strategy;
  const kind: AutoResearchMode =
    fields.kind === 'factor' || expr
      ? 'factor'
      : fields.kind === 'strategy' || stRaw
        ? 'strategy'
        : defaultMode;

  const id = fields.id || `h${index + 1}`;
  const label =
    fields.label || fields.name || (expr ? `因子 ${expr}` : `${stRaw ?? 'strategy'} #${index + 1}`);
  const params = fields.params ? parseParamsRecord(fields.params) : {};
  if (params === null) {
    errors.push(`假设 #${index + 1}（${id}）params 解析失败：${fields.params}`);
    return null;
  }

  if (kind === 'strategy') {
    const st = (stRaw ?? 'ma_cross') as 'ma_cross' | 'momentum' | 'mean_reversion';
    if (!VALID_STRATEGY_TYPES.has(st)) {
      errors.push(`假设 #${index + 1}（${id}）不支持的策略类型：${stRaw}`);
      return null;
    }
    return {
      id,
      label,
      kind: 'strategy',
      strategyType: st,
      params,
      ...(fields.rationale ? { rationale: fields.rationale } : {}),
    };
  }

  return {
    id,
    label,
    kind: 'factor',
    ...(expr ? { expression: expr } : {}),
    ...(Object.keys(params).length > 0 ? { params } : {}),
    ...(fields.rationale ? { rationale: fields.rationale } : {}),
  };
}

/** 确定性展开参数网格（按参数名字典序做笛卡尔积） */
export function expandParameterGrid(
  grid: ParameterGridSpec,
  warnings: string[] = [],
): ResearchHypothesis[] {
  const keys = Object.keys(grid.params).sort();
  if (keys.length === 0) return [];

  let combos: Record<string, number>[] = [{}];
  for (const key of keys) {
    const values = grid.params[key];
    if (!Array.isArray(values) || values.length === 0) continue;
    const next: Record<string, number>[] = [];
    for (const base of combos) {
      for (const val of values) {
        next.push({ ...base, [key]: val });
        if (next.length >= MAX_GRID_EXPANSION) break;
      }
      if (next.length >= MAX_GRID_EXPANSION) break;
    }
    combos = next;
  }

  const out: ResearchHypothesis[] = [];
  for (let i = 0; i < combos.length; i += 1) {
    const params = combos[i];
    // 均线交叉：shortPeriod 必须严格小于 longPeriod，跳过无意义退化组合
    if (
      grid.strategyType === 'ma_cross' &&
      typeof params.shortPeriod === 'number' &&
      typeof params.longPeriod === 'number' &&
      params.shortPeriod >= params.longPeriod
    ) {
      warnings.push(
        `参数网格已跳过非法均线组合（shortPeriod=${params.shortPeriod} >= longPeriod=${params.longPeriod}）`,
      );
      continue;
    }
    const summary = keys.map((k) => `${k}=${params[k]}`).join(', ');
    out.push({
      id: `grid_${grid.strategyType}_${i + 1}`,
      label: `${grid.strategyType}(${summary})`,
      kind: 'strategy',
      strategyType: grid.strategyType,
      params,
      rationale: '参数网格自动展开候选',
    });
  }
  return out;
}

/**
 * 解析声明式 `program.md` 研究计划（纯函数，确定性）。
 * 支持 YAML frontmatter、Markdown 分节标题（`## Budget` / `## Gates` / `## Hypotheses` /
 * `## Parameter Grid`）以及嵌套 YAML 风格缩进块。
 */
export function parseResearchProgram(markdown: string): ParseResearchProgramResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (typeof markdown !== 'string' || markdown.trim().length === 0) {
    return {
      valid: false,
      program: null,
      errors: ['program.md 内容不能为空'],
      warnings,
      expandedHypotheses: 0,
    };
  }

  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  let h1Title = '';
  let name = '';
  let description = '';
  let objective: AutoResearchObjective = 'composite';
  let explicitMode: AutoResearchMode | null = null;
  const budget: ResearchBudget = { ...DEFAULT_RESEARCH_BUDGET };
  const gates: ResearchGates = { ...DEFAULT_RESEARCH_GATES };
  let holdoutRatio: number | undefined;
  let holdoutBars: number | undefined;
  const rawHypotheses: string[] = [];
  let gridStrategyType: 'ma_cross' | 'momentum' | 'mean_reversion' | null = null;
  const gridParams: Record<string, number[]> = {};

  let section = 'root';
  let inFrontmatter = false;
  let frontmatterClosed = false;

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const trimmed = raw.trim();

    // YAML frontmatter 分隔符（仅在文档开头识别）
    if (trimmed === '---' && i === 0) {
      inFrontmatter = true;
      continue;
    }
    if (trimmed === '---' && inFrontmatter && !frontmatterClosed) {
      inFrontmatter = false;
      frontmatterClosed = true;
      section = 'root';
      continue;
    }

    // 跳过空行、注释行与代码围栏标记
    if (!trimmed || trimmed.startsWith('```') || trimmed.startsWith('<!--')) continue;
    if (inFrontmatter && trimmed.startsWith('#')) continue;

    // Markdown 标题
    if (!inFrontmatter) {
      const h1 = /^#\s+(.+)$/.exec(trimmed);
      if (h1) {
        if (!h1Title) h1Title = h1[1].trim();
        section = 'root';
        continue;
      }
      const h2 = /^#{2,3}\s+(.+)$/.exec(trimmed);
      if (h2) {
        section = normalizeSectionName(h2[1]);
        continue;
      }
    }

    // 顶层无缩进分组键（如 `budget:` / `gates:` / `hypotheses:` / `parameterGrid:`）
    const indent = raw.length - raw.trimStart().length;
    const blockHeader = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*$/.exec(trimmed);
    if (blockHeader && indent === 0) {
      section = normalizeSectionName(blockHeader[1]);
      continue;
    }

    // 无缩进回归 root（在 frontmatter/YAML 块内结束嵌套）
    if (inFrontmatter && indent === 0 && !trimmed.startsWith('-')) {
      section = 'root';
    }

    // Hypotheses 节：列表项收集
    if (section === 'hypotheses') {
      rawHypotheses.push(trimmed);
      continue;
    }

    // 键值解析
    const cleanLine = normalizeKey(trimmed);
    const colon = cleanLine.indexOf(':');
    if (colon <= 0) {
      // ## Objective 节下允许裸值，如 "sharpe"
      if (section === 'objective') {
        const val = cleanLine.toLowerCase() as AutoResearchObjective;
        if (VALID_OBJECTIVES.has(val)) objective = val;
        else errors.push(`不支持的目标函数 objective：${cleanLine}`);
      }
      continue;
    }

    const keyRaw = cleanLine.slice(0, colon).trim();
    const key = keyRaw.toLowerCase();
    const val = cleanLine.slice(colon + 1).trim();

    // 留出盲测配置支持写在顶层、Budget、Gates 或独立 Holdout 节，降低声明门槛
    if (
      (key === 'holdoutratio' || key === 'holdout_ratio') &&
      (section === 'root' || section === 'budget' || section === 'gates' || section === 'holdout')
    ) {
      const r = parseHoldoutRatio(val);
      if (r === null) {
        errors.push(`holdoutRatio 需位于 [0, 0.5]（或 0%~50%）：${val}`);
      } else {
        holdoutRatio = r > 0 ? r : undefined;
      }
      continue;
    }
    if (
      (key === 'holdoutbars' || key === 'holdout_bars') &&
      (section === 'root' || section === 'budget' || section === 'gates' || section === 'holdout')
    ) {
      const n = parseNumberStrict(val);
      if (n === null || !Number.isInteger(n) || n < 0) {
        errors.push(`holdoutBars 需为非负整数：${val}`);
      } else {
        holdoutBars = n > 0 ? n : undefined;
      }
      continue;
    }

    if (section === 'holdout') {
      warnings.push(`已忽略未识别的 holdout 字段：${keyRaw}`);
      continue;
    }

    if (section === 'root' || section === 'objective') {
      if (key === 'name' || key === 'title') {
        name = val;
      } else if (key === 'description' || key === 'desc') {
        description = val;
      } else if (key === 'objective' || key === 'metric') {
        const objVal = val.toLowerCase() as AutoResearchObjective;
        if (VALID_OBJECTIVES.has(objVal)) objective = objVal;
        else
          errors.push(
            `不支持的目标函数 objective：${val}（可选 sharpe / ic_ir / calmar / composite）`,
          );
      } else if (key === 'mode') {
        const modeVal = val.toLowerCase() as AutoResearchMode;
        if (VALID_MODES.has(modeVal)) explicitMode = modeVal;
        else errors.push(`不支持的研究模式 mode：${val}（可选 strategy / factor）`);
      } else {
        warnings.push(`已忽略未识别的顶层字段：${keyRaw}`);
      }
    } else if (section === 'budget') {
      if (key === 'maxiterations' || key === 'max_iterations') {
        const n = parseNumberStrict(val);
        if (n === null || !Number.isInteger(n) || n < 1) {
          errors.push(`budget.maxIterations 需为正整数：${val}`);
        } else if (n > MAX_ITERATIONS_CAP) {
          budget.maxIterations = MAX_ITERATIONS_CAP;
          warnings.push(`budget.maxIterations=${n} 超过上限 ${MAX_ITERATIONS_CAP}，已夹紧`);
        } else {
          budget.maxIterations = n;
        }
      } else if (key === 'maxdurationms' || key === 'max_duration_ms') {
        const n = parseNumberStrict(val);
        if (n === null || n < MIN_DURATION_MS) {
          errors.push(`budget.maxDurationMs 需 ≥ ${MIN_DURATION_MS} 毫秒：${val}`);
        } else if (n > MAX_DURATION_MS) {
          budget.maxDurationMs = MAX_DURATION_MS;
          warnings.push(`budget.maxDurationMs=${n} 超过上限 ${MAX_DURATION_MS}ms，已夹紧`);
        } else {
          budget.maxDurationMs = Math.floor(n);
        }
      } else if (key === 'maxcumulativetrials' || key === 'max_cumulative_trials') {
        const n = parseNumberStrict(val);
        if (n === null || !Number.isInteger(n) || n < 1) {
          errors.push(`budget.maxCumulativeTrials 需为正整数：${val}`);
        } else {
          budget.maxCumulativeTrials = n;
        }
      } else {
        warnings.push(`已忽略未识别的 budget 字段：${keyRaw}`);
      }
    } else if (section === 'gates') {
      if (key === 'minwalkforwardratio' || key === 'min_walk_forward_ratio') {
        const n = parseNumberStrict(val);
        if (n === null || n < 0 || n > 5) {
          errors.push(`gates.minWalkForwardRatio 需位于 [0, 5]：${val}`);
        } else {
          gates.minWalkForwardRatio = n;
        }
      } else if (key === 'maxdrawdown' || key === 'max_drawdown') {
        const n = parseDrawdownPct(val);
        if (n === null) {
          errors.push(`gates.maxDrawdown 需位于 (0, 100]%（或小数 (0, 1)）：${val}`);
        } else {
          gates.maxDrawdown = round2(n);
        }
      } else if (key === 'mindsr' || key === 'min_dsr') {
        const n = parseNumberStrict(val);
        if (n === null || n < 0 || n > 1) {
          errors.push(`gates.minDsr 需位于 [0, 1]：${val}`);
        } else {
          gates.minDsr = n;
        }
      } else if (key === 'minpsr' || key === 'min_psr') {
        const n = parseNumberStrict(val);
        if (n === null || n < 0 || n > 1) {
          errors.push(`gates.minPsr 需位于 [0, 1]：${val}`);
        } else {
          gates.minPsr = n;
        }
      } else if (key === 'minsamples' || key === 'min_samples') {
        const n = parseNumberStrict(val);
        if (n === null || !Number.isInteger(n) || n < 4) {
          errors.push(`gates.minSamples 需为 ≥ 4 的整数：${val}`);
        } else {
          gates.minSamples = n;
        }
      } else if (key === 'requirecscvpass' || key === 'require_cscv_pass') {
        const b = parseBool(val);
        if (b === null) {
          errors.push(`gates.requireCscvPass 需为布尔值：${val}`);
        } else {
          gates.requireCscvPass = b;
        }
      } else if (key === 'maxpbo' || key === 'max_pbo') {
        const n = parseNumberStrict(val);
        if (n === null || n <= 0 || n > 1) {
          errors.push(`gates.maxPbo 需位于 (0, 1]：${val}`);
        } else {
          gates.maxPbo = n;
        }
      } else if (key === 'requirebeatbenchmark' || key === 'require_beat_benchmark') {
        const b = parseBool(val);
        if (b === null) {
          errors.push(`gates.requireBeatBenchmark 需为布尔值：${val}`);
        } else {
          gates.requireBeatBenchmark = b;
        }
      } else if (key === 'minsharpeexcess' || key === 'min_sharpe_excess') {
        const n = parseNumberStrict(val);
        if (n === null || Math.abs(n) > 10) {
          errors.push(`gates.minSharpeExcess 需为位于 [-10, 10] 的数值：${val}`);
        } else {
          gates.minSharpeExcess = n;
        }
      } else if (key === 'mindelayretention' || key === 'min_delay_retention') {
        const n = parseNumberStrict(val);
        if (n === null || n < 0 || n > 1) {
          errors.push(`gates.minDelayRetention 需位于 [0, 1]：${val}`);
        } else {
          gates.minDelayRetention = n;
        }
      } else if (key === 'coststressbps' || key === 'cost_stress_bps') {
        const n = parseNumberStrict(val);
        if (n === null || n <= 0 || n > 500) {
          errors.push(`gates.costStressBps 需为位于 (0, 500] 的数值（基点）：${val}`);
        } else {
          gates.costStressBps = n;
        }
      } else if (key === 'minstressedsharpeexcess' || key === 'min_stressed_sharpe_excess') {
        const n = parseNumberStrict(val);
        if (n === null || Math.abs(n) > 10) {
          errors.push(`gates.minStressedSharpeExcess 需为位于 [-10, 10] 的数值：${val}`);
        } else {
          gates.minStressedSharpeExcess = n;
        }
      } else {
        warnings.push(`已忽略未识别的 gates 字段：${keyRaw}`);
      }
    } else if (section === 'grid') {
      if (key === 'strategytype' || key === 'strategy_type' || key === 'type') {
        const st = val.toLowerCase() as 'ma_cross' | 'momentum' | 'mean_reversion';
        if (VALID_STRATEGY_TYPES.has(st)) gridStrategyType = st;
        else errors.push(`parameterGrid 不支持的策略类型：${val}`);
      } else {
        const nums = parseNumberList(val);
        if (nums === null) {
          errors.push(`parameterGrid.${keyRaw} 需为数值数组（如 [5, 10, 20]）：${val}`);
        } else {
          gridParams[keyRaw] = nums;
        }
      }
    }
  }

  const finalName = name || h1Title;
  if (!finalName) {
    errors.push('缺少研究计划名称（请提供 `# 标题` 或 `name: ...`）');
  }

  const defaultMode: AutoResearchMode =
    explicitMode ?? (objective === 'ic_ir' ? 'factor' : 'strategy');

  const parsedHypotheses: ResearchHypothesis[] = [];
  rawHypotheses.forEach((line, idx) => {
    const h = parseHypothesisLine(line, idx, defaultMode, errors);
    if (h) parsedHypotheses.push(h);
  });

  let parameterGrid: ParameterGridSpec | undefined;
  let expandedFromGrid: ResearchHypothesis[] = [];
  if (Object.keys(gridParams).length > 0) {
    parameterGrid = {
      strategyType: gridStrategyType ?? 'ma_cross',
      params: gridParams,
    };
    expandedFromGrid = expandParameterGrid(parameterGrid, warnings);
  }

  // 合并并按规范签名去重
  const seen = new Set<string>();
  const combined: ResearchHypothesis[] = [];
  for (const h of [...parsedHypotheses, ...expandedFromGrid]) {
    const sig = hypothesisSignature(h);
    if (seen.has(sig)) {
      warnings.push(`已去重重复假设：${h.id} (${h.label})`);
      continue;
    }
    seen.add(sig);
    combined.push(h);
  }

  // 校验所有因子假设的 DSL 表达式合法性（零 eval，受限白名单语法）
  for (const h of combined) {
    if (h.kind === 'factor' && h.expression) {
      try {
        parseFactorExpression(h.expression);
      } catch (err) {
        errors.push(`因子假设 ${h.id} 表达式非法：${(err as Error).message}`);
      }
    }
  }

  if (combined.length === 0) {
    errors.push('研究计划至少需要一个有效假设（hypotheses）或参数网格（parameterGrid）');
  }

  const inferredMode: AutoResearchMode =
    explicitMode ??
    (combined.length > 0 && combined.every((h) => h.kind === 'factor') ? 'factor' : 'strategy');
  if (inferredMode === 'factor' && hasRobustnessGates(gates)) {
    warnings.push(
      '稳健性门禁（requireBeatBenchmark / minDelayRetention / costStressBps）仅适用于策略模式，因子模式下不生效',
    );
  }

  if (errors.length > 0) {
    return {
      valid: false,
      program: null,
      errors,
      warnings,
      expandedHypotheses: combined.length,
    };
  }

  const program: ResearchProgram = {
    name: finalName,
    ...(description ? { description } : {}),
    objective,
    mode: inferredMode,
    budget,
    gates,
    hypotheses: combined,
    ...(parameterGrid ? { parameterGrid } : {}),
    ...(holdoutRatio !== undefined ? { holdoutRatio } : {}),
    ...(holdoutBars !== undefined ? { holdoutBars } : {}),
  };

  return {
    valid: true,
    program,
    errors: [],
    warnings,
    expandedHypotheses: combined.length,
  };
}

/** 计算标量目标函数得分（确定性，保证有限数值） */
export function computeObjectiveScore(
  objective: AutoResearchObjective,
  metrics: Pick<
    AutoResearchIterationMetrics,
    'sharpeRatio' | 'calmarRatio' | 'icIr' | 'walkForwardRatio' | 'dsr'
  >,
): number {
  switch (objective) {
    case 'sharpe':
      return round4(metrics.sharpeRatio);
    case 'ic_ir':
      return round4(metrics.icIr ?? metrics.sharpeRatio);
    case 'calmar':
      return round4(metrics.calmarRatio);
    case 'composite': {
      // 综合目标分：风险调整收益 + 回撤效率 + 样本外稳健性 + 多重检验校正置信度
      const baseAlpha =
        metrics.icIr !== null
          ? 0.5 * metrics.sharpeRatio + 0.5 * metrics.icIr
          : metrics.sharpeRatio;
      const calmarBounded = Math.max(-5, Math.min(5, metrics.calmarRatio));
      const wfBounded = Math.max(0, Math.min(2, metrics.walkForwardRatio));
      const dsrCentered = metrics.dsr * 2 - 1; // [0,1] -> [-1,1]
      return round4(0.4 * baseAlpha + 0.25 * calmarBounded + 0.2 * wfBounded + 0.15 * dsrCentered);
    }
  }
}

/** 是否启用了任一稳健性门禁 */
function hasRobustnessGates(gates: ResearchGates): boolean {
  return (
    gates.requireBeatBenchmark === true ||
    (gates.minDelayRetention ?? 0) > 0 ||
    (gates.costStressBps ?? 0) > 0
  );
}

/** 逐项核对过拟合与稳健性门禁，返回精确失败原因数组 */
export function evaluateResearchGates(
  metrics: AutoResearchIterationMetrics,
  gates: ResearchGates,
  mode: AutoResearchMode = 'strategy',
): string[] {
  const failed: string[] = [];

  if (metrics.samples < gates.minSamples) {
    failed.push(`有效样本不足（${metrics.samples} < ${gates.minSamples}）`);
  }
  if (metrics.walkForwardFolds === 0 || metrics.walkForwardRatio < gates.minWalkForwardRatio) {
    failed.push(
      `Walk-Forward 样本外比率未达标（${metrics.walkForwardRatio.toFixed(3)} < ${gates.minWalkForwardRatio}，窗口=${metrics.walkForwardFolds}）`,
    );
  }
  if (metrics.maxDrawdown > gates.maxDrawdown) {
    failed.push(`最大回撤超限（${metrics.maxDrawdown.toFixed(2)}% > ${gates.maxDrawdown}%）`);
  }
  if (metrics.dsr < gates.minDsr) {
    failed.push(`DSR 未达标（${metrics.dsr.toFixed(3)} < ${gates.minDsr}）`);
  }
  if (gates.minPsr > 0 && metrics.psr < gates.minPsr) {
    failed.push(`PSR 未达标（${metrics.psr.toFixed(3)} < ${gates.minPsr}）`);
  }
  if (gates.requireCscvPass) {
    if (metrics.cscvPbo === null) {
      failed.push('CSCV 检验样本不足（需 ≥4 个对齐时点与 ≥2 列策略收益）');
    } else if (metrics.cscvPbo > gates.maxPbo) {
      failed.push(`CSCV 过拟合概率超限（PBO=${metrics.cscvPbo.toFixed(3)} > ${gates.maxPbo}）`);
    }
  }

  // === 稳健性门禁（默认关闭）===
  // 只有策略模式可判定：因子模式评估的是截面预测力，没有「成交时点」与买入持有基准。
  if (mode === 'strategy' && hasRobustnessGates(gates)) {
    if (typeof metrics.benchmarkSharpe !== 'number') {
      // 门禁要求判定却拿不到基准：按未通过处理，不因为缺数据而放行
      failed.push('稳健性门禁缺少买入持有基准夏普，无法判定（需使用内置策略评估器）');
    } else {
      const bench = metrics.benchmarkSharpe;
      // 与报告口径一致：优先用已计算的 sharpeExcess（同一组舍入值），缺省时再重算
      const excess =
        typeof metrics.sharpeExcess === 'number'
          ? metrics.sharpeExcess
          : metrics.sharpeRatio - bench;
      // 「超额 > 下限」为通过：下限 0（缺省）即严格跑赢；设负值则允许最多落后该幅度
      const minExcess = gates.minSharpeExcess ?? 0;
      if (gates.requireBeatBenchmark && !(excess > minExcess)) {
        failed.push(
          `未跑赢买入持有基准（夏普超额 ${excess.toFixed(3)}，需 > ${minExcess}；基准夏普 ${bench.toFixed(2)}）`,
        );
      }
      const minDelay = gates.minDelayRetention ?? 0;
      if (minDelay > 0) {
        if (metrics.delayRetention === null) {
          // 原超额 ≤ 0：不存在「超额保留率」，延迟门禁不适用；
          // 是否跑赢基准由 requireBeatBenchmark 判定（未开启时由使用者自行取舍）
        } else if (typeof metrics.delayRetention !== 'number') {
          failed.push('执行延迟稳健性无法判定（缺少延迟一日成交后的夏普）');
        } else if (!(metrics.delayRetention >= minDelay)) {
          failed.push(
            `执行延迟一日后夏普超额保留率未达标（${metrics.delayRetention.toFixed(3)} < ${minDelay}）`,
          );
        }
      }
      const stressBps = gates.costStressBps ?? 0;
      if (stressBps > 0) {
        const minStressed = gates.minStressedSharpeExcess ?? 0;
        if (typeof metrics.stressedSharpe !== 'number') {
          failed.push('成本压力稳健性无法判定（缺少加压成本后的夏普）');
        } else {
          const stressedExcess = metrics.stressedSharpe - bench;
          if (!(stressedExcess > minStressed)) {
            failed.push(
              `成本压力（单边 +${stressBps}bps）下未跑赢基准（夏普超额 ${stressedExcess.toFixed(3)}，需 > ${minStressed}）`,
            );
          }
        }
      }
    }
  }

  return failed;
}

/** 用候选池（以及必要时的基准列）计算 CSCV / PBO */
function computePoolCscv(
  poolSeries: number[][],
  benchmarkSeries: number[],
  maxPbo: number,
): AutoResearchCscvSummary | null {
  const columns =
    poolSeries.length >= 2
      ? poolSeries
      : poolSeries.length === 1 && benchmarkSeries.length >= 4
        ? [poolSeries[0], benchmarkSeries]
        : [];
  if (columns.length < 2) return null;

  const minLen = Math.min(...columns.map((c) => c.length));
  if (minLen < 4) return null;

  // 对齐取最近 minLen 个时点，组成 T × M 矩阵
  const matrix: number[][] = [];
  for (let t = 0; t < minLen; t += 1) {
    const row: number[] = [];
    for (let s = 0; s < columns.length; s += 1) {
      const col = columns[s];
      const v = col[col.length - minLen + t];
      row.push(Number.isFinite(v) ? v : 0);
    }
    matrix.push(row);
  }

  const numBlocks = Math.max(4, Math.min(8, minLen % 2 === 0 ? minLen : minLen - 1));
  const res = computePbo(matrix, { numBlocks, performance: 'sharpe' });
  return {
    pbo: round4(res.pbo),
    nCombinations: res.nCombinations,
    numBlocks: res.numBlocks,
    numStrategies: res.numStrategies,
    passed: res.pbo <= maxPbo,
    maxPbo,
  };
}

/** 从策略回测结果计算完整统计指标（含 Walk-Forward、PSR、DSR、Calmar） */
function evaluateStrategyHypothesis(
  hypothesis: ResearchHypothesis,
  ohlcv: OHLCVData[],
  stockCode: string,
  gates: ResearchGates,
  trialsSoFar: number,
): {
  metrics: Omit<AutoResearchIterationMetrics, 'objectiveScore' | 'cscvPbo'>;
  dailyReturnSeries: number[];
  benchmarkReturnSeries: number[];
  dsrInput: DsrInput;
} {
  const strategy: StrategyConfig = {
    name: hypothesis.label,
    type: hypothesis.strategyType ?? 'ma_cross',
    stockCode,
    params: hypothesis.params ?? {},
    startDate: ohlcv[0]?.date ?? '2024-01-01',
    endDate: ohlcv[ohlcv.length - 1]?.date ?? '2025-12-31',
    costModel: 'a_share',
  };

  const bt = runBacktest(ohlcv, strategy);
  const retSeries = dailyReturns(bt.equityCurve);
  const benchSeries = dailyReturns(bt.benchmark);
  const samples = retSeries.length;

  const srDaily = (bt.sharpeRatio ?? 0) / Math.sqrt(252);
  const skew = skewness(retSeries);
  const kurt = excessKurtosis(retSeries);
  const psr = samples >= 2 ? probabilisticSharpeRatio(srDaily, samples, skew, kurt) : 0;
  const dsr =
    samples >= 2 ? deflatedSharpeRatio(srDaily, Math.max(1, trialsSoFar), samples, skew, kurt) : 0;

  // 滚动 Walk-Forward 窗口大小随序列长度自适应（保证 ≥ 2 折）
  const n = ohlcv.length;
  const trainSize = Math.max(20, Math.floor(n * 0.5));
  const testSize = Math.max(10, Math.floor(n * 0.15));
  const wf = walkForwardBacktest(runBacktest, ohlcv, strategy, {
    trainSize,
    testSize,
    step: testSize,
    oosRatioThreshold: gates.minWalkForwardRatio,
  });

  const calmar =
    bt.tearsheet?.ratios.calmarRatio ??
    (bt.maxDrawdown > 1e-12 ? bt.annualizedReturn / bt.maxDrawdown : 0);

  return {
    metrics: {
      sharpeRatio: round4(bt.sharpeRatio),
      calmarRatio: round4(calmar),
      icIr: null,
      icMean: null,
      walkForwardRatio: round4(wf.oosRatio),
      walkForwardFolds: wf.folds.length,
      maxDrawdown: round2(bt.maxDrawdown),
      annualizedReturn: round2(bt.annualizedReturn),
      totalReturn: round2(bt.totalReturn),
      psr: round4(psr),
      dsr: round4(dsr),
      samples,
      tradeCount: bt.tradeCount,
      ...evaluateRobustness(ohlcv, strategy, bt.sharpeRatio ?? 0, gates),
    },
    dailyReturnSeries: retSeries,
    benchmarkReturnSeries: benchSeries,
    dsrInput: { sharpe: srDaily, samples, skew, kurt },
  };
}

/**
 * 超额保留率：加压后「相对基准的夏普超额」占原超额的比例，下限 0。
 * 原超额 ≤ 0（本就没跑赢基准）时「保留率」没有定义，返回 null 让门禁判为不适用——
 * 是否跑赢由 requireBeatBenchmark 单独判定，避免把「本来就没超额」误报成「延迟导致失效」。
 */
function excessRetention(sharpe: number, degradedSharpe: number, bench: number): number | null {
  const excess = sharpe - bench;
  if (!(excess > 0)) return null;
  return round4(Math.max(0, (degradedSharpe - bench) / excess));
}

/**
 * 策略候选的稳健性指标（全部相对买入持有基准）。基准夏普总是计算（无额外回测成本）；
 * 「延迟一日成交」与「成本压力」各需一次重跑，只在对应门禁启用时才执行。
 */
function evaluateRobustness(
  ohlcv: OHLCVData[],
  strategy: StrategyConfig,
  sharpe: number,
  gates: ResearchGates,
): Pick<
  AutoResearchIterationMetrics,
  'benchmarkSharpe' | 'sharpeExcess' | 'delayedSharpe' | 'delayRetention' | 'stressedSharpe'
> {
  // 基准夏普与策略同一分析器口径（252 日年化、同一无风险利率）。用未舍入的归一化收盘曲线：
  // BacktestResult.benchmark 是 2 位小数的展示曲线，差分会引入舍入噪音
  const base = ohlcv[0]?.close ?? 0;
  const benchmarkSharpeRaw =
    base > 0
      ? sharpeRatioAnalyzer.compute({
          equityCurve: ohlcv.map((b) => ({ date: b.date, value: (b.close / base) * 100 })),
          trades: [],
          costRate: 0,
        })
      : 0;
  // 与报告口径一致：超额由「已展示的两位小数夏普」相减，门禁比较与报告值完全相同
  const sharpeShown = round4(sharpe);
  const benchmarkSharpe = round4(benchmarkSharpeRaw);

  let delayedSharpe: number | null = null;
  let delayRetention: number | null = null;
  if ((gates.minDelayRetention ?? 0) > 0) {
    delayedSharpe = round4(
      runBacktest(ohlcv, strategy, undefined, { executionDelayBars: 1 }).sharpeRatio ?? 0,
    );
    delayRetention = excessRetention(sharpeShown, delayedSharpe, benchmarkSharpe);
  }

  let stressedSharpe: number | null = null;
  const stressBps = gates.costStressBps ?? 0;
  if (stressBps > 0) {
    // 候选策略固定使用 A_SHARE_COST_MODEL（见 evaluateStrategyHypothesis），在它之上单边加计
    const extra = stressBps / 10_000;
    const stressed: CostModel = {
      ...A_SHARE_COST_MODEL,
      openRate: A_SHARE_COST_MODEL.openRate + extra,
      closeRate: A_SHARE_COST_MODEL.closeRate + extra,
    };
    stressedSharpe = round4(runBacktest(ohlcv, strategy, stressed).sharpeRatio ?? 0);
  }

  return {
    benchmarkSharpe,
    sharpeExcess: round4(sharpeShown - benchmarkSharpe),
    delayedSharpe,
    delayRetention,
    stressedSharpe,
  };
}

/** 用受限 DSL 在多标的面板上构建因子截面观测 */
function buildPanelObservationsForExpression(
  expression: string,
  panel: AutoResearchPanelItem[],
  horizon: number,
  entryPriceMode: ForwardReturnEntryPriceMode = 'close',
): FactorObservation[] {
  const ast = parseFactorExpression(expression);
  const obs: FactorObservation[] = [];
  const minBars = horizon + (entryPriceMode === 'next_open' ? 1 : 0) + 5;
  for (const item of panel) {
    const { symbol, bars } = item;
    if (!bars || bars.length < minBars) continue;
    const values = evaluateFactorSeries(ast, buildExpressionContext(bars));
    for (let i = 0; i < bars.length; i += 1) {
      const value = values[i];
      if (!Number.isFinite(value)) continue;
      const fwd = computeForwardReturn(bars, i, horizon, entryPriceMode);
      if (fwd === null) continue;
      obs.push({
        date: bars[i].date,
        symbol,
        value,
        returns: { [horizon]: fwd },
      });
    }
  }
  return obs;
}

/** 评估因子模式假设（基于 factorEvaluation + factorReturns + Tearsheet + PSR/DSR） */
function evaluateFactorHypothesis(
  hypothesis: ResearchHypothesis,
  observations: FactorObservation[] | undefined,
  panel: AutoResearchPanelItem[] | undefined,
  trialsSoFar: number,
): {
  metrics: Omit<AutoResearchIterationMetrics, 'objectiveScore' | 'cscvPbo'>;
  dailyReturnSeries: number[];
  benchmarkReturnSeries: number[];
  dsrInput: DsrInput;
} {
  const horizon = Math.max(1, Math.floor(hypothesis.params?.horizon ?? 5));
  const quantiles = Math.max(2, Math.min(10, Math.floor(hypothesis.params?.quantiles ?? 5)));
  const direction = hypothesis.params?.direction === -1 ? -1 : 1;

  let sourceObs: FactorObservation[];
  if (panel && panel.length > 0 && hypothesis.expression) {
    sourceObs = buildPanelObservationsForExpression(hypothesis.expression, panel, horizon);
  } else if (observations && observations.length > 0) {
    sourceObs =
      direction === -1 ? observations.map((o) => ({ ...o, value: -o.value })) : observations;
  } else {
    throw new Error('因子研究模式需要提供 observations 面板或 (panel + expression)');
  }

  const report = evaluateFactor(sourceObs, {
    quantiles,
    winsorize: hypothesis.params?.winsorize === 1,
    neutralize: hypothesis.params?.neutralize === 1,
    demeaned: hypothesis.params?.demeaned === 1,
    maxLoss: 0.5,
  });

  const periodReport = report.byPeriod.find((p) => p.period === horizon) ?? report.byPeriod[0];
  if (!periodReport) {
    throw new Error(`因子假设 ${hypothesis.id} 未产出有效持有期报告`);
  }

  // N 日远期收益在相邻日期共享持仓区间，不能当作独立日收益逐日复利。
  // 按日期索引每次前进 N 个持有期，构造非重叠收益；PSR/DSR/CSCV 与净值均使用同一序列。
  const cleanedObs = sourceObs
    .filter((o) => Number.isFinite(o.value) && Number.isFinite(o.returns[periodReport.period]))
    .map((o) => ({ ...o, adjusted: o.value }));
  const holdingPeriod = periodReport.period;
  const dateIndex = new Map(
    Array.from(new Set(cleanedObs.map((o) => o.date)))
      .sort()
      .map((date, index) => [date, index] as const),
  );
  const sortedPoints = factorReturns(cleanedObs, { period: holdingPeriod, demeaned: true }).sort(
    (a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0),
  );
  const nonOverlapping: typeof sortedPoints = [];
  let nextStartIndex = 0;
  for (const point of sortedPoints) {
    const startIndex = dateIndex.get(point.date);
    if (startIndex === undefined || startIndex < nextStartIndex) continue;
    nonOverlapping.push(point);
    nextStartIndex = startIndex + holdingPeriod;
  }

  const retSeries = nonOverlapping.map((pt) => pt.ret);
  const equityCurve: { date: string; value: number }[] = [];
  let cumulative = 1;
  if (nonOverlapping.length > 0) {
    equityCurve.push({ date: nonOverlapping[0].date, value: 100 });
    for (const point of nonOverlapping) {
      cumulative = Math.max(1e-6, cumulative * (1 + point.ret));
      const startIndex = dateIndex.get(point.date) ?? 0;
      const dates = Array.from(dateIndex.keys());
      equityCurve.push({
        date: dates[startIndex + holdingPeriod] ?? point.date,
        value: cumulative * 100,
      });
    }
  }

  const n = retSeries.length;
  const meanRet = n > 0 ? retSeries.reduce((s, r) => s + r, 0) / n : 0;
  const stdRet =
    n >= 2 ? Math.sqrt(retSeries.reduce((s, r) => s + (r - meanRet) ** 2, 0) / (n - 1)) : 0;
  const sharpePerPeriod = stdRet > 1e-12 ? meanRet / stdRet : 0;
  const periodsPerYear = 252 / holdingPeriod;
  const sharpeAnnual = sharpePerPeriod * Math.sqrt(periodsPerYear);

  const tearsheet = computeBacktestTearsheet(equityCurve);
  const maxDrawdown =
    tearsheet.underwater.length > 0
      ? Math.max(0, ...tearsheet.underwater.map((u) => -u.drawdownPct))
      : 0;
  const totalReturn = (cumulative - 1) * 100;
  const years = Math.max(holdingPeriod / 252, (n * holdingPeriod) / 252);
  const annualizedReturn = n > 0 ? (Math.pow(cumulative, 1 / years) - 1) * 100 : 0;
  const calmar = maxDrawdown > 1e-12 ? annualizedReturn / maxDrawdown : 0;

  const skew = skewness(retSeries);
  const kurt = excessKurtosis(retSeries);
  const psr = n >= 2 ? probabilisticSharpeRatio(sharpePerPeriod, n, skew, kurt) : 0;
  const dsr =
    n >= 2 ? deflatedSharpeRatio(sharpePerPeriod, Math.max(1, trialsSoFar), n, skew, kurt) : 0;

  // Walk-Forward 样本外保持率：OOS/IS IC 比值（要求方向一致且 IS IC 非零）
  const { isMeanIc, oosMeanIc, signAgree, oosN } = periodReport.oos;
  const wfRatio = signAgree && Math.abs(isMeanIc) > 1e-12 ? Math.max(0, oosMeanIc / isMeanIc) : 0;

  return {
    metrics: {
      sharpeRatio: round4(sharpeAnnual),
      calmarRatio: round4(calmar),
      icIr: round4(periodReport.ic.ir),
      icMean: round4(periodReport.ic.mean),
      walkForwardRatio: round4(wfRatio),
      walkForwardFolds: oosN > 0 ? 2 : 0,
      maxDrawdown: round2(maxDrawdown),
      annualizedReturn: round2(annualizedReturn),
      totalReturn: round2(totalReturn),
      psr: round4(psr),
      dsr: round4(dsr),
      samples: periodReport.sampleSize,
      tradeCount: 0,
    },
    dailyReturnSeries: retSeries,
    benchmarkReturnSeries: retSeries.map(() => 0),
    dsrInput: { sharpe: sharpePerPeriod, samples: n, skew, kurt },
  };
}

/** 规范化 JSON：对象键按字典序输出（数组顺序保持），同一语义结构恒得同一字符串 */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, val) => {
    if (val !== null && typeof val === 'object' && !Array.isArray(val)) {
      const entries = Object.entries(val as Record<string, unknown>);
      entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      return Object.fromEntries(entries);
    }
    return val;
  });
}

/**
 * 研究计划指纹：对解析后的规范结构取 SHA-256。
 * 只看语义不看排版——同一份计划在 Markdown 写法上的空白/分节差异不改变指纹；而假设、参数、
 * 门禁、预算、目标函数任一改动都会改变指纹。用于事后核对「跑的时候声明的到底是什么」。
 */
export function computeProgramHash(program: ResearchProgram): string {
  return createHash('sha256')
    .update(
      canonicalJson({
        name: program.name,
        description: program.description ?? null,
        objective: program.objective,
        mode: program.mode,
        budget: program.budget,
        gates: program.gates,
        hypotheses: program.hypotheses,
        parameterGrid: program.parameterGrid ?? null,
        holdoutRatio: program.holdoutRatio ?? 0,
        holdoutBars: program.holdoutBars ?? 0,
      }),
      'utf8',
    )
    .digest('hex');
}

/** 输入数据指纹与区间描述 */
interface InputDataInfo {
  fingerprint: string | null;
  range: AutoResearchRegistration['dataRange'];
}

/** 把一根 K 线喂进哈希：字段顺序固定，数值用最短往返表示 */
function hashBar(hash: ReturnType<typeof createHash>, bar: OHLCVData): void {
  hash.update(`${bar.date},${bar.open},${bar.high},${bar.low},${bar.close},${bar.volume}\n`);
}

function hashOhlcvBars(bars: OHLCVData[]): string {
  const hash = createHash('sha256');
  for (const bar of bars) hashBar(hash, bar);
  return hash.digest('hex');
}

function hashFactorObservations(observations: FactorObservation[]): string {
  const hash = createHash('sha256');
  for (const o of observations) {
    const periods = Object.keys(o.returns).sort((a, b) => Number(a) - Number(b));
    hash.update(
      `${o.date}|${o.symbol ?? ''}|${o.value}|${periods.map((p) => `${p}=${o.returns[Number(p)]}`).join(',')}\n`,
    );
  }
  return hash.digest('hex');
}

function hashPanelBars(panel: AutoResearchPanelItem[]): string {
  const hash = createHash('sha256');
  for (const item of panel) {
    hash.update(`#${item.symbol}\n`);
    for (const bar of item.bars) hashBar(hash, bar);
  }
  return hash.digest('hex');
}

/** 校验并解析封存留出盲测配置（请求入参覆盖 program.md 声明；默认 0 关闭） */
function resolveHoldoutConfig(
  input: Pick<AutoResearchRunInputParams, 'holdoutRatio' | 'holdoutBars'>,
  program: ResearchProgram,
): { holdoutRatio: number; holdoutBars: number } {
  if (input.holdoutRatio !== undefined) {
    if (
      typeof input.holdoutRatio !== 'number' ||
      !Number.isFinite(input.holdoutRatio) ||
      input.holdoutRatio < 0 ||
      input.holdoutRatio > 0.5
    ) {
      throw new Error(`holdoutRatio 需为位于 [0, 0.5] 的有限数值：${String(input.holdoutRatio)}`);
    }
  }
  if (input.holdoutBars !== undefined) {
    if (
      typeof input.holdoutBars !== 'number' ||
      !Number.isInteger(input.holdoutBars) ||
      input.holdoutBars < 0
    ) {
      throw new Error(`holdoutBars 需为非负整数：${String(input.holdoutBars)}`);
    }
  }
  return {
    holdoutRatio: input.holdoutRatio ?? program.holdoutRatio ?? 0,
    holdoutBars: input.holdoutBars ?? program.holdoutBars ?? 0,
  };
}

/** 计算留出窗口内已平仓交易的胜率（兼容预热期建仓、留出期平仓的跨边界持仓） */
function computeHoldoutWinRate(
  allTrades: { date: string; type: 'buy' | 'sell'; price: number }[],
  holdoutStartDate: string,
  costRate: number,
): number {
  let lastBuyPrice: number | null = null;
  let sellCount = 0;
  let winCount = 0;
  for (const tr of allTrades) {
    if (tr.type === 'buy') {
      lastBuyPrice = tr.price;
    } else if (tr.type === 'sell') {
      if (tr.date >= holdoutStartDate) {
        sellCount += 1;
        if (
          lastBuyPrice !== null &&
          tr.price * (1 - costRate) - lastBuyPrice * (1 + costRate) > 0
        ) {
          winCount += 1;
        }
      }
      lastBuyPrice = null;
    }
  }
  return sellCount > 0 ? (winCount / sellCount) * 100 : 0;
}

/** 对最终胜出的策略假设在封存留出集上执行**唯一一次**盲测（借用开发集尾部预热，不回看留出集） */
function evaluateStrategyHoldoutOnce(params: {
  hypothesis: ResearchHypothesis;
  devBars: OHLCVData[];
  holdoutBars: OHLCVData[];
  stockCode: string;
  gates: ResearchGates;
  ledgerOptions?: AutoResearchLedgerOptions;
}): AutoResearchHoldoutEvaluation {
  const { hypothesis, devBars, holdoutBars, stockCode, gates, ledgerOptions } = params;
  const holdoutStartDate = holdoutBars[0].date;
  const holdoutEndDate = holdoutBars[holdoutBars.length - 1].date;
  const holdoutFingerprint = hashOhlcvBars(holdoutBars);

  const periods = Object.values(hypothesis.params ?? {}).filter((v) => Number.isFinite(v) && v > 0);
  const longest = periods.length > 0 ? Math.max(...periods) : 20;
  const warmupCount = Math.min(devBars.length, Math.max(20, Math.ceil(longest) + 2));
  const warmupBars = warmupCount > 0 ? devBars.slice(devBars.length - warmupCount) : [];
  const evalBars = [...warmupBars, ...holdoutBars];

  const strategy: StrategyConfig = {
    name: hypothesis.label,
    type: hypothesis.strategyType ?? 'ma_cross',
    stockCode,
    params: hypothesis.params ?? {},
    startDate: holdoutStartDate,
    endDate: holdoutEndDate,
    costModel: 'a_share',
  };

  const bt = runBacktest(evalBars, strategy);
  const holdoutCurve = bt.equityCurve.filter((p) => p.date >= holdoutStartDate);
  const holdoutTrades = bt.trades.filter((t) => t.date >= holdoutStartDate);
  const base = holdoutCurve[0]?.value ?? 100;
  const normalized =
    base > 0
      ? holdoutCurve.map((p) => ({ date: p.date, value: (p.value / base) * 100 }))
      : holdoutCurve;
  const costRate = (A_SHARE_COST_MODEL.openRate + A_SHARE_COST_MODEL.closeRate) / 2;
  const stats = computePerformance({
    equityCurve: normalized,
    trades: holdoutTrades,
    costRate,
  });

  const sharpe = round4(stats.sharpeRatio);
  const totalReturn = round2(stats.totalReturn);
  const maxDrawdown = round2(stats.maxDrawdown);
  const winRate = round2(computeHoldoutWinRate(bt.trades, holdoutStartDate, costRate));
  const tradeCount = holdoutTrades.length;
  const passed = sharpe > 0 && maxDrawdown <= gates.maxDrawdown;

  const prior = countPriorHoldoutEvaluations(holdoutFingerprint, ledgerOptions);
  const priorEvaluationsOnSameHoldout = prior.count;
  const repeatedHoldoutWarning =
    priorEvaluationsOnSameHoldout > 0
      ? `留出盲测集（指纹 ${holdoutFingerprint.slice(0, 12)}）在台账中已被评估过 ${priorEvaluationsOnSameHoldout} 次，继续复用同一留出集将破坏样本外独立性，请更换全新时间段进行盲测验证。`
      : undefined;

  return {
    sharpe,
    totalReturn,
    maxDrawdown,
    winRate,
    tradeCount,
    startDate: holdoutStartDate,
    endDate: holdoutEndDate,
    barsCount: holdoutBars.length,
    holdoutFingerprint,
    evaluatedOnce: true,
    passed,
    priorEvaluationsOnSameHoldout,
    ...(repeatedHoldoutWarning ? { repeatedHoldoutWarning } : {}),
  };
}

/** 对最终胜出的因子假设在封存留出集上执行**唯一一次**盲测 */
function evaluateFactorHoldoutOnce(params: {
  hypothesis: ResearchHypothesis;
  holdoutObservations?: FactorObservation[];
  devPanel?: AutoResearchPanelItem[];
  holdoutPanel?: AutoResearchPanelItem[];
  gates: ResearchGates;
  ledgerOptions?: AutoResearchLedgerOptions;
}): AutoResearchHoldoutEvaluation | null {
  const { hypothesis, holdoutObservations, devPanel, holdoutPanel, gates, ledgerOptions } = params;
  const horizon = Math.max(1, Math.floor(hypothesis.params?.horizon ?? 5));

  let evalObs: FactorObservation[] = [];
  let holdoutFingerprint = '';
  let startDate = '';
  let endDate = '';
  let barsCount = 0;

  if (holdoutPanel && holdoutPanel.length > 0 && hypothesis.expression) {
    holdoutFingerprint = hashPanelBars(holdoutPanel);
    const holdoutDates = new Set<string>();
    const combinedPanel: AutoResearchPanelItem[] = [];
    const devBySymbol = new Map((devPanel ?? []).map((item) => [item.symbol, item.bars]));
    for (const item of holdoutPanel) {
      for (const b of item.bars) holdoutDates.add(b.date);
      barsCount += item.bars.length;
      const devBars = devBySymbol.get(item.symbol) ?? [];
      const warmupCount = Math.min(devBars.length, Math.max(20, horizon + 10));
      const warmup = warmupCount > 0 ? devBars.slice(devBars.length - warmupCount) : [];
      combinedPanel.push({ symbol: item.symbol, bars: [...warmup, ...item.bars] });
    }
    const sortedDates = Array.from(holdoutDates).sort();
    if (sortedDates.length === 0) return null;
    startDate = sortedDates[0];
    endDate = sortedDates[sortedDates.length - 1];
    evalObs = buildPanelObservationsForExpression(
      hypothesis.expression,
      combinedPanel,
      horizon,
    ).filter((o) => holdoutDates.has(o.date));
  } else if (holdoutObservations && holdoutObservations.length > 0) {
    holdoutFingerprint = hashFactorObservations(holdoutObservations);
    const sortedDates = Array.from(new Set(holdoutObservations.map((o) => o.date))).sort();
    startDate = sortedDates[0];
    endDate = sortedDates[sortedDates.length - 1];
    barsCount = holdoutObservations.length;
    evalObs = holdoutObservations;
  } else {
    return null;
  }

  if (evalObs.length < 4) return null;

  const evaluated = evaluateFactorHypothesis(hypothesis, evalObs, undefined, 1);
  const rets = evaluated.dailyReturnSeries;
  const wins = rets.filter((r) => r > 0).length;
  const winRate = rets.length > 0 ? round2((wins / rets.length) * 100) : 0;
  const sharpe = round4(evaluated.metrics.sharpeRatio);
  const totalReturn = round2(evaluated.metrics.totalReturn);
  const maxDrawdown = round2(evaluated.metrics.maxDrawdown);
  const passed = sharpe > 0 && maxDrawdown <= gates.maxDrawdown;

  const prior = countPriorHoldoutEvaluations(holdoutFingerprint, ledgerOptions);
  const priorEvaluationsOnSameHoldout = prior.count;
  const repeatedHoldoutWarning =
    priorEvaluationsOnSameHoldout > 0
      ? `留出盲测集（指纹 ${holdoutFingerprint.slice(0, 12)}）在台账中已被评估过 ${priorEvaluationsOnSameHoldout} 次，继续复用同一留出集将破坏样本外独立性，请更换全新时间段进行盲测验证。`
      : undefined;

  return {
    sharpe,
    totalReturn,
    maxDrawdown,
    winRate,
    tradeCount: 0,
    startDate,
    endDate,
    barsCount,
    holdoutFingerprint,
    evaluatedOnce: true,
    passed,
    priorEvaluationsOnSameHoldout,
    ...(repeatedHoldoutWarning ? { repeatedHoldoutWarning } : {}),
  };
}

/**
 * 输入数据指纹与区间：把「跑的是哪份数据」钉进台账，数据被修订或替换后指纹即变。
 * 策略模式取 OHLCV 序列；因子模式优先取截面观测，无观测时取多标的 K 线面板。
 */
function describeInputData(
  input: Pick<AutoResearchRunInputParams, 'ohlcv' | 'observations' | 'panel'>,
  mode: AutoResearchMode,
): InputDataInfo {
  const hash = createHash('sha256');

  if (mode === 'strategy') {
    const bars = input.ohlcv ?? [];
    if (bars.length === 0) return { fingerprint: null, range: null };
    for (const bar of bars) hashBar(hash, bar);
    return {
      fingerprint: hash.digest('hex'),
      range: { start: bars[0].date, end: bars[bars.length - 1].date, points: bars.length },
    };
  }

  const observations = input.observations ?? [];
  if (observations.length > 0) {
    let start = observations[0].date;
    let end = start;
    for (const o of observations) {
      const periods = Object.keys(o.returns).sort((a, b) => Number(a) - Number(b));
      hash.update(
        `${o.date}|${o.symbol ?? ''}|${o.value}|${periods.map((p) => `${p}=${o.returns[Number(p)]}`).join(',')}\n`,
      );
      if (o.date < start) start = o.date;
      if (o.date > end) end = o.date;
    }
    return {
      fingerprint: hash.digest('hex'),
      range: { start, end, points: observations.length },
    };
  }

  const panel = input.panel ?? [];
  if (panel.length === 0) return { fingerprint: null, range: null };
  let points = 0;
  let start: string | null = null;
  let end: string | null = null;
  for (const item of panel) {
    hash.update(`#${item.symbol}\n`);
    for (const bar of item.bars) {
      hashBar(hash, bar);
      points += 1;
    }
    if (item.bars.length > 0) {
      const first = item.bars[0].date;
      const last = item.bars[item.bars.length - 1].date;
      if (start === null || first < start) start = first;
      if (end === null || last > end) end = last;
    }
  }
  return start === null || end === null
    ? { fingerprint: null, range: null }
    : { fingerprint: hash.digest('hex'), range: { start, end, points } };
}

/**
 * 执行一轮有界确定性自主研究循环（AutoResearch Loop）。
 *
 * 逐个评估候选假设 → 计算统计指标与 CSCV → 逐条检查门禁 → 显式 keep / discard →
 * 达到 maxIterations 或 maxDurationMs 预算即安全停车 → 写入 JSON + Markdown 双格式台账。
 */
export function runAutoResearch(input: AutoResearchRunInputParams): AutoResearchRunResult {
  const clock = input.now ?? (() => Date.now());
  const startMs = clock();

  let program: ResearchProgram;
  if (typeof input.program === 'string') {
    const parsed = parseResearchProgram(input.program);
    if (!parsed.valid || !parsed.program) {
      throw new Error(`研究计划解析失败：${parsed.errors.join('；')}`);
    }
    program = parsed.program;
  } else if (input.program) {
    program = input.program;
  } else {
    const parsed = parseResearchProgram(DEFAULT_RESEARCH_PROGRAM_MD);
    program = parsed.program!;
  }

  const stockCode = (input.stockCode ?? '000001').trim() || '000001';
  const dryRun = input.dryRun === true;
  const dryRunExcludedFromCumulativeTrials = dryRun;
  const { holdoutRatio, holdoutBars } = resolveHoldoutConfig(input, program);
  const holdoutEnabled = holdoutBars > 0 || holdoutRatio > 0;
  // 若调用方通过请求参数覆盖了留出配置，将其写入有效计划再算 programHash，确保预注册指纹覆盖留出配置
  if (input.holdoutRatio !== undefined || input.holdoutBars !== undefined) {
    program = {
      ...program,
      ...(holdoutRatio > 0 ? { holdoutRatio } : { holdoutRatio: undefined }),
      ...(holdoutBars > 0 ? { holdoutBars } : { holdoutBars: undefined }),
    };
    if (program.holdoutRatio === undefined) delete program.holdoutRatio;
    if (program.holdoutBars === undefined) delete program.holdoutBars;
  }
  const candidates = program.hypotheses;

  // 封存留出切分（在任何候选评估开始之前执行）：所有候选迭代只见开发集，严禁触碰留出段
  let devOhlcv: OHLCVData[] | undefined = input.ohlcv;
  let holdoutOhlcv: OHLCVData[] = [];
  let devObservations: FactorObservation[] | undefined = input.observations;
  let holdoutObservations: FactorObservation[] = [];
  let devPanel: AutoResearchPanelItem[] | undefined = input.panel;
  let holdoutPanel: AutoResearchPanelItem[] = [];

  if (holdoutEnabled) {
    if (program.mode === 'strategy' && input.ohlcv && input.ohlcv.length > 0) {
      const reserved =
        holdoutBars > 0 ? holdoutBars : Math.max(1, Math.round(input.ohlcv.length * holdoutRatio));
      if (input.ohlcv.length - reserved < 10 || reserved < 5) {
        throw new Error(
          `留出盲测切分失败：总 K 线 ${input.ohlcv.length} 根不足以保留开发集（至少 10 根）与留出集（至少 5 根，当前请求 ${reserved} 根）`,
        );
      }
      const splitIdx = input.ohlcv.length - reserved;
      devOhlcv = input.ohlcv.slice(0, splitIdx);
      holdoutOhlcv = input.ohlcv.slice(splitIdx);
    } else if (program.mode === 'factor') {
      if (input.observations && input.observations.length > 0) {
        const allDates = Array.from(new Set(input.observations.map((o) => o.date))).sort();
        const reserved =
          holdoutBars > 0 ? holdoutBars : Math.max(1, Math.round(allDates.length * holdoutRatio));
        if (allDates.length - reserved < 6 || reserved < 3) {
          throw new Error(
            `因子留出盲测切分失败：截面交易日 ${allDates.length} 天不足以保留开发集（至少 6 天）与留出集（至少 3 天，当前请求 ${reserved} 天）`,
          );
        }
        const holdoutStart = allDates[allDates.length - reserved];
        devObservations = input.observations.filter((o) => o.date < holdoutStart);
        holdoutObservations = input.observations.filter((o) => o.date >= holdoutStart);
      } else if (input.panel && input.panel.length > 0) {
        const minLen = Math.min(...input.panel.map((p) => p.bars.length));
        const reserved =
          holdoutBars > 0 ? holdoutBars : Math.max(1, Math.round(minLen * holdoutRatio));
        if (minLen - reserved < 10 || reserved < 5) {
          throw new Error(
            `因子面板留出盲测切分失败：最短标的 K 线 ${minLen} 根不足以保留开发集（至少 10 根）与留出集（至少 5 根，当前请求 ${reserved} 根）`,
          );
        }
        devPanel = input.panel.map((item) => ({
          symbol: item.symbol,
          bars: item.bars.slice(0, item.bars.length - reserved),
        }));
        holdoutPanel = input.panel.map((item) => ({
          symbol: item.symbol,
          bars: item.bars.slice(item.bars.length - reserved),
        }));
      }
    }
  }

  const dataInfo = describeInputData(input, program.mode);
  const programHash = computeProgramHash(program);
  // 试验计数严格只增（跨台账容量淘汰持久化归档）：先数出台账里同一标的、同一数据上已经试过多少次，本轮从该序号继续。
  // 台账不可读时 fail-closed——把「读不出历史」当成「历史 0 次」会同时放宽 DSR 与累计预算。
  const priorInfo = countPriorAutoResearchTrials(
    { mode: program.mode, stockCode, dataRange: dataInfo.range },
    input.ledgerOptions,
  );
  if (priorInfo.degraded) {
    throw new Error(
      '自主研究台账不可读或结构不合法，无法计算累计试验数；为避免按「历史 0 次试验」放宽 DSR 与累计试验预算，本次运行中止。请修复或移走该台账后重试。',
    );
  }
  const priorTrials = priorInfo.trials;
  const registration: AutoResearchRegistration = {
    programHash,
    candidateIds: candidates.map((h) => h.id),
    dataFingerprint: dataInfo.fingerprint,
    dataRange: dataInfo.range,
    priorTrials,
    cumulativeTrials: priorTrials,
  };

  if (candidates.length === 0) {
    const emptySummary = {
      totalCandidates: 0,
      evaluated: 0,
      kept: 0,
      discarded: 0,
      durationMs: Math.max(0, clock() - startMs),
      stopReason: 'no_hypotheses' as AutoResearchStopReason,
      robustnessGrade: null as RobustnessGrade | null,
    };
    const runStub: AutoResearchRunRecord = {
      id: 'ar-empty',
      createdAt: new Date(startMs).toISOString(),
      programName: program.name,
      objective: program.objective,
      mode: program.mode,
      stockCode,
      budget: program.budget,
      gates: program.gates,
      registration,
      incumbent: null,
      iterations: [],
      summary: emptySummary,
      cscv: null,
      monteCarlo: null,
      holdoutEvaluation: null,
    };
    return {
      runId: runStub.id,
      createdAt: runStub.createdAt,
      program,
      mode: program.mode,
      stockCode,
      dryRun,
      dryRunExcludedFromCumulativeTrials,
      ledgerSaved: false,
      registration,
      incumbent: null,
      iterations: [],
      summary: emptySummary,
      cscv: null,
      monteCarlo: null,
      holdoutEvaluation: null,
      markdownReport: renderAutoResearchRunMarkdown(runStub),
    };
  }

  const pending: PendingEvaluation[] = [];
  const poolReturns: number[][] = [];
  let benchmarkReturns: number[] = [];
  let stopReason: AutoResearchStopReason = 'completed';

  for (let idx = 0; idx < candidates.length; idx += 1) {
    if (pending.length >= program.budget.maxIterations) {
      stopReason = 'budget_iterations';
      break;
    }
    // 时间预算在候选边界生效（含首个候选之前，原先 idx>0 漏掉首候选前的检查）。
    // 单候选的同步评估内部不可抢占：受数据规模/窗口数上限约束，如实说明而非假装可取消。
    if (clock() - startMs >= program.budget.maxDurationMs) {
      stopReason = 'budget_duration';
      break;
    }
    // 累计试验预算：历史试验 + 本轮已评估数达到上限即停（再试就是在同一份数据上继续挖）
    const trialCap = program.budget.maxCumulativeTrials;
    if (trialCap !== undefined && priorTrials + pending.length >= trialCap) {
      stopReason = 'budget_trials';
      break;
    }

    const iterStart = clock();
    const hypothesis = candidates[idx];
    const iterationNum = pending.length + 1;
    const trialsSoFar = priorTrials + iterationNum;

    let rawMetrics: Omit<AutoResearchIterationMetrics, 'objectiveScore' | 'cscvPbo'>;
    let overrideCscvPbo: number | null | undefined;
    let dailySeries: number[] = [];
    let dsrInput: DsrInput | null;

    if (input.evaluator) {
      const custom = input.evaluator({
        hypothesis,
        iteration: iterationNum,
        program,
        stockCode,
      });
      rawMetrics = custom.metrics;
      overrideCscvPbo = custom.metrics.cscvPbo;
      dailySeries = custom.dailyReturnSeries ?? [];
      dsrInput = customDsrInput(dailySeries);
    } else if (hypothesis.kind === 'factor' || program.mode === 'factor') {
      const evaluated = evaluateFactorHypothesis(
        hypothesis,
        devObservations,
        devPanel,
        trialsSoFar,
      );
      rawMetrics = evaluated.metrics;
      dailySeries = evaluated.dailyReturnSeries;
      dsrInput = evaluated.dsrInput;
      if (benchmarkReturns.length === 0) benchmarkReturns = evaluated.benchmarkReturnSeries;
    } else {
      if (!devOhlcv || devOhlcv.length < 10) {
        throw new Error('策略自主研究需要至少 10 根有效 OHLCV K 线数据');
      }
      const evaluated = evaluateStrategyHypothesis(
        hypothesis,
        devOhlcv,
        stockCode,
        program.gates,
        trialsSoFar,
      );
      rawMetrics = evaluated.metrics;
      dailySeries = evaluated.dailyReturnSeries;
      dsrInput = evaluated.dsrInput;
      if (benchmarkReturns.length === 0) benchmarkReturns = evaluated.benchmarkReturnSeries;
    }

    if (dailySeries.length > 0) poolReturns.push(dailySeries);
    pending.push({
      hypothesis,
      rawMetrics,
      dailySeries,
      overrideCscvPbo,
      dsrInput,
      durationMs: Math.max(0, clock() - iterStart),
      trialsSoFar,
    });
  }

  // DSR 的搜索次数与 CSCV 收益矩阵都必须取完整候选池终态；不得用逐轮前缀提前晋升。
  const finalTrials = priorTrials + pending.length;
  const finalCscv = computePoolCscv(poolReturns, benchmarkReturns, program.gates.maxPbo);
  const evaluated = pending.map((item) => {
    const dsr = item.dsrInput
      ? round4(
          deflatedSharpeRatio(
            item.dsrInput.sharpe,
            Math.max(1, finalTrials),
            item.dsrInput.samples,
            item.dsrInput.skew,
            item.dsrInput.kurt,
          ),
        )
      : item.rawMetrics.dsr;
    const objectiveScore = computeObjectiveScore(program.objective, { ...item.rawMetrics, dsr });
    const metrics: AutoResearchIterationMetrics = {
      ...item.rawMetrics,
      dsr,
      objectiveScore,
      cscvPbo: item.overrideCscvPbo !== undefined ? item.overrideCscvPbo : (finalCscv?.pbo ?? null),
    };
    return {
      item,
      metrics,
      failedGates: evaluateResearchGates(metrics, program.gates, program.mode),
    };
  });

  let bestIndex = -1;
  for (let i = 0; i < evaluated.length; i += 1) {
    if (evaluated[i].failedGates.length > 0) continue;
    if (
      bestIndex < 0 ||
      evaluated[i].metrics.objectiveScore > evaluated[bestIndex].metrics.objectiveScore + 1e-9
    ) {
      bestIndex = i;
    }
  }

  // 块自助蒙特卡洛路径稳健性（仅对最终胜出者的开发期日收益序列评估）
  const winnerSeries = bestIndex >= 0 ? evaluated[bestIndex].item.dailySeries : [];
  const monteCarlo: MonteCarloRobustness | null =
    bestIndex >= 0 && winnerSeries.length >= MIN_MONTE_CARLO_DAYS
      ? runBlockBootstrapMonteCarlo(winnerSeries)
      : null;

  const iterations: AutoResearchIterationRecord[] = evaluated.map(
    ({ item, metrics, failedGates }, i) => {
      const promoted = i === bestIndex;
      const decision = promoted ? 'keep' : 'discard';
      let reason: string;
      if (failedGates.length > 0) {
        reason = `终态复核未通过门禁：${failedGates.join('；')}`;
      } else if (promoted) {
        reason = `完整候选池终态复算后通过全部门禁，且目标分最高（${program.objective}=${metrics.objectiveScore.toFixed(4)}）`;
      } else {
        reason = `终态复算通过门禁，但目标分未超越最终最优（${program.objective}=${metrics.objectiveScore.toFixed(4)}）`;
      }
      return {
        iteration: i + 1,
        hypothesis: item.hypothesis,
        metrics,
        decision,
        promoted,
        failedGates,
        reason,
        durationMs: item.durationMs,
        trialsSoFar: item.trialsSoFar,
        ...(promoted && monteCarlo ? { robustnessGrade: monteCarlo.robustnessGrade } : {}),
      };
    },
  );
  const incumbent = bestIndex >= 0 ? iterations[bestIndex] : null;

  // 封存留出盲测：全部候选开发筛选结束后，仅对最终胜出者执行唯一一次留出盲测。
  // 防绕过纪律：dryRun=true 不落台账，绝不启封留出集（否则可通过无限演练无留痕反复窥视留出表现）。
  let holdoutEvaluation: AutoResearchHoldoutEvaluation | null = null;
  if (holdoutEnabled && !dryRun && incumbent !== null) {
    if (
      program.mode === 'strategy' &&
      holdoutOhlcv.length > 0 &&
      devOhlcv &&
      incumbent.hypothesis.kind === 'strategy'
    ) {
      holdoutEvaluation = evaluateStrategyHoldoutOnce({
        hypothesis: incumbent.hypothesis,
        devBars: devOhlcv,
        holdoutBars: holdoutOhlcv,
        stockCode,
        gates: program.gates,
        ledgerOptions: input.ledgerOptions,
      });
    } else if (program.mode === 'factor') {
      holdoutEvaluation = evaluateFactorHoldoutOnce({
        hypothesis: incumbent.hypothesis,
        holdoutObservations: holdoutObservations.length > 0 ? holdoutObservations : undefined,
        devPanel,
        holdoutPanel: holdoutPanel.length > 0 ? holdoutPanel : undefined,
        gates: program.gates,
        ledgerOptions: input.ledgerOptions,
      });
    }
  }

  const kept = incumbent ? 1 : 0;
  const discarded = iterations.length - kept;
  const totalDurationMs = Math.max(0, clock() - startMs);
  registration.cumulativeTrials = finalTrials;

  const summary = {
    totalCandidates: candidates.length,
    evaluated: iterations.length,
    kept,
    discarded,
    durationMs: totalDurationMs,
    stopReason,
    robustnessGrade: monteCarlo?.robustnessGrade ?? null,
  };

  const runPayload = {
    programName: program.name,
    objective: program.objective,
    mode: program.mode,
    stockCode,
    budget: program.budget,
    gates: program.gates,
    registration,
    incumbent,
    iterations,
    summary,
    cscv: finalCscv,
    monteCarlo,
    holdoutEvaluation,
  };

  const persisted = dryRun ? null : recordAutoResearchRun(runPayload, input.ledgerOptions);
  const runRecord: AutoResearchRunRecord = persisted ?? {
    ...runPayload,
    id: `ar-dry-${startMs.toString(36)}`,
    createdAt: new Date(startMs).toISOString(),
  };

  return {
    runId: runRecord.id,
    createdAt: runRecord.createdAt,
    program,
    mode: program.mode,
    stockCode,
    dryRun,
    dryRunExcludedFromCumulativeTrials,
    ledgerSaved: persisted !== null,
    registration,
    incumbent,
    iterations,
    summary,
    cscv: finalCscv,
    monteCarlo,
    holdoutEvaluation,
    markdownReport: renderAutoResearchRunMarkdown(runRecord),
  };
}
