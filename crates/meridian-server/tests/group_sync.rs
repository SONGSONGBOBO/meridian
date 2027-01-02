//! Exercise the actual desktop/paired and encrypted LAN routes. No external
//! source, global profile, or user credentials are used.
use meridian_core::{
    models::AccessScope,
    platform::share::{DeviceAccess, ShareDeviceStore},
    AppService, CoreConfig,
};
use meridian_server::{groups, spawn_server, ServerHandle, ServerOptions};
use reqwest::{Client, StatusCode};
use serde_json::{json, Value};
use std::sync::Arc;
use tempfile::TempDir;

struct Node {
    svc: AppService,
    db: Arc<ShareDeviceStore>,
    lan: ServerHandle,
    local: ServerHandle,
    net: Client,
    _tmp: TempDir,
}
impl Node {
    async fn new() -> Self {
        let tmp = TempDir::new().unwrap();
        let mut config = CoreConfig::new(tmp.path().join("library"), tmp.path().join("private"));
        config.discover_tools = false;
        let svc = AppService::new(config).await.unwrap();
        let db = ShareDeviceStore::open(svc.data_dir());
        let local = spawn_server(svc.clone(), ServerOptions::embedded("loopback-secret"))
            .await
            .unwrap();
        let lan = Self::listener(&svc, &db).await;
        Self {
            svc,
            db,
            local,
            lan,
            net: Client::builder().no_proxy().build().unwrap(),
            _tmp: tmp,
        }
    }
    async fn listener(svc: &AppService, db: &Arc<ShareDeviceStore>) -> ServerHandle {
        let mut options = ServerOptions::embedded("");
        options.share_devices = Some(db.clone());
        options.access_mode = Some(AccessScope::Remote);
        spawn_server(svc.clone(), options).await.unwrap()
    }
    async fn close(self) {
        self.lan.abort().await;
        self.local.abort().await;
        self.svc.shutdown().await;
    }
    async fn get(&self, path: &str) -> Value {
        self.net
            .get(format!("{}/api/{path}", self.local.base_url))
            .bearer_auth("loopback-secret")
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap()
    }
    async fn device_get(&self, path: &str, token: &str) -> reqwest::Response {
        self.net
            .get(format!("{}/api/{path}", self.lan.base_url))
            .bearer_auth(token)
            .send()
            .await
            .unwrap()
    }
    async fn send(&self, path: &str, body: Value) -> reqwest::Response {
        self.net
            .post(format!("{}/api/{path}", self.local.base_url))
            .bearer_auth("loopback-secret")
            .header("x-meridian-workspace", self.svc.workspace_id())
            .json(&body)
            .send()
            .await
            .unwrap()
    }
    async fn cmd(&self, group: &str, mut body: Value) -> Value {
        body["group"] = json!(group);
        let action = body["action"].clone();
        let response = self.send("sync/command", body).await;
        let status = response.status();
        let text = response.text().await.unwrap();
        assert!(status.is_success(), "{action} failed {status} {text}");
        serde_json::from_str(&text).unwrap()
    }
    async fn panel(&self, group: &str) -> Value {
        let state = self.get("sync/state").await;
        state["groups"]
            .as_array()
            .unwrap()
            .iter()
            .find(|g| g["id"] == group)
            .unwrap_or_else(|| panic!("no group: {:?}", state["warnings"]))
            .clone()
    }
    async fn pair(&self, group: &str, other: &Self, rights: bool) -> String {
        let invite = self.db.invite_server(group, &self.lan.base_url).unwrap();
        groups::join(
            &other.db,
            &invite.code,
            &format!("电脑{}", other.lan.port),
            &other.lan.base_url,
        )
        .await
        .unwrap();
        let id = other.db.group_panel(None).unwrap().joined[0].id.clone();
        let response = self.cmd(group, json!({"action":"issue","peer":id})).await;
        let code = response["code"].as_str().unwrap();
        assert!(!self.get("sync/state").await.to_string().contains(code));
        other.cmd(&id, json!({"action":"accept","code":code})).await;
        assert!(other.panel(&id).await["paired"] == true);
        if rights {
            self.grant(group, &id, true).await;
        }
        id
    }
    async fn grant(&self, group: &str, peer: &str, yes: bool) {
        self.cmd(group,json!({"action":"policy","peer":peer,"policy":{"publish":yes,"download":yes,"collaborate":yes}})).await;
    }
    async fn collection(&self, title: &str) -> Value {
        self.cmd(
            "",
            json!({"action":"listSave","kind":"list","name":title,"lines":["春日","夜航"]}),
        )
        .await["data"]
            .clone()
    }
    async fn edit(&self, id: &str, line: &str) {
        let data = self
            .cmd("", json!({"action":"listRead","localId":id}))
            .await["data"]
            .clone();
        self.cmd(
            "",
            json!({"action":"listSave","kind":"list","name":data["name"],"lines":[line],
            "localId":id,"version":data["version"]}),
        )
        .await;
    }
    async fn line(&self, id: &str) -> String {
        self.cmd("", json!({"action":"listRead","localId":id}))
            .await["data"]["lines"][0]
            .as_str()
            .unwrap()
            .to_owned()
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn two_way_publication_version_conflict_review_rollback_and_revoke() {
    let host = Node::new().await;
    let second = Node::new().await;
    let phone = host.db.create(Some("手机")).unwrap();
    let group = host
        .db
        .save_group(None, "共享家庭", "客厅", vec![phone.id.clone()])
        .unwrap();
    let peer = host.pair(&group, &second, false).await;
    let list = host.collection("共同书单").await;
    let source = list["id"].as_str().unwrap();
    host.cmd(
        &group,
        json!({"action":"publish","kind":"list","localId":source,"mode":"collab"}),
    )
    .await;
    second.cmd(&peer, json!({"action":"sync"})).await;
    let state = second.panel(&peer).await;
    let id = state["entries"][0]["id"].as_str().unwrap();
    assert_eq!(state["entries"][0]["revision"], 1);
    let join = json!({"action":"subscribe","group":peer,"id":id,"revision":1,"auto":true});
    let denied = second.send("sync/command", join.clone()).await;
    assert_eq!(denied.status(), StatusCode::FORBIDDEN);
    assert!(second.get("sync/state").await["sources"]
        .as_array()
        .unwrap()
        .is_empty());
    host.grant(&group, &peer, true).await;
    second.cmd(&peer, json!({"action":"sync"})).await;
    second.cmd(&peer, join).await;
    let state = second.panel(&peer).await;
    let local = state["entries"][0]["localId"].as_str().unwrap();
    assert_ne!(source, local);
    assert_eq!(second.line(local).await, "春日");
    let device_list = host
        .device_get(&format!("sync/directory/{group}/{id}"), &phone.token)
        .await;
    assert_eq!(device_list.status(), StatusCode::OK);
    assert_eq!(
        device_list.json::<Value>().await.unwrap()["lines"][1],
        "夜航"
    );
    second.edit(local, "我的版本").await;
    host.edit(source, "第二版").await;
    host.cmd(&group, json!({"action":"update","id":id,"revision":1}))
        .await;
    second.cmd(&peer, json!({"action":"sync"})).await;
    assert_eq!(
        second.panel(&peer).await["entries"][0]["status"],
        "conflict"
    );
    assert_eq!(second.line(local).await, "我的版本");
    second
        .cmd(
            &peer,
            json!({"action":"resolve","choice":"remote","id":id,"revision":2}),
        )
        .await;
    assert_eq!(second.line(local).await, "第二版");
    second.edit(local, "已校订").await;
    second
        .cmd(
            &peer,
            json!({"action":"propose","id":id,"note":"订正书名","revision":2}),
        )
        .await;
    assert_eq!(host.line(source).await, "第二版");
    let first = host.panel(&group).await["proposals"][0]["id"].clone();
    host.cmd(
        &group,
        json!({"action":"decide","proposal":first,"accept":false}),
    )
    .await;
    second.cmd(&peer, json!({"action":"sync"})).await;
    assert_eq!(second.panel(&peer).await["entries"][0]["status"], "edited");
    assert_eq!(second.line(local).await, "已校订");
    second
        .cmd(
            &peer,
            json!({"action":"propose","id":id,"note":"重新审核","revision":2}),
        )
        .await;
    let proposal = host.panel(&group).await["proposals"][0]["id"].clone();
    host.cmd(
        &group,
        json!({"action":"decide","proposal":proposal,"accept":true}),
    )
    .await;
    assert_eq!(host.line(source).await, "已校订");
    assert_eq!(host.panel(&group).await["entries"][0]["revision"], 3);
    let result = second.cmd(&peer, json!({"action":"sync"})).await;
    assert_eq!(result["data"]["total"], 1);
    assert_eq!(result["data"]["updated"], 1);
    let confirmed = second.panel(&peer).await;
    assert_eq!(confirmed["entries"][0]["base"], 3);
    assert_eq!(confirmed["entries"][0]["status"], "subscribed");
    let stale = host
        .send(
            "sync/command",
            json!({"action":"withdraw","group":group,"revision":2,"id":id}),
        )
        .await;
    assert_eq!(stale.status(), StatusCode::CONFLICT);
    host.cmd(
        &group,
        json!({"action":"rollback","revision":3,"id":id,"target":1}),
    )
    .await;
    assert_eq!(host.line(source).await, "春日");
    host.cmd(&group, json!({"action":"withdraw","id":id,"revision":4}))
        .await;
    second.cmd(&peer, json!({"action":"sync"})).await;
    assert_eq!(
        second.panel(&peer).await["entries"][0]["status"],
        "withdrawn"
    );
    assert_eq!(second.line(local).await, "已校订");
    assert!(!host
        .device_get(&format!("sync/directory/{group}/{id}"), &phone.token)
        .await
        .status()
        .is_success());
    host.cmd(&group, json!({"action":"revoke","peer":peer}))
        .await;
    assert!(!second
        .send("sync/command", json!({"action":"sync","group":peer}))
        .await
        .status()
        .is_success());
    second.close().await;
    host.close().await;
}
#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn grants_filter_members_and_prevent_remote_administration() {
    let host = Node::new().await;
    let guest = Node::new().await;
    let member = host.db.create(Some("家庭电视")).unwrap();
    let stranger = host.db.create(Some("其他用户")).unwrap();
    let group = host
        .db
        .save_group(None, "组", "电脑", vec![member.id.clone()])
        .unwrap();
    let peer = host.pair(&group, &guest, true).await;
    let list = guest.collection("片单").await;
    guest
        .cmd(
            &peer,
            json!({"action":"publish","kind":"list","mode":"copy","localId":list["id"]}),
        )
        .await;
    let entry = host.panel(&group).await["entries"][0].clone();
    assert_eq!(entry["node"], peer);
    let id = entry["id"].as_str().unwrap();
    let dir = host
        .device_get("sync/directory", &member.token)
        .await
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(dir["groups"][0]["entries"][0]["name"], "片单");
    assert!(!dir.to_string().contains("春日"));
    assert!(!dir.to_string().contains(&member.token));
    let other = host
        .device_get("sync/directory", &stranger.token)
        .await
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(other["groups"], json!([]));
    let path = format!("sync/directory/{group}/{id}");
    assert_eq!(
        host.device_get(&path, &stranger.token).await.status(),
        StatusCode::FORBIDDEN
    );
    host.db
        .set_device_access(&member.id, DeviceAccess::Host)
        .unwrap();
    assert_eq!(
        host.device_get("sync/state", &member.token).await.status(),
        StatusCode::FORBIDDEN
    );
    let res = host
        .net
        .post(format!("{}/api/sync/command", host.lan.base_url))
        .bearer_auth(&member.token)
        .header("x-meridian-workspace", host.svc.workspace_id())
        .json(&json!({"action":"issue","group":group,"peer":peer}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::FORBIDDEN);
    let stale = host
        .net
        .post(format!("{}/api/sync/command", host.local.base_url))
        .bearer_auth("loopback-secret")
        .header("x-meridian-workspace", "old")
        .json(&json!({"action":"revoke","group":group,"peer":peer}))
        .send()
        .await
        .unwrap();
    assert_eq!(stale.status(), StatusCode::CONFLICT);
    let unsafe_list=host.send("sync/command",json!({"action":"listSave","kind":"list","name":"标题","lines":["https://test.invalid/file?token=abc"]})).await;
    assert_eq!(unsafe_list.status(), StatusCode::BAD_REQUEST);
    host.db
        .save_group(Some(group.clone()), "组", "电脑", vec![])
        .unwrap();
    assert_eq!(
        host.device_get(&path, &member.token).await.status(),
        StatusCode::FORBIDDEN
    );
    host.db.detach_server(&peer, None).unwrap();
    assert!(!guest
        .send("sync/command", json!({"action":"sync","group":peer}))
        .await
        .status()
        .is_success());
    guest.close().await;
    host.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires local Node.js, Playwright and Chromium"]
async fn browser_commands_on_real_peers() {
    let home = Node::new().await;
    let guest = Node::new().await;
    let phone = home.db.create(Some("测试手机")).unwrap();
    let group = home
        .db
        .save_group(None, "家庭影音", "客厅电脑", vec![phone.id.clone()])
        .unwrap();
    let invite = home.db.invite_server(&group, &home.lan.base_url).unwrap();
    groups::join(&guest.db, &invite.code, "书房电脑", &guest.lan.base_url)
        .await
        .unwrap();
    let script = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../apps/web/tests/group-sync-roundtrip.mjs");
    let status = tokio::process::Command::new("node")
        .arg(script)
        .args([
            &home.local.base_url,
            &guest.local.base_url,
            &home.lan.base_url,
        ])
        .env("MERIDIAN_FIXTURE_MEMBER", &phone.token)
        .kill_on_drop(true)
        .status()
        .await
        .unwrap();
    guest.close().await;
    home.close().await;
    assert!(status.success());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn automatic_publish_notify_resume_and_explicit_pause() {
    let home = Node::new().await;
    let guest = Node::new().await;
    let group = home.db.save_group(None, "家", "电脑", vec![]).unwrap();
    let peer = home.pair(&group, &guest, true).await;
    let list = home.collection("自动同步测试").await;
    let id = list["id"].as_str().unwrap();
    home.cmd(
        &group,
        json!({"action":"publish","kind":"list","mode":"copy","localId":id}),
    )
    .await;
    guest.cmd(&peer, json!({"action":"sync"})).await;
    let publication = guest.panel(&peer).await["entries"][0]["id"].clone();
    guest
        .cmd(
            &peer,
            json!({"action":"subscribe","id":publication,"revision":1,"auto":true}),
        )
        .await;
    let primary = guest.panel(&peer).await["entries"][0]["localId"]
        .as_str()
        .unwrap()
        .to_string();
    for (server, id) in [(&home, &group), (&guest, &peer)] {
        server.cmd(id, json!({"action":"enable","auto":true})).await;
    }
    let wait = |expected: &'static str| {
        let guest = &guest;
        let primary = &primary;
        async move {
            tokio::time::timeout(std::time::Duration::from_secs(15), async {
                loop {
                    if guest.line(primary).await == expected {
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(125)).await;
                }
            })
            .await
            .expect("automatic sync missed the publication");
        }
    };
    home.edit(id, "第二版").await;
    wait("第二版").await;
    // Drain earlier subscription notifications. No manual pull or extra
    // writes on the receiving node may be needed to receive the third edit.
    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    home.edit(id, "第三版").await;
    wait("第三版").await;
    guest
        .cmd(
            &peer,
            json!({"action":"watch","id":publication,"auto":false}),
        )
        .await;
    home.edit(id, "第四版").await;
    tokio::time::timeout(std::time::Duration::from_secs(15), async {
        loop {
            if guest.panel(&peer).await["entries"][0]["revision"] == 4 {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(150)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(guest.line(&primary).await, "第三版");
    guest
        .cmd(
            &peer,
            json!({"action":"watch","id":publication,"auto":true}),
        )
        .await;
    let Node {
        svc,
        db,
        net,
        _tmp,
        local,
        lan,
    } = guest;
    let saved_port = lan.port;
    lan.abort().await;
    assert!(!svc.group_sync().online());
    home.edit(id, "离线期间第五版").await;
    home.cmd(&group, json!({"action":"sync"})).await;
    home.edit(id, "离线期间第六版").await;
    home.cmd(&group, json!({"action":"sync"})).await;
    let mut options = ServerOptions::embedded("");
    options.share_devices = Some(db.clone());
    options.access_mode = Some(AccessScope::Remote);
    options.port = saved_port;
    let lan = spawn_server(svc.clone(), options).await.unwrap();
    let guest = Node {
        svc,
        db,
        net,
        _tmp,
        local,
        lan,
    };
    tokio::time::timeout(std::time::Duration::from_secs(15), async {
        loop {
            if guest.line(&primary).await == "离线期间第六版" {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(125)).await;
        }
    })
    .await
    .expect("listener restart must catch up from the committed cursor");
    assert_eq!(guest.panel(&peer).await["entries"][0]["base"], 6);
    guest.close().await;
    home.close().await;
}

#[cfg(all(feature = "books", feature = "videos"))]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn initial_templates_do_not_activate_sources_or_send_private_rules() {
    let a = Node::new().await;
    let tv = a.db.create(Some("电视")).unwrap();
    let examples = a.get("books/source-examples").await;
    let public = a
        .device_get("books/source-examples", &tv.token)
        .await
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert!(examples
        .as_array()
        .unwrap()
        .iter()
        .all(|e| e["raw"].is_string()));
    assert!(examples
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["private"] == true));
    assert!(public
        .as_array()
        .unwrap()
        .iter()
        .all(|e| e.get("raw").is_none() && e["private"] == false));
    assert!(
        a.get("vod/sources").await["collections"]
            .as_array()
            .unwrap()
            .len()
            >= 2
    );
    assert_eq!(a.get("sync/state").await["sources"], json!([]));
    let n: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM source_templates WHERE root=(SELECT id FROM active_root)",
    )
    .fetch_one(a.svc.pool())
    .await
    .unwrap();
    assert!(n > examples.as_array().unwrap().len() as i64);
    a.close().await;
}

#[cfg(all(feature = "books", feature = "videos", feature = "music"))]
#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn book_vod_and_music_copies_remain_in_their_own_modules_after_disconnect() {
    let home = Node::new().await;
    let peer = Node::new().await;
    let guest = peer.db.create(Some("接收端已配对设备")).unwrap();
    let group = home.db.save_group(None, "家庭", "主机", vec![]).unwrap();
    let joined = home.pair(&group, &peer, true).await;
    let rule = include_str!("../../meridian-book-source/examples/wikisource.json");
    for (path, input) in [
        (
            "books/sources/import?commit=true",
            serde_json::from_str(rule).unwrap(),
        ),
        (
            "vod/sources",
            json!({"config":{"name":"短片测试","kind":"inline","share":"all"},
                                "text":"远方,https://media.example.org/short.mp4"}),
        ),
        (
            "music/sources",
            json!({"kind":"catalog","name":"试听目录","shared":true,
            "aggregate":true,"downloads":true,"enabled":true,"endpoint":"https://audio.example.org/public.json"}),
        ),
    ] {
        let r = home.send(path, input).await;
        assert!(
            r.status().is_success(),
            "{path}: {}",
            r.text().await.unwrap()
        );
    }
    let originals = home.get("sync/state").await;
    let sources = originals["sources"].as_array().unwrap();
    assert_eq!(sources.len(), 3);
    for source in sources {
        assert!(source["blocked"].is_null(), "{source}");
        home.cmd(
            &group,
            json!({"action":"publish","kind":source["kind"],
             "localId":source["id"],"mode":"copy"}),
        )
        .await;
    }
    peer.cmd(&joined, json!({"action":"sync"})).await;
    let before = peer.panel(&joined).await;
    let rows = before["entries"].as_array().unwrap();
    assert_eq!(rows.len(), 3);
    for row in rows {
        let request = json!({"action":"subscribe","group":joined,"id":row["id"],
            "revision":row["revision"],"auto":true});
        peer.cmd(&joined, request.clone()).await;
        // A retry with the original revision cannot import a second copy.
        assert!(!peer
            .send("sync/command", request)
            .await
            .status()
            .is_success());
    }
    let result = peer.cmd(&joined, json!({"action":"sync"})).await;
    assert_eq!(result["data"]["updated"], 0);
    assert_eq!(result["data"]["attention"], 0);
    let received = peer.get("sync/state").await;
    let copies = received["sources"].as_array().unwrap();
    assert_eq!(copies.len(), 3);
    for item in copies {
        let origin = sources.iter().find(|s| s["kind"] == item["kind"]).unwrap();
        assert_eq!(item["uuid"], origin["uuid"]);
        assert_eq!(item["imported"], true);
        assert_eq!(item["name"], origin["name"]);
        assert_ne!(item["id"], origin["id"]);
    }
    home.close().await;
    let books = peer.get("books/sources").await;
    assert_eq!(books.as_array().unwrap().len(), 1);
    assert_eq!(books[0]["enabled"], false);
    let vod = peer.get("vod/sources").await;
    assert_eq!(vod["sources"][0]["name"], "短片测试");
    let music = peer.get("music/library").await;
    let catalog = &music["sources"][0];
    assert_eq!(catalog["name"], "试听目录");
    for key in ["shared", "downloads", "aggregate"] {
        assert_eq!(catalog[key], false);
    }
    for path in ["books/sources", "vod/sources", "music/library"] {
        let view = peer
            .device_get(path, &guest.token)
            .await
            .error_for_status()
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        let visible = view.get("sources").unwrap_or(&view);
        assert_eq!(*visible, json!([]), "{path}");
    }
    peer.close().await;
}

#[cfg(feature = "videos")]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn three_nodes_share_live_lines_without_copying_access_or_private_tokens() {
    let home = Node::new().await;
    let origin = Node::new().await;
    let next = Node::new().await;
    let tv = home.db.create(Some("TV")).unwrap();
    let g = home
        .db
        .save_group(None, "全家", "主机", vec![tv.id.clone()])
        .unwrap();
    let source_peer = home.pair(&g, &origin, true).await;
    let target_peer = home.pair(&g, &next, true).await;
    let secret = "not-a-real-provider-token";
    let private=origin.send("live/sources",json!({"kind":"list","name":"私人订阅","text":format!("私人台,https://media.example/news.m3u8?token={secret}"),"share":"private","direct":true})).await
        .error_for_status().unwrap().json::<Value>().await.unwrap();
    let refused=origin.send("sync/command",json!({"group":source_peer,"action":"publish","kind":"live","localId":private["id"],"mode":"copy"})).await;
    assert!(!refused.status().is_success());
    assert!(!refused.text().await.unwrap().contains(secret));
    origin
        .cmd(
            &source_peer,
            json!({"action":"publish","kind":"live","localId":private["id"],"mode":"proxy"}),
        )
        .await;
    let public=origin.send("live/sources",json!({"kind":"list","name":"公开测试","text":"测试台,https://media.example/news.m3u8","share":"all"})).await
        .error_for_status().unwrap().json::<Value>().await.unwrap();
    origin
        .cmd(
            &source_peer,
            json!({"action":"publish","kind":"live","localId":public["id"],"mode":"copy"}),
        )
        .await;
    let directory = home
        .device_get("sync/directory", &tv.token)
        .await
        .json::<Value>()
        .await
        .unwrap();
    let entries = directory["groups"][0]["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 2);
    assert!(entries.iter().all(|e| e["peer"] == source_peer));
    assert!(!directory.to_string().contains("media.example"));
    let group_state = home.get("sync/state").await;
    assert!(!group_state.to_string().contains(secret));
    next.cmd(&target_peer, json!({"action":"sync"})).await;
    let panel = next.panel(&target_peer).await;
    assert!(!panel.to_string().contains(secret));
    let rows = panel["entries"].as_array().unwrap();
    let private = rows.iter().find(|e| e["mode"] == "proxy").unwrap();
    // A delegated family member gets playback through the original server.
    // An independently paired device there does not inherit this group grant.
    let delegated = home.db.launch_server(&tv.id, &source_peer).unwrap().token;
    let grouped = origin
        .device_get("live/catalog", &delegated)
        .await
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert!(grouped.to_string().contains("私人台"));
    assert!(!grouped.to_string().contains(secret));
    let outside = origin.db.create(Some("独立配对")).unwrap();
    let unpublished = origin
        .device_get("live/catalog", &outside.token)
        .await
        .json::<Value>()
        .await
        .unwrap();
    assert!(!unpublished.to_string().contains("私人台"));
    assert!(!next.send("sync/command",json!({"action":"subscribe","group":target_peer,"id":private["id"],"revision":1,"auto":false})).await.status().is_success());
    let copy = rows.iter().find(|e| e["mode"] == "copy").unwrap();
    next.cmd(
        &target_peer,
        json!({"action":"subscribe","id":copy["id"],"revision":1,"auto":false}),
    )
    .await;
    let catalogue = next.get("live/catalog").await;
    assert_eq!(catalogue["sources"][0]["share"], "private");
    assert_eq!(catalogue["channels"].as_array().unwrap().len(), 1);
    assert!(!catalogue.to_string().contains(secret));
    let recipient = next.db.create(Some("另一个电视")).unwrap();
    let remote = next
        .device_get("live/catalog", &recipient.token)
        .await
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(remote["channels"], json!([]));
    let again=next.send("sync/command",json!({"action":"publish","kind":"live","group":target_peer,"localId":catalogue["sources"][0]["id"],"mode":"copy"})).await;
    assert!(!again.status().is_success());
    home.cmd(
        &g,
        json!({"action":"withdraw","id":private["id"],"revision":1}),
    )
    .await;
    let revoked = origin
        .device_get("live/catalog", &delegated)
        .await
        .json::<Value>()
        .await
        .unwrap();
    assert!(!revoked.to_string().contains("私人台"));
    next.close().await;
    origin.close().await;
    home.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn versioned_list_survives_restart_and_root_switch_without_crossing_workspaces() {
    let tmp = TempDir::new().unwrap();
    let mut old = String::new();
    let mut origin_id = String::new();
    let db = ShareDeviceStore::open(&tmp.path().join("db"));
    let group = db.save_group(None, "家庭", "客厅", vec![]).unwrap();
    for (i, root) in ["first", "second", "first"].iter().enumerate() {
        let mut cfg = CoreConfig::new(tmp.path().join(root), tmp.path().join("db"));
        cfg.discover_tools = false;
        let svc = AppService::new(cfg).await.unwrap();
        svc.group_sync().attach(&db);
        let handle = spawn_server(svc.clone(), ServerOptions::embedded("test"))
            .await
            .unwrap();
        let client = Client::builder().no_proxy().build().unwrap();
        let post = |body: Value| {
            client
                .post(format!("{}/api/sync/command", handle.base_url))
                .bearer_auth("test")
                .header("x-meridian-workspace", svc.workspace_id())
                .json(&body)
        };
        let get = || {
            client
                .get(format!("{}/api/sync/state", handle.base_url))
                .bearer_auth("test")
        };
        if i == 0 {
            let saved =
                post(json!({"action":"listSave","kind":"tag","name":"专题","lines":["旅行"]}))
                    .send()
                    .await
                    .unwrap()
                    .error_for_status()
                    .unwrap()
                    .json::<Value>()
                    .await
                    .unwrap();
            post(json!({"action":"publish","kind":"tag","mode":"copy","group":group,"localId":saved["data"]["id"]})).send().await.unwrap().error_for_status().unwrap();
            old = svc.workspace_id().to_owned();
        } else {
            assert_ne!(old, svc.workspace_id());
        }
        let panel = get()
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json::<Value>()
            .await
            .unwrap();
        if i == 1 {
            assert_eq!(panel["sources"], json!([]));
            assert_eq!(panel["groups"][0]["entries"], json!([]));
            assert_eq!(panel["history"], json!([]));
        } else {
            assert_eq!(panel["sources"][0]["name"], "专题");
            if i == 0 {
                origin_id = panel["sources"][0]["uuid"].as_str().unwrap().to_owned();
            }
            assert_eq!(panel["groups"][0]["entries"][0]["id"], origin_id);
        }
        handle.abort().await;
        svc.shutdown().await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn personal_relay_checks_the_real_member_after_join_and_unbind() {
    let host = Node::new().await;
    let guest = Node::new().await;
    let member = host.db.create(Some("平板")).unwrap();
    let stranger = host.db.create(Some("客人")).unwrap();
    let group = host
        .db
        .save_group(
            None,
            "组",
            "电脑",
            vec![member.id.clone(), stranger.id.clone()],
        )
        .unwrap();
    let peer = host.pair(&group, &guest, false).await;
    let profile = host
        .send("sync/profiles", json!({"action":"create","name":"成员甲"}))
        .await
        .json::<Value>()
        .await
        .unwrap()["profiles"][0]["id"]
        .clone();
    host.send(
        "sync/profiles",
        json!({"action":"bind","deviceId":member.id,"profileId":profile}),
    )
    .await
    .error_for_status()
    .unwrap();
    let token = host.db.launch_server(&member.id, &peer).unwrap().token;
    let unbound = host.db.launch_server(&stranger.id, &peer).unwrap().token;
    let identity = host
        .device_get("sync/me", &member.token)
        .await
        .json::<Value>()
        .await
        .unwrap();
    let delegated = guest
        .device_get("sync/me", &token)
        .await
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(identity["profileId"], profile);
    assert_eq!(identity["bindingId"], delegated["bindingId"]);
    assert!(!guest
        .device_get("sync/me", &unbound)
        .await
        .status()
        .is_success());
    let change = json!({"bindingId":identity["bindingId"],"changes":[{"kind":"playback","key":"a".repeat(64),"base":0,"value":{"seconds":127,"duration":400}}]});
    let r = guest
        .net
        .post(format!("{}/api/sync/me/push", guest.lan.base_url))
        .header("x-meridian-workspace", guest.svc.workspace_id())
        .bearer_auth(&token)
        .json(&change)
        .send()
        .await
        .unwrap();
    assert!(r.status().is_success(), "push {:?}", r.status());
    let read = host
        .net
        .post(format!("{}/api/sync/me/pull", host.lan.base_url))
        .header("x-meridian-workspace", host.svc.workspace_id())
        .bearer_auth(&member.token)
        .json(&json!({"bindingId":identity["bindingId"],"after":0}))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(read["items"][0]["value"]["seconds"].as_f64(), Some(127.0));
    host.send(
        "sync/profiles",
        json!({"action":"unbind","deviceId":member.id,"expected":identity["bindingId"]}),
    )
    .await
    .error_for_status()
    .unwrap();
    assert!(!guest
        .device_get("sync/me", &token)
        .await
        .status()
        .is_success());
    guest.close().await;
    host.close().await;
}
