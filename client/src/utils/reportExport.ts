import type { AnalysisResult } from '../types';
import {
  lintExportedHtml,
  measureCjkVisualWidth,
  shouldBlockExport,
  type LintExportedHtmlOptions,
  type ReportLintFinding,
} from './reportLint';

/**
 * 研究报告导出：前端生成 Markdown / 离线单文件 HTML 文本并触发下载（无需后端改动）。
 * 覆盖：核心摘要 / 评分评级 / 估值 / 专家观点 / 争议 / 风险 / 情景 / 策略 / 跟踪指标 / 研究局限性。
 */

/** 本地时区 YYYY-MM-DD HH:mm（导出文件的时间戳必须稳定可读，不用 toLocaleString） */
function formatDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function generateReportMarkdown(result: AnalysisResult): string {
  const s = result.stock_pool[0];
  if (!s) return '';
  const lines: string[] = [];
  const push = (t = '') => lines.push(t);

  push(`# ${s.stock_name}（${s.stock_code}）研究报告`);
  push('');
  push(`> 行业：${s.industry}｜综合评分：**${s.total_score}**｜评级：**${s.rating}**`);
  // 时间语境：文件一旦脱离系统，必须自带"数据到哪天、什么时候生成"，否则无法判断新鲜度
  const timeBits: string[] = [];
  if (result.dataAsOf) timeBits.push(`数据截止：${result.dataAsOf} 收盘`);
  if (result.generatedAt) timeBits.push(`生成时间：${formatDateTime(result.generatedAt)}`);
  if (timeBits.length > 0) push(`> ${timeBits.join('｜')}`);
  // 记忆反思闭环：较上次分析的评分/评级演化（可选）
  if (s.vs_previous) {
    const v = s.vs_previous;
    const delta = v.score_delta;
    const arrow = delta > 0 ? '▲ +' : delta < 0 ? '▼ ' : '＝ ';
    push(`> 较上次分析（${v.previous_date}）：**${arrow}${Math.round(delta * 100) / 100} 分**`);
    if (v.rating_changed) push(`> 评级演化：${v.previous_rating} → ${s.rating}`);
  }
  if (s.valuation?.currentPrice)
    push(
      `> 现价：¥${s.valuation.currentPrice}｜PE：${s.valuation.pe ?? '—'}｜PB：${s.valuation.pb ?? '—'}`,
    );
  push('');
  push('## 核心摘要');
  push(s.core_summary);
  push('');

  if (s.score_detail) {
    push('## 五维评分');
    push('| 维度 | 得分 |');
    push('| --- | --- |');
    push(`| 盈利质量 | ${s.score_detail.profit_quality} |`);
    push(`| 成长性 | ${s.score_detail.growth} |`);
    push(`| 估值性价比 | ${s.score_detail.valuation} |`);
    push(`| 行业景气度 | ${s.score_detail.industry_boom} |`);
    push(`| 风险水平 | ${s.score_detail.risk_deduction} |`);
    push('');
  }

  if ((s.strengths ?? []).length > 0) {
    push('## 核心优势');
    s.strengths.forEach((x) => push(`- ${x}`));
    push('');
  }

  if ((s.expert_opinions ?? []).length > 0) {
    push('## 专家观点');
    for (const o of s.expert_opinions) {
      const sentiment =
        o.overallSentiment === 'bullish'
          ? '看多'
          : o.overallSentiment === 'bearish'
            ? '看空'
            : '中性';
      push(`### ${o.expert}：${sentiment}（置信度 ${o.confidence}）`);
      for (const a of o.arguments) {
        push(`- [${a.type === 'support' ? '支持' : '反对'}] ${a.text}`);
      }
      push('');
    }
  }

  if ((s.controversy_points ?? []).length > 0) {
    push('## 争议焦点');
    for (const c of s.controversy_points) {
      push(`- **${c.topic}**（置信度 ${c.confidence}）`);
      push(`  - 看多：${c.bullishView}`);
      push(`  - 看空：${c.bearishView}`);
      push(`  - 仲裁：${c.arbitration}`);
    }
    push('');
  }

  if ((s.risk_list ?? []).length > 0) {
    push('## 风险清单');
    s.risk_list.forEach((x) => push(`- ${x}`));
    push('');
  }

  if (s.scenarios && s.scenarios.length > 0) {
    push('## 情景推演');
    for (const sc of s.scenarios) {
      push(
        // probability 的契约是 0-1（server/src/types.ts:152），页面上 ScenarioSection 也是 ×100 展示；
        // 此处此前直接拼小数，导出文件里「乐观 35%」会写成「概率 0.35%」
        `- **${sc.name}（概率 ${(sc.probability * 100).toFixed(0)}%）**：目标区间 ${sc.targetPriceRange.low} ~ ${sc.targetPriceRange.high}`,
      );
      for (const k of sc.keyAssumptions) push(`  - 假设：${k}`);
      for (const p of sc.preconditions) push(`  - 触发：${p}`);
    }
    push('');
  }

  if (s.strategyList && s.strategyList.length > 0) {
    push('## 量化策略');
    for (const st of s.strategyList) {
      push(
        `- **${st.strategyType}**：夏普 ${st.sharpeRatio}｜回撤 ${st.maxDrawdown}%｜胜率 ${st.winRate}%｜累计收益 ${st.totalReturn}%`,
      );
      if (st.fatalWeakness) push(`  - 致命弱点：${st.fatalWeakness}`);
      if (st.backtestWarning) push(`  - 回测警示：${st.backtestWarning}`);
    }
    push('');
  }

  if ((s.follow_up_indicators ?? []).length > 0) {
    push('## 后续跟踪指标');
    s.follow_up_indicators.forEach((x) => push(`- [ ] ${x}`));
    push('');
  }

  // 研究局限性：与页面「研究局限性」区块同源（同一个 limitation_explain 字段）。
  // 后端在专家降级（未配置 LLM / 排队超时 / 调用失败）时会在这里如实披露
  // "哪些结论出自本地规则引擎"；导出文件脱离系统后，这条披露是唯一能判断
  // 结论可信度来源的依据，因此必须随文件导出，不能被前端截断。
  if (result.limitation_explain) {
    push('## 研究局限性');
    push(result.limitation_explain);
    push('');
  }

  push('---');
  push('> 本报告由多专家投研系统自动生成，基于公开数据模拟分析，不构成投资建议。');
  return lines.join('\n');
}

