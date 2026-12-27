//! Video poster thumbnails:
//! - local files are rendered on demand with ffmpeg and cached in data_dir;
//! - archive/parse cards use a cached server-side fetch of the source
//!   thumbnail (with the source site's Referer, which many CDNs require).

use crate::error::CoreError;
use crate::models::{now_ms, AccessScope};
use crate::modules::files::paths::file_kind_from_name;
use crate::platform::tools::{extract_video_frame, ToolRunError};
use crate::service::AppService;
#[cfg(any(feature = "downloads", feature = "library"))]
use reqwest::header::REFERER;
use sha2::{Digest, Sha256};
#[cfg(any(feature = "downloads", feature = "library"))]
use sqlx::Row;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, UNIX_EPOCH};
use tokio::sync::Semaphore;

#[cfg(any(feature = "downloads", feature = "library"))]
const MAX_THUMB_BYTES: usize = 12 * 1024 * 1024;
#[cfg(any(feature = "downloads", feature = "library"))]
const BROWSER_UA: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

fn thumb_semaphore() -> &'static Semaphore {
    static SEM: OnceLock<Semaphore> = OnceLock::new();
    SEM.get_or_init(|| Semaphore::new(4))
}

fn sha256_hex(input: &str) -> String {
    hex::encode(Sha256::digest(input.as_bytes()))
}

fn detect_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("image/jpeg")
    } else if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        Some("image/png")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

async fn read_cached(path: &Path) -> Option<Vec<u8>> {
    let bytes = tokio::fs::read(path).await.ok()?;
    if bytes.is_empty() {
        None
    } else {
        Some(bytes)
    }
}

async fn write_cache_atomic(dir: &Path, path: &Path, bytes: &[u8]) -> Result<(), std::io::Error> {
    tokio::fs::create_dir_all(dir).await?;
    let temp = dir.join(format!(
        ".tmp-{}-{}",
        now_ms(),
        uuid::Uuid::new_v4().simple()
    ));
    tokio::fs::write(&temp, bytes).await?;
    match tokio::fs::rename(&temp, path).await {
        Ok(()) => {
            schedule_trim(dir);
            Ok(())
        }
        Err(error) => {
            let _ = tokio::fs::remove_file(&temp).await;
            Err(error)
        }
    }
}

#[cfg(any(test, feature = "library", feature = "downloads"))]
fn referer_candidates(webpage_url: &str, thumbnail_url: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut push = |url: &str, fallback_www: bool| {
        if let Ok(parsed) = url::Url::parse(url) {
            if let Some(host) = parsed.host_str() {
                let origin = format!("{}://{}/", parsed.scheme(), host);
                if !out.contains(&origin) {
                    out.push(origin);
                }
                if fallback_www && host.ends_with("pornhub.com") && host != "www.pornhub.com" {
                    let www = "https://www.pornhub.com/".to_string();
                    if !out.contains(&www) {
                        out.push(www);
                    }
                }
            }
        }
    };
    push(webpage_url, true);
    push(thumbnail_url, false);
    out
}

// Fixed stripes bound memory even if clients request many different files.
// Identical misses serialize before taking a decode slot.
fn cache_lock(key: &str) -> &'static tokio::sync::Mutex<()> {
    static LOCKS: [tokio::sync::Mutex<()>; 64] = [const { tokio::sync::Mutex::const_new(()) }; 64];
    &LOCKS[usize::from_str_radix(&key[..2], 16).unwrap_or_default() % LOCKS.len()]
}

#[cfg(target_os = "macos")]
fn image_thumbnail(path: &Path, edge: u32) -> Result<Vec<u8>, CoreError> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    extern "C" {
        fn meridian_thumbnail(
            path: *const std::ffi::c_char,
            edge: u32,
            out: *mut u8,
            capacity: usize,
        ) -> usize;
    }
    let path = CString::new(path.as_os_str().as_bytes())
        .map_err(|_| CoreError::bad_request("无效图片路径"))?;
    let mut bytes = vec![0; (edge as usize).pow(2) * 4 + 65536];
    // SAFETY: path is a live NUL-terminated string, out is writable for
    // capacity bytes and the synchronous bridge retains neither pointer.
    let len = unsafe { meridian_thumbnail(path.as_ptr(), edge, bytes.as_mut_ptr(), bytes.len()) };
    if len == 0 || len > bytes.len() {
        return Err(CoreError::bad_request("无法解码图片或图片尺寸过大"));
    }
    bytes.truncate(len);
    Ok(bytes)
}

