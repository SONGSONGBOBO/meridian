use crate::{Identity, Result};
use async_imap::{
    imap_proto::{Response, Status},
    Client, Session,
};
use lettre::{
    transport::smtp::{
        authentication::Credentials,
        client::{Tls, TlsParameters},
        Error as SmtpError,
    },
    AsyncSmtpTransport, AsyncTransport, Tokio1Executor,
};
use std::{sync::Arc, time::Duration};
use tokio::{net::TcpStream, time::timeout};
use tokio_rustls::{
    rustls::{self, pki_types::ServerName},
    TlsConnector,
};

pub(crate) trait Socket:
    tokio::io::AsyncRead + tokio::io::AsyncWrite + Send + Unpin + std::fmt::Debug
{
}
impl<T: tokio::io::AsyncRead + tokio::io::AsyncWrite + Send + Unpin + std::fmt::Debug> Socket
    for T
{
}
pub(crate) type Imap = Session<Box<dyn Socket>>;
pub(crate) const TIMEOUT: Duration = Duration::from_secs(20);
const UNKNOWN: &str = "未收到完整发件确认，结果待核实。请先查看网页端已发送记录，避免重复发送。";
const IMAP_AUTH: &str = "收件认证被拒，请检查凭据、IMAP 开关及企业访问策略";
const SMTP_AUTH: &str = "发件认证被拒，请检查凭据、SMTP 开关及企业访问策略";

/// Custom ports are allowed. The UI cannot select plaintext or supply trust anchors.
#[derive(Default)]
pub(crate) struct Transport {
    #[cfg(test)]
    pub(crate) fixture: Option<(u16, u16, Vec<u8>)>,
}

pub(crate) fn imap_error(err: async_imap::error::Error) -> &'static str {
    use async_imap::error::Error;
    match err {
        Error::Io(_) | Error::ConnectionLost => "收件连接中断，请刷新后重试",
        Error::No(s) if s.to_ascii_lowercase().contains("unsafe login") => {
            "服务商限制了客户端登录，请在网页版检查安全提醒及客户端授权"
        }
        Error::No(_) | Error::Bad(_) => "收件服务器拒绝操作，请检查文件夹和访问权限",
        _ => "无法解析收件服务器响应",
    }
}

fn smtp_error(err: SmtpError, sending: bool) -> &'static str {
    if err.is_tls() {
        return "发件服务器 TLS 验证失败，请检查域名和证书";
    }
    match err.status().map(u16::from) {
        Some(530 | 534 | 535 | 538) => SMTP_AUTH,
        Some(400..=499) => "发件服务暂不可用或请求受限，请稍后再试",
        Some(_) if sending => "发件服务器拒绝提交，请检查收件地址和附件大小",
        Some(_) => SMTP_AUTH,
        None if sending => UNKNOWN,
        None => "无法连接或验证发件服务器，请检查网络、域名和 SMTP 权限",
    }
}

/// Diagnostic for the built-in directory only. Stops before authentication.
pub async fn check_greeting(provider_id: &str, incoming: bool) -> Result<()> {
    use tokio::io::AsyncReadExt;
    let p = crate::provider(provider_id)?;
    if p.id == "custom" {
        return Err("仅支持预设");
    }
    let (domain, port) = if incoming {
        (p.imap, 993)
    } else {
        (p.smtp, 465)
    };
    timeout(Duration::from_secs(12), async {
        let mut stream = Transport::default().connect(domain, port, false).await?;
        let expected: &[u8] = if incoming { b"* OK" } else { b"220" };
        let mut prefix = vec![0; expected.len()];
        stream
            .read_exact(&mut prefix)
            .await
            .map_err(|_| "未收到服务器欢迎信息")?;
        if !prefix.eq_ignore_ascii_case(expected) {
            return Err("协议不匹配");
        }
        Ok(())
    })
    .await
    .map_err(|_| "连接超时")?
}

impl Transport {
    async fn connect(&self, domain: &str, port: u16, upgrade: bool) -> Result<Box<dyn Socket>> {
        let mut roots = rustls::RootCertStore::empty();
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        #[cfg(test)]
        let port = if let Some((port, _, der)) = &self.fixture {
            roots.add(der.clone().into()).unwrap();
            *port
        } else {
            port
        };
        // Match the workspace's rustls provider and lettre's tokio1-rustls-tls backend.
        #[allow(deprecated)]
        let ring = rustls::crypto::ring::default_provider();
        let config = rustls::ClientConfig::builder_with_provider(Arc::new(ring))
            .with_safe_default_protocol_versions()
            .map_err(|_| "无法初始化 TLS")?
            .with_root_certificates(roots)
            .with_no_client_auth();
        let tls = TlsConnector::from(Arc::new(config));
        let host = ServerName::try_from(domain.to_owned()).map_err(|_| "收件服务器域名错误")?;
        let peer = domain;
        #[cfg(test)]
        let peer = if self.fixture.is_some() {
            "127.0.0.1"
        } else {
            peer
        };
        let socket = TcpStream::connect((peer, port))
            .await
            .map_err(|_| "无法连接邮件服务器，请检查网络和域名")?;
        let socket = if upgrade {
            let mut raw = Client::new(socket);
            let greeting = raw
                .read_response()
                .await
                .ok()
                .flatten()
                .ok_or("收件服务未响应")?;
            if !matches!(
                greeting.parsed(),
                Response::Data {
                    status: Status::Ok,
                    ..
                }
            ) {
                return Err("收件服务暂时不可用");
            }
            raw.run_command_and_check_ok("STARTTLS", None)
                .await
                .map_err(|_| "收件服务器拒绝 STARTTLS，未提交凭据")?;
            raw.into_inner()
        } else {
            socket
        };
        // The public 139 and Sina IMAP services negotiate TLS 1.2 suites
        // available in the OS stack. Select before connecting, never downgrade
        // in response to a certificate error.
        let native = matches!(
            domain,
            "imap.139.com"
                | "imap.sina.cn"
                | "imap.sina.com"
                | "imap.vip.sina.com"
                | "imap.vip.sina.cn"
        );
        #[cfg(test)]
        let native = native && self.fixture.is_none();
        if native {
            use tokio_native_tls::native_tls::{Protocol, TlsConnector as Native};
            let config = Native::builder()
                .min_protocol_version(Some(Protocol::Tlsv12))
                .build()
                .map_err(|_| "无法初始化系统 TLS")?;
            let stream = tokio_native_tls::TlsConnector::from(config)
                .connect(domain, socket)
                .await
                .map_err(|_| "系统 TLS 连接失败，请检查域名和证书")?;
            return Ok(Box::new(stream));
        }
        let stream = tls
            .connect(host, socket)
            .await
            .map_err(|_| "邮件服务器 TLS 验证失败，请检查域名和证书")?;
        Ok(Box::new(stream))
    }

