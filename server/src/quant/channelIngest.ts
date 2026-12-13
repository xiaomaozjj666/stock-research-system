/**
 * 结构化外部金融渠道接入器（Structured External Finance Channel Ingestor）
 * ----------------------------------------------------------------------------
 * 跨仓库桥接层：承接 `web-crawler`（Agent-Reach 风格渠道适配器）及其他外部抓取器
 * 产出的标准化中文金融信息流（雪球 / A 股公告 / 机构研报 / 自定义渠道），经统一
 * 校验、去重、渠道权威度加权、互动度增益与时效衰减后，复用 `newsSignal.ts` 的
 * `lexiconPolarity` 与 `aggregateNewsSentiment`，输出可直接进入因子/回测/催化管线的
 * `ChannelSentimentSummary`。
 *
 * 共享跨仓库记录契约：
 *   {
 *     channel: 'xueqiu' | 'announcement' | 'research' | string,
 *     symbol: string,
 *     title: string,
 *     summary?: string,
 *     publishedAt: string,
 *     url?: string,
 *     author?: string,
 *     engagement?: { likes?: number, replies?: number, views?: number },
 *     rawSentiment?: number
 *   }
 *
 * 设计纪律：
 *   - 零外部依赖，纯函数，确定性（支持注入 now 时间戳便于回归测试）
 *   - 单条脏数据隔离记入 rejectedItems，不拖垮整批合法记录
 *   - URL 白名单仅接受 http/https，并剥离追踪参数做规范化去重
 */
import type { AnnouncementRow } from './announcementProvider.js';
import {
  aggregateNewsSentiment,
  earliestNewsDate,
  lexiconPolarity,
  NEWS_MODEL_CONSTANTS,
  type NewsItem,
  type NewsSignal,
} from './newsSignal.js';

export type KnownFinanceChannel = 'xueqiu' | 'announcement' | 'research';

export interface ChannelEngagement {
  likes?: number;
  replies?: number;
  views?: number;
}

/** 外部金融渠道原始记录（与 web-crawler Agent-Reach 渠道适配器同构） */
export interface ExternalChannelRecord {
  channel: KnownFinanceChannel | (string & {});
  symbol: string;
  title: string;
  summary?: string;
  publishedAt: string;
  url?: string;
  author?: string;
  engagement?: ChannelEngagement;
  rawSentiment?: number;
}

export interface ChannelIngestOptions {
  /** 可选标的过滤：仅保留归属该标的（归一化后）的记录 */
  symbol?: string;
  /** 参考当前时间戳（毫秒，默认 Date.now()），便于确定性测试 */
  now?: number;
  /** 覆盖各渠道基础权威权重（键为小写渠道名，值须为有限正数） */
  channelWeights?: Record<string, number>;
  /** 覆盖各渠道时效衰减系数 λ（日频指数衰减） */
  channelLambdas?: Record<string, number>;
}

export interface ChannelIngestRejected {
  index: number;
  reason: string;
}

export interface IngestedChannelItem {
  id: string;
  channel: string;
  symbol: string;
  title: string;
  summary?: string;
  publishedAt: string;
  url?: string;
  author?: string;
  engagement: {
    likes: number;
    replies: number;
    views: number;
  };
  polarity: number;
  sentimentSource: 'raw' | 'lexicon';
  channelWeight: number;
  engagementBoost: number;
  recencyWeight: number;
  effectiveWeight: number;
  ageDays: number;
}

export interface ChannelBreakdownItem {
  channel: string;
  count: number;
  weightShare: number;
  avgPolarity: number;
  weightedPolarity: number;
  avgFreshness: number;
  totalEngagement: {
    likes: number;
    replies: number;
    views: number;
  };
}

export interface ChannelSentimentSummary {
  /** 单一标的代码；批次涵盖多只标的或无有效记录时为 null */
  symbol: string | null;
  /** 批次覆盖的去重标的代码列表（字典序） */
  symbols: string[];
  received: number;
  accepted: number;
  deduplicated: number;
  rejected: number;
  rejectedItems: ChannelIngestRejected[];
  /** 渠道权威度 × 互动度 × 时效衰减加权后的综合极性 ∈ [-1, 1] */
  polarity: number;
  /** 情绪 z 分（与 newsSignal.aggregateNewsSentiment 同构） */
  sentimentZ: number;
  /** 看多条目占比 ∈ [0, 1] */
  bullishRatio: number;
  /** 平均新鲜度 ∈ [0, 1] */
  freshness: number;
  /** 影响强度 ∈ [0, 1] */
  weightedImpact: number;
  hasNews: boolean;
  /** 各渠道贡献明细（按 weightShare 降序） */
  channels: ChannelBreakdownItem[];
  /** 校验与去重后的标准化条目（按 effectiveWeight 降序） */
  items: IngestedChannelItem[];
  /** 经 aggregateNewsSentiment 聚合后的标准 NewsSignal（可直接喂入因子与回测管线） */
  newsSignal: NewsSignal;
  /** 严格时序叠加层（可直接赋给 StrategyConfig.newsOverlay；无有效记录时为 null） */
  newsOverlay: {
    polarity: number;
    since?: string;
    items?: Array<{ publishedAt: string; polarity: number }>;
  } | null;
}

