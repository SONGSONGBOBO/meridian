use axum::{
    body::Body,
    http::{header::CONTENT_TYPE, Method, Request},
};
use meridian_core::{models::ServerMeta, AppService, CoreConfig};
use meridian_server::http::build_router;
use tower::ServiceExt;

#[tokio::test]
async fn only_compiled_features_register_routes() {
    let tmp = tempfile::tempdir().unwrap();
    let mut config = CoreConfig::new(tmp.path().join("share"), tmp.path().join("data"));
    config.discover_tools = false;
    let service = AppService::new(config).await.unwrap();
    service.start_background().await.unwrap();
    let router = build_router(
        service.clone(),
        None,
        None,
        Some(meridian_core::models::AccessScope::Local),
        ServerMeta {
            host: "127.0.0.1".into(),
            port: 0,
            lan_urls: vec![],
            token_required: false,
        },
        vec![],
    );
    for (route, enabled) in [
        ("/api/files", true),
        ("/api/system", true),
        ("/api/media/videos", cfg!(feature = "videos")),
        ("/api/live/catalog", cfg!(feature = "videos")),
        ("/api/vod/sources", cfg!(feature = "videos")),
        ("/api/media/folder", cfg!(feature = "videos")),
        (
            "/api/media/sources",
            cfg!(any(feature = "library", feature = "videos")),
        ),
        ("/api/library/scan", cfg!(feature = "library")),
        ("/api/books", cfg!(feature = "books")),
        ("/api/clipboard", cfg!(feature = "clipboard")),
        ("/api/overview", cfg!(feature = "downloads")),
        ("/api/parse-items", cfg!(feature = "downloads")),
        ("/api/downloads", cfg!(feature = "downloads")),
        ("/api/history/parse", cfg!(feature = "downloads")),
    ] {
        let response = router
            .clone()
            .oneshot(Request::get(route).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(
            response.status(),
            if enabled { 200 } else { 404 },
            "{route}"
        );
    }
    let media_index_enabled = cfg!(any(feature = "library", feature = "videos"));
    // Disabled POST requests reach static_handler, which returns 405 rather
    // than the 404 used for an unmatched GET.
    let response = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/api/media/index")
                .header(CONTENT_TYPE, "application/json")
                .header("x-meridian-workspace", service.workspace_id())
                .body(Body::from(r#"{"action":"pause"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        response.status(),
        if media_index_enabled { 200 } else { 405 },
        "/api/media/index"
    );
    // Enabled POST-only route rejects GET with 405. Disabled GET falls through
    // to static_handler, which returns 404.
    let response = router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri("/api/media/index")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        response.status(),
        if media_index_enabled { 405 } else { 404 },
        "GET /api/media/index"
    );
    service.shutdown().await;
}
