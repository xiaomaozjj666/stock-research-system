/**
 * 回测诊断报告（QuantStats-Grade Tearsheet）
 * ----------------------------------------------------------------------------
 * 纯确定性计算模块：由全精度权益曲线推导风险收益比、水下回撤序列、63 日滚动夏普、
 * 月度收益矩阵（年×12月+YTD）与 Top-3 历史回撤区间。
 *
 * 设计约束：
 * - 零外部依赖，纯函数，不依赖 services/（满足 check:deps 依赖方向门禁）
 * - 所有数值输出保证有限（Number.isFinite），杜绝 NaN/Infinity 泄漏到 JSON 契约
 * - 月度收益按相邻月末净值比值计算，满足多年度连乘恒等式：Π(1+m_k/100)−1 ≈ totalReturn/100
 */
import { MIN_MONTE_CARLO_DAYS, runBlockBootstrapMonteCarlo } from './monteCarlo.js';
import type {
  BacktestTearsheet,
  DrawdownEpisode,
  MonthlyReturnRow,
  TearsheetRatios,
  Trade,
} from './types.js';

/** 无风险利率（中国 10 年期国债口径，与 analyzers.ts 保持一致） */
const RISK_FREE_RATE = 0.025;
/** 滚动夏普窗口（约 1 季度 = 63 个交易日） */
const ROLLING_SHARPE_WINDOW = 63;

function round2(v: number): number {
  if (!Number.isFinite(v)) return 0;
  const r = Math.round(v * 100) / 100;
  return Object.is(r, -0) ? 0 : r;
}

