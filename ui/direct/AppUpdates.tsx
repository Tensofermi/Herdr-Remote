import { useId, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { ArrowDownToLine, CircleArrowUp, LoaderCircle } from 'lucide-react';
import './appUpdates.css';

type Release = {current: string; latest: string; available: boolean};
type Handoff = 'permission' | 'installer';
type Status = 'idle' | 'checking' | 'latest' | 'downloading' | Handoff;
type State = {status: Status; target?: string; error?: string};

// Keep an in-flight download and its result when settings close or SSH reconnects.
export function useAppUpdates(current: string, platform: 'android' | 'desktop') {
  const [{status, target, error}, set] = useState<State>({status:'idle'});
  const policy = useId();
  const pending = useRef(false);
  const busy = status === 'checking' || status === 'downloading';

  async function run(retry?: string) {
    if (pending.current) return;
    pending.current = true;
    let install = retry;
    try {
      if (!install) {
        set({status:'checking'});
        const result = await invoke<Release>('update_check');
        if (result.current !== current || typeof result.latest !== 'string' || !result.latest ||
            typeof result.available !== 'boolean') {
          throw '无法核对版本信息';
        }
        if (!result.available) {
          set({status:'latest'});
          return;
        }
        install = result.latest;
      }
      set({status:'downloading', target:install});
      const action = await invoke<Handoff>('update_install', {version:install});
      if (action !== 'permission' && action !== 'installer') throw '未能打开系统安装程序';
      set({status:action, target:install});
    } catch (e) {
      const reason = typeof e === 'string' && e.trim() ? e : '请稍后重试';
      set({status:'idle', target:install,
        error:(install ? '更新失败，' : '检测失败，') + reason});
    } finally {
      pending.current = false;
    }
  }

  const labels: Record<Status, string> = {
    idle:'',
    checking:'正在检测新版本…',
    latest:'已是最新版本',
    downloading:'正在下载并校验 ' + target + '…',
    permission:'请允许此来源安装应用，返回后点「继续安装」。',
    installer:'已打开 ' + target + ' 的安装程序。' + (platform === 'android'
      ? '请按系统提示确认安装。' : '请保存草稿并退出 Herdr Remote，再继续安装。'),
  };
  return <div className="app-updates" role="group" aria-label="应用更新">
    <div className="app-version">
      <CircleArrowUp size={18}/>当前版本 <span>{current}</span>
      <button type="button" aria-describedby={policy} disabled={busy} onClick={() => run()}>检测更新</button>
    </div>
    <div id={policy} className="app-policy">发现新版会自动下载并打开安装程序，安装需你确认。</div>
    {labels[status] && <div role="status">{busy && <LoaderCircle size={16}/>}{labels[status]}</div>}
    {error && <div role="alert">{error}</div>}
    {target && (error || status === 'permission') &&
      <button type="button" className="app-install" onClick={() => run(target)}>
        <ArrowDownToLine size={16}/>{status === 'permission' ? '继续安装' : '重试下载并安装'}
      </button>}
  </div>;
}
