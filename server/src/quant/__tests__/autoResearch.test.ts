import { describe, it, expect, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  computeObjectiveScore,
  DEFAULT_RESEARCH_PROGRAM_MD,
  evaluateResearchGates,
  expandParameterGrid,
  parseResearchProgram,
  runAutoResearch,
  type AutoResearchIterationMetrics,
  type ResearchGates,
} from '../autoResearch.js';
import { listAutoResearchRuns } from '../autoResearchLedger.js';
import type { FactorObservation } from '../factorEvaluation.js';
import type { OHLCVData } from '../types.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-engine-unit-'));

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** 生成确定性振荡趋势 K 线序列（带上升波段与回调，触发多笔均线/动量/回归交易） */
function makeSyntheticOhlcv(count = 220, seedShift = 0): OHLCVData[] {
  const bars: OHLCVData[] = [];
  const start = new Date('2025-01-02T00:00:00Z');
  let price = 100;
  for (let i = 0; i < count; i += 1) {
    const dt = new Date(start.getTime() + i * 86_400_000).toISOString().slice(0, 10);
    // 组合长期温和趋势 + 周期性波动，保证均线/动量/均值回归均能触发信号
    const wave = Math.sin((i + seedShift) / 9) * 0.014 + Math.cos((i + seedShift) / 23) * 0.008;
    const drift = 0.0012;
    const ret = drift + wave;
    const open = price;
    const close = Math.max(5, price * (1 + ret));
    const high = Math.max(open, close) * 1.012;
    const low = Math.min(open, close) * 0.988;
    bars.push({
      date: dt,
      open: Number(open.toFixed(2)),
      high: Number(high.toFixed(2)),
      low: Number(low.toFixed(2)),
      close: Number(close.toFixed(2)),
      volume: 100_000 + ((i * 7919) % 50_000),
    });
    price = close;
  }
  return bars;
}

/** 生成确定性多标的强信号截面因子观测面板 */
function makeFactorObservations(days = 40, stocks = 10): FactorObservation[] {
  const obs: FactorObservation[] = [];
  const start = new Date('2025-01-02T00:00:00Z');
  for (let d = 0; d < days; d += 1) {
    const date = new Date(start.getTime() + d * 86_400_000).toISOString().slice(0, 10);
    for (let s = 0; s < stocks; s += 1) {
      const value = s - (stocks - 1) / 2 + Math.sin(d * 0.5 + s) * 0.1;
      const noise = Math.cos(d * 1.7 + s * 2.3) * 0.002;
      const ret5 = 0.006 * value + 0.002 + noise;
      obs.push({
        date,
        symbol: `60000${s}`,
        value,
        returns: { 5: ret5 },
      });
    }
  }
  return obs;
}

