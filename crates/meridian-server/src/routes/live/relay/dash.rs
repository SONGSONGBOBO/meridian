//! Restricted DASH input adapter for the loopback FFmpeg bridge. Only
//! constrained substitutions in a previously registered resource are allowed.
use super::{bad, network, suffix, Kind, Relay, Result, Target, Url};
use quick_xml::{
    events::{BytesStart, BytesText, Event},
    Reader, Writer,
};

fn invalid() -> meridian_core::CoreError {
    bad("此 DASH 清单使用了未支持的模板或外部资源")
}
fn link(relay: &Relay, base: &Url, uri: &str, depth: u8) -> Result<String> {
    if uri.contains("MERIDIANPARAM") {
        return Err(invalid());
    }
    let mut rest = uri;
    let mut raw = String::new();
    let mut params = Vec::new();
    while let Some((left, right)) = rest.split_once('$') {
        raw.push_str(left);
        let (p, tail) = right.split_once('$').ok_or_else(invalid)?;
        if p.is_empty() {
            raw.push('$');
            rest = tail;
            continue;
        }
        let (name, fmt) = p.split_once('%').unwrap_or((p, ""));
        if !matches!(
            name,
            "RepresentationID" | "Time" | "Bandwidth" | "Number" | "SubNumber"
        ) || params.len() >= 6
            || (!fmt.is_empty()
                && !(fmt.len() <= 5
                    && fmt
                        .strip_suffix('d')
                        .is_some_and(|s| s.bytes().all(|b| b.is_ascii_digit()))))
        {
            return Err(invalid());
        }
        raw.push_str(&format!("MERIDIANPARAM{}X", params.len()));
        params.push(format!("${p}$"));
        rest = tail;
    }
    raw.push_str(rest);
    let url = network::related(base, &raw)?;
    if url
        .host_str()
        .unwrap_or("")
        .to_ascii_lowercase()
        .contains("meridianparam")
    {
        return Err(invalid());
    }
    let ext = match suffix(&url) {
        "ts" => "m4s",
        s => s,
    };
    relay.register(Target {
        url,
        kind: Kind::Segment,
        ext,
        depth: depth + 1,
        params,
    })
}
pub(super) fn expand(target: &Target, fields: Vec<&str>) -> Result<Url> {
    if fields.len() != target.params.len() {
        return Err(invalid());
    }
    let mut v = target.url.to_string();
    for (i, part) in fields.into_iter().enumerate() {
        if part.len() > 96
            || part.is_empty()
            || !part
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
        {
            return Err(invalid());
        }
        v = v.replace(&format!("MERIDIANPARAM{i}X"), part)
    }
    let out = network::related(&target.url, &v)?;
    if out.origin() != target.url.origin() {
        return Err(invalid());
    }
    Ok(out)
}
pub(super) fn rewrite(relay: &Relay, base: &Url, bytes: &[u8], depth: u8) -> Result<Vec<u8>> {
    let text = std::str::from_utf8(bytes).map_err(|_| invalid())?;
    let mut rd = Reader::from_str(text);
    let mut wr = Writer::new(Vec::new());
    let mut stack = vec![base.clone()];
    let mut root = false;
    let mut media = false;
    loop {
        let ev = rd.read_event().map_err(|_| invalid())?;
        let empty = matches!(&ev, Event::Empty(_));
        match ev {
            Event::Start(start) | Event::Empty(start) => {
                let tag = std::str::from_utf8(start.name().as_ref())
                    .map_err(|_| invalid())?
                    .to_owned();
                let local = tag.rsplit(':').next().unwrap_or_default();
                if stack.len() > 64 || (stack.len() == 1 && (local != "MPD" || root)) {
                    return Err(invalid());
                }
                root = true;
                let parent = stack.last_mut().ok_or_else(invalid)?;
                if matches!(
                    local,
                    "Location"
                        | "PatchLocation"
                        | "UTCTiming"
                        | "ContentSteering"
                        | "ServiceDescription"
                        | "ProducerReferenceTime"
                        | "Reporting"
                ) {
                    if !empty {
                        rd.read_to_end(start.name()).map_err(|_| invalid())?;
                    }
                    continue;
                }
                if matches!(
                    local,
                    "ContentProtection" | "EventStream" | "ExternalLandingPage"
                ) {
                    return Err(invalid());
                }
                if local == "BaseURL" && !empty {
                    let value = rd.read_text(start.name()).map_err(|_| invalid())?;
                    let uri = quick_xml::escape::unescape(value.trim()).map_err(|_| invalid())?;
                    let u = network::related(parent, &uri)?;
                    if !u.path().ends_with('/') {
                        let child = link(relay, parent, &uri, depth)?;
                        wr.create_element("BaseURL")
                            .write_text_content(BytesText::new(&child))
                            .map_err(|_| invalid())?;
                        media = true;
                    }
                    *parent = u;
                    continue;
                }
                let mut a = BytesStart::new(tag.as_str());
                for attr in start.attributes() {
                    let attr = attr.map_err(|_| invalid())?;
                    let key = std::str::from_utf8(attr.key.as_ref()).map_err(|_| invalid())?;
                    let mut value = attr
                        .decode_and_unescape_value(rd.decoder())
                        .map_err(|_| invalid())?
                        .into_owned();
                    let field = key.rsplit(':').next().unwrap_or_default();
                    if matches!(
                        field,
                        "href" | "base" | "url" | "URL" | "serverURL" | "licenseUrl"
                    ) {
                        return Err(invalid());
                    }
                    if matches!(
                        field,
                        "media" | "index" | "initialization" | "sourceURL" | "bitstreamSwitching"
                    ) && !matches!(value.as_str(), "true" | "false")
                    {
                        value = link(relay, parent, &value, depth)?;
                        media = true;
                    }
                    if local == "Representation"
                        && field == "id"
                        && !value
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
                    {
                        return Err(invalid());
                    }
                    a.push_attribute((key, value.as_str()));
                }
                if !empty {
                    let current = parent.clone();
                    stack.push(current)
                }
                wr.write_event(if empty {
                    Event::Empty(a)
                } else {
                    Event::Start(a)
                })
                .map_err(|_| invalid())?;
            }
            Event::End(e) => {
                if stack.len() <= 1 {
                    return Err(invalid());
                }
                stack.pop();
                wr.write_event(Event::End(e)).map_err(|_| invalid())?;
            }
            Event::Text(e) => {
                let t = e.decode().map_err(|_| invalid())?;
                if t.contains("://") {
                    return Err(invalid());
                }
                wr.write_event(Event::Text(e)).map_err(|_| invalid())?;
            }
            Event::Decl(_) | Event::Comment(_) => {}
            Event::Eof => break,
            _ => return Err(invalid()),
        }
    }
    if !media || stack.len() != 1 {
        return Err(invalid());
    }
    Ok(wr.into_inner())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn templates_are_bound_to_configured_destination() {
        let u = Url::parse("https://example.com/a/main.mpd").unwrap();
        let relay = Relay::new(network::client().unwrap(), u.clone(), "dash");
        let data=br#"<MPD><BaseURL>../parts/</BaseURL><Period><SegmentTemplate initialization="init-$RepresentationID$.mp4" media="chunk-$RepresentationID$-$Number%05d$.m4s?secret=abc" /></Period></MPD>"#;
        let d = String::from_utf8(rewrite(&relay, &u, data, 0).unwrap()).unwrap();
        assert!(!d.contains("secret"));
        assert!(!d.contains("parts/"));
        let file = d
            .split("media=\"")
            .nth(1)
            .unwrap()
            .split('"')
            .next()
            .unwrap();
        let file = file
            .replace("$RepresentationID$", "v1")
            .replace("$Number%05d$", "00001");
        let links = relay.links.lock().unwrap();
        let t = links.get(&file).unwrap();
        assert_eq!(
            t.url.as_str(),
            "https://example.com/parts/chunk-v1-00001.m4s?secret=abc"
        );
        assert!(links.get(&file.replace("v1", "../etc")).is_err());
    }
}
