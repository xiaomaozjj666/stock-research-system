import { memo, useMemo, useState } from 'react';
import { signCls } from '../lib/colors';
import {
  buildDebateScorecard,
  filterDebateArguments,
  type EvidenceFilter,
} from './debateScorecard';

interface ExpertArgument {
  text: string;
  confidence: number;
  type: 'support' | 'oppose';
  evidenceType?: 'fact' | 'inference' | 'hypothesis' | 'assumption';
}

function evidenceTagLabel(type?: string): string {
  if (type === 'fact') return '[事实]';
  if (type === 'inference') return '[推演]';
  if (type === 'hypothesis') return '[假设]';
  if (type === 'assumption') return '[数据不足/假设]';
  return '';
}

interface ExpertOpinion {
  expert: string;
  arguments: ExpertArgument[];
  overallSentiment: 'bullish' | 'neutral' | 'bearish';
  confidence: number;
  keyPoints: string[];
}

interface ExpertOpinionsProps {
  data: ExpertOpinion[];
}

function sentimentLabel(s: string) {
  if (s === 'bullish') return '看多';
  if (s === 'bearish') return '看空';
  return '中性';
}

const FILTER_OPTIONS: { key: EvidenceFilter; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'fact', label: '仅事实' },
  { key: 'high_conf', label: '高置信≥70' },
];

