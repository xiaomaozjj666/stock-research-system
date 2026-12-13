import { describe, it, expect } from 'vitest';
import { walkForwardBacktest } from '../walkForward.js';
import type { OHLCVData, StrategyConfig, BacktestResult } from '../types.js';

// OOS 预热回归：长周期策略在 test 窗口无预热时指标未就绪（全程 hold），
// 预热借用 train 末尾历史让指标就绪，且绩效只统计真实 OOS 段。

const bars: OHLCVData[] = Array.from({ length: 120 }, (_, i) => ({
  date: new Date(Date.UTC(2024, 0, 1 + i)).toISOString().slice(0, 10),
  open: 10 + i * 0.1,
  close: 10 + i * 0.1,
  high: 10.5 + i * 0.1,
  low: 9.5 + i * 0.1,
  volume: 1000,
}));

const strategy: StrategyConfig = {
  name: '长周期均线',
  type: 'ma_cross',
  stockCode: '600519',
  params: { shortPeriod: 5, longPeriod: 40 },
  startDate: bars[0].date,
  endDate: bars[bars.length - 1].date,
};

function stubResult(
  data: OHLCVData[],
  equityOf: (barDate: string, i: number) => number,
): BacktestResult {
  return {
    totalReturn: 1,
    annualizedReturn: 1,
    sharpeRatio: 1,
    maxDrawdown: -1,
    winRate: 50,
    tradeCount: 0,
    profitFactor: 1,
    equityCurve: data.map((d, i) => ({ date: d.date, value: equityOf(d.date, i) })),
    trades: [],
    benchmark: [],
  };
}

describe('walkForwardBacktest OOS 预热', () => {
  it('test 窗口默认向前借用 train 历史，fold.test.start 仍为真实 OOS 首日', () => {
    const calls: { data: OHLCVData[]; strat: StrategyConfig }[] = [];
    const report = walkForwardBacktest(
      (data, strat) => {
        calls.push({ data, strat });
        return stubResult(data, () => 100);
      },
      bars,
      strategy,
      { trainSize: 60, testSize: 30, step: 30, warmupBars: 20 },
    );
    expect(report.folds).toHaveLength(2);
    const firstTestCall = calls[1];
    expect(firstTestCall.data).toHaveLength(50); // 20 预热 + 30 OOS
    expect(firstTestCall.data[0].date).toBe(bars[40].date);
    expect(firstTestCall.strat.startDate).toBe(bars[60].date);
    expect(report.folds[0].test.start).toBe(bars[60].date);
  });

  it('warmupBars=0 退回旧行为（无预热）', () => {
    const calls: { data: OHLCVData[] }[] = [];
    walkForwardBacktest(
      (data) => {
        calls.push({ data });
        return stubResult(data, () => 100);
      },
      bars,
      strategy,
      { trainSize: 60, testSize: 30, step: 30, warmupBars: 0 },
    );
    expect(calls[1].data).toHaveLength(30);
    expect(calls[1].data[0].date).toBe(bars[60].date);
  });

  it('绩效只统计真实 OOS 段：预热段暴涨不计入 totalReturn', () => {
    const oosStart = bars[60].date;
    // 预热段 100→200 暴涨；OOS 段恒定 200（零收益、零方差）
    const report = walkForwardBacktest(
      (data) => stubResult(data, (date, i) => (date < oosStart ? 100 + i * 5 : 200)),
      bars,
      strategy,
      { trainSize: 60, testSize: 30, step: 30, warmupBars: 20 },
    );
    expect(report.folds[0].test.totalReturn).toBeCloseTo(0, 6);
  });
});
