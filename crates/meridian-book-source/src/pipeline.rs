use crate::{
    err,
    network::{url, Options, PAGE_LIMIT},
    rules::{Item, Page},
    templates::Context,
    Definition, Http, Result,
};
use serde::Serialize;
use std::{collections::HashSet, sync::Arc};
use url::Url;

#[derive(Serialize, serde::Deserialize, Default, Clone, Debug)]
#[serde(default, rename_all = "camelCase")]
pub struct Entry {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start_url: Option<String>,
    pub title: String,
    pub author: String,
    pub intro: String,
    pub latest: String,
    pub cover: String,
    pub category: String,
    pub words: String,
    pub score: String,
    pub url: String,
}

#[derive(Default)]
pub struct ChapterContext {
    pub title: String,
    pub author: String,
    pub chapter: String,
    pub next: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
pub struct Link {
    pub title: String,
    pub locked: bool,
    pub url: String,
}

#[derive(Serialize, Debug)]
pub struct Detail {
    pub catalog_hint: Option<crate::origin::CatalogHint>,
    pub more: Option<String>,
    pub book: Entry,
    pub files: Vec<Link>,
    pub chapters: Vec<Link>,
}

pub(super) fn short(s: String, n: usize) -> String {
    s.chars()
        .filter(|c| !c.is_control())
        .take(n)
        .collect::<String>()
        .trim()
        .into()
}

fn field(source: &Definition, row: &Item<'_>, key: &str, ctx: Context<'_>) -> Result<String> {
    match source.rule(key) {
        None => Ok(String::new()),
        Some(rule) => rule.evaluate(row, ctx),
    }
}

pub(super) fn link(base: &Url, raw: &str) -> Result<String> {
    Ok(url(Some(base), raw.lines().next().unwrap_or(""))?.to_string())
}

impl Definition {
    pub(super) async fn page(
        &self,
        http: &Http,
        address: &str,
        options: Option<&Options>,
    ) -> Result<(Url, String)> {
        let target = url(Some(&self.base), address)?;
        let response = http
            .fetch(target, options.unwrap_or(&self.options), PAGE_LIMIT)
            .await?;
        Ok((response.url.clone(), response.text()?))
    }

    /// Open Library offers stable public JSON records for works. Keep the
    /// human-facing canonical URL as the identity, not the API resource.
    async fn book_page(&self, http: &Http, address: &str) -> Result<(Url, String)> {
        if self.base.domain() == Some("openlibrary.org") {
            let mut u = url(Some(&self.base), address)?;
            if let Some(id) = u
                .path()
                .strip_prefix("/works/")
                .and_then(|p| p.split('/').next())
                .map(str::to_owned)
            {
                if id.starts_with("OL")
                    && id.ends_with('W')
                    && id.len() > 3
                    && id[2..id.len() - 1].bytes().all(|b| b.is_ascii_digit())
                {
                    u.set_query(None);
                    u.set_path(&format!("/works/{id}"));
                    let (_, text) = self.page(http, &format!("/works/{id}.json"), None).await?;
                    return Ok((u, text));
                }
            }
        }
        self.page(http, address, None).await
    }

    pub fn has_details(&self) -> bool {
        self.capabilities.catalog
            || self.kind == 3
            || self.rule("name").is_some()
            || self.rule("intro").is_some()
    }

    pub fn matches_book(&self, address: &str) -> bool {
        url(Some(&self.base), address).is_ok()
            && self.pattern.as_ref().is_none_or(|p| p.is_match(address))
    }

    pub async fn search(self: &Arc<Self>, http: &Http, key: &str, page: u32) -> Result<Vec<Entry>> {
        if key.trim().is_empty() || key.len() > 600 || !(1..=1000).contains(&page) {
            return err("请检查关键词与页码");
        }
        if key.starts_with("https://") || key.starts_with("http://") {
            if url(Some(&self.base), key).is_err() {
                return Ok(vec![]);
            }
            let (resolved, start_url) = self.resolve_book(http, key).await?;
            let key = resolved.as_str();
            if !self.matches_book(key) {
                return Ok(vec![]);
            }
            let (base, data) = self.book_page(http, key).await?;
            let engine = self.clone();
            return parse(move || {
                let doc = Page::parse(&data)?;
                let root = engine.scoped(&doc, &data, "infoRoot")?;
                let mut entry = engine.entry(&root, &base, false, &data)?;
                entry.start_url = start_url;
                if let Some(cover) = crate::fanqie::detail_cover(&base, &data) {
                    entry.cover = cover;
                }
                Ok(vec![entry])
            })
            .await;
        }
        let search = self.search.as_ref().ok_or("此书源仅支持粘贴详情页链接")?;
        if page > 1 && !search.paged && !self.post.as_ref().is_some_and(|p| p.paged) {
            return Ok(vec![]);
        }
        let mut opts = self.search_options.clone();
        let enc = opts.charset.unwrap_or(encoding_rs::UTF_8);
        opts.body = self
            .post
            .as_ref()
            .map(|p| p.render(key, page, enc))
            .transpose()?;
        let (base, data) = self
            .page(http, &search.render(key, page, enc)?, Some(&opts))
            .await?;
        let engine = self.clone();
        parse(move || engine.parse_search(&base, &data)).await
    }

