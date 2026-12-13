import { describe, it, expect } from 'vitest';
import { assertPublicHttpUrl, isPrivateIpAddress } from '../ssrfGuard.js';

describe('ssrfGuard IP 判定', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '192.168.1.1',
    '172.16.0.1',
    '172.31.255.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
  ])('私网/保留 IPv4 %s 被拒绝', (ip) => {
    expect(isPrivateIpAddress(ip)).toBe(true);
  });

  it.each(['1.1.1.1', '93.184.216.34', '8.8.8.8', '172.32.0.1'])('公网 IPv4 %s 放行', (ip) => {
    expect(isPrivateIpAddress(ip)).toBe(false);
  });

  it.each(['::1', '::', 'fd00::1', 'fc00::1', 'fe80::1', 'ff02::1', '::ffff:127.0.0.1'])(
    '私网/特殊 IPv6 %s 被拒绝',
    (ip) => {
      expect(isPrivateIpAddress(ip)).toBe(true);
    },
  );

  it('无法识别的输入按失败关闭拒绝', () => {
    expect(isPrivateIpAddress('not-an-ip')).toBe(true);
    expect(isPrivateIpAddress('999.1.1.1')).toBe(true);
  });
});

describe('assertPublicHttpUrl', () => {
  it.each([
    'http://127.0.0.1/hook',
    'http://192.168.1.10:9000/hook',
    'http://169.254.169.254/latest/meta-data',
    'http://[::1]/hook',
    'http://localhost/hook',
    'http://service.internal/hook',
  ])('内网目标 %s 直接拒绝（不触发 DNS）', async (url) => {
    await expect(
      assertPublicHttpUrl(url, async () => {
        throw new Error('不应触发 DNS');
      }),
    ).rejects.toThrow();
  });

  it('公网 IP 字面量直接放行（不触发 DNS）', async () => {
    await expect(
      assertPublicHttpUrl('https://1.1.1.1/hook', async () => {
        throw new Error('不应触发 DNS');
      }),
    ).resolves.toBeUndefined();
  });

  it('域名解析到私网地址被拒绝', async () => {
    await expect(
      assertPublicHttpUrl('https://evil.example.com/hook', async () => [{ address: '127.0.0.1' }]),
    ).rejects.toThrow('私网');
  });

  it('域名多地址中任一私网即拒绝', async () => {
    await expect(
      assertPublicHttpUrl('https://evil.example.com/hook', async () => [
        { address: '93.184.216.34' },
        { address: '10.0.0.8' },
      ]),
    ).rejects.toThrow('私网');
  });

  it('域名解析公网地址放行', async () => {
    await expect(
      assertPublicHttpUrl('https://hooks.example.com/hook', async () => [
        { address: '93.184.216.34' },
      ]),
    ).resolves.toBeUndefined();
  });

  it('解析失败 / 空结果按失败关闭拒绝', async () => {
    await expect(
      assertPublicHttpUrl('https://down.example.com/hook', async () => {
        throw new Error('ENOTFOUND');
      }),
    ).rejects.toThrow('失败关闭');
    await expect(
      assertPublicHttpUrl('https://empty.example.com/hook', async () => []),
    ).rejects.toThrow('失败关闭');
  });

  it('非 http/https 协议与畸形 URL 拒绝', async () => {
    await expect(assertPublicHttpUrl('file:///etc/passwd')).rejects.toThrow('http/https');
    await expect(assertPublicHttpUrl('not-a-url')).rejects.toThrow('非法');
  });
});
