#!/usr/bin/env node
/**
 * 依赖安全审计（带已知未修复 advisory 的显式豁免）
 * ----------------------------------------------------------------------------
 * CI 门禁用 `npm audit --audit-level=high`，只要出现 high/critical 就红。
 * 但上游偶尔会披露「所有版本均受影响、尚无修复」的 advisory——这时
 * `npm audit fix` 只能靠降级绕过，而降级 vite/vitest 这类核心 dev 依赖
 * 会引入更严重的回归。
 *
 * 本脚本在 npm audit 之上加一层**显式豁免名单**：只放行那些在 ALLOW_LIST
 * 里登记、且附带理由的 advisory；其它任何 high/critical 照样让 CI 红。
 * 豁免不是沉默——脚本会把豁免项打印出来，让 PR 评审能看到「这次放行了谁、为什么」。
 *
 * 判定口径：一个漏洞只有当它的整个 via 链最终都指向 ALLOW_LIST 里的
 * advisory 时才算「已豁免」；链上只要出现一个未登记的 advisory id 就失败。
 */
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * 当前豁免项。每一项必须给理由，且理由要能回答「为什么可以放行」。
 * 删除条件：上游发布修复后，删掉对应条目即可恢复严格门禁。
 * 当前保持为空（历史 picomatch 豁免 1247710 已随依赖升级归零）。
 */
const ALLOW_LIST = {};

const ALLOWED_IDS = new Set(Object.keys(ALLOW_LIST).map(Number));

/** 参与 CI 拦截的严重度（与原 npm audit --audit-level=high 对齐）。 */
const BLOCKING_SEVERITIES = new Set(['high', 'critical']);

const AUDIT_ARGS = ['audit', '--json', '--audit-level=high'];
const MAX_TRANSIENT_RETRIES = 2;
const TRANSIENT_ERROR_CODE_RE =
  /^(E5\d\d|E429|ETIMEDOUT|ECONNRESET|EAI_AGAIN|ENOTFOUND|FETCH_ERROR)$/i;

function isValidAuditReport(report) {
  return Boolean(
    report &&
    typeof report === 'object' &&
    !Array.isArray(report) &&
    report.vulnerabilities &&
    typeof report.vulnerabilities === 'object' &&
    !Array.isArray(report.vulnerabilities) &&
    report.metadata &&
    typeof report.metadata === 'object',
  );
}

function isTransientAuditError(report) {
  const code = typeof report?.error?.code === 'string' ? report.error.code.trim() : '';
  return TRANSIENT_ERROR_CODE_RE.test(code);
}

function formatDiagnostic(report, stderr) {
  const parts = [];
  if (report && typeof report === 'object' && !Array.isArray(report)) {
    if (report.error && typeof report.error === 'object') {
      const { code, summary, detail } = report.error;
      const errBits = [
        code && `code=${code}`,
        summary && `summary=${summary}`,
        detail && `detail=${detail}`,
      ]
        .filter(Boolean)
        .join(' | ');
      if (errBits) parts.push(`error={${errBits.slice(0, 400)}}`);
    } else {
      parts.push(`keys=[${Object.keys(report).slice(0, 12).join(', ')}]`);
    }
  } else {
    parts.push(`type=${Array.isArray(report) ? 'array' : typeof report}`);
  }
  const cleanStderr = typeof stderr === 'string' ? stderr.trim() : '';
  if (cleanStderr) {
    parts.push(`stderr=${cleanStderr.slice(0, 400).replace(/\s+/g, ' ')}`);
  }
  return parts.join('; ');
}

function invokeNpmAudit() {
  // npm 11.x 在 `npm run` 中会把根 .npmrc 的 `allow-scripts=...` 导出为环境变量
  // `npm_config_allow_scripts`；嵌套调用 `npm audit` 时 npm 会把该环境变量视为 CLI/env
  // 注入并报 EALLOWSCRIPTS（"--allow-scripts is not allowed in project-scoped installs"）。
  // 剔除该透传环境变量后，子进程仍会直接读取根 .npmrc，不受影响。
  const childEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^npm_config_allow[-_]scripts$/i.test(key)),
  );
  const execOpts = {
    encoding: 'utf-8',
    env: childEnv,
    // npm audit 有 high/critical 时退出码非 0，但我们要自己判定，所以捕获输出
    stdio: ['ignore', 'pipe', 'pipe'],
  };
  const npmExecPath = process.env.npm_execpath;
  const run = () => {
    if (npmExecPath && /\.(?:c|m)?js$/i.test(npmExecPath)) {
      return execFileSync(process.execPath, [npmExecPath, ...AUDIT_ARGS], execOpts);
    }
    return execFileSync('npm', AUDIT_ARGS, {
      ...execOpts,
      // 仅 Windows 直接找 npm.cmd 时才需要 shell，Linux 上直调避免 DEP0190 与多余 shell 层
      shell: process.platform === 'win32',
    });
  };
  try {
    const out = run();
    return { report: JSON.parse(out), stderr: '' };
  } catch (err) {
    const stderr = typeof err.stderr === 'string' ? err.stderr : '';
    // 非 0 退出时 stdout 仍可能有 JSON（npm 把报告写 stdout）
    if (err.stdout) {
      try {
        return { report: JSON.parse(err.stdout), stderr };
      } catch {
        /* fallthrough */
      }
    }
    throw new Error(
      `npm audit 执行失败：${err.message}${stderr ? ` (${stderr.trim().slice(0, 300)})` : ''}`,
      {
        cause: err,
      },
    );
  }
}

