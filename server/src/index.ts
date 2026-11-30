/**
 * 服务入口（组合根）：装配 app 级中间件、挂载路由模块、静态托管与优雅关闭。
 * 业务路由已拆到 routes/ 各模块，本文件不再承载具体接口逻辑。
 */
import cors from 'cors';
import 'dotenv/config';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import * as fs from 'fs';
import helmet from 'helmet';
import * as path from 'path';
import { startQuantCachePruner, stopQuantCachePruner } from './quant/quantCache.js';
import { startDigestScheduler, stopDigestScheduler } from './quant/researchDigest.js';
import { fetchFinancialData } from './services/dataFetcher.js';
import { closeHistoryStore } from './services/historyService.js';
import {
  startImprovementScheduler,
  stopImprovementScheduler,
} from './services/improvementScheduler.js';
import { httpMetricsMiddleware } from './services/metrics.js';
import { startOutcomeRefresher, stopOutcomeRefresher } from './services/outcomeTracker.js';
import { fetchQuarterlyFinancials } from './services/quarterlyFinancials.js';
import { createShutdownHandler, registerScheduler } from './services/schedulerRegistry.js';
import { loadStockMaster } from './services/stockMaster.js';
import { configureTracer, expressTracerMiddleware } from './services/telemetry.js';
import { registerFundamentalFetchers } from './shared/fundamentalFetchers.js';
import { compressionMiddleware } from './utils/compression.js';
import { getEnv, loadEnv } from './utils/env.js';
import { errorDetail } from './utils/errorDetail.js';
import logger from './utils/logger.js';
import { sanitizeUrlForLog } from './utils/logSanitize.js';

// 路由模块
import { apiAuthGuard } from './middleware.js';
import analysisRouter from './routes/analysis.js';
import auditRouter from './routes/audit.js';
import autonomousRouter from './routes/autonomous.js';
import chatRouter from './routes/chat.js';
import costRouter from './routes/cost.js';
import documentsRouter, { INGEST_PATH } from './routes/documents.js';
import healthRouter from './routes/health.js';
import improvementRouter from './routes/improvement.js';
import intlRouter from './routes/intl.js';
import marketRouter from './routes/market.js';
import paperRouter from './routes/paper.js';
import quantRouter from './routes/quant.js';
import researchRouter from './routes/research.js';
import settingsRouter from './routes/settings.js';
import thesisRouter from './routes/thesis.js';
import watchlistRouter from './routes/watchlist.js';

// 启动即校验环境变量（H-04）：非法 PORT / CACHE_TTL_HOURS 等直接快速失败，
// 避免以错误的默认值静默运行。生产环境关键配置缺失会打 warn 提示。
loadEnv();

// 依赖倒置装配（打破 quant ↔ services 包级循环）：quant 侧的基本面缓存经
// shared/fundamentalFetchers 注册表取数，组合根在此显式注入生产实现。
registerFundamentalFetchers({ fetchFinancialData, fetchQuarterlyFinancials });

export const app = express();

// === 信任代理：反代（nginx/负载均衡）后必须配置，否则 req.ip 恒为代理 IP ===
// 所有客户端共享限流配额（一人打满全员 429），express-rate-limit 检测到
// X-Forwarded-For 而 trust proxy 未配置时还会抛验证错误。
// TRUST_PROXY 取值：预设名（loopback/linklocal/uniquelocal）、跳数（正整数）、
// CIDR 列表（逗号分隔）或 true/false；直连部署不设置即可（默认不信任）。
const trustProxyRaw = process.env.TRUST_PROXY?.trim();
if (trustProxyRaw) {
  const asNumber = Number(trustProxyRaw);
  const trustProxy =
    trustProxyRaw === 'true' || trustProxyRaw === 'false'
      ? trustProxyRaw === 'true'
      : Number.isInteger(asNumber) && asNumber > 0
        ? asNumber
        : trustProxyRaw
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
  app.set('trust proxy', trustProxy);
  logger.info('[env] trust proxy 已配置', { trustProxy });
}

