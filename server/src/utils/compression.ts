/**
 * 零依赖 HTTP GZip 响应压缩中间件（基于 Node 内置 node:zlib）
 * ----------------------------------------------------------------------------
 * 为什么自研而非引入 npm compression：
 *  - server/package.json 刻意维持极小依赖面（仅 5 个运行时依赖），Node 24 内置
 *    `node:zlib` 已具备完备的流式与同步 GZip 能力；
 *  - 同时覆盖 `res.json` / `res.send`（单次 res.end 缓冲写，同步压缩并给出准确
 *    Content-Length）与 `express.static` / `res.sendFile`（分块流式写，管道式 GZip）；
 *  - 显式绕过 SSE（`text/event-stream` 或 `Cache-Control: no-transform`）、HEAD、
 *    Range/206、204/304、已压缩内容及小体积响应（默认 < 1024 B），绝不缓冲进度流。
 */
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { createGzip, gzipSync } from 'node:zlib';

export interface CompressionOptions {
  /** 启用压缩的最小字节数（默认 1024 B：更小的响应加完 gzip 头尾反而变大） */
  threshold?: number;
  /** zlib 压缩级别（1-9，默认 5：体积与 CPU 折中） */
  level?: number;
}

const DEFAULT_THRESHOLD = 1024;
const DEFAULT_LEVEL = 5;

const COMPRESSIBLE_MIME_RE =
  /^(?:text\/(?!event-stream\b)|application\/(?:json|javascript|xml|xhtml\+xml|wasm|x-javascript)\b|image\/svg\+xml\b|[^;\s]+\+(?:json|xml)\b)/i;

/** 判断客户端 Accept-Encoding 是否接受 gzip（排除显式 q=0） */
export function acceptsGzip(header: string | string[] | undefined): boolean {
  const raw = Array.isArray(header) ? header.join(',') : (header ?? '');
  if (!raw) return false;
  for (const part of raw.split(',')) {
    const [encodingRaw, ...params] = part.trim().toLowerCase().split(';');
    const encoding = encodingRaw?.trim();
    if (encoding !== 'gzip' && encoding !== 'x-gzip') continue;
    let q = 1;
    for (const p of params) {
      const m = /^q\s*=\s*([0-9.]+)$/.exec(p.trim());
      if (m) q = Number(m[1]);
    }
    if (Number.isFinite(q) && q > 0) return true;
  }
  return false;
}

/** 判断 Content-Type 是否适合 GZip（显式排除 text/event-stream 等流式/二进制类型） */
export function isCompressibleContentType(contentType: string): boolean {
  const clean = contentType.trim().toLowerCase();
  if (!clean) return false;
  return COMPRESSIBLE_MIME_RE.test(clean);
}

function hasNoTransform(res: Response): boolean {
  const cc = String(res.getHeader('cache-control') ?? '').toLowerCase();
  return /\bno-transform\b/.test(cc);
}

function isNonCompressibleStatus(statusCode: number): boolean {
  return (
    (statusCode >= 100 && statusCode < 200) ||
    statusCode === 204 ||
    statusCode === 206 ||
    statusCode === 304
  );
}

/** RFC 9110：压缩改变了响应字节表示，强 ETag 需降为弱 ETag（W/"..."） */
function weakenEtag(res: Response): void {
  const etag = res.getHeader('etag');
  if (typeof etag === 'string' && etag.length > 0 && !etag.startsWith('W/')) {
    res.setHeader('ETag', `W/${etag}`);
  }
}

function toBuffer(chunk: unknown, encoding?: BufferEncoding): Buffer {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array)
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  return Buffer.from(String(chunk), encoding ?? 'utf-8');
}

