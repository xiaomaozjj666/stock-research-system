import { test, expect, type Page } from '@playwright/test';

/**
 * 确定性视觉布局与分阶段溢出释放裁切门禁 E2E
 * ============================================================================
 * 借鉴 hyperframes 确定性渲染规范（reducedMotion + 零过渡 CSS 注入）与
 * diagram-design/scripts/lint-render.py 的分阶段溢出释放（staged overflow-release）
 * 裁切探测：
 *   1. `emulateMedia({ reducedMotion: 'reduce' })` + 零动画/零过渡样式注入，消除
 *      ECharts 补间、count-up 动画与 CSS transition 的时序漂移；
 *   2. 桌面端（1280×900）与移动端（390×844）双视口下强制校验文档 0px 水平溢出；
 *   3. 分阶段溢出释放：先测常规盒模型与直接溢出，再临时释放 `overflow: hidden/clip`
 *      并触发同步回流，检测被静默裁切的文本/徽标/按钮，最后原样恢复样式。
 */

const DESKTOP_VIEWPORT = { width: 1280, height: 900 };
const MOBILE_VIEWPORT = { width: 390, height: 844 };

const ZERO_TRANSITION_CSS = `
*, *::before, *::after {
  animation-duration: 0s !important;
  animation-delay: 0s !important;
  animation-iteration-count: 1 !important;
  transition-duration: 0s !important;
  transition-delay: 0s !important;
  scroll-behavior: auto !important;
}
`;

interface LayoutAuditReport {
  docScrollWidth: number;
  docClientWidth: number;
  horizontalOverflowPx: number;
  missingPanels: string[];
  panelBleeds: string[];
  clippingViolations: string[];
}

async function prepareDeterministicPage(
  page: Page,
  viewport: { width: number; height: number },
): Promise<void> {
  await page.setViewportSize(viewport);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript((css: string) => {
    const inject = () => {
      if (document.getElementById('e2e-deterministic-style')) return;
      const style = document.createElement('style');
      style.id = 'e2e-deterministic-style';
      style.textContent = css;
      (document.head ?? document.documentElement).appendChild(style);
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', inject, { once: true });
    } else {
      inject();
    }
  }, ZERO_TRANSITION_CSS);
}

async function settleLayout(page: Page): Promise<void> {
  await page.addStyleTag({ content: ZERO_TRANSITION_CSS });
  await page.evaluate(async () => {
    if (document.fonts?.ready) await document.fonts.ready;
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
  });
}

/**
 * 执行三阶段布局与裁切检查：
 * - Stage 1：文档根 0px 水平溢出；
 * - Stage 2：目标面板均可见且不越出视口左右边界；
 * - Stage 3：分阶段溢出释放（staged overflow-release），探测被 `overflow: hidden/clip`
 *            静默截断的文字/控件，同时正确识别 `.ts-table-wrap` 等有意横向滚动容器。
 */
