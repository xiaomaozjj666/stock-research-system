// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { copyText } from '../clipboard';
import { isImeComposing } from '../ime';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('isImeComposing 中文/CJK 输入法组字态守卫', () => {
  it('普通回车事件返回 false', () => {
    expect(isImeComposing({ isComposing: false, keyCode: 13 })).toBe(false);
    expect(isImeComposing({ nativeEvent: { isComposing: false, keyCode: 13 } })).toBe(false);
  });

  it('DOM 原生事件 isComposing=true 返回 true', () => {
    expect(isImeComposing({ isComposing: true, keyCode: 13 })).toBe(true);
  });

  it('React SyntheticEvent nativeEvent.isComposing=true 返回 true', () => {
    expect(isImeComposing({ nativeEvent: { isComposing: true, keyCode: 13 } })).toBe(true);
  });

  it('WebView/兼容路径 keyCode === 229 返回 true', () => {
    expect(isImeComposing({ keyCode: 229 })).toBe(true);
    expect(isImeComposing({ nativeEvent: { isComposing: false, keyCode: 229 } })).toBe(true);
  });
});

describe('copyText 剪贴板写入与降级', () => {
  it('navigator.clipboard 可用时优先调用 writeText', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const ok = await copyText('贵州茅台分析结论');
    expect(ok).toBe(true);
    expect(writeText).toHaveBeenCalledWith('贵州茅台分析结论');
  });

  it('navigator.clipboard 缺失或被拒时自动降级 execCommand("copy") 并清理临时节点', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('NotAllowedError'));
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const execCommand = vi.fn().mockReturnValue(true);
    Object.defineProperty(document, 'execCommand', {
      value: execCommand,
      configurable: true,
    });

    const beforeCount = document.body.querySelectorAll('textarea').length;
    const ok = await copyText('降级复制内容');
    expect(ok).toBe(true);
    expect(execCommand).toHaveBeenCalledWith('copy');
    // 临时离屏 textarea 必须已从 DOM 清除
    expect(document.body.querySelectorAll('textarea').length).toBe(beforeCount);
  });

  it('两种方式均不可用时返回 false 而不抛异常', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      value: undefined,
      configurable: true,
    });
    Object.defineProperty(document, 'execCommand', {
      value: vi.fn().mockReturnValue(false),
      configurable: true,
    });

    await expect(copyText('无法复制')).resolves.toBe(false);
  });
});
