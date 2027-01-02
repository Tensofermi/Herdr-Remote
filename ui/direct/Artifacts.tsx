import { Pdf } from './Pdf';
import { useEffect, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { ChevronRight, CodeXml, Copy, Download, FileText, Image, X, ZoomIn, ZoomOut } from 'lucide-react';
import { copyText } from '../lib/clipboard';
import { OutputLink, Markdown } from '../components/Markdown';
import { readable } from './content';
import { SessionDialog } from './SessionDialog';
import { outputs, isHtml, resolveOutput, type Artifact } from './artifactPaths';

const isPdf=(name:string)=>/\.pdf$/i.test(name);
const isText=(name:string)=>/\.(?:md|markdown|txt)$/i.test(name);

export function Answer({text,cwd,open}:{text:string;cwd?:string|null;open:(file:Artifact)=>void}){
  const files=useMemo(()=>outputs(text,cwd),[text,cwd]);
  const content=<Markdown text={readable(text)}/>;
  if(!files.length)return content;
  return <>
    <OutputLink.Provider value={href=>{
      const path=resolveOutput(href,cwd);
      const file=path&&files.find(f=>f.path===path);
      if(!file)return false;
      open(file);return true;
    }}>{content}</OutputLink.Provider>
    <div className="hd-outputs">{files.map(file=>{
      const doc=isPdf(file.name)||isText(file.name),html=isHtml(file.name),Icon=html?CodeXml:doc?FileText:Image;
      const kind=html?'网页':doc?isPdf(file.name)?'PDF':'文本':'图片';
      return <button key={file.path||file.name} title={file.path} aria-label={'预览'+kind+' '+file.name}
        onClick={()=>open(file)}><Icon size={20}/><span dir="auto">{file.name}</span>
        <small>{html?'HTML':kind}</small><ChevronRight size={16}/></button>;
    })}</div>
  </>;
}

function encoded(html:string){
  const bytes=new TextEncoder().encode(html);
  if(bytes.length>2*1024*1024)throw Error('HTML 超过 2 MiB');
  let body='';
  for(let i=0;i<bytes.length;i+=32768)body+=String.fromCharCode(...bytes.subarray(i,i+32768));
  return 'data:text/html;base64,'+btoa(body);
}

// Never attach report nodes to the application document. An inert template
// removes navigations and external resources. The opaque, scriptless frame and
// its own CSP remain mandatory, including for HTML supplied directly in chat.
function offlinePage(url:string){
  const bytes=Uint8Array.from(atob(url.slice(url.indexOf(',')+1)),c=>c.charCodeAt(0));
  const template=document.createElement('template');
  template.innerHTML=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  template.content.querySelectorAll('script,meta,base,link,iframe,object,embed,frame,frameset,template,noscript').forEach(n=>n.remove());
  for(const node of template.content.querySelectorAll('*')){
    for(const attr of Array.from(node.attributes)){
      const key=attr.localName.toLowerCase();
      if(key.startsWith('on')||['href','srcset','action','formaction','target','ping','download','autofocus','srcdoc'].includes(key)
        ||key==='src'&&!/^data:image\/(?:png|jpeg|gif|webp);base64,/i.test(attr.value)){
        node.removeAttributeNode(attr);
      }
    }
    if(node.matches('input[type=file],input[type=password]'))node.remove();
  }
  return '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:; font-src data:; form-action \'none\'; base-uri \'none\'">'+
    '<meta name="viewport" content="width=device-width,initial-scale=1"><style>body{font:16px/1.5 system-ui;overflow-wrap:anywhere}img,svg{max-width:100%}</style>'+template.innerHTML;
}

type Source={gen:number;paneId:string;terminalId:string};
type ExportBridge={HerdrDirect?:{savePreview?:(name:string,url:string)=>boolean}};

export function Viewer({file,source,close}:{file:Artifact;source:Source;close:()=>void}){
  const [error,setError]=useState('');
  const [result,setResult]=useState<{url:string;page?:string;text?:string}>();
  const [attempt,retry]=useState(0);
  const [zoom,setZoom]=useState(false);
  const [notice,tell]=useState('');
  const [saving,setSaving]=useState(false);
  const html=isHtml(file.name),pdf=isPdf(file.name),text=isText(file.name);
  const {gen,paneId,terminalId}=source;
  useEffect(()=>{
    let current=true;
    async function load(){
      try {
        const url=file.image??(file.path?await invoke<string>('herdr_preview_file',{gen,paneId,terminalId,path:file.path}):encoded(file.html!));
        if(!current)return;
        if(!(text?/^data:text\/(?:plain|markdown);base64,/:pdf?/^data:application\/pdf;base64,/:html?/^data:text\/html;base64,/:/^data:image\/(?:jpeg|png|gif|webp);base64,/).test(url))throw Error('文件格式不支持');
        const content=text?new TextDecoder('utf-8',{fatal:true}).decode(Uint8Array.from(atob(url.slice(url.indexOf(',')+1)),c=>c.charCodeAt(0))):undefined;
        setResult({url,page:html?offlinePage(url):undefined,text:content});
      }catch(e){if(current)setError(String(e))}
    }
    // Strict Mode may mount, clean up and remount before this microtask.
    void Promise.resolve().then(()=>{if(current)return load()});
    return ()=>{current=false};
  },[file,gen,paneId,terminalId,attempt,html,text,pdf]);
  async function save(){
    if(saving||!result)return;
    setSaving(true);tell('');
    try {
      const native=(window as Window&ExportBridge).HerdrDirect;
      if(native){
        if(!native.savePreview?.(file.name,result.url))throw Error('当前设备无法保存，请检查客户端版本');
      }else{
        const name=await invoke<string>('desktop_save_preview',{name:file.name,url:result.url});
        tell('已保存到下载目录 · '+name);
      }
    }catch(e){tell(String(e))}finally{setSaving(false)}
  }
  return <SessionDialog wide label={html?'网页预览':pdf?'PDF 预览':text?'文本预览':'图片预览'} close={close}>
    <div className="hd-view-head">
      <strong title={file.path}>{file.name}</strong>
      {file.path&&<button aria-label="复制文件路径" title="复制文件路径" onClick={async()=>{
        tell(await copyText(file.path!)?'路径已复制':'无法复制路径');
      }}><Copy size={17}/></button>}
      {result&&!html&&!pdf&&!text&&<button aria-label={zoom?'适应窗口':'放大图片'} onClick={()=>setZoom(!zoom)}>
        {zoom?<ZoomOut size={18}/>:<ZoomIn size={18}/>}</button>}
      {result&&<button className="hd-save" aria-label="保存到本地" disabled={saving} onClick={save}>
        <Download size={17}/>保存</button>}
      <button aria-label="关闭预览" onClick={close}><X size={21}/></button>
    </div>
    <div className={'hd-view-body'+(zoom?' hd-zoom':'')}>
      {error?<div className="hd-view-error"><p role="alert">{error}</p>
        <button onClick={()=>{setResult(undefined);setError('');retry(n=>n+1)}}>重试</button></div>:
        !result?<span role="status">正在读取…</span>:
        pdf?<Pdf url={result.url}/>:text?<pre className="hd-document" dir="auto">{result.text}</pre>:
        result.page?<iframe title="离线 HTML" sandbox="" referrerPolicy="no-referrer" srcDoc={result.page}/>:
        <img src={result.url} alt={file.name} onClick={()=>setZoom(!zoom)} onError={()=>{setResult(undefined);setError('图片无法解码')}}/>}
    </div>
    {(html||notice)&&<div className="hd-view-status" role="status">
      {notice&&<strong>{notice}</strong>}
      {html&&<span>离线预览 · 可操作页面控件，脚本及外部资源已停用。保存的原件可能包含脚本，请确认可信后再打开。</span>}
    </div>}
  </SessionDialog>;
}
