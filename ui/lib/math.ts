// Rewrites the TeX delimiters models write into what remark-math reads:
//   \( … \)                          → $…$
//   \[ … \], bare \begin{equation}…  → display block ($$ on lines of their own)
//   $$ … $$ alone on its line(s)     → display block (remark-math reads a
//                                      one-line $$x$$ as inline math)
// and escapes a `$` that cannot be inline math (prices, "$ eq", $HOME), by
// pandoc's rule (the opener is not followed by a space, the closer is not
// preceded by a space nor followed by a digit unless it closes TeX, both in one paragraph), plus:
// no `$` in between, and "$5 " / "$0.16," never opens unless what it would
// enclose is TeX ("$(3$–$9)\times10^{-4}$") or plain arithmetic ("$0, 1, 2$").
// Fenced code and inline code spans are left as they are. Also, for what
// Gemini and GPT write: in a table row a `|` inside a formula or a code span
// would split the cell (→ \vert, \|); a nested list indented less than its
// parent's text ("1. a" then "  - b") is indented to it.

export const DISPLAY_ENVS = new Set(['equation', 'equation*', 'align', 'align*', 'gather', 'gather*', 'alignat', 'alignat*', 'multline', 'multline*', 'flalign', 'flalign*', 'split', 'eqnarray', 'eqnarray*']);
const FENCE = /^\s*(`{3,}|~{3,})/;
// "$5", "$0.16," "$1,200k": an amount, not the start of a formula ($5$ still is one).
// The digits must not stop inside a number: "$5.3\,T$" is a formula, not "$5." + text.
// CJK text right after it too: "每月$20的订阅，以及$x$".
export const MONEY = /^\$\d+(?:[.,]\d+)*[kKmMbB]?(?![.,]?\d)(?=[\s,.;:!?)\]，。；：！？）、\u3400-\u9fff]|$)/;
// What a price never encloses: a TeX command, sub/superscript or brace, and no CJK text.
// (Tested as two linear checks: the one-regex form, /^[^CJK]*[\\^_{][^CJK]*$/, was quadratic.)
const CJK = /[\u3000-\u9fff\uff00-\uffef]/;
const TEX_ONLY = { test: (b: string) => !CJK.test(b) && /[\\^_{]/.test(b) };
// Nor plain arithmetic: numbers, operators and one-letter symbols, no word of
// two letters and no CJK ("$0, 1, 2$", "$1.239 + 1.239 = 2.478 < 2.844$", "$1 - p$").
// (Three linear checks: the one-regex form, with a digit somewhere between two runs of the
// same class, was quadratic.)
const PLAIN_CHARS = /^[\d\sA-Za-z.,;:!'+\-\u2212\u2013*/=<>\u2264\u2265\u2248\u2260\u00b1\u00d7\u00b7\u00f7()[\]|]*$/;
const PLAIN_MATH = { test: (b: string) => !/[A-Za-z]{2}/.test(b) && /\d/.test(b) && PLAIN_CHARS.test(b) };
const isFormula = (body: string) => TEX_ONLY.test(body) || PLAIN_MATH.test(body);
const CODE_SPAN = /(`+)[\s\S]*?[^`]\1(?!`)/g;

