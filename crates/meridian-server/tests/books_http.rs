#![cfg(feature = "books")]

use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
    Router,
};
use meridian_core::{
    models::{AccessScope, ServerMeta},
    platform::share::{DeviceAccess, DevicePermissions, ShareDeviceStore},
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
    assert_eq!(visible[0]["capabilities"]["reader"], true);
    assert_eq!(visible[0]["capabilities"]["contentMode"], "text");
    assert_eq!(visible[0]["capabilities"]["deviceCopy"], true);
    assert_eq!(visible[0]["capabilities"]["exportEpub"], true);
    let menu = call(
        &router,
        "GET",
        &format!("{endpoint}/menu"),
        "",
        ws,
        token,
        S::OK,
    )
    .await;
    assert_eq!(menu["channels"][0]["title"], "经典选读");
    call(
        &router,
        "POST",
        &format!("{endpoint}/explore"),
        r#"{"channel":0,"revision":789,"page":1}"#,
        ws,
        token,
        S::CONFLICT,
    )
    .await;
    call(
        &router,
        "PATCH",
        &format!("{endpoint}/priority"),
        r#"{"priority":1,"revision":1}"#,
        ws,
        token,
        S::FORBIDDEN,
    )
    .await;
    call(
        &admin,
        "PATCH",
        &format!("{endpoint}/priority"),
        r#"{"priority":12,"revision":1}"#,
        ws,
        "admin",
        S::OK,
    )
    .await;
    let restricted = include_str!("../../meridian-book-source/examples/chun18.json");
    call(&admin, "POST", path, restricted, ws, "admin", S::OK).await;
    let all = call(&admin, "GET", "/api/books/sources", "", ws, "admin", S::OK).await;
    let extra = all
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["capabilities"]["private"] == true)
        .unwrap();
    let private = format!("/api/books/sources/{}", extra["id"].as_str().unwrap());
    call(
        &admin,
        "PATCH",
        &private,
        r#"{"enabled":true,"revision":1}"#,
        ws,
        "admin",
        S::OK,
    )
    .await;
    let shown = call(&router, "GET", "/api/books/sources", "", ws, token, S::OK).await;
    assert_eq!(shown.as_array().unwrap().len(), 1);
    assert_eq!(shown[0]["priority"], 12);
    let article = r#"{"ticket":"no-such-ticket","revision":1,"number":1,"confirmed":true,"address":"https://chun18.com/book/abc/example/1"}"#;
    assert_eq!(extra["capabilities"]["publicArticle"], true);
    call(
        &admin,
        "POST",
        &format!("{private}/article"),
        article,
        ws,
        "admin",
        S::CONFLICT,
    )
    .await;
    for who in [token.as_str(), "host"] {
        call(
            &router,
            "POST",
            &format!("{private}/article"),
            article,
            ws,
            who,
            S::NOT_FOUND,
        )
        .await;
        call(
            &router,
            "POST",
            &format!("{private}/versions"),
            r#"{"ticket":"test"}"#,
            ws,
            who,
            S::NOT_FOUND,
        )
        .await;
        call(
            &router,
            "POST",
            &format!("{endpoint}/versions"),
            r#"{"ticket":"test"}"#,
            ws,
            who,
            S::CONFLICT,
        )
        .await;
        call(
            &router,
            "POST",
            &format!("{private}/catalog"),
            r#"{"ticket":"not-a-ticket","page":1}"#,
            ws,
            who,
            S::NOT_FOUND,
        )
        .await;
        call(
            &router,
            "POST",
            &format!("{endpoint}/catalog"),
            r#"{"ticket":"not-a-ticket","page":1}"#,
            ws,
            who,
            S::CONFLICT,
        )
        .await;
        call(
            &router,
            "GET",
            &format!("{private}/menu"),
            "",
            ws,
            who,
            S::NOT_FOUND,
        )
        .await;
        call(
            &router,
            "POST",
            &format!("{private}/explore"),
            r#"{"channel":0,"revision":1,"page":1}"#,
            ws,
            who,
            S::NOT_FOUND,
        )
        .await;
        call(
            &router,
            "POST",
            &format!("{private}/search"),
            r#"{"q":"test","page":1}"#,
            ws,
            who,
            S::NOT_FOUND,
        )
        .await;
        call(
            &router,
            "POST",
            &format!("{private}/preview"),
            r#"{"url":"https://chun18.com/"}"#,
            ws,
            who,
            S::NOT_FOUND,
        )
        .await;
    }
    let paired_host = devices.create(Some("授权主机")).unwrap();
    devices
        .set_device_access(
            &paired_host.id,
            meridian_core::platform::share::DeviceAccess::Host,
        )
        .unwrap();
    let list = call(
        &router,
        "GET",
        "/api/books/sources",
        "",
        ws,
        &paired_host.token,
        S::OK,
    )
    .await;
    assert_eq!(list.as_array().unwrap().len(), 1);
    call(
        &router,
        "GET",
        &format!("{private}/menu"),
        "",
        ws,
        &paired_host.token,
        S::NOT_FOUND,
    )
    .await;
    call(&admin, "DELETE", &private, "", ws, "admin", S::OK).await;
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
    let window = format!("{book}/device?start=0&sections=1&revision=0");
    let rows = call(&router, "GET", &window, "", ws, token, S::OK).await;
    assert_eq!(rows[0]["text"], "Hello\n");
    call(
        &router,
        "GET",
        &format!("{book}/device?start=0&sections=2&revision=0"),
        "",
        ws,
        token,
        S::CONFLICT,
    )
    .await;
    call(
        &router,
        "GET",
        &window,
        "",
        ws,
        "not-authorized",
        S::UNAUTHORIZED,
    )
    .await;
    call(
        &router,
        "POST",
        "/api/books/device/import/txt",
        "hello",
        ws,
        token,
        S::FORBIDDEN,
    )
    .await;
    call(
        &router,
        "POST",
        "/api/books/device/import/txt",
        "hello",
        ws,
        "host",
        S::NOT_FOUND,
    )
    .await;
    let payload = r#"{"position":{"section":0,"sections":1,"fraction":0.5},"expectedReadAt":null}"#;
    call(
        &router,
        "PUT",
        &format!("{book}/sync-position"),
        payload,
        ws,
        token,
        S::FORBIDDEN,
    )
    .await;
    call(
        &admin,
        "PUT",
        &format!("{book}/sync-position"),
        payload,
        "old",
        "admin",
        S::CONFLICT,
    )
    .await;
    let req = Request::get(format!("{book}/export/epub"))
        .header("authorization", format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    let file = router.clone().oneshot(req).await.unwrap();
    assert_eq!(file.status(), S::OK);
    assert_eq!(file.headers()["content-type"], "application/epub+zip");
    assert!(to_bytes(file.into_body(), 1 << 18)
        .await
        .unwrap()
        .starts_with(b"PK"));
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

#[tokio::test]
async fn book_catalog_respects_admin_access_workspace_and_query_contract() {
    use StatusCode as S;
    let tmp = tempfile::tempdir().unwrap();
    let data = tmp.path().join("data");
    let mut config = CoreConfig::new(tmp.path().join("share"), &data);
    config.discover_tools = false;
    let service = AppService::new(config).await.unwrap();
    let devices = ShareDeviceStore::open(&data);
    let device = devices.create(Some("平板")).unwrap();
    devices
        .set_permissions(&device.id, DevicePermissions::default())
        .unwrap();
    let paired_host = devices.create(Some("授权主机")).unwrap();
    devices
        .set_device_access(&paired_host.id, DeviceAccess::Host)
        .unwrap();
    let meta = || ServerMeta {
        host: "127.0.0.1".into(),
        port: 0,
        lan_urls: vec![],
        token_required: true,
    };
    let local = build_router(
        service.clone(),
        Some("admin".into()),
        Some(devices.clone()),
        Some(AccessScope::Local),
        meta(),
        vec![],
    );
    let lan = build_router(
        service.clone(),
        Some("host".into()),
        Some(devices.clone()),
        Some(AccessScope::Remote),
        meta(),
        vec![],
    );
    let ws = service.workspace_id();
    let search = "/api/books/catalog/search";
    let status = "/api/books/catalog/status";
    let clear = "/api/books/catalog";

    let initial = call(&local, "GET", status, "", ws, "admin", S::OK).await;
    assert!(initial["sources"].is_array());
    for body in [
        json!({"q": ""}),
        json!({"q": "   "}),
        json!({"q": "长".repeat(129)}),
        json!({"q": "三体", "mode": "bad"}),
        json!({"q": "三体", "limit": 61}),
        json!({"q": "三体", "limit": 0}),
        json!({"q": "三体", "offset": -1}),
        json!({"q": "三体", "unknown": true}),
        json!({"q": "三体", "sourceId": "a".repeat(129)}),
        json!({"q": "三体", "group": "   "}),
    ] {
        call(
            &local,
            "POST",
            search,
            body.to_string(),
            ws,
            "admin",
            S::BAD_REQUEST,
        )
        .await;
    }
    let empty = call(
        &local,
        "POST",
        search,
        r#"{"q":"  三体  "}"#,
        ws,
        "admin",
        S::OK,
    )
    .await;
    assert_eq!(empty, json!({"items": [], "hasMore": false}));
    let bounded = call(
        &local,
        "POST",
        search,
        r#"{"q":"三体","sourceId":null,"group":null,"mode":"title","offset":0,"limit":60}"#,
        ws,
        "admin",
        S::OK,
    )
    .await;
    assert!(bounded["items"].is_array());
    call(
        &local,
        "POST",
        search,
        json!({"q": "长".repeat(128)}).to_string(),
        ws,
        "admin",
        S::OK,
    )
    .await;
    call(
        &local,
        "POST",
        search,
        r#"{"q":"三体"}"#,
        "old",
        "admin",
        S::CONFLICT,
    )
    .await;
    call(
        &local,
        "POST",
        search,
        r#"{"q":"三体","sourceId":"no-such-source"}"#,
        ws,
        "admin",
        S::NOT_FOUND,
    )
    .await;
    call(
        &local,
        "POST",
        search,
        r#"{"q":"三体","sourceId":"   "}"#,
        ws,
        "admin",
        S::BAD_REQUEST,
    )
    .await;

    for token in [device.token.as_str(), paired_host.token.as_str()] {
        call(&lan, "POST", search, r#"{"q":"三体"}"#, ws, token, S::OK).await;
        call(&lan, "GET", status, "", ws, token, S::FORBIDDEN).await;
        call(&lan, "DELETE", clear, "", ws, token, S::FORBIDDEN).await;
        call(&local, "GET", status, "", ws, token, S::FORBIDDEN).await;
        call(&local, "DELETE", clear, "", ws, token, S::FORBIDDEN).await;
    }
    call(&lan, "POST", search, r#"{"q":"三体"}"#, ws, "host", S::OK).await;
    call(&lan, "GET", status, "", ws, "host", S::FORBIDDEN).await;
    call(&lan, "DELETE", clear, "", ws, "host", S::FORBIDDEN).await;
    call(
        &lan,
        "GET",
        status,
        "",
        ws,
        paired_host.token.as_str(),
        S::FORBIDDEN,
    )
    .await;
    call(
        &lan,
        "DELETE",
        clear,
        "",
        ws,
        paired_host.token.as_str(),
        S::FORBIDDEN,
    )
    .await;

    let removed = call(&local, "DELETE", clear, "", ws, "admin", S::OK).await;
    assert_eq!(removed, json!({"removed": 0}));
    let removed = call(
        &local,
        "DELETE",
        &format!("{clear}?sourceId=no-such-source"),
        "",
        ws,
        "admin",
        S::OK,
    )
    .await;
    assert_eq!(removed, json!({"removed": 0}));
    call(
        &local,
        "DELETE",
        &format!("{clear}?sourceId="),
        "",
        ws,
        "admin",
        S::BAD_REQUEST,
    )
    .await;
    call(
        &local,
        "DELETE",
        &format!("{clear}?sourceID=no-such-source"),
        "",
        ws,
        "admin",
        S::BAD_REQUEST,
    )
    .await;
    call(
        &local,
        "DELETE",
        &format!("{clear}?sourceId=no-such-source&typo=1"),
        "",
        ws,
        "admin",
        S::BAD_REQUEST,
    )
    .await;
    call(&local, "DELETE", clear, "", "old", "admin", S::CONFLICT).await;

    let import_path = "/api/books/sources/import?commit=true";
    let public = include_str!("../../meridian-book-source/examples/wikisource.json");
    let private = include_str!("../../meridian-book-source/examples/chun18.json");
    call(&local, "POST", import_path, public, ws, "admin", S::OK).await;
    call(&local, "POST", import_path, private, ws, "admin", S::OK).await;
    let list = call(&local, "GET", "/api/books/sources", "", ws, "admin", S::OK).await;
    let rows = list.as_array().unwrap();
    let public_row = rows
        .iter()
        .find(|row| row["capabilities"]["private"] == false)
        .unwrap();
    let private_row = rows
        .iter()
        .find(|row| row["capabilities"]["private"] == true)
        .unwrap();
    let public_id = public_row["id"].as_str().unwrap();
    let private_id = private_row["id"].as_str().unwrap();
    let revision = public_row["revision"].as_i64().unwrap();
    let private_revision = private_row["revision"].as_i64().unwrap();
    call(
        &local,
        "POST",
        search,
        json!({"q":"三体","sourceId":public_id}).to_string(),
        ws,
        "admin",
        S::NOT_FOUND,
    )
    .await;
    call(
        &local,
        "PATCH",
        &format!("/api/books/sources/{public_id}"),
        json!({"enabled":true,"revision":revision}).to_string(),
        ws,
        "admin",
        S::OK,
    )
    .await;
    call(
        &local,
        "PATCH",
        &format!("/api/books/sources/{private_id}"),
        json!({"enabled":true,"revision":private_revision}).to_string(),
        ws,
        "admin",
        S::OK,
    )
    .await;
    call(
        &local,
        "POST",
        search,
        json!({"q":"三体","sourceId":public_id}).to_string(),
        ws,
        "admin",
        S::OK,
    )
    .await;
    call(
        &local,
        "POST",
        search,
        json!({"q":"三体","sourceId":private_id}).to_string(),
        ws,
        "admin",
        S::NOT_FOUND,
    )
    .await;
    call(
        &lan,
        "POST",
        search,
        json!({"q":"三体","sourceId":private_id}).to_string(),
        ws,
        device.token.as_str(),
        S::NOT_FOUND,
    )
    .await;

    service.shutdown().await;
}