    fn entry(&self, row: &Item<'_>, base: &Url, search: bool, data: &str) -> Result<Entry> {
        let read = |k| {
            field(
                self,
                row,
                k,
                Context {
                    raw: (!search).then_some(data),
                    base: base.as_str(),
                    ..Default::default()
                },
            )
        };
        let decorative = |key, alt, limit| {
            short(
                read(if search { key } else { alt }).unwrap_or_default(),
                limit,
            )
        };
        let cover = decorative("searchCover", "coverUrl", 2048);
        Ok(Entry {
            start_url: None,
            cover: crate::discovery::cover(base, &cover),
            category: decorative("searchKind", "kind", 48),
            words: decorative("searchWords", "wordCount", 36),
            score: decorative("searchScore", "score", 16),
            title: short(read(if search { "searchName" } else { "name" })?, 200),
            author: short(read(if search { "searchAuthor" } else { "author" })?, 100),
            intro: short(read(if search { "searchIntro" } else { "intro" })?, 800),
            latest: short(
                read(if search {
                    "searchLatest"
                } else {
                    "lastChapter"
                })?,
                160,
            ),
            url: if search {
                link(base, &read("bookUrl")?).unwrap_or_default()
            } else {
                base.to_string()
            },
        })
    }

    pub fn parse_search(&self, base: &Url, data: &str) -> Result<Vec<Entry>> {
        let doc = Page::parse(data)?;
        let rows = self
            .rule("bookList")
            .ok_or("缺少搜索规则")?
            .rows(&doc.root(), data)?;
        let mut out = vec![];
        let mut seen = HashSet::new();
        let had_rows = !rows.is_empty();
        for row in rows.into_iter().take(150) {
            // A separator, advertisement or off-site link must not discard the
            // other matches. Still report a wholly broken URL/title rule.
            let book = self.entry(&row, base, true, data)?;
            if !book.title.is_empty() && !book.url.is_empty() && seen.insert(book.url.clone()) {
                out.push(book);
                if out.len() >= 100 {
                    break;
                }
            }
        }
        if had_rows && out.is_empty() {
            return err("已匹配列表，但没有有效书名和同站详情链接");
        }
        Ok(out)
    }

    fn scoped<'a>(&self, doc: &'a Page, data: &'a str, rule: &str) -> Result<Item<'a>> {
        let root = doc.root();
        match self.rule(rule) {
            None => Ok(root),
            Some(init) => init
                .rows(&root, data)?
                .into_iter()
                .next()
                .ok_or_else(|| "init 未匹配到节点".into()),
        }
    }

    fn parse_info(&self, base: &Url, data: &str, doc: &Page) -> Result<(Entry, Vec<Link>, String)> {
        let root = self.scoped(doc, data, "infoRoot")?;
        let mut book = self.entry(&root, base, false, data)?;
        if let Some(address) = crate::fanqie::detail_cover(base, data) {
            book.cover = address;
        }
        let ctx = Context {
            raw: Some(data),
            base: base.as_str(),
            title: &book.title,
            author: &book.author,
            ..Default::default()
        };
        let mut files = vec![];
        if self.kind == 3 {
            for raw in field(self, &root, "downloadUrls", ctx)?.lines().take(20) {
                let (name, addr) = raw.rsplit_once("::").unwrap_or(("原文件", raw));
                if let Ok(url) = link(base, addr) {
                    files.push(Link {
                        locked: false,
                        title: short(name.into(), 100),
                        url,
                    });
                }
            }
            if files.is_empty() {
                return err("详情页没有找到可下载文件");
            }
        }
        let toc = field(self, &root, "tocUrl", ctx)?;
        Ok((book, files, toc))
    }

