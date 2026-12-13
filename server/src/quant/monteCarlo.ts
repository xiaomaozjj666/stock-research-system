/**
 * 块自助抽样蒙特卡洛路径稳健性评估（Moving Block Bootstrap Monte Carlo）
 * ----------------------------------------------------------------------------
 * 通过移动块自助抽样（MBB）对策略日收益率序列进行有放回分块重采样，在保留收益率
 * 自相关与波动率聚集（volatility clustering）的前提下，构造数百条替代净值路径，
 * 输出终值收益分位数、最大回撤尾部风险与 A/B/C/D/F 稳健性等级。
 *
 * 设计约束：
 * - 零外部依赖，纯函数，不依赖 services/（满足 check:deps 依赖方向门禁）
 * - 确定性伪随机（Mulberry32，默认固定种子，支持调用方显式指定 seed），同输入恒得同输出
 * - 使用 Float64Array 扁平缓冲实现零热循环对象分配，单次 500 轮抽样耗时 < 1ms
 * - 所有数值输出均保证 Number.isFinite 且无 -0，杜绝 NaN/Infinity 泄漏到契约
 */

/** 蒙特卡洛稳健性评级（A 最优 → F 不可信） */
export type RobustnessGrade = 'A' | 'B' | 'C' | 'D' | 'F';

/** 终值收益率（%）分位数分布 */
export interface MonteCarloTerminalReturnQuantiles {
  p5: number;
  p25: number;
  p50: number;
  p75: number;
  p95: number;
  mean: number;
}

/** 路径最大回撤（%，非负数值如 18.5 表示 18.5% 回撤）分位数分布 */
export interface MonteCarloDrawdownQuantiles {
  p5: number;
  p25: number;
  p50: number;
  p75: number;
  p95: number;
}

/** 块自助蒙特卡洛路径稳健性报告 */
export interface MonteCarloRobustness {
  /** 模拟路径数（默认 500） */
  iterations: number;
  /** 移动块长度（交易日，默认 clamp(round(N^(1/3)), 3, 20)） */
  blockSize: number;
  /** PRNG 确定性种子（Mulberry32） */
  seed: number;
  /** 参与抽样的有效日收益样本数 */
  sampleDays: number;
  /** 终值收益率分位数（%） */
  terminalReturn: MonteCarloTerminalReturnQuantiles;
  /** 最大回撤分位数（%，非负） */
  maxDrawdown: MonteCarloDrawdownQuantiles;
  /** 终值收益 > 0 的路径概率 ∈ [0, 1] */
  probPositive: number;
  /** 最大回撤 > 20% 的路径概率 ∈ [0, 1] */
  probDrawdownOver20: number;
  /** 最大回撤 > 30% 的路径概率 ∈ [0, 1] */
  probDrawdownOver30: number;
  /** 综合稳健性等级 */
  robustnessGrade: RobustnessGrade;
  /** 评级依据列表（含优势与主要风险提示） */
  gradeReasons: string[];
  /** 一句话中文总结 */
  summary: string;
}

export interface MonteCarloOptions {
  /** 模拟路径数（夹紧至 [10, 5000]，默认 500） */
  iterations?: number;
  /** 块大小（夹紧至 [1, sampleDays]，默认按 N^(1/3) 规则自适应） */
  blockSize?: number;
  /** 确定性随机种子（默认 DEFAULT_MONTE_CARLO_SEED） */
  seed?: number;
}

/** 默认模拟路径数 */
export const DEFAULT_MONTE_CARLO_ITERATIONS = 500;
/** 默认确定性 PRNG 种子 */
export const DEFAULT_MONTE_CARLO_SEED = 20260401;
/** Tearsheet 自动启用蒙特卡洛评估的最少日收益天数 */
export const MIN_MONTE_CARLO_DAYS = 20;

const MIN_ITERATIONS = 10;
const MAX_ITERATIONS = 5000;

function round2(v: number): number {
  if (!Number.isFinite(v)) return 0;
  const r = Math.round(v * 100) / 100;
  return Object.is(r, -0) ? 0 : r;
}

function round4(v: number): number {
  if (!Number.isFinite(v)) return 0;
  const r = Math.round(v * 10000) / 10000;
  return Object.is(r, -0) ? 0 : r;
}

/**
 * Mulberry32 确定性 32-bit PRNG，返回 ∈ [0, 1) 的均匀分布随机数。
 * 同一 seed 跨平台、跨 Node 版本恒产出逐位一致序列。
 */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 推荐移动块长度：按 Politis & White 渐近阶取 clamp(round(N^(1/3)), 3, 20)。
 * 当 N < 3 时退化为 max(1, N)，保证块长永不超出样本长度。
 */
