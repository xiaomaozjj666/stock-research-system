/**
 * 声明式自主研究循环（AutoResearch）与外部金融渠道接入（Channel Ingest）路由
 * ----------------------------------------------------------------------------
 * - GET  /api/quant/autoresearch/template    内置 `program.md` 声明式模板
 * - POST /api/quant/autoresearch/parse       解析并校验声明式 `program.md`
 * - POST /api/quant/autoresearch/run         执行有界自主研究循环（含过拟合门禁与双格式台账）
 * - GET  /api/quant/autoresearch/ledger      查询自主研究历史台账（JSON + Markdown）
 * - POST /api/quant/news/ingest-channel      结构化外部金融渠道接入与情绪聚合（雪球/公告/研报等）
 */
import { Router, type Request, type Response } from 'express';

import { circuitBreakerGuard, metaLimiter, quantLimiter } from '../middleware.js';
import {
  DEFAULT_RESEARCH_PROGRAM_MD,
  parseResearchProgram,
  runAutoResearch,
  type AutoResearchPanelItem,
} from '../quant/autoResearch.js';
import {
  getAutoResearchArchivedCounters,
  listAutoResearchRuns,
  renderAutoResearchLedgerMarkdown,
  summarizeAutoResearchLedger,
} from '../quant/autoResearchLedger.js';
import { ingestChannelRecords } from '../quant/channelIngest.js';
import { fetchOHLCVData } from '../quant/dataProvider.js';
import type { FactorObservation } from '../quant/factorEvaluation.js';
import type { OHLCVData } from '../quant/types.js';
import { auditToolCall } from '../services/auditLog.js';
import { datesOrReject, rejectIfSimulated } from '../services/quant/panelService.js';
import { getReqTraceContext } from '../services/telemetry.js';
import { errorDetail } from '../utils/errorDetail.js';
import logger from '../utils/logger.js';
import { normalizeAShareCode } from '../utils/stockCode.js';

const router = Router();

const MAX_PROGRAM_MD_CHARS = 65_536;
const MAX_OHLCV_BARS = 5_000;
const MAX_OBSERVATIONS = 50_000;
const MAX_PANEL_STOCKS = 50;
const MAX_CHANNEL_RECORDS = 500;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function requestTraceId(req: Request, res: Response): string | undefined {
  return getReqTraceContext(res)?.traceId ?? (req as Request & { reqId?: string }).reqId;
}

/** 校验并归一化内联 OHLCV 数组（失败返回错误消息） */
function validateOhlcvArray(
  raw: unknown,
  fieldName = 'ohlcv',
  maxBars = MAX_OHLCV_BARS,
): { ok: true; data: OHLCVData[] } | { ok: false; status: number; error: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, status: 400, error: `${fieldName} 必须为数组` };
  }
  if (raw.length < 10) {
    return { ok: false, status: 400, error: `${fieldName} 至少需要 10 根 K 线` };
  }
  if (raw.length > maxBars) {
    return {
      ok: false,
      status: 413,
      error: `${fieldName} 数量超过上限（${raw.length} > ${maxBars}）`,
    };
  }
  const out: OHLCVData[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const row = raw[i] as Record<string, unknown> | null;
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      return { ok: false, status: 400, error: `${fieldName}[${i}] 必须为对象` };
    }
    const date = typeof row.date === 'string' ? row.date.trim() : '';
    if (!ISO_DATE_RE.test(date)) {
      return { ok: false, status: 400, error: `${fieldName}[${i}].date 需为 YYYY-MM-DD` };
    }
    const open = Number(row.open);
    const high = Number(row.high);
    const low = Number(row.low);
    const close = Number(row.close);
    const volume = Number(row.volume);
    if (
      !Number.isFinite(open) ||
      open <= 0 ||
      !Number.isFinite(high) ||
      high <= 0 ||
      !Number.isFinite(low) ||
      low <= 0 ||
      !Number.isFinite(close) ||
      close <= 0 ||
      !Number.isFinite(volume) ||
      volume < 0
    ) {
      return {
        ok: false,
        status: 400,
        error: `${fieldName}[${i}] 的 OHLC 须为正数且 volume 须为非负数`,
      };
    }
    out.push({ date, open, high, low, close, volume });
  }
  return { ok: true, data: out };
}

