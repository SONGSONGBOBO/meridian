//! Untrusted subscriptions never get to choose arbitrary host/LAN endpoints.
//! The same checks apply after redirects and when resolving nested HLS resources.
use super::{bad, Result};
use meridian_core::CoreError;
use reqwest::{
    dns::{Addrs, Name, Resolve, Resolving},
    Client, Response,
};
use std::{net::IpAddr, sync::Arc, time::Duration};
use url::{Host, Url};

fn internet(ip: IpAddr) -> bool {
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
                || (a == 198 && (b == 18 || b == 19))
                || (a == 192 && ((b == 0 && c == 0) || (b == 88 && c == 99))))
        }
        IpAddr::V6(v) => {
            let [a, b, ..] = v.segments();
            (0x2000..0x4000).contains(&a)
                && a != 0x2002
                && a != 0x3fff
                && !(a == 0x2001 && (b < 0x200 || b == 0xdb8))
        }
    }
}
struct PublicDns;
impl Resolve for PublicDns {
    fn resolve(&self, name: Name) -> Resolving {
        Box::pin(async move {
            let addrs = tokio::net::lookup_host((name.as_str(), 0))
                .await?
                .collect::<Vec<_>>();
            if addrs.is_empty() || addrs.iter().any(|a| !internet(a.ip())) {
                return Err("内网直播源请由主机指定 IP 地址并单独允许".into());
            }
            Ok(Box::new(addrs.into_iter()) as Addrs)
        })
    }
}
pub(super) fn client() -> Result<Client> {
    Client::builder()
        .no_proxy()
        .referer(false)
        .redirect(reqwest::redirect::Policy::none())
        .user_agent("Meridian-Live/1")
        .connect_timeout(Duration::from_secs(6))
        .read_timeout(Duration::from_secs(16))
        .pool_idle_timeout(Duration::from_secs(30))
        .pool_max_idle_per_host(4)
        .dns_resolver(Arc::new(PublicDns))
        .build()
        .map_err(|_| bad("无法初始化直播网络组件"))
}
pub(super) fn private(u: &Url) -> bool {
    match u.host() {
        Some(Host::Ipv4(ip)) => ip.is_private() || ip.is_loopback(),
        Some(Host::Ipv6(ip)) => ip.is_unique_local() || ip.is_loopback(),
        _ => false,
    }
}
fn allowed_public(u: &Url) -> bool {
    match u.host() {
        Some(Host::Ipv4(ip)) => internet(ip.into()),
        Some(Host::Ipv6(ip)) => internet(ip.into()),
        Some(Host::Domain(s)) => {
            let s = s.trim_end_matches('.');
            s.contains('.')
                && !s.ends_with(".local")
                && !s.ends_with(".localhost")
                && !s.contains('%')
                && !s.ends_with(".internal")
        }
        _ => false,
    }
}
fn base_checks(raw: &str) -> Result<Url> {
    if raw.len() > 8192
        || raw.is_empty()
        || raw
            .chars()
            .any(|c| c.is_control() || c == '\\' || c.is_whitespace())
    {
        return Err(bad("媒体地址为空、过长或含有非法字符"));
    }
    let u = Url::parse(raw).map_err(|_| bad("需要完整的媒体地址"))?;
    if u.host().is_none()
        || !u.username().is_empty()
        || u.password().is_some()
        || u.fragment().is_some()
        || u.port() == Some(0)
    {
        return Err(bad("请使用不含用户信息或片段标记的媒体地址"));
    }
    Ok(u)
}
pub(super) fn http(raw: &str, allow_lan: bool) -> Result<Url> {
    let u = base_checks(raw)?;
    if !matches!(u.scheme(), "http" | "https") {
        return Err(bad("订阅地址必须使用 HTTP 或 HTTPS"));
    }
    if !allowed_public(&u) && !(allow_lan && private(&u)) {
        return Err(bad("该地址不可访问。内网源需在主机明确允许并指定私网 IP"));
    }
    Ok(u)
}
pub(super) fn related(base: &Url, value: &str) -> Result<Url> {
    if value.trim() != value
        || value.is_empty()
        || value.len() > 8192
        || value.contains(['\\', '\n', '\r', '\0'])
    {
        return Err(bad("频道资源地址无效"));
    }
    let next = base.join(value).map_err(|_| bad("无法解析频道资源地址"))?;
    let same = base.origin() == next.origin();
    let u = http(next.as_str(), same && private(base))?;
    if (private(base) && !same) || (base.scheme() == "https" && u.scheme() != "https") {
        return Err(bad("频道资源超出了允许的来源范围"));
    }
    Ok(u)
}
/// Only the host can add native protocol inputs. Do not allow an untrusted
/// downloaded playlist to supply an FFmpeg URL or arbitrary protocol options.
pub(super) fn line(raw: &str, lan: bool, downloaded: Option<&Url>) -> Result<(Url, &'static str)> {
    let raw = raw.trim();
    let cleaned = if raw.starts_with("udp://@") || raw.starts_with("rtp://@") {
        raw.replacen("://@", "://", 1)
    } else {
        raw.to_owned()
    };
    let u = base_checks(&cleaned)?;
    if matches!(u.scheme(), "http" | "https") {
        let u = if let Some(base) = downloaded {
            // A channel entry can point to a public provider independent of
            // the subscription's origin. A private destination must match the
            // explicitly approved LAN origin exactly, including its port.
            http(
                u.as_str(),
                lan && private(base) && base.origin() == u.origin(),
            )?
        } else {
            http(u.as_str(), lan)?
        };
        let path = u.path().to_ascii_lowercase();
        let kind = if path.ends_with(".ts")
            || path.ends_with(".m2ts")
            || path.contains("/udp/")
            || path.contains("/rtp/")
        {
            "ts"
        } else if path.ends_with(".mpd") {
            "dash"
        } else if path.ends_with(".flv") {
            "flv"
        } else if path.ends_with(".m3u8")
            || path.ends_with(".m3u")
            || u.query_pairs().any(|(k, v)| {
                matches!(k.as_ref(), "type" | "format" | "output")
                    && matches!(v.as_ref(), "hls" | "m3u8")
            })
        {
            "hls"
        } else {
            "http"
        };
        return Ok((u, kind));
    }
    if downloaded.is_some() || !lan {
        return Err(bad("原生流协议仅允许主机手工导入并启用内网访问"));
    }
    let host = u.host_str().unwrap_or("").trim_matches(['[', ']']);
    let ip: IpAddr = host
        .parse()
        .map_err(|_| bad("原生流请指定实际的内网 IP 地址"))?;
    let proto = match u.scheme() {
        "udp" | "rtp" => {
            let IpAddr::V4(v) = ip else {
                return Err(bad("当前仅支持 IPv4 组播"));
            };
            let [a, b, c, _] = v.octets();
            if !v.is_multicast()
                || (a == 224 && b == 0 && c == 0)
                || u.port().is_none()
                || !matches!(u.path(), "" | "/")
                || u.query().is_some()
            {
                return Err(bad("请使用组播 IPv4 地址和端口，不要附加 FFmpeg 参数"));
            }
            if u.scheme() == "udp" {
                "udp"
            } else {
                "rtp"
            }
        }
        "rtsp" | "rtmp" | "srt" => {
            if !matches!(ip,IpAddr::V4(v) if v.is_private() || v.is_loopback())
                || u.query().is_some()
                || (u.scheme() == "srt" && u.port().is_none())
            {
                return Err(bad(
                    "原生直播源请使用明确的私网 IPv4 和端口，不支持附加协议选项",
                ));
            }
            match u.scheme() {
                "rtsp" => "rtsp",
                "rtmp" => "rtmp",
                _ => "srt",
            }
        }
        _ => return Err(bad("不支持此直播协议")),
    };
    Ok((u, proto))
}
fn unavailable() -> CoreError {
    CoreError::ToolUnavailable("上游直播源未正常响应，请检查地址或切换线路".into())
}

