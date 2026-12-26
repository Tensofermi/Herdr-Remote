import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';

// Exercise the real player and IPC boundary with deterministic local PCM.
// The browser suite additionally runs the decoder, controls and pointer events.
globalThis.window = new EventTarget();
globalThis.document = new EventTarget();
const preferences = new Map();
Object.defineProperty(globalThis, 'localStorage', {
  value: {
    getItem: (key) => preferences.get(key),
    setItem: (key, value) => preferences.set(key, value),
  },
});
const { Player, stopSpeech, rates, speechChunks } = await import('../direct/speechPlayer.ts');

let audio, synthesize;
const requests = [],
  stops = [];
window.__TAURI_INTERNALS__ = {
  async invoke(name, args) {
    if (name === 'speech_stop') {
      stops.push(args.serial);
      return;
    }
    assert.equal(name, 'speech_audio');
    requests.push(args);
    return synthesize(args);
  },
};

const urls = new Map();
let serial = 0;
URL.createObjectURL = (blob) => {
  const url = 'blob:test' + ++serial;
  urls.set(url, blob);
  return url;
};
URL.revokeObjectURL = (url) => assert.ok(urls.delete(url));

globalThis.Audio = class {
  currentTime = 0;
  paused = true;
  readyState = 0;
  webkitPreservesPitch = false;
  constructor() {
    audio = this;
  }
  removeAttribute() {
    this.src = '';
  }
  load() {
    this.currentTime = 0;
    this.ended = false;
    this.readyState = this.src ? 1 : 0;
    if (this.src) queueMicrotask(this.onloadedmetadata);
  }
  async play() {
    if (this.readyState) await this.allow?.();
    this.paused = false;
  }
  pause() {
    this.paused = true;
  }
  tick(position) {
    this.currentTime = position;
    this.ontimeupdate();
  }
  end() {
    this.ended = this.paused = true;
    this.onended();
  }
};

const pcm = (seconds = 10) => new ArrayBuffer(48000 * seconds);
const reply = (parts) =>
  Array.from({ length: parts }, (_, i) => String.fromCharCode(97 + i).repeat(i ? 480 : 144)).join('');
const queue = () => requests.map((r) => r.text[0]).join('');

function read(parts = 2) {
  const state = {};
  state.player = new Player(
    (mode, error) => Object.assign(state, { mode, error }),
    (p) => {
      state.p = p;
    },
  );
  state.done = state.player.play(reply(parts));
  return state;
}

beforeEach(() => {
  requests.length = stops.length = 0;
  preferences.clear();
  document.hidden = false;
  synthesize = () => pcm();
});
afterEach(() => {
  stopSpeech();
  assert.equal(urls.size, 0, 'no retained object URLs');
});

test('UTF-8 segmentation never splits surrogate pairs or exceeds native limits', () => {
  const text = '今天的测试。' + 'A🎙️中文'.repeat(180);
  const chunks = [...speechChunks(text)];
  assert.equal(chunks[0], '今天的测试。');
  assert.equal(chunks.join(''), text);
  assert.ok(chunks.every((s, i) => s.isWellFormed() && Buffer.byteLength(s) <= (i ? 480 : 144)));
});

test('wave header, real duration, pitch, saved speed and paused seeks in original seconds', async () => {
  synthesize = () => (requests.length === 1 ? Array.from(new Uint8Array(pcm())) : pcm());
  const s = read();
  assert.equal(s.p.estimated, true);
  await wait(0);
  assert.equal(s.p.estimated, false);
  assert.equal(s.p.duration, 20);
  const blob = urls.get(audio.src);
  const header = new DataView(await blob.slice(0, 44).arrayBuffer());
  assert.equal(blob.type, 'audio/wav');
  assert.equal(header.getUint32(24, true), 24000);
  assert.equal(header.getUint32(40, true), 480000);
  audio.tick(2);
  for (const n of rates) {
    s.player.setRate(n);
    assert.equal(audio.playbackRate, n);
    assert.equal(s.p.position, 2);
    assert.equal(audio.preservesPitch && audio.webkitPreservesPitch, true);
  }
  s.player.setRate(8);
  assert.equal(s.p.rate, 2);
  await s.player.toggle();
  s.player.skip(15);
  await wait(0);
  assert.equal(s.p.part, 2);
  assert.equal(audio.currentTime, 7);
  assert.equal(s.mode, 'paused');
  assert.equal(audio.paused, true);
  s.player.skip(-15);
  await wait(0);
  assert.equal(s.p.position, 2);
  s.player.skip(-15);
  assert.equal(s.p.position, 0);
  s.player.skip(50);
  assert.equal(s.p.position, 20);
  assert.equal(queue(), 'ab', 'no paid requests for playback controls');
  const next = read(1);
  await s.done;
  assert.equal(next.p.rate, 2);
  assert.equal(preferences.size, 1);
});

test('only the last paid seek starts, omitting intermediate segments and preserving pause', async () => {
  const s = read(6);
  await wait(0);
  assert.equal(queue(), 'ab');
  await s.player.toggle();
  s.player.seek(23);
  s.player.seek(56);
  s.player.seek(90);
  assert.equal(s.p.part, 5);
  await wait(230);
  assert.equal(queue(), 'abe');
  assert.equal(audio.paused, true);
  assert.equal(s.p.estimated, true);
  await s.player.toggle();
  await wait(0);
  assert.equal(queue(), 'abef');
  assert.equal(s.mode, 'playing');
});

