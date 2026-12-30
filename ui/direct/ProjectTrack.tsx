import { Check, FileUp, FolderPlus, Link2, Redo2, RefreshCw, Undo2, Workflow, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { copyText } from '../lib/clipboard';
import { requestProjects, usePolling, type Projects, type Track } from './projectSync';
import { TrackEditor, trackProblem, trackSummary } from './track/TrackEditor';
import './projectTrack.css';

type DocumentState = {
  base:Track; text:string; incoming?:Track;
  past:string[]; future:string[];
};
function opened(base:Track):DocumentState {
  return {base,text:base.text,past:[],future:[]};
}

export function ProjectTrack({projects}: {projects:Projects}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const groups = projects.groups.filter(g=>g.id);
  const id = projects.chart || groups[0]?.id;
  const back = useRef<()=>void>(()=>projects.setChart(undefined));
  useLayoutEffect(()=>{
    const el=dialog.current!;
    el.showModal();
    return ()=>el.close();
  },[]);
  useEffect(()=>{
    if (id && !projects.chart) projects.setChart(id);
    const close = (e:Event)=>{
      if (projects.editor) return;
      e.preventDefault();
      back.current();
    };
    window.addEventListener('herdr-drawer-back',close);
    return ()=>window.removeEventListener('herdr-drawer-back',close);
  });
  return <dialog ref={dialog} className="hd-edit hd-track-dialog" aria-label="项目可视化"
    onCancel={e=>{e.preventDefault();back.current();}}
    onKeyDown={e=>e.stopPropagation()} onClick={e=>e.stopPropagation()}
    onTouchStart={e=>e.stopPropagation()} onTouchEnd={e=>e.stopPropagation()}>
    {id ? <Chart key={id} id={id} projects={projects} back={back}/> : <>
      <div className="hp-top"><Workflow size={19}/><b>可视化</b>
        <button type="button" aria-label="关闭可视化" onClick={()=>projects.setChart(undefined)}><X size={19}/></button>
      </div>
      <section className="hp-empty">
        <Workflow size={40}/>
        <strong>每个项目一张图</strong>
        <p>先创建一个项目，再添加步骤、标记进度或导入 .track 文件。未分组的会话没有图表。</p>
        {projects.error ? <button type="button" onClick={projects.refresh}>{projects.error}</button> :
          !projects.ready ? <span>正在同步项目…</span> :
          <button type="button" className="hp-primary" onClick={()=>projects.setEditor('new')}><FolderPlus size={17}/>新建项目</button>}
        {projects.canImport && <button type="button" disabled={!projects.ready}
          onClick={()=>projects.setEditor('import')}>同步本机项目</button>}
      </section>
    </>}
  </dialog>;
}

function Chart({projects,id,back}: {
  projects:Projects; id:string; back:{current:()=>void};
}) {
  const groups=projects.groups.filter(g=>g.id);
  const present=groups.some(g=>g.id===id);
  const path='~/.local/state/herdr-remote/'+id+'.track';
  const file=useRef<HTMLInputElement>(null);
  const [doc,setDoc]=useState<DocumentState>();
  const [discard,setDiscard]=useState<{next?:string}>();
  const [message,notice]=useState('');
  const [failed,setFailed]=useState('');
  const [saving,setSaving]=useState(false);
  const request=useRef(0);
  const reading=useRef(false);
  const writing=useRef(false);
  const dirty=!!doc && doc.text!==doc.base.text;
  const problem=useMemo(()=>doc && trackProblem(doc.text),[doc?.text]);
  const summary=useMemo(()=>doc && trackSummary(doc.text),[doc?.text]);
  const latest=(n:number)=>projects.active() && request.current===n;
  useEffect(()=>()=>{
    request.current++;
    reading.current=false;
  },[]);
  useEffect(()=>{
    if (!message) return;
    const timer=window.setTimeout(()=>notice(''),3000);
    return ()=>window.clearTimeout(timer);
  },[message]);

  async function refresh() {
    if (!projects.active() || !present || reading.current || writing.current) return;
    const n=++request.current;
    reading.current=true;
    try {
      const remote=await requestProjects(projects.gen,{op:'track',id});
      if (!latest(n)) return;
      setFailed('');
      setDoc(prev=>{
        if (!prev) return opened(remote);
        if (remote.revision===prev.base.revision) return prev.incoming ? {...prev,incoming:undefined} : prev;
        if (prev.text===prev.base.text || prev.text===remote.text) return opened(remote);
        return {...prev,incoming:remote};
      });
    } catch {
      if (latest(n)) setFailed('图表读取失败，请刷新重试。');
    } finally {
      if (latest(n)) reading.current=false;
    }
  }
  usePolling(refresh,5000);

  async function save() {
    if (!projects.active() || writing.current || !doc || !present || doc.incoming || !dirty || problem) return;
    const n=++request.current;
    writing.current=true;
    reading.current=false;
    setSaving(true);
    try {
      const result=await requestProjects(projects.gen,{op:'saveTrack',id,revision:doc.base.revision,text:doc.text});
      if (!latest(n)) return;
      setFailed('');
      if (result.conflict && result.text!==doc.text) setDoc({...doc,incoming:result});
      else setDoc({...doc,base:result});
    } catch {
      if (latest(n)) setFailed('保存未确认，草稿已保留。请刷新核对。');
    } finally {
      writing.current=false;
      if (latest(n)) setSaving(false);
    }
  }

  function change(text:string) {
    if (writing.current) return;
    setDoc(prev=>!prev || text===prev.text ? prev :
      {...prev,text,past:[...prev.past.slice(-39),prev.text],future:[]});
  }
  function undo(redo:boolean) {
    if (!doc) return;
    const {past,future,text}=doc;
    if (redo && future.length) setDoc({...doc,past:[...past,text],text:future[0],future:future.slice(1)});
    if (!redo && past.length) setDoc({...doc,future:[text,...future],text:past.at(-1)!,past:past.slice(0,-1)});
  }
  function leave(next?:string) {
    if (writing.current) return;
    if (dirty) setDiscard({next});
    else projects.setChart(next);
  }
  back.current=()=>discard ? setDiscard(undefined) : leave();

  async function importFile(input:HTMLInputElement) {
    const selected=input.files?.[0];
    input.value='';
    if (!selected) return;
    if (selected.size>128*1024) return notice('文件超过 128 KiB，请精简后再导入。');
    try {
      const text=new TextDecoder('utf-8',{fatal:true}).decode(await selected.arrayBuffer());
      change(text);
      notice('已导入到草稿，保存后同步。');
    } catch { notice('无法读取文件，请选择 UTF-8 文本。'); }
  }
  const blocked=saving || !!discard;
  return <>
    <div className="hp-top">
      <Workflow size={19}/><b>可视化</b>
      <select aria-label="切换项目" value={id} disabled={blocked} onChange={e=>leave(e.target.value)}>
        {!present && <option value={id}>项目已解散</option>}
        {groups.map(g=><option key={g.id} value={g.id}>{g.name}</option>)}
      </select>
      {summary && <span className="hp-count">{summary.done} / {summary.total} 完成</span>}
      <button type="button" className="hp-primary" aria-label="保存图表" onClick={save}
        disabled={!dirty || !!problem || !!doc?.incoming || !present || blocked}>
        <Check size={16}/>{saving?'保存中':'保存'}
      </button>
      <button type="button" aria-label="关闭可视化" disabled={saving} onClick={back.current}><X size={19}/></button>
    </div>
    <div className="hp-tools">
      <span role="status">{!doc ? '读取中…' : dirty ? '未保存' : '已同步'}</span>
      <button type="button" aria-label="撤销" title="撤销" disabled={blocked || !doc?.past.length}
        onClick={()=>undo(false)}><Undo2 size={17}/></button>
      <button type="button" aria-label="重做" title="重做" disabled={blocked || !doc?.future.length}
        onClick={()=>undo(true)}><Redo2 size={17}/></button>
      <button type="button" aria-label="刷新图表" title="刷新图表" disabled={!present || blocked}
        onClick={refresh}><RefreshCw size={16}/></button>
      <button type="button" aria-label="导入文件" title="导入 .track 文件" disabled={!doc || !present || blocked}
        onClick={()=>file.current?.click()}><FileUp size={17}/><span>导入</span></button>
      <input type="file" ref={file} hidden accept=".track,.txt,text/plain" onChange={e=>void importFile(e.target)}/>
      <button type="button" aria-label="复制文件路径" title={'复制服务器文件路径 '+path}
        onClick={async()=>notice(await copyText(path) ? '已复制服务器文件路径，可交给 Agent 编辑。' : path)}>
        <Link2 size={17}/><span>复制文件路径</span>
      </button>
    </div>
    {discard ? <div className="hp-warning" role="alert">
      <span>图表尚未保存，放弃本次修改？</span>
      <button type="button" onClick={()=>setDiscard(undefined)}>继续编辑</button>
      <button type="button" onClick={()=>projects.setChart(discard.next)}>放弃修改</button>
    </div> : !present ? <div className="hp-warning">此项目已在其他设备解散。可从源码复制图表，另存到其他项目。</div>
      : doc?.incoming ? <div className="hp-warning" role="alert">
        <span>服务器上的图表已更新。保留本机修改后，再点保存会覆盖新版。</span>
        <button type="button" onClick={()=>setDoc(opened(doc.incoming!))}>载入新版</button>
        <button type="button" onClick={()=>setDoc({...doc,base:doc.incoming!,incoming:undefined})}>保留我的修改</button>
      </div> : failed && <div className="hp-warning" role="alert">{failed}</div>}
    {message && <div role="status" className="hp-toast">{message}</div>}
    <div className="hp-chart">
      {doc && <TrackEditor value={doc.text} onChange={change} readonly={!present || blocked} notice={notice}/>}
    </div>
  </>;
}
