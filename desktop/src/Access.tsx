import { ServerForm } from '../../ui/direct/ServerForm';
import { KeyFingerprint } from '../../ui/direct/KeyFingerprint';
import { useEffect, useState, type ReactNode } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { ArrowRight, Check, ChevronRight, Copy, KeyRound, Laptop, LoaderCircle, Server, ShieldCheck, X } from 'lucide-react';
import { copyText } from '../../ui/lib/clipboard';
import type { Link } from '../../ui/direct/connection';
import mark from './mark.svg';

export const systemKey = {system:'id_ed25519',rsa:'id_rsa'} as const;
export type Source = keyof typeof systemKey | 'device';
type Keys = {system:string[];public:string|null};

function previousSource(keys:Keys):Source {
  const saved=localStorage.getItem('herdr.source');
  if(saved==='device')return 'device';
  if(saved===systemKey.system)return 'system';
  if(saved===systemKey.rsa)return 'rsa';
  // Legacy 'system' stored no filename. Present the historical default once.
  return keys.system.includes(systemKey.system)?'system':keys.system.includes(systemKey.rsa)?'rsa':'device';
}

export function Brand(){
  return <div className="brand"><img src={mark} alt=""/>Herdr Remote</div>;
}

function Landscape(){
  // Contour lines meet at the two endpoints of the SSH connection.
  return <svg className="contours" viewBox="0 0 580 370" aria-hidden>
    {Array.from({length:38},(_,i)=>
      <path key={i} d={`M-40 ${128+i*5} C 74 ${120+i*2} 110 ${45+i*7} 236 ${146+i*4} S 387 ${-29+i*12} 630 ${78+i*5}`} />)}
    <path className="signal" d="M147 142 C252 108 280 261 430 118"/>
    {[147,430].map((x,i)=><g key={x} transform={`translate(${x},${i?118:142})`}>
      <circle r="30" fill="var(--surface)" stroke="var(--line)"/>
      {i?<Server x="-11" y="-11" size={22}/>:<Laptop x="-12" y="-12" size={24}/>}
    </g>)}
  </svg>;
}

export function Access({link,connect,cancel,updates}:{link:Link;connect:(s:Source)=>void;cancel:()=>void;updates:ReactNode}){
  const [ready,setReady]=useState(false);
  const [keys,setKeys]=useState<Keys>();
  const [source,pick]=useState<Source>('system');
  const [busy,working]=useState(false);
  const [error,fail]=useState('');
  const [deviceName,setDeviceName]=useState('');
  const [copied,copy]=useState(false);
  const [again,retry]=useState(0);
  const joining=link.state==='retry'||link.state==='opening';
  const hasKey=source==='device'?!!keys?.public:!!keys?.system.includes(systemKey[source]);
  useEffect(()=>{
    let stale=false;
    fail('');
    invoke<Keys>('desktop_keys').then(data=>{
      if(stale)return;
      setKeys(data);
      pick(previousSource(data));
    }).catch(e=>{if(!stale)fail(String(e))});
    return ()=>{stale=true};
  },[again]);
  async function generate(){
    if(!keys||busy||joining)return;
    working(true);fail('');
    try{
      const key=await invoke<string>('desktop_generate',{deviceName:deviceName.trim()});
      setKeys({...keys,public:key});pick('device');
      localStorage.setItem('herdr.source','device');
    }catch(e){fail(String(e))}finally{working(false)}
  }
  return <main className="access">
    <div className="entry">
      <section className="intro">
        <Brand/>
        <div className="introtext"><h1>继续你的工作</h1><p>连接你的 Herdr，接着手机或终端里的对话。</p></div>
        <Landscape/>
        {updates}
        <div className="foot"><ShieldCheck size={16}/> SSH 直连 · 设备密钥保存在本机</div>
      </section>
      <section className="auth">
        <ServerForm busy={joining||busy} source={source} hasKey={hasKey} ready={setReady}/>
        <div className="authlabel">登录密钥</div>
        {(['system','rsa'] as const).map(kind=>keys?.system.includes(systemKey[kind])&&
          <button key={kind} disabled={joining||busy} className="choice" aria-pressed={source===kind} onClick={()=>{pick(kind);fail('')}}>
            <Laptop/><span>使用电脑上的 SSH 密钥{keys.system.length>1&&(kind==='system'?' · Ed25519':' · RSA')}
              <small>~/.ssh/{systemKey[kind]}</small></span>{source===kind?<Check/>:<ChevronRight/>}
          </button>)}
        {keys&&<button className="choice" disabled={joining||busy} aria-pressed={source==='device'} onClick={()=>{pick('device');fail('')}}>
          <KeyRound/><span>Herdr 设备密钥<small>{keys.public?'已保存在系统凭据库':'为这台电脑单独生成密钥'}</small></span>{source==='device'?<Check/>:<ChevronRight/>}
        </button>}
        {keys&&source==='device'&&keys.public&&<><button className="copykey" onClick={async()=>{if(await copyText(keys.public!))copy(true)}} aria-label="复制公钥">
          <code>{keys.public}</code>{copied?<Check size={16}/>:<Copy size={16}/>}</button>
          <KeyFingerprint value={keys.public}/><p>{copied?'已复制。':''}首次使用请把公钥单独一行添加到服务器的 <code>~/.ssh/authorized_keys</code>，保留原有公钥。</p></>}
        {keys&&source==='device'&&!keys.public&&<div className="srv">
          <label>设备名（可选）<input value={deviceName} maxLength={32} placeholder="例如 办公笔记本" disabled={joining||busy}
            onChange={event=>setDeviceName(event.target.value)}/></label>
          <small>名称和日期会写进公钥备注，方便丢失设备后撤销。私钥保存在本机凭据库。</small>
        </div>}
        {keys&&source!=='device'&&(hasKey?<p>仅使用所选密钥。若密钥带口令，请手动切换。</p>
          :<p role="alert" className="problem">上次选择的 {systemKey[source]} 不可用，请重新选择登录密钥。</p>)}
        {error||link.message?<p role="status" className={joining?'':'problem'}>{error||link.message}</p>:null}
        {link.state==='retry'&&<button className="primary" onClick={()=>connect(source)}>立即重连</button>}
        {joining?<button className="primary" onClick={cancel}><X size={16}/>取消连接</button>
          :!keys?<button className="primary" disabled={!error} onClick={()=>retry(v=>v+1)}>{error?'重新检查':'正在检测密钥…'}</button>
          :source==='device'&&!keys.public?<button className="primary" disabled={busy} onClick={generate}>{busy?<LoaderCircle className="spin"/>:<KeyRound size={18}/>}生成设备密钥</button>
          :<button className="primary" disabled={!ready||!hasKey} onClick={()=>{fail('');connect(source)}}>{link.exhausted?'重新连接':'连接 Herdr'} <ArrowRight size={19}/></button>}
      </section>
    </div>
  </main>
}
