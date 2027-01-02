use super::*;
use crate::modules::books::{Bookmark, Position};
use crate::CoreConfig;
use serde_json::json;

#[tokio::test]
async fn upgrade_backfills_existing_titles_and_permissions_without_losing_saved_text() {
    // Recreate the previous schema in this test's own temporary database.
    let tmp = tempfile::tempdir().unwrap();
    let a = app(&tmp, "legacy").await;
    a.import_sources(serde_json::to_vec(&sample()).unwrap(), true)
        .await
        .unwrap();
    let source = a.book_sources(true).await.unwrap().remove(0);
    a.switch_source(&source.id, true, 1).await.unwrap();
    let id = a
        .store_online(&source.id, 1, &detail(1), None)
        .await
        .unwrap()
        .id;
    sqlx::query("INSERT INTO book_chapter_cache VALUES(?,0,'旧版已下载正文',1,?)")
        .bind(&id)
        .bind(now_ms())
        .execute(a.pool())
        .await
        .unwrap();
    a.save_position(
        &id,
        Position {
            section: 0,
            sections: 1,
            fraction: 0.38,
        },
    )
    .await
    .unwrap();
    sqlx::raw_sql("DROP TRIGGER book_match_insert; DROP TRIGGER book_match_edit; DROP TRIGGER book_match_revision;
        DROP TRIGGER book_job_disabled; DROP TABLE book_work_sources; DROP TABLE book_works; DROP TABLE book_work_keys;
        DROP TABLE book_cache_integrity; DROP TABLE book_download_jobs;
        UPDATE book_source_profiles SET features=json_remove(features,'$.deviceCopy','$.exportTxt','$.exportEpub','$.contentMode','$.publicArticle','$.articleTxt');
        UPDATE schema_meta SET key=replace(key,'book_source_rules_v5:','book_source_rules_v3:') WHERE key LIKE 'book_source_rules_v5:%';")
        .execute(a.pool()).await.unwrap();
    a.pool().close().await;
    drop(a);
    let upgraded = app(&tmp, "legacy").await;
    let sites = upgraded.book_sources(true).await.unwrap();
    assert!(sites[0].enabled && sites[0].summary.capabilities.export_epub);
    let preserved = upgraded.book(&id).await.unwrap();
    assert_eq!(preserved.fraction, 0.38);
    assert_eq!(preserved.online.unwrap().saved, 1);
    assert!(upgraded
        .export_chapter(&id, 0)
        .await
        .unwrap()
        .contains("旧版已下载正文"));
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM book_work_keys WHERE book_id=?")
        .bind(&id)
        .fetch_one(upgraded.pool())
        .await
        .unwrap();
    assert_eq!(count, 1);
}

pub(super) async fn app(tmp: &tempfile::TempDir, root: &str) -> AppService {
    let mut config = CoreConfig::new(tmp.path().join(root), tmp.path().join("data"));
    config.discover_tools = false;
    AppService::new(config).await.unwrap()
}

pub(super) fn sample() -> Value {
    serde_json::from_str(include_str!(
        "../../../../../meridian-book-source/examples/wikisource.json"
    ))
    .unwrap()
}

fn detail(n: usize) -> Detail {
    Detail {
        catalog_hint: None,
        more: None,
        book: Entry {
            url: "https://zh.wikisource.org/wiki/测试".into(),
            title: "测试".into(),
            author: "甲".into(),
            intro: String::new(),
            ..Default::default()
        },
        files: vec![],
        chapters: (0..n)
            .map(|i| Link {
                locked: false,
                title: format!("第{}回", i + 1),
                url: format!("https://zh.wikisource.org/wiki/{i}"),
            })
            .collect(),
    }
}

#[tokio::test]
async fn sync_book_rule_keeps_local_books_links_and_priority_and_requires_review() {
    let tmp = tempfile::tempdir().unwrap();
    let svc = app(&tmp, "sync").await;
    let rule = sample();
    let mut events = svc.subscribe();
    let first = svc
        .apply_sync_book_rule(None, None, rule.clone())
        .await
        .unwrap();
    let id = &first.id;
    assert!(!first.enabled);
    assert_eq!(first.revision, 1);
    assert_eq!(events.try_recv().unwrap().kind, "book-sources");
    assert!(events.try_recv().is_err());
    assert!(svc.check_book_source_access(id, false).await.is_err());
    svc.switch_source(id, true, 1).await.unwrap();
    svc.prioritize_source(id, 1, 31).await.unwrap();
    assert_eq!(svc.source_menu(id).await.unwrap().revision, 1);
    let book = svc.store_online(id, 1, &detail(2), None).await.unwrap().id;
    sqlx::query("INSERT INTO book_chapter_cache VALUES(?,0,'已保存章节',1,?)")
        .bind(&book)
        .bind(now_ms())
        .execute(svc.pool())
        .await
        .unwrap();
    sqlx::query("INSERT INTO book_works VALUES('work',(SELECT id FROM active_root),?,123)")
        .bind(&book)
        .execute(svc.pool())
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO book_work_sources VALUES((SELECT id FROM active_root),?,
        'https://zh.wikisource.org/wiki/测试','work',?,1,234)",
    )
    .bind(id)
    .bind(&book)
    .execute(svc.pool())
    .await
    .unwrap();
    svc.source_health(
        id,
        1,
        "search",
        std::time::Instant::now(),
        Some("private details"),
    )
    .await;
    let noop = svc
        .apply_sync_book_rule(Some(id), Some(1), rule.clone())
        .await
        .unwrap();
    assert!(noop.enabled && noop.revision == 1 && noop.search_errors == 1);
    let mut renamed = rule.clone();
    renamed["bookSourceName"] = json!("维基新规则");
    // Fail after updating the definition and revision-scoped associations.
    // Neither state nor notifications should escape a failed transaction.
    sqlx::query(
        "CREATE TRIGGER test_profile_failure BEFORE UPDATE ON book_source_profiles
         BEGIN SELECT RAISE(ABORT,'synthetic failure'); END",
    )
    .execute(svc.pool())
    .await
    .unwrap();
    let mut failed_events = svc.subscribe();
    assert!(svc
        .apply_sync_book_rule(Some(id), Some(1), renamed.clone())
        .await
        .is_err());
    assert!(failed_events.try_recv().is_err());
    assert_eq!(svc.source_json(id, false).await.unwrap(), rule);
    assert_eq!(svc.source_menu(id).await.unwrap().revision, 1);
    let original_link: i64 =
        sqlx::query_scalar("SELECT revision FROM book_work_sources WHERE source_id=?")
            .bind(id)
            .fetch_one(svc.pool())
            .await
            .unwrap();
    assert_eq!(original_link, 1);
    sqlx::query("DROP TRIGGER test_profile_failure")
        .execute(svc.pool())
        .await
        .unwrap();
    let update = svc
        .apply_sync_book_rule(Some(id), Some(1), renamed.clone())
        .await
        .unwrap();
    assert_eq!(update.id, *id);
    assert!(!update.enabled && update.revision == 2 && update.search_errors == 0);
    assert!(svc.source_menu(id).await.is_err());
    assert!(svc.inner.book_sources.hot.lock().await.is_empty());
    assert_eq!(svc.source_json(id, true).await.unwrap(), rule);
    assert_eq!(svc.source_json(id, false).await.unwrap(), renamed);
    let source = svc.book_sources(true).await.unwrap().remove(0);
    assert_eq!((source.books, source.priority, source.errors), (1, 31, 0));
    let online = svc.book(&book).await.unwrap().online.unwrap();
    assert_eq!(online.source_id, *id);
    assert_eq!((online.source_revision, online.saved), (2, 1));
    assert!(svc
        .export_chapter(&book, 0)
        .await
        .unwrap()
        .contains("已保存章节"));
    let link: (String, i64, i64) = sqlx::query_as(
        "SELECT book_id,revision,confirmed_at FROM book_work_sources WHERE source_id=?",
    )
    .bind(id)
    .fetch_one(svc.pool())
    .await
    .unwrap();
    assert_eq!(link, (book, 2, 234));
    let reverted = svc
        .apply_sync_book_rule(Some(id), Some(2), rule.clone())
        .await
        .unwrap();
    assert_eq!(reverted.revision, 3);
    assert_eq!(svc.source_json(id, false).await.unwrap(), rule);
    assert_eq!(svc.source_json(id, true).await.unwrap(), renamed);
    assert_eq!(svc.book_sources(true).await.unwrap()[0].books, 1);
}

