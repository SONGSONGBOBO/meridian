//! HTTP routes grouped by domain.

#[cfg(feature = "books")]
pub(crate) mod books;
#[cfg(feature = "clipboard")]
pub(crate) mod clipboard;
#[cfg(feature = "downloads")]
pub(crate) mod downloads;
pub(crate) mod files;
#[cfg(feature = "downloads")]
pub(crate) mod history;
#[cfg(feature = "library")]
pub(crate) mod library;
#[cfg(feature = "videos")]
pub(crate) mod live;
#[cfg(feature = "videos")]
pub(crate) mod media;
#[cfg(feature = "music")]
pub(crate) mod music;
#[cfg(feature = "downloads")]
pub(crate) mod parse;
#[cfg(any(feature = "library", feature = "videos"))]
pub(crate) mod sources;
#[cfg(any(feature = "music", feature = "videos"))]
mod sync_public;
pub(crate) mod system;
#[cfg(feature = "videos")]
pub(crate) mod vod;