/** 默认渠道权威权重：公告（法定披露） > 机构研报 > 雪球社区 > 其他未登记渠道 */
export const DEFAULT_CHANNEL_WEIGHTS: Readonly<Record<string, number>> = {
  announcement: 1.0,
  research: 0.85,
  xueqiu: 0.6,
};

const FALLBACK_CHANNEL_WEIGHT = 0.5;

/** 默认渠道时效衰减系数 λ（半衰期 = ln2 / λ）：公告持久度高于社区热帖 */
export const DEFAULT_CHANNEL_LAMBDAS: Readonly<Record<string, number>> = {
  announcement: 0.08, // 半衰期 ~8.7 天
  research: 0.1, // 半衰期 ~6.9 天
  xueqiu: 0.23, // 半衰期 ~3.0 天
};

/** 互动度增益封顶：避免单条高流量水帖淹没官方公告 */
const MAX_ENGAGEMENT_BOOST_BONUS = 0.6;

/** URL 去重时需要剥离的常见追踪查询参数 */
const TRACKING_QUERY_PARAMS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'spm',
  'from',
]);

function round4(v: number): number {
  if (!Number.isFinite(v)) return 0;
  const r = Math.round(v * 10000) / 10000;
  return Object.is(r, -0) ? 0 : r;
}

/** 归一化标的代码：SH600519 / 600519.SH / sz000001 → 600519 / 000001；美港股保留大写 */
export function normalizeChannelSymbol(raw: string): string {
  const s = raw.trim().toUpperCase();
  if (!s) return '';
  const prefixMatch = /^(?:SH|SZ|BJ)\.?(\d{6})$/.exec(s);
  if (prefixMatch) return prefixMatch[1];
  const suffixMatch = /^(\d{6})\.(?:SH|SZ|BJ)$/.exec(s);
  if (suffixMatch) return suffixMatch[1];
  return s;
}

/** 校验并规范化 http(s) URL；非法或非 http(s) 协议返回 null */
export function normalizeChannelUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    for (const key of [...parsed.searchParams.keys()]) {
      if (TRACKING_QUERY_PARAMS.has(key.toLowerCase())) {
        parsed.searchParams.delete(key);
      }
    }
    parsed.searchParams.sort();
    parsed.hash = '';
    const pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    const qs = parsed.searchParams.toString();
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${pathname}${qs ? `?${qs}` : ''}`;
  } catch {
    return null;
  }
}

/** 标题去重归一化（去首尾空白、折叠空格、统一小写与全角标点） */
function normalizeTitleForDedup(title: string): string {
  return title
    .trim()
    .toLowerCase()
    .replace(/[\s\u3000]+/g, ' ')
    .replace(/[【】[\]()（）《》“”"'.,，。！？!?：:;；\-—_]/g, '');
}

function clampNonNegInt(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return 0;
  return Math.floor(v);
}

/** 计算互动度增益系数 ∈ [1.0, 1.6]（对数压缩，防单帖极端流量支配聚合） */
export function computeEngagementBoost(engagement: {
  likes: number;
  replies: number;
  views: number;
}): number {
  const rawScore = engagement.likes * 1.0 + engagement.replies * 1.5 + engagement.views * 0.01;
  if (!(rawScore > 0)) return 1;
  const bonus = Math.min(MAX_ENGAGEMENT_BOOST_BONUS, Math.log1p(rawScore) / 10);
  return 1 + bonus;
}

function resolveChannelWeight(channel: string, overrides?: Record<string, number>): number {
  if (overrides) {
    const custom = overrides[channel];
    if (typeof custom === 'number' && Number.isFinite(custom) && custom > 0) return custom;
  }
  return DEFAULT_CHANNEL_WEIGHTS[channel] ?? FALLBACK_CHANNEL_WEIGHT;
}

function resolveChannelLambda(channel: string, overrides?: Record<string, number>): number {
  if (overrides) {
    const custom = overrides[channel];
    if (typeof custom === 'number' && Number.isFinite(custom) && custom >= 0) return custom;
  }
  return DEFAULT_CHANNEL_LAMBDAS[channel] ?? NEWS_MODEL_CONSTANTS.RECENCY_LAMBDA;
}

interface ValidatedDraft {
  index: number;
  channel: string;
  symbol: string;
  title: string;
  summary?: string;
  publishedAt: string;
  publishedMs: number;
  url?: string;
  canonicalUrl?: string;
  author?: string;
  engagement: { likes: number; replies: number; views: number };
  rawSentiment?: number;
  contentKey: string;
  richness: number;
}

/** 把 announcementProvider.AnnouncementRow 转成共享外部渠道记录，便于与雪球/研报统一聚合 */
export function announcementRowsToChannelRecords(
  symbol: string,
  rows: AnnouncementRow[],
): ExternalChannelRecord[] {
  const cleanSymbol = normalizeChannelSymbol(symbol);
  return rows.map((row) => ({
    channel: 'announcement',
    symbol: cleanSymbol,
    title: row.title,
    publishedAt: row.date,
    url: `https://data.eastmoney.com/notices/detail/${cleanSymbol}/${row.artCode}.html`,
    author: '东方财富公告',
  }));
}

