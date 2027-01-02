//! Adapter output deliberately separates public rows from private upstream URLs.
use super::{bad, network, sources::Source, Music, Result};
use meridian_core::{
    modules::music::{Page, Song, Track},
    CoreError,
};
use reqwest::Url;
use serde::Deserialize;
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::Mutex;

#[derive(Clone)]
pub(super) struct Entry {
    pub row: Track,
    pub stream: Option<Url>,
    pub download: Option<Url>,
    pub picture: Option<Url>,
    pub lyrics: Option<String>,
    pub section: String,
}
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Lookup {
    Browse,
    Play,
    Original,
}
struct Cached {
    revision: String,
    until: Instant,
    entries: Vec<Entry>,
    lookup: HashMap<String, usize>,
    terms: Vec<String>,
    channels: Vec<String>,
}
#[derive(Default)]
pub(super) struct CatalogSlot {
    snapshot: std::sync::Mutex<Option<Arc<Cached>>>,
    refresh: Mutex<()>,
}
impl CatalogSlot {
    fn recent(&self, revision: &str) -> Option<Arc<Cached>> {
        self.snapshot
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .filter(|v| v.revision == revision && v.until > Instant::now())
            .cloned()
    }
}
pub(super) type Catalogs = std::sync::Mutex<HashMap<String, (Instant, Arc<CatalogSlot>)>>;
#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Search {
    pub q: String,
    pub page: u32,
    pub channel: String,
    pub refresh: bool,
}
#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct Item {
    pub id: String,
    #[serde(flatten)]
    pub song: Song,
    stream: String,
    download: String,
    cover: String,
    website: String,
    lyrics: String,
    section: String,
}
#[derive(Deserialize)]
struct Manifest {
    tracks: Vec<Item>,
}
const LIMIT: usize = 40;
fn invalid() -> CoreError {
    bad("音乐源返回格式不正确，请检查来源类型和地址")
}
fn absent() -> CoreError {
    CoreError::not_found("来源中已找不到该曲目")
}
fn text(v: &Value, k: &str) -> String {
    match &v[k] {
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.to_owned(),
        _ => String::new(),
    }
}
fn number(v: &Value, k: &str) -> f64 {
    text(v, k)
        .parse()
        .ok()
        .filter(|a: &f64| a.is_finite())
        .unwrap_or(0.)
}
fn shorten(value: &str) -> String {
    value
        .trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(256)
        .collect()
}
fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 256 && !id.chars().any(char::is_control)
}
fn allowed_lyrics(v: &str) -> Option<String> {
    (!v.trim().is_empty() && v.len() <= 512 * 1024).then(|| v.to_owned())
}

