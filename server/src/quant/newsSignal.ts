/**
 * 新闻情绪信号（News Sentiment Signal）
 * ----------------------------------------------------------------------------
 * 把「最新消息」转化为可用于回测/预测的严谨情绪信号，是整个系统"根据最新消息
 * 进行回测"的基础数据层。
 *
 * 数学模型（全部文档化、确定性、可测）：
 *
 * 1) 单条新闻极性 polarity ∈ [−1, 1]
 *    - 若调用方已标注 polarity（来自情绪模型/专家/上游），直接使用；
 *    - 否则用词典法 lexiconPolarity(text) 确定性打分：预置看多/看空词库，
 *      每条命中词贡献 ±1，最终按命中次数归一化并夹紧到 [−1, 1]。
 *
 * 2) 截面聚合（含时效性加权）—— aggregateNewsSentiment
 *    - 时效权重 w_i = exp(−λ · ageDays_i)，λ = RECENCY_LAMBDA（半衰期 ≈ ln2/λ ≈ 5.8 天）；
 *    - 加权极性 p = Σ(w_i · polarity_i) / Σw_i ∈ [−1, 1]；无新闻 → 0；
 *    - 情绪 z 分：d = 0.5 + 0.5·p ∈ (0, 1)，z = logit(d) = ln(d/(1−d))，
 *      端点夹紧到 [Z_CLIP, 1−Z_CLIP] 避免 ±∞，与 factorAnalytics.desirabilityToZ 同构，
 *      可直接纳入因子组合 z；
 *    - 看多占比 bullishRatio = #{polarity_i > 0.1} / N ∈ [0, 1]；
 *    - 新鲜度 freshness = Σw_i / N ∈ (0, 1]（=1 表示全部为当日，越接近 0 越陈旧）；
 *    - 影响强度 weightedImpact = |p| · freshness ∈ [0, 1]（用于报告与排序）。
 *
 * 3) 实时抓取 fetchLatestNews(code, opts)：尽力而为（best-effort）
 *    - 依次尝试若干公开新闻/公告端点；任一网络或解析失败均被吞掉，返回 []（绝不抛错）；
 *    - 抓取到的原始新闻用 lexiconPolarity 自动打分；
 *    - 在受限/离线环境（如沙箱）下优雅降级为 []，模型本身与单测不依赖网络。
 *    - **例外：调用方取消（opts.signal 置位）不算「失败」**，原样上抛取消原因——
 *      否则批量作业取消后，每一只股票都会把取消吞成「没有新闻」继续跑完剩下的流程，
 *      客户端早已断开还在白烧上游（见 watchlistBacktest 的整批停车语义）。
 */

// LLM 语义抽取（可选增强）：LLM 可用时用语义打分替代硬编码词表，失败回退词典法
import { isLLMAvailable, chatJSON } from '../llm/index.js';

// 时效衰减系数（半衰期 ≈ ln2 / 0.12 ≈ 5.8 天）
const RECENCY_LAMBDA = 0.12;
// 情绪 z 分 logit 端点夹紧，避免 ±∞
const Z_CLIP = 0.001;

/** 看多（利好）词库：命中贡献 +1 */
const BULLISH_WORDS: string[] = [
  '利好',
  '超预期',
  '大幅增长',
  '高增长',
  '创新高',
  '新高',
  '突破',
  '中标',
  '签约',
  '订单',
  '扩产',
  '回购',
  '增持',
  '扭亏',
  '盈利',
  '大涨',
  '暴涨',
  '获批',
  '提价',
  '上调',
  '增资',
  '复苏',
  '放量',
  '拐点',
  '困境反转',
  '机构买入',
  '买入评级',
  '上调评级',
  '分红',
  '高分红',
  '超预期增长',
  '产能释放',
  '需求旺盛',
  '量价齐升',
];

