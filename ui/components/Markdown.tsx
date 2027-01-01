import { createContext, useContext, memo, useRef, useState, type HTMLAttributes, type ReactElement, type ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import { openUrl } from '@tauri-apps/plugin-opener';
import { Check, Copy } from 'lucide-react';
import 'katex/dist/katex.min.css';
import 'katex/contrib/copy-tex';
import { normalizeMath } from '../lib/math';
import { MD_REHYPE, MD_REMARK, mdUrlTransform } from '../lib/mdconfig';
import { copyText, showNotice } from '../lib/clipboard';

export const OutputLink=createContext<((href:string)=>boolean)|null>(null);

// Keep the SSH WebView on its trusted origin. Only the system browser or
// mail app may follow external links. File and editor links are copied.
function SafeLink({ href, children }: { href?: string; children?: ReactNode }) {
  const preview=useContext(OutputLink);
  async function follow() {
    if (!href||preview?.(href)) return;
    if (/^(https?:|mailto:)/i.test(href)) {
      try { await openUrl(href); } catch { showNotice('无法打开链接'); }
      return;
    }
    let text = href;
    const file = /^file:\/\/([^#?]*)(?:#L(\d+))?/i.exec(href);
    if (file) {
      try { text = decodeURIComponent(file[1]) + (file[2] ? ':' + file[2] : ''); }
      catch { /* Preserve malformed links as plain text. */ }
    }
    if (await copyText(text)) showNotice('链接已复制');
  }
  return (
    <a href={href} title={href} onAuxClick={e => e.preventDefault()}
      onClick={e => { e.preventDefault(); void follow(); }}>
      {children}
    </a>
  );
}

// MainActivity consumes a WebView history entry before invoking __herdrBack.
function openImage(src: string) {
  const overlay = document.createElement('div');
  overlay.className = 'fixed inset-0 z-[60] bg-black/70 flex items-center justify-center cursor-zoom-out';
  const img = document.createElement('img');
  img.src = src;
  img.className = 'max-w-[92vw] max-h-[92vh] rounded-lg shadow-2xl';
  overlay.appendChild(img);
  const close = () => {
    overlay.remove();
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('popstate', close);
  };
  const dismiss = () => { close(); history.back(); };
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopImmediatePropagation();
    dismiss();
  };
  history.pushState({ image: true }, '');
  window.addEventListener('popstate', close);
  window.addEventListener('keydown', onKey, true);
  overlay.onclick = dismiss;
  document.body.appendChild(overlay);
}

function SafeImage({ src, alt }: { src?: string; alt?: string }) {
  if (src && /^(data:|blob:)/i.test(src)) {
    return <img src={src} alt={alt} className="max-w-full rounded-lg cursor-zoom-in" onClick={() => openImage(src)} />;
  }
  return <SafeLink href={src}>[图片{alt ? '：' + alt : ''}]</SafeLink>;
}

function CodeBlock({ children, node: _node, ...props }: HTMLAttributes<HTMLPreElement> & { node?: unknown }) {
  const ref = useRef<HTMLPreElement>(null);
  const [done, setDone] = useState(false);
  const child = (Array.isArray(children) ? children[0] : children) as ReactElement<{ className?: string }> | undefined;
  const lang = /language-([\w+#.-]+)/.exec(child?.props?.className || '')?.[1];
  return (
    <div className="code-block">
      <div className="flex items-center justify-between h-8 pl-3.5 pr-1.5 text-[11.5px] text-faint select-none">
        <span className="font-mono">{lang || 'text'}</span>
        <button type="button" title="复制" aria-label="复制代码"
          className="p-1 rounded-md text-muted hover:text-ink hover:bg-hover"
          onClick={async e => {
            e.stopPropagation();
            if (await copyText(ref.current?.innerText ?? '')) {
              setDone(true);
              setTimeout(() => setDone(false), 1200);
            }
          }}>
          {done ? <Check size={14} /> : <Copy size={14} />}
        </button>
      </div>
      <pre ref={ref} {...props}>{children}</pre>
    </div>
  );
}

function ScrollTable({ node: _node, ...props }: HTMLAttributes<HTMLTableElement> & { node?: unknown }) {
  return <div className="table-scroll"><table {...props} /></div>;
}
const components = { a: SafeLink, pre: CodeBlock, img: SafeImage, table: ScrollTable };

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="prose-chat">
      <ReactMarkdown urlTransform={mdUrlTransform} remarkPlugins={MD_REMARK} rehypePlugins={MD_REHYPE} components={components}>
        {normalizeMath(text)}
      </ReactMarkdown>
    </div>
  );
});
