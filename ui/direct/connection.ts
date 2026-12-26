import { requireProfile } from './profiles';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { paste } from './content';

type Host = {
  base: number;
  credentials: () => {source?: 'system'|'rsa'|'device'};
  onConnected?: () => void;
  onVisible?: () => void;
  onStopped?: () => void;
};

export type Link = { state: 'idle' | 'opening' | 'online' | 'retry'; gen: number; message: string };
export const idle: Link = { state: 'idle', gen: 0, message: '' };
export const size = () => Math.min(22, Math.max(9, Number(localStorage.getItem('herdr.size')) || 12));
// Reserve a timestamp range for this document. A retry from a page being
// replaced must never acquire a generation newer than the new page's.
let sequence = 0;
const delays = [2, 4, 8, 16, 30, 30];
const stableMs = 60_000;
const changed = '会话已变化，请检查终端后再发送';

function terminal() {
  return new Terminal({
    theme: { background: '#101619', foreground: '#e1e8eb', cursor: '#5ce2be', selectionBackground: '#41666a' },
    fontFamily: 'monospace', fontSize: size(), lineHeight: 1.13, scrollback: 3000,
    allowProposedApi: false, cursorBlink: true, macOptionIsMeta: true,
    linkHandler: { activate: () => {} },
  });
}

// xterm can synchronously emit hundreds of replies to one terminal query
// sequence. Bound buffered text, not the number of parser callbacks.
const batchSize = 16 * 1024;
const maxBufferedChars = 1024 * 1024;
function writer() {
  return { tail: Promise.resolve(), queue: [] as string[], chars: 0, merge: false, busy: false, locked: false };
}

export class Connection {
  private profile?:ReturnType<typeof requireProfile>;
  private screen = terminal();
  get term() { return this.screen; }
  private fit?: FitAddon;
  private observer: ResizeObserver;
  private listeners: Promise<UnlistenFn[]>;
  private timer = 0;
  private frame = 0;
  private retries = 0;
  private retryAt = 0;
  private onlineAt = 0;
  private check = 0;
  private pingGen = 0;
  private alive = true;
  private writes = writer();
  private network = (navigator as Navigator & { connection?: EventTarget }).connection;
  private link = idle;
  private update(next: Link) { this.link = next; if (this.alive) this.changed(next); }

  constructor(private node: HTMLElement, private changed: (s: Link) => void, private warn: (s: string) => void, private host: Host) {
    this.observer = new ResizeObserver(() => this.resize());
    this.observer.observe(node);
    this.listeners = Promise.allSettled([
      listen<{ gen: number; data: number[] }>('herdr://data', ({ payload }) => {
        if (this.alive && payload.gen && payload.gen === this.link.gen && this.fit) {
          this.screen.write(new Uint8Array(payload.data));
        }
      }),
      listen<{ gen: number; error: string }>('herdr://closed', ({ payload }) => {
        if (!this.alive || !payload.gen || payload.gen !== this.link.gen) return;
        if (!payload.error || payload.error.includes('状态码')) this.stop(payload.error || '已从 Herdr 分离');
        else this.failed(payload.gen, payload.error);
      }),
    ]).then(results => {
      const fns = results.flatMap(r => r.status === 'fulfilled' ? [r.value] : []);
      if (fns.length === results.length) return fns;
      fns.forEach(fn => fn());
      throw new Error('终端模块未就绪，请重新打开应用');
    });
    void this.listeners.catch(e => { if (this.alive) this.warn(String(e)); });
    document.addEventListener('visibilitychange', this.onVisibility);
    window.addEventListener('online', this.probe);
    window.addEventListener('pagehide', this.onPageHide);
    this.network?.addEventListener('change', this.probe);
    this.check = window.setInterval(this.probe, 30000);
  }

