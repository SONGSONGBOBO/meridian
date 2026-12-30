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
            "id":request.id, "name":request.name, "code":code, "expiresIn":request.expires_in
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
