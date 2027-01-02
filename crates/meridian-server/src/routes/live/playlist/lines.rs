use super::{absolute, clean, Entries, Entry, MAX_NAME, MAX_URL, TOO_LARGE};
use quick_xml::escape::{escape, resolve_xml_entity, unescape_with};

const MAX_LINE: usize = 128 * 1024;
const BAD_METADATA: &str = "频道属性或引号格式错误";

// Domestic lists frequently begin with "[高清]..." or "{地区}...".
// Keep malformed JSON on the JSON error path unless this is a clear TXT row.
pub(super) fn txt_first_line(text: &str) -> bool {
    let Some((name, value)) = text.lines().next().and_then(|s| s.split_once([',', '，'])) else {
        return false;
    };
    let value = value.trim();
    !name.contains('"')
        && (absolute(value)
            || value.eq_ignore_ascii_case("#genre#")
            || value.starts_with('/')
            || value.starts_with("./")
            || value.starts_with("../"))
}

pub(super) fn parse(text: &str, out: &mut Entries<'_>) -> Result<(), String> {
    if text.lines().any(|line| line.len() > MAX_LINE) {
        return Err(TOO_LARGE.into());
    }
    if is_hls(text) {
        let base = out
            .base
            .ok_or("这是 HLS 播放清单，请直接添加原始播放地址")?;
        return out.add(&Entry {
            url: base.to_string(),
            ..Entry::default()
        });
    }

    let mut group = String::new();
    let mut default_catchup = String::new();
    let mut pending: Option<Entry> = None;
    let mut txt_meta = None;
    let mut m3u = false;
    for line in text.lines().map(str::trim).filter(|s| !s.is_empty()) {
        if line.starts_with('#') {
            if let Some(attrs) = strip_tag(line, "#EXTM3U") {
                m3u = true;
                default_catchup = metadata(attrs, "")?.catchup;
            } else if let Some(attrs) = strip_tag(line, "#EXTINF:") {
                m3u = true;
                let mut entry = metadata(attrs, &default_catchup)?;
                if entry.group.is_empty() {
                    entry.group.clone_from(&group);
                }
                pending = Some(entry);
            } else if let Some(name) = strip_tag(line, "#EXTGRP:") {
                let name = clean(name, MAX_NAME);
                if let Some(entry) = &mut pending {
                    entry.group = name;
                } else {
                    group = name;
                }
            } else if let Some(attrs) = strip_tag(line, "#MERIDIAN ") {
                txt_meta = Some(metadata(attrs, "")?);
            }
            // Ignore all other directives, especially player-specific headers.
            continue;
        }
        if let Some(mut entry) = pending.take() {
            entry.url = line.to_owned();
            out.add(&entry)?;
        } else if absolute(line)
            || line.starts_with('/')
            || line.starts_with("./")
            || line.starts_with("../")
        {
            out.add(&Entry {
                group: group.clone(),
                url: line.to_owned(),
                ..Entry::default()
            })?;
        } else if let Some((name, value)) = txt_pair(line)? {
            if value.eq_ignore_ascii_case("#genre#") {
                group = clean(&name, MAX_NAME);
                txt_meta = None;
            } else if let Some(mut entry) = txt_meta.take() {
                entry.name = name;
                entry.group.clone_from(&group);
                // Keep '$' in signed URLs. Only remove the exact visible
                // suffix that was also recorded in the metadata comment.
                entry.url = value
                    .rsplit_once('$')
                    .filter(|(_, label)| visible_label(&entry.label) && *label == entry.label)
                    .map_or(value, |(url, _)| url)
                    .to_owned();
                out.add(&entry)?;
            } else {
                let mut entry = Entry {
                    name: clean(&name, MAX_NAME),
                    group: group.clone(),
                    ..Entry::default()
                };
                txt_urls(value, &mut entry, out)?;
            }
        } else if m3u || (out.base.is_some() && line.contains(['/', '.', '?'])) {
            out.add(&Entry {
                group: group.clone(),
                url: line.to_owned(),
                ..Entry::default()
            })?;
        }
    }
    Ok(())
}

fn strip_tag<'a>(line: &'a str, tag: &str) -> Option<&'a str> {
    line.get(..tag.len())?
        .eq_ignore_ascii_case(tag)
        .then(|| &line[tag.len()..])
}

