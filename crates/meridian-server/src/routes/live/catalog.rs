//! Persistent, root-scoped catalogue. A merged station keeps each source's
//! metadata on its own line so merging never widens the source's permissions.
use super::{
    bad, id, now,
    playlist::{Entry, Programme},
    Live, Result,
};
use meridian_core::{models::ClientIdentity, AppService, CoreError};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::SqlitePool;
use std::{
    collections::{BTreeSet, HashMap, HashSet},
    sync::Arc,
};
use tokio::sync::RwLock;

pub(super) const MAX_CHANNELS: usize = 20_000;
pub(super) const MAX_LINES: usize = 40_000;
pub(super) const MAX_RECORDINGS: usize = 512;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Settings {
    pub software: bool,
    pub encoder: String,
    pub timeshift_minutes: u32,
    #[serde(rename = "recordLimitGiB")]
    pub record_limit_gi_b: u32,
}
impl Default for Settings {
    fn default() -> Self {
        Self {
            software: false,
            encoder: "auto".into(),
            timeshift_minutes: 30,
            record_limit_gi_b: 20,
        }
    }
}
impl Settings {
    pub(super) fn validate(&self) -> Result<()> {
        if !matches!(
            self.encoder.as_str(),
            "auto" | "nvenc" | "qsv" | "amf" | "videotoolbox" | "vaapi"
        ) || !(1..=180).contains(&self.timeshift_minutes)
            || !(1..=500).contains(&self.record_limit_gi_b)
        {
            return Err(bad("请检查转码器、时移时长和录像容量上限"));
        }
        Ok(())
    }
}
#[derive(Clone, Serialize, Deserialize, Default)]
pub(super) struct Source {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub url: String,
    pub username: String,
    pub password: String,
    pub refresh_hours: u32,
    pub checked_at: i64,
    pub updated_at: i64,
    pub error: String,
    pub enabled: bool,
    pub share: String,
    pub devices: Vec<String>,
    pub direct: bool,
    pub lan: bool,
    pub count: usize,
    pub version: String,
    // Only host edits, including removed stations. Never sync the unedited
    // subscription cache, which may contain temporary provider credentials.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub edited_stations: BTreeSet<String>,
}
pub(super) fn owner(who: &ClientIdentity) -> bool {
    who.local && who.device_id.is_none()
}
pub(super) fn admin(who: &ClientIdentity) -> Result<()> {
    if owner(who) {
        Ok(())
    } else {
        Err(CoreError::forbidden("请在主机管理电视直播"))
    }
}
impl Source {
    pub fn allowed(&self, who: &ClientIdentity) -> bool {
        self.ordinary_access(who) || (self.enabled && self.group_proxy(who))
    }
    pub(super) fn group_proxy(&self, who: &ClientIdentity) -> bool {
        crate::sync::access::permits(
            if self.kind == "guide" {
                "guide"
            } else {
                "live"
            },
            &self.id,
            Some(who),
        )
    }
    fn ordinary_access(&self, who: &ClientIdentity) -> bool {
        self.enabled
            && (owner(who)
                || self.share == "all"
                || (self.share == "selected"
                    && who
                        .device_id
                        .as_ref()
                        .is_some_and(|id| self.devices.contains(id))))
    }
    pub fn view(&self) -> Value {
        json!({"id":self.id,"name":self.name,"kind":self.kind,"url":self.url,
            "refreshHours":self.refresh_hours,"updatedAt":self.updated_at,"error":self.error,
            "enabled":self.enabled,"share":self.share,"devices":self.devices,
            "direct":self.direct,"lan":self.lan,"count":self.count})
    }
}
#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Line {
    pub id: String,
    pub source_id: String,
    pub protocol: String,
    pub entry: Entry,
}
impl Line {
    pub fn name(&self, n: usize) -> String {
        if self.entry.label.is_empty() {
            format!("线路 {}", n + 1)
        } else {
            self.entry.label.clone()
        }
    }
}
#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Channel {
    pub id: String,
    pub lines: Vec<Line>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Recording {
    pub id: String,
    pub channel_id: String,
    pub line_id: String,
    pub source_id: String,
    pub title: String,
    pub start: i64,
    pub end: i64,
    pub status: String,
    pub error: String,
    #[serde(default)]
    pub actual_end: i64,
    #[serde(default)]
    pub bytes: u64,
}
impl Recording {
    pub(super) fn visible(&self, book: &Book, who: &ClientIdentity) -> bool {
        owner(who)
            || (self.status == "ready"
                && book
                    .source(&self.source_id)
                    .is_ok_and(|s| s.ordinary_access(who))
                && book.channel(&self.channel_id).is_ok_and(|c| {
                    c.lines
                        .iter()
                        .any(|l| l.id == self.line_id && l.source_id == self.source_id)
                }))
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
pub(super) struct Book {
    pub sources: Vec<Source>,
    pub channels: Vec<Channel>,
    pub recordings: Vec<Recording>,
    pub settings: Settings,
    #[serde(skip)]
    revision: i64,
    #[serde(skip)]
    index: HashMap<String, usize>,
}
fn norm(v: &str) -> String {
    v.to_lowercase().split_whitespace().collect()
}
pub(super) fn station_key(e: &Entry) -> String {
    if !e.tvg_id.is_empty() {
        format!("tvg/{}", norm(&e.tvg_id))
    } else {
        format!("name/{}", norm(&e.name))
    }
}
pub(super) fn missing() -> CoreError {
    CoreError::not_found("频道、线路或来源已不可用，请刷新频道列表")
}
impl Book {
    fn reindex(&mut self) {
        self.index = self
            .channels
            .iter()
            .enumerate()
            .map(|(n, c)| (c.id.clone(), n))
            .collect();
    }
    pub fn source(&self, id: &str) -> Result<&Source> {
        self.sources.iter().find(|s| s.id == id).ok_or_else(missing)
    }
    pub fn channel(&self, id: &str) -> Result<&Channel> {
        self.index
            .get(id)
            .and_then(|&n| self.channels.get(n))
            .filter(|c| c.id == id)
            .ok_or_else(missing)
    }
    pub fn select<'a>(
        &'a self,
        who: &ClientIdentity,
        channel_id: &str,
        line_id: &str,
    ) -> Result<(&'a Source, &'a Line)> {
        self.channel(channel_id)?
            .lines
            .iter()
            .filter(|l| line_id.is_empty() || l.id == line_id)
            .find_map(|l| {
                self.source(&l.source_id)
                    .ok()
                    .filter(|s| s.allowed(who))
                    .map(|s| (s, l))
            })
            .ok_or_else(missing)
    }
    pub fn rec(&self, id: &str) -> Result<&Recording> {
        self.recordings
            .iter()
            .find(|r| r.id == id)
            .ok_or_else(missing)
    }
    pub fn rec_mut(&mut self, id: &str) -> Result<&mut Recording> {
        self.recordings
            .iter_mut()
            .find(|r| r.id == id)
            .ok_or_else(missing)
    }
    pub fn recount(&mut self) {
        let mut counts: HashMap<&str, usize> = HashMap::new();
        for l in self.channels.iter().flat_map(|c| &c.lines) {
            *counts.entry(&l.source_id).or_default() += 1;
        }
        for s in &mut self.sources {
            if s.kind != "guide" {
                s.count = counts.get(s.id.as_str()).copied().unwrap_or_default()
            }
        }
    }
    pub fn remove_lines(&mut self, sid: &str) {
        for c in &mut self.channels {
            c.lines.retain(|l| l.source_id != sid);
        }
        self.channels.retain(|c| !c.lines.is_empty());
        self.reindex();
    }
    /// Stable channel and line IDs survive a subscription refresh. URL changes
    /// intentionally get a fresh line ID, invalidating existing stream grants.
    pub fn replace_lines(&mut self, sid: &str, entries: Vec<(Entry, String)>) -> Result<()> {
        let mut old = HashMap::new();
        let mut previous = HashMap::new();
        let mut slots = HashMap::new();
        for c in &self.channels {
            let mixed = c.lines.iter().any(|l| l.source_id != sid);
            for (i, l) in c.lines.iter().enumerate() {
                if l.source_id == sid {
                    old.insert((station_key(&l.entry), l.entry.url.clone()), l.id.clone());
                    previous.insert(station_key(&l.entry), (c.id.clone(), l.entry.number));
                    if mixed {
                        slots.entry(c.id.clone()).or_insert_with(Vec::new).push(i);
                    }
                }
            }
        }
        self.remove_lines(sid);
        let mut keys = HashMap::new();
        let mut used = HashSet::new();
        for (n, c) in self.channels.iter().enumerate() {
            for l in &c.lines {
                keys.insert(station_key(&l.entry), n);
                used.insert(l.entry.number);
            }
        }
        let mut next = 1;
        let mut seen = HashSet::new();
        for (mut entry, protocol) in entries {
            let key = station_key(&entry);
            let identity = (key.clone(), entry.url.clone());
            if !seen.insert(identity.clone()) {
                continue;
            }
            let n = if let Some(&n) = keys.get(&key) {
                n
            } else {
                let n = self.channels.len();
                let cid = previous
                    .get(&key)
                    .map(|x| x.0.clone())
                    .filter(|cid| !self.index.contains_key(cid))
                    .unwrap_or_else(id);
                self.channels.push(Channel {
                    id: cid.clone(),
                    lines: Vec::new(),
                });
                self.index.insert(cid, n);
                keys.insert(key.clone(), n);
                n
            };
            let c = &mut self.channels[n];
            if entry.number == 0 {
                let before = previous.get(&key).map(|p| p.1);
                entry.number = c
                    .lines
                    .first()
                    .map(|l| l.entry.number)
                    .or(before)
                    .unwrap_or_else(|| {
                        while used.contains(&next) {
                            next += 1
                        }
                        next
                    });
            }
            used.insert(entry.number);
            if c.lines.len() >= 128 {
                return Err(bad("同一频道最多 128 条线路，请检查频道名称和节目单 ID"));
            }
            c.lines.push(Line {
                id: old.remove(&identity).unwrap_or_else(id),
                source_id: sid.into(),
                protocol,
                entry,
            });
        }
        // Restoring one source must not promote another source to first
        // choice in a merged station. Keep the other sources in local order.
        for c in &mut self.channels {
            if let Some(positions) = slots.get(&c.id) {
                let first = c.lines.partition_point(|line| line.source_id != sid);
                for (i, line) in c.lines.split_off(first).into_iter().enumerate() {
                    let slot = positions.get(i).copied().unwrap_or(c.lines.len());
                    c.lines.insert(slot.min(c.lines.len()), line);
                }
            }
        }
        self.recount();
        Ok(())
    }
    pub fn channels_for(&self, who: &ClientIdentity) -> Vec<Value> {
        let host = owner(who);
        let sources: HashMap<&str, &Source> =
            self.sources.iter().map(|s| (s.id.as_str(), s)).collect();
        let mut out = Vec::new();
        for c in &self.channels {
            let mut lines = Vec::new();
            let mut meta = None;
            for l in &c.lines {
                let Some(&source) = sources.get(l.source_id.as_str()) else {
                    continue;
                };
                if !host && !source.allowed(who) {
                    continue;
                }
                if meta.is_none()
                    || (source.enabled && lines.iter().all(|v: &Value| v["enabled"] == false))
                {
                    meta = Some(&l.entry)
                }
                let mut v = json!({"id":l.id,"sourceId":l.source_id,"protocol":l.protocol,
                    "name":l.name(lines.len()),"enabled":source.enabled});
                if host {
                    if source.kind != "xtream" {
                        v["url"] = json!(l.entry.url);
                        v["catchup"] = json!(l.entry.catchup);
                    } else {
                        v["managed"] = json!(true);
                    }
                }
                if source.direct
                    && !source.group_proxy(who)
                    && source.kind != "xtream"
                    && source.enabled
                    && matches!(l.protocol.as_str(), "hls" | "http" | "ts" | "dash" | "flv")
                {
                    v["directUrl"] = json!(l.entry.url)
                }
                lines.push(v);
            }
            let Some(e) = meta else { continue };
            let logo = if e.logo.is_empty() {
                String::new()
            } else {
                format!("/api/live/logo/{}", c.id)
            };
            let mut value = json!({"id":c.id,"name":e.name,"group":e.group,"number":e.number,
                "tvgId":e.tvg_id,"logo":logo,"lines":lines});
            if host {
                value["logoUrl"] = json!(e.logo)
            }
            out.push(value)
        }
        out.sort_by_key(|v| v["number"].as_u64().unwrap_or_default());
        out
    }
}
pub(super) struct Store {
    pub current: RwLock<Arc<Book>>,
    pub root_id: String,
}
pub(super) enum GuideChange {
    None,
    Replace(String, Vec<Programme>),
}

async fn read_db(pool: &SqlitePool) -> Result<Book> {
    let row: Option<(i64, String)> =
        sqlx::query_as("SELECT rev, body FROM live_tv WHERE root_id=(SELECT id FROM active_root)")
            .fetch_optional(pool)
            .await?;
    if let Some((rev, body)) = row {
        let mut book: Book = serde_json::from_str(&body)?;
        book.revision = rev;
        book.reindex();
        Ok(book)
    } else {
        Ok(Book::default())
    }
}

impl Store {
    pub async fn load(svc: &AppService) -> Result<Self> {
        let pool = svc.pool();
        let root_id: String = sqlx::query_scalar("SELECT id FROM active_root")
            .fetch_one(pool)
            .await?;
        Ok(Self {
            current: RwLock::new(Arc::new(read_db(pool).await?)),
            root_id,
        })
    }
}
impl Live {
    pub async fn store(&self) -> Result<&Store> {
        self.db.get_or_try_init(|| Store::load(&self.svc)).await
    }
    pub async fn book(&self) -> Result<Arc<Book>> {
        Ok(self.store().await?.current.read().await.clone())
    }

