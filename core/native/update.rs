//! User-initiated updates. Only the native side chooses a package and opens it.
#[path = "update_source.rs"]
mod source;

#[cfg(not(target_os = "android"))]
use std::path::Path;
use std::path::PathBuf;
use tauri::{Manager, State};
use tokio::sync::Mutex;

const CURRENT: &str = env!("CARGO_PKG_VERSION");
const BUSY: &str = "有一项更新操作正在进行";

#[derive(Default)]
pub(crate) struct Updates(Mutex<Option<(String, PathBuf)>>);

#[derive(serde::Serialize)]
pub(crate) struct Check {
    current: &'static str,
    latest: String,
    available: bool,
}

#[tauri::command]
pub(crate) async fn update_check(state: State<'_, Updates>) -> Result<Check, String> {
    let _guard = state.inner().0.try_lock().map_err(|_| BUSY)?;
    let latest = source::check(CURRENT).await?;
    Ok(Check {
        current: CURRENT,
        available: latest != CURRENT,
        latest,
    })
}

#[tauri::command]
pub(crate) async fn update_install(
    app: tauri::AppHandle,
    state: State<'_, Updates>,
    version: String,
) -> Result<&'static str, String> {
    let mut pending = state.inner().0.try_lock().map_err(|_| BUSY)?;
    let cache = app
        .path()
        .app_cache_dir()
        .map_err(|_| "找不到应用缓存目录")?;
    let path = match pending.take() {
        // Only Android returns "permission". The APK remains in its private cache.
        // The platform bridge rechecks the app ID, signature and version on both calls.
        Some((v, path)) if version == v && path.is_file() => path,
        _ => source::download(CURRENT, &version, &cache, std::env::consts::OS).await?,
    };
    let result = install(&path).inspect_err(|_| {
        let _ = std::fs::remove_file(&path);
        if let Some(dir) = path.parent() {
            let _ = std::fs::remove_dir(dir);
        }
    })?;
    if result == "permission" {
        *pending = Some((version, path));
    }
    Ok(result)
}

#[cfg(target_os = "android")]
use crate::update_android::install;

#[cfg(windows)]
fn install(path: &Path) -> Result<&'static str, String> {
    // Interactive NSIS install. Do not elevate, auto-accept or kill a live client.
    std::process::Command::new(path)
        .current_dir(path.parent().ok_or("无效的更新目录")?)
        .spawn()
        .map_err(|_| "无法启动 Windows 安装程序，请检查系统提示")?;
    Ok("installer")
}

#[cfg(target_os = "macos")]
fn install(path: &Path) -> Result<&'static str, String> {
    let result = std::process::Command::new("/usr/bin/open")
        .args(["-b", "com.apple.installer"])
        .arg(path)
        .status();
    if result.is_ok_and(|s| s.success()) {
        Ok("installer")
    } else {
        Err("无法启动 macOS 安装器，请检查系统提示".into())
    }
}

#[cfg(not(any(windows, target_os = "macos", target_os = "android")))]
fn install(_: &Path) -> Result<&'static str, String> {
    Err("当前平台不支持应用内更新".into())
}
