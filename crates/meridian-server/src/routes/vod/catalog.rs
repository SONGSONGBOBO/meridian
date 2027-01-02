//! Standard on-demand catalogue parsing. Treat publisher identifiers as
//! strings and retain gaps. Missing items never shift subsequent episode IDs.
use super::{bad, sources::Config, Result};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};

pub const MAX_ROWS: usize = 4000;
pub const MAX_EP: usize = 2000;
pub const MAX_LINES: usize = 16;
pub const MAX_VARIANTS: usize = 12000;
pub const MAX_GROUPS: usize = 8;
pub const MAX_PAGE: usize = 60;
const FORMAT: &str = "请提供影片详情、点播片单或完整的 MP4、M3U8 地址";
const INVALID_EP: &str = "分集编号无效、重复或超出片单总集数";
#[derive(Default)]
pub struct List {
    pub rows: Vec<Film>,
    pub skipped: usize,
    pub pages: Option<u32>,
    pub declared: Option<usize>,
}
#[derive(Clone, Default)]
pub struct Film {
    pub key: String,
    pub name: String,
    pub year: String,
    pub area: String,
    pub language: String,
    pub edition: String,
    pub category: String,
    pub cast: String,
    pub aliases: String,
    pub updated_at: Option<i64>,
    pub summary: String,
    pub note: String,
    pub cover: String,
    pub total: Option<usize>,
    pub numbered: bool,
    pub episodes: BTreeMap<usize, Episode>,
}
#[derive(Default, Clone)]
pub struct Episode {
    pub title: String,
    pub lines: Vec<Line>,
    pub duration: Option<f64>,
}
#[derive(Clone)]
pub struct Line {
    pub name: String,
    pub url: String,
    pub format: Format,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Format {
    Mp4,
    Hls,
    Webm,
}
pub fn clean(s: &str, limit: usize) -> String {
    let s = s.trim();
    if s.contains("://")
        || s.contains("token=")
        || s.contains("access_key=")
        || s.contains("signature=")
    {
        return String::new();
    }
    s.chars()
        .filter(|c| {
            !c.is_control() && !matches!(*c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
        })
        .take(limit)
        .collect()
}
pub fn norm(s: &str) -> String {
    s.to_lowercase().split_whitespace().collect()
}
fn clear_markup(s: &str) -> String {
    let mut plain = String::new();
    let mut tag = false;
    for c in s.chars().take(6000) {
        match c {
            '<' => tag = true,
            '>' => {
                tag = false;
                plain.push(' ')
            }
            _ if !tag => plain.push(c),
            _ => {}
        }
    }
    clean(
        &plain
            .replace("&nbsp;", " ")
            .replace("&amp;", "&")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" "),
        480,
    )
}
fn cell(v: &Value) -> String {
    match v {
        Value::String(s) => s.trim().to_owned(),
        Value::Number(n) => n.to_string(),
        _ => String::new(),
    }
}
fn field(record: &Value, keys: &[&str], max: usize) -> String {
    keys.iter()
        .find_map(|k| {
            let s = clean(&cell(&record[*k]), max);
            (!s.is_empty()).then_some(s)
        })
        .unwrap_or_default()
}
fn positive(v: &Value) -> Option<usize> {
    cell(v).parse().ok().filter(|n| *n > 0)
}
fn date(value: &Value) -> Option<i64> {
    let text = cell(value);
    let time = if let Ok(n) = text.parse::<i64>() {
        if n > 1_000_000_000_000 {
            n / 1000
        } else {
            n
        }
    } else if let Ok(t) = chrono::DateTime::parse_from_rfc3339(&text) {
        t.timestamp()
    } else {
        // A zone-less MacCMS field conventionally represents local time in China.
        chrono::NaiveDateTime::parse_from_str(&text, "%Y-%m-%d %H:%M:%S")
            .ok()?
            .and_utc()
            .timestamp()
            - 8 * 3600
    };
    (time > 0 && time <= super::now() + 86400).then_some(time)
}
fn identifier(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= 80
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
}
fn episode_no(name: &str) -> Option<usize> {
    let s = name.trim().strip_prefix('第').unwrap_or(name.trim());
    let s = s
        .strip_prefix("EP")
        .or_else(|| s.strip_prefix("ep"))
        .unwrap_or(s);
    let s = s
        .strip_suffix('集')
        .or_else(|| s.strip_suffix('话'))
        .or_else(|| s.strip_suffix('期'))
        .unwrap_or(s)
        .trim();
    if s.is_empty() || !s.bytes().all(|c| c.is_ascii_digit()) {
        return None;
    }
    Some(s.parse().unwrap_or(usize::MAX))
}
fn complete_count(note: &str) -> Option<usize> {
    let text = note.trim();
    let raw = text
        .strip_prefix('全')
        .and_then(|s| s.strip_suffix('集'))
        .or_else(|| text.strip_suffix("集全"))?;
    raw.trim()
        .parse::<usize>()
        .ok()
        .filter(|n| *n > 0 && *n <= MAX_EP)
}
fn line(raw: &str, label: &str, format: &str) -> Option<Line> {
    let url = raw.trim();
    if url.is_empty()
        || url.len() > 8192
        || url.contains(['|', '\\', '<', '>', '"', '#'])
        || url.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return None;
    }
    let path = url.split('?').next()?.to_lowercase();
    let format = if path.ends_with(".m3u8") || matches!(format, "hls" | "m3u8") {
        Format::Hls
    } else if path.ends_with(".webm") || format == "webm" {
        Format::Webm
    } else if path.ends_with(".mp4") || path.ends_with(".m4v") || format == "mp4" {
        Format::Mp4
    } else {
        return None;
    };
    Some(Line {
        name: clean(label, 48),
        url: url.to_owned(),
        format,
    })
}
pub(super) fn route(value: &Value) -> Option<Line> {
    if let Some(url) = value.as_str() {
        return line(url, "", "");
    }
    line(
        value["url"].as_str()?,
        &field(value, &["name", "label"], 48),
        &field(value, &["format"], 12),
    )
}