/** 触发浏览器下载（Blob + a[download]） */
export function downloadMarkdown(filename: string, content: string): void {
  const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatNum(value: number | null | undefined, digits?: number): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return digits !== undefined ? value.toFixed(digits) : String(value);
}

/** 按 CJK 视觉宽度预算收敛文档标题，防止超长名称撑爆标签页或打印页眉 */
function fitTitleToEmBudget(title: string, maxEm = 36): string {
  if (measureCjkVisualWidth(title) <= maxEm) return title;
  const suffix = '…';
  const suffixEm = measureCjkVisualWidth(suffix);
  let out = '';
  for (const ch of title) {
    const next = out + ch;
    if (measureCjkVisualWidth(next) + suffixEm > maxEm) break;
    out = next;
  }
  return out + suffix;
}

const SCORE_DIMENSIONS = [
  { key: 'profit_quality' as const, label: '盈利质量' },
  { key: 'growth' as const, label: '成长性' },
  { key: 'valuation' as const, label: '估值性价比' },
  { key: 'industry_boom' as const, label: '行业景气度' },
  { key: 'risk_deduction' as const, label: '风险水平' },
];

function renderScoreBarsSvg(
  detail: NonNullable<AnalysisResult['stock_pool'][0]['score_detail']>,
): string {
  const rows = SCORE_DIMENSIONS.map((dim) => {
    const raw = detail[dim.key];
    const score =
      typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, Math.min(20, raw)) : 0;
    return { label: dim.label, score };
  });
  const summary = rows.map((r) => `${r.label} ${r.score}/20`).join('，');
  const bars = rows
    .map((r, i) => {
      const y = 12 + i * 26;
      const barWidth = Math.round((r.score / 20) * 240);
      return [
        `<text x="0" y="${y + 13}" fill="var(--text-secondary)" font-size="12">${escapeHtml(r.label)}</text>`,
        `<rect x="92" y="${y + 2}" width="240" height="12" rx="6" fill="var(--border-default)" />`,
        `<rect x="92" y="${y + 2}" width="${barWidth}" height="12" rx="6" fill="var(--accent)" />`,
        `<text x="344" y="${y + 13}" fill="var(--text-primary)" font-size="12" font-weight="600">${r.score}/20</text>`,
      ].join('');
    })
    .join('');

  return `<svg class="score-svg" viewBox="0 0 400 150" role="img" aria-label="${escapeHtml(`五维评分柱状图：${summary}`)}" preserveAspectRatio="xMinYMid meet"><title>五维评分柱状图</title>${bars}</svg>`;
}

