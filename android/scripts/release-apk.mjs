// CI checks a disposable build. Only a release signer can approve upgrades.
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const appId = 'com.example.claudedeck';
const json = (file) => JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8'));
const { version } = json('../package.json');
const config = json('../src-tauri/tauri.conf.json');

function requireCheck(ok, message) {
  if (!ok) throw new Error(message);
}

export function identity(badging, verification) {
  const pkg = /^package: name='([^']+)' versionCode='(\d+)' versionName='([^']+)'/m.exec(badging);
  requireCheck(pkg && pkg[1] === appId, 'Unexpected Android application ID');
  requireCheck(!/^application-debuggable\b/m.test(badging), 'Debuggable APK');
  requireCheck(/^native-code: 'arm64-v8a'\s*$/m.test(badging), 'Expected only arm64-v8a');
  requireCheck(/^Number of signers: 1\s*$/m.test(verification), 'Expected one verified signer');
  // Build Tools 36 prints "Signer #1", 37 prints the signature scheme.
  const pattern =
    /^(?:Signer #1 |V\d+(?:\.\d+)? Signer: )certificate SHA-256 digest: ([\da-f]{64})\s*$/gim;
  const certs = new Set(Array.from(verification.matchAll(pattern), (match) => match[1].toLowerCase()));
  requireCheck(certs.size === 1, 'Expected one unambiguous certificate');
  return { version: pkg[3], code: Number(pkg[2]), signer: [...certs][0] };
}

export function checkUpgrade(previous, next) {
  requireCheck(next.code > previous.code, 'versionCode must increase');
  requireCheck(
    next.signer === previous.signer,
    'Different signing certificate from the previous release',
  );
}

function systemdSigner() {
  const dir = process.env.CREDENTIALS_DIRECTORY;
  requireCheck(process.platform === 'linux', 'sign-systemd requires Linux');
  requireCheck(
    dir && isAbsolute(dir) && lstatSync(resolve(dir), { throwIfNoEntry: false })?.isDirectory(),
    'Expected a systemd credentials directory',
  );
  function credential(name, optional = false) {
    const path = join(dir, name);
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (optional && !info) return;
    requireCheck(info?.isFile() && info.size > 0, 'Missing or invalid credential: ' + name);
    return path;
  }
  // apksigner reads these files directly. Without a separate key password it
  // tries the store password. Never read credentials into Node or prompt on stdin.
  const store = credential('android-keystore');
  const storePass = credential('android-store-pass');
  const keyPass = credential('android-key-pass', true);
  return [
    '--ks',
    store,
    '--ks-pass',
    'file:' + storePass,
    ...(keyPass ? ['--key-pass', 'file:' + keyPass] : []),
  ];
}

function run(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      previous: { type: 'string' },
      keystore: { type: 'string' },
      alias: { type: 'string' },
      out: { type: 'string' },
      'build-tools': { type: 'string' },
    },
  });
  const [mode, file] = positionals;
  const systemd = mode === 'sign-systemd';
  const sign = mode === 'sign' || systemd;
  requireCheck(
    positionals.length === 2 &&
      ['ci', 'verify', 'sign', 'sign-systemd'].includes(mode) &&
      (mode === 'ci' ? !values.previous : values.previous) &&
      (mode === 'sign' ? values.keystore : values.keystore === undefined) &&
      (sign ? values.alias && values.out : !values.alias && !values.out),
    'Usage: release-apk.mjs ci APK | verify APK --previous APK | ' +
      'sign APK --previous APK --keystore FILE --alias NAME --out APK | ' +
      'sign-systemd APK --previous APK --alias NAME --out APK',
  );
  const signer = systemd ? systemdSigner() : null;
  requireCheck(
    config.identifier === appId && config.version === version,
    'Android package configuration mismatch',
  );
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
  requireCheck(values['build-tools'] || sdk, 'Set ANDROID_HOME or pass --build-tools DIR');
  const tools = values['build-tools']
    ? resolve(values['build-tools'])
    : join(sdk, 'build-tools', '37.0.0');
  const exe = (name) => (process.platform === 'win32' ? name + '.exe' : name);
  const java = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin', exe('java')) : exe('java');
  const jar = join(tools, 'lib', 'apksigner.jar');
  const options = { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] };

  function inspect(apk) {
    const report = execFileSync(
      java,
      ['-jar', jar, 'verify', '--verbose', '--print-certs', apk],
      options,
    );
    const metadata = execFileSync(join(tools, exe('aapt2')), ['dump', 'badging', apk], options);
    return identity(metadata, report);
  }

  function candidate(apk) {
    const next = inspect(apk);
    requireCheck(next.version === version, 'Unexpected Android versionName');
    execFileSync(join(tools, exe('zipalign')), ['-c', '-P', '16', '4', apk], options);
    return next;
  }

  const source = resolve(file);
  if (mode === 'ci') {
    const ci = candidate(source);
    console.log('CI build verified', version, ci.code, '— not approved for upgrades');
    return;
  }
  const previous = inspect(resolve(values.previous));
  if (!sign) {
    checkUpgrade(previous, candidate(source));
  } else {
    const output = resolve(values.out);
    requireCheck(!existsSync(output), 'Output already exists');
    const staging = mkdtempSync(join(dirname(output), '.herdr-sign-'));
    try {
      const input = join(staging, 'input.apk');
      const signed = join(staging, 'signed.apk');
      copyFileSync(source, input);
      const before = candidate(input);
      requireCheck(before.code > previous.code, 'versionCode must increase');
      // Only interactive signing inherits the console for apksigner prompts.
      execFileSync(
        java,
        [
          '-jar',
          jar,
          'sign',
          ...(signer ?? ['--ks', resolve(values.keystore)]),
          '--ks-key-alias',
          values.alias,
          '--v4-signing-enabled',
          'false',
          '--out',
          signed,
          input,
        ],
        { windowsHide: true, stdio: systemd ? 'ignore' : 'inherit' },
      );
      const after = candidate(signed);
      requireCheck(after.code === before.code, 'APK changed during signing');
      checkUpgrade(previous, after);
      linkSync(signed, output); // Only expose the checked APK, never overwrite a release.
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }
  console.log('Verified Android upgrade', previous.version, '->', version, 'with the same signer');
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  try {
    run(process.argv.slice(2));
  } catch (error) {
    console.error(error.status != null ? 'Android SDK verification or signing failed' : error.message);
    process.exitCode = 1;
  }
}
