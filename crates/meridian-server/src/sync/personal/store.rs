use super::{
    contract::{valid_name, Action, Identity, Item, Management, Reply, PAGE},
    Fault, Result, DESKTOP,
};
use meridian_core::{models::now_ms, platform::share::ShareDeviceStore, AppService};
use serde_json::{json, Value};
use sqlx::{SqliteConnection, SqlitePool};

fn id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

async fn initialize(pool: &SqlitePool) -> Result<()> {
    let ready: bool = sqlx::query_scalar(
        "SELECT COUNT(*)=2 FROM sqlite_schema WHERE type='table' AND name IN ('sync_personal_items','sync_personal_vod')",
    )
    .fetch_one(pool)
    .await?;
    if !ready {
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
        for sql in include_str!("schema.sql")
            .split(';')
            .filter(|sql| !sql.trim().is_empty())
        {
            sqlx::query(sql).execute(&mut *tx).await?;
        }
        tx.commit().await?;
    }
    Ok(())
}

pub(super) fn known_device(store: &ShareDeviceStore, device: &str) -> bool {
    device != DESKTOP
        && store
            .list()
            .iter()
            .any(|d| d.id == device && !d.access.restricted())
}

// Recheck inside the same SQLite transaction as the record access. The
// credential may have rotated between header validation and reading a slow
// request body. A delegated request is checked by the issuing hub instead.
pub(super) async fn verify_device(
    conn: &mut SqliteConnection,
    device: &str,
    token: Option<&str>,
) -> Result<()> {
    if device == DESKTOP {
        return Ok(());
    }
    let allowed: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM share_devices WHERE id=? AND (? IS NULL OR token=?)
         AND json_extract(access_policy,'$.mode') IN ('shared','host'))",
    )
    .bind(device)
    .bind(token)
    .bind(token)
    .fetch_one(conn)
    .await?;
    allowed.then_some(()).ok_or(Fault::Denied)
}

pub(super) async fn manage(
    service: &AppService,
    store: &ShareDeviceStore,
    action: Option<Management>,
) -> Result<Value> {
    if let Some(Management::Bind { device_id, .. }) = action.as_ref() {
        if device_id != DESKTOP && !known_device(store, device_id) {
            return Err(Fault::Denied);
        }
    }
    let pool = service.pool();
    initialize(pool).await?;
    let mut tx = if action.is_some() {
        pool.begin_with("BEGIN IMMEDIATE").await?
    } else {
        pool.begin().await?
    };
    let root: String = sqlx::query_scalar("SELECT id FROM active_root")
        .fetch_one(&mut *tx)
        .await?;
    if let Some(action) = action {
        edit(&mut tx, &root, action).await?;
    }
    let profiles: Vec<(String, String, i64)> = sqlx::query_as(
        "SELECT id,name,revision FROM sync_personal_profiles WHERE root_id=? ORDER BY rowid",
    )
    .bind(&root)
    .fetch_all(&mut *tx)
    .await?;
    let bindings: Vec<(String, String, String)> =
        sqlx::query_as("SELECT device,profile,id FROM sync_personal_bindings WHERE root_id=?")
            .bind(&root)
            .fetch_all(&mut *tx)
            .await?;
    if service.vision_shutdown().is_cancelled() {
        return Err(Fault::Workspace);
    }
    tx.commit().await?;
    let profiles: Vec<_> = profiles
        .into_iter()
        .map(|(id, name, revision)| json!({"id": id, "name": name, "revision": revision}))
        .collect();
    // Never serialize ShareDevice. Even administrators don't receive a device
    // token, permission set, paths, or another profile's records here.
    let devices: Vec<_> = std::iter::once((DESKTOP.to_string(), "这台电脑".to_string()))
        .chain(
            store
                .list()
                .into_iter()
                .filter(|d| !d.access.restricted() && d.id != DESKTOP)
                .map(|d| (d.id, d.name)),
        )
        .map(|(id, name)| {
            let binding = bindings.iter().find(|(device, _, _)| device == &id);
            json!({"id": id, "name": name, "local": id == DESKTOP,
                   "profileId": binding.map(|b| &b.1), "bindingId": binding.map(|b| &b.2)})
        })
        .collect();
    Ok(json!({"profiles":profiles,"devices":devices}))
}

