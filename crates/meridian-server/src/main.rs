use clap::Parser;
#[cfg(not(feature = "vision-standalone"))]
use meridian_core::config::CoreConfig;
#[cfg(not(feature = "vision-standalone"))]
use meridian_core::AppService;
#[cfg(feature = "vision-standalone")]
use meridian_server::standalone;
#[cfg(not(feature = "vision-standalone"))]
use meridian_server::{spawn_server, ServerOptions};
use std::path::PathBuf;

const DEFAULT_PORT: u16 = if cfg!(debug_assertions) { 19001 } else { 9001 };

#[cfg(not(feature = "vision-standalone"))]
fn default_root() -> PathBuf {
    #[cfg(debug_assertions)]
    return meridian_server::development_dir("server").join("share");
    #[cfg(not(debug_assertions))]
    PathBuf::from(".")
}

#[cfg(not(feature = "vision-standalone"))]
#[derive(Parser, Debug)]
#[command(
    name = "meridian-server",
    version,
    about = "Meridian — 文件、媒体与工具集成的本地工作台"
)]
struct Args {
    /// Directory exposed by the file browser (all access is confined to it).
    #[arg(long, default_value_os_t = default_root())]
    #[cfg_attr(not(debug_assertions), arg(env = "MERIDIAN_ROOT"))]
    root: PathBuf,
    /// Defaults to LAN when an access token is provided, otherwise loopback.
    #[arg(long)]
    #[cfg_attr(not(debug_assertions), arg(env = "MERIDIAN_HOST"))]
    host: Option<String>,
    /// TCP port (0 asks the OS for a free port).
    #[arg(long, default_value_t = DEFAULT_PORT)]
    #[cfg_attr(not(debug_assertions), arg(env = "MERIDIAN_PORT"))]
    port: u16,
    /// Private data directory for SQLite and runtime state. Must be outside the shared root.
    /// Defaults to the current user's application-data directory.
    #[arg(long)]
    #[cfg_attr(not(debug_assertions), arg(env = "MERIDIAN_DATA_DIR"))]
    data_dir: Option<PathBuf>,
    /// Optional access token. Required as `Authorization: Bearer` or `?token=` on API/media requests.
    #[arg(long, env = "MERIDIAN_TOKEN")]
    token: Option<String>,
    #[cfg(feature = "downloads")]
    /// Initial concurrent metadata parsers (1–8), default 3 or the saved preference.
    #[arg(long, env = "MERIDIAN_PARSE_CONCURRENCY", value_parser = clap::value_parser!(u8).range(1..=8))]
    parse_concurrency: Option<u8>,
    /// Extra exact CORS origins for embedded/dev WebViews. Repeat the flag for several origins.
    #[arg(long = "cors-origin", env = "MERIDIAN_CORS_ORIGIN")]
    cors_origins: Vec<String>,
    #[cfg(feature = "downloads")]
    #[arg(long, env = "MERIDIAN_YTDLP")]
    yt_dlp: Option<PathBuf>,
    #[arg(long, env = "MERIDIAN_FFMPEG")]
    ffmpeg: Option<PathBuf>,
    #[cfg(feature = "downloads")]
    #[arg(long, env = "MERIDIAN_FFPROBE")]
    ffprobe: Option<PathBuf>,
    #[cfg(any(feature = "downloads", feature = "library"))]
    /// Optional legacy lan-files SQLite database to import once before serving.
    #[arg(long)]
    #[cfg_attr(not(debug_assertions), arg(env = "MERIDIAN_LEGACY_DB"))]
    legacy_db: Option<PathBuf>,
}

#[cfg(not(feature = "vision-standalone"))]
fn default_host(authenticated: bool) -> &'static str {
    if authenticated {
        "0.0.0.0"
    } else {
        "127.0.0.1"
    }
}

fn init_tracing() {
    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| "meridian_server=info,meridian_core=info,tower_http=warn".into());
    let _ = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_target(false)
        .compact()
        .try_init();
}