/** 校验并归一化因子观测数组 */
function validateObservationsArray(
  raw: unknown,
): { ok: true; data: FactorObservation[] } | { ok: false; status: number; error: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, status: 400, error: 'observations 必须为数组' };
  }
  if (raw.length < 10) {
    return { ok: false, status: 400, error: 'observations 至少需要 10 条观测' };
  }
  if (raw.length > MAX_OBSERVATIONS) {
    return {
      ok: false,
      status: 413,
      error: `observations 过多（${raw.length} > ${MAX_OBSERVATIONS}）`,
    };
  }
  const out: FactorObservation[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const o = raw[i] as Record<string, unknown> | null;
    if (!o || typeof o !== 'object' || Array.isArray(o)) {
      return { ok: false, status: 400, error: `observations[${i}] 必须为对象` };
    }
    const date = typeof o.date === 'string' ? o.date.trim() : '';
    if (!ISO_DATE_RE.test(date)) {
      return { ok: false, status: 400, error: `observations[${i}].date 需为 YYYY-MM-DD` };
    }
    const returnsRaw = (o.returns ?? {}) as Record<string, unknown>;
    const returns: Record<number, number> = {};
    for (const [k, v] of Object.entries(returnsRaw)) {
      if (v === null || v === undefined) continue;
      const p = Number(k);
      const r = Number(v);
      if (Number.isFinite(p) && Number.isFinite(r)) returns[p] = r;
    }
    if (Object.keys(returns).length === 0) {
      return { ok: false, status: 400, error: `observations[${i}].returns 至少需要一个持有期` };
    }
    out.push({
      date,
      symbol: typeof o.symbol === 'string' && o.symbol.trim() ? o.symbol.trim() : undefined,
      value: o.value === undefined || o.value === null ? Number.NaN : Number(o.value),
      returns,
      marketCap:
        o.marketCap === undefined || o.marketCap === null ? undefined : Number(o.marketCap),
      group: typeof o.group === 'string' && o.group.trim() ? o.group.trim() : undefined,
      weight: o.weight === undefined || o.weight === null ? undefined : Number(o.weight),
    });
  }
  return { ok: true, data: out };
}

/** 校验并归一化多标的因子面板 */
function validatePanelArray(
  raw: unknown,
): { ok: true; data: AutoResearchPanelItem[] } | { ok: false; status: number; error: string } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, status: 400, error: 'panel 必须为非空数组' };
  }
  if (raw.length > MAX_PANEL_STOCKS) {
    return {
      ok: false,
      status: 413,
      error: `panel 标的数过多（${raw.length} > ${MAX_PANEL_STOCKS}）`,
    };
  }
  const out: AutoResearchPanelItem[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i] as Record<string, unknown> | null;
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, status: 400, error: `panel[${i}] 必须为对象` };
    }
    const symbol = typeof item.symbol === 'string' ? item.symbol.trim() : '';
    if (!symbol) {
      return { ok: false, status: 400, error: `panel[${i}].symbol 不能为空` };
    }
    const barsCheck = validateOhlcvArray(item.bars, `panel[${i}].bars`, 2000);
    if (!barsCheck.ok) return barsCheck;
    out.push({ symbol, bars: barsCheck.data });
  }
  return { ok: true, data: out };
}

// === 1. 获取内置声明式 program.md 模板 ===
router.get('/api/quant/autoresearch/template', metaLimiter, (_req, res) => {
  const parsed = parseResearchProgram(DEFAULT_RESEARCH_PROGRAM_MD);
  res.json({
    template: DEFAULT_RESEARCH_PROGRAM_MD,
    parsed: parsed.program!,
  });
});

// === 2. 解析并校验声明式 program.md ===
router.post('/api/quant/autoresearch/parse', metaLimiter, (req, res) => {
  const body = (req.body ?? {}) as { markdown?: unknown };
  if (typeof body.markdown !== 'string' || body.markdown.trim().length === 0) {
    return res.status(400).json({ error: '请提供非空的 program.md 原文（markdown）' });
  }
  if (body.markdown.length > MAX_PROGRAM_MD_CHARS) {
    return res.status(413).json({
      error: `markdown 长度超过上限（${body.markdown.length} > ${MAX_PROGRAM_MD_CHARS}）`,
    });
  }
  const result = parseResearchProgram(body.markdown);
  res.json(result);
});

