use super::text::{encode_terms, normalize_title};
use super::*;
use crate::{
    modules::books::{
        online::{tests::sample, Detail, Link},
        Position,
    },
    CoreConfig,
};
use meridian_book_source::{Channel, Section};
use serde_json::{json, Value};
use std::time::{Duration, Instant};

async fn setup(tmp: &tempfile::TempDir) -> AppService {
    let mut config = CoreConfig::new(tmp.path().join("share"), tmp.path().join("data"));
    config.discover_tools = false;
    AppService::new(config).await.unwrap()
}

fn rule_at(address: &str, name: &str, group: &str) -> Value {
    let mut rule = sample();
    rule["bookSourceName"] = json!(name);
    rule["bookSourceGroup"] = json!(group);
    rule["bookSourceUrl"] = json!(address);
    rule
}

async fn import_enabled(svc: &AppService, rule: &Value) -> (String, i64) {
    let report = svc
        .import_sources(serde_json::to_vec(rule).unwrap(), true)
        .await
        .unwrap();
    assert_eq!(report.saved, 1);
    let address = rule["bookSourceUrl"].as_str().unwrap();
    let rows = svc.book_sources(true).await.unwrap();
    let row = rows
        .into_iter()
        .find(|row| row.summary.address.as_str() == address)
        .unwrap();
    svc.switch_source(&row.id, true, row.revision)
        .await
        .unwrap();
    (row.id, row.revision)
}

fn book(url: &str, title: &str, author: &str) -> Entry {
    Entry {
        start_url: Some("https://zh.wikisource.org/start?secret=1".into()),
        title: title.into(),
        author: author.into(),
        intro: "简介不应入库".into(),
        latest: format!("{title}·最新章节"),
        cover: "https://zh.wikisource.org/cover?token=secret".into(),
        category: "玄幻".into(),
        words: "12345".into(),
        score: "9.1".into(),
        url: url.into(),
    }
}

fn section(id: usize, title: &str, books: Vec<Entry>) -> Section {
    Section {
        channel: Channel {
            id,
            title: title.into(),
            kind: "rank".into(),
            paged: true,
            external: Some("https://zh.wikisource.org/channel?token=bad".into()),
        },
        books,
        issue: None,
    }
}

fn catalog_query(text: &str) -> CatalogQuery {
    CatalogQuery {
        q: text.into(),
        source_id: None,
        group: None,
        mode: None,
        offset: None,
        limit: None,
    }
}

async fn titles(svc: &AppService, query: CatalogQuery) -> Vec<String> {
    svc.search_book_catalog(query)
        .await
        .unwrap()
        .items
        .into_iter()
        .map(|item| item.hit.title)
        .collect()
}

async fn catalog_counts(svc: &AppService) -> (i64, i64, i64, i64, i64) {
    let entries = sqlx::query_scalar(
        "SELECT count(*) FROM book_catalog_entries WHERE root_id=(SELECT id FROM active_root)",
    )
    .fetch_one(svc.pool())
    .await
    .unwrap();
    let channels = sqlx::query_scalar(
        "SELECT count(*) FROM book_source_channels WHERE root_id=(SELECT id FROM active_root)",
    )
    .fetch_one(svc.pool())
    .await
    .unwrap();
    let associations = sqlx::query_scalar(
        "SELECT count(*) FROM book_channel_entries WHERE root_id=(SELECT id FROM active_root)",
    )
    .fetch_one(svc.pool())
    .await
    .unwrap();
    let states = sqlx::query_scalar(
        "SELECT count(*) FROM book_crawl_state WHERE root_id=(SELECT id FROM active_root)",
    )
    .fetch_one(svc.pool())
    .await
    .unwrap();
    let fts = sqlx::query_scalar(
        "SELECT count(*) FROM book_catalog_fts WHERE root_id=(SELECT id FROM active_root)",
    )
    .fetch_one(svc.pool())
    .await
    .unwrap();
    (entries, channels, associations, states, fts)
}

async fn fts_audit(svc: &AppService) -> i64 {
    sqlx::query_scalar::<_, String>(
        "SELECT value FROM schema_meta WHERE key='test_catalog_fts_updates'",
    )
    .fetch_one(svc.pool())
    .await
    .unwrap()
    .parse::<i64>()
    .unwrap()
}

#[tokio::test]
async fn catalog_search_modes_chinese_ascii_punctuation_and_sanitization() {
    let tmp = tempfile::tempdir().unwrap();
    let svc = setup(&tmp).await;
    let (source_id, revision) = import_enabled(
        &svc,
        &rule_at("https://zh.wikisource.org", "测试站", "公版文学"),
    )
    .await;
    let valid = vec![
        book("https://zh.wikisource.org/wiki/三体", "三体", "刘慈欣"),
        book(
            "https://zh.wikisource.org/wiki/三体死神永生",
            "三体：死神永生",
            "刘慈欣",
        ),
        book(
            "https://zh.wikisource.org/wiki/Dune",
            "Dune",
            "Frank Herbert",
        ),
        book(
            "https://zh.wikisource.org/wiki/Percent",
            "100% 纯爱",
            "测试作者",
        ),
        book("https://zh.wikisource.org/wiki/A_B", "A_B", "Tester"),
    ];
    let mut entries = valid.clone();
    entries.extend([
        book("https://evil.example.org/book/1", "跨站", "甲"),
        book("http://zh.wikisource.org/wiki/http", "明文", "甲"),
        book("https://zh.wikisource.org/wiki/q?id=secret", "参数", "甲"),
        book("https://zh.wikisource.org/wiki/a#frag", "片段", "甲"),
        book(
            "https://user:pass@zh.wikisource.org/wiki/auth",
            "凭据",
            "甲",
        ),
        book("https://zh.wikisource.org:8443/wiki/port", "端口", "甲"),
        book("https://book.localhost/wiki/x", "本地", "甲"),
        book("https://127.0.0.1/wiki/x", "地址", "甲"),
    ]);
    svc.record_catalog_feed(
        &source_id,
        revision,
        0,
        1,
        1_000,
        &Feed {
            sections: vec![section(0, "榜单", entries)],
        },
    )
    .await
    .unwrap();

    let (stored, channels, associations, states, fts) = catalog_counts(&svc).await;
    assert_eq!(
        (stored, channels, associations, states, fts),
        (5, 1, 5, 1, 5)
    );

    let mut found = svc
        .search_book_catalog(catalog_query("三体："))
        .await
        .unwrap();
    let item = found.items.remove(0);
    assert_eq!(item.source_id, source_id);
    assert_eq!(item.revision, revision);
    assert_eq!(item.channel_id, 0);
    assert_eq!(item.channel_title, "榜单");
    assert_eq!(item.seen_at, 1_000);
    assert_eq!(item.hit.intro, "");
    assert_eq!(item.hit.cover, "");
    assert!(item.hit.start_url.is_none());
    assert_eq!(item.hit.latest, "三体：死神永生·最新章节");
    assert_eq!(item.hit.category, "玄幻");
    assert_eq!(item.hit.words, "12345");
    assert_eq!(item.hit.score, "9.1");
    assert!(item.hit.url.starts_with("https://zh.wikisource.org/wiki/"));
    assert!(!item.hit.url.contains('?'));
    assert!(!item.hit.url.contains('#'));

    assert_eq!(titles(&svc, catalog_query("三")).await.len(), 2);
    assert_eq!(titles(&svc, catalog_query("体：")).await.len(), 1);
    assert_eq!(titles(&svc, catalog_query("%")).await, ["100% 纯爱"]);
    assert_eq!(titles(&svc, catalog_query("_")).await, ["A_B"]);
    assert!(titles(&svc, catalog_query("*")).await.is_empty());
    assert!(titles(&svc, catalog_query("\"")).await.is_empty());
    assert_eq!(titles(&svc, catalog_query("dune")).await, ["Dune"]);
    assert_eq!(titles(&svc, catalog_query("UNE")).await, ["Dune"]);
    assert_eq!(titles(&svc, catalog_query("herbert")).await, ["Dune"]);

    let mut title_only = catalog_query("三体");
    title_only.mode = Some(CatalogMode::Title);
    assert_eq!(titles(&svc, title_only).await, ["三体"]);
    let mut title_exact = catalog_query("三体：死神永生");
    title_exact.mode = Some(CatalogMode::Title);
    assert_eq!(titles(&svc, title_exact).await, ["三体：死神永生"]);
    let mut title_partial = catalog_query("死神");
    title_partial.mode = Some(CatalogMode::Title);
    assert!(titles(&svc, title_partial).await.is_empty());

    let mut author = catalog_query("慈欣");
    author.mode = Some(CatalogMode::Author);
    let mut author_titles = titles(&svc, author).await;
    author_titles.sort();
    assert_eq!(author_titles, ["三体", "三体：死神永生"]);

    for invalid in ["", "   "] {
        assert!(svc
            .search_book_catalog(catalog_query(invalid))
            .await
            .is_err());
    }
    assert!(svc
        .search_book_catalog(catalog_query(&"长".repeat(129)))
        .await
        .is_err());
    let mut zero_limit = catalog_query("三体");
    zero_limit.limit = Some(0);
    assert!(svc.search_book_catalog(zero_limit).await.is_err());
    let mut too_many = catalog_query("三体");
    too_many.limit = Some(61);
    assert!(svc.search_book_catalog(too_many).await.is_err());
    let mut bad_source = catalog_query("三体");
    bad_source.source_id = Some(" ".into());
    assert!(svc.search_book_catalog(bad_source).await.is_err());
    let mut bad_group = catalog_query("三体");
    bad_group.group = Some(String::new());
    assert!(svc.search_book_catalog(bad_group).await.is_err());

    let parsed: CatalogQuery = serde_json::from_value(json!({
        "q": "三体",
        "sourceId": null,
        "group": null,
        "mode": "all",
        "offset": 0,
        "limit": 30
    }))
    .unwrap();
    assert_eq!(parsed.mode, Some(CatalogMode::All));
    assert!(serde_json::from_value::<CatalogQuery>(json!({
        "q": "三体",
        "unknown": true
    }))
    .is_err());
    assert!(serde_json::from_value::<CatalogQuery>(json!({
        "q": "三体",
        "mode": "bad"
    }))
    .is_err());

    let status = svc.book_catalog_status().await.unwrap();
    assert_eq!(status.sources.len(), 1);
    assert_eq!(status.sources[0].source_id, source_id);
    assert_eq!(status.sources[0].revision, revision);
    assert_eq!(status.sources[0].books, 5);
    assert_eq!(status.sources[0].channels, 1);
    assert_eq!(status.sources[0].updated_at, 1_000);

    let bad_rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM book_catalog_entries WHERE url LIKE '%secret%' OR url LIKE '%token%' OR url LIKE '%user%' OR url LIKE '%?%' OR url LIKE '%#%' OR title IN ('跨站','明文','参数','片段','凭据','端口','本地','地址')",
    )
    .fetch_one(svc.pool())
    .await
    .unwrap();
    assert_eq!(bad_rows, 0);
}

