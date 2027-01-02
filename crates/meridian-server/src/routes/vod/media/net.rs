//! Fetch validated sources using a per-origin policy. Discovery is not a generic fetch API:
//! redirections, HLS children and DNS answers are independently checked.
use super::{Error, Result, FAILED, INVALID, RESTRICTED};
use reqwest::{
    dns::{Addrs, Name, Resolve, Resolving},
    header, Client, Response,
};
use std::{net::IpAddr, sync::Arc, time::Duration};
use url::{Host, Url};

pub const INVALID_URL: Error = Error(
    "address",
    "需要公开 HTTPS 媒体地址，不能包含用户信息或内网地址。",
);
const BAD_RANGE: Error = Error("range", "来源不支持可靠的分段读取，无法验证拖动。");
const REDIRECT: Error = Error("redirect", "来源跳转到其他站点或重定向过多。");
const TOO_BIG: Error = Error("limit", "来源数据超过大小限制。");
const DENIED_NET: Error = Error(
    "network",
    "连接失败。请检查 HTTPS 证书、网络和代理的地址映射。",
);

fn public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => {
            let [a, b, c, _] = v.octets();
            !(v.is_private()
                || v.is_loopback()
                || v.is_link_local()
                || v.is_documentation()
                || a == 0
                || a >= 224
                || (a == 100 && (64..128).contains(&b))
                || (a == 198 && matches!(b, 18 | 19))
                || (a == 192 && ((b == 0 && c == 0) || (b == 88 && c == 99))))
        }
        IpAddr::V6(v) => {
            let [a, b, ..] = v.segments();
            (0x2000..0x4000).contains(&a)
                && !matches!(a, 0x2002 | 0x3fff)
                && !(a == 0x2001 && (b < 0x200 || b == 0xdb8))
        }
    }
}

// Same narrow TUN exception as the book reader. Never admit a fake-IP
// literal, arbitrary domain or any RFC1918 address, even for these hosts.
fn tunnel(host: &str, ip: IpAddr, extra: &[String], builtin: fn(&str) -> bool) -> bool {
    (matches!(
        host,
        "developer.mozilla.org" | "interactive-examples.mdn.mozilla.net"
    ) || builtin(host)
        || extra.iter().any(|name| name == host))
        && match ip {
            IpAddr::V4(v) => matches!(v.octets(), [198, 18 | 19, ..]),
            IpAddr::V6(v) => matches!(v.segments(), [0x2001, 2, 0, ..]),
        }
}

pub fn tunnel_host(name: &str) -> std::result::Result<String, String> {
    let canon = name.to_ascii_lowercase();
    if canon.len() <= 253
        && canon.split('.').all(|s| {
            !s.is_empty()
                && s.len() <= 63
                && !s.starts_with('-')
                && !s.ends_with('-')
                && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
        })
        && media_url(&format!("https://{canon}")).is_ok_and(|u| u.domain() == Some(&canon))
    {
        return Ok(canon);
    }
    Err("只接受单个完整的 HTTPS 域名，不含协议、端口、路径、IP 或通配符".to_string())
}
struct PublicDns(Arc<[String]>, fn(&str) -> bool);
impl Resolve for PublicDns {
    fn resolve(&self, name: Name) -> Resolving {
        let extra = self.0.clone();
        let builtin = self.1;
        Box::pin(async move {
            let addresses = tokio::net::lookup_host((name.as_str(), 0))
                .await?
                .collect::<Vec<_>>();
            if addresses.is_empty()
                || addresses.iter().any(|addr| {
                    !public(addr.ip()) && !tunnel(name.as_str(), addr.ip(), &extra, builtin)
                })
            {
                return Err("non-public host".into());
            }
            Ok(Box::new(addresses.into_iter()) as Addrs)
        })
    }
}

pub fn media_url(raw: &str) -> Result<Url> {
    if raw.len() > 8192
        || raw
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || c == '\\')
    {
        return Err(INVALID_URL);
    }
    let u = Url::parse(raw).map_err(|_| INVALID_URL)?;
    if u.username() != ""
        || u.password().is_some()
        || u.fragment().is_some()
        || u.scheme() != "https"
        || u.port().is_some()
            && !(u.port() == Some(4483)
                && u.host_str()
                    .is_some_and(|h| h.ends_with(".edge.mountaintoys.cn")))
    {
        return Err(INVALID_URL);
    }
    let valid = match u.host() {
        Some(Host::Domain(h)) => {
            h.contains('.')
                && !h.ends_with('.')
                && ![
                    ".localhost",
                    ".local",
                    ".internal",
                    ".invalid",
                    ".test",
                    ".onion",
                ]
                .iter()
                .any(|v| h.ends_with(v))
        }
        Some(Host::Ipv4(ip)) => public(ip.into()),
        Some(Host::Ipv6(ip)) => public(ip.into()),
        None => false,
    };
    valid.then_some(u).ok_or(INVALID_URL)
}