/** 看空（利空）词库：命中贡献 −1 */
const BEARISH_WORDS: string[] = [
  '利空',
  '下滑',
  '亏损',
  '爆雷',
  '暴雷',
  '减持',
  '下调',
  '降级',
  '诉讼',
  '处罚',
  '退市',
  '跌停',
  '暴跌',
  '商誉减值',
  '警示',
  '立案',
  '冻结',
  '停产',
  '召回',
  '计提减值',
  '业绩变脸',
  '下调评级',
  '卖出评级',
  '机构卖出',
  '监管',
  '调查',
  '违规',
  '造假',
  '停产整顿',
  '需求疲软',
  '量价齐跌',
  '库存高企',
  '现金流紧张',
  '债务危机',
  '质押平仓',
];

/**
 * 新闻取数的取消选项。
 * signal 置位（批次中止 / 上层限时超时 / 客户端断开）时：不再打新端点，并在途请求立即
 * abort；取消不是「没有新闻」，因此以取消原因上抛而不降级为中性信号。
 */
export interface NewsFetchOptions {
  signal?: AbortSignal;
}

export interface NewsItem {
  id: string;
  title: string;
  summary?: string;
  /** 发布时间：ISO 日期或 datetime 字符串 */
  publishedAt: string;
  source?: string;
  /** 可选预标注极性 ∈ [−1, 1]；缺省由词典法推算 */
  polarity?: number;
  /** 可选相对权重（>0，默认 1；用于多渠道权威度与互动度加权聚合） */
  weight?: number;
}

export interface NewsSignal {
  /** 时效性加权极性 ∈ [−1, 1] */
  polarity: number;
  /** 情绪 z 分（与因子 z 同构，可直接进入因子组合） */
  sentimentZ: number;
  /** 看多占比 ∈ [0, 1] */
  bullishRatio: number;
  /** 新闻条数 */
  newsCount: number;
  /** 新鲜度 ∈ (0, 1]（=1 表示全部为当日新闻） */
  freshness: number;
  /** 影响强度 ∈ [0, 1] */
  weightedImpact: number;
  /** 按时效排序的原始新闻 */
  items: NewsItem[];
  /** 是否有可用新闻 */
  hasNews: boolean;
  /**
   * 分段情绪时间线（严格时序）：每条新闻的 {发布日, 确定性极性}。
   * 供回测 newsOverlay.items 使用——引擎对各 bar 只用发布日 ≤ bar 的条目，
   * 消除"聚合常数叠加"的前视偏差。空输入/无有效日期时不产出（字段缺省）。
   */
  timeline?: Array<{ publishedAt: string; polarity: number; weight?: number }>;
}

/**
 * 取新闻集合的最早发布日期（YYYY-MM-DD）。
 * 供回测 newsOverlay.since 使用：情绪姿态仅应用于该日期及之后的 bar，
 * 避免用「现在才知道的消息」改写历史交易（前视偏差）。
 */
export function earliestNewsDate(items: NewsItem[]): string | undefined {
  const dates = items
    .map((n) => (typeof n.publishedAt === 'string' ? n.publishedAt.slice(0, 10) : ''))
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
    .sort();
  return dates[0] || undefined;
}

/** 词典法：对单条文本给出确定性极性 ∈ [−1, 1] */
export function lexiconPolarity(text: string): number {
  if (!text) return 0;
  const t = text.toLowerCase();
  let score = 0;
  let hits = 0;
  for (const w of BULLISH_WORDS) {
    if (t.includes(w.toLowerCase())) {
      score += 1;
      hits += 1;
    }
  }
  for (const w of BEARISH_WORDS) {
    if (t.includes(w.toLowerCase())) {
      score -= 1;
      hits += 1;
    }
  }
  if (hits === 0) return 0;
  return Math.max(-1, Math.min(1, score / hits));
}

/** 单条新闻最终极性：优先使用预标注，否则词典法推算 */
export function scoreNewsItem(item: NewsItem): number {
  if (typeof item.polarity === 'number' && isFinite(item.polarity)) {
    return Math.max(-1, Math.min(1, item.polarity));
  }
  return lexiconPolarity(`${item.title} ${item.summary ?? ''}`);
}

