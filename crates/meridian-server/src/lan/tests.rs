use super::*;
use crate::{spawn_server, ServerHandle, ServerOptions};
use meridian_core::{models::AccessScope, platform::share::DevicePermissions, CoreConfig};
use reqwest::Client;
use serde_json::Value;
use tempfile::TempDir;

struct Host {
    server: ServerHandle,
    client: Client,
    _data: TempDir,
}

impl Host {
    async fn start() -> Self {
        let data = TempDir::new().unwrap();
        let db = data.path().join("db");
        let mut config = CoreConfig::new(data.path().join("files"), &db);
        config.discover_tools = false;
        let service = AppService::new(config).await.unwrap();
        let mut options = ServerOptions::embedded("");
        options.share_devices = Some(ShareDeviceStore::open(&db));
        options.access_mode = Some(AccessScope::Remote);
        Self {
            server: spawn_server(service, options).await.unwrap(),
            client: Client::builder().no_proxy().build().unwrap(),
            _data: data,
        }
    }

    fn lan(&self) -> &LanAccess {
        self.server.lan.as_ref().unwrap()
    }

    fn url(&self, path: &str) -> String {
        format!("{}/api/{path}", self.server.base_url)
    }

    async fn post(&self, path: &str, body: Value) -> reqwest::Response {
        self.client
            .post(self.url(path))
            .json(&body)
            .send()
            .await
            .unwrap()
    }

    async fn request(&self) -> Value {
        let response = self
            .post("pair/request", json!({"name":" 客厅电视 "}))
            .await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()["cache-control"], "no-store");
        response.json().await.unwrap()
    }

    async fn poll(&self, secret: &Value) -> reqwest::Response {
        self.post("pair/poll", json!({"secret":secret})).await
    }
}

#[tokio::test]
async fn applicants_cannot_select_their_own_host_or_directory_roles() {
    let host = Host::start().await;
    let lan = host.lan();
    let ticket = host
        .post(
            "pair/request",
            json!({
                "name": "TV", "access": {"mode":"host"}, "permissions":{"write":true},
            }),
        )
        .await
        .json::<Value>()
        .await
        .unwrap();
    let id = &lan.pending_pair_requests()[0].id;
    let readonly = lan.approve_pair_request(id).unwrap();
    assert_eq!(readonly.access, DeviceAccess::Shared);
    assert_eq!(readonly.permissions, DevicePermissions::default());
    assert_eq!(host.poll(&ticket["secret"]).await.status(), StatusCode::OK);
    let path = host._data.path().join("files");
    lan.devices
        .save_directory_group(None, "TV", vec![path.display().to_string()])
        .unwrap();
    let group = lan.devices.directory_groups().unwrap().remove(0);
    let ticket = host.request().await;
    let id = &lan.pending_pair_requests()[0].id;
    let restricted = DeviceAccess::Directories {
        groups: vec![group.id],
    };
    assert!(lan
        .approve_pair_with_policy(
            id,
            DevicePermissions::default(),
            Some("peer"),
            restricted.clone()
        )
        .is_err());
    assert!(lan
        .approve_pair_with_policy(
            id,
            DevicePermissions::default(),
            None,
            DeviceAccess::Directories { groups: vec![] }
        )
        .is_err());
    assert_eq!(
        host.poll(&ticket["secret"]).await.status(),
        StatusCode::ACCEPTED
    );
    let device = lan
        .approve_pair_with_policy(id, DevicePermissions::default(), None, restricted.clone())
        .unwrap();
    assert_eq!(device.access, restricted);
    let token = host
        .poll(&ticket["secret"])
        .await
        .json::<Value>()
        .await
        .unwrap()["token"]
        .clone();
    let sys = host
        .client
        .get(host.url("system"))
        .bearer_auth(token.as_str().unwrap())
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(sys["directoryOnly"], true);
    assert_eq!(sys["localAccess"], false);
    assert_eq!(sys["remoteRoots"].as_array().unwrap().len(), 1);
    host.server.shutdown().await;
}

