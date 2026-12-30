import { useEffect, useRef, useState } from 'react';
import type { Projects } from './projectSync';

type Order = {revision:number; ids:string[]};

export function useProjectOrder(projects:Projects, disabled:boolean, notice:(text:string)=>void) {
  const {groups, revision, saving, grouped} = projects;
  const [draft,setDraft] = useState<Order>();
  const submitted = useRef<Order>();
  const [undo,setUndo] = useState<Order>();
  const [message,setMessage] = useState('');
  const locked = disabled || saving || !grouped || revision===undefined;
  // The last row is local. It is a useful drop boundary, never a sortable item.
  const named = groups.filter(g=>g.id);
  const ids = named.map(g=>g.id);
  const arranging = !!draft && draft.revision===revision;
  const positions = arranging ? draft.ids : ids;
  const lookup = new Map(named.map(g=>[g.id,g]));
  const displayed = arranging ? [...positions.map(id=>lookup.get(id)!),groups[groups.length-1]] : groups;

  useEffect(()=>{
    if (draft && draft.revision!==revision) {
      setDraft(undefined);
      // A failed save already reported its own conflict or missing reply.
      // A later read may even be our own write after a lost response.
      if (submitted.current!==draft) notice('项目列表已更新，请核对最新顺序。');
    }
    if (undo && undo.revision!==revision) setUndo(undefined);
  },[draft,undo,revision,notice]);
  useEffect(()=>{
    if (!arranging) return;
    const back = (e:Event)=>{
      if (e.defaultPrevented) return;
      e.preventDefault();
      if (!saving) setDraft(undefined);
    };
    window.addEventListener('herdr-drawer-back',back);
    return ()=>window.removeEventListener('herdr-drawer-back',back);
  },[arranging,saving]);

  async function commit(next:string[], reverting=false) {
    if (locked) return;
    if (next.every((id,i)=>ids[i]===id)) { setDraft(undefined); return; }
    submitted.current=draft;
    const error = await projects.reorder(next, saved=>{
      setDraft(undefined);
      setUndo(reverting ? undefined : {revision:saved,ids});
    });
    if (error && projects.active()) notice(error);
  }

  function shift(from:number,to:number) {
    if (locked || from===to || !positions[from] || !positions[to]) return;
    const next=positions.slice();
    next.splice(to,0,...next.splice(from,1));
    if (arranging) {
      setDraft({...draft,ids:next});
      setMessage(lookup.get(next[to])!.name+' 已移至第 '+(to+1)+' 位');
    } else void commit(next);
  }

  return {
    displayed,arranging,locked,message,changed:arranging && positions.some((id,i)=>ids[i]!==id),
    sortable:!locked && ids.length>1,
    shift,
    begin:()=>{if (!locked) {setMessage('');setDraft({revision,ids});}},
    cancel:()=>{if (!saving) setDraft(undefined);},
    finish:()=>{if (arranging) void commit(positions);},
    undo:undo && undo.revision===revision ? ()=>void commit(undo.ids,true) : undefined,
    dismiss:()=>setUndo(undefined),
  };
}
export type ProjectOrder = ReturnType<typeof useProjectOrder>;
