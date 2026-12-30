import { useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import { Circle, CircleCheck, CircleDashed, CirclePause, CircleSlash, Minus, Plus, Scan, StickyNote, Workflow } from 'lucide-react';
import { layout, summary, type Chart, type Edge, type Point } from './model.mjs';

export const statusName = { todo:'待办', doing:'进行中', blocked:'卡住', done:'完成', dropped:'放弃' };
const statusIcon = { todo:Circle, doing:CircleDashed, blocked:CirclePause, done:CircleCheck, dropped:CircleSlash };
export type Selection = { id:string } | { from:string; to:string } | null;
interface Props {
  doc:Chart;
  selection:Selection;
  readonly:boolean;
  select:(selection:Selection)=>void;
  move:(pos:Map<string,Point>)=>void;
}
interface View extends Point { scale:number }
const W = 172, H = 80;
const clamp = (v:number) => Math.max(.08, Math.min(2.5,v));
const center = (el:HTMLElement) => ({ x:el.clientWidth/2, y:el.clientHeight/2 });
function zoom(view:View, factor:number, origin:Point, target=origin) {
  const scale = clamp(view.scale*factor);
  return { scale, x:target.x-(origin.x-view.x)*scale/view.scale, y:target.y-(origin.y-view.y)*scale/view.scale };
}
function focusCard(el:HTMLElement, p:Point, scale:number) {
  const {x,y}=center(el);
  return { x:x-(p.x+W/2)*scale, y:y-(p.y+H/2)*scale, scale };
}

// Initial framing favors readable cards. The explicit fit button shows the entire
// normal-sized chart, even if it has to be zoomed out further on a phone.
function frame(el:HTMLElement, doc:Chart, pos:Map<string,Point>, initial:boolean):View {
  if (!pos.size) return {x:0,y:0,scale:1};
  const points=[...pos.values()];
  const xs=points.map(p=>p.x), ys=points.map(p=>p.y);
  const left=Math.min(...xs), top=Math.min(...ys);
  const width=Math.max(...xs)+W-left, height=Math.max(...ys)+H-top;
  const scale=clamp(Math.min(1.1,(el.clientWidth-40)/width,(el.clientHeight-40)/height));
  const min=el.clientWidth < 550 && doc.nodes.length>2 ? .78 : .64;
  if (initial && scale<min) {
    const active=doc.nodes.find(n=>n.status==='doing'||n.status==='blocked') ?? doc.nodes[0];
    return focusCard(el,pos.get(active.id)!,min);
  }
  const {x,y}=center(el);
  return {x:x-(left+width/2)*scale, y:y-(top+height/2)*scale, scale};
}

// Attach arrows to the nearest pair of facing sides. Separate reciprocal links
// so both arrowheads and both click targets stay visible.
function route(a:Point,b:Point,reverse:boolean) {
  const vertical=Math.abs(b.x-a.x)<W+14 && Math.abs(b.y-a.y)>H;
  const sign=(vertical ? b.y-a.y : b.x-a.x)<0 ? -1 : 1;
  const dx=vertical?0:sign, dy=vertical?sign:0;
  const offset=reverse?13:0;
  const x1=a.x+W/2+dx*W/2-dy*offset, y1=a.y+H/2+dy*H/2+dx*offset;
  const x2=b.x+W/2-dx*(W/2+3)-dy*offset, y2=b.y+H/2-dy*(H/2+3)+dx*offset;
  const bend=Math.max(14,Math.abs(vertical?y2-y1:x2-x1)/2);
  const path=`M${x1} ${y1} C${x1+dx*bend} ${y1+dy*bend},${x2-dx*bend} ${y2-dy*bend},${x2-dx*7} ${y2-dy*7}`;
  const head=`M${x2} ${y2} l${-10*dx-5*dy} ${-10*dy+5*dx} l${10*dy} ${-10*dx}Z`;
  return {path,head,left:(x1+x2)/2,top:(y1+y2)/2};
}

function Paths({doc,pos,selection}:{doc:Chart;pos:Map<string,Point>;selection:Selection}) {
  const edges=doc.edges.map((edge,index)=>{
    const {from,to}=edge, a=doc.byId.get(from)!, b=doc.byId.get(to)!;
    const active=selection && 'from' in selection && selection.from===from && selection.to===to;
    const theme=active?'selected':a.status==='dropped'||b.status==='dropped'?'dropped':a.status;
    return {edge,index,theme,...route(pos.get(from)!,pos.get(to)!,b.next.includes(from))};
  });
  return <>
    <svg className="tc-lines" width="1" height="1" aria-hidden="true">
      {edges.map(({index,path,head,theme})=>
        <g key={index} data-edge={index} data-theme={theme}>
          <path d={path} stroke="currentColor" fill="none" strokeWidth="2.3" />
          <path d={head} fill="currentColor" />
          <path d={path} stroke="transparent" fill="none" strokeWidth="24" />
        </g>)}
    </svg>
    {edges.map(({index,left,top,edge,theme})=>edge.label &&
      <span key={index} data-edge={index} data-theme={theme} className="tc-caption"
        style={{left,top}} title={edge.label}>{edge.label}</span>)}
  </>;
}

interface Drag { start:Point; view:View; hit:Selection; moving:boolean; doc:Chart; preview?:Map<string,Point> }
function midpoint(points:Map<number,Point>) {
  const [a,b]=points.values();
  return {x:(a.x+b.x)/2,y:(a.y+b.y)/2,distance:Math.hypot(a.x-b.x,a.y-b.y)||1};
}
function point(event:PointerEvent<HTMLDivElement>) {
  const bounds=event.currentTarget.getBoundingClientRect();
  return { x:event.clientX-bounds.left, y:event.clientY-bounds.top };
}
function hitTest(target:EventTarget, edges:Edge[]):Selection {
  if (!(target instanceof Element)) return null;
  const el=target.closest<HTMLElement>('[data-step],[data-edge]');
  if (el?.dataset.step) return {id:el.dataset.step};
  if (el?.dataset.edge) {
    const {from,to}=edges[Number(el.dataset.edge)];
    return {from,to};
  }
  return null;
}

export function TrackCanvas({doc,readonly,selection,select,move}:Props) {
  const board=useRef<HTMLDivElement>(null);
  const positions=useMemo(()=>layout(doc),[doc]);
  const [preview,setPreview]=useState<Map<string,Point>>();
  const pos=preview??positions;
  const [view,setView]=useState<View>({scale:1,x:0,y:0});
  const pointers=useRef(new Map<number,Point>());
  const drag=useRef<Drag>();
  const selected=selection && 'id' in selection ? selection.id : undefined;
  const {count,live,pct}=summary(doc);
  const focus=useRef({doc,positions,selected});
  useLayoutEffect(()=>{
    focus.current={doc,positions,selected};
    drag.current=undefined;
    setPreview(undefined);
  },[doc,positions,selected]);

  useLayoutEffect(()=>{
    const el=board.current!;
    function resize() {
      const {doc,positions,selected}=focus.current;
      const card=selected && positions.get(selected);
      if (card) setView(v=>focusCard(el,card,v.scale));
      else setView(frame(el,doc,positions,true));
    }
    resize();
    const observer=new ResizeObserver(resize);
    observer.observe(el);
    return ()=>observer.disconnect();
  },[!!selected]);

  useLayoutEffect(()=>{
    const el=board.current!;
    function wheel(e:WheelEvent) {
      e.preventDefault();
      const rect=el.getBoundingClientRect(), factor=e.deltaMode ? 16 : 1;
      if (e.ctrlKey||e.metaKey) {
        const p={x:e.clientX-rect.left,y:e.clientY-rect.top};
        setView(v=>zoom(v,Math.exp(-e.deltaY*factor*.004),p));
      } else {
        const horizontal=e.shiftKey&&!e.deltaX;
        setView(v=>({...v,x:v.x-(horizontal?e.deltaY:e.deltaX)*factor,y:v.y-(horizontal?0:e.deltaY)*factor}));
      }
    }
    el.addEventListener('wheel',wheel,{passive:false});
    return ()=>el.removeEventListener('wheel',wheel);
  },[]);

  function reveal(id:string) {
    const el=board.current!, p=focus.current.positions.get(id);
    if (!p) return;
    setView(v=>{
      const x=v.x+p.x*v.scale, y=v.y+p.y*v.scale;
      return x<6 || y<6 || x+W*v.scale>el.clientWidth-6 || y+H*v.scale>el.clientHeight-6
        ? focusCard(el,p,Math.max(.78,v.scale)) : v;
    });
  }
  useLayoutEffect(()=>{ if (selected) reveal(selected); },[selected]);

  function down(event:PointerEvent<HTMLDivElement>) {
    if (event.button!==0) return;
    const p=point(event);
    event.currentTarget.setPointerCapture(event.pointerId);
    pointers.current.set(event.pointerId,p);
    setPreview(undefined);
    drag.current=pointers.current.size===1
      ? {start:p,view,hit:hitTest(event.target,doc.edges),moving:false,doc}
      : undefined;
  }
  function motion(event:PointerEvent<HTMLDivElement>) {
    const points=pointers.current;
    if (!points.has(event.pointerId)) return;
    const p=point(event);
    if (points.size===2) {
      const from=midpoint(points);
      points.set(event.pointerId,p);
      const to=midpoint(points);
      setView(v=>zoom(v,to.distance/from.distance,from,to));
      return;
    }
    points.set(event.pointerId,p);
    const gesture=drag.current;
    if (!gesture || gesture.doc!==doc) return;
    const {start,hit,view:v}=gesture, dx=p.x-start.x, dy=p.y-start.y;
    if (!gesture.moving && Math.hypot(dx,dy)<5) return;
    gesture.moving=true;
    if (!readonly && hit && 'id' in hit) {
      const card=positions.get(hit.id)!;
      const snap=(n:number)=>Math.round(n/8)*8;
      // A WebView may deliver pointerup before React paints the last move.
      gesture.preview=new Map(positions).set(hit.id,{x:snap(card.x+dx/v.scale),y:snap(card.y+dy/v.scale)});
      setPreview(gesture.preview);
    } else setView({...v,x:v.x+dx,y:v.y+dy});
  }
  function finish(event:PointerEvent<HTMLDivElement>) {
    if (!pointers.current.delete(event.pointerId)) return;
    const gesture=drag.current;
    drag.current=undefined;
    setPreview(undefined);
    if (!gesture || gesture.doc!==doc || event.type!=='pointerup') return;
    if (!gesture.moving) select(gesture.hit);
    else if (!readonly && gesture.preview) move(gesture.preview);
  }

  // Panning and pinching update only the transform, not all the paths and cards.
  const contents=useMemo(()=><>
    <Paths doc={doc} pos={pos} selection={selection} />
    {doc.nodes.map(n=>{
      const {x,y}=pos.get(n.id)!, Icon=statusIcon[n.status];
      return <button type="button" key={n.id} data-step={n.id} data-theme={n.status}
        className="tc-card" style={{left:x,top:y,width:W,height:H}}
        aria-label={'步骤 '+n.title} aria-pressed={selected===n.id} title={n.title}
        onFocus={e=>{if(e.currentTarget.matches(':focus-visible')) reveal(n.id);}}
        onClick={e=>{ if(e.detail===0) select({id:n.id}); }}>
        <span className="tc-state"><Icon size={15} />{statusName[n.status]}
          {n.note.length>0 && <StickyNote size={14} aria-label="有备注" />}</span>
        <span className="tc-card-title">{n.title}</span>
      </button>;
    })}
  </>,[pos,doc,selection,selected,select]);

  return <div className="tc-map">
    <div className="tc-board" ref={board} role="region" aria-label="项目画布"
      onPointerDown={down} onPointerMove={motion} onPointerUp={finish}
      onPointerCancel={finish} onLostPointerCapture={finish} onContextMenu={e=>e.preventDefault()}
      style={{backgroundPosition:`${view.x}px ${view.y}px`}}>
      {!doc.nodes.length && <div className="tc-empty">
        <Workflow size={30}/><strong>还没有步骤</strong>{!readonly && <span>点「步骤」开始规划项目</span>}
      </div>}
      <div className="tc-world" style={{transform:`translate(${view.x}px,${view.y}px) scale(${view.scale})`}}>
        {contents}
      </div>
    </div>
    <div className="tc-footer">
      <div className="tc-progress" title="已放弃的步骤不计入进度">
        <span>完成 {count.done}/{live}</span>
        <span className="tc-meter"><span style={{width:pct+'%'}} /></span>
        <b>{pct}%</b>
      </div>
      <div className="tc-zoom">
        <button type="button" aria-label="缩小" onClick={()=>setView(zoom(view,.8,center(board.current!)))}><Minus /></button>
        <button type="button" aria-label="适应画布" title="适应画布" onClick={()=>setView(frame(board.current!,doc,positions,false))}>
          <Scan />{Math.round(view.scale*100)}%
        </button>
        <button type="button" aria-label="放大" onClick={()=>setView(zoom(view,1.25,center(board.current!)))}><Plus /></button>
      </div>
    </div>
  </div>;
}