fn schedule_trim(dir: &Path) {
    use std::sync::atomic::{AtomicUsize, Ordering};
    static WRITES: AtomicUsize = AtomicUsize::new(0);
    if !WRITES.fetch_add(1, Ordering::Relaxed).is_multiple_of(64) {
        return;
    }
    let dir = dir.to_owned();
    tokio::task::spawn_blocking(move || {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        let mut items = entries
            .flatten()
            .filter_map(|entry| {
                let name = entry.file_name();
                let name = name.to_str()?;
                if !(name.starts_with("file-") || name.starts_with("media-")) {
                    return None;
                }
                let meta = entry.metadata().ok()?;
                Some((meta.modified().ok()?, meta.len(), entry.path()))
            })
            .collect::<Vec<_>>();
        let mut total: u64 = items.iter().map(|x| x.1).sum();
        if total > 512 * 1024 * 1024 {
            items.sort_unstable_by_key(|x| x.0);
            for (_, size, path) in items {
                if total <= 448 * 1024 * 1024 {
                    break;
                }
                if std::fs::remove_file(path).is_ok() {
                    total -= size;
                }
            }
        }
    });
}

impl AppService {
    fn thumb_cache_dir(&self) -> PathBuf {
        self.inner.config.data_dir.join("thumb-cache")
    }

    /// Generate (or read cached) JPEG poster for a local video inside the
    /// shared root. Returns `(bytes, content_type)`.
    pub async fn file_thumbnail(&self, rel: &str) -> Result<(Vec<u8>, String), CoreError> {
        self.file_thumbnail_scoped(AccessScope::Local, rel).await
    }

    pub async fn file_thumbnail_scoped(
        &self,
        scope: AccessScope,
        rel: &str,
    ) -> Result<(Vec<u8>, String), CoreError> {
        self.thumbnail_for_size(scope, rel, 480).await
    }

    pub async fn thumbnail_for_size(
        &self,
        scope: AccessScope,
        rel: &str,
        requested: u32,
    ) -> Result<(Vec<u8>, String), CoreError> {
        let (_, canonical) = self.resolve_file_for_read_scoped(scope, rel).await?;
        let name = canonical
            .file_name()
            .and_then(|value| value.to_str())
            .unwrap_or("");
        let edge = match file_kind_from_name(name).as_str() {
            "video" => 0,
            "image" if cfg!(target_os = "macos") => match requested {
                0..=192 => 192,
                193..=480 => 480,
                _ => 1600,
            },
            _ => return Err(CoreError::bad_request("此文件不支持缩略图")),
        };
        let metadata = tokio::fs::metadata(&canonical).await?;
        let modified = metadata
            .modified()
            .ok()
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
            .map(|duration| duration.as_nanos())
            .unwrap_or(0);
        let canonical_key = crate::platform::settings::display_path(&canonical);
        let key = sha256_hex(&format!(
            "file-v2-{edge}\u{1f}{}\u{1f}{}\u{1f}{}",
            canonical_key,
            metadata.len(),
            modified
        ));
        let cache_dir = self.thumb_cache_dir();
        let cache_path = cache_dir.join(format!("file-{key}.jpg"));
        if let Some(bytes) = read_cached(&cache_path).await {
            return Ok((bytes, "image/jpeg".to_string()));
        }
        let _lock = cache_lock(&key).lock().await;
        let _permit = thumb_semaphore()
            .acquire()
            .await
            .map_err(|_| CoreError::bad_request("预览图队列已关闭"))?;
        if let Some(bytes) = read_cached(&cache_path).await {
            return Ok((bytes, "image/jpeg".to_string()));
        }
        #[cfg(target_os = "macos")]
        if edge != 0 {
            let bytes = tokio::task::spawn_blocking(move || {
                // Hold the permit through decode even when the browser cancels.
                let _permit = _permit;
                image_thumbnail(&canonical, edge)
            })
            .await
            .map_err(std::io::Error::other)??;
            let _ = write_cache_atomic(&cache_dir, &cache_path, &bytes).await;
            return Ok((bytes, "image/jpeg".into()));
        }
        let ffmpeg = self.ffmpeg().ok_or_else(|| {
            CoreError::ToolUnavailable("未找到 ffmpeg，无法生成视频预览图".to_string())
        })?;
        let bytes = extract_video_frame(&canonical, &ffmpeg, Duration::from_secs(20))
            .await
            .map_err(|error| match error {
                ToolRunError::Canceled => CoreError::bad_request("生成视频预览图已取消"),
                ToolRunError::Timeout => CoreError::bad_request("生成视频预览图超时"),
                ToolRunError::Failed(message) => {
                    CoreError::bad_request(format!("无法生成视频预览图：{message}"))
                }
            })?;
        if detect_image_mime(&bytes) != Some("image/jpeg") {
            return Err(CoreError::bad_request("ffmpeg 未返回有效的 JPEG 预览图"));
        }
        let _ = write_cache_atomic(&cache_dir, &cache_path, &bytes).await;
        Ok((bytes, "image/jpeg".to_string()))
    }

