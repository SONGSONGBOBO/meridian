//! Source discovery. The full directory, a listed entry, and a media URL
//! are different facts. A missing episode never inherits another episode's URL.
use super::{bili, net::Remote, Error, Lab, Result, INVALID, UNSUPPORTED};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashSet;
use url::Url;

pub const LIMIT: usize = 500;
pub const LIMIT_ERROR: Error = Error("limit", "验证版一次最多处理 500 集、每集 8 条线路。");
const NO_LINK: Error = Error("unlisted", "这集没有公开的媒体入口，不能在本次验证中播放。");

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Input {
    kind: String,
    #[serde(default)]
    value: String,
}

pub struct Catalog {
    pub provider: &'static str,
    pub title: String,
    pub episodes: Vec<Episode>,
    pub total: Option<usize>,
}
#[derive(Clone)]
pub struct Episode {
    pub name: String,
    pub number: usize,
    pub routes: Vec<Route>,
    pub labels: Vec<String>,
    pub status: &'static str,
}
#[derive(Clone)]
pub enum Route {
    Mp4(Remote),
    Hls(Remote),
    Bili(String),
    FixturePair,
}
impl Episode {
    pub fn new(number: usize, name: String, routes: Vec<Route>) -> Self {
        let status = if routes.is_empty() {
            "missing"
        } else {
            "candidate"
        };
        Self {
            number,
            name,
            routes,
            labels: Vec::new(),
            status,
        }
    }
    pub fn select(&self, first: usize) -> Result<impl Iterator<Item = (usize, &Route)>> {
        if self.routes.is_empty() {
            return Err(NO_LINK);
        }
        if first >= self.routes.len() {
            return Err(INVALID);
        }
        Ok(self
            .routes
            .iter()
            .enumerate()
            .cycle()
            .skip(first)
            .take(self.routes.len()))
    }
}
impl Catalog {
    fn view_row(e: &Episode) -> Value {
        json!({"number":e.number,"title":e.name,"state":e.status,"lines":e.routes.len(),"labels":e.labels})
    }
    pub fn view(&self) -> Value {
        json!({"provider":self.provider,"title":self.title,"total":self.total,
            "episodes":self.episodes.iter().map(Self::view_row).collect::<Vec<_>>()})
    }
}
pub fn text(s: &str) -> String {
    let s = s.trim();
    if s.contains("://") || s.contains('?') {
        return String::new();
    }
    s.chars()
        .filter(|c| {
            !c.is_control() && !matches!(*c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
        })
        .take(100)
        .collect()
}
fn name(s: Option<&str>, default: &str) -> String {
    let s = text(s.unwrap_or_default());
    if s.is_empty() {
        default.to_string()
    } else {
        s
    }
}
pub fn digits(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 20
        && id.bytes().all(|c| c.is_ascii_digit())
        && !id.starts_with('0')
}

pub async fn inspect(lab: &Lab, input: Input) -> Result<Catalog> {
    let value = input.value.trim();
    match input.kind.as_str() {
        "hongguo" => hongguo(lab, &red_id(value)?).await,
        "bili" => bili::inspect(lab, value).await,
        "standard" => standard(value),
        "demo" => demo(
            lab.fixture
                .ok_or(Error("no_demo", "此启动方式未启用本机合成样本。"))?,
        ),
        _ => Err(INVALID),
    }
}
fn demo(port: u16) -> Result<Catalog> {
    let mp4 = |path| Route::Mp4(Remote::fixture(port, path));
    Ok(Catalog {
        provider: "demo",
        title: "播放测试片单".into(),
        total: Some(3),
        episodes: vec![
            Episode::new(
                1,
                "第 1 集 · MP4 备用线路".into(),
                vec![mp4("offline.mp4"), mp4("intro.mp4")],
            ),
            Episode::new(
                2,
                "第 2 集 · HLS 点播".into(),
                vec![Route::Hls(Remote::fixture(port, "master.m3u8"))],
            ),
            Episode::new(3, "第 3 集 · 音视频分轨".into(), vec![Route::FixturePair]),
        ],
    })
}

fn red_id(value: &str) -> Result<String> {
    if digits(value) {
        return Ok(value.into());
    }
    let url = Url::parse(value).map_err(|_| INVALID)?;
    if url.scheme() != "https"
        || url.host_str() != Some("hongguoduanju.com")
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(INVALID);
    }
    let id = match url.path() {
        "/detail" => url
            .query_pairs()
            .find(|(k, _)| k == "series_id")
            .map(|(_, v)| v.into_owned()),
        path => path.strip_prefix("/player/").map(str::to_string),
    };
    id.filter(|id| digits(id)).ok_or(INVALID)
}
async fn hongguo(lab: &Lab, id: &str) -> Result<Catalog> {
    // Only the public, uncredentialed series landing page, never a guessed
    // episode URL. No enumeration of /player/<id>/<...>, account or app API.
    let page = Remote::new(&format!("https://hongguoduanju.com/player/{id}"))?;
    let (_, html) = lab.net.text(&page, 2 * 1024 * 1024).await?;
    let graph = html
        .split("<script")
        .skip(1)
        .filter_map(|part| {
            let (tag, body) = part.split_once('>')?;
            if !tag.contains("application/ld+json") {
                return None;
            }
            let (raw, _) = body.split_once("</script>")?;
            serde_json::from_str::<Value>(raw.trim())
                .ok()
                .filter(|v| v["@graph"].is_array())
        })
        .next()
        .ok_or(Error("metadata", "没有读到公开的红果分集信息。"))?;
    red_graph(&graph, id)
}
fn red_graph(data: &Value, id: &str) -> Result<Catalog> {
    let nodes = data["@graph"].as_array().ok_or(INVALID)?;
    let work = nodes
        .iter()
        .find(|v| {
            matches!(v["@type"].as_str(), Some("TVSeason" | "TVSeries"))
                && v["numberOfEpisodes"].is_number()
        })
        .ok_or(INVALID)?;
    let total = work["numberOfEpisodes"].as_u64().ok_or(INVALID)? as usize;
    if !(1..=LIMIT).contains(&total) {
        return Err(LIMIT_ERROR);
    }
    let listed: HashSet<_> = work["episode"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|e| e["episodeNumber"].as_u64())
        .collect();
    let page = format!("https://hongguoduanju.com/player/{id}");
    let first = nodes
        .iter()
        .find(|node| node["@type"] == "TVEpisode" && node["episodeNumber"] == 1)
        .and_then(|node| node["url"].as_str())
        .filter(|u| *u == page || u.starts_with(&format!("{page}/")));
    let stream = nodes
        .iter()
        .find(|node| {
            node["@type"] == "VideoObject" && first.is_some() && node["url"].as_str() == first
        })
        .and_then(|o| o["contentUrl"].as_str())
        .and_then(|raw| Remote::new(raw).ok())
        .filter(|src| {
            src.url.host_str() == Some("hongguoduanju.com")
                && src.url.path().starts_with("/video/")
                && src.url.path().ends_with(".mp4")
        });
    let episodes = (1..=total)
        .map(|number| {
            let mut ep = Episode::new(number, format!("第 {number} 集"), vec![]);
            if listed.contains(&(number as u64)) {
                ep.status = "listed"
            }
            if number == 1 {
                if let Some(link) = stream.clone() {
                    ep.routes.push(Route::Mp4(link));
                    ep.status = "candidate"
                }
            }
            ep
        })
        .collect();
    Ok(Catalog {
        provider: "hongguo",
        title: name(work["name"].as_str(), "红果短剧"),
        total: Some(total),
        episodes,
    })
}

