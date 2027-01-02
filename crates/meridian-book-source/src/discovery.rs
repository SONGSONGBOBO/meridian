//! Bounded, declarative source channels. Each channel points at a compiled request,
//! the client can only select a channel id and page, never supply a fetch URL.
use crate::{
    definition::{field, has_script, request_parts},
    err,
    network::{url, Options},
    pipeline::{link, parse, short},
    request::{Plan, PlanKey},
    rules::{Page, Rule},
    syntax,
    templates::Context,
    Definition, Entry, Http, Result,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::Arc,
};
use url::Url;

const MAX_CHANNELS: usize = 96;
const MAX_SECTIONS: usize = 12;
const MAX_ITEMS: usize = 120;

#[derive(Default, Clone, Debug, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Capabilities {
    pub reader: bool,
    /// A rule may opt out of storage/export but cannot grant website privileges.
    pub content_mode: String,
    pub search_mode: String,
    pub embedded_reader: bool,
    pub public_article: bool,
    pub article_txt: bool,
    pub device_copy: bool,
    pub export_txt: bool,
    pub export_epub: bool,
    pub catalog: bool,
    pub download: bool,
    pub channels: usize,
    pub explore_issue: Option<String>,
    pub login_url: Option<String>,
    pub search_page: Option<String>,
    pub home: String,
    pub private: bool,
    pub aggregate: bool,
    pub paged: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Channel {
    pub id: usize,
    pub title: String,
    pub kind: String,
    pub paged: bool,
    pub external: Option<String>,
}
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Section {
    pub channel: Channel,
    pub books: Vec<Entry>,
    pub issue: Option<String>,
}
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Feed {
    pub sections: Vec<Section>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogGroup {
    pub key: usize,
    pub channel: usize,
    pub channels: Vec<usize>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogPolicy {
    pub indexable: bool,
    pub reason: Option<String>,
    pub groups: Vec<CatalogGroup>,
}

pub(super) struct Discovery {
    channels: Vec<Slot>,
    requests: Vec<Request>,
    catalog_block: Option<String>,
    batch_block: Option<String>,
}
struct Slot {
    public_list: Option<String>,
    info: Channel,
    request: Option<usize>,
    list: Option<Arc<List>>,
}
struct Request {
    path: Plan,
    body: Option<Plan>,
    options: Options,
    sensitive: bool,
}
#[derive(Clone, Debug, Eq, PartialEq, Hash)]
struct RequestKey {
    charset: &'static str,
    interval_ms: u64,
    headers: Vec<(String, Vec<u8>)>,
    cookies: bool,
    reset_session: bool,
    reader_metadata: bool,
    public_article: Option<String>,
    cover_fetch: bool,
    path: PlanKey,
    body: Option<PlanKey>,
}
struct List {
    rows: Rule,
    name: Rule,
    address: Rule,
    optional: HashMap<&'static str, Rule>,
}

pub(super) fn optional_rule(raw: &str, as_url: bool) -> Result<Rule> {
    let (expr, ops) = if has_script(raw) {
        crate::transforms::parse(raw)?
    } else {
        (raw.to_owned(), vec![])
    };
    let mut rule = Rule::compile(&expr, false)?;
    rule.transforms = ops;
    if as_url {
        rule.as_link();
    }
    Ok(rule)
}

fn rules_object(v: &Value) -> Result<Value> {
    match v {
        Value::Object(_) => Ok(v.clone()),
        Value::String(s) if !s.trim().is_empty() => syntax::object(s),
        Value::Null | Value::String(_) => Ok(json!({})),
        _ => err("发现列表规则需为对象"),
    }
}
impl List {
    fn compile(raw: &Value, fallback: &Value) -> Result<Self> {
        let get = |key| {
            let v = field(raw, key);
            if v.is_empty() {
                field(fallback, key)
            } else {
                v
            }
        };
        for key in ["bookList", "name", "bookUrl"] {
            if get(key).is_empty() {
                return Err(format!("发现栏目缺少 {key}"));
            }
        }
        if has_script(get("bookList")) {
            return err("发现列表不支持动态脚本");
        }
        let mut optional = HashMap::new();
        for key in [
            "author",
            "intro",
            "lastChapter",
            "coverUrl",
            "wordCount",
            "kind",
            "score",
        ] {
            let expr = get(key);
            if !expr.is_empty() {
                if let Ok(rule) = optional_rule(expr, key == "coverUrl") {
                    optional.insert(key, rule);
                }
            }
        }
        Ok(Self {
            rows: Rule::compile(get("bookList"), true)?,
            name: optional_rule(get("name"), false)?,
            address: optional_rule(get("bookUrl"), true)?,
            optional,
        })
    }
    fn entries(&self, doc: &Page, data: &str, base: &Url, limit: usize) -> Result<Vec<Entry>> {
        let rows = self.rows.rows(&doc.root(), data)?;
        let ctx = Context {
            base: base.as_str(),
            ..Default::default()
        };
        let mut seen = HashSet::new();
        let mut books = Vec::new();
        let matched = !rows.is_empty();
        for row in rows.into_iter().take(limit * 3) {
            let title = short(self.name.evaluate(&row, ctx)?, 200);
            if title.is_empty()
                || title
                    .chars()
                    .any(|c| ('\u{e000}'..='\u{f8ff}').contains(&c))
            {
                continue;
            }
            let Ok(address) = link(base, &self.address.evaluate(&row, ctx)?) else {
                continue;
            };
            if !seen.insert(address.clone()) {
                continue;
            }
            let get = |key: &str, n| {
                self.optional
                    .get(key)
                    .and_then(|r| r.evaluate(&row, ctx).ok())
                    .map(|s| short(s, n))
                    .unwrap_or_default()
            };
            books.push(Entry {
                start_url: None,
                title,
                url: address,
                author: get("author", 100),
                intro: get("intro", 480),
                latest: get("lastChapter", 160),
                category: get("kind", 48),
                words: get("wordCount", 36),
                score: get("score", 16),
                cover: cover(base, &get("coverUrl", 2048)),
            });
            if books.len() >= limit {
                break;
            }
        }
        if matched && books.is_empty() {
            return err("未提取到有效书名和同站链接，请在原站查看");
        }
        Ok(books)
    }
}

// Covers are never sent through the source's cookie jar. A few publishers
// have separate image hosts. No arbitrary cross-origin URL is accepted.
pub(super) fn cover(base: &Url, raw: &str) -> String {
    if raw.is_empty() || raw.len() > 2048 || raw.contains("{{") {
        return String::new();
    }
    let Ok(u) = base.join(raw) else {
        return String::new();
    };
    if u.scheme() != "https"
        || u.port().is_some()
        || !u.username().is_empty()
        || u.password().is_some()
        || u.as_str().len() > 2048
    {
        return String::new();
    }
    let valid = u.origin() == base.origin()
        || matches!(
            (base.domain(), u.domain()),
            (
                Some("fanqienovel.com"),
                Some(
                    "p1-tt.byteimg.com"
                        | "p3-novel-sign.byteimg.com"
                        | "p6-novel-sign.byteimg.com"
                        | "p9-novel-sign.byteimg.com"
                        | "p3-novel.byteimg.com"
                        | "p6-novel.byteimg.com"
                        | "p3-tt.byteimg.com"
                        | "p6-tt.byteimg.com"
                        | "p9-tt.byteimg.com"
                        | "p3-reading.byteimg.com"
                        | "p6-reading.byteimg.com"
                )
            ) | (Some("openlibrary.org"), Some("covers.openlibrary.org"))
                | (
                    Some("www.qimao.com"),
                    Some("cdn.qimao.com" | "cdn.wtzw.com")
                )
        );
    if valid {
        u.into()
    } else {
        String::new()
    }
}

pub(super) fn items(raw: &Value) -> Result<Vec<Value>> {
    match raw {
        Value::Array(arr) if arr.len() <= MAX_CHANNELS => Ok(arr.clone()),
        Value::Array(_) => err("发现栏目超过 96 个"),
        Value::Null => Ok(vec![]),
        Value::String(s) if s.trim().starts_with('[') => {
            let arr: Vec<Value> =
                serde_json::from_str(s).map_err(|_| "发现栏目 JSON 格式不正确")?;
            items(&Value::Array(arr))
        }
        Value::String(s) if s.len() <= 65536 => {
            let mut result = vec![];
            for line in syntax::split(s, "\n")
                .into_iter()
                .flat_map(|line| syntax::split(line, "&&"))
            {
                let line = line.trim();
                if line.is_empty() {
                    continue;
                }
                if result.len() >= MAX_CHANNELS {
                    return err("发现栏目超过 96 个");
                }
                let (name, path) = line.split_once("::").unwrap_or(("发现", line));
                if !path.trim().is_empty() {
                    result.push(json!({"title":name.trim(),"url":path.trim()}));
                }
            }
            Ok(result)
        }
        _ => err("发现入口格式不支持"),
    }
}

fn safe_page(base: &Url, expr: &str) -> Option<String> {
    if expr.is_empty() || has_script(expr) || expr.contains("{{") || expr.contains(",{") {
        return None;
    }
    let link = url(Some(base), expr).ok()?;
    if link.scheme() != "https" || link.query().is_some() {
        return None;
    }
    Some(link.into())
}

fn standard_https(target: &Url) -> bool {
    target.scheme() == "https"
        && target.port().is_none()
        && target.username().is_empty()
        && target.password().is_none()
        && target.domain().is_some()
}

fn normalized_site(base: &Url) -> String {
    base.domain()
        .unwrap_or("")
        .trim_end_matches('.')
        .to_ascii_lowercase()
}

fn sensitive_name(name: &str) -> bool {
    let compact: String = name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect();
    if compact.is_empty() {
        return false;
    }
    matches!(
        compact.as_str(),
        "token"
            | "auth"
            | "authorization"
            | "session"
            | "sid"
            | "cookie"
            | "ticket"
            | "signature"
            | "sig"
            | "sign"
            | "secret"
            | "password"
            | "passwd"
            | "pwd"
            | "code"
            | "key"
            | "apikey"
            | "api_key"
            | "access_token"
            | "refresh_token"
            | "jwt"
            | "expires"
            | "expiry"
            | "login"
            | "redirect"
    ) || compact.contains("token")
        || compact.contains("secret")
        || compact.contains("password")
        || compact.contains("apikey")
        || compact.contains("sessionid")
        || compact.ends_with("signature")
        || compact.ends_with("authorization")
        || compact.ends_with("cookie")
        || compact.ends_with("auth")
        || compact.ends_with("login")
        || compact.ends_with("passwd")
        || compact.ends_with("pwd")
}

fn sensitive_url(target: &Url) -> bool {
    target.query_pairs().any(|(name, _)| sensitive_name(&name))
}

fn public_form_body(body: &str) -> bool {
    let body = body.trim();
    if body.is_empty() {
        return true;
    }
    if body.starts_with(['{', '[', '"']) {
        return false;
    }
    let mut any = false;
    for part in body.split('&') {
        let part = part.trim();
        if part.is_empty() {
            continue;
        }
        let Some((name, _)) = part.split_once('=') else {
            return false;
        };
        if name.is_empty() {
            return false;
        }
        any = true;
        if url::form_urlencoded::parse(part.as_bytes()).any(|(key, _)| sensitive_name(&key)) {
            return false;
        }
    }
    any
}

fn request_fingerprint(
    path: &Plan,
    body: Option<&Plan>,
    options: &Options,
    base: &Url,
) -> Result<(RequestKey, bool)> {
    let enc = options.charset.unwrap_or(encoding_rs::UTF_8);
    let mut headers: Vec<(String, Vec<u8>)> = options
        .headers
        .iter()
        .map(|(name, value)| (name.as_str().to_owned(), value.as_bytes().to_vec()))
        .collect();
    headers.sort();
    let key = RequestKey {
        charset: enc.name(),
        interval_ms: options.interval_ms,
        headers,
        cookies: options.cookies.is_some(),
        reset_session: options.reset_session,
        reader_metadata: options.reader_metadata,
        public_article: options.public_article.as_ref().map(Url::to_string),
        cover_fetch: options.cover_fetch,
        path: path.key(Some(base))?,
        body: body.map(|body| body.key(None)).transpose()?,
    };
    let mut sensitive = options.cookies.is_some()
        || !options.headers.is_empty()
        || options.reset_session
        || options.reader_metadata
        || options.public_article.is_some();
    for page in 1..=path.choice_pages() {
        let target = url(Some(base), &path.render("", page, enc)?)?;
        sensitive |= !standard_https(&target) || sensitive_url(&target);
    }
    if let Some(body) = body {
        for page in 1..=body.choice_pages() {
            let rendered = body.render("", page, enc)?;
            sensitive |= !public_form_body(&rendered);
        }
    }
    Ok((key, sensitive))
}

fn channel_kind(raw: &str) -> Result<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "" | "pick" | "recommend" | "recommendation" | "推荐" | "精选" => Ok("pick"),
        "category" | "categories" | "分类" | "类别" => Ok("category"),
        "rank" | "ranking" | "排行" | "排行榜" | "榜" => Ok("rank"),
        "update" | "updates" | "更新" | "最近更新" => Ok("update"),
        "new" | "newest" | "新书" | "新作" => Ok("new"),
        other => Err(format!(
            "不支持的栏目类型 {}，已按推荐处理",
            short(other.to_owned(), 24)
        )),
    }
}

