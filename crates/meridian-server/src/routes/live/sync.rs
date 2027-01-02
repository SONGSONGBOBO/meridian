//! One portable definition per local live / EPG source. The storage record
//! also owns access grants, record jobs and host settings and never leaves it.
mod policy;
#[cfg(test)]
mod tests;

use super::{
    bad,
    catalog::{station_key, Book, Source},
    playlist::{Entry, Programme},
    sources::{self, Options, Payload},
    Live,
};
use crate::sync::adapters::Item;
use meridian_core::{AppService, CoreError};
use policy::{INVALID, LARGE, MAX_BYTES, PRIVATE};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeSet, HashMap, HashSet},
    sync::Mutex,
};

type Result<T> = std::result::Result<T, String>;
const STALE: &str = "本机来源已更改或删除，请刷新后重试";
const DUPLICATE: &str = "本机已有同名或相同地址的来源，请先处理冲突";
const READ: &str = "读取本机直播来源失败";
const WRITE: &str = "无法保存直播来源，请检查本机容量、来源数量和版本后重试";

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Definition {
    schema: u8,
    kind: String,
    #[serde(rename = "type")]
    source_type: String,
    name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    url: String,
    #[serde(default)]
    refresh_hours: u32,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    lines: Vec<Entry>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    edited_stations: BTreeSet<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    programmes: Vec<Programme>,
}

// The playlist codec and stored catalogue accept legacy fields. A peer must
// use only the current wire fields, including within arrays.
pub(crate) fn validate(payload: &Value) -> Result<()> {
    if !payload.is_object() {
        return Err(INVALID.into());
    }
    for (field, allowed) in [
        (
            "lines",
            &[
                "name", "number", "tvgId", "group", "url", "label", "logo", "catchup",
            ][..],
        ),
        (
            "programmes",
            &["tvgId", "title", "description", "start", "end"][..],
        ),
    ] {
        if let Some(rows) = payload.get(field).and_then(Value::as_array) {
            if rows.iter().any(|v| {
                !v.as_object()
                    .is_some_and(|obj| obj.keys().all(|k| allowed.contains(&k.as_str())))
            }) {
                return Err(INVALID.into());
            }
        }
    }
    let data = Definition::deserialize(payload).map_err(|_| INVALID)?;
    if payload
        .get("editedStations")
        .and_then(Value::as_array)
        .is_some_and(|v| v.len() != data.edited_stations.len())
    {
        return Err(INVALID.into());
    }
    data.check()?;
    data.version().map(drop)
}

fn kind(source: &Source) -> &'static str {
    if source.kind == "guide" {
        "guide"
    } else {
        "live"
    }
}

type Rows<'a> = Vec<(&'a str, &'a Entry)>;
fn rows<'a>(book: &'a Book, sid: &str) -> Rows<'a> {
    book.channels
        .iter()
        .flat_map(|c| {
            c.lines
                .iter()
                .filter(|l| l.source_id == sid)
                .map(move |l| (c.id.as_str(), &l.entry))
        })
        .collect()
}

impl Definition {
    fn source(source: &Source, rows: &[(&str, &Entry)]) -> Result<Self> {
        if source.lan
            || source.kind == "xtream"
            || !source.username.is_empty()
            || !source.password.is_empty()
            || !policy::name(&source.name)
        {
            return Err(PRIVATE.into());
        }
        // A station merged with another local source can appear anywhere
        // in the book. Canonicalize station order, never line priority.
        let mut stations = rows
            .chunk_by(|left, right| left.0 == right.0)
            .filter(|station| {
                source.kind == "list"
                    || (!source.edited_stations.is_empty()
                        && source.edited_stations.contains(&station_key(station[0].1)))
            })
            .collect::<Vec<_>>();
        stations.sort_by_cached_key(|station| (station[0].1.number, station_key(station[0].1)));
        Ok(Self {
            schema: 1,
            kind: kind(source).into(),
            source_type: source.kind.clone(),
            name: source.name.clone(),
            url: source.url.clone(),
            refresh_hours: source.refresh_hours,
            lines: stations
                .into_iter()
                .flatten()
                .map(|(_, e)| (*e).clone())
                .collect(),
            edited_stations: source.edited_stations.clone(),
            programmes: Vec::new(),
        })
    }

