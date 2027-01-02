use super::{bad, network, suffix, Kind, Relay, Result, Target, Url};

fn link(relay: &Relay, base: &Url, value: &str, kind: Kind, depth: u8) -> Result<String> {
    let url = network::related(base, value)?;
    let ext = match kind {
        Kind::Hls => "m3u8",
        Kind::Key => "key",
        _ => suffix(&url),
    };
    relay.register(Target {
        url,
        kind,
        ext,
        depth: depth + 1,
        params: vec![],
    })
}
/// Parse HLS attribute lists, preserving quoted commas (CODECS, NAME, …).
/// Never forward an unparsed URI attribute to a native media player.
fn attributes(relay: &Relay, base: &Url, line: &str, tag: &str, depth: u8) -> Result<String> {
    let invalid = || bad("直播清单含有不支持的资源属性");
    let (_, body) = line.split_once(':').ok_or_else(invalid)?;
    let kind = match tag {
        "#EXT-X-MEDIA"
        | "#EXT-X-I-FRAME-STREAM-INF"
        | "#EXT-X-RENDITION-REPORT"
        | "#EXT-X-IMAGE-STREAM-INF" => Kind::Hls,
        "#EXT-X-KEY" | "#EXT-X-SESSION-KEY" => Kind::Key,
        _ => Kind::Segment,
    };
    let mut out = format!("{tag}:");
    let mut next = body;
    let mut uri = false;
    let mut none = false;
    while !next.is_empty() {
        let (key, value) = next.split_once('=').ok_or_else(invalid)?;
        let key = key.trim();
        if key.is_empty()
            || !key
                .bytes()
                .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == b'-')
        {
            return Err(invalid());
        }
        let value = value.trim_start();
        let (value, tail, quoted) = if let Some(v) = value.strip_prefix('"') {
            let (s, t) = v.split_once('"').ok_or_else(invalid)?;
            (s, t.trim_start(), true)
        } else {
            let n = value.find(',').unwrap_or(value.len());
            (value[..n].trim_end(), &value[n..], false)
        };
        if !tail.is_empty() && !tail.starts_with(',') {
            return Err(invalid());
        }
        next = tail.strip_prefix(',').unwrap_or_default().trim_start();
        out.push_str(key);
        out.push('=');
        if key == "URI" {
            if !quoted || uri {
                return Err(invalid());
            }
            uri = true;
            out.push('"');
            out.push_str(&link(relay, base, value, kind, depth)?);
            out.push('"');
        } else {
            if key.ends_with("-URI") || key.ends_with("-URL") || value.contains("://") {
                return Err(invalid());
            }
            if kind == Kind::Key {
                if key == "METHOD" && value == "NONE" {
                    none = true
                }
                if (key == "METHOD" && !matches!(value, "NONE" | "AES-128"))
                    || (key == "KEYFORMAT" && value != "identity")
                {
                    return Err(bad("此频道需要专用授权播放器"));
                }
            }
            if quoted {
                out.push('"')
            }
            out.push_str(value);
            if quoted {
                out.push('"')
            }
        }
        if !next.is_empty() {
            out.push(',')
        }
    }
    if !uri
        && !none
        && !matches!(
            tag,
            "#EXT-X-MEDIA"
                | "#EXT-X-STREAM-INF"
                | "#EXT-X-SERVER-CONTROL"
                | "#EXT-X-PART-INF"
                | "#EXT-X-SKIP"
        )
    {
        return Err(invalid());
    }
    Ok(out)
}

