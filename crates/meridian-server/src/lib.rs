mod assets;
mod discovery;
mod identity;
mod lan;
pub use lan::LanAccess;
mod error;
pub mod groups;
pub mod http;
mod middleware;
mod routes;
#[cfg(feature = "vision-standalone")]
pub mod standalone;
mod sync;
#[cfg(feature = "vision")]
mod vision;

use anyhow::Context;
use meridian_core::models::AccessScope;
use meridian_core::models::ServerMeta;
use meridian_core::platform::share::ShareDeviceStore;
use meridian_core::AppService;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket};
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

/// Cargo debug binaries must never default to an installed application's profile.
#[cfg(debug_assertions)]
pub fn development_dir(component: &str) -> std::path::PathBuf {
    std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(2)
        .expect("server crate lives in crates/meridian-server")
        .join(".dev")
        .join(component)
}

/// Options for an HTTP server instance.
#[derive(Clone, Debug)]
pub struct ServerOptions {
    pub host: String,
    pub port: u16,
    /// Optional bearer/query token. The Tauri shell always generates one.
    pub token: Option<String>,
    /// Optional per-device token store used by the desktop LAN share server.
    pub share_devices: Option<Arc<ShareDeviceStore>>,
    /// Optional override for local/remote access scope. When `None` (normal
    /// operation) loopback peers get full local access and other peers are
    /// restricted to configured remote roots.
    pub access_mode: Option<AccessScope>,
    /// Exact origins allowed to make cross-origin requests (Tauri + Vite dev).
    pub cors_origins: Vec<String>,
}

impl ServerOptions {
    /// A loopback server suitable for embedding in the desktop shell.
    pub fn embedded(token: impl Into<String>) -> Self {
        Self {
            host: "127.0.0.1".to_string(),
            port: 0,
            token: Some(token.into()),
            share_devices: None,
            access_mode: None,
            cors_origins: vec![
                "tauri://localhost".to_string(),
                "http://tauri.localhost".to_string(),
                "https://tauri.localhost".to_string(),
                "http://localhost:1420".to_string(),
                "http://127.0.0.1:1420".to_string(),
            ],
        }
    }
}

pub struct ServerHandle {
    pub lan: Option<LanAccess>,
    pub base_url: String,
    pub port: u16,
    pub token: Option<String>,
    pub meta: ServerMeta,
    shutdown: CancellationToken,
    join: JoinHandle<()>,
    discovery: Option<JoinHandle<()>>,
}

impl ServerHandle {
    /// Stop accepting requests and wait for the server future to finish.
    pub async fn shutdown(self) {
        self.stop(false).await;
    }

    /// Immediately abort the server task and release the listening port,
    /// without waiting for long-lived connections (such as SSE streams) to
    /// close. Used when toggling the desktop LAN share or rebinding it.
    pub async fn abort(self) {
        self.stop(true).await;
    }

    async fn stop(self, abort: bool) {
        if let Some(lan) = &self.lan {
            lan.clear();
        }
        self.shutdown.cancel();
        if abort {
            self.join.abort();
        }
        if let Some(discovery) = self.discovery {
            let _ = discovery.await;
        }
        let _ = self.join.await;
    }
}

fn local_ipv4() -> Option<Ipv4Addr> {
    // A UDP connect performs route selection only; no packet is sent.
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("8.8.8.8:80").ok()?;
    match socket.local_addr().ok()?.ip() {
        IpAddr::V4(ip) if !ip.is_loopback() && !ip.is_unspecified() => Some(ip),
        _ => None,
    }
}

fn is_usable_lan_ipv4(ip: Ipv4Addr) -> bool {
    if ip.is_loopback() || ip.is_unspecified() || ip.is_link_local() {
        return false;
    }
    // Clash/Mihomo synthetic addresses are unreachable from other LAN devices.
    !matches!(ip.octets(), [198, 18 | 19, _, _])
}

fn lan_priority(ip: Ipv4Addr) -> u8 {
    let o = ip.octets();
    if o[0] == 192 && o[1] == 168 {
        0
    } else if o[0] == 10 {
        1
    } else if o[0] == 172 && (16..=31).contains(&o[1]) {
        2
    } else if o[0] == 100 && (64..=127).contains(&o[1]) {
        3
    } else {
        4
    }
}

/// Prefer real LAN adapters over VPN/TUN routes. On Windows `ipconfig` is
/// parsed so machines running Clash/TUN or Tailscale still expose their LAN
/// address for the desktop network-share button.
fn local_ipv4s() -> Vec<Ipv4Addr> {
    let mut ips: Vec<Ipv4Addr> = Vec::new();
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut cmd = std::process::Command::new("ipconfig");
        cmd.stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null());
        cmd.creation_flags(CREATE_NO_WINDOW);
        if let Ok(output) = cmd.output() {
            let text = String::from_utf8_lossy(&output.stdout);
            for line in text.lines() {
                if !line.contains("IPv4") {
                    continue;
                }
                let Some((_, rest)) = line.rsplit_once(':') else {
                    continue;
                };
                let token = rest.split_whitespace().next().unwrap_or("").trim();
                if let Ok(ip) = token.parse::<Ipv4Addr>() {
                    if is_usable_lan_ipv4(ip) && !ips.contains(&ip) {
                        ips.push(ip);
                    }
                }
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        // SAFETY: the OS owns this linked list until freeifaddrs. Check the
        // address family before accessing sockaddr_in, and copy addresses out.
        unsafe {
            let mut head = std::ptr::null_mut();
            if libc::getifaddrs(&mut head) == 0 {
                let mut cursor = head;
                while let Some(entry) = cursor.as_ref() {
                    cursor = entry.ifa_next;
                    let flags = entry.ifa_flags as i32;
                    if flags & libc::IFF_UP == 0
                        || flags & (libc::IFF_LOOPBACK | libc::IFF_POINTOPOINT) != 0
                        || entry.ifa_addr.is_null()
                        || (*entry.ifa_addr).sa_family as i32 != libc::AF_INET
                    {
                        continue;
                    }
                    let addr = &*entry.ifa_addr.cast::<libc::sockaddr_in>();
                    let ip = Ipv4Addr::from(addr.sin_addr.s_addr.to_ne_bytes());
                    if is_usable_lan_ipv4(ip) && !ips.contains(&ip) {
                        ips.push(ip);
                    }
                }
                libc::freeifaddrs(head);
            }
        }
    }
    if let Some(ip) = local_ipv4() {
        if is_usable_lan_ipv4(ip) && !ips.contains(&ip) {
            ips.push(ip);
        }
    }
    ips.sort_by_key(|ip| (lan_priority(*ip), *ip));
    ips
}

