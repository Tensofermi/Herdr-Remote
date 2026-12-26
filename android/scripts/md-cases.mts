// Markdown cases from Gemini / Codex / GPT output (CJK ranges, links, prices, \[ in lists,
// pipes in table cells, mhchem, HTML tags, alerts, nested lists): the chat pipeline must render them.
//   cd android/scripts && node --experimental-strip-types md-cases.mts
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import Markdown from 'react-markdown';
import { MD_REMARK, MD_REHYPE, mdUrlTransform } from '../../ui/lib/mdconfig.ts';
import { normalizeMath } from '../../ui/lib/math.ts';
const r = (src: string) => renderToStaticMarkup(createElement(Markdown, { remarkPlugins: MD_REMARK, rehypePlugins: MD_REHYPE, urlTransform: mdUrlTransform }, normalizeMath(src)));
const strip = (h: string) => h.replace(/<span class="katex-mathml">[\s\S]*?<\/span>(?=<span class="katex-html")/g, '').replace(/<span class="katex-html"[\s\S]*?<\/span><\/span><\/span>/g, '[K]');
const cases: [string, string, (h: string) => boolean][] = [
  ['tilde', '大约1~2小时，温度20~30度，~~删~~', (h) => !/<del>2小时/.test(h) && /<del>删<\/del>/.test(h)],
  ['autolink', '见https://a.com/x，然后（参见 https://a.com/a）然后', (h) => /href="https:\/\/a.com\/x">https:\/\/a.com\/x<\/a>，然后/.test(h) && /href="https:\/\/a.com\/a">/.test(h)],
  ['money cjk', '每月$20的订阅，以及$x$变量', (h) => /\$20的订阅/.test(h) && (h.match(/class="katex"/g) || []).length === 1],
  ['money en', 'costs $5 to $10 and $x^2$', (h) => (h.match(/class="katex"/g) || []).length === 1],
  ['list display', '- Formula \\[x^2\\] inline\n- Next', (h) => (h.match(/<li>/g) || []).length === 2 && /katex-display/.test(h)],
  ['olist display', '1. Step \\[x^2\\] done\n2. Next', (h) => (h.match(/<li>/g) || []).length === 2 && !/<\/ol>[\s\S]*<ol/.test(h)],
  ['table abs', '| a | b |\n|---|---|\n| $|x|$ | y |', (h) => (h.match(/<td/g) || []).length === 2 && /katex/.test(h)],
  ['table code', '| cmd | note |\n|---|---|\n| `ls | grep x` | y |', (h) => (h.match(/<td/g) || []).length === 2 && /<code>ls \| grep x<\/code>/.test(h)],
  ['mhchem', '$\\ce{H2O}$ and $\\pu{1.2 mol}$', (h) => !/katex-error/.test(h)],
  ['file link', '[foo.ts](file:///home/a/foo.ts#L10) [v](vscode://file/x) [w](F:\\p\\a.ts)', (h) => !/href=""/.test(h) && /file:\/\/\/home/.test(h)],
  ['html', 'x<sup>2</sup> H<sub>2</sub>O <kbd>Ctrl</kbd> <u>u</u> <!-- c --> <script>x</script>', (h) => /<sup>2<\/sup>/.test(h) && /<sub>2<\/sub>/.test(h) && /<kbd>Ctrl<\/kbd>/.test(h) && !/&lt;!--/.test(h) && /&lt;script&gt;/.test(h)],
  ['alert', '> [!NOTE]\n> 这是说明', (h) => /md-alert-note/.test(h) && /说明<\/p>/.test(h) && !/\[!NOTE\]/.test(h)],
  ['alert plain', '> quote [!NOTE] x', (h) => !/md-alert/.test(h)],
  ['physics', '$\\dv{f}{x}$, $\\pdv{f}{x}$, $\\qty(x)$, $\\abs{x}$, $\\ket{0}$', (h) => !/katex-error/.test(h)],
  ['escaped dollar', '$\\$5 + x$ and \\(\\$5\\)', (h) => !/katex-error/.test(h) && (h.match(/class="katex"/g) || []).length === 2],
  ['literal bracket', 'see \\[1\\] and Array \\[index\\] and \\[x^2\\]', (h) => /see \[1\]/.test(h) && /Array \[index\]/.test(h) && /katex-display/.test(h)],
  ['nested 2sp', '1. one\n  - sub\n  - sub2\n2. two', (h) => (h.match(/<ol/g) || []).length === 1 && /<li>one\s*<ul>/.test(h.replace(/\n/g, ''))],
  ['nested ok 4sp', '* a\n    * b\n* c', (h) => (h.match(/<ul>/g) || []).length === 2],
  ['nested ok 3sp', '1. a\n   - b\n2. c', (h) => (h.match(/<ol/g) || []).length === 1],
  ['code fence kept', '```\n1. a\n  - b\n$x|y$\n```', (h) => /1\. a\n  - b\n\$x\|y\$/.test(h)],
  ['cjk bold', '使用**"雕琢式修辞"**（频率）', (h) => /<strong>/.test(h)],
  ['br', '| a |\n|---|\n| x<br>y |', (h) => /x<br\/>/.test(h)],
  ['norm in table', '| a |\n|---|\n| $\\|v\\|$ |', (h) => !/katex-error/.test(h) && (h.match(/<td/g) || []).length === 1],
  ['quote display', '> text \\[x^2\\] more\n> next', (h) => (h.match(/<blockquote/g) || []).length === 1 && /katex-display/.test(h)],
  ['setext rule', '段落一\n---\n段落二', (h) => !/<h2>/.test(h) && /<hr\/>/.test(h)],
  ['heading kept', '## 标题\n正文', (h) => /<h2>标题<\/h2>/.test(h)],
  ['rule in fence', '```\na\n---\n```', (h) => /a\n---/.test(h)],
];
let fail = 0;
for (const [name, src, ok] of cases) {
  const h = r(src);
  const pass = ok(h);
  if (!pass) fail++;
  console.log(pass ? 'ok  ' : 'FAIL', name, pass ? '' : '\n     ' + strip(h).slice(0, 500));
}
console.log(fail ? `${fail} failed` : 'all ok');
process.exitCode = fail ? 1 : 0;
