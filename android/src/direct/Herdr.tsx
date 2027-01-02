import { useQuote } from '../../../ui/direct/Quote';
import { dismissSessionDialog } from '../../../ui/direct/SessionDialog';
import { Diagnostics } from '../../../ui/direct/Diagnostics';
import { useQuota } from '../../../ui/direct/Quota';
import { QuotaDialog } from '../../../ui/direct/QuotaDialog';
import { ServerForm } from '../../../ui/direct/ServerForm';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { invoke } from '@tauri-apps/api/core';
import {
  ArrowDown, ArrowLeft, ArrowRight, ArrowUp, BookOpen, Check, ChevronRight, ClipboardPaste,
  Copy, CornerDownLeft, ImagePlus, KeyRound, Keyboard, Mic, PanelsTopLeft, Power, Server, Settings2,
  ShieldCheck, Smartphone, SquareTerminal, X, Menu, RefreshCw, ChevronDown, Plus, ListOrdered,
} from 'lucide-react';
import { onConnected, setKeepAlive } from '../lib/android';
import { Connection, idle, keep, size } from './connection';
import { paste } from '../../../ui/direct/content';
import { serverLabel } from '../../../ui/direct/profiles';
import { useLaunchRecovery } from '../../../ui/direct/SessionManager';
import { Reader } from './Reader';
import { KeyFingerprint } from '../../../ui/direct/KeyFingerprint';
import { FontControl, useFontSize } from '../../../ui/direct/FontSize';
import { Appearance, useAppearance } from '../../../ui/direct/Appearance';
import { SpeechSettings } from '../../../ui/direct/Speech';
import { useAppUpdates } from '../../../ui/direct/AppUpdates';
import { version } from '../../package.json';
import '@xterm/xterm/css/xterm.css';
import './herdr.css';
import { Sidebar, Timeline, identity, label, name, status, StatusDot, target, usable, shellReady, useAgents, useScrollAfterSend, type Pane } from '../../../ui/direct/Conversations';
import './chat.css';
import '../../../ui/direct/outline.css';

const appTitle = document.title;
const native = window.HerdrDirect;
const keys = [
  // Keep selection and confirmation within reach even on narrow screens.
  ['Esc', '\x1b'], ['Tab', '\t'], ['上', '\x1b[A', ArrowUp], ['下', '\x1b[B', ArrowDown], ['回车', '\r', CornerDownLeft],
  ['左', '\x1b[D', ArrowLeft], ['右', '\x1b[C', ArrowRight], ['退格', '\x7f'],
  ['Ctrl C', '\x03'], ['Ctrl B', '\x02'], ['Ctrl D', '\x04'], ['Ctrl L', '\x0c'],
] as const;
// Only send a Herdr prefix on an explicit tap.
const shortcuts = [
  ['放大 / 还原面板', 'z', 'Z'], ['切换侧栏', 'b', 'B'],
  ['下个面板', '\t', 'Tab'], ['上个面板', '\x1b[Z', '⇧ Tab'],
  ['上个标签', 'p', 'P'], ['下个标签', 'n', 'N'],
];
type Photo = { data: string; path?: string };
const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/^服务器操作失败（1）(?=.+)/,'');

