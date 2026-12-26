#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod ipc;
mod keys;
#[path = "../../../core/native/speech.rs"]
mod speech;

fn main() {
    ipc::run()
}