    // Health, equipment permissions, local IDs and refreshed upstream caches
    // are deliberately absent, so a refresh alone cannot cause conflicts.
    fn version(&self) -> Result<String> {
        let raw = serde_json::to_vec(self).map_err(|_| INVALID)?;
        if raw.len() > MAX_BYTES {
            return Err(LARGE.into());
        }
        Ok(format!("{:x}", Sha256::digest(raw)))
    }
}

async fn load(live: &Live, source: &Source, rows: &[(&str, &Entry)]) -> Result<Definition> {
    let mut data = Definition::source(source, rows)?;
    if source.kind == "guide" && source.url.is_empty() {
        // Only imported XMLTV files carry programmes. Never include a
        // network guide's cache, another source or a different active root.
        let db = live.store().await.map_err(|_| READ)?;
        let mut tx = live.svc.pool().begin().await.map_err(|_| READ)?;
        let size: i64 = sqlx::query_scalar("SELECT COALESCE(SUM(length(CAST(programs AS BLOB))),0) FROM live_guide WHERE root_id=? AND source=?")
            .bind(&db.root_id).bind(&source.id).fetch_one(&mut *tx).await.map_err(|_| READ)?;
        if size > MAX_BYTES as i64 {
            return Err(LARGE.into());
        }
        let groups: Vec<String> = sqlx::query_scalar(
            "SELECT programs FROM live_guide WHERE root_id=? AND source=? ORDER BY tvg",
        )
        .bind(&db.root_id)
        .bind(&source.id)
        .fetch_all(&mut *tx)
        .await
        .map_err(|_| READ)?;
        tx.commit().await.map_err(|_| READ)?;
        for group in groups {
            let records: Vec<Programme> = serde_json::from_str(&group).map_err(|_| INVALID)?;
            data.programmes.extend(records);
        }
        if !live
            .book()
            .await
            .map_err(|_| READ)?
            .source(&source.id)
            .is_ok_and(|s| s.version == source.version)
        {
            return Err(STALE.into());
        }
        if data.programmes.len() != source.count {
            return Err(INVALID.into());
        }
    }
    Ok(data)
}

fn health(source: &Source) -> Option<String> {
    if !source.enabled {
        Some("已停用".into())
    } else if !source.error.is_empty() {
        Some("刷新失败，保留上次内容".into())
    } else if source.updated_at > 0 {
        Some("已载入".into())
    } else {
        None
    }
}

fn item(source: &Source, rows: &[(&str, &Entry)], version: Result<String>) -> Item {
    let count = if source.kind == "guide" {
        source.count
    } else {
        rows.iter()
            .map(|(channel, _)| channel)
            .collect::<HashSet<_>>()
            .len()
    };
    let name = if policy::name(&source.name)
        && [&source.username, &source.password]
            .iter()
            .all(|s| s.is_empty() || !source.name.contains(s.as_str()))
    {
        source.name.clone()
    } else if source.kind == "guide" {
        "节目单来源".into()
    } else {
        "直播来源".into()
    };
    let (version, blocked) = match version {
        Ok(v) => (v, None),
        Err(reason) => (source.version.clone(), Some(reason)),
    };
    Item {
        kind: kind(source).into(),
        id: source.id.clone(),
        name,
        version,
        count,
        enabled: source.enabled,
        blocked,
        proxy: source.enabled && source.share == "all",
        health: health(source),
    }
}

/// Only summaries are cached. A source write always rotates the catalogue
/// revision, including edits to a station shared between multiple sources.
#[derive(Default)]
pub(super) struct Index(Mutex<HashMap<String, (String, Item)>>);

impl Index {
    fn get(&self, source: &Source) -> Option<Item> {
        let cache = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let (rev, summary) = cache.get(&source.id)?;
        if rev != &source.version {
            return None;
        }
        let mut summary = summary.clone();
        summary.health = health(source);
        Some(summary)
    }
}

async fn inspect(live: &Live, source: &Source, rows: &[(&str, &Entry)]) -> Result<Item> {
    let version = match load(live, source, rows).await {
        Ok(data) => data.check().and_then(|_| data.version()),
        Err(e) if e == READ || e == STALE => return Err(e),
        Err(reason) => Err(reason),
    };
    let summary = item(source, rows, version);
    live.sync_index
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(source.id.clone(), (source.version.clone(), summary.clone()));
    Ok(summary)
}

