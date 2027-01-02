import {useEffect, useRef, useState} from 'react';
import {invoke} from '@tauri-apps/api/core';
import {Check, ChevronDown, ChevronUp, MessageCircleQuestion, SquareTerminal} from 'lucide-react';
import type {AgentAddress} from './connection';
import type {Pane} from './agentStatus';
import './question.css';

export const agentAddress=(p:Pane):AgentAddress=>({
  paneId:p.pane_id, terminalId:p.terminal_id, binding:p.binding||null, agent:p.agent||'',
});

// Terminal soft wraps add a newline and indentation to long CJK labels.
const unwrapped=(value:string)=>value.replace(/\n[ \t]*/g,'');
type Action=string|number|{draft:string};
type Card={mode?:'queued'|'expanded';editable?:boolean;yesNo?:boolean;token:string;title:string;options:string[];selected:number;hint:string;screen:string};

function decode(raw:string):Card|{notice:string}|null {
  const card=JSON.parse(raw);
  if(card===null)return null;
  if(typeof card?.notice==='string'&&card.notice.length<=512)return {notice:card.notice};
  if(!card||!Array.isArray(card.options)||card.options.length>16||
     ![card.title,card.hint,card.screen,...card.options].every(s=>typeof s==='string'&&s.length<=131072)||
     !Number.isInteger(card.selected)||card.selected>=card.options.length||card.selected<(card.options.length&&card.mode!=='queued'?0:-1)||
     typeof card.token!=='string'||!/^[a-f0-9]{64}$/.test(card.token))throw Error('提问已更新');
  return card;
}

