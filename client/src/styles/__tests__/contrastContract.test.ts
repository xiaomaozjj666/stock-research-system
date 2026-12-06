import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import { CHART_COLOR } from '../../lib/colors';

/**
 * 设计令牌 WCAG 2.x 对比度契约测试（借鉴 diagram-design/scripts/verify-contrast.py）
 * ============================================================================
 * 1. 递归扫描 client/src/ 下全部 CSS 文件，解析所有自定义属性（深色 `:root` 与
 *    浅色/打印 `@media print :root`）；
 * 2. 穷尽分类每一条颜色令牌——新增任何未登记的颜色变量或遗留死条目均直接失败；
 * 3. 对全部 `rgba(...)` / `transparent` 半透明色值在真实画布背景上做 Porter-Duff
 *    source-over alpha 合成后再计算 WCAG 2.x 相对亮度与对比度；
 * 4. 强制门禁：文本 / 语义前景 >= 4.5:1，关键非文本焦点边框 >= 3.0:1。
 */

interface RgbaColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

type ColorTokenRole =
  | 'surface'
  | 'text'
  | 'text-inverse'
  | 'semantic-fg'
  | 'dim-bg'
  | 'essential-border'
  | 'decorative-border';

interface ParsedCssProp {
  file: string;
  context: string;
  name: string;
  value: string;
}

/** 深色 + 浅色（打印）全部颜色令牌的穷尽角色表（漏登记 = 测试失败） */
const COLOR_TOKEN_ROLES: Readonly<Record<string, ColorTokenRole>> = {
  '--bg-primary': 'surface',
  '--bg-secondary': 'surface',
  '--bg-card': 'surface',
  '--bg-card-hover': 'surface',
  '--bg-input': 'surface',

  '--text-primary': 'text',
  '--text-secondary': 'text',
  '--text-muted': 'text',
  '--text-inverse': 'text-inverse',

  '--accent': 'semantic-fg',
  '--accent-hover': 'semantic-fg',
  '--color-positive': 'semantic-fg',
  '--color-negative': 'semantic-fg',
  '--color-success': 'semantic-fg',
  '--color-danger': 'semantic-fg',
  '--color-warning': 'semantic-fg',
  '--color-info': 'semantic-fg',

  '--accent-dim': 'dim-bg',
  '--color-positive-dim': 'dim-bg',
  '--color-negative-dim': 'dim-bg',
  '--color-success-dim': 'dim-bg',
  '--color-danger-dim': 'dim-bg',
  '--color-warning-dim': 'dim-bg',
  '--color-info-dim': 'dim-bg',

  '--border-focus': 'essential-border',

  // 装饰性结构细线（非 WCAG 1.4.11 交互边界/焦点指示器，仍显式登记防止漏审）
  '--border-default': 'decorative-border',
  '--border-hover': 'decorative-border',
  '--border-color': 'decorative-border',
};

/** 明确的非颜色设计令牌白名单（尺寸 / 间距 / 字号 / 字体栈 / 动效 / 阴影 / 定位） */
const NON_COLOR_TOKENS = new Set<string>([
  '--radius-sm',
  '--radius-md',
  '--radius-lg',
  '--radius-xl',
  '--radius-pill',
  '--shadow-sm',
  '--shadow-md',
  '--ease-out',
  '--duration-fast',
  '--duration-normal',
  '--duration-slow',
  '--font-main',
  '--font-mono',
  '--text-display',
  '--text-h1',
  '--text-h2',
  '--text-body',
  '--text-caption',
  '--text-overline',
  '--space-xs',
  '--space-sm',
  '--space-md',
  '--space-lg',
  '--space-xl',
  '--space-2xl',
  '--back-top-bottom',
]);

/** 半透明徽标/提示底色 → 对应前景语义令牌 */
const DIM_BG_TO_FG: Readonly<Record<string, string>> = {
  '--accent-dim': '--accent',
  '--color-positive-dim': '--color-positive',
  '--color-negative-dim': '--color-negative',
  '--color-success-dim': '--color-success',
  '--color-danger-dim': '--color-danger',
  '--color-warning-dim': '--color-warning',
  '--color-info-dim': '--color-info',
};

