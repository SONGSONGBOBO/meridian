//! Host-only management. Network I/O happens before the short, revision-checked
//! transaction. Failed refreshes keep the last usable channel list or guide.
use super::{
    bad,
    catalog::{self, admin, station_key, Book, GuideChange, Line, Settings, Source},
    id, network, now,
    playlist::{self, Entry},
    Live, Result,
};
use crate::error::{ApiError, ApiJson, ApiQuery, ApiResult};
use axum::{
    extract::{Extension, Path},
    http::header,
    response::{IntoResponse, Response},
    Json,
};
use meridian_core::{models::ClientIdentity, CoreError};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::HashSet, sync::Arc};
use url::Url;

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub(super) struct Options {
    name: Option<String>,
    kind: Option<String>,
    url: Option<String>,
    text: Option<String>,
    username: Option<String>,
    password: Option<String>,
    refresh_hours: Option<u32>,
    enabled: Option<bool>,
    share: Option<String>,
    devices: Option<Vec<String>>,
    direct: Option<bool>,
    lan: Option<bool>,
}
fn check_text(s: &str, max: usize, allow_empty: bool) -> Result<()> {
    if (!allow_empty && s.trim().is_empty())
        || s.chars().count() > max
        || s.chars().any(char::is_control)
    {
        return Err(bad("频道资料存在空白、控制字符或长度超限，请检查后重试"));
    }
    Ok(())
}
impl Options {
    pub(super) fn definition(
        source: Source,
        name: String,
        kind: String,
        url: String,
        refresh_hours: u32,
    ) -> Result<Source> {
        Self {
            name: Some(name),
            kind: Some(kind),
            url: Some(url),
            refresh_hours: Some(refresh_hours),
            ..Self::default()
        }
        .apply(source)
    }

