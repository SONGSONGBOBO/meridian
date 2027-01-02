#![cfg(feature = "videos")]
//! Full-stack HTTP tests. Only disposable loopback origins, no external service.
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
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use tower::ServiceExt;

struct Site {
    prefix: String,
    requests: Arc<Mutex<Vec<String>>>,
    fail: Arc<AtomicBool>,
    task: tokio::task::JoinHandle<()>,
}
impl Drop for Site {
    fn drop(&mut self) {
        self.task.abort()
    }
}
async fn site() -> Site {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let prefix = format!("http://{}", listener.local_addr().unwrap());
    let requests = Arc::new(Mutex::new(Vec::new()));
    let events = requests.clone();
    let fail = Arc::new(AtomicBool::new(false));
    let down = fail.clone();
    let app=Router::new().fallback(get(move |uri:Uri,headers:HeaderMap|{
        let down=down.clone();let events=events.clone();
        async move{
            assert!(!headers.contains_key("authorization")&&!headers.contains_key("cookie")&&!headers.contains_key("x-meridian-workspace"));
            events.lock().unwrap().push(uri.to_string());
            if down.load(Ordering::Relaxed){return S::SERVICE_UNAVAILABLE.into_response()}
            let q:std::collections::HashMap<_,_>=url::form_urlencoded::parse(uri.query().unwrap_or("").as_bytes()).collect();
            let details=json!({"vod_id":"123456789123456789","vod_name":"风起","vod_total":"4","vod_year":"2026","vod_pic":"/cover.png?sig=secret","vod_play_url":"第1集$/v.m3u8?token=private#第3集$/bad.m3u8"});
            match uri.path() {
                "/feed"=>json!({"list":[details]}).to_string().into_response(),
                "/cms" if q.contains_key("ids")=>{
                    assert_eq!(q["ids"],"123456789123456789");
                    json!({"list":[details]}).to_string().into_response()
                }
                "/cms" if q.contains_key("pg") && q["pg"]=="2"=>json!({"pagecount":2,"list":[{"vod_id":"9","vod_name":"风起续作","vod_play_url":"正片$/v.m3u8"}]}).to_string().into_response(),
                "/cms"=>json!({"pagecount":"2","total":"2","list":[{"vod_id":"123456789123456789","vod_name":"风起","vod_year":"2026","vod_pic":"/cover.png?sig=secret"}]}).to_string().into_response(),
                "/xml"=>r#"<?xml version="1.0"?><rss version="5.1"><list pagecount="1" recordcount="1"><video><id>4</id><name>风起</name><year>2026</year><total>4</total><dl><dd flag="线路甲"><![CDATA[第4集$/v.m3u8?key=secret#第3集$/v.m3u8?episode=3]]></dd></dl></video></list></rss>"#.into_response(),
                "/jump"=>(S::FOUND,[("location","http://127.0.0.1:1/x")]).into_response(),
                "/cover.png"=>([("content-type","image/png")],b"\x89PNG\r\n\x1a\nnot_a_real_image".to_vec()).into_response(),
                "/bad.m3u8"=>"#EXTM3U\n#EXTINF:1,\nhttp://127.0.0.1:1/x\n#EXT-X-ENDLIST\n".into_response(),
                "/v.m3u8"=>"#EXTM3U\n#EXT-X-TARGETDURATION:3\n#EXTINF:2,\nseg.ts?sig=hidden\n#EXT-X-ENDLIST\n".into_response(),
                "/seg.ts"=>{let mut ts=vec![0u8;376];ts[0]=0x47;ts[188]=0x47;
                    ([("content-type","video/mp2t")],ts).into_response()},
                _=>S::NOT_FOUND.into_response()
            }
        }
    }));
    let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    Site {
        prefix,
        requests,
        fail,
        task,
    }
}
#[derive(Clone)]
struct Client {
    router: Router,
    workspace: String,
    token: String,
}
impl Client {
    async fn call(&self, method: &str, path: &str, data: Value, expected: S) -> Value {
        let req = Request::builder()
            .method(method)
            .uri(format!("/api/vod/{path}"))
            .header("authorization", format!("Bearer {}", self.token))
            .header("x-meridian-workspace", &self.workspace)
            .header("content-type", "application/json")
            .body(Body::from(data.to_string()))
            .unwrap();
        let res = self.router.clone().oneshot(req).await.unwrap();
        let status = res.status();
        let bytes = to_bytes(res.into_body(), 8 * 1024 * 1024).await.unwrap();
        assert_eq!(
            status,
            expected,
            "{method} {path} {}",
            String::from_utf8_lossy(&bytes)
        );
        serde_json::from_slice(&bytes).unwrap_or(Value::Null)
    }
    async fn stream(&self, path: &str, expected: S) -> String {
        let req = Request::builder().uri(path).body(Body::empty()).unwrap();
        let res = self.router.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), expected);
        let bytes = to_bytes(res.into_body(), 1 << 20).await.unwrap();
        String::from_utf8_lossy(&bytes).into_owned()
    }
    async fn post(&self, path: &str, body: Value) -> Value {
        self.call("POST", path, body, S::OK).await
    }
    async fn list(&self) -> Value {
        self.call("GET", "sources", Value::Null, S::OK).await
    }
    async fn search(&self, src: &Value, keyword: &str) -> Value {
        self.post(
            "search",
            json!({"sourceId":src["id"],"version":src["version"],"keyword":keyword}),
        )
        .await
    }
    async fn open(&self, page: &Value) -> Value {
        self.post("open", json!({"items":[{"batch":page["batch"],"index":0}]}))
            .await
    }
}
struct Fixture {
    svc: AppService,
    host: Client,
    viewer: Client,
    other: Client,
    store: Arc<ShareDeviceStore>,
}
async fn fixture(dir: &tempfile::TempDir, root: &str) -> Fixture {
    let data = dir.path().join("data");
    let mut config = CoreConfig::new(dir.path().join(root), &data);
    config.discover_tools = false;
    let svc = AppService::new(config).await.unwrap();
    let store = ShareDeviceStore::open(&data);
    let create = |local, token: String| Client {
        router: build_router(
            svc.clone(),
            if local { Some(token.clone()) } else { None },
            if local { None } else { Some(store.clone()) },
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
        ),
        workspace: svc.workspace_id().into(),
        token,
    };
    let host = create(true, "test-host".into());
    let viewer = create(false, store.create(Some("手机")).unwrap().token);
    let other = Client {
        token: store.create(Some("平板")).unwrap().token,
        ..viewer.clone()
    };
    Fixture {
        host,
        viewer,
        other,
        svc,
        store,
    }
}
fn config(site: &Site, kind: &str, path: &str) -> Value {
    json!({"config":{"kind":kind,"name":kind,"url":format!("{}/{path}",site.prefix),"lan":true}})
}
fn search(s: &Value) -> Value {
    json!({"sourceId":s["id"],"version":s["version"]})
}
#[tokio::test]
async fn guarded_catalog_and_ticket_revalidation() {
    let dir = tempfile::tempdir().unwrap();
    let f = fixture(&dir, "a").await;
    let s = site().await;
    let mut spec = config(&s, "subscription", "feed");
    let mut stale = f.host.clone();
    stale.workspace = "old".into();
    stale
        .call("POST", "sources", spec.clone(), S::CONFLICT)
        .await;
    f.viewer
        .call("POST", "sources", spec.clone(), S::FORBIDDEN)
        .await;
    assert!(s.requests.lock().unwrap().is_empty());
    f.host.post("sources/check", spec.clone()).await;
    assert_eq!(f.host.list().await["sources"], json!([]));
    let row = f.host.post("sources", spec.clone()).await;
    let key = row["id"].as_str().unwrap();
    let endpoint = format!("sources/{key}");
    assert_eq!(f.viewer.list().await["sources"], json!([]));
    f.viewer
        .call("POST", "search", search(&row), S::NOT_FOUND)
        .await;
    f.viewer
        .call("GET", &endpoint, json!({}), S::FORBIDDEN)
        .await;
    let device = f.store.validate_and_touch_device(&f.viewer.token).unwrap();
    spec["config"]["share"] = json!("selected");
    spec["config"]["devices"] = json!([device.id]);
    spec["version"] = row["version"].clone();
    let new = f.host.call("PUT", &endpoint, spec.clone(), S::OK).await;
    f.host
        .call("PUT", &endpoint, spec.clone(), S::CONFLICT)
        .await;
    let listed = f.viewer.list().await;
    assert_eq!(listed["sources"].as_array().unwrap().len(), 1);
    assert!(listed["sources"][0]["url"].is_null());
    assert_eq!(f.other.list().await["sources"], json!([]));
    let results = f.viewer.search(&new, "风").await;
    assert_eq!(results["hits"][0]["available"], 2);
    let open = json!({"items":[{"batch":results["batch"],"index":0}]});
    f.other
        .call("POST", "open", open.clone(), S::NOT_FOUND)
        .await;
    f.host.call("POST", "open", open, S::NOT_FOUND).await;
    let book = f.viewer.open(&results).await;
    let play = json!({"id":book["id"],"index":0});
    let grant = f.viewer.post("play", play.clone()).await;
    for payload in [&listed, &results, &book, &grant] {
        let output = payload.to_string();
        assert!(
            !output.contains("secret")
                && !output.contains("private")
                && !output.contains("127.0.0.1")
        )
    }
    let path = grant["url"].as_str().unwrap();
    f.viewer
        .stream(&format!("{path}?url=unused"), S::NOT_FOUND)
        .await;
    f.host.stream(path, S::NOT_FOUND).await;
    let text = f.viewer.stream(path, S::OK).await;
    assert!(!text.contains("hidden") && !text.contains("127.0.0.1"));
    let seg = text.lines().find(|s| s.ends_with(".ts")).unwrap();
    let segment = format!("{}/{seg}", path.rsplit_once('/').unwrap().0);
    f.viewer.stream(&segment, S::OK).await;
    f.other
        .call("POST", "play", play.clone(), S::NOT_FOUND)
        .await;
    f.viewer
        .call(
            "POST",
            "play",
            json!({"id":book["id"],"index":1}),
            S::BAD_REQUEST,
        )
        .await;
    let stop = json!({"ticket":grant["ticket"]});
    f.other.post("stop", stop.clone()).await;
    f.viewer.stream(path, S::OK).await;
    f.viewer.post("stop", stop).await;
    f.viewer.stream(path, S::NOT_FOUND).await;
    let again = f.viewer.post("play", play.clone()).await;
    spec["version"] = new["version"].clone();
    spec["config"]["enabled"] = json!(false);
    let disabled = f.host.call("PUT", &endpoint, spec.clone(), S::OK).await;
    f.viewer
        .stream(again["url"].as_str().unwrap(), S::NOT_FOUND)
        .await;
    f.viewer.call("POST", "play", play, S::NOT_FOUND).await;
    spec["version"] = disabled["version"].clone();
    spec["config"]["enabled"] = json!(true);
    let enabled = f.host.call("PUT", &endpoint, spec, S::OK).await;
    let book = f.viewer.open(&f.viewer.search(&enabled, "").await).await;
    let last = f
        .viewer
        .post("play", json!({"id":book["id"],"index":0}))
        .await;
    f.store.rotate_token(&device.id).unwrap();
    f.viewer
        .stream(last["url"].as_str().unwrap(), S::NOT_FOUND)
        .await;
    f.svc.shutdown().await;
}

