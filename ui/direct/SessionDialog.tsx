import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import './sessionTools.css';

export function SessionDialog({label,close,children,wide=false}:{
  label:string;close:()=>void;children:ReactNode;wide?:boolean;
}) {
  const ref=useRef<HTMLDialogElement>(null);
  useLayoutEffect(()=>{
    const dialog=ref.current!;
    dialog.showModal();
    return ()=>dialog.close();
  },[]);
  return createPortal(<dialog ref={ref} className={'hd-session-dialog'+(wide?' hd-viewer':'')}
    aria-label={label} onCancel={e=>{e.preventDefault();close()}}
    onClick={e=>{if(e.target===e.currentTarget)close()}}>
    <section>{children}</section>
  </dialog>,document.body);
}

// Android's hardware back button is delivered by MainActivity, outside DOM focus.
export function dismissSessionDialog(){
  const dialog=document.querySelector<HTMLDialogElement>('.hd-session-dialog[open]');
  dialog?.dispatchEvent(new Event('cancel',{cancelable:true}));
  return !!dialog;
}
