//! Book source definitions, evaluation and transport. No shell or storage dependencies.
mod definition;
mod network;
mod pipeline;
mod request;
mod rules;
mod selectors;
mod suggest;
mod syntax;
mod templates;
mod transforms;

pub use definition::{inspect, unpack, Definition, Summary};
pub use network::{Http, IMPORT_LIMIT};
pub use pipeline::{ChapterContext, Detail, Entry, Link};
type Result<T> = std::result::Result<T, String>;
fn err<T>(msg: &str) -> Result<T> {
    Err(msg.into())
}
