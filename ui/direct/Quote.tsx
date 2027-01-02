import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { Copy, Quote, Undo2 } from 'lucide-react';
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