fn catalog_source_block(
    v: &Value,
    base: &Url,
    opts: &Options,
    private: bool,
    restricted: bool,
) -> Option<String> {
    let config = &v["meridian"];
    if private || restricted {
        return Some("私密来源仅限本机手动查看，不写入书目索引或参与批量采集".into());
    }
    let disabled = ["index", "catalogIndex", "catalog"]
        .iter()
        .any(|key| config.get(*key).and_then(Value::as_bool) == Some(false));
    if disabled {
        return Some("来源配置已关闭书目索引".into());
    }
    if config.get("aggregate").and_then(Value::as_bool) == Some(false) {
        return Some("来源已设置 aggregate=false，不写入书目索引或参与批量采集".into());
    }
    if !standard_https(base) || sensitive_url(base) {
        return Some("仅标准 HTTPS 同源来源可写入书目索引".into());
    }
    if opts.cookies.is_some() {
        return Some("来源启用了匿名会话 Cookie，不写入公开书目索引".into());
    }
    if !opts.headers.is_empty() {
        return Some("来源配置了自定义请求头，不写入公开书目索引".into());
    }
    None
}

fn catalog_batch_block(base: &Url, private: bool, restricted: bool) -> Option<String> {
    if private || restricted {
        return Some("私密来源不参与批量采集".into());
    }
    if matches!(
        normalized_site(base).as_str(),
        "fanqienovel.com" | "www.fanqienovel.com"
    ) {
        return Some("番茄仅允许随现有页面浏览复用公开元数据，不参与额外批量拉取".into());
    }
    None
}

