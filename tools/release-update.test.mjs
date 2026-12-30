import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('isolated systemd signer requires the pinned identity and unchanged installers',
  {skip: process.platform !== 'linux'}, t => {
    const root = mkdtempSync(join(tmpdir(), 'herdr-sign-test-'));
    t.after(() => rmSync(root, {recursive:true, force:true}));
    const creds = join(root, 'credentials');
    const out = join(root, 'output');
    for (const d of [creds, out, join(root, 'core/native'), join(root, 'tools')]) mkdirSync(d, {recursive:true});
    const tool = join(root, 'tools/release-update.mjs');
    copyFileSync(new URL('./release-update.mjs', import.meta.url), tool);
    writeFileSync(join(root, 'package.json'), '{"version":"1.2.3"}');
    for (const suffix of ['arm64.apk', 'Windows-x64-setup.exe', 'universal.pkg']) {
      writeFileSync(join(out, 'Herdr-Remote-1.2.3-' + suffix), suffix);
    }
    const {publicKey, privateKey} = generateKeyPairSync('ed25519');
    const raw = Buffer.from(publicKey.export({format:'jwk'}).x, 'base64url');
    writeFileSync(join(root, 'core/native/update_key.txt'), raw.toString('base64'));
    const provide = key => writeFileSync(join(creds, 'herdr-update.pk8'),
      key.export({type:'pkcs8', format:'der'}), {mode:0o600});
    const run = (mode, directory) => spawnSync(process.execPath, [tool, mode, out], {
      env: {CREDENTIALS_DIRECTORY:directory}, encoding:'utf8',
    }).status;
    const manifest = join(out, 'Herdr-Remote-update.json');
    assert.equal(run('sign-systemd'), 1);
    assert.equal(run('sign-systemd', creds), 1);
    provide(generateKeyPairSync('ed25519').privateKey);
    assert.equal(run('sign-systemd', creds), 1);
    assert(!existsSync(manifest));
    provide(privateKey);
    assert.equal(run('sign-systemd', creds), 0);
    const signed = readFileSync(manifest);
    assert.equal(run('verify'), 0);
    assert.equal(run('sign-systemd', creds), 1);
    assert.deepEqual(readFileSync(manifest), signed);
    writeFileSync(join(out, 'Herdr-Remote-1.2.3-arm64.apk'), 'changed');
    assert.equal(run('verify'), 1);
  });
