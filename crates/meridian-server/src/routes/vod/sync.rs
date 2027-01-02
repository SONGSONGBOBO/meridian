//! The catalogue registry projects actual workspace rows only. Built-in
//! collections are import templates, never separate enabled sources.
mod inline;
#[cfg(test)]
mod tests;

use super::{
    catalog, collection,
    sources::{self, Config, Content, Origin, Source},
    sync_public, Vod, MAX_BYTES,
};
use crate::sync::adapters::Item;
use meridian_core::{AppService, CoreError};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::VecDeque,
    sync::{Mutex, OnceLock},
};

const INVALID: &str = "请使用无凭据的公开 HTTPS 影视源和简短名称";

fn config(payload: &Value) -> Result<Config, String> {
    let fields = payload.as_object().ok_or(INVALID)?;
    let name = payload["name"].as_str().ok_or(INVALID)?;
    let kind = payload["type"].as_str().ok_or(INVALID)?;
    if fields.len() != 4 || payload["kind"] != "vod" || !sync_public::text(name, 64) {
        return Err(INVALID.into());
    }
    let url = match kind {
        "inline" if fields.contains_key("list") => "",
        "subscription" | "cms" | "xml" => payload["url"].as_str().ok_or(INVALID)?,
        _ => return Err(INVALID.into()),
    };
    let mut cfg: Config =
        serde_json::from_value(json!({"name":name,"kind":kind,"url":url})).map_err(|_| INVALID)?;
    // An exact pinned query and the locally compiled media hosts may be
    // used together. A peer cannot add a query or grant new host exceptions.
    if let Some(template) = collection::find(&cfg) {
        cfg.hosts = template.hosts();
    } else if kind != "inline" && !sync_public::address(url) {
        return Err(INVALID.into());
    }
    cfg.validate().map_err(|_| INVALID)?;
    Ok(cfg)
}

pub(crate) fn validate(payload: &Value) -> Result<(), String> {
    let cfg = config(payload)?;
    if cfg.kind == "inline" {
        inline::validate(&payload["list"], &cfg)?;
    }
    Ok(())
}

fn failure(error: CoreError) -> String {
    match error {
        CoreError::Conflict(s) | CoreError::BadRequest(s) => s,
        CoreError::NotFound(_) => "影视源已变更或删除，请刷新后重试".into(),
        _ => "无法读写本机影视源".into(),
    }
}

fn project(c: &Config, snapshot: Option<&str>) -> Result<Value, String> {
    if c.lan {
        return Err("内网影视源仅可在本机使用或代理共享".into());
    }
    let mut payload = json!({"kind":"vod","type":c.kind,"name":c.name});
    if c.kind == "inline" {
        payload["list"] = inline::read(snapshot.ok_or(INVALID)?)?;
    } else {
        // Never transfer upstream responses, even for a cached home page.
        payload["url"] = json!(c.url);
    }
    validate(&payload)?;
    Ok(payload)
}

async fn definition(vod: &Vod, source: &Source) -> Result<Value, String> {
    if source.config.kind != "inline" || source.config.lan {
        return project(&source.config, None);
    }
    let snapshot = vod
        .snapshot(&source.id, &source.version)
        .await
        .map_err(failure)?;
    let config = source.config.clone();
    tokio::task::spawn_blocking(move || project(&config, Some(&snapshot)))
        .await
        .map_err(|_| "无法检查本机片单")?
}

fn version(payload: &Value) -> String {
    // Playback revisions include local grants and upstream snapshot refreshes.
    // Neither should put a subscription in conflict or hide a new replica.
    let bytes = serde_json::to_vec(&(
        &payload["name"],
        &payload["type"],
        payload.get("list").unwrap_or(&payload["url"]),
    ))
    .expect("serializable VOD definition");
    format!("{:x}", Sha256::digest(bytes))
}

type Assessment = Result<String, String>;

async fn assess(vod: &Vod, source: &Source) -> Result<Assessment, String> {
    if source.config.kind != "inline" || source.config.lan {
        return Ok(project(&source.config, None).map(|v| version(&v)));
    }
    // A workspace can contain 48 MiB of local documents. Inspect each
    // immutable revision once for listing, never cache a payload or use a
    // cached decision to authorize an export.
    type Assessments = Mutex<VecDeque<(String, Assessment)>>;
    static CACHE: OnceLock<Assessments> = OnceLock::new();
    let cache = CACHE.get_or_init(Default::default);
    let key = format!(
        "{}/{}/{}",
        vod.svc.workspace_id(),
        source.id,
        source.version
    );
    {
        let recent = cache.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((_, result)) = recent.iter().find(|(k, _)| *k == key) {
            return Ok(result.clone());
        }
    }
    // A transient read failure must not be cached or trigger withdrawal of
    // a valid publication. Only a completed policy check can mark it blocked.
    let snapshot = vod
        .snapshot(&source.id, &source.version)
        .await
        .map_err(failure)?;
    let config = source.config.clone();
    let result =
        tokio::task::spawn_blocking(move || project(&config, Some(&snapshot)).map(|v| version(&v)))
            .await
            .map_err(|_| "无法检查本机片单")?;
    let mut recent = cache.lock().unwrap_or_else(|e| e.into_inner());
    recent.push_front((key, result.clone()));
    recent.truncate(256);
    Ok(result)
}

