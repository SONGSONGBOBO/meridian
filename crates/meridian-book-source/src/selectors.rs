//! Default reading selectors are a sequence of steps, each evaluated relative
//! to its own parent. Only the CSS parts go through the DOM selector engine.
use crate::{
    err,
    rules::{regex, MAX_ROWS},
    Result,
};
use dom_query::{Matcher, NodeRef, Selection};
use regex::{Captures, Regex};
use std::sync::LazyLock;

enum Filter {
    Children,
    Css(Matcher),
    OwnText(String),
    Attribute(Matcher, String, Regex),
}

#[derive(Debug)]
enum Pick {
    At(isize),
    Range(Option<isize>, Option<isize>, usize),
}

struct Indices {
    exclude: bool,
    picks: Vec<Pick>,
}

fn position(s: &str) -> Result<isize> {
    s.trim().parse::<isize>().map_err(|_| "下标格式无效".into())
}

fn endpoint(s: &str) -> Result<Option<isize>> {
    if s.trim().is_empty() {
        Ok(None)
    } else {
        position(s).map(Some)
    }
}

fn index(raw: &str) -> Result<(&str, Option<Indices>)> {
    if let Some((sel, part)) = raw.strip_suffix(']').and_then(|s| s.rsplit_once('[')) {
        if part
            .chars()
            .all(|c| c.is_ascii_digit() || "-:!, ".contains(c))
        {
            let exclude = part.starts_with('!');
            let mut picks = Vec::new();
            for p in part.trim_start_matches('!').split(',') {
                let tokens: Vec<_> = p.split(':').collect();
                let pick = match tokens.as_slice() {
                    [one] => Pick::At(position(one)?),
                    [a, b] => Pick::Range(endpoint(a)?, endpoint(b)?, 1),
                    [a, b, step] => {
                        let step = position(step)?.unsigned_abs();
                        if step == 0 {
                            return err("区间步长不能为零");
                        }
                        Pick::Range(endpoint(a)?, endpoint(b)?, step)
                    }
                    _ => return err("区间下标无效"),
                };
                picks.push(pick);
            }
            if picks.len() > 64 {
                return err("下标过多");
            }
            return Ok((sel, Some(Indices { exclude, picks })));
        }
    }
    // Legacy '.0:3:-1' names three individual positions, not a range.
    if let Some(i) = raw.rfind(['.', '!']) {
        let part = &raw[i + 1..];
        if i > 0
            && !part.is_empty()
            && part.chars().all(|c| c.is_ascii_digit() || "-:".contains(c))
            && !matches!(&raw[..i], "class" | "id" | "tag" | "text")
        {
            let picks = part
                .split(':')
                .map(|n| position(n).map(Pick::At))
                .collect::<Result<Vec<_>>>()?;
            if picks.len() > 128 {
                return err("下标过多");
            }
            return Ok((
                &raw[..i],
                Some(Indices {
                    exclude: raw.as_bytes()[i] == b'!',
                    picks,
                }),
            ));
        }
    }
    Ok((raw, None))
}

impl Indices {
    fn select<'a>(&self, nodes: &[NodeRef<'a>], out: &mut Vec<NodeRef<'a>>) {
        let n = nodes.len();
        if n == 0 {
            return;
        }
        let resolve = |i: isize| {
            if i < 0 {
                n.checked_add_signed(i)
            } else {
                Some(i as usize).filter(|&i| i < n)
            }
        };
        if let [Pick::At(i)] = &self.picks[..] {
            let at = resolve(*i);
            if self.exclude {
                out.extend(
                    nodes
                        .iter()
                        .enumerate()
                        .filter(|(idx, _)| Some(*idx) != at)
                        .map(|(_, v)| *v),
                );
            } else if let Some(i) = at {
                out.push(nodes[i]);
            }
            return;
        }
        let mut seen = vec![false; n];
        let mut visit = |i: usize| {
            if !self.exclude && !seen[i] {
                out.push(nodes[i]);
            }
            seen[i] = true;
        };
        for p in &self.picks {
            match *p {
                Pick::At(i) => {
                    if let Some(i) = resolve(i) {
                        visit(i)
                    }
                }
                Pick::Range(a, b, step) => {
                    let bound = |i: isize| resolve(i).unwrap_or(if i < 0 { 0 } else { n - 1 });
                    let a = a.map(bound).unwrap_or(0);
                    let b = b.map(bound).unwrap_or(n - 1);
                    if a <= b {
                        (a..=b).step_by(step).for_each(&mut visit);
                    } else {
                        (b..=a).rev().step_by(step).for_each(&mut visit);
                    }
                }
            }
        }
        if self.exclude {
            out.extend(
                nodes
                    .iter()
                    .zip(seen)
                    .filter_map(|(&v, seen)| (!seen).then_some(v)),
            );
        }
    }
}

