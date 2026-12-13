import { describe, it, expect } from 'vitest';
import {
  DEFAULT_MONTE_CARLO_ITERATIONS,
  DEFAULT_MONTE_CARLO_SEED,
  MIN_MONTE_CARLO_DAYS,
  mulberry32,
  recommendBlockSize,
  runBlockBootstrapMonteCarlo,
} from '../monteCarlo.js';
import { computeBacktestTearsheet } from '../tearsheet.js';

function makeTradingDates(count: number, start = '2024-01-02'): string[] {
  const out: string[] = [];
  const d = new Date(`${start}T00:00:00Z`);
  while (out.length < count) {
    const dow = d.getUTCDay();
    if (dow !== 0 && dow !== 6) out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

describe('monteCarlo — 块自助抽样蒙特卡洛路径稳健性', () => {
  it('Mulberry32 确定性 PRNG：同种子逐位一致，异种子不同，全部落于 [0, 1)', () => {
    const r1 = mulberry32(12345);
    const r2 = mulberry32(12345);
    const r3 = mulberry32(54321);
    const seq1 = Array.from({ length: 20 }, () => r1());
    const seq2 = Array.from({ length: 20 }, () => r2());
    const seq3 = Array.from({ length: 20 }, () => r3());

    expect(seq1).toEqual(seq2);
    expect(seq1).not.toEqual(seq3);
    for (const v of seq1) {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
  });

  it('recommendBlockSize 按 clamp(round(N^(1/3)), 3, 20) 自适应计算块长', () => {
    expect(recommendBlockSize(0)).toBe(1);
    expect(recommendBlockSize(1)).toBe(1);
    expect(recommendBlockSize(2)).toBe(2);
    expect(recommendBlockSize(20)).toBe(3);
    expect(recommendBlockSize(64)).toBe(4);
    expect(recommendBlockSize(250)).toBe(6);
    expect(recommendBlockSize(1000)).toBe(10);
    expect(recommendBlockSize(100_000)).toBe(20);
  });

  it('空序列与脏数据（NaN / Infinity / ≤-100%）安全降级，全字段有限且无 -0', () => {
    const empty = runBlockBootstrapMonteCarlo([]);
    expect(empty.sampleDays).toBe(0);
    expect(empty.robustnessGrade).toBe('F');
    expect(empty.probPositive).toBe(0);
    expect(empty.gradeReasons.length).toBeGreaterThan(0);

    const dirty = runBlockBootstrapMonteCarlo([
      Number.NaN,
      Number.POSITIVE_INFINITY,
      -1.5,
      0.01,
      0.005,
      -0.004,
      0.008,
    ]);
    expect(dirty.sampleDays).toBe(5);
    expect(Number.isFinite(dirty.terminalReturn.p50)).toBe(true);
    expect(Number.isFinite(dirty.maxDrawdown.p95)).toBe(true);
    expect(Object.is(dirty.terminalReturn.p5, -0)).toBe(false);
  });

  it('确定性与分位数单调性：同输入同结果，P5 ≤ P25 ≤ P50 ≤ P75 ≤ P95，概率单调', () => {
    const returns = Array.from(
      { length: 120 },
      (_, i) => 0.0012 + 0.012 * Math.sin(i / 4) - 0.006 * Math.cos(i / 9),
    );
    const a = runBlockBootstrapMonteCarlo(returns);
    const b = runBlockBootstrapMonteCarlo(returns);
    const c = runBlockBootstrapMonteCarlo(returns, { seed: 999999 });

    expect(a).toEqual(b);
    expect(a.iterations).toBe(DEFAULT_MONTE_CARLO_ITERATIONS);
    expect(a.seed).toBe(DEFAULT_MONTE_CARLO_SEED);
    expect(a.blockSize).toBe(recommendBlockSize(returns.length));
    expect(a.terminalReturn.p50).not.toBe(c.terminalReturn.p50);

    // 终值收益分位数单调不降
    expect(a.terminalReturn.p5).toBeLessThanOrEqual(a.terminalReturn.p25);
    expect(a.terminalReturn.p25).toBeLessThanOrEqual(a.terminalReturn.p50);
    expect(a.terminalReturn.p50).toBeLessThanOrEqual(a.terminalReturn.p75);
    expect(a.terminalReturn.p75).toBeLessThanOrEqual(a.terminalReturn.p95);

    // 最大回撤分位数非负且单调不降
    expect(a.maxDrawdown.p5).toBeGreaterThanOrEqual(0);
    expect(a.maxDrawdown.p5).toBeLessThanOrEqual(a.maxDrawdown.p25);
    expect(a.maxDrawdown.p25).toBeLessThanOrEqual(a.maxDrawdown.p50);
    expect(a.maxDrawdown.p50).toBeLessThanOrEqual(a.maxDrawdown.p75);
    expect(a.maxDrawdown.p75).toBeLessThanOrEqual(a.maxDrawdown.p95);

    // 概率区间与单调关系：P(DD>30%) ≤ P(DD>20%)
    expect(a.probPositive).toBeGreaterThanOrEqual(0);
    expect(a.probPositive).toBeLessThanOrEqual(1);
    expect(a.probDrawdownOver30).toBeLessThanOrEqual(a.probDrawdownOver20);
  });

  it('稳健性等级区分度：稳健正收益低回撤获 A 级，高波动负收益获 F 级', () => {
    // 稳健正收益：日均 +0.35%，轻微波动 → 几乎所有路径盈利且回撤极小 → A 级
    const strong = Array.from({ length: 120 }, (_, i) => 0.0035 + (i % 3 === 0 ? -0.001 : 0.0005));
    const mcStrong = runBlockBootstrapMonteCarlo(strong);
    expect(mcStrong.robustnessGrade).toBe('A');
    expect(mcStrong.probPositive).toBe(1);
    expect(mcStrong.terminalReturn.p5).toBeGreaterThan(0);
    expect(mcStrong.maxDrawdown.p95).toBeLessThan(20);
    expect(mcStrong.summary).toContain('评级 A');

    // 持续亏损高回撤序列 → F 级
    const weak = Array.from({ length: 120 }, (_, i) => -0.004 + (i % 5 === 0 ? -0.03 : 0.008));
    const mcWeak = runBlockBootstrapMonteCarlo(weak);
    expect(mcWeak.robustnessGrade).toBe('F');
    expect(mcWeak.probPositive).toBeLessThan(0.4);
    expect(mcWeak.probDrawdownOver30).toBeGreaterThan(0.5);

    // 零波动平盘序列（无正收益边际）→ F 级
    const flat = Array.from({ length: 60 }, () => 0);
    const mcFlat = runBlockBootstrapMonteCarlo(flat);
    expect(mcFlat.robustnessGrade).toBe('F');
    expect(mcFlat.probPositive).toBe(0);
  });

  it('块自助保留连跌自相关结构：连续暴跌集群在大块长下体现更真实的尾部回撤风险', () => {
    // 构造 100 天序列：80 天平稳微涨，穿插连续 10 天每日 -2.8% 股灾集群，再 10 天反弹
    const clustered: number[] = [];
    for (let i = 0; i < 40; i += 1) clustered.push(0.003);
    for (let i = 0; i < 10; i += 1) clustered.push(-0.028);
    for (let i = 0; i < 50; i += 1) clustered.push(0.003);

    const iid = runBlockBootstrapMonteCarlo(clustered, { blockSize: 1, iterations: 600 });
    const blocked = runBlockBootstrapMonteCarlo(clustered, { blockSize: 10, iterations: 600 });
    expect(blocked.blockSize).toBe(10);
    // 块长 10 保留了连跌集群结构，95% 尾部最大回撤应明显大于打散连跌的 i.i.d. 重采样
    expect(blocked.maxDrawdown.p95).toBeGreaterThan(iid.maxDrawdown.p95);
  });

  it('Tearsheet 集成：日收益不足 20 天省略 monteCarlo，≥ 20 天自动附带', () => {
    const shortDates = makeTradingDates(MIN_MONTE_CARLO_DAYS); // 20 点 = 19 个日收益
    const shortCurve = shortDates.map((date, i) => ({ date, value: 100 * Math.pow(1.002, i) }));
    const tsShort = computeBacktestTearsheet(shortCurve);
    expect(tsShort.monteCarlo).toBeUndefined();

    const longDates = makeTradingDates(MIN_MONTE_CARLO_DAYS + 1); // 21 点 = 20 个日收益
    const longCurve = longDates.map((date, i) => ({ date, value: 100 * Math.pow(1.003, i) }));
    const tsLong = computeBacktestTearsheet(longCurve);
    expect(tsLong.monteCarlo).toBeDefined();
    expect(tsLong.monteCarlo!.sampleDays).toBe(MIN_MONTE_CARLO_DAYS);
    expect(tsLong.monteCarlo!.robustnessGrade).toBe('A');
  });
});
