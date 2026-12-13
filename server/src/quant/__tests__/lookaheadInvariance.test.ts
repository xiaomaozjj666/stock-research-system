/**
 * 未来扰动 / 前缀截断不变性测试套件
 * ----------------------------------------------------------------------------
 * 「无前视」不能靠约定，要能被结构性地证明。本套件对回测引擎、因子 DSL 与 Walk-Forward
 * 反复做同一件事：
 *   1. 前缀截断：只给 t 及之前的数据重跑，t 及之前的输出必须与全量运行逐位一致；
 *   2. 未来扰动：把 t 之后的数据改成极端值（价格放大近百倍、量能跨数量级跳变、隔日停牌），
 *      t 及之前的输出必须不变。
 * 任何一条失败，都意味着某处计算偷看了未来。
 *
 * 测试思路借鉴自 PrismQuant 的 test_no_lookahead_invariance（Apache-2.0）：
 * 仅借「扰动未来、断言过去不变」这一测试方法，未复制其代码或数据。
 */
import { describe, expect, it } from 'vitest';

import { runBacktest, type BacktestEngineOptions } from '../backtestEngine.js';
import {
  buildExpressionContext,
  evaluateFactorSeries,
  parseFactorExpression,
} from '../factorExpression.js';
import type { BacktestResult, OHLCVData, StrategyConfig } from '../types.js';
import { walkForwardBacktest } from '../walkForward.js';

/** 确定性伪随机（LCG）：同一 seed 同一序列，失败可精确复现 */
function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/**
 * 合成日线：温和趋势 + 双周期 + 噪声，三种内置策略都能多次触发；
 * 每 23 根插入一根停牌（volume=0）、每 97 根插入一次跳空大涨（触发涨停开盘拒买）。
 */
function makeBars(count: number, seed = 20261212): OHLCVData[] {
  const rnd = lcg(seed);
  const bars: OHLCVData[] = [];
  const startMs = new Date('2024-01-02T00:00:00Z').getTime();
  let price = 100;
  for (let i = 0; i < count; i += 1) {
    let ret =
      0.0004 +
      0.011 * Math.sin((2 * Math.PI * i) / 37) +
      0.013 * Math.cos((2 * Math.PI * i) / 91) +
      (rnd() - 0.5) * 0.03;
    if (i % 97 === 40) ret += 0.12;
    const close = price * (1 + ret);
    const open = price * (1 + (rnd() - 0.5) * 0.008 + (i % 97 === 41 ? 0.11 : 0));
    bars.push({
      date: new Date(startMs + i * 86_400_000).toISOString().slice(0, 10),
      open,
      close,
      high: Math.max(open, close) * (1 + rnd() * 0.01),
      low: Math.min(open, close) * (1 - rnd() * 0.01),
      volume: i % 23 === 0 ? 0 : 50_000 + Math.floor(rnd() * 400_000),
    });
    price = close;
  }
  return bars;
}

/**
 * 把 t 之后的数据改成极端值：价格放大 1~81 倍、开盘相对收盘大幅偏离、
 * 成交量在停牌与天量（10² ~ 10⁷ 手）之间跳变。所有值保持有限且为正，仍是合法输入。
 */
function perturbAfter(bars: OHLCVData[], t: number, seed = 7): OHLCVData[] {
  const rnd = lcg(seed);
  return bars.map((b, i) => {
    if (i <= t) return b;
    const scale = 1 + rnd() * 80;
    const close = b.close * scale;
    const open = b.open * scale * (1 + (rnd() - 0.5) * 0.3);
    return {
      date: b.date,
      open,
      close,
      high: Math.max(open, close) * 1.1,
      low: Math.min(open, close) * 0.9,
      volume: i % 2 === 0 ? 0 : 10 ** Math.floor(2 + rnd() * 5),
    };
  });
}

/** 取 t 及之前可见的回测输出：权益/基准曲线前缀 + 成交日 ≤ date(t) 的成交 */
function visibleUpTo(r: BacktestResult, t: number, bars: OHLCVData[]) {
  return {
    equityCurve: r.equityCurve.slice(0, t + 1),
    benchmark: r.benchmark.slice(0, t + 1),
    trades: r.trades.filter((tr) => tr.date <= bars[t].date),
  };
}

const BARS = makeBars(260);
/** 覆盖预热期内外、停牌 bar 前后与临近数据末尾的截断点 */
const CUT_POINTS = [30, 45, 46, 61, 62, 100, 137, 201, 258];

