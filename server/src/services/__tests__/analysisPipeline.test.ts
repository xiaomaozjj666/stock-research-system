import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildFinancialGraph, type KnowledgeGraph } from '../../llm/knowledgeGraph.js';
import { calculateSectorRotation } from '../../quant/sectorRotation.js';
import { partial } from '../../test/partial.js';
import type { FinancialData, StockDataSet, StockInfo, ValuationData } from '../../types.js';
import { runAnalysis } from '../analysisPipeline.js';

// 用可控的样例数据替掉真实的网络数据获取，验证流水线装配正确性
const sampleFinancial: FinancialData = {
  years: ['2021', '2022', '2023', '2024', '2025', '2026'],
  revenue: [100, 120, 150, 180, 220, 260],
  netProfit: [20, 25, 30, 35, 40, 50],
  grossMargin: [90, 91, 92, 91, 90, 91],
  netMargin: [20, 21, 20, 19, 18, 19],
  roe: [25, 26, 27, 26, 25, 26],
  operatingCashFlow: [22, 27, 32, 37, 42, 52],
  eps: [1, 1.2, 1.5, 1.7, 2, 2.5],
  totalAssets: [500, 550, 600, 650, 700, 800],
  totalLiabilities: [100, 110, 120, 130, 140, 150],
  equity: [400, 440, 480, 520, 560, 650],
  accountsReceivable: [5, 6, 7, 8, 9, 10],
  inventory: [10, 12, 14, 16, 18, 20],
  goodwill: [0, 0, 0, 0, 0, 0],
  debtRatio: [20, 20, 20, 20, 20, 19],
  dataQuality: { estimatedFields: [], missingFields: ['goodwill'] },
};

const sampleValuation: ValuationData = {
  currentPrice: 1800,
  pe: 30,
  pb: 6,
  ps: 10,
  marketCap: 22600,
  historicalPE: [{ year: '2026', pe: 30, isEstimated: false }],
  peerComparison: [{ name: '五粮液', code: '000858', pe: 20, pb: 5, roe: 25, marketCap: 5000 }],
};

const sampleInfo: StockInfo = {
  code: '600519',
  name: '贵州茅台',
  industry: '白酒',
  market: '上交所主板',
  listingDate: '',
  description: '',
};

const sampleData: StockDataSet = {
  info: sampleInfo,
  financial: sampleFinancial,
  valuation: sampleValuation,
};

vi.mock('../dataService.js', () => ({
  getData: vi.fn(async () => sampleData),
}));

vi.mock('../../quant/dataProvider.js', () => ({
  fetchOHLCVData: vi.fn(async () => []), // 无K线 -> 策略清单为空，不触发网络
  A_SHARE_BENCHMARK_SECID: '1.000300', // outcomeTracker 的基准 secid（会随流水线被加载）
  fetchKlineBySecid: vi.fn(async () => []),
}));

// 新闻抓取走真实东财接口：单测不依赖外网（高负载下 3s 超时路径曾疑似拖垮用例）
vi.mock('../../quant/newsSignal.js', () => ({
  extractNewsSignal: vi.fn(async () => ({ signal: null, source: 'none' })),
}));

// 机构一致预期快照：单测不依赖外网，默认无快照（管线降级跳过）
vi.mock('../../quant/consensusProvider.js', () => ({
  fetchConsensusSnapshot: vi.fn(async () => null),
  formatConsensusBrief: vi.fn(() => ''),
}));

// 可选增强模块默认返回 undefined → 流水线内部降级跳过；成功/失败路径在用例中切换
vi.mock('../../llm/knowledgeGraph.js', () => ({
  buildFinancialGraph: vi.fn(),
}));
vi.mock('../../quant/sectorRotation.js', () => ({
  calculateSectorRotation: vi.fn(),
}));

// 专家 LLM 运行器包一层 spy：默认委托真实实现（本文件已清空 key → 全部走规则引擎降级），
// "部分专家降级"用例按专家名覆写实现，验证披露口径。替身不发任何真实网络请求。
vi.mock('../../llm/expertRunner.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../llm/expertRunner.js')>();
  return { ...actual, runExpertWithLLM: vi.fn(actual.runExpertWithLLM) };
});

