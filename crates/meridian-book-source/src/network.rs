use crate::{err, Result};
use encoding_rs::{Encoding, GB18030};
use reqwest::{
    dns::{Addrs, Name, Resolve, Resolving},
    header::{HeaderMap, CONTENT_TYPE, LOCATION},
    Client,
};
use std::{net::IpAddr, sync::Arc, time::Duration};
use tokio::sync::{Mutex, Semaphore};
use url::Url;

pub const PAGE_LIMIT: usize = 3 * 1024 * 1024;
pub const IMPORT_LIMIT: usize = 12 * 1024 * 1024;

pub fn url(base: Option<&Url>, value: &str) -> Result<Url> {
    if value.trim().is_empty() || value.len() > 4096 || value.chars().any(char::is_control) {
        return err("地址为空或过长");
    }
    let mut u = match base {
        None => Url::parse(value.trim()),
        Some(b) => b.join(value.trim()),
    }
    .map_err(|_| "地址格式不正确")?;
    u.set_fragment(None);
    let domain = u.domain().ok_or("仅允许公网域名")?.trim_end_matches('.');
    if !matches!(u.scheme(), "http" | "https")
        || u.port().is_some()
        || !u.username().is_empty()
        || u.password().is_some()
        || !domain.contains('.')
        || domain.ends_with(".local")
        || domain.ends_with(".localhost")
        || domain.ends_with(".internal")
        || domain.parse::<IpAddr>().is_ok()
        || u.as_str().len() > 4096
    {
        return err("仅支持标准端口的公开 HTTP(S) 地址");
    }
    if base.is_some_and(|b| b.origin() != u.origin()) {
        return err("书源返回了不同站点的地址");
    }
    Ok(u)
}

// Filter at connection time (including retries), not in a separate DNS probe.
// URL literals are rejected before reqwest, which bypasses DNS for those.
fn public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => {
            let [a, b, c, _] = v.octets();
            !(v.is_private()
                || v.is_link_local()
                || v.is_loopback()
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
                && !(a == 0x2001 && (b < 0x200 || b == 0xdb8))
                && a != 0x3fff
        }
    }
}

struct PublicDns;
// Only the shipped examples may use a local TUN's synthetic IPs. Imported
// rules cannot extend this list, change the port or disable TLS verification.
fn example_host(domain: &str) -> bool {
    matches!(
        domain,
        "zh.wikisource.org" | "www.aozora.gr.jp" | "kaisery.github.io"
    )
}
fn trusted_tunnel(domain: &str, ip: IpAddr) -> bool {
    example_host(domain)
        && match ip {
            IpAddr::V4(v) => matches!(v.octets(), [198, 18 | 19, ..]),
            IpAddr::V6(v) => matches!(v.segments(), [0x2001, 2, 0, ..]),
        }
}
impl Resolve for PublicDns {
    fn resolve(&self, name: Name) -> Resolving {
        Box::pin(async move {
            let addrs = tokio::net::lookup_host((name.as_str(), 0))
                .await?
                .collect::<Vec<_>>();
            if addrs.is_empty()
                || addrs
                    .iter()
                    .any(|a| !public(a.ip()) && !trusted_tunnel(name.as_str(), a.ip()))
            {
                return Err("不允许访问非公网地址".into());
            }
            Ok(Box::new(addrs.into_iter()) as Addrs)
        })
    }
}

pub struct Http {
    client: Client,
    slots: Semaphore,
    lanes: Vec<Mutex<tokio::time::Instant>>,
}

#[derive(Default, Clone)]
pub(crate) struct Options {
    pub reset_session: bool,
    pub cookies: Option<Arc<std::sync::Mutex<Session>>>,
    pub headers: HeaderMap,
    pub interval_ms: u64,
    pub charset: Option<&'static Encoding>,
    pub body: Option<String>,
}