describe('parseResearchProgram — 声明式 program.md 解析与校验', () => {
  it('默认模板 DEFAULT_RESEARCH_PROGRAM_MD 零错误解析且展开并去重参数网格', () => {
    const res = parseResearchProgram(DEFAULT_RESEARCH_PROGRAM_MD);
    expect(res.valid).toBe(true);
    expect(res.errors).toEqual([]);
    expect(res.program).not.toBeNull();
    expect(res.program!.objective).toBe('composite');
    expect(res.program!.mode).toBe('strategy');
    expect(res.program!.budget).toEqual({ maxIterations: 8, maxDurationMs: 10000 });
    expect(res.program!.gates.minWalkForwardRatio).toBe(0.5);
    expect(res.program!.gates.maxDrawdown).toBe(25);
    expect(res.program!.gates.requireCscvPass).toBe(true);
    // 4 个显式假设 + 网格 (2×2=4 其中 5/20 与显式重复被去重 → 净增 3) = 7
    expect(res.expandedHypotheses).toBe(7);
    expect(res.warnings.some((w) => w.includes('已去重'))).toBe(true);
  });

  it('支持 YAML frontmatter + 因子表达式假设 + 小数/百分号回撤格式', () => {
    const md = `---
name: 因子自主发现实验室
objective: ic_ir
mode: factor
budget:
  maxIterations: 6
  maxDurationMs: 5000
gates:
  minWalkForwardRatio: 0.4
  maxDrawdown: 0.18
  minDsr: 0.45
  minPsr: 0.55
  minSamples: 20
  requireCscvPass: false
  maxPbo: 0.6
---

## Hypotheses
- id: rev1 | label: 短期反转 | expression: -ret | params: horizon=5
- {"id": "vol_mom", "label": "波动调整动量", "expression": "mean(ret, 5) / (std(ret, 10) + 0.001)", "params": {"horizon": 5}}
`;
    const res = parseResearchProgram(md);
    expect(res.valid).toBe(true);
    expect(res.program!.name).toBe('因子自主发现实验室');
    expect(res.program!.objective).toBe('ic_ir');
    expect(res.program!.mode).toBe('factor');
    expect(res.program!.gates.maxDrawdown).toBe(18);
    expect(res.program!.gates.minPsr).toBe(0.55);
    expect(res.program!.gates.requireCscvPass).toBe(false);
    expect(res.program!.hypotheses.length).toBe(2);
    expect(res.program!.hypotheses[0].expression).toBe('-ret');
  });

  it('支持中文分节标题、函数简写假设、百分比 maxDrawdown 与上限夹紧告警', () => {
    const md = `# 中文计划标题

## 目标
calmar

## 预算
- maxIterations: 500
- maxDurationMs: 999999

## 门禁
- maxDrawdown: 15%
- requireCscvPass: no

## 假设
- ma_cross(shortPeriod=5, longPeriod=15)
- momentum(lookback=10, buyThreshold=3, sellThreshold=-2)

## 参数网格
- strategyType: ma_cross
- shortPeriod: [10, 20]
- longPeriod: [15, 30]
`;
    const res = parseResearchProgram(md);
    expect(res.valid).toBe(true);
    expect(res.program!.name).toBe('中文计划标题');
    expect(res.program!.objective).toBe('calmar');
    expect(res.program!.budget.maxIterations).toBe(100);
    expect(res.program!.budget.maxDurationMs).toBe(60_000);
    expect(res.program!.gates.maxDrawdown).toBe(15);
    expect(res.program!.gates.requireCscvPass).toBe(false);
    // shortPeriod=20 >= longPeriod=15 应被网格跳过并产生告警
    expect(res.warnings.some((w) => w.includes('非法均线组合'))).toBe(true);
  });

  it('对空内容、非法字段、非法 DSL 表达式和空假设返回明确错误', () => {
    expect(parseResearchProgram('   ').valid).toBe(false);

    const badMd = `# Bad Plan
objective: magic
mode: quantum
## Budget
- maxIterations: 0
- maxDurationMs: 10
## Gates
- minWalkForwardRatio: -1
- maxDrawdown: 150
- minDsr: 2
- minPsr: -0.2
- minSamples: 2
- requireCscvPass: maybe
- maxPbo: 0
## Hypotheses
- id: bad_expr | kind: factor | expression: eval(close)
- id: bad_st | type: unknown_strat | params: a=1
`;
    const res = parseResearchProgram(badMd);
    expect(res.valid).toBe(false);
    expect(res.program).toBeNull();
    expect(res.errors.length).toBeGreaterThanOrEqual(8);
    expect(res.errors.some((e) => e.includes('objective'))).toBe(true);
    expect(res.errors.some((e) => e.includes('表达式非法'))).toBe(true);

    const noHyp = parseResearchProgram('# Only Header\nobjective: sharpe\n');
    expect(noHyp.valid).toBe(false);
    expect(noHyp.errors.some((e) => e.includes('至少需要一个有效假设'))).toBe(true);
  });

  it('expandParameterGrid 按参数名字典序确定性展开', () => {
    const warnings: string[] = [];
    const list = expandParameterGrid(
      { strategyType: 'ma_cross', params: { longPeriod: [20, 30], shortPeriod: [5, 25] } },
      warnings,
    );
    expect(list.length).toBe(3); // (5,20), (5,30), (25,30); skips (25,20)
    expect(warnings.length).toBe(1);
    expect(list[0].params).toEqual({ longPeriod: 20, shortPeriod: 5 });
  });
});

