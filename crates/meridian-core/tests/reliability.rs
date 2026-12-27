use meridian_core::{models::*, AppService, CoreConfig, CoreError};
use std::fs;
use tempfile::TempDir;
const LOCAL: AccessScope = AccessScope::Local;

async fn open(temp: &TempDir, root: &str) -> AppService {
    let mut config = CoreConfig::new(temp.path().join(root), temp.path().join("state"));
    config.discover_tools = false;
    AppService::new(config).await.unwrap()
}
async fn list(svc: &AppService) -> LibraryResponse {
    svc.list_library(None, None, None, None, 50, 0)
        .await
        .unwrap()
}
async fn tag(svc: &AppService, path: &str) -> Vec<String> {
    svc.get_file_tags(path)
        .await
        .unwrap()
        .tags
        .into_iter()
        .map(|t| t.name)
        .collect()
}

#[tokio::test]
async fn directory_changes_move_tags_and_links_only_for_the_correct_subtree() {
    let temp = TempDir::new().unwrap();
    let svc = open(&temp, "share").await;
    for dir in ["a_1/子", "ab1/子", "a_12/子"] {
        fs::create_dir_all(svc.root().join(dir)).unwrap();
        let file = format!("{dir}/n.txt");
        fs::write(svc.root().join(&file), dir).unwrap();
        svc.add_file_tag(&file, "red").await.unwrap();
    }
    let id:i64=sqlx::query_scalar("INSERT INTO videos(extractor,source_id,title,webpage_url,metadata_json,first_seen_at,last_parsed_at) VALUES('demo','demo','demo','','{}',1,1) RETURNING id").fetch_one(svc.pool()).await.unwrap();
    sqlx::query("INSERT INTO file_links(file_key,file_rel,created_at,video_id) VALUES('a_1/子/n.txt','a_1/子/n.txt',1,?)").bind(id).execute(svc.pool()).await.unwrap();
    svc.rename_entry_scoped(LOCAL, "a_1", "moved")
        .await
        .unwrap();
    assert_eq!(tag(&svc, "moved/子/n.txt").await, ["red"]);
    assert_eq!(
        svc.get_library_item(id).await.unwrap().local_files[0].file_rel,
        "moved/子/n.txt"
    );
    fs::create_dir_all(svc.root().join("a_1/子")).unwrap();
    fs::write(svc.root().join("a_1/子/n.txt"), "other").unwrap();
    assert!(tag(&svc, "a_1/子/n.txt").await.is_empty());
    svc.delete_entry_scoped(LOCAL, "moved").await.unwrap();
    assert!(svc
        .get_library_item(id)
        .await
        .unwrap()
        .local_files
        .is_empty());
    fs::create_dir_all(svc.root().join("moved/子")).unwrap();
    fs::write(svc.root().join("moved/子/n.txt"), "other").unwrap();
    assert!(tag(&svc, "moved/子/n.txt").await.is_empty());
    assert_eq!(tag(&svc, "ab1/子/n.txt").await, ["red"]);
    assert_eq!(tag(&svc, "a_12/子/n.txt").await, ["red"]);
}