// Only anonymous, in-memory cookies for a single compiled origin. No disk
// persistence, imported Cookie strings or sharing across book sources.
#[derive(Default)]
pub(crate) struct Session(Vec<(String, String, String, Option<std::time::SystemTime>)>);

impl Session {
    fn absorb(&mut self, target: &Url, headers: &HeaderMap) {
        for value in headers.get_all("set-cookie").iter().take(32) {
            if value.as_bytes().len() > 2048 {
                continue;
            }
            let Ok(text) = value.to_str() else { continue };
            let Ok(cookie) = cookie::Cookie::parse(text) else {
                continue;
            };
            if cookie.secure() == Some(true) && target.scheme() != "https" {
                continue;
            }
            if cookie.domain().is_some_and(|d| {
                !target
                    .domain()
                    .is_some_and(|host| host == d || host.ends_with(&format!(".{d}")))
            }) {
                continue;
            }
            let path = cookie
                .path()
                .unwrap_or_else(|| target.path().rsplit_once('/').map_or("", |(dir, _)| dir));
            let name = cookie.name();
            self.0.retain(|(k, _, p, _)| k != name || p != path);
            let until = if let Some(age) = cookie.max_age() {
                if age.whole_seconds() <= 0 {
                    continue;
                }
                Some(
                    std::time::SystemTime::now()
                        + Duration::from_secs(age.whole_seconds().min(86400) as u64),
                )
            } else {
                cookie.expires_datetime().map(std::time::SystemTime::from)
            };
            if self.0.len() < 32 {
                self.0
                    .push((name.into(), cookie.value().into(), path.into(), until));
            }
        }
    }
    fn header(&self, target: &Url) -> String {
        let now = std::time::SystemTime::now();
        self.0
            .iter()
            .filter(|(_, _, p, expiry)| {
                expiry.is_none_or(|e| e > now)
                    && target
                        .path()
                        .strip_prefix(p.as_str())
                        .is_some_and(|suffix| {
                            suffix.is_empty() || suffix.starts_with('/') || p.ends_with('/')
                        })
            })
            .map(|(n, v, _, _)| format!("{n}={v}"))
            .collect::<Vec<_>>()
            .join("; ")
    }
}

pub(crate) struct Response {
    pub url: Url,
    pub data: Vec<u8>,
    pub charset: Option<&'static Encoding>,
}

impl Response {
    pub fn text(self) -> Result<String> {
        let bom = Encoding::for_bom(&self.data).map(|v| v.0);
        let encoding = bom
            .or(self.charset)
            .or_else(|| declared_charset(&self.data));
        let encoding = match encoding {
            Some(enc) => enc,
            None => match String::from_utf8(self.data) {
                Ok(text) => return Ok(text),
                Err(e) => return decode(GB18030, e.as_bytes()),
            },
        };
        decode(encoding, &self.data)
    }
}

fn declared_charset(bytes: &[u8]) -> Option<&'static Encoding> {
    static LABEL: std::sync::LazyLock<regex::bytes::Regex> = std::sync::LazyLock::new(|| {
        regex::bytes::Regex::new(r#"(?i-u)(?:<meta\s+[^>]{0,512}?\bcharset|<\?xml\s+[^>]{0,128}?\bencoding)\s*=\s*["']?\s*([a-z0-9._-]{2,32})"#).unwrap()
    });
    let head = &bytes[..bytes.len().min(4096)];
    if !head.contains(&b'<') {
        return None;
    }
    let hit = LABEL.captures(head)?;
    Encoding::for_label(hit.get(1)?.as_bytes())
}
fn decode(encoding: &'static Encoding, data: &[u8]) -> Result<String> {
    let (text, _, bad) = encoding.decode(data);
    if bad && text.matches('\u{fffd}').count() > 8 {
        return err("无法识别网页编码");
    }
    Ok(text.into_owned())
}