// === 3. 执行有界自主研究循环 ===
router.post('/api/quant/autoresearch/run', quantLimiter, circuitBreakerGuard, async (req, res) => {
  try {
    const body = (req.body ?? {}) as {
      markdown?: unknown;
      stockCode?: unknown;
      startDate?: unknown;
      endDate?: unknown;
      ohlcv?: unknown;
      observations?: unknown;
      panel?: unknown;
      dryRun?: unknown;
      holdoutRatio?: unknown;
      holdoutBars?: unknown;
    };

    if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') {
      return res.status(400).json({ error: 'dryRun 需为布尔值（true=演练，不写台账）' });
    }
    const dryRun = body.dryRun === true;

    let holdoutRatio: number | undefined;
    if (body.holdoutRatio !== undefined) {
      if (
        typeof body.holdoutRatio !== 'number' ||
        !Number.isFinite(body.holdoutRatio) ||
        body.holdoutRatio < 0 ||
        body.holdoutRatio > 0.5
      ) {
        return res.status(400).json({ error: 'holdoutRatio 需为位于 [0, 0.5] 的有限数值' });
      }
      holdoutRatio = body.holdoutRatio;
    }

    let holdoutBars: number | undefined;
    if (body.holdoutBars !== undefined) {
      if (
        typeof body.holdoutBars !== 'number' ||
        !Number.isInteger(body.holdoutBars) ||
        body.holdoutBars < 0
      ) {
        return res.status(400).json({ error: 'holdoutBars 需为非负整数' });
      }
      holdoutBars = body.holdoutBars;
    }

    let markdown = DEFAULT_RESEARCH_PROGRAM_MD;
    if (body.markdown !== undefined) {
      if (typeof body.markdown !== 'string' || body.markdown.trim().length === 0) {
        return res.status(400).json({ error: 'markdown 需为非空字符串' });
      }
      if (body.markdown.length > MAX_PROGRAM_MD_CHARS) {
        return res.status(413).json({
          error: `markdown 长度超过上限（${body.markdown.length} > ${MAX_PROGRAM_MD_CHARS}）`,
        });
      }
      markdown = body.markdown;
    }

    const parsed = parseResearchProgram(markdown);
    if (!parsed.valid || !parsed.program) {
      return res.status(400).json({
        error: '研究计划 program.md 解析失败',
        detail: parsed.errors.join('；'),
      });
    }
    const program = parsed.program;

    let ohlcv: OHLCVData[] | undefined;
    let observations: FactorObservation[] | undefined;
    let panel: AutoResearchPanelItem[] | undefined;
    let stockCode =
      typeof body.stockCode === 'string' && body.stockCode.trim()
        ? body.stockCode.trim()
        : '000001';

    if (body.ohlcv !== undefined) {
      const checked = validateOhlcvArray(body.ohlcv);
      if (!checked.ok) return res.status(checked.status).json({ error: checked.error });
      ohlcv = checked.data;
    }
    if (body.observations !== undefined) {
      const checked = validateObservationsArray(body.observations);
      if (!checked.ok) return res.status(checked.status).json({ error: checked.error });
      observations = checked.data;
    }
    if (body.panel !== undefined) {
      const checked = validatePanelArray(body.panel);
      if (!checked.ok) return res.status(checked.status).json({ error: checked.error });
      panel = checked.data;
    }

    if (program.mode === 'factor') {
      if (!observations && !panel) {
        return res.status(400).json({
          error: '因子研究模式需提供 observations 截面面板或 panel 多标的 K 线面板',
        });
      }
    } else if (!ohlcv) {
      const normalized =
        typeof body.stockCode === 'string' ? normalizeAShareCode(body.stockCode) : null;
      if (!normalized) {
        return res.status(400).json({
          error: '策略自主研究需提供内联 ohlcv 数据或有效的 6 位股票代码 stockCode',
        });
      }
      const parsedDates = datesOrReject(body.startDate, body.endDate, res);
      if (!parsedDates.ok) return;
      const fetched = await fetchOHLCVData(normalized, parsedDates.start, parsedDates.end);
      if (!fetched || fetched.length < 10) {
        return res.status(422).json({ error: `无法获取股票 ${normalized} 的有效 K 线数据` });
      }
      if (rejectIfSimulated(fetched, res)) return;
      ohlcv = fetched;
      stockCode = normalized;
    }

    const result = runAutoResearch({
      program,
      stockCode,
      ohlcv,
      observations,
      panel,
      dryRun,
      ...(holdoutRatio !== undefined ? { holdoutRatio } : {}),
      ...(holdoutBars !== undefined ? { holdoutBars } : {}),
    });

    auditToolCall(
      'quant',
      dryRun ? 'quant.autoresearch.dryRun' : 'quant.autoresearch.run',
      { programName: program.name, mode: program.mode, stockCode, dryRun },
      {
        evaluated: result.summary.evaluated,
        kept: result.summary.kept,
        discarded: result.summary.discarded,
        stopReason: result.summary.stopReason,
        incumbentId: result.incumbent?.hypothesis.id ?? null,
      },
      'low',
      requestTraceId(req, res),
    );

    res.json(result);
  } catch (error) {
    logger.error('AutoResearch run error', {
      route: '/api/quant/autoresearch/run',
      err: error,
    });
    res.status(500).json({ error: '自主研究循环执行失败', detail: errorDetail(error) });
  }
});

