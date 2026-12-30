//! Media domain module: metadata parsing, download queues, duplicate detection,
//! workers, library archive and service methods.

#[cfg(feature = "downloads")]
mod checkpoints;
#[cfg(feature = "downloads")]
pub mod downloads;
#[cfg(feature = "downloads")]
mod duplicate_actions;
#[cfg(feature = "downloads")]
pub mod duplicates;
#[cfg(feature = "library")]
pub mod library;
#[cfg(feature = "library")]
mod library_index;
pub(crate) mod lifecycle;
#[cfg(feature = "library")]
mod maintenance;
#[cfg(feature = "library")]
mod media_watch;
pub mod parse;
#[cfg(feature = "downloads")]
mod parse_diagnostics;
#[cfg(feature = "downloads")]
mod parse_scheduler;
#[cfg(feature = "downloads")]
pub mod service;
#[cfg(feature = "library")]
pub(crate) mod sources;
pub mod thumbs;
#[cfg(feature = "downloads")]
mod transfers;
#[cfg(feature = "downloads")]
pub mod workers;
