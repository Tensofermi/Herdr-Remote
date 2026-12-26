import type { Kind } from './wire.generated';
export const launchers = {
  cx: { name:'Codex', path:'~/Codex', agent:'codex' },
  cc: { name:'Claude', path:'~/Claude', agent:'claude' },
  gm: { name:'AGY', path:'~/Gemini', agent:'agy' },
} as const satisfies Record<Kind, {name:string; path:string; agent:string}>;
export const kinds = Object.keys(launchers) as Kind[];
type WorkDirs=Partial<Record<Kind,string>>;
export type Target={host:string; port:number; user:string; herdrPath:string; workDirs?:WorkDirs};

function directories(input:WorkDirs={}):WorkDirs|undefined {
  const size=(s:string)=>new TextEncoder().encode(s).length;
  const result:WorkDirs={};
  if(!input || typeof input!=='object' || Array.isArray(input) ||
      Object.keys(input).some(k=>!Object.hasOwn(launchers,k)))throw new Error('助手目录配置无效');
  for(const kind of kinds) {
    const value=(input[kind]??'').trim();
    if(!value||value===launchers[kind].path)continue;
    const bad=value.split('/').slice(1).some(part=>
      !part || part==='.' || part==='..' || part.trim()!==part ||
      size(part)>255 || !/^[\p{L}\p{N} ._-]+$/u.test(part));
    if(!/^(?:~)?\//.test(value)||bad||size(value)>768)
      throw new Error(launchers[kind].name+' 工作目录无效，请填写以 ~/ 或 / 开头的 Linux 目录');
    result[kind]=value;
  }
  return Object.keys(result).length?result:undefined;
}
export function workDir(kind:Kind) {
  return current()?.workDirs?.[kind] || launchers[kind].path;
}
export type Entry=Target & {id:string};
type Store={selected:string; profiles:Entry[]; pins:Record<string,string>; nextPins:Record<string,string>};
const validPin=(pin:unknown):pin is string=>typeof pin==='string' && /^SHA256:[A-Za-z0-9+/]{43}$/.test(pin);
const storage='herdr.servers.v1';
export const empty:Target={host:'',port:22,user:'',herdrPath:''};
export const endpoint=(p:Target)=>(p.host.includes(':')?'['+p.host+']':p.host)+':'+p.port;
export const label=(p:Target)=>p.user+'@'+endpoint(p);
export function normalize(p:Target):Target {
  const host=p.host.trim().toLowerCase().replace(/^\[([a-f0-9:]+)\]$/,'$1');
  const user=p.user.trim(), herdrPath=p.herdrPath.trim();
  const port=p.port;
  if (!host || host.length>253 || !(/^[a-z0-9.-]+$/.test(host)||/^[a-f0-9:]+$/.test(host)) ||
      (!host.includes(':') && host.split('.').some(s=>!s||s.length>63||s.startsWith('-')||s.endsWith('-'))))
    throw new Error('请填写服务器 IP 或域名，不含协议或端口');
  if(!Number.isInteger(port)||port<1||port>65535)throw new Error('SSH 端口应在 1 到 65535 之间');
  if(!user||/[\s@]/.test(user)||user.length>128)throw new Error('请填写 SSH 用户名');
  if(herdrPath&&(!/^\/(?:[\w.-]+\/)*herdr$/.test(herdrPath)||/\/\.\.?\//.test(herdrPath)))
    throw new Error('请填写以 /herdr 结尾的绝对路径，或留空自动查找');
  const workDirs=directories(p.workDirs);
  return {host,port,user,herdrPath,...(workDirs?{workDirs}:{})};
}
function load(): Store {
  try {
    const saved=JSON.parse(localStorage.getItem(storage)||'null');
    if(saved && typeof saved.selected==='string' && Array.isArray(saved.profiles) && saved.pins &&
       saved.profiles.every((p:Entry)=>p.id && normalize(p))) {
      // Older profiles have only one pin. Preserve their IDs and draft scope.
      const nextPins=saved.nextPins;
      return {...saved,nextPins:nextPins && typeof nextPins==='object' && !Array.isArray(nextPins)?nextPins:{}};
    }
  } catch { /* Invalid configuration must never trigger a fallback connection. */ }
  return {selected:'',profiles:[],pins:{},nextPins:{}};
}
let state=load();
export const profiles=()=>state;
export const current=()=>state.profiles.find(p=>p.id===state.selected);
export const serverLabel=()=>current()?label(current()!):'未配置服务器';
export function knownPin(p:Target){
  const pin=state.pins[endpoint(p)];
  return validPin(pin)?pin:'';
}
export function stagedPin(p:Target){
  const pin=knownPin(p), next=state.nextPins[endpoint(p)];
  return pin && validPin(next) && next!==pin ? next : '';
}
export const scope=()=>current()?current()!.id+'@'+knownPin(current()!):'offline';
function save(data:Store) {
  try {localStorage.setItem(storage,JSON.stringify(data));}
  catch {throw new Error('无法保存服务器设置，请检查本机存储');}
  state=data;
}
export function select(id:string) {
  save({...state,selected:id});
}
function retainedPins(profiles:Target[],old?:Entry){
  const pins={...state.pins}, nextPins={...state.nextPins};
  if(old && !profiles.some(v=>endpoint(v)===endpoint(old))){
    delete pins[endpoint(old)];
    delete nextPins[endpoint(old)];
  }
  return {pins,nextPins};
}
export function put(target:Target,old?:Entry) {
  const p=normalize(target);
  const same=old && JSON.stringify(normalize(old))===JSON.stringify(p);
  const id=same?old.id:Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('');
  const profiles=state.profiles.filter(v=>v.id!==old?.id);
  if(profiles.some(v=>JSON.stringify(normalize(v))===JSON.stringify(p))) throw new Error('已保存这个连接，请直接选择');
  save({profiles:[...profiles,{id,...p}],selected:id,...retainedPins([...profiles,p],old)});
}
export function remove(p:Entry) {
  const profiles=state.profiles.filter(v=>v.id!==p.id);
  save({profiles,selected:profiles[0]?.id||'',...retainedPins(profiles,p)});
}
export function trust(p:Entry,pin:string) {
  if(p!==current() || !validPin(pin))throw new Error('请重新获取主机指纹');
  const nextPins={...state.nextPins};
  delete nextPins[endpoint(p)];
  save({...state,pins:{...state.pins,[endpoint(p)]:pin},nextPins});
}
export function stagePin(p:Entry,value:string|null){
  if(p!==current()||!knownPin(p))throw new Error('请先核对当前主机指纹');
  const nextPins={...state.nextPins};
  if(value===null)delete nextPins[endpoint(p)];
  else {
    const pin=value.trim();
    if(!validPin(pin))throw new Error('请填写以 SHA256: 开头的完整主机指纹');
    if(pin===knownPin(p))throw new Error('备用指纹应与当前指纹不同');
    if(stagedPin(p))throw new Error('请先移除已有的备用指纹');
    nextPins[endpoint(p)]=pin;
  }
  save({...state,nextPins});
}
export function requireProfile() {
  const p=current();
  if(!p)throw new Error('请先保存服务器设置');
  const pin=knownPin(p);
  if(!pin)throw new Error('请先获取并核对服务器主机指纹');
  const nextPin=stagedPin(p);
  return {...normalize(p),pin,...(nextPin?{nextPin}:{})};
}
