use meridian_book_source::{inspect, unpack, Definition, Http};
use serde_json::{json, Value};
use std::sync::Arc;

fn source() -> Value {
    json!({"bookSourceName":"示例","bookSourceUrl":"https://books.example.org",
        "searchUrl":"/s?q={{key}}&p={{page}}","ruleSearch":{"bookList":"class.results@tag.li","name":"class.title@text||tag.a@text","bookUrl":"tag.a@href","author":"@css:.writer@text##作者：##"},
        "ruleToc":{"chapterList":"//ul[@id='chapters']//a","chapterName":"text","chapterUrl":"href"},
        "ruleContent":{"content":"id.content@html"}})
}

#[test]
fn html_default_fallback_css_and_xpath() {
    let data = r#"<ul class="results"><li><a href="/1">远航</a><span class="writer">作者：山</span></li><li><a href="/2">other</a><b class="title">归来</b></li></ul>"#;
    for selector in [
        "class.results@tag.li",
        "@css:ul.results > li",
        "@XPath://ul[@class='results']/li",
    ] {
        let mut v = source();
        v["ruleSearch"]["bookList"] = selector.into();
        let engine = Definition::compile(&v).unwrap();
        let books = engine.parse_search(&engine.base, data).unwrap();
        assert_eq!(books.len(), 2);
        assert_eq!(books[0].url, "https://books.example.org/1");
        assert_eq!(books[0].author, "山");
        assert_eq!(books[1].title, "归来");
    }
}

#[test]
fn scripts_unsupported_types_and_bad_rules_are_reported() {
    for patch in [
        json!({"bookSourceType":1}),
        json!({"mainJs":"foo"}),
        json!({"jsLib":"a"}),
        json!({"ruleContent":{"content":"@js:result"}}),
        json!({"searchUrl":"https://example.com/search"}),
        json!({"ruleToc":{"chapterList":"[bad"}}),
        json!({"header":{"cookie":"test"}}),
    ] {
        let mut v = source();
        v.as_object_mut()
            .unwrap()
            .extend(patch.as_object().unwrap().clone());
        assert!(inspect(&v).issue.is_some());
    }
    let v = source();
    let mut list = unpack(serde_json::to_vec(&[v.clone(), v.clone()]).unwrap()).unwrap();
    assert_eq!(list.pop().unwrap(), v);
}

#[test]
fn wiki_template() {
    let engine = Definition::compile(
        &serde_json::from_str(include_str!("../examples/wikisource.json")).unwrap(),
    )
    .unwrap();
    let result = engine
        .parse_search(&engine.base, r#"{"query":{"search":[{"title":"西遊記"}]}}"#)
        .unwrap();
    assert_eq!(
        result[0].url,
        "https://zh.wikisource.org/wiki/%E8%A5%BF%E9%81%8A%E8%A8%98"
    );
}

#[test]
fn translates_only_literal_string_transforms() {
    let mut v = source();
    v["ruleSearch"]["name"] = r#"a@text@js:result.replace(/前缀/g, '')"#.into();
    let parser = Definition::compile(&v).unwrap();
    let rows = parser
        .parse_search(
            &parser.base,
            "<ul class=results><li><a href='/42'>前缀远航</a></li></ul>",
        )
        .unwrap();
    assert_eq!(rows[0].title, "远航");
    v["ruleSearch"]["name"] = "a@text@js:result.trim();other()".into();
    assert!(inspect(&v).issue.is_some());
}

#[test]
fn regex_lists_compatibility_and_limits() {
    let mut v = source();
    v["ruleSearch"] =
        json!({"bookList":r#":<a href="([^"]+)">([^<]+)</a>"#,"name":"$2##全集##","bookUrl":"$1"});
    let parser = Definition::compile(&v).unwrap();
    let result = parser
        .parse_search(&parser.base, r#"<a href="/item">诗文全集</a>"#)
        .unwrap();
    assert_eq!(result[0].title, "诗文");
    assert_eq!(result[0].url, "https://books.example.org/item");
    v["ruleSearch"]["bookList"] = ":(?=test)".into();
    assert!(Definition::compile(&v).is_err());
}

#[tokio::test]
#[ignore = "explicit external connectivity smoke test"]
async fn live_wikisource() {
    let engine = Arc::new(
        Definition::compile(
            &serde_json::from_str(include_str!("../examples/wikisource.json")).unwrap(),
        )
        .unwrap(),
    );
    let http = Http::new().unwrap();
    let result = engine.search(&http, "西遊記", 1).await.unwrap();
    let hit = result.iter().find(|b| b.title == "西遊記").unwrap();
    let detail = engine.detail(&http, &hit.url).await.unwrap();
    eprintln!("{}: {} chapters", detail.book.title, detail.chapters.len());
    assert_eq!(detail.chapters.len(), 100);
    let body = engine
        .content(&http, &detail.chapters[0].url)
        .await
        .unwrap();
    eprintln!("First chapter: {} bytes", body.len());
    assert!(body.len() > 3000);
}

#[tokio::test]
#[ignore = "public Chinese, Japanese and technical book smoke test"]
async fn live_book_links() {
    let http = Http::new().unwrap();
    let mut errors = vec![];
    for (src, link, name, min_count, needle) in [
        (
            include_str!("../examples/aozora.json"),
            "https://www.aozora.gr.jp/cards/000035/card1567.html",
            "走れメロス",
            1,
            "メロス",
        ),
        (
            include_str!("../examples/rust-book-zh.json"),
            "https://kaisery.github.io/trpl-zh-cn/",
            "Rust",
            80,
            "Rust",
        ),
        (
            include_str!("../examples/wikisource.json"),
            "https://zh.wikisource.org/wiki/紅樓夢",
            "紅樓夢",
            120,
            "列位看官",
        ),
    ] {
        let site = Arc::new(Definition::compile(&serde_json::from_str(src).unwrap()).unwrap());
        let result = async {
            let hits = site.search(&http, link, 1).await?;
            let hit = hits.first().ok_or("链接识别失败")?;
            let info = site.detail(&http, &hit.url).await?;
            let body = site.content(&http, &info.chapters[0].url).await?;
            eprintln!(
                "{}: {} chapters, {} bytes",
                info.book.title,
                info.chapters.len(),
                body.len()
            );
            if !info.book.title.contains(name)
                || (min_count == 1 && info.chapters[0].title != info.book.title)
                || info.chapters.len() < min_count
                || !body.contains(needle)
                || body.contains('\u{fffd}')
            {
                return Err("标题、长度或正文标记不匹配".to_owned());
            }
            Ok::<(), String>(())
        }
        .await;
        if let Err(e) = result {
            errors.push(format!("{name} · {e}"));
        }
    }
    assert!(errors.is_empty(), "{errors:?}");
}
