use super::super::catalog::Recording;
use super::*;
use crate::error::ApiJson;
use axum::{
    extract::{Extension, Path},
    http::Uri,
    routing::get,
    Router,
};
use meridian_core::{models::ClientIdentity, CoreConfig};
use serde_json::json;
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};
use tokio::sync::Notify;

fn xml(title: &str) -> String {
    format!(
        r#"<tv><programme channel="news" start="20270102120000 +0800" stop="20270102124500 +0800"><title>{title}</title><desc>节目介绍</desc></programme></tv>"#
    )
}

struct Node {
    live: Arc<Live>,
    _dir: tempfile::TempDir,
}

fn host() -> ClientIdentity {
    ClientIdentity {
        local: true,
        ..Default::default()
    }
}

impl Node {
    async fn open() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let mut cfg = CoreConfig::new(dir.path().join("media"), dir.path().join("data"));
        cfg.discover_tools = false;
        let svc = AppService::new(cfg).await.unwrap();
        let live = Live::instance(&svc);
        live.store().await.unwrap();
        Self { live, _dir: dir }
    }

    fn svc(&self) -> &AppService {
        &self.live.svc
    }

    async fn create(&self, options: Value) -> String {
        let data = sources::create(
            Extension(self.live.clone()),
            Extension(host()),
            ApiJson(serde_json::from_value(options).unwrap()),
        )
        .await
        .map_err(|e| e.0)
        .unwrap()
        .0;
        data["id"].as_str().unwrap().into()
    }

    async fn update(&self, id: &str, options: Value) {
        let _ = sources::update(
            Extension(self.live.clone()),
            Extension(host()),
            Path(id.into()),
            ApiJson(serde_json::from_value(options).unwrap()),
        )
        .await
        .map_err(|e| e.0)
        .unwrap();
    }

    async fn summary(&self, id: &str) -> Item {
        list(self.svc())
            .await
            .unwrap()
            .into_iter()
            .find(|i| i.id == id)
            .unwrap()
    }
}

fn line(suffix: &str) -> Value {
    json!({"name":"新闻频道","group":"新闻","tvgId":"news","number":23,
        "label":suffix,"url":format!("https://media.example/{suffix}.m3u8"),
        "logo":"https://media.example/news.png","catchup":"/archive/{Y}-{m}-{d}?start={utc}&end={utcend}"})
}

fn manual() -> Value {
    json!({"kind":"live","schema":1,"type":"list","name":"本地频道",
        "refreshHours":0,"lines":[line("main"),line("backup")]})
}

// Inject a loopback mapping solely in test clients. Real clients always
// reject DNS answers pointing to loopback, including after redirects.
struct Feed {
    address: std::net::SocketAddr,
    task: tokio::task::JoinHandle<()>,
    hits: Arc<AtomicUsize>,
    waiting: Arc<Notify>,
    release: Arc<Notify>,
}

impl Drop for Feed {
    fn drop(&mut self) {
        self.task.abort()
    }
}

