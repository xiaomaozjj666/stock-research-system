import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  clearAutoResearchLedger,
  countPriorAutoResearchTrials,
  countPriorHoldoutEvaluations,
  getAutoResearchArchivedCounters,
  listAutoResearchRuns,
  MAX_AUTO_RESEARCH_RUNS,
  recordAutoResearchRun,
  recordAutoResearchRunAsync,
  renderAutoResearchLedgerMarkdown,
  renderAutoResearchRunMarkdown,
  resetAutoResearchLedgerCache,
  resolveAutoResearchLedgerPaths,
  summarizeAutoResearchLedger,
  type AutoResearchHoldoutEvaluation,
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

function makeHoldoutStub(holdoutFingerprint: string): AutoResearchHoldoutEvaluation {
  return {
    sharpe: 1.1,
    totalReturn: 12.5,
    maxDrawdown: 6.2,
    winRate: 60,
    tradeCount: 4,
    startDate: '2025-07-01',
    endDate: '2025-08-10',
    barsCount: 40,
    holdoutFingerprint,
    evaluatedOnce: true,
    passed: true,
    priorEvaluationsOnSameHoldout: 0,
  };
}

function makeRangeRegistration(start: string, end: string, evaluated: number) {
  return {
    programHash: '1'.repeat(64),
    candidateIds: ['h1'],
    dataFingerprint: '2'.repeat(64),
    dataRange: { start, end, points: 150 },
    priorTrials: 0,
    cumulativeTrials: evaluated,
  };
}

