// 策略配置
export interface StrategyConfig {
  name: string;
  type: 'ma_cross' | 'momentum' | 'mean_reversion' | 'custom';
  stockCode: string;
  params: Record<string, number>;
  startDate: string;
  endDate: string;
  initialCapital?: number;
  commission?: number;
  slippage?: number;
  /** 交易成本模型（可选）：'a_share' = A 股真实费率（佣金万2.5双边 + 印花税万5卖出单边 + 最低佣金5元） */
  costModel?: 'a_share';
}

// 最新消息单条
export interface NewsItem {
  id: string;
  title: string;
  summary?: string;
  publishedAt: string;
  source?: string;
  polarity?: number;
}

// 最新消息情绪信号
export interface NewsSignal {
  polarity: number;
  sentimentZ: number;
  bullishRatio: number;
  newsCount: number;
  freshness: number;
  weightedImpact: number;
  items: NewsItem[];
  hasNews: boolean;
}

// 回测诊断报告（QuantStats-Grade Tearsheet）
export interface TearsheetRatios {
  calmarRatio: number;
  recoveryFactor: number;
  cvar95: number;
  tailRatio: number;
  omegaRatio: number;
  maxDrawdownDays: number;
  annualizedVolatility: number;
}

export interface MonthlyReturnRow {
  year: number;
  months: (number | null)[];
  ytd: number;
}

export interface DrawdownEpisode {
  start: string;
  trough: string;
  recovery: string | null;
  depthPct: number;
  durationDays: number;
}

export interface MonteCarloRobustness {
  iterations: number;
  blockSize: number;
  seed: number;
  sampleDays: number;
  terminalReturn: {
    p5: number;
    p25: number;
    p50: number;
    p75: number;
    p95: number;
    mean: number;
  };
  maxDrawdown: {
    p5: number;
    p25: number;
    p50: number;
    p75: number;
    p95: number;
  };
  probPositive: number;
  probDrawdownOver20: number;
  probDrawdownOver30: number;
  robustnessGrade: 'A' | 'B' | 'C' | 'D' | 'F';
  gradeReasons: string[];
  summary: string;
}

export interface BacktestTearsheet {
  ratios: TearsheetRatios;
  underwater: { date: string; drawdownPct: number }[];
  rollingSharpe: { date: string; value: number }[];
  monthlyReturns: MonthlyReturnRow[];
  topDrawdowns: DrawdownEpisode[];
  monteCarlo?: MonteCarloRobustness;
}

// 回测结果
export interface BacktestResult {
  totalReturn: number;
  annualizedReturn: number;
  sharpeRatio: number;
  sortinoRatio?: number;
  maxDrawdown: number;
  winRate: number;
  tradeCount: number;
  profitFactor: number;
  equityCurve: { date: string; value: number }[];
  trades: {
    date: string;
    type: 'buy' | 'sell';
    price: number;
    shares: number;
    commission: number;
    reason: string;
  }[];
  benchmark: { date: string; value: number }[];
  tearsheet?: BacktestTearsheet;
  newsAware?: boolean;
  newsPosture?: number;
  /** 是否应用了组合 alpha 信号叠加层（量价因子研究方向性信号 → 仓位缩放） */
  factorAware?: boolean;
  /** 组合 alpha 姿态：posture = clamp(0.5 + 0.5·alpha, 0, 1)，用于仓位缩放 */
  factorPosture?: number;
  /** 组合 alpha 综合方向（up/down/neutral） */
  factorDirection?: 'up' | 'down' | 'neutral';
}

// 数据质量报告
export interface DataQualityReport {
  overallScore: number;
  totalRecords: number;
  missingDates: string[];
  outliers: { date: string; field: string; value: number; expected: string }[];
  duplicates: string[];
  issues: string[];
  suggestions: string[];
  dataRange: { start: string; end: string; tradingDays: number };
}

// 样本外 Walk-Forward 与 PSR/DSR 过拟合统计审计
export interface OverfitWalkForwardFold {
  index: number;
  train: {
    start: string;
    end: string;
    sharpeRatio: number;
    totalReturn: number;
    maxDrawdown: number;
  };
  test: {
    start: string;
    end: string;
    sharpeRatio: number;
    totalReturn: number;
    maxDrawdown: number;
  };
}

export interface OverfitAudit {
  psr: number | null;
  dsr: number | null;
  trials: number;
  walkForward?: {
    folds: OverfitWalkForwardFold[];
    avgTrainSharpe: number;
    avgTestSharpe: number;
    oosRatio: number;
    stable: boolean;
    insufficient: boolean;
  };
}

// 审计报告
export interface AuditReport {
  riskScore: number;
  futureFunctionRisk: 'low' | 'medium' | 'high';
  overfittingRisk: 'low' | 'medium' | 'high';
  survivorshipBias: 'low' | 'medium' | 'high';
  checks: {
    name: string;
    passed: boolean;
    detail: string;
    severity: 'info' | 'warning' | 'critical';
  }[];
  issues: string[];
  reliability: string;
  overfitAudit?: OverfitAudit;
}