    pub async fn edit<T>(&self, edit: impl FnOnce(&mut Book) -> Result<T>) -> Result<T> {
        self.change(GuideChange::None, edit).await
    }
    /// Serialize writes per workspace, including guide replacement. Never hold
    /// the write lock while fetching a subscription or waiting on a media job.
    pub async fn change<T>(
        &self,
        guide: GuideChange,
        edit: impl FnOnce(&mut Book) -> Result<T>,
    ) -> Result<T> {
        let db = self.store().await?;
        let _write = self.writer.lock().await;
        let pool = self.svc.pool();
        let before = self.book().await?;
        let mut book = before.as_ref().clone();
        let value = edit(&mut book)?;
        let sources_changed = !before
            .sources
            .iter()
            .map(|s| (&s.id, &s.version, &s.error))
            .eq(book.sources.iter().map(|s| (&s.id, &s.version, &s.error)));
        if book.channels.len() > MAX_CHANNELS
            || book.channels.iter().map(|c| c.lines.len()).sum::<usize>() > MAX_LINES
        {
            return Err(bad("频道库超过 2 万个频道或 4 万条线路的上限"));
        }
        book.reindex();
        let body = serde_json::to_string(&book)?;
        if body.len() > 32 * 1024 * 1024 {
            return Err(bad("频道数据超过 32 MiB，请精简订阅"));
        }
        let mut tx = pool.begin().await?;
        let result=sqlx::query("INSERT INTO live_tv(root_id,rev,body) VALUES(?,?,?) ON CONFLICT(root_id) DO UPDATE SET rev=excluded.rev,body=excluded.body WHERE rev=?")
            .bind(&db.root_id).bind(book.revision+1).bind(body).bind(book.revision).execute(&mut *tx).await?;
        if result.rows_affected() != 1 {
            tx.rollback().await?;
            *db.current.write().await = Arc::new(read_db(pool).await?);
            return Err(CoreError::conflict("频道库已由其他进程更新，请刷新后重试"));
        }
        if let GuideChange::Replace(source, entries) = guide {
            sqlx::query("DELETE FROM live_guide WHERE root_id=? AND source=?")
                .bind(&db.root_id)
                .bind(&source)
                .execute(&mut *tx)
                .await?;
            let mut groups: HashMap<&str, Vec<&Programme>> = HashMap::new();
            for p in &entries {
                groups.entry(&p.tvg_id).or_default().push(p);
            }
            for (key, mut programmes) in groups {
                programmes.sort_by_key(|p| p.start);
                sqlx::query("INSERT INTO live_guide(root_id,source,tvg,programs) VALUES(?,?,?,?)")
                    .bind(&db.root_id)
                    .bind(&source)
                    .bind(key)
                    .bind(serde_json::to_string(&programmes)?)
                    .execute(&mut *tx)
                    .await?;
            }
        }
        book.revision += 1;
        let mut published = db.current.write().await;
        tx.commit().await?;
        self.sessions.revoke_stale(&book);
        *published = Arc::new(book);
        drop(published);
        if sources_changed {
            self.svc.publish("sync-sources");
        }
        Ok(value)
    }

