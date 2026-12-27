import { useState } from 'react';
import { Minus, Plus } from 'lucide-react';

export function useFontSize(area:'read'|'sidebar', standard:number) {
  const storage = 'herdr.' + area + 'Size';
  const first = 12, last = area === 'read' ? 26 : 22;
  const [value, set] = useState(()=>{
    const stored = Number(localStorage.getItem(storage));
    return Number.isInteger(stored) && stored >= first && stored <= last ? stored : standard;
  });
  function change(size:number) {
    localStorage.setItem(storage, String(size));
    set(size);
  }
  return {value, change, first, last, standard, label:area === 'read' ? '阅读字号' : '侧栏字号'};
}

export type SizeProps = ReturnType<typeof useFontSize>;

export function FontControl({value, change, first, last, standard, label}:SizeProps) {
  return <div className="hd-setting hd-row hd-size-control">
    <span>{label}</span>
    <div className="hd-row hd-push">
      <button aria-label={'减小'+label} disabled={value<=first} onClick={()=>change(value-1)}><Minus size={18}/></button>
      <button className="hd-size-value" aria-label={'恢复默认'+label} title="恢复默认字号"
        onClick={()=>change(standard)} style={{fontSize:value}}>{value}</button>
      <button aria-label={'增大'+label} disabled={value>=last} onClick={()=>change(value+1)}><Plus size={18}/></button>
    </div>
  </div>;
}
