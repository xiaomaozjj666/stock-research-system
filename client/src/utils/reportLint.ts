/**
 * 同构报告与 HTML 导出静态检查引擎（零 Node 依赖，浏览器与 Node 均可直接运行）
 * ============================================================================
 * 借鉴 hyperframes/packages/lint 的 `Fix:` 修复指令与确定性门禁范式，以及
 * diagram-design 的自检清单设计：
 * - 每一条 finding 都携带可执行的 `Fix:` 修复指令与稳定的 `ruleId`；
 * - 规则清单（`REPORT_LINT_RULE_GROUPS` / `REPORT_LINT_RULES` / `REPORT_LINT_RULE_COUNT`）
 *   单一真源，避免文档、测试与实现漂移；
 * - `shouldBlockExport(findings, strictErrors, strictAll)` 纯函数门禁，前端下载前与
 *   Node CI 均可复用。
 */

export type ReportLintSeverity = 'error' | 'warning';

export type ReportLintRuleGroup =
  'completeness' | 'encoding' | 'offline' | 'accessibility' | 'typography';

export interface ReportLintFinding {
  ruleId: string;
  group: ReportLintRuleGroup;
  severity: ReportLintSeverity;
  message: string;
  /** 可直接执行的修复指令，统一以 `Fix: ` 开头 */
  fix: string;
}

export interface ReportLintRuleSpec {
  ruleId: string;
  group: ReportLintRuleGroup;
  defaultSeverity: ReportLintSeverity;
  summary: string;
}

export interface LintExportedHtmlOptions {
  /** `<title>` 的 CJK 视觉宽度预算（em），默认 36 */
  maxTitleEm?: number;
  /** 允许的外部资源源（origin 前缀），默认空数组（严格单文件离线安全） */
  allowedExternalOrigins?: readonly string[];
  /** 是否要求文档包含 `<main>` 或 `role="main"` 地标，默认 true */
  requireLandmark?: boolean;
  /** 是否检查非装饰性 `<svg>` / `<canvas>` 图表的 ARIA 元数据，默认 true */
  checkChartAria?: boolean;
}

export const REPORT_LINT_RULE_GROUPS: Readonly<Record<ReportLintRuleGroup, readonly string[]>> = {
  completeness: ['html/doctype-charset', 'html/balanced-shell'],
  encoding: ['encoding/no-mojibake', 'encoding/no-unrendered-tokens'],
  offline: ['offline/no-remote-assets', 'offline/no-javascript-uri'],
  accessibility: ['a11y/document-title', 'a11y/html-lang', 'a11y/main-landmark', 'a11y/chart-aria'],
  typography: ['typography/title-width-budget'],
};

export const REPORT_LINT_RULES: readonly ReportLintRuleSpec[] = [
  {
    ruleId: 'html/doctype-charset',
    group: 'completeness',
    defaultSeverity: 'warning',
    summary: 'Requires <!doctype html> and UTF-8 charset metadata',
  },
  {
    ruleId: 'html/balanced-shell',
    group: 'completeness',
    defaultSeverity: 'error',
    summary: 'Requires balanced <html>...</html> and <body>...</body> shell without truncation',
  },
  {
    ruleId: 'encoding/no-mojibake',
    group: 'encoding',
    defaultSeverity: 'error',
    summary: 'Forbids U+FFFD replacement characters and NUL bytes',
  },
  {
    ruleId: 'encoding/no-unrendered-tokens',
    group: 'encoding',
    defaultSeverity: 'warning',
    summary: 'Detects leaked NaN/undefined/template interpolation artifacts in visible report text',
  },
  {
    ruleId: 'offline/no-remote-assets',
    group: 'offline',
    defaultSeverity: 'error',
    summary:
      'Forbids unexpected remote http(s):// or // asset references in src/href/@import/url()',
  },
  {
    ruleId: 'offline/no-javascript-uri',
    group: 'offline',
    defaultSeverity: 'error',
    summary: 'Forbids javascript: URIs in links, asset attributes, and CSS url()',
  },
  {
    ruleId: 'a11y/document-title',
    group: 'accessibility',
    defaultSeverity: 'error',
    summary: 'Requires a non-empty <title> element',
  },
  {
    ruleId: 'a11y/html-lang',
    group: 'accessibility',
    defaultSeverity: 'warning',
    summary: 'Requires a non-empty lang attribute on <html>',
  },
  {
    ruleId: 'a11y/main-landmark',
    group: 'accessibility',
    defaultSeverity: 'error',
    summary: 'Requires a <main> or role="main" landmark for primary report content',
  },
  {
    ruleId: 'a11y/chart-aria',
    group: 'accessibility',
    defaultSeverity: 'error',
    summary: 'Requires accessible name and role metadata on non-decorative <svg>/<canvas> charts',
  },
  {
    ruleId: 'typography/title-width-budget',
    group: 'typography',
    defaultSeverity: 'warning',
    summary: 'Enforces CJK-aware visual em budget (0.60 narrow / 1.0 wide) on <title>',
  },
];