fn direct(raw: &str) -> Result<Route> {
    let media = Remote::new(raw.trim())?;
    let path = media.url.path().to_ascii_lowercase();
    if path.ends_with(".m3u8") {
        Ok(Route::Hls(media))
    } else if path.ends_with(".mp4") || path.ends_with(".m4v") {
        Ok(Route::Mp4(media))
    } else {
        Err(UNSUPPORTED)
    }
}
pub fn standard(raw: &str) -> Result<Catalog> {
    if raw.len() > 320 * 1024 {
        return Err(LIMIT_ERROR);
    }
    if raw.starts_with("https://") && !raw.contains('\n') {
        return Ok(Catalog {
            provider: "standard",
            title: "单集点播".into(),
            total: None,
            episodes: vec![Episode::new(1, "视频 1".into(), vec![direct(raw)?])],
        });
    }
    if raw.starts_with('{') || raw.starts_with('[') {
        let value: Value = serde_json::from_str(raw).map_err(|_| INVALID)?;
        let obj = if let Some(list) = value.as_array().or_else(|| value["list"].as_array()) {
            if list.len() != 1 {
                return Err(Error("one", "请一次粘贴一部作品的详情，避免合并不同作品。"));
            }
            &list[0]
        } else {
            &value
        };
        if let Some(s) = obj["vod_play_url"].as_str() {
            return groups(
                s,
                name(obj["vod_name"].as_str(), "CMS 片单"),
                number(&obj["vod_total"])?,
            );
        }
        let eps = obj["episodes"].as_array().ok_or(INVALID)?;
        if eps.len() > LIMIT {
            return Err(LIMIT_ERROR);
        }
        let mut entries = Vec::new();
        for (i, ep) in eps.iter().enumerate() {
            let n = if ep["number"].is_null() {
                i + 1
            } else {
                number(&ep["number"])?.ok_or(INVALID)?
            };
            let mut lines = Vec::new();
            if let Some(url) = ep.as_str().or_else(|| ep["url"].as_str()) {
                lines.push(url)
            }
            if let Some(urls) = ep["lines"].as_array() {
                for url in urls {
                    lines.push(url.as_str().ok_or(INVALID)?)
                }
            }
            if lines.len() > 8 {
                return Err(LIMIT_ERROR);
            }
            entries.push(Episode::new(
                n,
                name(ep["title"].as_str(), &format!("第 {n} 集")),
                lines
                    .into_iter()
                    .filter_map(|url| direct(url).ok())
                    .collect(),
            ));
        }
        return assemble(
            name(obj["title"].as_str(), "标准片单"),
            number(&obj["total"])?,
            entries,
        );
    }
    groups(
        &raw.replace("\r\n", "\n").replace('\n', "#"),
        "标准片单".into(),
        None,
    )
}

