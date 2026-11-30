import { lazy, Suspense, useCallback } from 'react';
import type { AnalysisResult } from '../types';
import { formatMarketCap } from '../lib/format';
import { useCountUp } from '../hooks/useCountUp';
import { downloadMarkdown, generateReportMarkdown } from '../utils/reportExport';
import { ErrorBoundary } from './ErrorBoundary';
import { useToast } from './Toast';
import ReportHeader from './ReportHeader';
import CoreSummary from './CoreSummary';
import FinancialSection from './FinancialSection';
import ValuationSection from './ValuationSection';
import ExpertOpinions from './ExpertOpinions';
import CapitalFlowSection from './CapitalFlowSection';
import ScenarioSection from './ScenarioSection';
import StrategyListSection from './StrategyListSection';
import NewsSentimentCard from './NewsSentimentCard';
import ConsensusCard from './ConsensusCard';
import ScoringTable from './ScoringTable';
import ControversySection from './ControversySection';
import RiskSection from './RiskSection';
import ReflectionSection from './ReflectionSection';
import FollowUpSection from './FollowUpSection';
import MobileNav from './MobileNav';

// 图表区懒加载：echarts 运行时（~202KB gzip）仅在分析结果出现、真正需要渲染图表时才拉取
const ChartsSection = lazy(() => import('./ChartsSection'));

/* ===== 区块包裹：仅保留锚点 id 与滚动偏移，不做入场动画 ===== */
function RevealSection({
  children,
  id,
  className = '',
}: {
  children: React.ReactNode;
  id?: string;
  className?: string;
}) {
  return (
    <div id={id} className={className} style={{ scrollMarginTop: 96 }}>
      {children}
    </div>
  );
}

/* ===== Dashboard with count-up ===== */
function DashboardCards({ data }: { data: AnalysisResult['stock_pool'][0] }) {
  const totalScore = useCountUp(data.total_score, 1200, 0);
  const pe = useCountUp(data.valuation?.pe ?? 0, 1000, 1);
  const pb = useCountUp(data.valuation?.pb ?? 0, 1000, 2);

  return (
    <div className="dashboard-cards">
      <div className="dash-card">
        <div className="dash-label">综合评分</div>
        <div className="dash-value accent">
          {totalScore}
          <span className="dash-unit">/100</span>
        </div>
      </div>
      <div className="dash-card">
        <div className="dash-label">投资评级</div>
        <div className="dash-value">{data.rating}</div>
      </div>
      <div className="dash-card">
        <div className="dash-label">当前价格</div>
        <div className="dash-value">¥{data.valuation?.currentPrice?.toFixed(2) || '—'}</div>
      </div>
      <div className="dash-card">
        <div className="dash-label">PE / PB</div>
        <div className="dash-value">
          {pe || '—'} / {pb || '—'}
        </div>
      </div>
      <div className="dash-card">
        <div className="dash-label">市值</div>
        <div className="dash-value">{formatMarketCap(data.valuation?.marketCap)}</div>
      </div>
    </div>
  );
}

export interface ReportViewProps {
  analysisResult: AnalysisResult;
  stockData: AnalysisResult['stock_pool'][0];
  activeSection: string;
  viewingHistory: boolean;
  hasLiveResult: boolean;
  onExitHistory: () => void;
}

/**
 * 深度研究报告主视图（路由/结果级懒加载）：
 * 首屏空态或直接通过 hash 进入量化/模拟盘/自选股等页签时，不再把 16 个报告区块组件
 * 与 Markdown 导出逻辑打进首屏 modulepreload，显著减小首屏下载体积。
 */
