import {useEffect, useRef, useState} from 'react';
import {invoke} from '@tauri-apps/api/core';
import {Check, ChevronDown, ChevronUp, MessageCircleQuestion, SquareTerminal} from 'lucide-react';
import type {AgentAddress} from './connection';
import type {Pane} from './agentStatus';
import './question.css';

export const agentAddress=(p:Pane):AgentAddress=>({
  paneId:p.pane_id, terminalId:p.terminal_id, binding:p.binding||null, agent:p.agent||'',
});

type Card={yesNo?:boolean;token:string;title:string;options:string[];selected:number;hint:string;screen:string};

function decode(raw:string):Card|null {
  const card=JSON.parse(raw);
  if(card===null)return null;
  if(!card||!Array.isArray(card.options)||card.options.length>16||
     ![card.title,card.hint,card.screen,...card.options].every(s=>typeof s==='string'&&s.length<=131072)||
     !Number.isInteger(card.selected)||card.selected>=card.options.length||card.selected<(card.options.length?0:-1)||
     typeof card.token!=='string'||!/^[a-f0-9]{64}$/.test(card.token))throw Error('提问已更新');
  return card;
}

// Poll the visible Agent only. Neither historical replies nor activity labels
// are sufficient to authorize a key. The server also re-reads on every tap.
export function Question({gen,pane,paused,refresh,openTerminal,onActive}:{
  gen:number;pane:Pane;paused:boolean;refresh:number;openTerminal:()=>void;onActive:(active:boolean)=>void;
}){
  const [card,setCard]=useState<Card|null>(null);
  const [working,busy]=useState(false);
  const [warning,warn]=useState('');
  const [unverified,setUnverified]=useState(false);
  const error=unverified?'暂时无法核对提问，已暂停操作，正在重试。':warning;
  const [folded,fold]=useState(false);
  const [retry,recheck]=useState(0);
  const [more,expand]=useState(false);
  const [choice,pick]=useState<{token:string;key:'y'|'n'}>();
  const change=useRef<(key:string|number)=>void>();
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
    const target=agentAddress(pane);
    setCard(null);busy(false);setUnverified(false);warn('');pick(undefined);
    if(!gen||paused||!agent)return;
    function schedule(ms:number){
      clearTimeout(timer);
      if(live&&!document.hidden)timer=window.setTimeout(read,ms);
    }
    function publish(next:Card|null){
      if(!live)return;
      if(next?.token!==latest?.token){setCard(next);pick(undefined)}
      if(!next){fold(false);expand(false)}
      latest=next;
    }
    async function read(){
      if(!live||document.hidden||writing)return;
      const id=++serial;
      try{
        const next=decode(await invoke<string>('herdr_question',{gen,target}));
        if(!live||id!==serial)return;
        setUnverified(false);
        if(next?.token===sent){
          if(Date.now()-sentAt<1800){schedule(240);return}
          busy(false);
          warn('画面还未变化，请核对原文或刷新后再操作。');
          return;
        }
        sent='';
        publish(next);busy(false);
        schedule(next?1400:status.current==='idle'||status.current==='done'?4500:1700);
      }catch{
        if(!live||id!==serial)return;
        // Keep a previously visible prompt on a transient verification
        // failure, but revoke its controls until a new check succeeds.
        setUnverified(!!latest);busy(false);
        schedule(3200);
      }
    }
    change.current=async (value)=>{
      if(!latest||!live||writing||sent||document.hidden)return;
      clearTimeout(timer);++serial;
      writing=true;busy(true);warn('');
      sent=latest.token;
      try {
        await invoke('herdr_answer',{gen,target,token:sent,value});
      }catch{
        if(live)warn('提问已变化或按键未确认，请核对最新选项。');
      }finally{
        writing=false;sentAt=Date.now();
        schedule(120);
      }
    };
    const visibility=()=>{
      ++serial;
      if(document.hidden){clearTimeout(timer);publish(null)}
      else if(!writing)void read();
    };
    document.addEventListener('visibilitychange',visibility);
    void read();
    return ()=>{
      live=false;change.current=undefined;clearTimeout(timer);
      document.removeEventListener('visibilitychange',visibility);
    };
  },[gen,pane_id,terminal_id,binding,agent,paused,refresh,retry]);
  if(!card||paused)return null;
  const {title,options,selected,hint,screen}=card;
  const press=(key:string|number)=>change.current?.(key);
  const binary=card.yesNo===true;
  const picked=choice?.token===card.token?choice.key:undefined;
  const nav=(key:string,text:string)=><button key={key} onClick={()=>press(key)} disabled={working}>{text}</button>;
  return <section className="hd-question" aria-label="待回答的问题">
    <div className="hd-q-head">
      <button aria-expanded={!folded} onClick={()=>fold(!folded)}><MessageCircleQuestion size={17}/>
        等待回答 <small>{pane_id}</small>{folded?<ChevronUp size={16}/>:<ChevronDown size={16}/>}</button>
      <button onClick={openTerminal} disabled={working}><SquareTerminal size={16}/>会话终端</button>
    </div>
    {!folded&&<>
      <div className="hd-q-body" key={title||screen}>
        {options.length>0?<>{title&&(title.includes('\n')||title.length>120?<pre>{title}</pre>:<strong>{title}</strong>)}
          {options.map((text,i)=><button key={i} aria-pressed={selected===i} disabled={working||!!error}
            onClick={()=>{if(i!==selected)press(i)}}>
            <span>{i+1}</span><span>{text}</span>{selected===i&&<Check size={18}/>}
          </button>)}
          {hint&&<small>{hint}</small>}
          <details><summary>查看终端原文</summary><pre>{screen}</pre></details>
        </>:<><pre>{screen}</pre>{binary&&(['y','n'] as const).map(key=>
          <button key={key} aria-pressed={picked===key} disabled={working||!!error} onClick={()=>pick({token:card.token,key})}>
            {key==='y'?'是 (Y)':'否 (N)'}{picked===key&&<Check size={18}/>}
          </button>)}</>}
      </div>
      {error?<div className="hd-q-warn" role="status">{error}<button onClick={()=>recheck(n=>n+1)}>刷新选项</button></div>:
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
