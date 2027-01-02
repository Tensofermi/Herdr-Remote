import { useLayoutEffect, useRef, type RefObject, type ReactNode } from 'react';
import { ArrowUp, Paperclip, SendHorizontal, LoaderCircle, CornerDownLeft } from 'lucide-react';
import { shellReady, usable, name, type Pane } from '../../ui/direct/Conversations';
import { AttachmentView, type Draft } from './Media';

type Props={draftOnly:boolean;asking:boolean;field:RefObject<HTMLTextAreaElement>;undo:ReactNode;pane:Pane;draft:Draft;busy:string;update:(d:Draft)=>void;attach:(files:File[])=>void;send:(enter:boolean)=>void};
function fitDraft(el:HTMLTextAreaElement){
  el.style.height='40px'; // Keep the minimum height while measuring, so the feed cannot jump.
  el.style.height=Math.min(160,Math.max(40,el.scrollHeight))+'px';
}
export function Composer({draftOnly,asking,field,undo,pane,draft,busy,update,attach,send}:Props){
  const picker=useRef<HTMLInputElement>(null);
  const shell=shellReady(pane);
  const enabled=usable(pane)||shell;
  const ready=!asking&&enabled&&!busy&&!(pane.firstPrompt&&pane.stale)&&(!!draft.text.trim()||!!draft.files.length);
  useLayoutEffect(()=>fitDraft(field.current!),[draft.text]);
  useLayoutEffect(()=>{
    const el=field.current!;
    let width=el.offsetWidth;
    const observer=new ResizeObserver(()=>{
      if(el.offsetWidth===width)return;
      width=el.offsetWidth;
      fitDraft(el);
    });
    observer.observe(el);
    return ()=>observer.disconnect();
  },[]);
  const paste=()=>{
    send(false);
    field.current?.focus();
  };
  return <div className="composer">
    <div className="compose-box">
      {draft.files.length>0&&<div className="attachments">{draft.files.map(({file},i)=>
        <AttachmentView key={i} file={file} busy={!!busy||!enabled} remove={()=>update({...draft,files:draft.files.filter((_,n)=>i!==n)})}/>
      )}</div>}
      {!busy&&enabled&&undo}
      <textarea ref={field} rows={1} spellCheck={false} aria-label="输入草稿" value={draft.text}
        placeholder={!enabled?(pane.agent?'正在核对会话，暂时无法发送':'请打开原始终端查看当前状态'):pane.firstPrompt?'新对话的第一条消息':shell?'输入一条 Bash 命令':'发消息给 '+name(pane)+'…'}
        disabled={!enabled&&!draftOnly} readOnly={!!busy}
        onChange={e=>update({...draft,text:e.currentTarget.value})}
        onPaste={e=>{if(e.clipboardData.files.length){e.preventDefault();attach(Array.from(e.clipboardData.files))}}}
        onKeyDown={e=>{
          if(e.key!=='Enter'||e.shiftKey||e.nativeEvent.isComposing||e.keyCode===229)return;
          e.preventDefault();if(!e.repeat&&ready)send(true);
        }}/>
      <div className="compose-tools">
        <input ref={picker} hidden type="file" multiple onChange={e=>{attach(Array.from(e.target.files||[]));e.target.value=''}}/>
        {!shell&&!pane.firstPrompt&&<button aria-label="添加附件" title="选择图片或文件，也可以拖入或粘贴截图" disabled={!enabled||!!busy} onClick={()=>picker.current?.click()}>
          <Paperclip size={18}/> 添加附件
        </button>}
        <small className="tool-tip">{busy||(asking||draftOnly?'可继续写草稿，暂不发送':shell?'命令将直接在服务器上执行':'Shift + Enter 换行')}</small>
        {!shell&&!pane.firstPrompt&&<button title="粘贴到助手输入框，暂不提交" aria-label="仅粘贴" disabled={!ready} onClick={paste}><SendHorizontal size={16}/>仅粘贴</button>}
        <button className="send" aria-label={shell?'执行':'发送'} disabled={!ready} onClick={()=>send(true)}>{busy?<LoaderCircle size={19} className="spin"/>:shell?<CornerDownLeft size={18}/>:<ArrowUp size={20}/>}</button>
      </div>
    </div>
  </div>;
}
