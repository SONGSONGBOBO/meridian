//! Book source definitions, evaluation and transport. No shell or storage dependencies.
mod article;
mod definition;
pub use article::{article_quality, PublicArticle};
mod discovery;
mod fanqie;
mod network;
pub mod origin;
mod pipeline;
pub mod portable;
mod quality;
pub use quality::check_text;
mod request;
mod rules;
mod selectors;
mod suggest;
mod syntax;
mod templates;
mod transforms;

pub use definition::{inspect, unpack, Definition, Summary};
pub use discovery::{Capabilities, CatalogGroup, CatalogPolicy, Channel, Feed, Section};
pub use network::{Http, IMPORT_LIMIT};
pub use pipeline::{ChapterContext, Detail, Entry, Link};
type Result<T> = std::result::Result<T, String>;
fn err<T>(msg: &str) -> Result<T> {
    Err(msg.into())
}