/** 计算新闻发布至今的天数；解析失败视为 30 天前（低时效权重） */
function ageInDays(publishedAt: string, now: number): number {
  const ts = Date.parse(publishedAt);
  if (!isFinite(ts)) return 30;
  const days = (now - ts) / (24 * 60 * 60 * 1000);
  return days < 0 ? 0 : days; // 未来时间按当日计
}

/** logit 变换（端点夹紧，避免 ±∞） */
function logit(d: number): number {
  const x = Math.min(1 - Z_CLIP, Math.max(Z_CLIP, d));
  return Math.log(x / (1 - x));
}

export interface AggregateOptions {
  /** 覆盖时效衰减系数（默认 RECENCY_LAMBDA） */
  lambda?: number;
  /** 参考"现在"（默认 Date.now()），便于测试注入 */
  now?: number;
}

/**
 * 将一组新闻聚合为一个 NewsSignal。空输入返回中性信号（hasNews=false）。
 */
export function aggregateNewsSentiment(items: NewsItem[], opts: AggregateOptions = {}): NewsSignal {
  const lambda = opts.lambda ?? RECENCY_LAMBDA;
  const now = opts.now ?? Date.now();

  if (!items || items.length === 0) {
    return {
      polarity: 0,
      sentimentZ: 0,
      bullishRatio: 0,
      newsCount: 0,
      freshness: 0,
      weightedImpact: 0,
      items: [],
      hasNews: false,
    };
  }

  const scored = items.map((it) => ({
    item: it,
    p: scoreNewsItem(it),
    age: ageInDays(it.publishedAt, now),
  }));

  let sumW = 0;
  let sumWP = 0;
  let sumDecay = 0;
  let bullish = 0;
  for (const s of scored) {
    const decay = Math.exp(-lambda * s.age);
    const itemWeight =
      typeof s.item.weight === 'number' && Number.isFinite(s.item.weight) && s.item.weight > 0
        ? s.item.weight
        : 1;
    const w = decay * itemWeight;
    sumW += w;
    sumWP += w * s.p;
    sumDecay += decay;
    if (s.p > 0.1) bullish += 1;
  }

  const polarity = sumW > 0 ? sumWP / sumW : 0;
  const d = 0.5 + 0.5 * polarity; // ∈ (0,1)
  const sentimentZ = logit(d);
  const bullishRatio = bullish / scored.length;
  const freshness = sumDecay / scored.length; // ∈ (0,1]
  const weightedImpact = Math.min(1, Math.abs(polarity) * freshness);

  // 按时效升序排序（最新在前）
  const sorted = [...scored].sort((a, b) => a.age - b.age).map((s) => s.item);

  // 分段情绪时间线：仅保留可解析出 YYYY-MM-DD 发布日的条目（供引擎做严格时序叠加）。
  // weight 透传条目权重（渠道/互动等相对权重）：引擎按同一时间线加权，与聚合 polarity 口径一致；
  // 缺省/非法权重归一为 1，旧数据行为不变。
  const timeline = scored
    .map((s) => ({
      publishedAt: s.item.publishedAt,
      polarity: s.p,
      weight:
        typeof s.item.weight === 'number' && Number.isFinite(s.item.weight) && s.item.weight > 0
          ? s.item.weight
          : 1,
    }))
    .filter((pt) => /^\d{4}-\d{2}-\d{2}/.test(String(pt.publishedAt)))
    .map((pt) => ({
      publishedAt: String(pt.publishedAt).slice(0, 10),
      polarity: pt.polarity,
      weight: pt.weight,
    }));
  const timelineField = timeline.length > 0 ? { timeline } : {};

  return {
    polarity,
    sentimentZ,
    bullishRatio,
    newsCount: scored.length,
    freshness,
    weightedImpact,
    items: sorted,
    hasNews: true,
    ...timelineField,
  };
}

/**
 * 实时抓取最新新闻（尽力而为，绝不抛错）——**唯一例外是调用方取消**（见 NewsFetchOptions）。
 * 依次尝试若干公开端点，解析出 {title, summary, publishedAt, source} 后自动词典打分。
 * 任何网络/解析失败都被吞掉，返回 []（调用方应以 [] 表示"暂无可用的实时新闻"）。
 */