    fn apply(self, mut s: Source) -> Result<Source> {
        if let Some(kind) = self.kind {
            if !s.kind.is_empty() && s.kind != kind {
                return Err(bad("修改类型请重新添加来源"));
            }
            s.kind = kind
        }
        if let Some(name) = self.name {
            s.name = name.trim().to_owned()
        }
        if let Some(url) = self.url {
            let url = url.trim().to_owned();
            if s.kind == "xtream" && s.url != url {
                // Never forward a saved password when the provider changes.
                s.username.clear();
                s.password.clear()
            }
            s.url = url;
        }
        if let Some(n) = self.refresh_hours {
            s.refresh_hours = n
        }
        if let Some(d) = self.devices {
            s.devices = d
        }
        if let Some(access) = self.share {
            s.share = access
        }
        if let Some(enabled) = self.enabled {
            s.enabled = enabled
        }
        if let Some(direct) = self.direct {
            s.direct = direct
        }
        if let Some(lan) = self.lan {
            s.lan = lan
        }
        if let Some(u) = self.username.filter(|v| !v.is_empty()) {
            s.username = u
        }
        if let Some(p) = self.password.filter(|v| !v.is_empty()) {
            s.password = p
        }
        check_text(&s.name, 128, false)?;
        if !matches!(
            s.kind.as_str(),
            "list" | "subscription" | "guide" | "xtream"
        ) {
            return Err(bad("请选择频道文件、网络订阅、节目单或 Xtream 服务"));
        }
        if !matches!(s.share.as_str(), "private" | "selected" | "all")
            || s.devices.len() > 512
            || s.devices
                .iter()
                .any(|d| d.is_empty() || d.len() > 128 || d.chars().any(char::is_control))
        {
            return Err(bad("请检查可观看的设备范围"));
        }
        s.devices.sort();
        s.devices.dedup();
        if s.share != "selected" {
            s.devices.clear()
        }
        if s.refresh_hours > 8760 {
            return Err(bad("订阅更新间隔不可超过一年"));
        }
        if s.kind == "list" {
            s.url.clear();
        } else if s.kind != "guide" || !s.url.is_empty() {
            let u = network::http(&s.url, s.lan)?;
            if s.kind == "xtream" {
                if u.query().is_some() || (u.scheme() != "https" && !network::private(&u)) {
                    return Err(bad(
                        "Xtream 请填写不含查询参数的 HTTPS 服务地址，内网 IP 可用 HTTP",
                    ));
                }
                check_text(&s.username, 256, false)?;
                check_text(&s.password, 512, false)?;
            }
        }
        if s.kind != "xtream" {
            s.username.clear();
            s.password.clear()
        }
        if matches!(s.kind.as_str(), "xtream" | "guide") {
            s.direct = false
        }
        if s.url.is_empty() {
            s.refresh_hours = 0
        }
        s.version = id();
        Ok(s)
    }
}
pub(super) enum Payload {
    Lines(Vec<(Entry, String)>),
    Guide(Vec<playlist::Programme>),
}
pub(super) fn validate_lines(
    entries: Vec<Entry>,
    s: &Source,
    downloaded: Option<&Url>,
) -> Result<Vec<(Entry, String)>> {
    let mut out = Vec::new();
    let mut last_error = None;
    for mut entry in entries {
        let (url, protocol) = match network::line(&entry.url, s.lan, downloaded) {
            Ok(l) => l,
            Err(e) => {
                last_error = Some(e);
                continue;
            }
        };
        if entry.name.trim().is_empty()
            || entry.name.len() > 768
            || entry.number > 999_999
            || entry.group.len() > 512
            || entry.tvg_id.len() > 512
            || entry.label.len() > 384
            || entry.catchup.len() > 4096
        {
            last_error = Some(bad("频道名称、编号或线路资料格式错误"));
            continue;
        }
        entry.url = url.to_string();
        if !entry.logo.is_empty() {
            entry.logo = checked_logo(&entry.logo, s, downloaded).unwrap_or_default();
        }
        if s.kind == "xtream" {
            entry.logo.clear()
        }
        out.push((entry, protocol.into()))
    }
    if out.is_empty() {
        return Err(last_error.unwrap_or_else(|| bad("没有可用的频道线路")));
    }
    Ok(out)
}
fn checked_logo(value: &str, s: &Source, downloaded: Option<&Url>) -> Result<String> {
    if value.trim().is_empty() {
        return Ok(String::new());
    }
    let u = if let Some(base) = downloaded {
        network::related(base, value)?
    } else {
        network::http(value, s.lan)?
    };
    Ok(u.to_string())
}
impl Live {
    pub(super) async fn payload(&self, s: &Source, text: Option<String>) -> Result<Payload> {
        let (base, bytes) = if s.url.is_empty() {
            let bytes = text
                .filter(|t| !t.trim().is_empty())
                .ok_or_else(|| bad("请选择文件或粘贴频道内容"))?
                .into_bytes();
            (None, bytes)
        } else {
            let mut url = network::http(&s.url, s.lan)?;
            if s.kind == "xtream" {
                let path = format!("{}/get.php", url.path().trim_end_matches('/'));
                url.set_path(&path);
                url.query_pairs_mut()
                    .append_pair("username", &s.username)
                    .append_pair("password", &s.password)
                    .append_pair("type", "m3u_plus")
                    .append_pair("output", "m3u8");
            }
            let _permit = self
                .downloads
                .try_acquire()
                .map_err(|_| CoreError::conflict("正在更新其他来源，请稍后重试"))?;
            let (resolved, body) = network::download(self.client()?, url, 16 * 1024 * 1024).await?;
            (Some(resolved), body)
        };
        let data = s.clone();
        tokio::task::spawn_blocking(move || {
            if data.kind == "guide" {
                let guide = playlist::xmltv(&bytes).map_err(bad)?;
                if guide.is_empty() {
                    return Err(bad("节目单中没有有效的节目"));
                }
                return Ok(Payload::Guide(guide));
            }
            let text = std::str::from_utf8(&bytes).map_err(|_| bad("频道文件需要 UTF-8 编码"))?;
            let mut entries = playlist::parse(text, base.as_ref()).map_err(bad)?;
            if entries.len() == 1
                && (base.as_ref().is_some_and(|u| entries[0].url == u.as_str())
                    || entries[0].url == text.trim_start_matches('\u{feff}').trim())
            {
                entries[0].name = data.name.clone();
            }
            let mut lines = validate_lines(entries, &data, base.as_ref())?;
            if lines.len() == 1 && base.is_some() && text.lines().any(|l| l.starts_with("#EXT-X-"))
            {
                lines[0].1 = "hls".into();
            }
            Ok(Payload::Lines(lines))
        })
        .await
        .map_err(|_| bad("无法解析直播源"))?
    }
    async fn save_source(
        &self,
        mut source: Source,
        old: Option<String>,
        payload: Option<Payload>,
    ) -> Result<Value> {
        if payload.is_some() {
            // An explicit file replacement or upstream refresh supersedes
            // local station edits, as in the host's channel editor.
            source.edited_stations.clear();
        }
        self.store_source(source, old, payload, |_, s| {
            Ok(json!({"id":s.id,"count":s.count}))
        })
        .await
    }
    pub(super) async fn store_source<T>(
        &self,
        mut source: Source,
        old: Option<String>,
        payload: Option<Payload>,
        finish: impl FnOnce(&Book, &Source) -> Result<T>,
    ) -> Result<T> {
        let (guide, lines) = match payload {
            Some(Payload::Guide(programmes)) => {
                source.count = programmes.len();
                (GuideChange::Replace(source.id.clone(), programmes), None)
            }
            Some(Payload::Lines(entries)) => (GuideChange::None, Some(entries)),
            None => (GuideChange::None, None),
        };
        if lines.is_some() || matches!(&guide, GuideChange::Replace(..)) {
            source.updated_at = now();
            source.checked_at = source.updated_at;
            source.error.clear();
        }
        source.version = id();
        let sid = source.id.clone();
        self.change(guide, move |book| {
            if let Some(version) = old {
                let current = book
                    .sources
                    .iter_mut()
                    .find(|s| s.id == sid)
                    .ok_or_else(catalog::missing)?;
                if version != current.version {
                    return Err(CoreError::conflict("来源已变更，请刷新后重试"));
                }
                *current = source;
            } else {
                if book.sources.iter().any(|s| s.id == sid) {
                    return Err(CoreError::conflict("来源编号已存在"));
                }
                if book.sources.len() >= 128 {
                    return Err(bad("最多可配置 128 个直播来源"));
                }
                book.sources.push(source)
            }
            if let Some(entries) = lines {
                book.replace_lines(&sid, entries)?;
            }
            finish(book, book.source(&sid)?)
        })
        .await
    }
    pub(super) async fn reload(&self, source: Source) -> Result<Value> {
        if source.url.is_empty() {
            return Err(bad("本地导入的频道请使用文件重新导入"));
        }
        let old = Some(source.version.clone());
        match self.payload(&source, None).await {
            Ok(payload) => self.save_source(source, old, Some(payload)).await,
            Err(err) => {
                self.edit(|b| {
                    if let Some(s) = b
                        .sources
                        .iter_mut()
                        .find(|s| s.id == source.id && s.version == source.version)
                    {
                        s.error = "本次更新失败，已保留上次成功的内容".into();
                        s.checked_at = now();
                    }
                    Ok(())
                })
                .await?;
                Err(err)
            }
        }
    }
}