// 静态取 mock 的 getData（vi.mock hoisted），供 beforeEach 重置默认返回值
import { runExpertWithLLM } from '../../llm/expertRunner.js';
import { fetchOHLCVData } from '../../quant/dataProvider.js';
import { extractNewsSignal } from '../../quant/newsSignal.js';
import { getData } from '../dataService.js';

let pipelineTmpDir = '';

// 强制 LLM 不可用：宿主若带有 OPENAI_API_KEY 会让 runExpertWithLLM 走真实网络（超时且结果不可控）。
// 清空双 key 后 isLLMAvailable()=false，所有专家/仲裁自动降级到确定性的规则引擎，保证离线可跑、结果稳定。
beforeAll(() => {
  pipelineTmpDir = mkdtempSync(join(tmpdir(), 'srs-pipeline-'));
  vi.stubEnv('DEEPSEEK_API_KEY', '');
  vi.stubEnv('OPENAI_API_KEY', '');
  // 断点与评级台账重定向到临时目录：流水线每次运行都会写 data 阶段断点，
  // outcomeTracker 会读台账——不能让单测触碰真实 server/src/data/
  vi.stubEnv('ANALYSIS_CHECKPOINT_DIR', join(pipelineTmpDir, 'checkpoints'));
  vi.stubEnv('OUTCOME_FILE', join(pipelineTmpDir, 'outcomes.json'));
});
afterAll(() => {
  vi.unstubAllEnvs();
  if (pipelineTmpDir) {
    rmSync(pipelineTmpDir, { recursive: true, force: true });
  }
});

describe('runAnalysis 流水线', () => {
  beforeEach(() => {
    // 重置 mock 默认值：此前"不同财务特征"用例把 getData 永久替换为 weakData、
    // 增强 mock 跨 describe 改写且无还原，依赖文件内声明顺序（乱序/重跑即破）
    vi.mocked(getData).mockResolvedValue(sampleData);
    // 这两个 mock 的目的就是「返回 undefined，迫使流水线走降级分支」。
    // buildFinancialGraph 返回 KnowledgeGraph **类实例**（含方法），无法用对象
    // 字面量伪造，故用 partial 显式声明；calculateSectorRotation 返回普通接口，
    // 直接给「空输入降级」的真实返回值（见 sectorRotation.ts 第 235 行）。
    vi.mocked(buildFinancialGraph).mockReturnValue(partial<KnowledgeGraph>({}));
    vi.mocked(calculateSectorRotation).mockReturnValue({
      date: new Date().toISOString().slice(0, 10),
      signals: [],
      topSectors: [],
      bottomSectors: [],
      summary: '无行业数据',
    });
  });

  it('装配出结构合法的分析结果', { timeout: 30000 }, async () => {
    const result = await runAnalysis('600519');
    const stock = result.stock_pool[0];

    // 基本字段
    expect(stock.stock_code).toBe('600519');
    expect(stock.stock_name).toBe('贵州茅台');
    expect(stock.industry).toBe('白酒');

    // 评分五维之和为总分
    const sd = stock.score_detail;
    const sum = sd.profit_quality + sd.growth + sd.valuation + sd.industry_boom + sd.risk_deduction;
    expect(sum).toBe(stock.total_score);
    expect(stock.total_score).toBeGreaterThanOrEqual(0);
    expect(stock.total_score).toBeLessThanOrEqual(100);

    // 评级在枚举内
    expect(['优先跟踪', '持续观察', '谨慎观望', '建议规避']).toContain(stock.rating);

    // 五位专家 + 仲裁 = 至少 6 条观点
    expect(stock.expert_opinions.length).toBeGreaterThanOrEqual(6);

    // PE 已基于 股价/eps 修正
    expect(stock.valuation.pe).toBeCloseTo(1800 / 2.5, 1);

    // 无真实历史数据时：5 个估算点仅供展示，当前真实 PE 单独标识，且不伪造历史分位结论
    expect(stock.valuation.historicalPE.length).toBe(6);
    expect(stock.valuation.historicalPE.filter((point) => point.isEstimated)).toHaveLength(5);
    expect(stock.valuation.historicalPE.at(-1)?.isEstimated).toBe(false);
    expect(stock.core_summary).toContain('数据不足（真实历史PE不足，分位不可用）');

    // 自省/跟踪/数据来源均有内容
    expect(stock.reflection_notes.length).toBeGreaterThan(0);
    expect(stock.follow_up_indicators.length).toBeGreaterThan(0);
    expect(result.data_sources.length).toBeGreaterThan(0);

    // 量化策略在无K线时为空数组（不崩溃）
    expect(Array.isArray(stock.strategyList)).toBe(true);

    // 行情历史字段已挂载（即使无K线也应为数组，供前端走势图消费）
    expect(Array.isArray(stock.priceHistory)).toBe(true);
  });

  it('核心摘要包含公司名与评级', { timeout: 30000 }, async () => {
    const result = await runAnalysis('600519');
    expect(result.stock_pool[0].core_summary).toContain('贵州茅台');
    expect(result.stock_pool[0].core_summary).toContain(result.stock_pool[0].rating);
  });

  it(
    '取数阶段把可取消 signal 交给新闻与行情上游（超时才真正断开，而非只让管线提前失败）',
    {
      timeout: 30000,
    },
    async () => {
      await runAnalysis('600519');

      // 新闻：extractNewsSignal(code, { signal })——逐端点 8s + LLM 打分 30s，
      // 3s 限时若不把 signal 交出去，这趟请求会继续跑满
      const newsCall = vi.mocked(extractNewsSignal).mock.calls.at(-1);
      expect(newsCall?.[0]).toBe('600519');
      expect(newsCall?.[1]?.signal).toBeInstanceOf(AbortSignal);

      // 行情：fetchOHLCVData(code, start, end, signal)（第 4 个参数）。
      // 取第 0 次调用：它是取数阶段那条 12s 限时的走势图请求；
      // 第 13 步策略回测还会再调一次（不套限时，故不带 signal，属另一处语义）。
      const priceCall = vi.mocked(fetchOHLCVData).mock.calls[0];
      expect(priceCall?.[0]).toBe('600519');
      expect(priceCall?.[3]).toBeInstanceOf(AbortSignal);
    },
  );

  it('不同财务特征产生不同评分（高杠杆低毛利得分更低）', { timeout: 30000 }, async () => {
    const weakData: StockDataSet = {
      ...sampleData,
      financial: {
        ...sampleFinancial,
        grossMargin: [10, 10, 10, 10, 10, 10],
        netMargin: [2, 2, 2, 2, 2, 2],
        roe: [3, 3, 3, 3, 3, 3],
        debtRatio: [85, 86, 87, 88, 89, 90],
        totalLiabilities: [850, 860, 870, 880, 890, 900],
        equity: [150, 140, 130, 120, 110, 100],
      },
    };
    const { getData } = await import('../dataService.js');
    vi.mocked(getData).mockImplementation(async () => weakData);

    const weak = await runAnalysis('601668');
    expect(weak.stock_pool[0].total_score).toBeLessThan(100);
    // 高杠杆应拉低风险维度
    expect(weak.stock_pool[0].score_detail.risk_deduction).toBeLessThan(20);
  });
});

