// npm run icons — build launcher assets from the same mark used by the login screen.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const cli = join(root, 'node_modules/@tauri-apps/cli/tauri.js');
const desktop = join(root, 'desktop/src-tauri/icons');
const android = join(root, 'android/src-tauri');
const res = join(android, 'gen/android/app/src/main/res');
const svg = readFileSync(join(root, 'desktop/src/mark.svg'), 'utf8');
const tile = svg.match(/<rect id="tile"[^>]*\/>/)?.[0];
const background = tile?.match(/fill="(#[0-9a-f]{6})"/i)?.[1];
const symbol = svg.match(/<g id="symbol"[^>]*>([\s\S]*?)<\/g>/)?.[1];
const paths = Array.from(symbol?.matchAll(/ d="([^"]+)"/g) ?? [], m => m[1]);
if (!background || paths.length !== 7) throw new Error('Expected a solid tile and seven paths in mark.svg');

const tempRoot = resolve(tmpdir());
const temp = mkdtempSync(join(tempRoot, 'herdr-icons-'));
function render(name, source, sizes = []) {
  const file = join(temp, name + '.svg');
  const out = join(temp, name);
  writeFileSync(file, source);
  execFileSync(process.execPath, [cli, 'icon', file, '-o', out,
    ...sizes.flatMap(n => ['-p', String(n)])], { cwd: root });
  return size => join(out, typeof size === 'number' ? size + 'x' + size + '.png' : size);
}

const xmlns = 'xmlns:android="http://schemas.android.com/apk/res/android"';
function vector(name, viewport, dp) {
  const shift = (viewport - 1024) / 2;
  writeFileSync(join(res, 'drawable', name + '.xml'), `<?xml version="1.0" encoding="utf-8"?>
<vector ${xmlns}
    android:width="${dp}dp" android:height="${dp}dp"
    android:viewportWidth="${viewport}" android:viewportHeight="${viewport}">
  <group android:translateX="${shift}" android:translateY="${shift}">
${paths.map(d => '    <path android:fillColor="#FFFFFFFF" android:fillType="evenOdd" android:pathData="' + d + '"/>').join('\n')}
  </group>
</vector>
`);
}
function adaptive(api) {
  const dir = join(res, 'mipmap-anydpi-v' + api);
  mkdirSync(dir, { recursive: true });
  const mono = api >= 33 ? '    <monochrome android:drawable="@drawable/ic_launcher_monochrome"/>\n' : '';
  for (const name of ['ic_launcher', 'ic_launcher_round']) {
    writeFileSync(join(dir, name + '.xml'), `<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon ${xmlns}>
    <background android:drawable="@drawable/ic_launcher_background"/>
    <foreground android:drawable="@mipmap/ic_launcher_foreground"/>
${mono}</adaptive-icon>
`);
  }
}

try {
  const normal = render('desktop', svg);
  const mac = render('mac', svg.replace('0 0 1024 1024', '-124 -124 1272 1272'));
  copyFileSync(normal('icon.ico'), join(desktop, 'icon.ico'));
  copyFileSync(normal('icon.png'), join(desktop, 'icon.png'));
  copyFileSync(mac('icon.icns'), join(desktop, 'icon.icns'));
  copyFileSync(normal('icon.png'), join(android, 'icons/icon.png'));

  const density = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 };
  const sizes = Object.values(density).map(d => d * 48);
  const launcher = render('launcher', svg, sizes);
  const round = render('round', svg.replace('rx="230"', 'rx="512"'), sizes);
  // Leave room for OEM masks. The mark fits inside a 66 dp circle on a 108 dp canvas.
  const layer = svg.replace(tile, '').replace('0 0 1024 1024', '-208 -208 1440 1440');
  const foreground = render('layer', layer, Object.values(density).map(d => d * 108));
  for (const [bucket, d] of Object.entries(density)) {
    const dir = join(res, 'mipmap-' + bucket);
    copyFileSync(launcher(d * 48), join(dir, 'ic_launcher.png'));
    copyFileSync(round(d * 48), join(dir, 'ic_launcher_round.png'));
    copyFileSync(foreground(d * 108), join(dir, 'ic_launcher_foreground.png'));
  }
  vector('ic_launcher_monochrome', 1440, 108);
  vector('ic_stat_claudedeck', 884, 24);
  writeFileSync(join(res, 'drawable/ic_launcher_background.xml'), `<?xml version="1.0" encoding="utf-8"?>
<shape ${xmlns} android:shape="rectangle">
    <solid android:color="${background}" />
</shape>
`);
  adaptive(26);
  adaptive(33);
} finally {
  if (dirname(temp) === tempRoot) rmSync(temp, { recursive: true, force: true });
}
