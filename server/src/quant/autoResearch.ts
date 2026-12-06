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
 */
import { runBacktest } from './backtestEngine.js';
import {
  dailyReturns,
  deflatedSharpeRatio,
  excessKurtosis,
  probabilisticSharpeRatio,
  skewness,
} from './backtestEvaluator.js';
import { computePbo } from './cscv.js';
import { evaluateFactor, factorReturns, type FactorObservation } from './factorEvaluation.js';
import {
  buildExpressionContext,
  evaluateFactorSeries,
  parseFactorExpression,
} from './factorExpression.js';
import { computeBacktestTearsheet } from './tearsheet.js';
import type { OHLCVData, StrategyConfig } from './types.js';
import { walkForwardBacktest } from './walkForward.js';
import {
  recordAutoResearchRun,
  renderAutoResearchRunMarkdown,
  type AutoResearchCscvSummary,
  type AutoResearchDecision,
  type AutoResearchIterationMetrics,
  type AutoResearchIterationRecord,
  type AutoResearchLedgerOptions,
  type AutoResearchMode,
  type AutoResearchObjective,
  type AutoResearchRunRecord,
  type AutoResearchStopReason,
  type ResearchBudget,
  type ResearchGates,
  type ResearchHypothesis,
} from './autoResearchLedger.js';

export type {
  AutoResearchCscvSummary,
  AutoResearchDecision,
  AutoResearchIterationMetrics,
  AutoResearchIterationRecord,
  AutoResearchLedgerOptions,
  AutoResearchMode,
  AutoResearchObjective,
  AutoResearchRunRecord,
  AutoResearchStopReason,
  ResearchBudget,
  ResearchGates,
  ResearchHypothesis,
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
  ledgerSaved: boolean;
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
description: 基于均线交叉、动量突破与均值回归候选族的有界自主筛选循环，执行 Walk-Forward / DSR / CSCV 防过拟合门禁。
objective: composite
mode: strategy

## Budget
- maxIterations: 8
- maxDurationMs: 10000

## Gates
- minWalkForwardRatio: 0.5
- maxDrawdown: 25
- minDsr: 0.5
- minPsr: 0.5
- minSamples: 40
- requireCscvPass: true
- maxPbo: 0.5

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

/** 归一化节标题名称 */
function normalizeSectionName(raw: string): string {
  const s = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '');
  if (s === 'budget' || s === '预算') return 'budget';
  if (s === 'gates' || s === 'gate' || s === '门禁' || s === '门槛') return 'gates';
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

/** 逐项核对过拟合与稳健性门禁，返回精确失败原因数组 */
export function evaluateResearchGates(
  metrics: AutoResearchIterationMetrics,
  gates: ResearchGates,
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
    },
    dailyReturnSeries: retSeries,
    benchmarkReturnSeries: benchSeries,
  };
}

