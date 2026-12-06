import { describe, it, expect } from 'vitest';

import {
  announcementRowsToChannelRecords,
  computeEngagementBoost,
  DEFAULT_CHANNEL_WEIGHTS,
  ingestChannelRecords,
  normalizeChannelSymbol,
  normalizeChannelUrl,
  type ExternalChannelRecord,
} from '../channelIngest.js';
import { aggregateNewsSentiment } from '../newsSignal.js';
import { runBacktest } from '../backtestEngine.js';
import type { OHLCVData } from '../types.js';

const NOW = Date.parse('2026-03-10T12:00:00Z');

describe('channelIngest — 归一化与互动度工具函数', () => {
  it('normalizeChannelSymbol 正确归一化 A 股前后缀代码与美港股代码', () => {
    expect(normalizeChannelSymbol('SH600519')).toBe('600519');
    expect(normalizeChannelSymbol('600519.SH')).toBe('600519');
    expect(normalizeChannelSymbol('sz000001')).toBe('000001');
    expect(normalizeChannelSymbol('BJ.430047')).toBe('430047');
    expect(normalizeChannelSymbol('00700')).toBe('00700');
    expect(normalizeChannelSymbol(' aapl ')).toBe('AAPL');
    expect(normalizeChannelSymbol('   ')).toBe('');
  });

  it('normalizeChannelUrl 剥离追踪参数与尾部斜杠，拦截非 http(s) 协议', () => {
    expect(
      normalizeChannelUrl('https://XueQiu.com/12345/67890/?utm_source=weibo&b=2&a=1&spm=abc#top'),
    ).toBe('https://xueqiu.com/12345/67890?a=1&b=2');
    expect(normalizeChannelUrl('javascript:alert(1)')).toBeNull();
    expect(normalizeChannelUrl('ftp://example.com/a')).toBeNull();
    expect(normalizeChannelUrl('not a url')).toBeNull();
    expect(normalizeChannelUrl('')).toBeNull();
  });

  it('computeEngagementBoost 单调递增且封顶在 1.6', () => {
    const zero = computeEngagementBoost({ likes: 0, replies: 0, views: 0 });
    const mid = computeEngagementBoost({ likes: 30, replies: 10, views: 1000 });
    const huge = computeEngagementBoost({ likes: 1_000_000, replies: 500_000, views: 99_000_000 });
    expect(zero).toBe(1);
    expect(mid).toBeGreaterThan(1);
    expect(mid).toBeLessThan(1.6);
    expect(huge).toBe(1.6);
  });
});

