// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import TearsheetPanel from '../TearsheetPanel';
import type { BacktestResult, BacktestTearsheet } from '../types';

const echartsMock = vi.hoisted(() => ({ init: vi.fn() }));
vi.mock('../../../lib/echarts', () => ({
  default: { init: echartsMock.init },
}));

class ResizeObserverStub {
  observe() {}
  disconnect() {}
  unobserve() {}
}

function stubMatchMedia(matches: boolean) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({
      matches,
      media: '(prefers-reduced-motion: reduce)',
      addEventListener: () => {},
      removeEventListener: () => {},
    })),
  );
}

function makeTearsheet(over: Partial<BacktestTearsheet> = {}): BacktestTearsheet {
  return {
    ratios: {
      calmarRatio: 1.35,
      recoveryFactor: 2.1,
      cvar95: -3.25,
      tailRatio: 1.28,
      omegaRatio: 1.54,
      maxDrawdownDays: 22,
      annualizedVolatility: 18.4,
    },
    underwater: [
      { date: '2024-01-02', drawdownPct: 0 },
      { date: '2024-01-03', drawdownPct: -4.5 },
      { date: '2024-01-04', drawdownPct: -1.2 },
    ],
    rollingSharpe: [
      { date: '2024-04-08', value: 1.12 },
      { date: '2024-04-09', value: 1.35 },
    ],
    monthlyReturns: [
      {
        year: 2024,
        months: [3.2, -1.5, 0, null, null, null, null, null, null, null, null, null],
        ytd: 1.65,
      },
    ],
    topDrawdowns: [
      {
        start: '2024-01-02',
        trough: '2024-01-15',
        recovery: '2024-02-01',
        depthPct: -8.5,
        durationDays: 22,
      },
      {
        start: '2024-03-01',
        trough: '2024-03-10',
        recovery: null,
        depthPct: -5.2,
        durationDays: 10,
      },
    ],
    ...over,
  };
}

function makeBacktest(over: Partial<BacktestResult> = {}): BacktestResult {
  return {
    totalReturn: 15.2,
    annualizedReturn: 11.4,
    sharpeRatio: 1.25,
    sortinoRatio: 1.82,
    maxDrawdown: 8.5,
    winRate: 58.0,
    tradeCount: 24,
    profitFactor: 1.95,
    equityCurve: [],
    trades: [],
    benchmark: [],
    tearsheet: makeTearsheet(),
    ...over,
  };
}

describe('TearsheetPanel', () => {
  let setOption: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    setOption = vi.fn();
    echartsMock.init.mockReset().mockReturnValue({
      setOption,
      resize: vi.fn(),
      dispose: vi.fn(),
      on: vi.fn(),
      getZr: vi.fn(() => ({ on: vi.fn() })),
    });
    vi.stubGlobal('ResizeObserver', ResizeObserverStub);
    stubMatchMedia(false);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('缺少 tearsheet 时优雅跳过（不渲染任何 DOM）', () => {
    const { container } = render(<TearsheetPanel data={makeBacktest({ tearsheet: undefined })} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('渲染扩展 KPI 条（含索提诺/盈亏比/Calmar/CVaR/尾部/Omega/最长回撤期）', () => {
    render(<TearsheetPanel data={makeBacktest()} />);

    expect(screen.getByText('回测深度诊断（Tearsheet）')).toBeInTheDocument();
    expect(screen.getByText('索提诺比率')).toBeInTheDocument();
    expect(screen.getByText('1.82')).toBeInTheDocument();
    expect(screen.getByText('盈亏比')).toBeInTheDocument();
    expect(screen.getByText('1.95')).toBeInTheDocument();
    expect(screen.getByText('Calmar')).toBeInTheDocument();
    expect(screen.getByText('1.35')).toBeInTheDocument();
    expect(screen.getByText('-3.25%')).toBeInTheDocument();
    expect(screen.getByText('最长回撤期').parentElement).toHaveTextContent('22天');
  });

  it('切换「水下回撤」与「63日滚动夏普」页签更新图表配置', () => {
    render(<TearsheetPanel data={makeBacktest()} />);

    const uwTab = screen.getByRole('tab', { name: '水下回撤' });
    const rsTab = screen.getByRole('tab', { name: '63日滚动夏普' });
    expect(uwTab).toHaveAttribute('aria-selected', 'true');
    expect(rsTab).toHaveAttribute('aria-selected', 'false');

    const firstOpt = setOption.mock.calls[0][0] as { series: { name: string }[] };
    expect(firstOpt.series[0].name).toBe('水下回撤');

    fireEvent.click(rsTab);
    expect(rsTab).toHaveAttribute('aria-selected', 'true');
    const lastOpt = setOption.mock.calls[setOption.mock.calls.length - 1][0] as {
      series: { name: string }[];
    };
    expect(lastOpt.series[0].name).toBe('63日滚动夏普');
  });

  it('不足 64 个交易日时滚动夏普页签展示友好提示', () => {
    render(
      <TearsheetPanel data={makeBacktest({ tearsheet: makeTearsheet({ rollingSharpe: [] }) })} />,
    );
    fireEvent.click(screen.getByRole('tab', { name: '63日滚动夏普' }));
    expect(screen.getByText(/不足 64 个交易日/)).toBeInTheDocument();
  });

  it('月度收益日历按红涨绿跌着色，缺失月份显示破折号', () => {
    const { container } = render(<TearsheetPanel data={makeBacktest()} />);

    const posCell = screen.getByText('+3.20%');
    expect(posCell).toHaveClass('val-positive', 'ts-cell-pos');
    const negCell = screen.getByText('-1.50%');
    expect(negCell).toHaveClass('val-negative', 'ts-cell-neg');
    const zeroCell = screen.getByText('0.00%');
    expect(zeroCell).toHaveClass('val-neutral');
    const ytdCell = screen.getByText('+1.65%');
    expect(ytdCell).toHaveClass('ts-ytd-cell', 'val-positive');

    const emptyCells = container.querySelectorAll('td.ts-cell-empty');
    expect(emptyCells).toHaveLength(9);
    expect(emptyCells[0]).toHaveTextContent('—');
  });

  it('Top-3 回撤表展示恢复日与「未恢复」状态，无回撤时给出空态提示', () => {
    const { unmount } = render(<TearsheetPanel data={makeBacktest()} />);
    expect(screen.getByText('2024-02-01')).toBeInTheDocument();
    expect(screen.getByText('未恢复')).toBeInTheDocument();
    expect(screen.getByText('-8.50%')).toHaveClass('val-warn');
    unmount();

    render(
      <TearsheetPanel
        data={makeBacktest({
          sortinoRatio: undefined,
          tearsheet: makeTearsheet({ underwater: [], topDrawdowns: [], monthlyReturns: [] }),
        })}
      />,
    );
    expect(screen.getByText('回测区间内无显著水下回撤')).toBeInTheDocument();
    expect(screen.getByText('暂无净值曲线数据')).toBeInTheDocument();
  });

  it('reduced-motion 时关闭图表入场动画', () => {
    stubMatchMedia(true);
    render(<TearsheetPanel data={makeBacktest()} />);
    const opt = setOption.mock.calls[0][0] as { animation?: boolean };
    expect(opt.animation).toBe(false);
  });
});
