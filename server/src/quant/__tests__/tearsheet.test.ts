import { describe, it, expect } from 'vitest';
import { computeBacktestTearsheet } from '../tearsheet.js';
import { runBacktest } from '../backtestEngine.js';
import type { OHLCVData, StrategyConfig } from '../types.js';

function genDates(n: number, start = '2023-01-03'): string[] {
  const out: string[] = [];
  const d = new Date(start + 'T00:00:00Z');
  while (out.length < n) {
    const dow = d.getUTCDay();
    if (dow !== 0 && dow !== 6) {
      out.push(d.toISOString().slice(0, 10));
    }
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

describe('computeBacktestTearsheet', () => {
  it('空曲线与单点曲线安全降级（全部有限数值、无 NaN/Infinity）', () => {
    const empty = computeBacktestTearsheet([]);
    expect(empty.ratios).toEqual({
      calmarRatio: 0,
      recoveryFactor: 0,
      cvar95: 0,
      tailRatio: 0,
      omegaRatio: 0,
      maxDrawdownDays: 0,
      annualizedVolatility: 0,
    });
    expect(empty.underwater).toEqual([]);
    expect(empty.rollingSharpe).toEqual([]);
    expect(empty.monthlyReturns).toEqual([]);
    expect(empty.topDrawdowns).toEqual([]);

    const single = computeBacktestTearsheet([{ date: '2024-01-02', value: 100 }]);
    expect(single.underwater).toEqual([{ date: '2024-01-02', drawdownPct: 0 }]);
    expect(single.ratios.calmarRatio).toBe(0);
    expect(single.ratios.maxDrawdownDays).toBe(0);
    expect(single.topDrawdowns).toEqual([]);
  });

  it('单调上涨曲线：零回撤、安全除零保护（calmar=0 / recovery=0 / cvar95=0 / omega=99）', () => {
    const dates = genDates(30);
    const curve = dates.map((date, i) => ({ date, value: 100 * Math.pow(1.005, i) }));
    const ts = computeBacktestTearsheet(curve);

    expect(ts.ratios.calmarRatio).toBe(0);
    expect(ts.ratios.recoveryFactor).toBe(0);
    expect(ts.ratios.cvar95).toBe(0);
    expect(ts.ratios.omegaRatio).toBe(99);
    expect(ts.ratios.maxDrawdownDays).toBe(0);
    expect(ts.topDrawdowns).toEqual([]);
    expect(ts.underwater.every((p) => p.drawdownPct === 0)).toBe(true);
    expect(ts.rollingSharpe).toEqual([]); // < 64 bars
  });

  it('急跌与恢复区间：精确捕获峰值日（忽略平盘空仓期）、谷底日、恢复日、深度与持续天数', () => {
    const curve = [
      { date: '2024-01-02', value: 100 },
      { date: '2024-01-03', value: 100 }, // 平盘峰值应前移到此日
      { date: '2024-01-04', value: 92 },
      { date: '2024-01-05', value: 80 }, // 谷底 -20%
      { date: '2024-01-08', value: 90 },
      { date: '2024-01-09', value: 102 }, // 恢复（第 4 个交易日后）
      { date: '2024-01-10', value: 110 },
    ];
    const ts = computeBacktestTearsheet(curve);

    expect(ts.topDrawdowns).toHaveLength(1);
    expect(ts.topDrawdowns[0]).toEqual({
      start: '2024-01-03',
      trough: '2024-01-05',
      recovery: '2024-01-09',
      depthPct: -20,
      durationDays: 4,
    });
    expect(ts.ratios.maxDrawdownDays).toBe(4);
    expect(ts.ratios.recoveryFactor).toBeCloseTo(10 / 20, 2); // totalReturn=10%, maxDD=20%
    expect(ts.ratios.cvar95).toBeLessThan(0);
    expect(ts.ratios.tailRatio).toBeGreaterThan(0);
    expect(ts.ratios.omegaRatio).toBeGreaterThan(0);
    expect(ts.underwater.every((p) => p.drawdownPct <= 0)).toBe(true);
    expect(ts.underwater[3].drawdownPct).toBe(-20);
  });

  it('未恢复回撤：recovery 为 null，持续天数计至末日，多段回撤仅保留 Top-3 最深', () => {
    const curve = [
      { date: '2024-01-02', value: 100 },
      { date: '2024-01-03', value: 95 }, // DD1: -5%
      { date: '2024-01-04', value: 100 },
      { date: '2024-01-05', value: 90 }, // DD2: -10%
      { date: '2024-01-08', value: 100 },
      { date: '2024-01-09', value: 98 }, // DD3: -2%（会被 Top-3 淘汰）
      { date: '2024-01-10', value: 100 },
      { date: '2024-01-11', value: 85 }, // DD4: -15%
      { date: '2024-01-12', value: 100 },
      { date: '2024-01-15', value: 75 }, // DD5: -25% 未恢复
      { date: '2024-01-16', value: 82 },
    ];
    const ts = computeBacktestTearsheet(curve);

    expect(ts.topDrawdowns).toHaveLength(3);
    expect(ts.topDrawdowns.map((d) => d.depthPct)).toEqual([-25, -15, -10]);
    expect(ts.topDrawdowns[0]).toEqual({
      start: '2024-01-12',
      trough: '2024-01-15',
      recovery: null,
      depthPct: -25,
      durationDays: 2,
    });
    expect(ts.ratios.maxDrawdownDays).toBe(2);
  });

  it('跨年月度收益矩阵：各月连乘精确等于总收益，且缺失月份为 null', () => {
    const curve = [
      { date: '2023-10-09', value: 100 },
      { date: '2023-10-31', value: 110 }, // 2023-10: +10%
      // 跳过 2023-11 -> 应为 null
      { date: '2023-12-29', value: 99 }, // 2023-12: -10% (99/110-1)
      { date: '2024-01-31', value: 118.8 }, // 2024-01: +20% (118.8/99-1)
      { date: '2024-02-29', value: 124.74 }, // 2024-02: +5% (124.74/118.8-1)
    ];
    const ts = computeBacktestTearsheet(curve);

    expect(ts.monthlyReturns).toHaveLength(2);
    expect(ts.monthlyReturns[0].year).toBe(2023);
    expect(ts.monthlyReturns[0].months).toHaveLength(12);
    expect(ts.monthlyReturns[0].months[9]).toBe(10); // 10月
    expect(ts.monthlyReturns[0].months[10]).toBeNull(); // 11月缺失
    expect(ts.monthlyReturns[0].months[11]).toBe(-10); // 12月
    expect(ts.monthlyReturns[0].ytd).toBe(-1); // 99/100 - 1 = -1%

    expect(ts.monthlyReturns[1].year).toBe(2024);
    expect(ts.monthlyReturns[1].months[0]).toBe(20);
    expect(ts.monthlyReturns[1].months[1]).toBe(5);
    expect(ts.monthlyReturns[1].ytd).toBe(26); // 124.74/99 - 1 = 26%

    // 跨年月度连乘恒等式验证
    let compounded = 1;
    for (const row of ts.monthlyReturns) {
      for (const m of row.months) {
        if (m !== null) compounded *= 1 + m / 100;
      }
    }
    const expectedTotal = (124.74 - 100) / 100;
    expect(compounded - 1).toBeCloseTo(expectedTotal, 4);
  });

  it('63 日滚动夏普边界：63 根 bar 为空，64 根 bar 产出 1 点，80 根 bar 产出 17 点', () => {
    const makeCurve = (n: number) =>
      genDates(n).map((date, i) => ({
        date,
        value: 100 * (1 + i * 0.001 + 0.01 * Math.sin(i / 3)),
      }));

    expect(computeBacktestTearsheet(makeCurve(63)).rollingSharpe).toEqual([]);
    const c64 = computeBacktestTearsheet(makeCurve(64));
    expect(c64.rollingSharpe).toHaveLength(1);
    expect(Number.isFinite(c64.rollingSharpe[0].value)).toBe(true);

    const c80 = computeBacktestTearsheet(makeCurve(80));
    expect(c80.rollingSharpe).toHaveLength(17);
  });

  it('零波动与脏数据（NaN/非正值/非标准日期）韧性：不抛错且全为有限数', () => {
    const flatDates = genDates(70);
    const flat = flatDates.map((date) => ({ date, value: 100 }));
    const tsFlat = computeBacktestTearsheet(flat);
    expect(tsFlat.ratios.annualizedVolatility).toBe(0);
    expect(tsFlat.ratios.tailRatio).toBe(0);
    expect(tsFlat.ratios.omegaRatio).toBe(0);
    expect(tsFlat.rollingSharpe.every((p) => p.value === 0)).toBe(true);

    const dirty = [
      { date: '2024-01-02', value: 100 },
      { date: '2024-01-03', value: Number.NaN },
      { date: '2024-01-04', value: -5 },
      { date: 'bad-date', value: 105 },
      { date: '2024-01-05', value: 98 },
    ];
    const tsDirty = computeBacktestTearsheet(dirty);
    for (const v of Object.values(tsDirty.ratios)) {
      expect(Number.isFinite(v)).toBe(true);
    }
    expect(tsDirty.underwater).toHaveLength(3);
  });

  it('与 runBacktest 端到端集成：自动附带 tearsheet 且长度与权益曲线对齐', () => {
    const dates = genDates(90);
    const bars: OHLCVData[] = dates.map((date, i) => {
      const close = 50 * (1 + 0.001 * i + 0.08 * Math.sin(i / 6));
      return {
        date,
        open: close * 0.998,
        high: close * 1.01,
        low: close * 0.99,
        close,
        volume: 5000,
      };
    });
    const strategy: StrategyConfig = {
      name: '均线交叉',
      type: 'ma_cross',
      stockCode: '600519',
      params: { shortPeriod: 5, longPeriod: 15 },
      startDate: dates[0],
      endDate: dates[dates.length - 1],
    };
    const res = runBacktest(bars, strategy);
    expect(res.tearsheet).toBeDefined();
    expect(res.tearsheet!.underwater).toHaveLength(res.equityCurve.length);
    expect(res.tearsheet!.rollingSharpe).toHaveLength(90 - 63);
    expect(res.tearsheet!.monthlyReturns.length).toBeGreaterThan(0);
  });
});
