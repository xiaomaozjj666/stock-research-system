/**
 * TradingAgents 风格多空证据计分板（纯函数，零网络/LLM 调用）
 * ----------------------------------------------------------------------------
 * 从 `expert_opinions` 聚合多空票数、置信度加权净倾向、分歧度分级、高置信少数派
 * 异议警示（风险/估值专家优先）、论据证据类型统计（事实/推演/假设）以及按置信度
 * 排序的可筛选多空论据列表；同时兼容 SQLite 历史快照中缺失 `evidenceType` 的旧数据。
 */

export type EvidenceType = 'fact' | 'inference' | 'hypothesis' | 'assumption';
export type EvidenceFilter = 'all' | 'fact' | 'high_conf';
export type DissentTier = 'consensus' | 'mild' | 'polarized';

export interface DebateArgumentInput {
  text: string;
  confidence: number;
  type: 'support' | 'oppose';
  evidenceType?: EvidenceType;
}

export interface DebateOpinionInput {
  expert: string;
  arguments: DebateArgumentInput[];
  overallSentiment: 'bullish' | 'neutral' | 'bearish';
  confidence: number;
  keyPoints?: string[];
}

export interface EvidenceBreakdown {
  fact: number;
  inference: number;
  hypothesis: number;
  unknown: number;
  total: number;
}

export interface RankedDebateArgument {
  expert: string;
  expertSentiment: 'bullish' | 'neutral' | 'bearish';
  text: string;
  confidence: number;
  type: 'support' | 'oppose';
  evidenceType?: EvidenceType;
}

export interface MinorityDissentAlert {
  expert: string;
  sentiment: 'bullish' | 'bearish';
  confidence: number;
  isRiskOrValuation: boolean;
  topArgument: string;
}

export interface DebateScorecard {
  totalExperts: number;
  counts: { bullish: number; neutral: number; bearish: number };
  /** 置信度加权净倾向 ∈ [-100, +100]（正=偏多，负=偏空） */
  netConviction: number;
  majoritySentiment: 'bullish' | 'neutral' | 'bearish';
  dissentTier: DissentTier;
  dissentLabel: '一致' | '轻度分歧' | '剧烈分歧';
  dissentAlerts: MinorityDissentAlert[];
  bullEvidence: EvidenceBreakdown;
  bearEvidence: EvidenceBreakdown;
  bullArguments: RankedDebateArgument[];
  bearArguments: RankedDebateArgument[];
}

const RISK_OR_VALUATION_RE = /风险|风控|估值/;
const HIGH_CONF_THRESHOLD = 70;

function clampConfidence(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(100, v));
}

function emptyEvidence(): EvidenceBreakdown {
  return { fact: 0, inference: 0, hypothesis: 0, unknown: 0, total: 0 };
}

function tallyEvidence(args: RankedDebateArgument[]): EvidenceBreakdown {
  const out = emptyEvidence();
  for (const a of args) {
    out.total += 1;
    if (a.evidenceType === 'fact') out.fact += 1;
    else if (a.evidenceType === 'inference') out.inference += 1;
    else if (a.evidenceType === 'hypothesis' || a.evidenceType === 'assumption') {
      out.hypothesis += 1;
    } else {
      out.unknown += 1;
    }
  }
  return out;
}

function rankArgs(args: RankedDebateArgument[]): RankedDebateArgument[] {
  return [...args].sort((a, b) => {
    if (b.confidence !== a.confidence) return b.confidence - a.confidence;
    const aFact = a.evidenceType === 'fact' ? 1 : 0;
    const bFact = b.evidenceType === 'fact' ? 1 : 0;
    return bFact - aFact;
  });
}

/** 按筛选模式过滤多空论据（全部 / 仅事实 / 高置信≥70） */
export function filterDebateArguments(
  args: RankedDebateArgument[],
  filter: EvidenceFilter,
): RankedDebateArgument[] {
  if (filter === 'fact') return args.filter((a) => a.evidenceType === 'fact');
  if (filter === 'high_conf') return args.filter((a) => a.confidence >= HIGH_CONF_THRESHOLD);
  return args;
}

