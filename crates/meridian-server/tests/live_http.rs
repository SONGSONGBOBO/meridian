#![cfg(feature = "videos")]
//! All HTTP origins and all media are disposable fixtures on the test host.
use axum::{
    body::{to_bytes, Body},
    http::{HeaderMap, Request, StatusCode as S, Uri},
    response::IntoResponse,
    routing::get,
    Router,
};
use meridian_core::{
    models::{AccessScope, ServerMeta},
    platform::share::{DeviceAccess, ShareDeviceStore},
    AppService, CoreConfig,
};
use meridian_server::http::build_router;
use serde_json::{json, Value};
use std::{
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    },
    time::Duration,
};
use tower::ServiceExt;

struct Site {
    base: String,
    task: tokio::task::JoinHandle<()>,
    touched: Arc<AtomicBool>,
    fail: Arc<AtomicBool>,
    hits: Arc<AtomicUsize>,
}
impl Drop for Site {
    fn drop(&mut self) {
        self.task.abort()
    }
}
async fn origin(files: Option<std::path::PathBuf>) -> Site {
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", socket.local_addr().unwrap());
    let touched = Arc::new(AtomicBool::new(false));
    let fail = Arc::new(AtomicBool::new(false));
    let hits = Arc::new(AtomicUsize::new(0));
    let reject = fail.clone();
    let leaked = touched.clone();
    let segments = hits.clone();
    let app=Router::new().fallback(get(move|uri:Uri,h:HeaderMap|{
        let leaked=leaked.clone();let reject=reject.clone();let files=files.clone();let segments=segments.clone();
        async move{
            if h.contains_key("authorization") || h.contains_key("cookie") || h.contains_key("x-meridian-token")
                || uri.to_string().contains("host-token"){leaked.store(true,Ordering::SeqCst)}
            match uri.path(){
                "/list.m3u" if reject.load(Ordering::SeqCst)=>S::SERVICE_UNAVAILABLE.into_response(),
                "/list.m3u"=> "#EXTM3U\n#EXTINF:-1 tvg-id=\"news\" tvg-logo=\"/logo\" group-title=\"本地\" catchup-source=\"/feed.m3u8?at={utc}&dur={duration}\",新闻\n/master.m3u8?key=station_secret\n".into_response(),
                "/get.php" if uri.query().unwrap_or("").contains("password=my_password")=>
                    "#EXTM3U\n#EXTINF:-1,账号频道\n/feed.m3u8?pass=my_password\n".into_response(),
                "/master.m3u8"=> "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=256000,CODECS=\"avc1.42E01E,mp4a.40.2\"\nfeed.m3u8?access=secret\n".into_response(),
                "/feed.m3u8"=>"#EXTM3U\n#EXT-X-TARGETDURATION:3\n#EXT-X-MEDIA-SEQUENCE:1\n#EXTINF:3,\nchunk.ts?seg=secret\n#EXT-X-ENDLIST\n".into_response(),
                "/bad.m3u8"=>"#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nhttp://127.0.0.1:1/private\n".into_response(),
                "/cross.m3u8"=>(S::FOUND,[("location","http://127.0.0.1:1/elsewhere")]).into_response(),
                "/chunk.ts"=>{
                    segments.fetch_add(1,Ordering::SeqCst);
                    if h.get("range").and_then(|v|v.to_str().ok())==Some("bytes=2-5"){
                        (S::PARTIAL_CONTENT,[("content-range","bytes 2-5/10")],"2345").into_response()
                    }else{"0123456789".into_response()}
                }
                "/logo"=>b"\x89PNG\r\n\x1a\nsample".to_vec().into_response(),
                _=>{
                    if let Some(path)=files{
                        let name=uri.path().trim_start_matches('/');
                        if name.contains(['\\','/',':']) || name.starts_with('.') {return S::NOT_FOUND.into_response()}
                        if let Ok(bytes)=tokio::fs::read(path.join(name)).await{return bytes.into_response()}
                    }
                    S::NOT_FOUND.into_response()
                }
            }
        }
    }));
    let task = tokio::spawn(async move { axum::serve(socket, app).await.unwrap() });
    Site {
        base,
        task,
        touched,
        fail,
        hits,
    }
}
#[derive(Clone)]
struct Client {
    app: Router,
    token: String,
    workspace: String,
}
impl Client {
    async fn api(&self, method: &str, uri: &str, body: Value, expected: S) -> Value {
        let req = Request::builder()
            .method(method)
            .uri(uri)
            .header("x-meridian-workspace", &self.workspace)
            .header("authorization", format!("Bearer {}", self.token))
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        let res = self.app.clone().oneshot(req).await.unwrap();
        let code = res.status();
        let bytes = to_bytes(res.into_body(), 32 * 1024 * 1024).await.unwrap();
        assert_eq!(
            code,
            expected,
            "{method} {uri} {}",
            String::from_utf8_lossy(&bytes)
        );
        serde_json::from_slice(&bytes).unwrap_or_else(|_| json!(String::from_utf8_lossy(&bytes)))
    }
    async fn get(&self, path: &str) -> Value {
        self.api("GET", path, Value::Null, S::OK).await
    }
    async fn post(&self, path: &str, data: Value) -> Value {
        self.api("POST", path, data, S::OK).await
    }
    async fn catalog(&self) -> Value {
        self.get("/api/live/catalog").await
    }
    async fn media(&self, uri: &str, range: Option<&str>, expected: S) -> Vec<u8> {
        let mut req = Request::builder().uri(uri);
        if let Some(range) = range {
            req = req.header("range", range)
        }
        let res = self
            .app
            .clone()
            .oneshot(req.body(Body::empty()).unwrap())
            .await
            .unwrap();
        let code = res.status();
        if expected.is_success() {
            assert!(res.headers()["cache-control"]
                .to_str()
                .unwrap()
                .contains("no-store"))
        }
        let out = to_bytes(res.into_body(), 48 * 1024 * 1024)
            .await
            .unwrap()
            .to_vec();
        assert_eq!(
            code,
            expected,
            "{}",
            String::from_utf8_lossy(&out[..out.len().min(2048)])
        );
        out
    }
    async fn tune(&self, station: &Value, mode: &str) -> Value {
        self.post(
            "/api/live/play",
            json!({"channelId":station["id"],"lineId":station["lines"][0]["id"],"mode":mode}),
        )
        .await
    }
}
struct Fixture {
    web: Client,
    tv: Client,
    devices: Arc<ShareDeviceStore>,
    svc: AppService,
}
async fn fixture(tmp: &tempfile::TempDir, root: &str, tools: bool) -> Fixture {
    let data = tmp.path().join("data");
    let mut config = CoreConfig::new(tmp.path().join(root), data.clone());
    config.discover_tools = false;
    if tools {
        let path = std::env::split_paths(&std::env::var_os("PATH").unwrap())
            .map(|p| p.join(format!("ffmpeg{}", std::env::consts::EXE_SUFFIX)))
            .find(|f| f.is_file())
            .unwrap();
        config.ffmpeg_path = Some(path)
    }
    let svc = AppService::new(config).await.unwrap();
    let devices = ShareDeviceStore::open(&data);
    let tv = devices.create(Some("客厅")).unwrap();
    let build = |local: bool| {
        let app = build_router(
            svc.clone(),
            if local {
                Some("host-token".into())
            } else {
                None
            },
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
            app,
            token: if local {
                "host-token".into()
            } else {
                tv.token.clone()
            },
            workspace: svc.workspace_id().into(),
        }
    };
    Fixture {
        web: build(true),
        tv: build(false),
        devices,
        svc,
    }
}
fn sub(site: &Site) -> Value {
    json!({"name":"测试订阅","kind":"subscription","url":format!("{}/list.m3u",site.base),"lan":true,"share":"all"})
}
fn child(manifest: &str, body: &[u8]) -> String {
    let name = std::str::from_utf8(body)
        .unwrap()
        .lines()
        .find(|s| !s.starts_with('#') && !s.is_empty())
        .unwrap();
    format!("{}/{}", manifest.rsplit_once('/').unwrap().0, name)
}