async fn edit(conn: &mut SqliteConnection, root: &str, action: Management) -> Result<()> {
    use Management::*;
    match action {
        Create { name } => {
            check_name(conn, root, &name).await?;
            let count: i64 =
                sqlx::query_scalar("SELECT COUNT(*) FROM sync_personal_profiles WHERE root_id=?")
                    .bind(root)
                    .fetch_one(&mut *conn)
                    .await?;
            if count >= 100 {
                return Err(Fault::Full);
            }
            sqlx::query("INSERT OR IGNORE INTO sync_personal_spaces(root_id,id) VALUES(?,?)")
                .bind(root)
                .bind(id())
                .execute(&mut *conn)
                .await?;
            sqlx::query("INSERT INTO sync_personal_profiles(root_id,id,name) VALUES(?,?,?)")
                .bind(root)
                .bind(id())
                .bind(name)
                .execute(&mut *conn)
                .await?;
        }
        Rename {
            profile_id,
            expected_name,
            name,
        } => {
            check_name(conn, root, &name).await?;
            let affected = sqlx::query(
                "UPDATE sync_personal_profiles SET name=? WHERE root_id=? AND id=? AND name=?",
            )
            .bind(name)
            .bind(root)
            .bind(profile_id)
            .bind(expected_name)
            .execute(&mut *conn)
            .await?;
            if affected.rows_affected() != 1 {
                return Err(Fault::Stale);
            }
        }
        Remove {
            profile_id,
            expected_name,
            revision,
        } => {
            let affected = sqlx::query("DELETE FROM sync_personal_profiles WHERE root_id=? AND id=? AND name=? AND revision=?")
                .bind(root).bind(profile_id).bind(expected_name).bind(revision).execute(&mut *conn).await?;
            if affected.rows_affected() != 1 {
                return Err(Fault::Stale);
            }
        }
        Bind {
            device_id,
            profile_id,
            expected,
        } => {
            verify_device(conn, &device_id, None).await?;
            let exists: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM sync_personal_profiles WHERE root_id=? AND id=?)",
            )
            .bind(root)
            .bind(&profile_id)
            .fetch_one(&mut *conn)
            .await?;
            let current: Option<String> = sqlx::query_scalar(
                "SELECT id FROM sync_personal_bindings WHERE root_id=? AND device=?",
            )
            .bind(root)
            .bind(&device_id)
            .fetch_optional(&mut *conn)
            .await?;
            if !exists || expected != current {
                return Err(Fault::Stale);
            }
            // Even re-binding to the same person invalidates all old outboxes.
            sqlx::query(
                "INSERT INTO sync_personal_bindings(root_id,device,profile,id) VALUES(?,?,?,?)
                ON CONFLICT(root_id,device) DO UPDATE SET profile=excluded.profile,id=excluded.id",
            )
            .bind(root)
            .bind(device_id)
            .bind(profile_id)
            .bind(id())
            .execute(&mut *conn)
            .await?;
        }
        Unbind {
            device_id,
            expected,
        } => {
            let affected = sqlx::query(
                "DELETE FROM sync_personal_bindings WHERE root_id=? AND device=? AND id=?",
            )
            .bind(root)
            .bind(device_id)
            .bind(expected)
            .execute(&mut *conn)
            .await?;
            if affected.rows_affected() != 1 {
                return Err(Fault::Stale);
            }
        }
    }
    Ok(())
}

async fn check_name(conn: &mut SqliteConnection, root: &str, name: &str) -> Result<()> {
    if !valid_name(name) {
        return Err(Fault::Name);
    }
    let duplicate: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM sync_personal_profiles WHERE root_id=? AND name=?)",
    )
    .bind(root)
    .bind(name)
    .fetch_one(&mut *conn)
    .await?;
    if duplicate {
        return Err(Fault::Duplicate);
    }
    Ok(())
}

async fn identity(conn: &mut SqliteConnection, root: &str, device: &str) -> Result<Identity> {
    let (profile_id, binding_id, name, space_id, revision): (String, String, String, String, i64) =
        sqlx::query_as(
            "SELECT p.id,b.id,p.name,s.id,p.revision FROM sync_personal_bindings b
          JOIN sync_personal_profiles p ON p.root_id=b.root_id AND p.id=b.profile
          JOIN sync_personal_spaces s ON s.root_id=b.root_id WHERE b.root_id=? AND b.device=?",
        )
        .bind(root)
        .bind(device)
        .fetch_optional(conn)
        .await?
        .ok_or(Fault::Denied)?;
    Ok(Identity {
        profile_id,
        binding_id,
        name,
        space_id,
        revision,
    })
}

type Row = (String, String, Option<String>, i64, i64);
fn decode((kind, key, raw, revision, updated_at): Row) -> Result<Item> {
    let value = match raw {
        Some(raw) => serde_json::from_str(&raw).map_err(|_| Fault::Unavailable)?,
        None => Value::Null,
    };
    Ok(Item {
        kind,
        key,
        value,
        revision,
        updated_at,
    })
}