test('a cached replay before a gap never backfills the skipped speech', async () => {
  const s = read(6);
  await wait(0);
  s.player.seek(90);
  await wait(220);
  assert.equal(queue(), 'abef');
  s.player.seek(13);
  await wait(0);
  assert.equal(s.mode, 'playing');
  assert.equal(s.p.part, 2);
  assert.equal(queue(), 'abef');
  const source = audio.src;
  s.player.seek(14);
  assert.equal(audio.src, source);
  assert.equal(audio.currentTime, 4);
});

test('a pending lookahead becomes the destination without a duplicate paid request', async () => {
  const pending = Promise.withResolvers();
  synthesize = () => (requests.length === 2 ? pending.promise : pcm());
  const s = read(3);
  await wait(0);
  s.player.seek(3);
  s.player.seek(11);
  await s.player.toggle();
  pending.resolve(pcm());
  await wait(0);
  assert.equal(s.p.part, 2);
  assert.equal(s.mode, 'paused');
  assert.equal(audio.currentTime, 1);
  assert.equal(queue(), 'ab');
  assert.deepEqual(stops, []);
});

test('an overestimated seek stays inside the selected part when the PCM is shorter', async () => {
  const s = read(4);
  await wait(0);
  await s.player.toggle();
  // Two measured 10 s parts followed by two estimated 33.6 s parts.
  s.player.seek(20 + 33.6 * 0.75);
  await wait(220);
  assert.equal(queue(), 'abc');
  assert.equal(s.p.part, 3);
  assert.ok(Math.abs(audio.currentTime - 7.5) < 0.001);
});

for (const [limit, count, seconds] of [
  ['8 parts', 8, 10],
  ['16 MiB', 2, 130],
]) {
  test(
    'eviction after ' + limit + ' requires explicit consent, even on sequential playback',
    async () => {
      synthesize = () => pcm(seconds);
      const s = read(12);
      await wait(0);
      for (let i = 1; i <= count; i++) {
        audio.end();
        await wait(0);
      }
      assert.equal(requests.length, count + 2);
      await s.player.toggle();
      s.player.seek(0);
      assert.equal(s.p.needsConfirm, true);
      s.player.confirmSeek(false);
      assert.equal(s.p.needsConfirm, false);
      assert.equal(requests.length, count + 2);
      s.player.seek(0);
      s.player.confirmSeek(true);
      await wait(0);
      assert.equal(requests.length, count + 3);
      assert.equal(requests.at(-1).text[0], 'a');
      assert.equal(s.mode, 'paused');
      await s.player.toggle();
      audio.end();
      assert.equal(s.p.needsConfirm, true, 'next expired segment must not auto-charge');
      assert.equal(requests.length, count + 3);
    },
  );
}

test('late IPC and ended events cannot reclaim a newer seek or another reply', async () => {
  const pending = Promise.withResolvers();
  synthesize = () => (requests.length === 2 ? pending.promise : pcm());
  const s = read(6);
  await wait(0);
  const stale = audio.onended;
  await s.player.toggle();
  s.player.seek(81);
  assert.equal(s.p.part, 4);
  const target = s.p.position;
  pending.reject('cancelled');
  stale();
  await wait(220);
  assert.deepEqual(stops, [requests[1].serial]);
  assert.equal(queue(), 'abd');
  assert.equal(s.p.position, target);
  assert.equal(s.mode, 'paused');
  const final = Promise.withResolvers();
  synthesize = () => final.promise;
  const old = read();
  synthesize = () => pcm();
  const latest = read(1);
  final.resolve(pcm());
  await old.done;
  await wait(0);
  assert.equal(old.mode, 'idle');
  assert.equal(latest.mode, 'playing');
  assert.equal(urls.size, 1);
  assert.deepEqual(stops, [requests[1].serial, requests[3].serial]);
  audio.end();
  await latest.done;
  assert.equal(urls.size, 0);
});

test('WebKit gesture rejection, background and page exit never restart synthesis', async () => {
  const s = read(3);
  audio.allow = () => {
    throw new DOMException('gesture required', 'NotAllowedError');
  };
  await wait(0);
  assert.equal(s.mode, 'paused');
  assert.match(s.error, /继续朗读/);
  assert.equal(queue(), 'a');
  audio.allow = undefined;
  await s.player.toggle();
  await wait(0);
  assert.equal(queue(), 'ab');
  document.hidden = true;
  document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(s.mode, 'paused');
  document.hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(audio.paused, true);
  s.player.seek(23);
  window.dispatchEvent(new Event('pagehide'));
  await s.done;
  await wait(220);
  assert.equal(queue(), 'ab');
  assert.equal(urls.size, 0);
});

test('invalid PCM stops once without retrying', async () => {
  synthesize = () => new ArrayBuffer(3);
  const s = read();
  await s.done;
  assert.equal(s.mode, 'idle');
  assert.match(s.error, /无法播放/);
  assert.equal(queue(), 'a');
});
