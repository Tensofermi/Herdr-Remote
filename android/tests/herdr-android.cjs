// See docs/android.md. Local Vite + mocked mobile interfaces, no real credentials or SSH.
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict')
const {chromium} = require('playwright')
const {projectServer,waitMembers} = require('../../desktop/tests/projects.cjs')
const client = path.join(__dirname, '..')
const prod=process.argv.includes('--production')
const outDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'herdr-qa-'))
fs.mkdirSync(outDir,{recursive:true})
const photoPath = '/srv/demo/.claudedeck-images/phone-aBCd12345678.jpg'
const model = '### 局部测试\n\n行内 $a^2+b^2=c^2$，独立公式\n\n$$\n\\int_0^1 x^2 dx=\\frac{1}{3}\n$$\n\n| 变量 | 数值 |\n| --- | ---: |\n| x | 1 |\n\n┌────┬────┐\n│ A  │ B  │\n├────┼────┤\n│ 12 │ 34 │\n└────┴────┘\n'
// Labels and terminal IDs here are synthetic. Three identically named agents
// and a focused pane distinct from the receiver catch focus-based routing.
const panes = [
  ['w4:pQ', 'w4:t4', 'codex',  'idle'],
  ['w4:p3', 'w4:t3', 'agy',    'blocked'],
  ['w4:pE', 'w4:t8', 'agy',    'idle'],
  ['w4:pC', 'w4:tB', 'agy',    'done'],
  ['w4:pP', 'w4:tH', 'claude', 'idle'],
].map(([pane_id, tab_id, agent, agent_status], i) => ({
  pane_id, tab_id, agent, agent_status, workspace_id: 'w4', focused: i === 0,
  terminal_id: 'term_0000000000000' + i, revision: 7, scroll: 0,
  binding:(i+1).toString(16).padStart(64,'0'),
  processBinding:(i+20).toString(16).padStart(64,'0'),
  sessionId:'30000000-1234-4abc-8123-00000000000'+i,
  sharedName:'', nameRevision:0,
  cwd: '/srv/demo/demo', foreground_cwd: '/srv/demo/demo',
  terminal_title_stripped: agent + ' · demo', terminal_title: agent + ' · demo',
}))
const [codex, agy1, agy2, agy3, claude] = panes
// The first two saved sessions intentionally share their title. Selecting
// either one must resume its own UUID even when the catalog order changes.
const harnesses = [
  {kind:'gm', agent:'agy', open:agy2},
  {kind:'cc', agent:'claude', open:claude},
  {kind:'cx', agent:'codex', open:codex},
].map(({kind, agent, open}, index)=>({
  kind, agent,
  models:[
    [
      {id:'gemini-4-neon',name:'Gemini 4 Neon',requiresEffort:true,efforts:['low','medium','high','xhigh']},
      {id:'claude-opus-5-5',name:'Opus 5.5',requiresEffort:false,efforts:['low','medium','high','xhigh','max']},
      {id:'gpt-6.3-astra',name:'GPT-6.3-Astra',requiresEffort:false,efforts:['low','medium','high','xhigh','max','ultra','persistent']},
    ][index],
    kind==='gm'?{id:'gemini-4-carbon',name:'Gemini 4 Carbon',requiresEffort:true,efforts:['low','medium','high']}:
      {id:kind+'-small',name:agent+' Small',efforts:['low']},
    ...(kind==='gm'?[
      {id:'claude-opus-5-5',name:'Claude Opus 5.5',requiresEffort:true,efforts:['low','medium','high']},
      {id:'gemini-pro-orchestrator',name:'Orchestrator (Carbon)',efforts:[]},
    ]:[]),
  ],
  sessions:['重复标题','重复标题','已在面板中打开','外部运行中'].map((title,i)=>({
    title, updated:1797540000-i*60,
    id:'1000000'+index+'-1234-4abc-8123-00000000000'+i,
    paneId:i===2?open.pane_id:null,
    terminalId:i===2?open.terminal_id:null,
    busy:i===3,
  })),
}))
for(const h of harnesses)panes.find(p=>p.pane_id===h.sessions[2].paneId).sessionId=h.sessions[2].id
function bridge({photoPath,model,panes,harnesses}) {
  if(self!==top)return
  const pub='ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcH test-android'
  const callbacks=new Map(), listeners = new Map()
  let serial = 10
  const state = window.testState = {
    gen:0,copy:false,genCount:0,attaches:[],answers:[],opens:[],writes:[],uploads:0,closes:[],reads:[],errors:[],
    alive:[],resizes:[],invalidPath:false,hold:false,history:[],focus:[],sends:[],keys:[],
    update:'',holdRead:'',outlineUnavailable:false,settingsOpened:false,
    updateCalls:[],quotaCalls:[],
    catalog:[], modelLookups:[], launches:[], finishes:[], created:[], renames:[],
    rejectNext:'', deferNext:'', nextBusy:false, nextState:'ready', checks:[], fallback:false,
  }
  const pendingReads = []
  // A turn keeps its identity across requests and pagination. Identical
  // prompt text at different positions must never share an ID.
  let turnNumber=0
  const identify=turn=>{
    turn.id??=(++turnNumber).toString(16).padStart(64,'0')
    return turn
  }
  const updates=new Map()
  const history = new Map(panes.map(({pane_id:id,agent},i) => {
    if (agent === 'claude') return [id, []] // no structured transcript, use terminal snapshot
    const messages = []
    for(let n=1;n<=80;n++) {
      messages.push({role:'user', text:'测试问题 '+id+' #'+n})
      messages.push({role:'assistant', text:'测试回答 '+id+' #'+n+'。检查手机滚动与多会话输入，内容只属于本面板。'})
    }
    if (i===0) messages.push({role:'assistant',text:model})
    return [id,messages.map(identify)]
  }))
  window.testFixtures={panes,history,harnesses}
  window.testEvent=(topic,payload)=>{
    const event = 'herdr://'+topic
    for (const [id,x] of listeners) if(x.event===event) callbacks.get(x.handler)?.({event,id,payload})
  }
  window.testData=data=>window.testEvent('data',{gen:state.child||state.gen,data:[...new TextEncoder().encode(data)]})
  const fail=msg=>{state.errors.push(msg); throw new Error(msg)}
  // Delay only the reply. The remote action may already have taken effect
  // before a network interruption, so replaying it would be unsafe.
  async function reply(cmd, result) {
    if(state.deferNext===cmd) {
      state.deferNext=''
      await new Promise(resolve=>window.releaseReply=()=>{
        delete window.releaseReply
        resolve()
      })
    }
    return result
  }
  function checkAction(cmd) {
    if(state.rejectNext===cmd) {
      state.rejectNext=''
      throw new Error('模拟操作失败')
    }
  }
  window.HerdrDirect={
    publicKey:()=>sessionStorage.mockPub||'',
    keyState:()=>sessionStorage.mockPub?'ready':'empty',
    copyPublicKey:()=>state.copy=sessionStorage.mockPub===pub,
    voice:token=>setTimeout(()=>window.__herdrVoice('语音追加内容','',token),25),
    appSettings:()=>{state.settingsOpened=true},
    savePreview:(name,url)=>{state.saved={name,url};return true},
    pickImages:token=>setTimeout(()=>{
      const canvas=document.createElement('canvas');canvas.width=8;canvas.height=8;
      window.__herdrPhoto(canvas.toDataURL('image/jpeg').split(',')[1],'',token)
      window.__herdrPhoto('','',token)
    },25)
  }
  window.HerdrNative={keepAlive:on=>state.alive.push(on),canNotify:()=>true}
  // A restored WebView may still have the retired session manager flag.
  sessionStorage.setItem('cd.original','1')
  window.__TAURI_EVENT_PLUGIN_INTERNALS__={unregisterListener:(topic,id)=>{callbacks.delete(listeners.get(id)?.handler); listeners.delete(id)}}
  window.__TAURI_INTERNALS__={
    metadata:{currentWindow:{label:'main'},currentWebview:{label:'main'}},
    transformCallback:(cb,once=false)=>{const id=++serial;callbacks.set(id,event=>{if(once)callbacks.delete(id);cb?.(event)}); return id},
    unregisterCallback:id=>callbacks.delete(id),
    invoke:async(cmd,args={})=>{
      const {gen,cols,rows,paneId,terminalId,binding}=args
      const target = {gen,paneId,terminalId,binding}
      if(['herdr_history','herdr_read','herdr_send','herdr_key','herdr_focus','herdr_finish','herdr_check'].includes(cmd)) {
        // A read-only preview can outlive binding recovery on the same PTY.
        // Keep the binding check for history, live output and every write.
        const preview=cmd==='herdr_read' && binding===null && args.lines===600
        if(gen!==state.gen || !panes.some(p=>p.pane_id===paneId && p.terminal_id===terminalId && (preview || p.binding===binding))) {
          fail(cmd+' invalid session target: '+JSON.stringify(target))
        }
      }
      switch(cmd) {
        case 'update_check':
        case 'update_install':
          state.updateCalls.push({cmd,...args})
          if(cmd==='update_check') return state.release
          if(state.updateError) throw state.updateError
          if(!state.release?.available || args.version!==state.release.latest) fail('unexpected update target')
          return reply(cmd,state.installResult)
        case 'plugin:event|listen': { const id=++serial; listeners.set(id,args); return id }
        case 'plugin:event|unlisten': listeners.delete(args.eventId); return
        case 'ssh_keygen':
          if(sessionStorage.mockPub||args.oldPublic!==null)fail('unexpected device key replacement')
          state.genCount++;sessionStorage.mockPub=pub;return pub
        case 'herdr_probe':return 'SHA256:'+'A'.repeat(43)
        case 'herdr_test':
          if(Object.keys(args).join()!=='profile'||args.profile.host!=='server.test'||args.profile.pin!=='SHA256:'+'A'.repeat(43))fail('unexpected test credentials')
          return
        case 'herdr_open':
          if('privateKey' in args||'private_key' in args||sessionStorage.mockPub!==pub||gen<=state.gen||!cols||!rows)fail('invalid open')
          if(state.offline) throw new Error('测试网络不可达')
          state.gen=gen;state.opens.push({gen,cols,rows});return
        case 'herdr_attach': {
          const t=args.target
          if(args.parent!==state.gen||gen<=state.gen||!panes.some(p=>p.pane_id===t.paneId&&p.terminal_id===t.terminalId&&p.agent===t.agent&&(!t.binding||p.binding===t.binding)))fail('wrong dedicated target')
          state.attaches.push(args);state.child=gen;return
        }
        case 'herdr_question':return JSON.stringify(state.ask?.paneId===args.target.paneId?state.ask:null)
        case 'herdr_answer':
          if(!state.ask||state.ask.token!==args.token||state.ask.paneId!==args.target.paneId)fail('wrong question')
          state.answers.push(args)
          if(args.value==='open'&&state.ask.mode==='queued'){
            Object.assign(state.ask,{mode:'expanded',selected:0,token:'b'.repeat(64),options:[...state.ask.options,'Other']})
          }else if(Number.isInteger(args.value)){state.ask.selected=args.value;state.ask.token='c'.repeat(64)}
          else state.ask=null
          return
        case 'herdr_resize': state.resizes.push({gen,cols,rows});return
        case 'herdr_ping': return
        case 'herdr_projects': {
          if(!gen||gen!==state.gen||Object.keys(args).length!==2||!args.request)fail('unexpected projects request')
          checkAction(cmd)
          const result=await window.mockProjects(args.request).catch(e=>fail(e.message))
          return reply(cmd,result)
        }
        case 'herdr_quota': {
          const {mode}=args
          if(!gen||gen!==state.gen||!['cache','auto','refresh'].includes(mode)||Object.keys(args).length!==2)
            fail('unexpected quota request')
          state.quotaCalls.push(mode)
          if(mode==='cache')return JSON.stringify({checkedAt:null,providers:[]})
          const now=Math.floor(Date.now()/1000)
          const limits=(group,short,week)=>[
            {group,windowMinutes:300,remaining:short,resetsAt:now+7200},
            {group,windowMinutes:10080,remaining:week,resetsAt:now+345600},
          ]
          return reply(cmd,JSON.stringify({checkedAt:now,providers:[
            {id:'codex',updatedAt:now,rows:limits('codex',mode==='refresh'?64:78,52)},
            {id:'agy',updatedAt:now,rows:[...limits('gemini',93,68),...limits('agy_shared',42,35)]},
            {id:'claude',updatedAt:now,rows:limits('claude',81,56)},
          ]}))
        }
        case 'herdr_diagnose':
          if(!gen||gen!==state.gen)fail('wrong connection')
          return {version:1,checks:[
            {id:'herdr',state:'ok',code:'known_version',message:'Herdr 0.9.5',detail:'版本已确认',remedy:'核对面板接口'},
            {id:'agy',state:'warn',code:'metadata_changed',message:'需要核对数据库格式',detail:'工作区记录无法解码',remedy:'核对 AGY 版本'}
          ]}
        case 'herdr_panes': {
          if(gen!==state.gen)fail('stale pane refresh')
          const shell=window.testFixtures.afterExit
          const sent=state.sends.at(-1)
          if(shell&&sent?.text==='/exit'&&sent.paneId===shell.pane_id){
            panes[panes.findIndex(p=>p.pane_id===shell.pane_id)]=shell
            delete window.testFixtures.afterExit
          }
          if(testFixtures.listMode==='malformed')return '{'
          return reply(cmd,JSON.stringify({result:{panes:testFixtures.listMode==='empty'?[]:panes}}))
        }
        case 'herdr_rename': {
          const p=panes.find(p=>p.pane_id===paneId)
          if(gen!==state.gen||!p||p.terminal_id!==terminalId||p.binding!==binding||p.sessionId!==args.sessionId||
              p.agent!==harnesses.find(h=>h.kind===args.kind)?.agent||p.nameRevision!==args.revision)
            fail('invalid rename target')
          state.renames.push(args)
          p.sharedName=args.name
          p.nameRevision++
          return JSON.stringify({sharedName:p.sharedName,nameRevision:p.nameRevision,conflict:false})
        }
        case 'herdr_check':
          if(typeof args.focused!=='boolean')fail('focus requirement missing')
          state.checks.push(args)
          if(args.focused&&!panes.find(p=>p.pane_id===paneId).focused)throw new Error('终端焦点已变化')
          return reply(cmd,undefined)
        case 'herdr_models':
        case 'herdr_catalog':
        case 'herdr_launch': {
          const h = harnesses.find(item=>item.kind===args.kind)
          if(!h || gen!==state.gen || !gen) fail(cmd+' invalid agent or connection')
          if(cmd==='herdr_models'){
            state.modelLookups.push(args)
            checkAction(cmd)
            const models=h.models.map(m=>({...m,fallback:args.kind==='gm'&&state.fallback}))
            return reply(cmd,JSON.stringify({models}))
          }
          if(cmd==='herdr_catalog') {
            state.catalog.push(args)
            checkAction(cmd)
            return reply(cmd,JSON.stringify({sessions:h.sessions}))
          }
          if(!/^[a-f0-9]{32}$/.test(args.requestId)||state.launches.some(old=>old.requestId===args.requestId))
            fail('missing or repeated launch request ID')
          state.launches.push(args)
          checkAction(cmd)
          const model=h.models.find(m=>m.id===args.model)
          if((args.model!==null && !model) || (args.effort!==null && !model?.efforts.includes(args.effort)) ||
             (model?.requiresEffort && !args.effort)) {
            fail('model or effort did not belong to the selected harness')
          }
          const saved=h.sessions.find(row=>row.id===args.sessionId)
          if(args.workspaceId!=='w4' || (args.sessionId!==null && (!saved || saved.busy || saved.paneId))) {
            fail('invalid launch or duplicate resume')
          }
          const n=state.created.length+1
          const launchState=state.nextState
          state.nextState='ready'
          const pane={
            ...panes[0], pane_id:'w4:pM'+n, tab_id:'w4:tM'+n, terminal_id:'term_9000000000000'+n,
            agent:launchState==='ready'?h.agent:'', agent_status:state.nextBusy?'working':'idle',
            requestId:args.requestId,launchState,sessionId:args.sessionId||'50000000-1234-4abc-8123-'+String(n).padStart(12,'0'),
            binding:(n+100).toString(16).padStart(64,'0'),processBinding:(n+150).toString(16).padStart(64,'0'),
            managed:h.kind, can_close:!state.nextBusy, focused:false,
            terminal_title_stripped:h.agent+' · 手机会话 '+n,
          }
          state.nextBusy=false
          state.created.push(pane)
          panes.push(pane)
          history.set(pane.pane_id,[{role:'assistant',text:'手机会话 '+pane.pane_id}])
          const opened={paneId:pane.pane_id,terminalId:pane.terminal_id}
          if(saved&&launchState==='ready')Object.assign(saved,opened)
          return reply(cmd,JSON.stringify({...opened,pending:launchState!=='ready',state:launchState,requestId:args.requestId}))
        }
        case 'herdr_finish': {
          state.finishes.push(args)
          const index=panes.findIndex(p=>p.pane_id===paneId && p.terminal_id===terminalId)
          const p=panes[index]
          const eligible=p.agent ? p.managed&&['idle','done'].includes(p.agent_status) : p.shell&&p.shell_ready
          if(!gen || gen!==state.gen || !binding || p.can_close!==true || !eligible) {
            fail('closing a protected, busy or replaced terminal')
          }
          checkAction(cmd)
          panes.splice(index,1)
          for(const h of harnesses)for(const s of h.sessions){
            if(s.paneId===paneId && s.terminalId===terminalId)Object.assign(s,{paneId:null,terminalId:null})
          }
          return reply(cmd,undefined)
        }
        case 'herdr_preview_file':
          if(args.path==='/srv/demo/demo/notes.md'&&gen===state.gen&&paneId==='w4:pQ')return 'data:text/markdown;base64,'+btoa('# Preview')
          if(gen!==state.gen||args.path!=='/srv/demo/demo/chart.png'||!panes.some(p=>p.pane_id===paneId&&p.terminal_id===terminalId))
            fail('invalid file request')
          state.preview=args.path
          return document.createElement('canvas').toDataURL()
        case 'herdr_history': {
          const {limit,outline,around,before,after}=args
          const modes=['around','before','after'].filter(key=>args[key]!=null)
          if(!outline&&(!Number.isInteger(limit)||limit<1))fail('invalid history limit')
          if(modes.length+(outline?1:0)>1)fail('ambiguous history direction')
          const all=history.get(paneId).map(identify)
          if(state.update&&all.length){
            const key=paneId+'\n'+state.update
            if(!updates.has(key))updates.set(key,identify({role:'assistant',text:state.update}))
            all.push(updates.get(key))
          }
          state.history.push({...target,limit,outline,around,before,after})
          // StrictMode can request the outline twice. Hold every response
          // for this pane until the test releases the simulated connection.
          if(state.holdRead===paneId) {
            await new Promise(resolve=>{
              pendingReads.push(resolve)
              window.releaseRead=()=>{
                state.holdRead=''
                delete window.releaseRead
                pendingReads.splice(0).forEach(done=>done())
              }
            })
          }
          if(outline){
            if(state.outlineUnavailable)throw new Error('模拟目录读取失败')
            const prompts=all.filter(t=>t.role==='user').map(({id,text})=>({id,text}))
            return JSON.stringify({prompts,limited:false})
          }
          const mode=modes[0]
          if(mode)checkAction(mode)
          const at=mode?all.findIndex(t=>t.id===args[mode]):all.length
          if(at<0)fail('unknown or cross-pane history cursor')
          const start=mode==='around'?Math.max(0,at-Math.min(5,Math.max(0,limit-2))):
            mode==='after'?at+1:Math.max(0,at-limit)
          const end=mode==='around'||mode==='after'?Math.min(all.length,start+limit):at
          const messages=all.slice(start,end)
          return reply(mode||cmd,JSON.stringify({messages,more:start>0,newer:end<all.length,limited:false}))
        }
        case 'herdr_read': {
          state.reads.push(paneId)
          const p=panes.find(item=>item.pane_id===paneId)
          if(p.shell){
            const prompt='bash$ '
            const command=state.sends.findLast(sent=>sent.binding===binding)?.text
            if(command==='pwd')return prompt+'pwd\n'+p.cwd+'\n'+prompt
            if(command==='whoami')return prompt+'whoami\ndemo\n'+prompt
            return prompt
          }
          return '备用面板 '+paneId+'\n读取历史记录的纯文本快照。'
        }
        case 'herdr_send': {
          const p=panes.find(p=>p.pane_id===paneId)
          if(!p.agent&&(!p.shell||!p.shell_ready||!binding||args.enter!==true||/[\r\n\t]/.test(args.text))){
            fail('unsafe or misdirected shell input')
          }
          if(p.agent&&p.agent_status==='blocked'){
            throw new Error('该面板正在等待确认，请先查看原始终端')
          }
          if(state.echoSend&&args.enter)history.get(paneId).push({role:'user',text:args.text})
          state.sends.push({...target,text:args.text,enter:args.enter});return
        }
        case 'herdr_key':
          await reply(cmd,undefined)
          state.keys.push({...target,key:args.key});return
        case 'herdr_focus':
          for(const p of panes)p.focused=p.pane_id===paneId
          state.focus.push(target);return
        case 'herdr_upload':
          if(!args.data.startsWith('/9j/'))fail('unexpected image format')
          state.uploads++
          if(state.hold)await new Promise(resolve=>window.releaseUpload=resolve)
          return state.invalidPath?'/mock/bad.jpg':photoPath
        case 'herdr_write':
          if(state.gen!==gen&&state.child!==gen)fail('stale write')
          state.writes.push({gen,data:args.data});return
        case 'herdr_close':if(state.child===gen)state.child=0;else state.closes.push(gen);return
        default:fail('unexpected command '+cmd)
      }
    }
  }
}
// Drag with browser touch input. Changing scrollTop programmatically would
// miss bugs such as an overlay intercepting swipes or touch-action: none.
async function swipeHistory(page, cdp, feed, towardTop=true) {
  const box = await feed.boundingBox()
  assert(box && box.height>160, 'history must have a usable touch area')
  const touch = (type,progress) => cdp.send('Input.dispatchTouchEvent', {
    type, touchPoints: type==='touchEnd' ? [] : [{
      x: Math.round(box.x + box.width * 0.46),
      y: Math.round(box.y + box.height * (towardTop ? 0.16 + progress : 0.84 - progress)),
    }],
  })
  await touch('touchStart',0)
  for(let i=1;i<=16;i++){
    await touch('touchMove', 0.66*(1-(1-i/16)**2))
    await page.waitForTimeout(18)
  }
  await page.waitForTimeout(80)
  await touch('touchEnd')
  await page.waitForTimeout(240)
}

