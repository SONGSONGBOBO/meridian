//! Static URL plans. All tokens are parsed at import, including POST bodies.
//! Only page arithmetic and known literals are accepted, never JS evaluation.
use crate::{err, network::url, Result};
use encoding_rs::Encoding;
use regex::Regex;
use std::sync::LazyLock;
use url::Url;

#[derive(Clone, Debug, Eq, PartialEq, Hash)]
enum Piece {
    Literal(String),
    Keyword,
    Page { before: i64, scale: i64, after: i64 },
    Choice(Vec<Plan>),
}

#[derive(Clone, Default, Debug, Eq, PartialEq, Hash)]
pub(super) struct Plan {
    pieces: Vec<Piece>,
    pub paged: bool,
}

#[derive(Clone, Debug, Eq, PartialEq, Hash)]
pub(super) struct PlanKey(Plan);

// Only strip the authority. URL-normalizing an incomplete path would resolve
// the dot in "/rank/.{{page}}" before the page number was substituted.
fn strip_same_origin(prefix: &mut String, base: &Url) {
    let Some((scheme, rest)) = prefix.split_once("://") else {
        return;
    };
    if !scheme.eq_ignore_ascii_case("https") && !scheme.eq_ignore_ascii_case("http") {
        return;
    }
    let Some(start) = rest.find(['/', '?', '#', '\\']) else {
        return;
    };
    let suffix = &rest[start..];
    if !suffix.starts_with('/') || suffix.starts_with("//") {
        return;
    }
    let cut = prefix.len() - suffix.len();
    if Url::parse(&prefix[..cut]).is_ok_and(|origin| {
        origin.origin() == base.origin()
            && origin.username().is_empty()
            && origin.password().is_none()
    }) {
        prefix.drain(..cut);
    }
}

fn page_expr(src: &str) -> Result<Piece> {
    static EXPR: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(?:\(page([+-][0-9]{1,6})\)|page)(?:\*([0-9]{1,6}))?([+-][0-9]{1,6})?$")
            .unwrap()
    });
    let compact = src.replace(' ', "");
    let cap = EXPR.captures(&compact).ok_or("搜索需要脚本或复杂模板")?;
    let num = |i, default| {
        cap.get(i)
            .and_then(|m| m.as_str().parse::<i64>().ok())
            .unwrap_or(default)
    };
    Ok(Piece::Page {
        before: num(1, 0),
        scale: num(2, 1),
        after: num(3, 0),
    })
}

impl Plan {
    pub fn compile(text: &str, base: &str) -> Result<Self> {
        Self::parse(text, base, true)
    }
    fn parse(mut text: &str, base: &str, allow_choice: bool) -> Result<Self> {
        let mut plan = Self::default();
        while !text.is_empty() {
            if plan.pieces.len() > 64 {
                return err("请求模板片段过多");
            }
            if let Some(rest) = text.strip_prefix("{{") {
                let (token, tail) = rest.split_once("}}").ok_or("请求模板缺少结束标记")?;
                text = tail;
                plan.pieces.push(match token.trim() {
                    "key" | "encodeURIComponent(key)" | "encodeURI(key)" => Piece::Keyword,
                    "baseUrl" | "source.bookSourceUrl" | "source.key" | "source.getKey()" => {
                        Piece::Literal(
                            if tail.starts_with('/') {
                                base.trim_end_matches('/')
                            } else {
                                base
                            }
                            .to_owned(),
                        )
                    }
                    expr => {
                        plan.paged = true;
                        page_expr(expr)?
                    }
                });
            } else if let Some(rest) = text.strip_prefix('<') {
                if !allow_choice {
                    return err("页码选择器不可嵌套");
                }
                let (choices, tail) = rest.split_once('>').ok_or("页码选择器不完整")?;
                if choices.matches(',').count() > 20 {
                    return err("页码分支过多");
                }
                let options = choices
                    .split(',')
                    .map(|v| Self::parse(v.trim(), base, false))
                    .collect::<Result<Vec<_>>>()?;
                plan.pieces.push(Piece::Choice(options));
                plan.paged = true;
                text = tail;
            } else {
                let n = text
                    .find("{{")
                    .unwrap_or(text.len())
                    .min(text.find('<').unwrap_or(text.len()));
                plan.pieces.push(Piece::Literal(text[..n].into()));
                text = &text[n..];
            }
        }
        Ok(plan)
    }
    pub fn render(&self, key: &str, page: u32, encoding: &'static Encoding) -> Result<String> {
        if !(1..=1000).contains(&page) {
            return err("搜索页码无效");
        }
        let (bytes, _, bad) = encoding.encode(key);
        if bad {
            return err("关键词无法转换为书源要求的编码");
        }
        let keyword = url::form_urlencoded::byte_serialize(&bytes)
            .collect::<String>()
            .replace('+', "%20");
        let mut output = String::new();
        self.write(&keyword, page, &mut output)?;
        Ok(output)
    }
    pub(super) fn choice_pages(&self) -> u32 {
        let mut pages = 1;
        for piece in &self.pieces {
            if let Piece::Choice(values) = piece {
                pages = pages
                    .max(values.len().max(1) as u32)
                    .max(values.iter().map(Plan::choice_pages).max().unwrap_or(1));
            }
        }
        pages
    }
    fn folded(&self) -> Self {
        let mut pieces = Vec::with_capacity(self.pieces.len());
        for piece in &self.pieces {
            match piece {
                Piece::Literal(value) => {
                    if value.is_empty() {
                        continue;
                    }
                    if let Some(Piece::Literal(last)) = pieces.last_mut() {
                        last.push_str(value);
                    } else {
                        pieces.push(piece.clone());
                    }
                }
                Piece::Choice(values) => {
                    pieces.push(Piece::Choice(values.iter().map(Plan::folded).collect()))
                }
                other => pieces.push(other.clone()),
            }
        }
        Self {
            pieces,
            paged: self.paged,
        }
    }

