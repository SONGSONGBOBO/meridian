//! A deliberately closed subset of the local book-source format. The regular
//! importer preserves extensions and can ignore unsupported decorations. A
//! peer must never get those fields, even if this compiler would ignore them.
use crate::{
    definition::{field, has_script},
    discovery, err, inspect, network,
    request::Plan,
    syntax, Result, Summary,
};
use percent_encoding::percent_decode_str;
use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;
use url::Url;

const UNSAFE: &str = "书源含私有字段、脚本或不支持的规则";
const ADDRESS: &str = "仅支持同站的公开书源地址和查询模板";
const RESTRICTED: &str = "私密或登录书源仅限本机使用";
const LABEL: &str = "书源名称或分组含敏感信息或格式不支持";
const LIMIT: usize = 256 * 1024;
const LIST: &[&str] = &[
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
];
const RESTRICTIONS: &[&str] = &[
    "download",
    "export",
    "exportTxt",
    "exportEpub",
    "deviceCopy",
    "aggregate",
];

fn suspect(s: &str) -> bool {
    static UNSHAREABLE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i)cookie|authorization|bearer|password|passwd|secret|token|api[-_]?key|",
            r"access[-_]?key|session|credential|signature|csrf|jwt\b|",
            r"\b(?:auth|username|account|client[-_]?id|uid|sid|ticket|sig|sign|pwd|pass)\s*[:=]|",
            r"@js\s*:|<\s*/?\s*(?:js|script)\b|javascript\s*:|data\s*:|file\s*:|",
            r"webview|java\.|eval\s*\(|(?:local|session)storage|",
            r"[A-Za-z0-9_-]{32,}"
        ))
        .unwrap()
    });
    has_script(s) || s.chars().any(char::is_control) || UNSHAREABLE.is_match(s)
}

pub fn public_label(s: &str) -> bool {
    !s.trim().is_empty()
        && s == s.trim()
        && s.chars().count() <= 80
        && s.chars()
            .all(|c| c.is_alphanumeric() || " ·，、_+-&()（）【】《》「」".contains(c))
        && !suspect(s)
        && !s.split(|c: char| !c.is_ascii_alphanumeric()).any(|part| {
            part.len() >= 20 || (part.len() >= 7 && part.bytes().all(|c| c.is_ascii_digit()))
        })
}

fn safe_text(s: &str) -> bool {
    let Ok(decoded) = percent_decode_str(s).decode_utf8() else {
        return false;
    };
    !suspect(&decoded)
        && !s.contains("%25")
        && !decoded.contains(['\u{202e}', '\u{200b}', '\u{feff}'])
}

fn public_pattern(base: &Url, pattern: &str) -> bool {
    if !safe_text(pattern) || pattern.contains('@') {
        return false;
    }
    let Some((scheme, rest)) = pattern.split_once("://") else {
        return !pattern.contains("//");
    };
    let host = rest
        .split('/')
        .next()
        .unwrap_or("")
        .trim_end_matches('$')
        .replace("\\.", ".");
    matches!(scheme.trim_start_matches('^'), "https" | "http" | "https?")
        && !rest.contains("://")
        && base
            .domain()
            .is_some_and(|domain| domain.eq_ignore_ascii_case(&host))
}

fn public_base(raw: &str) -> Result<Url> {
    let u = network::url(None, raw).map_err(|_| ADDRESS)?;
    let domain = u.domain().ok_or(ADDRESS)?.trim_end_matches('.');
    if raw != raw.trim()
        || raw.contains(['\\', '@', '?', '#', '{', '}'])
        || !safe_text(raw)
        || domain.split('.').any(|s| {
            s.is_empty()
                || s.starts_with('-')
                || s.ends_with('-')
                || !s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
        })
        || [
            ".lan",
            ".home",
            ".home.arpa",
            ".corp",
            ".intranet",
            ".localdomain",
            ".onion",
        ]
        .iter()
        .any(|suffix| domain.ends_with(suffix))
        || !public_path(&u)
    {
        return err(ADDRESS);
    }
    if matches!(domain, "chun18.com" | "www.chun18.com") {
        return err(RESTRICTED);
    }
    Ok(u)
}

// Compare origins as the HTTP client does, including default ports, host
// casing and dot segments. Legacy records may use a fragment as a local tag.
pub fn address_key(raw: &str) -> Option<String> {
    let mut u = network::url(None, raw).ok()?;
    let domain = u.domain()?.trim_end_matches('.').to_owned();
    u.set_host(Some(&domain)).ok()?;
    u.set_query(None);
    let path = percent_decode_str(u.path()).decode_utf8().ok()?;
    Some(format!(
        "{}{}",
        u.origin().ascii_serialization(),
        path.trim_end_matches('/')
    ))
}

