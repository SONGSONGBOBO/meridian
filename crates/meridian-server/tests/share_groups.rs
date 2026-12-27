use meridian_core::{
    models::AccessScope,
    platform::share::{groups::lan_origin, DevicePermissions, ShareDeviceStore},
    AppService, CoreConfig,
};
use meridian_server::{groups, spawn_server, ServerHandle, ServerOptions};
use reqwest::{Client, StatusCode};
use serde_json::{json, Value};
use std::sync::Arc;
use tempfile::TempDir;

struct Node {
    data: TempDir,
    db: Arc<ShareDeviceStore>,
    server: ServerHandle,
}
impl Node {
    async fn start(name: &str) -> Self {
        let data = TempDir::new().unwrap();
        let root = data.path().join("files");
        let mut config = CoreConfig::new(&root, data.path().join("db"));
        config.discover_tools = false;
        let service = AppService::new(config).await.unwrap();
        std::fs::write(root.join("identity.txt"), name).unwrap();
        let db = ShareDeviceStore::open(&data.path().join("db"));
        let mut options = ServerOptions::embedded("");
        options.token = None;
        options.share_devices = Some(db.clone());
        options.access_mode = Some(AccessScope::Remote);
        let server = spawn_server(service, options).await.unwrap();
        Self { data, db, server }
    }
    fn url(&self, path: &str) -> String {
        format!("{}/api/{path}", self.server.base_url)
    }
    async fn read(&self, token: &str, path: &str) -> reqwest::Response {
        Client::new()
            .get(self.url(path))
            .bearer_auth(token)
            .send()
            .await
            .unwrap()
    }
    async fn add(&self, group: &str, other: &Node, name: &str) -> String {
        let invite = self.db.invite_server(group, &self.server.base_url).unwrap();
        groups::join(&other.db, &invite.code, name, &other.server.base_url)
            .await
            .unwrap();
        assert!(
            groups::join(&other.db, &invite.code, "other", &other.server.base_url)
                .await
                .is_err()
        );
        other.db.group_panel(None).unwrap().joined[0].id.clone()
    }
    async fn launch(&self, token: &str, peer: &str) -> reqwest::Response {
        Client::new()
            .post(self.url("share-groups/launch"))
            .bearer_auth(token)
            .json(&json!({"peer":peer}))
            .send()
            .await
            .unwrap()
    }
}