  // xterm.reset() does not cancel bytes waiting in its async parser. Keep
  // the emulator, its query replies, event handlers and writer generation-local.
  private attach(gen: number) {
    const screen = this.screen;
    const fit = this.fit = new FitAddon();
    screen.loadAddon(fit);
    screen.open(this.node);
    screen.onResize(({ cols, rows }) => {
      if (this.isCurrent(gen)) void invoke('herdr_resize', { gen, cols, rows })
        .catch(() => { if (this.isCurrent(gen)) this.probe(); });
    });
    screen.onData(data => {
      if (this.isCurrent(gen)) this.input(data, !/[\r\n]/.test(data));
    });
    // Android may suspend animation frames while a foreground service is up.
    // A connection never waits on rendering or on a hidden chat-mode terminal.
    if (!document.hidden && this.node.clientWidth > 40 && this.node.clientHeight > 40) fit.fit();
    else screen.resize(100, 32);
  }

  private detach() {
    cancelAnimationFrame(this.frame);
    this.writes = writer();
    if (!this.fit) return;
    this.fit = undefined;
    const old = this.screen;
    old.blur();
    old.element?.remove();
    // xterm 5.5 defers its first viewport sync. Let that finish before dispose.
    setTimeout(() => old.dispose(), 0);
    if (this.alive) this.screen = terminal();
  }

  resize() {
    cancelAnimationFrame(this.frame);
    const fit = this.fit;
    if (!fit || document.hidden) return;
    this.frame = requestAnimationFrame(() => {
      if (this.fit === fit && this.node.clientHeight > 40 && this.node.clientWidth > 40) fit.fit();
    });
  }

  private onPageHide = () => this.stop();
  private onVisibility = () => {
    // Android may refuse to start a service on a background reconnect.
    if (!document.hidden && this.link.state === 'online' ) this.host.onVisible?.();
    this.probe();
  };

  private probe = () => {
    if (!this.alive || document.hidden) return;
    this.resize();
    const { gen, state } = this.link;
    if (state === 'retry' && performance.now() >= this.retryAt) void this.open(true);
    if (state !== 'online' || this.pingGen === gen) return;
    this.pingGen = gen;
    void invoke('herdr_ping', { gen }).catch(e => this.failed(gen, String(e)))
      .finally(() => { if (this.pingGen === gen) this.pingGen = 0; });
  };

  private failed(gen: number, error: string) {
    if (!gen || gen !== this.link.gen) return;
    if (this.link.state === 'online' && performance.now() - this.onlineAt >= stableMs) this.retries = 0;
    if (this.retries >= delays.length || /密钥|主机指纹不匹配|拒绝|UnknownKey|KeyChanged/i.test(error)) {
      this.stop(error); return;
    }
    const delay = delays[this.retries++];
    this.retryAt = performance.now() + delay * 1000;
    this.update({ state: 'retry', gen: 0, message: '网络中断，' + delay + ' 秒后重连' });
    this.detach();
    this.closeNative(gen);
    const deadline = this.retryAt;
    this.timer = window.setTimeout(() => {
      if (this.retryAt === deadline) void this.open(true);
    }, delay * 1000);
  }

  connect() { return this.open(false); }

  private async open(retry: boolean) {
    if (!this.alive || this.link.state !== (retry ? 'retry' : 'idle')) return;
    clearTimeout(this.timer);
    if (!retry) this.retries = 0;
    if (sequence >= 999_999) { this.stop('请重新打开应用'); return; }
    const gen = this.host.base + ++sequence;
    this.update({ gen, state: 'opening', message: retry ? '正在重新连接…' : '正在验证设备密钥…' });
    try {
      await this.listeners;
      if (this.link.gen !== gen) return;
      if (!retry) this.profile=requireProfile();
      if(!this.profile)throw new Error("请先配置服务器");
      const auth = this.host.credentials();
      this.attach(gen);
      const { cols, rows } = this.term;
      await invoke('herdr_open', { gen, ...auth, cols, rows, profile:this.profile });
      // stop() may have run before the asynchronous native open registered.
      if (this.link.gen !== gen) { this.closeNative(gen); return; }
      this.onlineAt = performance.now();
      this.update({ gen, state: 'online', message: '' });
      this.resize();
      if (this.term.cols !== cols || this.term.rows !== rows) {
        void invoke('herdr_resize', { gen, cols: this.term.cols, rows: this.term.rows })
          .catch(() => { if (this.isCurrent(gen)) this.probe(); });
      }
      this.host.onConnected?.();
    } catch (e) {
      if (this.link.gen !== gen) { this.closeNative(gen); return; }
      const detail=String(e).replace(/^Error: /,'');
      if(detail.startsWith('[DEVICE_AUTH]')) {
        // Native user cancellation, unavailable lock screen, or timed-out
        // challenge. Never loop back into a fresh OS prompt.
        this.stop(detail.slice('[DEVICE_AUTH]'.length).trim()||'设备验证未完成，请手动连接');
      } else if (retry) this.failed(gen, detail);
      else this.stop(String(e));
    }
  }