async function auditPanelsDeterministic(
  page: Page,
  panelSelectors: readonly string[],
): Promise<LayoutAuditReport> {
  await settleLayout(page);

  return page.evaluate(
    (selectors: string[]) => {
      const EPS = 1.5;
      const viewportWidth = window.innerWidth;
      const docScrollWidth = document.documentElement.scrollWidth;
      const docClientWidth = document.documentElement.clientWidth;
      const horizontalOverflowPx = Math.max(0, docScrollWidth - docClientWidth);

      const missingPanels: string[] = [];
      const panelBleeds: string[] = [];
      const clippingViolations: string[] = [];

      const describeEl = (el: Element): string => {
        const tag = el.tagName.toLowerCase();
        const cls =
          typeof el.className === 'string' && el.className.trim()
            ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.')
            : '';
        const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 24);
        return `${tag}${cls}${text ? `("${text}")` : ''}`;
      };

      const isVisibleElement = (el: HTMLElement): boolean => {
        if (el.hidden || el.closest('[hidden], .expert-body-closed')) return false;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0.5 && rect.height > 0.5;
      };

      const isIntentionalScrollWrap = (el: HTMLElement): boolean => {
        const cs = getComputedStyle(el);
        return cs.overflowX === 'auto' || cs.overflowX === 'scroll';
      };

      const hasInsideScrollAncestor = (el: HTMLElement, root: HTMLElement): boolean => {
        let cur = el.parentElement;
        while (cur && cur !== root) {
          if (isIntentionalScrollWrap(cur)) return true;
          cur = cur.parentElement;
        }
        return false;
      };

      for (const sel of selectors) {
        const panel = document.querySelector<HTMLElement>(sel);
        if (!panel || !isVisibleElement(panel)) {
          missingPanels.push(sel);
          continue;
        }

        const panelRect = panel.getBoundingClientRect();
        if (panelRect.left < -EPS || panelRect.right > viewportWidth + EPS) {
          panelBleeds.push(
            `${sel} bleeds viewport [${panelRect.left.toFixed(1)}, ${panelRect.right.toFixed(1)}] vs [0, ${viewportWidth}]`,
          );
        }

        const descendants = Array.from(panel.querySelectorAll<HTMLElement>('*')).filter((el) => {
          const tag = el.tagName.toLowerCase();
          if (tag === 'svg' || tag === 'canvas' || tag === 'script' || tag === 'style')
            return false;
          if (el.closest('svg')) return false;
          return isVisibleElement(el);
        });

        // 有意滚动容器本身不能撑破所属面板
        for (const el of descendants) {
          if (isIntentionalScrollWrap(el)) {
            const r = el.getBoundingClientRect();
            if (r.right > panelRect.right + EPS) {
              panelBleeds.push(
                `${sel} -> ${describeEl(el)} exceeds panel right (${r.right.toFixed(1)} > ${panelRect.right.toFixed(1)})`,
              );
            }
          }
        }

        // 收集面板内所有非有意滚动的裁切容器（overflow: hidden / clip）
        const clipContainers: {
          el: HTMLElement;
          beforeRect: DOMRect;
          clipX: boolean;
          clipY: boolean;
          savedStyle: string | null;
        }[] = [];

        const candidates = [panel, ...descendants];
        for (const el of candidates) {
          if (el !== panel && hasInsideScrollAncestor(el, panel)) continue;
          const cs = getComputedStyle(el);
          const clipX = cs.overflowX === 'hidden' || cs.overflowX === 'clip';
          const clipY = cs.overflowY === 'hidden' || cs.overflowY === 'clip';
          if (!clipX && !clipY) continue;
          // 明确声明单行省略号或极薄进度条（<=10px）属于有意视觉裁剪
          if (cs.textOverflow === 'ellipsis' && cs.whiteSpace === 'nowrap') continue;
          const rect = el.getBoundingClientRect();
          if (rect.height <= 10) continue;

          // Stage 3a：直接盒溢出检查
          if (clipX && el.scrollWidth > el.clientWidth + EPS) {
            clippingViolations.push(
              `[direct-x] ${sel} -> ${describeEl(el)} scrollWidth=${el.scrollWidth} > clientWidth=${el.clientWidth}`,
            );
          }
          if (clipY && el.scrollHeight > el.clientHeight + EPS) {
            clippingViolations.push(
              `[direct-y] ${sel} -> ${describeEl(el)} scrollHeight=${el.scrollHeight} > clientHeight=${el.clientHeight}`,
            );
          }

          clipContainers.push({
            el,
            beforeRect: rect,
            clipX,
            clipY,
            savedStyle: el.getAttribute('style'),
          });
        }

        // Stage 3b：分阶段溢出释放 —— 临时释放所有裁切容器，测量自然文本与子元素外扩
        if (clipContainers.length > 0) {
          try {
            for (const item of clipContainers) {
              item.el.style.setProperty('overflow', 'visible', 'important');
              item.el.style.setProperty('overflow-x', 'visible', 'important');
              item.el.style.setProperty('overflow-y', 'visible', 'important');
            }
            void panel.offsetHeight; // 强制同步回流

            for (const item of clipContainers) {
              const innerChildren = Array.from(item.el.querySelectorAll<HTMLElement>('*')).filter(
                (child) => {
                  const tag = child.tagName.toLowerCase();
                  if (tag === 'svg' || tag === 'canvas' || child.closest('svg')) return false;
                  if (hasInsideScrollAncestor(child, item.el)) return false;
                  return isVisibleElement(child);
                },
              );
              for (const child of innerChildren) {
                const after = child.getBoundingClientRect();
                if (
                  item.clipX &&
                  (after.right > item.beforeRect.right + EPS ||
                    after.left < item.beforeRect.left - EPS)
                ) {
                  clippingViolations.push(
                    `[released-x] ${sel} -> ${describeEl(child)} protrudes beyond ${describeEl(item.el)} (${after.right.toFixed(1)} vs ${item.beforeRect.right.toFixed(1)})`,
                  );
                }
                if (item.clipY && after.bottom > item.beforeRect.bottom + EPS) {
                  clippingViolations.push(
                    `[released-y] ${sel} -> ${describeEl(child)} protrudes below ${describeEl(item.el)} (${after.bottom.toFixed(1)} vs ${item.beforeRect.bottom.toFixed(1)})`,
                  );
                }
              }
            }
          } finally {
            for (const item of clipContainers) {
              if (item.savedStyle === null) item.el.removeAttribute('style');
              else item.el.setAttribute('style', item.savedStyle);
            }
          }
        }

        // Stage 4：非滚动子元素不得超出面板右边界或视口右边界
        for (const el of descendants) {
          if (isIntentionalScrollWrap(el) || hasInsideScrollAncestor(el, panel)) continue;
          const r = el.getBoundingClientRect();
          if (r.right > panelRect.right + EPS || r.right > viewportWidth + EPS) {
            panelBleeds.push(
              `[child-overflow] ${sel} -> ${describeEl(el)} right=${r.right.toFixed(1)} > panel=${panelRect.right.toFixed(1)}`,
            );
          }
        }
      }

      return {
        docScrollWidth,
        docClientWidth,
        horizontalOverflowPx,
        missingPanels,
        panelBleeds,
        clippingViolations,
      };
    },
    [...panelSelectors],
  );
}

