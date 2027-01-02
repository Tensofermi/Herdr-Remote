import { useEffect, useRef, useState } from 'react';
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist';
import worker from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';

// Render one page at a time, without a PDF plugin, links, forms or scripting.
// Keep the original data URL for export if a page cannot be decoded.
export function Pdf({url}:{url:string}){
  const [document,ready]=useState<PDFDocumentProxy>();
  const [number,go]=useState(1);
  const [wide,zoom]=useState(false);
  const [failed,fail]=useState(false);
  const [drawn,show]=useState(0);
  const canvas=useRef<HTMLCanvasElement>(null);
  useEffect(()=>{
    let active=true,dispose:(()=>void)|undefined;
    async function load(){
      const pdf=await import('pdfjs-dist/legacy/build/pdf.mjs');
      if(!active)return;
      pdf.GlobalWorkerOptions.workerSrc=worker;
      const data=Uint8Array.from(atob(url.slice(url.indexOf(',')+1)),c=>c.charCodeAt(0));
      const task=pdf.getDocument({data,enableXfa:false,useWasm:false,useWorkerFetch:false,
        maxImageSize:16000000,canvasMaxAreaInBytes:24000000,verbosity:0});
      dispose=()=>{void task.destroy().catch(()=>{})};
      const doc=await task.promise;
      if(active)ready(doc);
    }
    void load().catch(()=>{if(active)fail(true)});
    return ()=>{active=false;dispose?.()};
  },[url]);
  useEffect(()=>{
    if(!document)return;
    let active=true,task:RenderTask|undefined;
    fail(false);show(0);
    const area=canvas.current!.parentElement!;
    area.scrollTo(0,0);
    async function render(doc:PDFDocumentProxy){
      const page=await doc.getPage(number);
      if(!active)return;
      const base=page.getViewport({scale:1});
      const scale=Math.min(1800/base.width,3200/base.height,3);
      if(!Number.isFinite(scale)||scale<=0)throw Error();
      const viewport=page.getViewport({scale});
      const el=canvas.current!;
      el.width=Math.ceil(viewport.width);el.height=Math.ceil(viewport.height);
      task=page.render({canvas:el,viewport});
      await task.promise;
      if(active){show(number);page.cleanup()}
    }
    void render(document).catch(()=>{if(active)fail(true)});
    return ()=>{active=false;task?.cancel()};
  },[document,number]);
  return <div className="hd-pdf">
    <div className="hd-pdf-page">
      {failed?<p role="alert">无法预览此 PDF，可保存后用本地阅读器打开。</p>:
        drawn!==number&&<p role="status">正在载入第 {number} 页…</p>}
      <canvas ref={canvas} aria-label={'PDF 第 '+number+' 页'} hidden={drawn!==number} style={{width:wide?'180%':'100%'}}/>
    </div>
    {document&&<div className="hd-pdf-nav">
      <button disabled={number===1} onClick={()=>go(number-1)}>上一页</button>
      <span>{number} / {document.numPages}</span>
      <button disabled={number===document.numPages} onClick={()=>go(number+1)}>下一页</button>
      <button onClick={()=>zoom(!wide)}>{wide?'适应':'放大'}</button>
    </div>}
  </div>;
}
