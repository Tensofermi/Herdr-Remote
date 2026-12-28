import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkUpgrade, identity } from '../scripts/release-apk.mjs';

const apk = [
  "package: name='com.example.claudedeck' versionCode='5003' versionName='0.5.3'",
  "native-code: 'arm64-v8a'",
].join('\n');
const hash = 'a0'.repeat(32);
const old = 'Number of signers: 1\r\nSigner #1 certificate SHA-256 digest: ' + hash + '\r\n';
const current = 'Number of signers: 1\nV3.0 Signer: certificate SHA-256 digest: ' + hash + '\n';
const script = fileURLToPath(new URL('../scripts/release-apk.mjs', import.meta.url));

test('Build Tools 36 and 37 accept the same release certificate across versions', () => {
  const previous = identity(apk.replace('5003', '5002').replace('0.5.3', '0.5.2'), old);
  const next = identity(apk, current);
  assert.deepEqual(next, { version: '0.5.3', code: 5003, signer: hash });
  checkUpgrade(previous, next);
});

test('never accept a changed signer, downgrade or same versionCode', () => {
  const next = identity(apk, current);
  assert.throws(() => checkUpgrade(next, next), /increase/);
  assert.throws(() => checkUpgrade({ ...next, code: 5004 }, next), /increase/);
  assert.throws(
    () => checkUpgrade({ ...next, code: 5002, signer: 'ff'.repeat(32) }, next),
    /certificate/,
  );
});

test('reject debug, wrong application ID, wrong or mixed native targets', () => {
  for (const bad of [
    apk + '\napplication-debuggable',
    apk.replace('claudedeck', 'other'),
    apk.replace('arm64-v8a', 'x86_64'),
    apk + " 'armeabi-v7a'",
    apk.split('\n')[0],
  ])
    assert.throws(() => identity(bad, current));
});

test('missing, ambiguous and multiple signers fail closed', () => {
  for (const bad of [
    '',
    old.replace('signers: 1', 'signers: 2'),
    current.replace(hash, 'a0'),
    current + 'Signer #1 certificate SHA-256 digest: ' + 'b1'.repeat(32),
  ])
    assert.throws(() => identity(apk, bad));
});

test('CLI cannot approve an upgrade without a baseline or expose passwords through flags', () => {
  for (const args of [
    ['verify', 'candidate.apk'],
    ['sign', 'candidate.apk', '--password', 'example'],
  ]) {
    const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stderr, /example/);
  }
});

// Run the real CLI against disposable stand-ins. No real SDK or credentials.
function signingFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'herdr apk '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin');
  const creds = join(dir, 'credentials');
  mkdirSync(bin);
  mkdirSync(creds);
  const store = join(creds, 'android-keystore');
  const password = join(creds, 'android-store-pass');
  const key = join(creds, 'android-key-pass');
  writeFileSync(store, 'synthetic-store');
  writeFileSync(password, 'synthetic-pass');
  writeFileSync(join(dir, 'CI.apk'), 'candidate');
  writeFileSync(join(dir, 'previous.apk'), 'previous');
  const tool = (name, body) =>
    writeFileSync(join(bin, name), '#!/usr/bin/env node\n' + body, { mode: 0o700 });
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
  tool('zipalign', "if (process.argv[3] !== '-P' || process.argv[4] !== '16') process.exit(1)");
  tool(
    'aapt2',
    `
    const previous = process.argv.at(-1).endsWith('previous.apk');
    const badging = ${JSON.stringify(apk)}.replace('5003', previous ? '5002' : '5003');
    console.log(badging.replace('0.5.3', previous ? '0.5.2' : '${version}'));
  `,
  );
  tool(
    'java',
    `
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    if (args[2] === 'verify') {
      console.log(${JSON.stringify(current)});
    } else if (args[2] === 'sign') {
      const stdin = fs.readFileSync(0, 'utf8');
      fs.writeFileSync('sign.json', JSON.stringify({ args, stdin }));
      if (process.env.FAIL_SIGN) {
        console.error('PRIVATE_SIGNER_DIAGNOSTICS');
        process.exit(1);
      }
      fs.copyFileSync(args.at(-1), args[args.indexOf('--out') + 1]);
    } else process.exit(1);
  `,
  );
  const run = (env = {}, extra = [], mode = 'sign-systemd') =>
    spawnSync(
      process.execPath,
      [
        script,
        mode,
        'CI.apk',
        '--previous',
        'previous.apk',
        '--alias',
        'original',
        '--out',
        'final.apk',
        '--build-tools',
        bin,
        ...extra,
      ],
      {
        cwd: dir,
        env: { PATH: dirname(process.execPath), JAVA_HOME: dir, CREDENTIALS_DIRECTORY: creds, ...env },
        encoding: 'utf8',
        input: 'console input\n',
        timeout: 10000,
      },
    );
  return {
    run,
    store,
    password,
    key,
    output: join(dir, 'final.apk'),
    log: join(dir, 'sign.json'),
  };
}