#[tokio::test]
async fn only_the_host_stream_signals_new_pair_requests() {
    async fn through_marker(mut stream: reqwest::Response) -> String {
        assert_eq!(stream.status(), StatusCode::OK);
        tokio::time::timeout(Duration::from_secs(5), async {
            let mut bytes = Vec::new();
            loop {
                bytes.extend_from_slice(&stream.chunk().await.unwrap().unwrap());
                let text = String::from_utf8_lossy(&bytes);
                if text.contains("test-end") {
                    return text.into_owned();
                }
            }
        })
        .await
        .unwrap()
    }

    let host = Host::start().await;
    let lan = host.lan();
    let viewer = lan.devices.create(Some("Existing")).unwrap();
    let desktop = spawn_server(lan.service.clone(), ServerOptions::embedded("desktop-test"))
        .await
        .unwrap();
    let local = host
        .client
        .get(format!("{}/api/events", desktop.base_url))
        .bearer_auth("desktop-test")
        .send()
        .await
        .unwrap();
    let remote = host
        .client
        .get(host.url("events"))
        .bearer_auth(&viewer.token)
        .send()
        .await
        .unwrap();
    let ticket = host.request().await;
    lan.service.publish("test-end");
    let local = through_marker(local).await;
    assert!(local.contains("pair-request"));
    assert!(!local.contains(ticket["secret"].as_str().unwrap()));
    assert!(!local.contains("客厅电视"));
    assert!(!through_marker(remote).await.contains("pair-request"));
    desktop.shutdown().await;
    host.server.shutdown().await;
}

#[tokio::test]
async fn desktop_decides_permissions_and_membership_before_one_time_delivery() {
    let host = Host::start().await;
    let lan = host.lan();
    let db = &lan.devices;
    let other = db.create(Some("另一台电视")).unwrap();
    let group = db
        .save_group(None, "家人", "主机", vec![other.id.clone()])
        .unwrap();
    let private = db.save_group(None, "私有", "主机", vec![]).unwrap();
    let mut events = lan.service.subscribe();
    let ticket = host
        .post(
            "pair/request",
            json!({
                "name": "平板", "groupId":private, "permissions":{"delete":true,"write":true}
            }),
        )
        .await
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(events.try_recv().unwrap().kind, "pair-request");
    let request = lan.pending_pair_requests().remove(0);
    let permissions = DevicePermissions {
        downloads: true,
        ..Default::default()
    };
    assert!(lan
        .approve_pair_with_access(&request.id, permissions, Some("removed"))
        .is_err());
    assert!(lan
        .approve_pair_with_access(
            &request.id,
            DevicePermissions {
                delete: true,
                ..Default::default()
            },
            None
        )
        .is_err());
    assert_eq!(db.list().len(), 1);
    assert_eq!(
        host.poll(&ticket["secret"]).await.status(),
        StatusCode::ACCEPTED
    );
    let device = lan
        .approve_pair_with_access(&request.id, permissions, Some(&group))
        .unwrap();
    let result = host
        .poll(&ticket["secret"])
        .await
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(result["token"], device.token);
    assert_eq!(
        host.poll(&ticket["secret"]).await.status(),
        StatusCode::GONE
    );
    let restored = ShareDeviceStore::open(&host._data.path().join("db"));
    assert_eq!(
        restored
            .validate_and_touch_device(&device.token)
            .unwrap()
            .permissions,
        permissions
    );
    let groups = restored.group_panel(Some(&device.id)).unwrap().groups;
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0].id, group);
    assert_eq!(
        restored.group_panel(Some(&other.id)).unwrap().groups.len(),
        1
    );
    host.server.shutdown().await;
}

