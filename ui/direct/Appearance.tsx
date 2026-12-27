import { useEffect, useLayoutEffect, useState } from 'react';
import { Check, SlidersHorizontal } from 'lucide-react';
import './appearance.css';

const modes = {auto:'系统', light:'浅色', dark:'深色'} as const;
// White icons on the fill, lighter text on dark surfaces. Status and
// diagnostic colours have separate meanings and are not part of a theme.
const presets = {
  green:  ['绿色', '#14695d', '#87d7c1'],
  blue:   ['蓝色', '#285ec5', '#95baff'],
  violet: ['紫色', '#7040bf', '#c3a7ff'],
  rose:   ['玫红', '#ac345e', '#ffa2c4'],
  amber:  ['琥珀', '#99500e', '#ffc680'],
  slate:  ['石墨', '#505d70', '#c4cdda'],
} as const;
type Mode = keyof typeof modes;
type Accent = keyof typeof presets | 'custom';
const system = window.matchMedia('(prefers-color-scheme: dark)');

export function useAppearance() {
  const [mode, setMode] = useState<Mode>(() => {
    const saved = localStorage.getItem('theme');
    return saved === 'light' || saved === 'dark' ? saved : 'auto';
  });
  const [accent, setAccent] = useState<Accent>(() => {
    const saved = localStorage.getItem('herdr.accent');
    return saved && (saved === 'custom' || Object.hasOwn(presets, saved)) ? saved as Accent : 'green';
  });
  const [hue, setHue] = useState(() => {
    const value = Number(localStorage.getItem('herdr.hue') ?? 200);
    return Number.isInteger(value) && value >= 0 && value <= 359 ? value : 200;
  });
  const [night, setNight] = useState(system.matches);
  const scheme = mode === 'auto' ? (night ? 'dark' : 'light') : mode;
  useEffect(() => {
    const sync = () => setNight(system.matches);
    sync();
    system.addEventListener('change', sync);
    return () => system.removeEventListener('change', sync);
  }, []);
  useLayoutEffect(() => {
    const root = document.documentElement;
    const [, fill, bright] = accent === 'custom'
      ? ['', 'hsl(' + hue + ' 64% 25%)', 'hsl(' + hue + ' 75% 80%)'] : presets[accent];
    Object.assign(root.dataset, {theme:mode, scheme, accent});
    root.style.setProperty('--accent-fill', fill);
    root.style.setProperty('--accent-text', scheme === 'dark' ? bright : fill);
  }, [mode, scheme, accent, hue]);
  useEffect(() => {
    localStorage.setItem('theme', mode);
    localStorage.setItem('herdr.accent', accent);
    localStorage.setItem('herdr.hue', String(hue));
  }, [mode, accent, hue]);
  return {mode, setMode, scheme, accent, setAccent, hue, setHue};
}

export function Appearance({mode, setMode, accent, setAccent, hue, setHue}:ReturnType<typeof useAppearance>) {
  return <div className="appearance">
    <div className="appearance-mode">
      <span>外观</span>
      <div role="group" aria-label="外观">
        {(Object.keys(modes) as Mode[]).map(value =>
          <button type="button" key={value} aria-pressed={mode===value}
            onClick={()=>setMode(value)}>{modes[value]}</button>)}
      </div>
    </div>
    <div className="appearance-accent">
      <span>主题色</span>
      <div className="appearance-palette" role="group" aria-label="主题色">
        {(Object.keys(presets) as (keyof typeof presets)[]).map(id => {
          const [name, fill] = presets[id];
          return <button type="button" key={id} title={name} aria-label={'主题色 · '+name}
            aria-pressed={accent===id} onClick={()=>setAccent(id)}>
            <span style={{backgroundColor:fill}}>{accent===id && <Check size={16} strokeWidth={3}/>}</span>
          </button>;
        })}
        <button type="button" title="自定义" aria-label="主题色 · 自定义" aria-pressed={accent==='custom'}
          aria-expanded={accent==='custom'} onClick={()=>setAccent('custom')}>
          <span className="custom-swatch"><SlidersHorizontal size={15}/></span>
        </button>
      </div>
    </div>
    {accent==='custom' && <label className="appearance-hue">色相
      <input type="range" min="0" max="359" aria-label="色相" value={hue}
        onChange={e=>setHue(e.currentTarget.valueAsNumber)}/>
      <output>{hue}°</output>
    </label>}
  </div>;
}
