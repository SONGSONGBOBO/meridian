//! Small original fixtures for rule shapes seen in exported sources.
//! No external sites, third-party scripts or downloaded books are needed.
use meridian_book_source::{Definition, Entry};
use serde_json::{json, Value};

fn config() -> Value {
    json!({
        "bookSourceName":"目录测试","bookSourceUrl":"https://books.example.org",
        "searchUrl":"/list?q={{key}}",
        "ruleSearch":{"bookList":"class.grid@tag.tr!0","name":"a.1@text","bookUrl":"a.0@href","author":"td.-1@ownText"},
        "ruleToc":{"chapterList":"ol a","chapterName":"text","chapterUrl":"href"},
        "ruleContent":{"content":"#chapter@html"}
    })
}

fn search(v: &Value, html: &str) -> Vec<Entry> {
    let source = Definition::compile(v).unwrap();
    source.parse_search(&source.base, html).unwrap()
}

#[test]
fn indexes_apply_within_each_record_and_filter_placeholders() {
    let v = config();
    let result = search(
        &v,
        r#"
      <table class="grid x"><tr><th>标题</th></tr>
        <tr><td><a href="/work/1">图</a><a>第一本</a></td><td>甲<em>注释</em></td></tr>
        <tr><td><a href="https://outside.test">广告</a><a>无效</a></td></tr>
        <tr><td><a href="/work/2">图</a><a>第二本</a></td><td>乙</td></tr>
      </table>"#,
    );
    assert_eq!(result.len(), 2);
    assert_eq!(result[0].author, "甲");
    assert_eq!(result[1].title, "第二本");
    assert_eq!(result[1].url, "https://books.example.org/work/2");
}

#[test]
fn regex_only_fields_use_the_current_row() {
    let mut v = config();
    v["ruleSearch"] = json!({"bookList":"li","name":r"##<b>([^<]+)</b>##$1###","bookUrl":"a@href"});
    let hits = search(&v, "<b>站名</b><ul><li><a href='/1'><b>甲</b></a></li><li><a href='/2'><b>乙</b></a></li></ul>");
    assert_eq!(
        hits.iter().map(|s| s.title.as_str()).collect::<Vec<_>>(),
        ["甲", "乙"]
    );
}

#[test]
fn ranges_exclusion_negative_indexes_interleave_and_nested_css() {
    let mut v = config();
    let html = r#"<ul class="list compact"><li><a href="/1">甲</a></li><li><a href="/2">乙</a></li><li><a href="/3">丙</a></li><li><a href="/4">丁</a></li></ul>"#;
    for (query, expected) in [
        ("class.list compact@li[0:-1:2]@a", "甲丙"),
        ("li.2:0:2@a", "丙甲"),
        ("li!-1:0@a", "乙丙"),
        ("li[!1:2]@a", "甲丁"),
        ("li[3:1]@a", "丁丙乙"),
        ("li[0:1]@a%%li[2:3]@a", "甲丙乙丁"),
        ("@css:li:gt(0):lt(3) a", "乙丙"),
        ("@css:li:eq(1) a", "乙"),
        ("text.乙", "乙"),
        ("a:contains(丙)", "丙"),
        ("-li@a", "丁丙乙甲"),
    ] {
        v["ruleSearch"] = json!({"bookList":query,"name":"text","bookUrl":"href"});
        let titles = search(&v, html)
            .into_iter()
            .map(|e| e.title)
            .collect::<String>();
        assert_eq!(titles, expected, "{query}");
    }
    v["ruleSearch"]["bookList"] = "li[1:2:0]".into();
    assert!(Definition::compile(&v).is_err());
}

#[test]
fn json_context_handles_bare_keys_recursive_paths_and_multiple_placeholders() {
    let mut v = config();
    v["ruleSearch"] = json!({"bookList":"$.data.[*]","name":"title","bookUrl":"/{{$.group}}/read?id={{$.id}}","author":"$..writer","intro":"{{$.title}}（{{$.count}} 字）"});
    let data = r#"{"data":[{"id":"a/b","title":"小说","count":100,"group":"fiction","author":{"writer":"甲"}}]}"#;
    let hit = search(&v, data).remove(0);
    assert_eq!(hit.title, "小说");
    assert_eq!(hit.intro, "小说（100 字）");
    assert_eq!(hit.author, "甲");
    assert!(hit.url.ends_with("/fiction/read?id=a%2Fb"));
    v["ruleSearch"]["bookList"] = "$.[*]".into();
    assert_eq!(
        search(&v, r#"[{"id":"12","title":"甲","group":"g"}]"#).len(),
        1
    );
}

#[test]
fn js_shaped_string_ops_are_compiled_not_executed() {
    let mut v = config();
    let html = "<article><a href='/1'>前缀标题</a><p>甲甲乙</p></article>";
    v["ruleSearch"] = json!({"bookList":"article","name":"a@text<js>result.replace(/^前缀/,'').trim()</js>","bookUrl":"a@href","author":"p@text@js:result.replace(/甲/,'乙').slice(0,-1)","intro":"{{@@a@text##前缀}} / {{@@p@text}}"});
    let hit = search(&v, html).remove(0);
    assert_eq!(hit.title, "标题");
    assert_eq!(hit.author, "乙甲");
    assert_eq!(hit.intro, "标题 / 甲甲乙");
    for invalid in [
        "a@text@js:result.trim(); other()",
        "@js:java.ajax(result)",
        "a@text<js>while(true){}</js>",
        "a@text@js:result.replace(/甲/g, run())",
        "a@text@js:result.replace(/甲/g,'乙');eval('x')",
    ] {
        v["ruleSearch"]["name"] = invalid.into();
        assert!(Definition::compile(&v).is_err(), "{invalid}");
    }
}

#[test]
fn property_regex_and_first_match_extract_only_captured_text() {
    let mut v = config();
    v["ruleSearch"] = json!({"bookList":"article","name":"[data-field~=name|title]@content","bookUrl":"a@href","author":r"p@text##作者：(\S+)##$1###"});
    let rows = search(
        &v,
        r#"<article><b data-field="novel:name" content="示例"></b><a href="/one"></a><p>备注 作者：甲 译者：乙</p></article>"#,
    );
    assert_eq!(rows[0].author, "甲");
    assert_eq!(rows[0].title, "示例");
}

#[test]
fn options_are_data_and_origins_are_checked() {
    let mut v = config();
    v["searchUrl"]="/s,  {method:'POST', charset:'gbk', body:'q={{key}}&p={{page}}',headers:{'X-Requested-With':'XMLHttpRequest',},}".into();
    v["header"] = "{Referer:'{{baseUrl}}'}".into();
    assert!(Definition::compile(&v).is_ok());
    for s in [
        "/s,{method:'POST',body:run()}",
        "/s, {headers:{Cookie:'bad'}}",
        "/s,{webView:true}",
        "<https://bad.example/s,/s>",
        "{{cookie.removeCookie(other)}}/s",
    ] {
        v["searchUrl"] = s.into();
        assert!(Definition::compile(&v).is_err(), "{s}");
    }
}
