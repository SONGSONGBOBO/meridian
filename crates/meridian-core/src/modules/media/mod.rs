//! Media domain module: metadata parsing, download queues, duplicate detection,
//! workers, library archive and service methods.

mod checkpoints;
pub mod downloads;
mod duplicate_actions;
pub mod duplicates;
pub mod library;
mod library_index;
pub(crate) mod lifecycle;
pub mod parse;
mod parse_diagnostics;
mod parse_scheduler;
pub mod service;
pub mod thumbs;
mod transfers;
pub mod workers;
