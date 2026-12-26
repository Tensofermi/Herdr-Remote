import { readWarning } from './readWarnings';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { ArrowDownToLine, Minus, Plus, Search, X } from 'lucide-react';
import type { Outline as IndexData, Prompt } from './wire.generated';

type SizeProps = { value:number; change:(size:number)=>void };
const first = 12, last = 26, standard = 17;
export function useReadSize(): SizeProps {
  const [value, set] = useState(()=>{
    const stored=Number(localStorage.getItem('herdr.readSize'));
    return Number.isInteger(stored) && stored>=first && stored<=last ? stored : standard;
  });
  function change(size:number) {
    localStorage.setItem('herdr.readSize',String(size));
    set(size);
  }
  return {value, change};
}

export function ReadSize({value, change}:SizeProps) {
  return <div className="hd-setting hd-row hd-size-control">
    <span>阅读字号</span>
    <div className="hd-row hd-push">
      <button aria-label="减小阅读字号" disabled={value<=first} onClick={()=>change(value-1)}><Minus size={18}/></button>
      <button className="hd-size-value" aria-label="恢复默认阅读字号" title="恢复默认字号"
        onClick={()=>change(standard)} style={{fontSize:value}}>{value}</button>
      <button aria-label="增大阅读字号" disabled={value>=last} onClick={()=>change(value+1)}><Plus size={18}/></button>
    </div>
  </div>;
}

type Props = {
  source: {gen:number; paneId:string; terminalId:string; binding:string|null}|null;
  active:string;
  visible:Prompt[];
  font:SizeProps;
  close:()=>void;
  jump:(id:string)=>Promise<void>;
  latest:()=>void;
};

function excerpt(text:string, query:string) {
  const offset=text.toLowerCase().indexOf(query);
  if(!query||offset<0) return text;
  const start=Math.max(0,offset-12);
  return <>{start>0?'…':''}{text.slice(start,offset)}<mark>{text.slice(offset,offset+query.length)}</mark>{text.slice(offset+query.length)}</>;
}

// Mounted for exactly one open drawer and one conversation identity. The
// index contains only public user prompts, and never survives drawer close.
export function Outline({source,active,visible,font,close,jump,latest}:Props) {
  const [query,search]=useState('');
  const [data,setData]=useState<IndexData>();
  const [error,setError]=useState('');
  const [attempt,retry]=useState(0);
  const [pending,setPending]=useState('');
  const start=useRef<{x:number;y:number}>();
  const list=useRef<HTMLDivElement>(null);
  const dismiss=useRef<HTMLButtonElement>(null);
  const loading=!!source && !data && !error;
  useLayoutEffect(()=>{dismiss.current?.focus({preventScroll:true});},[]);
  const {gen,paneId,terminalId,binding}=source||{};
  useEffect(()=>{
    if(!binding)return;
    let cancelled=false;
    setError('');
    invoke<string>('herdr_history',{gen,paneId,terminalId,binding,limit:36,outline:true})
      .then(raw=>{
        if(cancelled)return;
        const result:IndexData=JSON.parse(raw);
        if(!Array.isArray(result.prompts))throw new Error();
        setData(result);
        setError(readWarning(result.warning));
      }).catch(()=>{if(!cancelled)setError('目录读取失败，可先查看已加载的提问。');});
    return ()=>{cancelled=true;};
  },[gen,paneId,terminalId,binding,attempt]);
  const prompts=data?.warning&&!data.prompts.length ? visible : data?.prompts ?? visible;
  const filter=query.trim().toLowerCase();
  const rows=useMemo(()=>prompts.map(({id,text},index)=>({id,index,text:text.replace(/\s+/g,' ').trim()}))
    .filter(p=>!filter||p.text.toLowerCase().includes(filter)),[prompts,filter]);
  useLayoutEffect(()=>{
    const el=list.current;
    if(!el)return;
    const here=el.querySelector<HTMLElement>('[aria-current="location"]');
    el.scrollTop=filter?0:here?here.offsetTop-(el.clientHeight-here.offsetHeight)/2:el.scrollHeight;
  },[filter,active,data,loading]);
  async function visit(id:string) {
    if(pending)return;
    setPending(id);
    try {await jump(id);}
    catch {setError('这条提问暂时无法定位，请刷新目录后重试。');}
    finally {setPending('');}
  }
  return <div className="hd-overlay hd-index-overlay" onClick={close}>
    <aside className="hd-index" role="dialog" aria-modal="true" aria-label="对话目录"
      onClick={e=>e.stopPropagation()}
      onKeyDown={e=>{if(e.key==='Escape')close();}}
      onTouchStart={e=>{
        const t=e.touches[0];
        start.current=e.touches.length===1 && !(e.target as Element).closest('input') ? {x:t.clientX,y:t.clientY}:undefined;
      }}
      onTouchEnd={e=>{
        const s=start.current,t=e.changedTouches[0];
        if(s&&t.clientX-s.x>75&&Math.abs(t.clientY-s.y)<50)close();
      }}>
      <div className="hd-index-head">
        <h2>对话目录</h2>
        <button ref={dismiss} aria-label="关闭对话目录" onClick={close}><X size={22}/></button>
      </div>
      <label className="hd-search"><Search size={18}/><input type="search" aria-label="搜索提问"
        placeholder="搜索提问" value={query} onChange={e=>search(e.target.value)} /></label>
      <div className="hd-index-summary">
        <span aria-live="polite">{filter?'找到 '+rows.length+' 条':loading?'正在读取提问…':prompts.length+' 条提问'}</span>
        <button onClick={latest}><ArrowDownToLine size={16}/>跳到最新</button>
      </div>
      {error&&<div role="alert">{error}<button onClick={()=>{setData(undefined);retry(a=>a+1);}}>刷新目录</button></div>}
      <div className="hd-index-list" ref={list} aria-busy={loading||!!pending}>
        {data?.limited&&<p>受历史读取范围或长度限制，部分提问可能未显示完整。</p>}
        {!rows.length&&!loading&&!error&&<p>{filter?'没有匹配的提问': '暂无可定位的提问'}{!filter&&<><br/>目录只显示助手记录中的提问。</>}</p>}
        {!loading&&rows.map(({id,index,text})=><button key={id} data-prompt-id={id} onClick={()=>visit(id)}
          aria-current={id===active?'location':undefined} aria-disabled={!!pending}>
          <span className="hd-index-num">{index+1}</span>
          <span className="hd-index-prompt">{pending===id?'正在定位…':excerpt(text,filter)}</span>
        </button>)}
      </div>
      <ReadSize {...font}/>
    </aside>
  </div>;
}