// Track the first fully visible message, not just the scroll bar. Prepending
// older turns necessarily changes scrollTop even if the visible text is fixed.
function anchor(feed) {
  return feed.evaluate(el=>{
    const edges = el.getBoundingClientRect()
    const row = Array.from(el.querySelectorAll('.hd-message')).find(row=>{
      const b=row.getBoundingClientRect()
      return b.top>=edges.top && b.top<edges.bottom
    })
    return {
      id:row?.dataset.turn,
      text:row?.textContent,
      y:row && row.getBoundingClientRect().top-edges.top,
      top:el.scrollTop, gap:el.scrollHeight-el.clientHeight-el.scrollTop,
    }
  })
}

async function assertAnchor(feed, before) {
  assert(before.text,'expected a message anchor')
  const offset = await feed.evaluate((el,{id,text})=>{
    const row=Array.from(el.querySelectorAll('.hd-message')).find(row=>id?row.dataset.turn===id:row.textContent===text)
    return row ? row.getBoundingClientRect().top-el.getBoundingClientRect().top : null
  },before)
  assert(offset!==null && Math.abs(offset-before.y)<12,'history jumped from '+before.y+' to '+offset)
  assert((await anchor(feed)).gap>100,'history was reset to the bottom')
}

// Simulate a worst-case startup burst while the terminal is hidden. These
// 258 queries exercise one parser turn, independent of the server defaults.
async function startupPalette(page,gen,drawer,ok) {
  const term=page.locator('.hd-chat .hd-term .xterm')
  assert.equal(await term.count(),1)
  assert(await term.isHidden())
  // xterm 5.5 defaults: 16 ANSI colors, a 6x6x6 cube, then 24 gray levels.
  const colors=[
    '2e3436','cc0000','4e9a06','c4a000','3465a4','75507b','06989a','d3d7cf',
    '555753','ef2929','8ae234','fce94f','729fcf','ad7fa8','34e2e2','eeeeec',
  ]
  const levels=['00','5f','87','af','d7','ff']
  for(const r of levels)for(const g of levels)for(const b of levels)colors.push(r+g+b)
  for(let c=8;c<=238;c+=10)colors.push(c.toString(16).padStart(2,'0').repeat(3))
  const entries=[['10','e1e8eb'],['11','101619'],...colors.map((rgb,i)=>['4;'+i,rgb])]
  assert.equal(entries.length,258)
  const osc='\x1b]',end='\x1b\\'
  const queries=entries.map(([id])=>osc+id+';?'+end).join('')
  const expected=entries.map(([id,rgb])=>osc+id+';rgb:'+rgb.match(/../g).map(c=>c+c).join('/')+end)
  await page.evaluate(data=>window.testData(data),queries)
  // Wait on the protocol itself, not elapsed time or the number of native
  // writes. A regression which disconnects must fail immediately as well.
  await page.waitForFunction(size=>{
    const s=window.testState
    return s.closes.length || s.writes.reduce((n,w)=>n+w.data.length,0)>=size
  },expected.join('').length)
  const {opens,closes,writes}=await page.evaluate(()=>window.testState)
  assert.deepEqual(closes,[],'startup color queries disconnected the hidden terminal')
  assert.deepEqual(opens.map(o=>o.gen),[gen])
  assert(await drawer.isVisible())
  assert(writes.length>0&&writes.length<=8,'expected batched color replies, got '+writes.length+' native writes')
  assert(writes.every(w=>w.gen===gen&&w.data.length>0))
  const stream=writes.map(w=>w.data).join('')
  const replies=stream.split(end)
  assert.equal(replies.pop(),'','trailing bytes after the last color response')
  assert.equal(replies.length,expected.length)
  expected.forEach((response,i)=>assert.equal(replies[i]+end,response,'wrong OSC reply '+entries[i][0]))
  // Consume only these checked protocol bytes. The input tests below still
  // catch any extra or late writes and retain their original count checks.
  await page.evaluate(n=>{window.testState.writes.splice(0,n)},writes.length)
  ok('hidden terminal returned 258 ordered OSC color replies without reconnecting, native writes = '+writes.length)
}

