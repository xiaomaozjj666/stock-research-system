import express from 'express';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mountSpaStatic, staticCacheControlForPath } from '../index.js';
import { compressionMiddleware } from '../utils/compression.js';

describe('生产 SPA 静态资源缓存策略与回退（mountSpaStatic）', () => {
  let distDir = '';
  let app: express.Express;

  beforeAll(() => {
    distDir = mkdtempSync(path.join(tmpdir(), 'srs-static-'));
    mkdirSync(path.join(distDir, 'assets'), { recursive: true });
    writeFileSync(
      path.join(distDir, 'index.html'),
      '<!doctype html><html><body><div id="root"></div></body></html>',
      'utf-8',
    );
    writeFileSync(
      path.join(distDir, 'assets', 'index-AbCd1234.js'),
      // > 64 KB：超过 Node zlib 默认 16KB highWaterMark，确保回归覆盖 fs.createReadStream.pipe(res) 背压 drain 路径
      `console.log(${JSON.stringify('stock-research-bundle-'.repeat(4000))});`,
      'utf-8',
    );
    writeFileSync(
      path.join(distDir, 'assets', 'index-EfGh5678.css'),
      'body{background:#0a0c10;color:#e9edf3}',
      'utf-8',
    );
    writeFileSync(path.join(distDir, 'favicon.svg'), '<svg></svg>', 'utf-8');
    writeFileSync(path.join(distDir, 'robots.txt'), 'User-agent: *\nAllow: /\n', 'utf-8');

    app = express();
    app.use(compressionMiddleware());
    mountSpaStatic(app, distDir);
    app.use((req, res) => {
      res.status(404).json({ error: '接口不存在', path: req.path });
    });
  });

  afterAll(() => {
    if (distDir) rmSync(distDir, { recursive: true, force: true });
  });

  it('staticCacheControlForPath 精确区分哈希资源、HTML 与未哈希根文件', () => {
    expect(
      staticCacheControlForPath(path.join(distDir, 'assets', 'index-AbCd1234.js'), distDir),
    ).toBe('public, max-age=31536000, immutable');
    expect(staticCacheControlForPath(path.join(distDir, 'index.html'), distDir)).toBe('no-cache');
    expect(staticCacheControlForPath(path.join(distDir, 'favicon.svg'), distDir)).toBe(
      'public, max-age=3600',
    );
    expect(staticCacheControlForPath(path.join(distDir, 'favicon.svg'), distDir)).not.toContain(
      'immutable',
    );
  });

  it('带 8 位哈希的 /assets/* 响应 Cache-Control: public, max-age=31536000, immutable 且大文件启用 gzip', async () => {
    const js = await request(app).get('/assets/index-AbCd1234.js').set('Accept-Encoding', 'gzip');
    expect(js.status).toBe(200);
    expect(js.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(js.headers['content-encoding']).toBe('gzip');
    expect(js.text).toContain('stock-research-bundle-');

    const css = await request(app).get('/assets/index-EfGh5678.css');
    expect(css.status).toBe(200);
    expect(css.headers['cache-control']).toBe('public, max-age=31536000, immutable');
  });

  it('根目录未哈希静态文件（favicon / robots）不发 immutable', async () => {
    const fav = await request(app).get('/favicon.svg');
    expect(fav.status).toBe(200);
    expect(fav.headers['cache-control']).toBe('public, max-age=3600');
    expect(fav.headers['cache-control']).not.toContain('immutable');

    const robots = await request(app).get('/robots.txt');
    expect(robots.status).toBe(200);
    expect(robots.headers['cache-control']).toBe('public, max-age=3600');
  });

  it('根路径与 SPA 子路由回退返回 index.html 且发 Cache-Control: no-cache', async () => {
    for (const url of ['/', '/quant', '/paper/orders']) {
      const res = await request(app).get(url);
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-cache');
      expect(res.text).toContain('<div id="root"></div>');
    }
  });

  it('缺失的 /assets/* 与 /api/* 返回 404，不回落成 index.html', async () => {
    const missingAsset = await request(app).get('/assets/missing-12345678.js');
    expect(missingAsset.status).toBe(404);
    expect(missingAsset.body).toMatchObject({ error: '接口不存在' });

    const missingApi = await request(app).get('/api/unknown');
    expect(missingApi.status).toBe(404);
    expect(missingApi.body).toMatchObject({ error: '接口不存在' });
  });
});
