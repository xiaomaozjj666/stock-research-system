import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  clearAutoResearchLedger,
  listAutoResearchRuns,
  MAX_AUTO_RESEARCH_RUNS,
  recordAutoResearchRun,
  recordAutoResearchRunAsync,
  renderAutoResearchLedgerMarkdown,
  renderAutoResearchRunMarkdown,
  resetAutoResearchLedgerCache,
  resolveAutoResearchLedgerPaths,
  summarizeAutoResearchLedger,
  type AutoResearchRunInput,
  type AutoResearchRunRecord,
} from '../autoResearchLedger.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-ledger-unit-'));
const ledgerPath = path.join(tmpDir, 'ledger.json');
const markdownPath = path.join(tmpDir, 'ledger.md');

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  resetAutoResearchLedgerCache();
  fs.rmSync(ledgerPath, { force: true });
  fs.rmSync(markdownPath, { force: true });
});

function makeRunInput(overrides: Partial<AutoResearchRunInput> = {}): AutoResearchRunInput {
  const iter = {
    iteration: 1,
    hypothesis: {
      id: 'h1',
      label: 'MA 5/20 | baseline',
      kind: 'strategy' as const,
      strategyType: 'ma_cross' as const,
      params: { shortPeriod: 5, longPeriod: 20 },
    },
    metrics: {
      objectiveScore: 1.25,
      sharpeRatio: 1.4,
      calmarRatio: 1.8,
      icIr: null,
      icMean: null,
      walkForwardRatio: 0.72,
      walkForwardFolds: 3,
      maxDrawdown: 12.5,
      annualizedReturn: 22.5,
      totalReturn: 45.0,
      psr: 0.91,
      dsr: 0.85,
      cscvPbo: 0.2,
      samples: 180,
      tradeCount: 12,
    },
    decision: 'keep' as const,
    promoted: true,
    failedGates: [],
    reason: '通过全部门禁\n确立为初始最优',
    durationMs: 12,
  };

  return {
    programName: 'Test Program | Alpha',
    objective: 'composite',
    mode: 'strategy',
    stockCode: '600519',
    budget: { maxIterations: 8, maxDurationMs: 10_000 },
    gates: {
      minWalkForwardRatio: 0.5,
      maxDrawdown: 25,
      minDsr: 0.5,
      minPsr: 0.5,
      minSamples: 40,
      requireCscvPass: true,
      maxPbo: 0.5,
    },
    incumbent: iter,
    iterations: [iter],
    summary: {
      totalCandidates: 2,
      evaluated: 1,
      kept: 1,
      discarded: 0,
      durationMs: 15,
      stopReason: 'completed',
    },
    cscv: {
      pbo: 0.2,
      nCombinations: 70,
      numBlocks: 8,
      numStrategies: 2,
      passed: true,
      maxPbo: 0.5,
    },
    ...overrides,
  };
}

describe('autoResearchLedger — 路径解析与隔离', () => {
  it('显式注入 ledgerPath 时自动派生同目录 .md 路径', () => {
    const paths = resolveAutoResearchLedgerPaths({ ledgerPath });
    expect(paths.jsonPath).toBe(ledgerPath);
    expect(paths.markdownPath).toBe(markdownPath);
  });

  it('非 .json 后缀路径追加 .md，且支持显式 markdownPath 覆盖', () => {
    const customJson = path.join(tmpDir, 'custom.store');
    const customMd = path.join(tmpDir, 'notes.md');
    expect(resolveAutoResearchLedgerPaths({ ledgerPath: customJson }).markdownPath).toBe(
      `${customJson}.md`,
    );
    expect(
      resolveAutoResearchLedgerPaths({ ledgerPath: customJson, markdownPath: customMd })
        .markdownPath,
    ).toBe(customMd);
  });
});

