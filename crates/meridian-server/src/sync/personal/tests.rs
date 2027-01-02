use super::*;
use axum::{
    body::{to_bytes, Body},
    http::Request,
};
use meridian_core::{
    models::ServerMeta,
    platform::share::{DeviceAccess, ShareDevice},
    CoreConfig,
};
use tempfile::TempDir;
use tower::ServiceExt;

const LOCAL: &str = "embedded-local";

#[tokio::test]
async fn delegated_sync_returns_to_issuer_and_stops_on_unbind_or_group_revocation() {
    use super::super::transport::pair;
    use crate::{spawn_server, ServerOptions};
    let home = Fixture::new().await;
    let guest = Fixture::new().await;
    let options = |f: &Fixture| {
        let mut o = ServerOptions::embedded("");
        o.access_mode = Some(AccessScope::Remote);
        o.share_devices = Some(f.store.clone());
        o.token = None;
        o
    };
    let host = spawn_server(home.svc.clone(), options(&home))
        .await
        .unwrap();
    let server = spawn_server(guest.svc.clone(), options(&guest))
        .await
        .unwrap();
    let device = home.store.create(Some("电视")).unwrap();
    let group = home
        .store
        .save_group(None, "家庭", "主机", vec![device.id.clone()])
        .unwrap();
    let invite = home.store.invite_server(&group, &host.base_url).unwrap();
    crate::groups::join(&guest.store, &invite.code, "客厅", &server.base_url)
        .await
        .unwrap();
    let peer = guest.store.group_panel(None).unwrap().joined.remove(0).id;
    let code = pair(&home.svc, &home.store, &peer, "issue", None)
        .await
        .unwrap();
    pair(
        &guest.svc,
        &guest.store,
        &peer,
        "accept",
        code["code"].as_str(),
    )
    .await
    .unwrap();
    let grant = home.store.launch_server(&device.id, &peer).unwrap().token;
    guest.call(&grant, "me", None, 403).await;
    let profile = home.create("晴天").await;
    let binding = home.bind(&device, &profile).await;
    let forwarded = guest.call(&grant, "me", None, 200).await;
    assert_eq!(forwarded, home.call(&device.token, "me", None, 200).await);
    guest
        .call(&grant, "me/push", Some(push(&binding, 0, Some(31))), 200)
        .await;
    let q = json!({"bindingId":binding,"after":0});
    let direct = home
        .call(&device.token, "me/pull", Some(q.clone()), 200)
        .await;
    assert_eq!(direct["items"][0]["value"]["seconds"], 31);
    assert_eq!(
        guest.call(&grant, "me/pull", Some(q.clone()), 200).await,
        direct
    );
    let local = store::manage(&guest.svc, &guest.store, None).await.unwrap();
    assert_eq!(local["profiles"], json!([]));
    home.manage(json!({"action":"unbind","deviceId":device.id,"expected":binding}))
        .await;
    guest.call(&grant, "me/pull", Some(q.clone()), 403).await;
    home.bind(&device, &profile).await;
    guest.call(&grant, "me/pull", Some(q), 409).await;
    home.store
        .save_group(Some(group), "家庭", "主机", vec![])
        .unwrap();
    guest.call(&grant, "me", None, 401).await;
    server.shutdown().await;
    host.shutdown().await;
}

#[cfg(feature = "videos")]
async fn vod_http(
    f: &Fixture,
    token: &str,
    binding: Option<&str>,
    method: &str,
    path: &str,
    body: Value,
    expected: u16,
) -> Value {
    let route = if token == LOCAL { &f.desk } else { &f.lan };
    let mut req = Request::builder()
        .method(method)
        .uri(format!("/api/vod/{path}"))
        .header("authorization", format!("Bearer {token}"))
        .header("x-meridian-workspace", f.svc.workspace_id())
        .header("content-type", "application/json");
    if let Some(id) = binding {
        req = req.header("x-meridian-personal", id);
    }
    let res = route
        .clone()
        .oneshot(req.body(Body::from(body.to_string())).unwrap())
        .await
        .unwrap();
    let status = res.status().as_u16();
    let bytes = to_bytes(res.into_body(), 1024 * 1024).await.unwrap();
    let value: Value = serde_json::from_slice(&bytes).unwrap_or_default();
    assert_eq!(status, expected, "{path}: {value}");
    value
}