pub(super) fn rewrite(relay: &Relay, base: &Url, bytes: &[u8], depth: u8) -> Result<String> {
    let text = std::str::from_utf8(bytes)
        .map_err(|_| bad("HLS 清单需要 UTF-8 编码"))?
        .trim_start_matches('\u{feff}');
    let mut lines = text.lines().map(str::trim).filter(|l| !l.is_empty());
    if lines.next() != Some("#EXTM3U") {
        return Err(bad("上游没有返回 HLS 播放清单"));
    }
    let mut out = String::from("#EXTM3U\n");
    let mut variant = false;
    let mut media = false;
    let mut entries = 0usize;
    let mut tagged = false;
    for line in lines {
        if line.len() > 16384 || line.contains(['\r', '\0']) || line.contains("{$") {
            return Err(bad("直播清单行过长或使用了不支持的变量"));
        }
        if !line.starts_with('#') {
            if !variant && !media {
                return Err(bad("请将频道列表导入来源管理，不能将其作为单个直播地址"));
            }
            let kind = if variant { Kind::Hls } else { Kind::Segment };
            out.push_str(&link(relay, base, line, kind, depth)?);
            out.push('\n');
            entries += 1;
            variant = false;
            media = false;
            if entries > 10_000 {
                return Err(bad("单个直播清单含有过多分片"));
            }
            continue;
        }
        let tag = line.split(':').next().unwrap_or_default();
        match tag {
            "#EXT-X-STREAM-INF"
            | "#EXT-X-I-FRAME-STREAM-INF"
            | "#EXT-X-MEDIA"
            | "#EXT-X-KEY"
            | "#EXT-X-MAP"
            | "#EXT-X-SESSION-KEY"
            | "#EXT-X-RENDITION-REPORT"
            | "#EXT-X-PART"
            | "#EXT-X-PRELOAD-HINT"
            | "#EXT-X-PART-INF"
            | "#EXT-X-SERVER-CONTROL"
            | "#EXT-X-SKIP" => {
                if tag == "#EXT-X-STREAM-INF" {
                    variant = true;
                }
                if matches!(tag, "#EXT-X-PART" | "#EXT-X-I-FRAME-STREAM-INF") {
                    entries += 1
                }
                out.push_str(&attributes(relay, base, line, tag, depth)?);
                tagged = true;
            }
            "#EXTINF" => {
                let (_, value) = line
                    .split_once(':')
                    .ok_or_else(|| bad("直播分片缺少时长"))?;
                let seconds = value.split(',').next().unwrap_or_default();
                if !seconds
                    .parse::<f64>()
                    .is_ok_and(|s| s.is_finite() && s >= 0.)
                {
                    return Err(bad("HLS 分片时长无效"));
                }
                out.push_str("#EXTINF:");
                out.push_str(seconds);
                out.push(',');
                media = true;
            }
            "#EXT-X-VERSION"
            | "#EXT-X-ALLOW-CACHE"
            | "#EXT-X-TARGETDURATION"
            | "#EXT-X-MEDIA-SEQUENCE"
            | "#EXT-X-DISCONTINUITY"
            | "#EXT-X-DISCONTINUITY-SEQUENCE"
            | "#EXT-X-INDEPENDENT-SEGMENTS"
            | "#EXT-X-PROGRAM-DATE-TIME"
            | "#EXT-X-PLAYLIST-TYPE"
            | "#EXT-X-BYTERANGE"
            | "#EXT-X-ENDLIST"
            | "#EXT-X-GAP"
            | "#EXT-X-I-FRAMES-ONLY"
            | "#EXT-X-START"
            | "#EXT-X-BITRATE" => {
                if line.contains("://") || line.contains("URI=") {
                    return Err(bad("直播清单含有非法地址"));
                }
                if tag == "#EXT-X-TARGETDURATION" {
                    tagged = true
                }
                out.push_str(line);
            }
            // Ignore non-playback metadata (including provider comments and URLs).
            _ => continue,
        }
        out.push('\n');
    }
    if entries == 0 || variant || media || !tagged {
        return Err(bad("HLS 清单没有完整的媒体分片或码率线路"));
    }
    Ok(out)
}
#[cfg(test)]
mod tests {
    use super::*;
    fn setup() -> (Url, Relay) {
        let u = Url::parse("https://example.com/live/main.m3u8?secret=1").unwrap();
        let relay = Relay::new(network::client().unwrap(), u.clone(), "hls");
        (u, relay)
    }
    #[test]
    fn lists_and_sensitive_uris() {
        let (u, r) = setup();
        let out=rewrite(&r,&u,b"#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"az\",NAME=\"Hi, there\",URI=\"audio.m3u8?signature=secret\"\n#EXT-X-STREAM-INF:BANDWIDTH=9999,CODECS=\"avc1,mp4a\"\n../hi.m3u8\n",0).unwrap();
        assert_eq!(out.matches(".m3u8").count(), 2);
        assert!(!out.contains("secret"));
        assert!(out.contains("\"Hi, there\""));
        let out=rewrite(&r,&u,b"#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-MAP:URI=\"i.mp4\"\n#EXT-X-KEY:METHOD=AES-128,URI=\"key?secret\"\n#EXTINF:6,provider\np1.m4s?secret\n",1).unwrap();
        assert!(out.contains(".mp4\"") && out.contains(".key\"") && out.contains(".m4s"));
        assert!(!out.contains("secret") && !out.contains("provider"));
        let target = r
            .links
            .lock()
            .unwrap()
            .get(out.lines().last().unwrap())
            .unwrap();
        assert_eq!(
            target.url.as_str(),
            "https://example.com/live/p1.m4s?secret"
        );
    }
    #[test]
    fn reject_nested_destinations() {
        let (u, r) = setup();
        for line in [
            "#EXT-X-KEY:METHOD=AES-128,URI=\"http://127.0.0.1/\"",
            "#EXT-X-MAP:URI=\"file:///tmp/file\"",
            "#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"key\"",
            "#EXT-X-MAP:URI=\"a\",URI=\"b\"",
        ] {
            let s = format!("#EXTM3U\n#EXT-X-TARGETDURATION:2\n{line}\n#EXTINF:2,\na.ts");
            assert!(rewrite(&r, &u, s.as_bytes(), 0).is_err(), "{line}")
        }
        assert!(rewrite(
            &r,
            &u,
            b"#EXTM3U\n#EXTINF:-1,Channel\nhttps://example.com/evil",
            0
        )
        .is_err())
    }
}