    /// Retain every dynamic branch and distinguish it from literal text.
    pub(super) fn key(&self, base: Option<&Url>) -> Result<PlanKey> {
        let mut plan = self.folded();
        if let Some(base) = base {
            match plan.pieces.as_mut_slice() {
                [Piece::Literal(value)] => *value = url(Some(base), value)?.into(),
                [Piece::Literal(prefix), ..] => strip_same_origin(prefix, base),
                _ => {}
            }
        }
        Ok(PlanKey(plan))
    }
    fn write(&self, key: &str, page: u32, out: &mut String) -> Result<()> {
        for part in &self.pieces {
            match part {
                Piece::Literal(s) => out.push_str(s),
                Piece::Keyword => out.push_str(key),
                Piece::Page {
                    before,
                    scale,
                    after,
                } => out.push_str(&((page as i64 + before) * scale + after).to_string()),
                Piece::Choice(values) => {
                    values[(page as usize - 1).min(values.len() - 1)].write(key, page, out)?
                }
            }
            if out.len() > 16 * 1024 {
                return err("展开后的请求过长");
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn partial_paths_keep_dots_and_branch_boundaries() {
        let base = Url::parse("https://books.example.org/").unwrap();
        let key = |raw: &str| {
            Plan::compile(raw, base.as_str())
                .unwrap()
                .key(Some(&base))
                .unwrap()
        };
        assert_ne!(key("/rank/.{{page}}"), key("/rank/{{page}}"));
        assert_ne!(key("/rank/..{{page}}"), key("/{{page}}"));
        assert_eq!(
            key("/rank/.{{page}}"),
            key("https://BOOKS.example.org/rank/.{{page}}")
        );
        assert_eq!(key("{{baseUrl}}/rank/{{page}}"), key("/rank/{{page}}"));
        assert_ne!(key("/rank/<a,b,c,d>"), key("/rank/<a,b,c,e>"));
    }

    #[test]
    fn compile_paging_and_encoding() {
        let p = Plan::compile(
            "{{baseUrl}}/<,page/{{page}}/>?q={{key}}&sk={{(page-1)*35}}&x={{page*10-10}}",
            "https://book.test/",
        )
        .unwrap();
        assert_eq!(
            p.render("a &b", 1, encoding_rs::UTF_8).unwrap(),
            "https://book.test/?q=a%20%26b&sk=0&x=0"
        );
        assert_eq!(
            p.render("书", 3, encoding_rs::GBK).unwrap(),
            "https://book.test/page/3/?q=%CA%E9&sk=70&x=20"
        );
        for s in [
            "{{page+alert()}}",
            "{{unknown}}",
            "{{page*9999999999}}",
            "{{key",
        ] {
            assert!(Plan::compile(s, "").is_err());
        }
    }
}