export function recommendBlockSize(sampleDays: number): number {
  if (!Number.isFinite(sampleDays) || sampleDays <= 0) return 1;
  const n = Math.floor(sampleDays);
  if (n < 3) return n;
  const raw = Math.round(Math.cbrt(n));
  return Math.max(3, Math.min(20, Math.min(raw, n)));
}

/** 线性插值分位数（sorted 须为升序 Float64Array，q ∈ [0, 1]） */
function quantileSorted(sorted: Float64Array, q: number): number {
  const n = sorted.length;
  if (n === 0) return 0;
  if (n === 1) return sorted[0];
  const pos = (n - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/** 按路径分位数与尾部回撤概率评定 A/B/C/D/F 稳健性等级 */
function evaluateGrade(params: {
  sampleDays: number;
  terminalReturn: MonteCarloTerminalReturnQuantiles;
  maxDrawdown: MonteCarloDrawdownQuantiles;
  probPositive: number;
  probDrawdownOver20: number;
  probDrawdownOver30: number;
}): { grade: RobustnessGrade; reasons: string[] } {
  const { terminalReturn, maxDrawdown, probPositive, probDrawdownOver20, probDrawdownOver30 } =
    params;

  let grade: RobustnessGrade;
  if (
    probPositive >= 0.85 &&
    terminalReturn.p5 >= 0 &&
    maxDrawdown.p95 <= 20 &&
    probDrawdownOver30 <= 0.02
  ) {
    grade = 'A';
  } else if (
    probPositive >= 0.7 &&
    terminalReturn.p50 > 0 &&
    maxDrawdown.p95 <= 30 &&
    probDrawdownOver30 <= 0.1
  ) {
    grade = 'B';
  } else if (
    probPositive >= 0.55 &&
    terminalReturn.p50 > 0 &&
    maxDrawdown.p95 <= 40 &&
    probDrawdownOver30 <= 0.25
  ) {
    grade = 'C';
  } else if (probPositive >= 0.4 && maxDrawdown.p95 <= 55) {
    grade = 'D';
  } else {
    grade = 'F';
  }

  const reasons: string[] = [
    `正收益路径占比 ${(probPositive * 100).toFixed(1)}%（中位终值收益 ${terminalReturn.p50 >= 0 ? '+' : ''}${terminalReturn.p50.toFixed(2)}%）`,
    `左尾 5% 分位终值收益 ${terminalReturn.p5 >= 0 ? '+' : ''}${terminalReturn.p5.toFixed(2)}%`,
    `尾部 95% 分位最大回撤 ${maxDrawdown.p95.toFixed(2)}%（回撤超 20% 概率 ${(probDrawdownOver20 * 100).toFixed(1)}%，超 30% 概率 ${(probDrawdownOver30 * 100).toFixed(1)}%）`,
  ];

  if (grade === 'A') {
    reasons.push('左尾仍保持非负且尾部回撤严格受控，路径稳健性优秀');
  } else if (grade === 'B') {
    if (terminalReturn.p5 < 0) reasons.push('5% 极端左尾路径存在小幅亏损，未达 A 级零亏左尾要求');
    if (maxDrawdown.p95 > 20) reasons.push('95% 分位最大回撤超过 20%，存在阶段性回撤压力');
  } else if (grade === 'C') {
    reasons.push('收益中位数为正，但重排路径离散度或回撤尾部偏大，实盘需配合仓位控制');
  } else if (grade === 'D') {
    reasons.push('胜出概率偏低或尾部回撤显著，策略优势对历史路径顺序高度敏感');
  } else {
    reasons.push('重排路径大概率亏损或面临深度回撤，策略统计稳健性不足');
  }

  return { grade, reasons };
}

/**
 * 执行移动块自助抽样蒙特卡洛稳健性评估（纯函数、确定性）。
 *
 * @param dailyReturns 日收益率序列（小数口径，如 0.01 = +1%）
 * @param options      可选迭代次数、块大小与随机种子
 */
export function runBlockBootstrapMonteCarlo(
  dailyReturns: readonly number[],
  options: MonteCarloOptions = {},
): MonteCarloRobustness {
  const clean: number[] = [];
  for (let i = 0; i < dailyReturns.length; i += 1) {
    const r = dailyReturns[i];
    if (typeof r === 'number' && Number.isFinite(r)) {
      // 防止极端输入 ≤ -100% 导致净值归零/负值产生 NaN
      clean.push(r <= -0.999999 ? -0.999999 : r);
    }
  }

  const seed =
    typeof options.seed === 'number' && Number.isFinite(options.seed)
      ? Math.trunc(options.seed) >>> 0
      : DEFAULT_MONTE_CARLO_SEED;
  const rawIter =
    typeof options.iterations === 'number' && Number.isFinite(options.iterations)
      ? Math.floor(options.iterations)
      : DEFAULT_MONTE_CARLO_ITERATIONS;
  const iterations = Math.max(MIN_ITERATIONS, Math.min(MAX_ITERATIONS, rawIter));
  const sampleDays = clean.length;

  if (sampleDays === 0) {
    return {
      iterations,
      blockSize: 1,
      seed,
      sampleDays: 0,
      terminalReturn: { p5: 0, p25: 0, p50: 0, p75: 0, p95: 0, mean: 0 },
      maxDrawdown: { p5: 0, p25: 0, p50: 0, p75: 0, p95: 0 },
      probPositive: 0,
      probDrawdownOver20: 0,
      probDrawdownOver30: 0,
      robustnessGrade: 'F',
      gradeReasons: ['有效日收益样本为空，无法执行蒙特卡洛路径抽样'],
      summary: '样本不足（0 交易日），蒙特卡洛稳健性评级 F。',
    };
  }

  const defaultBlock = recommendBlockSize(sampleDays);
  const rawBlock =
    typeof options.blockSize === 'number' && Number.isFinite(options.blockSize)
      ? Math.floor(options.blockSize)
      : defaultBlock;
  const blockSize = Math.max(1, Math.min(sampleDays, rawBlock));

  const rng = mulberry32(seed);
  const maxStart = Math.max(1, sampleDays - blockSize + 1);
  const termReturns = new Float64Array(iterations);
  const maxDrawdowns = new Float64Array(iterations);

  let positiveCount = 0;
  let ddOver20Count = 0;
  let ddOver30Count = 0;
  let termSum = 0;

  for (let iter = 0; iter < iterations; iter += 1) {
    let equity = 1;
    let peak = 1;
    let maxDd = 0;
    let step = 0;

    while (step < sampleDays) {
      const start = Math.floor(rng() * maxStart);
      const end = Math.min(start + blockSize, sampleDays);
      for (let j = start; j < end && step < sampleDays; j += 1, step += 1) {
        equity *= 1 + clean[j];
        if (equity > peak) {
          peak = equity;
        } else if (peak > 0) {
          const dd = (peak - equity) / peak;
          if (dd > maxDd) maxDd = dd;
        }
      }
    }

    const retPct = (equity - 1) * 100;
    const ddPct = maxDd * 100;
    termReturns[iter] = retPct;
    maxDrawdowns[iter] = ddPct;
    termSum += retPct;
    if (retPct > 0) positiveCount += 1;
    if (ddPct > 20) ddOver20Count += 1;
    if (ddPct > 30) ddOver30Count += 1;
  }

  termReturns.sort();
  maxDrawdowns.sort();

  const terminalReturn: MonteCarloTerminalReturnQuantiles = {
    p5: round2(quantileSorted(termReturns, 0.05)),
    p25: round2(quantileSorted(termReturns, 0.25)),
    p50: round2(quantileSorted(termReturns, 0.5)),
    p75: round2(quantileSorted(termReturns, 0.75)),
    p95: round2(quantileSorted(termReturns, 0.95)),
    mean: round2(termSum / iterations),
  };

  const maxDrawdown: MonteCarloDrawdownQuantiles = {
    p5: round2(quantileSorted(maxDrawdowns, 0.05)),
    p25: round2(quantileSorted(maxDrawdowns, 0.25)),
    p50: round2(quantileSorted(maxDrawdowns, 0.5)),
    p75: round2(quantileSorted(maxDrawdowns, 0.75)),
    p95: round2(quantileSorted(maxDrawdowns, 0.95)),
  };

  const probPositive = round4(positiveCount / iterations);
  const probDrawdownOver20 = round4(ddOver20Count / iterations);
  const probDrawdownOver30 = round4(ddOver30Count / iterations);

  const { grade, reasons } = evaluateGrade({
    sampleDays,
    terminalReturn,
    maxDrawdown,
    probPositive,
    probDrawdownOver20,
    probDrawdownOver30,
  });

  const summary =
    `块自助蒙特卡洛（${iterations} 次，块长 ${blockSize} 日，样本 ${sampleDays} 日）评级 ${grade}：` +
    `终值收益中位数 ${terminalReturn.p50 >= 0 ? '+' : ''}${terminalReturn.p50.toFixed(2)}%` +
    `（P5 ${terminalReturn.p5 >= 0 ? '+' : ''}${terminalReturn.p5.toFixed(2)}% ~ P95 ${terminalReturn.p95 >= 0 ? '+' : ''}${terminalReturn.p95.toFixed(2)}%），` +
    `正收益概率 ${(probPositive * 100).toFixed(1)}%，95% 分位最大回撤 ${maxDrawdown.p95.toFixed(2)}%。`;

  return {
    iterations,
    blockSize,
    seed,
    sampleDays,
    terminalReturn,
    maxDrawdown,
    probPositive,
    probDrawdownOver20,
    probDrawdownOver30,
    robustnessGrade: grade,
    gradeReasons: reasons,
    summary,
  };
}
