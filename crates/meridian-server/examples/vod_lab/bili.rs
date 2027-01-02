//! Public episode metadata only. Pass a reconstructed canonical Bilibili
//! episode/season URL to the trusted, stock parser. Do not accept command
//! arguments, plugin directories, request headers or credentials from the UI.
use super::{
    catalog::{digits, text, Catalog, Episode, Route, LIMIT, LIMIT_ERROR},
    net::Remote,
    Error, Lab, Result, FAILED, INVALID, RESTRICTED, UNSUPPORTED,
};
use serde_json::Value;
use std::{collections::HashSet, path::Path, process::Stdio, time::Duration};
use tokio::{io::AsyncReadExt, process::Command, time::timeout};
use url::Url;

const NO_TOOL: Error = Error("no_parser", "本机未找到已配置的 yt-dlp，无法检查哔哩哔哩。");
const NO_DATA: Error = Error(
    "source",
    "解析器未取得公开播放信息，请核对番剧编号、当前可见范围和网络。",
);
const MAX_JSON: u64 = 8 * 1024 * 1024;

fn target(input: &str) -> Result<(&'static str, String)> {
    let value = if input.starts_with("https://") {
        let url = Url::parse(input).map_err(|_| INVALID)?;
        if !matches!(
            url.host_str(),
            Some("www.bilibili.com" | "m.bilibili.com" | "bilibili.com")
        ) || url.port().is_some()
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return Err(INVALID);
        }
        url.path()
            .strip_prefix("/bangumi/play/")
            .ok_or(INVALID)?
            .trim_end_matches('/')
            .to_owned()
    } else {
        input.to_owned()
    };
    for kind in ["ss", "ep"] {
        if let Some(id) = value.strip_prefix(kind).filter(|s| digits(s)) {
            return Ok((kind, id.to_string()));
        }
    }
    Err(Error(
        "id",
        "请使用番剧季度 ss 或单集 ep 地址，作品 md 编号无法直接播放。",
    ))
}
async fn metadata(bin: &Path, kind: &str, id: &str) -> Result<Value> {
    if !digits(id) || !matches!(kind, "ep" | "ss") {
        return Err(INVALID);
    }
    let mut cmd = Command::new(bin);
    cmd.args([
        "--ignore-config",
        "--no-plugin-dirs",
        "--no-cache-dir",
        "--simulate",
        "--no-check-formats",
        "--no-progress",
        "--no-geo-bypass",
        "--socket-timeout",
        "10",
        "--extractor-retries",
        "0",
        "--retries",
        "0",
        "--no-warnings",
        "--encoding",
        "utf-8",
        "--dump-single-json",
    ]);
    if kind == "ss" {
        cmd.args(["--flat-playlist", "--playlist-end", "501"]);
    } else {
        cmd.arg("--no-playlist");
    }
    cmd.arg("--")
        .arg(format!("https://www.bilibili.com/bangumi/play/{kind}{id}"))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    let mut child = cmd.spawn().map_err(|_| NO_TOOL)?;
    let mut stdout = child.stdout.take().ok_or(NO_TOOL)?.take(MAX_JSON + 1);
    let mut bytes = Vec::new();
    timeout(Duration::from_secs(25), async {
        stdout.read_to_end(&mut bytes).await.map_err(|_| NO_DATA)?;
        if bytes.len() as u64 > MAX_JSON {
            return Err(LIMIT_ERROR);
        }
        if !child.wait().await.map_err(|_| NO_DATA)?.success() {
            return Err(NO_DATA);
        }
        Ok(())
    })
    .await
    .map_err(|_| FAILED)??;
    serde_json::from_slice(&bytes).map_err(|_| NO_DATA)
}

