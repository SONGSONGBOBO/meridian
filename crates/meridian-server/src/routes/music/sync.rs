//! Public provider definitions only. Credentials and device grants belong
//! to the receiving workspace, including when a previous version is restored.
use super::{
    sources::{Settings, Source, Write},
    sync_public, Music,
};
use crate::sync::adapters::Item;
use meridian_core::{AppService, CoreError};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const INVALID: &str = "请使用无凭据的公开 HTTPS 音乐接口和简短名称";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Definition<'a> {
    kind: &'a str,
    #[serde(rename = "type")]
    provider: &'a str,
    name: &'a str,
    endpoint: &'a str,
}

fn settings(payload: &Value) -> Result<Settings, String> {
    let def = Definition::deserialize(payload).map_err(|_| INVALID)?;
    if !payload.is_object()
        || def.kind != "music"
        || !sync_public::text(def.name, 50)
        || !sync_public::address(def.endpoint)
    {
        return Err(INVALID.into());
    }
    let mut d = Settings {
        name: def.name.to_owned(),
        kind: def.provider.to_owned(),
        endpoint: def.endpoint.to_owned(),
        enabled: def.provider == "catalog",
        ..Settings::default()
    };
    d.normalize().map_err(|_| INVALID)?;
    // Local Jamendo edits supply only a key. Reject an impostor endpoint
    // on the wire instead of silently substituting the built-in address.
    if d.kind == "jamendo" && d.endpoint != def.endpoint {
        return Err(INVALID.into());
    }
    Ok(d)
}

pub(crate) fn validate(payload: &Value) -> Result<(), String> {
    settings(payload).map(drop)
}

pub(super) fn definition(source: &Source) -> Result<Value, String> {
    let c = &source.config;
    if !c.key.is_empty() && (c.name.contains(&c.key) || c.endpoint.contains(&c.key)) {
        return Err(INVALID.into());
    }
    let payload = json!({
        "kind": "music", "type": c.kind, "name": c.name, "endpoint": c.endpoint
    });
    validate(&payload)?;
    Ok(payload)
}

pub(super) fn version(source: &Source) -> String {
    // A media revision survives renames and can change when local access is
    // granted. Only portable edits should create subscription conflicts.
    let c = &source.config;
    let bytes = serde_json::to_vec(&(&c.name, &c.kind, &c.endpoint))
        .expect("serializable provider definition");
    format!("{:x}", Sha256::digest(bytes))
}

fn item(source: &Source) -> Item {
    let c = &source.config;
    let blocked = definition(source).err();
    Item {
        kind: "music".into(),
        id: c.id.clone(),
        name: if blocked.is_some()
            && (!sync_public::text(&c.name, 50) || !c.key.is_empty() && c.name.contains(&c.key))
        {
            "音乐源".into()
        } else {
            c.name.clone()
        },
        version: if blocked.is_some() {
            source.revision.clone()
        } else {
            version(source)
        },
        count: 1,
        enabled: c.enabled,
        blocked,
        // A separate per-member proxy grant is not an all-device grant.
        proxy: c.enabled && c.shared && !source.needs_key,
        health: source.needs_key.then(|| "需在本机填写密钥".into()),
    }
}

fn failure(error: CoreError) -> String {
    match error {
        CoreError::BadRequest(s) | CoreError::Conflict(s) | CoreError::NotFound(s) => s,
        _ => "无法读写本机音乐源".into(),
    }
}

pub(crate) async fn list(svc: &AppService) -> Result<Vec<Item>, String> {
    let music = Music::runtime(svc);
    let _guard = music.changes.lock().await;
    let sources = music.sources(svc, true).await.map_err(failure)?;
    Ok(sources.iter().map(item).collect())
}

pub(crate) async fn export(svc: &AppService, id: &str) -> Result<Value, String> {
    let music = Music::runtime(svc);
    let _guard = music.changes.lock().await;
    let sources = music.sources(svc, true).await.map_err(failure)?;
    let source = sources
        .iter()
        .find(|s| s.config.id == id)
        .ok_or("音乐源已删除")?;
    definition(source)
}

pub(crate) async fn check(value: &Value) -> Result<String, String> {
    let config = settings(value)?;
    if config.kind != "catalog" {
        return Ok("接口格式有效，需要在本机填写凭据后测试".into());
    }
    let temporary = Source {
        config,
        revision: uuid::Uuid::new_v4().to_string(),
        needs_key: false,
    };
    Music::new()
        .browse(&temporary, super::provider::Search::default())
        .await
        .map_err(|_| "当前电脑无法读取该音乐目录")?;
    Ok("已在本机获取并解析音乐目录".into())
}

pub(crate) async fn apply(
    svc: &AppService,
    id: Option<&str>,
    expected: Option<&str>,
    payload: Value,
) -> Result<Item, String> {
    validate(&payload)?;
    let mut d = settings(&payload)?;
    let mode = match (id, expected) {
        (None, None) => Write::Import,
        (Some(id), Some(expected)) if !id.is_empty() && !expected.is_empty() => {
            d.id = id.to_owned();
            Write::Replace(expected)
        }
        _ => return Err("请确认本机音乐源版本".into()),
    };
    let music = Music::runtime(svc);
    let saved = music.persist(svc, d, mode).await.map_err(failure)?;
    Ok(item(&saved))
}

#[cfg(test)]
mod tests;