describe('可选增强：知识图谱 / 行业轮动成功路径', () => {
  it('增强字段存在且结构合法（不改变现有输出契约）', { timeout: 30000 }, async () => {
    // 提供有效返回：知识图谱上下文 + 行业轮动信号
    vi.mocked(buildFinancialGraph).mockReturnValue({
      toContextString: () => '【知识图谱】stock:600519 贵州茅台 ->[belongs_to]-> 白酒',
    } as ReturnType<typeof buildFinancialGraph>);
    vi.mocked(calculateSectorRotation).mockReturnValue({
      date: '2026-08-08',
      signals: [
        {
          sector: '白酒',
          prosperity: 60,
          trend: 55,
          crowding: 40,
          compositeScore: 62,
          rank: 1,
          recommendation: 'overweight' as const,
        },
      ],
      topSectors: ['白酒'],
      bottomSectors: [],
      summary: '本期共评估 1 个行业。超配：白酒；低配：无。',
    });

    const result = await runAnalysis('600519');
    const stock = result.stock_pool[0];

    // 知识图谱上下文（有同业可比数据时附加）
    expect(stock.knowledgeGraphContext).toContain('【知识图谱】');

    // 行业轮动信号（有行业归属时附加）
    expect(stock.sectorRotation).toBeDefined();
    expect(stock.sectorRotation!.sector).toBe('白酒');
    expect(stock.sectorRotation!.rank).toBe(1);
    expect(['overweight', 'neutral', 'underweight']).toContain(
      stock.sectorRotation!.recommendation,
    );
    expect(typeof stock.sectorRotation!.compositeScore).toBe('number');
    expect(typeof stock.sectorRotation!.industryBeta).toBe('number');
    expect(stock.sectorRotation!.date).toBe('2026-08-08');

    // 核心输出契约不受增强影响
    expect(stock.stock_code).toBe('600519');
    expect(stock.total_score).toBeGreaterThanOrEqual(0);
  });
});

