use super::{catalog, sources::Config, xml};
use serde_json::json;

fn sample() -> Config {
    serde_json::from_value(
        json!({"kind":"cms","url":"https://site.example.org/api.php/provide/vod/","name":"测试"}),
    )
    .unwrap()
}
#[test]
fn json_identity_duration_and_limited_metadata() {
    let j = json!({"list":[{"title":"城市印记","year":2026,"edITION":"other","category":"纪录片",
    "summary":"<b>介绍</b> 一行", "episodes":[
       {"number":"2","title":"第二","duration":110.5,"lines":["https://site.example.org/two.mp4","https://site.example.org/two.mp4",{"label":"主线","url":"https://other.example.org/two.m3u8"}]},
       {"number":5,"url":"../test.m3u8?a=1"}]}]});
    let mut f = catalog::read(&j.to_string(), false).unwrap().rows.remove(0);
    assert!(f.matches("城 市"));
    assert!(f.matches("纪录"));
    assert_eq!(f.length(), 5);
    assert_eq!(f.total, None);
    assert_eq!(f.summary, "介绍 一行");
    assert_eq!(f.episodes[&2].duration, Some(110.5));
    let mut alternate = f.clone();
    f.filter(&sample());
    assert_eq!(f.episodes[&2].lines.len(), 1);
    let mut c = sample();
    c.hosts.push("other.example.org".into());
    alternate.filter(&c);
    assert_eq!(alternate.episodes[&2].lines.len(), 2);
    assert!(!f.compatible(&alternate));
    assert!(!f.summary().to_string().contains("https://"));
}
#[test]
fn cms_failure_is_not_a_valid_empty_result() {
    for raw in [
        r#"{"code":0,"list":[],"msg":"https://private.example.org/key"}"#,
        r#"{"code":"403","list":[]}"#,
        r#"{"success":false,"list":[]}"#,
    ] {
        let e = catalog::read(raw, true).err().unwrap();
        assert!(!e.to_string().contains("private.example.org"));
    }
    for raw in [
        r#"{"code":1,"list":[]}"#,
        r#"{"code":"200","list":[]}"#,
        r#"{"list":[]}"#,
    ] {
        assert!(catalog::read(raw, true).unwrap().rows.is_empty());
    }
    assert!(catalog::read(r#"{"title":"短片","code":"local","url":"a.mp4"}"#, false).is_ok());
}
#[test]
fn xml_and_json_line_groups_keep_number_labels() {
    let xml = r#"<?xml version="1.0"?><rss version="5.1"><list pagecount="15" recordcount="420"><video>
      <name>A &amp; B</name><year>2026</year><note>全4集</note>
      <dl><dd flag="main"><![CDATA[第1集$/1.mp4#第3集$/3.mp4]]></dd><dd flag="backup">EP03$/alt.m3u8?token=private&amp;a=1#第4集$/4.mp4</dd></dl>
      </video></list></rss>"#;
    let data = xml::parse(xml, true).unwrap();
    assert_eq!((data.pages, data.declared), (Some(15), Some(420)));
    let f = &data.rows[0];
    assert_eq!(f.name, "A & B");
    assert_eq!(f.total, Some(4));
    assert_eq!(f.episodes[&3].lines[1].name, "backup");
    assert_eq!(f.episodes[&3].lines[1].url, "/alt.m3u8?token=private&a=1");
    assert_eq!(f.episodes.len(), 3);
    let other=catalog::read(r#"{"vod_name":"A & B","vod_remarks":"4集全","vod_year":"2026","vod_play_from":"main,backup","vod_play_url":"01$/1.mp4$$$EP03$/3.m3u8"}"#,false).unwrap();
    assert!(other.rows[0].compatible(f));
    assert_eq!(other.rows[0].episodes[&3].lines[0].name, "backup");
    let incomplete = catalog::read(
        r#"{"vod_name":"A & B","vod_remarks":"更新至4集","vod_play_url":"第1集$/1.mp4"}"#,
        false,
    )
    .unwrap();
    assert_eq!(incomplete.rows[0].total, None)
}
#[test]
fn xml_rejects_unexpected_entities_and_malformed_structure() {
    for doc in [
        "<!DOCTYPE rss [<!ENTITY x 'text'>]><rss><list/></rss>",
        "<rss><list><video><name>&custom;</name></video></list></rss>",
        "<rss><list></rss>",
        "<html><list/></html>",
        "<rss/>",
        "<list/><list/>",
    ] {
        assert!(xml::parse(doc, true).is_err(), "{doc}")
    }
}
#[test]
fn plain_vod_inputs_and_bounds() {
    let list=catalog::read("#EXTM3U\n#EXTINF:-1,花朵\nhttps://demo.example.org/x.mp4?a=1&b=2\n#EXTINF:-1,短片\nhttps://demo.example.org/s.m3u8",false).unwrap();
    assert_eq!(list.rows.len(), 2);
    assert_eq!(list.rows[1].name, "短片");
    assert_eq!(
        list.rows[1].episodes[&1].lines[0].format,
        catalog::Format::Hls
    );
    let text = catalog::read(
        "第1集$https://demo.example.org/a.mp4\n第3集$https://demo.example.org/c.m3u8",
        false,
    )
    .unwrap();
    assert_eq!(text.rows[0].length(), 3);
    assert!(!text.rows[0].episodes.contains_key(&2));
    for raw in [
        r#"{"title":"x","episodes":[{"number":1,"url":"/clip.mp4"},{"number":1,"url":"/another.mp4"}]}"#,
        r#"{"title":"x","total":2,"episodes":[{"number":3,"url":"/clip.mp4"}]}"#,
        r#"{"title":"x","total":2001,"episodes":[]}"#,
        r#"{"sites":[{"api":"csp_Test"}]}"#,
        "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nx.ts",
    ] {
        assert!(catalog::read(raw, false).is_err(), "{raw}")
    }
}
