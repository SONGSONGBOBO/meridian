//! Only directories with a generated ID and this workspace's ownership marker
//! belong to us. Never follow a redirect while reading or pruning a transfer.
use super::workers::DownloadFailure;
use crate::{
    models::*,
    platform::{db::root_identity, tools},
    AppService, CoreError,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    ffi::OsString,
    fs,
    path::{Path, PathBuf},
    time::Duration,
};
use tokio_util::sync::CancellationToken;

const CACHE: &str = ".meridian-downloads";
fn valid_id(id: &str) -> bool {
    id.strip_prefix("dl_")
        .is_some_and(|s| s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit()))
}

fn check_dir(dir: &Path) -> Result<(), CoreError> {
    if !fs::symlink_metadata(dir)?.is_dir() || fs::canonicalize(dir)? != dir {
        return Err(CoreError::forbidden("下载暂存路径不是独立目录"));
    }
    Ok(())
}

fn owned(dir: &Path, owner: &str) -> bool {
    let marker = dir.join(".owner");
    check_dir(dir).is_ok()
        && fs::symlink_metadata(&marker).is_ok_and(|m| m.is_file() && m.len() == owner.len() as u64)
        && fs::read_to_string(marker).is_ok_and(|s| s == owner)
}

fn bytes_in(dir: &Path, media_only: bool) -> Result<u64, CoreError> {
    check_dir(dir)?;
    let mut bytes = 0;
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let meta = fs::symlink_metadata(entry.path())?;
        let filename = entry.file_name();
        let name = filename.to_string_lossy();
        if meta.is_dir() {
            bytes += bytes_in(&entry.path(), media_only)?;
        } else if !meta.is_file() || fs::canonicalize(entry.path())? != entry.path() {
            return Err(CoreError::forbidden("下载缓存包含不安全的链接"));
        } else if !media_only
            || (name.starts_with(".meridian-tmp-")
                && !name.ends_with(".ytdl")
                && !name.contains(".part-Frag"))
        {
            bytes += meta.len();
        }
    }
    Ok(bytes)
}

impl AppService {
    fn transfer_owner(&self) -> String {
        root_identity(&self.inner.config.data_dir)
    }

    pub(super) fn transfer_dir(
        &self,
        id: &str,
        create: bool,
    ) -> Result<Option<PathBuf>, CoreError> {
        if !valid_id(id) {
            return Err(CoreError::bad_request("无效的下载任务编号"));
        }
        let base = self.inner.root.join(CACHE);
        check_dir(&self.inner.root)?;
        if create && !base.try_exists()? {
            if let Err(e) = fs::create_dir(&base) {
                if e.kind() != std::io::ErrorKind::AlreadyExists {
                    return Err(e.into());
                }
            }
        }
        if !base.try_exists()? {
            return Ok(None);
        }
        check_dir(&base)?;
        let dir = base.join(id);
        let owner = self.transfer_owner();
        if create && !dir.try_exists()? {
            fs::create_dir(&dir)?;
            fs::write(dir.join(".owner"), &owner)?;
        }
        if !dir.try_exists()? {
            return Ok(None);
        }
        if !owned(&dir, &owner) {
            return Err(CoreError::forbidden("无法确认暂存数据所属工作区"));
        }
        Ok(Some(dir))
    }

    pub(super) fn checkpoint_size(&self, id: &str) -> Option<u64> {
        bytes_in(&self.transfer_dir(id, false).ok()??, true).ok()
    }

    pub(super) async fn remove_transfer(&self, id: &str) -> Result<(), CoreError> {
        if let Some(dir) = self.transfer_dir(id, false)? {
            bytes_in(&dir, false)?;
            tokio::fs::remove_dir_all(dir).await?;
        }
        Ok(())
    }
    pub(super) async fn discard_transfer(&self, id: &str) {
        if let Err(err) = self.remove_transfer(id).await {
            tracing::warn!(%id,%err,"retaining inaccessible download cache");
        }
    }

