//! Persistent uploads. Only acknowledged bytes survive a retry. Staging lives
//! outside the shared tree and is never addressed by a client-supplied path.
use super::{commit, manage::modified_ms};
use crate::{models::*, platform::db::root_identity, AppService, CoreError};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::Row;
use std::{
    fs,
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    sync::Mutex,
};
use uuid::Uuid;

pub const MAX_SIZE: u64 = 32 * 1024 * 1024 * 1024;
const CHUNK: u64 = 4 * 1024 * 1024;
const TTL: i64 = 24 * 60 * 60 * 1000;

#[derive(Default)]
pub(crate) struct SessionLocks {
    create: Mutex<()>,
    slots: [Mutex<()>; 32],
}

impl SessionLocks {
    fn slot(&self, id: Uuid) -> &Mutex<()> {
        &self.slots[id.as_bytes()[0] as usize % self.slots.len()]
    }
}

#[derive(Clone)]
pub struct UploadCaller {
    pub scope: AccessScope,
    pub device: Option<String>,
    pub peer: Option<String>,
}

impl UploadCaller {
    fn owner(&self) -> Result<String, CoreError> {
        Ok(commit::version(&serde_json::to_vec(&(
            self.scope,
            &self.device,
            &self.peer,
        ))?))
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadSpec {
    #[serde(default)]
    pub path: String,
    pub name: String,
    pub size: u64,
    pub sha256: String,
}

#[derive(Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct UploadStatus {
    pub id: Uuid,
    pub offset: u64,
    pub chunk_bytes: u64,
    pub result: Option<FileWriteResponse>,
}

struct Session {
    status: UploadStatus,
    spec: UploadSpec,
    destination: String,
}

fn missing() -> CoreError {
    CoreError::not_found("续传记录已过期或不存在，请重新选择文件")
}
fn conflict() -> CoreError {
    CoreError::conflict("目标目录已变化或同名文件已存在")
}

fn append(part: &Path, offset: u64, data: &[u8]) -> Result<(), CoreError> {
    let mut opts = fs::OpenOptions::new();
    opts.write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    if fs::symlink_metadata(part).is_ok_and(|m| !m.is_file()) {
        return Err(conflict());
    }
    let mut file = opts.create(offset == 0).open(part)?;
    if file.metadata()?.len() < offset {
        return Err(missing());
    }
    // A cancelled write may have reached disk before the SQLite checkpoint.
    file.set_len(offset)?;
    file.seek(SeekFrom::Start(offset))?;
    file.write_all(data)?;
    file.sync_data()?;
    Ok(())
}

fn verify(part: &Path, expected: &str, size: u64) -> Result<bool, CoreError> {
    let meta = fs::symlink_metadata(part)?;
    if !meta.is_file() || meta.len() != size {
        return Ok(false);
    }
    let mut file = fs::File::open(part)?;
    let mut hash = Sha256::new();
    let mut buf = vec![0; 256 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
    }
    Ok(hex::encode(hash.finalize()) == expected)
}

impl AppService {
    fn part_path(&self, id: Uuid) -> PathBuf {
        self.inner
            .config
            .data_dir
            .join(".meridian-uploads")
            .join(format!("{id}.part"))
    }

    async fn session(&self, caller: &UploadCaller, id: Uuid) -> Result<Session, CoreError> {
        self.ensure_running()?;
        let row=sqlx::query("SELECT spec,destination,offset,result FROM upload_sessions WHERE id=? AND owner=? AND root_id=(SELECT id FROM active_root) AND touched>=?")
            .bind(id.to_string()).bind(caller.owner()?).bind(now_ms()-TTL).fetch_optional(self.pool()).await?.ok_or_else(missing)?;
        let result: Option<String> = row.try_get("result")?;
        Ok(Session {
            spec: serde_json::from_str(row.try_get("spec")?)?,
            destination: row.try_get("destination")?,
            status: UploadStatus {
                id,
                offset: row.try_get::<i64, _>("offset")? as u64,
                chunk_bytes: CHUNK,
                result: result.as_deref().map(serde_json::from_str).transpose()?,
            },
        })
    }

    async fn upload_target(
        &self,
        caller: &UploadCaller,
        s: &Session,
    ) -> Result<(PathBuf, String), CoreError> {
        let (_, target, logical) = self
            .resolve_parent_dir_name(caller.scope, &s.spec.path, &s.spec.name)
            .await?;
        if root_identity(&target) != s.destination {
            return Err(conflict());
        }
        match (tokio::fs::symlink_metadata(&target).await, &s.status.result) {
            (Err(e), None) if e.kind() == std::io::ErrorKind::NotFound => {}
            (Ok(meta), Some(res))
                if meta.is_file()
                    && meta.len() == res.size
                    && modified_ms(&meta) == res.modified_at => {}
            _ => return Err(conflict()),
        }
        Ok((target, logical))
    }

    async fn remove_session(&self, id: Uuid) -> Result<(), CoreError> {
        match tokio::fs::remove_file(self.part_path(id)).await {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.into()),
            _ => {}
        }
        sqlx::query("DELETE FROM upload_sessions WHERE id=?")
            .bind(id.to_string())
            .execute(self.pool())
            .await?;
        Ok(())
    }