// === CORS 配置：所有环境均使用白名单，开发环境仅额外放行本机来源 ===
// 与启动校验同一口径（getEnv），不再各自解析 process.env
const allowedOrigins = getEnv()?.allowedOrigins ?? null;

/** 开发白名单：仅本机 HTTP(S) 来源，不能用 origin:true 反射任意恶意网页。 */
export function isDevelopmentOriginAllowed(origin: string): boolean {
  try {
    const url = new URL(origin);
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      (url.hostname === 'localhost' || url.hostname === '127.0.0.1')
    );
  } catch {
    return false;
  }
}

app.use(
  // 函数形式：cors 会把 req 传入，便于判断同源（SPA 由本服务托管时浏览器会带自己的 Origin）
  cors((req, callback) => {
    const baseOptions = { credentials: true, maxAge: 86400 }; // 预检请求缓存 24 小时
    const origin = req.headers.origin;
    // 非浏览器客户端通常无 Origin，不涉及跨域网页读写，保持 curl/测试可用。
    if (!origin) {
      callback(null, { ...baseOptions, origin: true });
      return;
    }
    // 同源放行：origin 的 host 与请求 host 一致（SPA 由本服务托管时的自身请求）
    try {
      const host = req.headers.host;
      if (host && new URL(origin).host === host) {
        callback(null, { ...baseOptions, origin: true });
        return;
      }
    } catch {
      // origin 非法，继续走白名单并最终拒绝
    }
    const explicitlyAllowed = allowedOrigins?.includes(origin) === true;
    const developmentAllowed =
      process.env.NODE_ENV !== 'production' && isDevelopmentOriginAllowed(origin);
    if (explicitlyAllowed || developmentAllowed) {
      callback(null, { ...baseOptions, origin: true });
    } else {
      callback(new Error('Not allowed by CORS'));
    }
  }),
);

// === 安全响应头（helmet 标准中间件，替代手写头：覆盖面由库维护，不靠人记忆） ===
// CSP 按本项目定制：style 允许内联（React/echarts 内联样式）；script 严格 self
// （index.html 无内联脚本，构建产物全部外链）；connect 仅 self（API/SSE 同源）。
// HSTS 生产环境 + 显式开启才启用。
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        'default-src': ["'self'"],
        'script-src': ["'self'"],
        'style-src': ["'self'", "'unsafe-inline'"],
        'img-src': ["'self'", 'data:', 'https:'],
        'font-src': ["'self'", 'data:'],
        'connect-src': ["'self'"],
        'frame-ancestors': ["'none'"],
        'base-uri': ["'self'"],
        'form-action': ["'self'"],
      },
    },
    crossOriginEmbedderPolicy: false,
    frameguard: { action: 'deny' },
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    hsts:
      process.env.NODE_ENV === 'production' && getEnv()?.enableHsts === true
        ? { maxAge: 63072000, includeSubDomains: true, preload: true } // 2 年
        : false,
  }),
);

// helmet v8 已移除 Permissions-Policy 中间件，单独补（保持原行为）
app.use((_req: Request, res: Response, next: NextFunction) => {
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  next();
});

// === HTTP GZip 响应压缩（零第三方依赖；自动绕过 SSE text/event-stream 与 <1KB 响应） ===
app.use(compressionMiddleware());

// === 请求体大小限制：防止 DoS ===
// 默认 100kb 覆盖所有路由，**唯一例外是 /api/ingest**：它收的是 PDF（pdfBase64），
// 真实研报动辄几百 KB~数 MB，base64 还要再膨胀约 1/3，100kb 会让该接口的上传
// 必然 413（审计确认的 P1）。这里不放大全局上限（那会抬高所有路由的内存占用），
// 而是只跳过这一个路径——由 routes/documents.ts 自带 8MB 解析器与大小预检。
const defaultJsonParser = express.json({ limit: '100kb' });
app.use((req: Request, res: Response, next: NextFunction) => {
  if (req.path === INGEST_PATH) {
    next();
    return;
  }
  defaultJsonParser(req, res, next);
});

