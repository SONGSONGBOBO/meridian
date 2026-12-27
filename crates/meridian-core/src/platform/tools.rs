//! External tool discovery, invocation helpers and version probing.

use crate::config::CoreConfig;
use crate::models::{PluginInfo, ToolInfo, ToolsInfo};
use serde::Deserialize;
use serde_json::Value;
use std::collections::HashMap;
use std::ffi::OsString;
#[cfg(feature = "downloads")]
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio_util::sync::CancellationToken;

#[derive(Clone, Debug, Default)]
pub struct ResolvedTools {
    pub yt_dlp: Option<PathBuf>,
    pub ffmpeg: Option<PathBuf>,
    pub ffprobe: Option<PathBuf>,
    pub lux: Option<PathBuf>,
    pub you_get: Option<PathBuf>,
    pub phantom_js: Option<PathBuf>,
}

#[derive(Clone, Debug)]
pub struct ToolError(pub String);

#[derive(Debug)]
pub enum ToolRunError {
    Canceled,
    Timeout,
    Failed(String),
}

/// Put yt-dlp in its own process group on Unix so a cancellation can signal the
/// whole tree (including ffmpeg helpers that yt-dlp may have spawned), and keep
/// console helpers hidden on Windows (the desktop shell is a GUI subsystem app,
/// so otherwise every probe/download would flash a console window).
pub fn isolate_process_group(cmd: &mut Command) {
    #[cfg(unix)]
    {
        cmd.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.as_std_mut().creation_flags(CREATE_NO_WINDOW);
    }
}

/// Stop the direct child and every descendant it created, then reap it.
///
/// `Child::kill`/`kill_on_drop` only terminates the direct child: on Windows a
/// yt-dlp merge can leave ffmpeg running and writing to the output file after
/// yt-dlp itself is gone. Use `taskkill /T` on Windows and the process group on
/// Unix, with a bounded wait so cancellation can never hang the worker.
pub async fn kill_process_tree(child: &mut tokio::process::Child) {
    let pid = child.id();
    #[cfg(windows)]
    if let Some(pid) = pid {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut taskkill = Command::new("taskkill");
        taskkill
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        taskkill.as_std_mut().creation_flags(CREATE_NO_WINDOW);
        let _ = tokio::time::timeout(Duration::from_secs(5), taskkill.status()).await;
    }
    #[cfg(unix)]
    if let Some(pid) = pid {
        // yt-dlp was placed in its own process group, so the negative PID
        // addresses it and all of its descendants.
        let mut kill = Command::new("kill");
        kill.args(["-KILL", &format!("-{pid}")])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        let _ = tokio::time::timeout(Duration::from_secs(5), kill.status()).await;
    }
    #[cfg(not(any(windows, unix)))]
    let _ = pid;
    let _ = child.kill().await;
    let _ = tokio::time::timeout(Duration::from_secs(5), child.wait()).await;
}

impl ToolRunError {
    pub fn message(self) -> String {
        match self {
            ToolRunError::Canceled => "已取消".to_string(),
            ToolRunError::Timeout => "操作超时，请稍后重试".to_string(),
            ToolRunError::Failed(msg) => msg,
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct ProbeInfo {
    pub duration_secs: Option<f64>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub video_codec: Option<String>,
    pub audio_codec: Option<String>,
}

fn binary_names(tool: &str) -> Vec<String> {
    #[cfg(windows)]
    {
        vec![format!("{tool}.exe")]
    }
    #[cfg(not(windows))]
    {
        vec![tool.to_string()]
    }
}

fn existing_file(path: &Path) -> Option<PathBuf> {
    if path.is_file() {
        Some(path.to_path_buf())
    } else {
        None
    }
}

fn env_existing(keys: &[&str]) -> Option<PathBuf> {
    for key in keys {
        if let Ok(value) = std::env::var(key) {
            let value = value.trim().trim_matches('"');
            if value.is_empty() {
                continue;
            }
            if let Some(found) = existing_file(Path::new(value)) {
                return Some(found);
            }
        }
    }
    None
}

fn path_dirs() -> Vec<PathBuf> {
    std::env::var_os("PATH")
        .map(|value| std::env::split_paths(&value).collect())
        .unwrap_or_default()
}

fn managed_tool_dirs(data_dir: &Path) -> Vec<PathBuf> {
    vec![data_dir.join("tools").join("bin"), data_dir.join("tools")]
}

/// Managed directory for community yt-dlp extractor plugins.
pub fn yt_dlp_plugins_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("yt-dlp-plugins")
}

/// Plugin directories passed to yt-dlp. The managed directory is always
/// included when present; extra directories can come from CoreConfig or
/// `MERIDIAN_YTDLP_PLUGIN_DIRS` (platform path separator).
pub fn yt_dlp_plugin_dirs(config: &CoreConfig) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let managed = yt_dlp_plugins_dir(&config.data_dir);
    if managed.is_dir() {
        dirs.push(managed);
    }
    let mut extras = config.yt_dlp_plugin_dirs.clone();
    if let Ok(value) = std::env::var("MERIDIAN_YTDLP_PLUGIN_DIRS") {
        extras.extend(std::env::split_paths(&value));
    }
    for dir in extras {
        if dir.is_dir() && !dirs.iter().any(|existing| existing == &dir) {
            dirs.push(dir);
        }
    }
    dirs
}

fn collect_plugin_names(dir: &Path, out: &mut Vec<String>) {
    let Ok(read) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in read.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        let path = entry.path();
        let file_type = entry.file_type().ok();
        if file_type.map(|t| t.is_file()).unwrap_or(false) {
            let lower = name.to_ascii_lowercase();
            if [".zip", ".whl", ".egg"]
                .iter()
                .any(|ext| lower.ends_with(ext))
            {
                out.push(name);
            }
        } else if file_type.map(|t| t.is_dir()).unwrap_or(false)
            && path.join("yt_dlp_plugins").is_dir()
        {
            // yt-dlp expects a directory inside --plugin-dirs that itself
            // contains the `yt_dlp_plugins` namespace package (or an archive
            // such as .zip/.whl/.egg that contains it at its root).
            out.push(name);
        }
    }
}

