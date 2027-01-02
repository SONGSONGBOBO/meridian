use super::*;
use crate::{spawn_server, ServerHandle, ServerOptions};
use meridian_core::{models::AccessScope, platform::share::groups::SyncPeer, CoreConfig};
use serde_json::json;
use tempfile::TempDir;

fn credentials() -> Credentials {
    let mut keys = Credentials::new(SyncPeer {
        group: "a".repeat(32),
        peer: "b".repeat(32),
        origin: "http://127.0.0.1:1001".into(),
        host_origin: None,
        enrollment: "c".repeat(32),
    });
    keys.secret.fill(0x21);
    keys.lease.binding = "d".repeat(32);
    keys
}

fn channels() -> (wire::Channel, wire::Channel) {
    let keys = credentials();
    let (state, hello) = wire::start(&keys).unwrap();
    let (server, reply) = wire::respond(&keys, &hello).unwrap();
    let client = wire::finish(state, &reply).unwrap();
    assert_eq!(client.id, server.id);
    (client, server)
}

#[test]
fn noise_binds_both_machines_group_peer_origin_and_workspace() {
    let keys = credentials();
    let (state, hello) = wire::start(&keys).unwrap();
    let mut wrong = credentials();
    wrong.secret[31] ^= 1;
    assert!(wire::respond(&wrong, &hello).is_err());
    let mut wrong = credentials();
    wrong.lease.peer.group = "0".repeat(32);
    assert!(wire::respond(&wrong, &hello).is_err());
    let mut wrong = credentials();
    wrong.lease.peer.peer = "0".repeat(32);
    assert!(wire::respond(&wrong, &hello).is_err());
    let mut wrong = credentials();
    wrong.lease.peer.origin.push('1');
    assert!(wire::respond(&wrong, &hello).is_err());
    let mut wrong = credentials();
    wrong.lease.binding.clear();
    assert!(wire::respond(&wrong, &hello).is_err());
    assert!(wire::respond(&keys, &hello[..hello.len() - 1]).is_err());
    let (_, mut reply) = wire::respond(&keys, &hello).unwrap();
    reply[10] ^= 1;
    assert!(wire::finish(state, &reply).is_err());
}

#[test]
fn large_payload_is_encrypted_in_both_directions_and_channel_specific() {
    let (mut sender, mut receiver) = channels();
    let (_, mut other) = channels();
    let marker = "group-sync-private-payload";
    let data = json!({"private": marker.repeat(95_000)});
    let request = sender.seal(&data).unwrap();
    assert!(!request
        .windows(marker.len())
        .any(|v| v == marker.as_bytes()));
    assert!(other.open::<Value>(&request).is_err());
    assert!(sender.open::<Value>(&request).is_err());
    assert_eq!(receiver.open::<Value>(&request).unwrap(), data);
    let response = receiver.seal(&data).unwrap();
    assert_ne!(request, response);
    assert!(!response
        .windows(marker.len())
        .any(|v| v == marker.as_bytes()));
    assert_eq!(sender.open::<Value>(&response).unwrap(), data);
    assert!(sender.open::<Value>(&response).is_err());
    assert!(receiver.open::<Value>(&request).is_err());
}

#[test]
fn invalid_frames_and_truncated_prefixes_never_decode() {
    for test in 0..5 {
        let (mut client, mut server) = channels();
        let mut body = client.seal(&json!({"s":"x".repeat(160_000)})).unwrap();
        match test {
            0 => body[100_000] ^= 1,
            1 => body.truncate(60 * 1024 + 16),
            2 => body.truncate(body.len() - 1),
            3 => body.extend([0; 40]),
            _ => body.truncate(16),
        }
        assert!(server.open::<Value>(&body).is_err());
    }
}

