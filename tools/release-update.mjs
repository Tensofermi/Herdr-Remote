// Sign the exact final installer bytes. The publisher's private key never
// goes in a checkout, environment variable, command line or GitHub Actions.
import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import assert from 'node:assert/strict';

const [mode, dir] = process.argv.slice(2);
const trust = new URL('../core/native/update_key.txt', import.meta.url);
const {version} = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
assert.match(version, /^\d+\.\d+\.\d+$/);

function dpapi(action, bytes) {
  const code = [
    "$ErrorActionPreference='Stop'",
    "Add-Type -AssemblyName System.Security",
    "$raw=[Convert]::FromBase64String([Console]::In.ReadToEnd())",
    `$out=[Security.Cryptography.ProtectedData]::${action}($raw,$null,'CurrentUser')`,
    "[Console]::Out.Write([Convert]::ToBase64String($out))",
  ].join('\n');
  const shell = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const result = execFileSync(shell, ['-NoProfile','-NonInteractive','-EncodedCommand',
    Buffer.from(code,'utf16le').toString('base64')], {windowsHide:true, input:bytes.toString('base64')});
  return Buffer.from(result.toString(), 'base64');
}

function signingFile() {
  assert.equal(process.platform, 'win32');
  const home = join(process.env.LOCALAPPDATA, 'Herdr-Remote-Release');
  mkdirSync(home, {recursive:true});
  return join(home, 'updates-v1.dpapi');
}

// An explicit Linux release service can supply the existing PKCS#8 key via
// LoadCredentialEncrypted. Neither mode falls back to a different identity.
function releasePrivateKey() {
  let secret;
  if (mode === 'sign-systemd') {
    const directory = process.env.CREDENTIALS_DIRECTORY;
    assert(process.platform === 'linux' && directory && isAbsolute(directory),
      'Missing systemd credential directory');
    const file = join(directory, 'herdr-update.pk8');
    assert(lstatSync(directory).isDirectory() && lstatSync(file).isFile(), 'Invalid signing credential');
    secret = readFileSync(file);
  } else {
    secret = dpapi('Unprotect', readFileSync(signingFile()));
  }
  try {
    return createPrivateKey({key:secret, format:'der', type:'pkcs8'});
  } finally {
    secret.fill(0);
  }
}

if (mode === 'init') {
  const file = signingFile();
  assert(!existsSync(file) && !existsSync(trust), 'Refusing to replace an existing signing identity');
  const {privateKey, publicKey} = generateKeyPairSync('ed25519');
  const secret = privateKey.export({format:'der', type:'pkcs8'});
  writeFileSync(file, dpapi('Protect', secret), {flag:'wx'});
  secret.fill(0);
  const bytes = Buffer.from(publicKey.export({format:'jwk'}).x, 'base64url');
  writeFileSync(trust, bytes.toString('base64') + '\n', {flag:'wx'});
  console.log('Initialized update signing key in Windows CurrentUser storage');
} else {
  assert(dir && ['sign','sign-systemd','verify'].includes(mode), 'Expected a signing mode or verify and the release directory');
  const x = Buffer.from(readFileSync(trust,'utf8').trim(), 'base64').toString('base64url');
  const key = createPublicKey({key:{kty:'OKP', crv:'Ed25519', x},format:'jwk'});
  const files = {};
  for (const suffix of ['arm64.apk', 'Windows-x64-setup.exe', 'universal.pkg']) {
    const name = `Herdr-Remote-${version}-${suffix}`;
    const bytes = readFileSync(join(dir, name));
    assert(bytes.length > 0 && bytes.length <= 128 * 1024 * 1024);
    files[name] = createHash('sha256').update(bytes).digest('hex');
  }
  const manifest = join(dir, 'Herdr-Remote-update.json');
  if (mode !== 'verify') {
    const privateKey = releasePrivateKey();
    assert(createPublicKey(privateKey).equals(key), 'Signing identity does not match the client key');
    const data = Buffer.from(JSON.stringify({version, files}));
    const signature = sign(null, data, privateKey);
    assert(verify(null, data, key, signature), 'Signing identity does not match the client key');
    const json = JSON.stringify({payload:data.toString('base64'),signature:signature.toString('base64')});
    writeFileSync(manifest, json + '\n', {flag: mode === 'sign-systemd' ? 'wx' : 'w'});
  }
  const {payload, signature} = JSON.parse(readFileSync(manifest,'utf8'));
  const data = Buffer.from(payload,'base64');
  assert(verify(null, data, key, Buffer.from(signature,'base64')), 'Bad update signature');
  assert.deepEqual(JSON.parse(data.toString()), {version, files});
  console.log('Verified signed update manifest and three installers for', version);
}