impl Film {
    pub fn stub(&self) -> bool {
        self.episodes.is_empty() && !self.key.is_empty()
    }
    pub fn length(&self) -> usize {
        self.total
            .unwrap_or(0)
            .max(self.episodes.last_key_value().map_or(0, |(n, _)| *n))
    }
    pub fn has_candidate(&self, c: &Config) -> bool {
        self.episodes
            .values()
            .any(|e| e.lines.iter().any(|l| c.resolve(&l.url).is_ok()))
    }
    pub fn filter(&mut self, c: &Config) {
        for ep in self.episodes.values_mut() {
            let mut seen = HashSet::new();
            ep.lines
                .retain(|l| c.resolve(&l.url).is_ok() && seen.insert(l.url.clone()));
        }
        if c.resolve(&self.cover).is_err() {
            self.cover.clear()
        }
    }
    pub fn matches(&self, keyword: &str) -> bool {
        let key = norm(keyword);
        key.is_empty()
            || [
                &self.name,
                &self.cast,
                &self.aliases,
                &self.category,
                &self.year,
                &self.area,
            ]
            .iter()
            .any(|s| norm(s).contains(&key))
    }
    pub fn compatible(&self, b: &Self) -> bool {
        self.numbered
            && b.numbered
            && self.total.is_some()
            && self.total == b.total
            && norm(&self.name) == norm(&b.name)
            && norm(&self.edition) == norm(&b.edition)
            && norm(&self.language) == norm(&b.language)
            && norm(&self.year) == norm(&b.year)
            && norm(&self.area) == norm(&b.area)
    }
    pub fn bytes(&self) -> usize {
        1024 + self.key.len()
            + self.name.len()
            + self.summary.len()
            + self.cast.len()
            + self.aliases.len()
            + self.cover.len()
            + self
                .episodes
                .values()
                .map(|e| {
                    128 + e.title.len()
                        + e.lines
                            .iter()
                            .map(|l| 128 + l.name.len() + l.url.len())
                            .sum::<usize>()
                })
                .sum::<usize>()
    }
    pub fn summary(&self) -> Value {
        let available = self
            .episodes
            .values()
            .filter(|ep| !ep.lines.is_empty())
            .count();
        json!({"title":self.name,"year":self.year,"area":self.area,"language":self.language,
            "edition":self.edition,"category":self.category,"cast":self.cast,"note":self.note,
            "summary":self.summary,"total":self.total,"listed":self.length(),"available":available,"updatedAt":self.updated_at,
            "hasPoster":!self.cover.is_empty(),"numbered":self.numbered,"pending":self.stub()})
    }
    fn add_groups(&mut self, groups: &str, labels: &str) -> Result<()> {
        let names = if labels.contains("$$$") {
            labels.split("$$$").collect::<Vec<_>>()
        } else {
            labels.split(',').collect::<Vec<_>>()
        };
        let mut identities: HashMap<String, usize> = HashMap::new();
        for (g, block) in groups.split("$$$").enumerate() {
            if g >= MAX_LINES {
                return Err(bad("同一作品最多 16 组播放线路"));
            }
            let mut seen = HashSet::new();
            for (idx, item) in block
                .split('#')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .enumerate()
            {
                let (label, url) = if item.starts_with("http://") || item.starts_with("https://") {
                    ("", item)
                } else {
                    item.split_once('$').unwrap_or(("", item))
                };
                let name = clean(label, 120);
                let n = if let Some(n) = episode_no(&name) {
                    n
                } else {
                    self.numbered = false;
                    let key = if name.is_empty() {
                        format!("unnamed-{g}-{idx}")
                    } else {
                        name.clone()
                    };
                    let mut next = idx + 1;
                    while self.episodes.contains_key(&next) {
                        next += 1
                    }
                    *identities.entry(key).or_insert(next)
                };
                if !(1..=MAX_EP).contains(&n) || !seen.insert(n) {
                    return Err(bad(INVALID_EP));
                }
                let episode = self.episodes.entry(n).or_insert_with(|| Episode {
                    title: if name.is_empty() {
                        format!("第 {n} 集")
                    } else {
                        name.clone()
                    },
                    ..Default::default()
                });
                if episode_no(&name).is_some() && episode_no(&episode.title).is_none() {
                    return Err(bad(INVALID_EP));
                }
                if let Some(l) = line(url, names.get(g).unwrap_or(&""), "") {
                    if episode.lines.len() >= MAX_LINES {
                        return Err(bad("每集最多 16 条线路"));
                    }
                    episode.lines.push(l);
                }
            }
        }
        Ok(())
    }
    fn add_episodes(&mut self, episodes: &[Value]) -> Result<()> {
        if episodes.len() > MAX_EP {
            return Err(bad(INVALID_EP));
        }
        for (index, ep) in episodes.iter().enumerate() {
            let n = if let Some(v) = ep.get("number") {
                positive(v).ok_or_else(|| bad(INVALID_EP))?
            } else {
                self.numbered = false;
                index + 1
            };
            if n > MAX_EP || self.episodes.contains_key(&n) {
                return Err(bad(INVALID_EP));
            }
            let mut title = field(ep, &["title", "name"], 120);
            if title.is_empty() {
                title = format!("第 {n} 集")
            }
            let mut lines: Vec<_> = route(ep).into_iter().collect();
            if let Some(extra) = ep["lines"].as_array() {
                lines.extend(extra.iter().filter_map(route));
            }
            if lines.len() > MAX_LINES {
                return Err(bad("每集最多 16 条线路"));
            }
            let duration = ep["duration"].as_f64().filter(|s| *s > 0.0 && *s < 86400.0);
            self.episodes.insert(
                n,
                Episode {
                    title,
                    lines,
                    duration,
                },
            );
        }
        Ok(())
    }
}