#[tokio::test]
async fn hls_grants_and_device_rotation() {
    let tmp = tempfile::tempdir().unwrap();
    let f = fixture(&tmp, "a", false).await;
    let site = origin(None).await;
    let caps = f.tv.get("/api/capabilities").await;
    assert_eq!(caps["liveTv"], true);
    let mut stale = f.web.clone();
    stale.workspace = "old-root".into();
    stale
        .api("POST", "/api/live/sources", sub(&site), S::CONFLICT)
        .await;
    f.tv.api("POST", "/api/live/sources", sub(&site), S::FORBIDDEN)
        .await;
    f.web.post("/api/live/sources", sub(&site)).await;
    let view = f.tv.catalog().await;
    assert_eq!(view["admin"], false);
    assert_eq!(view["sources"], json!([]));
    assert!(!view.to_string().contains("secret"));
    assert!(!view.to_string().contains(&site.base));
    let station = &view["channels"][0];
    assert_eq!(station["name"], "新闻");
    let logo = format!("{}?token={}", station["logo"].as_str().unwrap(), f.tv.token);
    assert!(f.tv.media(&logo, None, S::OK).await.starts_with(b"\x89PNG"));
    let ticket = f.tv.tune(station, "auto").await;
    assert_eq!(ticket["mode"], "proxy");
    let path = ticket["path"].as_str().unwrap();
    f.web.media(path, None, S::NOT_FOUND).await;
    let main = f.tv.media(path, None, S::OK).await;
    let variant = child(path, &main);
    let media = f.tv.media(&variant, None, S::OK).await;
    let segment = child(&variant, &media);
    for data in [&main, &media] {
        let raw = String::from_utf8_lossy(data);
        assert!(!raw.contains("secret") && !raw.contains("http"));
    }
    assert_eq!(
        f.tv.media(&segment, Some("bytes=2-5"), S::PARTIAL_CONTENT)
            .await,
        b"2345"
    );
    let second = f.tv.tune(station, "proxy").await;
    let shared = segment.replace(
        ticket["sessionId"].as_str().unwrap(),
        second["sessionId"].as_str().unwrap(),
    );
    let (first_bytes, second_bytes) = tokio::join!(
        f.tv.media(&segment, None, S::OK),
        f.tv.media(&shared, None, S::OK)
    );
    assert_eq!(first_bytes, b"0123456789");
    assert_eq!(first_bytes, second_bytes);
    assert_eq!(site.hits.load(Ordering::SeqCst), 2);
    assert!(!site.touched.load(Ordering::SeqCst));
    f.tv.post("/api/live/stop", json!({"sessionId":ticket["sessionId"]}))
        .await;
    f.tv.media(&segment, None, S::NOT_FOUND).await;
    let dev = f.devices.list().remove(0);
    f.devices.rotate_token(&dev.id).unwrap();
    f.tv.media(&shared, None, S::NOT_FOUND).await;
    f.tv.api("GET", "/api/live/catalog", json!({}), S::UNAUTHORIZED)
        .await;
    f.svc.shutdown().await;
}