pub(crate) async fn list(svc: &AppService) -> Result<Vec<Item>> {
    let live = Live::instance(svc);
    let book = live.book().await.map_err(|_| READ)?;
    live.sync_index
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .retain(|id, _| book.source(id).is_ok());
    let mut result = Vec::with_capacity(book.sources.len());
    let mut by_source = None;
    for source in &book.sources {
        if let Some(summary) = live.sync_index.get(source) {
            result.push(summary);
        } else {
            let all = by_source.get_or_insert_with(|| {
                let mut map = HashMap::<&str, Rows<'_>>::new();
                for c in &book.channels {
                    for l in &c.lines {
                        map.entry(&l.source_id).or_default().push((&c.id, &l.entry));
                    }
                }
                map
            });
            let entries = all.get(source.id.as_str()).map_or(&[][..], Vec::as_slice);
            result.push(inspect(&live, source, entries).await?);
        }
    }
    Ok(result)
}

pub(crate) async fn export(svc: &AppService, id: &str) -> Result<Value> {
    let live = Live::instance(svc);
    let book = live.book().await.map_err(|_| READ)?;
    let source = book.source(id).map_err(|_| STALE)?;
    let data = load(&live, source, &rows(&book, id)).await?;
    let payload = serde_json::to_value(data).map_err(|_| INVALID)?;
    validate(&payload)?;
    Ok(payload)
}

fn collision(book: &Book, source: &Source) -> bool {
    let name = source.name.to_lowercase();
    let address = url::Url::parse(&source.url).ok();
    book.sources.iter().any(|s| {
        s.id != source.id
            && kind(s) == kind(source)
            && (s.name.to_lowercase() == name
                || address.is_some() && url::Url::parse(&s.url).ok() == address)
    })
}

/// An explicit local check uses the same public-address policy and FFmpeg
/// bridge as normal playback. It never installs the definition.
pub(crate) async fn check(svc: &AppService, value: &Value) -> Result<String> {
    validate(value)?;
    let def: Definition = serde_json::from_value(value.clone()).map_err(|_| INVALID)?;
    let live = Live::instance(svc);
    let _slot = live
        .probes
        .try_acquire()
        .map_err(|_| "正在检测其他线路，请稍后重试")?;
    let source = Options::definition(
        Source {
            id: super::id(),
            share: "private".into(),
            enabled: true,
            ..Default::default()
        },
        def.name,
        def.source_type,
        def.url,
        def.refresh_hours,
    )
    .map_err(|_| INVALID)?;
    let rows = if source.url.is_empty() {
        if source.kind == "guide" {
            return Ok(format!("本机已验证 {} 条节目", def.programmes.len()));
        }
        sources::validate_lines(def.lines, &source, None).map_err(|_| INVALID)?
    } else {
        match live
            .payload(&source, None)
            .await
            .map_err(|_| "本机无法读取这个订阅")?
        {
            Payload::Guide(rows) => return Ok(format!("已获取并解析 {} 条节目", rows.len())),
            Payload::Lines(mut entries) => {
                entries.retain(|(e, _)| !def.edited_stations.contains(&station_key(e)));
                if !def.lines.is_empty() {
                    entries.extend(
                        sources::validate_lines(def.lines, &source, None).map_err(|_| INVALID)?,
                    );
                }
                entries
            }
        }
    };
    let count = rows.len();
    let (entry, protocol) = rows.into_iter().next().ok_or("订阅中没有可用线路")?;
    let Ok(ffmpeg) = live.ffmpeg() else {
        return Ok(format!("已检查 {count} 条线路，需安装 FFmpeg 才能检测画面"));
    };
    let line = super::catalog::Line {
        id: super::id(),
        source_id: source.id.clone(),
        protocol,
        entry,
    };
    let input = super::playback::Input::resolve(&live, &source, &line, None)
        .await
        .map_err(|_| "未能读取第一条直播线路")?;
    let bridge = input
        .bridge(&live)
        .await
        .map_err(|_| "未能连接第一条直播线路")?;
    let probe = super::engine::probe(&ffmpeg, &bridge.input)
        .await
        .map_err(|_| "本机未能解出第一条线路的视频帧，请检查网络或在直播管理中逐条检测")?;
    Ok(format!(
        "已验证第一条线路的视频帧，画面 {} × {}，共 {count} 条线路",
        probe.width, probe.height
    ))
}