async function runAudit() {
  let lastResult = null;
  for (let attempt = 0; attempt <= MAX_TRANSIENT_RETRIES; attempt++) {
    lastResult = invokeNpmAudit();
    if (isValidAuditReport(lastResult.report)) {
      return lastResult;
    }
    if (!isTransientAuditError(lastResult.report) || attempt === MAX_TRANSIENT_RETRIES) {
      return lastResult;
    }
    const waitMs = 1500 * (attempt + 1);
    console.warn(
      `[check-audit] npm audit 遇到瞬时上游错误（${lastResult.report?.error?.code ?? 'unknown'}），${waitMs}ms 后重试 (${attempt + 1}/${MAX_TRANSIENT_RETRIES})…`,
    );
    await delay(waitMs);
  }
  return lastResult;
}

/**
 * 递归判断某个包的漏洞是否「整条 via 链都指向豁免 advisory」。
 * via 数组里：数字 = advisory id，字符串 = 上游包名（继续追）。
 */
function isFullyAllowListed(name, vulns, visiting) {
  const vuln = vulns[name];
  if (!vuln) return true; // 不在审计结果里
  if (visiting.has(name)) return true; // 防环
  visiting.add(name);

  for (const via of vuln.via ?? []) {
    if (typeof via === 'number') {
      // 旧版 npm / 部分 registry 以裸 advisory id 给出
      if (!ALLOWED_IDS.has(via)) return false;
    } else if (typeof via === 'string') {
      // 上游包名：继续沿链追
      if (!isFullyAllowListed(via, vulns, visiting)) return false;
    } else if (via !== null && typeof via === 'object') {
      // 直达 advisory 在 npm 的 JSON 里是对象，id 在 source（兜底 id）。
      // 这里必须显式取 id 比对：早期实现漏掉对象形态会让**任何**未登记的
      // 直达高危 advisory 被静默豁免，豁免名单形同虚设（2026-11-18 实证）。
      const id = Number(via.source ?? via.id);
      if (!Number.isInteger(id) || !ALLOWED_IDS.has(id)) return false;
    } else {
      return false; // 无法识别的 via 形态：失败关闭
    }
  }
  return true;
}

async function main() {
  const { report, stderr } = await runAudit();
  // fail-closed：报告结构异常（registry 错误响应被解析成 JSON、旧版 npm 输出缺字段等）
  // 不得被解释为「零漏洞」。正常 npm audit 输出一定含 vulnerabilities 与 metadata 对象。
  if (!isValidAuditReport(report)) {
    const diag = formatDiagnostic(report, stderr);
    console.error(
      `[check-audit] npm audit 返回结构异常（缺 vulnerabilities/metadata），按门禁失败处理而非静默放行${diag ? `：${diag}` : ''}`,
    );
    process.exit(1);
  }
  const vulns = report.vulnerabilities;
  // 门禁口径与原 npm audit --audit-level=high 一致：只拦 high/critical；
  // moderate/low 不参与拦截（也不打印），避免比既有契约更严格而误红。
  const names = Object.keys(vulns).filter((name) => BLOCKING_SEVERITIES.has(vulns[name]?.severity));

  const blocked = [];
  const allowed = [];

  for (const name of names) {
    if (isFullyAllowListed(name, vulns, new Set())) {
      allowed.push(name);
    } else {
      blocked.push(name);
    }
  }

  if (blocked.length > 0) {
    console.error('[check-audit] 存在未豁免的 high/critical 漏洞：');
    for (const name of blocked) {
      const v = vulns[name];
      const sources = (v.via ?? [])
        .map((x) => (typeof x === 'object' ? x.url || x.title : x))
        .filter(Boolean);
      console.error(`  · ${name} (${v.severity}) via: ${sources.join(', ')}`);
    }
    console.error('\n请修复或在 scripts/check-audit.mjs 的 ALLOW_LIST 中登记并说明理由。');
    process.exit(1);
  }

  if (allowed.length > 0) {
    console.warn('[check-audit] ⚠ 以下漏洞已按 ALLOW_LIST 豁免（需持续关注上游修复）：');
    for (const name of allowed) {
      const v = vulns[name];
      console.warn(`  · ${name} (${v.severity})`);
    }
    for (const id of ALLOWED_IDS) {
      console.warn(`    豁免理由（advisory ${id}）：${ALLOW_LIST[id]}`);
    }
  } else {
    console.log('[check-audit] 无 high/critical 漏洞');
  }
  process.exit(0);
}

await main();
