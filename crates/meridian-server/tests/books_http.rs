#![cfg(feature = "books")]

use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
    Router,
};
use meridian_core::{
    models::{AccessScope, ServerMeta},
    platform::share::{DevicePermissions, ShareDeviceStore},
    AppService, CoreConfig,
};
use meridian_server::http::build_router;
use serde_json::{json, Value};
use tower::ServiceExt;

async fn call(
    router: &Router,
    method: &str,
    path: &str,
    data: impl Into<Body>,
    workspace: &str,
    token: &str,
    expected: StatusCode,
) -> Value {
    let request = Request::builder()
        .method(method)
        .uri(path)
        .header("x-meridian-workspace", workspace)
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/json")
        .body(data.into())
        .unwrap();
    let response = router.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), expected, "{method} {path}");
    serde_json::from_slice(&to_bytes(response.into_body(), 128 * 1024).await.unwrap()).unwrap()
}

#[tokio::test]
async fn books_respect_device_permissions_workspace_and_range() {
    use StatusCode as S;
    let tmp = tempfile::tempdir().unwrap();
    let data = tmp.path().join("data");
    let mut config = CoreConfig::new(tmp.path().join("share"), &data);
    config.discover_tools = false;
    let service = AppService::new(config).await.unwrap();
    let devices = ShareDeviceStore::open(&data);
    let device = devices.create(Some("手机")).unwrap();
    devices
        .set_permissions(&device.id, DevicePermissions::default())
        .unwrap();
    let token = &device.token;
    let ws = service.workspace_id();
    let router = build_router(
        service.clone(),
        Some("host".to_owned()),
        Some(devices.clone()),
        Some(AccessScope::Remote),
        ServerMeta {
            host: "127.0.0.1".into(),
            port: 0,
            lan_urls: vec![],
            token_required: true,
        },
        vec![],
    );
    let upload = "/api/books?name=book.txt";
    let source = include_str!("../../meridian-book-source/examples/wikisource.json");
    let path = "/api/books/sources/import?commit=true";
    call(&router, "POST", path, source, ws, "host", S::FORBIDDEN).await;
    call(&router, "POST", path, source, ws, token, S::FORBIDDEN).await;
    let admin = build_router(
        service.clone(),
        Some("admin".into()),
        None,
        Some(AccessScope::Local),
        ServerMeta {
            host: "127.0.0.1".into(),
            port: 0,
            lan_urls: vec![],
            token_required: true,
        },
        vec![],
    );
    call(&admin, "POST", path, source, "old", "admin", S::CONFLICT).await;
    let preview = call(
        &admin,
        "POST",
        "/api/books/sources/import",
        source,
        ws,
        "admin",
        S::OK,
    )
    .await;
    assert_eq!(preview["saved"], 0);
    let added = call(&admin, "POST", path, source, ws, "admin", S::OK).await;
    assert_eq!(added["saved"], 1);
    let list = call(&admin, "GET", "/api/books/sources", "", ws, "admin", S::OK).await;
    let sid = list[0]["id"].as_str().unwrap();
    let endpoint = format!("/api/books/sources/{sid}");
    call(&router, "GET", &endpoint, "", ws, token, S::FORBIDDEN).await;
    call(
        &admin,
        "PATCH",
        &endpoint,
        r#"{"enabled":true,"revision":1}"#,
        ws,
        "admin",
        S::OK,
    )
    .await;
    let visible = call(&router, "GET", "/api/books/sources", "", ws, token, S::OK).await;
    assert_eq!(visible[0]["address"], "");
    assert!(visible[0].get("rawJson").is_none());
    call(&router, "DELETE", &endpoint, "", ws, "host", S::FORBIDDEN).await;
    call(&admin, "DELETE", &endpoint, "", ws, "admin", S::OK).await;
    call(&router, "POST", upload, "Hello", ws, token, S::FORBIDDEN).await;
    call(&router, "POST", upload, "Hello", "old", "host", S::CONFLICT).await;
    call(
        &router,
        "GET",
        "/api/books",
        "",
        "",
        "unknown",
        S::UNAUTHORIZED,
    )
    .await;
    let id = call(&router, "POST", upload, "Hello", ws, "host", S::OK).await["id"]
        .as_str()
        .unwrap()
        .to_string();
    let book = format!("/api/books/{id}");
    let shelf = call(
        &router,
        "GET",
        "/api/books?offset=0&limit=2",
        "",
        "",
        token,
        S::OK,
    )
    .await;
    assert_eq!(shelf["total"], 1);
    assert!(shelf["books"][0].get("storageKey").is_none());
    let chapter = call(
        &router,
        "GET",
        &format!("{book}/chapters/0"),
        "",
        "",
        token,
        S::OK,
    )
    .await;
    assert_eq!(chapter["text"], "Hello\n");
    let req = Request::get(format!("{book}/original"))
        .header("authorization", format!("Bearer {token}"))
        .header("range", "bytes=1-2")
        .body(Body::empty())
        .unwrap();
    let res = router.clone().oneshot(req).await.unwrap();
    assert_eq!(res.status(), S::PARTIAL_CONTENT);
    assert_eq!(res.headers()["content-range"], "bytes 1-2/5");
    assert_eq!(to_bytes(res.into_body(), 10).await.unwrap(), "el");
    devices
        .set_permissions(
            &device.id,
            DevicePermissions {
                write: true,
                ..Default::default()
            },
        )
        .unwrap();
    let group = call(
        &router,
        "POST",
        "/api/books/groups",
        r#"{"name":"阅读"}"#,
        ws,
        token,
        S::OK,
    )
    .await;
    let file = service.root().join("source.md");
    std::fs::write(&file, "# 标题\n原文").unwrap();
    call(
        &router,
        "POST",
        "/api/books/from-file",
        json!({"path":"source.md","groupId":group}).to_string(),
        ws,
        token,
        S::OK,
    )
    .await;
    let shelf = call(
        &router,
        "GET",
        &format!("/api/books?groupId={group}"),
        "",
        "",
        token,
        S::OK,
    )
    .await;
    assert_eq!(shelf["total"], 1);
    call(&router, "DELETE", &book, "", ws, token, S::FORBIDDEN).await;
    call(&router, "DELETE", &book, "", ws, "host", S::OK).await;
    assert_eq!(std::fs::read_to_string(file).unwrap(), "# 标题\n原文");
    service.shutdown().await;
}