    pub(super) fn parse_toc(
        &self,
        base: &Url,
        data: &str,
        doc: &Page,
        book: &Entry,
    ) -> Result<(Vec<Link>, String)> {
        let root = self.scoped(doc, data, "tocRoot")?;
        let ctx = Context {
            raw: Some(data),
            base: base.as_str(),
            title: &book.title,
            author: &book.author,
            ..Default::default()
        };
        let mut out = vec![];
        for row in self
            .rule("chapterList")
            .ok_or("缺少目录规则")?
            .rows(&root, data)?
        {
            let row_ctx = Context { raw: None, ..ctx };
            let title = short(field(self, &row, "chapterName", row_ctx)?, 220);
            let path = field(
                self,
                &row,
                "chapterUrl",
                Context {
                    chapter: &title,
                    ..row_ctx
                },
            )?;
            if title.is_empty()
                || path.is_empty()
                || path.starts_with('#')
                || path.starts_with("javascript:")
            {
                continue;
            }
            let marker = field(self, &row, "locked", row_ctx)?;
            let vip = field(self, &row, "isVip", row_ctx)?;
            let restricted = |v: &str| {
                !matches!(
                    v.trim().to_ascii_lowercase().as_str(),
                    "" | "false" | "0" | "null"
                )
            };
            out.push(Link {
                locked: restricted(&marker) || restricted(&vip),
                title,
                url: link(base, &path)?,
            });
        }
        if self.uses_site_catalog() {
            crate::origin::clean_links(&book.url, &mut out);
            crate::origin::apply_site_access(base, doc, &mut out);
        }
        Ok((out, field(self, &root, "nextTocUrl", ctx)?))
    }

    pub async fn detail(self: &Arc<Self>, http: &Http, address: &str) -> Result<Detail> {
        let (mut base, body) = self.book_page(http, address).await?;
        let engine = self.clone();
        let first = base.clone();
        let (book, files, inline, mut batch, mut more, mut catalog_hint) = parse(move || {
            let doc = Page::parse(&body)?;
            let (book, files, toc) = engine.parse_info(&first, &body, &doc)?;
            // Inline catalog: share the already parsed page with metadata.
            let inline = engine.capabilities.catalog
                && (toc.is_empty() || link(&first, &toc)? == first.as_str());
            let (batch, more) = if inline {
                engine.parse_toc(&first, &body, &doc, &book)?
            } else {
                (vec![], toc)
            };
            let hint = crate::origin::hint(&first, &doc, &batch);
            Ok((book, files, inline, batch, more, hint))
        })
        .await?;
        let mut chapters = vec![];
        let mut remainder = None;
        if self.capabilities.catalog {
            let mut seen = HashSet::new();
            let mut pages = HashSet::new();
            let mut directory_bytes = 0;
            let mut queued = std::collections::VecDeque::new();
            let mut scheduled = HashSet::new();
            if inline {
                pages.insert(base.to_string());
                scheduled.insert(base.to_string());
            }
            let reverse = self.rule("chapterList").is_some_and(|r| r.reversed());
            let mut page_ends = vec![];
            loop {
                for chapter in batch.drain(..) {
                    if seen.insert(chapter.url.clone()) {
                        directory_bytes += chapter.title.len() + chapter.url.len();
                        if directory_bytes > 6 * 1024 * 1024 {
                            return err("目录超过 6 MiB");
                        }
                        chapters.push(chapter);
                        if chapters.len() > 30_000 {
                            return err("目录超过 30000 章");
                        }
                    }
                }
                page_ends.push(chapters.len());
                // For external readers only preview the first real directory page.
                // Following a long list of links belongs to an explicit user action.
                if !self.capabilities.reader && !chapters.is_empty() {
                    remainder = more
                        .lines()
                        .find_map(|v| link(&base, v).ok().filter(|n| n != base.as_str()));
                    break;
                }
                let multiple = more.lines().count() > 1;
                for line in more
                    .lines()
                    .map(str::trim)
                    .filter(|v| !v.is_empty() && !v.starts_with('#'))
                {
                    let next = link(&base, line)?;
                    if pages.contains(&next) || next == base.as_str() {
                        if !multiple {
                            return err("目录翻页循环，目录不完整");
                        }
                        continue;
                    }
                    if scheduled.insert(next.clone()) {
                        if scheduled.len() > 100 {
                            return err("目录超过 100 页，目录不完整");
                        }
                        queued.push_back(next);
                    }
                }
                let Some(next) = queued.pop_front() else {
                    break;
                };
                pages.insert(next.clone());
                let (current, data) = self.page(http, &next, None).await?;
                if current.as_str() != next && !pages.insert(current.to_string()) {
                    return err("目录重定向循环，目录不完整");
                }
                base = current.clone();
                let engine = self.clone();
                let info = book.clone();
                (batch, more, catalog_hint) = parse(move || {
                    let doc = Page::parse(&data)?;
                    let (items, more) = engine.parse_toc(&current, &data, &doc, &info)?;
                    let hint = crate::origin::hint(&current, &doc, &items);
                    Ok((items, more, hint))
                })
                .await?;
            }
            if chapters.is_empty() {
                return err("目录为空，请检查目录规则或书籍链接");
            }
            if reverse && page_ends.len() > 1 {
                // The selector reversed each batch. Reverse page order as well.
                let mut start = 0;
                for end in page_ends {
                    chapters[start..end].reverse();
                    start = end;
                }
                chapters.reverse();
            }
        }
        if self.uses_site_catalog() && chapters.is_empty() {
            return err("未找到与作品对应的有效原站章节");
        }
        Ok(Detail {
            catalog_hint,
            more: remainder,
            book,
            files,
            chapters,
        })
    }

