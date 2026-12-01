import { useMemo, useState } from 'react';
import EChart from '../../components/EChart';
import { useReducedMotion } from '../../hooks/useReducedMotion';
import { CHART_COLOR, signCls } from '../../lib/colors';
import '../../styles/tearsheet.css';
import type { BacktestResult } from './types';

interface Props {
  data: BacktestResult;
}

type ChartTab = 'underwater' | 'rollingSharpe';

const MONTH_LABELS = [
  '1月',
  '2月',
  '3月',
  '4月',
  '5月',
  '6月',
  '7月',
  '8月',
  '9月',
  '10月',
  '11月',
  '12月',
];

function fmtSignedPct(v: number): string {
  return `${v > 0 ? '+' : ''}${v.toFixed(2)}%`;
}

function cellBgCls(v: number | null): string {
  if (v === null) return 'ts-cell-empty';
  if (v > 0) return 'ts-cell-pos';
  if (v < 0) return 'ts-cell-neg';
  return '';
}

/**
 * QuantStats 级别回测诊断面板（独立懒加载 chunk）：
 * 复用既有 ECharts LineChart + areaStyle + MarkLineComponent，零新增第三方体积。
 */
export default function TearsheetPanel({ data }: Props) {
  const reducedMotion = useReducedMotion();
  const [tab, setTab] = useState<ChartTab>('underwater');
  const tearsheet = data.tearsheet;

  const underwaterOption = useMemo(() => {
    const pts = tearsheet?.underwater ?? [];
    const dates = pts.map((p) => p.date);
    const vals = pts.map((p) => p.drawdownPct);
    const maxDd = vals.length > 0 ? Math.min(...vals) : 0;

    return {
      backgroundColor: 'transparent',
      animation: !reducedMotion,
      grid: { left: 56, right: 20, top: 24, bottom: 32 },
      tooltip: {
        trigger: 'axis',
        backgroundColor: CHART_COLOR.tooltipBg,
        borderColor: CHART_COLOR.border,
        textStyle: { color: CHART_COLOR.textPrimary, fontSize: 12 },
        formatter: (params: unknown) => {
          const arr = params as { axisValue: string; value: number }[];
          if (!Array.isArray(arr) || !arr[0]) return '';
          return `${arr[0].axisValue}<br/>水下回撤: <b>${arr[0].value.toFixed(2)}%</b>`;
        },
      },
      xAxis: {
        type: 'category',
        data: dates,
        axisLine: { lineStyle: { color: CHART_COLOR.border } },
        axisLabel: { color: CHART_COLOR.textMuted, fontSize: 11 },
        splitLine: { show: false },
      },
      yAxis: {
        type: 'value',
        max: 0,
        axisLine: { show: false },
        axisLabel: {
          color: CHART_COLOR.textMuted,
          fontSize: 11,
          formatter: (v: number) => `${v.toFixed(1)}%`,
        },
        splitLine: { lineStyle: { color: CHART_COLOR.border } },
      },
      series: [
        {
          name: '水下回撤',
          type: 'line',
          data: vals,
          symbol: 'none',
          lineStyle: { color: '#e6a23c', width: 1.5 },
          itemStyle: { color: '#e6a23c' },
          areaStyle: { color: 'rgba(230, 162, 60, 0.18)' },
          markLine: {
            silent: true,
            symbol: 'none',
            lineStyle: { type: 'dashed', color: CHART_COLOR.textMuted, width: 1 },
            label: { color: CHART_COLOR.textMuted, fontSize: 10 },
            data:
              maxDd < 0
                ? [
                    { yAxis: 0, name: '峰值' },
                    { yAxis: maxDd, name: `最大 ${maxDd.toFixed(1)}%` },
                  ]
                : [{ yAxis: 0, name: '峰值' }],
          },
        },
      ],
    };
  }, [tearsheet, reducedMotion]);

  const rollingSharpeOption = useMemo(() => {
    const pts = tearsheet?.rollingSharpe ?? [];
    const dates = pts.map((p) => p.date);
    const vals = pts.map((p) => p.value);

    return {
      backgroundColor: 'transparent',
      animation: !reducedMotion,
      grid: { left: 56, right: 20, top: 24, bottom: 32 },
      tooltip: {
        trigger: 'axis',
        backgroundColor: CHART_COLOR.tooltipBg,
        borderColor: CHART_COLOR.border,
        textStyle: { color: CHART_COLOR.textPrimary, fontSize: 12 },
        formatter: (params: unknown) => {
          const arr = params as { axisValue: string; value: number }[];
          if (!Array.isArray(arr) || !arr[0]) return '';
          return `${arr[0].axisValue}<br/>63日滚动夏普: <b>${arr[0].value.toFixed(2)}</b>`;
        },
      },
      xAxis: {
        type: 'category',
        data: dates,
        axisLine: { lineStyle: { color: CHART_COLOR.border } },
        axisLabel: { color: CHART_COLOR.textMuted, fontSize: 11 },
        splitLine: { show: false },
      },
      yAxis: {
        type: 'value',
        axisLine: { show: false },
        axisLabel: {
          color: CHART_COLOR.textMuted,
          fontSize: 11,
          formatter: (v: number) => v.toFixed(1),
        },
        splitLine: { lineStyle: { color: CHART_COLOR.border } },
      },
      series: [
        {
          name: '63日滚动夏普',
          type: 'line',
          data: vals,
          smooth: true,
          symbol: 'none',
          lineStyle: { color: CHART_COLOR.accent, width: 1.8 },
          itemStyle: { color: CHART_COLOR.accent },
          areaStyle: { color: 'rgba(76, 141, 255, 0.10)' },
          markLine: {
            silent: true,
            symbol: 'none',
            lineStyle: { type: 'dashed', color: CHART_COLOR.textMuted, width: 1 },
            label: { color: CHART_COLOR.textMuted, fontSize: 10 },
            data: [
              { yAxis: 0, name: '0' },
              { yAxis: 1, name: '1.0' },
            ],
          },
        },
      ],
    };
  }, [tearsheet, reducedMotion]);

  if (!tearsheet) return null;

  const { ratios, monthlyReturns, topDrawdowns, rollingSharpe, underwater } = tearsheet;

  const kpis: { label: string; value: string; tone: string }[] = [
    ...(typeof data.sortinoRatio === 'number'
      ? [{ label: '索提诺比率', value: data.sortinoRatio.toFixed(2), tone: 'val-neutral' }]
      : []),
    { label: '盈亏比', value: data.profitFactor.toFixed(2), tone: 'val-neutral' },
    { label: 'Calmar', value: ratios.calmarRatio.toFixed(2), tone: 'val-neutral' },
    { label: '恢复因子', value: ratios.recoveryFactor.toFixed(2), tone: 'val-neutral' },
    { label: 'CVaR 95%', value: `${ratios.cvar95.toFixed(2)}%`, tone: 'val-warn' },
    { label: '尾部比率', value: ratios.tailRatio.toFixed(2), tone: 'val-neutral' },
    { label: 'Omega', value: ratios.omegaRatio.toFixed(2), tone: 'val-neutral' },
    {
      label: '年化波动',
      value: `${ratios.annualizedVolatility.toFixed(2)}%`,
      tone: 'val-neutral',
    },
    { label: '最长回撤期', value: `${ratios.maxDrawdownDays}天`, tone: 'val-warn' },
  ];

  return (
    <div className="card quant-panel ts-panel">
      <div className="ts-header">
        <h3 className="quant-panel-title">回测深度诊断（Tearsheet）</h3>
        <div className="ts-tabs" role="tablist" aria-label="回测诊断视图">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'underwater'}
            className={`ts-tab ${tab === 'underwater' ? 'active' : ''}`}
            onClick={() => setTab('underwater')}
          >
            水下回撤
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'rollingSharpe'}
            className={`ts-tab ${tab === 'rollingSharpe' ? 'active' : ''}`}
            onClick={() => setTab('rollingSharpe')}
          >
            63日滚动夏普
          </button>
        </div>
      </div>

      <div className="ts-ratios-grid">
        {kpis.map((item) => (
          <div key={item.label} className="ts-ratio-card">
            <div className={`ts-ratio-val ${item.tone}`}>{item.value}</div>
            <div className="ts-ratio-label">{item.label}</div>
          </div>
        ))}
      </div>

      {tab === 'underwater' ? (
        underwater.length > 0 ? (
          <EChart
            option={underwaterOption}
            className="ts-chart-wrap"
            ariaLabel="水下回撤曲线（相对历史峰值的百分比跌幅）"
          />
        ) : (
          <div className="ts-empty-note">暂无净值曲线数据</div>
        )
      ) : rollingSharpe.length > 0 ? (
        <EChart
          option={rollingSharpeOption}
          className="ts-chart-wrap"
          ariaLabel="63交易日滚动年化夏普比率曲线"
        />
      ) : (
        <div className="ts-empty-note">回测区间不足 64 个交易日，暂无法计算 63 日滚动夏普</div>
      )}

      {monthlyReturns.length > 0 && (
        <div>
          <h4 className="quant-subtitle">月度收益日历（%）</h4>
          <div className="ts-table-wrap">
            <table className="ts-calendar-table">
              <thead>
                <tr>
                  <th>年份</th>
                  {MONTH_LABELS.map((m) => (
                    <th key={m}>{m}</th>
                  ))}
                  <th>全年</th>
                </tr>
              </thead>
              <tbody>
                {monthlyReturns.map((row) => (
                  <tr key={row.year}>
                    <td className="ts-year-cell">{row.year}</td>
                    {row.months.map((val, idx) => (
                      <td
                        key={idx}
                        className={`${cellBgCls(val)} ${val === null ? '' : signCls(val)}`.trim()}
                      >
                        {val === null ? '—' : fmtSignedPct(val)}
                      </td>
                    ))}
                    <td className={`ts-ytd-cell ${cellBgCls(row.ytd)} ${signCls(row.ytd)}`.trim()}>
                      {fmtSignedPct(row.ytd)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <div>
        <h4 className="quant-subtitle">历史前三大回撤区间</h4>
        {topDrawdowns.length > 0 ? (
          <div className="ts-table-wrap">
            <table className="ts-dd-table">
              <thead>
                <tr>
                  <th>排名</th>
                  <th>峰值日</th>
                  <th>谷底日</th>
                  <th>恢复日</th>
                  <th>回撤深度</th>
                  <th>持续交易日</th>
                </tr>
              </thead>
              <tbody>
                {topDrawdowns.map((dd, idx) => (
                  <tr key={`${dd.start}-${dd.trough}`}>
                    <td>#{idx + 1}</td>
                    <td className="quant-mono">{dd.start}</td>
                    <td className="quant-mono">{dd.trough}</td>
                    <td className="quant-mono">{dd.recovery ?? '未恢复'}</td>
                    <td className="val-warn quant-mono">{dd.depthPct.toFixed(2)}%</td>
                    <td className="quant-mono">{dd.durationDays}天</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="ts-empty-note">回测区间内无显著水下回撤</div>
        )}
      </div>
    </div>
  );
}
