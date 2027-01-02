//! Only public catalogue metadata. Parse a JSON value at a known location,
//! never run the surrounding script, read account data or request a chapter.
use crate::{discovery::cover, pipeline::short, Entry};
use serde::Deserialize;
use std::collections::HashMap;
use url::Url;

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Home {
    pub boy_list: Vec<Book>,
    pub girl_list: Vec<Book>,
    pub editor_list: Vec<Book>,
    pub week_list: Vec<Book>,
    pub update_list: Vec<Book>,
}
// Unrelated branches may contain null placeholders. Decode only the
// public branch relevant to the requested page.
#[derive(Deserialize)]
struct HomeState {
    home: Home,
}
#[derive(Deserialize)]
struct PageState {
    page: Book,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Book {
    book_id: String,
    book_name: String,
    author: String,
    thumb_uri: String,
    title: String,
    #[serde(rename = "abstract")]
    intro: String,
}

fn state<T: serde::de::DeserializeOwned>(text: &str) -> Option<T> {
    let (_, raw) = text.split_once("window.__INITIAL_STATE__=")?;
    let raw = raw.trim_start();
    if !raw.starts_with('{') {
        return None;
    }
    let mut items = serde_json::Deserializer::from_str(raw).into_iter::<T>();
    let value = items.next()?.ok()?;
    if !raw[items.byte_offset()..].trim_start().starts_with(';') {
        return None;
    }
    Some(value)
}

impl Home {
    pub fn parse(base: &Url, text: &str) -> Option<Self> {
        if base.domain() != Some("fanqienovel.com") || base.path() != "/" {
            return None;
        }
        state::<HomeState>(text).map(|s| s.home)
    }
    pub fn covers(&self, base: &Url) -> HashMap<&str, String> {
        self.editor_list
            .iter()
            .chain(&self.week_list)
            .chain(&self.boy_list)
            .chain(&self.girl_list)
            .filter(|b| !b.book_id.is_empty())
            .map(|b| (b.book_id.as_str(), cover(base, &b.thumb_uri)))
            .collect()
    }
    pub fn entries(&self, base: &Url, field: &str) -> Vec<Entry> {
        let list = match field {
            "editorList" => &self.editor_list,
            "weekList" => &self.week_list,
            "updateList" => &self.update_list,
            _ => return vec![],
        };
        list.iter()
            .filter(|b| {
                !b.book_id.is_empty()
                    && b.book_id.len() <= 30
                    && b.book_id.bytes().all(|b| b.is_ascii_digit())
                    && !b.book_name.trim().is_empty()
                    && !b
                        .book_name
                        .chars()
                        .any(|ch| ('\u{e000}'..='\u{f8ff}').contains(&ch))
            })
            .take(16)
            .map(|b| Entry {
                title: short(b.book_name.clone(), 200),
                author: short(b.author.clone(), 100),
                intro: short(b.intro.clone(), 480),
                latest: short(b.title.clone(), 160),
                url: format!("https://fanqienovel.com/page/{}", b.book_id),
                cover: cover(base, &b.thumb_uri),
                ..Default::default()
            })
            .collect()
    }
}

pub fn detail_cover(base: &Url, text: &str) -> Option<String> {
    if base.domain() != Some("fanqienovel.com") {
        return None;
    }
    let page = state::<PageState>(text)?.page;
    if base.path().strip_prefix("/page/")? != page.book_id {
        return None;
    }
    Some(cover(base, &page.thumb_uri))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn detail_accepts_null_home_and_matches_the_expected_id() {
        let u = Url::parse("https://fanqienovel.com/page/125").unwrap();
        let body = r#"<script>window.__INITIAL_STATE__={"home":{"editorList":null},"page":{"bookId":"125","thumbUri":"https://p6-novel-sign.byteimg.com/cover.jpg"}};</script>"#;
        assert!(detail_cover(&u, body).unwrap().ends_with("cover.jpg"));
        assert!(detail_cover(&u, &body.replace("125", "321")).is_none());
    }
    #[test]
    fn only_static_public_data_and_trusted_covers() {
        let u = Url::parse("https://fanqienovel.com/").unwrap();
        let html = r#"<script>window.__INITIAL_STATE__={"home":{"weekList":[{"bookId":"123","bookName":"测试","thumbUri":"https://bad.example/1.jpg"},{"bookId":"../other","bookName":"跳过"}]}}; notAnExpression();</script>"#;
        let result = Home::parse(&u, html).unwrap().entries(&u, "weekList");
        assert_eq!(result.len(), 1);
        assert!(result[0].cover.is_empty());
        assert!(Home::parse(&u, "window.__INITIAL_STATE__=run();").is_none());
        assert!(Home::parse(&Url::parse("https://untrusted.example/").unwrap(), html).is_none());
    }
}