#[tokio::test]
async fn merged_sources_are_scoped_and_refresh_is_atomic() {
    let tmp = tempfile::tempdir().unwrap();
    let f = fixture(&tmp, "a", false).await;
    let site = origin(None).await;
    let private = json!({"kind":"list","name":"主机专用","text":"#EXTM3U\n#EXTINF:-1 tvg-id=\"news\" group-title=\"秘密分组\",内部标识\nhttps://example.com/private.m3u8"});
    f.web.post("/api/live/sources", private).await;
    assert_eq!(f.tv.catalog().await["channels"], json!([]));
    let added = f.web.post("/api/live/sources", sub(&site)).await;
    let path = format!("/api/live/sources/{}", added["id"].as_str().unwrap());
    let host = f.web.catalog().await;
    assert_eq!(host["channels"].as_array().unwrap().len(), 1);
    assert_eq!(host["channels"][0]["lines"].as_array().unwrap().len(), 2);
    let view = f.tv.catalog().await;
    assert_eq!(view["channels"][0]["name"], "新闻");
    assert_eq!(view["channels"][0]["lines"].as_array().unwrap().len(), 1);
    assert!(!view.to_string().contains("内部标识"));
    assert!(!view.to_string().contains("秘密分组"));
    let channel = &view["channels"][0];
    let ticket = f.tv.tune(channel, "auto").await;
    f.web.post(&format!("{path}/refresh"), json!({})).await;
    assert_eq!(view["channels"], f.tv.catalog().await["channels"]);
    site.fail.store(true, Ordering::SeqCst);
    f.web
        .api(
            "POST",
            &format!("{path}/refresh"),
            json!({}),
            S::SERVICE_UNAVAILABLE,
        )
        .await;
    assert_eq!(view["channels"], f.tv.catalog().await["channels"]);
    f.web
        .api(
            "PUT",
            &path,
            json!({"share":"selected","devices":["someone-else"]}),
            S::OK,
        )
        .await;
    assert_eq!(f.tv.catalog().await["channels"], json!([]));
    f.tv.media(ticket["path"].as_str().unwrap(), None, S::NOT_FOUND)
        .await;
    let device = f.devices.list().remove(0);
    f.web
        .api(
            "PUT",
            &path,
            json!({"share":"selected","devices":[device.id],"direct":true}),
            S::OK,
        )
        .await;
    let next = f.tv.catalog().await;
    assert!(next["channels"][0]["lines"][0]["directUrl"]
        .as_str()
        .unwrap()
        .starts_with(&site.base));
    f.devices
        .set_device_access(&device.id, DeviceAccess::Host)
        .unwrap();
    assert_eq!(f.tv.catalog().await["admin"], false);
    f.tv.api("DELETE", &path, json!({}), S::FORBIDDEN).await;
    f.web.api("DELETE", &path, json!({}), S::OK).await;
    assert_eq!(f.tv.catalog().await["channels"], json!([]));
    assert_eq!(f.web.catalog().await["channels"][0]["name"], "内部标识");
    f.svc.shutdown().await;
}

