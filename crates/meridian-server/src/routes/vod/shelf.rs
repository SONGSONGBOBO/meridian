//! Private favourites, follows, episode availability and viewing positions.
//! A saved item keeps catalogue identity, never a playback link, device token
//! or poster address. Reopen against current grants and resolve URLs anew.
use super::{
    bad, busy,
    catalog::{self, Film},
    client_id, gone, host, now,
    search::{self, Book, Ref},
    sources::{self, Source},
    Result, Service, Vod,
};
use crate::error::{ApiJson, ApiResult};
use crate::sync::personal::vod::Index;
use axum::{extract::Extension, Json};
use meridian_core::{models::ClientIdentity, AppService, CoreError};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::BTreeSet, time::Duration};

pub(super) async fn init(svc: &AppService) -> Result<()> {
    let db = svc.pool();
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS vod_shelf(
        root TEXT NOT NULL,viewer TEXT NOT NULL,uid TEXT NOT NULL,primary_source TEXT NOT NULL,
        body TEXT NOT NULL,pinned INTEGER NOT NULL,changed INTEGER NOT NULL,
        PRIMARY KEY(root,viewer,uid),
        FOREIGN KEY(root,primary_source) REFERENCES vod_sources(root,id) ON DELETE CASCADE)",
    )
    .execute(db)
    .await?;
    Ok(())
}
#[derive(Serialize, Deserialize, Clone, PartialEq)]
pub(super) struct Link {
    source: String,
    key: String,
    uid: String,
    title: String,
    year: String,
    area: String,
    language: String,
    edition: String,
}
impl Link {
    pub fn from_film(s: &Source, f: &Film) -> Self {
        Self {
            source: s.id.clone(),
            key: f.key.clone(),
            uid: search::stable(&s.id, f),
            title: f.name.clone(),
            year: f.year.clone(),
            area: f.area.clone(),
            language: f.language.clone(),
            edition: f.edition.clone(),
        }
    }
    async fn restore(&self, v: &Vod, w: &ClientIdentity) -> Result<(Ref, Source, Film)> {
        let s = v.source(&self.source).await?;
        if !s.allowed(w) {
            return Err(gone());
        }
        let reference = Ref {
            key: s.id.clone(),
            version: s.version.clone(),
        };
        let data = if s.config.cms() {
            // Only use identifiers that came from a previously authorized result.
            let loaded = if self.key.is_empty() {
                s.config.fetch_cms(&self.title, 1, None).await
            } else {
                s.config.fetch_cms("", 1, Some(&self.key)).await
            };
            loaded?
        } else {
            let raw = v.snapshot(&s.id, &s.version).await?;
            sources::parse(raw, s.config.kind.clone(), false).await?
        };
        let mut found = None;
        for mut f in data.rows {
            if self.key != f.key || catalog::norm(&f.name) != catalog::norm(&self.title) {
                continue;
            }
            f.filter(&s.config);
            if !f.episodes.values().any(|e| !e.lines.is_empty()) {
                continue;
            }
            if self == &Self::from_film(&s, &f) {
                if found.is_some() {
                    return Err(bad("发现多个相同版本，请重新搜索后选择"));
                }
                found = Some(f)
            }
        }
        reference.current(v, w).await?;
        Ok((
            reference,
            s,
            found.ok_or_else(|| bad("收藏的版本已变更或暂无线路，请重新搜索"))?,
        ))
    }
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Position {
    index: usize,
    seconds: f64,
    duration: f64,
    finished: bool,
    updated: i64,
}
#[derive(Serialize, Deserialize)]
struct Saved {
    links: Vec<Link>,
    favorite: bool,
    following: bool,
    watched: BTreeSet<usize>,
    known: BTreeSet<usize>,
    active: BTreeSet<usize>,
    unread: BTreeSet<usize>,
    position: Option<Position>,
    changed: i64,
    checked: i64,
}
fn numbers(book: &Book) -> BTreeSet<usize> {
    book.episodes
        .iter()
        .enumerate()
        .filter(|(_, part)| !part.lines.is_empty())
        .map(|(i, _)| i + 1)
        .collect()
}
impl Saved {
    fn new(book: &Book) -> Self {
        let active = numbers(book);
        Self {
            links: book.links.clone(),
            favorite: false,
            following: false,
            watched: BTreeSet::new(),
            known: active.clone(),
            active,
            unread: BTreeSet::new(),
            position: None,
            changed: now(),
            checked: now(),
        }
    }
    fn view(&self) -> Value {
        let primary = &self.links[0];
        json!({"uid":primary.uid,"title":primary.title,"edition":primary.edition,"year":primary.year,"area":primary.area,
            "language":primary.language,"favorite":self.favorite,"following":self.following,"watched":self.watched,
            "sourceIds":self.links.iter().map(|link|link.source.as_str()).collect::<Vec<_>>(),
            "newEpisodes":self.unread,"available":self.active.len(),"position":self.position,"changedAt":self.changed,"checkedAt":self.checked})
    }
    fn observe(&mut self, available: BTreeSet<usize>) {
        if self.following {
            self.unread.extend(available.difference(&self.known));
            self.unread.retain(|n| available.contains(n));
        }
        self.known.extend(&available);
        self.active = available;
        self.checked = now();
    }
    fn change(&mut self, book: &Book, q: &Mark) -> Result<()> {
        let episode = || {
            let index = q.index.ok_or_else(|| bad("缺少分集编号"))?;
            if book.episodes.get(index).is_none_or(|e| e.lines.is_empty()) {
                return Err(bad("分集不存在"));
            }
            Ok(index + 1)
        };
        match q.action.as_str() {
            "favorite" => self.favorite = q.value,
            "follow" => {
                if self.following != q.value {
                    self.known = numbers(book);
                    self.unread.clear();
                }
                self.following = q.value;
            }
            "watched" => {
                let n = episode()?;
                if q.value {
                    self.watched.insert(n);
                    self.unread.remove(&n);
                } else {
                    self.watched.remove(&n);
                }
                if self
                    .position
                    .as_ref()
                    .is_some_and(|p| p.index + 1 == n && p.finished != q.value)
                {
                    self.position = None;
                }
            }
            "read" => self.unread.clear(),
            "progress" => {
                let n = episode()?;
                if !(q.duration > 0.
                    && q.duration < 86400.
                    && q.seconds >= 0.
                    && q.seconds <= q.duration + 1.)
                {
                    return Err(bad("进度信息无效"));
                }
                if q.finished {
                    self.watched.insert(n);
                }
                self.unread.remove(&n);
                self.position = Some(Position {
                    index: n - 1,
                    seconds: q.seconds,
                    duration: q.duration,
                    finished: q.finished,
                    updated: chrono::Utc::now().timestamp_millis(),
                });
            }
            "clearProgress" => {
                self.position = None;
                self.watched.clear()
            }
            _ => return Err(bad("未知的影视记录操作")),
        }
        self.changed = now();
        Ok(())
    }
}
fn viewer(w: &ClientIdentity) -> Result<String> {
    if !host(w) && w.device_id.is_none() {
        return Err(CoreError::forbidden("请使用配对设备保存个人影视记录"));
    }
    Ok(client_id(w))
}
async fn saved(v: &Vod, w: &ClientIdentity, uid: &str) -> Result<Option<Saved>> {
    let val: Option<String> =
        sqlx::query_scalar("SELECT body FROM vod_shelf WHERE root=? AND viewer=? AND uid=?")
            .bind(v.root().await?)
            .bind(viewer(w)?)
            .bind(uid)
            .fetch_optional(v.svc.pool())
            .await?;
    Ok(val.as_deref().map(serde_json::from_str).transpose()?)
}
pub(super) async fn current(v: &Vod, w: &ClientIdentity, b: &Book) -> Result<Value> {
    if viewer(w).is_err() {
        return Ok(Value::Null);
    }
    if let Some(s) = saved(v, w, &b.links[0].uid).await? {
        // Don't expose names or identifiers of a formerly shared secondary source.
        if s.links == b.links {
            return Ok(s.view());
        }
    }
    Ok(Value::Null)
}
async fn write(v: &Vod, w: &ClientIdentity, book: &Book, change: Option<&Mark>) -> Result<Value> {
    let root = v.root().await?;
    let viewer = viewer(w)?;
    let primary = book.links.first().ok_or_else(gone)?;
    let mut tx = v.svc.pool().begin_with("BEGIN IMMEDIATE").await?;
    for r in &book.refs {
        let valid: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM vod_sources WHERE root=? AND id=? AND version=?)",
        )
        .bind(root)
        .bind(&r.key)
        .bind(&r.version)
        .fetch_one(&mut *tx)
        .await?;
        if !valid {
            return Err(gone());
        }
    }
    let current: Option<String> =
        sqlx::query_scalar("SELECT body FROM vod_shelf WHERE root=? AND viewer=? AND uid=?")
            .bind(root)
            .bind(&viewer)
            .bind(&primary.uid)
            .fetch_optional(&mut *tx)
            .await?;
    if current.is_none() && change.is_none() {
        return Err(gone());
    }
    let mut s = if let Some(raw) = current {
        serde_json::from_str::<Saved>(&raw)?
    } else {
        Saved::new(book)
    };
    if s.links.first() != Some(primary) {
        return Err(bad("同名条目的版本有变化，请先移除旧记录"));
    }
    if s.links != book.links {
        if change.is_none() {
            return Err(gone());
        }
        // An explicit re-selection is a new baseline, not a publication event.
        s.links = book.links.clone();
        s.known = numbers(book);
        s.unread.clear();
    }
    s.observe(numbers(book));
    if let Some(mark) = change {
        s.change(book, mark)?;
    }
    let pinned = s.favorite || s.following;
    if !pinned && s.watched.is_empty() && s.position.is_none() {
        sqlx::query("DELETE FROM vod_shelf WHERE root=? AND viewer=? AND uid=?")
            .bind(root)
            .bind(&viewer)
            .bind(&primary.uid)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        return Ok(Value::Null);
    }
    sqlx::query("INSERT INTO vod_shelf(root,viewer,uid,primary_source,body,pinned,changed)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT(root,viewer,uid) DO UPDATE SET body=excluded.body,pinned=excluded.pinned,changed=excluded.changed")
        .bind(root).bind(&viewer).bind(&primary.uid).bind(&primary.source).bind(serde_json::to_string(&s)?)
        .bind(pinned).bind(s.changed).execute(&mut *tx).await?;
    if pinned {
        let count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM vod_shelf WHERE root=? AND viewer=? AND pinned=1",
        )
        .bind(root)
        .bind(&viewer)
        .fetch_one(&mut *tx)
        .await?;
        if count > 200 {
            return Err(bad("最多收藏和追剧 200 部作品，请先整理已有记录"));
        }
    } else {
        sqlx::query("DELETE FROM vod_shelf WHERE rowid IN (SELECT rowid FROM vod_shelf WHERE root=? AND viewer=? AND pinned=0 ORDER BY changed DESC,rowid DESC LIMIT -1 OFFSET 150)")
            .bind(root).bind(&viewer).execute(&mut *tx).await?;
    }
    tx.commit().await?;
    Ok(s.view())
}
pub(super) async fn list(
    Extension(v): Extension<Service>,
    Extension(w): Extension<ClientIdentity>,
    index: Index,
) -> ApiResult<Value> {
    let Ok(owner) = viewer(&w) else {
        return Ok(Json(json!({"enabled":false,"items":[]})));
    };
    let rows: Vec<String> = if index.active() {
        index.read(None).await?
    } else {
        sqlx::query_scalar(
            "SELECT body FROM vod_shelf WHERE root=? AND viewer=? ORDER BY changed DESC,rowid DESC",
        )
        .bind(v.root().await?)
        .bind(owner)
        .fetch_all(v.svc.pool())
        .await
        .map_err(CoreError::from)?
    };
    let sources = v.sources().await?;
    let mut items = Vec::new();
    for raw in rows {
        let s: Saved = serde_json::from_str(&raw).map_err(CoreError::from)?;
        if !s.links.is_empty()
            && s.links
                .iter()
                .all(|r| sources.iter().any(|a| a.id == r.source && a.allowed(&w)))
        {
            items.push(s.view())
        }
    }
    Ok(Json(json!({"enabled":true,"items":items})))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Mark {
    id: String,
    action: String,
    #[serde(default)]
    value: bool,
    index: Option<usize>,
    #[serde(default)]
    seconds: f64,
    #[serde(default)]
    duration: f64,
    #[serde(default)]
    finished: bool,
}
pub(super) async fn mark(
    Extension(v): Extension<Service>,
    Extension(w): Extension<ClientIdentity>,
    index: Index,
    ApiJson(q): ApiJson<Mark>,
) -> ApiResult<Value> {
    let book = v.series.get(&q.id, Some(&w))?;
    book.current(&v, &w).await?;
    if index.active() {
        // Catalogues never take a title, source id, URL or user id from the
        // client. Personal flags and positions belong to the versioned ledger.
        if q.action != "index" {
            return Err(bad("请通过个人同步保存进度").into());
        }
        let uid = &book.links.first().ok_or_else(gone)?.uid;
        let previous = indexed(&index, uid).await?;
        let mut item = previous
            .filter(|s| s.links == book.links)
            .unwrap_or_else(|| Saved::new(&book));
        item.following = true;
        item.observe(numbers(&book));
        if q.value {
            item.unread.clear();
        }
        index
            .remember(uid, serde_json::to_string(&item).map_err(CoreError::from)?)
            .await?;
        return Ok(Json(json!({"item":item.view()})));
    }
    Ok(Json(json!({"item":write(&v,&w,&book,Some(&q)).await?})))
}

async fn indexed(index: &Index, uid: &str) -> Result<Option<Saved>> {
    let mut rows = index.read(Some(uid)).await?;
    let record: Option<Saved> = rows
        .pop()
        .map(|raw| serde_json::from_str(&raw))
        .transpose()?;
    Ok(record.filter(|s| s.links.first().is_some_and(|link| link.uid == uid)))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Revisit {
    uid: String,
    #[serde(default)]
    check_only: bool,
}
pub(super) async fn revisit(
    Extension(v): Extension<Service>,
    Extension(w): Extension<ClientIdentity>,
    index: Index,
    ApiJson(q): ApiJson<Revisit>,
) -> ApiResult<Value> {
    let _permit = v.queries.try_acquire().map_err(|_| busy())?;
    let mut s = if index.active() {
        indexed(&index, &q.uid).await?
    } else {
        saved(&v, &w, &q.uid).await?
    }
    .ok_or_else(gone)?;
    if s.links.is_empty() || s.links.len() > catalog::MAX_GROUPS {
        return Err(gone().into());
    }
    let mut loaded = Vec::new();
    let sources = v.sources().await?;
    if !s
        .links
        .iter()
        .all(|r| sources.iter().any(|a| a.id == r.source && a.allowed(&w)))
    {
        return Err(gone().into());
    }
    tokio::time::timeout(Duration::from_secs(30), async {
        for link in &s.links {
            loaded.push(link.restore(&v, &w).await?)
        }
        Ok::<_, CoreError>(())
    })
    .await
    .map_err(|_| bad("检查更新超时"))??;
    let mut out = search::present(&v, &w, loaded).await?;
    let id = out["id"].as_str().ok_or_else(gone)?;
    let book = v.series.get(id, Some(&w))?;
    let item = if index.active() {
        if s.links != book.links {
            return Err(gone().into());
        }
        book.current(&v, &w).await?;
        s.observe(numbers(&book));
        index
            .remember(&q.uid, serde_json::to_string(&s).map_err(CoreError::from)?)
            .await?;
        s.view()
    } else {
        write(&v, &w, &book, None).await?
    };
    if q.check_only {
        v.series.stop(id, &w);
        if let Some(poster) = out["poster"].as_str() {
            v.hits.stop(poster, &w)
        }
        return Ok(Json(json!({"item":item})));
    }
    out["saved"] = item;
    Ok(Json(out))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Remove {
    uid: String,
}
pub(super) async fn forget(
    Extension(v): Extension<Service>,
    Extension(w): Extension<ClientIdentity>,
    index: Index,
    ApiJson(q): ApiJson<Remove>,
) -> ApiResult<Value> {
    if index.active() {
        return Err(bad("请通过个人同步移除个人记录").into());
    }
    sqlx::query("DELETE FROM vod_shelf WHERE root=? AND viewer=? AND uid=?")
        .bind(v.root().await?)
        .bind(viewer(&w)?)
        .bind(q.uid)
        .execute(v.svc.pool())
        .await
        .map_err(CoreError::from)?;
    Ok(Json(json!({"removed":true})))
}
