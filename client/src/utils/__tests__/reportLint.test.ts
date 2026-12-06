import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  REPORT_LINT_RULE_COUNT,
  REPORT_LINT_RULE_GROUPS,
  REPORT_LINT_RULES,
  lintExportedHtml,
  measureCjkVisualWidth,
  shouldBlockExport,
  type ReportLintFinding,
} from '../reportLint';

const VALID_HTML = [
  '<!doctype html>',
  '<html lang="zh-CN">',
  '<head>',
  '  <meta charset="UTF-8" />',
  '  <title>贵州茅台（600519）研究报告</title>',
  '  <style>body { background: #0a0c10; color: #e9edf3; }</style>',
  '</head>',
  '<body>',
  '  <main>',
  '    <h1>贵州茅台（600519）研究报告</h1>',
  '    <svg role="img" aria-label="五维评分柱状图"><title>五维评分</title><rect width="10" height="10"/></svg>',
  '    <svg aria-hidden="true"><path d="M0 0h1"/></svg>',
  '    <a href="https://www.sse.com.cn/">上交所公告来源</a>',
  '  </main>',
  '</body>',
  '</html>',
].join('\n');

describe('reportLint —— 规则清单与纯函数架构不变式', () => {
  it('REPORT_LINT_RULE_COUNT 与分组清单、规则规格严格一致且无重复', () => {
    const groupedIds = Object.values(REPORT_LINT_RULE_GROUPS).flat();
    const uniqueGrouped = new Set(groupedIds);
    const specIds = REPORT_LINT_RULES.map((r) => r.ruleId);

    expect(uniqueGrouped.size).toBe(groupedIds.length);
    expect(REPORT_LINT_RULE_COUNT).toBe(groupedIds.length);
    expect(REPORT_LINT_RULES).toHaveLength(REPORT_LINT_RULE_COUNT);
    expect(new Set(specIds)).toEqual(uniqueGrouped);
  });

  it('源码模块零 Node 依赖（同构可用于浏览器与 Node）', () => {
    const srcPath = resolve(import.meta.dirname, '..', 'reportLint.ts');
    const source = readFileSync(srcPath, 'utf-8');
    expect(source).not.toMatch(/from\s+['"]node:/);
    expect(source).not.toMatch(/\brequire\s*\(/);
    expect(source).not.toMatch(/\bprocess\./);
  });
});

describe('measureCjkVisualWidth —— CJK 视觉宽度预算（0.60 窄 / 1.0 宽 em）', () => {
  it('精确按 0.60 em 计窄字符、1.0 em 计 CJK 与全角字符', () => {
    expect(measureCjkVisualWidth('')).toBe(0);
    expect(measureCjkVisualWidth('ABC123')).toBe(3.6);
    expect(measureCjkVisualWidth('贵州茅台')).toBe(4.0);
    // 10 个 CJK/全角字符（贵州茅台（）研究报告）+ 6 个数字（600519）= 10 + 3.6 = 13.6
    expect(measureCjkVisualWidth('贵州茅台（600519）研究报告')).toBe(13.6);
  });
});

describe('lintExportedHtml —— 全规则检出与 Fix: 修复指令', () => {
  it('合规离线单文件 HTML 返回 0 findings', () => {
    const findings = lintExportedHtml(VALID_HTML);
    expect(findings).toEqual([]);
    expect(shouldBlockExport(findings, true, true)).toBe(false);
  });

  it('检出截断/失衡 HTML 壳（html/balanced-shell）与缺失 doctype/charset', () => {
    const truncated = '<html><head><title>报告</title></head><body><main>半截';
    const findings = lintExportedHtml(truncated);
    const ids = findings.map((f) => f.ruleId);

    expect(ids).toContain('html/balanced-shell');
    expect(ids).toContain('html/doctype-charset');
    expect(ids).toContain('a11y/html-lang');
    for (const f of findings) {
      expect(f.fix).toMatch(/^Fix: /);
    }
  });

  it('检出乱码 U+FFFD 与 NUL 字节（encoding/no-mojibake）', () => {
    const corrupted = VALID_HTML.replace('贵州茅台', '贵州\ufffd茅台\0');
    const findings = lintExportedHtml(corrupted);
    const mojibake = findings.find((f) => f.ruleId === 'encoding/no-mojibake');
    expect(mojibake).toBeDefined();
    expect(mojibake?.severity).toBe('error');
    expect(mojibake?.message).toContain('U+FFFD: 1');
    expect(mojibake?.message).toContain('NUL: 1');
    expect(mojibake?.fix).toMatch(/^Fix: /);
  });

  it('检出可见文本中的未渲染占位符（encoding/no-unrendered-tokens）', () => {
    const leaked = VALID_HTML.replace(
      '</h1>',
      '</h1><p>现价：¥NaN · 涨跌幅 NaN% · 行业：undefined · ${rawKey}</p>',
    );
    const findings = lintExportedHtml(leaked);
    const f = findings.find((item) => item.ruleId === 'encoding/no-unrendered-tokens');
    expect(f).toBeDefined();
    expect(f?.severity).toBe('warning');
    expect(f?.fix).toMatch(/^Fix: /);
  });

  it('检出各类远程资产（src / srcset / poster / link href / object data / CSS @import & url()）', () => {
    const remoteHtml = [
      '<!doctype html>',
      '<html lang="zh-CN">',
      '<head>',
      '  <meta charset="UTF-8">',
      '  <title>离线测试</title>',
      '  <link rel="stylesheet" href="https://cdn.example.com/a.css" />',
      '  <style>',
      '    /* url("https://ignored-comment.example.com/x.png") */',
      '    @import url("https://fonts.googleapis.com/css2?family=Inter");',
      '    .hero { background-image: url(//cdn.example.com/bg.png); }',
      '  </style>',
      '</head>',
      '<body>',
      '  <main>',
      '    <img src="http://img.example.com/a.png" srcset="https://img.example.com/b.png 2x" />',
      '    <video poster="https://vid.example.com/p.jpg"></video>',
      '    <object data="https://obj.example.com/c.svg"></object>',
      '    <div style="background: url(\'https://inline.example.com/bg.jpg\')"></div>',
      '  </main>',
      '</body>',
      '</html>',
    ].join('\n');

    const findings = lintExportedHtml(remoteHtml);
    const remoteFinding = findings.find((f) => f.ruleId === 'offline/no-remote-assets');
    expect(remoteFinding).toBeDefined();
    expect(remoteFinding?.severity).toBe('error');
    expect(remoteFinding?.message).toContain('8 remote asset');
    expect(remoteFinding?.fix).toMatch(/^Fix: /);
  });

  it('允许 data: URI 与 allowedExternalOrigins 白名单，忽略 HTML 注释内链接', () => {
    const htmlWithDataAndAllowed = [
      '<!doctype html>',
      '<html lang="zh-CN">',
      '<head>',
      '  <meta charset="UTF-8">',
      '  <title>白名单测试</title>',
      '  <!-- <script src="https://commented-out.example.com/x.js"></script> -->',
      '  <link rel="icon" href="data:image/svg+xml,%3Csvg%3E%3C/svg%3E" />',
      '  <link rel="stylesheet" href="https://trusted.internal/app.css" />',
      '</head>',
      '<body><main><img src="data:image/png;base64,AAAA" /></main></body>',
      '</html>',
    ].join('\n');

    expect(
      lintExportedHtml(htmlWithDataAndAllowed, {
        allowedExternalOrigins: ['https://trusted.internal'],
      }),
    ).toEqual([]);
  });

  it('检出 javascript: URI（offline/no-javascript-uri）', () => {
    const xssHtml = VALID_HTML.replace('https://www.sse.com.cn/', '  javascript:alert(1)');
    const findings = lintExportedHtml(xssHtml);
    const jsFinding = findings.find((f) => f.ruleId === 'offline/no-javascript-uri');
    expect(jsFinding).toBeDefined();
    expect(jsFinding?.severity).toBe('error');
    expect(jsFinding?.fix).toMatch(/^Fix: /);
  });

  it('检出缺失 <title>、缺失 <main> 地标与超宽 CJK 标题', () => {
    const missingTitleAndMain =
      '<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><title>   </title></head><body><div>无主地标</div></body></html>';
    const f1 = lintExportedHtml(missingTitleAndMain);
    expect(f1.map((x) => x.ruleId)).toEqual(
      expect.arrayContaining(['a11y/document-title', 'a11y/main-landmark']),
    );

    // requireLandmark: false 关闭地标检查
    const f1NoLandmark = lintExportedHtml(missingTitleAndMain, { requireLandmark: false });
    expect(f1NoLandmark.map((x) => x.ruleId)).not.toContain('a11y/main-landmark');

    // role="main" 也视为合规地标
    const roleMainHtml = VALID_HTML.replace('<main>', '<div role="main">').replace(
      '</main>',
      '</div>',
    );
    expect(lintExportedHtml(roleMainHtml)).toEqual([]);

    // 超长 CJK 标题触发 typography/title-width-budget
    const longTitle =
      '这是一个非常非常非常非常非常非常非常非常非常非常长的股票深度研究报告标题文本';
    const overBudget = VALID_HTML.replace('贵州茅台（600519）研究报告', longTitle);
    const f2 = lintExportedHtml(overBudget, { maxTitleEm: 20 });
    const titleWarn = f2.find((x) => x.ruleId === 'typography/title-width-budget');
    expect(titleWarn).toBeDefined();
    expect(titleWarn?.severity).toBe('warning');
    expect(titleWarn?.fix).toMatch(/^Fix: /);
  });

  it('检出缺少 ARIA 元数据的 <svg> 与 <canvas> 图表（a11y/chart-aria）', () => {
    const badCharts = VALID_HTML.replace(
      '</main>',
      '<svg viewBox="0 0 100 100"><rect width="50" height="50"/></svg><canvas width="100" height="50"></canvas></main>',
    );
    const findings = lintExportedHtml(badCharts);
    const chartErr = findings.find((f) => f.ruleId === 'a11y/chart-aria');
    expect(chartErr).toBeDefined();
    expect(chartErr?.severity).toBe('error');
    expect(chartErr?.message).toContain('<svg>#3');
    expect(chartErr?.message).toContain('<canvas>#1');

    // checkChartAria: false 可显式跳过
    expect(lintExportedHtml(badCharts, { checkChartAria: false })).toEqual([]);

    // 合规 canvas（role="img" + aria-label）与装饰性 presentation svg 均放行
    const goodCharts = VALID_HTML.replace(
      '</main>',
      '<svg role="presentation"><path d="M0 0"/></svg><canvas role="img" aria-label="收益曲线"></canvas></main>',
    );
    expect(lintExportedHtml(goodCharts)).toEqual([]);
  });

  it('校验真实 client/index.html 入口文件：零错误、零远程资产、零乱码', () => {
    const indexHtmlPath = resolve(import.meta.dirname, '..', '..', '..', 'index.html');
    const html = readFileSync(indexHtmlPath, 'utf-8');
    // SPA 入口由 React 挂载 <main>，故关闭静态 landmark 检查
    const findings = lintExportedHtml(html, { requireLandmark: false });
    expect(findings).toEqual([]);
    expect(shouldBlockExport(findings, true, true)).toBe(false);
  });
});

describe('shouldBlockExport —— 同构门禁决策矩阵', () => {
  const warnFinding: ReportLintFinding = {
    ruleId: 'typography/title-width-budget',
    group: 'typography',
    severity: 'warning',
    message: 'Title too wide',
    fix: 'Fix: Shorten title.',
  };
  const errFinding: ReportLintFinding = {
    ruleId: 'offline/no-remote-assets',
    group: 'offline',
    severity: 'error',
    message: 'Remote asset found',
    fix: 'Fix: Inline asset.',
  };

  it('无 finding 时在任何严格模式下均不阻断', () => {
    expect(shouldBlockExport([], true, false)).toBe(false);
    expect(shouldBlockExport([], true, true)).toBe(false);
    expect(shouldBlockExport([], false, false)).toBe(false);
  });

  it('仅含 warning 时：strictErrors 放行，strictAll 阻断', () => {
    expect(shouldBlockExport([warnFinding], true, false)).toBe(false);
    expect(shouldBlockExport([warnFinding], false, false)).toBe(false);
    expect(shouldBlockExport([warnFinding], false, true)).toBe(true);
    expect(shouldBlockExport([warnFinding], true, true)).toBe(true);
  });

  it('含 error 时：strictErrors 或 strictAll 均阻断，双 false 仅提示不阻断', () => {
    expect(shouldBlockExport([errFinding], true, false)).toBe(true);
    expect(shouldBlockExport([errFinding], true, true)).toBe(true);
    expect(shouldBlockExport([warnFinding, errFinding], true, false)).toBe(true);
    expect(shouldBlockExport([errFinding], false, false)).toBe(false);
  });
});
