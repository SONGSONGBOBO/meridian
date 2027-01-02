use super::*;
use crate::routes::vod::search;
use meridian_core::{models::ClientIdentity, CoreConfig};

async fn workspace() -> (tempfile::TempDir, AppService) {
    let dir = tempfile::tempdir().unwrap();
    let mut cfg = CoreConfig::new(dir.path().join("share"), dir.path().join("data"));
    cfg.discover_tools = false;
    (dir, AppService::new(cfg).await.unwrap())
}

fn films() -> Value {
    json!({"kind":"vod","type":"inline","name":"自然短片","list":[
        {"id":"walk-s1","title":"漫步第一季","total":3,"category":"纪录片","year":2026,
         "cover":"https://image.example.org/cover.jpg","episodes":[
            {"number":1,"title":"第一集","duration":123.5,"lines":[
                {"name":"高清","url":"https://video.example.org/1.m3u8"},
                "https://video.example.org/1.mp4"]},
            {"number":3,"url":"https://video.example.org/3.webm"}]},
        {"title":"花朵","url":"https://developer.mozilla.org/shared-assets/videos/flower.mp4"}
    ]})
}

#[test]
fn inline_checks_every_nested_resource_and_rejects_unknown_storage_fields() {
    validate(&films()).unwrap();
    for field in [
        "share", "devices", "enabled", "hosts", "lan", "key", "priority", "url", "revision",
        "headers", "script", "session",
    ] {
        let mut doc = films();
        doc[field] = json!(true);
        assert!(validate(&doc).is_err(), "{field}");
    }
    for (pointer, value) in [
        ("/name", json!("https://private.example.org")),
        ("/name", json!("Authorization Bearer example")),
        ("/kind", json!("music")),
        (
            "/list/1/url",
            json!("https://video.example.org/x.mp4?t=private"),
        ),
        ("/list/0/cover", json!("https://127.0.0.1/a.jpg")),
        (
            "/list/0/episodes/1/url",
            json!("https://intranet.local/3.webm"),
        ),
        (
            "/list/0/episodes/0/lines/1",
            json!("https://user:pw@video.example.org/x.mp4"),
        ),
        ("/list/0/episodes/0/lines/0/name", json!("token private")),
        (
            "/list/0/episodes/0/lines/0/url",
            json!("https://video.example.org/api/vod/stream/5485fed23610352e3c3a4a44/1.mp4"),
        ),
        ("/list/0/episodes/1/number", json!(1)),
        ("/list/1", json!({"script":"private"})),
    ] {
        let mut doc = films();
        *doc.pointer_mut(pointer).unwrap() = value;
        assert!(
            !validate(&doc).unwrap_err().contains("private"),
            "{pointer}"
        );
    }
    let mut doc = films();
    doc["list"][0]["episodes"][0]["lines"][0]["headers"] = json!({"Cookie":"private"});
    assert!(validate(&doc).is_err());
    doc["list"] = json!([{"vod_name":"示例","vod_play_url":
        "第1集$https://media.example.org/1.mp4#第3集$https://media.example.org/3.mp4"}]);
    validate(&doc).unwrap();
    doc["list"][0]["vod_play_url"] = json!(
        "第1集$https://media.example.org/1.mp4#第3集$https://media.example.org/3.mp4?sig=private"
    );
    assert!(validate(&doc).is_err());
}

#[test]
fn public_text_is_canonicalized_without_forwarding_directives() {
    let mut doc = films();
    for raw in [
        "https://media.example.org/clip.mp4",
        "花朵,https://media.example.org/clip.mp4",
        "#EXTM3U\n#EXTINF:-1,花朵\nhttps://media.example.org/clip.mp4",
        "第1集$https://media.example.org/1.mp4\n第3集$https://media.example.org/3.mp4",
    ] {
        doc["list"] = inline::read(raw).unwrap();
        validate(&doc).unwrap();
        assert!(!doc.to_string().contains("EXTINF"));
    }
    for raw in [
        "#EXTM3U\n#EXTVLCOPT:http-referrer=private\nhttps://media.example.org/v.mp4",
        "#EXTINF:-1 key=private,电影\nhttps://media.example.org/v.mp4",
        "https://media.example.org/v.mp4\nhttps://media.example.org/v.mp4?sig=private",
        "电影,https://media.example.org/series/private/abc/1.mp4",
        r#"{"list":[{"url":"https://example.org/v.mp4"}],"headers":{"Cookie":"private"}}"#,
    ] {
        assert!(
            inline::read(raw)
                .and_then(|rows| {
                    doc["list"] = rows;
                    validate(&doc)
                })
                .is_err(),
            "{raw}"
        );
    }
}

