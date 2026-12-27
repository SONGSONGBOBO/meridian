//! HTTP routes grouped by domain.

#[cfg(feature = "books")]
pub(crate) mod books;
pub(crate) mod clipboard;
pub(crate) mod downloads;
pub(crate) mod files;
pub(crate) mod history;
pub(crate) mod library;
pub(crate) mod parse;
pub(crate) mod system;