#[tokio::test]
async fn catalog_filters_groups_sources_paginates_stably_and_excludes_private() {
    let tmp = tempfile::tempdir().unwrap();
    let svc = setup(&tmp).await;
    let (first_id, first_rev) = import_enabled(
        &svc,
        &rule_at("https://a.example.org", "甲站", "玄幻, 科幻；历史\n其他"),
    )
    .await;
    let (second_id, second_rev) = import_enabled(
        &svc,
        &rule_at("https://b.example.org", "乙站", "科幻；悬疑"),
    )
    .await;
    let (third_id, third_rev) =
        import_enabled(&svc, &rule_at("https://c.example.org", "丙站", "历史")).await;
    let mut hidden_rule = rule_at("https://d.example.org", "私密站", "科幻");
    hidden_rule["meridian"] = json!({"private": true});
    let (hidden_id, hidden_rev) = import_enabled(&svc, &hidden_rule).await;
    assert!(svc
        .record_catalog_feed(
            &hidden_id,
            hidden_rev,
            0,
            1,
            50,
            &Feed {
                sections: vec![section(
                    0,
                    "榜单",
                    vec![book("https://d.example.org/book/1", "私密书", "甲")],
                )],
            },
        )
        .await
        .is_err());

    let first_books = (1..=5)
        .map(|n| {
            book(
                &format!("https://a.example.org/book/{n}"),
                &format!("共同 甲{n}"),
                "共同作者",
            )
        })
        .collect();
    let second_books = (1..=3)
        .map(|n| {
            book(
                &format!("https://b.example.org/book/{n}"),
                &format!("共同 乙{n}"),
                "共同作者",
            )
        })
        .collect();
    let third_books = (1..=2)
        .map(|n| {
            book(
                &format!("https://c.example.org/book/{n}"),
                &format!("共同 丙{n}"),
                "共同作者",
            )
        })
        .collect();
    for (id, revision, at, books) in [
        (&first_id, first_rev, 100, first_books),
        (&second_id, second_rev, 200, second_books),
        (&third_id, third_rev, 300, third_books),
    ] {
        svc.record_catalog_feed(
            id,
            revision,
            0,
            1,
            at,
            &Feed {
                sections: vec![section(0, "推荐", books)],
            },
        )
        .await
        .unwrap();
    }

    let page = svc
        .search_book_catalog(catalog_query("共同"))
        .await
        .unwrap();
    let ordered = page
        .items
        .iter()
        .map(|item| item.hit.title.as_str())
        .collect::<Vec<_>>();
    assert_eq!(
        ordered,
        [
            "共同 丙1",
            "共同 丙2",
            "共同 乙1",
            "共同 乙2",
            "共同 乙3",
            "共同 甲1",
            "共同 甲2",
            "共同 甲3",
            "共同 甲4",
            "共同 甲5"
        ]
    );

    let mut grouped = catalog_query("共同");
    grouped.group = Some("科幻".into());
    assert_eq!(titles(&svc, grouped.clone()).await.len(), 8);
    grouped.group = Some(" 玄幻 ".into());
    assert_eq!(titles(&svc, grouped.clone()).await.len(), 5);
    grouped.group = Some("悬疑".into());
    assert_eq!(titles(&svc, grouped.clone()).await.len(), 3);
    grouped.group = Some("历史".into());
    assert_eq!(titles(&svc, grouped.clone()).await.len(), 7);
    grouped.group = Some("科".into());
    assert!(titles(&svc, grouped.clone()).await.is_empty());

    let mut by_source = catalog_query("共同");
    by_source.source_id = Some(second_id.clone());
    assert_eq!(titles(&svc, by_source.clone()).await.len(), 3);
    by_source.group = Some("历史".into());
    assert!(titles(&svc, by_source.clone()).await.is_empty());
    by_source.source_id = Some(hidden_id.clone());
    by_source.group = None;
    assert!(titles(&svc, by_source.clone()).await.is_empty());
    by_source.source_id = Some("missing".into());
    assert!(titles(&svc, by_source).await.is_empty());

    let mut all = Vec::new();
    let mut offset = 0;
    loop {
        let mut page_query = catalog_query("共同");
        page_query.limit = Some(3);
        page_query.offset = Some(offset);
        let page = svc.search_book_catalog(page_query).await.unwrap();
        let count = page.items.len();
        for item in page.items {
            assert!(all
                .iter()
                .all(|(_, url): &(String, String)| url != &item.hit.url));
            all.push((item.source_id, item.hit.url));
        }
        if !page.has_more {
            break;
        }
        assert_eq!(count, 3);
        offset += 3;
    }
    assert_eq!(all.len(), 10);
    let mut repeated = catalog_query("共同");
    repeated.limit = Some(60);
    let first_run = svc
        .search_book_catalog(repeated.clone())
        .await
        .unwrap()
        .items
        .into_iter()
        .map(|item| (item.source_id, item.hit.url))
        .collect::<Vec<_>>();
    let second_run = svc
        .search_book_catalog(repeated)
        .await
        .unwrap()
        .items
        .into_iter()
        .map(|item| (item.source_id, item.hit.url))
        .collect::<Vec<_>>();
    assert_eq!(first_run, second_run);
    assert_eq!(first_run, all);
    let mut end = catalog_query("共同");
    end.offset = Some(100);
    let page = svc.search_book_catalog(end).await.unwrap();
    assert!(page.items.is_empty() && !page.has_more);
}

