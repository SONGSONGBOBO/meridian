//! Domain modules registered on top of the shared platform.

#[cfg(feature = "books")]
pub mod books;
#[cfg(feature = "clipboard")]
pub mod clipboard;
pub mod files;
pub mod media;
#[cfg(feature = "music")]
pub mod music;