impl Discovery {
    fn build(&mut self, v: &Value, base: &Url, opts: &Options) -> Result<Option<String>> {
        let site = normalized_site(base);
        let custom = &v["meridian"]["channels"];
        let raw = if custom.is_null() {
            &v["exploreUrl"]
        } else {
            custom
        };
        let rows = items(raw)?;
        if rows.is_empty() {
            return Ok(None);
        }
        let common = rules_object(&v["ruleExplore"])?;
        let fallback = rules_object(&v["ruleSearch"])?;
        let mut default_list = None;
        let mut request_ids = HashMap::new();
        let mut missed = None;
        let mut overrides = 0;
        for row in rows {
            let title = short(field(&row, "title").to_owned(), 44);
            let address = field(&row, "url");
            if title.is_empty() || address.is_empty() {
                continue;
            }
            let kind = match channel_kind(field(&row, "kind")) {
                Ok(kind) => kind,
                Err(issue) => {
                    missed.get_or_insert(issue);
                    "pick"
                }
            };
            let mut info = Channel {
                id: self.channels.len(),
                title,
                kind: kind.to_owned(),
                paged: false,
                external: None,
            };
            if row["web"] == true {
                if let Some(page) = safe_page(base, address) {
                    info.external = Some(page);
                    self.channels.push(Slot {
                        public_list: None,
                        info,
                        request: None,
                        list: None,
                    });
                } else {
                    missed.get_or_insert_with(|| "原站入口必须为同站 HTTPS 网址".to_owned());
                }
                continue;
            }
            let result = (|| -> Result<Slot> {
                if address.len() > 4096 || has_script(address) || address.contains("{{key}}") {
                    return err("发现入口需要静态网址或分页模板");
                }
                let public_list = match (site.as_str(), field(&row, "publicList")) {
                    (_, "") => None,
                    ("fanqienovel.com", name @ ("weekList" | "editorList" | "updateList")) => {
                        Some(name.to_owned())
                    }
                    _ => return err("不支持该公开栏目"),
                };
                let list = if public_list.is_some() {
                    None
                } else {
                    Some(if !row["rule"].is_null() {
                        overrides += 1;
                        if overrides > MAX_SECTIONS {
                            return err("独立列表规则超过 12 个");
                        }
                        Arc::new(List::compile(&rules_object(&row["rule"])?, &common)?)
                    } else {
                        default_list
                            .get_or_insert_with(|| List::compile(&common, &fallback).map(Arc::new))
                            .clone()?
                    })
                };
                let mut options = opts.clone();
                let input = request_parts(address, &mut options, base.as_str())?;
                let path = Plan::compile(&input, base.as_str())?;
                for n in [1, 2] {
                    url(Some(base), &path.render("", n, encoding_rs::UTF_8)?)?;
                }
                let body = options
                    .body
                    .take()
                    .map(|body| Plan::compile(&body, base.as_str()))
                    .transpose()?;
                let (fingerprint, sensitive) =
                    request_fingerprint(&path, body.as_ref(), &options, base)?;
                let id = if let Some(i) = request_ids.get(&fingerprint) {
                    *i
                } else {
                    let id = self.requests.len();
                    self.requests.push(Request {
                        options,
                        path,
                        body,
                        sensitive,
                    });
                    request_ids.insert(fingerprint, id);
                    id
                };
                let req = &self.requests[id];
                info.paged = req.path.paged || req.body.as_ref().is_some_and(|b| b.paged);
                Ok(Slot {
                    info,
                    request: Some(id),
                    public_list,
                    list,
                })
            })();
            match result {
                Ok(slot) => self.channels.push(slot),
                Err(e) => {
                    missed.get_or_insert(e);
                }
            }
        }
        Ok(missed)
    }
}