#[test]
fn configuration_checks_are_offline_and_pinned_queries_are_exact() {
    let mut doc = json!({"kind":"vod","type":"cms","name":"片库",
                         "url":"https://video.example.org/api.php/provide/vod/"});
    for kind in ["cms", "xml", "subscription"] {
        doc["type"] = json!(kind);
        validate(&doc).unwrap();
    }
    for raw in [
        "https://media.example.org/public.json?key=private",
        "https://10.0.0.1/list",
        "http://media.example.org/list",
        "https://[::1]/feed",
        "https://nas.home/feed",
        "https://media.example.org/token/abc",
        "https://media.example.org/%6bey/private",
        "https://media.example.org/a%2Fb",
        "https://media.example.org/movie/alice/abc/1.mp4",
        "https://media.example.org/%61pi/vod/stream/id/file.mp4",
        "https://media.example.org/adaptor.js",
        "https://media.example.org:1443/feed",
        "https://media.example.org/#private",
        "https://media.example.org/a?anything=1",
    ] {
        doc["url"] = json!(raw);
        assert!(validate(&doc).is_err(), "{raw}");
    }
    let templates = collection::suggestions();
    assert!(!templates.is_empty());
    for t in templates {
        doc["name"] = t["name"].clone();
        doc["url"] = t["url"].clone();
        validate(&doc).unwrap();
        let cfg = config(&doc).unwrap();
        assert!(!cfg.lan && cfg.share == "private" && !cfg.hosts.is_empty());
        doc["url"] = json!(format!("{}&extra=private", t["url"].as_str().unwrap()));
        assert!(validate(&doc).is_err());
    }
}