#[tokio::test]
async fn catalog_visibility_rechecks_clear_on_disable_revision_private_aggregate_issue_and_delete()
{
    let tmp = tempfile::tempdir().unwrap();
    let svc = setup(&tmp).await;
    let mut rule = rule_at("https://zh.wikisource.org", "规则一", "文学");
    let (source_id, revision) = import_enabled(&svc, &rule).await;
    let feed = Feed {
        sections: vec![section(
            0,
            "推荐",
            vec![
                book("https://zh.wikisource.org/wiki/甲", "甲书", "甲"),
                book("https://zh.wikisource.org/wiki/乙", "乙书", "乙"),
            ],
        )],
    };
    svc.record_catalog_feed(&source_id, revision, 0, 1, 100, &feed)
        .await
        .unwrap();
    assert_eq!(catalog_counts(&svc).await, (2, 1, 2, 1, 2));
    assert_eq!(svc.book_catalog_status().await.unwrap().sources.len(), 1);

    svc.switch_source(&source_id, false, revision)
        .await
        .unwrap();
    assert_eq!(catalog_counts(&svc).await, (0, 0, 0, 0, 0));
    assert!(svc
        .search_book_catalog(catalog_query("甲"))
        .await
        .unwrap()
        .items
        .is_empty());
    assert!(svc.book_catalog_status().await.unwrap().sources.is_empty());
    assert!(svc
        .record_catalog_feed(&source_id, revision, 0, 1, 100, &feed)
        .await
        .is_err());
    assert_eq!(catalog_counts(&svc).await, (0, 0, 0, 0, 0));
    svc.switch_source(&source_id, true, revision).await.unwrap();
    svc.record_catalog_feed(&source_id, revision, 0, 1, 100, &feed)
        .await
        .unwrap();
    assert_eq!(catalog_counts(&svc).await.0, 2);

    rule["bookSourceName"] = json!("规则一改");
    let report = svc
        .import_sources(serde_json::to_vec(&rule).unwrap(), true)
        .await
        .unwrap();
    assert_eq!(report.saved, 1);
    assert_eq!(catalog_counts(&svc).await, (0, 0, 0, 0, 0));
    assert!(svc
        .record_catalog_feed(&source_id, revision, 0, 1, 150, &feed)
        .await
        .is_err());
    assert_eq!(catalog_counts(&svc).await.0, 0);
    svc.switch_source(&source_id, true, revision + 1)
        .await
        .unwrap();
    svc.record_catalog_feed(&source_id, revision + 1, 0, 1, 200, &feed)
        .await
        .unwrap();
    assert_eq!(catalog_counts(&svc).await.0, 2);
    assert!(svc
        .record_catalog_feed(&source_id, revision, 0, 1, 250, &feed)
        .await
        .is_err());
    assert_eq!(catalog_counts(&svc).await.0, 2);
    assert_eq!(
        svc.search_book_catalog(catalog_query("甲"))
            .await
            .unwrap()
            .items[0]
            .revision,
        revision + 1
    );

    sqlx::query(
        "UPDATE book_source_profiles SET private=1, features=json_set(features,'$.private',json('true')) WHERE source_id=?",
    )
    .bind(&source_id)
    .execute(svc.pool())
    .await
    .unwrap();
    assert_eq!(catalog_counts(&svc).await, (0, 0, 0, 0, 0));
    assert!(svc
        .record_catalog_feed(&source_id, revision + 1, 0, 1, 300, &feed)
        .await
        .is_err());
    sqlx::query(
        "UPDATE book_source_profiles SET private=0, features=json_set(features,'$.private',json('false')) WHERE source_id=?",
    )
    .bind(&source_id)
    .execute(svc.pool())
    .await
    .unwrap();
    svc.record_catalog_feed(&source_id, revision + 1, 0, 1, 300, &feed)
        .await
        .unwrap();
    assert_eq!(catalog_counts(&svc).await.0, 2);

    sqlx::query(
        "UPDATE book_source_profiles SET features=json_set(features,'$.aggregate',json('false')) WHERE source_id=?",
    )
    .bind(&source_id)
    .execute(svc.pool())
    .await
    .unwrap();
    assert_eq!(catalog_counts(&svc).await.0, 2);
    svc.record_catalog_feed(&source_id, revision + 1, 0, 1, 350, &feed)
        .await
        .unwrap();
    assert_eq!(catalog_counts(&svc).await.0, 2);
    assert_eq!(svc.book_catalog_status().await.unwrap().sources.len(), 1);

    let original_raw: String = sqlx::query_scalar("SELECT raw_json FROM book_sources WHERE id=?")
        .bind(&source_id)
        .fetch_one(svc.pool())
        .await
        .unwrap();
    sqlx::query(
        "UPDATE book_sources SET raw_json=json_set(raw_json,'$.meridian.aggregate',json('false')) WHERE id=?",
    )
    .bind(&source_id)
    .execute(svc.pool())
    .await
    .unwrap();
    assert_eq!(catalog_counts(&svc).await, (0, 0, 0, 0, 0));
    assert!(svc
        .search_book_catalog(catalog_query("甲"))
        .await
        .unwrap()
        .items
        .is_empty());
    assert!(svc.book_catalog_status().await.unwrap().sources.is_empty());
    assert!(svc
        .record_catalog_feed(&source_id, revision + 1, 0, 1, 360, &feed)
        .await
        .is_err());
    sqlx::query("UPDATE book_sources SET raw_json=? WHERE id=?")
        .bind(&original_raw)
        .bind(&source_id)
        .execute(svc.pool())
        .await
        .unwrap();
    svc.record_catalog_feed(&source_id, revision + 1, 0, 1, 360, &feed)
        .await
        .unwrap();
    assert_eq!(catalog_counts(&svc).await.0, 2);

    sqlx::query(
        "UPDATE book_sources SET raw_json=json_set(raw_json,'$.enabledCookieJar',json('true')) WHERE id=?",
    )
    .bind(&source_id)
    .execute(svc.pool())
    .await
    .unwrap();
    assert_eq!(catalog_counts(&svc).await, (0, 0, 0, 0, 0));
    assert!(svc
        .record_catalog_feed(&source_id, revision + 1, 0, 1, 370, &feed)
        .await
        .is_err());
    sqlx::query("UPDATE book_sources SET raw_json=? WHERE id=?")
        .bind(&original_raw)
        .bind(&source_id)
        .execute(svc.pool())
        .await
        .unwrap();
    svc.record_catalog_feed(&source_id, revision + 1, 0, 1, 370, &feed)
        .await
        .unwrap();
    assert_eq!(catalog_counts(&svc).await.0, 2);

    sqlx::query("UPDATE book_sources SET issue='规则错误' WHERE id=?")
        .bind(&source_id)
        .execute(svc.pool())
        .await
        .unwrap();
    assert_eq!(catalog_counts(&svc).await, (0, 0, 0, 0, 0));
    assert!(svc
        .record_catalog_feed(&source_id, revision + 1, 0, 1, 400, &feed)
        .await
        .is_err());
    sqlx::query("UPDATE book_sources SET issue=NULL WHERE id=?")
        .bind(&source_id)
        .execute(svc.pool())
        .await
        .unwrap();
    svc.record_catalog_feed(&source_id, revision + 1, 0, 1, 400, &feed)
        .await
        .unwrap();
    assert_eq!(catalog_counts(&svc).await.0, 2);

    sqlx::query("UPDATE book_source_profiles SET revision=revision+1 WHERE source_id=?")
        .bind(&source_id)
        .execute(svc.pool())
        .await
        .unwrap();
    assert_eq!(catalog_counts(&svc).await, (0, 0, 0, 0, 0));
    assert!(svc
        .record_catalog_feed(&source_id, revision + 1, 0, 1, 500, &feed)
        .await
        .is_err());
    sqlx::query("UPDATE book_source_profiles SET revision=? WHERE source_id=?")
        .bind(revision + 1)
        .bind(&source_id)
        .execute(svc.pool())
        .await
        .unwrap();
    svc.record_catalog_feed(&source_id, revision + 1, 0, 1, 500, &feed)
        .await
        .unwrap();
    assert_eq!(catalog_counts(&svc).await.0, 2);

    let mut aggregate_off = rule_at("https://other.example.org", "聚合关闭站", "文学");
    aggregate_off["meridian"] = json!({"aggregate": false});
    let (aggregate_id, aggregate_rev) = import_enabled(&svc, &aggregate_off).await;
    assert!(svc
        .record_catalog_feed(
            &aggregate_id,
            aggregate_rev,
            0,
            1,
            600,
            &Feed {
                sections: vec![section(
                    0,
                    "推荐",
                    vec![book("https://other.example.org/book/1", "不应收录", "甲")],
                )],
            },
        )
        .await
        .is_err());
    assert_eq!(catalog_counts(&svc).await.0, 2);

    svc.remove_source(&source_id).await.unwrap();
    assert_eq!(catalog_counts(&svc).await, (0, 0, 0, 0, 0));
    assert!(svc.book_catalog_status().await.unwrap().sources.is_empty());
}