/** 线性插值分位数（sorted 须为升序非空数组，q ∈ [0, 1]） */
function percentile(sorted: number[], q: number): number {
  const n = sorted.length;
  if (n === 0) return 0;
  if (n === 1) return sorted[0];
  const pos = (n - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/** 样本标准差（n < 2 返回 0） */
function sampleStd(values: number[], mean: number): number {
  const n = values.length;
  if (n < 2) return 0;
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const d = values[i] - mean;
    sumSq += d * d;
  }
  return Math.sqrt(sumSq / (n - 1));
}

/** 计算水下回撤序列与全部回撤区间（按交易日持续长度计） */
function computeDrawdowns(points: { date: string; value: number }[]): {
  underwater: { date: string; drawdownPct: number }[];
  maxDrawdownPct: number;
  maxDrawdownDays: number;
  topDrawdowns: DrawdownEpisode[];
} {
  if (points.length === 0) {
    return { underwater: [], maxDrawdownPct: 0, maxDrawdownDays: 0, topDrawdowns: [] };
  }

  const underwater: { date: string; drawdownPct: number }[] = [];
  const episodes: DrawdownEpisode[] = [];

  let peak = points[0].value;
  let peakIdx = 0;
  let inDrawdown = false;
  let troughVal = peak;
  let troughIdx = 0;
  let maxDrawdownPct = 0;

  underwater.push({ date: points[0].date, drawdownPct: 0 });

  for (let i = 1; i < points.length; i++) {
    const { date, value } = points[i];
    if (value >= peak) {
      if (inDrawdown) {
        const depth = ((troughVal - peak) / peak) * 100;
        episodes.push({
          start: points[peakIdx].date,
          trough: points[troughIdx].date,
          recovery: date,
          depthPct: round2(depth),
          durationDays: i - peakIdx,
        });
        inDrawdown = false;
      }
      peak = value;
      peakIdx = i;
      troughVal = value;
      troughIdx = i;
      underwater.push({ date, drawdownPct: 0 });
    } else {
      const ddPct = ((value - peak) / peak) * 100; // <= 0
      const absDd = -ddPct;
      if (absDd > maxDrawdownPct) maxDrawdownPct = absDd;
      underwater.push({ date, drawdownPct: round2(ddPct) });

      if (!inDrawdown) {
        inDrawdown = true;
        troughVal = value;
        troughIdx = i;
      } else if (value < troughVal) {
        troughVal = value;
        troughIdx = i;
      }
    }
  }

  if (inDrawdown) {
    const depth = ((troughVal - peak) / peak) * 100;
    episodes.push({
      start: points[peakIdx].date,
      trough: points[troughIdx].date,
      recovery: null,
      depthPct: round2(depth),
      durationDays: points.length - 1 - peakIdx,
    });
  }

  const maxDrawdownDays =
    episodes.length > 0 ? Math.max(...episodes.map((e) => e.durationDays)) : 0;
  const topDrawdowns = [...episodes]
    .sort((a, b) => a.depthPct - b.depthPct || b.durationDays - a.durationDays)
    .slice(0, 3);

  return { underwater, maxDrawdownPct, maxDrawdownDays, topDrawdowns };
}

/** 计算 63 交易日滚动年化夏普序列（不足 64 根 bar 返回空数组） */
function computeRollingSharpe(
  points: { date: string; value: number }[],
  dailyReturns: number[],
  tradingDaysPerYear: number,
): { date: string; value: number }[] {
  if (points.length < ROLLING_SHARPE_WINDOW + 1 || dailyReturns.length < ROLLING_SHARPE_WINDOW) {
    return [];
  }
  const dailyRf = RISK_FREE_RATE / tradingDaysPerYear;
  const sqrtDays = Math.sqrt(tradingDaysPerYear);
  const out: { date: string; value: number }[] = [];

  for (let end = ROLLING_SHARPE_WINDOW - 1; end < dailyReturns.length; end++) {
    const start = end - ROLLING_SHARPE_WINDOW + 1;
    let sum = 0;
    for (let j = start; j <= end; j++) sum += dailyReturns[j];
    const mean = sum / ROLLING_SHARPE_WINDOW;

    let sumSq = 0;
    for (let j = start; j <= end; j++) {
      const d = dailyReturns[j] - mean;
      sumSq += d * d;
    }
    const std = Math.sqrt(sumSq / (ROLLING_SHARPE_WINDOW - 1));
    const sharpe = std > 1e-12 ? ((mean - dailyRf) / std) * sqrtDays : 0;
    out.push({
      date: points[end + 1].date,
      value: round2(sharpe),
    });
  }

  return out;
}

/**
 * 计算按年 × 12 月分组的月度收益矩阵与当年累计收益（YTD）。
 * 每个有交易数据的自然月取该月最后一个交易日的净值，与上一有效月末净值
 * （首月取序列首点净值）做比值，保证跨月/跨年连乘恒等于总收益率。
 */
function computeMonthlyReturns(points: { date: string; value: number }[]): MonthlyReturnRow[] {
  if (points.length === 0) return [];

  // 按 YYYY-MM 顺序记录每个有效自然月的末日净值
  const monthEnds: { year: number; monthIdx: number; value: number }[] = [];
  for (const pt of points) {
    const m = /^(\d{4})-(\d{2})/.exec(pt.date);
    if (!m) continue;
    const year = Number(m[1]);
    const monthIdx = Number(m[2]) - 1;
    if (monthIdx < 0 || monthIdx > 11) continue;

    const last = monthEnds[monthEnds.length - 1];
    if (last && last.year === year && last.monthIdx === monthIdx) {
      last.value = pt.value;
    } else {
      monthEnds.push({ year, monthIdx, value: pt.value });
    }
  }

  if (monthEnds.length === 0) return [];

  const rowsByYear = new Map<
    number,
    { months: (number | null)[]; startVal: number; endVal: number }
  >();
  let prevEndVal = points[0].value;

  for (const entry of monthEnds) {
    const retPct = prevEndVal > 0 ? ((entry.value - prevEndVal) / prevEndVal) * 100 : 0;
    let row = rowsByYear.get(entry.year);
    if (!row) {
      row = {
        months: Array.from({ length: 12 }, () => null),
        startVal: prevEndVal,
        endVal: entry.value,
      };
      rowsByYear.set(entry.year, row);
    }
    row.months[entry.monthIdx] = round2(retPct);
    row.endVal = entry.value;
    prevEndVal = entry.value;
  }

  return Array.from(rowsByYear.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([year, row]) => ({
      year,
      months: row.months,
      ytd: round2(row.startVal > 0 ? ((row.endVal - row.startVal) / row.startVal) * 100 : 0),
    }));
}

/**
 * 计算 QuantStats 级别回测诊断报告（纯函数）。
 *
 * @param equityCurveRaw 全精度权益曲线（通常起始值 100）
 * @param _trades 成交流水（保留签名扩展位，便于未来引入成交周转/持仓诊断）
 * @param tradingDaysPerYear 年化交易日数，默认 252
 */
export function computeBacktestTearsheet(
  equityCurveRaw: { date: string; value: number }[],
  _trades: Trade[] = [],
  tradingDaysPerYear = 252,
): BacktestTearsheet {
  const days =
    tradingDaysPerYear > 0 && Number.isFinite(tradingDaysPerYear) ? tradingDaysPerYear : 252;
  const points = equityCurveRaw.filter(
    (p) =>
      typeof p?.date === 'string' &&
      typeof p?.value === 'number' &&
      Number.isFinite(p.value) &&
      p.value > 0,
  );

  if (points.length === 0) {
    return {
      ratios: {
        calmarRatio: 0,
        recoveryFactor: 0,
        cvar95: 0,
        tailRatio: 0,
        omegaRatio: 0,
        maxDrawdownDays: 0,
        annualizedVolatility: 0,
      },
      underwater: [],
      rollingSharpe: [],
      monthlyReturns: [],
      topDrawdowns: [],
    };
  }

  const dailyReturns: number[] = [];
  for (let i = 1; i < points.length; i++) {
    dailyReturns.push((points[i].value - points[i - 1].value) / points[i - 1].value);
  }

  const startVal = points[0].value;
  const endVal = points[points.length - 1].value;
  const totalReturnPct = ((endVal - startVal) / startVal) * 100;
  const years = points.length / days;
  const annualizedReturnPct =
    years > 0 && endVal > 0 ? (Math.pow(endVal / startVal, 1 / years) - 1) * 100 : 0;

  const { underwater, maxDrawdownPct, maxDrawdownDays, topDrawdowns } = computeDrawdowns(points);

  const calmarRatio = maxDrawdownPct > 1e-12 ? round2(annualizedReturnPct / maxDrawdownPct) : 0;
  const recoveryFactor = maxDrawdownPct > 1e-12 ? round2(totalReturnPct / maxDrawdownPct) : 0;

  // 日收益率分布统计：波动率 / CVaR(95%) / 尾部比率 / Omega 比率
  let annualizedVolatility = 0;
  let cvar95 = 0;
  let tailRatio = 0;
  let omegaRatio = 0;

  if (dailyReturns.length > 0) {
    const mean = dailyReturns.reduce((s, r) => s + r, 0) / dailyReturns.length;
    const std = sampleStd(dailyReturns, mean);
    annualizedVolatility = round2(std * Math.sqrt(days) * 100);

    const sorted = [...dailyReturns].sort((a, b) => a - b);
    const p5 = percentile(sorted, 0.05);
    const p95 = percentile(sorted, 0.95);

    // CVaR 95%（Expected Shortfall）：最差 5% 日收益均值，仅在左尾为负时记负百分比，否则 0
    const tail = sorted.filter((r) => r <= p5);
    const tailMean = tail.reduce((s, r) => s + r, 0) / tail.length;
    cvar95 = tailMean < 0 ? round2(tailMean * 100) : 0;

    // 尾部比率 = P95 / |P5|（正尾相对左尾的幅度比；无正尾或左尾为 0 时归 0）
    tailRatio = p95 > 0 && Math.abs(p5) > 1e-9 ? round2(p95 / Math.abs(p5)) : 0;

    // Omega 比率（门槛 0）：正收益累计 / 负收益绝对值累计（无亏损且有盈利封顶 99）
    let gains = 0;
    let losses = 0;
    for (const r of dailyReturns) {
      if (r > 0) gains += r;
      else if (r < 0) losses += -r;
    }
    omegaRatio = losses > 1e-12 ? round2(gains / losses) : gains > 1e-12 ? 99 : 0;
  }

  const ratios: TearsheetRatios = {
    calmarRatio,
    recoveryFactor,
    cvar95,
    tailRatio,
    omegaRatio,
    maxDrawdownDays,
    annualizedVolatility,
  };

  const monteCarlo =
    dailyReturns.length >= MIN_MONTE_CARLO_DAYS
      ? runBlockBootstrapMonteCarlo(dailyReturns)
      : undefined;

  return {
    ratios,
    underwater,
    rollingSharpe: computeRollingSharpe(points, dailyReturns, days),
    monthlyReturns: computeMonthlyReturns(points),
    topDrawdowns,
    ...(monteCarlo ? { monteCarlo } : {}),
  };
}