// === 请求 ID 中间件：便于日志追踪 ===
app.use((req: Request, res: Response, next: NextFunction) => {
  // 只接受形如 trace id 的短串：该值会被原样回写响应头、写进日志与错误响应，
  // 若直接信任客户端，可被塞入超长串或控制字符（污染日志、放大响应头）。
  const raw = String(req.headers['x-request-id'] ?? '');
  const reqId = /^[A-Za-z0-9_-]{1,64}$/.test(raw) ? raw : crypto.randomUUID();
  res.setHeader('X-Request-ID', reqId);
  (req as Request & { reqId: string }).reqId = reqId;
  next();
});

// === 请求日志中间件 ===
app.use((req: Request, res: Response, next: NextFunction) => {
  const start = Date.now();
  const reqId = (req as Request & { reqId?: string }).reqId || '-';
  res.on('finish', () => {
    const duration = Date.now() - start;
    logger.info('HTTP request', {
      reqId,
      method: req.method,
      // 只记路径 + 白名单 query：/api/chat/stream?message=... 与
      // /api/stocks/search?keyword=... 的值是用户原文，不能进日志（见 utils/logSanitize.ts）
      url: sanitizeUrlForLog(req.originalUrl),
      statusCode: res.statusCode,
      durationMs: duration,
    });
  });
  next();
});

// === Prometheus 指标中间件：记录请求计数与耗时直方图（经 /api/metrics 导出） ===
app.use(httpMetricsMiddleware());

// === 全链路追踪：为每个 HTTP 请求注入 X-Trace-Id 并采集 span ===
// span 完成时输出到结构化日志（debug 级，需 LOG_LEVEL=debug 才可见，避免默认噪声）
configureTracer({
  exportHook: (span) => {
    logger.debug('trace.span.completed', {
      traceId: span.traceId,
      spanId: span.spanId,
      parentSpanId: span.parentSpanId,
      name: span.name,
      durationMs: span.durationMs,
      status: span.status,
      attributes: span.attributes,
    });
  },
});
app.use(expressTracerMiddleware());

// === API 访问令牌鉴权（API_AUTH_TOKEN 未设置时完全放行，行为与此前逐字相同） ===
// 必须挂在所有 /api 路由之前、且在 CORS 之后：既要让 OPTIONS 预检先被放行
// （apiAuth 内部也放行，双保险），也要让 401 响应带上 CORS 头，浏览器才读得到。
app.use('/api', apiAuthGuard);

// === 挂载路由模块 ===
app.use(healthRouter);
app.use(analysisRouter);
app.use(marketRouter);
app.use(quantRouter);
app.use(watchlistRouter);
app.use(chatRouter);
app.use(paperRouter);
app.use(thesisRouter);
app.use(auditRouter);
app.use(intlRouter);
app.use(documentsRouter);
app.use(costRouter);
app.use(autonomousRouter);
app.use(improvementRouter);
app.use(researchRouter);
app.use(settingsRouter);

/** Vite 内容哈希产物（如 assets/index-Brng24V1.js）：文件名随内容变，可永久强缓存 */
const HASHED_ASSET_RE = /^assets\/.+-[A-Za-z0-9_-]{8}\.[a-z0-9]+$/i;

/**
 * 计算静态资源的 Cache-Control 策略：
 * - 带内容哈希的 `/assets/*`：`public, max-age=31536000, immutable`（1 年不可变缓存）
 * - HTML 入口：`no-cache`（每次协商 ETag，发布新构建立即生效）
 * - 其他根目录未哈希静态文件（favicon/robots 等）：短缓存，绝不标 `immutable`
 */