#[tokio::test]
async fn three_nodes_scope_grants_permissions_and_revocation() {
    let a = Node::start("host").await;
    let b = Node::start("archive").await;
    let c = Node::start("backup").await;
    let member = a.db.create(Some("phone")).unwrap();
    let other = a.db.create(Some("not in group")).unwrap();
    let group =
        a.db.save_group(None, "家庭", "主机", vec![member.id.clone()])
            .unwrap();
    let peer = a.add(&group, &b, "资料").await;
    let second = a.add(&group, &c, "备份").await;
    let panel: Value = a
        .read(&member.token, "share-groups")
        .await
        .json()
        .await
        .unwrap();
    assert_eq!(panel["groups"][0]["servers"].as_array().unwrap().len(), 2);
    assert_eq!(panel["groups"][0]["members"], json!([]));
    assert!(!panel.to_string().contains(&member.token));
    assert!(!panel.to_string().contains(&b.db.link(&peer).unwrap().key));
    let blank: Value = a
        .read(&other.token, "share-groups")
        .await
        .json()
        .await
        .unwrap();
    assert_eq!(blank["groups"], json!([]));
    assert_eq!(
        a.launch(&other.token, &peer).await.status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        b.read(&member.token, "system").await.status(),
        StatusCode::UNAUTHORIZED
    );
    let lease: Value = a.launch(&member.token, &peer).await.json().await.unwrap();
    let token = lease["token"].as_str().unwrap();
    assert_ne!(token, member.token);
    assert_eq!(lease["origin"], b.server.base_url);
    assert_eq!(
        c.read(token, "system").await.status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        a.read(token, "system").await.status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(b.read(token, "files").await.status(), StatusCode::OK);
    let media = Client::new()
        .get(b.url("files/raw"))
        .query(&[("path", "identity.txt"), ("token", token)])
        .header("range", "bytes=0-2")
        .send()
        .await
        .unwrap();
    assert_eq!(media.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(media.text().await.unwrap(), "arc");
    assert_eq!(
        Client::new()
            .get(b.url("system"))
            .query(&[("token", token)])
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        Client::new()
            .post(b.url("files/upload?name=no.txt"))
            .bearer_auth(token)
            .body("deny")
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        b.launch(token, &second).await.status(),
        StatusCode::FORBIDDEN
    );
    let via: Value = b.read(token, "share-groups").await.json().await.unwrap();
    assert_eq!(via["active"], peer);
    assert_eq!(via["home"], a.server.base_url);
    let sys: Value = b.read(token, "system").await.json().await.unwrap();
    assert_eq!(sys["localAccess"], false);
    assert_eq!(sys["permissions"]["write"], false);
    let full = DevicePermissions {
        write: true,
        delete: true,
        clipboard: true,
        downloads: true,
    };
    a.db.set_permissions(&member.id, full).unwrap();
    let check = || async { b.read(token, "system").await.json::<Value>().await.unwrap() };
    assert_eq!(check().await["permissions"]["write"], false);
    b.db.configure_link(
        &peer,
        Some(DevicePermissions {
            write: true,
            ..Default::default()
        }),
    )
    .unwrap();
    let permissions = &check().await["permissions"];
    assert_eq!(permissions["write"], true);
    assert_eq!(permissions["delete"], false);
    assert_eq!(permissions["clipboard"], false);
    assert_eq!(
        b.read(token, "clipboard").await.status(),
        if cfg!(feature = "clipboard") {
            StatusCode::FORBIDDEN
        } else {
            StatusCode::NOT_FOUND
        }
    );
    assert_eq!(a.db.group_panel(None).unwrap().groups[0].members.len(), 1);
    let reopen = ShareDeviceStore::open(&a.data.path().join("db"));
    assert_eq!(reopen.group_panel(None).unwrap().groups[0].servers.len(), 2);
    let peer_reopen = ShareDeviceStore::open(&b.data.path().join("db"));
    assert!(peer_reopen.link(&peer).unwrap().limits.write);
    a.db.save_group(Some(group.clone()), "家庭", "主机", vec![])
        .unwrap();
    assert_eq!(
        b.read(token, "system").await.status(),
        StatusCode::UNAUTHORIZED
    );
    a.db.save_group(Some(group.clone()), "家庭", "主机", vec![member.id.clone()])
        .unwrap();
    assert_eq!(
        b.read(token, "system").await.status(),
        StatusCode::UNAUTHORIZED
    );
    let new = a.db.launch_server(&member.id, &peer).unwrap();
    a.db.rotate_token(&member.id).unwrap();
    assert_eq!(
        b.read(&new.token, "system").await.status(),
        StatusCode::UNAUTHORIZED
    );
    let new = a.db.launch_server(&member.id, &second).unwrap();
    assert_eq!(c.read(&new.token, "system").await.status(), StatusCode::OK);
    assert!(groups::leave(&c.db, &second).await.unwrap());
    assert_eq!(
        c.read(&new.token, "system").await.status(),
        StatusCode::UNAUTHORIZED
    );
    assert!(a.db.launch_server(&member.id, &second).is_err());
    let last = a.db.launch_server(&member.id, &peer).unwrap();
    a.db.remove_group(&group).unwrap();
    assert_eq!(
        b.read(&last.token, "system").await.status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        a.read(&other.token, "system").await.status(),
        StatusCode::OK
    );
}

#[test]
fn only_explicit_lan_endpoints() {
    for host in [
        "http://example.com",
        "http://8.8.8.8",
        "http://192.168.1.1/evil",
        "http://user:pass@192.168.0.2:9001",
        "http://169.254.169.254",
        "http://192.168.1.1:0",
    ] {
        assert!(lan_origin(host).is_err());
    }
    assert_eq!(
        lan_origin("http://192.168.0.2:9001/").unwrap(),
        "http://192.168.0.2:9001"
    );
}

#[tokio::test]
async fn membership_is_per_group_and_fails_closed_without_the_host() {
    let hub = Node::start("owner").await;
    let archive = Node::start("archive").await;
    let guest = hub.db.create(Some("guest")).unwrap();
    let family = hub.db.save_group(None, "family", "desk", vec![]).unwrap();
    let work = hub
        .db
        .save_group(None, "work", "desk", vec![guest.id.clone()])
        .unwrap();
    let first = hub.db.invite_server(&family, &hub.server.base_url).unwrap();
    let second = hub.db.invite_server(&family, &hub.server.base_url).unwrap();
    assert!(
        groups::join(&archive.db, &first.code, "one", &archive.server.base_url)
            .await
            .is_err()
    );
    groups::join(&archive.db, &second.code, "one", &archive.server.base_url)
        .await
        .unwrap();
    let id = archive.db.group_panel(None).unwrap().joined[0].id.clone();
    let panel = hub.db.group_panel(Some(&guest.id)).unwrap();
    assert_eq!(panel.groups.len(), 1);
    assert_eq!(panel.groups[0].id, work);
    assert!(hub.db.launch_server(&guest.id, &id).is_err());
    hub.db
        .save_group(
            Some(family.clone()),
            "family",
            "desk",
            vec![guest.id.clone()],
        )
        .unwrap();
    let grant = hub.db.launch_server(&guest.id, &id).unwrap();
    assert_eq!(
        archive.read(&grant.token, "system").await.status(),
        StatusCode::OK
    );
    hub.db.revoke(&guest.id).unwrap();
    assert_eq!(
        archive.read(&grant.token, "system").await.status(),
        StatusCode::UNAUTHORIZED
    );
    let other = hub.db.create(Some("new")).unwrap();
    hub.db
        .save_group(Some(family), "family", "desk", vec![other.id.clone()])
        .unwrap();
    let other_grant = hub.db.launch_server(&other.id, &id).unwrap();
    hub.server.shutdown().await;
    assert_eq!(
        archive.read(&other_grant.token, "system").await.status(),
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn lan_links_are_single_file_and_pairing_is_one_time() {
    let host = Node::start("sample").await;
    let lan = host.server.lan.as_ref().unwrap();
    let device = host.db.create(Some("iPhone")).unwrap();
    let pair = lan.pairing_code(&device.id).unwrap();
    let client = Client::new();
    let redeem = |code: &str| {
        client
            .post(host.url("pair"))
            .json(&json!({"code":code}))
            .send()
    };
    let token: Value = redeem(&pair).await.unwrap().json().await.unwrap();
    assert_eq!(token["token"], device.token);
    assert_eq!(redeem(&pair).await.unwrap().status(), StatusCode::GONE);
    let sys: Value = host
        .read(&device.token, "system")
        .await
        .json()
        .await
        .unwrap();
    let workspace = sys["workspaceId"].as_str().unwrap();
    let pair = lan.pairing_code(&device.id).unwrap();
    host.db.rotate_token(&device.id).unwrap();
    assert_eq!(redeem(&pair).await.unwrap().status(), StatusCode::GONE);

    assert!(lan.share("old", "identity.txt").await.is_err());
    let outside = host.data.path().join("elsewhere.txt");
    std::fs::write(&outside, b"other").unwrap();
    assert!(lan
        .share(workspace, outside.to_str().unwrap())
        .await
        .is_err());
    let code = lan.share(workspace, "identity.txt").await.unwrap();
    let url = format!("{}/s/{code}", host.server.base_url);
    let part = client
        .get(&url)
        .header("Range", "bytes=2-4")
        .send()
        .await
        .unwrap();
    assert_eq!(part.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(part.text().await.unwrap(), "mpl");
    assert_eq!(
        host.read(&code, "system").await.status(),
        StatusCode::UNAUTHORIZED
    );
    lan.revoke(&code);
    assert_eq!(
        client.get(&url).send().await.unwrap().status(),
        StatusCode::NOT_FOUND
    );
    let code = lan.share(workspace, "identity.txt").await.unwrap();
    std::fs::write(host.data.path().join("files/identity.txt"), "changed").unwrap();
    assert_eq!(
        client
            .get(format!("{}/s/{code}", host.server.base_url))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    host.server.abort().await;
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn image_thumbnails_decode_and_cache_each_size_under_remote_scope() {
    let host = Node::start("test").await;
    let device = host.db.create(Some("iPhone")).unwrap();
    let dest = host.data.path().join("files/photo.png");
    std::fs::copy(
        concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../apps/desktop/app-icon.png"
        ),
        &dest,
    )
    .unwrap();
    for size in [192, 480, 1600] {
        let path = format!("files/thumb?path=photo.png&size={size}");
        let (a, b) = tokio::join!(
            host.read(&device.token, &path),
            host.read(&device.token, &path)
        );
        assert_eq!(a.status(), StatusCode::OK);
        assert_eq!(a.headers()["content-type"], "image/jpeg");
        let bytes = a.bytes().await.unwrap();
        assert!(bytes.starts_with(&[0xff, 0xd8, 0xff]));
        assert_eq!(bytes, b.bytes().await.unwrap());
    }
    assert_eq!(
        std::fs::read_dir(host.data.path().join("db/thumb-cache"))
            .unwrap()
            .count(),
        3
    );
    std::fs::write(dest, "no longer an image").unwrap();
    assert_eq!(
        host.read(&device.token, "files/thumb?path=photo.png&size=192")
            .await
            .status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        host.read(&device.token, "files/thumb?path=/outside.png")
            .await
            .status(),
        StatusCode::FORBIDDEN
    );
    host.server.abort().await;
}