#[tokio::test]
async fn only_desktop_approval_creates_a_new_read_only_device_and_one_delivery() {
    let host = Host::start().await;
    let lan = host.lan();
    let existing = lan.devices.create(Some("客厅电视")).unwrap();
    lan.devices
        .set_permissions(&existing.id, DevicePermissions::legacy())
        .unwrap();
    let qr = lan.pairing_code(&existing.id).unwrap();
    let ticket = host.request().await;
    let code = ticket["code"].as_str().unwrap();
    assert!(code.len() == 6 && code.bytes().all(|b| b.is_ascii_digit()));
    let secret = &ticket["secret"];
    assert_eq!(secret.as_str().unwrap().len(), 64);
    assert_eq!(ticket["expiresIn"], 300);
    assert_eq!(ticket.as_object().unwrap().len(), 3);
    let pending = lan.pending_pair_requests();
    let request = &pending[0];
    assert_eq!(request.name, "客厅电视");
    assert_eq!(request.code, code);
    assert!((1..=300).contains(&request.expires_in));
    assert_eq!(
        serde_json::to_value(request).unwrap(),
        json!({
            "id":request.id, "name":request.name, "address":"127.0.0.1",
            "code":code, "expiresIn":request.expires_in
        })
    );
    assert!(lan.approve_pair_request(code).is_err());
    assert!(lan.approve_pair_request(secret.as_str().unwrap()).is_err());
    assert!(!host
        .post("pair/approve", json!({"id":request.id}))
        .await
        .status()
        .is_success());
    for invalid in [json!(code), json!(request.id), secret.clone()] {
        assert_eq!(
            host.post("pair", json!({"code":invalid})).await.status(),
            StatusCode::GONE
        );
        let res = host
            .client
            .get(host.url("system"))
            .bearer_auth(invalid.as_str().unwrap())
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
    }
    assert_eq!(host.poll(&json!(code)).await.status(), StatusCode::GONE);
    assert_eq!(
        host.poll(&json!(request.id)).await.status(),
        StatusCode::GONE
    );
    let response = host.poll(secret).await;
    assert_eq!(response.status(), StatusCode::ACCEPTED);
    assert_eq!(
        response.json::<Value>().await.unwrap(),
        json!({"status":"pending"})
    );
    assert_eq!(lan.devices.list().len(), 1);

    let device = lan.approve_pair_request(&request.id).unwrap();
    assert!(lan.approve_pair_request(&request.id).is_err());
    assert!(lan.reject_pair_request(&request.id).is_err());
    assert!(lan.pending_pair_requests().is_empty());
    assert_ne!(device.id, existing.id);
    assert_eq!(device.name, request.name);
    assert_eq!(device.permissions, DevicePermissions::default());
    assert_eq!(lan.devices.list().len(), 2);
    let (a, b) = tokio::join!(host.poll(secret), host.poll(secret));
    let (ok, gone) = if a.status().is_success() {
        (a, b)
    } else {
        (b, a)
    };
    assert_eq!(ok.status(), StatusCode::OK);
    assert_eq!(gone.status(), StatusCode::GONE);
    assert_eq!(ok.headers()["cache-control"], "no-store");
    assert_eq!(
        ok.json::<Value>().await.unwrap(),
        json!({"token":device.token})
    );
    let read = host
        .client
        .get(host.url("files"))
        .bearer_auth(&device.token)
        .send()
        .await
        .unwrap();
    assert_eq!(read.status(), StatusCode::OK);
    let write = host
        .client
        .post(host.url("files/upload?name=no.txt"))
        .bearer_auth(&device.token)
        .body("no")
        .send()
        .await
        .unwrap();
    assert_eq!(write.status(), StatusCode::FORBIDDEN);
    let group = lan
        .devices
        .save_group(None, "家庭", "本机", vec![device.id.clone()])
        .unwrap();
    assert_eq!(
        lan.devices.group_panel(Some(&device.id)).unwrap().groups[0].id,
        group
    );
    let original = host.post("pair", json!({"code":qr})).await;
    assert_eq!(
        original.json::<Value>().await.unwrap()["token"],
        existing.token
    );
    host.server.shutdown().await;
}

