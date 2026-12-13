/**
 * Webhook SSRF 防线（默认失败关闭）
 * ----------------------------------------------------------------------------
 * 自选股预警 webhook 的 URL 可被设置页持久化，随后由服务端在无人值守的巡检中
 * 反复请求——若只校验协议，攻击者（或误配）可把它指向 169.254.169.254 元数据
 * 服务、内网管理端口等，形成持久化盲 SSRF。
 *
 * 防线口径：
 *  - 仅 http/https；localhost / .internal 直接拒绝；
 *  - 目标是 IP 字面量时直接判定；域名则解析全部地址逐一判定（任一私网即拒绝）；
 *  - 解析失败、空结果、无法识别的地址形态一律拒绝（fail-closed）；
 *  - 私网判定覆盖 loopback、RFC1918、link-local、CGNAT、组播/保留段、IPv6 ULA、
 *    IPv4-mapped IPv6 等。
 *
 * 残余风险（如实说明）：域名在「校验时解析」与「fetch 实际连接」之间理论上存在
 * DNS rebinding TOCTOU 窗口；配合调用方的 redirect:'manual'（不跟随重定向）与
 * 不读回响应体的盲推送语义，实际可利用面已被压缩。若未来需要彻底钉扎，应在
 * HTTP 客户端层做「解析即连接」的 lookup 固定。
 */
import { isIP } from 'node:net';
import { lookup } from 'node:dns/promises';

export type LookupAllFn = (
  hostname: string,
  options: { all: true },
) => Promise<{ address: string }[]>;

/** 默认 DNS 解析（包装一层保持 LookupAllFn 签名，避免类型逃逸断言） */
const defaultLookup: LookupAllFn = (hostname, options) => lookup(hostname, options);

/** IPv4 私网/保留段判定（畸形输入按私网处理，fail-closed） */
function isPrivateIPv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255))
    return true;
  const [a, b] = parts;
  return (
    a === 0 || // 0.0.0.0/8 未指定
    a === 10 || // RFC1918
    a === 127 || // loopback
    (a === 100 && b >= 64 && b <= 127) || // CGNAT 100.64.0.0/10
    (a === 169 && b === 254) || // link-local（含云元数据 169.254.169.254）
    (a === 172 && b >= 16 && b <= 31) || // RFC1918
    (a === 192 && b === 168) || // RFC1918
    (a === 192 && b === 0) || // 192.0.0.0/24 与 192.0.2.0/24 保留/文档段
    (a === 198 && (b === 18 || b === 19 || b === 51)) || // 基准测试/文档段
    (a === 203 && b === 0) || // 203.0.113.0/24 文档段
    a >= 224 // 组播 / 保留 / 广播
  );
}

/** 统一 IP 判定：无法识别的形态一律视为私网（fail-closed） */
export function isPrivateIpAddress(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) return isPrivateIPv4(ip);
  if (version === 6) {
    const lower = ip.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    // IPv4-mapped（::ffff:a.b.c.d）按内层 IPv4 递归判定；十六进制映射形式直接拒绝
    const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateIPv4(mapped[1]);
    if (/^::ffff:[0-9a-f]{1,4}:[0-9a-f]{1,4}$/.test(lower)) return true;
    return (
      lower.startsWith('fc') || // fc00::/7 ULA（fc/fd）
      lower.startsWith('fd') ||
      /^fe[89ab]/.test(lower) || // fe80::/10 link-local
      lower.startsWith('ff') // ff00::/8 组播
    );
  }
  return true;
}

/**
 * 校验 webhook URL 指向公网 http/https 地址；不通过则 throw（中文原因）。
 * lookupFn 可注入，便于测试替换 DNS。
 */
export async function assertPublicHttpUrl(
  raw: string,
  lookupFn: LookupAllFn = defaultLookup,
): Promise<void> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('webhook URL 非法');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('webhook 仅允许 http/https');
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (!hostname) throw new Error('webhook URL 缺少主机名');
  const lowered = hostname.toLowerCase();
  if (lowered === 'localhost' || lowered.endsWith('.localhost') || lowered.endsWith('.internal')) {
    throw new Error('webhook 目标为本地/内部主机，已按 SSRF 防线拒绝');
  }
  if (isIP(hostname)) {
    if (isPrivateIpAddress(hostname)) {
      throw new Error('webhook 目标为私网/保留地址，已按 SSRF 防线拒绝');
    }
    return;
  }
  let addresses: { address: string }[];
  try {
    addresses = await lookupFn(hostname, { all: true });
  } catch (err) {
    throw new Error('webhook 域名解析失败，按失败关闭拒绝', { cause: err });
  }
  if (!addresses || addresses.length === 0) {
    throw new Error('webhook 域名无解析结果，按失败关闭拒绝');
  }
  for (const { address } of addresses) {
    if (isPrivateIpAddress(address)) {
      throw new Error('webhook 域名解析到私网/保留地址，已按 SSRF 防线拒绝');
    }
  }
}