impl Source {
    fn sub(&self, op: &str, id: Option<&str>) -> Result<Url> {
        let mut u = self
            .base()?
            .join(&format!("rest/{op}.view"))
            .map_err(|_| invalid())?;
        u.query_pairs_mut()
            .append_pair("apiKey", &self.config.key)
            .append_pair("v", "1.16.1")
            .append_pair("c", "Meridian")
            .append_pair("f", "json");
        if let Some(id) = id {
            u.query_pairs_mut().append_pair("id", id);
        }
        Ok(u)
    }
    fn jam(&self) -> Result<Url> {
        let mut u = self.base()?;
        u.query_pairs_mut()
            .append_pair("client_id", &self.config.key)
            .append_pair("format", "json")
            .append_pair("audioformat", "mp32")
            .append_pair("audiodlformat", "mp32");
        Ok(u)
    }
    fn item(&self, mut item: Item) -> Result<Entry> {
        if !valid_id(&item.id) || item.song.title.trim().is_empty() {
            return Err(invalid());
        }
        let base = self.base()?;
        let optional = |u: &str| -> Result<Option<Url>> {
            if u.is_empty() {
                Ok(None)
            } else {
                network::resource(&base, u, self.jamendo()).map(Some)
            }
        };
        let stream = optional(&item.stream)?;
        let picture = optional(&item.cover)?;
        let download = if self.config.downloads {
            optional(&item.download)?
        } else {
            None
        };
        let website = optional(&item.website)?
            .filter(|v| v.query().is_none() && v.scheme() == "https")
            .map(|v| v.to_string());
        if stream.is_none() && website.is_none() && download.is_none() {
            return Err(invalid());
        }
        let s = &mut item.song;
        s.title = shorten(&s.title);
        s.artist = shorten(&s.artist);
        s.album = shorten(&s.album);
        s.album_artist = shorten(if s.album_artist.is_empty() {
            &s.artist
        } else {
            &s.album_artist
        });
        s.quality = shorten(&s.quality);
        s.recording = shorten(&s.recording);
        s.duration = s.duration.clamp(0., 7. * 86400.);
        Ok(Entry {
            row: Track {
                id: item.id,
                source: self.config.id.clone(),
                song: item.song,
                cover: picture.is_some(),
                playable: stream.is_some(),
                downloadable: download.is_some(),
                website,
                version: self.revision.clone(),
                path: None,
                count: None,
            },
            stream,
            download,
            picture,
            lyrics: allowed_lyrics(&item.lyrics),
            section: shorten(&item.section),
        })
    }
    fn map_sub(&self, v: &Value) -> Result<Entry> {
        let id = text(v, "id");
        if !valid_id(&id) || v["isDir"] == true || v["isVideo"] == true || v["type"] == "video" {
            return Err(invalid());
        }
        let cover = text(v, "coverArt");
        let quality = [
            text(v, "suffix").to_uppercase(),
            v.get("bitRate")
                .map(|n| format!("{n} kbps"))
                .unwrap_or_default(),
        ]
        .into_iter()
        .filter(|v| !v.is_empty())
        .collect::<Vec<_>>()
        .join(" · ");
        let stream = self.sub("stream", Some(&id))?;
        let download = self.sub("download", Some(&id))?;
        self.item(Item {
            id,
            song: Song {
                title: text(v, "title"),
                artist: text(v, "artist"),
                album: text(v, "album"),
                album_artist: text(v, "albumArtist"),
                duration: number(v, "duration"),
                quality,
                number: number(v, "track") as u32,
                disc: number(v, "discNumber") as u32,
                recording: v["isrc"]
                    .as_array()
                    .and_then(|a| a.first())
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned(),
            },
            stream: stream.into(),
            download: download.into(),
            cover: if cover.is_empty() {
                String::new()
            } else {
                self.sub("getCoverArt", Some(&cover))?.into()
            },
            ..Default::default()
        })
    }
    fn map_jam(&self, v: &Value) -> Result<Entry> {
        let download = if v["audiodownload_allowed"] == true {
            text(v, "audiodownload")
        } else {
            String::new()
        };
        self.item(Item {
            id: text(v, "id"),
            song: Song {
                title: text(v, "name"),
                artist: text(v, "artist_name"),
                album: text(v, "album_name"),
                duration: number(v, "duration"),
                quality: "MP3 · 许可版本".into(),
                ..Default::default()
            },
            stream: text(v, "audio"),
            cover: text(v, "image"),
            download,
            ..Default::default()
        })
    }
}