#[tokio::test]
async fn cms_lazy_details_and_xml_merge_without_shifting() {
    let dir = tempfile::tempdir().unwrap();
    let f = fixture(&dir, "root").await;
    let s = site().await;
    let a = f.host.post("sources", config(&s, "cms", "cms")).await;
    let b = f.host.post("sources", config(&s, "xml", "xml")).await;
    let first = f.host.search(&a, "风起 & #1").await;
    assert!(first["hasMore"] == true && first["hits"][0]["pending"] == true);
    assert!(s
        .requests
        .lock()
        .unwrap()
        .iter()
        .any(|url| url.contains("wd=%E9%A3%8E%E8%B5%B7+%26+%231")));
    let second = f
        .host
        .post(
            "search",
            json!({"sourceId":a["id"],"version":a["version"],"page":2}),
        )
        .await;
    assert_eq!(second["hits"][0]["title"], "风起续作");
    let xml = f.host.search(&b, "风").await;
    assert_eq!(xml["hits"][0]["available"], 2);
    let mut open =
        json!({"items":[{"batch":first["batch"],"index":0},{"batch":xml["batch"],"index":0}]});
    f.host
        .call("POST", "open", open.clone(), S::BAD_REQUEST)
        .await;
    open["confirmSameEdition"] = json!(true);
    let show = f.host.post("open", open).await;
    assert_eq!(show["uid"], first["hits"][0]["uid"]);
    assert_eq!(show["info"]["total"], 4);
    assert_eq!(
        show["episodes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["lines"].as_u64().unwrap())
            .collect::<Vec<_>>(),
        [1, 0, 2, 1]
    );
    let third = f
        .host
        .post("probe", json!({"id":show["id"],"index":2}))
        .await;
    assert_eq!(third["line"], 1);
    assert_eq!(third["attempts"], 2);
    let path = format!("poster/{}/0", first["batch"].as_str().unwrap());
    f.host.call("GET", &path, Value::Null, S::OK).await;
    assert!(s
        .requests
        .lock()
        .unwrap()
        .iter()
        .any(|x| x.contains("ids=123456789123456789")));
    f.svc.shutdown().await;
}

#[tokio::test]
async fn refresh_keeps_cache_on_failure_and_rejects_cross_origin_or_unapproved_lan() {
    let dir = tempfile::tempdir().unwrap();
    let f = fixture(&dir, "root").await;
    let s = site().await;
    let mut body = config(&s, "subscription", "feed");
    body["config"]["lan"] = json!(false);
    f.host
        .call("POST", "sources", body.clone(), S::BAD_REQUEST)
        .await;
    assert!(s.requests.lock().unwrap().is_empty());
    f.host
        .call(
            "POST",
            "sources",
            config(&s, "subscription", "jump"),
            S::BAD_REQUEST,
        )
        .await;
    let src = f
        .host
        .post("sources", config(&s, "subscription", "feed"))
        .await;
    let endpoint = format!("sources/{}", src["id"].as_str().unwrap());
    let refresh = format!("{endpoint}/refresh");
    let revision = json!({"version":src["version"]});
    s.fail.store(true, Ordering::Relaxed);
    f.host
        .call("POST", &refresh, revision.clone(), S::BAD_REQUEST)
        .await;
    assert_eq!(f.host.list().await["sources"][0]["failedRefresh"], true);
    assert_eq!(f.host.search(&src, "风").await["hits"][0]["title"], "风起");
    s.fail.store(false, Ordering::Relaxed);
    let book = f.host.open(&f.host.search(&src, "风").await).await;
    let ticket = f
        .host
        .post("play", json!({"id":book["id"],"index":0}))
        .await;
    let updated = f.host.post(&refresh, revision.clone()).await;
    assert_eq!(updated["version"], src["version"]);
    assert_eq!(updated["unchanged"], true);
    assert_eq!(f.host.list().await["sources"][0]["failedRefresh"], false);
    f.host.stream(ticket["url"].as_str().unwrap(), S::OK).await;
    let mut edit = config(&s, "subscription", "feed");
    edit["version"] = src["version"].clone();
    edit["config"]["enabled"] = json!(false);
    let updated = f.host.call("PUT", &endpoint, edit, S::OK).await;
    f.host
        .stream(ticket["url"].as_str().unwrap(), S::NOT_FOUND)
        .await;
    f.host
        .call("DELETE", &endpoint, revision, S::CONFLICT)
        .await;
    f.host
        .call(
            "DELETE",
            &endpoint,
            json!({"version":updated["version"]}),
            S::OK,
        )
        .await;
    assert_eq!(f.host.list().await["sources"], json!([]));
    f.svc.shutdown().await;
}

#[tokio::test]
async fn personal_config_requires_physical_host_and_directory_scope_never_sees_vod() {
    let dir = tempfile::tempdir().unwrap();
    let f = fixture(&dir, "root").await;
    let user = f.store.validate_and_touch_device(&f.viewer.token).unwrap();
    let mut cfg = json!({"config":{"name":"专属片单","kind":"inline"},"text":"示例,https://media.example.org/a.mp4?session=private"});
    let secret = f.host.post("sources", cfg.clone()).await;
    cfg["config"]["share"] = json!("all");
    cfg["config"]["name"] = json!("共享");
    let shared = f.host.post("sources", cfg.clone()).await;
    f.store
        .set_device_access(&user.id, DeviceAccess::Host)
        .unwrap();
    assert_eq!(f.viewer.list().await["admin"], false);
    assert_eq!(
        f.viewer.list().await["sources"].as_array().unwrap().len(),
        1
    );
    f.viewer
        .call(
            "GET",
            &format!("sources/{}", shared["id"].as_str().unwrap()),
            json!({}),
            S::FORBIDDEN,
        )
        .await;
    f.viewer.call("POST", "sources", cfg, S::FORBIDDEN).await;
    f.viewer
        .call("POST", "search", search(&secret), S::NOT_FOUND)
        .await;
    let path = f.svc.root().join("folder");
    std::fs::create_dir_all(&path).unwrap();
    f.store
        .save_directory_group(None, "影片", vec![path.display().to_string()])
        .unwrap();
    let g = f.store.directory_groups().unwrap()[0].id.clone();
    f.store
        .set_device_access(&user.id, DeviceAccess::Directories { groups: vec![g] })
        .unwrap();
    f.viewer
        .call("GET", "sources", json!({}), S::FORBIDDEN)
        .await;
    f.viewer
        .call("POST", "search", search(&shared), S::FORBIDDEN)
        .await;
    f.svc.shutdown().await;
}

#[tokio::test]
async fn rows_and_snapshots_stay_in_their_own_root() {
    let dir = tempfile::tempdir().unwrap();
    let a = fixture(&dir, "a").await;
    let docs=(0..33).map(|n|json!({"title":"同名","year":"2027","url":format!("https://media.example.org/{n}.mp4")})).collect::<Vec<_>>();
    let list = a
        .host
        .post(
            "sources",
            json!({"config":{"name":"短片","kind":"inline"},"text":json!(docs).to_string()}),
        )
        .await;
    let results = a.host.search(&list, "同名").await;
    assert_eq!(results["hits"].as_array().unwrap().len(), 30);
    assert_ne!(results["hits"][0]["uid"], results["hits"][1]["uid"]);
    assert_eq!(results["hasMore"], true);
    let last = a
        .host
        .post(
            "search",
            json!({"sourceId":list["id"],"version":list["version"],"page":2}),
        )
        .await;
    assert_eq!(last["hits"].as_array().unwrap().len(), 3);
    a.svc.shutdown().await;
    a.svc.pool().close().await;
    let b = fixture(&dir, "b").await;
    assert_eq!(b.host.list().await["sources"], json!([]));
    b.host
        .call("POST", "search", search(&list), S::NOT_FOUND)
        .await;
    b.svc.shutdown().await;
    b.svc.pool().close().await;
    let c = fixture(&dir, "a").await;
    assert_eq!(c.host.list().await["sources"][0]["id"], list["id"]);
    c.svc.shutdown().await;
}

#[tokio::test]
async fn followers_detect_filled_gaps_once_and_validate_edition_and_grants() {
    let dir = tempfile::tempdir().unwrap();
    let f = fixture(&dir, "a").await;
    let data = |n: usize, year: u32, share: &str| {
        let episodes:Vec<_>=(1..=4).filter(|index|*index!=n).map(|number|json!({"number":number,"url":format!("https://example.org/{number}.mp4?secret=private")})).collect();
        json!({"config":{"name":"喜剧","kind":"inline","share":share},"text":json!({"id":"permanent","title":"远行","year":year,"total":4,"episodes":episodes}).to_string()})
    };
    let mut src = f.host.post("sources", data(2, 2025, "all")).await;
    let current = f.viewer.open(&f.viewer.search(&src, "远行").await).await;
    let uid = &current["uid"];
    for flag in ["follow", "favorite"] {
        f.viewer
            .post(
                "mark",
                json!({"id":current["id"],"action":flag,"value":true}),
            )
            .await;
    }
    let progress = json!({"id":current["id"],"action":"progress","index":0,"seconds":55,"duration":55,"finished":true});
    let item = f.viewer.post("mark", progress.clone()).await;
    assert_eq!(item["item"]["watched"], json!([1]));
    assert_eq!(item["item"]["following"], true);
    f.other.call("POST", "mark", progress, S::NOT_FOUND).await;
    for client in [&f.host, &f.other] {
        let shelf = client.call("GET", "shelf", Value::Null, S::OK).await;
        assert_eq!(shelf["items"], json!([]));
        client
            .call("POST", "revisit", json!({"uid":uid}), S::NOT_FOUND)
            .await;
    }
    let end = format!("sources/{}", src["id"].as_str().unwrap());
    let mut update = data(0, 2025, "all");
    update["version"] = src["version"].clone();
    src = f.host.call("PUT", &end, update, S::OK).await;
    let checked = f
        .viewer
        .post("revisit", json!({"uid":uid,"checkOnly":true}))
        .await;
    assert_eq!(checked["item"]["newEpisodes"], json!([2]));
    let reopened = f.viewer.post("revisit", json!({"uid":uid})).await;
    assert_eq!(reopened["episodes"][1]["lines"], 1);
    assert!(!reopened.to_string().contains("private"));
    assert_eq!(reopened["saved"]["position"]["seconds"], 55.0);
    f.viewer
        .post("mark", json!({"id":reopened["id"],"action":"read"}))
        .await;
    let again = f
        .viewer
        .post("revisit", json!({"uid":uid,"checkOnly":true}))
        .await;
    assert_eq!(again["item"]["newEpisodes"], json!([]));
    let mut change = data(0, 2026, "all");
    change["version"] = src["version"].clone();
    src = f.host.call("PUT", &end, change, S::OK).await;
    f.viewer
        .call("POST", "revisit", json!({"uid":uid}), S::BAD_REQUEST)
        .await;
    let mut private = data(0, 2026, "private");
    private["version"] = src["version"].clone();
    f.host.call("PUT", &end, private, S::OK).await;
    assert_eq!(
        f.viewer.call("GET", "shelf", Value::Null, S::OK).await["items"],
        json!([])
    );
    f.viewer
        .call("POST", "revisit", json!({"uid":uid}), S::NOT_FOUND)
        .await;
    let raw: String = sqlx::query_scalar("SELECT body FROM vod_shelf WHERE uid=?")
        .bind(uid.as_str().unwrap())
        .fetch_one(f.svc.pool())
        .await
        .unwrap();
    assert!(!raw.contains("private") && !raw.contains("https:") && !raw.contains("ticket"));
    f.viewer.post("forget", json!({"uid":uid})).await;
}
#[tokio::test]
async fn playback_feedback_is_single_use_and_bound_to_the_paired_viewer() {
    let dir = tempfile::tempdir().unwrap();
    let f = fixture(&dir, "a").await;
    let s = site().await;
    let mut c = config(&s, "subscription", "feed");
    c["config"]["share"] = json!("all");
    let src = f.host.post("sources", c).await;
    let b = f.viewer.open(&f.viewer.search(&src, "风起").await).await;
    let t = f.viewer.post("play", json!({"id":b["id"],"index":0})).await;
    let input =
        json!({"ticket":t["ticket"],"success":true,"width":1280,"height":720,"firstFrameMs":315});
    f.other
        .call("POST", "feedback", input.clone(), S::NOT_FOUND)
        .await;
    f.viewer
        .call("POST", "feedback", input.clone(), S::BAD_REQUEST)
        .await;
    let list = t["url"].as_str().unwrap();
    f.viewer.stream(list, S::OK).await;
    f.viewer
        .call("POST", "feedback", input.clone(), S::BAD_REQUEST)
        .await;
    f.viewer
        .stream(&list.replace("0.m3u8", "1.ts"), S::OK)
        .await;
    let mut invalid = input.clone();
    invalid["height"] = json!(0);
    f.viewer
        .call("POST", "feedback", invalid, S::BAD_REQUEST)
        .await;
    assert_eq!(
        f.viewer.post("feedback", input.clone()).await["accepted"],
        true
    );
    assert_eq!(f.viewer.post("feedback", input).await["accepted"], false);
    let a = f.host.list().await;
    assert_eq!(a["sources"][0]["health"]["play"]["count"], 1);
    assert_eq!(a["sources"][0]["health"]["play"]["medianMs"], 315);
    assert_eq!(a["sources"][0]["health"]["play"]["maxHeight"], 720);
    assert!(f.viewer.list().await["sources"][0].get("health").is_none());
    assert_eq!(f.viewer.list().await["collections"], json!([]));
    let mut seen = f.viewer.list().await;
    for _ in 0..34 {
        f.viewer.search(&src, "风").await;
    }
    assert_eq!(
        f.host.list().await["sources"][0]["health"]["search"]["count"],
        32
    );
    seen["sources"] = json!([]);
    assert!(!seen.to_string().contains("private"));
}

#[tokio::test]
async fn cms_home_metadata_is_offline_and_open_requires_a_fresh_authorized_detail() {
    let dir = tempfile::tempdir().unwrap();
    let f = fixture(&dir, "a").await;
    let site = site().await;
    let source = f.host.post("sources", config(&site, "cms", "cms")).await;
    let snapshot: String = sqlx::query_scalar("SELECT snapshot FROM vod_sources WHERE id=?")
        .bind(source["id"].as_str().unwrap())
        .fetch_one(f.svc.pool())
        .await
        .unwrap();
    assert!(snapshot.contains("风起"));
    assert!(
        !snapshot.contains("vod_play_url")
            && !snapshot.contains("token=private")
            && !snapshot.contains("m3u8")
    );
    site.fail.store(true, Ordering::Relaxed);
    let size = site.requests.lock().unwrap().len();
    let mut body = search(&source);
    body["cached"] = json!(true);
    let page = f.host.post("search", body.clone()).await;
    assert_eq!(page["hits"][0]["title"], "风起");
    assert_eq!(page["hits"][0]["pending"], true);
    assert_eq!(site.requests.lock().unwrap().len(), size);
    f.host
        .call(
            "POST",
            "open",
            json!({"items":[{"batch":page["batch"],"index":0}]}),
            S::BAD_REQUEST,
        )
        .await;
    assert!(site.requests.lock().unwrap().len() > size);
    body["keyword"] = json!("不应搜索");
    f.host.call("POST", "search", body, S::BAD_REQUEST).await;
    site.fail.store(false, Ordering::Relaxed);
    let film = f.host.open(&page).await;
    assert_eq!(film["episodes"][0]["lines"], 1);
}
#[tokio::test]
async fn cached_posters_still_require_the_current_source_version() {
    let dir = tempfile::tempdir().unwrap();
    let f = fixture(&dir, "a").await;
    let site = site().await;
    let mut d = config(&site, "subscription", "feed");
    d["config"]["share"] = json!("all");
    let s = f.host.post("sources", d.clone()).await;
    let batch = f.viewer.search(&s, "风起").await;
    let path = format!("poster/{}/0", batch["batch"].as_str().unwrap());
    for _ in 0..2 {
        f.viewer.call("GET", &path, Value::Null, S::OK).await;
    }
    assert_eq!(
        site.requests
            .lock()
            .unwrap()
            .iter()
            .filter(|u| u.contains("cover.png"))
            .count(),
        1
    );
    d["version"] = s["version"].clone();
    d["config"]["share"] = json!("private");
    f.host
        .call(
            "PUT",
            &format!("sources/{}", s["id"].as_str().unwrap()),
            d,
            S::OK,
        )
        .await;
    f.viewer.call("GET", &path, Value::Null, S::NOT_FOUND).await;
}