export function normalizeMath(md: string): string {
  md = fixRules(fixLists(md));
  if (!/[$]|\\[([]|\\begin\{/.test(md) && !TABLE_CODE.test(md)) return md;
  const lines = md.split('\n');
  const out: string[] = [];
  let prose: string[] = [];
  let fence: string | null = null;
  const flush = () => { if (prose.length) out.push(fixProse(prose.join('\n'))); prose = []; };
  for (const line of lines) {
    const f = FENCE.exec(line)?.[1];
    if (fence) {
      out.push(line);
      if (f && f[0] === fence[0] && f.length >= fence.length && !line.trim().slice(f.length).trim()) fence = null;
    } else if (f) {
      flush();
      out.push(line);
      fence = f;
    } else prose.push(line);
  }
  flush();
  return out.join('\n');
}

const TABLE_ROW = /^[ \t]*\|/;
const TABLE_CODE = /^[ \t]*\|.*`[^`\n]*\|/m;
const inTableRow = (s: string, at: number) => TABLE_ROW.test(s.slice(s.lastIndexOf('\n', at - 1) + 1, at + 1));

// Prose with inline code spans kept verbatim (a `|` in one in a table row is
// escaped: GFM splits the cell there even inside code, "`ls | grep x`").
function fixProse(s: string): string {
  let res = '', last = 0;
  for (const m of s.matchAll(CODE_SPAN)) {
    const code = inTableRow(s, m.index!) ? m[0].replace(/(?<!\\)\|/g, '\\|') : m[0];
    res += fixText(s.slice(last, m.index), inTableRow(s, last)) + code;
    last = m.index! + m[0].length;
  }
  return res + fixText(s.slice(last), inTableRow(s, last));
}

// "text" then "---" on the next line is a setext heading in CommonMark, but
// models mean a rule: the paragraph turned into a big heading. A blank line
// goes in between (not in fenced code, not under a table row).
function fixRules(md: string): string {
  if (!/\n {0,3}-{3,}[ \t]*(\n|$)/.test(md)) return md;
  const lines = md.split('\n');
  let fence: string | null = null;
  for (let n = 1; n < lines.length; n++) {
    const f = FENCE.exec(lines[n - 1])?.[1];
    if (fence) { if (f && f[0] === fence[0]) fence = null; continue; }
    if (f) { fence = f; continue; }
    if (/^ {0,3}-{3,}[ \t]*$/.test(lines[n]) && lines[n - 1].trim() && !TABLE_ROW.test(lines[n - 1])) { lines.splice(n, 0, ''); n++; }
  }
  return lines.join('\n');
}

// Nested lists indented less than the parent item's text: "1. one" then
// "  - sub" (2 spaces; the text starts at 3) is not nested in CommonMark and
// broke the list in three. Such an item, and the lines under it, move right to
// the parent's text. Fenced code is left alone.
const LIST_ITEM = /^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+)\S/;
function fixLists(md: string): string {
  if (!/^[ \t]{1,8}([-*+]|\d{1,9}[.)])[ \t]/m.test(md)) return md;
  const lines = md.split('\n');
  const stack: { at: number; text: number }[] = []; // open items: marker column, text column (after shifting)
  let shiftFrom = -1, shift = 0; // lines indented at least shiftFrom move by shift
  let fence: string | null = null;
  for (let n = 0; n < lines.length; n++) {
    let line = lines[n];
    const f = FENCE.exec(line)?.[1];
    if (fence) { if (f && f[0] === fence[0]) fence = null; if (shift) lines[n] = ' '.repeat(shift) + line; continue; }
    if (!line.trim()) continue;
    const ind = /^[ \t]*/.exec(line)![0].length;
    if (shift && ind < shiftFrom) { shift = 0; shiftFrom = -1; }
    if (shift) line = lines[n] = ' '.repeat(shift) + line;
    if (f) { fence = f; continue; }
    const m = LIST_ITEM.exec(line);
    const col = /^[ \t]*/.exec(line)![0].length;
    while (stack.length && stack[stack.length - 1].at >= col) stack.pop();
    if (!m) {
      if (!stack.length || col < stack[stack.length - 1].at) stack.length = 0;
      continue;
    }
    const top = stack[stack.length - 1];
    if (top && col > top.at && col < top.text) {
      const d = top.text - col;
      lines[n] = ' '.repeat(d) + line;
      shift += d; shiftFrom = ind;
      stack.push({ at: top.text, text: top.text + m[2].length + m[3].length });
    } else stack.push({ at: col, text: col + m[2].length + m[3].length });
  }
  return lines.join('\n');
}

// Index of `close` after `from` that is not escaped, or -1. Stops at a blank line.
function findClose(s: string, from: number, close: string, paragraph = true): number {
  for (let j = from; j < s.length; j++) {
    if (s[j] === '\\' && !s.startsWith(close, j)) { j++; continue; }
    if (paragraph && s[j] === '\n' && /^\n[ \t]*\n/.test(s.slice(j, j + 40))) return -1;
    if (s.startsWith(close, j)) return j;
  }
  return -1;
}

// Escaped brackets around a number list or one identifier.
const LITERAL_BRACKET = /^(?:\s*\d+(?:\s*[,\-–]\s*\d+)*\s*|[A-Za-z_]{3,}\d*)$/;

