#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod ipc;
mod keys;
#[path = "../../../core/native/speech.rs"]
mod speech;
#[path = "../../../core/native/update.rs"]
mod update;

fn main() {
    ipc::run()
}
