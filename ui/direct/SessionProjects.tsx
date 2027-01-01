import { ArrowUpDown, ArrowUpToLine, ChevronDown, ChevronRight, ChevronUp, FolderMinus, FolderPlus, GripVertical, MoreHorizontal, Pencil, Workflow, X } from 'lucide-react';
import type { ProjectOrder } from './projectOrder';
import { type KeyboardEvent, type PointerEventHandler, useCallback, useLayoutEffect, useRef, useState } from 'react';
import { valid, type Projects, type Project } from './projectSync';
import './projects.css';

export function UpdateTime({at}: {at:number}) {
  const date = new Date(at);
  const stamp = date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString('zh-CN', {hour:'2-digit',minute:'2-digit',hour12:false})
    : (date.getMonth()+1)+'月'+date.getDate()+'日';
  const full = '最近消息 '+date.toLocaleString('zh-CN');
  return <time dateTime={date.toISOString()} title={full} aria-label={full}>{stamp}</time>;
}

export function ViewSwitch({projects, count, order, searching}: {
  projects:Projects; count:number; order:ProjectOrder; searching:boolean;
}) {
  const {grouped,groups,saving}=projects;
  if (order.arranging) return <div className="hd-list-tools">
    <h2>项目排序</h2>
    <span className="hd-order-status" role="status">{order.message}</span>
    <button type="button" aria-label="取消排序" disabled={saving} onClick={order.cancel}>取消</button>
    <button type="button" className="hd-order-done" aria-label="完成排序" disabled={order.locked}
      onClick={order.finish}>{saving?'保存中…':'完成'}</button>
  </div>;
  return <div className="hd-list-tools">
    <div className="hd-views" role="group" aria-label="会话视图">
      <button type="button" aria-pressed={grouped} aria-label="项目视图" title="按项目分组"
        onClick={()=>projects.view(true)}>项目</button>
      <button type="button" aria-pressed={!grouped} aria-label="最近更新" title="按最近一次提问或回复的时间排列"
        onClick={()=>projects.view(false)}>最近</button>
    </div>
    {grouped && !searching ? <>
      {groups.length>2 && <button type="button" aria-label="整理项目" title="调整项目顺序"
        disabled={!order.sortable} onClick={order.begin}><ArrowUpDown size={15}/>整理</button>}
      <button type="button" aria-label="新建项目" title="新建项目" disabled={order.locked}
        onClick={()=>projects.setEditor('new')}><FolderPlus size={18}/></button>
    </> : <span>{count} 个会话</span>}
  </div>;
}

export function OrderUndo({order}: {order:ProjectOrder}) {
  if (!order.undo || order.arranging) return null;
  return <div className="hd-order-undo">
    <span role="status">已调整项目顺序</span>
    <button type="button" aria-label="撤销排序" onClick={order.undo} disabled={order.locked}>撤销</button>
    <button type="button" aria-label="关闭排序提示" onClick={order.dismiss}><X size={16}/></button>
  </div>;
}

type Row = {project:Project; projects:Projects; order:ProjectOrder; index:number};

function ProjectMenu({project, projects, order, index, dismiss, anchor}:Row & {
  dismiss:()=>void; anchor:HTMLButtonElement;
}) {
  const dialog=useRef<HTMLDialogElement>(null);
  useLayoutEffect(()=>{
    const node=dialog.current!;
    node.showModal();
    const position=()=>{
      const box=anchor.getBoundingClientRect();
      const maxTop=window.innerHeight-node.offsetHeight-8;
      const top=box.bottom+4<=maxTop ? box.bottom+4 : box.top-4-node.offsetHeight;
      node.style.top=Math.max(8,Math.min(top,maxTop))+'px';
      node.style.left=Math.max(8,Math.min(box.right,window.innerWidth-8)-node.offsetWidth)+'px';
    };
    position();
    const back=(e:Event)=>{e.preventDefault();dismiss();};
    window.addEventListener('herdr-drawer-back',back);
    window.addEventListener('resize',position);
    return ()=>{
      window.removeEventListener('herdr-drawer-back',back);
      window.removeEventListener('resize',position);
      node.close();
      if (document.activeElement===document.body) anchor.focus({preventScroll:true});
    };
  },[anchor,dismiss]);
  return <dialog ref={dialog} className="hd-edit hd-project-menu" aria-label={project.name+' 的项目操作'}
    onTouchStart={e=>e.stopPropagation()} onTouchEnd={e=>e.stopPropagation()}
    onKeyDown={e=>e.stopPropagation()} onCancel={dismiss}
    onClick={e=>{e.stopPropagation();dismiss();}}>
    <button type="button" aria-label={'项目流程图 '+project.name}
      onClick={()=>projects.setChart(project.id)}><Workflow size={17}/>项目流程图</button>
    {order.sortable && index>0 && <button type="button" onClick={()=>order.shift(index,0)}>
      <ArrowUpToLine size={17}/>移到最前</button>}
    <button type="button" onClick={()=>projects.setEditor(project)}><Pencil size={16}/>重命名</button>
    <button type="button" className="hd-dissolve" onClick={()=>projects.setEditor({...project,dissolve:true})}>
      <FolderMinus size={17}/>解散项目</button>
  </dialog>;
}

