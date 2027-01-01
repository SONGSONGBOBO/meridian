//! Compile the supported declarative grammar once. A Document never leaves
//! the parser thread. Lists keep node/value references, not serialized HTML.
use crate::selectors::Step;
use crate::{err, Result};
use crate::{
    syntax,
    templates::{Context, Template},
};
use dom_query::{Document, Selection};
use regex::{Regex, RegexBuilder};
use serde_json::Value;
use std::sync::LazyLock;

pub const MAX_ROWS: usize = 10_000;
pub(super) const MAX_OUTPUT: usize = 512 * 1024;

pub fn regex(pattern: &str) -> Result<Regex> {
    if pattern.len() > 2048 {
        return err("正则过长");
    }
    RegexBuilder::new(pattern)
        .size_limit(512 * 1024)
        .dfa_size_limit(512 * 1024)
        .build()
        .map_err(|_| "正则无效，或包含不支持的环视、反向引用".into())
}

pub enum Page {
    Html(Document),
    Json(Value),
}

#[derive(Clone)]
pub enum Item<'a> {
    Groups(Vec<&'a str>),
    Html(Selection<'a>),
    Json(&'a Value),
}

impl Page {
    pub fn parse(data: &str) -> Result<Self> {
        let data = data.trim_start_matches('\u{feff}').trim();
        if data.starts_with(['{', '[']) {
            return serde_json::from_str(data)
                .map(Self::Json)
                .map_err(|_| "响应 JSON 格式错误".into());
        }
        if data.matches('<').count() > 120_000 {
            return err("页面节点过多");
        }
        let doc = Document::from(data);
        doc.select("script,style,noscript,iframe,object,template,ruby rt,ruby rp")
            .remove();
        Ok(Self::Html(doc))
    }
    pub fn root(&self) -> Item<'_> {
        match self {
            Self::Html(doc) => Item::Html(doc.root().into()),
            Self::Json(data) => Item::Json(data),
        }
    }
}

#[derive(Debug)]
enum Path {
    Field(String),
    Index(usize),
    Each,
    Descendant(String),
}

fn json_path(mut path: &str) -> Result<Vec<Path>> {
    let mut steps = vec![];
    path = path.strip_prefix('$').unwrap_or(path);
    while !path.is_empty() {
        if path.starts_with(".[") {
            path = &path[1..];
        }
        if steps.len() >= 32 {
            return err("JSONPath 嵌套过深");
        }
        if let Some(rest) = path.strip_prefix('[') {
            let (index, next) = rest.split_once(']').ok_or("JSONPath 缺少 ]")?;
            steps.push(match index {
                "*" | "" => Path::Each,
                k if k.starts_with(['"', '\'']) => Path::Field(k.trim_matches(['"', '\'']).into()),
                n => Path::Index(n.parse().map_err(|_| "不支持该 JSONPath 下标")?),
            });
            path = next;
        } else {
            let deep = path.starts_with("..");
            path = path
                .strip_prefix("..")
                .or_else(|| path.strip_prefix('.'))
                .unwrap_or(path);
            let end = path.find(['.', '[']).unwrap_or(path.len());
            let name = &path[..end];
            if name.is_empty() || name.contains(['(', ')', '?']) {
                return err("仅支持 JSON 字段、数组下标与 [*]");
            }
            steps.push(if deep {
                Path::Descendant(name.into())
            } else if name == "*" {
                Path::Each
            } else {
                Path::Field(name.into())
            });
            path = &path[end..];
        }
    }
    Ok(steps)
}

enum Query {
    Group(usize),
    Html(Vec<Step>, String, Option<Vec<Path>>),
    Json(Vec<Path>),
}

fn xpath(path: &str) -> Result<(String, String)> {
    static ATTRIBUTE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"\[@([\w:-]+)=(['"][^'"]*['"])\]"#).unwrap());
    static INDEX: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[(\d+)\]").unwrap());
    let (path, attr) = if let Some((prefix, name)) = path.rsplit_once("/@") {
        (prefix, name)
    } else {
        (path.trim_end_matches("/text()"), "text")
    };
    let path = path.trim_start_matches('.').trim_start_matches('/');
    if path.contains(['(', ')', '|']) {
        return err("XPath 仅支持子节点、后代、属性、序号与 text()");
    }
    let css = ATTRIBUTE.replace_all(path, "[$1=$2]");
    let css = INDEX
        .replace_all(&css, ":nth-of-type($1)")
        .replace("//", " ")
        .replace('/', " > ");
    Ok((css, attr.to_owned()))
}

impl Query {
    fn compile(rule: &str, list: bool) -> Result<Self> {
        let original = rule.trim();
        if let Some(n) = original.strip_prefix('$').and_then(|n| n.parse().ok()) {
            return Ok(Self::Group(n));
        }
        let rule = original
            .strip_prefix("@json:")
            .or_else(|| original.strip_prefix("@Json:"))
            .or_else(|| original.strip_prefix("@JSON:"))
            .unwrap_or(original);
        if rule.contains("{{") {
            return err("包含未支持的动态表达式");
        }
        if rule.starts_with('$') || rule != original {
            return Ok(Self::Json(json_path(rule)?));
        }
        if rule.starts_with("//")
            || rule.starts_with(".//")
            || rule.to_ascii_lowercase().starts_with("@xpath:")
        {
            let (css, attr) = xpath(if rule.starts_with('@') {
                &rule[7..]
            } else {
                rule
            })?;
            return Ok(Self::Html(
                if css.is_empty() {
                    vec![]
                } else {
                    vec![Step::compile(&css, true)?]
                },
                attr,
                None,
            ));
        }
        let css = rule.to_ascii_lowercase().starts_with("@css:");
        let rule = if css {
            &rule[5..]
        } else {
            rule.trim_start_matches('@')
        };
        let mut parts: Vec<_> = syntax::split(rule, "@")
            .into_iter()
            .filter(|s| !s.is_empty())
            .collect();
        if parts.len() > 12 {
            return err("规则链过长");
        }
        let attr = if !list
            && (parts.len() > 1
                || parts.last().is_some_and(|v| {
                    matches!(
                        *v,
                        "text"
                            | "textNodes"
                            | "ownText"
                            | "html"
                            | "all"
                            | "href"
                            | "src"
                            | "content"
                            | "title"
                            | "alt"
                            | "value"
                    ) || v.starts_with("data-")
                })) {
            parts.pop().unwrap()
        } else {
            "text"
        };
        let fallback = if !css
            && !rule.is_empty()
            && rule
                .chars()
                .all(|c| c.is_alphanumeric() || "_-.[]*".contains(c))
        {
            json_path(rule).ok()
        } else {
            None
        };
        Ok(Self::Html(
            parts
                .into_iter()
                .map(|p| Step::compile(p, css))
                .collect::<Result<_>>()?,
            attr.into(),
            fallback,
        ))
    }

    fn select<'a>(&self, root: &Item<'a>, list: bool) -> Result<Vec<Item<'a>>> {
        let mut result = Vec::new();
        match (self, root) {
            (Self::Group(_), Item::Groups(_)) => result.push(root.clone()),
            (Self::Json(path) | Self::Html(_, _, Some(path)), Item::Json(value)) => {
                let mut values = vec![*value];
                let mut budget = 100_000;
                for part in path {
                    let mut next = vec![];
                    for v in values {
                        match part {
                            Path::Field(name) => next.extend(v.get(name)),
                            Path::Descendant(name) => descendants(v, name, &mut next, &mut budget)?,
                            Path::Index(i) => next.extend(v.get(*i)),
                            Path::Each => match v {
                                Value::Array(a) => next.extend(a.iter()),
                                Value::Object(o) => next.extend(o.values()),
                                _ => {}
                            },
                        }
                        if next.len() > MAX_ROWS {
                            return err("单页数据超过一万条");
                        }
                    }
                    values = next;
                }
                for v in values {
                    match v {
                        Value::Array(a) if list => result.extend(a.iter().map(Item::Json)),
                        Value::Null => {}
                        _ => result.push(Item::Json(v)),
                    }
                    if result.len() > MAX_ROWS {
                        return err("单页数据超过一万条");
                    }
                }
            }
            (Self::Html(steps, _, _), Item::Html(node)) => {
                let mut selection = node.clone();
                for s in steps {
                    selection = s.apply(&selection)?;
                }
                if selection.length() > MAX_ROWS {
                    return err("单页匹配过多");
                }
                result.extend(selection.iter().map(Item::Html));
            }
            _ => return err("书源规则与响应类型不匹配"),
        }
        Ok(result)
    }

    fn string(&self, item: Item<'_>) -> String {
        match (self, item) {
            (Self::Group(index), Item::Groups(values)) => {
                values.get(*index).copied().unwrap_or("").to_string()
            }
            (_, Item::Json(v)) => match v {
                Value::String(s) => s.to_owned(),
                Value::Bool(_) | Value::Number(_) => v.to_string(),
                _ => String::new(),
            },
            (Self::Html(_, attr, _), Item::Html(node)) => match attr.as_str() {
                "text" | "html" | "all" => node.formatted_text().to_string(),
                "textNodes" => node.nodes()[0]
                    .children_it(false)
                    .filter(|n| n.is_text())
                    .map(|n| n.text().trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
                    .join("\n"),
                "ownText" => node.nodes()[0].immediate_text().to_string(),
                name => node.attr(name).map(|s| s.to_string()).unwrap_or_default(),
            },
            _ => String::new(),
        }
    }
}

