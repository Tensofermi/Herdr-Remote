// Play the shared media path with silence. All credentials, PCM and errors
// stay in this fixture, and the parent suite blocks external HTTP requests.
const assert = require('node:assert/strict')
module.exports = async function speech(page) {
  const button = name => page.getByRole('button',{name,exact:true}).last()
  const tap = name => button(name).click()
  const read = () => page.evaluate(() => qa.audio)
  const open = async () => {
    await tap('设置')
    await page.locator('.hd-speech-settings summary').click()
  }
  await page.evaluate(() => {
    const original = window.__TAURI_INTERNALS__.invoke
    qa.audio = []
    qa.stops = []
    window.__TAURI_INTERNALS__.invoke = async (cmd,args) => {
      if (cmd === 'speech_configured') return !!qa.saved
      if (cmd === 'speech_configure') {
        if (args.key !== null && args.key !== 'mock-only-key') throw '模拟密钥错误'
        qa.saved = !!args.key
        return
      }
      if (cmd === 'speech_audio') {
        if (!qa.saved) throw '请先保存密钥'
        qa.audio.push(args)
        if (qa.busy) throw '语音请求过于频繁，请稍后再试'
        if (qa.holdAudio) await new Promise(done => { qa.finishAudio = done })
        return new ArrayBuffer(24000 * 2 * (qa.short ? 0.05 : 4))
      }
      if (cmd === 'speech_stop') { qa.stops.push(args.serial); return }
      return original(cmd,args)
    }
  })
  await tap('连接 Herdr')
  await button('朗读回复').waitFor()
  await open()
  const key = page.locator('.hd-speech-form input[type=password]')
  await key.fill('mock-only-key')
  await tap('保存密钥')
  await button('清除密钥').waitFor()
  assert.equal(await key.inputValue(), '')
  assert(!await page.evaluate(() => JSON.stringify([localStorage,sessionStorage]).includes('mock-only-key')))
  await tap('Tide')
  await tap('关闭设置')
  await tap('朗读回复')
  await tap('取消')
  assert.deepEqual(await read(), [], 'no automatic paid requests')
  await tap('朗读回复')
  await tap('同意并朗读')
  await page.waitForFunction(() => qa.audio.length === 2)
  const speed = page.getByRole('combobox',{name:'朗读倍速'})
  const slider = page.getByRole('slider',{name:'朗读进度'})
  assert.deepEqual(await speed.locator('option').allTextContents(), ['0.75×','1×','1.25×','1.5×','1.75×','2×'])
  await tap('暂停朗读')
  await speed.selectOption('1.5')
  await slider.focus()
  await slider.press('Home')
  await slider.press('ArrowRight')
  await button('继续朗读').waitFor()
  assert.equal(Number(await slider.inputValue()),0.1)
  await tap('前进 15 秒')
  await tap('后退 15 秒')
  assert.equal(Number(await slider.inputValue()),0)
  assert.equal((await read()).length,2,'paused local seeking and rate change must not synthesize')
  assert.equal(await speed.inputValue(),'1.5')
  await tap('继续朗读')
  await tap('停止朗读')
  const rows = await read()
  assert.equal(rows.length,2,'preload at most one segment')
  assert(rows.every((r,i) => r.voice === 'tide' && (!i || r.serial > rows[i-1].serial)))
  const text = rows.map(r=>r.text).join('')
  assert(text.includes('0.064') && text.includes('28%') && text.includes('公式'))
  assert(!text.includes('frac') && !text.includes('如何判断'))
  await page.evaluate(() => { qa.busy = true })
  await tap('朗读回复')
  await page.getByText('语音请求过于频繁，请稍后再试').waitFor()
  assert.equal((await read()).length,3,'no retries')
  await page.evaluate(() => { qa.busy = false; qa.holdAudio = true })
  await tap('朗读回复')
  await page.waitForFunction(()=>!!qa.finishAudio)
  assert.equal(await speed.inputValue(),'1.5','rate retained by the next player')
  await page.locator('button[data-pane-id="w4:p4"]').click()
  await page.waitForFunction(()=>qa.stops.length)
  assert.equal((await read()).at(-1).serial,await page.evaluate(()=>qa.stops.at(-1)))
  await page.evaluate(() => {
    qa.finishAudio()
    qa.holdAudio = false
    qa.short = true
    claudeLog.append('user','上一个问题')
    claudeLog.append('assistant',[
      '分段🎙️'.repeat(160),
      '\x60\x60\x60js\nprivate_code\n\x60\x60\x60',
      '[最后一句](https://server.test/hidden)',
    ].join('\n\n'))
  })
  await page.locator('.prose-chat').filter({hasText:'最后一句'}).waitFor()
  await tap('朗读回复')
  await page.waitForFunction(()=>qa.audio.at(-1).text.includes('最后一句'))
  await button('停止朗读').waitFor({state:'hidden'})
  const long = (await read()).slice(4)
  assert(long.length > 3 && long.every(r=>Buffer.byteLength(r.text)<=512))
  assert.equal(long.map(r=>r.text).join('').replace(/\s/g,''),'分段🎙️'.repeat(160)+'省略代码块。最后一句')
  await page.evaluate(() => { qa.short = false })
  await tap('朗读回复')
  await page.waitForFunction(n => qa.audio.length >= n, 6 + long.length)
  await tap('暂停朗读')
  const transport = page.locator('.hd-transport')
  await transport.evaluate(el => { el.style.flexBasis='268px'; el.style.width='268px' })
  assert(await transport.evaluate(el=>el.scrollWidth<=el.clientWidth+1),'narrow playback controls fit')
  const track = await slider.boundingBox()
  const beforeDrag = (await read()).length
  const y = track.y + track.height/2
  await page.mouse.move(track.x + 10, y)
  await page.mouse.down()
  await page.mouse.move(track.x + track.width*0.85, y,{steps:10})
  await page.waitForTimeout(250)
  assert.equal((await read()).length,beforeDrag,'dragging must not issue a request')
  await page.mouse.up()
  await page.waitForFunction(n => qa.audio.length > n, beforeDrag)
  await button('继续朗读').waitFor()
  assert.equal((await read()).length,beforeDrag+1,'only the final uncached destination is requested')
  await tap('停止朗读')
  await open()
  assert.equal(await button('Tide').getAttribute('aria-pressed'),'true')
  await tap('试听')
  await page.waitForFunction(()=>qa.audio.at(-1).text.includes('示例'))
  await tap('清除密钥')
  await page.getByText('未设置',{exact:true}).waitFor()
  assert(!await page.evaluate(()=>qa.saved))
}