#[tokio::test]
async fn sync_book_rule_is_atomic_scoped_and_never_upserts_by_address() {
    let tmp = tempfile::tempdir().unwrap();
    let a = app(&tmp, "a").await;
    let b = app(&tmp, "b").await;
    let rule = sample();
    let (one, two) = tokio::join!(
        a.apply_sync_book_rule(None, None, rule.clone()),
        a.apply_sync_book_rule(None, None, rule.clone()),
    );
    assert_ne!(one.is_ok(), two.is_ok());
    let id = one.or(two).unwrap().id;
    let other = b
        .apply_sync_book_rule(None, None, rule.clone())
        .await
        .unwrap();
    assert_ne!(id, other.id);
    assert!(b
        .apply_sync_book_rule(Some(&id), Some(1), rule.clone())
        .await
        .is_err());
    assert!(b.export_sync_book_rule(&id).await.is_err());
    assert!(a
        .apply_sync_book_rule(Some(&id), None, rule.clone())
        .await
        .is_err());
    assert!(a
        .apply_sync_book_rule(None, Some(1), rule.clone())
        .await
        .is_err());
    for address in [
        "https://ZH.WIKISOURCE.ORG/",
        "https://zh.wikisource.org:443",
        "https://zh.wikisource.org./",
    ] {
        let mut collision = rule.clone();
        collision["bookSourceName"] = json!("不能覆盖");
        collision["bookSourceUrl"] = json!(address);
        assert!(a.apply_sync_book_rule(None, None, collision).await.is_err());
    }
    assert_eq!(a.source_json(&id, false).await.unwrap(), rule);
    let mut left = rule.clone();
    left["bookSourceName"] = json!("左边");
    let mut right = rule.clone();
    right["bookSourceName"] = json!("右边");
    let (l, r) = tokio::join!(
        a.apply_sync_book_rule(Some(&id), Some(1), left.clone()),
        a.apply_sync_book_rule(Some(&id), Some(1), right.clone()),
    );
    assert_ne!(l.is_ok(), r.is_ok());
    let winner = if l.is_ok() { left } else { right };
    assert_eq!(a.source_json(&id, false).await.unwrap(), winner);
    assert!(a
        .apply_sync_book_rule(Some(&id), Some(1), rule.clone())
        .await
        .is_err());
    assert_eq!(a.book_sources(true).await.unwrap()[0].revision, 2);
    assert_eq!(b.source_json(&other.id, false).await.unwrap(), rule);
    a.remove_source(&id).await.unwrap();
    assert!(a
        .apply_sync_book_rule(Some(&id), Some(2), rule)
        .await
        .is_err());
    assert!(a.book_sources(true).await.unwrap().is_empty());
}