fn record(v: &Value, cms: bool) -> Result<Film> {
    let key = cell(v.get("vod_id").unwrap_or(&v["id"]));
    let mut title = field(v, &["vod_name", "title", "name"], 160);
    if title.is_empty() && !cms {
        title = "未命名作品".into()
    }
    if title.is_empty() {
        return Err(bad(FORMAT));
    }
    let note = field(v, &["vod_remarks", "note", "remarks"], 80);
    let total =
        positive(v.get("vod_total").unwrap_or(&v["total"])).or_else(|| complete_count(&note));
    if total.is_some_and(|n| n > MAX_EP) {
        return Err(bad("单部作品最多 2000 集"));
    }
    let mut film = Film {
        key: if identifier(&key) { key } else { String::new() },
        name: title,
        numbered: true,
        total,
        year: field(v, &["vod_year", "year"], 12),
        area: field(v, &["vod_area", "area"], 40),
        language: field(v, &["vod_lang", "language", "lang"], 40),
        edition: field(v, &["vod_version", "edition", "version"], 64),
        category: field(v, &["type_name", "vod_class", "category", "type"], 64),
        cast: field(v, &["vod_actor", "cast", "actors"], 160),
        aliases: field(v, &["aliases", "vod_en", "vod_sub"], 200),
        updated_at: date(v.get("vod_time").unwrap_or(&v["updatedAt"])),
        summary: clear_markup(&cell(v.get("vod_content").unwrap_or(&v["summary"]))),
        note,
        cover: cell(v.get("vod_pic").unwrap_or(&v["cover"])),
        ..Default::default()
    };
    if let Some(groups) = v["vod_play_url"].as_str().filter(|s| !s.trim().is_empty()) {
        film.add_groups(groups, v["vod_play_from"].as_str().unwrap_or_default())?;
    } else if let Some(eps) = v["episodes"].as_array() {
        film.add_episodes(eps)?
    } else if route(v).is_some() || v["lines"].is_array() {
        film.add_episodes(std::slice::from_ref(v))?;
    } else if !cms || film.key.is_empty() {
        return Err(bad(FORMAT));
    }
    if film.total.is_some_and(|n| {
        film.episodes
            .last_key_value()
            .is_some_and(|(&pos, _)| pos > n)
    }) {
        return Err(bad(INVALID_EP));
    }
    Ok(film)
}
pub fn parse_rows(
    rows: &[Value],
    cms: bool,
    pages: Option<u32>,
    declared: Option<usize>,
) -> Result<List> {
    let mut output = List {
        pages,
        declared,
        ..Default::default()
    };
    if rows.len() > MAX_ROWS {
        return Err(bad("片单最多 4000 部作品，请拆分导入"));
    }
    let mut variants = 0;
    let mut bytes = 0;
    for obj in rows {
        let film = match record(obj, cms) {
            Ok(f) => f,
            Err(e) if rows.len() == 1 => return Err(e),
            Err(_) => {
                output.skipped += 1;
                continue;
            }
        };
        variants += film
            .episodes
            .values()
            .map(|ep| ep.lines.len().max(1))
            .sum::<usize>();
        bytes += film.bytes();
        if variants > MAX_VARIANTS || bytes > 16 * 1024 * 1024 {
            return Err(bad("片单包含的分集或线路过多，请拆分来源"));
        }
        output.rows.push(film)
    }
    Ok(output)
}