#[cfg(all(debug_assertions, not(feature = "vision-standalone")))]
fn default_data_dir() -> PathBuf {
    meridian_server::development_dir("server").join("data")
}

#[cfg(all(not(debug_assertions), not(feature = "vision-standalone")))]
fn default_data_dir() -> PathBuf {
    #[cfg(windows)]
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        return PathBuf::from(local).join("Meridian").join("data");
    }
    if let Some(xdg) = std::env::var_os("XDG_DATA_HOME").filter(|v| !v.is_empty()) {
        return PathBuf::from(xdg).join("meridian").join("data");
    }
    if let Some(home) = std::env::var_os("HOME").filter(|v| !v.is_empty()) {
        return PathBuf::from(home)
            .join(".local")
            .join("share")
            .join("meridian")
            .join("data");
    }
    std::env::temp_dir().join("meridian-data")
}

#[cfg(not(feature = "vision-standalone"))]
#[tokio::main]
async fn main() -> anyhow::Result<()> {
    init_tracing();
    let args = Args::parse();
    let cwd = std::env::current_dir()?;
    let root = if args.root.is_absolute() {
        args.root.clone()
    } else {
        cwd.join(&args.root)
    };
    let data_dir = args.data_dir.clone().unwrap_or_else(default_data_dir);
    let mut config = CoreConfig::new(&root, &data_dir);
    #[cfg(feature = "downloads")]
    {
        config.parse_concurrency_override = args.parse_concurrency.map(usize::from);
        config.yt_dlp_path = args.yt_dlp;
        config.ffprobe_path = args.ffprobe;
    }
    config.ffmpeg_path = args.ffmpeg;
    #[cfg(any(feature = "downloads", feature = "library"))]
    {
        config.legacy_db_path = args.legacy_db;
        let disable_legacy_import = std::env::var("MERIDIAN_DISABLE_LEGACY_IMPORT")
            .map(|value| !value.trim().is_empty() && value.trim() != "0")
            .unwrap_or(false);
        config.auto_import_legacy = !cfg!(debug_assertions) && !disable_legacy_import;
    }

    let service = AppService::new(config).await?;
    service.start_background().await?;
    let info = service.system_info().await?;
    let mut cors_origins = vec![
        "http://localhost:1420".to_string(),
        "http://127.0.0.1:1420".to_string(),
    ];
    cors_origins.extend(args.cors_origins);
    let token = args.token.filter(|t| !t.trim().is_empty());
    let host = args
        .host
        .unwrap_or_else(|| default_host(token.is_some() && !cfg!(debug_assertions)).to_owned());
    let handle = spawn_server(
        service.clone(),
        ServerOptions {
            host,
            port: args.port,
            token,
            share_devices: None,
            access_mode: None,
            cors_origins,
        },
    )
    .await?;

    println!();
    println!("  Meridian · 本地工作台");
    println!("  ────────────────────────────────────────────────");
    println!("  共享目录   {}", info.share_root);
    println!("  数据目录   {}", info.data_dir);
    println!("  本机访问   {}", handle.base_url);
    for url in &handle.meta.lan_urls {
        println!("  局域网访问 {url}");
    }
    if handle.token.is_some() {
        println!("  访问令牌   已启用（请在界面输入令牌）");
    } else {
        println!("  访问令牌   未启用（仅建议在本机或可信局域网使用）");
    }
    #[cfg(feature = "downloads")]
    println!(
        "  媒体工具   yt-dlp {} · ffmpeg {} · ffprobe {}",
        tool_label(&info.tools.yt_dlp),
        tool_label(&info.tools.ffmpeg),
        tool_label(&info.tools.ffprobe)
    );
    println!("  按 Ctrl+C 停止服务");
    println!();

    let service_for_signal = service.clone();
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {}
        _ = tokio::time::sleep(std::time::Duration::from_secs(86400 * 365)) => {}
    }
    service_for_signal.shutdown().await;
    handle.shutdown().await;
    Ok(())
}

