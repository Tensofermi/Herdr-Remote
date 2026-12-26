// KaTeX markup, CSS, mhchem and copy-tex must come from one installation.
// Resolve from both importers without spawning npm or relying on its shell.
import { createRequire } from 'node:module';
import { realpathSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const app = createRequire(import.meta.url);
const renderer = createRequire(app.resolve('rehype-katex'));
const katex = realpathSync(app.resolve('katex'));
const rendered = realpathSync(renderer.resolve('katex'));
if (katex !== rendered) {
  throw new Error(`KaTeX resolves to different packages in the app (${katex}) and rehype-katex (${rendered}). Check overrides.katex and reinstall dependencies.`);
}
const css = realpathSync(app.resolve('katex/dist/katex.min.css'));
const pkg = JSON.parse(readFileSync(join(dirname(css), '..', 'package.json'), 'utf8'));
console.log(`katex-guard: one KaTeX (${pkg.version})`);