// rowAtStart: the line s starts in (s may start after a code span) is a table row.
function fixText(s: string, rowAtStart = false): string {
  let out = '';
  const inRow = (at: number) => { const ls = s.lastIndexOf('\n', at - 1) + 1; return ls === 0 ? rowAtStart : TABLE_ROW.test(s.slice(ls, at + 1)); };
  // Inline formula body: "\$" would end it early in remark-math ("$\$5 + x$"),
  // KaTeX draws \char36 as the same "$"; in a table row a bare "|" would split
  // the cell ("$|x|$"), \vert is the same bar.
  const inlineTex = (tex: string, at: number) => {
    tex = tex.replace(/\\\$/g, '\\char36 ');
    return inRow(at) ? tex.replace(/(?<!\\)\|/g, '\\vert ') : tex;
  };
  // Indentation of the current output line if only whitespace precedes the
  // cursor there (a display block can start), else null.
  const lineIndent = () => {
    const tail = out.slice(out.lastIndexOf('\n') + 1);
    return /^[ \t]*$/.test(tail) ? tail : null;
  };
  // A display block: `$$` fences on lines of their own at the line's indent;
  // anything after it on the same line moves to a new line.
  // Text before it on the line: the block goes on the next line, indented to
  // the text of the list item (or inside the quote) the line belongs to;
  // "- Formula \[x^2\]" at column 0 ended the list.
  const display = (inner: string, rest: string) => {
    let ind = lineIndent();
    if (ind == null) {
      const m = /^([ \t]*(?:>[ \t]?)*)([ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+)?/.exec(out.slice(out.lastIndexOf('\n') + 1))!;
      ind = m[1] + ' '.repeat(m[2]?.length ?? 0);
      out += '\n' + ind;
    }
    const body = inner.trim().split('\n').map((l) => ind + l.trim()).join('\n');
    out += `$$\n${body}\n${ind}$$` + (/^[ \t]*(\n|$)/.test(rest) ? '' : '\n' + ind);
  };
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === '\\') {
      const n = s[i + 1];
      if (n === '(') {
        const j = findClose(s, i + 2, '\\)');
        if (j >= 0) { out += '$' + inlineTex(s.slice(i + 2, j).trim(), i) + '$'; i = j + 2; continue; }
      } else if (n === '[') {
        const j = findClose(s, i + 2, '\\]', false);
        // "\[1\]", "Array \[index\]": escaped brackets (Gemini), not a formula.
        if (j >= 0 && LITERAL_BRACKET.test(s.slice(i + 2, j))) { out += '[' + s.slice(i + 2, j) + ']'; i = j + 2; continue; }
        if (j >= 0) { display(s.slice(i + 2, j), s.slice(j + 2)); i = j + 2; continue; }
      } else if (s.startsWith('\\begin{', i)) {
        const env = /^\\begin\{([a-zA-Z]+\*?)\}/.exec(s.slice(i, i + 30))?.[1];
        const end = env && DISPLAY_ENVS.has(env) && lineIndent() != null ? s.indexOf(`\\end{${env}}`, i) : -1;
        if (end >= 0) {
          const stop = end + `\\end{${env}}`.length;
          display(s.slice(i, stop), s.slice(stop));
          i = stop;
          continue;
        }
      }
      out += s.slice(i, i + 2); // any other escape (\$ included) stays as it is
      i += 2;
      continue;
    }
    if (c === '$') {
      if (s[i + 1] === '$') {
        const j = findClose(s, i + 2, '$$', false);
        if (j < 0) { out += '\\$\\$'; i += 2; continue; }
        const rest = s.slice(j + 2);
        if (lineIndent() != null && /^[ \t]*(\n|$)/.test(rest)) display(s.slice(i + 2, j), rest);
        else out += s.slice(i, j + 2); // inside a sentence: inline
        i = j + 2;
        continue;
      }
      let j = /\S/.test(s[i + 1] || '') ? findInlineClose(s, i + 1) : -1;
      if (j >= 0 && MONEY.test(s.slice(i, i + 24)) && !isFormula(s.slice(i + 1, j))) j = -1;
      if (j < 0) { out += '\\$'; i++; continue; }
      out += '$' + inlineTex(s.slice(i + 1, j), i) + '$';
      i = j + 1;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

function findInlineClose(s: string, from: number): number {
  for (let j = from; j < s.length; j++) {
    const c = s[j];
    if (c === '\\') { j++; continue; }
    if (c === '\n' && /^\n[ \t]*\n/.test(s.slice(j, j + 40))) return -1;
    if (c !== '$') continue;
    // `$$`, or a `$` that cannot close: not math (remark-math would close
    // at that `$` anyway).
    // A digit after the closer ("$5 to $10") is fine when what it closes is TeX ("$\mu$2.3").
    if (s[j + 1] === '$' || /\s/.test(s[j - 1]) || (/\d/.test(s[j + 1] || '') && !TEX_ONLY.test(s.slice(from, j)))) return -1;
    return j;
  }
  return -1;
}