    pub async fn transfer_storage(
        &self,
        prune_days: Option<u32>,
    ) -> Result<TransferStorage, CoreError> {
        let _guard = self.inner.download_control.lock().await;
        self.ensure_running()?;
        let active: HashSet<String> = sqlx::query_scalar("SELECT id FROM download_jobs")
            .fetch_all(&self.inner.pool)
            .await?
            .into_iter()
            .collect();
        let base = self.inner.root.join(CACHE);
        let owner = self.transfer_owner();
        tokio::task::spawn_blocking(move || {
            let mut stats = TransferStorage::default();
            if !base.try_exists()? {
                return Ok(stats);
            }
            check_dir(&base)?;
            for entry in fs::read_dir(&base)? {
                let entry = entry?;
                let id = entry.file_name().to_string_lossy().to_string();
                if !valid_id(&id) || !owned(&entry.path(), &owner) {
                    continue;
                }
                let Ok(bytes) = bytes_in(&entry.path(), false) else {
                    continue;
                };
                if active.contains(&id) {
                    stats.active_bytes += bytes;
                    continue;
                }
                let age = entry.metadata()?.modified()?.elapsed().unwrap_or_default();
                if prune_days.is_some_and(|days| age.as_secs() >= u64::from(days) * 86400) {
                    fs::remove_dir_all(entry.path())?;
                    stats.removed_bytes += bytes;
                } else {
                    stats.orphan_count += 1;
                    stats.orphan_bytes += bytes;
                }
            }
            Ok(stats)
        })
        .await
        .map_err(|e| CoreError::conflict(e.to_string()))?
    }
}

