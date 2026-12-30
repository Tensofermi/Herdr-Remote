import type { Pane as WirePane } from './wire.generated';

// Display-only metadata. Sending, focus and close still use the authoritative
// target, raw agent_status and server-side process/session checks.
export type Pane = WirePane & { stale?: boolean; finishedUntil?: number; firstPrompt?: string; fresh?: boolean; previousConfirmed?: boolean };

export const working = (p: Pane) => !p.stale && ['working', 'busy', 'running'].includes(p.agent_status || '');

export function activity(p: Pane) {
  if (p.stale || !p.agent) return 'unknown';
  if (working(p)) return 'working';
  if (p.agent_status === 'blocked') return 'blocked';
  if (p.agent_status === 'done' || (p.agent_status === 'idle' && p.finishedUntil)) return 'done';
  return p.agent_status === 'idle' ? 'idle' : 'unknown';
}

export const activityText = {
  working: '工作中',
  blocked: '等待回答',
  done: '刚完成',
  idle: '空闲',
  unknown: '未知',
};

// Herdr keeps done until native focus. Only a transition directly to idle
// needs a local cue. A new turn replaces it, even inside the five seconds.
export function annotate(rows: WirePane[], previous: Pane[], now: number): Pane[] {
  const old = new Map(previous.map(p => [p.pane_id, p]));
  return rows.map(p => {
    const before = old.get(p.pane_id);
    let finishedUntil: number | undefined;
    if (
      before && !before.stale && p.agent_status === 'idle' && p.agent && p.binding &&
      p.terminal_id === before.terminal_id && p.agent === before.agent &&
      p.binding === before.binding && p.processBinding === before.processBinding &&
      p.sessionId === before.sessionId
    ) {
      if (p.just_finished || activity(before) === 'working') finishedUntil = now + 5000;
      else if (before.finishedUntil && before.finishedUntil > now) finishedUntil = before.finishedUntil;
    }
    return { ...p, stale: false, finishedUntil };
  });
}

export function invalidate(rows: Pane[]) {
  return rows.map(p => ({ ...p, stale: true, can_close: false, finishedUntil: undefined }));
}
