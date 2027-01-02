use meridian_book_source::{inspect, portable};
use serde_json::{json, Value};

fn source() -> Value {
    serde_json::from_str(include_str!("../examples/wikisource.json")).unwrap()
}

#[test]
fn legacy_declarative_fields_are_normalized_before_transfer_only() {
    let raw = json!({
        "bookSourceName":"示例书城", "bookSourceUrl":"https://books.example.org",
        "enabled":true, "header":{}, "loginUrl":"", "loginUi":null, "jsLib":"",
        "enabledCookieJar":false, "meridian":{"private":false},
        "searchUrl":"/search?key={{encodeURIComponent(key)}}&page={{page}}",
        "ruleSearch":"{bookList:'li',name:'a@text',bookUrl:'a@href'}",
        "ruleBookInfo":null, "ruleExplore":"",
        "exploreUrl":"[{\"title\":\"今日推荐\",\"url\":\"/new\"}]"
    });
    assert!(inspect(&raw).issue.is_none());
    assert!(portable::validate(&raw).is_err());
    let mut projected = portable::project(raw.clone()).unwrap();
    let summary = portable::validate(&projected).unwrap();
    assert!(summary.searchable && summary.capabilities.paged);
    assert_eq!(summary.capabilities.channels, 1);
    assert!(projected["exploreUrl"].is_array() && projected["ruleSearch"].is_object());
    for key in [
        "header",
        "enabled",
        "enabledCookieJar",
        "loginUrl",
        "loginUi",
        "jsLib",
    ] {
        assert!(projected.get(key).is_none());
    }
    projected["ruleBookInfo"] = json!({"name":"h1@text"});
    let (_, stored) = portable::prepare(Some(&raw), projected.clone()).unwrap();
    assert_eq!(portable::project(stored).unwrap(), projected);
}

#[test]
fn public_examples_keep_declarative_rules_but_not_local_sign_in_links() {
    for raw in [
        include_str!("../examples/aozora.json"),
        include_str!("../examples/rust-book-zh.json"),
        include_str!("../examples/openlibrary.json"),
        include_str!("../examples/wikisource.json"),
        include_str!("../examples/qimao.json"),
        include_str!("../examples/fanqie.json"),
    ] {
        let local: Value = serde_json::from_str(raw).unwrap();
        let projected = portable::project(local.clone()).unwrap();
        assert!(projected.get("loginUrl").is_none());
        assert_eq!(projected["ruleToc"], local["ruleToc"]);
        let public = portable::validate(&projected).unwrap();
        let local_caps = inspect(&local).capabilities;
        assert_eq!(public.capabilities.channels, local_caps.channels);
        assert!(!public.capabilities.private && public.capabilities.login_url.is_none());
        let mut edited = projected;
        edited["bookSourceName"] = json!("编辑后的名称");
        let (updated, merged) = portable::prepare(Some(&local), edited).unwrap();
        assert_eq!(merged["loginUrl"], local["loginUrl"]);
        assert_eq!(updated.capabilities.login_url, local_caps.login_url);
    }
    let mut private: Value = serde_json::from_str(include_str!("../examples/chun18.json")).unwrap();
    assert!(portable::project(private.clone()).is_err());
    private["meridian"]
        .as_object_mut()
        .unwrap()
        .remove("private");
    assert!(portable::validate(&private).is_err());
}