    async fn expire_uploads(&self) -> Result<(), CoreError> {
        let deadline = now_ms() - TTL;
        let ids: Vec<String> = sqlx::query_scalar("SELECT id FROM upload_sessions WHERE touched<?")
            .bind(deadline)
            .fetch_all(self.pool())
            .await?;
        for key in ids {
            let Ok(id) = Uuid::parse_str(&key) else {
                continue;
            };
            let Ok(_slot) = self.inner.upload_sessions.slot(id).try_lock() else {
                continue;
            };
            let expired: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM upload_sessions WHERE id=? AND touched<?)",
            )
            .bind(key)
            .bind(deadline)
            .fetch_one(self.pool())
            .await?;
            if expired {
                self.remove_session(id).await?;
            }
        }
        Ok(())
    }

    pub(crate) async fn upload_cleanup_loop(self) {
        loop {
            tokio::select! {
                biased;
                _=self.inner.shutdown.cancelled()=>break,
                result=self.expire_uploads()=>if let Err(error)=result {
                    tracing::warn!(%error,"upload cleanup deferred");
                }
            }
            tokio::select! {
                _=self.inner.shutdown.cancelled()=>break,
                _=tokio::time::sleep(std::time::Duration::from_secs(3600))=>{}
            }
        }
    }

    pub async fn start_upload(
        &self,
        caller: UploadCaller,
        mut spec: UploadSpec,
    ) -> Result<UploadStatus, CoreError> {
        self.ensure_running()?;
        if spec.path.len() > 4096
            || !(1..=MAX_SIZE).contains(&spec.size)
            || spec.sha256.len() != 64
            || !spec.sha256.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err(CoreError::bad_request("无效的文件大小或 SHA-256 校验值"));
        }
        spec.sha256.make_ascii_lowercase();
        let (_, target, _) = self
            .resolve_parent_dir_name(caller.scope, &spec.path, &spec.name)
            .await?;
        let owner = caller.owner()?;
        let dest = root_identity(&target);
        let json = serde_json::to_string(&spec)?;
        let _create = self.inner.upload_sessions.create.lock().await;
        self.expire_uploads().await?;
        let existing:Option<String>=sqlx::query_scalar("SELECT id FROM upload_sessions WHERE owner=? AND root_id=(SELECT id FROM active_root) AND destination=? AND spec=?")
            .bind(&owner).bind(&dest).bind(&json).fetch_optional(self.pool()).await?;
        if let Some(existing) = existing {
            let id = Uuid::parse_str(&existing).map_err(|_| missing())?;
            let _slot = self.inner.upload_sessions.slot(id).lock().await;
            let session = self.session(&caller, id).await?;
            let present = tokio::fs::try_exists(&target).await?;
            let ready = session.status.result.is_some();
            let intact = session.status.offset == 0
                || tokio::fs::symlink_metadata(self.part_path(id))
                    .await
                    .is_ok_and(|m| m.is_file() && m.len() >= session.status.offset);
            if (ready && present) || (!ready && intact) {
                self.upload_target(&caller, &session).await?;
                sqlx::query("UPDATE upload_sessions SET touched=? WHERE id=?")
                    .bind(now_ms())
                    .bind(existing)
                    .execute(self.pool())
                    .await?;
                return Ok(session.status);
            }
            self.remove_session(id).await?;
        }
        if tokio::fs::try_exists(&target).await? {
            return Err(conflict());
        }
        let dir = self.inner.config.data_dir.join(".meridian-uploads");
        tokio::fs::create_dir_all(&dir).await?;
        if !tokio::fs::symlink_metadata(&dir).await?.is_dir() {
            return Err(conflict());
        }
        let id = Uuid::new_v4();
        // Reserve capacity atomically across all authorized clients.
        let created = sqlx::query(
            "INSERT INTO upload_sessions(id,owner,root_id,destination,spec,size,touched)
            SELECT ?1,?2,(SELECT id FROM active_root),?3,?4,?5,?6
            WHERE (SELECT COUNT(*) FROM upload_sessions WHERE result IS NULL)<64
            AND (SELECT COALESCE(SUM(size),0) FROM upload_sessions WHERE result IS NULL)+?5<=?7",
        )
        .bind(id.to_string())
        .bind(owner)
        .bind(dest)
        .bind(json)
        .bind(spec.size as i64)
        .bind(now_ms())
        .bind((MAX_SIZE * 2) as i64)
        .execute(self.pool())
        .await?
        .rows_affected();
        if created == 0 {
            return Err(CoreError::conflict(
                "未完成的上传已达上限，请先完成或取消其他上传",
            ));
        }
        Ok(UploadStatus {
            id,
            offset: 0,
            chunk_bytes: CHUNK,
            result: None,
        })
    }

    pub async fn upload_chunk(
        &self,
        caller: UploadCaller,
        id: Uuid,
        offset: u64,
        reader: impl AsyncRead + Unpin,
    ) -> Result<UploadStatus, CoreError> {
        let permit = self
            .inner
            .uploads
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| missing())?;
        let initial = self.session(&caller, id).await?;
        let len = CHUNK.min(initial.spec.size.saturating_sub(offset));
        if len == 0 || offset != initial.status.offset {
            return Err(CoreError::conflict("上传进度不匹配，请重新获取进度"));
        }
        let mut data = Vec::with_capacity(len as usize + 1);
        tokio::time::timeout(
            std::time::Duration::from_secs(120),
            reader.take(len + 1).read_to_end(&mut data),
        )
        .await
        .map_err(|_| CoreError::bad_request("接收超时，请重试"))??;
        if data.len() as u64 != len {
            return Err(CoreError::bad_request("分块长度与上传进度不匹配"));
        }
        let svc = self.clone();
        // Once all bytes arrived, complete the disk write and checkpoint even
        // if the network disconnects. A retry will read the committed offset.
        tokio::spawn(async move {
            let _slot = svc.inner.upload_sessions.slot(id).lock().await;
            let _permit = permit;
            let mut session = svc.session(&caller, id).await?;
            if session.status.offset != offset {
                return Err(CoreError::conflict("此分块已上传，请重新获取进度"));
            }
            svc.upload_target(&caller, &session).await?;
            let part = svc.part_path(id);
            tokio::task::spawn_blocking(move || append(&part, offset, &data))
                .await
                .map_err(std::io::Error::other)??;
            session.status.offset += len;
            sqlx::query("UPDATE upload_sessions SET offset=?,touched=? WHERE id=?")
                .bind(session.status.offset as i64)
                .bind(now_ms())
                .bind(id.to_string())
                .execute(svc.pool())
                .await?;
            Ok(session.status)
        })
        .await
        .map_err(std::io::Error::other)?
    }

    pub async fn cancel_upload(&self, caller: UploadCaller, id: Uuid) -> Result<(), CoreError> {
        let _slot = self.inner.upload_sessions.slot(id).lock().await;
        self.session(&caller, id).await?;
        self.remove_session(id).await
    }

    pub async fn finish_upload(
        &self,
        caller: UploadCaller,
        id: Uuid,
    ) -> Result<FileWriteResponse, CoreError> {
        let svc = self.clone();
        tokio::spawn(async move {
            let _permit = svc.inner.uploads.acquire().await.map_err(|_| missing())?;
            let _slot = svc.inner.upload_sessions.slot(id).lock().await;
            let session = svc.session(&caller, id).await?;
            let (target, _) = svc.upload_target(&caller, &session).await?;
            if let Some(result) = session.status.result {
                return Ok(result);
            }
            let size = session.spec.size;
            if size != session.status.offset {
                return Err(CoreError::conflict("文件尚未上传完成"));
            }
            let part = svc.part_path(id);
            let digest = session.spec.sha256.clone();
            if !tokio::task::spawn_blocking(move || verify(&part, &digest, size))
                .await
                .map_err(std::io::Error::other)??
            {
                svc.remove_session(id).await?;
                return Err(CoreError::bad_request("文件校验失败，请重新上传"));
            }
            // Same-volume publication is a no-clobber rename. On a different
            // volume copy to a temporary sibling without holding the mutation lock.
            let mut staged = None;
            let response = loop {
                let guard = svc.inner.file_mutations.lock().await;
                svc.ensure_running()?;
                let (_, path) = svc.upload_target(&caller, &session).await?;
                let part = svc.part_path(id);
                let dest = target.clone();
                let local_copy = staged.is_some();
                let result = tokio::task::spawn_blocking(move || {
                    if let Some(temp) = staged {
                        return commit::publish(temp, &dest, false, None);
                    }
                    let meta = fs::metadata(&part)?;
                    commit::rename_new(&part, &dest).map_err(|e| {
                        if e.kind() == std::io::ErrorKind::AlreadyExists {
                            conflict()
                        } else {
                            e.into()
                        }
                    })?;
                    Ok(meta)
                })
                .await
                .map_err(std::io::Error::other)?;
                match result {
                    Err(CoreError::Io(e))
                        if !local_copy
                            && matches!(
                                e.kind(),
                                std::io::ErrorKind::CrossesDevices
                                    | std::io::ErrorKind::Unsupported
                            ) =>
                    {
                        drop(guard);
                        let input = tokio::fs::File::open(svc.part_path(id)).await?;
                        let (temp, len) = commit::stage(&target, input, size).await?;
                        if len != size {
                            return Err(conflict());
                        }
                        staged = Some(temp);
                    }
                    meta => {
                        let modified_at = modified_ms(&meta?);
                        svc.after_file_mutation(Some((&target, false))).await?;
                        break FileWriteResponse {
                            path,
                            size,
                            modified_at,
                        };
                    }
                }
            };
            sqlx::query("UPDATE upload_sessions SET result=?,touched=? WHERE id=?")
                .bind(serde_json::to_string(&response)?)
                .bind(now_ms())
                .bind(id.to_string())
                .execute(svc.pool())
                .await?;
            let _ = tokio::fs::remove_file(svc.part_path(id)).await;
            Ok(response)
        })
        .await
        .map_err(std::io::Error::other)?
    }
}
