//! A page of hits is a short-lived private server handle, not a bag of
//! arbitrary URLs the client can turn into requests. Revalidate sources on
//! every use, including posters and lazy CMS detail responses.
use super::{
    bad, busy,
    catalog::{self, Film, MAX_GROUPS, MAX_PAGE},
    gone,
    sources::{self, Config, Source},
    upstream, Result, Service, Vod,
};
use crate::error::{ApiError, ApiJson, ApiResult};
use axum::{
    extract::{Extension, Path},
    http::header,
    response::{IntoResponse, Response},
    Json,
};
use meridian_core::{models::ClientIdentity, CoreError};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    time::Duration,
};
use tokio::time::timeout;

#[derive(Clone)]
pub(super) struct Ref {
    pub key: String,
    pub version: String,
}
impl Ref {
    pub async fn current(&self, v: &Vod, w: &ClientIdentity) -> Result<Source> {
        let source = v.source(&self.key).await?;
        if !source.allowed(w) || source.version != self.version {
            return Err(gone());
        }
        Ok(source)
    }
}
pub(super) struct Batch {
    source: Ref,
    rows: Vec<Film>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Query {
    source_id: String,
    version: String,
    #[serde(default)]
    keyword: String,
    #[serde(default)]
    page: u32,
    #[serde(default)]
    cached: bool,
}
pub(super) fn stable(source: &str, f: &Film) -> String {
    // A listing response may have much less metadata than the subsequent
    // detail. Anchor both to the same upstream id. In file lists without
    // one, distinguish e.g. two short films sharing a title and year.
    if !f.key.is_empty() {
        let input = serde_json::to_vec(&(source, &f.key, &f.name)).unwrap_or_default();
        return format!("{:x}", Sha256::digest(input));
    }
    let address = f
        .episodes
        .values()
        .find_map(|episode| episode.lines.first())
        .map(|line| line.url.as_str());
    let value = serde_json::to_vec(&(
        source,
        &f.key,
        &f.name,
        &f.year,
        &f.edition,
        &f.area,
        &f.language,
        address,
    ))
    .unwrap_or_default();
    format!("{:x}", Sha256::digest(&value))
}

pub(super) async fn search(
    Extension(v): Extension<Service>,
    Extension(w): Extension<ClientIdentity>,
    ApiJson(q): ApiJson<Query>,
) -> ApiResult<Value> {
    let _permit = v.queries.try_acquire().map_err(|_| busy())?;
    let key = q.keyword.trim();
    if key.chars().count() > 96 || key.chars().any(char::is_control) || q.page > 10000 {
        return Err(bad("关键词或页码超出范围").into());
    }
    let page = q.page.max(1);
    let reference = Ref {
        key: q.source_id,
        version: q.version,
    };
    let s = reference.current(&v, &w).await?;
    let started = std::time::Instant::now();
    let result = if q.cached && s.config.cms() {
        if page != 1 || !key.is_empty() {
            return Err(bad("片库快照只用于首页").into());
        }
        let text = v.snapshot(&s.id, &s.version).await?;
        if text.is_empty() {
            Ok(catalog::List::default())
        } else {
            sources::parse(text, "cms".into(), true).await
        }
    } else if s.config.cms() {
        timeout(Duration::from_secs(18), s.config.fetch_cms(key, page, None))
            .await
            .unwrap_or_else(|_| Err(bad("片源响应超时，请稍后重试")))
    } else {
        let raw = v.snapshot(&s.id, &s.version).await?;
        sources::parse(raw, s.config.kind.clone(), false).await
    };
    if let Err(error) = result {
        v.record(
            &reference,
            super::quality::Sample::timed("search", "", false, started),
        )
        .await;
        return Err(error.into());
    }
    let mut data = result?;
    let more;
    let estimated;
    // Some CMS hosts silently answer wd with the unfiltered latest list.
    // Do not mix a whole unrelated page into an aggregate search.
    let unmatched = s.config.cms()
        && !key.is_empty()
        && data.rows.len() >= 3
        && !data.rows.iter().any(|f| f.matches(key));
    if unmatched {
        data.rows.clear()
    }
    if !q.cached {
        v.record(
            &reference,
            super::quality::Sample::timed("search", "", !unmatched, started),
        )
        .await;
    }
    if s.config.cms() {
        let n = data.rows.len();
        more = page < 10000 && n > 0 && data.pages.map_or(n >= 30, |last| page < last);
        estimated = data.declared;
        if n > MAX_PAGE {
            data.skipped += n - MAX_PAGE;
            data.rows.truncate(MAX_PAGE)
        }
    } else {
        data.rows.retain(|f| f.matches(key));
        let len = data.rows.len();
        let start = (page as usize - 1) * 30;
        more = start + 30 < len;
        estimated = Some(len);
        data.rows = data.rows.into_iter().skip(start).take(30).collect();
    }
    let suggested = if super::host(&w) {
        s.config.suggested_hosts(&data.rows)
    } else {
        vec![]
    };
    let mut hits = Vec::new();
    let mut keep = Vec::new();
    let mut bytes = 0;
    for mut f in data.rows {
        f.filter(&s.config);
        if !f.stub() && !f.episodes.values().any(|e| !e.lines.is_empty()) {
            data.skipped += 1;
            continue;
        }
        let mut summary = f.summary();
        summary["uid"] = json!(stable(&s.id, &f));
        summary["index"] = json!(hits.len());
        hits.push(summary);
        bytes += f.bytes();
        keep.push(f)
    }
    reference.current(&v, &w).await?;
    let batch = if hits.is_empty() {
        None
    } else {
        Some(v.hits.put(
            &w,
            Batch {
                source: reference,
                rows: keep,
            },
            bytes,
        )?)
    };
    Ok(Json(
        json!({"sourceId":s.id,"version":s.version,"batch":batch,"page":page,"hasMore":more,
        "total":estimated,"skipped":data.skipped,"hits":hits,"unmatched":unmatched,"suggestedHosts":suggested}),
    ))
}

type Picture = (&'static str, axum::body::Bytes);
type Cached = std::sync::Arc<tokio::sync::OnceCell<Picture>>;
pub(super) struct Covers {
    cache: std::sync::Mutex<HashMap<String, (std::time::Instant, Cached)>>,
    requests: tokio::sync::Semaphore,
}
impl Covers {
    pub fn new() -> Self {
        Self {
            cache: Default::default(),
            requests: tokio::sync::Semaphore::new(6),
        }
    }
    fn entry(&self, version: &str, address: &str) -> Cached {
        // Source versions are unique. Retain the last 24 entries per
        // listener, independently of a client's search batch. Both callers
        // still have to hold their own current grant.
        let key = format!("{version}/{:x}", Sha256::digest(address));
        let mut cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        cache.retain(|_, (t, _)| t.elapsed() < Duration::from_secs(600));
        if let Some((_, c)) = cache.get(&key) {
            return c.clone();
        }
        while cache.len() >= 24 {
            let Some(id) = cache
                .iter()
                .min_by_key(|(_, v)| v.0)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            cache.remove(&id);
        }
        let cell = Cached::default();
        cache.insert(key, (std::time::Instant::now(), cell.clone()));
        cell
    }
}
pub(super) async fn poster(
    Extension(v): Extension<Service>,
    Extension(w): Extension<ClientIdentity>,
    Path((batch, n)): Path<(String, usize)>,
) -> std::result::Result<Response, ApiError> {
    let batch = v.hits.get(&batch, Some(&w))?;
    let film = batch
        .rows
        .get(n)
        .filter(|f| !f.cover.is_empty())
        .ok_or_else(gone)?;
    let s = batch.source.current(&v, &w).await?;
    let src = s.config.resolve(&film.cover)?;
    let cell = v.covers.entry(&s.version, src.url.as_str());
    let (mime, bytes) = cell
        .get_or_try_init(|| async {
            let _permit = timeout(Duration::from_secs(12), v.covers.requests.acquire())
                .await
                .map_err(|_| busy())?
                .map_err(|_| busy())?;
            let bytes = timeout(Duration::from_secs(16), async {
                let (_, res) = s.config.client()?.get(&src, None).await.map_err(upstream)?;
                if res.status() != 200 {
                    return Err(gone());
                }
                super::media::net::bounded(res, 2 * 1024 * 1024)
                    .await
                    .map_err(upstream)
            })
            .await
            .map_err(|_| gone())??;
            let mime = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
                "image/png"
            } else if bytes.starts_with(b"\xff\xd8\xff") {
                "image/jpeg"
            } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
                "image/webp"
            } else {
                return Err(gone());
            };
            Ok::<Picture, CoreError>((mime, bytes.into()))
        })
        .await?
        .clone();
    batch.source.current(&v, &w).await?;
    Ok(([(header::CONTENT_TYPE, mime)], bytes).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Choice {
    batch: String,
    index: usize,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Open {
    items: Vec<Choice>,
    #[serde(default)]
    confirm_same_edition: bool,
}
pub(super) struct Book {
    pub links: Vec<super::shelf::Link>,
    pub refs: Vec<Ref>,
    pub episodes: Vec<Part>,
}
pub(super) struct Part {
    title: String,
    pub lines: Vec<Line>,
}
pub(super) struct Line {
    pub lane: String,
    pub source: usize,
    label: String,
    pub url: String,
    pub format: catalog::Format,
    pub duration: Option<f64>,
}
impl Book {
    pub async fn current(&self, v: &Vod, w: &ClientIdentity) -> Result<Vec<Config>> {
        let mut settings = Vec::new();
        for s in &self.refs {
            settings.push(s.current(v, w).await?.config)
        }
        Ok(settings)
    }
}
async fn materialize(v: &Vod, w: &ClientIdentity, c: &Choice) -> Result<(Ref, Source, Film)> {
    let batch = v.hits.get(&c.batch, Some(w))?;
    let s = batch.source.current(v, w).await?;
    let f = batch.rows.get(c.index).ok_or_else(gone)?;
    if !f.stub() {
        return Ok((batch.source.clone(), s, f.clone()));
    }
    if !s.config.cms() {
        return Err(gone());
    }
    let response = s.config.fetch_cms("", 1, Some(&f.key)).await?;
    let mut actual = response
        .rows
        .into_iter()
        .find(|r| r.key == f.key && catalog::norm(&r.name) == catalog::norm(&f.name))
        .ok_or_else(|| bad("片源详情与搜索结果不一致，请重新搜索"))?;
    actual.filter(&s.config);
    for (before, after) in [
        (&f.year, &mut actual.year),
        (&f.edition, &mut actual.edition),
        (&f.area, &mut actual.area),
        (&f.language, &mut actual.language),
    ] {
        if after.is_empty() {
            after.clone_from(before)
        } else if !before.is_empty() && catalog::norm(before) != catalog::norm(after) {
            return Err(bad("详情版本已改变，请重新搜索后确认"));
        }
    }
    if let Some(total) = f.total {
        if actual.length() > total || actual.total.is_some_and(|x| x != total) {
            return Err(bad("剧集总数已改变，请重新搜索后确认"));
        }
        actual.total = Some(total);
    }
    if actual.cast.is_empty() {
        actual.cast.clone_from(&f.cast)
    }
    if actual.note.is_empty() {
        actual.note.clone_from(&f.note)
    }
    if actual.summary.is_empty() {
        actual.summary.clone_from(&f.summary)
    }
    if actual.category.is_empty() {
        actual.category.clone_from(&f.category)
    }
    if actual.cover.is_empty() {
        actual.cover.clone_from(&f.cover)
    }
    if actual.stub() || !actual.episodes.values().any(|ep| !ep.lines.is_empty()) {
        return Err(bad("该作品暂未提供可用的 MP4、WebM 或 HLS 线路"));
    }
    batch.source.current(v, w).await?;
    Ok((batch.source.clone(), s, actual))
}

fn merge(
    loaded: &[(Ref, Source, Film)],
    quality: &super::quality::Health,
) -> Result<(Book, Value, usize)> {
    let (_, source, first) = loaded.first().ok_or_else(gone)?;
    let mut seen = HashSet::new();
    let mut slots: BTreeMap<usize, Part> = BTreeMap::new();
    let mut refs = Vec::new();
    let mut bytes = 0;
    for (i, (reference, s, f)) in loaded.iter().enumerate() {
        if !seen.insert(&s.id) {
            return Err(bad("每个片源请选择一个版本"));
        }
        if i > 0 && !first.compatible(f) {
            return Err(bad(
                "同版合并需要片名、年份、地区、语言、版本、总集数一致且分集编号明确",
            ));
        }
        bytes += f.bytes();
        if bytes > 12 * 1024 * 1024 {
            return Err(bad("合并后的目录太大，请减少片源"));
        }
        refs.push(reference.clone());
        for (&n, ep) in &f.episodes {
            let slot = slots.entry(n).or_insert_with(|| Part {
                title: ep.title.clone(),
                lines: vec![],
            });
            for (idx, l) in ep.lines.iter().enumerate() {
                if slot.lines.len() >= catalog::MAX_LINES {
                    return Err(bad("合并后每集不能超过 16 条线路，请减少来源"));
                }
                let label = if !l.name.is_empty() {
                    format!("{} · {}", s.config.name, l.name)
                } else if ep.lines.len() > 1 {
                    format!("{} · {}", s.config.name, idx + 1)
                } else {
                    s.config.name.clone()
                };
                // Resolve relative references against their own provider. Never
                // let e.g. '/e1.mp4' on two origins collapse to one route.
                let url = s.config.resolve(&l.url)?.url.to_string();
                if slot.lines.iter().any(|x| x.url == url) {
                    continue;
                }
                slot.lines.push(Line {
                    lane: super::quality::label(&url, l.format, &l.name),
                    source: i,
                    label,
                    url,
                    format: l.format,
                    duration: ep.duration,
                });
            }
        }
    }
    let episodes = (1..=first.length())
        .map(|n| {
            slots.remove(&n).unwrap_or_else(|| Part {
                title: format!("第 {n} 集"),
                lines: vec![],
            })
        })
        .collect::<Vec<_>>();
    let public=episodes.iter().enumerate().map(|(i,e)|{
        let labels:Vec<_>=e.lines.iter().map(|l|l.label.as_str()).collect();
        let preferred=e.lines.iter().enumerate().min_by_key(|(_,l)|{
            let rank=quality.lane(&refs[l.source].key,&l.lane);
            // Honour the explicit merge order while a preferred source is healthy.
            (rank>1, l.source,rank)
        }).map(|(n,_)|n).unwrap_or(0);
        json!({"number":i+1,"title":e.title,"lines":labels.len(),"labels":labels,"preferred":preferred,"state":if labels.is_empty(){"missing"}else{"candidate"}})
    }).collect::<Vec<_>>();
    let value = json!({"title":first.name,"uid":stable(&source.id,first),"provider":"standard","total":first.total,"episodes":public,"info":first.summary()});
    let links = loaded
        .iter()
        .map(|(_, s, f)| super::shelf::Link::from_film(s, f))
        .collect();
    Ok((
        Book {
            refs,
            episodes,
            links,
        },
        value,
        bytes,
    ))
}
pub(super) async fn open(
    Extension(v): Extension<Service>,
    Extension(w): Extension<ClientIdentity>,
    ApiJson(q): ApiJson<Open>,
) -> ApiResult<Value> {
    let _permit = v.queries.try_acquire().map_err(|_| busy())?;
    if !(1..=MAX_GROUPS).contains(&q.items.len()) || q.items.len() > 1 && !q.confirm_same_edition {
        return Err(bad("请确认所选作品属于同一版本，最多同时使用 8 个来源").into());
    }
    let loaded = timeout(Duration::from_secs(28), async {
        let mut rows = Vec::new();
        for choice in &q.items {
            rows.push(materialize(&v, &w, choice).await?)
        }
        Ok::<_, CoreError>(rows)
    })
    .await
    .map_err(|_| bad("读取作品详情超时"))??;
    Ok(Json(present(&v, &w, loaded).await?))
}

pub(super) async fn present(
    v: &Vod,
    w: &ClientIdentity,
    loaded: Vec<(Ref, Source, Film)>,
) -> Result<Value> {
    let health = v.health().await.unwrap_or_default();
    let (book, mut out, size) = merge(&loaded, &health)?;
    book.current(v, w).await?;
    out["sourceIds"] = json!(book.refs.iter().map(|r| r.key.as_str()).collect::<Vec<_>>());
    out["saved"] = super::shelf::current(v, w, &book).await?;
    if !loaded[0].2.cover.is_empty() {
        let (source, _, mut f) = loaded.into_iter().next().ok_or_else(gone)?;
        f.episodes.clear();
        let bytes = f.bytes();
        out["poster"] = json!(v.hits.put(
            w,
            Batch {
                source,
                rows: vec![f]
            },
            bytes
        )?);
    }
    out["id"] = json!(v.series.put(w, book, size)?);
    Ok(out)
}