const STRATEGIES: Array<Pick<StrategyConfig, 'type' | 'params'>> = [
  { type: 'ma_cross', params: { shortPeriod: 5, longPeriod: 20 } },
  { type: 'ma_cross', params: { shortPeriod: 10, longPeriod: 60 } },
  { type: 'momentum', params: { lookback: 20, buyThreshold: 4, sellThreshold: -3 } },
  { type: 'mean_reversion', params: { maPeriod: 20, buyDeviation: -3, sellDeviation: 3 } },
];

/** 每 17 根一条新闻，极性交替；发布时间混用「仅日期 / 盘前带时刻 / 盘中带时刻 / Z 时区」 */
const NEWS_ITEMS = BARS.filter((_b, i) => i % 17 === 5).map((b, k) => ({
  publishedAt:
    k % 4 === 0
      ? b.date
      : k % 4 === 1
        ? `${b.date}T08:00:00+08:00`
        : k % 4 === 2
          ? `${b.date}T14:30:00`
          : `${b.date}T00:30:00Z`,
  polarity: k % 2 === 0 ? -0.8 : 0.6,
}));

const OVERLAYS: Array<Pick<StrategyConfig, 'newsOverlay' | 'factorOverlay' | 'costModel'>> = [
  {},
  { costModel: 'a_share' },
  { newsOverlay: { polarity: -0.3, items: NEWS_ITEMS } },
  {
    newsOverlay: { polarity: -0.3, items: NEWS_ITEMS },
    factorOverlay: { direction: 'up', alpha: 0.6 },
    costModel: 'a_share',
  },
  { newsOverlay: { polarity: 0.4, since: '2024-03-01' } }, // 旧口径常数姿态
  { factorOverlay: { direction: 'down', alpha: -1, posture: 0 } }, // 恒不建仓
];

const ENGINE_OPTIONS: Array<BacktestEngineOptions | undefined> = [
  undefined,
  { executionDelayBars: 1 },
  { executionDelayBars: 2 },
];

function configOf(
  strategy: Pick<StrategyConfig, 'type' | 'params'>,
  overlay: Pick<StrategyConfig, 'newsOverlay' | 'factorOverlay' | 'costModel'>,
): StrategyConfig {
  return {
    name: '不变性测试',
    stockCode: '600519',
    ...strategy,
    ...overlay,
    startDate: BARS[0].date,
    endDate: BARS[BARS.length - 1].date,
  };
}