describe('computeObjectiveScore & evaluateResearchGates', () => {
  const sampleMetrics: AutoResearchIterationMetrics = {
    objectiveScore: 0,
    sharpeRatio: 1.5,
    calmarRatio: 2.0,
    icIr: 0.8,
    icMean: 0.04,
    walkForwardRatio: 0.7,
    walkForwardFolds: 3,
    maxDrawdown: 12,
    annualizedReturn: 24,
    totalReturn: 50,
    psr: 0.9,
    dsr: 0.8,
    cscvPbo: 0.25,
    samples: 120,
    tradeCount: 10,
  };

  const gates: ResearchGates = {
    minWalkForwardRatio: 0.5,
    maxDrawdown: 20,
    minDsr: 0.6,
    minPsr: 0.7,
    minSamples: 50,
    requireCscvPass: true,
    maxPbo: 0.5,
  };

  it('四个目标函数口径确定且有限', () => {
    expect(computeObjectiveScore('sharpe', sampleMetrics)).toBe(1.5);
    expect(computeObjectiveScore('ic_ir', sampleMetrics)).toBe(0.8);
    expect(computeObjectiveScore('calmar', sampleMetrics)).toBe(2.0);
    expect(computeObjectiveScore('composite', sampleMetrics)).toBeGreaterThan(0);
    expect(computeObjectiveScore('ic_ir', { ...sampleMetrics, icIr: null })).toBe(
      sampleMetrics.sharpeRatio,
    );
  });

  it('全部门禁达标返回空失败列表，逐项击穿时返回精确原因', () => {
    expect(evaluateResearchGates(sampleMetrics, gates)).toEqual([]);

    const bad: AutoResearchIterationMetrics = {
      ...sampleMetrics,
      samples: 10,
      walkForwardRatio: 0.2,
      maxDrawdown: 35,
      dsr: 0.3,
      psr: 0.4,
      cscvPbo: 0.75,
    };
    const failures = evaluateResearchGates(bad, gates);
    expect(failures.length).toBe(6);
    expect(failures.some((f) => f.includes('有效样本不足'))).toBe(true);
    expect(failures.some((f) => f.includes('Walk-Forward'))).toBe(true);
    expect(failures.some((f) => f.includes('最大回撤超限'))).toBe(true);
    expect(failures.some((f) => f.includes('DSR 未达标'))).toBe(true);
    expect(failures.some((f) => f.includes('PSR 未达标'))).toBe(true);
    expect(failures.some((f) => f.includes('CSCV 过拟合概率超限'))).toBe(true);

    const nullCscvFailures = evaluateResearchGates({ ...sampleMetrics, cscvPbo: null }, gates);
    expect(nullCscvFailures).toEqual([expect.stringContaining('CSCV 检验样本不足')]);
  });
});