/// Recompute addresses when the pairing UI is reopened or the network changes.
pub fn lan_urls(port: u16) -> Vec<String> {
    local_ipv4s()
        .into_iter()
        .map(|ip| format!("http://{ip}:{port}"))
        .collect()
}

fn is_loopback_host(host: &str) -> bool {
    let normalized = host.trim().trim_start_matches('[').trim_end_matches(']');
    normalized.eq_ignore_ascii_case("localhost")
        || normalized
            .parse::<IpAddr>()
            .map(|ip| ip.is_loopback())
            .unwrap_or(false)
}

fn build_meta(host: &str, port: u16, token_required: bool) -> ServerMeta {
    let mut lan_urls = Vec::new();
    let unspecified = host == "0.0.0.0" || host == "::" || host == "[::]";
    if unspecified {
        lan_urls = self::lan_urls(port);
    } else if let Ok(ip) = host.parse::<IpAddr>() {
        if !ip.is_loopback() && !ip.is_unspecified() {
            lan_urls.push(format!("http://{host}:{port}"));
        }
    }
    ServerMeta {
        host: host.to_string(),
        port,
        lan_urls,
        token_required,
    }
}

/// Bind and start a Meridian HTTP server. The server task owns the listener and
/// stops when [`ServerHandle::shutdown`] is called or the runtime exits.
pub async fn spawn_server(
    service: AppService,
    options: ServerOptions,
) -> anyhow::Result<ServerHandle> {
    let token = options.token.filter(|t| !t.is_empty());
    let has_device_tokens = options.share_devices.is_some();
    if token.is_none() && !has_device_tokens && !is_loopback_host(&options.host) {
        anyhow::bail!(
            "绑定非回环地址 {} 时必须设置访问令牌（--token 或 MERIDIAN_TOKEN）",
            options.host
        );
    }
    let listener = TcpListener::bind((options.host.as_str(), options.port))
        .await
        .with_context(|| format!("无法监听 {}:{}", options.host, options.port))?;
    let addr: SocketAddr = listener.local_addr()?;
    let port = addr.port();
    let token_required = token.is_some() || has_device_tokens;
    let meta = build_meta(&options.host, port, token_required);
    let base_host = if options.host == "0.0.0.0" || options.host == "::" || options.host == "[::]" {
        "127.0.0.1".to_string()
    } else {
        options.host.clone()
    };
    let base_url = format!("http://{base_host}:{port}");
    let lan = options
        .share_devices
        .as_ref()
        .map(|store| LanAccess::new(service.clone(), store.clone()));
    let app = http::build_router(
        service.clone(),
        token.clone(),
        options.share_devices.clone(),
        options.access_mode,
        meta.clone(),
        options.cors_origins,
    );
    let app = if let Some(lan) = &lan {
        app.merge(lan.routes())
    } else {
        app
    };
    let shutdown = CancellationToken::new();
    if let Some(devices) = options.share_devices {
        sync::start(&service, devices, shutdown.clone()).await?;
    }
    let discovery = discovery::spawn(&service, has_device_tokens, addr, &shutdown);
    let shutdown_wait = shutdown.clone();
    let join = tokio::spawn(async move {
        // Withdraw the advertisement even if serving ends unexpectedly.
        let _cancel_on_exit = shutdown_wait.clone().drop_guard();
        let result = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .with_graceful_shutdown(async move {
            shutdown_wait.cancelled().await;
        })
        .await;
        if let Err(error) = result {
            tracing::error!(%error, "meridian HTTP server stopped unexpectedly");
        }
    });
    Ok(ServerHandle {
        lan,
        base_url,
        port,
        token,
        meta,
        shutdown,
        join,
        discovery,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn usable_lan_ipv4_filters_loopback_link_local_and_tun_fake_ips() {
        assert!(is_usable_lan_ipv4(Ipv4Addr::new(192, 168, 8, 243)));
        assert!(is_usable_lan_ipv4(Ipv4Addr::new(100, 103, 100, 117)));
        assert!(!is_usable_lan_ipv4(Ipv4Addr::new(127, 0, 0, 1)));
        assert!(!is_usable_lan_ipv4(Ipv4Addr::new(169, 254, 1, 2)));
        assert!(!is_usable_lan_ipv4(Ipv4Addr::new(198, 18, 0, 1)));
        assert!(!is_usable_lan_ipv4(Ipv4Addr::new(198, 19, 0, 1)));
        assert!(
            lan_priority(Ipv4Addr::new(192, 168, 1, 2))
                < lan_priority(Ipv4Addr::new(100, 100, 1, 2))
        );
    }
}
