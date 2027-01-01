//! Translate a closed set of pure string operations to native instructions.
//! We consume the entire suffix; unrecognized statements, host calls and
//! dynamically built code are never evaluated or silently stripped.
use crate::{
    err,
    rules::{regex, MAX_OUTPUT},
    Result,
};
use regex::Regex;
use std::sync::LazyLock;

pub enum Op {
    Trim,
    Replace(Regex, String, bool),
    KeepIf(Regex),
    Slice(isize, Option<isize>),
    Surround(String, String),
}

fn literal(text: &str) -> Result<String> {
    let mut value = String::new();
    let mut chars = text.chars();
    while let Some(ch) = chars.next() {
        if ch != '\\' {
            value.push(ch);
            continue;
        }
        value.push(match chars.next() {
            Some('n') => '\n',
            Some('t') => '\t',
            Some('r') => '\r',
            Some(v @ ('\\' | '"' | '\'' | '/')) => v,
            _ => return err("不支持该字符串转义"),
        });
    }
    Ok(value)
}

fn operations(mut s: &str, ops: &mut Vec<Op>) -> Result<()> {
    static REPLACE: LazyLock<Regex> = LazyLock::new(|| {
        regex(
        r#"^\.replace\(\s*/((?:[^/\\]|\\.)+)/([gims]*),\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')\s*\)"#).unwrap()
    });
    static SLICE: LazyLock<Regex> =
        LazyLock::new(|| regex(r"^\.slice\(\s*(-?\d{1,7})\s*(?:,\s*(-?\d{1,7})\s*)?\)").unwrap());
    static AFFIX: LazyLock<Regex> = LazyLock::new(|| {
        regex(r#"^(?:['"]([^'"]*)['"]\s*\+\s*)?result(?:\s*\+\s*['"]([^'"]*)['"])?$"#).unwrap()
    });
    static CHECK: LazyLock<Regex> = LazyLock::new(|| {
        regex(r#"^/((?:[^/\\]|\\.)+)/\.test\(result\)\s*\?\s*result\s*:\s*(?:''|"")$"#).unwrap()
    });
    s = s.trim().trim_end_matches(';').trim();
    if let Some(c) = AFFIX.captures(s) {
        ops.push(Op::Surround(
            literal(c.get(1).map_or("", |s| s.as_str()))?,
            literal(c.get(2).map_or("", |s| s.as_str()))?,
        ));
        return Ok(());
    }
    let check = s
        .strip_prefix("var next=")
        .and_then(|t| t.rsplit_once(';'))
        .filter(|(_, tail)| tail.trim() == "next")
        .map_or(s, |(v, _)| v.trim());
    if let Some(c) = CHECK.captures(check) {
        ops.push(Op::KeepIf(regex(&c[1].replace(r"\/", "/"))?));
        return Ok(());
    }
    s = s.strip_prefix("result").ok_or("需要动态脚本")?;
    while !s.trim().is_empty() {
        if ops.len() >= 8 {
            return err("文本操作超过 8 步");
        }
        s = s.trim_start();
        if let Some(next) = s.strip_prefix(".trim()") {
            ops.push(Op::Trim);
            s = next;
        } else if let Some(c) = SLICE.captures(s) {
            ops.push(Op::Slice(
                c[1].parse().unwrap(),
                c.get(2).map(|m| m.as_str().parse().unwrap()),
            ));
            s = &s[c[0].len()..];
        } else if let Some(c) = REPLACE.captures(s) {
            let flags = c[2].replace('g', "");
            let mut pat = c[1].replace(r"\/", "/");
            if !flags.is_empty() {
                pat = format!("(?{flags}){pat}");
            }
            let replace = literal(c.get(3).or(c.get(4)).unwrap().as_str())?;
            if replace.matches('$').count() > 8 {
                return err("替换分组引用过多");
            }
            ops.push(Op::Replace(regex(&pat)?, replace, c[2].contains('g')));
            s = &s[c[0].len()..];
        } else {
            return err("需要动态脚本");
        }
    }
    Ok(())
}

pub fn parse(input: &str) -> Result<(String, Vec<Op>)> {
    if input.len() > 4096 {
        return err("文本表达式过长");
    }
    let (prefix, body, tags) = if let Some((a, b)) = input.split_once("@js:") {
        (a, b, false)
    } else if let Some((a, b)) = input.split_once("<js>") {
        (a, b, true)
    } else {
        return err("需要脚本或浏览器");
    };
    let mut rule = prefix.trim().to_owned();
    let mut ops = vec![];
    for raw in body.split("<js>") {
        let expr = if tags {
            raw.trim().strip_suffix("</js>").ok_or("脚本标签不完整")?
        } else {
            raw
        };
        let mut expr = expr.trim();
        if rule.is_empty() {
            expr = expr.strip_prefix("baseUrl").ok_or("需要动态脚本")?;
            rule = "{{baseUrl}}".into();
            operations(&format!("result{expr}"), &mut ops)?;
        } else {
            operations(expr, &mut ops)?;
        }
        if ops.len() > 8 {
            return err("文本操作超过 8 步");
        }
    }
    Ok((rule, ops))
}

pub fn replace(
    value: &str,
    re: &Regex,
    replacement: &str,
    extract: bool,
    all: bool,
) -> Result<String> {
    let mut next = String::new();
    let mut pos = 0;
    for (i, cap) in re.captures_iter(value).enumerate() {
        if i >= 20_000 {
            return err("单页正则替换次数过多");
        }
        let hit = cap.get(0).unwrap();
        if !extract {
            next.push_str(&value[pos..hit.start()]);
        }
        cap.expand(replacement, &mut next);
        if next.len() > MAX_OUTPUT {
            return err("正则替换结果过长");
        }
        pos = hit.end();
        if !all || extract {
            break;
        }
    }
    if !extract {
        next.push_str(&value[pos..]);
    }
    if next.len() > MAX_OUTPUT {
        return err("正则结果过长");
    }
    Ok(next)
}

pub fn run(mut value: String, ops: &[Op]) -> Result<String> {
    for op in ops {
        value = match op {
            Op::Trim => value.trim().into(),
            Op::Replace(re, s, all) => replace(&value, re, s, false, *all)?,
            Op::KeepIf(re) => {
                if re.is_match(&value) {
                    value
                } else {
                    String::new()
                }
            }
            Op::Surround(prefix, suffix) => format!("{prefix}{value}{suffix}"),
            Op::Slice(from, to) => {
                let chars: Vec<_> = value.encode_utf16().collect();
                let at = |i: isize| {
                    if i < 0 {
                        chars.len().saturating_add_signed(i)
                    } else {
                        (i as usize).min(chars.len())
                    }
                };
                let begin = at(*from);
                let end = to.map(at).unwrap_or(chars.len()).max(begin);
                String::from_utf16_lossy(&chars[begin..end])
            }
        };
        if value.len() > MAX_OUTPUT {
            return err("文本转换结果过长");
        }
    }
    Ok(value)
}
