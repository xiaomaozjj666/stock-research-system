/**
 * ============================================================================
 * /api/quant/autoresearch/* & /api/quant/news/ingest-channel 路由级契约测试
 *
 * 隔离：
 *   - AUTO_RESEARCH_LEDGER_FILE / AUTO_RESEARCH_LEDGER_MD_FILE 全部指向进程专属临时目录，
 *     并在 afterAll 彻底清理，绝不写入真实 server/data/。
 *   - 全部 2xx 响应经 withContract(rawApp) 自动按 OpenAPI 3.1 契约逐字段校验。
 * ============================================================================
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

vi.mock('../middleware.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../middleware.js')>();
  return {
    ...actual,
    quantLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
    metaLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
  };
});

vi.mock('../quant/dataProvider.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../quant/dataProvider.js')>();
  return {
    ...actual,
    fetchOHLCVData: vi.fn(),
  };
});

import { app as rawApp } from '../index.js';
import { withContract } from '../test/contractSupertest.js';
import { fetchOHLCVData } from '../quant/dataProvider.js';
import {
  clearAutoResearchLedger,
  resetAutoResearchLedgerCache,
} from '../quant/autoResearchLedger.js';
import { buildOpenApiDocument } from '../services/openapi.js';
import type { OHLCVData } from '../quant/types.js';

const app = withContract(rawApp);
const mockFetchOHLCV = vi.mocked(fetchOHLCVData);

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'routes-autoresearch-'));
const ledgerFile = path.join(tmpDir, 'autoResearchLedger.json');
const ledgerMdFile = path.join(tmpDir, 'autoResearchLedger.md');
const savedEnv = {
  json: process.env.AUTO_RESEARCH_LEDGER_FILE,
  md: process.env.AUTO_RESEARCH_LEDGER_MD_FILE,
};

function makeBars(count = 160, simulated = false): OHLCVData[] {
  const bars: OHLCVData[] = [];
  let price = 50;
  for (let i = 0; i < count; i += 1) {
    const date = new Date(Date.parse('2025-01-02T00:00:00Z') + i * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const close = Math.max(5, price * (1 + 0.001 + Math.sin(i / 8) * 0.015));
    bars.push({
      date,
      open: Number(price.toFixed(2)),
      high: Number((Math.max(price, close) * 1.01).toFixed(2)),
      low: Number((Math.min(price, close) * 0.99).toFixed(2)),
      close: Number(close.toFixed(2)),
      volume: 80_000 + i * 100,
      ...(simulated ? { isSimulated: true } : {}),
    });
    price = close;
  }
  return bars;
}

beforeAll(() => {
  process.env.AUTO_RESEARCH_LEDGER_FILE = ledgerFile;
  process.env.AUTO_RESEARCH_LEDGER_MD_FILE = ledgerMdFile;
});

afterAll(() => {
  if (savedEnv.json === undefined) delete process.env.AUTO_RESEARCH_LEDGER_FILE;
  else process.env.AUTO_RESEARCH_LEDGER_FILE = savedEnv.json;
  if (savedEnv.md === undefined) delete process.env.AUTO_RESEARCH_LEDGER_MD_FILE;
  else process.env.AUTO_RESEARCH_LEDGER_MD_FILE = savedEnv.md;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  mockFetchOHLCV.mockReset();
  resetAutoResearchLedgerCache();
  clearAutoResearchLedger();
});

describe('OpenAPI 契约完整性检查', () => {
  it('全部 5 个新端点均已在 OpenAPI 文档中声明', () => {
    const doc = buildOpenApiDocument();
    const paths = doc.paths as Record<string, Record<string, unknown>>;
    expect(paths['/api/quant/autoresearch/template']?.get).toBeTruthy();
    expect(paths['/api/quant/autoresearch/parse']?.post).toBeTruthy();
    expect(paths['/api/quant/autoresearch/run']?.post).toBeTruthy();
    expect(paths['/api/quant/autoresearch/ledger']?.get).toBeTruthy();
    expect(paths['/api/quant/news/ingest-channel']?.post).toBeTruthy();
  });
});

describe('/api/quant/autoresearch/*', () => {
  it('GET /template 返回内置声明式模板与解析结构', async () => {
    const res = await request(app).get('/api/quant/autoresearch/template');
    expect(res.status).toBe(200);
    expect(res.body.template).toContain('## Budget');
    expect(res.body.parsed.objective).toBe('composite');
    expect(res.body.parsed.hypotheses.length).toBeGreaterThan(0);
  });

  it('POST /parse 校验合法与非法 program.md，并拦截空入参与超长入参', async () => {
    const ok = await request(app).post('/api/quant/autoresearch/parse').send({
      markdown:
        '# Quick Plan\nobjective: sharpe\n## Hypotheses\n- id: h1 | type: ma_cross | params: shortPeriod=5, longPeriod=20',
    });
    expect(ok.status).toBe(200);
    expect(ok.body.valid).toBe(true);
    expect(ok.body.program.name).toBe('Quick Plan');

    const badSyntax = await request(app).post('/api/quant/autoresearch/parse').send({
      markdown: '# Broken\nobjective: unknown_metric\n',
    });
    expect(badSyntax.status).toBe(200);
    expect(badSyntax.body.valid).toBe(false);
    expect(badSyntax.body.errors.length).toBeGreaterThan(0);

    const missing = await request(app).post('/api/quant/autoresearch/parse').send({});
    expect(missing.status).toBe(400);

    const huge = await request(app)
      .post('/api/quant/autoresearch/parse')
      .send({ markdown: 'x'.repeat(70_000) });
    expect(huge.status).toBe(413);
  });

  it('POST /run 支持内联 OHLCV 离线运行、落盘双格式台账以及 dryRun 模式', async () => {
    const bars = makeBars(160);
    const md = `# 路由离线策略研究
objective: composite
## Budget
- maxIterations: 3
- maxDurationMs: 10000
## Gates
- minWalkForwardRatio: 0
- maxDrawdown: 90
- minDsr: 0
- minSamples: 20
- requireCscvPass: false
## Hypotheses
- id: ma1 | type: ma_cross | params: shortPeriod=5, longPeriod=20
- id: ma2 | type: ma_cross | params: shortPeriod=8, longPeriod=25
`;
    const runRes = await request(app).post('/api/quant/autoresearch/run').send({
      markdown: md,
      stockCode: '600519',
      ohlcv: bars,
    });
    expect(runRes.status).toBe(200);
    expect(runRes.body.ledgerSaved).toBe(true);
    expect(runRes.body.summary.evaluated).toBe(2);
    expect(fs.existsSync(ledgerFile)).toBe(true);
    expect(fs.existsSync(ledgerMdFile)).toBe(true);

    // dryRun 不增加台账条数
    const dryRes = await request(app).post('/api/quant/autoresearch/run').send({
      markdown: md,
      stockCode: '600519',
      ohlcv: bars,
      dryRun: true,
    });
    expect(dryRes.status).toBe(200);
    expect(dryRes.body.dryRun).toBe(true);
    expect(dryRes.body.ledgerSaved).toBe(false);

    const ledgerRes = await request(app).get('/api/quant/autoresearch/ledger?limit=10');
    expect(ledgerRes.status).toBe(200);
    expect(ledgerRes.body.limit).toBe(10);
    expect(ledgerRes.body.items.length).toBe(1);
    expect(ledgerRes.body.summary.totalRuns).toBe(1);
    expect(ledgerRes.body.markdown).toContain('路由离线策略研究');

    const capped = await request(app).get('/api/quant/autoresearch/ledger?limit=9999');
    expect(capped.status).toBe(200);
    expect(capped.body.limit).toBe(200);

    const fallbackLimit = await request(app).get('/api/quant/autoresearch/ledger?limit=abc');
    expect(fallbackLimit.status).toBe(200);
    expect(fallbackLimit.body.limit).toBe(20);
  });

  it('POST /run 支持封存留出盲测 holdoutRatio/holdoutBars、蒙特卡洛评级、dryRun 标记与契约校验', async () => {
    const bars = makeBars(180);
    const md = `# 路由留出盲测
objective: sharpe
## Budget
- maxIterations: 2
- maxDurationMs: 10000
## Gates
- minWalkForwardRatio: 0
- maxDrawdown: 90
- minDsr: 0
- minSamples: 20
- requireCscvPass: false
## Hypotheses
- id: ma1 | type: ma_cross | params: shortPeriod=5, longPeriod=20
- id: ma2 | type: ma_cross | params: shortPeriod=8, longPeriod=25
`;
    // 正式运行：启封一次性留出盲测并落盘，同时产出蒙特卡洛评级与 dryRunExcludedFromCumulativeTrials=false
    const res1 = await request(app).post('/api/quant/autoresearch/run').send({
      markdown: md,
      stockCode: '600519',
      ohlcv: bars,
      holdoutRatio: 0.2,
    });
    expect(res1.status).toBe(200);
    expect(res1.body.dryRunExcludedFromCumulativeTrials).toBe(false);
    expect(res1.body.monteCarlo).not.toBeNull();
    expect(res1.body.summary.robustnessGrade).toBe(res1.body.monteCarlo.robustnessGrade);
    expect(res1.body.holdoutEvaluation).not.toBeNull();
    expect(res1.body.holdoutEvaluation.evaluatedOnce).toBe(true);
    expect(res1.body.holdoutEvaluation.barsCount).toBe(36);
    expect(res1.body.holdoutEvaluation.priorEvaluationsOnSameHoldout).toBe(0);
    expect(res1.body.holdoutEvaluation.repeatedHoldoutWarning).toBeUndefined();

    // 同一留出集再次运行：检出重复窥视告警
    const res2 = await request(app).post('/api/quant/autoresearch/run').send({
      markdown: md,
      stockCode: '600519',
      ohlcv: bars,
      holdoutBars: 36,
    });
    expect(res2.status).toBe(200);
    expect(res2.body.holdoutEvaluation.priorEvaluationsOnSameHoldout).toBe(1);
    expect(res2.body.holdoutEvaluation.repeatedHoldoutWarning).toContain('已被评估过 1 次');

    // dryRun 演练：透明标明不计入累计试验，且保持留出集封存
    const dryRes = await request(app).post('/api/quant/autoresearch/run').send({
      markdown: md,
      stockCode: '600519',
      ohlcv: bars,
      holdoutRatio: 0.2,
      dryRun: true,
    });
    expect(dryRes.status).toBe(200);
    expect(dryRes.body.dryRunExcludedFromCumulativeTrials).toBe(true);
    expect(dryRes.body.holdoutEvaluation).toBeNull();

    // 非法 holdoutRatio / holdoutBars 均返回 400
    expect(
      (
        await request(app)
          .post('/api/quant/autoresearch/run')
          .send({ markdown: md, ohlcv: bars, holdoutRatio: 0.8 })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .post('/api/quant/autoresearch/run')
          .send({ markdown: md, ohlcv: bars, holdoutBars: -5 })
      ).status,
    ).toBe(400);
  });

  it('POST /run 支持因子模式（observations 与 panel）和 stockCode 真实拉取与模拟数据闸门', async () => {
    const observations = Array.from({ length: 60 }, (_, idx) => {
      const day = Math.floor(idx / 6) + 1;
      const stock = idx % 6;
      return {
        date: `2025-01-${String(day).padStart(2, '0')}`,
        symbol: `60000${stock}`,
        value: stock - 2.5,
        returns: { 5: (stock - 2.5) * 0.01 },
      };
    });
    const factorMd = `# 因子路由测试
objective: ic_ir
mode: factor
## Gates
- minWalkForwardRatio: 0
- maxDrawdown: 90
- minDsr: 0
- minSamples: 10
- requireCscvPass: false
## Hypotheses
- id: f1 | kind: factor | params: horizon=5
`;
    const rObs = await request(app)
      .post('/api/quant/autoresearch/run')
      .send({ markdown: factorMd, observations, dryRun: true });
    expect(rObs.status).toBe(200);
    expect(rObs.body.mode).toBe('factor');

    const panelMd = factorMd.replace(
      '- id: f1 | kind: factor | params: horizon=5',
      '- id: e1 | expression: -ret | params: horizon=5',
    );
    const rPanel = await request(app)
      .post('/api/quant/autoresearch/run')
      .send({
        markdown: panelMd,
        panel: [
          { symbol: '600001', bars: makeBars(40) },
          { symbol: '600002', bars: makeBars(40) },
          { symbol: '600003', bars: makeBars(40) },
        ],
        dryRun: true,
      });
    expect(rPanel.status).toBe(200);
    expect(rPanel.body.summary.evaluated).toBe(1);

    // stockCode 分支：真实 K 线放行，模拟 K 线 422 拒之门外，空 K 线 422
    mockFetchOHLCV.mockResolvedValueOnce(makeBars(120, false));
    const rReal = await request(app)
      .post('/api/quant/autoresearch/run')
      .send({ stockCode: '600519', dryRun: true });
    expect(rReal.status).toBe(200);

    mockFetchOHLCV.mockResolvedValueOnce(makeBars(120, true));
    const rSim = await request(app)
      .post('/api/quant/autoresearch/run')
      .send({ stockCode: '600519', dryRun: true });
    expect(rSim.status).toBe(422);

    mockFetchOHLCV.mockResolvedValueOnce([]);
    const rEmpty = await request(app)
      .post('/api/quant/autoresearch/run')
      .send({ stockCode: '600519', dryRun: true });
    expect(rEmpty.status).toBe(422);
  });

  it('POST /run 拒绝非法参数（dryRun、markdown、ohlcv、observations、panel、缺数据）', async () => {
    expect(
      (await request(app).post('/api/quant/autoresearch/run').send({ dryRun: 'yes' })).status,
    ).toBe(400);
    expect(
      (await request(app).post('/api/quant/autoresearch/run').send({ markdown: '' })).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .post('/api/quant/autoresearch/run')
          .send({ markdown: 'a'.repeat(70_000) })
      ).status,
    ).toBe(413);
    expect(
      (await request(app).post('/api/quant/autoresearch/run').send({ markdown: '# No Hyps' }))
        .status,
    ).toBe(400);
    expect((await request(app).post('/api/quant/autoresearch/run').send({})).status).toBe(400);
    expect(
      (
        await request(app)
          .post('/api/quant/autoresearch/run')
          .send({ ohlcv: makeBars(5) })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .post('/api/quant/autoresearch/run')
          .send({
            ohlcv: Array.from({ length: 10 }, () => ({
              date: 'bad',
              open: 1,
              high: 1,
              low: 1,
              close: 1,
              volume: 1,
            })),
          })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .post('/api/quant/autoresearch/run')
          .send({
            ohlcv: Array.from({ length: 10 }, () => ({
              date: '2025-01-01',
              open: -1,
              high: 1,
              low: 1,
              close: 1,
              volume: 1,
            })),
          })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .post('/api/quant/autoresearch/run')
          .send({ observations: [{ date: '2025-01-01', value: 1, returns: { 5: 0.01 } }] })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .post('/api/quant/autoresearch/run')
          .send({ panel: [{ symbol: '', bars: makeBars(15) }] })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app).post('/api/quant/autoresearch/run').send({
          markdown:
            '# Factor Missing Data\nmode: factor\n## Hypotheses\n- id: f1 | expression: -ret',
        })
      ).status,
    ).toBe(400);
  });
});

describe('POST /api/quant/news/ingest-channel', () => {
  it('成功接入多渠道结构化记录并返回符合 OpenAPI 契约的 ChannelSentimentSummary', async () => {
    const res = await request(app)
      .post('/api/quant/news/ingest-channel')
      .send({
        symbol: 'SH600519',
        now: '2026-03-10T12:00:00Z',
        channelWeights: { xueqiu: 0.7 },
        records: [
          {
            channel: 'announcement',
            symbol: '600519',
            title: '业绩超预期增长与高分红公告',
            publishedAt: '2026-03-10T08:00:00Z',
            url: 'https://data.eastmoney.com/notices/600519/1',
          },
          {
            channel: 'xueqiu',
            symbol: 'SH600519',
            title: '机构买入增持，产能释放',
            publishedAt: '2026-03-09T10:00:00Z',
            engagement: { likes: 80, replies: 20, views: 3000 },
          },
        ],
      });

    expect(res.status).toBe(200);
    expect(res.body.symbol).toBe('600519');
    expect(res.body.accepted).toBe(2);
    expect(res.body.polarity).toBeGreaterThan(0.5);
    expect(res.body.newsOverlay).toBeTruthy();
    expect(res.body.channels.length).toBe(2);
  });

  it('校验非法请求体：空数组 400、超 500 条 413、非法 now/symbol/channelWeights 400', async () => {
    expect((await request(app).post('/api/quant/news/ingest-channel').send({})).status).toBe(400);
    expect(
      (await request(app).post('/api/quant/news/ingest-channel').send({ records: [] })).status,
    ).toBe(400);

    const tooMany = Array.from({ length: 501 }, (_, i) => ({
      channel: 'xueqiu',
      symbol: '600519',
      title: `t${i}`,
      publishedAt: '2026-03-10',
    }));
    expect(
      (await request(app).post('/api/quant/news/ingest-channel').send({ records: tooMany })).status,
    ).toBe(413);

    const sample = [
      { channel: 'xueqiu', symbol: '600519', title: '利好', publishedAt: '2026-03-10' },
    ];
    expect(
      (
        await request(app)
          .post('/api/quant/news/ingest-channel')
          .send({ records: sample, symbol: '   ' })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .post('/api/quant/news/ingest-channel')
          .send({ records: sample, now: 'not-a-date' })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .post('/api/quant/news/ingest-channel')
          .send({ records: sample, channelWeights: { xueqiu: -1 } })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .post('/api/quant/news/ingest-channel')
          .send({ records: sample, channelWeights: [] })
      ).status,
    ).toBe(400);
  });
});
