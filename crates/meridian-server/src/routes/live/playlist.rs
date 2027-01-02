//! Offline playlist and XMLTV codecs. No fetching, playback or request-header
//! handling here. The caller applies network policy to every resolved URL.

mod catchup;
mod guide;
mod json;
mod lines;
#[cfg(test)]
mod tests;

use serde::{Deserialize, Serialize};
use url::Url;

const MAX_PLAYLIST: usize = 16 * 1024 * 1024;
const MAX_ENTRIES: usize = 40_000;
const MAX_URL: usize = 8192;
const MAX_NAME: usize = 256;
const TOO_LARGE: &str = "频道列表过大或线路过多";
const INVALID_URL: &str = "频道地址无效或包含不支持的参数";

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Entry {
    pub name: String,
    pub group: String,
    pub number: u32,
    pub tvg_id: String,
    pub logo: String,
    pub url: String,
    pub label: String,
    pub catchup: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Programme {
    pub tvg_id: String,
    pub title: String,
    pub description: String,
    pub start: i64,
    pub end: i64,
}

pub(super) fn parse(text: &str, base: Option<&Url>) -> Result<Vec<Entry>, String> {
    if text.len() > MAX_PLAYLIST {
        return Err(TOO_LARGE.into());
    }
    let text = text.trim_start_matches('\u{feff}').trim();
    let mut out = Entries {
        base,
        entries: Vec::new(),
        candidates: 0,
        remaining: MAX_PLAYLIST * 2,
    };
    if text.starts_with(['[', '{']) && !lines::txt_first_line(text) {
        json::parse(text, &mut out)?;
    } else {
        lines::parse(text, &mut out)?;
    }
    if out.entries.is_empty() {
        return Err("未找到可用频道，请检查列表格式和播放地址".into());
    }
    Ok(out.entries)
}

pub(super) fn export(entries: &[Entry], format: &str) -> Result<String, String> {
    if entries.len() > MAX_ENTRIES {
        return Err(TOO_LARGE.into());
    }
    let format = format.trim().to_ascii_lowercase();
    let mut output = match format.as_str() {
        "json" => "[".to_owned(),
        "m3u" | "m3u8" => "#EXTM3U\n".to_owned(),
        "txt" => String::new(),
        _ => return Err("不支持的频道导出格式".into()),
    };
    let mut group = String::new();
    for (index, entry) in entries.iter().enumerate() {
        let entry = entry.normalized(None, index)?;
        match format.as_str() {
            "json" => {
                if index > 0 {
                    output.push(',');
                }
                output.push_str(&serde_json::to_string(&entry).map_err(|_| "无法导出频道列表")?);
            }
            "txt" => lines::write_txt(&mut output, &entry, &mut group),
            _ => lines::write_m3u(&mut output, &entry),
        }
        if output.len() >= MAX_PLAYLIST {
            return Err(TOO_LARGE.into());
        }
    }
    if format == "json" {
        output.push(']');
    }
    Ok(output)
}

pub(super) fn xmltv(bytes: &[u8]) -> Result<Vec<Programme>, String> {
    guide::parse(bytes)
}

pub(super) fn catchup_url(
    template: &str,
    original: &str,
    start: i64,
    end: i64,
    now: i64,
) -> Result<String, String> {
    catchup::expand(template, original, start, end, now)
}

/// Bound expansion as well as input size. Short relative paths or nested JSON
/// lines can each inherit several KiB of URL and channel metadata.
struct Entries<'a> {
    base: Option<&'a Url>,
    entries: Vec<Entry>,
    candidates: usize,
    remaining: usize,
}

impl Entries<'_> {
    fn add(&mut self, entry: &Entry) -> Result<(), String> {
        self.candidates += 1;
        if self.candidates > MAX_ENTRIES {
            return Err(TOO_LARGE.into());
        }
        // Mixed subscriptions sometimes contain local files or player-only
        // protocols. Drop those rows without forwarding any of their options.
        let Ok(entry) = entry.normalized(self.base, self.entries.len()) else {
            return Ok(());
        };
        self.remaining = self.remaining.checked_sub(entry.size()).ok_or(TOO_LARGE)?;
        self.entries.push(entry);
        Ok(())
    }
}

impl Entry {
    fn size(&self) -> usize {
        self.name.len()
            + self.group.len()
            + self.tvg_id.len()
            + self.logo.len()
            + self.url.len()
            + self.label.len()
            + self.catchup.len()
    }

    fn normalized(&self, base: Option<&Url>, index: usize) -> Result<Self, String> {
        let name = clean(&self.name, MAX_NAME);
        let catchup = self.catchup.trim();
        if !catchup.is_empty() && !safe_reference(catchup) {
            return Err("回看模板无效".into());
        }
        Ok(Self {
            // Never use the URL, path or query as a viewer-facing fallback.
            name: if name.is_empty() {
                format!("直播频道 {}", index + 1)
            } else {
                name
            },
            group: clean(&self.group, MAX_NAME),
            number: self.number,
            tvg_id: clean(&self.tvg_id, MAX_NAME),
            logo: resolve(&self.logo, base).unwrap_or_default(),
            url: resolve(&self.url, base).ok_or(INVALID_URL)?,
            label: clean(&self.label, MAX_NAME),
            catchup: catchup.to_owned(),
        })
    }
}

fn unsafe_char(c: char) -> bool {
    c.is_control()
        || matches!(c, '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}'
        | '\u{feff}' | '\u{200e}' | '\u{200f}' | '\u{061c}')
}

fn clean(text: &str, limit: usize) -> String {
    let text: String = text
        .trim()
        .chars()
        .take(limit)
        .map(|c| if unsafe_char(c) { ' ' } else { c })
        .collect();
    text.trim().to_owned()
}

fn safe_reference(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_URL
        && !value
            .chars()
            .any(|c| unsafe_char(c) || matches!(c, '|' | '\\' | '"' | '<' | '>'))
}

fn absolute(s: &str) -> bool {
    // Bound the prefix scan when looking for many TXT line separators.
    s.as_bytes()
        .iter()
        .take(12)
        .position(|&c| c == b':')
        .is_some_and(|p| {
            p > 0 && s[..p].bytes().all(|b| b.is_ascii_alphanumeric()) && s[p..].starts_with("://")
        })
}

fn resolve(value: &str, base: Option<&Url>) -> Option<String> {
    let value = value.trim();
    if !safe_reference(value) || value.starts_with('#') || value.chars().any(char::is_whitespace) {
        return None;
    }
    let absolute = absolute(value);
    if !absolute && value.split(['/', '?', '#']).next()?.contains(':') {
        return None;
    }
    let url = if absolute {
        Url::parse(value)
    } else {
        base?.join(value)
    }
    .ok()?;
    if !url.has_host()
        || !matches!(
            url.scheme(),
            "http" | "https" | "rtsp" | "rtsps" | "rtmp" | "rtmps" | "udp" | "rtp" | "srt"
        )
    {
        return None;
    }
    // Retain exact signed query strings and the optional UDP multicast '@'.
    let result = if absolute {
        value.to_owned()
    } else {
        url.to_string()
    };
    (result.len() <= MAX_URL).then_some(result)
}