pub fn plugin_info(config: &CoreConfig) -> PluginInfo {
    if !cfg!(feature = "downloads") {
        return PluginInfo::default();
    }
    let dirs = yt_dlp_plugin_dirs(config);
    let mut plugins = Vec::new();
    for dir in &dirs {
        collect_plugin_names(dir, &mut plugins);
    }
    plugins.sort_by_key(|name| name.to_ascii_lowercase());
    plugins.dedup();
    PluginInfo {
        dir: crate::platform::settings::display_path(&yt_dlp_plugins_dir(&config.data_dir)),
        dirs: dirs
            .iter()
            .map(|p| crate::platform::settings::display_path(p))
            .collect(),
        plugins,
    }
}

fn tool_dirs(managed_dirs: &[PathBuf]) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Ok(value) = std::env::var("MERIDIAN_TOOL_DIR") {
        dirs.push(PathBuf::from(value));
    }
    dirs.extend(managed_dirs.iter().cloned());
    if let Ok(cwd) = std::env::current_dir() {
        dirs.push(cwd.join("resources").join("bin"));
        dirs.push(cwd.join("bin"));
    }
    if let Ok(exe) = std::env::current_exe() {
        for ancestor in exe.ancestors().skip(1).take(7) {
            dirs.push(ancestor.join("resources").join("bin"));
            dirs.push(ancestor.join("Resources").join("bin"));
            dirs.push(ancestor.join("bin"));
        }
    }
    // GUI apps launched from Finder/Dock do not inherit a login-shell PATH.
    // Include the common Homebrew / MacPorts locations explicitly.
    #[cfg(target_os = "macos")]
    {
        for candidate in ["/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin"] {
            let path = PathBuf::from(candidate);
            if path.is_dir() {
                dirs.push(path);
            }
        }
    }
    dirs.extend(path_dirs());
    dirs
}

fn find_tool(tool: &str, managed_dirs: &[PathBuf]) -> Option<PathBuf> {
    let names = binary_names(tool);
    for dir in tool_dirs(managed_dirs) {
        for name in &names {
            if let Some(found) = existing_file(&dir.join(name)) {
                return Some(found);
            }
        }
    }
    None
}

fn find_file_recursive(dir: &Path, names: &[String], depth: usize) -> Option<PathBuf> {
    if depth == 0 {
        return None;
    }
    let read = std::fs::read_dir(dir).ok()?;
    let mut subdirs = Vec::new();
    for item in read.flatten() {
        let path = item.path();
        let file_name = item.file_name().to_string_lossy().to_string();
        if item.file_type().map(|t| t.is_file()).unwrap_or(false)
            && names.iter().any(|n| n.eq_ignore_ascii_case(&file_name))
        {
            return Some(path);
        }
        if item.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            subdirs.push(path);
        }
    }
    for sub in subdirs {
        if let Some(found) = find_file_recursive(&sub, names, depth - 1) {
            return Some(found);
        }
    }
    None
}

fn find_winget_tool(tool: &str) -> Option<PathBuf> {
    let local = std::env::var_os("LOCALAPPDATA")?;
    let packages = PathBuf::from(local)
        .join("Microsoft")
        .join("WinGet")
        .join("Packages");
    let read = std::fs::read_dir(packages).ok()?;
    let names = binary_names(tool);
    for item in read.flatten() {
        let name = item.file_name().to_string_lossy().to_lowercase();
        if name.contains("ffmpeg") {
            if let Some(found) = find_file_recursive(&item.path(), &names, 6) {
                return Some(found);
            }
        }
    }
    None
}

pub async fn resolve_tools(config: &CoreConfig) -> ResolvedTools {
    let managed_dirs = managed_tool_dirs(&config.data_dir);
    // Local video posters still use ffmpeg in a files-only build.
    if !cfg!(feature = "downloads") {
        let mut ffmpeg = config.ffmpeg_path.as_deref().and_then(existing_file);
        if ffmpeg.is_none() && config.discover_tools {
            ffmpeg = env_existing(&["MERIDIAN_FFMPEG", "FFMPEG_PATH"])
                .or_else(|| find_tool("ffmpeg", &managed_dirs))
                .or_else(|| find_winget_tool("ffmpeg"));
        }
        return ResolvedTools {
            ffmpeg,
            ..Default::default()
        };
    }
    let mut tools = ResolvedTools {
        yt_dlp: config.yt_dlp_path.clone().and_then(|p| existing_file(&p)),
        ffmpeg: config.ffmpeg_path.clone().and_then(|p| existing_file(&p)),
        ffprobe: config.ffprobe_path.clone().and_then(|p| existing_file(&p)),
        lux: config.lux_path.clone().and_then(|p| existing_file(&p)),
        you_get: config.you_get_path.clone().and_then(|p| existing_file(&p)),
        phantom_js: None,
    };
    if config.discover_tools {
        // This optional helper is looked up by yt-dlp through its inherited PATH.
        tools.phantom_js = path_dirs().iter().find_map(|dir| {
            binary_names("phantomjs")
                .iter()
                .find_map(|name| existing_file(&dir.join(name)))
        });
        if tools.yt_dlp.is_none() {
            tools.yt_dlp = env_existing(&["MERIDIAN_YTDLP", "YT_DLP_PATH"])
                .or_else(|| find_tool("yt-dlp", &managed_dirs));
        }
        if tools.ffmpeg.is_none() {
            tools.ffmpeg = env_existing(&["MERIDIAN_FFMPEG", "FFMPEG_PATH"])
                .or_else(|| find_tool("ffmpeg", &managed_dirs))
                .or_else(|| find_winget_tool("ffmpeg"));
        }
        if tools.ffprobe.is_none() {
            tools.ffprobe = env_existing(&["MERIDIAN_FFPROBE", "FFPROBE_PATH"]).or_else(|| {
                // ffprobe normally ships next to ffmpeg.
                tools.ffmpeg.as_ref().and_then(|ffmpeg| {
                    let name = ffmpeg
                        .file_name()?
                        .to_string_lossy()
                        .replace("ffmpeg", "ffprobe");
                    existing_file(&ffmpeg.with_file_name(name))
                })
            });
        }
        if tools.ffprobe.is_none() {
            tools.ffprobe =
                find_tool("ffprobe", &managed_dirs).or_else(|| find_winget_tool("ffprobe"));
        }
        if tools.lux.is_none() {
            tools.lux = env_existing(&["MERIDIAN_LUX", "LUX_PATH"])
                .or_else(|| find_tool("lux", &managed_dirs));
        }
        if tools.you_get.is_none() {
            tools.you_get = env_existing(&["MERIDIAN_YOU_GET", "YOU_GET_PATH"])
                .or_else(|| find_tool("you-get", &managed_dirs))
                .or_else(|| find_tool("you_get", &managed_dirs));
        }
    }
    tools
}

