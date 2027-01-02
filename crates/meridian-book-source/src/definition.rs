use crate::{
    err,
    network::{url, Options, IMPORT_LIMIT},
    request::Plan,
    rules::{regex, Rule},
    Result,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use regex::Regex;
use serde::Serialize;
use serde_json::Value;
use std::{collections::HashMap, io::Read};
use url::Url;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub name: String,
    pub group: String,
    pub address: String,
    pub kind: i64,
    pub issue: Option<String>,
    pub searchable: bool,
    pub capabilities: crate::Capabilities,
}

pub struct Definition {
    pub base: Url,
    pub name: String,
    pub kind: i64,
    pub(crate) search: Option<Plan>,
    pub(crate) post: Option<Plan>,
    pub(crate) pattern: Option<Regex>,
    pub(crate) options: Options,
    pub(crate) search_options: Options,
    pub(crate) discovery: crate::discovery::Discovery,
    pub capabilities: crate::Capabilities,
    rules: HashMap<&'static str, Rule>,
}

pub fn unpack(mut bytes: Vec<u8>) -> Result<Vec<Value>> {
    use flate2::read::GzDecoder;
    for _ in 0..3 {
        if bytes.len() > IMPORT_LIMIT {
            return err("书源文件超过 12 MiB");
        }
        if bytes.starts_with(&[0x1f, 0x8b]) {
            let mut out = vec![];
            GzDecoder::new(&*bytes)
                .take(IMPORT_LIMIT as u64 + 1)
                .read_to_end(&mut out)
                .map_err(|_| "Gzip 解压失败")?;
            bytes = out;
            continue;
        }
        let text = std::str::from_utf8(&bytes)
            .map_err(|_| "书源必须为 UTF-8")?
            .trim()
            .trim_start_matches('\u{feff}')
            .trim();
        if text.starts_with(['{', '[']) {
            let value: Value = serde_json::from_str(text)
                .map_err(|e| format!("JSON 格式错误，行 {}，列 {}", e.line(), e.column()))?;
            let list = match value {
                Value::Array(a) => a,
                other => vec![other],
            };
            if list.is_empty() || list.len() > 2000 {
                return err("一次请导入 1–2000 条书源");
            }
            return Ok(list);
        }
        bytes = STANDARD
            .decode(text)
            .map_err(|_| "请导入阅读书源 JSON、Base64 或 Gzip")?;
    }
    err("书源包装层数过多")
}

pub(super) fn field<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("").trim()
}

pub fn inspect(raw: &Value) -> Summary {
    let mut summary = Summary {
        name: field(raw, "bookSourceName").chars().take(100).collect(),
        group: field(raw, "bookSourceGroup").chars().take(80).collect(),
        address: field(raw, "bookSourceUrl").to_owned(),
        kind: raw["bookSourceType"]
            .as_i64()
            .or_else(|| field(raw, "bookSourceType").parse().ok())
            .unwrap_or(0),
        issue: None,
        searchable: false,
        capabilities: Default::default(),
    };
    match Definition::compile(raw) {
        Ok(source) => {
            summary.searchable = source.search.is_some();
            summary.capabilities = source.capabilities;
        }
        Err(e) => summary.issue = Some(e),
    }
    summary
}

pub(super) fn has_script(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    lower.contains("@js:")
        || lower.contains("<js>")
        || lower.contains("java.")
        || lower.contains("webview")
}