#[cfg(feature = "videos")]
#[tokio::test]
async fn personal_vod_requires_matching_user_live_item_and_current_source_permission() {
    use sha2::{Digest, Sha256};
    let f = Fixture::new().await;
    let one = f.store.create(Some("phone")).unwrap();
    let two = f.store.create(Some("tv")).unwrap();
    let other = f.store.create(Some("visitor")).unwrap();
    let profile = f.create("甲").await;
    let foreign = f.create("乙").await;
    let a = f.bind(&one, &profile).await;
    let b = f.bind(&two, &profile).await;
    let c = f.bind(&other, &foreign).await;
    let draft = |share: &str| {
        json!({"config":{"name":"测试","kind":"inline","share":share},
        "text": json!({"id":"short","title":"远行","url":"https://example.org/private.mp4?key=secret"}).to_string()})
    };
    let source = vod_http(&f, LOCAL, None, "POST", "sources", draft("all"), 200).await;
    let page = vod_http(
        &f,
        &one.token,
        None,
        "POST",
        "search",
        json!({"sourceId":source["id"],"version":source["version"],"keyword":"远行"}),
        200,
    )
    .await;
    let book = vod_http(
        &f,
        &one.token,
        None,
        "POST",
        "open",
        json!({"items":[{"batch":page["batch"],"index":0}]}),
        200,
    )
    .await;
    let uid = book["uid"].as_str().unwrap();
    let key = hex::encode(Sha256::digest(format!("vod\n{uid}")));
    let mark = json!({"id":book["id"],"action":"index","value":true});
    vod_http(&f, &one.token, Some(&b), "POST", "mark", mark.clone(), 403).await;
    vod_http(&f, &one.token, Some(&a), "POST", "mark", mark, 200).await;
    let no_active = vod_http(&f, &two.token, Some(&b), "GET", "shelf", Value::Null, 200).await;
    assert_eq!(no_active["items"], json!([]));
    let add = json!({"bindingId":a, "changes":[{"kind":"follow","key":key,"base":0,"value":{"media":"vod"}}]});
    f.call(&one.token, "me/push", Some(add), 200).await;
    for (token, binding) in [
        (&one.token, None),
        (&two.token, None),
        (&other.token, Some(c.as_str())),
    ] {
        let view = vod_http(&f, token, binding, "GET", "shelf", Value::Null, 200).await;
        assert_eq!(view["items"], json!([]));
    }
    let authorized = vod_http(&f, &two.token, Some(&b), "GET", "shelf", Value::Null, 200).await;
    assert_eq!(authorized["items"][0]["uid"], uid);
    let reopen = json!({"uid":uid});
    let restored = vod_http(
        &f,
        &two.token,
        Some(&b),
        "POST",
        "revisit",
        reopen.clone(),
        200,
    )
    .await;
    assert_eq!(restored["uid"], uid);
    assert!(!restored.to_string().contains("secret"));
    let pulled = f
        .call(
            &two.token,
            "me/pull",
            Some(json!({"bindingId":b,"after":0})),
            200,
        )
        .await;
    assert!(!pulled.to_string().contains("远行"));
    assert!(!pulled.to_string().contains("example.org"));
    let mut private = draft("private");
    private["version"] = source["version"].clone();
    vod_http(
        &f,
        LOCAL,
        None,
        "PUT",
        &format!("sources/{}", source["id"].as_str().unwrap()),
        private,
        200,
    )
    .await;
    let revoked = vod_http(&f, &two.token, Some(&b), "GET", "shelf", Value::Null, 200).await;
    assert_eq!(revoked["items"], json!([]));
    vod_http(&f, &two.token, Some(&b), "POST", "revisit", reopen, 404).await;
    let delete =
        json!({"bindingId":b,"changes":[{"kind":"follow","key":key,"base":1,"value":null}]});
    f.call(&two.token, "me/push", Some(delete), 200).await;
    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM sync_personal_vod")
        .fetch_one(f.svc.pool())
        .await
        .unwrap();
    assert_eq!(count, 0);
}

struct Fixture {
    dir: TempDir,
    svc: AppService,
    store: Arc<ShareDeviceStore>,
    desk: Router,
    lan: Router,
}

fn router(svc: &AppService, store: Option<Arc<ShareDeviceStore>>) -> Router {
    let local = store.is_none();
    crate::http::build_router(
        svc.clone(),
        Some(LOCAL.to_string()),
        store,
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
    )
}