describe('autoResearchLedger — 双格式原子落盘与查询汇总', () => {
  it('同时原子写入 JSON 与 Markdown 台账，且不残留 .tmp 文件', () => {
    const saved = recordAutoResearchRun(makeRunInput(), { ledgerPath });
    expect(saved).not.toBeNull();
    expect(fs.existsSync(ledgerPath)).toBe(true);
    expect(fs.existsSync(markdownPath)).toBe(true);
    expect(fs.existsSync(`${ledgerPath}.tmp`)).toBe(false);
    expect(fs.existsSync(`${markdownPath}.tmp`)).toBe(false);

    const mdText = fs.readFileSync(markdownPath, 'utf-8');
    expect(mdText).toContain('# AutoResearch Experiment Ledger');
    expect(mdText).toContain('Test Program \\| Alpha');
    expect(mdText).toContain('MA 5/20 \\| baseline');
    expect(mdText).toContain('**keep**');
    expect(mdText).toContain('PBO=0.200 (PASS');
  });

  it('recordAutoResearchRunAsync 支持并发串行写入不丢更新', async () => {
    const results = await Promise.all([
      recordAutoResearchRunAsync(makeRunInput({ programName: 'P1' }), { ledgerPath }),
      recordAutoResearchRunAsync(makeRunInput({ programName: 'P2' }), { ledgerPath }),
      recordAutoResearchRunAsync(makeRunInput({ programName: 'P3' }), { ledgerPath }),
    ]);
    expect(results.every((r) => r !== null)).toBe(true);

    resetAutoResearchLedgerCache();
    const list = listAutoResearchRuns({ ledgerPath, limit: 10 });
    expect(list.length).toBe(3);
    expect(new Set(list.map((r) => r.programName))).toEqual(new Set(['P1', 'P2', 'P3']));
  });

  it('超出容量上限 MAX_AUTO_RESEARCH_RUNS 时自动淘汰最旧记录', () => {
    for (let i = 0; i < MAX_AUTO_RESEARCH_RUNS + 5; i += 1) {
      recordAutoResearchRun(makeRunInput({ programName: `run-${i}` }), { ledgerPath });
    }
    const list = listAutoResearchRuns({ ledgerPath, limit: 300 });
    expect(list.length).toBe(MAX_AUTO_RESEARCH_RUNS);
    expect(list[0].programName).toBe(`run-${MAX_AUTO_RESEARCH_RUNS + 4}`);
  });

  it('summarizeAutoResearchLedger 正确统计空台账与多轮台账', () => {
    const empty = summarizeAutoResearchLedger({ ledgerPath });
    expect(empty).toEqual({
      totalRuns: 0,
      totalIterations: 0,
      totalKept: 0,
      totalDiscarded: 0,
      keepRate: 0,
      lastRunAt: null,
      lastProgramName: null,
      bestIncumbentScore: null,
    });

    recordAutoResearchRun(
      makeRunInput({
        programName: 'Run A',
        summary: {
          totalCandidates: 4,
          evaluated: 4,
          kept: 1,
          discarded: 3,
          durationMs: 10,
          stopReason: 'completed',
        },
      }),
      { ledgerPath },
    );
    const higher = makeRunInput({ programName: 'Run B' });
    higher.incumbent!.metrics.objectiveScore = 2.75;
    higher.summary = {
      totalCandidates: 2,
      evaluated: 2,
      kept: 2,
      discarded: 0,
      durationMs: 8,
      stopReason: 'completed',
    };
    recordAutoResearchRun(higher, { ledgerPath });

    const summary = summarizeAutoResearchLedger({ ledgerPath });
    expect(summary.totalRuns).toBe(2);
    expect(summary.totalIterations).toBe(6);
    expect(summary.totalKept).toBe(3);
    expect(summary.totalDiscarded).toBe(3);
    expect(summary.keepRate).toBe(0.5);
    expect(summary.lastProgramName).toBe('Run B');
    expect(summary.bestIncumbentScore).toBe(2.75);
  });

  it('损坏 JSON 静默降级为空台账，写盘失败静默返回 null', () => {
    fs.writeFileSync(ledgerPath, '{corrupted json', 'utf-8');
    resetAutoResearchLedgerCache();
    expect(listAutoResearchRuns({ ledgerPath })).toEqual([]);

    // 将目标路径设为已存在的目录以触发原子写失败
    const badDir = path.join(tmpDir, 'as-dir.json');
    fs.mkdirSync(badDir, { recursive: true });
    expect(recordAutoResearchRun(makeRunInput(), { ledgerPath: badDir })).toBeNull();
  });

  it('clearAutoResearchLedger 清空双格式台账且渲染空状态 Markdown', () => {
    recordAutoResearchRun(makeRunInput(), { ledgerPath });
    expect(listAutoResearchRuns({ ledgerPath }).length).toBe(1);

    clearAutoResearchLedger({ ledgerPath });
    expect(listAutoResearchRuns({ ledgerPath })).toEqual([]);
    expect(fs.readFileSync(markdownPath, 'utf-8')).toContain('尚无自主研究运行记录');
    expect(renderAutoResearchLedgerMarkdown([])).toContain('共记录 **0** 次');
  });

  it('renderAutoResearchRunMarkdown 兼容无 incumbent、无 CSCV 与关闭 CSCV 门禁', () => {
    const run: AutoResearchRunRecord = {
      id: 'ar-none',
      createdAt: '2026-01-01T00:00:00.000Z',
      ...makeRunInput({
        incumbent: null,
        cscv: null,
        stockCode: undefined,
        gates: {
          minWalkForwardRatio: 0.5,
          maxDrawdown: 25,
          minDsr: 0.5,
          minPsr: 0,
          minSamples: 30,
          requireCscvPass: false,
          maxPbo: 0.5,
        },
        iterations: [
          {
            ...makeRunInput().iterations[0],
            decision: 'discard',
            promoted: false,
            metrics: { ...makeRunInput().iterations[0].metrics, cscvPbo: null, icIr: 0.42 },
            reason: '未通过门禁',
          },
        ],
      }),
    };
    const md = renderAutoResearchRunMarkdown(run);
    expect(md).toContain('现任最优**: 无');
    expect(md).toContain('CSCV=off');
    expect(md).toContain('| discard |');
    expect(md).toContain('0.420');
  });
});
