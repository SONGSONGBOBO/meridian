//! Shared VOD-only HLS adapter. Rebuild the local playlist from a whitelist
//! of fields so the terminal never follows remote manifest instructions.
use super::{
    delivery::{Asset, Delivery},
    net::{Net, Remote},
    Error, Result, FAILED, INVALID, RESTRICTED, UNSUPPORTED,
};
use serde_json::json;
use std::{fmt::Write, sync::Arc};

const NOT_VOD: Error = Error("not_vod", "该清单没有结束标记。请提供完整的 HLS 点播清单。");
const TOO_LARGE: Error = Error("limit", "点播清单或分段数量过多。");
const EXTERNAL_AUDIO: Error = Error(
    "audio_group",
    "此版本的标准 HLS 仅支持音视频合流的点播线路。",
);
const MAX_BYTES: usize = 1024 * 1024;

fn lines(input: &str) -> impl Iterator<Item = &str> {
    input
        .trim_start_matches('\u{feff}')
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
}
fn check(input: &str) -> Result<()> {
    if lines(input).next() != Some("#EXTM3U") {
        return Err(INVALID);
    }
    for l in lines(input) {
        if l.len() > 8192 {
            return Err(TOO_LARGE);
        }
        if l.starts_with("#EXT-X-KEY:") && l != "#EXT-X-KEY:METHOD=NONE"
            || l.starts_with("#EXT-X-SESSION-KEY:")
        {
            return Err(RESTRICTED);
        }
        if l.starts_with("#EXT-X-BYTERANGE:")
            || l.starts_with("#EXT-X-DEFINE:")
            || l.starts_with("#EXT-X-GAP")
        {
            return Err(UNSUPPORTED);
        }
    }
    Ok(())
}
struct Variant {
    remote: Remote,
    height: u32,
    bitrate: u64,
}
fn variants(src: &Remote, input: &str) -> Result<Vec<Variant>> {
    check(input)?;
    let mut next = None;
    let mut choices = vec![];
    for line in lines(input) {
        if let Some(attrs) = line.strip_prefix("#EXT-X-STREAM-INF:") {
            if attrs.contains("AUDIO=") {
                return Err(EXTERNAL_AUDIO);
            }
            if next.is_some() {
                return Err(INVALID);
            }
            let attr = |key: &str| attrs.split(',').find_map(|v| v.trim().strip_prefix(key));
            let bitrate = attr("BANDWIDTH=").and_then(|v| v.parse().ok()).unwrap_or(1);
            let height = attr("RESOLUTION=")
                .and_then(|v| v.split_once('x')?.1.parse::<u32>().ok())
                .filter(|n| *n <= 16384)
                .unwrap_or(0);
            next = Some((bitrate, height));
        } else if !line.starts_with('#') {
            if let Some((bitrate, height)) = next.take() {
                if choices.len() >= 64 {
                    return Err(TOO_LARGE);
                }
                choices.push(Variant {
                    remote: src.relative(line)?,
                    bitrate,
                    height,
                });
            }
        }
    }
    if next.is_some() {
        return Err(INVALID);
    }
    Ok(choices)
}
fn pick(choices: &[Variant], wanted: u32, elapsed: u128) -> Option<&Variant> {
    // Manifest latency is a conservative startup hint, not a throughput
    // measurement. Manual choices always win over that hint.
    let (ceiling, rate) = match elapsed {
        0..=349 => (1080, 5_500_000),
        350..=699 => (720, 3_000_000),
        700..=1499 => (540, 1_600_000),
        _ => (360, 900_000),
    };
    let target = if wanted > 0 { wanted } else { ceiling };
    choices
        .iter()
        .filter(|v| v.height > 0 && v.height <= target)
        .max_by_key(|v| (v.height, v.bitrate))
        .or_else(|| {
            choices
                .iter()
                .filter(|v| v.height > 0)
                .min_by_key(|v| v.height)
        })
        .or_else(|| {
            choices
                .iter()
                .filter(|v| v.bitrate <= rate)
                .max_by_key(|v| v.bitrate)
        })
        .or_else(|| choices.iter().min_by_key(|v| v.bitrate))
}