pub async fn inspect(lab: &Lab, input: &str) -> Result<Catalog> {
    let (kind, id) = target(input)?;
    let bin = lab.yt.as_deref().ok_or(NO_TOOL)?;
    if kind == "ep" {
        return Ok(Catalog {
            provider: "bili",
            title: format!("哔哩哔哩 · ep{id}"),
            total: None,
            episodes: vec![Episode::new(
                1,
                format!("单集 ep{id}"),
                vec![Route::Bili(id)],
            )],
        });
    }
    let row = metadata(bin, kind, &id).await?;
    if row["extractor_key"] != "BiliBiliBangumiSeason" {
        return Err(NO_DATA);
    }
    let entries = row["entries"].as_array().ok_or(NO_DATA)?;
    if entries.len() > LIMIT {
        return Err(LIMIT_ERROR);
    }
    let mut seen = HashSet::new();
    let mut episodes = Vec::new();
    for (n, entry) in entries.iter().enumerate() {
        let Some(ep) = entry["id"].as_str().filter(|s| digits(s)) else {
            return Err(NO_DATA);
        };
        if entry["ie_key"] != "BiliBiliBangumi" || !seen.insert(ep) {
            return Err(NO_DATA);
        }
        let label = text(entry["title"].as_str().unwrap_or_default());
        let title = if label.is_empty() {
            format!("第 {} 项 · ep{ep}", n + 1)
        } else {
            label
        };
        episodes.push(Episode::new(n + 1, title, vec![Route::Bili(ep.into())]));
    }
    if episodes.is_empty() {
        return Err(NO_DATA);
    }
    let title = text(row["title"].as_str().unwrap_or("哔哩哔哩番剧"));
    // A provider playlist can include trailers. Its length alone does not
    // assert a complete season or confer rights for every listed episode.
    Ok(Catalog {
        provider: "bili",
        title,
        total: None,
        episodes,
    })
}