fn descendants<'a>(
    v: &'a Value,
    key: &str,
    out: &mut Vec<&'a Value>,
    left: &mut usize,
) -> Result<()> {
    *left = left.checked_sub(1).ok_or("JSONPath 递归范围过大")?;
    match v {
        Value::Array(items) => {
            for item in items {
                descendants(item, key, out, left)?;
            }
        }
        Value::Object(obj) => {
            for (name, item) in obj {
                if name == key {
                    out.push(item);
                }
                descendants(item, key, out, left)?;
            }
        }
        _ => {}
    }
    Ok(())
}

use crate::templates::Escape;
enum Expression {
    Captures(Regex),
    Template(Template),
    Raw,
    Branches(Vec<Branch>),
}

struct Branch {
    queries: Vec<Query>,
    interleave: bool,
}

impl Branch {
    fn values<T>(&self, mut get: impl FnMut(&Query) -> Result<Vec<T>>) -> Result<Vec<T>> {
        if let [query] = self.queries.as_slice() {
            let values = get(query)?;
            if values.len() > MAX_ROWS {
                return err("单页匹配过多");
            }
            return Ok(values);
        }
        let mut buckets = Vec::new();
        let mut count = 0;
        for q in &self.queries {
            let values = get(q)?;
            count += values.len();
            if count > MAX_ROWS {
                return err("单页匹配过多");
            }
            buckets.push(values.into_iter());
        }
        if !self.interleave {
            return Ok(buckets.into_iter().flatten().collect());
        }
        let mut result = Vec::with_capacity(count);
        while result.len() < count {
            for iter in &mut buckets {
                result.extend(iter.next());
            }
        }
        Ok(result)
    }
}