fn item(source: &Source, assessment: Assessment) -> Item {
    let c = &source.config;
    let (version, blocked) = match assessment {
        Ok(version) => (version, None),
        Err(reason) => (source.version.clone(), Some(reason)),
    };
    Item {
        kind: "vod".into(),
        id: source.id.clone(),
        name: if sync_public::text(&c.name, 64) {
            c.name.clone()
        } else {
            "影视源".into()
        },
        version,
        count: if c.cms() {
            1
        } else {
            source.count.max(0) as usize
        },
        enabled: c.enabled,
        blocked,
        proxy: c.enabled && c.share == "all",
        health: source.error.then(|| "上次更新失败，已保留本机片单".into()),
    }
}

pub(crate) async fn list(svc: &AppService) -> Result<Vec<Item>, String> {
    let vod = Vod::new(svc);
    let mut result = Vec::new();
    for source in vod.sources().await.map_err(failure)? {
        result.push(item(&source, assess(&vod, &source).await?));
    }
    Ok(result)
}

pub(crate) async fn export(svc: &AppService, id: &str) -> Result<Value, String> {
    let vod = Vod::new(svc);
    let source = vod.source(id).await.map_err(failure)?;
    definition(&vod, &source).await
}

pub(crate) async fn check(value: &Value) -> Result<String, String> {
    validate(value)?;
    let cfg = config(value)?;
    let inline = cfg.kind == "inline";
    let text = inline.then(|| value["list"].to_string());
    sources::prepare(&cfg, text)
        .await
        .map_err(|_| "当前电脑无法读取有效影视目录，请检查网络和接口")?;
    Ok(if inline {
        "本机已验证片单结构，未访问视频地址"
    } else {
        "已在本机获取并解析影视目录"
    }
    .into())
}

pub(crate) async fn apply(
    svc: &AppService,
    id: Option<&str>,
    expected: Option<&str>,
    mut payload: Value,
) -> Result<Item, String> {
    validate(&payload)?;
    let mut cfg = config(&payload)?;
    if cfg.kind != "inline" {
        payload["url"] = json!(cfg.url);
    }
    let next = version(&payload);
    let vod = Vod::new(svc);
    let mut keep_snapshot = false;
    let old = match (id, expected) {
        (None, None) => None,
        (Some(id), Some(expected)) if !id.is_empty() && !expected.is_empty() => {
            let previous = vod.source(id).await.map_err(failure)?;
            let current = definition(&vod, &previous).await?;
            if version(&current) != expected {
                return Err("影视源已变更，请刷新后重试".into());
            }
            if expected == next {
                return Ok(item(&previous, Ok(next)));
            }
            // A rename should not rewrite the original text file, drop
            // local health, or contact an otherwise unchanged subscription.
            keep_snapshot = current["type"] == payload["type"]
                && current.get("url") == payload.get("url")
                && current.get("list") == payload.get("list");
            let local = &previous.config;
            cfg.priority = local.priority;
            cfg.enabled = local.enabled;
            cfg.share.clone_from(&local.share);
            cfg.devices.clone_from(&local.devices);
            cfg.hosts.clone_from(&local.hosts);
            cfg.validate().map_err(|_| INVALID)?;
            Some(previous)
        }
        _ => return Err("请确认本机影视源版本".into()),
    };
    if let Some(previous) = old.as_ref().filter(|_| keep_snapshot) {
        let snap = vod
            .snapshot(&previous.id, &previous.version)
            .await
            .map_err(failure)?;
        let saved = vod
            .save(
                Some(previous),
                &cfg,
                Content::Unchanged(&snap),
                Origin::Sync,
            )
            .await
            .map_err(failure)?;
        return Ok(item(&saved, Ok(next)));
    }
    // Do not make an upstream request for a known collision. The same
    // predicate is checked again under the write lock after preparation.
    if cfg.kind != "inline"
        && vod.sources().await.map_err(failure)?.iter().any(|s| {
            Some(s.id.as_str()) != id
                && (s.config.name == cfg.name
                    || (s.config.kind == cfg.kind && s.config.url == cfg.url))
        })
    {
        return Err("本机已有同名或相同的影视源".into());
    }
    // Fetch subscriptions and CMS previews on this node through the
    // ordinary bounded transport before replacing the working snapshot.
    let text = (cfg.kind == "inline").then(|| payload["list"].to_string());
    let data = sources::prepare(&cfg, text)
        .await
        .map_err(|_| "本机未能验证影视源，原有片单未更改")?;
    let saved = vod
        .save(old.as_ref(), &cfg, Content::Checked(&data), Origin::Sync)
        .await
        .map_err(failure)?;
    Ok(item(&saved, Ok(next)))
}