fn public_path(u: &Url) -> bool {
    percent_decode_str(u.path())
        .decode_utf8()
        .is_ok_and(|path| {
            !suspect(&path)
                && !path.contains("//")
                && path
                    .chars()
                    .all(|c| c.is_alphanumeric() || "/.-_:~".contains(c))
                && !path.split('/').any(|part| {
                    matches!(
                        part.to_ascii_lowercase().as_str(),
                        "auth" | "login" | "oauth" | "account" | "session" | "callback" | "ticket"
                    )
                })
        })
}

fn request(base: &Url, raw: &str) -> Result<()> {
    // No request option blobs, headers, session reset, POST bodies or hidden
    // page branches. Plan still owns interpolation, encoding and arithmetic.
    if raw.len() > 4096
        || raw.trim() != raw
        || !safe_text(raw)
        || raw.contains(['#', '\\', '@', '<', '>'])
        || raw.starts_with("//")
        || raw
            .split(',')
            .skip(1)
            .any(|s| s.trim_start().starts_with('{'))
    {
        return err(ADDRESS);
    }
    let plan = Plan::compile(raw, base.as_str()).map_err(|_| ADDRESS)?;
    for (page, sample) in [(1, "meridiankey"), (2, "otherkeyword")] {
        let rendered = plan
            .render(sample, page, encoding_rs::UTF_8)
            .map_err(|_| ADDRESS)?;
        let u = network::url(Some(base), &rendered).map_err(|_| ADDRESS)?;
        if !public_path(&u) {
            return err(ADDRESS);
        }
        for (key, value) in u.query_pairs() {
            let key = key.to_ascii_lowercase();
            let public = matches!(
                key.as_str(),
                "q" | "s"
                    | "kw"
                    | "wd"
                    | "query"
                    | "keyword"
                    | "keywords"
                    | "word"
                    | "search"
                    | "searchkey"
                    | "p"
                    | "page"
                    | "pagesize"
                    | "pageindex"
                    | "offset"
                    | "start"
                    | "limit"
                    | "size"
                    | "count"
                    | "sort"
                    | "order"
                    | "type"
                    | "category"
                    | "id"
                    | "action"
                    | "format"
                    | "list"
                    | "srnamespace"
                    | "srsearch"
                    | "srlimit"
                    | "sroffset"
                    | "srprop"
                    | "fields"
            ) || (key == "key" && value == sample);
            if !public
                || suspect(&value)
                || !value
                    .chars()
                    .all(|c| c.is_alphanumeric() || " .-_,:".contains(c))
            {
                return err(ADDRESS);
            }
        }
    }
    Ok(())
}

fn rules(v: &Value, allowed: &[&str]) -> Result<()> {
    static LINK: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)://|//(?:[\w-]+\.)+[\w-]+|[?&;](?:key|auth|sig|sid|ticket)=").unwrap()
    });
    for (key, value) in v.as_object().ok_or(UNSAFE)? {
        let s = value.as_str().ok_or(UNSAFE)?;
        if !allowed.contains(&key.as_str())
            || !safe_text(s)
            || LINK.is_match(&percent_decode_str(s).decode_utf8().map_err(|_| UNSAFE)?)
            || s.contains("@put:")
            || s.contains("@get:")
        {
            return err(UNSAFE);
        }
    }
    Ok(())
}

fn channels(base: &Url, raw: &Value) -> Result<()> {
    // Share only the native array or the simple title::path notation.
    // Stringified objects can carry unparsed fields and duplicate keys.
    let list = discovery::items(raw).map_err(|_| UNSAFE)?;
    if let Some(s) = raw.as_str() {
        if s.trim_start().starts_with('[')
            || !safe_text(&s.replace('\n', " "))
            || list.len()
                != s.lines()
                    .flat_map(|line| syntax::split(line, "&&"))
                    .filter(|line| !line.trim().is_empty())
                    .count()
        {
            return err(UNSAFE);
        }
    }
    for channel in list {
        if !public_label(field(&channel, "title")) {
            return err(LABEL);
        }
        request(base, field(&channel, "url"))?;
        for (k, value) in channel.as_object().ok_or(UNSAFE)? {
            match k.as_str() {
                "title" | "url" if value.as_str().is_some_and(|s| s == s.trim()) => {}
                "kind"
                    if matches!(
                        value.as_str(),
                        Some("pick" | "rank" | "new" | "update" | "category")
                    ) => {}
                "web" if value.is_boolean() => {}
                "publicList"
                    if base.domain() == Some("fanqienovel.com")
                        && matches!(
                            value.as_str(),
                            Some("weekList" | "editorList" | "updateList")
                        ) => {}
                "rule" => rules(value, LIST)?,
                _ => return err(UNSAFE),
            }
        }
    }
    Ok(())
}