// === 4. 查询自主研究台账（JSON + Markdown） ===
router.get('/api/quant/autoresearch/ledger', metaLimiter, (req, res) => {
  try {
    const raw = Number(req.query.limit);
    const limit = Number.isFinite(raw) && raw > 0 ? Math.min(Math.floor(raw), 200) : 20;
    const items = listAutoResearchRuns({ limit });
    const summary = summarizeAutoResearchLedger();
    const { counters: archivedCounters } = getAutoResearchArchivedCounters();
    res.json({
      limit,
      items,
      summary,
      markdown: renderAutoResearchLedgerMarkdown(items, archivedCounters),
    });
  } catch (error) {
    logger.error('AutoResearch ledger error', {
      route: '/api/quant/autoresearch/ledger',
      err: error,
    });
    res.status(500).json({ error: '读取自主研究台账失败', detail: errorDetail(error) });
  }
});

// === 5. 结构化外部金融渠道接入（跨仓库桥接 web-crawler Agent-Reach 渠道） ===
router.post('/api/quant/news/ingest-channel', quantLimiter, circuitBreakerGuard, (req, res) => {
  try {
    const body = (req.body ?? {}) as {
      records?: unknown;
      symbol?: unknown;
      now?: unknown;
      channelWeights?: unknown;
    };

    if (!Array.isArray(body.records) || body.records.length === 0) {
      return res.status(400).json({ error: '请提供非空的外部渠道记录数组（records）' });
    }
    if (body.records.length > MAX_CHANNEL_RECORDS) {
      return res.status(413).json({
        error: `records 数量超过上限（${body.records.length} > ${MAX_CHANNEL_RECORDS}）`,
      });
    }

    let symbol: string | undefined;
    if (body.symbol !== undefined) {
      if (typeof body.symbol !== 'string' || !body.symbol.trim()) {
        return res.status(400).json({ error: 'symbol 需为非空字符串' });
      }
      symbol = body.symbol.trim();
    }

    let now: number | undefined;
    if (body.now !== undefined) {
      if (typeof body.now === 'number' && Number.isFinite(body.now)) {
        now = body.now;
      } else if (typeof body.now === 'string' && Number.isFinite(Date.parse(body.now))) {
        now = Date.parse(body.now);
      } else {
        return res.status(400).json({ error: 'now 需为合法 ISO 日期字符串或毫秒时间戳' });
      }
    }

    let channelWeights: Record<string, number> | undefined;
    if (body.channelWeights !== undefined) {
      if (
        !body.channelWeights ||
        typeof body.channelWeights !== 'object' ||
        Array.isArray(body.channelWeights)
      ) {
        return res.status(400).json({ error: 'channelWeights 需为渠道名到正数的映射对象' });
      }
      channelWeights = {};
      for (const [k, v] of Object.entries(body.channelWeights as Record<string, unknown>)) {
        if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
          return res.status(400).json({ error: `channelWeights.${k} 需为有限正数` });
        }
        channelWeights[k.trim().toLowerCase()] = v;
      }
    }

    const summary = ingestChannelRecords(body.records, {
      ...(symbol ? { symbol } : {}),
      ...(now !== undefined ? { now } : {}),
      ...(channelWeights ? { channelWeights } : {}),
    });

    auditToolCall(
      'quant',
      'quant.news.ingestChannel',
      { received: summary.received, symbol: summary.symbol },
      {
        accepted: summary.accepted,
        deduplicated: summary.deduplicated,
        rejected: summary.rejected,
        polarity: summary.polarity,
      },
      'low',
      requestTraceId(req, res),
    );

    res.json(summary);
  } catch (error) {
    logger.error('Channel ingest error', {
      route: '/api/quant/news/ingest-channel',
      err: error,
    });
    res.status(500).json({ error: '外部金融渠道接入失败', detail: errorDetail(error) });
  }
});

export default router;
