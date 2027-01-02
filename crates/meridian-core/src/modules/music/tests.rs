use super::*;
use crate::CoreConfig;
use std::fs;

async fn service(temp: &tempfile::TempDir, root: &str) -> AppService {
    let mut cfg = CoreConfig::new(temp.path().join(root), temp.path().join("data"));
    cfg.discover_tools = false;
    AppService::new(cfg).await.unwrap()
}
fn wav() -> Vec<u8> {
    let mut w = b"RIFF".to_vec();
    w.extend(16036u32.to_le_bytes());
    w.extend(b"WAVEfmt ");
    w.extend(16u32.to_le_bytes());
    w.extend([1, 0, 1, 0]);
    w.extend(8000u32.to_le_bytes());
    w.extend(16000u32.to_le_bytes());
    w.extend([2, 0, 16, 0]);
    w.extend(b"data");
    w.extend(16000u32.to_le_bytes());
    w.resize(16044, 0);
    w
}
async fn run(scan: &Scan, s: &AppService) -> scan::Status {
    scan.start(s.clone(), None).unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(8), async {
        while scan.status().running {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let result = scan.status();
    assert!(result.error.is_none(), "{:?}", result.error);
    result
}

#[tokio::test]
async fn catalog_is_incremental_searchable_and_scoped() {
    let tmp = tempfile::tempdir().unwrap();
    let s = service(&tmp, "one").await;
    let folder = s.root().join("音乐");
    fs::create_dir_all(folder.join("唱片")).unwrap();
    let song = folder.join("唱片").join("李一 - 海上月光.wav");
    fs::write(&song, wav()).unwrap();
    fs::write(song.with_extension("lrc"), "[00:01]一").unwrap();
    fs::write(folder.join("Ｂlue - Noon.wav"), wav()).unwrap();
    fs::write(folder.join("无关.txt"), "none").unwrap();
    fs::create_dir(folder.join(".meridian-downloads")).unwrap();
    fs::write(
        folder.join(".meridian-downloads").join("private.wav"),
        wav(),
    )
    .unwrap();
    assert!(s.music_add_folder("../".into()).await.is_err());
    assert!(s.music_add_folder("@locations".into()).await.is_err());
    let id = s.music_add_folder("音乐".into()).await.unwrap();
    assert!(s.music_add_folder("音乐/唱片".into()).await.is_err());
    let scan = Scan::default();
    let plan: Vec<(i64, i64, i64, String)> =
        sqlx::query_as("EXPLAIN QUERY PLAN DELETE FROM music_terms WHERE track = ?")
            .bind(1)
            .fetch_all(s.pool())
            .await
            .unwrap();
    assert!(
        plan.iter().any(|p| p.3.contains("music_terms_by_track")),
        "{plan:?}"
    );
    assert_eq!(run(&scan, &s).await.updated, 2);
    assert_eq!(run(&scan, &s).await.updated, 0);
    assert_eq!(s.music_collection(true).await.unwrap().count, 2);
    for word in ["v", "a", "w", "l", "专"] {
        let hits = s
            .music_page(Browse {
                q: word.to_owned(),
                ..Default::default()
            })
            .await
            .unwrap();
        let expected = match word {
            "v" | "a" | "w" => 2,
            "l" => 1,
            _ => 0,
        };
        assert_eq!(hits.items.len(), expected, "{word}");
    }
    for group in ["albums", "artists"] {
        let rows = s
            .music_page(Browse {
                group: group.to_owned(),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(rows.items.len(), 2);
        assert!(rows.items.iter().all(|r| r.count == Some(1)));
    }
    let page = s
        .music_page(Browse {
            limit: Some(1),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(page.more);
    assert_eq!(page.items.len(), 1);
    for word in ["月", "上月", "海上月光", "李一", "唱片", "blue", "Noon"] {
        let page = s
            .music_page(Browse {
                q: word.to_owned(),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(page.items.len(), 1, "{word}");
    }
    assert!(s
        .music_page(Browse {
            q: "上月火".into(),
            ..Default::default()
        })
        .await
        .unwrap()
        .items
        .is_empty());
    let page = s
        .music_page(Browse {
            q: "海上".into(),
            ..Default::default()
        })
        .await
        .unwrap();
    let t = &page.items[0];
    assert_eq!(t.song.artist, "李一");
    assert_eq!(t.song.title, "海上月光");
    let tid = t.id.parse().unwrap();
    let (_, path) = s.music_file(tid, Some(&t.version)).await.unwrap();
    assert!(verify_audio(&path));
    assert_eq!(
        s.music_lyrics(path).await.unwrap().as_deref(),
        Some("[00:01]一")
    );
    let other = service(&tmp, "two").await;
    assert!(other.music_file(tid, None).await.is_err());
    assert_eq!(other.music_collection(true).await.unwrap().count, 0);
    assert!(other.music_remove_folder(&id).await.is_err());
    fs::write(&song, b"changed").unwrap();
    assert!(s.music_file(tid, Some(&t.version)).await.is_err());
    assert_eq!(run(&scan, &s).await.updated, 1);
    fs::remove_file(&song).unwrap();
    run(&scan, &s).await;
    assert_eq!(s.music_collection(true).await.unwrap().count, 1);
    s.music_remove_folder(&id).await.unwrap();
    assert!(folder.join("Ｂlue - Noon.wav").is_file());
    assert_eq!(s.music_collection(true).await.unwrap().count, 0);
    assert_eq!(
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM music_terms")
            .fetch_one(s.pool())
            .await
            .unwrap(),
        0
    );
    other.shutdown().await;
    s.shutdown().await;
}

#[tokio::test]
async fn malformed_files_are_not_accepted_as_completed_downloads() {
    let tmp = tempfile::tempdir().unwrap();
    let file = tmp.path().join("oops.mp3");
    fs::write(&file, b"<!doctype html><title>login</title>").unwrap();
    assert!(!verify_audio(&file));
    assert!(thumbnail(b"bad", 120).is_err());
    assert_eq!(normalized("  ＦＯＯ  B  "), "foo b");
}

#[tokio::test]
async fn watching_is_opt_in_and_detects_changes_without_scanning_other_folders() {
    let dir = tempfile::tempdir().unwrap();
    let s = service(&dir, "watched").await;
    let music = s.root().join("songs");
    fs::create_dir_all(&music).unwrap();
    let id = s.music_add_folder("songs".into()).await.unwrap();
    let config = s.music_collection(true).await.unwrap();
    let watch = Monitor::default();
    let scan = Scan::default();
    assert!(
        !watch
            .configure(&s, &scan, &config.folders, None)
            .await
            .unwrap()
            .enabled
    );
    let status = watch
        .configure(&s, &scan, &config.folders, Some(true))
        .await
        .unwrap();
    assert_eq!(status.watching, 1);
    while scan.status().running {
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
    }
    assert_eq!(scan.status().scanned, 0);
    let track = music.join("first.wav");
    fs::write(&track, wav()).unwrap();
    fs::write(s.root().join("outside.wav"), wav()).unwrap();
    async fn until(s: &AppService, want: i64) {
        for _ in 0..100 {
            if s.music_collection(false).await.unwrap().count == want {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(120)).await;
        }
        panic!("watch did not reach {want}")
    }
    until(&s, 1).await;
    assert_eq!(
        scan.status().scanned,
        0,
        "a file update must not cause a full walk"
    );
    assert_eq!(
        s.music_page(Browse::default()).await.unwrap().items[0]
            .song
            .title,
        "first"
    );
    fs::remove_file(&track).unwrap();
    until(&s, 0).await;
    assert!(
        !watch
            .configure(&s, &scan, &config.folders, Some(false))
            .await
            .unwrap()
            .enabled
    );
    fs::write(&track, wav()).unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(1250)).await;
    assert_eq!(s.music_collection(true).await.unwrap().count, 0);
    s.music_remove_folder(&id).await.unwrap();
    s.shutdown().await;
}

#[tokio::test]
async fn watching_rescans_when_a_directory_is_moved_into_a_watched_folder() {
    let dir = tempfile::tempdir().unwrap();
    let s = service(&dir, "watched").await;
    let music = s.root().join("songs");
    fs::create_dir_all(&music).unwrap();
    let incoming = dir.path().join("incoming").join("album");
    fs::create_dir_all(&incoming).unwrap();
    fs::write(incoming.join("moved.wav"), wav()).unwrap();
    let _id = s.music_add_folder("songs".into()).await.unwrap();
    let config = s.music_collection(true).await.unwrap();
    let watch = Monitor::default();
    let scan = Scan::default();
    let status = watch
        .configure(&s, &scan, &config.folders, Some(true))
        .await
        .unwrap();
    assert_eq!(status.watching, 1);
    while scan.status().running {
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(scan.status().scanned, 0);
    fs::rename(&incoming, music.join("album")).unwrap();
    for _ in 0..100 {
        if s.music_collection(false).await.unwrap().count == 1 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(120)).await;
    }
    assert_eq!(s.music_collection(false).await.unwrap().count, 1);
    while scan.status().running {
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert!(
        scan.status().scanned >= 1,
        "a moved directory must trigger a full verification walk"
    );
    s.shutdown().await;
}