pub(super) async fn execute(
    service: &AppService,
    device: &str,
    token: Option<&str>,
    action: &Action,
) -> Result<Reply> {
    action.check()?;
    let pool = service.pool();
    initialize(pool).await?;
    // Serialize writers before checking the currently bound user and versions.
    // A concurrent unbind or root change never creates a check/write gap.
    let mut tx = if matches!(action, Action::Push(_)) {
        pool.begin_with("BEGIN IMMEDIATE").await?
    } else {
        pool.begin().await?
    };
    let root: String = sqlx::query_scalar("SELECT id FROM active_root")
        .fetch_one(&mut *tx)
        .await?;
    verify_device(&mut tx, device, token).await?;
    let me = identity(&mut tx, &root, device).await?;
    let profile = &me.profile_id;
    let reply = match action {
        Action::Current => Reply::Identity(me),
        Action::Pull(q) => {
            if me.binding_id != q.binding_id || q.after > me.revision {
                return Err(Fault::Changed);
            }
            let mut rows: Vec<Row> = sqlx::query_as(
                "SELECT kind,item_key,value,revision,updated_at FROM sync_personal_items
                 WHERE root_id=? AND profile=? AND revision>? ORDER BY revision LIMIT ?",
            )
            .bind(&root)
            .bind(profile)
            .bind(q.after)
            .bind(PAGE as i64 + 1)
            .fetch_all(&mut *tx)
            .await?;
            let more = rows.len() > PAGE;
            rows.truncate(PAGE);
            let cursor = rows.last().map(|row| row.3).unwrap_or(q.after);
            let items = rows.into_iter().map(decode).collect::<Result<Vec<_>>>()?;
            Reply::Page {
                items,
                cursor,
                more,
            }
        }
        Action::Push(q) => {
            if me.binding_id != q.binding_id {
                return Err(Fault::Changed);
            }
            let mut revision = me.revision;
            let mut applied = Vec::new();
            let mut conflicts = Vec::new();
            let mut inserted = false;
            for c in &q.changes {
                let old: Option<Row> = sqlx::query_as(
                    "SELECT kind,item_key,value,revision,updated_at FROM sync_personal_items
                     WHERE root_id=? AND profile=? AND kind=? AND item_key=?",
                )
                .bind(&root)
                .bind(profile)
                .bind(&c.kind)
                .bind(&c.key)
                .fetch_optional(&mut *tx)
                .await?;
                if let Some(old) = old {
                    let old = decode(old)?;
                    // A response may have been lost. Repeated visits with a fresh
                    // base still advance history order. A retry never does.
                    if old.value == c.value
                        && c.base <= old.revision
                        && (c.kind != "history" || c.value.is_null() || c.base != old.revision)
                    {
                        applied.push(old);
                        continue;
                    }
                    if old.revision != c.base {
                        conflicts.push(old);
                        continue;
                    }
                } else if c.base != 0 {
                    conflicts.push(Item {
                        kind: c.kind.clone(),
                        key: c.key.clone(),
                        value: Value::Null,
                        revision: 0,
                        updated_at: 0,
                    });
                    continue;
                } else {
                    inserted = true;
                }
                revision += 1;
                let at = now_ms();
                sqlx::query("INSERT INTO sync_personal_items(root_id,profile,kind,item_key,value,revision,updated_at)
                    VALUES(?,?,?,?,?,?,?) ON CONFLICT(root_id,profile,kind,item_key) DO UPDATE SET
                    value=excluded.value,revision=excluded.revision,updated_at=excluded.updated_at")
                    .bind(&root).bind(profile).bind(&c.kind).bind(&c.key)
                    .bind((!c.value.is_null()).then(|| c.value.to_string()))
                    .bind(revision).bind(at).execute(&mut *tx).await?;
                if c.value.is_null()
                    && matches!(
                        c.kind.as_str(),
                        "history" | "episode" | "follow" | "favorite"
                    )
                {
                    sqlx::query("DELETE FROM sync_personal_vod WHERE root_id=? AND profile=? AND item_key=?
                        AND NOT EXISTS(SELECT 1 FROM sync_personal_items i WHERE i.root_id=sync_personal_vod.root_id
                        AND i.profile=sync_personal_vod.profile AND i.item_key=sync_personal_vod.item_key
                        AND i.kind IN ('history','episode','follow','favorite') AND i.value IS NOT NULL)")
                        .bind(&root).bind(profile).bind(&c.key).execute(&mut *tx).await?;
                }
                applied.push(Item {
                    kind: c.kind.clone(),
                    key: c.key.clone(),
                    value: c.value.clone(),
                    revision,
                    updated_at: at,
                });
            }
            if inserted {
                let count: i64 = sqlx::query_scalar(
                    "SELECT COUNT(*) FROM sync_personal_items WHERE root_id=? AND profile=?",
                )
                .bind(&root)
                .bind(profile)
                .fetch_one(&mut *tx)
                .await?;
                if count > 50_000 {
                    return Err(Fault::Full);
                }
            }
            if revision != me.revision {
                sqlx::query(
                    "UPDATE sync_personal_profiles SET revision=? WHERE root_id=? AND id=?",
                )
                .bind(revision)
                .bind(&root)
                .bind(profile)
                .execute(&mut *tx)
                .await?;
            }
            Reply::Saved { applied, conflicts }
        }
    };
    action.check_reply(&reply)?;
    if service.vision_shutdown().is_cancelled() {
        return Err(Fault::Workspace);
    }
    tx.commit().await?;
    Ok(reply)
}
