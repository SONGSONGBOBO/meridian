//! Media domain module: metadata parsing, download queues, duplicate detection,
//! workers, library archive and service methods.

pub mod downloads;
pub mod duplicates;
pub mod library;
mod library_index;
pub(crate) mod lifecycle;
pub mod parse;
pub mod service;
pub mod thumbs;
pub mod workers;
