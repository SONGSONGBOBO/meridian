use super::*;

fn base() -> Url {
    Url::parse("https://tv.example/sub/list.m3u?token=PRIVATE").unwrap()
}

#[test]
fn extended_m3u_handles_quoted_fields_directives_and_relative_links() {
    let text = "\u{feff}#EXTM3U x-tvg-url=\"https://guide.example/epg.xml\"\r\n\
        #EXTINF:-1 tvg-chno=13 tvg-id=\"news&amp;13\" tvg-name=\"fallback\" \
        tvg-logo='../logos/news.png' group-title=\"国内,新闻\" catchup-source=\"?s={utc}&amp;e={utcend}\",新闻,直播\r\n\
        #EXTVLCOPT:http-user-agent=SECRET\r\n\
        #KODIPROP:inputstream.adaptive.stream_headers=SECRET\r\n\
        ./live/master.m3u8?src=a,b\r\n\
        #EXTINF:0 tvg-name='第二台',\n#EXTGRP:地方\n//media.example/b\n";
    let entries = parse(text, Some(&base())).unwrap();
    assert_eq!(entries.len(), 2);
    assert_eq!(
        entries[0],
        Entry {
            name: "新闻,直播".into(),
            number: 13,
            group: "国内,新闻".into(),
            tvg_id: "news&13".into(),
            logo: "https://tv.example/logos/news.png".into(),
            url: "https://tv.example/sub/live/master.m3u8?src=a,b".into(),
            catchup: "?s={utc}&e={utcend}".into(),
            label: String::new(),
        }
    );
    assert_eq!(entries[1].name, "第二台");
    assert_eq!(entries[1].url, "https://media.example/b");
    assert_eq!(entries[1].group, "地方");
    assert!(entries[1].catchup.is_empty());
    assert!(!export(&entries, "json").unwrap().contains("SECRET"));
}

#[test]
fn m3u_inherits_catchup_only_when_enabled() {
    let entries = parse(
        "#EXTM3U catchup-source=\"?seek={start}\"\n\
         #EXTINF:-1,A\nhttps://tv.example/a\n\
         #EXTINF:0 catchup=none,B\nhttps://tv.example/b\n\
         #EXTINF:0 timeshift=2,C\nhttps://tv.example/c",
        None,
    )
    .unwrap();
    assert_eq!(entries[0].catchup, "?seek={start}");
    assert!(entries[1].catchup.is_empty());
    assert_eq!(entries[2].catchup, "?utc={utc}&lutc={lutc}");
}

#[test]
fn domestic_txt_preserves_line_order_group_changes_and_fragments() {
    let data = "央视频道，#genre#\n\
        CCTV-1,https://tv.example/one?key=a,b$高清#https://tv.example/two$备用#udp://@239.1.1.1:9999\n\
        地方,#GENRE#\n\
        \"新闻,\"\"聚焦\"\"\",https://tv.example/news#fragment\n\
        ,#genre#\n\
        体育,../sport$超清#./sport2";
    let entries = parse(data, Some(&base())).unwrap();
    assert_eq!(entries.len(), 6);
    assert_eq!(entries[0].url, "https://tv.example/one?key=a,b");
    assert_eq!(entries[0].label, "高清");
    assert_eq!(entries[1].name, "CCTV-1");
    assert_eq!(entries[1].label, "备用");
    assert_eq!(entries[2].group, "央视频道");
    assert_eq!(entries[2].url, "udp://@239.1.1.1:9999");
    assert_eq!(entries[3].group, "地方");
    assert_eq!(entries[3].name, "新闻,\"聚焦\"");
    assert_eq!(entries[3].url, "https://tv.example/news#fragment");
    assert!(entries[4].group.is_empty());
    assert_eq!(entries[4].label, "超清");
    assert_eq!(entries[5].url, "https://tv.example/sub/sport2");
    let txt = export(&entries, "txt").unwrap();
    assert!(txt.contains("CCTV-1,https://tv.example/one?key=a,b$高清"));
    assert_eq!(parse(&txt, None).unwrap(), entries);
}

#[test]
fn bracketed_txt_labels_are_not_json() {
    for input in [
        "[高清]新闻,https://tv.example/a",
        "{地区},#genre#\n新闻,https://tv.example/a",
    ] {
        let entries = parse(input, None).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(
            parse(&export(&entries, "txt").unwrap(), None).unwrap(),
            entries
        );
    }
}

#[test]
fn txt_keeps_standard_labels_visible_without_consuming_signed_dollar_suffixes() {
    let entry = Entry {
        name: "新闻".into(),
        url: "https://tv.example/a?key=signed$HD".into(),
        label: "HD".into(),
        number: 3,
        ..Entry::default()
    };
    let text = export(std::slice::from_ref(&entry), "txt").unwrap();
    assert!(text.contains("新闻,https://tv.example/a?key=signed$HD$HD\n"));
    assert_eq!(parse(&text, None).unwrap(), [entry]);
}