const REPORT_HTML_STYLE = `
:root {
  --bg-primary: #0a0c10;
  --bg-card: #141920;
  --border-default: #232b37;
  --text-primary: #e9edf3;
  --text-secondary: #9ba6b4;
  --text-muted: #7c8899;
  --accent: #4c8dff;
  --color-positive: #f7616b;
  --color-negative: #1fae6e;
  --color-warning: #e6a23c;
}
@media print {
  :root {
    --bg-primary: #fff;
    --bg-card: #fff;
    --border-default: #ddd;
    --text-primary: #111;
    --text-secondary: #333;
    --text-muted: #555;
    --accent: #1a4fa0;
    --color-positive: #b3261e;
    --color-negative: #0f7a4d;
    --color-warning: #9a5b00;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 24px 16px 48px;
  background: var(--bg-primary);
  color: var(--text-primary);
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'PingFang SC', 'Microsoft YaHei', sans-serif;
  line-height: 1.6;
}
.report-shell { max-width: 880px; margin: 0 auto; }
header, section, footer {
  background: var(--bg-card);
  border: 1px solid var(--border-default);
  border-radius: 12px;
  padding: 18px 20px;
  margin-bottom: 16px;
}
h1 { margin: 0 0 8px; font-size: 22px; }
h2 { margin: 0 0 12px; font-size: 16px; color: var(--accent); }
h3 { margin: 12px 0 6px; font-size: 14px; }
.meta { color: var(--text-secondary); font-size: 13px; margin: 4px 0; }
.score-svg { width: 100%; max-width: 440px; height: auto; display: block; margin-bottom: 12px; }
table { width: 100%; border-collapse: collapse; font-size: 13px; }
th, td { padding: 8px 10px; border-bottom: 1px solid var(--border-default); text-align: left; }
th { color: var(--text-muted); font-weight: 500; }
ul { margin: 6px 0; padding-left: 20px; }
li { margin-bottom: 4px; color: var(--text-secondary); }
footer { color: var(--text-muted); font-size: 12px; }
`.trim();

/**
 * 生成单文件离线可读、无障碍完备的 HTML 研究报告。
 * 零远程资源（无 http(s):// / // 外链资产），自带深色屏幕与浅色打印样式。
 */
