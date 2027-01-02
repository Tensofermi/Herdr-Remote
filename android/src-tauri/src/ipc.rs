//! Android IPC names, request fields and terminal event payloads.

use std::sync::Arc;

use herdr_core::{HistoryRequest, LaunchRequest, Profile, Sessions, TerminalEvents};
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

#[tauri::command]
pub(crate) async fn ssh_keygen(old_public: Option<String>) -> Result<String, String> {
    crate::device::generate(old_public)
}

#[tauri::command]
pub(crate) async fn herdr_probe(profile: Profile) -> Result<String, String> {
    herdr_core::probe(&profile).await
}

#[tauri::command]
pub(crate) async fn herdr_test(profile: Profile) -> Result<(), String> {
    herdr_core::test_connection(device_key().await?, &profile).await
}

// Only native code reads the credential. Keystore I/O can block.
async fn device_key() -> Result<herdr_core::DeviceSecret, String> {
    tauri::async_runtime::spawn_blocking(crate::device::credential)
        .await
        .unwrap_or_else(|_| Err("读取设备密钥被中断，请手动连接".to_owned()))
}

#[derive(Clone, Serialize)]
struct Output<'a> {
    gen: u64,
    data: &'a [u8],
}

#[derive(Clone, Serialize)]
struct Closed {
    gen: u64,
    error: String,
}

#[path = "../../../core/native/agent.rs"]
pub(crate) mod agent;

struct Events(AppHandle);

impl TerminalEvents for Events {
    fn data(&self, gen: u64, data: &[u8]) -> bool {
        self.0.emit("herdr://data", Output { gen, data }).is_ok()
    }

    fn closed(&self, gen: u64, error: String) {
        let _ = self.0.emit("herdr://closed", Closed { gen, error });
    }
}

#[tauri::command]
pub(crate) async fn herdr_open(
    app: AppHandle,
    state: State<'_, Arc<Sessions>>,
    profile: Profile,
    cols: u32,
    rows: u32,
    gen: u64,
) -> Result<(), String> {
    state
        .inner()
        .open(Events(app), device_key().await?, cols, rows, gen, profile)
        .await
}

#[tauri::command]
pub(crate) async fn herdr_write(
    state: State<'_, Arc<Sessions>>,
    gen: u64,
    data: String,
) -> Result<(), String> {
    state.inner().write(gen, data).await
}

#[tauri::command]
pub(crate) fn herdr_resize(
    state: State<'_, Arc<Sessions>>,
    gen: u64,
    cols: u32,
    rows: u32,
) -> Result<(), String> {
    state.inner().resize(gen, cols, rows)
}

#[tauri::command]
pub(crate) fn herdr_close(state: State<'_, Arc<Sessions>>, gen: u64) {
    state.inner().close(gen);
}

#[tauri::command]
pub(crate) async fn herdr_diagnose(
    state: State<'_, Arc<Sessions>>,
    gen: u64,
) -> Result<herdr_core::Diagnostics, String> {
    state.inner().diagnose(gen).await
}

#[tauri::command]
pub(crate) async fn herdr_quota(
    state: State<'_, Arc<Sessions>>,
    gen: u64,
    mode: String,
) -> Result<String, String> {
    state.inner().quota(gen, mode).await
}

#[tauri::command]
pub(crate) async fn herdr_projects(
    state: State<'_, Arc<Sessions>>,
    gen: u64,
    request: serde_json::Value,
) -> Result<String, String> {
    state.inner().projects(gen, request).await
}

#[tauri::command]
pub(crate) async fn herdr_ping(state: State<'_, Arc<Sessions>>, gen: u64) -> Result<(), String> {
    state.inner().ping(gen).await
}

#[tauri::command]
pub(crate) async fn herdr_panes(
    state: State<'_, Arc<Sessions>>,
    gen: u64,
    probe: Option<bool>,
) -> Result<String, String> {
    state.inner().pane_updates(gen, probe).await
}

#[tauri::command]
pub(crate) async fn herdr_catalog(
    state: State<'_, Arc<Sessions>>,
    gen: u64,
    kind: String,
) -> Result<String, String> {
    state.inner().catalog(gen, kind).await
}

#[tauri::command]
pub(crate) async fn herdr_models(
    state: State<'_, Arc<Sessions>>,
    gen: u64,
    kind: String,
) -> Result<String, String> {
    state.inner().models(gen, kind).await
}