#[test]
fn raw_urls_are_never_split_on_query_commas_or_used_as_display_names() {
    let url = "https://tv.example/SECRET?auth=PRIVATE$a,b#v";
    let entries = parse(url, None).unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].url, url);
    assert!(!entries[0].name.contains("SECRET"));
    assert!(entries[0].label.is_empty());
    assert!(parse("../live.ts", None).is_err());
    assert_eq!(
        parse("live.m3u8", Some(&base())).unwrap()[0].url,
        "https://tv.example/sub/live.m3u8"
    );
}

#[test]
fn mixed_lists_keep_playable_urls_and_drop_header_and_file_options() {
    let data = "#EXTM3U\n#EXTINF:-1,文件\nfile:///PRIVATE\n\
                #EXTINF:-1,请求头\nhttps://tv.example/a|Cookie=PRIVATE\n\
                #EXTINF:-1,脚本\njavascript:PRIVATE\n\
                #EXTINF:-1,有效频道\nb.m3u8";
    let entries = parse(data, Some(&base())).unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].name, "有效频道");
    assert_eq!(entries[0].url, "https://tv.example/sub/b.m3u8");
    let lines = parse("剧场,one.m3u8$高清#two.ts$标清", Some(&base())).unwrap();
    assert_eq!(lines.len(), 2);
    assert_eq!(lines[1].url, "https://tv.example/sub/two.ts");
    assert!(parse(r#"{"headers":["https://tv.example/PRIVATE"]}"#, None).is_err());
}

#[test]
fn hls_master_and_media_are_one_channel_and_require_a_base() {
    for sample in [
        "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000\nhi.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=250000\nlo.m3u8",
        "#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,One\nlive-1.ts\n#EXTINF:6,Two\nlive-2.ts",
        "#EXTM3U\n#EXT-X-PART-INF:PART-TARGET=0.5\n#EXT-X-PART:DURATION=0.5,URI=\"part.ts\"",
        "#EXTM3U\n#EXTINF:3.5,\nhttps://tv.example/segment.ts",
        "#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:6.0,named segment\npart-1.ts",
    ] {
        let entries = parse(sample, Some(&base())).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].url, base().as_str());
        assert!(parse(sample, None).unwrap_err().contains("HLS"));
    }
    let channels = "#EXTM3U\n#EXTINF:-1,新闻\n#EXT-X-PLAYLIST-TYPE:VOD\na.ts\n#EXTINF:0,体育\nb.ts";
    assert_eq!(parse(channels, Some(&base())).unwrap().len(), 2);
}

#[test]
fn grouped_json_inherits_channel_fields_and_preserves_line_overrides() {
    let value = serde_json::json!({
        "groups": [{"name":"地方", "channels":[
            {"name":"卫视", "number":"8", "tvgId":"station", "logoUrl":"/icon.png",
             "lines":[{"name":"一线", "url":"a.ts", "catchup":"?from={utc}"},
                      {"name":"二线", "directUrl":"https://cdn.example/b.ts"}]},
            {"title":"新闻", "urls":["/east", "/west"]}
        ]}],
        "sources": [{"name":"订阅", "url":"https://tv.example/DO-NOT-IMPORT"}]
    });
    let entries = parse(&value.to_string(), Some(&base())).unwrap();
    assert_eq!(entries.len(), 4);
    assert_eq!(entries[0].group, "地方");
    assert_eq!(entries[0].name, "卫视");
    assert_eq!(entries[0].number, 8);
    assert_eq!(entries[0].label, "一线");
    assert_eq!(entries[0].tvg_id, "station");
    assert_eq!(entries[0].logo, "https://tv.example/icon.png");
    assert_eq!(entries[0].url, "https://tv.example/sub/a.ts");
    assert_eq!(entries[0].catchup, "?from={utc}");
    assert_eq!(entries[1].label, "二线");
    assert!(entries[1].catchup.is_empty());
    assert_eq!(entries[2].name, "新闻");
    assert_eq!(entries[3].url, "https://tv.example/west");
}

#[test]
fn common_json_list_and_map_variants() {
    for input in [
        r#"{"data":[{"name":"体育","list":[{"name":"网球","play_url":"https://tv.example/a"}]}]}"#,
        r#"{"体育":[{"name":"网球","url":"https://tv.example/a"}]}"#,
        r#"{"group":"体育","channels":[{"name":"网球","urls":{"主线":"https://tv.example/a"}}]}"#,
        r#"[{"group-title":"体育","tvg-name":"网球","url":["https://tv.example/a"]}]"#,
        r#"{"name":"收藏","groups":[{"name":"体育","channels":{"网球":"https://tv.example/a"}}]}"#,
    ] {
        let entries = parse(input, None).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "网球");
        assert_eq!(entries[0].group, "体育");
        assert_eq!(entries[0].url, "https://tv.example/a");
    }
}