fn css_syntax(raw: &str) -> Result<String> {
    static POS: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r":(eq|lt|gt)\((\d{1,6})\)").unwrap());
    static CONTAINS: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#":contains\(([^()"']+)\)"#).unwrap());
    if raw.len() > 512 || raw.matches('(').count() > 8 || raw.to_ascii_lowercase().contains(":has(")
    {
        return err("选择器过于复杂");
    }
    let css = POS.replace_all(raw, |cap: &Captures| {
        let i = cap[2].parse::<usize>().unwrap();
        match &cap[1] {
            "lt" => format!(":nth-child(-n+{i})"),
            "gt" => format!(":nth-child(n+{})", i + 2),
            _ => format!(":nth-child({})", i + 1),
        }
    });
    Ok(CONTAINS
        .replace_all(&css, r#":contains("$1")"#)
        .into_owned())
}

fn matcher(css: &str) -> Result<Matcher> {
    Matcher::new(&css_syntax(css)?).map_err(|_| format!("无法解析选择器 {css}"))
}

pub(super) struct Step {
    filter: Filter,
    indices: Option<Indices>,
}

impl Step {
    pub fn compile(raw: &str, css: bool) -> Result<Self> {
        let raw = raw.trim();
        let (name, indices) = if css { (raw, None) } else { index(raw)? };
        let filter = if !css && name == "children" {
            Filter::Children
        } else if !css && name.starts_with("text.") {
            let needle = &name[5..];
            if needle.is_empty() {
                return err("text. 需要指定文本");
            }
            Filter::OwnText(needle.into())
        } else {
            let selector = if css {
                name.to_string()
            } else if let Some(class) = name.strip_prefix("class.") {
                format!(
                    ".{}",
                    class.split_whitespace().collect::<Vec<_>>().join(".")
                )
            } else if let Some(id) = name.strip_prefix("id.") {
                format!("#{id}")
            } else {
                name.strip_prefix("tag.").unwrap_or(name).to_owned()
            };
            if let Some((prefix, field, pat)) = selector
                .strip_suffix(']')
                .and_then(|s| s.rsplit_once('['))
                .and_then(|(prefix, x)| x.split_once("~=").map(|(field, p)| (prefix, field, p)))
                .filter(|(_, _, p)| !p.starts_with(['"', '\'']))
            {
                Filter::Attribute(
                    matcher(&format!("{prefix}[{field}]"))?,
                    field.into(),
                    regex(pat)?,
                )
            } else {
                Filter::Css(matcher(&selector)?)
            }
        };
        Ok(Self { filter, indices })
    }

    fn matches<'a>(&self, parent: &Selection<'a>) -> Selection<'a> {
        static ALL: LazyLock<Matcher> = LazyLock::new(|| Matcher::new("*").unwrap());
        match &self.filter {
            Filter::Children => parent.children(),
            Filter::Css(m) => parent.select_matcher(m),
            Filter::OwnText(needle) => parent
                .select_matcher(&ALL)
                .nodes()
                .iter()
                .copied()
                .filter(|node| node.immediate_text().contains(needle.as_str()))
                .collect::<Vec<_>>()
                .into(),
            Filter::Attribute(m, field, re) => parent
                .select_matcher(m)
                .nodes()
                .iter()
                .copied()
                .filter(|node| node.attr(field).is_some_and(|s| re.is_match(&s)))
                .collect::<Vec<_>>()
                .into(),
        }
    }

    pub fn apply<'a>(&self, parents: &Selection<'a>) -> Result<Selection<'a>> {
        let Some(indices) = &self.indices else {
            return Ok(self.matches(parents));
        };
        let mut out = vec![];
        let mut examined = 0;
        for parent in parents.iter() {
            let found = self.matches(&parent);
            examined += found.length();
            if examined > MAX_ROWS * 4 {
                return err("下标匹配的节点过多");
            }
            indices.select(found.nodes(), &mut out);
        }
        Ok(out.into())
    }
}