#[tokio::test]
async fn catalog_keeps_newest_metadata_and_skips_unchanged_fts_rebuilds() {
    let tmp = tempfile::tempdir().unwrap();
    let svc = setup(&tmp).await;
    let (source_id, revision) = import_enabled(
        &svc,
        &rule_at("https://zh.wikisource.org", "测试站", "文学"),
    )
    .await;
    sqlx::query(
        "INSERT OR REPLACE INTO schema_meta(key,value) VALUES('test_catalog_fts_updates','0')",
    )
    .execute(svc.pool())
    .await
    .unwrap();
    sqlx::query("CREATE TRIGGER test_catalog_fts_updates AFTER UPDATE OF title_terms,author_terms ON book_catalog_entries BEGIN UPDATE schema_meta SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT) WHERE key='test_catalog_fts_updates'; END")
        .execute(svc.pool())
        .await
        .unwrap();
    let first_feed = Feed {
        sections: vec![section(
            0,
            "渠道零",
            vec![
                book("https://zh.wikisource.org/wiki/a", "初版书名", "新作者"),
                book("https://zh.wikisource.org/wiki/b", "乙书", "乙作者"),
            ],
        )],
    };
    svc.record_catalog_feed(&source_id, revision, 0, 1, 2_000, &first_feed)
        .await
        .unwrap();
    assert_eq!(fts_audit(&svc).await, 0);

    let delayed_channel = Feed {
        sections: vec![section(
            1,
            "旧渠道",
            vec![book("https://zh.wikisource.org/wiki/a", "旧书名", "旧作者")],
        )],
    };
    svc.record_catalog_feed(&source_id, revision, 1, 1, 1_500, &delayed_channel)
        .await
        .unwrap();
    let mut found = svc
        .search_book_catalog(catalog_query("初版书名"))
        .await
        .unwrap();
    let hit = found.items.remove(0);
    assert_eq!(hit.hit.author, "新作者");
    assert_eq!(hit.channel_id, 0);
    assert_eq!(hit.channel_title, "渠道零");
    assert_eq!(hit.seen_at, 2_000);
    assert!(titles(&svc, catalog_query("旧书名")).await.is_empty());
    assert_eq!(fts_audit(&svc).await, 0);

    let older_same_page = Feed {
        sections: vec![section(
            0,
            "渠道零",
            vec![book(
                "https://zh.wikisource.org/wiki/a",
                "更旧书名",
                "旧作者",
            )],
        )],
    };
    let error = svc
        .record_catalog_feed(&source_id, revision, 0, 1, 1_000, &older_same_page)
        .await
        .unwrap_err();
    assert!(matches!(error, crate::CoreError::Conflict(_)));
    assert_eq!(titles(&svc, catalog_query("初版书名")).await, ["初版书名"]);
    let rankings: Vec<String> = sqlx::query_scalar(
        "SELECT url FROM book_channel_entries WHERE source_id=? AND channel_id=0 AND page=1 ORDER BY position",
    )
    .bind(&source_id)
    .fetch_all(svc.pool())
    .await
    .unwrap();
    assert_eq!(rankings.len(), 2);
    assert_eq!(fts_audit(&svc).await, 0);

    svc.record_catalog_feed(&source_id, revision, 0, 1, 2_500, &first_feed)
        .await
        .unwrap();
    assert_eq!(fts_audit(&svc).await, 0);
    let (seen_at, metadata_at): (i64, i64) = sqlx::query_as(
        "SELECT seen_at,metadata_at FROM book_catalog_entries WHERE source_id=? AND url LIKE '%/a'",
    )
    .bind(&source_id)
    .fetch_one(svc.pool())
    .await
    .unwrap();
    assert_eq!((seen_at, metadata_at), (2_500, 2_500));
    svc.record_catalog_feed(&source_id, revision, 0, 1, 2_500, &first_feed)
        .await
        .unwrap();
    svc.record_catalog_feed(&source_id, revision, 0, 1, 3_000, &first_feed)
        .await
        .unwrap();
    assert_eq!(fts_audit(&svc).await, 0);
    assert_eq!(catalog_counts(&svc).await.0, 2);

    let mut sparse_entry = book("https://zh.wikisource.org/wiki/a", "初版书名", "");
    sparse_entry.latest.clear();
    sparse_entry.category.clear();
    sparse_entry.words.clear();
    sparse_entry.score.clear();
    let sparse = Feed {
        sections: vec![section(0, "渠道零", vec![sparse_entry])],
    };
    svc.record_catalog_feed(&source_id, revision, 0, 1, 3_200, &sparse)
        .await
        .unwrap();
    let (author, latest, category, words, score): (String, String, String, String, String) =
        sqlx::query_as(
            "SELECT author,latest,category,words,score FROM book_catalog_entries WHERE source_id=? AND url LIKE '%/a'",
        )
        .bind(&source_id)
        .fetch_one(svc.pool())
        .await
        .unwrap();
    assert_eq!(
        (
            author.as_str(),
            latest.as_str(),
            category.as_str(),
            words.as_str(),
            score.as_str()
        ),
        ("新作者", "初版书名·最新章节", "玄幻", "12345", "9.1")
    );
    assert_eq!(fts_audit(&svc).await, 0);

    let renamed = Feed {
        sections: vec![section(
            0,
            "渠道零",
            vec![
                book("https://zh.wikisource.org/wiki/a", "最新书名", "新作者"),
                book("https://zh.wikisource.org/wiki/b", "乙书", "乙作者"),
            ],
        )],
    };
    svc.record_catalog_feed(&source_id, revision, 0, 1, 4_000, &renamed)
        .await
        .unwrap();
    assert_eq!(fts_audit(&svc).await, 1);
    assert_eq!(titles(&svc, catalog_query("最新书名")).await, ["最新书名"]);
    assert!(titles(&svc, catalog_query("初版书名")).await.is_empty());
    let delayed_again = Feed {
        sections: vec![section(
            1,
            "旧渠道",
            vec![book(
                "https://zh.wikisource.org/wiki/a",
                "过时书名",
                "旧作者",
            )],
        )],
    };
    svc.record_catalog_feed(&source_id, revision, 1, 1, 3_500, &delayed_again)
        .await
        .unwrap();
    let mut found = svc
        .search_book_catalog(catalog_query("最新书名"))
        .await
        .unwrap();
    let hit = found.items.remove(0);
    assert_eq!(hit.hit.title, "最新书名");
    assert_eq!(hit.hit.author, "新作者");
    assert_eq!(hit.channel_id, 0);
    assert_eq!(hit.seen_at, 4_000);
    assert_eq!(fts_audit(&svc).await, 1);

    let replaced = Feed {
        sections: vec![section(
            0,
            "渠道零",
            vec![book("https://zh.wikisource.org/wiki/b", "乙书", "乙作者")],
        )],
    };
    svc.record_catalog_feed(&source_id, revision, 0, 1, 5_000, &replaced)
        .await
        .unwrap();
    assert_eq!(catalog_counts(&svc).await.0, 2);
    let retained = svc
        .search_book_catalog(catalog_query("最新书名"))
        .await
        .unwrap()
        .items;
    assert_eq!(retained.len(), 1);
    assert_eq!(retained[0].channel_id, 0);
    assert_eq!(retained[0].channel_title, "渠道零");
    let rank: Vec<String> = sqlx::query_scalar(
        "SELECT url FROM book_channel_entries WHERE source_id=? AND channel_id=0 AND page=1 ORDER BY position",
    )
    .bind(&source_id)
    .fetch_all(svc.pool())
    .await
    .unwrap();
    assert_eq!(rank, ["https://zh.wikisource.org/wiki/b"]);

    let broken = Feed {
        sections: vec![
            Section {
                channel: Channel {
                    id: 0,
                    title: "渠道零".into(),
                    kind: "rank".into(),
                    paged: true,
                    external: None,
                },
                books: vec![],
                issue: Some("页面结构变化".into()),
            },
            section(0, "渠道零", vec![]),
        ],
    };
    let error = svc
        .record_catalog_feed(&source_id, revision, 0, 1, 6_000, &broken)
        .await
        .unwrap_err();
    assert!(matches!(
        error,
        crate::CoreError::BadRequest(ref message) if message.contains("无可收录的公开书目")
    ));
    assert_eq!(catalog_counts(&svc).await.0, 2);
    let state_after_broken: i64 = sqlx::query_scalar(
        "SELECT fetched_at FROM book_crawl_state WHERE source_id=? AND feed_key=0 AND page=1",
    )
    .bind(&source_id)
    .fetch_one(svc.pool())
    .await
    .unwrap();
    assert_eq!(state_after_broken, 5_000);
    let rank_after: Vec<String> = sqlx::query_scalar(
        "SELECT url FROM book_channel_entries WHERE source_id=? AND channel_id=0 AND page=1 ORDER BY position",
    )
    .bind(&source_id)
    .fetch_all(svc.pool())
    .await
    .unwrap();
    assert_eq!(rank_after, ["https://zh.wikisource.org/wiki/b"]);
    let channel_title: String = sqlx::query_scalar(
        "SELECT title FROM book_source_channels WHERE source_id=? AND channel_id=0",
    )
    .bind(&source_id)
    .fetch_one(svc.pool())
    .await
    .unwrap();
    assert_eq!(channel_title, "渠道零");

    let invalid_only = Feed {
        sections: vec![section(
            0,
            "渠道零",
            vec![
                book("https://evil.example.org/wiki/x", "跨站书", "甲"),
                book(
                    "https://zh.wikisource.org/wiki/q?token=secret",
                    "带参书",
                    "乙",
                ),
            ],
        )],
    };
    let error = svc
        .record_catalog_feed(&source_id, revision, 0, 2, 7_000, &invalid_only)
        .await
        .unwrap_err();
    assert!(matches!(
        error,
        crate::CoreError::BadRequest(ref message) if message.contains("无可收录的公开书目")
    ));
    assert_eq!(catalog_counts(&svc).await.0, 2);
    let page_two_state: Option<i64> = sqlx::query_scalar(
        "SELECT fetched_at FROM book_crawl_state WHERE source_id=? AND feed_key=0 AND page=2",
    )
    .bind(&source_id)
    .fetch_optional(svc.pool())
    .await
    .unwrap();
    assert_eq!(page_two_state, None);
    let empty_feed = Feed { sections: vec![] };
    assert!(svc
        .record_catalog_feed(&source_id, revision, 0, 3, 8_000, &empty_feed)
        .await
        .is_err());
    assert_eq!(catalog_counts(&svc).await.0, 2);
}

#[tokio::test]
async fn catalog_clear_preserves_shelf_and_workspace_isolation() {
    let tmp = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(tmp.path().join("share_a")).unwrap();
    std::fs::create_dir_all(tmp.path().join("share_b")).unwrap();
    let mut config_first = CoreConfig::new(tmp.path().join("share_a"), tmp.path().join("data"));
    config_first.discover_tools = false;
    let first = AppService::new(config_first).await.unwrap();
    let mut config_second = CoreConfig::new(tmp.path().join("share_b"), tmp.path().join("data"));
    config_second.discover_tools = false;
    let second = AppService::new(config_second).await.unwrap();
    let rule = rule_at("https://zh.wikisource.org", "共享数据库站", "文学");
    let (first_id, first_rev) = import_enabled(&first, &rule).await;
    let (second_id, second_rev) = import_enabled(&second, &rule).await;
    assert_ne!(first_id, second_id);

    first
        .record_catalog_feed(
            &first_id,
            first_rev,
            0,
            1,
            100,
            &Feed {
                sections: vec![section(
                    0,
                    "推荐",
                    vec![book("https://zh.wikisource.org/wiki/甲书", "甲书", "甲")],
                )],
            },
        )
        .await
        .unwrap();
    second
        .record_catalog_feed(
            &second_id,
            second_rev,
            0,
            1,
            100,
            &Feed {
                sections: vec![section(
                    0,
                    "推荐",
                    vec![book("https://zh.wikisource.org/wiki/乙书", "乙书", "乙")],
                )],
            },
        )
        .await
        .unwrap();
    assert_eq!(titles(&first, catalog_query("书")).await, ["甲书"]);
    assert_eq!(titles(&second, catalog_query("书")).await, ["乙书"]);
    assert_eq!(
        first.book_catalog_status().await.unwrap().sources[0].source_id,
        first_id
    );
    assert_eq!(
        second.book_catalog_status().await.unwrap().sources[0].source_id,
        second_id
    );
    assert_eq!(first.clear_book_catalog(Some(&second_id)).await.unwrap(), 0);
    assert_eq!(titles(&second, catalog_query("书")).await, ["乙书"]);
    assert_eq!(second.clear_book_catalog(None).await.unwrap(), 1);
    assert_eq!(titles(&first, catalog_query("书")).await, ["甲书"]);
    let global_fts: i64 = sqlx::query_scalar("SELECT count(*) FROM book_catalog_fts")
        .fetch_one(first.pool())
        .await
        .unwrap();
    assert_eq!(global_fts, 1);
    let first_watermarks: i64 =
        sqlx::query_scalar(
            "SELECT count(*) FROM book_catalog_clear_watermark WHERE root_id=(SELECT id FROM active_root)",
        )
            .fetch_one(first.pool())
            .await
            .unwrap();
    let second_watermarks: i64 =
        sqlx::query_scalar(
            "SELECT count(*) FROM book_catalog_clear_watermark WHERE root_id=(SELECT id FROM active_root)",
        )
            .fetch_one(second.pool())
            .await
            .unwrap();
    assert_eq!(first_watermarks, 0);
    assert_eq!(second_watermarks, 1);

    let detail = Detail {
        catalog_hint: None,
        more: None,
        book: book(
            "https://zh.wikisource.org/wiki/shelf",
            "书架作品",
            "书架作者",
        ),
        files: vec![],
        chapters: vec![Link {
            title: "第一章".into(),
            locked: false,
            url: "https://zh.wikisource.org/chapter/1".into(),
        }],
    };
    let shelf = first
        .store_online(&first_id, first_rev, &detail, None)
        .await
        .unwrap();
    sqlx::query("INSERT INTO book_chapter_cache(book_id,ordinal,body,saved,fetched_at) VALUES(?,0,'保存正文',1,?)")
        .bind(&shelf.id)
        .bind(1_000_i64)
        .execute(first.pool())
        .await
        .unwrap();
    first
        .save_position(
            &shelf.id,
            Position {
                section: 0,
                sections: 1,
                fraction: 0.42,
            },
        )
        .await
        .unwrap();
    sqlx::query("INSERT INTO book_marks(book_id,section,fraction,label,created_at) VALUES(?,0,0.42,'标记',?)")
        .bind(&shelf.id)
        .bind(1_000_i64)
        .execute(first.pool())
        .await
        .unwrap();
    sqlx::query("INSERT INTO book_follows(book_id,due_at,last_error,additions) VALUES(?,?,NULL,0)")
        .bind(&shelf.id)
        .bind(2_000_i64)
        .execute(first.pool())
        .await
        .unwrap();
    let before = sqlx::query("SELECT b.title,b.section,b.fraction,o.url,o.cached,o.saved FROM books b JOIN online_books o ON o.book_id=b.id WHERE b.id=?")
        .bind(&shelf.id)
        .fetch_one(first.pool())
        .await
        .unwrap();
    assert_eq!(before.get::<String, _>("title"), "书架作品");
    assert_eq!(before.get::<f64, _>("fraction"), 0.42);
    assert_eq!(
        before.get::<String, _>("url"),
        "https://zh.wikisource.org/wiki/shelf"
    );
    let marks_before: i64 = sqlx::query_scalar("SELECT count(*) FROM book_marks WHERE book_id=?")
        .bind(&shelf.id)
        .fetch_one(first.pool())
        .await
        .unwrap();
    let follows_before: i64 =
        sqlx::query_scalar("SELECT count(*) FROM book_follows WHERE book_id=?")
            .bind(&shelf.id)
            .fetch_one(first.pool())
            .await
            .unwrap();
    let cache_before: String =
        sqlx::query_scalar("SELECT body FROM book_chapter_cache WHERE book_id=? AND ordinal=0")
            .bind(&shelf.id)
            .fetch_one(first.pool())
            .await
            .unwrap();

    let removed = first.clear_book_catalog(Some(&first_id)).await.unwrap();
    assert_eq!(removed, 1);
    assert_eq!(catalog_counts(&first).await, (0, 0, 0, 0, 0));
    let after = sqlx::query("SELECT b.title,b.section,b.fraction,o.url,o.cached,o.saved FROM books b JOIN online_books o ON o.book_id=b.id WHERE b.id=?")
        .bind(&shelf.id)
        .fetch_one(first.pool())
        .await
        .unwrap();
    assert_eq!(
        after.get::<String, _>("title"),
        before.get::<String, _>("title")
    );
    assert_eq!(after.get::<i64, _>("section"), 0);
    assert_eq!(after.get::<f64, _>("fraction"), 0.42);
    assert_eq!(
        after.get::<String, _>("url"),
        before.get::<String, _>("url")
    );
    assert_eq!(after.get::<i64, _>("cached"), 1);
    assert_eq!(after.get::<i64, _>("saved"), 1);
    let marks_after: i64 = sqlx::query_scalar("SELECT count(*) FROM book_marks WHERE book_id=?")
        .bind(&shelf.id)
        .fetch_one(first.pool())
        .await
        .unwrap();
    let follows_after: i64 =
        sqlx::query_scalar("SELECT count(*) FROM book_follows WHERE book_id=?")
            .bind(&shelf.id)
            .fetch_one(first.pool())
            .await
            .unwrap();
    let cache_after: String =
        sqlx::query_scalar("SELECT body FROM book_chapter_cache WHERE book_id=? AND ordinal=0")
            .bind(&shelf.id)
            .fetch_one(first.pool())
            .await
            .unwrap();
    assert_eq!(marks_after, marks_before);
    assert_eq!(follows_after, follows_before);
    assert_eq!(cache_after, cache_before);
}

