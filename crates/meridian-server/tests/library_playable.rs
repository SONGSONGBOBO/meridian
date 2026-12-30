#![cfg(feature = "library")]
use axum::{body::Body, http::Request, Router};
use http_body_util::BodyExt;
use meridian_core::{
    models::{AccessScope, ServerMeta},
    AppService, CoreConfig,
};
use meridian_server::http::build_router;
use serde_json::Value;
use tower::ServiceExt;

async fn get(router: &Router, uri: &str) -> Value {
    let response = router
        .clone()
        .oneshot(Request::get(uri).body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    serde_json::from_slice(&response.into_body().collect().await.unwrap().to_bytes()).unwrap()
}

#[tokio::test]
async fn playable_only_rechecks_files_and_preserves_the_ordinary_listing() {
    let tmp = tempfile::tempdir().unwrap();
    let mut config = CoreConfig::new(tmp.path().join("share"), tmp.path().join("data"));
    config.discover_tools = false;
    let service = AppService::new(config).await.unwrap();
    for path in ["gone.mp4", "电影.mkv", "music.mp3"] {
        std::fs::write(service.root().join(path), b"fixture").unwrap();
    }
    service.scan_library().await.unwrap();
    std::fs::remove_file(service.root().join("gone.mp4")).unwrap();
    let router = build_router(
        service.clone(),
        None,
        None,
        Some(AccessScope::Remote),
        ServerMeta {
            host: "127.0.0.1".into(),
            port: 0,
            lan_urls: vec![],
            token_required: false,
        },
        vec![],
    );
    let page = get(
        &router,
        "/api/library?playableOnly=true&category=video&background=true&limit=24&offset=0",
    )
    .await;
    assert_eq!(page["total"], 1);
    assert_eq!(page["totalIsExact"], true);
    let item = &page["items"][0];
    assert_eq!(item["origin"], "file");
    let file = &item["localFiles"][0];
    assert_eq!(file["fileRel"], "电影.mkv");
    assert_eq!(file["fileName"], "电影.mkv");
    assert_eq!(file["exists"], true);
    assert_eq!(file["size"], 7);
    assert_eq!(file["modifiedAt"], item["fileModifiedAt"]);
    assert!(file["modifiedAt"].as_i64().unwrap() > 1_000_000_000_000);
    let ordinary = get(&router, "/api/library?category=video&background=true").await;
    assert_eq!(ordinary["total"], 2);
    assert!(ordinary.get("totalIsExact").is_none());
    let explicit = get(
        &router,
        "/api/library?playableOnly=false&category=video&background=true",
    )
    .await;
    assert_eq!(ordinary["items"], explicit["items"]);
    service.shutdown().await;
}
