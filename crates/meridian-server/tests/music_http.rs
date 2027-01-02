#![cfg(feature = "music")]
//! Loopback only. All audio is generated digital silence.
use axum::{
    body::{to_bytes, Body},
    http::{HeaderMap, Request, StatusCode as S},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use meridian_core::{
    models::{AccessScope, ServerMeta},
    platform::share::{DevicePermissions, ShareDeviceStore},
    AppService, CoreConfig,
};
use meridian_server::http::build_router;
use serde_json::{json, Value};
use std::{
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    time::Duration,
};
use tower::ServiceExt;

fn silent_wave() -> Vec<u8> {
    let n = 320000u32;
    let mut v = b"RIFF".to_vec();
    v.extend((n + 36).to_le_bytes());
    v.extend(b"WAVEfmt ");
    v.extend(16u32.to_le_bytes());
    v.extend([1, 0, 1, 0]);
    v.extend(16000u32.to_le_bytes());
    v.extend(32000u32.to_le_bytes());
    v.extend([2, 0, 16, 0]);
    v.extend(b"data");
    v.extend(n.to_le_bytes());
    v.resize((n + 44) as usize, 0);
    v
}
async fn origin(counter: Arc<AtomicUsize>) -> (String, tokio::task::JoinHandle<()>) {
    let song = json!({"id":"one","title":"潮汐","artist":"北岸","duration":10,"album":"短歌","quality":"WAV",
        "recording":"one","stream":"silent.wav","download":"silent.wav","lyrics":"[00:01]测试","section":"新歌"});
    let api=Router::new().route("/music.json",get(move||async move{Json(json!({"tracks":[song,
        {"id":"two","title":"潮汐（现场）","artist":"北岸","stream":"silent.wav","album":"演出"},
        {"id":"wrong","title":"不合法","download":"invalid","stream":"silent.wav"}
    ]}))})).route("/unsafe.json",get(||async{Json(json!({"tracks":[{"id":"1","title":"test","stream":"http://localhost:1/private"}]}))}))
    .route("/invalid",get(||async{([( "content-type", "audio/mpeg" )],"not audio")}))
    .route("/rest/{op}",get(|uri:axum::http::Uri|async move{
        let query=uri.query().unwrap_or_default();
        if !query.contains("apiKey=MY_TEST_KEY")||query.contains("&u="){return S::UNAUTHORIZED.into_response()}
        let song=json!({"id":"42","title":"云层","artist":"山谷","album":"风","duration":10,"suffix":"wav"});
        if uri.path().ends_with("stream.view"){
            return ([( "content-type","audio/wav")],silent_wave()).into_response()
        }
        Json(json!({"subsonic-response":{"status":"ok","song":song,"searchResult3":{"song":[song]},"randomSongs":{"song":[song]},
          "lyricsList":{"structuredLyrics":[{"line":[{"start":5200,"value":"静音样本"}]}]}}})).into_response()
    }))
    .route("/silent.wav",get(move|h:HeaderMap|{
        let counter=counter.clone();async move{
        let data=silent_wave();
        let mut start=0;
        let mut end=data.len()-1;
        let mut builder=Response::builder().header("etag","\"test-ver\"").header("accept-ranges","bytes").header("content-type","audio/wav");
        if let Some(Ok(v))=h.get("range").map(|v|v.to_str()){
            let (a,b)=v.strip_prefix("bytes=").unwrap().split_once('-').unwrap();
            start=a.parse().unwrap();
            if !b.is_empty(){end=b.parse().unwrap()}
            if h.get("if-range").is_some(){counter.fetch_add(1,Ordering::Relaxed);}
            builder=builder.status(S::PARTIAL_CONTENT).header("content-range",format!("bytes {start}-{end}/{}",data.len()));
        }
        let chunks=data[start..=end].chunks(16384).map(|s|s.to_vec()).collect::<Vec<_>>();
        let body=futures_util::stream::unfold(chunks.into_iter(),|mut it|async move{
            let b=it.next()?;tokio::time::sleep(Duration::from_millis(65)).await;Some((Ok::<_,std::io::Error>(b),it))
        });
        builder.header("content-length",end-start+1).body(Body::from_stream(body)).unwrap()
    }}));
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = socket.local_addr().unwrap();
    (
        format!("http://{addr}"),
        tokio::spawn(async move { axum::serve(socket, api).await.unwrap() }),
    )
}
#[derive(Clone)]
struct Client {
    router: Router,
    key: String,
    ws: String,
}
impl Client {
    async fn raw(&self, path: &str, range: Option<&str>) -> (S, Vec<u8>) {
        let mut r = Request::builder().uri(path);
        if let Some(v) = range {
            r = r.header("range", v)
        }
        let res = self
            .router
            .clone()
            .oneshot(r.body(Body::empty()).unwrap())
            .await
            .unwrap();
        (
            res.status(),
            to_bytes(res.into_body(), 2 * 1024 * 1024)
                .await
                .unwrap()
                .to_vec(),
        )
    }
    async fn call(&self, method: &str, path: &str, payload: Value, expected: S) -> Value {
        let req = Request::builder()
            .uri(path)
            .method(method)
            .header("authorization", format!("Bearer {}", self.key))
            .header("x-meridian-workspace", &self.ws)
            .header("content-type", "application/json")
            .body(Body::from(payload.to_string()))
            .unwrap();
        let response = self.router.clone().oneshot(req).await.unwrap();
        let status = response.status();
        let bytes = to_bytes(response.into_body(), 4 * 1024 * 1024)
            .await
            .unwrap();
        let data: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(status, expected, "{method} {path}: {data}");
        data
    }
    async fn get(&self, p: &str) -> Value {
        self.call("GET", p, Value::Null, S::OK).await
    }
    async fn post(&self, p: &str, v: Value) -> Value {
        self.call("POST", p, v, S::OK).await
    }
    async fn add(&self, name: &str, url: String, kind: &str, secret: &str, shared: bool) -> String {
        let r = self
            .post(
                "/api/music/sources",
                json!({"name":name,"kind":kind,"endpoint":url,"enabled":true,
            "aggregate":true,"key":secret,"shared":shared,"downloads":true}),
            )
            .await;
        r["id"].as_str().unwrap().to_owned()
    }
    #[cfg(feature = "downloads")]
    async fn until(&self, id: &str, stage: &str) -> Value {
        for _ in 0..140 {
            let data = self.get("/api/music/jobs").await;
            let row = data
                .as_array()
                .unwrap()
                .iter()
                .find(|j| j["id"] == id)
                .unwrap();
            if row["state"] == stage {
                return row.clone();
            }
            if row["state"] == "error" {
                panic!("{row}")
            }
            tokio::time::sleep(Duration::from_millis(60)).await;
        }
        panic!("task did not reach {stage}")
    }
}
async fn app(dir: &tempfile::TempDir) -> (Client, Client, AppService) {
    let dir = dir.path();
    let mut cfg = CoreConfig::new(dir.join("share"), dir.join("data"));
    cfg.discover_tools = false;
    let svc = AppService::new(cfg).await.unwrap();
    let devices = ShareDeviceStore::open(&dir.join("data"));
    let d = devices.create(Some("music-device")).unwrap();
    devices
        .set_permissions(&d.id, DevicePermissions::default())
        .unwrap();
    let client = |local| {
        let router = build_router(
            svc.clone(),
            Some("host".into()),
            if local { None } else { Some(devices.clone()) },
            Some(if local {
                AccessScope::Local
            } else {
                AccessScope::Remote
            }),
            ServerMeta {
                host: "127.0.0.1".into(),
                port: 0,
                lan_urls: vec![],
                token_required: true,
            },
            vec![],
        );
        Client {
            router,
            key: if local {
                "host".into()
            } else {
                d.token.clone()
            },
            ws: svc.workspace_id().to_owned(),
        }
    };
    (client(true), client(false), svc)
}

#[tokio::test]
async fn source_visibility_range_and_runtime_keys() {
    let dir = tempfile::tempdir().unwrap();
    let (mut a, phone, s) = app(&dir).await;
    let (base, handle) = origin(Default::default()).await;
    a.ws = "old".to_string();
    a.call("POST", "/api/music/sources", json!({}), S::CONFLICT)
        .await;
    a.ws = s.workspace_id().to_owned();
    phone
        .call("POST", "/api/music/sources", json!({}), S::FORBIDDEN)
        .await;
    let cat = a
        .add("示例", format!("{base}/music.json"), "catalog", "", true)
        .await;
    let sub = a
        .add("自建", base.clone(), "subsonic", "MY_TEST_KEY", false)
        .await;
    let user = phone.get("/api/music/library").await;
    assert_eq!(user["sources"].as_array().unwrap().len(), 1);
    assert_eq!(user["sources"][0]["endpoint"], "");
    let private = format!("/api/music/sources/{sub}/tracks");
    phone.call("GET", &private, Value::Null, S::NOT_FOUND).await;
    let local = a.get("/api/music/library").await;
    assert!(!local.to_string().contains("MY_TEST_KEY"));
    let rows = a.get(&format!("{private}?q=x")).await;
    assert_eq!(rows["items"][0]["title"], "云层");
    let subver = rows["items"][0]["version"].as_str().unwrap();
    let params = format!("w={}&source={sub}&id=42&v={subver}", a.ws);
    assert_eq!(
        a.get(&format!("/api/music/lyrics?{params}")).await["text"],
        "[00:05.200]静音样本\n"
    );
    assert_eq!(
        a.raw(&format!("/api/music/media?{params}&token=host"), None)
            .await
            .1,
        silent_wave()
    );
    assert_eq!(
        phone
            .raw(
                &format!("/api/music/media?{params}&token={}", phone.key),
                None
            )
            .await
            .0,
        S::NOT_FOUND
    );
    let page = phone
        .get(&format!("/api/music/sources/{cat}/tracks?q=%E6%BD%AE"))
        .await;
    let section = phone
        .get(&format!(
            "/api/music/sources/{cat}/tracks?channel=section%3A%E6%96%B0%E6%AD%8C"
        ))
        .await;
    assert_eq!(section["channels"][0], "新歌");
    assert_eq!(section["items"].as_array().unwrap().len(), 1);
    assert_eq!(page["items"].as_array().unwrap().len(), 2);
    assert!(!page.to_string().contains("silent.wav"));
    let rev = page["items"][0]["version"].as_str().unwrap();
    let p = format!("/api/music/media?w={}&source={cat}&id=one&v={rev}", a.ws);
    assert_eq!(phone.raw(&p, None).await.0, S::UNAUTHORIZED);
    let p = format!("{p}&token={}", phone.key);
    let (status, b) = phone.raw(&p, Some("bytes=0-13")).await;
    assert_eq!(status, S::PARTIAL_CONTENT);
    assert_eq!(b, &silent_wave()[0..14]);
    assert_eq!(
        phone.raw(&format!("{p}&kind=download"), None).await.0,
        S::FORBIDDEN
    );
    assert_eq!(
        phone
            .raw(&format!("/api/music/library?token={}", phone.key), None)
            .await
            .0,
        S::UNAUTHORIZED
    );
    let bad = a
        .add("无效", format!("{base}/unsafe.json"), "catalog", "", true)
        .await;
    a.call(
        "GET",
        &format!("/api/music/sources/{bad}/tracks"),
        Value::Null,
        S::FORBIDDEN,
    )
    .await;
    a.call(
        "DELETE",
        &format!("/api/music/sources/{cat}"),
        Value::Null,
        S::OK,
    )
    .await;
    assert_eq!(phone.raw(&p, None).await.0, S::NOT_FOUND);
    handle.abort();
    s.shutdown().await;
}

#[cfg(feature = "downloads")]
#[tokio::test]
async fn authorized_download_can_resume_and_never_overwrites() {
    let dir = tempfile::tempdir().unwrap();
    let (a, phone, s) = app(&dir).await;
    let counter = Arc::new(AtomicUsize::new(0));
    let (base, handle) = origin(counter.clone()).await;
    let cat = a
        .add("示例", format!("{base}/music.json"), "catalog", "", true)
        .await;
    let page = a.get(&format!("/api/music/sources/{cat}/tracks")).await;
    let rev = page["items"][0]["version"].as_str().unwrap();
    let body =
        |id: &str, folder: &str| json!({"source":cat,"id":id,"version":rev,"directory":folder});
    let bandwidth = "/api/music/jobs/bandwidth";
    assert_eq!(a.get(bandwidth).await["kib"], 0);
    phone
        .call("POST", bandwidth, json!({"kib":64}), S::FORBIDDEN)
        .await;
    a.call("POST", bandwidth, json!({"kib":7}), S::BAD_REQUEST)
        .await;
    a.post(bandwidth, json!({"kib":2048})).await;
    assert_eq!(a.get(bandwidth).await["kib"], 2048);
    let path = "/api/music/jobs";
    phone
        .call("POST", path, body("one", "Test"), S::FORBIDDEN)
        .await;
    a.call("POST", path, body("one", "../outside"), S::FORBIDDEN)
        .await;
    a.call("POST", path, body("two", "Media"), S::FORBIDDEN)
        .await;
    let task = a.post(path, body("one", "Media")).await;
    let id = task["id"].as_str().unwrap();
    a.until(id, "running").await;
    a.call("POST", path, body("one", "Media"), S::CONFLICT)
        .await;
    tokio::time::sleep(Duration::from_millis(435)).await;
    a.post(&format!("{path}/{id}/pause"), Value::Null).await;
    a.until(id, "paused").await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(!s.root().join("Media").exists());
    a.post(&format!("{path}/{id}/resume"), Value::Null).await;
    let done = a.until(id, "done").await;
    assert!(counter.load(Ordering::Relaxed) > 0);
    assert_eq!(
        std::fs::read(s.root().join(done["path"].as_str().unwrap())).unwrap(),
        silent_wave()
    );
    a.call("POST", path, body("one", "Media"), S::CONFLICT)
        .await;
    let page = a.get("/api/music/tracks").await;
    assert_eq!(page["items"][0]["title"], "潮汐");
    let row = &page["items"][0];
    let media = format!(
        "/api/music/media?w={}&source=host&id={}&v={}&token=host",
        a.ws,
        row["id"].as_str().unwrap(),
        row["version"].as_str().unwrap()
    );
    assert_eq!(
        a.raw(&media, Some("bytes=5-12")).await,
        (S::PARTIAL_CONTENT, silent_wave()[5..13].to_vec())
    );
    let wrong = a.post(path, body("wrong", "Rejected")).await;
    a.until(wrong["id"].as_str().unwrap(), "error").await;
    assert!(!s.root().join("Rejected").exists());
    let cancel = a.post(path, body("one", "Aborted")).await;
    let cid = cancel["id"].as_str().unwrap();
    a.post(&format!("{path}/{cid}/cancel"), Value::Null).await;
    a.until(cid, "cancelled").await;
    assert!(!s.root().join("Aborted").exists());
    std::fs::create_dir(s.root().join("Existing")).unwrap();
    let keep = s.root().join("Existing/北岸 - 潮汐.wav");
    std::fs::write(&keep, b"preserve").unwrap();
    let clash = a.post(path, body("one", "Existing")).await;
    a.until(clash["id"].as_str().unwrap(), "error").await;
    assert_eq!(std::fs::read(&keep).unwrap(), b"preserve");
    handle.abort();
    s.shutdown().await;
}

#[tokio::test]
async fn handoff_is_one_shot_and_requires_shared_source_and_receipt() {
    let dir = tempfile::tempdir().unwrap();
    let (a, phone, s) = app(&dir).await;
    let (base, handle) = origin(Default::default()).await;
    let offer = |source: &str, version: &str| json!({"action":"offer","source":source,"id":"one","version":version,"position":3.5,"rate":0.});
    let p = "/api/music/handoff";
    let private = a
        .add("专用", format!("{base}/music.json"), "catalog", "", false)
        .await;
    let list = a.get("/api/music/library").await;
    a.call(
        "POST",
        p,
        offer(&private, list["sources"][0]["revision"].as_str().unwrap()),
        S::NOT_FOUND,
    )
    .await;
    let source = a
        .add("共享", format!("{base}/music.json"), "catalog", "", true)
        .await;
    let page = phone
        .get(&format!("/api/music/sources/{source}/tracks"))
        .await;
    let v = page["items"][0]["version"].as_str().unwrap();
    let result = a.post(p, offer(&source, v)).await;
    let code = &result["code"];
    let status = json!({"action":"status","code":code,"ticket":result["ticket"]});
    let get = json!({"action":"receive","code":code});
    let first = phone.post(p, get.clone()).await;
    assert_eq!(first["track"]["id"], "one");
    assert_eq!(first["position"], 3.5);
    assert!(!first.to_string().contains(&base));
    phone.call("POST", p, get, S::NOT_FOUND).await;
    phone
        .call(
            "POST",
            p,
            json!({"action":"confirm","code":code,"receipt":"wrong"}),
            S::NOT_FOUND,
        )
        .await;
    assert_eq!(a.post(p, status.clone()).await["done"], false);
    phone
        .post(
            p,
            json!({"action":"confirm","code":code,"receipt":first["receipt"]}),
        )
        .await;
    assert_eq!(a.post(p, status).await["done"], true);
    let ticket = a.post(p, offer(&source, v)).await;
    a.call(
        "DELETE",
        &format!("/api/music/sources/{source}"),
        Value::Null,
        S::OK,
    )
    .await;
    phone
        .call(
            "POST",
            p,
            json!({"action":"receive","code":ticket["code"]}),
            S::NOT_FOUND,
        )
        .await;
    handle.abort();
    s.shutdown().await;
}

#[tokio::test]
async fn directory_only_devices_cannot_discover_tracks_or_accept_a_handoff() {
    use meridian_core::platform::share::DeviceAccess;
    let dir = tempfile::tempdir().unwrap();
    let (host, _, service) = app(&dir).await;
    let store = ShareDeviceStore::open(&dir.path().join("data"));
    let user = store.create(Some("limited")).unwrap();
    let path = service.root().join("allowed");
    std::fs::create_dir_all(&path).unwrap();
    store
        .save_directory_group(None, "music scope", vec![path.display().to_string()])
        .unwrap();
    let group = store.directory_groups().unwrap()[0].id.clone();
    store
        .set_device_access(
            &user.id,
            DeviceAccess::Directories {
                groups: vec![group],
            },
        )
        .unwrap();
    let limited = Client {
        router: build_router(
            service.clone(),
            None,
            Some(store),
            Some(AccessScope::Remote),
            ServerMeta {
                host: "127.0.0.1".into(),
                port: 0,
                lan_urls: vec![],
                token_required: true,
            },
            vec![],
        ),
        key: user.token,
        ws: service.workspace_id().to_owned(),
    };
    assert_eq!(host.get("/api/capabilities").await["music"], true);
    assert_eq!(limited.get("/api/capabilities").await["music"], false);
    for endpoint in ["library", "tracks", "media", "lyrics"] {
        limited
            .call(
                "GET",
                &format!("/api/music/{endpoint}"),
                Value::Null,
                S::FORBIDDEN,
            )
            .await;
    }
    for endpoint in ["folders", "scan", "sources", "watch", "handoff"] {
        limited
            .call(
                "POST",
                &format!("/api/music/{endpoint}"),
                json!({}),
                S::FORBIDDEN,
            )
            .await;
    }
    service.shutdown().await;
}

#[tokio::test]
async fn refresh_and_concurrent_searches_do_not_block_playback() {
    use tokio::{sync::Semaphore, time::timeout};
    let dir = tempfile::tempdir().unwrap();
    let (a, _, service) = app(&dir).await;
    let entered = Arc::new(Semaphore::new(0));
    let unblock = Arc::new(Semaphore::new(1));
    let fixture = Router::new()
        .route(
            "/catalog/{id}",
            get({
                let entered = entered.clone();
                let unblock = unblock.clone();
                move || {
                    let entered = entered.clone();
                    let unblock = unblock.clone();
                    async move {
                        entered.add_permits(1);
                        unblock.acquire().await.unwrap().forget();
                        Json(json!({"tracks":[{"id":"one","title":"测试","stream":"/tone.wav"}]}))
                    }
                }
            }),
        )
        .route(
            "/tone.wav",
            get(|| async { ([("Content-Type", "audio/wav")], silent_wave()) }),
        );
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", socket.local_addr().unwrap());
    let site = tokio::spawn(async move { axum::serve(socket, fixture).await.unwrap() });
    let cat = a
        .add("初始目录", format!("{base}/catalog/0"), "catalog", "", true)
        .await;
    let p = format!("/api/music/sources/{cat}/tracks");
    let page = a.get(&p).await;
    entered.acquire().await.unwrap().forget();
    let v = page["items"][0]["version"].as_str().unwrap();
    let media = format!(
        "/api/music/media?w={}&source={cat}&id=one&v={v}&token=host",
        a.ws
    );
    let user = a.clone();
    let refresh = tokio::spawn(async move { user.get(&format!("{p}?refresh=true")).await });
    let limit = Duration::from_secs(5);
    timeout(limit, entered.acquire())
        .await
        .unwrap()
        .unwrap()
        .forget();
    let response = timeout(limit, a.raw(&media, None))
        .await
        .expect("playback waited for refresh");
    assert_eq!(response, (S::OK, silent_wave()));
    unblock.add_permits(1);
    refresh.await.unwrap();

    let (home, sub) = origin(Default::default()).await;
    let id = a.add("家庭", home, "subsonic", "MY_TEST_KEY", false).await;
    let library = a.get("/api/music/library").await;
    let v = library["sources"]
        .as_array()
        .unwrap()
        .iter()
        .find(|x| x["id"] == id)
        .unwrap()["revision"]
        .as_str()
        .unwrap();
    let mut searches = tokio::task::JoinSet::new();
    for k in 1..=6 {
        let source = a
            .add(
                &format!("其他来源{k}"),
                format!("{base}/catalog/{k}"),
                "catalog",
                "",
                true,
            )
            .await;
        let user = a.clone();
        searches.spawn(async move {
            user.get(&format!("/api/music/sources/{source}/tracks"))
                .await
        });
    }
    timeout(limit, entered.acquire_many(4))
        .await
        .unwrap()
        .unwrap()
        .forget();
    let media = format!(
        "/api/music/media?w={}&source={id}&id=42&v={v}&token=host",
        a.ws
    );
    let response = timeout(limit, a.raw(&media, None))
        .await
        .expect("searches occupied all playback slots");
    assert_eq!(response, (S::OK, silent_wave()));
    assert_eq!(entered.available_permits(), 0);
    unblock.add_permits(6);
    while let Some(result) = searches.join_next().await {
        result.unwrap();
    }
    sub.abort();
    site.abort();
    service.shutdown().await;
}