#[tokio::test]
async fn workspace_rows_only_and_transfer_preserves_local_access_and_gaps() {
    let (_a, sender) = workspace().await;
    let (_b, receiver) = workspace().await;
    let a = Vod::new(&sender);
    let b = Vod::new(&receiver);
    assert!(list(&sender).await.unwrap().is_empty());
    let doc = films();
    let mut cfg = config(&doc).unwrap();
    cfg.share = "all".into();
    cfg.hosts = vec!["approved.example.org".into()];
    cfg.priority = 1;
    let snapshot = json!({"items":doc["list"]}).to_string();
    let checked = sources::prepare(&cfg, Some(snapshot)).await.unwrap();
    let mut events = sender.subscribe();
    let stored = a
        .save(None, &cfg, Content::Checked(&checked), Origin::Local)
        .await
        .unwrap();
    assert!(std::iter::from_fn(|| events.try_recv().ok()).any(|e| e.kind == "sync-sources"));
    let source = list(&sender).await.unwrap().pop().unwrap();
    assert!(source.proxy && source.blocked.is_none() && source.count == 2);
    let payload = export(&sender, &stored.id).await.unwrap();
    assert_eq!(payload, doc);
    let imported = apply(&receiver, None, None, payload.clone()).await.unwrap();
    assert_ne!(imported.id, stored.id);
    assert_eq!(imported.version, source.version);
    assert!(imported.enabled && !imported.proxy && imported.blocked.is_none());
    let current = b.source(&imported.id).await.unwrap();
    assert_eq!(current.config.share, "private");
    assert_eq!(current.config.priority, 50);
    assert!(current.config.hosts.is_empty() && current.config.devices.is_empty());
    let body = b.snapshot(&current.id, &current.version).await.unwrap();
    let rows = catalog::read(&body, false).unwrap().rows;
    assert_eq!(rows[0].length(), 3);
    assert!(!rows[0].episodes.contains_key(&2));
    assert_eq!(rows[0].episodes[&1].lines.len(), 2);
    let mut local = current.config.clone();
    local.share = "selected".into();
    local.devices = vec!["only-this-device".into()];
    local.hosts = vec!["local-cdn.example.org".into()];
    local.priority = 17;
    let stored = b
        .save(
            Some(&current),
            &local,
            Content::Unchanged(&body),
            Origin::Local,
        )
        .await
        .unwrap();
    assert!(!list(&receiver).await.unwrap()[0].proxy);
    assert_eq!(list(&receiver).await.unwrap()[0].version, imported.version);
    let reference = search::Ref {
        key: stored.id.clone(),
        version: stored.version.clone(),
    };
    let host = ClientIdentity {
        local: true,
        ..Default::default()
    };
    reference.current(&b, &host).await.unwrap();
    let mut newer = doc.clone();
    newer["name"] = json!("新版目录");
    let saved = apply(
        &receiver,
        Some(&stored.id),
        Some(&imported.version),
        newer.clone(),
    )
    .await
    .unwrap();
    assert_eq!(saved.id, current.id);
    assert!(!saved.proxy);
    assert!(reference.current(&b, &host).await.is_err());
    let updated = b.source(&current.id).await.unwrap();
    assert_eq!(updated.config.share, "selected");
    assert_eq!(updated.config.devices, local.devices);
    assert_eq!(updated.config.hosts, local.hosts);
    assert_eq!(updated.config.priority, 17);
    assert_eq!(export(&receiver, &updated.id).await.unwrap(), newer);
    assert!(apply(
        &receiver,
        Some(&updated.id),
        Some(&imported.version),
        payload.clone()
    )
    .await
    .is_err());
    let restored = apply(
        &receiver,
        Some(&updated.id),
        Some(&saved.version),
        payload.clone(),
    )
    .await
    .unwrap();
    assert_eq!(export(&receiver, &restored.id).await.unwrap(), payload);
    assert_eq!(restored.id, current.id);
    assert_eq!(restored.version, imported.version);
    // A real content edit, not just a rename, replaces the local catalogue.
    let mut changed = payload;
    changed["list"].as_array_mut().unwrap().remove(0);
    let changed = apply(
        &receiver,
        Some(&restored.id),
        Some(&restored.version),
        changed,
    )
    .await
    .unwrap();
    assert_eq!(changed.count, 1);
    assert_ne!(changed.version, restored.version);
    assert_eq!(list(&receiver).await.unwrap()[0].version, changed.version);
    let saved = b.source(&changed.id).await.unwrap();
    let snapshot = b.snapshot(&changed.id, &saved.version).await.unwrap();
    let rows = catalog::read(&snapshot, false).unwrap().rows;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].name, "花朵");
}

#[tokio::test]
async fn listing_cache_is_never_an_export_authorization() {
    let (_dir, svc) = workspace().await;
    let row = apply(&svc, None, None, films()).await.unwrap();
    assert!(list(&svc).await.unwrap()[0].blocked.is_none());
    let mut tampered = films();
    tampered["list"][1]["headers"] = json!({"Cookie":"private"});
    sqlx::query("UPDATE vod_sources SET snapshot=? WHERE id=?")
        .bind(tampered["list"].to_string())
        .bind(&row.id)
        .execute(svc.pool())
        .await
        .unwrap();
    assert!(export(&svc, &row.id).await.is_err());
    assert!(apply(&svc, Some(&row.id), Some(&row.version), films())
        .await
        .is_err());
}