function buildMockQuantReport() {
  const dates = [
    '2024-01-02',
    '2024-02-01',
    '2024-03-01',
    '2024-04-01',
    '2024-05-06',
    '2024-06-03',
  ];
  return {
    strategy: {
      name: '均线交叉策略',
      type: 'ma_cross',
      stockCode: '600519',
      params: { shortPeriod: 5, longPeriod: 20 },
      startDate: '2024-01-01',
      endDate: '2024-12-31',
      initialCapital: 1000000,
    },
    dataQuality: {
      overallScore: 92,
      totalRecords: 242,
      missingDates: [],
      outliers: [],
      duplicates: [],
      issues: [],
      suggestions: ['保持复权口径一致'],
      dataRange: { start: '2024-01-02', end: '2024-12-31', tradingDays: 242 },
    },
    backtest: {
      totalReturn: 18.6,
      annualizedReturn: 16.4,
      sharpeRatio: 1.42,
      sortinoRatio: 2.05,
      maxDrawdown: -8.5,
      winRate: 58.3,
      tradeCount: 24,
      profitFactor: 1.92,
      equityCurve: dates.map((date, i) => ({ date, value: 1_000_000 * (1 + i * 0.032) })),
      benchmark: dates.map((date, i) => ({ date, value: 1_000_000 * (1 + i * 0.015) })),
      trades: [
        {
          date: '2024-02-01',
          type: 'buy',
          price: 1620,
          shares: 500,
          commission: 243,
          reason: 'MA5 上穿 MA20',
        },
      ],
      tearsheet: {
        ratios: {
          calmarRatio: 1.93,
          recoveryFactor: 2.19,
          cvar95: -2.85,
          tailRatio: 1.31,
          omegaRatio: 1.62,
          maxDrawdownDays: 21,
          annualizedVolatility: 16.2,
        },
        underwater: dates.map((date, i) => ({
          date,
          drawdownPct: i === 2 ? -8.5 : i === 3 ? -3.1 : 0,
        })),
        rollingSharpe: dates.map((date, i) => ({ date, value: 0.9 + i * 0.14 })),
        monthlyReturns: [
          {
            year: 2024,
            months: [2.4, -1.2, 3.1, 1.8, -0.9, 2.5, 1.1, -2.0, 3.8, 1.4, 0.8, 2.1],
            ytd: 18.6,
          },
        ],
        topDrawdowns: [
          {
            start: '2024-02-18',
            trough: '2024-03-08',
            recovery: '2024-04-02',
            depthPct: -8.5,
            durationDays: 21,
          },
          {
            start: '2024-07-10',
            trough: '2024-08-05',
            recovery: null,
            depthPct: -4.2,
            durationDays: 14,
          },
        ],
      },
    },
    audit: {
      riskScore: 28,
      futureFunctionRisk: 'low',
      overfittingRisk: 'low',
      survivorshipBias: 'medium',
      checks: [
        {
          name: 'T+1 次日开盘成交',
          passed: true,
          detail: '信号收盘生成、次一交易日开盘撮合，无同 bar 前视偏差',
          severity: 'info',
        },
      ],
      issues: [],
      reliability: '样本外夏普保持稳健，可进入小仓位跟踪观察阶段。',
      overfitAudit: {
        psr: 0.91,
        dsr: 0.84,
        trials: 6,
        walkForward: {
          folds: [
            {
              index: 0,
              train: {
                start: '2024-01-02',
                end: '2024-04-30',
                sharpeRatio: 1.48,
                totalReturn: 8.2,
                maxDrawdown: -4.5,
              },
              test: {
                start: '2024-05-06',
                end: '2024-06-28',
                sharpeRatio: 1.21,
                totalReturn: 3.9,
                maxDrawdown: -2.8,
              },
            },
            {
              index: 1,
              train: {
                start: '2024-03-01',
                end: '2024-07-31',
                sharpeRatio: 1.36,
                totalReturn: 7.5,
                maxDrawdown: -5.1,
              },
              test: {
                start: '2024-08-01',
                end: '2024-09-30',
                sharpeRatio: 1.15,
                totalReturn: 4.4,
                maxDrawdown: -3.2,
              },
            },
          ],
          avgTrainSharpe: 1.42,
          avgTestSharpe: 1.18,
          oosRatio: 0.83,
          stable: true,
          insufficient: false,
        },
      },
    },
    optimization: {
      performanceScore: 84,
      suggestions: [
        {
          category: 'risk',
          title: '引入波动率目标仓位缩放',
          detail: '高波动阶段按 15% 目标年化波动缩减仓位以平滑尾部回撤。',
          impact: 'medium',
        },
      ],
      parameterSensitivity: [
        {
          param: 'shortPeriod',
          currentValue: 5,
          suggestedRange: { min: 4, max: 8, optimal: 5 },
          sensitivity: '低',
        },
      ],
      riskMetrics: { var95: -2.1, maxConsecutiveLoss: 3, avgHoldingDays: 14 },
      iterationDirections: ['叠加基本面盈利质量过滤器'],
    },
    summary: '均线交叉策略在样本期内夏普 1.42，最大回撤可控。',
    confidence: '中高',
    limitations: '历史回测不代表未来表现，实盘需关注流动性冲击。',
  };
}