enum Pattern {
    Static(Regex),
    Dynamic(Template),
}
pub struct Rule {
    pub(super) transforms: Vec<crate::transforms::Op>,
    expression: Expression,
    replacements: Vec<(Pattern, String)>,
    first_match: bool,
    reversed: bool,
    escape: Escape,
}

impl Rule {
    pub fn reversed(&self) -> bool {
        self.reversed
    }
    pub fn compile(input: &str, list: bool) -> Result<Self> {
        if input.len() > 4096 {
            return err("单条规则超过 4096 字节");
        }
        let input = input.trim();
        let first_match = input.ends_with("###");
        let mut parts = syntax::split(
            if first_match {
                &input[..input.len() - 3]
            } else {
                input
            },
            "##",
        )
        .into_iter();
        let raw = parts.next().unwrap_or("").trim();
        let reversed = list && raw.starts_with('-');
        let raw = if list {
            raw.strip_prefix(['-', '+']).unwrap_or(raw)
        } else {
            raw
        };
        let mut replacements = vec![];
        while let Some(pat) = parts.next() {
            let text = parts.next().unwrap_or("");
            if text.matches('$').count() > 8 {
                return err("替换分组引用过多");
            }
            if !pat.is_empty() {
                let pattern = if pat.contains("{{") {
                    Pattern::Dynamic(Template::compile(pat)?)
                } else {
                    Pattern::Static(regex(pat)?)
                };
                if text.contains("{{") {
                    return err("暂不支持动态替换文本");
                }
                replacements.push((pattern, text.to_owned()));
            }
            if replacements.len() > 5 {
                return err("替换规则过多");
            }
        }
        let expression = if list && raw.starts_with(':') {
            let re = regex(&raw[1..])?;
            if !(2..=25).contains(&re.captures_len()) || !replacements.is_empty() {
                return err("正则列表需要 1–24 个捕获组");
            }
            Expression::Captures(re)
        } else if !list && raw.is_empty() {
            Expression::Raw
        } else if !list && raw.contains("{{") {
            Expression::Template(Template::compile(raw)?)
        } else {
            if raw.contains("@put:") || raw.contains("@get:") {
                return err("变量必须在本页声明");
            }
            let mut branches = vec![];
            let mut total = 0;
            for branch in syntax::split(raw, "||") {
                let zipped = syntax::split(branch, "%%");
                let interleave = zipped.len() > 1;
                let parts = if interleave {
                    zipped
                } else {
                    syntax::split(branch, "&&")
                };
                total += parts.len();
                if total > 12 {
                    return err("规则分支过多");
                }
                let queries = parts
                    .into_iter()
                    .map(|s| Query::compile(s, list))
                    .collect::<Result<_>>()?;
                branches.push(Branch {
                    queries,
                    interleave,
                });
            }
            Expression::Branches(branches)
        };
        Ok(Self {
            transforms: vec![],
            expression,
            replacements,
            first_match,
            reversed,
            escape: Escape::None,
        })
    }
    pub fn as_link(&mut self) {
        self.escape = Escape::Url;
    }

