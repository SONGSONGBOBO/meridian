use super::*;
use meridian_core::CoreConfig;
use std::time::Instant;

async fn workspace() -> (tempfile::TempDir, AppService) {
    let dir = tempfile::tempdir().unwrap();
    let mut cfg = CoreConfig::new(dir.path().join("share"), dir.path().join("data"));
    cfg.discover_tools = false;
    (dir, AppService::new(cfg).await.unwrap())
}

fn catalog() -> Value {
    json!({"kind":"music","type":"catalog","name":"自然之声",
           "endpoint":"https://music.example.org/library.json"})
}

#[test]
fn public_schema_rejects_credentials_private_addresses_and_policy_injection() {
    validate(&catalog()).unwrap();
    let mut d = catalog();
    for field in [
        "key",
        "id",
        "enabled",
        "shared",
        "aggregate",
        "priority",
        "downloads",
        "headers",
        "url",
        "cookie",
        "revision",
        "script",
        "lan",
    ] {
        let mut bad = d.clone();
        bad[field] = json!("private");
        assert!(validate(&bad).is_err(), "{field}");
    }
    for raw in [
        "http://127.0.0.1:4040/",
        "https://10.0.0.3/music",
        "https://[::1]/",
        "https://nas.local/music",
        "https://nas.lan/music",
        "https://localhost/",
        "https://music.example.org/item?x=private",
        "https://music.example.org/a#private",
        "https://user@music.example.org/",
        "https://music.example.org/key/private/",
        "https://music.example.org/api%5Fkey/private",
        "https://music.example.org/login%3Fx%3Dy",
        "https://music.example.org/%252Fetc",
        "https://music.example.org/private/../list.json",
        "https://music.example.org/a22b33c44d55e66f/",
        "https://music.example.org/session/alice",
        "https://music.example.org/api/music/media/short",
        "https://music.example.org/7115db5e-aa6b-484a-a6e3-50eb728e2392",
        "file:///D:/library.json",
    ] {
        d["endpoint"] = json!(raw);
        let error = validate(&d).unwrap_err();
        assert!(!error.contains("private"), "{raw}");
    }
    d = catalog();
    for (field, value) in [
        ("kind", "vod"),
        ("type", "jamendo"),
        ("type", "other"),
        ("name", "https://private.example.org"),
        ("name", "Bearer private"),
        ("name", "API_KEY private"),
        ("name", "音乐\u{202e}源"),
    ] {
        let mut bad = d.clone();
        bad[field] = json!(value);
        assert!(validate(&bad).is_err(), "{field}");
    }
    d["type"] = json!("jamendo");
    d["endpoint"] = json!("https://api.jamendo.com/v3.0/tracks/");
    validate(&d).unwrap();
}

#[tokio::test]
async fn two_nodes_keep_api_credentials_local_and_clear_old_runtime_state() {
    let (_a, sender) = workspace().await;
    let (_b, receiver) = workspace().await;
    let host = Music::runtime(&sender);
    let peer = Music::runtime(&receiver);
    let mut events = sender.subscribe();
    let host_id = host
        .save_source(
            &sender,
            Settings {
                name: "公开音乐 API".into(),
                kind: "subsonic".into(),
                endpoint: "https://sound.example.org/base".into(),
                shared: true,
                enabled: true,
                aggregate: true,
                downloads: true,
                priority: 40,
                key: "sender-private".into(),
                ..Settings::default()
            },
        )
        .await
        .unwrap();
    assert!(std::iter::from_fn(|| events.try_recv().ok()).any(|e| e.kind == "sync-sources"));
    let source = list(&sender).await.unwrap().pop().unwrap();
    assert!(source.proxy && source.blocked.is_none() && source.health.is_none());
    let mut payload = export(&sender, &host_id).await.unwrap();
    assert_eq!(
        payload,
        json!({"kind":"music","name":"公开音乐 API","type":"subsonic",
                                "endpoint":"https://sound.example.org/base/"})
    );
    let imported = apply(&receiver, None, None, payload.clone()).await.unwrap();
    assert_ne!(host_id, imported.id);
    assert_eq!(source.version, imported.version);
    assert!(!imported.enabled && !imported.proxy && imported.health.is_some());
    assert_eq!(export(&receiver, &imported.id).await.unwrap(), payload);
    let mut d = peer
        .sources(&receiver, true)
        .await
        .unwrap()
        .pop()
        .unwrap()
        .config;
    assert!(!d.downloads && !d.shared && !d.aggregate && d.key.is_empty() && d.priority == 0);
    d.enabled = true;
    d.shared = true;
    d.aggregate = true;
    d.downloads = true;
    d.priority = -12;
    d.key = "receiver-private".into();
    peer.save_source(&receiver, d).await.unwrap();
    let local = list(&receiver).await.unwrap().pop().unwrap();
    assert_eq!(local.version, imported.version);
    assert!(local.proxy);
    payload["name"] = json!("音乐站");
    let renamed = apply(
        &receiver,
        Some(&local.id),
        Some(&local.version),
        payload.clone(),
    )
    .await
    .unwrap();
    assert!(renamed.proxy && renamed.enabled && renamed.health.is_none());
    let active = peer
        .source(&receiver, &local.id, false, None)
        .await
        .unwrap();
    assert_eq!(active.config.key, "receiver-private");
    assert!(active.config.aggregate && active.config.downloads && active.config.shared);
    assert_eq!(active.config.priority, -12);
    peer.catalogs
        .lock()
        .unwrap()
        .insert(local.id.clone(), (Instant::now(), Default::default()));
    payload["endpoint"] = json!("https://other.example.org/base/");
    let moved = apply(&receiver, Some(&local.id), Some(&renamed.version), payload)
        .await
        .unwrap();
    assert!(!moved.enabled && !moved.proxy && moved.health.is_some());
    assert!(peer.keys.lock().unwrap().is_empty());
    assert!(peer.catalogs.lock().unwrap().is_empty());
    assert!(peer
        .source(&receiver, &local.id, true, Some(&active.revision))
        .await
        .is_err());
    assert_eq!(
        host.source(&sender, &host_id, false, None)
            .await
            .unwrap()
            .config
            .key,
        "sender-private"
    );
}

