//! Field interpolation has access only to the current response and a few
//! named values. It cannot access network clients, the disk or other sites.
use crate::{
    err,
    rules::{Item, Rule, MAX_OUTPUT},
    Result,
};

#[derive(Default, Clone, Copy)]
pub(super) struct Context<'a> {
    // Row contexts use the selected item, never the entire response.
    pub raw: Option<&'a str>,
    pub base: &'a str,
    pub chapter: &'a str,
    pub title: &'a str,
    pub author: &'a str,
}

enum Part {
    Text(String),
    Base,
    Title,
    Chapter,
    Author,
    Field(Rule),
}
pub(super) struct Template(Vec<Part>);

#[derive(Clone, Copy)]
pub(super) enum Escape {
    None,
    Url,
    Regex,
}

impl Template {
    pub fn compile(mut input: &str) -> Result<Self> {
        let mut parts = Vec::new();
        while let Some((prefix, rest)) = input.split_once("{{") {
            if parts.len() > 24 {
                return err("模板插值过多");
            }
            let (expr, suffix) = rest.split_once("}}").ok_or("模板缺少结束标记")?;
            if !prefix.is_empty() {
                parts.push(Part::Text(prefix.into()));
            }
            parts.push(match expr.trim() {
                "baseUrl" => Part::Base,
                "book.name" => Part::Title,
                "book.author" => Part::Author,
                "chapter.title" => Part::Chapter,
                x if (x.starts_with('$') || x.starts_with('@') || x.starts_with("//"))
                    && !x.contains("{{") =>
                {
                    Part::Field(Rule::compile(x, false)?)
                }
                _ => return err("不支持该动态模板"),
            });
            input = suffix;
        }
        if !input.is_empty() {
            parts.push(Part::Text(input.into()));
        }
        Ok(Self(parts))
    }

    pub fn render(&self, item: &Item<'_>, ctx: Context<'_>, escape: Escape) -> Result<String> {
        let mut result = String::new();
        for part in &self.0 {
            let owned;
            let value = match part {
                Part::Text(s) => {
                    result.push_str(s);
                    continue;
                }
                Part::Base => ctx.base,
                Part::Title => ctx.title,
                Part::Chapter => ctx.chapter,
                Part::Author => ctx.author,
                Part::Field(rule) => {
                    owned = rule.evaluate(item, ctx)?;
                    &owned
                }
            };
            if value.is_empty() && !matches!(escape, Escape::None) {
                return Ok(String::new());
            }
            match escape {
                Escape::None => result.push_str(value),
                Escape::Url if matches!(part, Part::Base) => result.push_str(value),
                Escape::Url => result.push_str(
                    &url::form_urlencoded::byte_serialize(value.as_bytes())
                        .collect::<String>()
                        .replace('+', "%20"),
                ),
                Escape::Regex => result.push_str(&regex::escape(value)),
            }
            if result.len() > MAX_OUTPUT {
                return err("模板结果超长");
            }
        }
        Ok(result)
    }
}