#[tokio::test]
async fn catalog_large_sample_cap_timing_and_explain_uses_inverted_index() {
    let tmp = tempfile::tempdir().unwrap();
    let svc = setup(&tmp).await;
    let (source_id, revision) = import_enabled(
        &svc,
        &rule_at("https://zh.wikisource.org", "大样本站", "文学"),
    )
    .await;
    let started = Instant::now();
    let mut inserted = 0usize;
    for page in 1..=42u32 {
        let books = (0..120)
            .map(|index| {
                let number = inserted + index;
                book(
                    &format!("https://zh.wikisource.org/wiki/Book_{number}"),
                    &format!("测试书目{number}"),
                    "测试作者",
                )
            })
            .collect::<Vec<_>>();
        inserted += books.len();
        svc.record_catalog_feed(
            &source_id,
            revision,
            0,
            page,
            1_000 + page as i64,
            &Feed {
                sections: vec![section(0, "榜单", books)],
            },
        )
        .await
        .unwrap();
    }
    let write_elapsed = started.elapsed();
    let (stored, channels, associations, states, fts) = catalog_counts(&svc).await;
    assert_eq!(stored, 5_000);
    assert_eq!(channels, 1);
    assert_eq!(associations, 5_000);
    assert_eq!(states, 42);
    assert_eq!(fts, 5_000);

    let search_started = Instant::now();
    let page = svc
        .search_book_catalog(CatalogQuery {
            q: "测试书目".into(),
            source_id: None,
            group: None,
            mode: None,
            offset: None,
            limit: Some(60),
        })
        .await
        .unwrap();
    let search_elapsed = search_started.elapsed();
    assert_eq!(page.items.len(), 60);
    assert!(page.has_more);
    assert!(titles(&svc, catalog_query("测试书目5039"))
        .await
        .iter()
        .any(|title| title == "测试书目5039"));
    assert!(titles(&svc, catalog_query("测试书目0")).await.is_empty());
    eprintln!(
        "catalog large sample: wrote {inserted} books in {:?}, full-text query in {:?}",
        write_elapsed, search_elapsed
    );
    assert!(write_elapsed < Duration::from_secs(30));
    assert!(search_elapsed < Duration::from_secs(3));

    let parsed = parse_query(catalog_query("测试书目")).unwrap();
    let allowed_json = serde_json::to_string(&[source_id.as_str()]).unwrap();
    let plan_rows = sqlx::query(
        "EXPLAIN QUERY PLAN SELECT e.id FROM book_catalog_fts CROSS JOIN book_catalog_entries e ON e.id=book_catalog_fts.rowid CROSS JOIN book_sources s ON s.id=e.source_id AND s.root_id=e.root_id AND s.revision=e.revision AND s.enabled=1 AND s.issue IS NULL CROSS JOIN book_source_profiles p ON p.source_id=s.id AND p.revision=s.revision WHERE book_catalog_fts MATCH ? AND e.root_id=(SELECT id FROM active_root) AND e.source_id IN (SELECT value FROM json_each(?)) AND instr(e.title_norm,?)>0 ORDER BY e.seen_at DESC LIMIT 30",
    )
    .bind(&parsed.fts)
    .bind(&allowed_json)
    .bind(&parsed.q_title)
    .fetch_all(svc.pool())
    .await
    .unwrap();
    let plan = plan_rows
        .iter()
        .map(|row| row.get::<String, _>("detail"))
        .collect::<Vec<_>>();
    eprintln!("catalog explain: {}", plan.join(" | "));
    assert!(plan
        .first()
        .is_some_and(|line| line.contains("book_catalog_fts") && line.contains("VIRTUAL TABLE")));
    assert!(plan
        .iter()
        .any(|line| line.contains("book_catalog_fts") && line.contains("VIRTUAL TABLE")));
    assert!(plan
        .iter()
        .any(|line| line.contains("SEARCH e USING INTEGER PRIMARY KEY")));
    assert!(plan.iter().any(|line| line.contains("json_each")));
    assert!(!plan
        .iter()
        .any(|line| line.contains("SCAN book_catalog_entries") || line.starts_with("SCAN e")));
    assert!(!plan
        .iter()
        .any(|line| line.contains("SCAN s ") || line.contains("SCAN p ")));
    let fk_rows = sqlx::query("EXPLAIN QUERY PLAN DELETE FROM book_catalog_entries WHERE id=-1")
        .fetch_all(svc.pool())
        .await
        .unwrap();
    let fk_plan = fk_rows
        .iter()
        .map(|row| row.get::<String, _>("detail"))
        .collect::<Vec<_>>();
    eprintln!("catalog delete fk explain: {}", fk_plan.join(" | "));
    assert!(fk_plan
        .iter()
        .any(|line| line.contains("book_channel_entries_fk")));

    let clear_started = Instant::now();
    assert_eq!(
        svc.clear_book_catalog(Some(&source_id)).await.unwrap(),
        5_000
    );
    let clear_elapsed = clear_started.elapsed();
    assert_eq!(catalog_counts(&svc).await, (0, 0, 0, 0, 0));
    eprintln!("catalog clear 5000 books: {:?}", clear_elapsed);
    assert!(clear_elapsed < Duration::from_secs(2));
}

#[tokio::test]
async fn catalog_workspace_cap_prunes_oldest_and_keeps_fts_consistent() {
    let tmp = tempfile::tempdir().unwrap();
    let svc = setup(&tmp).await;
    let mut source_ids = Vec::new();
    for index in 0..7 {
        let (id, _) = import_enabled(
            &svc,
            &rule_at(
                &format!("https://s{index}.example.org"),
                &format!("容量站{index}"),
                "容量",
            ),
        )
        .await;
        source_ids.push(id);
    }
    let root: String = sqlx::query_scalar("SELECT id FROM active_root")
        .fetch_one(svc.pool())
        .await
        .unwrap();
    let seed_started = Instant::now();
    for (index, source_id) in source_ids.iter().take(6).enumerate() {
        let base_time = (index as i64) * 5_000;
        sqlx::query(
            "WITH digits(d) AS (SELECT 0 UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6 UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL SELECT 9), nums(n) AS (SELECT a.d+b.d*10+c.d*100+d.d*1000+e.d*10000 FROM digits a,digits b,digits c,digits d,digits e) INSERT INTO book_catalog_entries(root_id,source_id,revision,url,title,author,latest,category,words,score,title_norm,author_norm,title_terms,author_terms,channel_id,channel_title,seen_at,metadata_at,channel_at) SELECT ?,?,1,'https://cap.example.org/book/'||n,'容量书'||n,'','','','','','容量书'||n,'','u000072','',0,'容量',?+n+1,?+n+1,?+n+1 FROM nums WHERE n<5000",
        )
        .bind(&root)
        .bind(source_id)
        .bind(base_time)
        .bind(base_time)
        .bind(base_time)
        .execute(svc.pool())
        .await
        .unwrap();
    }
    let seed_elapsed = seed_started.elapsed();
    let total: i64 = sqlx::query_scalar("SELECT count(*) FROM book_catalog_entries")
        .fetch_one(svc.pool())
        .await
        .unwrap();
    assert_eq!(total, 30_000);
    let new_books = (0..5)
        .map(|index| {
            book(
                &format!("https://s6.example.org/book/{index}"),
                &format!("新容量书{index}"),
                "容量作者",
            )
        })
        .collect::<Vec<_>>();
    svc.record_catalog_feed(
        &source_ids[6],
        1,
        0,
        1,
        1_000_000,
        &Feed {
            sections: vec![section(0, "容量", new_books)],
        },
    )
    .await
    .unwrap();
    let total_after: i64 = sqlx::query_scalar("SELECT count(*) FROM book_catalog_entries")
        .fetch_one(svc.pool())
        .await
        .unwrap();
    assert_eq!(total_after, 30_000);
    let newest: i64 =
        sqlx::query_scalar("SELECT count(*) FROM book_catalog_entries WHERE source_id=?")
            .bind(&source_ids[6])
            .fetch_one(svc.pool())
            .await
            .unwrap();
    assert_eq!(newest, 5);
    let oldest: i64 =
        sqlx::query_scalar("SELECT count(*) FROM book_catalog_entries WHERE source_id=?")
            .bind(&source_ids[0])
            .fetch_one(svc.pool())
            .await
            .unwrap();
    assert_eq!(oldest, 4_995);
    let fts_count: i64 = sqlx::query_scalar("SELECT count(*) FROM book_catalog_fts")
        .fetch_one(svc.pool())
        .await
        .unwrap();
    let dangling: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM book_catalog_fts WHERE NOT EXISTS (SELECT 1 FROM book_catalog_entries e WHERE e.id=book_catalog_fts.rowid)",
    )
    .fetch_one(svc.pool())
    .await
    .unwrap();
    assert_eq!(fts_count, 30_000);
    assert_eq!(dangling, 0);
    eprintln!(
        "catalog cap sample: seeded 30000 books in {:?}, new record pruned to 30000",
        seed_elapsed
    );
}