export default function Herdr() {
  const node = useRef<HTMLDivElement>(null);
  const ssh = useRef<Connection>();
  const draft = useRef<HTMLTextAreaElement>(null);

  const [sending, setSending] = useState('');
  const [picking, setPicking] = useState(false);
  const [link, setLink] = useState(idle);
  const [serverReady,setServerReady]=useState(false);
  const [pub, setPub] = useState(() => native?.publicKey() || '');
  const [generated, setGenerated] = useState(false);
  const [working, setWorking] = useState(false);
  const [copied, setCopied] = useState(false);
  const [settings, setSettings] = useState(false);
  const [quotaOpen, setQuotaOpen] = useState(false);
  const [menu, setMenu] = useState(false);
  const [reader, setReader] = useState(false);
  const [background, setBackground] = useState(keep);
  const [font, setFont] = useState(size);
  const reading = useFontSize('read', 17);
  const sidebar = useFontSize('sidebar', 16);
  const appearance = useAppearance();
  const scroll=useScrollAfterSend();
  const updates = useAppUpdates(version,'android');
  const [outlineFor,setOutlineFor] = useState('');
  const [note, setNote] = useState('');
  const timer = useRef(0);
  const online = link.state === 'online';
  const connecting = link.state === 'opening' || link.state === 'retry';
  const liveGen=online ? link.gen : 0;
  const agents = useAgents(liveGen,()=>!!ssh.current?.isCurrent(liveGen),ssh);
  const quota = useQuota(liveGen,agents.isCurrent);
  const recovery=useLaunchRecovery(liveGen,agents.refresh,()=>agents.setDrawer(true),agents.isCurrent);
  const pane = agents.current;
  const terminal=agents.direct;
  const pin=agents.pin;
  const terminalHost=pin?.connection||ssh.current;
  useEffect(()=>{if(terminal)setNote('')},[terminal]);
  const darkTerminal=terminal && online && !settings && !reader;
  useEffect(()=>{
    native?.chatBars?.(darkTerminal || appearance.scheme==='dark');
  },[darkTerminal,appearance.scheme]);
  const commandLine = !terminal && shellReady(pane);
  const [extra, setExtra] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [posted, setPosted] = useState(0);
  const [voicing,setVoicing] = useState(false);
  const [drafts, setDrafts] = useState<Record<string,{text:string;images:Photo[]}>>({});
  const [confirmStop, setConfirmStop] = useState(false);
  const [resetKey, setResetKey] = useState(false);
  const [keyState,setKeyState]=useState(()=>native?.keyState?.());
  const [previousKey,setPreviousKey]=useState(()=>native?.previousPublicKey?.()||'');
  const keyError=keyState==='invalid'||keyState==='locked'||keyState==='unavailable';
  const selected=pane&&!agents.waiting?identity(pane):'';
  const id = terminal ? 'direct/'+liveGen+'/'+(pin?'agent/':'shared/')+agents.viewKey : selected;
  const showOutline = !!id && outlineFor===id && !agents.drawer && online && !terminal && !settings;
  useEffect(()=>{
    if (!showOutline && outlineFor) setOutlineFor('');
  },[showOutline,outlineFor]);
  const active = useRef(id); active.current = id;
  const media = useRef<{gen:number;id:string;token:string;type:'photo'|'voice'}>();
  const mediaSerial=useRef(0);
  const mediaTimer=useRef(0);
  const sendToken=useRef(0);
  const inSend=useRef(false);
  const [typing,setTyping]=useState(false);
  const keysLane=useRef({gen:0,id:'',broken:false,count:0,tail:Promise.resolve()});
  const draftKey=terminal?id:agents.viewKey;
  const {text,images} = drafts[draftKey] || {text:'',images:[]};
  const hasDrafts=Object.values(drafts).some(d=>d.text||d.images.length);
  function setText(value:string) {
    setDrafts(d => ({...d,[draftKey]:{text:value,images:d[draftKey]?.images || []}}));
  }
  const quote=useQuote(draft,liveGen+'/'+id,text,setText);
  function setImages(value:Photo[]) {
    setDrafts(d => ({...d,[draftKey]:{images:value,text:d[draftKey]?.text || ''}}));
  }
  function removeDrafts(key:string) {
    setDrafts(d=>Object.fromEntries(Object.entries(d).filter(([id])=>
      !id.startsWith(key+'/')&&!['shared','agent'].some(kind=>id.startsWith('direct/'+liveGen+'/'+kind+'/'+key+'/')))));
  }
  const occupied = !online || !!sending || picking || agents.locatingNow || voicing;
  const blocked = occupied || typing;
  const composeLocked=blocked||(!terminal&&agents.waiting);
  const blockRef=useRef(blocked);blockRef.current=blocked;
  const origin = useRef<{x:number;y:number}>();
  function openOutline(){
    if(!id||blocked||agents.drawer||terminal||settings||!online||agents.waiting)return;
    draft.current?.blur();
    setExtra(false);
    setOutlineFor(id);
  }
  const openList = () => {
    if (blocked) return;
    setExtra(false); agents.setDrawer(true); void agents.refresh();
  };
  function choose(p:Pane) {
    if (blockRef.current||inSend.current) return false;
    setPosted(0);setExtra(false);
    return agents.choose(p);
  }
  const verify=(p:Pane,focused:boolean)=>invoke<void>('herdr_check',{...target(link.gen,p),focused});
  function directTerminal(){
    if(blocked||inSend.current||!ssh.current?.isCurrent(liveGen))return;
    draft.current?.blur();
    setExtra(false);setOutlineFor('');
    agents.enterDirect();
  }
  function openTerminal(){
    if(blocked||inSend.current)return;
    if(agents.previewing){agents.togglePreview();return}
    draft.current?.blur();
    setExtra(false);setOutlineFor('');
    void agents.openTerminal();
  }
  function leaveTerminal(){
    terminalHost?.term.blur();
    setMenu(false);
    agents.leaveDirect();
    if(!pane)agents.setDrawer(true);
  }
  useEffect(()=>{
    if(keysLane.current.id!==id){
      keysLane.current={gen:liveGen,id,broken:false,count:0,tail:Promise.resolve()};
      setTyping(false);
    }
  },[id,liveGen]);
  function keyPress(key:string) {
    if(!pane || !usable(pane) || occupied || inSend.current) return;
    const gen=link.gen;
    if(keysLane.current.id!==id||keysLane.current.gen!==gen||keysLane.current.broken)
      keysLane.current={gen,id,broken:false,count:0,tail:Promise.resolve()};
    const lane=keysLane.current;
    if(lane.count>=16){notify('请等待上一组按键完成');return;}
    lane.count++;setTyping(true);
    const valid=()=>lane===keysLane.current&&!lane.broken&&active.current===id&&ssh.current?.isCurrent(gen);
    lane.tail=lane.tail.then(async()=>{
      if(!valid())return;
      await invoke('herdr_key',{...target(gen,pane),key});
      if(valid())setRefresh(n=>n+1);
    }).catch(e=>{
      if(valid()){notify(message(e)+'，后续按键已取消');void agents.refresh();}
      lane.broken=true;
    }).finally(()=>{
      lane.count--;
      if(lane===keysLane.current&&!lane.count)setTyping(false);
    });
  }

  function endMedia(){
    clearTimeout(mediaTimer.current);media.current=undefined;
    setPicking(false);setVoicing(false);
  }
  function startMedia(type:'photo'|'voice'){
    if(!native||!id||media.current||blocked)return;
    const token=String(link.gen)+'-'+(++mediaSerial.current);
    media.current={id,gen:link.gen,token,type};
    mediaTimer.current=window.setTimeout(()=>{
      if(media.current?.token===token){endMedia();notify('系统输入超时，请重新选择');}
    },120000);
    try {
      if(type==='photo'){setPicking(true);native.pickImages(token);}
      else {setVoicing(true);native.voice(token);}
    } catch(e){endMedia();notify(message(e));}
  }

  function notify(msg: string) {
    clearTimeout(timer.current);
    setNote(msg);
    timer.current = window.setTimeout(() => setNote(''), 4100);
  }
  useEffect(() => {
    const c = new Connection(node.current!, next => {
      setLink(next);
      if (next.state !== 'online') {
        // The shared PTY has no stable destination across SSH connections.
        setDrafts(d=>Object.fromEntries(Object.entries(d).filter(([id])=>!id.startsWith('direct/'))));
        setQuotaOpen(false); setSettings(false); setReader(false); setMenu(false); setExtra(false);
        endMedia();keysLane.current.broken=true;setTyping(false);
        sendToken.current++;inSend.current=false;setSending('');setConfirmStop(false);
        if(next.state==='idle')setKeyState(native?.keyState?.());
      } else {setNote('');setGenerated(false);}
    }, notify);
    ssh.current = c;
    const onNotice = (e: Event) => notify((e as CustomEvent<string>).detail);
    window.addEventListener('herdr-notice', onNotice);
    window.__herdrVoice = (result,error,token) => {
      const pending=media.current;
      if(!pending||pending.type!=='voice'||(token!==undefined&&pending.token!==token))return;
      endMedia();
      if(!c.isCurrent(pending.gen))return;
      const k=pending.id;
      if(error)notify(error);
      if(result)setDrafts(d=>({...d,[k]:{text:(d[k]?.text||'')+result,images:d[k]?.images||[]}}));
      if(k===active.current&&(result||error))draft.current?.focus();
    };
    window.__herdrPhoto = (data,error,token) => {
      const pending=media.current;
      if(!pending||pending.type!=='photo'||(token!==undefined&&pending.token!==token))return;
      if(!c.isCurrent(pending.gen)||(!data&&!error)){endMedia();return;}
      if(error){notify(error);return;}
      const k=pending.id;
      setDrafts(d=>({...d,[k]:{text:d[k]?.text||'',images:[...(d[k]?.images||[]),{data}].slice(0,4)}}));
    };
    return () => {
      clearTimeout(timer.current);clearTimeout(mediaTimer.current);
      media.current=undefined;
      window.removeEventListener('herdr-notice', onNotice);
      delete window.__herdrVoice;
      delete window.__herdrPhoto;
      c.destroy();
    };
  }, []);


  useEffect(() => {
    window.__herdrBack = () => {
      if(dismissSessionDialog())return 'hint';
      if (quotaOpen) {setQuotaOpen(false);return 'hint';}
      if (inSend.current||keysLane.current.count>0) {notify('正在写入，请稍候');return 'hint';}
      if (showOutline) setOutlineFor('');
      else if (menu) setMenu(false);
      else if (reader) setReader(false);
      else if (settings) {setConfirmStop(false);setSettings(false);}
      else if (terminal) leaveTerminal();
      else if (online && agents.drawer) {
        if(window.dispatchEvent(new Event('herdr-drawer-back',{cancelable:true}))) agents.setDrawer(false);
      }
      else if(agents.previewing)agents.togglePreview();
      else if (extra) setExtra(false);
      else if (connecting) ssh.current?.stop();
      else return 'exit';
      return 'hint';
    };
    return () => { delete window.__herdrBack; };
  }, [quotaOpen, settings, reader, connecting, menu, agents.drawer, agents.previewing, extra, terminal, online, link.gen, showOutline]);
  useEffect(() => {
    const el = draft.current;
    if (!el || !online) return;
    el.style.height = 'auto';
    el.style.height = Math.min(114, el.scrollHeight) + 'px';
  }, [text, online, id]);
  useEffect(() => {
    const c = terminalHost;
    if (c) { c.term.options.fontSize = font; c.resize(); }
  }, [font, online, reader, settings, terminal, terminalHost]);

  async function generate(replace=false) {
    if (!native || working || (pub&&!replace)) return;
    if(replace && (!resetKey||native.keyState?.()!=='invalid'||!pub))return;
    setWorking(true);
    try {
      const saved = await invoke<string>('ssh_keygen', { oldPublic: replace ? pub : null });
      if (!saved || saved !== native.publicKey()) throw new Error('未能确认密钥已保存，请重新检查');
      setPub(saved); setGenerated(true);setResetKey(false);setCopied(false);
      setKeyState(native.keyState?.());setPreviousKey(native.previousPublicKey?.()||'');
    } catch (e) { notify(message(e)); }
    finally { setWorking(false); }
  }
  function copy() {
    if (native?.copyPublicKey()) { setCopied(true); notify('已复制完整公钥，可粘贴到服务器'); }
    else notify('复制失败，请长按下方公钥手动复制');
  }
  async function send(enter: boolean) {
    const c = terminal ? terminalHost : ssh.current;
    if (composeLocked || !c || (!terminal&&!pane) || !id || inSend.current || keysLane.current.count>0 ||
        (terminal&&images.length>0) ||
        (!terminal&&!usable(pane)&&!commandLine) || (!text.trim() && !images.length)) return;
    if(!terminal&&pane?.firstPrompt&&(!enter||pane.stale||images.length||text.trimStart().startsWith('/'))){
      notify('请先发送一条普通文字消息，或刷新会话状态');return;
    }
    if(!terminal&&(agents.asking||pane?.agent_status==='blocked')){notify('该面板正在等待确认，请先回答当前问题');return;}
    if(commandLine&&(!enter||images.length||/[\r\n\t]/.test(text))){
      notify('这里只能发送单行命令。多行输入请打开原始终端');return;
    }
    if(!terminal&&!enter&&text.includes('\t')){
      notify('仅粘贴时不支持 Tab，请改用发送或先转为空格');return;
    }
    const gen=terminal?c.generation:link.gen, ticket=++sendToken.current;
    const current=()=>sendToken.current===ticket && c.isCurrent(gen) && active.current===id;
    const guard=()=>{if(!current())throw new Error('会话已变化');};
    inSend.current=true;
    setSending('准备发送…');
    async function content() {
      guard();
      const files:string[]=[];
      for (const [i,img] of images.entries()) {
        await verify(pane!,false);guard();
        setSending('上传图片 '+(i+1)+'/'+images.length);
        if (!img.path) {
          const result=await invoke<string>('herdr_upload',{gen,data:img.data});
          guard();
          if(!/^\/(?:[\w.-]+\/)*\.claudedeck-images\/phone-[a-zA-Z0-9]{12}\.jpg$/.test(result))
            throw new Error('服务器返回的图片路径不符合预期');
          img.path=result;
        }
        files.push(img.path);
      }
      if(images.length)await verify(pane!,false);
      guard();setSending('正在写入…');
      return (files.length?'请读取图片 '+files.join(' ')+' 。':'')+text;
    }
    try {
      if(terminal){
        paste(text,c.term.modes.bracketedPasteMode);
        // Each PTY owns its screen, keyboard queue and draft.
        await c.pasteToTerminal(gen,text,enter,current);
      } else {
        const data=await content();guard();
        await invoke('herdr_send',{...target(gen,pane!),text:data,enter});
        if(ticket===sendToken.current)agents.afterSend(pane!,data,enter);
        if(current()){
          if(enter)setPosted(n=>n+1);else setRefresh(n=>n+1);
          setExtra(false);
          if(!enter)notify('已粘贴，尚未回车');
          if(enter&&(commandLine||text.trim()==='/exit')){
            window.setTimeout(()=>{if(agents.isCurrent())void agents.refresh(true);},800);
          }
        }
      }
      // An acknowledged operation only clears its own draft. Never mutate
      // drafts after a disconnect, including a late reply after reconnection.
      if(ticket===sendToken.current && c.isCurrent(gen)){
        setDrafts(d=>{const next={...d};delete next[id];return next;});
      }
    } catch(e) {
      if(ticket===sendToken.current){
        notify(message(e)+'。请核对原终端，草稿已保留');
        if(!terminal)void agents.refresh();
      }
    } finally {
      if(ticket===sendToken.current){inSend.current=false;setSending('');}
    }
  }

  function disconnect(){
    if(hasDrafts&&!confirmStop){setConfirmStop(true);return;}
    endMedia();setDrafts({});agents.setDrawer(true);ssh.current?.stop();
  }

  return <main className={'hd-root mobile-root' + (darkTerminal ? ' hd-terminal-bars' : '')}
    style={{'--hd-math-zoom':Math.max(1,reading.value/17),'--side-size':sidebar.value+'px'} as CSSProperties}>
    <div className={'hd-session' + (terminal?'':' hd-chat') + (!online?' hd-hidden':'')} aria-hidden={!online||reader||settings}
      onTouchStart={e=>{
        const t=e.touches[0];
        origin.current=e.touches.length===1 && !showOutline && !agents.drawer && !terminal &&
          !(e.target as Element).closest('pre,.table-scroll,.katex-display,textarea,input,.hd-keys,.hd-photos')
          ? {x:t.clientX,y:t.clientY}:undefined;
      }}
      onTouchEnd={e=>{
        const t=e.changedTouches[0],o=origin.current;
        origin.current=undefined;
        if(!o||window.getSelection()?.isCollapsed===false||terminal||agents.drawer||showOutline||Math.abs(o.y-t.clientY)>=52)return;
        if(o.x<65 && t.clientX-o.x>72) openList();
        if(o.x>e.currentTarget.getBoundingClientRect().right-65 && o.x-t.clientX>72) openOutline();
      }}>
      {terminal ? <header className="hd-row">
        <button aria-label="返回对话" disabled={blocked} onClick={leaveTerminal}><ArrowLeft size={20}/> 对话</button>
        <div className="hd-direct-host"><strong>{pin?label(pin.pane,name(pin.pane)):"Herdr · 共享焦点"}</strong><small>{pin?"会话终端 · "+pin.pane.pane_id:serverLabel()}</small></div>
        {pin?<button className="hd-push" disabled={blocked} onClick={directTerminal}>共享终端</button>:<button className="hd-push" disabled={!!sending} aria-label="Herdr 快捷操作" onClick={() => setMenu(true)}><PanelsTopLeft size={19}/></button>}
        <button aria-label="连接设置" disabled={!!sending} onClick={() => setSettings(true)}><Settings2 size={20}/></button>
      </header>:
        <nav className="hd-mobilebar">
          <button className="hd-circle" aria-label="打开会话列表" disabled={blocked} onClick={openList}><Menu size={22}/></button>
          <button className="hd-current" aria-label="选择会话" disabled={blocked} onClick={openList}>
            <b><span>{pane?label(pane,name(pane)):appTitle}</span><ChevronDown size={14}/></b>
            <small>{pane?<><StatusDot pane={agents.asking?{...pane,agent_status:"blocked"}:pane}/>{pane.pane_id} · {agents.asking?"等待回答":status(pane)}</>:serverLabel()}</small>
          </button>
          <div className="hd-tools">
            <button aria-label="刷新" onClick={()=>{setRefresh(n=>n+1);void agents.refresh();}}><RefreshCw size={18}/></button>
            <button aria-label={agents.previewing?'返回对话':'切换到终端'} disabled={blocked} onClick={openTerminal}>
              {agents.previewing?<ArrowLeft size={20}/>:<SquareTerminal size={20}/>}
            </button>
            <button aria-label="连接设置" disabled={blocked} onClick={()=>setSettings(true)}><Settings2 size={19}/></button>
            <button aria-label="打开对话目录" aria-expanded={showOutline} disabled={blocked||!pane||agents.waiting} onClick={openOutline}><ListOrdered size={21}/></button>
          </div>
        </nav>}
      {agents.terminalDialog}
      {online&&pane?<Timeline onQuestion={agents.setAsking} quote={quote.insert} key={link.gen+'/'+agents.viewKey} gen={link.gen} pane={pane} bookmarks={agents.bookmarks} posted={posted} scrollAfterSend={scroll.enabled} refresh={refresh}
        openTerminal={openTerminal} togglePreview={agents.togglePreview} openNew={agents.openNew} returnToPrevious={agents.returnToPrevious} paused={terminal||agents.drawer||settings||blocked||quotaOpen||showOutline} previewing={agents.previewing}
        outline={showOutline} closeOutline={()=>setOutlineFor('')} font={reading}/> :
        !terminal&&<div className="hd-empty"><p>{agents.error||'正在获取会话…'}</p><button onClick={openList}>查看会话列表</button></div>}
      <div className={pin?"hd-parked":"hd-term"} ref={node} hidden={!!pin}/>
      {agents.panelScreen}
      {terminal && <div className="hd-keys">
        <button aria-label="终端键盘" disabled={!!sending} onClick={() => terminalHost?.term.focus()}><Keyboard size={19}/></button>
        {keys.map(([label, data, Icon]) => <button key={label} aria-label={label}
          onMouseDown={e => e.preventDefault()} disabled={!!sending} onClick={() => terminalHost?.key(data)}>
          {Icon ? <Icon size={17}/> : label}</button>)}
      </div>}
      {!terminal&&extra&&!pane?.firstPrompt&&usable(pane)&&<div className="hd-keys">
        {[['回车','enter'],['Esc','esc'],['Tab','tab'],['↑','up'],['↓','down'],['Ctrl C','ctrl+c']].map(([title,key])=>
          <button key={key} disabled={occupied} onClick={()=>keyPress(key)}>{title}</button>)}
      </div>}
      {images.length > 0 && <div className="hd-photos">
        {images.map(({ data }, i) => <button key={i} disabled={!!sending||agents.waiting} aria-label={'移除图片 ' + (i + 1)} onClick={() => setImages(images.filter((_, j) => j !== i))}>
          <img src={'data:image/jpeg;base64,' + data} alt=""/><X size={15}/>
        </button>)}
        <small>上传至服务器并发送路径<br/>请确认当前面板能读图</small>
      </div>}
      {!terminal&&!composeLocked&&quote.undo}
      {(terminal || usable(pane) || agents.waiting || commandLine) && <div className="hd-compose">
        {commandLine||terminal?<SquareTerminal className="hd-shell-icon" size={20} aria-hidden/>:<>
        {!terminal && !pane?.firstPrompt && !text && !images.length && <button aria-label="更多按键" disabled={agents.waiting} onClick={()=>setExtra(!extra)}>{extra?<X size={20}/>:<Plus size={22}/>}</button>}
        {!pane?.firstPrompt&&<button aria-label="选择图片" disabled={composeLocked || images.length >= 4} onClick={() => {
          if (images.length) notify('最多四张，超出的图片会略过');
          startMedia('photo');
        }}><ImagePlus size={21}/></button>}
        <button aria-label="语音输入" disabled={composeLocked} onClick={() => startMedia('voice')}><Mic size={21}/></button>
        </>}
        <textarea key={draftKey} aria-label="输入草稿" rows={1} ref={draft} placeholder={pin?'发到 '+pin.pane.pane_id:terminal?'发到屏幕上选中的面板':agents.draftOnly||agents.asking?'可继续写草稿，暂不发送':agents.waiting?'正在核对会话':pane?.firstPrompt?'新对话的第一条消息':commandLine?'输入单行命令':pane?'回复 '+name(pane):''} value={text}
          readOnly={!!sending||agents.locatingNow||(!terminal&&agents.waiting&&!agents.draftOnly)} onChange={e => setText(e.target.value)} />
        {!commandLine&&(terminal || !pane?.firstPrompt&&(text || images.length>0)) && <button aria-label="仅粘贴，不回车" disabled={composeLocked || (!terminal&&agents.asking) || (!text.trim() && !images.length)} onClick={() => send(false)}><ClipboardPaste size={18}/></button>}
        <button className={'hd-send'+(commandLine?' hd-execute':'')} aria-label="发送并回车" disabled={composeLocked || (!terminal&&agents.asking) || (!text.trim() && !images.length)} onClick={() => send(true)}>{commandLine?'执行':<ArrowUp size={21}/>}</button>
      </div>}
      {online && agents.drawer && !terminal && <Sidebar key={link.gen} agents={agents} select={choose} notice={notify}
        showQuota={()=>setQuotaOpen(true)}
        onClosed={removeDrafts} blocked={blocked} recovery={recovery} terminal={directTerminal}
        settings={()=>{agents.setDrawer(false);setSettings(true);}}/>}
      {online && quotaOpen && <QuotaDialog {...quota} close={()=>setQuotaOpen(false)}/>}
      {(picking || sending || agents.locatingNow) && <small className="hd-job">{agents.locatingNow?'正在定位终端…':sending || '正在选择图片…'}</small>}
      {menu && <div className="hd-shade" onClick={() => setMenu(false)}>
        <section role="dialog" aria-label="Herdr 快捷操作" onClick={e => e.stopPropagation()}>
          <div className="hd-row"><strong>Herdr 快捷操作</strong><button className="hd-push" aria-label="关闭操作" onClick={() => setMenu(false)}><X size={20}/></button></div>
          <p>操作会同步到默认会话。窄屏可先放大当前面板。</p>
          <div className="hd-actions">{shortcuts.map(([label, key, hint]) => <button key={label} onClick={() => {
            setMenu(false);
            ssh.current?.key('\x02' + key);
          }}>{label}<small>Ctrl B · {hint}</small></button>)}</div>
        </section>
      </div>}
    </div>
    {(!online || settings) && <div className="hd-setup">
      <div className="hd-inner">
        <header className="hd-row">
          <SquareTerminal size={24}/><b>{appTitle}</b>
          {online ? <button className="hd-push" aria-label="返回终端" onClick={() => {setSettings(false);setConfirmStop(false);}}><X size={23}/></button>
            : <button className="hd-push" disabled={connecting} onClick={() => setReader(true)}><BookOpen size={17}/>排版预览</button>}
        </header>
        <h1>{online ? '连接设置' : pub && !generated ? '连接 Herdr' : '设置手机密钥'}</h1>
        <ServerForm busy={connecting||working} online={online} hasKey={!!pub&&!keyError} ready={setServerReady}/>
        {!native && <p role="alert">未检测到安全密钥模块。请更新 Android 系统 WebView，重新打开已安装的应用。</p>}
        {!online && link.message && <p className="hd-status" role="status">{link.message}</p>}
        {link.state==='retry' && <button className="hd-cta" onClick={()=>ssh.current?.connect()}>立即重连</button>}
        {!online&&keyError&&<div className="hd-step">
          <p role="alert">{keyState==='invalid'?'本机密钥已失效。换钥后需要在服务器重新登记公钥。':'暂时无法读取密钥，请解锁手机后重试。'}</p>
          <button className="hd-copy" onClick={()=>{setKeyState(native?.keyState?.());setPub(native?.publicKey()||'');setResetKey(false);}}>重新检查密钥</button>
          {keyState==='invalid'&&native&&pub&&<>
            {resetKey&&<p>确认生成新密钥？旧公钥将保留供你在服务器撤销。请保留电脑 SSH 登录。</p>}
            <button className="hd-cta" disabled={working} onClick={()=>resetKey?generate(true):setResetKey(true)}>
              {working?'正在生成…':resetKey?'确认更换失效密钥':'恢复手机密钥'}
            </button>
            {resetKey&&<button className="hd-copy" onClick={()=>setResetKey(false)}>取消</button>}
          </>}
        </div>}
        {previousKey&&<details><summary>待核对的旧公钥</summary><p>新公钥登录成功后，检查并移除服务器上这一行旧公钥。</p><p className="hd-pub">{previousKey}</p></details>}
        {!online && pub && !generated && !keyError && <button className="hd-cta" disabled={!connecting&&!serverReady} onClick={() => connecting ? ssh.current?.stop() : ssh.current?.connect()}>
          {connecting ? '取消连接' : link.exhausted ? '重新连接' : '连接默认会话'}<ArrowRight size={19}/></button>}
        {(!online && !keyError && (!pub || generated)) && <>
          <div className="hd-step"><Smartphone/><div><b>{pub ? '手机密钥已生成' : '在这台手机上生成密钥'}</b>
            <p>Ed25519 私钥加密保存在本机。只需把公钥交给服务器。</p>
            {!pub && <button className="hd-cta" disabled={!native || working} onClick={()=>generate()}><KeyRound size={18}/>{working ? '正在生成…' : '生成手机密钥'}</button>}
          </div></div>
          <div className="hd-step"><Server/><div><b>在服务器上追加公钥</b><p>将整行公钥追加到目标用户的文件末尾，保留原有内容。</p><code>~/.ssh/authorized_keys</code>
            {pub && <><p className="hd-pub">{pub}</p><KeyFingerprint value={pub}/><button className="hd-copy" onClick={copy}>{copied ? <Check/> : <Copy/>}复制公钥</button></>}
          </div></div>
          <button className="hd-cta" disabled={!pub||(!connecting&&!serverReady)} onClick={() => connecting ? ssh.current?.stop() : ssh.current?.connect()}>
            {connecting ? '取消连接' : '已添加公钥，连接 Herdr'}<ArrowRight size={19}/></button>
        </>}
        {pub && (online || !generated) && <details>
          <summary><KeyRound/>本机公钥<ChevronRight/></summary>
          <p>把下面整行追加到目标用户的 <code>~/.ssh/authorized_keys</code>。撤销访问时，删除服务器上的这行公钥。</p>
          <p className="hd-pub">{pub}</p><KeyFingerprint value={pub}/><button className="hd-copy" onClick={copy}><Copy/>复制公钥</button>
        </details>}
        <div className="hd-setting hd-row"><span>后台保持连接</span><input type="checkbox" checked={background} aria-label="后台保持连接" onChange={e => {
          const on = e.target.checked;
          setBackground(on); localStorage.setItem('herdr.keep', on ? '1' : '0');
          if (online && on) onConnected(true); else setKeepAlive(false);
        }}/></div>
        {background && <div className="hd-battery">
          <p>锁屏时无法读取密钥，解锁并返回应用后可继续重连。小米 15 如果锁屏后断开，请在系统「电池」中找到 Herdr Remote，选择「无限制」。这会增加耗电。</p>
          <button className="hd-copy" onClick={() => native?.appSettings()}>打开应用详情<ChevronRight size={15}/></button>
        </div>}
        <Appearance {...appearance}/>
        <FontControl {...reading}/>
        {scroll.control}
        <FontControl {...sidebar}/>
        <div className="hd-setting hd-row">终端字号<div className="hd-row hd-push">
          {[-1, 0, 1].map(i => i ? <button aria-label={i < 0 ? '缩小' : '放大'} key={i} disabled={font + i < 9 || font + i > 22} onClick={() => {
            localStorage.setItem('herdr.size', String(font + i)); setFont(font + i);
          }}>{i < 0 ? '−' : '+'}</button> : <code key={i}>{font}</code>)}</div>
        </div>
        {online&&<Diagnostics key={link.gen} gen={link.gen}/>}
        <SpeechSettings/>
        {updates}
        <details><summary><ShieldCheck/>使用与安全<ChevronRight/></summary>
          <p>首次登录前，请通过服务器管理控制台核对 SSH 主机指纹。</p>
          <p>手机解锁后，能使用本应用的人可直接连接已授权的服务器。手机丢失时，请从可信设备登录服务器，在 <code>~/.ssh/authorized_keys</code> 中删除这台手机的公钥，并终止对应的 SSH 连接。</p>
          <p>卸载或清除应用数据会丢失私钥。启用后台连接会显示常驻通知，也会增加耗电。</p>
          <p>左上角打开会话列表。对话发送前会核对助手身份。原始终端和电脑共享焦点，请先确认终端画面再输入。剪贴板按钮只粘贴，向上箭头会再按回车。语音由系统识别服务处理，可能联网。</p>
          <p>图片会压缩为 JPEG，上传到 ~/.claudedeck-images 并保留。请在可读图的助手面板使用。对话优先读取当前 Agent 的用户消息和回复，无法确认来源时显示终端输出。</p>
        </details>
        {online&&confirmStop&&hasDrafts&&<p role="alert">断开将清空手机中的未发送草稿和附件。<button onClick={()=>setConfirmStop(false)}>取消</button></p>}
        {online && <button className="hd-stop" disabled={!!sending||typing} onClick={disconnect}><Power size={18}/>{confirmStop&&hasDrafts?'确认断开并清空草稿':'断开手机连接'}</button>}
      </div>
    </div>}
    {reader && <Reader gen={online ? link.gen : 0} font={reading.value} close={() => setReader(false)}/>}
    {note && <div role="status" className="hd-note">{note}</div>}
  </main>;
}
