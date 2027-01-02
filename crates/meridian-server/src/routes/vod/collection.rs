//! Curated catalogues point to public catalogue APIs, not cached media links.
//! Only the local host can opt in. IDs, sequence and translations live here,
//! while playback URLs come from the current provider response.
use super::{bad, sources::Config, Result};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::OnceLock;
use url::Url;

#[derive(Deserialize)]
pub(super) struct Collection {
    id: String,
    provider: String,
    name: String,
    description: String,
    category: String,
    url: String,
    items: Vec<Item>,
}
#[derive(Deserialize, Default)]
#[serde(default)]
struct Item {
    key: String,
    title: String,
    category: String,
    year: String,
    edition: String,
    area: String,
    original: String,
    episode: usize,
}
fn all() -> &'static [Collection] {
    static LIST: OnceLock<Vec<Collection>> = OnceLock::new();
    LIST.get_or_init(|| {
        serde_json::from_str(include_str!("collections.json")).expect("catalogue definitions")
    })
}
pub(super) fn find(c: &Config) -> Option<&'static Collection> {
    if c.kind != "subscription" || c.lan {
        return None;
    }
    all().iter().find(|s| s.url == c.url)
}
pub(crate) fn suggestions() -> Vec<Value> {
    all()
        .iter()
        .map(|s| {
            let commons = s.provider == "commons";
            json!({"id":s.id,"name":s.name,"description":s.description,"category":s.category,
            "provider":if commons{"Wikimedia Commons"}else{"美国国会图书馆"},
            "url":s.url,"hosts":s.hosts()})
        })
        .collect()
}
fn link(raw: &Value, approved: &[&str]) -> Option<String> {
    let s = raw.as_str()?;
    let mut url = if s.starts_with("//") {
        Url::parse(&format!("https:{s}"))
    } else {
        Url::parse(s)
    }
    .ok()?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || !approved.contains(&url.domain()?)
        || url.fragment().is_some()
    {
        return None;
    }
    if url.query().is_some() && url.query_pairs().all(|(k, _)| k.starts_with("utm_")) {
        url.set_query(None)
    }
    Some(url.to_string())
}
fn seconds(v: &Value) -> Option<f64> {
    v.as_f64().filter(|n| *n > 0. && *n < 86400.)
}
impl Collection {
    pub(super) fn hosts(&self) -> Vec<String> {
        if self.provider == "commons" {
            vec!["upload.wikimedia.org".into(), "thumb.wikimedia.org".into()]
        } else {
            vec!["tile.loc.gov".into()]
        }
    }

