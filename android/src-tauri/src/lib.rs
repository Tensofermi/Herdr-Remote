#[cfg(target_os = "android")]
mod device;
mod ipc;
#[path = "../../../core/native/speech.rs"]
mod speech;
#[path = "../../../core/native/update.rs"]
mod update;
#[cfg(target_os = "android")]
mod update_android;
// Host-side builds of this mobile crate have no access to the Android Keystore.
#[cfg(not(target_os = "android"))]
mod device {
    pub(crate) fn credential() -> Result<herdr_core::DeviceSecret, String> {
        Err("请在 Android 设备上使用本机密钥".to_owned())
    }

    pub(crate) fn generate(_: Option<String>) -> Result<String, String> {
        Err("请在 Android 设备上生成设备密钥".to_owned())
    }
}

// Checking this Android crate on a desktop host must never access the
// desktop app's credentials. Android targets always use device.rs above.
#[cfg(any(windows, target_os = "macos"))]
mod keys {
    pub(crate) fn read_speech_key() -> Result<Option<String>, String> {
        Ok(None)
    }

    pub(crate) fn write_speech_key(_: String) -> Result<(), String> {
        Err("请在 Android 设备上保存语音凭据".into())
    }

    pub(crate) fn clear_speech_key() -> Result<(), String> {
        Ok(())
    }
}

use herdr_core::Sessions;
use std::sync::Arc;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .manage(Arc::new(Sessions::default()))
        .manage(speech::Speech::default())
        .manage(update::Updates::default())
        .invoke_handler(tauri::generate_handler![
            update::update_check,
            update::update_install,
            speech::speech_configured,
            speech::speech_configure,
            speech::speech_audio,
            speech::speech_stop,
            ipc::ssh_keygen,
            ipc::herdr_probe,
            ipc::herdr_test,
            ipc::herdr_open,
            ipc::herdr_write,
            ipc::herdr_resize,
            ipc::herdr_close,
            ipc::herdr_ping,
            ipc::herdr_diagnose,
            ipc::herdr_quota,
            ipc::herdr_projects,
            ipc::herdr_panes,
            ipc::herdr_catalog,
            ipc::herdr_models,
            ipc::herdr_launch,
            ipc::herdr_rename,
            ipc::herdr_finish,
            ipc::herdr_read,
            ipc::herdr_check,
            ipc::herdr_send,
            ipc::herdr_key,
            ipc::herdr_focus,
            ipc::agent::herdr_attach,
            ipc::agent::herdr_question,
            ipc::agent::herdr_answer,
            ipc::herdr_history,
            ipc::herdr_upload,
            ipc::herdr_preview_file,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Herdr Remote");
}
