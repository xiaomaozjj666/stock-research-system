/**
 * 剪贴板写入（优先 Clipboard API，降级 execCommand('copy')）。
 * ----------------------------------------------------------------------------
 * 局域网 HTTP 部署（非安全上下文）或部分受限 WebView 下 `navigator.clipboard`
 * 不可用或抛 NotAllowedError；降级到离屏 readonly textarea + execCommand('copy')
 * 可让复制按钮在这类环境依然生效。
 */
export async function copyText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 权限拒绝或非安全上下文，继续走 execCommand 兜底
    }
  }

  if (typeof document === 'undefined' || !document.body) return false;

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.top = '-9999px';
  textarea.style.left = '-9999px';
  textarea.style.opacity = '0';

  const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  document.body.appendChild(textarea);
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return typeof document.execCommand === 'function' && document.execCommand('copy');
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
    prevFocus?.focus({ preventScroll: true });
  }
}