#[cfg(feature = "downloads")]
const MAX_TOOL_DOWNLOAD_BYTES: usize = 512 * 1024 * 1024;

fn env_override_url(key: &str) -> Option<String> {
    std::env::var(key)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| value.starts_with("http://") || value.starts_with("https://"))
}

pub fn yt_dlp_download_url() -> String {
    if let Some(url) = env_override_url("MERIDIAN_YTDLP_DOWNLOAD_URL") {
        return url;
    }
    let asset = yt_dlp_asset();
    format!(
        "https://github.com/yt-dlp/yt-dlp/releases/download/{}/{asset}",
        release_info()["version"].as_str().expect("pinned release")
    )
}

fn release_info() -> &'static Value {
    static RELEASE: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
    RELEASE.get_or_init(|| {
        serde_json::from_str(include_str!("../../../../scripts/yt-dlp.json"))
            .expect("valid release manifest")
    })
}

fn yt_dlp_asset() -> &'static str {
    if cfg!(windows) {
        "yt-dlp.exe"
    } else if cfg!(target_os = "macos") {
        "yt-dlp_macos"
    } else if cfg!(target_arch = "aarch64") {
        "yt-dlp_linux_aarch64"
    } else {
        "yt-dlp_linux"
    }
}

pub fn ffmpeg_download_url() -> Result<String, String> {
    if let Some(url) = env_override_url("MERIDIAN_FFMPEG_DOWNLOAD_URL") {
        return Ok(url);
    }
    if cfg!(windows) {
        Ok("https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip"
            .to_string())
    } else {
        Err("当前平台暂不支持一键下载 ffmpeg，请通过系统包管理器安装（如 brew install ffmpeg 或 apt install ffmpeg）".to_string())
    }
}

#[cfg(feature = "downloads")]
fn binary_file_name(tool: &str) -> String {
    if cfg!(windows) {
        format!("{tool}.exe")
    } else {
        tool.to_string()
    }
}

#[cfg(feature = "downloads")]
fn write_executable_atomic(target: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|error| format!("无法创建工具目录：{error}"))?;
    }
    let temp = target.with_file_name(format!(
        ".{}.{}.tmp",
        target
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("tool"),
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::write(&temp, bytes).map_err(|error| format!("写入工具失败：{error}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&temp, std::fs::Permissions::from_mode(0o755));
    }
    #[cfg(windows)]
    let _ = std::fs::remove_file(target);
    match std::fs::rename(&temp, target) {
        Ok(()) => Ok(()),
        Err(error) => {
            let _ = std::fs::remove_file(&temp);
            Err(format!("无法安装工具到 {}：{error}", target.display()))
        }
    }
}

#[cfg(feature = "downloads")]
async fn download_http_bytes(url: &str, label: &str) -> Result<Vec<u8>, String> {
    let client = reqwest::Client::builder()
        .user_agent(concat!(
            "Meridian/",
            env!("CARGO_PKG_VERSION"),
            " (tool downloader)"
        ))
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(600))
        .redirect(reqwest::redirect::Policy::limited(6))
        .build()
        .map_err(|error| format!("无法创建下载客户端：{error}"))?;
    let response = client
        .get(url)
        .send()
        .await
        .map_err(|error| format!("下载 {label} 失败：{error}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "下载 {label} 失败：HTTP {}",
            response.status().as_u16()
        ));
    }
    if response
        .content_length()
        .map(|length| length as usize > MAX_TOOL_DOWNLOAD_BYTES)
        .unwrap_or(false)
    {
        return Err(format!("{label} 下载文件过大"));
    }
    let bytes = response
        .bytes()
        .await
        .map_err(|error| format!("下载 {label} 中断：{error}"))?;
    if bytes.is_empty() || bytes.len() > MAX_TOOL_DOWNLOAD_BYTES {
        return Err(format!("{label} 下载内容为空或过大"));
    }
    Ok(bytes.to_vec())
}

#[cfg(feature = "downloads")]
fn ensure_not_html(bytes: &[u8], label: &str) -> Result<(), String> {
    let head = String::from_utf8_lossy(&bytes[..bytes.len().min(256)]);
    let trimmed = head.trim_start().to_ascii_lowercase();
    if trimmed.starts_with("<!doctype") || trimmed.starts_with("<html") {
        return Err(format!(
            "下载到的 {label} 是网页而不是可执行文件，请检查网络或代理设置"
        ));
    }
    Ok(())
}

#[cfg(feature = "downloads")]
fn extract_ffmpeg_from_zip(bytes: &[u8]) -> Result<(Vec<u8>, Vec<u8>), String> {
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes))
        .map_err(|error| format!("无法解析 ffmpeg 压缩包：{error}"))?;
    let ffmpeg_name = binary_file_name("ffmpeg").to_ascii_lowercase();
    let ffprobe_name = binary_file_name("ffprobe").to_ascii_lowercase();
    let mut ffmpeg: Option<Vec<u8>> = None;
    let mut ffprobe: Option<Vec<u8>> = None;
    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .map_err(|error| format!("读取压缩包条目失败：{error}"))?;
        if !entry.is_file() {
            continue;
        }
        let name = entry.name().replace('\\', "/");
        let leaf = name.rsplit('/').next().unwrap_or("").to_ascii_lowercase();
        let target = if leaf == ffmpeg_name {
            &mut ffmpeg
        } else if leaf == ffprobe_name {
            &mut ffprobe
        } else {
            continue;
        };
        let mut content = Vec::new();
        entry
            .by_ref()
            .take((MAX_TOOL_DOWNLOAD_BYTES + 1) as u64)
            .read_to_end(&mut content)
            .map_err(|error| format!("解压 {leaf} 失败：{error}"))?;
        if content.is_empty() || content.len() > MAX_TOOL_DOWNLOAD_BYTES {
            return Err(format!("解压出的 {leaf} 大小异常"));
        }
        *target = Some(content);
    }
    match (ffmpeg, ffprobe) {
        (Some(ffmpeg), Some(ffprobe)) => Ok((ffmpeg, ffprobe)),
        _ => Err("下载的 ffmpeg 压缩包中缺少 ffmpeg 或 ffprobe 可执行文件".to_string()),
    }
}

