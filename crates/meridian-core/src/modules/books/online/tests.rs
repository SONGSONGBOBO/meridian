use super::*;
use crate::modules::books::{Bookmark, Position};
use crate::CoreConfig;
use serde_json::json;

async fn app(tmp: &tempfile::TempDir, root: &str) -> AppService {
    let mut config = CoreConfig::new(tmp.path().join(root), tmp.path().join("data"));
    config.discover_tools = false;
    AppService::new(config).await.unwrap()
}

fn sample() -> Value {
    serde_json::from_str(include_str!(
        "../../../../../meridian-book-source/examples/wikisource.json"
    ))
    .unwrap()
}

fn detail(n: usize) -> Detail {
    Detail {
        book: Entry {
            url: "https://zh.wikisource.org/wiki/测试".into(),
            title: "测试".into(),
            author: "甲".into(),
            intro: String::new(),
            latest: String::new(),
        },
        files: vec![],
        chapters: (0..n)
            .map(|i| Link {
                title: format!("第{}回", i + 1),
                url: format!("https://zh.wikisource.org/wiki/{i}"),
            })
            .collect(),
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