fn is_hls(text: &str) -> bool {
    let mut version = false;
    let mut timed = false;
    for line in text.lines().map(str::trim) {
        if let Some(tag) = strip_tag(line, "#EXT-X-") {
            let name = tag.split(':').next().unwrap_or_default().trim();
            match name.to_ascii_uppercase().as_str() {
                "STREAM-INF"
                | "I-FRAME-STREAM-INF"
                | "MEDIA"
                | "TARGETDURATION"
                | "MEDIA-SEQUENCE"
                | "DISCONTINUITY-SEQUENCE"
                | "ENDLIST"
                | "MAP"
                | "PART"
                | "PART-INF"
                | "PRELOAD-HINT"
                | "BYTERANGE"
                | "KEY"
                | "SERVER-CONTROL"
                | "DISCONTINUITY"
                | "SESSION-KEY"
                | "I-FRAMES-ONLY"
                | "PROGRAM-DATE-TIME"
                | "RENDITION-REPORT"
                | "SKIP"
                | "GAP" => return true,
                "VERSION" => version = true,
                _ => {}
            }
        } else if let Some((duration, name)) =
            strip_tag(line, "#EXTINF:").and_then(|s| s.split_once(','))
        {
            // Minimal media playlists may omit the target duration. A normal
            // channel EXTINF has attributes, a title or a non-positive duration.
            if duration
                .trim()
                .parse::<f64>()
                .is_ok_and(|s| s.is_finite() && s > 0.0)
            {
                if name.trim().is_empty() {
                    return true;
                }
                timed = true;
            }
        }
    }
    version && timed
}

fn metadata(mut raw: &str, default_catchup: &str) -> Result<Entry, String> {
    let mut entry = Entry::default();
    let mut mode = String::new();
    let mut shift = false;
    while !raw.is_empty() {
        raw = raw.trim_start();
        if let Some(title) = raw.strip_prefix(',') {
            if !title.trim().is_empty() {
                entry.name = title.trim().to_owned();
            }
            break;
        }
        let end = raw
            .find(|c: char| c == '=' || c == ',' || c.is_whitespace())
            .unwrap_or(raw.len());
        let key = &raw[..end];
        raw = raw[end..].trim_start();
        let Some(rest) = raw.strip_prefix('=') else {
            continue; // duration or an unknown bare flag
        };
        raw = rest.trim_start();
        let value;
        if raw.starts_with(['"', '\'']) {
            (value, raw) = quoted(raw, false)?;
        } else {
            let end = raw
                .find(|c: char| c == ',' || c.is_whitespace())
                .unwrap_or(raw.len());
            value = raw[..end].to_owned();
            raw = &raw[end..];
        }
        let value = unescape_with(&value, resolve_xml_entity)
            .map(|s| s.into_owned())
            .unwrap_or(value);
        match key.to_ascii_lowercase().as_str() {
            "tvg-name" => entry.name = value,
            "tvg-id" => entry.tvg_id = value,
            "group-title" => entry.group = value,
            "tvg-logo" => entry.logo = value,
            "tvg-chno" | "tvg-num" | "channel-number" => entry.number = value.parse().unwrap_or(0),
            "x-meridian-label" | "line-name" => entry.label = value,
            "catchup-source" if value.len() > MAX_URL => return Err(TOO_LARGE.into()),
            "catchup-source" => entry.catchup = value,
            "catchup" => mode = value.to_ascii_lowercase(),
            "timeshift" => shift = value.parse::<u32>().is_ok_and(|n| n > 0),
            _ => {}
        }
    }
    if matches!(mode.as_str(), "none" | "off" | "disabled") {
        entry.catchup.clear();
    } else if entry.catchup.is_empty() {
        entry.catchup = if mode == "shift" || shift {
            "?utc={utc}&lutc={lutc}".to_owned()
        } else {
            default_catchup.to_owned()
        };
    }
    Ok(entry)
}

// M3U sometimes uses backslash escapes. TXT uses doubled CSV quotes.
fn quoted(raw: &str, csv: bool) -> Result<(String, &str), String> {
    let mut chars = raw.char_indices().peekable();
    let (_, quote) = chars.next().ok_or(BAD_METADATA)?;
    let mut value = String::new();
    while let Some((index, ch)) = chars.next() {
        if ch == quote {
            if csv && chars.next_if(|&(_, c)| c == quote).is_some() {
                value.push(quote);
            } else {
                return Ok((value, &raw[index + 1..]));
            }
        } else if !csv && ch == '\\' {
            if let Some((_, next)) = chars.next_if(|&(_, c)| c == quote || c == '\\') {
                value.push(next);
            } else {
                value.push(ch);
            }
        } else {
            value.push(ch);
        }
    }
    Err(BAD_METADATA.into())
}