    pub async fn content(self: &Arc<Self>, http: &Http, address: &str) -> Result<String> {
        self.chapter(http, address, ChapterContext::default()).await
    }

    pub async fn chapter(
        self: &Arc<Self>,
        http: &Http,
        address: &str,
        context: ChapterContext,
    ) -> Result<String> {
        if !self.capabilities.reader {
            return err("该书源需在原站阅读");
        }
        let mut value = String::new();
        let mut seen = HashSet::new();
        let mut next = link(&self.base, address)?;
        let boundary = context
            .next
            .as_deref()
            .map(|n| link(&self.base, n))
            .transpose()?;
        let context = Arc::new(context);
        loop {
            if seen.len() >= 20 || !seen.insert(next.clone()) {
                return err("正文翻页循环或超过 20 页，正文不完整");
            }
            let (base, data) = self.page(http, &next, None).await?;
            if boundary.as_deref() == Some(base.as_str()) {
                return if value.is_empty() {
                    err("本章已重定向到下一章")
                } else {
                    Ok(value)
                };
            }
            let engine = self.clone();
            let location = base.clone();
            let ctx = context.clone();
            let (part, more) = parse(move || engine.parse_chapter(&location, &data, &ctx)).await?;
            if !value.is_empty() {
                value.push('\n');
            }
            value.push_str(&part);
            if value.len() > 512 * 1024 {
                return err("单章超过 512 KiB");
            }
            if more.is_empty() || more.starts_with('#') {
                return Ok(value);
            }
            next = link(&base, &more)?;
            if boundary.as_ref() == Some(&next) {
                return Ok(value);
            }
        }
    }

