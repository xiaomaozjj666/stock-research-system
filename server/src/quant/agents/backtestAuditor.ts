import type {
  BacktestResult,
  StrategyConfig,
  AuditReport,
  OverfitAudit,
  OverfitWalkForwardSummary,
} from '../types.js';
import { hasUsableNewsTimeline } from '../backtestEngine.js';
import type { WalkForwardReport } from '../walkForward.js';

/** 可选的样本外与统计显著性审计输入（传入时附加 OOS/PSR 检项与 overfitAudit） */
export interface BacktestAuditExtra {
  walkForward?: WalkForwardReport;
  psr?: number;
  dsr?: number;
  trials?: number;
}

const DEFAULT_TRIALS = 3;

function round2(v: number): number {
  if (!Number.isFinite(v)) return 0;
  const r = Math.round(v * 100) / 100;
  return Object.is(r, -0) ? 0 : r;
}

function round4(v: number): number {
  if (!Number.isFinite(v)) return 0;
  const r = Math.round(v * 10000) / 10000;
  return Object.is(r, -0) ? 0 : r;
}

function normalizeWalkForward(wf: WalkForwardReport): OverfitWalkForwardSummary {
  return {
    folds: wf.folds.map((f) => ({
      index: f.index,
      train: {
        start: f.train.start,
        end: f.train.end,
        sharpeRatio: round2(f.train.sharpeRatio),
        totalReturn: round2(f.train.totalReturn),
        maxDrawdown: round2(f.train.maxDrawdown),
      },
      test: {
        start: f.test.start,
        end: f.test.end,
        sharpeRatio: round2(f.test.sharpeRatio),
        totalReturn: round2(f.test.totalReturn),
        maxDrawdown: round2(f.test.maxDrawdown),
      },
    })),
    avgTrainSharpe: round2(wf.avgTrainSharpe),
    avgTestSharpe: round2(wf.avgTestSharpe),
    oosRatio: round2(wf.oosRatio),
    stable: wf.stable,
    insufficient: wf.insufficient,
  };
}

function elevateRisk(
  current: 'low' | 'medium' | 'high',
  target: 'medium' | 'high',
): 'low' | 'medium' | 'high' {
  if (current === 'high' || target === 'high') return 'high';
  return 'medium';
}

/**
 * 回测审计Agent - 回测结果审计（纯函数）
 * 第三参数可选，保留所有既有双参调用方的逐字兼容行为。
 */