impl Music {
    // Reuse a just-returned playback/cover locator instead of performing a
    // second metadata lookup for every visible row. No raw URL goes to the UI.
    fn remember(&self, e: Entry) -> Track {
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let row = e.row.clone();
        entries.push_front((Instant::now(), e));
        entries.truncate(192);
        row
    }
    pub(super) fn invalidate(&self, id: &str) {
        self.entries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|(_, e)| e.row.source != id);
        self.catalogs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id);
    }
    async fn json(&self, src: &Source, url: Url, lookup: Lookup) -> Result<Value> {
        let client = self.client()?;
        tokio::time::timeout(Duration::from_secs(14), async {
            // Wait for the lower-priority quota first. Never hold a playback
            // permit while a batch, artwork or lyrics request is in the queue.
            let _background = if lookup == Lookup::Play {
                None
            } else {
                Some(
                    self.background_requests
                        .acquire()
                        .await
                        .map_err(|_| invalid())?,
                )
            };
            let _permit = self.requests.acquire().await.map_err(|_| invalid())?;
            let response = network::get(&client, url, src.jamendo(), None, None).await?;
            let data = network::bounded(response, 4 * 1024 * 1024).await?;
            let value: Value = if data.len() > 128 * 1024 {
                tokio::task::spawn_blocking(move || serde_json::from_slice(&data))
                    .await
                    .map_err(|_| invalid())?
                    .map_err(|_| invalid())?
            } else {
                serde_json::from_slice(&data).map_err(|_| invalid())?
            };
            if src.config.kind == "subsonic" && value["subsonic-response"]["status"] != "ok"
                || src.jamendo() && value["headers"]["status"] != "success"
            {
                return Err(bad("来源拒绝了请求，请确认密钥、访问权限及兼容版本"));
            }
            Ok(value)
        })
        .await
        .map_err(|_| CoreError::ToolUnavailable("音乐源响应超时".into()))?
    }

    async fn catalog(&self, src: &Source, refresh: bool, lookup: Lookup) -> Result<Arc<Cached>> {
        let slot = {
            let mut map = self.catalogs.lock().unwrap_or_else(|e| e.into_inner());
            if map.len() >= 6 && !map.contains_key(&src.config.id) {
                if let Some(k) = map
                    .iter()
                    .min_by_key(|(_, (at, _))| *at)
                    .map(|(id, _)| id.clone())
                {
                    map.remove(&k);
                }
            }
            let now = Instant::now();
            let item = map
                .entry(src.config.id.clone())
                .or_insert_with(|| (now, Arc::default()));
            item.0 = now;
            item.1.clone()
        };
        // An explicit refresh or permission check must not lock out a range
        // request on a still-valid recording. Never serve an expired revision.
        if !refresh {
            if let Some(snapshot) = slot.recent(&src.revision) {
                return Ok(snapshot);
            }
        }
        let _refresh = slot.refresh.lock().await;
        if !refresh {
            if let Some(snapshot) = slot.recent(&src.revision) {
                return Ok(snapshot);
            }
        }
        let data = self.json(src, src.base()?, lookup).await?;
        let site = src.clone();
        // Parsing and validating a large user catalog must not stall an async
        // worker that is also responsible for delivering audio.
        let cached = tokio::task::spawn_blocking(move || -> Result<Cached> {
            let m: Manifest = serde_json::from_value(data).map_err(|_| invalid())?;
            if m.tracks.len() > 10000 {
                return Err(bad("单个在线目录最多 10000 首"));
            }
            let mut lookup = HashMap::with_capacity(m.tracks.len());
            let mut entries = Vec::with_capacity(m.tracks.len());
            let mut terms = Vec::with_capacity(m.tracks.len());
            let mut channels = Vec::new();
            let mut seen = HashSet::new();
            for t in m.tracks {
                if lookup.insert(t.id.clone(), entries.len()).is_some() {
                    return Err(bad("目录中出现重复曲目编号"));
                }
                let entry = site.item(t)?;
                let song = &entry.row.song;
                // Normalize once per immutable snapshot instead of allocating
                // five lowercase strings per song on every search keystroke.
                terms.push(
                    [
                        song.title.as_str(),
                        &song.album,
                        &song.artist,
                        &song.album_artist,
                        &entry.section,
                    ]
                    .join("\0")
                    .to_lowercase(),
                );
                if channels.len() < 32
                    && !entry.section.is_empty()
                    && entry.section.len() <= 120
                    && seen.insert(entry.section.clone())
                {
                    channels.push(entry.section.clone());
                }
                entries.push(entry);
            }
            Ok(Cached {
                revision: site.revision,
                until: Instant::now() + Duration::from_secs(90),
                entries,
                lookup,
                terms,
                channels,
            })
        })
        .await
        .map_err(|_| invalid())??;
        let cache = Arc::new(cached);
        *slot.snapshot.lock().unwrap_or_else(|e| e.into_inner()) = Some(cache.clone());
        Ok(cache)
    }
    pub(super) async fn browse(&self, src: &Source, q: Search) -> Result<Page> {
        if q.page > 250 || q.q.len() > 512 || q.channel.len() > 128 {
            return Err(bad("搜索参数超出限制"));
        }
        let offset = q.page as usize * LIMIT;
        let query = q.q.trim();
        let mut items = Vec::new();
        let mut channels = Vec::new();
        match src.config.kind.as_str() {
            "catalog" => {
                let catalog = self.catalog(src, q.refresh, Lookup::Browse).await?;
                if query.is_empty() {
                    channels.clone_from(&catalog.channels);
                }
                let term = query.to_lowercase();
                let iter = catalog
                    .entries
                    .iter()
                    .zip(&catalog.terms)
                    .filter(|(e, searchable)| {
                        (term.is_empty() || searchable.contains(&term))
                            && match q.channel.as_str() {
                                "download" => e.row.downloadable,
                                "" => true,
                                k => k.strip_prefix("section:") == Some(e.section.as_str()),
                            }
                    })
                    .skip(offset)
                    .take(LIMIT + 1);
                items.extend(iter.map(|(e, _)| e.row.clone()));
            }
            "subsonic" => {
                let random = query.is_empty();
                let mut u = src.sub(if random { "getRandomSongs" } else { "search3" }, None)?;
                if random {
                    u.query_pairs_mut().append_pair("size", &LIMIT.to_string());
                } else {
                    u.query_pairs_mut()
                        .append_pair("query", query)
                        .append_pair("albumCount", "0")
                        .append_pair("artistCount", "0")
                        .append_pair("songCount", &(LIMIT + 1).to_string())
                        .append_pair("songOffset", &offset.to_string());
                }
                let response = self.json(src, u, Lookup::Browse).await?;
                let field = if random {
                    "randomSongs"
                } else {
                    "searchResult3"
                };
                if let Some(list) = response["subsonic-response"][field]["song"].as_array() {
                    for row in list.iter().take(LIMIT + 1) {
                        if row["isVideo"] != true && row["type"] != "video" {
                            items.push(self.remember(src.map_sub(row)?));
                        }
                    }
                }
            }
            "jamendo" => {
                let mut u = src.jam()?;
                let order = match q.channel.as_str() {
                    "new" => "releasedate_desc",
                    "popular" => "popularity_week",
                    "all" => "popularity_total",
                    _ => "relevance",
                };
                u.query_pairs_mut()
                    .append_pair("limit", &(LIMIT + 1).to_string())
                    .append_pair("offset", &offset.to_string());
                if query.is_empty() {
                    u.query_pairs_mut().append_pair(
                        "order",
                        if order == "relevance" {
                            "popularity_week"
                        } else {
                            order
                        },
                    );
                } else {
                    u.query_pairs_mut().append_pair("search", query);
                }
                let data = self.json(src, u, Lookup::Browse).await?;
                for v in data["results"]
                    .as_array()
                    .ok_or_else(invalid)?
                    .iter()
                    .take(LIMIT + 1)
                {
                    items.push(self.remember(src.map_jam(v)?))
                }
            }
            _ => return Err(invalid()),
        }
        let more = items.len() > LIMIT;
        items.truncate(LIMIT);
        Ok(Page {
            items,
            more,
            channels,
        })
    }
    pub(super) async fn resolve(&self, src: &Source, id: &str, lookup: Lookup) -> Result<Entry> {
        let fresh = lookup == Lookup::Original;
        if !valid_id(id) {
            return Err(absent());
        }
        if !fresh && src.config.kind != "catalog" {
            let cache = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            if let Some((_, e)) = cache.iter().find(|(at, e)| {
                at.elapsed() < Duration::from_secs(45)
                    && e.row.source == src.config.id
                    && e.row.version == src.revision
                    && e.row.id == id
            }) {
                return Ok(e.clone());
            }
        }
        let e = match src.config.kind.as_str() {
            "catalog" => {
                let catalog = self.catalog(src, fresh, lookup).await?;
                let pos = catalog.lookup.get(id).ok_or_else(absent)?;
                catalog.entries[*pos].clone()
            }
            "subsonic" => {
                let data = self
                    .json(src, src.sub("getSong", Some(id))?, lookup)
                    .await?;
                src.map_sub(&data["subsonic-response"]["song"])?
            }
            "jamendo" => {
                let mut u = src.jam()?;
                u.query_pairs_mut()
                    .append_pair("id", id)
                    .append_pair("include", "lyrics");
                let data = self.json(src, u, lookup).await?;
                let v = data["results"].get(0).ok_or_else(absent)?;
                let mut e = src.map_jam(v)?;
                e.lyrics = allowed_lyrics(&text(v, "lyrics"));
                e
            }
            _ => return Err(invalid()),
        };
        if e.row.id != id {
            return Err(absent());
        }
        Ok(e)
    }
    pub(super) async fn lyrics(&self, src: &Source, id: &str) -> Result<Option<String>> {
        if !valid_id(id) {
            return Err(absent());
        }
        if src.config.kind != "subsonic" {
            return Ok(self
                .resolve(
                    src,
                    id,
                    if src.jamendo() {
                        Lookup::Original
                    } else {
                        Lookup::Browse
                    },
                )
                .await?
                .lyrics);
        }
        let data = self
            .json(src, src.sub("getLyricsBySongId", Some(id))?, Lookup::Browse)
            .await?;
        let v = &data["subsonic-response"]["lyricsList"]["structuredLyrics"][0];
        let Some(lines) = v["line"].as_array() else {
            return Ok(None);
        };
        let mut out = String::new();
        for line in lines.iter().take(10000) {
            if let Some(ms) = line["start"].as_u64() {
                out.push_str(&format!(
                    "[{:02}:{:02}.{:03}]",
                    ms / 60000,
                    (ms / 1000) % 60,
                    ms % 1000
                ));
            }
            out.push_str(&text(line, "value"));
            out.push('\n');
        }
        Ok(allowed_lyrics(&out))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::routes::music::sources::Settings;
    use serde_json::json;
    #[test]
    fn download_permission_requires_an_explicit_grant_on_both_sides() {
        let mut source = Source {
            config: Settings {
                kind: "jamendo".into(),
                name: "开放平台".into(),
                endpoint: "https://api.jamendo.com/v3.0/tracks/".into(),
                enabled: true,
                downloads: true,
                key: "not-a-real-key".into(),
                ..Default::default()
            },
            revision: "r".into(),
            needs_key: false,
        };
        let mut value = json!({"id":"17","artist_name":"公开样例","name":"无音频测试","album_name":"样本","duration":"42",
            "audio":"https://storage.jamendo.com/media","audiodownload":"https://storage.jamendo.com/export"});
        assert!(!source.map_jam(&value).unwrap().row.downloadable);
        value["audiodownload_allowed"] = json!(true);
        let track = source.map_jam(&value).unwrap();
        assert!(track.row.downloadable);
        assert_eq!(track.row.song.duration, 42.);
        assert!(!serde_json::to_string(&track.row)
            .unwrap()
            .contains("https://"));
        assert!(!serde_json::to_string(&source)
            .unwrap()
            .contains("not-a-real-key"));
        source.config.downloads = false;
        assert!(!source.map_jam(&value).unwrap().row.downloadable);
        value["audio"] = json!("https://untrusted.example/file.mp3");
        assert!(source.map_jam(&value).is_err());
    }
}