export async function fetchLatestNews(
  code: string,
  opts: NewsFetchOptions = {},
): Promise<NewsItem[]> {
  /**
   * 从上游 JSON 里取「对象数组」。
   *
   * 为什么要收窄而不是直接 `any`：东财的响应没有外部类型定义，用 any 的话
   * `n.title` 在上游字段改名后会**静默变成 undefined** —— 编译期毫无提示，
   * 运行时表现为「新闻标题全空」这种难查的问题。收窄后，字段访问必须先过
   * 类型检查，上游结构变化能在编译期暴露。
   */
  function asRows(json: unknown, a: string, b: string): Record<string, unknown>[] {
    if (typeof json !== 'object' || json === null) return [];
    const level1 = (json as Record<string, unknown>)[a];
    if (typeof level1 !== 'object' || level1 === null) return [];
    const rows = (level1 as Record<string, unknown>)[b];
    if (!Array.isArray(rows)) return [];
    return rows.filter((r): r is Record<string, unknown> => typeof r === 'object' && r !== null);
  }

  /** 从对象里按候选键名依次取字符串值（取不到返回空串） */
  function str(row: Record<string, unknown>, ...keys: string[]): string {
    for (const k of keys) {
      const v = row[k];
      if (typeof v === 'string' && v !== '') return v;
      if (typeof v === 'number') return String(v);
    }
    return '';
  }

  const outer = opts.signal;
  // 已取消：连第一个端点都不打（调用方可能已断开，这一趟注定是白烧配额）
  outer?.throwIfAborted();
  // 候选端点：个股公告/新闻（东方财富系）。沙箱仅放行部分子域，失败即降级。
  const secucode = code.startsWith('6') ? `${code}.SH` : `${code}.SZ`;
  const endpoints: { url: string; parse: (json: unknown) => NewsItem[] }[] = [
    {
      // 个股公告列表
      url: `https://np-anotice-stock.eastmoney.com/api/security/ann?sr=-1&page_size=10&page_index=1&stock_list=${secucode}`,
      // 上游 JSON 无外部类型定义，用 unknown + 收窄（而不是 any）：
      // any 会让 `n.title` 这类访问在字段改名后**静默返回 undefined**，
      // 编译期无任何提示；unknown 则强制先收窄，上游结构变化能被类型发现。
      parse: (json) =>
        asRows(json, 'data', 'list').map((n, i) => ({
          id: `ann-${i}`,
          title: str(n, 'title', 'notice_title'),
          summary: str(n, 'summary', 'content') || undefined,
          publishedAt: str(n, 'ei_time', 'notice_date', 'datetime') || new Date().toISOString(),
          source: '东方财富公告',
        })),
    },
    {
      // 个股新闻（datacenter 系，沙箱可能可用）
      url: `https://datacenter.eastmoney.com/securities/api/data/v1/get?reportName=RPT_WEB_TECHNIQUE&columns=ALL&filter=(SECUCODE%3D%22${secucode}%22)&pageSize=10`,
      parse: (json) =>
        [...asRows(json, 'data', 'list'), ...asRows(json, 'result', 'data')].map((n, i) => ({
          id: `news-${i}`,
          title: str(n, 'TITLE', 'title', 'content'),
          summary: str(n, 'SUMMARY', 'summary', 'ABSTRACT') || undefined,
          publishedAt: str(n, 'DATE', 'publishDate', 'notice_date') || new Date().toISOString(),
          source: '东方财富新闻',
        })),
    },
  ];

  for (const ep of endpoints) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 8000);
      try {
        // 端点自身 8s 预算与调用方取消合并：任一置位都断开连接
        const signal = outer ? AbortSignal.any([outer, ctrl.signal]) : ctrl.signal;
        const resp = await fetch(ep.url, {
          signal,
          headers: { 'User-Agent': 'Mozilla/5.0' },
        });
        if (!resp.ok) continue;
        const json = await resp.json();
        const list = ep.parse(json).filter((n) => n.title && n.title.length > 0);
        if (list.length > 0) return list;
      } finally {
        // 原先只在成功路径 clearTimeout：!resp.ok 走 continue 时定时器仍挂 8s 并触发一次
        // 无人关心的 abort（还拖住事件循环的最后一段）。放 finally 里对三条出口一致。
        clearTimeout(timer);
      }
    } catch {
      // 调用方取消不是「这个端点不可用」：立刻上抛，别把它吞成「无新闻」后继续跑完整个批量
      outer?.throwIfAborted();
      // 其余失败忽略：尝试下一个端点
    }
  }
  return [];
}