/// Download and install a missing external tool into
/// `<data-dir>/tools/bin`. `tool` accepts `yt-dlp`, `ffmpeg` or `ffprobe`
/// (the latter two download the shared ffmpeg/ffprobe bundle).
#[cfg(feature = "downloads")]
pub async fn install_managed_tool(data_dir: &Path, tool: &str) -> Result<Vec<PathBuf>, String> {
    let target = tool.trim().to_ascii_lowercase();
    let bin_dir = data_dir.join("tools").join("bin");
    match target.as_str() {
        "yt-dlp" | "ytdlp" => {
            let url = yt_dlp_download_url();
            let bytes = download_http_bytes(&url, "yt-dlp").await?;
            ensure_not_html(&bytes, "yt-dlp")?;
            if env_override_url("MERIDIAN_YTDLP_DOWNLOAD_URL").is_none() {
                use sha2::{Digest, Sha256};
                if release_info()["assets"][yt_dlp_asset()] != hex::encode(Sha256::digest(&bytes)) {
                    return Err("yt-dlp 版本校验失败，已保留原有工具".into());
                }
            }
            if bytes.len() < 1024 {
                return Err("下载到的 yt-dlp 文件过小".to_string());
            }
            let path = bin_dir.join(binary_file_name("yt-dlp"));
            write_executable_atomic(&path, &bytes)?;
            Ok(vec![path])
        }
        "ffmpeg" | "ffprobe" | "ffmpeg+ffprobe" => {
            let url = ffmpeg_download_url()?;
            let bytes = download_http_bytes(&url, "ffmpeg / ffprobe").await?;
            ensure_not_html(&bytes, "ffmpeg 压缩包")?;
            let (ffmpeg, ffprobe) = extract_ffmpeg_from_zip(&bytes)?;
            let ffmpeg_path = bin_dir.join(binary_file_name("ffmpeg"));
            let ffprobe_path = bin_dir.join(binary_file_name("ffprobe"));
            write_executable_atomic(&ffmpeg_path, &ffmpeg)?;
            write_executable_atomic(&ffprobe_path, &ffprobe)?;
            Ok(vec![ffmpeg_path, ffprobe_path])
        }
        _ => Err(format!("不支持下载该工具：{tool}")),
    }
}

#[derive(Clone)]
struct Probe {
    state: &'static str,
    version: Option<String>,
}

async fn command_version(
    name: &'static str,
    path: &Option<PathBuf>,
    arg: &'static str,
) -> ToolInfo {
    type Fingerprint = (PathBuf, u64, std::time::SystemTime);
    type Cache = tokio::sync::Mutex<HashMap<&'static str, (Fingerprint, Probe)>>;
    static CACHE: std::sync::OnceLock<Cache> = std::sync::OnceLock::new();
    let Some(file) = path else {
        return ToolInfo {
            name: name.into(),
            probe: "missing".into(),
            ..Default::default()
        };
    };
    let stamp = tokio::fs::metadata(file)
        .await
        .ok()
        .and_then(|m| Some((file.clone(), m.len(), m.modified().ok()?)));
    // A manual refresh during the launch probe must not start a second
    // copy of the same external tool. Different tools still run concurrently.
    type Gates = std::sync::Mutex<HashMap<&'static str, std::sync::Arc<tokio::sync::Mutex<()>>>>;
    static GATES: std::sync::OnceLock<Gates> = std::sync::OnceLock::new();
    let gate = GATES
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .entry(name)
        .or_default()
        .clone();
    let _permit = gate.lock().await;
    let cache = CACHE.get_or_init(Default::default);
    let previous = cache
        .lock()
        .await
        .get(name)
        .filter(|(key, _)| Some(key) == stamp.as_ref())
        .map(|(_, hit)| hit.clone());
    let result = if let Some(hit) = previous {
        hit
    } else {
        let result = probe_version(file, arg, if name == "yt-dlp" { 30 } else { 8 }).await;
        if let Some(key) = stamp.filter(|_| result.version.is_some()) {
            cache.lock().await.insert(name, (key, result.clone()));
        }
        result
    };
    ToolInfo {
        name: name.into(),
        available: result.state != "failed",
        path: Some(file.to_string_lossy().into_owned()),
        probe: result.state.into(),
        version: result.version,
    }
}

async fn probe_version(path: &Path, arg: &str, seconds: u64) -> Probe {
    let mut cmd = Command::new(path);
    cmd.arg(arg)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    isolate_process_group(&mut cmd);
    let output = match tokio::time::timeout(Duration::from_secs(seconds), cmd.output()).await {
        Ok(Ok(output)) if output.status.success() => output,
        Err(_) => {
            return Probe {
                state: "timeout",
                version: None,
            }
        }
        _ => {
            return Probe {
                state: "failed",
                version: None,
            }
        }
    };
    let text = if output.stdout.is_empty() {
        String::from_utf8_lossy(&output.stderr).to_string()
    } else {
        String::from_utf8_lossy(&output.stdout).to_string()
    };
    let first = text
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or_default();
    let version = if first.starts_with("ffmpeg version ") || first.starts_with("ffprobe version ") {
        let token = first.split_whitespace().nth(2).unwrap_or(first);
        token.split('-').next().unwrap_or(token).to_string()
    } else if let Some(index) = first.to_ascii_lowercase().find("version ") {
        let rest = &first[index + "version ".len()..];
        rest.split(|ch: char| ch.is_whitespace() || ch == ',' || ch == ';' || ch == ')')
            .find(|token| !token.is_empty())
            .unwrap_or(first)
            .to_string()
    } else {
        first.to_string()
    };
    Probe {
        state: "ready",
        version: (!version.is_empty()).then(|| version.chars().take(80).collect()),
    }
}

pub async fn tool_infos(tools: &ResolvedTools, config: &CoreConfig) -> ToolsInfo {
    let (yt_dlp, ffmpeg, ffprobe, lux, you_get, phantom_js) = tokio::join!(
        command_version("yt-dlp", &tools.yt_dlp, "--version"),
        command_version("ffmpeg", &tools.ffmpeg, "-version"),
        command_version("ffprobe", &tools.ffprobe, "-version"),
        command_version("lux", &tools.lux, "-v"),
        command_version("you-get", &tools.you_get, "--version"),
        command_version("phantomjs", &tools.phantom_js, "--version"),
    );
    ToolsInfo {
        yt_dlp,
        ffmpeg,
        ffprobe,
        lux,
        you_get,
        phantom_js,
        plugins: plugin_info(config),
    }
}

