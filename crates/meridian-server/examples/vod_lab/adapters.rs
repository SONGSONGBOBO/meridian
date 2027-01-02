//! The lab-only upstream header policy and generated loopback samples.
use super::{
    net::{media_url, Remote, INVALID_URL},
    Result,
};
use reqwest::header;
use url::Url;
fn bili_host(host: &str) -> bool {
    let upos = host
        .strip_suffix(".solseed.cn")
        .is_some_and(|label| label.starts_with("upos-") && !label.contains('.'));
    upos || [".bilivideo.com", ".bilivideo.cn", ".edge.mountaintoys.cn"]
        .iter()
        .any(|tail| host.ends_with(tail))
}
pub fn trusted(host: &str) -> bool {
    host == "hongguoduanju.com" || bili_host(host)
}
impl Remote {
    pub fn bili(raw: &str, context: &serde_json::Value) -> Result<Self> {
        let mut result = Self::new(raw)?;
        if !result.url.host_str().is_some_and(bili_host) {
            return Err(INVALID_URL);
        }
        // Only anonymous, non-sensitive playback context on a recognised
        // provider CDN. Never copy cookies, tokens or arbitrary request fields.
        for (key, name) in [
            (header::USER_AGENT, "User-Agent"),
            (header::REFERER, "Referer"),
        ] {
            if let Some(value) = context[name].as_str() {
                if value.len() > 512 || value.chars().any(char::is_control) {
                    return Err(INVALID_URL);
                }
                if name == "Referer" {
                    let page = media_url(value)?;
                    if !matches!(page.host_str(), Some("www.bilibili.com" | "bilibili.com"))
                        || page.query().is_some()
                    {
                        return Err(INVALID_URL);
                    }
                }
                result
                    .headers
                    .insert(key, value.parse().map_err(|_| INVALID_URL)?);
            }
        }
        Ok(result)
    }

    pub fn fixture(port: u16, name: &str) -> Self {
        // Callers supply program constants, never a client-provided URL.
        let url = Url::parse(&format!("http://127.0.0.1:{port}/samples/{name}"))
            .expect("internal fixture");
        Self {
            url,
            headers: header::HeaderMap::new(),
            hosts: Default::default(),
        }
    }
}