#[test]
fn all_exports_round_trip_full_metadata_and_misleading_delimiters() {
    let entries = vec![
        Entry {
            name: "#EXTINF:0,\"栏目\", 'A' & B".into(),
            group: "组，\"C\" & \\ ".trim().into(),
            tvg_id: "one\" group-title=\"fake".into(),
            logo: "https://tv.example/logo?a=1&b=2".into(),
            number: 41,
            url: "https://tv.example/stream.m3u8?sig=a,b$c&x=%26".into(),
            label: "4K$主#线路".into(),
            catchup: "?time={utc}&duration={duration:60}".into(),
        },
        Entry {
            name: "普通频道".into(),
            url: "https://tv.example/2".into(),
            ..Entry::default()
        },
    ];
    for format in ["m3u", "txt", "json", "M3U8"] {
        let text = export(&entries, format).unwrap();
        assert_eq!(parse(&text, None).unwrap(), entries, "{format}");
        if format == "m3u" {
            assert!(text.contains(r#"catchup-source="?time={utc}&duration={duration:60}""#));
            assert!(text.contains(r#"tvg-logo="https://tv.example/logo?a=1&b=2""#));
        }
        if format == "json" {
            assert!(text.contains("\"tvgId\""));
            assert_eq!(serde_json::from_str::<Vec<Entry>>(&text).unwrap(), entries);
        }
    }
    assert!(export(&entries, "xml").is_err());
}

#[test]
fn untrusted_text_cannot_inject_extra_lines_or_attributes() {
    let malicious = Entry {
        name: "甲\r\n#EXTINF:0,乙\nhttps://evil.example".into(),
        group: "新闻\"\r\n,#genre#\u{2028}插入".into(),
        label: "一\u{202e}线\0\n#https://evil.example".into(),
        tvg_id: "id\" tvg-chno=\"999".into(),
        url: "https://tv.example/a".into(),
        ..Entry::default()
    };
    for format in ["m3u", "txt", "json"] {
        let text = export(std::slice::from_ref(&malicious), format).unwrap();
        let restored = parse(&text, None).unwrap();
        assert_eq!(restored.len(), 1);
        let e = &restored[0];
        assert_eq!(e.number, 0);
        assert_eq!(e.url, malicious.url);
        assert_eq!(e.tvg_id, malicious.tvg_id);
        for field in [&e.name, &e.group, &e.label] {
            assert!(!field.chars().any(unsafe_char));
        }
    }
}

#[test]
fn malformed_inputs_and_headers_fail_without_echoing_secrets() {
    for input in [
        "https://tv.example/PRIVATE|User-Agent=SECRET",
        "频道,file:///PRIVATE",
        r#"{"name":"PRIVATE","url":"https://tv.example/a\r\nAuthorization: SECRET"}"#,
        r#"[{"url":"https://tv.example/PRIVATE"}"#,
        "#EXTINF:-1 tvg-id=\"PRIVATE,错误\nhttps://tv.example/SECRET",
        "not a playlist PRIVATE",
    ] {
        let err = parse(input, None).unwrap_err();
        assert!(!err.contains("PRIVATE") && !err.contains("SECRET") && !err.contains("tv.example"));
    }
    let bad = Entry {
        url: "https://tv.example/a\n#EXTINF:1,PRIVATE".into(),
        ..Entry::default()
    };
    assert!(export(&[bad], "m3u").is_err());
}

#[test]
fn size_count_depth_and_expansion_are_bounded() {
    assert!(parse(&"x".repeat(MAX_PLAYLIST + 1), None).is_err());
    assert!(parse(&format!("https://tv.example/{}", "x".repeat(MAX_URL)), None).is_err());
    let deep = format!(
        "{}\"https://tv.example/a\"{}",
        "[".repeat(20),
        "]".repeat(20)
    );
    assert!(parse(&deep, None).is_err());
    let hidden = format!(r#"{{"url":"https://tv.example/live","other":{deep}}}"#);
    assert!(parse(&hidden, None).is_err());
    let in_name = serde_json::json!({"name":"[\"{".repeat(25), "url":"https://tv.example/live"});
    assert_eq!(
        parse(&in_name.to_string(), None).unwrap()[0].name,
        "[\"{".repeat(25)
    );
    let mut output = Entries {
        base: None,
        candidates: 0,
        remaining: 10,
        entries: vec![],
    };
    let line = Entry {
        url: "https://tv.example/a".into(),
        ..Entry::default()
    };
    assert_eq!(output.add(&line).unwrap_err(), TOO_LARGE);
    output.candidates = MAX_ENTRIES;
    output.remaining = MAX_PLAYLIST;
    assert_eq!(output.add(&line).unwrap_err(), TOO_LARGE);
}
