use super::{clean, Programme, MAX_NAME};
use chrono::NaiveDateTime;
use flate2::read::MultiGzDecoder;
use quick_xml::{escape::resolve_xml_entity, events::Event, Reader};
use std::{borrow::Cow, io::Read};

const MAX_BYTES: usize = 64 * 1024 * 1024;
const MAX_PROGRAMMES: usize = 200_000;
const MAX_TITLE: usize = 512;
const MAX_DESCRIPTION: usize = 4096;
const BAD_XML: &str = "XMLTV 节目单格式错误";
const TOO_LARGE: &str = "XMLTV 节目单过大或结构过于复杂";
const UTF8: &str = "XMLTV 节目单需要使用 UTF-8 编码";

fn decompress(bytes: &[u8], limit: usize) -> Result<Cow<'_, [u8]>, String> {
    if bytes.len() > limit {
        return Err(TOO_LARGE.into());
    }
    if !bytes.starts_with(&[0x1f, 0x8b]) {
        return Ok(Cow::Borrowed(bytes));
    }
    let mut data = Vec::new();
    MultiGzDecoder::new(bytes)
        .take(limit as u64 + 1)
        .read_to_end(&mut data)
        .map_err(|_| "无法解压 XMLTV 节目单")?;
    if data.len() > limit {
        return Err(TOO_LARGE.into());
    }
    Ok(Cow::Owned(data))
}

// XMLTV uses UTC when no offset is specified. Never guess from the host zone.
fn timestamp(raw: &str) -> Option<i64> {
    let raw = raw.trim();
    let digits = raw.bytes().take_while(u8::is_ascii_digit).count();
    let (date, zone) = raw.split_at(digits);
    let format = match digits {
        12 => "%Y%m%d%H%M",
        14 => "%Y%m%d%H%M%S",
        _ => return None,
    };
    let date = NaiveDateTime::parse_from_str(date, format).ok()?.and_utc();
    let zone = zone.trim();
    if matches!(zone, "" | "Z" | "UTC" | "GMT") {
        return Some(date.timestamp());
    }
    let sign = match zone.as_bytes().first()? {
        b'+' => 1,
        b'-' => -1,
        _ => return None,
    };
    if !zone.is_ascii() || !(zone.len() == 5 || (zone.len() == 6 && zone.as_bytes()[3] == b':')) {
        return None;
    }
    let hour = &zone[1..3];
    let minute = &zone[zone.len() - 2..];
    if !hour
        .bytes()
        .chain(minute.bytes())
        .all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let hour: i64 = hour.parse().ok()?;
    let minute: i64 = minute.parse().ok()?;
    if hour >= 24 || minute >= 60 {
        return None;
    }
    Some(date.timestamp() - sign * (hour * 3600 + minute * 60))
}

#[derive(Clone, Copy)]
enum Field {
    Title,
    Description,
}

fn append(current: &mut Option<Programme>, field: Option<Field>, text: &str) {
    let Some(programme) = current else { return };
    let (dest, limit) = match field {
        Some(Field::Title) => (&mut programme.title, MAX_TITLE),
        Some(Field::Description) => (&mut programme.description, MAX_DESCRIPTION),
        None => return,
    };
    // Bound accumulation across adjacent text, CDATA and entity events.
    let remaining = limit * 4 - dest.len();
    dest.push_str(&text[..text.floor_char_boundary(remaining)]);
}

