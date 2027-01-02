use super::{bad, network, Music, Result};
use meridian_core::{AppService, CoreError};
use reqwest::Url;
use serde::{Deserialize, Serialize};
use sqlx::{sqlite::SqliteRow, Row};
use uuid::Uuid;

const JAMENDO: &str = "https://api.jamendo.com/v3.0/tracks/";
pub(super) enum Write<'a> {
    Local,
    Import,
    Replace(&'a str),
}

#[derive(Clone, Deserialize, Serialize, Default)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Settings {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub endpoint: String,
    pub shared: bool,
    pub enabled: bool,
    pub aggregate: bool,
    pub downloads: bool,
    pub priority: i32,
    #[serde(skip_serializing)]
    pub key: String,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Source {
    #[serde(flatten)]
    pub config: Settings,
    pub revision: String,
    pub needs_key: bool,
}

impl Source {
    pub fn from_row(row: SqliteRow) -> Self {
        Self {
            config: Settings {
                id: row.get("id"),
                name: row.get("name"),
                kind: row.get("kind"),
                endpoint: row.get("endpoint"),
                enabled: row.get("enabled"),
                shared: row.get("shared"),
                aggregate: row.get("aggregate_search"),
                priority: row.get("priority"),
                downloads: row.get("downloads"),
                key: String::new(),
            },
            revision: row.get("revision"),
            needs_key: false,
        }
    }
    pub fn base(&self) -> Result<Url> {
        network::endpoint(&self.config.endpoint)
    }
    pub fn jamendo(&self) -> bool {
        self.config.kind == "jamendo"
    }
    pub fn available(&self, admin: bool) -> bool {
        self.config.enabled
            && (admin
                || self.config.shared
                || crate::sync::access::permits("music", &self.config.id, None))
    }
}

fn missing() -> CoreError {
    CoreError::not_found("音乐源不可用或已停用")
}
impl Music {
    fn hydrate(&self, mut src: Source) -> Source {
        if src.config.kind != "catalog" {
            let keys = self.keys.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(key) = keys.get(&src.revision) {
                src.config.key.clone_from(key)
            }
            src.needs_key = src.config.key.is_empty();
        }
        src
    }
    pub(super) async fn sources(&self, s: &AppService, admin: bool) -> Result<Vec<Source>> {
        let rows=sqlx::query("SELECT * FROM music_sources WHERE root_id=(SELECT id FROM active_root) ORDER BY priority DESC,name,id")
            .fetch_all(s.pool()).await?;
        Ok(rows
            .into_iter()
            .map(Source::from_row)
            .filter(|r| admin || r.available(false))
            .map(|r| {
                let mut src = self.hydrate(r);
                if !admin {
                    src.config.endpoint.clear()
                }
                src
            })
            .collect())
    }
    pub(super) async fn source(
        &self,
        s: &AppService,
        id: &str,
        admin: bool,
        revision: Option<&str>,
    ) -> Result<Source> {
        let row = sqlx::query(
            "SELECT * FROM music_sources WHERE root_id=(SELECT id FROM active_root) AND id=?",
        )
        .bind(id)
        .fetch_optional(s.pool())
        .await?
        .ok_or_else(missing)?;
        let src = self.hydrate(Source::from_row(row));
        if !src.available(admin) {
            return Err(missing());
        }
        if revision.is_some_and(|v| src.revision != v) {
            return Err(CoreError::conflict("音乐源设置已变更，请重新选择曲目"));
        }
        if src.needs_key {
            return Err(bad("请在主机重新输入本次运行所需的音乐源密钥"));
        }
        Ok(src)
    }
}

impl Settings {
    pub(super) fn normalize(&mut self) -> Result<()> {
        let d = self;
        d.name = d.name.trim().to_owned();
        if d.name.is_empty()
            || d.name.chars().count() > 50
            || d.name.chars().any(char::is_control)
            || d.key.len() > 2048
            || d.key.chars().any(char::is_control)
            || !(-100..=100).contains(&d.priority)
        {
            return Err(bad("请检查名称、密钥和优先级"));
        }
        if d.kind == "jamendo" {
            d.endpoint = JAMENDO.to_string()
        }
        if !matches!(d.kind.as_str(), "jamendo" | "subsonic" | "catalog") {
            return Err(bad("未知的音乐源类型"));
        }
        let mut base = network::endpoint(&d.endpoint)?;
        if d.kind == "subsonic" && !base.path().ends_with('/') {
            base.path_segments_mut()
                .map_err(|_| bad("无效的根地址"))?
                .push("");
        }
        d.endpoint = base.to_string();
        if d.kind == "catalog" && !d.key.is_empty() {
            return Err(bad("JSON 目录不接受账户密钥"));
        }
        Ok(())
    }
}

impl Music {
    pub(super) async fn save_source(&self, s: &AppService, d: Settings) -> Result<String> {
        Ok(self.persist(s, d, Write::Local).await?.config.id)
    }