async fn service(dir: &TempDir, root: &str) -> AppService {
    let mut cfg = CoreConfig::new(dir.path().join(root), dir.path().join("db"));
    cfg.discover_tools = false;
    AppService::new(cfg).await.unwrap()
}

impl Fixture {
    async fn new() -> Self {
        let dir = TempDir::new().unwrap();
        let svc = service(&dir, "root").await;
        let store = ShareDeviceStore::open(&dir.path().join("db"));
        svc.group_sync().attach(&store);
        Self {
            dir,
            desk: router(&svc, None),
            lan: router(&svc, Some(store.clone())),
            svc,
            store,
        }
    }

    async fn call(&self, token: &str, path: &str, body: Option<Value>, status: u16) -> Value {
        let route = if token == LOCAL {
            &self.desk
        } else {
            &self.lan
        };
        request(route, token, self.svc.workspace_id(), path, body, status).await
    }

    async fn manage(&self, q: Value) -> Value {
        self.call(LOCAL, "profiles", Some(q), 200).await
    }

    async fn create(&self, name: &str) -> String {
        let p = self.manage(json!({"action":"create","name":name})).await;
        p["profiles"].as_array().unwrap().last().unwrap()["id"]
            .as_str()
            .unwrap()
            .into()
    }

    async fn bind(&self, d: &ShareDevice, profile: &str) -> String {
        let panel = self
            .manage(json!({"action":"bind","deviceId":d.id,"profileId":profile}))
            .await;
        assert!(!panel.to_string().contains(&d.token));
        self.call(&d.token, "me", None, 200).await["bindingId"]
            .as_str()
            .unwrap()
            .into()
    }
}

async fn request(
    route: &Router,
    token: &str,
    workspace: &str,
    path: &str,
    body: Option<Value>,
    status: u16,
) -> Value {
    let req = Request::builder()
        .method(if body.is_some() { "POST" } else { "GET" })
        .uri(format!("/api/sync/{path}"))
        .header("authorization", format!("Bearer {token}"))
        .header("x-meridian-workspace", workspace)
        .header("content-type", "application/json")
        .body(body.map(|v| Body::from(v.to_string())).unwrap_or_default())
        .unwrap();
    let resp = route.clone().oneshot(req).await.unwrap();
    if status == 200 {
        assert!(resp
            .headers()
            .get("cache-control")
            .unwrap()
            .to_str()
            .unwrap()
            .contains("no-store"));
    }
    let code = resp.status().as_u16();
    let bytes = to_bytes(resp.into_body(), 512 * 1024).await.unwrap();
    let value: Value = serde_json::from_slice(&bytes).unwrap_or_default();
    assert_eq!(code, status, "{path}: {value}");
    value
}

fn change(base: i64, value: Value) -> Value {
    json!({"kind":"playback","key":"a".repeat(64),"base":base,"value":value})
}

fn push(id: &str, base: i64, seconds: Option<i64>) -> Value {
    json!({"bindingId":id,"changes":[change(base,seconds.map(|s|json!({"seconds":s,"duration":80})).unwrap_or_default())]})
}

#[tokio::test]
async fn credential_rotation_between_request_extraction_and_transaction_refuses_write() {
    let f = Fixture::new().await;
    let device = f.store.create(Some("中途撤权")).unwrap();
    let profile = f.create("晴天").await;
    let binding = f.bind(&device, &profile).await;
    let request = Action::Push(serde_json::from_value(push(&binding, 0, Some(21))).unwrap());
    let current = f.store.rotate_token(&device.id).unwrap();
    let stale = store::execute(&f.svc, &device.id, Some(&device.token), &request).await;
    assert!(matches!(stale, Err(Fault::Denied)));
    let me = f.call(&current.token, "me", None, 200).await;
    assert_eq!(me["revision"], 0);
    f.store
        .save_directory_group(None, "只看文件", vec![f.svc.root().display().to_string()])
        .unwrap();
    let group = f.store.directory_groups().unwrap()[0].id.clone();
    f.store
        .set_device_access(
            &current.id,
            DeviceAccess::Directories {
                groups: vec![group],
            },
        )
        .unwrap();
    f.call(&current.token, "me", None, 403).await;
    let restricted = store::execute(&f.svc, &current.id, Some(&current.token), &request).await;
    assert!(matches!(restricted, Err(Fault::Denied)));
    f.store.revoke(&current.id).unwrap();
    let revoked = store::execute(&f.svc, &current.id, Some(&current.token), &request).await;
    assert!(matches!(revoked, Err(Fault::Denied)));
}

