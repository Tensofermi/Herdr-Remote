import { readWarning } from './readWarnings';
import { scope, launchers, workDir } from './profiles';
import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { ArrowLeft, ArrowUpRight, Check, Folder, History, Plus, RefreshCw, Search, ShieldCheck, TriangleAlert } from 'lucide-react';
import type { Catalog, Kind, Model, Models, Pane, Receipt, Session } from './wire.generated';
import './sessions.css';

export type { Kind } from './wire.generated';
const levels:Record<string,string> = {
  none:'关闭', minimal:'最低', low:'低', medium:'中', high:'高', xhigh:'很高', max:'最大', ultra:'超高', persistent:'持续',
};
type Destination = Pick<Receipt,'paneId'|'terminalId'>;
type Props = {
  gen:number; panes:Pane[]; current?:Pane; history:boolean; initialKind?:Kind;
  refresh:()=>Promise<Pane[]|undefined>; select:(p:Pane)=>boolean;
  blocked:boolean; recovery:LaunchRecovery;
  dismiss:()=>void; notice:(msg:string)=>void;
};

const message = (e:unknown) => e instanceof Error ? e.message : String(e);
type Launch = { requestId:string; kind:Kind; sessionId:string|null };
type Pending = Launch & {
  phase:'sending'|'checking'|'unknown'|Receipt['state'];
  error?:string; target?:Destination; notSent?:boolean;
};
const storageKey=()=>'herdr.pendingLaunch.'+scope();
const samePane=(p:Pane,d:Destination)=>p.pane_id===d.paneId&&p.terminal_id===d.terminalId;
function restoreLaunch():Pending|undefined {
  try {
    const value=JSON.parse(localStorage.getItem(storageKey())||'null');
    if(value && /^[a-f0-9]{32}$/.test(value.requestId) && Object.hasOwn(launchers,value.kind)){
      return {requestId:value.requestId,kind:value.kind,sessionId:value.sessionId,phase:'checking'};
    }
  } catch { /* begin() must be able to save a new receipt before sending. */ }
}
function verified(p:Pane,request:Launch) {
  return p.requestId===request.requestId && p.managed===request.kind && p.launchState==='ready' && !!p.binding &&
    p.agent===launchers[request.kind].agent && (!request.sessionId || p.sessionId===request.sessionId);
}