  private closeNative(gen: number) {
    void invoke('herdr_close', { gen }).catch(() => {});
  }

  stop(message = '') {
    const gen = this.link.gen;
    clearTimeout(this.timer);
    this.update({ ...idle, message });
    if (gen) this.closeNative(gen);
    this.detach();
    this.host.onStopped?.();
  }

  isCurrent(gen: number) { return this.alive && this.link.state === 'online' && this.link.gen === gen; }

  key(data: string) {
    this.input(data, false);
  }

  private input(data: string, merge: boolean) {
    const { gen } = this.link;
    const lane = this.writes;
    if (!this.isCurrent(gen) || lane.locked || !data) return;
    if (lane.chars + data.length > maxBufferedChars) {
      this.stop('终端待发送数据过大，已断开。请重新连接并核对最后一次输入');
      return;
    }
    // The next write can absorb more replies even while the previous native
    // call is stalled. Never append to an in-flight write or cross a shortcut,
    // Enter or paste boundary.
    lane.chars += data.length;
    const last = lane.queue.length - 1;
    if (merge && lane.merge && last >= 0 && lane.queue[last].length + data.length <= batchSize) {
      lane.queue[last] += data;
    } else {
      lane.queue.push(data);
    }
    lane.merge = merge;
    if (lane.busy) return;
    lane.busy = true;
    // One drain per burst. Starting on a microtask allows even the first
    // parser turn to coalesce without timers or visible animation frames.
    lane.tail = Promise.resolve().then(async () => {
      try {
        while (lane.queue.length) {
          const pending = lane.queue;
          lane.queue = [];
          for (const chunk of pending) {
            if (lane !== this.writes || !this.isCurrent(gen)) return;
            await invoke<void>('herdr_write', { gen, data: chunk });
            lane.chars -= chunk.length;
          }
        }
      } catch (e) {
        // Drop the entire lane on failure, including any waiting paste.
        // Never send a delayed Enter after losing the preceding input.
        if (lane === this.writes && this.isCurrent(gen)) {
          this.writes = writer();
          this.warn(String(e));
        }
      } finally {
        lane.busy = false;
      }
    });
  }

  async pasteToTerminal(gen: number, text: string | (() => Promise<string>), enter: boolean, stillCurrent: () => boolean) {
    const lane = this.writes;
    const screen = this.screen;
    const verify = () => {
      if (lane !== this.writes || !this.isCurrent(gen) || !stillCurrent()) throw new Error(changed);
    };
    verify();
    if (lane.locked) throw new Error('终端正在粘贴，请稍后再试');
    lane.locked = true;
    const disabled = screen.options.disableStdin;
    screen.options.disableStdin = true;
    try {
      // Drain all previously typed keys before the caller uploads and checks
      // remote focus. The paste and optional Enter form a single native write.
      await lane.tail;
      verify();
      const value = typeof text === 'function' ? await text() : text;
      verify();
      const data = paste(value, screen.modes.bracketedPasteMode) + (enter ? '\r' : '');
      // The lock prevents the drain from restarting during this write.
      await invoke<void>('herdr_write', { gen, data });
      verify();
    } finally {
      lane.locked = false;
      if (this.alive && this.screen === screen) screen.options.disableStdin = disabled;
    }
  }

  destroy() {
    if (!this.alive) return;
    this.alive = false;
    const opened = !!this.fit;
    this.stop();
    if (!opened) this.screen.dispose();
    this.observer.disconnect();
    clearInterval(this.check);
    window.removeEventListener('online', this.probe);
    window.removeEventListener('pagehide', this.onPageHide);
    this.network?.removeEventListener('change', this.probe);
    document.removeEventListener('visibilitychange', this.onVisibility);
    void this.listeners.then(fns => fns.forEach(fn => fn())).catch(() => {});
  }
}
