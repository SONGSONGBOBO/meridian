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

#[derive(Serialize, serde::Deserialize, Clone, Debug)]
pub struct Entry {
    pub title: String,
    pub author: String,
    pub intro: String,
    pub latest: String,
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
    pub url: String,
}

#[derive(Serialize, Debug)]
pub struct Detail {
    pub book: Entry,
    pub files: Vec<Link>,
    pub chapters: Vec<Link>,
}

fn short(s: String, n: usize) -> String {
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

fn link(base: &Url, raw: &str) -> Result<String> {
    Ok(url(Some(base), raw.lines().next().unwrap_or(""))?.to_string())
}

impl Definition {
    async fn page(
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

    pub fn matches_book(&self, address: &str) -> bool {
        url(Some(&self.base), address).is_ok()
            && self.pattern.as_ref().is_none_or(|p| p.is_match(address))
    }

    pub async fn search(self: &Arc<Self>, http: &Http, key: &str, page: u32) -> Result<Vec<Entry>> {
        if key.trim().is_empty() || key.len() > 600 || !(1..=1000).contains(&page) {
            return err("请检查关键词与页码");
        }
        if key.starts_with("https://") || key.starts_with("http://") {
            if !self.matches_book(key) {
                return Ok(vec![]);
            }
            let (base, data) = self.page(http, key, None).await?;
            let engine = self.clone();
            return parse(move || {
                let doc = Page::parse(&data)?;
                let root = engine.scoped(&doc, &data, "infoRoot")?;
                Ok(vec![engine.entry(&root, &base, false, &data)?])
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
        Ok(Entry {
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
        let book = self.entry(&root, base, false, data)?;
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

    fn parse_toc(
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
            out.push(Link {
                title,
                url: link(base, &path)?,
            });
        }
        Ok((out, field(self, &root, "nextTocUrl", ctx)?))
    }

    pub async fn detail(self: &Arc<Self>, http: &Http, address: &str) -> Result<Detail> {
        let (mut base, body) = self.page(http, address, None).await?;
        let engine = self.clone();
        let first = base.clone();
        let (book, files, inline, mut batch, mut more) = parse(move || {
            let doc = Page::parse(&body)?;
            let (book, files, toc) = engine.parse_info(&first, &body, &doc)?;
            // Inline catalog: share the already parsed page with metadata.
            let inline =
                engine.kind == 0 && (toc.is_empty() || link(&first, &toc)? == first.as_str());
            let (batch, more) = if inline {
                engine.parse_toc(&first, &body, &doc, &book)?
            } else {
                (vec![], toc)
            };
            Ok((book, files, inline, batch, more))
        })
        .await?;
        let mut chapters = vec![];
        if self.kind == 0 {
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
                (batch, more) =
                    parse(move || engine.parse_toc(&current, &data, &Page::parse(&data)?, &info))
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
        Ok(Detail {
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
        let mut body = field(self, &root, "content", ctx)?;
        if let Some(re) = self.rule("replaceRegex") {
            body = re.clean(body, &root, ctx)?;
        }
        if body.is_empty() {
            return err("正文规则未匹配，请检查网页或更新书源");
        }
        Ok((body, field(self, &root, "nextContentUrl", ctx)?))
    }
    pub async fn file(&self, http: &Http, address: &str) -> Result<Vec<u8>> {
        let target = url(Some(&self.base), address)?;
        let mut opts = self.options.clone();
        opts.body = None;
        Ok(http.fetch(target, &opts, 32 * 1024 * 1024).await?.data)
    }
}

async fn parse<T: Send + 'static>(work: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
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
