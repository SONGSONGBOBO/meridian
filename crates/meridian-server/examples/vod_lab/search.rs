//! Read-only search of explicitly supplied MacCMS detail APIs and offline
//! JSON catalogues. Matching names alone never join two sets of episodes.
use super::{
    catalog::{self, Catalog, Episode, Route, LIMIT_ERROR},
    net::Remote,
    App, Error, Result, BUSY, INVALID,
};
use axum::{extract::State, Json};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::HashSet, time::Duration};
use tokio::time::timeout;

pub struct Matches(Vec<Hit>);
struct Hit {
    source: String,
    edition: String,
    numbered: bool,
    book: Catalog,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Query {
    keyword: String,
    value: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Selection {
    id: String,
    indexes: Vec<usize>,
}
const MISMATCH: Error = Error("edition", "片名、版本、集数或编号不一致，请单独打开。");
const LIMIT: Error = Error(
    "limit",
    "每次可搜索 1 至 6 个片库，每个片库最多返回前 10 部匹配作品。",
);

fn samples() -> Value {
    // Exercise normal JSON and CMS parsing with real loopback media. The
    // reserved URLs are substituted only for these compile-time fixtures.
    json!({"sources":[
        {"name":"样片库 A","list":[{"vod_name":"色彩校准","vod_year":"2027","vod_total":4,"vod_play_url":
            "第1集$https://sample.example/intro.mp4#第2集$https://sample.example/master.m3u8#第3集$https://sample.example/offline.mp4"}]},
        {"name":"样片库 B","list":[
            {"vod_name":"色彩校准","vod_year":"2027","vod_total":4,"vod_play_url":
                "第4集$https://sample.example/master.m3u8#第3集$https://sample.example/intro.mp4"},
            {"vod_name":"色彩校准","vod_year":"2024","vod_total":1,"vod_play_url":"第1集$https://sample.example/intro.mp4"}
        ]}
    ]})
}

async fn entries(
    state: &App,
    source: &Value,
    keyword: &str,
) -> Result<(Vec<Value>, Option<String>)> {
    if let Some(endpoint) = source["endpoint"].as_str() {
        let mut remote = Remote::new(endpoint)?;
        if !remote
            .url
            .path()
            .trim_end_matches('/')
            .ends_with("/api.php/provide/vod")
            || remote.url.query().is_some()
            || remote.url.port().is_some()
        {
            return Err(INVALID);
        }
        let origin = remote.url.origin().ascii_serialization();
        remote
            .url
            .query_pairs_mut()
            .append_pair("ac", "detail")
            .append_pair("wd", keyword)
            .append_pair("pg", "1");
        let (_, raw) = state.net.text(&remote, 512 * 1024).await?;
        let mut obj: Value = serde_json::from_str(&raw).map_err(|_| INVALID)?;
        let list = obj["list"].as_array_mut().ok_or(INVALID)?;
        return Ok((std::mem::take(list), Some(origin)));
    }
    Ok((source["list"].as_array().ok_or(INVALID)?.clone(), None))
}
fn numbered(record: &Value) -> bool {
    if let Some(urls) = record["vod_play_url"].as_str() {
        return urls
            .split("$$$")
            .flat_map(|s| s.split('#'))
            .filter(|v| !v.trim().is_empty())
            .all(|v| {
                v.split_once('$')
                    .and_then(|(s, _)| catalog::episode_number(s))
                    .is_some_and(|n| n > 0)
            });
    }
    record["episodes"].as_array().is_some_and(|eps| {
        eps.iter()
            .all(|ep| ep["number"].as_u64().is_some_and(|n| n > 0))
    })
}
fn filter_media(book: &mut Catalog, origin: Option<&str>, port: Option<u16>) {
    for ep in &mut book.episodes {
        ep.routes.retain_mut(|route| {
            let (Route::Hls(src) | Route::Mp4(src)) = route else {
                return false;
            };
            if let Some(port) = port {
                if src.url.host_str() != Some("sample.example") {
                    return false;
                }
                *src = Remote::fixture(port, src.url.path().trim_start_matches('/'));
            }
            origin.is_none_or(|expected| src.url.origin().ascii_serialization() == expected)
        });
        if ep.routes.is_empty() {
            ep.status = "missing"
        }
    }
}

async fn lookup(
    state: &App,
    source: &Value,
    key: &str,
    port: Option<u16>,
) -> Result<(Vec<Hit>, usize)> {
    let source_name = catalog::text(source["name"].as_str().ok_or(INVALID)?);
    if source_name.is_empty() {
        return Err(INVALID);
    }
    let (rows, origin) = entries(state, source, key).await?;
    let mut hits = Vec::new();
    let key = key.to_lowercase();
    let mut unsupported = 0;
    for row in rows {
        let title = row["vod_name"]
            .as_str()
            .or_else(|| row["title"].as_str())
            .unwrap_or("");
        if title.is_empty()
            || title.chars().count() > 100
            || title != catalog::text(title)
            || !title.to_lowercase().contains(&key)
        {
            continue;
        }
        let Ok(mut book) = catalog::standard(&row.to_string()) else {
            unsupported += 1;
            continue;
        };
        filter_media(&mut book, origin.as_deref(), port);
        if !book.episodes.iter().any(|e| !e.routes.is_empty()) {
            unsupported += 1;
            continue;
        }
        let edition = ["vod_year", "vod_lang", "vod_version", "edition"]
            .into_iter()
            .filter_map(|k| match &row[k] {
                Value::Number(n) => Some(n.to_string()),
                Value::String(s) => Some(catalog::text(s)),
                _ => None,
            })
            .filter(|v| !v.is_empty())
            .collect::<Vec<_>>()
            .join(" · ");
        hits.push(Hit {
            source: source_name.clone(),
            edition,
            numbered: numbered(&row),
            book,
        });
        if hits.len() == 10 {
            break;
        }
    }
    Ok((hits, unsupported))
}

pub async fn search(State(lab): State<App>, Json(query): Json<Query>) -> Result<Json<Value>> {
    let _permit = lab.probes.try_acquire().map_err(|_| BUSY)?;
    let key = query.keyword.trim();
    if key.is_empty()
        || key.chars().count() > 64
        || catalog::text(key) != key
        || query.value.len() > 320 * 1024
    {
        return Err(INVALID);
    }
    let (config, sample_port) = if query.value.trim() == "@sample" {
        (samples(), Some(lab.fixture.ok_or(INVALID)?))
    } else {
        (
            serde_json::from_str::<Value>(&query.value).map_err(|_| INVALID)?,
            None,
        )
    };
    let sources = config["sources"].as_array().ok_or(INVALID)?;
    if !(1..=6).contains(&sources.len()) {
        return Err(LIMIT);
    }
    let mut matches = Vec::new();
    let mut failed = 0;
    let mut ignored = 0;
    // Searches share the same bounded worker pool as probing. A broken
    // endpoint leaves matches from the other catalogues intact.
    use futures_util::{stream, StreamExt};
    let jobs = sources
        .iter()
        .map(|source| {
            timeout(
                Duration::from_secs(12),
                lookup(&lab, source, key, sample_port),
            )
        })
        .collect::<Vec<_>>();
    let rows = stream::iter(jobs).buffered(2).collect::<Vec<_>>().await;
    for row in rows {
        if let Ok(Ok((hits, skipped))) = row {
            ignored += skipped;
            matches.extend(hits)
        } else {
            failed += 1
        }
    }
    let display:Vec<_>=matches.iter().map(|h|json!({
        "source":h.source,"title":h.book.title,"edition":h.edition,"numbered":h.numbered,
        "total":h.book.total,"available":h.book.episodes.iter().filter(|e|!e.routes.is_empty()).count()
    })).collect();
    let id = lab.searches.put(Matches(matches));
    Ok(Json(
        json!({"id":id,"hits":display,"failed":failed,"ignored":ignored}),
    ))
}

fn merge(selected: &[&Hit]) -> Result<Catalog> {
    let first = selected.first().ok_or(INVALID)?;
    if selected.len() > 1
        && selected.iter().any(|h| {
            !h.numbered
                || h.edition != first.edition
                || h.book.title != first.book.title
                || h.book.total != first.book.total
                || h.book.total.is_none()
        })
    {
        return Err(MISMATCH);
    }
    let mut episodes: Vec<Episode> = first
        .book
        .episodes
        .iter()
        .map(|ep| Episode::new(ep.number, ep.name.clone(), vec![]))
        .collect();
    for hit in selected {
        for entry in &hit.book.episodes {
            let target = episodes.get_mut(entry.number - 1).ok_or(MISMATCH)?;
            if target.routes.is_empty() && !entry.routes.is_empty() {
                target.name = entry.name.clone()
            }
            for line in &entry.routes {
                let (Route::Mp4(src) | Route::Hls(src)) = line else {
                    return Err(INVALID);
                };
                if target
                    .routes
                    .iter()
                    .any(|v| matches!(v,Route::Mp4(x)|Route::Hls(x) if x.url==src.url))
                {
                    continue;
                }
                if target.routes.len() >= 8 {
                    return Err(LIMIT_ERROR);
                }
                target.labels.push(hit.source.clone());
                target.routes.push(line.clone());
                target.status = "candidate"
            }
        }
    }
    Ok(Catalog {
        provider: "standard",
        title: first.book.title.clone(),
        total: first.book.total,
        episodes,
    })
}

pub async fn combine(
    State(lab): State<App>,
    Json(request): Json<Selection>,
) -> Result<Json<Value>> {
    if !(1..=6).contains(&request.indexes.len()) {
        return Err(INVALID);
    }
    let hits = lab.searches.get(&request.id)?;
    let mut seen = HashSet::new();
    let mut selected = Vec::new();
    for idx in request.indexes {
        if !seen.insert(idx) {
            return Err(INVALID);
        }
        selected.push(hits.0.get(idx).ok_or(INVALID)?);
    }
    let book = merge(&selected)?;
    let mut result = book.view();
    result["id"] = json!(lab.catalogs.put(book));
    Ok(Json(result))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn hit(edition: &str, total: usize, number: usize, host: &str) -> Hit {
        let raw = json!({"title":"示例","total":total,"episodes":[{"number":number,"url":format!("https://{host}/v.mp4")}]});
        Hit {
            source: host.into(),
            edition: edition.into(),
            numbered: numbered(&raw),
            book: catalog::standard(&raw.to_string()).unwrap(),
        }
    }
    #[test]
    fn merge_requires_compatible_numbered_editions_and_respects_order() {
        let a = hit("2027", 4, 3, "a.example");
        let b = hit("2027", 4, 3, "b.example");
        let mut c = hit("2027", 4, 4, "c.example");
        let out = merge(&[&b, &a, &c]).unwrap();
        assert_eq!(out.episodes[2].labels, ["b.example", "a.example"]);
        assert_eq!(out.episodes[3].labels, ["c.example"]);
        assert!(out.episodes[1].routes.is_empty());
        assert!(merge(&[&a, &hit("2025", 4, 3, "a.example")]).is_err());
        assert!(merge(&[&a, &hit("2027", 5, 3, "a.example")]).is_err());
        c.numbered = false;
        assert!(merge(&[&a, &c]).is_err());
        assert!(merge(&[&c]).is_ok());
    }
    #[test]
    fn external_json_cannot_select_another_origin_or_fixture() {
        let mut b = hit("2027", 4, 3, "a.example").book;
        filter_media(&mut b, Some("https://b.example"), None);
        assert!(b.episodes[2].routes.is_empty());
        let mut b = hit("2027", 4, 3, "a.example").book;
        filter_media(&mut b, None, Some(12345));
        assert!(b.episodes[2].routes.is_empty());
    }
}