    fn parse_chapter(
        &self,
        location: &Url,
        data: &str,
        chapter: &ChapterContext,
    ) -> Result<(String, String)> {
        let doc = Page::parse(data)?;
        let root = doc.root();
        let ctx = Context {
            raw: Some(data),
            base: location.as_str(),
            title: &chapter.title,
            author: &chapter.author,
            chapter: &chapter.chapter,
        };
        let access = field(self, &root, "loginRequired", ctx)?;
        if !matches!(
            access.trim().to_ascii_lowercase().as_str(),
            "" | "0" | "false" | "null"
        ) {
            return err("本章需在原站登录或确认阅读权限");
        }
        let mut body = field(self, &root, "content", ctx)?;
        if let Some(re) = self.rule("replaceRegex") {
            body = re.clean(body, &root, ctx)?;
        }
        crate::check_text(&body)?;
        Ok((body, field(self, &root, "nextContentUrl", ctx)?))
    }
    pub async fn file(&self, http: &Http, address: &str) -> Result<Vec<u8>> {
        let target = url(Some(&self.base), address)?;
        if !self.capabilities.download || self.kind != 3 {
            return err("此书源不支持文件下载");
        }
        let mut opts = self.options.clone();
        opts.body = None;
        Ok(http.fetch(target, &opts, 32 * 1024 * 1024).await?.data)
    }
}

pub(super) async fn parse<T: Send + 'static>(
    work: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    static SLOTS: std::sync::LazyLock<Arc<tokio::sync::Semaphore>> =
        std::sync::LazyLock::new(|| Arc::new(tokio::sync::Semaphore::new(3)));
    let permit = SLOTS
        .clone()
        .acquire_owned()
        .await
        .map_err(|_| "解析器已关闭")?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        work()
    })
    .await
    .map_err(|_| "书源解析任务失败")?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fmt::Write;

    #[test]
    fn large_directory_preserves_order_and_refuses_truncation() {
        let source = Definition::compile(&serde_json::json!({
            "bookSourceName":"长篇测试","bookSourceUrl":"https://books.example.org/",
            "ruleBookInfo":{"name":"title@text"},
            "ruleToc":{"chapterList":"ol li","chapterName":"a.0@text","chapterUrl":"a.0@href"},
            "ruleContent":{"content":"article@text"}
        }))
        .unwrap();
        let mut html = String::from("<title>长篇测试</title><ol>");
        for n in 1..=crate::rules::MAX_ROWS {
            write!(html, "<li><a href='/c/{n}'>第{n}章</a></li>").unwrap();
        }
        let parse = |html: &str| {
            let page = Page::parse(html)?;
            let (book, _, _) = source.parse_info(&source.base, html, &page)?;
            source.parse_toc(&source.base, html, &page, &book)
        };
        let start = std::time::Instant::now();
        let (chapters, more) = parse(&html).unwrap();
        eprintln!(
            "{} chapters parsed in {:?}",
            chapters.len(),
            start.elapsed()
        );
        assert_eq!(chapters.len(), crate::rules::MAX_ROWS);
        assert!(more.is_empty());
        for (i, item) in chapters.iter().enumerate() {
            assert_eq!(item.title, format!("第{}章", i + 1));
            assert_eq!(item.url, format!("https://books.example.org/c/{}", i + 1));
        }
        html.push_str("<li><a href='/more'>更多</a></li></ol>");
        assert!(parse(&html).is_err());
    }
}

#[cfg(test)]
mod access_tests {
    use super::*;
    #[test]
    fn classic_text_rule_supports_numeric_sections_and_skips_red_links() {
        let source = Definition::compile(
            &serde_json::from_str(include_str!("../examples/wikisource.json")).unwrap(),
        )
        .unwrap();
        let raw = r#"<main id="mw-content-text"><div class="mw-parser-output"><ul>
            <li><a href="/wiki/Novel/第一回" title="Novel/第一回">第一回</a></li>
            <li><a href="/wiki/Novel/02" title="Novel/02">第二回</a></li>
            <li><a href="/wiki/Novel/10" title="Novel/10">第十回</a></li>
            <li><a class="new" href="/w/index.php?title=Novel/11&amp;action=edit&amp;redlink=1" title="Novel/11">未创建</a></li>
            <li><a href="/wiki/Novel/Preface" title="Novel/Preface">说明</a></li>
        </ul></div></main>"#;
        let (links, _) = source
            .parse_toc(
                &source.base,
                raw,
                &Page::parse(raw).unwrap(),
                &Entry::default(),
            )
            .unwrap();
        assert_eq!(links.len(), 4);
        assert_eq!(
            links.iter().map(|c| c.locked).collect::<Vec<_>>(),
            [false, false, false, true]
        );
        assert!(links[1].url.ends_with("/Novel/02"));
    }
    #[test]
    fn chapter_access_markers_fail_closed() {
        let source=Definition::compile(&serde_json::json!({
    "bookSourceName":"公开目录","bookSourceUrl":"https://example.org/",
    "ruleToc":{"chapterList":"$.list[*]","chapterName":"title","chapterUrl":"url","isVip":"vip"},
    "ruleContent":{"content":"article@text","loginRequired":"form.login@text"}
  })).unwrap();
        let raw = r#"{"list":[{"title":"公开章","url":"/1","vip":false},{"title":"原站章","url":"/2","vip":true}]}"#;
        let doc = Page::parse(raw).unwrap();
        let (chapters, _) = source
            .parse_toc(&source.base, raw, &doc, &Entry::default())
            .unwrap();
        assert!(!chapters[0].locked && chapters[1].locked);
        let prompt = "<form class='login'>登录</form><article>提示</article>";
        assert!(source
            .parse_chapter(&source.base, prompt, &ChapterContext::default())
            .is_err());
    }
}