function buildMockDebateAnalysisResult() {
  return {
    stock_pool: [
      {
        stock_code: '600519',
        stock_name: '贵州茅台',
        industry: '白酒',
        core_summary: '现金流充沛与品牌护城河稳固，短期需跟踪批价与渠道库存消化节奏。',
        total_score: 84,
        rating: '优先跟踪',
        score_detail: {
          profit_quality: 19,
          growth: 15,
          valuation: 16,
          industry_boom: 17,
          risk_deduction: 17,
        },
        strengths: ['高毛利与强定价权', '经营性现金流持续覆盖净利润'],
        risk_list: ['高端商务消费恢复节奏不及预期', '渠道库存与批价阶段性波动'],
        controversy_points: [
          {
            topic: '渠道去库存与批价中枢稳定性',
            bullishView: '直销占比提升与飞天稀缺属性支撑中长期价格韧性。',
            bearishView: '短期社会库存偏高可能压制经销商补库意愿与批价弹性。',
            arbitration: '中性偏多：长期定价权未损，但需连续两季跟踪批价企稳信号。',
            confidence: 74,
            flipCondition: '若旺季批价连续回落超过 8%，则调低盈利预测。',
          },
        ],
        finance_metrics: {
          years: ['2022', '2023', '2024'],
          revenue: [1275, 1505, 1708],
          netProfit: [627, 747, 862],
          roe: [30.2, 31.4, 32.1],
          grossMargin: [91.8, 91.9, 92.0],
        },
        valuation: {
          currentPrice: 1520,
          pe: 22.4,
          pb: 7.6,
          ps: 11.2,
          marketCap: 19090,
          historicalPE: [],
          peerComparison: [],
        },
        valuation_level: '合理偏低',
        expert_opinions: [
          {
            expert: '基本面分析师',
            overallSentiment: 'bullish',
            confidence: 86,
            arguments: [
              {
                text: '近三年 ROE 稳定在 30% 以上，自由现金流覆盖率高。',
                confidence: 88,
                type: 'support',
                evidenceType: 'fact',
              },
              {
                text: '直销渠道占比抬升有望继续增厚吨酒毛利。',
                confidence: 76,
                type: 'support',
                evidenceType: 'inference',
              },
            ],
            keyPoints: ['财务质量位居 A 股消费品前列'],
          },
          {
            expert: '估值建模专家',
            overallSentiment: 'bullish',
            confidence: 80,
            arguments: [
              {
                text: '当前 PE 处于近五年分位下沿，股息率提供安全边际。',
                confidence: 82,
                type: 'support',
                evidenceType: 'fact',
              },
            ],
            keyPoints: ['估值安全边际较此前显著改善'],
          },
          {
            expert: '行业景气专家',
            overallSentiment: 'neutral',
            confidence: 68,
            arguments: [
              {
                text: '行业进入存量结构分化阶段，头部集中度继续提升。',
                confidence: 68,
                type: 'support',
                evidenceType: 'hypothesis',
              },
            ],
            keyPoints: ['关注中秋国庆动销验证'],
          },
          {
            expert: '风险控制专家',
            overallSentiment: 'bearish',
            confidence: 82,
            arguments: [
              {
                text: '终端批价若持续走弱，将直接压制估值中枢与渠道信心。',
                confidence: 84,
                type: 'oppose',
                evidenceType: 'fact',
              },
            ],
            keyPoints: ['重点防范批价下行与外资流出共振风险'],
          },
        ],
        reflection_notes: ['已核验批价与财务数据的时点一致性'],
        chart_list: [],
        follow_up_indicators: ['飞天散瓶批价周度走势', '合同负债与预收账款季度变化'],
        scenarios: [],
        strategyList: [],
      },
    ],
    data_sources: [],
    research_confidence: '中高（8 位专家研判与仲裁综合）',
    limitation_explain: '本报告基于公开财务与行情数据模拟分析，不构成投资建议。',
  };
}

