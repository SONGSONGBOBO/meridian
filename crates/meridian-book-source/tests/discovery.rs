use meridian_book_source::{Definition, Http};
use serde_json::{json, Value};
use std::sync::Arc;

fn site() -> Value {
    json!({"bookSourceName":"测试书城","bookSourceUrl":"https://books.example.org",
        "exploreUrl":"本周推荐::/books?page={{page}}\n新书::/new&&小说::/fiction",
        "ruleExplore":{"bookList":"li","name":"a@text","bookUrl":"a@href","author":"span@text","coverUrl":"img@src"}})
}

fn compact(value: &str) -> String {
    value.chars().filter(|c| !c.is_whitespace()).collect()
}

#[test]
fn legacy_explore_and_partial_sources() {
    let mut s = site();
    let source = Definition::compile(&s).unwrap();
    assert!(!source.capabilities.reader && !source.capabilities.download);
    assert_eq!(source.channels().len(), 3);
    assert!(source.feed_key(0, 2).is_ok());
    assert!(source.feed_key(1, 2).is_err());
    assert!(source.feed_key(20, 1).is_err());
    let parsed=source.parse_explore(0,&source.base,"<li><a href='/1'>甲</a><span>作者</span><img src='/cover.jpg'></li><li><a href='//other.test/a'>广告</a></li>").unwrap();
    let entries = &parsed.sections[0].books;
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].author, "作者");
    assert_eq!(entries[0].cover, "https://books.example.org/cover.jpg");
    s["exploreUrl"] = json!(r#"[{"title":"书单","url":"/list","style":{"layout_flexGrow":1}}]"#);
    s["ruleSearch"] = s["ruleExplore"].take();
    s["searchUrl"] = json!("/search?key={{key}}");
    let source = Definition::compile(&s).unwrap();
    assert!(source.capabilities.aggregate);
    assert_eq!(source.channels()[0].title, "书单");
    s["exploreUrl"] = json!("@js:java.ajax(...)");
    let source = Definition::compile(&s).unwrap();
    assert_eq!(source.capabilities.channels, 0);
    assert!(source.capabilities.explore_issue.is_some());
    s["enabledExplore"] = json!(false);
    assert!(Definition::compile(&s)
        .unwrap()
        .capabilities
        .explore_issue
        .is_none());
}
#[test]
fn shared_home_groups_and_invalid_link_isolation() {
    let mut s = site();
    s["loginUrl"] = json!("https://outside.example/");
    s["meridian"] = json!({"private":true,"channels":[
        {"title":"热读","url":"/","rule":{"bookList":".popular li"}},
        {"title":"新作","url":"/","rule":{"bookList":".new li"}},
        {"title":"失效分栏","url":"/","rule":{"bookList":".gone li"}},
        {"title":"非法地址","url":"https://elsewhere.org/"},
        {"title":"手动打开","url":"/rank","web":true}]});
    let source = Definition::compile(&s).unwrap();
    assert!(source.capabilities.private && source.capabilities.login_url.is_none());
    assert_eq!(source.channels().len(), 4);
    assert!(source.capabilities.explore_issue.is_some());
    assert_eq!(source.feed_key(0, 1), source.feed_key(1, 1));
    assert!(source.feed_key(3, 1).is_err());
    let parsed=source.parse_explore(1,&source.base,
        "<ul class='popular'><li><a href='/a'>甲</a><img src='//evil.example/1'></li></ul><ul class='new'><li><a href='/b'>乙</a></li></ul>").unwrap();
    assert_eq!(parsed.sections.len(), 3);
    assert_eq!(parsed.sections[0].books[0].title, "甲");
    assert!(parsed.sections[0].books[0].cover.is_empty());
    assert_eq!(parsed.sections[1].books[0].title, "乙");
    assert!(parsed.sections[2].issue.is_some());
}
#[test]
fn original_chapters_honor_storage_and_export_opt_outs() {
    for raw in [
        include_str!("../examples/fanqie.json"),
        include_str!("../examples/chun18.json"),
    ] {
        let mut source: Value = serde_json::from_str(raw).unwrap();
        let caps = Definition::compile(&source).unwrap().capabilities;
        assert!(caps.public_article && caps.article_txt && caps.embedded_reader);
        assert!(
            !caps.reader
                && !caps.device_copy
                && !caps.download
                && !caps.export_txt
                && !caps.export_epub
        );
        source["meridian"]["exportTxt"] = json!(false);
        let limited = Definition::compile(&source).unwrap().capabilities;
        assert!(limited.public_article && !limited.article_txt);
        for flag in ["download", "export", "deviceCopy", "exportEpub"] {
            let mut disabled = source.clone();
            disabled["meridian"][flag] = json!(false);
            let caps = Definition::compile(&disabled).unwrap().capabilities;
            assert!(
                !caps.public_article && !caps.article_txt && caps.embedded_reader,
                "{flag}"
            );
        }
    }
}

