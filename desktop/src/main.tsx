import { Diagnostics } from '../../ui/direct/Diagnostics';
import { QuotaButton, useQuota } from '../../ui/direct/Quota';
import { QuotaDialog } from '../../ui/direct/QuotaDialog';
import { StrictMode, useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { createRoot } from 'react-dom/client';
import { invoke } from '@tauri-apps/api/core';
import { ArrowLeft, Asterisk, Check, CircleHelp, CodeXml, Command, ListOrdered, Minus, Plus, Power,
  RefreshCw, Settings2, Sparkles, SquareTerminal, UploadCloud, X } from 'lucide-react';
import { Connection, idle, size } from '../../ui/direct/connection';
import { serverLabel } from '../../ui/direct/profiles';
import { Sidebar, Timeline, identity, label, name, status, StatusDot, target, usable, shellReady, useAgents, useScrollAfterSend, type Pane } from '../../ui/direct/Conversations';
import { useLaunchRecovery } from '../../ui/direct/SessionManager';
import { FontControl, useFontSize } from '../../ui/direct/FontSize';
import { ReadingWidth, useReadingWidth } from './ReadingWidth';
import { Appearance, useAppearance } from '../../ui/direct/Appearance';
import { SpeechSettings } from '../../ui/direct/Speech';
import { useAppUpdates } from '../../ui/direct/AppUpdates';
import { version } from '../package.json';
import { Access, Brand, systemKey, type Source } from './Access';
import { Composer } from './Composer';
import { appendFiles, Media, prepare, PreviewContext, type Draft } from './Media';
import '@xterm/xterm/css/xterm.css';
import '../../ui/direct/outline.css';
import './styles.css';

const blank:Draft={text:'',files:[]};
const base=Date.now()*1000+Math.floor(Math.random()*100);
const mac=/Mac/.test(navigator.platform);
const shortcut=mac?'⌘':'Ctrl';
const iconFor=(p:Pane)=>{
  const Icon=p.agent==='codex'?CodeXml:p.agent==='claude'?Asterisk:p.agent==='agy'?Sparkles:SquareTerminal;
  return <span className={'agent '+(p.agent||'shell')}><Icon size={18}/></span>;
};
type Lock={gen:number;id:string};
type Dialog='settings'|'disconnect'|'quota'|null;
function App(){
  const [link,setLink]=useState(idle);
  const [note,show]=useState('');
  const [busy,setBusy]=useState('');
  const [drafts,save]=useState<Record<string,Draft>>({});
  const [dialog,setDialog]=useState<Dialog>(null);
  const [outline,index]=useState('');
  const [raw,setRaw]=useState('');
  const [refresh,bump]=useState(0);
  const [posted,sent]=useState(0);
  const [drag,dragging]=useState(false);
  const [termSize,font]=useState(()=>localStorage.getItem('herdr.size')?size():15);
  const appearance=useAppearance();
  const scroll=useScrollAfterSend();
  const updates=useAppUpdates(version,'desktop');
  const node=useRef<HTMLDivElement>(null);
  const ssh=useRef<Connection>();
  const source=useRef<Source>('system');
  const lock=useRef<Lock>();
  const timer=useRef(0);
  const reading=useFontSize('read',17);
  const width=useReadingWidth();
  const sidebar=useFontSize('sidebar',14);
  const online=link.state==='online';
  const gen=online?link.gen:0;
  const agents=useAgents(gen,()=>!!ssh.current?.isCurrent(gen));
  const quota=useQuota(gen,agents.isCurrent);
  const recovery=useLaunchRecovery(gen,agents.refresh,()=>agents.setDrawer(true),agents.isCurrent);
  const pane=agents.current;
  const id=pane&&!agents.waiting?identity(pane):'';
  const direct=agents.direct;
  const isRaw=direct||!!id&&raw===id&&online;
  const current=useRef(id);current.current=id;
  const visible=!!id&&outline===id&&!isRaw;
  const blocked=!!busy||!online;
  const draft=drafts[agents.viewKey]||blank;
  const tell=useCallback((s:string)=>{
    clearTimeout(timer.current);show(s);
    timer.current=window.setTimeout(()=>show(''),5200);
  },[]);
  useEffect(()=>{
    const c=new Connection(node.current!,next=>{
      if(next.state!=='online'){
        lock.current=undefined;setBusy('');setRaw('');setDialog(null);index('');dragging(false);
      }
      setLink(next);
    },tell,{base,credentials:()=>({source:source.current})});
    ssh.current=c;
    const notice=(e:Event)=>tell((e as CustomEvent<string>).detail);
    window.addEventListener('herdr-notice',notice);
    return ()=>{window.removeEventListener('herdr-notice',notice);clearTimeout(timer.current);c.destroy()};
  },[tell]);
  useEffect(()=>{
    if(!ssh.current)return;
    ssh.current.term.options.fontSize=termSize;
    ssh.current.resize();
  },[isRaw,termSize,gen]);
  // Raw mode shares Herdr's global PTY. A matching chat selection alone
  // cannot establish which terminal will handle the next keystroke.
  useEffect(()=>{
    const c=ssh.current;
    if(!c)return;
    const screen=c.term;
    // Keep automatic terminal protocol replies alive even while chat is visible.
    const container=node.current!;
    let epoch=0,active=false,checking=false;
    const pause=()=>{
      ++epoch;active=false;checking=false;
      container.inert=true;screen.blur();
    };
    if(!isRaw||(!direct&&!pane)||dialog){pause();return}
    const resume=()=>{
      if(document.hidden||!active||!c.isCurrent(gen))return;
      container.inert=false;
      if(!document.querySelector('.hs-sheet,.hd-edit') && !document.activeElement?.matches('input,textarea,select'))screen.focus();
    };
    const check=async()=>{
      if(!active||checking||document.hidden)return;
      const ticket=epoch;
      checking=true;
      try{
        // The sidebar selects Herdr's shared screen, not an inferred pane.
        // Only pane-bound raw mode needs a focus RPC.
        if(!direct)await invoke('herdr_check',{...target(gen,pane!),focused:true});
        if(ticket===epoch&&container.inert)resume();
      }catch{
        if(ticket===epoch&&active&&c.isCurrent(gen)){
          pause();setRaw('');tell('服务器焦点已变化或无法确认，已退出原始终端');void agents.refresh(true);
        }
      }finally{if(ticket===epoch)checking=false}
    };
    const refocus=()=>{pause();active=true;void check()};
    const onVisibility=()=>{if(document.hidden)pause();else refocus()};
    refocus();
    const t=direct?0:window.setInterval(check,2000);
    window.addEventListener('focus',refocus);
    window.addEventListener('blur',pause);
    document.addEventListener('visibilitychange',onVisibility);
    return ()=>{
      active=false;clearInterval(t);window.removeEventListener('focus',refocus);
      window.removeEventListener('blur',pause);document.removeEventListener('visibilitychange',onVisibility);
      if(c.term===screen)pause();
    };
  },[gen,id,isRaw,direct,dialog,tell]);
  useEffect(()=>{
    if(raw&&raw!==id){setRaw('');tell('原始终端的目标已变化，已返回对话')}
    if(outline&&outline!==id)index('');
  },[id,outline,raw,tell]);
  useEffect(()=>{
    function shortcuts(e:KeyboardEvent){
      if(!online||e.isComposing)return;
      if(e.key==='Escape'){
        if(document.querySelector('.lightbox'))return;
        if(dialog){setDialog(null);return}
        if(!window.dispatchEvent(new Event('herdr-drawer-back',{cancelable:true})))return;
        if(agents.previewing){agents.togglePreview();return}
        index('');return;
      }
      if(!(e.ctrlKey||e.metaKey)||isRaw||agents.previewing||dialog||document.querySelector('.hs-sheet,.hd-edit'))return;
      const key=e.key.toLowerCase();
      if(key==='k'){
        e.preventDefault();
        document.querySelector<HTMLInputElement>(visible?'.hd-index input':'.rail .hd-search input')?.select();
      }else if(key==='.'&&id){
        e.preventDefault();index(visible?'':id);
      }else if(key==='n'&&e.shiftKey){
        e.preventDefault();index('');document.querySelector<HTMLButtonElement>('.rail .hs-actions button')?.click();
      }
    }
    window.addEventListener('keydown',shortcuts);
    return ()=>window.removeEventListener('keydown',shortcuts);
  },[id,online,isRaw,visible,dialog,agents.previewing]);
  function connect(kind:Source){
    if(link.state==='idle'){
      source.current=kind;localStorage.setItem('herdr.source',kind==='device'?kind:systemKey[kind]);
    }
    void ssh.current?.connect();
  }
  function stop(){
    save({});sent(0);setDialog(null);show('');ssh.current?.stop();
  }
  function disconnect(){
    if(blocked)return;
    if(Object.values(drafts).some(d=>d.text||d.files.length))setDialog('disconnect');
    else stop();
  }
  function choose(p:Pane){
    if(lock.current||!agents.choose(p))return false;
    setRaw('');index('');sent(0);setDialog(null);show('');
    return true;
  }
  function update(d:Draft){
    if(!id||lock.current||agents.waiting)return;
    save(all=>({...all,[id]:d}));
  }
  function attach(files:File[]){
    if(!files.length||lock.current)return;
    if(pane?.firstPrompt){tell('新对话请先发送一条文字消息');return}
    if(isRaw||!usable(pane)){tell('请先打开助手对话再添加附件');return}
    try{update({...draft,files:appendFiles(draft.files,files)})}catch(e){tell(String(e))}
  }
  const verify=(p:Pane,focused:boolean)=>invoke<void>('herdr_check',{...target(gen,p),focused});
  async function operate(label:string,fn:(p:Pane,guard:()=>void)=>Promise<void>){
    const c=ssh.current;
    if(lock.current||!online||!pane||!c?.isCurrent(gen))return;
    const task=lock.current={id,gen};
    const guard=()=>{
      if(lock.current!==task||!c.isCurrent(gen)||current.current!==id)throw Error('会话已切换，已停止后续操作');
    };
    setBusy(label);
    try{await fn(pane,guard)}
    catch(e){if(lock.current===task){tell(String(e));void agents.refresh(true)}}
    finally{if(lock.current===task){lock.current=undefined;setBusy('')}}
  }
  function directTerminal(){
    if(blocked||lock.current||!ssh.current?.isCurrent(gen))return;
    if(direct){ssh.current.term.focus();return;}
    index('');setRaw('');agents.enterDirect();
  }
  function terminal(){
    if(direct){ssh.current?.term.blur();agents.leaveDirect();return}
    if(isRaw){setRaw('');bump(n=>n+1);void agents.refresh();return}
    if(!pane){directTerminal();return}
    if(pane.firstPrompt){tell('请先发送新对话的第一条消息');return}
    if(agents.waiting){index('');agents.togglePreview();return}
    void operate('正在确认终端…',async(p,guard)=>{
      if(!p.binding||(p.agent&&!usable(p)))throw Error('无法确认当前终端，请先刷新');
      await invoke('herdr_focus',target(gen,p));guard();
      await verify(p,true);guard();
      index('');setRaw(id);
    });
  }
  async function send(enter:boolean){
    if(!pane||isRaw||(!draft.text.trim()&&!draft.files.length))return;
    const shell=shellReady(pane);
    if(shell&&(!enter||draft.files.length||/[\r\n\t]/.test(draft.text))){
      tell('这里只能执行单行命令，多行操作请切换到终端');return;
    }
    if(!shell&&!usable(pane))return;
    if(pane.firstPrompt&&(!enter||pane.stale||draft.files.length||draft.text.trimStart().startsWith('/'))){
      tell('请先发送一条普通文字消息，或刷新会话状态');return;
    }
    if(pane.agent_status==='blocked'){tell('助手正在等待确认，请先打开原始终端');return}
    if(!enter&&draft.text.includes('\t')){
      tell('仅粘贴时不支持 Tab，请改用发送或先转为空格');return;
    }
    await operate('准备发送…',async(p,guard)=>{
      const text=await prepare(draft,gen,()=>verify(p,false),guard,setBusy);
      guard();setBusy('正在发送…');
      try{
        await invoke('herdr_send',{...target(gen,p),text,enter});
      }catch(e){throw Error(String(e)+'。草稿已保留，请先核对远端是否收到')}
      if(!ssh.current?.isCurrent(gen))return;
      agents.afterSend(p,text,enter);
      save(all=>{const next={...all};if(next[id]===draft)delete next[id];return next});
      if(current.current===id){
        if(enter)sent(n=>n+1);else bump(n=>n+1);
        index('');
        if(!enter)tell('已粘贴到助手输入框，尚未回车');
        if(shell||text.trim()==='/exit')window.setTimeout(()=>{if(agents.isCurrent())void agents.refresh(true)},800);
      }
    });
  }
  const canDrop=(e:React.DragEvent)=>e.dataTransfer.types.includes('Files')&&online&&!blocked&&!dialog&&!document.querySelector('.hs-sheet,.hd-edit');
  const toolbar=<div className="serverbar"><span className="dot"/>
    <QuotaButton open={()=>setDialog('quota')} disabled={blocked}/>
    <button aria-label="设置" title="设置" disabled={blocked} onClick={()=>setDialog('settings')}><Settings2 size={18}/></button>
    <button aria-label="断开连接" title="断开连接" disabled={blocked} onClick={disconnect}><Power size={17}/></button>
  </div>;
  return <div className="desktop" style={{'--hd-math-zoom':Math.max(1,reading.value/17),'--side-size':sidebar.value+'px'} as CSSProperties}
    onDragOver={e=>{e.preventDefault();if(canDrop(e)){dragging(true);e.dataTransfer.dropEffect='copy'}}}
    onDragLeave={e=>{if(!e.currentTarget.contains(e.relatedTarget as Node|null))dragging(false)}}
    onDrop={e=>{e.preventDefault();dragging(false);if(canDrop(e))attach(Array.from(e.dataTransfer.files))}}>
    {!online&&<Access link={link} connect={connect} cancel={()=>ssh.current?.stop()} updates={updates}/>}
    {online&&<Sidebar key={gen} agents={agents} settings={()=>setDialog('settings')} select={choose} terminal={directTerminal}
      blocked={blocked} notice={tell} recovery={recovery} rail={{brand:<Brand/>,footer:toolbar,icon:iconFor}}
      onClosed={prefix=>save(d=>Object.fromEntries(Object.entries(d).filter(([k])=>!k.startsWith(prefix+'/'))))}/>}
    <main className={'center'+(isRaw?' raw':'')} hidden={!online}
      style={{'--reader-width':width.measure} as CSSProperties}>
      {online&&<header className="topbar">
        <div className="subject"><h2>{direct?'Herdr 终端':pane?label(pane):'默认会话'}</h2>
          {direct?<span>共享焦点 · {serverLabel()}</span>:
            pane&&<span><StatusDot pane={pane}/>{name(pane)}　{pane.pane_id} · {isRaw?'共享焦点':status(pane)}</span>}</div>
        {!direct&&<button title="刷新当前会话" aria-label="刷新" onClick={()=>{void agents.refresh();bump(n=>n+1)}}><RefreshCw size={16} className={agents.loading?'spin':''}/></button>}
        <button className="mode" aria-label={isRaw||agents.previewing?'返回对话':'切换到终端'} title={isRaw||agents.previewing?'返回对话':agents.waiting?'查看只读终端':pane?'打开原始终端，焦点将同步至服务器':'打开 Herdr 共享终端'} disabled={blocked} onClick={terminal}>
          {isRaw||agents.previewing?<ArrowLeft size={17}/>:<SquareTerminal size={17}/>}{isRaw||agents.previewing?'对话':agents.waiting?'只读终端':'终端'}
        </button>
        {!isRaw&&<button className="mode" title={'对话目录  '+shortcut+' + .'} aria-label="打开对话目录" aria-expanded={visible}
          disabled={!pane||blocked||agents.waiting} onClick={()=>index(visible?'':id)}><ListOrdered size={18}/>目录</button>}
      </header>}
      <div className="hd-term" ref={node} hidden={!isRaw}/>
      {online&&(!isRaw||direct)&&(pane?<PreviewContext.Provider value={gen}>
        <Timeline key={gen+'/'+agents.viewKey} pane={pane} bookmarks={agents.bookmarks} gen={gen} posted={posted} scrollAfterSend={scroll.enabled} refresh={refresh}
          paused={isRaw||!!busy||!!dialog||visible} openTerminal={terminal} openNew={agents.openNew} returnToPrevious={agents.returnToPrevious} previewing={agents.previewing}
          outline={visible} closeOutline={()=>index('')} font={reading} readingWidth={width.measure} media={Media}/>
        {!direct&&<Composer key={agents.viewKey} pane={pane} busy={busy} draft={draft} update={update} attach={attach} send={send}/>}
      </PreviewContext.Provider>:!direct&&<div className="waiting">{agents.error||'正在读取会话…'}</div>)}
    </main>
    {online&&dialog==='quota'&&<QuotaDialog {...quota} close={()=>setDialog(null)}/>}
    {dialog&&dialog!=='quota'&&<div className="shade" onClick={()=>setDialog(null)}>
      <section className="settings" role="dialog" aria-modal="true" aria-label="设置" onClick={e=>e.stopPropagation()}>
        <header><h2>{dialog==='disconnect'?'断开 SSH 连接？':'设置'}</h2><button aria-label="关闭设置" onClick={()=>setDialog(null)}><X size={20}/></button></header>
        {dialog==='disconnect'?<>
          <p>这台电脑上未发送的草稿和附件将清空。服务器上正在运行的会话会保留。</p>
          <div className="actions"><button onClick={()=>setDialog(null)}>取消</button><button className="danger" onClick={stop}>确认断开</button></div>
        </>:<>
          <FontControl {...reading}/>
          <ReadingWidth {...width}/>
          {scroll.control}
          <FontControl {...sidebar}/>
          <div className="hd-setting">终端字号<div className="hd-row">
            {[-1,0,1].map(i=><button key={i} aria-label={i?i>0?'放大终端':'缩小终端':'恢复终端字号'} disabled={termSize+i<9||termSize+i>22}
              onClick={()=>{const n=i?termSize+i:15;localStorage.setItem('herdr.size',String(n));font(n)}}>{i?i>0?<Plus size={17}/>:<Minus size={17}/>:termSize}</button>)}
          </div></div>
          <Appearance {...appearance}/>
          {online&&<Diagnostics key={link.gen} gen={link.gen}/>}
          <SpeechSettings/>
          {updates}
          <h3><Command size={16}/>快捷键</h3>
          <p>搜索会话或目录　{shortcut} + K　　对话目录　{shortcut} + .<br/>新建会话　{shortcut} + Shift + N　　换行　Shift + Enter</p>
          <h3><CircleHelp size={16}/>附件与预览</h3>
          <p>可粘贴截图或拖入文件。每次最多 8 个附件，单个 20 MB，合计 64 MB。发送时上传至服务器的 ~/.herdr-uploads，文件会保留。</p>
          <div className="signed"><Check size={16}/>{serverLabel()} · {source.current==='device'?'Herdr 设备密钥':systemKey[source.current]}</div>
          <button className="danger" onClick={disconnect}><Power size={15}/>断开连接</button>
        </>}
      </section>
    </div>}
    {drag&&<div className="drop"><UploadCloud/>松开添加到当前对话</div>}
    {note&&<div role="status" className="toast" onClick={()=>show('')}>{note}</div>}
  </div>;
}
createRoot(document.getElementById('root')!).render(<StrictMode><App/></StrictMode>);