pub(super) fn text_rows(raw: &str) -> Result<Vec<Value>> {
    if raw.lines().any(|l| l.trim_start().starts_with("#EXT-X-")) {
        return Err(bad("请粘贴 HLS 点播清单的原始地址，不要粘贴分片内容"));
    }
    let mut rows = Vec::new();
    let mut title = String::new();
    let mut grouped = String::new();
    for line in raw.lines().map(str::trim).filter(|s| !s.is_empty()) {
        if line.starts_with("#EXTINF:") {
            title = line
                .rsplit_once(',')
                .map_or("", |(_, t)| t)
                .trim()
                .to_owned();
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        if !line.starts_with("http") && line.contains('$') {
            if !grouped.is_empty() {
                grouped.push('#')
            }
            grouped.push_str(line);
            continue;
        }
        let (name, url) = if !line.starts_with("http") {
            line.split_once(',').unwrap_or((&title, line))
        } else {
            (title.as_str(), line)
        };
        if url.trim() == "#genre#" {
            continue;
        }
        let name = if name.trim().is_empty() {
            format!("影片 {}", rows.len() + 1)
        } else {
            name.trim().to_owned()
        };
        rows.push(json!({"title":name,"url":url.trim()}));
        title.clear();
        if rows.len() > MAX_ROWS {
            return Err(bad("片单超过 4000 部作品"));
        }
    }
    if !grouped.is_empty() {
        rows.push(json!({"title":"分集片单","vod_play_url":grouped}))
    }
    if rows.is_empty() {
        return Err(bad(FORMAT));
    }
    Ok(rows)
}
pub fn read(raw: &str, cms: bool) -> Result<List> {
    if !raw.starts_with(['{', '[']) {
        if cms {
            return Err(bad("接口没有返回标准 CMS 数据"));
        }
        return parse_rows(&text_rows(raw)?, false, None, None);
    }
    let obj: Value = serde_json::from_str(raw).map_err(|_| bad("片单 JSON 不完整或格式不正确"))?;
    // A number of CMS implementations send HTTP 200 even on failure and
    // include an empty list. Don't report those as a successful search or
    // echo their messages, which can contain private URLs.
    if cms
        && (obj
            .get("code")
            .is_some_and(|code| !matches!(cell(code).as_str(), "1" | "200"))
            || obj["success"] == false)
    {
        return Err(bad("CMS 接口返回错误，请检查服务状态和访问权限"));
    }
    let list = obj
        .as_array()
        .or_else(|| obj["list"].as_array())
        .or_else(|| obj["items"].as_array());
    if let Some(list) = list {
        return parse_rows(
            list,
            cms,
            positive(&obj["pagecount"]).map(|n| n.min(10000) as u32),
            positive(&obj["total"]),
        );
    }
    if cms && obj.get("vod_name").is_none() {
        return Err(bad("没有找到 CMS 的 list 数据"));
    }
    parse_rows(&[obj], cms, None, None)
}