    pub fn rows<'a>(&self, root: &Item<'a>, data: &'a str) -> Result<Vec<Item<'a>>> {
        let mut result = vec![];
        match &self.expression {
            Expression::Captures(regex) => {
                for cap in regex.captures_iter(data) {
                    if result.len() >= MAX_ROWS {
                        return err("正则匹配行数过多");
                    }
                    result.push(Item::Groups(
                        cap.iter().map(|m| m.map_or("", |s| s.as_str())).collect(),
                    ));
                }
            }
            Expression::Branches(branches) => {
                for branch in branches {
                    result = branch.values(|q| q.select(root, true))?;
                    if !result.is_empty() {
                        break;
                    }
                }
            }
            _ => return err("列表需要选择器"),
        }
        if self.reversed {
            result.reverse();
        }
        Ok(result)
    }

    pub fn evaluate(&self, root: &Item<'_>, ctx: Context<'_>) -> Result<String> {
        let mut out = String::new();
        match &self.expression {
            Expression::Template(template) => out = template.render(root, ctx, self.escape)?,
            Expression::Raw => {
                out = match (ctx.raw, root) {
                    (Some(data), _) => data.to_owned(),
                    (None, Item::Html(row)) => row.html().to_string(),
                    (None, Item::Groups(groups)) => {
                        groups.first().copied().unwrap_or("").to_owned()
                    }
                    (None, Item::Json(value)) => value.to_string(),
                };
            }
            Expression::Captures(_) => return err("这里不能使用列表规则"),
            Expression::Branches(branches) => {
                for branch in branches {
                    let mut size = 0;
                    let values = branch.values(|q| {
                        let mut data = vec![];
                        for item in q.select(root, false)? {
                            let value = q.string(item);
                            if !value.trim().is_empty() {
                                size += value.len() + 1;
                                if size > MAX_OUTPUT {
                                    return err("提取的文本过长");
                                }
                                data.push(value);
                            }
                        }
                        Ok(data)
                    })?;
                    if !values.is_empty() {
                        for value in values {
                            if !out.is_empty() {
                                out.push('\n');
                            }
                            out.push_str(value.trim());
                        }
                        break;
                    }
                }
            }
        }
        self.clean(out, root, ctx)
    }

    pub fn clean(&self, mut value: String, root: &Item<'_>, ctx: Context<'_>) -> Result<String> {
        for (pattern, replacement) in &self.replacements {
            let compiled;
            let re = match pattern {
                Pattern::Static(re) => re,
                Pattern::Dynamic(t) => {
                    let rendered = t.render(root, ctx, Escape::Regex)?;
                    if rendered.is_empty() {
                        continue;
                    }
                    compiled = regex(&rendered)?;
                    &compiled
                }
            };
            value = crate::transforms::replace(&value, re, replacement, self.first_match, true)?;
        }
        if value.len() > MAX_OUTPUT {
            return err("提取内容过长");
        }
        if value.trim().len() != value.len() {
            value = value.trim().to_owned();
        }
        crate::transforms::run(value, &self.transforms)
    }
}