fn fingerprint(raw: &Value) -> String {
    // Expiring query strings and temporary hosts are deliberately excluded.
    let formats = raw["requested_formats"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_else(|| std::slice::from_ref(raw));
    let streams: Vec<_> = formats
        .iter()
        .map(|f| {
            let fragments: Vec<_> = f["fragments"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|frag| {
                    let path = frag["path"]
                        .as_str()
                        .or_else(|| frag["url"].as_str())
                        .unwrap_or("")
                        .split('?')
                        .next();
                    json!([path, frag["duration"], frag["range"]])
                })
                .collect();
            json!([
                f["format_id"],
                f["ext"],
                f["protocol"],
                f["width"],
                f["height"],
                f["fps"],
                f["vcodec"],
                f["acodec"],
                f["asr"],
                f["language"],
                f["filesize"],
                fragments
            ])
        })
        .collect();
    hex::encode(Sha256::digest(
        json!([raw["id"], raw["extractor_key"], raw["duration"], streams]).to_string(),
    ))
}

fn fragment_state_ok(dir: &Path) -> bool {
    let Ok(entries) = fs::read_dir(dir) else {
        return false;
    };
    entries.flatten().all(|entry| {
        let path = entry.path();
        if path.extension().is_none_or(|s| s != "part")
            || entry.file_name().to_string_lossy().contains(".part-Frag")
        {
            return true;
        }
        let Some(index) = fs::read(path.with_extension("ytdl"))
            .ok()
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
            .and_then(|data| {
                data.pointer("/downloader/current_fragment/index")
                    .and_then(Value::as_u64)
            })
        else {
            return false;
        };
        entry
            .metadata()
            .is_ok_and(|meta| (meta.len() > 0) == (index > 0))
    })
}

fn media_request(client: &reqwest::Client, f: &Value) -> Option<reqwest::RequestBuilder> {
    let mut req = client.get(f["url"].as_str()?);
    for (key, value) in f["http_headers"].as_object().into_iter().flatten() {
        if let Some(value) = value.as_str() {
            req = req.header(key, value);
        }
    }
    Some(req)
}

// HLS media playlists often have no expanded fragments in yt-dlp metadata.
// Only store a digest of playlist structure and paths, never the signed URLs.
async fn hls_identity(client: &reqwest::Client, raw: &Value) -> Option<String> {
    let streams = raw["requested_formats"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_else(|| std::slice::from_ref(raw));
    let mut digest = Sha256::new();
    for stream in streams {
        if !stream["protocol"].as_str().unwrap_or("").contains("m3u8") {
            continue;
        }
        let mut response = media_request(client, stream)?
            .send()
            .await
            .ok()?
            .error_for_status()
            .ok()?;
        let mut data = Vec::new();
        while let Some(chunk) = response.chunk().await.ok()? {
            if data.len() + chunk.len() > 4 * 1024 * 1024 {
                return None;
            }
            data.extend_from_slice(&chunk);
        }
        let text = std::str::from_utf8(&data).ok()?;
        if !text.contains("#EXT-X-ENDLIST") {
            return None;
        }
        for line in text.lines().map(str::trim).filter(|s| !s.is_empty()) {
            let path = line.split('?').next()?;
            digest.update(path.as_bytes());
            digest.update(b"\n");
        }
    }
    Some(hex::encode(digest.finalize()))
}

async fn compatible_http(
    client: &reqwest::Client,
    raw: &Value,
    dir: &Path,
    total: Option<u64>,
) -> Result<bool, DownloadFailure> {
    use std::io::{Read, Seek, SeekFrom};
    use DownloadFailure::*;
    let streams = raw["requested_formats"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_else(|| std::slice::from_ref(raw));
    for stream in streams {
        if !matches!(stream["protocol"].as_str(), Some("http" | "https")) {
            continue;
        }
        let Some(req) = media_request(client, stream) else {
            return Ok(false);
        };
        let file_id = stream["format_id"].as_str().unwrap_or("");
        let files = fs::read_dir(dir).map_err(|e| Unavailable(e.to_string()))?;
        let Some(entry) = files.flatten().find(|e| {
            let name = e.file_name();
            let name = name.to_string_lossy();
            name.ends_with(".part")
                && !name.contains(".part-Frag")
                && (streams.len() == 1 || name.contains(&format!(".f{file_id}.")))
        }) else {
            continue;
        };
        let mut file = fs::File::open(entry.path()).map_err(|e| Unavailable(e.to_string()))?;
        let end = file
            .metadata()
            .map_err(|e| Unavailable(e.to_string()))?
            .len();
        if end == 0 {
            continue;
        }
        let start = end.saturating_sub(8192);
        let mut original = vec![0; (end - start) as usize];
        file.seek(SeekFrom::Start(start))
            .and_then(|_| file.read_exact(&mut original))
            .map_err(|e| Unavailable(e.to_string()))?;
        let mut res = req
            .header("Range", format!("bytes={start}-{}", end - 1))
            .send()
            .await
            .map_err(|e| {
                Failed(if e.is_timeout() {
                    "连接超时".into()
                } else {
                    "Connection reset during resume check".into()
                })
            })?;
        if res.status().is_client_error() && res.status().as_u16() != 416
            || res.status().is_server_error()
        {
            return Err(Failed(format!(
                "HTTP Error {}，断点检查失败",
                res.status().as_u16()
            )));
        }
        let range = res
            .headers()
            .get("content-range")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        let size = range
            .rsplit_once('/')
            .and_then(|(_, s)| s.parse::<u64>().ok());
        let expected = if streams.len() == 1 {
            total
        } else {
            stream["filesize"].as_u64()
        };
        if res.status() != 206
            || !range.starts_with(&format!("bytes {start}-{}/", end - 1))
            || expected.zip(size).is_some_and(|(a, b)| a != b)
        {
            return Ok(false);
        }
        let mut pos = 0;
        while let Some(chunk) = res
            .chunk()
            .await
            .map_err(|_| Failed("Connection reset during resume check".into()))?
        {
            if original.get(pos..pos + chunk.len()) != Some(chunk.as_ref()) {
                return Ok(false);
            }
            pos += chunk.len();
        }
        if pos != original.len() {
            return Ok(false);
        }
    }
    Ok(true)
}

impl AppService {
    pub(super) async fn prepare_transfer(
        &self,
        job: &DownloadTask,
        dir: &Path,
        policy: &DownloadPolicy,
        program: &Path,
        token: &CancellationToken,
    ) -> Result<Vec<u8>, DownloadFailure> {
        use DownloadFailure::*;
        let socket = policy.socket_timeout_secs.to_string();
        let mut args: Vec<OsString> = [
            "--ignore-config",
            "--dump-single-json",
            "--no-playlist",
            "--no-warnings",
            "--no-color",
            "--skip-download",
            "--socket-timeout",
            &socket,
            "--extractor-retries",
            "0",
            "--retries",
            "0",
            "-f",
            &job.format_selector,
        ]
        .into_iter()
        .map(OsString::from)
        .collect();
        for plugin in tools::yt_dlp_plugin_dirs(&self.inner.config) {
            args.push("--plugin-dirs".into());
            args.push(plugin.into_os_string());
        }
        args.push(job.url.clone().into());
        let out = tools::run_capture(
            program,
            args,
            Duration::from_secs(self.parser_options().parse_timeout_secs),
            token.clone(),
            &self.inner.config.tool_env,
            "yt-dlp",
        )
        .await
        .map_err(|e| Failed(e.message()))?;
        let raw = tools::parse_json_output(&out, "yt-dlp").map_err(|e| Failed(e.message()))?;
        let info = super::parse::parse_info_from_raw(&raw, &job.url).map_err(Failed)?;
        if info.source_id != job.source_id || !info.extractor.eq_ignore_ascii_case(&job.extractor) {
            return Err(Unavailable(
                "来源 ID 或解析站点已变更，请重新解析原链接".into(),
            ));
        }
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(policy.socket_timeout_secs.into()))
            .build()
            .map_err(|e| Failed(e.to_string()))?;
        let playlist = tokio::select! {
            _=token.cancelled()=>return Err(Canceled),
            hash=hls_identity(&client,&raw)=>hash,
        };
        let signature = format!(
            "{}:{}",
            fingerprint(&raw),
            playlist.as_deref().unwrap_or("unknown")
        );
        let manifest = dir.join(".identity");
        let bytes = bytes_in(dir, true).map_err(|e| Unavailable(e.to_string()))?;
        if bytes > 0 || job.downloaded_bytes > 0 {
            let protocol = raw["protocol"].as_str().unwrap_or("");
            let incompatible = if bytes == 0 {
                Some("找不到原始断点")
            } else if !policy.resume_enabled {
                Some("断点续传已关闭")
            } else if playlist.is_none() {
                Some("无法核对点播分片清单")
            } else if info.is_live {
                Some("直播不支持断点续传")
            } else if fs::read_to_string(&manifest).ok().as_ref() != Some(&signature) {
                Some("媒体格式或分片信息已改变")
            } else if (protocol.contains("m3u8") || protocol.contains("dash"))
                && !fragment_state_ok(dir)
            {
                Some("分片索引缺失或损坏")
            } else {
                None
            };
            let mut problem = incompatible;
            if problem.is_none() {
                let compatible = tokio::select! {
                    _=token.cancelled()=>return Err(Canceled),
                    result=compatible_http(&client,&raw,dir,job.total_bytes)=>result?,
                };
                if !compatible {
                    problem = Some("服务器不支持续传或远端文件内容已变化");
                }
            }
            if let Some(reason) = problem {
                if !policy.restart_invalid {
                    return Err(Invalid(format!("{reason}，断点已保留。确认后可从头下载")));
                }
                self.remove_transfer(&job.id)
                    .await
                    .map_err(|e| Unavailable(e.to_string()))?;
                self.transfer_dir(&job.id, true)
                    .map_err(|e| Unavailable(e.to_string()))?;
                self.persist_job_progress(&job.id, "downloading", 0, None, None, None)
                    .await;
            }
        }
        fs::write(manifest, signature).map_err(|e| Unavailable(e.to_string()))?;
        serde_json::to_vec(&raw).map_err(|e| Failed(e.to_string()))
    }
}
