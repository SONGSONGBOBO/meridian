#![cfg(feature = "library")]
use meridian_core::{models::*, AppService, CoreConfig};
use std::{fs, path::Path};
use tempfile::TempDir;

async fn service(tmp: &TempDir) -> AppService {
    let mut config = CoreConfig::new(tmp.path().join("share"), tmp.path().join("state"));
    config.discover_tools = false;
    AppService::new(config).await.unwrap()
}

async fn archive(svc: &AppService, title: &str, paths: &[&str]) -> i64 {
    let id = sqlx::query_scalar("INSERT INTO videos(extractor,source_id,title,uploader,webpage_url,
        metadata_json,first_seen_at,last_parsed_at) VALUES('demo',?1,?1,'Owner','','{}',1,100) RETURNING id")
        .bind(title).fetch_one(svc.pool()).await.unwrap();
    for path in paths {
        sqlx::query(
            "INSERT INTO file_links(root_id,video_id,file_key,file_rel,created_at)
            VALUES((SELECT id FROM active_root),?1,?2,?2,1)",
        )
        .bind(id)
        .bind(path)
        .execute(svc.pool())
        .await
        .unwrap();
    }
    id
}

fn playable() -> LibraryFilter<'static> {
    LibraryFilter {
        playable_only: true,
        category: Some("video"),
        ..Default::default()
    }
}

fn modified(path: &Path) -> i64 {
    fs::metadata(path)
        .unwrap()
        .modified()
        .unwrap()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
}

#[tokio::test]
async fn offsets_count_only_readable_entries_across_batches_and_equal_timestamps() {
    let tmp = TempDir::new().unwrap();
    let svc = service(&tmp).await;
    for path in ["Z.mp4", "a.MKV", "cover.jpg", "clip.webm"] {
        fs::write(svc.root().join(path), b"video").unwrap();
    }
    let one = archive(&svc, "First", &["Z.mp4", "a.MKV", "cover.jpg", "gone.mp4"]).await;
    let two = archive(&svc, "Second", &["clip.webm"]).await;
    archive(&svc, "No files", &[]).await;
    archive(&svc, "Audio only", &["sound.mp3"]).await;
    fs::write(svc.root().join("sound.mp3"), b"audio").unwrap();
    for i in 0..40 {
        archive(&svc, &format!("Missing {i}"), &[&format!("missing{i}.mp4")]).await;
    }
    for i in 0..70 {
        fs::write(svc.root().join(format!("scan-{i}.mp4")), b"original").unwrap();
    }
    svc.scan_library().await.unwrap();
    sqlx::query("UPDATE library_files SET modified_at=100")
        .execute(svc.pool())
        .await
        .unwrap();
    fs::remove_file(svc.root().join("scan-1.mp4")).unwrap();
    let mut expected = vec![two, one];
    expected.extend(
        sqlx::query_scalar::<_, i64>(
            "SELECT -id FROM library_files WHERE path<>'scan-1.mp4' ORDER BY library_files.id",
        )
        .fetch_all(svc.pool())
        .await
        .unwrap(),
    );
    assert_eq!(expected.len(), 71);
    let mut ids = Vec::new();
    for offset in [0, 24, 48, 72] {
        let page = svc
            .library_snapshot_filtered(playable(), 24, offset)
            .await
            .unwrap();
        ids.extend(page.items.iter().map(|item| item.id));
        assert_eq!(
            page.items.len(),
            24.min(71usize.saturating_sub(offset as usize))
        );
        assert_eq!(page.total > offset + page.items.len() as u32, offset < 48);
        if offset == 0 {
            assert!(page.total < 71);
            assert_eq!(page.total_is_exact, Some(false));
            let files = &page.items[1].local_files;
            assert_eq!(
                files
                    .iter()
                    .map(|f| f.file_name.as_str())
                    .collect::<Vec<_>>(),
                ["a.MKV", "Z.mp4"]
            );
            assert_eq!(files[0].size, Some(5));
            assert_eq!(
                files[0].modified_at,
                Some(modified(&svc.root().join("a.MKV")))
            );
        }
        if offset >= 48 {
            assert_eq!(page.total, 71);
            assert_eq!(page.total_is_exact, Some(true));
        }
    }
    assert_eq!(ids, expected);
    let query = LibraryFilter {
        q: Some("FIRST"),
        uploader: Some("Owner"),
        extractor: Some("DEMO"),
        ..playable()
    };
    let page = svc.library_snapshot_filtered(query, 1, 0).await.unwrap();
    assert_eq!(page.total, 1);
    assert_eq!(page.items[0].id, one);
    let ordinary = svc
        .library_snapshot(None, None, None, Some("video"), 1, 0)
        .await
        .unwrap();
    assert_eq!(ordinary.total, 114);
    assert_eq!(ordinary.total_is_exact, None);
    let detail = svc.get_library_item(one).await.unwrap();
    assert_eq!(detail.local_files.len(), 4);
    assert_eq!(
        detail.local_files[0].modified_at,
        page.items[0].local_files[0].modified_at
    );
    svc.shutdown().await;
}