export function ProjectHeader({project, projects, order, index, count, searching, active, start}:Row & {
  count:number; searching:boolean; active:boolean; start:PointerEventHandler<HTMLButtonElement>;
}) {
  const [anchor,setAnchor]=useState<HTMLButtonElement>();
  const dismiss=useCallback(()=>setAnchor(undefined),[]);
  const {id,name}=project;
  const expanded=searching || !project.collapsed;
  const draggable=id && order.sortable;
  const pending=useRef<HTMLButtonElement>();
  // Direct keyboard moves render after the server replies. In the draft,
  // an arrow can become disabled at the boundary. Keep focus on this project.
  useLayoutEffect(()=>{
    const button=pending.current;
    if (!button || projects.saving) return;
    pending.current=undefined;
    if (!button.isConnected || (document.activeElement!==button && document.activeElement!==document.body)) return;
    const target=button.disabled ? button.parentElement?.querySelector<HTMLButtonElement>('.hd-grip') : button;
    target?.focus({preventScroll:true});
    target?.scrollIntoView({block:'nearest'});
  },[index,projects.saving,order.arranging]);
  function step(button:HTMLButtonElement,offset:number) {
    const to=index+offset;
    if (!draggable || to<0 || to>=projects.groups.length-1) return;
    pending.current=button;
    order.shift(index,to);
  }
  function keys(e:KeyboardEvent<HTMLButtonElement>) {
    if (!draggable || (!order.arranging && !e.altKey) || !['ArrowUp','ArrowDown'].includes(e.key)) return;
    e.preventDefault();
    step(e.currentTarget,e.key==='ArrowUp' ? -1 : 1);
  }
  if (order.arranging) return <div className="hd-project-head hd-order-row" data-project={id}>
    {id && <button type="button" className="hd-grip" disabled={order.locked} onPointerDown={start}
      aria-label={'调整项目顺序 '+name} aria-keyshortcuts="ArrowUp ArrowDown" onKeyDown={keys}
      onContextMenu={e=>e.preventDefault()} title="拖动或用上下方向键调整顺序"><GripVertical size={18}/></button>}
    <strong title={name}>{name}</strong>
    {id ? <>
      <button type="button" aria-label={'上移 '+name} disabled={order.locked || !index}
        onClick={e=>step(e.currentTarget,-1)}><ChevronUp size={18}/></button>
      <button type="button" aria-label={'下移 '+name} disabled={order.locked || index===projects.groups.length-2}
        onClick={e=>step(e.currentTarget,1)}><ChevronDown size={18}/></button>
    </> : <span>固定在底部</span>}
  </div>;
  return <div className="hd-project-head" data-project={id} data-active={active}>
    <button type="button" className="hd-project-title" aria-label={'项目 '+name}
      aria-expanded={expanded} disabled={searching} onClick={()=>projects.toggle(id)}
      title={draggable ? name+' · 拖动或按 Alt + ↑ ↓ 排序' : name}
      aria-keyshortcuts={draggable ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
      onPointerDown={draggable ? start : undefined} onKeyDown={keys}>
      <ChevronRight size={16} className="hd-chevron"/>
      {draggable && <GripVertical size={16} className="hd-title-grip"/>}
      <strong>{name}</strong>
      {active && !expanded && <small>当前</small>}
      <span>{count}</span>
    </button>
    {id && <button type="button" className="hd-project-more" aria-label={'管理项目 '+name}
      aria-haspopup="dialog" title="项目流程图和更多操作" disabled={projects.saving}
      onClick={e=>setAnchor(e.currentTarget)}><MoreHorizontal size={18}/></button>}
    {anchor && <ProjectMenu {...{project,projects,order,index,dismiss,anchor}}/>}
  </div>;
}

export function ProjectEditor({projects}: {projects:Projects}) {
  const editor = projects.editor!;
  const creating = editor === 'new';
  const importing = editor === 'import';
  const dialog = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState(typeof editor==='string' ? '' : editor.name);
  const confirm = typeof editor!=='string' && editor.dissolve;
  const [error, setError] = useState('');
  const text = name.trim();
  const duplicate = projects.groups.some(g => (typeof editor==='string' || g.id!==editor.id) && g.name.toLowerCase() === text.toLowerCase());
  const invalid = duplicate ? '这个项目名称已使用' : text && !valid(text) ? '请输入 48 个字符以内的单行名称' : '';
  const title = importing ? '同步本机项目' : creating ? '新建项目' : confirm ? '解散项目' : '重命名项目';
  function dismiss() {
    if (projects.saving) return;
    projects.setEditor(undefined);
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
        <button type="button" onClick={dismiss}>取消</button>
        <button type="submit" className={confirm?'hd-dissolve':''} disabled={projects.saving || (!importing && !confirm && (!text || !!invalid))}>
          {projects.saving ? '保存中…' : importing ? '合并到服务器' : creating ? '创建' : confirm ? '确认解散' : '保存'}
        </button>
      </footer>
    </form>
  </dialog>;
}