#[tokio::test]
async fn only_an_authenticated_bound_device_can_use_its_own_profile() {
    let f = Fixture::new().await;
    let one = f.store.create(Some("phone")).unwrap();
    let two = f.store.create(Some("tv")).unwrap();
    let a = f.create("甲").await;
    let b = f.create("乙").await;
    f.call(&one.token, "me", None, 403).await;
    f.call(LOCAL, "me", None, 403).await;
    request(&f.lan, LOCAL, f.svc.workspace_id(), "me", None, 403).await;
    f.store
        .set_device_access(&one.id, DeviceAccess::Host)
        .unwrap();
    f.call(&one.token, "profiles", None, 403).await;
    f.call(&one.token, "profiles/me", None, 403).await;
    let binding = f.bind(&one, &a).await;
    let other = f.bind(&two, &b).await;
    f.call(
        &one.token,
        "me/push",
        Some(push(&binding, 0, Some(14))),
        200,
    )
    .await;
    let q = json!({"bindingId":binding,"after":0});
    f.call(&two.token, "me/pull", Some(q.clone()), 409).await;
    f.call(
        &two.token,
        "me/pull",
        Some(json!({"bindingId":other,"after":0,"deviceId":one.id,"profileId":a})),
        400,
    )
    .await;
    let empty = f
        .call(
            &two.token,
            "me/pull",
            Some(json!({"bindingId":other,"after":0})),
            200,
        )
        .await;
    assert_eq!(empty["items"], json!([]));
    f.call(&two.token, "me?userId=owner", None, 403).await;
    request(
        &f.lan,
        &one.token,
        "other-root",
        "me/pull",
        Some(q.clone()),
        409,
    )
    .await;
    let panel = f
        .manage(json!({"action":"bind","deviceId":one.id,"profileId":b,"expected":binding}))
        .await;
    assert_eq!(panel["devices"][1]["profileId"], b);
    f.call(
        &one.token,
        "me/push",
        Some(push(&binding, 1, Some(55))),
        409,
    )
    .await;
    f.call(
        LOCAL,
        "profiles",
        Some(json!({"action":"unbind","deviceId":one.id,"expected":binding})),
        409,
    )
    .await;
    let current = f.call(&one.token, "me", None, 200).await;
    assert_ne!(current["bindingId"], binding);
    assert_eq!(current["revision"], 0);
    f.manage(json!({"action":"unbind","deviceId":one.id,"expected":current["bindingId"]}))
        .await;
    f.call(&one.token, "me", None, 403).await;
    let fresh = f.bind(&one, &a).await;
    assert_ne!(fresh, binding);
    f.call(&one.token, "me/pull", Some(q), 409).await;
    f.store.revoke(&one.id).unwrap();
    f.call(&one.token, "me", None, 401).await;
    let result = relay(&f.svc, &f.store, &one.id, json!({"action":"current"}))
        .await
        .unwrap();
    assert_eq!(result, json!({"Err":"Denied"}));
}

