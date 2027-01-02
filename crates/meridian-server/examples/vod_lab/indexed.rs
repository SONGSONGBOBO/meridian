//! Adapt separate, clear ISO BMFF tracks with on-demand SIDX indexes to
//! two VOD playlists. Preserve original fMP4 bytes and decode timestamps.
//! Audio and video can have different segment counts and timescales.
use super::{
    bili::Pair,
    media::delivery::{Asset, Delivery},
    net::{Net, Remote},
    Error, Result, FAILED, RESTRICTED, UNSUPPORTED,
};
use serde_json::json;
use std::{fmt::Write, sync::Arc};

const INDEX: Error = Error("index", "媒体索引不完整，无法确认分段位置。");
struct Segment {
    offset: u64,
    bytes: u64,
    seconds: f64,
}
struct Track {
    src: Arc<Remote>,
    init_len: u64,
    parts: Vec<Segment>,
    duration: f64,
    first: f64,
}

use super::media::mp4::integer;
fn sidx(b: &[u8], after: u64, total: u64) -> Result<(f64, Vec<Segment>)> {
    let width = match b.first() {
        Some(0) => 4,
        Some(1) => 8,
        _ => return Err(INDEX),
    };
    let scale = integer(b, 8, 4)?;
    if scale == 0 {
        return Err(INDEX);
    }
    let first = integer(b, 12, width)? as f64 / scale as f64;
    let mut offset = after
        .checked_add(integer(b, 12 + width, width)?)
        .ok_or(INDEX)?;
    let p = 12 + width * 2;
    let count = integer(b, p + 2, 2)? as usize;
    if !(1..=10000).contains(&count) || p + 4 + count * 12 != b.len() {
        return Err(INDEX);
    }
    let mut parts = Vec::with_capacity(count);
    for idx in 0..count {
        let at = p + 4 + idx * 12;
        let bytes = integer(b, at, 4)?;
        let seconds = integer(b, at + 4, 4)? as f64 / scale as f64;
        // This excludes hierarchical references and integer wrapping.
        if !(8..=64 * 1024 * 1024).contains(&bytes)
            || seconds <= 0.0
            || seconds > 300.0
            || total.saturating_sub(offset) < bytes
        {
            return Err(INDEX);
        }
        parts.push(Segment {
            offset,
            bytes,
            seconds,
        });
        offset += bytes;
    }
    Ok((first, parts))
}
async fn track(net: &Net, src: Remote, video: bool) -> Result<Track> {
    let mut init_len = 0;
    let mut movie = false;
    let mut previous_total = None;
    for i in 0..8 {
        let (head, total) = net.range(&src, init_len, 8).await?;
        if previous_total.replace(total).is_some_and(|v| v != total) {
            return Err(INDEX);
        }
        let len = integer(&head, 0, 4)?;
        if !(8..=1024 * 1024).contains(&len) || init_len + len > total || init_len > 2 * 1024 * 1024
        {
            return Err(INDEX);
        }
        match &head[4..8] {
            b"ftyp" if i == 0 => {}
            b"free" | b"skip" if i > 0 => {}
            b"moov" if i > 0 && !movie => {
                let (info, size) = net.range(&src, init_len + 8, len as usize - 8).await?;
                if size != total {
                    return Err(INDEX);
                }
                if info
                    .windows(4)
                    .any(|v| matches!(v, b"pssh" | b"encv" | b"enca" | b"sinf"))
                {
                    return Err(RESTRICTED);
                }
                let sample = if video { b"avc1" } else { b"mp4a" };
                if !info.windows(4).any(|v| v == sample) {
                    return Err(UNSUPPORTED);
                }
                movie = true;
            }
            b"sidx" if movie => {
                let (data, size) = net.range(&src, init_len + 8, len as usize - 8).await?;
                if size != total {
                    return Err(INDEX);
                }
                let (first, parts) = sidx(&data, init_len + len, total)?;
                let duration = parts.iter().map(|v| v.seconds).sum();
                let (start, n) = net.range(&src, parts[0].offset, 8).await?;
                if n != total || !matches!(&start[4..8], b"moof" | b"styp") {
                    return Err(INDEX);
                }
                return Ok(Track {
                    src: Arc::new(src),
                    init_len,
                    parts,
                    duration,
                    first,
                });
            }
            _ => return Err(INDEX),
        }
        init_len += len;
    }
    Err(INDEX)
}
impl Track {
    fn render(self, d: &mut Delivery, mime: &'static str) -> String {
        let max = self
            .parts
            .iter()
            .map(|x| x.seconds.ceil() as u32)
            .max()
            .unwrap_or(1);
        let mut manifest=format!("#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:{max}\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-MEDIA-SEQUENCE:0\n");
        let mut store = |s, n| {
            d.push(Asset::File {
                src: self.src.clone(),
                mime,
                part: Some((s, n)),
            })
        };
        writeln!(manifest, "#EXT-X-MAP:URI=\"{}\"", store(0, self.init_len)).unwrap();
        for seg in self.parts {
            writeln!(
                manifest,
                "#EXTINF:{:.6},\n{}",
                seg.seconds,
                store(seg.offset, seg.bytes)
            )
            .unwrap();
        }
        manifest.push_str("#EXT-X-ENDLIST\n");
        d.push(Asset::Manifest(manifest))
    }
}
pub async fn convert(net: &Net, pair: Pair) -> Result<Delivery> {
    let (v, a) = tokio::try_join!(track(net, pair.video, true), track(net, pair.audio, false))?;
    if (v.duration + v.first - a.duration - a.first).abs() > 1.0 || (v.first - a.first).abs() > 1.0
    {
        return Err(Error("mismatch", "视频与音频时间范围不一致，已停止组合。"));
    }
    let bandwidth = v
        .parts
        .iter()
        .chain(a.parts.iter())
        .map(|s| (8.0 * s.bytes as f64 / s.seconds) as u64)
        .max()
        .ok_or(FAILED)?
        + 256000;
    let mut d = Delivery::hls();
    d.details = json!({"engine":"DASH · 双轨","format":"hls","height":pair.height,"width":pair.width,"heights":pair.heights,"title":pair.title,
        "videoSegments":v.parts.len(),"audioSegments":a.parts.len(),"duration":v.duration,"audioDuration":a.duration,"videoStart":v.first,"audioStart":a.first,"range":true});
    let video = v.render(&mut d, "video/mp4");
    let audio = a.render(&mut d, "audio/mp4");
    d.set_master(format!("#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"main\",NAME=\"Original\",DEFAULT=YES,AUTOSELECT=YES,URI=\"{audio}\"\n#EXT-X-STREAM-INF:BANDWIDTH={bandwidth},RESOLUTION={}x{},CODECS=\"{},mp4a.40.2\",AUDIO=\"main\"\n{video}\n",pair.width,pair.height,pair.codec));
    Ok(d)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn sample(v: u8) -> Vec<u8> {
        let mut b = vec![0; 12];
        b[0] = v;
        b[11] = 100;
        for n in [20u64, 4] {
            b.extend_from_slice(&n.to_be_bytes()[if v == 0 { 4 } else { 0 }..]);
        }
        for n in [2u32, 12, 100, 0, 8, 250, 0] {
            b.extend_from_slice(&n.to_be_bytes())
        }
        b
    }
    #[test]
    fn both_index_versions_and_origins() {
        for v in [0, 1] {
            let b = sample(v);
            let (t, p) = sidx(&b, 100, 124).unwrap();
            assert_eq!(
                (t, p[0].offset, p[1].offset, p[1].seconds),
                (0.2, 104, 116, 2.5)
            );
            for i in 0..b.len() {
                assert!(sidx(&b[..i], 100, 124).is_err())
            }
            assert!(sidx(&b, 100, 123).is_err());
            assert!(sidx(&b, u64::MAX, u64::MAX).is_err());
        }
    }
    #[test]
    fn no_hierarchical_or_invalid_index() {
        for (pos, v) in [(0, 2), (11, 0), (24, 128), (31, 0)] {
            let mut b = sample(0);
            b[pos] = v;
            assert!(sidx(&b, 100, u64::MAX).is_err())
        }
    }
}