pub(super) fn parse(bytes: &[u8]) -> Result<Vec<Programme>, String> {
    let bytes = decompress(bytes, MAX_BYTES)?;
    let xml = std::str::from_utf8(&bytes)
        .map_err(|_| UTF8)?
        .trim_start_matches('\u{feff}');
    if xml
        .bytes()
        .any(|b| b < b' ' && !matches!(b, b'\r' | b'\n' | b'\t'))
    {
        return Err(BAD_XML.into());
    }
    let mut reader = Reader::from_str(xml);
    reader.config_mut().expand_empty_elements = true;
    reader.config_mut().check_comments = true;
    let mut programmes = Vec::new();
    let mut depth = 0;
    let mut seen_root = false;
    let mut seen_decl = false;
    let mut count = 0;
    let mut current: Option<Programme> = None;
    let mut field = None;

    loop {
        match reader.read_event().map_err(|_| BAD_XML)? {
            Event::Decl(decl) if !seen_root && !seen_decl => {
                seen_decl = true;
                if decl.len() > 1024 {
                    return Err(TOO_LARGE.into());
                }
                decl.version().map_err(|_| BAD_XML)?;
                if let Some(encoding) = decl.encoding() {
                    let encoding = encoding.map_err(|_| BAD_XML)?;
                    if !encoding.eq_ignore_ascii_case(b"UTF-8")
                        && !encoding.eq_ignore_ascii_case(b"UTF8")
                    {
                        return Err(UTF8.into());
                    }
                }
            }
            Event::DocType(_) | Event::PI(_) => {
                return Err("XMLTV 不允许 DTD、外部实体或处理指令".into())
            }
            Event::Start(tag) => {
                depth += 1;
                if depth > 32 || tag.len() > 64 * 1024 {
                    return Err(TOO_LARGE.into());
                }
                let name = tag.name();
                if depth == 1 {
                    if seen_root || name.as_ref() != b"tv" {
                        return Err(BAD_XML.into());
                    }
                    seen_root = true;
                }
                let is_programme = depth == 2 && name.as_ref() == b"programme";
                let (mut channel, mut start, mut stop) = (String::new(), None, None);
                for (index, attr) in tag.attributes().enumerate() {
                    if index >= 64 {
                        return Err(TOO_LARGE.into());
                    }
                    let attr = attr.map_err(|_| BAD_XML)?;
                    let value = attr
                        .decode_and_unescape_value_with(reader.decoder(), resolve_xml_entity)
                        .map_err(|_| BAD_XML)?;
                    if is_programme {
                        match attr.key.as_ref() {
                            b"channel" => channel = clean(&value, MAX_NAME),
                            b"start" => start = timestamp(&value),
                            b"stop" => stop = timestamp(&value),
                            _ => {}
                        }
                    }
                }
                if is_programme {
                    count += 1;
                    if count > MAX_PROGRAMMES {
                        return Err(TOO_LARGE.into());
                    }
                    current = match (start, stop) {
                        (Some(start), Some(end)) if end > start && !channel.is_empty() => {
                            Some(Programme {
                                tvg_id: channel,
                                start,
                                end,
                                ..Programme::default()
                            })
                        }
                        _ => None,
                    };
                } else if depth == 3 {
                    if let Some(p) = &current {
                        field = match name.as_ref() {
                            b"title" if p.title.is_empty() => Some(Field::Title),
                            b"desc" if p.description.is_empty() => Some(Field::Description),
                            _ => None,
                        };
                    }
                }
            }
            Event::End(_) => {
                if depth == 0 {
                    return Err(BAD_XML.into());
                }
                if depth == 3 {
                    if let Some(p) = &mut current {
                        match field.take() {
                            Some(Field::Title) => p.title = clean(&p.title, MAX_TITLE),
                            Some(Field::Description) => {
                                p.description = clean(&p.description, MAX_DESCRIPTION)
                            }
                            None => {}
                        }
                    }
                } else if depth == 2 {
                    if let Some(p) = current.take() {
                        if !p.title.is_empty() {
                            programmes.push(p);
                        }
                    }
                }
                depth -= 1;
            }
            Event::Text(s) => {
                let text = s.decode().map_err(|_| UTF8)?;
                if depth == 0 && !text.trim().is_empty() {
                    return Err(BAD_XML.into());
                }
                append(&mut current, field, &text);
            }
            Event::CData(s) if depth > 0 => {
                append(&mut current, field, &s.decode().map_err(|_| UTF8)?)
            }
            Event::GeneralRef(r) if depth > 0 => {
                if let Some(ch) = r.resolve_char_ref().map_err(|_| BAD_XML)? {
                    append(&mut current, field, ch.encode_utf8(&mut [0; 4]));
                } else {
                    let entity = r.decode().map_err(|_| BAD_XML)?;
                    let text = resolve_xml_entity(&entity).ok_or(BAD_XML)?;
                    append(&mut current, field, text);
                }
            }
            Event::Comment(_) => {}
            Event::Eof if depth == 0 && seen_root => break,
            _ => return Err(BAD_XML.into()),
        }
    }
    Ok(programmes)
}

#[cfg(test)]
mod tests {
    use super::super::xmltv;
    use super::{decompress, MAX_DESCRIPTION, MAX_TITLE, TOO_LARGE};
    use flate2::{write::GzEncoder, Compression};
    use std::io::Write;

    fn gzip(data: &[u8]) -> Vec<u8> {
        let mut gz = GzEncoder::new(Vec::new(), Compression::default());
        gz.write_all(data).unwrap();
        gz.finish().unwrap()
    }