export function backtestAuditor(
  backtest: BacktestResult,
  strategy: StrategyConfig,
  extra?: BacktestAuditExtra,
): AuditReport {
  const checks: AuditReport['checks'] = [];
  const issues: string[] = [];
  let score = 100;

  // --- 1. 未来函数检查 ---
  const futureCheck = checkFutureFunction(backtest, strategy);
  checks.push(futureCheck.check);
  if (!futureCheck.check.passed) {
    score -= futureCheck.penalty;
    issues.push(futureCheck.check.detail);
  }

  // --- 1b. 叠加层时间口径检查（仅当策略带常数姿态叠加层时出现，普通策略的检查项不变）---
  // 两类叠加层把「今天的结论」投影回整段历史，属结构性前视：
  //   - 旧口径 newsOverlay（无逐条时间线）：聚合极性常数自 since 起生效；
  //   - factorOverlay：组合 alpha 是全周期方向性结论，姿态对每根 bar 为常数。
  // 它们是明示的敏感性分析工具，可以保留；但审计必须把「含前视」说出来，
  // 而不是让未来函数风险在默认检查下显示为 low。
  const overlayCheck = checkOverlayTimeSemantics(strategy);
  if (overlayCheck) {
    checks.push(overlayCheck.check);
    score -= overlayCheck.penalty;
    issues.push(overlayCheck.check.detail);
  }

  // --- 2. 过拟合风险检查 ---
  const overfitCheck = checkOverfitting(backtest, strategy);
  checks.push(overfitCheck.check);
  if (!overfitCheck.check.passed) {
    score -= overfitCheck.penalty;
    issues.push(overfitCheck.check.detail);
  }

  // --- 3. 幸存者偏差检查 ---
  // checkSurvivorshipBias 是信息性检查：单股回测无法完全检测幸存者偏差，设计上恒 passed:true。
  // 下方 if 分支为冗余防御，保留以防未来该检查能返回失败（勿误判为可删除的死代码）。
  const survivorCheck = checkSurvivorshipBias(strategy);
  checks.push(survivorCheck.check);
  if (!survivorCheck.check.passed) {
    score -= survivorCheck.penalty;
    issues.push(survivorCheck.check.detail);
  }

  // --- 4. 交易成本假设检查 ---
  const costCheck = checkTradingCosts(strategy);
  checks.push(costCheck.check);
  if (!costCheck.check.passed) {
    score -= costCheck.penalty;
    issues.push(costCheck.check.detail);
  }

  // --- 5. 统计可靠性检查 ---
  const reliabilityCheck = checkStatisticalReliability(backtest, strategy);
  checks.push(reliabilityCheck.check);
  if (!reliabilityCheck.check.passed) {
    score -= reliabilityCheck.penalty;
    issues.push(reliabilityCheck.check.detail);
  }

  let overfittingRisk: 'low' | 'medium' | 'high' = overfitCheck.check.passed
    ? 'low'
    : overfitCheck.check.severity === 'critical'
      ? 'high'
      : 'medium';

  // --- 6 & 7. 样本外 Walk-Forward 稳健性与 PSR/DSR 统计显著性（仅传入 extra 时启用） ---
  let overfitAudit: OverfitAudit | undefined;
  if (extra) {
    const trials =
      typeof extra.trials === 'number' && Number.isFinite(extra.trials) && extra.trials >= 1
        ? Math.round(extra.trials)
        : DEFAULT_TRIALS;
    const hasPsr = typeof extra.psr === 'number' && Number.isFinite(extra.psr);
    const hasDsr = typeof extra.dsr === 'number' && Number.isFinite(extra.dsr);

    if (extra.walkForward) {
      const wfCheck = checkWalkForwardStability(extra.walkForward);
      checks.push(wfCheck.check);
      if (!wfCheck.check.passed) {
        score -= wfCheck.penalty;
        issues.push(wfCheck.check.detail);
        overfittingRisk = elevateRisk(
          overfittingRisk,
          wfCheck.check.severity === 'critical' || overfittingRisk === 'medium' ? 'high' : 'medium',
        );
      }
    }

    if (hasPsr) {
      const psrCheck = checkProbabilisticSharpe(
        extra.psr as number,
        hasDsr ? extra.dsr : undefined,
        trials,
      );
      checks.push(psrCheck.check);
      if (!psrCheck.check.passed) {
        score -= psrCheck.penalty;
        issues.push(psrCheck.check.detail);
        overfittingRisk = elevateRisk(overfittingRisk, 'medium');
      }
    }

    overfitAudit = {
      psr: hasPsr ? round4(extra.psr as number) : null,
      dsr: hasDsr ? round4(extra.dsr as number) : null,
      trials,
      ...(extra.walkForward ? { walkForward: normalizeWalkForward(extra.walkForward) } : {}),
    };
  }

  score = Math.max(0, score);

  // 确定风险等级（常数姿态叠加层至少把未来函数风险抬到 medium）
  const futureFunctionRiskBase = futureCheck.check.passed
    ? 'low'
    : futureCheck.check.severity === 'critical'
      ? 'high'
      : 'medium';
  const futureFunctionRisk =
    overlayCheck && futureFunctionRiskBase === 'low' ? 'medium' : futureFunctionRiskBase;
  const survivorshipBias = survivorCheck.check.passed ? 'low' : 'medium';

  // 可靠性评估
  let reliability: string;
  if (score >= 80) {
    reliability = '回测结果可信度较高，可作为参考依据';
  } else if (score >= 60) {
    reliability = '回测结果存在一定风险，建议谨慎参考';
  } else if (score >= 40) {
    reliability = '回测结果可信度较低，需要修正后重新验证';
  } else {
    reliability = '回测结果不可信，存在严重方法论问题';
  }

  return {
    riskScore: score,
    futureFunctionRisk,
    overfittingRisk,
    survivorshipBias,
    checks,
    issues,
    reliability,
    ...(overfitAudit ? { overfitAudit } : {}),
  };
}

// --- 审计检查子函数 ---

function checkFutureFunction(backtest: BacktestResult, strategy: StrategyConfig) {
  // 检查交易是否按时间顺序
  let tradesOrdered = true;
  const trades = backtest.trades ?? [];
  for (let i = 1; i < trades.length; i++) {
    if (trades[i].date < trades[i - 1].date) {
      tradesOrdered = false;
      break;
    }
  }

  // 检查均线周期是否合理（不应超过数据范围的一半）
  const startDate = new Date(strategy.startDate + 'T00:00:00');
  const endDate = new Date(strategy.endDate + 'T00:00:00');
  const totalDays = (endDate.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24);
  let paramsReasonable = true;
  const maParams = ['shortPeriod', 'longPeriod', 'lookback', 'maPeriod'];
  for (const p of maParams) {
    if (strategy.params[p] && strategy.params[p] > totalDays * 0.5) {
      paramsReasonable = false;
      break;
    }
  }

  const passed = tradesOrdered && paramsReasonable;
  return {
    check: {
      name: '未来函数检查',
      passed,
      detail: passed
        ? '交易按时间顺序执行，策略参数合理'
        : !tradesOrdered
          ? '交易记录未按时间顺序排列，可能存在未来数据泄露'
          : '策略参数周期超过数据范围一半，可能使用了未来数据',
      severity: (!tradesOrdered ? 'critical' : 'warning') as 'critical' | 'warning',
    },
    penalty: !tradesOrdered ? 20 : !paramsReasonable ? 15 : 0,
  };
}

