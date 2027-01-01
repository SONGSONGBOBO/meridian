//! Static URL plans. All tokens are parsed at import, including POST bodies.
//! Only page arithmetic and known literals are accepted, never JS evaluation.
use crate::{err, Result};
use encoding_rs::Encoding;
use regex::Regex;
use std::sync::LazyLock;

#[derive(Debug)]
enum Piece {
    Literal(String),
    Keyword,
    Page { before: i64, scale: i64, after: i64 },
    Choice(Vec<Plan>),
}

#[derive(Default, Debug)]
pub(super) struct Plan {
    pieces: Vec<Piece>,
    pub paged: bool,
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
