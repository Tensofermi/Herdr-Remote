import { useLayoutEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Plus, ShieldCheck } from 'lucide-react';
import { current, empty, kinds, launchers, knownPin, label, normalize, profiles, put, remove, requireProfile, select, stagedPin, stagePin, trust, type Target } from './profiles';
import './servers.css';

type Props={
  busy:boolean; online?:boolean; hasKey:boolean; source?:'system'|'rsa'|'device';
  ready:(value:boolean)=>void;
};

export function ServerForm({busy,online,hasKey,source,ready}:Props){
  const p=current();
  const pin=p?knownPin(p):'';
  const nextPin=p?stagedPin(p):'';
  const [mode,setMode]=useState<'view'|'edit'|'new'|'delete'|'rotate'>(p?'view':'new');
  const [draft,setDraft]=useState<Target>(p||empty);
  const [candidate,setCandidate]=useState('');
  const [challenge,setChallenge]=useState('');
  const [progress,setProgress]=useState('');
  const [error,setError]=useState('');
  const [result,setResult]=useState('');
  const [rev,refresh]=useState(0);
  const token=useRef(0);
  const editing=mode==='edit'||mode==='new';
  const locked=busy||!!progress;
  const choosing=mode==='view'&&!challenge;
  const promoting=!!challenge&&challenge===nextPin;
  // The host and the Connect button must change in the same paint.
  useLayoutEffect(()=>{ready(choosing&&!!pin&&!locked);},[choosing,pin,locked,ready,rev]);
  useLayoutEffect(()=>{
    setResult('');setError('');setProgress('');
    return ()=>{token.current++;};
  },[source,hasKey,busy,online]);
  function change(next:typeof mode, action?:()=>void){
    if(locked)return;
    try {
      action?.();
      token.current++;
      setMode(next==='view'&&!current()?'new':next);
      setDraft(next==='new'?empty:current()||empty);
      setError('');setResult('');setChallenge('');setCandidate('');refresh(v=>v+1);
    } catch(e){setError(String(e).replace(/^Error: /,''));}
  }
  async function check(probe:boolean){
    if(!p||locked||!choosing)return;
    const run=++token.current;
    const active=()=>run===token.current&&p===current()&&pin===knownPin(p)&&nextPin===stagedPin(p);
    setError('');setResult('');setChallenge('');
    setProgress(probe?'正在获取主机指纹…':'正在检查 SSH 和 Herdr…');
    try{
      if(probe){
        const found=await invoke<string>('herdr_probe',{profile:normalize(p)});
        if(!active())return;
        if(found===pin)setResult('主机指纹与已保存的记录一致');
        else setChallenge(found);
      }else{
        await invoke('herdr_test',{profile:requireProfile(),...(source?{source}:{})});
        if(active())setResult('SSH 登录成功，已找到 Herdr');
      }
    }catch(e){if(active())setError(String(e).replace(/^(?:Error: )?\[DEVICE_LOCKED\]\s*/,''));}
    finally{if(run===token.current)setProgress('');}
  }
  if(online)return <div className="srv"><b>{p&&label(p)}</b><small>已连接 · 断开后可切换服务器</small><code>{pin}</code></div>;
  return <section className="srv" aria-label="SSH 服务器">
    <div className="srv-top"><strong>{editing?(mode==='edit'?'编辑服务器':'添加服务器'):'服务器'}</strong>
      {choosing&&<button disabled={locked} onClick={()=>change('new')}><Plus size={16}/>添加</button>}
    </div>
    {editing?<form onSubmit={e=>{e.preventDefault();change('view',()=>put(draft,mode==='edit'?p:undefined));}}>
      <div className="srv-grid">
        <label>IP 或域名<input value={draft.host} autoCapitalize="none" autoCorrect="off" spellCheck={false} placeholder="server.example.com" onChange={e=>setDraft({...draft,host:e.target.value})}/></label>
        <label>SSH 端口<input inputMode="numeric" maxLength={5} value={draft.port||''} onChange={e=>setDraft({...draft,port:Number(e.target.value.replace(/\D/g,''))})}/></label>
      </div>
      <label>SSH 用户名<input value={draft.user} autoCapitalize="none" autoCorrect="off" spellCheck={false} onChange={e=>setDraft({...draft,user:e.target.value})}/></label>
      <details open={!!draft.herdrPath||undefined}><summary>Herdr 安装路径与助手目录</summary>
        <label>可执行文件<input value={draft.herdrPath} placeholder="留空自动查找" autoCapitalize="none" spellCheck={false} onChange={e=>setDraft({...draft,herdrPath:e.target.value})}/></label>
        <div className="srv-dirs">
          <small>新建和恢复会话使用以下目录。留空使用默认值，请确保目录已存在，且与服务器上对应的启动函数一致。</small>
          {kinds.map(kind=><label key={kind}>{launchers[kind].name} 工作目录
            <input value={draft.workDirs?.[kind]||''} placeholder={launchers[kind].path}
              autoCorrect="off" autoCapitalize="none" spellCheck={false}
              onChange={e=>setDraft({...draft,workDirs:{...draft.workDirs,[kind]:e.target.value}})}/>
          </label>)}
        </div>
      </details>
      <div className="srv-actions"><button disabled={locked} className="srv-cta">保存服务器</button>{p&&<button type="button" disabled={locked} onClick={()=>change('view')}>取消</button>}</div>
    </form>:p&&<>
      <select aria-label="选择服务器" value={p.id} disabled={locked||!choosing} onChange={e=>change('view',()=>select(e.target.value))}>
        {profiles().profiles.map(v=><option key={v.id} value={v.id}>{label(v)}</option>)}
      </select>
      {mode==='delete'?<>
        <p>从本机删除此连接？设备密钥、远端任务和公钥授权都会保留。</p>
        <div className="srv-actions"><button onClick={()=>change('view',()=>remove(p))}>确认删除</button><button onClick={()=>change('view')}>取消</button></div>
      </>:mode==='rotate'?<div className="srv-challenge">
        {nextPin?<><small>移除后，此地址和端口下的所有连接只接受当前主机指纹。</small><code>{nextPin}</code></>:<>
          <label>备用主机指纹<input value={candidate} placeholder="SHA256:…" autoCapitalize="none" autoCorrect="off"
            autoComplete="off" spellCheck={false} onChange={e=>{setCandidate(e.target.value);setError('');}}/></label>
          <small>从服务器管理控制台独立核对新指纹。保存后，此地址和端口下的所有连接都接受这两枚指纹。</small>
        </>}
        <div className="srv-actions">
          <button disabled={locked} className="srv-cta" onClick={()=>change('view',()=>stagePin(p,nextPin?null:candidate))}>
            {nextPin?'确认移除':'已独立核对，保存备用指纹'}</button>
          <button disabled={locked} onClick={()=>change('view')}>取消</button>
        </div>
      </div>:<>
        {choosing&&<div className="srv-actions">
          <button disabled={locked} onClick={()=>change('edit')}>编辑</button>
          <button disabled={locked} onClick={()=>change('delete')}>删除</button>
          {pin&&<button disabled={locked} onClick={()=>check(true)}>重新核验</button>}
        </div>}
        {pin&&<details><summary><ShieldCheck size={16}/>已核对主机指纹{nextPin?' · 已设备用':''}</summary>
          <code>{pin}</code>
          {nextPin&&<><small>备用指纹 · 服务器换钥后，点「重新核验」确认启用</small><code>{nextPin}</code></>}
          {choosing&&<button disabled={locked} onClick={()=>change('rotate')}>{nextPin?'移除备用指纹':'预存备用指纹'}</button>}
        </details>}
        {challenge?<div className="srv-challenge">
          {promoting?<strong>服务器已使用备用指纹。确认启用后将停止信任旧指纹。</strong>:<>
            {pin&&<strong role="alert">主机指纹已变化，已阻止连接。请先向管理员确认更换原因。</strong>}
            <small>从服务器管理控制台独立核对下方主机指纹。它与本机公钥指纹不同。{nextPin?'替换后同时移除备用指纹。':''}</small>
          </>}
          <code>{challenge}</code>
          <div className="srv-actions">
            <button disabled={locked} className="srv-cta" onClick={()=>change('view',()=>trust(p,challenge))}>{promoting?'确认启用并移除旧指纹':pin?'已独立核验，替换指纹':'已核对，信任此主机'}</button>
            <button disabled={locked} onClick={()=>change('view')}>取消</button>
          </div>
        </div>:!pin?<><small>首次连接前先核对主机指纹。此步不会提交登录密钥。</small>
          <button className="srv-cta" disabled={locked} onClick={()=>check(true)}>获取主机指纹</button></>:
          <button className="srv-cta" disabled={!hasKey||locked} onClick={()=>check(false)}>测试连接</button>}
      </>}
    </>}
    {error&&<small role="alert">{error}</small>}
    {(progress||result)&&<small role="status">{progress||result}</small>}
  </section>;
}