#[tokio::test]
async fn sync_book_rule_cannot_reclassify_private_or_expand_local_exports() {
    let tmp = tempfile::tempdir().unwrap();
    let svc = app(&tmp, "private").await;
    let src = svc
        .apply_sync_book_rule(None, None, sample())
        .await
        .unwrap();
    assert!(svc.sync_book_sources().await.unwrap()[0].blocked.is_none());
    let mut restricted = sample();
    restricted["meridian"] = json!({"export":false});
    svc.apply_sync_book_rule(Some(&src.id), Some(1), restricted.clone())
        .await
        .unwrap();
    assert!(svc
        .apply_sync_book_rule(Some(&src.id), Some(2), sample())
        .await
        .is_err());
    assert_eq!(svc.source_json(&src.id, false).await.unwrap(), restricted);
    for forbidden in [
        json!({"meridian":{"private":true}}),
        json!({"enabledCookieJar":true}),
        json!({"loginUrl":"/signin"}),
        json!({"apiKey":"private"}),
        json!({"ruleBookInfo":{"name":"h1@text@js:result.trim()"}}),
    ] {
        let mut local = sample();
        local
            .as_object_mut()
            .unwrap()
            .extend(forbidden.as_object().unwrap().clone());
        svc.import_sources(serde_json::to_vec(&local).unwrap(), true)
            .await
            .unwrap();
        let row = svc.sync_book_sources().await.unwrap().remove(0);
        assert!(row.blocked.is_some());
        assert!(svc.export_sync_book_rule(&row.id).await.is_err());
        assert!(svc
            .apply_sync_book_rule(Some(&row.id), Some(row.revision), sample())
            .await
            .is_err());
        assert_eq!(svc.source_json(&row.id, false).await.unwrap(), local);
    }
}

#[tokio::test]
async fn oversized_entry_does_not_hide_valid_rules_and_upgrade_does_not_enable_them() {
    let tmp = tempfile::tempdir().unwrap();
    let a = app(&tmp, "a").await;
    let mut large = sample();
    large["huge"] = json!("x".repeat(260 * 1024));
    let raw = serde_json::to_vec(&[large, sample()]).unwrap();
    let report = a.import_sources(raw, true).await.unwrap();
    assert_eq!((report.saved, report.skipped), (1, 1));
    assert!(report.entries[0]
        .issue
        .as_ref()
        .unwrap()
        .contains("256 KiB"));
    sqlx::query("UPDATE book_sources SET issue='旧版不支持'")
        .execute(a.pool())
        .await
        .unwrap();
    let rows = a.book_sources(true).await.unwrap();
    assert_eq!(rows.len(), 1);
    assert!(!rows[0].enabled);
    assert_eq!(rows[0].revision, 1);
    assert!(rows[0].summary.issue.is_none());
    assert_eq!(a.source_json(&rows[0].id, false).await.unwrap(), sample());
}

#[tokio::test]
async fn preview_reuse_is_bound_to_payload_and_skips_unsupported_entries() {
    let tmp = tempfile::tempdir().unwrap();
    let a = app(&tmp, "a").await;
    let mut rows = vec![];
    for i in 0..40 {
        let mut v = sample();
        v["bookSourceUrl"] = json!(format!("https://b{i}.example.org"));
        if i % 2 == 0 {
            v["mainJs"] = json!("unsupported");
        }
        rows.push(v);
    }
    let payload = serde_json::to_vec(&rows).unwrap();
    a.import_sources(payload.clone(), false).await.unwrap();
    assert!(a.inner.book_sources.prepared.lock().await.is_some());
    let single = a
        .import_book_rules(serde_json::to_vec(&sample()).unwrap(), true, true)
        .await
        .unwrap();
    assert_eq!(single.saved, 1);
    let saved = a.import_book_rules(payload, true, true).await.unwrap();
    assert_eq!((saved.saved, saved.skipped), (20, 20));
    assert!(a.inner.book_sources.prepared.lock().await.is_none());
    let list = a.book_sources(true).await.unwrap();
    assert_eq!(list.len(), 21);
    assert!(list.iter().all(|s| s.summary.issue.is_none() && !s.enabled));
    assert!(a.source_json(&list[0].id, false).await.unwrap().is_object());
}

#[tokio::test]
async fn versioned_definition_and_shared_root_isolation() {
    let tmp = tempfile::tempdir().unwrap();
    let a = app(&tmp, "a").await;
    let b = app(&tmp, "b").await;
    let mut raw = sample();
    raw["futureOption"] = json!("keep me");
    let bytes = serde_json::to_vec(&raw).unwrap();
    let report = a.import_sources(bytes.clone(), false).await.unwrap();
    assert!(report.entries[0].issue.is_none());
    assert!(a.book_sources(true).await.unwrap().is_empty());
    a.import_sources(bytes.clone(), true).await.unwrap();
    let source = a.book_sources(true).await.unwrap().remove(0);
    assert!(!source.enabled);
    assert_eq!(a.source_json(&source.id, false).await.unwrap(), raw);
    assert!(a.engine(&source.id).await.is_err());
    assert!(b.source_json(&source.id, false).await.is_err());
    assert!(b.switch_source(&source.id, true, 1).await.is_err());
    a.switch_source(&source.id, true, 1).await.unwrap();
    assert!(a.book_sources(false).await.unwrap()[0]
        .summary
        .address
        .is_empty());
    assert_eq!(a.import_sources(bytes, true).await.unwrap().unchanged, 1);
    let id = a
        .store_online(&source.id, 1, &detail(1250), None)
        .await
        .unwrap()
        .id;
    assert!(
        a.store_online(&source.id, 1, &detail(1250), None)
            .await
            .unwrap()
            .duplicate
    );
    assert_eq!(a.book(&id).await.unwrap().sections, 1250);
    a.follow_book(&id, true).await.unwrap();
    assert_eq!(a.apply_directory(&id, 1, &detail(1253)).await.unwrap(), 3);
    assert_eq!(a.apply_directory(&id, 1, &detail(1253)).await.unwrap(), 0);
    assert!(a.apply_directory(&id, 1, &detail(1200)).await.is_err());
    let mut replaced = detail(1254);
    replaced.chapters[7].url = "https://zh.wikisource.org/wiki/changed".into();
    assert!(a.apply_directory(&id, 1, &replaced).await.is_err());
    a.save_position(
        &id,
        Position {
            section: 1249,
            sections: 1250,
            fraction: 0.4,
        },
    )
    .await
    .unwrap();
    let row = a.book(&id).await.unwrap();
    assert_eq!(row.sections, 1253);
    assert_eq!(row.online.unwrap().additions, Some(3));
    let q = || crate::modules::books::ShelfQuery {
        scope: "updates".into(),
        ..Default::default()
    };
    assert_eq!(a.shelf(q()).await.unwrap().total, 1);
    a.save_position(
        &id,
        Position {
            section: 1252,
            sections: 1253,
            fraction: 0.4,
        },
    )
    .await
    .unwrap();
    assert_eq!(a.shelf(q()).await.unwrap().total, 0);
    assert_eq!(a.book_contents(&id, 0, "").await.unwrap().len(), 101);
    assert!(a.remove_source(&source.id).await.is_err());
    assert!(b.clear_book_cache(&id).await.is_err());
    assert!(b.book(&id).await.is_err());
    assert!(b
        .store_online(&source.id, 1, &detail(2), None)
        .await
        .is_err());
    let mut revision = raw.clone();
    revision["mainJs"] = json!("untrusted");
    a.import_sources(serde_json::to_vec(&revision).unwrap(), true)
        .await
        .unwrap();
    assert_eq!(a.source_json(&source.id, true).await.unwrap(), raw);
    assert!(a.engine(&source.id).await.is_err());
    assert!(a.switch_source(&source.id, true, 2).await.is_err());
    a.remove_book(&id).await.unwrap();
    a.remove_source(&source.id).await.unwrap();
    let n: i64 = sqlx::query_scalar("SELECT count(*) FROM online_chapters")
        .fetch_one(a.pool())
        .await
        .unwrap();
    assert_eq!(n, 0);
}