/**
 * 用语义理解给新闻打极性分（仅 LLM 可用时启用；否则返回 null，调用方回退词典法）。
 * 模型对每条新闻返回 polarity∈[−1,1] 与 impact∈[0,1]，写回 NewsItem.polarity，
 * 下游 aggregateNewsSentiment 会优先采用预标注极性，从而与词典法同构、可测。
 */
export async function scoreNewsWithLLM(
  items: NewsItem[],
  opts: NewsFetchOptions = {},
): Promise<NewsItem[] | null> {
  if (!isLLMAvailable() || items.length === 0) return null;
  try {
    const payload = items.map((it, i) => ({
      i,
      title: it.title,
      summary: it.summary ?? '',
      publishedAt: it.publishedAt,
    }));
    const raw = await chatJSON<{ scores?: { i: number; polarity: number; impact: number }[] }>(
      [
        {
          role: 'system',
          content:
            '你是金融新闻情绪分析器。对每条新闻给出极性 polarity(-1看空~1看多)与影响强度 impact(0~1)。只返回 JSON。',
        },
        {
          role: 'user',
          content: `请分析以下新闻，返回 {"scores":[{"i":序号,"polarity":数值,"impact":数值}]}。\n${JSON.stringify(payload)}`,
        },
      ],
      // signal 交给 LLM 客户端：排队中取消会立刻让出闸门配额、在途调用会真正断开连接
      { temperature: 0.2, maxTokens: 1200, timeout: 30000, signal: opts.signal },
    );

    if (!Array.isArray(raw.scores)) return null;
    const byIndex = new Map(raw.scores.map((s) => [s.i, s]));
    return items.map((it, i) => {
      const s = byIndex.get(i);
      if (!s) return it;
      const polarity = Math.max(-1, Math.min(1, Number(s.polarity) || 0));
      return { ...it, polarity };
    });
  } catch {
    // 调用方取消不算「LLM 打分失败」：回退词典法会带着已取消的语义继续算下去
    opts.signal?.throwIfAborted();
    return null; // 回退词典法
  }
}

/**
 * 便捷封装：抓取最新新闻并聚合为 NewsSignal。
 * LLM 可用时先用语义抽取增强极性，否则/失败时回退词典法。
 * 返回 { signal, source }；source 为 'live'（抓到新闻）或 'none'（无可用新闻）。
 * 调用方取消时（opts.signal 置位）上抛取消原因，不返回中性信号——见 NewsFetchOptions。
 */
export async function extractNewsSignal(
  code: string,
  opts: NewsFetchOptions = {},
): Promise<{ signal: NewsSignal; source: 'live' | 'none' }> {
  const items = await fetchLatestNews(code, opts);
  if (items.length === 0) {
    return { signal: aggregateNewsSentiment([]), source: 'none' };
  }
  let scored = items;
  if (isLLMAvailable()) {
    try {
      const enriched = await scoreNewsWithLLM(items, opts);
      if (enriched) scored = enriched;
    } catch {
      // 取消：上抛；其余失败回退词典法
      opts.signal?.throwIfAborted();
    }
  }
  const signal = aggregateNewsSentiment(scored);
  return { signal, source: signal.hasNews ? 'live' : 'none' };
}

export const NEWS_MODEL_CONSTANTS = {
  RECENCY_LAMBDA,
  Z_CLIP,
  HALF_LIFE_DAYS: Math.log(2) / RECENCY_LAMBDA,
} as const;
