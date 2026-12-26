import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkUpgrade, identity } from '../scripts/release-apk.mjs';

const apk = [
  "package: name='com.example.claudedeck' versionCode='5003' versionName='0.5.3'",
  "native-code: 'arm64-v8a'",
].join('\n');
const hash = 'a0'.repeat(32);
const old = 'Number of signers: 1\r\nSigner #1 certificate SHA-256 digest: ' + hash + '\r\n';
const current = 'Number of signers: 1\nV3.0 Signer: certificate SHA-256 digest: ' + hash + '\n';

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
  const script = fileURLToPath(new URL('../scripts/release-apk.mjs', import.meta.url));
  for (const args of [
    ['verify', 'candidate.apk'],
    ['sign', 'candidate.apk', '--password', 'example'],
  ]) {
    const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stderr, /example/);
  }
});