fn headers(value: &Value, opts: &mut Options, base: &str) -> Result<()> {
    let object = match value {
        Value::String(s) if s.trim().is_empty() => return Ok(()),
        Value::String(s) if s.trim().starts_with("Mozilla/") => {
            serde_json::json!({"user-agent":s.trim()})
        }
        Value::String(s) => crate::syntax::object(s).map_err(|_| "请求头必须为静态 JSON 对象")?,
        Value::Null => return Ok(()),
        other => other.clone(),
    };
    for (key, value) in object.as_object().ok_or("请求头必须为对象")? {
        let key = key.to_ascii_lowercase();
        if !matches!(
            key.as_str(),
            "accept"
                | "accept-language"
                | "user-agent"
                | "content-type"
                | "referer"
                | "x-requested-with"
        ) {
            return Err(format!(
                "不支持该请求头 {}",
                key.chars().take(32).collect::<String>()
            ));
        }
        let val = value
            .as_str()
            .ok_or("请求头值无效")?
            .replace("{{baseUrl}}", base);
        if val.len() > 1024 || has_script(&val) || val.contains("{{") {
            return err("不支持动态请求头");
        }
        opts.headers.insert(
            key.parse::<reqwest::header::HeaderName>()
                .map_err(|_| "请求头名称错误")?,
            val.parse().map_err(|_| "请求头内容错误")?,
        );
    }
    Ok(())
}

pub(super) fn request_parts(s: &str, opts: &mut Options, base: &str) -> Result<String> {
    let Some((path, tail)) = s.match_indices(',').find_map(|(i, _)| {
        let tail = s[i + 1..].trim_start();
        (tail.starts_with('{') && !tail.starts_with("{{")).then_some((s[..i].trim_end(), tail))
    }) else {
        return Ok(s.to_owned());
    };
    let obj = crate::syntax::object(tail).map_err(|_| "搜索请求选项格式不正确")?;
    for key in obj.as_object().ok_or("请求参数无效")?.keys() {
        if !matches!(
            key.as_str(),
            "method" | "body" | "charset" | "headers" | "header" | "type" | "retry"
        ) {
            return err("暂不支持该搜索请求选项");
        }
    }
    headers(&obj["headers"], opts, base)?;
    headers(&obj["header"], opts, base)?;
    let charset = field(&obj, "charset");
    if !charset.is_empty() {
        opts.charset =
            Some(encoding_rs::Encoding::for_label(charset.as_bytes()).ok_or("不支持的编码")?);
    }
    match field(&obj, "method").to_ascii_uppercase().as_str() {
        "" | "GET" => {}
        "POST" => opts.body = Some(field(&obj, "body").to_owned()),
        _ => return err("仅支持 GET 和表单 POST"),
    }
    Ok(path.into())
}