/// Fast tool info for startup: report availability from resolved paths while
/// version probing runs in the background.
pub fn quick_tool_infos(tools: &ResolvedTools, config: &CoreConfig) -> ToolsInfo {
    let info = |name: &str, path: &Option<PathBuf>| ToolInfo {
        name: name.to_string(),
        available: path.is_some(),
        probe: if path.is_some() {
            "checking"
        } else {
            "missing"
        }
        .into(),
        path: path.as_ref().map(|p| p.to_string_lossy().to_string()),
        version: None,
    };
    ToolsInfo {
        yt_dlp: info("yt-dlp", &tools.yt_dlp),
        ffmpeg: info("ffmpeg", &tools.ffmpeg),
        ffprobe: info("ffprobe", &tools.ffprobe),
        lux: info("lux", &tools.lux),
        you_get: info("you-get", &tools.you_get),
        phantom_js: info("phantomjs", &tools.phantom_js),
        plugins: plugin_info(config),
    }
}

pub fn apply_tool_env(cmd: &mut Command, extra: &HashMap<String, String>) {
    for (key, value) in extra {
        cmd.env(key, value);
    }
}

fn last_error_line(stderr: &str, fallback: &str) -> String {
    let text = if stderr.trim().is_empty() {
        fallback
    } else {
        stderr
    };
    let line = text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with("[download]"))
        .find(|l| l.contains("ERROR:") || l.contains("error"))
        .or_else(|| text.lines().map(str::trim).rfind(|l| !l.is_empty()))
        .unwrap_or("下载工具执行失败");
    line.chars().take(600).collect()
}

/// Run an external command with a timeout and cooperative cancellation,
/// returning captured stdout bytes when it exits successfully.
pub(crate) async fn run_capture(
    program: &Path,
    args: Vec<OsString>,
    timeout: Duration,
    cancel: CancellationToken,
    extra_env: &HashMap<String, String>,
    label: &str,
) -> Result<Vec<u8>, ToolRunError> {
    let deadline = tokio::time::Instant::now() + timeout;
    let mut cmd = Command::new(program);
    cmd.args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    isolate_process_group(&mut cmd);
    apply_tool_env(&mut cmd, extra_env);
    let mut child = cmd
        .spawn()
        .map_err(|e| ToolRunError::Failed(format!("无法启动 {label}: {e}")))?;
    #[cfg(windows)]
    let _process_tree =
        hold_process_tree(&child).map_err(|e| ToolRunError::Failed(e.to_string()))?;
    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| ToolRunError::Failed(format!("无法读取 {label} 输出")))?;
    let mut stderr = child
        .stderr
        .take()
        .ok_or_else(|| ToolRunError::Failed(format!("无法读取 {label} 输出")))?;
    // Drain both pipes concurrently under the same deadline as the child.
    // A descendant holding a pipe open cannot extend every engine's budget.
    let mut out = Vec::new();
    let mut err = Vec::new();
    let status = tokio::select! {
        biased;
        _ = cancel.cancelled() => {
            kill_process_tree(&mut child).await;
            return Err(ToolRunError::Canceled);
        }
        _ = tokio::time::sleep_until(deadline) => {
            kill_process_tree(&mut child).await;
            return Err(ToolRunError::Timeout);
        }
        result = async {
            tokio::try_join!(child.wait(), stdout.read_to_end(&mut out), stderr.read_to_end(&mut err))
        } => match result {
            Ok((status,_,_))=>status,
            Err(error)=>{
                kill_process_tree(&mut child).await;
                return Err(ToolRunError::Failed(format!("读取 {label} 输出失败: {error}")));
            }
        }
    };
    if !status.success() {
        return Err(ToolRunError::Failed(last_error_line(
            &String::from_utf8_lossy(&err),
            &format!("{label} 退出码 {}", status.code().unwrap_or(-1)),
        )));
    }
    Ok(out)
}

pub(crate) fn parse_json_output(bytes: &[u8], label: &str) -> Result<Value, ToolRunError> {
    let text = String::from_utf8_lossy(bytes);
    let trimmed = text.trim();
    if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
        return Ok(value);
    }
    // Some engines print informational lines before the JSON body.
    let start = trimmed.find(['{', '[']);
    let end = trimmed.rfind(['}', ']']);
    if let (Some(start), Some(end)) = (start, end) {
        if end > start {
            if let Ok(value) = serde_json::from_str::<Value>(&trimmed[start..=end]) {
                return Ok(value);
            }
        }
    }
    Err(ToolRunError::Failed(format!(
        "{label} 返回的数据无法解析（非 JSON 输出）"
    )))
}

/// Run `yt-dlp --dump-single-json` with a timeout and cooperative cancellation.
pub async fn run_ytdlp_parse(
    url: &str,
    yt_dlp: &Path,
    timeout: Duration,
    cancel: CancellationToken,
    extra_env: &HashMap<String, String>,
    plugin_dirs: &[PathBuf],
    socket_timeout_secs: u64,
) -> Result<Value, ToolRunError> {
    let socket_timeout = socket_timeout_secs
        .min(timeout.as_millis().div_ceil(1000).max(1) as u64)
        .to_string();
    let mut args: Vec<OsString> = [
        "--dump-single-json",
        "--no-playlist",
        "--no-warnings",
        "--no-color",
        "--skip-download",
        "--socket-timeout",
        &socket_timeout,
        "--extractor-retries",
        "0",
        "--retries",
        "0",
    ]
    .into_iter()
    .map(OsString::from)
    .collect();
    for dir in plugin_dirs {
        args.push(OsString::from("--plugin-dirs"));
        args.push(dir.as_os_str().to_os_string());
    }
    args.push(OsString::from(url));
    let out = run_capture(yt_dlp, args, timeout, cancel, extra_env, "yt-dlp").await?;
    parse_json_output(&out, "yt-dlp")
}