describe('可选增强：失败降级不崩', () => {
  it('知识图谱/行业轮动增强抛错时，报告仍正常生成且增强字段缺失', { timeout: 30000 }, async () => {
    vi.mocked(buildFinancialGraph).mockImplementation(() => {
      throw new Error('图谱构建失败');
    });
    vi.mocked(calculateSectorRotation).mockImplementation(() => {
      throw new Error('轮动计算失败');
    });

    const result = await runAnalysis('600519');
    const stock = result.stock_pool[0];

    // 输出契约不变：核心字段仍完整
    expect(stock.stock_code).toBe('600519');
    expect(stock.rating).toBeTruthy();
    expect(stock.core_summary).toContain('贵州茅台');
    expect(stock.expert_opinions.length).toBeGreaterThanOrEqual(6);

    // 增强字段降级为 undefined（try/catch 吞错，不阻断主流程）
    expect(stock.knowledgeGraphContext).toBeUndefined();
    expect(stock.sectorRotation).toBeUndefined();
  });
});

describe('并发去重（single-flight）', () => {
  beforeEach(() => {
    vi.mocked(getData).mockClear();
  });

  it(
    '同代码并发两次：只跑一轮（取数一次）、复用同一结果、两个调用都收到进度',
    { timeout: 30000 },
    async () => {
      const seenByFirst: string[] = [];
      const seenBySecond: string[] = [];
      const [first, second] = await Promise.all([
        runAnalysis('600519', (s) => seenByFirst.push(s.phase)),
        // 第二个调用者（SSE 双标签页 / compare 并发）：不得另起一轮
        runAnalysis('600519', (s) => seenBySecond.push(s.phase)),
      ]);

      // 只跑一轮：取数（昂贵上游）只发生一次
      expect(vi.mocked(getData)).toHaveBeenCalledTimes(1);
      // 复用同一结果对象（不是各自跑完后凑出两份等值结果）
      expect(second).toBe(first);
      // 进度广播给所有订阅者：第二个调用者也能看到阶段推进
      expect(seenByFirst.length).toBeGreaterThan(0);
      expect(seenBySecond.length).toBeGreaterThan(0);
    },
  );

  it('订阅者断开（SSE 客户端关闭）不影响同轮其他调用者拿到结果', { timeout: 30000 }, async () => {
    // 模拟真实时序：SSE 客户端在分析开始后断开，下一次阶段推送才发现
    let emitted = 0;
    const disconnectedAfterStart = () => {
      emitted += 1;
      if (emitted > 1) throw new Error('SSE_CLIENT_DISCONNECTED');
    };
    // 第一个调用者模拟断开的 SSE，第二个是仍在等结果的 POST/工具调用
    const results = await Promise.all([
      runAnalysis('600519', disconnectedAfterStart),
      runAnalysis('600519'),
    ]);
    expect(emitted).toBeGreaterThan(1); // 断开确实被感知到
    expect(results[0]).toBe(results[1]);
    expect(vi.mocked(getData)).toHaveBeenCalledTimes(1);
    expect(results[1].stock_pool[0].stock_code).toBe('600519');
  });

  it(
    '单消费者取消信号 → 在下个阶段边界中止（SSE_CLIENT_DISCONNECTED）',
    { timeout: 30000 },
    async () => {
      vi.mocked(getData).mockClear();
      const controller = new AbortController();
      controller.abort(); // 已断开的客户端：首个 emit 即触发孤儿判定
      await expect(runAnalysis('600519', undefined, { signal: controller.signal })).rejects.toThrow(
        'SSE_CLIENT_DISCONNECTED',
      );
      // 边界中止先于取数：没有为已离开的消费者发起任何上游请求
      expect(vi.mocked(getData)).not.toHaveBeenCalled();
    },
  );

  it('多消费者：一人取消信号不误伤另一人（共享轮次语义）', { timeout: 30000 }, async () => {
    vi.mocked(getData).mockClear();
    const controller = new AbortController();
    const promiseA = runAnalysis('600519', vi.fn(), { signal: controller.signal });
    const promiseB = runAnalysis('600519');
    controller.abort(); // A 离开，B 仍在等
    const [resultA, resultB] = await Promise.all([promiseA, promiseB]);
    expect(resultB.stock_pool[0].stock_code).toBe('600519');
    expect(resultA).toBe(resultB); // 同一轮共享结果，不是各跑一遍
    expect(vi.mocked(getData)).toHaveBeenCalledTimes(1);
  });

  it(
    '唯一订阅者断开时整轮中止（保留「无人消费即不白跑 LLM」语义）',
    { timeout: 30000 },
    async () => {
      await expect(
        runAnalysis('600519', () => {
          throw new Error('SSE_CLIENT_DISCONNECTED');
        }),
      ).rejects.toThrow('SSE_CLIENT_DISCONNECTED');
    },
  );
});

