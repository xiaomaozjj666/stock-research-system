import { signCls } from '../../lib/colors';
import type { AuditReport } from './types';

interface Props {
  data: AuditReport;
}

/**
 * 风险等级是**状态语义**（低=好、高=警示），不是数值涨跌方向，
 * 因此不能用 .chip-positive（本项目为红）/ .chip-negative（绿）——那会渲染成
 * 「低风险=红、高风险=绿」。改用状态色板：绿系 .sig-valid 表示"好/通过"，
 * .chip-danger 表示警示（见 index.css .chip-danger 注释）。
 */
function riskChipCls(level: 'low' | 'medium' | 'high'): string {
  if (level === 'low') return 'chip sig-valid';
  if (level === 'medium') return 'chip chip-neutral';
  return 'chip chip-danger';
}

function riskLabel(level: 'low' | 'medium' | 'high'): string {
  if (level === 'low') return '低';
  if (level === 'medium') return '中';
  return '高';
}

function severityIcon(severity: 'info' | 'warning' | 'critical'): string {
  if (severity === 'critical') return '✕';
  if (severity === 'warning') return '⚠';
  return 'ℹ';
}

/** 严重程度同样是状态语义：critical 用 danger（红），不用涨跌色 --color-negative（绿） */
function severityColor(severity: 'info' | 'warning' | 'critical'): string {
  if (severity === 'critical') return 'var(--color-danger)';
  if (severity === 'warning') return 'var(--color-warning)';
  return 'var(--color-info)';
}

/** 通过 = 好：用 --color-success（与 .sig-valid 同色），不是涨跌口径的 --color-positive（红） */
const PASSED_COLOR = 'var(--color-success)';

export default function AuditPanel({ data }: Props) {
  return (
    <div className="card quant-panel">
      <h3 className="quant-panel-title">回测审计报告</h3>

      <div className="quant-audit-score-block">
        <div className="quant-audit-score">
          {data.riskScore}
          <span className="quant-audit-max">/100</span>
        </div>
        <div className="quant-audit-label">风险评分</div>
      </div>

      <div className="quant-audit-risks">
        <div className="quant-audit-risk-item">
          <span className="quant-audit-risk-label">未来函数</span>
          <span className={riskChipCls(data.futureFunctionRisk)}>
            {riskLabel(data.futureFunctionRisk)}
          </span>
        </div>
        <div className="quant-audit-risk-item">
          <span className="quant-audit-risk-label">过拟合</span>
          <span className={riskChipCls(data.overfittingRisk)}>
            {riskLabel(data.overfittingRisk)}
          </span>
        </div>
        <div className="quant-audit-risk-item">
          <span className="quant-audit-risk-label">幸存者偏差</span>
          <span className={riskChipCls(data.survivorshipBias)}>
            {riskLabel(data.survivorshipBias)}
          </span>
        </div>
      </div>

      {data.checks.length > 0 && (
        <div className="quant-audit-checks">
          <h4 className="quant-subtitle">检查项</h4>
          <ul className="quant-check-list">
            {data.checks.map((check, i) => (
              <li key={i} className="quant-check-item">
                <span
                  className="quant-check-icon"
                  style={{
                    color: check.passed ? PASSED_COLOR : severityColor(check.severity),
                  }}
                >
                  {check.passed ? '✓' : severityIcon(check.severity)}
                </span>
                <div className="quant-check-body">
                  <span className="quant-check-name">{check.name}</span>
                  <span className="quant-check-detail">{check.detail}</span>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      {data.overfitAudit && (
        <div className="quant-overfit-audit">
          <h4 className="quant-subtitle">样本外稳健性与统计检验</h4>
          <div className="quant-overfit-pills">
            <span
              className={`chip ${
                data.overfitAudit.psr === null
                  ? 'chip-neutral'
                  : data.overfitAudit.psr >= 0.8
                    ? 'sig-valid'
                    : 'chip-neutral'
              }`}
            >
              PSR：
              {data.overfitAudit.psr === null
                ? '样本不足'
                : `${(data.overfitAudit.psr * 100).toFixed(1)}%`}
            </span>
            <span
              className={`chip ${
                data.overfitAudit.dsr === null
                  ? 'chip-neutral'
                  : data.overfitAudit.dsr >= 0.8
                    ? 'sig-valid'
                    : data.overfitAudit.dsr >= 0.5
                      ? 'chip-neutral'
                      : 'chip-danger'
              }`}
            >
              DSR（N={data.overfitAudit.trials}）：
              {data.overfitAudit.dsr === null
                ? '样本不足'
                : `${(data.overfitAudit.dsr * 100).toFixed(1)}%`}
            </span>
            {data.overfitAudit.walkForward &&
              (data.overfitAudit.walkForward.insufficient ? (
                <span className="chip chip-neutral">Walk-Forward：数据不足</span>
              ) : (
                <span
                  className={`chip ${data.overfitAudit.walkForward.stable ? 'sig-valid' : 'chip-danger'}`}
                >
                  OOS/IS 夏普比：{data.overfitAudit.walkForward.oosRatio.toFixed(2)}（
                  {data.overfitAudit.walkForward.stable ? '稳健' : '退化'}）
                </span>
              ))}
          </div>
          {data.overfitAudit.walkForward?.insufficient && (
            <p className="quant-overfit-note">
              数据不足：历史交易日不足 160 天，暂无法切分 Walk-Forward 滚动样本外窗口。
            </p>
          )}
          {data.overfitAudit.walkForward &&
            !data.overfitAudit.walkForward.insufficient &&
            data.overfitAudit.walkForward.folds.length > 0 && (
              <details className="quant-wf-details">
                <summary className="quant-wf-summary">
                  逐折样本内 vs 样本外明细（{data.overfitAudit.walkForward.folds.length} 折 · 均值
                  IS {data.overfitAudit.walkForward.avgTrainSharpe.toFixed(2)} → OOS{' '}
                  {data.overfitAudit.walkForward.avgTestSharpe.toFixed(2)}）
                </summary>
                <div className="quant-sensitivity-table-wrap">
                  <table className="quant-sensitivity-table">
                    <thead>
                      <tr>
                        <th>折次</th>
                        <th>样本内区间</th>
                        <th>IS 夏普</th>
                        <th>样本外区间</th>
                        <th>OOS 夏普</th>
                        <th>OOS 收益</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.overfitAudit.walkForward.folds.map((f) => (
                        <tr key={f.index}>
                          <td className="quant-mono">#{f.index + 1}</td>
                          <td className="quant-mono">
                            {f.train.start} ~ {f.train.end}
                          </td>
                          <td className="quant-mono">{f.train.sharpeRatio.toFixed(2)}</td>
                          <td className="quant-mono">
                            {f.test.start} ~ {f.test.end}
                          </td>
                          <td className="quant-mono">{f.test.sharpeRatio.toFixed(2)}</td>
                          <td className={`quant-mono ${signCls(f.test.totalReturn)}`}>
                            {f.test.totalReturn > 0 ? '+' : ''}
                            {f.test.totalReturn.toFixed(2)}%
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </details>
            )}
        </div>
      )}

      {data.reliability && (
        <div className="quant-audit-reliability">
          <h4 className="quant-subtitle">可靠性评估</h4>
          <p>{data.reliability}</p>
        </div>
      )}
    </div>
  );
}