#[tokio::test]
async fn catalog_normalizes_brackets_fullwidth_wildcards_author_prefix_and_long_query() {
    let tmp = tempfile::tempdir().unwrap();
    let svc = setup(&tmp).await;
    let (source_id, revision) = import_enabled(
        &svc,
        &rule_at("https://zh.wikisource.org", "归一化站", "文学"),
    )
    .await;
    let long_title = "长".repeat(128);
    svc.record_catalog_feed(
        &source_id,
        revision,
        0,
        1,
        100,
        &Feed {
            sections: vec![section(
                0,
                "推荐",
                vec![
                    book(
                        "https://zh.wikisource.org/wiki/three",
                        "《三体》",
                        "作者：刘慈欣",
                    ),
                    book(
                        "https://zh.wikisource.org/wiki/dune",
                        "「Dune」",
                        "弗兰克·赫伯特",
                    ),
                    book(
                        "https://zh.wikisource.org/wiki/percent",
                        "１００％ 纯爱",
                        "测试作者",
                    ),
                    book("https://zh.wikisource.org/wiki/symbols", "A_B*C", "Tester"),
                    book("https://zh.wikisource.org/wiki/long", &long_title, "长作者"),
                ],
            )],
        },
    )
    .await
    .unwrap();

    let mut exact = catalog_query("三体");
    exact.mode = Some(CatalogMode::Title);
    assert_eq!(titles(&svc, exact).await, ["《三体》"]);
    let mut bracketed = catalog_query("《三体》");
    bracketed.mode = Some(CatalogMode::Title);
    assert_eq!(titles(&svc, bracketed).await, ["《三体》"]);
    assert_eq!(titles(&svc, catalog_query("三体")).await, ["《三体》"]);

    let mut author = catalog_query("刘慈欣");
    author.mode = Some(CatalogMode::Author);
    assert_eq!(titles(&svc, author).await, ["《三体》"]);
    let mut prefixed_author = catalog_query("作者：刘慈欣");
    prefixed_author.mode = Some(CatalogMode::Author);
    assert_eq!(titles(&svc, prefixed_author).await, ["《三体》"]);
    let mut found = svc
        .search_book_catalog(catalog_query("刘慈欣"))
        .await
        .unwrap();
    let found = found.items.remove(0);
    assert_eq!(found.hit.author, "作者：刘慈欣");

    assert_eq!(titles(&svc, catalog_query("dune")).await, ["「Dune」"]);
    assert_eq!(titles(&svc, catalog_query("ＤＵＮＥ")).await, ["「Dune」"]);
    assert_eq!(titles(&svc, catalog_query("100%")).await, ["１００％ 纯爱"]);
    assert_eq!(titles(&svc, catalog_query("％")).await, ["１００％ 纯爱"]);
    assert_eq!(titles(&svc, catalog_query("%")).await, ["１００％ 纯爱"]);
    assert_eq!(titles(&svc, catalog_query("_")).await, ["A_B*C"]);
    assert_eq!(titles(&svc, catalog_query("*")).await, ["A_B*C"]);
    assert_eq!(titles(&svc, catalog_query("A_B*")).await, ["A_B*C"]);
    assert_eq!(titles(&svc, catalog_query(&long_title)).await, [long_title]);
    let expanded = "ﬃ".repeat(128);
    assert!(titles(&svc, catalog_query(&expanded)).await.is_empty());
    let mut empty_author = catalog_query("作者：");
    empty_author.mode = Some(CatalogMode::Author);
    assert!(titles(&svc, empty_author).await.is_empty());
}

#[tokio::test]
async fn catalog_orders_by_relevance_priority_and_time() {
    let tmp = tempfile::tempdir().unwrap();
    let svc = setup(&tmp).await;
    let (first_id, first_rev) =
        import_enabled(&svc, &rule_at("https://a.example.org", "甲站", "文学")).await;
    let (second_id, second_rev) =
        import_enabled(&svc, &rule_at("https://b.example.org", "乙站", "文学")).await;
    svc.prioritize_source(&second_id, second_rev, 50)
        .await
        .unwrap();
    let first_entries = [
        ("https://a.example.org/book/1", "三", "甲", 900),
        ("https://a.example.org/book/2", "三体", "甲", 100),
        ("https://a.example.org/book/3", "三边", "甲", 300),
        ("https://a.example.org/book/4", "一二三", "甲", 800),
        ("https://a.example.org/book/5", "无关", "三", 700),
        ("https://a.example.org/book/6", "其他", "作者三", 600),
    ];
    for (page, entry) in first_entries.iter().enumerate() {
        let (url, title, author, at) = *entry;
        svc.record_catalog_feed(
            &first_id,
            first_rev,
            0,
            page as u32 + 1,
            at,
            &Feed {
                sections: vec![section(0, "推荐", vec![book(url, title, author)])],
            },
        )
        .await
        .unwrap();
    }
    svc.record_catalog_feed(
        &second_id,
        second_rev,
        0,
        1,
        500,
        &Feed {
            sections: vec![section(
                0,
                "推荐",
                vec![book("https://b.example.org/book/1", "三体续", "乙")],
            )],
        },
    )
    .await
    .unwrap();
    assert_eq!(
        titles(&svc, catalog_query("三")).await,
        ["三", "三体续", "三边", "三体", "一二三", "无关", "其他"]
    );
    assert_eq!(
        titles(&svc, catalog_query("三体")).await,
        ["三体", "三体续"]
    );
}

#[tokio::test]
async fn catalog_clear_watermark_rejects_inflight_old_pages() {
    let tmp = tempfile::tempdir().unwrap();
    let svc = setup(&tmp).await;
    let (source_id, revision) = import_enabled(
        &svc,
        &rule_at("https://zh.wikisource.org", "清理站", "文学"),
    )
    .await;
    let feed = Feed {
        sections: vec![section(
            0,
            "推荐",
            vec![book(
                "https://zh.wikisource.org/wiki/water",
                "水位书",
                "作者",
            )],
        )],
    };
    svc.record_catalog_feed(&source_id, revision, 0, 1, 1_000, &feed)
        .await
        .unwrap();
    assert_eq!(svc.clear_book_catalog(Some(&source_id)).await.unwrap(), 1);
    let cleared: i64 = sqlx::query_scalar(
        "SELECT cleared_at FROM book_catalog_clear_watermark WHERE root_id=(SELECT id FROM active_root) AND source_id=?",
    )
    .bind(&source_id)
    .fetch_one(svc.pool())
    .await
    .unwrap();
    assert!(cleared >= 1_000);
    for at in [cleared - 1, cleared] {
        let error = svc
            .record_catalog_feed(&source_id, revision, 0, 1, at, &feed)
            .await
            .unwrap_err();
        assert!(matches!(error, crate::CoreError::Conflict(_)));
        assert_eq!(catalog_counts(&svc).await, (0, 0, 0, 0, 0));
    }
    svc.record_catalog_feed(&source_id, revision, 0, 1, cleared + 1, &feed)
        .await
        .unwrap();
    assert_eq!(catalog_counts(&svc).await.0, 1);
    assert_eq!(svc.clear_book_catalog(None).await.unwrap(), 1);
    let cleared_all: i64 = sqlx::query_scalar(
        "SELECT cleared_at FROM book_catalog_clear_watermark WHERE root_id=(SELECT id FROM active_root) AND source_id=?",
    )
    .bind(&source_id)
    .fetch_one(svc.pool())
    .await
    .unwrap();
    assert!(cleared_all >= cleared);
    let error = svc
        .record_catalog_feed(&source_id, revision, 0, 1, cleared_all, &feed)
        .await
        .unwrap_err();
    assert!(matches!(error, crate::CoreError::Conflict(_)));
    assert_eq!(catalog_counts(&svc).await, (0, 0, 0, 0, 0));
    svc.record_catalog_feed(&source_id, revision, 0, 1, cleared_all + 1, &feed)
        .await
        .unwrap();
    assert_eq!(catalog_counts(&svc).await.0, 1);
    svc.remove_source(&source_id).await.unwrap();
    let remaining: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM book_catalog_clear_watermark WHERE root_id=(SELECT id FROM active_root) AND source_id=?",
    )
    .bind(&source_id)
    .fetch_one(svc.pool())
    .await
    .unwrap();
    assert_eq!(remaining, 0);
}

