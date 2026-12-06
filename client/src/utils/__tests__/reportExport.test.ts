import { describe, it, expect } from 'vitest';
import {
  exportVerifiedReportHtml,
  generateReportHtml,
  generateReportMarkdown,
} from '../reportExport';
import { lintExportedHtml, measureCjkVisualWidth, shouldBlockExport } from '../reportLint';
import type { AnalysisResult } from '../../types';
import type { FinancialData, ValuationData } from '../../api/generated';
import { partial } from '../../test/partial';

const SAMPLE: AnalysisResult = {
  research_confidence: '高',
  limitation_explain: '数据来源有限',
  data_sources: [],
  stock_pool: [
    {
      stock_code: '600519',
      stock_name: '贵州茅台',
      industry: '白酒',
      core_summary: '业绩稳健增长',
      total_score: 88,
      rating: '优先跟踪',
      score_detail: {
        profit_quality: 18,
        growth: 16,
        valuation: 15,
        industry_boom: 20,
        risk_deduction: 19,
      },
      strengths: ['品牌护城河强', '现金流充沛'],
      risk_list: ['估值偏高', '消费需求波动'],
      controversy_points: [
        {
          topic: '提价空间',
          bullishView: '提价能力强',
          bearishView: '需求疲软',
          arbitration: '中性',
          confidence: 60,
        },
      ],
      // 这两段只用于「估值/财务出现在报告里」这一层，用例不逐字段校验，
      // 故用 partial 显式声明「只实现这些字段」而非 as never 放弃整个检查。
      finance_metrics: partial<FinancialData>({}),
      valuation: partial<ValuationData>({ currentPrice: 1500, pe: 30, pb: 8 }),
      valuation_level: '偏高',
      expert_opinions: [
        {
          expert: '基本面分析师',
          arguments: [{ text: '高毛利', confidence: 90, type: 'support' }],
          overallSentiment: 'bullish',
          confidence: 90,
          keyPoints: [],
        },
      ],
      reflection_notes: [],
      // chart_list 服务端必填（ChartConfig[]）；此前前端类型误标为可选，
      // 收敛到契约类型后夹具缺字段会被类型检查抓到
      chart_list: [],
      follow_up_indicators: ['季度营收增速', '渠道库存'],
      scenarios: [
        {
          name: '乐观',
          // 契约是 0-1（与页面 ScenarioSection 的 ×100 展示一致）
          probability: 0.3,
          keyAssumptions: ['需求复苏'],
          targetPriceRange: { low: 1800, high: 2200 },
          supportingArguments: [],
          preconditions: ['宏观改善'],
        },
      ],
      strategyList: [
        {
          strategyType: 'ma_cross',
          sharpeRatio: 1.2,
          maxDrawdown: 15,
          winRate: 55,
          totalReturn: 25,
          applicableMarket: 'A',
          fatalWeakness: '震荡市频繁止损',
          backtestWarning: '',
        },
      ],
    },
  ],
};

