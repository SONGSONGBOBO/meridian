//! Lightweight token boundaries shared by the selector and template compilers.
//! No expression evaluation or dynamic code generation.
use crate::{err, Result};
use serde_json::Value;

pub fn split<'a>(s: &'a str, separator: &str) -> Vec<&'a str> {
    // Ignore operators inside CSS attributes, pseudo classes, quoted strings
    // and inline templates. Regex programs are split off before query parsing.
    if !s.contains(separator) {
        return vec![s];
    }
    let mut result = vec![];
    let (mut start, mut quote, mut escaped) = (0, None, false);
    let mut nesting = 0usize;
    for (i, c) in s.char_indices() {
        if i < start {
            continue;
        }
        if escaped {
            escaped = false;
            continue;
        }
        if c == '\\' {
            escaped = true;
            continue;
        }
        if let Some(q) = quote {
            if q == c {
                quote = None;
            }
            continue;
        }
        if nesting == 0 && s[i..].starts_with(separator) {
            result.push(&s[start..i]);
            start = i + separator.len();
            continue;
        }
        match c {
            '\'' | '"' if nesting > 0 => quote = Some(c),
            '(' | '[' | '{' => nesting += 1,
            ')' | ']' | '}' => nesting = nesting.saturating_sub(1),
            _ => {}
        }
    }
    result.push(&s[start..]);
    result
}

// Some exported sources use object literals with bare keys, single quotes
// and a trailing comma. Accept that syntax only for data, never functions.
pub fn object(s: &str) -> Result<Value> {
    if let Ok(Value::Object(map)) = serde_json::from_str(s) {
        return Ok(Value::Object(map));
    }
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    let mut key = false;
    while let Some(c) = chars.next() {
        match c {
            '\'' | '"' => {
                out.push('"');
                let mut closed = false;
                while let Some(t) = chars.next() {
                    if t == c {
                        closed = true;
                        break;
                    }
                    if t == '\\' {
                        let ch = chars.next().ok_or("对象中的转义不完整")?;
                        if ch != '\'' {
                            out.push('\\');
                        }
                        out.push(ch);
                    } else {
                        if t == '"' {
                            out.push('\\');
                        }
                        out.push(t);
                    }
                }
                if !closed {
                    return err("对象中的引号不完整");
                }
                out.push('"');
                key = false;
            }
            ',' => {
                while chars.peek().is_some_and(|v| v.is_whitespace()) {
                    chars.next();
                }
                if !matches!(chars.peek(), Some('}' | ']')) {
                    out.push(',');
                }
                key = true;
            }
            '{' => {
                out.push('{');
                key = true;
            }
            c if key && (c.is_ascii_alphabetic() || c == '_') => {
                out.push('"');
                out.push(c);
                while chars
                    .peek()
                    .is_some_and(|v| v.is_ascii_alphanumeric() || matches!(v, '_' | '-'))
                {
                    out.push(chars.next().unwrap());
                }
                out.push('"');
                key = false;
            }
            _ => {
                if !c.is_whitespace() {
                    key = false;
                }
                out.push(c);
            }
        }
    }
    let value: Value = serde_json::from_str(&out).map_err(|_| "需要静态 JSON 对象")?;
    if !value.is_object() {
        return err("需要静态 JSON 对象");
    }
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn split_respects_rule_scopes() {
        assert_eq!(
            split("[data-v='a@b']@href", "@"),
            vec!["[data-v='a@b']", "href"]
        );
        assert_eq!(
            split("{{@@.a@text##x##y}}##k", "##"),
            vec!["{{@@.a@text##x##y}}", "k"]
        );
        assert_eq!(
            split("a[title=\"A||B\"]||a", "||"),
            vec!["a[title=\"A||B\"]", "a"]
        );
        assert_eq!(
            object(r#"{a:'a"b', name:"it's fine",}"#).unwrap()["a"],
            "a\"b"
        );
        assert!(object("{foo:eval('1')}").is_err());
    }
}
