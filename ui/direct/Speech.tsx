import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { ChevronRight, LoaderCircle, Pause, Play, Square, Volume2 } from 'lucide-react';
import { Player, savedVoice, speechText, stopSpeech, type Playback, type Voice } from './speechPlayer';
import './speech.css';

let agreed = false;

function usePlayback() {
  const player = useRef<Player>();
  const [mode, setMode] = useState<Playback>('idle');
  const [error, setError] = useState('');
  useEffect(() => () => player.current?.stop(), []);
  function play(text: string) {
    try {
      player.current = new Player((state, message) => {
        setMode(state);
        setError(message || '');
      });
      void player.current.play(text);
    } catch { setError('此设备无法启动音频播放'); }
  }
  const paused = mode === 'paused';
  const controls = mode !== 'idle' && <>
    {mode === 'loading' ? <span role="status"><LoaderCircle size={16}/>合成中</span> :
      <button type="button" aria-label={paused ? '继续朗读' : '暂停朗读'} title={paused ? '继续朗读' : '暂停朗读'}
        onClick={() => player.current?.toggle()}>{paused ? <Play size={17}/> : <Pause size={17}/>}</button>}
    <button type="button" aria-label="停止朗读" title="停止朗读" onClick={() => player.current?.stop()}><Square size={16}/></button>
  </>;
  return {play, controls, error, setError};
}

export function SpeechButton() {
  const {play, controls, error, setError} = usePlayback();
  const [pending, setPending] = useState<string>();
  if (pending !== undefined) return <div className="hd-speech-question">
    <p>朗读会把所选回复的正文交给 DeepSeek 合成语音，可能产生费用。本次打开应用时只询问一次。</p>
    <button type="button" onClick={() => { agreed = true; play(pending); setPending(undefined); }}>同意并朗读</button>
    <button type="button" onClick={() => setPending(undefined)}>取消</button>
  </div>;
  return <>
    {controls || <button type="button" title="朗读回复" aria-label="朗读回复" onClick={event => {
      const root = event.currentTarget.closest('.hd-message')?.querySelector('.prose-chat');
      const text = speechText(root || null);
      setError('');
      if (agreed) play(text);
      else setPending(text);
    }}><Volume2 size={17}/></button>}
    {error && <span role="alert">{error}</span>}
  </>;
}

export function SpeechSettings() {
  const [open, setOpen] = useState(false);
  return <details className="hd-speech-settings" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><Volume2 size={18}/>语音朗读<ChevronRight size={17}/></summary>
    {open && <SpeechForm/>}
  </details>;
}

function SpeechForm() {
  const {play, controls, error, setError} = usePlayback();
  const input = useRef<HTMLInputElement>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(true);
  const [voice, select] = useState(savedVoice);
  useEffect(() => {
    let current = true;
    invoke<boolean>('speech_configured')
      .then(exists => { if (current) setSaved(exists); })
      .catch(() => { if (current) setError('无法读取本机语音凭据'); })
      .finally(() => { if (current) setBusy(false); });
    return () => { current = false; };
  }, [setError]);

  async function configure(remove: boolean) {
    if (!input.current || busy) return;
    const key = remove ? null : input.current.value.trim();
    if (key === '') { setError('请输入 DeepSeek API Key'); return; }
    input.current.value = '';
    stopSpeech();
    setBusy(true);
    setError('');
    try {
      await invoke('speech_configure', {key});
      agreed = false;
      setSaved(!remove);
    } catch (e) { setError(typeof e === 'string' ? e : '保存语音凭据失败'); }
    finally { setBusy(false); }
  }
  return <div className="hd-speech-form">
    <p>用 DeepSeek 朗读助手回复。密钥保存在本机，独立于 SSH。试听和朗读会将相应文字发送给 DeepSeek，可能产生费用。</p>
    <label>DeepSeek API Key <small role="status">{busy ? '处理中…' : saved ? '已保存' : '未设置'}</small>
      <input ref={input} type="password" autoComplete="off" autoCorrect="off" spellCheck={false}
        aria-label="DeepSeek API Key" disabled={busy} maxLength={1024} placeholder={saved ? '输入新密钥可替换' : '输入密钥'}/>
    </label>
    <div>
      <button type="button" disabled={busy} onClick={() => configure(false)}>保存密钥</button>
      {saved && <button type="button" disabled={busy} onClick={() => configure(true)}>清除密钥</button>}
    </div>
    <div>音色
      {(['stella', 'tide'] as Voice[]).map(id => <button key={id} type="button" aria-pressed={id === voice}
        onClick={() => {
          stopSpeech();
          localStorage.setItem('herdr.speech.voice', id);
          select(id);
        }}>{id === 'stella' ? 'Stella' : 'Tide'}</button>)}
      {controls || <button type="button" disabled={busy || !saved} onClick={() => play('你好，这是一段语音朗读示例。')}>
        <Volume2 size={16}/>试听</button>}
    </div>
    {error && <p role="alert">{error}</p>}
  </div>;
}