// This hook outlives both the drawer and each SSH connection. Persist just
// enough to reconcile a lost response. Recovery can only read the pane list.
export function useLaunchRecovery(gen:number,refresh:Props['refresh'],showList:()=>void,isCurrent:()=>boolean) {
  const [pending,setPending]=useState(restoreLaunch);
  const current=useRef(pending);
  const server=useRef(scope());
  const latest=useRef({gen,refresh,showList});
  latest.current={gen,refresh,showList};
  function update(next?:Pending) {
    current.current=next;
    setPending(next);
  }
  function begin(request:Launch) {
    if(!isCurrent()||current.current||latest.current.gen!==gen)return false;
    try { localStorage.setItem(storageKey(),JSON.stringify(request)); }
    catch { throw new Error('无法保存启动凭据，请检查设备存储空间后重试。'); }
    update({...request,phase:'sending'});
    return true;
  }
  function owns(requestId:string) {
    return isCurrent() && latest.current.gen===gen && current.current?.requestId===requestId &&
      current.current.phase==='sending';
  }
  function clear(requestId:string) {
    if(requestId!==current.current?.requestId)return;
    try { localStorage.removeItem(storageKey()); } catch { /* Recheck on the next load. */ }
    update();
  }
  function check(requestId:string,error?:string,receipt?:Receipt) {
    const p=current.current;
    if(!p||p.requestId!==requestId)return;
    update({...p,phase:'checking',error,target:receipt||p.target,notSent:receipt?.state==='not_sent'||p.notSent});
    latest.current.showList();
  }
  useEffect(()=>{
    if(server.current!==scope()){server.current=scope();update(restoreLaunch());}
    const p=current.current;
    if(!gen || !p)return;
    check(p.requestId);
  },[gen]);
  useEffect(()=>{
    if(!gen||!pending||pending.phase!=='checking')return;
    const ticket=pending;
    let timer=0;
    let tries=0;
    let firstUnsent=0;
    let cancelled=false;
    function valid(){
      return !cancelled && isCurrent() && current.current===ticket && gen===latest.current.gen;
    }
    async function lookup(){
      if(!valid())return;
      const list=await latest.current.refresh().catch(()=>undefined);
      if(!valid())return;
      const found=list?.filter(p=>p.requestId===ticket.requestId);
      const p=found?.length===1?found[0]:undefined;
      const match=p && p.managed===ticket.kind && (!ticket.target||samePane(p,ticket.target)) ? p : undefined;
      // A fresh shell can be visible before the launcher has finished its
      // four-second preflight. An early list snapshot is not a rejection.
      const unsent=match?.launchState==='not_sent';
      firstUnsent=unsent ? firstUnsent||Date.now() : 0;
      if(match && (verified(match,ticket)||(unsent&&(ticket.notSent||Date.now()-firstUnsent>4500)))){
        update({...ticket,phase:unsent?'not_sent':'ready',target:{paneId:match.pane_id,terminalId:match.terminal_id},error:undefined});
      } else if(++tries<(ticket.target||ticket.error?4:7)) {
        timer=window.setTimeout(lookup,tries*900);
      } else {
        update(match ? {...ticket,phase:'unconfirmed',target:{paneId:match.pane_id,terminalId:match.terminal_id}} :
          {...ticket,phase:'unknown'});
      }
    }
    // Let the initial pane fetch settle before the first reconnect check.
    timer=window.setTimeout(lookup,300);
    const deadline=window.setTimeout(()=>{if(valid())update({...ticket,phase:'unknown'});},25000);
    return ()=>{cancelled=true;clearTimeout(timer);clearTimeout(deadline);};
  },[gen,pending]);
  return {pending,begin,owns,check,clear};
}
export type LaunchRecovery=ReturnType<typeof useLaunchRecovery>;
export function LaunchStatus({recovery}:{recovery:LaunchRecovery}) {
  const p=recovery.pending;
  if(!p)return null;
  const title={
    sending:'正在提交启动请求…',checking:'正在核对启动结果…',
    ready:'已启动',not_sent:'终端已创建，启动命令未发送',
    unconfirmed:'终端已创建，助手启动状态未确认',unknown:'无法确认启动结果',
  }[p.phase];
  const busy=p.phase==='sending'||p.phase==='checking';
  const uncertain=p.phase==='unknown'||p.phase==='unconfirmed';
  return <section className="hs-status">
    <div role="status"><b>{launchers[p.kind].name} {p.target?.paneId}</b>
      <p>{title}</p>{p.error&&<p>{p.error}</p>}
      {uncertain&&<p>请求不会自动重发。请检查已有终端，再决定是否重新启动。</p>}
    </div>
    {!busy&&<div className="hd-row">
      {uncertain&&<button onClick={()=>recovery.check(p.requestId)}>重新核对</button>}
      <button onClick={()=>recovery.clear(p.requestId)}>{p.phase==='ready'?'知道了':'已核对终端'}</button>
    </div>}
  </section>;
}