    /// Fetch (and cache) the source thumbnail for an archived video. The
    /// source site's Referer is attached because hotlink protection commonly
    /// rejects direct browser requests.
    #[cfg(any(feature = "downloads", feature = "library"))]
    pub async fn video_thumbnail(&self, video_id: i64) -> Result<(Vec<u8>, String), CoreError> {
        let row = sqlx::query("SELECT thumbnail_url, webpage_url FROM videos WHERE id = ? LIMIT 1")
            .bind(video_id)
            .fetch_optional(&self.inner.pool)
            .await?
            .ok_or_else(|| CoreError::not_found("媒体档案不存在"))?;
        let thumbnail_url: Option<String> = row.try_get("thumbnail_url")?;
        let thumbnail_url = thumbnail_url
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .ok_or_else(|| CoreError::not_found("该档案没有来源封面"))?;
        if !thumbnail_url.starts_with("http://") && !thumbnail_url.starts_with("https://") {
            return Err(CoreError::bad_request("封面地址无效"));
        }
        let webpage_url: Option<String> = row.try_get("webpage_url")?;
        let webpage_url = webpage_url.unwrap_or_default();
        let cache_dir = self.thumb_cache_dir();
        let key = sha256_hex(&format!("video\u{1f}{thumbnail_url}"));
        let cache_path = cache_dir.join(format!("media-{key}.img"));
        if let Some(bytes) = read_cached(&cache_path).await {
            let mime = detect_image_mime(&bytes).unwrap_or("image/jpeg");
            return Ok((bytes, mime.to_string()));
        }
        let _permit = thumb_semaphore()
            .acquire()
            .await
            .map_err(|_| CoreError::bad_request("预览图队列已关闭"))?;
        if let Some(bytes) = read_cached(&cache_path).await {
            let mime = detect_image_mime(&bytes).unwrap_or("image/jpeg");
            return Ok((bytes, mime.to_string()));
        }
        let client = reqwest::Client::builder()
            .user_agent(BROWSER_UA)
            .timeout(Duration::from_secs(15))
            .redirect(reqwest::redirect::Policy::limited(3))
            .build()
            .map_err(|error| CoreError::bad_request(format!("无法创建封面下载客户端：{error}")))?;
        let referers = referer_candidates(&webpage_url, &thumbnail_url);
        let mut attempts: Vec<Option<&str>> =
            referers.iter().map(|value| Some(value.as_str())).collect();
        if attempts.is_empty() {
            attempts.push(None);
        }
        let mut last_error = String::new();
        for referer in attempts {
            let mut request = client.get(&thumbnail_url);
            if let Some(referer) = referer {
                request = request.header(REFERER, referer);
            }
            let response = match request.send().await {
                Ok(response) => response,
                Err(error) => {
                    last_error = error.to_string();
                    continue;
                }
            };
            if !response.status().is_success() {
                last_error = format!("HTTP {}", response.status().as_u16());
                continue;
            }
            if response
                .content_length()
                .map(|length| length > MAX_THUMB_BYTES as u64)
                .unwrap_or(false)
            {
                last_error = "封面文件过大".to_string();
                continue;
            }
            let bytes = match response.bytes().await {
                Ok(bytes) if bytes.len() <= MAX_THUMB_BYTES => bytes.to_vec(),
                Ok(_) => {
                    last_error = "封面文件过大".to_string();
                    continue;
                }
                Err(error) => {
                    last_error = error.to_string();
                    continue;
                }
            };
            let Some(mime) = detect_image_mime(&bytes) else {
                last_error = "来源返回的不是图片".to_string();
                continue;
            };
            let _ = write_cache_atomic(&cache_dir, &cache_path, &bytes).await;
            return Ok((bytes, mime.to_string()));
        }
        Err(CoreError::not_found(format!(
            "无法获取来源封面：{last_error}"
        )))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_common_image_formats() {
        assert_eq!(
            detect_image_mime(&[0xFF, 0xD8, 0xFF, 0xE0]),
            Some("image/jpeg")
        );
        assert_eq!(
            detect_image_mime(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]),
            Some("image/png")
        );
        assert_eq!(detect_image_mime(b"<html>no</html>"), None);
    }

    #[test]
    fn referer_candidates_prefer_page_origin_and_pornhub_www() {
        let refs = referer_candidates(
            "https://cn.pornhub.com/view_video.php?viewkey=x",
            "https://pix-cdn77.phncdn.com/x.jpg",
        );
        assert_eq!(refs[0], "https://cn.pornhub.com/");
        assert!(refs.contains(&"https://www.pornhub.com/".to_string()));
        assert!(refs.contains(&"https://pix-cdn77.phncdn.com/".to_string()));
    }
}