#[tokio::test]
async fn identities_survive_switches_and_rescan_but_not_revocation() {
    let temp = TempDir::new().unwrap();
    let a = open(&temp, "a").await;
    fs::write(a.root().join("same.txt"), "original").unwrap();
    a.add_file_tag_scoped(LOCAL, &a.root().join("same.txt").to_string_lossy(), "alpha")
        .await
        .unwrap();
    assert_eq!(tag(&a, "same.txt").await, ["alpha"]);
    let id = list(&a).await.items[0].id;
    a.scan_library().await.unwrap();
    assert_eq!(list(&a).await.items[0].id, id);
    let b = open(&temp, "b").await;
    fs::write(b.root().join("same.txt"), "other").unwrap();
    fs::write(b.root().join("only-b.txt"), "other").unwrap();
    assert!(tag(&b, "same.txt").await.is_empty());
    assert!(b.file_facets().await.unwrap().tags.is_empty());
    assert_eq!(list(&b).await.total, 2);
    assert!(matches!(
        b.get_library_item(id).await,
        Err(CoreError::NotFound(_))
    ));
    b.add_file_tag("same.txt", "beta").await.unwrap();
    let a = open(&temp, "a").await;
    assert_eq!(tag(&a, "same.txt").await, ["alpha"]);
    assert_eq!(list(&a).await.items[0].id, id);
    let extra = temp.path().join("extra");
    fs::create_dir(&extra).unwrap();
    fs::write(extra.join("external.txt"), "extra").unwrap();
    a.update_settings(SettingsPatch {
        remote_roots: Some(vec![SharedRootInput {
            id: Some("fixture".into()),
            path: extra.to_string_lossy().into_owned(),
            name: None,
        }]),
        ..Default::default()
    })
    .await
    .unwrap();
    let ext = list(&a)
        .await
        .items
        .into_iter()
        .find(|item| item.title == "external.txt")
        .unwrap();
    a.update_settings(SettingsPatch {
        remote_roots: Some(vec![]),
        ..Default::default()
    })
    .await
    .unwrap();
    assert!(matches!(
        a.get_library_item(ext.id).await,
        Err(CoreError::NotFound(_))
    ));
    assert_eq!(list(&a).await.total, 1);
}

#[tokio::test]
async fn cancelled_restart_is_idempotent_and_a_second_owner_cannot_recover_live_work() {
    let temp = TempDir::new().unwrap();
    let svc = open(&temp, "root").await;
    sqlx::query("INSERT INTO download_jobs(id,url,title,extractor,source_id,format_key,format_label,format_selector,download_dir,status,output_stem,created_at,updated_at) VALUES('cancel','','d','d','d','x','x','x','','canceled','x',1,1)").execute(svc.pool()).await.unwrap();
    svc.start_background().await.unwrap();
    assert!(svc.list_downloads().await.unwrap().items.is_empty());
    assert_eq!(
        svc.download_history(5).await.unwrap().items[0].status,
        "canceled"
    );
    sqlx::query("INSERT INTO parse_items(id,url,status,queue_seq,created_at,updated_at) VALUES('p','https://example.invalid','parsing',1,1,1)").execute(svc.pool()).await.unwrap();
    let next = open(&temp, "other").await;
    assert!(matches!(
        next.start_background().await,
        Err(CoreError::Conflict(_))
    ));
    assert!(svc
        .handoff_idle(&next, || panic!("must not persist while busy"))
        .await
        .is_err());
    assert_eq!(
        svc.list_parse_items().await.unwrap().items[0].status,
        "parsing"
    );
    svc.shutdown().await;
    next.start_background().await.unwrap();
    assert_eq!(next.download_history(5).await.unwrap().total, 1);
    next.shutdown().await;
}

#[tokio::test]
async fn reads_coalesce_and_partial_name_search_survives_paging() {
    let temp = TempDir::new().unwrap();
    let svc = open(&temp, "root").await;
    for i in 0..125 {
        fs::write(svc.root().join(format!("样本_{i}.txt")), "x").unwrap();
    }
    let (a, b, c, d) = tokio::join!(list(&svc), list(&svc), list(&svc), list(&svc));
    for r in [&b, &c, &d] {
        assert_eq!(a.last_scanned_at, r.last_scanned_at);
    }
    let page = svc
        .list_library(Some("样本_"), None, None, Some("other"), 24, 120)
        .await
        .unwrap();
    assert_eq!((page.total, page.items.len()), (125, 5));
    let first = svc
        .list_library(None, None, None, None, 24, 0)
        .await
        .unwrap();
    assert!(page
        .items
        .iter()
        .all(|p| first.items.iter().all(|f| f.id != p.id)));
}

