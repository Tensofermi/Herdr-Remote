// Synthetic account shared by the desktop and mobile IPC fixtures. Keep it
// outside the page so reloads and separate browser contexts see the same data.
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')

function projectServer() {
  let revision=0, groups=[], beforeWrite
  const tracks=new Map()
  function request(req) {
    const {op,id}=req
    if(op==='read'||op==='save'){
      const conflict=op==='save'&&req.revision!==revision
      if(op==='save'){
        assert(Number.isSafeInteger(req.revision))
        const ids=new Set(), members=new Set()
        for(const group of req.groups){
          assert.deepEqual(Object.keys(group).sort(),['id','members','name'])
          assert.match(group.id,/^[0-9a-f]{32}$/)
          assert(!ids.has(group.id)&&group.name&&group.name!=='未分组')
          assert(Array.isArray(group.members))
          ids.add(group.id)
          for(const member of group.members){
            assert(typeof member==='string'&&!members.has(member))
            members.add(member)
          }
        }
        if(!conflict){
          groups=structuredClone(req.groups)
          revision++
        }
      }
      return {revision,groups:structuredClone(groups),conflict}
    }
    assert(op==='track'||op==='saveTrack')
    const project=groups.find(g=>g.id===id)
    assert(project,'chart must belong to a named project')
    const digest=text=>createHash('sha256').update(text).digest('hex')
    let text=tracks.get(id)??'# '+project.name+'\n'
    const conflict=op==='saveTrack'&&req.revision!==digest(text)
    if(op==='saveTrack'){
      assert.match(req.revision,/^[a-f0-9]{64}$/)
      assert.equal(typeof req.text,'string')
      if(!conflict){
        text=req.text
        tracks.set(id,text)
      }
    }
    return {revision:digest(text),text,conflict}
  }
  return {
    request,
    // Simulate a second device committing between the UI's read and save.
    race(fn) { beforeWrite=fn },
    attach:page=>page.exposeFunction('mockProjects',req=>{
      if(beforeWrite&&(req.op==='save'||req.op==='saveTrack')){
        const change=beforeWrite
        beforeWrite=undefined
        change(req)
      }
      return JSON.stringify(request(req))
    }),
  }
}

// Project writes are asynchronous. Wait for the actual rows after refresh
// or drag, including the case where the destination started out empty.
async function waitMembers(page,name,ids,ordered=true) {
  await page.waitForFunction(({name,ids,ordered})=>{
    const head=[...document.querySelectorAll('.hd-project-head')].find(el=>
      el.querySelector('button')?.getAttribute('aria-label')==='项目 '+name)
    if(!head)return false
    const actual=[]
    for(let row=head.nextElementSibling;row&&!row.matches('.hd-project-head');row=row.nextElementSibling){
      if(row.matches('.hd-option'))actual.push(row.querySelector('[data-pane-id]').dataset.paneId)
    }
    if(!ordered){actual.sort();ids.sort()}
    return actual.length===ids.length&&actual.every((id,i)=>ids[i]===id)
  },{name,ids,ordered})
}

module.exports={projectServer,waitMembers}