describe('回测引擎：未来扰动 / 前缀截断不变性', () => {
  it('前置条件：合成行情在全部配置下确实产生了成交（否则不变性断言是空转）', () => {
    let totalTrades = 0;
    for (const s of STRATEGIES) {
      for (const o of OVERLAYS) {
        for (const opt of ENGINE_OPTIONS) {
          totalTrades += runBacktest(BARS, configOf(s, o), undefined, opt).tradeCount;
        }
      }
    }
    expect(totalTrades).toBeGreaterThan(300);
  });

  it.each(STRATEGIES.map((s) => ({ label: `${s.type} ${JSON.stringify(s.params)}`, s })))(
    '$label：t 之后的数据怎么改，t 及之前的权益、基准与成交都不变',
    ({ s: strategy }) => {
      let checked = 0;
      for (const overlay of OVERLAYS) {
        for (const opt of ENGINE_OPTIONS) {
          const cfg = configOf(strategy, overlay);
          const full = runBacktest(BARS, cfg, undefined, opt);
          // 非空转断言：「恒不建仓」的因子叠加层按设计零成交，其余配置必须真的产生过成交
          if (overlay.factorOverlay?.posture !== 0) {
            expect(full.tradeCount).toBeGreaterThan(0);
          }
          for (const t of CUT_POINTS) {
            const expected = visibleUpTo(full, t, BARS);
            // 前缀截断：只给 t 及之前的数据
            const truncated = runBacktest(BARS.slice(0, t + 1), cfg, undefined, opt);
            expect(visibleUpTo(truncated, t, BARS)).toEqual(expected);
            // 未来扰动：t 之后改成极端值
            const perturbed = runBacktest(perturbAfter(BARS, t), cfg, undefined, opt);
            expect(visibleUpTo(perturbed, t, BARS)).toEqual(expected);
            checked += 2;
          }
        }
      }
      // 每个策略 × 6 种叠加/成本 × 3 种执行延迟 × 9 个截断点 × 截断与扰动各一次
      expect(checked).toBe(OVERLAYS.length * ENGINE_OPTIONS.length * CUT_POINTS.length * 2);
    },
  );

  it('成交于某根 bar 开盘的交易，不依赖该 bar 当天的最高/最低/收盘价（T+1 纪律的精确表述）', () => {
    for (const strategy of STRATEGIES) {
      for (const overlay of OVERLAYS) {
        for (const opt of ENGINE_OPTIONS) {
          const cfg = configOf(strategy, overlay);
          const full = runBacktest(BARS, cfg, undefined, opt);
          for (const t of CUT_POINTS) {
            const k = t + 1;
            if (k >= BARS.length) continue;
            // 只改第 k 根的日内价格与收盘价，开盘价与成交量保持不变
            const mutated = BARS.map((b, i) =>
              i === k
                ? { ...b, close: b.close * 1.0001, high: b.high * 1.02, low: b.low * 0.98 }
                : b,
            );
            const r = runBacktest(mutated, cfg, undefined, opt);
            const executedOn = (res: BacktestResult): BacktestResult['trades'] =>
              res.trades.filter((tr) => tr.date === BARS[k].date);
            expect(executedOn(r)).toEqual(executedOn(full));
          }
        }
      }
    }
  });

  it('成交日开盘之后才发布的新闻，不改变该笔及更早的成交（含同日盘中与西偏时区跨日）', () => {
    const cfg = configOf(STRATEGIES[0], {});
    const base = runBacktest(BARS, cfg);
    /** 成交的经济字段（启用新闻叠加后成交备注会追加姿态标注，属既有审计行为） */
    const economics = (r: BacktestResult, upto: number): unknown[] =>
      visibleUpTo(r, upto, BARS).trades.map((tr) => ({
        date: tr.date,
        type: tr.type,
        price: tr.price,
        shares: tr.shares,
        commission: tr.commission,
      }));
    // 取预热期之后的一次真实买入作为观察点
    const target = base.trades.find((tr) => tr.type === 'buy' && tr.date > BARS[60].date)!;
    const targetIdx = BARS.findIndex((b) => b.date === target.date);
    const prevDate = BARS[targetIdx - 1].date;
    const laterBuys = (r: BacktestResult): number =>
      r.trades.filter((tr) => tr.type === 'buy' && tr.date > target.date).length;
    expect(laterBuys(base)).toBeGreaterThan(0);

    const unknowable = [
      { publishedAt: target.date, polarity: -1 }, // 仅到日期
      { publishedAt: `${target.date}T09:30:00+08:00`, polarity: -1 }, // 恰在开盘时点
      { publishedAt: `${target.date}T14:00:00+08:00`, polarity: -1 }, // 当日盘中
      { publishedAt: `${prevDate}T21:00:00-05:00`, polarity: -1 }, // 纽约昨晚 = 北京当日 10:00
    ];
    for (const item of unknowable) {
      const r = runBacktest(BARS, { ...cfg, newsOverlay: { polarity: -1, items: [item] } });
      // 该笔买入及更早：权益曲线逐位一致、成交经济字段一致（开盘时点该新闻还不可知）
      expect(r.equityCurve.slice(0, targetIdx + 1)).toEqual(
        base.equityCurve.slice(0, targetIdx + 1),
      );
      expect(economics(r, targetIdx)).toEqual(economics(base, targetIdx));
      // 非空转证明：此后的建仓全部被姿态 0 压制
      expect(laterBuys(r)).toBe(0);
    }

    // 对照组：开盘前已知的同一利空（前一日盘后发布）会让该笔买入直接消失
    const known = runBacktest(BARS, {
      ...cfg,
      newsOverlay: {
        polarity: -1,
        items: [{ publishedAt: `${prevDate}T18:00:00+08:00`, polarity: -1 }],
      },
    });
    expect(known.trades.some((tr) => tr.date === target.date && tr.type === 'buy')).toBe(false);
  });

  it('阳性对照：同一套断言面对「偷看下一根收盘」的输入必须报错（证明上面的不变性断言不是空转）', () => {
    // 构造已知有偏的输入：每根 bar 的收盘价被换成下一根的收盘价（信号因此看到了未来），
    // 开盘价保持真实——这是「用未来价格参与 t 日计算」的最小复现。
    const leaky = (bars: OHLCVData[]): OHLCVData[] =>
      bars.map((b, i) => (i + 1 < bars.length ? { ...b, close: bars[i + 1].close } : b));
    const cfg = configOf(STRATEGIES[0], {});
    const leakyFull = runBacktest(leaky(BARS), cfg);
    let violations = 0;
    for (const t of CUT_POINTS) {
      // 截断后第 t 根拿不到「下一根收盘」，只能退回自己的收盘。两处必然不同：
      //   1) 基准曲线在第 t 根用该收盘归一化（与是否持仓无关）；
      //   2) 持仓非零时权益按该收盘结算。
      // 因此每个截断点都应被检出——这条断言不依赖夹具的持仓状态。
      const truncated = runBacktest(leaky(BARS.slice(0, t + 1)), cfg);
      if (
        JSON.stringify(visibleUpTo(truncated, t, BARS)) !==
        JSON.stringify(visibleUpTo(leakyFull, t, BARS))
      ) {
        violations += 1;
      }
    }
    expect(violations).toBe(CUT_POINTS.length);
  });
});

