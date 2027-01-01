//! Explicit two-page probe for a public table of contents. Never executes
//! scripts or follows arbitrary navigation. Produces an editable definition.
use crate::{
    err,
    network::{url, Options, PAGE_LIMIT},
    rules::Page,
    Definition, Http, Result,
};
use regex::Regex;
use serde_json::{json, Value};
use std::sync::LazyLock;
use url::Url;

fn directory(base: &Url, body: &str) -> Result<(String, String)> {
    static TITLE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"(?i)^(?:第\s*[〇零一二三四五六七八九十百千万两\d]+\s*[章回节卷篇话]|chapter\s+[\divxlc]+|序章|楔子|尾声|前言)").unwrap()
    });
    let Page::Html(doc) = Page::parse(body)? else {
        return err("请提供 HTML 目录页");
    };
    let mut best = None;
    for selector in [
        "#list dd a[href]",
        "#list li a[href]",
        ".chapter-list a[href]",
        ".listmain dd a[href]",
        "#catalog a[href]",
        ".catalog a[href]",
        ".chapters a[href]",
        ".book-list a[href]",
        "#mw-content-text li a[title*='/第']",
        "main li a[href]",
        "ol li a[href]",
        "dl dd a[href]",
        "ul li a[href]",
    ] {
        let nodes = doc.select(selector);
        if nodes.length() < 2 || nodes.length() > 10000 {
            continue;
        }
        let mut matched = 0;
        let mut first = None;
        for el in nodes.iter().take(100) {
            if !TITLE.is_match(el.text().trim()) {
                continue;
            }
            if let Some(u) = el.attr("href").and_then(|h| url(Some(base), &h).ok()) {
                if u != *base {
                    first.get_or_insert(u);
                    matched += 1;
                }
            }
        }
        if matched >= 2
            && matched * 5 >= nodes.length().min(100) * 4
            && best.as_ref().is_none_or(|(n, _, _)| matched > *n)
        {
            best = Some((matched, selector, first.unwrap()));
        }
    }
    best.map(|(_, sel, u)| (format!("@css:{sel}"), u.to_string()))
        .ok_or_else(|| "未找到有足够章节标题的目录，请手动配置规则".into())
}

fn content(body: &str) -> Result<String> {
    let Page::Html(doc) = Page::parse(body)? else {
        return err("正文不是 HTML 页面");
    };
    for selector in [
        "#chaptercontent",
        ".chapter-content",
        ".read-content",
        ".book-content",
        "#mw-content-text .mw-parser-output > p, #mw-content-text .mw-parser-output > .poem",
        "article",
        "#content",
        "main p",
    ] {
        let nodes = doc.select(selector);
        let text = nodes.formatted_text().len();
        if text >= 100 && nodes.select("a").text().len() * 5 < text {
            return Ok(format!("@css:{selector}@html"));
        }
    }
    err("目录已定位，首章没有找到足够的正文，请手动设置正文规则")
}

impl Http {
    pub async fn suggest(&self, address: &str) -> Result<Value> {
        let start = url(None, address)?;
        let options = Options {
            interval_ms: 900,
            ..Default::default()
        };
        let page = self.fetch(start, &options, PAGE_LIMIT).await?;
        let base = page.url.clone();
        let raw = page.text()?;
        let (toc, first) = tokio::task::spawn_blocking(move || directory(&base, &raw))
            .await
            .map_err(|_| "目录分析中断")??;
        let origin = url(None, address)?;
        let body = self
            .fetch(url(Some(&origin), &first)?, &options, PAGE_LIMIT)
            .await?
            .text()?;
        let selector = tokio::task::spawn_blocking(move || content(&body))
            .await
            .map_err(|_| "正文分析中断")??;
        let generated = json!({
            "bookSourceName":origin.domain(),
            "bookSourceUrl":format!("{}#generated",origin.origin().ascii_serialization()),
            "bookSourceGroup":"自建","bookSourceType":0,
            "bookSourceComment":"由用户指定的目录页和首章生成，使用详情页链接检索，启用前请核对规则。",
            "ruleBookInfo":{"name":"@css:meta[property='og:novel:book_name']@content||h1@text||title@text","author":"@css:meta[property='og:novel:author']@content"},
            "ruleToc":{"chapterList":toc,"chapterName":"text","chapterUrl":"href"},
            "ruleContent":{"content":selector}
        });
        Definition::compile(&generated)?;
        Ok(generated)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounded_same_origin_inference() {
        let base = url(None, "https://book.test/index").unwrap();
        let html =
            "<ul><li><a href='/1'>第一章 启程</a></li><li><a href='/2'>第二章 抵达</a></li></ul>";
        assert_eq!(directory(&base, html).unwrap().1, "https://book.test/1");
        assert!(directory(&base, &html.replace("/1", "https://other.test/1")).is_err());
        assert!(content("<article>请先登录</article>").is_err());
        assert_eq!(
            content(&format!(
                "<div id=content>目录工具栏<article>{}</article></div>",
                "字".repeat(100)
            ))
            .unwrap(),
            "@css:article@html"
        );
        assert_eq!(
            content(&format!("<article>{}</article>", "字".repeat(100))).unwrap(),
            "@css:article@html"
        );
    }
}