export const REPORT_LINT_RULE_COUNT: number = Object.values(REPORT_LINT_RULE_GROUPS).reduce(
  (sum, rules) => sum + rules.length,
  0,
);

const DEFAULT_MAX_TITLE_EM = 36;
const NARROW_CHAR_EM = 0.6;
const WIDE_CHAR_EM = 1.0;

/** 判断单个 Unicode 码点是否属于 CJK / 全角宽字符（占 1.0 em） */
function isWideCjkCodePoint(cp: number): boolean {
  return (
    (cp >= 0x2e80 && cp <= 0x303f) || // CJK 部首与标点（含全角空格/书名号）
    (cp >= 0x3040 && cp <= 0x30ff) || // 日文假名
    (cp >= 0x3100 && cp <= 0x31ff) || // 注音 / 兼容字母
    (cp >= 0x3400 && cp <= 0x4dbf) || // CJK 扩展 A
    (cp >= 0x4e00 && cp <= 0x9fff) || // CJK 基本汉字
    (cp >= 0xac00 && cp <= 0xd7af) || // 韩文音节
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK 兼容汉字
    (cp >= 0xfe30 && cp <= 0xfe6f) || // CJK 兼容形式
    (cp >= 0xff00 && cp <= 0xff60) || // 全角 ASCII 与标点（如 （ ） ）
    (cp >= 0xffe0 && cp <= 0xffe6) || // 全角货币符号
    (cp >= 0x20000 && cp <= 0x2fa1f) // CJK 扩展 B–F
  );
}

/**
 * 计算字符串的 CJK 感知视觉宽度（单位 em）：
 * - CJK / 全角宽字符按 `1.0` em 计；
 * - ASCII / 拉丁 / 数字 / 半角字符按 `0.60` em 计。
 */
export function measureCjkVisualWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    width += isWideCjkCodePoint(cp) ? WIDE_CHAR_EM : NARROW_CHAR_EM;
  }
  return Math.round(width * 100) / 100;
}

/** 轻量 HTML 实体解码（仅覆盖标题/属性中常见实体，零 DOM 依赖） */
function decodeBasicEntities(raw: string): string {
  return raw
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ');
}

/** 剥离 HTML 注释（保留换行以免意外粘连标签） */
function stripHtmlComments(html: string): string {
  return html.replace(/<!--[\s\S]*?-->/g, '');
}

/** 剥离 CSS 块注释 */
function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

/** 判断 URL 是否为远程资产引用（http://、https:// 或协议相对 //） */
function isRemoteAssetUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  return /^(?:https?:\/\/|\/\/)/i.test(trimmed);
}

function isAllowedOrigin(rawUrl: string, allowedOrigins: readonly string[]): boolean {
  if (allowedOrigins.length === 0) return false;
  const trimmed = rawUrl.trim().toLowerCase();
  return allowedOrigins.some((origin) => {
    const normalized = origin.trim().toLowerCase().replace(/\/+$/, '');
    return normalized.length > 0 && trimmed.startsWith(normalized);
  });
}