pub(super) fn compile(
    v: &Value,
    base: &Url,
    opts: &Options,
    kind: i64,
    search: bool,
    rules: &HashMap<&'static str, Rule>,
) -> Result<(Discovery, Capabilities)> {
    let config = &v["meridian"];
    let mut discovery = Discovery {
        channels: vec![],
        requests: vec![],
        catalog_block: None,
        batch_block: None,
    };
    let mut problem = None;
    if v["enabledExplore"] != false {
        problem = match discovery.build(v, base, opts) {
            Ok(issue) => issue,
            Err(e) => Some(e),
        };
    }
    let site = normalized_site(base);
    let restricted = matches!(site.as_str(), "chun18.com" | "www.chun18.com");
    let original = restricted
        || config["private"] == true
        || matches!(
            site.as_str(),
            "fanqienovel.com" | "www.fanqienovel.com" | "www.qimao.com" | "openlibrary.org"
        )
        || config["mode"] == "site";
    if restricted && search {
        return err("该网站仅支持在原站搜索");
    }
    if original && kind == 3 {
        return err("此站仅支持打开原站，不能作为文件下载源");
    }
    let catalog = kind == 0
        && ["chapterList", "chapterName", "chapterUrl"]
            .iter()
            .any(|k| rules.contains_key(k));
    let reader = !original && catalog && rules.contains_key("content");
    if !reader && kind == 0 && !search && discovery.channels.is_empty() && !(original && catalog) {
        return Err(problem.unwrap_or_else(|| "缺少可用的搜索、发现或正文规则".into()));
    }
    if !original && kind == 0 && (catalog || rules.contains_key("content")) && !reader {
        return err("阅读规则不完整，请同时提供目录和正文");
    }
    let private = restricted || config["private"] == true;
    discovery.catalog_block = catalog_source_block(v, base, opts, private, restricted);
    discovery.batch_block = catalog_batch_block(base, private, restricted);
    let mut home = base.clone();
    home.set_query(None);
    home.set_fragment(None);
    let download = kind == 3 || (reader && config["download"] != false);
    let export = reader && download && config["export"] != false;
    let public_article = catalog
        && matches!(site.as_str(), "fanqienovel.com" | "chun18.com")
        && config["download"] != false
        && config["export"] != false
        && config["deviceCopy"] != false
        && config["exportEpub"] != false;
    let caps = Capabilities {
        content_mode: if reader {
            "text"
        } else if kind == 3 {
            "file"
        } else {
            "website"
        }
        .into(),
        search_mode: if search {
            "native"
        } else if !field(config, "searchPage").is_empty() {
            "website"
        } else {
            "none"
        }
        .into(),
        embedded_reader: matches!(site.as_str(), "fanqienovel.com" | "chun18.com"),
        public_article,
        article_txt: public_article && config["exportTxt"] != false,
        device_copy: export && config["deviceCopy"] != false,
        export_txt: export && config["exportTxt"] != false,
        export_epub: export && config["exportEpub"] != false,
        home: home.into(),
        reader,
        catalog,
        download,
        aggregate: search && !private && config["aggregate"] != false,
        channels: discovery.channels.len(),
        explore_issue: problem,
        private,
        login_url: safe_page(base, field(v, "loginUrl")),
        search_page: safe_page(base, field(config, "searchPage")),
        paged: false,
    };
    Ok((discovery, caps))
}

