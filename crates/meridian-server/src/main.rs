use clap::Parser;
use meridian_core::config::CoreConfig;
use meridian_core::AppService;
use meridian_server::{spawn_server, ServerOptions};
use std::path::PathBuf;

#[derive(Parser, Debug)]
#[command(
    name = "meridian-server",
    version,
    about = "Meridian — 文件、媒体与工具集成的本地工作台"
)]
struct Args {
    /// Directory exposed by the file browser (all access is confined to it).
    #[arg(long, env = "MERIDIAN_ROOT", default_value = ".")]
    root: PathBuf,
    /// Defaults to LAN when an access token is provided, otherwise loopback.
    #[arg(long, env = "MERIDIAN_HOST")]
    host: Option<String>,
    /// TCP port (0 asks the OS for a free port).
    #[arg(long, env = "MERIDIAN_PORT", default_value_t = 9001)]
    port: u16,
    /// Private data directory for SQLite and runtime state. Must be outside the shared root.
    /// Defaults to the current user's application-data directory.
    #[arg(long, env = "MERIDIAN_DATA_DIR")]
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
    #[arg(long, env = "MERIDIAN_LEGACY_DB")]
    legacy_db: Option<PathBuf>,
}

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
        config.auto_import_legacy = !disable_legacy_import;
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
        .unwrap_or_else(|| default_host(token.is_some()).to_owned());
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

#[cfg(feature = "downloads")]
fn tool_label(tool: &meridian_core::models::ToolInfo) -> String {
    if tool.available {
        tool.version.clone().unwrap_or_else(|| "就绪".to_string())
    } else {
        "未找到".to_string()
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn unauthenticated_cli_stays_local() {
        assert_eq!(super::default_host(false), "127.0.0.1");
        assert_eq!(super::default_host(true), "0.0.0.0");
    }
}