fn config(base: &Url, raw: &Value) -> Result<()> {
    for (k, value) in raw.as_object().ok_or(UNSAFE)? {
        match k.as_str() {
            "mode" if value == "site" => {}
            "channels" if value.is_array() => channels(base, value)?,
            "searchPage" => {
                let page = value.as_str().ok_or(ADDRESS)?;
                request(base, page)?;
                if base.scheme() != "https" || page.contains(['?', '{']) {
                    return err(ADDRESS);
                }
            }
            "private" => return err(RESTRICTED),
            flag if RESTRICTIONS.contains(&flag) && value == false => {}
            _ => return err(UNSAFE),
        }
    }
    Ok(())
}

fn fields(raw: &Value) -> Result<()> {
    if serde_json::to_vec(raw).map_err(|_| UNSAFE)?.len() > LIMIT {
        return err("书源规则超过 256 KiB");
    }
    let base = public_base(raw["bookSourceUrl"].as_str().ok_or(ADDRESS)?)?;
    if !public_label(raw["bookSourceName"].as_str().ok_or(LABEL)?) {
        return err(LABEL);
    }
    for (key, value) in raw.as_object().ok_or(UNSAFE)? {
        match key.as_str() {
            "bookSourceUrl" | "bookSourceName" => {}
            "bookSourceGroup"
                if value
                    .as_str()
                    .is_some_and(|s| s.is_empty() || public_label(s)) => {}
            "bookSourceType"
                if matches!(value.as_i64(), Some(0 | 3))
                    || matches!(value.as_str(), Some("0" | "3")) => {}
            "bookUrlPattern" if value.as_str().is_some_and(|s| public_pattern(&base, s)) => {}
            "concurrentRate"
                if value.as_str().is_some_and(|s| {
                    s.len() <= 20 && s.bytes().all(|c| c.is_ascii_digit() || c == b'/')
                }) => {}
            "enabledExplore" if value.is_boolean() => {}
            "searchUrl" => request(&base, value.as_str().ok_or(ADDRESS)?)?,
            "exploreUrl" => channels(&base, value)?,
            "ruleSearch" | "ruleExplore" => rules(value, LIST)?,
            "ruleBookInfo" => rules(
                value,
                &[
                    "init",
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
                ],
            )?,
            "ruleToc" => rules(
                value,
                &[
                    "init",
                    "chapterList",
                    "chapterName",
                    "chapterUrl",
                    "nextTocUrl",
                    "locked",
                    "isVip",
                ],
            )?,
            "ruleContent" => rules(
                value,
                &["content", "nextContentUrl", "replaceRegex", "loginRequired"],
            )?,
            "meridian" => config(&base, value)?,
            "loginUrl" | "enabledCookieJar" | "header" => return err(RESTRICTED),
            _ => return err(UNSAFE),
        }
    }
    Ok(())
}

/// Extract a public rule from a *local* storage record. Never run this
/// projection on incoming data: peers must send the closed schema as-is.
pub fn project(mut local: Value) -> Result<Value> {
    let obj = local.as_object_mut().ok_or(UNSAFE)?;
    // Some ordinary exports spell out all optional fields, even when empty.
    // Only omit known inert values. An actual header or script is a veto.
    obj.retain(|k, v| match k.as_str() {
        "enabled" | "customOrder" | "weight" | "lastUpdateTime" | "respondTime"
        | "bookSourceComment" => false,
        "enabledCookieJar" => !v.is_null() && v != false,
        "header" if v.as_object().is_some_and(|o| o.is_empty()) || v == "{}" => false,
        "header" | "loginUrl" | "loginUi" | "mainJs" | "jsLib" | "loginCheckJs"
        | "coverDecodeJs" | "ruleSearch" | "ruleExplore" | "ruleBookInfo" | "ruleToc"
        | "ruleContent" | "searchUrl" | "exploreUrl" | "bookSourceType" | "bookUrlPattern"
        | "concurrentRate" => !v.is_null() && !v.as_str().is_some_and(|s| s.trim().is_empty()),
        _ => true,
    });
    // These shipped examples link to their public homepage. The sign-in
    // shortcut is local and is never part of the distributed definition.
    if matches!(
        local["bookSourceUrl"].as_str(),
        Some("https://fanqienovel.com" | "https://www.qimao.com")
    ) && local["loginUrl"] == "/"
    {
        local.as_object_mut().unwrap().remove("loginUrl");
    }
    if let Some(s) = local["exploreUrl"]
        .as_str()
        .filter(|s| s.trim_start().starts_with('['))
    {
        local["exploreUrl"] =
            Value::Array(discovery::items(&Value::String(s.into())).map_err(|_| UNSAFE)?);
    }
    if let Some(config) = local.get_mut("meridian").and_then(Value::as_object_mut) {
        if config.get("private") == Some(&Value::Bool(false)) {
            config.remove("private");
        }
    }
    for k in [
        "ruleSearch",
        "ruleExplore",
        "ruleBookInfo",
        "ruleToc",
        "ruleContent",
    ] {
        if let Some(s) = local[k].as_str() {
            local[k] = syntax::object(s).map_err(|_| UNSAFE)?;
        }
    }
    fields(&local)?;
    Ok(local)
}

