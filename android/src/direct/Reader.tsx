import { useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw, ChevronsDown, X } from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';
import { Markdown } from '../../../ui/components/Markdown';
import { readable } from '../../../ui/direct/content';
import type { Pane, PaneList } from '../../../ui/direct/wire.generated';

const demo = String.raw`### 阅读示例

行内公式 $E=mc^2$ 和独立公式

$$
\int_0^1 x^2\,dx = \frac{1}{3}
$$

| 函数 | 导数 | 在 $x=1$ 处的值 |
| :--- | :--- | ---: |
| $x^2$ | $2x$ | 1 |
| $\ln x$ | $1/x$ | 0 |
`;

export function Reader({ gen, close, font }: { gen: number; close: () => void; font:number }) {
  const [panes, setPanes] = useState<Pane[]>([]);
  const [pane, setPane] = useState('');
  const [text, setText] = useState(gen ? '' : demo);
  const [raw, setRaw] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  const request = useRef(0);
  const bottom = () => { const el = body.current; if (el) el.scrollTop = el.scrollHeight; };
  const formatted = useMemo(() => readable(text), [text]);
  async function read(id = '') {
    const n = ++request.current;
    setBusy(true); setError(''); setText('');
    try {
      const data:PaneList = JSON.parse(await invoke<string>('herdr_panes', { gen }));
      if (n !== request.current) return;
      const list: Pane[] = data?.result?.panes ?? [];
      const current = list.find(p => p.pane_id === id) || list.find(p => p.focused) || list[0];
      setPanes(list);
      if (!current) throw new Error('没有可读取的 Herdr 面板');
      const paneId = current.pane_id;
      setPane(paneId);
      const result = await invoke<string>('herdr_read', { gen, paneId, terminalId:current.terminal_id,binding:current.binding||null });
      if (n !== request.current) return;
      setText(result.slice(-120000) || '面板暂无输出');
      requestAnimationFrame(bottom);
    } catch (e) {
      if (n === request.current) setError(String(e));
    } finally {
      if (n === request.current) setBusy(false);
    }
  }
  useEffect(() => {
    if (gen) void read();
    return () => { ++request.current; };
  }, [gen]);
  return <section className="hd-reader">
    <div className="hd-row">
      <strong>{gen ? '阅读' : '排版预览'}</strong>
      {!!gen && <select aria-label="读取面板" value={pane} disabled={busy} onChange={e => read(e.target.value)}>
        {panes.map(p => <option key={p.pane_id} value={p.pane_id}>{p.pane_id} · {p.agent || p.terminal_title_stripped || '终端'}</option>)}
      </select>}
      <button className="hd-push" onClick={() => setRaw(!raw)}>{raw ? '排版' : '原文'}</button>
      {!!gen && <button aria-label="刷新面板" onClick={() => read(pane)} disabled={busy}><RefreshCw size={18}/></button>}
      <button aria-label="关闭阅读" onClick={close}><X size={22}/></button>
    </div>
    <div className="hd-paper" ref={body} style={{fontSize:font}}>
      {busy ? '正在读取面板…' : error ? <p role="alert">{error}</p> : raw ? <pre>{text}</pre> : <Markdown text={formatted}/>}
    </div>
    <footer className="hd-row">
      <small>{gen ? '只读快照 · 选面板不会切换输入目标' : '本地示例 · 排版需要保留公式和表格标记'}</small>
      <button className="hd-push" aria-label="跳到底部" onClick={bottom}><ChevronsDown size={19}/></button>
    </footer>
  </section>;
}
