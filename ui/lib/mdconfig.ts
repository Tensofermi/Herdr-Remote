// Shared by Markdown.tsx and the rendering checks in scripts/.
// Formulas: $…$, $$…$$, \(…\), \[…\], bare \begin{equation|align|…} and
// ```math blocks (normalizeMath in math.ts turns the rest into remark-math's form).
// KaTeX before highlight, so math blocks are not taken for code.
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkCjkFriendly from 'remark-cjk-friendly';
import rehypeKatex from 'rehype-katex';
// \ce{H2O}, \pu{1.2 mol}: registers into the one KaTeX (scripts/katex-guard.mjs).
import 'katex/contrib/mhchem';
import { defaultUrlTransform } from 'react-markdown';
import rehypeHighlight from 'rehype-highlight';

// A formula keeps the punctuation right after it (and an opening bracket right
// before it) on its line: the browser breaks between an inline formula and a
// "。" otherwise, which then sits alone on the next line. The group goes into a
// span.math-nowrap (styles.css). Chrome decides the break after the formula by
// the formula's own boxes (.katex, .katex-html), so with a "。" after it those
// do not wrap either, and all its boxes but the last go into a span.math-head
// that does: the formula still breaks inside, only not before its last box.
// Measured in Edge at 150–600 px: 86–149 lone marks before, none after, no overflow.
const CLOSE_PUNCT = /^[。，、；：！？）」』】》〉”’…,.;:!?)\]]+/;
const OPEN_PUNCT = /[（「『【《〈“‘(\[]$/;
const isMath = (n: any) => n?.type === 'element' && n.tagName === 'span' && (n.properties?.className || []).some((c: string) => c === 'katex' || c === 'katex-error');
function wrapMathPunct(node: any) {
  const kids = node.children;
  if (!kids) return;
  for (let i = 0; i < kids.length; i++) {
    const k = kids[i];
    if (!isMath(k)) { wrapMathPunct(k); continue; }
    const prev = kids[i - 1], next = kids[i + 1];
    const open = prev?.type === 'text' ? OPEN_PUNCT.exec(prev.value)?.[0] : undefined;
    const close = next?.type === 'text' ? CLOSE_PUNCT.exec(next.value)?.[0] : undefined;
    if (!open && !close) continue;
    const inner: any[] = [];
    if (open) { prev.value = prev.value.slice(0, -open.length); inner.push({ type: 'text', value: open }); }
    inner.push(k);
    if (close) {
      next.value = next.value.slice(close.length);
      inner.push({ type: 'text', value: close });
      const html = k.children?.find((c: any) => (c.properties?.className || []).includes('katex-html'));
      let at = html ? html.children.length - 1 : -1;
      while (at >= 0 && !(html.children[at].properties?.className || []).includes('base')) at--;
      if (at > 0) html.children.splice(0, at, { type: 'element', tagName: 'span', properties: { className: ['math-head'] }, children: html.children.slice(0, at) });
    }
    kids[i] = { type: 'element', tagName: 'span', properties: { className: close ? ['math-nowrap', 'math-close'] : ['math-nowrap'] }, children: inner };
    if (open && !prev.value) { kids.splice(i - 1, 1); i--; }
    if (close && !next.value) kids.splice(i + 1, 1);
  }
}
const rehypeMathPunct = () => (tree: any) => wrapMathPunct(tree);

// A line may break before inline code: "**路径**：`/home/…`" has no break
// between "：" and "/" (line-breaking rules), so a long path pulled "径：" along
// to the next line and split the bold label. A <wbr> before the code (not
// after an opening bracket or a space) gives the break there instead.
function codeBreaks(node: any, inPre = false) {
  const kids = node.children;
  if (!kids) return;
  const pre = inPre || node.tagName === 'pre';
  for (let i = 0; i < kids.length; i++) {
    const k = kids[i];
    if (!pre && k.type === 'element' && k.tagName === 'code' && i > 0) {
      const prev = kids[i - 1];
      if (prev.type === 'element' ? prev.tagName !== 'wbr' : prev.type === 'text' && /[^\s（「『【《〈“‘(\[]$/.test(prev.value)) { kids.splice(i, 0, { type: 'element', tagName: 'wbr', properties: {}, children: [] }); i++; }
    }
    codeBreaks(k, pre);
  }
}
const rehypeCodeBreak = () => (tree: any) => codeBreaks(tree);

// Table cells: the chat's overflow-wrap:anywhere let the browser squeeze a
// narrow column down to one character, so a phone showed "0.155" one digit per
// line. Short cells (numbers, symbols, short labels and formulas, by their
// shown text: CJK counts as 1 em, the rest ~0.55) get td.cell-nowrap and never
// break; longer ones wrap at a sensible width (styles.css). A table wider than
// the chat scrolls sideways (ScrollTable in Markdown.tsx).
const CELL_NOWRAP_EM = 9;
function shownText(n: any): string {
  if (n.type === 'text') return n.value;
  if ((n.properties?.className || []).includes('katex-mathml')) return ''; // the formula's source copy, not drawn
  return (n.children || []).map(shownText).join('');
}
function markCells(node: any) {
  if (node.type === 'element' && (node.tagName === 'td' || node.tagName === 'th')) {
    let em = 0;
    for (const ch of shownText(node).trim()) em += /[\u2e80-\u9fff\uff00-\uffef]/.test(ch) ? 1 : 0.55;
    if (em <= CELL_NOWRAP_EM) node.properties = { ...node.properties, className: [...(node.properties?.className || []), 'cell-nowrap'] };
    return;
  }
  for (const k of node.children || []) markCells(k);
}
const rehypeTableCells = () => (tree: any) => markCells(tree);

// The physics / siunitx commands models use most (KaTeX has neither package;
// \ket, \bra, \braket are built in).
const KATEX_MACROS = {
  '\\dv': '\\frac{\\mathrm{d}#1}{\\mathrm{d}#2}',
  '\\pdv': '\\frac{\\partial #1}{\\partial #2}',
  '\\abs': '\\left|#1\\right|',
  '\\norm': '\\left\\|#1\\right\\|',
  '\\expval': '\\left\\langle #1\\right\\rangle',
  '\\order': '\\mathcal{O}\\left(#1\\right)',
  '\\Tr': '\\operatorname{Tr}',
  '\\tr': '\\operatorname{tr}',
  '\\SI': '#1\\,\\mathrm{#2}',
  '\\si': '\\mathrm{#1}',
  '\\qty': '', // \qty(x) → (x), without the growing brackets
};
export const KATEX_OPTIONS = { strict: 'ignore', throwOnError: false, errorColor: '#c4554d', macros: KATEX_MACROS } as const;
// Models write line breaks in table cells (and lists) as <br>. Raw HTML is never
// rendered, so it showed as the literal tag: exactly <br>, <br/>, <br /> become a
// Markdown line break; any other HTML stays text. Code (inline or block) is untouched.
const BR_RE = /^<br\s*\/?>$/i;
function brTags(node: any) {
  if (!Array.isArray(node.children)) return;
  for (let i = 0; i < node.children.length; i++) {
    const c = node.children[i];
    if (c.type === 'html' && BR_RE.test(String(c.value).trim())) node.children[i] = { type: 'break', position: c.position };
    else brTags(c);
  }
}
export const remarkBrTags = () => (tree: any) => brTags(tree);

// A few inline HTML tags models use, when opened and closed in the same
// paragraph: x<sup>2</sup>, H<sub>2</sub>O, <kbd>Ctrl</kbd>, <u>…</u>, <mark>.
// Anything else stays text; HTML comments are dropped.
const INLINE_TAGS = new Set(['sup', 'sub', 'kbd', 'u', 'ins', 'mark', 'small', 'b', 'strong', 'i', 'em', 's', 'del']);
const TAG_NAME: Record<string, string> = { b: 'strong', i: 'em', s: 'del' };
function htmlTags(node: any) {
  const kids = node.children;
  if (!Array.isArray(kids)) return;
  for (let i = 0; i < kids.length; i++) {
    const c = kids[i];
    if (c.type === 'html' && /^<!--[\s\S]*-->$/.test(String(c.value).trim())) { kids.splice(i--, 1); continue; }
    const open = c.type === 'html' ? /^<([a-z]+)>$/i.exec(String(c.value).trim()) : null;
    const tag = open?.[1].toLowerCase();
    if (!tag || !INLINE_TAGS.has(tag)) { htmlTags(c); continue; }
    const end = kids.findIndex((k: any, j: number) => j > i && k.type === 'html' && String(k.value).trim().toLowerCase() === `</${tag}>`);
    if (end < 0) continue;
    const inner = kids.slice(i + 1, end);
    const name = TAG_NAME[tag] ?? tag;
    kids.splice(i, end - i + 1, { type: 'inlineTag', data: { hName: name }, children: inner });
    htmlTags(kids[i]);
  }
}
const remarkHtmlTags = () => (tree: any) => htmlTags(tree);

// GitHub alerts: "> [!NOTE]" (Gemini, Antigravity) starts a box with a title
// instead of showing the marker. Styles: .md-alert in styles.css.
const ALERTS: Record<string, string> = { NOTE: '说明', TIP: '提示', IMPORTANT: '重要', WARNING: '警告', CAUTION: '注意' };
function alerts(node: any) {
  for (const c of node.children || []) {
    if (c.type === 'blockquote') {
      const p = c.children?.[0], t = p?.type === 'paragraph' ? p.children?.[0] : null;
      const m = t?.type === 'text' ? /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(\n|$)/i.exec(t.value) : null;
      if (m) {
        const kind = m[1].toUpperCase();
        t.value = t.value.slice(m[0].length);
        if (!t.value) p.children.shift();
        if (p.children[0]?.type === 'break') p.children.shift();
        if (!p.children.length) c.children.shift();
        c.data = { hProperties: { className: ['md-alert', `md-alert-${kind.toLowerCase()}`] } };
        c.children.unshift({ type: 'paragraph', data: { hProperties: { className: ['md-alert-title'] } }, children: [{ type: 'text', value: ALERTS[kind] }] });
      }
    }
    alerts(c);
  }
}
const remarkAlerts = () => (tree: any) => alerts(tree);

// A bare link runs on into the CJK text after it ("见https://a.com/x，然后"):
// GFM stops only at spaces. It ends at the first CJK character or full-width
// punctuation; the rest goes back to text.
const CJK_STOP = /[\u3000-\u303f\u3400-\u9fff\uff00-\uffef\u2018-\u201f]/;
function cjkLinks(node: any) {
  const kids = node.children;
  if (!Array.isArray(kids)) return;
  for (let i = 0; i < kids.length; i++) {
    const c = kids[i];
    const t = c.type === 'link' && c.children?.length === 1 && c.children[0].type === 'text' ? c.children[0].value : null;
    const literal = t != null && (c.url === t || c.url === 'http://' + t || c.url === 'mailto:' + t);
    const cut = literal ? t.search(CJK_STOP) : -1;
    if (cut > 0) {
      const head = t.slice(0, cut);
      c.url = c.url.slice(0, c.url.length - t.length) + head;
      c.children[0].value = head;
      kids.splice(i + 1, 0, { type: 'text', value: t.slice(cut) });
    } else cjkLinks(c);
  }
}
const remarkCjkLinks = () => (tree: any) => cjkLinks(tree);

// Links to files and editors (file:///…#L10, vscode://…, F:\a.ts) are kept for
// SafeLink to copy; react-markdown would empty them.
export const mdUrlTransform = (url: string) => (/^(file:|vscode:|[A-Za-z]:(\\|%5C|\/))/i.test(url) ? url : defaultUrlTransform(url));

// CJK emphasis: CommonMark does not open "**" between a letter and punctuation,
// so 用**"雕琢式修辞"**（… showed its asterisks (Gemini writes this a lot).
// remark-cjk-friendly relaxes the flanking rule next to CJK characters only.
// Single tildes stay text: "1~2小时" / "20~30度" are ranges, not strikethrough (~~x~~ still is).
export const MD_REMARK: any[] = [[remarkGfm, { singleTilde: false }], remarkCjkFriendly, remarkMath, remarkBrTags, remarkHtmlTags, remarkAlerts, remarkCjkLinks];
const KATEX: any = [rehypeKatex, KATEX_OPTIONS];
export const MD_REHYPE: any[] = [KATEX, rehypeMathPunct, rehypeCodeBreak, rehypeTableCells, [rehypeHighlight, { detect: false, ignoreMissing: true }]];
