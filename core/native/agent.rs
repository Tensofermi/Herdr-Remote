//! Shared Android and desktop IPC. Only Rust chooses the remote command.
use super::Events;
use herdr_core::{AgentTarget, Sessions};
use std::sync::Arc;
use tauri::{AppHandle, State};

#[tauri::command]
pub(crate) async fn herdr_attach(
    app: AppHandle,
    state: State<'_, Arc<Sessions>>,
    parent: u64,
    gen: u64,
    target: AgentTarget,
    cols: u32,
    rows: u32,
) -> Result<(), String> {
    state
        .inner()
        .attach(Events(app), parent, gen, target, cols, rows)
        .await
}

#[tauri::command]
pub(crate) async fn herdr_question(
    state: State<'_, Arc<Sessions>>,
    gen: u64,
    target: AgentTarget,
) -> Result<String, String> {
    state.question(gen, target).await
}

#[tauri::command]
pub(crate) async fn herdr_answer(
    state: State<'_, Arc<Sessions>>,
    gen: u64,
    target: AgentTarget,
    token: String,
    value: serde_json::Value,
) -> Result<(), String> {
    state.answer(gen, target, token, value).await
}