// Parameter names are part of the WebView IPC contract.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub(crate) async fn herdr_launch(
    state: State<'_, Arc<Sessions>>,
    gen: u64,
    request_id: String,
    workspace_id: String,
    kind: String,
    session_id: Option<String>,
    model: Option<String>,
    effort: Option<String>,
) -> Result<String, String> {
    state
        .inner()
        .launch(
            gen,
            LaunchRequest {
                request_id,
                workspace_id,
                kind,
                session_id,
                model,
                effort,
            },
        )
        .await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub(crate) async fn herdr_rename(
    state: State<'_, Arc<Sessions>>,
    gen: u64,
    pane_id: String,
    terminal_id: String,
    binding: String,
    kind: String,
    session_id: String,
    name: String,
    revision: u32,
) -> Result<String, String> {
    state
        .rename(
            gen,
            herdr_core::RenameRequest {
                pane_id,
                terminal_id,
                binding,
                kind,
                session_id,
                name,
                revision,
            },
        )
        .await
}

#[tauri::command]
pub(crate) async fn herdr_finish(
    state: State<'_, Arc<Sessions>>,
    gen: u64,
    pane_id: String,
    terminal_id: String,
    binding: String,
) -> Result<(), String> {
    state
        .inner()
        .finish(gen, pane_id, terminal_id, binding)
        .await
}

#[tauri::command]
pub(crate) async fn herdr_read(
    state: State<'_, Arc<Sessions>>,
    gen: u64,
    pane_id: String,
    terminal_id: String,
    binding: Option<String>,
    lines: Option<u32>,
) -> Result<String, String> {
    state
        .inner()
        .read(gen, pane_id, terminal_id, binding, lines)
        .await
}

#[tauri::command]
pub(crate) async fn herdr_check(
    state: State<'_, Arc<Sessions>>,
    gen: u64,
    pane_id: String,
    terminal_id: String,
    binding: Option<String>,
    focused: bool,
) -> Result<(), String> {
    state
        .inner()
        .check(gen, pane_id, terminal_id, binding, focused)
        .await
}

#[tauri::command]
pub(crate) async fn herdr_send(
    state: State<'_, Arc<Sessions>>,
    gen: u64,
    pane_id: String,
    terminal_id: String,
    binding: String,
    text: String,
    enter: bool,
) -> Result<(), String> {
    state
        .inner()
        .send(gen, pane_id, terminal_id, binding, text, enter)
        .await
}

#[tauri::command]
pub(crate) async fn herdr_key(
    state: State<'_, Arc<Sessions>>,
    gen: u64,
    pane_id: String,
    terminal_id: String,
    binding: String,
    key: String,
) -> Result<(), String> {
    state
        .inner()
        .key(gen, pane_id, terminal_id, binding, key)
        .await
}

#[tauri::command]
pub(crate) async fn herdr_focus(
    state: State<'_, Arc<Sessions>>,
    gen: u64,
    pane_id: String,
    terminal_id: String,
    binding: String,
) -> Result<(), String> {
    state
        .inner()
        .focus(gen, pane_id, terminal_id, binding)
        .await
}

// Parameter names are part of the WebView IPC contract.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub(crate) async fn herdr_history(
    state: State<'_, Arc<Sessions>>,
    gen: u64,
    pane_id: String,
    terminal_id: String,
    binding: String,
    limit: u32,
    outline: Option<bool>,
    around: Option<String>,
    before: Option<String>,
    after: Option<String>,
) -> Result<String, String> {
    state
        .inner()
        .history(
            gen,
            HistoryRequest {
                pane_id,
                terminal_id,
                binding,
                limit,
                outline,
                around,
                before,
                after,
            },
        )
        .await
}

#[tauri::command]
pub(crate) async fn herdr_upload(
    state: State<'_, Arc<Sessions>>,
    gen: u64,
    data: String,
) -> Result<String, String> {
    state.inner().upload(gen, data).await
}

#[tauri::command]
pub(crate) async fn herdr_preview_file(
    state: State<'_, Arc<Sessions>>,
    gen: u64,
    pane_id: String,
    terminal_id: String,
    path: String,
) -> Result<String, String> {
    state
        .inner()
        .preview_file(gen, pane_id, terminal_id, path)
        .await
}
