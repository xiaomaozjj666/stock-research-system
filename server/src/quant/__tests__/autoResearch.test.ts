import { describe, it, expect, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { sharpeRatioAnalyzer } from '../analyzers.js';
import {
  computeObjectiveScore,
  computeProgramHash,
  DEFAULT_RESEARCH_GATES,
  DEFAULT_RESEARCH_PROGRAM_MD,
  evaluateResearchGates,
  expandParameterGrid,
  parseResearchProgram,
  runAutoResearch,
  type AutoResearchIterationMetrics,
  type ResearchGates,
} from '../autoResearch.js';
import {
  countPriorAutoResearchTrials,
  countPriorHoldoutEvaluations,
  listAutoResearchRuns,
  MAX_AUTO_RESEARCH_RUNS,
  recordAutoResearchRun,
  resetAutoResearchLedgerCache,
  type AutoResearchRunInput,
} from '../autoResearchLedger.js';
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
    // 全新台账上的演练：没有任何历史试验，与 r1 逐指标一致（同输入同结果的确定性）
    const r2 = runAutoResearch({
      program: md,
      stockCode: '600519',
      ohlcv,
      dryRun: true,
      ledgerOptions: { ledgerPath: path.join(tmpDir, 'strat-run-fresh.json') },
    });
    // 同一台账上的再次运行：r1 已入账 4 次试验，本轮 DSR 按累计试验数校正（只会更保守）
    const r3 = runAutoResearch({
      program: md,
      stockCode: '600519',
      ohlcv,
      dryRun: true,
      ledgerOptions: { ledgerPath },
    });

    expect(r1.ledgerSaved).toBe(true);
    expect(r2.ledgerSaved).toBe(false);
    expect(r3.ledgerSaved).toBe(false);
    expect(r1.summary.evaluated).toBe(4);
    expect(r1.summary.stopReason).toBe('completed');
    expect(r1.cscv).not.toBeNull();
    expect(r1.cscv!.numStrategies).toBe(4);
    expect(r1.iterations.map((i) => i.metrics)).toEqual(r2.iterations.map((i) => i.metrics));
    // r3 与 r1 除 DSR 外逐指标一致；DSR 随累计试验数增加而不升
    // （composite 目标分含 DSR 项，故 objectiveScore 同样随之下降，比较时一并排除）
    const zeroDsr = (m: AutoResearchIterationMetrics) => ({ ...m, dsr: 0, objectiveScore: 0 });
    expect(r3.iterations.map((i) => zeroDsr(i.metrics))).toEqual(
      r1.iterations.map((i) => zeroDsr(i.metrics)),
    );
    r3.iterations.forEach((it, k) => {
      expect(it.metrics.dsr).toBeLessThanOrEqual(r1.iterations[k].metrics.dsr);
      expect(it.metrics.objectiveScore).toBeLessThanOrEqual(
        r1.iterations[k].metrics.objectiveScore,
      );
    });
    expect(r1.iterations.map((i) => i.trialsSoFar)).toEqual([1, 2, 3, 4]);
    expect(r3.iterations.map((i) => i.trialsSoFar)).toEqual([5, 6, 7, 8]);
    expect(fs.existsSync(ledgerPath)).toBe(true);
    expect(fs.existsSync(mdPath)).toBe(true);
    expect(listAutoResearchRuns({ ledgerPath }).length).toBe(1);
    expect(r1.markdownReport).toContain('策略离线测试');
  });

  it('完整候选池终态复核：未达门禁淘汰，只有最终最优候选保留并晋升', () => {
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
    expect(res.iterations[1].decision).toBe('discard');
    expect(res.iterations[1].promoted).toBe(false);
    expect(res.iterations[1].failedGates).toEqual([]);
    expect(res.iterations[2].decision).toBe('discard');
    expect(res.iterations[2].failedGates).toEqual([]);
    expect(res.iterations[2].reason).toContain('未超越最终最优');
    expect(res.iterations[3].decision).toBe('keep');
    expect(res.iterations[3].promoted).toBe(true);
    expect(res.incumbent!.hypothesis.id).toBe('h_best');
    expect(res.summary.kept).toBe(1);
    expect(res.summary.discarded).toBe(3);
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
    // 空假设也留下预注册指纹（声明了什么、准备了哪份数据）
    expect(emptyRes.registration.candidateIds).toEqual([]);
    expect(emptyRes.registration.programHash).toMatch(/^[0-9a-f]{64}$/);
    expect(emptyRes.registration.dataRange).toBeNull();
  });
});

// ============================================================
// 预注册可复核 / 累计试验计数 / 稳健性门禁
//（思路借鉴 PrismQuant，Apache-2.0；仅借设计，未复制代码或文本）
// ============================================================

/** 宽松门禁：不因既有门禁淘汰候选，便于单独观察稳健性门禁 */
const PERMISSIVE_GATES_MD = `## Gates
- minWalkForwardRatio: 0
- maxDrawdown: 100
- minDsr: 0
- minPsr: 0
- minSamples: 10
- requireCscvPass: false
`;

