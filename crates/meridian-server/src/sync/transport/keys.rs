//! Only root-scoped binding metadata is persisted in SQLite. A credential
//! belongs to one enrollment and one rotation, stored by the desktop vault.
//! The LAN enrollment key is neither a sync credential nor a derivation input.
use super::{client, wire::Command, DENIED};
use meridian_core::{
    models::now_ms,
    platform::share::{
        groups::{lan_origin, SyncPeer},
        ShareDeviceStore,
    },
    AppService,
};
use serde_json::{json, Value};
use uuid::Uuid;
use zeroize::Zeroizing;

const DATABASE: &str = "无法访问同步配对记录";
const INVALID: &str = "请使用组主机为这台电脑生成的完整同步配对码";
const VALID_MS: i64 = 10 * 60 * 1000;

pub(super) fn is_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit())
}

pub(super) fn topology(
    svc: &AppService,
    store: &ShareDeviceStore,
    peer: &str,
) -> Result<SyncPeer, String> {
    if !is_id(peer) || svc.vision_shutdown().is_cancelled() {
        return Err(DENIED.into());
    }
    let node = store.sync_peer(svc.data_dir(), peer).ok_or(DENIED)?;
    if !is_id(&node.group)
        || lan_origin(&node.origin).as_deref() != Ok(&node.origin)
        || node
            .host_origin
            .as_ref()
            .is_some_and(|host| host == &node.origin || lan_origin(host).as_deref() != Ok(host))
    {
        return Err(DENIED.into());
    }
    Ok(node)
}

pub(super) struct Lease {
    pub peer: SyncPeer,
    pub binding: String,
    revision: String,
}

pub(super) struct Credentials {
    pub lease: Lease,
    pub secret: Zeroizing<[u8; 32]>,
}

async fn schema(svc: &AppService) -> Result<(), String> {
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS sync_pair_keys (
        root TEXT NOT NULL, peer TEXT NOT NULL, group_id TEXT NOT NULL, owned INTEGER NOT NULL,
        enrollment TEXT NOT NULL, revision TEXT NOT NULL,
        binding TEXT NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY(root,peer)
    ) WITHOUT ROWID",
    )
    .execute(svc.pool())
    .await
    .map_err(|_| DATABASE)?;
    Ok(())
}

pub(super) fn account(root: &str, group: &str, peer: &str, revision: &str) -> String {
    super::super::model::digest(&format!("Meridian/sync/{root}/{group}/{peer}/{revision}"))
}

async fn remove_secret(store: &ShareDeviceStore, handle: String) {
    let vault = store.sync_secrets();
    if !matches!(
        tokio::task::spawn_blocking(move || vault.delete(&handle)).await,
        Ok(Ok(()))
    ) {
        tracing::warn!("同步配对已失效，系统暂未清除旧凭据");
    }
}

/// Retire unredeemed codes and departed servers even if the user never
/// opens the pairing screen again. Never infer removal from a failed read.
pub(in crate::sync) async fn retire_inactive(
    svc: &AppService,
    store: &ShareDeviceStore,
) -> Result<(), String> {
    use sqlx::Row;
    schema(svc).await?;
    let rows = sqlx::query(
        "SELECT root,peer,group_id,revision,expires,owned,enrollment FROM sync_pair_keys
         WHERE root=(SELECT id FROM active_root)",
    )
    .fetch_all(svc.pool())
    .await
    .map_err(|_| DATABASE)?;
    if rows.is_empty() {
        return Ok(());
    }
    let panel = store.group_panel(None)?;
    let now = now_ms();
    for row in rows {
        let root: &str = row.get("root");
        let group: &str = row.get("group_id");
        let peer: &str = row.get("peer");
        let revision: &str = row.get("revision");
        let expires: i64 = row.get("expires");
        if expires == 0 || expires > now {
            let present = if row.get::<bool, _>("owned") {
                panel
                    .groups
                    .iter()
                    .any(|g| g.id == group && g.servers.iter().any(|s| s.id == peer))
            } else {
                panel.joined.iter().any(|s| s.id == peer)
                    && store.sync_peer(svc.data_dir(), peer).is_none_or(|s| {
                        s.group == group && s.enrollment == row.get::<&str, _>("enrollment")
                    })
            };
            if present {
                continue;
            }
        }
        // Redemption changes the expiry and re-pairing changes the revision.
        // Leave either operation alone if it won the race with this pass.
        let n = sqlx::query(
            "DELETE FROM sync_pair_keys WHERE root=? AND peer=? AND revision=? AND expires=?",
        )
        .bind(root)
        .bind(peer)
        .bind(revision)
        .bind(expires)
        .execute(svc.pool())
        .await
        .map_err(|_| DATABASE)?;
        if n.rows_affected() == 1 {
            remove_secret(store, account(root, group, peer, revision)).await;
        }
    }
    Ok(())
}

impl Lease {
    pub fn member(&self, svc: &AppService, store: &ShareDeviceStore) -> Result<(), String> {
        if topology(svc, store, &self.peer.peer)? != self.peer {
            return Err(DENIED.into());
        }
        Ok(())
    }