describe('channelIngest — 校验、去重、渠道/互动/时效加权聚合', () => {
  it('多渠道记录混合接入：官方公告权威权重大于低互动雪球帖，且尊重 rawSentiment 与词典法', () => {
    const records: ExternalChannelRecord[] = [
      {
        channel: 'announcement',
        symbol: 'SH600519',
        title: '关于回购股份及业绩超预期增长的公告',
        summary: '公司盈利大幅增长并拟实施高分红',
        publishedAt: '2026-03-10T08:00:00Z',
        url: 'https://data.eastmoney.com/notices/detail/600519/AN001.html',
        author: '上交所披露',
      },
      {
        channel: 'xueqiu',
        symbol: '600519.SH',
        title: '短期减持担忧导致回调',
        summary: '市场情绪分歧，存在下滑风险',
        publishedAt: '2026-03-08T08:00:00Z',
        url: 'https://xueqiu.com/100/200',
        author: '球友A',
        engagement: { likes: 5, replies: 2, views: 120 },
      },
      {
        channel: 'research',
        symbol: '600519',
        title: '深度研报：维持买入评级',
        publishedAt: '2026-03-09T10:00:00Z',
        rawSentiment: 0.8,
      },
    ];

    const summary = ingestChannelRecords(records, { now: NOW });
    expect(summary.symbol).toBe('600519');
    expect(summary.symbols).toEqual(['600519']);
    expect(summary.received).toBe(3);
    expect(summary.accepted).toBe(3);
    expect(summary.deduplicated).toBe(0);
    expect(summary.rejected).toBe(0);
    expect(summary.hasNews).toBe(true);
    // 公告 + 研报看多权重远超 2 天前的低互动雪球看空帖
    expect(summary.polarity).toBeGreaterThan(0.4);
    expect(summary.sentimentZ).toBeGreaterThan(0);
    expect(summary.bullishRatio).toBeCloseTo(2 / 3, 3);
    expect(summary.channels.length).toBe(3);
    expect(summary.channels[0].channel).toBe('announcement');
    expect(summary.items.find((i) => i.channel === 'research')?.sentimentSource).toBe('raw');
    expect(summary.items.find((i) => i.channel === 'announcement')?.sentimentSource).toBe(
      'lexicon',
    );
    // 与 aggregateNewsSentiment 产出严格同构
    expect(summary.polarity).toBeCloseTo(summary.newsSignal.polarity, 4);
    expect(summary.sentimentZ).toBeCloseTo(summary.newsSignal.sentimentZ, 4);
    expect(summary.newsOverlay).not.toBeNull();
    expect(summary.newsOverlay!.items!.length).toBe(3);
  });

  it('按规范化 URL（剥离 utm 参数）与内容键确定性去重，保留信息更丰富的记录', () => {
    const records: ExternalChannelRecord[] = [
      {
        channel: 'xueqiu',
        symbol: '600519',
        title: '白酒需求复苏，业绩超预期',
        publishedAt: '2026-03-10T09:00:00Z',
        url: 'https://xueqiu.com/99/111?utm_source=app',
        engagement: { likes: 2, replies: 0, views: 50 },
      },
      {
        channel: 'xueqiu',
        symbol: 'SH600519',
        title: '白酒需求复苏，业绩超预期',
        summary: '附带渠道调研纪要与数据拆解',
        publishedAt: '2026-03-10T09:05:00Z',
        url: 'https://xueqiu.com/99/111?utm_source=web',
        engagement: { likes: 120, replies: 40, views: 8500 },
        rawSentiment: 0.75,
      },
      {
        channel: 'xueqiu',
        symbol: '600519',
        title: '【白酒需求复苏】业绩超预期！',
        publishedAt: '2026-03-10T10:00:00Z',
        // 无 URL，但归一化标题与日期与上条一致 → 内容键去重
      },
    ];

    const summary = ingestChannelRecords(records, { now: NOW });
    expect(summary.received).toBe(3);
    expect(summary.accepted).toBe(1);
    expect(summary.deduplicated).toBe(2);
    expect(summary.items[0].summary).toBe('附带渠道调研纪要与数据拆解');
    expect(summary.items[0].engagement.likes).toBe(120);
    expect(summary.items[0].sentimentSource).toBe('raw');
    expect(summary.items[0].polarity).toBe(0.75);
  });

  it('高互动雪球热帖比零互动帖子拥有更高有效权重，且雪球衰减快于公告', () => {
    const records: ExternalChannelRecord[] = [
      {
        channel: 'xueqiu',
        symbol: '000001',
        title: '低互动看空帖子',
        publishedAt: '2026-03-10T00:00:00Z',
        rawSentiment: -1,
        engagement: { likes: 0, replies: 0, views: 0 },
      },
      {
        channel: 'xueqiu',
        symbol: '000001',
        title: '高互动热帖看多',
        publishedAt: '2026-03-10T00:00:00Z',
        rawSentiment: 1,
        engagement: { likes: 500, replies: 180, views: 50000 },
      },
    ];
    const res = ingestChannelRecords(records, { now: NOW });
    expect(res.polarity).toBeGreaterThan(0);
    expect(res.items[0].title).toBe('高互动热帖看多');
    expect(res.items[0].engagementBoost).toBeGreaterThan(res.items[1].engagementBoost);

    // 同一时间 6 天前的公告 vs 雪球：公告半衰期更长，recencyWeight 明显更高
    const aged = ingestChannelRecords(
      [
        {
          channel: 'announcement',
          symbol: '000001',
          title: '六天前公告',
          publishedAt: '2026-03-04T12:00:00Z',
          rawSentiment: 1,
        },
        {
          channel: 'xueqiu',
          symbol: '000001',
          title: '六天前雪球帖',
          publishedAt: '2026-03-04T12:00:00Z',
          rawSentiment: -1,
        },
      ],
      { now: NOW },
    );
    const ann = aged.items.find((i) => i.channel === 'announcement')!;
    const xq = aged.items.find((i) => i.channel === 'xueqiu')!;
    expect(ann.recencyWeight).toBeGreaterThan(xq.recencyWeight);
    expect(aged.polarity).toBeGreaterThan(0.5);
  });

  it('隔离非法记录到 rejectedItems，不中断合法记录处理，并支持 symbol 过滤与自定义权重', () => {
    const mixed: unknown[] = [
      null,
      { channel: '', symbol: '600519', title: '无渠道', publishedAt: '2026-03-10' },
      { channel: 'xueqiu', symbol: '', title: '无标的', publishedAt: '2026-03-10' },
      { channel: 'xueqiu', symbol: '600519', title: '   ', publishedAt: '2026-03-10' },
      { channel: 'xueqiu', symbol: '600519', title: '坏时间', publishedAt: 'not-a-date' },
      {
        channel: 'xueqiu',
        symbol: '600519',
        title: '非法协议链接',
        publishedAt: '2026-03-10',
        url: 'javascript:void(0)',
      },
      {
        channel: 'xueqiu',
        symbol: '600519',
        title: '非字符串链接',
        publishedAt: '2026-03-10',
        url: 12345,
      },
      {
        channel: 'xueqiu',
        symbol: '600519',
        title: '非法极性',
        publishedAt: '2026-03-10',
        rawSentiment: Number.NaN,
      },
      {
        channel: 'custom_feed',
        symbol: '000001',
        title: '另一只股票的利好',
        publishedAt: '2026-03-10',
        rawSentiment: 0.9,
      },
      {
        channel: 'custom_feed',
        symbol: '600519',
        title: '自定义渠道极性夹紧测试',
        publishedAt: '2026-03-10',
        rawSentiment: 3.5,
      },
    ];

    const summary = ingestChannelRecords(mixed, {
      now: NOW,
      symbol: 'SH600519',
      channelWeights: { custom_feed: 1.5 },
      channelLambdas: { custom_feed: 0.05 },
    });

    expect(summary.rejected).toBe(8);
    expect(summary.rejectedItems.length).toBe(8);
    expect(summary.accepted).toBe(1);
    expect(summary.symbol).toBe('600519');
    expect(summary.items[0].polarity).toBe(1); // clamped from 3.5 to 1
    expect(summary.items[0].channelWeight).toBe(1.5);
  });

  it('全非法或空批次优雅返回中性 ChannelSentimentSummary', () => {
    const empty = ingestChannelRecords([], { now: NOW });
    expect(empty.hasNews).toBe(false);
    expect(empty.accepted).toBe(0);
    expect(empty.newsOverlay).toBeNull();
    expect(empty.polarity).toBe(0);
    expect(DEFAULT_CHANNEL_WEIGHTS.announcement).toBe(1);
  });

  it('announcementRowsToChannelRecords 桥接公告列表并可直接喂给 backtestEngine.newsOverlay', () => {
    const records = announcementRowsToChannelRecords('SH600519', [
      { artCode: 'ART1', title: '年度分红预案与业绩大幅增长公告', date: '2026-01-15' },
      { artCode: 'ART2', title: '获得重大中标签约订单公告', date: '2026-01-20' },
    ]);
    const summary = ingestChannelRecords(records, { now: Date.parse('2026-01-25T00:00:00Z') });
    expect(summary.accepted).toBe(2);
    expect(summary.polarity).toBeGreaterThan(0.5);
    expect(summary.newsOverlay).not.toBeNull();

    // 验证 newsOverlay 与回测引擎无缝兼容
    const bars: OHLCVData[] = Array.from({ length: 40 }, (_, i) => {
      const date = new Date(Date.parse('2026-01-01T00:00:00Z') + i * 86_400_000)
        .toISOString()
        .slice(0, 10);
      const close = 100 + i * 0.5 + Math.sin(i / 4) * 3;
      return {
        date,
        open: close - 0.3,
        high: close + 1,
        low: close - 1,
        close,
        volume: 100_000,
      };
    });
    const bt = runBacktest(bars, {
      name: 'channel-overlay-test',
      type: 'ma_cross',
      stockCode: '600519',
      params: { shortPeriod: 3, longPeriod: 10 },
      startDate: bars[0].date,
      endDate: bars[bars.length - 1].date,
      newsOverlay: summary.newsOverlay!,
    });
    expect(bt.newsAware).toBe(true);
    expect(bt.newsPosture).toBeGreaterThan(0.5);
  });

  it('aggregateNewsSentiment 支持可选 weight 且不传 weight 时保持既有行为完全不变', () => {
    const base = aggregateNewsSentiment(
      [
        { id: '1', title: 'a', publishedAt: '2026-03-10', polarity: 1 },
        { id: '2', title: 'b', publishedAt: '2026-03-10', polarity: -1 },
      ],
      { now: NOW },
    );
    expect(base.polarity).toBeCloseTo(0, 6);

    const weighted = aggregateNewsSentiment(
      [
        { id: '1', title: 'a', publishedAt: '2026-03-10', polarity: 1, weight: 3 },
        { id: '2', title: 'b', publishedAt: '2026-03-10', polarity: -1, weight: 1 },
      ],
      { now: NOW },
    );
    expect(weighted.polarity).toBeCloseTo(0.5, 4);
    expect(weighted.freshness).toBeLessThanOrEqual(1);
  });
});
