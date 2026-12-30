import { invoke } from '@tauri-apps/api/core';
import { useEffect, useRef, useState } from 'react';
import type { Pane } from './agentStatus';
import { scope } from './profiles';
export const terminalKey = (p: Pane) => JSON.stringify([p.pane_id, p.terminal_id]);
export type Project = { id: string; name: string; collapsed: boolean; members: string[] };
type Layout = { grouped: boolean; groups: Project[] };
const ungrouped = '未分组';
export const valid = (name: string) => name && name === name.trim() && Array.from(name).length <= 48 &&
  !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(name);

function readLayout(key: string): Layout {
  try {
    const data = JSON.parse(localStorage.getItem(key) || 'null');
    const ids = new Set<string>(), members = new Set<string>();
    if (typeof data?.grouped === 'boolean' && Array.isArray(data.groups) && data.groups.length &&
        data.groups.every((g: Project, i: number) => {
          if (!g || typeof g.id !== 'string' || ids.has(g.id) || typeof g.name !== 'string' ||
              !valid(g.name) || typeof g.collapsed !== 'boolean' || !Array.isArray(g.members) ||
              (i === data.groups.length-1 ? g.id !== '' || g.name !== ungrouped : !g.id)) return false;
          ids.add(g.id);
          for (const id of g.members) {
            if (typeof id !== 'string' || members.has(id)) return false;
            members.add(id);
          }
          return true;
        })) return data;
  } catch { /* Keep all terminals accessible if local preferences are damaged. */ }
  // Adopt the previous sidebar order for the ungrouped section on upgrade.
  let order: string[] = [];
  try {
    const ids = JSON.parse(localStorage.getItem('herdr.order.' + scope()) || '[]');
    if (Array.isArray(ids) && ids.every(id => typeof id === 'string')) order = [...new Set<string>(ids)];
  } catch { /* Fall back to the server order. */ }
  return {grouped:true, groups:[{id:'', name:ungrouped, collapsed:false, members:order}]};
}

type Shared = Omit<Project,'collapsed'>;
type Index = {revision:number; groups:Shared[]; conflict:boolean};
export type Track = {revision:string; text:string; conflict:boolean};
type ReadIndex = {op:'read'} | {op:'save'; revision:number; groups:Shared[]};
type ReadTrack = {op:'track'; id:string} | {op:'saveTrack'; id:string; revision:string; text:string};

export function requestProjects(gen:number, request:ReadTrack):Promise<Track>;
export function requestProjects(gen:number, request:ReadIndex):Promise<Index>;
export async function requestProjects(gen:number, request:ReadIndex|ReadTrack) {
  return JSON.parse(await invoke<string>('herdr_projects',{gen,request}));
}

function memberKey(p:Pane) {
  if (p.binding && p.agent && ['codex','claude','agy'].includes(p.agent) && p.sessionId &&
      /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(p.sessionId)) {
    return 's:'+p.agent+':'+p.sessionId.toLowerCase();
  }
  return terminalKey(p);
}

const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)),
  b=>b.toString(16).padStart(2,'0')).join('');
type Preferences = {grouped:boolean; collapsed:string[]; order:string[]; imported:boolean};
function preferences(key:string, legacy:Layout):Preferences {
  try {
    const p = JSON.parse(localStorage.getItem(key) || 'null');
    const strings = (v:unknown) => Array.isArray(v) && v.every(i=>typeof i==='string');
    if (typeof p?.grouped==='boolean' && typeof p.imported==='boolean' &&
        strings(p.collapsed) && strings(p.order)) return p;
  } catch { /* Corrupt device preferences cannot change shared assignments. */ }
  const last = legacy.groups.at(-1)!;
  return {grouped:legacy.grouped, collapsed:last.collapsed ? [''] : [], order:last.members, imported:false};
}