async function runQuantFlowAndAudit(
  page: Page,
  viewport: { width: number; height: number },
): Promise<LayoutAuditReport> {
  await prepareDeterministicPage(page, viewport);
  await page.route('**/api/quant/universe/boards', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ boards: [{ code: 'BK0477', name: '白酒' }], stale: false }),
    }),
  );
  await page.route('**/api/quant/health', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        checks: [{ key: 'upstream', ok: true, detail: 'mock' }],
        degraded: [],
        checkedAt: '2026-01-05T00:00:00.000Z',
        tushare: { configured: false },
        baostock: { available: false },
      }),
    }),
  );
  await page.route('**/api/quant/analyze', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(buildMockQuantReport()),
    }),
  );

  await page.goto('/');
  await page.getByRole('tab', { name: '量化研究' }).click();
  await page.getByRole('button', { name: '开始研究' }).click();

  await expect(page.locator('.ts-panel')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.quant-backtest')).toBeVisible();
  await expect(page.locator('.quant-overfit-audit')).toBeVisible();

  // 切到滚动夏普并展开 Walk-Forward 明细表，验证交互展开态同样零溢出/零裁切
  await page.getByRole('tab', { name: '63日滚动夏普' }).click();
  await page.locator('.quant-wf-summary').click();
  await expect(page.locator('.quant-wf-details table')).toBeVisible();

  return auditPanelsDeterministic(page, ['.quant-backtest', '.ts-panel', '.quant-overfit-audit']);
}