/// Lux (`lux -j URL`) prints a JSON array of extracted entries.
pub async fn run_lux_parse(
    url: &str,
    lux: &Path,
    timeout: Duration,
    cancel: CancellationToken,
    extra_env: &HashMap<String, String>,
) -> Result<Value, ToolRunError> {
    let args = vec![OsString::from("-j"), OsString::from(url)];
    let out = run_capture(lux, args, timeout, cancel, extra_env, "lux").await?;
    let value = parse_json_output(&out, "lux")?;
    let item = match value {
        Value::Array(mut list) => list
            .drain(..)
            .next()
            .ok_or_else(|| ToolRunError::Failed("lux 未返回解析结果".to_string()))?,
        other => other,
    };
    if let Some(err) = item.get("err").filter(|value| !value.is_null()) {
        let message = err
            .as_str()
            .map(str::to_string)
            .filter(|text| !text.trim().is_empty())
            .unwrap_or_else(|| format!("lux 解析失败：{err}"));
        return Err(ToolRunError::Failed(message));
    }
    if item.get("streams").is_none() && item.get("title").is_none() {
        return Err(ToolRunError::Failed("lux 未返回可用的媒体信息".to_string()));
    }
    Ok(item)
}

/// You-Get (`you-get --json URL`) prints extracted streams as JSON.
pub async fn run_youget_parse(
    url: &str,
    you_get: &Path,
    timeout: Duration,
    cancel: CancellationToken,
    extra_env: &HashMap<String, String>,
) -> Result<Value, ToolRunError> {
    let args = vec![OsString::from("--json"), OsString::from(url)];
    let out = run_capture(you_get, args, timeout, cancel, extra_env, "you-get").await?;
    parse_json_output(&out, "you-get")
}

#[derive(Deserialize)]
struct ProbeOutput {
    #[serde(default)]
    format: ProbeFormat,
    #[serde(default)]
    streams: Vec<ProbeStream>,
}

#[derive(Deserialize, Default)]
struct ProbeFormat {
    duration: Option<String>,
}

#[derive(Deserialize, Default)]
struct ProbeStream {
    codec_type: Option<String>,
    codec_name: Option<String>,
    width: Option<u32>,
    height: Option<u32>,
    duration: Option<String>,
}

/// Inspect an existing file with ffprobe. Returns `None` when ffprobe is
/// unavailable or cannot understand the file.
pub async fn probe_media(path: &Path, ffprobe: Option<&Path>) -> Option<ProbeInfo> {
    let ffprobe = ffprobe?;
    let mut cmd = Command::new(ffprobe);
    cmd.args([
        "-v",
        "error",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
    ])
    .arg(path)
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped())
    .kill_on_drop(true);
    isolate_process_group(&mut cmd);
    let output = tokio::time::timeout(Duration::from_secs(8), cmd.output())
        .await
        .ok()?
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let parsed: ProbeOutput = serde_json::from_slice(&output.stdout).ok()?;
    let mut duration_secs = parsed
        .format
        .duration
        .as_deref()
        .and_then(|d| d.parse::<f64>().ok())
        .filter(|d| d.is_finite() && *d > 0.0);
    if duration_secs.is_none() {
        duration_secs = parsed
            .streams
            .iter()
            .filter_map(|s| s.duration.as_deref().and_then(|d| d.parse::<f64>().ok()))
            .filter(|d| d.is_finite() && *d > 0.0)
            .fold(None, |acc: Option<f64>, d| {
                Some(acc.map_or(d, |a| a.max(d)))
            });
    }
    let mut info = ProbeInfo {
        duration_secs,
        ..ProbeInfo::default()
    };
    for s in &parsed.streams {
        match s.codec_type.as_deref() {
            Some("video") if info.video_codec.is_none() => {
                info.video_codec = s.codec_name.clone();
                info.width = s.width;
                info.height = s.height;
            }
            Some("audio") if info.audio_codec.is_none() => {
                info.audio_codec = s.codec_name.clone();
            }
            _ => {}
        }
    }
    Some(info)
}

/// Walk the whole media file packet-by-packet (no decoding, no re-encoding) and
/// return the timestamp (in seconds) of the last readable packet reported by
/// ffmpeg. This catches files whose container header claims one duration while
/// the actual media data stops early.
pub async fn scan_readable_duration(
    path: &Path,
    ffmpeg: &Path,
    timeout: Duration,
    cancel: CancellationToken,
) -> Result<Option<f64>, ToolRunError> {
    let mut cmd = Command::new(ffmpeg);
    cmd.args([
        "-hide_banner",
        "-loglevel",
        "error",
        "-nostdin",
        "-progress",
        "pipe:1",
        "-i",
    ])
    .arg(path)
    .args(["-map", "0", "-c", "copy", "-f", "null", "-"])
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped())
    .kill_on_drop(true);
    isolate_process_group(&mut cmd);
    let fut = cmd.output();
    tokio::pin!(fut);
    let output = tokio::select! {
        biased;
        _ = cancel.cancelled() => return Err(ToolRunError::Canceled),
        _ = tokio::time::sleep(timeout) => return Err(ToolRunError::Timeout),
        result = &mut fut => result.map_err(|e| ToolRunError::Failed(format!("无法启动 ffmpeg: {e}")))?,
    };
    if !output.status.success() {
        // Per the feature's safety rule, a failed probe means "skip verification",
        // never "mark a possibly good download as broken".
        return Ok(None);
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut max_us: i64 = -1;
    for line in stdout.lines() {
        let line = line.trim();
        if let Some(value) = line.strip_prefix("out_time_us=") {
            if let Ok(us) = value.trim().parse::<i64>() {
                max_us = max_us.max(us);
            }
        }
    }
    if max_us <= 0 {
        return Ok(None);
    }
    Ok(Some(max_us as f64 / 1_000_000.0))
}