const linux = { skip: process.platform !== 'linux' };
for (const separate of [false, true]) {
  test('systemd signing uses only file paths, separate key password = ' + separate, linux, (t) => {
    const f = signingFixture(t);
    if (separate) writeFileSync(f.key, 'synthetic-key-pass');
    const result = f.run();
    assert.equal(result.status, 0, result.stderr);
    const { args, stdin } = JSON.parse(readFileSync(f.log));
    assert.equal(stdin, '');
    assert.deepEqual(args.slice(3, args.indexOf('--v4-signing-enabled')), [
      '--ks',
      f.store,
      '--ks-pass',
      'file:' + f.password,
      ...(separate ? ['--key-pass', 'file:' + f.key] : []),
      '--ks-key-alias',
      'original',
    ]);
    assert.doesNotMatch(JSON.stringify(args) + result.stdout + result.stderr, /synthetic-/);
    assert.equal(readFileSync(f.output, 'utf8'), 'candidate');
  });
}

test('systemd mode rejects missing, redirected and CLI-supplied credentials', linux, (t) => {
  const f = signingFixture(t);
  for (const directory of [undefined, '', 'credentials']) {
    assert.equal(f.run({ CREDENTIALS_DIRECTORY: directory }).status, 1);
  }
  assert.equal(f.run({}, ['--keystore', f.store]).status, 1);
  assert.equal(f.run({}, ['--ks-pass', 'synthetic-pass']).status, 1);
  symlinkSync(f.password, f.key);
  assert.equal(f.run().status, 1);
  rmSync(f.key);
  writeFileSync(f.key, '');
  assert.equal(f.run().status, 1);
  rmSync(f.key);
  rmSync(f.password);
  assert.equal(f.run().status, 1);
  writeFileSync(f.password, 'synthetic-pass');
  rmSync(f.store);
  assert.equal(f.run().status, 1);
  assert.equal(existsSync(f.log), false);
  assert.equal(existsSync(f.output), false);
});

test('systemd signing failure stays private and never retries interactively', linux, (t) => {
  const f = signingFixture(t);
  const result = f.run({ FAIL_SIGN: '1' });
  assert.equal(result.status, 1);
  assert.equal(existsSync(f.output), false);
  assert.match(result.stderr, /Android SDK verification or signing failed/);
  assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE_SIGNER_DIAGNOSTICS/);
});

test(
  'explicit interactive signing still prompts directly and ignores systemd credentials',
  linux,
  (t) => {
    const f = signingFixture(t);
    const result = f.run({}, ['--keystore', 'manual.jks'], 'sign');
    assert.equal(result.status, 0, result.stderr);
    const { args, stdin } = JSON.parse(readFileSync(f.log));
    assert.equal(stdin, 'console input\n');
    assert.equal(args[args.indexOf('--ks') + 1], join(dirname(f.output), 'manual.jks'));
    assert.ok(!args.includes('--ks-pass') && !args.includes('--key-pass'));
  },
);