function isJavascriptUri(rawUrl: string): boolean {
  // 去掉首部空白与控制字符（浏览器解析 href 时会忽略 ASCII 控制字符）
  let start = 0;
  while (start < rawUrl.length && rawUrl.charCodeAt(start) <= 0x20) {
    start += 1;
  }
  return rawUrl.slice(start).toLowerCase().startsWith('javascript:');
}

/** 从起始标签字符串中提取指定属性的值（支持双引号、单引号与无引号） */
function readAttr(tagAttrs: string, attrName: string): string | null {
  const re = new RegExp(
    `(?:^|\\s)${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + '`' + `]+))`,
    'i',
  );
  const m = tagAttrs.match(re);
  if (!m) return null;
  return m[1] ?? m[2] ?? m[3] ?? '';
}

function collectCssUrls(css: string): string[] {
  const cleaned = stripCssComments(css);
  const urls: string[] = [];
  // @import "..." / @import '...' / @import url(...)
  const importRe = /@import\s+(?:url\(\s*)?(?:"([^"]+)"|'([^']+)'|([^"')\s;]+))/gi;
  for (const m of cleaned.matchAll(importRe)) {
    const candidate = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (candidate) urls.push(candidate);
  }
  // url(...)
  const urlRe = /url\(\s*(?:"([^"]+)"|'([^']+)'|([^"')]+))\s*\)/gi;
  for (const m of cleaned.matchAll(urlRe)) {
    const candidate = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (candidate) urls.push(candidate);
  }
  return urls;
}

/**
 * 检查导出的单文件 HTML 报告质量与离线安全性。
 * 返回全部发现（错误与警告）；空数组表示所有检查通过。
 */