#[tokio::test]
async fn partial_download_can_resume_from_cache_and_export_after_source_is_disabled() {
    let tmp = tempfile::tempdir().unwrap();
    let a = app(&tmp, "a").await;
    a.import_sources(serde_json::to_vec(&sample()).unwrap(), true)
        .await
        .unwrap();
    let source = a.book_sources(true).await.unwrap().remove(0);
    a.switch_source(&source.id, true, 1).await.unwrap();
    let id = a
        .store_online(&source.id, 1, &detail(3), None)
        .await
        .unwrap()
        .id;
    for i in 0..3 {
        sqlx::query("INSERT INTO book_chapter_cache VALUES(?,?,?,?,?)")
            .bind(&id)
            .bind(i)
            .bind(format!("正文 {i}"))
            .bind(i == 0)
            .bind(now_ms())
            .execute(a.pool())
            .await
            .unwrap();
    }
    let pos = || Position {
        section: 2,
        sections: 3,
        fraction: 0.75,
    };
    a.save_position(&id, pos()).await.unwrap();
    a.add_book_mark(
        &id,
        Bookmark {
            position: pos(),
            label: "末章".into(),
        },
    )
    .await
    .unwrap();
    sqlx::query("UPDATE online_books SET job='interrupted',owner='old' WHERE book_id=?")
        .bind(&id)
        .execute(a.pool())
        .await
        .unwrap();
    a.start_book_download(&id).await.unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while a.book(&id).await.unwrap().online.unwrap().job.is_some() {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let row = a
        .shelf(Default::default())
        .await
        .unwrap()
        .resume
        .unwrap()
        .online
        .unwrap();
    assert_eq!((row.cached, row.saved), (3, 3));
    a.switch_source(&source.id, false, 1).await.unwrap();
    assert_eq!(a.book_chapter(&id, 1).await.unwrap().text, "正文 1");
    assert!(a
        .export_chapter(&id, 1)
        .await
        .unwrap()
        .starts_with("第2回\n\n正文 1"));
    let b = app(&tmp, "b").await;
    assert!(b.export_chapter(&id, 1).await.is_err());
    a.clear_book_cache(&id).await.unwrap();
    assert!(a.book_chapter(&id, 1).await.is_err());
    let info = a.book(&id).await.unwrap();
    assert_eq!(info.section, 2);
    assert_eq!(info.online.unwrap().cached, 0);
    assert_eq!(a.book_marks(&id).await.unwrap().len(), 1);
}

#[tokio::test]
async fn range_download_never_pins_outside_selection_and_follows_are_opt_in() {
    let tmp = tempfile::tempdir().unwrap();
    let a = app(&tmp, "a").await;
    a.import_sources(serde_json::to_vec(&sample()).unwrap(), true)
        .await
        .unwrap();
    let source = a.book_sources(true).await.unwrap().remove(0);
    a.switch_source(&source.id, true, 1).await.unwrap();
    let id = a
        .store_online(&source.id, 1, &detail(6), None)
        .await
        .unwrap()
        .id;
    for i in 0..6 {
        sqlx::query("INSERT INTO book_chapter_cache VALUES(?,?,?,0,?)")
            .bind(&id)
            .bind(i)
            .bind(format!("正文 {i}"))
            .bind(now_ms())
            .execute(a.pool())
            .await
            .unwrap();
    }
    for range in [(-1, 3), (2, 1), (1, 6)] {
        assert!(a.download_book_range(&id, Some(range)).await.is_err());
    }
    assert!(a.auto_download_follow(&id, true).await.is_err());
    a.follow_book(&id, true).await.unwrap();
    assert!(!a.book(&id).await.unwrap().online.unwrap().auto_download);
    a.auto_download_follow(&id, true).await.unwrap();
    assert!(a.book(&id).await.unwrap().online.unwrap().auto_download);
    a.follow_book(&id, false).await.unwrap();
    assert!(!a.book(&id).await.unwrap().online.unwrap().auto_download);
    a.download_book_range(&id, Some((2, 4))).await.unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while a.book(&id).await.unwrap().online.unwrap().job.is_some() {
            tokio::time::sleep(std::time::Duration::from_millis(15)).await;
        }
    })
    .await
    .unwrap();
    let saves: Vec<i64> = sqlx::query_scalar(
        "SELECT ordinal FROM book_chapter_cache WHERE book_id=? AND saved=1 ORDER BY ordinal",
    )
    .bind(&id)
    .fetch_all(a.pool())
    .await
    .unwrap();
    assert_eq!(saves, [2, 3, 4]);
    assert_eq!(
        a.book(&id).await.unwrap().online.unwrap().first_ordinal,
        None
    );
    let mut guarded = sample();
    guarded["meridian"] = json!({"download":false});
    a.import_sources(serde_json::to_vec(&guarded).unwrap(), true)
        .await
        .unwrap();
    a.switch_source(&source.id, true, 2).await.unwrap();
    assert!(!a.book(&id).await.unwrap().online.unwrap().download_allowed);
    assert!(a.start_book_download(&id).await.is_err());
}
#[tokio::test]
async fn edition_switch_preserves_both_copies_and_rejects_stale_positions() {
    let tmp = tempfile::tempdir().unwrap();
    let a = app(&tmp, "a").await;
    let b = app(&tmp, "b").await;
    a.import_sources(serde_json::to_vec(&sample()).unwrap(), true)
        .await
        .unwrap();
    let s = a.book_sources(true).await.unwrap().remove(0);
    a.switch_source(&s.id, true, 1).await.unwrap();
    let from = a.store_online(&s.id, 1, &detail(7), None).await.unwrap().id;
    let mut second = detail(8);
    second.book.url.push('2');
    second.chapters.rotate_right(1);
    let to = a.store_online(&s.id, 1, &second, None).await.unwrap().id;
    assert!(b.plan_edition(&from, &to).await.is_err());
    let stale = a.plan_edition(&from, &to).await.unwrap();
    a.save_position(
        &from,
        Position {
            section: 3,
            sections: 7,
            fraction: 0.42,
        },
    )
    .await
    .unwrap();
    assert!(a.switch_edition(&from, stale).await.is_err());
    let plan = a.plan_edition(&from, &to).await.unwrap();
    assert_eq!(plan.suggested, Some(4));
    a.switch_edition(&from, plan).await.unwrap();
    let current = a.book(&to).await.unwrap();
    assert_eq!(current.section, 4);
    assert_eq!(current.fraction, 0.42);
    assert_eq!(a.book(&from).await.unwrap().section, 3);
    assert!(a.book_editions(&from).await.unwrap()[0].linked);
    sqlx::query("UPDATE book_sections SET title='第4回' WHERE book_id=? AND ordinal=6")
        .bind(&to)
        .execute(a.pool())
        .await
        .unwrap();
    assert_eq!(a.plan_edition(&from, &to).await.unwrap().suggested, None);
    a.remove_book(&from).await.unwrap();
    assert_eq!(a.book(&to).await.unwrap().sections, 8);
}

