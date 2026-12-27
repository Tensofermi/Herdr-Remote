import { createContext, useContext, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { invoke } from '@tauri-apps/api/core';
import { FileText, Image as Picture, X } from 'lucide-react';
import { showNotice } from '../../ui/lib/clipboard';

export type Attachment={file:File; remote?:string};
export type Draft={text:string; files:Attachment[]};
const imageType=/^image\/(?:jpeg|png|gif|webp)$/i;
const MiB=1024*1024;
export function appendFiles(existing:Attachment[], extra:File[]){
  if(existing.length+extra.length>8)throw Error('一次最多发送 8 个附件');
  const all=[...existing,...extra.map(file=>({file}))];
  if(extra.some(f=>f.size===0))throw Error('无法发送空文件或文件夹');
  if(extra.some(f=>f.size>20*MiB))throw Error('单个附件不能超过 20 MB');
  if(all.reduce((sum,item)=>sum+item.file.size,0)>64*MiB)throw Error('附件合计不能超过 64 MB');
  return all;
}
export function AttachmentView({file,remove,busy}:{file:File;remove:()=>void;busy:boolean}){
  const [src,set]=useState('');
  useEffect(()=>{
    if(!imageType.test(file.type))return;
    const url=URL.createObjectURL(file);set(url);
    return ()=>URL.revokeObjectURL(url);
  },[file]);
  return <div className="file" title={file.name}>
    {src?<img alt={file.name} src={src}/>:<FileText size={22}/>}
    <div><b>{file.name}</b><small>{file.size<MiB?Math.ceil(file.size/1024)+' KB':(file.size/MiB).toFixed(1)+' MB'}</small></div>
    <button disabled={busy} onClick={remove} aria-label={'移除 '+file.name}><X size={15}/></button>
  </div>;
}
function encode(file:File){
  return new Promise<string>((resolve,reject)=>{
    const r=new FileReader();
    r.onerror=r.onabort=()=>reject(Error('无法读取附件，请重新选择文件'));
    r.onload=()=>resolve(String(r.result).split(',')[1]);
    r.readAsDataURL(file);
  });
}

// Only the remote helper constructs paths. Never paste client filenames into a shell.
export async function prepare(draft:Draft, gen:number, verify:()=>Promise<void>, guard:()=>void, progress:(label:string)=>void){
  // The caller has already rejected tabs for shell commands and raw paste.
  const text=draft.text.replace(/\r\n?/g,'\n');
  if(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(text))throw Error('请移除消息中的控制字符');
  // Include space for the upload directory, generated name and label.
  const reserved=draft.files.length?32+192*draft.files.length:0;
  if(new TextEncoder().encode(text).length+reserved>128*1024)throw Error('消息太长，请将长文本另存为文件后添加');
  const lines:string[]=[];
  for(const [i,item] of draft.files.entries()){
    const file=item.file;
    progress('正在上传 '+(i+1)+' / '+draft.files.length);
    if(!item.remote){
      const data=await encode(file);guard();
      await verify();guard();
      const path=await invoke<string>('herdr_upload_file',{gen,name:file.name,data});
      guard();
      if(!/^\/(?:[\w.-]+\/)*\.herdr-uploads\/[A-Za-z0-9]{12}-[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(path))
        throw Error('上传结果不符合预期，已停止发送');
      item.remote=path;
    }
    lines.push((imageType.test(file.type)?'图片 ':'文件 ')+item.remote);
  }
  if(lines.length){await verify();guard()}

  return lines.length?['请读取以下附件',...lines,text].filter(Boolean).join('\n'):text;
}

export const PreviewContext=createContext(0);
export function Media({text}:{text:string}){
  const gen=useContext(PreviewContext);
  // Only show explicit local paths. Never fetch a URL or open a remote path automatically.
  const paths=[...new Set(Array.from(text.matchAll(/(?:^|[^\w:/])((?:~\/|\/)[^\n\r<>"'`()，。：*|]*?\.(?:png|jpe?g|gif|webp)(?![A-Za-z0-9_]))/gi),m=>m[1]))].slice(0,8);
  if(!paths.length)return null;
  return <div className="media">{paths.map(path=><Preview key={path} gen={gen} path={path}/>)}</div>;
}
function Preview({gen,path}:{gen:number;path:string}){
  const [busy,wait]=useState(false);
  const [src,set]=useState('');
  const name=path.split('/').pop();
  useEffect(()=>{
    if(!src)return;
    const dismiss=(e:KeyboardEvent)=>{if(e.key==='Escape')set('')};
    window.addEventListener('keydown',dismiss);return ()=>window.removeEventListener('keydown',dismiss);
  },[src]);
  async function read(){
    wait(true);
    try{
      const url=await invoke<string>('herdr_preview_image',{gen,path});
      if(!/^data:image\/(?:jpeg|png|gif|webp);base64,/.test(url))throw Error('图片格式不支持');
      set(url);
    }catch(e){showNotice(String(e))}finally{wait(false)}
  }
  return <>
    <button title={path} aria-label={'预览图片 '+name} disabled={busy} onClick={read}><Picture size={16}/>{busy?'正在读取…':'预览 '+name}</button>
    {src&&createPortal(<div className="lightbox" role="dialog" aria-modal="true" aria-label="图片预览" onClick={()=>set('')}>
      <button onClick={()=>set('')} aria-label="关闭预览"><X/></button>
      <img src={src} alt={name} onClick={e=>e.stopPropagation()} onError={()=>{set('');showNotice('图片无法解码')}}/>
    </div>,document.body)}
  </>;
}