describe('autoResearchLedger — 跨容量淘汰严格单调累计计数器与防篡改校验', () => {
  it('真实写入超过 MAX_AUTO_RESEARCH_RUNS（208 条）时：items 淘汰至 200，试验与留出计数严格单调且区间语义完全精确', () => {
    const fpA = 'a'.repeat(64);
    const fpB = 'b'.repeat(64);
    const win2025 = { start: '2025-01-02', end: '2025-08-10' };
    const win2020 = { start: '2020-01-01', end: '2020-06-30' };

    // 前 8 条在总写入 208 条后会被全部淘汰进 archivedCounters，覆盖各种边界维度
    const evictedSeeds: AutoResearchRunInput[] = [
      // #0: 600519 / 2025 区间 / 3 次试验 + holdout fpA
      makeRunInput({
        programName: 'evict-0',
        stockCode: '600519',
        summary: {
          totalCandidates: 3,
          evaluated: 3,
          kept: 1,
          discarded: 2,
          durationMs: 5,
          stopReason: 'completed',
        },
        registration: makeRangeRegistration(win2025.start, win2025.end, 3),
        holdoutEvaluation: makeHoldoutStub(fpA),
      }),
      // #1: 600519 / 不重叠 2020 区间 / 4 次试验 + holdout fpB
      makeRunInput({
        programName: 'evict-1-disjoint',
        stockCode: '600519',
        summary: {
          totalCandidates: 4,
          evaluated: 4,
          kept: 1,
          discarded: 3,
          durationMs: 5,
          stopReason: 'completed',
        },
        registration: makeRangeRegistration(win2020.start, win2020.end, 4),
        holdoutEvaluation: makeHoldoutStub(fpB),
      }),
      // #2: 不同标的 000001 / 2025 区间 / 5 次试验
      makeRunInput({
        programName: 'evict-2-other-stock',
        stockCode: '000001',
        summary: {
          totalCandidates: 5,
          evaluated: 5,
          kept: 1,
          discarded: 4,
          durationMs: 5,
          stopReason: 'completed',
        },
        registration: makeRangeRegistration(win2025.start, win2025.end, 5),
      }),
      // #3: factor 模式（带 stockCode=600519，应归一化为空）/ 2025 区间 / 6 次试验
      makeRunInput({
        programName: 'evict-3-factor-a',
        mode: 'factor',
        stockCode: '600519',
        summary: {
          totalCandidates: 6,
          evaluated: 6,
          kept: 1,
          discarded: 5,
          durationMs: 5,
          stopReason: 'completed',
        },
        registration: makeRangeRegistration(win2025.start, win2025.end, 6),
      }),
      // #4: 旧版无 registration 的 600519 记录（保守计入所有区间）/ 2 次试验
      makeRunInput({
        programName: 'evict-4-no-reg',
        stockCode: '600519',
        summary: {
          totalCandidates: 2,
          evaluated: 2,
          kept: 1,
          discarded: 1,
          durationMs: 5,
          stopReason: 'completed',
        },
        registration: null,
      }),
      // #5: evaluated = 0（淘汰只增 archivedRuns，不产生 0 值试验桶）
      makeRunInput({
        programName: 'evict-5-zero-eval',
        stockCode: '600519',
        summary: {
          totalCandidates: 1,
          evaluated: 0,
          kept: 0,
          discarded: 0,
          durationMs: 1,
          stopReason: 'budget_trials',
        },
        registration: makeRangeRegistration(win2025.start, win2025.end, 0),
      }),
      // #6: 600519 / 2025 区间 / 3 次试验 + 第二次 holdout fpA（应与 #0 合并进同一桶与同一指纹）
      makeRunInput({
        programName: 'evict-6-merge',
        stockCode: '600519',
        summary: {
          totalCandidates: 3,
          evaluated: 3,
          kept: 1,
          discarded: 2,
          durationMs: 5,
          stopReason: 'completed',
        },
        registration: makeRangeRegistration(win2025.start, win2025.end, 3),
        holdoutEvaluation: makeHoldoutStub(fpA),
      }),
      // #7: factor 模式（带 stockCode=000001）/ 2025 区间 / 2 次试验（应与 #3 合并）
      makeRunInput({
        programName: 'evict-7-factor-b',
        mode: 'factor',
        stockCode: '000001',
        summary: {
          totalCandidates: 2,
          evaluated: 2,
          kept: 1,
          discarded: 1,
          durationMs: 5,
          stopReason: 'completed',
        },
        registration: makeRangeRegistration(win2025.start, win2025.end, 2),
      }),
    ];

    for (const seed of evictedSeeds) {
      expect(recordAutoResearchRun(seed, { ledgerPath })).not.toBeNull();
    }

    // 再写入 200 条保留记录（总计 208 条），逐次验证 600519/2025 计数严格单调递增、跨越 200 上限永不回落
    let prevCount = countPriorAutoResearchTrials(
      { mode: 'strategy', stockCode: '600519', dataRange: win2025 },
      { ledgerPath },
    ).trials;
    expect(prevCount).toBe(3 + 2 + 0 + 3);

    for (let i = 0; i < MAX_AUTO_RESEARCH_RUNS; i += 1) {
      const saved = recordAutoResearchRun(
        makeRunInput({
          programName: `retained-${i}`,
          stockCode: '600519',
          summary: {
            totalCandidates: 2,
            evaluated: 2,
            kept: 1,
            discarded: 1,
            durationMs: 4,
            stopReason: 'completed',
          },
          registration: makeRangeRegistration(win2025.start, win2025.end, 2),
          ...(i === 150 ? { holdoutEvaluation: makeHoldoutStub(fpA) } : {}),
        }),
        { ledgerPath },
      );
      expect(saved).not.toBeNull();

      // 在跨越容量阈值（192..199，即总第 200..207 条）时每一步断言严格递增
      if (i >= MAX_AUTO_RESEARCH_RUNS - 10) {
        const cur = countPriorAutoResearchTrials(
          { mode: 'strategy', stockCode: '600519', dataRange: win2025 },
          { ledgerPath },
        );
        expect(cur.degraded).toBe(false);
        expect(cur.trials).toBeGreaterThan(prevCount);
        prevCount = cur.trials;
      } else {
        prevCount += 2;
      }
    }

    // 清空缓存从磁盘重读，验证持久化结果完全准确
    resetAutoResearchLedgerCache();
    const list = listAutoResearchRuns({ ledgerPath, limit: 300 });
    expect(list).toHaveLength(MAX_AUTO_RESEARCH_RUNS);
    expect(list.some((r) => r.programName.startsWith('evict-'))).toBe(false);

    // 1) 600519 / 2025 区间 = 归档 (3 + 2 + 0 + 3) + 保留 (200 * 2) = 408
    expect(
      countPriorAutoResearchTrials(
        { mode: 'strategy', stockCode: '600519', dataRange: win2025 },
        { ledgerPath },
      ),
    ).toEqual({ trials: 408, degraded: false });

    // 2) 600519 / 与 2020 重叠区间 = 归档 2020 (4) + 归档无区间旧记录 (2) = 6（不混入 2025 的 406 次）
    expect(
      countPriorAutoResearchTrials(
        {
          mode: 'strategy',
          stockCode: '600519',
          dataRange: { start: '2020-03-01', end: '2020-09-30' },
        },
        { ledgerPath },
      ),
    ).toEqual({ trials: 6, degraded: false });

    // 3) 600519 / dataRange=null = 408 + 4 = 412
    expect(
      countPriorAutoResearchTrials(
        { mode: 'strategy', stockCode: '600519', dataRange: null },
        { ledgerPath },
      ),
    ).toEqual({ trials: 412, degraded: false });

    // 4) 000001 / 2025 区间 = 已淘汰 #2 的 5 次
    expect(
      countPriorAutoResearchTrials(
        { mode: 'strategy', stockCode: '000001', dataRange: win2025 },
        { ledgerPath },
      ),
    ).toEqual({ trials: 5, degraded: false });

    // 5) factor 模式跨标的合并：已淘汰 #3 (6) + #7 (2) = 8；不重叠 2020 区间 = 0
    expect(
      countPriorAutoResearchTrials(
        { mode: 'factor', stockCode: '任意标的', dataRange: win2025 },
        { ledgerPath },
      ),
    ).toEqual({ trials: 8, degraded: false });
    expect(
      countPriorAutoResearchTrials(
        { mode: 'factor', stockCode: '任意标的', dataRange: win2020 },
        { ledgerPath },
      ),
    ).toEqual({ trials: 0, degraded: false });

    // 6) 留出盲测计数跨淘汰严格单调（fpA = 2 归档 + 1 保留 = 3；fpB = 1 归档；原型键安全返回 0）
    expect(countPriorHoldoutEvaluations(fpA, { ledgerPath })).toEqual({
      count: 3,
      degraded: false,
    });
    expect(countPriorHoldoutEvaluations(fpB, { ledgerPath })).toEqual({
      count: 1,
      degraded: false,
    });
    expect(countPriorHoldoutEvaluations('toString', { ledgerPath })).toEqual({
      count: 0,
      degraded: false,
    });

    // 7) 归档计数器结构检查 + 防御性深拷贝（外部修改不影响缓存）
    const archived = getAutoResearchArchivedCounters({ ledgerPath });
    expect(archived.degraded).toBe(false);
    expect(archived.counters.archivedRuns).toBe(8);
    expect(archived.counters.holdoutEvaluations).toEqual({ [fpA]: 2, [fpB]: 1 });
    archived.counters.archivedRuns = 999;
    archived.counters.trialBuckets[0].trials = 999;
    expect(getAutoResearchArchivedCounters({ ledgerPath }).counters.archivedRuns).toBe(8);

    // 8) Markdown 台账准确展示保留数与归档汇总，且无临时文件残留
    const mdText = fs.readFileSync(markdownPath, 'utf-8');
    expect(mdText).toContain(`共记录 **${MAX_AUTO_RESEARCH_RUNS}** 次自主研究循环`);
    expect(mdText).toContain(
      '已归档早期运行 **8** 次（累计归档试验 **25** 次，留出盲测 **3** 次）',
    );
    expect(fs.existsSync(`${ledgerPath}.tmp`)).toBe(false);
    expect(fs.existsSync(`${markdownPath}.tmp`)).toBe(false);
  });

  it('支持可配置 maxRuns 选项，且多波淘汰与容量收窄均无计数丢失', () => {
    const fp = 'c'.repeat(64);
    for (let i = 0; i < 6; i += 1) {
      const saved = recordAutoResearchRun(
        makeRunInput({
          programName: `small-${i}`,
          stockCode: '600519',
          summary: {
            totalCandidates: 3,
            evaluated: 3,
            kept: 1,
            discarded: 2,
            durationMs: 2,
            stopReason: 'completed',
          },
          ...(i % 2 === 0 ? { holdoutEvaluation: makeHoldoutStub(fp) } : {}),
        }),
        { ledgerPath, maxRuns: 3 },
      );
      expect(saved).not.toBeNull();
      expect(
        countPriorAutoResearchTrials(
          { mode: 'strategy', stockCode: '600519', dataRange: null },
          { ledgerPath },
        ),
      ).toEqual({ trials: (i + 1) * 3, degraded: false });
    }

    expect(listAutoResearchRuns({ ledgerPath, limit: 10 })).toHaveLength(3);
    expect(countPriorHoldoutEvaluations(fp, { ledgerPath })).toEqual({
      count: 3,
      degraded: false,
    });
    expect(fs.readFileSync(markdownPath, 'utf-8')).toContain('上限 3 条');
    expect(fs.readFileSync(markdownPath, 'utf-8')).toContain('已归档早期运行 **3** 次');

    // 将 maxRuns 进一步收窄到 1：一次性淘汰多条仍精确折叠进既有归档桶
    recordAutoResearchRun(
      makeRunInput({
        programName: 'narrow-7',
        stockCode: '600519',
        summary: {
          totalCandidates: 4,
          evaluated: 4,
          kept: 1,
          discarded: 3,
          durationMs: 2,
          stopReason: 'completed',
        },
        holdoutEvaluation: makeHoldoutStub(fp),
      }),
      { ledgerPath, maxRuns: 1 },
    );
    expect(listAutoResearchRuns({ ledgerPath, limit: 10 })).toHaveLength(1);
    expect(
      countPriorAutoResearchTrials(
        { mode: 'strategy', stockCode: '600519', dataRange: null },
        { ledgerPath },
      ),
    ).toEqual({ trials: 6 * 3 + 4, degraded: false });
    expect(countPriorHoldoutEvaluations(fp, { ledgerPath })).toEqual({
      count: 4,
      degraded: false,
    });
  });

  it('100% 兼容旧版无 archivedCounters 字段的台账文件，并在首次淘汰时无缝迁移', () => {
    const fp = 'd'.repeat(64);
    const makeLegacyItem = (id: string, evaluated: number, withHoldout: boolean) => ({
      id,
      createdAt: '2026-01-01T00:00:00.000Z',
      ...makeRunInput({
        programName: id,
        stockCode: '600519',
        summary: {
          totalCandidates: evaluated,
          evaluated,
          kept: 1,
          discarded: Math.max(0, evaluated - 1),
          durationMs: 3,
          stopReason: 'completed',
        },
        ...(withHoldout ? { holdoutEvaluation: makeHoldoutStub(fp) } : {}),
      }),
    });

    // 模拟旧版台账：只有 { items: [...] }，不含 archivedCounters 键
    const legacyPayload = {
      items: [makeLegacyItem('legacy-newest', 2, false), makeLegacyItem('legacy-oldest', 5, true)],
    };
    fs.writeFileSync(ledgerPath, JSON.stringify(legacyPayload, null, 2), 'utf-8');
    resetAutoResearchLedgerCache();

    expect(
      countPriorAutoResearchTrials(
        { mode: 'strategy', stockCode: '600519', dataRange: null },
        { ledgerPath },
      ),
    ).toEqual({ trials: 7, degraded: false });
    expect(countPriorHoldoutEvaluations(fp, { ledgerPath })).toEqual({
      count: 1,
      degraded: false,
    });
    expect(getAutoResearchArchivedCounters({ ledgerPath })).toEqual({
      counters: { archivedRuns: 0, trialBuckets: [], holdoutEvaluations: {} },
      degraded: false,
    });

    // 写入第 3 条并设 maxRuns=2：legacy-oldest 被淘汰并自动折叠进 archivedCounters
    expect(
      recordAutoResearchRun(
        makeRunInput({
          programName: 'post-migration',
          stockCode: '600519',
          summary: {
            totalCandidates: 3,
            evaluated: 3,
            kept: 1,
            discarded: 2,
            durationMs: 3,
            stopReason: 'completed',
          },
        }),
        { ledgerPath, maxRuns: 2 },
      ),
    ).not.toBeNull();

    resetAutoResearchLedgerCache();
    expect(listAutoResearchRuns({ ledgerPath, limit: 10 })).toHaveLength(2);
    expect(
      countPriorAutoResearchTrials(
        { mode: 'strategy', stockCode: '600519', dataRange: null },
        { ledgerPath },
      ),
    ).toEqual({ trials: 10, degraded: false });
    expect(countPriorHoldoutEvaluations(fp, { ledgerPath })).toEqual({
      count: 1,
      degraded: false,
    });
    expect(getAutoResearchArchivedCounters({ ledgerPath }).counters.archivedRuns).toBe(1);
  });

  it('篡改或畸形的 archivedCounters / dataRange 严格 fail-closed（degraded=true）且拒绝覆盖原文件', () => {
    const validItemWithBadRange = {
      id: 'bad-range',
      createdAt: '2026-01-01T00:00:00.000Z',
      ...makeRunInput({
        registration: {
          programHash: '1'.repeat(64),
          candidateIds: ['h1'],
          dataFingerprint: null,
          dataRange: { start: '', end: '2025-08-10', points: 10 },
          priorTrials: 0,
          cumulativeTrials: 1,
        },
      }),
    };

    const tamperedPayloads: string[] = [
      // null / 非对象 / 数组
      JSON.stringify({ items: [], archivedCounters: null }),
      JSON.stringify({ items: [], archivedCounters: 'bad' }),
      JSON.stringify({ items: [], archivedCounters: 123 }),
      JSON.stringify({ items: [], archivedCounters: [] }),
      // 缺字段 / 负数 / 小数 / 非法 NaN JSON
      JSON.stringify({ items: [], archivedCounters: {} }),
      JSON.stringify({
        items: [],
        archivedCounters: { archivedRuns: -1, trialBuckets: [], holdoutEvaluations: {} },
      }),
      JSON.stringify({
        items: [],
        archivedCounters: { archivedRuns: 1.5, trialBuckets: [], holdoutEvaluations: {} },
      }),
      '{"items":[],"archivedCounters":{"archivedRuns":NaN,"trialBuckets":[],"holdoutEvaluations":{}}}',
      // trialBuckets 非法结构
      JSON.stringify({
        items: [],
        archivedCounters: { archivedRuns: 1, trialBuckets: null, holdoutEvaluations: {} },
      }),
      JSON.stringify({
        items: [],
        archivedCounters: { archivedRuns: 1, trialBuckets: [null], holdoutEvaluations: {} },
      }),
      JSON.stringify({
        items: [],
        archivedCounters: {
          archivedRuns: 1,
          trialBuckets: [{ mode: 'invalid', stockCode: '600519', dataRange: null, trials: 1 }],
          holdoutEvaluations: {},
        },
      }),
      JSON.stringify({
        items: [],
        archivedCounters: {
          archivedRuns: 1,
          trialBuckets: [{ mode: 'factor', stockCode: '600519', dataRange: null, trials: 1 }],
          holdoutEvaluations: {},
        },
      }),
      JSON.stringify({
        items: [],
        archivedCounters: {
          archivedRuns: 1,
          trialBuckets: [
            {
              mode: 'strategy',
              stockCode: '600519',
              dataRange: { start: '', end: '2025-01-02' },
              trials: 1,
            },
          ],
          holdoutEvaluations: {},
        },
      }),
      JSON.stringify({
        items: [],
        archivedCounters: {
          archivedRuns: 1,
          trialBuckets: [{ mode: 'strategy', stockCode: '600519', dataRange: 'bad', trials: 1 }],
          holdoutEvaluations: {},
        },
      }),
      JSON.stringify({
        items: [],
        archivedCounters: {
          archivedRuns: 1,
          trialBuckets: [{ mode: 'strategy', stockCode: '600519', dataRange: null, trials: -3 }],
          holdoutEvaluations: {},
        },
      }),
      JSON.stringify({
        items: [],
        archivedCounters: {
          archivedRuns: 1,
          trialBuckets: [{ mode: 'strategy', stockCode: '600519', dataRange: null, trials: 0 }],
          holdoutEvaluations: {},
        },
      }),
      // holdoutEvaluations 非法结构
      JSON.stringify({
        items: [],
        archivedCounters: { archivedRuns: 1, trialBuckets: [], holdoutEvaluations: null },
      }),
      JSON.stringify({
        items: [],
        archivedCounters: { archivedRuns: 1, trialBuckets: [], holdoutEvaluations: [] },
      }),
      JSON.stringify({
        items: [],
        archivedCounters: { archivedRuns: 1, trialBuckets: [], holdoutEvaluations: { fp: -1 } },
      }),
      JSON.stringify({
        items: [],
        archivedCounters: { archivedRuns: 1, trialBuckets: [], holdoutEvaluations: { fp: 0 } },
      }),
      JSON.stringify({
        items: [],
        archivedCounters: { archivedRuns: 1, trialBuckets: [], holdoutEvaluations: { '': 1 } },
      }),
      JSON.stringify({
        items: [],
        archivedCounters: {
          archivedRuns: 1,
          trialBuckets: [],
          holdoutEvaluations: { constructor: 1 },
        },
      }),
      // 不变量违背：archivedRuns=0 却有桶，或归档留出总数 > archivedRuns
      JSON.stringify({
        items: [],
        archivedCounters: {
          archivedRuns: 0,
          trialBuckets: [{ mode: 'strategy', stockCode: '600519', dataRange: null, trials: 2 }],
          holdoutEvaluations: {},
        },
      }),
      JSON.stringify({
        items: [],
        archivedCounters: {
          archivedRuns: 1,
          trialBuckets: [],
          holdoutEvaluations: { fp1: 2 },
        },
      }),
      // items 内含非法 registration.dataRange
      JSON.stringify({ items: [validItemWithBadRange] }),
    ];

    for (let idx = 0; idx < tamperedPayloads.length; idx += 1) {
      const payload = tamperedPayloads[idx];
      const tamperedPath = path.join(tmpDir, `tampered-counter-${idx}.json`);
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
      expect(getAutoResearchArchivedCounters({ ledgerPath: tamperedPath })).toEqual({
        counters: { archivedRuns: 0, trialBuckets: [], holdoutEvaluations: {} },
        degraded: true,
      });
      expect(recordAutoResearchRun(makeRunInput(), { ledgerPath: tamperedPath })).toBeNull();
      // 损坏/篡改原文件绝不被覆盖
      expect(fs.readFileSync(tamperedPath, 'utf-8')).toBe(payload);
    }
  });
});
