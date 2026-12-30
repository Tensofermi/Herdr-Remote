import { useLayoutEffect, useRef, type PointerEvent as ReactPointer } from 'react';
import { GripVertical } from 'lucide-react';
import { terminalKey as key, type Projects } from './projectSync';
import { pinned } from './SessionNames';
import type { Pane } from './agentStatus';
import type { ProjectOrder } from './projectOrder';

export function useSessionOrder(panes: Pane[], disabled: boolean, isCurrent: () => boolean,
  notice: (message: string) => void, projects: Projects, projectOrder:ProjectOrder) {
  const drag = useRef<(() => void) | null>(null);
  const suppressClick = useRef(false);
  const {grouped, groups} = projects;
  const lookup = new Map(groups.map(g=>[g.id,g]));
  const rows = panes.map(p => {
    const position = projects.position(p);
    const group = lookup.get(position?.group ?? '')!;
    return {p, group, pin:grouped && pinned(p), rank:position?.rank ?? group.members.length};
  });
  // Stable sorting preserves server order on ties. Never use pins or saved
  // ranks in the recent view, even when both update times are unknown.
  if (grouped) rows.sort((a,b) => Number(b.pin) - Number(a.pin) || a.rank - b.rank);
  else rows.sort((a,b) => (b.p.updatedAt ?? 0) - (a.p.updatedAt ?? 0));
  const pinnedCount = rows.filter(row=>row.pin).length;

  const signature = JSON.stringify([grouped, projects.revision, projectOrder.arranging, projectOrder.displayed.map(g=>[g.id,g.collapsed]),
    rows.map(({p,pin,group}) => [key(p), pin, p.binding, group.id])]);
  // Discard an in-progress gesture if a refresh replaced its source or target.
  useLayoutEffect(() => () => drag.current?.(), [signature, disabled]);

  function startProject(e: ReactPointer<HTMLButtonElement>) {
    if (drag.current || !projectOrder.sortable || !e.isPrimary || e.button!==0) return;
    if (!projectOrder.arranging && e.pointerType!=='mouse') return;
    const button=e.currentTarget;
    const list=button.closest<HTMLElement>('.hd-list')!;
    const nodes=[...list.querySelectorAll<HTMLElement>('.hd-project-head')];
    const from=nodes.indexOf(button.parentElement!);
    if (from<0 || from>=nodes.length-1) return;
    drag.current=track(e.nativeEvent,button,list,nodes,from,(to,moved)=>{
      drag.current=null;
      suppressClick.current=moved;
      if (moved && isCurrent()) projectOrder.shift(from,to);
    },'project');
  }

  function move(from: number, destination: string, target?: number) {
    if (!grouped || disabled || !isCurrent() || target === from) return;
    const source = rows[from];
    // Only reorder the visible peer class in shared projects. A local pin
    // must not move to the top on every other device as a side effect.
    const members = rows.filter(r => r.group.id === destination && r !== source &&
      (!destination || r.pin===source.pin));
    const sameGroup = source.group.id === destination;
    if (target === undefined && sameGroup) return;
    const ids = members.map(({p})=>key(p));
    let at = ids.length;
    if (target !== undefined) {
      const row = rows[target];
      if (row.pin !== source.pin) {
        // Dragging over the other pin class stops at the boundary.
        at = members.filter(r=>r.pin).length;
      } else {
        at = members.indexOf(row) + Number(sameGroup && from < target);
      }
    }
    ids.splice(at, 0, key(source.p));
    void projects.move(source.p, destination, ids);
  }

  function controls(from: number, title: string) {
    if (!grouped) return {};
    const row = rows[from];
    const locked = disabled || (groups.length === 1 && (row.pin ? pinnedCount : rows.length - pinnedCount) === 1);
    function start(e: ReactPointer<HTMLDivElement>) {
      if (drag.current || !e.isPrimary || e.button !== 0) return;
      if (locked) return;
      const button = (e.target as Element).closest('button');
      if (!button || (!button.matches('.hd-grip') &&
          !(e.pointerType === 'mouse' && button.matches('[data-pane-id]')))) return;
      const list = e.currentTarget.parentElement!;
      // Collapsed projects still expose a drop target, but none of their rows.
      const nodes = [...list.querySelectorAll<HTMLElement>('[data-project]')];
      const at = nodes.indexOf(e.currentTarget);
      if (at < 0) return;
      drag.current = track(e.nativeEvent, button, list, nodes, at, (to, moved) => {
        drag.current = null;
        suppressClick.current = moved;
        if (!moved || to === at) return;
        const {project, orderIndex} = nodes[to].dataset;
        move(from, project!, orderIndex === undefined ? undefined : Number(orderIndex));
      });
    }
    const grip = <button type="button" className="hd-grip" disabled={locked}
      aria-label={'调整会话顺序 ' + title + ' ' + rows[from].p.pane_id} aria-keyshortcuts="ArrowUp ArrowDown"
      title="拖到项目名上分组，或用上下方向键排序" onContextMenu={e=>e.preventDefault()}
      onClick={() => notice('按住六点手柄拖到项目名上分组，或在组内上下拖动排序。')}
      onKeyDown={e=>{
        if (drag.current || !['ArrowUp', 'ArrowDown'].includes(e.key)) return;
        e.preventDefault();
        const step = e.key === 'ArrowUp' ? -1 : 1;
        let next = from + step;
        while (rows[next] && rows[next].group !== row.group) next += step;
        if (rows[next]?.pin !== row.pin) return;
        move(from, row.group.id, next);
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
  const resetClick = () => { suppressClick.current = false; };
  return {rows: rows.map((row,index) => ({...row,index})), controls, startProject, ignoreDragClick, resetClick};
}

// Keep the captured button in place in the DOM until release. Only the preview
// moves, so a cancelled gesture never needs to undo a write or restore focus.
function track(down: PointerEvent, button: Element, list: HTMLElement, nodes: HTMLElement[],
  from: number, done: (to: number, moved: boolean) => void, kind:'session'|'project'='session') {
  const id = down.pointerId;
  const source = nodes[from];
  const last = nodes.length - 1;
  const bounds = list.getBoundingClientRect();
  const boxes = nodes.map(n => n.getBoundingClientRect());
  const initial = list.scrollTop;
  const events = new AbortController();
  const opts = {signal: events.signal};
  let to = from, moved = false, y = down.clientY, frame = 0;
  let marker:HTMLElement|undefined;

  function preview() {
    const delta = y - down.clientY + list.scrollTop - initial;
    const top = Math.max(boxes[0].top, Math.min(boxes[last].bottom - boxes[from].height,
      boxes[from].top + delta));
    source.style.transform = 'translateY(' + (top - boxes[from].top) + 'px)';
    const cursor = y + list.scrollTop - initial;
    // Each project spans its heading and all visible children. Show an
    // insertion line between whole projects, never a session drop highlight.
    if (kind==='project') {
      // A heading always accepts a swap. Coming up through a tall project,
      // cross its midpoint before putting the insertion line above it.
      to=from;
      while (to>0 && cursor<=Math.max(boxes[to-1].bottom,(boxes[to-1].top+boxes[to].top)/2)) to--;
      while (to<last-1 && cursor>=boxes[to+1].top) to++;
      marker?.classList.remove('hd-insert-before');
      marker=to===from ? undefined : nodes[to+Number(to>from)];
      marker?.classList.add('hd-insert-before');
      return;
    }
    const next = boxes.findIndex(box => cursor <= box.bottom);
    nodes[to].classList.remove('hd-drop-target');
    to = next < 0 ? last : next;
    if (to !== from) nodes[to].classList.add('hd-drop-target');
  }

  function scroll() {
    frame = 0;
    const edge = Math.min(44, bounds.height / 4);
    const speed = Math.min(0, y - bounds.top - edge) + Math.max(0, y - bounds.bottom + edge);
    if (!speed) return;
    const before = list.scrollTop;
    const limit = initial + (speed < 0 ? boxes[0].top - bounds.top : boxes[last].bottom - bounds.bottom);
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
    nodes[to].classList.remove('hd-drop-target');
    marker?.classList.remove('hd-insert-before');
    source.style.transform = '';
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
  window.addEventListener('herdr-drawer-back', e => {e.preventDefault();cancel();}, {...opts,capture:true});
  window.addEventListener('keydown', e => {
    if (e.key === 'Escape') {e.preventDefault(); e.stopImmediatePropagation(); cancel();}
  }, {...opts, capture:true});
  window.addEventListener('resize', cancel, opts);
  window.addEventListener('blur', cancel, opts);
  document.addEventListener('visibilitychange', cancel, opts);
  return cancel;
}
