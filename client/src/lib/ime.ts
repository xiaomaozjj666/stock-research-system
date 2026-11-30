/**
 * 中文 / CJK 输入法（IME）组字态判定。
 * ----------------------------------------------------------------------------
 * 中文拼音、日文假名等输入法在选词回车确认时也会触发 `keydown(Enter)`，
 * 若不先判断组字态，会把半截拼音直接提交/发送。
 * 同时检查 `isComposing` 与传统 `keyCode === 229`（部分 WebView / 旧浏览器
 * 在 compositionend 与 keydown 时序边界上仍只置 keyCode=229）。
 */
interface ComposingLikeEvent {
  isComposing?: boolean;
  keyCode?: number;
  nativeEvent?: {
    isComposing?: boolean;
    keyCode?: number;
  };
}

export function isImeComposing(event: ComposingLikeEvent): boolean {
  return Boolean(
    event.isComposing ||
    event.nativeEvent?.isComposing ||
    event.keyCode === 229 ||
    event.nativeEvent?.keyCode === 229,
  );
}