describe('稳健性门禁的声明与判定', () => {
  /** 既有七项门禁全放宽，作为新增门禁的对照底座 */
  const off: ResearchGates = {
    minWalkForwardRatio: 0,
    maxDrawdown: 100,
    minDsr: 0,
    minPsr: 0,
    minSamples: 4,
    requireCscvPass: false,
    maxPbo: 1,
  };
  const base: AutoResearchIterationMetrics = {
    objectiveScore: 0,
    sharpeRatio: 1.5,
    calmarRatio: 2,
    icIr: null,
    icMean: null,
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
    benchmarkSharpe: 0.8,
    sharpeExcess: 0.7,
    delayedSharpe: 1.2,
    delayRetention: 0.6,
    stressedSharpe: 1.0,
  };

  it('默认关闭：未声明时既有七项门禁的判定不变，默认模板则启用三道稳健性门禁', () => {
    expect(evaluateResearchGates(base, off)).toEqual([]);
    expect(evaluateResearchGates({ ...base, sharpeExcess: -5 }, off)).toEqual([]);
    expect(DEFAULT_RESEARCH_GATES.requireBeatBenchmark).toBeUndefined();
    expect(DEFAULT_RESEARCH_GATES.minDelayRetention).toBeUndefined();
    expect(DEFAULT_RESEARCH_GATES.costStressBps).toBeUndefined();
    const template = parseResearchProgram(DEFAULT_RESEARCH_PROGRAM_MD);
    expect(template.valid).toBe(true);
    expect(template.program!.gates).toMatchObject({
      requireBeatBenchmark: true,
      minDelayRetention: 0.5,
      costStressBps: 10,
    });
  });

  it('跑赢基准：夏普超额须严格大于下限（下限 0 = 严格跑赢，负值 = 允许最多落后该幅度）', () => {
    const on: ResearchGates = { ...off, requireBeatBenchmark: true };
    expect(evaluateResearchGates(base, on)).toEqual([]);
    // 持平：夏普与基准相等 ⇔ sharpeExcess = 0（真实指标恒自洽，这里按同一口径构造）
    const tie = { ...base, sharpeRatio: base.benchmarkSharpe as number, sharpeExcess: 0 };
    expect(evaluateResearchGates(tie, on)).toEqual([expect.stringContaining('未跑赢买入持有基准')]);
    expect(evaluateResearchGates(base, { ...on, minSharpeExcess: 1 })).toEqual([
      expect.stringContaining('需 > 1'),
    ]);
    // 允许落后 0.5：落后 0.2 通过，落后 0.7 淘汰
    const lenient: ResearchGates = { ...on, minSharpeExcess: -0.5 };
    expect(
      evaluateResearchGates({ ...base, sharpeExcess: -0.2, sharpeRatio: 0.6 }, lenient),
    ).toEqual([]);
    expect(
      evaluateResearchGates({ ...base, sharpeRatio: 0.1, sharpeExcess: -0.7 }, lenient),
    ).toEqual([expect.stringContaining('未跑赢买入持有基准')]);
  });

  it('执行延迟稳健性与成本压力：各自与下限比较，逐项给出精确原因', () => {
    const on: ResearchGates = { ...off, minDelayRetention: 0.5, costStressBps: 10 };
    expect(evaluateResearchGates(base, on)).toEqual([]);
    const weak = { ...base, delayRetention: 0.3, stressedSharpe: 0.5 }; // 加压后落后基准 0.3
    const failures = evaluateResearchGates(weak, on);
    expect(failures).toHaveLength(2);
    expect(failures[0]).toContain('执行延迟一日后夏普超额保留率未达标');
    expect(failures[1]).toContain('成本压力（单边 +10bps）下未跑赢基准');
    // 只提高成本压力下限 → 0.2 的加压超额不够
    expect(evaluateResearchGates(base, { ...on, minStressedSharpeExcess: 0.5 })).toEqual([
      expect.stringContaining('成本压力'),
    ]);
  });

  it('因子模式下稳健性门禁不生效；解析时给出不适用告警', () => {
    const on: ResearchGates = { ...off, requireBeatBenchmark: true, minDelayRetention: 0.9 };
    expect(
      evaluateResearchGates({ ...base, sharpeExcess: -5, delayRetention: 0 }, on, 'factor'),
    ).toEqual([]);
    const parsed = parseResearchProgram(
      `# 因子计划\nmode: factor\n${PERMISSIVE_GATES_MD}- requireBeatBenchmark: true\n## Hypotheses\n- id: f1 | kind: factor | expression: -ret\n`,
    );
    expect(parsed.valid).toBe(true);
    expect(parsed.warnings.some((w) => w.includes('仅适用于策略模式'))).toBe(true);
  });

  it('门禁启用但指标缺失时按未通过处理（fail-closed），不因缺数据而放行', () => {
    const on: ResearchGates = {
      ...off,
      requireBeatBenchmark: true,
      minDelayRetention: 0.5,
      costStressBps: 10,
    };
    const noBench: AutoResearchIterationMetrics = { ...base };
    delete noBench.benchmarkSharpe;
    expect(evaluateResearchGates(noBench, on)).toEqual([
      expect.stringContaining('稳健性门禁缺少买入持有基准夏普'),
    ]);
    const noDelay: AutoResearchIterationMetrics = { ...base };
    delete noDelay.delayRetention;
    expect(evaluateResearchGates(noDelay, on)).toEqual([
      expect.stringContaining('执行延迟稳健性无法判定'),
    ]);
    const noStress: AutoResearchIterationMetrics = { ...base };
    delete noStress.stressedSharpe;
    expect(evaluateResearchGates(noStress, on)).toEqual([
      expect.stringContaining('成本压力稳健性无法判定'),
    ]);
  });

  it('解析新增门禁与累计试验预算键；非法值逐项给出明确错误', () => {
    const hypotheses = '## Hypotheses\n- ma_cross(shortPeriod=5, longPeriod=20)\n';
    const ok = parseResearchProgram(
      `# 稳健性门禁解析\nobjective: sharpe\n## Budget\n- maxIterations: 4\n- maxDurationMs: 10000\n- maxCumulativeTrials: 60\n${PERMISSIVE_GATES_MD}- requireBeatBenchmark: true\n- minSharpeExcess: 0.3\n- minDelayRetention: 0.5\n- costStressBps: 10\n- minStressedSharpeExcess: 0.1\n${hypotheses}`,
    );
    expect(ok.valid).toBe(true);
    expect(ok.program!.budget.maxCumulativeTrials).toBe(60);
    expect(ok.program!.gates).toMatchObject({
      requireBeatBenchmark: true,
      minSharpeExcess: 0.3,
      minDelayRetention: 0.5,
      costStressBps: 10,
      minStressedSharpeExcess: 0.1,
    });

    const bad = parseResearchProgram(
      `# 非法稳健性门禁\nobjective: sharpe\n## Budget\n- maxCumulativeTrials: 0\n## Gates\n- requireBeatBenchmark: maybe\n- minSharpeExcess: 99\n- minDelayRetention: 1.5\n- costStressBps: 0\n- minStressedSharpeExcess: -99\n${hypotheses}`,
    );
    expect(bad.valid).toBe(false);
    for (const key of [
      'maxCumulativeTrials',
      'requireBeatBenchmark',
      'minSharpeExcess',
      'minDelayRetention',
      'costStressBps',
      'minStressedSharpeExcess',
    ]) {
      expect(bad.errors.some((e) => e.includes(key))).toBe(true);
    }
  });
});

