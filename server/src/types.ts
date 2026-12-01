// 股票基本信息
export interface StockInfo {
  code: string;
  name: string;
  industry: string;
  market: string;
  listingDate: string;
  description: string;
}

// 最新消息情绪信号（来自 quant/newsSignal）
import type { NewsItem, NewsSignal } from './quant/newsSignal.js';
export type { NewsItem, NewsSignal };

// 机构一致预期快照（来自 quant/consensusProvider；快照口径，不做回测因子）
import type { ConsensusSnapshot } from './quant/consensusProvider.js';
export type { ConsensusSnapshot };

// 数据质量标记
export interface DataQualityFlags {
  estimatedFields: string[]; // 估算字段列表
  missingFields: string[]; // 缺失字段列表
}

// 财务数据（多年）
export interface FinancialData {
  years: string[];
  revenue: number[];
  netProfit: number[];
  grossMargin: number[];
  netMargin: number[];
  roe: number[];
  operatingCashFlow: number[];
  eps: number[];
  totalAssets: number[];
  totalLiabilities: number[];
  equity: number[];
  accountsReceivable: number[];
  inventory: number[];
  goodwill: number[];
  debtRatio: number[];
  capEx?: number[]; // 资本支出（亿元），可选字段
  dataQuality?: DataQualityFlags; // 数据质量标记
}

// 估值数据
export interface ValuationData {
  currentPrice: number;
  pe: number;
  pb: number;
  ps: number;
  marketCap: number;
  /**
   * 估值数据口径来源：datacenter（收盘价）/ push2（实时价）。
   * 主备源价格口径不同（收盘 vs 实时），降级时必须可辨识，供报告层披露，
   * 而不是静默混用两种口径。
   */
  source?: 'datacenter' | 'push2';
  /**
   * true = PE 因亏损（PE_TTM 为负）或缺失而不可用，此时 pe 为 0 占位。
   * 负 PE 没有估值含义（通威 PE=-5.3 不代表「历史最低估」），
   * 消费方必须跳过估值分位/估值水平判定，改走「亏损/不可用」披露语义。
   */
  peUnavailable?: boolean;
  historicalPE: { year: string; pe: number; isEstimated?: boolean }[];
  peerComparison: {
    name: string;
    code: string;
    pe: number;
    pb: number;
    /**
     * 同业 ROE：上游估值接口不提供该字段，无数据时为 null（而非硬编码 0——
     * 0 会被评分/展示层当成「真实 ROE 为 0」参与统计）。
     */
    roe: number | null;
    marketCap: number;
    /** true = 该同业亏损（PE 为负被置 0），展示层应披露「亏损」而非 PE 0 */
    peUnavailable?: boolean;
  }[];
}

// 数据来源
export interface DataSource {
  name: string;
  description: string;
  confidence: number;
  /** 覆盖范围：报告里哪些模块的数字来自该来源（溯源用） */
  coverage?: string;
}

// 个股完整数据集合（由 dataService.getData 组装，供分析流水线使用）
export interface StockDataSet {
  info: StockInfo;
  financial: FinancialData;
  valuation: ValuationData;
}

// 专家观点
export interface ExpertOpinion {
  expert: string;
  arguments: {
    text: string;
    confidence: number;
    type: 'support' | 'oppose';
    evidenceType: 'fact' | 'inference' | 'hypothesis' | 'assumption';
  }[];
  overallSentiment: 'bullish' | 'neutral' | 'bearish';
  confidence: number;
  keyPoints: string[];
  /**
   * 内部标记（下划线前缀 = 不参与对外报告字段契约，与 prompts.ts 的 `_incomplete` 同风格）：
   * LLM 返回缺失 support/oppose 之一时置 true，表示该观点结构不完整。
   */
  _incomplete?: boolean;
  /**
   * 内部标记：本条观点**不是 LLM 研判**，而是 LLM 不可用/失败时由本地规则引擎生成的降级产物。
   * 报告层据此如实披露"哪些结论出自规则引擎"，避免把规则结论当成专家研判呈现。
   */
  _degraded?: boolean;
  /** 降级原因（仅当 `_degraded === true` 时有意义）：未配置 LLM / 闸门排队超时（429 语义）/ 其它 LLM 错误 */
  _degradeReason?: ExpertDegradeReason;
}

