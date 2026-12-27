import { useLayoutEffect, useRef, useState, type PointerEvent as ReactPointer } from 'react';
import { GripVertical } from 'lucide-react';
import { scope } from './profiles';
import { pinned } from './SessionNames';
import type { Pane } from './agentStatus';

// Like pins, ordering belongs to a terminal in a local connection profile.
// Never change the server list, the active pane, or the identity used for input.
const key = (p: Pane) => JSON.stringify([p.pane_id, p.terminal_id]);

function readOrder(storage: string): string[] {
  try {
    const ids = JSON.parse(localStorage.getItem(storage) || '[]');
    if (Array.isArray(ids) && ids.every(id => typeof id === 'string')) return ids;
  } catch { /* Fall back to Herdr order if local preferences are unreadable. */ }
  return [];
}

export function useSessionOrder(panes: Pane[], disabled: boolean, isCurrent: () => boolean,
  notice: (message: string) => void) {
  const storage = 'herdr.order.' + scope();
  const [saved, setSaved] = useState(() => readOrder(storage));
  const drag = useRef<(() => void) | null>(null);
  const suppressClick = useRef(false);
  const rank = new Map(saved.map((id, i) => [id, i]));
  const rows = panes.map(p => ({p, pin: pinned(p), rank: rank.get(key(p)) ?? saved.length}));
  rows.sort((a,b) => Number(b.pin) - Number(a.pin) || a.rank - b.rank);
  const split = rows.filter(row => row.pin).length;
  const signature = JSON.stringify(rows.map(({p,pin}) => [key(p), pin, p.binding]));
  // Status-only polls are harmless. If the group or identity changes mid-drag,
  // discard the preview instead of applying an old index to a different pane.
  useLayoutEffect(() => () => drag.current?.(), [signature, disabled, storage]);

  function move(from: number, to: number) {
    if (disabled || !isCurrent() || storage !== 'herdr.order.' + scope() || from === to ||
        !rows[to] || rows[from].pin !== rows[to].pin) return;
    const ids = rows.map(({p}) => key(p));
    ids.splice(to, 0, ...ids.splice(from, 1));
    try {
      localStorage.setItem(storage, JSON.stringify(ids));
      setSaved(ids);
    } catch { notice('无法保存会话顺序，请检查本机存储空间。'); }
  }

  function controls(from: number, title: string) {
    const [first, last] = from < split ? [0, split-1] : [split, rows.length-1];
    const locked = disabled || first === last;
    function start(e: ReactPointer<HTMLDivElement>) {
      if (drag.current || !e.isPrimary || e.button !== 0) return;
      suppressClick.current = false;
      if (locked) return;
      const button = (e.target as Element).closest('button');
      if (!button || (!button.matches('.hd-grip') &&
          !(e.pointerType === 'mouse' && button.matches('[data-pane-id]')))) return;
      const list = e.currentTarget.parentElement!;
      const nodes = [...list.querySelectorAll<HTMLElement>('.hd-option')];
      if (nodes[from] !== e.currentTarget) return;
      drag.current = track(e.nativeEvent, button, list, nodes, from, first, last, (to, moved) => {
        drag.current = null;
        suppressClick.current = moved;
        move(from, to);
      });
    }
    const grip = <button type="button" className="hd-grip" disabled={locked}
      aria-label={'调整会话顺序 ' + title + ' ' + rows[from].p.pane_id} aria-keyshortcuts="ArrowUp ArrowDown"
      title="拖动排序，也可用上下方向键" onContextMenu={e=>e.preventDefault()}
      onClick={() => notice('按住六点手柄上下拖动，或使用方向键。在置顶和普通会话内分别排序。')}
      onKeyDown={e=>{
        if (drag.current || !['ArrowUp', 'ArrowDown'].includes(e.key)) return;
        e.preventDefault();
        const to = from + (e.key === 'ArrowUp' ? -1 : 1);
        if (to < first || to > last) return;
        move(from, to);
        const handle = e.currentTarget;
        requestAnimationFrame(() => {
          if (document.activeElement === document.body) handle.focus({preventScroll:true});
          handle.scrollIntoView({block:'nearest'});
        });
      }}>
      <GripVertical size={17} aria-hidden="true"/>
    </button>;
    return {grip, start};
  }

  function ignoreDragClick(e: React.MouseEvent) {
    if (suppressClick.current && e.detail) {
      e.preventDefault();
      e.stopPropagation();
    }
    suppressClick.current = false;
  }
  return {rows: rows.map((row,index) => ({...row,index})), controls, ignoreDragClick};
}