describe('runAutoResearch — 预注册指纹、累计试验与稳健性指标', () => {
  /** 确定性伪随机（LCG）：同一 seed 同一序列，失败可精确复现 */
  function lcg(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s / 4294967296;
    };
  }

  /** 由收盘价函数生成日线（open = 前收，含小幅上下影线与确定性成交量） */
  function seriesOf(count: number, closeAt: (i: number) => number): OHLCVData[] {
    const out: OHLCVData[] = [];
    const startMs = new Date('2025-01-02T00:00:00Z').getTime();
    let prev = closeAt(0);
    for (let i = 0; i < count; i += 1) {
      const close = closeAt(i);
      out.push({
        date: new Date(startMs + i * 86_400_000).toISOString().slice(0, 10),
        open: prev,
        close,
        high: Math.max(prev, close) * 1.004,
        low: Math.min(prev, close) * 0.996,
        volume: 200_000 + ((i * 3571) % 90_000),
      });
      prev = close;
    }
    return out;
  }

  /** 从首根起一路上行的小噪声行情：短均线始终在长均线上方 → 均线策略全程不成交 */
  function steadyUptrend(count = 200): OHLCVData[] {
    const rnd = lcg(3);
    return seriesOf(count, (i) => 100 * Math.pow(1.0015, i) * (1 + (rnd() - 0.5) * 0.004));
  }

  const addDays = (date: string, days: number): string =>
    new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);

  it('不跑赢买入持有基准的候选被淘汰，并给出精确原因', () => {
    const ohlcv = steadyUptrend();
    const md = `# 跑赢基准门禁\nobjective: sharpe\n${PERMISSIVE_GATES_MD}- requireBeatBenchmark: true\n## Hypotheses\n- id: h1 | type: ma_cross | params: shortPeriod=5, longPeriod=20\n`;
    const r = runAutoResearch({ program: md, stockCode: '600519', ohlcv, dryRun: true });
    const m = r.iterations[0].metrics;
    // 基准夏普可由同一分析器独立复算
    const expected = sharpeRatioAnalyzer.compute({
      equityCurve: ohlcv.map((b) => ({ date: b.date, value: (b.close / ohlcv[0].close) * 100 })),
      trades: [],
      costRate: 0,
    });
    expect(expected).toBeGreaterThan(1);
    // 全程不成交：策略夏普为 0，而买入持有在单边上行里夏普显著为正
    expect(m.tradeCount).toBe(0);
    expect(m.sharpeRatio).toBe(0);
    expect(m.benchmarkSharpe).toBeCloseTo(expected, 3);
    expect(m.sharpeExcess).toBeCloseTo(-expected, 3);
    expect(r.iterations[0].decision).toBe('discard');
    expect(r.iterations[0].failedGates).toEqual([expect.stringContaining('未跑赢买入持有基准')]);
    expect(r.incumbent).toBeNull();
  });

  it('启用延迟/成本压力门禁时产出对应稳健性指标，且判定与指标自洽', () => {
    const cyc = seriesOf(220, (i) => 100 + 25 * Math.sin((2 * Math.PI * i) / 40) + 0.02 * i);
    const md = `# 稳健性指标\nobjective: sharpe\n${PERMISSIVE_GATES_MD}- requireBeatBenchmark: true\n- minDelayRetention: 0.5\n- costStressBps: 10\n## Hypotheses\n- id: h1 | type: ma_cross | params: shortPeriod=5, longPeriod=20\n- id: h2 | type: momentum | params: lookback=20, buyThreshold=2, sellThreshold=-2\n- id: h3 | type: mean_reversion | params: maPeriod=20, buyDeviation=-3, sellDeviation=3\n`;
    const r = runAutoResearch({ program: md, stockCode: '600519', ohlcv: cyc, dryRun: true });
    expect(r.summary.evaluated).toBe(3);
    let traded = 0;
    for (const it of r.iterations) {
      const m = it.metrics;
      const bench = m.benchmarkSharpe as number;
      const excess = m.sharpeExcess as number;
      const retention = m.delayRetention;
      const stressedExcess = (m.stressedSharpe as number) - bench;
      expect(Number.isFinite(bench)).toBe(true);
      expect(Number.isFinite(m.delayedSharpe)).toBe(true);
      expect(Number.isFinite(m.stressedSharpe)).toBe(true);
      if (excess > 0) {
        expect(typeof retention).toBe('number');
        expect(retention as number).toBeGreaterThanOrEqual(0);
      } else {
        // 原超额 ≤ 0：「超额保留率」无定义，记 null 且延迟门禁不适用
        expect(retention).toBeNull();
      }
      if (m.tradeCount > 0) traded += 1;
      expect(m.sharpeExcess).toBeCloseTo(m.sharpeRatio - bench, 3);
      const has = (keyword: string): boolean => it.failedGates.some((f) => f.includes(keyword));
      // 判定与指标自洽：不押注某段行情的结果，只核对「指标越线 ⟺ 给出对应原因」
      expect(has('未跑赢买入持有基准')).toBe(!(excess > 0));
      expect(has('执行延迟一日后')).toBe(retention !== null && (retention as number) < 0.5);
      expect(has('成本压力')).toBe(!(stressedExcess > 0));
    }
    expect(traded).toBeGreaterThan(0);
  });

  it('只开延迟门禁且候选本就没有超额时：保留率记 null、门禁不适用（不误报为延迟失效）', () => {
    const md = `# 无超额时的延迟门禁\nobjective: sharpe\n${PERMISSIVE_GATES_MD}- minDelayRetention: 0.5\n## Hypotheses\n- id: h1 | type: ma_cross | params: shortPeriod=5, longPeriod=20\n`;
    const r = runAutoResearch({
      program: md,
      stockCode: '600519',
      ohlcv: steadyUptrend(),
      dryRun: true,
    });
    const m = r.iterations[0].metrics;
    expect(m.sharpeExcess as number).toBeLessThan(0);
    expect(m.delayRetention).toBeNull();
    expect(r.iterations[0].failedGates).toEqual([]);
  });

  it('门禁关闭时不做额外重跑：稳健性指标为 null，仅基准夏普总是计算', () => {
    const md = `# 关闭稳健性门禁\nobjective: sharpe\n${PERMISSIVE_GATES_MD}## Hypotheses\n- id: h1 | type: ma_cross | params: shortPeriod=5, longPeriod=20\n`;
    const r = runAutoResearch({
      program: md,
      stockCode: '600519',
      ohlcv: steadyUptrend(),
      dryRun: true,
    });
    const m = r.iterations[0].metrics;
    expect(m.benchmarkSharpe).toBeGreaterThan(1);
    expect(m.delayedSharpe).toBeNull();
    expect(m.delayRetention).toBeNull();
    expect(m.stressedSharpe).toBeNull();
    // 门禁关闭时即使跑不赢基准也不淘汰（既有行为）
    expect(r.iterations[0].failedGates).toEqual([]);
    expect(r.iterations[0].decision).toBe('keep');
  });

  it('DSR 在完整候选池终态统一使用最终搜索次数，同台账重跑后逐项更低', () => {
    const ledgerPath = path.join(tmpDir, 'dsr-cumulative.json');
    const ohlcv = steadyUptrend();
    const md = `# DSR 累计试验\nobjective: sharpe\n${PERMISSIVE_GATES_MD}## Hypotheses\n- id: a | type: ma_cross | params: shortPeriod=5, longPeriod=20\n- id: b | type: ma_cross | params: shortPeriod=6, longPeriod=24\n- id: c | type: ma_cross | params: shortPeriod=8, longPeriod=30\n- id: d | type: ma_cross | params: shortPeriod=10, longPeriod=40\n`;
    const input = { program: md, stockCode: '600519', ohlcv, ledgerOptions: { ledgerPath } };
    const first = runAutoResearch(input);
    const second = runAutoResearch({ ...input, dryRun: true });

    const dsr1 = first.iterations.map((i) => i.metrics.dsr);
    const dsr2 = second.iterations.map((i) => i.metrics.dsr);
    // 四个候选的夏普均为 0，终态统一按 N=4 复算；不得让先评估者占 N 较小的便宜。
    expect(new Set(dsr1).size).toBe(1);
    expect(dsr1[0]).toBeLessThan(0.5);
    // 同台账重跑：终态 N 从 4 增至 8 → 每一项都低于首轮；PSR 与 N 无关，保持不变。
    for (let k = 0; k < dsr1.length; k += 1) {
      expect(dsr2[k]).toBeLessThan(dsr1[k]);
      expect(second.iterations[k].metrics.psr).toBe(first.iterations[k].metrics.psr);
    }
    expect(first.iterations.map((i) => i.trialsSoFar)).toEqual([1, 2, 3, 4]);
    expect(second.iterations.map((i) => i.trialsSoFar)).toEqual([5, 6, 7, 8]);
  });

  it('累计试验预算：同一标的历史试验计入，用尽即以 budget_trials 停止；换标的或换不重叠数据不受影响', () => {
    const ledgerPath = path.join(tmpDir, 'trial-budget.json');
    const ohlcv = makeSyntheticOhlcv(220);
    const md = `# 累计试验预算\nobjective: sharpe\n## Budget\n- maxIterations: 10\n- maxDurationMs: 10000\n- maxCumulativeTrials: 6\n${PERMISSIVE_GATES_MD}## Hypotheses\n- id: a | type: ma_cross | params: shortPeriod=5, longPeriod=20\n- id: b | type: ma_cross | params: shortPeriod=6, longPeriod=24\n- id: c | type: ma_cross | params: shortPeriod=8, longPeriod=30\n- id: d | type: ma_cross | params: shortPeriod=10, longPeriod=40\n`;
    const input = {
      program: md,
      ohlcv,
      stockCode: '600519',
      ledgerOptions: { ledgerPath },
    };
    const first = runAutoResearch(input);
    expect(first.registration.priorTrials).toBe(0);
    expect(first.registration.candidateIds).toEqual(['a', 'b', 'c', 'd']);
    expect(first.summary).toMatchObject({ evaluated: 4, stopReason: 'completed' });
    expect(first.registration.cumulativeTrials).toBe(4);

    // 历史 4 + 本轮最多 2 = 6：评估到上限即停，未评估的候选不进入本轮
    const second = runAutoResearch(input);
    expect(second.registration.priorTrials).toBe(4);
    expect(second.summary).toMatchObject({ evaluated: 2, stopReason: 'budget_trials' });
    expect(second.iterations.map((i) => i.trialsSoFar)).toEqual([5, 6]);
    expect(second.registration.cumulativeTrials).toBe(6);

    // 预算已用尽：一个都不评估
    const third = runAutoResearch({ ...input, dryRun: true });
    expect(third.summary).toMatchObject({ evaluated: 0, stopReason: 'budget_trials' });
    expect(third.incumbent).toBeNull();
    expect(third.markdownReport).toContain('历史 6 + 本次 0 = 6');

    // 换标的：独立计数
    const otherStock = runAutoResearch({ ...input, stockCode: '000001', dryRun: true });
    expect(otherStock.registration.priorTrials).toBe(0);
    expect(otherStock.summary.evaluated).toBe(4);

    // 换一段不重叠的数据：是对新样本的独立检验，不被旧账拖累
    const laterData = ohlcv.map((b) => ({ ...b, date: addDays(b.date, 400) }));
    const later = runAutoResearch({ ...input, ohlcv: laterData, dryRun: true });
    expect(later.registration.priorTrials).toBe(0);
    expect(later.summary.evaluated).toBe(4);

    // 台账里的运行记录携带 registration（按时间倒序：second 在前）
    const stored = listAutoResearchRuns({ ledgerPath });
    expect(stored).toHaveLength(2);
    expect(stored[0].registration).toEqual(second.registration);
    expect(stored[1].registration).toEqual(first.registration);
  });

  it('预注册指纹入账：与 Markdown 排版无关、与语义相关；数据改动一根 K 线指纹即变', () => {
    const md = `# 指纹测试\nobjective: composite\n## Budget\n- maxIterations: 4\n- maxDurationMs: 10000\n## Gates\n- minWalkForwardRatio: 0\n- maxDrawdown: 80\n- minDsr: 0\n- minPsr: 0\n- minSamples: 30\n- requireCscvPass: false\n## Hypotheses\n- id: h1 | label: MA | type: ma_cross | params: shortPeriod=5, longPeriod=20\n- id: h2 | type: momentum | params: lookback=15, buyThreshold=3, sellThreshold=-2\n`;
    const parsed = parseResearchProgram(md).program!;
    const reformatted = md
      .replace(/\n/g, '\r\n')
      .replace('## Gates', '## 门禁')
      .replace('## Hypotheses', '\n\n## 假设\n')
      .replace('- maxIterations: 4', '- maxIterations: 4   ');
    const reparsed = parseResearchProgram(reformatted);
    expect(reparsed.valid).toBe(true);
    expect(reparsed.program).toEqual(parsed);
    expect(computeProgramHash(reparsed.program!)).toBe(computeProgramHash(parsed));
    // 语义改动都会改变指纹：门禁阈值 / 假设参数 / 假设顺序（顺序决定预算截断时谁先被评估）
    expect(
      computeProgramHash(
        parseResearchProgram(md.replace('maxDrawdown: 80', 'maxDrawdown: 70')).program!,
      ),
    ).not.toBe(computeProgramHash(parsed));
    expect(
      computeProgramHash(
        parseResearchProgram(md.replace('shortPeriod=5', 'shortPeriod=7')).program!,
      ),
    ).not.toBe(computeProgramHash(parsed));
    expect(
      computeProgramHash({ ...parsed, hypotheses: [...parsed.hypotheses].reverse() }),
    ).not.toBe(computeProgramHash(parsed));

    const ledgerPath = path.join(tmpDir, 'fingerprint.json');
    const ohlcv = makeSyntheticOhlcv(220);
    const r1 = runAutoResearch({
      program: md,
      stockCode: '600519',
      ohlcv,
      ledgerOptions: { ledgerPath },
    });
    expect(r1.registration.programHash).toMatch(/^[0-9a-f]{64}$/);
    expect(r1.registration.dataFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(r1.registration.dataRange).toEqual({
      start: ohlcv[0].date,
      end: ohlcv[ohlcv.length - 1].date,
      points: ohlcv.length,
    });
    expect(r1.registration.candidateIds).toEqual(['h1', 'h2']);
    expect(r1.markdownReport).toContain('预注册指纹');
    expect(r1.markdownReport).toContain('历史 0 + 本次 2 = 2');
    expect(r1.markdownReport).toContain(ohlcv[0].date);

    // 同一数据再跑（演练）：两个指纹都不变
    const r2 = runAutoResearch({
      program: md,
      stockCode: '600519',
      ohlcv,
      dryRun: true,
      ledgerOptions: { ledgerPath },
    });
    expect(r2.registration.programHash).toBe(r1.registration.programHash);
    expect(r2.registration.dataFingerprint).toBe(r1.registration.dataFingerprint);
    expect(r2.registration.priorTrials).toBe(2);

    // 改动其中一根 K 线的成交量：数据指纹变化，计划指纹不变
    const mutated = ohlcv.map((b, i) => (i === 50 ? { ...b, volume: b.volume + 1 } : b));
    const r3 = runAutoResearch({
      program: md,
      stockCode: '600519',
      ohlcv: mutated,
      dryRun: true,
      ledgerOptions: { ledgerPath },
    });
    expect(r3.registration.dataFingerprint).not.toBe(r1.registration.dataFingerprint);
    expect(r3.registration.programHash).toBe(r1.registration.programHash);
  });

  it('因子模式的预注册：观测面板同样有数据指纹与区间，稳健性指标不适用', () => {
    const obs = makeFactorObservations(40, 10);
    const md = `# 因子指纹\nobjective: ic_ir\nmode: factor\n${PERMISSIVE_GATES_MD}- requireBeatBenchmark: true\n## Hypotheses\n- id: f1 | kind: factor | params: horizon=5, direction=1\n`;
    const r = runAutoResearch({ program: md, observations: obs, dryRun: true });
    expect(r.registration.dataRange).toEqual({
      start: obs[0].date,
      end: obs[obs.length - 1].date,
      points: obs.length,
    });
    expect(r.registration.dataFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(r.iterations[0].metrics.benchmarkSharpe).toBeUndefined();
    expect(r.iterations[0].decision).toBe('keep');
  });

  it('countPriorAutoResearchTrials：旧版无 registration 的记录保守计入，区间不重叠的记录不计入', () => {
    const ledgerPath = path.join(tmpDir, 'prior-trials.json');
    const legacy: AutoResearchRunInput = {
      programName: 'legacy',
      objective: 'sharpe',
      mode: 'strategy',
      stockCode: '600519',
      budget: { maxIterations: 4, maxDurationMs: 10000 },
      gates: { ...DEFAULT_RESEARCH_GATES },
      incumbent: null,
      iterations: [],
      summary: {
        totalCandidates: 3,
        evaluated: 3,
        kept: 0,
        discarded: 3,
        durationMs: 1,
        stopReason: 'completed',
      },
      cscv: null,
    };
    recordAutoResearchRun(legacy, { ledgerPath });
    recordAutoResearchRun(
      {
        ...legacy,
        programName: 'disjoint-range',
        summary: { ...legacy.summary, evaluated: 5 },
        registration: {
          programHash: 'a'.repeat(64),
          candidateIds: [],
          dataFingerprint: null,
          dataRange: { start: '2020-01-01', end: '2020-06-30', points: 120 },
          priorTrials: 0,
          cumulativeTrials: 5,
        },
      },
      { ledgerPath },
    );
    recordAutoResearchRun(
      { ...legacy, programName: 'other-stock', stockCode: '000001' },
      { ledgerPath },
    );
    recordAutoResearchRun({ ...legacy, programName: 'factor-run', mode: 'factor' }, { ledgerPath });

    const in2025 = { start: '2025-01-02', end: '2025-08-10' };
    expect(
      countPriorAutoResearchTrials(
        { mode: 'strategy', stockCode: '600519', dataRange: in2025 },
        { ledgerPath },
      ),
    ).toEqual({ trials: 3, degraded: false });
    // 与 2020 年那段数据重叠 → 两条都计入
    expect(
      countPriorAutoResearchTrials(
        {
          mode: 'strategy',
          stockCode: '600519',
          dataRange: { start: '2020-03-01', end: '2020-09-30' },
        },
        { ledgerPath },
      ),
    ).toEqual({ trials: 8, degraded: false });
    // 不知道本次数据区间 → 全部保守计入
    expect(
      countPriorAutoResearchTrials(
        { mode: 'strategy', stockCode: '600519', dataRange: null },
        { ledgerPath },
      ),
    ).toEqual({ trials: 8, degraded: false });
    expect(
      countPriorAutoResearchTrials(
        { mode: 'strategy', stockCode: '000001', dataRange: null },
        { ledgerPath },
      ),
    ).toEqual({ trials: 3, degraded: false });
    // 因子模式是截面研究，不按标的区分
    expect(
      countPriorAutoResearchTrials(
        { mode: 'factor', stockCode: '任意', dataRange: null },
        { ledgerPath },
      ),
    ).toEqual({ trials: 3, degraded: false });
  });

  it('台账不可读时 fail-closed：计数 degraded、运行中止、不覆盖损坏文件', () => {
    const ledgerPath = path.join(tmpDir, 'degraded.json');
    fs.writeFileSync(ledgerPath, '{broken json', 'utf-8');
    expect(
      countPriorAutoResearchTrials(
        { mode: 'strategy', stockCode: '600519', dataRange: null },
        { ledgerPath },
      ),
    ).toEqual({ trials: 0, degraded: true });

    const before = fs.readFileSync(ledgerPath, 'utf-8');
    const input: AutoResearchRunInput = {
      programName: 'x',
      objective: 'sharpe',
      mode: 'strategy',
      stockCode: '600519',
      budget: { maxIterations: 1, maxDurationMs: 1000 },
      gates: { ...DEFAULT_RESEARCH_GATES },
      incumbent: null,
      iterations: [],
      summary: {
        totalCandidates: 1,
        evaluated: 1,
        kept: 0,
        discarded: 1,
        durationMs: 1,
        stopReason: 'completed',
      },
      cscv: null,
    };
    // 拒绝写回：损坏文件可能仍可人工修复，不能被覆盖成只剩新记录
    expect(recordAutoResearchRun(input, { ledgerPath })).toBeNull();
    expect(fs.readFileSync(ledgerPath, 'utf-8')).toBe(before);

    // 运行中止：不能把「读不出历史」当成「历史 0 次试验」
    expect(() =>
      runAutoResearch({
        program: `# 损坏台账\nobjective: sharpe\n${PERMISSIVE_GATES_MD}## Hypotheses\n- id: a | type: ma_cross | params: shortPeriod=5, longPeriod=20\n`,
        stockCode: '600519',
        ohlcv: makeSyntheticOhlcv(120),
        dryRun: true,
        ledgerOptions: { ledgerPath },
      }),
    ).toThrow('台账不可读');
  });

  it('终态 DSR 使用完整候选池搜索次数：先评估的候选不能靠前缀 N 提前通过', () => {
    const res = runAutoResearch({
      program: `# 终态 DSR 复核\nobjective: sharpe\n## Gates\n- minWalkForwardRatio: 0\n- maxDrawdown: 50\n- minDsr: 0.4\n- minSamples: 4\n- requireCscvPass: false\n## Hypotheses\n- id: a | type: ma_cross | params: shortPeriod=5, longPeriod=20\n- id: b | type: ma_cross | params: shortPeriod=6, longPeriod=24\n- id: c | type: ma_cross | params: shortPeriod=8, longPeriod=30\n`,
      dryRun: true,
      evaluator: () => ({
        metrics: {
          sharpeRatio: 0,
          calmarRatio: 0,
          icIr: null,
          icMean: null,
          walkForwardRatio: 1,
          walkForwardFolds: 2,
          maxDrawdown: 0,
          annualizedReturn: 0,
          totalReturn: 0,
          psr: 0.5,
          dsr: 0.99,
          samples: 8,
          tradeCount: 0,
        },
        dailyReturnSeries: [0.01, -0.01, 0.01, -0.01, 0.01, -0.01, 0.01, -0.01],
      }),
    });

    expect(res.summary.evaluated).toBe(3);
    expect(new Set(res.iterations.map((it) => it.metrics.dsr)).size).toBe(1);
    expect(res.iterations[0].metrics.dsr).toBeLessThan(0.4);
    expect(res.incumbent).toBeNull();
    for (const it of res.iterations) {
      expect(it.decision).toBe('discard');
      expect(it.failedGates).toEqual([expect.stringContaining('DSR 未达标')]);
    }
  });

  it('终态 CSCV 对全部候选复算同一最终 PBO，不保留逐轮前缀结果', () => {
    const res = runAutoResearch({
      program: `# 终态 CSCV 复核\nobjective: sharpe\n## Gates\n- minWalkForwardRatio: 0\n- maxDrawdown: 50\n- minDsr: 0\n- minSamples: 4\n- requireCscvPass: true\n- maxPbo: 0.5\n## Hypotheses\n- id: a | type: ma_cross | params: shortPeriod=5, longPeriod=20\n- id: b | type: ma_cross | params: shortPeriod=6, longPeriod=24\n- id: c | type: ma_cross | params: shortPeriod=8, longPeriod=30\n`,
      dryRun: true,
      evaluator: () => ({
        metrics: {
          sharpeRatio: 1,
          calmarRatio: 1,
          icIr: null,
          icMean: null,
          walkForwardRatio: 1,
          walkForwardFolds: 2,
          maxDrawdown: 0,
          annualizedReturn: 10,
          totalReturn: 10,
          psr: 0.9,
          dsr: 0.9,
          samples: 8,
          tradeCount: 0,
        },
        dailyReturnSeries: [0.01, -0.01, 0.02, 0, -0.02, 0.01, 0.01, -0.01],
      }),
    });

    expect(res.cscv).not.toBeNull();
    expect(res.cscv!.numStrategies).toBe(3);
    expect(res.cscv!.pbo).toBeGreaterThan(0.5);
    expect(res.incumbent).toBeNull();
    for (const it of res.iterations) {
      expect(it.metrics.cscvPbo).toBe(res.cscv!.pbo);
      expect(it.decision).toBe('discard');
      expect(it.failedGates).toEqual([expect.stringContaining('CSCV 过拟合概率超限')]);
    }
  });
});

