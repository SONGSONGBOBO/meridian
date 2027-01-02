//! Resolve a catalogue entry to a bounded set of same-session resources.
//! The browser can select only known, numbered assets. No external URL,
//! parser JSON, account or CDN request parameters are returned.
use super::{
    mp4,
    net::{self, Net, Remote},
    Result, EXPIRED, FAILED, INVALID,
};
use axum::{
    body::Body,
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use serde_json::{json, Value};
use std::sync::Arc;

pub enum Asset {
    Manifest(String),
    File {
        src: Arc<Remote>,
        mime: &'static str,
        part: Option<(u64, u64)>,
    },
}
impl Asset {
    fn ext(&self) -> &'static str {
        match self {
            Self::Manifest(_) => "m3u8",
            Self::File {
                mime: "video/mp2t", ..
            } => "ts",
            Self::File {
                mime: "video/webm", ..
            } => "webm",
            Self::File { part: Some(_), .. } => "m4s",
            Self::File { .. } => "mp4",
        }
    }
}
#[derive(Default)]
pub struct Delivery {
    assets: Vec<Asset>,
    pub details: Value,
}
impl Delivery {
    pub fn retained_bytes(&self) -> usize {
        self.assets
            .iter()
            .map(|a| match a {
                Asset::Manifest(s) => s.len() + 64,
                Asset::File { src, .. } => src.url.as_str().len() + 384,
            })
            .sum()
    }
    pub fn hls() -> Self {
        Self {
            assets: vec![Asset::Manifest(String::new())],
            details: Value::Null,
        }
    }
    pub fn push(&mut self, a: Asset) -> String {
        let name = format!("{}.{}", self.assets.len(), a.ext());
        self.assets.push(a);
        name
    }
    pub fn set_master(&mut self, text: String) {
        self.assets[0] = Asset::Manifest(text);
    }
    pub fn extension(&self) -> &'static str {
        self.assets[0].ext()
    }

    pub async fn serve(&self, net: &Net, file: &str, headers: &HeaderMap) -> Result<Response> {
        let (index, _) = file.split_once('.').ok_or(EXPIRED)?;
        let n: usize = index.parse().map_err(|_| EXPIRED)?;
        let asset = self.assets.get(n).ok_or(EXPIRED)?;
        if format!("{n}.{}", asset.ext()) != file {
            return Err(EXPIRED);
        }
        match asset {
            Asset::Manifest(text) => Response::builder()
                .header(header::CONTENT_TYPE, "application/vnd.apple.mpegurl")
                .header(header::CONTENT_LENGTH, text.len())
                .body(Body::from(text.clone()))
                .map_err(|_| FAILED),
            Asset::File { src, mime, part } => {
                let range = match headers.get(header::RANGE) {
                    Some(v) => Some(
                        v.to_str()
                            .ok()
                            .filter(|x| net::valid_range(x))
                            .ok_or(INVALID)?,
                    ),
                    None => None,
                };
                if let Some((offset, len)) = part {
                    let Some((start, end)) = relative_range(range, *len) else {
                        return Ok((
                            StatusCode::RANGE_NOT_SATISFIABLE,
                            [(header::CONTENT_RANGE, format!("bytes */{len}"))],
                        )
                            .into_response());
                    };
                    let first = offset.checked_add(start).ok_or(INVALID)?;
                    let last = offset.checked_add(end).ok_or(INVALID)?;
                    let (_, up) = net.get(src, Some(&format!("bytes={first}-{last}"))).await?;
                    net::range_total(&up, first, last)?;
                    let mut builder = Response::builder()
                        .header(header::CONTENT_TYPE, *mime)
                        .header(header::ACCEPT_RANGES, "bytes")
                        .header(header::CONTENT_LENGTH, last - first + 1);
                    if range.is_some() {
                        builder = builder
                            .status(206)
                            .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{len}"));
                    }
                    return builder
                        .body(Body::from_stream(up.bytes_stream()))
                        .map_err(|_| FAILED);
                }
                let (_, up) = net.get(src, range).await?;
                let mut out = Response::builder()
                    .status(up.status())
                    .header(header::CONTENT_TYPE, *mime);
                for k in [
                    header::ACCEPT_RANGES,
                    header::CONTENT_LENGTH,
                    header::CONTENT_RANGE,
                ] {
                    if let Some(value) = up.headers().get(&k) {
                        out = out.header(k, value)
                    }
                }
                if up.status() == 416 {
                    let mut res = out.body(Body::empty()).map_err(|_| FAILED)?;
                    res.headers_mut().remove(header::CONTENT_LENGTH);
                    return Ok(res);
                }
                // Never forward a login page disguised as a media response.
                if up
                    .headers()
                    .get(header::CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                    .is_some_and(|s| s.starts_with("text/") || s.starts_with("application/json"))
                {
                    return Err(FAILED);
                }
                out.body(Body::from_stream(up.bytes_stream()))
                    .map_err(|_| FAILED)
            }
        }
    }
}
pub fn relative_range(range: Option<&str>, len: u64) -> Option<(u64, u64)> {
    if len == 0 {
        return None;
    }
    let Some(r) = range else {
        return Some((0, len - 1));
    };
    let (a, b) = r.strip_prefix("bytes=")?.split_once('-')?;
    if a.is_empty() {
        let n = b.parse().ok()?;
        return (n > 0).then_some((len.saturating_sub(n), len - 1));
    }
    let start: u64 = a.parse().ok()?;
    let end = if b.is_empty() {
        len - 1
    } else {
        b.parse::<u64>().ok()?.min(len - 1)
    };
    (start <= end).then_some((start, end))
}

pub async fn mp4(net: &Net, src: &Remote) -> Result<Delivery> {
    let (n, duration, audio) = mp4::movie(net, src).await?;
    Ok(Delivery {
        assets: vec![Asset::File {
            src: Arc::new(src.clone()),
            mime: "video/mp4",
            part: None,
        }],
        details: json!({"format":"mp4","engine":"MP4","bytes":n,"range":true,"duration":duration,"audio":audio}),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn relative_fragment_ranges() {
        assert_eq!(relative_range(None, 10), Some((0, 9)));
        assert_eq!(relative_range(Some("bytes=1-"), 10), Some((1, 9)));
        assert_eq!(relative_range(Some("bytes=0-99"), 10), Some((0, 9)));
        assert_eq!(relative_range(Some("bytes=-3"), 10), Some((7, 9)));
        assert_eq!(relative_range(Some("bytes=10-"), 10), None);
    }
}