pub struct Pair {
    pub video: Remote,
    pub audio: Remote,
    pub codec: String,
    pub height: u32,
    pub width: u32,
    pub title: String,
    pub heights: Vec<u32>,
}
pub enum Selection {
    Split(Box<Pair>),
    Combined {
        src: Remote,
        height: u32,
        title: String,
    },
}
fn select(info: &Value, ep: &str, preferred: u32) -> Result<Selection> {
    if info["extractor_key"] != "BiliBiliBangumi"
        || info["id"].as_str() != Some(ep)
        || info["is_live"] == true
    {
        return Err(NO_DATA);
    }
    if info["has_drm"] == true
        || info["availability"]
            .as_str()
            .is_some_and(|a| !matches!(a, "public" | "unlisted"))
    {
        return Err(RESTRICTED);
    }
    let formats = info["formats"].as_array().ok_or(NO_DATA)?;
    let allowed = |v: &&Value| {
        v["protocol"] == "https"
            && (v["has_drm"].is_null() || v["has_drm"] == false)
            && v["url"].is_string()
            && v["http_headers"].as_object().is_none_or(|h| {
                !h.keys().any(|k| {
                    matches!(
                        k.to_lowercase().as_str(),
                        "authorization" | "cookie" | "proxy-authorization"
                    )
                })
            })
    };
    let remote =
        |row: &Value| Remote::bili(row["url"].as_str().ok_or(NO_DATA)?, &row["http_headers"]);
    let title = text(info["title"].as_str().unwrap_or_default());
    let videos: Vec<_> = formats
        .iter()
        .filter(allowed)
        .filter(|v| {
            v["acodec"] == "none"
                && v["vcodec"].as_str().is_some_and(|codec| {
                    codec
                        .strip_prefix("avc1.")
                        .is_some_and(|n| n.len() == 6 && n.bytes().all(|c| c.is_ascii_hexdigit()))
                })
                && v["height"]
                    .as_u64()
                    .is_some_and(|n| (1..=4320).contains(&n))
                && v["width"].as_u64().is_some_and(|n| (1..=8192).contains(&n))
        })
        .collect();
    if videos.is_empty() {
        // Anonymous results can also be a single, short progressive sample.
        // Measure the actual movie header before declaring coverage.
        let row = formats
            .iter()
            .filter(allowed)
            .find(|v| {
                v["ext"] == "mp4"
                    && v["acodec"] != "none"
                    && v["vcodec"] != "none"
                    && (preferred == 0 || v["height"] == preferred)
            })
            .ok_or(UNSUPPORTED)?;
        return Ok(Selection::Combined {
            src: remote(row)?,
            height: row["height"].as_u64().unwrap_or(0).min(4320) as u32,
            title,
        });
    }
    let mut heights: Vec<_> = videos
        .iter()
        .map(|v| v["height"].as_u64().unwrap() as u32)
        .collect();
    heights.sort_unstable();
    heights.dedup();
    let v = videos
        .into_iter()
        .filter(|v| preferred == 0 || v["height"] == preferred)
        .max_by_key(|v| v["height"].as_u64())
        .ok_or(UNSUPPORTED)?;
    let a = formats
        .iter()
        .filter(allowed)
        .filter(|v| v["vcodec"] == "none" && v["acodec"] == "mp4a.40.2")
        .max_by_key(|v| v["tbr"].as_f64().unwrap_or(0.0) as u64)
        .ok_or(UNSUPPORTED)?;
    Ok(Selection::Split(Box::new(Pair {
        video: remote(v)?,
        audio: remote(a)?,
        codec: v["vcodec"].as_str().ok_or(NO_DATA)?.to_owned(),
        height: v["height"].as_u64().unwrap() as u32,
        width: v["width"].as_u64().unwrap() as u32,
        title,
        heights,
    })))
}
pub async fn resolve(lab: &Lab, ep: &str, preferred: u32) -> Result<(Selection, Option<f64>)> {
    let info = metadata(lab.yt.as_deref().ok_or(NO_TOOL)?, "ep", ep).await?;
    Ok((
        select(&info, ep, preferred)?,
        info["duration"].as_f64().filter(|n| *n > 0.0),
    ))
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn never_exposes_a_restricted_or_other_episode() {
        let mut info = json!({
            "extractor_key":"BiliBiliBangumi","id":"778","title":"short sample",
            "formats":[{"url":"https://node.bilivideo.com/file.mp4","protocol":"https","ext":"mp4","height":480}]
        });
        assert!(matches!(
            select(&info, "778", 0),
            Ok(Selection::Combined { .. })
        ));
        assert!(select(&info, "779", 0).is_err());
        assert!(select(&info, "778", 1080).is_err());
        info["formats"][0]["http_headers"] = json!({"Cookie":"private"});
        assert!(select(&info, "778", 0).is_err());
        info["formats"][0]["http_headers"] = json!({});
        info["availability"] = json!("premium_only");
        assert!(select(&info, "778", 0).is_err());
        info["availability"] = json!("public");
        info["formats"][0]["has_drm"] = json!(true);
        assert!(select(&info, "778", 0).is_err());
    }
    #[test]
    fn chooses_only_the_requested_public_height_and_needs_audio() {
        let video = |height| {
            json!({"url":"https://a.bilivideo.com/v","protocol":"https","height":height,"width":640,
            "vcodec":"avc1.4d401e","acodec":"none"})
        };
        let mut data = json!({"id":"5","extractor_key":"BiliBiliBangumi",
            "formats":[video(360),video(480),{"url":"https://b.bilivideo.cn/a","protocol":"https","acodec":"mp4a.40.2","vcodec":"none"}]});
        let Selection::Split(hi) = select(&data, "5", 0).unwrap() else {
            panic!()
        };
        assert_eq!(hi.height, 480);
        let Selection::Split(lo) = select(&data, "5", 360).unwrap() else {
            panic!()
        };
        assert_eq!(lo.height, 360);
        data["formats"].as_array_mut().unwrap().pop();
        assert!(select(&data, "5", 0).is_err());
    }
    #[test]
    fn canonical_ids_only() {
        assert_eq!(
            target("https://www.bilibili.com/bangumi/play/ep779775?share=1").unwrap(),
            ("ep", "779775".to_owned())
        );
        for v in [
            "https://www.bilibili.com.fake.org/bangumi/play/ep1",
            "https://example.com/ss23",
            "md1",
            "--version",
            "ss0",
            "ep1?x",
            "ep1/2",
        ] {
            assert!(target(v).is_err(), "{v}")
        }
    }
}