describe('runAutoResearch — 策略与因子有界研究循环', () => {
  it('使用真实回测/Walk-Forward/DSR/CSCV 确定性执行策略循环并落盘双格式台账', () => {
    const ohlcv = makeSyntheticOhlcv(220);
    const ledgerPath = path.join(tmpDir, 'strat-run.json');
    const mdPath = path.join(tmpDir, 'strat-run.md');

    const md = `# 策略离线测试
objective: composite
## Budget
- maxIterations: 4
- maxDurationMs: 10000
## Gates
- minWalkForwardRatio: 0
- maxDrawdown: 80
- minDsr: 0
- minPsr: 0
- minSamples: 30
- requireCscvPass: false
## Hypotheses
- id: h1 | label: MA 5/20 | type: ma_cross | params: shortPeriod=5, longPeriod=20
- id: h2 | label: MA 8/25 | type: ma_cross | params: shortPeriod=8, longPeriod=25
- id: h3 | label: MOM 15 | type: momentum | params: lookback=15, buyThreshold=3, sellThreshold=-2
- id: h4 | label: MR 15 | type: mean_reversion | params: maPeriod=15, buyDeviation=-3, sellDeviation=3
`;

    const r1 = runAutoResearch({
      program: md,
      stockCode: '600519',
      ohlcv,
      ledgerOptions: { ledgerPath },
    });
    const r2 = runAutoResearch({
      program: md,
      stockCode: '600519',
      ohlcv,
      dryRun: true,
      ledgerOptions: { ledgerPath },
    });

    expect(r1.ledgerSaved).toBe(true);
    expect(r2.ledgerSaved).toBe(false);
    expect(r1.summary.evaluated).toBe(4);
    expect(r1.summary.stopReason).toBe('completed');
    expect(r1.cscv).not.toBeNull();
    expect(r1.cscv!.numStrategies).toBe(4);
    expect(r1.iterations.map((i) => i.metrics)).toEqual(r2.iterations.map((i) => i.metrics));
    expect(fs.existsSync(ledgerPath)).toBe(true);
    expect(fs.existsSync(mdPath)).toBe(true);
    expect(listAutoResearchRuns({ ledgerPath }).length).toBe(1);
    expect(r1.markdownReport).toContain('策略离线测试');
  });

  it('显式 keep/discard 晋升逻辑：未达门禁淘汰、达标晋升、弱于现任淘汰', () => {
    const md = `# 门禁与晋升决策测试
objective: sharpe
## Budget
- maxIterations: 5
- maxDurationMs: 10000
## Gates
- minWalkForwardRatio: 0.5
- maxDrawdown: 20
- minDsr: 0.6
- minSamples: 50
- requireCscvPass: true
- maxPbo: 0.5
## Hypotheses
- id: h_fail_dd | label: 回撤超标 | type: ma_cross | params: shortPeriod=3, longPeriod=10
- id: h_base | label: 稳健基线 | type: ma_cross | params: shortPeriod=5, longPeriod=20
- id: h_worse | label: 达标但弱于基线 | type: ma_cross | params: shortPeriod=6, longPeriod=24
- id: h_best | label: 超越基线晋升 | type: ma_cross | params: shortPeriod=10, longPeriod=30
`;

    const table: Record<string, { sharpe: number; dd: number; pbo: number }> = {
      h_fail_dd: { sharpe: 2.5, dd: 32, pbo: 0.2 },
      h_base: { sharpe: 1.2, dd: 12, pbo: 0.2 },
      h_worse: { sharpe: 1.0, dd: 10, pbo: 0.2 },
      h_best: { sharpe: 1.9, dd: 11, pbo: 0.15 },
    };

    const res = runAutoResearch({
      program: md,
      dryRun: true,
      evaluator: ({ hypothesis }) => {
        const cfg = table[hypothesis.id];
        return {
          metrics: {
            sharpeRatio: cfg.sharpe,
            calmarRatio: cfg.sharpe * 1.2,
            icIr: null,
            icMean: null,
            walkForwardRatio: 0.75,
            walkForwardFolds: 3,
            maxDrawdown: cfg.dd,
            annualizedReturn: cfg.sharpe * 12,
            totalReturn: cfg.sharpe * 20,
            psr: 0.9,
            dsr: 0.85,
            cscvPbo: cfg.pbo,
            samples: 120,
            tradeCount: 15,
          },
          dailyReturnSeries: Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? 0.004 : -0.001)),
        };
      },
    });

    expect(res.iterations[0].decision).toBe('discard');
    expect(res.iterations[0].failedGates[0]).toContain('最大回撤超限');
    expect(res.iterations[1].decision).toBe('keep');
    expect(res.iterations[1].promoted).toBe(true);
    expect(res.iterations[2].decision).toBe('discard');
    expect(res.iterations[2].failedGates).toEqual([]);
    expect(res.iterations[2].reason).toContain('未超越现任最优');
    expect(res.iterations[3].decision).toBe('keep');
    expect(res.iterations[3].promoted).toBe(true);
    expect(res.incumbent!.hypothesis.id).toBe('h_best');
    expect(res.summary.kept).toBe(2);
    expect(res.summary.discarded).toBe(2);
  });

  it('严格执行 maxIterations 与 maxDurationMs 预算停止条件', () => {
    const mdIter = `# 迭代上限测试
objective: sharpe
## Budget
- maxIterations: 2
- maxDurationMs: 10000
## Gates
- minWalkForwardRatio: 0
- maxDrawdown: 50
- minDsr: 0
- minSamples: 10
- requireCscvPass: false
## Hypotheses
- id: h1 | type: ma_cross | params: shortPeriod=5, longPeriod=20
- id: h2 | type: ma_cross | params: shortPeriod=6, longPeriod=20
- id: h3 | type: ma_cross | params: shortPeriod=7, longPeriod=20
`;
    const rIter = runAutoResearch({
      program: mdIter,
      dryRun: true,
      evaluator: () => ({
        metrics: {
          sharpeRatio: 1,
          calmarRatio: 1,
          icIr: null,
          icMean: null,
          walkForwardRatio: 0.8,
          walkForwardFolds: 2,
          maxDrawdown: 10,
          annualizedReturn: 10,
          totalReturn: 10,
          psr: 0.8,
          dsr: 0.7,
          samples: 50,
          tradeCount: 5,
        },
      }),
    });
    expect(rIter.summary.evaluated).toBe(2);
    expect(rIter.summary.stopReason).toBe('budget_iterations');

    // 注入时钟：每调用一次推进 60ms，第 2 轮触发 maxDurationMs=100 截断
    let tick = 1000;
    const mdDur = mdIter
      .replace('maxIterations: 2', 'maxIterations: 10')
      .replace('maxDurationMs: 10000', 'maxDurationMs: 100');
    const rDur = runAutoResearch({
      program: mdDur,
      dryRun: true,
      now: () => {
        tick += 60;
        return tick;
      },
      evaluator: () => ({
        metrics: {
          sharpeRatio: 1,
          calmarRatio: 1,
          icIr: null,
          icMean: null,
          walkForwardRatio: 0.8,
          walkForwardFolds: 2,
          maxDrawdown: 10,
          annualizedReturn: 10,
          totalReturn: 10,
          psr: 0.8,
          dsr: 0.7,
          samples: 50,
          tradeCount: 5,
        },
      }),
    });
    expect(rDur.summary.stopReason).toBe('budget_duration');
    expect(rDur.summary.evaluated).toBeLessThan(3);
  });

  it('支持因子模式（截面 observations 与多标的 panel + 受限 DSL 表达式）', () => {
    const obs = makeFactorObservations(40, 10);
    const factorMd = `# 截面因子筛选
objective: ic_ir
mode: factor
## Budget
- maxIterations: 4
- maxDurationMs: 10000
## Gates
- minWalkForwardRatio: 0.3
- maxDrawdown: 50
- minDsr: 0.5
- minSamples: 50
- requireCscvPass: false
## Hypotheses
- id: f_pos | label: 正向因子 | kind: factor | params: horizon=5, direction=1, winsorize=1
- id: f_neg | label: 反向因子 | kind: factor | params: horizon=5, direction=-1
`;
    const rObs = runAutoResearch({ program: factorMd, observations: obs, dryRun: true });
    expect(rObs.mode).toBe('factor');
    expect(rObs.summary.evaluated).toBe(2);
    expect(rObs.iterations[0].metrics.icIr).not.toBeNull();
    expect(rObs.iterations[0].metrics.icIr!).toBeGreaterThan(0);
    expect(rObs.iterations[0].decision).toBe('keep');
    expect(rObs.iterations[1].decision).toBe('discard');

    // 多标的 panel + DSL 表达式
    const panel = Array.from({ length: 6 }, (_, idx) => ({
      symbol: `60001${idx}`,
      bars: makeSyntheticOhlcv(80, idx * 3),
    }));
    const exprMd = `# DSL 因子挖掘
objective: ic_ir
mode: factor
## Gates
- minWalkForwardRatio: 0
- maxDrawdown: 90
- minDsr: 0
- minSamples: 20
- requireCscvPass: false
## Hypotheses
- id: e1 | label: 5日均收益 | expression: mean(ret, 5) | params: horizon=5
- id: e2 | label: 负日收益反转 | expression: -ret | params: horizon=5
`;
    const rPanel = runAutoResearch({ program: exprMd, panel, dryRun: true });
    expect(rPanel.summary.evaluated).toBe(2);
    expect(rPanel.iterations[0].metrics.samples).toBeGreaterThan(20);
  });

  it('非法输入抛出明确错误，空假设程序返回 no_hypotheses', () => {
    expect(() => runAutoResearch({ program: '   ', dryRun: true })).toThrow('研究计划解析失败');
    expect(() => runAutoResearch({ ohlcv: makeSyntheticOhlcv(5), dryRun: true })).toThrow(
      '至少 10 根有效 OHLCV',
    );

    const parsed = parseResearchProgram(DEFAULT_RESEARCH_PROGRAM_MD).program!;
    const emptyRes = runAutoResearch({
      program: { ...parsed, hypotheses: [] },
      dryRun: true,
    });
    expect(emptyRes.summary.stopReason).toBe('no_hypotheses');
    expect(emptyRes.incumbent).toBeNull();
  });
});