/**
 * 校验、去重、渠道/互动/时效加权打分，并通过 `aggregateNewsSentiment` 聚合成统一情绪摘要。
 */
export function ingestChannelRecords(
  records: unknown[],
  opts: ChannelIngestOptions = {},
): ChannelSentimentSummary {
  const now = opts.now ?? Date.now();
  const targetSymbol = opts.symbol ? normalizeChannelSymbol(opts.symbol) : null;
  const safeRecords = Array.isArray(records) ? records : [];
  const rejectedItems: ChannelIngestRejected[] = [];
  const drafts: ValidatedDraft[] = [];

  for (let i = 0; i < safeRecords.length; i += 1) {
    const raw = safeRecords[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      rejectedItems.push({ index: i, reason: '记录必须为 JSON 对象' });
      continue;
    }
    const rec = raw as Record<string, unknown>;
    const channel = typeof rec.channel === 'string' ? rec.channel.trim().toLowerCase() : '';
    if (!channel || !/^[a-z0-9_-]{1,32}$/.test(channel)) {
      rejectedItems.push({ index: i, reason: 'channel 缺失或格式无效（需 1-32 位字母/数字/_/-）' });
      continue;
    }
    const symbol = typeof rec.symbol === 'string' ? normalizeChannelSymbol(rec.symbol) : '';
    if (!symbol || !/^[A-Z0-9._-]{1,20}$/.test(symbol)) {
      rejectedItems.push({ index: i, reason: 'symbol 缺失或格式无效' });
      continue;
    }
    const title = typeof rec.title === 'string' ? rec.title.trim() : '';
    if (!title) {
      rejectedItems.push({ index: i, reason: 'title 不能为空' });
      continue;
    }
    const publishedAt = typeof rec.publishedAt === 'string' ? rec.publishedAt.trim() : '';
    const publishedMs = Date.parse(publishedAt);
    // 严格 ISO 8601（YYYY-MM-DD 开头）：其它可解析格式（如 12/01/2024）会被时间线
    // 过滤器剔除，overlay 静默退回「聚合常数自 since 叠加」的前视口径，必须拒绝。
    if (
      !publishedAt ||
      !/^\d{4}-\d{2}-\d{2}([T ].*)?$/.test(publishedAt) ||
      !Number.isFinite(publishedMs)
    ) {
      rejectedItems.push({
        index: i,
        reason: 'publishedAt 缺失或格式无效（需 ISO 8601，如 2026-01-01T08:00:00Z）',
      });
      continue;
    }

    let url: string | undefined;
    let canonicalUrl: string | undefined;
    if (rec.url !== undefined && rec.url !== null && rec.url !== '') {
      if (typeof rec.url !== 'string') {
        rejectedItems.push({ index: i, reason: 'url 需为字符串' });
        continue;
      }
      const normUrl = normalizeChannelUrl(rec.url);
      if (!normUrl) {
        rejectedItems.push({ index: i, reason: 'url 需为合法 http(s) 地址' });
        continue;
      }
      url = rec.url.trim();
      canonicalUrl = normUrl;
    }

    let rawSentiment: number | undefined;
    if (rec.rawSentiment !== undefined && rec.rawSentiment !== null) {
      if (typeof rec.rawSentiment !== 'number' || !Number.isFinite(rec.rawSentiment)) {
        rejectedItems.push({ index: i, reason: 'rawSentiment 需为有限数值' });
        continue;
      }
      rawSentiment = Math.max(-1, Math.min(1, rec.rawSentiment));
    }

    // 标的选择过滤：不匹配指定 symbol 时静默过滤（不算格式错误）
    if (targetSymbol && symbol !== targetSymbol) {
      continue;
    }

    const summary =
      typeof rec.summary === 'string' && rec.summary.trim() ? rec.summary.trim() : undefined;
    const author =
      typeof rec.author === 'string' && rec.author.trim() ? rec.author.trim() : undefined;

    const engRaw =
      rec.engagement && typeof rec.engagement === 'object' && !Array.isArray(rec.engagement)
        ? (rec.engagement as Record<string, unknown>)
        : {};
    const engagement = {
      likes: clampNonNegInt(engRaw.likes),
      replies: clampNonNegInt(engRaw.replies),
      views: clampNonNegInt(engRaw.views),
    };

    const dateKey = new Date(publishedMs).toISOString().slice(0, 10);
    const contentKey = `${channel}|${symbol}|${normalizeTitleForDedup(title)}|${dateKey}`;
    const engScore = engagement.likes + engagement.replies * 1.5 + engagement.views * 0.01;
    const richness =
      (rawSentiment !== undefined ? 4 : 0) +
      (summary ? 2 : 0) +
      (canonicalUrl ? 1 : 0) +
      Math.min(3, Math.log1p(engScore) / 5);

    drafts.push({
      index: i,
      channel,
      symbol,
      title,
      summary,
      publishedAt,
      publishedMs,
      url,
      canonicalUrl,
      author,
      engagement,
      rawSentiment,
      contentKey,
      richness,
    });
  }

  // 确定性去重：优先按规范化 URL，其次按 (channel, symbol, normalizedTitle, date)
  const uniqueDrafts: ValidatedDraft[] = [];
  const byUrl = new Map<string, number>();
  const byContent = new Map<string, number>();
  let deduplicated = 0;

  for (const draft of drafts) {
    const urlSlot = draft.canonicalUrl ? byUrl.get(draft.canonicalUrl) : undefined;
    const contentSlot = byContent.get(draft.contentKey);
    const existingSlot = urlSlot ?? contentSlot;

    if (existingSlot !== undefined) {
      deduplicated += 1;
      const existing = uniqueDrafts[existingSlot];
      if (draft.richness > existing.richness) {
        uniqueDrafts[existingSlot] = draft;
      }
      if (draft.canonicalUrl && !byUrl.has(draft.canonicalUrl)) {
        byUrl.set(draft.canonicalUrl, existingSlot);
      }
      if (!byContent.has(draft.contentKey)) {
        byContent.set(draft.contentKey, existingSlot);
      }
      continue;
    }

    const slot = uniqueDrafts.length;
    uniqueDrafts.push(draft);
    if (draft.canonicalUrl) byUrl.set(draft.canonicalUrl, slot);
    byContent.set(draft.contentKey, slot);
  }

  if (uniqueDrafts.length === 0) {
    const emptySignal = aggregateNewsSentiment([], { now });
    return {
      symbol: targetSymbol,
      symbols: [],
      received: safeRecords.length,
      accepted: 0,
      deduplicated,
      rejected: rejectedItems.length,
      rejectedItems,
      polarity: 0,
      sentimentZ: 0,
      bullishRatio: 0,
      freshness: 0,
      weightedImpact: 0,
      hasNews: false,
      channels: [],
      items: [],
      newsSignal: emptySignal,
      newsOverlay: null,
    };
  }

  const baseLambda = NEWS_MODEL_CONSTANTS.RECENCY_LAMBDA;
  const ingestedItems: IngestedChannelItem[] = [];
  const newsItems: NewsItem[] = [];

  for (let i = 0; i < uniqueDrafts.length; i += 1) {
    const d = uniqueDrafts[i];
    const ageDays = Math.max(0, (now - d.publishedMs) / (24 * 60 * 60 * 1000));
    const channelWeight = resolveChannelWeight(d.channel, opts.channelWeights);
    const channelLambda = resolveChannelLambda(d.channel, opts.channelLambdas);
    const engagementBoost = computeEngagementBoost(d.engagement);
    const recencyWeight = Math.exp(-channelLambda * ageDays);
    const effectiveWeight = channelWeight * engagementBoost * recencyWeight;

    const sentimentSource: 'raw' | 'lexicon' = d.rawSentiment !== undefined ? 'raw' : 'lexicon';
    const polarity =
      d.rawSentiment !== undefined
        ? d.rawSentiment
        : lexiconPolarity(`${d.title} ${d.summary ?? ''}`);

    const id = `${d.channel}-${d.symbol}-${i + 1}`;
    ingestedItems.push({
      id,
      channel: d.channel,
      symbol: d.symbol,
      title: d.title,
      ...(d.summary ? { summary: d.summary } : {}),
      publishedAt: d.publishedAt,
      ...(d.url ? { url: d.url } : {}),
      ...(d.author ? { author: d.author } : {}),
      engagement: d.engagement,
      polarity: round4(polarity),
      sentimentSource,
      channelWeight: round4(channelWeight),
      engagementBoost: round4(engagementBoost),
      recencyWeight: round4(recencyWeight),
      effectiveWeight: round4(effectiveWeight),
      ageDays: round4(ageDays),
    });

    // 把渠道专属半衰期折算到 newsSignal.aggregateNewsSentiment 的相对权重：
    //   decay(baseLambda) * itemWeight === channelWeight * engagementBoost * decay(channelLambda)
    const decayDeltaRatio = Math.exp(-(channelLambda - baseLambda) * ageDays);
    const relativeWeight = channelWeight * engagementBoost * decayDeltaRatio;

    newsItems.push({
      id,
      title: d.title,
      ...(d.summary ? { summary: d.summary } : {}),
      publishedAt: d.publishedAt,
      source: d.channel,
      polarity,
      weight: relativeWeight,
    });
  }

  // 经既有 aggregateNewsSentiment 统一聚合（保持 polarity / sentimentZ / timeline 同构）
  const newsSignal = aggregateNewsSentiment(newsItems, { now, lambda: baseLambda });

  // 按渠道拆分贡献明细
  const totalEffectiveWeight = ingestedItems.reduce((s, it) => s + it.effectiveWeight, 0);
  const byChannel = new Map<string, IngestedChannelItem[]>();
  for (const it of ingestedItems) {
    const list = byChannel.get(it.channel);
    if (list) list.push(it);
    else byChannel.set(it.channel, [it]);
  }

  const channels: ChannelBreakdownItem[] = Array.from(byChannel.entries())
    .map(([channel, list]) => {
      const chWeight = list.reduce((s, it) => s + it.effectiveWeight, 0);
      const weightedPol =
        chWeight > 0
          ? list.reduce((s, it) => s + it.effectiveWeight * it.polarity, 0) / chWeight
          : 0;
      const avgPol = list.reduce((s, it) => s + it.polarity, 0) / list.length;
      const avgFresh = list.reduce((s, it) => s + it.recencyWeight, 0) / list.length;
      return {
        channel,
        count: list.length,
        weightShare: totalEffectiveWeight > 0 ? round4(chWeight / totalEffectiveWeight) : 0,
        avgPolarity: round4(avgPol),
        weightedPolarity: round4(weightedPol),
        avgFreshness: round4(avgFresh),
        totalEngagement: {
          likes: list.reduce((s, it) => s + it.engagement.likes, 0),
          replies: list.reduce((s, it) => s + it.engagement.replies, 0),
          views: list.reduce((s, it) => s + it.engagement.views, 0),
        },
      };
    })
    .sort((a, b) => b.weightShare - a.weightShare || (a.channel < b.channel ? -1 : 1));

  // 条目按综合有效权重降序排列（同权重按发布时间最新优先）
  const sortedItems = [...ingestedItems].sort(
    (a, b) => b.effectiveWeight - a.effectiveWeight || a.ageDays - b.ageDays,
  );

  const symbols = Array.from(new Set(ingestedItems.map((it) => it.symbol))).sort();
  const singleSymbol = symbols.length === 1 ? symbols[0] : null;
  const since = earliestNewsDate(newsSignal.items);

  return {
    symbol: singleSymbol,
    symbols,
    received: safeRecords.length,
    accepted: ingestedItems.length,
    deduplicated,
    rejected: rejectedItems.length,
    rejectedItems,
    polarity: round4(newsSignal.polarity),
    sentimentZ: round4(newsSignal.sentimentZ),
    bullishRatio: round4(newsSignal.bullishRatio),
    freshness: round4(newsSignal.freshness),
    weightedImpact: round4(newsSignal.weightedImpact),
    hasNews: newsSignal.hasNews,
    channels,
    items: sortedItems,
    newsSignal,
    newsOverlay: newsSignal.hasNews
      ? {
          polarity: round4(newsSignal.polarity),
          ...(since ? { since } : {}),
          ...(newsSignal.timeline ? { items: newsSignal.timeline } : {}),
        }
      : null,
  };
}