// Keep the captured button in place in the DOM until release. Only the preview
// moves, so a cancelled gesture never needs to undo a write or restore focus.
function track(down: PointerEvent, button: Element, list: HTMLElement, nodes: HTMLElement[],
  from: number, first: number, last: number, done: (to: number, moved: boolean) => void) {
  const id = down.pointerId;
  const source = nodes[from];
  const bounds = list.getBoundingClientRect();
  const boxes = nodes.map(n => n.getBoundingClientRect());
  const initial = list.scrollTop;
  const events = new AbortController();
  const opts = {signal: events.signal};
  let to = from, moved = false, y = down.clientY, frame = 0;

  function preview() {
    const delta = y - down.clientY + list.scrollTop - initial;
    const top = Math.max(boxes[first].top, Math.min(boxes[last].bottom - boxes[from].height,
      boxes[from].top + delta));
    source.style.transform = 'translateY(' + (top - boxes[from].top) + 'px)';
    const center = top + boxes[from].height / 2;
    let next = from;
    while (next > first && center < boxes[next].top) next--;
    while (next < last && center > boxes[next].bottom) next++;
    if (next === to) return;
    to = next;
    const gap = boxes[first+1].top - boxes[first].bottom;
    const shift = boxes[from].height + gap;
    for (let i = first; i <= last; i++) {
      if (i === from) continue;
      const offset = i >= to && i < from ? shift : i <= to && i > from ? -shift : 0;
      nodes[i].style.transform = offset ? 'translateY(' + offset + 'px)' : '';
    }
  }

  function scroll() {
    frame = 0;
    const edge = Math.min(44, bounds.height / 4);
    const speed = Math.min(0, y - bounds.top - edge) + Math.max(0, y - bounds.bottom + edge);
    if (!speed) return;
    const before = list.scrollTop;
    const limit = initial + (speed < 0 ? boxes[first].top - bounds.top : boxes[last].bottom - bounds.bottom);
    if (speed < 0 ? before <= limit : before >= limit) return;
    const step = Math.sign(speed) * Math.min(12, Math.ceil(Math.abs(speed) / 3));
    list.scrollTop = speed < 0 ? Math.max(limit, before + step) : Math.min(limit, before + step);
    if (list.scrollTop === before) return;
    preview();
    frame = requestAnimationFrame(scroll);
  }

  function update(e: PointerEvent) {
    if (e.pointerId !== id) return;
    y = e.clientY;
    if (!moved && Math.hypot(y - down.clientY, e.clientX - down.clientX) < 5) return;
    if (!moved) {
      moved = true;
      list.classList.add('hd-sorting');
      source.classList.add('hd-lifted');
    }
    preview();
    if (!frame) frame = requestAnimationFrame(scroll);
  }

  function finish(commit: boolean) {
    events.abort();
    cancelAnimationFrame(frame);
    if (button.hasPointerCapture(id)) button.releasePointerCapture(id);
    list.classList.remove('hd-sorting');
    source.classList.remove('hd-lifted');
    if (moved) for (const node of nodes) node.style.transform = '';
    done(commit ? to : from, moved);
  }
  const cancel = () => finish(false);
  button.setPointerCapture(id);
  list.addEventListener('pointermove', update, opts);
  list.addEventListener('pointerup', e => {
    if (e.pointerId !== id) return;
    update(e);
    finish(e.clientX >= bounds.left && e.clientX <= bounds.right &&
      e.clientY >= bounds.top - 24 && e.clientY <= bounds.bottom + 24);
  }, opts);
  for (const event of ['pointercancel','lostpointercapture'] as const)
    list.addEventListener(event, e => {if (e.pointerId === id) cancel();}, opts);
  window.addEventListener('herdr-drawer-back', e => {e.preventDefault();cancel();}, opts);
  window.addEventListener('keydown', e => {
    if (e.key === 'Escape') {e.preventDefault(); e.stopImmediatePropagation(); cancel();}
  }, {...opts, capture:true});
  window.addEventListener('resize', cancel, opts);
  window.addEventListener('blur', cancel, opts);
  document.addEventListener('visibilitychange', cancel, opts);
  return cancel;
}