/// Detect a fragmented MP4 (fMP4) by looking for top-level `moof` boxes.
/// yt-dlp/ffmpeg merging HLS/DASH fragments can preserve fragmentation; such
/// files often show wrong durations and stall when seeking in common players.
pub fn is_fragmented_mp4(path: &Path) -> bool {
    use std::io::Read;
    let Ok(file) = std::fs::File::open(path) else {
        return false;
    };
    let len = file.metadata().map(|meta| meta.len()).unwrap_or(0);
    if len < 16 {
        return false;
    }
    let mut head = vec![0u8; len.min(256 * 1024) as usize];
    let Ok(mut file) = std::fs::File::open(path) else {
        return false;
    };
    if file.read_exact(&mut head).is_err() {
        return false;
    }
    let mut pos: u64 = 0;
    while pos + 8 <= len {
        let p = pos as usize;
        if p + 8 > head.len() {
            break;
        }
        let size32 = u32::from_be_bytes([head[p], head[p + 1], head[p + 2], head[p + 3]]) as u64;
        let kind = &head[p + 4..p + 8];
        let (size, header_len) = if size32 == 1 {
            if p + 16 > head.len() {
                break;
            }
            let large = u64::from_be_bytes([
                head[p + 8],
                head[p + 9],
                head[p + 10],
                head[p + 11],
                head[p + 12],
                head[p + 13],
                head[p + 14],
                head[p + 15],
            ]);
            (large, 16)
        } else if size32 == 0 {
            (len.saturating_sub(pos), 8)
        } else {
            (size32, 8)
        };
        if kind == b"moof" {
            return true;
        }
        if size < header_len {
            break;
        }
        pos = match pos.checked_add(size) {
            Some(next) => next,
            None => break,
        };
    }
    false
}

/// Remux a fragmented MP4 to a conventional `moov`-front MP4 (`-c copy`,
/// `+faststart`), replacing the original only after the new file is complete.
/// Returns `Ok(true)` when a remux happened, `Ok(false)` when no work was needed.
pub async fn normalize_fragmented_mp4(
    path: &Path,
    ffmpeg: &Path,
    timeout: Duration,
    cancel: CancellationToken,
) -> Result<bool, ToolRunError> {
    if !is_fragmented_mp4(path) {
        return Ok(false);
    }
    let ext = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("mp4")
        .to_ascii_lowercase();
    if !matches!(ext.as_str(), "mp4" | "m4v" | "mov") {
        return Ok(false);
    }
    let stem = path
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("video");
    let output = path.with_file_name(format!("{stem}.remux.mp4"));
    let backup = path.with_file_name(format!("{stem}.orig.{ext}"));
    let _ = tokio::fs::remove_file(&output).await;
    let _ = tokio::fs::remove_file(&backup).await;

    let mut cmd = Command::new(ffmpeg);
    cmd.args(["-y", "-hide_banner", "-loglevel", "error", "-nostdin", "-i"])
        .arg(path)
        .args([
            "-map",
            "0",
            "-c",
            "copy",
            "-movflags",
            "+faststart",
            "-f",
            "mp4",
        ])
        .arg(&output)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    isolate_process_group(&mut cmd);
    let fut = cmd.output();
    tokio::pin!(fut);
    let result = tokio::select! {
        biased;
        _ = cancel.cancelled() => {
            let _ = tokio::fs::remove_file(&output).await;
            return Err(ToolRunError::Canceled);
        }
        _ = tokio::time::sleep(timeout) => {
            let _ = tokio::fs::remove_file(&output).await;
            return Err(ToolRunError::Timeout);
        }
        result = &mut fut => result,
    };
    let output_result = match result {
        Ok(output) => output,
        Err(error) => {
            let _ = tokio::fs::remove_file(&output).await;
            return Err(ToolRunError::Failed(format!(
                "无法启动 ffmpeg 重封装：{error}"
            )));
        }
    };
    if !output_result.status.success() {
        let _ = tokio::fs::remove_file(&output).await;
        let stderr = String::from_utf8_lossy(&output_result.stderr);
        return Err(ToolRunError::Failed(last_error_line(
            &stderr,
            "ffmpeg 重封装 MP4 失败",
        )));
    }
    let valid = tokio::fs::metadata(&output)
        .await
        .map(|meta| meta.is_file() && meta.len() > 0)
        .unwrap_or(false)
        && !is_fragmented_mp4(&output);
    if !valid {
        let _ = tokio::fs::remove_file(&output).await;
        return Err(ToolRunError::Failed(
            "ffmpeg 未能生成可用的标准 MP4 文件".to_string(),
        ));
    }
    if let Err(error) = tokio::fs::rename(path, &backup).await {
        let _ = tokio::fs::remove_file(&output).await;
        return Err(ToolRunError::Failed(format!("无法替换原临时文件：{error}")));
    }
    match tokio::fs::rename(&output, path).await {
        Ok(()) => {
            let _ = tokio::fs::remove_file(&backup).await;
            Ok(true)
        }
        Err(error) => {
            let _ = tokio::fs::rename(&backup, path).await;
            let _ = tokio::fs::remove_file(&output).await;
            Err(ToolRunError::Failed(format!(
                "无法写入标准 MP4 文件：{error}"
            )))
        }
    }
}

/// Extract a JPEG poster frame from a local video using ffmpeg. Tries a frame
/// around 5s first (past black screens / play-button intros common in recorded
/// clips), then 1.5s and finally the first frame for very short clips.
pub async fn extract_video_frame(
    path: &Path,
    ffmpeg: &Path,
    timeout: Duration,
) -> Result<Vec<u8>, ToolRunError> {
    let mut last_error = "无法生成视频预览图".to_string();
    for seek in ["5", "1.5", "0"] {
        let mut cmd = Command::new(ffmpeg);
        cmd.args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-nostdin",
            "-ss",
            seek,
            "-i",
        ])
        .arg(path)
        .args([
            "-frames:v",
            "1",
            "-vf",
            "scale=640:-2:flags=lanczos",
            "-q:v",
            "4",
            "-f",
            "image2pipe",
            "-vcodec",
            "mjpeg",
            "pipe:1",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
        isolate_process_group(&mut cmd);
        match tokio::time::timeout(timeout, cmd.output()).await {
            Ok(Ok(output)) if output.status.success() && !output.stdout.is_empty() => {
                return Ok(output.stdout);
            }
            Ok(Ok(output)) => {
                let stderr = String::from_utf8_lossy(&output.stderr);
                if !stderr.trim().is_empty() {
                    last_error = last_error_line(&stderr, &last_error);
                }
            }
            Ok(Err(error)) => last_error = format!("无法运行 ffmpeg：{error}"),
            Err(_) => last_error = "生成视频预览图超时".to_string(),
        }
    }
    Err(ToolRunError::Failed(last_error))
}

