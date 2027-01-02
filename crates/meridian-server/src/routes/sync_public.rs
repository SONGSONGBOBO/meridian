//! Wire policy shared by music and VOD. Business APIs accept private sources
//! too, so their ordinary URL checks alone are insufficient for distribution.
use percent_encoding::percent_decode_str;
use url::Url;

fn sensitive(raw: &str) -> bool {
    let lower = raw.to_ascii_lowercase();
    let compact = lower.replace(['-', '_', ' '], "");
    [
        "authorization",
        "bearer",
        "cookie",
        "credential",
        "username",
        "token",
        "apikey",
        "accesskey",
        "secret",
        "password",
        "passwd",
        "session",
        "signature",
        "ticket",
        "密钥",
        "授权码",
        "密码",
        "令牌",
        "凭据",
    ]
    .iter()
    .any(|word| compact.contains(word))
        || lower.contains("mg1.")
        || raw
            .split(|c: char| !c.is_ascii_alphanumeric() && c != '-')
            .any(|s| s.len() >= 32 && uuid::Uuid::try_parse(s).is_ok())
        || lower
            .split(|c: char| !c.is_ascii_alphanumeric())
            .any(|word| {
                matches!(
                    word,
                    "auth" | "key" | "pwd" | "sig" | "sign" | "jwt" | "sid" | "sk"
                ) || word.len() >= 24
                    || word.len() >= 16 && word.bytes().all(|b| b.is_ascii_hexdigit())
            })
}

pub(super) fn text(raw: &str, limit: usize) -> bool {
    !raw.is_empty()
        && raw.trim() == raw
        && raw.chars().count() <= limit
        && raw.chars().all(|c| {
            c.is_alphanumeric()
                || " -_·—–()（）[]【】《》、，。！？：；“”‘’…「」『』&,+!.'".contains(c)
        })
        && !raw
            .split(|c: char| !c.is_ascii_alphanumeric() && !matches!(c, '-' | '.'))
            .any(|word| {
                let word = word.trim_matches('.');
                word.parse::<std::net::IpAddr>().is_ok()
                    || word.rsplit_once('.').is_some_and(|(_, tld)| {
                        tld.len() >= 2 && tld.bytes().all(|b| b.is_ascii_alphabetic())
                    })
            })
        && !sensitive(raw)
}

/// Query strings are deliberately excluded, including unknown query keys.
/// A built-in VOD collection is recognized separately by its exact pinned URL.
pub(super) fn address(raw: &str) -> bool {
    if raw.len() > 8192
        || !raw.starts_with("https://")
        || raw.contains(['\\', '@', '?', '#'])
        || raw.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return false;
    }
    let Ok(url) = Url::parse(raw) else {
        return false;
    };
    let Some(host) = url.domain() else {
        return false;
    };
    if url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || !host.contains('.')
        || host.len() > 253
        || sensitive(host)
        || matches!(
            host.rsplit('.').next(),
            Some(
                "localhost"
                    | "local"
                    | "localdomain"
                    | "internal"
                    | "lan"
                    | "home"
                    | "arpa"
                    | "corp"
                    | "intranet"
                    | "private"
                    | "test"
                    | "invalid"
                    | "onion"
            )
        )
        || host.split('.').any(|label| {
            label.is_empty()
                || label.len() > 63
                || label.starts_with('-')
                || label.ends_with('-')
                || !label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
    {
        return false;
    }
    // Inspect the original spelling too. URL parsing can silently normalize
    // away credentials in a path before a ".." or an escaped separator.
    let mut parts = raw["https://".len()..].split('/');
    if !parts.next().is_some_and(|h| {
        h.strip_suffix(":443")
            .unwrap_or(h)
            .eq_ignore_ascii_case(host)
    }) {
        return false;
    }
    let mut path = Vec::new();
    for part in parts.filter(|p| !p.is_empty()) {
        let Ok(value) = percent_decode_str(part).decode_utf8() else {
            return false;
        };
        if matches!(value.as_ref(), "." | "..")
            || sensitive(&value)
            || !value
                .chars()
                .all(|c| c.is_alphanumeric() || " -_~.()".contains(c))
        {
            return false;
        }
        path.push(value.to_ascii_lowercase());
    }
    // Xtream embeds an unlabelled username and password in the path.
    // Meridian playback handles are never a portable media address.
    !path
        .windows(4)
        .any(|parts| matches!(parts[0].as_str(), "movie" | "series" | "live" | "timeshift"))
        && !path.windows(3).any(|parts| {
            parts[0] == "api"
                && matches!(parts[1].as_str(), "vod" | "live" | "music")
                && matches!(parts[2].as_str(), "stream" | "media" | "poster")
        })
        && !matches!(
            path.last().and_then(|v| v.rsplit_once('.')).map(|v| v.1),
            Some("js" | "mjs" | "wasm" | "lua" | "jar" | "py" | "ps1" | "exe" | "dll")
        )
}