#[tokio::test]
async fn compare_and_swap_offline_delete_retry_and_profile_removal() {
    let f = Fixture::new().await;
    let a = f.store.create(Some("a")).unwrap();
    let b = f.store.create(Some("b")).unwrap();
    let profile = f.create("春晓").await;
    let id1 = f.bind(&a, &profile).await;
    let id2 = f.bind(&b, &profile).await;
    let initial = push(&id1, 0, Some(12));
    let written = f
        .call(&a.token, "me/push", Some(initial.clone()), 200)
        .await;
    assert_eq!(
        f.call(&a.token, "me/push", Some(initial), 200).await,
        written
    );
    let via = relay(
        &f.svc,
        &f.store,
        &b.id,
        json!({"action":"pull","request":{"bindingId":id2,"after":0}}),
    )
    .await
    .unwrap();
    assert_eq!(via["Ok"]["items"][0]["value"]["seconds"], 12);
    let (left, right) = tokio::join!(
        f.call(&a.token, "me/push", Some(push(&id1, 1, Some(20))), 200),
        f.call(&b.token, "me/push", Some(push(&id2, 1, Some(30))), 200),
    );
    assert_ne!(
        left["applied"].as_array().unwrap().is_empty(),
        right["applied"].as_array().unwrap().is_empty()
    );
    let deleted = f
        .call(&a.token, "me/push", Some(push(&id1, 2, None)), 200)
        .await;
    assert_eq!(deleted["applied"][0]["revision"], 3);
    for base in 0..=2 {
        let stale = f
            .call(&b.token, "me/push", Some(push(&id2, base, Some(44))), 200)
            .await;
        assert!(stale["conflicts"][0]["value"].is_null());
        assert_eq!(stale["conflicts"][0]["revision"], 3);
    }
    let current = f
        .call(
            &b.token,
            "me/pull",
            Some(json!({"bindingId":id2,"after":0})),
            200,
        )
        .await;
    assert_eq!(current["items"], deleted["applied"]);
    assert_eq!(current["cursor"], 3);
    f.manage(json!({"action":"bind","deviceId":DESKTOP,"profileId":profile}))
        .await;
    let desktop = f.call(LOCAL, "profiles/me", None, 200).await;
    assert_eq!(desktop["profileId"], profile);
    assert_eq!(desktop["revision"], 3);
    let remove = |revision| json!({"action":"remove","profileId":profile,"expectedName":"春晓","revision":revision});
    f.call(LOCAL, "profiles", Some(remove(2)), 409).await;
    f.manage(remove(3)).await;
    f.call(&a.token, "me", None, 403).await;
    f.call(LOCAL, "profiles/me", None, 403).await;
    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM sync_personal_items")
        .fetch_one(f.svc.pool())
        .await
        .unwrap();
    assert_eq!(count, 0);
}

#[tokio::test]
async fn root_isolation_and_strict_payloads() {
    let f = Fixture::new().await;
    let a = f.store.create(Some("a")).unwrap();
    let profile = f.create("春风").await;
    let binding = f.bind(&a, &profile).await;
    let second = service(&f.dir, "second").await;
    assert!(matches!(
        store::execute(&second, &a.id, Some(&a.token), &Action::Current).await,
        Err(Fault::Denied)
    ));
    let panel = store::manage(&second, &f.store, None).await.unwrap();
    assert_eq!(panel["profiles"], json!([]));
    let bad = [
        (
            "playback",
            json!({"seconds":4,"duration":40,"path":"C:/private"}),
        ),
        ("reading", json!({"section":3,"sections":3,"fraction":0.1})),
        (
            "bookmark",
            json!({"section":0,"sections":1,"fraction":0.2,"book":"a".repeat(64),"label":"private"}),
        ),
        (
            "preference",
            json!({"theme":"https://private","key":"secret"}),
        ),
        ("favorite", json!({"media":"book","url":"file:///a"})),
        ("path", Value::Null),
    ];
    for (kind, value) in bad {
        let mut req = push(&binding, 0, Some(12));
        req["changes"]
            .as_array_mut()
            .unwrap()
            .push(json!({"kind":kind,"key":"b".repeat(64),"base":0,"value":value}));
        let v = f.call(&a.token, "me/push", Some(req), 400).await;
        assert!(!v.to_string().contains("private"));
    }
    assert_eq!(f.call(&a.token, "me", None, 200).await["revision"], 0);
    let forged = relay(
        &f.svc,
        &f.store,
        &a.id,
        json!({"action":"push","request":{"deviceId":"x","changes":[]}}),
    )
    .await
    .unwrap();
    assert_eq!(forged, json!({"Err":"Invalid"}));
    for chunk in [0, 100, 200] {
        let changes: Vec<_> = (chunk..chunk + 100)
            .map(|i| {
                json!({
                    "kind":"history","key":format!("{i:064x}"),"base":0,"value":{"media":"video"}
                })
            })
            .collect();
        f.call(
            &a.token,
            "me/push",
            Some(json!({"bindingId":binding,"changes":changes})),
            200,
        )
        .await;
    }
    let first = f
        .call(
            &a.token,
            "me/pull",
            Some(json!({"bindingId":binding,"after":0})),
            200,
        )
        .await;
    assert_eq!(first["more"], true);
    assert_eq!(first["cursor"], 200);
    let last = f
        .call(
            &a.token,
            "me/pull",
            Some(json!({"bindingId":binding,"after":200})),
            200,
        )
        .await;
    assert_eq!(last["items"].as_array().unwrap().len(), 100);
    assert_eq!(last["more"], false);
    assert_eq!(last["cursor"], 300);
}
