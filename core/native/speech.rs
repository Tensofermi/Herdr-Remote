//! Shared Tauri adapter. Only the native client can read a stored API key.
//! Text POSTs go to a fixed HTTPS origin. Never redirect, retry, or forward
//! server bodies/errors (which could contain credentials or prompt text).
use serde::Serialize;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{ipc::Response, State};
use tokio::sync::oneshot;
use zeroize::Zeroizing;

#[cfg(target_os = "android")]
use crate::device as storage;
#[cfg(any(windows, target_os = "macos"))]
use crate::keys as storage;

#[cfg(not(any(windows, target_os = "macos", target_os = "android")))]
mod storage {
    pub fn read_speech_key() -> Result<Option<String>, String> {
        Ok(None)
    }
    pub fn write_speech_key(_: String) -> Result<(), String> {
        Err("当前平台没有密钥库".into())
    }
    pub fn clear_speech_key() -> Result<(), String> {
        Ok(())
    }
}

const API: &str = "https://api.deepseek.com/v1/tools/tts";
const KEY_ERROR: &str = "无法访问语音凭据，请检查设备解锁状态和应用权限";
const NO_KEY: &str = "请先在设置的「语音朗读」里保存 DeepSeek API Key";
const CANCELLED: &str = "已停止朗读";

#[derive(Default)]
pub(crate) struct Speech(Mutex<Job>);

#[derive(Default)]
struct Job {
    serial: u64,
    cancel: Option<oneshot::Sender<()>>,
}

impl Job {
    // A stop can overtake a pending IPC request. A cancelled serial must
    // never start a second request, especially on a metered endpoint.
    fn start(&mut self, serial: u64) -> Result<oneshot::Receiver<()>, String> {
        if serial <= self.serial {
            return Err(CANCELLED.into());
        }
        let (cancel, stopped) = oneshot::channel();
        self.serial = serial;
        self.cancel = Some(cancel); // dropping the previous sender cancels its job
        Ok(stopped)
    }

    fn stop(&mut self, serial: u64) {
        if serial >= self.serial {
            self.serial = serial;
            self.cancel = None;
        }
    }
}

async fn read_secret() -> Result<Option<Zeroizing<String>>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        storage::read_speech_key().map(|s| s.map(Zeroizing::new))
    })
    .await
    .map_err(|_| KEY_ERROR)?
    .map_err(|_| KEY_ERROR.into())
}

#[tauri::command]
pub(crate) async fn speech_configured() -> Result<bool, String> {
    Ok(read_secret().await?.is_some())
}

#[tauri::command]
pub(crate) async fn speech_configure(key: Option<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(key) = key {
            let mut secret = Zeroizing::new(key);
            if !(8..=1024).contains(&secret.len()) || !secret.bytes().all(|b| b.is_ascii_graphic())
            {
                return Err("请检查 DeepSeek API Key 的格式".to_owned());
            }
            storage::write_speech_key(std::mem::take(&mut *secret))
        } else {
            storage::clear_speech_key()
        }
        .map_err(|_| KEY_ERROR.to_owned())
    })
    .await
    .map_err(|_| KEY_ERROR.to_owned())?
}

#[derive(Serialize)]
struct Request<'a> {
    text: &'a str,
    voice_id: &'a str,
    format: &'static str,
    filter_markdown: bool,
}

fn request<'a>(text: &'a str, voice: &'a str) -> Result<Request<'a>, String> {
    // Bounded sentence groups keep each IPC response small, even on mobile.
    // 512 UTF-8 bytes is also well inside both provider request limits.
    if text.trim().is_empty() || text.len() > 512 || !matches!(voice, "stella" | "tide") {
        return Err("朗读内容或音色无效".into());
    }
    Ok(Request {
        text,
        voice_id: voice,
        format: "pcm",
        filter_markdown: true,
    })
}

fn failure(status: u16) -> String {
    match status {
        400 => "内容无法朗读，请检查文本或内容审核限制",
        401 | 403 => "DeepSeek 语音鉴权失败，请检查 API Key 和账号权限",
        402 => "DeepSeek 账户余额不足",
        429 => "语音请求过于频繁，请稍后再试",
        503 => "语音服务繁忙，请稍后再试",
        504 => "语音合成超时",
        _ => "语音合成失败，请稍后再试",
    }
    .into()
}

async fn synthesize(text: &str, voice: &str) -> Result<Response, String> {
    let params = request(text, voice)?;
    let secret = read_secret().await?.ok_or(NO_KEY)?;
    let client = reqwest::Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .connect_timeout(Duration::from_secs(12))
        .timeout(Duration::from_secs(75))
        .build()
        .map_err(|_| "无法初始化语音服务")?;
    let request = client.post(API).bearer_auth(secret.as_str()).json(&params);
    drop(secret);
    let mut response = request.send().await.map_err(|error| {
        if error.is_timeout() {
            "语音合成超时"
        } else {
            "无法连接 DeepSeek 语音服务"
        }
    })?;
    if response.status().as_u16() != 200 {
        return Err(failure(response.status().as_u16()));
    }
    if response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .is_some_and(|h| {
            let mime = h
                .to_str()
                .unwrap_or("")
                .split(';')
                .next()
                .unwrap_or("")
                .trim();
            !matches!(
                mime,
                "audio/pcm" | "audio/x-pcm" | "audio/raw" | "application/octet-stream"
            )
        })
    {
        return Err("语音服务没有返回 PCM 音频".into());
    }
    let mut audio = Vec::new();
    while let Some(bytes) = response
        .chunk()
        .await
        .map_err(|_| "语音传输中断，已停止播放")?
    {
        if audio.len() + bytes.len() > 8 * 1024 * 1024 {
            return Err("单段音频过长，已停止播放".into());
        }
        audio.extend_from_slice(&bytes);
    }
    if audio.is_empty() || audio.len() % 2 != 0 {
        return Err("音频不完整，已停止播放".into());
    }
    Ok(Response::new(audio))
}

#[tauri::command]
pub(crate) async fn speech_audio(
    state: State<'_, Speech>,
    serial: u64,
    text: String,
    voice: String,
) -> Result<Response, String> {
    let stopped = state
        .inner()
        .0
        .lock()
        .map_err(|_| CANCELLED)?
        .start(serial)?;
    tokio::select! {
        biased;
        _ = stopped => Err(CANCELLED.into()),
        result = synthesize(&text, &voice) => result
    }
}

#[tauri::command]
pub(crate) fn speech_stop(state: State<'_, Speech>, serial: u64) {
    if let Ok(mut job) = state.inner().0.lock() {
        job.stop(serial);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cancellation_is_scoped_and_never_resubmits() {
        let mut job = Job::default();
        job.stop(10);
        assert!(job.start(10).is_err());
        let mut first = job.start(11).unwrap();
        let mut next = job.start(12).unwrap();
        job.stop(11);
        assert_eq!(first.try_recv(), Err(oneshot::error::TryRecvError::Closed));
        assert_eq!(next.try_recv(), Err(oneshot::error::TryRecvError::Empty));
        job.stop(12);
        assert_eq!(next.try_recv(), Err(oneshot::error::TryRecvError::Closed));
    }
    #[test]
    fn requests_are_bounded_and_use_only_declared_voices() {
        assert!(request("  ", "stella").is_err());
        assert!(request("示例", "other").is_err());
        assert!(request(&"界".repeat(171), "tide").is_err());
        assert_eq!(request("示例", "tide").unwrap().format, "pcm");
        assert!(failure(401).contains("鉴权"));
        assert!(failure(429).contains("频繁"));
    }
}
