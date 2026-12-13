import logger from '../utils/logger.js';
import { computePerformance, type AnalyzerContext } from './analyzers.js';
import {
  A_SHARE_COST_MODEL,
  buyCost,
  makeCostModel,
  marketImpactCost,
  sellProceeds,
  type CostModel,
} from './costModel.js';
import { getBenchmarkCurve } from './dataProvider.js';
import { computeAShareLimitPrices, limitPctForCode } from './paperTrading.js';
import { computeBacktestTearsheet } from './tearsheet.js';
import type { BacktestResult, FactorOverlay, OHLCVData, StrategyConfig, Trade } from './types.js';

export { computeAShareLimitPrices, limitPctForCode };

/**
 * 新闻时效衰减半衰期（天）：与 newsSignal.NEWS_MODEL_CONSTANTS.HALF_LIFE_DAYS 保持一致。
 * 引擎内自带常量而非跨模块 import，保持回测内核零依赖（backtrader 同款取舍）。
 */
const NEWS_HALF_LIFE_DAYS = 5.8;

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

/** 新闻情绪叠加层的最小结构（与 StrategyConfig.newsOverlay 结构兼容） */
type NewsOverlayLike = {
  polarity: number;
  since?: string;
  items?: { publishedAt: string; polarity: number; weight?: number }[];
};

/** 归一化后的新闻时间线条目 */
interface NewsTimelinePoint {
  /** 原始发布时间（可能带时刻/时区），供「开盘前已知」判定使用 */
  publishedAt: string;
  /** 发布日（YYYY-MM-DD） */
  date: string;
  polarity: number;
  /** 条目相对权重（渠道/互动等；缺省 1，与聚合口径一致） */
  weight: number;
}