#[tokio::test]
async fn restricted_chapters_are_not_fetched_pinned_or_exported() {
    let tmp = tempfile::tempdir().unwrap();
    let app = app(&tmp, "mixed").await;
    app.import_sources(serde_json::to_vec(&sample()).unwrap(), true)
        .await
        .unwrap();
    let s = app.book_sources(true).await.unwrap().remove(0);
    app.switch_source(&s.id, true, 1).await.unwrap();
    let mut story = detail(3);
    story.chapters[1].locked = true;
    let id = app.store_online(&s.id, 1, &story, None).await.unwrap().id;
    let toc = app.book_contents(&id, 0, "").await.unwrap();
    assert_eq!(
        toc.iter().map(|h| h.locked).collect::<Vec<_>>(),
        [false, true, false]
    );
    assert_eq!(app.book(&id).await.unwrap().online.unwrap().locked, 1);
    for i in 0..3 {
        sqlx::query("INSERT INTO book_chapter_cache VALUES(?,?,?,0,?)")
            .bind(&id)
            .bind(i)
            .bind(format!("公开样本 {i}"))
            .bind(now_ms())
            .execute(app.pool())
            .await
            .unwrap();
    }
    assert!(app.book_chapter(&id, 1).await.is_err());
    assert!(app.export_chapter(&id, 1).await.is_err());
    assert!(app.download_book_range(&id, Some((1, 1))).await.is_err());
    app.start_book_download(&id).await.unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while app.book(&id).await.unwrap().online.unwrap().job.is_some() {
            tokio::time::sleep(std::time::Duration::from_millis(12)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(app.book(&id).await.unwrap().online.unwrap().saved, 2);
    assert_eq!(app.apply_directory(&id, 1, &detail(3)).await.unwrap(), 0);
    assert_eq!(app.book(&id).await.unwrap().online.unwrap().locked, 0);
    assert!(app.book_chapter(&id, 1).await.is_ok());
}

#[tokio::test]
async fn site_catalogs_are_revision_scoped_and_cannot_print_an_unlisted_or_locked_page() {
    let tmp = tempfile::tempdir().unwrap();
    let a = app(&tmp, "a").await;
    let b = app(&tmp, "b").await;
    let fan: Value = serde_json::from_str(include_str!(
        "../../../../../meridian-book-source/examples/fanqie.json"
    ))
    .unwrap();
    a.import_sources(serde_json::to_vec(&fan).unwrap(), true)
        .await
        .unwrap();
    let site = a.book_sources(true).await.unwrap().remove(0);
    let id = &site.id;
    a.switch_source(id, true, 1).await.unwrap();
    let mut d = detail(1205);
    d.catalog_hint = Some(meridian_book_source::origin::CatalogHint {
        pages: 3,
        total: 1205,
    });
    d.book.url = "https://fanqienovel.com/page/99".into();
    for (i, l) in d.chapters.iter_mut().enumerate() {
        l.url = format!("https://fanqienovel.com/reader/{}", i + 1);
        l.locked = i >= 500;
    }
    let c = a
        .inner
        .book_sources
        .catalogs
        .register(id, 1, d, Some("https://fanqienovel.com/reader/1111"))
        .await
        .unwrap();
    assert_eq!(
        (c.pages, c.total, c.page_size, c.start_page),
        (3, 1205, 500, 3)
    );
    let ticket = &c.ticket;
    let page = a.site_page(id, ticket, 2).await.unwrap();
    assert_eq!(page.chapters.len(), 500);
    assert_eq!(page.chapters[0].title, "第501回");
    assert_eq!(
        a.site_page(id, ticket, 3).await.unwrap().chapters.len(),
        205
    );
    for page in [0, 4, usize::MAX] {
        assert!(a.site_page(id, ticket, page).await.is_err());
    }
    assert!(b.site_page(id, ticket, 1).await.is_err());
    assert!(a.site_page(id, "unknown", 1).await.is_err());
    assert!(a.source_excerpt(ticket).await.is_err());
    assert!(a.collect_online(ticket, None, None).await.is_err());
    let mut article = ArticleRequest {
        ticket: ticket.clone(),
        number: 10,
        address: "https://fanqienovel.com/reader/10".into(),
        revision: 1,
        confirmed: true,
    };
    let link = a.site_chapter_identity(id, &article).await.unwrap();
    assert_eq!(link.title, "第10回");
    assert!(b.site_chapter_identity(id, &article).await.is_err());
    // Directory membership alone never authorizes the desktop to save pages.
    assert!(a.site_layout(id, &article).await.is_err());
    article.confirmed = false;
    assert!(a.public_site_article(id, &article).await.is_err());
    article.confirmed = true;
    article.revision = 2;
    assert!(a.site_chapter_identity(id, &article).await.is_err());
    article.revision = 1;
    for n in [0, 11, 501, 1206, usize::MAX] {
        article.number = n;
        assert!(a.site_chapter_identity(id, &article).await.is_err());
    }
    article.number = 501;
    article.address = "https://fanqienovel.com/reader/501".into();
    assert!(a.public_site_article(id, &article).await.is_err());
    article.number = 10;
    article.address = "https://fanqienovel.com/reader/10?ref=other".into();
    assert!(a.site_chapter_identity(id, &article).await.is_err());
    assert!(a
        .printable_site_page(id, ticket, 1, "https://fanqienovel.com/reader/10")
        .await
        .is_ok());
    for (page, address) in [
        (2, "https://fanqienovel.com/reader/501"),
        (2, "https://fanqienovel.com/reader/10"),
        (1, "https://fanqienovel.com/reader/78?token=abc"),
        (1, "https://other.org/reader/10"),
    ] {
        assert!(a
            .printable_site_page(id, ticket, page, address)
            .await
            .is_err());
    }
    a.switch_source(id, false, 1).await.unwrap();
    a.switch_source(id, true, 1).await.unwrap();
    assert!(a.site_page(id, ticket, 1).await.is_err());
}

#[tokio::test]
async fn verified_work_matches_titles_but_never_links_other_authors_or_persists_private_lookups() {
    let tmp = tempfile::tempdir().unwrap();
    let a = app(&tmp, "work").await;
    let key = |url: &str| url.to_owned();
    let good = a
        .import_book("测试.txt", None, "第一章 归来\n\n正文。".as_bytes())
        .await
        .unwrap()
        .id;
    let other = a
        .import_book("不同.txt", None, "另一部书".as_bytes())
        .await
        .unwrap()
        .id;
    let backup = a
        .import_book("第二版.txt", None, "书名相同".as_bytes())
        .await
        .unwrap()
        .id;
    sqlx::query("UPDATE books SET title='《 测试 》', author='乙' WHERE id=?")
        .bind(&other)
        .execute(a.pool())
        .await
        .unwrap();
    sqlx::query("UPDATE books SET title='《测试》', author='甲' WHERE id=?")
        .bind(&backup)
        .execute(a.pool())
        .await
        .unwrap();
    for (raw, private) in [
        (
            include_str!("../../../../../meridian-book-source/examples/fanqie.json"),
            false,
        ),
        (
            include_str!("../../../../../meridian-book-source/examples/chun18.json"),
            true,
        ),
    ] {
        a.import_sources(raw.as_bytes().to_vec(), true)
            .await
            .unwrap();
        let site = a
            .book_sources(true)
            .await
            .unwrap()
            .into_iter()
            .find(|s| s.summary.capabilities.private == private)
            .unwrap();
        a.switch_source(&site.id, true, site.revision)
            .await
            .unwrap();
        let mut d = detail(1);
        d.catalog_hint = Some(meridian_book_source::origin::CatalogHint { pages: 1, total: 1 });
        d.book.url = key(if private {
            "https://chun18.com/book/abc/test"
        } else {
            "https://fanqienovel.com/page/12"
        });
        let c = a
            .inner
            .book_sources
            .catalogs
            .register(&site.id, 1, d, None)
            .await
            .unwrap();
        let id = &site.id;
        let found = a.readable_versions(id, &c.ticket, None).await.unwrap();
        assert_eq!(found.len(), 2);
        assert_eq!(found[0].book.id, backup);
        assert!(found[0].author_matches);
        assert!(!found[1].author_matches);
        assert!(found.iter().all(|v| !v.confirmed));
        assert!(a
            .set_reading_version(id, &c.ticket, &other, false)
            .await
            .is_err());
        assert!(a
            .set_reading_version(id, "stale", &good, false)
            .await
            .is_err());
        let bind = a.set_reading_version(id, &c.ticket, &good, false).await;
        if private {
            assert!(bind.is_err());
        } else {
            bind.unwrap();
            let found = a.readable_versions(id, &c.ticket, None).await.unwrap();
            assert_eq!(found[0].book.id, good);
            assert!(found[0].confirmed);
            a.set_reading_version(id, &c.ticket, &good, true)
                .await
                .unwrap();
        }
    }
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM book_work_sources")
            .fetch_one(a.pool())
            .await
            .unwrap(),
        0
    );
}

#[tokio::test]
async fn output_rejects_partial_temporary_locked_and_corrupt_text_then_round_trips_epub() {
    use crate::modules::books::BookWindow;
    use tokio::io::AsyncReadExt;
    let tmp = tempfile::tempdir().unwrap();
    let a = app(&tmp, "out").await;
    a.import_sources(serde_json::to_vec(&sample()).unwrap(), true)
        .await
        .unwrap();
    let src = a.book_sources(true).await.unwrap().remove(0);
    a.switch_source(&src.id, true, 1).await.unwrap();
    let mut meta = detail(10);
    meta.book.title = "风 <云> & 雨".into();
    let id = a.store_online(&src.id, 1, &meta, None).await.unwrap().id;
    let win = BookWindow {
        start: 0,
        sections: 10,
        revision: 1,
    };
    for n in 0..10 {
        sqlx::query("INSERT INTO book_chapter_cache VALUES(?,?,?,0,?)")
            .bind(&id)
            .bind(n)
            .bind(format!("正文 {n} & 示例"))
            .bind(now_ms())
            .execute(a.pool())
            .await
            .unwrap();
    }
    assert!(a.export_book_file(&id, "txt").await.is_err());
    assert!(a.export_book_file(&id, "epub").await.is_err());
    assert!(a.export_chapter(&id, 1).await.is_err());
    assert_eq!(a.device_chapters(&id, win).await.unwrap().len(), 8);
    assert!(a
        .device_chapters(&id, BookWindow { revision: 2, ..win })
        .await
        .is_err());
    a.start_book_download(&id).await.unwrap();
    wait_for_job(&a, &id).await;
    assert_eq!(a.book(&id).await.unwrap().online.unwrap().saved, 10);
    let mut txt = a.export_book_file(&id, "txt").await.unwrap();
    let mut data = String::new();
    txt.file.read_to_string(&mut data).await.unwrap();
    assert!(data.contains("第10回\n\n正文 9 & 示例"));
    let mut epub = a.export_book_file(&id, "epub").await.unwrap();
    let mut data = Vec::new();
    epub.file.read_to_end(&mut data).await.unwrap();
    assert!(data.starts_with(b"PK"));
    {
        let mut zip = zip::ZipArchive::new(std::io::Cursor::new(&data)).unwrap();
        let first = zip.by_index(0).unwrap();
        assert_eq!(first.name(), "mimetype");
        assert_eq!(first.compression(), zip::CompressionMethod::Stored);
    }
    let before = a.shelf(Default::default()).await.unwrap().all;
    let mut temp = a
        .temporary_reading_copy("epub", data.as_slice())
        .await
        .unwrap();
    assert_eq!(temp.header()["title"], meta.book.title);
    assert!(temp
        .next_batch()
        .await
        .unwrap()
        .iter()
        .any(|c| c.text.contains("正文 9 & 示例")));
    assert_eq!(a.shelf(Default::default()).await.unwrap().all, before);
    let mut changed = detail(10);
    changed.chapters[7].locked = true;
    a.apply_directory(&id, 1, &changed).await.unwrap();
    assert!(a.device_chapters(&id, win).await.is_err());
    assert!(a.export_book_file(&id, "epub").await.is_err());
    a.apply_directory(&id, 1, &meta).await.unwrap();
    sqlx::query("UPDATE book_chapter_cache SET body='damaged' WHERE book_id=? AND ordinal=7")
        .bind(&id)
        .execute(a.pool())
        .await
        .unwrap();
    assert!(a.export_book_file(&id, "txt").await.is_err());
    assert!(a.book_chapter(&id, 7).await.is_err());
    assert_eq!(a.book(&id).await.unwrap().online.unwrap().saved, 9);
}

async fn wait_for_job(a: &AppService, id: &str) {
    tokio::time::timeout(std::time::Duration::from_secs(8), async {
        while a.book(id).await.unwrap().online.unwrap().job.is_some() {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn restart_recovers_queued_range_and_never_resumes_manual_pauses_or_stale_revisions() {
    let tmp = tempfile::tempdir().unwrap();
    let a = app(&tmp, "queue").await;
    a.import_sources(serde_json::to_vec(&sample()).unwrap(), true)
        .await
        .unwrap();
    let src = a.book_sources(true).await.unwrap().remove(0);
    a.switch_source(&src.id, true, 1).await.unwrap();
    let id = a
        .store_online(&src.id, 1, &detail(8), None)
        .await
        .unwrap()
        .id;
    for n in 0..8 {
        sqlx::query("INSERT INTO book_chapter_cache VALUES(?,?,?,0,?)")
            .bind(&id)
            .bind(n)
            .bind(format!("章节 {n}"))
            .bind(now_ms())
            .execute(a.pool())
            .await
            .unwrap();
    }
    sqlx::query("INSERT INTO book_download_ranges VALUES(?,2,5)")
        .bind(&id)
        .execute(a.pool())
        .await
        .unwrap();
    sqlx::query("INSERT INTO book_download_jobs(book_id,revision,status,updated_at) VALUES(?,1,'running',1)").bind(&id).execute(a.pool()).await.unwrap();
    sqlx::query("UPDATE online_books SET job='interrupted',owner='stale' WHERE book_id=?")
        .bind(&id)
        .execute(a.pool())
        .await
        .unwrap();
    a.recover_book_downloads().await.unwrap();
    wait_for_job(&a, &id).await;
    assert_eq!(a.book(&id).await.unwrap().online.unwrap().saved, 4);
    let guard = a
        .inner
        .book_sources
        .downloads
        .acquire_many(2)
        .await
        .unwrap();
    a.start_book_download(&id).await.unwrap();
    a.pause_book_download(&id).await.unwrap();
    drop(guard);
    a.recover_book_downloads().await.unwrap();
    assert_eq!(
        a.book(&id)
            .await
            .unwrap()
            .online
            .unwrap()
            .download_status
            .as_deref(),
        Some("paused")
    );
    sqlx::query("UPDATE book_download_jobs SET status='retry',revision=9 WHERE book_id=?")
        .bind(&id)
        .execute(a.pool())
        .await
        .unwrap();
    a.recover_book_downloads().await.unwrap();
    let state = a.book(&id).await.unwrap().online.unwrap();
    assert!(state.job.is_none());
    assert_eq!(state.saved, 4);
    a.clear_book_cache(&id).await.unwrap();
    assert!(a
        .book(&id)
        .await
        .unwrap()
        .online
        .unwrap()
        .download_status
        .is_none());
}

#[tokio::test]
async fn local_copy_and_position_sync_are_version_checked() {
    use crate::modules::books::BookWindow;
    let tmp = tempfile::tempdir().unwrap();
    let a = app(&tmp, "sync").await;
    let input = (1..=140)
        .map(|n| format!("第{n}章 来信\n第{n}封信的内容。\n"))
        .collect::<String>();
    let id = a
        .import_book("来信.txt", None, input.as_bytes())
        .await
        .unwrap()
        .id;
    let w = BookWindow {
        start: 0,
        sections: 140,
        revision: 0,
    };
    let rows = a.device_chapters(&id, w).await.unwrap();
    assert_eq!(rows.len(), 32);
    assert_eq!(rows[31].section, 31);
    assert!(rows[31].text.contains("32"));
    let pos = || Position {
        section: 4,
        fraction: 0.71,
        sections: 140,
    };
    let timestamp = a.merge_book_position(&id, pos(), None).await.unwrap();
    assert!(a.merge_book_position(&id, pos(), None).await.is_err());
    assert!(a
        .merge_book_position(&id, pos(), Some(timestamp))
        .await
        .is_ok());
}

#[tokio::test]
async fn very_long_epub_roundtrip_stays_below_spine_limit_and_keeps_per_chapter_links() {
    use tokio::io::AsyncReadExt;
    let tmp = tempfile::tempdir().unwrap();
    let a = app(&tmp, "volumes").await;
    let input = (1..=10001)
        .map(|n| format!("第{n}章 山谷\n信件 {n}。\n"))
        .collect::<String>();
    let id = a
        .import_book("山谷.txt", None, input.as_bytes())
        .await
        .unwrap()
        .id;
    assert_eq!(a.book(&id).await.unwrap().sections, 10001);
    let start = std::time::Instant::now();
    let mut output = a.export_book_file(&id, "epub").await.unwrap();
    let mut bytes = Vec::new();
    output.file.read_to_end(&mut bytes).await.unwrap();
    let elapsed = start.elapsed();
    let parts = {
        let mut zip = zip::ZipArchive::new(std::io::Cursor::new(&bytes)).unwrap();
        let entries = zip.len();
        assert!(entries < 4200);
        let mut nav = String::new();
        std::io::Read::read_to_string(&mut zip.by_name("EPUB/nav.xhtml").unwrap(), &mut nav)
            .unwrap();
        assert_eq!(nav.matches("#chapter").count(), 10001);
        assert!(nav.contains("part3334.xhtml#chapter10001"));
        entries
    };
    let mut reread = a
        .temporary_reading_copy("epub", bytes.as_slice())
        .await
        .unwrap();
    assert_eq!(reread.header()["sections"], 10001);
    let mut index = 0;
    loop {
        let items = reread.next_batch().await.unwrap();
        if items.is_empty() {
            break;
        }
        for ch in items {
            assert_eq!(ch.section, index);
            index += 1;
            assert_eq!(ch.text.trim(), format!("信件 {index}。"));
        }
    }
    assert_eq!(index, 10001);
    eprintln!(
        "10001 chapters, {parts} ZIP entries, export {elapsed:?}, {} bytes, all chapters verified",
        bytes.len()
    );
}

#[tokio::test]
async fn source_authority_separates_resumable_host_save_device_copy_and_file_exports() {
    let tmp = tempfile::tempdir().unwrap();
    let a = app(&tmp, "rights").await;
    let mut raw = sample();
    raw["meridian"] = json!({"deviceCopy":false,"exportTxt":false});
    a.import_sources(serde_json::to_vec(&raw).unwrap(), true)
        .await
        .unwrap();
    let src = a.book_sources(true).await.unwrap().remove(0);
    let caps = &src.summary.capabilities;
    assert!(
        caps.reader && caps.download && caps.export_epub && !caps.device_copy && !caps.export_txt
    );
    a.switch_source(&src.id, true, 1).await.unwrap();
    let id = a
        .store_online(&src.id, 1, &detail(2), None)
        .await
        .unwrap()
        .id;
    for n in 0..2 {
        sqlx::query("INSERT INTO book_chapter_cache VALUES(?,?,?,1,?)")
            .bind(&id)
            .bind(n)
            .bind(format!("正文 {n}"))
            .bind(now_ms())
            .execute(a.pool())
            .await
            .unwrap();
    }
    let window = a.book(&id).await.unwrap().window(0);
    let headings = a.book_contents(&id, 0, "").await.unwrap();
    assert!(headings
        .iter()
        .all(|h| h.can_save && h.availability == "saved"));
    assert!(a.device_chapters(&id, window).await.is_err());
    assert!(a.export_book_file(&id, "txt").await.is_err());
    assert!(a.export_chapter(&id, 0).await.is_err());
    assert!(a.export_book_file(&id, "epub").await.is_ok());
    let mut replacement = detail(2);
    replacement.chapters[1].locked = true;
    a.apply_directory(&id, 1, &replacement).await.unwrap();
    let summary = a.book(&id).await.unwrap().online.unwrap();
    assert_eq!((summary.saved, summary.cached, summary.locked), (1, 1, 1));
    let toc = a.book_contents(&id, 0, "").await.unwrap();
    assert!(!toc[1].can_save && toc[1].availability == "locked");
    assert!(a.export_book_file(&id, "epub").await.is_err());
}
