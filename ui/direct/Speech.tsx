import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { ChevronRight, LoaderCircle, Pause, Play, RotateCcw, RotateCw, Square, Volume2 } from 'lucide-react';
import { Player, rates, savedVoice, speechText, stopSpeech, type Playback, type Progress, type Voice } from './speechPlayer';
import './speech.css';

let agreed = false;

function clock(seconds: number) {
  const s = Math.floor(Math.max(0, seconds));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

function Transport({player, mode, progress}: {player: Player; mode: Playback; progress?: Progress}) {
  // Freeze the scale while scrubbing. Duration estimates may change as more PCM arrives.
  const [preview, setPreview] = useState<{time: number; duration: number}>();
  const adjusting = useRef(false);
  const position = preview?.time ?? progress?.position ?? 0;
  const duration = preview?.duration ?? progress?.duration ?? 0;
  const paused = mode === 'paused';
  const caption = paused ? '继续朗读' : '暂停朗读';
  function finish(target?: HTMLInputElement) {
    if (!adjusting.current) return;
    adjusting.current = false;
    setPreview(undefined);
    if (target) player.seek(target.valueAsNumber);
  }
  return <div className="hd-transport" role="group" aria-label="朗读控制">
    <div className="hd-play-info">
      <span>{clock(position)}</span>
      <span>{mode === 'loading' ? <span role="status"><LoaderCircle size={14}/>合成中</span> :
        progress && `第 ${progress.part} / ${progress.parts} 段`}</span>
      <span>{progress?.estimated && '约 '}{duration ? clock(duration) : '—'}</span>
    </div>
    <input type="range" min="0" max={duration} step="0.1" value={Math.min(position,duration)}
      disabled={!duration} aria-label="朗读进度" aria-valuetext={clock(position)}
      onPointerDown={event => {
        if (event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        adjusting.current = true;
        setPreview({time: position, duration});
      }}
      onChange={event => {
        const time = event.currentTarget.valueAsNumber;
        if (adjusting.current) setPreview({time, duration});
        else player.seek(time);
      }}
      onPointerUp={event => finish(event.currentTarget)}
      onPointerCancel={() => finish()} onLostPointerCapture={() => finish()}
      onKeyDown={event => {
        if (/^(Arrow(Left|Right|Up|Down)|Home|End|PageUp|PageDown)$/.test(event.key)) adjusting.current = true;
      }}
      onKeyUp={event => finish(event.currentTarget)} onBlur={() => finish()}/>
    <div className="hd-play-row">
      <button type="button" className="hd-play-main" aria-label={caption} title={caption} disabled={progress?.needsConfirm}
        onClick={() => player.toggle()}>{paused ? <Play size={18}/> : <Pause size={18}/>}</button>
      <button type="button" aria-label="后退 15 秒" title="后退 15 秒" onClick={() => player.skip(-15)}>
        <RotateCcw size={22}/><small>15</small>
      </button>
      <button type="button" aria-label="前进 15 秒" title="前进 15 秒" onClick={() => player.skip(15)}>
        <RotateCw size={22}/><small>15</small>
      </button>
      <select aria-label="朗读倍速" value={progress?.rate ?? 1}
        onChange={event => player.setRate(Number(event.currentTarget.value))}>
        {rates.map(rate => <option key={rate} value={rate}>{rate}×</option>)}
      </select>
      <button type="button" aria-label="停止朗读" title="停止朗读" onClick={() => player.stop()}><Square size={17}/></button>
    </div>
    {progress?.needsConfirm && <div className="hd-speech-question">
      <p>这段音频已从缓存移除。重新合成可能产生费用。</p>
      <button type="button" onClick={() => player.confirmSeek(true)}>重新合成</button>
      <button type="button" onClick={() => player.confirmSeek(false)}>取消</button>
    </div>}
  </div>;
}

function usePlayback() {
  const player = useRef<Player>();
  const [progress, update] = useState<Progress>();
  const [mode, setMode] = useState<Playback>('idle');
  const [error, setError] = useState('');
  useEffect(() => () => player.current?.stop(), []);
  function play(text: string) {
    try {
      update(undefined);
      player.current = new Player((state, message) => {
        setMode(state);
        setError(message || '');
      }, update);
      void player.current.play(text);
    } catch { setError('此设备无法启动音频播放'); }
  }
  const controls = mode !== 'idle' && player.current &&
    <Transport player={player.current} mode={mode} progress={progress}/>;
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
