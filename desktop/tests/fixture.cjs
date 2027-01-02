// Runs in Chromium before the app loads. No Tauri runtime, keys or SSH are involved.
module.exports = function install({system,blocked,blank}) {
  if(self!==top)return
  if(!blank&&!localStorage.getItem('herdr.servers.v1')) localStorage.setItem('herdr.servers.v1',JSON.stringify({
    selected:'demo', profiles:[{id:'demo',host:'server.test',port:22,user:'demo',herdrPath:''}],pins:{'server.test:22':'SHA256:'+'A'.repeat(43)}
  }))
  const state = window.qa = {
    system: Array.isArray(system)?system:system?[system]:[],
    gen: 0, connected: false, pub: null, copied: '', failUpload: '', hold: '',
    calls: [], errors: [], completed: [], pageSize:500, liveText:'',
  }
  const fail = message => {
    state.errors.push(message)
    throw new Error(message)
  }
  const hex = n => n.toString(16).padStart(64,'0')
  const uuid = n => '12345678-9abc-4321-8123-' + String(n).padStart(12,'0')
  const agents = {cx:'codex', gm:'agy', cc:'claude'}
  const panes = []
  const turns = new Map()
  function addPane(kind, title, extra = {}) {
    const n = panes.length + 1
    const p = {
      pane_id:'w4:p'+n, terminal_id:'term_'+String(n).padStart(14,'0'),
      workspace_id:'w4', tab_id:'w4:t'+n, agent:agents[kind], agent_status:'idle',
      focused:n===1, revision:1, binding:hex(n), processBinding:hex(100+n),
      sharedName:'', nameRevision:0,
      terminal_title_stripped:title, terminal_title:title, sessionId:uuid(n),
      cwd:'/srv/demo/demo', foreground_cwd:'/srv/demo/demo', ...extra,
    }
    panes.push(p)
    const rows = []
    const turn = (role,text) => rows.push({id:hex(n*1000 + rows.length),role,text})
    if (n !== 4) {
      for (let i=1; i<=60; i++) {
        turn('user', title+' · 第 '+i+' 次检查')
        turn('assistant','已核对本轮改动，所有样例均通过。')
      }
      if (n===1) {
        turn('user','如何判断新版本的预测误差是否达标？')
        turn('assistant', [
          '可以比较验证集上的均方误差。误差越小，预测值与实际值越接近。',
          '$$\nMSE = \\frac{1}{n}\\sum_{i=1}^n(y_i-\\hat y_i)^2\n$$',
          '| 版本 | 验证样本 | 均方误差 |\n| --- | ---: | ---: |\n| 基线 | 1,200 | 0.089 |\n| 当前 | 1,200 | 0.064 |',
          '在同一批样本上，误差下降了 **28%**。上线前建议再按地区和时段分别检查一次。',
          '图表已保存到 /srv/demo/Codex/plot.png',
        ].join('\n\n'))
      }
    }
    turns.set(p.pane_id,rows)
    return p
  }
  addPane('cx','预测误差分析',{cwd:'/srv/demo/Codex',foreground_cwd:'/srv/demo/Codex'})
  addPane('gm','清理数据集')
  addPane('gm','清理数据集',{agent_status:blocked?'blocked':'idle'})
  const claude=addPane('cc','导入历史记录')
  state.panes=panes
  // Empty in the fallback scenario. Tests can append records while the same
  // pane is mounted, or split one answer across a deliberately small window.
  const rows=turns.get(claude.pane_id)
  window.claudeLog={
    pane:claude, rows,
    append(role,text,part) {
      const id=hex(4000+rows.length)
      rows.push({id,role,text,part})
      return id
    },
    split(pieces) {
      const id=hex(4000+rows.length)
      pieces.forEach((text,index)=>this.append('assistant',text,{id,index,count:pieces.length}))
      return id
    },
  }
  const saved = Object.fromEntries(Object.entries(agents).map(([kind,agent],i)=>{
    const p = panes.find(x=>x.agent===agent)
    return [kind, ['季度报告','季度报告','已打开的会话','其他进程正在使用'].map((title,j)=>({
      title, id:j===2?p.sessionId:uuid(100+10*i+j), updated:1797500000-60*j, busy:j===3,
      paneId:j===2?p.pane_id:null, terminalId:j===2?p.terminal_id:null,
    }))]
  }))
  function history(args) {
    const {paneId,outline} = args
    const limit=Math.min(args.limit,state.pageSize)
    const rows = turns.get(paneId)
    const dirs = ['before','after','around'].filter(k=>args[k]!=null)
    if (dirs.length + Number(!!outline)>1 || !Number.isInteger(limit) || limit<=0) fail('invalid history query')
    if (outline) return {prompts:rows.filter(t=>t.role==='user'&&!t.part?.index).map(({id,text})=>({id,text})),limited:false}
    const dir = dirs[0]
    const at = dir ? rows.findIndex(t=>t.id===args[dir]) : rows.length
    if (at<0) fail('unknown history anchor')
    const start = dir==='around' ? Math.max(0,at-Math.min(4,limit-1)) : dir==='after' ? at+1 : Math.max(0,at-limit)
    const end = dir==='around'||dir==='after' ? Math.min(rows.length,start+limit) : at
    return {messages:rows.slice(start,end),more:start>0,newer:end<rows.length,limited:false}
  }
  const launched = new Set()
  function launch({requestId,sessionId,kind,workspaceId}) {
    if (!/^[a-f0-9]{32}$/.test(requestId) || launched.has(requestId) || workspaceId!=='w4') fail('invalid or repeated launch')
    launched.add(requestId)
    const row = saved[kind].find(s=>s.id===sessionId)
    if (sessionId!==null && (!row || row.busy || row.paneId)) fail('unsafe resume')
    const p = addPane(kind,row?.title||'新会话',{
      managed:kind, requestId, launchState:'ready', can_close:true, sessionId:sessionId||uuid(200+panes.length),
    })
    const target = {paneId:p.pane_id,terminalId:p.terminal_id}
    if (row) Object.assign(row,target)
    return {...target,requestId,state:'ready',pending:false}
  }
  const callbacks = new Map(), listeners = new Map()
  let seq = 0
  function emit(topic,payload) {
    const event = 'herdr://'+topic
    for (const [id,l] of listeners) if (l.event===event) callbacks.get(l.handler)?.({id,event,payload})
  }
  window.loseLink = () => {
    state.connected = false
    emit('closed',{gen:state.gen,error:'模拟断开'})
  }
  window.removeFirstPane = () => {
    panes.shift()
    panes[0].focused=true
  }
  window.changeFocus = () => {
    panes.forEach((p,i)=>{p.focused=i===1})
  }
  window.codexPane=panes[0]
  window.codexTurns=turns.get(panes[0].pane_id)
  window.terminalData = (text,gen=state.child||state.gen) => emit('data',{gen,data:Array.from(new TextEncoder().encode(text))})
  Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{state.copied=text}}})
  let uploadCount = 0
  function handle(cmd,a) {
    const {gen,paneId,terminalId,binding,source,kind} = a
    if(cmd==='update_check' || cmd==='update_install'){
      if(state.updateError) throw state.updateError
      if(cmd==='update_check') return state.release
      if(!state.release?.available || a.version!==state.release.latest) fail('unexpected update target')
      return state.installResult
    }
    if (cmd==='desktop_keys') return {system:[...state.system],public:state.pub}
    if (cmd==='desktop_generate') {
      if (state.pub) fail('existing key overwritten')
      return state.pub='ssh-ed25519 '+'MOCKONLY'.repeat(9)+' herdr-desktop-test'
    }
    if(cmd==='herdr_probe') return 'SHA256:'+(state.hostKey||'A').repeat(43)
    if(cmd==='herdr_test'||cmd==='herdr_open'){
      const available=source==='system'?state.system.includes('id_ed25519'):
        source==='rsa'?state.system.includes('id_rsa'):source==='device'&&state.pub
      if(!available)fail('unexpected credential source')
      if(state.rejectKey===source)throw new Error('请选择未加密的密钥')
    }
    if(cmd==='herdr_test') return '就绪'
    if (cmd==='herdr_open') {
      if(state.offline) throw new Error('测试网络不可达')
      if (Object.keys(a).sort().join(',')!=='cols,gen,profile,rows,source' || !Number.isSafeInteger(gen) ||
          gen<=state.gen || !(a.cols>0&&a.rows>0))
        fail('unexpected credential or invalid open')
      state.gen=gen
      state.connected=true
      return
    }
    if (cmd==='herdr_diagnose') {
      if (!state.connected || gen!==state.gen) fail('stale self-test')
      if (state.diagnosticError) throw 'PRIVATE_SERVER_TEXT [herdr_unavailable]'
      return {version:1,checks:[
        {id:'herdr',state:'ok',code:'known_version',message:'Herdr 0.9.5',detail:'适配基准一致',remedy:'核对面板接口'},
        {id:'codex',state:'warn',code:'schema_changed',message:'缺少会话表',detail:'会话索引缺少必要字段',remedy:'核对 Codex 版本'},
        {id:'shell',state:'unknown',code:'no_shell',message:'尚无空闲面板',detail:'未找到普通终端',remedy:'在 Bash 空闲后重试'},
      ]}
    }
    if (cmd==='herdr_close') {
      if (state.gen===gen) state.connected=false
      if (state.child===gen) state.child=0
      return
    }
    if(cmd==='desktop_save_preview') return 'Herdr-'+a.name
    if(cmd==='herdr_attach'){
      const t=a.target
      if(state.failAttach)throw Error('目标已变化')
      if(!state.connected||a.parent!==state.gen||gen<=state.gen||!panes.some(p=>p.pane_id===t.paneId&&p.terminal_id===t.terminalId&&p.agent===t.agent&&(!t.binding||p.binding===t.binding)))fail('wrong dedicated target')
      state.child=gen
      return
    }
    if(gen===state.child&&gen>0&&['herdr_write','herdr_resize'].includes(cmd))return
    if (!state.connected || gen!==state.gen) fail(cmd+' used an inactive connection')
    const p = panes.find(x=>x.pane_id===paneId)
    if (!p && (cmd==='herdr_read' || cmd==='herdr_history')) throw new Error('面板已经关闭')
    if (['herdr_read','herdr_history','herdr_check','herdr_key','herdr_send','herdr_focus','herdr_finish'].includes(cmd) &&
        (!p || p.terminal_id!==terminalId || (p.binding!==binding && !(cmd==='herdr_read'&&binding===null))))
      fail(cmd+' used the wrong target')
    switch (cmd) {
      case 'herdr_question':
        return JSON.stringify(state.ask?.paneId===a.target.paneId?state.ask:null)
      case 'herdr_answer':
        if(!state.ask||state.ask.paneId!==a.target.paneId||state.ask.token!==a.token)throw Error('question_changed')
        if(a.value==='open'&&state.ask.mode==='queued'){
          Object.assign(state.ask,{mode:'expanded',selected:0,token:'b'.repeat(64),options:[...state.ask.options,'Other']})
        }else if(Number.isInteger(a.value)){state.ask.selected=a.value;state.ask.token='c'.repeat(64)}
        else state.ask=null
        return
      case 'herdr_projects':
        if(Object.keys(a).length!==2||!a.request)fail('unexpected projects request')
        return window.mockProjects(a.request).catch(e=>fail(e.message))
      case 'herdr_quota': {
        if (!['cache','auto','refresh'].includes(a.mode) || Object.keys(a).length!==2)
          fail('unexpected quota request')
        if(state.quotaError)throw Error('PRIVATE_PROVIDER_DETAILS')
        const now=Math.floor(Date.now()/1000)
        const stale=a.mode==='cache'&&!state.freshQuota
        const checkedAt=stale?now-650:a.mode==='auto'?now-(state.quotaAge||0):now
        const row=(group,windowMinutes,remaining)=>({group,windowMinutes,remaining,resetsAt:now+windowMinutes*30})
        return JSON.stringify({checkedAt,providers:[
          {id:'codex',updatedAt:checkedAt,rows:[row('codex',10080,stale?99:a.mode==='refresh'?64:84)]},
          {id:'agy',updatedAt:checkedAt,rows:[row('gemini',300,88), row('gemini',10080,73.52),
            row('agy_shared',300,36),row('agy_shared',10080,17)]},
          {id:'claude',updatedAt:checkedAt-1200,error:'timeout',rows:[row('claude',300,100),row('claude',10080,67.5)]},
        ]})
      }
      case 'herdr_resize': case 'herdr_ping': case 'herdr_write': case 'herdr_key': return
      case 'herdr_panes':
        if (a.probe && !state.dirty) return 'null'
        state.dirty=false
        return state.listMode==='malformed'?'{' : JSON.stringify({result:{watching:state.watching,panes:state.listMode==='empty'?[]:panes}})
      case 'herdr_models': return JSON.stringify({models:[{id:kind+'-test',name:'Test',efforts:['low','high']}]})
      case 'herdr_catalog': return JSON.stringify(state.catalogOverride || {sessions:saved[kind]})
      case 'herdr_rename': {
        if(!p || p.binding!==binding || !binding || p.terminal_id!==terminalId ||
            agents[kind]!==p.agent || p.sessionId!==a.sessionId) fail('rename target changed')
        if(state.renameError) throw new Error('共享名称暂不可用')
        const conflict=p.nameRevision!==a.revision
        if(!conflict){
          p.sharedName=a.name
          p.nameRevision++
        }
        return JSON.stringify({sharedName:p.sharedName,nameRevision:p.nameRevision,conflict})
      }
      case 'herdr_launch': return JSON.stringify(launch(a))
      case 'herdr_history': return JSON.stringify(state.historyOverride || history(a))
      case 'herdr_read': return '终端记录 '+paneId+'\n'+(state.liveText||'已完成示例导入。')
      case 'herdr_check':
        if (typeof a.focused!=='boolean') fail('missing focus requirement')
        if (a.focused && !p.focused) throw new Error('服务器已切换焦点')
        return
      case 'herdr_focus':
        for (const x of panes) x.focused=x===p
        return
      case 'herdr_finish':
        if (!p.can_close || p.agent_status!=='idle') fail('unsafe terminal close')
        panes.splice(panes.indexOf(p),1)
        return
      case 'herdr_send':
        if (!p.agent || p.agent_status==='blocked' || typeof a.text!=='string' || !a.text.trim()) fail('invalid message')
        return
      case 'herdr_upload_file': {
        if (!a.name || !a.data || btoa(atob(a.data))!==a.data) fail('expected a name and raw base64')
        return '/srv/demo/.herdr-uploads/ABC123DEF'+(456+uploadCount++)+'-'+a.name
      }
      case 'herdr_preview_file':
        if(!p||p.terminal_id!==terminalId) fail('wrong file target')
        if(a.path==='/srv/demo/Codex/报告 1.html')return 'data:text/html;base64,'+btoa(
          '<style>body{padding:20px}</style><details><summary>Details</summary>42</details><script>document.body.remove()</script><img src="https://example.org/tracker"><a href="https://example.org/">test</a>')
        if(a.path==='/srv/demo/Codex/check.txt')return 'data:text/plain;base64,'+btoa('Line 1\n<script>literal</script>')
        if(a.path==='/srv/demo/Codex/guide.pdf'){
          // Build a synthetic two-page document without external requests.
          let body='%PDF-1.4\n'
          const offsets=[]
          function object(text){offsets.push(body.length);body+=offsets.length+' 0 obj\n'+text+'\nendobj\n'}
          object('<< /Type /Catalog /Pages 2 0 R >>')
          object('<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>')
          for(const n of [5,6])object('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 400] /Resources << >> /Contents '+n+' 0 R >>')
          for(const w of [220,390]){
            const stream='0.04 0.47 0.42 rg 40 315 85 12 re f 40 232 '+w+' 48 re f 40 147 260 48 re f 40 62 180 48 re f\n'
            object('<< /Length '+stream.length+' >>\nstream\n'+stream+'endstream')
          }
          const start=body.length
          body+='xref\n0 7\n0000000000 65535 f \n'+offsets.map(i=>String(i).padStart(10,'0')+' 00000 n \n').join('')
          return 'data:application/pdf;base64,'+btoa(body+'trailer\n<< /Root 1 0 R /Size 7 >>\nstartxref\n'+start+'\n%%EOF')
        }
        if(a.path==='/srv/demo/Codex/missing.png')throw Error('附件不存在')

        if (a.path!=='/srv/demo/Codex/plot.png') fail('unexpected image preview path')
        const canvas=document.createElement('canvas')
        const ctx=canvas.getContext('2d')
        ctx.fillStyle='white';ctx.fillRect(0,0,300,150)
        ctx.fillStyle='#a4b0bd';ctx.fillRect(35,30,225,30)
        ctx.fillStyle='#008060';ctx.fillRect(35,82,162,30)
        return canvas.toDataURL()
      default: fail('unexpected IPC: '+cmd)
    }
  }
  window.__TAURI_EVENT_PLUGIN_INTERNALS__={unregisterListener:(_,id)=>listeners.delete(id)}
  window.__TAURI_INTERNALS__={
    metadata:{currentWindow:{label:'main'},currentWebview:{label:'main'}},
    transformCallback(cb,once=false) {
      const id=++seq
      callbacks.set(id,e=>{if (once) callbacks.delete(id); cb(e)})
      return id
    },
    unregisterCallback:id=>callbacks.delete(id),
    async invoke(cmd,args={}) {
      if (cmd==='plugin:event|listen') { const id=++seq; listeners.set(id,args); return id }
      if (cmd==='plugin:event|unlisten') { listeners.delete(args.eventId); return }
      state.calls.push({cmd,...args})
      if (cmd==='herdr_upload_file' && state.failUpload===args.name) {
        state.failUpload=''
        throw new Error('模拟上传失败')
      }
      const result=cmd==='herdr_projects'?await handle(cmd,args):handle(cmd,args)
      // Hold the acknowledgement, not the effect. A later disconnect must not cause a replay.
      if (state.hold===cmd) {
        state.hold=''
        await new Promise(resolve=>window.releaseReply=()=>{delete window.releaseReply; resolve()})
      }
      state.completed.push(cmd)
      return result
    },
  }
}