// Poll the visible Agent only. Neither historical replies nor activity labels
// are sufficient to authorize a key. The server also re-reads on every tap.
export function Question({gen,pane,paused,refresh,openTerminal,onActive}:{
  gen:number;pane:Pane;paused:boolean;refresh:number;openTerminal:()=>void;onActive:(active:boolean)=>void;
}){
  const [card,setCard]=useState<Card|null>(null);
  const [notice,showNotice]=useState('');
  const [answer,edit]=useState('');
  const [working,busy]=useState(false);
  const [warning,warn]=useState('');
  const [unverified,setUnverified]=useState(false);
  const error=unverified?'暂时无法核对提问，已暂停操作，正在重试。':warning;
  const [folded,fold]=useState(false);
  const [retry,recheck]=useState(0);
  const [more,expand]=useState(false);
  const [choice,pick]=useState<{token:string;key:'y'|'n'}>();
  const change=useRef<(key:Action)=>void>();
  const active=!!card;
  const status=useRef(pane.agent_status);
  useEffect(()=>{status.current=pane.agent_status},[pane.agent_status]);
  const {pane_id,terminal_id,binding,agent}=pane;
  useEffect(()=>{
    onActive(active);
    return ()=>onActive(false);
  },[active,onActive]);
  useEffect(()=>{
    let live=true, timer=0,serial=0,writing=false;
    let latest:Card|null=null;
    let sent='',sentAt=0;
    let intent:{card:Card;index:number}|undefined;
    const target=agentAddress(pane);
    showNotice('');setCard(null);edit('');busy(false);setUnverified(false);warn('');pick(undefined);
    if(!gen||paused||!agent)return;
    function schedule(ms:number){
      clearTimeout(timer);
      if(live&&!document.hidden)timer=window.setTimeout(read,ms);
    }
    function publish(next:Card|null){
      if(!live)return;
      if(next?.token!==latest?.token){setCard(next);pick(undefined);warn('');edit('')}
      if(!next){fold(false);expand(false)}
      latest=next;
    }
    async function read(){
      if(!live||document.hidden||writing)return;
      const id=++serial;
      try{
        const response=decode(await invoke<string>('herdr_question',{gen,target}));
        if(!live||id!==serial)return;
        const next=response&&'notice' in response?null:response;
        showNotice(response&&'notice' in response?response.notice:'');
        setUnverified(false);
        if(next?.token===sent){
          if(Date.now()-sentAt<1800){schedule(240);return}
          intent=undefined;busy(false);schedule(1500);
          warn('画面还未变化，请核对原文或刷新后再操作。');
          return;
        }
        sent='';
        publish(next);busy(false);
        // A preview tap only opens the actual widget. Move its cursor
        // after a fresh read, and only for an exact match. Never auto-submit.
        const pending=intent;
        intent=undefined;
        if(pending&&next?.mode==='expanded'&&unwrapped(next.title)===unwrapped(pending.card.title)&&
           next.options.length===pending.card.options.length+1&&next.options.at(-1)==='Other'&&
           pending.card.options.every((option,i)=>unwrapped(option)===unwrapped(next.options[i]))&&pending.index!==next.selected){
          void change.current?.(pending.index);
          return;
        }
        schedule(next?1400:status.current==='idle'||status.current==='done'?4500:1700);
      }catch{
        if(!live||id!==serial)return;
        // Keep a previously visible prompt on a transient verification
        // failure, but revoke its controls until a new check succeeds.
        intent=undefined;showNotice('');setUnverified(!!latest);busy(false);
        schedule(3200);
      }
    }
    change.current=async (value)=>{
      if(!latest||!live||writing||sent||document.hidden)return;
      clearTimeout(timer);++serial;
      writing=true;busy(true);warn('');
      if(latest.mode==='queued'&&typeof value==='number'){
        intent={card:latest,index:value};
        value='open';
      }
      sent=latest.token;
      try {
        await invoke('herdr_answer',{gen,target,token:sent,value});
      }catch{
        intent=undefined;
        if(live)warn('提问已变化或按键未确认，请核对最新选项。');
      }finally{
        writing=false;sentAt=Date.now();
        schedule(120);
      }
    };
    const visibility=()=>{
      ++serial;
      if(document.hidden){intent=undefined;clearTimeout(timer);publish(null);showNotice('')}
      else if(!writing)void read();
    };
    document.addEventListener('visibilitychange',visibility);
    void read();
    return ()=>{
      live=false;change.current=undefined;clearTimeout(timer);
      document.removeEventListener('visibilitychange',visibility);
    };
  },[gen,pane_id,terminal_id,binding,agent,paused,refresh,retry]);
  if(paused)return null;
  if(!card)return notice?<div className="hd-agent-notice" role="status">{notice}</div>:null;
  const queued=card.mode==='queued';
  const expanded=card.mode==='expanded';
  const {title,options,selected,hint,screen}=card;
  const press=(key:Action)=>change.current?.(key);
  const binary=card.yesNo===true;
  const picked=choice?.token===card.token?choice.key:undefined;
  const nav=(key:string,text:string)=><button key={key} onClick={()=>press(key)} disabled={working}>{text}</button>;
  return <section className="hd-question" aria-label="待回答的问题">
    <div className="hd-q-head">
      <button aria-expanded={!folded} onClick={()=>fold(!folded)}><MessageCircleQuestion size={17}/>
        {queued?'有新问题':'等待回答'} <small>{pane_id}</small>{folded?<ChevronUp size={16}/>:<ChevronDown size={16}/>}</button>
      <button onClick={openTerminal} disabled={working}><SquareTerminal size={16}/>会话终端</button>
    </div>
    {!folded&&<>
      <div className="hd-q-body" key={title||screen}>
        {options.length>0||card.mode?<>{title&&(title.includes('\n')||title.length>120?<pre>{title}</pre>:<strong>{title}</strong>)}
          {options.map((text,i)=><button key={i} aria-pressed={selected===i} disabled={working||!!error}
            onClick={()=>{if(i!==selected)press(i)}}>
            <span>{i+1}</span><span>{expanded&&i===options.length-1&&text==='Other'?'其他 · 自己填写':text}</span>{selected===i&&<Check size={18}/>}
          </button>)}
          {card.editable&&<input aria-label="自定义回答" value={answer} maxLength={512}
            placeholder="在这里填写回答" disabled={working||!!error} onChange={e=>edit(e.target.value)}/>}
          {queued&&options.length>0&&<small>点选后核对终端高亮，再确认提交。</small>}
          {expanded&&<small>{card.editable?'先填入终端，核对后再提交。':'确认后将提交当前回答。'}</small>}
          {!card.mode&&hint&&<small>{hint}</small>}
          {screen&&<details><summary>查看终端原文</summary><pre>{screen}</pre></details>}
        </>:<><pre>{screen}</pre>{binary&&(['y','n'] as const).map(key=>
          <button key={key} aria-pressed={picked===key} disabled={working||!!error} onClick={()=>pick({token:card.token,key})}>
            {key==='y'?'是 (Y)':'否 (N)'}{picked===key&&<Check size={18}/>}
          </button>)}</>}
      </div>
      {error?<div className="hd-q-warn" role="status">{error}<button onClick={()=>recheck(n=>n+1)}>刷新选项</button></div>:
        card.mode?<div className="hd-q-controls"><div className="hd-q-actions" aria-busy={working}>
          {queued?<>{options.length===0&&nav('open','展开问题')}<button onClick={()=>fold(true)}>稍后回答</button></>:
            <>{nav('back','返回输入')}
              {card.editable?<button className="hd-q-submit" disabled={working||!answer.trim()}
                onClick={()=>press({draft:answer})}>填入回答</button>:
              <button className="hd-q-submit" disabled={working} onClick={()=>press('enter')}>{working?'核对中…':'确认选择'}</button>}
            </>}
        </div></div>:
        <div className="hd-q-controls">
          {more&&<div className="hd-q-actions">
            {nav('space','空格')}{nav('tab','Tab')}{nav('left','←')}{nav('right','→')}
          </div>}
          <div className="hd-q-actions" aria-busy={working}>
            {nav('esc','Esc')}{!binary&&<>{nav('up','↑')}{nav('down','↓')}
              <button aria-expanded={more} onClick={()=>expand(!more)}>更多</button></>}
            <button className="hd-q-submit" disabled={working||(binary&&!picked)}
              onClick={()=>press(picked||'enter')}>{working?'核对中…':binary||options.length?'确认选择':'回车'}</button>
          </div>
        </div>}
    </>}
  </section>;
}
