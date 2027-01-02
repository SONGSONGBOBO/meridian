//! Programme reservations belong to the active root. Only a physical host can
//! create, cancel or delete one. Private filenames never come from a channel.
use super::{
    bad,
    catalog::{self, admin, Recording},
    engine, id, now,
    playback::Input,
    Live, Result,
};
use crate::error::{ApiJson, ApiResult};
use axum::{
    extract::{Extension, Path},
    Json,
};
use meridian_core::{models::ClientIdentity, CoreError};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    path::{Path as FsPath, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::{
    fs,
    io::{AsyncReadExt, AsyncSeekExt},
};
use tokio_util::sync::CancellationToken;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Schedule {
    channel_id: String,
    #[serde(default)]
    line_id: String,
    #[serde(default)]
    title: String,
    start: i64,
    end: i64,
}
fn host() -> ClientIdentity {
    ClientIdentity {
        device_id: None,
        local: true,
        name: String::new(),
    }
}
fn valid_id(s: &str) -> bool {
    s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit())
}
pub(super) async fn schedule(
    Extension(live): Extension<Arc<Live>>,
    Extension(who): Extension<ClientIdentity>,
    ApiJson(x): ApiJson<Schedule>,
) -> ApiResult<Value> {
    admin(&who)?;
    live.ffmpeg()?;
    let current = now();
    if x.end <= current
        || x.start > current + 366 * 86400
        || x.start < current - 43200
        || x.end <= x.start
        || x.end > x.start + 43200
        || x.title.chars().count() > 200
        || x.title.chars().any(char::is_control)
    {
        return Err(bad("请检查节目名称和起止时间，单次最多录制 12 小时").into());
    }
    let key = id();
    live.edit(|book| {
        let (s, l) = book.select(&who, &x.channel_id, &x.line_id)?;
        if book.recordings.len() >= catalog::MAX_RECORDINGS {
            return Err(bad("录像列表已满，请先移除不需要的录像"));
        }
        if book.recordings.iter().any(|r| {
            r.channel_id == x.channel_id
                && r.start == x.start
                && r.end == x.end
                && matches!(r.status.as_str(), "scheduled" | "recording")
        }) {
            return Err(CoreError::conflict("该节目已经预约录制"));
        }
        let title = if x.title.trim().is_empty() {
            l.entry.name.clone()
        } else {
            x.title.trim().into()
        };
        let record = Recording {
            id: key.clone(),
            channel_id: x.channel_id,
            line_id: l.id.clone(),
            source_id: s.id.clone(),
            title,
            start: x.start,
            end: x.end,
            status: "scheduled".into(),
            error: String::new(),
            actual_end: 0,
            bytes: 0,
        };
        book.recordings.push(record);
        Ok(())
    })
    .await?;
    live.wake.notify_one();
    Ok(Json(json!({"id":key})))
}
pub(super) async fn stop(
    Extension(live): Extension<Arc<Live>>,
    Extension(who): Extension<ClientIdentity>,
    Path(rid): Path<String>,
) -> ApiResult<Value> {
    admin(&who)?;
    let running = live
        .edit(|b| {
            let rec = b.rec_mut(&rid)?;
            if rec.status == "scheduled" {
                rec.status = "cancelled".into();
            }
            Ok(rec.status == "recording")
        })
        .await?;
    if running {
        let jobs = live
            .recording_jobs
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if let Some(token) = jobs.get(&rid) {
            token.cancel()
        }
    }
    Ok(Json(json!({"stopped":true})))
}
pub(super) async fn delete(
    Extension(live): Extension<Arc<Live>>,
    Extension(who): Extension<ClientIdentity>,
    Path(rid): Path<String>,
) -> ApiResult<Value> {
    admin(&who)?;
    let path = live.record_path(&rid).await?;
    live.edit(|b| {
        if b.rec(&rid)?.status == "recording" {
            return Err(CoreError::conflict("请先停止录制"));
        }
        b.recordings.retain(|r| r.id != rid);
        Ok(())
    })
    .await?;
    match fs::remove_file(path).await {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    Ok(Json(json!({"removed":true})))
}

/// Keep only complete MP4 fragments on abrupt camera shutdown, host restart
/// or manual stop. Never publish an empty initialization segment as a recording.
async fn finalize(path: &FsPath) -> Result<u64> {
    let mut file = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(path)
        .await?;
    let length = file.metadata().await?.len();
    let mut pos = 0u64;
    let mut end = 0u64;
    let mut moov = false;
    let mut moof = false;
    while pos + 8 <= length {
        file.seek(std::io::SeekFrom::Start(pos)).await?;
        let mut len = u64::from(file.read_u32().await?);
        let kind = file.read_u32().await?.to_be_bytes();
        if len == 1 {
            if pos + 16 > length {
                break;
            }
            len = file.read_u64().await?;
            if len < 16 {
                break;
            }
        }
        if len < 8 || len > length - pos {
            break;
        }
        match &kind {
            b"moov" => moov = true,
            b"moof" if moov => moof = true,
            b"mdat" if moof && len > 8 => {
                end = pos + len;
                moof = false;
            }
            b"mfra" if end > 0 => end = pos + len,
            _ => {}
        }
        pos += len;
    }
    if end == 0 {
        return Err(bad("没有录到完整的视频分片"));
    }
    if end < length {
        file.set_len(end).await?
    }
    Ok(end)
}
impl Live {
    pub(super) async fn record_path(&self, rid: &str) -> Result<PathBuf> {
        let root = &self.store().await?.root_id;
        if !valid_id(rid) || root.len() != 64 || !root.bytes().all(|x| x.is_ascii_hexdigit()) {
            return Err(catalog::missing());
        }
        Ok(self
            .svc
            .data_dir()
            .join("live-recordings")
            .join(root)
            .join(format!("{rid}.mp4")))
    }
    async fn used_size(&self) -> Result<u64> {
        let book = self.book().await?;
        let mut used = 0u64;
        for r in &book.recordings {
            let size = if r.status == "recording" {
                fs::metadata(self.record_path(&r.id).await?)
                    .await
                    .map(|m| m.len())
                    .unwrap_or_default()
            } else {
                r.bytes
            };
            used = used.saturating_add(size)
        }
        Ok(used)
    }
    async fn capture(self: &Arc<Self>, rec: &Recording, stop: &CancellationToken) -> Result<()> {
        self.storage().await?;
        let path = self.record_path(&rec.id).await?;
        let book = self.book().await?;
        let (src, l) = book.select(&host(), &rec.channel_id, &rec.line_id)?;
        let quota = u64::from(book.settings.record_limit_gi_b) * 1024 * 1024 * 1024;
        if self.used_size().await? >= quota {
            return Err(bad("录像存储空间已达上限"));
        }
        fs::create_dir_all(path.parent().ok_or_else(catalog::missing)?).await?;
        let ffmpeg = self.ffmpeg()?;
        let input = Input::resolve(self, src, l, None).await?;
        let bridge = input.bridge(self).await?;
        let seconds = rec.end - now();
        if seconds <= 0 {
            return Err(bad("已错过节目时间"));
        }
        let mut child = tokio::select! {
            _=stop.cancelled()=>return Err(bad("已停止录制")),
            r=engine::record(&ffmpeg,&bridge.input,&path,seconds as u64)=>r.map_err(CoreError::ToolUnavailable)?,
        };
        let mut progress = Instant::now();
        let mut previous = 0u64;
        let mut tick = tokio::time::interval(Duration::from_secs(2));
        let outcome = loop {
            tokio::select! {
                _=stop.cancelled()=>break Ok(()),
                r=child.wait()=>{
                    break if r.is_ok_and(|r|r.success()){Ok(())}else{Err(bad("录像源已中断"))}
                },
                _=tick.tick()=>{
                    if now()>rec.end+1{break Ok(())}
                    if !self.book().await?.select(&host(),&rec.channel_id,&rec.line_id).is_ok_and(|(s,_)|s.id==rec.source_id){
                        break Err(bad("频道已停用或线路已变更"))
                    }
                    let size=fs::metadata(&path).await.map(|m|m.len()).unwrap_or_default();
                    if size!=previous{previous=size;progress=Instant::now()}
                    if progress.elapsed()>Duration::from_secs(60){break Err(bad("录像源长时间没有数据"))}
                    if self.used_size().await?>=quota { break Err(bad("已达到录像容量上限")) }
                    if let Err(e)=self.storage().await { break Err(e) }
                }
            }
        };
        let _ = child.kill().await;
        outcome
    }
    async fn finish_record(&self, rid: &str, error: Option<String>, cancelled: bool) -> Result<()> {
        let file = self.record_path(rid).await?;
        let size = finalize(&file).await.unwrap_or_default();
        if size == 0 {
            let _ = fs::remove_file(&file).await;
        }
        self.edit(|b| {
            let r = b.rec_mut(rid)?;
            if r.status != "recording" {
                return Ok(());
            }
            r.status = if size > 0 {
                "ready"
            } else if cancelled {
                "cancelled"
            } else {
                "failed"
            }
            .into();
            r.error = error.unwrap_or_else(|| {
                if size == 0 && !cancelled {
                    "没有录到完整的视频分片".into()
                } else {
                    String::new()
                }
            });
            r.bytes = size;
            r.actual_end = now();
            Ok(())
        })
        .await
    }
    pub(super) async fn recordings(self: &Arc<Self>, first: bool) -> Result<()> {
        let before = self.book().await?;
        for rec in &before.recordings {
            if first && rec.status == "recording" {
                self.finish_record(&rec.id, Some("上次录制被中断".into()), false)
                    .await?;
                continue;
            }
            if rec.status != "scheduled" || rec.start > now() {
                continue;
            }
            let token = self.svc.vision_shutdown().child_token();
            let busy = {
                let mut jobs = self
                    .recording_jobs
                    .lock()
                    .unwrap_or_else(|p| p.into_inner());
                if jobs.contains_key(&rec.id) {
                    continue;
                }
                if jobs.len() >= 3 {
                    true
                } else {
                    jobs.insert(rec.id.clone(), token.clone());
                    false
                }
            };
            let change = self
                .edit(|b| {
                    let job = b.rec_mut(&rec.id)?;
                    if job.status != "scheduled" {
                        return Ok(false);
                    }
                    if job.end <= now() || busy {
                        job.status = "failed".into();
                        job.error = if busy {
                            "同时录制的节目过多"
                        } else {
                            "主机未在预约时间内运行"
                        }
                        .into();
                        return Ok(false);
                    }
                    job.status = "recording".into();
                    Ok(true)
                })
                .await;
            if !matches!(change, Ok(true)) {
                self.recording_jobs
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .remove(&rec.id);
                change?;
                continue;
            }
            let rec = rec.clone();
            let live = self.clone();
            tokio::spawn(async move {
                let result = live.capture(&rec, &token).await;
                let error = result.err().map(|e| match e {
                    CoreError::BadRequest(msg) | CoreError::ToolUnavailable(msg) => msg,
                    _ => "录制失败，请检查频道和存储空间".into(),
                });
                if let Err(e) = live
                    .finish_record(&rec.id, error, token.is_cancelled())
                    .await
                {
                    tracing::warn!("录像状态保存失败: {}", e.code())
                }
                live.recording_jobs
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .remove(&rec.id);
            });
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn cut_only_incomplete_fragment() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("test.mp4");
        let data = b"\x00\x00\x00\x08moov\x00\x00\x00\x08moof\x00\x00\x00\x0amdat12";
        fs::write(&file, [&data[..], b"\x00\x00\x02\x00moofhalf"].concat())
            .await
            .unwrap();
        assert_eq!(finalize(&file).await.unwrap(), data.len() as u64);
        assert_eq!(fs::read(&file).await.unwrap(), data);
        fs::write(&file, &data[..16]).await.unwrap();
        assert!(finalize(&file).await.is_err())
    }
}