/**
 * 常数姿态叠加层检查：策略带有把全周期结论投影回历史的叠加层时返回一条 warning 检查，
 * 否则返回 null（不产生检查项）。带**可用**逐条时间线的 newsOverlay 由引擎按「开盘前已知」
 * 逐 bar 取值（见 backtestEngine.newsOverlayPostureAtOpen），不属于此类；items 全部非法时
 * 引擎会退回常数姿态，这里与引擎共用 hasUsableNewsTimeline 判定、同样按 legacy 告警。
 */
function checkOverlayTimeSemantics(strategy: StrategyConfig) {
  const legacyNews = !!strategy.newsOverlay && !hasUsableNewsTimeline(strategy.newsOverlay);
  const reasons: string[] = [];
  if (legacyNews) {
    reasons.push('newsOverlay 未提供逐条时间线（items），聚合极性以常数姿态自 since 起回填历史');
  }
  if (strategy.factorOverlay) {
    reasons.push('factorOverlay 是全周期方向性结论，姿态对每根 bar 为常数');
  }
  if (reasons.length === 0) return null;
  return {
    check: {
      name: '叠加层时间口径',
      passed: false,
      detail: `叠加层把全周期结论投影回历史，属结构性前视，仅可作敏感性参考：${reasons.join('；')}`,
      severity: 'warning' as const,
    },
    penalty: 10,
  };
}

function checkOverfitting(backtest: BacktestResult, _strategy: StrategyConfig) {
  const tradeCount = backtest.tradeCount ?? 0;
  const annualizedReturn = backtest.annualizedReturn ?? 0;

  // 交易次数过少
  const tooFewTrades = tradeCount < 10;
  // 收益率异常高
  const abnormallyHigh = annualizedReturn > 50;

  const passed = !tooFewTrades && !abnormallyHigh;
  let detail = '';
  if (tooFewTrades && abnormallyHigh) {
    detail = `交易仅${tradeCount}次且年化收益${annualizedReturn.toFixed(1)}%异常高，过拟合风险极高`;
  } else if (tooFewTrades) {
    detail = `交易仅${tradeCount}次，样本不足可能导致过拟合`;
  } else if (abnormallyHigh) {
    detail = `年化收益${annualizedReturn.toFixed(1)}%异常高，可能存在过拟合`;
  } else {
    detail = `交易${tradeCount}次，年化收益${annualizedReturn.toFixed(1)}%，过拟合风险可控`;
  }

  return {
    check: {
      name: '过拟合风险',
      passed,
      detail,
      severity: (tooFewTrades && abnormallyHigh
        ? 'critical'
        : tooFewTrades || abnormallyHigh
          ? 'warning'
          : 'info') as 'critical' | 'warning' | 'info',
    },
    penalty: tooFewTrades && abnormallyHigh ? 25 : tooFewTrades ? 15 : abnormallyHigh ? 10 : 0,
  };
}

function checkSurvivorshipBias(strategy: StrategyConfig) {
  // 简单启发式：如果股票代码是常见的已退市模式则标记
  // 实际上无法完全检测，这里给出信息性提示
  return {
    check: {
      name: '幸存者偏差',
      passed: true,
      detail: `当前仅测试了单只股票(${strategy.stockCode})，建议增加已退市股票的测试以排除幸存者偏差`,
      severity: 'info' as const,
    },
    penalty: 0,
  };
}