describe('因子 DSL：未来扰动不变性与结构性因果', () => {
  /** 覆盖全部白名单函数（含嵌套、多窗口与 delay 的各种滞后） */
  const EXPRESSIONS = [
    'close',
    'ret',
    'open / close - 1',
    'mean(close, 5)',
    'std(ret, 20)',
    'sum(volume, 10)',
    'min(low, 15)',
    'max(high, 15)',
    'delay(close, 1)',
    'delay(close, 60)',
    'corr(close, volume, 20)',
    'abs(ret)',
    'log(close)',
    'sqrt(close)',
    'mean(close, 5) / delay(close, 10) - 1',
    'std(ret, 10) / (mean(volume, 5) + 1)',
    '-ret + delay(mean(close, 3), 2)',
    'delay(delay(close, 2), 3)',
    'mean(delay(close, 5), 10) / mean(close, 10)',
  ];

  it.each(EXPRESSIONS)('%s：t 之后的数据怎么改、截不截断，t 及之前的因子值都不变', (expr) => {
    const node = parseFactorExpression(expr);
    const full = evaluateFactorSeries(node, buildExpressionContext(BARS));
    for (const t of CUT_POINTS) {
      const perturbed = evaluateFactorSeries(node, buildExpressionContext(perturbAfter(BARS, t)));
      expect(perturbed.slice(0, t + 1)).toEqual(full.slice(0, t + 1));
      const truncated = evaluateFactorSeries(node, buildExpressionContext(BARS.slice(0, t + 1)));
      expect(truncated).toEqual(full.slice(0, t + 1));
    }
  });

  it('窗口算子全部后视：lag < 1（含算出来的负数）与超过上限一律得 NaN，结构上取不到未来', () => {
    const evalOf = (expr: string): number[] =>
      evaluateFactorSeries(parseFactorExpression(expr), buildExpressionContext(BARS));
    const allNaN = (xs: number[]): boolean => xs.every((x) => Number.isNaN(x));
    // 负滞后 / 零滞后 / 小数被向下取整为 0
    for (const expr of [
      'delay(close, 0)',
      'delay(close, -1)',
      'delay(close, 2 - 5)',
      'delay(close, 0.5)',
      'delay(close, 251)',
    ]) {
      expect(allNaN(evalOf(expr))).toBe(true);
    }
    // delay(x, n) ≡ x 下移 n 根：首 n 个为 NaN，之后逐位等于更早的值
    const close = BARS.map((b) => b.close);
    const lag3 = evalOf('delay(close, 3)');
    expect(lag3.slice(0, 3).every((x) => Number.isNaN(x))).toBe(true);
    expect(lag3.slice(3)).toEqual(close.slice(0, close.length - 3));
    // 小数滞后向下取整：1.9 ≡ 1
    expect(evalOf('delay(close, 1.9)')).toEqual(evalOf('delay(close, 1)'));
    // 窗口均值只用过去：mean(close, 5) 在 i 处等于 [i-4, i] 的均值，且首 4 个为 NaN
    const mean5 = evalOf('mean(close, 5)');
    expect(mean5.slice(0, 4).every((x) => Number.isNaN(x))).toBe(true);
    expect(mean5[10]).toBeCloseTo(close.slice(6, 11).reduce((a, b) => a + b, 0) / 5, 10);
  });
});

describe('Walk-Forward：t 之后的数据只影响测试窗越过 t 的折', () => {
  it('测试窗完全落在 t 及之前的各折逐位不变', () => {
    const opts = { trainSize: 60, testSize: 20, step: 20 };
    const strategy = configOf(STRATEGIES[0], {});
    const full = walkForwardBacktest(runBacktest, BARS, strategy, opts);
    expect(full.folds.length).toBeGreaterThan(3);

    const t = 150;
    const perturbed = walkForwardBacktest(runBacktest, perturbAfter(BARS, t), strategy, opts);
    const before = BARS[t].date;
    const untouched = full.folds.filter((f) => f.test.end <= before);
    expect(untouched.length).toBeGreaterThan(1);
    expect(perturbed.folds.filter((f) => f.test.end <= before)).toEqual(untouched);
    // 非空转证明：越过 t 的折确实变了
    expect(perturbed.folds.filter((f) => f.test.end > before)).not.toEqual(
      full.folds.filter((f) => f.test.end > before),
    );
  });
});