#[test]
fn examples_are_data_and_access_is_explicit() {
    for (raw, count) in [
        (include_str!("../examples/fanqie.json"), 8),
        (include_str!("../examples/qimao.json"), 6),
        (include_str!("../examples/chun18.json"), 18),
        (include_str!("../examples/openlibrary.json"), 5),
        (include_str!("../examples/wikisource.json"), 7),
    ] {
        let source = Definition::compile(&serde_json::from_str(raw).unwrap()).unwrap();
        assert_eq!(
            source.channels().len(),
            count,
            "{} {:?}",
            source.name,
            source.capabilities.explore_issue
        );
        assert!(source.capabilities.explore_issue.is_none());
        assert_eq!(source.capabilities.reader, source.name.contains("维基"));
        assert_eq!(source.capabilities.private, source.name.contains("红袖"));
    }
}

#[test]
fn catalog_groups_dedupe_requests_and_cover_the_five_channel_kinds() {
    let mut rule = site();
    rule["exploreUrl"] = json!(
        r#"[
        {"title":"推荐","url":"/","kind":"推荐"},
        {"title":"类别","url":"/","kind":"category"},
        {"title":"排行","url":"/rank?page={{page}}","kind":"ranking"},
        {"title":"更新","url":"/rank?page={{page}}","kind":"update"},
        {"title":"新书","url":"/new","kind":"newest"},
        {"title":"手动入口","url":"/library","kind":"category","web":true}
    ]"#
    );
    let source = Definition::compile(&rule).unwrap();
    let channels = source.channels();
    assert_eq!(
        channels
            .iter()
            .map(|channel| channel.kind.as_str())
            .collect::<Vec<_>>(),
        ["pick", "category", "rank", "update", "new", "category"]
    );
    assert!(channels[5].external.is_some());

    let policy = source.catalog_policy();
    assert!(policy.indexable, "{:?}", policy.reason);
    assert_eq!(policy.groups.len(), 3);
    assert_eq!(policy.groups[0].channels, [0, 1]);
    assert_eq!(policy.groups[1].channels, [2, 3]);
    assert_eq!(policy.groups[2].channels, [4]);
    for group in &policy.groups {
        assert_eq!(group.channel, group.channels[0]);
        let key = source.feed_key(group.channel, 1).unwrap();
        assert_eq!(group.key, key);
        for channel in &group.channels {
            assert_eq!(source.feed_key(*channel, 1).unwrap(), key);
        }
    }
    assert_eq!(
        source.feed_key(2, 1).unwrap(),
        source.feed_key(3, 1).unwrap()
    );
    assert!(source.feed_key(2, 2).is_ok());
    assert!(source.feed_key(0, 2).is_err());
    assert!(source.feed_key(5, 1).is_err());

    rule["exploreUrl"] = json!([
        {"title":"推荐","url":"/","kind":"pick"},
        {"title":"未知分类","url":"/new","kind":"mystery"}
    ]);
    let source = Definition::compile(&rule).unwrap();
    assert_eq!(source.channels()[1].kind, "pick");
    assert!(source
        .capabilities
        .explore_issue
        .as_deref()
        .is_some_and(|issue| issue.contains("不支持的栏目类型")));
}