export default function ReportView({
  analysisResult,
  stockData,
  activeSection,
  viewingHistory,
  hasLiveResult,
  onExitHistory,
}: ReportViewProps) {
  const { showToast } = useToast();

  /** 导出当前报告为 Markdown（前端生成 + 下载） */
  const handleExport = useCallback(() => {
    try {
      const item = analysisResult.stock_pool[0];
      if (!item) {
        showToast('导出失败：报告内容为空', 'error');
        return;
      }
      const md = generateReportMarkdown(analysisResult);
      downloadMarkdown(`${item.stock_name}(${item.stock_code})_研究报告.md`, md);
      showToast('研究报告已导出');
    } catch {
      showToast('导出失败，请重试', 'error');
    }
  }, [analysisResult, showToast]);

  const capitalFlow = stockData.expert_opinions.find((e) => e.expert === '资金筹码分析师');

  return (
    <div className="report-layout">
      {/* 左侧导航锚点 */}
      <nav className="side-nav">
        <a href="#summary" className={activeSection === 'summary' ? 'active' : ''}>
          核心摘要
        </a>
        <a href="#financial" className={activeSection === 'financial' ? 'active' : ''}>
          财务分析
        </a>
        <a href="#charts" className={activeSection === 'charts' ? 'active' : ''}>
          数据图表
        </a>
        <a href="#valuation" className={activeSection === 'valuation' ? 'active' : ''}>
          估值分析
        </a>
        <a href="#experts" className={activeSection === 'experts' ? 'active' : ''}>
          专家观点
        </a>
        <a href="#capital" className={activeSection === 'capital' ? 'active' : ''}>
          资金筹码
        </a>
        <a href="#scenario" className={activeSection === 'scenario' ? 'active' : ''}>
          情景推演
        </a>
        <a href="#strategy" className={activeSection === 'strategy' ? 'active' : ''}>
          量化策略
        </a>
        <a href="#scoring" className={activeSection === 'scoring' ? 'active' : ''}>
          综合评分
        </a>
        <a href="#controversy" className={activeSection === 'controversy' ? 'active' : ''}>
          争议焦点
        </a>
        <a href="#risk" className={activeSection === 'risk' ? 'active' : ''}>
          风险清单
        </a>
        <a href="#reflection" className={activeSection === 'reflection' ? 'active' : ''}>
          自省校验
        </a>
        <a href="#limitation" className={activeSection === 'limitation' ? 'active' : ''}>
          研究局限性
        </a>
        <a href="#followup" className={activeSection === 'followup' ? 'active' : ''}>
          跟踪指标
        </a>
      </nav>

      {/* 移动端导航 */}
      <MobileNav activeSection={activeSection} />

      {/* 右侧主内容 */}
      <main className="report-main">
        {/* 风险提示与历史快照合并为一个通知区：此前两条横幅叠放，把报告头部推到首屏下方 */}
        <div
          className={`disclaimer report-notice${viewingHistory ? ' report-notice-history' : ''}`}
        >
          {viewingHistory && (
            <div className="history-snapshot-banner" role="status">
              正在查看<b>历史快照</b>（非实时分析）——发起新的分析即可刷新
              {hasLiveResult && (
                <button className="btn-ghost history-return-btn" onClick={onExitHistory}>
                  返回实时分析
                </button>
              )}
            </div>
          )}
          <div>
            【风险提示】本内容依托公开市场数据进行学术投研模拟分析，所有推演假设标注【推演，存在不确定性】，不构成任何投资建议。
          </div>
        </div>

        <RevealSection>
          <ReportHeader
            data={stockData}
            research_confidence={analysisResult.research_confidence}
            onExport={handleExport}
            generatedAt={analysisResult.generatedAt}
            dataAsOf={analysisResult.dataAsOf}
          />
        </RevealSection>

        {/* Dashboard 关键指标 */}
        <RevealSection>
          <DashboardCards data={stockData} />
        </RevealSection>

        {/* 最新消息情绪（若有） */}
        {stockData.newsSentiment?.hasNews && (
          <RevealSection>
            <NewsSentimentCard data={stockData.newsSentiment} />
          </RevealSection>
        )}

        {/* 机构一致预期（若有；快照口径） */}
        {stockData.consensus && (
          <RevealSection>
            {/* 缓存回放/历史快照可能缺 ratings/forecasts 字段，兜 ErrorBoundary 防整页白屏 */}
            <ErrorBoundary label="机构一致预期">
              <ConsensusCard data={stockData.consensus} />
            </ErrorBoundary>
          </RevealSection>
        )}

        {/* 数据来源与覆盖范围（溯源表：来源 → 报告里哪些数字出自它） */}
        {analysisResult.data_sources && analysisResult.data_sources.length > 0 && (
          <RevealSection>
            <div className="card data-source-table">
              <h4 className="quant-panel-title">数据来源与覆盖范围</h4>
              <div className="data-source-table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>来源</th>
                      <th>说明</th>
                      <th>覆盖的报告模块</th>
                      <th>置信度</th>
                    </tr>
                  </thead>
                  <tbody>
                    {analysisResult.data_sources.map((src, i) => (
                      <tr key={i}>
                        <td className="ds-name">{src.name}</td>
                        <td className="ds-desc">{src.description}</td>
                        <td className="ds-coverage">{src.coverage ?? '—'}</td>
                        <td>
                          <span className="chip-confidence">{src.confidence}%</span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="batch-hint">
                各模块数字可在对应卡片中回看；公告与新闻类来源为原文口径，研判结论不构成投资建议。
              </p>
            </div>
          </RevealSection>
        )}

        <RevealSection id="summary">
          <ErrorBoundary label="核心摘要">
            <CoreSummary data={stockData} />
          </ErrorBoundary>
        </RevealSection>
        <RevealSection id="financial">
          <ErrorBoundary label="财务分析">
            <FinancialSection data={stockData.finance_metrics} />
          </ErrorBoundary>
        </RevealSection>
        <RevealSection id="charts">
          <ErrorBoundary label="数据图表">
            <Suspense fallback={<div className="charts-suspense">图表加载中…</div>}>
              <ChartsSection data={stockData} />
            </Suspense>
          </ErrorBoundary>
        </RevealSection>
        <RevealSection id="valuation">
          <ErrorBoundary label="估值分析">
            <ValuationSection
              data={stockData.valuation}
              valuation_level={stockData.valuation_level}
              stockName={stockData.stock_name}
            />
          </ErrorBoundary>
        </RevealSection>
        <RevealSection id="experts">
          <ErrorBoundary label="专家观点">
            <ExpertOpinions data={stockData.expert_opinions} />
          </ErrorBoundary>
        </RevealSection>
        {/* 资金筹码分析 */}
        {capitalFlow && (
          <RevealSection id="capital">
            <ErrorBoundary label="资金筹码">
              <CapitalFlowSection data={capitalFlow} />
            </ErrorBoundary>
          </RevealSection>
        )}
        {/* 情景推演 */}
        {stockData.scenarios && stockData.scenarios.length > 0 && (
          <RevealSection id="scenario">
            <ErrorBoundary label="情景推演">
              <ScenarioSection data={stockData.scenarios} />
            </ErrorBoundary>
          </RevealSection>
        )}
        {/* 量化策略清单 */}
        {stockData.strategyList && stockData.strategyList.length > 0 && (
          <RevealSection id="strategy">
            <ErrorBoundary label="量化策略">
              <StrategyListSection data={stockData.strategyList} />
            </ErrorBoundary>
          </RevealSection>
        )}
        <RevealSection id="scoring">
          <ErrorBoundary label="综合评分">
            <ScoringTable data={stockData} />
          </ErrorBoundary>
        </RevealSection>
        <RevealSection id="controversy">
          <ErrorBoundary label="争议焦点">
            <ControversySection data={stockData.controversy_points} />
          </ErrorBoundary>
        </RevealSection>
        <RevealSection id="risk">
          <ErrorBoundary label="风险清单">
            <RiskSection data={stockData.risk_list} attribution={stockData.riskAttribution} />
          </ErrorBoundary>
        </RevealSection>
        <RevealSection id="reflection">
          <ErrorBoundary label="自省校验">
            <ReflectionSection data={stockData.reflection_notes} />
          </ErrorBoundary>
        </RevealSection>
        {/* 研究局限性 */}
        {analysisResult.limitation_explain && (
          <RevealSection id="limitation">
            <ErrorBoundary label="研究局限性">
              <section className="report-section">
                <h2 className="limitation-title">研究局限性</h2>
                <div className="limitation-card">
                  <p>{analysisResult.limitation_explain}</p>
                </div>
              </section>
            </ErrorBoundary>
          </RevealSection>
        )}
        <RevealSection id="followup">
          <ErrorBoundary label="跟踪指标">
            <FollowUpSection
              // key 不可省：组件用 useState 初始化器读取当前股票的本地状态，
              // 若实例被复用（换股票但未卸载），上一只的星标会被写进新股票的存储键。
              key={stockData.stock_code}
              data={stockData.follow_up_indicators}
              stockCode={stockData.stock_code}
              enableThesis
              rating={stockData.rating}
              entryPrice={stockData.valuation.currentPrice}
            />
          </ErrorBoundary>
        </RevealSection>
      </main>
    </div>
  );
}