describe('并发去重：resume 语义不一致必须显式拒绝（不得静默复用）', () => {
  beforeEach(() => {
    vi.mocked(getData).mockClear();
  });

  it(
    '在途 {resume:true} + 新的 {resume:false} → 抛 ANALYSIS_IN_FLIGHT（旧行为：静默复用续跑结果）',
    { timeout: 30000 },
    async () => {
      let release: (() => void) | null = null;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      // 第一轮（续跑）卡在取数阶段，保证第二轮请求落下时它确实「在途」
      vi.mocked(getData).mockImplementation(async () => {
        await gate;
        return sampleData;
      });

      const first = runAnalysis('603288', undefined, { resume: true });
      first.catch(() => {}); // 断言只看第二轮；第一轮的失败/成功与本次无关

      // 语义冲突：调用方以为是自己要的全新分析，实际会拿到续跑轮次的结果
      // （可能来自过期断点）。现在必须「同步」抛出可判定的错误。
      let thrown: unknown;
      try {
        runAnalysis('603288', undefined, { resume: false });
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error & { code?: string }).code).toBe('ANALYSIS_IN_FLIGHT');
      expect((thrown as Error).message).toContain('该标的已有一次分析在进行中，请稍后重试');
      // 明确拒绝而不是复用了结果：第二轮没有拿到任何 AnalysisResult
      expect(thrown).not.toHaveProperty('stock_pool');

      release!();
      await first;
    },
  );

  it(
    '在途 {resume:false} + 来的也是 {resume:false} → 照旧复用同一轮（不重复取数）',
    { timeout: 30000 },
    async () => {
      let release: (() => void) | null = null;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      vi.mocked(getData).mockImplementation(async () => {
        await gate;
        return sampleData;
      });

      const first = runAnalysis('600809');
      const second = runAnalysis('600809');
      release!();

      const [a, b] = await Promise.all([first, second]);
      expect(b).toBe(a);
      expect(vi.mocked(getData)).toHaveBeenCalledTimes(1);
    },
  );

  it(
    'resume 一致（两次都是 resume:true）→ 同样复用，不并行跑双倍成本',
    { timeout: 30000 },
    async () => {
      let release: (() => void) | null = null;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      vi.mocked(getData).mockImplementation(async () => {
        await gate;
        return sampleData;
      });

      const first = runAnalysis('000568', undefined, { resume: true });
      const second = runAnalysis('000568', undefined, { resume: true });
      release!();

      const [a, b] = await Promise.all([first, second]);
      expect(b).toBe(a);
      expect(vi.mocked(getData)).toHaveBeenCalledTimes(1);
    },
  );
});

