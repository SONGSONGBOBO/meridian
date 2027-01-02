//! The host owns the input documents. Only redacted summaries leave this
//! module. Fetch before committing a replacement, then compare revisions.
use super::{
    admin, bad, busy, catalog, gone, host, id,
    media::net::{self, Net, Remote},
    now, upstream, xml, Result, Service, Vod, MAX_BYTES,
};
use crate::error::{ApiJson, ApiResult};
use axum::{
    extract::{Extension, Path},
    Json,
};
use meridian_core::{models::ClientIdentity, AppService, CoreError};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::Duration;
use tokio::time::timeout;
use url::{Host, Url};

const MAX_SOURCES: i64 = 48;
const LIBRARY_BUDGET: i64 = 48 * 1024 * 1024;
fn default_priority() -> u8 {
    50
}
fn on() -> bool {
    true
}
fn private() -> String {
    "private".into()
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Config {
    pub name: String,
    pub kind: String,
    #[serde(default)]
    pub url: String,
    #[serde(default = "on")]
    pub enabled: bool,
    #[serde(default = "default_priority")]
    pub priority: u8,
    #[serde(default = "private")]
    pub share: String,
    #[serde(default)]
    pub devices: Vec<String>,
    #[serde(default)]
    pub hosts: Vec<String>,
    #[serde(default)]
    pub lan: bool,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Input {
    config: Config,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    version: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Revision {
    version: String,
}
#[derive(Clone)]
pub(super) struct Source {
    pub id: String,
    pub version: String,
    pub config: Config,
    pub count: i64,
    updated: i64,
    checked: i64,
    pub error: bool,
}
pub(super) enum Content<'a> {
    Checked(&'a Prepared),
    Unchanged(&'a str),
}
pub(super) enum Origin {
    Local,
    Sync,
}

type Row = (String, String, String, i64, i64, i64, bool);
impl Source {
    fn decode((id, version, config, count, updated, checked, error): Row) -> Result<Self> {
        let config = serde_json::from_str(&config)?;
        Ok(Self {
            id,
            version,
            config,
            count,
            updated,
            checked,
            error,
        })
    }
    pub fn allowed(&self, who: &ClientIdentity) -> bool {
        self.config.enabled
            && (host(who)
                || crate::sync::access::permits("vod", &self.id, Some(who))
                || self.config.share == "all"
                || (self.config.share == "selected"
                    && who
                        .device_id
                        .as_ref()
                        .is_some_and(|v| self.config.devices.contains(v))))
    }
    fn receipt(&self) -> Value {
        json!({"id":self.id,"version":self.version,"count":self.count})
    }
    fn view(&self, local: bool) -> Value {
        let c = &self.config;
        let mut out = json!({"id":self.id,"version":self.version,"name":c.name,"kind":c.kind,
            "priority":c.priority,"enabled":c.enabled,"count":self.count,"updatedAt":self.updated});
        if local {
            if let Some(c) = super::collection::find(c) {
                out["collectionId"] = json!(c.id());
            }
            out["share"] = json!(c.share);
            out["deviceCount"] = json!(c.devices.len());
            out["checkedAt"] = json!(self.checked);
            out["failedRefresh"] = json!(self.error);
        }
        out
    }
}

fn lan_url(raw: &str) -> Option<Url> {
    let u = Url::parse(raw).ok()?;
    let local = match u.host() {
        Some(Host::Ipv4(ip)) => ip.is_private() || ip.is_loopback(),
        Some(Host::Ipv6(ip)) => ip.is_unique_local() || ip.is_loopback(),
        _ => false,
    };
    (local
        && matches!(u.scheme(), "http" | "https")
        && u.username().is_empty()
        && u.password().is_none()
        && u.fragment().is_none()
        && u.port() != Some(0))
    .then_some(u)
}

impl Config {
    pub fn cms(&self) -> bool {
        matches!(self.kind.as_str(), "cms" | "xml")
    }
    pub(super) fn validate(&mut self) -> Result<()> {
        self.name = self.name.trim().into();
        self.url = self.url.trim().to_string();
        if self.name.is_empty()
            || self.name.chars().count() > 64
            || self.name != catalog::clean(&self.name, 64)
        {
            return Err(bad("请输入 1 至 64 个字的片源名称，不能包含链接或控制字符"));
        }
        if !self.cms() && !matches!(self.kind.as_str(), "inline" | "subscription") {
            return Err(bad("不支持这个片源类型"));
        }
        if !matches!(self.share.as_str(), "private" | "all" | "selected")
            || self.devices.len() > 512
            || self
                .devices
                .iter()
                .any(|s| s.is_empty() || s.len() > 128 || s.chars().any(char::is_control))
        {
            return Err(bad("请检查设备共享范围"));
        }
        if self.share != "selected" {
            self.devices.clear()
        } else {
            self.devices.sort();
            self.devices.dedup()
        }
        if self.priority > 99 {
            return Err(bad("优先级范围为 0 至 99"));
        }
        if self.hosts.len() > 16 {
            return Err(bad("最多填写 16 个额外媒体域名"));
        }
        self.hosts = self
            .hosts
            .iter()
            .map(|h| net::tunnel_host(h.trim()).map_err(bad))
            .collect::<Result<Vec<_>>>()?;
        self.hosts.sort();
        self.hosts.dedup();
        if self.kind == "inline" && !self.lan {
            self.url.clear();
            return Ok(());
        }
        if self.url.len() > 4096
            || self.url.contains(['\\', '\n', '\r'])
            || self.url.chars().any(char::is_control)
        {
            return Err(bad("片源地址超过限制或格式错误"));
        }
        let base = self.base()?.ok_or_else(|| bad("请填写可访问的片源地址"))?;
        let url = &base.url;
        if self.lan && lan_url(&self.url).is_none() {
            return Err(bad("内网模式只接受明确指定的内网 IP 地址"));
        }
        if self.kind == "inline" && (url.path() != "/" || url.query().is_some()) {
            return Err(bad("请只填内网服务的协议、IP 和端口"));
        }
        if self.cms()
            && url.query_pairs().any(|(k, _)| {
                matches!(
                    k.to_ascii_lowercase().as_str(),
                    "ac" | "pg" | "wd" | "ids" | "at" | "pagesize"
                )
            })
        {
            return Err(bad("请填写 CMS 接口根地址，去掉搜索、分页和格式参数"));
        }
        self.url = url.to_string();
        Ok(())
    }
    pub fn base(&self) -> Result<Option<Remote>> {
        if self.url.is_empty() {
            return Ok(None);
        }
        if self.lan {
            let url = lan_url(&self.url).ok_or_else(|| bad("请明确填写内网 IP，不接受主机名"))?;
            return Ok(Some(Remote {
                url,
                headers: Default::default(),
                hosts: Default::default(),
            }));
        }
        let remote = Remote::new(&self.url).map_err(upstream)?;
        if remote.url.port().is_some() {
            return Err(bad("公网片源必须使用标准 HTTPS 端口"));
        }
        Ok(Some(remote))
    }
    pub fn client(&self) -> Result<Net> {
        let base = self.base()?;
        let mut extra = self.hosts.clone();
        if let Some(s) = base.as_ref().and_then(|r| r.url.domain()) {
            extra.push(s.to_owned())
        }
        let origin = base.filter(|_| self.lan).map(|r| r.url.origin());
        // The optional two-catalogue sample uses NASA's public media host.
        // Only the DNS fake-IP exception is enabled, never cross-origin fetches.
        Net::new(origin, extra, |h| h == "assets.science.nasa.gov")
            .map_err(|_| bad("无法初始化片源网络连接"))
    }
    pub fn resolve(&self, raw: &str) -> Result<Remote> {
        let raw = raw.trim();
        if raw.is_empty()
            || raw.len() > 8192
            || raw.chars().any(|c| {
                c.is_whitespace() || c.is_control() || matches!(c, '\\' | '|' | '"' | '<' | '>')
            })
        {
            return Err(bad("媒体地址格式无效"));
        }
        let base = self.base()?;
        if let Some(mut parent) = base {
            parent.hosts = self.hosts.clone().into();
            return parent
                .relative(raw)
                .map_err(|_| bad("媒体地址超出片源域名范围，请在主机添加受信的媒体域名"));
        }
        let mut direct = Remote::new(raw).map_err(upstream)?;
        if direct.url.port().is_some() {
            return Err(bad("公网媒体必须使用标准 HTTPS 端口"));
        }
        direct.hosts = self.hosts.clone().into();
        Ok(direct)
    }
}

pub(super) async fn initialize(svc: &AppService) -> Result<String> {
    let pool = svc.pool();
    sqlx::query("CREATE TABLE IF NOT EXISTS vod_sources(
        root TEXT NOT NULL,id TEXT NOT NULL,version TEXT NOT NULL,config TEXT NOT NULL,
        snapshot TEXT NOT NULL,count INTEGER NOT NULL,updated INTEGER NOT NULL,checked INTEGER NOT NULL,
        failed INTEGER NOT NULL,PRIMARY KEY(root,id))").execute(pool).await?;
    super::quality::init(svc).await?;
    super::shelf::init(svc).await?;
    Ok(sqlx::query_scalar("SELECT id FROM active_root")
        .fetch_one(pool)
        .await?)
}
impl Vod {
    pub async fn sources(&self) -> Result<Vec<Source>> {
        let rows=sqlx::query_as::<_,Row>("SELECT id,version,config,count,updated,checked,failed FROM vod_sources WHERE root=? ORDER BY rowid")
            .bind(self.root().await?).fetch_all(self.svc.pool()).await?;
        let mut rows = rows
            .into_iter()
            .map(Source::decode)
            .collect::<Result<Vec<_>>>()?;
        rows.sort_by_key(|s| s.config.priority);
        Ok(rows)
    }
    pub async fn source(&self, key: &str) -> Result<Source> {
        let row=sqlx::query_as::<_,Row>("SELECT id,version,config,count,updated,checked,failed FROM vod_sources WHERE root=? AND id=?")
          .bind(self.root().await?).bind(key).fetch_optional(self.svc.pool()).await?.ok_or_else(gone)?;
        Source::decode(row)
    }
    pub async fn snapshot(&self, key: &str, version: &str) -> Result<String> {
        sqlx::query_scalar("SELECT snapshot FROM vod_sources WHERE root=? AND id=? AND version=?")
            .bind(self.root().await?)
            .bind(key)
            .bind(version)
            .fetch_optional(self.svc.pool())
            .await?
            .ok_or_else(gone)
    }
    async fn devices(&self) -> Result<Vec<Value>> {
        use meridian_core::platform::share::DeviceAccess;
        let pool = self.svc.pool();
        let exists:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM pragma_table_info('share_devices') WHERE name='access_policy')").fetch_one(pool).await?;
        if !exists {
            return Ok(Vec::new());
        }
        let rows: Vec<(String, String, String)> =
            sqlx::query_as("SELECT id,name,access_policy FROM share_devices ORDER BY created_at")
                .fetch_all(pool)
                .await?;
        Ok(rows
            .into_iter()
            .filter_map(|(id, name, s)| {
                let a = serde_json::from_str::<DeviceAccess>(&s).ok()?;
                (!a.restricted()).then(|| json!({"id":id,"name":name}))
            })
            .collect())
    }
    pub(super) async fn save(
        &self,
        old: Option<&Source>,
        cfg: &Config,
        content: Content<'_>,
        origin: Origin,
    ) -> Result<Source> {
        let root = self.root().await?;
        let key = old.map(|s| s.id.clone()).unwrap_or_else(id);
        let time = now();
        let (snapshot, count, updated, checked, failed) = match content {
            Content::Checked(data) => (data.snapshot.as_str(), data.count, time, time, false),
            Content::Unchanged(snapshot) => {
                let s = old.ok_or_else(gone)?;
                (snapshot, s.count, s.updated, s.checked, s.error)
            }
        };
        let pool = self.svc.pool();
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
        if matches!(origin, Origin::Sync) {
            let duplicate: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM vod_sources WHERE root=? AND id<>? AND
                 (json_extract(config,'$.name')=? OR
                  (json_extract(config,'$.kind')=? AND
                   CASE WHEN ?='inline' THEN snapshot=? ELSE json_extract(config,'$.url')=? END)))",
            )
            .bind(root)
            .bind(&key)
            .bind(&cfg.name)
            .bind(&cfg.kind)
            .bind(&cfg.kind)
            .bind(if cfg.kind == "inline" { snapshot } else { "" })
            .bind(&cfg.url)
            .fetch_one(&mut *tx)
            .await?;
            if duplicate {
                return Err(CoreError::conflict("本机已有同名或相同的影视源"));
            }
        }
        let (n,bytes):(i64,i64)=sqlx::query_as("SELECT COUNT(*),COALESCE(SUM(length(cast(snapshot AS blob))),0) FROM vod_sources WHERE root=? AND id<>?")
            .bind(root).bind(&key).fetch_one(&mut *tx).await?;
        if n >= MAX_SOURCES || bytes + snapshot.len() as i64 > LIBRARY_BUDGET {
            return Err(bad("每个工作区最多保存 48 个来源、共 48 MiB 片单"));
        }
        let version = id();
        let body = serde_json::to_string(cfg)?;
        let affected = if let Some(prev) = old {
            sqlx::query("UPDATE vod_sources SET version=?,config=?,snapshot=?,count=?,updated=?,checked=?,failed=? WHERE root=? AND id=? AND version=?")
            .bind(&version).bind(body).bind(snapshot).bind(count).bind(updated).bind(checked).bind(failed).bind(root).bind(&key).bind(&prev.version).execute(&mut *tx).await?
        } else {
            sqlx::query("INSERT INTO vod_sources(root,id,version,config,snapshot,count,updated,checked,failed) VALUES(?,?,?,?,?,?,?,?,?)")
            .bind(root).bind(&key).bind(&version).bind(body).bind(snapshot).bind(count).bind(updated).bind(checked).bind(failed).execute(&mut *tx).await?
        };
        if affected.rows_affected() != 1 {
            return Err(CoreError::conflict("影视源已变更，请刷新后重新编辑"));
        }
        tx.commit().await?;
        self.svc.publish("vod");
        self.svc.publish("sync-sources");
        Ok(Source {
            id: key,
            version,
            config: cfg.clone(),
            count,
            updated,
            checked,
            error: failed,
        })
    }
}

pub(super) async fn list(
    Extension(v): Extension<Service>,
    Extension(w): Extension<ClientIdentity>,
) -> ApiResult<Value> {
    let local = host(&w);
    let mut sources = v.sources().await?;
    let quality = v.health().await.unwrap_or_default();
    sources.retain(|s| local || s.allowed(&w));
    sources.sort_by_key(|s| (s.config.priority, quality.rank(&s.id)));
    let rows: Vec<_> = sources
        .into_iter()
        .map(|s| {
            let mut row = s.view(local);
            if local {
                row["health"] = json!(quality.view(&s.id));
            }
            row
        })
        .collect();
    let devices = if local { v.devices().await? } else { vec![] };
    Ok(Json(
        json!({"sources":rows,"devices":devices,"admin":local,"workspaceId":v.svc.workspace_id(),
            "collections":if local {crate::sync::templates::video(&v.svc).await?}else{vec![]}}),
    ))
}
pub(super) async fn edit(
    Extension(v): Extension<Service>,
    Extension(w): Extension<ClientIdentity>,
    Path(key): Path<String>,
) -> ApiResult<Value> {
    admin(&w)?;
    let s = v.source(&key).await?;
    let text = if s.config.kind == "inline" {
        v.snapshot(&key, &s.version).await?
    } else {
        String::new()
    };
    Ok(Json(
        json!({"config":s.config,"version":s.version,"text":text}),
    ))
}

pub(super) struct Prepared {
    snapshot: String,
    count: i64,
    preview: Vec<String>,
    skipped: usize,
    candidates: usize,
    suggested_hosts: Vec<String>,
}
impl Config {
    // Never fetch a suggested host until a local administrator explicitly adds
    // it. Return DNS names only, never a path, query or inline credentials.
    pub(super) fn suggested_hosts(&self, rows: &[catalog::Film]) -> Vec<String> {
        let Ok(Some(base)) = self.base() else {
            return vec![];
        };
        if self.lan {
            return vec![];
        }
        let mut out = std::collections::BTreeMap::<String, usize>::new();
        for row in rows {
            let lines = row
                .episodes
                .values()
                .flat_map(|e| e.lines.iter().map(|l| (&l.url, 2)));
            for (raw, priority) in lines.chain(std::iter::once((&row.cover, 1))) {
                if raw.is_empty() {
                    continue;
                }
                let Ok(url) = base.url.join(raw) else {
                    continue;
                };
                if url.origin() == base.url.origin()
                    || url.scheme() != "https"
                    || url.port().is_some()
                    || !url.username().is_empty()
                    || url.password().is_some()
                    || url.fragment().is_some()
                {
                    continue;
                }
                let Some(h) = url.domain() else { continue };
                if self.hosts.iter().any(|s| s == h) || net::tunnel_host(h).is_err() {
                    continue;
                }
                *out.entry(h.to_owned()).or_default() += priority;
            }
        }
        let mut items: Vec<_> = out.into_iter().collect();
        items.sort_by_key(|(_, n)| std::cmp::Reverse(*n));
        items.into_iter().take(16).map(|(h, _)| h).collect()
    }
    pub async fn fetch_cms(
        &self,
        keyword: &str,
        page: u32,
        detail: Option<&str>,
    ) -> Result<catalog::List> {
        let mut base = self.base()?.ok_or_else(gone)?;
        {
            let mut args = base.url.query_pairs_mut();
            args.append_pair("ac", "detail");
            if self.kind == "xml" {
                args.append_pair("at", "xml");
            }
            if let Some(key) = detail {
                args.append_pair("ids", key);
            } else {
                args.append_pair("pg", &page.to_string())
                    .append_pair("pagesize", "30");
                if !keyword.is_empty() {
                    args.append_pair("wd", keyword);
                }
            }
        }
        let (_, body) = self
            .client()?
            .text(&base, MAX_BYTES)
            .await
            .map_err(upstream)?;
        let kind = self.kind.clone();
        parse(body, kind, true).await
    }
    async fn prepare(&self, content: Option<String>, checking: bool) -> Result<Prepared> {
        let (mut snapshot, items) = if self.cms() {
            (String::new(), self.fetch_cms("", 1, None).await?)
        } else {
            let raw = if self.kind == "inline" {
                content
                    .filter(|s| !s.trim().is_empty())
                    .ok_or_else(|| bad("请粘贴片单、媒体地址或选择文件"))?
            } else {
                let base = self.base()?.ok_or_else(gone)?;
                let client = self.client()?;
                let result = client.text(&base, MAX_BYTES).await;
                // One retry for an interrupted public catalogue connection, never
                // for an HTTP limit, denial or malformed document.
                if matches!(&result,Err(e) if e.0=="network")
                    && super::collection::find(self).is_some()
                {
                    tokio::time::sleep(Duration::from_millis(800)).await;
                    client.text(&base, MAX_BYTES).await.map_err(upstream)?.1
                } else {
                    result.map_err(upstream)?.1
                }
            };
            let raw = if let Some(s) = super::collection::find(self) {
                tokio::task::spawn_blocking(move || s.normalize(&raw))
                    .await
                    .map_err(|_| bad("无法处理馆藏目录"))??
            } else {
                raw
            };
            let list = parse(raw.clone(), self.kind.clone(), false).await?;
            (raw, list)
        };
        let mut preview = vec![];
        let mut summaries = vec![];
        let mut count = 0;
        let mut skipped = items.skipped;
        for row in &items.rows {
            if self.cms() && row.stub() || row.has_candidate(self) {
                count += 1;
                // Only catalogue metadata for the default shelf. Upstream
                // playback addresses are resolved by ID on explicit open.
                if self.cms() && !row.key.is_empty() && summaries.len() < 30 {
                    let mut meta = row.summary();
                    meta["id"] = json!(row.key);
                    meta["cover"] = if self.resolve(&row.cover).is_ok() {
                        json!(row.cover)
                    } else {
                        Value::Null
                    };
                    summaries.push(meta);
                }
                if preview.len() < 3 {
                    preview.push(row.name.clone())
                }
            } else {
                skipped += 1
            }
        }
        if self.cms() {
            snapshot = json!({"list":summaries,"pagecount":items.pages.unwrap_or(1)}).to_string();
        }
        let suggested_hosts = if checking {
            self.suggested_hosts(&items.rows)
        } else {
            vec![]
        };
        if count == 0 && (!self.cms() || skipped > 0) && suggested_hosts.is_empty() {
            return Err(bad(
                "未找到可用的 MP4、WebM 或 HLS 线路，请检查目录格式和媒体域名",
            ));
        }
        Ok(Prepared {
            snapshot,
            candidates: count as usize,
            suggested_hosts,
            count: if self.cms() { -1 } else { count },
            preview,
            skipped,
        })
    }
}
pub(super) async fn parse(raw: String, kind: String, cms: bool) -> Result<catalog::List> {
    if raw.len() > MAX_BYTES {
        return Err(bad("影视片单不能超过 4 MiB"));
    }
    tokio::task::spawn_blocking(move || {
        let s = raw.trim_start_matches('\u{feff}').trim();
        if kind == "xml" || s.starts_with('<') {
            xml::parse(s, cms)
        } else {
            catalog::read(s, cms)
        }
    })
    .await
    .map_err(|_| bad("无法处理片单"))?
}
pub(super) async fn prepare(config: &Config, text: Option<String>) -> Result<Prepared> {
    timeout(Duration::from_secs(24), config.prepare(text, false))
        .await
        .map_err(|_| bad("片源请求超时"))?
}
pub(super) async fn check(
    Extension(v): Extension<Service>,
    Extension(w): Extension<ClientIdentity>,
    ApiJson(mut input): ApiJson<Input>,
) -> ApiResult<Value> {
    admin(&w)?;
    let _guard = v.queries.try_acquire().map_err(|_| busy())?;
    input.config.validate()?;
    let data = timeout(
        Duration::from_secs(24),
        input.config.prepare(input.text, true),
    )
    .await
    .map_err(|_| bad("片源请求超时"))??;
    Ok(Json(
        json!({"count":data.count,"preview":data.preview,"skipped":data.skipped,"candidates":data.candidates,"suggestedHosts":data.suggested_hosts}),
    ))
}
pub(super) async fn create(
    Extension(v): Extension<Service>,
    Extension(w): Extension<ClientIdentity>,
    ApiJson(mut input): ApiJson<Input>,
) -> ApiResult<Value> {
    admin(&w)?;
    let _guard = v.queries.try_acquire().map_err(|_| busy())?;
    input.config.validate()?;
    let data = prepare(&input.config, input.text).await?;
    let mut result = v
        .save(None, &input.config, Content::Checked(&data), Origin::Local)
        .await?
        .receipt();
    result["skipped"] = json!(data.skipped);
    Ok(Json(result))
}
pub(super) async fn update(
    Extension(v): Extension<Service>,
    Extension(w): Extension<ClientIdentity>,
    Path(key): Path<String>,
    ApiJson(mut input): ApiJson<Input>,
) -> ApiResult<Value> {
    admin(&w)?;
    let _guard = v.queries.try_acquire().map_err(|_| busy())?;
    let old = v.source(&key).await?;
    if input.version.as_deref() != Some(old.version.as_str()) {
        return Err(CoreError::conflict("数据已变化，请重新打开影视源").into());
    }
    input.config.validate()?;
    let c = &input.config;
    let before = &old.config;
    let snap = v.snapshot(&key, &old.version).await?;
    let changed = c.kind != before.kind
        || c.url != before.url
        || c.lan != before.lan
        || c.hosts != before.hosts
        || (c.kind == "inline" && input.text.as_ref().is_some_and(|t| t != &snap));
    if !changed {
        return Ok(Json(
            v.save(Some(&old), c, Content::Unchanged(&snap), Origin::Local)
                .await?
                .receipt(),
        ));
    }
    let prepared = prepare(c, input.text.or(Some(snap))).await?;
    Ok(Json(
        v.save(Some(&old), c, Content::Checked(&prepared), Origin::Local)
            .await?
            .receipt(),
    ))
}
pub(super) async fn refresh(
    Extension(v): Extension<Service>,
    Extension(w): Extension<ClientIdentity>,
    Path(key): Path<String>,
    ApiJson(rev): ApiJson<Revision>,
) -> ApiResult<Value> {
    admin(&w)?;
    let _guard = v.queries.try_acquire().map_err(|_| busy())?;
    let old = v.source(&key).await?;
    if rev.version != old.version {
        return Err(CoreError::conflict("影视源已变化，请刷新后重试").into());
    }
    if old.config.kind == "inline" {
        return Err(bad("本地片单请在编辑中重新导入").into());
    }
    let prepared = match prepare(&old.config, None).await {
        Ok(d) => d,
        Err(e) => {
            let changed = sqlx::query(
                "UPDATE vod_sources SET checked=?,failed=1 WHERE root=? AND id=? AND version=?",
            )
            .bind(now())
            .bind(v.root().await?)
            .bind(&key)
            .bind(&old.version)
            .execute(v.svc.pool())
            .await
            .map_err(CoreError::from)?;
            if changed.rows_affected() == 1 && !old.error {
                v.svc.publish("sync-sources");
            }
            return Err(e.into());
        }
    };
    // Checking a followed subscription must not stop playback on another
    // device simply because the same catalogue was fetched again.
    let same=sqlx::query("UPDATE vod_sources SET checked=?,failed=0 WHERE root=? AND id=? AND version=? AND snapshot=? AND count=?")
        .bind(now()).bind(v.root().await?).bind(&key).bind(&rev.version)
        .bind(&prepared.snapshot).bind(prepared.count).execute(v.svc.pool()).await.map_err(CoreError::from)?;
    if same.rows_affected() == 1 {
        if old.error {
            v.svc.publish("sync-sources");
        }
        return Ok(Json(
            json!({"id":key,"version":rev.version,"count":prepared.count,"unchanged":true}),
        ));
    }
    Ok(Json(
        v.save(
            Some(&old),
            &old.config,
            Content::Checked(&prepared),
            Origin::Local,
        )
        .await?
        .receipt(),
    ))
}
pub(super) async fn remove(
    Extension(v): Extension<Service>,
    Extension(w): Extension<ClientIdentity>,
    Path(key): Path<String>,
    ApiJson(rev): ApiJson<Revision>,
) -> ApiResult<Value> {
    admin(&w)?;
    let count = sqlx::query("DELETE FROM vod_sources WHERE root=? AND id=? AND version=?")
        .bind(v.root().await?)
        .bind(&key)
        .bind(&rev.version)
        .execute(v.svc.pool())
        .await
        .map_err(CoreError::from)?
        .rows_affected();
    if count != 1 {
        return Err(CoreError::conflict("影视源已变更或删除，请刷新后重试").into());
    }
    v.svc.publish("vod");
    v.svc.publish("sync-sources");
    Ok(Json(json!({"removed":true})))
}