// A fresh WebView resets mock RPC counts and sessions, but retains the
// simulated device key. No state from these cases can mask a routing failure
// in the initial five-pane, draft, upload or reconnect tests.
async function lifecycle({page,drawer,feed,role,tap,show,read,ok,shot,view}) {
  await page.reload({waitUntil:'domcontentloaded'})
  await page.evaluate(()=>window.testState.deferNext='herdr_panes')
  await tap('连接默认会话')
  await page.waitForFunction(()=>typeof window.releaseReply==='function')
  await tap('新建会话')
  assert(await role('开始新会话').isDisabled())
  await page.evaluate(()=>window.releaseReply())
  await page.locator('.hs-parent').getByText('w4',{exact:true}).waitFor()
  assert(await role('开始新会话').isEnabled())
  await tap('返回会话列表')
  ok('workspace becomes available even if the sheet opened before the first pane list')
  const list=drawer.locator('button[data-pane-id]')
  await list.nth(4).waitFor()
  const gen=(await read()).gen
  const sheet=page.getByRole('dialog',{name:'新建与恢复'})
  const picker=kind=>sheet.locator('button[data-kind="'+kind+'"]')
  const entry=id=>sheet.locator('button[data-session-id="'+id+'"]')
  const model=sheet.getByLabel('模型',{exact:true})
  const effort=sheet.getByLabel('思考强度',{exact:true})
  async function checkDefaults(h) {
    await model.locator('option[value="'+h.models[0].id+'"]').waitFor({state:'attached'})
    assert.equal(await model.inputValue(),'')
    if(await effort.count()){
      assert.equal(await effort.inputValue(),'')
      assert(await effort.isDisabled())
    }
  }
  async function setModel(h) {
    const [large,small]=h.models
    await checkDefaults(h)
    await model.selectOption(large.id)
    const effortValues=()=>effort.locator('option').evaluateAll(options=>options.map(o=>o.value).filter(Boolean))
    assert.deepEqual(await effortValues(),large.efforts)
    const action=sheet.locator('footer button')
    assert.equal(await action.isDisabled(),large.requiresEffort,'only a model requiring effort blocks submit')
    await effort.selectOption(large.efforts.at(-1))
    assert(await action.isEnabled())
    await model.selectOption(small.id)
    assert.deepEqual(await effortValues(),small.efforts)
    assert.equal(await effort.inputValue(),'')
    await model.selectOption(large.id)
    await effort.selectOption(large.efforts.at(-1))
    return {model:large.id,effort:large.efforts.at(-1)}
  }
  const openList=async()=>{
    if(!await drawer.isVisible())await tap('打开会话列表')
    await drawer.waitFor()
  }
  const newSession=async(kind)=>{
    await openList()
    await tap('新建会话')
    await sheet.waitFor()
    assert.equal(await sheet.locator('button[data-kind]').count(),3)
    if(kind)await picker(kind).tap()
  }
  const catalog=async(h)=>{
    await newSession(h.kind)
    await tap('恢复历史')
    await entry(h.sessions[0].id).waitFor()
    assert.deepEqual((await read()).catalog.at(-1),{gen,kind:h.kind})
  }
  const manage=async(p)=>{
    await openList()
    await tap('管理会话 '+p.pane_id)
    await drawer.getByLabel('本机备注').waitFor()
  }
  const selected=async(id)=>{
    await sheet.waitFor({state:'hidden'})
    await drawer.waitFor({state:'hidden'})
    await role('选择会话').getByText(id,{exact:false}).waitFor()
  }
  const assertLaunched=async(kind,sessionId,before,settings={model:null,effort:null})=>{
    await page.waitForFunction(n=>window.testState.created.length>n,before)
    const {created,launches}=await read()
    assert.equal(created.length,before+1)
    assert.match(launches.at(-1).requestId,/^[a-f0-9]{32}$/)
    assert.deepEqual(launches.at(-1),{gen,kind,sessionId,workspaceId:'w4',requestId:created.at(-1).requestId,...settings})
    const pane=created.at(-1)
    await selected(pane.pane_id)
    await feed.getByText('手机会话 '+pane.pane_id,{exact:true}).waitFor()
    return pane
  }
  // Show the same close entry for every pane, but never let this phone
  // close a pre-existing agent, even when that agent is idle.
  await manage(codex)
  await show('关闭终端')
  assert(await role('关闭终端').isDisabled())
  await drawer.getByText(/\/exit/).waitFor()
  await tap('取消')
  await page.setViewportSize({width:320,height:640})
  await newSession()
  await checkDefaults(harnesses[2])
  await view('new-session',320,640)
  await tap('开始新会话')
  const first=await assertLaunched('cx',null,0)
  await manage(first)
  await tap('关闭终端')
  await show('确认关闭')
  await shot('close-confirm')
  await tap('取消')
  assert.equal((await read()).finishes.length,0)
  if(await drawer.getByLabel('本机备注').isVisible())await tap('取消')
  await manage(first)
  await tap('关闭终端')
  await tap('确认关闭')
  await drawer.locator('button[data-pane-id="'+first.pane_id+'"]').waitFor({state:'detached'})
  const closed=await read()
  assert.deepEqual(closed.finishes,[{gen,paneId:first.pane_id,terminalId:first.terminal_id,binding:first.binding}])
  await openList()
  assert.deepEqual(await list.evaluateAll(items=>items.map(b=>b.dataset.paneId).sort()),panes.map(p=>p.pane_id).sort())
  ok('default Codex launch, private close confirmation, cancel and legacy-pane protection')

  // A late Claude response must not replace a newly selected AGY model.
  await page.setViewportSize({width:390,height:844})
  await newSession()
  await checkDefaults(harnesses[2])
  await page.evaluate(()=>window.testState.deferNext='herdr_models')
  await picker('cc').tap()
  await page.waitForFunction(()=>typeof window.releaseReply==='function')
  await picker('gm').tap()
  const selectedModel=await setModel(harnesses[0])
  await page.evaluate(()=>window.releaseReply())
  await page.waitForFunction(()=>typeof window.releaseReply==='undefined')
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
  assert.equal(await model.inputValue(),selectedModel.model)
  assert.equal(await effort.inputValue(),selectedModel.effort)
  await page.evaluate(()=>window.testState.rejectNext='herdr_catalog')
  await tap('恢复历史')
  await sheet.getByRole('alert').filter({hasText:'模拟操作失败'}).waitFor()
  await tap('刷新历史')
  await entry(harnesses[0].sessions[1].id).waitFor()
  await tap('返回会话列表')
  assert.equal((await read()).launches.length,1)
  ok('stale model reply, required AGY effort, catalog failure and explicit refresh')

  await page.evaluate(()=>window.testState.fallback=true)
  await newSession('gm')
  await sheet.getByText(/AGY 在线清单暂不可用/).waitFor()
  await checkDefaults(harnesses[0])
  await model.selectOption('gemini-pro-orchestrator')
  assert(await effort.isDisabled())
  assert(await role('开始新会话').isEnabled())
  await tap('返回会话列表')
  await page.evaluate(()=>window.testState.fallback=false)
  await newSession('gm')
  await checkDefaults(harnesses[0])
  assert.equal(await sheet.getByText(/AGY 在线清单暂不可用/).count(),0)
  await model.selectOption('claude-opus-5-5')
  assert(await role('开始新会话').isDisabled())
  assert.deepEqual(await effort.locator('option').evaluateAll(rows=>rows.map(r=>r.value)),['','low','medium','high'])
  await effort.selectOption('high')
  await page.locator('.hd-note').waitFor({state:'hidden'})
  await shot('agy-claude')
  const startCount=(await read()).created.length
  await tap('开始新会话')
  await assertLaunched('gm',null,startCount,{model:'claude-opus-5-5',effort:'high'})
  ok('AGY dynamic Claude model and effort, effortless model, fallback disclosure')

  await catalog(harnesses[0])
  const previousId=harnesses[0].sessions[2].id
  const launchCount=(await read()).launches.length
  await page.evaluate(()=>window.testFixtures.panes[2].sessionId='40000000-1234-4abc-8123-000000000000')
  await entry(previousId).tap()
  await sheet.getByRole('alert').filter({hasText:'会话 ID'}).waitFor()
  assert.equal((await read()).launches.length,launchCount)
  await page.evaluate(id=>window.testFixtures.panes[2].sessionId=id,previousId)
  await tap('返回会话列表')
  ok('recheck live history ID before jumping to a previously open session')

  for(const h of harnesses) {
    const [sameTitle,saved,opened,external]=h.sessions
    const before=await read()
    if(h.kind!=='cx'){
      if(h.kind==='cc')await page.evaluate(()=>window.testState.nextBusy=true)
      await newSession(h.kind)
      if(h.kind==='gm'){
        await setModel(h)
        await picker('cc').tap()
        await checkDefaults(harnesses[1])
        await picker('gm').tap()
      }
      const settings=await setModel(h)
      await shot('model-'+h.kind)
      await tap('开始新会话')
      const fresh=await assertLaunched(h.kind,null,before.created.length,settings)
      if(h.kind==='cc'){
        await manage(fresh)
        assert(await role('关闭终端').isDisabled(),'busy mobile terminal cannot be closed')
        await tap('取消')
        assert.equal((await read()).finishes.length,1)
      }
    }
    const count=(await read()).launches.length
    await catalog(h)
    assert(await entry(external.id).isDisabled(),'a busy process without a known pane must not launch twice')
    await entry(opened.id).tap()
    await selected(opened.paneId)
    assert.equal((await read()).launches.length,count)
    assert.equal((await read()).focus.length,0)
    await catalog(h)
    const search=sheet.getByLabel('搜索历史')
    await search.fill('重复标题')
    assert.equal(await sheet.locator('button[data-session-id]').count(),2)
    await entry(sameTitle.id).waitFor()
    await entry(saved.id).tap()
    const settings=await setModel(h)
    if(h.kind==='gm')await shot('recover-history')
    const previous=(await read()).created.length
    await tap('恢复选中会话')
    const resumed=await assertLaunched(h.kind,saved.id,previous,settings)
    assert.equal((await read()).launches.length,count+1)
    // The same UUID now belongs to an open pane. Reopening must navigate
    // there without launching or sending anything into the active PTY.
    await catalog(h)
    await entry(saved.id).tap()
    await selected(resumed.pane_id)
    assert.equal((await read()).launches.length,count+1)
    ok(h.kind+' model and effort, direct jump, same-title UUID selection and resume without duplication')
  }

  const status=drawer.locator('.hs-status')
  await newSession('cx')
  await page.evaluate(()=>window.testState.nextState='not_sent')
  await tap('开始新会话')
  await status.getByText(/启动命令未发送/).waitFor()
  assert(await role('新建会话').isDisabled())
  await tap('已核对终端')
  await newSession('gm')
  await page.evaluate(()=>window.testState.nextState='unconfirmed')
  await tap('开始新会话')
  await status.getByText(/正在核对/).waitFor()
  assert(await role('新建会话').isDisabled())
  await page.evaluate(()=>{
    const p=window.testState.created.at(-1)
    Object.assign(p,{launchState:'ready',agent:'agy'})
  })
  await status.getByText('已启动',{exact:true}).waitFor()
  await tap('知道了')
  ok('not-sent launch and pending-to-ready transition require explicit acknowledgement without replay')

  await newSession('gm')
  const prior=(await read()).launches.length
  await page.evaluate(()=>window.testState.rejectNext='herdr_launch')
  await tap('开始新会话')
  await page.getByText(/模拟操作失败/).first().waitFor()
  assert.equal((await read()).launches.length,prior+1)
  await shot('launch-error')
  assert(await role('新建会话').isDisabled())
  await status.getByText('无法确认启动结果',{exact:true}).waitFor({timeout:12000})
  await shot('launch-unknown')
  await tap('已核对终端')
  await newSession('cc')
  await page.evaluate(()=>{
    window.testState.deferNext='herdr_launch'
    window.testState.nextState='not_sent'
  })
  await tap('开始新会话')
  await page.waitForFunction(()=>typeof window.releaseReply==='function')
  assert(await sheet.locator('footer button').isDisabled())
  await page.evaluate(()=>window.__herdrBack())
  assert(await sheet.isVisible())
  await page.evaluate(()=>window.testEvent('closed',{gen:window.testState.gen,error:'测试启动期间掉线'}))
  await page.waitForFunction(old=>window.testState.gen>old,gen)
  await status.getByText(/正在核对/).waitFor()
  await page.waitForTimeout(550)
  await page.evaluate(()=>{
    // The shell existed before the harness started. The launch receipt is
    // from the previous connection and cannot override this fresh list.
    Object.assign(window.testState.created.at(-1),{agent:'claude',launchState:'ready'})
    window.releaseReply()
  })
  await status.getByText('已启动',{exact:true}).waitFor()
  await shot('launch-recovered')
  assert(await role('新建会话').isDisabled())
  await tap('知道了')
  assert(await role('新建会话').isEnabled())
  const final=await read()
  assert.equal(final.launches.length,prior+2,'lost launch acknowledgment was replayed')
  assert.equal(final.finishes.length,1)
  assert.equal(final.writes.length+final.sends.length+final.keys.length,0)
  assert.deepEqual(final.errors,[])
  ok('launch rejection, lost acknowledgment, reconnect without replay or raw terminal input')
}

async function outputs({page,drawer,feed,role,tap,show,read,ok,select,input,shot}){
  await page.reload({waitUntil:'domcontentloaded'})
  await tap('连接默认会话')
  await drawer.waitFor()
  await page.evaluate(()=>testFixtures.history.get('w4:pQ').push({role:'assistant',
    text:'本周有三个重点。先看分组结果，再确认细节。\n\n![报告图片](./chart.png)\n\n[查看说明](file:///srv/demo/demo/notes.md)\n\n```html\n<style>details[open]{padding:13px}</style><details><summary>展开结果</summary>73%</details>\n```'}))
  await select(codex)
  await input.fill('我的草稿')
  await tap('选择图片')
  await show('移除图片 1')
  const line=feed.getByText('本周有三个重点。',{exact:false})
  await line.scrollIntoViewIfNeeded()
  await line.evaluate(el=>{
    const range=document.createRange()
    range.setStart(el.firstChild,0)
    range.setEnd(el.firstChild,8)
    getSelection().removeAllRanges()
    getSelection().addRange(range)
  })
  await show('引用')
  await shot('quote')
  await tap('引用')
  assert.equal(await input.inputValue(),'我的草稿\n> 本周有三个重点。\n\n')
  assert(await role('移除图片 1').isVisible())
  await shot('draft-quote')
  await tap('撤销引用')
  assert.equal(await input.inputValue(),'我的草稿')
  assert.equal(await role('选段引用').count(),0)
  assert.equal((await read()).preview,undefined)
  await feed.getByRole('link',{name:'查看说明'}).tap()
  await page.locator('.hd-document').filter({hasText:'# Preview'}).waitFor()
  await tap('保存到本地')
  assert.equal((await read()).saved.name,'notes.md')
  await shot('document')
  await tap('关闭预览')
  await tap('预览图片 chart.png')
  await tap('放大图片')
  await tap('保存到本地')
  assert.equal((await read()).saved.name,'chart.png')
  await tap('关闭预览')
  await tap('预览网页 片段 1.html')
  const frame=page.frameLocator('iframe')
  await frame.locator('summary').tap()
  await frame.getByText('73%').waitFor()
  assert.equal(await frame.locator('details').evaluate(el=>getComputedStyle(el).paddingTop),'13px')
  await shot('offline-report')
  assert.equal(await page.evaluate(()=>window.__herdrBack()),'hint')
  await page.locator('dialog').waitFor({state:'detached'})
  assert.equal((await read()).sends.length+(await read()).writes.length,0)
  assert.deepEqual((await read()).errors,[])
  ok('selected text, undo, image preview and save, offline interactive HTML and Android back')
}

