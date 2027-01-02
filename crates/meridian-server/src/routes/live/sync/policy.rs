//! A stricter boundary than host playback. Validation never resolves DNS.
//! At use time the live client's pinned public resolver and redirect policy
//! still apply to the subscription and every downloaded resource.
use super::{
    super::{
        catalog::{station_key, MAX_CHANNELS, MAX_LINES},
        network,
        playlist::{self, Entry},
    },
    Definition, Result,
};
use percent_encoding::percent_decode_str;
use std::collections::{HashMap, HashSet};
use url::{Host, Url};

pub(super) const INVALID: &str = "直播或节目单格式不受支持，请检查来源内容";
pub(super) const PRIVATE: &str = "来源含私有地址、凭据或不可分发的参数，仅可由原主机提供服务";
pub(super) const MAX_BYTES: usize = 16 * 1024 * 1024;
pub(super) const LARGE: &str = "可同步的频道或节目单内容上限为 16 MiB";

fn sensitive(text: &str) -> bool {
    let s = text.to_ascii_lowercase();
    s.contains("://")
        || s.contains("mg1.")
        || s.contains("data:")
        || s.contains("file:")
        || s.contains("javascript:")
        || s.contains("授权码")
        || s.contains("密码")
        || s.contains("令牌")
        || s.split(|c: char| !c.is_ascii_digit() && c != '.')
            .any(|p| p.contains('.') && p.trim_matches('.').parse::<std::net::Ipv4Addr>().is_ok())
        || s.split(|c: char| !c.is_ascii_hexdigit() && c != '-')
            .any(|p| p.len() == 36 && uuid::Uuid::parse_str(p).is_ok())
        || s.split(|c: char| !c.is_ascii_alphanumeric()).any(|word| {
            matches!(
                word,
                "token"
                    | "accesskey"
                    | "apikey"
                    | "authorization"
                    | "auth"
                    | "bearer"
                    | "cookie"
                    | "credentials"
                    | "key"
                    | "pass"
                    | "passwd"
                    | "password"
                    | "pwd"
                    | "secret"
                    | "session"
                    | "sessionid"
                    | "signature"
                    | "sig"
                    | "ticket"
                    | "username"
                    | "xtream"
            ) || word.len() >= 24
                || [
                    "token",
                    "accesskey",
                    "apikey",
                    "password",
                    "sessionid",
                    "bearer",
                ]
                .iter()
                .any(|prefix| word.starts_with(prefix))
                || (word.len() >= 16 && word.bytes().all(|b| b.is_ascii_hexdigit()))
        })
}

fn plain(text: &str, limit: usize, optional: bool) -> bool {
    (optional || !text.is_empty()) && text.trim() == text
        && text.chars().count() <= limit
        && !text.chars().any(|c| c.is_control() || matches!(c,
            '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}' | '\u{feff}' | '\u{200e}' | '\u{200f}' | '\u{061c}'))
        && !text.contains(['<','>','\\','|','@','='])
        && !sensitive(text)
}

pub(super) fn name(text: &str) -> bool {
    plain(text, 128, false)
        && !text.contains(['/', '?', '#', '%'])
        && !text.split_whitespace().any(|part| {
            part.parse::<std::net::IpAddr>().is_ok()
                || part.rsplit_once('.').is_some_and(|(_, suffix)| {
                    suffix.len() >= 2 && suffix.bytes().all(|c| c.is_ascii_alphabetic())
                })
        })
}

fn public_url(raw: &str, replay: bool) -> Result<Url> {
    let url = network::http(raw, false).map_err(|_| PRIVATE)?;
    if !raw.contains("://")
        || raw.contains(['@', '\\', '#', '|'])
        || raw.split(['/', '?']).any(|part| part == "..")
        || raw.to_ascii_lowercase().contains("%2e")
    {
        return Err(PRIVATE.into());
    }
    if let Some(Host::Domain(domain)) = url.host() {
        let host = domain.trim_end_matches('.');
        if host.ends_with(".home.arpa")
            || sensitive(host)
            || matches!(
                host.rsplit('.').next(),
                Some("lan" | "home" | "corp" | "localdomain" | "intranet" | "onion" | "invalid")
            )
            || host.split('.').any(str::is_empty)
        {
            return Err(PRIVATE.into());
        }
    }
    let path = percent_decode_str(url.path())
        .decode_utf8()
        .map_err(|_| PRIVATE)?;
    if path
        .chars()
        .any(|c| !c.is_alphanumeric() && !matches!(c, '/' | '-' | '_' | '.' | '~' | ':' | ' '))
        || sensitive(&path)
    {
        return Err(PRIVATE.into());
    }
    let parts: Vec<_> = path.split('/').filter(|s| !s.is_empty()).collect();
    // Xtream also exposes username/password as plain path components.
    if parts.windows(4).any(|w| {
        matches!(
            w[0].to_ascii_lowercase().as_str(),
            "live" | "movie" | "series" | "timeshift"
        )
    }) || path.to_ascii_lowercase().contains("/api/live/stream/")
    {
        return Err(PRIVATE.into());
    }
    if let Some(query) = url.query() {
        if query.is_empty() || query.len() > 1024 || query.contains([';', '+']) {
            return Err(PRIVATE.into());
        }
        let mut keys = HashSet::new();
        for (key, value) in url.query_pairs() {
            let media = matches!(key.as_ref(), "format" | "type" | "output")
                && matches!(
                    value.as_ref(),
                    "hls"
                        | "m3u8"
                        | "m3u"
                        | "m3u_plus"
                        | "ts"
                        | "xml"
                        | "xmltv"
                        | "json"
                        | "dash"
                        | "flv"
                );
            let time = replay
                && matches!(
                    key.as_ref(),
                    "start"
                        | "end"
                        | "utc"
                        | "utcend"
                        | "now"
                        | "lutc"
                        | "timestamp"
                        | "offset"
                        | "duration"
                        | "dur"
                        | "at"
                        | "s"
                        | "e"
                        | "begin"
                        | "stop"
                        | "playseek"
                        | "length"
                        | "day"
                )
                && !value.is_empty()
                && value.len() <= 64
                && value
                    .bytes()
                    .all(|b| b.is_ascii_digit() || b"-_.:TZ ".contains(&b));
            if !(media || time) || !keys.insert(key) {
                return Err(PRIVATE.into());
            }
        }
    }
    Ok(url)
}

