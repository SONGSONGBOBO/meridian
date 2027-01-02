use meridian_book_source::{portable, Definition, Feed, Section};
use serde_json::{json, Value};
use std::collections::HashSet;

const WIKISOURCE: &str = include_str!("../examples/wikisource.json");
const OPENLIBRARY: &str = include_str!("../examples/openlibrary.json");

fn compile(raw: &str) -> Definition {
    let value: Value = serde_json::from_str(raw).unwrap();
    Definition::compile(&value)
        .unwrap_or_else(|error| panic!("{}: {error}", value["bookSourceName"]))
}

fn titles(section: &Section) -> Vec<&str> {
    section
        .books
        .iter()
        .map(|book| book.title.as_str())
        .collect()
}

fn request_groups(source: &Definition) -> HashSet<usize> {
    (0..source.channels().len())
        .map(|id| source.feed_key(id, 1).unwrap())
        .collect()
}

fn push_heading(html: &mut String, heading: &str, with_link: bool) {
    html.push_str(&format!(
        r#"<div class="mw-heading mw-heading2"><h2 id="{heading}"><span></span>{heading}</h2><span class="mw-editsection"><a href="/w/index.php?title=Portal:%E5%B0%8F%E8%AF%B4&action=edit" title="编辑章节：{heading}">编辑</a></span></div>"#,
    ));
    if with_link {
        html.push_str(
            "<link rel=\"mw-deduplicated-inline-style\" href=\"mw-data:TemplateStyles:r1\" />",
        );
    }
    html.push_str("\n<div class=\"wst-div-col columns\"><ul>");
}

fn push_book(html: &mut String, title: &str) {
    html.push_str(&format!(
        r#"<li><a href="/wiki/{title}" title="{title}">{title}</a></li>"#,
    ));
}

fn push_nested_book(html: &mut String, title: &str, nested: &str) {
    html.push_str(&format!(
        r#"<li><a href="/wiki/{title}" title="{title}">{title}</a><ul><li><a href="/wiki/{nested}" title="{nested}">{nested}</a></li></ul></li>"#,
    ));
}

fn push_interference(html: &mut String, prefix: &str) {
    html.push_str(&format!(
        r#"<li><a href="/w/index.php?title={prefix}&action=edit&redlink=1" class="new" title="{prefix}红链">红链</a></li>
<li><a href="/wiki/{prefix}假新页" class="new" title="{prefix}假新页">假新页</a></li>
<li><a href="/w/index.php?title={prefix}&action=edit" title="{prefix}编辑">编辑</a></li>
<li><a href="/wiki/Category:{prefix}" title="{prefix}分类">分类</a></li>
<li><a href="/wiki/Author:{prefix}" title="{prefix}作者">作者</a></li>
<li><a href="/wiki/{prefix}旧版?oldid=1" title="{prefix}旧版">旧版</a></li>
<li><a href="/wiki/{prefix}锚点#摘要" title="{prefix}锚点">锚点</a></li>
<li><a href="/wiki/{prefix}无标题">无标题</a></li>
<li><a href="https://other.example/wiki/{prefix}" title="{prefix}站外">站外</a></li>"#,
    ));
}

fn close_column(html: &mut String) {
    html.push_str("</ul></div>");
}