export function generateReportHtml(result: AnalysisResult): string {
  const s = result.stock_pool[0];
  if (!s) return '';

  const rawTitle = `${s.stock_name}（${s.stock_code}）研究报告`;
  const title = fitTitleToEmBudget(rawTitle);
  const metaParts = [
    `行业：${s.industry}`,
    `综合评分：${formatNum(s.total_score)}`,
    `评级：${s.rating}`,
  ];
  const timeParts: string[] = [];
  if (result.dataAsOf) timeParts.push(`数据截止：${result.dataAsOf} 收盘`);
  if (result.generatedAt) timeParts.push(`生成时间：${formatDateTime(result.generatedAt)}`);
  if (s.valuation?.currentPrice) {
    timeParts.push(
      `现价：¥${formatNum(s.valuation.currentPrice)}｜PE：${formatNum(s.valuation.pe)}｜PB：${formatNum(s.valuation.pb)}`,
    );
  }

  const sections: string[] = [];

  sections.push(
    `<section aria-labelledby="sec-summary"><h2 id="sec-summary">核心摘要</h2><p>${escapeHtml(s.core_summary)}</p></section>`,
  );

  if (s.score_detail) {
    const scoreRows = SCORE_DIMENSIONS.map(
      (dim) =>
        `<tr><td>${escapeHtml(dim.label)}</td><td>${formatNum(s.score_detail[dim.key])}</td></tr>`,
    ).join('');
    sections.push(
      `<section aria-labelledby="sec-score"><h2 id="sec-score">五维评分</h2>${renderScoreBarsSvg(s.score_detail)}<table><thead><tr><th>维度</th><th>得分</th></tr></thead><tbody>${scoreRows}</tbody></table></section>`,
    );
  }

  if ((s.strengths ?? []).length > 0) {
    const items = s.strengths.map((x) => `<li>${escapeHtml(x)}</li>`).join('');
    sections.push(
      `<section aria-labelledby="sec-strengths"><h2 id="sec-strengths">核心优势</h2><ul>${items}</ul></section>`,
    );
  }

  if ((s.expert_opinions ?? []).length > 0) {
    const blocks = s.expert_opinions
      .map((o) => {
        const sentiment =
          o.overallSentiment === 'bullish'
            ? '看多'
            : o.overallSentiment === 'bearish'
              ? '看空'
              : '中性';
        const args = o.arguments
          .map((a) => `<li>[${a.type === 'support' ? '支持' : '反对'}] ${escapeHtml(a.text)}</li>`)
          .join('');
        return `<h3>${escapeHtml(o.expert)}：${sentiment}（置信度 ${formatNum(o.confidence)}）</h3><ul>${args}</ul>`;
      })
      .join('');
    sections.push(
      `<section aria-labelledby="sec-experts"><h2 id="sec-experts">专家观点</h2>${blocks}</section>`,
    );
  }

  if ((s.controversy_points ?? []).length > 0) {
    const items = s.controversy_points
      .map(
        (c) =>
          `<li><strong>${escapeHtml(c.topic)}</strong>（置信度 ${formatNum(c.confidence)}）<ul><li>看多：${escapeHtml(c.bullishView)}</li><li>看空：${escapeHtml(c.bearishView)}</li><li>仲裁：${escapeHtml(c.arbitration)}</li></ul></li>`,
      )
      .join('');
    sections.push(
      `<section aria-labelledby="sec-controversy"><h2 id="sec-controversy">争议焦点</h2><ul>${items}</ul></section>`,
    );
  }

  if ((s.risk_list ?? []).length > 0) {
    const items = s.risk_list.map((x) => `<li>${escapeHtml(x)}</li>`).join('');
    sections.push(
      `<section aria-labelledby="sec-risks"><h2 id="sec-risks">风险清单</h2><ul>${items}</ul></section>`,
    );
  }

  if (s.scenarios && s.scenarios.length > 0) {
    const items = s.scenarios
      .map((sc) => {
        const prob = Number.isFinite(sc.probability)
          ? `${(sc.probability * 100).toFixed(0)}%`
          : '—';
        const sub = [
          ...sc.keyAssumptions.map((k) => `<li>假设：${escapeHtml(k)}</li>`),
          ...sc.preconditions.map((p) => `<li>触发：${escapeHtml(p)}</li>`),
        ].join('');
        return `<li><strong>${escapeHtml(sc.name)}（概率 ${prob}）</strong>：目标区间 ${formatNum(sc.targetPriceRange.low)} ~ ${formatNum(sc.targetPriceRange.high)}${sub ? `<ul>${sub}</ul>` : ''}</li>`;
      })
      .join('');
    sections.push(
      `<section aria-labelledby="sec-scenarios"><h2 id="sec-scenarios">情景推演</h2><ul>${items}</ul></section>`,
    );
  }

  if (s.strategyList && s.strategyList.length > 0) {
    const items = s.strategyList
      .map((st) => {
        const notes: string[] = [];
        if (st.fatalWeakness) notes.push(`<li>致命弱点：${escapeHtml(st.fatalWeakness)}</li>`);
        if (st.backtestWarning) notes.push(`<li>回测警示：${escapeHtml(st.backtestWarning)}</li>`);
        return `<li><strong>${escapeHtml(st.strategyType)}</strong>：夏普 ${formatNum(st.sharpeRatio)}｜回撤 ${formatNum(st.maxDrawdown)}%｜胜率 ${formatNum(st.winRate)}%｜累计收益 ${formatNum(st.totalReturn)}%${notes.length > 0 ? `<ul>${notes.join('')}</ul>` : ''}</li>`;
      })
      .join('');
    sections.push(
      `<section aria-labelledby="sec-strategy"><h2 id="sec-strategy">量化策略</h2><ul>${items}</ul></section>`,
    );
  }

  if ((s.follow_up_indicators ?? []).length > 0) {
    const items = s.follow_up_indicators.map((x) => `<li>${escapeHtml(x)}</li>`).join('');
    sections.push(
      `<section aria-labelledby="sec-followup"><h2 id="sec-followup">后续跟踪指标</h2><ul>${items}</ul></section>`,
    );
  }

  if (result.limitation_explain) {
    sections.push(
      `<section aria-labelledby="sec-limitation"><h2 id="sec-limitation">研究局限性</h2><p>${escapeHtml(result.limitation_explain)}</p></section>`,
    );
  }

  const prevLines: string[] = [];
  if (s.vs_previous) {
    const v = s.vs_previous;
    const delta = v.score_delta;
    const arrow = delta > 0 ? '▲ +' : delta < 0 ? '▼ ' : '＝ ';
    prevLines.push(
      `<p class="meta">较上次分析（${escapeHtml(v.previous_date)}）：${arrow}${Math.round(delta * 100) / 100} 分${v.rating_changed ? `｜评级演化：${escapeHtml(v.previous_rating)} → ${escapeHtml(s.rating)}` : ''}</p>`,
    );
  }

  return [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '  <meta charset="UTF-8" />',
    '  <meta name="viewport" content="width=device-width, initial-scale=1.0" />',
    `  <title>${escapeHtml(title)}</title>`,
    `  <style>${REPORT_HTML_STYLE}</style>`,
    '</head>',
    '<body>',
    '  <div class="report-shell">',
    '    <header>',
    `      <h1>${escapeHtml(rawTitle)}</h1>`,
    `      <p class="meta">${escapeHtml(metaParts.join('｜'))}</p>`,
    ...(timeParts.length > 0
      ? [`      <p class="meta">${escapeHtml(timeParts.join('｜'))}</p>`]
      : []),
    ...prevLines.map((line) => `      ${line}`),
    '    </header>',
    `    <main>${sections.join('')}</main>`,
    '    <footer>本报告由多专家投研系统自动生成，基于公开数据模拟分析，不构成投资建议。</footer>',
    '  </div>',
    '</body>',
    '</html>',
  ].join('\n');
}

export interface VerifiedHtmlExportResult {
  html: string;
  findings: ReportLintFinding[];
  blocked: boolean;
}

/** 生成离线 HTML 报告并经过同构 lint 门禁校验 */
export function exportVerifiedReportHtml(
  result: AnalysisResult,
  options: {
    strictErrors?: boolean;
    strictAll?: boolean;
    lintOptions?: LintExportedHtmlOptions;
  } = {},
): VerifiedHtmlExportResult {
  const html = generateReportHtml(result);
  if (!html) {
    return { html: '', findings: [], blocked: true };
  }
  const findings = lintExportedHtml(html, options.lintOptions);
  const blocked = shouldBlockExport(
    findings,
    options.strictErrors ?? true,
    options.strictAll ?? false,
  );
  return { html, findings, blocked };
}
