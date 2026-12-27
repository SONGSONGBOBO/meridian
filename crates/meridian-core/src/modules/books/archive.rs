//! Read only package metadata and text parts. Never unpack paths, follow
//! external references, expand DTDs or send markup to the browser.
use super::{text::Writer, Result};
use crate::CoreError;
use quick_xml::{
    events::{BytesStart, Event},
    Reader, XmlVersion,
};
use std::{collections::HashMap, fs::File, io::Read};
use zip::ZipArchive;

fn invalid() -> CoreError {
    CoreError::bad_request("文档已损坏、加密或不符合 EPUB / DOCX 格式")
}

struct Package {
    zip: ZipArchive<File>,
    budget: u64,
}

impl Package {
    fn part(&mut self, name: &str, max: u64) -> Result<Vec<u8>> {
        let mut file = self.zip.by_name(name).map_err(|_| invalid())?;
        let limit = self.budget.min(max);
        let mut bytes = Vec::new();
        if file.size() <= limit {
            file.by_ref()
                .take(limit + 1)
                .read_to_end(&mut bytes)
                .map_err(|_| invalid())?;
            if bytes.len() as u64 <= limit {
                self.budget -= bytes.len() as u64;
                return Ok(bytes);
            }
        }
        Err(CoreError::bad_request(
            "文档解压后的文字过大，请拆分后再导入",
        ))
    }
}

fn attr(e: &BytesStart, key: &[u8]) -> Result<String> {
    for a in e.attributes().with_checks(false) {
        let a = a.map_err(|_| invalid())?;
        if a.key.local_name().as_ref() == key {
            return Ok(a
                .normalized_value(XmlVersion::Implicit1_0)
                .map_err(|_| invalid())?
                .into_owned());
        }
    }
    Ok(String::new())
}

fn xml(bytes: &[u8]) -> Reader<&[u8]> {
    let mut reader = Reader::from_reader(bytes);
    reader.config_mut().expand_empty_elements = true;
    reader
}

fn characters(event: &Event) -> Result<String> {
    Ok(match event {
        Event::Text(t) => t.decode().map_err(|_| invalid())?.into_owned(),
        Event::CData(t) => t.decode().map_err(|_| invalid())?.into_owned(),
        Event::GeneralRef(r) => {
            if let Some(c) = r.resolve_char_ref().map_err(|_| invalid())? {
                c.to_string()
            } else {
                let key = r.decode().map_err(|_| invalid())?;
                match key.as_ref() {
                    "nbsp" => " ".into(),
                    _ => quick_xml::escape::resolve_predefined_entity(&key)
                        .map(str::to_owned)
                        .unwrap_or_else(|| format!("&{key};")),
                }
            }
        }
        _ => String::new(),
    })
}

fn extract(bytes: &[u8], word: bool, out: &mut Writer) -> Result<()> {
    let mut reader = xml(bytes);
    let mut line = String::new();
    let (mut body, mut in_text, mut heading) = (word, false, false);
    let mut hidden = 0;
    loop {
        match reader.read_event().map_err(|_| invalid())? {
            Event::Start(e) => match e.local_name().as_ref() {
                b"body" => body = true,
                b"script" | b"style" | b"svg" | b"noscript" | b"del" => hidden += 1,
                b"t" => in_text = true,
                b"tab" => line.push('\t'),
                b"pStyle" if word => {
                    let style = attr(&e, b"val")?.to_lowercase();
                    heading = style.starts_with("heading") || style.starts_with("标题");
                }
                b"h1" | b"h2" | b"h3" | b"h4" if body && !word => {
                    out.paragraph(&line, false)?;
                    line.clear();
                    heading = true;
                }
                _ => {}
            },
            Event::End(e) => match e.local_name().as_ref() {
                b"body" => body = false,
                b"script" | b"style" | b"svg" | b"noscript" | b"del" => hidden -= 1,
                b"t" => in_text = false,
                b"p" | b"br" | b"div" | b"li" | b"h1" | b"h2" | b"h3" | b"h4" | b"tr" => {
                    out.paragraph(&line, heading)?;
                    heading = false;
                    line.clear();
                }
                _ => {}
            },
            Event::Eof => break,
            event if body && hidden == 0 && (!word || in_text) => {
                line.push_str(&characters(&event)?)
            }
            _ => {}
        }
    }
    out.paragraph(&line, heading)
}

pub(super) fn read(file: File, word: bool, out: &mut Writer) -> Result<(String, String)> {
    let mut pkg = Package {
        zip: ZipArchive::new(file).map_err(|_| invalid())?,
        budget: 96 << 20,
    };
    if pkg.zip.len() > 25_000 {
        return Err(invalid());
    }
    if word {
        extract(&pkg.part("word/document.xml", 32 << 20)?, true, out)?;
        return Ok(Default::default());
    }

    let container = pkg.part("META-INF/container.xml", 256 << 10)?;
    let mut reader = xml(&container);
    let opf = loop {
        match reader.read_event().map_err(|_| invalid())? {
            Event::Start(e) if e.local_name().as_ref() == b"rootfile" => {
                break attr(&e, b"full-path")?
            }
            Event::Eof => return Err(invalid()),
            _ => {}
        }
    };
    let package = pkg.part(&opf, 4 << 20)?;
    let mut reader = xml(&package);
    let mut manifest = HashMap::new();
    let mut spine = vec![];
    let (mut title, mut author) = (String::new(), String::new());
    let mut field = None;
    loop {
        match reader.read_event().map_err(|_| invalid())? {
            Event::Start(e) => match e.local_name().as_ref() {
                b"title" if title.is_empty() => field = Some(true),
                b"creator" if author.is_empty() => field = Some(false),
                b"item" => {
                    manifest.insert(attr(&e, b"id")?, attr(&e, b"href")?);
                }
                b"itemref" => spine.push(attr(&e, b"idref")?),
                _ => {}
            },
            Event::End(e) if matches!(e.local_name().as_ref(), b"title" | b"creator") => {
                field = None
            }
            Event::Eof => break,
            event => {
                if let Some(is_title) = field {
                    let target = if is_title { &mut title } else { &mut author };
                    if target.len() < 1024 {
                        target.push_str(&characters(&event)?);
                    }
                }
            }
        }
    }
    let base = url::Url::parse("https://package.invalid/")
        .unwrap()
        .join(&opf)
        .map_err(|_| invalid())?;
    if spine.len() > 10_000 || opf.len() > 4096 {
        return Err(invalid());
    }
    for id in spine {
        let href = manifest.get(&id).ok_or_else(invalid)?;
        if href.len() > 4096 {
            return Err(invalid());
        }
        let url = base.join(href).map_err(|_| invalid())?;
        if url.origin() != base.origin() {
            return Err(invalid());
        }
        let name = percent_encoding::percent_decode_str(url.path().trim_start_matches('/'))
            .decode_utf8()
            .map_err(|_| invalid())?;
        extract(&pkg.part(&name, 16 << 20)?, false, out)?;
    }
    Ok((
        title.trim().chars().take(180).collect(),
        author.trim().chars().take(100).collect(),
    ))
}