fn portal_sample() -> String {
    let mut html = String::from(
        r#"<div id="mw-content-text"><div class="mw-parser-output"><div class="wst-div-col columns"><ul><li><a href="/wiki/欄外新書" title="欄外新書">欄外新書</a></li></ul></div>"#,
    );

    push_heading(&mut html, "譴責小說", true);
    push_interference(&mut html, "譴責干擾");
    for title in ["新譴責實錄甲", "新譴責實錄乙", "新譴責實錄丙"] {
        push_book(&mut html, title);
    }
    close_column(&mut html);

    push_heading(&mut html, "諷刺小說", false);
    push_interference(&mut html, "諷刺干擾");
    for title in ["新諷刺寓言一", "新諷刺寓言二"] {
        push_book(&mut html, title);
    }
    close_column(&mut html);

    push_heading(&mut html, "神魔小說", true);
    push_interference(&mut html, "神魔干擾");
    for index in 1..=24 {
        push_book(&mut html, &format!("神魔新書{index:02}"));
    }
    close_column(&mut html);

    push_heading(&mut html, "世情小說", false);
    push_interference(&mut html, "世情干擾");
    push_nested_book(&mut html, "新世俗情錄", "新世情別傳");
    push_book(&mut html, "新世情續編");
    close_column(&mut html);

    push_heading(&mut html, "公案小說", true);
    push_interference(&mut html, "公案干擾");
    push_book(&mut html, "新刻公案一");
    push_book(&mut html, "新刻公案二");
    html.push_str(
        r#"<li><a href="/wiki/新刊公案轉載" class="mw-redirect" title="新刊公案轉載">新刊公案轉載</a></li>"#,
    );
    close_column(&mut html);

    push_heading(&mut html, "歷史演義", true);
    push_interference(&mut html, "歷史干擾");
    push_book(&mut html, "新編列國錄");
    push_book(&mut html, "新編演義外傳");
    close_column(&mut html);

    push_heading(&mut html, "其他小說", true);
    push_book(&mut html, "不應入欄目的新書");
    close_column(&mut html);
    html.push_str(
        r#"<div class="wst-div-col columns"><ul><li><a href="/wiki/欄外再置書" title="欄外再置書">欄外再置書</a></li></ul></div><div id="catlinks"><a href="/wiki/Category:%E5%B0%8F%E8%AF%B4" title="Category:小说">小说</a></div></div></div>"#,
    );
    html
}

fn assert_synthetic_sections(feed: &Feed) {
    let magic: Vec<String> = (1..=20)
        .map(|index| format!("神魔新書{index:02}"))
        .collect();
    let expected: Vec<(&str, Vec<&str>)> = vec![
        ("神魔小说", magic.iter().map(String::as_str).collect()),
        ("历史演义", vec!["新編列國錄", "新編演義外傳"]),
        ("公案小说", vec!["新刻公案一", "新刻公案二", "新刊公案轉載"]),
        ("世情小说", vec!["新世俗情錄", "新世情別傳", "新世情續編"]),
        ("讽刺小说", vec!["新諷刺寓言一", "新諷刺寓言二"]),
        (
            "谴责小说",
            vec!["新譴責實錄甲", "新譴責實錄乙", "新譴責實錄丙"],
        ),
    ];
    assert_eq!(feed.sections.len(), expected.len());
    for (section, (channel, books)) in feed.sections.iter().zip(expected) {
        assert_eq!(section.channel.title, channel);
        assert!(section.issue.is_none(), "{}: {:?}", channel, section.issue);
        assert_eq!(titles(section), books, "{channel}");
        assert!(section.books.iter().all(|book| {
            book.url.starts_with("https://zh.wikisource.org/wiki/")
                && book.author.is_empty()
                && !book.title.contains("干擾")
                && !book.title.contains("欄外")
        }));
    }
}

