//! MacCMS XML is converted to the same records as the JSON endpoint.
//! No DTD, processing instruction, external entity or nested markup.
use super::{
    bad,
    catalog::{self, List, MAX_ROWS},
    Result,
};
use quick_xml::{escape::resolve_xml_entity, events::Event, Reader};
use serde_json::{Map, Value};

fn field(tag: &[u8]) -> Option<&'static str> {
    Some(match tag {
        b"id" => "vod_id",
        b"name" => "vod_name",
        b"type" => "type_name",
        b"pic" => "vod_pic",
        b"lang" => "vod_lang",
        b"area" => "vod_area",
        b"year" => "vod_year",
        b"last" => "vod_time",
        b"actor" => "vod_actor",
        b"des" => "vod_content",
        b"note" => "vod_remarks",
        b"total" => "vod_total",
        b"version" => "vod_version",
        b"dd" => "dd",
        _ => return None,
    })
}
pub fn parse(text: &str, cms: bool) -> Result<List> {
    let invalid = || bad("无法读取 CMS XML，请检查列表结构、编码和实体");
    let mut r = Reader::from_str(text);
    r.config_mut().expand_empty_elements = true;
    let mut list = Vec::new();
    let mut depth = 0;
    let mut roots = 0;
    let mut pages = None;
    let mut total = None;
    let mut in_list = None;
    let mut video = None;
    let mut row = Map::new();
    let mut data = String::new();
    let mut attr = String::new();
    let mut current = None;
    let mut groups = vec![];
    let mut labels = vec![];
    let mut seen = false;
    let mut events = 0;
    loop {
        events += 1;
        if events > 500000 {
            return Err(invalid());
        }
        match r.read_event().map_err(|_| invalid())? {
            Event::Start(tag) => {
                depth += 1;
                if depth > 12 || tag.name().as_ref().len() > 120 || current.is_some() {
                    return Err(invalid());
                }
                if depth == 1 {
                    roots += 1;
                    if roots > 1 || !matches!(tag.name().as_ref(), b"rss" | b"list" | b"xml") {
                        return Err(invalid());
                    }
                }
                let key = tag.name();
                if key.as_ref() == b"list" {
                    if seen {
                        return Err(invalid());
                    }
                    seen = true;
                    in_list = Some(depth);
                } else if key.as_ref() == b"video" && in_list == Some(depth - 1) {
                    if video.is_some() {
                        return Err(invalid());
                    }
                    video = Some(depth);
                } else if let Some(n) = video {
                    if depth == n + 1 || key.as_ref() == b"dd" && depth == n + 2 {
                        current = field(key.as_ref());
                        data.clear();
                        attr.clear();
                    }
                }
                for a in tag.attributes() {
                    let a = a.map_err(|_| invalid())?;
                    let val = a
                        .decode_and_unescape_value_with(r.decoder(), resolve_xml_entity)
                        .map_err(|_| invalid())?;
                    match (key.as_ref(), a.key.as_ref()) {
                        (b"list", b"pagecount") => {
                            pages = val.parse::<u32>().ok().map(|n| n.min(10000))
                        }
                        (b"list", b"recordcount") => total = val.parse().ok(),
                        (b"dd", b"flag") => attr = catalog::clean(&val, 48),
                        _ => {}
                    }
                }
            }
            Event::Text(s) => {
                if current.is_some() {
                    data.push_str(&s.decode().map_err(|_| invalid())?)
                } else if depth == 0 && !s.as_ref().iter().all(u8::is_ascii_whitespace) {
                    return Err(invalid());
                }
            }
            Event::CData(s) => {
                if current.is_some() {
                    data.push_str(&s.decode().map_err(|_| invalid())?)
                }
            }
            Event::GeneralRef(s) => {
                if let Some(c) = s.resolve_char_ref().map_err(|_| invalid())? {
                    if current.is_some() {
                        data.push(c)
                    }
                } else {
                    let e = s.decode().map_err(|_| invalid())?;
                    let value = resolve_xml_entity(&e).ok_or_else(invalid)?;
                    if current.is_some() {
                        data.push_str(value)
                    }
                }
            }
            Event::End(_) => {
                if depth == 0 {
                    return Err(invalid());
                }
                if let Some(k) = current.take() {
                    if k == "dd" {
                        if groups.len() >= catalog::MAX_LINES {
                            return Err(invalid());
                        }
                        groups.push(data.trim().to_string());
                        labels.push(attr.replace('$', ""))
                    } else {
                        row.insert(k.into(), Value::String(data.trim().to_owned()));
                    }
                }
                if video == Some(depth) {
                    if !groups.is_empty() {
                        row.insert("vod_play_url".into(), Value::String(groups.join("$$$")));
                        row.insert("vod_play_from".into(), Value::String(labels.join("$$$")));
                    }
                    groups.clear();
                    labels.clear();
                    list.push(Value::Object(std::mem::take(&mut row)));
                    if list.len() > MAX_ROWS {
                        return Err(invalid());
                    }
                    video = None;
                }
                if in_list == Some(depth) {
                    in_list = None
                }
                depth -= 1;
            }
            Event::Comment(_) => {}
            Event::Decl(_) if roots == 0 => {}
            Event::Eof if seen && depth == 0 => break,
            _ => return Err(invalid()),
        }
    }
    catalog::parse_rows(&list, cms, pages, total)
}