#[tokio::test]
async fn private_catalog_detects_renames_but_preserves_local_preferences() {
    let (_dir, svc) = workspace().await;
    let runtime = Music::runtime(&svc);
    let saved = apply(&svc, None, None, catalog()).await.unwrap();
    assert!(saved.enabled && !saved.proxy && saved.blocked.is_none());
    assert!(runtime.sources(&svc, false).await.unwrap().is_empty());
    let mut same_endpoint = catalog();
    same_endpoint["name"] = json!("同一接口的别名");
    assert!(apply(&svc, None, None, same_endpoint).await.is_err());
    let mut same_name = catalog();
    same_name["endpoint"] = json!("https://other.example.org/catalog.json");
    assert!(apply(&svc, None, None, same_name).await.is_err());
    let mut source = runtime.source(&svc, &saved.id, true, None).await.unwrap();
    source.config.priority = 60;
    runtime.save_source(&svc, source.config).await.unwrap();
    assert_eq!(list(&svc).await.unwrap()[0].version, saved.version);
    let mut changed = runtime
        .source(&svc, &saved.id, true, None)
        .await
        .unwrap()
        .config;
    changed.name = "本机改名".into();
    runtime.save_source(&svc, changed).await.unwrap();
    let local = list(&svc).await.unwrap().pop().unwrap();
    let current = runtime.source(&svc, &saved.id, true, None).await.unwrap();
    assert_eq!(current.revision, source.revision);
    assert_ne!(local.version, saved.version);
    for (id, version) in [
        (None, None),
        (None, Some(local.version.as_str())),
        (Some(local.id.as_str()), None),
        (Some(local.id.as_str()), Some(saved.version.as_str())),
        (Some(""), Some(local.version.as_str())),
    ] {
        assert!(apply(&svc, id, version, catalog()).await.is_err());
    }
    let mut left = catalog();
    let mut right = catalog();
    left["name"] = json!("左");
    right["name"] = json!("右");
    let (a, b) = tokio::join!(
        apply(&svc, Some(&local.id), Some(&local.version), left),
        apply(&svc, Some(&local.id), Some(&local.version), right)
    );
    assert_ne!(a.is_ok(), b.is_ok());
    let winner = a.or(b).unwrap();
    assert_eq!(list(&svc).await.unwrap().len(), 1);
    let reverted = apply(&svc, Some(&winner.id), Some(&winner.version), catalog())
        .await
        .unwrap();
    assert_eq!(reverted.id, saved.id);
    assert_eq!(reverted.version, saved.version);
    assert_eq!(
        runtime
            .source(&svc, &saved.id, true, None)
            .await
            .unwrap()
            .config
            .priority,
        60
    );
    assert_eq!(export(&svc, &reverted.id).await.unwrap(), catalog());
    let mut events = svc.subscribe();
    runtime.remove_source(&svc, &reverted.id).await.unwrap();
    assert!(std::iter::from_fn(|| events.try_recv().ok()).any(|e| e.kind == "sync-sources"));
    assert!(
        apply(&svc, Some(&winner.id), Some(&reverted.version), catalog())
            .await
            .is_err()
    );
    assert!(list(&svc).await.unwrap().is_empty());
}

#[tokio::test]
async fn private_provider_can_be_proxied_without_disclosing_its_configuration() {
    let (_dir, svc) = workspace().await;
    let runtime = Music::runtime(&svc);
    let id = runtime
        .save_source(
            &svc,
            Settings {
                name: "http://private.local/?token=unsafe".into(),
                endpoint: "http://127.0.0.1:8888/music.json".into(),
                kind: "catalog".into(),
                enabled: true,
                shared: true,
                ..Settings::default()
            },
        )
        .await
        .unwrap();
    let row = list(&svc).await.unwrap().pop().unwrap();
    assert!(row.proxy && row.blocked.is_some());
    assert_eq!(row.name, "音乐源");
    assert!(!serde_json::to_string(&row).unwrap().contains("unsafe"));
    assert!(export(&svc, &id).await.is_err());
    assert!(apply(&svc, Some(&id), Some(&row.version), catalog())
        .await
        .is_err());
}