describe('generateReportMarkdown 报告导出', () => {
  it('空结果返回空字符串', () => {
    expect(generateReportMarkdown(partial<AnalysisResult>({ stock_pool: [] }))).toBe('');
  });

  it('生成完整 Markdown：标题/摘要/评分表/优势/专家/风险/争议/情景/策略/跟踪', () => {
    const md = generateReportMarkdown(SAMPLE);
    expect(md).toContain('# 贵州茅台（600519）研究报告');
    expect(md).toContain('## 核心摘要');
    expect(md).toContain('业绩稳健增长');
    expect(md).toContain('| 盈利质量 | 18 |');
    expect(md).toContain('## 核心优势');
    expect(md).toContain('- 品牌护城河强');
    expect(md).toContain('## 专家观点');
    expect(md).toContain('### 基本面分析师：看多（置信度 90）');
    expect(md).toContain('- [支持] 高毛利');
    expect(md).toContain('## 争议焦点');
    expect(md).toContain('**提价空间**');
    expect(md).toContain('## 风险清单');
    expect(md).toContain('- 估值偏高');
    expect(md).toContain('## 情景推演');
    expect(md).toContain('**乐观（概率 30%）**');
    expect(md).toContain('## 量化策略');
    expect(md).toContain('**ma_cross**');
    expect(md).toContain('## 后续跟踪指标');
    expect(md).toContain('- [ ] 季度营收增速');
    // 末尾风险提示
    expect(md).toContain('不构成投资建议');
  });

  it('空数组区块不输出对应标题', () => {
    const empty: AnalysisResult = {
      stock_pool: [
        {
          stock_code: '000001',
          stock_name: '平安银行',
          industry: '银行',
          core_summary: 'x',
          total_score: 50,
          rating: '持续观察',
          score_detail: {
            profit_quality: 10,
            growth: 10,
            valuation: 10,
            industry_boom: 10,
            risk_deduction: 10,
          },
          strengths: [],
          risk_list: [],
          controversy_points: [],
          finance_metrics: partial<FinancialData>({}),
          valuation: partial<ValuationData>({}),
          valuation_level: '',
          expert_opinions: [],
          reflection_notes: [],
          chart_list: [],
          follow_up_indicators: [],
        },
      ],
      research_confidence: '',
      limitation_explain: '',
      data_sources: [],
    };
    const md = generateReportMarkdown(empty);
    expect(md).not.toContain('## 核心优势');
    expect(md).not.toContain('## 专家观点');
    expect(md).not.toContain('## 风险清单');
    expect(md).toContain('# 平安银行（000001）研究报告');
  });

  it('导出包含「较上次分析」对比（评分变化 + 评级演化）', () => {
    const withPrev: AnalysisResult = {
      ...SAMPLE,
      stock_pool: [
        {
          ...SAMPLE.stock_pool[0],
          total_score: 95,
          rating: '优先跟踪',
          vs_previous: {
            previous_date: '2026-07-01',
            previous_rating: '持续观察',
            previous_score: 88,
            score_delta: 7,
            rating_changed: true,
          },
        },
      ],
    };
    const md = generateReportMarkdown(withPrev);
    expect(md).toContain('较上次分析（2026-07-01）');
    expect(md).toContain('▲ +7 分');
    expect(md).toContain('评级演化：持续观察 → 优先跟踪');
  });

  it('评分下降时导出 ▼ 负增量（绿跌语义）', () => {
    const withPrev: AnalysisResult = {
      ...SAMPLE,
      stock_pool: [
        {
          ...SAMPLE.stock_pool[0],
          total_score: 70,
          rating: '持续观察',
          vs_previous: {
            previous_date: '2026-07-01',
            previous_rating: '优先跟踪',
            previous_score: 88,
            score_delta: -18,
            rating_changed: true,
          },
        },
      ],
    };
    const md = generateReportMarkdown(withPrev);
    expect(md).toContain('▼ -18 分');
    expect(md).toContain('评级演化：优先跟踪 → 持续观察');
  });

  it('导出「研究局限性」，含后端专家降级的如实披露（规则引擎结论不得被当成专家研判）', () => {
    const disclosure =
      '本分析基于公开财务数据和行业信息……' +
      '【专家结论来源】本次有 3 位专家（共 8 位：估值建模专家、资金筹码分析师、游资分析师）' +
      '的结论由本地规则引擎生成、并非 LLM 研判，原因：排队超时（上游繁忙，429 语义）；' +
      '本次结论可信度低于全 LLM 研判，请相应调低采信程度。';
    const md = generateReportMarkdown({ ...SAMPLE, limitation_explain: disclosure });

    expect(md).toContain('## 研究局限性');
    expect(md).toContain('本次有 3 位专家');
    expect(md).toContain('规则引擎生成、并非 LLM 研判');
    expect(md).toContain('低于全 LLM 研判');
    // 披露必须落在分隔线之前（正文内），而不是被追加到文件末尾提示语之后
    expect(md.indexOf('本次有 3 位专家')).toBeLessThan(md.indexOf('\n---'));
  });

  it('limitation_explain 为空时不输出「研究局限性」标题（保持既有空值行为）', () => {
    const md = generateReportMarkdown({ ...SAMPLE, limitation_explain: '' });
    expect(md).not.toContain('## 研究局限性');
  });
});