// 优化报告
export interface OptimizationReport {
  performanceScore: number;
  suggestions: {
    category: string;
    title: string;
    detail: string;
    impact: 'high' | 'medium' | 'low';
  }[];
  parameterSensitivity: {
    param: string;
    currentValue: number;
    suggestedRange: { min: number; max: number; optimal: number };
    sensitivity: string;
  }[];
  riskMetrics: { var95: number; maxConsecutiveLoss: number; avgHoldingDays: number };
  iterationDirections: string[];
}

// 量价因子（A 股方向已校正）
export type PriceVolumeFactorName =
  | 'volatility_1m'
  | 'volatility_3m'
  | 'idiosyncratic_vol'
  | 'reversal_1m'
  | 'reversal_3m'
  | 'residual_momentum_6m'
  | 'momentum_12_1'
  | 'turnover_ratio_reversal'
  | 'amihud_illiquidity'
  | 'beta'
  | 'max_daily_return_1m';

export type FactorCategory =
  'volatility' | 'reversal' | 'momentum' | 'liquidity' | 'volume' | 'risk';

/** 单因子、单持有期的预测力（时间序列 IC） */
export interface FactorPredictabilityHorizon {
  /** Spearman 秩相关 IC ∈ [-1, 1] */
  ic: number;
  /** 经济方向 IC = ic × direction；>0 表示因子预期方向与真实收益一致 */
  effectiveIc: number;
  /** t 统计量 */
  tStat: number;
  /** Student t 双侧 p 值 */
  pValue: number;
  /** 跨因子 Holm 校正后的 p 值（significant 判据使用校正后值） */
  pAdj?: number;
  /** 重叠修正后的有效样本量 ≈ ceil(n / period) */
  nEff?: number;
  /** p < 0.05 视为统计显著 */
  significant: boolean;
  /** 有效样本数 */
  n: number;
}

export interface FactorPredictability {
  name: PriceVolumeFactorName;
  direction: 1 | -1;
  category: FactorCategory;
  /** 持有期（交易日）→ 预测力；样本不足时为 null */
  horizons: Record<number, FactorPredictabilityHorizon | null>;
  /** 是否有任一持有期达到统计显著 */
  hasSignal: boolean;
}

export interface PriceVolumeFactor {
  name: PriceVolumeFactorName;
  /** 当前快照值；数据不足时为 NaN（available=false） */
  value: number;
  /** +1 = 值越高预期收益越高；−1 = 值越低预期收益越高 */
  direction: 1 | -1;
  category: FactorCategory;
  /** 实证依据摘要 */
  evidence: string;
  /** 是否按 A 股实证做过方向翻转 */
  aShareAdjusted: boolean;
  /** 当前快照值是否可用（Number.isFinite） */
  available: boolean;
  /** 该因子对这只股票自身远期收益的时间序列预测力（21/63 交易日） */
  predictability?: FactorPredictability;
}

/** 组合方向 */
export type CompositeDirection = 'up' | 'down' | 'neutral';

/** 单因子对组合 alpha 的贡献（主导项） */
export interface CompositeContributor {
  name: PriceVolumeFactorName;
  /** 方向校正 IC（含符号） */
  effectiveIc: number;
  /** 置信度权重 = |tStat| */
  weight: number;
  /** 加权贡献 = w · effectiveIc */
  contribution: number;
}

/** 单持有期组合 alpha */
export interface CompositeAlphaHorizon {
  period: number;
  /** 组合方向性 alpha ∈ [-1, 1]，IC 置信度加权均值 */
  alpha: number;
  /** 综合方向：up / down / neutral */
  direction: CompositeDirection;
  /** 达到统计显著的因子数 */
  significantCount: number;
  /** 该持有期下有预测力的因子总数（非 null） */
  evaluableCount: number;
  /** 显著因子方向一致率 ∈ [0,1] */
  agreement: number;
  /** 主导贡献因子（最多 3 项） */
  topContributors: CompositeContributor[];
}

/** 跨持有期组合 alpha */
export interface CompositeAlpha {
  horizons: CompositeAlphaHorizon[];
  /** 任一持有期有显著信号 */
  hasSignal: boolean;
  /** 综合方向（跨持有期多数表决） */
  overallDirection: CompositeDirection;
  /** 综合 alpha 数值（各持有期 alpha 均值 ∈ [-1,1]），回测姿态缩放的卷积度 */
  overallAlpha: number;
}

/** 批量组合 alpha：单只结果（成功）或失败原因 */
export type CompositeAlphaBatchItem =
  | { stockCode: string; ok: true; result: CompositeAlphaResult }
  | { stockCode: string; ok: false; error: string };

