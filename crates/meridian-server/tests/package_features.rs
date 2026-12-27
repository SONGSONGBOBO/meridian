use axum::{body::Body, http::Request};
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
    service.shutdown().await;
}
