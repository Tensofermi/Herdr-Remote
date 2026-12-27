import type { History, Message } from './wire.generated';

export type Mode = 'poll' | 'refresh' | 'before' | 'after' | 'latest' | 'around';

export function sameTurn(a: Message, b: Message) {
  return (
    a.id === b.id &&
    a.role === b.role &&
    a.text === b.text &&
    a.part?.id === b.part?.id &&
    a.part?.index === b.part?.index &&
    a.part?.count === b.part?.count
  );
}

export function samePage(a: History | undefined, b: History) {
  return (
    a &&
    a.warning === b.warning &&
    a.snapshot === b.snapshot &&
    a.more === b.more &&
    !!a.newer === !!b.newer &&
    !!a.limited === !!b.limited &&
    a.messages.length === b.messages.length &&
    a.messages.every((m, i) => sameTurn(m, b.messages[i]))
  );
}

const maxTurns = 200,
  maxChars = 1_600_000;
function characters(rows: Message[]) {
  return rows.reduce((n, m) => n + m.text.length, 0);
}

// Cursors belong to individual wire records, never to the merged Markdown.
export function pageCursor(messages: Message[], before: boolean) {
  if (!messages.length) return {};
  return before ? { before: messages[0].id } : { after: messages.at(-1)!.id };
}

export function combine(old: History, page: History, earlier: boolean): History {
  const [left, right] = earlier ? [page, old] : [old, page];
  const messages = [...left.messages, ...right.messages];
  if (new Set(messages.map((t) => t.id)).size !== messages.length)
    throw new Error('记录已变化，请重新定位');
  let chars = characters(messages);
  let more = left.more,
    newer = right.newer;
  // Evict from the far edge. Keep at least one previous record as a scroll anchor.
  while (
    messages.length > page.messages.length + 1 &&
    (messages.length > maxTurns || chars > maxChars)
  ) {
    chars -= (earlier ? messages.pop()! : messages.shift()!).text.length;
    if (earlier) newer = true;
    else more = true;
  }
  return { messages, more, newer, warning: page.warning, limited: old.limited || page.limited };
}

// Replace the whole overlap, including a still-growing final answer. Keep
// older pages only where an ID or consecutive part indices prove continuity.
export function mergeLatest(old: History | undefined, page: History) {
  const first = page.messages[0];
  if (!old || old.newer || !first || !page.more) return page;
  let cut = old.messages.findIndex((t) => t.id === first.id);
  if (cut < 0 && first.part) {
    const prev = old.messages.at(-1)?.part;
    if (prev && prev.id === first.part.id && prev.index + 1 === first.part.index)
      cut = old.messages.length;
  }
  if (cut < 0) return page;
  return combine({ ...old, messages: old.messages.slice(0, cut) }, page, false);
}

export function missingQuestion(data: History) {
  return data.more && data.messages.length >= 36 && !data.messages.some((t) => t.role === 'user');
}

type Prefetch = { cursor: ReturnType<typeof pageCursor>; limit: number; partId?: string };

export function planPrefetch(data: History, mode: Mode, question?: string): Prefetch | undefined {
  const { messages } = data;
  if (!messages.length) return;
  const head = messages[0].part,
    tail = messages.at(-1)?.part;
  const start = mode !== 'after' && data.more && head && head.index > 0;
  const missing = start
    ? head.index
    : mode !== 'before' && data.newer && tail
      ? tail.count - tail.index - 1
      : 0;
  // A single turn with many tool calls can fill the entire page. Fetch
  // towards the prompt on open, or towards its answer on an outline jump.
  const back =
    !missing && mode !== 'around' && mode !== 'before' && mode !== 'after' && missingQuestion(data);
  const forward =
    !missing &&
    question &&
    data.newer &&
    !messages
      .slice(messages.findIndex((t) => t.id === question) + 1)
      .some((t) => t.role === 'user' && !t.part?.index);
  if (!missing && !back && !forward) return;
  const before = !!(start || back);
  const room = Math.floor((maxChars - characters(messages)) / 100_000);
  const limit = Math.min(missing ? Math.min(missing, room) : 40, maxTurns - messages.length, 40);
  if (limit <= 0) return;
  return {
    cursor: pageCursor(messages, before),
    limit,
    partId: missing ? (before ? head : tail)?.id : undefined,
  };
}

export function mergePrefetch(data: History, extra: History, plan: Prefetch) {
  if (
    !extra.messages.length ||
    characters(data.messages) + characters(extra.messages) > maxChars ||
    (plan.partId !== undefined && extra.messages.some((t) => t.part?.id !== plan.partId))
  )
    return;
  // Backfilling a missing prompt must not clear a warning on the current reply.
  return combine(data, { ...extra, warning: extra.warning ?? data.warning }, 'before' in plan.cursor);
}

type Row = Message & { end?: number };

export function joinParts(messages: Message[]) {
  const rows: Row[] = [];
  for (const turn of messages) {
    const last = rows.at(-1),
      part = turn.part;
    if (part && last?.part?.id === part.id && last.role === turn.role && last.end === part.index - 1) {
      last.text += turn.text;
      last.end = part.index;
      last.part = { ...last.part, count: part.count };
    } else rows.push({ ...turn, end: part?.index });
  }
  return rows;
}
