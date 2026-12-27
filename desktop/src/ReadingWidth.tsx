import { useLayoutEffect, useRef, useState } from 'react';

const storage = 'herdr.readWidth';
const min = 50;
const max = 100;

export function useReadingWidth() {
  const [percent, set] = useState(() => {
    const value = Number(localStorage.getItem(storage));
    return Number.isInteger(value) && value >= min && value <= max ? value : null;
  });
  function change(value:number | null) {
    if (value === null) localStorage.removeItem(storage);
    else localStorage.setItem(storage, String(value));
    set(value);
  }
  const measure = percent === null ? '820px' : `calc(var(--reader-space) * ${percent/100})`;
  return {percent, change, measure};
}

export function ReadingWidth({percent, change}:ReturnType<typeof useReadingWidth>) {
  const control = useRef<HTMLDivElement>(null);
  const [automatic, setAutomatic] = useState(90);
  useLayoutEffect(() => {
    if (percent !== null) return;
    // Start dragging from the current measure, even after resizing the window.
    const column = control.current?.closest('.desktop')?.querySelector<HTMLElement>('.hd-reading');
    const transcript = column?.querySelector<HTMLElement>('.hd-transcript');
    if (!column || !transcript) return;
    const measure = () => {
      const available = column.clientWidth - parseFloat(getComputedStyle(transcript).getPropertyValue('--reader-inset'));
      if (available > 0) setAutomatic(Math.max(min, Math.min(max, Math.round(100 * transcript.offsetWidth / available))));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(column);
    return () => observer.disconnect();
  }, [percent]);
  return <div className="hd-setting reader-control" ref={control}>
    <label htmlFor="read-width">阅读宽度</label>
    <input id="read-width" type="range" min={min} max={max} step={1}
      value={percent ?? automatic} aria-valuetext={percent === null ? '自动' : percent+'%'}
      onPointerUp={e=>{if(percent===null)change(e.currentTarget.valueAsNumber)}}
      onKeyDown={e=>{
        // The automatic measure may already sit at an endpoint. Pin it even
        // when the browser would not dispatch a change event for Home/End.
        if(percent===null && (e.key==='Home'||e.key==='End')) {
          e.preventDefault();
          change(e.key==='Home'?min:max);
        }
      }}
      onChange={e=>change(e.currentTarget.valueAsNumber)}/>
    <output htmlFor="read-width">{percent === null ? '自动' : percent+'%'}</output>
    <button type="button" aria-label="恢复自动宽度" title="恢复自动宽度" disabled={percent===null}
      onClick={()=>change(null)}>重置</button>
  </div>;
}