const TEXT_MIN_CONTRAST = 4.5;
const NON_TEXT_MIN_CONTRAST = 3.0;

function listCssFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listCssFiles(full));
    } else if (entry.name.endsWith('.css')) {
      out.push(full);
    }
  }
  return out.sort();
}

/** 轻量 CSS 块解析器：剥离注释并记录每条 `--var: value;` 所在的嵌套选择器 / `@media` 上下文 */
function extractCustomProperties(css: string, fileLabel: string): ParsedCssProp[] {
  const cleaned = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const props: ParsedCssProp[] = [];
  const stack: string[] = [];
  let buf = '';

  const flushDecl = (raw: string) => {
    const trimmed = raw.trim();
    const match = trimmed.match(/^(--[a-zA-Z0-9-]+)\s*:\s*([\s\S]+)$/);
    if (!match) return;
    props.push({
      file: fileLabel,
      context: stack.join(' > '),
      name: match[1],
      value: match[2]
        .replace(/\s*!important\s*$/i, '')
        .replace(/\s+/g, ' ')
        .trim(),
    });
  };

  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (ch === '{') {
      stack.push(buf.replace(/\s+/g, ' ').trim());
      buf = '';
    } else if (ch === '}') {
      if (buf.trim()) flushDecl(buf);
      stack.pop();
      buf = '';
    } else if (ch === ';') {
      if (buf.trim()) flushDecl(buf);
      buf = '';
    } else {
      buf += ch;
    }
  }
  return props;
}

function parseHexChannel(hex: string): number {
  return parseInt(hex, 16);
}

function hslToRgb(h: number, sPct: number, lPct: number): [number, number, number] {
  const s = sPct / 100;
  const l = lPct / 100;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let r1 = 0;
  let g1 = 0;
  let b1 = 0;
  if (h < 60) [r1, g1, b1] = [c, x, 0];
  else if (h < 120) [r1, g1, b1] = [x, c, 0];
  else if (h < 180) [r1, g1, b1] = [0, c, x];
  else if (h < 240) [r1, g1, b1] = [0, x, c];
  else if (h < 300) [r1, g1, b1] = [x, 0, c];
  else [r1, g1, b1] = [c, 0, x];
  return [(r1 + m) * 255, (g1 + m) * 255, (b1 + m) * 255];
}

function parseCssColor(raw: string): RgbaColor | null {
  const s = raw.trim().toLowerCase();
  if (s === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };

  const hex = s.match(/^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/);
  if (hex) {
    const body = hex[1];
    if (body.length === 3 || body.length === 4) {
      const r = parseHexChannel(body[0] + body[0]);
      const g = parseHexChannel(body[1] + body[1]);
      const b = parseHexChannel(body[2] + body[2]);
      const a = body.length === 4 ? parseHexChannel(body[3] + body[3]) / 255 : 1;
      return { r, g, b, a };
    }
    const r = parseHexChannel(body.slice(0, 2));
    const g = parseHexChannel(body.slice(2, 4));
    const b = parseHexChannel(body.slice(4, 6));
    const a = body.length === 8 ? parseHexChannel(body.slice(6, 8)) / 255 : 1;
    return { r, g, b, a };
  }

  const rgbMatch = s.match(/^rgba?\(\s*([^)]+)\s*\)$/);
  if (rgbMatch) {
    const parts = rgbMatch[1]
      .replace('/', ' ')
      .split(/[\s,]+/)
      .filter(Boolean);
    if (parts.length !== 3 && parts.length !== 4) return null;
    const nums = parts.map((p) => (p.endsWith('%') ? (parseFloat(p) / 100) * 255 : parseFloat(p)));
    const alpha =
      parts.length === 4
        ? parts[3].endsWith('%')
          ? parseFloat(parts[3]) / 100
          : parseFloat(parts[3])
        : 1;
    if (nums.slice(0, 3).some((n) => !Number.isFinite(n)) || !Number.isFinite(alpha)) return null;
    return { r: nums[0], g: nums[1], b: nums[2], a: Math.max(0, Math.min(1, alpha)) };
  }

  const hslMatch = s.match(/^hsla?\(\s*([^)]+)\s*\)$/);
  if (hslMatch) {
    const parts = hslMatch[1]
      .replace('/', ' ')
      .split(/[\s,]+/)
      .filter(Boolean);
    if (parts.length !== 3 && parts.length !== 4) return null;
    const h = ((parseFloat(parts[0]) % 360) + 360) % 360;
    const sat = parseFloat(parts[1]);
    const lig = parseFloat(parts[2]);
    const alpha =
      parts.length === 4
        ? parts[3].endsWith('%')
          ? parseFloat(parts[3]) / 100
          : parseFloat(parts[3])
        : 1;
    if (![h, sat, lig, alpha].every(Number.isFinite)) return null;
    const [r, g, b] = hslToRgb(h, sat, lig);
    return { r, g, b, a: Math.max(0, Math.min(1, alpha)) };
  }

  return null;
}