    #[test]
    fn utf8_gzip_cdata_text_and_numeric_entities_are_concatenated() {
        let raw = "\u{feff}<?xml version=\"1.0\" encoding=\"UTF-8\"?>\
            <tv><channel id=\"A&amp;B\"><display-name>频道</display-name></channel>\
            <programme channel=\"A&amp;B\" start=\"20240101080000 +0800\" stop=\"20240101093000 +08:00\">\
            <title lang=\"zh\">早间 &amp; &#x65B0;&#38395;<![CDATA[ <HD>]]></title>\
            <title lang=\"en\">Morning news</title>\
            <desc><![CDATA[一 & 二]]> &lt;三&gt; <b>摘要</b> &quot;四&quot;</desc>\
            <credits><title>未使用</title></credits></programme></tv>";
        for data in [raw.as_bytes().to_vec(), gzip(raw.as_bytes())] {
            let entries = xmltv(&data).unwrap();
            assert_eq!(entries.len(), 1);
            let p = &entries[0];
            assert_eq!(p.tvg_id, "A&B");
            assert_eq!(p.title, "早间 & 新闻 <HD>");
            assert_eq!(p.description, "一 & 二 <三> 摘要 \"四\"");
            assert_eq!((p.start, p.end), (1_704_067_200, 1_704_072_600));
        }
    }

    #[test]
    fn skips_missing_ids_titles_and_bad_ranges_without_losing_subsequent_programmes() {
        let raw = r#"<tv>
            <programme start="202401010000" stop="202401010030"><title>No ID</title></programme>
            <programme channel="A" start="202401010000" stop="202401010030"/>
            <programme channel="A" start="202401010000"><title>No end</title></programme>
            <programme channel="A" start="202401010000" stop="202401010000"><title>Zero</title></programme>
            <programme channel="A" start="202401010100" stop="202401010000"><title>Backwards</title></programme>
            <programme channel="A" start="202402300000" stop="202403010000"><title>Invalid day</title></programme>
            <programme channel="A" start="202401010000 +2561" stop="202401011000"><title>Bad offset</title></programme>
            <programme channel="A" start="20231231183000-0530" stop="202401010030Z"><title>跨年</title></programme>
            <programme channel="B" start="20240101000000" stop="20240101010000 UTC"><title>默认时区</title></programme>
        </tv>"#;
        let entries = xmltv(raw.as_bytes()).unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].title, "跨年");
        assert_eq!(entries[0].start, 1_704_067_200);
        assert_eq!(entries[0].end - entries[0].start, 1800);
        assert_eq!(entries[1].start, entries[0].start);
        assert!(entries[1].description.is_empty());
    }

    #[test]
    fn rejects_dtd_unknown_entities_broken_structure_and_invalid_encodings() {
        for sample in [
            r#"<!DOCTYPE tv [<!ENTITY x SYSTEM "file:///PRIVATE">]><tv>&x;</tv>"#,
            r#"<!DOCTYPE tv [<!ENTITY a "abc"><!ENTITY b "&a;&a;">]><tv>&b;</tv>"#,
            r#"<?xml-stylesheet href="https://example.org/PRIVATE"?><tv/>"#,
            r#"<tv><channel id="&unknown;"/></tv>"#,
            "<tv>&unknown;</tv>",
            "<tv>&#x110000;</tv>",
            "<tv><programme></tv>",
            "<tv><programme>",
            "<tv/><tv/>",
            "<html/>",
            "<tv/>trailing",
            "<?xml version=\"1.0\" encoding=\"GBK\"?><tv/>",
            "<tv>\0</tv>",
            "",
        ] {
            let err = xmltv(sample.as_bytes()).unwrap_err();
            assert!(!err.contains("PRIVATE") && !err.contains("example.org"));
        }
        assert!(xmltv(b"<tv>\xff</tv>").is_err());
        assert!(xmltv(&[0x1f, 0x8b, 0x08, 0x00]).is_err());
    }

    #[test]
    fn limits_inflated_bytes_depth_attributes_and_multibyte_text() {
        let bytes = gzip(&vec![b'a'; 8192]);
        assert_eq!(decompress(&bytes, 1024).unwrap_err(), TOO_LARGE);
        let mut concatenated = gzip(b"<tv>");
        concatenated.extend(gzip(b"</tv>"));
        assert!(xmltv(&concatenated).unwrap().is_empty());
        concatenated.pop();
        assert!(xmltv(&concatenated).is_err());
        let deep = format!("<tv>{}{}</tv>", "<x>".repeat(35), "</x>".repeat(35));
        assert_eq!(xmltv(deep.as_bytes()).unwrap_err(), TOO_LARGE);
        let attrs: String = (0..70).map(|i| format!(" k{i}=\"v\"")).collect();
        assert_eq!(
            xmltv(format!("<tv{attrs}/>").as_bytes()).unwrap_err(),
            TOO_LARGE
        );
        let long = "甲📺".repeat(MAX_DESCRIPTION);
        let raw = format!(
            "<tv><programme channel=\"A\" start=\"202401010000\" stop=\"202401010100\">\
                          <title>{long}</title><desc>{long}</desc></programme></tv>"
        );
        let entries = xmltv(raw.as_bytes()).unwrap();
        assert_eq!(entries[0].title.chars().count(), MAX_TITLE);
        assert_eq!(entries[0].description.chars().count(), MAX_DESCRIPTION);
    }
}
