//! The local catalogue parser is intentionally forgiving (including unknown
//! fields and skipped rows). A wire document must be safe in its entirety.
use super::{catalog, sync_public, Config, Value, MAX_BYTES};
use crate::routes::vod::media::net;
use serde_json::json;

const INVALID: &str = "只可同步不含凭据和额外字段的公开 JSON 或文本片单";

pub(super) fn read(snapshot: &str) -> Result<Value, String> {
    if snapshot.len() > MAX_BYTES {
        return Err(INVALID.into());
    }
    let raw = snapshot.trim_start_matches('\u{feff}').trim();
    if !raw.starts_with(['{', '[']) {
        // The local text parser ignores unknown directives. Check them
        // before stripping the envelope and sending only ordinary JSON rows.
        for line in raw.lines().map(str::trim) {
            if let Some(info) = line.strip_prefix("#EXTINF:") {
                let (seconds, name) = info.split_once(',').ok_or(INVALID)?;
                if seconds.trim().parse::<i32>().is_err() || !sync_public::text(name.trim(), 160) {
                    return Err(INVALID.into());
                }
            } else if line.starts_with('#') && line != "#EXTM3U"
                || line.ends_with("#genre#")
                || line.starts_with('<')
            {
                return Err(INVALID.into());
            }
        }
        let rows = catalog::text_rows(raw).map_err(|_| INVALID)?;
        return Ok(Value::Array(rows));
    }
    let value: Value = serde_json::from_str(raw).map_err(|_| INVALID)?;
    match value {
        Value::Array(_) => Ok(value),
        Value::Object(mut map) if map.contains_key("list") || map.contains_key("items") => {
            if map.len() != 1 {
                return Err(INVALID.into());
            }
            map.remove("list")
                .or_else(|| map.remove("items"))
                .ok_or_else(|| INVALID.into())
        }
        Value::Object(_) => Ok(Value::Array(vec![value])),
        _ => Err(INVALID.into()),
    }
}

fn url(raw: &str) -> bool {
    sync_public::address(raw) && net::media_url(raw).is_ok()
}

fn groups(raw: &str) -> bool {
    raw.split("$$$").all(|group| {
        group.split('#').all(|entry| {
            let (label, link) = entry.split_once('$').unwrap_or(("", entry));
            (label.is_empty() || sync_public::text(label, 120))
                && url(link)
                && catalog::route(&json!(link)).is_some()
        })
    })
}

fn integer(value: &Value, max: u64) -> bool {
    value
        .as_u64()
        .or_else(|| value.as_str()?.parse().ok())
        .is_some_and(|v| v > 0 && v <= max)
}

#[derive(Clone, Copy, PartialEq)]
enum Level {
    Film,
    Episode,
    Line,
}

fn fields(value: &Value, level: Level) -> bool {
    use Level::*;
    if let Some(link) = value.as_str() {
        return level != Film && url(link) && catalog::route(value).is_some();
    }
    let Some(map) = value.as_object() else {
        return false;
    };
    if level == Line && !map.contains_key("url") {
        return false;
    }
    map.iter().all(|(field, v)| {
        let text = |n| {
            v.as_str()
                .is_some_and(|s| s.is_empty() || sync_public::text(s, n))
        };
        match field.as_str() {
            "name" | "label" => text(if level == Line { 48 } else { 160 }),
            "url" => v.as_str().is_some_and(url) && catalog::route(value).is_some(),
            "format" => matches!(v.as_str(), Some("mp4" | "webm" | "hls" | "m3u8")),
            "title" if level != Line => text(160),
            "number" if level != Line => integer(v, catalog::MAX_EP as u64),
            "duration" if level != Line => v.as_f64().is_some_and(|s| s > 0.0 && s < 86400.0),
            "lines" if level != Line => v.as_array().is_some_and(|lines| {
                lines.len() <= catalog::MAX_LINES && lines.iter().all(|line| fields(line, Line))
            }),
            _ if level != Film => false,
            "episodes" => v.as_array().is_some_and(|episodes| {
                episodes.len() <= catalog::MAX_EP && episodes.iter().all(|ep| fields(ep, Episode))
            }),
            "id" | "vod_id" => integer(v, u64::MAX) || text(80),
            "cover" | "vod_pic" => {
                v.is_null() || v.as_str().is_some_and(|s| s.is_empty() || url(s))
            }
            "vod_play_url" => v.as_str().is_some_and(groups),
            "vod_play_from" => v
                .as_str()
                .is_some_and(|s| s.split("$$$").all(|name| sync_public::text(name, 48))),
            "total" | "vod_total" => integer(v, catalog::MAX_EP as u64),
            "year" | "vod_year" => integer(v, 9999) || text(12),
            "updatedAt" | "vod_time" => integer(v, 9_999_999_999_999),
            "category" | "type" | "type_name" | "vod_class" | "area" | "vod_area" | "language"
            | "lang" | "vod_lang" | "edition" | "version" | "vod_version" => text(64),
            "note" | "remarks" | "vod_remarks" => text(80),
            "vod_name" | "cast" | "actors" | "vod_actor" => text(160),
            "aliases" | "vod_en" | "vod_sub" => text(200),
            "summary" | "vod_content" => text(480),
            _ => false,
        }
    })
}

pub(super) fn validate(value: &Value, config: &Config) -> Result<(), String> {
    let rows = value.as_array().ok_or(INVALID)?;
    if rows.is_empty()
        || rows.len() > catalog::MAX_ROWS
        || value.to_string().len() > MAX_BYTES
        || !rows.iter().all(|row| fields(row, Level::Film))
    {
        return Err(INVALID.into());
    }
    let parsed = catalog::parse_rows(rows, false, None, None).map_err(|_| INVALID)?;
    if parsed.skipped != 0 || parsed.rows.iter().any(|r| !r.has_candidate(config)) {
        return Err(INVALID.into());
    }
    Ok(())
}
