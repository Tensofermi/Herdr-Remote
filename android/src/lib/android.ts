// MainActivity also pushes insets and keyboard state after layout changes.
declare global {
  interface Window {
    HerdrNative?: {
      keepAlive(on: boolean): void;
      canNotify(): boolean;
      askNotify(): void;
    };
    HerdrBars?: { get(): string };
    __herdrBars?: { top: number; bottom: number; left?: number; right?: number };
    __herdrApplyBars?: () => void;
    __herdrBack?: () => 'hint' | 'exit';
  }
}

export function installInsets() {
  window.__herdrApplyBars = () => {
    const bars = window.__herdrBars;
    if (!bars) return;
    const scale = window.devicePixelRatio || 1;
    for (const side of ['top', 'bottom', 'left', 'right'] as const) {
      document.documentElement.style.setProperty('--sys-' + side, ((bars[side] || 0) / scale) + 'px');
    }
  };
  try {
    if (window.HerdrBars) window.__herdrBars = JSON.parse(window.HerdrBars.get());
  } catch { /* MainActivity will send the next measured insets. */ }
  window.__herdrApplyBars();
}

export function setKeepAlive(on: boolean) {
  try { window.HerdrNative?.keepAlive(on); } catch { /* Activity may be closing. */ }
}

export function onConnected(keepAlive: boolean) {
  setKeepAlive(keepAlive);
  const native = window.HerdrNative;
  if (!native) return;
  // Keep the existing permission marker when upgrading.
  const asked = 'claudedeck.askedNotify';
  try {
    if (!native.canNotify() && !localStorage.getItem(asked)) {
      localStorage.setItem(asked, '1');
      native.askNotify();
    }
  } catch { /* Notification permission is optional. */ }
}
