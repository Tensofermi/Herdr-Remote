import { invoke } from '@tauri-apps/api/core';
import { Gauge } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { serverLabel } from './profiles';
import type { QuotaReport } from './wire.generated';

const interval = 10 * 60 * 1000;
function remainingTime(report: QuotaReport) {
  const age = Date.now() - (report.checkedAt ?? 0) * 1000;
  return report.checkedAt && age >= 0 && age < interval ? interval - age : 0;
}
type Mode = 'cache' | 'auto' | 'refresh';
type Snapshot = { gen: number; report?: QuotaReport; busy: boolean; error: string };

// Owned by the connection, not the drawer. Closing the dialog never cancels
// a refresh or creates another request when the user opens it again.
export function useQuota(gen: number, isCurrent: () => boolean) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const manual = useRef<() => void>();
  useEffect(() => {
    if (!gen) {
      setSnapshot(undefined);
      return;
    }
    let active = true, pending = false, timer = 0;
    let report: QuotaReport | undefined;
    const current = () => active && isCurrent();
    const read = async (mode: Mode) => {
      if (!current() || pending || document.hidden) return;
      window.clearTimeout(timer);
      pending = true;
      setSnapshot({gen, report, busy: true, error: ''});
      let delay = interval;
      let error = '';
      try {
        const fetchReport = async (mode: Mode): Promise<QuotaReport> =>
          JSON.parse(await invoke<string>('herdr_quota', {gen, mode}));
        let next = await fetchReport(mode);
        if (!current()) return;
        if (mode === 'cache' && !remainingTime(next) && !document.hidden) {
          if (next.providers.length) report = next;
          setSnapshot({gen, report, busy: true, error: ''});
          next = await fetchReport('auto');
          if (!current()) return;
        }
        // Another device may have populated this snapshot several minutes ago.
        // Allow a second for rounding, and avoid rapid retries on clock skew.
        const remaining = remainingTime(next);
        if (remaining) delay = remaining + 1000;
        if (next.providers.length) report = next;
      } catch {
        error = 'quota_unavailable';
      } finally {
        pending = false;
        if (current()) {
          setSnapshot({gen, report, busy: false, error});
          if (!document.hidden) timer = window.setTimeout(() => void read('auto'), delay);
        }
      }
    };
    const visibility = () => {
      if (document.hidden) window.clearTimeout(timer);
      else void read('cache');
    };
    manual.current = () => void read('refresh');
    document.addEventListener('visibilitychange', visibility);
    // Scheduling also lets the first mount cancel cleanly under StrictMode.
    timer = window.setTimeout(visibility, 0);
    return () => {
      active = false;
      manual.current = undefined;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [gen]);
  const data = snapshot?.gen === gen ? snapshot : undefined;
  return {
    report: data?.report, busy: data?.busy ?? true, error: data?.error ?? '',
    refresh: () => manual.current?.(),
  };
}

export function QuotaButton({open, disabled}: {open: () => void; disabled: boolean}) {
  const label = serverLabel();
  return <button type="button" className="hd-quota-entry" aria-label="查看账号额度" aria-haspopup="dialog"
    title={label+' · 查看账号额度'} onClick={open} disabled={disabled}>
    <b>{label}</b>
    <small>默认会话<span><Gauge size={14} aria-hidden/>额度</span></small>
  </button>;
}
