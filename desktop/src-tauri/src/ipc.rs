//! Keep the WebView contract independent of the desktop's credential stores.
use crate::keys::{self, KeySource, PublicKeys};
use herdr_core::{HistoryRequest, LaunchRequest, Sessions, TerminalEvents};
use serde::Serialize;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, State};

type Session<'a> = State<'a, Arc<Sessions>>;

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

// macOS may ask the user for Keychain access. Do not block the UI thread.
async fn blocking<T: Send + 'static>(
    task: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|_| "系统凭据服务暂不可用".to_owned())?
}

#[tauri::command]
async fn desktop_save_preview(name: String, url: String) -> Result<String, String> {
    blocking(move || {
        let downloads = dirs::download_dir().ok_or("找不到本机下载目录")?;
        herdr_core::save_preview(&downloads, &name, &url)
    })
    .await
}

#[tauri::command]
async fn desktop_keys() -> Result<PublicKeys, String> {
    blocking(keys::list).await
}

#[tauri::command]
async fn desktop_generate(device_name: Option<String>) -> Result<String, String> {
    blocking(move || keys::generate(device_name)).await
}

#[tauri::command]
async fn herdr_probe(profile: herdr_core::Profile) -> Result<String, String> {
    herdr_core::probe(&profile).await
}

#[tauri::command]
async fn herdr_test(profile: herdr_core::Profile, source: KeySource) -> Result<(), String> {
    let private = blocking(move || keys::for_connection(source)).await?;
    herdr_core::test_connection(private, &profile).await
}

#[tauri::command]
async fn herdr_open(
    profile: herdr_core::Profile,
    app: AppHandle,
    state: Session<'_>,
    gen: u64,
    cols: u32,
    rows: u32,
    source: KeySource,
) -> Result<(), String> {
    let private = blocking(move || keys::for_connection(source)).await?;
    state
        .inner()
        .open(Events(app), private, cols, rows, gen, profile)
        .await
}

#[tauri::command]
fn herdr_resize(state: Session<'_>, gen: u64, cols: u32, rows: u32) -> Result<(), String> {
    state.resize(gen, cols, rows)
}

#[tauri::command]
fn herdr_close(state: Session<'_>, gen: u64) {
    state.close(gen)
}

// Tauri exposes the argument names in camelCase, as on Android.
macro_rules! relay {
    ($($cmd:ident => $method:ident($($arg:ident: $ty:ty),*) -> $out:ty;)*) => {
        $(
            #[tauri::command]
            async fn $cmd(state: Session<'_>, gen: u64, $($arg: $ty),*) -> Result<$out, String> {
                state.$method(gen, $($arg),*).await
            }
        )*
    }
}

relay! {
    herdr_write => write(data: String) -> ();
    herdr_ping => ping() -> ();
    herdr_diagnose => diagnose() -> herdr_core::Diagnostics;
    herdr_quota => quota(mode: String) -> String;
    herdr_projects => projects(request: serde_json::Value) -> String;
    herdr_panes => pane_updates(probe: Option<bool>) -> String;
    herdr_catalog => catalog(kind: String) -> String;
    herdr_models => models(kind: String) -> String;
    herdr_finish => finish(pane_id: String, terminal_id: String, binding: String) -> ();
    herdr_read => read(pane_id: String, terminal_id: String, binding: Option<String>, lines: Option<u32>) -> String;
    herdr_check => check(pane_id: String, terminal_id: String, binding: Option<String>, focused: bool) -> ();
    herdr_send => send(pane_id: String, terminal_id: String, binding: String, text: String, enter: bool) -> ();
    herdr_key => key(pane_id: String, terminal_id: String, binding: String, key: String) -> ();
    herdr_focus => focus(pane_id: String, terminal_id: String, binding: String) -> ();
    herdr_upload => upload(data: String) -> String;
    herdr_upload_file => upload_file(name: String, data: String) -> String;
    herdr_preview_file => preview_file(pane_id: String, terminal_id: String, path: String) -> String;
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
async fn herdr_launch(
    state: Session<'_>,
    gen: u64,
    request_id: String,
    workspace_id: String,
    kind: String,
    session_id: Option<String>,
    model: Option<String>,
    effort: Option<String>,
) -> Result<String, String> {
    state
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
async fn herdr_rename(
    state: Session<'_>,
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

#[allow(clippy::too_many_arguments)]
#[tauri::command]
async fn herdr_history(
    state: Session<'_>,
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

pub(crate) fn run() {
    let context = tauri::generate_context!();
    if std::env::args_os()
        .skip(1)
        .any(|arg| arg == "--offline-smoke")
    {
        return smoke::run(context);
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .manage(Arc::new(Sessions::default()))
        .manage(crate::speech::Speech::default())
        .manage(crate::update::Updates::default())
        .invoke_handler(tauri::generate_handler![
            crate::update::update_check,
            crate::update::update_install,
            crate::speech::speech_configured,
            crate::speech::speech_configure,
            crate::speech::speech_audio,
            crate::speech::speech_stop,
            desktop_keys,
            desktop_save_preview,
            desktop_generate,
            herdr_probe,
            herdr_test,
            herdr_open,
            herdr_write,
            herdr_resize,
            herdr_close,
            herdr_ping,
            herdr_diagnose,
            herdr_quota,
            herdr_projects,
            herdr_panes,
            herdr_catalog,
            herdr_models,
            herdr_launch,
            herdr_rename,
            herdr_finish,
            herdr_read,
            herdr_check,
            herdr_send,
            herdr_key,
            herdr_focus,
            agent::herdr_attach,
            agent::herdr_question,
            agent::herdr_answer,
            herdr_history,
            herdr_upload,
            herdr_upload_file,
            herdr_preview_file,
        ])
        .run(context)
        .expect("error while running Herdr Remote");
}

// A successful process start alone cannot show whether the bundled UI loaded.
// In smoke mode register only its first IPC call, without the OS credential
// store, SSH state, file commands or link opener.
mod smoke {
    use super::PublicKeys;
    use tauri::{utils::config::AppDirectoriesOverride, AppHandle, Context, Wry};

    #[tauri::command(rename = "desktop_keys")]
    fn smoke_keys(app: AppHandle) -> PublicKeys {
        app.exit(40); // Distinct from an ordinary window close or startup error.
        PublicKeys::default()
    }

    pub(super) fn run(mut context: Context<Wry>) {
        let root = std::env::temp_dir().join(format!("herdr-romote-smoke-{}", std::process::id()));
        std::fs::create_dir(&root).expect("cannot create a fresh offline smoke directory");
        let app = &mut context.config_mut().app;
        app.app_directories_override = Some(AppDirectoriesOverride::Root(root));
        for window in &mut app.windows {
            window.visible = false;
            window.focus = false;
            window.skip_taskbar = true;
            window.incognito = true;
        }
        tauri::Builder::default()
            .invoke_handler(tauri::generate_handler![smoke_keys])
            .run(context)
            .expect("offline smoke test failed");
    }
}