#[derive(Clone)]
pub struct Remote {
    pub url: Url,
    pub(crate) headers: header::HeaderMap,
    /// Only explicitly approved HTTPS hosts for media redirects and child
    /// resources. The list never comes from a downloaded manifest.
    pub(crate) hosts: Arc<[String]>,
}
impl Remote {
    pub fn new(raw: &str) -> Result<Self> {
        Ok(Self {
            url: media_url(raw)?,
            headers: header::HeaderMap::new(),
            hosts: Arc::default(),
        })
    }
    pub fn relative(&self, reference: &str) -> Result<Self> {
        if reference.is_empty()
            || reference.len() > 8192
            || reference.chars().any(|c| c.is_control() || c == '\\')
        {
            return Err(INVALID_URL);
        }
        let url = self.url.join(reference).map_err(|_| INVALID_URL)?;
        let same = self.url.origin() == url.origin();
        if (!same
            && !(url.scheme() == "https"
                && url.port().is_none()
                && url
                    .domain()
                    .is_some_and(|h| self.hosts.iter().any(|v| v == h))))
            || !url.username().is_empty()
            || url.password().is_some()
            || url.fragment().is_some()
            || url.as_str().len() > 8192
        {
            return Err(REDIRECT);
        }
        Ok(Self {
            url,
            headers: if same {
                self.headers.clone()
            } else {
                header::HeaderMap::new()
            },
            hosts: self.hosts.clone(),
        })
    }
}

pub struct Net {
    client: Client,
    private: Option<url::Origin>,
}

impl Net {
    pub fn new(
        private: Option<url::Origin>,
        extra: Vec<String>,
        builtin: fn(&str) -> bool,
    ) -> std::result::Result<Self, reqwest::Error> {
        let client = Client::builder()
            .user_agent("Meridian-VOD/1.0")
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .referer(false)
            .dns_resolver(Arc::new(PublicDns(extra.into(), builtin)))
            .connect_timeout(Duration::from_secs(8))
            .read_timeout(Duration::from_secs(14))
            .pool_idle_timeout(Duration::from_secs(20))
            .build()?;
        Ok(Self { client, private })
    }
    pub async fn get(&self, remote: &Remote, range: Option<&str>) -> Result<(Remote, Response)> {
        let mut src = remote.clone();
        for _ in 0..4 {
            if src.url.scheme() != "https" && self.private.as_ref() != Some(&src.url.origin()) {
                return Err(INVALID_URL);
            }
            let mut request = self
                .client
                .get(src.url.clone())
                .headers(src.headers.clone())
                .header(header::ACCEPT_ENCODING, "identity");
            if let Some(r) = range {
                if !valid_range(r) {
                    return Err(BAD_RANGE);
                }
                request = request.header(header::RANGE, r)
            }
            let resp = request.send().await.map_err(|_| DENIED_NET)?;
            match resp.status().as_u16() {
                200 | 206 | 416 => return Ok((src, resp)),
                301 | 302 | 303 | 307 | 308 => {
                    src = src.relative(
                        resp.headers()
                            .get(header::LOCATION)
                            .and_then(|v| v.to_str().ok())
                            .ok_or(REDIRECT)?,
                    )?;
                }
                401 | 403 | 451 => return Err(RESTRICTED),
                429 => return Err(Error("rate", "来源请求过于频繁，请稍后再试。")),
                _ => return Err(FAILED),
            }
        }
        Err(REDIRECT)
    }
    pub async fn text(&self, src: &Remote, limit: usize) -> Result<(Remote, String)> {
        let (final_src, resp) = self.get(src, None).await?;
        if resp.status() != 200 {
            return Err(FAILED);
        }
        let text = String::from_utf8(bounded(resp, limit).await?).map_err(|_| INVALID)?;
        Ok((final_src, text))
    }
    /// A bounded read which can be shorter only if it ends exactly at EOF.
    /// A small MP4 often has its entire movie index in this one response.
    pub async fn prefix(&self, src: &Remote, max: usize) -> Result<(Vec<u8>, u64)> {
        if !(1..=2 * 1024 * 1024).contains(&max) {
            return Err(BAD_RANGE);
        }
        let (_, resp) = self.get(src, Some(&format!("bytes=0-{}", max - 1))).await?;
        let total = content_size(&resp)?;
        let length = total.min(max as u64);
        range_total(&resp, 0, length.checked_sub(1).ok_or(BAD_RANGE)?)?;
        let bytes = bounded(resp, length as usize).await?;
        if bytes.len() as u64 != length {
            return Err(BAD_RANGE);
        }
        Ok((bytes, total))
    }
    pub async fn range(&self, src: &Remote, start: u64, len: usize) -> Result<(Vec<u8>, u64)> {
        if len == 0 || len > 2 * 1024 * 1024 {
            return Err(BAD_RANGE);
        }
        let end = start.checked_add(len as u64 - 1).ok_or(BAD_RANGE)?;
        let (_, resp) = self.get(src, Some(&format!("bytes={start}-{end}"))).await?;
        let total = range_total(&resp, start, end)?;
        let bytes = bounded(resp, len).await?;
        if bytes.len() != len {
            return Err(BAD_RANGE);
        }
        Ok((bytes, total))
    }
}

