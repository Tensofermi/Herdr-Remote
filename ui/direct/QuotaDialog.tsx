import { useLayoutEffect, useRef } from 'react';
import { Asterisk, CodeXml, RefreshCw, Sparkles, X } from 'lucide-react';
import type { QuotaReport } from './wire.generated';
import './quota.css';

type Provider = QuotaReport['providers'][number];
type Row = Provider['rows'][number];
type Props = {
  report?: QuotaReport;
  busy: boolean;
  error: string;
  refresh: () => void;
  close: () => void;
};

const providers = {
  codex: {name:'Codex', icon:CodeXml},
  agy: {name:'AGY', icon:Sparkles},
  claude: {name:'Claude Code', icon:Asterisk},
};
const groups = {
  codex:'Codex', gemini:'Gemini', agy_shared:'Claude 与 GPT 共享',
  claude:'全部模型', opus:'Opus', sonnet:'Sonnet', oauth:'OAuth 应用',
};
const failures = {
  missing:'服务器未找到此客户端', login:'请先在服务器上登录', timeout:'查询超时',
  unavailable:'暂时无法获取额度', unsupported:'当前版本或账号不支持查询',
};

function localTime(seconds?:number|null) {
  if (seconds == null) return '';
  const date = new Date(seconds * 1000);
  if (!Number.isFinite(date.getTime())) return '';
  const pad = (n:number) => String(n).padStart(2,'0');
  return pad(date.getMonth()+1)+'/'+pad(date.getDate())+' '+pad(date.getHours())+':'+pad(date.getMinutes());
}

function period(minutes:number) {
  if (minutes === 10080) return '每周';
  if (minutes % 1440 === 0) return minutes/1440+' 天';
  if (minutes % 60 === 0) return minutes/60+' 小时';
  return minutes+' 分钟';
}

function Limit({row}:{row:Row}) {
  const label = period(row.windowMinutes);
  const reset = localTime(row.resetsAt);
  const expired = row.resetsAt != null && row.resetsAt * 1000 <= Date.now();
  const left = Math.round(row.remaining * 10) / 10;
  return <div className="quota-limit">
    <span>{label}</span>
    <div className="quota-track" role="progressbar" aria-label={groups[row.group]+' '+label+'剩余额度'}
      aria-valuenow={left} aria-valuemin={0} aria-valuemax={100}>
      <div style={{width:left+'%'}}/>
    </div>
    <strong>剩余 {left}%</strong>
    <span className="quota-reset">{expired ? '重置前记录' : reset ? reset+' 重置' : '重置时间未知'}</span>
  </div>;
}

function ProviderQuota({provider}:{provider:Provider}) {
  const {id,rows,error,updatedAt} = provider;
  const {name,icon:Icon} = providers[id];
  const updated = localTime(updatedAt);
  const pools = [...new Set(rows.map(row=>row.group))];
  return <section className="quota-provider" aria-label={name}>
    <div className="quota-heading">
      <h3><Icon size={18} aria-hidden/>{name}</h3>
      {updated && <span>上次更新 {updated}</span>}
    </div>
    {error && <p className="quota-warning">{failures[error]}{rows.length>0 && '，以下为上次结果'}</p>}
    {!error && !rows.length && <p>暂无额度数据</p>}
    {pools.map(group=><div key={group} className="quota-pool">
      {(group!==id || pools.length>1) && <h4>{groups[group]}</h4>}
      {rows.filter(row=>row.group===group).map(row=><Limit key={row.windowMinutes} row={row}/>)}
    </div>)}
  </section>;
}

export function QuotaDialog({report,busy,error,refresh,close}:Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(()=>{
    const node = dialog.current!;
    node.showModal();
    return ()=>node.close();
  },[]);
  const checked = localTime(report?.checkedAt);
  const hasData = report?.providers.some(p=>p.rows.length);
  return <dialog ref={dialog} className="hd-quota" role="dialog" aria-modal="true" aria-label="账号额度"
    onCancel={e=>{e.preventDefault();close()}}
    onKeyDown={e=>e.stopPropagation()}
    onTouchStart={e=>e.stopPropagation()} onTouchEnd={e=>e.stopPropagation()}
    onClick={e=>{e.stopPropagation();if(e.target===e.currentTarget)close()}}>
    <div className="quota-panel">
      <div className="quota-header">
        <h2>账号额度</h2>
        <button type="button" aria-label="刷新额度" className="quota-refresh" disabled={busy} onClick={refresh}>
          <RefreshCw size={16} aria-hidden/>刷新
        </button>
        <button type="button" aria-label="关闭额度" onClick={close}><X size={20} aria-hidden/></button>
      </div>
      <div className="quota-summary" role="status">
        {busy ? '正在刷新，请稍后' : checked && '上次查询 '+checked}
        <span>本机时间</span>
      </div>
      <div className="quota-body" tabIndex={0} role="region" aria-label="额度详情">
        {error && <p role="alert">额度刷新失败，请稍后重试。{hasData && '以下为上次结果。'}</p>}
        {!busy && !error && !report?.providers.length && <p>暂无额度数据，请点击刷新。</p>}
        {report?.providers.map(provider=><ProviderQuota key={provider.id} provider={provider}/>)}
      </div>
    </div>
  </dialog>;
}
