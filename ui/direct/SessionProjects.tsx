import { ChevronRight, Folder, FolderOpen, FolderPlus, MoreHorizontal, X } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import type { Pane } from './agentStatus';
import { scope } from './profiles';
import './projects.css';

// Match local pins and ordering. A terminal keeps its project when an agent
// gains a conversation ID or exits to its shell. Never store a draft or binding.
export const terminalKey = (p: Pane) => JSON.stringify([p.pane_id, p.terminal_id]);
type Project = { id: string; name: string; collapsed: boolean; members: string[] };
type Layout = { grouped: boolean; groups: Project[] };
const ungrouped = '未分组';
const valid = (name: string) => name && name === name.trim() && Array.from(name).length <= 48 &&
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

export function useSessionProjects(isCurrent: () => boolean, notice: (text: string) => void) {
  const [key] = useState(() => 'herdr.projects.v1.' + scope());
  const [layout, setLayout] = useState(() => readLayout(key));
  const [editor, setEditor] = useState<Project | 'new'>();
  const {groups, grouped} = layout;
  const positions = new Map<string, {group: string; rank: number}>();
  for (const group of groups) group.members.forEach((id, rank) => positions.set(id, {group:group.id, rank}));
  const position = (p: Pane) => positions.get(terminalKey(p));

  function save(next: Layout) {
    if (!isCurrent() || key !== 'herdr.projects.v1.' + scope()) return false;
    try {
      localStorage.setItem(key, JSON.stringify(next));
      setLayout(next);
      return true;
    } catch {
      notice('无法保存项目，请检查本机存储空间。');
      return false;
    }
  }

  // Keep project ordering independent from the original flat view. Terminals
  // missing from one poll retain their assignment until explicitly moved.
  function move(p: Pane, destination: string | null, order?: string[]) {
    const id = terminalKey(p);
    if (destination !== null && !groups.some(g => g.id === destination)) return false;
    if (!order && (position(p)?.group ?? '') === destination) return true;
    if (destination === null && !positions.has(id)) return true;
    const placed = new Set(order ?? [id]);
    return save({...layout, groups:groups.map(g => {
      if (g.id === destination) {
        const rest = g.members.filter(k => !placed.has(k));
        return {...g, collapsed:false, members:order ? [...order, ...rest] : [...rest, id]};
      }
      return g.members.includes(id) ? {...g, members:g.members.filter(k => k !== id)} : g;
    })});
  }

  function apply(name: string | null) {
    if (!editor) return false;
    let next: Project[];
    if (editor === 'new') {
      if (!name) return false;
      const id = crypto.getRandomValues(new Uint32Array(4)).join('-');
      next = [{id, name, collapsed:false, members:[]}, ...groups];
    } else {
      next = name ? groups.map(g => g.id === editor.id ? {...g, name} : g)
        : groups.filter(g => g.id !== editor.id).map(g => g.id ? g : {...g, collapsed:false});
    }
    if (!save({...layout, groups:next})) return false;
    setEditor(undefined);
    return true;
  }

  return {
    grouped, groups, position, move, editor, setEditor, apply,
    view: (value: boolean) => save({...layout, grouped:value}),
    toggle: (id: string) => save({...layout, groups:groups.map(g => g.id === id ? {...g, collapsed:!g.collapsed} : g)}),
  };
}

export type Projects = ReturnType<typeof useSessionProjects>;

export function UpdateTime({at}: {at:number}) {
  const date = new Date(at);
  const stamp = date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString('zh-CN', {hour:'2-digit',minute:'2-digit',hour12:false})
    : (date.getMonth()+1)+'月'+date.getDate()+'日';
  const full = '更新于 '+date.toLocaleString('zh-CN');
  return <time dateTime={date.toISOString()} title={full} aria-label={full}>{stamp}</time>;
}

