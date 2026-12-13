import { describe, it, expect } from 'vitest';
import {
  DEFAULT_COST_MODEL,
  A_SHARE_COST_MODEL,
  A_SHARE_FULL_COST_MODEL,
  A_SHARE_TRANSFER_FEE_RATE,
  makeCostModel,
  buyCost,
  sellProceeds,
  marketImpactCost,
} from '../costModel.js';

describe('costModel 可插拔成本模型', () => {
  it('默认模型为佣金双边对称、无最低费用（历史行为）', () => {
    expect(DEFAULT_COST_MODEL).toEqual({
      openRate: 0.0003,
      closeRate: 0.0003,
      minCost: 0,
      slippage: 0.001,
    });
  });

  it('A 股真实费率模型：卖出费率 = 佣金 + 印花税（仅卖出单边）', () => {
    expect(A_SHARE_COST_MODEL.openRate).toBeCloseTo(0.00025, 6);
    // 佣金万2.5 + 印花税万5 → 万7.5
    expect(A_SHARE_COST_MODEL.closeRate).toBeCloseTo(0.00075, 6);
    expect(A_SHARE_COST_MODEL.minCost).toBe(5);
    // 印花税只收卖出：closeRate > openRate
    expect(A_SHARE_COST_MODEL.closeRate).toBeGreaterThan(A_SHARE_COST_MODEL.openRate);
  });

  it('makeCostModel 以默认模型为底合并覆盖字段', () => {
    const m = makeCostModel({ openRate: 0.0001, minCost: 1 });
    expect(m.openRate).toBe(0.0001);
    expect(m.closeRate).toBe(DEFAULT_COST_MODEL.closeRate);
    expect(m.minCost).toBe(1);
    expect(m.slippage).toBe(DEFAULT_COST_MODEL.slippage);
  });

  it('buyCost 总支出 = 成交额 + 费用，费用按 openRate', () => {
    // 10000 股 × 10 元 = 10 万元；费率万2.5 → 费用 25 元（> minCost=5，按比例）
    const { total, fee } = buyCost(A_SHARE_COST_MODEL, 10000, 10);
    expect(fee).toBeCloseTo(25, 6);
    expect(total).toBeCloseTo(100025, 6);
  });

  it('sellProceeds 净收入 = 成交额 − 费用，费用按 closeRate（含印花税）', () => {
    // 1000 股 × 10 元 = 10000 元；卖出费率万7.5 → 费用 7.5 元
    const { proceeds, fee } = sellProceeds(A_SHARE_COST_MODEL, 1000, 10);
    expect(fee).toBeCloseTo(7.5, 6);
    expect(proceeds).toBeCloseTo(9992.5, 6);
  });

  it('minCost 兜底：小额成交费用不低于最低佣金', () => {
    // 100 股 × 1 元 = 100 元；佣金 0.025 元 < 5 元 → 按 5 元收取
    const { total, fee } = buyCost(A_SHARE_COST_MODEL, 100, 1);
    expect(fee).toBe(5);
    expect(total).toBe(105);
  });

  it('minCost=0 时费用按比例（无兜底）', () => {
    const { fee } = buyCost(DEFAULT_COST_MODEL, 1000, 10);
    expect(fee).toBeCloseTo(3, 6); // 10000 × 0.0003
  });
});

