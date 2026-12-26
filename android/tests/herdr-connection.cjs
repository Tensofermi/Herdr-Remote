// node tests/herdr-connection.cjs after npm ci in android/.
// No network or WebView. Use xterm's real parser and manually advance Tauri
// completions and the retry clock to reproduce races deterministically.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createRequire } = require('node:module')
const vm = require('node:vm')
const test = require('node:test')
const client = path.resolve(__dirname, '..')
const fromClient = createRequire(path.join(client, 'package.json'))
const ts = fromClient('typescript')
const { Terminal } = fromClient('@xterm/xterm')
const tick = () => new Promise(resolve => setImmediate(resolve))
function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function compile(name,folder='../ui/direct') {
  return ts.transpileModule(fs.readFileSync(path.join(client, folder, name + '.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
}
const code = compile('connection')
const adapter = compile('connection','src/direct')
const content = {}
vm.runInNewContext(compile('content'), { exports: content })

test('Android only exposes public device information to the WebView', () => {
  const native = path.join(client, 'src-tauri')
  const bridge = fs.readFileSync(path.join(native, 'gen/android/app/src/main/java/com/example/claudedeck/DirectBridge.kt'), 'utf8')
  const ipc = fs.readFileSync(path.join(native, 'src/ipc.rs'), 'utf8')
  assert.doesNotMatch(bridge, /\b(privateKey|saveKey|replaceKey|readForLogin|storeGenerated)\b/)
  assert.doesNotMatch(adapter, /\b(privateKey|private_key|saveKey|replaceKey)\b/)
  assert.doesNotMatch(ipc, /\b(privateKey|private_key)\s*:/)
  assert.match(ipc, /ssh_keygen\(old_public: Option<String>\) -> Result<String, String>/)
})

test('Android document-start bridge matches the WebView callbacks and the native interface', () => {
  const dir = path.join(client, 'src-tauri/gen/android/app/src/main/java/com/example/claudedeck')
  const bridge = fs.readFileSync(path.join(dir, 'DirectBridge.kt'), 'utf8')
  const activity = fs.readFileSync(path.join(dir, 'MainActivity.kt'), 'utf8')
  // Run the actual embedded script with a fake origin check and capability.
  const script = bridge.match(/addDocumentStartJavaScript\(web, """([\s\S]*?)"""/)[1]
  const name = bridge.match(/addJavascriptInterface\(this, "([^"]+)"\)/)[1]
  const photos = [], calls = []
  function install(local, top) {
    const window = {
      [name]: {
        generationBase:key=>{ assert.equal(key,'fixture'); return 42 },
        keepAlive:(...args)=>calls.push(args),
      },
      __herdrPhoto:(...args)=>photos.push(args),
    }
    vm.runInNewContext(script.replace('$token','fixture').replace('$local',String(local)),{window,self:window,top:top?window:{}})
    return window
  }
  assert.equal(install(false,true).HerdrDirect,undefined)
  assert.equal(install(true,false).HerdrDirect,undefined)
  const window = install(true,true)
  assert.equal(window.HerdrDirect.generationBase(),42)
  window.HerdrNative.keepAlive(true)
  assert.deepEqual(calls,[['fixture',true]])
  window.__herdrDirectPart('a',true,false,'photo')
  window.__herdrDirectPart('stale',false,true,'other')
  window.__herdrDirectPart('b',false,true,'photo')
  assert.deepEqual(photos,[['ab','','photo']])
  assert.match(bridge,/window\.__herdrVoice\(/)
  assert.match(activity,/window\.__herdrBack\(/)
  assert.match(activity,/addJavascriptInterface\(Bars\(\), "HerdrBars"\)/)
  assert.match(activity,/window\.__herdrBars=.*window\.__herdrApplyBars/)
})

test('both native SSH login paths require a fresh system challenge', () => {
  const native = path.join(client, 'src-tauri')
  const kotlin = path.join(native, 'gen/android/app/src/main/java/com/example/claudedeck')
  const ipc = fs.readFileSync(path.join(native, 'src/ipc.rs'), 'utf8')
  const store = fs.readFileSync(path.join(kotlin, 'DirectKeyStore.kt'), 'utf8')
  const bridge = fs.readFileSync(path.join(kotlin, 'DirectBridge.kt'), 'utf8')
  assert.match(ipc, /test_connection\(verified_key\(0, &profile\)\.await\?/)
  assert.match(ipc, /\.open\([\s\S]*?verified_key\(gen, &profile\)\.await\?/)
  assert.match(ipc, /crate::device::cancel_login\(gen\)/)
  assert.doesNotMatch(bridge, /SshDeviceAuth|LoginGate|loginError|cancelLogin/)
  assert.match(store, /fun readForLogin\([\s\S]*?SshDeviceAuth\.authorize\(generation, target\)[\s\S]*?if \(failure\.isNotEmpty\(\)\) return null[\s\S]*?decrypt\(read\(\)/)
})

let generation = Date.now() * 1000
function fixture(t) {
  const calls = [], timers = new Map(), events = {}, warnings = [], alive = []
  const status = [], pending = {}, net = new EventTarget(), page = new EventTarget()
  let now = 0, timer = 0
  const window = Object.assign(new EventTarget(), {
    HerdrDirect: { generationBase: () => generation += 1_000_000 },
    setInterval() { return 1 },
    setTimeout(fn, delay) { timers.set(++timer, { fn, delay }); return timer },
  })
  const modules = {
    './content': content,
    './profiles':{requireProfile:()=>({host:'server.test',port:22,user:'demo',herdrPath:'',pin:'SHA256:'+'A'.repeat(43)})},
    '../lib/android': { onConnected: x => alive.push(x), setKeepAlive: x => alive.push(x) },
    '@xterm/xterm': { Terminal: class extends Terminal { open() {} } },
    '@xterm/addon-fit': { FitAddon: class { fit() {} activate() {} dispose() {} } },
    '@tauri-apps/api/event': { async listen(name, f) { events[name] = f; return () => delete events[name] } },
    '@tauri-apps/api/core': {
      async invoke(cmd, args) { calls.push({ cmd, ...args }); return pending[cmd]?.(args) },
    },
  }
  const ctx = {
    exports: {}, require: name => modules[name], window, document: page, navigator: { connection: net },
    ResizeObserver: class { observe() {} disconnect() {} },
    localStorage: { getItem: name => name === 'herdr.keep' ? '1' : null },
    performance: { now: () => now }, setTimeout, clearTimeout(id) { timers.delete(id) }, clearInterval() {},
    requestAnimationFrame() { return 1 }, // Never resolves, as in a backgrounded WebView.
    cancelAnimationFrame() {},
  }
  vm.runInNewContext(code, ctx)
  modules['../../../ui/direct/connection'] = ctx.exports
  ctx.exports = {}
  vm.runInNewContext(adapter, { ...ctx, require: name=>modules[name] })
  const c = new ctx.exports.Connection({}, s => status.push(s), w => warnings.push(w))
  t.after(() => c.destroy())
  const current = () => status.at(-1)
  const by = cmd => calls.filter(a => a.cmd === cmd)
  const event = (name, payload) => events['herdr://' + name]({ payload })
  return {
    c, page, window, pending, alive, warnings, timers, current, by, event,
    writes: () => by('herdr_write').map(a => a.data),
    advance(ms) { now += ms },
    network() { net.dispatchEvent(new Event('change')); window.dispatchEvent(new Event('online')) },
    closed(error = 'network') { event('closed', { gen: current().gen, error }) },
    retry() { assert.equal(timers.size, 1); return [...timers.values()][0] },
  }
}

test('network changes do not skip the retry delay or restart the budget on rapid flaps', async t => {
  const f = fixture(t)
  await f.c.connect()
  for (const delay of [2000, 4000, 8000, 16000, 30000, 30000]) {
    const last = f.current().gen
    f.closed()
    assert.equal(f.retry().delay, delay)
    f.advance(delay - 1)
    f.network()
    await f.c.connect()
    assert.equal(f.current().state, 'retry')
    f.advance(1)
    f.network()
    await tick()
    assert.equal(f.current().state, 'online')
    assert.ok(f.current().gen > last)
    assert.equal(f.timers.size, 0)
  }
  f.closed()
  assert.equal(f.current().state, 'idle')
  assert.equal(f.timers.size, 0)
  assert.equal(f.alive.at(-1), false)
  assert.equal(f.by('herdr_open').length, 7)
  assert.ok(f.by('herdr_open').every(args => !('privateKey' in args) && !('private_key' in args)))
})

test('hidden reconnect does not wait for animation frames, stable link resets the budget', async t => {
  const f = fixture(t)
  f.page.hidden = true
  await f.c.connect()
  f.closed()
  f.advance(2000)
  f.retry().fn()
  await tick()
  assert.equal(f.current().state, 'online')
  assert.equal(f.by('herdr_open').at(-1).cols, 100)
  f.page.hidden = false
  f.page.dispatchEvent(new Event('visibilitychange'))
  f.network()
  assert.equal(f.by('herdr_ping').length, 1)
  f.advance(60000)
  f.closed()
  assert.equal(f.retry().delay, 2000)
  const timer = f.retry()
  f.c.stop()
  timer.fn()
  await tick()
  assert.equal(f.current().state, 'idle')
})

test('cancelled open closing late cannot replace the new page or close its PTY', async t => {
  const old = fixture(t), newer = fixture(t), wait = deferred()
  old.pending.herdr_open = () => wait.promise
  const opening = old.c.connect()
  await tick()
  const first = old.current().gen
  old.c.stop()
  delete old.pending.herdr_open
  await newer.c.connect()
  await old.c.connect()
  assert.ok(Number.isSafeInteger(newer.current().gen))
  assert.ok(old.current().gen > first && newer.current().gen > old.current().gen)
  wait.resolve()
  await opening
  assert.deepEqual(old.by('herdr_close').map(a => a.gen), [first, first])
  assert.equal(old.current().state, 'online')
  old.window.dispatchEvent(new Event('pagehide'))
  assert.equal(old.current().state, 'idle')
})

test('old parser bytes, replies, close events and stale ping failures are generation-local', async t => {
  const f = fixture(t), ping = deferred()
  f.pending.herdr_ping = () => ping.promise
  await f.c.connect()
  const gen = f.current().gen, screen = f.c.term
  f.network()
  f.event('data', { gen, data: Array.from(Buffer.from('OLD\x1b[6n')) })
  f.c.stop()
  await f.c.connect()
  assert.notEqual(f.c.term, screen)
  f.event('closed', { gen, error: 'network' })
  f.event('data', { gen, data: [88] })
  ping.reject(new Error('old'))
  await new Promise(resolve => f.c.term.write('NEW', resolve))
  await tick()
  assert.equal(f.current().state, 'online')
  assert.equal(f.c.term.buffer.active.getLine(0).translateToString(true), 'NEW')
  assert.deepEqual(f.writes(), [])
})

test('raw keys, asynchronous paste preparation, and optional Enter use one ordered lane', async t => {
  const f = fixture(t), first = deferred(), body = deferred(), last = deferred()
  await f.c.connect()
  const gen = f.current().gen
  await new Promise(resolve => f.c.term.write('\x1b[?2004h', resolve))
  f.pending.herdr_write = ({ data }) => data === 'a' ? first.promise : data === 'b' ? undefined : last.promise
  f.c.key('a')
  f.c.key('b')
  let preparing = false
  const paste = f.c.pasteToTerminal(gen, () => { preparing = true; return body.promise }, true, () => true)
  assert.equal(f.c.term.options.disableStdin, true)
  await assert.rejects(f.c.pasteToTerminal(gen, 'second', false, () => true))
  f.c.key('late')
  await tick()
  assert.deepEqual(f.writes(), ['a'])
  assert.equal(preparing, false)
  first.resolve()
  await tick()
  assert.equal(preparing, true)
  f.c.key('during')
  body.resolve('one\ntwo')
  await tick()
  f.c.key('before ack')
  last.resolve()
  await paste
  assert.equal(f.c.term.options.disableStdin, false)
  assert.deepEqual(f.writes(), ['a', 'b', '\x1b[200~one\ntwo\x1b[201~\r'])
})

test('failed key drops queued Enter, stale focus or reconnect cancels paste', async t => {
  const f = fixture(t), body = deferred()
  await f.c.connect()
  const gen = f.current().gen
  f.pending.herdr_write = () => { throw new Error('failed') }
  f.c.key('x')
  f.c.key('\r')
  await tick()
  assert.equal(f.warnings.length, 1)
  delete f.pending.herdr_write
  await assert.rejects(f.c.pasteToTerminal(gen, 'one\ntwo', true, () => true))
  let ok = true
  await assert.rejects(f.c.pasteToTerminal(gen, async () => { ok = false; return 'lost' }, false, () => ok))
  const pending = f.c.pasteToTerminal(gen, () => body.promise, true, () => true)
  await tick()
  f.c.stop()
  await f.c.connect()
  body.resolve('late')
  await assert.rejects(pending)
  f.c.key('y')
  await tick()
  assert.deepEqual(f.writes(), ['x', 'y'])
})

test('a stalled native write coalesces replies without crossing shortcuts, Enter or paste', async t => {
  const f = fixture(t), first = deferred()
  await f.c.connect()
  const gen = f.current().gen
  f.pending.herdr_write = () => first.promise
  f.c.key('a')
  await tick()
  // xterm's device status query works without an attached DOM or color service.
  const query = '\x1b[5n', reply = '\x1b[0n'
  const ask = n => new Promise(resolve => f.c.term.write(query.repeat(n), resolve))
  await ask(258)
  f.c.key('\x02w')
  await ask(6000)
  f.c.term.input('\r')
  await ask(2)
  const paste = f.c.pasteToTerminal(gen, 'last', true, () => true)
  assert.equal(f.current().state, 'online')
  assert.deepEqual(f.writes(), ['a'])
  first.resolve()
  await paste
  const chunks = f.writes()
  assert.deepEqual(chunks.slice(0, 3), ['a', reply.repeat(258), '\x02w'])
  assert.equal(chunks.slice(3, -3).join(''), reply.repeat(6000))
  assert.ok(chunks.every(chunk => chunk.length <= 16384))
  assert.deepEqual(chunks.slice(-3), ['\r', reply.repeat(2), 'last\r'])
  assert.deepEqual(f.warnings, [])
})

test('individual shortcuts do not disconnect at 256 even behind a stalled write', async t => {
  const f = fixture(t), first = deferred()
  await f.c.connect()
  f.pending.herdr_write = () => first.promise
  const keys = Array.from({ length: 512 }, (_, i) => i % 2 ? '\x1b[A' : '\x1b[B')
  keys.forEach(key => f.c.key(key))
  await tick()
  assert.deepEqual(f.writes(), [keys[0]])
  first.resolve()
  await tick()
  assert.deepEqual(f.writes(), keys)
  assert.equal(f.current().state, 'online')
  assert.equal(f.by('herdr_close').length, 0)
})

test('a failed native burst never flushes a waiting Enter, paste or stale replies', async t => {
  const f = fixture(t), first = deferred()
  await f.c.connect()
  const gen = f.current().gen
  f.pending.herdr_write = () => first.promise
  f.c.term.input('first')
  await tick()
  for (let i = 0; i < 600; i++) f.c.term.input('\x1b[0n')
  f.c.term.input('\r')
  let prepared = false
  const paste = f.c.pasteToTerminal(gen, async () => { prepared = true; return 'lost' }, true, () => true)
  first.reject(new Error('write failed'))
  await assert.rejects(paste)
  assert.equal(prepared, false)
  assert.deepEqual(f.writes(), ['first'])
  assert.equal(f.warnings.length, 1)
  assert.equal(f.c.term.options.disableStdin, false)
  delete f.pending.herdr_write
  f.c.key('fresh')
  await tick()
  assert.deepEqual(f.writes(), ['first', 'fresh'])
})

test('oversized backlog is bounded and no old bytes reach the next connection', async t => {
  const f = fixture(t), first = deferred()
  await f.c.connect()
  const gen = f.current().gen
  f.pending.herdr_write = () => first.promise
  f.c.key('first')
  await tick()
  f.c.key('x'.repeat(1024 * 1024))
  assert.equal(f.current().state, 'idle')
  assert.match(f.current().message, /数据过大/)
  assert.deepEqual(f.by('herdr_close').map(c => c.gen), [gen])
  delete f.pending.herdr_write
  await f.c.connect()
  first.resolve()
  f.c.key('new')
  await tick()
  assert.deepEqual(f.writes(), ['first', 'new'])
  assert.equal(f.current().state, 'online')
})

test('a cancelled OS challenge is terminal on both explicit login and reconnect', async t => {
  for (const reconnect of [false,true]) {
    const f = fixture(t)
    if(reconnect) { await f.c.connect(); f.closed() }
    f.pending.herdr_open=()=>{throw '[DEVICE_AUTH] 已取消设备验证'}
    if(reconnect){ f.advance(2000); f.network(); await tick() }
    else await f.c.connect()
    assert.equal(f.current().state,'idle')
    assert.equal(f.current().message,'已取消设备验证')
    assert.equal(f.timers.size,0)
    const opens = f.by('herdr_open').length
    f.advance(60000); f.network(); await tick()
    assert.equal(f.by('herdr_open').length,opens)
    delete f.pending.herdr_open
    await f.c.connect()
    assert.equal(f.current().state,'online')
  }
})