/** Porter-Duff source-over：将半透明前景色合成到不透明画布背景上 */
function alphaComposite(fg: RgbaColor, bg: RgbaColor): RgbaColor {
  const a = fg.a;
  return {
    r: fg.r * a + bg.r * (1 - a),
    g: fg.g * a + bg.g * (1 - a),
    b: fg.b * a + bg.b * (1 - a),
    a: 1,
  };
}

function srgbChannelToLinear(value255: number): number {
  const c = value255 / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(color: RgbaColor): number {
  return (
    0.2126 * srgbChannelToLinear(color.r) +
    0.7152 * srgbChannelToLinear(color.g) +
    0.0722 * srgbChannelToLinear(color.b)
  );
}

function contrastRatio(fg: RgbaColor, bg: RgbaColor): number {
  const opaqueBg = bg.a < 1 ? alphaComposite(bg, { r: 0, g: 0, b: 0, a: 1 }) : bg;
  const opaqueFg = fg.a < 1 ? alphaComposite(fg, opaqueBg) : fg;
  const l1 = relativeLuminance(opaqueFg);
  const l2 = relativeLuminance(opaqueBg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function validateClassification(props: readonly ParsedCssProp[]): {
  unclassified: string[];
  staleColorKeys: string[];
} {
  const seenNames = new Set(props.map((p) => p.name));
  const unclassified: string[] = [];

  for (const p of props) {
    const isColor = parseCssColor(p.value) !== null;
    const inColorMap = Object.prototype.hasOwnProperty.call(COLOR_TOKEN_ROLES, p.name);
    const inNonColorMap = NON_COLOR_TOKENS.has(p.name);
    if (isColor && !inColorMap) {
      unclassified.push(`${p.file} (${p.context}): ${p.name}: ${p.value}`);
    } else if (!inColorMap && !inNonColorMap) {
      unclassified.push(`${p.file} (${p.context}): ${p.name}: ${p.value}`);
    }
  }

  const staleColorKeys = Object.keys(COLOR_TOKEN_ROLES).filter((k) => !seenNames.has(k));
  return { unclassified, staleColorKeys };
}

function collectThemeTokens(): {
  allProps: ParsedCssProp[];
  darkTheme: Record<string, RgbaColor>;
  lightPrintTheme: Record<string, RgbaColor>;
} {
  const clientSrc = resolve(import.meta.dirname, '..', '..');
  const cssFiles = listCssFiles(clientSrc);
  const allProps: ParsedCssProp[] = [];
  for (const fullPath of cssFiles) {
    const rel = relative(clientSrc, fullPath).replace(/\\/g, '/');
    const content = readFileSync(fullPath, 'utf-8');
    allProps.push(...extractCustomProperties(content, rel));
  }

  const darkTheme: Record<string, RgbaColor> = {};
  const lightOverrides: Record<string, RgbaColor> = {};

  for (const p of allProps) {
    const parsed = parseCssColor(p.value);
    if (!parsed) continue;
    if (p.context === ':root') {
      darkTheme[p.name] = parsed;
    } else if (/^@media\s+print\b/i.test(p.context) && p.context.includes(':root')) {
      lightOverrides[p.name] = parsed;
    }
  }

  // CSS 级联语义：浅色/打印主题在深色 `:root` 基础上覆写对应令牌
  const lightPrintTheme: Record<string, RgbaColor> = { ...darkTheme, ...lightOverrides };
  return { allProps, darkTheme, lightPrintTheme };
}

function auditThemeContrast(modeLabel: string, tokens: Record<string, RgbaColor>): string[] {
  const failures: string[] = [];
  const byRole = (role: ColorTokenRole) =>
    Object.entries(COLOR_TOKEN_ROLES)
      .filter(([, r]) => r === role)
      .map(([name]) => name);

  const surfaces = byRole('surface');
  const textTokens = byRole('text');
  const inverseTokens = byRole('text-inverse');
  const semanticFgs = byRole('semantic-fg');
  const dimBgs = byRole('dim-bg');
  const essentialBorders = byRole('essential-border');

  const checkPair = (label: string, fg: RgbaColor, bg: RgbaColor, minRatio: number) => {
    const r = contrastRatio(fg, bg);
    if (r < minRatio) {
      failures.push(`[${modeLabel}] ${label}: ${r.toFixed(2)}:1 < ${minRatio.toFixed(1)}:1`);
    }
  };

  // 1. 常规文本（primary/secondary/muted）在全部 5 层背景画布上 >= 4.5:1
  for (const fgName of textTokens) {
    for (const bgName of surfaces) {
      checkPair(`${fgName} on ${bgName}`, tokens[fgName], tokens[bgName], TEXT_MIN_CONTRAST);
    }
  }

  // 2. 反白文本在主强调色实底按钮上 >= 4.5:1
  for (const invName of inverseTokens) {
    for (const accentBg of ['--accent', '--accent-hover']) {
      checkPair(`${invName} on ${accentBg}`, tokens[invName], tokens[accentBg], TEXT_MIN_CONTRAST);
    }
  }

  // 3. 语义前景色在全部 5 层背景画布上 >= 4.5:1
  for (const fgName of semanticFgs) {
    for (const bgName of surfaces) {
      checkPair(`${fgName} on ${bgName}`, tokens[fgName], tokens[bgName], TEXT_MIN_CONTRAST);
    }
  }

  // 4. 半透明 *-dim 徽标底色经 alpha 合成到 --bg-card 与 --bg-secondary 后：
  //    对应语义前景色、--text-primary、--text-secondary 均 >= 4.5:1
  for (const dimName of dimBgs) {
    const pairedFg = DIM_BG_TO_FG[dimName];
    for (const canvasName of ['--bg-card', '--bg-secondary']) {
      const compositedBg = alphaComposite(tokens[dimName], tokens[canvasName]);
      checkPair(
        `${pairedFg} on ${dimName}@${canvasName}`,
        tokens[pairedFg],
        compositedBg,
        TEXT_MIN_CONTRAST,
      );
      checkPair(
        `--text-primary on ${dimName}@${canvasName}`,
        tokens['--text-primary'],
        compositedBg,
        TEXT_MIN_CONTRAST,
      );
      checkPair(
        `--text-secondary on ${dimName}@${canvasName}`,
        tokens['--text-secondary'],
        compositedBg,
        TEXT_MIN_CONTRAST,
      );
    }
  }

  // 5. 关键非文本 UI 边界（焦点环 --border-focus）在全部 5 层画布上 >= 3.0:1
  for (const borderName of essentialBorders) {
    for (const bgName of surfaces) {
      checkPair(
        `${borderName} on ${bgName}`,
        tokens[borderName],
        tokens[bgName],
        NON_TEXT_MIN_CONTRAST,
      );
    }
  }

  return failures;
}

describe('CSS 设计令牌对比度契约（Light / Dark 全覆盖）', () => {
  const { allProps, darkTheme, lightPrintTheme } = collectThemeTokens();

  it('全仓库 client/src/**/*.css 中的每一条自定义属性均已显式分类（零未分类、零陈旧条目）', () => {
    expect(allProps.length).toBeGreaterThan(0);
    const { unclassified, staleColorKeys } = validateClassification(allProps);
    expect(unclassified, '发现未分类的 CSS 自定义属性，必须先归类并纳入对比度审计').toEqual([]);
    expect(staleColorKeys, '颜色分类表中存在 CSS 已删除的陈旧令牌').toEqual([]);

    // 每个颜色令牌在 Dark 与 Light 主题中均解析为有效 RGBA
    for (const name of Object.keys(COLOR_TOKEN_ROLES)) {
      expect(darkTheme[name], `Dark 主题缺少 ${name}`).toBeDefined();
      expect(lightPrintTheme[name], `Light/Print 主题缺少 ${name}`).toBeDefined();
    }
  });

  it('深色主题（tokens.css :root）：全部文本/语义/alpha 合成徽标 >= 4.5:1，焦点边框 >= 3.0:1', () => {
    const failures = auditThemeContrast('Dark', darkTheme);
    expect(failures).toEqual([]);
  });

  it('浅色打印主题（chrome.css @media print :root）：全部文本/语义/alpha 合成徽标 >= 4.5:1，焦点边框 >= 3.0:1', () => {
    const failures = auditThemeContrast('Light/Print', lightPrintTheme);
    expect(failures).toEqual([]);
  });

  it('ECharts 画布令牌 CHART_COLOR 与 tokens.css 同步，且 tooltip 文字对比度 >= 4.5:1', () => {
    const tooltipBg = parseCssColor(CHART_COLOR.tooltipBg)!;
    const compositedTooltip = alphaComposite(tooltipBg, darkTheme['--bg-card']);
    expect(
      contrastRatio(parseCssColor(CHART_COLOR.textPrimary)!, compositedTooltip),
    ).toBeGreaterThanOrEqual(TEXT_MIN_CONTRAST);
    expect(
      contrastRatio(parseCssColor(CHART_COLOR.textSecondary)!, compositedTooltip),
    ).toBeGreaterThanOrEqual(TEXT_MIN_CONTRAST);
    expect(
      contrastRatio(parseCssColor(CHART_COLOR.textMuted)!, compositedTooltip),
    ).toBeGreaterThanOrEqual(TEXT_MIN_CONTRAST);
    expect(parseCssColor(CHART_COLOR.accent)).toEqual(darkTheme['--accent']);
    expect(parseCssColor(CHART_COLOR.border)).toEqual(darkTheme['--border-default']);
  });

  it('契约自检：未分类颜色令牌必然失败，alpha 合成能准确捕获历史低对比度回归', () => {
    const { unclassified } = validateClassification([
      {
        file: 'styles/synthetic.css',
        context: ':root',
        name: '--color-unclassified-test',
        value: '#123456',
      },
    ]);
    expect(unclassified).toHaveLength(1);
    expect(unclassified[0]).toContain('--color-unclassified-test');

    // 验证 alphaComposite 数学正确性：50% 白叠加黑 = #808080 近似
    const halfWhite = alphaComposite(
      { r: 255, g: 255, b: 255, a: 0.5 },
      { r: 0, g: 0, b: 0, a: 1 },
    );
    expect(halfWhite).toEqual({ r: 127.5, g: 127.5, b: 127.5, a: 1 });

    // 回归防线：旧版 --color-positive (#ef3f4c) 在 dim/card 上仅 4.14:1，旧版 --color-info (#6f86a8) 仅 3.98:1
    const oldPosBg = alphaComposite({ r: 239, g: 63, b: 76, a: 0.12 }, darkTheme['--bg-card']);
    expect(contrastRatio(parseCssColor('#ef3f4c')!, oldPosBg)).toBeLessThan(TEXT_MIN_CONTRAST);
    const oldInfoBg = alphaComposite({ r: 111, g: 134, b: 168, a: 0.14 }, darkTheme['--bg-card']);
    expect(contrastRatio(parseCssColor('#6f86a8')!, oldInfoBg)).toBeLessThan(TEXT_MIN_CONTRAST);
  });
});