/** 从多专家观点构建多空证据计分板 */
export function buildDebateScorecard(opinions: DebateOpinionInput[] = []): DebateScorecard {
  const totalExperts = opinions.length;
  if (totalExperts === 0) {
    return {
      totalExperts: 0,
      counts: { bullish: 0, neutral: 0, bearish: 0 },
      netConviction: 0,
      majoritySentiment: 'neutral',
      dissentTier: 'consensus',
      dissentLabel: '一致',
      dissentAlerts: [],
      bullEvidence: emptyEvidence(),
      bearEvidence: emptyEvidence(),
      bullArguments: [],
      bearArguments: [],
    };
  }

  let bullish = 0;
  let neutral = 0;
  let bearish = 0;
  let weightedSum = 0;
  let weightTotal = 0;

  const rawBull: RankedDebateArgument[] = [];
  const rawBear: RankedDebateArgument[] = [];

  for (const op of opinions) {
    const conf = clampConfidence(op.confidence);
    weightTotal += conf;
    if (op.overallSentiment === 'bullish') {
      bullish += 1;
      weightedSum += conf;
    } else if (op.overallSentiment === 'bearish') {
      bearish += 1;
      weightedSum -= conf;
    } else {
      neutral += 1;
    }

    for (const arg of op.arguments ?? []) {
      const entry: RankedDebateArgument = {
        expert: op.expert,
        expertSentiment: op.overallSentiment,
        text: arg.text,
        confidence: clampConfidence(arg.confidence),
        type: arg.type,
        evidenceType: arg.evidenceType,
      };
      if (arg.type === 'support') rawBull.push(entry);
      else rawBear.push(entry);
    }
  }

  const netConviction = weightTotal > 0 ? Math.round((weightedSum / weightTotal) * 100) : 0;

  // 多数派方向：看多与看空票数不同时取占优侧（仅当高于中性或与中性并列）
  let majoritySentiment: 'bullish' | 'neutral' | 'bearish' = 'neutral';
  if (bullish > bearish && bullish >= neutral) majoritySentiment = 'bullish';
  else if (bearish > bullish && bearish >= neutral) majoritySentiment = 'bearish';
  else if (bullish > bearish && neutral < totalExperts) majoritySentiment = 'bullish';
  else if (bearish > bullish && neutral < totalExperts) majoritySentiment = 'bearish';

  // 分歧度分级：多空直接对立且少数派占比 ≥ 30% 为「剧烈分歧」；全员一致为「一致」；其余「轻度分歧」
  let dissentTier: DissentTier;
  const maxBucket = Math.max(bullish, neutral, bearish);
  if (bullish > 0 && bearish > 0) {
    const opposeRatio = Math.min(bullish, bearish) / totalExperts;
    dissentTier = opposeRatio >= 0.3 ? 'polarized' : 'mild';
  } else {
    dissentTier = maxBucket === totalExperts ? 'consensus' : 'mild';
  }
  const dissentLabel =
    dissentTier === 'polarized' ? '剧烈分歧' : dissentTier === 'mild' ? '轻度分歧' : '一致';

  // 高置信少数派异议警示：专家持与多数派相反立场且置信度 ≥ 70（风险/估值专家置顶）
  const dissentAlerts: MinorityDissentAlert[] = [];
  if (majoritySentiment === 'bullish' || majoritySentiment === 'bearish') {
    const minoritySide = majoritySentiment === 'bullish' ? 'bearish' : 'bullish';
    for (const op of opinions) {
      const conf = clampConfidence(op.confidence);
      if (op.overallSentiment === minoritySide && conf >= HIGH_CONF_THRESHOLD) {
        const preferredType = minoritySide === 'bearish' ? 'oppose' : 'support';
        const matched = (op.arguments ?? [])
          .filter((a) => a.type === preferredType)
          .sort((a, b) => clampConfidence(b.confidence) - clampConfidence(a.confidence))[0];
        const fallback = (op.arguments ?? [])[0]?.text ?? op.keyPoints?.[0] ?? '';
        dissentAlerts.push({
          expert: op.expert,
          sentiment: minoritySide,
          confidence: conf,
          isRiskOrValuation: RISK_OR_VALUATION_RE.test(op.expert),
          topArgument: matched?.text ?? fallback,
        });
      }
    }
    dissentAlerts.sort(
      (a, b) =>
        Number(b.isRiskOrValuation) - Number(a.isRiskOrValuation) || b.confidence - a.confidence,
    );
  }

  const bullArguments = rankArgs(rawBull);
  const bearArguments = rankArgs(rawBear);

  return {
    totalExperts,
    counts: { bullish, neutral, bearish },
    netConviction,
    majoritySentiment,
    dissentTier,
    dissentLabel,
    dissentAlerts,
    bullEvidence: tallyEvidence(bullArguments),
    bearEvidence: tallyEvidence(bearArguments),
    bullArguments,
    bearArguments,
  };
}
