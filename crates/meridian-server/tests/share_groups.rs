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