#[tokio::test]
async fn rejection_timeout_rotation_and_revocation_invalidate_tickets() {
    let host = Host::start().await;
    let lan = host.lan();
    let first = host.request().await;
    let second = host.request().await;
    assert_ne!(first["code"], second["code"]);
    assert_ne!(first["secret"], second["secret"]);
    let pending = lan.pending_pair_requests();
    lan.reject_pair_request(&pending[0].id).unwrap();
    assert!(lan.approve_pair_request(&pending[0].id).is_err());
    assert_eq!(host.poll(&first["secret"]).await.status(), StatusCode::GONE);
    lan.codes().requests[0].expires = Instant::now();
    assert!(lan.approve_pair_request(&pending[1].id).is_err());
    assert_eq!(
        host.poll(&second["secret"]).await.status(),
        StatusCode::GONE
    );
    assert!(lan.devices.list().is_empty());

    for action in ["expire", "rotate", "revoke"] {
        let ticket = host.request().await;
        let device = lan
            .approve_pair_request(&lan.pending_pair_requests()[0].id)
            .unwrap();
        match action {
            "expire" => lan.codes().requests[0].expires = Instant::now(),
            "rotate" => {
                lan.devices.rotate_token(&device.id).unwrap();
            }
            _ => lan.devices.revoke(&device.id).unwrap(),
        }
        assert_eq!(
            host.poll(&ticket["secret"]).await.status(),
            StatusCode::GONE
        );
    }
    host.server.shutdown().await;
}

#[tokio::test]
async fn rate_limits_are_separate_and_expire_without_discarding_the_request() {
    let host = Host::start().await;
    let lan = host.lan();
    for name in ["  ", "TV\n123456", "TV\u{202e}123456"] {
        assert_eq!(
            host.post("pair/request", json!({"name":name}))
                .await
                .status(),
            StatusCode::BAD_REQUEST
        );
    }
    let ticket = host.request().await;
    let _ = host.request().await;
    let limited = host.post("pair/request", json!({"name":"TV"})).await;
    assert_eq!(limited.status(), StatusCode::TOO_MANY_REQUESTS);
    // Exercise the last poll in a window without issuing a flood of HTTP calls.
    lan.codes().limits.values_mut().next().unwrap().polls_left = 1;
    assert_eq!(
        host.poll(&ticket["secret"]).await.status(),
        StatusCode::ACCEPTED
    );
    assert_eq!(
        host.poll(&ticket["secret"]).await.status(),
        StatusCode::TOO_MANY_REQUESTS
    );
    lan.codes().limits.values_mut().next().unwrap().expires = Instant::now();
    assert_eq!(
        host.poll(&ticket["secret"]).await.status(),
        StatusCode::ACCEPTED
    );
    assert_eq!(lan.pending_pair_requests().len(), 2);
    host.server.shutdown().await;
}

#[tokio::test]
async fn requests_belong_only_to_a_live_lan_listener() {
    let host = Host::start().await;
    let lan = host.lan().clone();
    let local = spawn_server(lan.service.clone(), ServerOptions::embedded("local"))
        .await
        .unwrap();
    for route in ["request", "poll"] {
        let response = host
            .client
            .post(format!("{}/api/pair/{route}", local.base_url))
            .json(&json!({"name":"TV","secret":"x"}))
            .send()
            .await
            .unwrap();
        assert!(!response.status().is_success());
    }
    local.shutdown().await;
    let _ = host.request().await;
    let ticket = host.request().await;
    let requests = lan.pending_pair_requests();
    lan.approve_pair_request(&requests[1].id).unwrap();
    host.server.abort().await;
    assert!(lan.pending_pair_requests().is_empty());
    assert!(lan.approve_pair_request(&requests[0].id).is_err());
    let peer = ConnectInfo("127.0.0.1:2000".parse().unwrap());
    let poll = PollPair {
        secret: ticket["secret"].as_str().unwrap().to_owned(),
    };
    assert_eq!(
        poll_pair(State(lan.clone()), peer, Json(poll))
            .await
            .unwrap_err(),
        StatusCode::GONE
    );
    let request = RequestPair { name: "TV".into() };
    assert_eq!(
        request_pair(State(lan), peer, Json(request))
            .await
            .unwrap_err(),
        StatusCode::GONE
    );
}
