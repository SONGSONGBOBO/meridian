use meridian_core::{
    models::AccessScope, platform::share::ShareDeviceStore, AppService, CoreConfig,
};
use meridian_server::{spawn_server, ServerOptions};
use reqwest::{Client, StatusCode};
use serde_json::{json, Value};
use std::{path::Path, time::Duration};
use uuid::Uuid;

async fn service(base: &Path, root: &str, data: &str) -> AppService {
    let mut config = CoreConfig::new(base.join(root), base.join(data));
    config.discover_tools = false;
    AppService::new(config).await.unwrap()
}

fn client() -> Client {
    Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap()
}

#[tokio::test]
async fn capabilities_need_device_auth_and_expose_only_public_fields() {
    let tmp = tempfile::tempdir().unwrap();
    let service = service(tmp.path(), "secret-share", "private").await;
    let store = ShareDeviceStore::open(&tmp.path().join("private"));
    let device = store.create(Some("TV")).unwrap();
    // Simulate the desktop LAN authentication stack on loopback. No mDNS.
    let mut options = ServerOptions::embedded("");
    options.share_devices = Some(store.clone());
    options.access_mode = Some(AccessScope::Remote);
    let server = spawn_server(service.clone(), options).await.unwrap();
    let client = client();
    let url = format!("{}/api/capabilities", server.base_url);
    for request in [
        client.get(&url),
        client.get(&url).bearer_auth("unknown"),
        client.get(&url).query(&[("token", &device.token)]),
    ] {
        assert_eq!(
            request.send().await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );
    }
    let read = || client.get(&url).bearer_auth(&device.token).send();
    let (a, b) = tokio::try_join!(read(), read()).unwrap();
    assert_eq!(a.headers()["cache-control"], "no-store");
    let a = a.error_for_status().unwrap().json::<Value>().await.unwrap();
    assert_eq!(
        a,
        b.error_for_status().unwrap().json::<Value>().await.unwrap()
    );
    let id = a["serverId"].as_str().unwrap();
    let uuid = Uuid::parse_str(id).unwrap();
    assert_eq!(uuid.get_version_num(), 4);
    assert_eq!(uuid.simple().to_string(), id);
    let root_id = a["rootId"].as_str().unwrap();
    assert_eq!(root_id.len(), 64);
    assert!(root_id.bytes().all(|b| b.is_ascii_hexdigit()));
    assert_eq!(
        a,
        json!({
            "serverId": id, "rootId": root_id, "protocol": 1,
            "music": cfg!(feature = "music"), "liveTv": cfg!(feature = "videos"),
            "vod": cfg!(feature = "videos"),
            "library": cfg!(feature = "library"), "groups": true
        })
    );
    assert!(std::fs::read_dir(service.root()).unwrap().next().is_none());
    store.revoke(&device.id).unwrap();
    assert_eq!(read().await.unwrap().status(), StatusCode::UNAUTHORIZED);
    server.abort().await;
    service.shutdown().await;
    service.pool().close().await;
}

async fn cli_capabilities(base: &Path, root: &str, data: &str) -> Value {
    let service = service(base, root, data).await;
    let server = spawn_server(service.clone(), ServerOptions::embedded("fixed"))
        .await
        .unwrap();
    let url = format!("{}/api/capabilities", server.base_url);
    let value = client()
        .get(url)
        .header("x-meridian-token", "fixed")
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(value["groups"], false);
    server.shutdown().await;
    service.shutdown().await;
    service.pool().close().await;
    value
}

#[tokio::test]
async fn server_identity_tracks_the_private_database_and_root_identity_tracks_the_share() {
    let tmp = tempfile::tempdir().unwrap();
    let a = cli_capabilities(tmp.path(), "a", "data").await;
    let b = cli_capabilities(tmp.path(), "b", "data").await;
    assert_eq!(a["serverId"], b["serverId"]);
    assert_ne!(a["rootId"], b["rootId"]);
    assert_eq!(a, cli_capabilities(tmp.path(), "a", "data").await);
    let independent = cli_capabilities(tmp.path(), "a", "other-data").await;
    assert_ne!(a["serverId"], independent["serverId"]);
}

#[tokio::test]
async fn malformed_stored_id_is_not_published_or_silently_replaced() {
    let tmp = tempfile::tempdir().unwrap();
    let service = service(tmp.path(), "share", "private").await;
    sqlx::query("INSERT INTO settings VALUES ('server_id', 'private-value', 0)")
        .execute(service.pool())
        .await
        .unwrap();
    let server = spawn_server(service.clone(), ServerOptions::embedded("fixed"))
        .await
        .unwrap();
    let response = client()
        .get(format!("{}/api/capabilities", server.base_url))
        .bearer_auth("fixed")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
    assert!(!response.text().await.unwrap().contains("private-value"));
    let id: String = sqlx::query_scalar("SELECT value FROM settings WHERE key = 'server_id'")
        .fetch_one(service.pool())
        .await
        .unwrap();
    assert_eq!(id, "private-value");
    server.shutdown().await;
    service.shutdown().await;
    service.pool().close().await;
}