impl Http {
    pub fn new() -> Result<Self> {
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .dns_resolver(Arc::new(PublicDns))
            .user_agent("MeridianBookSource/0.2 (https://github.com/SONGSONGBOBO/meridian)")
            .connect_timeout(Duration::from_secs(6))
            .timeout(Duration::from_secs(16))
            .pool_max_idle_per_host(2)
            .pool_idle_timeout(Duration::from_secs(30))
            .build()
            .map_err(|_| "无法初始化书源网络客户端")?;
        Ok(Self {
            client,
            slots: Semaphore::new(6),
            lanes: (0..128)
                .map(|_| Mutex::new(tokio::time::Instant::now()))
                .collect(),
        })
    }

    pub async fn definitions(&self, address: &str) -> Result<Vec<u8>> {
        let u = url(None, address)?;
        if u.scheme() != "https" {
            return err("订阅地址必须使用 HTTPS");
        }
        Ok(self.fetch(u, &Options::default(), IMPORT_LIMIT).await?.data)
    }

    pub(crate) async fn fetch(
        &self,
        mut target: Url,
        options: &Options,
        limit: usize,
    ) -> Result<Response> {
        if target.domain().is_some_and(example_host) && target.scheme() != "https" {
            return err("内置示例站点需使用 HTTPS");
        }
        use std::hash::{Hash, Hasher};
        let mut h = std::hash::DefaultHasher::new();
        target.domain().hash(&mut h);
        let mut next = self.lanes[(h.finish() % self.lanes.len() as u64) as usize]
            .lock()
            .await;
        let mut post = options.body.as_ref();
        if options.reset_session {
            if let Some(jar) = &options.cookies {
                jar.lock().map_err(|_| "会话失效")?.0.clear();
            }
        }
        let mut retried = false;
        let mut redirects = 0;
        while redirects < 5 {
            tokio::time::sleep_until(*next).await;
            let _permit = self.slots.acquire().await.map_err(|_| "服务已停止")?;
            *next =
                tokio::time::Instant::now() + Duration::from_millis(options.interval_ms.max(300));
            let req = if let Some(body) = post {
                self.client
                    .post(target.clone())
                    .header(CONTENT_TYPE, "application/x-www-form-urlencoded")
                    .body(body.clone())
            } else {
                self.client.get(target.clone())
            };
            let mut req = req
                .headers(options.headers.clone())
                .header("accept-encoding", "gzip");
            if let Some(jar) = &options.cookies {
                let line = jar.lock().map_err(|_| "会话失效")?.header(&target);
                if !line.is_empty() {
                    req = req.header("cookie", line);
                }
            }
            let mut res = match req.send().await {
                Ok(response) => response,
                Err(error)
                    if !retried
                        && post.is_none()
                        && (error.is_connect() || error.is_request() || error.is_timeout()) =>
                {
                    retried = true;
                    *next = (*next).max(tokio::time::Instant::now() + Duration::from_millis(900));
                    continue;
                }
                Err(error) if error.is_timeout() => return err("书源响应超时"),
                Err(_) => return err("无法连接书源，请检查域名、网络或证书"),
            };
            if let Some(jar) = &options.cookies {
                jar.lock()
                    .map_err(|_| "会话失效")?
                    .absorb(&target, res.headers());
            }
            if res.status().is_redirection() {
                redirects += 1;
                let loc = res
                    .headers()
                    .get(LOCATION)
                    .and_then(|v| v.to_str().ok())
                    .ok_or("书源重定向缺少地址")?;
                target = url(Some(&target), loc)?;
                if !matches!(res.status().as_u16(), 307 | 308) {
                    post = None;
                }
                continue;
            }
            if !res.status().is_success() {
                if res.status().as_u16() == 429 {
                    let wait = res
                        .headers()
                        .get("retry-after")
                        .and_then(|v| v.to_str().ok()?.parse::<u64>().ok())
                        .unwrap_or(30)
                        .clamp(1, 300);
                    *next = tokio::time::Instant::now() + Duration::from_secs(wait);
                    return err("网站限制请求频率，请稍后重试");
                }
                return Err(format!("书源返回 HTTP {}", res.status().as_u16()));
            }
            let charset = options.charset.or_else(|| {
                let mime = res.headers().get(CONTENT_TYPE)?.to_str().ok()?;
                mime.split(';').find_map(|field| {
                    let (key, name) = field.trim().split_once('=')?;
                    if key.eq_ignore_ascii_case("charset") {
                        Encoding::for_label(name.trim_matches('"').as_bytes())
                    } else {
                        None
                    }
                })
            });
            if res.content_length().is_some_and(|n| n > limit as u64) {
                return err("书源响应超出大小限制");
            }
            let gzip = match res
                .headers()
                .get("content-encoding")
                .and_then(|v| v.to_str().ok())
            {
                None | Some("identity") => false,
                Some("gzip") => true,
                _ => return err("书源使用了不支持的响应压缩格式"),
            };
            let mut data = vec![];
            while let Some(bytes) = res.chunk().await.map_err(|_| "读取书源响应失败")? {
                if data.len() + bytes.len() > limit {
                    return err("书源响应超出大小限制");
                }
                data.extend_from_slice(&bytes);
            }
            if gzip {
                data = tokio::task::spawn_blocking(move || {
                    use std::io::Read;
                    let mut buf = vec![];
                    flate2::read::MultiGzDecoder::new(&*data)
                        .take(limit as u64 + 1)
                        .read_to_end(&mut buf)
                        .map_err(|_| "解压响应失败")?;
                    if buf.len() > limit {
                        return err("解压后超出响应大小限制");
                    }
                    Ok(buf)
                })
                .await
                .map_err(|_| "解压中断")??;
            }
            return Ok(Response {
                url: target,
                data,
                charset,
            });
        }
        err("书源重定向次数过多")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn charset_from_meta_or_xml_without_a_content_type() {
        for (enc, source, needle) in [
            (
                encoding_rs::SHIFT_JIS,
                r#"<?xml version="1.0" encoding="Shift_JIS"?><p>メロスは激怒した。</p>"#,
                "メロス",
            ),
            (
                encoding_rs::GBK,
                r#"<html><head><meta http-equiv="Content-Type" content="text/html; charset=gb2312"></head><body>中文书籍</body></html>"#,
                "中文书籍",
            ),
            (
                encoding_rs::BIG5,
                r#"<meta charset="Big5"><p>中文書籍</p>"#,
                "中文書籍",
            ),
        ] {
            let data = enc.encode(source).0.into_owned();
            let response = Response {
                data,
                charset: None,
                url: url(None, "https://books.example/").unwrap(),
            };
            assert!(response.text().unwrap().contains(needle));
        }
    }
    #[test]
    fn anonymous_cookies_are_scoped_and_expire() {
        let u = url(None, "https://books.example.org/chapter/1").unwrap();
        let mut a = Session::default();
        let mut headers = HeaderMap::new();
        headers.append(
            "set-cookie",
            "id=demo; Secure; Path=/chapter".parse().unwrap(),
        );
        headers.append(
            "set-cookie",
            "other=value; Domain=another.example.org".parse().unwrap(),
        );
        a.absorb(&u, &headers);
        assert_eq!(a.header(&u), "id=demo");
        assert!(a.header(&u.join("/chapters").unwrap()).is_empty());
        assert!(Session::default().header(&u).is_empty());
        headers.insert(
            "set-cookie",
            "id=demo; Path=/chapter; Max-Age=0".parse().unwrap(),
        );
        a.absorb(&u, &headers);
        assert!(a.header(&u).is_empty());
    }
    #[test]
    fn boundary() {
        assert!(!trusted_tunnel(
            "unknown.org",
            "198.18.0.1".parse().unwrap()
        ));
        assert!(!trusted_tunnel(
            "zh.wikisource.org",
            "127.0.0.1".parse().unwrap()
        ));
        for raw in [
            "http://127.1",
            "http://2130706433",
            "http://localhost",
            "https://192.168.1.1",
            "https://[::1]",
            "https://host.invalid:9999",
            "file:///dev/test",
            "https://a:b@host.com/",
        ] {
            assert!(url(None, raw).is_err(), "{raw}");
        }
        let u = url(None, "https://example.com/books/").unwrap();
        assert!(url(Some(&u), "//other.example/file").is_err());
        assert_eq!(url(Some(&u), "../p#top").unwrap().path(), "/p");
        for ip in [
            "0.0.0.1",
            "127.0.0.1",
            "10.1.2.3",
            "169.254.169.254",
            "::1",
            "::ffff:127.0.0.1",
            "fc00::2",
            "fe80::1",
            "192.0.2.3",
            "100.65.0.1",
            "2001:db8::1",
            "2002:7f00:1::1",
        ] {
            assert!(!public(ip.parse().unwrap()), "{ip}");
        }
        assert!(public("8.8.8.8".parse().unwrap()));
    }

    #[tokio::test]
    async fn staged_http_pipeline_joins_pages_and_rejects_loops() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = server.local_addr().unwrap();
        let mut http = Http::new().unwrap();
        http.client = Client::builder()
            .no_proxy()
            .resolve("site.test", addr)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();
        let fixture = tokio::spawn(async move {
            loop {
                let (mut conn, _) = server.accept().await.unwrap();
                let mut buf = [0; 4096];
                let n = conn.read(&mut buf).await.unwrap();
                let request = String::from_utf8_lossy(&buf[..n]);
                let path = request.split_whitespace().nth(1).unwrap();
                let body=match path {
                    "/s?q=a%26b&p=2"=>"<a href='/info'>测试</a>",
                    "/info"=>"<h1>测试</h1><a href='/toc' class='toc'>章节</a>",
                    "/files"=>"<h1>测试</h1><a href='/novel.txt'>TXT</a>",
                    "/novel.txt"=>"第一章 初见",
                    "/toc"=>"<li><a href='/first'>甲</a></li><a rel=next href='next'>下页</a>",
                    "/next"=>"<li><a href='/first'>重复</a></li><li><a href='/second'>乙</a></li>",
                    "/first"=>"<article>第一段<script>不可信</script><br>句末</article><a rel=next href='more'>下页</a>",
                    "/more"=>"<article>第二段</article>",
                    "/multi"=>r#"<meta property="og:novel:book_name" content="清风"><meta property="og:novel:author" content="作者：山"><li><a href="/chapter1">甲[一]</a></li><select><option value="/multi">1</option><option value="two">2</option><option value="three">3</option></select>"#,
                    "/two"=>"<li><a href='/chapter2'>乙</a></li>",
                    "/three"=>"<li><a href='/chapter3'>丙</a></li>",
                    "/chapter1"=>"<section>甲[一]<br>第一段</section><a href='/part2'>下一页</a>",
                    "/part2"=>"<section>第二段</section><a href='/chapter2'>下一章</a>",
                    "/ending"=>"<section>本章完</section><a href='/go'>下一页</a>",
                    "/go"=>{
                        conn.write_all(b"HTTP/1.1 302 Found\r\nLocation: /chapter2\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await.unwrap();
                        continue;
                    }
                    "/chapter2"=>"<section>绝不能拼入本章</section>",
                    "/json"=>r#"{"data":{"info":{"name":"章节","writer":"甲"},"list":[{"title":"第一章","id":17}]}}"#,
                    "/loop"=>"<article>循环</article><a rel=next href='/loop'>下页</a>",
                    "/empty"=>"<header>只有导航</header>",
                    "/redir"=>{
                        conn.write_all(b"HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await.unwrap();
                        continue;
                    }
                    _=>panic!("unexpected route {path}")
                };
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                conn.write_all(response.as_bytes()).await.unwrap();
            }
        });
        let v = serde_json::json!({
            "bookSourceUrl":"http://site.test","bookSourceName":"离线测试",
            "searchUrl":"/s?q={{key}}&p={{page}}",
            "ruleSearch":{"bookList":"tag.a","name":"text","bookUrl":"href"},
            "ruleBookInfo":{"name":"h1@text","tocUrl":"class.toc@href"},
            "ruleToc":{"chapterList":"li a","chapterName":"text","chapterUrl":"href","nextTocUrl":"a[rel=next]@href"},
            "ruleContent":{"content":"article@html","nextContentUrl":"a[rel=next]@href"}
        });
        let site = Arc::new(crate::Definition::compile(&v).unwrap());
        let hits = site.search(&http, "a&b", 2).await.unwrap();
        let info = site.detail(&http, &hits[0].url).await.unwrap();
        assert_eq!(info.book.title, "测试");
        assert_eq!(info.chapters.len(), 2);
        let body = site.content(&http, &info.chapters[0].url).await.unwrap();
        assert!(
            body.starts_with("第一段") && body.ends_with("第二段") && !body.contains("不可信"),
            "{body}"
        );
        assert!(site
            .content(&http, "/loop")
            .await
            .unwrap_err()
            .contains("循环"));
        assert!(site
            .content(&http, "/empty")
            .await
            .unwrap_err()
            .contains("未匹配"));
        assert!(site.content(&http, "/redir").await.is_err());
        let text=Arc::new(crate::Definition::compile(&serde_json::json!({
            "bookSourceUrl":"http://site.test","bookSourceName":"分页与变量",
            "ruleBookInfo":{"init":r#"@put:{n:"[property$=book_name]@content",a:"[property$=author]@content"}"#,
                "name":"@get:{n}","author":"@get:{a}##作者："},
            "ruleToc":{"chapterList":"li a","chapterName":"text","chapterUrl":"href","nextTocUrl":"option@value"},
            "ruleContent":{"content":"section@textNodes","nextContentUrl":"text.下一页@href||text.下一章@href","replaceRegex":"##{{chapter.title}}"}
        })).unwrap());
        let d = text.detail(&http, "/multi").await.unwrap();
        assert_eq!(d.book.title, "清风");
        assert_eq!(d.book.author, "山");
        assert_eq!(d.chapters.len(), 3);
        let body = text
            .chapter(
                &http,
                &d.chapters[0].url,
                crate::ChapterContext {
                    next: Some(d.chapters[1].url.clone()),
                    chapter: d.chapters[0].title.clone(),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(body, "第一段\n第二段");
        let ctx = || crate::ChapterContext {
            chapter: "终章".into(),
            next: Some("/chapter2".into()),
            ..Default::default()
        };
        assert_eq!(
            text.chapter(&http, "/ending", ctx()).await.unwrap(),
            "本章完"
        );
        assert!(text.chapter(&http, "/go", ctx()).await.is_err());
        let json=Arc::new(crate::Definition::compile(&serde_json::json!({
            "bookSourceUrl":"http://site.test","bookSourceName":"JSON 列表",
            "ruleBookInfo":{"init":"$.data.info","name":"name","author":"writer"},
            "ruleToc":{"init":"$.data","chapterList":"list","chapterName":"title","chapterUrl":"/read/{{$.id}}"},
            "ruleContent":{"content":"$.text"}
        })).unwrap());
        let d = json.detail(&http, "/json").await.unwrap();
        assert_eq!(d.book.author, "甲");
        assert!(d.chapters[0].url.ends_with("/read/17"));
        let file_site = Arc::new(
            crate::Definition::compile(&serde_json::json!({
                "bookSourceUrl":"http://site.test","bookSourceName":"书库","bookSourceType":3,
                "ruleBookInfo":{"name":"h1@text","downloadUrls":"a@href"}
            }))
            .unwrap(),
        );
        let detail = file_site.detail(&http, "/files").await.unwrap();
        assert!(detail.chapters.is_empty());
        assert_eq!(
            file_site.file(&http, &detail.files[0].url).await.unwrap(),
            "第一章 初见".as_bytes()
        );
        fixture.abort();
    }
}