function checkTradingCosts(strategy: StrategyConfig) {
  const commission = strategy.commission ?? 0.0003; // 默认万三
  const slippage = strategy.slippage ?? 0.001; // 默认0.1%

  const commissionReasonable = commission >= 0.0002; // 至少万二
  const hasSlippage = slippage > 0;

  const passed = commissionReasonable && hasSlippage;
  let detail = '';
  if (!commissionReasonable && !hasSlippage) {
    detail = `佣金率(${(commission * 10000).toFixed(1)}‱)偏低且未设置滑点，交易成本假设不充分`;
  } else if (!commissionReasonable) {
    detail = `佣金率(${(commission * 10000).toFixed(1)}‱)偏低，建议不低于万二`;
  } else if (!hasSlippage) {
    detail = '未考虑滑点成本，建议设置至少0.1%的滑点';
  } else {
    detail = `佣金率${(commission * 10000).toFixed(1)}‱，滑点${(slippage * 100).toFixed(2)}%，交易成本假设合理`;
  }

  return {
    check: {
      name: '交易成本假设',
      passed,
      detail,
      severity: (!commissionReasonable ? 'warning' : 'info') as 'warning' | 'info',
    },
    penalty: !commissionReasonable ? 10 : !hasSlippage ? 5 : 0,
  };
}

function checkStatisticalReliability(backtest: BacktestResult, strategy: StrategyConfig) {
  const tradeCount = backtest.tradeCount ?? 0;
  const startDate = new Date(strategy.startDate + 'T00:00:00');
  const endDate = new Date(strategy.endDate + 'T00:00:00');
  const yearsDiff = (endDate.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24 * 365);

  const enoughTrades = tradeCount >= 30;
  const longEnough = yearsDiff >= 1;

  const passed = enoughTrades && longEnough;
  let detail = '';
  if (!enoughTrades && !longEnough) {
    detail = `交易${tradeCount}次（建议≥30），回测${yearsDiff.toFixed(1)}年（建议≥1年），统计可靠性不足`;
  } else if (!enoughTrades) {
    detail = `交易${tradeCount}次，建议至少30次交易以保证统计意义`;
  } else if (!longEnough) {
    detail = `回测仅${yearsDiff.toFixed(1)}年，建议至少覆盖1年以包含不同市场环境`;
  } else {
    detail = `交易${tradeCount}次，回测${yearsDiff.toFixed(1)}年，统计可靠性良好`;
  }

  return {
    check: {
      name: '统计可靠性',
      passed,
      detail,
      severity: (!enoughTrades && !longEnough
        ? 'warning'
        : !enoughTrades || !longEnough
          ? 'warning'
          : 'info') as 'warning' | 'info',
    },
    penalty: !enoughTrades && !longEnough ? 15 : !enoughTrades || !longEnough ? 8 : 0,
  };
}

function checkWalkForwardStability(wf: WalkForwardReport) {
  if (wf.insufficient) {
    return {
      check: {
        name: '样本外 Walk-Forward 稳健性',
        passed: true,
        detail: '历史行情不足 160 个交易日，暂无法切分 Walk-Forward 样本外滚动窗口（不计扣分）',
        severity: 'info' as const,
      },
      penalty: 0,
    };
  }
  if (wf.stable) {
    return {
      check: {
        name: '样本外 Walk-Forward 稳健性',
        passed: true,
        detail: `Walk-Forward ${wf.folds.length} 折样本外稳健：OOS/IS 夏普比 ${wf.oosRatio.toFixed(2)}（IS ${wf.avgTrainSharpe.toFixed(2)} → OOS ${wf.avgTestSharpe.toFixed(2)}）`,
        severity: 'info' as const,
      },
      penalty: 0,
    };
  }
  const severe = wf.oosRatio < 0.25;
  return {
    check: {
      name: '样本外 Walk-Forward 稳健性',
      passed: false,
      detail: `Walk-Forward ${wf.folds.length} 折样本外表现退化：OOS/IS 夏普比 ${wf.oosRatio.toFixed(2)}（IS ${wf.avgTrainSharpe.toFixed(2)} → OOS ${wf.avgTestSharpe.toFixed(2)}），疑似过拟合`,
      severity: (severe ? 'critical' : 'warning') as 'critical' | 'warning',
    },
    penalty: severe ? 20 : 15,
  };
}

function checkProbabilisticSharpe(psr: number, dsr: number | undefined, trials: number) {
  const passed = psr >= 0.8;
  const dsrSuffix =
    typeof dsr === 'number' && Number.isFinite(dsr)
      ? `，DSR=${(dsr * 100).toFixed(1)}%（N=${trials}）`
      : '';
  return {
    check: {
      name: '统计显著性 (PSR)',
      passed,
      detail: passed
        ? `PSR=${(psr * 100).toFixed(1)}%${dsrSuffix}，观察到的夏普比率具备统计显著性`
        : `PSR=${(psr * 100).toFixed(1)}% < 80%${dsrSuffix}，夏普比率可能受随机噪声影响，统计显著性偏低`,
      severity: (passed ? 'info' : 'warning') as 'info' | 'warning',
    },
    penalty: passed ? 0 : 10,
  };
}