fn assert_real_portal_sections(feed: &Feed) {
    let expected = [
        ("神魔小说", 20usize),
        ("历史演义", 20),
        ("公案小说", 18),
        ("世情小说", 20),
        ("讽刺小说", 9),
        ("谴责小说", 13),
    ];
    assert_eq!(feed.sections.len(), expected.len());
    for (section, (channel, count)) in feed.sections.iter().zip(expected) {
        assert_eq!(section.channel.title, channel);
        assert!(section.issue.is_none(), "{}: {:?}", channel, section.issue);
        assert_eq!(section.books.len(), count, "{channel}");
        assert_eq!(
            section
                .books
                .iter()
                .map(|book| book.url.as_str())
                .collect::<HashSet<_>>()
                .len(),
            count,
            "{} 含重复 URL",
            channel
        );
        assert!(section.books.iter().all(|book| {
            book.url
                .strip_prefix("https://zh.wikisource.org/wiki/")
                .is_some_and(|path| !path.is_empty() && !path.contains([':', '?', '#']))
        }));
    }
    let lists: Vec<Vec<&str>> = feed.sections.iter().map(titles).collect();

    assert_eq!(lists[0][0], "北遊記");
    assert_eq!(lists[0][19], "三遂平妖傳");
    assert!(lists[0].contains(&"西遊記"));
    assert!(lists[0].contains(&"封神演義"));
    assert!(!lists[0].contains(&"許真君旌陽宮斬蛟傳"));
    assert!(!lists[0].contains(&"新西遊記"));
    assert!(!lists[0].contains(&"跨天虹"));

    assert_eq!(lists[1][0], "盤古至唐虞傳");
    assert_eq!(lists[1][19], "隋史遺文");
    assert!(lists[1].contains(&"東周列國志"));
    assert!(lists[1].contains(&"三國演義"));
    assert!(!lists[1].contains(&"隋唐演義"));
    assert!(!lists[1].iter().any(|title| title.contains("按鑒")));

    assert_eq!(lists[2][0], "新民公案");
    assert_eq!(lists[2][17], "楊乃武與小白菜");
    assert!(lists[2].contains(&"包公案"));
    assert!(lists[2].contains(&"施公案"));
    assert!(lists[2].contains(&"九命奇冤"));
    assert!(!lists[2]
        .iter()
        .any(|title| title.contains("海鋼峰先生居官公案傳")));
    assert_eq!(
        lists[2]
            .iter()
            .copied()
            .filter(|title| *title == "明鏡公案")
            .count(),
        1
    );

    assert_eq!(lists[3][0], "花影集");
    assert_eq!(lists[3][19], "醒名花");
    assert!(lists[3].contains(&"金瓶梅"));
    assert!(!lists[3].contains(&"紅樓夢"));
    assert!(!lists[3].contains(&"脂硯齋重評石頭記"));
    assert!(!lists[3].iter().any(|title| title.contains("繡鞋記")));

    assert_eq!(
        lists[4],
        [
            "醋葫蘆",
            "療妒緣",
            "何典",
            "常言道",
            "儒林外史",
            "如此京華",
            "醒世姻緣傳",
            "鏡花緣",
            "癡人說夢記"
        ]
    );
    assert_eq!(
        lists[5],
        [
            "老殘遊記",
            "老殘遊記續集",
            "官場現形記",
            "商界現形記",
            "廿載繁華夢",
            "劫餘灰",
            "負曝閒談",
            "二十年目睹之怪現狀",
            "近世社會齷齪史",
            "最近官場秘密史",
            "冷眼觀",
            "孽海花",
            "九尾狐"
        ]
    );
}

