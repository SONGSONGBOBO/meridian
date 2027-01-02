//! Provider transport. A catalog cannot send playback requests to an arbitrary URL.
use super::{bad, Result};
use meridian_core::CoreError;
use reqwest::{
    dns::{Addrs, Name, Resolve, Resolving},
    Client, Response, Url,
};
use std::{net::IpAddr, sync::Arc, time::Duration};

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
struct Resolver;
impl Resolve for Resolver {
    fn resolve(&self, name: Name) -> Resolving {
        Box::pin(async move {
            let all = tokio::net::lookup_host((name.as_str(), 0))
                .await?
                .collect::<Vec<_>>();
            if all.is_empty() || all.iter().any(|a| !internet(a.ip())) {
                return Err("仅允许公网域名；内网服务器请由主机明确指定 IP".into());
            }
            Ok(Box::new(all.into_iter()) as Addrs)
        })
    }
}
pub(super) fn client() -> Result<Client> {
    Client::builder()
        .user_agent("Meridian-Music/1")
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .referer(false)
        .connect_timeout(Duration::from_secs(5))
        .read_timeout(Duration::from_secs(20))
        .dns_resolver(Arc::new(Resolver))
        .pool_max_idle_per_host(3)
        .build()
        .map_err(|_| bad("音乐网络组件初始化失败"))
}
fn local(u: &Url) -> bool {
    match u.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback() || ip.is_private(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback() || ip.is_unique_local(),
        _ => false,
    }
}
pub(super) fn endpoint(raw: &str) -> Result<Url> {
    if raw.len() > 1800 {
        return Err(bad("地址过长"));
    }
    let u = Url::parse(raw.trim()).map_err(|_| bad("请输入完整的音乐源地址"))?;
    if u.query().is_some()
        || u.fragment().is_some()
        || !u.username().is_empty()
        || u.password().is_some()
        || !(u.scheme() == "https" || u.scheme() == "http" && local(&u))
        || u.host().is_none()
    {
        return Err(bad(
            "应使用不含账号与查询参数的 HTTPS 地址，内网 IP 可用 HTTP",
        ));
    }
    match u.host() {
        Some(url::Host::Ipv4(ip)) if !(local(&u) || internet(ip.into())) => {
            Err(bad("该 IP 地址不可用"))
        }
        Some(url::Host::Ipv6(ip)) if !(local(&u) || internet(ip.into())) => {
            Err(bad("该 IP 地址不可用"))
        }
        _ => Ok(u),
    }
}
pub(super) fn resource(base: &Url, raw: &str, jamendo: bool) -> Result<Url> {
    if raw.is_empty() || raw.len() > 4096 {
        return Err(bad("来源未提供有效的媒体地址"));
    }
    let url = base.join(raw).map_err(|_| bad("音频地址不正确"))?;
    let same = base.origin() == url.origin();
    let cdn = jamendo
        && url.scheme() == "https"
        && url.port().is_none()
        && url
            .domain()
            .is_some_and(|v| v.ends_with(".jamendo.com") || v.ends_with(".jamendo.net"));
    if !(same || cdn)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err(CoreError::forbidden("该媒体地址超出已配置的音乐源"));
    }
    Ok(url)
}
fn unavailable() -> CoreError {
    CoreError::ToolUnavailable("连接音乐源失败，请检查地址或稍后重试".into())
}
pub(super) async fn get(
    client: &Client,
    mut url: Url,
    jamendo: bool,
    range: Option<&str>,
    validator: Option<&str>,
) -> Result<Response> {
    let base = url.clone();
    for _ in 0..4 {
        let mut r = client.get(url.clone());
        if let Some(value) = range {
            r = r.header("range", value)
        }
        if let Some(v) = validator {
            r = r.header("if-range", v)
        }
        let res = r.send().await.map_err(|_| unavailable())?;
        if res.status().is_redirection() {
            let next = res
                .headers()
                .get("location")
                .and_then(|v| v.to_str().ok())
                .ok_or_else(unavailable)?;
            let target = url.join(next).map_err(|_| unavailable())?;
            url = resource(&base, target.as_str(), jamendo)?;
            continue;
        }
        return match res.status().as_u16() {
            200 | 206 | 416 => Ok(res),
            401 | 403 => Err(CoreError::forbidden(
                "来源拒绝访问，请在主机检查授权或下载许可",
            )),
            404 => Err(CoreError::not_found("音乐源未找到该内容")),
            429 => Err(CoreError::ToolUnavailable(
                "音乐源请求过于频繁，请稍后重试".into(),
            )),
            _ => Err(unavailable()),
        };
    }
    Err(bad("音乐源重定向过多"))
}
pub(super) async fn bounded(mut response: Response, max: usize) -> Result<Vec<u8>> {
    let too_big = || bad("返回的数据超出音乐源限制");
    if !response.status().is_success() || response.content_length().is_some_and(|v| v > max as u64)
    {
        return Err(too_big());
    }
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| unavailable())? {
        if data.len() + chunk.len() > max {
            return Err(too_big());
        }
        data.extend_from_slice(&chunk);
    }
    Ok(data)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn origin_and_routes_are_closed() {
        let base = endpoint("http://127.0.0.1:8789/catalog.json").unwrap();
        assert!(resource(&base, "/music/test.wav", false).is_ok());
        for next in [
            "//other.invalid/x",
            "file:///C:/secret",
            "http://u:p@127.0.0.1:8789/",
            "http://127.0.0.1:90/",
        ] {
            assert!(resource(&base, next, false).is_err(), "{next}")
        }
        for url in [
            "https://login@host.invalid",
            "https://host.invalid/path?key=test",
            "http://outside.invalid/",
            "http://169.254.169.254/path",
            "https://[::ffff:127.0.0.1]/",
        ] {
            assert!(endpoint(url).is_err(), "{url}")
        }
        assert!(resource(&base, "https://storage.jamendo.com.invalid/x", true).is_err());
    }
}