#[test]
fn exact_32_mib_json_round_trip_and_one_byte_overflow() {
    let (mut client, mut server) = channels();
    // JSON's surrounding quotes account for the last two bytes.
    let mut text = "x".repeat(32 * 1024 * 1024 - 2);
    let mut encrypted = client.seal(&text).unwrap();
    assert_eq!(encrypted.len(), wire::MAX_WIRE);
    assert!(server.open::<String>(&encrypted).unwrap() == text);
    text.push('x');
    assert_eq!(client.seal(&text).unwrap_err(), TOO_LARGE);
    encrypted.push(0);
    assert!(server.open::<Value>(&encrypted).is_err());
}

struct Node {
    dir: TempDir,
    svc: AppService,
    store: Arc<ShareDeviceStore>,
    server: ServerHandle,
}

async fn service(dir: &TempDir, root: &str) -> AppService {
    let mut config = CoreConfig::new(dir.path().join(root), dir.path().join("db"));
    config.discover_tools = false;
    AppService::new(config).await.unwrap()
}

impl Node {
    async fn start() -> Self {
        let dir = TempDir::new().unwrap();
        let svc = service(&dir, "primary").await;
        let store = ShareDeviceStore::open(svc.data_dir());
        let mut options = ServerOptions::embedded("");
        options.access_mode = Some(AccessScope::Remote);
        options.share_devices = Some(store.clone());
        let server = spawn_server(svc.clone(), options).await.unwrap();
        Self {
            dir,
            svc,
            store,
            server,
        }
    }

    async fn ready(&self, peer: &str) -> bool {
        paired(&self.svc, &self.store, peer).await.unwrap()
    }