    /// Re-check the membership and local key *after* each network/disk wait.
    /// Rotation invalidates outstanding handshakes even before they expire.
    pub async fn current(&self, svc: &AppService, store: &ShareDeviceStore) -> Result<(), String> {
        let current: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM sync_pair_keys
            WHERE root=(SELECT id FROM active_root) AND peer=? AND revision=? AND binding=?
            AND (expires=0 OR expires>?))",
        )
        .bind(&self.peer.peer)
        .bind(&self.revision)
        .bind(&self.binding)
        .bind(now_ms())
        .fetch_one(svc.pool())
        .await
        .map_err(|_| DATABASE)?;
        if !current {
            return Err(DENIED.into());
        }
        self.member(svc, store)
    }

    pub async fn activate(&self, svc: &AppService, binding: &str) -> Result<(), String> {
        if !self.binding.is_empty() || !is_id(binding) || self.peer.host_origin.is_some() {
            return Err(DENIED.into());
        }
        let changed = sqlx::query(
            "UPDATE sync_pair_keys SET binding=?,expires=0
            WHERE root=(SELECT id FROM active_root) AND peer=? AND revision=? AND owned=1
            AND binding='' AND expires>?",
        )
        .bind(binding)
        .bind(&self.peer.peer)
        .bind(&self.revision)
        .bind(now_ms())
        .execute(svc.pool())
        .await
        .map_err(|_| DATABASE)?
        .rows_affected();
        if changed != 1 {
            return Err(DENIED.into());
        }
        Ok(())
    }

    pub async fn revoke(&self, svc: &AppService, store: &ShareDeviceStore) -> Result<(), String> {
        let root: String = sqlx::query_scalar(
            "DELETE FROM sync_pair_keys
            WHERE root=(SELECT id FROM active_root) AND peer=? AND revision=? RETURNING root",
        )
        .bind(&self.peer.peer)
        .bind(&self.revision)
        .fetch_optional(svc.pool())
        .await
        .map_err(|_| DATABASE)?
        .ok_or(DENIED)?;
        remove_secret(
            store,
            account(&root, &self.peer.group, &self.peer.peer, &self.revision),
        )
        .await;
        Ok(())
    }
}

impl Credentials {
    pub(super) fn new(peer: SyncPeer) -> Self {
        Self {
            lease: Lease {
                peer,
                revision: Uuid::new_v4().simple().to_string(),
                binding: String::new(),
            },
            secret: Zeroizing::new([0; 32]),
        }
    }

    fn code_prefix(&self) -> String {
        format!("ms1.{}.{}.", self.lease.peer.group, self.lease.peer.peer)
    }

    pub async fn load(
        svc: &AppService,
        store: &ShareDeviceStore,
        peer: SyncPeer,
    ) -> Result<Option<Self>, String> {
        let row: Option<(String, String, String)> = sqlx::query_as(
            "SELECT revision,binding,root FROM sync_pair_keys
             WHERE root=(SELECT id FROM active_root) AND peer=? AND group_id=?
             AND owned=? AND enrollment=? AND (expires=0 OR expires>?)",
        )
        .bind(&peer.peer)
        .bind(&peer.group)
        .bind(peer.host_origin.is_none())
        .bind(&peer.enrollment)
        .bind(now_ms())
        .fetch_optional(svc.pool())
        .await
        .map_err(|_| DATABASE)?;
        let Some((revision, binding, root)) = row else {
            return Ok(None);
        };
        let id = account(&root, &peer.group, &peer.peer, &revision);
        let vault = store.sync_secrets();
        let key = tokio::task::spawn_blocking(move || vault.read(&id).map(Zeroizing::new))
            .await
            .map_err(|_| DATABASE)??;
        Ok(Some(Self {
            lease: Lease {
                peer,
                revision,
                binding,
            },
            secret: Zeroizing::new(key.as_slice().try_into().map_err(|_| DATABASE)?),
        }))
    }

    async fn persist(&self, svc: &AppService, store: &ShareDeviceStore) -> Result<(), String> {
        let lease = &self.lease;
        lease.member(svc, store)?;
        let peer = &lease.peer;
        let until = if lease.binding.is_empty() {
            now_ms() + VALID_MS
        } else {
            0
        };
        let root: String = sqlx::query_scalar("SELECT id FROM active_root")
            .fetch_one(svc.pool())
            .await
            .map_err(|_| DATABASE)?;
        let prior: Option<(String, String)> =
            sqlx::query_as("SELECT group_id,revision FROM sync_pair_keys WHERE root=? AND peer=?")
                .bind(&root)
                .bind(&peer.peer)
                .fetch_optional(svc.pool())
                .await
                .map_err(|_| DATABASE)?;
        let id = account(&root, &peer.group, &peer.peer, &lease.revision);
        let vault = store.sync_secrets();
        let secret = self.secret.clone();
        let handle = id.clone();
        tokio::task::spawn_blocking(move || vault.store(&handle, secret.as_slice()))
            .await
            .map_err(|_| DATABASE)??;
        let saved = sqlx::query(
            "INSERT OR REPLACE INTO sync_pair_keys
            (root,peer,group_id,owned,enrollment,revision,binding,expires)
            VALUES((SELECT id FROM active_root),?,?,?,?,?,?,?)",
        )
        .bind(&peer.peer)
        .bind(&peer.group)
        .bind(peer.host_origin.is_none())
        .bind(&peer.enrollment)
        .bind(&lease.revision)
        .bind(&lease.binding)
        .bind(until)
        .execute(svc.pool())
        .await;
        if saved.is_err() {
            remove_secret(store, id).await;
            return Err(DATABASE.into());
        }
        if let Some((group, revision)) = prior.filter(|(_, r)| r != &lease.revision) {
            remove_secret(store, account(&root, &group, &peer.peer, &revision)).await;
        }
        lease.member(svc, store)
    }
}

