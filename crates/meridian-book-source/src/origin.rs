//! Stable, public work and chapter addresses for the two original-site readers.
//! Keep tracking parameters, search text and login links outside library records.
use crate::{
    err,
    network::{url, Options, PAGE_LIMIT},
    pipeline::parse,
    rules::Page,
    Definition, Entry, Http, Link, Result,
};
use serde::{Deserialize, Serialize};
use std::{collections::HashSet, sync::Arc};
use url::Url;

pub const INLINE_PAGE_SIZE: usize = 500;
pub const MAX_PAGES: usize = 150;
const CHUN: &str = "chun18.com";
const FAN: &str = "fanqienovel.com";

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum OriginLink {
    Work(String),
    Chapter { url: String, work: Option<String> },
    Catalog { work: String, page: usize },
}
#[derive(Clone, Copy, Debug, Serialize, Default)]
pub struct CatalogHint {
    pub pages: usize,
    pub total: usize,
}

fn number(s: &str) -> bool {
    !s.is_empty() && s.len() <= 24 && s.bytes().all(|b| b.is_ascii_digit())
}
fn slug(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 220
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}

pub fn origin_link(value: &str) -> Option<OriginLink> {
    let u = url(None, value).ok()?;
    if u.scheme() != "https" {
        return None;
    }
    let host = u.domain()?;
    let parts: Vec<_> = u.path().trim_end_matches('/').split('/').collect();
    match (host, parts.as_slice()) {
        (FAN, ["", "page", id]) if number(id) => {
            Some(OriginLink::Work(format!("https://{FAN}/page/{id}")))
        }
        (FAN, ["", "reader", id]) if number(id) => Some(OriginLink::Chapter {
            url: format!("https://{FAN}/reader/{id}"),
            work: None,
        }),
        (CHUN, ["", "book", id, name, tail @ ..]) if slug(id) && slug(name) => {
            let work = format!("https://{CHUN}/book/{id}/{name}");
            match tail {
                [] => Some(OriginLink::Work(work)),
                ["catalog"] => Some(OriginLink::Catalog { work, page: 1 }),
                ["catalog", page] if number(page) => {
                    let page = page.parse().ok()?;
                    (1..=MAX_PAGES)
                        .contains(&page)
                        .then_some(OriginLink::Catalog { work, page })
                }
                [chapter] if slug(chapter) => Some(OriginLink::Chapter {
                    url: format!("{work}/{chapter}"),
                    work: Some(work),
                }),
                _ => None,
            }
        }
        _ => None,
    }
}

pub fn canonical_chapter_for(work: &str, chapter: &str) -> Option<String> {
    match origin_link(chapter)? {
        OriginLink::Chapter {
            url,
            work: Some(book),
        } if work == book => Some(url),
        OriginLink::Chapter { url, work: None }
            if work.starts_with("https://fanqienovel.com/page/") =>
        {
            Some(url)
        }
        _ => None,
    }
}

pub fn chapter_of(work: &str, chapter: &str) -> bool {
    canonical_chapter_for(work, chapter).is_some()
}

pub(super) fn is_reader_metadata(target: &Url) -> bool {
    target.domain() == Some(FAN)
        && matches!(origin_link(target.as_str()),Some(OriginLink::Chapter{url,..}) if url==target.as_str())
}

// For a user-pasted chapter address only read the public parent identifier.
// Do not deserialize the chapter text, session state, or any font information.
#[derive(Deserialize)]
struct SharedPage {
    reader: Reader,
}
#[derive(Deserialize)]
struct Reader {
    #[serde(rename = "chapterData")]
    chapter: Chapter,
}
#[derive(Deserialize)]
struct Chapter {
    #[serde(rename = "bookId")]
    book: String,
}

fn parent_page(text: &str) -> Result<String> {
    let (_, raw) = text
        .split_once("window.__INITIAL_STATE__=")
        .ok_or("未找到该章节所属作品，请粘贴作品详情链接")?;
    let mut iter = serde_json::Deserializer::from_str(raw).into_iter::<SharedPage>();
    let value = iter
        .next()
        .and_then(|v| v.ok())
        .ok_or("无法识别作品编号，请粘贴详情页链接")?;
    let id = value.reader.chapter.book;
    if !number(&id) {
        return err("无效的作品编号");
    }
    Ok(format!("https://{FAN}/page/{id}"))
}