fn media(src: &Remote, body: &str) -> Result<(Delivery, Remote, bool)> {
    check(body)?;
    if !lines(body).any(|l| l == "#EXT-X-ENDLIST") {
        return Err(NOT_VOD);
    }
    let mut duration = 0f64;
    let mut max = 1;
    let mut first = None;
    let mut next = None;
    let mut mapped = false;
    let mut total = 0;
    let mut output = String::new();
    let mut d = Delivery::hls();
    let mut budget = 8usize * 1024 * 1024;
    for line in lines(body) {
        if line == "#EXT-X-ENDLIST" {
            break;
        }
        if let Some(attrs) = line.strip_prefix("#EXT-X-MAP:") {
            let url = attrs
                .strip_prefix("URI=\"")
                .and_then(|v| v.strip_suffix('"'))
                .filter(|v| !v.contains('"'))
                .ok_or(UNSUPPORTED)?;
            let init = src.relative(url)?;
            budget = budget
                .checked_sub(init.url.as_str().len() + 256)
                .ok_or(TOO_LARGE)?;
            let name = d.push(Asset::File {
                src: Arc::new(init),
                mime: "video/mp4",
                part: None,
            });
            writeln!(output, "#EXT-X-MAP:URI=\"{name}\"").unwrap();
            mapped = true;
        } else if let Some(info) = line.strip_prefix("#EXTINF:") {
            let n = info
                .split(',')
                .next()
                .ok_or(INVALID)?
                .parse::<f64>()
                .map_err(|_| INVALID)?;
            if !n.is_finite() || n <= 0.0 || n > 300.0 || next.is_some() {
                return Err(INVALID);
            }
            next = Some(n);
        } else if line == "#EXT-X-DISCONTINUITY" {
            output.push_str("#EXT-X-DISCONTINUITY\n");
        } else if line.starts_with("#EXT-X-STREAM-INF:") {
            return Err(UNSUPPORTED);
        } else if !line.starts_with('#') {
            let seconds = next.take().ok_or(INVALID)?;
            let segment = src.relative(line)?;
            budget = budget
                .checked_sub(segment.url.as_str().len() + 256)
                .ok_or(TOO_LARGE)?;
            if first.is_none() {
                first = Some((segment.clone(), mapped));
            }
            let mime = if mapped { "video/mp4" } else { "video/mp2t" };
            let name = d.push(Asset::File {
                src: Arc::new(segment),
                mime,
                part: None,
            });
            writeln!(output, "#EXTINF:{seconds:.6},\n{name}").unwrap();
            duration += seconds;
            max = max.max(seconds.ceil() as u32);
            total += 1;
            if total > 10000 {
                return Err(TOO_LARGE);
            }
        }
    }
    let (sample, mapped) = first.ok_or(INVALID)?;
    if next.is_some() {
        return Err(INVALID);
    }
    d.set_master(format!("#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:{max}\n#EXT-X-PLAYLIST-TYPE:VOD\n{output}#EXT-X-ENDLIST\n"));
    d.details = json!({"format":"hls","engine":"HLS","duration":duration,"videoSegments":total});
    Ok((d, sample, mapped))
}

pub async fn load(net: &Net, url: &Remote, wanted: u32) -> Result<Delivery> {
    let started = std::time::Instant::now();
    let (mut src, mut input) = net.text(url, MAX_BYTES).await?;
    let choices = variants(&src, &input)?;
    let choice = pick(&choices, wanted, started.elapsed().as_millis());
    if let Some(chosen) = choice {
        (src, input) = net.text(&chosen.remote, MAX_BYTES).await?
    }
    let (mut d, first, mapped) = media(&src, &input)?;
    if let Some(chosen) = choice.filter(|v| v.height != 0) {
        let mut heights = choices
            .iter()
            .map(|v| v.height)
            .filter(|n| *n > 0)
            .collect::<Vec<_>>();
        heights.sort_unstable_by(|a, b| b.cmp(a));
        heights.dedup();
        d.details["heights"] = json!(heights);
        d.details["height"] = json!(chosen.height);
    }
    let (_, mut response) = net.get(&first, Some("bytes=0-375")).await?;
    if !response.status().is_success() {
        return Err(FAILED);
    }
    let mut sample = Vec::with_capacity(376);
    while sample.len() < 376 {
        let Some(bytes) = response.chunk().await.map_err(|_| FAILED)? else {
            break;
        };
        sample.extend_from_slice(&bytes[..bytes.len().min(376 - sample.len())]);
    }
    let iso = sample
        .get(4..8)
        .is_some_and(|v| matches!(v, b"styp" | b"moof" | b"sidx" | b"emsg"));
    let ts = sample.first() == Some(&0x47) && sample.get(188) == Some(&0x47);
    if !(if mapped { iso } else { ts }) {
        return Err(UNSUPPORTED);
    }
    Ok(d)
}
#[cfg(test)]
mod tests {
    use super::*;
    fn root() -> Remote {
        Remote::new("https://vod.example.org/movie/a.m3u8").unwrap()
    }
    #[test]
    fn manual_and_slow_start_video_selection() {
        let v=variants(&root(),"#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080\na.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\nb.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=1800000,RESOLUTION=1280x720\nc.m3u8").unwrap();
        assert_eq!(pick(&v, 0, 1600).unwrap().height, 360);
        assert_eq!(pick(&v, 0, 70).unwrap().height, 1080);
        assert_eq!(pick(&v, 720, 5000).unwrap().height, 720);
        assert_eq!(pick(&v, 0, 410).unwrap().height, 720);
    }
    #[test]
    fn rebuilds_without_exposing_upstream() {
        let (d,_,_)=media(&root(),"#EXTM3U\n#EXT-X-MAP:URI=\"secret.mp4?token=foo\"\n#EXTINF:2.0,SECRET\nx.m4s?token=foo\n#EXT-X-ENDLIST\n").unwrap();
        assert_eq!(d.details["duration"], 2.0);
        assert_eq!(d.details["videoSegments"], 1)
    }
    #[test]
    fn refuses_live_drm_or_unrelated_resources() {
        for item in [
            "#EXTINF:10,\nx.ts",
            "#EXT-X-KEY:METHOD=SAMPLE-AES\n#EXTINF:1,\nx.ts\n#EXT-X-ENDLIST",
            "#EXTINF:2,\n//other.example.org/x\n#EXT-X-ENDLIST",
            "#EXTINF:NaN,\nx.ts\n#EXT-X-ENDLIST",
            "#EXT-X-BYTERANGE:3\n#EXTINF:1,\nx.ts\n#EXT-X-ENDLIST",
        ] {
            assert!(media(&root(), &format!("#EXTM3U\n{item}")).is_err())
        }
    }
}