    pub async fn programmes(
        &self,
        book: &Book,
        who: &ClientIdentity,
        channel: &str,
    ) -> Result<Vec<Programme>> {
        let (_, line) = book.select(who, channel, "")?;
        let key = if line.entry.tvg_id.is_empty() {
            &line.entry.name
        } else {
            &line.entry.tvg_id
        };
        let db = self.store().await?;
        let mut out = Vec::new();
        let clock = now();
        for source in book
            .sources
            .iter()
            .filter(|s| s.kind == "guide" && s.allowed(who))
        {
            let row: Option<String> = sqlx::query_scalar(
                "SELECT programs FROM live_guide WHERE root_id=? AND source=? AND tvg=?",
            )
            .bind(&db.root_id)
            .bind(&source.id)
            .bind(key)
            .fetch_optional(self.svc.pool())
            .await?;
            if let Some(data) = row {
                let rows: Vec<Programme> = serde_json::from_str(&data)?;
                out.extend(
                    rows.into_iter()
                        .filter(|p| p.end >= clock - 7 * 86400 && p.start <= clock + 14 * 86400),
                )
            }
        }
        out.sort_by_key(|p| p.start);
        out.dedup_by_key(|p| p.start);
        if out.len() > 1024 {
            let offset = out.partition_point(|p| p.end < clock).saturating_sub(256);
            out = out.into_iter().skip(offset).take(1024).collect();
        }
        Ok(out)
    }
}