export function staticCacheControlForPath(filePath: string, distDir: string): string {
  const rel = path.relative(distDir, filePath).replace(/\\/g, '/');
  if (rel.toLowerCase().endsWith('.html')) return 'no-cache';
  if (HASHED_ASSET_RE.test(rel)) return 'public, max-age=31536000, immutable';
  return 'public, max-age=3600';
}

/**
 * 挂载生产 SPA 静态托管（独立导出以便单测直接验证缓存头与缺失 chunk 404）：
 * - `/assets/*` 带 8 位内容哈希发 `immutable`，未哈希根文件不发 `immutable`；
 * - SPA 回退仅匹配非 `/api`、非 `/assets` 的 GET 请求，发 `Cache-Control: no-cache`；
 * - 缺失的 `/assets/*` 走 404（不再错返回 `index.html` 导致浏览器报 MIME 错）。
 */
export function mountSpaStatic(targetApp: Express, distDir: string): void {
  targetApp.use(
    express.static(distDir, {
      index: false, // SPA 回退交给下面的 fallback，避免 / 直接命中 index.html 丢失路由
      setHeaders: (res, filePath) => {
        res.setHeader('Cache-Control', staticCacheControlForPath(filePath, distDir));
      },
    }),
  );
  // SPA 路由回退：非 /api 且非 /assets 开头的 GET 一律返回 index.html（前端为客户端渲染）
  // 注意：裸 /api 与 /assets（无子路径）同样排除，避免缺失静态 chunk 返回 text/html
  targetApp.get(
    /^\/(?!(?:api|assets)(?:\/|$)).*/,
    (_req: Request, res: Response, next: NextFunction) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(distDir, 'index.html'), (err) => {
        if (err) next(err);
      });
    },
  );
}

// === 生产环境 SPA 静态托管：让单容器同时服务前端页面与 API（同源，无 CORS 依赖） ===
// 仅当 ../client/dist 存在（即已执行 npm run build）且为生产环境时启用；
// 开发环境仍走 Vite dev server（5173）+ 本服务 API（3001）双进程模式。
const CLIENT_DIST = path.join(import.meta.dirname, '..', '..', 'client', 'dist');
if (process.env.NODE_ENV === 'production' && fs.existsSync(CLIENT_DIST)) {
  mountSpaStatic(app, CLIENT_DIST);
}

// === 404 兜底 ===
app.use((req: Request, res: Response) => {
  res.status(404).json({ error: '接口不存在', path: req.path });
});

// === 统一错误处理中间件（须放在所有路由之后，4 个参数触发错误处理） ===
app.use(
  (
    err: Error & { statusCode?: number; type?: string },
    req: Request,
    res: Response,
    _next: NextFunction,
  ) => {
    const reqId = (req as Request & { reqId?: string }).reqId || '-';

    // 响应头已发出（典型是 SSE：flushHeaders 之后 body 里再抛错）：
    // 此时任何 res.status().json() 都会抛 ERR_HTTP_HEADERS_SENT，
    // 错误处理中间件自己变成新的异常源，客户端一直挂到超时。只能收尾断开。
    if (res.headersSent) {
      logger.error('响应头已发送后发生错误，连接就地终止', { reqId, err });
      try {
        res.end();
      } catch {
        /* 连接可能已经断了 */
      }
      return;
    }

    // CORS 错误
    if (err.message === 'Not allowed by CORS') {
      logger.warn('CORS blocked', { reqId, origin: req.headers.origin });
      res.status(403).json({ error: 'CORS 拒绝：来源不在白名单中' });
      return;
    }

    // 速率限制错误（express-rate-limit 会设置 statusCode）
    if (err.statusCode === 429) {
      res.status(429).json({ error: '请求过于频繁，请稍后再试' });
      return;
    }

    // payload 过大
    if (err.type === 'entity.too.large') {
      res.status(413).json({ error: '请求体过大' });
      return;
    }

    // 请求体不是合法 JSON：这是调用方的输入问题（400），不是服务端故障（500）。
    // body-parser 会带 type='entity.parse.failed' 与 statusCode=400，此前只有 too.large
    // 被识别，畸形 JSON 全部落到"服务器内部错误"，排查时指向完全错误的方向。
    if (err.type === 'entity.parse.failed' || err.type === 'entity.verify.failed') {
      res.status(400).json({ error: '请求体不是合法 JSON' });
      return;
    }

    // 其余由 body-parser / 上游中间件标记为 4xx 的错误（如 charset 不支持、请求体缺失）
    if (typeof err.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 500) {
      res.status(err.statusCode).json({ error: '请求无效' });
      return;
    }

    // 通用 500
    logger.error('Unhandled error', { reqId, err });
    res.status(500).json({
      error: '服务器内部错误',
      // 与路由内 catch 共用同一判定（非生产回 message、生产回 undefined）
      detail: errorDetail(err),
      requestId: reqId,
    });
  },
);