async function directTerminal({page,drawer,feed,role,tap,show,read,ok,select,input,shot}) {
  await page.reload({waitUntil:'domcontentloaded'})
  await tap('连接默认会话')
  await drawer.waitFor()
  await select(codex)
  await input.fill('保留我的聊天草稿')
  await feed.evaluate(el=>{el.scrollTop=el.scrollHeight/2})
  await show('回到最新')
  await page.evaluate(()=>{
    Object.assign(testFixtures.panes[0],{binding:null,sessionId:null,identityReason:'会话未确认'})
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await page.getByText(/会话未确认 · 查看只读终端/).waitFor()
  await page.evaluate(()=>{testFixtures.listMode='malformed'})
  await tap('打开会话列表')
  await drawer.locator('.hd-list [role=alert]').waitFor()
  const top=await feed.evaluate(el=>el.scrollTop)
  await tap('Herdr 终端')
  await show('终端键盘')
  await page.locator('.hd-direct-host').filter({hasText:'demo@server.test:22'}).waitFor()
  const enter=await role('回车').boundingBox()
  assert(enter&&enter.x+enter.width<=page.viewportSize().width,'Enter must be reachable without scrolling')
  assert(!await feed.isVisible())
  assert(!await role('选择图片').isVisible())
  assert.equal(await input.inputValue(),'')
  await page.evaluate(()=>window.testData('Herdr: Continue? [y/n]'))
  await page.locator('.xterm-rows').filter({hasText:'Continue?'}).waitFor()
  assert.equal((await read()).writes.length,0)
  await shot('herdr-direct')
  await tap('下')
  await tap('回车')
  await tap('Herdr 快捷操作')
  await page.getByRole('button',{name:/下个面板/}).tap()
  await input.fill('继续')
  await tap('发送并回车')
  await page.waitForFunction(()=>window.testState.writes.length===4)
  assert.deepEqual((await read()).writes.map(w=>w.data),['\x1b[B','\r','\x02\t','继续\r'])
  await page.evaluate(()=>{testFixtures.listMode=''})
  await tap('返回对话')
  await feed.waitFor()
  assert.equal(await input.inputValue(),'保留我的聊天草稿')
  assert(await input.isEditable())
  assert(await role("发送并回车").isDisabled())
  assert(Math.abs(await feed.evaluate(el=>el.scrollTop)-top)<2,'return must keep reading position')

  await page.evaluate(()=>{testFixtures.listMode='empty'})
  await tap('打开会话列表')
  await drawer.getByText(/没有运行中的面板/).waitFor()
  await tap('Herdr 终端')
  await tap('Esc')
  await page.waitForFunction(()=>window.testState.writes.length===5)
  const state=await read()
  assert.equal(state.writes.at(-1).data,'\x1b')
  assert.equal(state.focus.length+state.checks.length+state.sends.length+state.keys.length,0)
  await tap('返回对话')
  await drawer.waitFor()
  await tap('Herdr 终端')
  await input.fill('这条终端输入不能带到下个连接')
  await page.evaluate(()=>window.testEvent('closed',{gen:window.testState.gen,error:'模拟断网'}))
  await page.waitForFunction(()=>window.testState.opens.length===2)
  await show('打开会话列表')
  assert(!await role('终端键盘').isVisible())
  if(!await drawer.isVisible())await tap('打开会话列表')
  await tap('Herdr 终端')
  assert.equal(await input.inputValue(),'')
  assert.equal((await read()).writes.length,5,'direct writes cannot be replayed')
  ok('independent Herdr keyboard works despite unresolved binding, malformed list or empty workspace')
}

async function identityRecovery({page,drawer,feed,role,tap,show,read,ok,select,input,shot}) {
  await page.reload({waitUntil:'domcontentloaded'})
  await tap('连接默认会话')
  await drawer.waitFor()
  await select(codex)
  await input.fill('只属于这条对话')
  await tap('选择图片')
  await show('移除图片 1')
  await page.evaluate(()=>{
    Object.assign(testFixtures.panes[0],{binding:null,focused:false,sessionId:null,identityReason:'暂时没有匹配的会话'})
    testFixtures.panes[1].focused=true
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await page.getByText(/暂时没有匹配的会话 · 查看只读终端/).waitFor()
  assert(!await drawer.isVisible())
  assert(await input.evaluate(el=>!el.readOnly))
  assert(await role('发送并回车').isDisabled())
  assert(await role('移除图片 1').isDisabled())
  assert.equal(await input.inputValue(),'只属于这条对话')
  assert.equal(await feed.locator('.hd-snapshot').count(),0)
  await shot('identity-refresh')
  await tap('切换到终端')
  await show('返回对话')
  assert.equal((await read()).attaches.at(-1).target.binding,null)
  await tap('返回对话')
  await page.locator('.hd-rechecking').waitFor()
  await page.evaluate(()=>{testState.ask={paneId:testFixtures.panes[0].pane_id,token:'a'.repeat(64),title:'先检查哪一端？',options:['桌面端','手机端','两端都检查'],selected:0,hint:'Enter to select · Esc to cancel',screen:'先检查哪一端？'}})
  await tap('刷新')
  const card=page.getByRole('region',{name:'待回答的问题'})
  await card.getByText('手机端').tap()
  await card.locator('[aria-pressed=true]').filter({hasText:'手机端'}).waitFor()
  await shot('question')
  await page.setViewportSize({width:320,height:640})
  await card.getByRole('button',{name:'更多',exact:true}).tap()
  await card.getByText('空格',{exact:true}).waitFor()
  assert(await card.evaluate(el=>Array.from(el.querySelectorAll('button')).every(btn=>btn.getBoundingClientRect().right<=innerWidth)))
  await shot('question-small')
  await page.setViewportSize({width:390,height:844})
  await tap('确认选择')
  await card.waitFor({state:'detached'})
  const answers=(await read()).answers
  assert.deepEqual(answers.map(a=>a.value),[1,'enter'])
  assert(answers.every(a=>a.target.binding===null&&a.target.paneId===codex.pane_id))
  assert.equal(await input.inputValue(),'只属于这条对话')
  await page.evaluate(()=>{testState.ask={paneId:testFixtures.panes[0].pane_id,mode:'queued',token:'d'.repeat(64),title:'先验证哪个平台？',options:['桌面端','Android'],selected:-1,hint:'',screen:''}})
  await tap('刷新')
  await card.getByText('先验证哪个平台？').waitFor()
  await input.fill('提问时继续编辑草稿')
  await shot('queued')
  await card.getByText('Android',{exact:true}).tap()
  await card.locator('[aria-pressed=true]').filter({hasText:'Android'}).waitFor()
  await shot('expanded')
  assert.deepEqual((await read()).answers.slice(2).map(a=>a.value),['open',1])
  await tap('确认选择')
  await card.waitFor({state:'detached'})
  assert.equal(await input.inputValue(),'提问时继续编辑草稿')
  await input.fill('只属于这条对话')
  ok('async question preview, separate navigation and confirmation with draft preserved')
  await page.evaluate(()=>{testState.ask={paneId:testFixtures.panes[0].pane_id,token:'d'.repeat(64),title:'允许执行以下命令吗？\n  git push origin main\n\n项目目录 ./demo\n请核对操作范围\n确认后将执行',options:['允许一次','始终允许','拒绝'],selected:0,hint:'Enter to confirm',screen:'权限请求'}})
  await tap('刷新')
  await card.locator('.hd-q-body > pre').filter({hasText:'git push origin main'}).waitFor()
  await shot('permission')
  await page.evaluate(()=>{testState.ask=null})
  await tap('刷新')
  await card.waitFor({state:'detached'})
  ok('live menu without transcript identity, full permission prompt, deliberate selection and confirmation')
  await page.locator('.hd-rechecking').tap()
  await page.locator('.hd-readonly pre').filter({hasText:'备用面板 w4:pQ'}).waitFor()
  await shot('readonly-terminal')
  await page.evaluate(p=>Object.assign(testFixtures.panes[0],p,{focused:false,agent_status:'blocked'}),codex)
  await feed.getByText('等待确认，打开终端查看',{exact:true}).waitFor({timeout:9500})
  await page.locator('.hd-current [data-state=blocked]').waitFor()
  assert.match(await page.locator('.hd-current').innerText(),/等待回答/)
  assert.equal(await page.locator('.hd-readonly').count(),0)
  assert.equal(await input.inputValue(),'只属于这条对话')
  assert(await role('移除图片 1').isEnabled())
  await tap('发送并回车')
  await page.getByText(/该面板正在等待确认/).waitFor()
  const state=await read()
  assert.deepEqual(state.errors,[])
  assert.equal(state.sends.length+state.writes.length+state.focus.length+state.keys.length+state.uploads,0)
  await tap('等待确认，打开终端查看')
  await show('终端键盘')
  assert.equal((await read()).attaches.at(-1).target.binding,codex.binding)
  await page.evaluate(()=>window.testData('Continue? [y/n]'))
  await tap('下')
  await tap('回车')
  await tap('Esc')
  await page.waitForFunction(()=>testState.writes.length===3)
  assert.deepEqual((await read()).writes.map(w=>w.data),['\x1b[B','\r','\x1b'])
  await shot('answer-options')
  assert.equal(await input.inputValue(),'')
  await tap('返回对话')
  assert.equal(await input.inputValue(),'只属于这条对话')
  ok('identity flap preserves draft and attachment, read-only preview never writes and confirmed questions enter the correct PTY')

  await page.reload({waitUntil:'domcontentloaded'})
  await tap('连接默认会话')
  await drawer.waitFor()
  await select(codex)
  const binding='b'.repeat(64)
  await page.evaluate(binding=>{
    // Change only the conversation on the next list read. Another device
    // takes focus, while Codex keeps its process, pane and terminal.
    const ipc=window.__TAURI_INTERNALS__, invoke=ipc.invoke
    ipc.invoke=(cmd,args)=>{
      if(cmd==='herdr_panes'&&!args.probe&&testState.sends.at(-1)?.text==='/new'){
        ipc.invoke=invoke
        const {panes,history}=testFixtures
        Object.assign(panes[0],{binding,sessionId:'90000000-1234-4abc-8123-000000000001',focused:false})
        panes[1].focused=true
        history.set(panes[0].pane_id,[{role:'assistant',text:'新对话的回答'}])
      }
      return invoke(cmd,args)
    }
  },binding)
  await input.fill('/new')
  await tap('发送并回车')
  await feed.getByText('新对话的回答',{exact:true}).waitFor()
  assert(!await drawer.isVisible())
  assert.equal(await feed.locator('.hd-message').count(),1)
  assert.equal(await input.inputValue(),'')
  await input.fill('发给新对话')
  await tap('发送并回车')
  await page.waitForFunction(()=>testState.sends.length===2)
  const sent=await read()
  assert.deepEqual(sent.sends.map(s=>[s.paneId,s.terminalId,s.binding,s.text,s.enter]),[
    [codex.pane_id,codex.terminal_id,codex.binding,'/new',true],
    [codex.pane_id,codex.terminal_id,binding,'发给新对话',true],
  ])
  assert.equal(sent.writes.length+sent.focus.length+sent.launches.length,0)
  ok('Android /new follows the new Codex session without opening the drawer or switching to the focused pane')
}

// Port the 0.3.0 race reproductions to real taps and delayed backend replies.
async function races({page,drawer,feed,role,tap,show,read,ok,select,input}) {
  await page.reload({waitUntil:'domcontentloaded'})
  await tap('连接默认会话')
  await drawer.waitFor()
  await select(agy2)
  await page.evaluate(()=>{
    for(const turn of window.testFixtures.history.get('w4:pE')){
      if(turn.role==='user')turn.text='继续'
    }
  })
  await tap('刷新')
  await feed.getByText('继续',{exact:true}).first().waitFor()
  await role('加载更早').scrollIntoViewIfNeeded()
  await page.waitForTimeout(150)
  const before=await feed.evaluate(el=>{
    const top=el.getBoundingClientRect().top
    const row=Array.from(el.querySelectorAll('.hd-message.assistant')).find(row=>row.getBoundingClientRect().top>=top)
    return {text:row.textContent,y:row.getBoundingClientRect().top-top}
  })
  await tap('加载更早')
  await page.waitForFunction(()=>document.querySelectorAll('.hd-message').length>36)
  await page.waitForTimeout(180)
  await assertAnchor(feed,before)
  ok('repeated user prompts retain the same visible reply when loading earlier messages')

  await tap('更多按键')
  await page.evaluate(()=>window.testState.deferNext='herdr_key')
  await tap('↓')
  await page.waitForFunction(()=>!!window.releaseReply)
  const queued=await role('回车').isEnabled()
  if(queued)await tap('回车')
  assert.deepEqual((await read()).keys,[],'Enter overtook a held direction key')
  await page.evaluate(()=>window.releaseReply())
  if(!queued)await tap('回车')
  await page.waitForFunction(()=>window.testState.keys.length===2)
  assert.deepEqual((await read()).keys.map(k=>k.key),['down','enter'])
  ok('direction and confirmation keys are applied in order')

  await tap('切换到终端')
  await show('返回对话')
  await input.fill('仅发给 w4:pE')
  assert.equal(await role('选择图片').count(),0,'full terminal never uploads to an inferred target')
  await tap('返回对话')
  await select(agy3)
  await tap('切换到终端')
  await show('返回对话')
  assert.equal(await input.inputValue(),'')
  assert.equal(await role('移除图片 1').count(),0)
  await input.fill('只给 w4:pC')
  await tap('发送并回车')
  await page.waitForFunction(()=>window.testState.writes.length===1)
  assert.equal((await read()).writes[0].data,'只给 w4:pC\r')
  assert.equal((await read()).attaches.at(-1).target.paneId,agy3.pane_id)
  assert.equal((await read()).writes.at(-1).gen,(await read()).child)
  await tap('返回对话')
  ok('isolated terminal drafts, focus verification and one combined PTY write')

  await select(agy2,false)
  await input.fill('仅发给原 AGY')
  await tap('选择图片')
  await show('移除图片 1')
  await page.evaluate(()=>window.testState.hold=true)
  await tap('发送并回车')
  await page.waitForFunction(()=>!!window.releaseUpload)
  await page.evaluate(()=>{
    const p=window.testFixtures.panes[2]
    // A new process is using the exact same Herdr pane and terminal.
    Object.assign(p,{agent:'claude',binding:'a'.repeat(64),processBinding:'b'.repeat(64),
      sessionId:'80000000-1234-4abc-8123-000000000000'})
    window.testFixtures.history.set(p.pane_id,[{role:'assistant',text:'新助手'}])
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await drawer.waitFor()
  assert(await role('新建会话').isDisabled())
  assert(await role('历史会话').isDisabled())
  await page.evaluate(()=>window.releaseUpload())
  await select(agy2,false)
  await feed.getByText('新助手',{exact:true}).waitFor()
  assert.equal(await input.inputValue(),'')
  assert.equal(await role('移除图片 1').count(),0)
  assert.equal((await read()).sends.length,0)
  assert.equal((await read()).launches.length,0)
  ok('replaced agent cannot receive an in-flight upload or trigger another launch')

  await tap('打开会话列表')
  await tap('新建会话')
  await tap('开始新会话')
  await feed.getByText('手机会话 w4:pM1',{exact:true}).waitFor()
  await tap('打开会话列表')
  await tap('管理会话 w4:pM1')
  await tap('关闭终端')
  await page.evaluate(()=>window.testState.deferNext='herdr_finish')
  await tap('确认关闭')
  await page.waitForFunction(()=>!!window.releaseReply)
  const old=(await read()).gen
  // No render in between. The old callback must already be invalid, even
  // though React may still display the old drawer when the reply arrives.
  await page.evaluate(()=>{
    window.testEvent('closed',{gen:window.testState.gen,error:'关闭时掉线'})
    window.releaseReply()
  })
  await page.waitForFunction(g=>window.testState.gen>g,old)
  await drawer.waitFor()
  await page.waitForTimeout(180)
  assert.equal(await page.getByText(/已关闭终端/).count(),0)
  assert.equal((await read()).finishes.length,1)
  assert.deepEqual((await read()).errors,[])
  ok('a close reply from a previous connection cannot refresh or notify the new one')
}

// Exiting an agent replaces its process, not the Herdr pane or terminal.
// Exercise both a pre-existing terminal and one launched by this phone.
async function shells({page,drawer,feed,role,tap,show,select,input,read,shot,view,ok}) {
  await page.reload({waitUntil:'domcontentloaded'})
  await tap('连接默认会话')
  await drawer.waitFor()
  const gen=(await read()).gen
  const target=p=>({gen,paneId:p.pane_id,terminalId:p.terminal_id,binding:p.binding})
  const row=p=>drawer.locator('button[data-pane-id="'+p.pane_id+'"]')
  const manage=async p=>{
    if(!await drawer.isVisible())await tap('打开会话列表')
    await tap('管理会话 '+p.pane_id)
    await show('关闭终端')
  }
  const send=async(p,text)=>{
    const n=(await read()).sends.length
    await input.fill(text)
    await tap('发送并回车')
    await page.waitForFunction(()=>document.querySelector('.hd-compose textarea')?.value===''&&!document.querySelector('.hd-job'))
    assert.deepEqual((await read()).sends.slice(n),[{...target(p),text,enter:true}])
  }
  const replaceWithShell=async(p,localExit=false)=>{
    if(!localExit){
      await tap('打开会话列表')
      await row(p).waitFor()
    }
    const shell=await page.evaluate(({id,localExit})=>{
      const current=window.testFixtures.panes.find(p=>p.pane_id===id)
      const pane=localExit?{...current}:current
      delete pane.agent
      delete pane.agent_status
      delete pane.sessionId
      if(pane.managed)pane.launchState='unconfirmed'
      const binding=(pane.managed?'e':'d').repeat(64)
      Object.assign(pane,{binding,processBinding:binding,shell:true,shell_ready:true,can_close:true,
        terminal_title_stripped:'Bash · '+id})
      if(localExit)window.testFixtures.afterExit=pane
      return pane
    },{id:p.pane_id,localExit})
    assert.notEqual(shell.binding,p.binding)
    if(localExit){
      // The phone should discover Bash after /exit without opening the drawer.
      await send(p,'/exit')
    }else{
      // A desktop-side exit must also keep this terminal selected.
      await tap('刷新列表')
      await row(shell).getByText(shell.terminal_title_stripped,{exact:true}).waitFor()
      await tap('关闭会话列表')
    }
    await role('选择会话').getByText(shell.pane_id,{exact:false}).waitFor()
    await feed.locator('.hd-snapshot').filter({hasText:'bash$'}).waitFor()
    assert(!await drawer.isVisible())
    await input.waitFor()
    assert.equal(await input.inputValue(),'')
    assert.equal(await role('发送并回车').innerText(),'执行')
    for(const control of ['语音输入','选择图片','仅粘贴，不回车','移除图片 1'])assert.equal(await role(control).count(),0)
    return shell
  }

  await select(agy3)
  const makefile='check:\n\t@echo ok'
  await input.fill(makefile)
  await tap('仅粘贴，不回车')
  await page.getByText(/仅粘贴时不支持 Tab/).waitFor()
  assert.equal((await read()).sends.length,0)
  assert.equal(await input.inputValue(),makefile)
  await send(agy3,makefile)
  const shell=await replaceWithShell(agy3,true)
  await input.fill('pwd')
  assert.equal(await role('仅粘贴，不回车').count(),0)
  await view('shell-narrow',320,640)
  await view('shell-command',390,844)
  await send(shell,'pwd')
  await feed.locator('.hd-snapshot').filter({hasText:shell.cwd}).waitFor()
  await shot('shell-output')
  await input.fill('pwd\nwhoami')
  if(await role('发送并回车').isEnabled()){
    await tap('发送并回车')
    await page.getByText(/只能发送单行命令/).waitFor()
    await page.locator('.hd-note').waitFor({state:'hidden'})
  }
  await input.fill('echo\tunsafe')
  await tap('发送并回车')
  await page.getByText(/只能发送单行命令/).waitFor()
  assert.equal((await read()).sends.length,3,'a shell draft with newline or Tab must never reach the backend')
  await input.fill('')
  const direct=await read()
  assert.equal(direct.focus.length+direct.keys.length+direct.writes.length+direct.uploads,0)
  assert(!direct.history.some(t=>t.binding===shell.binding),'a shell cannot have an agent transcript')
  ok('/exit switches to a new shell binding, single-line input stays on its target without changing focus')

  await tap('切换到终端')
  await show('返回对话')
  assert.deepEqual((await read()).focus,[target(shell)])
  assert.deepEqual((await read()).checks.at(-1),{...target(shell),focused:true})
  await input.fill('pwd')
  await tap('发送并回车')
  await page.waitForFunction(()=>window.testState.writes.length===1)
  assert.deepEqual((await read()).writes,[{gen,data:'pwd\r'}])
  await tap('返回对话')
  ok('raw terminal entry focuses and verifies the non-agent pane before writing')

  await manage(shell)
  await tap('关闭终端')
  assert(await role('确认关闭').isEnabled())
  // A command can start on the computer while the confirmation is open.
  const reason='终端正在运行任务，请稍后再试'
  await page.evaluate(({id,reason})=>{
    const p=window.testFixtures.panes.find(p=>p.pane_id===id)
    Object.assign(p,{can_close:false,shell_ready:false,close_reason:reason})
    document.dispatchEvent(new Event('visibilitychange'))
  },{id:shell.pane_id,reason})
  await drawer.locator('button:disabled').filter({hasText:'确认关闭'}).waitFor()
  await tap('取消')
  if(!await role('关闭终端').isVisible())await manage(shell)
  assert(await role('关闭终端').isDisabled())
  await drawer.getByText(reason,{exact:false}).waitFor()
  await shot('shell-protected')
  await tap('取消')
  assert.equal((await read()).finishes.length,0)
  await select(shell,false)
  await feed.locator('.hd-snapshot').filter({hasText:'bash$'}).waitFor()
  assert(!await input.isVisible()||!await input.isEditable())
  await show('打开原始终端操作')
  await tap('打开会话列表')
  const split='当前标签包含多个分屏'
  await page.evaluate(({id,split})=>{
    const p=window.testFixtures.panes.find(p=>p.pane_id===id)
    Object.assign(p,{shell_ready:true,can_close:false,close_reason:split})
  },{id:shell.pane_id,split})
  await tap('刷新列表')
  await manage(shell)
  assert(await role('关闭终端').isDisabled())
  await drawer.getByText(split,{exact:false}).waitFor()
  await tap('取消')
  await page.evaluate(id=>{
    const p=window.testFixtures.panes.find(p=>p.pane_id===id)
    Object.assign(p,{can_close:true,shell_ready:true})
    delete p.close_reason
  },shell.pane_id)
  await tap('刷新列表')
  await manage(shell)
  await tap('关闭终端')
  await shot('shell-close')
  await tap('确认关闭')
  await row(shell).waitFor({state:'detached'})
  assert.deepEqual((await read()).finishes,[target(shell)])
  ok('busy or split shells prevent closure and show why, standalone idle shells can close')

  await tap('新建会话')
  await tap('开始新会话')
  await feed.getByText('手机会话 w4:pM1',{exact:true}).waitFor()
  const mobile=(await read()).created[0]
  await input.fill('旧助手的未发草稿')
  await tap('选择图片')
  await show('移除图片 1')
  const returned=await replaceWithShell(mobile)
  await send(returned,'whoami')
  await feed.locator('.hd-snapshot').filter({hasText:'whoami'}).waitFor()
  await manage(returned)
  await tap('关闭终端')
  await tap('确认关闭')
  await row(returned).waitFor({state:'detached'})
  const final=await read()
  assert.deepEqual(final.finishes,[target(shell),target(returned)])
  assert.equal(final.uploads,0)
  assert.equal(final.focus.length,1)
  assert.equal(final.writes.length,1)
  assert.equal(final.sends.length,4)
  assert.deepEqual(final.errors,[])
  ok('mobile-launched agent leaves a usable, closable shell without inheriting old text or photos')
}

async function dragByTouch(cdp,source,target,end='touchEnd') {
  await source.scrollIntoViewIfNeeded()
  await target.scrollIntoViewIfNeeded()
  for(const control of [source,target])assert(await control.evaluate(el=>{
    const box=el.getBoundingClientRect()
    return el.contains(document.elementFromPoint(box.x+box.width/2,box.y+box.height/2))
  }),'both ends of a touch drag must be visible')
  const a=await source.boundingBox(), b=await target.boundingBox()
  const x=a.x+a.width/2, y=a.y+a.height/2
  for(let i=0;i<=8;i++){
    await cdp.send('Input.dispatchTouchEvent',{type:i?'touchMove':'touchStart',
      touchPoints:[{x:x+(b.x+b.width/2-x)*i/8,y:y+(b.y+b.height/2-y)*i/8}]})
  }
  await cdp.send('Input.dispatchTouchEvent',{type:end,touchPoints:[]})
}

function swapSidebarPrefs(page,restore={}) {
  return page.evaluate(restore=>{
    const saved={}
    for(const key of Object.keys(localStorage))if(/^herdr\.(pin|order|projects)\./.test(key)){
      saved[key]=localStorage[key]
      localStorage.removeItem(key)
    }
    Object.assign(localStorage,restore)
    return saved
  },restore)
}

async function sidebarTouchOrder({page,drawer,cdp,tap,read,ok}) {
  const viewport=page.viewportSize()
  const prefs=await swapSidebarPrefs(page)
  const rows=drawer.locator('button[data-pane-id]')
  const list=drawer.locator('.hd-list')
  const order=()=>rows.evaluateAll(nodes=>nodes.map(el=>el.dataset.paneId))
  const connect=async()=>{
    await page.reload({waitUntil:'domcontentloaded'})
    await tap('连接默认会话')
    await rows.nth(4).waitFor()
    await drawer.evaluate(el=>Promise.all(el.getAnimations().map(a=>a.finished)))
  }
  const drag=async(from,to,end='touchEnd')=>{
    const grips=list.locator('.hd-option button.hd-grip')
    await dragByTouch(cdp,grips.nth(from),grips.nth(to),end)
    assert(await drawer.isVisible())
    assert.equal(await list.locator('[data-pane-id][aria-current=true]').getAttribute('data-pane-id'),codex.pane_id)
  }
  try {
    await page.setViewportSize({width:390,height:940})
    await connect()
    await drawer.getByRole('button',{name:'项目 未分组',exact:true}).waitFor()
    for(const p of [agy2,claude]){
      await tap('管理会话 '+p.pane_id)
      await drawer.getByLabel('置顶会话').check()
      await tap('保存')
    }
    const initial=[agy2,claude,codex,agy1,agy3].map(p=>p.pane_id)
    assert.deepEqual(await order(),initial)
    await drag(1,0,'touchCancel')
    assert.deepEqual(await order(),initial)
    await drag(1,0)
    assert.deepEqual(await order(),[claude,agy2,codex,agy1,agy3].map(p=>p.pane_id))
    await drag(4,0)
    const expected=[claude,agy2,agy3,codex,agy1].map(p=>p.pane_id)
    assert.deepEqual(await order(),expected,'drag must stop at the pinned boundary')
    const search=drawer.getByLabel('搜索会话')
    await search.fill('agy')
    assert.equal(await list.locator('button.hd-grip:enabled').count(),0)
    await search.fill('')
    await tap('刷新列表')
    assert.deepEqual(await order(),expected)
    const state=await read()
    assert.equal(state.focus.length+state.sends.length+state.writes.length+state.renames.length,0)
    assert.deepEqual(state.errors,[])
    await connect()
    assert.deepEqual(await order(),expected)
    await page.setViewportSize({width:320,height:580})
    await swipeHistory(page,cdp,list,false)
    assert(await list.evaluate(el=>el.scrollTop>20),'dragging the row body must still scroll the drawer')
    assert.deepEqual(await order(),expected)
    ok('touch reorder inside pinned and regular groups, cancellation, reload, search and native list scrolling')
  } finally {
    await swapSidebarPrefs(page,prefs)
    await page.setViewportSize(viewport)
  }
}

async function sidebarProjects({page,drawer,cdp,role,tap,view,read,ok,projects}) {
  const viewport=page.viewportSize()
  const saved=await swapSidebarPrefs(page)
  const list=drawer.locator('.hd-list')
  const rows=list.locator('button[data-pane-id]')
  const order=()=>rows.evaluateAll(nodes=>nodes.map(node=>node.dataset.paneId))
  const name='移动端评测'
  const project=role('项目 '+name), ungrouped=role('项目 未分组')
  const field=page.getByRole('textbox',{name:'项目名称',exact:true})
  const item=list.locator('.hd-option').filter({has:page.locator('[data-pane-id="'+agy1.pane_id+'"]')})
  const members=heading=>heading.evaluate(button=>{
    const ids=[]
    let node=button.closest('.hd-project-head').nextElementSibling
    while(node&&!node.matches('.hd-project-head')){
      if(node.matches('.hd-option'))ids.push(node.querySelector('[data-pane-id]').dataset.paneId)
      node=node.nextElementSibling
    }
    return ids
  })
  const connect=async()=>{
    await page.reload({waitUntil:'domcontentloaded'})
    await page.evaluate(()=>{
      const now=Date.now()
      // The pinned AGY ties Codex. The project member has no timestamp.
      const [cx,,pinned,latest,cc]=window.testFixtures.panes
      cx.updatedAt=pinned.updatedAt=now-800
      latest.updatedAt=now
      cc.updatedAt=now-1200
    })
    await tap('连接默认会话')
    await rows.first().waitFor()
    await drawer.evaluate(el=>Promise.all(el.getAnimations().map(a=>a.finished)))
  }
  const drag=async(heading,end)=>{
    await dragByTouch(cdp,item.locator('button.hd-grip'),heading,end)
    assert(await drawer.isVisible())
    assert.equal(await list.locator('[data-pane-id][aria-current=true]').getAttribute('data-pane-id'),codex.pane_id)
  }
  const noActions=async()=>{
    const state=await read()
    assert.equal(state.focus.length+state.sends.length+state.writes.length+state.renames.length+state.launches.length+state.finishes.length,0)
    assert.deepEqual(state.errors,[])
  }
  try {
    await page.setViewportSize({width:320,height:900})
    await connect()
    await ungrouped.waitFor()
    assert.equal(await role('可视化').count(),0)
    assert.equal(await role('管理项目 未分组').count(),0)
    assert.equal(await page.getByRole('button',{name:/^项目流程图 /}).count(),0)
    const dialog=page.getByRole('dialog',{name:'项目可视化'})
    assert(await role('最近更新').isVisible())
    await tap('新建项目')
    await field.fill(name)
    assert.equal(await page.evaluate(()=>window.__herdrBack()),'hint')
    await field.waitFor({state:'hidden'})
    assert(await drawer.isVisible(),'Back dismisses only the editor')
    assert.equal(await project.count(),0)
    await tap('新建项目')
    await field.fill(name)
    await tap('创建')
    await project.waitFor()
    await drag(project,'touchCancel')
    assert((await members(ungrouped)).includes(agy1.pane_id),'cancel must keep the original group')
    await drag(project)
    await waitMembers(page,name,[agy1.pane_id])
    const remote=projects.request({op:'read'})
    assert.equal(remote.groups.length,1)
    assert.equal(remote.groups[0].name,name)
    assert.deepEqual(remote.groups[0].members,['s:agy:'+agy1.sessionId])
    assert(!(await members(ungrouped)).includes(agy1.pane_id))
    await view('projects-narrow',320,640)
    assert(await list.evaluate(el=>el.scrollWidth<=el.clientWidth+1))
    // Chromium suppresses the next synthetic tap during the fling window
    // after a fast CDP touch drag. End the gesture before tapping its target.
    await page.waitForTimeout(400)
    await project.tap()
    await item.waitFor({state:'hidden'})
    assert.equal(await project.getAttribute('aria-expanded'),'false')
    await noActions()

    await connect()
    await project.waitFor()
    assert.equal(await project.getAttribute('aria-expanded'),'false','project view and collapse state survive reload')
    assert(!await item.isVisible())
    await tap('管理会话 '+agy2.pane_id)
    await drawer.getByLabel('置顶会话').check()
    await tap('保存')
    assert.equal((await members(ungrouped))[0],agy2.pane_id)
    await tap('最近更新')
    await rows.nth(4).waitFor()
    assert.deepEqual(await order(),[agy3,codex,agy2,claude,agy1].map(p=>p.pane_id),
      'newest first, server order for ties and undated panes last, ignoring pins and collapsed projects')
    assert.equal(await list.locator('.hd-project-head,.hd-grip').count(),0)
    await view('recent-narrow',320,640)
    await tap('管理会话 '+agy2.pane_id)
    await drawer.getByLabel('本机备注').waitFor()
    assert.equal(await drawer.getByLabel('置顶会话').count(),0)
    await tap('取消')
    await page.evaluate(()=>{window.testFixtures.panes[1].updatedAt=Date.now()})
    await tap('刷新列表')
    await page.waitForFunction(id=>document.querySelector('.hd-list [data-pane-id]')?.dataset.paneId===id,agy1.pane_id)
    assert.deepEqual(await order(),[agy1,agy3,codex,agy2,claude].map(p=>p.pane_id))
    await page.setViewportSize({width:320,height:900})
    await tap('项目视图')
    assert.equal(await project.getAttribute('aria-expanded'),'false')
    assert.equal((await members(ungrouped))[0],agy2.pane_id)
    await project.tap()
    await item.waitFor()
    assert.equal(await project.getAttribute('aria-expanded'),'true')
    assert.deepEqual(await members(project),[agy1.pane_id])
    assert.deepEqual(projects.request({op:'read'}),remote,'pin, view and fold changes stay on the device')
    await drag(ungrouped)
    await waitMembers(page,name,[])
    assert.deepEqual(projects.request({op:'read'}).groups,[{...remote.groups[0],members:[]}])
    assert((await members(ungrouped)).includes(agy1.pane_id))
    assert.deepEqual(await members(project),[])
    await noActions()
    ok('320px projects, Android Back, touch moves, persistent collapse, newest-first view independent of pins and projects')

    // Let Chromium finish the preceding drag's fling before tapping refresh.
    await page.waitForTimeout(400)
    await projectCharts({page,drawer,dialog,projects,role,tap,view,ok})
    await projectSorting({page,drawer,cdp,projects,role,tap,view,ok})
    await noActions()
  } finally {
    projects.request({op:'save',revision:projects.request({op:'read'}).revision,groups:[]})
    await swapSidebarPrefs(page,saved)
    await page.setViewportSize(viewport)
  }
}

async function projectSorting({page,drawer,cdp,projects,role,tap,view,ok}) {
  const read=()=>projects.request({op:'read'})
  const before=read(), [first,second]=before.groups
  const heads=drawer.locator('.hd-project-head')
  const order=()=>heads.evaluateAll(nodes=>nodes.map(el=>el.dataset.project))
  const initial=[first.id,second.id,''], changed=[second.id,first.id,'']
  const grip=group=>role('调整项目顺序 '+group.name)
  const drag=end=>dragByTouch(cdp,grip(second),grip(first),end)
  await view('project-list-narrow',320,640)
  await dragByTouch(cdp,role('项目 '+first.name),role('项目 '+second.name))
  assert.deepEqual(await order(),initial,'swiping the title must not reorder projects')
  assert.equal(await role('项目 '+first.name).getAttribute('aria-expanded'),'true')
  await page.waitForTimeout(400) // Allow Chromium to finish the preceding fling.
  await tap('整理项目')
  await view('project-sort-narrow',320,640)
  assert.equal(await drawer.locator('.hd-option').count(),0)
  assert.equal(await role('调整项目顺序 未分组').count(),0)
  assert(await role('上移 '+first.name).isDisabled())
  assert(await role('下移 '+second.name).isDisabled())
  await drag('touchCancel')
  assert.deepEqual(await order(),initial)
  await tap('上移 '+second.name)
  assert.deepEqual(await order(),changed)
  await tap('关闭会话列表')
  await page.getByText('请先完成或取消项目排序。',{exact:true}).waitFor()
  await page.touchscreen.tap(page.viewportSize().width-5,200)
  assert(await role('完成排序').isVisible(),'the close button and backdrop must preserve a changed draft')
  assert.deepEqual(await order(),changed)
  assert.equal(await page.evaluate(()=>window.__herdrBack()),'hint')
  await role('项目 '+first.name).waitFor()
  assert(await drawer.isVisible(),'Back cancels sorting without closing the drawer')
  assert.deepEqual(await order(),initial)
  assert.deepEqual(read(),before)

  await tap('整理项目')
  await drag()
  assert.deepEqual(await order(),changed)
  assert.deepEqual(read(),before,'reordering must be local until confirmed')
  await page.waitForTimeout(400)
  await tap('完成排序')
  await role('撤销排序').waitFor()
  assert.deepEqual(read().groups,[second,first])
  await tap('撤销排序')
  await page.waitForFunction(id=>document.querySelector('.hd-project-head')?.dataset.project===id,first.id)
  assert.deepEqual(read().groups,before.groups)
  assert.deepEqual(await order(),initial)
  assert.equal(await drawer.locator('[data-pane-id][aria-current=true]').getAttribute('data-pane-id'),codex.pane_id)
  ok('mobile project sorting isolates title swipes, touch cancellation, Android Back, save and undo')
}

async function projectCharts({page,drawer,dialog,projects,role,tap,view,ok}) {
  const field=name=>dialog.getByLabel(name,{exact:true})
  const picker=field('切换项目'),source=field('图表源码')
  const back=async()=>assert.equal(await page.evaluate(()=>window.__herdrBack()),'hint')
  const {revision,groups}=projects.request({op:'read'})
  const other={id:'e'.repeat(32),name:'另一端创建',members:[]}
  projects.request({op:'save',revision,groups:[other,...groups]})
  // Keep the synthetic server outside the phone's storage. Pull in a new
  // project while the drawer is open, then edit only its chart by touch.
  await tap('刷新列表')
  await role('项目 '+other.name).waitFor()
  await tap('管理项目 '+other.name)
  await role('项目流程图 '+other.name).waitFor()
  // Resizing as the search keyboard closes must leave the menu usable.
  const viewport=page.viewportSize()
  await page.setViewportSize({...viewport,height:420})
  await page.waitForFunction(()=>{const r=document.querySelector('.hd-project-menu[open]')?.getBoundingClientRect()
    return r&&r.top>=0&&r.bottom<=innerHeight})
  await page.setViewportSize(viewport)
  await role('项目流程图 '+other.name).tap({trial:true})
  await back()
  await role('项目流程图 '+other.name).waitFor({state:'hidden'})
  assert(await drawer.isVisible(),'Back dismisses only the project menu')
  await tap('管理项目 '+groups[0].name)
  await tap('项目流程图 '+groups[0].name)
  await picker.waitFor()
  assert.equal(await picker.inputValue(),groups[0].id,'open the selected project, not the first one')
  assert.deepEqual((await picker.locator('option').allTextContents()).sort(),[other.name,groups[0].name].sort())
  await picker.selectOption({label:other.name})
  await tap('添加步骤')
  await field('步骤标题').fill('检查手机布局')
  await tap('关闭详情')
  await role('步骤 检查手机布局').waitFor()
  await view('visualization-narrow',320,640)
  assert(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1))
  await tap('保存图表')
  await role('关闭可视化').tap({trial:true})
  await back()
  await dialog.waitFor({state:'hidden'})
  assert(await drawer.isVisible(),'Back dismisses the visualization without closing the drawer')
  const track=()=>projects.request({op:'track',id:other.id})
  const stored=track()
  assert(stored.text.includes('检查手机布局'))
  assert.equal(projects.request({op:'track',id:groups[0].id}).text,'# '+groups[0].name+'\n')

  await tap('管理项目 '+other.name)
  await tap('项目流程图 '+other.name)
  assert.equal(await picker.inputValue(),other.id)
  await role('步骤 检查手机布局').waitFor()
  await tap('源码')
  assert.equal(await source.inputValue(),stored.text)
  const mine=stored.text.replace('检查手机布局','手机未保存修改')
  const updated=stored.text.replace('检查手机布局','另一端已保存')
  await source.fill(mine)
  assert(!projects.request({op:'saveTrack',id:other.id,revision:stored.revision,text:updated}).conflict)
  await tap('刷新图表')
  await dialog.getByText(/服务器上的图表已更新/).first().waitFor()
  assert.equal(await source.inputValue(),mine)
  await view('visualization-conflict',390,844)
  await tap('载入新版')
  await page.waitForFunction(text=>document.querySelector('textarea[aria-label="图表源码"]')?.value===text,updated)
  await source.fill(mine)
  await back()
  await role('放弃修改').waitFor()
  assert(await dialog.isVisible())
  await view('visualization-discard',320,640)
  await tap('放弃修改')
  await dialog.waitFor({state:'hidden'})
  assert(await drawer.isVisible())
  assert.equal(track().text,updated)
  ok('touch chart editing, project isolation, refresh conflict, load latest and Android Back discard protection')
}

async function sidebarFont({page,drawer,role,tap,view,ok}) {
  const viewport=page.viewportSize()
  const otherSizes=()=>page.evaluate(()=>['herdr.readSize','herdr.size'].map(key=>localStorage.getItem(key)))
  const before=await otherSizes()
  const row=drawer.locator('.hd-option').filter({has:page.locator('[data-pane-id="'+codex.pane_id+'"]')})
  const sizes=()=>row.evaluate(el=>['.hd-name','.hd-meta'].map(s=>parseFloat(getComputedStyle(el.querySelector(s)).fontSize)))
  const settings=()=>drawer.locator('.hd-device').tap()
  const back=async()=>{
    await tap('返回终端')
    await tap('打开会话列表')
    await row.waitFor()
  }
  const resize=async(name,steps)=>{
    for(let i=0;i<steps;i++)await tap(name)
    assert(await role(name).isDisabled())
  }
  await page.reload({waitUntil:'domcontentloaded'})
  await tap('连接默认会话')
  assert.deepEqual(await sizes(),[16,12])
  await settings()
  await resize('增大侧栏字号',6)
  assert.equal(await page.evaluate(()=>localStorage.getItem('herdr.sidebarSize')),'22')
  await page.reload({waitUntil:'domcontentloaded'})
  await page.evaluate(()=>{window.testFixtures.panes[0].sharedName='模型评估与数据分析 · 长标题下也能管理会话和拖动排序'})
  await tap('连接默认会话')
  assert.deepEqual(await sizes(),[22,16])
  await view('sidebar-size-large',320,640)
  assert(await drawer.locator('.hd-list').evaluate(el=>el.scrollWidth<=el.clientWidth+1))
  assert(await row.locator('.hd-name').evaluate(el=>el.scrollWidth>el.clientWidth&&getComputedStyle(el).textOverflow==='ellipsis'))
  await row.locator('button.hd-grip').tap()
  await tap('管理会话 '+codex.pane_id)
  await tap('取消')
  await settings()
  await resize('减小侧栏字号',10)
  await back()
  assert.deepEqual(await sizes(),[12,11])
  await settings()
  await tap('恢复默认侧栏字号')
  await back()
  assert.deepEqual(await sizes(),[16,12])
  assert.deepEqual(await otherSizes(),before)
  await page.setViewportSize(viewport)
  ok('sidebar font 12–22, capped status, reload and narrow controls independent of chat and PTY sizes')
}

async function accountQuota({page,drawer,role,tap,read,shot,ok}) {
  const viewport=page.viewportSize()
  await page.setViewportSize({width:320,height:640})
  await page.reload({waitUntil:'domcontentloaded'})
  await page.evaluate(()=>{
    window.__herdrBars={top:40,bottom:48}
    window.__herdrApplyBars()
  })
  await tap('连接默认会话')
  await drawer.waitFor()
  await page.waitForFunction(()=>testState.quotaCalls.includes('auto'))
  const dialog=page.getByRole('dialog',{name:'账号额度'})
  await tap('查看账号额度')
  await dialog.getByText('剩余 78%',{exact:true}).waitFor()
  assert.deepEqual((await read()).quotaCalls,['cache','auto'])
  for(const name of ['Codex','AGY','Gemini','Claude 与 GPT 共享','Claude Code'])
    await dialog.getByRole('heading',{name,exact:true}).waitFor()
  assert.equal(await dialog.getByRole('progressbar').count(),8)
  assert(await dialog.evaluate(el=>{
    const rect=el.getBoundingClientRect()
    return rect.left>=0 && rect.right<=innerWidth && rect.top>=19 && rect.bottom<=innerHeight-23 &&
      [el,...el.querySelectorAll('.quota-body,.quota-limit')].every(node=>node.scrollWidth<=node.clientWidth+1)
  }),'quota dialog respects system insets and fits a 320px screen')
  await shot('quota-narrow')

  await page.evaluate(()=>testState.deferNext='herdr_quota')
  await tap('刷新额度')
  await page.waitForFunction(()=>!!window.releaseReply)
  await dialog.getByText(/正在刷新，请稍后/).waitFor()
  const refresh=role('刷新额度')
  assert(await refresh.isDisabled())
  const box=await refresh.boundingBox()
  await page.touchscreen.tap(box.x+box.width/2,box.y+box.height/2)
  assert.equal(await page.evaluate(()=>window.__herdrBack()),'hint')
  await dialog.waitFor({state:'hidden'})
  await drawer.waitFor()
  await page.evaluate(()=>window.releaseReply())
  await tap('查看账号额度')
  await dialog.getByText('剩余 64%',{exact:true}).waitFor()
  await tap('关闭额度')
  await drawer.locator('.hd-device').tap()
  await role('返回终端').waitFor()
  assert.equal(await dialog.count(),0)
  const state=await read()
  assert.deepEqual(state.quotaCalls,['cache','auto','refresh'])
  assert.equal(state.focus.length+state.writes.length+state.sends.length+state.keys.length,0)
  await page.setViewportSize(viewport)
  ok('320px quota and settings touch targets, single refresh and Android Back to the drawer during refresh')
}

async function appUpdates({page,role,tap,read,view,ok}) {
  const current=require('../package.json').version
  const latest='99.0.1'
  const area=page.getByRole('group',{name:'应用更新'})
  await page.reload({waitUntil:'domcontentloaded'})
  await area.getByText(current,{exact:true}).waitFor()
  await area.getByText(/发现新版会自动下载/).waitFor()
  assert.deepEqual((await read()).updateCalls,[])
  await page.evaluate(current=>{testState.release={current,latest:current,available:false}},current)
  await tap('检测更新')
  await area.getByText('已是最新版本').waitFor()
  assert.deepEqual((await read()).updateCalls,[{cmd:'update_check'}])
  await page.evaluate(latest=>{
    Object.assign(testState.release,{latest,available:true})
    testState.installResult='permission'
    testState.updateError='安装包校验失败'
  },latest)
  await tap('检测更新')
  await area.getByRole('alert').filter({hasText:'安装包校验失败'}).waitFor()
  assert.deepEqual((await read()).updateCalls,[{cmd:'update_check'},{cmd:'update_check'},{cmd:'update_install',version:latest}])
  await page.evaluate(()=>{testState.updateError=''})
  await tap('重试下载并安装')
  await area.getByText(/允许此来源安装应用/).waitFor()
  await role('继续安装').scrollIntoViewIfNeeded()
  await view('updates-permission',320,700)
  assert.equal(await area.getByRole('alert').count(),0)
  await page.evaluate(()=>{testState.installResult='installer';testState.deferNext='update_install'})
  await tap('继续安装')
  await page.waitForFunction(()=>!!window.releaseReply)
  assert(await role('检测更新').isDisabled())
  assert.equal(await role('继续安装').count(),0)
  await page.evaluate(()=>window.releaseReply())
  await area.getByText(/请按系统提示确认安装/).waitFor()
  assert.deepEqual((await read()).updateCalls.slice(2),Array(3).fill({cmd:'update_install',version:latest}))
  assert.deepEqual((await read()).opens,[])
  ok('offline one-click update, verification retry and Android permission handoff')
}

async function appearance({page,drawer,role,tap,select,view,ok}) {
  const viewport=page.viewportSize()
  const keys=['theme','herdr.accent','herdr.hue']
  const saved=await page.evaluate(keys=>keys.map(k=>[k,localStorage.getItem(k)]),keys)
  const check=(mode,scheme,accent)=>page.locator(
    'html[data-theme="'+mode+'"][data-scheme="'+scheme+'"][data-accent="'+accent+'"]'
  ).waitFor({state:'attached'})
  const color=(locator,key)=>locator.evaluate((el,key)=>getComputedStyle(el)[key],key)
  const palette=name=>role('主题色 · '+name)
  try {
    await page.evaluate(keys=>keys.forEach(k=>localStorage.removeItem(k)),keys)
    await page.emulateMedia({colorScheme:'light'})
    await page.reload({waitUntil:'domcontentloaded'})
    await check('auto','light','green')
    assert.equal(await role('系统').getAttribute('aria-pressed'),'true')
    assert.equal(await palette('绿色').getAttribute('aria-pressed'),'true')
    const original=await color(role('系统'),'color')
    await tap('主题色 · 蓝色')
    await check('auto','light','blue')
    assert.equal(await palette('蓝色').getAttribute('aria-pressed'),'true')
    assert.equal(await palette('绿色').getAttribute('aria-pressed'),'false')
    const blue=await color(palette('蓝色').locator('span'),'backgroundColor')
    assert.notEqual(blue,original)
    assert.equal(await color(role('系统'),'color'),blue)
    await page.emulateMedia({colorScheme:'dark'})
    await check('auto','dark','blue')
    await tap('浅色')
    await check('light','light','blue')
    await page.waitForFunction(()=>localStorage.theme==='light' && localStorage['herdr.accent']==='blue')
    await page.reload({waitUntil:'domcontentloaded'})
    await check('light','light','blue')
    await page.locator('.appearance').evaluate(el=>el.scrollIntoView({block:'center'}))
    await view('appearance-settings')
    await tap('连接默认会话')
    await drawer.waitFor()
    await view('appearance-light-drawer')
    const lightDrawer=await color(drawer,'backgroundColor')
    await select(codex)
    await view('appearance-light-chat')
    const lightText=await color(page.locator('.hd-chat'),'color')
    await tap('连接设置')
    await tap('深色')
    await tap('主题色 · 紫色')
    await check('dark','dark','violet')
    await tap('返回终端')
    await view('appearance-dark-chat')
    assert.notEqual(await color(page.locator('.hd-chat'),'color'),lightText)
    await tap('打开会话列表')
    await drawer.waitFor()
    await view('appearance-dark-drawer')
    assert.notEqual(await color(drawer,'backgroundColor'),lightDrawer)
    ok('mobile system and explicit schemes, accent applies offline and survives reload, drawer and chat repaint')
  } finally {
    await page.evaluate(saved=>{
      for(const [k,v] of saved)if(v===null)localStorage.removeItem(k);else localStorage.setItem(k,v)
    },saved)
    await page.emulateMedia({colorScheme:null})
    await page.setViewportSize(viewport)
  }
}

async function scrollAfterSend({page,drawer,feed,input,cdp,role,tap,select,read,awaitBottom,waitEmpty,shot,ok}) {
  const key='herdr.scrollAfterSend'
  const saved=await page.evaluate(key=>{
    const previous=localStorage.getItem(key)
    localStorage.removeItem(key)
    return previous
  },key)
  const toggle=page.getByLabel('发送后自动滚到底部',{exact:true})
  const latest=role('回到最新')
  const send=async text=>{
    await input.fill(text)
    await tap('发送并回车')
    await waitEmpty()
  }
  try {
    await page.reload({waitUntil:'domcontentloaded'})
    assert(await toggle.isChecked(),'existing users follow their sent messages by default')
    await toggle.tap()
    await page.reload({waitUntil:'domcontentloaded'})
    assert(!await toggle.isChecked(),'the disabled preference must survive a reload')
    await page.evaluate(()=>{window.testState.echoSend=true})
    await tap('连接默认会话')
    await drawer.waitFor()
    await select(agy2)
    await awaitBottom()
    await swipeHistory(page,cdp,feed)
    await latest.waitFor()
    const before=await anchor(feed)
    await send('继续阅读原文')
    // Wait for a real change at the tail before checking the visible turn.
    await latest.getByText('有新进展').waitFor()
    await assertAnchor(feed,before)
    await shot('send-preserve-reading')
    await latest.tap()
    await feed.getByText('继续阅读原文',{exact:true}).waitFor()
    await awaitBottom()

    await swipeHistory(page,cdp,feed)
    await latest.waitFor()
    const next=await anchor(feed)
    await tap('连接设置')
    await toggle.tap()
    assert(await toggle.isChecked())
    await tap('返回终端')
    await assertAnchor(feed,next)
    await send('跟随最新消息')
    await feed.getByText('跟随最新消息',{exact:true}).waitFor()
    await awaitBottom()
    await latest.waitFor({state:'hidden'})
    const state=await read()
    assert.deepEqual(state.sends.map(s=>[s.paneId,s.text,s.enter]),[
      [agy2.pane_id,'继续阅读原文',true],[agy2.pane_id,'跟随最新消息',true],
    ])
    assert.equal(state.writes.length+state.focus.length,0)
    ok('touch reading position survives sending when disabled, manual latest and re-enabled auto-scroll work')
  } finally {
    await page.evaluate(([key,value])=>value===null?localStorage.removeItem(key):localStorage.setItem(key,value),[key,saved])
  }
}

async function testReading({page,drawer,feed,input,cdp,role,tap,select,read,awaitBottom,shot,view,ok}) {
  await page.reload({waitUntil:'domcontentloaded'})
  const panel=page.getByRole('dialog',{name:'对话目录',exact:true})
  const entries=panel.locator('button[data-prompt-id]')
  const entry=id=>panel.locator('button[data-prompt-id="'+id+'"]')
  const entryIds=()=>entries.evaluateAll(nodes=>nodes.map(el=>el.dataset.promptId))
  const turn=id=>feed.locator('[data-turn="'+id+'"]')
  const loadedIds=()=>feed.locator('[data-turn]').evaluateAll(nodes=>nodes.map(el=>el.dataset.turn))
  const font=selector=>page.locator(selector).first().evaluate(el=>parseFloat(getComputedStyle(el).fontSize))
  const terminalSize=()=>page.evaluate(()=>localStorage.getItem('herdr.size'))
  const originalSize=await terminalSize()
  const open=async()=>{
    await tap('打开对话目录')
    await panel.waitFor()
  }
  const closed=()=>panel.waitFor({state:'hidden'})
  const swipe=async toLeft=>{
    const {width,height}=page.viewportSize()
    const start=toLeft?width-6:Math.round(width*.4)
    const end=toLeft?Math.round(width*.4):width-6
    // Send one movement per frame and decelerate before lifting. An
    // instantaneous CDP fling can consume the next tap in headless Chromium.
    for(let i=0;i<=10;i++){
      const progress=1-(1-i/10)**2
      await cdp.send('Input.dispatchTouchEvent',{
        type:i?'touchMove':'touchStart',
        touchPoints:[{x:Math.round(start+(end-start)*progress),y:Math.round(height*.46)}],
      })
      await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>resolve())))
    }
    await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]})
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))))
  }
  const onScreen=async id=>{
    await page.waitForFunction(id=>{
      const row=document.querySelector('[data-turn="'+id+'"]')
      if(!row)return false
      const box=row.getBoundingClientRect(), frame=row.closest('.hd-feed').getBoundingClientRect()
      return box.top>=frame.top-2 && box.bottom<=frame.bottom+2
    },id)
  }
  await tap('排版预览')
  assert.equal(await font('.hd-paper'),17)
  await tap('关闭阅读')
  const {ids,turns}=await page.evaluate(id=>{
    const list=window.testFixtures.history.get(id)
    const questions=list.filter(t=>t.role==='user')
    const titles=['怎么用相机记录城市的清晨？','第一站从哪里开始？','逆光时怎样保留天空的层次？',
      '举个例子','手持拍摄怎么减少抖动？','街景适合多长的焦距？','如何利用橱窗的倒影？',
      '下雨时有哪些合适的取景点？','怎样给画面留白？','举个例子','如果想让人物更突出呢？',
      '什么时候适合切换到黑白？','如何让一组照片有连贯的节奏？','帮我整理一份随身清单',
      '如何给照片做第一轮筛选？','怎样控制整组照片的色调？','拍摄结束后怎么备份？']
    titles.forEach((text,i)=>{questions[i].text=text})
    list[19].text='站在路口稍远一点的位置，让一面浅色的墙占据画面上方。等行人走到画面左下角，再按下快门。\n\n**留白的方向**可以和行走的方向一致。这样即使照片是静止的，视线也会自然向前移动。'
    list[21].text='先观察背景。把路标、树枝和窗框移出人物轮廓，再等人物经过一块光线更亮的区域。'
    list[23].text='当光影和线条比颜色更能说明主题时，可以尝试黑白。保留一份彩色原片，方便之后对照。'
    return {ids:questions.map(q=>q.id),turns:list.map(t=>t.id)}
  },agy2.pane_id)
  const target=ids[9]
  await tap('连接默认会话')
  await drawer.waitFor()
  await select(claude)
  assert.equal(await font('.hd-snapshot'),17)
  await select(agy2)
  await awaitBottom()
  assert.equal(await font('.hd-message'),17)
  assert.equal(await turn(target).count(),0,'the jump must reach beyond the latest page')
  await input.fill('阅读时保留草稿')
  await swipe(true)
  await entry(ids[0]).waitFor()
  assert.deepEqual(await entryIds(),ids)
  assert((await read()).history.some(h=>h.outline&&h.paneId===agy2.pane_id))
  await entries.first().scrollIntoViewIfNeeded()
  await shot('reading-directory')
  await swipe(false)
  await closed()
  await open()
  await page.evaluate(()=>window.__herdrBack())
  await closed()
  await open()
  const edge=await panel.boundingBox()
  assert(edge.x>4,'the right drawer must leave a dismissible backdrop')
  await page.touchscreen.tap(Math.floor(edge.x/2),Math.floor(edge.y+edge.height/2))
  await closed()
  assert(!await drawer.isVisible())
  ok('right-edge outline gesture, chronological prompts, swipe, Android back and backdrop dismissal')

  await open()
  await panel.getByLabel('搜索提问').fill('举个例子')
  await entry(target).waitFor()
  assert.deepEqual(await entryIds(),[ids[3],target])
  await shot('reading-search')
  await entry(target).tap()
  await closed()
  await onScreen(target)
  assert((await read()).history.some(h=>h.around===target&&h.paneId===agy2.pane_id))
  await role('加载后续').waitFor()
  await role('回到最新').waitFor()
  await shot('reading-jump')
  // Resizing a chapter in the middle of the conversation must not drop
  // the reader at the end of the page, or at the newest conversation turn.
  await open()
  await entry(target).waitFor()
  assert.equal(await entry(target).getAttribute('aria-current'),'location')
  await tap('增大阅读字号')
  await tap('关闭对话目录')
  await onScreen(target)
  assert.equal(await font('.hd-message.user > div'),18)
  assert.equal(await font('.hd-message.assistant .prose-chat p'),18)
  await open()
  await tap('恢复默认阅读字号')
  await tap('关闭对话目录')
  await onScreen(target)
  const verifyPage=async(label,cursor)=>{
    const button=role(label)
    await button.scrollIntoViewIfNeeded()
    const before=await loadedIds()
    const position=await anchor(feed)
    const id=cursor==='before'?before[0]:before.at(-1)
    await button.tap()
    await page.waitForFunction(n=>document.querySelectorAll('.hd-feed [data-turn]').length>n,before.length)
    const after=await loadedIds()
    assert((await read()).history.some(h=>h[cursor]===id&&h.paneId===agy2.pane_id))
    assert.equal(new Set(after).size,after.length,'overlapping or repeated turns across pages')
    const first=turns.indexOf(after[0])
    assert.deepEqual(after,turns.slice(first,first+after.length),'missing or reordered turns across pages')
    assert.deepEqual(cursor==='before'?after.slice(-before.length):after.slice(0,before.length),before)
    await assertAnchor(feed,position)
  }
  await verifyPage('加载更早','before')
  await verifyPage('加载后续','after')
  await tap('回到最新')
  await turn(ids.at(-1)).waitFor()
  await awaitBottom()
  await open()
  await entry(ids[0]).tap()
  await onScreen(ids[0])
  await open()
  await tap('跳到最新')
  await closed()
  await turn(ids.at(-1)).waitFor()
  await awaitBottom()
  assert.equal(await input.inputValue(),'阅读时保留草稿')
  ok('duplicate prompt IDs, exact early jump, both pagination boundaries, stable reading anchor and latest shortcuts')

  // Deliver an old outline only after a pane with no transcript is selected.
  await select(agy3)
  await page.evaluate(id=>window.testState.holdRead=id,agy3.pane_id)
  await open()
  await page.waitForFunction(()=>!!window.releaseRead)
  await tap('关闭对话目录')
  await select(claude)
  await open()
  await panel.getByText(/暂无可定位的提问/).waitFor()
  await page.evaluate(()=>window.releaseRead())
  await view('reading-empty',320,640)
  assert.equal(await entries.count(),0)
  await tap('关闭对话目录')
  await page.setViewportSize({width:390,height:844})
  await select(agy2)
  await open()
  await page.evaluate(()=>window.testState.deferNext='around')
  await entry(target).tap()
  await page.waitForFunction(()=>!!window.releaseReply)
  if(await panel.isVisible())await tap('关闭对话目录')
  await select(codex)
  await page.evaluate(()=>window.releaseReply())
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
  assert.equal(await turn(target).count(),0)
  assert((await feed.innerText()).includes(codex.pane_id))
  const state=await read()
  assert.equal(state.writes.length+state.sends.length+state.keys.length+state.focus.length,0)
  assert.deepEqual(state.errors,[])
  ok('late outline and jump replies cannot overwrite a different pane or its terminal fallback')

  await page.evaluate(()=>window.testState.outlineUnavailable=true)
  await open()
  await panel.getByRole('alert').waitFor()
  const local=await feed.locator('.hd-message.user').evaluateAll(nodes=>nodes.map(el=>el.dataset.turn))
  assert.deepEqual(await entryIds(),local)
  await page.evaluate(()=>window.testState.outlineUnavailable=false)
  await tap('刷新目录')
  await page.waitForFunction(n=>document.querySelectorAll('button[data-prompt-id]').length>n,local.length)
  await page.evaluate(()=>window.testState.rejectNext='around')
  await entries.first().tap()
  await panel.getByRole('alert').waitFor()
  await tap('关闭对话目录')
  await awaitBottom()
  ok('outline failure falls back to visible questions, refresh works and a missing anchor preserves the current page')

  const resize=async(name,count)=>{
    for(let n=0;n<count;n++)await tap(name)
    if(await role(name).isEnabled())await tap(name)
  }
  await open()
  await tap('增大阅读字号')
  await tap('关闭对话目录')
  assert.equal(await font('.hd-message'),18)
  await tap('连接设置')
  await resize('增大阅读字号',8)
  await shot('reading-size')
  await tap('返回终端')
  assert.equal(await font('.hd-message'),26)
  assert.equal(await page.evaluate(()=>localStorage.getItem('herdr.readSize')),'26')
  assert.equal(await terminalSize(),originalSize)
  await view('reading-large',320,640)
  await select(claude)
  assert.equal(await font('.hd-snapshot'),26)
  await page.reload({waitUntil:'domcontentloaded'})
  await tap('排版预览')
  assert.equal(await font('.hd-paper'),26)
  await tap('关闭阅读')
  await tap('连接默认会话')
  await drawer.waitFor()
  await select(codex)
  assert.equal(await font('.hd-message'),26)
  await open()
  await view('reading-directory-large',320,640)
  await resize('减小阅读字号',14)
  await tap('关闭对话目录')
  assert.equal(await font('.hd-message'),12)
  assert.equal(await terminalSize(),originalSize)
  await view('reading-small')
  await open()
  await tap('恢复默认阅读字号')
  await tap('关闭对话目录')
  assert.equal(await font('.hd-message'),17)
  ok('reading size 12–26 from both controls, persistence across reload, preview and snapshot scaling independent of PTY size')
}

