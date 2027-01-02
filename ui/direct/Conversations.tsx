import { ConversationChanges, isNewCommand } from './newConversation';
import { kinds, launchers } from './profiles';
import { readWarning } from './readWarnings';
import { Fragment, memo, useMemo, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { ArrowDown, Check, Copy, History, MoreHorizontal, SquarePen, SquareTerminal, Pin, RefreshCw, Search, Settings2, X } from 'lucide-react';
import { Answer, Viewer } from './Artifacts';
import type { Artifact } from './artifactPaths';
import { QuoteMenu } from './Quote';
import { SessionDialog } from './SessionDialog';
import { copyText } from '../lib/clipboard';
import { QuotaButton } from './Quota';
import { SessionNames, panelKey, localNote } from './SessionNames';
import { OrderUndo, ProjectEditor, ProjectHeader, UpdateTime, ViewSwitch } from './SessionProjects';
import { useSessionProjects } from './projectSync';
import { ProjectTrack } from './ProjectTrack';
import { useProjectOrder } from './projectOrder';
import { useSessionOrder } from './SessionOrder';
import { SessionManager, LaunchStatus, type LaunchRecovery } from './SessionManager';
import type { History as Result, Message as Turn, PaneList } from './wire.generated';
import { activity, activityText, annotate, invalidate, working as isWorking, type Pane } from './agentStatus';
import {
  combine, joinParts, mergeLatest, mergePrefetch, missingQuestion, pageCursor, planPrefetch,
  samePage, sameTurn, type Mode,
} from './historyPages';
import { Outline } from './Outline';
import type { SizeProps } from './FontSize';
import type { Connection } from './connection';
import { Question, agentAddress } from './Question';
import { LiveOutput } from './LiveOutput';
import { SpeechButton } from './Speech';
import { stopSpeech } from './speechPlayer';

export type { Pane } from './agentStatus';
export const identity = (p: Pane) => [panelKey(p),p.agent||'-',p.binding||'-'].join('/')+(p.firstPrompt?'/new/'+p.firstPrompt:'');
// If the selected terminal briefly loses its binding, keep its reader and
// draft keys. Every operation still uses the latest pane record.
const selectedPane = (p:Pane,key:string) => identity(p)===key ||
  (!p.binding && key.startsWith(panelKey(p)+'/'+(p.agent?p.agent+'/':'')));
export const usable = (p?:Pane) => !!p?.binding && !!p.agent && (!p.launchState || p.launchState==='ready');
const awaitingIdentity=(p:Pane)=>!p.binding||!!p.agent&&!usable(p);
export const shellReady = (p?:Pane) => !!p?.binding && !p.agent && !!p.shell && !!p.shell_ready;
export const target = (gen: number, p: Pane) => ({gen, paneId:p.pane_id, terminalId:p.terminal_id,binding:p.binding||null});
export const name = (p: Pane) => ({codex:'Codex', agy:'AGY', claude:'Claude'}[p.agent || ''] || p.agent || '终端');
export const status = (p: Pane) => p.stale ? '未知' : p.agent ? activityText[activity(p)] :
  awaitingIdentity(p) ? '正在核对会话' : shellReady(p) ? '等待命令' : '在线';
export const StatusDot = ({pane}:{pane:Pane}) => <i aria-hidden="true" className="hd-state" data-state={activity(pane)}/>;
const original = (p: Pane) => p.terminal_title_stripped?.trim() || p.cwd?.split('/').pop() || name(p);
export const label = (p:Pane, fallback = original(p)) => p.sharedName || localNote(p) || fallback;

// A closed SSH channel can deliver a late reply before React commits the
// reconnect render. Check the live transport even in that same event loop turn.
export function useAgents(gen: number, isCurrent: () => boolean, transport: {current:Connection|undefined}) {
  // Both terminal modes require a fresh choice after reconnecting.
  const [directGen, setDirectGen] = useState(0);
  const direct = !!gen && gen===directGen;
  const [rows, setList] = useState<Pane[]>([]);
  const bookmarks = useMemo(() => new Map<string,Anchor>(), [gen]);
  const owner = useRef(gen);
  const list = owner.current===gen ? rows : [];
  const sync = useRef({at:0, watching:false});
  const [selected, selectId] = useState('');
  const [error, setError] = useState('');
  const [drawer, setDrawer] = useState(true);
  const [previewFor,preview] = useState('');
  const [loading, setLoading] = useState(false);
  const request = useRef(0);
  const refreshing = useRef(false);
  const last = useRef('');
  const changes=useRef(new ConversationChanges());
  const [launch,setLaunch]=useState<'new'|'history'|'fresh'|null>(null);
  function openNew(){
    setLaunch('fresh');setDrawer(true);
  }
  function returnToPrevious(){
    if (!isCurrent()) return;
    changes.current.cancel();
    void refresh();
  }
  function afterSend(p:Pane,text:string,enter:boolean) {
    if (!isCurrent() || last.current!==identity(p) || (!p.firstPrompt&&!isNewCommand(p,text,enter))) return;
    changes.current.sent(panelKey(p),p,gen);
    const key=identity(p);
    setList(rows=>rows.map(row=>selectedPane(row,key)?
      {...row,binding:undefined,can_close:false,identityReason:p.firstPrompt?'正在核对新对话':'正在等待新对话'}:row));
    void refresh();
  }
  const current=list.find(p=>selectedPane(p,selected));
  const waiting=!!current&&awaitingIdentity(current);
  const [asking,setAsking]=useState(false);
  // Keep editing the last verified conversation's local draft on a
  // transient identity loss. Do not promote it into a different thread.
  const draftOnly=!!(waiting&&current.agent&&selected!==identity(current)&&!current.launchState&&
    !current.stale&&changes.current.canDraft(panelKey(current),current.processBinding));
  const [manual,setManual]=useState(0);
  const [locating,setLocating]=useState(0);
  const locatingNow=!!gen&&locating===gen;
  const panelNode=useRef<HTMLDivElement>(null);
  const pending=useRef<Connection>();
  const [attached,setAttached]=useState<{gen:number;connection:Connection;pane:Pane}>();
  const pin=attached?.gen===gen ? attached : undefined;
  const [failure,fail]=useState('');
  function detach(){
    pending.current?.destroy();
    pending.current=undefined;
    setAttached(undefined);
  }
  useLayoutEffect(()=>()=>{
    pending.current?.destroy();
    pending.current=undefined;
  },[gen]);
  async function openTerminal(){
    if(!isCurrent()||locatingNow||pending.current)return;
    if(!current||current.stale||(!current.agent&&waiting)){
      fail('未能核对当前终端，请刷新会话后再试。');setManual(gen);return;
    }
    setLocating(gen);
    try {
      if(current.agent){
        const connection=transport.current!.createPane(panelNode.current!,reason=>{
          if(pending.current!==connection||!isCurrent())return;
          leaveDirect();
          window.dispatchEvent(new CustomEvent('herdr-notice',{detail:reason||'会话终端已分离'}));
        });
        pending.current=connection;
        await connection.attachPane(gen,agentAddress(current));
        if(!isCurrent()||pending.current!==connection)return;
        if(last.current!==selected)throw Error('已切换会话，请重新打开。');
        setAttached({gen,connection,pane:current});
        showDirect();
      }else{
        // Bash has no agent.attach endpoint. Only enter after a focused check.
        const args=target(gen,current);
        await invoke('herdr_focus',args);
        if(!isCurrent())return;
        await invoke('herdr_check',{...args,focused:true});
        if(!isCurrent())return;
        if(last.current!==selected)throw Error('已切换会话，请重新打开。');
        enterDirect();
      }
    }catch(e){
      if(isCurrent()){detach();fail(String(e));setManual(gen)}
    }finally{if(isCurrent())setLocating(0)}
  }
  const terminalDialog=gen!==0&&manual===gen&&<SessionDialog label="手动选择终端" close={()=>setManual(0)}>
    <strong>无法定位当前会话</strong>
    <p>{failure}</p>
    <p>也可手动打开共享终端，它可能停在其他面板。请核对画面后再输入。</p>
    <footer><button onClick={()=>setManual(0)}>取消</button><button onClick={enterDirect}>打开 Herdr 终端</button></footer>
  </SessionDialog>;
  function showDirect(){
    setManual(0);changes.current.cancel();preview('');setDrawer(false);setDirectGen(gen);
  }
  function enterDirect(){
    if(!isCurrent())return;
    detach();showDirect();
  }
  function leaveDirect(){ detach();setDirectGen(0); }
  const panelScreen=<div className={pin?'hd-term hd-pinned':'hd-parked'} hidden={!pin} ref={panelNode}/>;
  function choose(p: Pane) {
    if(!isCurrent())return false;
    leaveDirect();
    if(!selectedPane(p,last.current))last.current = identity(p);
    selectId(last.current);
    preview('');
    setDrawer(false);
    return true;
  }
  async function refresh(silent = false, probe = false) {
    if (!isCurrent() || (silent && refreshing.current)) return;
    refreshing.current=true;
    const n = ++request.current;
    const started=Date.now();
    if (!silent) setLoading(true);
    try {
      const data:PaneList|null = JSON.parse(await invoke<string>('herdr_panes', {gen,probe}));
      if (!isCurrent() || n !== request.current) return;
      if(Date.now()-started>12000)throw new Error('会话状态已过期，请刷新列表');
      if(probe && data===null)return;
      const all = data?.result?.panes;
      if(!Array.isArray(all))throw new SyntaxError();
      const panes=changes.current.reconcile(all.filter(p=>p.pane_id&&p.terminal_id),panelKey);
      const at=Date.now();
      sync.current={at,watching:!!data?.result?.watching};
      setList(old=>annotate(panes,old,at));
      const old = panes.find(p => selectedPane(p,last.current));
      // Follow an initially unbound pane or a verified process gaining its
      // first thread. A new binding always gets its own reader and draft.
      const promoted = !old && panes.find(p=>p.agent && p.binding &&
        (identity({...p,binding:undefined})===last.current ||
         (p.fresh && last.current.startsWith(panelKey(p)+'/'+p.agent+'/')) ||
         (p.processBinding && p.sessionId && identity({...p,binding:p.processBinding})===last.current)));
      // A harness can exit back to Bash, or be started again from there.
      // Stay on that terminal, keeping the two input identities separate.
      const sameTerminal = !old && panes.find(p=>p.binding && last.current.startsWith(panelKey(p)+'/') &&
        (p.shell || (usable(p) && last.current.startsWith(panelKey(p)+'/-/'))));
      const nextTarget=promoted||sameTerminal;
      if(nextTarget){
        last.current=identity(nextTarget); selectId(last.current);
      } else if (!old) {
        const next = panes.find(p=>last.current.startsWith(panelKey(p)+'/')) ||
          panes.find(p => p.focused && p.agent) || panes.find(p => p.agent) || panes[0];
        if (last.current) setDrawer(true);
        last.current = next ? identity(next) : '';
        selectId(last.current);
      }
      setError(!panes.length ? '没有运行中的面板，稍后可刷新列表' : '');
      return panes;
    } catch (e) {
      if (isCurrent() && n === request.current) {
        sync.current={at:Date.now(),watching:false};
        setList(invalidate);
        setError(e instanceof SyntaxError ? '无法解析会话列表，可从下方打开 Herdr 终端' : String(e));
      }
    } finally {
      if (isCurrent() && n === request.current) {refreshing.current=false;setLoading(false);}
    }
  }
  useEffect(() => {
    if(owner.current!==gen){
      owner.current=gen;setList([]);changes.current.cancel();setLaunch(null);
      last.current='';selectId('');preview('');
    }
    sync.current={at:0,watching:false};
    if (!gen) { refreshing.current=false;setList([]); setError(''); setLoading(false); return; }
    // Keep the original reading position while operating Herdr. The PTY
    // remains usable even if no list RPC can complete.
    if (direct) { refreshing.current=false;setLoading(false);setList(invalidate);return; }
    if(!document.hidden)void refresh();
    const check = () => {
      if(document.hidden)return;
      const {at,watching}=sync.current;
      const age=Date.now()-at;
      if(at && (age<0 || age>12000)){
        sync.current={at:0,watching:false};setList(invalidate);
      }
      // Cheap nonblocking pulse. Periodic full reconciliation also discovers
      // newly opened panes and repairs missing or unsupported subscriptions.
      if(!at || age<0 || age>=7500)void refresh(true);
      else if(watching)void refresh(true,true);
    };
    let timer:number;
    const schedule = () => {
      clearInterval(timer);
      if(!document.hidden)timer=window.setInterval(check,document.hasFocus()?1000:3000);
    };
    const focus = () => {
      schedule();
      if(!document.hidden)void refresh(true);
    };
    const visibility = () => {
      ++request.current;refreshing.current=false;setLoading(false);
      sync.current={at:0,watching:false};setList(invalidate);
      focus();
    };
    schedule();
    window.addEventListener('blur',schedule);
    window.addEventListener('focus',focus);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      ++request.current;
      clearInterval(timer);
      window.removeEventListener('blur',schedule);
      window.removeEventListener('focus',focus);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [gen,direct]);
  useEffect(()=>{
    const next=Math.min(...list.map(p=>p.finishedUntil||Infinity));
    if(!Number.isFinite(next))return;
    const timer=window.setTimeout(()=>{
      const now=Date.now();
      setList(old=>old.map(p=>p.finishedUntil&&p.finishedUntil<=now?{...p,finishedUntil:undefined}:p));
    },Math.max(0,next-Date.now()));
    return ()=>clearTimeout(timer);
  },[list]);
  const previewing=waiting&&previewFor===identity(current);
  useEffect(()=>{if(!previewing&&previewFor)preview('')},[previewing,previewFor]);
  useEffect(()=>{
    if(!gen||!waiting||direct)return;
    // Brief transitions recover promptly. Persistent ambiguity falls back
    // to the normal poll instead of keeping a fast retry loop alive.
    const retry=()=>{if(!document.hidden)void refresh(true);};
    const first=window.setTimeout(retry,1200), second=window.setTimeout(retry,3600);
    return ()=>{clearTimeout(first);clearTimeout(second)};
  },[gen,selected,waiting,direct]);
  const togglePreview=()=>preview(waiting&&!previewing?identity(current):'');
  // Reading a local note from storage doesn't invalidate the parent title.
  const localChanged=()=>setList(rows=>rows.slice());
  return { gen, list, isCurrent, current, draftOnly, asking, setAsking, pin, panelScreen, panelNode, viewKey:selected, bookmarks, waiting, previewing, togglePreview, direct, enterDirect, leaveDirect, openTerminal, terminalDialog, locatingNow,
    choose, error, loading, refresh, drawer, setDrawer, localChanged, afterSend, launch, setLaunch, openNew, returnToPrevious };
}
type Agents = ReturnType<typeof useAgents>;

export function Sidebar({agents:a, settings, showQuota, select, notice, onClosed, blocked, recovery,rail, terminal}: {
  showQuota?:()=>void;
  terminal:()=>void;
  agents:Agents; settings:()=>void; select:(p:Pane)=>boolean; blocked:boolean; recovery:LaunchRecovery;
  notice:(msg:string)=>void; onClosed:(id:string)=>void;
  rail?:{brand:ReactNode; footer:ReactNode; icon:(p:Pane)=>ReactNode};
}) {
  const {launch,setLaunch}=a;
  const [confirming,confirmClose]=useState(false);
  const [closing,setClosing]=useState(false);
  const finishing=useRef(false);
  const [q,setQ] = useState('');
  const [editing,edit] = useState<Pane>();
  const start = useRef(0);
  const projects = useSessionProjects(a.gen, a.list, a.isCurrent, notice);
  const live=editing && a.list.find(p=>identity(p)===identity(editing));
  const closable=!blocked&&!!(live?.can_close && (shellReady(live) ||
    (live.managed&&usable(live)&&['idle','done'].includes(live.agent_status||''))));
  const reason=!live?'目标有变化，请重新选择。':live.close_reason ||
    (live.agent&&!live.managed?'请先在助手中输入 /exit，回到空闲命令行后再关闭。':
      live.agent?'助手忙碌或状态未确认，请稍后刷新。':'无法确认命令行空闲，请打开原始终端检查。');
  const cancel=()=>{
    if(finishing.current)return;
    if(confirming)confirmClose(false);else edit(undefined);
  };
  useEffect(()=>{
    if(!editing)return;
    const back=(e:Event)=>{e.preventDefault();cancel();};
    window.addEventListener('herdr-drawer-back',back);
    return ()=>window.removeEventListener('herdr-drawer-back',back);
  },[editing,confirming]);
  async function finish() {
    if(!live||!closable||!confirming||finishing.current||!a.isCurrent())return;
    finishing.current=true;setClosing(true);
    try {
      await invoke('herdr_finish',target(a.gen,live));
      if(!a.isCurrent())return;
      const k=panelKey(live);
      localStorage.removeItem('herdr.alias.'+k);
      localStorage.removeItem('herdr.pin.'+k);
      await projects.move(live, null);
      if(!a.isCurrent())return;
      onClosed(panelKey(live));notice('已关闭终端，已保存的历史仍可恢复');
    } catch(e) {
      if(a.isCurrent())notice(String(e)+'。请刷新核对终端状态');
    } finally {
      finishing.current=false;
      if(a.isCurrent()) {setClosing(false);confirmClose(false);edit(undefined);void a.refresh();}
    }
  }
  const query = q.trim().toLowerCase();
  const busy = !!(query || launch || editing || projects.editor || projects.chart!==undefined || blocked);
  const sorting = useProjectOrder(projects,busy,notice);
  const order = useSessionOrder(a.list, sorting.locked, a.isCurrent, notice, projects, sorting);
  const byProject = new Map<string, typeof order.rows>();
  const matches = order.rows.filter(({p,group}) => !query || [
    name(p), p.sharedName, localNote(p), original(p), p.pane_id, p.tab_id, p.cwd,
    projects.grouped ? group.name : '',
  ].join(' ').toLowerCase().includes(query));
  if (projects.grouped) {
    for (const {id} of projects.groups) byProject.set(id, []);
    for (const row of matches) byProject.get(row.group.id)!.push(row);
  }
  const shared=a.direct&&!a.pin;
  const activePane=a.pin?.pane||a.current;
  const isSelected=(p:Pane)=>!shared&&!!activePane&&identity(activePane)===identity(p);
  const renderRows = (items:typeof matches) => items.map(({p,pin,index,group}) => {
    const title = label(p);
    const active=isSelected(p);
    const shown=active&&a.asking?{...p,agent_status:'blocked'}:p;
    const state=a.direct&&p.stale?'':status(shown);
    const {grip,start} = order.controls(index,title);
    return <div className="hd-option" key={identity(p)} onPointerDown={start}
      data-project={projects.grouped ? group.id : undefined} data-order-index={index}>
      {grip}
      <button disabled={blocked} data-pane-id={p.pane_id} aria-current={active} onClick={() => select(p)}>
        {rail?.icon(p)}
        <span className="hd-name" title={title}>{pin&&<Pin size={14}/>}
          {!projects.grouped && p.updatedAt ? <><span>{title}</span><UpdateTime at={p.updatedAt}/></> : title}
        </span>
        <span className="hd-meta"><StatusDot pane={shown}/>{name(p)} · {p.pane_id} <span className="hd-push">{active&&a.pin?"会话终端":state}</span></span>
      </button>
      <button className="hd-alias" aria-label={'管理会话 '+p.pane_id} onClick={()=>edit(p)}><MoreHorizontal size={20}/></button>
    </div>;
  });
  const launcher=launch&&<div className="hd-overlay">
    <SessionManager gen={a.gen} panes={a.list} current={a.current} history={launch==='history'}
      initialKind={launch==='fresh'?kinds.find(k=>launchers[k].agent===a.current?.agent):undefined}
      refresh={a.refresh} select={p=>{const ok=select(p);if(ok)setLaunch(null);return ok}} recovery={recovery} blocked={blocked} dismiss={()=>setLaunch(null)} notice={notice}/>
  </div>;
  if(launcher&&!rail)return launcher;
  function closeDrawer() {
    if (sorting.changed) {notice('请先完成或取消项目排序。');return;}
    a.setDrawer(false);
  }
  return <div className={rail?'rail':'hd-overlay'} onClick={() => editing?cancel():closeDrawer()}>
    <aside className="hd-drawer" role={rail?'navigation':'dialog'} aria-label="会话列表" aria-modal={rail?undefined:true} onClick={e => e.stopPropagation()}
      onTouchStart={e => { start.current=(e.target as Element).closest('.hd-grip') ? 0 : e.touches[0].clientX; }}
      onTouchEnd={e => { if (!sorting.arranging && !editing && !projects.editor && projects.chart===undefined && start.current - e.changedTouches[0].clientX > 80) a.setDrawer(false); }}>
      <div className="hd-row">{rail?.brand||<strong>Herdr Remote</strong>}
        <button aria-label="刷新列表" className="hd-push" onClick={() => {void a.refresh();void projects.refresh();}}><RefreshCw size={19} className={a.loading?'hd-spin':''}/></button>
        {!rail&&<button aria-label="关闭会话列表" onClick={closeDrawer}><X size={21}/></button>}
      </div>
      {!sorting.arranging && <>
        <label className="hd-search"><Search size={18}/><input type="search" placeholder="搜索会话" aria-label="搜索会话" value={q} onChange={e=>setQ(e.target.value)}/></label>
        <div className="hs-actions">
          <button disabled={blocked||!!recovery.pending} onClick={()=>setLaunch('new')}><SquarePen size={18}/>新建会话</button>
          <button disabled={blocked||!!recovery.pending} onClick={()=>setLaunch('history')}><History size={18}/>历史会话</button>
        </div>
      </>}
      <LaunchStatus recovery={recovery}/>
      <ViewSwitch projects={projects} count={matches.length} order={sorting} searching={!!query}/>
      <div className={projects.grouped ? "hd-list" : "hd-list hd-recent"} key={projects.grouped ? projects.groups.length : 'recent'} onPointerDownCapture={order.resetClick} onClickCapture={order.ignoreDragClick}>
        {projects.grouped && !query && !sorting.arranging && projects.canImport &&
          <button type="button" className="hd-create-project" disabled={sorting.locked}
            onClick={()=>projects.setEditor('import')}>同步本机项目</button>}
        {projects.grouped && projects.error && <button className="hd-create-project" onClick={projects.refresh}>{projects.error}</button>}
        {a.error && <p role="alert">{a.error}</p>}
        {!matches.length && !a.error && !sorting.arranging && <p>{a.loading ? '正在获取会话…' : '没有匹配的会话'}</p>}
        {!projects.grouped ? renderRows(matches) : sorting.displayed.map((project,index) => {
          const members = byProject.get(project.id) ?? [];
          if (query && !members.length) return null;
          return <Fragment key={project.id}>
            <ProjectHeader project={project} projects={projects} order={sorting} index={index} start={order.startProject}
              count={members.length} searching={!!query}
              active={members.some(({p})=>isSelected(p))}/>
            {!sorting.arranging && (query || !project.collapsed) && renderRows(members)}
          </Fragment>;
        })}
      </div>
      {projects.grouped && !query && <OrderUndo order={sorting}/>}
      {!sorting.arranging && <>
        <button className="hd-direct" type="button" aria-label="Herdr 终端" aria-current={shared}
          disabled={blocked} onClick={terminal} title="直接操作 Herdr，按键发往共享焦点">
          <SquareTerminal size={19}/>终端<small className="hd-push">Herdr · 共享焦点</small>
        </button>
        {rail?.footer||<div className="hd-device-row">
          <span className="hd-dot"/>
          {showQuota&&<QuotaButton disabled={blocked} open={showQuota}/>}
          <button type="button" aria-label="设置" className="hd-device" disabled={blocked} onClick={settings}><Settings2 size={20}/></button>
        </div>}
      </>}
      {projects.chart!==undefined && <ProjectTrack projects={projects}/>}
      {projects.editor && <ProjectEditor projects={projects}/>}
      {editing && <div className="hd-overlay hd-edit" onClick={cancel}>
        <SessionNames projects={projects.grouped ? projects : undefined} gen={a.gen} pane={editing} live={live} title={name(editing)+' · '+editing.pane_id}
          original={original(editing)} isCurrent={a.isCurrent} refresh={a.refresh} pending={finishing}
          dismiss={saved=>{if(saved)a.localChanged();edit(undefined)}} confirm={confirming&&<div className="hs-confirm">
            <h3>关闭这个终端？</h3>
            <p>{label(editing)}</p>
            <p>将从手机和电脑的 Herdr 中关闭此终端，清除对应的本机草稿。已保存的聊天历史会保留。</p>
            {editing.shell&&<p>此操作会退出 Bash。请确认电脑端也没有在使用这个终端。</p>}
            {!closable&&<p>{reason}</p>}
            <div className="hd-row">
              <button type="button" disabled={closing} onClick={cancel}>取消</button>
              <button type="button" className="hs-danger" disabled={!closable||closing} onClick={finish}>{closing?'正在关闭…':'确认关闭'}</button>
            </div>
          </div>}>
          <div className="hs-close">
            <button type="button" disabled={!closable} onClick={()=>{if(!finishing.current)confirmClose(true)}}>关闭终端</button>
            <small>{closable?'从当前终端列表中移除，保留聊天历史。':reason}</small>
          </div>
        </SessionNames>
      </div>}
    </aside>
    {rail&&launcher}
  </div>;
}

type Anchor = { key:string; part?:string; top:number; scroll:number; height:number };

function anchor(el:HTMLElement):Anchor {
  const top=el.getBoundingClientRect().top;
  const row=Array.from(el.querySelectorAll<HTMLElement>('[data-turn],.hd-snapshot')).find(n=>n.getBoundingClientRect().bottom>top);
  return {key:row?.dataset.turn||'',part:row?.dataset.part,top:row?row.getBoundingClientRect().top-top:0,
    scroll:el.scrollTop,height:row?.offsetHeight||0};
}
function restore(node:HTMLElement,last:Anchor,resize=false){
  const row=node.querySelector<HTMLElement>(last.key?'[data-turn="'+last.key+'"]':'.hd-snapshot') ||
    (last.part?node.querySelector<HTMLElement>('[data-part="'+last.part+'"]'):null);
  if(!row){node.scrollTop=last.scroll;return;}
  // Prepending part of a single long answer changes both its first cursor
  // and its Markdown layout. Anchor the existing text to the row's bottom.
  const prepended=!resize&&((last.part&&row.dataset.turn!==last.key)||(!last.key&&last.height));
  const added=prepended?row.offsetHeight-last.height:0;
  const ratio=resize&&last.top<0&&last.height?row.offsetHeight/last.height:1;
  node.scrollTop+=row.getBoundingClientRect().top-node.getBoundingClientRect().top-last.top*ratio+added;
}

const Message = memo(function Message({role,text,id,part,cwd,open}:{role:Turn['role'];text:string;id:string;part?:string;cwd?:string|null;open:(file:Artifact)=>void}) {
  const [copied,setCopied]=useState(false);
  if(role==='activity')return <div className="hd-activity" data-turn={id}>{text}</div>;
  return <article className={'hd-message '+role} data-turn={id} data-part={part}>
    {role==='user' ? <div>{text}</div> : <>
      <Answer text={text} cwd={cwd} open={open}/>
      <div className="hd-reply-actions">
        <button aria-label="复制回复" className="hd-copy-answer" onClick={async()=>{
          if(await copyText(text)){setCopied(true);setTimeout(()=>setCopied(false),1400);}
        }}>{copied?<Check size={16}/>:<Copy size={16}/>}</button>
        <SpeechButton/>
      </div>
    </>}
  </article>;
});

export function useScrollAfterSend(){
  const key='herdr.scrollAfterSend';
  const label='发送后自动滚到底部';
  const [enabled,setEnabled]=useState(()=>localStorage.getItem(key)!=='0');
  const control=<label className="hd-setting hd-row">
    {label}
    <input type="checkbox" aria-label={label} checked={enabled} onChange={e=>{
      setEnabled(e.currentTarget.checked);
      localStorage.setItem(key,e.currentTarget.checked?'1':'0');
    }}/>
  </label>;
  return {enabled,control};
}

export function Timeline({gen,pane,onQuestion,bookmarks,refresh,paused:background,posted,scrollAfterSend,openTerminal,togglePreview,openNew,returnToPrevious,outline,closeOutline,font,readingWidth,quote,previewing}:{
  gen:number;pane:Pane;onQuestion:(active:boolean)=>void;bookmarks:Map<string,Anchor>;refresh:number;paused:boolean;posted:number;scrollAfterSend:boolean;openTerminal:()=>void;togglePreview:()=>void;openNew:()=>void;returnToPrevious:()=>void;
  outline:boolean;closeOutline:()=>void;font:SizeProps;previewing:boolean;
  quote:(text:string)=>boolean;readingWidth?:string;
}) {
  const el=useRef<HTMLDivElement>(null);
  const [file,openFile]=useState<Artifact>();
  const paused=background||!!file;
  const [result,setResult]=useState<Result>();
  const [warning,setWarning]=useState('');
  const [error,setError]=useState('');
  const [away,setAway]=useState(false);
  const [news,setNews]=useState(false);
  const [loading,setLoading]=useState(false);
  const sticky=useRef(true);
  const position=useRef(0);
  const scrollIntent=useRef(0);
  const saved=useRef<Anchor>();
  const destination=useRef('');
  const [current,setCurrent]=useState('');
  const lastPost=useRef(posted);
  const lines=useRef(600);
  const serial=useRef(0);
  const pending=useRef(false);
  const jumpRequest=useRef(0);
  const queue=useRef(Promise.resolve());
  const mounted=useRef(false);
  const timer=useRef(0);
  const burstUntil=useRef(0);
  const lastTail=useRef<Turn|string>();
  const shown=useRef<Result>();
  const waiting=awaitingIdentity(pane);
  const frozen=waiting&&(previewing||!!result?.messages.length);
  useEffect(()=>{ if(paused||frozen) stopSpeech(); },[paused,frozen]);
  useEffect(()=>stopSpeech,[gen,pane.pane_id,pane.binding]);
  const source=pane.agent&&pane.binding&&!pane.firstPrompt?target(gen,pane):null;
  const working=isWorking(pane);

  // Capture before React removes the feed. A fast switch during the initial
  // read must not replace a valid bookmark with an empty loading screen.
  useLayoutEffect(()=>{
    const node=el.current!,key=identity(pane);
    return ()=>{
      if(!shown.current||!node.clientHeight)return;
      if(sticky.current)bookmarks.delete(key);
      else {
        const mark=anchor(node);
        if(mark.key)bookmarks.set(key,mark);
      }
    };
  },[]);

  function follow(on:boolean){
    sticky.current=on;
    setAway(!on);
  }
  function bottom(){
    const node=el.current;
    if(!node)return;
    if(!sticky.current)follow(true);
    node.scrollTop=node.scrollHeight;
    position.current=node.scrollTop;
  }
  function locate(id:string){
    const node=el.current;
    const row=node?.querySelector<HTMLElement>('[data-turn="'+id+'"]');
    if(!node||!row)return;
    follow(false);
    node.scrollTop+=row.getBoundingClientRect().top-node.getBoundingClientRect().top-12;
    position.current=node.scrollTop;
    if(!window.matchMedia('(prefers-reduced-motion: reduce)').matches){
      row.firstElementChild?.animate([{backgroundColor:'#32665a'},{backgroundColor:'#303030'}],{duration:1300});
    }
  }

  async function history(cursor:{around?:string;before?:string;after?:string},limit:number):Promise<Result>{
    const raw=await invoke<string>('herdr_history',{...source,limit,...cursor});
    return JSON.parse(raw);
  }
  function apply(data:Result,where?:Anchor,force=false){
    setError('');
    setWarning(readWarning(data.warning));
    if(!force&&samePage(shown.current,data))return;
    saved.current=where;
    shown.current=data;
    setResult(data);
  }

  // Only a latest-page response may advance this marker. Reading an older
  // page or jumping to a question doesn't mean the agent has replied.
  function observeTail(data:Result,display:boolean){
    const next=data.messages.at(-1)??data.snapshot??undefined;
    const old=lastTail.current;
    const changed=old===undefined || (typeof old==='string'||typeof next==='string'
      ? old!==next : !!next&&!sameTurn(old,next));
    if(changed){
      burstUntil.current=performance.now()+12_000;
      if(old!==undefined&&!display)setNews(true);
      lastTail.current=next;
    }
    if(display)setNews(false);
  }

  // Complete a split reply at a page edge when it fits. Bound the extra
  // round trips and keep manual paging available even for very large text.
  async function complete(data:Result,mode:Mode,valid:()=>boolean,question?:string) {
    for(let i=0;i<3&&valid()&&!document.hidden;i++){
      const plan=planPrefetch(data,mode,question);
      if(!plan)break;
      try{
        const extra=await history(plan.cursor,plan.limit);
        if(!valid())break;
        const merged=mergePrefetch(data,extra,plan);
        if(!merged)break;
        data=merged;
      }catch{break;} // The requested page is usable even if prefetch fails.
    }
    return data;
  }

  async function load(mode:Mode,valid:()=>boolean,intent:number,id?:string){
    const node=el.current!;
    const older=mode==='before',paging=older||mode==='after';
    const previous=shown.current;
    const turns=previous?.messages||[];
    const probe=mode==='poll'&&!sticky.current;
    const followLatest=()=>mode==='latest'&&intent===scrollIntent.current;
    if(mode==='around'&&id){
      const page=await history({around:id},40);
      if(!valid())return;
      if(!page.messages.some(t=>t.id===id&&t.role==='user'))throw new Error('未找到这条提问');
      const data=await complete(page,mode,valid,id);
      if(!valid())return;
      follow(false);
      destination.current=id;
      apply(data,undefined,true);
      closeOutline();
      return;
    }
    const rows=older?Math.min(10000,lines.current+1000):lines.current;
    let data:Result={messages:[],more:false};
    if(source){
      const cursor=paging?pageCursor(turns,older):{};
      data=await history(cursor,paging?40:probe?1:36);
      if(!valid())return;
      const mark=!previous&&mode!=='latest'&&bookmarks.get(identity(pane));
      if(mark&&data.messages.length){
        // Prefer the normal latest page. An older turn may have moved out
        // of that window while another session was open.
        let page=data;
        if(data.more&&!data.messages.some(t=>t.id===mark.key)){
          try{page=await history({around:mark.key},40);}catch{ /* expired cursor: use latest */ }
          if(!valid())return;
        }
        if(page.messages.some(t=>t.id===mark.key)){
          const full=await complete(page,'around',valid);
          if(!valid())return;
          observeTail(data,true);
          follow(false);
          apply(full,mark);
          return;
        }
      }
      setWarning(readWarning(data.warning));
      if(paging&&previous&&turns.length){
        data=combine(previous,data,older);
      }else if(!data.messages.length&&turns.length){
        setError('');return; // A temporary empty result cannot erase a good page.
      }
    }
    if(!data.messages.length&&!pane.fresh){
      const raw=await invoke<string>('herdr_read',{...target(gen,pane),lines:rows});
      if(!valid())return;
      data={...data,messages:[],snapshot:raw||'面板暂无输出',more:raw.split('\n').length>=rows&&rows<10000};
    }
    lines.current=rows;
    if(!paging){
      // A reader may have scrolled while the request was on the wire.
      const display=!probe&&(!previous||sticky.current||followLatest());
      observeTail(data,display);
      if(!display){setError('');return;}
      // Returning to the tail may discard distant pages, but never discard
      // the already loaded beginning of the reply we're about to render.
      if(mode!=='latest'||data.messages[0]?.part?.index)data=mergeLatest(previous,data);
      if(mode==='poll'&&samePage(previous,data)){setError('');return;}
    }
    // When opening a pane, don't hide a usable first page behind potentially
    // slow history requests for the missing parts of a very long response.
    const partial=!previous&&(!!data.messages[0]?.part?.index||missingQuestion(data));
    if(partial)apply(data);
    const full=await complete(data,mode,valid);
    if(!valid())return;
    if(paging||(partial&&!sticky.current)){
      const where=anchor(node);
      follow(false);
      if(mode==='after'&&!full.newer)observeTail(full,true);
      apply(full,where,true);
    }else if(previous&&!sticky.current&&!followLatest()){
      setNews(true);
    }else{
      apply(full,undefined,mode==='latest');
    }
  }

  // One outstanding read per mounted timeline, including on-demand actions.
  // An explicit action supersedes stale work, but does not start a second SSH
  // channel until the in-flight request has settled.
  const controls=useRef({plan,request,paused,frozen});
  controls.current={plan,request,paused,frozen};
  function plan(soon=false){
    clearTimeout(timer.current);
    if(!mounted.current||!gen||paused||frozen||pending.current||document.hidden)return;
    const fast=working||performance.now()<burstUntil.current;
    const delay=fast?1300:pane.agent?3000:5500;
    timer.current=window.setTimeout(()=>void controls.current.request('poll'),soon?150:delay);
  }
  function request(mode:Mode,id?:string):Promise<void>{
    if(!gen||!el.current||frozen||mode==='poll'&&(pending.current||paused||document.hidden))return Promise.resolve();
    clearTimeout(timer.current);
    const ticket=++serial.current;
    const intent=scrollIntent.current;
    const valid=()=>mounted.current&&ticket===serial.current;
    const allowed=()=>valid()&&!controls.current.frozen&&(mode!=='poll'||(!controls.current.paused&&!document.hidden));
    pending.current=true;
    jumpRequest.current=mode==='around'?ticket:0;
    if(mode!=='poll')setLoading(true);
    const run=queue.current.then(async()=>{
      try{
        if(allowed())await load(mode,allowed,intent,id);
      }catch(e){
        if(!allowed())return;
        if(mode==='around')throw e;
        if(mode==='poll'&&shown.current&&!sticky.current)return;
        setError(String(e));
      }finally{
        if(valid()){
          pending.current=false;
          jumpRequest.current=0;
          setLoading(false);
          controls.current.plan();
        }
      }
    });
    queue.current=run.catch(()=>{});
    return run;
  }

  function latest(){
    closeOutline();
    if(!shown.current?.newer)bottom();
    void request('latest');
  }
  async function jump(id:string){
    if(!source)return;
    if(shown.current?.messages.some(t=>t.id===id&&t.role==='user')){
      ++serial.current;
      pending.current=false;setLoading(false);
      closeOutline();locate(id);
      return;
    }
    await request('around',id);
  }
  useLayoutEffect(()=>{
    const node=el.current;
    if(!node)return;
    if(!outline){
      if(jumpRequest.current&&jumpRequest.current===serial.current){
        ++serial.current;pending.current=false;setLoading(false);
      }
      jumpRequest.current=0;
      return;
    }
    const questions=Array.from(node.querySelectorAll<HTMLElement>('.user[data-turn]'));
    const line=node.getBoundingClientRect().top+node.clientHeight*.32;
    const current=sticky.current?questions.at(-1):questions.reverse().find(q=>q.getBoundingClientRect().top<=line);
    setCurrent(current?.dataset.part||current?.dataset.turn||'');
  },[outline]);
  useLayoutEffect(()=>{
    const node=el.current;
    if(!node)return;
    const last=sticky.current?null:anchor(node);
    node.style.fontSize=font.value+'px';
    // Apply a width change only after capturing the turn the reader is on.
    if(readingWidth)node.style.setProperty('--reader-width',readingWidth);
    if(last){restore(node,last,true);position.current=node.scrollTop;}else bottom();
  },[font.value,readingWidth]);
  useLayoutEffect(()=>{
    const node=el.current;
    if(!node||!result)return;
    if(destination.current){
      locate(destination.current);destination.current='';return;
    }
    const last=saved.current;
    if(!last){bottom();return;}
    restore(node,last);
    position.current=node.scrollTop;
    saved.current=undefined;
  },[result]);
  useEffect(()=>{
    mounted.current=true;
    const node=el.current!;
    const observer=new ResizeObserver(()=>{if(sticky.current)bottom();});
    observer.observe(node);observer.observe(node.firstElementChild!);
    const visible=()=>controls.current.plan(true);
    document.addEventListener('visibilitychange',visible);
    return ()=>{
      mounted.current=false;++serial.current;pending.current=false;
      clearTimeout(timer.current);observer.disconnect();
      document.removeEventListener('visibilitychange',visible);
    };
  },[]);
  useEffect(()=>{
    if(frozen){
      ++serial.current;pending.current=false;jumpRequest.current=0;
      setLoading(false);setError('');clearTimeout(timer.current);
      return;
    }
    const sent=posted>lastPost.current;
    lastPost.current=posted;
    const keep=sent&&pane.agent&&!scrollAfterSend;
    if(sent)burstUntil.current=performance.now()+12_000;
    // A scrollable conversation can be at the tail when the send completes.
    // Pause following there too, so later polling and resizes preserve the
    // reading position until the user returns to the latest message.
    const node=el.current;
    if(keep&&shown.current&&node&&node.scrollHeight>node.clientHeight)follow(false);
    void controls.current.request(sent&&!keep?'latest':'refresh');
  },[refresh,posted,gen,pane.agent,frozen]);
  useEffect(()=>{controls.current.plan(true);},[paused,working]);

  const turns=useMemo(()=>joinParts(result?.messages||[]),[result]);
  const groups=useMemo(()=>{
    const rows: (typeof turns)[]=[];
    for(const turn of turns){
      const last=rows.at(-1);
      if(pane.agent==='agy'&&turn.role==='activity'&&last?.[0].role==='activity')last.push(turn);
      else rows.push([turn]);
    }
    return rows;
  },[turns,pane.agent]);
  const locked=loading||frozen;
  return <><div className={'hd-reading'+(waiting&&!previewing?' hd-verifying':'')}>
    <div ref={el} className="hd-feed" style={previewing?{visibility:'hidden'}:undefined} onScroll={e=>{
      const node=e.currentTarget;
      const gap=node.scrollHeight-node.scrollTop-node.clientHeight;
      const delta=node.scrollTop-position.current;
      position.current=node.scrollTop;
      // A rendering pass can increase scrollHeight before its resize observer
      // fires. Only upward motion, not a growing gap, cancels auto-follow.
      if(delta<0&&gap>20){
        ++scrollIntent.current;
        if(sticky.current)follow(false);
      }
      else if(!sticky.current&&!result?.newer&&delta>0&&gap<12){
        follow(true);controls.current.plan(true);
      }
    }}>
      <div className="hd-transcript">
        {result?.more&&<button className="hd-older" disabled={locked} onClick={()=>void request('before')}>加载更早</button>}
        {!warning&&result?.limited&&<small>已显示最近可获取的记录</small>}
        {error&&<p role="alert">{error} <button onClick={()=>void request('refresh')}>重试</button></p>}
        {!result&&!error&&<p className="hd-wait">正在读取对话…</p>}
        {result&&pane.fresh&&!turns.length&&!error&&<p role="status" className="hd-wait">
          {pane.firstPrompt?'新对话 · 发送第一条消息后同步记录':'正在等待新对话记录…'}
        </p>}
        {result?.snapshot&&<><div className="hd-fallback">{shellReady(pane)?'Bash · 命令将在此终端执行':pane.agent?'仅有终端输出':'终端输出'}</div><div className="hd-snapshot">{result.snapshot}</div></>}
        {!pane.agent&&!shellReady(pane)&&pane.binding&&<button className="hd-blocked" onClick={openTerminal}>打开原始终端操作</button>}
        {groups.map(group=>{
          const {role,text,id,part,end}=group[0];
          if(group.length>1){
            const summary=Array.from(new Set(group.map(t=>t.text).filter(t=>/ (Codex|Claude|Gemini)$/.test(t))));
            const failures=group.filter(t=>t.text.startsWith('命令执行失败')).length;
            return <details className="hd-activity-group" key={id} data-turn={id}>
              <summary>{group.length} 条工具记录{summary.length?' · '+summary.join('、'):''}
                {failures?' · '+failures+' 条命令失败':''}</summary>
              {group.map(t=><div key={t.id} className="hd-activity">{t.text}</div>)}
            </details>;
          }
          return <Fragment key={part?.id||id}>
          {part&&part.index>0&&<button className="hd-part-note" disabled={locked||!result?.more} onClick={()=>void request('before')}>
            长消息 · 从第 {part.index+1} 段开始，加载前段</button>}
          <Message role={role} text={text} id={id} part={part?.id} cwd={pane.cwd} open={openFile}/>
          {part&&end!==undefined&&end+1<part.count&&<button className="hd-part-note" disabled={locked||!result?.newer} onClick={()=>void request('after')}>
            长消息 · 已到第 {end+1} / {part.count} 段，加载后续分段</button>}
        </Fragment>})}
        {result?.newer&&<button className="hd-older" disabled={locked} onClick={()=>void request('after')}>加载后续</button>}
        {!result?.newer&&working&&<div className="hd-working">正在处理…</div>}
        {usable(pane)&&activity(pane)==='blocked'&&<button className="hd-blocked" onClick={openTerminal}>等待确认，打开终端查看</button>}
        {warning&&<p role="status">{warning} <button onClick={()=>void request('refresh')}>刷新</button></p>}
        {usable(pane)&&!!turns.length&&!result?.newer&&<LiveOutput gen={gen} pane={pane} paused={paused}/>}
      </div>
    </div>
    {pane.agent&&!previewing&&!pane.stale&&<Question key={identity(pane)} gen={gen} pane={pane}
      paused={paused} refresh={refresh} openTerminal={openTerminal} onActive={onQuestion}/>}
    {!paused&&!waiting&&usable(pane)&&<QuoteMenu feed={el} insert={quote}/>}
    {previewing?<LiveOutput gen={gen} pane={pane} paused={paused} screen/>:
    waiting?<div className="hd-recovery">
      <button className="hd-rechecking" onClick={togglePreview}>{pane.identityReason||'正在自动核对会话'} · 查看只读终端</button>
      {pane.previousConfirmed&&<button className="hd-another" onClick={returnToPrevious}>返回原对话</button>}
      {pane.agent&&<button className="hd-another" onClick={openNew}>另开 {name(pane)} 会话</button>}
    </div>:
    (away||result?.newer||news)&&<button className={'hd-latest'+(news?' has-new':'')} aria-label="回到最新" onClick={latest}>
      <ArrowDown size={22}/>{news&&<span>有新进展</span>}</button>}
  </div>
  {file&&<Viewer file={file} source={target(gen,pane)} close={()=>openFile(undefined)}/>}
  {outline&&<Outline source={source} active={current} visible={turns.filter(t=>t.role==='user').map(t=>({id:t.part?.id||t.id,text:t.text}))}
    font={font} close={closeOutline} jump={jump} latest={latest}/>}
  </>;
}
