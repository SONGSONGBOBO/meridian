use meridian_core::{
    models::AccessScope,
    platform::share::{groups::lan_origin, DeviceAccess, DevicePermissions, ShareDeviceStore},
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
    #[cfg(feature = "library")]
    service: AppService,
}
impl Node {
    async fn start(name: &str) -> Self {
        let data = TempDir::new().unwrap();
        let root = data.path().join("files");
        let mut config = CoreConfig::new(&root, data.path().join("db"));
        config.discover_tools = false;
        let service = AppService::new(config).await.unwrap();
        #[cfg(feature = "library")]
        let scan_service = service.clone();
        std::fs::write(root.join("identity.txt"), name).unwrap();
        let db = ShareDeviceStore::open(&data.path().join("db"));
        let mut options = ServerOptions::embedded("");
        options.token = None;
        options.share_devices = Some(db.clone());
        options.access_mode = Some(AccessScope::Remote);
        let server = spawn_server(service, options).await.unwrap();
        Self {
            data,
            db,
            server,
            #[cfg(feature = "library")]
            service: scan_service,
        }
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
async fn host_access_requires_a_direct_authorization_and_does_not_transfer() {
    let node = Node::start("home").await;
    let other = Node::start("peer").await;
    let phone = node.db.create(Some("phone")).unwrap();
    let target = node.data.path().join("outside.txt");
    std::fs::write(&target, "outside").unwrap();
    let client = Client::builder().no_proxy().build().unwrap();
    let get = || {
        client
            .get(node.url("files/raw"))
            .query(&[("path", target.to_str().unwrap())])
            .bearer_auth(&phone.token)
            .send()
    };
    assert!(!get().await.unwrap().status().is_success());
    node.db
        .set_device_access(&phone.id, DeviceAccess::Host)
        .unwrap();
    assert_eq!(get().await.unwrap().text().await.unwrap(), "outside");
    let sys: Value = node
        .read(&phone.token, "system")
        .await
        .json()
        .await
        .unwrap();
    assert_eq!(sys["localAccess"], true);
    for key in ["write", "delete", "downloads", "clipboard"] {
        assert_eq!(sys["permissions"][key], true);
    }
    let group = node
        .db
        .save_group(None, "g", "local", vec![phone.id.clone()])
        .unwrap();
    let peer = node.add(&group, &other, "peer").await;
    let grant: Value = node.launch(&phone.token, &peer).await.json().await.unwrap();
    let token = grant["token"].as_str().unwrap();
    let remote: Value = other.read(token, "system").await.json().await.unwrap();
    assert_eq!(remote["localAccess"], false);
    assert_eq!(remote["permissions"]["write"], false);
    node.db
        .save_directory_group(
            None,
            "one",
            vec![node.data.path().join("files").display().to_string()],
        )
        .unwrap();
    let id = node.db.directory_groups().unwrap()[0].id.clone();
    node.db
        .set_device_access(&phone.id, DeviceAccess::Directories { groups: vec![id] })
        .unwrap();
    assert!(!node.launch(&phone.token, &peer).await.status().is_success());
    assert!(!other.read(token, "system").await.status().is_success());
    node.db
        .set_device_access(&phone.id, DeviceAccess::Shared)
        .unwrap();
    assert!(!get().await.unwrap().status().is_success());
    let normal: Value = node
        .read(&phone.token, "system")
        .await
        .json()
        .await
        .unwrap();
    assert_eq!(normal["localAccess"], false);
    assert_eq!(normal["permissions"]["write"], false);
    other.server.shutdown().await;
    node.server.shutdown().await;
}

#[tokio::test]
async fn directory_grants_apply_to_browse_search_read_write_and_revocation() {
    let node = Node::start("home").await;
    let one = node.data.path().join("files").join("Family");
    let two = node.data.path().join("Movies");
    std::fs::create_dir_all(&one).unwrap();
    std::fs::create_dir_all(&two).unwrap();
    for dir in [&one, &two] {
        std::fs::write(dir.join("sample.txt"), "allowed").unwrap();
    }
    let paths = |dir: &std::path::Path| vec![dir.display().to_string()];
    for dir in [node.data.path().to_owned(), node.data.path().join("db")] {
        assert!(node
            .db
            .save_directory_group(None, "deny", paths(&dir))
            .is_err());
    }
    node.db
        .save_directory_group(None, "Family", paths(&one))
        .unwrap();
    node.db
        .save_directory_group(
            None,
            "More",
            vec![one.display().to_string(), two.display().to_string()],
        )
        .unwrap();
    let groups = node.db.directory_groups().unwrap();
    let access = DeviceAccess::Directories {
        groups: groups.iter().map(|g| g.id.clone()).collect(),
    };
    let tv = node
        .db
        .create_with_policy(
            Some("TV"),
            DevicePermissions::default(),
            None,
            access.clone(),
        )
        .unwrap();
    let normal = node.db.create(None).unwrap();
    let db = ShareDeviceStore::open(&node.data.path().join("db"));
    assert_eq!(db.directory_groups().unwrap().len(), 2);
    assert_eq!(
        db.validate_and_touch_device(&tv.token).unwrap().access,
        access
    );
    let sys: Value = node.read(&tv.token, "system").await.json().await.unwrap();
    assert_eq!(sys["directoryOnly"], true);
    assert_eq!(sys["localAccess"], false);
    let roots = sys["remoteRoots"].as_array().unwrap();
    assert_eq!(roots.len(), 2);
    assert!(roots.iter().all(|r| r["path"] == ""));
    let base = format!("@root/{}", roots[1]["id"].as_str().unwrap());
    for path in ["files", "files?path=@locations", "system/dirs"] {
        let list: Value = node.read(&tv.token, path).await.json().await.unwrap();
        assert_eq!(list["entries"].as_array().unwrap().len(), 2, "{list}");
        assert!(!list.to_string().contains("identity.txt"));
    }
    let data: Value = node
        .read(&tv.token, "files/search?q=sample")
        .await
        .json()
        .await
        .unwrap();
    assert_eq!(data["items"].as_array().unwrap().len(), 2, "{data}");
    let raw = format!("files/raw?path={base}/sample.txt");
    assert_eq!(
        node.read(&tv.token, &raw).await.text().await.unwrap(),
        "allowed"
    );
    assert!(!node.read(&normal.token, &raw).await.status().is_success());
    for path in [
        "files/raw?path=identity.txt",
        "files/raw?path=Family/sample.txt",
        "files?path=Family",
        "files/thumb?path=identity.txt",
        "files/text?path=identity.txt",
        "media/info?path=identity.txt",
        "files?path=@root/unknown",
        "library",
        "media/videos",
        "books",
        "downloads",
        "overview",
        "videos/1/thumb",
    ] {
        assert!(
            !node.read(&tv.token, path).await.status().is_success(),
            "{path}"
        );
    }
    let client = Client::builder().no_proxy().build().unwrap();
    let mkdir = |path: &str| {
        client
            .post(node.url("files/mkdir"))
            .bearer_auth(&tv.token)
            .header("x-meridian-workspace", sys["workspaceId"].as_str().unwrap())
            .json(&json!({"path":path,"name":"added"}))
            .send()
    };
    assert_eq!(mkdir(&base).await.unwrap().status(), StatusCode::FORBIDDEN);
    node.db
        .set_permissions(&tv.id, DevicePermissions::all())
        .unwrap();
    assert!(mkdir(&base).await.unwrap().status().is_success());
    assert!(two.join("added").is_dir());
    assert!(!mkdir("").await.unwrap().status().is_success());
    assert!(!node
        .read(&tv.token, "clipboard")
        .await
        .status()
        .is_success());
    node.db
        .save_directory_group(Some(groups[1].id.clone()), "Only family", paths(&one))
        .unwrap();
    assert!(!node.read(&tv.token, &raw).await.status().is_success());
    for g in groups {
        node.db.delete_directory_group(&g.id).unwrap();
    }
    let listed: Value = node.read(&tv.token, "files").await.json().await.unwrap();
    assert_eq!(listed["entries"], json!([]));
    assert!(!node
        .read(&tv.token, "files/raw?path=identity.txt")
        .await
        .status()
        .is_success());
    assert!(node
        .read(&normal.token, "files/raw?path=identity.txt")
        .await
        .status()
        .is_success());
    node.server.shutdown().await;
}

#[tokio::test]
async fn media_folder_honors_directory_group_grants_and_revocation() {
    let node = Node::start("home").await;
    let allowed = node.data.path().join("Allowed");
    let private = node.data.path().join("Private");
    std::fs::create_dir_all(&allowed).unwrap();
    std::fs::create_dir_all(&private).unwrap();
    std::fs::write(allowed.join("可见.mp4"), b"video").unwrap();
    std::fs::write(allowed.join("可见.mp3"), b"audio").unwrap();
    std::fs::write(allowed.join("空.mp4"), b"").unwrap();
    std::fs::write(allowed.join("封面.jpg"), b"image").unwrap();
    std::fs::write(private.join("私密.mp4"), b"video").unwrap();
    std::fs::write(private.join("私密.mp3"), b"audio").unwrap();
    node.db
        .save_directory_group(None, "Allowed", vec![allowed.display().to_string()])
        .unwrap();
    let group = node.db.directory_groups().unwrap()[0].id.clone();
    let tv = node
        .db
        .create_with_policy(
            Some("TV"),
            DevicePermissions::default(),
            None,
            DeviceAccess::Directories {
                groups: vec![group.clone()],
            },
        )
        .unwrap();
    let sys: Value = node.read(&tv.token, "system").await.json().await.unwrap();
    let roots = sys["remoteRoots"].as_array().unwrap();
    assert_eq!(roots.len(), 1);
    let base = format!("@root/{}", roots[0]["id"].as_str().unwrap());
    let client = Client::builder().no_proxy().build().unwrap();
    let fetch = |path: &str, kind: Option<&str>| {
        let mut request = client
            .get(node.url("media/folder"))
            .query(&[("path", path)])
            .bearer_auth(&tv.token);
        if let Some(kind) = kind {
            request = request.query(&[("kind", kind)]);
        }
        request.send()
    };

    let video: Value = fetch(&base, None)
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(video["matched"], 1);
    assert_eq!(video["entries"][0]["name"], "可见.mp4");
    assert!(!video.to_string().contains("私密"));

    let audio: Value = fetch(&base, Some("audio"))
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(audio["matched"], 1);
    assert_eq!(audio["entries"][0]["name"], "可见.mp3");
    assert!(!audio.to_string().contains("私密"));

    assert_eq!(
        fetch(&base, Some("image")).await.unwrap().status(),
        StatusCode::BAD_REQUEST
    );
    for forbidden in [
        "../Private",
        private.to_str().unwrap(),
        "identity.txt",
        "@root/unknown",
    ] {
        assert!(
            !fetch(forbidden, None).await.unwrap().status().is_success(),
            "{forbidden}"
        );
    }

    node.db.delete_directory_group(&group).unwrap();
    assert!(!fetch(&base, None).await.unwrap().status().is_success());
    node.server.shutdown().await;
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

#[tokio::test]
async fn tv_metadata_is_scoped_and_subtitles_are_logical_paths() {
    let host = Node::start("tv").await;
    let dir = host.data.path().join("files");
    for f in ["临海.mp4", "临海.zh.srt", "临海.vtt", "临海2.srt"] {
        std::fs::write(dir.join(f), b"demo").unwrap();
    }
    let device = host.db.create(Some("TV")).unwrap();
    let fetch = |token: &str, path: &str| {
        Client::new()
            .get(host.url("media/info"))
            .query(&[("path", path)])
            .bearer_auth(token)
            .send()
    };
    assert_eq!(
        fetch("invalid", "临海.mp4").await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    let response = fetch(&device.token, "临海.mp4")
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let info: Value = response.json().await.unwrap();
    assert_eq!(info["size"], 4);
    assert!(info["modifiedAt"].as_i64().unwrap() > 0);
    assert_eq!(info["subtitles"], json!(["临海.vtt", "临海.zh.srt"]));
    assert!(!fetch(&device.token, "../db/meridian.sqlite")
        .await
        .unwrap()
        .status()
        .is_success());
}

/// Run explicitly with a JDK, Android SDK, FFmpeg and the TV Gradle wrapper.
/// The two listeners only bind to loopback, and use fresh temporary databases.
#[cfg(feature = "library")]
#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
#[ignore = "Android TV and FFmpeg integration"]
async fn tv_roundtrip() {
    let hub = Node::start("hub").await;
    let other = Node::start("other").await;
    let dir = other.data.path().join("files");
    let status = std::process::Command::new("ffmpeg")
        .args([
            "-nostdin",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=duration=3:size=640x360:rate=24",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "+faststart",
        ])
        .arg(dir.join("星空 + 海 #1.mp4"))
        .status()
        .unwrap();
    assert!(status.success());
    std::fs::write(
        dir.join("星空 + 海 #1.zh.srt"),
        "1\n00:00:00,000 --> 00:00:02,000\nMeridian\n",
    )
    .unwrap();
    let scan = other.service.scan_library().await.unwrap();
    assert_eq!(scan.media_files, 1);
    #[cfg(feature = "videos")]
    let _live_fixture = live_tv_fixture(&[&hub, &other], &dir.join("星空 + 海 #1.mp4")).await;
    hub.db
        .save_directory_group(None, "Cinema", vec![dir.display().to_string()])
        .unwrap();
    let cinema = hub.db.directory_groups().unwrap().remove(0).id;
    let group = hub.db.save_group(None, "Family", "Home", vec![]).unwrap();
    hub.add(&group, &other, "Storage").await;
    let project = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../apps/android-tv")
        .canonicalize()
        .unwrap();
    let runner = std::env::var_os("MERIDIAN_TEST_GRADLE")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| {
            project.join(if cfg!(windows) {
                "gradlew.bat"
            } else {
                "gradlew"
            })
        });
    let mut client = tokio::process::Command::new(runner)
        .current_dir(project)
        .env("MERIDIAN_TV_FIXTURE", &hub.server.base_url)
        .args([
            ":app:testDebugUnitTest",
            "--tests",
            "*LiveServerTest",
            "--console=plain",
        ])
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let lan = hub.server.lan.as_ref().unwrap();
    let mut paired = false;
    let mut restricted = false;
    let result = tokio::time::timeout(std::time::Duration::from_secs(300), async {
        loop {
            if let Some(status) = client.try_wait().unwrap() {
                break status;
            }
            if let Some(req) = lan.pending_pair_requests().first() {
                if req.name == "TV directories" {
                    lan.approve_pair_with_policy(
                        &req.id,
                        DevicePermissions::default(),
                        None,
                        DeviceAccess::Directories {
                            groups: vec![cinema.clone()],
                        },
                    )
                    .unwrap();
                    restricted = true;
                    continue;
                }
                assert_eq!(req.name, "TV roundtrip");
                let device = lan.approve_pair_request(&req.id).unwrap();
                assert_eq!(device.permissions, DevicePermissions::default());
                hub.db
                    .save_group(Some(group.clone()), "Family", "Home", vec![device.id])
                    .unwrap();
                paired = true;
            }
            tokio::time::sleep(std::time::Duration::from_millis(40)).await;
        }
    })
    .await
    .unwrap();
    assert!(result.success() && paired && restricted);
}

// Exercise the actual LAN and delegated playback clients without a third-party source.
#[cfg(all(feature = "library", feature = "videos"))]
async fn live_tv_fixture(
    nodes: &[&Node],
    sample: &std::path::Path,
) -> (Vec<ServerHandle>, tokio::task::JoinHandle<()>) {
    use axum::{http::HeaderMap, routing::get, Router};
    let data = std::process::Command::new("ffmpeg")
        .args(["-nostdin", "-v", "error", "-i"])
        .arg(sample)
        .args(["-map", "0:v:0", "-c:v", "copy", "-f", "mpegts", "pipe:1"])
        .output()
        .unwrap();
    assert!(data.status.success() && data.stdout.starts_with(&[0x47]));
    let chunk = axum::body::Bytes::from(data.stdout);
    let video=Router::new().route("/index.m3u8",get(||async{
        "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:3\n#EXTINF:3,\npart.ts?private=test\n#EXT-X-ENDLIST\n"
    })).route("/part.ts",get(move|headers:HeaderMap|async move{
        assert!(!headers.contains_key("authorization"));
        chunk
    }));
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let source = format!("http://{}/index.m3u8", socket.local_addr().unwrap());
    let task = tokio::spawn(async move { axum::serve(socket, video).await.unwrap() });
    let mut hosts = Vec::new();
    let client = Client::builder().no_proxy().build().unwrap();
    for n in nodes {
        let local = spawn_server(n.service.clone(), ServerOptions::embedded("fixture"))
            .await
            .unwrap();
        let result = client
            .post(format!("{}/api/live/sources", local.base_url))
            .bearer_auth("fixture")
            .header("X-Meridian-Workspace", n.service.workspace_id())
            .json(&json!({"kind":"list","name":"合成直播","text":source,"lan":true,"share":"all"}))
            .send()
            .await
            .unwrap();
        assert!(
            result.status().is_success(),
            "{}",
            result.text().await.unwrap()
        );
        hosts.push(local);
    }
    (hosts, task)
}

/// The Swift probe creates a silent movie with AVFoundation, then exercises
/// the same read-only approval flow used by the desktop LAN listener.
#[cfg(all(target_os = "macos", feature = "library"))]
#[tokio::test]
#[ignore = "run via apps/apple/check.sh live"]
async fn apple_roundtrip() {
    let probe = std::env::var_os("MERIDIAN_APPLE_TEST").expect("run apps/apple/check.sh live");
    let host = Node::start("Meridian").await;
    let root = host.data.path().join("files");
    for i in 0..125 {
        std::fs::write(root.join(format!("file {i}.txt")), "Meridian").unwrap();
    }
    let path = root.join("星空 + 海 #1.mp4");
    assert!(tokio::process::Command::new(&probe)
        .arg("--movie")
        .arg(&path)
        .status()
        .await
        .unwrap()
        .success());
    host.service.scan_library().await.unwrap();
    // Keep the large directory outside the library scan. The viewer should
    // fetch only the requested slice, including after a jump to a deep page.
    let large = root.join("large");
    std::fs::create_dir(&large).unwrap();
    for i in 1..2_000 {
        std::fs::write(large.join(format!("item{i}.txt")), "x").unwrap();
    }
    let mixed = large.join("mixed");
    std::fs::create_dir(&mixed).unwrap();
    for i in 1..=61 {
        std::fs::write(mixed.join(format!("第{i}集 + 海 #{i}.mp4")), b"video").unwrap();
    }
    for i in 1..=65 {
        std::fs::write(mixed.join(format!("曲目 {i} + 海 #{i}.mp3")), b"audio").unwrap();
    }
    std::fs::write(mixed.join("说明.txt"), "x").unwrap();
    std::fs::write(mixed.join("封面.jpg"), "image").unwrap();
    std::fs::write(mixed.join("空视频.mp4"), "").unwrap();
    std::fs::write(mixed.join("空音乐.mp3"), "").unwrap();
    std::fs::create_dir(mixed.join("子目录")).unwrap();
    std::fs::write(mixed.join("子目录").join("嵌套.mp4"), "video").unwrap();

    let mut client = tokio::process::Command::new(probe);
    client.arg("--live").arg(&host.server.base_url);
    exercise_apple(host, client, &["Meridian Apple probe"], 90).await;
}

#[cfg(all(target_os = "macos", feature = "library"))]
async fn exercise_apple(
    host: Node,
    mut command: tokio::process::Command,
    expected: &[&str],
    timeout: u64,
) {
    use std::time::Duration;
    let mut client = command.kill_on_drop(true).spawn().unwrap();
    let lan = host.server.lan.as_ref().unwrap();
    let mut approved = false;
    let result = tokio::time::timeout(Duration::from_secs(timeout), async {
        loop {
            if let Some(status) = client.try_wait().unwrap() {
                break status;
            }
            if let Some(request) = lan.pending_pair_requests().first() {
                assert!(expected.contains(&request.name.as_str()));
                tokio::time::sleep(Duration::from_millis(250)).await;
                let device = lan.approve_pair_request(&request.id).unwrap();
                assert_eq!(device.permissions, DevicePermissions::default());
                approved = true;
            }
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    })
    .await
    .unwrap();
    host.server.shutdown().await;
    assert!(result.success() && approved);
}

/// Exercise the native UI with real read-only pairing and a throwaway library.
/// Only this loopback server can receive an automatic approval.
#[cfg(all(target_os = "macos", feature = "library"))]
#[tokio::test]
#[ignore = "run via apps/apple/check.sh ui <mac or simulator UUID>"]
async fn apple_ui() {
    let probe = std::env::var_os("MERIDIAN_APPLE_TEST").expect("run apps/apple/check.sh ui");
    let device = std::env::var("MERIDIAN_APPLE_UI").expect("simulator UUID");
    let host = Node::start("Meridian").await;
    let root = host.data.path().join("files");
    let movie = root.join("北岸漫游.mp4");
    assert!(tokio::process::Command::new(&probe)
        .arg("--ui-movie")
        .arg(&movie)
        .status()
        .await
        .unwrap()
        .success());
    for title in [
        "群山之间",
        "暮色与晨光",
        "夜航",
        "海岸线散记",
        "河谷",
        "云雾森林",
        "很长的影片名称用来确认小屏幕上标题换行和播放按钮的位置",
    ] {
        std::fs::copy(&movie, root.join(format!("{title}.mp4"))).unwrap();
    }
    for i in 1..=24 {
        std::fs::copy(&movie, root.join(format!("旅程 {i:02}.mp4"))).unwrap();
    }
    let docs = root.join("随笔");
    std::fs::create_dir(&docs).unwrap();
    for i in 0..128 {
        std::fs::write(
            docs.join(format!("笔记 {i:03}.txt")),
            format!("随笔正文 {i:03}"),
        )
        .unwrap();
    }
    host.service.scan_library().await.unwrap();
    let project = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()
        .unwrap();
    if device == "mac" {
        std::fs::copy(
            project.join("apps/apple/Sources/Assets.xcassets/AppIcon.appiconset/Icon.png"),
            root.join("cover.png"),
        )
        .unwrap();
        let mut client = tokio::process::Command::new(probe);
        client.arg("--mac-ui").arg(&host.server.base_url);
        exercise_apple(host, client, &["Meridian Apple probe"], 90).await;
        return;
    }
    let port = host
        .server
        .base_url
        .strip_prefix("http://127.0.0.1:")
        .unwrap();
    let mut test = tokio::process::Command::new("xcodebuild");
    test.current_dir(&project)
        .env("TEST_RUNNER_MERIDIAN_UI_PORT", port)
        .args([
            "-project",
            "apps/apple/Meridian.xcodeproj",
            "-scheme",
            "Meridian",
            "-destination",
            &format!("id={device}"),
            "-derivedDataPath",
            ".scratch/apple-ui/Derived",
            "-parallel-testing-enabled",
            "NO",
            "MERIDIAN_BUNDLE_ID=dev.meridian.viewer.qa",
            "test",
        ]);
    exercise_apple(host, test, &["iPhone", "iPad", "Apple TV"], 600).await;
}