pub fn valid_range(r: &str) -> bool {
    let Some((start, end)) = r.strip_prefix("bytes=").and_then(|s| s.split_once('-')) else {
        return false;
    };
    if r.len() > 47 || !start.bytes().chain(end.bytes()).all(|c| c.is_ascii_digit()) {
        return false;
    }
    match (start.parse::<u64>(), end.parse::<u64>()) {
        (Ok(a), Ok(b)) => a <= b,
        (Ok(_), Err(_)) => end.is_empty(),
        (Err(_), Ok(n)) => start.is_empty() && n > 0,
        _ => false,
    }
}
fn content_size(resp: &Response) -> Result<u64> {
    resp.headers()
        .get(header::CONTENT_RANGE)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.rsplit_once('/'))
        .and_then(|(_, size)| size.parse::<u64>().ok())
        .ok_or(BAD_RANGE)
}
pub fn range_total(resp: &Response, start: u64, end: u64) -> Result<u64> {
    let total = content_size(resp)?;
    let expected = format!("bytes {start}-{end}/{total}");
    if resp.status() != 206
        || total <= end
        || start > end
        || !resp
            .headers()
            .get(header::CONTENT_RANGE)
            .is_some_and(|v| v == expected.as_str())
    {
        return Err(BAD_RANGE);
    }
    Ok(total)
}
pub async fn bounded(mut resp: Response, limit: usize) -> Result<Vec<u8>> {
    if resp.content_length().is_some_and(|n| n > limit as u64) {
        return Err(TOO_BIG);
    }
    let mut out = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|_| FAILED)? {
        if out.len() + chunk.len() > limit {
            return Err(TOO_BIG);
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn origins() {
        for url in [
            "http://example.org/a",
            "https://[::1]/a",
            "https://[::ffff:10.0.0.2]/a",
            "https://198.18.0.1/a",
            "https://u:p@example.org/a",
            "https://123/a",
            "https://127.1/a",
            "https://192.168.0.1/a",
            "https://192.0.2.3/a",
            "https://x.local/a",
            "file:///tmp/a",
            "https://x.net:4545/a",
        ] {
            assert!(media_url(url).is_err(), "{url}")
        }
        let u = Remote::new("https://public.org/a/1.m3u8?x=y").unwrap();
        assert_eq!(u.relative("../b.ts").unwrap().url.path(), "/b.ts");
        for part in [
            "//evil.org/1",
            "http://public.org/a",
            "https://user@public.org/a",
            "https://127.0.0.1/a",
            "file:///z",
        ] {
            assert!(u.relative(part).is_err())
        }
        assert!(!tunnel(
            "not-hongguoduanju.com",
            "198.18.0.4".parse().unwrap(),
            &[],
            |_| false
        ));
        assert!(!tunnel(
            "hongguoduanju.com",
            "192.168.0.1".parse().unwrap(),
            &[],
            |_| false
        ));
    }
    #[test]
    fn approved_cdn_does_not_inherit_origin_headers() {
        let mut endpoint = Remote::new("https://video.example.org/season/a.m3u8").unwrap();
        endpoint.headers.insert(
            header::REFERER,
            "https://video.example.org/".parse().unwrap(),
        );
        endpoint.hosts = vec!["cdn.example.org".to_string()].into();
        let part = endpoint
            .relative("https://cdn.example.org/clip.ts")
            .unwrap();
        assert!(part.headers.is_empty());
        assert!(endpoint
            .relative("/clip.ts")
            .unwrap()
            .headers
            .contains_key(header::REFERER));
        for invalid in [
            "//cdn.example.org.evil.org/v",
            "http://cdn.example.org/v",
            "https://cdn.example.org:447/v",
            "//user@cdn.example.org/v",
        ] {
            assert!(endpoint.relative(invalid).is_err())
        }
    }
    #[test]
    fn exact_tunnel_host_only() {
        for s in [
            "localhost",
            "*.example.org",
            "10.10.1.5",
            "https://example.org",
            "example.org/path",
            "example.org:443",
            "a.local",
            "foo.bar.",
        ] {
            assert!(tunnel_host(s).is_err(), "{s}");
        }
        let extra = [tunnel_host("VoD.Example.org").unwrap()];
        let mapped = "198.18.0.7".parse().unwrap();
        assert!(tunnel("vod.example.org", mapped, &extra, |_| false));
        assert!(!tunnel("sub.vod.example.org", mapped, &extra, |_| false));
        assert!(!tunnel(
            "vod.example.org",
            "127.0.0.1".parse().unwrap(),
            &extra,
            |_| false
        ));
    }
    #[test]
    fn one_range() {
        for v in ["bytes=0-", "bytes=-2", "bytes=1-2"] {
            assert!(valid_range(v))
        }
        for v in [
            "bytes=-",
            "bytes=1-0",
            "bytes=-0",
            "bytes=1-2,4-5",
            "bytes=3-4\n",
            "items=3-5",
            "bytes=111111111111111111111111111111-",
        ] {
            assert!(!valid_range(v))
        }
    }
}
