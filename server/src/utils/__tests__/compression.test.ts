import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { acceptsGzip, compressionMiddleware, isCompressibleContentType } from '../compression.js';
import { createSseChannel } from '../sse.js';

describe('compression 辅助判定', () => {
  it('acceptsGzip 正确解析常规头与 q=0 拒绝', () => {
    expect(acceptsGzip('gzip, deflate, br')).toBe(true);
    expect(acceptsGzip('br, x-gzip;q=0.8')).toBe(true);
    expect(acceptsGzip('gzip;q=0, br')).toBe(false);
    expect(acceptsGzip('identity')).toBe(false);
    expect(acceptsGzip(undefined)).toBe(false);
  });

  it('isCompressibleContentType 放行文本/JSON/JS/SVG，显式排除 SSE 与二进制', () => {
    expect(isCompressibleContentType('application/json; charset=utf-8')).toBe(true);
    expect(isCompressibleContentType('application/javascript')).toBe(true);
    expect(isCompressibleContentType('text/css; charset=utf-8')).toBe(true);
    expect(isCompressibleContentType('image/svg+xml')).toBe(true);
    expect(isCompressibleContentType('application/problem+json')).toBe(true);
    // SSE 绝不可压缩，否则进度事件会被攒批缓冲
    expect(isCompressibleContentType('text/event-stream')).toBe(false);
    expect(isCompressibleContentType('text/event-stream; charset=utf-8')).toBe(false);
    expect(isCompressibleContentType('image/png')).toBe(false);
    expect(isCompressibleContentType('application/pdf')).toBe(false);
  });
});

describe('compressionMiddleware HTTP 行为', () => {
  function buildApp() {
    const app = express();
    app.use((_req, res, next) => {
      res.vary('Origin');
      next();
    });
    app.use(compressionMiddleware({ threshold: 1024, level: 5 }));

    app.get('/large-json', (_req, res) => {
      res.setHeader('ETag', '"strong-etag-1"');
      res.json({ items: Array.from({ length: 80 }, (_, i) => ({ id: i, name: `股票-${i}` })) });
    });

    app.get('/small-json', (_req, res) => {
      res.json({ ok: true });
    });

    app.get('/stream-text', (_req, res) => {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      for (let i = 0; i < 60; i += 1) {
        res.write(`line-${i}: stock-research-system-payload\n`);
      }
      res.end();
    });

    app.get('/no-transform', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.send('x'.repeat(2048));
    });

    app.get('/sse', (req, res) => {
      const sse = createSseChannel(req, res);
      sse.send({ phase: 'data', message: 'A'.repeat(2048) });
      sse.stopHeartbeat();
      res.end();
    });

    return app;
  }

  it('大 JSON 响应在客户端接受 gzip 时启用压缩、保留已有 Vary 且弱化 ETag', async () => {
    const app = buildApp();
    const res = await request(app).get('/large-json').set('Accept-Encoding', 'gzip');

    expect(res.status).toBe(200);
    expect(res.headers['content-encoding']).toBe('gzip');
    expect(String(res.headers['vary']).toLowerCase()).toContain('origin');
    expect(String(res.headers['vary']).toLowerCase()).toContain('accept-encoding');
    expect(res.headers['etag']).toBe('W/"strong-etag-1"');
    expect(res.body.items).toHaveLength(80);
  });

  it('客户端不接受 gzip 时原样下发，不设 Content-Encoding', async () => {
    const app = buildApp();
    const res = await request(app).get('/large-json').set('Accept-Encoding', 'identity');

    expect(res.status).toBe(200);
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(String(res.headers['vary']).toLowerCase()).toContain('accept-encoding');
    expect(res.body.items).toHaveLength(80);
  });

  it('小于阈值的响应不压缩（避免小包膨胀）', async () => {
    const app = buildApp();
    const res = await request(app).get('/small-json').set('Accept-Encoding', 'gzip');

    expect(res.status).toBe(200);
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.body).toEqual({ ok: true });
  });

  it('分块流式写入（res.write + res.end）支持管道式 GZip 压缩', async () => {
    const app = buildApp();
    const res = await request(app).get('/stream-text').set('Accept-Encoding', 'gzip');

    expect(res.status).toBe(200);
    expect(res.headers['content-encoding']).toBe('gzip');
    expect(res.text).toContain('line-0: stock-research-system-payload');
    expect(res.text).toContain('line-59: stock-research-system-payload');
  });

  it('Cache-Control: no-transform 与 SSE text/event-stream 均绕过压缩', async () => {
    const app = buildApp();

    const nt = await request(app).get('/no-transform').set('Accept-Encoding', 'gzip');
    expect(nt.status).toBe(200);
    expect(nt.headers['content-encoding']).toBeUndefined();
    expect(nt.text.length).toBe(2048);

    const sse = await request(app).get('/sse').set('Accept-Encoding', 'gzip');
    expect(sse.status).toBe(200);
    expect(sse.headers['content-type']).toContain('text/event-stream');
    expect(sse.headers['content-encoding']).toBeUndefined();
    expect(sse.headers['x-accel-buffering']).toBe('no');
    expect(sse.text).toContain('data: {"phase":"data"');
  });
});
