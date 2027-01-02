//! User-configured Herdr sessions for clients running on a Tokio runtime.
//!
//! Keep one [Sessions] handle per terminal. Terminal output goes to the supplied
//! [TerminalEvents] sink. Pane commands use separate, non-interactive channels
//! on the same authenticated connection.
//!
//! ```no_run
//! use herdr_core::{Sessions, TerminalEvents};
//! use std::sync::Arc;
//!
//! async fn attach(events: impl TerminalEvents, private_key: herdr_core::DeviceSecret, profile: herdr_core::Profile) -> Result<Arc<Sessions>, String> {
//!     let sessions = Arc::new(Sessions::default());
//!     sessions.open(events, private_key, 100, 32, 1, profile).await?;
//!     Ok(sessions)
//! }
//! ```

mod commands;
mod contract;
mod device;
mod diagnostics;
mod fault;
mod files;
mod projects;
mod reader;
mod session;
mod ssh;
mod work_dirs;

pub use commands::{AgentTarget, HistoryRequest, LaunchRequest, RenameRequest};
pub use device::keygen;
pub use diagnostics::Diagnostics;
#[cfg(feature = "desktop")]
pub use files::save_preview;
/// Prevent cancelled login tasks from dropping an unprotected private key string.
pub type DeviceSecret = zeroize::Zeroizing<String>;
pub use session::{Sessions, TerminalEvents};
pub use ssh::{probe, test_connection, Profile};
pub use work_dirs::WorkDirs;
