import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { ChevronDown, SquareTerminal } from 'lucide-react';
import type { Pane } from './wire.generated';
import './activity.css';

// The harness may paint output before committing a public transcript record.
// Read only the selected pane, without moving Herdr's shared terminal focus.
export function LiveOutput({gen,pane,paused,screen=false}:{gen:number;pane:Pane;paused:boolean;screen?:boolean}) {
  const {pane_id:paneId,terminal_id:terminalId,binding}=pane;
  const [open,expand]=useState(false);
  const [text,setText]=useState('');
  const [error,setError]=useState('');
  const container=useRef<HTMLDivElement>(null);
  const preview=useRef<HTMLPreElement>(null);
  const follow=useRef(true);
  useEffect(()=>{
    if(paused||!gen||(!screen&&(!open||!binding)))return;
    let timer=0,visible=false,busy=false,live=true;
    const enabled=()=>live&&visible&&!document.hidden;
    async function update(){
      clearTimeout(timer);
      if(!enabled()||busy)return;
      busy=true;
      try{
        const s=await invoke<string>('herdr_read',{gen,paneId,terminalId,binding:screen?null:binding,lines:screen?600:40});
        if(enabled()){
          setText(s.trimEnd()||'暂无终端输出');
          setError('');
        }
      }catch(e){
        if(enabled()){setText('');setError(String(e))}
      }finally{
        busy=false;
        if(enabled())timer=window.setTimeout(update,1500);
      }
    }
    const observer=new IntersectionObserver(entries=>{
      visible=entries[entries.length-1].isIntersecting;
      void update();
    });
    observer.observe(container.current!);
    document.addEventListener('visibilitychange',update);
    return ()=>{
      live=false;observer.disconnect();clearTimeout(timer);
      document.removeEventListener('visibilitychange',update);
    };
  },[open,paused,gen,paneId,terminalId,binding,screen]);
  useLayoutEffect(()=>{
    const node=preview.current;
    if(node&&follow.current)node.scrollTop=node.scrollHeight;
  },[text]);
  return <div ref={container} className={screen?'hd-live hd-readonly':'hd-live'}>
    {screen?<small>只读终端 · {pane.identityReason||'正在核对会话'} · 不切换焦点</small>:
    <button type="button" aria-expanded={open} onClick={()=>{
      expand(!open);setText('');setError('');follow.current=true;
    }}>
      <SquareTerminal size={15}/>实时终端输出<ChevronDown size={15}/>
    </button>}
    {(screen||open)&&<>
      {!screen&&<small>只读 · 最近 40 行 · 不切换终端焦点</small>}
      {error?<p role="alert">{error}</p>:<pre ref={preview} tabIndex={0}
        onScroll={e=>{
          const el=e.currentTarget;
          follow.current=el.scrollHeight-el.clientHeight-el.scrollTop<20;
        }}>{text||'正在读取…'}</pre>}
    </>}
  </div>;
}