/** 把 items 时间线归一化为按发布日升序的列表（非法日期/极性一律剔除） */
function normalizeNewsTimeline(overlay: NewsOverlayLike | undefined): NewsTimelinePoint[] {
  return (overlay?.items ?? [])
    .map((pt) => ({
      publishedAt: String(pt.publishedAt ?? ''),
      date: String(pt.publishedAt ?? '').slice(0, 10),
      polarity: Number(pt.polarity),
      weight:
        typeof pt.weight === 'number' && Number.isFinite(pt.weight) && pt.weight > 0
          ? pt.weight
          : 1,
    }))
    .filter((pt) => /^\d{4}-\d{2}-\d{2}$/.test(pt.date) && Number.isFinite(pt.polarity))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

/** 对已按发布日升序的时间线做时效衰减 × 条目权重加权，得到 barDate 的姿态；无可用条目时返回 1 */
function aggregateNewsPosture(points: NewsTimelinePoint[], barDate: string): number {
  let wSum = 0;
  let pSum = 0;
  for (const pt of points) {
    if (pt.date > barDate) break; // 已排序：其后条目均晚于本 bar（未来信息，跳过）
    const age = Math.max(0, (Date.parse(barDate) - Date.parse(pt.date)) / 86400000);
    const w = Math.pow(2, -age / NEWS_HALF_LIFE_DAYS) * pt.weight;
    wSum += w;
    pSum += w * Math.max(-1, Math.min(1, pt.polarity));
  }
  if (!(wSum > 0)) return 1; // 尚无已知新闻：与基线一致（不缩仓）
  const p = Math.max(-1, Math.min(1, pSum / wSum));
  return clamp01(0.5 + 0.5 * p);
}

/**
 * 计算 bar 日期的新闻姿态 posture ∈ [0,1]（建仓资金缩放系数）——**展示口径**。
 * 严格时序语义（items 存在时优先）：
 *   只使用发布日 ≤ barDate 的新闻，按 exp 半衰期（NEWS_HALF_LIFE_DAYS）衰减加权聚合极性，
 *   posture = 0.5 + 0.5·polarity；本 bar 尚无任何已知新闻时返回 1（与基线一致）——
 *   消除"聚合常数叠加"的前视偏差。
 * ⚠ 本函数按「发布日 ≤ barDate」取值，回答的是「截至该日收盘已知什么」，供结果展示使用；
 *   **开盘撮合**必须用更严的 newsOverlayPostureAtOpen（同日盘中发布的新闻在开盘时并不可知）。
 * 旧口径回退（无 items）：聚合极性常数，自 since 起生效，此前返回 1。
 * @returns posture ∈ [0,1]；无叠加层时恒为 1
 */
export function newsOverlayPostureAt(
  overlay: NewsOverlayLike | undefined,
  barDate: string,
): number {
  if (!overlay) return 1;
  const timeline = normalizeNewsTimeline(overlay);
  if (timeline.length > 0) return aggregateNewsPosture(timeline, barDate);

  // 旧口径：聚合常数，自 since 起
  if (overlay.since && barDate < overlay.since) return 1;
  return clamp01(0.5 + 0.5 * Math.max(-1, Math.min(1, overlay.polarity)));
}

/** A 股开盘撮合时点（北京时间 09:30 集合竞价成交） */
const A_SHARE_OPEN_TIME = 'T09:30:00+08:00';
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
/** 发布时间里日期之后的时间部分：`[T|空格]hh:mm[:ss[.fff]] [Z|±hh:mm|±hhmm|±hh]` */
const TIME_OF_DAY_RE =
  /^[T\s]*(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/i;

/** 把 ±hh:mm / ±hhmm / ±hh 统一成 ISO 8601 的 ±hh:mm；无法识别返回 null */
function normalizeUtcOffset(tz: string): string | null {
  if (/^[+-]\d{2}:\d{2}$/.test(tz)) return tz;
  if (/^[+-]\d{4}$/.test(tz)) return `${tz.slice(0, 3)}:${tz.slice(3)}`;
  if (/^[+-]\d{2}$/.test(tz)) return `${tz}:00`;
  return null;
}

/**
 * 判定一条新闻在 barDate **开盘成交时点**是否已经公开。
 *
 * 引擎在 barDate 开盘价成交，所以「当日盘中才发布」的新闻在成交时并不可知——而它在时效
 * 加权里恰好是权重最高的一条（age=0），一旦混入会实质性改变建仓姿态。规则（宁严勿漏）：
 *   - 带时刻的条目：按绝对时刻与开盘时点（barDate 09:30 北京时间）比较。显式时区（Z /
 *     ±hh:mm）照常换算；**无时区的时刻按北京时间解读**。不能走「日期早于成交日即可知」的
 *     捷径——前 10 位是发布方当地日期，西偏时区下当地 06-01 晚间已是北京时间 06-02 盘中；
 *   - 仅到日期的条目：无法区分盘前与盘中发布，只有往日发布才必然已知；同日按未知处理，
 *     自次一交易日起生效。
 *
 * @param publishedAt 发布时间：YYYY-MM-DD，或带时刻的 ISO datetime / `YYYY-MM-DD HH:mm:ss`
 * @param barDate 成交日 YYYY-MM-DD
 */
export function newsKnownAtOpen(publishedAt: string, barDate: string): boolean {
  const raw = String(publishedAt ?? '').trim();
  const date = raw.slice(0, 10);
  if (!ISO_DATE_RE.test(date) || !ISO_DATE_RE.test(barDate)) return false;

  const m = TIME_OF_DAY_RE.exec(raw.slice(10));
  if (!m) return date < barDate; // 仅到日期：只有往日发布才必然已知
  const tzRaw = m[4]?.toUpperCase();
  let offset: string | null;
  if (tzRaw === undefined)
    offset = '+08:00'; // 无时区：按北京时间解读
  else if (tzRaw === 'Z') offset = 'Z';
  else offset = normalizeUtcOffset(tzRaw);
  if (!offset) return false;
  const hh = m[1].padStart(2, '0');
  const publishedMs = Date.parse(`${date}T${hh}:${m[2]}:${m[3] ?? '00'}${offset}`);
  const openMs = Date.parse(`${barDate}${A_SHARE_OPEN_TIME}`);
  return Number.isFinite(publishedMs) && publishedMs < openMs;
}

/**
 * 计算 barDate **开盘成交时点**的新闻姿态 posture ∈ [0,1]——**撮合口径**。
 * 与 newsOverlayPostureAt 的唯一区别：同日发布的新闻只有在开盘前已公开才参与加权
 * （判定见 newsKnownAtOpen），杜绝「当日盘中新闻以最高权重进入当日开盘建仓」的前视。
 * 旧口径（无逐条时间线）无法逐条判定，行为与 newsOverlayPostureAt 一致——该口径本身是
 * 「全周期常数姿态」，属结构性前视，由审计器单独标记。
 * @returns posture ∈ [0,1]；无叠加层时恒为 1
 */
export function newsOverlayPostureAtOpen(
  overlay: NewsOverlayLike | undefined,
  barDate: string,
): number {
  if (!overlay) return 1;
  const timeline = normalizeNewsTimeline(overlay);
  if (timeline.length > 0) {
    return aggregateNewsPosture(
      timeline.filter((pt) => newsKnownAtOpen(pt.publishedAt, barDate)),
      barDate,
    );
  }
  if (overlay.since && barDate < overlay.since) return 1;
  return clamp01(0.5 + 0.5 * Math.max(-1, Math.min(1, overlay.polarity)));
}

/**
 * 叠加层是否带「可用的逐条时间线」（至少一条合法发布日与有限极性）。
 * 审计器与引擎共用同一判定：全部条目非法时引擎会退回常数姿态（结构性前视），
 * 审计必须同步告警，不能因为 items 数组非空就当成严格时序。
 */
export function hasUsableNewsTimeline(overlay: NewsOverlayLike | undefined): boolean {
  return normalizeNewsTimeline(overlay).length > 0;
}

/**
 * 引擎执行选项（不属于 StrategyConfig：不进持久化契约与 API 类型）。
 *
 * 「执行延迟稳健性」思路借鉴自 PrismQuant 的判定门 (d)（Apache-2.0；仅借思路，未复制代码）：
 * 把成交再顺延一根 bar 重跑，依赖「恰好在某一天成交」才成立的策略会现出原形——
 * 要么 edge 不可执行，要么只是对历史噪音的过拟合。
 */
export interface BacktestEngineOptions {
  /**
   * 信号延迟成交的额外 bar 数，整数 ∈ [0, MAX_EXECUTION_DELAY_BARS]，默认 0。
   *   0 = 既有口径：信号 T 日收盘生成 → T+1 开盘成交；
   *   1 = 再顺延一根：信号 T 日收盘生成 → T+2 开盘成交（其余类推）。
   * 停牌顺延、涨跌停拒单、整手与 T+1 可卖约束不受影响——成交只会更晚，不会更早。
   */
  executionDelayBars?: number;
  /** 可选：显式标记 ST / *ST 股（主板涨跌停收窄至 ±5%）；缺省回退 strategy.isSt ?? false */
  isSt?: boolean;
}

/** 额外延迟上限：超过 5 根 bar 已无诊断意义，且能拦住把天数误写成 bar 数（如 250）导致的静默空转 */
export const MAX_EXECUTION_DELAY_BARS = 5;

/** 校验并归一化 executionDelayBars；非法值直接抛错——静默夹紧会让「跑了延迟检验」变成假象 */
export function resolveExecutionDelayBars(raw: number | undefined): number {
  if (raw === undefined) return 0;
  if (!Number.isInteger(raw) || raw < 0 || raw > MAX_EXECUTION_DELAY_BARS) {
    throw new Error(
      `executionDelayBars 必须为 [0, ${MAX_EXECUTION_DELAY_BARS}] 内的整数，实际为 ${raw}`,
    );
  }
  return raw;
}

/** 把 items 时间线归一化为排序后的日期列表（取最早发布日等场景用） */
function overlayFirstDate(
  overlay:
    | { polarity: number; since?: string; items?: { publishedAt: string; polarity: number }[] }
    | undefined,
): string | undefined {
  const dates = (overlay?.items ?? [])
    .map((pt) => String(pt.publishedAt ?? '').slice(0, 10))
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
    .sort();
  return dates[0];
}

/**
 * 组合 alpha 信号姿态 posture ∈ [0,1]（建仓资金缩放系数）。
 * 组合 alpha 是「全周期方向性结论」（无逐条时间线），故姿态对每根 bar 为常数：
 *   - 显式传入 posture 时直接采用并截到 [0,1]；
 *   - 否则由 alpha 推导 posture = clamp(0.5 + 0.5·alpha, 0, 1)
 *     （看多满仓、中性半仓、看空 0 空仓，long-only 下不可做空）。
 * 与 newsOverlay 的 posture 在引擎内取较小值（AND 语义）——任一信号看空都将压制仓位，
 * 避免两层信号相互叠加放大风险。
 * @returns posture ∈ [0,1]；无叠加层时恒为 1
 */
export function factorOverlayPostureAt(
  overlay: FactorOverlay | undefined,
  _barDate?: string,
): number {
  if (!overlay) return 1;
  if (typeof overlay.posture === 'number' && Number.isFinite(overlay.posture)) {
    return clamp01(overlay.posture);
  }
  return clamp01(0.5 + 0.5 * (Number.isFinite(overlay.alpha) ? overlay.alpha : 0));
}

/**
 * 运行回测
 * 逐K线回放，严格按时间顺序，杜绝未来函数；
 * 成交采用 T+1 信号延迟（backtrader Market 单 / qlib shift=1 语义）：信号 T 日收盘生成、
 * T+1 日开盘价成交。
 *
 * 成本处理为可插拔成本模型（CostModel）：
 * - 未显式传入 costModel 时，按 strategy.commission / strategy.slippage 构造对称模型，行为与历史一致；
 * - strategy.costModel = 'a_share' 时使用 A 股真实费率（佣金万 2.5 双边 + 印花税万 5 卖出单边 + 最低佣金 5 元）；
 * - 也可直接传入自定义 CostModel（如不对称费率、最低费用、冲击成本场景）。
 *
 * 新闻姿态在撮合时按「开盘前已知」取值（newsOverlayPostureAtOpen）：同日盘中才发布的新闻
 * 不参与当日开盘建仓，只自次一交易日起生效。
 */
export function runBacktest(
  data: OHLCVData[],
  strategy: StrategyConfig,
  costModelOverride?: CostModel,
  engineOptions?: BacktestEngineOptions,
): BacktestResult {
  // H3 第二层防御（入口预检）：close 非有限（NaN/Infinity）或 ≤0 的 bar 一律拒绝。
  // close=0 会把动量算成 Infinity 假信号、close=NaN 会污染权益曲线并让 totalReturn
  // 静默显示 0——回测结果不可信时宁可报错（数据层 dataProvider 已做第一层行级丢弃，
  // 此处兜底直接传入引擎的手工/外部数据）。带 index 与值便于定位脏数据。
  for (let i = 0; i < data.length; i++) {
    const c = data[i]?.close;
    if (typeof c !== 'number' || !Number.isFinite(c) || c <= 0) {
      throw new Error(
        `回测输入包含非法收盘价（index=${i}, date=${data[i]?.date}, close=${c}）：close 必须为有限正数，回测结果不可信`,
      );
    }
  }

  const initialCapital = strategy.initialCapital || 1000000;
  // 显式传 0（关掉费用做对照实验）必须生效，不能用 || 吞成默认万三
  const commission = strategy.commission ?? 0.0003; // 万三
  const slippage = strategy.slippage ?? 0.001; // 0.1%

  const costModel: CostModel =
    costModelOverride ??
    (strategy.costModel === 'a_share'
      ? A_SHARE_COST_MODEL
      : makeCostModel({ openRate: commission, closeRate: commission, slippage }));

  // 最新消息情绪叠加层：posture = clamp(0.5 + 0.5·polarity, 0, 1)
  //   polarity=+1(全面利好) → posture=1 满仓；polarity=0(中性) → 0.5 半仓；
  //   polarity=−1(全面利空) → 0 不建仓。仅在「建仓」时缩放仓位，平仓不受影响。
  //   严格时序：items 时间线存在时逐 bar 只用已知新闻（newsOverlayPostureAt）；
  //   否则退化为旧口径（自 since 起常数 posture）。
  const newsOverlay = strategy.newsOverlay;
  const newsAware = !!newsOverlay;
  const newsSince = newsOverlay?.since ?? overlayFirstDate(newsOverlay);
  const newsPosture = newsOverlay
    ? newsOverlayPostureAt(newsOverlay, data[data.length - 1]?.date ?? '')
    : 1;
  // 组合 alpha 信号叠加层（量价因子研究方向 → 可交易 overlay）：姿态为常数（全周期方向性结论），
  // posture = clamp(0.5 + 0.5·alpha, 0, 1)。与新闻姿态取较小值（AND 语义）：任一信号看空即压制仓位，
  // 不互相叠加放大。仅在「建仓」时缩放，平仓不受影响。
  const factorOverlay = strategy.factorOverlay;
  const factorAware = !!factorOverlay;
  const factorDirection = factorOverlay?.direction;
  const factorPosture = factorOverlay
    ? factorOverlayPostureAt(factorOverlay, data[data.length - 1]?.date ?? '')
    : 1;
  const postureAt = (barDate: string) =>
    Math.min(
      newsOverlayPostureAtOpen(newsOverlay, barDate),
      factorOverlayPostureAt(factorOverlay, barDate),
    );

  const executionDelayBars = resolveExecutionDelayBars(engineOptions?.executionDelayBars);
  const isSt = engineOptions?.isSt ?? strategy.isSt ?? false;

  let cash = initialCapital;
  let position = 0; // 持仓股数
  const trades: Trade[] = [];
  const equityCurve: { date: string; value: number }[] = [];
  // M6：分析层用全精度权益序列（不预 round），展示层 equityCurve 才保留 2 位百分比。
  // 预 round（2 位百分比）再差分算日收益，会把 ~1e-4 量级的舍入误差在低波动策略上
  // 放大成夏普/索提诺的可观偏差；存储结构（BacktestResult.equityCurve）保持展示口径不变。
  const equityCurveRaw: { date: string; value: number }[] = [];

  // 预计算收盘价前缀和，使 MA 查询从 O(period) 降为 O(1)，消除逐 bar 重复求和
  const prefixSum = new Float64Array(data.length + 1);
  for (let i = 0; i < data.length; i++) {
    prefixSum[i + 1] = prefixSum[i] + data[i].close;
  }
  // MA(index, period) = 区间 [index-period+1, index] 收盘价均值；越界返回 NaN
  const maAt = (index: number, period: number): number => {
    if (index < period - 1) return NaN;
    return (prefixSum[index + 1] - prefixSum[index - period + 1]) / period;
  };

  // 根据策略类型生成信号；成交采用「T+1 信号延迟」语义（backtrader Market 单/qlib shift=1）：
  //   信号在 bar i 收盘后生成 → 于 bar i+1 **开盘价**成交——收盘价仅用于决策，成交价取自
  //   下一根 bar 的 open，杜绝「收盘决策 + 同收盘价即时成交」这一现实中不可实现的口径。
  //   数据末 bar 生成的信号无法成交（无下一根），与真实世界一致地丢弃。
  // engineOptions.executionDelayBars > 0 时信号再顺延 N 根 bar：pendingDelay 记录到期前还需
  // 等待的 bar 数，每个未成交 bar 末尾减 1，减到 0 才进入撮合（默认 0，行为与历史一致）。
  let pending: 'buy' | 'sell' | null = null;
  let pendingDelay = 0;

  for (let i = 0; i < data.length; i++) {
    const bar = data[i];

    // 额外执行延迟：未到期的信号本 bar 只倒数、不撮合（到期后与普通信号同口径处理）
    const due = pending !== null && pendingDelay === 0;

    // 1. 先执行上一 bar 生成的信号（本 bar 开盘价成交）。
    //    停牌 bar（volume=0）无法撮合：信号顺延到下一根有成交的 bar（市场单语义），
    //    避免停牌日照常按 open 成交、系统性高估可成交性
    //    涨跌停可成交性（与 paperTrading 的涨跌停拒单同一套规则，limitPctForCode
    //    按板块区分幅度）：涨停 open 拒买、跌停 open 拒卖。停牌解决的是"无报价"，
    //    涨跌停解决的是"有报价但买不到/卖不出"——涨停开盘照常买入会系统性高估
    //    动量类策略的可成交性。无法成交的信号按市价单当日失效处理（丢弃并告警），
    //    与模拟盘的"拒单"语义一致；上一 bar 的 close 即本 bar 的前收盘价。
    const prevClose = i > 0 ? data[i - 1].close : undefined;
    const limits =
      prevClose !== undefined
        ? computeAShareLimitPrices(prevClose, strategy.stockCode ?? '', { isSt })
        : undefined;
    const limitUp = limits?.limitUpPrice;
    const limitDown = limits?.limitDownPrice;
    const tradable = bar.volume > 0;
    const buyRejected =
      due &&
      tradable &&
      pending === 'buy' &&
      position === 0 &&
      limitUp !== undefined &&
      bar.open >= limitUp - 1e-9;
    const sellRejected =
      due &&
      tradable &&
      pending === 'sell' &&
      position > 0 &&
      limitDown !== undefined &&
      bar.open <= limitDown + 1e-9;
    if (buyRejected) {
      logger.warn('涨停开盘拒买，信号失效', {
        date: bar.date,
        stockCode: strategy.stockCode,
        open: bar.open,
        limitUp,
      });
      pending = null;
    } else if (sellRejected) {
      logger.warn('跌停开盘拒卖，信号失效', {
        date: bar.date,
        stockCode: strategy.stockCode,
        open: bar.open,
        limitDown,
      });
      pending = null;
    } else if (tradable && due && pending === 'buy' && position === 0) {
      // 本 bar 的新闻姿态：严格时序（仅开盘前已知的新闻加权）或旧口径（since 起常数），无叠加时为 1
      const posture = postureAt(bar.date);
      if (posture > 0) {
        const price = bar.open * (1 + costModel.slippage);
        // 按新闻姿态缩放可用资金（强空新闻 posture→0 时不建仓）
        const deployable = cash * posture;
        // H1：买入股数预算必须预扣冲击成本上界。冲击金额上界 = impactCost × 成交额
        // （参与率 100% 封顶，见 marketImpactCost），最高可达成交额 10%（qlib 推荐 0.1），
        // 远超整手取整的余量——旧口径分母只含 openRate，落账却扣 total + impact，
        // 低流动性 bar 会击穿现金（实证：20000 资金买 1900 股 → cash = -1136）。
        // A股100股整数倍；分母 = 价格 × (1 + openRate + 冲击上限率)，minCost 仍忽略
        // （由落账前复核兜底）。impactCost 缺省的 simple 模型分母不变，行为与历史一致。
        const impactCapRate = costModel.impactCost ?? 0;
        const transferFeeRate = Math.max(0, costModel.transferFeeRate ?? 0);
        let shares =
          Math.floor(
            deployable / (price * (1 + costModel.openRate + transferFeeRate + impactCapRate)) / 100,
          ) * 100;
        // H1 落账前复核：预算估算忽略 minCost（最低佣金），小额单笔费用占比可能超费率；
        // total + impact > cash 时按可用现金比例降档股数（整手约束保留）重试。
        // 比例降档严格递减（100 的倍数），循环必然终止；降档后不足一手则跳过本次买入。
        let downgradedFrom = 0;
        let executed = false;
        while (shares >= 100) {
          const { total, fee } = buyCost(costModel, shares, price);
          // 二次方市场冲击成本（qlib Exchange）：impactCost × 参与率² × 成交额
          // （bar.volume 单位为手，×100 换算为股，与 shares 同单位）
          const impact = marketImpactCost(costModel, shares * price, bar.volume * 100, shares);
          if (total + impact <= cash) {
            cash -= total + impact;
            position = shares;
            trades.push({
              date: bar.date,
              type: 'buy',
              price: Math.round(price * 100) / 100,
              shares,
              commission: Math.round((fee + impact) * 100) / 100,
              reason:
                getSignalReason(strategy, 'buy') +
                (newsAware
                  ? `（新闻姿态${(newsOverlayPostureAtOpen(newsOverlay, bar.date) * 100).toFixed(0)}%）`
                  : '') +
                (factorAware
                  ? `（因子姿态${(factorOverlayPostureAt(factorOverlay, bar.date) * 100).toFixed(0)}%）`
                  : '') +
                (downgradedFrom > 0 ? `（冲击成本预算降档：${downgradedFrom}→${shares}股）` : ''),
            });
            executed = true;
            break;
          }
          downgradedFrom = shares;
          const scale = cash / (total + impact); // < 1，保证 shares 严格递减
          shares = Math.floor((shares * scale) / 100) * 100;
        }
        if (!executed && downgradedFrom > 0) {
          // 降档后仍不足一手：现金连 100 股的「含冲击成本」支出都覆盖不了，放弃本次买入。
          // 不产成交记录（tradeCount 语义为成交数），以 warn 告警留痕便于审计。
          logger.warn('买入预算复核不足一手，跳过买入', {
            date: bar.date,
            stockCode: strategy.stockCode,
            cash,
            price,
            downgradedFrom,
          });
        }
      }
      pending = null;
    } else if (tradable && due && pending === 'sell' && position > 0) {
      const price = bar.open * (1 - costModel.slippage);
      const { proceeds, fee } = sellProceeds(costModel, position, price);
      const impact = marketImpactCost(costModel, position * price, bar.volume * 100, position);
      cash += proceeds - impact;
      trades.push({
        date: bar.date,
        type: 'sell',
        price: Math.round(price * 100) / 100,
        shares: position,
        commission: Math.round((fee + impact) * 100) / 100,
        reason: getSignalReason(strategy, 'sell'),
      });
      position = 0;
      pending = null;
    } else if (pendingDelay > 0) {
      // 本 bar 未撮合且信号仍在延迟等待中：倒数一根（停牌顺延的到期信号 pendingDelay 已为 0，不受影响）
      pendingDelay -= 1;
    }

    // 2. 用本 bar 数据生成新信号（下一 bar 开盘成交；executionDelayBars > 0 时再顺延 N 根）
    //    同方向的信号已在等待时不重置到期时间：动量/均值回归在条件持续时会逐 bar 重复触发，
    //    若每次都重置延迟，成交会被一再推迟到条件不再成立之后，违背「首个信号 T 日收盘生成」的定义。
    const signal = generateSignal(data, i, strategy, maAt);
    if (signal === 'buy' && position === 0) {
      if (pending !== 'buy') {
        pending = 'buy';
        pendingDelay = executionDelayBars;
      }
    } else if (signal === 'sell' && position > 0) {
      if (pending !== 'sell') {
        pending = 'sell';
        pendingDelay = executionDelayBars;
      }
    }

    // 3. 记录权益（M6：分析层全精度、展示层 2 位百分比，见 equityCurveRaw 声明处注释）
    const equity = cash + position * bar.close;
    equityCurveRaw.push({ date: bar.date, value: (equity / initialCapital) * 100 });
    equityCurve.push({
      date: bar.date,
      value: Math.round((equity / initialCapital) * 10000) / 100,
    });
  }

  // 绩效指标：由可插拔分析器集合计算（backtrader Analyzer 模式），
  // 新增指标只需追加分析器，无需改动引擎
  const stats = computePerformance({
    equityCurve: equityCurveRaw,
    trades,
    // M4：胜率费率与 CostModel 联动。口径：trades.price 是含滑点成交价
    // （open × (1±slippage)），滑点已体现在价差里，此处仅传佣金/税费率，
    // 去除旧常量 0.001（佣金+滑点）对已含滑点价格的二次计费；
    // 买卖双边费率不同（卖出含印花税）时取双边均值。
    costRate:
      (costModel.openRate + costModel.closeRate) / 2 + Math.max(0, costModel.transferFeeRate ?? 0),
  } satisfies AnalyzerContext);
  const round = (v: number) => Math.round(v * 100) / 100;
  // QuantStats 诊断报告基于全精度 equityCurveRaw 计算，避免 2 位展示舍入放大波动与尾部偏差
  const tearsheet = computeBacktestTearsheet(equityCurveRaw, trades);

  return {
    totalReturn: round(stats.totalReturn),
    annualizedReturn: round(stats.annualizedReturn),
    sharpeRatio: round(stats.sharpeRatio),
    sortinoRatio: round(stats.sortinoRatio),
    maxDrawdown: round(stats.maxDrawdown),
    winRate: round(stats.winRate),
    tradeCount: stats.tradeCount,
    profitFactor: round(stats.profitFactor),
    equityCurve,
    trades,
    benchmark: getBenchmarkCurve(data),
    tearsheet,
    newsAware,
    newsPosture,
    ...(newsSince ? { newsSince } : {}),
    factorAware,
    ...(factorAware ? { factorPosture, ...(factorDirection ? { factorDirection } : {}) } : {}),
  };
}

/**
 * 生成交易信号
 * 严格按时间顺序，只使用 i 及之前的数据
 */
function generateSignal(
  data: OHLCVData[],
  index: number,
  strategy: StrategyConfig,
  maAt: (i: number, p: number) => number,
): 'buy' | 'sell' | 'hold' {
  switch (strategy.type) {
    case 'ma_cross':
      return maCrossSignal(data, index, strategy.params, maAt);
    case 'momentum':
      return momentumSignal(data, index, strategy.params);
    case 'mean_reversion':
      return meanReversionSignal(data, index, strategy.params, maAt);
    default:
      return 'hold';
  }
}

// 均线交叉信号
function maCrossSignal(
  data: OHLCVData[],
  index: number,
  params: Record<string, number>,
  maAt: (i: number, p: number) => number,
): 'buy' | 'sell' | 'hold' {
  // 显式传 0（如 buyThreshold=0 表示动量>0 即买）必须生效，不能用 || 吞成默认值（对齐 commission 的 ?? 先例）
  const shortPeriod = params.shortPeriod ?? 5;
  const longPeriod = params.longPeriod ?? 20;

  if (index < longPeriod) return 'hold';

  const shortMA = maAt(index, shortPeriod);
  const longMA = maAt(index, longPeriod);
  const prevShortMA = maAt(index - 1, shortPeriod);
  const prevLongMA = maAt(index - 1, longPeriod);

  // 金叉买入
  if (prevShortMA <= prevLongMA && shortMA > longMA) return 'buy';
  // 死叉卖出
  if (prevShortMA >= prevLongMA && shortMA < longMA) return 'sell';

  return 'hold';
}

// 动量信号
function momentumSignal(
  data: OHLCVData[],
  index: number,
  params: Record<string, number>,
): 'buy' | 'sell' | 'hold' {
  // 显式传 0（如 buyThreshold=0 表示动量>0 即买）必须生效，不能用 || 吞成默认值（对齐 commission 的 ?? 先例）
  const lookback = params.lookback ?? 20;
  const buyThreshold = (params.buyThreshold ?? 5) / 100;
  const sellThreshold = (params.sellThreshold ?? -3) / 100;

  if (index < lookback) return 'hold';

  const momentum =
    (data[index].close - data[index - lookback].close) / data[index - lookback].close;

  if (momentum > buyThreshold) return 'buy';
  if (momentum < sellThreshold) return 'sell';

  return 'hold';
}

// 均值回归信号
function meanReversionSignal(
  data: OHLCVData[],
  index: number,
  params: Record<string, number>,
  maAt: (i: number, p: number) => number,
): 'buy' | 'sell' | 'hold' {
  // 显式传 0（如 sellDeviation=0 表示偏离均线即卖）必须生效，不能用 || 吞成默认值（对齐 commission 的 ?? 先例）
  const maPeriod = params.maPeriod ?? 20;
  const buyDev = (params.buyDeviation ?? -3) / 100;
  const sellDev = (params.sellDeviation ?? 3) / 100;

  if (index < maPeriod) return 'hold';

  const ma = maAt(index, maPeriod);
  const deviation = (data[index].close - ma) / ma;

  if (deviation < buyDev) return 'buy'; // 价格低于均线过多，买入
  if (deviation > sellDev) return 'sell'; // 价格高于均线过多，卖出

  return 'hold';
}

// 获取信号原因描述
function getSignalReason(strategy: StrategyConfig, signal: 'buy' | 'sell'): string {
  switch (strategy.type) {
    case 'ma_cross':
      return signal === 'buy' ? '短期均线上穿长期均线（金叉）' : '短期均线下穿长期均线（死叉）';
    case 'momentum':
      return signal === 'buy' ? '动量超过买入阈值' : '动量跌破卖出阈值';
    case 'mean_reversion':
      return signal === 'buy' ? '价格偏离均线下方超过阈值' : '价格偏离均线上方超过阈值';
    default:
      return '自定义信号';
  }
}