#[tokio::test]
async fn checks_current_shares_and_file_versions_even_with_a_stale_index() {
    let tmp = TempDir::new().unwrap();
    let svc = service(&tmp).await;
    let extra = tmp.path().join("extra");
    fs::create_dir(&extra).unwrap();
    fs::write(extra.join("linked.mp4"), b"link").unwrap();
    fs::write(extra.join("scan.mp4"), b"scan").unwrap();
    svc.update_settings(SettingsPatch {
        remote_roots: Some(vec![SharedRootInput {
            id: Some("extra".into()),
            name: None,
            path: extra.to_string_lossy().into_owned(),
        }]),
        ..Default::default()
    })
    .await
    .unwrap();
    let link = archive(&svc, "Shared", &["@root/extra/linked.mp4"]).await;
    let outside = tmp.path().join("outside.mp4");
    fs::write(&outside, b"private").unwrap();
    fs::create_dir(svc.root().join(".meridian-uploads")).unwrap();
    fs::write(svc.root().join(".meridian-uploads/private.mp4"), b"private").unwrap();
    fs::write(svc.root().join("empty.mp4"), b"").unwrap();
    fs::create_dir(svc.root().join("dir.mp4")).unwrap();
    #[cfg(windows)]
    let _deny_read = {
        use std::os::windows::fs::OpenOptionsExt;
        let path = svc.root().join("locked.mp4");
        fs::write(&path, b"locked").unwrap();
        fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(path)
            .unwrap()
    };
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, svc.root().join("escape.mp4")).unwrap();
    archive(
        &svc,
        "Blocked",
        &[
            "../outside.mp4",
            &outside.to_string_lossy(),
            "dir.mp4",
            "locked.mp4",
            "escape.mp4",
            "@root/extra/../outside.mp4",
            ".meridian-uploads/private.mp4",
        ],
    )
    .await;
    svc.scan_library().await.unwrap();
    fs::write(extra.join("scan.mp4"), b"changed").unwrap();
    sqlx::query("UPDATE library_files SET modified_at=1")
        .execute(svc.pool())
        .await
        .unwrap();
    let page = svc
        .library_snapshot_filtered(playable(), 24, 0)
        .await
        .unwrap();
    assert_eq!(page.total, 2);
    assert_eq!(page.items[0].id, link);
    assert_eq!(
        page.items[0].local_files[0].file_rel,
        "@root/extra/linked.mp4"
    );
    let file = &page.items[1];
    assert_eq!(file.origin, "file");
    assert_eq!(file.file_rel.as_deref(), Some("@root/extra/scan.mp4"));
    assert_eq!(file.file_size, Some(7));
    assert_eq!(file.local_files[0].size, file.file_size);
    assert_eq!(
        file.file_modified_at,
        Some(modified(&extra.join("scan.mp4")))
    );
    assert_eq!(file.local_files[0].modified_at, file.file_modified_at);
    fs::remove_file(extra.join("linked.mp4")).unwrap();
    let page = svc
        .library_snapshot_filtered(playable(), 24, 0)
        .await
        .unwrap();
    assert_eq!(page.total, 1);
    assert_eq!(page.items[0].origin, "file");
    fs::write(extra.join("linked.mp4"), b"link").unwrap();
    svc.update_settings(SettingsPatch {
        remote_roots: Some(vec![]),
        ..Default::default()
    })
    .await
    .unwrap();
    assert_eq!(
        svc.library_snapshot_filtered(playable(), 24, 0)
            .await
            .unwrap()
            .total,
        0
    );
    svc.shutdown().await;
}