// Read only while this connection's sidebar (or its chart) is mounted.
export function usePolling(refresh:()=>void, ms:number) {
  const latest = useRef(refresh);
  latest.current = refresh;
  useEffect(()=>{
    const tick = () => { if (!document.hidden) latest.current(); };
    tick();
    const timer = window.setInterval(tick,ms);
    window.addEventListener('focus',tick);
    document.addEventListener('visibilitychange',tick);
    return ()=>{
      window.clearInterval(timer);
      window.removeEventListener('focus',tick);
      document.removeEventListener('visibilitychange',tick);
    };
  },[ms]);
}

export function useSessionProjects(gen:number, panes:Pane[],
  isCurrent:()=>boolean, notice:(text:string)=>void) {
  const [owner] = useState(scope);
  const key = 'herdr.projects.v2.' + owner;
  const [legacy] = useState(()=>readLayout('herdr.projects.v1.' + owner));
  const [local,setLocal] = useState(()=>preferences(key,legacy));
  const [index,setIndex] = useState<Index>();
  const [error,setError] = useState('');
  const [saving,setSaving] = useState(false);
  const [editor,setEditor] = useState<(Project & {dissolve?:boolean})|'new'|'import'>();
  const [chart,setChart] = useState<string>();
  const mounted = useRef(false);
  const request = useRef(0);
  const reading = useRef(false);
  const writing = useRef(false);
  const localRef = useRef(local);
  const active = () => mounted.current && isCurrent() && scope()===owner;
  useEffect(()=>{
    mounted.current=true;
    return ()=>{mounted.current=false;request.current++;reading.current=false;};
  },[]);
  async function refresh() {
    if (!active() || writing.current || reading.current) return;
    const n = ++request.current;
    reading.current=true;
    try {
      const next = await requestProjects(gen,{op:'read'});
      if (!active() || request.current!==n) return;
      setIndex(prev=>prev?.revision===next.revision ? prev : next);
      setError('');
    } catch {
      if (active() && request.current===n) setError('项目同步失败，点击重试');
    } finally {
      if (request.current===n) reading.current=false;
    }
  }
  usePolling(refresh,8000);

  function preference(update:(p:Preferences)=>Preferences) {
    if (!active()) return;
    const next = update(localRef.current);
    setLocal(next);
    localRef.current=next;
    try { localStorage.setItem(key,JSON.stringify(next)); }
    catch { notice('本机视图偏好无法写入，请检查存储空间。'); }
  }
  const shared = index?.groups ?? [];
  const groups = [...shared,{id:'',name:ungrouped,members:local.order}]
    .map(g=>({...g,collapsed:local.collapsed.includes(g.id)}));
  const positions = new Map<string,{group:string;rank:number}>();
  // An entry in the local ungrouped order must never supersede a shared match.
  for (const g of [...groups].reverse()) {
    g.members.forEach((key,rank)=>positions.set(key,{group:g.id,rank}));
  }
  const position = (p:Pane)=>positions.get(memberKey(p)) ?? positions.get(terminalKey(p));
  const live = new Map(panes.map(p=>[terminalKey(p),memberKey(p)]));
  const resolve = (key:string)=>live.get(key) ?? key;

  async function save(next:Shared[], committed?:(revision:number)=>void) {
    if (!active() || !index || writing.current) return '项目同步中，请稍后重试。';
    writing.current=true;
    request.current++;
    reading.current=false;
    setSaving(true);
    try {
      const result = await requestProjects(gen,{op:'save',revision:index.revision,groups:next});
      if (!active()) return '连接已切换。';
      setIndex(result);
      setError('');
      if (!result.conflict) committed?.(result.revision);
      return result.conflict ? '其他设备已修改项目，请核对后重试。' : '';
    } catch {
      return '项目保存未确认，请刷新核对后重试。';
    } finally {
      writing.current=false;
      if (active()) setSaving(false);
    }
  }

  // Send the existing records in a different order. Never serialize local
  // collapse flags or rebuild membership from the currently visible panes.
  async function reorder(ids:string[], committed:(revision:number)=>void) {
    const records = new Map(shared.map(g=>[g.id,g]));
    if (ids.length!==records.size || new Set(ids).size!==ids.length || ids.some(id=>!records.has(id))) {
      return '项目列表已更新，请重新排序。';
    }
    return save(ids.map(id=>records.get(id)!),committed);
  }

  async function move(p:Pane, destination:string|null, order?:string[]) {
    const id = terminalKey(p);
    const member = memberKey(p);
    const from = position(p)?.group ?? '';
    if (destination!==null && !groups.some(g=>g.id===destination)) return false;
    if (!order && from===destination) return true;
    // A restored conversation can use a new terminal. Only retire terminal-only
    // entries on close, retaining durable session membership.
    if (destination===null && member!==id && !positions.get(id)?.group) return true;
    if (destination || from) {
      const placed = new Set(order?.map(resolve) ?? [member]);
      const next = shared.map(g=>{
        if (g.id!==destination) {
          return {...g,members:g.members.filter(k=>k!==id && (destination===null || k!==member))};
        }
        // Replace only the slots dragged on this device. Keep offline members
        // and the other pin class in their existing relative order.
        const queue=[...placed];
        let slot=0;
        const members:string[]=[];
        for (const k of g.members) {
          if (!placed.has(resolve(k))) members.push(k);
          else if (slot<queue.length) members.push(queue[slot++]);
        }
        return {...g,members:[...members,...queue.slice(slot)]};
      });
      const issue = await save(next);
      if (issue) { if (active()) notice(issue); return false; }
    }
    preference(pref=>{
      const keys = new Set(order ?? [id]);
      const rest = pref.order.filter(k=>destination==='' ? !keys.has(k) : k!==id);
      return {...pref,collapsed:pref.collapsed.filter(k=>k!==destination),
        order:destination!=='' ? rest : order ? [...order,...rest] : [...rest,id]};
    });
    return true;
  }

  async function apply(name:string|null) {
    if (!editor) return '请重新选择项目。';
    let next:Shared[];
    if (editor==='import') {
      next = shared.map(g=>({...g,members:[...g.members]}));
      const assigned = new Set(next.flatMap(g=>g.members.map(resolve)));
      for (const group of legacy.groups.slice(0,-1)) {
        let target = next.find(g=>g.name.toLowerCase()===group.name.toLowerCase());
        if (!target) {
          target={id:newId(),name:group.name,members:[]};
          next.push(target);
        }
        for (const k of group.members.map(resolve)) {
          if (!assigned.has(k)) { target.members.push(k); assigned.add(k); }
        }
      }
    } else if (editor==='new') {
      if (!name) return '请输入项目名称。';
      next=[{id:newId(),name,members:[]},...shared];
    } else {
      const latest = shared.find(g=>g.id===editor.id);
      if (!latest || latest.name!==editor.name || (!name && latest.members.join()!==editor.members.join())) {
        return '其他设备已修改项目，请关闭并重新选择。';
      }
      next = name ? shared.map(g=>g.id===editor.id ? {...g,name} : g)
        : shared.filter(g=>g.id!==editor.id);
    }
    const issue = await save(next);
    if (issue) return issue;
    if (editor==='import') preference(p=>({...p,imported:true}));
    else if (!name && typeof editor!=='string') preference(p=>({...p,collapsed:p.collapsed.filter(k=>k && k!==editor.id)}));
    setEditor(undefined);
    return '';
  }

  return {
    gen,active,refresh,saving,error,ready:!!index,grouped:local.grouped,groups,position,
    move,editor,setEditor,apply,chart,setChart,canImport:legacy.groups.length>1 && !local.imported,
    revision:index?.revision,reorder,
    view:(grouped:boolean)=>preference(p=>({...p,grouped})),
    toggle:(id:string)=>preference(p=>({...p,collapsed:p.collapsed.includes(id)
      ? p.collapsed.filter(k=>k!==id) : [...p.collapsed,id]})),
  };
}
export type Projects = ReturnType<typeof useSessionProjects>;