pub(super) fn entry(e: &Entry) -> Result<Url> {
    if e.number == 0
        || e.number > 999_999
        || e.name.len() > 768
        || e.group.len() > 512
        || e.tvg_id.len() > 512
        || e.label.len() > 384
        || e.catchup.len() > 4096
        || !plain(&e.name, 256, false)
        || !plain(&e.group, 256, true)
        || !plain(&e.tvg_id, 256, true)
        || !plain(&e.label, 256, true)
    {
        return Err(INVALID.into());
    }
    let line = public_url(&e.url, false)?;
    if !e.logo.is_empty() {
        public_url(&e.logo, false)?;
    }
    if !e.catchup.is_empty() {
        // The existing codec only allows numeric calendar/time variables.
        // Resolve once offline to inspect the actual host, path and query.
        if e.catchup.contains("/../")
            || e.catchup.contains('@')
            || e.catchup.to_ascii_lowercase().contains("%2e")
        {
            return Err(PRIVATE.into());
        }
        let expanded = playlist::catchup_url(
            &e.catchup,
            &e.url,
            1_700_000_000,
            1_700_000_600,
            1_700_000_900,
        )
        .map_err(|_| PRIVATE)?;
        public_url(&expanded, true)?;
        network::related(&line, &expanded).map_err(|_| PRIVATE)?;
    }
    Ok(line)
}

impl Definition {
    pub(super) fn check(&self) -> Result<()> {
        if self.schema != 1
            || !name(&self.name)
            || self.refresh_hours > 8760
            || (self.url.is_empty() && self.refresh_hours != 0)
            || self.lines.len() > MAX_LINES
            || self.edited_stations.len() > MAX_CHANNELS * 2
        {
            return Err(INVALID.into());
        }
        if !self.url.is_empty() {
            public_url(&self.url, false)?;
        }
        match (self.kind.as_str(), self.source_type.as_str()) {
            ("guide", "guide")
                if self.lines.is_empty()
                    && self.edited_stations.is_empty()
                    && self.url.is_empty() != self.programmes.is_empty() =>
            {
                if self.programmes.len() > 200_000
                    || self.programmes.iter().any(|p| {
                        p.start < -62_135_596_800
                            || p.end > 253_402_300_799
                            || p.start >= p.end
                            || !plain(&p.tvg_id, 256, false)
                            || !plain(&p.title, 512, false)
                            || !plain(&p.description, 4096, true)
                    })
                {
                    return Err(INVALID.into());
                }
                return Ok(());
            }
            ("live", "list")
                if self.url.is_empty()
                    && !self.lines.is_empty()
                    && self.edited_stations.is_empty() => {}
            ("live", "subscription") if !self.url.is_empty() => {
                for key in &self.edited_stations {
                    let station = key
                        .strip_prefix("name/")
                        .or_else(|| key.strip_prefix("tvg/"))
                        .ok_or(INVALID)?;
                    if !plain(station, 768, false)
                        || station.contains('/')
                        || station.contains(char::is_whitespace)
                        || station.to_lowercase() != station
                    {
                        return Err(INVALID.into());
                    }
                }
            }
            _ => return Err(INVALID.into()),
        }
        if !self.programmes.is_empty() {
            return Err(INVALID.into());
        }
        let mut stations = HashMap::<String, HashSet<Url>>::new();
        for line in &self.lines {
            let normalized = entry(line)?;
            let key = station_key(line);
            if self.source_type == "subscription" && !self.edited_stations.contains(&key) {
                return Err(INVALID.into());
            }
            let urls = stations.entry(key).or_default();
            if !urls.insert(normalized) || urls.len() > 128 || stations.len() > MAX_CHANNELS {
                return Err(INVALID.into());
            }
        }
        Ok(())
    }
}