export function lintExportedHtml(
  html: string,
  options: LintExportedHtmlOptions = {},
): ReportLintFinding[] {
  const findings: ReportLintFinding[] = [];
  const maxTitleEm = options.maxTitleEm ?? DEFAULT_MAX_TITLE_EM;
  const allowedOrigins = options.allowedExternalOrigins ?? [];
  const requireLandmark = options.requireLandmark ?? true;
  const checkChartAria = options.checkChartAria ?? true;

  // 1. 编码完整性（直接扫描原始字符串，保留注释内乱码也能检出）
  const replacementCount = (html.match(/\ufffd/g) ?? []).length;
  const nulCount = (html.match(/\0/g) ?? []).length;
  if (replacementCount > 0 || nulCount > 0) {
    findings.push({
      ruleId: 'encoding/no-mojibake',
      group: 'encoding',
      severity: 'error',
      message: `Detected encoding corruption in exported HTML (U+FFFD: ${replacementCount}, NUL: ${nulCount}).`,
      fix: 'Fix: Remove U+FFFD replacement characters / NUL bytes and verify UTF-8 encoding before exporting.',
    });
  }

  const stripped = stripHtmlComments(html);

  // 2. HTML 壳结构完整性（<!doctype> / charset / 平衡 <html> & <body>）
  const hasDoctype = /<!doctype\s+html\b[^>]*>/i.test(stripped);
  const hasUtf8Charset =
    /<meta\b[^>]*charset\s*=\s*["']?utf-8["']?[^>]*>/i.test(stripped) ||
    /<meta\b[^>]*content\s*=\s*["'][^"']*charset\s*=\s*utf-8[^"']*["'][^>]*>/i.test(stripped);
  if (!hasDoctype || !hasUtf8Charset) {
    const missing: string[] = [];
    if (!hasDoctype) missing.push('<!doctype html>');
    if (!hasUtf8Charset) missing.push('<meta charset="UTF-8">');
    findings.push({
      ruleId: 'html/doctype-charset',
      group: 'completeness',
      severity: 'warning',
      message: `Missing required document preamble declaration(s): ${missing.join(', ')}.`,
      fix: 'Fix: Prepend <!doctype html> and include <meta charset="UTF-8"> inside <head>.',
    });
  }

  const htmlOpens = [...stripped.matchAll(/<html(?:\s[^>]*)?>/gi)];
  const htmlCloses = [...stripped.matchAll(/<\/html\s*>/gi)];
  const bodyOpens = [...stripped.matchAll(/<body(?:\s[^>]*)?>/gi)];
  const bodyCloses = [...stripped.matchAll(/<\/body\s*>/gi)];

  const shellBalanced =
    htmlOpens.length === 1 &&
    htmlCloses.length === 1 &&
    bodyOpens.length === 1 &&
    bodyCloses.length === 1 &&
    (htmlOpens[0].index ?? -1) < (bodyOpens[0].index ?? -1) &&
    (bodyOpens[0].index ?? -1) < (bodyCloses[0].index ?? -1) &&
    (bodyCloses[0].index ?? -1) < (htmlCloses[0].index ?? -1);

  if (!shellBalanced) {
    findings.push({
      ruleId: 'html/balanced-shell',
      group: 'completeness',
      severity: 'error',
      message: `HTML document shell is incomplete or unbalanced (<html>=${htmlOpens.length}/${htmlCloses.length}, <body>=${bodyOpens.length}/${bodyCloses.length}).`,
      fix: 'Fix: Ensure the HTML export emits a single complete <html>...<body>...</body>...</html> wrapper without truncation.',
    });
  }

  // 3. 离线单文件安全（src / srcset / poster / <link href> / <object data> / CSS @import & url()）
  //    与 javascript: URI 安全检查
  const remoteAssets = new Set<string>();
  const jsUris = new Set<string>();

  const inspectUrl = (rawUrl: string, checkRemote: boolean) => {
    const decoded = decodeBasicEntities(rawUrl).trim();
    if (!decoded) return;
    if (isJavascriptUri(decoded)) {
      jsUris.add(decoded);
      return;
    }
    if (checkRemote && isRemoteAssetUrl(decoded) && !isAllowedOrigin(decoded, allowedOrigins)) {
      remoteAssets.add(decoded);
    }
  };

  // 扫描所有 HTML 起始标签的属性
  const tagRe = /<([a-z][a-z0-9-]*)\b([^>]*)>/gi;
  for (const m of stripped.matchAll(tagRe)) {
    const tag = m[1].toLowerCase();
    const attrs = m[2];

    const src = readAttr(attrs, 'src');
    if (src !== null) inspectUrl(src, true);

    const poster = readAttr(attrs, 'poster');
    if (poster !== null) inspectUrl(poster, true);

    const srcset = readAttr(attrs, 'srcset');
    if (srcset !== null) {
      for (const part of srcset.split(',')) {
        const candidate = part.trim().split(/\s+/)[0] ?? '';
        if (candidate) inspectUrl(candidate, true);
      }
    }

    if (tag === 'object') {
      const data = readAttr(attrs, 'data');
      if (data !== null) inspectUrl(data, true);
    }

    const href = readAttr(attrs, 'href');
    if (href !== null) {
      // <link href="..."> 属于资产依赖，离线单文件禁止远程；<a>/<area> 外链仅禁 javascript:
      inspectUrl(href, tag === 'link');
    }

    if (tag === 'form' || tag === 'button' || tag === 'input') {
      const action = readAttr(attrs, 'action') ?? readAttr(attrs, 'formaction');
      if (action !== null) inspectUrl(action, false);
    }

    const inlineStyle = readAttr(attrs, 'style');
    if (inlineStyle !== null) {
      for (const cssUrl of collectCssUrls(inlineStyle)) {
        inspectUrl(cssUrl, true);
      }
    }
  }

  // 扫描 <style> 块内的 @import 与 url()
  const styleRe = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
  for (const m of stripped.matchAll(styleRe)) {
    for (const cssUrl of collectCssUrls(m[1])) {
      inspectUrl(cssUrl, true);
    }
  }

  if (remoteAssets.size > 0) {
    const sample = [...remoteAssets].slice(0, 3).join(', ');
    findings.push({
      ruleId: 'offline/no-remote-assets',
      group: 'offline',
      severity: 'error',
      message: `Found ${remoteAssets.size} remote asset reference(s) incompatible with offline single-file HTML: ${sample}.`,
      fix: 'Fix: Inline CSS/SVG/images as local or data: URIs and remove remote http(s):// or // src/href/@import/url() asset references.',
    });
  }

  if (jsUris.size > 0) {
    findings.push({
      ruleId: 'offline/no-javascript-uri',
      group: 'offline',
      severity: 'error',
      message: `Found ${jsUris.size} disallowed javascript: URI(s) in exported HTML.`,
      fix: 'Fix: Strip javascript: URIs and escape untrusted text before serializing HTML.',
    });
  }

  // 4. 可见文本泄露检查（NaN / 未替换模板占位符）
  const visibleText = stripped
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ');
  const leakedTokens = visibleText.match(
    /(?:¥\s*NaN\b|\bNaN\s*(?:%|分|元|倍)|[:：]\s*undefined\b|\$\{[a-zA-Z0-9_.]+\})/g,
  );
  if (leakedTokens && leakedTokens.length > 0) {
    findings.push({
      ruleId: 'encoding/no-unrendered-tokens',
      group: 'encoding',
      severity: 'warning',
      message: `Visible report text contains unrendered placeholder(s): ${[...new Set(leakedTokens)].slice(0, 3).join(', ')}.`,
      fix: 'Fix: Replace NaN, undefined, or raw ${...} placeholders with formatted fallbacks (e.g. "—") before HTML export.',
    });
  }

  // 5. 无障碍：<title> / <html lang> / <main> 地标 / 图表 ARIA
  const titleMatch = stripped.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const titleText = titleMatch
    ? decodeBasicEntities(titleMatch[1]).replace(/\s+/g, ' ').trim()
    : '';
  if (!titleText) {
    findings.push({
      ruleId: 'a11y/document-title',
      group: 'accessibility',
      severity: 'error',
      message: 'Exported HTML is missing a non-empty <title> element.',
      fix: 'Fix: Add a descriptive non-empty <title> inside <head> (e.g. "<title>贵州茅台（600519）研究报告</title>").',
    });
  } else {
    // 6. CJK 感知标题宽度预算（0.60 窄 / 1.0 宽 em）
    const titleEm = measureCjkVisualWidth(titleText);
    if (titleEm > maxTitleEm) {
      findings.push({
        ruleId: 'typography/title-width-budget',
        group: 'typography',
        severity: 'warning',
        message: `<title> visual width ${titleEm.toFixed(2)} em exceeds budget ${maxTitleEm} em ("${titleText}").`,
        fix: `Fix: Shorten <title> to stay within ${maxTitleEm} em (1.0 em per CJK/fullwidth char, 0.60 em per narrow char).`,
      });
    }
  }

  const rootHtmlAttrs = htmlOpens[0]?.[0] ?? '';
  const langVal = readAttr(rootHtmlAttrs, 'lang');
  if (!langVal || !langVal.trim()) {
    findings.push({
      ruleId: 'a11y/html-lang',
      group: 'accessibility',
      severity: 'warning',
      message: 'Root <html> element is missing a non-empty lang attribute.',
      fix: 'Fix: Add lang="zh-CN" (or the report language code) to the root <html> element.',
    });
  }

  if (requireLandmark) {
    const hasMainLandmark =
      /<main(?:\s[^>]*)?>/i.test(stripped) || /\brole\s*=\s*["']main["']/i.test(stripped);
    if (!hasMainLandmark) {
      findings.push({
        ruleId: 'a11y/main-landmark',
        group: 'accessibility',
        severity: 'error',
        message: 'Exported HTML is missing a <main> (or role="main") primary content landmark.',
        fix: 'Fix: Wrap the primary report body in a <main> element (or add role="main").',
      });
    }
  }

  if (checkChartAria) {
    const chartIssues: string[] = [];

    // 检查所有 <svg>（非装饰性必须具备无障碍名称与图像角色）
    const svgRe = /<svg\b([^>]*)(?:\/>|>([\s\S]*?)<\/svg>)/gi;
    let svgIndex = 0;
    for (const m of stripped.matchAll(svgRe)) {
      svgIndex += 1;
      const attrs = m[1];
      const inner = m[2] ?? '';
      const ariaHidden = readAttr(attrs, 'aria-hidden')?.toLowerCase();
      const role = readAttr(attrs, 'role')?.toLowerCase();
      if (ariaHidden === 'true' || role === 'presentation' || role === 'none') continue;

      const ariaLabel = readAttr(attrs, 'aria-label')?.trim() ?? '';
      const ariaLabelledBy = readAttr(attrs, 'aria-labelledby')?.trim() ?? '';
      const titleAttr = readAttr(attrs, 'title')?.trim() ?? '';
      const innerTitleMatch = inner.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
      const innerTitle = innerTitleMatch ? innerTitleMatch[1].trim() : '';
      const hasName = Boolean(ariaLabel || ariaLabelledBy || titleAttr || innerTitle);
      const hasGraphicRole = role === 'img' || role === 'graphics-document' || role === 'figure';

      if (!hasName || !hasGraphicRole) {
        const missingParts: string[] = [];
        if (!hasName) missingParts.push('accessible name (aria-label/aria-labelledby/<title>)');
        if (!hasGraphicRole) missingParts.push('role="img"');
        chartIssues.push(`<svg>#${svgIndex} missing ${missingParts.join(' & ')}`);
      }
    }

    // 检查所有 <canvas>（非装饰性必须具备无障碍名称与图像角色）
    const canvasRe = /<canvas\b([^>]*)>/gi;
    let canvasIndex = 0;
    for (const m of stripped.matchAll(canvasRe)) {
      canvasIndex += 1;
      const attrs = m[1];
      const ariaHidden = readAttr(attrs, 'aria-hidden')?.toLowerCase();
      const role = readAttr(attrs, 'role')?.toLowerCase();
      if (ariaHidden === 'true' || role === 'presentation' || role === 'none') continue;

      const ariaLabel = readAttr(attrs, 'aria-label')?.trim() ?? '';
      const ariaLabelledBy = readAttr(attrs, 'aria-labelledby')?.trim() ?? '';
      const hasName = Boolean(ariaLabel || ariaLabelledBy);
      const hasGraphicRole = role === 'img' || role === 'figure';
      if (!hasName || !hasGraphicRole) {
        chartIssues.push(`<canvas>#${canvasIndex} missing aria-label/role="img"`);
      }
    }

    if (chartIssues.length > 0) {
      findings.push({
        ruleId: 'a11y/chart-aria',
        group: 'accessibility',
        severity: 'error',
        message: `Chart/graphic element(s) lack ARIA metadata: ${chartIssues.slice(0, 3).join('; ')}.`,
        fix: 'Fix: Add role="img" and aria-label="..." (or inner <title>) to data charts, or mark decorative SVGs with aria-hidden="true".',
      });
    }
  }

  return findings;
}

/**
 * 纯函数导出门禁判定（零 Node 依赖，浏览器与 Node CI 共用）：
 * - `strictAll = true`：任意 error 或 warning 均阻断导出；
 * - `strictErrors = true`（默认）：存在任意 `severity === 'error'` 时阻断导出；
 * - 两者均为 false：仅提示，不阻断。
 */
export function shouldBlockExport(
  findings: readonly ReportLintFinding[],
  strictErrors = true,
  strictAll = false,
): boolean {
  if (strictAll) return findings.length > 0;
  if (strictErrors) return findings.some((f) => f.severity === 'error');
  return false;
}