/// Requests have no device auth, cookies, environment proxy or automatic redirects.
/// Only a validated, single byte range is ever forwarded.
pub(super) async fn fetch(client: &Client, mut url: Url, range: Option<&str>) -> Result<Response> {
    for _ in 0..5 {
        let mut req = client
            .get(url.clone())
            .header("accept-encoding", "identity");
        if let Some(range) = range {
            let ok = range.strip_prefix("bytes=").is_some_and(|v| {
                v.len() <= 41
                    && v.split_once('-').is_some_and(|(a, b)| {
                        (!a.is_empty() || !b.is_empty())
                            && a.bytes().chain(b.bytes()).all(|x| x.is_ascii_digit())
                    })
            });
            if !ok {
                return Err(bad("媒体分段请求无效"));
            }
            req = req.header("range", range);
        }
        let response = req.send().await.map_err(|_| unavailable())?;
        if response.status().is_redirection() {
            let location = response
                .headers()
                .get("location")
                .and_then(|h| h.to_str().ok())
                .ok_or_else(unavailable)?;
            url = related(&url, location)?;
            continue;
        }
        return match response.status().as_u16() {
            200 | 206 | 416 => Ok(response),
            401 | 403 => Err(CoreError::ToolUnavailable(
                "频道源拒绝访问，请在主机检查订阅授权".into(),
            )),
            _ => Err(unavailable()),
        };
    }
    Err(bad("频道源重定向次数过多"))
}
pub(super) async fn read(mut response: Response, limit: usize) -> Result<Vec<u8>> {
    if !response.status().is_success()
        || response.content_length().unwrap_or_default() > limit as u64
    {
        return Err(bad("频道资源无效或超过大小限制"));
    }
    let mut data = Vec::new();
    while let Some(b) = response.chunk().await.map_err(|_| unavailable())? {
        if data.len().saturating_add(b.len()) > limit {
            return Err(bad("频道资源超过大小限制"));
        }
        data.extend_from_slice(&b);
    }
    Ok(data)
}
pub(super) async fn download(client: &Client, url: Url, limit: usize) -> Result<(Url, Vec<u8>)> {
    tokio::time::timeout(Duration::from_secs(25), async {
        let response = fetch(client, url, None).await?;
        let resolved = response.url().clone();
        Ok((resolved, read(response, limit).await?))
    })
    .await
    .map_err(|_| unavailable())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn trust_boundary() {
        let public = http("https://example.com/main/index.m3u8", false).unwrap();
        for s in [
            "//127.0.0.1/x",
            "http://x.example.org/",
            "https://[::ffff:127.0.0.1]/",
            "https://0x7f000001/",
            "https://user:pass@foo.test/",
            "file:///c:/local",
            "https://169.254.169.254/",
        ] {
            assert!(related(&public, s).is_err(), "{s}")
        }
        assert_eq!(
            related(&public, "../v.ts").unwrap().as_str(),
            "https://example.com/v.ts"
        );
        let lan = http("http://192.168.1.5:8888/x", true).unwrap();
        assert!(line("https://provider.example/news.ts", true, Some(&lan)).is_ok());
        assert!(line("http://192.168.1.5:8889/other", true, Some(&lan)).is_err());
        assert!(line("http://192.168.1.5:8888/other", true, Some(&public)).is_err());
        assert!(line("http://provider.example/news.m3u8", false, Some(&public)).is_ok());
        assert!(related(&lan, "/ts").is_ok());
        assert!(related(&lan, "http://192.168.1.6:8888/x").is_err());
        assert!(line("udp://@239.8.8.8:9000", true, None).is_ok());
        for s in [
            "udp://127.0.0.1:99",
            "udp://239.0.0.1:1234?localaddr=1.2.3.4",
            "srt://localhost:1111?mode=listener",
            "rtp://224.0.0.1:1234",
        ] {
            assert!(line(s, true, None).is_err())
        }
        assert!(line("udp://239.8.8.8:9000", true, Some(&public)).is_err());
    }
}