// A hard exit bypasses shutdown(). Closing the last job handle then stops
// the downloader and its descendants before the next service reopens .part.
#[cfg(windows)]
pub(crate) fn hold_process_tree(
    child: &tokio::process::Child,
) -> std::io::Result<std::os::windows::io::OwnedHandle> {
    use std::os::windows::io::{FromRawHandle, OwnedHandle};
    use windows_sys::Win32::System::JobObjects::*;
    // SAFETY: the job handle becomes exclusively owned here. The child handle
    // is borrowed only during assignment and the limit struct outlives the call.
    unsafe {
        let raw = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if raw.is_null() {
            return Err(std::io::Error::last_os_error());
        }
        let job = OwnedHandle::from_raw_handle(raw);
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            raw,
            JobObjectExtendedLimitInformation,
            (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            std::mem::size_of_val(&info) as u32,
        ) == 0
        {
            return Err(std::io::Error::last_os_error());
        }
        if let Some(handle) = child.raw_handle() {
            if AssignProcessToJobObject(raw, handle) == 0 {
                return Err(std::io::Error::last_os_error());
            }
        }
        Ok(job)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(feature = "downloads")]
    use std::io::Write;

    #[test]
    fn binary_names_have_platform_extension() {
        let names = binary_names("yt-dlp");
        #[cfg(windows)]
        assert_eq!(names, vec!["yt-dlp.exe"]);
        #[cfg(not(windows))]
        assert_eq!(names, vec!["yt-dlp"]);
    }

    #[test]
    fn error_line_prefers_explicit_youtube_style_error() {
        let stderr = "[download] 10%\nERROR: Video unavailable\nanother line";
        assert_eq!(last_error_line(stderr, ""), "ERROR: Video unavailable");
    }

    #[test]
    fn fragmented_mp4_detection_reads_top_level_boxes() {
        let dir = tempfile::tempdir().unwrap();
        let standard = dir.path().join("standard.mp4");
        let fragmented = dir.path().join("fragmented.mp4");
        let box_bytes = |kind: &[u8; 4], payload: usize| {
            let mut bytes = Vec::with_capacity(8 + payload);
            bytes.extend_from_slice(&((8 + payload) as u32).to_be_bytes());
            bytes.extend_from_slice(kind);
            bytes.extend(std::iter::repeat_n(0u8, payload));
            bytes
        };
        let mut std_data = box_bytes(b"ftyp", 16);
        std_data.extend(box_bytes(b"moov", 32));
        std_data.extend(box_bytes(b"mdat", 64));
        std::fs::write(&standard, &std_data).unwrap();
        let mut frag_data = box_bytes(b"ftyp", 16);
        frag_data.extend(box_bytes(b"moov", 32));
        frag_data.extend(box_bytes(b"moof", 24));
        frag_data.extend(box_bytes(b"mdat", 64));
        std::fs::write(&fragmented, &frag_data).unwrap();
        assert!(!is_fragmented_mp4(&standard));
        assert!(is_fragmented_mp4(&fragmented));
    }

    #[tokio::test]
    async fn normalizes_fragmented_mp4_when_ffmpeg_is_available() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("fragmented.mp4");
        let status = std::process::Command::new("ffmpeg")
            .args([
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "color=c=black:s=64x64:d=2:r=10",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:duration=2",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-movflags",
                "frag_keyframe+empty_moov",
                "-f",
                "mp4",
            ])
            .arg(&source)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        let Ok(status) = status else {
            return;
        };
        if !status.success() || !is_fragmented_mp4(&source) {
            return;
        }
        let ffmpeg = PathBuf::from("ffmpeg");
        let changed = normalize_fragmented_mp4(
            &source,
            &ffmpeg,
            Duration::from_secs(30),
            CancellationToken::new(),
        )
        .await
        .unwrap();
        assert!(changed);
        assert!(!is_fragmented_mp4(&source));
        let remux_leftover = dir.path().join("fragmented.remux.mp4");
        assert!(!remux_leftover.exists());
        let backup_leftover = dir.path().join("fragmented.orig.mp4");
        assert!(!backup_leftover.exists());
    }

    #[tokio::test]
    async fn extracts_video_frame_when_ffmpeg_is_available() {
        let dir = tempfile::tempdir().unwrap();
        let clip = dir.path().join("clip.mp4");
        let status = std::process::Command::new("ffmpeg")
            .args([
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "color=c=red:s=320x180:d=2:r=10",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-movflags",
                "+faststart",
            ])
            .arg(&clip)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        let Ok(status) = status else {
            return;
        };
        if !status.success() {
            return;
        }
        let bytes = extract_video_frame(&clip, Path::new("ffmpeg"), Duration::from_secs(20))
            .await
            .unwrap();
        assert!(bytes.len() > 1000);
        assert!(bytes.starts_with(&[0xFF, 0xD8]));
    }

    #[test]
    #[cfg(feature = "downloads")]
    fn extracts_ffmpeg_and_ffprobe_from_zip_bundle() {
        let mut buffer = Cursor::new(Vec::new());
        {
            let mut writer = zip::ZipWriter::new(&mut buffer);
            let options = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Stored);
            let ffmpeg_name = format!("bundle/bin/{}", binary_file_name("ffmpeg"));
            let ffprobe_name = format!("bundle/bin/{}", binary_file_name("ffprobe"));
            writer.start_file(ffmpeg_name, options).unwrap();
            writer.write_all(b"FFMPEG-BINARY").unwrap();
            writer.start_file(ffprobe_name, options).unwrap();
            writer.write_all(b"FFPROBE-BINARY").unwrap();
            writer.finish().unwrap();
        }
        let (ffmpeg, ffprobe) = extract_ffmpeg_from_zip(&buffer.into_inner()).unwrap();
        assert_eq!(ffmpeg, b"FFMPEG-BINARY");
        assert_eq!(ffprobe, b"FFPROBE-BINARY");
    }

    #[test]
    fn managed_tool_dirs_prefer_tools_bin() {
        let data = Path::new("/tmp/meridian-data");
        let dirs = managed_tool_dirs(data);
        assert_eq!(dirs[0], data.join("tools").join("bin"));
        assert_eq!(dirs[1], data.join("tools"));
    }

    #[tokio::test]
    #[cfg(feature = "downloads")]
    async fn rejects_unknown_tool_download_target() {
        let dir = tempfile::tempdir().unwrap();
        let error = install_managed_tool(dir.path(), "unknown-tool")
            .await
            .unwrap_err();
        assert!(error.contains("不支持下载该工具"));
    }
}