    /// Serialize the version check and write across both listeners and
    /// independent services opening the same workspace.
    pub(super) async fn persist(
        &self,
        s: &AppService,
        mut d: Settings,
        mode: Write<'_>,
    ) -> Result<Source> {
        d.normalize()?;
        let _guard = self.changes.lock().await;
        let mut tx = s.pool().begin_with("BEGIN IMMEDIATE").await?;
        let rows =
            sqlx::query("SELECT * FROM music_sources WHERE root_id=(SELECT id FROM active_root)")
                .fetch_all(&mut *tx)
                .await?
                .into_iter()
                .map(Source::from_row)
                .collect::<Vec<_>>();
        let previous = if d.id.is_empty() {
            if rows.len() >= 32 {
                return Err(bad("最多添加 32 个音乐源"));
            }
            d.id = Uuid::new_v4().to_string();
            None
        } else {
            let old = rows
                .iter()
                .find(|r| r.config.id == d.id)
                .ok_or_else(missing)?;
            Some(self.hydrate(old.clone()))
        };
        match (&mode, previous.as_ref()) {
            (Write::Local, _) | (Write::Import, None) => {}
            (Write::Replace(expected), Some(old)) if super::sync::version(old) == *expected => {
                super::sync::definition(old).map_err(CoreError::bad_request)?;
                if d.name == old.config.name
                    && d.kind == old.config.kind
                    && d.endpoint == old.config.endpoint
                {
                    tx.commit().await?;
                    return Ok(old.clone());
                }
                d.shared = old.config.shared;
                d.enabled = old.config.enabled;
                d.aggregate = old.config.aggregate;
                d.priority = old.config.priority;
                d.downloads = old.config.downloads;
            }
            _ => return Err(CoreError::conflict("音乐源已变更，请刷新后重试")),
        }
        if rows
            .iter()
            .any(|r| r.config.id != d.id && r.config.name == d.name)
        {
            return Err(CoreError::conflict("已有同名音乐源"));
        }
        if !matches!(mode, Write::Local)
            && rows.iter().any(|r| {
                r.config.id != d.id && r.config.kind == d.kind && r.config.endpoint == d.endpoint
            })
        {
            return Err(CoreError::conflict("本机已有相同音乐接口"));
        }
        let mut rev = Uuid::new_v4().to_string();
        if let Some(prev) = &previous {
            if prev.config.kind == d.kind && prev.config.endpoint == d.endpoint {
                if d.key.is_empty() {
                    d.key.clone_from(&prev.config.key)
                }
                if prev.config.shared == d.shared
                    && prev.config.downloads == d.downloads
                    && (d.key == prev.config.key || prev.needs_key)
                {
                    rev.clone_from(&prev.revision)
                }
            }
        }
        if d.enabled && d.kind != "catalog" && d.key.is_empty() {
            if matches!(mode, Write::Local) {
                return Err(bad("启用前请输入本次运行的密钥"));
            }
            // Never carry a local credential over to a changed provider.
            // A restart with the same provider keeps its saved preference.
            if previous.as_ref().is_none_or(|p| p.revision != rev) {
                d.enabled = false;
            }
        }
        let statement = if previous.is_some() {
            "UPDATE music_sources SET name=?,kind=?,endpoint=?,enabled=?,shared=?,aggregate_search=?,priority=?,downloads=?,revision=?
             WHERE id=? AND root_id=(SELECT id FROM active_root)"
        } else {
            "INSERT INTO music_sources(name,kind,endpoint,enabled,shared,aggregate_search,priority,downloads,revision,id,root_id)
             VALUES(?,?,?,?,?,?,?,?,?,?,(SELECT id FROM active_root))"
        };
        let changed = sqlx::query(statement)
            .bind(&d.name)
            .bind(&d.kind)
            .bind(&d.endpoint)
            .bind(d.enabled)
            .bind(d.shared)
            .bind(d.aggregate)
            .bind(d.priority)
            .bind(d.downloads)
            .bind(&rev)
            .bind(&d.id)
            .execute(&mut *tx)
            .await?;
        if changed.rows_affected() != 1 {
            return Err(CoreError::conflict("音乐源已变更，请刷新后重试"));
        }
        tx.commit().await?;
        {
            let mut keys = self.keys.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(prev) = previous {
                keys.remove(&prev.revision);
            }
            if !d.key.is_empty() && d.enabled {
                keys.insert(rev.clone(), std::mem::take(&mut d.key));
            }
        }
        self.invalidate(&d.id);
        s.publish("music");
        s.publish("sync-sources");
        d.key.clear();
        Ok(self.hydrate(Source {
            config: d,
            revision: rev,
            needs_key: false,
        }))
    }

    pub(super) async fn remove_source(&self, s: &AppService, id: &str) -> Result<()> {
        let _guard = self.changes.lock().await;
        let rev:String=sqlx::query_scalar("DELETE FROM music_sources WHERE root_id=(SELECT id FROM active_root) AND id=? RETURNING revision")
            .bind(id).fetch_optional(s.pool()).await?.ok_or_else(missing)?;
        self.keys
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&rev);
        self.invalidate(id);
        s.publish("music");
        s.publish("sync-sources");
        Ok(())
    }
}