#[test]
fn catalog_groups_keep_full_choice_templates_and_reuse_identical_branches() {
    let mut rule = site();
    rule["exploreUrl"] = json!([
        {"title":"路径甲","url":"/rank/<a,b,c,four>","kind":"rank"},
        {"title":"路径乙","url":"/rank/<a,b,c,other>","kind":"rank"},
        {"title":"路径同","url":"/rank/<a,b,c,four>","kind":"rank"},
        {"title":"路径绝对","url":"https://books.example.org/rank/<a,b,c,four>","kind":"rank"},
        {"title":"POST甲","url":"/post,{method:'POST',body:'page=<a,b,c,four>'}", "kind":"rank"},
        {"title":"POST乙","url":"/post,{method:'POST',body:'page=<a,b,c,other>'}", "kind":"rank"},
        {"title":"POST同","url":"/post,{method:'POST',body:'page=<a,b,c,four>'}", "kind":"rank"}
    ]);
    let source = Definition::compile(&rule).unwrap();
    assert_eq!(source.channels().len(), 7);
    let path_a = source.feed_key(0, 1).unwrap();
    let path_b = source.feed_key(1, 1).unwrap();
    assert_ne!(path_a, path_b);
    assert_eq!(path_a, source.feed_key(2, 1).unwrap());
    assert_eq!(path_a, source.feed_key(3, 1).unwrap());
    let post_a = source.feed_key(4, 1).unwrap();
    let post_b = source.feed_key(5, 1).unwrap();
    assert_ne!(post_a, post_b);
    assert_eq!(post_a, source.feed_key(6, 1).unwrap());
    assert!(source.feed_key(0, 4).is_ok());
    assert!(source.feed_key(1, 4).is_ok());

    let policy = source.catalog_policy();
    assert!(policy.indexable, "{:?}", policy.reason);
    assert_eq!(policy.groups.len(), 4);
    assert_eq!(policy.groups[0].channels, [0, 2, 3]);
    assert_eq!(policy.groups[1].channels, [1]);
    assert_eq!(policy.groups[2].channels, [4, 6]);
    assert_eq!(policy.groups[3].channels, [5]);
}

#[test]
fn catalog_request_keys_do_not_collide_with_literals_or_get_post_framing() {
    let post = |body: &str| format!("/feed,{}", json!({"method": "POST", "body": body}));
    let mut rule = site();
    rule["exploreUrl"] = json!([
        {"title":"动态路径","url":"/rank/{{page}}","kind":"rank"},
        {"title":"字面量路径","url":"/rank/mrzpP0,1,0mrzp","kind":"rank"},
        {"title":"GET路径","url":"/feed;body=k=v","kind":"rank"},
        {"title":"POST正文","url":post("k=v;nobody"),"kind":"rank"},
        {"title":"POST副本","url":post("k=v;nobody"),"kind":"rank"}
    ]);
    let source = Definition::compile(&rule).unwrap();
    assert_eq!(source.channels().len(), 5);
    let dynamic = source.feed_key(0, 1).unwrap();
    let literal = source.feed_key(1, 1).unwrap();
    let get = source.feed_key(2, 1).unwrap();
    let post = source.feed_key(3, 1).unwrap();
    assert_ne!(dynamic, literal);
    assert_ne!(get, post);
    assert_ne!(dynamic, get);
    assert_ne!(literal, post);
    assert_eq!(post, source.feed_key(4, 1).unwrap());

    let policy = source.catalog_policy();
    assert!(policy.indexable, "{:?}", policy.reason);
    assert_eq!(policy.groups.len(), 4);
    assert_eq!(policy.groups[0].channels, [0]);
    assert_eq!(policy.groups[1].channels, [1]);
    assert_eq!(policy.groups[2].channels, [2]);
    assert_eq!(policy.groups[3].channels, [3, 4]);
}