#[test]
fn wikisource_keeps_home_and_groups_six_portal_categories_into_one_request() {
    let raw: Value = serde_json::from_str(WIKISOURCE).unwrap();
    assert_eq!(
        raw["searchUrl"],
        json!("/w/api.php?action=query&format=json&list=search&srnamespace=0&srsearch=intitle%3A{{key}}&srlimit=20&sroffset={{(page-1)*20}}&srprop=")
    );
    assert_eq!(raw["exploreUrl"], json!("经典选读::/wiki/Wikisource:首页"));
    assert_eq!(raw["concurrentRate"], json!("1/800"));
    assert!(raw["ruleExplore"]["bookList"]
        .as_str()
        .unwrap()
        .contains("title='紅樓夢'"));
    assert_eq!(raw["ruleToc"]["locked"], json!("href##^[^?]+$"));
    assert!(raw["ruleContent"]["content"]
        .as_str()
        .unwrap()
        .contains(".poem@text"));

    let source = compile(WIKISOURCE);
    assert!(source.capabilities.reader && source.capabilities.catalog);
    assert!(source.capabilities.explore_issue.is_none());
    assert_eq!(portable::validate(&raw).unwrap().capabilities.channels, 7);

    let channels = source.channels();
    let expected_titles = [
        "经典选读",
        "神魔小说",
        "历史演义",
        "公案小说",
        "世情小说",
        "讽刺小说",
        "谴责小说",
    ];
    let expected_kinds = [
        "pick", "category", "category", "category", "category", "category", "category",
    ];
    assert_eq!(
        channels
            .iter()
            .map(|channel| channel.title.as_str())
            .collect::<Vec<_>>(),
        expected_titles
    );
    assert_eq!(
        channels
            .iter()
            .map(|channel| channel.kind.as_str())
            .collect::<Vec<_>>(),
        expected_kinds
    );
    assert!(channels.iter().all(|channel| !channel.paged));
    assert_eq!(request_groups(&source).len(), 2);
    let page_headings = [
        "神魔小說",
        "歷史演義",
        "公案小說",
        "世情小說",
        "諷刺小說",
        "譴責小說",
    ];
    for (channel, heading) in channels.iter().skip(1).zip(page_headings) {
        let rule = raw["meridian"]["channels"][channel.id]["rule"]["bookList"]
            .as_str()
            .unwrap();
        assert!(rule.contains(&format!(":has-text(\"{heading}\")")));
        assert!(rule.contains("+ .wst-div-col.columns"));
        assert!(rule.contains("+ link + .wst-div-col.columns"));
        assert!(rule.contains(
            "a[href^='/wiki/'][title]:not([href*=':']):not([href*='?']):not([href*='#']):not(.new)"
        ));
        assert!(!rule.contains("[title='"));
        assert!(!rule.contains("nth-"));
    }

    let home = source.feed_key(0, 1).unwrap();
    let portal = source.feed_key(1, 1).unwrap();
    assert_ne!(home, portal);
    for id in 1..7 {
        assert_eq!(source.feed_key(id, 1).unwrap(), portal);
        assert!(source.feed_key(id, 2).is_err());
    }

    let home_html = r#"
        <div class="main_page">
          <p><a href="/wiki/紅樓夢" title="紅樓夢">紅樓夢</a></p>
          <p><a href="/wiki/三國演義" title="三國演義">三國演義</a></p>
          <p><a href="/wiki/西遊記" title="西遊記">西遊記</a></p>
          <p><a href="/wiki/水滸傳" title="水滸傳">水滸傳</a></p>
          <p><a href="/wiki/儒林外史" title="儒林外史">儒林外史</a></p>
          <p><a href="/wiki/封神演義" title="封神演義">封神演義</a></p>
          <p><a href="/wiki/Other" title="Other">Other</a></p>
        </div>
    "#;
    let home_feed = source.parse_explore(0, &source.base, home_html).unwrap();
    assert_eq!(home_feed.sections.len(), 1);
    assert_eq!(
        titles(&home_feed.sections[0]),
        [
            "紅樓夢",
            "三國演義",
            "西遊記",
            "水滸傳",
            "儒林外史",
            "封神演義"
        ]
    );

    let found = source
        .parse_search(
            &source.base,
            r#"{"query":{"search":[{"title":"西遊記"},{"title":"封神演義"}]}}"#,
        )
        .unwrap();
    assert_eq!(
        found
            .iter()
            .map(|book| book.title.as_str())
            .collect::<Vec<_>>(),
        ["西遊記", "封神演義"]
    );
    assert_eq!(
        found[0].url,
        "https://zh.wikisource.org/wiki/%E8%A5%BF%E9%81%8A%E8%A8%98"
    );

    let sample = portal_sample();
    let feed = source.parse_explore(1, &source.base, &sample).unwrap();
    assert_synthetic_sections(&feed);

    if let Some(path) = std::env::var_os("MERIDIAN_WIKISOURCE_PORTAL_SAMPLE") {
        let html = std::fs::read_to_string(path).unwrap();
        let feed = source.parse_explore(1, &source.base, &html).unwrap();
        assert_real_portal_sections(&feed);
    }
}