#[tokio::test]
async fn private_captures_and_pinned_history_have_independent_lifetimes() {
    let temp = TempDir::new().unwrap();
    let svc = open(&temp, "root").await;
    svc.update_clipboard_settings(
        LOCAL,
        ClipboardSettingsPatch {
            max_items: Some(20),
            sharing_enabled: Some(true),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let shared = svc
        .create_clipboard_item(
            LOCAL,
            &ClientIdentity::default(),
            ClipboardCreateRequest {
                text: "same".into(),
                shared: true,
            },
        )
        .await
        .unwrap();
    let private = svc.capture_clipboard_local("same").await.unwrap().unwrap();
    assert!(!private.shared);
    assert_ne!(private.id, shared.id);
    assert_eq!(
        svc.list_clipboard(AccessScope::Remote, None, None)
            .await
            .unwrap()
            .total,
        1
    );
    for i in 0..20 {
        let item = svc
            .capture_clipboard_local(&format!("pinned {i}"))
            .await
            .unwrap()
            .unwrap();
        svc.update_clipboard_item(
            LOCAL,
            &item.id,
            ClipboardUpdateRequest {
                pinned: Some(true),
                shared: None,
            },
        )
        .await
        .unwrap();
    }
    let latest = svc
        .capture_clipboard_local("latest")
        .await
        .unwrap()
        .unwrap();
    assert!(svc
        .list_clipboard(LOCAL, None, None)
        .await
        .unwrap()
        .items
        .iter()
        .any(|item| item.id == latest.id));
}

#[tokio::test]
async fn existing_db_is_backed_up_once_and_only_attributed_to_its_recorded_root() {
    for known in [true, false] {
        let temp = TempDir::new().unwrap();
        let root = temp.path().join("a");
        let state = temp.path().join("state");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&state).unwrap();
        fs::write(root.join("keep.txt"), "alpha").unwrap();
        let db = rusqlite::Connection::open(state.join("meridian.sqlite")).unwrap();
        db.execute_batch("CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL,updated_at INTEGER NOT NULL);
            CREATE TABLE tags(id INTEGER PRIMARY KEY,name TEXT NOT NULL,key TEXT UNIQUE,color TEXT,created_at INTEGER);
            CREATE TABLE file_tags(file_key TEXT,tag_id INTEGER,file_rel TEXT,created_at INTEGER,PRIMARY KEY(file_key,tag_id));
            INSERT INTO tags VALUES(1,'original','original','#ffffff',1);
            INSERT INTO file_tags VALUES('keep.txt',1,'keep.txt',1);").unwrap();
        if known {
            db.execute(
                "INSERT INTO settings VALUES('desktop_root_dir',?1,1)",
                [root.to_string_lossy()],
            )
            .unwrap();
        }
        drop(db);
        let b = open(&temp, "b").await;
        fs::write(b.root().join("keep.txt"), "other").unwrap();
        assert!(tag(&b, "keep.txt").await.is_empty());
        let a = open(&temp, "a").await;
        assert_eq!(!tag(&a, "keep.txt").await.is_empty(), known);
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM file_tags")
            .fetch_one(a.pool())
            .await
            .unwrap();
        assert_eq!(count, 1);
        let snapshots = fs::read_dir(&state)
            .unwrap()
            .flatten()
            .filter(|e| {
                e.file_name()
                    .to_string_lossy()
                    .starts_with("before-root-migration-")
            })
            .collect::<Vec<_>>();
        assert_eq!(snapshots.len(), 1);
        let old = rusqlite::Connection::open(snapshots[0].path()).unwrap();
        assert_eq!(
            old.query_row("SELECT COUNT(*) FROM file_tags", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            1
        );
    }
}

#[tokio::test]
async fn failed_stream_and_stale_settings_preserve_existing_data() {
    use tokio::io::AsyncRead;
    struct Broken;
    impl AsyncRead for Broken {
        fn poll_read(
            self: std::pin::Pin<&mut Self>,
            _: &mut std::task::Context<'_>,
            _: &mut tokio::io::ReadBuf<'_>,
        ) -> std::task::Poll<std::io::Result<()>> {
            std::task::Poll::Ready(Err(std::io::ErrorKind::ConnectionReset.into()))
        }
    }
    let temp = TempDir::new().unwrap();
    let svc = open(&temp, "root").await;
    fs::write(svc.root().join("old.txt"), "original").unwrap();
    assert!(svc
        .upload_stream_scoped(LOCAL, "", "old.txt", true, Broken)
        .await
        .is_err());
    assert_eq!(
        fs::read_to_string(svc.root().join("old.txt")).unwrap(),
        "original"
    );
    assert!(!fs::read_dir(svc.root()).unwrap().flatten().any(|e| e
        .file_name()
        .to_string_lossy()
        .starts_with(".meridian-upload-")));
    let settings = svc.settings().await.unwrap();
    let patch = SettingsPatch {
        max_concurrent_downloads: Some(8),
        expected_defaults: Some((
            settings.max_concurrent_downloads,
            settings.default_download_dir,
        )),
        ..Default::default()
    };
    svc.update_settings(patch.clone()).await.unwrap();
    assert!(matches!(
        svc.update_settings(patch).await,
        Err(CoreError::Conflict(_))
    ));
}

#[tokio::test]
async fn pending_metadata_intent_recovers_after_disk_rename() {
    let temp = TempDir::new().unwrap();
    let svc = open(&temp, "root").await;
    fs::write(svc.root().join("a.txt"), "hello").unwrap();
    svc.add_file_tag("a.txt", "keep").await.unwrap();
    sqlx::query("INSERT INTO file_operations(id,root_id,old_path,new_path) VALUES('pending',(SELECT id FROM active_root),'a.txt','b.txt')").execute(svc.pool()).await.unwrap();
    fs::rename(svc.root().join("a.txt"), svc.root().join("b.txt")).unwrap();
    let next = open(&temp, "root").await;
    next.start_background().await.unwrap();
    assert_eq!(tag(&next, "b.txt").await, ["keep"]);
    next.shutdown().await;
}

#[tokio::test]
async fn virtual_prefix_conflicts_cannot_erase_remote_associations() {
    let temp = TempDir::new().unwrap();
    let svc = open(&temp, "share").await;
    let extra = temp.path().join("extra");
    fs::create_dir(&extra).unwrap();
    fs::write(extra.join("t.txt"), "data").unwrap();
    svc.update_settings(SettingsPatch {
        remote_roots: Some(vec![SharedRootInput {
            id: Some("x".into()),
            name: None,
            path: extra.to_string_lossy().into(),
        }]),
        ..Default::default()
    })
    .await
    .unwrap();
    svc.add_file_tag("@root/x/t.txt", "keep").await.unwrap();
    svc.create_folder_scoped(LOCAL, "", "folder").await.unwrap();
    let detail = list(&svc).await.items[0].id;
    for name in ["@root", "@RoOt", "@locations"] {
        assert!(svc
            .rename_entry_scoped(LOCAL, "folder", name)
            .await
            .is_err());
        assert!(svc.create_folder_scoped(LOCAL, "", name).await.is_err());
    }
    fs::create_dir(svc.root().join("@root")).unwrap();
    assert!(svc.delete_entry_scoped(LOCAL, "@root").await.is_err());
    assert!(svc
        .delete_entry_scoped(LOCAL, &svc.root().join("@root").to_string_lossy())
        .await
        .is_err());
    assert_eq!(tag(&svc, "@root/x/t.txt").await, ["keep"]);
    assert!(svc.get_library_item(detail).await.is_ok());
}

#[tokio::test]
async fn preflight_cannot_restore_revoked_access_on_handoff() {
    let temp = TempDir::new().unwrap();
    let svc = open(&temp, "original").await;
    svc.start_background().await.unwrap();
    let extra = temp.path().join("extra");
    fs::create_dir(&extra).unwrap();
    svc.update_settings(SettingsPatch {
        remote_roots: Some(vec![SharedRootInput {
            id: Some("x".into()),
            name: None,
            path: extra.to_string_lossy().into(),
        }]),
        ..Default::default()
    })
    .await
    .unwrap();
    let next = open(&temp, "replacement").await;
    assert_eq!(next.settings().await.unwrap().remote_roots.len(), 1);
    let revoke = SettingsPatch {
        remote_roots: Some(vec![]),
        ..Default::default()
    };
    svc.update_settings(revoke.clone()).await.unwrap();
    svc.handoff_idle(&next, || Ok(())).await.unwrap();
    assert!(next.settings().await.unwrap().remote_roots.is_empty());
    assert!(next.list_files("@root/x", None, None, None).await.is_err());
    assert!(svc.update_settings(revoke).await.is_err());
    next.shutdown().await;
}

#[tokio::test]
async fn legacy_scan_only_database_never_exposes_unknown_old_paths() {
    let temp = TempDir::new().unwrap();
    let state = temp.path().join("state");
    fs::create_dir(&state).unwrap();
    let conn = rusqlite::Connection::open(state.join("meridian.sqlite")).unwrap();
    conn.execute_batch("CREATE TABLE library_files(id INTEGER PRIMARY KEY AUTOINCREMENT,path TEXT UNIQUE,file_name TEXT,category TEXT,file_kind TEXT,size INTEGER,modified_at INTEGER,scanned_at INTEGER);
        INSERT INTO library_files VALUES(1,'old-only.txt','old-only.txt','other','text',1,1,1)").unwrap();
    drop(conn);
    let svc = open(&temp, "new").await;
    let active: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM library_files WHERE root_id=(SELECT id FROM active_root)",
    )
    .fetch_one(svc.pool())
    .await
    .unwrap();
    assert_eq!(active, 0);
    // Exceed the scan depth to exercise partial-scan preservation without 5001 files.
    fs::create_dir_all(svc.root().join("d/".repeat(18))).unwrap();
    let response = list(&svc).await;
    assert!(response.truncated);
    assert_eq!(response.total, 0);
    assert!(matches!(
        svc.get_library_item(-1).await,
        Err(CoreError::NotFound(_))
    ));
}

#[tokio::test]
async fn interrupted_replacement_repairs_history_and_tags_without_replaying_a_rename() {
    for already_moved in [false, true] {
        let temp = TempDir::new().unwrap();
        let svc = open(&temp, "root").await;
        let old = "片名.mp4";
        let new = "片名 (2).mp4";
        fs::write(svc.root().join(old), b"old").unwrap();
        fs::write(svc.root().join(new), b"new").unwrap();
        svc.add_file_tag(new, "kept").await.unwrap();
        sqlx::query("INSERT INTO download_history (id,url,title,extractor,source_id,format_key,format_label,format_selector,download_dir,status,output_stem,file_name,file_rel,replace_path,created_at,updated_at)
            VALUES('swap','demo','title','test','1','best','best','best','','done','name',?1,?1,?2,1,1)")
            .bind(new).bind(old).execute(svc.pool()).await.unwrap();
        sqlx::query("INSERT INTO file_operations(id,root_id,old_path,new_path,replacement_job_id) VALUES('op',(SELECT id FROM active_root),?,?,'swap')")
            .bind(new).bind(old).execute(svc.pool()).await.unwrap();
        if already_moved {
            fs::rename(svc.root().join(new), svc.root().join(old)).unwrap();
        }
        let next = open(&temp, "root").await;
        next.start_background().await.unwrap();
        let expected = if already_moved { old } else { new };
        let item = next.download_history(1).await.unwrap().items.pop().unwrap();
        assert_eq!(item.file_name.as_deref(), Some(expected));
        assert_eq!(item.file_rel.as_deref(), Some(expected));
        assert_eq!(tag(&next, expected).await, ["kept"]);
        assert_eq!(
            fs::read(next.root().join(old)).unwrap(),
            if already_moved { b"new" } else { b"old" }
        );
        assert_eq!(next.root().join(new).exists(), !already_moved);
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM file_operations")
                .fetch_one(next.pool())
                .await
                .unwrap(),
            0
        );
        next.shutdown().await;
    }
}

#[tokio::test]
async fn library_snapshot_remains_available_on_failure_and_a_retry_clears_the_error() {
    let temp = TempDir::new().unwrap();
    let svc = open(&temp, "share").await;
    fs::write(svc.root().join("old.txt"), "old").unwrap();
    let original = list(&svc).await.items[0].id;
    sqlx::query("CREATE TRIGGER fail_batch BEFORE INSERT ON library_files BEGIN SELECT RAISE(ABORT,'fixture'); END").execute(svc.pool()).await.unwrap();
    fs::write(svc.root().join("new.txt"), "new").unwrap();
    assert!(svc.scan_library().await.is_err());
    let snapshot = svc
        .library_snapshot(None, None, None, None, 10, 0)
        .await
        .unwrap();
    assert_eq!(snapshot.items[0].id, original);
    assert!(snapshot.scan.error.is_some());
    assert!(!snapshot.scan.running);
    sqlx::query("DROP TRIGGER fail_batch")
        .execute(svc.pool())
        .await
        .unwrap();
    let result = svc.scan_library().await.unwrap();
    assert_eq!(result.files, 2);
    assert!(svc.library_scan_progress().error.is_none());
    assert!(list(&svc).await.items.iter().any(|i| i.id == original));
    svc.shutdown().await;
}

#[tokio::test]
async fn shutdown_interrupts_an_inflight_library_scan_and_refuses_more_work() {
    let temp = TempDir::new().unwrap();
    let svc = open(&temp, "share").await;
    fs::write(svc.root().join("test.mp4"), "123").unwrap();
    let tx = svc.pool().begin_with("BEGIN IMMEDIATE").await.unwrap();
    assert!(svc.request_library_scan(false).unwrap().running);
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        while svc.library_scan_progress().total_files.is_none() {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        svc.shutdown().await;
    })
    .await
    .unwrap();
    assert!(!svc.library_scan_progress().running);
    assert!(svc.request_library_scan(true).is_err());
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn changes_during_a_library_walk_are_coalesced_into_a_followup_pass() {
    let temp = TempDir::new().unwrap();
    let svc = open(&temp, "share").await;
    fs::write(svc.root().join("first.txt"), "initial").unwrap();
    let tx = svc.pool().begin_with("BEGIN IMMEDIATE").await.unwrap();
    let first = svc.request_library_scan(false).unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        while svc.library_scan_progress().total_files.is_none() {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(svc.library_scan_progress().total_files, Some(1));
    for name in ["incoming", "later"] {
        svc.create_folder_scoped(LOCAL, "", name).await.unwrap();
        fs::write(svc.root().join(name).join("new.txt"), "arrived").unwrap();
    }
    tx.rollback().await.unwrap();
    let result = svc.ensure_library_scanned().await.unwrap();
    assert_eq!(result.files, 3);
    assert_eq!(svc.library_scan_progress().run_id, first.run_id + 1);
    assert_eq!(list(&svc).await.total, 3);
    svc.shutdown().await;
}

#[tokio::test]
async fn startup_snapshot_excludes_a_root_removed_while_offline() {
    let temp = TempDir::new().unwrap();
    let svc = open(&temp, "share").await;
    fs::write(svc.root().join("public.txt"), "public").unwrap();
    let extra = temp.path().join("extra");
    fs::create_dir(&extra).unwrap();
    fs::write(extra.join("private.txt"), "private").unwrap();
    svc.update_settings(SettingsPatch {
        remote_roots: Some(vec![SharedRootInput {
            id: Some("previous".into()),
            name: None,
            path: extra.to_string_lossy().into_owned(),
        }]),
        ..Default::default()
    })
    .await
    .unwrap();
    let old = list(&svc).await;
    let removed = old
        .items
        .iter()
        .find(|item| item.title == "private.txt")
        .unwrap()
        .id;
    svc.shutdown().await;
    sqlx::query("DELETE FROM remote_roots WHERE id='previous'")
        .execute(svc.pool())
        .await
        .unwrap();
    let next = open(&temp, "share").await;
    let cached = next
        .library_snapshot(None, None, None, None, 24, 0)
        .await
        .unwrap();
    assert_eq!(cached.scan.run_id, 0);
    assert_eq!(cached.total, 1);
    assert_eq!(cached.items[0].title, "public.txt");
    assert!(matches!(
        next.get_library_item(removed).await,
        Err(CoreError::NotFound(_))
    ));
    next.shutdown().await;
}

#[tokio::test]
async fn indexing_beyond_5000_and_file_edits_do_not_repeat_the_walk() {
    let temp = TempDir::new().unwrap();
    let svc = open(&temp, "share").await;
    for i in 0..5003 {
        fs::write(svc.root().join(format!("file-{i}.txt")), b"x").unwrap();
    }
    let first = svc.scan_library().await.unwrap();
    assert_eq!(first.files, 5003);
    assert!(!first.truncated);
    let run = svc.library_scan_progress().run_id;
    let id = |path: &'static str| {
        sqlx::query_scalar::<_, i64>("SELECT id FROM library_files WHERE path=?")
            .bind(path)
            .fetch_one(svc.pool())
    };
    let unchanged = id("file-7.txt").await.unwrap();
    svc.upload_file_scoped(LOCAL, "", "new.txt", false, vec![1])
        .await
        .unwrap();
    assert_eq!(list(&svc).await.total, 5004);
    let added = id("new.txt").await.unwrap();
    svc.upload_file_scoped(LOCAL, "", "new.txt", true, vec![1; 42])
        .await
        .unwrap();
    assert_eq!(id("new.txt").await.unwrap(), added);
    let entry = svc.get_library_item(-added).await.unwrap();
    assert_eq!(entry.file_size, Some(42));
    svc.rename_entry_scoped(LOCAL, "new.txt", "renamed.png")
        .await
        .unwrap();
    assert!(id("new.txt").await.is_err());
    assert_eq!(
        svc.list_library(None, None, None, Some("image"), 10, 0)
            .await
            .unwrap()
            .total,
        1
    );
    svc.delete_entry_scoped(LOCAL, "renamed.png").await.unwrap();
    assert_eq!(list(&svc).await.total, 5003);
    assert_eq!(svc.library_scan_progress().run_id, run);
    fs::remove_file(svc.root().join("file-99.txt")).unwrap();
    fs::write(svc.root().join("outside.txt"), b"outside").unwrap();
    assert_eq!(svc.scan_library().await.unwrap().files, 5003);
    assert!(id("outside.txt").await.is_ok());
    assert!(id("file-99.txt").await.is_err());
    assert_eq!(id("file-7.txt").await.unwrap(), unchanged);
    svc.shutdown().await;
}

#[tokio::test]
async fn durable_upload_recovers_confirmed_bytes_and_is_scoped_to_owner_and_root() {
    use meridian_core::modules::files::uploads::{UploadCaller, UploadSpec};
    use sha2::{Digest, Sha256};
    let temp = TempDir::new().unwrap();
    let caller = UploadCaller {
        scope: AccessScope::Remote,
        device: Some("a".into()),
        peer: None,
    };
    let mut data = vec![11u8; 4 * 1024 * 1024];
    data.extend_from_slice(b"tail");
    let spec = || UploadSpec {
        path: String::new(),
        name: "视频.mov".into(),
        size: data.len() as u64,
        sha256: hex::encode(Sha256::digest(&data)),
    };
    let svc = open(&temp, "share").await;
    let session = svc.start_upload(caller.clone(), spec()).await.unwrap();
    let id = session.id;
    let chunk = session.chunk_bytes as usize;
    let send = || svc.upload_chunk(caller.clone(), id, 0, &data[..chunk]);
    let (a, b) = tokio::join!(send(), send());
    assert_ne!(a.is_ok(), b.is_ok());
    assert!(svc.finish_upload(caller.clone(), id).await.is_err());
    assert_eq!(list(&svc).await.total, 0);
    assert!(!svc.root().join("视频.mov").exists());
    let stage = temp
        .path()
        .join("state/.meridian-uploads")
        .join(format!("{id}.part"));
    // Simulate loss of power between writing the file and the SQLite commit.
    std::fs::OpenOptions::new()
        .write(true)
        .open(&stage)
        .unwrap()
        .set_len(data.len() as u64 + 77)
        .unwrap();
    svc.shutdown().await;
    drop(svc);
    let other = open(&temp, "elsewhere").await;
    assert!(other.cancel_upload(caller.clone(), id).await.is_err());
    other.shutdown().await;
    drop(other);
    let svc = open(&temp, "share").await;
    let resumed = svc.start_upload(caller.clone(), spec()).await.unwrap();
    assert_eq!(resumed.id, id);
    assert_eq!(resumed.offset, chunk as u64);
    let other = UploadCaller {
        device: Some("another".into()),
        ..caller.clone()
    };
    assert!(svc.cancel_upload(other, id).await.is_err());
    let tail = || svc.upload_chunk(caller.clone(), id, resumed.offset, &data[chunk..]);
    tail().await.unwrap();
    assert!(tail().await.is_err());
    let done = svc.finish_upload(caller.clone(), id).await.unwrap();
    assert_eq!(done.size, data.len() as u64);
    assert_eq!(
        svc.finish_upload(caller.clone(), id)
            .await
            .unwrap()
            .modified_at,
        done.modified_at
    );
    assert!(svc
        .start_upload(caller.clone(), spec())
        .await
        .unwrap()
        .result
        .is_some());
    assert_eq!(fs::read(svc.root().join("视频.mov")).unwrap(), data);
    assert!(!stage.exists());
    assert_eq!(list(&svc).await.total, 1);
    svc.shutdown().await;
}

#[tokio::test]
async fn expired_upload_drops_partial_data_and_reserves_a_fresh_session() {
    use meridian_core::modules::files::uploads::{UploadCaller, UploadSpec};
    let temp = TempDir::new().unwrap();
    let svc = open(&temp, "share").await;
    let caller = UploadCaller {
        scope: AccessScope::Remote,
        device: Some("paired".into()),
        peer: None,
    };
    let spec = || UploadSpec {
        path: String::new(),
        name: "clip.mov".into(),
        size: 3,
        sha256: "0".repeat(64),
    };
    let first = svc.start_upload(caller.clone(), spec()).await.unwrap().id;
    svc.upload_chunk(caller.clone(), first, 0, &b"abc"[..])
        .await
        .unwrap();
    let part = temp
        .path()
        .join("state/.meridian-uploads")
        .join(format!("{first}.part"));
    assert!(part.is_file());
    sqlx::query("UPDATE upload_sessions SET touched=0")
        .execute(svc.pool())
        .await
        .unwrap();
    let next = svc.start_upload(caller.clone(), spec()).await.unwrap();
    assert_ne!(first, next.id);
    assert_eq!(next.offset, 0);
    assert!(!part.exists());
    assert!(!svc.root().join("clip.mov").exists());
    svc.cancel_upload(caller, next.id).await.unwrap();
    svc.shutdown().await;
}