pub(super) async fn configured(
    svc: &AppService,
    store: &ShareDeviceStore,
    peer: &str,
) -> Result<bool, String> {
    let Ok(node) = topology(svc, store, peer) else {
        return Ok(false);
    };
    schema(svc).await?;
    // Status queries never read the key itself into memory.
    let ready: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM sync_pair_keys
        WHERE root=(SELECT id FROM active_root) AND peer=? AND group_id=?
        AND owned=? AND enrollment=? AND expires=0 AND binding<>'')",
    )
    .bind(peer)
    .bind(&node.group)
    .bind(node.host_origin.is_none())
    .bind(&node.enrollment)
    .fetch_one(svc.pool())
    .await
    .map_err(|_| DATABASE)?;
    Ok(ready && topology(svc, store, peer).as_ref() == Ok(&node))
}

pub(super) async fn manage(
    svc: &AppService,
    store: &ShareDeviceStore,
    peer: &str,
    action: &str,
    code: Option<&str>,
) -> Result<Value, String> {
    // Local management only. Serialize publication of the result of an
    // online acceptance against a concurrent local revoke or replacement.
    static ADMIN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _admin = ADMIN.lock().await;
    let node = topology(svc, store, peer)?;
    schema(svc).await?;
    match action {
        "issue" if node.host_origin.is_none() => {
            let mut keys = Credentials::new(node);
            getrandom::fill(keys.secret.as_mut()).map_err(|_| "无法生成同步配对码")?;
            keys.persist(svc, store).await?;
            let code = format!(
                "{}{}",
                keys.code_prefix(),
                hex::encode(keys.secret.as_slice())
            );
            Ok(json!({ "code": code }))
        }
        "accept" if node.host_origin.is_some() => {
            let mut keys = Credentials::new(node);
            let raw = code
                .ok_or(INVALID)?
                .trim()
                .strip_prefix(&keys.code_prefix())
                .ok_or(INVALID)?;
            hex::decode_to_slice(raw, keys.secret.as_mut()).map_err(|_| INVALID)?;
            // This opaque binding is shared only inside the authenticated
            // channel. A code already activated for a workspace cannot enroll
            // another one. No paths or discovery identifiers are transmitted.
            let binding = Uuid::new_v4().simple().to_string();
            client::exchange(svc, store, &keys, Command::Accept(binding.clone())).await?;
            keys.lease.binding = binding;
            keys.persist(svc, store).await?;
            Ok(Value::Null)
        }
        "revoke" => {
            if node.host_origin.is_none() {
                // Also destroy expired, unredeemed codes. There is no reason
                // to load the PSK into memory for a host-side revocation.
                let removed:Option<(String,String)>=sqlx::query_as(
                    "DELETE FROM sync_pair_keys
                    WHERE root=(SELECT id FROM active_root) AND peer=? AND owned=1 AND group_id=? RETURNING root,revision",
                )
                .bind(peer)
                .bind(&node.group)
                .fetch_optional(svc.pool())
                .await
                .map_err(|_| DATABASE)?;
                if let Some((root, revision)) = removed {
                    remove_secret(store, account(&root, &node.group, peer, &revision)).await;
                }
                return Ok(Value::Null);
            }
            if let Ok(Some(keys)) = Credentials::load(svc, store, node.clone()).await {
                // Always close local access, including when the other computer
                // is offline. A best-effort notification uses the old keys once.
                keys.lease.revoke(svc, store).await?;
                drop(_admin);
                let notified = client::exchange(svc, store, &keys, Command::Revoke)
                    .await
                    .is_ok();
                return Ok(json!({ "notified": notified }));
            }
            // A locked or deleted local credential must never prevent the
            // device owner from cutting off this binding.
            let removed:Option<(String,String)>=sqlx::query_as("DELETE FROM sync_pair_keys
                WHERE root=(SELECT id FROM active_root) AND peer=? AND owned=0 AND group_id=? RETURNING root,revision")
                .bind(peer).bind(&node.group).fetch_optional(svc.pool()).await.map_err(|_|DATABASE)?;
            if let Some((key, rev)) = removed {
                remove_secret(store, account(&key, &node.group, peer, &rev)).await;
            }
            Ok(json!({"notified":false}))
        }
        _ => Err("请在组主机生成配对码，在已加入的电脑上接受配对".into()),
    }
}
