import { invoke } from '@tauri-apps/api/core';
import { useRef, useState, type ReactNode } from 'react';
import { kinds, launchers, scope } from './profiles';
import type { Pane } from './agentStatus';
import type { Projects } from './projectSync';
import type { RenameResult } from './wire.generated';

// Local notes and pins belong to one terminal on this device. Never send
// these keys or their values as part of a list request or a migration.
export const panelKey = (p: Pane) => scope() + '/' + p.pane_id + '/' + p.terminal_id;
export const localNote = (p: Pane) => localStorage.getItem('herdr.alias.' + panelKey(p)) || '';
export const pinned = (p: Pane) => localStorage.getItem('herdr.pin.' + panelKey(p)) === '1';

function localSettings(p: Pane, note: string, pin: boolean) {
  const key = panelKey(p);
  for (const [prefix, value] of [['herdr.alias.', note.trim()], ['herdr.pin.', pin ? '1' : '']]) {
    if (value) localStorage.setItem(prefix + key, value);
    else localStorage.removeItem(prefix + key);
  }
}

type Props = {
  gen: number;
  pane: Pane;
  live?: Pane;
  title: string;
  original: string;
  isCurrent: () => boolean;
  refresh: () => Promise<Pane[] | undefined>;
  dismiss: (saved?: boolean) => void;
  pending: { current: boolean };
  confirm?: ReactNode;
  projects?: Projects;
  children: ReactNode;
};

export function SessionNames({ gen, pane, live, title, original, isCurrent, refresh,
  dismiss, pending, confirm, projects, children }: Props) {
  const [note, setNote] = useState(() => localNote(pane));
  const [pin, setPin] = useState(() => pinned(pane));
  const originalGroup = projects?.position(pane)?.group ?? '';
  const [selection, setSelection] = useState<{group:string; base:string}>();
  const group = selection?.group ?? originalGroup;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [reply, setReply] = useState<RenameResult>();
  const [draft, setDraft] = useState<{ text: string; base: number }>();
  const input = useRef<HTMLInputElement>(null);
  const kind = kinds.find(k => launchers[k].agent === pane.agent);
  const stable = kind && pane.binding && pane.sessionId && (!pane.launchState || pane.launchState === 'ready');
  const same = live && live.sessionId === pane.sessionId && live.processBinding === pane.processBinding;
  const available = stable && same && !live.stale && live.nameRevision != null;
  // Remember the revision at the first keystroke. A refresh may replace the
  // server value while the user is typing, but must never replace the draft.
  const current = reply && reply.nameRevision > (live?.nameRevision ?? -1) ? reply : (same ? live : pane);
  const revision = current.nameRevision ?? 0;
  const shared = current.sharedName || '';
  const text = draft?.text ?? shared;
  const changed = text.trim() !== shared;
  const conflict = draft && changed && draft.base !== revision;
  const invalid = Array.from(text.trim()).length > 64 ||
    /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(text);
  const disabled = saving || (changed && (!available || invalid || !!conflict));

  function edit(value: string) {
    setDraft({ text: value, base: draft?.base ?? revision });
    setError('');
  }

  async function save() {
    if (confirm || pending.current || disabled || !isCurrent()) return;
    if (!same) { setError('会话已变化，请重新选择。'); return; }
    pending.current = true;
    setSaving(true);
    setError('');
    try {
      if (changed) {
        const result: RenameResult = JSON.parse(await invoke<string>('herdr_rename', {
          gen, paneId: pane.pane_id, terminalId: pane.terminal_id, binding: pane.binding,
          kind, sessionId: pane.sessionId, name: text.trim(), revision,
        }));
        if (!isCurrent()) return;
        setReply(result);
        void refresh();
        if (result.conflict && result.sharedName !== text.trim()) return;
      }
      try {
        localSettings(pane, note, pin);
        if (projects && selection && group!==originalGroup &&
            (selection.base!==originalGroup || !await projects.move(pane,group))) {
          setSelection(undefined);
          setError('项目已变化或保存失败，请核对后重新选择。');
          return;
        }
      } catch {
        setError('无法保存本机设置，请检查设备存储空间。');
        return;
      }
      dismiss(true);
    } catch (e) {
      if (isCurrent()) {
        setError('共享名称未确认，请核对后再保存。' + String(e));
        void refresh();
      }
    } finally {
      pending.current = false;
      setSaving(false);
    }
  }

  return <form onClick={e => e.stopPropagation()} onSubmit={e => { e.preventDefault(); void save(); }}>
    <b>{title}</b>
    {confirm || <>
      {stable && <div className="hs-names">
        <label>共享名称
          <input type="text" aria-label="共享名称" maxLength={128} placeholder="留空使用本机备注或原标题"
            ref={input} disabled={!available || saving} value={text} onChange={e => edit(e.target.value)}/>
        </label>
        <small>{!same ? '会话已变化，请重新选择。' : !available ? '共享名称暂不可用，可使用本机备注。' :
          '登录同一服务器账号的设备都能看到，恢复对话时保留。'}</small>
        {invalid && <p role="alert">请使用 64 个字符以内的单行名称，不含控制字符。</p>}
        {conflict && available ? <div className="hs-conflict">
          <p role="alert">其他设备已{shared ? '改为「' + shared + '」' : '清除共享名称'}。</p>
          <button type="button" onClick={() => {setDraft(undefined);setError('');}}>采用最新名称</button>
          <button type="button" onClick={() => {setDraft({text, base: revision});setError('');}}>保留我的修改</button>
        </div> : available && !saving && <div>
          {note.trim() && note.trim() !== text.trim() && <button type="button"
            onClick={() => {edit(note.trim());input.current?.focus();}}>使用本机备注</button>}
          {text && <button type="button" onClick={() => edit('')}>清空共享名称</button>}
        </div>}
      </div>}
      <label>本机备注<input aria-label="本机备注" type="text" disabled={saving} placeholder={original}
        value={note} onChange={e => setNote(e.target.value)} maxLength={64}/></label>
      {!stable && pane.agent && <small className="hs-local-only">确认会话 ID 后即可设置共享名称。</small>}
      {projects && projects.groups.length > 1 && <label>所属项目
        <select className="hd-project-select" aria-label="所属项目" value={group} disabled={saving}
          onChange={e=>setSelection({group:e.target.value,base:originalGroup})}>
          {projects.groups.map(g=><option key={g.id} value={g.id}>{g.name}</option>)}
        </select>
      </label>}
      {projects && <label><input type="checkbox" disabled={saving} checked={pin} onChange={e => setPin(e.target.checked)}/> 置顶会话</label>}
      {children}
      {error && <p role="alert">{error}</p>}
      <div className="hd-row">
        <button type="button" className="hd-push" disabled={saving} onClick={()=>dismiss()}>取消</button>
        <button type="submit" disabled={disabled}>{saving ? '保存中…' : changed ? (text.trim() ? '保存共享名称' : '清除共享名称') : '保存'}</button>
      </div>
    </>}
  </form>;
}
