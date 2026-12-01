import { describe, it, expect } from 'vitest';
import {
  buildDebateScorecard,
  filterDebateArguments,
  type DebateOpinionInput,
} from '../debateScorecard';

function makeOpinion(over: Partial<DebateOpinionInput> = {}): DebateOpinionInput {
  return {
    expert: '基本面分析师',
    overallSentiment: 'bullish',
    confidence: 80,
    arguments: [{ text: '毛利率维持高位', confidence: 85, type: 'support', evidenceType: 'fact' }],
    keyPoints: ['护城河稳固'],
    ...over,
  };
}

describe('buildDebateScorecard', () => {
  it('空列表安全返回零态与「一致」档位', () => {
    const sc = buildDebateScorecard([]);
    expect(sc.totalExperts).toBe(0);
    expect(sc.counts).toEqual({ bullish: 0, neutral: 0, bearish: 0 });
    expect(sc.netConviction).toBe(0);
    expect(sc.dissentTier).toBe('consensus');
    expect(sc.dissentLabel).toBe('一致');
    expect(sc.dissentAlerts).toEqual([]);
    expect(sc.bullEvidence.total).toBe(0);
    expect(sc.bearEvidence.total).toBe(0);
  });

  it('全员一致看多：净倾向 +100、一致、无少数派异议', () => {
    const sc = buildDebateScorecard([
      makeOpinion({ expert: '基本面', confidence: 80 }),
      makeOpinion({ expert: '行业', confidence: 90 }),
      makeOpinion({ expert: '估值', confidence: 70 }),
    ]);
    expect(sc.counts).toEqual({ bullish: 3, neutral: 0, bearish: 0 });
    expect(sc.netConviction).toBe(100);
    expect(sc.majoritySentiment).toBe('bullish');
    expect(sc.dissentTier).toBe('consensus');
    expect(sc.dissentLabel).toBe('一致');
    expect(sc.dissentAlerts).toEqual([]);
  });

  it('4v4 多空对垒：净倾向 0、剧烈分歧（polarized）', () => {
    const sc = buildDebateScorecard([
      makeOpinion({ expert: 'A', overallSentiment: 'bullish', confidence: 80 }),
      makeOpinion({ expert: 'B', overallSentiment: 'bullish', confidence: 80 }),
      makeOpinion({ expert: 'C', overallSentiment: 'bullish', confidence: 80 }),
      makeOpinion({ expert: 'D', overallSentiment: 'bullish', confidence: 80 }),
      makeOpinion({ expert: 'E', overallSentiment: 'bearish', confidence: 80 }),
      makeOpinion({ expert: 'F', overallSentiment: 'bearish', confidence: 80 }),
      makeOpinion({ expert: 'G', overallSentiment: 'bearish', confidence: 80 }),
      makeOpinion({ expert: 'H', overallSentiment: 'bearish', confidence: 80 }),
    ]);
    expect(sc.counts).toEqual({ bullish: 4, neutral: 0, bearish: 4 });
    expect(sc.netConviction).toBe(0);
    expect(sc.dissentTier).toBe('polarized');
    expect(sc.dissentLabel).toBe('剧烈分歧');
    expect(sc.dissentAlerts).toEqual([]);
  });

  it('高置信少数派风险/估值专家异议警示：优先置顶，低于 70 不触发', () => {
    const sc = buildDebateScorecard([
      makeOpinion({ expert: '基本面', overallSentiment: 'bullish', confidence: 80 }),
      makeOpinion({ expert: '行业', overallSentiment: 'bullish', confidence: 85 }),
      makeOpinion({ expert: '资金', overallSentiment: 'bullish', confidence: 75 }),
      makeOpinion({ expert: '题材', overallSentiment: 'bullish', confidence: 70 }),
      makeOpinion({ expert: '政策', overallSentiment: 'bullish', confidence: 72 }),
      makeOpinion({
        expert: '情绪观察员',
        overallSentiment: 'bearish',
        confidence: 65, // < 70 不触发
        arguments: [
          { text: '短期情绪降温', confidence: 65, type: 'oppose', evidenceType: 'inference' },
        ],
      }),
      makeOpinion({
        expert: '技术派',
        overallSentiment: 'bearish',
        confidence: 88, // 非风控/估值，应排在风控专家之后
        arguments: [{ text: '均线破位', confidence: 88, type: 'oppose', evidenceType: 'fact' }],
      }),
      makeOpinion({
        expert: '风险控制专家',
        overallSentiment: 'bearish',
        confidence: 78,
        arguments: [
          { text: '应收账款增速远超营收', confidence: 84, type: 'oppose', evidenceType: 'fact' },
        ],
      }),
    ]);

    expect(sc.dissentTier).toBe('polarized'); // 3/8 = 37.5% >= 30%
    expect(sc.dissentAlerts).toHaveLength(2);
    expect(sc.dissentAlerts[0]).toMatchObject({
      expert: '风险控制专家',
      sentiment: 'bearish',
      confidence: 78,
      isRiskOrValuation: true,
      topArgument: '应收账款增速远超营收',
    });
    expect(sc.dissentAlerts[1]).toMatchObject({
      expert: '技术派',
      sentiment: 'bearish',
      confidence: 88,
      isRiskOrValuation: false,
    });
  });

  it('看空占多数时高置信看多少数派也触发异议警示（轻度分歧场景）', () => {
    const sc = buildDebateScorecard([
      makeOpinion({ expert: 'E1', overallSentiment: 'bearish', confidence: 80 }),
      makeOpinion({ expert: 'E2', overallSentiment: 'bearish', confidence: 80 }),
      makeOpinion({ expert: 'E3', overallSentiment: 'bearish', confidence: 80 }),
      makeOpinion({ expert: 'E4', overallSentiment: 'bearish', confidence: 80 }),
      makeOpinion({
        expert: '估值专家',
        overallSentiment: 'bullish',
        confidence: 82,
        arguments: [],
        keyPoints: ['PE 处 10% 历史低位'],
      }),
    ]);
    expect(sc.majoritySentiment).toBe('bearish');
    expect(sc.dissentTier).toBe('mild'); // 1/5 = 20% < 30%
    expect(sc.dissentLabel).toBe('轻度分歧');
    expect(sc.dissentAlerts).toHaveLength(1);
    expect(sc.dissentAlerts[0]).toMatchObject({
      expert: '估值专家',
      sentiment: 'bullish',
      isRiskOrValuation: true,
      topArgument: 'PE 处 10% 历史低位',
    });
  });

  it('统计证据类型（含 assumption 归入假设、兼容历史缺失 evidenceType）并支持筛选', () => {
    const sc = buildDebateScorecard([
      makeOpinion({
        expert: 'A',
        confidence: 0, // 顺带覆盖全零置信度分支
        overallSentiment: 'neutral',
        arguments: [
          { text: '事实A', confidence: 60, type: 'support', evidenceType: 'fact' },
          { text: '推演B', confidence: 75, type: 'support', evidenceType: 'inference' },
          { text: '假设C', confidence: 80, type: 'support', evidenceType: 'assumption' },
          { text: '旧数据无标签', confidence: 72, type: 'oppose' },
          { text: '风险假设D', confidence: 50, type: 'oppose', evidenceType: 'hypothesis' },
          { text: '风险事实E', confidence: 90, type: 'oppose', evidenceType: 'fact' },
        ],
      }),
    ]);

    expect(sc.netConviction).toBe(0);
    expect(sc.bullEvidence).toEqual({ fact: 1, inference: 1, hypothesis: 1, unknown: 0, total: 3 });
    expect(sc.bearEvidence).toEqual({ fact: 1, inference: 0, hypothesis: 1, unknown: 1, total: 3 });
    // 排序：高置信在前
    expect(sc.bullArguments.map((a) => a.text)).toEqual(['假设C', '推演B', '事实A']);
    expect(sc.bearArguments.map((a) => a.text)).toEqual(['风险事实E', '旧数据无标签', '风险假设D']);

    expect(filterDebateArguments(sc.bullArguments, 'all')).toHaveLength(3);
    expect(filterDebateArguments(sc.bullArguments, 'fact').map((a) => a.text)).toEqual(['事实A']);
    expect(filterDebateArguments(sc.bullArguments, 'high_conf').map((a) => a.text)).toEqual([
      '假设C',
      '推演B',
    ]);
  });
});