fn page_hint(base: &Url, doc: &Page, len: usize) -> Option<CatalogHint> {
    if base.domain() != Some(CHUN) || len == 0 {
        return None;
    }
    let Page::Html(document) = doc else {
        return None;
    };
    let OriginLink::Catalog { work, page } = origin_link(base.as_str())? else {
        return None;
    };
    let chapter_count = document
        .select(".catalog-header .stat-highlight")
        .iter()
        .find_map(|v| {
            v.text()
                .replace(',', "")
                .trim()
                .parse::<usize>()
                .ok()
                .filter(|n| (1..=30_000).contains(n))
        })
        .unwrap_or(0);
    let mut pages = page;
    for item in document.select("a.page-link[href]").iter().take(32) {
        if let Some(OriginLink::Catalog {
            work: linked,
            page: n,
        }) = item
            .attr("href")
            .and_then(|v| url(Some(base), &v).ok())
            .and_then(|value| origin_link(value.as_str()))
        {
            if work == linked {
                pages = pages.max(n);
            }
        }
    }
    // Sites may render a sliding pager without the last page. Derive its
    // extent only from a verified count on the first page. Inconsistent
    // totals should not turn partial links into a "complete" saved directory.
    if page != 1 || len > INLINE_PAGE_SIZE || (chapter_count == 0 && pages > 1) {
        return None;
    }
    let total = chapter_count.max(len);
    let expected = total.div_ceil(len);
    if pages > expected || expected > MAX_PAGES {
        return None;
    }
    Some(CatalogHint {
        pages: expected,
        total,
    })
}

pub(super) fn hint(base: &Url, doc: &Page, links: &[Link]) -> Option<CatalogHint> {
    if base.domain() == Some(FAN) && !links.is_empty() {
        return Some(CatalogHint {
            pages: links.len().div_ceil(INLINE_PAGE_SIZE),
            total: links.len(),
        });
    }
    page_hint(base, doc, links.len())
}

// Imported selectors may hide a lock icon or match related works. Check
// every link against the publisher's own catalogue before permitting a save.
// A new or unrecognised layout can still be read at the website.
pub(super) fn apply_site_access(base: &Url, doc: &Page, links: &mut [Link]) {
    let Page::Html(document) = doc else {
        for item in links {
            item.locked = true;
        }
        return;
    };
    let mut published = std::collections::HashMap::new();
    let fan = base.domain() == Some(FAN);
    let selector = if fan {
        ".page-directory-content .chapter-item"
    } else {
        "#catalog-content a.chapter-item"
    };
    for row in document.select(selector).iter().take(30_000) {
        let href = if fan {
            row.select("a.chapter-item-title").attr("href")
        } else {
            row.attr("href")
        };
        let Some(OriginLink::Chapter { url: canonical, .. }) = href
            .and_then(|s| url(Some(base), &s).ok())
            .and_then(|u| origin_link(u.as_str()))
        else {
            continue;
        };
        let class = row.attr("class").unwrap_or_default().to_ascii_lowercase();
        let locked = class.contains("lock")
            || class.contains("vip")
            || row
                .attr("data-locked")
                .is_some_and(|v| v.as_ref() != "0" && v.as_ref() != "false")
            || row
                .select(".chapter-item-lock,.muyeicon-lock,.locked,.vip,[data-locked='1']")
                .length()
                > 0;
        published
            .entry(canonical)
            .and_modify(|v: &mut bool| *v |= locked)
            .or_insert(locked);
    }
    for c in links {
        c.locked |= published.get(&c.url).copied().unwrap_or(true);
    }
}

pub(super) fn clean_links(work: &str, links: &mut Vec<Link>) {
    let mut seen = HashSet::new();
    links.retain_mut(|l| {
        let Some(url) = canonical_chapter_for(work, &l.url) else {
            return false;
        };
        if !seen.insert(url.clone()) {
            return false;
        }
        l.url = url;
        true
    });
}

impl Definition {
    pub fn uses_site_catalog(&self) -> bool {
        self.capabilities.catalog && matches!(self.base.domain(), Some(CHUN | FAN))
    }
    pub async fn resolve_book(
        &self,
        http: &Http,
        address: &str,
    ) -> Result<(String, Option<String>)> {
        if !self.uses_site_catalog() {
            return Ok((address.to_owned(), None));
        }
        url(Some(&self.base), address)?;
        match origin_link(address) {
            Some(OriginLink::Work(work) | OriginLink::Catalog { work, .. }) => Ok((work, None)),
            Some(OriginLink::Chapter {
                url,
                work: Some(book),
            }) => Ok((book, Some(url))),
            Some(OriginLink::Chapter {
                url: chapter,
                work: None,
            }) => {
                let request = Options {
                    reader_metadata: true,
                    interval_ms: self.options.interval_ms.max(1200),
                    ..Default::default()
                };
                let response = http
                    .fetch(url(Some(&self.base), &chapter)?, &request, PAGE_LIMIT)
                    .await?;
                if response.url.as_str() != chapter {
                    return err("该章节已跳转，请使用作品详情页链接");
                }
                let parent = parse(move || parent_page(&response.text()?)).await?;
                Ok((parent, Some(chapter)))
            }
            _ => err("请粘贴这个站点的作品、章节或目录链接"),
        }
    }