// ============================================================
// 封存留出盲测（Sealed Holdout）· 蒙特卡洛评级 · 台账防篡改 · dryRun 透明度
// ============================================================

describe('runAutoResearch — 封存留出盲测（Sealed Holdout）与蒙特卡洛稳健性', () => {
  it('parseResearchProgram 支持 holdout_ratio / holdout_bars 并校验非法值，且纳入 programHash', () => {
    const mdRatio = `# 留出比例计划
objective: sharpe
holdout_ratio: 20%
${PERMISSIVE_GATES_MD}## Hypotheses
- id: h1 | type: ma_cross | params: shortPeriod=5, longPeriod=20
`;
    const pRatio = parseResearchProgram(mdRatio);
    expect(pRatio.valid).toBe(true);
    expect(pRatio.program!.holdoutRatio).toBe(0.2);

    const mdBars = `# 留出根数计划
objective: sharpe
## Holdout
- holdout_bars: 40
${PERMISSIVE_GATES_MD}## Hypotheses
- id: h1 | type: ma_cross | params: shortPeriod=5, longPeriod=20
`;
    const pBars = parseResearchProgram(mdBars);
    expect(pBars.valid).toBe(true);
    expect(pBars.program!.holdoutBars).toBe(40);

    const pNoHoldout = parseResearchProgram(mdRatio.replace('holdout_ratio: 20%', ''));
    expect(pNoHoldout.valid).toBe(true);
    expect(pNoHoldout.program!.holdoutRatio).toBeUndefined();
    // 修改留出配置必须改变预注册指纹
    expect(computeProgramHash(pRatio.program!)).not.toBe(computeProgramHash(pNoHoldout.program!));

    const bad = parseResearchProgram(`# 非法留出
holdout_ratio: 0.8
holdout_bars: -3
## Hypotheses
- id: h1 | type: ma_cross | params: shortPeriod=5, longPeriod=20
`);
    expect(bad.valid).toBe(false);
    expect(bad.errors.some((e) => e.includes('holdoutRatio'))).toBe(true);
    expect(bad.errors.some((e) => e.includes('holdoutBars'))).toBe(true);
  });

  it('开发阶段严格不窥视留出段：极端扰动留出段价格后，全部候选开发指标与胜出假设逐位不变', () => {
    const ohlcv = makeSyntheticOhlcv(220);
    const holdoutBars = 40;
    const splitIdx = ohlcv.length - holdoutBars;
    const perturbed = ohlcv.map((b, i) =>
      i < splitIdx
        ? b
        : {
            ...b,
            open: b.open * 5,
            high: b.high * 5.2,
            low: b.low * 4.8,
            close: b.close * 5,
          },
    );
    const md = `# 留出隔离不变性
objective: composite
${PERMISSIVE_GATES_MD}## Hypotheses
- id: h1 | type: ma_cross | params: shortPeriod=5, longPeriod=20
- id: h2 | type: ma_cross | params: shortPeriod=8, longPeriod=25
- id: h3 | type: momentum | params: lookback=15, buyThreshold=2, sellThreshold=-2
`;

    const r1 = runAutoResearch({
      program: md,
      stockCode: '600519',
      ohlcv,
      holdoutBars,
      ledgerOptions: { ledgerPath: path.join(tmpDir, 'holdout-iso-1.json') },
    });
    const r2 = runAutoResearch({
      program: md,
      stockCode: '600519',
      ohlcv: perturbed,
      holdoutBars,
      ledgerOptions: { ledgerPath: path.join(tmpDir, 'holdout-iso-2.json') },
    });

    // 开发集候选迭代指标、蒙特卡洛评估与胜出者完全逐位一致（证明候选循环全程未见过留出段）
    expect(r1.iterations.map((it) => it.metrics)).toEqual(r2.iterations.map((it) => it.metrics));
    expect(r1.incumbent?.hypothesis.id).toBe(r2.incumbent?.hypothesis.id);
    expect(r1.monteCarlo).toEqual(r2.monteCarlo);
    expect(r1.monteCarlo).not.toBeNull();
    expect(r1.summary.robustnessGrade).toBe(r1.monteCarlo!.robustnessGrade);
    expect(r1.incumbent!.robustnessGrade).toBe(r1.monteCarlo!.robustnessGrade);

    // 留出盲测指纹与区间严格覆盖最后 40 根 K 线
    expect(r1.holdoutEvaluation).not.toBeNull();
    expect(r2.holdoutEvaluation).not.toBeNull();
    expect(r1.holdoutEvaluation!.evaluatedOnce).toBe(true);
    expect(r1.holdoutEvaluation!.barsCount).toBe(holdoutBars);
    expect(r1.holdoutEvaluation!.startDate).toBe(ohlcv[splitIdx].date);
    expect(r1.holdoutEvaluation!.endDate).toBe(ohlcv[ohlcv.length - 1].date);
    expect(r1.holdoutEvaluation!.holdoutFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(r1.holdoutEvaluation!.holdoutFingerprint).not.toBe(
      r2.holdoutEvaluation!.holdoutFingerprint,
    );
  });

  it('封存留出落盘 JSON + Markdown 台账；同一留出指纹二次运行触发 repeatedHoldoutWarning', () => {
    const ledgerPath = path.join(tmpDir, 'holdout-repeat.json');
    const mdPath = path.join(tmpDir, 'holdout-repeat.md');
    const ohlcv = makeSyntheticOhlcv(200);
    const md = `# 留出防重复窥视
objective: sharpe
holdout_ratio: 0.2
${PERMISSIVE_GATES_MD}## Hypotheses
- id: h1 | type: ma_cross | params: shortPeriod=5, longPeriod=20
- id: h2 | type: momentum | params: lookback=15, buyThreshold=2, sellThreshold=-2
`;

    const first = runAutoResearch({
      program: md,
      stockCode: '600519',
      ohlcv,
      ledgerOptions: { ledgerPath },
    });
    expect(first.dryRunExcludedFromCumulativeTrials).toBe(false);
    expect(first.ledgerSaved).toBe(true);
    expect(first.holdoutEvaluation).not.toBeNull();
    expect(first.holdoutEvaluation!.barsCount).toBe(40);
    expect(first.holdoutEvaluation!.priorEvaluationsOnSameHoldout).toBe(0);
    expect(first.holdoutEvaluation!.repeatedHoldoutWarning).toBeUndefined();
    expect(first.markdownReport).toContain('封存留出盲测（Holdout）');
    expect(first.markdownReport).toContain('蒙特卡洛稳健性');

    // 修改开发集第 10 根成交量，但保持留出段完全相同 → 再次正式运行必须检出重复窥视同一留出集
    const devTweaked = ohlcv.map((b, i) => (i === 10 ? { ...b, volume: b.volume + 5 } : b));
    const second = runAutoResearch({
      program: md,
      stockCode: '600519',
      ohlcv: devTweaked,
      ledgerOptions: { ledgerPath },
    });
    expect(second.holdoutEvaluation!.holdoutFingerprint).toBe(
      first.holdoutEvaluation!.holdoutFingerprint,
    );
    expect(second.holdoutEvaluation!.priorEvaluationsOnSameHoldout).toBe(1);
    expect(second.holdoutEvaluation!.repeatedHoldoutWarning).toContain('已被评估过 1 次');
    expect(second.markdownReport).toContain('留出重复窥视告警');

    const stored = listAutoResearchRuns({ ledgerPath });
    expect(stored).toHaveLength(2);
    expect(stored[0].holdoutEvaluation?.priorEvaluationsOnSameHoldout).toBe(1);
    expect(stored[0].monteCarlo?.robustnessGrade).toBe(second.summary.robustnessGrade);
    expect(fs.readFileSync(mdPath, 'utf-8')).toContain('留出重复窥视告警');
  });

  it('dryRun=true 透明标注不计入累计试验，且保持留出集封存（防演练绕过一次性盲测纪律）', () => {
    const ledgerPath = path.join(tmpDir, 'holdout-dryrun.json');
    const ohlcv = makeSyntheticOhlcv(200);
    const md = `# 演练封存测试
objective: sharpe
holdout_ratio: 0.2
${PERMISSIVE_GATES_MD}## Hypotheses
- id: h1 | type: ma_cross | params: shortPeriod=5, longPeriod=20
`;
    const dry = runAutoResearch({
      program: md,
      stockCode: '600519',
      ohlcv,
      dryRun: true,
      ledgerOptions: { ledgerPath },
    });
    expect(dry.dryRun).toBe(true);
    expect(dry.dryRunExcludedFromCumulativeTrials).toBe(true);
    expect(dry.ledgerSaved).toBe(false);
    expect(dry.holdoutEvaluation).toBeNull();
    // 即使在 dryRun 中，开发集依然只使用前 160 根（159 日收益），未触碰后 40 根留出段
    expect(dry.iterations[0].metrics.samples).toBe(159);
  });

  it('因子模式同样支持封存留出盲测（observations 与 panel）', () => {
    const obs = makeFactorObservations(40, 10);
    const ledgerPath = path.join(tmpDir, 'holdout-factor.json');
    const factorMd = `# 因子留出盲测
objective: ic_ir
mode: factor
holdout_ratio: 0.25
${PERMISSIVE_GATES_MD}## Hypotheses
- id: f_pos | kind: factor | params: horizon=5, direction=1
`;
    const rFactor = runAutoResearch({
      program: factorMd,
      observations: obs,
      ledgerOptions: { ledgerPath },
    });
    expect(rFactor.holdoutEvaluation).not.toBeNull();
    expect(rFactor.holdoutEvaluation!.evaluatedOnce).toBe(true);
    expect(rFactor.holdoutEvaluation!.barsCount).toBe(100); // 10 days × 10 stocks
    expect(rFactor.holdoutEvaluation!.priorEvaluationsOnSameHoldout).toBe(0);
  });

  it('台账条目篡改（{"items":[null]} 或畸形结构）严格 fail-closed，拒绝绕过与覆盖', () => {
    for (const payload of [
      '{"items":[null]}',
      '{"items":[{}]}',
      '{"items":[{"id":"x","createdAt":"2026-01-01","programName":"p","mode":"strategy","objective":"sharpe","iterations":[],"summary":{"evaluated":"bad","kept":0,"discarded":0,"totalCandidates":1}}]}',
    ]) {
      const tamperedPath = path.join(
        tmpDir,
        `tampered-${Math.random().toString(36).slice(2, 8)}.json`,
      );
      fs.writeFileSync(tamperedPath, payload, 'utf-8');
      resetAutoResearchLedgerCache();
      expect(
        countPriorAutoResearchTrials(
          { mode: 'strategy', stockCode: '600519', dataRange: null },
          { ledgerPath: tamperedPath },
        ),
      ).toEqual({ trials: 0, degraded: true });
      expect(countPriorHoldoutEvaluations('a'.repeat(64), { ledgerPath: tamperedPath })).toEqual({
        count: 0,
        degraded: true,
      });
      expect(() =>
        runAutoResearch({
          program: `# 防篡改\nobjective: sharpe\n${PERMISSIVE_GATES_MD}## Hypotheses\n- id: a | type: ma_cross | params: shortPeriod=5, longPeriod=20\n`,
          stockCode: '600519',
          ohlcv: makeSyntheticOhlcv(100),
          dryRun: true,
          ledgerOptions: { ledgerPath: tamperedPath },
        }),
      ).toThrow('台账不可读');
      // 原文件未被覆盖
      expect(fs.readFileSync(tamperedPath, 'utf-8')).toBe(payload);
    }
  });

  it('超出 MAX_AUTO_RESEARCH_RUNS（205 次运行）淘汰旧记录后，DSR 多重检验校正与 budget.maxCumulativeTrials 依然严格生效', () => {
    const ledgerPath = path.join(tmpDir, 'monotonic-dsr-budget-205.json');
    const freshLedgerPath = path.join(tmpDir, 'monotonic-dsr-fresh.json');
    const ohlcv = makeSyntheticOhlcv(220);
    const dataRange = {
      start: ohlcv[0].date,
      end: ohlcv[ohlcv.length - 1].date,
      points: ohlcv.length,
    };

    // 真实写入 205 条运行（每条评估 2 次，共 410 次历史试验），最旧 5 条真正从 items 淘汰进 archivedCounters
    const totalSeedRuns = MAX_AUTO_RESEARCH_RUNS + 5;
    for (let i = 0; i < totalSeedRuns; i += 1) {
      const saved = recordAutoResearchRun(
        {
          programName: `seed-run-${i}`,
          objective: 'sharpe',
          mode: 'strategy',
          stockCode: '600519',
          budget: { maxIterations: 2, maxDurationMs: 10_000 },
          gates: { ...DEFAULT_RESEARCH_GATES },
          registration: {
            programHash: '1'.repeat(64),
            candidateIds: ['h1', 'h2'],
            dataFingerprint: '2'.repeat(64),
            dataRange,
            priorTrials: i * 2,
            cumulativeTrials: (i + 1) * 2,
          },
          incumbent: null,
          iterations: [],
          summary: {
            totalCandidates: 2,
            evaluated: 2,
            kept: 0,
            discarded: 2,
            durationMs: 1,
            stopReason: 'completed',
          },
          cscv: null,
        },
        { ledgerPath },
      );
      expect(saved).not.toBeNull();
    }

    resetAutoResearchLedgerCache();
    expect(listAutoResearchRuns({ ledgerPath, limit: 300 })).toHaveLength(MAX_AUTO_RESEARCH_RUNS);
    expect(
      countPriorAutoResearchTrials(
        { mode: 'strategy', stockCode: '600519', dataRange },
        { ledgerPath },
      ),
    ).toEqual({ trials: totalSeedRuns * 2, degraded: false });

    // 1) DSR 校正验证：必须使用完整累计试验数 410 + 2 = 412，而非淘汰回落后的 400 + 2
    const evalMd = `# DSR 跨淘汰校验
objective: sharpe
${PERMISSIVE_GATES_MD}## Hypotheses
- id: h1 | type: ma_cross | params: shortPeriod=5, longPeriod=20
- id: h2 | type: ma_cross | params: shortPeriod=8, longPeriod=25
`;
    const afterEviction = runAutoResearch({
      program: evalMd,
      stockCode: '600519',
      ohlcv,
      dryRun: true,
      ledgerOptions: { ledgerPath },
    });
    const onFresh = runAutoResearch({
      program: evalMd,
      stockCode: '600519',
      ohlcv,
      dryRun: true,
      ledgerOptions: { ledgerPath: freshLedgerPath },
    });
    expect(afterEviction.registration.priorTrials).toBe(410);
    expect(afterEviction.registration.cumulativeTrials).toBe(412);
    expect(afterEviction.iterations[0].metrics.dsr).toBeLessThan(onFresh.iterations[0].metrics.dsr);

    // 2) budget.maxCumulativeTrials 严格生效：若被淘汰的 10 次试验丢失，priorTrials 会掉到 400 并放行全部 3 个候选
    const budgetCapMd = `# 累计预算跨淘汰拦截
objective: sharpe
## Budget
- maxIterations: 10
- maxDurationMs: 10000
- maxCumulativeTrials: 411
${PERMISSIVE_GATES_MD}## Hypotheses
- id: a | type: ma_cross | params: shortPeriod=5, longPeriod=20
- id: b | type: ma_cross | params: shortPeriod=6, longPeriod=24
- id: c | type: ma_cross | params: shortPeriod=8, longPeriod=30
`;
    const capped1 = runAutoResearch({
      program: budgetCapMd,
      stockCode: '600519',
      ohlcv,
      dryRun: true,
      ledgerOptions: { ledgerPath },
    });
    expect(capped1.registration.priorTrials).toBe(410);
    expect(capped1.summary.evaluated).toBe(1);
    expect(capped1.summary.stopReason).toBe('budget_trials');
    expect(capped1.registration.cumulativeTrials).toBe(411);

    const capped0 = runAutoResearch({
      program: budgetCapMd.replace('maxCumulativeTrials: 411', 'maxCumulativeTrials: 410'),
      stockCode: '600519',
      ohlcv,
      dryRun: true,
      ledgerOptions: { ledgerPath },
    });
    expect(capped0.summary.evaluated).toBe(0);
    expect(capped0.summary.stopReason).toBe('budget_trials');
  });

  it('超过 MAX_AUTO_RESEARCH_RUNS（205 条）淘汰早期留出运行后，countPriorHoldoutEvaluations 与重复窥视告警依然严格触发', () => {
    const ledgerPath = path.join(tmpDir, 'monotonic-holdout-205.json');
    const ohlcv = makeSyntheticOhlcv(200);
    const md = `# 留出跨淘汰防重复窥视
objective: sharpe
holdout_bars: 40
${PERMISSIVE_GATES_MD}## Hypotheses
- id: h1 | type: ma_cross | params: shortPeriod=5, longPeriod=20
- id: h2 | type: momentum | params: lookback=15, buyThreshold=2, sellThreshold=-2
`;

    // 第 1 次正式运行：记录留出盲测指纹
    const first = runAutoResearch({
      program: md,
      stockCode: '600519',
      ohlcv,
      ledgerOptions: { ledgerPath },
    });
    expect(first.holdoutEvaluation).not.toBeNull();
    expect(first.holdoutEvaluation!.priorEvaluationsOnSameHoldout).toBe(0);
    expect(first.holdoutEvaluation!.repeatedHoldoutWarning).toBeUndefined();
    const fp = first.holdoutEvaluation!.holdoutFingerprint;

    // 写入 205 条其它标的运行，彻底把第 1 条留出运行挤出 200 条 items 窗口
    for (let i = 0; i < MAX_AUTO_RESEARCH_RUNS + 5; i += 1) {
      recordAutoResearchRun(
        {
          programName: `filler-${i}`,
          objective: 'sharpe',
          mode: 'strategy',
          stockCode: '000001',
          budget: { maxIterations: 1, maxDurationMs: 10_000 },
          gates: { ...DEFAULT_RESEARCH_GATES },
          incumbent: null,
          iterations: [],
          summary: {
            totalCandidates: 1,
            evaluated: 1,
            kept: 0,
            discarded: 1,
            durationMs: 1,
            stopReason: 'completed',
          },
          cscv: null,
        },
        { ledgerPath },
      );
    }

    resetAutoResearchLedgerCache();
    const retained = listAutoResearchRuns({ ledgerPath, limit: 300 });
    expect(retained).toHaveLength(MAX_AUTO_RESEARCH_RUNS);
    expect(retained.some((r) => r.holdoutEvaluation?.holdoutFingerprint === fp)).toBe(false);
    expect(countPriorHoldoutEvaluations(fp, { ledgerPath })).toEqual({
      count: 1,
      degraded: false,
    });

    // 第 207 次运行复用同一留出段：即使第 1 条记录已被淘汰，仍必须准确检出重复窥视并告警
    const second = runAutoResearch({
      program: md,
      stockCode: '600519',
      ohlcv,
      ledgerOptions: { ledgerPath },
    });
    expect(second.holdoutEvaluation).not.toBeNull();
    expect(second.holdoutEvaluation!.holdoutFingerprint).toBe(fp);
    expect(second.holdoutEvaluation!.priorEvaluationsOnSameHoldout).toBe(1);
    expect(second.holdoutEvaluation!.repeatedHoldoutWarning).toContain('已被评估过 1 次');
    expect(second.markdownReport).toContain('留出重复窥视告警');
  });

  it('篡改 archivedCounters 时 runAutoResearch 严格 fail-closed 并拒绝覆盖原文件', () => {
    for (const payload of [
      '{"items":[],"archivedCounters":null}',
      '{"items":[],"archivedCounters":{"archivedRuns":-1,"trialBuckets":[],"holdoutEvaluations":{}}}',
    ]) {
      const tamperedPath = path.join(
        tmpDir,
        `tampered-archived-${Math.random().toString(36).slice(2, 8)}.json`,
      );
      fs.writeFileSync(tamperedPath, payload, 'utf-8');
      resetAutoResearchLedgerCache();
      expect(() =>
        runAutoResearch({
          program: `# 归档防篡改\nobjective: sharpe\n${PERMISSIVE_GATES_MD}## Hypotheses\n- id: a | type: ma_cross | params: shortPeriod=5, longPeriod=20\n`,
          stockCode: '600519',
          ohlcv: makeSyntheticOhlcv(100),
          ledgerOptions: { ledgerPath: tamperedPath },
        }),
      ).toThrow('台账不可读');
      expect(fs.readFileSync(tamperedPath, 'utf-8')).toBe(payload);
    }
  });
});
