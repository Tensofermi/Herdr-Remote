// Check formula layout, fonts, punctuation and TeX copying with the Android
// bundle's actual CSS. Fixed fixtures only, rendered in a local Chromium.
// npm run math-check -- [--dist dist] [--out path]
// CHROMIUM_PATH optionally selects an installed Chromium executable.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { build } from 'vite';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import { normalizeMath } from '../../ui/lib/math.ts';
import { MD_REMARK, MD_REHYPE } from '../../ui/lib/mdconfig.ts';
import './katex-guard.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(import.meta.url);
const arg = flag => {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const OUT = arg('--out') ? resolve(arg('--out')) : mkdtempSync(join(tmpdir(), 'herdr-math-check-'));
const WIDTHS = { portrait: 340, landscape: 756 };

// ---- canaries: formulas that broke before, and the shapes the answers use most
const CANARIES = [
  '只需考虑 $\\chi_1 \\neq \\chi_2$ 的构型，$a \\ne b$，$x \\notin A$，$a \\not\\equiv b$。',
  '一个电子对的波函数是 $\\Psi(\\mathbf r_1\\sigma_1,\\mathbf r_2\\sigma_2)$，其中 $\\mathbf r_{1,2}$ 是位置，$\\sigma_{1,2}$ 是自旋投影。质心坐标 $\\mathbf R=(\\mathbf r_1+\\mathbf r_2)/2$。',
  '$$\n\\cos k_x+\\cos k_y\\approx 2-\\tfrac{k^2}{2}\\ (\\mathrm{s}),\\qquad \\sin k_x\\approx k_x\\ (\\mathrm{p}),\\qquad \\cos k_x-\\cos k_y\\approx\\tfrac{k_y^2-k_x^2}{2}\\ (\\mathrm{d}).\n$$',
  '跃迁 $t_{x\\uparrow}=t_{y\\downarrow}=|t_1|$，$\\mathrm{d}\\Delta_s/\\mathrm{d}U=N(D_1-D_0)$，$T\\partial \\boldsymbol{s}/\\partial U$，$e^{-\\Delta\\tau K}$，$\\Delta_s^{\\dagger}$，$x^{2}_{i}$，$\\hat{H}$，$\\vec q=(\\pi,\\pi)$，$\\sqrt{\\langle m^2\\rangle}$，$E_{\\text{基态}}$。',
  '$$\n\\langle \\hat n_{i\\uparrow}\\hat n_{i\\downarrow}\\rangle = \\frac{1}{N}\\sum_{i=1}^{N} \\langle n_{i\\uparrow} n_{i\\downarrow}\\rangle,\\qquad Z=\\mathrm{Tr}\\,e^{-\\beta H}=\\int\\mathcal{D}[\\phi]\\,\\det\\left[1+B(\\beta,0)\\right]\n$$',
  '$$\n\\begin{aligned}\nE &= \\sum_{k\\sigma} \\epsilon_k n_{k\\sigma} + U\\sum_i n_{i\\uparrow}n_{i\\downarrow} \\\\\n&\\le \\left(\\frac{\\partial^2 F}{\\partial U^2}\\right)_{T} + \\binom{N}{2}\\overline{x}\n\\end{aligned}\n$$\n\n\\begin{align}\nH_0 &= -t\\sum_{\\langle ij\\rangle} c^\\dagger_i c_j \\\\\nH_1 &= \\frac{U}{2}\\sum_i n_i^2\n\\end{align}',
  '$$\nG(\\tau)=\\begin{pmatrix} \\frac{1}{1+e^{\\beta\\epsilon}} & \\Delta^{*} \\\\ \\Delta & 1-\\frac{1}{1+e^{\\beta\\epsilon}} \\end{pmatrix},\\quad \\underbrace{a+b}_{n}\n$$',
  '行内的高公式 $\\frac{\\partial^2 F}{\\partial U^2}$ 和 $\\left(\\sum_{i=1}^{N} x_i^2\\right)^{1/2}$ 放在一段会换行的长文字里，检查它们撑开行高而不压到上下行：自旋关联函数在反铁磁波矢处的峰值随系统尺寸增长，外推到热力学极限给出有限的序参量，这一段文字足够长以便在手机宽度下换成好几行。',
  '- 列表里的公式 $\\chi_{\\mathrm{AF}}(L)\\propto L^{2-\\eta}$\n- 第二项 $U_c/t\\approx 3.8$\n\n| $U/t$ | $\\chi_{\\mathrm{AF}}$ | $\\langle n_\\uparrow n_\\downarrow\\rangle$ |\n|---|---|---|\n| 4 | $1.23(4)$ | $0.12_{\\pm 0.01}$ |',
  '偏离 QMC 的 $D(n)$ 曲线 $(3$–$9)\\times10^{-4}$。之前在 U5/U6 上"平台 = QMC($n_S$)"的性质，在 $U=8$ 不成立。',
  '可以。只看 d 波符号结构时，$\\langle N\\rangle$ 不必严格等于 50，偏差远小于热涨落 $\\sigma_N \\approx 1$ 即可，实际可取 $|\\langle N\\rangle - 50| \\lesssim 0.3$。',
  '- **路径**：`/home/user/project/run55`\n- **定位**：这是第一轮，我估计每个 $x$ 的 $\\sigma_D$ 约为 $(1.5$–$2)\\times10^{-4}$，足以看出 L4 上那种 $(4$–$7)\\times10^{-4}$ 的偏差。',
  '$$\n\\mathcal{L}=\\sum_{\\langle ij\\rangle\\sigma}\\left(c^{\\dagger}_{i\\sigma}c_{j\\sigma}+\\mathrm{h.c.}\\right)+\\frac{U}{2}\\sum_i\\left(n_i-1\\right)^2-\\mu\\sum_i n_i+\\frac{1}{2}\\sum_{ij}V_{ij}n_in_j+\\lambda\\sum_{i}\\left(S_i^z\\right)^2+J\\sum_{\\langle ij\\rangle}\\mathbf S_i\\cdot\\mathbf S_j\n$$',
  // Formulas that start with a number are not prices (12-15): "$0, 1, 2$", "$1.239 + 1.239 = 2.478 < 2.844$"; "每月$20的" still is one.
  '（每个都取 $0, 1, 2$）。只加 $x, y$ 两个纯方向：$1.239 + 1.239 = 2.478 < 2.844$；$1 - p$ 的概率；每月$20的订阅，以及 $x$。',
];

// KaTeX classes that have no CSS rule by design (atom types, wrappers styled through other classes).
const ALLOW_UNSTYLED = new Set(['mord', 'mrel', 'mbin', 'mop', 'mopen', 'mclose', 'mpunct', 'minner', 'mtight', 'katex-html', 'nobreak', 'allowbreak', 'text', 'cjk_fallback']);

const render = (md) => renderToStaticMarkup(createElement('div', { className: 'prose-chat' }, createElement(ReactMarkdown, { remarkPlugins: MD_REMARK, rehypePlugins: MD_REHYPE }, normalizeMath(md))));

const CHECK = String.raw`(async () => {
  await document.fonts.ready;
  const styled = new Set();
  const collect = (rules) => { for (const r of rules) { if (r.selectorText) for (const m of r.selectorText.matchAll(/\.([\w-]+)/g)) styled.add(m[1]); if (r.cssRules) collect(r.cssRules); } };
  for (const sh of document.styleSheets) { try { collect(sh.cssRules); } catch {} }
  const ALLOW = new Set(${JSON.stringify([...ALLOW_UNSTYLED])});
  const texOf = (el) => ((el.closest('.katex') || el.querySelector('.katex'))?.querySelector('annotation[encoding="application/x-tex"]')?.textContent || el.closest('.katex-error')?.textContent || '').slice(0, 160);
  const em = (el) => parseFloat(getComputedStyle(el).fontSize);
  const glyphs = (root) => { const out = []; const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT); let n; while ((n = w.nextNode())) { if (n.textContent.trim() && !n.parentElement.closest('.katex-mathml')) out.push(n.parentElement); } return out; };
  const problems = [];
  // Faces load on first use: one that failed is a problem; Main and Math are used by every page.
  const fonts = {};
  for (const f of document.fonts) if (/^"?KaTeX_/.test(f.family)) { const k = f.family.replace(/"/g, '') + ' ' + f.weight + ' ' + f.style; fonts[k] = f.status; }
  for (const [face, st] of Object.entries(fonts)) if (st === 'error') problems.push({ i: -1, kind: 'font', tex: face, detail: 'failed to load' });
  for (const fam of ['KaTeX_Main', 'KaTeX_Math']) if (!Object.entries(fonts).some(([k, st]) => k.startsWith(fam + ' ') && st === 'loaded')) problems.push({ i: -1, kind: 'font', tex: fam, detail: 'not loaded' });
  for (const sec of document.querySelectorAll('section.sample')) {
    const i = Number(sec.dataset.i);
    const add = (kind, el, detail) => { if (problems.filter((p) => p.i === i && p.kind === kind).length < 5) problems.push({ i, kind, tex: texOf(el), detail }); };
    for (const el of sec.querySelectorAll('.katex-error')) add('error', el, el.getAttribute('title') || '');
    const un = new Set();
    for (const el of sec.querySelectorAll('.katex-html, .katex-html *')) for (const c of el.classList) if (!styled.has(c) && !ALLOW.has(c)) un.add(c);
    if (un.size) add('unstyled', sec.querySelector('.katex') || sec, [...un].join(' '));
    for (const ss of sec.querySelectorAll('.katex-html .msupsub')) {
      const base = ss.previousElementSibling;
      if (!base) continue;
      const bg = glyphs(base).filter((g) => !g.closest('.accent-body')), sg = glyphs(ss);
      if (!bg.length || !sg.length) continue;
      const bgl = bg[bg.length - 1]; // the glyph the script attaches to
      const b = bgl.getBoundingClientRect(), s = sg[0].getBoundingClientRect();
      const e = em(bgl);
      const shift = Math.abs((s.top + s.bottom) / 2 - (b.top + b.bottom) / 2) / e;
      const ratio = em(sg[0]) / e;
      // Scriptscript (0.5 of the formula) does not shrink further: N_s inside a superscript.
      const smallest = e / em(ss.closest('.katex')) < 0.55;
      if (shift < 0.05 || (ratio > 0.9 && !smallest)) add('script', ss, 'shift ' + shift.toFixed(2) + 'em, size ' + ratio.toFixed(2));
    }
    for (const r of sec.querySelectorAll('.katex-html .rlap, .katex-html .llap, .katex-html .clap')) {
      const w = r.getBoundingClientRect().width;
      if (w > 0.05 * em(r)) add('not', r, 'overlay width ' + (w / em(r)).toFixed(2) + 'em');
    }
    for (const f of sec.querySelectorAll('.katex-html .mfrac')) {
      const line = f.querySelector('.frac-line');
      if (!line) continue; // \binom, \atop: no line
      const l = line.getBoundingClientRect();
      const g = glyphs(f).map((x) => x.getBoundingClientRect());
      const above = g.some((x) => (x.top + x.bottom) / 2 < l.top), below = g.some((x) => (x.top + x.bottom) / 2 > l.bottom);
      if (!(l.height > 0 && l.width > 0 && above && below)) add('frac', f, 'line ' + l.width.toFixed(0) + 'x' + l.height.toFixed(1) + 'px, above ' + above + ', below ' + below);
    }
    for (const k of sec.querySelectorAll('.katex')) {
      const t = k.nextSibling;
      if (k.closest('.katex-display') || t?.nodeType !== 3 || !/^[。，、；：！？）」』”’,.;:!?)]/.test(t.textContent)) continue;
      const r = document.createRange();
      r.setStart(t, 0); r.setEnd(t, 1);
      const rects = k.getClientRects(), last = rects[rects.length - 1], p = r.getBoundingClientRect();
      if (last && p.top >= last.bottom - 2) add('orphan', k, JSON.stringify(t.textContent[0]) + ' alone on the next line');
    }
    for (const st of sec.querySelectorAll('strong')) {
      const t = st.firstChild;
      // A label: first in its paragraph or list item, a colon right after it, not in a table.
      const before = st.previousSibling, after = st.nextSibling;
      if (st.childNodes.length !== 1 || t.nodeType !== 3 || t.length > 8 || st.closest('td, th')) continue;
      if ((before && !(before.nodeType === 3 && !before.textContent.trim())) || !(after?.nodeType === 3 && /^[：:]/.test(after.textContent))) continue;
      const top = (i) => { const r = document.createRange(); r.setStart(t, i); r.setEnd(t, i + 1); return r.getBoundingClientRect(); };
      for (let i = 1; i < t.length; i++) if (top(i).top > top(i - 1).bottom - 2) { add('label', sec, t.textContent + ' split'); break; }
    }
    const w = document.createTreeWalker(sec, NodeFilter.SHOW_TEXT);
    for (let n; (n = w.nextNode());) {
      if (n.parentElement.closest('.katex, .katex-error, code, pre')) continue;
      const m = /\$[^$\s]*\\[a-zA-Z]+|\\(?:times|frac|cdot|mathrm|langle|rangle|approx|sigma|Delta)\b/.exec(n.textContent);
      if (m) add('leftover', sec, n.textContent.slice(Math.max(0, m.index - 20), m.index + 40));
    }
    for (const d of sec.querySelectorAll('.katex-display')) {
      // Glyph boxes beyond the formula box are cut by overflow-y: hidden (scrollHeight
      // alone is no measure: KaTeX's invisible struts overflow it by a few px).
      const box = d.getBoundingClientRect();
      const cs = getComputedStyle(d);
      const top = box.top + parseFloat(cs.borderTopWidth), bottom = top + d.clientHeight;
      let cut = 0;
      for (const g of glyphs(d)) { const r = g.getBoundingClientRect(); const ink = 0.25 * em(g); cut = Math.max(cut, top - (r.top + ink), (r.bottom - ink) - bottom); }
      if (cut > 1) add('clipped', d, 'glyph cut ' + cut.toFixed(1) + 'px');
    }
  }
  return { fonts, problems };
})()`;

mkdirSync(OUT, { recursive: true });
const dist = arg('--dist') ? resolve(arg('--dist')) : mkdtempSync(join(OUT, 'build-'));
if (!arg('--dist')) await build({ root, logLevel: 'warn', build: { outDir: dist, emptyOutDir: false } });

const index = readFileSync(join(dist, 'index.html'), 'utf8');
const css = [...index.matchAll(/<link[^>]+rel="stylesheet"[^>]*href="([^"]+)"/g)].map(m => m[1]);
if (!css.length) throw new Error('No stylesheet in ' + dist);
const samples = CANARIES.map((md, n) => ({ label: 'canary ' + (n + 1), md }));
const html = `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
${css.map(h => `<link rel="stylesheet" href="${h}">`).join('')}
<style>
body {height:auto; overflow:auto; padding:12px}
section.sample {margin-bottom:18px; padding-bottom:6px; border-bottom:1px dashed #ccc}
.label {font:11px monospace; color:#999}
</style></head><body>
${samples.map((s, i) => `<section class="sample" data-i="${i}" id="s${i}"><div class="label">${s.label}</div>${render(s.md)}</section>`).join('\n')}
</body></html>`;

// Select canary 1 (prose with inline formulas) and copy: the clipboard text must carry the TeX.
const COPY = String.raw`(() => {
  const p = document.querySelector('#s0 .prose-chat p');
  const sel = getSelection(); sel.removeAllRanges();
  const r = document.createRange(); r.selectNodeContents(p); sel.addRange(r);
  const dt = new DataTransfer();
  p.dispatchEvent(new ClipboardEvent('copy', { clipboardData: dt, bubbles: true, cancelable: true }));
  sel.removeAllRanges();
  return dt.getData('text/plain');
})()`;
const COPY_WANT = '$\\chi_1 \\neq \\chi_2$';

const results = {};
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
  headless: true,
  args: ['--disable-background-networking', '--disable-component-update'],
});
try {
  const page = await browser.newPage({ isMobile: true, hasTouch: true, locale: 'zh-CN', serviceWorkers: 'block' });
  // Serve fixtures and the bundle's assets directly, with no listener or network.
  const origin = 'https://herdr-check.invalid';
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html });
    if (!/^\/assets\/[\w.-]+\.(css|woff2?|ttf)$/.test(url.pathname)) return route.abort();
    return route.fulfill({ path: join(dist, url.pathname) });
  });
  await page.goto(origin);
  await page.addScriptTag({ path: require.resolve('katex/contrib/copy-tex') });
  for (const [name, width] of Object.entries(WIDTHS)) {
    await page.setViewportSize({ width: width + 24, height: 900 });
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    results[name] = await page.evaluate(CHECK);
    const copied = await page.evaluate(COPY);
    if (!copied.includes(COPY_WANT)) {
      results[name].problems.push({ i: 0, kind: 'copy', tex: copied.slice(0, 160), detail: 'copied text lacks ' + COPY_WANT });
    }
    for (let i = 0; i < samples.length; i++) {
      await page.locator('#s' + i).screenshot({ path: join(OUT, `${name}-canary${i + 1}.png`) });
    }
  }
} finally {
  await browser.close();
}

// ---- report
let failed = 0;
const lines = [];
for (const [name, r] of Object.entries(results)) {
  const counts = {};
  for (const p of r.problems) counts[p.kind] = (counts[p.kind] || 0) + 1;
  failed += r.problems.length;
  lines.push(`${name} (${WIDTHS[name]}px): ${r.problems.length ? Object.entries(counts).map(([k, n]) => `${k} ${n}`).join(', ') : 'OK'}`);
  for (const p of r.problems.slice(0, 12)) lines.push(`  [${p.kind}] ${p.i >= 0 ? samples[p.i].label : ''} ${p.detail}\n      ${p.tex}`);
}
writeFileSync(join(OUT, 'report.json'), JSON.stringify({ at: new Date().toISOString(), dist, samples: samples.map((s) => s.label), results }, null, 2));
console.log(`math-check: ${samples.length} fixtures, Chromium ${browser.version()}`);
console.log(lines.join('\n'));
console.log(`${failed ? 'FAIL' : 'PASS'} · screenshots + report.json in ${OUT}`);
process.exitCode = failed ? 1 : 0;