/**
 * 专家结论的来源降级原因：
 *  - `llm_unavailable`：未配置 LLM（`isLLMAvailable()` 为 false）；
 *  - `queue_timeout`：并发闸门排队超时（`QueueTimeoutError`，语义是 429「系统繁忙」）；
 *  - `llm_error`：其它 LLM 调用错误（上游 5xx、超时、返回结构不合法等）。
 */
export type ExpertDegradeReason = 'llm_unavailable' | 'queue_timeout' | 'llm_error';

/**
 * 评级命中率统计（决策-结果闭环）。
 * accuracyPct 在样本量不足时为 null，避免小样本噪声被误读为真实准确率。
 */
export interface RatingAccuracy {
  /** 已评估样本数 */
  sampleCount: number;
  /** 参与命中判定的样本数（排除中性评级） */
  judgedCount: number;
  /** 命中数 */
  hitCount: number;
  /** 命中率（%）；样本不足时为 null */
  accuracyPct: number | null;
  /** 平均区间收益（%） */
  avgReturnPct: number | null;
  /** 已记录但未到期（<20 天）的样本数：供前端展示「统计积累中」 */
  pendingCount?: number;
}

// 争议点
export interface ControversyPoint {
  topic: string;
  bullishView: string;
  bearishView: string;
  arbitration: string;
  confidence: number;
  /** 反转触发条件：若该具体指标或事件发生，将推翻当前仲裁结论 */
  flipCondition?: string;
}

// 评分详情
export interface ScoreDetail {
  profit_quality: number;
  growth: number;
  valuation: number;
  industry_boom: number;
  risk_deduction: number;
}

// 图表配置
export interface ChartConfig {
  type: string;
  title: string;
  config: Record<string, unknown>;
}

// 行情历史（日K线，用于前端走势图渲染）
export interface PriceHistoryPoint {
  date: string; // YYYY-MM-DD
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number; // 手（东财原始量纲）
  isSimulated?: boolean; // 取数失败降级为模拟数据时为 true
}

// 情景分析结果
export interface ScenarioResult {
  name: '乐观' | '中性' | '悲观';
  probability: number; // 0-1
  keyAssumptions: string[];
  targetPriceRange: { low: number; high: number };
  supportingArguments: { expert: string; text: string; confidence: number }[];
  preconditions: string[]; // 前置条件
}

// 量化策略推荐
export interface StrategyRecommendation {
  strategyType: string; // '均线交叉' | '动量策略' | '均值回归'
  sharpeRatio: number;
  maxDrawdown: number;
  winRate: number;
  totalReturn: number;
  applicableMarket: string; // 适用行情描述
  fatalWeakness: string; // 致命弱点
  backtestWarning: string; // 回测风险提醒
  newsAware?: {
    // 含最新消息情绪叠加层的回测对比
    totalReturn: number;
    sharpeRatio: number;
    maxDrawdown: number;
    winRate: number;
    posture: number;
  };
}

// 行业轮动信号（来自 quant/sectorRotation，附行业 beta 曝光参考）
export interface SectorRotationSignal {
  sector: string;
  compositeScore: number;
  rank: number;
  recommendation: 'overweight' | 'neutral' | 'underweight';
  prosperity: number;
  trend: number;
  crowding: number;
  /** 行业 beta（杠杆代理估算，非回归结果，仅供 beta 曝光参考） */
  industryBeta: number;
  summary: string;
  date: string;
}

// 自选股批量"含最新消息回测"结果行
export interface WatchlistNewsBacktestRow {
  code: string;
  name: string | null;
  /** 最新消息情绪信号（无新闻为 null） */
  newsSentiment: NewsSignal | null;
  /** 3 种策略的推荐（含 newsAware 对比，仅当有新闻时存在） */
  strategyList: StrategyRecommendation[];
  /** 按夏普排序取最优策略的摘要（便于表格直接展示） */
  bestStrategy?: {
    strategyType: string;
    totalReturn: number;
    sharpeRatio: number;
    maxDrawdown: number;
    winRate: number;
    newsAware?: StrategyRecommendation['newsAware'];
  };
  /** 该只是否使用了模拟 K 线（网络不可达时的降级） */
  simulatedKline: boolean;
  /** 处理该只时的错误信息（如取数失败） */
  error?: string;
}

