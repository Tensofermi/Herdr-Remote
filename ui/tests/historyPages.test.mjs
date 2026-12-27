import assert from 'node:assert/strict';
import test from 'node:test';
import {
  combine,
  joinParts,
  mergeLatest,
  mergePrefetch,
  pageCursor,
  planPrefetch,
  samePage,
} from '../direct/historyPages.ts';

const row = (id, text = id, role = 'assistant') => ({ id, text, role });
const part = (index, count, text = String(index)) => ({
  ...row('chunk' + index, text),
  part: { id: 'answer', index, count },
});
const page = (messages, options) => ({ messages, more: false, ...options });
const ids = (result) => result.messages.map((t) => t.id);
const sequence = (n) => Array.from({ length: n }, (_, i) => row(String(i)));

test('joining for Markdown preserves wire cursors and accepts a growing count', () => {
  const messages = [part(1, 3, 'a'), part(2, 4, 'b')];
  const before = structuredClone(messages);
  assert.deepEqual(joinParts(messages), [{ ...part(1, 4, 'ab'), end: 2 }]);
  assert.deepEqual(messages, before);
  assert.deepEqual(pageCursor(messages, true), { before: 'chunk1' });
  assert.deepEqual(pageCursor(messages, false), { after: 'chunk2' });
  assert.deepEqual(pageCursor([], false), {});
  assert.equal(joinParts([part(0, 3), part(2, 3)]).length, 2);
  assert.equal(joinParts([part(0, 2), { ...part(1, 2), role: 'user' }]).length, 2);
});

test('polling replaces the full overlap and observes changed text and warning independently', () => {
  const old = page([row('a'), row('b'), row('c')], { limited: true });
  const latest = page([row('b', 'edited'), row('c', 'complete')], {
    more: true,
    warning: 'codex_history_schema',
  });
  const next = mergeLatest(old, latest);
  assert.deepEqual(next.messages, [row('a'), ...latest.messages]);
  assert.equal(next.more, false);
  assert.equal(next.limited, true);
  assert.equal(next.warning, latest.warning);
  assert.ok(!samePage(old, { ...next, warning: undefined }));
  const cleared = mergeLatest(next, { ...latest, warning: undefined });
  assert.equal(cleared.warning, undefined);
  assert.ok(!samePage(next, cleared));
  assert.ok(samePage(next, mergeLatest(next, latest)));
});

test('only consecutive parts bridge an overlap without a shared cursor', () => {
  const old = page([row('a'), part(0, 3)]);
  const latest = page([part(1, 3)], { more: true });
  assert.deepEqual(ids(mergeLatest(old, latest)), ['a', 'chunk0', 'chunk1']);
  const gap = page([part(2, 3)], { more: true });
  assert.equal(mergeLatest(old, gap), gap);
  assert.equal(mergeLatest({ ...old, newer: true }, latest), latest);
  const complete = page([part(1, 3)]);
  assert.equal(mergeLatest(old, complete), complete);
});

test('manual paging rejects repeated cursors, including duplicates inside one page', () => {
  const old = page([row('a')]);
  for (const earlier of [true, false]) {
    assert.throws(() => combine(old, page([row('a', 'changed')]), earlier), /记录已变化/);
    assert.throws(() => combine(old, page([row('b'), row('b')]), earlier), /记录已变化/);
  }
  assert.deepEqual(ids(old), ['a']);
});

test('paging evicts from the far edge and exposes its recovery direction', () => {
  const old = page(sequence(200));
  const extra = page([row('a'), row('b')], { warning: 'partial' });
  const earlier = combine(old, extra, true);
  assert.deepEqual(ids(earlier), ['a', 'b', ...ids(old).slice(0, -2)]);
  assert.equal(earlier.newer, true);
  assert.equal(earlier.warning, 'partial');
  const later = combine(old, extra, false);
  assert.deepEqual(ids(later), [...ids(old).slice(2), 'a', 'b']);
  assert.equal(later.more, true);
  const large = page(sequence(16).map((t) => ({ ...t, text: 'a'.repeat(100_000) })));
  assert.deepEqual(ids(combine(large, extra, false)), [...ids(large).slice(1), 'a', 'b']);
});

test('split-answer prefetch targets the missing edge and rejects unrelated parts', () => {
  const current = page([part(2, 6)], { more: true, newer: true });
  const back = planPrefetch(current, 'latest');
  assert.deepEqual(back, { cursor: { before: 'chunk2' }, limit: 2, partId: 'answer' });
  assert.deepEqual(planPrefetch(current, 'after'), {
    cursor: { after: 'chunk2' },
    limit: 3,
    partId: 'answer',
  });
  assert.equal(mergePrefetch(current, page([row('b')]), back), undefined);
  assert.equal(mergePrefetch(current, page([]), back), undefined);
  const first = page([part(0, 6), part(1, 6)]);
  assert.deepEqual(ids(mergePrefetch(current, first, back)), ['chunk0', 'chunk1', 'chunk2']);
});

test('automatic paging seeks a missing question or the rest of the selected answer within bounds', () => {
  const long = page(sequence(36), { more: true });
  assert.deepEqual(planPrefetch(long, 'poll').cursor, { before: '0' });
  const warned = { ...long, warning: 'history_unsupported' };
  const prompt = page([row('q', 'question', 'user')]);
  assert.equal(
    mergePrefetch(warned, prompt, planPrefetch(warned, 'poll')).warning,
    'history_unsupported',
  );
  assert.equal(planPrefetch(long, 'before'), undefined);
  assert.equal(planPrefetch(page(sequence(200), { more: true }), 'poll'), undefined);
  assert.equal(planPrefetch(page(sequence(198), { more: true }), 'poll').limit, 2);
  const jump = page([row('q', 'question', 'user'), row('a')], { newer: true });
  const forward = planPrefetch(jump, 'around', 'q');
  assert.deepEqual(forward.cursor, { after: 'a' });
  const next = page([row('q2', 'next', 'user')], { newer: true });
  assert.equal(planPrefetch(mergePrefetch(jump, next, forward), 'around', 'q'), undefined);
  assert.equal(mergePrefetch(jump, page([row('huge', 'a'.repeat(1_600_000))]), forward), undefined);
});