// === Start Server（仅作为进程入口直接运行时监听端口；测试通过 supertest 引用导出的 app，不监听） ===
if (process.env.NODE_ENV !== 'test') {
  const PORT = getEnv()?.port ?? 3001;
  // 默认只监听回环地址：本系统按本地单机定位、无鉴权，绑定全网卡会让同局域网内
  // 任何设备都能调用写接口（下单/结算/清空自选）。确需局域网访问时显式设 HOST=0.0.0.0。
  const HOST = process.env.HOST?.trim() || '127.0.0.1';
  const server = app.listen(PORT, HOST, () => {
    logger.info('Server running', {
      url: `http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`,
      host: HOST,
    });
    // 预热证券全表，使首次兜底模糊搜索即时响应
    loadStockMaster().catch((err) =>
      logger.warn('[stockMaster] 预热失败，首次搜索将按需加载', { err: err as Error }),
    );
    // 后台调度器统一「启动即注册停止函数」：关闭流程经 schedulerRegistry 全量清理，
    // 新增调度器时只要照此登记，就不会再出现"只停了其中一个"的遗漏。
    // 评级结果定时回填：无人分析时台账也能按期评估，命中率统计不失真
    startOutcomeRefresher();
    registerScheduler('outcomeRefresher', stopOutcomeRefresher);
    // 量化缓存（K线合并历史 + 基本面）定期清理：此前该目录无清理机制，磁盘无界增长
    startQuantCachePruner();
    registerScheduler('quantCachePruner', stopQuantCachePruner);
    // 研究简报定时生成：QUANT_DIGEST_INTERVAL_HOURS 控制（默认 0 = 关闭）
    startDigestScheduler();
    registerScheduler('digestScheduler', stopDigestScheduler);
    // 改进循环周期调度（RSI · L2）：无人值守地按期用历史实验回放调采信判据。
    // IMPROVEMENT_INTERVAL_HOURS 控制（默认 6 小时；0 = 关闭，此时不注册任何定时器）。
    // 首次运行延迟 10 分钟，避开启动预热；单轮失败退避、连续失败自动停止，
    // 全程记日志——判据是被自动改写的东西，必须留下可追溯的痕迹。
    startImprovementScheduler();
    registerScheduler('improvementScheduler', stopImprovementScheduler);
  });

  // === Graceful Shutdown：停全部调度器 → 等连接关闭 → 关 SQLite → 超时强退（可单测，见 registry） ===
  const gracefulShutdown = createShutdownHandler({
    closeServer: (callback) => server.close(callback),
    onClose: () => closeHistoryStore(),
  });

  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));

  // 兜底：未处理的 Promise 拒绝与未捕获异常，避免进程静默崩溃
  process.on('unhandledRejection', (reason) => {
    logger.error('[UnhandledRejection]', { reason });
  });
  process.on('uncaughtException', (err) => {
    logger.error('[UncaughtException]', { err });
    // 进入不稳定状态，优雅退出
    gracefulShutdown('uncaughtException');
  });
}