#[tokio::test]
async fn restricted_devices_and_invalid_policies_cannot_browse_shared_channels() {
    let tmp = tempfile::tempdir().unwrap();
    let f = fixture(&tmp, "share", false).await;
    f.web
        .post(
            "/api/live/sources",
            json!({"kind":"list","name":"News","text":"https://example.com/live.m3u8","share":"all"}),
        )
        .await;
    let dev = f.devices.list().remove(0);
    assert_eq!(
        f.tv.catalog().await["channels"].as_array().unwrap().len(),
        1
    );
    assert_eq!(f.web.catalog().await["devices"][0]["id"], dev.id);

    // A host may be reopening a profile from a build with directory policies.
    // A restricted or unreadable policy must never default to global access.
    for policy in [r#"{"mode":"directories","groups":["private"]}"#, "invalid"] {
        sqlx::query("UPDATE share_devices SET access_policy=? WHERE id=?")
            .bind(policy)
            .bind(&dev.id)
            .execute(f.svc.pool())
            .await
            .unwrap();
        let store = ShareDeviceStore::open(&tmp.path().join("data"));
        let router = build_router(
            f.svc.clone(),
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
        );
        let response = router
            .oneshot(
                Request::get("/api/live/catalog")
                    .header("authorization", format!("Bearer {}", dev.token))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert!(matches!(response.status(), S::UNAUTHORIZED | S::FORBIDDEN));
        assert_eq!(f.web.catalog().await["devices"], json!([]));
    }
    f.svc.shutdown().await;
}

#[tokio::test]
async fn two_viewers_one_stops_and_one_loses_scope() {
    let tmp = tempfile::tempdir().unwrap();
    let f = fixture(&tmp, "a", false).await;
    let site = origin(None).await;
    f.web.post("/api/live/sources", sub(&site)).await;
    let old = f.devices.list().remove(0);
    let another = f.devices.create(Some("卧室")).unwrap();
    let tv2 = Client {
        token: another.token,
        ..f.tv.clone()
    };
    let catalog = f.tv.catalog().await;
    let channel = &catalog["channels"][0];
    let first = f.tv.tune(channel, "proxy").await;
    let second = tv2.tune(channel, "proxy").await;
    tv2.api(
        "POST",
        "/api/live/stop",
        json!({"sessionId":first["sessionId"]}),
        S::NOT_FOUND,
    )
    .await;
    let path = first["path"].as_str().unwrap();
    f.tv.media(path, None, S::OK).await;
    tv2.post("/api/live/stop", json!({"sessionId":second["sessionId"]}))
        .await;
    f.tv.media(path, None, S::OK).await;
    f.devices.revoke(&old.id).unwrap();
    f.tv.media(path, None, S::NOT_FOUND).await;
    tv2.media(second["path"].as_str().unwrap(), None, S::NOT_FOUND)
        .await;
    assert!(!site.touched.load(Ordering::SeqCst));
    f.svc.shutdown().await;
}
#[tokio::test]
async fn root_isolation_edits_and_export() {
    let tmp = tempfile::tempdir().unwrap();
    let f = fixture(&tmp, "a", false).await;
    let result=f.web.post("/api/live/sources",json!({"name":"家庭","kind":"list","text":"测试,#genre#\n体育,https://example.com/tv.m3u8\n体育,https://example.com/two.m3u8"})).await;
    let book = f.web.catalog().await;
    assert_eq!(book["settings"]["recordLimitGiB"], 20);
    assert_eq!(result["count"], 2);
    let station = &book["channels"][0];
    let lines = &station["lines"];
    let path = format!("/api/live/channels/{}", station["id"].as_str().unwrap());
    f.web
        .api(
            "PUT",
            &path,
            json!({"name":"体育直播","group":"球赛","number":42,"lines":[lines[1],lines[0]]}),
            S::OK,
        )
        .await;
    let saved = f.web.catalog().await;
    assert_eq!(saved["channels"][0]["lines"][0]["id"], lines[1]["id"]);
    let m3u = f.web.get("/api/live/export?format=m3u").await;
    assert!(m3u.as_str().unwrap().contains("体育直播"));
    f.tv.api(
        "GET",
        "/api/live/export?format=json",
        json!({}),
        S::FORBIDDEN,
    )
    .await;
    f.web
        .api(
            "PUT",
            "/api/live/settings",
            json!({"software":true,"encoder":"auto","recordLimitGiB":8,"timeshiftMinutes":5}),
            S::OK,
        )
        .await;
    f.svc.shutdown().await;
    drop(f);
    let b = fixture(&tmp, "b", false).await;
    assert_eq!(b.web.catalog().await["channels"], json!([]));
    b.svc.shutdown().await;
    drop(b);
    let a = fixture(&tmp, "a", false).await;
    let restored = a.web.catalog().await;
    assert_eq!(restored["channels"][0]["number"], 42);
    assert_eq!(restored["settings"]["software"], true);
    a.web.api("DELETE", &path, json!({}), S::OK).await;
    assert_eq!(a.web.catalog().await["channels"], json!([]));
    a.svc.shutdown().await;
}

#[tokio::test]
async fn safe_origins_bearers_xtream_and_standalone_names() {
    let tmp = tempfile::tempdir().unwrap();
    let f = fixture(&tmp, "a", false).await;
    let site = origin(None).await;
    for raw in [
        "file:///private",
        "http://127.0.0.1:8080/local",
        "http://169.254.169.254/",
        "udp://239.22.33.44:4000",
    ] {
        f.web
            .api(
                "POST",
                "/api/live/sources",
                json!({"name":"禁止","kind":"list","text":raw}),
                S::BAD_REQUEST,
            )
            .await;
    }
    for (name, path) in [("跨域清单", "bad.m3u8"), ("重定向", "cross.m3u8")] {
        let url = format!("{}/{path}", site.base);
        f.web
            .post(
                "/api/live/sources",
                json!({"name":name,"kind":"list","text":url,"lan":true}),
            )
            .await;
        let v = f.web.catalog().await;
        let station = v["channels"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["name"] == name)
            .unwrap();
        let t = f.web.tune(station, "auto").await;
        f.web
            .media(t["path"].as_str().unwrap(), None, S::BAD_REQUEST)
            .await;
        f.web
            .api(
                "POST",
                "/api/live/play",
                json!({"mode":"software","channelId":station["id"]}),
                S::FORBIDDEN,
            )
            .await;
        f.web
            .api(
                "POST",
                "/api/live/play",
                json!({"mode":"remux","channelId":station["id"]}),
                S::SERVICE_UNAVAILABLE,
            )
            .await;
    }
    f.web.post("/api/live/sources",json!({"name":"X","kind":"xtream","url":site.base,"username":"my_user","password":"my_password","lan":true,"direct":true,"share":"all"})).await;
    let host = f.web.catalog().await;
    let view = f.tv.catalog().await;
    assert_eq!(host["channels"].as_array().unwrap().len(), 3);
    assert_eq!(view["channels"].as_array().unwrap().len(), 1);
    assert_eq!(view["channels"][0]["lines"][0]["directUrl"], Value::Null);
    for data in [view, host, f.web.get("/api/live/export?format=json").await] {
        assert!(!data.to_string().contains("my_password"));
        assert!(!data.to_string().contains("my_user"));
    }
    assert!(!site.touched.load(Ordering::SeqCst));
    f.svc.shutdown().await;
}
#[tokio::test]
async fn xmltv_and_archive_access() {
    let tmp = tempfile::tempdir().unwrap();
    let f = fixture(&tmp, "a", false).await;
    let site = origin(None).await;
    f.web.post("/api/live/sources", sub(&site)).await;
    let now = chrono::Utc::now().timestamp();
    let ts = |n| {
        chrono::DateTime::from_timestamp(n, 0)
            .unwrap()
            .format("%Y%m%d%H%M%S +0000")
            .to_string()
    };
    let data=format!("<tv><programme channel=\"news\" start=\"{}\" stop=\"{}\"><title>午间新闻</title><desc>测试</desc></programme></tv>",ts(now-600),ts(now-300));
    let guide = f
        .web
        .post(
            "/api/live/sources",
            json!({"kind":"guide","name":"节目单","text":data}),
        )
        .await;
    let cat = f.tv.catalog().await;
    let station = &cat["channels"][0];
    let path = format!(
        "/api/live/guide?channelId={}",
        station["id"].as_str().unwrap()
    );
    assert_eq!(f.tv.get(&path).await["programs"], json!([]));
    f.web
        .api(
            "PUT",
            &format!("/api/live/sources/{}", guide["id"].as_str().unwrap()),
            json!({"share":"all"}),
            S::OK,
        )
        .await;
    let programs = f.tv.get(&path).await;
    assert_eq!(programs["programs"][0]["title"], "午间新闻");
    assert_eq!(programs["programs"][0]["catchup"], true);
    let ticket =
        f.tv.post(
            "/api/live/play",
            json!({"channelId":station["id"],"start":now-600,"end":now-300}),
        )
        .await;
    let media =
        f.tv.media(ticket["path"].as_str().unwrap(), None, S::OK)
            .await;
    assert!(String::from_utf8_lossy(&media).contains("#EXTINF"));
    f.tv.api(
        "POST",
        "/api/live/play",
        json!({"channelId":station["id"],"start":0,"end":now}),
        S::BAD_REQUEST,
    )
    .await;
    f.tv.api(
        "POST",
        "/api/live/recordings",
        json!({"channelId":station["id"],"start":now,"end":now+200}),
        S::FORBIDDEN,
    )
    .await;
    f.svc.shutdown().await;
}

fn fixture_ffmpeg(dir: &std::path::Path) {
    let ok = std::process::Command::new("ffmpeg")
        .current_dir(dir)
        .args([
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            "error",
            "-filter_threads",
            "1",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=320x180:rate=25:duration=9",
            "-f",
            "lavfi",
            "-i",
            "anullsrc=r=48000:cl=stereo",
            "-t",
            "9",
            "-threads",
            "2",
            "-c:v",
            "libx264",
            "-g",
            "25",
            "-sc_threshold",
            "0",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-f",
            "hls",
            "-hls_time",
            "1",
            "-hls_list_size",
            "0",
            "video.m3u8",
        ])
        .status()
        .unwrap();
    assert!(ok.success());
}
#[tokio::test]
#[ignore = "requires local FFmpeg with lavfi, H.264 and AAC"]
async fn probe_remux_timeshift_record_and_replay() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("fixtures");
    std::fs::create_dir(&root).unwrap();
    fixture_ffmpeg(&root);
    let f = fixture(&tmp, "shared", true).await;
    let site = origin(Some(root)).await;
    let added=f.web.post("/api/live/sources",json!({"name":"合成样片","kind":"list","text":format!("{}/video.m3u8",site.base),"lan":true,"share":"all"})).await;
    let v = f.tv.catalog().await;
    let station = &v["channels"][0];
    let probe = f
        .web
        .post("/api/live/probe", json!({"channelId":station["id"]}))
        .await;
    assert_eq!(probe["ok"], true, "{probe}");
    assert_eq!(probe["width"], 320);
    assert_eq!(probe["height"], 180);
    for mode in ["remux", "timeshift", "audio"] {
        let t = f.tv.tune(station, mode).await;
        let path = t["path"].as_str().unwrap();
        let data = f.tv.media(path, None, S::OK).await;
        let part = child(path, &data);
        assert!(part.ends_with(".m4s"));
        let init =
            f.tv.media(&path.replace("index.m3u8", "init.mp4"), None, S::OK)
                .await;
        assert_eq!(&init[4..8], b"ftyp");
        assert!(f.tv.media(&part, None, S::OK).await.len() > 100);
        f.tv.post("/api/live/stop", json!({"sessionId":t["sessionId"]}))
            .await;
        f.tv.media(&part, None, S::NOT_FOUND).await;
    }
    let now = chrono::Utc::now().timestamp();
    let later = f
        .web
        .post(
            "/api/live/recordings",
            json!({"channelId":station["id"],"start":now+250,"end":now+500}),
        )
        .await;
    f.web
        .post(
            &format!(
                "/api/live/recordings/{}/stop",
                later["id"].as_str().unwrap()
            ),
            json!({}),
        )
        .await;
    assert_eq!(
        f.web.catalog().await["recordings"][0]["status"],
        "cancelled"
    );
    let rec = f
        .web
        .post(
            "/api/live/recordings",
            json!({"title":"新闻","channelId":station["id"],"start":now,"end":now+30}),
        )
        .await;
    for _ in 0..160 {
        let state = f.web.catalog().await;
        if state["recordings"][0]["status"] == "ready" {
            break;
        }
        assert_ne!(state["recordings"][0]["status"], "failed", "{state}");
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    assert_eq!(f.tv.catalog().await["recordings"][0]["title"], "新闻");
    let replay =
        f.tv.post("/api/live/play", json!({"recordingId":rec["id"]}))
            .await;
    assert_eq!(replay["format"], "mp4");
    let path = replay["path"].as_str().unwrap();
    let start =
        f.tv.media(path, Some("bytes=0-15"), S::PARTIAL_CONTENT)
            .await;
    assert_eq!(&start[4..8], b"ftyp");
    f.web
        .api(
            "PUT",
            &format!("/api/live/sources/{}", added["id"].as_str().unwrap()),
            json!({"enabled":false}),
            S::OK,
        )
        .await;
    f.tv.media(path, None, S::NOT_FOUND).await;
    f.web
        .api(
            "DELETE",
            &format!("/api/live/recordings/{}", rec["id"].as_str().unwrap()),
            json!({}),
            S::OK,
        )
        .await;
    assert!(std::fs::read_dir(tmp.path().join("shared"))
        .unwrap()
        .all(|e| !e.unwrap().path().ends_with("live-recordings")));
    assert!(!site.touched.load(Ordering::SeqCst));
    f.svc.shutdown().await;
}