#[test]
fn openlibrary_keeps_legacy_ranks_and_adds_paged_public_subject_channels() {
    let raw: Value = serde_json::from_str(OPENLIBRARY).unwrap();
    assert_eq!(raw["concurrentRate"], json!("1/1200"));
    assert_eq!(
        raw["bookUrlPattern"],
        json!("^https://openlibrary\\.org/works/OL[0-9]+W(?:/[^?#]*)?$")
    );
    assert_eq!(
        raw["exploreUrl"],
        json!("今日热门::/trending/daily.json?limit=24&&本周热门::/trending/weekly.json?limit=24")
    );
    assert_eq!(raw["ruleExplore"]["author"], json!("$.author_name[0]"));
    assert_eq!(raw["meridian"]["mode"], json!("site"));
    assert_eq!(raw["meridian"]["searchPage"], json!("/search"));
    assert!(raw["ruleExplore"].get("authors").is_none());

    for (index, slug) in ["fantasy", "mystery", "historical_fiction"]
        .into_iter()
        .enumerate()
    {
        let channel = &raw["meridian"]["channels"][index + 2];
        assert_eq!(
            channel["url"],
            json!(format!(
                "/subjects/{slug}.json?limit=24&offset={{{{(page-1)*24}}}}"
            ))
        );
    }

    let source = compile(OPENLIBRARY);
    assert!(source.capabilities.paged);
    assert!(!source.capabilities.private);
    assert!(source.capabilities.explore_issue.is_none());
    assert_eq!(portable::validate(&raw).unwrap().capabilities.channels, 5);
    assert!(source.matches_book("https://openlibrary.org/works/OL200W"));
    assert!(source.matches_book("https://openlibrary.org/works/OL200W/editions"));
    assert!(!source.matches_book("https://openlibrary.org/subjects/fantasy.json"));
    assert!(!source.matches_book("https://openlibrary.org/works/OL200X"));
    assert!(!source.matches_book("https://books.example.org/works/OL200W"));

    let channels = source.channels();
    assert_eq!(
        channels
            .iter()
            .map(|channel| channel.title.as_str())
            .collect::<Vec<_>>(),
        ["今日热门", "本周热门", "奇幻", "侦探", "历史小说"]
    );
    assert_eq!(
        channels
            .iter()
            .map(|channel| channel.kind.as_str())
            .collect::<Vec<_>>(),
        ["rank", "rank", "category", "category", "category"]
    );
    assert_eq!(
        channels
            .iter()
            .map(|channel| channel.paged)
            .collect::<Vec<_>>(),
        [false, false, true, true, true]
    );
    assert_eq!(request_groups(&source).len(), 5);
    assert!(source.feed_key(0, 2).is_err());
    assert!(source.feed_key(1, 2).is_err());
    for id in 2..5 {
        assert_eq!(
            source.feed_key(id, 1).unwrap(),
            source.feed_key(id, 2).unwrap()
        );
    }

    let trending = r#"{"works":[
        {"key":"/works/OL100W","title":"The Left Hand of Darkness","author_name":["Ursula K. Le Guin"]},
        {"key":"/works/OL101W","title":"A Wizard of Earthsea","author_name":["Ursula K. Le Guin"]}
    ]}"#;
    let trending_feed = source.parse_explore(0, &source.base, trending).unwrap();
    assert_eq!(trending_feed.sections.len(), 1);
    assert_eq!(trending_feed.sections[0].channel.title, "今日热门");
    assert_eq!(
        titles(&trending_feed.sections[0]),
        ["The Left Hand of Darkness", "A Wizard of Earthsea"]
    );
    assert_eq!(
        trending_feed.sections[0].books[0].author,
        "Ursula K. Le Guin"
    );
    assert_eq!(
        trending_feed.sections[0].books[0].url,
        "https://openlibrary.org/works/OL100W"
    );

    let subject = r#"{
        "key":"/subjects/fantasy",
        "name":"Fantasy",
        "works":[
            {"key":"/works/OL200W","title":"The Hobbit","authors":[{"key":"/authors/OL1A","name":"J. R. R. Tolkien"}]},
            {"key":"/works/OL201W","title":"Earthsea","authors":[{"name":"Ursula K. Le Guin"}]}
        ]
    }"#;
    let subject_feed = source.parse_explore(2, &source.base, subject).unwrap();
    assert_eq!(subject_feed.sections.len(), 1);
    assert_eq!(subject_feed.sections[0].channel.title, "奇幻");
    assert_eq!(
        titles(&subject_feed.sections[0]),
        ["The Hobbit", "Earthsea"]
    );
    assert_eq!(subject_feed.sections[0].books[0].author, "J. R. R. Tolkien");
    assert_eq!(
        subject_feed.sections[0].books[0].url,
        "https://openlibrary.org/works/OL200W"
    );

    let found = source
        .parse_search(
            &source.base,
            r#"{"docs":[{"title":"Journey to the West","author_name":["Wu Cheng'en"],"key":"/works/OL3593545W","cover_i":7}]}"#,
        )
        .unwrap();
    assert_eq!(found[0].title, "Journey to the West");
    assert_eq!(found[0].author, "Wu Cheng'en");
    assert_eq!(found[0].url, "https://openlibrary.org/works/OL3593545W");

    let mut legacy = raw;
    legacy["meridian"]
        .as_object_mut()
        .unwrap()
        .remove("channels");
    let old = Definition::compile(&legacy).unwrap();
    assert_eq!(old.channels().len(), 2);
    assert!(old.capabilities.explore_issue.is_none());
    let old_feed = old.parse_explore(0, &old.base, trending).unwrap();
    assert_eq!(old_feed.sections.len(), 1);
    assert_eq!(old_feed.sections[0].channel.title, "今日热门");
    assert_eq!(old_feed.sections[0].books[0].author, "Ursula K. Le Guin");
}