function ExpertOpinions({ data = [] }: ExpertOpinionsProps) {
  const [openIndex, setOpenIndex] = useState<number | null>(null);
  const [showMatrix, setShowMatrix] = useState(false);
  const [filter, setFilter] = useState<EvidenceFilter>('all');

  const scorecard = useMemo(() => buildDebateScorecard(data), [data]);
  const filteredBull = useMemo(
    () => filterDebateArguments(scorecard.bullArguments, filter),
    [scorecard.bullArguments, filter],
  );
  const filteredBear = useMemo(
    () => filterDebateArguments(scorecard.bearArguments, filter),
    [scorecard.bearArguments, filter],
  );

  if (data.length === 0) return null;

  const { counts, totalExperts, netConviction, dissentTier, dissentLabel, dissentAlerts } =
    scorecard;
  const bullPct = (counts.bullish / totalExperts) * 100;
  const neutralPct = (counts.neutral / totalExperts) * 100;
  const bearPct = (counts.bearish / totalExperts) * 100;

  return (
    <div className="card">
      <div className="section-title">专家观点</div>

      {/* 多空研判计分板：3 秒概览共识、分歧、事实占比与少数派异议 */}
      <div className="debate-scorecard">
        <div className="debate-scorecard-top">
          <div className="debate-votes">
            <span className="debate-vote-item val-positive">看多 {counts.bullish}</span>
            <span className="debate-vote-sep">·</span>
            <span className="debate-vote-item val-neutral">中性 {counts.neutral}</span>
            <span className="debate-vote-sep">·</span>
            <span className="debate-vote-item val-negative">看空 {counts.bearish}</span>
            <span className={`debate-conviction ${signCls(netConviction)}`}>
              净倾向 {netConviction > 0 ? `+${netConviction}` : netConviction}
            </span>
          </div>
          <div className="debate-scorecard-actions">
            <span className={`debate-tier debate-tier-${dissentTier}`}>{dissentLabel}</span>
            <button
              type="button"
              className="debate-matrix-toggle"
              aria-expanded={showMatrix}
              onClick={() => setShowMatrix((v) => !v)}
            >
              {showMatrix ? '收起多空矩阵' : '多空证据矩阵'}
            </button>
          </div>
        </div>

        <div className="debate-vote-bar" aria-label="专家多空立场分布">
          {bullPct > 0 && <span className="debate-bar-bull" style={{ width: `${bullPct}%` }} />}
          {neutralPct > 0 && (
            <span className="debate-bar-neutral" style={{ width: `${neutralPct}%` }} />
          )}
          {bearPct > 0 && <span className="debate-bar-bear" style={{ width: `${bearPct}%` }} />}
        </div>

        <div className="debate-evidence-tally">
          <span>
            看多论据({scorecard.bullEvidence.total})：事实 {scorecard.bullEvidence.fact} / 推演{' '}
            {scorecard.bullEvidence.inference} / 假设 {scorecard.bullEvidence.hypothesis}
          </span>
          <span>
            看空论据({scorecard.bearEvidence.total})：事实 {scorecard.bearEvidence.fact} / 推演{' '}
            {scorecard.bearEvidence.inference} / 假设 {scorecard.bearEvidence.hypothesis}
          </span>
        </div>

        {dissentAlerts.length > 0 && (
          <div className="debate-dissent-alert" role="note">
            <strong>高置信少数派异议警示：</strong>
            {dissentAlerts.map((a, idx) => (
              <span key={a.expert}>
                {idx > 0 ? '；' : ''}
                {`${a.expert}（${sentimentLabel(a.sentiment)} ${a.confidence}%${a.isRiskOrValuation ? '·风控/估值关键席位' : ''}）${a.topArgument ? `：${a.topArgument}` : ''}`}
              </span>
            ))}
          </div>
        )}

        {showMatrix && (
          <div className="debate-matrix-wrap">
            <div className="debate-filters" role="group" aria-label="多空论据筛选">
              {FILTER_OPTIONS.map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  className={`debate-filter-btn ${filter === opt.key ? 'active' : ''}`}
                  aria-pressed={filter === opt.key}
                  onClick={() => setFilter(opt.key)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <div className="debate-matrix">
              <div className="debate-col">
                <div className="debate-col-title val-positive">
                  看多论据（{filteredBull.length}）
                </div>
                {filteredBull.length > 0 ? (
                  filteredBull.map((arg, idx) => (
                    <div key={idx} className="debate-arg-card bull">
                      <div className="debate-arg-meta">
                        <span className="debate-arg-expert">{arg.expert}</span>
                        {arg.evidenceType && (
                          <span className={`debate-ev-pill ${arg.evidenceType}`}>
                            {evidenceTagLabel(arg.evidenceType)}
                          </span>
                        )}
                        <span className="debate-arg-conf">{arg.confidence}%</span>
                      </div>
                      <div className="debate-arg-text">{arg.text}</div>
                    </div>
                  ))
                ) : (
                  <div className="debate-col-empty">当前筛选条件下无看多论据</div>
                )}
              </div>
              <div className="debate-col">
                <div className="debate-col-title val-negative">
                  看空论据（{filteredBear.length}）
                </div>
                {filteredBear.length > 0 ? (
                  filteredBear.map((arg, idx) => (
                    <div key={idx} className="debate-arg-card bear">
                      <div className="debate-arg-meta">
                        <span className="debate-arg-expert">{arg.expert}</span>
                        {arg.evidenceType && (
                          <span className={`debate-ev-pill ${arg.evidenceType}`}>
                            {evidenceTagLabel(arg.evidenceType)}
                          </span>
                        )}
                        <span className="debate-arg-conf">{arg.confidence}%</span>
                      </div>
                      <div className="debate-arg-text">{arg.text}</div>
                    </div>
                  ))
                ) : (
                  <div className="debate-col-empty">当前筛选条件下无看空论据</div>
                )}
              </div>
            </div>
          </div>
        )}
      </div>

      {data.map((exp, i) => (
        <div className="expert-panel" key={i}>
          {/* 折叠头必须是真正的按钮：此前是纯 onClick 的 div，
              键盘无法聚焦、读屏也读不出"可展开"——整块专家观点等于打不开。
              aria-expanded 让读屏能播报展开状态。 */}
          <button
            type="button"
            className="expert-header"
            aria-expanded={openIndex === i}
            onClick={() => setOpenIndex(openIndex === i ? null : i)}
          >
            <span className="expert-name">{exp.expert}</span>
            <span className="expert-header-right">
              <span className="confidence-badge">{exp.confidence}%</span>
              <span className={`expert-sentiment ${exp.overallSentiment}`}>
                {sentimentLabel(exp.overallSentiment)}
              </span>
              <span className="expert-arrow">{openIndex === i ? '▾' : '▸'}</span>
            </span>
          </button>
          <div
            className={`expert-body ${openIndex === i ? 'expert-body-open' : 'expert-body-closed'}`}
          >
            <div className="expert-args">
              {exp.arguments.map((arg, j) => (
                <div key={j} className={`arg-item ${arg.type}`}>
                  {arg.text}
                  {arg.evidenceType && (
                    <span className={`evidence-tag ${arg.evidenceType}`}>
                      {evidenceTagLabel(arg.evidenceType)}
                    </span>
                  )}
                  <span className="confidence-badge confidence-badge-spaced">
                    {arg.confidence}%
                  </span>
                </div>
              ))}
            </div>
            {(exp.keyPoints ?? []).length > 0 && (
              <div className="expert-keypoints">
                <strong className="keypoints-label">关键要点：</strong>
                <ul>
                  {exp.keyPoints.map((kp, j) => (
                    <li key={j}>{kp}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

// App 的滚动/悬停等本地状态变化频率高，memo 避免纯数据展示区块随之全量重渲染
export default memo(ExpertOpinions);