export function compressionMiddleware(options: CompressionOptions = {}): RequestHandler {
  const threshold = options.threshold ?? DEFAULT_THRESHOLD;
  const level = options.level ?? DEFAULT_LEVEL;

  return function gzipMiddleware(req: Request, res: Response, next: NextFunction): void {
    // HEAD 无响应体、Range 分片（206）与不接受 gzip 的请求直接放行
    if (req.method === 'HEAD' || req.headers.range !== undefined) {
      next();
      return;
    }

    const clientAcceptsGzip = acceptsGzip(req.headers['accept-encoding']);
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);
    const origFlushHeaders = res.flushHeaders?.bind(res);

    let decided = false;
    let gzipStream: ReturnType<typeof createGzip> | null = null;

    function checkEligibility(): boolean {
      if (isNonCompressibleStatus(res.statusCode)) return false;
      if (res.getHeader('content-encoding')) return false;
      if (hasNoTransform(res)) return false;
      const ct = String(res.getHeader('content-type') ?? '');
      if (!isCompressibleContentType(ct)) return false;
      // 可压缩资源统一声明 Vary: Accept-Encoding，保证中间缓存按编码分桶
      res.vary('Accept-Encoding');
      return clientAcceptsGzip;
    }

    function startGzipStream(): ReturnType<typeof createGzip> {
      res.setHeader('Content-Encoding', 'gzip');
      res.removeHeader('Content-Length');
      weakenEtag(res);

      const stream = createGzip({ level });
      stream.on('data', (compressedChunk: Buffer) => {
        if (!res.writableEnded && !res.destroyed) {
          const ok = origWrite(compressedChunk);
          if (!ok) stream.pause();
        }
      });
      // 双向背压转发：
      // 1) gzip 内部缓冲（默认 highWaterMark 16KB）写满返回 false 时，fs.createReadStream.pipe(res)
      //    会监听 res 的 'drain'；必须把 stream 的 'drain' 转发到 res，否则 >16KB 静态文件会永久挂起。
      // 2) 底层 socket 缓冲满时 origWrite 返回 false，暂停 stream，等 socket 真正 drain 后恢复。
      let forwardingDrain = false;
      stream.on('drain', () => {
        if (!res.writableEnded && !res.destroyed) {
          forwardingDrain = true;
          try {
            res.emit('drain');
          } finally {
            forwardingDrain = false;
          }
        }
      });
      res.on('drain', () => {
        if (!forwardingDrain) stream.resume();
      });
      stream.on('end', () => {
        if (!res.writableEnded && !res.destroyed) origEnd();
      });
      stream.on('error', () => {
        if (!res.writableEnded && !res.destroyed) origEnd();
      });
      res.on('close', () => {
        if (!res.writableFinished) stream.destroy();
      });
      return stream;
    }

    if (origFlushHeaders) {
      res.flushHeaders = () => {
        // SSE 等显式 flushHeaders 场景：立即判定并跳过（不缓冲、不截流）
        if (!decided) {
          decided = true;
          if (checkEligibility()) {
            const cl = Number(res.getHeader('content-length'));
            if (!Number.isFinite(cl) || cl >= threshold) {
              gzipStream = startGzipStream();
            }
          }
        }
        origFlushHeaders();
      };
    }

    res.write = ((
      chunk: unknown,
      encodingOrCb?: BufferEncoding | ((error: Error | null | undefined) => void),
      cb?: (error: Error | null | undefined) => void,
    ): boolean => {
      if (!decided) {
        decided = true;
        if (checkEligibility()) {
          const cl = Number(res.getHeader('content-length'));
          // 已知总长度小于阈值则跳过压缩（避免小文件白做压缩）
          if (!Number.isFinite(cl) || cl >= threshold) {
            gzipStream = startGzipStream();
          }
        }
      }
      if (!gzipStream) {
        return (origWrite as (...args: unknown[]) => boolean)(chunk, encodingOrCb, cb);
      }
      const enc = typeof encodingOrCb === 'string' ? encodingOrCb : undefined;
      const callback = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
      if (chunk !== undefined && chunk !== null) {
        return gzipStream.write(toBuffer(chunk, enc), callback);
      }
      callback?.(null);
      return true;
    }) as typeof res.write;

    res.end = ((
      chunkOrCb?: unknown,
      encodingOrCb?: BufferEncoding | (() => void),
      cb?: () => void,
    ): Response => {
      const hasChunk =
        typeof chunkOrCb !== 'function' && chunkOrCb !== undefined && chunkOrCb !== null;
      const enc = typeof encodingOrCb === 'string' ? encodingOrCb : undefined;
      const callback =
        typeof chunkOrCb === 'function'
          ? (chunkOrCb as () => void)
          : typeof encodingOrCb === 'function'
            ? encodingOrCb
            : cb;

      if (!decided) {
        decided = true;
        if (hasChunk && checkEligibility()) {
          const buf = toBuffer(chunkOrCb, enc);
          if (buf.length >= threshold) {
            const compressed = gzipSync(buf, { level });
            if (compressed.length < buf.length) {
              res.setHeader('Content-Encoding', 'gzip');
              res.setHeader('Content-Length', String(compressed.length));
              weakenEtag(res);
              return callback ? origEnd(compressed, callback) : origEnd(compressed);
            }
          }
        }
        return (origEnd as (...args: unknown[]) => Response)(chunkOrCb, encodingOrCb, cb);
      }

      if (!gzipStream) {
        return (origEnd as (...args: unknown[]) => Response)(chunkOrCb, encodingOrCb, cb);
      }

      if (callback) res.once('finish', callback);
      if (hasChunk) {
        gzipStream.end(toBuffer(chunkOrCb, enc));
      } else {
        gzipStream.end();
      }
      return res;
    }) as typeof res.end;

    next();
  };
}