async function catalog(gen:number,kind:Kind):Promise<Catalog> {
  const data:Catalog=JSON.parse(await invoke<string>('herdr_catalog',{gen,kind}));
  if(!Array.isArray(data?.sessions))throw new Error('历史列表格式异常');
  return data;
}
function stamp(value:number) {
  if(!value) return '';
  const date=new Date(value*1000);
  if(!Number.isFinite(date.getTime()))return '';
  return date.toLocaleString('zh-CN',{year:'numeric',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false});
}
const workspaceOf=(p:Pane)=>p.workspace_id||p.pane_id.split(':')[0];
export function SessionManager({gen,panes,current,history,initialKind,refresh,select,dismiss,blocked,recovery}:Props) {
  const [kind,setKind]=useState<Kind>(initialKind||'cx');
  const [options,setOptions]=useState<Model[]>([]);
  const [model,setModel]=useState('');
  const [effort,setEffort]=useState('');
  const [modelState,setModelState]=useState<'loading'|'ready'|'error'>('loading');
  const [reloadModels,retryModels]=useState(0);
  const mode=options.find(item=>item.id===model);
  const [resume,setResume]=useState(history);
  const [warning,setWarning]=useState('');
  const [sessions,setSessions]=useState<Session[]>([]);
  const [selected,setSelected]=useState('');
  const [q,search]=useState('');
  const [error,setError]=useState('');
  const [loading,setLoading]=useState(false);
  const [reload,retry]=useState(0);
  const [opening,setOpening]=useState(false);
  const busy=opening||blocked||!!recovery.pending;
  const workspaceIds=Array.from(new Set(panes.map(workspaceOf)));
  const initial=current ? workspaceOf(current) : workspaceIds[0] || '';
  const [workspace,setWorkspace]=useState(initial);
  // The first pane RPC often finishes after this sheet has opened. Never
  // silently retarget an already chosen workspace if it is later removed.
  useEffect(()=>{if(!workspace&&initial)setWorkspace(initial);},[workspace,initial]);
  const pending=useRef(false);
  const mounted=useRef(true);
  const option=launchers[kind];
  // Reuse full pane refreshes while the catalog is open. Never retarget
  // a selection by name, or let a slower catalog reply undo a rename.
  const names=new Map(panes.filter(p=>p.agent===option.agent&&p.sessionId&&p.nameRevision!=null)
    .map(p=>[p.sessionId,p]));
  const results=sessions.map(s=>{
    const live=names.get(s.id);
    return live && (live.nameRevision??-1)>(s.nameRevision??-1) ? {...s,sharedName:live.sharedName} : s;
  }).filter(s=>[s.sharedName,s.title,s.id,s.paneId].join(' ').toLowerCase().includes(q.trim().toLowerCase()));
  const chosen=results.find(s=>s.id===selected);
  const complete=!model||!!mode&&(effort?mode.efforts.includes(effort):!mode.requiresEffort);
  const allowed=complete&&workspaceIds.includes(workspace)&&!busy&&(!resume || (!loading&&!!chosen&&!chosen.busy&&!chosen.paneId));

  function switchKind(next:Kind) {
    if(next===kind)return;
    setKind(next);setModel('');setEffort('');setOptions([]);setModelState('loading');
    setSessions([]);setWarning('');setSelected('');setError('');search('');
  }
  useEffect(()=>{
    let cancelled=false;
    setModelState('loading');
    invoke<string>('herdr_models',{gen,kind}).then(raw=>{
      if(cancelled)return;
      const data:Models=JSON.parse(raw);
      if(!Array.isArray(data.models)||!data.models.length||
        !data.models.every((m:Model)=>m?.id&&m.name&&Array.isArray(m.efforts)))throw new Error();
      setOptions(data.models);setModelState('ready');
    }).catch(()=>{if(!cancelled)setModelState('error');});
    return ()=>{cancelled=true;};
  },[gen,kind,reloadModels]);

  useEffect(()=>{
    mounted.current=true;
    const back=(e:Event)=>{e.preventDefault();if(!pending.current)dismiss();};
    window.addEventListener('herdr-drawer-back',back);
    return ()=>{mounted.current=false;window.removeEventListener('herdr-drawer-back',back);};
  },[]);
  useEffect(()=>{
    let cancelled=false;
    setSessions([]);setWarning('');setSelected('');search('');setError('');
    if(!resume) {setLoading(false);return;}
    setLoading(true);
    catalog(gen,kind).then(data=>{
      if(!cancelled){setSessions(data.sessions);setWarning(readWarning(data.warning));}
    })
      .catch(e=>{if(!cancelled)setError(message(e));})
      .finally(()=>{if(!cancelled)setLoading(false);});
    return ()=>{cancelled=true;};
  },[gen,kind,resume,reload]);

  async function open(existing?:Destination&{id:string}) {
    if(pending.current||busy||(!existing&&!allowed))return;
    pending.current=true;
    setOpening(true);setError('');
    let requestId='';
    try {
      if(existing) {
        const {sessions:rows,warning}=await catalog(gen,kind);
        if(!mounted.current)return;
        setSessions(rows);setWarning(readWarning(warning));
        const live=rows.find(r=>r.id===existing.id);
        if(live?.paneId!==existing.paneId||live.terminalId!==existing.terminalId)
          throw new Error('该历史会话的位置已变化，请核对后重新选择。');
        const fresh=await refresh();
        if(!mounted.current)return;
        const match=fresh?.find(p=>samePane(p,existing));
        if(!match?.binding||match.agent!==option.agent||match.sessionId!==existing.id||
          (match.launchState&&match.launchState!=='ready'))
          throw new Error('无法核实此面板的会话 ID，请刷新历史后重试。');
        if(!select(match))throw new Error('当前操作尚未结束，请稍后重新选择。');
        return;
      }
      const request:Launch={
        requestId:Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,'0')).join(''),
        kind,sessionId:resume?chosen!.id:null,
      };
      if(!recovery.begin(request))throw new Error('请先核对上次启动结果。');
      requestId=request.requestId;
      const receipt:Receipt=JSON.parse(await invoke<string>('herdr_launch',{
        ...request,gen,workspaceId:workspace,model:model||null,effort:effort||null,
      }));
      if(!recovery.owns(requestId))return;
      if(receipt.requestId!==requestId||!receipt.paneId||!receipt.terminalId)throw new Error('启动响应不匹配。');
      if(mounted.current&&receipt.state==='ready'){
        const fresh=await refresh();
        if(!recovery.owns(requestId))return;
        const match=fresh?.find(p=>samePane(p,receipt)&&verified(p,request));
        if(mounted.current&&match&&select(match)){
          recovery.clear(requestId);
          return;
        }
      }
      recovery.check(requestId,undefined,receipt);
      if(mounted.current)dismiss();
    } catch(e) {
      if(!requestId){if(mounted.current)setError(message(e));}
      else if(recovery.owns(requestId)) {
        recovery.check(requestId,message(e));
        if(mounted.current)dismiss();
      }
    } finally {
      // Once a launch has been sent, this form must never be reusable.
      if(!requestId){
        pending.current=false;
        if(mounted.current)setOpening(false);
      }
    }
  }
  function visit(s:Session) {
    if(s.paneId&&s.terminalId){void open({id:s.id,paneId:s.paneId,terminalId:s.terminalId});return;}
    if(!s.busy&&!s.paneId){setSelected(s.id);setError('');}
  }
  return <section className="hs-sheet" aria-label="新建与恢复" role="dialog" aria-modal="true"
    onTouchStart={e=>e.stopPropagation()} onTouchEnd={e=>e.stopPropagation()} onClick={e=>e.stopPropagation()}>
    <header className="hs-heading">
      <button aria-label="返回会话列表" onClick={dismiss} disabled={opening}><ArrowLeft size={22}/></button>
      <strong>{resume?'恢复历史会话':'新建会话'}</strong>
      {resume?<button aria-label="刷新历史" onClick={()=>retry(n=>n+1)} disabled={busy||loading}><RefreshCw size={19} className={loading?'hd-spin':''}/></button>:<span/>}
    </header>
    <div className="hs-scroll">
      <div className="hs-modes">
        <button disabled={busy} aria-pressed={!resume} onClick={()=>setResume(false)}><Plus size={17}/>新建</button>
        <button disabled={busy} aria-pressed={resume} onClick={()=>setResume(true)}><History size={17}/>恢复历史</button>
      </div>
      <div className="hs-harness">
        {(Object.keys(launchers) as Kind[]).map(k=>
          <button key={k} data-kind={k} disabled={busy} aria-pressed={kind===k} onClick={()=>switchKind(k)}>
            <b>{launchers[k].name}</b><code>{k}</code>
          </button>)}
      </div>
      <div className="hs-parent">
        <Folder size={16}/><code>{workDir(kind)}</code>
        <span>工作区</span>
        {workspaceIds.length>1||!!workspace&&!workspaceIds.includes(workspace)?<select aria-label="工作区" disabled={busy} value={workspace} onChange={e=>setWorkspace(e.target.value)}>
          {!workspaceIds.includes(workspace)&&<option value={workspace} disabled>请选择工作区</option>}
          {workspaceIds.map(w=><option key={w}>{w}</option>)}
        </select>:<code>{workspace||'等待工作区'}</code>}
      </div>
      <div className="hs-options">
        <label>模型
          <select aria-label="模型" disabled={busy||modelState!=='ready'} value={model}
            onChange={e=>{setModel(e.target.value);setEffort('');}}>
            <option value="">{modelState==='loading'?'正在读取…':'跟随 '+option.name+' 设置'}</option>
            {options.map(m=><option key={m.id} value={m.id}>{m.name}</option>)}
          </select>
        </label>
        <label>思考强度
          <select aria-label="思考强度" disabled={busy||!mode?.efforts.length} value={effort} onChange={e=>setEffort(e.target.value)}>
            <option value="">{!mode?'先选模型':!mode.efforts.length?'不支持调节':mode.requiresEffort?'请选择强度':'默认'}</option>
            {mode?.efforts.map(l=><option key={l} value={l}>{levels[l]?levels[l]+' · '+l:l}</option>)}
          </select>
        </label>
      </div>
      {modelState==='error'&&<button className="hs-retry" disabled={busy} onClick={()=>retryModels(n=>n+1)}>
        仅可使用默认配置，点此重试<RefreshCw size={15}/>
      </button>}
      {kind==='gm'&&options.some(m=>m.fallback)&&<p className="hs-hint">AGY 在线清单暂不可用，使用已验证的内置选项</p>}
      {resume&&<p className="hs-hint">仅新启动时应用所选配置。点「已打开」直接回到原面板。</p>}
      {!!workspace&&!workspaceIds.includes(workspace)&&<p role="alert">当前工作区已变化，请重新选择。</p>}
      {kind==='gm'&&<p className="hs-warning"><TriangleAlert size={17}/>gm 可能会自动批准工具操作。请确认当前任务和目录可信。</p>}
      {resume?<div className="hs-history">
        <label className="hd-search"><Search size={18}/><input type="search" aria-label="搜索历史" value={q} placeholder="搜索标题或会话 ID" onChange={e=>search(e.target.value)} disabled={busy}/></label>
        <div className="hs-caption">{loading?'正在读取历史…':option.name+' · '+results.length+' 条记录'}</div>
        {warning&&<p role="status">{warning}</p>}
        {!loading&&!error&&!warning&&!results.length&&<p>{q?'没有匹配的记录':'此目录暂无可恢复的会话'}</p>}
        {results.map(s=>{
          const live=!!s.paneId&&!!s.terminalId;
          const disabled=!!s.busy||!!s.paneId;
          return <button key={s.id} data-session-id={s.id} className="hs-item" disabled={busy||(!live&&disabled)}
            aria-pressed={selected===s.id} onClick={()=>visit(s)}>
            <span><b>{s.sharedName||s.title||'未命名会话'}</b>
              <small>{stamp(s.updated)} · {s.id.slice(0,8)}…{s.id.slice(-4)}</small></span>
            {live?<em>已打开<ArrowUpRight size={15}/></em>:disabled?<em>占用中</em>:selected===s.id?<Check size={20}/>:<i/>}
          </button>;
        })}
      </div>:<div className="hs-blurb">
        <ShieldCheck size={21}/>
        <div><b>独立标签页</b><p>在已有工作区运行 <code>{kind}</code>，保留电脑当前焦点。此设备只能关闭自己创建的空闲终端。</p></div>
      </div>}
    </div>
    <footer>
      {error&&<p role="alert">{error}</p>}
      {chosen&&<small>已选择 · {chosen.sharedName||chosen.title||chosen.id}</small>}
      <button className="hs-primary" onClick={()=>open()} disabled={!allowed}>
        {busy?'正在处理…':resume?'恢复选中会话':'开始新会话'}
      </button>
    </footer>
  </section>;
}