#[tokio::test]
async fn catalog_bounds_channel_associations_and_crawl_state() {
    let tmp = tempfile::tempdir().unwrap();
    let svc = setup(&tmp).await;
    let (source_id, revision) = import_enabled(
        &svc,
        &rule_at("https://zh.wikisource.org", "边界站", "文学"),
    )
    .await;
    let url = "https://zh.wikisource.org/wiki/bounds";
    svc.record_catalog_feed(
        &source_id,
        revision,
        0,
        1,
        100,
        &Feed {
            sections: vec![section(0, "栏目0", vec![book(url, "边界书", "作者")])],
        },
    )
    .await
    .unwrap();
    for channel in 1..18i64 {
        sqlx::query("INSERT OR IGNORE INTO book_source_channels(root_id,source_id,revision,channel_id,title,kind,paged,external,feed_key,updated_at) VALUES((SELECT id FROM active_root),?,1,?,?, 'pick',0,NULL,0,10)")
            .bind(&source_id)
            .bind(channel)
            .bind(format!("栏目{channel}"))
            .execute(svc.pool())
            .await
            .unwrap();
    }
    let channels = "[0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17]";
    sqlx::query(
        "WITH RECURSIVE pages(page) AS (SELECT 1 UNION ALL SELECT page+1 FROM pages WHERE page<1000) INSERT OR IGNORE INTO book_channel_entries(root_id,source_id,channel_id,page,position,url,seen_at) SELECT (SELECT id FROM active_root),?,channel.value,pages.page,0,?,10 FROM json_each(?) AS channel CROSS JOIN pages",
    )
    .bind(&source_id)
    .bind(url)
    .bind(channels)
    .execute(svc.pool())
    .await
    .unwrap();
    sqlx::query(
        "WITH RECURSIVE pages(page) AS (SELECT 1 UNION ALL SELECT page+1 FROM pages WHERE page<1000) INSERT OR IGNORE INTO book_crawl_state(root_id,source_id,feed_key,page,revision,fetched_at,updated_at) SELECT (SELECT id FROM active_root),?,feed.value,pages.page,1,10,10 FROM json_each('[0,1,2,3,4]') AS feed CROSS JOIN pages",
    )
    .bind(&source_id)
    .execute(svc.pool())
    .await
    .unwrap();
    let before_associations: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM book_channel_entries WHERE root_id=(SELECT id FROM active_root) AND source_id=?",
    )
    .bind(&source_id)
    .fetch_one(svc.pool())
    .await
    .unwrap();
    let before_states: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM book_crawl_state WHERE root_id=(SELECT id FROM active_root) AND source_id=?",
    )
    .bind(&source_id)
    .fetch_one(svc.pool())
    .await
    .unwrap();
    assert!(before_associations > 16_384);
    assert!(before_states > 4_096);

    svc.record_catalog_feed(
        &source_id,
        revision,
        0,
        1,
        1_000,
        &Feed {
            sections: vec![section(0, "栏目0", vec![book(url, "边界书", "作者")])],
        },
    )
    .await
    .unwrap();
    let associations: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM book_channel_entries WHERE root_id=(SELECT id FROM active_root) AND source_id=?",
    )
    .bind(&source_id)
    .fetch_one(svc.pool())
    .await
    .unwrap();
    let states: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM book_crawl_state WHERE root_id=(SELECT id FROM active_root) AND source_id=?",
    )
    .bind(&source_id)
    .fetch_one(svc.pool())
    .await
    .unwrap();
    assert_eq!(associations, 16_384);
    assert_eq!(states, 4_096);
    let newest_state: i64 = sqlx::query_scalar(
        "SELECT fetched_at FROM book_crawl_state WHERE root_id=(SELECT id FROM active_root) AND source_id=? AND feed_key=0 AND page=1",
    )
    .bind(&source_id)
    .fetch_one(svc.pool())
    .await
    .unwrap();
    assert_eq!(newest_state, 1_000);
}

#[tokio::test]
async fn catalog_prune_plans_avoid_temp_sort_and_normal_rows_keep_channels() {
    let tmp = tempfile::tempdir().unwrap();
    let svc = setup(&tmp).await;
    let (source_id, revision) = import_enabled(
        &svc,
        &rule_at("https://zh.wikisource.org", "计划站", "文学"),
    )
    .await;
    svc.record_catalog_feed(
        &source_id,
        revision,
        0,
        1,
        100,
        &Feed {
            sections: vec![section(
                0,
                "推荐",
                vec![book(
                    "https://zh.wikisource.org/wiki/plan",
                    "计划书",
                    "作者",
                )],
            )],
        },
    )
    .await
    .unwrap();
    let orphans: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM book_catalog_entries e WHERE NOT EXISTS (SELECT 1 FROM book_source_channels c WHERE c.root_id=e.root_id AND c.source_id=e.source_id AND c.channel_id=e.channel_id AND c.revision=e.revision)",
    )
    .fetch_one(svc.pool())
    .await
    .unwrap();
    assert_eq!(orphans, 0);

    let root: String = sqlx::query_scalar("SELECT id FROM active_root")
        .fetch_one(svc.pool())
        .await
        .unwrap();
    let plan_query =
        |sql: &'static str, first: String, second: Option<String>, third: Option<i64>| {
            let svc = svc.clone();
            async move {
                let mut query = sqlx::query(sql).bind(first);
                if let Some(second) = second {
                    query = query.bind(second);
                }
                if let Some(third) = third {
                    query = query.bind(third);
                }
                query
                    .fetch_all(svc.pool())
                    .await
                    .unwrap()
                    .iter()
                    .map(|row| row.get::<String, _>("detail"))
                    .collect::<Vec<_>>()
            }
        };
    let root_assoc = plan_query(
        "EXPLAIN QUERY PLAN DELETE FROM book_channel_entries WHERE (root_id,source_id,channel_id,page,position) IN (SELECT root_id,source_id,channel_id,page,position FROM book_channel_entries WHERE root_id=? ORDER BY seen_at DESC,channel_id DESC,page DESC,position DESC LIMIT -1 OFFSET ?)",
        root.clone(),
        None,
        Some(100_000),
    )
    .await;
    let root_states = plan_query(
        "EXPLAIN QUERY PLAN DELETE FROM book_crawl_state WHERE (root_id,source_id,feed_key,page) IN (SELECT root_id,source_id,feed_key,page FROM book_crawl_state WHERE root_id=? ORDER BY fetched_at DESC,feed_key DESC,page DESC LIMIT -1 OFFSET ?)",
        root.clone(),
        None,
        Some(32_768),
    )
    .await;
    let source_assoc = plan_query(
        "EXPLAIN QUERY PLAN DELETE FROM book_channel_entries WHERE (root_id,source_id,channel_id,page,position) IN (SELECT root_id,source_id,channel_id,page,position FROM book_channel_entries WHERE root_id=? AND source_id=? ORDER BY seen_at DESC,channel_id DESC,page DESC,position DESC LIMIT -1 OFFSET ?)",
        root.clone(),
        Some(source_id.clone()),
        Some(16_384),
    )
    .await;
    let source_states = plan_query(
        "EXPLAIN QUERY PLAN DELETE FROM book_crawl_state WHERE (root_id,source_id,feed_key,page) IN (SELECT root_id,source_id,feed_key,page FROM book_crawl_state WHERE root_id=? AND source_id=? ORDER BY fetched_at DESC,feed_key DESC,page DESC LIMIT -1 OFFSET ?)",
        root,
        Some(source_id.clone()),
        Some(4_096),
    )
    .await;
    for (name, plan, index) in [
        (
            "root associations",
            root_assoc,
            "book_channel_entries_root_recent",
        ),
        ("root states", root_states, "book_crawl_state_root_recent"),
        (
            "source associations",
            source_assoc,
            "book_channel_entries_recent",
        ),
        ("source states", source_states, "book_crawl_state_recent"),
    ] {
        eprintln!("catalog prune {name}: {}", plan.join(" | "));
        assert!(plan.iter().any(|line| line.contains(index)));
        assert!(!plan.iter().any(|line| line.contains("USE TEMP B-TREE")));
    }

    let (orphan_id, _) = import_enabled(
        &svc,
        &rule_at("https://orphan.example.org", "无栏目站", "文学"),
    )
    .await;
    let orphan_title = "无栏目书";
    let orphan_norm = normalize_title(orphan_title);
    let orphan_terms = encode_terms(&orphan_norm);
    sqlx::query("INSERT INTO book_catalog_entries(root_id,source_id,revision,url,title,author,latest,category,words,score,title_norm,author_norm,title_terms,author_terms,channel_id,channel_title,seen_at,metadata_at,channel_at) VALUES((SELECT id FROM active_root),?,1,'https://orphan.example.org/book/1',?,'','','','','',?,'',?,'',0,'无栏目',100,100,100)")
        .bind(&orphan_id)
        .bind(orphan_title)
        .bind(&orphan_norm)
        .bind(&orphan_terms)
        .execute(svc.pool())
        .await
        .unwrap();
    assert!(titles(&svc, catalog_query(orphan_title)).await.is_empty());
    let status = svc.book_catalog_status().await.unwrap();
    assert_eq!(status.sources.len(), 1);
    assert_eq!(status.sources[0].source_id, source_id);
}

