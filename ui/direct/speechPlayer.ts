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
    if (node.matches('pre, .code-block')) {
      out.push('\n省略代码块。\n');
      return;
    }
    if (node.matches('.katex, .katex-error')) {
      out.push('（公式）');
      return;
    }
    if (node.matches('a') && /^(https?:\/\/|data:|file:)/i.test(node.textContent || '')) {
      out.push('链接');
      return;
    }
    node.childNodes.forEach(visit);
    if (node.matches('td, th') && node.nextElementSibling) out.push('，');
    if (node.matches('p, br, li, tr, h1, h2, h3, h4, h5, h6')) out.push('\n');
  }
  if (root) visit(root);
  return out
    .join('')
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim();
}

// Split at the last natural break within the native 512-byte limit. Use a
// shorter first segment so playback can begin while the second is generated.
export function* speechChunks(text: string) {
  const encoder = new TextEncoder();
  let start = 0;
  while (start < text.length) {
    const limit = start === 0 ? 144 : 480;
    let end = start,
      sentence = start,
      word = start,
      size = 0;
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
export function stopSpeech() {
  active?.stop();
}
window.addEventListener('pagehide', stopSpeech);

document.addEventListener('visibilitychange', () => {
  if (document.hidden) active?.pause();
});

export const rates = [0.75, 1, 1.25, 1.5, 1.75, 2] as const;
export type Progress = {
  position: number;
  duration: number;
  estimated: boolean;
  part: number;
  parts: number;
  rate: number;
  needsConfirm: boolean;
};

const rateKey = 'herdr.speech.rate';
const bytesPerSecond = 24000 * 2;
const maxPart = 8 * 1024 * 1024; // also enforced by the native client
const headerSize = 44;

function wav(raw: ArrayBuffer | number[]) {
  const pcm = Array.isArray(raw) ? Uint8Array.from(raw).buffer : raw;
  const n = pcm.byteLength;
  if (!n || n % 2 || n > maxPart) throw '无法播放此段音频';
  const header = new DataView(new ArrayBuffer(headerSize));
  header.setUint32(0, 0x52494646); // RIFF
  header.setUint32(4, 36 + n, true);
  header.setUint32(8, 0x57415645); // WAVE
  header.setUint32(12, 0x666d7420); // fmt
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true); // linear PCM
  header.setUint16(22, 1, true); // mono
  header.setUint32(24, 24000, true);
  header.setUint32(28, bytesPerSecond, true);
  header.setUint16(32, 2, true);
  header.setUint16(34, 16, true);
  header.setUint32(36, 0x64617461); // data
  header.setUint32(40, n, true);
  return new Blob([header.buffer, pcm], { type: 'audio/wav' });
}

type Segment = { text: string; seconds: number; exact: boolean; error?: string };
function segment(text: string): Segment {
  // Rough pace before PCM arrives. Never synthesize text to measure it.
  let seconds = 0;
  for (const point of text) seconds += point.charCodeAt(0) < 128 ? 0.07 : 0.22;
  return { text, seconds: Math.max(0.5, seconds), exact: false };
}

type Target = { index: number; start: number; offset: number };
type Report = (mode: Playback, error?: string) => void;

export class Player {
  private report: Report;
  private progress: (value: Progress) => void;
  private audio = new Audio();
  private voice: Voice = savedVoice();
  private rate: number = rates.find((n) => n === Number(localStorage.getItem(rateKey))) ?? 1;
  private parts: Segment[] = [];
  private cache = new Map<number, Blob>();
  private bytes = 0;
  private duration = 0;
  private unknown = 0;
  private furthest = 0;
  private target: Target = { index: 0, start: 0, offset: 0 };
  private question?: { at: Target; resume: boolean };
  private url?: string;
  private ready = false;
  private paused = false;
  private generation = 0;
  private pending?: { index: number; serial: number };
  private timer?: ReturnType<typeof setTimeout>;
  private finish?: () => void;

  constructor(report: Report, progress: (value: Progress) => void = () => {}) {
    this.report = report;
    this.progress = progress;
  }

  private update() {
    const { index, start, offset } = this.target;
    this.progress({
      position: Math.min(this.duration, start + offset),
      duration: this.duration,
      estimated: this.unknown > 0,
      part: index + 1,
      parts: this.parts.length,
      rate: this.rate,
      needsConfirm: !!this.question,
    });
  }

  private release() {
    ++this.generation;
    this.ready = false;
    clearTimeout(this.timer);
    const audio = this.audio;
    audio.onloadedmetadata = audio.ontimeupdate = audio.onended = audio.onerror = audio.onpause = null;
    audio.pause();
    if (this.url) {
      audio.removeAttribute('src');
      audio.load();
      URL.revokeObjectURL(this.url);
      this.url = undefined;
    }
  }

  private cancel() {
    if (!this.pending) return;
    const { serial } = this.pending;
    this.pending = undefined;
    void invoke('speech_stop', { serial }).catch(() => {});
  }

  stop(error?: string) {
    if (active !== this) return;
    active = undefined;
    this.cancel();
    this.release();
    this.cache.clear();
    this.parts = [];
    this.bytes = 0;
    this.question = undefined;
    this.finish?.();
    this.finish = undefined;
    this.report('idle', error);
  }

  private applyRate() {
    const audio = this.audio;
    audio.preservesPitch = true;
    if ('webkitPreservesPitch' in audio) audio.webkitPreservesPitch = true;
    audio.defaultPlaybackRate = audio.playbackRate = this.rate;
  }

  setRate(rate: number) {
    if (active !== this || !rates.some((n) => n === rate)) return;
    this.rate = rate;
    this.applyRate();
    try {
      localStorage.setItem(rateKey, String(rate));
    } catch {
      /* session only */
    }
    this.update();
  }

  pause(error?: string) {
    if (active !== this || this.paused) return;
    ++this.generation;
    if (this.ready) this.target.offset = this.audio.currentTime;
    this.paused = true;
    this.audio.pause();
    this.report('paused', error);
    this.update();
  }

  async toggle() {
    if (active !== this || this.question) return;
    if (!this.paused) return this.pause();
    this.paused = false;
    if (this.target.offset >= this.parts[this.target.index].seconds) {
      const next = this.target.start + this.target.offset;
      this.seek(this.target.index + 1 === this.parts.length ? 0 : next);
    } else if (this.ready) await this.start();
    else if (!this.pending && !this.url) this.move(this.target, true);
    else this.report('loading');
  }

  skip(delta: number) {
    const { start, offset } = this.question?.at ?? this.target;
    this.seek(start + (this.ready && !this.paused ? this.audio.currentTime : offset) + delta);
  }

  seek(seconds: number) {
    if (active !== this || !Number.isFinite(seconds)) return;
    const end = seconds >= this.duration;
    let start = 0,
      index = 0;
    while (index + 1 < this.parts.length && seconds >= start + this.parts[index].seconds) {
      start += this.parts[index++].seconds;
    }
    const offset = end ? this.parts[index].seconds : Math.max(0, seconds - start);
    this.question = undefined;
    if (end) {
      this.pause();
      this.cancel();
      this.release();
      this.target = { index, start, offset };
      this.update();
    } else {
      this.move({ index, start, offset }, true);
    }
  }

  confirmSeek(allowed: boolean) {
    if (active !== this || !this.question) return;
    const { at, resume } = this.question;
    this.question = undefined;
    if (!allowed) return this.update();
    this.paused = !resume;
    this.move(at, false, true);
  }

  private move(at: Target, manual = false, confirmed = false) {
    const { index } = at;
    const part = this.parts[index];
    const blob = this.cache.get(index);
    if (part.error) return this.stop(part.error);
    if (!blob && part.exact && !confirmed && this.pending?.index !== index) {
      clearTimeout(this.timer);
      this.question = { at, resume: !this.paused };
      this.pause();
      this.update();
      return;
    }
    if (this.ready && index === this.target.index && !this.audio.ended) {
      this.target = at;
      this.audio.currentTime = at.offset;
      return this.update();
    }
    this.release();
    if (this.pending?.index !== index && !(blob && this.pending?.index === index + 1)) this.cancel();
    this.target = at;
    this.furthest = Math.max(this.furthest, index);
    this.report(this.paused ? 'paused' : 'loading');
    this.update();
    if (blob) this.mount(blob);
    else if (!this.pending) {
      // Coalesce rapid key presses before crossing the metered IPC boundary.
      if (manual) this.timer = setTimeout(() => this.request(index), 180);
      else void this.request(index);
    }
  }

  private remember(index: number, blob: Blob) {
    const current = this.target.index;
    this.cache.set(index, blob);
    this.bytes += blob.size - headerSize;
    // Retain at most 8 segments and 16 MiB PCM. The current segment and the
    // single lookahead always fit. Retain their timings after eviction.
    for (const [i, entry] of this.cache) {
      if (this.cache.size <= 8 && this.bytes <= 2 * maxPart) break;
      if (i === current || i === current + 1) continue;
      this.cache.delete(i);
      this.bytes -= entry.size - headerSize;
    }
  }

  private async request(index: number) {
    if (active !== this || this.pending) return;
    const part = this.parts[index];
    const job = (this.pending = { index, serial: ++serial });
    try {
      const raw = await invoke<ArrayBuffer | number[]>('speech_audio', {
        serial: job.serial,
        text: part.text,
        voice: this.voice,
      });
      if (this.pending !== job) return;
      const blob = wav(raw);
      const seconds = (blob.size - headerSize) / bytesPerSecond;
      const previous = part.seconds;
      if (!part.exact) this.unknown--;
      part.seconds = seconds;
      part.exact = true;
      this.duration = this.unknown
        ? this.duration + seconds - previous
        : this.parts.reduce((n, p) => n + p.seconds, 0);
      this.remember(index, blob);
      if (index === this.target.index) {
        // If the estimated offset lies beyond the actual end, keep its fraction
        // within this segment instead of immediately advancing into another one.
        if (this.target.offset >= seconds) this.target.offset *= seconds / previous;
        this.mount(blob);
      }
      this.pending = undefined;
      this.update();
    } catch (e) {
      if (this.pending !== job) return;
      this.pending = undefined;
      part.error = typeof e === 'string' ? e : '语音合成失败，请稍后再试';
      if (index === this.target.index) this.stop(part.error);
    }
  }

  private mount(blob: Blob) {
    if (this.url) this.release();
    const { index, start, offset } = this.target;
    const audio = this.audio;
    this.cache.delete(index);
    this.cache.set(index, blob);
    const url = (this.url = URL.createObjectURL(blob));
    const valid = () => this.url === url;
    this.timer = setTimeout(() => {
      if (valid() && !this.ready) this.stop('音频加载超时，请检查设备音频设置');
    }, 12000);
    audio.onerror = () => {
      if (valid() && audio.error) this.stop('音频播放失败，请检查设备音频设置');
    };
    audio.onloadedmetadata = () => {
      if (!valid() || this.ready || audio.readyState < 1) return;
      clearTimeout(this.timer);
      this.ready = true;
      audio.currentTime = offset;
      if (!this.paused) void this.start();
    };
    audio.ontimeupdate = () => {
      if (!valid() || !this.ready || this.paused) return;
      this.target.offset = audio.currentTime;
      this.update();
    };
    audio.onpause = () => {
      if (valid() && this.ready && audio.paused && !audio.ended) this.pause();
    };
    audio.onended = () => {
      if (!valid() || this.paused || !audio.ended) return;
      const next = index + 1;
      if (next === this.parts.length) this.stop();
      else this.move({ index: next, start: start + this.parts[index].seconds, offset: 0 });
    };
    audio.src = url;
    audio.load();
  }

  private async start() {
    const token = ++this.generation;
    try {
      this.applyRate();
      await this.audio.play();
      if (token !== this.generation) return;
      this.report('playing');
      const next = this.target.index + 1;
      const part = this.parts[next];
      // A cached replay before a gap must not backfill skipped, billable text.
      if (next > this.furthest && part && !part.exact && !part.error) void this.request(next);
    } catch (e) {
      if (token !== this.generation) return;
      if (e instanceof DOMException && e.name === 'NotAllowedError') {
        this.pause('点击继续朗读以允许播放');
      } else this.stop('音频播放失败，请检查设备音频设置');
    }
  }

  async play(text: string) {
    stopSpeech();
    active = this;
    this.paused = false;
    this.parts = Array.from(speechChunks(text), segment);
    if (!this.parts.length) return this.stop('这条回复没有可朗读的内容');
    this.duration = this.parts.reduce((n, p) => n + p.seconds, 0);
    this.unknown = this.parts.length;
    this.furthest = 0;
    // Unlock this one media element during the click, before waiting for IPC.
    // A WebView can still require a second gesture, handled in start().
    try {
      this.audio.src = this.url = URL.createObjectURL(wav(new ArrayBuffer(2400)));
      void this.audio.play().catch(() => {});
    } catch {
      return this.stop('此设备无法启动音频播放');
    }
    const done = new Promise<void>((resolve) => {
      this.finish = resolve;
    });
    this.target = { index: 0, start: 0, offset: 0 };
    this.report('loading');
    this.update();
    void this.request(0);
    return done;
  }
}