export function ViewSwitch({projects, count}: {projects: Projects; count:number}) {
  return <div className="hd-list-tools">
    <h2>当前终端 <span>{count}</span></h2>
    <div className="hd-views" role="group" aria-label="会话视图">
      <button type="button" aria-pressed={projects.grouped} aria-label="项目视图" title="按项目分组"
        onClick={()=>projects.view(true)}>项目</button>
      <button type="button" aria-pressed={!projects.grouped} aria-label="最近更新" title="按更新时间从新到旧排列"
        onClick={()=>projects.view(false)}>最近更新</button>
      <button type="button" disabled title="待开发">待定</button>
    </div>
  </div>;
}

export function ProjectHeader({project, count, projects, searching, active}: {
  project:Project; count:number; projects:Projects; searching:boolean; active:boolean;
}) {
  const expanded = searching || !project.collapsed;
  const Icon = expanded ? FolderOpen : Folder;
  return <div className="hd-project-head" data-project={project.id}>
    <button type="button" aria-label={'项目 '+project.name} aria-expanded={expanded} disabled={searching}
      onClick={()=>projects.toggle(project.id)} title={project.name}>
      <ChevronRight size={15} className="hd-chevron"/><Icon size={17}/>
      <strong>{project.name}</strong>
      {active && !expanded && <i aria-label="包含当前会话"/>}
      <span>{count}</span>
    </button>
    {project.id && <button type="button" aria-label={'管理项目 '+project.name} title="管理项目"
      onClick={()=>projects.setEditor(project)}><MoreHorizontal size={18}/></button>}
  </div>;
}

export function ProjectEditor({projects}: {projects:Projects}) {
  const editor = projects.editor!;
  const creating = editor === 'new';
  const dialog = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState(creating ? '' : editor.name);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState('');
  const text = name.trim();
  const duplicate = projects.groups.some(g => g !== editor && g.name.toLowerCase() === text.toLowerCase());
  const invalid = duplicate ? '这个项目名称已使用' : text && !valid(text) ? '请输入 48 个字符以内的单行名称' : '';
  const title = creating ? '新建项目' : confirm ? '解散项目' : '管理项目';
  function dismiss() {
    if (confirm) setConfirm(false);
    else projects.setEditor(undefined);
  }

  useLayoutEffect(()=>{
    const node = dialog.current!;
    node.showModal();
    node.querySelector('input')?.select();
    return () => node.close();
  }, []);
  useLayoutEffect(()=>{
    const back = (e:Event) => {e.preventDefault(); dismiss();};
    window.addEventListener('herdr-drawer-back',back);
    return () => window.removeEventListener('herdr-drawer-back',back);
  });

  return <dialog className="hd-edit hd-project-dialog" ref={dialog} aria-label={title}
    onTouchStart={e=>e.stopPropagation()} onTouchEnd={e=>e.stopPropagation()}
    onKeyDown={e=>e.stopPropagation()} onCancel={e=>{e.preventDefault();dismiss();}}
    onClick={e=>{e.stopPropagation();if(e.target===e.currentTarget)dismiss();}}>
    <form onSubmit={e=>{
      e.preventDefault();
      if (!confirm && (!text || invalid)) return;
      if (!projects.apply(confirm ? null : text)) setError('无法保存项目，请检查本机存储。');
    }}>
      <header><FolderPlus size={19}/><b>{title}</b>
        <button type="button" aria-label="关闭项目编辑" onClick={dismiss}><X size={18}/></button>
      </header>
      {confirm && !creating ? <p>解散「{editor.name}」后，会话将移回未分组，终端会继续运行。</p> : <>
        <label>项目名称<input type="text" aria-label="项目名称" autoComplete="off" maxLength={96}
          placeholder="例如，论文写作" value={name} onChange={e=>setName(e.target.value)}/></label>
        <small>项目仅保存在本机的当前连接中。</small>
      </>}
      {(error || (!confirm && invalid)) && <p role="alert">{error || invalid}</p>}
      <footer>
        {!creating && !confirm && <button type="button" className="hd-dissolve" onClick={()=>setConfirm(true)}>解散项目</button>}
        <button type="button" onClick={dismiss}>取消</button>
        <button type="submit" className={confirm?'hd-dissolve':''} disabled={!confirm && (!text || !!invalid)}>
          {creating ? '创建' : confirm ? '确认解散' : '保存'}
        </button>
      </footer>
    </form>
  </dialog>;
}
