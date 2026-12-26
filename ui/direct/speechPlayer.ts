import { invoke } from '@tauri-apps/api/core';

// Read only the rendered reply. Never include the composer, metadata, raw
// Markdown URLs, copy controls, KaTeX's duplicate MathML or embedded images.
export function speechText(root: Element | null): string {
  const out: string[] = [];
  function visit(node: Node) {
    if (node.nodeType === Node.TEXT_NODE) {
      out.push(node.nodeValue ?? '');
      return;
    }
    if (!(node instanceof Element)) return;
    if (node.matches('button, svg, img, [hidden], [aria-hidden=true]')) return;
    if (node.matches('pre, .code-block')) { out.push('\n省略代码块。\n'); return; }
    if (node.matches('.katex, .katex-error')) { out.push('（公式）'); return; }
    if (node.matches('a') && /^(https?:\/\/|data:|file:)/i.test(node.textContent || '')) {
      out.push('链接'); return;
    }
    node.childNodes.forEach(visit);
    if (node.matches('td, th') && node.nextElementSibling) out.push('，');
    if (node.matches('p, br, li, tr, h1, h2, h3, h4, h5, h6')) out.push('\n');
  }
  if (root) visit(root);
  return out.join('').replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
}

// Split at the last natural break within the native 512-byte limit. Use a
// shorter first segment so playback can begin while the second is generated.
export function* speechChunks(text: string) {
  const encoder = new TextEncoder();
  let start = 0;
  while (start < text.length) {
    const limit = start === 0 ? 144 : 480;
    let end = start, sentence = start, word = start, size = 0;
    for (const point of text.slice(start, start + limit)) {
      size += encoder.encode(point).length;
      if (size > limit) break;
      end += point.length;
      if (/[。！？\n!?]/.test(point) || (point === '.' && /\s/.test(text[end]))) sentence = end;
      if (/[\s，、；：,;:]/.test(point)) word = end;
    }
    if (end < text.length) end = sentence > start ? sentence : word > start ? word : end;
    const chunk = text.slice(start, end).trim();
    if (chunk) yield chunk;
    start = end;
  }
}

export type Playback = 'idle' | 'loading' | 'playing' | 'paused';
export type Voice = 'stella' | 'tide';
export function savedVoice(): Voice {
  return localStorage.getItem('herdr.speech.voice') === 'tide' ? 'tide' : 'stella';
}
let serial = Date.now() * 1000;
let active: Player | undefined;
export function stopSpeech() { active?.stop(); }
window.addEventListener('pagehide', stopSpeech);

export class Player {
  private ctx = new AudioContext();
  private pending = 0;
  private waiting = new Set<() => void>();
  private paused = false;
  private resume?: () => void;

  constructor(private report: (mode: Playback, error?: string) => void) {}

  stop(error?: string) {
    if (active !== this) return;
    active = undefined;
    if (this.pending) void invoke('speech_stop', {serial: this.pending}).catch(() => {});
    this.resume?.();
    this.waiting.forEach(done => done());
    void this.ctx.close().catch(() => {});
    this.report('idle', error);
  }

  async toggle() {
    if (active !== this) return;
    try {
      this.paused = !this.paused;
      if (this.paused) await this.ctx.suspend();
      else await this.ctx.resume();
      if (active !== this) return;
      if (!this.paused) this.resume?.();
      this.report(this.paused ? 'paused' : 'playing');
    } catch { this.stop('此设备无法暂停或继续播放'); }
  }

  private schedule(pcm: ArrayBuffer | number[], start: number) {
    const data = new DataView(Array.isArray(pcm) ? Uint8Array.from(pcm).buffer : pcm);
    if (!data.byteLength || data.byteLength % 2) throw '无法播放此段音频';
    const buffer = this.ctx.createBuffer(1, data.byteLength / 2, 24000);
    const samples = buffer.getChannelData(0);
    for (let i=0; i<samples.length; ++i) samples[i] = data.getInt16(i*2, true) / 32768;
    const source = this.ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.ctx.destination);
    const ended = new Promise<void>(done => {
      this.waiting.add(done);
      source.onended = () => { this.waiting.delete(done); done(); };
    });
    const at = Math.max(start, this.ctx.currentTime);
    source.start(at);
    return {end: at + buffer.duration, ended};
  }

  async play(text: string) {
    stopSpeech();
    active = this;
    this.report('loading');
    try {
      if (!text) throw '这条回复没有可朗读的内容';
      const voice = savedVoice();
      await this.ctx.resume();
      let end = 0;
      const queue: Promise<void>[] = [];
      for (const chunk of speechChunks(text)) {
        // At most one extra segment is prefetched. Pausing or stopping
        // prevents further metered requests even if the device is offline.
        if (queue.length === 2) await queue.shift();
        if (active !== this) return;
        if (this.paused) await new Promise<void>(done => { this.resume = done; });
        if (active !== this) return;
        this.pending = ++serial;
        try {
          const raw = await invoke<ArrayBuffer | number[]>('speech_audio', {serial, text:chunk, voice});
          if (active !== this) return;
          const scheduled = this.schedule(raw, end);
          end = scheduled.end;
          queue.push(scheduled.ended);
          if (!this.paused) this.report('playing');
        } finally { this.pending = 0; }
      }
      await Promise.all(queue);
      this.stop();
    } catch (e) {
      this.stop(typeof e === 'string' ? e : '音频播放失败，请检查设备音频设置');
    }
  }
}