#[tokio::test]
async fn catalog_same_feed_sections_merge_missing_fields_and_keep_both_rankings() {
    let tmp = tempfile::tempdir().unwrap();
    let svc = setup(&tmp).await;
    let (source_id, revision) = import_enabled(
        &svc,
        &rule_at("https://zh.wikisource.org", "合并站", "文学"),
    )
    .await;
    let first_url = "https://zh.wikisource.org/wiki/merge";
    let mut first_sparse = book(first_url, "三体", "");
    first_sparse.latest.clear();
    first_sparse.category.clear();
    first_sparse.words.clear();
    first_sparse.score.clear();
    let first_full = book(first_url, "三体", "刘慈欣");
    svc.record_catalog_feed(
        &source_id,
        revision,
        0,
        1,
        100,
        &Feed {
            sections: vec![
                section(0, "推荐", vec![first_sparse]),
                section(1, "榜单", vec![first_full]),
            ],
        },
    )
    .await
    .unwrap();
    assert_eq!(catalog_counts(&svc).await, (1, 2, 2, 1, 1));
    for channel in [0i64, 1] {
        let ranking: Vec<String> = sqlx::query_scalar(
            "SELECT url FROM book_channel_entries WHERE root_id=(SELECT id FROM active_root) AND source_id=? AND channel_id=? AND page=1 ORDER BY position",
        )
        .bind(&source_id)
        .bind(channel)
        .fetch_all(svc.pool())
        .await
        .unwrap();
        assert_eq!(ranking, [first_url]);
    }
    let mut found = svc
        .search_book_catalog(catalog_query("刘慈欣"))
        .await
        .unwrap();
    let item = found.items.remove(0);
    assert_eq!(item.hit.title, "三体");
    assert_eq!(item.hit.author, "刘慈欣");
    assert_eq!(item.hit.latest, "三体·最新章节");
    assert_eq!(item.hit.category, "玄幻");
    assert_eq!(item.hit.words, "12345");
    assert_eq!(item.hit.score, "9.1");
    assert_eq!(item.channel_id, 0);
    assert_eq!(item.channel_title, "推荐");
    assert_eq!(item.seen_at, 100);

    let second_url = "https://zh.wikisource.org/wiki/merge2";
    let mut second_sparse = book(second_url, "第二本", "");
    second_sparse.latest.clear();
    let second_full = book(second_url, "第二本", "第二作者");
    svc.record_catalog_feed(
        &source_id,
        revision,
        0,
        2,
        100,
        &Feed {
            sections: vec![
                section(1, "榜单", vec![second_full]),
                section(0, "推荐", vec![second_sparse]),
            ],
        },
    )
    .await
    .unwrap();
    let mut found = svc
        .search_book_catalog(catalog_query("第二作者"))
        .await
        .unwrap();
    let item = found.items.remove(0);
    assert_eq!(item.hit.author, "第二作者");
    assert_eq!(item.hit.latest, "第二本·最新章节");
    assert_eq!(item.channel_id, 0);
    assert_eq!(item.channel_title, "推荐");

    let third_url = "https://zh.wikisource.org/wiki/conflict";
    let fourth_url = "https://zh.wikisource.org/wiki/conflict2";
    let section_zero = section(
        0,
        "推荐",
        vec![
            book(third_url, "甲名三", "甲作者三"),
            book(fourth_url, "甲名四", "甲作者四"),
        ],
    );
    let section_one = section(
        1,
        "榜单",
        vec![
            book(third_url, "乙名三", "乙作者三"),
            book(fourth_url, "乙名四", "乙作者四"),
        ],
    );
    svc.record_catalog_feed(
        &source_id,
        revision,
        0,
        3,
        200,
        &Feed {
            sections: vec![section_one.clone(), section_zero.clone()],
        },
    )
    .await
    .unwrap();
    for (url, title, author) in [
        (third_url, "甲名三", "甲作者三"),
        (fourth_url, "甲名四", "甲作者四"),
    ] {
        let (stored_title, stored_author, channel_id): (String, String, i64) = sqlx::query_as(
            "SELECT title,author,channel_id FROM book_catalog_entries WHERE root_id=(SELECT id FROM active_root) AND source_id=? AND url=?",
        )
        .bind(&source_id)
        .bind(url)
        .fetch_one(svc.pool())
        .await
        .unwrap();
        assert_eq!(
            (stored_title.as_str(), stored_author.as_str(), channel_id),
            (title, author, 0)
        );
    }
    svc.record_catalog_feed(
        &source_id,
        revision,
        0,
        3,
        200,
        &Feed {
            sections: vec![section_zero, section_one],
        },
    )
    .await
    .unwrap();
    for (url, title, author) in [
        (third_url, "甲名三", "甲作者三"),
        (fourth_url, "甲名四", "甲作者四"),
    ] {
        let (stored_title, stored_author, channel_id): (String, String, i64) = sqlx::query_as(
            "SELECT title,author,channel_id FROM book_catalog_entries WHERE root_id=(SELECT id FROM active_root) AND source_id=? AND url=?",
        )
        .bind(&source_id)
        .bind(url)
        .fetch_one(svc.pool())
        .await
        .unwrap();
        assert_eq!(
            (stored_title.as_str(), stored_author.as_str(), channel_id),
            (title, author, 0)
        );
    }

    svc.record_catalog_feed(
        &source_id,
        revision,
        0,
        4,
        300,
        &Feed {
            sections: vec![section(1, "榜单", vec![book(third_url, "新名", "新作者")])],
        },
    )
    .await
    .unwrap();
    svc.record_catalog_feed(
        &source_id,
        revision,
        1,
        4,
        250,
        &Feed {
            sections: vec![section(0, "推荐", vec![book(third_url, "旧名", "旧作者")])],
        },
    )
    .await
    .unwrap();
    let (title, author, seen_at, channel_id): (String, String, i64, i64) = sqlx::query_as(
        "SELECT title,author,seen_at,channel_id FROM book_catalog_entries WHERE root_id=(SELECT id FROM active_root) AND source_id=? AND url=?",
    )
    .bind(&source_id)
    .bind(third_url)
    .fetch_one(svc.pool())
    .await
    .unwrap();
    assert_eq!(
        (title.as_str(), author.as_str(), seen_at, channel_id),
        ("新名", "新作者", 300, 1)
    );
}

#[tokio::test]
async fn catalog_refresh_merges_same_feed_sections_before_updating_existing_metadata() {
    let tmp = tempfile::tempdir().unwrap();
    let svc = setup(&tmp).await;
    let (source_id, revision) = import_enabled(
        &svc,
        &rule_at("https://zh.wikisource.org", "刷新站", "文学"),
    )
    .await;
    let url = "https://zh.wikisource.org/wiki/refresh";
    let mut old = book(url, "卷一", "旧作者");
    old.latest = "旧章节".into();
    svc.record_catalog_feed(
        &source_id,
        revision,
        0,
        1,
        100,
        &Feed {
            sections: vec![section(1, "榜单", vec![old])],
        },
    )
    .await
    .unwrap();

    let mut sparse = book(url, "卷二", "");
    sparse.latest.clear();
    sparse.category.clear();
    sparse.words.clear();
    sparse.score.clear();
    let mut full = book(url, "卷二", "新作者");
    full.latest = "新章节".into();
    svc.record_catalog_feed(
        &source_id,
        revision,
        0,
        1,
        200,
        &Feed {
            sections: vec![
                section(0, "推荐", vec![sparse]),
                section(1, "榜单", vec![full]),
            ],
        },
    )
    .await
    .unwrap();
    let (title, author, latest, channel_id, channel_title, metadata_at): (
        String,
        String,
        String,
        i64,
        String,
        i64,
    ) = sqlx::query_as(
        "SELECT title,author,latest,channel_id,channel_title,metadata_at FROM book_catalog_entries WHERE root_id=(SELECT id FROM active_root) AND source_id=? AND url=?",
    )
    .bind(&source_id)
    .bind(url)
    .fetch_one(svc.pool())
    .await
    .unwrap();
    assert_eq!(
        (
            title.as_str(),
            author.as_str(),
            latest.as_str(),
            channel_id,
            channel_title.as_str(),
            metadata_at
        ),
        ("卷二", "新作者", "新章节", 0, "推荐", 200)
    );
    for channel in [0i64, 1] {
        let ranking: Vec<String> = sqlx::query_scalar(
            "SELECT url FROM book_channel_entries WHERE root_id=(SELECT id FROM active_root) AND source_id=? AND channel_id=? AND page=1 ORDER BY position",
        )
        .bind(&source_id)
        .bind(channel)
        .fetch_all(svc.pool())
        .await
        .unwrap();
        assert_eq!(ranking, [url]);
    }
    assert_eq!(titles(&svc, catalog_query("新作者")).await, ["卷二"]);
    assert!(titles(&svc, catalog_query("旧作者")).await.is_empty());

    let mut sparse = book(url, "卷三", "");
    sparse.latest.clear();
    sparse.category.clear();
    sparse.words.clear();
    sparse.score.clear();
    let mut full = book(url, "卷三", "第三作者");
    full.latest = "第三章节".into();
    svc.record_catalog_feed(
        &source_id,
        revision,
        0,
        1,
        300,
        &Feed {
            sections: vec![
                section(1, "榜单", vec![full]),
                section(0, "推荐", vec![sparse]),
            ],
        },
    )
    .await
    .unwrap();
    let (title, author, latest, channel_id, metadata_at): (String, String, String, i64, i64) =
        sqlx::query_as(
            "SELECT title,author,latest,channel_id,metadata_at FROM book_catalog_entries WHERE root_id=(SELECT id FROM active_root) AND source_id=? AND url=?",
        )
        .bind(&source_id)
        .bind(url)
        .fetch_one(svc.pool())
        .await
        .unwrap();
    assert_eq!(
        (
            title.as_str(),
            author.as_str(),
            latest.as_str(),
            channel_id,
            metadata_at
        ),
        ("卷三", "第三作者", "第三章节", 0, 300)
    );
    assert_eq!(titles(&svc, catalog_query("第三作者")).await, ["卷三"]);
    assert!(titles(&svc, catalog_query("新作者")).await.is_empty());
}

#[tokio::test]
async fn catalog_schema_reapply_keeps_data_and_old_response_cannot_revive() {
    let tmp = tempfile::tempdir().unwrap();
    let svc = setup(&tmp).await;
    let (source_id, revision) = import_enabled(
        &svc,
        &rule_at("https://zh.wikisource.org", "升级站", "文学"),
    )
    .await;
    let feed = Feed {
        sections: vec![section(
            0,
            "推荐",
            vec![book(
                "https://zh.wikisource.org/wiki/upgrade",
                "升级书",
                "作者",
            )],
        )],
    };
    svc.record_catalog_feed(&source_id, revision, 0, 1, 100, &feed)
        .await
        .unwrap();
    sqlx::raw_sql(include_str!("../../schema.sql"))
        .execute(svc.pool())
        .await
        .unwrap();
    assert_eq!(titles(&svc, catalog_query("升级书")).await, ["升级书"]);
    assert_eq!(catalog_counts(&svc).await, (1, 1, 1, 1, 1));
    svc.pool().close().await;
    drop(svc);
    let reopened = setup(&tmp).await;
    assert_eq!(titles(&reopened, catalog_query("升级书")).await, ["升级书"]);
    assert_eq!(catalog_counts(&reopened).await, (1, 1, 1, 1, 1));
    assert!(reopened
        .record_catalog_feed(&source_id, revision + 1, 0, 1, 200, &feed)
        .await
        .is_err());
    assert_eq!(catalog_counts(&reopened).await.0, 1);
}
