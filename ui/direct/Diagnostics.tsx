import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { ChevronRight, Stethoscope } from 'lucide-react';
import './diagnostics.css';

const names = {
  herdr:'Herdr 版本', socket:'面板接口', shell:'命令提示符',
  codex:'Codex 数据库', claude:'Claude 会话', agy:'AGY 数据库',
  agy_presence:'AGY 进程记录', agy_transcript:'AGY 对话文件',
  gm:'gm · AGY', cc:'cc · Claude', cx:'cx · Codex',
};
const states = {ok:'正常', warn:'需检查', error:'异常', unknown:'待确认'};
type Check = {id:keyof typeof names; state:keyof typeof states; code:string; message:string; detail:string; remedy:string};
type Report = {version:1; checks:Check[]};

function failure(error:unknown) {
  const reason=String(error);
  if(reason.includes('[diagnostic_schema]'))return '自检报告格式不兼容，请确认客户端版本 [diagnostic_schema]';
  if(reason.includes('[herdr_unavailable]'))return '无法访问 Herdr，请核对程序位置和默认会话 [herdr_unavailable]';
  return '自检未完成，请检查 SSH 连接和服务器的 Python 3 环境后重试。';
}

function CheckResult({check}:{check:Check}) {
  const {id,state,message,code,detail,remedy}=check;
  const [expanded,setExpanded]=useState(false);
  return <li data-check={id} data-result={state}>
    <div><b>{names[id]}</b><span>{states[state]}</span></div>
    <p>{message}</p>
    <div className="hd-check-links">
      <button type="button" aria-expanded={expanded} onClick={()=>setExpanded(!expanded)}>
        {expanded?'收起说明':'详情与建议'}<ChevronRight size={15}/>
      </button>
      {state!=='ok'&&<code>{code}</code>}
    </div>
    {expanded&&<article className="hd-check-guidance">
      <p>{detail}</p>
      <p><b>建议</b> {remedy}</p>
    </article>}
  </li>;
}

// Never cache reports across SSH generations. The native command checks the
// connection again after the remote helpers finish.
export function Diagnostics({gen}:{gen:number}) {
  const [results,setResults]=useState<Check[]>([]);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const current=useRef(false);
  useEffect(()=>{
    current.current=true;
    return ()=>{current.current=false};
  },[]);
  async function check(){
    if(!gen||busy)return;
    setBusy(true);setError('');setResults([]);
    try {
      const report=await invoke<Report>('herdr_diagnose',{gen});
      if(!current.current)return;
      if(report?.version!==1||!Array.isArray(report.checks)||!report.checks.length)
        throw '自检报告格式不兼容 [diagnostic_schema]';
      setResults(report.checks);
    } catch(e) {
      if(current.current)setError(failure(e));
    } finally { if(current.current)setBusy(false); }
  }
  return <details className="hd-diagnostics">
    <summary><Stethoscope size={18}/>服务器自检<ChevronRight size={17}/></summary>
    <p>只读检查 Herdr、助手数据格式和启动函数。不会运行助手、提交命令到面板或修改配置。</p>
    <div className="hd-check-run">
      <button type="button" disabled={busy} onClick={check}>{busy?'正在检查…':results.length||error?'重新自检':'开始自检'}</button>
      <span role="status">{results.length>0&&results.filter(row=>row.state==='ok').length+' / '+results.length+' 项正常'}</span>
    </div>
    {error&&<p role="alert">{error}</p>}
    {results.length>0&&<><ul>
      {results.map(check=><CheckResult key={check.id} check={check}/>)}
    </ul>
    <p>没有可用样本时会显示「待确认」。某个助手异常时，仍可从侧栏进入「终端」查看实际画面。</p></>}
  </details>;
}