#[test]
fn block_hidden_fields_secret_markers_and_unsafe_requests_even_when_ignored_locally() {
    for patch in [
        json!({"meridian":{"private":true}}),
        json!({"meridian":{"download":true}}),
        json!({"meridian":{"channels":[{"title":"列表","url":"/","rule":{"jsLib":"private"}}]}}),
        json!({"meridian":{"searchPage":"https://elsewhere.example.com"}}),
        json!({"enabledCookieJar":true}),
        json!({"loginUrl":"/login"}),
        json!({"header":{"User-Agent":"private"}}),
        json!({"extra":{"key":"private"}}),
        json!({"bookSourceName":"https://books.example.org"}),
        json!({"bookSourceGroup":"token private"}),
        json!({"bookUrlPattern":"^http://192.168.0.1/.*$"}),
        json!({"bookSourceUrl":"https://u:p@host.example.com"}),
        json!({"bookSourceUrl":"http://192.168.0.1/"}),
        json!({"bookSourceUrl":"https://printer.lan"}),
        json!({"bookSourceUrl":"https://host.example.com#private"}),
        json!({"bookSourceUrl":"https://host.example.com?api_key=private"}),
        json!({"searchUrl":"//other.example.com/?q={{key}}"}),
        json!({"searchUrl":"/search?q={{key}}&%74oken=private"}),
        json!({"searchUrl":"/search?q={{key}}&sig=private"}),
        json!({"searchUrl":"/search?q={{key}}, {method:'POST',body:'secret=private'}"}),
        json!({"searchUrl":"/search?q={{key}}, {headers:{Cookie:'private'}}"}),
        json!({"searchUrl":"{{cookie.removeCookie(source.key)}}/search?q={{key}}"}),
        json!({"searchUrl":"<a,b,//localhost>"}),
        json!({"exploreUrl":"书单::https://other.example.org/"}),
        json!({"ruleExplore":{"coverUrl":"a@src@js:result.trim()"}}),
        json!({"ruleBookInfo":{"unused":"private"}}),
        json!({"ruleBookInfo":{"tocUrl":"/read?key=private"}}),
        json!({"ruleBookInfo":{"coverUrl":"img@src||//other.example.org/img"}}),
        json!({"ruleBookInfo":{"coverUrl":"img@src||%2F%2Fother.example.org/img"}}),
        json!({"ruleContent":{"content":"<js>private</js>"}}),
        json!({"ruleSearch":{"name":"text","bookList":"li","bookUrl":"https://127.0.0.1/"}}),
        json!({"ruleToc":{"chapterName":"text","chapterList":"a","chapterUrl":"href","isVip":"@js:result.trim()"}}),
    ] {
        let mut raw = source();
        raw.as_object_mut()
            .unwrap()
            .extend(patch.as_object().unwrap().clone());
        for error in [
            portable::validate(&raw).unwrap_err(),
            portable::project(raw).unwrap_err(),
        ] {
            assert!(!error.contains("private"), "{patch}");
        }
    }
}

#[test]
fn local_options_are_never_imported_and_existing_restrictions_cannot_be_relaxed() {
    let mut local = source();
    local["enabled"] = json!(true);
    local["enabledCookieJar"] = json!(false);
    local["bookSourceComment"] = json!("personal note");
    local["meridian"] = json!({"download":false,"aggregate":false});
    local["ruleContent"]["loginRequired"] = json!(".login@text");
    local["ruleBookInfo"] = json!(local["ruleBookInfo"].to_string());
    assert!(portable::validate(&local).is_err());
    let public = portable::project(local.clone()).unwrap();
    portable::validate(&public).unwrap();
    assert!(public.get("enabled").is_none() && public.get("enabledCookieJar").is_none());
    assert!(public.get("bookSourceComment").is_none());
    assert_eq!(
        portable::prepare(Some(&local), public.clone()).unwrap().1,
        local
    );
    for (parent, key) in [
        ("meridian", "download"),
        ("meridian", "aggregate"),
        ("ruleToc", "locked"),
        ("ruleContent", "loginRequired"),
    ] {
        let mut edited = public.clone();
        edited[parent].as_object_mut().unwrap().remove(key);
        assert!(portable::prepare(Some(&local), edited).is_err());
    }
    let mut scoped = public.clone();
    scoped["ruleToc"]["chapterList"] = json!("a");
    assert!(portable::prepare(Some(&local), scoped).is_err());
    let mut changed = public;
    changed["bookSourceUrl"] = json!("https://other.example.org");
    assert!(portable::prepare(Some(&local), changed).is_err());
}