/** 用受限 DSL 在多标的面板上构建因子截面观测 */
function buildPanelObservationsForExpression(
  expression: string,
  panel: AutoResearchPanelItem[],
  horizon: number,
): FactorObservation[] {
  const ast = parseFactorExpression(expression);
  const obs: FactorObservation[] = [];
  for (const item of panel) {
    const { symbol, bars } = item;
    if (!bars || bars.length < horizon + 5) continue;
    const values = evaluateFactorSeries(ast, buildExpressionContext(bars));
    for (let i = 0; i + horizon < bars.length; i += 1) {
      const value = values[i];
      const base = bars[i].close;
      const ahead = bars[i + horizon].close;
      if (!Number.isFinite(value) || !(base > 0) || !(ahead > 0)) continue;
      obs.push({
        date: bars[i].date,
        symbol,
        value,
        returns: { [horizon]: ahead / base - 1 },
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

  // 计算多空因子组合净值曲线，推导出 Sharpe / Calmar / MaxDD / PSR / DSR 与 CSCV 收益列
  const cleanedObs = sourceObs
    .filter((o) => Number.isFinite(o.value) && Number.isFinite(o.returns[periodReport.period]))
    .map((o) => ({ ...o, adjusted: o.value }));
  const lsPoints = factorReturns(cleanedObs, { period: periodReport.period, demeaned: true });
  const equityCurve = lsPoints.map((pt) => ({
    date: pt.date,
    value: Math.max(1e-6, pt.cumulative * 100),
  }));
  const retSeries = lsPoints.map((pt) => pt.ret);
  const n = retSeries.length;
  const meanRet = n > 0 ? retSeries.reduce((s, r) => s + r, 0) / n : 0;
  const stdRet =
    n >= 2 ? Math.sqrt(retSeries.reduce((s, r) => s + (r - meanRet) ** 2, 0) / (n - 1)) : 0;
  const sharpeDaily = stdRet > 1e-12 ? meanRet / stdRet : 0;
  const sharpeAnnual = sharpeDaily * Math.sqrt(252);

  const tearsheet = computeBacktestTearsheet(equityCurve);
  const maxDrawdown =
    tearsheet.underwater.length > 0
      ? Math.max(0, ...tearsheet.underwater.map((u) => -u.drawdownPct))
      : 0;
  const totalReturn =
    equityCurve.length >= 2
      ? ((equityCurve[equityCurve.length - 1].value - equityCurve[0].value) /
          equityCurve[0].value) *
        100
      : 0;
  const years = Math.max(1 / 252, equityCurve.length / 252);
  const endRatio =
    equityCurve.length >= 2 ? equityCurve[equityCurve.length - 1].value / equityCurve[0].value : 1;
  const annualizedReturn = endRatio > 0 ? (Math.pow(endRatio, 1 / years) - 1) * 100 : 0;

  const skew = skewness(retSeries);
  const kurt = excessKurtosis(retSeries);
  const psr = n >= 2 ? probabilisticSharpeRatio(sharpeDaily, n, skew, kurt) : 0;
  const dsr =
    n >= 2 ? deflatedSharpeRatio(sharpeDaily, Math.max(1, trialsSoFar), n, skew, kurt) : 0;

  // Walk-Forward 样本外保持率：OOS/IS IC 比值（要求方向一致且 IS IC 非零）
  const { isMeanIc, oosMeanIc, signAgree, oosN } = periodReport.oos;
  const wfRatio = signAgree && Math.abs(isMeanIc) > 1e-12 ? Math.max(0, oosMeanIc / isMeanIc) : 0;

  return {
    metrics: {
      sharpeRatio: round4(sharpeAnnual),
      calmarRatio: round4(tearsheet.ratios.calmarRatio),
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
  };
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
  const candidates = program.hypotheses;

  if (candidates.length === 0) {
    const runStub: AutoResearchRunRecord = {
      id: 'ar-empty',
      createdAt: new Date(startMs).toISOString(),
      programName: program.name,
      objective: program.objective,
      mode: program.mode,
      stockCode,
      budget: program.budget,
      gates: program.gates,
      incumbent: null,
      iterations: [],
      summary: {
        totalCandidates: 0,
        evaluated: 0,
        kept: 0,
        discarded: 0,
        durationMs: Math.max(0, clock() - startMs),
        stopReason: 'no_hypotheses',
      },
      cscv: null,
    };
    return {
      runId: runStub.id,
      createdAt: runStub.createdAt,
      program,
      mode: program.mode,
      stockCode,
      dryRun,
      ledgerSaved: false,
      incumbent: null,
      iterations: [],
      summary: runStub.summary,
      cscv: null,
      markdownReport: renderAutoResearchRunMarkdown(runStub),
    };
  }

  const iterations: AutoResearchIterationRecord[] = [];
  const poolReturns: number[][] = [];
  let benchmarkReturns: number[] = [];
  let incumbent: AutoResearchIterationRecord | null = null;
  let lastCscv: AutoResearchCscvSummary | null = null;
  let stopReason: AutoResearchStopReason = 'completed';

  for (let idx = 0; idx < candidates.length; idx += 1) {
    if (iterations.length >= program.budget.maxIterations) {
      stopReason = 'budget_iterations';
      break;
    }
    if (idx > 0 && clock() - startMs >= program.budget.maxDurationMs) {
      stopReason = 'budget_duration';
      break;
    }

    const iterStart = clock();
    const hypothesis = candidates[idx];
    const iterationNum = iterations.length + 1;

    let rawMetrics: Omit<AutoResearchIterationMetrics, 'objectiveScore' | 'cscvPbo'>;
    let overrideCscvPbo: number | null | undefined;
    let dailySeries: number[] = [];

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
    } else if (hypothesis.kind === 'factor' || program.mode === 'factor') {
      const evaluated = evaluateFactorHypothesis(
        hypothesis,
        input.observations,
        input.panel,
        iterationNum,
      );
      rawMetrics = evaluated.metrics;
      dailySeries = evaluated.dailyReturnSeries;
      if (benchmarkReturns.length === 0) benchmarkReturns = evaluated.benchmarkReturnSeries;
    } else {
      if (!input.ohlcv || input.ohlcv.length < 10) {
        throw new Error('策略自主研究需要至少 10 根有效 OHLCV K 线数据');
      }
      const evaluated = evaluateStrategyHypothesis(
        hypothesis,
        input.ohlcv,
        stockCode,
        program.gates,
        iterationNum,
      );
      rawMetrics = evaluated.metrics;
      dailySeries = evaluated.dailyReturnSeries;
      if (benchmarkReturns.length === 0) benchmarkReturns = evaluated.benchmarkReturnSeries;
    }

    if (dailySeries.length > 0) poolReturns.push(dailySeries);

    const poolCscv = computePoolCscv(poolReturns, benchmarkReturns, program.gates.maxPbo);
    if (poolCscv) lastCscv = poolCscv;
    const cscvPbo = overrideCscvPbo !== undefined ? overrideCscvPbo : (poolCscv?.pbo ?? null);

    const objectiveScore = computeObjectiveScore(program.objective, rawMetrics);
    const metrics: AutoResearchIterationMetrics = {
      ...rawMetrics,
      objectiveScore,
      cscvPbo,
    };

    const failedGates = evaluateResearchGates(metrics, program.gates);
    let decision: AutoResearchDecision;
    let promoted = false;
    let reason: string;

    if (failedGates.length > 0) {
      decision = 'discard';
      reason = `未通过门禁：${failedGates.join('；')}`;
    } else if (!incumbent) {
      decision = 'keep';
      promoted = true;
      reason = `通过全部门禁，确立为初始现任最优（${program.objective}=${objectiveScore.toFixed(4)}）`;
    } else if (objectiveScore > incumbent.metrics.objectiveScore + 1e-9) {
      decision = 'keep';
      promoted = true;
      reason = `通过全部门禁并超越现任最优（${incumbent.metrics.objectiveScore.toFixed(4)} → ${objectiveScore.toFixed(4)}）`;
    } else {
      decision = 'discard';
      reason = `通过门禁但目标分未超越现任最优（${objectiveScore.toFixed(4)} ≤ ${incumbent.metrics.objectiveScore.toFixed(4)}）`;
    }

    const iterRecord: AutoResearchIterationRecord = {
      iteration: iterationNum,
      hypothesis,
      metrics,
      decision,
      promoted,
      failedGates,
      reason,
      durationMs: Math.max(0, clock() - iterStart),
    };

    iterations.push(iterRecord);
    if (promoted) incumbent = iterRecord;
  }

  const kept = iterations.filter((it) => it.decision === 'keep').length;
  const discarded = iterations.length - kept;
  const totalDurationMs = Math.max(0, clock() - startMs);

  const summary = {
    totalCandidates: candidates.length,
    evaluated: iterations.length,
    kept,
    discarded,
    durationMs: totalDurationMs,
    stopReason,
  };

  const runPayload = {
    programName: program.name,
    objective: program.objective,
    mode: program.mode,
    stockCode,
    budget: program.budget,
    gates: program.gates,
    incumbent,
    iterations,
    summary,
    cscv: lastCscv,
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
    ledgerSaved: persisted !== null,
    incumbent,
    iterations,
    summary,
    cscv: lastCscv,
    markdownReport: renderAutoResearchRunMarkdown(runRecord),
  };
}