// 自选股批量"含最新消息回测"总报告
export interface WatchlistNewsBacktestReport {
  generatedAt: string;
  /** 参与回测的代码数 */
  count: number;
  /** 其中命中最新消息的代码数 */
  withNewsCount: number;
  results: WatchlistNewsBacktestRow[];
}

// 完整分析结果
export interface AnalysisResult {
  /** 报告生成时间（ISO 字符串）：报告与导出文件的时间锚点 */
  generatedAt?: string;
  /** 行情数据截止日（YYYY-MM-DD，最后一根 K 线）；无行情数据时缺省 */
  dataAsOf?: string;
  stock_pool: {
    stock_code: string;
    stock_name: string;
    industry: string;
    core_summary: string;
    total_score: number;
    rating: string;
    score_detail: ScoreDetail;
    strengths: string[];
    risk_list: string[];
    controversy_points: ControversyPoint[];
    finance_metrics: FinancialData;
    valuation: ValuationData;
    valuation_level: string;
    expert_opinions: ExpertOpinion[];
    reflection_notes: string[];
    chart_list: ChartConfig[];
    follow_up_indicators: string[];
    scenarios?: ScenarioResult[];
    strategyList?: StrategyRecommendation[];
    newsSentiment?: NewsSignal; // 最新消息情绪信号
    /** 机构一致预期快照（可选；盈利预测/评级分布/北向持股，当前快照口径） */
    consensus?: ConsensusSnapshot;
    /** 最近公告语境（可选；标题一览 + 最新一篇正文摘录，原文口径不做改写） */
    announcement_brief?: string;
    /** 知识图谱增强上下文（可选；由 analysisPipeline 从个股与同业可比数据构建） */
    knowledgeGraphContext?: string;
    /** 行业轮动信号（可选；股票有行业归属时附加） */
    sectorRotation?: SectorRotationSignal;
    /** 风险归因（可选；风格因子暴露 + 系统/特异风险分解，借鉴 GS Quant RiskModel 轻量版） */
    riskAttribution?: {
      exposures: {
        size: number;
        value: number;
        momentum: number;
        profitability: number;
        leverage: number;
      };
      decomposition: {
        systematicVol: number;
        specificVol: number;
        totalVol: number;
        explainedRatio: number;
      };
    };
    /** MCP 外部工具上下文（可选；仅配置 MCP_SERVER_URL 时附加） */
    mcpContext?: { serverUrl: string; toolCount: number; tools: string[] };
    /**
     * 与上次分析的对比（可选；记忆反思闭环：该股票存在历史分析时附加，
     * 展示评级/评分随时间的演化——借鉴 TradingAgents 记忆-反思机制）
     */
    vs_previous?: {
      previous_date: string;
      previous_rating: string;
      previous_score: number;
      score_delta: number;
      rating_changed: boolean;
    };
    /** 行情历史（日K线，用于走势图渲染；取数失败时为模拟数据，isSimulated=true） */
    priceHistory?: PriceHistoryPoint[];
    /**
     * 本次降级的专家名单（可选；单个专家研判失败时记入，无降级时不出现）。
     * 借鉴 TradingAgents 的节点级 crash-safety：单专家失败不再拖垮整次分析，
     * 但需如实披露实际参与研判的专家数量，避免读者按满员研判理解置信度。
     */
    degraded_experts?: string[];
    /**
     * 评级事后校准（可选；决策-结果闭环：该股与全样本的历史评级命中率）。
     * 借鉴 TradingAgents 的 decision log——从"观点如何漂移"推进到"观点是否兑现"。
     */
    rating_accuracy?: {
      stock: RatingAccuracy;
      overall: RatingAccuracy;
    };
  }[];
  data_sources: DataSource[];
  research_confidence: string;
  limitation_explain: string;
}