    async fn issue(&self, peer: &str) -> String {
        pair(&self.svc, &self.store, peer, "issue", None)
            .await
            .unwrap()["code"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    async fn accept(&self, peer: &str, code: &str) -> Result<Value, String> {
        pair(&self.svc, &self.store, peer, "accept", Some(code)).await
    }

    async fn revoke(&self, peer: &str) -> Value {
        pair(&self.svc, &self.store, peer, "revoke", None)
            .await
            .unwrap()
    }

    async fn keys(&self, peer: &str) -> Credentials {
        Credentials::load(
            &self.svc,
            &self.store,
            topology(&self.svc, &self.store, peer).unwrap(),
        )
        .await
        .unwrap()
        .unwrap()
    }

    async fn feed(&self, peer: &str) -> Result<Value, String> {
        call(&self.svc, &self.store, peer, feed()).await
    }

    async fn post(&self, header: &'static str, id: &str, body: Vec<u8>) -> Result<Vec<u8>, String> {
        client::post(
            &self.server.base_url,
            header,
            id,
            body,
            wire::MAX_WIRE,
            Duration::from_secs(8),
        )
        .await
    }
}

fn feed() -> Value {
    json!({"op":"changes","after":0})
}

async fn group() -> (Node, Node, String) {
    let host = Node::start().await;
    let guest = Node::start().await;
    let id = host
        .store
        .save_group(None, "group", "coordinator", vec![])
        .unwrap();
    let invitation = host
        .store
        .invite_server(&id, &host.server.base_url)
        .unwrap();
    crate::groups::join(
        &guest.store,
        &invitation.code,
        "desktop",
        &guest.server.base_url,
    )
    .await
    .unwrap();
    let peer = guest.store.group_panel(None).unwrap().joined.remove(0).id;
    (host, guest, peer)
}

#[tokio::test]
async fn two_listeners_require_fresh_out_of_band_pairing_then_allow_real_hub_exchange() {
    let (home, guest, peer) = group().await;
    let link = guest.store.link(&peer).unwrap();
    assert!(!home.ready(&peer).await && !guest.ready(&peer).await);
    assert!(guest.feed(&peer).await.is_err());
    assert!(pair(&guest.svc, &guest.store, &peer, "issue", None)
        .await
        .is_err());
    let code = home.issue(&peer).await;
    assert!(!code.contains(&link.key));
    assert!(!home.ready(&peer).await);
    assert!(home.accept(&peer, &code).await.is_err());
    let old_lan_key = format!("ms1.{}.{}.{}", link.group_id, peer, link.key);
    assert!(guest.accept(&peer, &old_lan_key).await.is_err());
    assert!(guest.accept(&peer, "http://invalid/secret").await.is_err());
    guest.accept(&peer, &code).await.unwrap();
    assert!(home.ready(&peer).await && guest.ready(&peer).await);
    assert!(guest.accept(&peer, &code).await.is_err());
    let result = guest.feed(&peer).await.unwrap();
    let secret_columns: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM pragma_table_info('sync_pair_keys') WHERE name='secret'",
    )
    .fetch_one(home.svc.pool())
    .await
    .unwrap();
    assert_eq!(secret_columns, 0);
    assert_eq!(result["ok"], true);
    assert_eq!(result["data"]["roster"][&peer], "desktop");
    assert!(!result.to_string().contains(&link.key));
    assert!(home.feed(&peer).await.is_err());
    let rotated = home.issue(&peer).await;
    assert_ne!(rotated, code);
    assert!(guest.feed(&peer).await.is_err());
    assert!(guest.accept(&peer, &code).await.is_err());
    guest.accept(&peer, &rotated).await.unwrap();
    assert_eq!(guest.revoke(&peer).await["notified"], true);
    assert!(!home.ready(&peer).await && !guest.ready(&peer).await);
    guest.accept(&peer, &home.issue(&peer).await).await.unwrap();
    home.revoke(&peer).await;
    assert!(guest.feed(&peer).await.is_err());
    assert_eq!(guest.revoke(&peer).await["notified"], false);
    assert!(!guest.ready(&peer).await);
    guest.server.shutdown().await;
    home.server.shutdown().await;
}

#[tokio::test]
async fn an_unavailable_vault_never_falls_back_to_a_database_secret() {
    let (host, guest, peer) = group().await;
    let code = host.issue(&peer).await;
    guest.accept(&peer, &code).await.unwrap();
    let new_process = ShareDeviceStore::open(guest.svc.data_dir());
    assert!(call(&guest.svc, &new_process, &peer, feed()).await.is_err());
    let reply = pair(&guest.svc, &new_process, &peer, "revoke", None)
        .await
        .unwrap();
    assert_eq!(reply["notified"], false);
    assert!(!guest.ready(&peer).await);
    assert!(guest.feed(&peer).await.is_err());
    guest.server.shutdown().await;
    host.server.shutdown().await;
}

#[tokio::test]
async fn cleanup_retires_only_expired_or_detached_credentials() {
    let (host, guest, peer) = group().await;
    let handle = || async {
        let (root, id, rev): (String, String, String) =
            sqlx::query_as("SELECT root,group_id,revision FROM sync_pair_keys WHERE peer=?")
                .bind(&peer)
                .fetch_one(host.svc.pool())
                .await
                .unwrap();
        keys::account(&root, &id, &peer, &rev)
    };
    let vault = host.store.sync_secrets();
    host.issue(&peer).await;
    let old = handle().await;
    retire_inactive(&host.svc, &host.store).await.unwrap();
    assert!(vault.read(&old).is_ok());
    sqlx::query("UPDATE sync_pair_keys SET expires=1")
        .execute(host.svc.pool())
        .await
        .unwrap();
    retire_inactive(&host.svc, &host.store).await.unwrap();
    assert!(vault.read(&old).is_err());

    let code = host.issue(&peer).await;
    guest.accept(&peer, &code).await.unwrap();
    let live = handle().await;
    retire_inactive(&host.svc, &host.store).await.unwrap();
    retire_inactive(&guest.svc, &guest.store).await.unwrap();
    assert!(vault.read(&live).is_ok());
    assert!(guest.feed(&peer).await.is_ok());
    host.store.detach_server(&peer, None).unwrap();
    retire_inactive(&host.svc, &host.store).await.unwrap();
    assert!(vault.read(&live).is_err());
    assert!(guest.feed(&peer).await.is_err());
    guest.server.shutdown().await;
    host.server.shutdown().await;
}

#[tokio::test]
async fn root_scoping_expiry_rejoin_and_detach_fail_closed() {
    let (home, guest, peer) = group().await;
    let code = home.issue(&peer).await;
    sqlx::query("UPDATE sync_pair_keys SET expires=1")
        .execute(home.svc.pool())
        .await
        .unwrap();
    assert!(guest.accept(&peer, &code).await.is_err());
    home.revoke(&peer).await;
    let rows: i64 = sqlx::query_scalar("SELECT count(*) FROM sync_pair_keys")
        .fetch_one(home.svc.pool())
        .await
        .unwrap();
    assert_eq!(rows, 0);
    let code = home.issue(&peer).await;
    guest.accept(&peer, &code).await.unwrap();
    for node in [&home, &guest] {
        let second = service(&node.dir, "second").await;
        assert!(!paired(&second, &node.store, &peer).await.unwrap());
        assert!(call(&second, &node.store, &peer, feed()).await.is_err());
        let reopened = service(&node.dir, "primary").await;
        assert_ne!(node.svc.workspace_id(), reopened.workspace_id());
        assert!(paired(&reopened, &node.store, &peer).await.unwrap());
        assert!(node.ready(&peer).await);
    }
    assert!(guest.feed(&peer).await.is_ok());
    let link = guest.store.link(&peer).unwrap();
    guest.store.configure_link(&peer, None).unwrap();
    assert!(!guest.ready(&peer).await);
    guest.store.remember_link(link).unwrap();
    assert!(!guest.ready(&peer).await);
    assert!(guest.feed(&peer).await.is_err());
    guest.accept(&peer, &home.issue(&peer).await).await.unwrap();
    home.store.detach_server(&peer, None).unwrap();
    assert!(!home.ready(&peer).await);
    assert!(guest.feed(&peer).await.is_err());
    guest.server.shutdown().await;
    home.server.shutdown().await;
}

#[tokio::test]
async fn a_pending_code_cannot_read_data_and_only_one_concurrent_accept_succeeds() {
    let (home, guest, peer) = group().await;
    let code = home.issue(&peer).await;
    let mut pending = Credentials::new(topology(&guest.svc, &guest.store, &peer).unwrap());
    hex::decode_to_slice(code.rsplit_once('.').unwrap().1, pending.secret.as_mut()).unwrap();
    let channel = || async {
        let (state, hello) = wire::start(&pending).unwrap();
        let reply = home.post(PEER, &peer, hello).await.unwrap();
        wire::finish(state, &reply).unwrap()
    };
    let mut invalid = channel().await;
    let data = invalid.seal(&Command::Exchange(feed())).unwrap();
    assert!(home.post(SESSION, &invalid.id, data).await.is_err());
    assert!(!home.ready(&peer).await);
    let mut a = channel().await;
    let mut b = channel().await;
    let packet_a = a.seal(&Command::Accept("a".repeat(32))).unwrap();
    let packet_b = b.seal(&Command::Accept("b".repeat(32))).unwrap();
    let (first, second) = tokio::join!(
        home.post(SESSION, &a.id, packet_a),
        home.post(SESSION, &b.id, packet_b),
    );
    assert_ne!(first.is_ok(), second.is_ok());
    let accepted = if first.is_ok() { "a" } else { "b" };
    assert_eq!(home.keys(&peer).await.lease.binding, accepted.repeat(32));
    assert!(guest.accept(&peer, &code).await.is_err());
    guest.server.shutdown().await;
    home.server.shutdown().await;
}

#[tokio::test]
async fn duplicate_hello_concurrent_posts_and_stale_sessions_cannot_replay_a_request() {
    let (home, guest, peer) = group().await;
    guest.accept(&peer, &home.issue(&peer).await).await.unwrap();
    let keys = guest.keys(&peer).await;
    let (state, hello) = wire::start(&keys).unwrap();
    let reply = home.post(PEER, &peer, hello.clone()).await.unwrap();
    assert!(home.post(PEER, &peer, hello).await.is_err());
    let mut channel = wire::finish(state, &reply).unwrap();
    let data = channel.seal(&Command::Exchange(feed())).unwrap();
    let (a, b) = tokio::join!(
        home.post(SESSION, &channel.id, data.clone()),
        home.post(SESSION, &channel.id, data.clone())
    );
    assert_ne!(a.is_ok(), b.is_ok());
    let ciphertext = a.or(b).unwrap();
    assert!(!ciphertext.windows(11).any(|w| w == b"coordinator"));
    assert!(channel.open::<Reply>(&ciphertext).unwrap().is_ok());
    assert!(home.post(SESSION, &channel.id, data).await.is_err());
    let (state, hello) = wire::start(&keys).unwrap();
    let reply = home.post(PEER, &peer, hello).await.unwrap();
    let mut channel = wire::finish(state, &reply).unwrap();
    let data = channel.seal(&Command::Exchange(feed())).unwrap();
    home.revoke(&peer).await;
    assert!(home.post(SESSION, &channel.id, data).await.is_err());
    guest.server.shutdown().await;
    home.server.shutdown().await;
}

#[tokio::test]
async fn revocation_and_rotation_cut_off_a_response_after_the_first_chunk() {
    use futures_util::StreamExt;
    let (home, guest, peer) = group().await;
    for action in ["revoke", "issue", "detach"] {
        guest.accept(&peer, &home.issue(&peer).await).await.unwrap();
        let keys = home.keys(&peer).await;
        let (mut sender, mut receiver) = channels();
        let content = sender.seal(&"private-record".repeat(20_000)).unwrap();
        let mut body = protected_body(
            home.svc.clone(),
            home.store.clone(),
            keys.lease,
            Bytes::from(content),
        )
        .into_data_stream();
        let first = body.next().await.unwrap().unwrap();
        assert_eq!(first.len(), 64 * 1024);
        assert!(receiver.open::<Value>(&first).is_err());
        if action == "detach" {
            home.store.detach_server(&peer, None).unwrap();
        } else {
            pair(&home.svc, &home.store, &peer, action, None)
                .await
                .unwrap();
        }
        assert!(body.next().await.unwrap().is_err());
    }
    guest.server.shutdown().await;
    home.server.shutdown().await;
}

#[tokio::test]
async fn exchange_is_machine_only_and_checks_headers_and_size_before_business_data() {
    let (home, guest, peer) = group().await;
    guest.accept(&peer, &home.issue(&peer).await).await.unwrap();
    let keys = guest.keys(&peer).await;
    let (_, hello) = wire::start(&keys).unwrap();
    let embedded = spawn_server(home.svc.clone(), ServerOptions::embedded("ordinary-token"))
        .await
        .unwrap();
    let http = reqwest::Client::builder().no_proxy().build().unwrap();
    let request = |base: &str| {
        http.post(format!("{base}{PATH}"))
            .header(CONTENT_TYPE, MEDIA_TYPE)
            .header(PEER, &peer)
            .body(hello.clone())
    };
    let base = &home.server.base_url;
    for invalid in [
        request(&embedded.base_url).bearer_auth("ordinary-token"),
        request(base).header(ORIGIN, "http://localhost"),
        request(base).header(PEER, &peer),
        request(base).header(SESSION, "0".repeat(64)),
        request(base).header(CONTENT_ENCODING, "gzip"),
        http.post(format!("{base}{PATH}"))
            .header("x-meridian-peer", &guest.store.link(&peer).unwrap().key)
            .json(&feed()),
    ] {
        let rejected = invalid.send().await.unwrap();
        assert_eq!(rejected.status(), FORBIDDEN);
        assert!(rejected.bytes().await.unwrap().is_empty());
    }
    let oversize = request(base)
        .body(vec![0; wire::HELLO + 1])
        .send()
        .await
        .unwrap();
    assert_eq!(oversize.status(), StatusCode::PAYLOAD_TOO_LARGE);
    // A body over Axum's normal JSON limit must reach the hub after Noise
    // verification. The unknown operation gets an encrypted, redacted error.
    let (state, hello) = wire::start(&keys).unwrap();
    let reply = home.post(PEER, &peer, hello).await.unwrap();
    let mut channel = wire::finish(state, &reply).unwrap();
    let raw = json!({"op":"untrusted-operation","body":"x".repeat(2*1024*1024)});
    let data = channel.seal(&Command::Exchange(raw)).unwrap();
    let denied = home.post(SESSION, &channel.id, data).await.unwrap();
    assert!(channel.open::<Reply>(&denied).unwrap().is_err());
    embedded.shutdown().await;
    guest.server.shutdown().await;
    home.server.shutdown().await;
}

#[tokio::test]
async fn client_rejects_redirects_non_canonical_addresses_and_streamed_oversize_replies() {
    use axum::http::header::LOCATION;
    use std::sync::atomic::{AtomicUsize, Ordering};
    let followed = Arc::new(AtomicUsize::new(0));
    let counter = followed.clone();
    let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", server.local_addr().unwrap());
    let app = Router::new()
        .route(
            PATH,
            post(|headers: HeaderMap| async move {
                if headers[PEER] == "redirect" {
                    return (
                        StatusCode::TEMPORARY_REDIRECT,
                        [(LOCATION, "/elsewhere?token=hidden")],
                    )
                        .into_response();
                }
                let chunks = futures_util::stream::iter(vec![
                    Ok::<_, std::io::Error>(Bytes::from(vec![0; wire::HELLO])),
                    Ok(Bytes::from(vec![1])),
                ]);
                ([(CONTENT_TYPE, MEDIA_TYPE)], Body::from_stream(chunks)).into_response()
            }),
        )
        .route(
            "/elsewhere",
            post(move || async move {
                counter.fetch_add(1, Ordering::Relaxed);
            }),
        );
    let task = tokio::spawn(async move { axum::serve(server, app).await.unwrap() });
    async fn send(url: &str, id: &str) -> Result<Vec<u8>, String> {
        client::post(
            url,
            PEER,
            id,
            vec![0; wire::HELLO],
            wire::HELLO,
            Duration::from_secs(3),
        )
        .await
    }
    assert_eq!(send(&origin, "redirect").await.unwrap_err(), DENIED);
    assert_eq!(followed.load(Ordering::Relaxed), 0);
    assert_eq!(send(&origin, "stream").await.unwrap_err(), TOO_LARGE);
    for url in [
        format!("{origin}/elsewhere"),
        format!("{origin}?token=hidden"),
        "http://localhost:1234".into(),
    ] {
        assert_eq!(send(&url, "redirect").await.unwrap_err(), DENIED);
    }
    task.abort();
}

#[test]
fn budgets_are_listener_local_and_sessions_are_address_bound() {
    let a = Listener::new();
    let b = Listener::new();
    let local = "127.0.0.1".parse().unwrap();
    let other = "127.0.0.2".parse().unwrap();
    for _ in 0..180 {
        a.admit(local).unwrap();
    }
    assert_eq!(a.admit(local), Err(BUSY));
    a.admit(other).unwrap();
    b.admit(local).unwrap();
    let (_, channel) = channels();
    let id = channel.id.clone();
    a.insert(local, &[1; wire::HELLO], credentials().lease, channel)
        .unwrap();
    assert!(a.take(other, &id).is_err());
    assert!(b.take(local, &id).is_err());
    assert!(a.take(local, &id).is_ok());
    assert!(a.take(local, &id).is_err());
}