#[cfg(all(feature = "downloads", not(feature = "vision-standalone")))]
fn tool_label(tool: &meridian_core::models::ToolInfo) -> String {
    if tool.available {
        tool.version.clone().unwrap_or_else(|| "就绪".to_string())
    } else {
        "未找到".to_string()
    }
}

#[cfg(all(test, not(feature = "vision-standalone")))]
mod tests {
    #[test]
    fn unauthenticated_cli_stays_local() {
        assert_eq!(super::default_host(false), "127.0.0.1");
        assert_eq!(super::default_host(true), "0.0.0.0");
    }
}

#[cfg(feature = "vision-standalone")]
#[derive(Parser, Debug)]
#[command(
    name = "meridian-server",
    version,
    about = "Meridian Vision — 本机视觉标注与训练"
)]
struct Args {
    /// Loopback host; non-loopback addresses are rejected.
    #[arg(long, default_value = "127.0.0.1")]
    host: String,
    /// TCP port (0 asks the OS for a free port).
    #[arg(long, default_value_t = DEFAULT_PORT)]
    port: u16,
    /// Isolated Vision data directory.
    #[arg(long)]
    data_dir: Option<PathBuf>,
    /// Optional access token.
    #[arg(long, env = "MERIDIAN_TOKEN")]
    token: Option<String>,
    /// Extra exact CORS origins for embedded/dev WebViews. Repeat the flag for several origins.
    #[arg(long = "cors-origin", env = "MERIDIAN_CORS_ORIGIN")]
    cors_origins: Vec<String>,
}

#[cfg(feature = "vision-standalone")]
fn is_loopback_host(host: &str) -> bool {
    let normalized = host.trim().trim_start_matches('[').trim_end_matches(']');
    normalized.eq_ignore_ascii_case("localhost")
        || normalized
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback())
}

#[cfg(feature = "vision-standalone")]
#[tokio::main]
async fn main() -> anyhow::Result<()> {
    init_tracing();
    let args = Args::parse();
    if !is_loopback_host(&args.host) {
        anyhow::bail!("Meridian Vision 仅支持本机回环地址，拒绝绑定 {}", args.host);
    }
    let data_dir = args.data_dir.unwrap_or_else(|| {
        #[cfg(debug_assertions)]
        return meridian_server::development_dir("vision-server").join("data");
        #[cfg(not(debug_assertions))]
        standalone::default_data_dir()
    });
    let token = args.token.filter(|value| !value.trim().is_empty());
    let token_enabled = token.is_some();
    let mut cors_origins = vec![
        "http://localhost:1420".to_string(),
        "http://127.0.0.1:1420".to_string(),
    ];
    cors_origins.extend(args.cors_origins);
    let server = standalone::spawn(data_dir.clone(), args.port, token, cors_origins).await?;

    println!();
    println!("  Meridian Vision");
    println!("  ────────────────────────────────────────────────");
    println!("  数据目录   {}", data_dir.display());
    println!("  本机访问   {}", server.base_url);
    if token_enabled {
        println!("  访问令牌   已启用（请在界面输入令牌）");
    } else {
        println!("  访问令牌   未启用（仅本机回环可访问）");
    }
    println!("  按 Ctrl+C 停止服务");
    println!();
    {
        use std::io::Write;
        let _ = std::io::stdout().flush();
    }

    tokio::signal::ctrl_c().await?;
    server.shutdown().await;
    Ok(())
}

#[cfg(all(test, feature = "vision-standalone"))]
mod standalone_cli_tests {
    use super::*;

    #[test]
    fn only_loopback_hosts_are_accepted() {
        assert!(is_loopback_host("127.0.0.1"));
        assert!(is_loopback_host("localhost"));
        assert!(is_loopback_host("::1"));
        assert!(is_loopback_host("[::1]"));
        assert!(!is_loopback_host("0.0.0.0"));
        assert!(!is_loopback_host("192.168.1.20"));
        assert!(!is_loopback_host("example.com"));
    }
}