async function runDebateFlowAndAudit(
  page: Page,
  viewport: { width: number; height: number },
): Promise<LayoutAuditReport> {
  await prepareDeterministicPage(page, viewport);
  await page.route('**/api/analyze/stream**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: `data: ${JSON.stringify({ phase: 'done', result: buildMockDebateAnalysisResult() })}\n\n`,
    }),
  );

  await page.goto('/');
  await page.getByPlaceholder(/输入股票代码或名称/).fill('600519');
  await page.getByRole('button', { name: /^开始分析/ }).click();

  await expect(page.locator('.debate-scorecard')).toBeVisible({ timeout: 20_000 });
  await page.getByRole('button', { name: '多空证据矩阵' }).click();
  await expect(page.locator('.debate-matrix')).toBeVisible();

  return auditPanelsDeterministic(page, [
    '.report-header',
    '.debate-scorecard',
    '.debate-matrix-wrap',
    '.controversy-card',
  ]);
}

test.describe('确定性视觉与分阶段溢出释放裁切门禁', () => {
  test('桌面端（1280×900）：回测 / Tearsheet / 过拟合审计面板 0px 溢出且无静默裁切', async ({
    page,
  }) => {
    const report = await runQuantFlowAndAudit(page, DESKTOP_VIEWPORT);
    expect(report.missingPanels).toEqual([]);
    expect(report.horizontalOverflowPx).toBe(0);
    expect(report.panelBleeds).toEqual([]);
    expect(report.clippingViolations).toEqual([]);
  });

  test('移动端（390×844）：回测 / Tearsheet / 过拟合审计面板 0px 溢出且无静默裁切', async ({
    page,
  }) => {
    const report = await runQuantFlowAndAudit(page, MOBILE_VIEWPORT);
    expect(report.missingPanels).toEqual([]);
    expect(report.horizontalOverflowPx).toBe(0);
    expect(report.panelBleeds).toEqual([]);
    expect(report.clippingViolations).toEqual([]);
  });

  test('桌面端（1280×900）：多空研判计分板与证据矩阵 0px 溢出且无静默裁切', async ({ page }) => {
    const report = await runDebateFlowAndAudit(page, DESKTOP_VIEWPORT);
    expect(report.missingPanels).toEqual([]);
    expect(report.horizontalOverflowPx).toBe(0);
    expect(report.panelBleeds).toEqual([]);
    expect(report.clippingViolations).toEqual([]);
  });

  test('移动端（390×844）：多空研判计分板与证据矩阵 0px 溢出且无静默裁切', async ({ page }) => {
    const report = await runDebateFlowAndAudit(page, MOBILE_VIEWPORT);
    expect(report.missingPanels).toEqual([]);
    expect(report.horizontalOverflowPx).toBe(0);
    expect(report.panelBleeds).toEqual([]);
    expect(report.clippingViolations).toEqual([]);
  });
});
