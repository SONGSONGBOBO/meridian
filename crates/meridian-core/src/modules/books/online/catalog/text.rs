use super::CatalogMode;
use std::collections::HashSet;
use unicode_normalization::UnicodeNormalization;

const MAX_QUERY_TOKENS: usize = 24;
const BASE36: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";

fn collapse_spaces(value: &str) -> String {
    let mut out = String::new();
    let mut space = false;
    for c in value.chars() {
        if c.is_whitespace() {
            space = !out.is_empty();
        } else if !c.is_control() {
            if space {
                out.push(' ');
                space = false;
            }
            out.push(c);
        }
    }
    out
}

fn strip_wrapped_brackets(value: &str) -> &str {
    if value.chars().count() >= 3 {
        let first = value.chars().next().unwrap();
        let last = value.chars().last().unwrap();
        if matches!(first, '《' | '「') && matches!(last, '》' | '」') {
            return &value[first.len_utf8()..value.len() - last.len_utf8()];
        }
    }
    value
}

fn strip_author_prefix(value: &str) -> &str {
    let trimmed = value.trim_start();
    let Some(rest) = trimmed.strip_prefix("作者") else {
        return trimmed;
    };
    let rest = rest.trim_start();
    let Some(rest) = rest.strip_prefix(':').or_else(|| rest.strip_prefix('：')) else {
        return trimmed;
    };
    rest.trim_start()
}

fn folded(value: &str) -> String {
    value.nfkc().flat_map(char::to_lowercase).collect()
}

pub(super) fn normalize_title(value: &str) -> String {
    let folded = folded(value);
    let trimmed = folded.trim();
    collapse_spaces(strip_wrapped_brackets(trimmed))
}

pub(super) fn normalize_author(value: &str) -> String {
    let folded = folded(value);
    let trimmed = folded.trim();
    collapse_spaces(strip_author_prefix(trimmed))
}

pub(super) fn normalize_query(value: &str) -> (String, String) {
    let folded = folded(value);
    let trimmed = folded.trim();
    (
        collapse_spaces(strip_wrapped_brackets(trimmed)),
        collapse_spaces(strip_author_prefix(trimmed)),
    )
}

fn push_base36(out: &mut String, value: char) {
    let mut n = value as u32;
    let mut buf = [b'0'; 4];
    for slot in buf.iter_mut().rev() {
        *slot = BASE36[(n % 36) as usize];
        n /= 36;
    }
    for b in buf {
        out.push(b as char);
    }
}

pub(super) fn encode_terms(normalized: &str) -> String {
    let chars: Vec<char> = normalized.chars().collect();
    let mut out = String::new();
    for (index, c) in chars.iter().enumerate() {
        if index > 0 {
            out.push(' ');
        }
        out.push('u');
        push_base36(&mut out, *c);
        if index > 0 {
            out.push(' ');
            out.push('b');
            push_base36(&mut out, chars[index - 1]);
            push_base36(&mut out, *c);
        }
    }
    out
}

pub(super) fn query_tokens(normalized: &str) -> Vec<String> {
    let chars: Vec<char> = normalized.chars().collect();
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    if chars.len() == 1 {
        let mut token = String::from("u");
        push_base36(&mut token, chars[0]);
        out.push(token);
    } else {
        for pair in chars.windows(2) {
            if out.len() >= MAX_QUERY_TOKENS {
                break;
            }
            let mut token = String::from("b");
            push_base36(&mut token, pair[0]);
            push_base36(&mut token, pair[1]);
            if seen.insert(token.clone()) {
                out.push(token);
            }
        }
    }
    out
}

fn column_match(column: &str, tokens: &[String]) -> Option<String> {
    if tokens.is_empty() {
        return None;
    }
    Some(
        tokens
            .iter()
            .map(|token| format!("{column} : {token}"))
            .collect::<Vec<_>>()
            .join(" AND "),
    )
}

pub(super) fn fts_match(
    mode: CatalogMode,
    title_tokens: &[String],
    author_tokens: &[String],
) -> String {
    match mode {
        CatalogMode::Title => column_match("title_terms", title_tokens).unwrap_or_default(),
        CatalogMode::Author => column_match("author_terms", author_tokens).unwrap_or_default(),
        CatalogMode::All => match (
            column_match("title_terms", title_tokens),
            column_match("author_terms", author_tokens),
        ) {
            (Some(title), Some(author)) => format!("({title}) OR ({author})"),
            (Some(title), None) => title,
            (None, Some(author)) => author,
            (None, None) => String::new(),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_titles_authors_and_queries() {
        assert_eq!(normalize_title("《三体》"), "三体");
        assert_eq!(normalize_title("「ＤＵＮＥ」"), "dune");
        assert_eq!(normalize_title("１００％ 纯爱"), "100% 纯爱");
        assert_eq!(normalize_author("作者：刘慈欣"), "刘慈欣");
        assert_eq!(normalize_author("作者: 刘慈欣"), "刘慈欣");
        assert_eq!(normalize_author("刘慈欣"), "刘慈欣");
        assert_eq!(
            normalize_query("作者：刘慈欣"),
            ("作者:刘慈欣".into(), "刘慈欣".into())
        );
        assert_eq!(
            normalize_query("《三体》"),
            ("三体".into(), "《三体》".into())
        );
    }

    #[test]
    fn tokens_are_alphanumeric_deduped_and_bounded() {
        let repeated = "长".repeat(128);
        let tokens = query_tokens(&repeated);
        assert_eq!(tokens.len(), 1);
        let mixed: String = (0..128)
            .map(|index| char::from_u32(0x4e00 + index).unwrap())
            .collect();
        let mixed_tokens = query_tokens(&mixed);
        assert_eq!(mixed_tokens.len(), MAX_QUERY_TOKENS);
        assert!(mixed_tokens
            .iter()
            .all(|token| token.bytes().all(|byte| byte.is_ascii_alphanumeric())));
        let punctuation = query_tokens("%");
        assert_eq!(punctuation.len(), 1);
        assert!(punctuation[0]
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric()));
        let terms = encode_terms("三体");
        assert!(terms.contains("u0fex"));
        assert!(terms.contains("b0fex0fo3"));
    }

    #[test]
    fn builds_bounded_column_fts_queries() {
        let title = query_tokens("三体");
        let author = query_tokens("刘慈欣");
        assert_eq!(
            fts_match(CatalogMode::Title, &title, &author),
            title
                .iter()
                .map(|token| format!("title_terms : {token}"))
                .collect::<Vec<_>>()
                .join(" AND ")
        );
        let all = fts_match(CatalogMode::All, &title, &author);
        assert!(
            all.contains("title_terms") && all.contains("author_terms") && all.contains(" OR ")
        );
        assert!(fts_match(CatalogMode::Author, &title, &[]).is_empty());
    }
}