#[tokio::test]
async fn no_stale_overwrites_duplicate_imports_or_resurrection_after_delete() {
    let (_dir, svc) = workspace().await;
    let original = apply(&svc, None, None, films()).await.unwrap();
    let id = Some(original.id.as_str());
    let version = Some(original.version.as_str());
    assert!(apply(&svc, id, None, films()).await.is_err());
    assert!(apply(&svc, None, version, films()).await.is_err());
    assert!(apply(&svc, None, None, films()).await.is_err());
    let mut left = films();
    let mut right = films();
    left["name"] = json!("左");
    right["name"] = json!("右");
    assert!(apply(&svc, None, None, left.clone()).await.is_err());
    let (a, b) = tokio::join!(
        apply(&svc, id, version, left),
        apply(&svc, id, version, right)
    );
    assert_ne!(a.is_ok(), b.is_ok());
    let winner = a.or(b).unwrap();
    assert_eq!(list(&svc).await.unwrap().len(), 1);
    sqlx::query("DELETE FROM vod_sources WHERE id=?")
        .bind(&winner.id)
        .execute(svc.pool())
        .await
        .unwrap();
    assert!(apply(&svc, id, Some(&winner.version), films())
        .await
        .is_err());
    assert!(list(&svc).await.unwrap().is_empty());
}

#[tokio::test]
async fn remote_snapshots_stay_local_and_unsafe_definitions_are_blocked() {
    let (_dir, svc) = workspace().await;
    let v = Vod::new(&svc);
    let root = v.root().await.unwrap();
    let snapshot =
        r#"{"list":[{"title":"公开影片","url":"https://example.org/clip.mp4?token=private"}]}"#;
    for (id, c) in [
        (
            "remote",
            json!({"kind":"subscription","name":"公开订阅","url":"https://example.org/feed.json",
                         "hosts":["approved.example.org"],"share":"all","enabled":false}),
        ),
        (
            "private",
            json!({"kind":"cms","name":"个人源","url":"https://example.org/?key=private","share":"all"}),
        ),
        (
            "lan",
            json!({"kind":"xml","name":"内网源","url":"http://127.0.0.1:1234/xml","lan":true}),
        ),
        ("inline", json!({"kind":"inline","name":"含签名的片单"})),
        (
            "name",
            json!({"kind":"inline","name":"https://example.org/secret"}),
        ),
    ] {
        sqlx::query(
            "INSERT INTO vod_sources(root,id,version,config,snapshot,count,updated,checked,failed)
                     VALUES(?,?,?,?,?,1,101,102,1)",
        )
        .bind(root)
        .bind(id)
        .bind(format!("rev-{id}"))
        .bind(c.to_string())
        .bind(snapshot)
        .execute(svc.pool())
        .await
        .unwrap();
    }
    let items = list(&svc).await.unwrap();
    assert_eq!(items.len(), 5);
    for item in items.iter().filter(|s| s.id != "remote") {
        assert!(item.blocked.is_some(), "{}", item.id);
        assert!(export(&svc, &item.id).await.is_err());
    }
    assert_eq!(
        items.iter().find(|s| s.id == "name").unwrap().name,
        "影视源"
    );
    assert!(items.iter().find(|s| s.id == "private").unwrap().proxy);
    let remote = items.iter().find(|s| s.id == "remote").unwrap();
    assert!(!remote.proxy && remote.blocked.is_none() && remote.health.is_some());
    sqlx::query(
        "UPDATE vod_sources SET version='new-snapshot',checked=104,failed=0 WHERE id='remote'",
    )
    .execute(svc.pool())
    .await
    .unwrap();
    let refreshed = list(&svc)
        .await
        .unwrap()
        .into_iter()
        .find(|s| s.id == "remote")
        .unwrap();
    assert_eq!(refreshed.version, remote.version);
    assert!(refreshed.health.is_none());
    let mut doc = export(&svc, "remote").await.unwrap();
    assert_eq!(
        doc,
        json!({"kind":"vod","type":"subscription","name":"公开订阅",
                          "url":"https://example.org/feed.json"})
    );
    doc["name"] = json!("订阅新名称");
    assert!(apply(&svc, None, None, doc.clone())
        .await
        .unwrap_err()
        .contains("已有"));
    let updated = apply(&svc, Some("remote"), Some(&remote.version), doc)
        .await
        .unwrap();
    assert!(!updated.enabled && !updated.proxy && updated.health.is_none());
    assert_ne!(updated.version, remote.version);
    let saved = v.source("remote").await.unwrap();
    assert_eq!(saved.config.hosts, vec!["approved.example.org"]);
    assert_eq!(
        v.snapshot("remote", &saved.version).await.unwrap(),
        snapshot
    );
}