describe('marketImpactCost 二次方市场冲击（qlib Exchange，无量纲参与率口径）', () => {
  it('冲击金额 = impactCost × (成交股数/当日成交量)² × 成交额', () => {
    // 成交 100 万股、当日成交量 1 亿股（参与率 1%）、成交额 100 万 → 0.1 × 0.0001 × 1e6 = 10 元
    const m = makeCostModel({ impactCost: 0.1 });
    expect(marketImpactCost(m, 1_000_000, 100_000_000, 1_000_000)).toBeCloseTo(10, 6);
  });

  it('参与率越高冲击越大（非线性二次方），且封顶 impactCost × 成交额', () => {
    const m = makeCostModel({ impactCost: 0.1 });
    const small = marketImpactCost(m, 1_000_000, 100_000_000, 1_000_000); // 参与率 1% → 10 元
    const big = marketImpactCost(m, 1_000_000, 100_000_000, 5_000_000); // 参与率 5% → 250 元
    // (5%)² / (1%)² = 25 倍
    expect(big).toBeCloseTo(small * 25, 6);
    // 参与率 100% 封顶：0.1 × 1 × 100 万 = 10 万
    expect(marketImpactCost(m, 1_000_000, 1_000_000, 5_000_000)).toBeCloseTo(100_000, 6);
  });

  it('系数缺省/≤0、成交量无效、成交额≤0 或成交股数≤0 时返回 0', () => {
    expect(marketImpactCost(DEFAULT_COST_MODEL, 1_000_000, 100_000_000, 1_000_000)).toBe(0);
    expect(
      marketImpactCost(makeCostModel({ impactCost: 0 }), 1_000_000, 100_000_000, 1_000_000),
    ).toBe(0);
    expect(marketImpactCost(A_SHARE_COST_MODEL, 1_000_000, 0, 1_000_000)).toBe(0);
    expect(marketImpactCost(A_SHARE_COST_MODEL, 0, 100_000_000, 1_000_000)).toBe(0);
    expect(marketImpactCost(A_SHARE_COST_MODEL, 1_000_000, 100_000_000, 0)).toBe(0);
  });

  it('A 股真实模型默认启用冲击系数 0.1（qlib 推荐值）', () => {
    expect(A_SHARE_COST_MODEL.impactCost).toBe(0.1);
  });
});

describe('transferFeeRate 中国结算双边过户费（0.01‰ 单独计收，不并入最低佣金门槛）', () => {
  it('A_SHARE_TRANSFER_FEE_RATE = 0.00001 且 A_SHARE_FULL_COST_MODEL 默认启用', () => {
    expect(A_SHARE_TRANSFER_FEE_RATE).toBe(0.00001);
    expect(A_SHARE_FULL_COST_MODEL.transferFeeRate).toBe(0.00001);
    expect(A_SHARE_FULL_COST_MODEL.openRate).toBe(A_SHARE_COST_MODEL.openRate);
    expect(A_SHARE_FULL_COST_MODEL.closeRate).toBe(A_SHARE_COST_MODEL.closeRate);
    expect(A_SHARE_FULL_COST_MODEL.minCost).toBe(5);
    expect(DEFAULT_COST_MODEL.transferFeeRate).toBeUndefined();
  });

  it('大额成交：双边按成交额 × 0.00001 独立叠加过户费', () => {
    // 10000 股 × 10 元 = 100,000 元；佣金 25 + 过户费 1 = 26 元
    const buy = buyCost(A_SHARE_FULL_COST_MODEL, 10_000, 10);
    expect(buy.fee).toBeCloseTo(26, 6);
    expect(buy.total).toBeCloseTo(100_026, 6);

    // 卖出：佣金+印花税 75 + 过户费 1 = 76 元
    const sell = sellProceeds(A_SHARE_FULL_COST_MODEL, 10_000, 10);
    expect(sell.fee).toBeCloseTo(76, 6);
    expect(sell.proceeds).toBeCloseTo(99_924, 6);
  });

  it('小额成交触及 5 元最低佣金时，过户费仍按成交额单独加收（中国结算规则）', () => {
    // 100 股 × 10 元 = 1,000 元；佣金触发最低 5 元，过户费 = 1000 × 0.00001 = 0.01 元 → 总费 5.01 元
    const buy = buyCost(A_SHARE_FULL_COST_MODEL, 100, 10);
    expect(buy.fee).toBeCloseTo(5.01, 6);
    expect(buy.total).toBeCloseTo(1005.01, 6);

    const sell = sellProceeds(A_SHARE_FULL_COST_MODEL, 100, 10);
    expect(sell.fee).toBeCloseTo(5.01, 6);
    expect(sell.proceeds).toBeCloseTo(994.99, 6);
  });
});
