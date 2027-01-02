use super::{absolute, clean, Entries, Entry, MAX_NAME, MAX_URL, TOO_LARGE};
use serde_json::{Map, Value};

type Object = Map<String, Value>;
const GROUP: &[&str] = &[
    "group",
    "groupTitle",
    "group-title",
    "groupName",
    "group_name",
    "category",
    "category_name",
];
const COLLECTION: &[&str] = &[
    "channels", "groups", "list", "items", "data", "entries", "lives", "children",
];
const LINES: &[&str] = &["lines", "urls", "streams", "sources"];
const URL: &[&str] = &[
    "url",
    "playUrl",
    "play_url",
    "streamUrl",
    "stream_url",
    "link",
    "src",
    "directUrl",
    "direct_source",
    "stream",
];

pub(super) fn parse(text: &str, out: &mut Entries<'_>) -> Result<(), String> {
    // serde_json::Value can require many times the wire size for a dense
    // array. Limit nesting and structural tokens before allocating the tree
    // or recursing into any part of it, including unrecognised metadata.
    let mut quoted = false;
    let mut escaped = false;
    let mut tokens = 0;
    let mut depth = 0_usize;
    for b in text.bytes() {
        if escaped {
            escaped = false;
        } else if quoted && b == b'\\' {
            escaped = true;
        } else if b == b'"' {
            quoted = !quoted;
        } else if !quoted {
            match b {
                b'[' | b'{' => {
                    depth += 1;
                    if depth > 16 {
                        return Err("频道 JSON 嵌套过深".into());
                    }
                    tokens += 1;
                }
                b']' | b'}' => depth = depth.saturating_sub(1),
                b',' => tokens += 1,
                _ => {}
            }
            if tokens > 500_000 {
                return Err(TOO_LARGE.into());
            }
        }
    }
    let value: Value = serde_json::from_str(text).map_err(|_| "频道 JSON 格式错误")?;
    walk(&value, &Entry::default(), false, out)
}

fn get<'a>(obj: &'a Object, keys: &[&str]) -> Option<&'a Value> {
    keys.iter()
        .find_map(|key| obj.get(*key).filter(|v| !v.is_null()))
}

fn text(obj: &Object, keys: &[&str]) -> Option<String> {
    match get(obj, keys)? {
        Value::String(s) => Some(clean(s, MAX_NAME)),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

fn address(obj: &Object, keys: &[&str]) -> Result<Option<String>, String> {
    let Some(s) = get(obj, keys).and_then(Value::as_str) else {
        return Ok(None);
    };
    if s.len() > MAX_URL {
        return Err(TOO_LARGE.into());
    }
    Ok(Some(s.to_owned()))
}

fn metadata(obj: &Object, mut entry: Entry, line: bool) -> Result<Entry, String> {
    let name = text(
        obj,
        &[
            "name",
            "title",
            "channelName",
            "channel_name",
            "tvg-name",
            "tvg_name",
            "channel",
        ],
    );
    if line {
        if let Some(label) = name {
            entry.label = label;
        }
    } else if let Some(name) = name {
        entry.name = name;
    }
    if let Some(group) = text(obj, GROUP) {
        entry.group = group;
    }
    if let Some(number) = text(
        obj,
        &["number", "num", "tvgChno", "tvg-chno", "channelNumber"],
    ) {
        entry.number = number.parse().unwrap_or(0);
    }
    if let Some(id) = text(
        obj,
        &["tvgId", "tvg_id", "tvg-id", "epgId", "epg_channel_id"],
    ) {
        entry.tvg_id = id;
    }
    if let Some(label) = text(obj, &["label", "lineName", "quality"]) {
        entry.label = label;
    }
    if let Some(logo) = address(
        obj,
        &[
            "logoUrl",
            "logo",
            "tvgLogo",
            "tvg-logo",
            "stream_icon",
            "icon",
        ],
    )? {
        entry.logo = logo;
    }
    if let Some(template) = address(obj, &["catchupSource", "catchup-source", "catchup"])? {
        entry.catchup = template;
    }
    Ok(entry)
}

fn walk(value: &Value, parent: &Entry, line: bool, out: &mut Entries<'_>) -> Result<(), String> {
    match value {
        Value::Array(values) => {
            for child in values {
                walk(child, parent, line, out)?;
            }
        }
        Value::String(url) if !url.trim().is_empty() => {
            out.add(&Entry {
                url: url.clone(),
                ..parent.clone()
            })?;
        }
        Value::Object(obj) => {
            let entry = metadata(obj, parent.clone(), line)?;
            if let Some(channels) = get(obj, COLLECTION).filter(|v| v.is_object() || v.is_array()) {
                let group = if get(obj, GROUP).is_some() || entry.name.is_empty() {
                    entry.group
                } else {
                    entry.name
                };
                walk(
                    channels,
                    &Entry {
                        group,
                        ..Entry::default()
                    },
                    false,
                    out,
                )?;
            } else if let Some(lines) = get(obj, LINES) {
                walk(lines, &entry, true, out)?;
            } else if let Some(url) = get(obj, URL) {
                walk(url, &entry, true, out)?;
            } else if obj
                .values()
                .all(|child| child.is_array() || child.as_str().is_some_and(absolute))
            {
                // Keyed maps are homogeneous lists, not arbitrary metadata.
                for (key, child) in obj {
                    if matches!(
                        key.to_ascii_lowercase().as_str(),
                        "headers"
                            | "header"
                            | "referer"
                            | "cookie"
                            | "user-agent"
                            | "authorization"
                            | "logo"
                            | "logourl"
                            | "catchup"
                    ) {
                        continue;
                    }
                    let key = clean(key, MAX_NAME);
                    if line {
                        walk(
                            child,
                            &Entry {
                                label: key,
                                ..entry.clone()
                            },
                            true,
                            out,
                        )?;
                    } else if child.is_array() {
                        walk(
                            child,
                            &Entry {
                                group: key,
                                ..Entry::default()
                            },
                            false,
                            out,
                        )?;
                    } else {
                        walk(
                            child,
                            &Entry {
                                name: key,
                                ..entry.clone()
                            },
                            true,
                            out,
                        )?;
                    }
                }
            }
        }
        _ => {}
    }
    Ok(())
}