;(async()=>{
  process.chdir(client)
  console.log('Screenshots and results:',outDir)
  const vite = await import('vite')
  // Exercise the bundled CSP without injecting a serviceWorker shim into sandboxed frames.
  const {security}=require('../src-tauri/tauri.conf.json').app
  assert(security.dangerousDisableAssetCspModification.includes('style-src'))
  const policy=prod?security.csp:security.devCsp
  const headers={'Content-Security-Policy':Object.entries(policy).map(([key,value])=>key+' '+value).join('; ')}
  const bind={headers,host:'127.0.0.1',port:0,strictPort:true,hmr:false}
  const server=prod?await vite.preview({root:client,preview:bind,logLevel:'warn'}):await vite.createServer({root:client,server:bind,logLevel:'warn'})
  let browser,page
  const errors=[], external=[], failures=[], passes=[], widths=[]
  try {
    if(!prod)await server.listen()
    const addr='http://127.0.0.1:'+server.httpServer.address().port
    browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH || undefined,headless:true,args:['--disable-background-networking','--no-first-run','--disable-default-apps','--disable-extensions','--disable-sync','--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']})
    const context=await browser.newContext({viewport:{width:390,height:844},deviceScaleFactor:2,isMobile:true,hasTouch:true,locale:'zh-CN',userAgent:'Mozilla/5.0 (Linux; Android 16; Test Phone; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/139.0.0.0 Mobile Safari/537.36'})
    await context.route('**/*',r=>{
      const u=new URL(r.request().url()); if(u.origin===addr||u.protocol==='data:'||u.protocol==='blob:')return r.continue()
      external.push(u.origin);return r.abort()
    })
    await context.addInitScript(bridge,{photoPath,model,panes,harnesses})
    page=await context.newPage()
    const projects=projectServer()
    await projects.attach(page)
    page.setDefaultTimeout(5500)
    page.on('pageerror',e=>{errors.push(e.stack||e.message);console.error('page error',e.stack||e.message)})
    page.on('console',m=>{if(m.type()==='error')errors.push(m.text())})
    page.on('response',r=>{if(r.status()>=400)failures.push(r.status()+' '+r.url())})
    const ok=s=>{console.log('PASS',s);passes.push(s)}
    const role=name=>page.getByRole('button',{name,exact:true})
    const tap=name=>role(name).tap()
    const show=name=>role(name).waitFor({state:'visible'})
    const shot=name=>page.screenshot({path:path.join(outDir,name+'.png'),animations:'disabled'})
    const read=()=>page.evaluate(()=>window.testState)
    const input=page.getByLabel('输入草稿')
    const drawer=page.getByRole('dialog',{name:'会话列表'})
    const feed=page.locator('.hd-feed')
    const cdp=await context.newCDPSession(page)
    const select=async(pane,wait=true)=>{
      if(!await drawer.isVisible())await tap('打开会话列表')
      await drawer.locator('button[data-pane-id="'+pane.pane_id+'"]').tap()
      await drawer.waitFor({state:'hidden'})
      if(wait)await feed.getByText(pane===claude?'备用面板 '+pane.pane_id:'测试问题 '+pane.pane_id+' #80').last().waitFor()
    }
    const awaitBottom=()=>page.waitForFunction(()=>{
      const el=document.querySelector('.hd-feed')
      return el && el.scrollHeight>el.clientHeight && el.scrollHeight-el.clientHeight-el.scrollTop<8
    })
    const target=(p,gen)=>({gen,paneId:p.pane_id,terminalId:p.terminal_id,binding:p.binding})
    const view=async(name,width=390,height=844)=>{
      await page.setViewportSize({width,height})
      await page.waitForTimeout(170)
      const info=await page.evaluate(()=>({
        w:innerWidth,h:innerHeight,max:document.documentElement.scrollWidth,
        setup:document.querySelector('.hd-setup')?.scrollWidth,
        active:document.querySelector('.hd-term')?.clientHeight,
        term:document.querySelector('.xterm-screen')?.clientWidth,
        compose:document.querySelector('.hd-compose')?.scrollWidth,
        feed:document.querySelector('.hd-feed')?.scrollWidth,
        drawer:document.querySelector('[aria-label="会话列表"]')?.scrollWidth,
        outline:document.querySelector('[aria-label="对话目录"]')?.scrollWidth,
      }))
      widths.push({name,...info});console.log('LAYOUT',name,info);await shot(name)
      for(const field of ['max','setup','compose','feed','drawer','outline']){
        if(info[field]>width+1)errors.push('horizontal overflow '+name+' '+field)
      }
    }
    const waitEmpty=()=>page.waitForFunction(()=>document.querySelector('.hd-compose textarea').value===''&&!document.querySelector('.hd-job'))
    await page.goto(addr,{waitUntil:'domcontentloaded',timeout:30000})
    await role('生成手机密钥').waitFor({timeout:25000})
    assert.equal(await page.title(),'Herdr Remote')
    assert.equal(await page.getByText('打开原版会话管理').count(),0)
    ok('restored WebView always starts the standalone Herdr interface')
    await view('first')
    assert.equal(await page.getByLabel('IP 或域名').inputValue(),'')
    assert.equal((await read()).opens.length,0)
    await page.getByLabel('IP 或域名').fill('server.test')
    await page.getByLabel('SSH 用户名').fill('demo')
    await tap('保存服务器')
    await tap('获取主机指纹')
    assert.equal((await read()).opens.length,0)
    await tap('已核对，信任此主机')
    ok('blank server, save and trust without offering credentials')
    await tap('排版预览')
    await page.locator('.hd-paper .katex-display').first().waitFor()
    assert.equal(await page.locator('.hd-paper table').count(),1)
    await shot('preview'); await tap('关闭阅读')
    ok('offline preview')
    await tap('生成手机密钥');await tap('复制公钥');assert.equal((await read()).copy,true)
    assert.equal((await read()).genCount,1)
    await page.getByText('gNSIRW+2Iyiuvsdp/bgjy38bvWHw6wQm3tuoXrl3WjQ').first().waitFor()
    await tap('测试连接')
    await page.getByText('SSH 登录成功，已找到 Herdr').waitFor()
    await view('generated',320,640)
    await page.setViewportSize({width:390,height:844})
    await tap('已添加公钥，连接 Herdr')
    await drawer.waitFor()
    const firstGen=(await read()).gen
    assert(firstGen)
    await startupPalette(page,firstGen,drawer,ok)
    assert.equal(await page.title(), 'Herdr Remote')
    const rows=drawer.locator('button[data-pane-id]')
    const ids=()=>rows.evaluateAll(items=>items.map(row=>row.dataset.paneId).sort())
    await rows.nth(4).waitFor()
    assert.deepEqual(await ids(),panes.map(p=>p.pane_id).sort())
    await drawer.locator('[data-pane-id="'+agy1.pane_id+'"] [data-state=blocked]').waitFor()
    await drawer.locator('[data-pane-id="'+agy3.pane_id+'"]').getByText('刚完成').waitFor()
    await view('drawer');await view('drawer-narrow',320,640)
    const search=drawer.getByLabel('搜索会话')
    await search.fill('codex')
    assert.deepEqual(await ids(),[codex.pane_id])
    await search.fill('AGY')
    assert.deepEqual(await ids(),[agy1,agy2,agy3].map(p=>p.pane_id).sort())
    await search.fill(agy3.tab_id)
    assert.deepEqual(await ids(),[agy3.pane_id])
    await search.fill('')
    await tap('管理会话 '+agy2.pane_id)
    await drawer.getByLabel('本机备注').fill('图表分析')
    await drawer.getByLabel('置顶会话').check()
    await tap('保存')
    const assertPinned=async()=>{
      await rows.nth(4).waitFor()
      assert.equal(await rows.first().getAttribute('data-pane-id'),agy2.pane_id)
      assert.equal(await rows.first().locator('.hd-name').innerText(),'图表分析')
    }
    await assertPinned()
    await search.fill('图表分析')
    assert.deepEqual(await ids(),[agy2.pane_id])
    await search.fill('')
    await tap('管理会话 '+agy2.pane_id)
    await drawer.getByLabel('本机备注').fill('未保存的内容')
    await tap('取消')
    await assertPinned()
    await shot('pinned')
    assert.equal((await read()).renames.length,0,'local notes and pins stay on the phone')
    await tap('管理会话 '+agy2.pane_id)
    const sharedName=drawer.getByLabel('共享名称',{exact:true})
    assert.equal(await sharedName.inputValue(),'')
    await tap('使用本机备注')
    assert.equal(await sharedName.inputValue(),'图表分析')
    const longName='图表分析 · 核对各组原始数据与误差的分布情况'
    await sharedName.fill(longName)
    await shot('shared-name')
    await tap('保存共享名称')
    await rows.first().getByText(longName).waitFor()
    await select(agy2)
    await page.locator('.hd-current b').getByText(longName).waitFor()
    await view('shared-name-narrow',320,640)
    await tap('打开会话列表')
    await tap('管理会话 '+agy2.pane_id)
    await tap('清空共享名称')
    await tap('清除共享名称')
    await rows.first().getByText('图表分析').waitFor()
    await assertPinned()
    assert.deepEqual((await read()).renames.map(r=>[r.kind,r.name,r.revision]),[['gm',longName,0],['gm','',1]])
    ok('explicit name sharing, narrow title and fallback to the private note after clearing')
    await select(codex)
    ok('key setup, automatic drawer, five independent agents, filtering, pin and local alias')

    await feed.locator('.hd-message.user').first().waitFor()
    await feed.locator('.hd-message.assistant .katex-display').first().waitFor()
    assert.equal(await feed.locator('table').count(),2)
    assert.equal(await feed.locator('.katex-error').count(),0)
    assert((await feed.locator('.katex').count())>=2)
    await view('chat-narrow',320,640)
    await page.evaluate(() => {
      const invoke = window.__TAURI_INTERNALS__.invoke
      window.__TAURI_INTERNALS__.invoke = async (cmd,args) => {
        if (cmd==='speech_audio') return new ArrayBuffer(24000*2*30)
        if (cmd==='speech_stop') return
        return invoke(cmd,args)
      }
    })
    await role('朗读回复').last().tap()
    await tap('同意并朗读')
    await page.waitForFunction(()=>document.querySelector('.hd-play-info')?.innerText.includes('段'))
    await tap('暂停朗读')
    const transport=page.locator('.hd-transport')
    await transport.scrollIntoViewIfNeeded()
    assert(await transport.evaluate(el=>el.scrollWidth<=el.clientWidth+1),'player cannot overflow at 320px')
    const slider=page.getByRole('slider',{name:'朗读进度'})
    const track=await slider.boundingBox()
    await page.touchscreen.tap(track.x+track.width*0.2,track.y+track.height/2)
    await show('继续朗读')
    assert(Number(await slider.inputValue())>0,'touch seeking in a paused segment')
    await tap('后退 15 秒')
    await shot('speech-narrow')
    await tap('停止朗读')
    ok('narrow speech player supports paused touch seek without horizontal overflow')
    await view('chat')
    await awaitBottom()
    ok('separate user and assistant bubbles, formulae, Markdown and terminal tables')

    await swipeHistory(page,cdp,feed)
    await show('回到最新')
    const before=await anchor(feed)
    assert(before.gap>100,'finger drag did not reveal history')
    await swipeHistory(page,cdp,feed,false)
    assert((await anchor(feed)).gap<before.gap-60,'reverse swipe did not advance')
    await swipeHistory(page,cdp,feed)
    const reading=await anchor(feed)
    const count=(await read()).history.length
    const replyText='新增测试回复 <think>示例</think> 和 <future-tag> 后仍有结论。'
    await page.evaluate(text=>window.testState.update=text,replyText)
    await tap('刷新')
    await page.waitForFunction(n=>window.testState.history.length>n,count)
    await page.waitForTimeout(250)
    await assertAnchor(feed,reading)
    await shot('scroll')
    await select(agy2)
    await select(codex)
    await assertAnchor(feed,reading)
    ok('return to the same visible message after switching sessions by touch')
    await tap('回到最新');await awaitBottom()
    await feed.getByText(replyText,{exact:true}).waitFor()
    assert.equal(await feed.locator('think, future-tag').count(),0)
    const older=role('加载更早')
    await older.scrollIntoViewIfNeeded()
    await page.waitForTimeout(120)
    const earlier=await anchor(feed)
    const loaded=await feed.locator('.hd-message').count()
    await older.tap()
    await page.waitForFunction(n=>document.querySelectorAll('.hd-feed .hd-message').length>n,loaded)
    await page.waitForTimeout(250)
    await assertAnchor(feed,earlier)
    await tap('回到最新');await awaitBottom()
    await page.evaluate(()=>window.testState.update='')
    ok('touch scrolling both ways; preserve visible turns across refresh and prepend')

    await input.fill('Codex 未发草稿')
    await select(agy1)
    await feed.getByText('等待确认，打开终端查看',{exact:true}).waitFor()
    assert.equal(await input.inputValue(),'')
    await input.fill('第一个 agy 的草稿')
    await tap('发送并回车')
    await page.getByText(/该面板正在等待确认/).waitFor()
    assert.equal(await input.inputValue(),'第一个 agy 的草稿')
    assert.equal((await read()).sends.length,0)
    assert.equal((await read()).writes.length,0)
    await tap('选择图片');await show('移除图片 1')
    await select(agy2)
    assert.equal(await input.inputValue(),'')
    assert.equal(await role('移除图片 1').count(),0)
    await select(agy1)
    await show('移除图片 1')
    assert.equal(await input.inputValue(),'第一个 agy 的草稿')
    await select(codex)
    assert.equal(await input.inputValue(),'Codex 未发草稿')
    await select(claude)
    assert((await read()).reads.includes(claude.pane_id))
    assert.equal(await feed.locator('.hd-message').count(),0)
    await feed.getByText('仅有终端输出',{exact:true}).waitFor()
    await shot('fallback')
    await page.evaluate(id=>window.testState.holdRead=id,agy3.pane_id)
    await select(agy3,false)
    await page.waitForFunction(()=>typeof window.releaseRead==='function')
    await select(agy2)
    await page.evaluate(()=>window.releaseRead())
    await page.waitForTimeout(160)
    assert((await feed.innerText()).includes(agy2.pane_id))
    assert(!(await feed.innerText()).includes(agy3.pane_id))
    assert.equal((await read()).focus.length,0)
    ok('draft and photo isolation, fallback text and out-of-order replies')

    await input.fill('原始内容');await tap('语音输入')
    await page.waitForFunction(()=>document.querySelector('.hd-compose textarea').value==='原始内容语音追加内容')
    await tap('选择图片');await show('移除图片 1');await shot('draft')
    await tap('发送并回车');await waitEmpty()
    const sent=await read()
    assert.equal(sent.uploads,1);assert.equal(sent.sends.length,1)
    const imageMessage=sent.sends[0].text
    assert.equal(imageMessage,'请读取图片 '+photoPath+' 。原始内容语音追加内容')
    assert.deepEqual(sent.sends,[{...target(agy2,firstGen),text:imageMessage,enter:true}])
    assert.equal(sent.writes.length,0)
    await select(agy3)
    await input.fill('安全粘贴');await tap('仅粘贴，不回车');await waitEmpty()
    assert.deepEqual((await read()).sends.slice(1),[{...target(agy3,firstGen),text:'安全粘贴',enter:false}])
    await tap('更多按键');await tap('回车')
    assert.deepEqual((await read()).keys,[{...target(agy3,firstGen),key:'enter'}])
    assert.equal((await read()).writes.length,0)
    assert.equal((await read()).focus.length,0)
    ok('voice, verified JPEG path, paste and Enter addressed exclusively to selected agent')

    await tap('切换到终端')
    await show('返回对话')
    assert.equal((await read()).focus.length,0)
    assert.equal((await read()).attaches.at(-1).target.paneId,agy3.pane_id)
    await page.evaluate(()=>window.testData('Herdr local test\r\n测试内容\r\n'))
    await page.waitForFunction(()=>document.querySelector('.hd-term .xterm-rows').textContent.includes('Herdr'))
    await view('terminal');await view('landscape',844,390)
    await view('narrow',320,640)
    await page.setViewportSize({width:390,height:844})
    ok('explicit terminal focus, PTY output and resize')
    await input.fill('多行\n测试');await tap('发送并回车')
    await page.getByText(/不支持安全粘贴多行/).waitFor()
    assert.equal((await read()).writes.length,0);assert.equal(await input.inputValue(),'多行\n测试')
    await page.evaluate(()=>window.testData('\x1b[?2004h'));await page.waitForTimeout(200)
    await tap('仅粘贴，不回车');await waitEmpty()
    assert.equal((await read()).writes.at(-1).data,'\x1b[200~多行\n测试\x1b[201~')
    await tap('Ctrl C');assert.equal((await read()).writes.at(-1).data,'\x03')
    ok('paste-only, unsafe multiline rejection, bracketed paste and Ctrl C')
    await tap('共享终端')
    await tap('Herdr 快捷操作')
    await page.getByRole('button',{name:/放大 \/ 还原面板/}).tap()
    assert.equal((await read()).writes.at(-1).data,'\x02z')
    ok('zoom current terminal pane')
    await page.evaluate(()=>{ window.__herdrBars={top:120,bottom:56,left:0,right:0}; window.__herdrApplyBars() })
    await view('mi15-portrait',400,890)
    await page.evaluate(()=>{window.__herdrBars={top:52,bottom:52,left:92,right:0};window.__herdrApplyBars()})
    await view('mi15-landscape',890,400)
    assert(await page.locator('.hd-term').evaluate(el=>el.getBoundingClientRect().left>=46))
    await page.evaluate(()=>{document.documentElement.classList.add('kb-open')})
    await view('mi15-ime',890,232)
    assert(await page.locator('.hd-compose').evaluate(el=>el.getBoundingClientRect().bottom<=window.innerHeight))
    await page.evaluate(()=>{document.documentElement.classList.remove('kb-open');window.__herdrBars={top:80,bottom:40};window.__herdrApplyBars()})
    await page.setViewportSize({width:390,height:844})
    ok('Mi 15 aspect, landscape cutout and short IME layout')
    await tap('返回对话')
    await select(agy2)
    await view('chat-landscape',890,400)
    await page.evaluate(()=>document.documentElement.classList.add('kb-open'))
    await view('chat-ime',890,232)
    assert(await feed.evaluate(el=>el.clientHeight>40))
    assert(await input.evaluate(el=>el.getBoundingClientRect().bottom<=window.innerHeight))
    await page.evaluate(()=>document.documentElement.classList.remove('kb-open'))
    await page.setViewportSize({width:390,height:844})
    await tap('连接设置')
    await page.locator('.hd-diagnostics summary').tap()
    await tap('开始自检')
    await page.getByText('metadata_changed',{exact:true}).waitFor()
    const agyCheck=page.locator('[data-check="agy"]')
    await agyCheck.getByRole('button',{name:'详情与建议'}).tap()
    await agyCheck.getByText('工作区记录无法解码').waitFor()
    await agyCheck.getByText(/核对 AGY 版本/).waitFor()
    await agyCheck.getByRole('button',{name:'收起说明'}).tap()
    assert.equal(await agyCheck.locator('.hd-check-guidance').count(),0)
    await page.getByText('1 / 2 项正常').waitFor()
    await shot('server-checks')
    await page.locator('.hd-diagnostics summary').tap()
    ok('on-demand diagnostics, mixed results and stable error codes')
    await tap('放大')
    await page.getByLabel('后台保持连接').check()
    assert.equal((await read()).alive.at(-1),true)
    await tap('打开应用详情')
    assert.equal((await read()).settingsOpened,true)
    await tap('返回终端')
    await input.fill('保留草稿');await tap('选择图片');await show('移除图片 1')
    await page.evaluate(()=>window.testState.invalidPath=true);await tap('发送并回车')
    await page.getByText(/图片路径不符合预期/).waitFor()
    assert.equal(await input.inputValue(),'保留草稿')
    assert.equal((await read()).sends.length,2)
    ok('settings, invalid path blocks send and preserves draft')
    await page.evaluate(()=>{window.testState.invalidPath=false;window.testState.hold=true})
    await tap('发送并回车');await page.waitForFunction(()=>typeof window.releaseUpload==='function')
    assert(await role('打开会话列表').isDisabled(),'the target must remain fixed during upload')
    await page.evaluate(()=>{
      window.testState.offline=true
      window.dispatchEvent(new Event('herdr-network-lost'))
    })
    await page.getByText(/网络中断/).waitFor()
    await show('立即重连')
    await shot('retry')
    await page.evaluate(()=>{
      window.testState.offline=false
      window.dispatchEvent(new Event('herdr-network-changed'))
    })
    await page.waitForFunction(old=>window.testState.gen>old,firstGen)
    const reconnectGen=(await read()).gen
    await page.evaluate(g=>{window.testEvent('closed',{gen:g,error:'过期事件'});window.releaseUpload()},firstGen)
    await page.waitForTimeout(220)
    await select(agy2)
    assert.equal((await read()).sends.length,2)
    assert.equal(await input.inputValue(),'保留草稿')
    await tap('移除图片 1')
    await tap('发送并回车');await waitEmpty()
    assert.deepEqual((await read()).sends.slice(2),[{...target(agy2,reconnectGen),text:'保留草稿',enter:true}])
    assert.equal((await read()).writes.length,3)
    ok('automatic reconnect, reject stale upload/close, resend preserved draft')
    await tap('连接设置');await tap('断开手机连接')
    await tap('确认断开并清空草稿')
    await show('连接默认会话')
    assert.deepEqual((await read()).errors,[])
    await page.reload({waitUntil:'domcontentloaded'})
    await show('连接默认会话');await tap('连接默认会话');await drawer.waitFor()
    await assertPinned()
    await page.evaluate(()=>window.testEvent('closed',{gen:window.testState.gen,error:'主机指纹不匹配'}))
    await page.getByText('主机指纹不匹配',{exact:true}).waitFor()
    await page.waitForTimeout(2300);assert.equal((await read()).opens.length,1)
    ok('disconnect, resume saved mock key on reload, no retry on host mismatch')
    assert.deepEqual((await read()).errors,[])
    await lifecycle({page,drawer,feed,role,tap,show,read,ok,shot,view})
    await outputs({page,drawer,feed,role,tap,show,read,ok,select,input,shot})
    await directTerminal({page,drawer,feed,role,tap,show,read,ok,select,input,shot})
    await identityRecovery({page,drawer,feed,role,tap,show,read,ok,select,input,shot})
    await races({page,drawer,feed,role,tap,show,read,ok,select,input})
    await shells({page,drawer,feed,role,tap,show,select,input,read,shot,view,ok})
    await testReading({page,drawer,feed,input,cdp,role,tap,select,read,awaitBottom,shot,view,ok})
    assert.deepEqual((await read()).errors,[])
    await scrollAfterSend({page,drawer,feed,input,cdp,role,tap,select,read,awaitBottom,waitEmpty,shot,ok})
    assert.deepEqual((await read()).errors,[])
    await sidebarTouchOrder({page,drawer,cdp,tap,read,ok})
    assert.deepEqual((await read()).errors,[])
    await sidebarProjects({page,drawer,cdp,role,tap,view,read,ok,projects})
    assert.deepEqual((await read()).errors,[])
    await sidebarFont({page,drawer,role,tap,view,ok})
    assert.deepEqual((await read()).errors,[])
    await accountQuota({page,drawer,role,tap,read,shot,ok})
    assert.deepEqual((await read()).errors,[])
    await appearance({page,drawer,role,tap,select,view,ok})
    assert.deepEqual((await read()).errors,[])
    await appUpdates({page,role,tap,read,view,ok})
    assert.deepEqual((await read()).errors,[]);assert.deepEqual(external,[]);assert.deepEqual(failures,[]);assert.deepEqual(errors,[])
  } catch(e){
    errors.push(e.message)
    console.error(e.message);if(page){await page.screenshot({path:path.join(outDir,'failed.png')}).catch(()=>{}); console.error((await page.locator('body').innerText().catch(()=>'' )).slice(-350))}
    throw e
  } finally {
    console.log(JSON.stringify({passes,errors,external,failures}))
    fs.writeFileSync(path.join(outDir,'results.json'),JSON.stringify({passes,errors,external,failures,widths},null,2))
    await browser?.close()
    await server.close()
  }
})().catch(e=>{console.error(e.stack);process.exitCode=1})