/// Compile even on the receiving device, including mandatory selectors,
/// network boundaries, site policy and access checks. Never performs I/O.
pub fn validate(rule: &Value) -> Result<Summary> {
    fields(rule)?;
    let summary = inspect(rule);
    let caps = &summary.capabilities;
    if caps.private || caps.login_url.is_some() {
        return err(RESTRICTED);
    }
    if summary.issue.is_some() || caps.explore_issue.is_some() {
        return err(UNSAFE);
    }
    Ok(summary)
}

/// An update cannot turn an existing source into a different origin, change
/// its entitlement checks or remove a local opt-out. Keep local-only metadata.
fn merge(local: &Value, mut incoming: Value) -> Result<Value> {
    let old = project(local.clone())?;
    let guarded = ["locked", "isVip"]
        .iter()
        .any(|key| !field(&old["ruleToc"], key).is_empty());
    // These checks are evaluated on a chapter row, so changing the row
    // selection or destination could silently detach it from the access flag.
    let changes_guard_scope = guarded
        && (["init", "chapterList", "chapterUrl"]
            .iter()
            .any(|k| old["ruleToc"][*k] != incoming["ruleToc"][*k])
            || ["init", "tocUrl"]
                .iter()
                .any(|k| old["ruleBookInfo"][*k] != incoming["ruleBookInfo"][*k]));
    if old["bookSourceUrl"] != incoming["bookSourceUrl"]
        || changes_guard_scope
        || old["meridian"]["mode"] == "site" && incoming["meridian"]["mode"] != "site"
        || old["enabledExplore"] == false && incoming["enabledExplore"] != false
        || RESTRICTIONS
            .iter()
            .any(|k| old["meridian"][*k] == false && incoming["meridian"][*k] != false)
        || [
            ("ruleToc", "locked"),
            ("ruleToc", "isVip"),
            ("ruleContent", "loginRequired"),
        ]
        .into_iter()
        .any(|(group, k)| !field(&old[group], k).is_empty() && old[group][k] != incoming[group][k])
    {
        return err("同步不能更换书源地址或放宽本机阅读限制");
    }
    if old == incoming {
        return Ok(local.clone());
    }
    for (k, value) in local.as_object().ok_or(UNSAFE)? {
        if old.get(k).is_none() && incoming.get(k).is_none() {
            incoming[k] = value.clone();
        }
    }
    Ok(incoming)
}

/// Prepare a checked storage record without granting a capability that the
/// existing public rule lacked. Callers pass only a local database snapshot.
pub fn prepare(local: Option<&Value>, incoming: Value) -> Result<(Summary, Value)> {
    let mut summary = validate(&incoming)?;
    let Some(local) = local else {
        return Ok((summary, incoming));
    };
    let old = inspect(local);
    let prior = &old.capabilities;
    let next = &summary.capabilities;
    if old.issue.is_some()
        || prior.private
        || prior.explore_issue.is_some()
        || old.kind != summary.kind
        || next.reader && !prior.reader
        || next.aggregate && !prior.aggregate
        || next.public_article && !prior.public_article
        || next.download && !prior.download
        || next.export_txt && !prior.export_txt
        || next.export_epub && !prior.export_epub
        || next.article_txt && !prior.article_txt
        || next.device_copy && !prior.device_copy
    {
        return err("同步不能放宽本机书源的访问和保存权限");
    }
    let value = merge(local, incoming)?;
    // The sign-in shortcut can only come from the local example.
    summary.capabilities.login_url = old.capabilities.login_url;
    Ok((summary, value))
}