impl Feed {
    async fn open() -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let hits = Arc::new(AtomicUsize::new(0));
        let waiting = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let enter = waiting.clone();
        let proceed = release.clone();
        let count = hits.clone();
        let app = Router::new().fallback(get(move |uri: Uri| {
            let enter=enter.clone();
            let proceed=proceed.clone();
            let n = count.fetch_add(1,Ordering::SeqCst);
            async move {
                if uri.path() == "/wait.m3u" {
                    enter.notify_one();
                    proceed.notified().await;
                }
                match uri.path() {
                    "/guide.xml" => xml("本地刷新节目单"),
                    "/news.m3u8" => "#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:5,\nsegment.ts\n#EXT-X-ENDLIST\n".into(),
                    "/segment.ts" => "fixture-segment".into(),
                    "/bad.m3u" => "#EXTM3U\n#EXTINF:-1,拒绝\nhttp://127.0.0.1/internal.ts\n".into(),
                    "/bad.xml" => "<!DOCTYPE tv><tv></tv>".into(),
                    _ => format!("#EXTM3U\n#EXTINF:-1 tvg-id=\"news\" tvg-chno=\"14\",新闻\n/main.m3u8\n#EXTINF:-1 tvg-id=\"sport\",体育\n/sport.m3u8\n#EXTINF:-1 tvg-id=\"movie\",电影\n/dynamic.m3u8?token=HIDDEN{n}\n")
                }
            }
        }));
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Self {
            address,
            task,
            hits,
            waiting,
            release,
        }
    }

    fn attach(&self, node: &Node) {
        node.live
            .client
            .set(
                reqwest::Client::builder()
                    .no_proxy()
                    .redirect(reqwest::redirect::Policy::none())
                    .resolve("feed.example", self.address)
                    .build()
                    .unwrap(),
            )
            .unwrap();
    }

    fn data(&self, path: &str) -> Value {
        let (kind, ty, title) = if path.ends_with(".xml") {
            ("guide", "guide", "节目预告")
        } else {
            ("live", "subscription", "节目订阅")
        };
        json!({"schema":1,"kind":kind,"type":ty,"name":title,"refreshHours":12,
            "url":format!("http://feed.example:{}{}",self.address.port(),path)})
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn group_playback_survives_an_unrelated_import_but_never_grants_recordings_or_direct_urls() {
    use crate::{spawn_server, ServerOptions};
    use meridian_core::{models::AccessScope, platform::share::ShareDeviceStore};

    let node = Node::open().await;
    let feed = Feed::open().await;
    feed.attach(&node);
    let svc = node.svc();
    let devices = ShareDeviceStore::open(svc.data_dir());
    let viewer = devices.create(Some("电视")).unwrap();
    let group = devices
        .save_group(None, "家庭", "客厅", vec![viewer.id.clone()])
        .unwrap();
    let local = spawn_server(svc.clone(), ServerOptions::embedded("test-owner"))
        .await
        .unwrap();
    let mut options = ServerOptions::embedded("");
    options.share_devices = Some(devices.clone());
    options.access_mode = Some(AccessScope::Remote);
    let lan = spawn_server(svc.clone(), options).await.unwrap();
    let source = node.create(json!({"name":"家庭电视","kind":"list","share":"private","direct":true,
        "text":format!("家庭台,http://feed.example:{}/news.m3u8?token=HIDDEN",feed.address.port())})).await;
    let item = node.summary(&source).await;
    assert!(!item.proxy && item.blocked.is_some());
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    client.post(format!("{}/api/sync/command",local.base_url)).bearer_auth("test-owner")
        .header("x-meridian-workspace",svc.workspace_id())
        .json(&json!({"action":"publish","mode":"proxy","kind":"live","localId":source,"group":group}))
        .send().await.unwrap().error_for_status().unwrap();
    node.live
        .edit(|book| {
            let station = &book.channels[0];
            book.recordings.push(Recording {
                id: "host-record".into(),
                source_id: source.clone(),
                channel_id: station.id.clone(),
                line_id: station.lines[0].id.clone(),
                title: "家庭录像".into(),
                start: 1,
                end: 2,
                status: "ready".into(),
                error: String::new(),
                actual_end: 2,
                bytes: 1,
            });
            Ok(())
        })
        .await
        .unwrap();
    let view = client
        .get(format!("{}/api/live/catalog", lan.base_url))
        .bearer_auth(&viewer.token)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(view["channels"][0]["name"], "家庭台");
    assert_eq!(view["recordings"], json!([]));
    assert!(view["channels"][0]["lines"][0].get("directUrl").is_none());
    assert!(!view.to_string().contains("HIDDEN"));
    let play = client
        .post(format!("{}/api/live/play", lan.base_url))
        .bearer_auth(&viewer.token)
        .header("x-meridian-workspace", svc.workspace_id())
        .json(&json!({"channelId":view["channels"][0]["id"],"mode":"proxy"}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    let path = format!("{}{}", lan.base_url, play["path"].as_str().unwrap());
    let playlist = client
        .get(&path)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(playlist.starts_with("#EXTM3U") && !playlist.contains("HIDDEN"));
    let segment = playlist
        .lines()
        .find(|s| !s.starts_with('#') && !s.is_empty())
        .unwrap();
    let segment = url::Url::parse(&path).unwrap().join(segment).unwrap();
    apply(svc, None, None, manual()).await.unwrap();
    let chunk = client
        .get(segment.clone())
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    assert_eq!(chunk.text().await.unwrap(), "fixture-segment");
    devices
        .save_group(Some(group), "家庭", "客厅", vec![])
        .unwrap();
    assert_eq!(
        client.get(segment).send().await.unwrap().status(),
        reqwest::StatusCode::NOT_FOUND
    );
    lan.abort().await;
    local.abort().await;
    svc.shutdown().await;
}

#[test]
fn offline_validation_rejects_opaque_or_private_data_in_every_layer() {
    validate(&manual()).unwrap();
    for (field, value) in [
        ("name", "http://example.com/pass"),
        ("label", "Bearer HIDDEN"),
        ("group", "x\u{202e}y"),
        ("logo", "http://192.168.0.1/logo"),
        ("logo", "https://media.example/logo?sig=HIDDEN"),
        ("url", "udp://239.1.1.1:1000"),
        ("url", "http://0x7f000001/"),
        ("url", "http://[::ffff:127.0.0.1]/"),
        ("url", "https://foo.home.arpa/s"),
        ("url", "https://192.168.1.1.nip.io/list.m3u"),
        (
            "url",
            "https://tv.example/8f3e8c56-a12d-4cd6-91fc-494ed42f4913/list.m3u",
        ),
        ("url", "https://tv.example/tokenHIDDEN/.."),
        ("url", "https://test.lan/path"),
        ("url", "https://name:HIDDEN@tv.example/"),
        ("url", "https://tv.example/stream?%74oken=HIDDEN"),
        ("url", "https://tv.example/live/jane/HIDDEN/001.ts"),
        (
            "url",
            "https://tv.example/api/live/stream/ticket/master.m3u8",
        ),
        ("url", "https://tv.example/secret%3DHIDDEN.m3u8"),
        ("url", "https://tv.example/a/0123456789abcdefghij123456789"),
        ("url", "https://tv.example/a#HIDDEN"),
        ("catchup", "?sig=HIDDEN&start={utc}"),
        ("catchup", "?start={unknown}"),
        ("catchup", "http://127.0.0.1/{utc}"),
        ("catchup", "//intranet.lan/replay/{utc}"),
        ("catchup", "https://user:HIDDEN@origin.example/{utc}"),
        ("catchup", "https://tv.example/stream?at={utc}&key=HIDDEN"),
        ("lineId", "HIDDEN"),
        ("headers", "HIDDEN"),
        ("sourceId", "HIDDEN"),
    ] {
        let mut data = manual();
        data["lines"][0][field] = json!(value);
        let error = validate(&data).expect_err(value);
        assert!(!error.contains("HIDDEN") && !error.contains("example"));
    }
    for (field, value) in [
        ("schema", json!(2)),
        ("name", json!("https://host.test/private")),
        ("name", json!("Token HIDDEN")),
        ("username", json!("HIDDEN")),
        ("type", json!("xtream")),
        ("kind", json!("guide")),
        ("url", json!("https://list.example/a")),
        ("share", json!("all")),
        ("lan", json!(true)),
        ("enabled", json!(true)),
        ("direct", json!(true)),
        ("devices", json!(["device"])),
        ("recordings", json!([])),
        ("settings", json!({})),
        ("refreshHours", json!(24)),
        ("editedStations", json!(["tvg/news"])),
        ("programmes", json!([{"id":1}])),
        ("lines", json!([line("same"), line("same")])),
        ("lines", json!([])),
    ] {
        let mut data = manual();
        data[field] = value;
        assert!(validate(&data).is_err(), "{field}");
    }
    let mut data = manual();
    data["lines"][0]["number"] = json!(0);
    assert!(validate(&data).is_err());
    let mut data = manual();
    data["lines"][1]["url"] = json!("https://MEDIA.example:443/main.m3u8");
    assert!(validate(&data).is_err());
    let mut data = manual();
    data["name"] = json!("电视 (192.168.1.1)");
    assert!(validate(&data).is_err());
    let mut data = manual();
    data["lines"][0]["catchup"] =
        json!("?playseek=$\u{7b}(b)yyyyMMddHHmmss}-$\u{7b}(e)yyyyMMddHHmmss}");
    validate(&data).unwrap();
}

#[tokio::test]
async fn different_merge_order_on_a_peer_does_not_change_the_definition() {
    let sender = Node::open().await;
    let peer = Node::open().await;
    let mut sport = line("sport");
    sport["tvgId"] = json!("sport");
    sport["name"] = json!("体育台");
    sport["number"] = json!(36);
    let mut manual = manual();
    manual["lines"].as_array_mut().unwrap().push(sport.clone());
    let original = apply(sender.svc(), None, None, manual.clone())
        .await
        .unwrap();
    sport["url"] = json!("https://local.example/sport.ts");
    peer.create(json!({"kind":"list","name":"本地台","text":json!([sport]).to_string()}))
        .await;
    let copied = apply(peer.svc(), None, None, manual.clone()).await.unwrap();
    let book = peer.live.book().await.unwrap();
    assert_eq!(book.channels[0].lines[0].entry.tvg_id, "sport");
    assert_eq!(copied.version, original.version);
    assert_eq!(export(peer.svc(), &copied.id).await.unwrap(), manual);
}

#[tokio::test]
async fn catalog_updates_are_scoped_atomic_and_keep_local_grants() {
    let sender = Node::open().await;
    let mut events = sender.svc().subscribe();
    let sid = sender
        .create(
            json!({"kind":"list","name":"本地频道","share":"all","direct":true,
        "text":manual()["lines"].to_string()}),
        )
        .await;
    assert_eq!(events.try_recv().unwrap().kind, "sync-sources");
    sender
        .create(
            json!({"kind":"list","name":"别处的来源","text":"http://elsewhere.example/else.ts"}),
        )
        .await;
    let card = sender.summary(&sid).await;
    assert_eq!(card.count, 1);
    assert!(card.proxy && card.blocked.is_none());
    let payload = export(sender.svc(), &sid).await.unwrap();
    assert_eq!(payload, manual());
    let node = Node::open().await;
    let copied = apply(node.svc(), None, None, payload.clone())
        .await
        .unwrap();
    assert_ne!(sid, copied.id);
    assert_eq!(copied.version, card.version);
    let local = &copied.id;
    assert!(!copied.proxy && copied.enabled);
    let before = node.live.book().await.unwrap();
    let source = before.source(local).unwrap();
    assert_eq!(source.share, "private");
    assert!(!source.direct && !source.lan && source.devices.is_empty());
    assert!(before.channels_for(&ClientIdentity::default()).is_empty());
    assert!(apply(node.svc(), None, None, payload.clone())
        .await
        .is_err());
    assert!(apply(node.svc(), Some(local), None, payload.clone())
        .await
        .is_err());
    assert!(apply(node.svc(), None, Some("stale"), payload.clone())
        .await
        .is_err());
    let other = node
        .create(json!({"kind":"list","name":"另一路","text":json!([line("other")]).to_string()}))
        .await;
    node.update(
        local,
        json!({"share":"selected","devices":["living-room"],"direct":true}),
    )
    .await;
    let current = node.summary(local).await;
    assert!(!current.proxy);
    assert_eq!(copied.version, current.version);
    let initial = node.live.book().await.unwrap();
    let channel = &initial.channels[0];
    let cid = channel.id.clone();
    let lid = channel.lines[0].id.clone();
    let other_line = channel.lines[2].id.clone();
    let mut events = node.svc().subscribe();
    node.live
        .edit(|book| {
            book.settings.timeshift_minutes = 40;
            book.recordings.push(Recording {
                id: "record".into(),
                source_id: local.clone(),
                channel_id: cid.clone(),
                line_id: lid.clone(),
                title: "主机录像".into(),
                start: 1,
                end: 2,
                status: "ready".into(),
                error: String::new(),
                actual_end: 2,
                bytes: 100,
            });
            Ok(())
        })
        .await
        .unwrap();
    assert!(events.try_recv().is_err());
    let unchanged = export(node.svc(), &other).await.unwrap();
    let mut update = payload.clone();
    update["lines"].as_array_mut().unwrap().reverse();
    for line in update["lines"].as_array_mut().unwrap() {
        line["number"] = json!(35);
    }
    let changed = apply(
        node.svc(),
        Some(local),
        Some(&current.version),
        update.clone(),
    )
    .await
    .unwrap();
    assert_ne!(current.version, changed.version);
    assert_eq!(changed.version, node.summary(local).await.version);
    assert_eq!(events.try_recv().unwrap().kind, "sync-sources");
    let after = node.live.book().await.unwrap();
    let c = after.channel(&cid).unwrap();
    assert_eq!(c.lines[0].entry.label, "backup");
    assert_eq!(c.lines[1].id, lid);
    assert_eq!(c.lines[2].id, other_line);
    assert_eq!(c.lines[2].source_id, other);
    assert_eq!(c.lines[2].entry.number, 23);
    assert_eq!(c.lines[0].entry.number, 35);
    assert_eq!(after.settings.timeshift_minutes, 40);
    assert_eq!(after.recordings.len(), 1);
    let viewer = ClientIdentity {
        device_id: Some("living-room".into()),
        ..Default::default()
    };
    assert!(after.rec("record").unwrap().visible(&after, &viewer));
    assert!(!after
        .rec("record")
        .unwrap()
        .visible(&after, &ClientIdentity::default()));
    let s = after.source(local).unwrap();
    assert_eq!(s.share, "selected");
    assert_eq!(s.devices, ["living-room"]);
    assert!(s.direct);
    assert_eq!(export(node.svc(), &other).await.unwrap(), unchanged);
    assert!(apply(
        node.svc(),
        Some(local),
        Some(&current.version),
        payload.clone()
    )
    .await
    .is_err());
    assert_eq!(export(node.svc(), local).await.unwrap(), update);
    update["lines"][1]["url"] = json!("https://media.example/replacement.m3u8");
    let newest = apply(node.svc(), Some(local), Some(&changed.version), update)
        .await
        .unwrap();
    let last = node.live.book().await.unwrap();
    assert_ne!(last.channel(&cid).unwrap().lines[1].id, lid);
    assert!(!last.rec("record").unwrap().visible(&last, &viewer));
    assert!(last.rec("record").unwrap().visible(&last, &host()));
    let _ = sources::remove(
        Extension(node.live.clone()),
        Extension(host()),
        Path(local.clone()),
    )
    .await
    .map_err(|e| e.0)
    .unwrap();
    assert!(
        apply(node.svc(), Some(local), Some(&newest.version), payload)
            .await
            .is_err()
    );
    assert!(export(node.svc(), local).await.is_err());
    assert_eq!(export(node.svc(), &other).await.unwrap(), unchanged);
}

#[tokio::test]
async fn private_and_credentialed_sources_are_never_exported_or_replaced() {
    let node = Node::open().await;
    let id = node
        .create(
            json!({"name":"http://user:HIDDEN@tv.lan","kind":"list","share":"all","lan":true,
        "text":"http://192.168.1.4/stream"}),
        )
        .await;
    let card = node.summary(&id).await;
    assert!(card.proxy && card.blocked.is_some());
    assert_eq!(card.name, "直播来源");
    assert!(!serde_json::to_string(&card).unwrap().contains("HIDDEN"));
    assert!(export(node.svc(), &id).await.is_err());
    assert!(apply(node.svc(), Some(&id), Some(&card.version), manual())
        .await
        .is_err());
    node.update(&id, json!({"enabled":false})).await;
    assert!(!node.summary(&id).await.proxy);
    let query = node
        .create(
            json!({"name":"普通名称","kind":"list","share":"selected","devices":["family"],
        "text":"https://tv.example/live.m3u8?token=HIDDEN"}),
        )
        .await;
    let card = node.summary(&query).await;
    assert!(!card.proxy && card.blocked.is_some());
    assert!(export(node.svc(), &query).await.is_err());
    node.live
        .edit(|b| {
            b.sources.push(Source {
                id: "account".into(),
                name: "家庭频道".into(),
                kind: "xtream".into(),
                username: "PRIVATE".into(),
                password: "HIDDEN".into(),
                share: "all".into(),
                enabled: true,
                version: "v1".into(),
                ..Default::default()
            });
            Ok(())
        })
        .await
        .unwrap();
    let card = node.summary("account").await;
    assert!(card.proxy && card.blocked.is_some());
    assert!(export(node.svc(), "account").await.is_err());
    assert!(!serde_json::to_string(&card).unwrap().contains("HIDDEN"));
}

#[tokio::test]
async fn file_guides_copy_only_the_selected_schedule_and_rollback_independently() {
    let sender = Node::open().await;
    let id = sender
        .create(json!({"kind":"guide","name":"每日节目","share":"all","text":xml("午间新闻")}))
        .await;
    let source = sender.summary(&id).await;
    assert_eq!(source.kind, "guide");
    assert_eq!(source.count, 1);
    let node = Node::open().await;
    let other = node
        .create(json!({"kind":"guide","name":"另一份节目单","text":xml("其他内容")}))
        .await;
    let other_content = export(node.svc(), &other).await.unwrap();
    sqlx::query("INSERT INTO live_guide(root_id,source,tvg,programs) VALUES('other-root',?,'news','not-json')")
        .bind(&id).execute(sender.svc().pool()).await.unwrap();
    let wire = export(sender.svc(), &id).await.unwrap();
    assert_eq!(wire["programmes"][0]["title"], "午间新闻");
    assert_eq!(wire["programmes"][0]["tvgId"], "news");
    assert_eq!(wire["programmes"][0]["description"], "节目介绍");
    let first = apply(node.svc(), None, None, wire.clone()).await.unwrap();
    assert_eq!(first.version, source.version);
    assert!(!first.proxy);
    assert_eq!(export(node.svc(), &first.id).await.unwrap(), wire);
    for (field, value) in [
        ("end", json!(0)),
        ("start", json!(i64::MIN)),
        ("title", json!("")),
        ("description", json!("https://secret.example/?token=HIDDEN")),
        ("source", json!("other")),
        ("devices", json!(["device"])),
    ] {
        let mut bad = wire.clone();
        bad["programmes"][0][field] = value;
        assert!(validate(&bad).is_err());
        assert!(
            apply(node.svc(), Some(&first.id), Some(&first.version), bad)
                .await
                .is_err()
        );
    }
    let mut replacement = wire.clone();
    replacement["programmes"][0]["title"] = json!("延时播报");
    let updated = apply(
        node.svc(),
        Some(&first.id),
        Some(&first.version),
        replacement.clone(),
    )
    .await
    .unwrap();
    assert_ne!(first.version, updated.version);
    assert!(apply(
        node.svc(),
        Some(&first.id),
        Some(&first.version),
        wire.clone()
    )
    .await
    .is_err());
    assert!(apply(
        node.svc(),
        Some(&first.id),
        Some(&updated.version),
        manual()
    )
    .await
    .is_err());
    assert_eq!(export(node.svc(), &first.id).await.unwrap(), replacement);
    let back = apply(
        node.svc(),
        Some(&first.id),
        Some(&updated.version),
        wire.clone(),
    )
    .await
    .unwrap();
    assert_eq!(back.version, source.version);
    assert_eq!(export(node.svc(), &other).await.unwrap(), other_content);
    assert_eq!(export(node.svc(), &first.id).await.unwrap(), wire);
}

#[tokio::test]
async fn subscriptions_refresh_locally_without_copying_signed_caches() {
    let feed = Feed::open().await;
    let node = Node::open().await;
    feed.attach(&node);
    for (path, failed) in [("/channels.m3u", "/bad.m3u"), ("/guide.xml", "/bad.xml")] {
        let start = feed.hits.load(Ordering::SeqCst);
        let data = feed.data(path);
        validate(&data).unwrap();
        assert_eq!(feed.hits.load(Ordering::SeqCst), start);
        let added = apply(node.svc(), None, None, data.clone()).await.unwrap();
        assert_eq!(feed.hits.load(Ordering::SeqCst), start + 1);
        assert_eq!(added.count, if path.ends_with("xml") { 1 } else { 3 });
        assert_eq!(export(node.svc(), &added.id).await.unwrap(), data);
        assert_eq!(node.summary(&added.id).await.version, added.version);
        assert!(!serde_json::to_string(&added).unwrap().contains("HIDDEN"));
        assert!(apply(node.svc(), None, None, data.clone()).await.is_err());
        assert!(apply(
            node.svc(),
            Some(&added.id),
            Some("stale"),
            feed.data(failed)
        )
        .await
        .is_err());
        assert_eq!(feed.hits.load(Ordering::SeqCst), start + 1);
        let local = node
            .live
            .book()
            .await
            .unwrap()
            .source(&added.id)
            .unwrap()
            .clone();
        node.live.reload(local).await.unwrap();
        assert_eq!(feed.hits.load(Ordering::SeqCst), start + 2);
        assert_eq!(node.summary(&added.id).await.version, added.version);
        let bad = apply(
            node.svc(),
            Some(&added.id),
            Some(&added.version),
            feed.data(failed),
        )
        .await
        .unwrap_err();
        assert!(!bad.contains("feed.example"));
        assert_eq!(feed.hits.load(Ordering::SeqCst), start + 3);
        assert_eq!(export(node.svc(), &added.id).await.unwrap(), data);
        assert_eq!(node.summary(&added.id).await.version, added.version);
    }
}

#[tokio::test]
async fn edited_subscription_preserves_station_changes_and_removals_only() {
    let feed = Feed::open().await;
    let sender = Node::open().await;
    feed.attach(&sender);
    let original = feed.data("/channels.m3u");
    let first = apply(sender.svc(), None, None, original.clone())
        .await
        .unwrap();
    let book = sender.live.book().await.unwrap();
    let news = &book.channels[0];
    let sport = &book.channels[1];
    let editing = json!({
        "name":"地方新闻","group":"地方台","number":78,"tvgId":"news",
        "logoUrl":"https://media.example/news.png",
        "lines":[
            {"sourceId":first.id,"name":"优先","url":"https://media.example/custom.m3u8","catchup":"?start={utc}"},
            {"sourceId":first.id,"id":news.lines[0].id,"name":"备用","url":news.lines[0].entry.url}
        ]
    });
    let mut events = sender.svc().subscribe();
    let _ = sources::channel(
        Extension(sender.live.clone()),
        Extension(host()),
        Path(news.id.clone()),
        ApiJson(serde_json::from_value(editing).unwrap()),
    )
    .await
    .map_err(|e| e.0)
    .unwrap();
    let _ = sources::delete_channel(
        Extension(sender.live.clone()),
        Extension(host()),
        Path(sport.id.clone()),
    )
    .await
    .map_err(|e| e.0)
    .unwrap();
    assert_eq!(events.try_recv().unwrap().kind, "sync-sources");
    assert_eq!(events.try_recv().unwrap().kind, "sync-sources");
    let version = sender.summary(&first.id).await.version;
    assert_ne!(first.version, version);
    let data = export(sender.svc(), &first.id).await.unwrap();
    assert_eq!(data["editedStations"], json!(["tvg/news", "tvg/sport"]));
    assert_eq!(data["lines"].as_array().unwrap().len(), 2);
    assert!(!data.to_string().contains("HIDDEN"));
    let peer = Node::open().await;
    feed.attach(&peer);
    let added = apply(peer.svc(), None, None, data.clone()).await.unwrap();
    assert_eq!(added.count, 2);
    assert_eq!(added.version, version);
    assert_eq!(export(peer.svc(), &added.id).await.unwrap(), data);
    let updated = peer.live.book().await.unwrap();
    let edited = updated
        .channels
        .iter()
        .find(|c| c.lines[0].entry.tvg_id == "news")
        .unwrap();
    assert_eq!(edited.lines.len(), 2);
    assert_eq!(edited.lines[0].entry.label, "优先");
    assert_eq!(edited.lines[0].entry.number, 78);
    assert_eq!(edited.lines[1].entry.label, "备用");
    assert!(updated
        .channels
        .iter()
        .any(|c| c.lines[0].entry.url.contains("HIDDEN1")));
    assert!(updated
        .channels
        .iter()
        .all(|c| c.lines[0].entry.tvg_id != "sport"));
    peer.live
        .reload(updated.source(&added.id).unwrap().clone())
        .await
        .unwrap();
    assert_eq!(export(peer.svc(), &added.id).await.unwrap(), original);
    assert_eq!(peer.summary(&added.id).await.count, 3);
}

#[tokio::test]
async fn concurrent_host_edits_during_a_refresh_win_even_if_only_permissions_changed() {
    let feed = Feed::open().await;
    let node = Node::open().await;
    feed.attach(&node);
    let first = feed.data("/channels.m3u");
    let added = apply(node.svc(), None, None, first.clone()).await.unwrap();
    let local = added.id.clone();
    let svc = node.svc().clone();
    let next = feed.data("/wait.m3u");
    let work =
        tokio::spawn(async move { apply(&svc, Some(&local), Some(&added.version), next).await });
    tokio::time::timeout(std::time::Duration::from_secs(5), feed.waiting.notified())
        .await
        .unwrap();
    node.update(
        &added.id,
        json!({"enabled":false,"share":"selected","devices":["tv"]}),
    )
    .await;
    feed.release.notify_one();
    assert!(work.await.unwrap().is_err());
    let book = node.live.book().await.unwrap();
    let current = book.source(&added.id).unwrap();
    assert!(!current.enabled);
    assert_eq!(current.devices, ["tv"]);
    assert_eq!(export(node.svc(), &added.id).await.unwrap(), first);
    assert_eq!(
        node.summary(&added.id).await.health.as_deref(),
        Some("已停用")
    );
}

#[tokio::test]
async fn legacy_catalogue_and_reloaded_state_keep_ids_and_preferences() {
    let node = Node::open().await;
    let item = apply(node.svc(), None, None, manual()).await.unwrap();
    node.update(&item.id, json!({"share":"all","enabled":false}))
        .await;
    let mut next = manual();
    next["name"] = json!("周末频道");
    let applied = apply(
        node.svc(),
        Some(&item.id),
        Some(&item.version),
        next.clone(),
    )
    .await
    .unwrap();
    assert!(!applied.enabled && !applied.proxy);
    let persisted = super::super::catalog::Store::load(node.svc())
        .await
        .unwrap();
    let disk = persisted.current.read().await;
    assert_eq!(disk.source(&item.id).unwrap().share, "all");
    assert!(!disk.source(&item.id).unwrap().enabled);
    assert_eq!(
        disk.channels[0].lines[0].id,
        node.live.book().await.unwrap().channels[0].lines[0].id
    );
    assert!(disk.source(&item.id).unwrap().edited_stations.is_empty());
    assert_eq!(export(node.svc(), &item.id).await.unwrap(), next);
}

#[tokio::test]
async fn malformed_local_guide_does_not_hide_unrelated_sources() {
    let node = Node::open().await;
    let id = node
        .create(json!({"kind":"guide","name":"异常节目单","text":xml("节目")}))
        .await;
    let safe = apply(node.svc(), None, None, manual()).await.unwrap();
    sqlx::query("UPDATE live_guide SET programs='HIDDEN' WHERE source=?")
        .bind(&id)
        .execute(node.svc().pool())
        .await
        .unwrap();
    let summary = node.summary(&id).await;
    assert!(summary.blocked.is_some());
    assert!(!export(node.svc(), &id)
        .await
        .unwrap_err()
        .contains("HIDDEN"));
    assert_eq!(node.summary(&safe.id).await.version, safe.version);
    assert_eq!(export(node.svc(), &safe.id).await.unwrap(), manual());
}

#[tokio::test]
async fn health_and_usage_are_local_and_do_not_create_content_revisions() {
    let node = Node::open().await;
    let first = apply(node.svc(), None, None, manual()).await.unwrap();
    let _ = node.summary(&first.id).await;
    node.live
        .edit(|book| {
            let s = &mut book.sources[0];
            s.checked_at += 60;
            s.error = "https://upstream.example/fail?token=HIDDEN".into();
            Ok(())
        })
        .await
        .unwrap();
    let after = node.summary(&first.id).await;
    assert_eq!(after.version, first.version);
    assert_eq!(after.health.as_deref(), Some("刷新失败，保留上次内容"));
    assert!(!serde_json::to_string(&after).unwrap().contains("HIDDEN"));
    assert_eq!(export(node.svc(), &first.id).await.unwrap(), manual());
}