impl Definition {
    pub fn public_cache(&self) -> bool {
        !self.capabilities.private && self.options.cookies.is_none()
    }
    pub async fn cover_image(&self, http: &Http, address: &str) -> Result<(&'static str, Vec<u8>)> {
        let target = url(None, &cover(&self.base, address))?;
        let options = Options {
            cover_fetch: true,
            interval_ms: if target.domain() == self.base.domain() {
                self.options.interval_ms
            } else {
                300
            },
            ..Options::default()
        };
        let data = http.fetch(target, &options, 768 * 1024).await?.data;
        let kind = if data.starts_with(&[255, 216, 255]) {
            "image/jpeg"
        } else if data.starts_with(b"\x89PNG\r\n\x1a\n") {
            "image/png"
        } else if data.starts_with(b"RIFF") && data.get(8..12) == Some(b"WEBP") {
            "image/webp"
        } else {
            return err("封面格式不支持");
        };
        Ok((kind, data))
    }
    pub fn channels(&self) -> Vec<Channel> {
        self.discovery
            .channels
            .iter()
            .map(|c| c.info.clone())
            .collect()
    }
    fn catalog_request_reason(&self, request: &Request, page: u32) -> Option<String> {
        if request.sensitive
            || request.options.cookies.is_some()
            || !request.options.headers.is_empty()
            || request.options.reset_session
            || request.options.reader_metadata
            || request.options.public_article.is_some()
        {
            return Some("栏目请求含敏感参数或自定义请求头，不写入书目索引".into());
        }
        let enc = request.options.charset.unwrap_or(encoding_rs::UTF_8);
        let Ok(rendered) = request.path.render("", page, enc) else {
            return Some("栏目请求无法编译为公开地址".into());
        };
        let Ok(target) = url(Some(&self.base), &rendered) else {
            return Some("栏目请求不是标准 HTTPS 同源地址".into());
        };
        if !standard_https(&target) || sensitive_url(&target) {
            return Some("栏目地址含敏感参数或不符合标准 HTTPS 同源要求".into());
        }
        if let Some(body) = &request.body {
            let Ok(rendered) = body.render("", page, enc) else {
                return Some("栏目请求体无法编译".into());
            };
            if !public_form_body(&rendered) {
                return Some("栏目请求体含敏感参数或不是公开表单".into());
            }
        }
        None
    }
    fn catalog_response_reason(&self, response: &Url) -> Option<String> {
        if !standard_https(response)
            || response.origin() != self.base.origin()
            || sensitive_url(response)
        {
            return Some("响应跳转地址含查询令牌或不是标准 HTTPS 同源地址".into());
        }
        None
    }
    pub fn catalog_policy(&self) -> CatalogPolicy {
        if let Some(reason) = &self.discovery.catalog_block {
            return CatalogPolicy {
                indexable: false,
                reason: Some(reason.clone()),
                groups: vec![],
            };
        }
        let mut grouped: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
        for slot in &self.discovery.channels {
            if let Some(request) = slot.request {
                grouped.entry(request).or_default().push(slot.info.id);
            }
        }
        let mut groups = Vec::new();
        let mut skipped = false;
        for (key, channels) in grouped {
            let Some(request) = self.discovery.requests.get(key) else {
                continue;
            };
            if self.catalog_request_reason(request, 1).is_some() {
                skipped = true;
                continue;
            }
            let Some(&channel) = channels.first() else {
                continue;
            };
            groups.push(CatalogGroup {
                key,
                channel,
                channels,
            });
        }
        if groups.is_empty() {
            return CatalogPolicy {
                indexable: false,
                reason: Some(if skipped {
                    "没有可写入公开书目索引的栏目：请求含敏感参数".into()
                } else {
                    "没有可写入公开书目索引的公开栏目".into()
                }),
                groups,
            };
        }
        if let Some(reason) = &self.discovery.batch_block {
            return CatalogPolicy {
                indexable: true,
                reason: Some(reason.clone()),
                groups: vec![],
            };
        }
        CatalogPolicy {
            indexable: true,
            reason: skipped.then(|| "部分栏目请求含敏感参数，未加入书目索引或批量采集".into()),
            groups,
        }
    }
    /// Return why one compiled feed key may not be persisted, or None when
    /// the response URL is also a clean standard HTTPS same-origin address.
    pub fn catalog_feed_reason(
        &self,
        feed_key: usize,
        page: u32,
        response: Option<&Url>,
    ) -> Option<String> {
        if let Some(reason) = &self.discovery.catalog_block {
            return Some(reason.clone());
        }
        if !(1..=1000).contains(&page) {
            return Some("栏目页码无效".into());
        }
        if !self
            .discovery
            .channels
            .iter()
            .any(|slot| slot.request == Some(feed_key))
        {
            return Some("栏目不存在".into());
        }
        let Some(request) = self.discovery.requests.get(feed_key) else {
            return Some("栏目不存在".into());
        };
        if let Some(reason) = self.catalog_request_reason(request, page) {
            return Some(reason);
        }
        if let Some(response) = response {
            if let Some(reason) = self.catalog_response_reason(response) {
                return Some(reason);
            }
        }
        None
    }
    // Use the same key for sections extracted from one response.
    pub fn feed_key(&self, id: usize, page: u32) -> Result<usize> {
        let slot = self.discovery.channels.get(id).ok_or("栏目不存在")?;
        if !(1..=1000).contains(&page) || page > 1 && !slot.info.paged {
            return err("栏目不支持该页码");
        }
        slot.request.ok_or_else(|| "请在原站查看该栏目".to_owned())
    }
    pub async fn explore_page(
        self: &Arc<Self>,
        http: &Http,
        id: usize,
        page: u32,
    ) -> Result<(Feed, Url)> {
        let index = self.feed_key(id, page)?;
        let request = &self.discovery.requests[index];
        let mut opts = request.options.clone();
        let enc = opts.charset.unwrap_or(encoding_rs::UTF_8);
        opts.body = request
            .body
            .as_ref()
            .map(|b| b.render("", page, enc))
            .transpose()?;
        let (base, text) = self
            .page(http, &request.path.render("", page, enc)?, Some(&opts))
            .await?;
        let source = self.clone();
        parse(move || {
            let feed = source.parse_explore(id, &base, &text)?;
            Ok((feed, base))
        })
        .await
    }
    pub async fn explore(self: &Arc<Self>, http: &Http, id: usize, page: u32) -> Result<Feed> {
        self.explore_page(http, id, page)
            .await
            .map(|(feed, _)| feed)
    }
    pub fn parse_explore(&self, id: usize, base: &Url, text: &str) -> Result<Feed> {
        let key = self.feed_key(id, 1)?;
        let doc = Page::parse(text)?;
        let mut sections = vec![];
        let home = crate::fanqie::Home::parse(base, text);
        let covers = home.as_ref().map(|h| h.covers(base)).unwrap_or_default();
        let count = self
            .discovery
            .channels
            .iter()
            .filter(|c| c.request == Some(key))
            .count();
        if count > MAX_SECTIONS {
            return err("同页栏目超过 12 个");
        }
        for slot in &self.discovery.channels {
            if slot.request != Some(key) {
                continue;
            }
            let entries = match (&slot.public_list, &slot.list) {
                (Some(key), _) => Ok(home
                    .as_ref()
                    .map(|h| h.entries(base, key))
                    .unwrap_or_default()),
                (_, Some(list)) => list.entries(&doc, text, base, (MAX_ITEMS / count).min(60)),
                _ => return err("栏目没有列表规则"),
            };
            let (mut books, issue) = match entries {
                Ok(items) if items.is_empty() => (items, Some("栏目为空或页面结构已变更".into())),
                Ok(items) => (items, None),
                Err(e) => (vec![], Some(e)),
            };
            for item in &mut books {
                if let Some(id) = item.url.strip_prefix("https://fanqienovel.com/page/") {
                    if let Some(address) = covers.get(id) {
                        item.cover.clone_from(address);
                    }
                }
            }
            sections.push(Section {
                channel: slot.info.clone(),
                books,
                issue,
            });
        }
        Ok(Feed { sections })
    }
}
