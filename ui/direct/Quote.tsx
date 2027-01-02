import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Check, Copy, Quote, Undo2 } from 'lucide-react';
import { SessionDialog } from './SessionDialog';
import { copyText, showNotice } from '../lib/clipboard';

export function useQuote(field:RefObject<HTMLTextAreaElement>,key:string,text:string,update:(text:string)=>void){
  const [last,setLast]=useState<{key:string;before:string;after:string}>();
  useEffect(()=>{
    if(last&&(last.key!==key||last.after!==text))setLast(undefined);
  },[last,key,text]);
  // Position the caret as React commits the draft. A deferred frame can
  // otherwise erase a new selection made immediately after undo.
  const pending=useRef<{key:string;field:HTMLTextAreaElement;value:string}>();
  useLayoutEffect(()=>{
    const action=pending.current;
    pending.current=undefined;
    const el=field.current;
    if(!el||!action||action.key!==key||action.field!==el||action.value!==text||
      el.value!==text||el.disabled||el.readOnly)return;
    el.focus({preventScroll:true});
    el.setSelectionRange(text.length,text.length);
    el.scrollTop=el.scrollHeight;
  },[field,key,text]);
  function write(value:string){
    const el=field.current;
    if(!el||el.disabled||el.readOnly)return false;
    pending.current={key,field:el,value};
    update(value);
    return true;
  }
  const insert=(selection:string)=>{
    const lines=selection.replace(/\r\n?/g,'\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g,'').trimEnd();
    if(!lines.trim())return false;
    const after=text+(text&&!text.endsWith('\n')?'\n':'')+lines.replace(/^/gm,'> ')+'\n\n';
    if(new TextEncoder().encode(after).length>128*1024){showNotice('引用后消息过长，请缩短选区');return false}
    if(!write(after))return false;
    setLast({key,before:text,after});
    return true;
  };
  const undo=last&&last.key===key&&text===last.after&&<button className="hd-unquote" type="button" aria-label="撤销引用"
    onClick={()=>{write(last.before);setLast(undefined)}}><Undo2 size={16}/>撤销引用</button>;
  return {insert,undo};
}

type SelectionInfo={text:string;left:number;top:number};
export function QuoteMenu({feed,insert}:{feed:RefObject<HTMLElement>;insert:(text:string)=>void}){
  const [info,setInfo]=useState<SelectionInfo>();
  useEffect(()=>{
    const node=feed.current!;
    function read():SelectionInfo|undefined{
      const sel=window.getSelection();
      if(!sel||sel.isCollapsed||!sel.rangeCount||!sel.anchorNode)return;
      const range=sel.getRangeAt(0);
      const parent=range.commonAncestorContainer;
      const article=(parent instanceof Element?parent:parent.parentElement)?.closest('.hd-message.assistant .prose-chat');
      if(!article||!node.contains(article))return;
      const rect=range.getBoundingClientRect(), box=node.getBoundingClientRect();
      if(!rect.height||rect.bottom<box.top||rect.top>box.bottom)return;
      const text=sel.toString();
      if(!text.trim())return;
      const touch=window.matchMedia('(pointer: coarse)').matches;
      const top=touch?(rect.bottom+110<box.bottom?rect.bottom+38:box.top+8):
        (rect.top>box.top+54?rect.top-52:Math.min(rect.bottom+8,box.bottom-52));
      const x=touch?(box.left+box.right)/2:(rect.left+rect.right)/2;
      return {text,top:top-box.top,left:Math.max(84,Math.min(box.width-84,x-box.left))};
    }
    const update=()=>setInfo(read());
    const dismiss=(event:KeyboardEvent)=>{if(event.key==='Escape')setInfo(undefined)};
    document.addEventListener('selectionchange',update);
    document.addEventListener('keydown',dismiss);
    node.addEventListener('scroll',update,true);
    window.addEventListener('resize',update);
    return ()=>{
      document.removeEventListener('selectionchange',update);
      document.removeEventListener('keydown',dismiss);
      node.removeEventListener('scroll',update,true);
      window.removeEventListener('resize',update);
    };
  },[feed]);
  if(!info)return null;
  function clear(){window.getSelection()?.removeAllRanges();setInfo(undefined)}
  return <div className="hd-selection" role="group" aria-label="选中文字" style={{top:info.top,left:info.left}}
    onMouseDown={e=>e.preventDefault()}>
    <button type="button" onClick={()=>{clear();insert(info.text)}}><Quote size={16}/>引用</button>
    <button type="button" onClick={async()=>{clear();if(await copyText(info.text))showNotice('已复制选中文字')}}><Copy size={16}/>复制</button>
  </div>;
}

// A tap-only alternative for touch WebViews whose selection toolbar covers
// the popup. Keep source offsets so adjacent selections preserve whitespace.
export function QuotePicker({text:source,insert,close}:{text:string;insert:(s:string)=>boolean;close:()=>void}){
  // Fence delimiters are formatting, and an inline image's base64 bytes
  // would otherwise turn the picker into a very long, unusable text block.
  const text=useMemo(()=>source.replace(/^ {0,3}(?:```+|~~~+)[\w+.-]*[ \t]*$/gm,'')
    .replace(/!\[([^\]\n]*)\]\(data:image\/[\w.+-]+;base64,[a-zA-Z0-9+/=]+\)/g,'[图片 $1]'),[source]);
  const parts=useMemo(()=>{
    const rows:{start:number;end:number}[]=[];
    for(const m of text.matchAll(/[^\n。！？]*[。！？]+|[^\n。！？]+/gu)){
      if(!m[0].trim())continue;
      const start=m.index!;
      rows.push({start,end:start+m[0].length});
      if(rows.length===400){rows[399].end=text.length;break}
    }
    return rows;
  },[text]);
  const [selected,setSelected]=useState<Set<number>>(new Set());
  const [error,setError]=useState(false);
  const all=selected.size===parts.length;
  function update(next:Set<number>){setSelected(next);setError(false)}
  function confirm(){
    let value='',last=-2;
    parts.forEach(({start,end},i)=>{
      if(!selected.has(i))return;
      if(last>=0)value+=last===i-1?text.slice(parts[last].end,start):'\n';
      value+=text.slice(start,end);
      last=i;
    });
    if(insert(value))close();else setError(true);
  }
  return <SessionDialog label="选段引用" close={close}>
    <div className="hd-quote-head"><strong>选段引用</strong>
      <button onClick={()=>update(new Set(all?[]:parts.keys()))}>{all?'清空':'全选'}</button></div>
    <p>点选要引用的内容，加入草稿后可继续编辑。</p>
    <div className="hd-quote-lines">{parts.map(({start,end},i)=>
      <button key={start} aria-pressed={selected.has(i)} onClick={()=>{
        const next=new Set(selected);
        if(!next.delete(i))next.add(i);
        update(next);
      }}><span>{selected.has(i)&&<Check size={14}/>}</span>{text.slice(start,end)}</button>
    )}</div>
    {error&&<div role="alert">无法加入草稿，请缩短引用或检查当前会话。</div>}
    <footer><button onClick={close}>取消</button>
      <button disabled={!selected.size} onClick={confirm}>加入草稿{selected.size?' · '+selected.size:''}</button></footer>
  </SessionDialog>;
}