describe('专家降级披露：规则引擎结论不得被当成"专家研判"呈现', () => {
  /** 恢复被 spy 包裹的真实实现（默认 = 环境无 key → 全部 llm_unavailable） */
  afterEach(async () => {
    const actual = await vi.importActual<typeof import('../../llm/expertRunner.js')>(
      '../../llm/expertRunner.js',
    );
    vi.mocked(runExpertWithLLM).mockImplementation(actual.runExpertWithLLM);
  });

  it(
    '全部专家降级（未配置 LLM）→ limitation_explain 如实披露人数、名单与原因',
    { timeout: 30000 },
    async () => {
      const result = await runAnalysis('600001');
      const text = result.limitation_explain;

      // 复用既有字段：原有局限性文案不被替换（不是新造第二套披露机制）
      expect(text).toContain('不构成投资建议');
      // 如实披露：8 位专家全部由本地规则引擎生成，不是 LLM 研判
      expect(text).toContain('本次有 8 位专家');
      expect(text).toContain('规则引擎');
      expect(text).toContain('并非 LLM 研判');
      expect(text).toContain('未配置 LLM');
      expect(text).toContain('低于全 LLM 研判');
      // 名单可核对：读者能知道具体哪些结论来自规则
      expect(text).toContain('基本面财务专家');
      expect(text).toContain('解禁分析师');
    },
  );

  it(
    '部分专家降级（3/8 排队超时）→ 只披露这 3 位及其原因，人数准确',
    { timeout: 30000 },
    async () => {
      const degradedNames = ['估值建模专家', '资金筹码分析师', '游资分析师'];
      vi.mocked(runExpertWithLLM).mockImplementation(async (options) => {
        if (degradedNames.includes(options.expertName)) {
          // 与本模块真实降级路径等价：规则引擎结论 + 内部降级标记
          return {
            ...options.ruleFallback(),
            _degraded: true as const,
            _degradeReason: 'queue_timeout' as const,
          };
        }
        return {
          expert: options.expertName,
          arguments: [
            {
              text: `${options.expertName}：LLM 支持论点`,
              confidence: 70,
              type: 'support' as const,
              evidenceType: 'fact' as const,
            },
            {
              text: `${options.expertName}：LLM 反对论点`,
              confidence: 60,
              type: 'oppose' as const,
              evidenceType: 'inference' as const,
            },
          ],
          overallSentiment: 'neutral' as const,
          confidence: 65,
          keyPoints: [`${options.expertName}要点`],
        };
      });

      const result = await runAnalysis('600002');
      const text = result.limitation_explain;
      const opinions = result.stock_pool[0].expert_opinions;

      // 统计口径与披露一致：恰好 3 位带降级标记。
      // 注意 finalOpinion（仲裁层）也在 expert_opinions 里，测试环境下 LLM 未配置 →
      // 仲裁同样是规则引擎产物并带标记，所以这里按"非仲裁专家"统计。
      const expertOnly = opinions.filter((o) => !o.expert.startsWith('数据仲裁官'));
      expect(expertOnly.filter((o) => o._degraded === true)).toHaveLength(3);
      expect(text).toContain('本次有 3 位专家');
      expect(text).toContain('排队超时');
      for (const name of degradedNames) expect(text).toContain(name);
      // 未降级的专家不得被误报进专家名单
      expect(text).not.toContain('基本面财务专家');
      // 仲裁层单独披露（它不属于那 8 位，但同样不能让读者误以为是 LLM 仲裁）
      expect(text).toContain('【仲裁结论来源】');
      expect(text).toContain('并非 LLM 仲裁');
    },
  );

  it('反断言：全 LLM 成功时 limitation_explain 不出现降级披露', { timeout: 30000 }, async () => {
    vi.mocked(runExpertWithLLM).mockImplementation(async (options) => ({
      expert: options.expertName,
      arguments: [
        {
          text: `${options.expertName}：LLM 支持论点`,
          confidence: 70,
          type: 'support' as const,
          evidenceType: 'fact' as const,
        },
        {
          text: `${options.expertName}：LLM 反对论点`,
          confidence: 60,
          type: 'oppose' as const,
          evidenceType: 'inference' as const,
        },
      ],
      overallSentiment: 'neutral' as const,
      confidence: 65,
      keyPoints: [`${options.expertName}要点`],
    }));

    const result = await runAnalysis('600003');
    const text = result.limitation_explain;

    expect(text).toContain('不构成投资建议');
    // 8 位专家全部走 LLM：不得出现"专家结论来源"披露。
    // （测试环境未配置 LLM，仲裁层仍会降级并单独披露，故不整串排除"规则引擎生成"。）
    expect(text).not.toContain('【专家结论来源】');
    expect(text).not.toContain('低于全 LLM 研判');
    const expertOnly = result.stock_pool[0].expert_opinions.filter(
      (o) => !o.expert.startsWith('数据仲裁官'),
    );
    expect(expertOnly.some((o) => o._degraded === true)).toBe(false);
  });
});