pub(crate) async fn apply(
    svc: &AppService,
    id: Option<&str>,
    expected: Option<&str>,
    payload: Value,
) -> Result<Item> {
    validate(&payload)?;
    let mut data: Definition = serde_json::from_value(payload).map_err(|_| INVALID)?;
    let live = Live::instance(svc);
    let book = live.book().await.map_err(|_| READ)?;
    let (base, old) = match (id, expected) {
        (Some(sid), Some(expected)) => {
            let s = book.source(sid).map_err(|_| STALE)?;
            let current = match live.sync_index.get(s) {
                Some(summary) => summary,
                None => inspect(&live, s, &rows(&book, sid)).await?,
            };
            if current.blocked.is_some()
                || s.kind != data.source_type
                || current.version != expected
            {
                return Err(STALE.into());
            }
            (s.clone(), Some(s.version.clone()))
        }
        (None, None) => (
            Source {
                id: super::id(),
                share: "private".into(),
                enabled: true,
                ..Default::default()
            },
            None,
        ),
        _ => return Err(STALE.into()),
    };
    // SQL stores programmes in channel groups ordered by start time.
    data.programmes
        .sort_by(|a, b| (&a.tvg_id, a.start).cmp(&(&b.tvg_id, b.start)));
    let guide_version = if data.kind == "guide" {
        Some(data.version()?)
    } else {
        None
    };
    let mut source = Options::definition(
        base,
        data.name,
        data.source_type,
        data.url,
        data.refresh_hours,
    )
    .map_err(|_| INVALID)?;
    source.edited_stations = data.edited_stations;
    if collision(&book, &source) {
        return Err(DUPLICATE.into());
    }
    drop(book);

    let manual = if data.lines.is_empty() {
        Vec::new()
    } else {
        let count = data.lines.len();
        let checked = sources::validate_lines(data.lines, &source, None).map_err(|_| INVALID)?;
        if checked.len() != count {
            return Err(INVALID.into());
        }
        checked
    };
    let content = if source.url.is_empty() {
        if source.kind == "guide" {
            Payload::Guide(data.programmes)
        } else {
            Payload::Lines(manual)
        }
    } else {
        // Download only here, outside the writer lock. The ordinary live
        // loader enforces public DNS, redirect, time, byte and parser limits.
        match live
            .payload(&source, None)
            .await
            .map_err(|_| "本机无法验证公开订阅，请检查网络或来源")?
        {
            Payload::Lines(mut lines) => {
                if !source.edited_stations.is_empty() {
                    lines.retain(|(line, _)| !source.edited_stations.contains(&station_key(line)));
                    lines.extend(manual);
                }
                Payload::Lines(lines)
            }
            guide => guide,
        }
    };
    // Recheck the local nonce and collisions inside the serialized write.
    // Nothing becomes visible (including guide rows) unless all checks pass.
    live.store_source(source, old, Some(content), move |book, source| {
        if collision(book, source) {
            return Err(bad(DUPLICATE));
        }
        let rows = rows(book, &source.id);
        if source.direct && rows.iter().any(|(_, e)| policy::entry(e).is_err()) {
            return Err(bad(PRIVATE));
        }
        let version = match guide_version {
            Some(v) => v,
            None => {
                let stored = Definition::source(source, &rows).map_err(bad)?;
                stored.check().map_err(bad)?;
                stored.version().map_err(bad)?
            }
        };
        Ok(item(source, &rows, Ok(version)))
    })
    .await
    .map_err(|error| match error {
        CoreError::Conflict(_) | CoreError::NotFound(_) => STALE.into(),
        CoreError::BadRequest(reason)
            if matches!(reason.as_str(), DUPLICATE | PRIVATE | INVALID | LARGE) =>
        {
            reason
        }
        _ => WRITE.into(),
    })
}