#[test]
fn catalog_blocks_sensitive_name_variants_and_non_form_bodies() {
    for name in [
        "session_id",
        "sessionId",
        "Session-ID",
        "api-key",
        "X-API-Key",
        "x.api.key",
        "X_Auth_Token",
        "access_token",
        "csrf-token",
    ] {
        let mut rule = site();
        rule["exploreUrl"] = json!([{
            "title": "敏感参数",
            "url": format!("/list?{name}=1"),
            "kind": "rank"
        }]);
        let source = Definition::compile(&rule).unwrap();
        let policy = source.catalog_policy();
        assert!(!policy.indexable && policy.groups.is_empty(), "{name}");
        assert!(policy.reason.is_some(), "{name}");
        let key = source.feed_key(0, 1).unwrap();
        assert!(
            source
                .catalog_feed_reason(key, 1, Some(&source.base))
                .is_some(),
            "{name}"
        );
    }

    let mut public = site();
    public["exploreUrl"] = json!([{
        "title": "公开分页",
        "url": "/list?limit=24&offset=0",
        "kind": "rank"
    }]);
    let public = Definition::compile(&public).unwrap();
    let policy = public.catalog_policy();
    assert!(policy.indexable && policy.groups.len() == 1);

    let post = |body: &str| format!("/post,{}", json!({"method": "POST", "body": body}));
    let mut rule = site();
    rule["exploreUrl"] = json!([
        {"title":"公开表单","url":post("q=public"),"kind":"rank"},
        {"title":"公开表单副本","url":post("q=public"),"kind":"rank"},
        {"title":"敏感表单","url":post("q=1&session_id=abc&api-key=xyz"),"kind":"rank"},
        {"title":"JSON一","url":post(r#"{"q":"public","limit":20}"#),"kind":"rank"},
        {"title":"JSON二","url":post(r#"{"q":"public","limit":20}"#),"kind":"rank"},
        {"title":"纯文本","url":post("not-a-form"),"kind":"rank"}
    ]);
    let source = Definition::compile(&rule).unwrap();
    let policy = source.catalog_policy();
    assert!(policy.indexable, "{:?}", policy.reason);
    assert_eq!(policy.groups.len(), 1);
    assert_eq!(policy.groups[0].channels, [0, 1]);
    assert!(policy.reason.is_some());
    for channel in [2, 3, 4, 5] {
        let key = source.feed_key(channel, 1).unwrap();
        assert!(
            source
                .catalog_feed_reason(key, 1, Some(&source.base))
                .is_some(),
            "{channel}"
        );
    }
    assert_eq!(
        source.feed_key(3, 1).unwrap(),
        source.feed_key(4, 1).unwrap()
    );

    let mut json_only = site();
    json_only["exploreUrl"] = json!([{
        "title": "JSON",
        "url": post(r#"{"q":"public"}"#),
        "kind": "rank"
    }]);
    let json_only = Definition::compile(&json_only).unwrap();
    let policy = json_only.catalog_policy();
    assert!(!policy.indexable && policy.groups.is_empty());
}

#[test]
fn catalog_index_eligibility_is_fail_closed_for_private_and_sensitive_inputs() {
    let mut rule = site();
    rule["searchUrl"] = json!("/search?q={{key}}");
    rule["ruleSearch"] = rule["ruleExplore"].take();
    rule["exploreUrl"] = json!(
        r#"[
        {"title":"公开","url":"/public","kind":"pick"},
        {"title":"令牌","url":"/rank?token=hidden","kind":"rank"},
        {"title":"请求头","url":"/,{headers:{'x-requested-with':'XMLHttpRequest'}}","kind":"category"}
    ]"#
    );
    let source = Definition::compile(&rule).unwrap();
    let policy = source.catalog_policy();
    assert!(policy.indexable);
    assert_eq!(policy.groups.len(), 1);
    assert_eq!(policy.groups[0].channels, [0]);
    assert!(policy
        .reason
        .as_deref()
        .is_some_and(|reason| reason.contains("部分栏目")));
    assert!(source
        .catalog_feed_reason(0, 1, Some(&source.base))
        .is_none());
    let token_response = source.base.join("/public?token=hidden").unwrap();
    assert!(source
        .catalog_feed_reason(0, 1, Some(&token_response))
        .is_some_and(|reason| reason.contains("令牌")));

    for (name, mutate) in [
        (
            "private",
            (|v: &mut Value| v["meridian"] = json!({"private":true})) as fn(&mut Value),
        ),
        (
            "aggregate",
            (|v: &mut Value| v["meridian"] = json!({"aggregate":false})) as fn(&mut Value),
        ),
        (
            "index",
            (|v: &mut Value| v["meridian"] = json!({"catalogIndex":false})) as fn(&mut Value),
        ),
        (
            "cookies",
            (|v: &mut Value| v["enabledCookieJar"] = json!(true)) as fn(&mut Value),
        ),
        (
            "headers",
            (|v: &mut Value| v["header"] = json!({"Referer":"/"})) as fn(&mut Value),
        ),
        (
            "http",
            (|v: &mut Value| v["bookSourceUrl"] = json!("http://books.example.org"))
                as fn(&mut Value),
        ),
    ] {
        let mut limited = rule.clone();
        mutate(&mut limited);
        let source = Definition::compile(&limited).unwrap();
        let policy = source.catalog_policy();
        assert!(!policy.indexable && policy.groups.is_empty(), "{name}");
        assert!(policy.reason.is_some(), "{name}");
        assert!(source.catalog_feed_reason(0, 1, None).is_some(), "{name}");
    }

    let mut red = rule.clone();
    red["bookSourceUrl"] = json!("https://chun18.com");
    red["searchUrl"] = json!("");
    let red = Definition::compile(&red).unwrap();
    assert!(!red.catalog_policy().indexable);
    assert!(red
        .catalog_policy()
        .reason
        .as_deref()
        .is_some_and(|reason| reason.contains("私密")));
}

#[test]
fn fanqie_fixed_home_handles_multiline_titles_missing_metadata_and_restricted_entries() {
    let source = Arc::new(
        Definition::compile(
            &serde_json::from_str(include_str!("../examples/fanqie.json")).unwrap(),
        )
        .unwrap(),
    );
    let html = r#"
    <script>
    window.__INITIAL_STATE__={"home":{
      "editorList":[{"bookId":"101","bookName":"星\n海","author":"甲","thumbUri":"https://p3-novel-sign.byteimg.com/101.jpg","title":"第一章"}],
      "weekList":[{"bookId":"102","bookName":"风\n云","thumbUri":"","title":""}],
      "updateList":[{"bookId":"103","bookName":"山\n河","author":"","thumbUri":"","title":""}]
    }};window.__OTHER__={};
    </script>
    <div class="muye-bottom-choiceness-main male">
      <a class="muye-bottom-choiceness-item" href="/page/201"><h3 class="title">江&#10;山</h3><span class="author">乙</span></a>
    </div>
    <div class="muye-bottom-choiceness-main female">
      <a class="muye-bottom-choiceness-item" href="/page/202"><h3 class="title">粉&#10;黛</h3></a>
    </div>
    "#;
    let feed = source.parse_explore(0, &source.base, html).unwrap();
    assert_eq!(feed.sections.len(), 5);
    for section in &feed.sections {
        assert!(section.issue.is_none(), "{:?}", section.issue);
        assert_eq!(section.books.len(), 1, "{}", section.channel.title);
    }
    let titles = feed
        .sections
        .iter()
        .map(|section| compact(&section.books[0].title))
        .collect::<Vec<_>>();
    assert_eq!(titles, ["江山", "粉黛", "星海", "风云", "山河"]);
    assert!(feed
        .sections
        .iter()
        .flat_map(|section| section.books.iter())
        .all(|book| !book.title.contains('\n')));
    assert_eq!(feed.sections[3].books[0].author, "");
    assert_eq!(feed.sections[4].books[0].latest, "");
    assert_eq!(source.channels().len(), 8);
    assert!(source.channels()[5].external.is_some());
    assert!(source.feed_key(5, 1).is_err());

    let policy = source.catalog_policy();
    assert!(policy.indexable);
    assert!(policy.groups.is_empty());
    assert!(policy
        .reason
        .as_deref()
        .is_some_and(|reason| reason.contains("番茄") && reason.contains("批量")));

    let empty = source
        .parse_explore(0, &source.base, "<html></html>")
        .unwrap();
    assert_eq!(empty.sections.len(), 5);
    assert!(empty
        .sections
        .iter()
        .all(|section| section.books.is_empty() && section.issue.is_some()));
    assert!(source.parse_explore(0, &source.base, "{").is_err());
}

#[test]
fn chun_fixed_home_handles_partial_categories_multiple_sections_and_private_scope() {
    let source = Arc::new(
        Definition::compile(
            &serde_json::from_str(include_str!("../examples/chun18.json")).unwrap(),
        )
        .unwrap(),
    );
    let html = r#"
    <div class="hero-card">
      <div class="hero-title"><a href="/book/h1/one">星&#10;海</a></div>
      <div class="hero-meta"><a>作&#10;者</a></div>
      <img class="hero-book-cover" src="/images/cover/h1.jpg">
    </div>
    <div class="main-container">
      <div class="row"><a class="book-card-home" href="/book/m0/two" title="风&#10;云"><img src="/images/cover/m0.jpg"><span class="card-author">乙</span></a></div>
      <div class="row"><a class="book-card-home" href="/book/m1/three" title="火&#10;舞"></a></div>
      <div class="row"><a class="book-card-home" href="/book/m2/four" title="山&#10;川"><span class="card-author"></span></a></div>
    </div>
    <div class="rank-card"><a class="rank-book-link" href="/book/r0/one">排&#10;行</a></div>
    <div class="rank-card"><a class="rank-book-link" href="/book/r1/two">总&#10;榜</a></div>
    <div class="rank-card"><a class="rank-book-link" href="/book/r2/three">收&#10;藏</a></div>
    <div class="update-row">
      <a class="book-link" href="/book/u1/one">最&#10;新</a>
      <a href="/author/甲">甲</a>
      <span class="chapter-link">第十回</span>
      <span class="cat-tag"><a>玄幻</a></span>
    </div>
    <div class="ranking-side-item"><a class="rank-book-name" href="/book/n1/one">新&#10;书</a><span class="rank-book-heat">12万字</span></div>
    "#;
    let feed = source.parse_explore(0, &source.base, html).unwrap();
    assert_eq!(feed.sections.len(), 9);
    for section in &feed.sections {
        assert!(
            section.issue.is_none(),
            "{} {:?}",
            section.channel.title,
            section.issue
        );
        assert_eq!(section.books.len(), 1, "{}", section.channel.title);
    }
    let titles = feed
        .sections
        .iter()
        .map(|section| compact(&section.books[0].title))
        .collect::<Vec<_>>();
    assert_eq!(
        titles,
        ["星海", "风云", "火舞", "山川", "排行", "总榜", "收藏", "最新", "新书"]
    );
    assert_eq!(feed.sections[2].books[0].author, "");
    assert_eq!(feed.sections[0].books[0].category, "");
    assert_eq!(
        feed.sections[0].books[0].cover,
        "https://chun18.com/images/cover/h1.jpg"
    );
    assert_eq!(
        feed.sections[1].books[0].cover,
        "https://chun18.com/images/cover/m0.jpg"
    );
    assert_eq!(
        source.feed_key(0, 1).unwrap(),
        source.feed_key(8, 1).unwrap()
    );
    assert_ne!(
        source.feed_key(0, 1).unwrap(),
        source.feed_key(9, 1).unwrap()
    );
    assert_eq!(source.channels().len(), 18);
    assert!(source.channels()[17].external.is_some());
    assert!(source.feed_key(17, 1).is_err());

    let policy = source.catalog_policy();
    assert!(!policy.indexable);
    assert!(policy.groups.is_empty());
    assert!(policy
        .reason
        .as_deref()
        .is_some_and(|reason| reason.contains("私密")));

    let empty = source
        .parse_explore(0, &source.base, "<html></html>")
        .unwrap();
    assert_eq!(empty.sections.len(), 9);
    assert!(empty
        .sections
        .iter()
        .all(|section| section.books.is_empty() && section.issue.is_some()));
    assert!(source.parse_explore(0, &source.base, "{").is_err());
}

#[test]
fn fanqie_batch_restriction_normalizes_host_case_and_trailing_dot() {
    let mut rule = site();
    rule["bookSourceUrl"] = json!("https://FANQIENOVEL.COM./");
    rule["exploreUrl"] = json!("首页::/");
    rule["ruleExplore"] = json!({
        "bookList": "a",
        "name": "@text",
        "bookUrl": "@href"
    });
    let source = Definition::compile(&rule).unwrap();
    let policy = source.catalog_policy();
    assert!(policy.indexable);
    assert!(policy.groups.is_empty());
    assert!(policy
        .reason
        .as_deref()
        .is_some_and(|reason| reason.contains("番茄") && reason.contains("批量")));
}

#[tokio::test]
#[ignore = "explicit external metadata requests only"]
async fn live_discovery() {
    let http = Http::new().unwrap();
    for (raw, expected) in [
        (include_str!("../examples/fanqie.json"), 5),
        (include_str!("../examples/chun18.json"), 9),
        (include_str!("../examples/wikisource.json"), 1),
        (include_str!("../examples/openlibrary.json"), 1),
        (include_str!("../examples/qimao.json"), 4),
    ] {
        let site = Arc::new(Definition::compile(&serde_json::from_str(raw).unwrap()).unwrap());
        let feed = site
            .explore(&http, 0, 1)
            .await
            .unwrap_or_else(|e| panic!("{}: {e}", site.name));
        eprintln!(
            "{}: {:?}",
            site.name,
            feed.sections
                .iter()
                .map(|s| (&s.channel.title, s.books.len()))
                .collect::<Vec<_>>()
        );
        assert_eq!(feed.sections.len(), expected);
        for section in &feed.sections {
            assert!(
                section.issue.is_none(),
                "{} {} {:?}",
                site.name,
                section.channel.title,
                section.issue
            );
            assert!(
                section.books.iter().all(|b| site.matches_book(&b.url)),
                "{} {}",
                site.name,
                section.channel.title
            );
        }
        if site.name.contains("番茄") {
            let image = &feed.sections[0].books[0].cover;
            assert!(!image.is_empty());
            let (kind, bytes) = site.cover_image(&http, image).await.unwrap();
            eprintln!("cover {kind} {}", bytes.len());
            let info = site
                .detail(&http, "https://fanqienovel.com/page/7069948840148732967")
                .await
                .unwrap();
            assert_eq!(info.book.title, "部族荣光");
            assert!(!info.book.cover.is_empty());
            assert!(info.chapters.len() >= 100);
            assert!(info.chapters.iter().any(|c| c.locked));
            assert!(site.content(&http, &info.chapters[0].url).await.is_err());
        }
        if site.name.contains("红袖") {
            let detail = site
                .detail(&http, "https://chun18.com/book/bP6NL/xuan-jian-xian-zu")
                .await
                .unwrap();
            assert!(detail.chapters.len() <= 200 && detail.chapters.len() > 1);
            assert!(detail.more.is_some());
            assert!(site.content(&http, &detail.chapters[0].url).await.is_err());
        }
        if site.name.contains("七猫") {
            let detail = site
                .detail(&http, "https://www.qimao.com/shuku/195958/")
                .await
                .unwrap();
            assert_eq!(detail.book.title, "盖世神医");
            assert_eq!(detail.book.author, "狐颜乱语");
        }
        if site.name.contains("Open Library") {
            let detail = site
                .detail(&http, "https://openlibrary.org/works/OL3593545W")
                .await
                .unwrap();
            assert!(!detail.book.title.is_empty() && !detail.book.url.ends_with(".json"));
            let found = site.search(&http, "Journey to the West", 1).await.unwrap();
            assert!(found
                .iter()
                .any(|b| b.url.contains("/works/") && !b.author.is_empty()));
        }
    }
}

#[tokio::test]
#[ignore = "opt in to public original-site metadata and separate directory pages"]
async fn live_origin_catalogues_and_shared_addresses() {
    let http = Http::new().unwrap();
    let sample =
        |raw: &str| Arc::new(Definition::compile(&serde_json::from_str(raw).unwrap()).unwrap());
    let fan = sample(include_str!("../examples/fanqie.json"));
    let red = sample(include_str!("../examples/chun18.json"));
    let reader = "https://fanqienovel.com/reader/7069952706521236001";
    let (work, chapter) = fan
        .resolve_book(&http, &format!("{reader}?ref=share"))
        .await
        .unwrap();
    assert_eq!(work, "https://fanqienovel.com/page/7069948840148732967");
    assert_eq!(chapter.as_deref(), Some(reader));
    let long = fan
        .detail(&http, "https://fanqienovel.com/page/7143038691944959011")
        .await
        .unwrap();
    let hint = long.catalog_hint.unwrap();
    assert_eq!(long.book.title, "十日终焉");
    assert_eq!(hint.total, long.chapters.len());
    assert!(hint.pages >= 3);
    assert!(long.chapters.iter().any(|c| c.locked));
    assert!(long.chapters.iter().any(|c| !c.locked));
    assert!(fan.catalog_page(&http, &long.book, 2).await.is_err());
    let book = "https://chun18.com/book/bP6NL/xuan-jian-xian-zu";
    let (url, start) = red
        .resolve_book(&http, &format!("{book}/2AYAla?share=1"))
        .await
        .unwrap();
    assert_eq!(url, book);
    let red_detail = red.detail(&http, book).await.unwrap();
    assert_eq!(start.as_deref(), Some(red_detail.chapters[0].url.as_str()));
    let hint = red_detail.catalog_hint.unwrap();
    let size = red_detail.chapters.len();
    assert!(hint.pages > 2);
    assert_eq!(hint.pages, hint.total.div_ceil(size));
    let second = red.catalog_page(&http, &red_detail.book, 2).await.unwrap();
    let last = red
        .catalog_page(&http, &red_detail.book, hint.pages)
        .await
        .unwrap();
    assert_eq!(second.len(), size);
    assert_eq!((hint.pages - 1) * size + last.len(), hint.total);
    let mut seen = std::collections::HashSet::new();
    for link in red_detail.chapters.iter().chain(&second).chain(&last) {
        assert!(meridian_book_source::origin::chapter_of(book, &link.url));
        assert!(seen.insert(&link.url));
    }
}

#[tokio::test]
#[ignore = "checks two public chapter layouts; no text files, credentials or private API"]
async fn live_public_article_integrity() {
    let http = Http::new().unwrap();
    for (rule, work) in [
        (
            include_str!("../examples/fanqie.json"),
            "https://fanqienovel.com/page/7481254683625917464",
        ),
        (
            include_str!("../examples/chun18.json"),
            "https://chun18.com/book/bP6NL/xuan-jian-xian-zu",
        ),
    ] {
        let site = Arc::new(Definition::compile(&serde_json::from_str(rule).unwrap()).unwrap());
        let detail = site.detail(&http, work).await.unwrap();
        let chapter = detail.chapters.first().unwrap();
        assert!(!chapter.locked);
        let result = site
            .public_article(&http, work, chapter)
            .await
            .unwrap_or_else(|e| panic!("{}: {e}", site.name));
        eprintln!(
            "{}: {} paragraphs, {} visible characters, original layout required = {}",
            site.name, result.paragraphs, result.characters, result.requires_layout
        );
        assert!(result.paragraphs > 1 && result.characters > 150);
        assert_eq!(result.requires_layout, result.text.is_none());
    }
}
