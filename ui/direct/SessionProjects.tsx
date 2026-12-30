import { ChevronRight, Folder, FolderOpen, FolderPlus, Workflow, MoreHorizontal, X } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import { valid, type Projects, type Project } from './projectSync';
import './projects.css';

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
      <button type="button" aria-label="可视化" title="查看项目可视化" onClick={()=>projects.showChart()}>可视化</button>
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
    {project.id && <button type="button" aria-label={'查看可视化 '+project.name} title="查看可视化"
      onClick={()=>projects.showChart(project.id)}><Workflow size={17}/></button>}
    {project.id && <button type="button" aria-label={'管理项目 '+project.name} title="管理项目"
      onClick={()=>projects.setEditor(project)}><MoreHorizontal size={18}/></button>}
  </div>;
}

export function ProjectEditor({projects}: {projects:Projects}) {
  const editor = projects.editor!;
  const creating = editor === 'new';
  const importing = editor === 'import';
  const dialog = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState(typeof editor==='string' ? '' : editor.name);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState('');
  const text = name.trim();
  const duplicate = projects.groups.some(g => (typeof editor==='string' || g.id!==editor.id) && g.name.toLowerCase() === text.toLowerCase());
  const invalid = duplicate ? '这个项目名称已使用' : text && !valid(text) ? '请输入 48 个字符以内的单行名称' : '';
  const title = importing ? '同步本机项目' : creating ? '新建项目' : confirm ? '解散项目' : '管理项目';
  function dismiss() {
    if (projects.saving) return;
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
    <form onSubmit={async e=>{
      e.preventDefault();
      if (projects.saving || (!importing && !confirm && (!text || invalid))) return;
      setError(await projects.apply(confirm || importing ? null : text));
    }}>
      <header><FolderPlus size={19}/><b>{title}</b>
        <button type="button" aria-label="关闭项目编辑" onClick={dismiss}><X size={18}/></button>
      </header>
      {importing ? <p>将本机旧版项目名称、会话归属和组内顺序发到当前服务器。同名项目合并，已有归属优先。置顶、备注和草稿仍留在本机。</p>
        : confirm && typeof editor!=='string' ? <p>解散「{editor.name}」后，所有设备上的会话将移回未分组，终端继续运行。图表会解除绑定，文件保留在服务器上。</p> : <>
        <label>项目名称<input type="text" aria-label="项目名称" autoComplete="off" maxLength={96}
          placeholder="例如，论文写作" value={name} onChange={e=>setName(e.target.value)}/></label>
        <small>项目和图表会同步到连接此服务器账号的所有设备。</small>
      </>}
      {(error || (!confirm && invalid)) && <p role="alert">{error || invalid}</p>}
      <footer>
        {!importing && !creating && !confirm && <button type="button" className="hd-dissolve" onClick={()=>setConfirm(true)}>解散项目</button>}
        <button type="button" onClick={dismiss}>取消</button>
        <button type="submit" className={confirm?'hd-dissolve':''} disabled={projects.saving || (!importing && !confirm && (!text || !!invalid))}>
          {projects.saving ? '保存中…' : importing ? '合并到服务器' : creating ? '创建' : confirm ? '确认解散' : '保存'}
        </button>
      </footer>
    </form>
  </dialog>;
}