/** 单只股票组合 alpha 完整结果（批量端点返回结构） */
export interface CompositeAlphaResult {
  stockCode: string;
  /** 识别出的市场（A / HK / US） */
  market: 'A' | 'HK' | 'US';
  /** 实际使用的基准指数 secid */
  benchmarkSecid: string;
  horizons: number[];
  compositeAlpha: CompositeAlpha;
  factorPredictability: FactorPredictability[];
  /** K 线条数 */
  bars: number;
  dataRange: { start: string; end: string };
  /** 市场基准收益是否成功获取（false 时 Beta 类因子未参与加权） */
  benchmarkAvailable: boolean;
}

/** 批量组合 alpha 结果 */
export interface CompositeAlphaBatchResult {
  /** 去重后的请求代码数 */
  requested: number;
  succeeded: number;
  failed: number;
  /** 按输入顺序（去重后）排列 */
  items: CompositeAlphaBatchItem[];
  startDate: string;
  endDate: string;
  horizons: number[];
}

// 完整报告
export interface QuantResearchReport {
  strategy: StrategyConfig;
  dataQuality: DataQualityReport;
  backtest: BacktestResult;
  backtestBaseline?: BacktestResult;
  newsSentiment?: NewsSignal;
  audit: AuditReport;
  optimization: OptimizationReport;
  summary: string;
  confidence: string;
  limitations: string;
  /** 量价因子快照值 + 时间序列预测力（IC/t/p/显著） */
  priceVolumeFactors?: PriceVolumeFactor[];
  /** 多因子加权组合 alpha（方向性信号 + 显著因子数 + 方向一致率） */
  compositeAlpha?: CompositeAlpha;
}

// 进度阶段
export type PipelineStage = 'fetch' | 'quality' | 'backtest' | 'audit';

export interface PipelineState {
  stage: PipelineStage;
  status: 'waiting' | 'running' | 'done';
  elapsed?: number;
}

// ============ IC 衰减视图 ============

/** IC 衰减网格（交易日），与服务端 IC_DECAY_HORIZONS 对齐 */
export const IC_DECAY_HORIZONS: number[] = [1, 5, 10, 21, 63];

// ============ 截面因子评估（行业 universe） ============

/** 单因子、单持有期的截面评估摘要（tear sheet 的展示子集） */
export interface CrossSectionPeriodReport {
  period: number;
  sampleSize: number;
  ic: { n: number; mean: number; ir: number; tStat: number; pValue: number; nwMaxLag?: number };
  oos: {
    isMeanIc: number;
    oosMeanIc: number;
    signAgree: boolean;
    isSignificant: boolean;
    oosSignificant: boolean;
    stable: boolean;
    isN: number;
    oosN: number;
  };
  quantile: {
    period: number;
    spread: number;
    monotonicity: number;
    rows: { quantile: number; count: number; meanReturn: number; stdReturn: number }[];
  };
  turnover: { byQuantile: Record<string, number>; rankAutocorrelation: number } | null;
  alphaBeta: { alpha: number; beta: number; r2: number } | null;
  longShortCumulative: number;
  verdict: { effective: boolean; reasons: string[] };
}

/** 截面结果中的单因子条目 */
export interface CrossSectionFactor {
  name: string;
  type: 'price_volume' | 'fundamental' | 'event' | 'pattern' | 'margin';
  /** 可选组合回测（portfolio 参数开启时）：按该因子交易的 PnL 视角 */
  portfolio?: {
    equityCurve: { date: string; value: number }[];
    benchmarkCurve: { date: string; value: number }[];
    totalReturn: number;
    annualizedReturn: number;
    sharpe: number;
    maxDrawdown: number;
    winRate: number;
    avgTurnover: number;
    periods: number;
    rebalances: {
      date: string;
      endDate: string;
      holdings: string[];
      turnover: number;
      grossReturn: number;
      costDrag: number;
      benchmarkReturn: number;
    }[];
  };
  report: {
    periods: number[];
    byPeriod: CrossSectionPeriodReport[];
    sampleSize: number;
    dropped: number;
    dropRatio: number;
    neutralized: boolean;
  };
}

/** 截面因子评估响应 */
export interface CrossSectionResult {
  universe: {
    source: 'codes' | 'board' | 'index';
    board?: string;
    /** index 源：指数名与成分快照调仓日（Baostock 历史成分，含其后退市证券） */
    index?: string;
    requestedDate?: string | null;
    updateDate?: string | null;
    requested: number;
    constituents?: { code: string; name: string }[];
    /** 幸存者偏差 / 成分口径声明（服务端按宇宙来源生成） */
    survivorshipNote?: string;
  };
  stocksIncluded: string[];
  stocksSkipped: { code: string; reason: string }[];
  horizons: number[];
  factors: CrossSectionFactor[];
}

/** 行业板块（universe 下拉用） */
export interface IndustryBoard {
  code: string;
  name: string;
}