impl Definition {
    pub fn compile(v: &Value) -> Result<Self> {
        let name = field(v, "bookSourceName");
        if name.is_empty() || name.len() > 300 || name.chars().any(char::is_control) {
            return err("书源名称缺失或过长");
        }
        let base = url(None, field(v, "bookSourceUrl"))?;
        let kind = match &v["bookSourceType"] {
            Value::Null => 0,
            Value::String(s) => s.parse().unwrap_or(-1),
            x => x.as_i64().unwrap_or(-1),
        };
        if !matches!(kind, 0 | 3) {
            return err("仅支持文本和文件下载书源");
        }
        for k in ["mainJs", "jsLib", "loginCheckJs", "coverDecodeJs"] {
            if !v[k].is_null() && !v[k].as_str().is_some_and(|s| s.trim().is_empty()) {
                return Err(format!("含 {k}，脚本未启用"));
            }
        }
        let mut options = Options::default();
        if v["enabledCookieJar"].as_bool().unwrap_or(false) {
            options.cookies = Some(Default::default());
        }
        headers(&v["header"], &mut options, base.as_str())?;
        let rate = field(v, "concurrentRate");
        if !rate.is_empty() {
            let (count, ms) = rate.split_once('/').unwrap_or(("1", rate));
            let ms = ms.parse::<u64>().map_err(|_| "请求频率格式错误")?;
            let count = count.parse::<u64>().map_err(|_| "请求频率格式错误")?.max(1);
            options.interval_ms = ms.div_ceil(count);
            if options.interval_ms > 60_000 {
                return err("书源限速间隔超过 60 秒");
            }
        }
        let mut search_options = options.clone();
        let mut raw = field(v, "searchUrl");
        if raw.len() > 4096 || has_script(raw) {
            return err("搜索需要脚本或复杂模板");
        }
        // Only the anonymous session owned by this definition can be reset.
        for prefix in [
            "{{cookie.removeCookie(source.key)}}",
            "{{cookie.removeCookie(source.getKey())}}",
            "{{cookie.removeCookie(source.bookSourceUrl)}}",
        ] {
            if let Some(tail) = raw.strip_prefix(prefix) {
                raw = tail.trim_start();
                search_options.reset_session = true;
                break;
            }
        }
        let path = request_parts(raw, &mut search_options, base.as_str())?;
        let post = search_options
            .body
            .take()
            .map(|body| Plan::compile(&body, base.as_str()))
            .transpose()?;
        let search = if path.is_empty() {
            None
        } else {
            let plan = Plan::compile(&path, base.as_str())?;
            for p in [1, 2] {
                url(Some(&base), &plan.render("test", p, encoding_rs::UTF_8)?)?;
            }
            Some(plan)
        };
        let p = field(v, "bookUrlPattern");
        let pattern = if p.is_empty() { None } else { Some(regex(p)?) };
        let mut rules = HashMap::new();
        let mut unknown_access = false;
        for (group, keys) in [
            (
                "ruleSearch",
                &[
                    "bookList",
                    "name",
                    "author",
                    "bookUrl",
                    "intro",
                    "lastChapter",
                    "coverUrl",
                    "kind",
                    "wordCount",
                    "score",
                ][..],
            ),
            (
                "ruleBookInfo",
                &[
                    "name",
                    "author",
                    "intro",
                    "lastChapter",
                    "coverUrl",
                    "kind",
                    "wordCount",
                    "score",
                    "tocUrl",
                    "downloadUrls",
                ][..],
            ),
            (
                "ruleToc",
                &[
                    "chapterList",
                    "chapterName",
                    "chapterUrl",
                    "nextTocUrl",
                    "locked",
                    "isVip",
                ][..],
            ),
            (
                "ruleContent",
                &["content", "nextContentUrl", "replaceRegex", "loginRequired"][..],
            ),
        ] {
            if kind == 3 && matches!(group, "ruleToc" | "ruleContent") {
                continue;
            }
            let parsed;
            let obj = if let Some(s) = v[group].as_str().filter(|s| !s.is_empty()) {
                parsed = crate::syntax::object(s).map_err(|_| format!("{group} 格式错误"))?;
                &parsed
            } else {
                &v[group]
            };
            for k in ["preUpdateJs", "formatJs", "webJs", "sourceRegex"] {
                if !field(obj, k).is_empty() {
                    return Err(format!("{group}.{k} 暂不支持"));
                }
            }
            let init = field(obj, "init");
            let mut assignments = Value::Null;
            if !init.is_empty() {
                if !matches!(group, "ruleBookInfo" | "ruleToc") || has_script(init) {
                    return Err(format!("{group}.init 暂不支持"));
                }
                if let Some(map) = init.strip_prefix("@put:") {
                    assignments = crate::syntax::object(map)
                        .map_err(|_| format!("{group}.init 变量格式无效"))?;
                } else {
                    rules.insert(
                        if group == "ruleBookInfo" {
                            "infoRoot"
                        } else {
                            "tocRoot"
                        },
                        Rule::compile(init, true).map_err(|e| format!("{group}.init · {e}"))?,
                    );
                }
            }
            for &k in keys {
                let raw = field(obj, k);
                let expanded;
                let raw = if let Some(reference) = raw.strip_prefix("@get:{") {
                    let (name, suffix) = reference.split_once('}').ok_or("变量名不完整")?;
                    if !suffix.is_empty() && !suffix.starts_with("##") {
                        return err("变量后只支持正则净化");
                    }
                    let binding = assignments
                        .get(name.trim())
                        .and_then(Value::as_str)
                        .ok_or_else(|| format!("{group}.{k} 变量未定义"))?;
                    expanded = format!("{binding}{suffix}");
                    expanded.as_str()
                } else {
                    raw
                };
                if raw.is_empty() {
                    continue;
                }
                if k == "isVip" {
                    match crate::discovery::optional_rule(raw, false) {
                        Ok(rule) => {
                            rules.insert("isVip", rule);
                        }
                        Err(_) => {
                            unknown_access = true;
                        }
                    }
                    continue;
                }
                // Decorations must not prevent an otherwise readable source from loading.
                if matches!(k, "coverUrl" | "kind" | "wordCount" | "score") {
                    if let Ok(rule) = crate::discovery::optional_rule(raw, k == "coverUrl") {
                        let key = match (group, k) {
                            ("ruleSearch", "coverUrl") => "searchCover",
                            ("ruleSearch", "kind") => "searchKind",
                            ("ruleSearch", "wordCount") => "searchWords",
                            ("ruleSearch", "score") => "searchScore",
                            _ => k,
                        };
                        rules.insert(key, rule);
                    }
                    continue;
                }
                let (translated, ops) = if has_script(raw) {
                    if matches!(k, "bookList" | "chapterList") {
                        return Err(format!("{group}.{k} 需要动态脚本"));
                    }
                    crate::transforms::parse(raw).map_err(|e| format!("{group}.{k} · {e}"))?
                } else {
                    (raw.to_owned(), vec![])
                };
                let raw = translated.as_str();
                let input = if k == "replaceRegex" && !raw.starts_with("##") {
                    format!("##{raw}")
                } else {
                    raw.to_owned()
                };
                let key = match (group, k) {
                    ("ruleSearch", "name") => "searchName",
                    ("ruleSearch", "author") => "searchAuthor",
                    ("ruleSearch", "intro") => "searchIntro",
                    ("ruleSearch", "lastChapter") => "searchLatest",
                    _ => k,
                };
                let mut compiled = Rule::compile(&input, matches!(k, "bookList" | "chapterList"))
                    .map_err(|e| format!("{group}.{k} · {e}"))?;
                if matches!(
                    k,
                    "bookUrl"
                        | "tocUrl"
                        | "chapterUrl"
                        | "nextTocUrl"
                        | "nextContentUrl"
                        | "downloadUrls"
                ) {
                    compiled.as_link();
                }
                compiled.transforms = ops;
                rules.insert(key, compiled);
            }
        }
        let (discovery, mut capabilities) =
            crate::discovery::compile(v, &base, &options, kind, search.is_some(), &rules)?;
        if unknown_access {
            // Unknown entitlement checks cannot be approximated as free access.
            capabilities.reader = false;
            capabilities.public_article = false;
            capabilities.article_txt = false;
            capabilities.download = false;
            capabilities.content_mode = "website".into();
            capabilities.export_txt = false;
            capabilities.export_epub = false;
            capabilities.device_copy = false;
            capabilities
                .explore_issue
                .get_or_insert_with(|| "章节权限需由原站核对".into());
        }
        capabilities.paged =
            search.as_ref().is_some_and(|q| q.paged) || post.as_ref().is_some_and(|q| q.paged);
        let mut required = vec![];
        if kind == 3 {
            required.push("downloadUrls");
        } else if capabilities.catalog {
            required.extend(["chapterList", "chapterName", "chapterUrl"]);
            if capabilities.reader {
                required.push("content");
            }
        }
        if search.is_some() {
            required.extend(["bookList", "searchName", "bookUrl"]);
        }
        for k in required {
            if !rules.contains_key(k) {
                return Err(format!("缺少 {k} 规则"));
            }
        }
        Ok(Self {
            base,
            name: name.into(),
            kind,
            options,
            search,
            post,
            search_options,
            discovery,
            capabilities,
            pattern,
            rules,
        })
    }
    pub(crate) fn rule(&self, k: &str) -> Option<&Rule> {
        self.rules.get(k)
    }
}
