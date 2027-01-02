use super::{
    net::{Net, Remote},
    Error, Result, FAILED, RESTRICTED, UNSUPPORTED,
};
const INDEX: Error = Error("index", "媒体索引不完整，无法确认分段位置。");
pub fn integer(b: &[u8], pos: usize, n: usize) -> Result<u64> {
    let data = b.get(pos..pos + n).ok_or(INDEX)?;
    Ok(data.iter().fold(0, |v, &byte| v << 8 | u64::from(byte)))
}
struct IndexReader<'a> {
    net: &'a Net,
    src: &'a Remote,
    head: Vec<u8>,
    size: u64,
}
impl IndexReader<'_> {
    async fn read(&self, offset: u64, length: usize) -> Result<std::borrow::Cow<'_, [u8]>> {
        if length == 0 || length as u64 > self.size.saturating_sub(offset) {
            return Err(INDEX);
        }
        if offset + length as u64 <= self.head.len() as u64 {
            let start = offset as usize;
            return Ok(self.head[start..start + length].into());
        }
        let (bytes, total) = self.net.range(self.src, offset, length).await?;
        if total != self.size {
            return Err(FAILED);
        }
        Ok(bytes.into())
    }
}
// Reuse the first block for ftyp, optional padding and a fast-start moov.
// When moov follows a large mdat payload we jump directly to the index.
// Use the duration of the *available* file, not a listing's full runtime.
pub async fn movie(net: &Net, src: &Remote) -> Result<(u64, Option<f64>, Option<bool>)> {
    let (head, n) = net.prefix(src, 64 * 1024).await?;
    let reader = IndexReader {
        net,
        src,
        head,
        size: n,
    };
    let mut pos = 0;
    for index in 0..20 {
        let header = reader.read(pos, 8).await?;
        let tag = &header[4..8];
        if index == 0 && tag != b"ftyp" {
            return Err(UNSUPPORTED);
        }
        let mut size = integer(&header, 0, 4)?;
        let mut skip = 8;
        if size == 1 {
            let more = reader.read(pos + 8, 8).await?;
            size = integer(&more, 0, 8)?;
            skip = 16
        }
        if size < skip || size > n.saturating_sub(pos) {
            return Err(INDEX);
        }
        if tag == b"moov" {
            let full = size - skip;
            let moov = reader
                .read(pos + skip, full.min(2 * 1024 * 1024) as usize)
                .await?;
            if moov
                .windows(4)
                .any(|tag| matches!(tag, b"pssh" | b"encv" | b"enca" | b"sinf"))
            {
                return Err(RESTRICTED);
            }
            let duration = movie_duration(&moov)?;
            let complete = full == moov.len() as u64;
            if complete && !moov.windows(4).any(|v| v == b"vide") {
                return Err(UNSUPPORTED);
            }
            let audio = complete.then(|| moov.windows(4).any(|v| v == b"soun"));
            return Ok((n, duration, audio));
        }
        pos += size;
    }
    Err(INDEX)
}
fn movie_duration(moov: &[u8]) -> Result<Option<f64>> {
    let mut p = 0;
    while p + 8 <= moov.len() {
        let len = integer(moov, p, 4)? as usize;
        if len < 8 || len > moov.len() - p {
            return Err(INDEX);
        }
        if &moov[p + 4..p + 8] == b"mvhd" {
            let body = &moov[p + 8..p + len];
            let width = match body.first() {
                Some(0) => 4,
                Some(1) => 8,
                _ => return Err(INDEX),
            };
            let scale = integer(body, 4 + width * 2, 4)?;
            let duration = integer(body, 8 + width * 2, width)?;
            if scale == 0 {
                return Err(INDEX);
            }
            return Ok((duration > 0 && duration < scale * 86400)
                .then_some(duration as f64 / scale as f64));
        }
        p += len
    }
    Err(INDEX)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        http::{HeaderMap, StatusCode},
        response::IntoResponse,
        routing::get,
        Router,
    };
    use std::sync::{Arc, Mutex};

    fn file(tail: bool) -> Vec<u8> {
        let mut b = Vec::from(&b"\0\0\0\x10ftypisom0000"[..]);
        if tail {
            // 128 KiB mdat with an extended size. The probe skips its payload.
            b.extend_from_slice(b"\0\0\0\x01mdat");
            b.extend_from_slice(&131072u64.to_be_bytes());
            b.resize(16 + 131072, 0);
        }
        b.extend_from_slice(b"\0\0\0,moov\0\0\0\x1cmvhd");
        b.extend_from_slice(&[0; 12]);
        b.extend_from_slice(&1000u32.to_be_bytes());
        b.extend_from_slice(&12500u32.to_be_bytes());
        b.extend_from_slice(b"videsoun");
        b
    }
    async fn probe(
        bytes: Vec<u8>,
        change_size: bool,
        truncate: bool,
    ) -> (Result<(u64, Option<f64>, Option<bool>)>, Vec<String>) {
        let events = Arc::new(Mutex::new(Vec::new()));
        let log = events.clone();
        let bytes = Arc::new(bytes);
        let app = Router::new().route(
            "/test.mp4",
            get(move |headers: HeaderMap| {
                let bytes = bytes.clone();
                let log = log.clone();
                async move {
                    let key = headers["range"].to_str().unwrap();
                    log.lock().unwrap().push(key.to_string());
                    let (from, to) = key.strip_prefix("bytes=").unwrap().split_once('-').unwrap();
                    let first = from.parse::<usize>().unwrap();
                    let last = to.parse::<usize>().unwrap().min(bytes.len() - 1);
                    let size = bytes.len() + usize::from(change_size && first != 0);
                    let range = format!("bytes {first}-{last}/{size}");
                    let end = last + usize::from(!truncate);
                    (
                        StatusCode::PARTIAL_CONTENT,
                        [("content-range", range)],
                        bytes[first..end].to_vec(),
                    )
                        .into_response()
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = url::Url::parse(&format!(
            "http://{}/test.mp4",
            listener.local_addr().unwrap()
        ))
        .unwrap();
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let net = Net::new(Some(url.origin()), vec![], |_| false).unwrap();
        let info = movie(
            &net,
            &Remote {
                url,
                headers: Default::default(),
                hosts: Default::default(),
            },
        )
        .await;
        task.abort();
        let ranges = events.lock().unwrap().clone();
        (info, ranges)
    }
    #[tokio::test]
    async fn fast_start_uses_one_request_and_tail_index_does_not_scan_media() {
        let (fast, requests) = probe(file(false), false, false).await;
        assert_eq!(fast.unwrap(), (60, Some(12.5), Some(true)));
        assert_eq!(requests, ["bytes=0-65535"]);
        let (tail, requests) = probe(file(true), false, false).await;
        assert_eq!(tail.unwrap(), (131132, Some(12.5), Some(true)));
        assert_eq!(
            requests,
            [
                "bytes=0-65535",
                "bytes=131088-131095",
                "bytes=131096-131131"
            ]
        );
    }
    #[tokio::test]
    async fn short_bodies_and_changed_size_fail_closed() {
        assert!(probe(file(false), false, true).await.0.is_err());
        assert!(probe(file(true), true, false).await.0.is_err());
        assert!(probe(vec![0; 4], false, false).await.0.is_err());
    }
}