fn txt_pair(line: &str) -> Result<Option<(String, &str)>, String> {
    if line.starts_with('"') {
        let (name, rest) = quoted(line, true)?;
        let value = rest
            .trim_start()
            .strip_prefix([',', '，'])
            .ok_or(BAD_METADATA)?;
        return Ok(Some((name, value.trim())));
    }
    Ok(line
        .split_once([',', '，'])
        .map(|(name, value)| (name.trim().to_owned(), value.trim())))
}

fn txt_urls(mut raw: &str, entry: &mut Entry, out: &mut Entries<'_>) -> Result<(), String> {
    // Keep fragments such as #audio intact. Only a new address starts a line.
    while !raw.is_empty() {
        let split = raw.match_indices('#').find(|&(i, _)| {
            let next = raw[i + 1..].trim_start();
            absolute(next)
                || next.starts_with('/')
                || next.starts_with("./")
                || next.starts_with("../")
                || (out.base.is_some()
                    && next.split(['#', '$', '?']).next().is_some_and(|s| {
                        s.ends_with(".m3u8") || s.ends_with(".ts") || s.ends_with(".mpd")
                    }))
        });
        let (part, rest) = match split {
            Some((i, _)) => (&raw[..i], &raw[i + 1..]),
            None => (raw, ""),
        };
        raw = rest.trim();
        let (url, label) = part
            .rsplit_once('$')
            .filter(|(_, s)| !s.contains(['/', '?', '&', '=', '#']))
            .unwrap_or((part, ""));
        if !url.trim().is_empty() {
            entry.url = url.trim().to_owned();
            entry.label = clean(label, MAX_NAME);
            out.add(entry)?;
        }
    }
    Ok(())
}

fn attribute(out: &mut String, key: &str, value: &str) {
    if !value.is_empty() {
        out.push(' ');
        out.push_str(key);
        out.push_str("=\"");
        // Keep plain query separators for players without XML unescaping.
        // A trailing backslash must not escape the attribute terminator.
        if matches!(key, "tvg-logo" | "catchup-source") && !value.contains(';') {
            out.push_str(value);
        } else {
            out.push_str(&escape(value).replace('\\', "&#92;"));
        }
        out.push('"');
    }
}

fn write_metadata(out: &mut String, entry: &Entry) {
    attribute(out, "tvg-id", &entry.tvg_id);
    attribute(out, "tvg-logo", &entry.logo);
    if entry.number != 0 {
        attribute(out, "tvg-chno", &entry.number.to_string());
    }
    attribute(out, "x-meridian-label", &entry.label);
    if !entry.catchup.is_empty() {
        let mode = if entry.catchup.starts_with(['?', '&']) {
            "append"
        } else {
            "default"
        };
        attribute(out, "catchup", mode);
        attribute(out, "catchup-source", &entry.catchup);
    }
}

pub(super) fn write_m3u(out: &mut String, entry: &Entry) {
    out.push_str("#EXTINF:-1");
    attribute(out, "tvg-name", &entry.name);
    attribute(out, "group-title", &entry.group);
    write_metadata(out, entry);
    out.push(',');
    out.push_str(&entry.name);
    out.push('\n');
    out.push_str(&entry.url);
    out.push('\n');
}

fn write_name(out: &mut String, name: &str) {
    if name.contains([',', '，', '"'])
        || name.starts_with(['#', '/', '[', '{'])
        || absolute(name)
        || name.starts_with("./")
        || name.starts_with("../")
    {
        out.push('"');
        out.push_str(&name.replace('"', "\"\""));
        out.push('"');
    } else {
        out.push_str(name);
    }
    out.push(',');
}

fn visible_label(label: &str) -> bool {
    !label.is_empty() && !label.contains(['#', '$', '/', '?', '&', '='])
}

pub(super) fn write_txt(out: &mut String, entry: &Entry, group: &mut String) {
    if *group != entry.group {
        group.clone_from(&entry.group);
        write_name(out, group);
        out.push_str("#genre#\n");
    }
    // TXT has no standard fields for EPG or replay. A comment keeps the next
    // URL literal and carries any extra fields, without changing the URL for
    // other players. Ordinary lists stay in the conventional name,url$label form.
    let extended = entry.number != 0
        || !entry.tvg_id.is_empty()
        || !entry.logo.is_empty()
        || !entry.catchup.is_empty()
        || entry.url.contains(['$', '#'])
        || (!entry.label.is_empty() && !visible_label(&entry.label));
    if extended {
        out.push_str("#MERIDIAN");
        write_metadata(out, entry);
        out.push_str(" literal=\"1\"\n");
    }
    write_name(out, &entry.name);
    out.push_str(&entry.url);
    if visible_label(&entry.label) {
        out.push('$');
        out.push_str(&entry.label);
    }
    out.push('\n');
}