pub(super) async fn create(
    Extension(live): Extension<Arc<Live>>,
    Extension(who): Extension<ClientIdentity>,
    ApiJson(mut opts): ApiJson<Options>,
) -> ApiResult<Value> {
    admin(&who)?;
    let text = opts.text.take();
    let source = opts.apply(Source {
        id: id(),
        enabled: true,
        share: "private".into(),
        ..Default::default()
    })?;
    let payload = live.payload(&source, text).await?;
    Ok(Json(live.save_source(source, None, Some(payload)).await?))
}
pub(super) async fn update(
    Extension(live): Extension<Arc<Live>>,
    Extension(who): Extension<ClientIdentity>,
    Path(sid): Path<String>,
    ApiJson(mut opts): ApiJson<Options>,
) -> ApiResult<Value> {
    admin(&who)?;
    let old = live.book().await?.source(&sid)?.clone();
    let text = opts.text.take();
    let source = opts.apply(old.clone())?;
    let payload = if source.url != old.url
        || source.username != old.username
        || source.password != old.password
        || text.is_some()
    {
        Some(live.payload(&source, text).await?)
    } else {
        if !source.lan && old.lan {
            for line in live
                .book()
                .await?
                .channels
                .iter()
                .flat_map(|c| &c.lines)
                .filter(|l| l.source_id == sid)
            {
                network::line(&line.entry.url, false, None)?;
                checked_logo(&line.entry.logo, &source, None)?;
            }
        }
        None
    };
    Ok(Json(
        live.save_source(source, Some(old.version), payload).await?,
    ))
}
pub(super) async fn refresh(
    Extension(live): Extension<Arc<Live>>,
    Extension(who): Extension<ClientIdentity>,
    Path(sid): Path<String>,
) -> ApiResult<Value> {
    admin(&who)?;
    let source = live.book().await?.source(&sid)?.clone();
    Ok(Json(live.reload(source).await?))
}
pub(super) async fn remove(
    Extension(live): Extension<Arc<Live>>,
    Extension(who): Extension<ClientIdentity>,
    Path(sid): Path<String>,
) -> ApiResult<Value> {
    admin(&who)?;
    live.change(GuideChange::Replace(sid.clone(), vec![]), |b| {
        b.source(&sid)?;
        b.sources.retain(|s| s.id != sid);
        b.remove_lines(&sid);
        Ok(())
    })
    .await?;
    Ok(Json(json!({"removed":true})))
}
#[derive(Deserialize)]
pub(super) struct Export {
    format: String,
}
pub(super) async fn export(
    Extension(live): Extension<Arc<Live>>,
    Extension(who): Extension<ClientIdentity>,
    ApiQuery(q): ApiQuery<Export>,
) -> std::result::Result<Response, ApiError> {
    admin(&who)?;
    if !matches!(q.format.as_str(), "json" | "m3u" | "txt") {
        return Err(bad("请选择 M3U、TXT 或 JSON").into());
    }
    let book = live.book().await?;
    let entries: Vec<_> = book
        .channels
        .iter()
        .flat_map(|c| c.lines.iter())
        .filter(|l| book.source(&l.source_id).is_ok_and(|s| s.kind != "xtream"))
        .map(|l| l.entry.clone())
        .collect();
    if entries.is_empty() {
        return Err(bad("没有可导出的频道。Xtream 账号线路不参与导出").into());
    }
    let text = playlist::export(&entries, &q.format).map_err(bad)?;
    Ok((
        [
            (
                header::CONTENT_TYPE,
                "text/plain; charset=utf-8".to_string(),
            ),
            (
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"meridian-tv.{}\"", q.format),
            ),
        ],
        text,
    )
        .into_response())
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ChannelEdit {
    name: String,
    group: String,
    number: u32,
    #[serde(default)]
    tvg_id: String,
    #[serde(default)]
    logo_url: String,
    lines: Vec<LineEdit>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LineEdit {
    #[serde(default)]
    id: String,
    source_id: String,
    name: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    catchup: String,
}
fn update_channel(b: &mut Book, cid: &str, edit: ChannelEdit) -> Result<()> {
    check_text(&edit.name, 192, false)?;
    check_text(&edit.group, 128, true)?;
    check_text(&edit.tvg_id, 128, true)?;
    if edit.number == 0 || edit.number > 999_999 || edit.lines.is_empty() || edit.lines.len() > 128
    {
        return Err(bad("请检查频道编号和线路数量"));
    }
    let old = b.channel(cid)?;
    let mut lines = Vec::new();
    let mut seen = HashSet::new();
    let mut changed: HashSet<_> = old
        .lines
        .iter()
        .map(|l| (l.source_id.clone(), station_key(&l.entry)))
        .collect();
    for l in edit.lines {
        let s = b.source(&l.source_id)?;
        if s.kind == "guide" {
            return Err(bad("节目单不能用作播放线路"));
        }
        let before = old
            .lines
            .iter()
            .find(|x| x.id == l.id && x.source_id == l.source_id);
        check_text(&l.name, 128, true)?;
        check_text(&l.catchup, 4096, true)?;
        let (url, protocol, catchup) = if s.kind == "xtream" {
            let original = before.ok_or_else(|| bad("Xtream 线路请从服务端刷新"))?;
            (
                original.entry.url.clone(),
                original.protocol.clone(),
                original.entry.catchup.clone(),
            )
        } else {
            let (u, kind) = network::line(&l.url, s.lan, None)?;
            (u.to_string(), kind.into(), l.catchup)
        };
        if !seen.insert((s.id.clone(), url.clone())) {
            return Err(bad("此频道已有相同线路"));
        }
        let lid = before
            .filter(|old| old.entry.url == url)
            .map(|old| old.id.clone())
            .unwrap_or_else(id);
        let entry = Entry {
            name: edit.name.trim().into(),
            number: edit.number,
            group: edit.group.trim().into(),
            tvg_id: edit.tvg_id.trim().into(),
            logo: checked_logo(&edit.logo_url, s, None)?,
            label: l.name.trim().into(),
            url,
            catchup,
        };
        changed.insert((s.id.clone(), station_key(&entry)));
        lines.push(Line {
            id: lid,
            source_id: s.id.clone(),
            protocol,
            entry,
        });
    }
    b.channels
        .iter_mut()
        .find(|c| c.id == cid)
        .ok_or_else(catalog::missing)?
        .lines = lines;
    mark_edits(b, changed);
    b.recount();
    Ok(())
}
fn mark_edits(book: &mut Book, changed: HashSet<(String, String)>) {
    for (sid, key) in changed {
        if let Some(source) = book.sources.iter_mut().find(|s| s.id == sid) {
            if source.kind == "subscription" {
                source.edited_stations.insert(key);
            }
            source.version = id();
        }
    }
}
pub(super) async fn channel(
    Extension(live): Extension<Arc<Live>>,
    Extension(who): Extension<ClientIdentity>,
    Path(cid): Path<String>,
    ApiJson(edit): ApiJson<ChannelEdit>,
) -> ApiResult<Value> {
    admin(&who)?;
    live.edit(|b| update_channel(b, &cid, edit)).await?;
    Ok(Json(json!({"id":cid})))
}
pub(super) async fn delete_channel(
    Extension(live): Extension<Arc<Live>>,
    Extension(who): Extension<ClientIdentity>,
    Path(cid): Path<String>,
) -> ApiResult<Value> {
    admin(&who)?;
    live.edit(|b| {
        let changed: HashSet<_> = b
            .channel(&cid)?
            .lines
            .iter()
            .map(|l| (l.source_id.clone(), station_key(&l.entry)))
            .collect();
        b.channels.retain(|c| c.id != cid);
        mark_edits(b, changed);
        b.recount();
        Ok(())
    })
    .await?;
    Ok(Json(json!({"removed":true})))
}
pub(super) async fn settings(
    Extension(live): Extension<Arc<Live>>,
    Extension(who): Extension<ClientIdentity>,
    ApiJson(body): ApiJson<Settings>,
) -> ApiResult<Value> {
    admin(&who)?;
    body.validate()?;
    live.edit(|b| {
        b.settings = body;
        Ok(())
    })
    .await?;
    Ok(Json(json!({"updated":true})))
}