    pub fn id(&self) -> &str {
        &self.id
    }
    fn loc(&self, source: &Value) -> Result<Vec<Value>> {
        let rows = source["results"]
            .as_array()
            .ok_or_else(|| bad("国会图书馆没有返回片目"))?;
        let hosts = &["tile.loc.gov"];
        let mut list = Vec::new();
        for item in &self.items {
            let Some(r) = rows.iter().find(|v| {
                v["id"].as_str().is_some_and(|s| {
                    s.trim_end_matches('/').rsplit('/').next() == Some(item.key.as_str())
                })
            }) else {
                continue;
            };
            let Some(resource) = r["resources"].as_array().and_then(|v| {
                v.iter()
                    .find(|x| x["video"].is_string() || x["video_stream"].is_string())
            }) else {
                continue;
            };
            let mut lines = Vec::new();
            if let Some(mp4) = link(&resource["video"], hosts).filter(|s| s.ends_with(".mp4")) {
                lines.push(json!({"name":"馆藏 MP4","url":mp4}));
            }
            if let Some(hls) =
                link(&resource["video_stream"], hosts).filter(|s| s.ends_with(".m3u8"))
            {
                lines.push(json!({"name":"流畅 HLS","url":hls}));
            }
            if lines.is_empty() {
                continue;
            }
            // Long archival masters can be hundreds of megabytes. Prefer
            // the multi-bitrate VOD manifest, keeping the original available.
            if seconds(&resource["duration"]).is_some_and(|s| s >= 480.0) {
                lines.reverse();
            }
            let year: String = r["date"]
                .as_str()
                .unwrap_or_default()
                .chars()
                .take(4)
                .collect();
            let title = r["title"].as_str().unwrap_or_default();
            let category = if item.category.is_empty() {
                &self.category
            } else {
                &item.category
            };
            let creator = r["contributor"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .take(3)
                .collect::<Vec<_>>()
                .join("、");
            let mut cover = link(&resource["poster"], hosts);
            if cover.as_ref().is_some_and(|s| s.ends_with(".gif")) {
                cover = None;
            }
            list.push(json!({"id":format!("loc-{}",item.key),"title":item.title,"year":year,"total":1,"category":category,
                "language":"默片","cast":creator,"aliases":title,"summary":format!("{}。美国国会图书馆馆藏，中文片名为检索译名。",title),
                "cover":cover,"episodes":[{"number":1,"title":item.title,"duration":seconds(&resource["duration"]),"lines":lines}]}));
        }
        Ok(list)
    }
    fn commons(&self, source: &Value) -> Result<Vec<Value>> {
        let pages = source["query"]["pages"]
            .as_array()
            .ok_or_else(|| bad("维基共享资源未返回视频资料"))?;
        let mut list = Vec::new();
        let mut serial = vec![];
        let mut poster = None;
        let hosts = &["upload.wikimedia.org", "thumb.wikimedia.org"];
        for item in &self.items {
            let Some(page) = pages.iter().find(|v| {
                v["pageid"]
                    .as_u64()
                    .is_some_and(|n| n.to_string() == item.key)
            }) else {
                continue;
            };
            let file = &page["videoinfo"][0];
            if file["mime"] != "video/webm"
                || file["metadata"].as_array().is_none_or(|metadata| {
                    !metadata.iter().any(|m| m["name"] == "video")
                        || metadata.iter().any(|m| m["name"] == "audio")
                })
            {
                continue;
            }
            let cover = link(&file["thumburl"], hosts);
            let mut lines = vec![];
            if let Some(url) = link(&file["url"], hosts).filter(|s| s.ends_with(".webm")) {
                let h = file["height"].as_u64().unwrap_or(0);
                lines.push(json!({"name":format!("原片 {h}p"),"url":url}));
            }
            let mut derivatives = file["derivatives"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|v| {
                    let url = link(&v["src"], hosts).filter(|s| s.ends_with(".webm"))?;
                    let h = v["height"].as_u64().filter(|n| (120..=2160).contains(n))?;
                    Some((h, url))
                })
                .take(8)
                .collect::<Vec<_>>();
            derivatives.sort_by_key(|(h, _)| std::cmp::Reverse(*h));
            for (h, url) in derivatives {
                lines.push(json!({"name":format!("VP9 · {h}p"),"url":url}));
            }
            if lines.is_empty() {
                continue;
            }
            let n = item.episode.max(1);
            let ep = json!({"number":n,"title":if item.episode>0{format!("第 {n} 集 · {}",item.title)}else{item.title.clone()},
                "duration":seconds(&file["duration"]),"lines":lines});
            if item.episode > 0 {
                if poster.is_none() {
                    poster = cover;
                }
                serial.push(ep);
            } else {
                list.push(json!({"id":format!("commons-{}",item.key),"title":item.title,"year":item.year,"category":item.category,
                    "edition":item.edition,"language":"默片","area":item.area,"total":1,"aliases":item.original,"cover":cover,
                    "summary":format!("{}。维基共享资源所藏的早期中国电影，原片无音轨。",item.original),"episodes":[ep]}));
            }
        }
        if !serial.is_empty() {
            list.push(json!({"id":"feuillade-les-vampires","title":"吸血鬼","year":"1915–1916","area":"法国","category":self.category,
              "language":"默片","edition":"十集连续片","cover":poster,"total":self.items.len(),"episodes":serial,
              "aliases":"Les Vampires 路易·菲雅德 吸血鬼帮","cast":"穆西多拉、爱德华·马泰",
              "summary":"巴黎记者追踪一个名叫吸血鬼的犯罪团伙。路易·菲雅德执导的法国连续片，法文字幕卡，无音轨。中文集名为检索译名。"}));
        }
        Ok(list)
    }
    pub fn normalize(&self, raw: &str) -> Result<String> {
        let v: Value = serde_json::from_str(raw.trim_start_matches('\u{feff}'))
            .map_err(|_| bad("公开馆藏返回的目录格式有误"))?;
        let rows = if self.provider == "commons" {
            self.commons(&v)?
        } else {
            self.loc(&v)?
        };
        if rows.is_empty() {
            return Err(bad("目录中暂时没有可读取的入选影片"));
        }
        Ok(json!({"list":rows}).to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pinned_suggestions_have_consistent_ids_and_https_addresses() {
        let cards = suggestions();
        assert!(cards.len() >= 5);
        let mut ids = std::collections::HashSet::new();
        for (c, v) in all().iter().zip(cards) {
            assert!(ids.insert(&c.id));
            let parsed = Url::parse(&c.url).unwrap();
            assert_eq!(parsed.scheme(), "https");
            assert_eq!(parsed.as_str(), c.url);
            let mut cfg: Config = serde_json::from_value(
                json!({"name":"测试","kind":"subscription","url":c.url,"hosts":v["hosts"]}),
            )
            .unwrap();
            assert_eq!(find(&cfg).unwrap().id, c.id);
            cfg.url.push_str("&extra=1");
            assert!(find(&cfg).is_none());
            let mut keys = std::collections::HashSet::new();
            for (i, item) in c.items.iter().enumerate() {
                assert!(keys.insert(&item.key));
                if c.id == "serial" {
                    assert_eq!(item.episode, i + 1);
                }
            }
        }
    }
    #[test]
    fn missing_earlier_volumes_do_not_shift_the_series() {
        let c = all().iter().find(|s| s.id == "serial").unwrap();
        let file = json!({"mime":"video/webm","metadata":[{"name":"video"}],"height":360,"duration":120,
            "url":"https://upload.wikimedia.org/file.webm?utm_source=test","derivatives":[{"height":240,"src":"https://third.example.org/file.webm"}]});
        let mut bad = file.clone();
        bad["url"] = json!("http://127.0.0.1/file.webm");
        let doc = json!({"query":{"pages":[{"pageid":33225352,"videoinfo":[file]},{"pageid":33222997,"videoinfo":[bad]}]}});
        let row = &c.commons(&doc).unwrap()[0];
        assert_eq!(row["total"], 10);
        assert_eq!(row["episodes"][0]["number"], 10);
        assert_eq!(
            row["episodes"][0]["lines"][0]["url"],
            "https://upload.wikimedia.org/file.webm"
        );
        assert_eq!(row["episodes"][0]["lines"].as_array().unwrap().len(), 1);
        assert!(c.normalize("{}").is_err());
    }
}
