//! Meridian core domain library.
//!
//! It owns the shared business logic used by both the Axum web server and the
//! Tauri desktop shell: confined file browsing, SQLite metadata, tag/filter
//! rules, parsing/download queues, duplicate detection, history and integrity
//! verification.
//!
//! Layout:
//! - `platform/`: shared infrastructure (SQLite, settings, external tools, events, runtime state)
//! - `modules/files/`: path confinement, listing/search/enrichment, tags and file service methods
//! - `modules/media/`: metadata parsing, queues/downloads, duplicates, workers, library and media service methods
//! - `service.rs`: thin `AppService` facade preserving the existing public API

pub mod config;
pub mod error;
pub mod models;
pub mod modules;
pub mod platform;
pub mod service;

pub use config::CoreConfig;
pub use error::CoreError;
pub use service::AppService;

// Backwards-compatible module paths for existing callers (server, tooling, tests).
pub mod db {
    pub use crate::platform::db::*;
}
pub mod tools {
    pub use crate::platform::tools::*;
}
pub mod files {
    pub use crate::modules::files::listing::*;
    pub use crate::modules::files::paths::*;
    pub use crate::modules::files::tags::*;
}
pub mod tags {
    pub use crate::modules::files::tags::*;
}
#[cfg(feature = "downloads")]
pub mod duplicates {
    pub use crate::modules::media::duplicates::*;
}
pub mod media {
    pub use crate::modules::media::parse::*;
}