fn number(v: &Value) -> Result<Option<usize>> {
    if v.is_null() || v == "" || v == 0 || v == "0" {
        return Ok(None);
    }
    let n = v
        .as_u64()
        .or_else(|| v.as_str()?.parse().ok())
        .ok_or(INVALID)?;
    if n < 1 || n > LIMIT as u64 {
        return Err(LIMIT_ERROR);
    }
    Ok(Some(n as usize))
}
pub fn episode_number(s: &str) -> Option<usize> {
    s.trim()
        .trim_start_matches('第')
        .trim_end_matches(['集', '话'])
        .trim()
        .parse()
        .ok()
}
// MacCMS supplies one group per line. Only merge explicitly equal episode
// labels. The position of an item in a second group is not its identity.
fn groups(raw: &str, title: String, total: Option<usize>) -> Result<Catalog> {
    let mut entries: Vec<Episode> = Vec::new();
    for (group, block) in raw.split("$$$").enumerate() {
        if group >= 8 {
            return Err(LIMIT_ERROR);
        }
        for row in block.split('#').map(str::trim).filter(|s| !s.is_empty()) {
            let (label, url) = row.split_once('$').ok_or(INVALID)?;
            let label = text(label);
            if label.is_empty() {
                return Err(INVALID);
            }
            let n = episode_number(&label);
            let existing = entries
                .iter()
                .position(|e| e.name == label || (n.is_some() && n == episode_number(&e.name)));
            let idx = if let Some(i) = existing {
                i
            } else {
                if entries.len() >= LIMIT {
                    return Err(LIMIT_ERROR);
                }
                entries.push(Episode::new(n.unwrap_or(entries.len() + 1), label, vec![]));
                entries.len() - 1
            };
            let item = &mut entries[idx];
            if let Ok(r) = direct(url) {
                if item.routes.len() >= 8 {
                    return Err(LIMIT_ERROR);
                }
                item.routes.push(r);
                item.status = "candidate";
            }
        }
    }
    assemble(title, total, entries)
}
fn assemble(title: String, total: Option<usize>, entries: Vec<Episode>) -> Result<Catalog> {
    if entries.is_empty() {
        return Err(INVALID);
    }
    if !entries.iter().any(|e| !e.routes.is_empty()) {
        return Err(UNSUPPORTED);
    }
    let largest = entries.iter().map(|e| e.number).max().ok_or(INVALID)?;
    let len = total.unwrap_or(largest);
    if len > LIMIT || len < largest || entries.len() > LIMIT {
        return Err(LIMIT_ERROR);
    }
    let mut episodes = (1..=len)
        .map(|n| Episode::new(n, format!("第 {n} 集"), vec![]))
        .collect::<Vec<_>>();
    let mut seen = HashSet::new();
    for ep in entries {
        let n = ep.number;
        if n == 0 || !seen.insert(n) {
            return Err(Error(
                "identity",
                "集数重复或不完整，请为每一集指定不同的正整数编号。",
            ));
        }
        episodes[n - 1] = ep;
    }
    Ok(Catalog {
        provider: "standard",
        title,
        total,
        episodes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn series_identity_is_exact_and_never_guesses_episode_links() {
        let id = "7723533348051618840";
        let url = format!("https://hongguoduanju.com/player/{id}/public-first");
        assert_eq!(
            red_id(&format!("https://hongguoduanju.com/detail?series_id={id}")).unwrap(),
            id
        );
        for raw in [
            &url,
            "https://hongguoduanju.com.evil.org/player/123",
            "https://user@hongguoduanju.com/player/1",
            "00",
        ] {
            assert!(red_id(raw).is_err());
        }
        let mut data = json!({"@graph":[
            {"@type":"TVSeason","numberOfEpisodes":83,"name":"Example","episode":[{"episodeNumber":1},{"episodeNumber":2},{"episodeNumber":3}]},
            {"@type":"TVEpisode","episodeNumber":1,"url":url},
            {"@type":"VideoObject","url":url,"contentUrl":"https://hongguoduanju.com/video/one.mp4?secret=hidden"}
        ]});
        let book = red_graph(&data, id).unwrap();
        assert_eq!(book.episodes.len(), 83);
        assert_eq!(book.episodes[0].routes.len(), 1);
        assert_eq!(book.episodes[1].status, "listed");
        assert_eq!(book.episodes[3].status, "missing");
        assert!(!book.view().to_string().contains("secret"));
        for i in [1, 2, 3, 41, 82] {
            assert!(book.episodes[i].select(0).is_err());
        }
        data["@graph"][1]["episodeNumber"] = json!(4);
        assert!(red_graph(&data, id)
            .unwrap()
            .episodes
            .iter()
            .all(|e| e.routes.is_empty()));
    }

    #[test]
    fn rejects_ambiguous_or_out_of_range_entries() {
        for raw in [
            r#"{"list":[{},{}]}"#,
            r#"{"episodes":[{"number":0,"url":"https://vod.example/a.mp4"}]}"#,
            r#"{"total":1,"episodes":[{"number":2,"url":"https://vod.example/a.mp4"}]}"#,
            r#"{"episodes":[{"number":1,"url":"https://vod.example/a.mp4"},{"number":1,"url":"https://vod.example/b.mp4"}]}"#,
            r#"{"total":501,"episodes":["https://vod.example/a.mp4"]}"#,
            "file:///some.mp4",
            "https://example.org/player.html",
        ] {
            assert!(standard(raw).is_err(), "{raw}")
        }
    }

    #[test]
    fn cms_aligns_by_number_and_keeps_missing_rows() {
        let book=standard(r#"{"vod_name":"test","vod_total":4,"vod_play_url":"第1集$https://a.example/a.mp4#第3集$https://a.example/c.mp4$$$03$https://b.example/c.m3u8#01$https://b.example/a.mp4"}"#).unwrap();
        assert_eq!(
            book.episodes
                .iter()
                .map(|e| e.routes.len())
                .collect::<Vec<_>>(),
            [2, 0, 2, 0]
        );
        assert_eq!(
            book.episodes[2]
                .select(1)
                .unwrap()
                .map(|(i, _)| i)
                .collect::<Vec<_>>(),
            [1, 0]
        );
    }
}