describe('generateReportHtml & exportVerifiedReportHtml —— 离线单文件 HTML 导出与 lint 门禁', () => {
  it('空结果返回空字符串且 exportVerifiedReportHtml 判定 blocked=true', () => {
    const empty = partial<AnalysisResult>({ stock_pool: [] });
    expect(generateReportHtml(empty)).toBe('');
    expect(exportVerifiedReportHtml(empty)).toEqual({ html: '', findings: [], blocked: true });
  });

  it('完整样本导出的 HTML 通过全部 reportLint 规则（0 error、0 warning）', () => {
    const rich: AnalysisResult = {
      ...SAMPLE,
      dataAsOf: '2026-11-30',
      generatedAt: '2026-12-01T09:30:00.000Z',
      stock_pool: [
        {
          ...SAMPLE.stock_pool[0],
          vs_previous: {
            previous_date: '2026-10-01',
            previous_rating: '持续观察',
            previous_score: 81,
            score_delta: 7,
            rating_changed: true,
          },
          expert_opinions: [
            ...SAMPLE.stock_pool[0].expert_opinions,
            {
              expert: '风控专家',
              arguments: [{ text: '渠道库存承压', confidence: 78, type: 'oppose' }],
              overallSentiment: 'bearish',
              confidence: 78,
              keyPoints: [],
            },
            {
              expert: '行业专家',
              arguments: [{ text: '竞争格局稳定', confidence: 70, type: 'support' }],
              overallSentiment: 'neutral',
              confidence: 70,
              keyPoints: [],
            },
          ],
          strategyList: [
            {
              ...SAMPLE.stock_pool[0].strategyList![0],
              backtestWarning: '样本期较短需警惕过拟合',
            },
          ],
        },
      ],
    };

    const { html, findings, blocked } = exportVerifiedReportHtml(rich, {
      strictErrors: true,
      strictAll: true,
    });
    expect(findings).toEqual([]);
    expect(blocked).toBe(false);
    expect(html).toContain('<!doctype html>');
    expect(html).toContain('role="img"');
    expect(html).toContain('五维评分柱状图');
    expect(html).toContain('数据截止：2026-11-30 收盘');
    expect(html).toContain('较上次分析（2026-10-01）');
    expect(html).toContain('回测警示：样本期较短需警惕过拟合');
    expect(html).toContain('研究局限性');
  });

  it('转义特殊字符并抵御 HTML/javascript: 注入，且异常长股票名自动收敛到 CJK 宽度预算', () => {
    const tricky: AnalysisResult = {
      ...SAMPLE,
      limitation_explain: '',
      stock_pool: [
        {
          ...SAMPLE.stock_pool[0],
          stock_name:
            '超长测试股份有限公司名称超过三十六个中文字符宽度上限验证截断行为<script>alert(1)</script>',
          core_summary: '摘要含 <img src="https://evil.test/x.png"> 与 javascript:alert(1) 文本',
          total_score: Number.NaN,
          vs_previous: {
            previous_date: '2026-10-01',
            previous_rating: '优先跟踪',
            previous_score: 88,
            score_delta: -5,
            rating_changed: false,
          },
          strengths: [],
          expert_opinions: [],
          controversy_points: [],
          risk_list: [],
          scenarios: [],
          strategyList: [],
          follow_up_indicators: [],
        },
      ],
    };

    const html = generateReportHtml(tricky);
    const findings = lintExportedHtml(html);
    expect(findings).toEqual([]);
    expect(shouldBlockExport(findings, true, true)).toBe(false);
    // 原样 HTML/script 标签被安全转义，不成为可执行节点或远程资产
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img src="https://evil.test/x.png">');
    expect(html).toContain('&lt;script&gt;');
    // 标题渲染文本（解码实体后）严格在 36 em 预算内且带省略号
    const titleMatch = html.match(/<title>([\s\S]*?)<\/title>/);
    expect(titleMatch).not.toBeNull();
    const decodedTitle = titleMatch![1]
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');
    expect(decodedTitle.endsWith('…')).toBe(true);
    expect(measureCjkVisualWidth(decodedTitle)).toBeLessThanOrEqual(36);
  });
});