    /// Only a previously parsed work and numeric page can reach the network.
    /// Never accept a client-provided next-page address.
    pub async fn catalog_page(
        self: &Arc<Self>,
        http: &Http,
        book: &Entry,
        page: usize,
    ) -> Result<Vec<Link>> {
        if self.base.domain() != Some(CHUN)
            || !(2..=MAX_PAGES).contains(&page)
            || !matches!(origin_link(&book.url),Some(OriginLink::Work(ref w)) if w==&book.url)
        {
            return err("目录页无效");
        }
        let path = format!("{}/catalog/{page}", book.url);
        let (target, data) = self.page(http, &path, None).await?;
        if target.as_str() != path {
            return err("目录页重定向，请刷新作品");
        }
        let engine = self.clone();
        let info = book.clone();
        parse(move || {
            let doc = Page::parse(&data)?;
            let (links, _) = engine.parse_toc(&target, &data, &doc, &info)?;
            if links.is_empty() || links.len() > INLINE_PAGE_SIZE {
                return err("本页目录为空或超过上限");
            }
            Ok(links)
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn canonical_links_never_forward_login_query_or_arbitrary_paths() {
        let book = "https://chun18.com/book/x/title";
        assert_eq!(
            origin_link(&format!("{book}/catalog/9?src=1#top")),
            Some(OriginLink::Catalog {
                work: book.into(),
                page: 9
            })
        );
        assert!(chapter_of(book, &format!("{book}/chapter-A")));
        assert!(!chapter_of(
            book,
            "https://chun18.com/book/another/title/chapter-A"
        ));
        assert_eq!(
            origin_link("https://fanqienovel.com/reader/123?ref=abc"),
            Some(OriginLink::Chapter {
                url: "https://fanqienovel.com/reader/123".into(),
                work: None
            })
        );
        for bad in [
            "https://evil.com/page/123",
            "https://chun18.com/search?keyword=test",
            "https://fanqienovel.com@other.test/page/1",
            "https://fanqienovel.com/reader/one",
            "https://chun18.com/book/id/slug/%2Fpriv",
            "https://chun18.com/book/x/y/catalog/0",
            "https://chun18.com/book/x/y/catalog/151",
            "http://fanqienovel.com/page/1",
            "https://chun18.com/login",
        ] {
            assert!(origin_link(bad).is_none(), "{bad}");
        }
    }
    #[test]
    fn lock_markers_cannot_be_removed_by_a_custom_selector() {
        let url = Url::parse("https://fanqienovel.com/page/1").unwrap();
        let html = r#"<div class="page-directory-content"><div class="chapter-item"><a class="chapter-item-title" href="/reader/123">公开</a></div>
        <div class="chapter-item"><a class="chapter-item-title" href="/reader/124">原站</a><span class="chapter-item-lock"></span></div></div>"#;
        let mut links: Vec<Link> = (123..126)
            .map(|n| Link {
                url: format!("https://fanqienovel.com/reader/{n}"),
                title: "测试".into(),
                locked: false,
            })
            .collect();
        apply_site_access(&url, &Page::parse(html).unwrap(), &mut links);
        assert_eq!(
            links.iter().map(|c| c.locked).collect::<Vec<_>>(),
            [false, true, true]
        );
    }
    #[test]
    fn shared_reader_metadata_and_last_page_are_bounded() {
        let html = r#"<script>window.__INITIAL_STATE__={"reader":{"chapterData":{"bookId":"12345","body":"ignored"}}};</script>"#;
        assert_eq!(
            parent_page(html).unwrap(),
            "https://fanqienovel.com/page/12345"
        );
        assert!(parent_page(&html.replace("12345", "../1")).is_err());
        let html = r#"<div class="catalog-header"><span class="stat-highlight">1,675</span></div>
         <a class="page-link" href="/book/one/title/catalog/9">末页</a>
         <a class="page-link" href="/book/other/title/catalog/90">非本书</a>"#;
        let hint = page_hint(
            &Url::parse("https://chun18.com/book/one/title/catalog").unwrap(),
            &Page::parse(html).unwrap(),
            200,
        )
        .unwrap();
        assert_eq!((hint.pages, hint.total), (9, 1675));
        let base = Url::parse("https://chun18.com/book/one/title/catalog").unwrap();
        let sliding = Page::parse(&html.replace("/catalog/9", "/catalog/2")).unwrap();
        assert_eq!(page_hint(&base, &sliding, 200).unwrap().pages, 9);
        let changed = Page::parse(&html.replace("1,675", "100")).unwrap();
        assert!(page_hint(&base, &changed, 200).is_none());
        assert_eq!(
            canonical_chapter_for(
                "https://chun18.com/book/a/title",
                "https://chun18.com/book/a/title/abc?session=discard"
            )
            .as_deref(),
            Some("https://chun18.com/book/a/title/abc")
        );
    }
}
