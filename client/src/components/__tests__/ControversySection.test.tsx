// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import ControversySection from '../ControversySection';

describe('ControversySection', () => {
  it('空数组或 undefined 不渲染内容', () => {
    const { container } = render(<ControversySection data={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('渲染争议双方观点、仲裁结论、置信度与反转触发条件', () => {
    render(
      <ControversySection
        data={[
          {
            topic: '当前估值水平是否合理',
            bullishView: 'PE 处于历史低位',
            bearishView: '同业估值中枢下移',
            arbitration: '安全边际较充分',
            confidence: 72,
            flipCondition: '若 PE 回升至历史 50% 分位以上且高于同业均值，安全边际判断失效',
          },
        ]}
      />,
    );

    expect(screen.getByText('争议点说明')).toBeInTheDocument();
    expect(screen.getByText('当前估值水平是否合理')).toBeInTheDocument();
    expect(screen.getByText('PE 处于历史低位')).toBeInTheDocument();
    expect(screen.getByText('同业估值中枢下移')).toBeInTheDocument();
    expect(screen.getByText('安全边际较充分')).toBeInTheDocument();
    expect(screen.getByText('置信度 72%')).toBeInTheDocument();
    expect(screen.getByText('反转触发条件：')).toBeInTheDocument();
    expect(
      screen.getByText('若 PE 回升至历史 50% 分位以上且高于同业均值，安全边际判断失效'),
    ).toBeInTheDocument();
  });

  it('兼容旧数据：缺少 flipCondition 时不渲染反转触发区块', () => {
    const { container } = render(
      <ControversySection
        data={[
          {
            topic: '旧快照争议',
            bullishView: '多方',
            bearishView: '空方',
            arbitration: '中性',
            confidence: 60,
          },
        ]}
      />,
    );

    expect(screen.getByText('旧快照争议')).toBeInTheDocument();
    expect(container.querySelector('.controversy-flip')).toBeNull();
    expect(screen.queryByText('反转触发条件：')).toBeNull();
  });
});
