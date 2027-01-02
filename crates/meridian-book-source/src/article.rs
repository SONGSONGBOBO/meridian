//! Narrow public chapter adapters. No imported script, cookie jar, login
//! parameters or font resources. An encoded page is a rendering request,
//! never a successful text download.
use crate::{
    err,
    network::{url, Options, PAGE_LIMIT},
    origin::{chapter_of, origin_link, OriginLink},
    pipeline::parse,
    rules::Page,
    Definition, Http, Link, Result,
};
use serde::{Deserialize, Serialize};
use url::Url;

pub(super) fn canonical_article(u: &Url) -> bool {
    matches!(origin_link(u.as_str()),Some(OriginLink::Chapter{url,..}) if url==u.as_str())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicArticle {
    pub title: String,
    pub paragraphs: usize,
    pub characters: usize,
    /// A checksum of paragraph lengths, kept only in the local permit.
    /// It ignores the identity of any private-use character or webfont.
    #[serde(skip)]
    pub layout_check: u32,
    pub requires_layout: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

/// Returns true for a usable text layer, false when only the reader's actual
/// visual layout can be kept. Invalid and gated responses are errors.
pub fn article_quality(value: &str) -> Result<bool> {
    let text = value.trim();
    if text.is_empty() || text.len() > 512 * 1024 || text.contains(['\0', '\u{fffd}']) {
        return err("正文为空、字符损坏或单章过大");
    }
    for message in [
        "扫码下载APP免费读",
        "会员登录后，可在网页畅读全文",
        "登录后继续阅读",
        "请登录后阅读",
        "请先登录后继续阅读",
        "本章为付费章节",
        "请购买本章",
        "请完成安全验证",
        "请完成验证码",
        "验证您是真人",
        "Just a moment...",
        "Verify you are human",
        "Access denied",
        "访问过于频繁",
        "登录后查看完整章节",
        "剩余内容仅限",
        "本章试读结束",
        "订阅后继续阅读",
        "请在APP内阅读",
    ] {
        if text.contains(message) {
            return err("原站未提供完整公开正文，请检查访问权限");
        }
    }
    let mut rare = 0;
    let mut han = 0;
    let mut glyphs = 0;
    for c in text.chars() {
        match c {
            '\u{e000}'..='\u{f8ff}' | '\u{f0000}'..='\u{ffffd}' | '\u{100000}'..='\u{10fffd}' => {
                glyphs += 1
            }
            '\u{20000}'..='\u{323af}' => rare += 1,
            '\u{3400}'..='\u{9fff}' => han += 1,
            _ => {}
        }
    }
    if glyphs != 0 || (rare >= 4 && rare * 3 >= rare + han) {
        return Ok(false);
    }
    crate::check_text(text)?;
    Ok(true)
}

#[derive(Deserialize)]
struct Published {
    reader: Reader,
}
#[derive(Deserialize)]
struct Reader {
    #[serde(rename = "chapterData")]
    chapter: Access,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Access {
    book_id: String,
    item_id: String,
    need_pay: serde_json::Value,
    #[serde(default)]
    chapter_word_number: serde_json::Value,
}

fn fan_count(work: &str, chapter: &str, html: &str) -> Result<usize> {
    let (_, raw) = html
        .split_once("window.__INITIAL_STATE__=")
        .ok_or("无法核对番茄章节权限")?;
    let state = serde_json::Deserializer::from_str(raw)
        .into_iter::<Published>()
        .next()
        .and_then(|v| v.ok())
        .ok_or("无法核对番茄章节权限")?;
    let a = state.reader.chapter;
    if work != format!("https://fanqienovel.com/page/{}", a.book_id)
        || chapter != format!("https://fanqienovel.com/reader/{}", a.item_id)
    {
        return err("作品或章节身份不符，已停止保存");
    }
    if !(a.need_pay == 0 || a.need_pay == "0" || a.need_pay == false) {
        return err("原站标注此章需要权限，已停止保存");
    }
    Ok(a.chapter_word_number
        .as_u64()
        .or_else(|| a.chapter_word_number.as_str()?.parse().ok())
        .unwrap_or(0)
        .min(1_000_000) as usize)
}

fn label(s: &str) -> String {
    s.chars().filter(|c| !c.is_whitespace()).collect()
}
fn read_public(work: &str, link: &Link, html: &str) -> Result<PublicArticle> {
    if link.locked || !chapter_of(work, &link.url) {
        return err("未确认本章可公开阅读");
    }
    let Page::Html(page) = Page::parse(html)? else {
        return err("正文响应格式已改变");
    };
    let fan = link.url.starts_with("https://fanqienovel.com/");
    let (heading, area) = if fan {
        (".muye-reader-title", ".muye-reader-content")
    } else {
        (".chapter-title", "#reader-content.reader-content")
    };
    const BARRIERS: &str = ".reader-paywall,.vip-lock,.chapter-item-lock,.login-modal.show,\
        form[action*='challenge'],#challenge-form,.captcha-container,[data-locked='1']";
    if page.select(BARRIERS).length() > 0 {
        return err("原站要求验证或订阅，未保存正文");
    }
    let region = page.select(area);
    let headings = page.select(heading);
    let title = headings.text().trim().to_owned();
    if region.length() != 1
        || headings.length() != 1
        || title.is_empty()
        || label(&title) != label(&link.title)
    {
        return err("网页未显示所选章节，或目录标题已变化");
    }
    if let Some(address) = page.select("meta[property='og:url']").attr("content") {
        if origin_link(&address) != origin_link(&link.url) {
            return err("页面跳转到了其他章节");
        }
    }
    let expected = if fan {
        fan_count(work, &link.url, html)?
    } else {
        0
    };
    const UNSUPPORTED:&str="[hidden],[aria-hidden='true'],[aria-busy='true'],.vip,.login-required,\
        .read-more,form,iframe,script,style,img,picture,svg,audio,video,canvas,object,embed,\
        [style*='display:none'],[style*='display: none'],[style*='visibility:hidden'],[style*='visibility: hidden']";
    if region.attr("hidden").is_some()
        || region.attr("aria-busy").as_deref() == Some("true")
        || region.attr("aria-hidden").as_deref() == Some("true")
        || region.select(UNSUPPORTED).length() > 0
    {
        return err("正文内含未显示、锁定或动态内容，无法确认完整性");
    }
    let mut text = String::new();
    let mut paragraphs = 0;
    let mut layout_check = 0_u32;
    let mut characters = 0;
    // Older editions may combine several volumes in one directory item.
    // Preserve internal headings in document order alongside paragraphs.
    for p in region.select("p,h1,h2,h3,h4,h5,h6").iter() {
        let raw = p.text();
        let row = raw.trim();
        if row.is_empty() {
            continue;
        }
        paragraphs += 1;
        let length = row.chars().filter(|c| !c.is_whitespace()).count();
        layout_check = layout_check.wrapping_mul(16777619) ^ length as u32;
        characters += length;
        if paragraphs > 8192 || text.len() + row.len() + 1 > 512 * 1024 {
            return err("单章正文超出限额");
        }
        text.push_str(row);
        text.push('\n');
    }
    if region.text().chars().filter(|c| !c.is_whitespace()).count() != characters {
        return err("部分正文不在段落内，无法确认章节是否完整");
    }
    if characters == 0 || characters * 10 < expected * 8 {
        return err("网页正文短于原站标注字数，未保存不完整章节");
    }
    let requires_layout = !article_quality(&text)?;
    Ok(PublicArticle {
        title: link.title.clone(),
        layout_check,
        paragraphs,
        characters,
        requires_layout,
        text: (!requires_layout).then_some(text),
    })
}
impl Definition {
    pub async fn public_article(
        &self,
        http: &Http,
        work: &str,
        chapter: &Link,
    ) -> Result<PublicArticle> {
        if !self.capabilities.public_article
            || !self.uses_site_catalog()
            || chapter.locked
            || !chapter_of(work, &chapter.url)
        {
            return err("当前书源或章节未开放本机保存");
        }
        let target = url(Some(&self.base), &chapter.url)?;
        if !canonical_article(&target) {
            return err("需要有效的公开章节地址");
        }
        let options = Options {
            public_article: Some(target.clone()),
            interval_ms: self.options.interval_ms.max(1200),
            ..Default::default()
        };
        let response = http.fetch(target.clone(), &options, PAGE_LIMIT).await?;
        if response.url != target {
            return err("原站发生跳转，已停止读取");
        }
        let link = chapter.clone();
        let work = work.to_owned();
        parse(move || read_public(&work, &link, &response.text()?)).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const FAN: &str = "https://fanqienovel.com/page/22";
    const RED: &str = "https://chun18.com/book/id/one";
    fn chapter(fan: bool) -> Link {
        Link {
            url: if fan {
                "https://fanqienovel.com/reader/11".into()
            } else {
                format!("{RED}/a")
            },
            title: "第一章 山".into(),
            locked: false,
        }
    }
    fn page(fan: bool, body: &str) -> String {
        let (head, area) = if fan {
            ("muye-reader-title", "muye-reader-content")
        } else {
            ("chapter-title", "reader-content")
        };
        format!(
            r#"<h1 class="{head}">第一章 山</h1><div class="{area}" id="reader-content">{body}</div>
            <script>window.__INITIAL_STATE__={{"reader":{{"chapterData":{{"bookId":"22","itemId":"11","chapterWordNumber":5,"needPay":0}}}}}};</script>"#
        )
    }
    #[test]
    fn both_sites_keep_only_clean_paragraphs_and_do_not_store_encoded_glyphs() {
        for (is_fan, work) in [(true, FAN), (false, RED)] {
            let link = chapter(is_fan);
            let sample = read_public(
                work,
                &link,
                &page(is_fan, "<p>天光 &amp; 水</p><p>山色</p>"),
            )
            .unwrap();
            assert_eq!(sample.text.unwrap(), "天光 & 水\n山色\n");
            let volumes=read_public(work,&link,&page(is_fan,"<div><h2>序言</h2><p>晴天</p><h1 class='chapter_title'>第二卷</h1><p>夜雨</p><h3>后记</h3></div>")).unwrap();
            assert_eq!(
                volumes.text.as_deref(),
                Some("序言\n晴天\n第二卷\n夜雨\n后记\n")
            );
            assert_eq!((volumes.paragraphs, volumes.characters), (5, 11));
            for special in ["<p>山\u{e734}清风</p>", "<p>山𠀀𠀀𠀀𠀀𠀀</p>"] {
                let result = read_public(work, &link, &page(is_fan, special)).unwrap();
                assert!(result.requires_layout && result.text.is_none());
            }
            for data in [
                "",
                "<p>请完成安全验证</p>",
                "<p>本章试读结束</p>",
                "<p hidden>不可见内容</p>",
                "<p>山间的清风</p><img src='missing.jpg'>",
                "<p>山间的清风</p><div>遗漏的内容</div>",
                "<p>访问过于频繁</p>",
                "<p>请在APP内阅读</p>",
                "<p style='visibility: hidden'>山间的清风</p>",
                "<p>失效\u{fffd}失效</p>",
            ] {
                assert!(read_public(work, &link, &page(is_fan, data)).is_err());
            }
            let mut locked = link.clone();
            locked.locked = true;
            assert!(read_public(work, &locked, &page(is_fan, "<p>可疑内容</p>")).is_err());
        }
    }
    #[test]
    fn checks_parent_access_and_length_even_when_the_catalogue_looks_public() {
        let html = page(true, "<p>山间有一棵树</p>");
        for altered in [
            html.replace("needPay\":0", "needPay\":1"),
            html.replace("\"22\"", "\"23\""),
            html.replace("\"11\"", "\"42\""),
            html.replace("Number\":5", "Number\":60"),
            html.replace("第一章", "第二章"),
        ] {
            assert!(read_public(FAN, &chapter(true), &altered).is_err());
        }
        let a = read_public(
            FAN,
            &chapter(true),
            &page(true, "<p>山间有</p><p>一棵树</p>"),
        )
        .unwrap();
        let b = read_public(
            FAN,
            &chapter(true),
            &page(true, "<p>山间</p><p>有一棵树</p>"),
        )
        .unwrap();
        assert_eq!((a.characters, a.paragraphs), (b.characters, b.paragraphs));
        assert_ne!(a.layout_check, b.layout_check);
        assert!(serde_json::to_value(&a)
            .unwrap()
            .get("layoutCheck")
            .is_none());
        for url in [
            "https://chun18.com/search",
            "https://chun18.com/book/a/b/catalog",
            "https://fanqienovel.com/reader/42?token=x",
            "https://chun18.com/api/a",
            "http://chun18.com/book/x/y/z",
        ] {
            assert!(!canonical_article(&Url::parse(url).unwrap()));
        }
    }
}