    async fn login(&self, account: &Identity, password: &str) -> Result<Imap> {
        let port = account.custom.as_ref().map_or(993, |c| c.imap_port);
        let upgrade = account.custom.as_ref().is_some_and(|c| c.imap_starttls);
        let mut client = Client::new(self.connect(&account.imap, port, upgrade).await?);
        if !upgrade {
            let greeting = client
                .read_response()
                .await
                .ok()
                .flatten()
                .ok_or("收件服务未响应")?;
            if !matches!(
                greeting.parsed(),
                Response::Data {
                    status: Status::Ok,
                    ..
                }
            ) {
                return Err("收件服务暂时不可用");
            }
        }
        let mut session =
            client
                .login(account.username(), password)
                .await
                .map_err(|(err, _)| {
                    if matches!(
                        err,
                        async_imap::error::Error::No(_) | async_imap::error::Error::Bad(_)
                    ) {
                        IMAP_AUTH
                    } else {
                        imap_error(err)
                    }
                })?;
        if account.identify() {
            session
                .id([
                    ("name", Some("Meridian")),
                    ("version", Some(env!("CARGO_PKG_VERSION"))),
                    ("vendor", Some("Meridian Contributors")),
                ])
                .await
                .map_err(|_| "网易邮箱未接受客户端身份声明，请检查服务商和登录权限")?;
        }
        Ok(session)
    }

    pub(crate) async fn imap(&self, account: &Identity, password: &str) -> Result<Imap> {
        timeout(TIMEOUT, self.login(account, password))
            .await
            .map_err(|_| "收件连接超时")?
    }

    pub(crate) async fn check_imap(&self, account: &Identity, password: &str) -> Result<Imap> {
        let mut session = self.imap(account, password).await?;
        // Login alone does not prove the client can actually open a folder.
        let folder = timeout(TIMEOUT, session.examine("INBOX"))
            .await
            .map_err(|_| "打开收件箱超时")?
            .map_err(imap_error)?;
        if folder.uid_validity.unwrap_or(0) == 0 {
            return Err("收件服务器未返回有效的文件夹标识");
        }
        Ok(session)
    }

    fn smtp(
        &self,
        account: &Identity,
        password: &str,
    ) -> Result<AsyncSmtpTransport<Tokio1Executor>> {
        let tls = TlsParameters::builder(account.smtp.clone());
        let port = account.custom.as_ref().map_or(465, |c| c.smtp_port);
        #[cfg(test)]
        let (tls, port) = if let Some((_, port, der)) = &self.fixture {
            let cert = lettre::transport::smtp::client::Certificate::from_der(der.clone()).unwrap();
            (tls.add_root_certificate(cert), *port)
        } else {
            (tls, port)
        };
        let tls = tls.build().map_err(|_| "无法初始化发件服务器 TLS")?;
        let peer = account.smtp.as_str();
        #[cfg(test)]
        let peer = if self.fixture.is_some() {
            "127.0.0.1"
        } else {
            peer
        };
        Ok(AsyncSmtpTransport::<Tokio1Executor>::relay(peer)
            .map_err(|_| "发件服务器配置无效")?
            .port(port)
            .tls(
                if account.custom.as_ref().is_some_and(|c| c.smtp_starttls) {
                    Tls::Required(tls)
                } else {
                    Tls::Wrapper(tls)
                },
            )
            .credentials(Credentials::new(
                account.username().to_owned(),
                password.to_owned(),
            ))
            .timeout(Some(TIMEOUT))
            .build())
    }

    pub(crate) async fn check_smtp(&self, account: &Identity, password: &str) -> Result<()> {
        let smtp = self.smtp(account, password)?;
        match timeout(TIMEOUT, smtp.test_connection()).await {
            Ok(Ok(true)) => Ok(()),
            Ok(Ok(false)) => Err("发件服务器未确认连接"),
            Ok(Err(err)) => Err(smtp_error(err, false)),
            Err(_) => Err("发件连接超时"),
        }
    }

    pub(crate) async fn send(
        &self,
        account: &Identity,
        password: &str,
        message: lettre::Message,
    ) -> Result<()> {
        let smtp = self.smtp(account, password)?;
        // Never retry an ambiguous DATA acknowledgement, including a lost QUIT.
        let reply = timeout(Duration::from_secs(120), smtp.send(message))
            .await
            .map_err(|_| UNKNOWN)?
            .map_err(|err| smtp_error(err, true))?;
        if !reply.is_positive() {
            return Err(UNKNOWN);
        }
        Ok(())
    }
}
